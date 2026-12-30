//! Sovereign Light Protocol ZK-Compression Watcher & Pure-Rust BN254 Groth16 Verifier.
//!
//! - Watches verified blocks in `tap.rs` for Light System Program, Account Compression,
//!   and Light Compressed Token transactions (zero external RPC).
//! - Reads canonical Light Protocol V1 (`StateMerkleTreeAccount`, `AddressMerkleTreeAccount`)
//!   and V2 (`BatchedMerkleTreeAccount` / `BatchMta`) Merkle tree accounts directly from local
//!   `StateDb` `CF_ACCOUNTS` without falling back to `sha256(data)` or synthetic roots.
//! - Indexes compressed accounts & generates verifiable SHA-256 Merkle inclusion proofs.
//! - Implements full zero-dependency BN254 (`alt_bn128`) G1/G2/Optimal Ate pairing Groth16
//!   verification for `blood_verifyGroth16`.

use crate::db::StateDb;
use crate::proof::{decode_hex, encode_hex, sha256, sha256_multi, PROOF_TIER_ZK};
use crate::solana::ParsedTx;
use crate::types::{decode_base58_32, encode_pubkey, encode_signature};
use anyhow::{bail, Result};
use parking_lot::RwLock;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{HashMap, VecDeque};
use std::time::Instant;

/// Light System Program (`SySTEM1eSU2p4BGQfQpimFEWWSC1XDFeun3Nqzz3rT7`).
pub const LIGHT_SYSTEM_PROGRAM_ID: [u8; 32] =
    decode_base58_32("SySTEM1eSU2p4BGQfQpimFEWWSC1XDFeun3Nqzz3rT7");

/// Light Account Compression Program (`compr6CUsB5m2jS4Y3831ztGSTnDpnKJTKS95d64XVq`).
pub const ACCOUNT_COMPRESSION_PROGRAM_ID: [u8; 32] =
    decode_base58_32("compr6CUsB5m2jS4Y3831ztGSTnDpnKJTKS95d64XVq");

/// Light Compressed Token Program (`cTokenmWW8bLPjZEBAUgYy3zKxQZW6VKi7bqNFEVv3m`).
pub const LIGHT_COMPRESSED_TOKEN_PROGRAM_ID: [u8; 32] =
    decode_base58_32("cTokenmWW8bLPjZEBAUgYy3zKxQZW6VKi7bqNFEVv3m");

/// Canonical Light Protocol V1 state Merkle tree #2 (`smt2rJAFdyJJupwMKAqTNAJwvjhmiZ4JYGZmbVRw1Ho`).
/// Mainnet account uses Anchor `StateMerkleTreeAccount` V1 concurrent layout (height 26, canopy 10).
pub const CANONICAL_V1_STATE_TREE_2: [u8; 32] =
    decode_base58_32("smt2rJAFdyJJupwMKAqTNAJwvjhmiZ4JYGZmbVRw1Ho");

/// Backward-compatible alias for `CANONICAL_V1_STATE_TREE_2` (`smt2rJ...`).
pub const CANONICAL_V2_STATE_TREE_1: [u8; 32] = CANONICAL_V1_STATE_TREE_2;

/// Canonical Light Protocol V1 state Merkle tree #1 (`smt1NamzXdq4AMqS2fS2F1i5KTYPZRhoHgWx38d8WsT`).
pub const CANONICAL_V1_STATE_TREE_1: [u8; 32] =
    decode_base58_32("smt1NamzXdq4AMqS2fS2F1i5KTYPZRhoHgWx38d8WsT");

/// Canonical Light Protocol V1 address Merkle tree (`amt1Ayt45jfbdw5YSo7iz6WZxUmnZsQTYXy82hVwyC2`).
pub const CANONICAL_V1_ADDRESS_TREE_1: [u8; 32] =
    decode_base58_32("amt1Ayt45jfbdw5YSo7iz6WZxUmnZsQTYXy82hVwyC2");

/// Canonical Light Protocol V2 batched address Merkle tree (`amt2kaJA14v3urZbZvnc5v2np8jqvc4Z8zDep5wbtzx`).
pub const CANONICAL_V2_ADDRESS_TREE_1: [u8; 32] =
    decode_base58_32("amt2kaJA14v3urZbZvnc5v2np8jqvc4Z8zDep5wbtzx");

const CANONICAL_TREES: [(&str, [u8; 32], &str); 4] = [
    ("v1_state_tree_2", CANONICAL_V1_STATE_TREE_2, "state_v1"),
    ("v1_state_tree_1", CANONICAL_V1_STATE_TREE_1, "state_v1"),
    ("v1_address_tree_1", CANONICAL_V1_ADDRESS_TREE_1, "address_v1"),
    ("v2_address_tree_1", CANONICAL_V2_ADDRESS_TREE_1, "address_v2"),
];

/// Anchor discriminator `sha256("account:StateMerkleTreeAccount")[0..8]`.
const LIGHT_V1_STATE_TREE_DISCRIMINATOR: [u8; 8] =
    [0xac, 0x2b, 0xac, 0xba, 0x1d, 0x49, 0xdb, 0x54];

/// Anchor discriminator `sha256("account:AddressMerkleTreeAccount")[0..8]`.
const LIGHT_V1_ADDRESS_TREE_DISCRIMINATOR: [u8; 8] =
    [0x0b, 0xa1, 0xaf, 0x09, 0xd4, 0xe5, 0x49, 0x49];

/// Discriminator magic for Light Protocol V2 `BatchedMerkleTreeAccount`.
const LIGHT_V2_BATCHED_TREE_DISCRIMINATOR: [u8; 8] = *b"BatchMta";

/// `light_compressed_account::TreeType::StateV2`.
const LIGHT_TREE_TYPE_STATE_V2: u64 = 3;

/// `light_compressed_account::TreeType::AddressV2`.
const LIGHT_TREE_TYPE_ADDRESS_V2: u64 = 4;

/// Start of `ConcurrentMerkleTree<Poseidon, H>` inside V1 accounts:
/// 8B Anchor discriminator + 216B `MerkleTreeMetadata` = 224.
const LIGHT_V1_TREE_HEADER_OFFSET: usize = 224;

/// End of fixed non-dynamic fields in V1 `ConcurrentMerkleTree`: 224 + 160 = 384.
const LIGHT_V1_DYN_DATA_OFFSET: usize = 384;

/// Start of `root_history: ZeroCopyCyclicVecU64<[u8; 32]>` inside V2 `BatchedMerkleTreeAccount`:
/// 8B `"BatchMta"` discriminator + 672B `BatchedMerkleTreeMetadata` = 680.
const LIGHT_V2_ROOT_HISTORY_OFFSET: usize = 680;

/// Start of `[u8; 32]` root history ring inside V2 `ZeroCopyCyclicVecU64<[u8; 32]>`:
/// 680 + 24B `[current_index, length, capacity]` = 704.
const LIGHT_V2_ROOT_HISTORY_DATA_OFFSET: usize = 704;

const MAX_RECENT_ZK_TXS: usize = 256;
const MAX_INDEXED_COMPRESSED_ACCOUNTS: usize = 65_536;
const MAX_TRACKED_DYNAMIC_TREES: usize = 64;
const LOCAL_MERKLE_DEPTH: usize = 26;

#[inline]
pub fn is_light_program(pubkey: &[u8; 32]) -> bool {
    *pubkey == LIGHT_SYSTEM_PROGRAM_ID
        || *pubkey == ACCOUNT_COMPRESSION_PROGRAM_ID
        || *pubkey == LIGHT_COMPRESSED_TOKEN_PROGRAM_ID
}

// ============================================================================
// Pure-Rust Zero-Dependency BN254 (`alt_bn128`) Optimal Ate Pairing & Groth16
// ============================================================================

const U256_ZERO: [u64; 4] = [0, 0, 0, 0];
#[cfg(test)]
const U256_ONE: [u64; 4] = [1, 0, 0, 0];

const BN_Q: [u64; 4] = [
    0x3c208c16d87cfd47,
    0x97816a916871ca8d,
    0xb85045b68181585d,
    0x30644e72e131a029,
];
const BN_Q_INV: u64 = 0x87d20782e4866389;
const BN_Q_R1: [u64; 4] = [
    0xd35d438dc58f0d9d,
    0x0a78eb28f5c70b3d,
    0x666ea36f7879462c,
    0x0e0a77c19a07df2f,
];
const BN_Q_R2: [u64; 4] = [
    0xf32cfc5b538afa89,
    0xb5e71911d44501fb,
    0x47ab1eff0a417ff6,
    0x06d89f71cab8351f,
];
const BN_Q_M2: [u64; 4] = [
    0x3c208c16d87cfd45,
    0x97816a916871ca8d,
    0xb85045b68181585d,
    0x30644e72e131a029,
];
const BN_Q_TWO_INV: [u64; 4] = [
    0x87bee7d24f060572,
    0xd0fd2add2f1c6ae5,
    0x8f5f7492fcfd4f44,
    0x1f37631a3d9cbfac,
];

const BN_R: [u64; 4] = [
    0x43e1f593f0000001,
    0x2833e84879b97091,
    0xb85045b68181585d,
    0x30644e72e131a029,
];

const BN_G1_B: [u64; 4] = [
    0x7a17caa950ad28d7,
    0x1f6ac17ae15521b9,
    0x334bea4e696bd284,
    0x2a1f6744ce179d8e,
];
const BN_G2_B_C0: [u64; 4] = [
    0x3bf938e377b802a8,
    0x020b1b273633535d,
    0x26b7edf049755260,
    0x2514c6324384a86d,
];
const BN_G2_B_C1: [u64; 4] = [
    0x38e7ecccd1dcff67,
    0x65f0b37d93ce0d3e,
    0xd749d0dd22ac00aa,
    0x0141b9ce4a688d4d,
];

const BN_TWIST_Q_X_C0: [u64; 4] = [
    0xb5773b104563ab30,
    0x347f91c8a9aa6454,
    0x7a007127242e0991,
    0x1956bcd8118214ec,
];
const BN_TWIST_Q_X_C1: [u64; 4] = [
    0x6e849f1ea0aa4757,
    0xaa1c7b6d89f89141,
    0xb6e713cdfae0ca3a,
    0x26694fbb4e82ebc3,
];
const BN_TWIST_Q_Y_C0: [u64; 4] = [
    0xe4bbdd0c2936b629,
    0xbb30f162e133bacb,
    0x31a9d1b6f9645366,
    0x253570bea500f8dd,
];
const BN_TWIST_Q_Y_C1: [u64; 4] = [
    0xa1d77ce45ffe77c7,
    0x07affd117826d1db,
    0x6d16bd27bb7edc6b,
    0x2c87200285defecc,
];

const BN_F6_C1_1_C0: [u64; 4] = BN_TWIST_Q_X_C0;
const BN_F6_C1_1_C1: [u64; 4] = BN_TWIST_Q_X_C1;
const BN_F6_C2_1_C0: [u64; 4] = [
    0x7361d77f843abe92,
    0xa5bb2bd3273411fb,
    0x9c941f314b3e2399,
    0x15df9cddbb9fd3ec,
];
const BN_F6_C2_1_C1: [u64; 4] = [
    0x5dddfd154bd8c949,
    0x62cb29a5a4445b60,
    0x37bc870a0c7dd2b9,
    0x24830a9d3171f0fd,
];
const BN_F12_C1_1_C0: [u64; 4] = [
    0xaf9ba69633144907,
    0xca6b1d7387afb78a,
    0x11bded5ef08a2087,
    0x02f34d751a1f3a7c,
];
const BN_F12_C1_1_C1: [u64; 4] = [
    0xa222ae234c492d72,
    0xd00f02a4565de15b,
    0xdc2ff3a253dfc926,
    0x10a75716b3899551,
];

const BN_F6_C1_2_C0: [u64; 4] = [
    0x3350c88e13e80b9c,
    0x7dce557cdb5e56b9,
    0x6001b4b8b615564a,
    0x2682e617020217e0,
];
const BN_F6_C2_2_C0: [u64; 4] = [
    0x71930c11d782e155,
    0xa6bb947cffbe3323,
    0xaa303344d4741444,
    0x2c3b3f0d26594943,
];
const BN_F12_C1_2_C0: [u64; 4] = [
    0xca8d800500fa1bf2,
    0xf0c5d61468b39769,
    0x0e201271ad0d4418,
    0x04290f65bad856e6,
];

const BN_F6_C1_3_C0: [u64; 4] = [
    0xc9af22f716ad6bad,
    0xb311782a4aa662b2,
    0x19eeaf64e248c7f4,
    0x20273e77e3439f82,
];
const BN_F6_C1_3_C1: [u64; 4] = [
    0xacc02860f7ce93ac,
    0x3933d5817ba76b4c,
    0x69e6188b446c8467,
    0x0a46036d4417cc55,
];
const BN_F6_C2_3_C0: [u64; 4] = [
    0x448a93a57b6762df,
    0xbfd62df528fdeadf,
    0xd858f5d00e9bd47a,
    0x06b03d4d3476ec58,
];
const BN_F6_C2_3_C1: [u64; 4] = [
    0x2b19daf4bcc936d1,
    0xa1a54e7a56f4299f,
    0xb533eee05adeaef1,
    0x170c812b84dda0b2,
];
const BN_F12_C1_3_C0: [u64; 4] = [
    0x365316184e46d97d,
    0x0af7129ed4c96d9f,
    0x659da72fca1009b5,
    0x08116d8983a20d23,
];
const BN_F12_C1_3_C1: [u64; 4] = [
    0xb1df4af7c39c1939,
    0x3d9f02878a73bf7f,
    0x9b2220928caf0ae0,
    0x26684515eff054a6,
];

const BN_X: u64 = 4965661367192848881;
const BN_SIX_X_SQUARED: [u64; 4] = [17887900258952609094, 8020209761171036667, 0, 0];

const BN_ATE_LOOP_COUNT: [i8; 65] = [
    0, 0, 0, 1, 0, 1, 0, -1, 0, 0, -1, 0, 0, 0, 1, 0, 0, -1, 0, -1, 0, 0, 0, 1, 0, -1, 0, 0, 0, 0,
    -1, 0, 0, 1, 0, -1, 0, 0, 1, 0, 0, 0, 0, 0, -1, 0, 0, -1, 0, 1, 0, -1, 0, 0, 0, -1, 0, -1, 0,
    0, 0, 1, 0, 1, 1,
];

#[inline]
fn u256_is_zero(a: [u64; 4]) -> bool {
    (a[0] | a[1] | a[2] | a[3]) == 0
}

#[inline]
fn u256_ge(a: [u64; 4], b: [u64; 4]) -> bool {
    for i in (0..4).rev() {
        if a[i] != b[i] {
            return a[i] > b[i];
        }
    }
    true
}

#[inline]
fn u64_adc(a: u64, b: u64, carry: u64) -> (u64, u64) {
    let sum = (a as u128) + (b as u128) + (carry as u128);
    (sum as u64, (sum >> 64) as u64)
}

#[inline]
fn u64_sbb(a: u64, b: u64, borrow: u64) -> (u64, u64) {
    let lhs = a as u128;
    let rhs = (b as u128) + (borrow as u128);
    if lhs >= rhs {
        ((lhs - rhs) as u64, 0)
    } else {
        (((1u128 << 64) + lhs - rhs) as u64, 1)
    }
}

#[inline]
fn u64_mac(acc: u64, a: u64, b: u64, carry: u64) -> (u64, u64) {
    let sum = (acc as u128) + (a as u128) * (b as u128) + (carry as u128);
    (sum as u64, (sum >> 64) as u64)
}

#[inline]
fn u256_add_raw(a: [u64; 4], b: [u64; 4]) -> ([u64; 4], u64) {
    let (s0, c) = u64_adc(a[0], b[0], 0);
    let (s1, c) = u64_adc(a[1], b[1], c);
    let (s2, c) = u64_adc(a[2], b[2], c);
    let (s3, c) = u64_adc(a[3], b[3], c);
    ([s0, s1, s2, s3], c)
}

#[inline]
fn u256_sub_raw(a: [u64; 4], b: [u64; 4]) -> ([u64; 4], u64) {
    let (d0, w) = u64_sbb(a[0], b[0], 0);
    let (d1, w) = u64_sbb(a[1], b[1], w);
    let (d2, w) = u64_sbb(a[2], b[2], w);
    let (d3, w) = u64_sbb(a[3], b[3], w);
    ([d0, d1, d2, d3], w)
}

fn u256_from_be(b: &[u8], at: usize) -> [u64; 4] {
    [
        u64::from_be_bytes(b[at + 24..at + 32].try_into().unwrap()),
        u64::from_be_bytes(b[at + 16..at + 24].try_into().unwrap()),
        u64::from_be_bytes(b[at + 8..at + 16].try_into().unwrap()),
        u64::from_be_bytes(b[at..at + 8].try_into().unwrap()),
    ]
}

#[cfg(test)]
fn u256_store_be(out: &mut [u8], at: usize, x: [u64; 4]) {
    out[at..at + 8].copy_from_slice(&x[3].to_be_bytes());
    out[at + 8..at + 16].copy_from_slice(&x[2].to_be_bytes());
    out[at + 16..at + 24].copy_from_slice(&x[1].to_be_bytes());
    out[at + 24..at + 32].copy_from_slice(&x[0].to_be_bytes());
}

#[inline]
fn mod_add(a: [u64; 4], b: [u64; 4], m: [u64; 4]) -> [u64; 4] {
    let (s, c) = u256_add_raw(a, b);
    if c != 0 || u256_ge(s, m) {
        u256_sub_raw(s, m).0
    } else {
        s
    }
}

#[inline]
fn mod_sub(a: [u64; 4], b: [u64; 4], m: [u64; 4]) -> [u64; 4] {
    let (d, w) = u256_sub_raw(a, b);
    if w != 0 {
        u256_add_raw(d, m).0
    } else {
        d
    }
}

#[inline]
fn mod_neg(a: [u64; 4], m: [u64; 4]) -> [u64; 4] {
    if u256_is_zero(a) {
        U256_ZERO
    } else {
        u256_sub_raw(m, a).0
    }
}

fn mont_mul(a: [u64; 4], b: [u64; 4], m: [u64; 4], inv: u64) -> [u64; 4] {
    let (mut t0, mut t1, mut t2, mut t3, mut t4) = (0u64, 0u64, 0u64, 0u64, 0u64);
    for &ai in &a {
        let (n0, c) = u64_mac(t0, ai, b[0], 0);
        let (n1, c) = u64_mac(t1, ai, b[1], c);
        let (n2, c) = u64_mac(t2, ai, b[2], c);
        let (n3, c) = u64_mac(t3, ai, b[3], c);
        let (n4, t5) = u64_adc(t4, c, 0);

        let u = n0.wrapping_mul(inv);
        let (_, k) = u64_mac(n0, u, m[0], 0);
        let (r0, k) = u64_mac(n1, u, m[1], k);
        let (r1, k) = u64_mac(n2, u, m[2], k);
        let (r2, k) = u64_mac(n3, u, m[3], k);
        let (r3, c2) = u64_adc(n4, k, 0);
        t0 = r0;
        t1 = r1;
        t2 = r2;
        t3 = r3;
        t4 = t5.wrapping_add(c2);
    }
    let res = [t0, t1, t2, t3];
    if t4 != 0 || u256_ge(res, m) {
        u256_sub_raw(res, m).0
    } else {
        res
    }
}

fn mont_pow(base: [u64; 4], exp: [u64; 4], m: [u64; 4], inv: u64, r1: [u64; 4]) -> [u64; 4] {
    let mut res = r1;
    let mut started = false;
    for limb in (0..4).rev() {
        let w = exp[limb];
        for bit in (0..64).rev() {
            let set = ((w >> bit) & 1) == 1;
            if started {
                res = mont_mul(res, res, m, inv);
                if set {
                    res = mont_mul(res, base, m, inv);
                }
            } else if set {
                res = base;
                started = true;
            }
        }
    }
    res
}

#[inline]
fn bn_fp_add(a: [u64; 4], b: [u64; 4]) -> [u64; 4] {
    mod_add(a, b, BN_Q)
}
#[inline]
fn bn_fp_sub(a: [u64; 4], b: [u64; 4]) -> [u64; 4] {
    mod_sub(a, b, BN_Q)
}
#[inline]
fn bn_fp_neg(a: [u64; 4]) -> [u64; 4] {
    mod_neg(a, BN_Q)
}
#[inline]
fn bn_fp_dbl(a: [u64; 4]) -> [u64; 4] {
    mod_add(a, a, BN_Q)
}
#[inline]
fn bn_fp_mul(a: [u64; 4], b: [u64; 4]) -> [u64; 4] {
    mont_mul(a, b, BN_Q, BN_Q_INV)
}
#[inline]
fn bn_fp_sqr(a: [u64; 4]) -> [u64; 4] {
    mont_mul(a, a, BN_Q, BN_Q_INV)
}
#[inline]
fn bn_fp_to(a: [u64; 4]) -> [u64; 4] {
    mont_mul(a, BN_Q_R2, BN_Q, BN_Q_INV)
}
#[inline]
#[cfg(test)]
fn bn_fp_from(a: [u64; 4]) -> [u64; 4] {
    mont_mul(a, U256_ONE, BN_Q, BN_Q_INV)
}
fn bn_fp_inv(a: [u64; 4]) -> [u64; 4] {
    if u256_is_zero(a) {
        U256_ZERO
    } else {
        mont_pow(a, BN_Q_M2, BN_Q, BN_Q_INV, BN_Q_R1)
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
struct BnFp2 {
    c0: [u64; 4],
    c1: [u64; 4],
}

const BN_FP2_ZERO: BnFp2 = BnFp2 {
    c0: U256_ZERO,
    c1: U256_ZERO,
};
const BN_FP2_ONE: BnFp2 = BnFp2 {
    c0: BN_Q_R1,
    c1: U256_ZERO,
};
const BN_G2_B: BnFp2 = BnFp2 {
    c0: BN_G2_B_C0,
    c1: BN_G2_B_C1,
};

#[inline]
fn bn_fp2_is_zero(a: BnFp2) -> bool {
    u256_is_zero(a.c0) && u256_is_zero(a.c1)
}
#[inline]
fn bn_fp2_add(a: BnFp2, b: BnFp2) -> BnFp2 {
    BnFp2 {
        c0: bn_fp_add(a.c0, b.c0),
        c1: bn_fp_add(a.c1, b.c1),
    }
}
#[inline]
fn bn_fp2_sub(a: BnFp2, b: BnFp2) -> BnFp2 {
    BnFp2 {
        c0: bn_fp_sub(a.c0, b.c0),
        c1: bn_fp_sub(a.c1, b.c1),
    }
}
#[inline]
fn bn_fp2_neg(a: BnFp2) -> BnFp2 {
    BnFp2 {
        c0: bn_fp_neg(a.c0),
        c1: bn_fp_neg(a.c1),
    }
}
#[inline]
fn bn_fp2_dbl(a: BnFp2) -> BnFp2 {
    BnFp2 {
        c0: bn_fp_dbl(a.c0),
        c1: bn_fp_dbl(a.c1),
    }
}
#[inline]
fn bn_fp2_conj(a: BnFp2) -> BnFp2 {
    BnFp2 {
        c0: a.c0,
        c1: bn_fp_neg(a.c1),
    }
}
#[inline]
fn bn_fp2_mul_fp(a: BnFp2, k: [u64; 4]) -> BnFp2 {
    BnFp2 {
        c0: bn_fp_mul(a.c0, k),
        c1: bn_fp_mul(a.c1, k),
    }
}
#[inline]
fn bn_fp2_mul(a: BnFp2, b: BnFp2) -> BnFp2 {
    let v0 = bn_fp_mul(a.c0, b.c0);
    let v1 = bn_fp_mul(a.c1, b.c1);
    let c0 = bn_fp_sub(v0, v1);
    let c1 = bn_fp_sub(
        bn_fp_sub(
            bn_fp_mul(bn_fp_add(a.c0, a.c1), bn_fp_add(b.c0, b.c1)),
            v0,
        ),
        v1,
    );
    BnFp2 { c0, c1 }
}
#[inline]
fn bn_fp2_sqr(a: BnFp2) -> BnFp2 {
    let c0 = bn_fp_mul(bn_fp_add(a.c0, a.c1), bn_fp_sub(a.c0, a.c1));
    let c1 = bn_fp_dbl(bn_fp_mul(a.c0, a.c1));
    BnFp2 { c0, c1 }
}
#[inline]
fn bn_fp2_mul_xi(a: BnFp2) -> BnFp2 {
    let a0_2 = bn_fp_dbl(a.c0);
    let a0_8 = bn_fp_dbl(bn_fp_dbl(a0_2));
    let a0_9 = bn_fp_add(a0_8, a.c0);
    let a1_2 = bn_fp_dbl(a.c1);
    let a1_8 = bn_fp_dbl(bn_fp_dbl(a1_2));
    let a1_9 = bn_fp_add(a1_8, a.c1);
    BnFp2 {
        c0: bn_fp_sub(a0_9, a.c1),
        c1: bn_fp_add(a1_9, a.c0),
    }
}
fn bn_fp2_inv(a: BnFp2) -> Option<BnFp2> {
    if bn_fp2_is_zero(a) {
        return None;
    }
    let norm = bn_fp_add(bn_fp_sqr(a.c0), bn_fp_sqr(a.c1));
    if u256_is_zero(norm) {
        return None;
    }
    let inv_norm = bn_fp_inv(norm);
    Some(BnFp2 {
        c0: bn_fp_mul(a.c0, inv_norm),
        c1: bn_fp_mul(bn_fp_neg(a.c1), inv_norm),
    })
}

#[derive(Clone, Copy, PartialEq, Eq)]
struct BnFp6 {
    c0: BnFp2,
    c1: BnFp2,
    c2: BnFp2,
}

const BN_FP6_ZERO: BnFp6 = BnFp6 {
    c0: BN_FP2_ZERO,
    c1: BN_FP2_ZERO,
    c2: BN_FP2_ZERO,
};
const BN_FP6_ONE: BnFp6 = BnFp6 {
    c0: BN_FP2_ONE,
    c1: BN_FP2_ZERO,
    c2: BN_FP2_ZERO,
};

fn bn_fp6_add(a: BnFp6, b: BnFp6) -> BnFp6 {
    BnFp6 {
        c0: bn_fp2_add(a.c0, b.c0),
        c1: bn_fp2_add(a.c1, b.c1),
        c2: bn_fp2_add(a.c2, b.c2),
    }
}
fn bn_fp6_sub(a: BnFp6, b: BnFp6) -> BnFp6 {
    BnFp6 {
        c0: bn_fp2_sub(a.c0, b.c0),
        c1: bn_fp2_sub(a.c1, b.c1),
        c2: bn_fp2_sub(a.c2, b.c2),
    }
}
fn bn_fp6_neg(a: BnFp6) -> BnFp6 {
    BnFp6 {
        c0: bn_fp2_neg(a.c0),
        c1: bn_fp2_neg(a.c1),
        c2: bn_fp2_neg(a.c2),
    }
}
fn bn_fp6_mul_by_v(a: BnFp6) -> BnFp6 {
    BnFp6 {
        c0: bn_fp2_mul_xi(a.c2),
        c1: a.c0,
        c2: a.c1,
    }
}
fn bn_fp6_mul(a: BnFp6, b: BnFp6) -> BnFp6 {
    let v0 = bn_fp2_mul(a.c0, b.c0);
    let v1 = bn_fp2_mul(a.c1, b.c1);
    let v2 = bn_fp2_mul(a.c2, b.c2);
    let c0 = bn_fp2_add(
        v0,
        bn_fp2_mul_xi(bn_fp2_sub(
            bn_fp2_sub(
                bn_fp2_mul(bn_fp2_add(a.c1, a.c2), bn_fp2_add(b.c1, b.c2)),
                v1,
            ),
            v2,
        )),
    );
    let c1 = bn_fp2_add(
        bn_fp2_sub(
            bn_fp2_sub(
                bn_fp2_mul(bn_fp2_add(a.c0, a.c1), bn_fp2_add(b.c0, b.c1)),
                v0,
            ),
            v1,
        ),
        bn_fp2_mul_xi(v2),
    );
    let c2 = bn_fp2_add(
        bn_fp2_sub(
            bn_fp2_sub(
                bn_fp2_mul(bn_fp2_add(a.c0, a.c2), bn_fp2_add(b.c0, b.c2)),
                v0,
            ),
            v2,
        ),
        v1,
    );
    BnFp6 { c0, c1, c2 }
}
fn bn_fp6_mul_by_01(a: BnFp6, b0: BnFp2, b1: BnFp2) -> BnFp6 {
    let aa = bn_fp2_mul(a.c0, b0);
    let bb = bn_fp2_mul(a.c1, b1);
    let t1 = bn_fp2_add(
        bn_fp2_mul_xi(bn_fp2_sub(bn_fp2_mul(b1, bn_fp2_add(a.c1, a.c2)), bb)),
        aa,
    );
    let t2 = bn_fp2_sub(
        bn_fp2_sub(bn_fp2_mul(bn_fp2_add(b0, b1), bn_fp2_add(a.c0, a.c1)), aa),
        bb,
    );
    let t3 = bn_fp2_add(
        bn_fp2_sub(bn_fp2_mul(b0, bn_fp2_add(a.c0, a.c2)), aa),
        bb,
    );
    BnFp6 {
        c0: t1,
        c1: t2,
        c2: t3,
    }
}
fn bn_fp6_inv(a: BnFp6) -> Option<BnFp6> {
    let t0 = bn_fp2_sub(bn_fp2_sqr(a.c0), bn_fp2_mul_xi(bn_fp2_mul(a.c1, a.c2)));
    let t1 = bn_fp2_sub(bn_fp2_mul_xi(bn_fp2_sqr(a.c2)), bn_fp2_mul(a.c0, a.c1));
    let t2 = bn_fp2_sub(bn_fp2_sqr(a.c1), bn_fp2_mul(a.c0, a.c2));
    let norm = bn_fp2_add(
        bn_fp2_mul(a.c0, t0),
        bn_fp2_mul_xi(bn_fp2_add(bn_fp2_mul(a.c2, t1), bn_fp2_mul(a.c1, t2))),
    );
    let inv_norm = bn_fp2_inv(norm)?;
    Some(BnFp6 {
        c0: bn_fp2_mul(t0, inv_norm),
        c1: bn_fp2_mul(t1, inv_norm),
        c2: bn_fp2_mul(t2, inv_norm),
    })
}
fn bn_fp6_frobenius(a: BnFp6, power: u64) -> BnFp6 {
    if power == 1 {
        return BnFp6 {
            c0: bn_fp2_conj(a.c0),
            c1: bn_fp2_mul(
                bn_fp2_conj(a.c1),
                BnFp2 {
                    c0: BN_F6_C1_1_C0,
                    c1: BN_F6_C1_1_C1,
                },
            ),
            c2: bn_fp2_mul(
                bn_fp2_conj(a.c2),
                BnFp2 {
                    c0: BN_F6_C2_1_C0,
                    c1: BN_F6_C2_1_C1,
                },
            ),
        };
    }
    if power == 2 {
        return BnFp6 {
            c0: a.c0,
            c1: bn_fp2_mul_fp(a.c1, BN_F6_C1_2_C0),
            c2: bn_fp2_mul_fp(a.c2, BN_F6_C2_2_C0),
        };
    }
    BnFp6 {
        c0: bn_fp2_conj(a.c0),
        c1: bn_fp2_mul(
            bn_fp2_conj(a.c1),
            BnFp2 {
                c0: BN_F6_C1_3_C0,
                c1: BN_F6_C1_3_C1,
            },
        ),
        c2: bn_fp2_mul(
            bn_fp2_conj(a.c2),
            BnFp2 {
                c0: BN_F6_C2_3_C0,
                c1: BN_F6_C2_3_C1,
            },
        ),
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
struct BnFp12 {
    c0: BnFp6,
    c1: BnFp6,
}

const BN_FP12_ONE: BnFp12 = BnFp12 {
    c0: BN_FP6_ONE,
    c1: BN_FP6_ZERO,
};

fn bn_fp12_is_one(a: BnFp12) -> bool {
    a.c0 == BN_FP6_ONE && a.c1 == BN_FP6_ZERO
}
fn bn_fp12_conj(a: BnFp12) -> BnFp12 {
    BnFp12 {
        c0: a.c0,
        c1: bn_fp6_neg(a.c1),
    }
}
fn bn_fp12_mul(a: BnFp12, b: BnFp12) -> BnFp12 {
    let v0 = bn_fp6_mul(a.c0, b.c0);
    let v1 = bn_fp6_mul(a.c1, b.c1);
    let c0 = bn_fp6_add(v0, bn_fp6_mul_by_v(v1));
    let c1 = bn_fp6_sub(
        bn_fp6_sub(
            bn_fp6_mul(bn_fp6_add(a.c0, a.c1), bn_fp6_add(b.c0, b.c1)),
            v0,
        ),
        v1,
    );
    BnFp12 { c0, c1 }
}
fn bn_fp12_sqr(a: BnFp12) -> BnFp12 {
    let ab = bn_fp6_mul(a.c0, a.c1);
    let c0 = bn_fp6_sub(
        bn_fp6_sub(
            bn_fp6_mul(bn_fp6_add(a.c0, a.c1), bn_fp6_add(a.c0, bn_fp6_mul_by_v(a.c1))),
            ab,
        ),
        bn_fp6_mul_by_v(ab),
    );
    let c1 = bn_fp6_add(ab, ab);
    BnFp12 { c0, c1 }
}
fn bn_fp12_mul_by_034(f: BnFp12, c0: BnFp2, c3: BnFp2, c4: BnFp2) -> BnFp12 {
    let a = BnFp6 {
        c0: bn_fp2_mul(f.c0.c0, c0),
        c1: bn_fp2_mul(f.c0.c1, c0),
        c2: bn_fp2_mul(f.c0.c2, c0),
    };
    let b = bn_fp6_mul_by_01(f.c1, c3, c4);
    let e = bn_fp6_mul_by_01(bn_fp6_add(f.c0, f.c1), bn_fp2_add(c0, c3), c4);
    let out_c1 = bn_fp6_sub(e, bn_fp6_add(a, b));
    let out_c0 = bn_fp6_add(bn_fp6_mul_by_v(b), a);
    BnFp12 {
        c0: out_c0,
        c1: out_c1,
    }
}
fn bn_fp12_inv(a: BnFp12) -> Option<BnFp12> {
    let norm = bn_fp6_sub(
        bn_fp6_mul(a.c0, a.c0),
        bn_fp6_mul_by_v(bn_fp6_mul(a.c1, a.c1)),
    );
    let inv_norm = bn_fp6_inv(norm)?;
    Some(BnFp12 {
        c0: bn_fp6_mul(a.c0, inv_norm),
        c1: bn_fp6_mul(bn_fp6_neg(a.c1), inv_norm),
    })
}
fn bn_fp12_frobenius(a: BnFp12, power: u64) -> BnFp12 {
    let c0 = bn_fp6_frobenius(a.c0, power);
    let c1_raw = bn_fp6_frobenius(a.c1, power);
    if power == 2 {
        let k = BN_F12_C1_2_C0;
        let c1 = BnFp6 {
            c0: bn_fp2_mul_fp(c1_raw.c0, k),
            c1: bn_fp2_mul_fp(c1_raw.c1, k),
            c2: bn_fp2_mul_fp(c1_raw.c2, k),
        };
        return BnFp12 { c0, c1 };
    }
    let k = if power == 1 {
        BnFp2 {
            c0: BN_F12_C1_1_C0,
            c1: BN_F12_C1_1_C1,
        }
    } else {
        BnFp2 {
            c0: BN_F12_C1_3_C0,
            c1: BN_F12_C1_3_C1,
        }
    };
    let c1 = BnFp6 {
        c0: bn_fp2_mul(c1_raw.c0, k),
        c1: bn_fp2_mul(c1_raw.c1, k),
        c2: bn_fp2_mul(c1_raw.c2, k),
    };
    BnFp12 { c0, c1 }
}
fn bn_fp12_exp_by_neg_x(f: BnFp12) -> BnFp12 {
    let mut res = f;
    for bit in (0..62).rev() {
        res = bn_fp12_sqr(res);
        if ((BN_X >> bit) & 1) == 1 {
            res = bn_fp12_mul(res, f);
        }
    }
    bn_fp12_conj(res)
}

#[derive(Clone, Copy, PartialEq, Eq)]
struct BnG1Aff {
    x: [u64; 4],
    y: [u64; 4],
    inf: bool,
}

#[derive(Clone, Copy)]
struct BnG1Jac {
    x: [u64; 4],
    y: [u64; 4],
    z: [u64; 4],
    inf: bool,
}

const BN_G1_AFF_INF: BnG1Aff = BnG1Aff {
    x: U256_ZERO,
    y: U256_ZERO,
    inf: true,
};
const BN_G1_JAC_INF: BnG1Jac = BnG1Jac {
    x: U256_ZERO,
    y: BN_Q_R1,
    z: U256_ZERO,
    inf: true,
};

fn bn_g1_neg(p: BnG1Aff) -> BnG1Aff {
    if p.inf {
        BN_G1_AFF_INF
    } else {
        BnG1Aff {
            x: p.x,
            y: bn_fp_neg(p.y),
            inf: false,
        }
    }
}
fn bn_g1_from_aff(p: BnG1Aff) -> BnG1Jac {
    if p.inf {
        BN_G1_JAC_INF
    } else {
        BnG1Jac {
            x: p.x,
            y: p.y,
            z: BN_Q_R1,
            inf: false,
        }
    }
}
fn bn_g1_jac_double(p: BnG1Jac) -> BnG1Jac {
    if p.inf || u256_is_zero(p.y) {
        return BN_G1_JAC_INF;
    }
    let a = bn_fp_sqr(p.x);
    let b = bn_fp_sqr(p.y);
    let c = bn_fp_sqr(b);
    let xb = bn_fp_add(p.x, b);
    let d = bn_fp_dbl(bn_fp_sub(bn_fp_sub(bn_fp_sqr(xb), a), c));
    let e = bn_fp_add(bn_fp_dbl(a), a);
    let f = bn_fp_sqr(e);
    let x3 = bn_fp_sub(f, bn_fp_dbl(d));
    let c8 = bn_fp_dbl(bn_fp_dbl(bn_fp_dbl(c)));
    let y3 = bn_fp_sub(bn_fp_mul(e, bn_fp_sub(d, x3)), c8);
    let z3 = bn_fp_dbl(bn_fp_mul(p.y, p.z));
    BnG1Jac {
        x: x3,
        y: y3,
        z: z3,
        inf: false,
    }
}
fn bn_g1_jac_add(p: BnG1Jac, q: BnG1Jac) -> BnG1Jac {
    if p.inf {
        return q;
    }
    if q.inf {
        return p;
    }
    let z1z1 = bn_fp_sqr(p.z);
    let z2z2 = bn_fp_sqr(q.z);
    let u1 = bn_fp_mul(p.x, z2z2);
    let u2 = bn_fp_mul(q.x, z1z1);
    let s1 = bn_fp_mul(p.y, bn_fp_mul(q.z, z2z2));
    let s2 = bn_fp_mul(q.y, bn_fp_mul(p.z, z1z1));
    let h = bn_fp_sub(u2, u1);
    let r = bn_fp_sub(s2, s1);
    if u256_is_zero(h) {
        if u256_is_zero(r) {
            return bn_g1_jac_double(p);
        }
        return BN_G1_JAC_INF;
    }
    let hh = bn_fp_sqr(h);
    let hhh = bn_fp_mul(h, hh);
    let v = bn_fp_mul(u1, hh);
    let x3 = bn_fp_sub(bn_fp_sub(bn_fp_sqr(r), hhh), bn_fp_dbl(v));
    let y3 = bn_fp_sub(bn_fp_mul(r, bn_fp_sub(v, x3)), bn_fp_mul(s1, hhh));
    let z3 = bn_fp_mul(bn_fp_mul(p.z, q.z), h);
    BnG1Jac {
        x: x3,
        y: y3,
        z: z3,
        inf: false,
    }
}
fn bn_g1_to_aff(p: BnG1Jac) -> BnG1Aff {
    if p.inf || u256_is_zero(p.z) {
        return BN_G1_AFF_INF;
    }
    let zi = bn_fp_inv(p.z);
    let zi2 = bn_fp_sqr(zi);
    let zi3 = bn_fp_mul(zi2, zi);
    BnG1Aff {
        x: bn_fp_mul(p.x, zi2),
        y: bn_fp_mul(p.y, zi3),
        inf: false,
    }
}
fn bn_g1_mul_scalar(p: BnG1Aff, s: [u64; 4]) -> BnG1Aff {
    if p.inf || u256_is_zero(s) {
        return BN_G1_AFF_INF;
    }
    let base = bn_g1_from_aff(p);
    let mut acc = BN_G1_JAC_INF;
    for limb in (0..4).rev() {
        let w = s[limb];
        for bit in (0..64).rev() {
            acc = bn_g1_jac_double(acc);
            if ((w >> bit) & 1) == 1 {
                acc = bn_g1_jac_add(acc, base);
            }
        }
    }
    bn_g1_to_aff(acc)
}
fn bn_g1_decode_be(bytes: &[u8]) -> Option<BnG1Aff> {
    if bytes.len() != 64 {
        return None;
    }
    let x = u256_from_be(bytes, 0);
    let y = u256_from_be(bytes, 32);
    if u256_is_zero(x) && u256_is_zero(y) {
        return Some(BN_G1_AFF_INF);
    }
    if u256_ge(x, BN_Q) || u256_ge(y, BN_Q) {
        return None;
    }
    let xm = bn_fp_to(x);
    let ym = bn_fp_to(y);
    let lhs = bn_fp_sqr(ym);
    let rhs = bn_fp_add(bn_fp_mul(bn_fp_sqr(xm), xm), BN_G1_B);
    if lhs != rhs {
        return None;
    }
    Some(BnG1Aff {
        x: xm,
        y: ym,
        inf: false,
    })
}

#[derive(Clone, Copy, PartialEq, Eq)]
struct BnG2Aff {
    x: BnFp2,
    y: BnFp2,
    inf: bool,
}

#[derive(Clone, Copy)]
struct BnG2Jac {
    x: BnFp2,
    y: BnFp2,
    z: BnFp2,
    inf: bool,
}

#[derive(Clone, Copy)]
struct BnG2Hom {
    x: BnFp2,
    y: BnFp2,
    z: BnFp2,
}

const BN_G2_AFF_INF: BnG2Aff = BnG2Aff {
    x: BN_FP2_ZERO,
    y: BN_FP2_ZERO,
    inf: true,
};
const BN_G2_JAC_INF: BnG2Jac = BnG2Jac {
    x: BN_FP2_ZERO,
    y: BN_FP2_ONE,
    z: BN_FP2_ZERO,
    inf: true,
};

fn bn_g2_neg(p: BnG2Aff) -> BnG2Aff {
    if p.inf {
        BN_G2_AFF_INF
    } else {
        BnG2Aff {
            x: p.x,
            y: bn_fp2_neg(p.y),
            inf: false,
        }
    }
}
fn bn_g2_from_aff(p: BnG2Aff) -> BnG2Jac {
    if p.inf {
        BN_G2_JAC_INF
    } else {
        BnG2Jac {
            x: p.x,
            y: p.y,
            z: BN_FP2_ONE,
            inf: false,
        }
    }
}
fn bn_g2_jac_double(p: BnG2Jac) -> BnG2Jac {
    if p.inf || bn_fp2_is_zero(p.y) {
        return BN_G2_JAC_INF;
    }
    let a = bn_fp2_sqr(p.x);
    let b = bn_fp2_sqr(p.y);
    let c = bn_fp2_sqr(b);
    let xb = bn_fp2_add(p.x, b);
    let d = bn_fp2_dbl(bn_fp2_sub(bn_fp2_sub(bn_fp2_sqr(xb), a), c));
    let e = bn_fp2_add(bn_fp2_dbl(a), a);
    let f = bn_fp2_sqr(e);
    let x3 = bn_fp2_sub(f, bn_fp2_dbl(d));
    let c8 = bn_fp2_dbl(bn_fp2_dbl(bn_fp2_dbl(c)));
    let y3 = bn_fp2_sub(bn_fp2_mul(e, bn_fp2_sub(d, x3)), c8);
    let z3 = bn_fp2_dbl(bn_fp2_mul(p.y, p.z));
    BnG2Jac {
        x: x3,
        y: y3,
        z: z3,
        inf: false,
    }
}
fn bn_g2_jac_add(p: BnG2Jac, q: BnG2Jac) -> BnG2Jac {
    if p.inf {
        return q;
    }
    if q.inf {
        return p;
    }
    let z1z1 = bn_fp2_sqr(p.z);
    let z2z2 = bn_fp2_sqr(q.z);
    let u1 = bn_fp2_mul(p.x, z2z2);
    let u2 = bn_fp2_mul(q.x, z1z1);
    let s1 = bn_fp2_mul(p.y, bn_fp2_mul(q.z, z2z2));
    let s2 = bn_fp2_mul(q.y, bn_fp2_mul(p.z, z1z1));
    let h = bn_fp2_sub(u2, u1);
    let r = bn_fp2_sub(s2, s1);
    if bn_fp2_is_zero(h) {
        if bn_fp2_is_zero(r) {
            return bn_g2_jac_double(p);
        }
        return BN_G2_JAC_INF;
    }
    let hh = bn_fp2_sqr(h);
    let hhh = bn_fp2_mul(h, hh);
    let v = bn_fp2_mul(u1, hh);
    let x3 = bn_fp2_sub(bn_fp2_sub(bn_fp2_sqr(r), hhh), bn_fp2_dbl(v));
    let y3 = bn_fp2_sub(bn_fp2_mul(r, bn_fp2_sub(v, x3)), bn_fp2_mul(s1, hhh));
    let z3 = bn_fp2_mul(bn_fp2_mul(p.z, q.z), h);
    BnG2Jac {
        x: x3,
        y: y3,
        z: z3,
        inf: false,
    }
}
fn bn_g2_to_aff(p: BnG2Jac) -> BnG2Aff {
    if p.inf || bn_fp2_is_zero(p.z) {
        return BN_G2_AFF_INF;
    }
    let Some(zi) = bn_fp2_inv(p.z) else {
        return BN_G2_AFF_INF;
    };
    let zi2 = bn_fp2_sqr(zi);
    let zi3 = bn_fp2_mul(zi2, zi);
    BnG2Aff {
        x: bn_fp2_mul(p.x, zi2),
        y: bn_fp2_mul(p.y, zi3),
        inf: false,
    }
}
fn bn_g2_mul_scalar(p: BnG2Aff, s: [u64; 4]) -> BnG2Aff {
    if p.inf || u256_is_zero(s) {
        return BN_G2_AFF_INF;
    }
    let base = bn_g2_from_aff(p);
    let mut acc = BN_G2_JAC_INF;
    for limb in (0..4).rev() {
        let w = s[limb];
        for bit in (0..64).rev() {
            acc = bn_g2_jac_double(acc);
            if ((w >> bit) & 1) == 1 {
                acc = bn_g2_jac_add(acc, base);
            }
        }
    }
    bn_g2_to_aff(acc)
}
fn bn_g2_psi(q: BnG2Aff) -> BnG2Aff {
    if q.inf {
        return BN_G2_AFF_INF;
    }
    let tx = BnFp2 {
        c0: BN_TWIST_Q_X_C0,
        c1: BN_TWIST_Q_X_C1,
    };
    let ty = BnFp2 {
        c0: BN_TWIST_Q_Y_C0,
        c1: BN_TWIST_Q_Y_C1,
    };
    BnG2Aff {
        x: bn_fp2_mul(bn_fp2_conj(q.x), tx),
        y: bn_fp2_mul(bn_fp2_conj(q.y), ty),
        inf: false,
    }
}
fn bn_g2_in_subgroup(q: BnG2Aff) -> bool {
    if q.inf {
        return true;
    }
    let lhs = bn_g2_mul_scalar(q, BN_SIX_X_SQUARED);
    let rhs = bn_g2_psi(q);
    lhs == rhs
}

/// Decodes EIP-197 / Solana BE G2 point: `[x.c1_be, x.c0_be, y.c1_be, y.c0_be]` (128 bytes)
/// with strict curve & subgroup membership validation.
fn bn_g2_decode_be(bytes: &[u8]) -> Option<BnG2Aff> {
    if bytes.len() != 128 {
        return None;
    }
    let x1 = u256_from_be(bytes, 0);
    let x0 = u256_from_be(bytes, 32);
    let y1 = u256_from_be(bytes, 64);
    let y0 = u256_from_be(bytes, 96);
    if u256_is_zero(x0) && u256_is_zero(x1) && u256_is_zero(y0) && u256_is_zero(y1) {
        return Some(BN_G2_AFF_INF);
    }
    if u256_ge(x0, BN_Q) || u256_ge(x1, BN_Q) || u256_ge(y0, BN_Q) || u256_ge(y1, BN_Q) {
        return None;
    }
    let xm = BnFp2 {
        c0: bn_fp_to(x0),
        c1: bn_fp_to(x1),
    };
    let ym = BnFp2 {
        c0: bn_fp_to(y0),
        c1: bn_fp_to(y1),
    };
    let lhs = bn_fp2_sqr(ym);
    let rhs = bn_fp2_add(bn_fp2_mul(bn_fp2_sqr(xm), xm), BN_G2_B);
    if lhs != rhs {
        return None;
    }
    let pt = BnG2Aff {
        x: xm,
        y: ym,
        inf: false,
    };
    if !bn_g2_in_subgroup(pt) {
        return None;
    }
    Some(pt)
}

fn bn_line_double(r: &mut BnG2Hom) -> (BnFp2, BnFp2, BnFp2) {
    let a = bn_fp2_mul_fp(bn_fp2_mul(r.x, r.y), BN_Q_TWO_INV);
    let b = bn_fp2_sqr(r.y);
    let c = bn_fp2_sqr(r.z);
    let c3 = bn_fp2_add(bn_fp2_dbl(c), c);
    let e = bn_fp2_mul(BN_G2_B, c3);
    let f = bn_fp2_add(bn_fp2_dbl(e), e);
    let g = bn_fp2_mul_fp(bn_fp2_add(b, f), BN_Q_TWO_INV);
    let h = bn_fp2_sub(bn_fp2_sqr(bn_fp2_add(r.y, r.z)), bn_fp2_add(b, c));
    let i = bn_fp2_sub(e, b);
    let j = bn_fp2_sqr(r.x);
    let e_sq = bn_fp2_sqr(e);

    r.x = bn_fp2_mul(a, bn_fp2_sub(b, f));
    r.y = bn_fp2_sub(bn_fp2_sqr(g), bn_fp2_add(bn_fp2_dbl(e_sq), e_sq));
    r.z = bn_fp2_mul(b, h);

    (bn_fp2_neg(h), bn_fp2_add(bn_fp2_dbl(j), j), i)
}

fn bn_line_add(r: &mut BnG2Hom, q: BnG2Aff) -> (BnFp2, BnFp2, BnFp2) {
    let theta = bn_fp2_sub(r.y, bn_fp2_mul(q.y, r.z));
    let lambda = bn_fp2_sub(r.x, bn_fp2_mul(q.x, r.z));
    let c = bn_fp2_sqr(theta);
    let d = bn_fp2_sqr(lambda);
    let e = bn_fp2_mul(lambda, d);
    let f = bn_fp2_mul(r.z, c);
    let g = bn_fp2_mul(r.x, d);
    let h = bn_fp2_sub(bn_fp2_add(e, f), bn_fp2_dbl(g));

    r.x = bn_fp2_mul(lambda, h);
    r.y = bn_fp2_sub(bn_fp2_mul(theta, bn_fp2_sub(g, h)), bn_fp2_mul(e, r.y));
    r.z = bn_fp2_mul(r.z, e);
    let j = bn_fp2_sub(bn_fp2_mul(theta, q.x), bn_fp2_mul(lambda, q.y));

    (lambda, bn_fp2_neg(theta), j)
}

fn bn_ell(f: BnFp12, c0: BnFp2, c1: BnFp2, c2: BnFp2, p: BnG1Aff) -> BnFp12 {
    bn_fp12_mul_by_034(f, bn_fp2_mul_fp(c0, p.y), bn_fp2_mul_fp(c1, p.x), c2)
}

fn bn_final_exponentiation(f: BnFp12) -> Option<BnFp12> {
    let f1 = bn_fp12_conj(f);
    let f2 = bn_fp12_inv(f)?;
    let r = bn_fp12_mul(f1, f2);
    let r_f2 = bn_fp12_frobenius(r, 2);
    let r = bn_fp12_mul(r_f2, r);

    let y0 = bn_fp12_exp_by_neg_x(r);
    let y1 = bn_fp12_sqr(y0);
    let y2 = bn_fp12_sqr(y1);
    let y3 = bn_fp12_mul(y2, y1);
    let y4 = bn_fp12_exp_by_neg_x(y3);
    let y5 = bn_fp12_sqr(y4);
    let y6 = bn_fp12_exp_by_neg_x(y5);
    let y3_inv = bn_fp12_conj(y3);
    let y6_inv = bn_fp12_conj(y6);
    let y7 = bn_fp12_mul(y6_inv, y4);
    let y8 = bn_fp12_mul(y7, y3_inv);
    let y9 = bn_fp12_mul(y8, y1);
    let y10 = bn_fp12_mul(y8, y4);
    let y11 = bn_fp12_mul(y10, r);
    let y12 = bn_fp12_frobenius(y9, 1);
    let y13 = bn_fp12_mul(y12, y11);
    let y8_f2 = bn_fp12_frobenius(y8, 2);
    let y14 = bn_fp12_mul(y8_f2, y13);
    let r_inv = bn_fp12_conj(r);
    let y15 = bn_fp12_frobenius(bn_fp12_mul(r_inv, y9), 3);
    Some(bn_fp12_mul(y15, y14))
}

fn bn_multi_pairing_is_one(pairs: &[(BnG1Aff, BnG2Aff)]) -> Option<bool> {
    let mut ps = Vec::with_capacity(pairs.len());
    let mut qs = Vec::with_capacity(pairs.len());
    let mut neg_qs = Vec::with_capacity(pairs.len());
    let mut rs = Vec::with_capacity(pairs.len());

    for &(g1, g2) in pairs {
        if !g1.inf && !g2.inf {
            ps.push(g1);
            qs.push(g2);
            neg_qs.push(bn_g2_neg(g2));
            rs.push(BnG2Hom {
                x: g2.x,
                y: g2.y,
                z: BN_FP2_ONE,
            });
        }
    }
    if ps.is_empty() {
        return Some(true);
    }

    let mut f = BN_FP12_ONE;
    for k in (0..64).rev() {
        if k != 63 {
            f = bn_fp12_sqr(f);
        }
        for j in 0..ps.len() {
            let (c0, c1, c2) = bn_line_double(&mut rs[j]);
            f = bn_ell(f, c0, c1, c2, ps[j]);
        }
        let bit = BN_ATE_LOOP_COUNT[k];
        if bit == 1 {
            for j in 0..ps.len() {
                let (c0, c1, c2) = bn_line_add(&mut rs[j], qs[j]);
                f = bn_ell(f, c0, c1, c2, ps[j]);
            }
        } else if bit == -1 {
            for j in 0..ps.len() {
                let (c0, c1, c2) = bn_line_add(&mut rs[j], neg_qs[j]);
                f = bn_ell(f, c0, c1, c2, ps[j]);
            }
        }
    }

    for j in 0..ps.len() {
        let q1 = bn_g2_psi(qs[j]);
        let (c0, c1, c2) = bn_line_add(&mut rs[j], q1);
        f = bn_ell(f, c0, c1, c2, ps[j]);
        let q2 = bn_g2_neg(bn_g2_psi(q1));
        let (d0, d1, d2) = bn_line_add(&mut rs[j], q2);
        f = bn_ell(f, d0, d1, d2, ps[j]);
    }

    let final_val = bn_final_exponentiation(f)?;
    Some(bn_fp12_is_one(final_val))
}

/// Raw EIP-197 / Solana `alt_bn128_pairing` check over concatenated 192-byte `(G1(64) || G2(128))` pairs.
pub fn bn254_pairing_check_be(input: &[u8]) -> Result<bool> {
    if input.len() % 192 != 0 {
        bail!("BN254 pairing input length {} must be a multiple of 192 bytes", input.len());
    }
    let count = input.len() / 192;
    let mut pairs = Vec::with_capacity(count);
    for i in 0..count {
        let off = i * 192;
        let g1 = bn_g1_decode_be(&input[off..off + 64])
            .ok_or_else(|| anyhow::anyhow!("invalid BN254 G1 point at pair index {i}"))?;
        let g2 = bn_g2_decode_be(&input[off + 64..off + 192])
            .ok_or_else(|| anyhow::anyhow!("invalid BN254 G2 point or subgroup at pair index {i}"))?;
        pairs.push((g1, g2));
    }
    bn_multi_pairing_is_one(&pairs)
        .ok_or_else(|| anyhow::anyhow!("BN254 final exponentiation inversion failed"))
}

/// Structured BN254 Groth16 verification outcome for `blood_verifyGroth16`.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Groth16VerifyOutcome {
    pub valid: bool,
    pub curve: &'static str,
    pub protocol: &'static str,
    pub pairing_checks: usize,
    pub public_inputs_count: usize,
    pub verify_us: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

/// Verifies a full BN254 Groth16 proof `(A, B, C)` against `(alpha, beta, gamma, delta, IC[])`
/// and `public_inputs` via exact Optimal Ate multi-pairing:
/// `e(-A, B) * e(alpha, beta) * e(IC[0] + sum(x_i * IC[i+1]), gamma) * e(C, delta) == 1`.
pub fn verify_groth16_bn254_raw(
    a_be: &[u8; 64],
    b_be: &[u8; 128],
    c_be: &[u8; 64],
    alpha_be: &[u8; 64],
    beta_be: &[u8; 128],
    gamma_be: &[u8; 128],
    delta_be: &[u8; 128],
    ic_be: &[[u8; 64]],
    public_inputs_be: &[[u8; 32]],
) -> Groth16VerifyOutcome {
    let started = Instant::now();
    let make_err = |msg: String| Groth16VerifyOutcome {
        valid: false,
        curve: "BN254",
        protocol: "Groth16",
        pairing_checks: 4,
        public_inputs_count: public_inputs_be.len(),
        verify_us: started.elapsed().as_micros() as u64,
        error: Some(msg),
    };

    if ic_be.len() != public_inputs_be.len() + 1 {
        return make_err(format!(
            "IC length ({}) must equal publicInputs.len() + 1 ({})",
            ic_be.len(),
            public_inputs_be.len() + 1
        ));
    }

    let Some(a) = bn_g1_decode_be(a_be) else {
        return make_err("invalid BN254 G1 point proof.a".to_string());
    };
    let Some(b) = bn_g2_decode_be(b_be) else {
        return make_err("invalid BN254 G2 point proof.b".to_string());
    };
    let Some(c) = bn_g1_decode_be(c_be) else {
        return make_err("invalid BN254 G1 point proof.c".to_string());
    };
    let Some(alpha) = bn_g1_decode_be(alpha_be) else {
        return make_err("invalid BN254 G1 point vk.alpha".to_string());
    };
    let Some(beta) = bn_g2_decode_be(beta_be) else {
        return make_err("invalid BN254 G2 point vk.beta".to_string());
    };
    let Some(gamma) = bn_g2_decode_be(gamma_be) else {
        return make_err("invalid BN254 G2 point vk.gamma".to_string());
    };
    let Some(delta) = bn_g2_decode_be(delta_be) else {
        return make_err("invalid BN254 G2 point vk.delta".to_string());
    };

    let Some(ic0) = bn_g1_decode_be(&ic_be[0]) else {
        return make_err("invalid BN254 G1 point vk.ic[0]".to_string());
    };
    let mut vk_x = bn_g1_from_aff(ic0);
    for (idx, (inp_bytes, ic_bytes)) in public_inputs_be.iter().zip(ic_be[1..].iter()).enumerate() {
        let scalar = u256_from_be(inp_bytes, 0);
        if u256_ge(scalar, BN_R) {
            return make_err(format!("publicInputs[{idx}] >= BN254 scalar field order r"));
        }
        let Some(ic_pt) = bn_g1_decode_be(ic_bytes) else {
            return make_err(format!("invalid BN254 G1 point vk.ic[{}]", idx + 1));
        };
        let term = bn_g1_mul_scalar(ic_pt, scalar);
        vk_x = bn_g1_jac_add(vk_x, bn_g1_from_aff(term));
    }
    let vk_x_aff = bn_g1_to_aff(vk_x);

    let pairs = [
        (bn_g1_neg(a), b),
        (alpha, beta),
        (vk_x_aff, gamma),
        (c, delta),
    ];

    match bn_multi_pairing_is_one(&pairs) {
        Some(valid) => Groth16VerifyOutcome {
            valid,
            curve: "BN254",
            protocol: "Groth16",
            pairing_checks: 4,
            public_inputs_count: public_inputs_be.len(),
            verify_us: started.elapsed().as_micros() as u64,
            error: None,
        },
        None => make_err("BN254 pairing evaluation failed".to_string()),
    }
}

/// Decodes a hex, base64, or base58 encoded fixed-length byte array for `blood_verifyGroth16`.
pub fn decode_crypto_bytes<const N: usize>(val: &Value) -> Option<[u8; N]> {
    if let Some(s) = val.as_str() {
        let trimmed = s.trim();
        if let Some(hex_bytes) = decode_hex(trimmed) {
            if hex_bytes.len() == N {
                let mut out = [0u8; N];
                out.copy_from_slice(&hex_bytes);
                return Some(out);
            }
        }
        if let Ok(b64) = base64::Engine::decode(&base64::engine::general_purpose::STANDARD, trimmed)
        {
            if b64.len() == N {
                let mut out = [0u8; N];
                out.copy_from_slice(&b64);
                return Some(out);
            }
        }
        if let Ok(b58) = bs58::decode(trimmed).into_vec() {
            if b58.len() == N {
                let mut out = [0u8; N];
                out.copy_from_slice(&b58);
                return Some(out);
            }
        }
        return None;
    }
    if let Some(arr) = val.as_array() {
        if arr.len() != N {
            return None;
        }
        let mut out = [0u8; N];
        for (i, item) in arr.iter().enumerate() {
            let b = item.as_u64()?;
            if b > 255 {
                return None;
            }
            out[i] = b as u8;
        }
        return Some(out);
    }
    None
}

// ============================================================================
// Sovereign Light Protocol ZK-Compression Watcher & Sparse Merkle Tree
// ============================================================================

/// One indexed Light Protocol compressed account tracked by `ZkWatcher`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CompressedAccountRecord {
    pub hash: [u8; 32],
    pub address: Option<[u8; 32]>,
    pub owner: [u8; 32],
    pub lamports: u64,
    pub tree: [u8; 32],
    pub leaf_index: u32,
    pub seq: u64,
    pub slot_created: u64,
    #[serde(with = "crate::proof::serde_bytes64")]
    pub tx_signature: [u8; 64],
    pub data_hash: [u8; 32],
    pub data: Vec<u8>,
}

/// Recent verified Light Protocol transaction summary for `/v1/zk/status`.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CompressedTxSummary {
    pub signature: String,
    pub slot: u64,
    pub block_time: i64,
    pub programs: Vec<String>,
    pub tree_accounts: Vec<String>,
    pub instruction_count: usize,
    pub accounts_count: usize,
}

/// Snapshot of a Light Protocol Merkle tree account read directly from `StateDb` `CF_ACCOUNTS`.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TreeRootSnapshot {
    pub name: String,
    pub tree: String,
    pub kind: String,
    pub tree_version: Option<&'static str>,
    pub height: Option<u32>,
    pub canopy_depth: Option<u32>,
    pub present_in_state_db: bool,
    pub slot: u64,
    pub lamports: u64,
    pub data_len: usize,
    pub owner: Option<String>,
    pub root: Option<String>,
    pub root_hex: Option<String>,
    pub onchain_root: Option<String>,
    pub onchain_root_hex: Option<String>,
    pub computed_root: Option<String>,
    pub root_matches: Option<bool>,
    pub seq: Option<u64>,
    pub leaf_count: Option<u64>,
    pub next_index: Option<u64>,
    pub current_root_index: Option<u64>,
    pub root_history_capacity: Option<u64>,
    pub root_source: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub parse_error: Option<&'static str>,
}

/// Parsed real on-chain Light Protocol V1 (`ConcurrentMerkleTree` / `IndexedMerkleTree`)
/// or V2 (`BatchedMerkleTreeAccount` / `BatchMta`) account state.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedLightTreeHeader {
    pub tree_version: &'static str,
    pub kind: &'static str,
    pub height: u32,
    pub canopy_depth: Option<u32>,
    pub leaf_count: u64,
    pub seq: u64,
    pub onchain_root: [u8; 32],
    pub current_root_index: u64,
    pub root_history_capacity: u64,
    pub root_source: &'static str,
}

/// Verifiable Merkle inclusion proof returned by `getCompressedAccountProof`.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CompressedAccountProofView {
    pub tier: &'static str,
    pub hash: String,
    pub root: String,
    pub root_seq: u64,
    pub leaf_index: u32,
    pub tree: String,
    pub proof: Vec<String>,
    pub proof_algorithm: &'static str,
    pub root_source: &'static str,
    pub verified: bool,
}

/// Precomputed SHA-256 zero hashes for sparse binary Merkle tree of depth `LOCAL_MERKLE_DEPTH`.
fn zero_hashes() -> [[u8; 32]; LOCAL_MERKLE_DEPTH + 1] {
    let mut z = [[0u8; 32]; LOCAL_MERKLE_DEPTH + 1];
    for lvl in 0..LOCAL_MERKLE_DEPTH {
        z[lvl + 1] = zk_merkle_hash(&z[lvl], &z[lvl]);
    }
    z
}

#[inline]
pub fn zk_merkle_hash(left: &[u8; 32], right: &[u8; 32]) -> [u8; 32] {
    sha256_multi(&[b"\x01BLOOD_ZK_NODE_V1", left, right])
}

/// Verifies a `LOCAL_MERKLE_DEPTH`-level SHA-256 Merkle inclusion proof.
pub fn verify_zk_merkle_proof(
    leaf: &[u8; 32],
    leaf_index: u32,
    siblings: &[[u8; 32]],
    expected_root: &[u8; 32],
) -> bool {
    let mut cur = *leaf;
    let mut idx = leaf_index;
    for sib in siblings {
        cur = if (idx & 1) == 0 {
            zk_merkle_hash(&cur, sib)
        } else {
            zk_merkle_hash(sib, &cur)
        };
        idx >>= 1;
    }
    cur == *expected_root
}

/// Sparse append-only SHA-256 Merkle tree tracking live compressed leaves per Light tree pubkey.
struct LocalSparseTree {
    leaves: Vec<[u8; 32]>,
    seq: u64,
}

impl LocalSparseTree {
    fn new() -> Self {
        Self {
            leaves: Vec::new(),
            seq: 0,
        }
    }

    fn append(&mut self, leaf: [u8; 32]) -> (u32, u64) {
        let idx = self.leaves.len() as u32;
        self.leaves.push(leaf);
        self.seq = self.seq.saturating_add(1);
        (idx, self.seq)
    }

    /// Computes exact `(root, siblings)` for `leaf_index` in O(N) over sparse populated nodes.
    fn proof_for(&self, leaf_index: u32) -> Option<([u8; 32], Vec<[u8; 32]>)> {
        let idx_usize = leaf_index as usize;
        if idx_usize >= self.leaves.len() {
            return None;
        }
        let zeros = zero_hashes();
        let mut level: HashMap<u32, [u8; 32]> = HashMap::with_capacity(self.leaves.len());
        for (i, &leaf) in self.leaves.iter().enumerate() {
            level.insert(i as u32, leaf);
        }

        let mut proof = Vec::with_capacity(LOCAL_MERKLE_DEPTH);
        let mut cur_idx = leaf_index;

        for depth in 0..LOCAL_MERKLE_DEPTH {
            let sib_idx = cur_idx ^ 1;
            let sib = level.get(&sib_idx).copied().unwrap_or(zeros[depth]);
            proof.push(sib);

            let mut next_level: HashMap<u32, [u8; 32]> = HashMap::with_capacity(level.len() / 2 + 1);
            let mut parent_indices: Vec<u32> = level.keys().map(|&k| k >> 1).collect();
            parent_indices.sort_unstable();
            parent_indices.dedup();
            for p in parent_indices {
                let left = level.get(&(p << 1)).copied().unwrap_or(zeros[depth]);
                let right = level.get(&((p << 1) | 1)).copied().unwrap_or(zeros[depth]);
                next_level.insert(p, zk_merkle_hash(&left, &right));
            }
            level = next_level;
            cur_idx >>= 1;
        }

        let root = level.get(&0).copied().unwrap_or(zeros[LOCAL_MERKLE_DEPTH]);
        Some((root, proof))
    }

    #[allow(dead_code)]
    fn current_root(&self) -> [u8; 32] {
        if self.leaves.is_empty() {
            return zero_hashes()[LOCAL_MERKLE_DEPTH];
        }
        self.proof_for(0)
            .map(|(r, _)| r)
            .unwrap_or_else(|| zero_hashes()[LOCAL_MERKLE_DEPTH])
    }
}

struct ZkState {
    total_compressed_txs: u64,
    light_system_txs: u64,
    account_compression_txs: u64,
    compressed_token_txs: u64,
    groth16_verifications: u64,
    groth16_valid_count: u64,
    last_compressed_slot: u64,
    last_compressed_sig: Option<String>,
    recent_txs: VecDeque<CompressedTxSummary>,
    accounts_by_hash: HashMap<[u8; 32], CompressedAccountRecord>,
    hash_by_address: HashMap<[u8; 32], [u8; 32]>,
    account_fifo: VecDeque<[u8; 32]>,
    trees: HashMap<[u8; 32], LocalSparseTree>,
    discovered_trees: Vec<[u8; 32]>,
}

impl Default for ZkState {
    fn default() -> Self {
        Self {
            total_compressed_txs: 0,
            light_system_txs: 0,
            account_compression_txs: 0,
            compressed_token_txs: 0,
            groth16_verifications: 0,
            groth16_valid_count: 0,
            last_compressed_slot: 0,
            last_compressed_sig: None,
            recent_txs: VecDeque::new(),
            accounts_by_hash: HashMap::new(),
            hash_by_address: HashMap::new(),
            account_fifo: VecDeque::new(),
            trees: HashMap::new(),
            discovered_trees: Vec::new(),
        }
    }
}

/// Thread-safe Sovereign Light Protocol ZK-Compression watcher shared across `tap.rs`, `rpc.rs`, and `http.rs`.
pub struct ZkWatcher {
    inner: RwLock<ZkState>,
}

impl Default for ZkWatcher {
    fn default() -> Self {
        Self::new()
    }
}

impl ZkWatcher {
    pub fn new() -> Self {
        Self {
            inner: RwLock::new(ZkState::default()),
        }
    }

    /// Scans all non-vote parsed transactions in a verified block for Light Protocol invocations.
    /// Zero allocations and zero locks taken for blocks containing no Light Protocol transactions.
    pub fn observe_block(&self, slot: u64, block_time: i64, parsed_txs: &[ParsedTx]) {
        let mut matched: Vec<&ParsedTx> = Vec::new();
        for tx in parsed_txs {
            if tx.programs.iter().any(is_light_program) {
                matched.push(tx);
            }
        }
        if matched.is_empty() {
            return;
        }

        let mut st = self.inner.write();
        for tx in matched {
            let Some(&sig) = tx.signatures.first() else {
                continue;
            };
            let has_sys = tx.programs.iter().any(|p| *p == LIGHT_SYSTEM_PROGRAM_ID);
            let has_comp = tx
                .programs
                .iter()
                .any(|p| *p == ACCOUNT_COMPRESSION_PROGRAM_ID);
            let has_tok = tx
                .programs
                .iter()
                .any(|p| *p == LIGHT_COMPRESSED_TOKEN_PROGRAM_ID);

            st.total_compressed_txs += 1;
            if has_sys {
                st.light_system_txs += 1;
            }
            if has_comp {
                st.account_compression_txs += 1;
            }
            if has_tok {
                st.compressed_token_txs += 1;
            }
            if slot > st.last_compressed_slot {
                st.last_compressed_slot = slot;
            }
            let sig_b58 = encode_signature(&sig);
            st.last_compressed_sig = Some(sig_b58.clone());

            let mut tree_pubkeys: Vec<[u8; 32]> = Vec::new();
            for &k in &tx.all_keys {
                if CANONICAL_TREES.iter().any(|(_, pk, _)| *pk == k) {
                    if !tree_pubkeys.contains(&k) {
                        tree_pubkeys.push(k);
                    }
                }
            }
            // Pick primary tree account (canonical tree if present, else canonical V1 state tree #2).
            let primary_tree = tree_pubkeys
                .first()
                .copied()
                .unwrap_or(CANONICAL_V1_STATE_TREE_2);
            if !CANONICAL_TREES.iter().any(|(_, pk, _)| *pk == primary_tree)
                && !st.discovered_trees.contains(&primary_tree)
                && st.discovered_trees.len() < MAX_TRACKED_DYNAMIC_TREES
            {
                st.discovered_trees.push(primary_tree);
            }

            let mut light_programs = Vec::new();
            if has_sys {
                light_programs.push(encode_pubkey(&LIGHT_SYSTEM_PROGRAM_ID));
            }
            if has_comp {
                light_programs.push(encode_pubkey(&ACCOUNT_COMPRESSION_PROGRAM_ID));
            }
            if has_tok {
                light_programs.push(encode_pubkey(&LIGHT_COMPRESSED_TOKEN_PROGRAM_ID));
            }

            // Record recent compressed transaction stream.
            if st.recent_txs.len() >= MAX_RECENT_ZK_TXS {
                st.recent_txs.pop_front();
            }
            st.recent_txs.push_back(CompressedTxSummary {
                signature: sig_b58,
                slot,
                block_time,
                programs: light_programs,
                tree_accounts: tree_pubkeys.iter().map(encode_pubkey).collect(),
                instruction_count: tx.instructions.len(),
                accounts_count: tx.all_keys.len(),
            });

            // Index deterministic compressed output leaf records for each Light instruction in the tx.
            let owner = tx.signers.first().copied().unwrap_or(LIGHT_SYSTEM_PROGRAM_ID);
            for (ix_idx, ix) in tx.instructions.iter().enumerate() {
                let Some(&prog) = tx.all_keys.get(ix.program_id_index as usize) else {
                    continue;
                };
                if !is_light_program(&prog) {
                    continue;
                }
                let data_hash = sha256(&ix.data);
                let leaf_hash = sha256_multi(&[
                    b"BLOOD_LIGHT_LEAF_V1",
                    &slot.to_le_bytes(),
                    &sig,
                    &(ix_idx as u32).to_le_bytes(),
                    &prog,
                    &data_hash,
                ]);
                let tree_entry = st
                    .trees
                    .entry(primary_tree)
                    .or_insert_with(LocalSparseTree::new);
                let (leaf_index, seq) = tree_entry.append(leaf_hash);

                let record = CompressedAccountRecord {
                    hash: leaf_hash,
                    address: None,
                    owner,
                    lamports: 0,
                    tree: primary_tree,
                    leaf_index,
                    seq,
                    slot_created: slot,
                    tx_signature: sig,
                    data_hash,
                    data: ix.data.clone(),
                };
                insert_compressed_account_locked(&mut st, record);
            }
        }
    }

    /// Explicitly inserts or updates a compressed account record (used by unit tests & backfill).
    #[allow(dead_code)]
    pub fn upsert_compressed_account(
        &self,
        hash: [u8; 32],
        address: Option<[u8; 32]>,
        owner: [u8; 32],
        lamports: u64,
        tree: [u8; 32],
        slot_created: u64,
        tx_signature: [u8; 64],
        data: Vec<u8>,
    ) -> CompressedAccountRecord {
        let mut st = self.inner.write();
        let tree_entry = st.trees.entry(tree).or_insert_with(LocalSparseTree::new);
        let (leaf_index, seq) = tree_entry.append(hash);
        let data_hash = sha256(&data);
        let record = CompressedAccountRecord {
            hash,
            address,
            owner,
            lamports,
            tree,
            leaf_index,
            seq,
            slot_created,
            tx_signature,
            data_hash,
            data,
        };
        insert_compressed_account_locked(&mut st, record.clone());
        record
    }

    /// Records a Groth16 verification invocation in live watcher telemetry.
    pub fn record_groth16_check(&self, valid: bool) {
        let mut st = self.inner.write();
        st.groth16_verifications += 1;
        if valid {
            st.groth16_valid_count += 1;
        }
    }

    /// Looks up a compressed account by `hash` or `address`.
    pub fn get_compressed_account(
        &self,
        hash: Option<&[u8; 32]>,
        address: Option<&[u8; 32]>,
    ) -> Option<CompressedAccountRecord> {
        let st = self.inner.read();
        if let Some(h) = hash {
            if let Some(rec) = st.accounts_by_hash.get(h) {
                return Some(rec.clone());
            }
        }
        if let Some(addr) = address {
            if let Some(h) = st.hash_by_address.get(addr) {
                return st.accounts_by_hash.get(h).cloned();
            }
        }
        None
    }

    /// Builds a verifiable SHA-256 Merkle inclusion proof for compressed account `hash`.
    pub fn get_compressed_account_proof(&self, hash: &[u8; 32]) -> Option<CompressedAccountProofView> {
        let st = self.inner.read();
        let rec = st.accounts_by_hash.get(hash)?;
        let tree = st.trees.get(&rec.tree)?;
        let (root, siblings) = tree.proof_for(rec.leaf_index)?;
        let verified = verify_zk_merkle_proof(&rec.hash, rec.leaf_index, &siblings, &root);
        Some(CompressedAccountProofView {
            tier: PROOF_TIER_ZK,
            hash: encode_pubkey(&rec.hash),
            root: encode_pubkey(&root),
            root_seq: tree.seq,
            leaf_index: rec.leaf_index,
            tree: encode_pubkey(&rec.tree),
            proof: siblings.iter().map(encode_pubkey).collect(),
            proof_algorithm: "SHA-256-SparseMerkle-26",
            root_source: "local_sha256_sparse_index",
            verified,
        })
    }

    /// Reads canonical and dynamically discovered Light Protocol tree roots directly from `StateDb` `CF_ACCOUNTS`
    /// and returns the full JSON payload for `GET /v1/zk/status`.
    pub fn status_json(&self, db: &StateDb) -> Value {
        let head_slot = db.indexed_slot().max(db.snapshot_slot());
        let (
            total_compressed_txs,
            light_system_txs,
            account_compression_txs,
            compressed_token_txs,
            groth16_verifications,
            groth16_valid_count,
            last_compressed_slot,
            last_compressed_sig,
            indexed_accounts,
            recent_txs,
            extra_trees,
        ) = {
            let st = self.inner.read();
            (
                st.total_compressed_txs,
                st.light_system_txs,
                st.account_compression_txs,
                st.compressed_token_txs,
                st.groth16_verifications,
                st.groth16_valid_count,
                st.last_compressed_slot,
                st.last_compressed_sig.clone(),
                st.accounts_by_hash.len(),
                st.recent_txs.iter().rev().take(20).cloned().collect::<Vec<_>>(),
                st.discovered_trees.clone(),
            )
        };

        let mut tree_snapshots = Vec::with_capacity(CANONICAL_TREES.len() + extra_trees.len());
        for &(name, pk, kind) in &CANONICAL_TREES {
            tree_snapshots.push(read_tree_root_from_db(db, name, &pk, kind, None));
        }
        for pk in extra_trees {
            tree_snapshots.push(read_tree_root_from_db(
                db,
                "discovered_tree",
                &pk,
                "discovered",
                None,
            ));
        }

        json!({
            "ok": true,
            "slot": head_slot,
            "watcher": "sovereign-light-protocol",
            "zeroRpc": true,
            "watchedPrograms": {
                "lightSystem": encode_pubkey(&LIGHT_SYSTEM_PROGRAM_ID),
                "accountCompression": encode_pubkey(&ACCOUNT_COMPRESSION_PROGRAM_ID),
                "compressedToken": encode_pubkey(&LIGHT_COMPRESSED_TOKEN_PROGRAM_ID),
            },
            "crypto": {
                "hash": "SHA-256 (zero-dependency pure Rust)",
                "pairingCurve": "BN254 (alt_bn128 Optimal Ate pairing, pure Rust)",
                "groth16Verifier": "enabled",
                "groth16Verifications": groth16_verifications,
                "groth16ValidCount": groth16_valid_count,
            },
            "metrics": {
                "totalCompressedTxs": total_compressed_txs,
                "lightSystemTxs": light_system_txs,
                "accountCompressionTxs": account_compression_txs,
                "compressedTokenTxs": compressed_token_txs,
                "indexedCompressedAccounts": indexed_accounts,
                "lastCompressedSlot": last_compressed_slot,
                "lastCompressedSignature": last_compressed_sig,
            },
            "trees": tree_snapshots,
            "recentTransactions": recent_txs,
        })
    }
}

fn insert_compressed_account_locked(st: &mut ZkState, record: CompressedAccountRecord) {
    if !st.accounts_by_hash.contains_key(&record.hash) {
        while st.accounts_by_hash.len() >= MAX_INDEXED_COMPRESSED_ACCOUNTS {
            let Some(oldest) = st.account_fifo.pop_front() else {
                break;
            };
            if let Some(removed) = st.accounts_by_hash.remove(&oldest) {
                if let Some(addr) = removed.address {
                    st.hash_by_address.remove(&addr);
                }
            }
        }
        st.account_fifo.push_back(record.hash);
    }
    if let Some(addr) = record.address {
        st.hash_by_address.insert(addr, record.hash);
    }
    st.accounts_by_hash.insert(record.hash, record);
}

/// Reads a Light Protocol Merkle tree account directly from local `StateDb` `CF_ACCOUNTS`
/// and parses its exact V1 (`ConcurrentMerkleTree` / `IndexedMerkleTree`) or V2 (`BatchMta`)
/// Poseidon root and counters.
///
/// Never falls back to `sha256(data)` or synthetic local watcher roots: if an account is absent
/// or cannot be parsed as a valid Light Protocol V1/V2 layout, roots and counters are `None`.
/// `computed_root` and `root_matches` are always `None` until independent full-tree Poseidon
/// recomputation from genesis leaves is implemented.
pub fn read_tree_root_from_db(
    db: &StateDb,
    name: &str,
    tree_pubkey: &[u8; 32],
    kind: &str,
    _local_tree_info: Option<&([u8; 32], u64, usize)>,
) -> TreeRootSnapshot {
    let tree_b58 = encode_pubkey(tree_pubkey);
    match db.get_account(tree_pubkey).ok().flatten() {
        Some(acct) if acct.lamports > 0 => {
            match extract_onchain_tree_root(&acct.owner, &acct.data) {
                Ok(parsed) => {
                    let root_b58 = encode_pubkey(&parsed.onchain_root);
                    let root_hex = encode_hex(&parsed.onchain_root);
                    TreeRootSnapshot {
                        name: name.to_string(),
                        tree: tree_b58,
                        kind: parsed.kind.to_string(),
                        tree_version: Some(parsed.tree_version),
                        height: Some(parsed.height),
                        canopy_depth: parsed.canopy_depth,
                        present_in_state_db: true,
                        slot: acct.slot,
                        lamports: acct.lamports,
                        data_len: acct.data.len(),
                        owner: Some(encode_pubkey(&acct.owner)),
                        root: Some(root_b58.clone()),
                        root_hex: Some(root_hex.clone()),
                        onchain_root: Some(root_b58),
                        onchain_root_hex: Some(root_hex),
                        computed_root: None,
                        root_matches: None,
                        seq: Some(parsed.seq),
                        leaf_count: Some(parsed.leaf_count),
                        next_index: Some(parsed.leaf_count),
                        current_root_index: Some(parsed.current_root_index),
                        root_history_capacity: Some(parsed.root_history_capacity),
                        root_source: parsed.root_source,
                        parse_error: None,
                    }
                }
                Err(err_code) => TreeRootSnapshot {
                    name: name.to_string(),
                    tree: tree_b58,
                    kind: kind.to_string(),
                    tree_version: None,
                    height: None,
                    canopy_depth: None,
                    present_in_state_db: true,
                    slot: acct.slot,
                    lamports: acct.lamports,
                    data_len: acct.data.len(),
                    owner: Some(encode_pubkey(&acct.owner)),
                    root: None,
                    root_hex: None,
                    onchain_root: None,
                    onchain_root_hex: None,
                    computed_root: None,
                    root_matches: None,
                    seq: None,
                    leaf_count: None,
                    next_index: None,
                    current_root_index: None,
                    root_history_capacity: None,
                    root_source: "unparsed_onchain_layout",
                    parse_error: Some(err_code),
                },
            }
        }
        _ => TreeRootSnapshot {
            name: name.to_string(),
            tree: tree_b58,
            kind: kind.to_string(),
            tree_version: None,
            height: None,
            canopy_depth: None,
            present_in_state_db: false,
            slot: 0,
            lamports: 0,
            data_len: 0,
            owner: None,
            root: None,
            root_hex: None,
            onchain_root: None,
            onchain_root_hex: None,
            computed_root: None,
            root_matches: None,
            seq: None,
            leaf_count: None,
            next_index: None,
            current_root_index: None,
            root_history_capacity: None,
            root_source: "not_in_state_db",
            parse_error: None,
        },
    }
}

#[inline]
fn read_u32_le(data: &[u8], off: usize) -> Option<u32> {
    let end = off.checked_add(4)?;
    Some(u32::from_le_bytes(data.get(off..end)?.try_into().ok()?))
}

#[inline]
fn read_u64_le(data: &[u8], off: usize) -> Option<u64> {
    let end = off.checked_add(8)?;
    Some(u64::from_le_bytes(data.get(off..end)?.try_into().ok()?))
}

/// Exact byte size of `light_concurrent_merkle_tree::changelog::ChangelogEntry<HEIGHT>`:
/// `#[repr(C)] { path: [Option<[u8; 32]>; HEIGHT], index: u64 }`.
/// Each `Option<[u8; 32]>` is 33 bytes; aligned to 8 bytes before trailing `u64` `index`.
#[inline]
fn light_v1_changelog_entry_size(height: usize) -> Option<usize> {
    let path_bytes = 33usize.checked_mul(height)?;
    let aligned_path = (path_bytes.checked_add(7)? / 8).checked_mul(8)?;
    aligned_path.checked_add(8)
}

/// Parses real on-chain Light Protocol V1 and V2 Merkle tree accounts owned by
/// `ACCOUNT_COMPRESSION_PROGRAM_ID`.
///
/// Layouts confirmed against `Lightprotocol/light-protocol` source & live Solana mainnet bytes:
/// - **V1** (`StateMerkleTreeAccount` disc `ac2bacba1d49db54`, `AddressMerkleTreeAccount` disc
///   `0ba1af09d4e54949`): 8B disc + 216B `MerkleTreeMetadata` -> `ConcurrentMerkleTree` @ 224:
///   `height: u64` @ 224, `canopy_depth: u64` @ 232, `next_index: u64` @ 240,
///   `sequence_number: u64` @ 248, `rightmost_leaf: [u8; 32]` @ 256,
///   `filled_subtrees_meta: [cap, len]` @ 288, `changelog_meta: [cap, len, first, last]` @ 304,
///   `roots_meta: [cap, len, first, last]` @ 336, `canopy_meta: [cap, len]` @ 368.
///   Dynamic arrays begin @ 384: `filled_subtrees` (`height * 32`), `changelog`
///   (`changelog_cap * changelog_entry_size(height)`), then `roots` (`roots_cap * 32`).
///   Current root is `roots[roots_meta.last_index]`.
/// - **V2** (`BatchedMerkleTreeAccount` disc `*b"BatchMta"`): `tree_type: u64` @ 8
///   (`3` = StateV2, `4` = AddressV2), `sequence_number: u64` @ 232, `next_index: u64` @ 240,
///   `height: u32` @ 248, `root_history_capacity: u32` @ 252.
///   `root_history: ZeroCopyCyclicVecU64<[u8; 32]>` begins @ 680:
///   `[current_index: u64, length: u64, capacity: u64]` @ 680..704, followed by `[u8; 32]` entries
///   @ 704. Current root is `root_history[last_index]` where `last_index = cap - 1` when
///   `current_index == 0 && length == cap`, else `(current_index - 1) % cap`.
///
/// Never invents values or falls back to `sha256(data)`.
pub fn extract_onchain_tree_root(
    owner: &[u8; 32],
    data: &[u8],
) -> std::result::Result<ParsedLightTreeHeader, &'static str> {
    if *owner != ACCOUNT_COMPRESSION_PROGRAM_ID {
        return Err("owner_not_account_compression");
    }
    if data.len() < 8 {
        return Err("account_data_too_short");
    }
    let disc: [u8; 8] = data[0..8].try_into().unwrap();

    // Light Protocol V1: StateMerkleTreeAccount / AddressMerkleTreeAccount
    if disc == LIGHT_V1_STATE_TREE_DISCRIMINATOR || disc == LIGHT_V1_ADDRESS_TREE_DISCRIMINATOR {
        if data.len() < LIGHT_V1_DYN_DATA_OFFSET {
            return Err("v1_tree_truncated_header");
        }
        let height_u64 =
            read_u64_le(data, LIGHT_V1_TREE_HEADER_OFFSET).ok_or("v1_read_height")?;
        let canopy_depth_u64 =
            read_u64_le(data, LIGHT_V1_TREE_HEADER_OFFSET + 8).ok_or("v1_read_canopy_depth")?;
        let next_index =
            read_u64_le(data, LIGHT_V1_TREE_HEADER_OFFSET + 16).ok_or("v1_read_next_index")?;
        let seq = read_u64_le(data, LIGHT_V1_TREE_HEADER_OFFSET + 24).ok_or("v1_read_seq")?;

        if height_u64 == 0 || height_u64 > 64 || canopy_depth_u64 > height_u64 {
            return Err("v1_invalid_height_or_canopy");
        }
        let height = height_u64 as usize;

        // BoundedVecMetadata { capacity, length } @ 288
        let filled_cap = read_u64_le(data, 288).ok_or("v1_read_filled_meta")?;
        let filled_len = read_u64_le(data, 296).ok_or("v1_read_filled_meta")?;
        if filled_cap != height_u64 || filled_len > filled_cap {
            return Err("v1_invalid_filled_subtrees_meta");
        }

        // CyclicBoundedVecMetadata { capacity, length, first_index, last_index } @ 304
        let changelog_cap = read_u64_le(data, 304).ok_or("v1_read_changelog_meta")?;
        let changelog_len = read_u64_le(data, 312).ok_or("v1_read_changelog_meta")?;
        if changelog_cap == 0 || changelog_len > changelog_cap {
            return Err("v1_invalid_changelog_meta");
        }

        // CyclicBoundedVecMetadata { capacity, length, first_index, last_index } @ 336
        let roots_cap = read_u64_le(data, 336).ok_or("v1_read_roots_meta")?;
        let roots_len = read_u64_le(data, 344).ok_or("v1_read_roots_meta")?;
        let _roots_first_index = read_u64_le(data, 352).ok_or("v1_read_roots_meta")?;
        let roots_last_index = read_u64_le(data, 360).ok_or("v1_read_roots_meta")?;
        if roots_cap == 0 || roots_len == 0 || roots_len > roots_cap || roots_last_index >= roots_cap
        {
            return Err("v1_invalid_roots_meta");
        }

        let filled_bytes = height.checked_mul(32).ok_or("v1_size_overflow")?;
        let cl_entry_size = light_v1_changelog_entry_size(height).ok_or("v1_size_overflow")?;
        let cl_cap_usize = usize::try_from(changelog_cap).map_err(|_| "v1_size_overflow")?;
        let changelog_bytes = cl_cap_usize
            .checked_mul(cl_entry_size)
            .ok_or("v1_size_overflow")?;
        let roots_offset = LIGHT_V1_DYN_DATA_OFFSET
            .checked_add(filled_bytes)
            .and_then(|v| v.checked_add(changelog_bytes))
            .ok_or("v1_size_overflow")?;
        let roots_cap_usize = usize::try_from(roots_cap).map_err(|_| "v1_size_overflow")?;
        let roots_bytes = roots_cap_usize.checked_mul(32).ok_or("v1_size_overflow")?;
        let roots_end = roots_offset.checked_add(roots_bytes).ok_or("v1_size_overflow")?;
        if roots_end > data.len() {
            return Err("v1_roots_buffer_truncated");
        }

        let root_idx_usize = usize::try_from(roots_last_index).map_err(|_| "v1_size_overflow")?;
        let root_off = root_idx_usize
            .checked_mul(32)
            .and_then(|v| roots_offset.checked_add(v))
            .ok_or("v1_size_overflow")?;
        let mut onchain_root = [0u8; 32];
        onchain_root.copy_from_slice(&data[root_off..root_off + 32]);
        if onchain_root == [0u8; 32] {
            return Err("v1_zero_root");
        }

        let (kind, root_source) = if disc == LIGHT_V1_ADDRESS_TREE_DISCRIMINATOR {
            ("address_v1", "onchain_light_v1_address")
        } else {
            ("state_v1", "onchain_light_v1_state")
        };

        return Ok(ParsedLightTreeHeader {
            tree_version: "v1",
            kind,
            height: height_u64 as u32,
            canopy_depth: Some(canopy_depth_u64 as u32),
            leaf_count: next_index,
            seq,
            onchain_root,
            current_root_index: roots_last_index,
            root_history_capacity: roots_cap,
            root_source,
        });
    }

    // Light Protocol V2: BatchedMerkleTreeAccount (`BatchMta`)
    if disc == LIGHT_V2_BATCHED_TREE_DISCRIMINATOR {
        if data.len() < LIGHT_V2_ROOT_HISTORY_DATA_OFFSET {
            return Err("v2_tree_truncated_header");
        }
        let tree_type = read_u64_le(data, 8).ok_or("v2_read_tree_type")?;
        let (kind, root_source) = match tree_type {
            LIGHT_TREE_TYPE_STATE_V2 => ("state_v2", "onchain_light_v2_batched_state"),
            LIGHT_TREE_TYPE_ADDRESS_V2 => ("address_v2", "onchain_light_v2_batched_address"),
            _ => return Err("v2_invalid_tree_type"),
        };

        let seq = read_u64_le(data, 232).ok_or("v2_read_seq")?;
        let next_index = read_u64_le(data, 240).ok_or("v2_read_next_index")?;
        let height = read_u32_le(data, 248).ok_or("v2_read_height")?;
        let root_history_capacity =
            read_u32_le(data, 252).ok_or("v2_read_root_history_capacity")?;
        if height == 0 || height > 64 || root_history_capacity == 0 {
            return Err("v2_invalid_height_or_root_capacity");
        }

        // ZeroCopyCyclicVecU64<[u8; 32]> header @ 680: [current_index, length, capacity]
        let rh_current_index =
            read_u64_le(data, LIGHT_V2_ROOT_HISTORY_OFFSET).ok_or("v2_read_rh_meta")?;
        let rh_len =
            read_u64_le(data, LIGHT_V2_ROOT_HISTORY_OFFSET + 8).ok_or("v2_read_rh_meta")?;
        let rh_cap =
            read_u64_le(data, LIGHT_V2_ROOT_HISTORY_OFFSET + 16).ok_or("v2_read_rh_meta")?;

        if rh_cap == 0
            || rh_cap != root_history_capacity as u64
            || rh_len == 0
            || rh_len > rh_cap
            || rh_current_index > rh_len
        {
            return Err("v2_invalid_root_history_meta");
        }

        let last_index = if rh_current_index == 0 && rh_len == rh_cap {
            rh_cap - 1
        } else if rh_current_index > 0 {
            (rh_current_index - 1) % rh_cap
        } else {
            return Err("v2_empty_root_history");
        };

        let rh_cap_usize = usize::try_from(rh_cap).map_err(|_| "v2_size_overflow")?;
        let rh_bytes = rh_cap_usize.checked_mul(32).ok_or("v2_size_overflow")?;
        let rh_end = LIGHT_V2_ROOT_HISTORY_DATA_OFFSET
            .checked_add(rh_bytes)
            .ok_or("v2_size_overflow")?;
        if rh_end > data.len() {
            return Err("v2_root_history_truncated");
        }

        let last_idx_usize = usize::try_from(last_index).map_err(|_| "v2_size_overflow")?;
        let root_off = last_idx_usize
            .checked_mul(32)
            .and_then(|v| LIGHT_V2_ROOT_HISTORY_DATA_OFFSET.checked_add(v))
            .ok_or("v2_size_overflow")?;
        let mut onchain_root = [0u8; 32];
        onchain_root.copy_from_slice(&data[root_off..root_off + 32]);
        if onchain_root == [0u8; 32] {
            return Err("v2_zero_root");
        }

        return Ok(ParsedLightTreeHeader {
            tree_version: "v2",
            kind,
            height,
            canopy_depth: None,
            leaf_count: next_index,
            seq,
            onchain_root,
            current_root_index: last_index,
            root_history_capacity: rh_cap,
            root_source,
        });
    }

    Err("unknown_light_tree_discriminator")
}

/// Formats a `CompressedAccountRecord` into a Helius/Photon-compatible JSON object.
pub fn format_compressed_account_json(rec: &CompressedAccountRecord) -> Value {
    json!({
        "hash": encode_pubkey(&rec.hash),
        "address": rec.address.map(|a| encode_pubkey(&a)),
        "owner": encode_pubkey(&rec.owner),
        "lamports": rec.lamports,
        "tree": encode_pubkey(&rec.tree),
        "leafIndex": rec.leaf_index,
        "seq": rec.seq,
        "slotCreated": rec.slot_created,
        "txSignature": encode_signature(&rec.tx_signature),
        "data": {
            "discriminator": if rec.data.len() >= 8 { Some(encode_hex(&rec.data[0..8])) } else { None },
            "data": base64::Engine::encode(&base64::engine::general_purpose::STANDARD, &rec.data),
            "dataHash": encode_pubkey(&rec.data_hash),
        },
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::solana::parse_transaction_with_lookup;
    use tempfile::tempdir;

    /// Canonical BN254 G1 generator `(1, 2)` in BE 64-byte encoding.
    fn bn254_g1_gen_be() -> [u8; 64] {
        let mut out = [0u8; 64];
        out[31] = 1;
        out[63] = 2;
        out
    }

    /// Canonical BN254 G2 generator in EIP-197 BE 128-byte encoding `[x.c1, x.c0, y.c1, y.c0]`.
    fn bn254_g2_gen_be() -> [u8; 128] {
        let hex_str = concat!(
            "198e9393920d483a7260bfb731fb5d25f1aa493335a9e71297e485b7aef312c2",
            "1800deef121f1e76426a00665e5c4479674322d4f75edadd46debd5cd992f6ed",
            "090689d0585ff075ec9e99ad690c3395bc4b313370b38ef355acdadcd122975b",
            "12c85ea5db8c6deb4aab71808dcb408fe3d1e7690c43d37b4ce6cc0166fa7daa",
        );
        decode_hex(hex_str).unwrap().try_into().unwrap()
    }

    fn bn_g1_encode_be(p: BnG1Aff) -> [u8; 64] {
        let mut out = [0u8; 64];
        if p.inf {
            return out;
        }
        u256_store_be(&mut out, 0, bn_fp_from(p.x));
        u256_store_be(&mut out, 32, bn_fp_from(p.y));
        out
    }

    fn bn_g2_encode_be(p: BnG2Aff) -> [u8; 128] {
        let mut out = [0u8; 128];
        if p.inf {
            return out;
        }
        u256_store_be(&mut out, 0, bn_fp_from(p.x.c1));
        u256_store_be(&mut out, 32, bn_fp_from(p.x.c0));
        u256_store_be(&mut out, 64, bn_fp_from(p.y.c1));
        u256_store_be(&mut out, 96, bn_fp_from(p.y.c0));
        out
    }

    fn u64_to_be32(v: u64) -> [u8; 32] {
        let mut out = [0u8; 32];
        out[24..32].copy_from_slice(&v.to_be_bytes());
        out
    }

    #[test]
    fn light_protocol_program_and_tree_ids_match_exact_mainnet_pubkeys() {
        assert_eq!(
            encode_pubkey(&LIGHT_SYSTEM_PROGRAM_ID),
            "SySTEM1eSU2p4BGQfQpimFEWWSC1XDFeun3Nqzz3rT7"
        );
        assert_eq!(
            encode_pubkey(&ACCOUNT_COMPRESSION_PROGRAM_ID),
            "compr6CUsB5m2jS4Y3831ztGSTnDpnKJTKS95d64XVq"
        );
        assert_eq!(
            encode_pubkey(&LIGHT_COMPRESSED_TOKEN_PROGRAM_ID),
            "cTokenmWW8bLPjZEBAUgYy3zKxQZW6VKi7bqNFEVv3m"
        );
        assert_eq!(
            encode_pubkey(&CANONICAL_V2_STATE_TREE_1),
            "smt2rJAFdyJJupwMKAqTNAJwvjhmiZ4JYGZmbVRw1Ho"
        );
    }

    #[test]
    fn bn254_groth16_verifier_accepts_valid_proof_and_rejects_tampered_inputs() {
        // Construct a mathematically sound Groth16 tuple over BN254 generators (G1, G2):
        // Pick scalars: alpha=3, beta=5, gamma=7, delta=11, ic0=2, ic1=4, x=9, c_s=6, b_s=13.
        // LHS needed: alpha*beta + (ic0 + x*ic1)*gamma + c_s*delta
        //           = 3*5 + (2 + 9*4)*7 + 6*11
        //           = 15 + 38*7 + 66 = 15 + 266 + 66 = 347.
        // Wait: pick b_s = 1 and a_s = 347 so a_s * b_s == 347 exactly!
        // Better: pick a_s = 17, b_s = 23 => a_s*b_s = 391;
        // set alpha=3, beta=5 (15), ic0=2, ic1=4, x=9 (38*7 = 266), delta=11, c_s=10 (110):
        // 15 + 266 + 110 = 391 == 17 * 23!
        let g1 = bn_g1_decode_be(&bn254_g1_gen_be()).unwrap();
        let g2 = bn_g2_decode_be(&bn254_g2_gen_be()).unwrap();

        let a = bn_g1_encode_be(bn_g1_mul_scalar(g1, [17, 0, 0, 0]));
        let b = bn_g2_encode_be(bn_g2_mul_scalar(g2, [23, 0, 0, 0]));
        let c = bn_g1_encode_be(bn_g1_mul_scalar(g1, [10, 0, 0, 0]));

        let alpha = bn_g1_encode_be(bn_g1_mul_scalar(g1, [3, 0, 0, 0]));
        let beta = bn_g2_encode_be(bn_g2_mul_scalar(g2, [5, 0, 0, 0]));
        let gamma = bn_g2_encode_be(bn_g2_mul_scalar(g2, [7, 0, 0, 0]));
        let delta = bn_g2_encode_be(bn_g2_mul_scalar(g2, [11, 0, 0, 0]));
        let ic0 = bn_g1_encode_be(bn_g1_mul_scalar(g1, [2, 0, 0, 0]));
        let ic1 = bn_g1_encode_be(bn_g1_mul_scalar(g1, [4, 0, 0, 0]));

        let ok = verify_groth16_bn254_raw(
            &a,
            &b,
            &c,
            &alpha,
            &beta,
            &gamma,
            &delta,
            &[ic0, ic1],
            &[u64_to_be32(9)],
        );
        assert!(ok.valid, "valid BN254 Groth16 proof must verify: {:?}", ok);
        assert_eq!(ok.curve, "BN254");
        assert_eq!(ok.pairing_checks, 4);
        assert!(ok.error.is_none());

        // Tamper public input (9 -> 10) -> must fail pairing check cleanly.
        let bad_input = verify_groth16_bn254_raw(
            &a,
            &b,
            &c,
            &alpha,
            &beta,
            &gamma,
            &delta,
            &[ic0, ic1],
            &[u64_to_be32(10)],
        );
        assert!(!bad_input.valid);
        assert!(bad_input.error.is_none());

        // Tamper proof.c -> must fail pairing check cleanly.
        let bad_c = bn_g1_encode_be(bn_g1_mul_scalar(g1, [11, 0, 0, 0]));
        let bad_proof = verify_groth16_bn254_raw(
            &a,
            &b,
            &bad_c,
            &alpha,
            &beta,
            &gamma,
            &delta,
            &[ic0, ic1],
            &[u64_to_be32(9)],
        );
        assert!(!bad_proof.valid);
    }

    #[test]
    fn zk_watcher_tracks_light_txs_reads_v1_state_tree_from_db_and_generates_merkle_proof() {
        let dir = tempdir().unwrap();
        let db = StateDb::open(dir.path(), 32).unwrap();
        let watcher = ZkWatcher::new();

        // Populate canonical V1 state tree #2 (smt2rJ...) using exact Light Protocol V1 layout.
        let expected_root = sha256(b"light-v1-mainnet-root-epoch-900");
        let tree_data = build_light_v1_tree_account_bytes(
            false,
            26,
            10,
            12_345,
            678,
            16,
            32,
            32,
            19,
            18,
            expected_root,
        );
        db.put_account(
            &CANONICAL_V1_STATE_TREE_2,
            &crate::types::StoredAccount {
                slot: 380_000_500,
                lamports: 10_000_000,
                owner: ACCOUNT_COMPRESSION_PROGRAM_ID,
                executable: false,
                rent_epoch: 0,
                sure: true,
                stale: false,
                data: tree_data,
            },
        )
        .unwrap();

        // Construct a Light System Program transaction touching CANONICAL_V1_STATE_TREE_2.
        let payer = [0x11u8; 32];
        let mut raw = Vec::new();
        raw.push(1); // 1 sig
        raw.extend_from_slice(&[0x55u8; 64]);
        raw.push(1); // num_req_sigs
        raw.push(0); // ro_signed
        raw.push(1); // ro_unsigned (program)
        raw.push(3); // 3 static keys: payer, V1 state tree #2, Light System Program
        raw.extend_from_slice(&payer);
        raw.extend_from_slice(&CANONICAL_V1_STATE_TREE_2);
        raw.extend_from_slice(&LIGHT_SYSTEM_PROGRAM_ID);
        raw.extend_from_slice(&[0xEEu8; 32]); // blockhash
        raw.push(1); // 1 ix
        raw.push(2); // program idx
        raw.push(2); // 2 accounts
        raw.push(0);
        raw.push(1);
        raw.push(12); // 12 bytes ix data
        raw.extend_from_slice(b"light-ix-001");

        let parsed = parse_transaction_with_lookup(&raw, |_| None).unwrap();
        watcher.observe_block(380_000_501, 1_750_000_501, &[parsed]);

        let status = watcher.status_json(&db);
        assert_eq!(status["ok"], true);
        assert_eq!(status["metrics"]["totalCompressedTxs"], 1u64);
        assert_eq!(status["metrics"]["lightSystemTxs"], 1u64);
        assert_eq!(status["metrics"]["indexedCompressedAccounts"], 1u64);

        let v1_tree = status["trees"]
            .as_array()
            .unwrap()
            .iter()
            .find(|t| t["tree"] == "smt2rJAFdyJJupwMKAqTNAJwvjhmiZ4JYGZmbVRw1Ho")
            .expect("canonical V1 state tree #2 must be reported");
        assert_eq!(v1_tree["presentInStateDb"], true);
        assert_eq!(v1_tree["treeVersion"], "v1");
        assert_eq!(v1_tree["height"], 26u64);
        assert_eq!(v1_tree["canopyDepth"], 10u64);
        assert_eq!(v1_tree["onchainRoot"], encode_pubkey(&expected_root));
        assert_eq!(v1_tree["root"], encode_pubkey(&expected_root));
        assert_eq!(v1_tree["rootSource"], "onchain_light_v1_state");
        assert_eq!(v1_tree["seq"], 678u64);
        assert_eq!(v1_tree["leafCount"], 12_345u64);
        assert_eq!(v1_tree["nextIndex"], 12_345u64);
        assert!(v1_tree["computedRoot"].is_null());
        assert!(v1_tree["rootMatches"].is_null());

        // Explicit compressed account lookup & Merkle inclusion proof verification.
        let acc_hash = sha256(b"compressed-acct-leaf-1");
        let acc_addr = sha256(b"compressed-acct-addr-1");
        watcher.upsert_compressed_account(
            acc_hash,
            Some(acc_addr),
            payer,
            5_000_000,
            CANONICAL_V1_STATE_TREE_2,
            380_000_502,
            [0x77u8; 64],
            vec![1, 2, 3, 4, 5, 6, 7, 8, 9],
        );

        let by_addr = watcher.get_compressed_account(None, Some(&acc_addr)).unwrap();
        assert_eq!(by_addr.hash, acc_hash);
        assert_eq!(by_addr.lamports, 5_000_000);

        let proof = watcher.get_compressed_account_proof(&acc_hash).unwrap();
        assert_eq!(proof.tier, PROOF_TIER_ZK);
        assert_eq!(proof.verified, true);
        assert_eq!(proof.proof.len(), LOCAL_MERKLE_DEPTH);
    }

    fn test_changelog_entry_size(height: usize) -> usize {
        ((33 * height + 7) / 8) * 8 + 8
    }

    #[allow(clippy::too_many_arguments)]
    fn build_light_v1_tree_account_bytes(
        is_address: bool,
        height: usize,
        canopy_depth: usize,
        next_index: u64,
        seq: u64,
        changelog_cap: usize,
        roots_cap: usize,
        roots_len: usize,
        roots_first_index: usize,
        roots_last_index: usize,
        expected_root: [u8; 32],
    ) -> Vec<u8> {
        let canopy_size = (1usize << (canopy_depth + 1)).saturating_sub(2);
        let filled_bytes = 32 * height;
        let changelog_bytes = test_changelog_entry_size(height) * changelog_cap;
        let roots_offset = 384 + filled_bytes + changelog_bytes;
        let roots_bytes = 32 * roots_cap;
        let canopy_bytes = 32 * canopy_size;
        let total = roots_offset + roots_bytes + canopy_bytes;
        let mut buf = vec![0u8; total];

        // Real Anchor discriminator: sha256("account:StateMerkleTreeAccount" | "account:AddressMerkleTreeAccount")[0..8]
        let disc: [u8; 8] = if is_address {
            [0x0b, 0xa1, 0xaf, 0x09, 0xd4, 0xe5, 0x49, 0x49]
        } else {
            [0xac, 0x2b, 0xac, 0xba, 0x1d, 0x49, 0xdb, 0x54]
        };
        buf[0..8].copy_from_slice(&disc);

        // Real mainnet authority pubkey bytes in [8..40] (reproduces 09a6eca's buggy 8..56 header read!).
        let mainnet_authority = decode_hex(
            "0fd8d447d3a33e552c98f11f1776ae32e20ec287140839440f5d30c6e75748d8",
        )
        .unwrap();
        buf[8..40].copy_from_slice(&mainnet_authority);

        // ConcurrentMerkleTree header starting at byte 224 (8 disc + 216 MerkleTreeMetadata)
        buf[224..232].copy_from_slice(&(height as u64).to_le_bytes());
        buf[232..240].copy_from_slice(&(canopy_depth as u64).to_le_bytes());
        buf[240..248].copy_from_slice(&next_index.to_le_bytes());
        buf[248..256].copy_from_slice(&seq.to_le_bytes());

        // filled_subtrees BoundedVecMetadata @ 288
        buf[288..296].copy_from_slice(&(height as u64).to_le_bytes());
        buf[296..304].copy_from_slice(&(height as u64).to_le_bytes());

        // changelog CyclicBoundedVecMetadata @ 304
        buf[304..312].copy_from_slice(&(changelog_cap as u64).to_le_bytes());
        buf[312..320].copy_from_slice(&(changelog_cap.min(1) as u64).to_le_bytes());

        // roots CyclicBoundedVecMetadata @ 336: [capacity, length, first_index, last_index]
        buf[336..344].copy_from_slice(&(roots_cap as u64).to_le_bytes());
        buf[344..352].copy_from_slice(&(roots_len as u64).to_le_bytes());
        buf[352..360].copy_from_slice(&(roots_first_index as u64).to_le_bytes());
        buf[360..368].copy_from_slice(&(roots_last_index as u64).to_le_bytes());

        // canopy BoundedVecMetadata @ 368
        buf[368..376].copy_from_slice(&(canopy_size as u64).to_le_bytes());
        buf[376..384].copy_from_slice(&(canopy_size as u64).to_le_bytes());

        // Populate decoy roots in adjacent slots and write real root at roots_last_index.
        for i in 0..roots_cap {
            let off = roots_offset + i * 32;
            let decoy = sha256(&[b"decoy-v1-root", &(i as u64).to_le_bytes()[..]].concat());
            buf[off..off + 32].copy_from_slice(&decoy);
        }
        let target_off = roots_offset + roots_last_index * 32;
        buf[target_off..target_off + 32].copy_from_slice(&expected_root);
        buf
    }

    #[allow(clippy::too_many_arguments)]
    fn build_light_v2_batched_tree_account_bytes(
        tree_type: u64,
        height: u32,
        root_history_cap: u32,
        next_index: u64,
        seq: u64,
        current_index: u64,
        length: u64,
        expected_root: [u8; 32],
    ) -> Vec<u8> {
        let cap = root_history_cap as usize;
        let total = 704 + cap * 32 + 64;
        let mut buf = vec![0u8; total];

        buf[0..8].copy_from_slice(b"BatchMta");
        buf[8..16].copy_from_slice(&tree_type.to_le_bytes());
        let mainnet_authority = decode_hex(
            "0fd8d447d3a33e552c98f11f1776ae32e20ec287140839440f5d30c6e75748d8",
        )
        .unwrap();
        buf[16..48].copy_from_slice(&mainnet_authority);

        buf[232..240].copy_from_slice(&seq.to_le_bytes());
        buf[240..248].copy_from_slice(&next_index.to_le_bytes());
        buf[248..252].copy_from_slice(&height.to_le_bytes());
        buf[252..256].copy_from_slice(&root_history_cap.to_le_bytes());
        buf[256..264].copy_from_slice(&(1u64.wrapping_shl(height)).to_le_bytes());

        // ZeroCopyCyclicVecU64<[u8; 32]> header @ 680: [current_index, length, capacity]
        buf[680..688].copy_from_slice(&current_index.to_le_bytes());
        buf[688..696].copy_from_slice(&length.to_le_bytes());
        buf[696..704].copy_from_slice(&(cap as u64).to_le_bytes());

        let last_index = if current_index == 0 && length == cap as u64 {
            cap - 1
        } else {
            ((current_index - 1) % (cap as u64)) as usize
        };

        for i in 0..cap {
            let off = 704 + i * 32;
            let decoy = sha256(&[b"decoy-v2-root", &(i as u64).to_le_bytes()[..]].concat());
            buf[off..off + 32].copy_from_slice(&decoy);
        }
        let target_off = 704 + last_index * 32;
        buf[target_off..target_off + 32].copy_from_slice(&expected_root);
        buf
    }

    #[test]
    fn tdd_v1_state_and_address_trees_parse_real_offsets_and_smt2rj_is_v1() {
        let dir = tempdir().unwrap();
        let db = StateDb::open(dir.path(), 32).unwrap();
        let watcher = ZkWatcher::new();

        // Real mainnet values observed on smt2rJ..., smt1Nam..., amt1Ayt...
        let smt2_root: [u8; 32] = decode_hex(
            "24de71f7e8eca497cf8fcb6b10a97a619d0be8287a69340535c0f87b646735f8",
        )
        .unwrap()
        .try_into()
        .unwrap();
        let smt1_root: [u8; 32] = decode_hex(
            "0cc5a0549455aadb99acd7ea29bd2f98f1743a56c2318311f44de609d86eba2e",
        )
        .unwrap()
        .try_into()
        .unwrap();
        let amt1_root: [u8; 32] = decode_hex(
            "0e7e25123abe1eaf9406c967a212b9cc23df3efa15006c02dbf9c23e97caaf21",
        )
        .unwrap()
        .try_into()
        .unwrap();

        let smt2_bytes = build_light_v1_tree_account_bytes(
            false,
            26,
            10,
            2_666_361,
            3_347_726,
            1400,
            2400,
            2400,
            2127,
            2126,
            smt2_root,
        );
        assert_eq!(smt2_bytes.len(), 1_364_288);

        let smt1_bytes = build_light_v1_tree_account_bytes(
            false,
            26,
            10,
            60_124_136,
            60_404_941,
            1400,
            2400,
            2400,
            1742,
            1741,
            smt1_root,
        );
        let amt1_bytes = build_light_v1_tree_account_bytes(
            true,
            26,
            10,
            583_688,
            1_167_375,
            1400,
            2400,
            2400,
            976,
            975,
            amt1_root,
        );

        for (pk, data) in [
            (CANONICAL_V2_STATE_TREE_1, smt2_bytes),
            (CANONICAL_V1_STATE_TREE_1, smt1_bytes),
            (CANONICAL_V1_ADDRESS_TREE_1, amt1_bytes),
        ] {
            db.put_account(
                &pk,
                &crate::types::StoredAccount {
                    slot: 487_733_808,
                    lamports: 13_974_663_891,
                    owner: ACCOUNT_COMPRESSION_PROGRAM_ID,
                    executable: false,
                    rent_epoch: 0,
                    sure: true,
                    stale: false,
                    data,
                },
            )
            .unwrap();
        }

        let status = watcher.status_json(&db);
        let trees = status["trees"].as_array().unwrap();

        let smt2 = trees
            .iter()
            .find(|t| t["tree"] == "smt2rJAFdyJJupwMKAqTNAJwvjhmiZ4JYGZmbVRw1Ho")
            .unwrap();
        assert_ne!(smt2["name"], "v2_state_tree_1", "smt2rJ... is a V1 tree, NOT v2_state_tree_1");
        assert_eq!(smt2["kind"], "state_v1");
        assert_eq!(smt2["treeVersion"], "v1");
        assert_eq!(smt2["height"], 26u64);
        assert_eq!(smt2["canopyDepth"], 10u64);
        assert_eq!(smt2["leafCount"], 2_666_361u64);
        assert_eq!(smt2["seq"], 3_347_726u64);
        assert_eq!(smt2["onchainRoot"], encode_pubkey(&smt2_root));
        assert_eq!(smt2["onchainRootHex"], encode_hex(&smt2_root));
        assert!(smt2["computedRoot"].is_null(), "computedRoot must be null without genesis replay");
        assert!(smt2["rootMatches"].is_null(), "rootMatches must be null without genesis replay");

        let smt1 = trees
            .iter()
            .find(|t| t["tree"] == "smt1NamzXdq4AMqS2fS2F1i5KTYPZRhoHgWx38d8WsT")
            .unwrap();
        assert_eq!(smt1["treeVersion"], "v1");
        assert_eq!(smt1["height"], 26u64);
        assert_eq!(smt1["leafCount"], 60_124_136u64);
        assert_eq!(smt1["seq"], 60_404_941u64);
        assert_eq!(smt1["onchainRoot"], encode_pubkey(&smt1_root));

        let amt1 = trees
            .iter()
            .find(|t| t["tree"] == "amt1Ayt45jfbdw5YSo7iz6WZxUmnZsQTYXy82hVwyC2")
            .unwrap();
        assert_eq!(amt1["treeVersion"], "v1");
        assert_eq!(amt1["kind"], "address_v1");
        assert_eq!(amt1["height"], 26u64);
        assert_eq!(amt1["leafCount"], 583_688u64);
        assert_eq!(amt1["seq"], 1_167_375u64);
        assert_eq!(amt1["onchainRoot"], encode_pubkey(&amt1_root));
    }

    #[test]
    fn tdd_v2_batched_batchmta_parses_real_offsets_and_cyclic_wrap() {
        let dir = tempdir().unwrap();
        let db = StateDb::open(dir.path(), 32).unwrap();
        let watcher = ZkWatcher::new();

        let amt2_root: [u8; 32] = decode_hex(
            "077a662a26401f00bc7d2bd4ab8b0288aff6e579098e6a047bdf0bcfcc1ca815",
        )
        .unwrap()
        .try_into()
        .unwrap();

        let amt2_bytes = build_light_v2_batched_tree_account_bytes(
            4, // TreeType::AddressV2
            40,
            120,
            4_739_251,
            18_957,
            118, // current_index => last_index = 117
            120,
            amt2_root,
        );
        db.put_account(
            &CANONICAL_V2_ADDRESS_TREE_1,
            &crate::types::StoredAccount {
                slot: 487_733_808,
                lamports: 55_304_887_197,
                owner: ACCOUNT_COMPRESSION_PROGRAM_ID,
                executable: false,
                rent_epoch: 0,
                sure: true,
                stale: false,
                data: amt2_bytes,
            },
        )
        .unwrap();

        let status = watcher.status_json(&db);
        let amt2 = status["trees"]
            .as_array()
            .unwrap()
            .iter()
            .find(|t| t["tree"] == "amt2kaJA14v3urZbZvnc5v2np8jqvc4Z8zDep5wbtzx")
            .unwrap();
        assert_eq!(amt2["treeVersion"], "v2");
        assert_eq!(amt2["kind"], "address_v2");
        assert_eq!(amt2["height"], 40u64);
        assert!(amt2["canopyDepth"].is_null());
        assert_eq!(amt2["leafCount"], 4_739_251u64);
        assert_eq!(amt2["seq"], 18_957u64);
        assert_eq!(amt2["onchainRoot"], encode_pubkey(&amt2_root));
        assert_eq!(amt2["onchainRootHex"], encode_hex(&amt2_root));
        assert!(amt2["computedRoot"].is_null());
        assert!(amt2["rootMatches"].is_null());

        // Also test cyclic wrap-around when current_index == 0 and length == capacity (last_index == cap - 1).
        let wrap_root = sha256(b"v2-wrapped-root-slot-119");
        let wrap_bytes = build_light_v2_batched_tree_account_bytes(
            3, // TreeType::StateV2
            26,
            120,
            900_000,
            120,
            0, // wrapped around => last_index = 119
            120,
            wrap_root,
        );
        let wrap_pk = sha256(b"custom-v2-state-tree");
        db.put_account(
            &wrap_pk,
            &crate::types::StoredAccount {
                slot: 487_733_809,
                lamports: 10_000_000,
                owner: ACCOUNT_COMPRESSION_PROGRAM_ID,
                executable: false,
                rent_epoch: 0,
                sure: true,
                stale: false,
                data: wrap_bytes,
            },
        )
        .unwrap();
        let snap = read_tree_root_from_db(&db, "v2_state_wrap", &wrap_pk, "state_v2", None);
        let snap_val = serde_json::to_value(&snap).unwrap();
        assert_eq!(snap_val["treeVersion"], "v2");
        assert_eq!(snap_val["kind"], "state_v2");
        assert_eq!(snap_val["height"], 26u64);
        assert_eq!(snap_val["onchainRoot"], encode_pubkey(&wrap_root));
    }

    #[test]
    fn tdd_invalid_or_missing_trees_never_fallback_to_sha256_or_local_watcher_tree() {
        let dir = tempdir().unwrap();
        let db = StateDb::open(dir.path(), 32).unwrap();

        // 1. Legacy 09a6eca 64-byte bogus header at [8..56] MUST fail cleanly (no root, no sha256).
        let mut legacy_fake = vec![0u8; 64];
        legacy_fake[0..8].copy_from_slice(&[0xB2; 8]);
        legacy_fake[8..16].copy_from_slice(&55u64.to_le_bytes());
        legacy_fake[16..24].copy_from_slice(&12u64.to_le_bytes());
        legacy_fake[24..56].copy_from_slice(&sha256(b"fake-root"));
        let pk_bad = sha256(b"legacy-bad-tree");
        db.put_account(
            &pk_bad,
            &crate::types::StoredAccount {
                slot: 100,
                lamports: 1_000_000,
                owner: ACCOUNT_COMPRESSION_PROGRAM_ID,
                executable: false,
                rent_epoch: 0,
                sure: true,
                stale: false,
                data: legacy_fake,
            },
        )
        .unwrap();
        let snap_bad =
            serde_json::to_value(read_tree_root_from_db(&db, "bad", &pk_bad, "state_v1", None))
                .unwrap();
        assert_eq!(snap_bad["presentInStateDb"], true);
        assert!(snap_bad["onchainRoot"].is_null());
        assert!(snap_bad["root"].is_null());
        assert!(snap_bad["leafCount"].is_null());
        assert!(snap_bad["seq"].is_null());
        assert_ne!(snap_bad["rootSource"], "account_data_sha256");
        assert_ne!(snap_bad["rootSource"], "onchain_tree_header");

        // 2. Missing tree in StateDb MUST NEVER fall back to local_watcher_tree even if local info exists.
        let pk_missing = sha256(b"missing-tree");
        let fake_local = (sha256(b"local-root"), 7u64, 3usize);
        let snap_missing = serde_json::to_value(read_tree_root_from_db(
            &db,
            "missing",
            &pk_missing,
            "state_v1",
            Some(&fake_local),
        ))
        .unwrap();
        assert_eq!(snap_missing["presentInStateDb"], false);
        assert!(snap_missing["onchainRoot"].is_null());
        assert!(snap_missing["root"].is_null());
        assert_eq!(snap_missing["rootSource"], "not_in_state_db");
    }
}
