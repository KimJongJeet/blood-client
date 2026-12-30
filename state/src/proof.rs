//! BLOOD-PROOF cryptographic engine:
//! - Pure-Rust zero-dependency SHA-256, SHA-512, and RFC 8032 Ed25519 sign/verify.
//! - Exact Solana 20-byte-truncated SHA-256 `blockIdBranch` Merkle proofs (`fecRoot ∈ blockId`).
//! - Rolling `CF_PROOFS` storage DTOs (`StoredBlockProof`, `FecSetProof`).
//! - Brutally honest 3-tier proof-carrying RPC generation:
//!   - Tier 1 (`L1_CRYPTOGRAPHIC_PROOF`): Block / Blockhash / Tx proofs anchored to leader-signed
//!     FEC roots and 20-byte-truncated SHA-256 `blockIdBranch`.
//!   - Tier 2 (`FRAUD_PROVABLE_ATTESTATION`): Account / Balance proofs with explicit SIMD-0215
//!     `AccountsLtHash` boundary disclosure, Tier-1 L1 block anchor, `lastWriteSig`, and
//!     non-repudiable Ed25519 signed Blood attestation receipt.

use crate::db::StateDb;
use crate::manifest::EpochBlsSet;
use crate::schedule::SolanaEpochSchedule;
use crate::solana::find_in_entries;
use crate::types::{encode_pubkey, encode_signature, AddrSigEntry, StoredAccount, StoredTx};
use base64::engine::general_purpose::STANDARD as BASE64;
use base64::Engine as _;
use rand::rngs::OsRng;
use rand::RngCore;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::time::{SystemTime, UNIX_EPOCH};

/// Explicit Tier-1 proof label for independently verifiable L1 block/blockhash/tx proofs.
pub const PROOF_TIER_L1: &str = "L1_CRYPTOGRAPHIC_PROOF";
/// Explicit Tier-2 proof label for fraud-provable account/balance attestations.
pub const PROOF_TIER_ATTESTATION: &str = "FRAUD_PROVABLE_ATTESTATION";
/// Explicit Tier-3 proof label for Light Protocol ZK-compression proofs.
pub const PROOF_TIER_ZK: &str = "ZK_COMPRESSION_PROOF";

/// Brutally honest SIMD-0215 boundary disclosure attached to every Tier-2 account/balance proof.
pub const L1_BOUNDARY_NOTE: &str = "SIMD-0215 AccountsLtHash is an additive homomorphic lattice hash without sublinear account inclusion proofs; verified via Tier-1 L1 block anchor + last-write tx + non-repudiable Blood Ed25519 receipt";

/// The version of the account receipts (Tier 2).
pub const PROOF_VERSION_V2: u64 = 2;

/// The version of the proofs of blocks and transactions (Tier 1). It shows a transaction from the start of its entry
/// batch on, and that the blockhash is the last one of its block. What came before showed only that some bytes stand
/// somewhere in a shred, so nobody should take it for a proof.
pub const PROOF_VERSION_V3: u64 = 3;

/// Solana shred Merkle leaf domain separator (`node/shred.blood::shred_leaf_hash`).
const SOLANA_MERKLE_SHREDS_LEAF_PREFIX: &[u8] = b"\x00SOLANA_MERKLE_SHREDS_LEAF";

/// Solana shred Merkle tree internal node domain separator (`node/shred.blood::tree_node`).
const SOLANA_MERKLE_SHREDS_NODE_PREFIX: &[u8] = b"\x01SOLANA_MERKLE_SHREDS_NODE";

/// Solana shred Merkle branch truncation width (first 20 bytes of SHA-256).
const MERKLE_STEP_BYTES: usize = 20;

/// Solana Chained Merkle data shred constants matching `node/shred.blood`.
const SHRED_SIZE: usize = 1203;
const SHRED_SEAL_LEN: usize = 64;
const SHRED_DATA_HEADER_LEN: usize = 88;
const SHRED_SET_SIZE: u32 = 32;

/// A receipt is anchored to a block at most this many slots before its own: leaders skip some.
const MAX_ANCHOR_STEPS_BACK: u64 = 32;

/// Domain prefix for V2 full-field account state commitments (`compute_account_commitment_v2`).
const ACCOUNT_STATE_V2_PREFIX: &[u8] = b"BLOOD_ACCOUNT_STATE_V2";

/// Domain prefix for Blood Ed25519 Tier-2 attestation receipts (V2 full-field reconstruction).
const RECEIPT_V2_DOMAIN_PREFIX: &[u8] = b"BLOOD_PROOF_RECEIPT_V2";

/// Custom serde adapter for `[u8; 64]` so `bincode` and `serde_json` handle 64-byte Ed25519 seals.
pub mod serde_bytes64 {
    use serde::de::{Error, SeqAccess, Visitor};
    use serde::ser::SerializeTuple;
    use serde::{Deserializer, Serializer};
    use std::fmt;

    pub fn serialize<S>(bytes: &[u8; 64], serializer: S) -> Result<S::Ok, S::Error>
    where
        S: Serializer,
    {
        let mut tup = serializer.serialize_tuple(64)?;
        for b in bytes {
            tup.serialize_element(b)?;
        }
        tup.end()
    }

    pub fn deserialize<'de, D>(deserializer: D) -> Result<[u8; 64], D::Error>
    where
        D: Deserializer<'de>,
    {
        struct Bytes64Visitor;

        impl<'de> Visitor<'de> for Bytes64Visitor {
            type Value = [u8; 64];

            fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str("a 64-byte array")
            }

            fn visit_seq<A>(self, mut seq: A) -> Result<Self::Value, A::Error>
            where
                A: SeqAccess<'de>,
            {
                let mut out = [0u8; 64];
                for (idx, slot) in out.iter_mut().enumerate() {
                    *slot = seq
                        .next_element()?
                        .ok_or_else(|| Error::invalid_length(idx, &self))?;
                }
                Ok(out)
            }

            fn visit_bytes<E>(self, v: &[u8]) -> Result<Self::Value, E>
            where
                E: Error,
            {
                if v.len() != 64 {
                    return Err(Error::invalid_length(v.len(), &self));
                }
                let mut out = [0u8; 64];
                out.copy_from_slice(v);
                Ok(out)
            }
        }

        deserializer.deserialize_tuple(64, Bytes64Visitor)
    }
}

/// One FEC set Merkle root and its leader Ed25519 signature (`fec_seal`) from `BTAP_TYPE_BLOCK_PROOF`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FecSetProof {
    pub fec_root: [u8; 32],
    #[serde(with = "serde_bytes64")]
    pub fec_seal: [u8; 64],
}

/// Rolling `CF_PROOFS` block proof record decoded from `BTAP_TYPE_BLOCK_PROOF = 6`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct StoredBlockProof {
    pub slot: u64,
    pub parent_slot: u64,
    pub made_ms: u64,
    pub sig_count: u64,
    pub leader: [u8; 32],
    pub block_id: [u8; 32],
    pub bank_hash: [u8; 32],
    pub last_blockhash: [u8; 32],
    pub fec_sets: Vec<FecSetProof>,
}

// ============================================================================
// Pure-Rust Zero-Dependency SHA-256 (FIPS 180-4)
// ============================================================================

const SHA256_K: [u32; 64] = [
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
];

const SHA256_IV: [u32; 8] = [
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
];

/// Streaming FIPS 180-4 SHA-256 hasher with zero external dependencies.
pub struct Sha256 {
    state: [u32; 8],
    buf: [u8; 64],
    buf_len: usize,
    total_len: u64,
}

impl Sha256 {
    pub fn new() -> Self {
        Self {
            state: SHA256_IV,
            buf: [0u8; 64],
            buf_len: 0,
            total_len: 0,
        }
    }

    pub fn update(&mut self, data: &[u8]) {
        self.total_len = self.total_len.wrapping_add(data.len() as u64);
        let mut offset = 0usize;
        if self.buf_len > 0 {
            let take = (64 - self.buf_len).min(data.len());
            self.buf[self.buf_len..self.buf_len + take].copy_from_slice(&data[..take]);
            self.buf_len += take;
            offset += take;
            if self.buf_len == 64 {
                let block = self.buf;
                self.compress(&block);
                self.buf_len = 0;
            }
        }
        while offset + 64 <= data.len() {
            let mut block = [0u8; 64];
            block.copy_from_slice(&data[offset..offset + 64]);
            self.compress(&block);
            offset += 64;
        }
        if offset < data.len() {
            let rem = data.len() - offset;
            self.buf[..rem].copy_from_slice(&data[offset..]);
            self.buf_len = rem;
        }
    }

    pub fn finalize(mut self) -> [u8; 32] {
        let bit_len = self.total_len.wrapping_mul(8);
        self.buf[self.buf_len] = 0x80;
        self.buf_len += 1;
        if self.buf_len > 56 {
            self.buf[self.buf_len..64].fill(0);
            let block = self.buf;
            self.compress(&block);
            self.buf_len = 0;
        }
        self.buf[self.buf_len..56].fill(0);
        self.buf[56..64].copy_from_slice(&bit_len.to_be_bytes());
        let block = self.buf;
        self.compress(&block);

        let mut out = [0u8; 32];
        for (i, w) in self.state.iter().enumerate() {
            out[i * 4..i * 4 + 4].copy_from_slice(&w.to_be_bytes());
        }
        out
    }

    fn compress(&mut self, block: &[u8; 64]) {
        let mut w = [0u32; 64];
        for i in 0..16 {
            w[i] = u32::from_be_bytes([
                block[i * 4],
                block[i * 4 + 1],
                block[i * 4 + 2],
                block[i * 4 + 3],
            ]);
        }
        for i in 16..64 {
            let s0 = w[i - 15].rotate_right(7) ^ w[i - 15].rotate_right(18) ^ (w[i - 15] >> 3);
            let s1 = w[i - 2].rotate_right(17) ^ w[i - 2].rotate_right(19) ^ (w[i - 2] >> 10);
            w[i] = w[i - 16]
                .wrapping_add(s0)
                .wrapping_add(w[i - 7])
                .wrapping_add(s1);
        }

        let [mut a, mut b, mut c, mut d, mut e, mut f, mut g, mut h] = self.state;
        for i in 0..64 {
            let s1 = e.rotate_right(6) ^ e.rotate_right(11) ^ e.rotate_right(25);
            let ch = (e & f) ^ ((!e) & g);
            let temp1 = h
                .wrapping_add(s1)
                .wrapping_add(ch)
                .wrapping_add(SHA256_K[i])
                .wrapping_add(w[i]);
            let s0 = a.rotate_right(2) ^ a.rotate_right(13) ^ a.rotate_right(22);
            let maj = (a & b) ^ (a & c) ^ (b & c);
            let temp2 = s0.wrapping_add(maj);

            h = g;
            g = f;
            f = e;
            e = d.wrapping_add(temp1);
            d = c;
            c = b;
            b = a;
            a = temp1.wrapping_add(temp2);
        }

        self.state[0] = self.state[0].wrapping_add(a);
        self.state[1] = self.state[1].wrapping_add(b);
        self.state[2] = self.state[2].wrapping_add(c);
        self.state[3] = self.state[3].wrapping_add(d);
        self.state[4] = self.state[4].wrapping_add(e);
        self.state[5] = self.state[5].wrapping_add(f);
        self.state[6] = self.state[6].wrapping_add(g);
        self.state[7] = self.state[7].wrapping_add(h);
    }
}

/// Computes SHA-256 over a single byte slice.
#[inline]
pub fn sha256(data: &[u8]) -> [u8; 32] {
    let mut h = Sha256::new();
    h.update(data);
    h.finalize()
}

/// Computes SHA-256 over multiple concatenated byte slices.
#[inline]
pub fn sha256_multi(parts: &[&[u8]]) -> [u8; 32] {
    let mut h = Sha256::new();
    for p in parts {
        h.update(p);
    }
    h.finalize()
}

// ============================================================================
// Pure-Rust Zero-Dependency SHA-512 (FIPS 180-4)
// ============================================================================

const SHA512_K: [u64; 80] = [
    0x428a2f98d728ae22, 0x7137449123ef65cd, 0xb5c0fbcfec4d3b2f, 0xe9b5dba58189dbbc,
    0x3956c25bf348b538, 0x59f111f1b605d019, 0x923f82a4af194f9b, 0xab1c5ed5da6d8118,
    0xd807aa98a3030242, 0x12835b0145706fbe, 0x243185be4ee4b28c, 0x550c7dc3d5ffb4e2,
    0x72be5d74f27b896f, 0x80deb1fe3b1696b1, 0x9bdc06a725c71235, 0xc19bf174cf692694,
    0xe49b69c19ef14ad2, 0xefbe4786384f25e3, 0x0fc19dc68b8cd5b5, 0x240ca1cc77ac9c65,
    0x2de92c6f592b0275, 0x4a7484aa6ea6e483, 0x5cb0a9dcbd41fbd4, 0x76f988da831153b5,
    0x983e5152ee66dfab, 0xa831c66d2db43210, 0xb00327c898fb213f, 0xbf597fc7beef0ee4,
    0xc6e00bf33da88fc2, 0xd5a79147930aa725, 0x06ca6351e003826f, 0x142929670a0e6e70,
    0x27b70a8546d22ffc, 0x2e1b21385c26c926, 0x4d2c6dfc5ac42aed, 0x53380d139d95b3df,
    0x650a73548baf63de, 0x766a0abb3c77b2a8, 0x81c2c92e47edaee6, 0x92722c851482353b,
    0xa2bfe8a14cf10364, 0xa81a664bbc423001, 0xc24b8b70d0f89791, 0xc76c51a30654be30,
    0xd192e819d6ef5218, 0xd69906245565a910, 0xf40e35855771202a, 0x106aa07032bbd1b8,
    0x19a4c116b8d2d0c8, 0x1e376c085141ab53, 0x2748774cdf8eeb99, 0x34b0bcb5e19b48a8,
    0x391c0cb3c5c95a63, 0x4ed8aa4ae3418acb, 0x5b9cca4f7763e373, 0x682e6ff3d6b2b8a3,
    0x748f82ee5defb2fc, 0x78a5636f43172f60, 0x84c87814a1f0ab72, 0x8cc702081a6439ec,
    0x90befffa23631e28, 0xa4506cebde82bde9, 0xbef9a3f7b2c67915, 0xc67178f2e372532b,
    0xca273eceea26619c, 0xd186b8c721c0c207, 0xeada7dd6cde0eb1e, 0xf57d4f7fee6ed178,
    0x06f067aa72176fba, 0x0a637dc5a2c898a6, 0x113f9804bef90dae, 0x1b710b35131c471b,
    0x28db77f523047d84, 0x32caab7b40c72493, 0x3c9ebe0a15c9bebc, 0x431d67c49c100d4c,
    0x4cc5d4becb3e42b6, 0x597f299cfc657e2a, 0x5fcb6fab3ad6faec, 0x6c44198c4a475817,
];

const SHA512_IV: [u64; 8] = [
    0x6a09e667f3bcc908, 0xbb67ae8584caa73b, 0x3c6ef372fe94f82b, 0xa54ff53a5f1d36f1,
    0x510e527fade682d1, 0x9b05688c2b3e6c1f, 0x1f83d9abfb41bd6b, 0x5be0cd19137e2179,
];

struct Sha512 {
    state: [u64; 8],
    buf: [u8; 128],
    buf_len: usize,
    total_len: u128,
}

impl Sha512 {
    fn new() -> Self {
        Self {
            state: SHA512_IV,
            buf: [0u8; 128],
            buf_len: 0,
            total_len: 0,
        }
    }

    fn update(&mut self, data: &[u8]) {
        self.total_len = self.total_len.wrapping_add(data.len() as u128);
        let mut offset = 0usize;
        if self.buf_len > 0 {
            let take = (128 - self.buf_len).min(data.len());
            self.buf[self.buf_len..self.buf_len + take].copy_from_slice(&data[..take]);
            self.buf_len += take;
            offset += take;
            if self.buf_len == 128 {
                let block = self.buf;
                self.compress(&block);
                self.buf_len = 0;
            }
        }
        while offset + 128 <= data.len() {
            let mut block = [0u8; 128];
            block.copy_from_slice(&data[offset..offset + 128]);
            self.compress(&block);
            offset += 128;
        }
        if offset < data.len() {
            let rem = data.len() - offset;
            self.buf[..rem].copy_from_slice(&data[offset..]);
            self.buf_len = rem;
        }
    }

    fn finalize(mut self) -> [u8; 64] {
        let bit_len = self.total_len.wrapping_mul(8);
        self.buf[self.buf_len] = 0x80;
        self.buf_len += 1;
        if self.buf_len > 112 {
            self.buf[self.buf_len..128].fill(0);
            let block = self.buf;
            self.compress(&block);
            self.buf_len = 0;
        }
        self.buf[self.buf_len..112].fill(0);
        self.buf[112..128].copy_from_slice(&bit_len.to_be_bytes());
        let block = self.buf;
        self.compress(&block);

        let mut out = [0u8; 64];
        for (i, w) in self.state.iter().enumerate() {
            out[i * 8..i * 8 + 8].copy_from_slice(&w.to_be_bytes());
        }
        out
    }

    fn compress(&mut self, block: &[u8; 128]) {
        let mut w = [0u64; 80];
        for i in 0..16 {
            w[i] = u64::from_be_bytes([
                block[i * 8],
                block[i * 8 + 1],
                block[i * 8 + 2],
                block[i * 8 + 3],
                block[i * 8 + 4],
                block[i * 8 + 5],
                block[i * 8 + 6],
                block[i * 8 + 7],
            ]);
        }
        for i in 16..80 {
            let s0 = w[i - 15].rotate_right(1) ^ w[i - 15].rotate_right(8) ^ (w[i - 15] >> 7);
            let s1 = w[i - 2].rotate_right(19) ^ w[i - 2].rotate_right(61) ^ (w[i - 2] >> 6);
            w[i] = w[i - 16]
                .wrapping_add(s0)
                .wrapping_add(w[i - 7])
                .wrapping_add(s1);
        }

        let [mut a, mut b, mut c, mut d, mut e, mut f, mut g, mut h] = self.state;
        for i in 0..80 {
            let s1 = e.rotate_right(14) ^ e.rotate_right(18) ^ e.rotate_right(41);
            let ch = (e & f) ^ ((!e) & g);
            let temp1 = h
                .wrapping_add(s1)
                .wrapping_add(ch)
                .wrapping_add(SHA512_K[i])
                .wrapping_add(w[i]);
            let s0 = a.rotate_right(28) ^ a.rotate_right(34) ^ a.rotate_right(39);
            let maj = (a & b) ^ (a & c) ^ (b & c);
            let temp2 = s0.wrapping_add(maj);

            h = g;
            g = f;
            f = e;
            e = d.wrapping_add(temp1);
            d = c;
            c = b;
            b = a;
            a = temp1.wrapping_add(temp2);
        }

        self.state[0] = self.state[0].wrapping_add(a);
        self.state[1] = self.state[1].wrapping_add(b);
        self.state[2] = self.state[2].wrapping_add(c);
        self.state[3] = self.state[3].wrapping_add(d);
        self.state[4] = self.state[4].wrapping_add(e);
        self.state[5] = self.state[5].wrapping_add(f);
        self.state[6] = self.state[6].wrapping_add(g);
        self.state[7] = self.state[7].wrapping_add(h);
    }
}

fn sha512_multi(parts: &[&[u8]]) -> [u8; 64] {
    let mut h = Sha512::new();
    for p in parts {
        h.update(p);
    }
    h.finalize()
}

// ============================================================================
// Pure-Rust RFC 8032 Ed25519 (GF(2^255 - 19), Twisted Edwards Extended Coords)
// ============================================================================

const MASK51: u64 = (1u64 << 51) - 1;

/// Field element mod `p = 2^255 - 19` in 5 radix-2^51 limbs.
#[derive(Clone, Copy, Debug)]
struct Fe([u64; 5]);

const FE_ZERO: Fe = Fe([0, 0, 0, 0, 0]);
const FE_ONE: Fe = Fe([1, 0, 0, 0, 0]);

// Curve constant d = -121665/121666 mod p
const ED_D: Fe = Fe([
    0x00034dca135978a3,
    0x0001a8283b156ebd,
    0x0005e7a26001c029,
    0x000739c663a03cbb,
    0x00052036cee2b6ff,
]);

// 2 * d mod p
const ED_D2: Fe = Fe([
    0x00069b9426b2f159,
    0x00035050762add7a,
    0x0003cf44c0038052,
    0x0006738cc7407977,
    0x0002406d9dc56dff,
]);

// sqrt(-1) = 2^((p-1)/4) mod p
const ED_SQRT_M1: Fe = Fe([
    0x00061b274a0ea0b0,
    0x0000d5a5fc8f189d,
    0x0007ef5e9cbd0c60,
    0x00078595a6804c9e,
    0x0002b8324804fc1d,
]);

// RFC 8032 base point B (x, y)
const ED_BX: Fe = Fe([
    0x00062d608f25d51a,
    0x000412a4b4f6592a,
    0x00075b7171a4b31d,
    0x0001ff60527118fe,
    0x000216936d3cd6e5,
]);

const ED_BY: Fe = Fe([
    0x0006666666666658,
    0x0004cccccccccccc,
    0x0001999999999999,
    0x0003333333333333,
    0x0006666666666666,
]);

impl Fe {
    #[inline]
    fn reduce(mut self) -> Self {
        let mut c = self.0[0] >> 51;
        self.0[0] &= MASK51;
        self.0[1] += c;
        c = self.0[1] >> 51;
        self.0[1] &= MASK51;
        self.0[2] += c;
        c = self.0[2] >> 51;
        self.0[2] &= MASK51;
        self.0[3] += c;
        c = self.0[3] >> 51;
        self.0[3] &= MASK51;
        self.0[4] += c;
        c = self.0[4] >> 51;
        self.0[4] &= MASK51;
        self.0[0] += c * 19;
        c = self.0[0] >> 51;
        self.0[0] &= MASK51;
        self.0[1] += c;
        self
    }

    #[inline]
    fn add(self, rhs: Self) -> Self {
        Fe([
            self.0[0] + rhs.0[0],
            self.0[1] + rhs.0[1],
            self.0[2] + rhs.0[2],
            self.0[3] + rhs.0[3],
            self.0[4] + rhs.0[4],
        ])
        .reduce()
    }

    #[inline]
    fn sub(self, rhs: Self) -> Self {
        // Add 2*p so subtraction never underflows for limbs < 2^52.
        const P2_0: u64 = 0x000f_ffff_ffff_ffda;
        const P2_N: u64 = 0x000f_ffff_ffff_fffe;
        Fe([
            self.0[0] + P2_0 - rhs.0[0],
            self.0[1] + P2_N - rhs.0[1],
            self.0[2] + P2_N - rhs.0[2],
            self.0[3] + P2_N - rhs.0[3],
            self.0[4] + P2_N - rhs.0[4],
        ])
        .reduce()
    }

    #[inline]
    fn neg(self) -> Self {
        FE_ZERO.sub(self)
    }

    #[inline]
    fn mul(self, rhs: Self) -> Self {
        let a = self.0;
        let b = rhs.0;
        let b1_19 = (b[1] as u128) * 19;
        let b2_19 = (b[2] as u128) * 19;
        let b3_19 = (b[3] as u128) * 19;
        let b4_19 = (b[4] as u128) * 19;

        let mut t0 = (a[0] as u128) * (b[0] as u128)
            + (a[1] as u128) * b4_19
            + (a[2] as u128) * b3_19
            + (a[3] as u128) * b2_19
            + (a[4] as u128) * b1_19;
        let mut t1 = (a[0] as u128) * (b[1] as u128)
            + (a[1] as u128) * (b[0] as u128)
            + (a[2] as u128) * b4_19
            + (a[3] as u128) * b3_19
            + (a[4] as u128) * b2_19;
        let mut t2 = (a[0] as u128) * (b[2] as u128)
            + (a[1] as u128) * (b[1] as u128)
            + (a[2] as u128) * (b[0] as u128)
            + (a[3] as u128) * b4_19
            + (a[4] as u128) * b3_19;
        let mut t3 = (a[0] as u128) * (b[3] as u128)
            + (a[1] as u128) * (b[2] as u128)
            + (a[2] as u128) * (b[1] as u128)
            + (a[3] as u128) * (b[0] as u128)
            + (a[4] as u128) * b4_19;
        let mut t4 = (a[0] as u128) * (b[4] as u128)
            + (a[1] as u128) * (b[3] as u128)
            + (a[2] as u128) * (b[2] as u128)
            + (a[3] as u128) * (b[1] as u128)
            + (a[4] as u128) * (b[0] as u128);

        let mut r0 = (t0 as u64) & MASK51;
        t1 += t0 >> 51;
        let mut r1 = (t1 as u64) & MASK51;
        t2 += t1 >> 51;
        let mut r2 = (t2 as u64) & MASK51;
        t3 += t2 >> 51;
        let r3 = (t3 as u64) & MASK51;
        t4 += t3 >> 51;
        let r4 = (t4 as u64) & MASK51;
        let c = t4 >> 51;

        t0 = (r0 as u128) + c * 19;
        r0 = (t0 as u64) & MASK51;
        r1 += (t0 >> 51) as u64;
        r2 += r1 >> 51;
        r1 &= MASK51;

        Fe([r0, r1, r2, r3, r4])
    }

    #[inline]
    fn sqr(self) -> Self {
        self.mul(self)
    }

    fn sqrn(mut self, n: usize) -> Self {
        for _ in 0..n {
            self = self.sqr();
        }
        self
    }

    /// Computes `(self^(2^252 - 3), self^(2^255 - 21))` simultaneously.
    fn pow_22523_and_inv(self) -> (Self, Self) {
        let t0 = self.sqr();
        let t1 = t0.sqrn(2);
        let t1 = self.mul(t1);
        let t0 = t0.mul(t1);
        let t2 = t0.sqr();
        let t1 = t1.mul(t2);
        let t2 = t1.sqrn(5);
        let t1 = t2.mul(t1);
        let t2 = t1.sqrn(10);
        let t2 = t2.mul(t1);
        let t3 = t2.sqrn(20);
        let t2 = t3.mul(t2);
        let t2 = t2.sqrn(10);
        let t1 = t2.mul(t1);
        let t2 = t1.sqrn(50);
        let t2 = t2.mul(t1);
        let t3 = t2.sqrn(100);
        let t2 = t3.mul(t2);
        let t2 = t2.sqrn(50);
        let t1 = t2.mul(t1);
        let t1_252_3 = t1.sqrn(2).mul(self);
        let inv = t1.sqrn(5).mul(t0);
        (t1_252_3, inv)
    }

    fn invert(self) -> Self {
        self.pow_22523_and_inv().1
    }

    fn pow22523(self) -> Self {
        self.pow_22523_and_inv().0
    }

    fn to_bytes(self) -> [u8; 32] {
        let mut h = self.reduce().0;
        let mut q = (h[0] + 19) >> 51;
        q = (h[1] + q) >> 51;
        q = (h[2] + q) >> 51;
        q = (h[3] + q) >> 51;
        q = (h[4] + q) >> 51;

        h[0] += 19 * q;
        let mut c = h[0] >> 51;
        h[0] &= MASK51;
        h[1] += c;
        c = h[1] >> 51;
        h[1] &= MASK51;
        h[2] += c;
        c = h[2] >> 51;
        h[2] &= MASK51;
        h[3] += c;
        c = h[3] >> 51;
        h[3] &= MASK51;
        h[4] += c;
        h[4] &= MASK51;

        let mut out = [0u8; 32];
        let w0 = h[0] | (h[1] << 51);
        let w1 = (h[1] >> 13) | (h[2] << 38);
        let w2 = (h[2] >> 26) | (h[3] << 25);
        let w3 = (h[3] >> 39) | (h[4] << 12);
        out[0..8].copy_from_slice(&w0.to_le_bytes());
        out[8..16].copy_from_slice(&w1.to_le_bytes());
        out[16..24].copy_from_slice(&w2.to_le_bytes());
        out[24..32].copy_from_slice(&w3.to_le_bytes());
        out
    }

    /// Strict canonical little-endian decode (`< 2^255 - 19`, top bit cleared by caller).
    fn from_bytes_canonical(bytes: &[u8; 32]) -> Option<Self> {
        let w0 = u64::from_le_bytes(bytes[0..8].try_into().unwrap());
        let w1 = u64::from_le_bytes(bytes[8..16].try_into().unwrap());
        let w2 = u64::from_le_bytes(bytes[16..24].try_into().unwrap());
        let w3 = u64::from_le_bytes(bytes[24..32].try_into().unwrap());
        // Strict check: value < 2^255 - 19
        const P_W0: u64 = 0xffff_ffff_ffff_ffed;
        const P_W1: u64 = 0xffff_ffff_ffff_ffff;
        const P_W2: u64 = 0xffff_ffff_ffff_ffff;
        const P_W3: u64 = 0x7fff_ffff_ffff_ffff;
        let ge_p = (w3, w2, w1, w0) >= (P_W3, P_W2, P_W1, P_W0);
        if ge_p {
            return None;
        }
        let h0 = w0 & MASK51;
        let h1 = ((w0 >> 51) | (w1 << 13)) & MASK51;
        let h2 = ((w1 >> 38) | (w2 << 26)) & MASK51;
        let h3 = ((w2 >> 25) | (w3 << 39)) & MASK51;
        let h4 = (w3 >> 12) & MASK51;
        Some(Fe([h0, h1, h2, h3, h4]))
    }

    fn eq_ct(self, other: Self) -> bool {
        self.to_bytes() == other.to_bytes()
    }
}

/// Extended Twisted Edwards point `(X : Y : Z : T)`.
#[derive(Clone, Copy)]
struct EdPoint {
    x: Fe,
    y: Fe,
    z: Fe,
    t: Fe,
}

impl EdPoint {
    fn identity() -> Self {
        Self {
            x: FE_ZERO,
            y: FE_ONE,
            z: FE_ONE,
            t: FE_ZERO,
        }
    }

    fn basepoint() -> Self {
        Self {
            x: ED_BX,
            y: ED_BY,
            z: FE_ONE,
            t: ED_BX.mul(ED_BY),
        }
    }

    fn neg(self) -> Self {
        Self {
            x: self.x.neg(),
            y: self.y,
            z: self.z,
            t: self.t.neg(),
        }
    }

    /// Complete unified addition for Twisted Edwards `a = -1` (Hisil-Wong-Carter-Dawson 2008).
    fn add(self, q: Self) -> Self {
        let a = self.y.sub(self.x).mul(q.y.sub(q.x));
        let b = self.y.add(self.x).mul(q.y.add(q.x));
        let c = self.t.mul(ED_D2).mul(q.t);
        let z1z2 = self.z.mul(q.z);
        let d = z1z2.add(z1z2);
        let e = b.sub(a);
        let f = d.sub(c);
        let g = d.add(c);
        let h = b.add(a);
        Self {
            x: e.mul(f),
            y: g.mul(h),
            z: f.mul(g),
            t: e.mul(h),
        }
    }

    fn scalar_mul(self, scalar: &[u8; 32]) -> Self {
        let mut acc = Self::identity();
        let mut cur = self;
        for byte in scalar {
            for bit in 0..8 {
                if ((byte >> bit) & 1) == 1 {
                    acc = acc.add(cur);
                }
                cur = cur.add(cur);
            }
        }
        acc
    }

    fn encode(self) -> [u8; 32] {
        let recip = self.z.invert();
        let x = self.x.mul(recip);
        let y = self.y.mul(recip);
        let mut out = y.to_bytes();
        let x_bytes = x.to_bytes();
        out[31] |= (x_bytes[0] & 1) << 7;
        out
    }

    fn decode(bytes: &[u8; 32]) -> Option<Self> {
        let sign_bit = (bytes[31] >> 7) & 1;
        let mut y_bytes = *bytes;
        y_bytes[31] &= 0x7f;
        let y = Fe::from_bytes_canonical(&y_bytes)?;
        let y2 = y.sqr();
        let u = y2.sub(FE_ONE);
        let v = y2.mul(ED_D).add(FE_ONE);

        // Candidate root x = u * v^3 * (u * v^7)^((p-5)/8)
        let v3 = v.sqr().mul(v);
        let v7 = v3.sqr().mul(v);
        let uv7 = u.mul(v7);
        let mut x = u.mul(v3).mul(uv7.pow22523());

        let vx2 = v.mul(x.sqr());
        if !vx2.eq_ct(u) {
            if vx2.eq_ct(u.neg()) {
                x = x.mul(ED_SQRT_M1);
            } else {
                return None;
            }
        }
        let x_bytes = x.to_bytes();
        if x_bytes == [0u8; 32] && sign_bit == 1 {
            return None;
        }
        if (x_bytes[0] & 1) != sign_bit {
            x = x.neg();
        }
        Some(Self {
            x,
            y,
            z: FE_ONE,
            t: x.mul(y),
        })
    }
}

/// Ed25519 group order `L = 2^252 + 27742317777372353535851937790883648493` in little-endian u64 limbs.
const ED_L: [u64; 4] = [
    0x5812_631a_5cf5_d3ed,
    0x14de_f9de_a2f7_9cd6,
    0x0000_0000_0000_0000,
    0x1000_0000_0000_0000,
];

fn u256_ge_l(a: &[u64; 4]) -> bool {
    for i in (0..4).rev() {
        if a[i] != ED_L[i] {
            return a[i] > ED_L[i];
        }
    }
    true
}

fn u256_sub_l(a: &mut [u64; 4]) {
    let mut borrow: u128 = 0;
    for i in 0..4 {
        let lhs = a[i] as u128;
        let rhs = (ED_L[i] as u128) + borrow;
        if lhs >= rhs {
            a[i] = (lhs - rhs) as u64;
            borrow = 0;
        } else {
            a[i] = ((1u128 << 64) + lhs - rhs) as u64;
            borrow = 1;
        }
    }
}

/// Exact 512-bit little-endian integer modulo Ed25519 group order `L`.
fn sc_reduce_64(bytes: &[u8; 64]) -> [u8; 32] {
    let mut rem = [0u64; 4];
    for byte_idx in (0..64).rev() {
        let b = bytes[byte_idx];
        for bit in (0..8).rev() {
            // rem = (rem << 1) | bit
            let carry3 = rem[3] >> 63;
            rem[3] = (rem[3] << 1) | (rem[2] >> 63);
            rem[2] = (rem[2] << 1) | (rem[1] >> 63);
            rem[1] = (rem[1] << 1) | (rem[0] >> 63);
            rem[0] = (rem[0] << 1) | (((b >> bit) & 1) as u64);
            if carry3 != 0 || u256_ge_l(&rem) {
                u256_sub_l(&mut rem);
            }
        }
    }
    let mut out = [0u8; 32];
    for i in 0..4 {
        out[i * 8..i * 8 + 8].copy_from_slice(&rem[i].to_le_bytes());
    }
    out
}

/// Exact `(a * b + c) mod L` for 32-byte little-endian scalars.
fn sc_muladd(a: &[u8; 32], b: &[u8; 32], c: &[u8; 32]) -> [u8; 32] {
    let mut al = [0u64; 4];
    let mut bl = [0u64; 4];
    let mut cl = [0u64; 4];
    for i in 0..4 {
        al[i] = u64::from_le_bytes(a[i * 8..i * 8 + 8].try_into().unwrap());
        bl[i] = u64::from_le_bytes(b[i * 8..i * 8 + 8].try_into().unwrap());
        cl[i] = u64::from_le_bytes(c[i * 8..i * 8 + 8].try_into().unwrap());
    }
    let mut prod = [0u64; 8];
    for i in 0..4 {
        let mut carry: u128 = 0;
        for j in 0..4 {
            let acc = (prod[i + j] as u128) + (al[i] as u128) * (bl[j] as u128) + carry;
            prod[i + j] = acc as u64;
            carry = acc >> 64;
        }
        prod[i + 4] = carry as u64;
    }
    // Add c into low 4 limbs of prod.
    let mut carry: u128 = 0;
    for i in 0..4 {
        let acc = (prod[i] as u128) + (cl[i] as u128) + carry;
        prod[i] = acc as u64;
        carry = acc >> 64;
    }
    for i in 4..8 {
        if carry == 0 {
            break;
        }
        let acc = (prod[i] as u128) + carry;
        prod[i] = acc as u64;
        carry = acc >> 64;
    }
    let mut wide = [0u8; 64];
    for i in 0..8 {
        wide[i * 8..i * 8 + 8].copy_from_slice(&prod[i].to_le_bytes());
    }
    sc_reduce_64(&wide)
}

fn sc_is_canonical(s: &[u8; 32]) -> bool {
    let mut limbs = [0u64; 4];
    for i in 0..4 {
        limbs[i] = u64::from_le_bytes(s[i * 8..i * 8 + 8].try_into().unwrap());
    }
    !u256_ge_l(&limbs)
}

/// Derives the 32-byte RFC 8032 Ed25519 public key from a 32-byte secret seed.
pub fn ed25519_public_key(seed: &[u8; 32]) -> [u8; 32] {
    let h = sha512_multi(&[seed]);
    let mut a = [0u8; 32];
    a.copy_from_slice(&h[0..32]);
    a[0] &= 248;
    a[31] &= 63;
    a[31] |= 64;
    EdPoint::basepoint().scalar_mul(&a).encode()
}

/// Signs `msg` deterministically per RFC 8032 Ed25519 using `seed`.
pub fn ed25519_sign(seed: &[u8; 32], msg: &[u8]) -> [u8; 64] {
    let h = sha512_multi(&[seed]);
    let mut a = [0u8; 32];
    a.copy_from_slice(&h[0..32]);
    a[0] &= 248;
    a[31] &= 63;
    a[31] |= 64;

    let pubkey = EdPoint::basepoint().scalar_mul(&a).encode();
    let r_hash = sha512_multi(&[&h[32..64], msg]);
    let r = sc_reduce_64(&r_hash);
    let r_enc = EdPoint::basepoint().scalar_mul(&r).encode();

    let k_hash = sha512_multi(&[&r_enc, &pubkey, msg]);
    let k = sc_reduce_64(&k_hash);
    let s = sc_muladd(&k, &a, &r);

    let mut sig = [0u8; 64];
    sig[0..32].copy_from_slice(&r_enc);
    sig[32..64].copy_from_slice(&s);
    sig
}

/// Strictly verifies an RFC 8032 Ed25519 signature over `msg` (rejecting non-canonical `S >= L`
/// and non-canonical `R`/`A` encodings).
pub fn ed25519_verify(pubkey: &[u8; 32], msg: &[u8], sig: &[u8; 64]) -> bool {
    let mut r_bytes = [0u8; 32];
    let mut s_bytes = [0u8; 32];
    r_bytes.copy_from_slice(&sig[0..32]);
    s_bytes.copy_from_slice(&sig[32..64]);

    if !sc_is_canonical(&s_bytes) {
        return false;
    }
    let Some(a_pt) = EdPoint::decode(pubkey) else {
        return false;
    };
    let Some(r_pt) = EdPoint::decode(&r_bytes) else {
        return false;
    };

    let k_hash = sha512_multi(&[&r_bytes, pubkey, msg]);
    let k = sc_reduce_64(&k_hash);

    // Check [S]B == R + [k]A  <=>  [S]B - R - [k]A == identity
    let lhs = EdPoint::basepoint().scalar_mul(&s_bytes);
    let rhs = r_pt.add(a_pt.scalar_mul(&k));
    let diff = lhs.add(rhs.neg());
    diff.x.eq_ct(FE_ZERO) && diff.y.eq_ct(diff.z)
}

// ============================================================================
// Solana 20-Byte-Truncated SHA-256 `blockIdBranch` Merkle Tree (`fecRoot ∈ blockId`)
// ============================================================================

/// Exact Solana shred Merkle leaf hash (`node/shred.blood::shred_leaf_hash`):
/// `SHA256("\x00SOLANA_MERKLE_SHREDS_LEAF" || bytes[64..proof_off])`.
#[inline]
pub fn shred_leaf_hash(payload: &[u8]) -> [u8; 32] {
    sha256_multi(&[SOLANA_MERKLE_SHREDS_LEAF_PREFIX, payload])
}

/// Exact Solana shred Merkle internal node (`node/shred.blood::tree_node`):
/// `SHA256("\x01SOLANA_MERKLE_SHREDS_NODE" || left[0..20] || right[0..20])`.
#[inline]
pub fn shred_merkle_node(left: &[u8], right: &[u8]) -> [u8; 32] {
    sha256_multi(&[
        SOLANA_MERKLE_SHREDS_NODE_PREFIX,
        &left[..MERKLE_STEP_BYTES],
        &right[..MERKLE_STEP_BYTES],
    ])
}

/// Parsed header and slice bounds of a raw Solana Merkle data shred (`0x80..=0xbf`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SolanaDataShredMeta {
    pub variant: u8,
    pub proof_steps: usize,
    pub proof_off: usize,
    pub chained: bool,
    pub max_data_end: usize,
    pub slot: u64,
    pub shred_index: u32,
    pub shred_index_in_set: u32,
    pub fec_set_index: u32,
    pub flags: u8,
    pub data_end: usize,
}

/// Parses and validates a raw Solana Merkle data shred in EITHER:
/// - full/trimmed wire layout (`raw[0..64]` seal + `raw[64]` variant, len `1203` or `proof_off`), OR
/// - Agent 8 `BTAP_TYPE_BLOCK_SHREDS` leaf-slice layout (`bytes[64..proof_off]`, `raw[0]` variant,
///   len `proof_off - 64`, e.g. `1019` bytes for `0x96` or `955` bytes for `0xb6`).
///
/// Returns `(meta, is_leaf_slice)`.
pub fn parse_solana_data_shred_any(raw: &[u8]) -> Option<(SolanaDataShredMeta, bool)> {
    if let Some(meta) = parse_solana_data_shred_meta(raw) {
        return Some((meta, false));
    }
    if raw.len() < SHRED_DATA_HEADER_LEN - SHRED_SEAL_LEN {
        return None;
    }
    let variant = raw[0];
    let kind_nibble = variant & 0xf0;
    let proof_steps = (variant & 0x0f) as usize;
    let (proof_off, chained) = match kind_nibble {
        0x80 => (SHRED_SIZE.checked_sub(proof_steps * MERKLE_STEP_BYTES)?, false),
        0x90 => (SHRED_SIZE.checked_sub(proof_steps * MERKLE_STEP_BYTES)?, true),
        0xb0 => (SHRED_SIZE.checked_sub(64 + proof_steps * MERKLE_STEP_BYTES)?, true),
        _ => return None,
    };
    let expected_leaf_len = proof_off.checked_sub(SHRED_SEAL_LEN)?;
    if raw.len() != expected_leaf_len {
        return None;
    }
    let min_proof_off = SHRED_DATA_HEADER_LEN + if chained { 32 } else { 0 };
    if proof_off < min_proof_off {
        return None;
    }
    let max_data_end = if chained { proof_off - 32 } else { proof_off };
    let slot = u64::from_le_bytes(raw[1..9].try_into().ok()?);
    let shred_index = u32::from_le_bytes(raw[9..13].try_into().ok()?);
    let fec_set_index = u32::from_le_bytes(raw[15..19].try_into().ok()?);
    let flags = raw[21];
    let data_end = u16::from_le_bytes(raw[22..24].try_into().ok()?) as usize;
    if data_end < SHRED_DATA_HEADER_LEN || data_end > max_data_end {
        return None;
    }
    let place = shred_index % SHRED_SET_SIZE;
    if fec_set_index != shred_index.saturating_sub(place) {
        return None;
    }
    Some((
        SolanaDataShredMeta {
            variant,
            proof_steps,
            proof_off,
            chained,
            max_data_end,
            slot,
            shred_index,
            shred_index_in_set: place,
            fec_set_index,
            flags,
            data_end,
        },
        true,
    ))
}

/// Parses and validates a raw Solana Merkle data shred (`1203` bytes or `proof_off` bytes).
pub fn parse_solana_data_shred_meta(raw: &[u8]) -> Option<SolanaDataShredMeta> {
    if raw.len() < SHRED_DATA_HEADER_LEN {
        return None;
    }
    let variant = raw[SHRED_SEAL_LEN];
    let kind_nibble = variant & 0xf0;
    let proof_steps = (variant & 0x0f) as usize;
    let (proof_off, chained) = match kind_nibble {
        0x80 => (SHRED_SIZE.checked_sub(proof_steps * MERKLE_STEP_BYTES)?, false),
        0x90 => (SHRED_SIZE.checked_sub(proof_steps * MERKLE_STEP_BYTES)?, true),
        0xb0 => (SHRED_SIZE.checked_sub(64 + proof_steps * MERKLE_STEP_BYTES)?, true),
        _ => return None,
    };
    let min_proof_off = SHRED_DATA_HEADER_LEN + if chained { 32 } else { 0 };
    if proof_off < min_proof_off {
        return None;
    }
    if raw.len() != SHRED_SIZE && raw.len() != proof_off {
        return None;
    }
    let max_data_end = if chained { proof_off - 32 } else { proof_off };
    let slot = u64::from_le_bytes(raw[65..73].try_into().ok()?);
    let shred_index = u32::from_le_bytes(raw[73..77].try_into().ok()?);
    let fec_set_index = u32::from_le_bytes(raw[79..83].try_into().ok()?);
    let flags = raw[85];
    let data_end = u16::from_le_bytes(raw[86..88].try_into().ok()?) as usize;
    if data_end < SHRED_DATA_HEADER_LEN || data_end > max_data_end {
        return None;
    }
    let place = shred_index % SHRED_SET_SIZE;
    if fec_set_index != shred_index.saturating_sub(place) {
        return None;
    }
    Some(SolanaDataShredMeta {
        variant,
        proof_steps,
        proof_off,
        chained,
        max_data_end,
        slot,
        shred_index,
        shred_index_in_set: place,
        fec_set_index,
        flags,
        data_end,
    })
}

/// One authenticated data shred leaf decoded from `BTAP_TYPE_BLOCK_SHREDS = 7`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StoredDataShredLeaf {
    pub fec_set_index: u32,
    pub shred_index_in_set: u32,
    pub fec_root: [u8; 32],
    pub fec_seal: [u8; 64],
    pub branch: Vec<BlockIdBranchStep>,
    pub shred_bytes: Vec<u8>,
}

/// Decoded `BTAP_TYPE_BLOCK_SHREDS = 7` payload persisted per slot via `db.get_block_shred_leaves(slot)`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BlockShredLeavesRecord {
    pub slot: u64,
    pub tick_fec_set_index: u32,
    pub tick_shred_index_in_set: u32,
    pub blockhash_offset: u32,
    pub tick_shred_bytes: Vec<u8>,
    pub tick_branch: Vec<BlockIdBranchStep>,
    pub data_shreds: Vec<StoredDataShredLeaf>,
}

/// Decodes the shared `BTAP_TYPE_BLOCK_SHREDS = 7` binary payload produced by `node/` and stored by `db.rs`.
pub fn parse_block_shred_leaves_payload(raw: &[u8]) -> Option<BlockShredLeavesRecord> {
    let mut off = 0usize;
    let take = |off: &mut usize, n: usize| -> Option<&[u8]> {
        let end = off.checked_add(n)?;
        let slice = raw.get(*off..end)?;
        *off = end;
        Some(slice)
    };
    let take_u8 = |off: &mut usize| -> Option<u8> { Some(take(off, 1)?[0]) };
    let take_u16 = |off: &mut usize| -> Option<u16> {
        Some(u16::from_le_bytes(take(off, 2)?.try_into().ok()?))
    };
    let take_u32 = |off: &mut usize| -> Option<u32> {
        Some(u32::from_le_bytes(take(off, 4)?.try_into().ok()?))
    };
    let take_u64 = |off: &mut usize| -> Option<u64> {
        Some(u64::from_le_bytes(take(off, 8)?.try_into().ok()?))
    };

    let slot = take_u64(&mut off)?;
    let tick_fec_set_index = take_u32(&mut off)?;
    let tick_shred_index_in_set = take_u32(&mut off)?;
    let blockhash_offset = take_u32(&mut off)?;
    let tick_shred_len = take_u16(&mut off)? as usize;
    let tick_shred_bytes = take(&mut off, tick_shred_len)?.to_vec();

    let tick_branch_len = take_u8(&mut off)? as usize;
    let mut tick_branch = Vec::with_capacity(tick_branch_len);
    for _ in 0..tick_branch_len {
        let is_right = take_u8(&mut off)? != 0;
        let mut sibling = [0u8; MERKLE_STEP_BYTES];
        sibling.copy_from_slice(take(&mut off, MERKLE_STEP_BYTES)?);
        tick_branch.push(BlockIdBranchStep { sibling, is_right });
    }

    let num_data_shreds = take_u16(&mut off)? as usize;
    let mut data_shreds = Vec::with_capacity(num_data_shreds.min(4096));
    for _ in 0..num_data_shreds {
        let fec_set_index = take_u32(&mut off)?;
        let shred_index_in_set = take_u32(&mut off)?;
        let mut fec_root = [0u8; 32];
        fec_root.copy_from_slice(take(&mut off, 32)?);
        let mut fec_seal = [0u8; 64];
        fec_seal.copy_from_slice(take(&mut off, 64)?);
        let branch_len = take_u8(&mut off)? as usize;
        let mut branch = Vec::with_capacity(branch_len);
        for _ in 0..branch_len {
            let is_right = take_u8(&mut off)? != 0;
            let mut sibling = [0u8; MERKLE_STEP_BYTES];
            sibling.copy_from_slice(take(&mut off, MERKLE_STEP_BYTES)?);
            branch.push(BlockIdBranchStep { sibling, is_right });
        }
        let shred_len = take_u16(&mut off)? as usize;
        let shred_bytes = take(&mut off, shred_len)?.to_vec();
        data_shreds.push(StoredDataShredLeaf {
            fec_set_index,
            shred_index_in_set,
            fec_root,
            fec_seal,
            branch,
            shred_bytes,
        });
    }

    if off != raw.len() {
        return None;
    }

    Some(BlockShredLeavesRecord {
        slot,
        tick_fec_set_index,
        tick_shred_index_in_set,
        blockhash_offset,
        tick_shred_bytes,
        tick_branch,
        data_shreds,
    })
}

/// Encodes a `BlockShredLeavesRecord` into the exact `BTAP_TYPE_BLOCK_SHREDS = 7` wire payload.
#[allow(dead_code)]
pub fn encode_block_shred_leaves_payload(rec: &BlockShredLeavesRecord) -> Vec<u8> {
    let mut out = Vec::new();
    out.extend_from_slice(&rec.slot.to_le_bytes());
    out.extend_from_slice(&rec.tick_fec_set_index.to_le_bytes());
    out.extend_from_slice(&rec.tick_shred_index_in_set.to_le_bytes());
    out.extend_from_slice(&rec.blockhash_offset.to_le_bytes());
    out.extend_from_slice(&(rec.tick_shred_bytes.len() as u16).to_le_bytes());
    out.extend_from_slice(&rec.tick_shred_bytes);
    out.push(rec.tick_branch.len() as u8);
    for st in &rec.tick_branch {
        out.push(u8::from(st.is_right));
        out.extend_from_slice(&st.sibling);
    }
    out.extend_from_slice(&(rec.data_shreds.len() as u16).to_le_bytes());
    for ds in &rec.data_shreds {
        out.extend_from_slice(&ds.fec_set_index.to_le_bytes());
        out.extend_from_slice(&ds.shred_index_in_set.to_le_bytes());
        out.extend_from_slice(&ds.fec_root);
        out.extend_from_slice(&ds.fec_seal);
        out.push(ds.branch.len() as u8);
        for st in &ds.branch {
            out.push(u8::from(st.is_right));
            out.extend_from_slice(&st.sibling);
        }
        out.extend_from_slice(&(ds.shred_bytes.len() as u16).to_le_bytes());
        out.extend_from_slice(&ds.shred_bytes);
    }
    out
}

/// Computes the parent-tie trailing leaf matching `node/shred.blood::block_id`:
/// `SHA256(parent_slot_le(8) || parent_block_id(32) || fec_count_u32_le(4))`.
pub fn parent_tie_leaf(parent_slot: u64, parent_id: &[u8; 32], fec_count: u32) -> [u8; 32] {
    let mut buf = [0u8; 44];
    buf[0..8].copy_from_slice(&parent_slot.to_le_bytes());
    buf[8..40].copy_from_slice(parent_id);
    buf[40..44].copy_from_slice(&fec_count.to_le_bytes());
    sha256(&buf)
}

/// Computes the 20-byte-truncated SHA-256 Merkle root over `leaves` (odd trailing node paired with itself).
#[allow(dead_code)]
pub fn compute_shred_merkle_root(leaves: &[[u8; 32]]) -> [u8; 32] {
    if leaves.is_empty() {
        return [0u8; 32];
    }
    let mut level: Vec<[u8; 32]> = leaves.to_vec();
    while level.len() > 1 {
        let mut above = Vec::with_capacity((level.len() + 1) / 2);
        let mut i = 0usize;
        while i < level.len() {
            let left = &level[i];
            let right = if i + 1 < level.len() {
                &level[i + 1]
            } else {
                left
            };
            above.push(shred_merkle_node(left, right));
            i += 2;
        }
        level = above;
    }
    level[0]
}

/// Computes `block_id` matching `node/shred.blood::block_id(fec_roots, parent_slot, parent_id)`.
#[allow(dead_code)]
pub fn compute_block_id_with_parent(
    fec_roots: &[[u8; 32]],
    parent_slot: u64,
    parent_id: &[u8; 32],
) -> [u8; 32] {
    let mut leaves = Vec::with_capacity(fec_roots.len() + 1);
    leaves.extend_from_slice(fec_roots);
    leaves.push(parent_tie_leaf(parent_slot, parent_id, fec_roots.len() as u32));
    compute_shred_merkle_root(&leaves)
}

/// One step in a 20-byte-truncated SHA-256 `blockIdBranch` proving `fecRoot ∈ blockId`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BlockIdBranchStep {
    pub sibling: [u8; MERKLE_STEP_BYTES],
    /// `true` if `sibling` is hashed on the RIGHT (`node(cur, sibling)`), `false` if on the LEFT.
    pub is_right: bool,
}

/// Builds the exact 20-byte-truncated SHA-256 Merkle inclusion branch for `leaf_index` in `leaves`.
pub fn build_shred_merkle_branch(
    leaves: &[[u8; 32]],
    leaf_index: usize,
) -> Option<(Vec<BlockIdBranchStep>, [u8; 32])> {
    if leaves.is_empty() || leaf_index >= leaves.len() {
        return None;
    }
    let mut level: Vec<[u8; 32]> = leaves.to_vec();
    let mut idx = leaf_index;
    let mut branch = Vec::new();

    while level.len() > 1 {
        let is_left = (idx & 1) == 0;
        let sib_idx = if is_left {
            if idx + 1 < level.len() {
                idx + 1
            } else {
                idx
            }
        } else {
            idx - 1
        };
        let mut sibling = [0u8; MERKLE_STEP_BYTES];
        sibling.copy_from_slice(&level[sib_idx][..MERKLE_STEP_BYTES]);
        branch.push(BlockIdBranchStep {
            sibling,
            is_right: is_left,
        });

        let mut above = Vec::with_capacity((level.len() + 1) / 2);
        let mut i = 0usize;
        while i < level.len() {
            let left = &level[i];
            let right = if i + 1 < level.len() {
                &level[i + 1]
            } else {
                left
            };
            above.push(shred_merkle_node(left, right));
            i += 2;
        }
        level = above;
        idx >>= 1;
    }

    Some((branch, level[0]))
}

/// Verifies a 20-byte-truncated SHA-256 `blockIdBranch`, returning the reconstructed 32-byte root.
pub fn verify_block_id_branch(leaf: &[u8; 32], branch: &[BlockIdBranchStep]) -> [u8; 32] {
    let mut cur = *leaf;
    for step in branch {
        cur = if step.is_right {
            shred_merkle_node(&cur, &step.sibling)
        } else {
            shred_merkle_node(&step.sibling, &cur)
        };
    }
    cur
}

// ============================================================================
// Deterministic Process Ed25519 Attestation Signer (`ProofSigner`)
// ============================================================================

/// Non-repudiable Ed25519 signer for Tier-2 (`FRAUD_PROVABLE_ATTESTATION`) Blood receipts.
/// Its 32-byte public key is published in `blood_getEpochValidators` and `/v1/proof/epoch`.
#[derive(Clone)]
pub struct ProofSigner {
    seed: [u8; 32],
    pubkey: [u8; 32],
    pubkey_b58: String,
}

impl ProofSigner {
    /// Constructs a `ProofSigner` from an explicit 32-byte Ed25519 seed.
    pub fn from_seed(seed: [u8; 32]) -> Self {
        let pubkey = ed25519_public_key(&seed);
        let pubkey_b58 = encode_pubkey(&pubkey);
        Self {
            seed,
            pubkey,
            pubkey_b58,
        }
    }

    /// Loads or generates the Ed25519 attestation keypair:
    /// 1. `BLOOD_PROOF_SIGNING_SEED` env var (64-char hex or Base58 32-byte seed), if set.
    /// 2. `db.get_or_create_proof_signer_seed()`, which checks `BLOOD_PROOF_SIGNER_KEY_FILE`,
    ///    `/etc/bloodclient/proof-signer.key`, or CSPRNG-generated `CF_META["proof_signer_seed_v2"]`.
    /// 3. Ephemeral CSPRNG fallback (`OsRng`) if RocksDB is unavailable (never a predictable constant).
    pub fn from_db(db: &StateDb) -> Self {
        if let Ok(raw) = std::env::var("BLOOD_PROOF_SIGNING_SEED") {
            let trimmed = raw.trim();
            if let Some(seed) = decode_seed_str(trimmed) {
                return Self::from_seed(seed);
            }
        }
        if let Ok(seed) = db.get_or_create_proof_signer_seed() {
            return Self::from_seed(seed);
        }
        let mut fallback = [0u8; 32];
        OsRng.fill_bytes(&mut fallback);
        Self::from_seed(fallback)
    }

    #[inline]
    pub fn pubkey(&self) -> &[u8; 32] {
        &self.pubkey
    }

    #[inline]
    pub fn pubkey_base58(&self) -> &str {
        &self.pubkey_b58
    }

    /// Signs a V2 full-field canonical receipt payload (already prefixed with `BLOOD_PROOF_RECEIPT_V2`).
    /// Returns `(payload_hash = SHA256(full_v2_payload), ed25519_sign(seed, payload_hash))`.
    pub fn sign_receipt_v2(&self, full_v2_payload: &[u8]) -> ([u8; 32], [u8; 64]) {
        let payload_hash = sha256(full_v2_payload);
        let sig = ed25519_sign(&self.seed, &payload_hash);
        (payload_hash, sig)
    }
}

fn decode_seed_str(s: &str) -> Option<[u8; 32]> {
    if s.len() == 64 {
        let mut out = [0u8; 32];
        for i in 0..32 {
            let hi = hex_nibble(s.as_bytes()[i * 2])?;
            let lo = hex_nibble(s.as_bytes()[i * 2 + 1])?;
            out[i] = (hi << 4) | lo;
        }
        return Some(out);
    }
    let decoded = bs58::decode(s).into_vec().ok()?;
    if decoded.len() == 32 {
        let mut out = [0u8; 32];
        out.copy_from_slice(&decoded);
        return Some(out);
    }
    None
}

#[inline]
fn hex_nibble(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

pub fn encode_hex(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for &b in bytes {
        out.push(HEX[(b >> 4) as usize] as char);
        out.push(HEX[(b & 0x0f) as usize] as char);
    }
    out
}

pub fn decode_hex(s: &str) -> Option<Vec<u8>> {
    let trimmed = s.trim();
    let hex_str = trimmed
        .strip_prefix("0x")
        .or_else(|| trimmed.strip_prefix("0X"))
        .unwrap_or(trimmed);
    if hex_str.len() % 2 != 0 {
        return None;
    }
    let mut out = Vec::with_capacity(hex_str.len() / 2);
    let bytes = hex_str.as_bytes();
    for i in (0..bytes.len()).step_by(2) {
        let hi = hex_nibble(bytes[i])?;
        let lo = hex_nibble(bytes[i + 1])?;
        out.push((hi << 4) | lo);
    }
    Some(out)
}

fn now_unix_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

// ============================================================================
// Tier-1 (`L1_CRYPTOGRAPHIC_PROOF`) & Tier-2 (`FRAUD_PROVABLE_ATTESTATION`) Builders
// ============================================================================

fn branch_steps_to_json(steps: &[BlockIdBranchStep]) -> Vec<Value> {
    steps
        .iter()
        .map(|s| {
            json!({
                "sibling": bs58::encode(&s.sibling).into_string(),
                "siblingHex": encode_hex(&s.sibling),
                "isRight": s.is_right,
            })
        })
        .collect()
}

/// How many steps lead from a shred to the root of its FEC set: 32 data shreds and 32 coding shreds.
const SHRED_TREE_STEPS: usize = 6;

const SET_SIZE: usize = SHRED_SET_SIZE as usize;

/// The flags of the data shred that ends a part of its block, and of the one that ends the block. Only the last
/// data shred of a set can have them (`node/shred.blood::read_shred`), so a part always fills whole sets.
const SHRED_ENDS_PART: u8 = 0x40;
const SHRED_ENDS_BLOCK: u8 = 0x80;

/// A data shred that the node has sent.
#[derive(Clone, Copy)]
struct KnownShred<'a> {
    meta: SolanaDataShredMeta,
    /// What its leaf in the tree is made of: `bytes[64..proof_off]` of the whole shred.
    leaf: &'a [u8],
    branch: &'a [BlockIdBranchStep],
}

/// The data shreds of one FEC set, those that the node has sent.
type KnownSet<'a> = [Option<KnownShred<'a>>; SET_SIZE];

impl<'a> KnownShred<'a> {
    fn read(raw: &'a [u8], branch: &'a [BlockIdBranchStep], slot: u64) -> Option<Self> {
        let (meta, is_leaf_slice) = parse_solana_data_shred_any(raw)?;
        let leaf = if is_leaf_slice { raw } else { &raw[SHRED_SEAL_LEN..meta.proof_off] };
        let fits = meta.slot == slot
            && meta.chained
            && meta.proof_steps == SHRED_TREE_STEPS
            && branch.len() == SHRED_TREE_STEPS;
        fits.then_some(Self { meta, leaf, branch })
    }

    /// The piece of the block that it carries.
    fn data(&self) -> &'a [u8] {
        &self.leaf[SHRED_DATA_HEADER_LEN - SHRED_SEAL_LEN..self.meta.data_end - SHRED_SEAL_LEN]
    }

    /// The leaf of the shred at another place of the same set that carries nothing.
    fn empty_at(&self, place: usize, ends: u8) -> Vec<u8> {
        let mut leaf = self.leaf.to_vec();
        let chained_root = leaf.len() - 32;
        leaf[9..13].copy_from_slice(&(self.meta.fec_set_index + place as u32).to_le_bytes());
        leaf[21] = (leaf[21] & !(SHRED_ENDS_PART | SHRED_ENDS_BLOCK)) | ends;
        leaf[22..24].copy_from_slice(&(SHRED_DATA_HEADER_LEN as u16).to_le_bytes());
        leaf[24..chained_root].fill(0);
        leaf
    }
}

/// All 32 data shreds of an FEC set as they went over the wire: the seal of the leader in front, the way to the root
/// behind. The node does not send the shreds that carry nothing. They fill up the last set of a part, and every byte
/// of them is known from the others. `None` unless exactly the root comes out that `leader` has sealed.
fn whole_set(
    known: &KnownSet<'_>,
    fec: &FecSetProof,
    leader: &[u8; 32],
    ends_block: bool,
) -> Option<Vec<Vec<u8>>> {
    let any = known.iter().flatten().next()?;
    let last_ends = if ends_block { SHRED_ENDS_PART | SHRED_ENDS_BLOCK } else { SHRED_ENDS_PART };
    let leaves: Vec<Vec<u8>> = known
        .iter()
        .enumerate()
        .map(|(place, shred)| match shred {
            Some(shred) => shred.leaf.to_vec(),
            None => any.empty_at(place, if place == SET_SIZE - 1 { last_ends } else { 0 }),
        })
        .collect();

    // The data shreds are the left half of the tree. The right half is what every way to the root meets last.
    let coding = any.branch[SHRED_TREE_STEPS - 1].sibling;
    let mut levels = vec![leaves.iter().map(|leaf| shred_leaf_hash(leaf)).collect::<Vec<_>>()];
    while levels[levels.len() - 1].len() > 1 {
        let below = &levels[levels.len() - 1];
        let above = below.chunks(2).map(|pair| shred_merkle_node(&pair[0], &pair[1])).collect();
        levels.push(above);
    }
    let half = levels.pop()?[0];
    let root = shred_merkle_node(&half, &coding);
    if root != fec.fec_root || *leader == [0; 32] || !ed25519_verify(leader, &root, &fec.fec_seal) {
        return None;
    }

    let shreds = leaves.iter().enumerate().map(|(place, leaf)| {
        let mut wire = Vec::with_capacity(SHRED_SIZE);
        wire.extend_from_slice(&fec.fec_seal);
        wire.extend_from_slice(leaf);
        for (step, level) in levels.iter().enumerate() {
            wire.extend_from_slice(&level[(place >> step) ^ 1][..MERKLE_STEP_BYTES]);
        }
        wire.extend_from_slice(&coding);
        // Behind it can be the signature of whoever passed the shred on. The tree does not cover it.
        wire.resize(SHRED_SIZE, 0);
        wire
    });
    Some(shreds.collect())
}

/// Looks for a transaction in the parts of a block. Gives its bytes, the first shred of its part, and the shred that
/// its last byte lies in.
fn find_transaction(sets: &[KnownSet<'_>], signature: &[u8; 64]) -> Option<(Vec<u8>, usize, usize)> {
    let mut first = 0;
    for (last, set) in sets.iter().enumerate() {
        // A set whose last shred carries nothing is one that was filled up.
        let ends_part = set[SET_SIZE - 1].is_none_or(|shred| shred.meta.flags & SHRED_ENDS_PART != 0);
        if !ends_part {
            continue;
        }
        let mut part = Vec::new();
        let mut ends = Vec::new();
        for shred in sets[first..=last].iter().flatten() {
            part.extend_from_slice(shred.map_or(&[][..], |shred| shred.data()));
            ends.push(part.len());
        }
        if let Some(at) = find_in_entries(&part, signature) {
            let last_shred = ends.partition_point(|end| *end < at.end);
            return Some((part[at].to_vec(), first * SET_SIZE, first * SET_SIZE + last_shred));
        }
        first = last + 1;
    }
    None
}

fn resolve_fec_block_id_branch(
    record: &StoredBlockProof,
    parent_id_opt: Option<[u8; 32]>,
    fec_index: usize,
) -> (Vec<BlockIdBranchStep>, bool, &'static str) {
    let Some(fec) = record.fec_sets.get(fec_index) else {
        return (Vec::new(), false, "no_fec_sets");
    };
    let roots: Vec<[u8; 32]> = record.fec_sets.iter().map(|f| f.fec_root).collect();

    if let Some(parent_id) = parent_id_opt {
        let mut parent_leaves = Vec::with_capacity(roots.len() + 1);
        parent_leaves.extend_from_slice(&roots);
        parent_leaves.push(parent_tie_leaf(
            record.parent_slot,
            &parent_id,
            roots.len() as u32,
        ));
        if let Some((br, root)) = build_shred_merkle_branch(&parent_leaves, fec_index) {
            if root == record.block_id
                && verify_block_id_branch(&fec.fec_root, &br) == record.block_id
            {
                return (br, true, "shred_merkle_20_parent_tied");
            }
        }
    }

    if let Some((br, root)) = build_shred_merkle_branch(&roots, fec_index) {
        let ok =
            root == record.block_id && verify_block_id_branch(&fec.fec_root, &br) == record.block_id;
        if ok {
            return (br, true, "shred_merkle_20");
        }
        if record.block_id == fec.fec_root {
            return (Vec::new(), true, "direct_fec_root");
        }
        return (br, false, "shred_merkle_20_unmatched_parent_leaf");
    }

    (Vec::new(), false, "no_fec_sets")
}

/// For how long after a block its proof can still come: a minute, in slots. The shreds are a message of
/// their own and can be a good while behind the record.
const PROOF_CAN_COME: u64 = 150;

/// How far behind the newest record the newest proof is looked for.
const MAX_PROOF_STEPS_BACK: u64 = 1_500;

/// There is no proof of a block, or of a transaction in it. One that cannot be checked is never given.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct NoProof {
    /// `None` if the newest proof was asked for.
    pub slot: Option<u64>,
    /// When to come back, if the block or its shreds can still be on their way.
    pub retry_ms: Option<u64>,
}

impl NoProof {
    fn of(db: &StateDb, slot: u64) -> Self {
        let tip = db.indexed_slot().max(db.latest_proof_slot());
        let wait = slot.saturating_sub(tip).saturating_mul(400).saturating_add(1_000);
        Self {
            slot: Some(slot),
            retry_ms: (slot.saturating_add(PROOF_CAN_COME) > tip).then_some(wait),
        }
    }

    pub fn message(&self) -> String {
        match (self.slot, self.retry_ms) {
            (None, _) => "No proof of a block is stored yet".to_string(),
            (Some(slot), Some(_)) => format!("The proof of slot {slot} is not stored yet"),
            (Some(slot), None) => format!(
                "No proof of slot {slot} is stored, only those of the last {} slots are kept",
                crate::db::MAX_STORED_PROOF_SLOTS
            ),
        }
    }

    pub fn data(&self) -> Value {
        let mut data = json!({ "slot": self.slot });
        if let Some(ms) = self.retry_ms {
            data["retryAfterMs"] = json!(ms);
        }
        data
    }
}

/// The Tier-1 `L1_CRYPTOGRAPHIC_PROOF` of the block at `slot`, or of `tx` in it.
pub fn prove_block(
    db: &StateDb,
    slot: u64,
    kind: &str,
    epoch_bls: Option<&EpochBlsSet>,
    tx: Option<&StoredTx>,
) -> Result<Value, NoProof> {
    match block_with_proof(db, slot, kind, epoch_bls, tx) {
        Some((_, proof)) => Ok(proof),
        None => Err(NoProof::of(db, slot)),
    }
}

/// The proof of the newest block that has one. The records of the very newest blocks are often here before
/// their shreds.
pub fn prove_newest_block(
    db: &StateDb,
    kind: &str,
    epoch_bls: Option<&EpochBlsSet>,
) -> Result<Value, NoProof> {
    let newest = db.latest_proof_slot();
    (newest.saturating_sub(MAX_PROOF_STEPS_BACK)..=newest)
        .rev()
        .find_map(|slot| block_with_proof(db, slot, kind, epoch_bls, None))
        .map(|(_, proof)| proof)
        .ok_or(NoProof {
            slot: None,
            retry_ms: Some(1_000),
        })
}

fn block_with_proof(
    db: &StateDb,
    slot: u64,
    kind: &str,
    epoch_bls: Option<&EpochBlsSet>,
    tx: Option<&StoredTx>,
) -> Option<(StoredBlockProof, Value)> {
    let shreds = db.get_block_shred_leaves(slot).ok().flatten()?;
    let record = db.get_block_proof(slot).ok().flatten()?;
    let proof = build_tier1_block_proof_json(db, &record, &shreds, kind, epoch_bls, tx)?;
    Some((record, proof))
}

/// Builds the Tier-1 `L1_CRYPTOGRAPHIC_PROOF` V3 JSON object of a stored `CF_PROOFS` block record, or of `tx_meta`
/// in this block, out of its `BTAP_TYPE_BLOCK_SHREDS` payload.
///
/// `None` unless everything that `@bloodclient/verify` follows is in it and right: the seal of the leader, the branch
/// up to the block id, the last FEC set with nothing but the tick that carries the blockhash. A transaction is shown in
/// its place: with every shred from the start of its entry batch on, and the one that ends the batch before. Nothing
/// says where it is, whoever checks the proof reads the entries up to it. That 64 bytes stand somewhere in a shred
/// would prove nothing, anybody can write them into a memo.
fn build_tier1_block_proof_json(
    db: &StateDb,
    record: &StoredBlockProof,
    shred_leaves_raw: &[u8],
    kind: &str,
    epoch_bls: Option<&EpochBlsSet>,
    tx_meta: Option<&StoredTx>,
) -> Option<Value> {
    let fec_count = record.fec_sets.len();
    let parent_id_opt = if record.parent_slot > 0 {
        db.get_block_proof(record.parent_slot)
            .ok()
            .flatten()
            .map(|p| p.block_id)
    } else {
        None
    };

    let leaves = parse_block_shred_leaves_payload(shred_leaves_raw)
        .filter(|rec| rec.slot == record.slot)?;
    // Where a shred belongs is in its own header, which the tree covers.
    let mut sets: Vec<KnownSet<'_>> = vec![[None; SET_SIZE]; fec_count];
    let tick_shred = (&leaves.tick_shred_bytes, &leaves.tick_branch);
    let data_shreds = leaves.data_shreds.iter().map(|shred| (&shred.shred_bytes, &shred.branch));
    for (raw, branch) in data_shreds.chain([tick_shred]) {
        let Some(shred) = KnownShred::read(raw, branch, record.slot) else {
            continue;
        };
        let index = shred.meta.shred_index as usize;
        if let Some(set) = sets.get_mut(index / SET_SIZE) {
            set[index % SET_SIZE] = Some(shred);
        }
    }

    // The last set holds one tick: one entry of one hash and no transactions.
    let fec_index = fec_count.checked_sub(1)?;
    let fec = &record.fec_sets[fec_index];
    let tick = sets[fec_index][0]?;
    let one = 1u64.to_le_bytes();
    if tick.data() != [&one[..], &one, &record.last_blockhash, &[0; 8]].concat() {
        return None;
    }
    let last_set = whole_set(&sets[fec_index], fec, &record.leader, true)?;
    let (branch_steps, branch_verified, tree_mode) =
        resolve_fec_block_id_branch(record, parent_id_opt, fec_index);
    if !branch_verified {
        return None;
    }
    let tick_branch: Vec<BlockIdBranchStep> = last_set[0][tick.meta.proof_off..]
        .chunks_exact(MERKLE_STEP_BYTES)
        .take(SHRED_TREE_STEPS)
        .map(|sibling| BlockIdBranchStep {
            sibling: sibling.try_into().unwrap(),
            is_right: true,
        })
        .collect();
    let shred_leaf = json!({
        "slot": record.slot,
        "fecSetIndex": tick.meta.fec_set_index,
        "shredIndexInSet": tick.meta.shred_index_in_set,
        "blockhashOffset": SHRED_DATA_HEADER_LEN + 16,
        "shredBytesHex": encode_hex(&last_set[0]),
        "shredBranch20B": branch_steps_to_json(&tick_branch),
        "fecRoot": encode_pubkey(&fec.fec_root),
        "fecSeal": encode_signature(&fec.fec_seal),
    });

    let mut unverified = serde_json::Map::new();
    unverified.insert("parentSlot".to_string(), json!(record.parent_slot));
    unverified.insert("madeMs".to_string(), json!(record.made_ms));
    unverified.insert(
        "bankHash".to_string(),
        json!(encode_pubkey(&record.bank_hash)),
    );
    unverified.insert("sigCount".to_string(), json!(record.sig_count));
    unverified.insert("fecCount".to_string(), json!(fec_count));
    unverified.insert("fecSealVerified".to_string(), json!(true));
    unverified.insert("blockIdBranchVerified".to_string(), json!(true));
    unverified.insert("blockIdTreeMode".to_string(), json!(tree_mode));
    unverified.insert(
        "shredCount".to_string(),
        json!(leaves.data_shreds.len()),
    );
    note_epoch(&mut unverified, epoch_bls, record.slot);

    let mut obj = serde_json::Map::new();
    obj.insert("proofVersion".to_string(), json!(PROOF_VERSION_V3));
    obj.insert("tier".to_string(), json!(PROOF_TIER_L1));
    obj.insert("kind".to_string(), json!(kind));
    obj.insert("slot".to_string(), json!(record.slot));
    obj.insert("leader".to_string(), json!(encode_pubkey(&record.leader)));
    obj.insert(
        "blockId".to_string(),
        json!(encode_pubkey(&record.block_id)),
    );
    obj.insert(
        "lastBlockhash".to_string(),
        json!(encode_pubkey(&record.last_blockhash)),
    );
    obj.insert("fecIndex".to_string(), json!(fec_index));
    obj.insert("fecRoot".to_string(), json!(encode_pubkey(&fec.fec_root)));
    obj.insert(
        "fecSeal".to_string(),
        json!(encode_signature(&fec.fec_seal)),
    );
    obj.insert(
        "blockIdBranch".to_string(),
        json!(branch_steps_to_json(&branch_steps)),
    );
    obj.insert("shredLeaf".to_string(), shred_leaf);
    // It says that no set comes behind this one.
    obj.insert("lastShred".to_string(), json!(BASE64.encode(&last_set[SET_SIZE - 1])));

    if let Some(tx) = tx_meta {
        let (transaction, first, last) = find_transaction(&sets[..fec_index], &tx.signature)?;
        // The shred before the first one ends the batch before. The first batch of a block has none.
        let shown = first.saturating_sub(1)..=last;
        let mut entry_shreds = Vec::new();
        let mut entry_sets = Vec::new();
        for index in shown.start() / SET_SIZE..=last / SET_SIZE {
            let shreds = whole_set(&sets[index], &record.fec_sets[index], &record.leader, false)?;
            let (branch, true, _) = resolve_fec_block_id_branch(record, parent_id_opt, index) else {
                return None;
            };
            let branch: Vec<String> = branch.iter().map(|step| encode_hex(&step.sibling)).collect();
            entry_sets.push(json!({ "fecIndex": index, "blockIdBranch": branch }));
            for (place, shred) in shreds.iter().enumerate() {
                if shown.contains(&(index * SET_SIZE + place)) {
                    entry_shreds.push(BASE64.encode(shred));
                }
            }
        }
        obj.insert(
            "txSignature".to_string(),
            json!(encode_signature(&tx.signature)),
        );
        obj.insert("transaction".to_string(), json!(BASE64.encode(&transaction)));
        obj.insert("entryShreds".to_string(), json!(entry_shreds));
        obj.insert("entrySets".to_string(), json!(entry_sets));
        unverified.insert("txIndex".to_string(), json!(tx.tx_index));
        unverified.insert(
            "txHash".to_string(),
            json!(encode_pubkey(&sha256(&tx.raw))),
        );
        unverified.insert("blockTime".to_string(), json!(tx.block_time));
        unverified.insert("fee".to_string(), json!(tx.fee));
    }

    obj.insert("unverified".to_string(), Value::Object(unverified));
    Some(Value::Object(obj))
}

/// Computes deterministic `BLOOD_ACCOUNT_STATE_V2` SHA-256 commitment over every user-visible
/// account field (using `sha256(&a.data)` instead of raw data bytes, and always committing
/// `sure` and `stale` even when `!exists`).
///
/// Exact byte layout:
/// `b"BLOOD_ACCOUNT_STATE_V2" || pubkey(32) || eff_slot(u64 LE) || exists(u8)`
/// `|| [if exists: acct.slot(u64 LE) || lamports(u64 LE) || owner(32) || executable(u8)`
/// `    || rent_epoch(u64 LE) || data_len(u64 LE) || data_sha256(32)]`
/// `|| sure(u8) || stale(u8)`
pub fn compute_account_commitment_v2(
    pubkey: &[u8; 32],
    eff_slot: u64,
    acct: Option<&StoredAccount>,
    default_sure: bool,
    default_stale: bool,
) -> ([u8; 32], Option<[u8; 32]>) {
    let mut h = Sha256::new();
    h.update(ACCOUNT_STATE_V2_PREFIX);
    h.update(pubkey);
    h.update(&eff_slot.to_le_bytes());

    let (data_sha256, sure, stale) = match acct {
        Some(a) if a.lamports > 0 => {
            let d_hash = sha256(&a.data);
            h.update(&[1u8]);
            h.update(&a.slot.to_le_bytes());
            h.update(&a.lamports.to_le_bytes());
            h.update(&a.owner);
            h.update(&[u8::from(a.executable)]);
            h.update(&a.rent_epoch.to_le_bytes());
            h.update(&(a.data.len() as u64).to_le_bytes());
            h.update(&d_hash);
            (Some(d_hash), a.sure, a.stale)
        }
        Some(a) => {
            h.update(&[0u8]);
            (None, a.sure, a.stale)
        }
        None => {
            h.update(&[0u8]);
            (None, default_sure, default_stale)
        }
    };
    h.update(&[u8::from(sure)]);
    h.update(&[u8::from(stale)]);
    (h.finalize(), data_sha256)
}

/// Computes `BLOOD_ACCOUNT_STATE_V2` commitment using default `sure = false, stale = false` when `acct` is `None`.
#[allow(dead_code)]
pub fn compute_account_commitment(
    pubkey: &[u8; 32],
    slot: u64,
    acct: Option<&StoredAccount>,
) -> [u8; 32] {
    compute_account_commitment_v2(pubkey, slot, acct, false, false).0
}

/// Encodes the canonical `BLOOD_PROOF_RECEIPT_V2` byte payload signed via Ed25519 over its SHA-256 digest.
///
/// Exact byte layout:
/// `b"BLOOD_PROOF_RECEIPT_V2" || pubkey(32) || eff_slot(u64 LE) || account_hash(32)`
/// `|| sure(u8) || stale(u8) || anchor_slot(u64 LE) || anchor_block_id(32) || anchor_bank_hash(32)`
/// `|| has_last_write(u8) || [last_write_sig(64) if 1] || ts_ms(u64 LE)`
#[allow(clippy::too_many_arguments)]
pub fn encode_account_receipt_v2(
    pubkey: &[u8; 32],
    eff_slot: u64,
    account_hash: &[u8; 32],
    sure: bool,
    stale: bool,
    anchor_slot: u64,
    anchor_block_id: &[u8; 32],
    anchor_bank_hash: &[u8; 32],
    last_write_sig: Option<&[u8; 64]>,
    ts_ms: u64,
) -> Vec<u8> {
    let mut out = Vec::with_capacity(if last_write_sig.is_some() { 241 } else { 177 });
    out.extend_from_slice(RECEIPT_V2_DOMAIN_PREFIX);
    out.extend_from_slice(pubkey);
    out.extend_from_slice(&eff_slot.to_le_bytes());
    out.extend_from_slice(account_hash);
    out.push(u8::from(sure));
    out.push(u8::from(stale));
    out.extend_from_slice(&anchor_slot.to_le_bytes());
    out.extend_from_slice(anchor_block_id);
    out.extend_from_slice(anchor_bank_hash);
    if let Some(sig) = last_write_sig {
        out.push(1u8);
        out.extend_from_slice(sig);
    } else {
        out.push(0u8);
    }
    out.extend_from_slice(&ts_ms.to_le_bytes());
    out
}

/// The newest indexed transaction that names `pubkey` and is not later than `slot`. An account that
/// thousands of later ones name gets none.
fn last_transaction_at(db: &StateDb, pubkey: &[u8; 32], slot: u64) -> Option<AddrSigEntry> {
    let mut before: Option<[u8; 64]> = None;
    for limit in [1, 1_000, 1_000, 1_000, 1_000] {
        let mut page = db
            .get_signatures_for_address(pubkey, limit, before.as_ref(), None)
            .ok()?;
        if let Some(at) = page.iter().position(|entry| entry.slot <= slot) {
            return Some(page.swap_remove(at));
        }
        before = Some(page.last()?.signature);
    }
    None
}

/// Builds a brutally honest Tier-2 (`FRAUD_PROVABLE_ATTESTATION`) V2 proof for an account or balance,
/// committing every user-visible field into `BLOOD_ACCOUNT_STATE_V2` and `BLOOD_PROOF_RECEIPT_V2`,
/// isolating all decorative/unsigned metadata inside `"unverified"`, and NEVER fabricating an L1
/// `AccountsLtHash` inclusion proof.
///
/// `slot` is what gets signed: `acct`, or that there is no such account, must be known to be exactly
/// right at this slot (`rpc::exact::read_accounts`), and nothing later than it goes into the receipt.
pub fn build_tier2_account_proof_json(
    db: &StateDb,
    signer: &ProofSigner,
    pubkey: &[u8; 32],
    acct: Option<&StoredAccount>,
    slot: u64,
    epoch_bls: Option<&EpochBlsSet>,
) -> Value {
    let exact = acct.map(|a| StoredAccount {
        slot: a.slot.min(slot),
        sure: true,
        stale: false,
        ..a.clone()
    });
    let acct = exact.as_ref();
    let (account_hash, data_sha256) = compute_account_commitment_v2(pubkey, slot, acct, true, false);

    let last_write = last_transaction_at(db, pubkey, slot);
    let last_write_sig = last_write.as_ref().map(|e| encode_signature(&e.signature));
    let last_write_slot = last_write.as_ref().map(|e| e.slot);

    // Attach a Tier-1 L1 block anchor: the block of the last transaction, or else the newest one up to `slot`
    // that has a proof. A receipt without any is signed with an anchor of zeros.
    let anchor = last_write_slot
        .into_iter()
        .chain((slot.saturating_sub(MAX_ANCHOR_STEPS_BACK)..=slot).rev())
        .find_map(|slot| block_with_proof(db, slot, "block", epoch_bls, None));
    let (anchor_record, l1_block_anchor) = anchor.unzip();

    let anchor_block_id = anchor_record
        .as_ref()
        .map(|r| r.block_id)
        .unwrap_or([0u8; 32]);
    let anchor_bank_hash = anchor_record
        .as_ref()
        .map(|r| r.bank_hash)
        .unwrap_or([0u8; 32]);
    let anchor_slot = anchor_record.as_ref().map(|r| r.slot).unwrap_or(0);

    let (exists, lamports, owner, executable, rent_epoch, space, account_slot, closed_at_slot) = match acct {
        Some(a) if a.lamports > 0 => (
            true,
            a.lamports,
            Some(encode_pubkey(&a.owner)),
            a.executable,
            a.rent_epoch,
            a.data.len(),
            Some(a.slot),
            None,
        ),
        Some(a) => (false, 0, None, false, 0, 0, None, Some(a.slot)),
        None => (false, 0, None, false, 0, 0, None, None),
    };

    let ts_ms = now_unix_ms();
    let receipt_payload = encode_account_receipt_v2(
        pubkey,
        slot,
        &account_hash,
        true,
        false,
        anchor_slot,
        &anchor_block_id,
        &anchor_bank_hash,
        last_write.as_ref().map(|lw| &lw.signature),
        ts_ms,
    );

    let (payload_hash, sig) = signer.sign_receipt_v2(&receipt_payload);
    let sig_verified = ed25519_verify(signer.pubkey(), &payload_hash, &sig);

    let mut unverified = serde_json::Map::new();
    unverified.insert("l1BoundaryNote".to_string(), json!(L1_BOUNDARY_NOTE));
    unverified.insert("lastWriteSlot".to_string(), json!(last_write_slot));
    unverified.insert("verifiedByNode".to_string(), json!(sig_verified));
    if let Some(cs) = closed_at_slot {
        unverified.insert("closedAtSlot".to_string(), json!(cs));
    }
    note_epoch(&mut unverified, epoch_bls, slot);

    // A canonical decimal string when > JS `Number.MAX_SAFE_INTEGER` (such as Solana's rent-exempt
    // `u64::MAX = 18446744073709551615`, or the lamports of a wallet with more than 9,007,199 SOL) so
    // browser/Node JSON.parse never loses precision during `BLOOD_ACCOUNT_STATE_V2` reconstruction.
    const JS_MAX_SAFE_INT: u64 = 9_007_199_254_740_991;
    let safe_u64 = |n: u64| if n > JS_MAX_SAFE_INT { json!(n.to_string()) } else { json!(n) };

    json!({
        "proofVersion": PROOF_VERSION_V2,
        "tier": PROOF_TIER_ATTESTATION,
        "kind": "account",
        "pubkey": encode_pubkey(pubkey),
        "slot": slot,
        "exists": exists,
        "lamports": safe_u64(lamports),
        "owner": owner,
        "executable": executable,
        "rentEpoch": safe_u64(rent_epoch),
        "space": space,
        "dataSha256": data_sha256.map(|h| encode_pubkey(&h)),
        "accountSlot": account_slot,
        "sure": true,
        "stale": false,
        "accountHash": encode_pubkey(&account_hash),
        "anchorSlot": anchor_slot,
        "anchorBlockId": encode_pubkey(&anchor_block_id),
        "anchorBankHash": encode_pubkey(&anchor_bank_hash),
        "lastWriteSig": last_write_sig,
        "l1BlockAnchor": l1_block_anchor,
        "receipt": {
            "version": PROOF_VERSION_V2,
            "algorithm": "Ed25519",
            "attestationPubkey": signer.pubkey_base58(),
            "payloadHash": encode_pubkey(&payload_hash),
            "signature": encode_signature(&sig),
            "timestampMs": ts_ms,
        },
        "unverified": Value::Object(unverified),
    })
}

/// Says beside a proof which epoch `slot` is in, if `set` is the one of that epoch: the schedule may
/// already hold the next one, or still the last.
fn note_epoch(unverified: &mut serde_json::Map<String, Value>, set: Option<&EpochBlsSet>, slot: u64) {
    let epoch = SolanaEpochSchedule::default().get_epoch(slot);
    let Some(set) = set.filter(|set| set.epoch == epoch) else {
        return;
    };
    unverified.insert("epoch".to_string(), json!(epoch));
    unverified.insert(
        "epochValidatorSetRoot".to_string(),
        json!(encode_pubkey(&set.epoch_validator_set_root)),
    );
}

/// The validators of one epoch with the stake that counts in it.
///
/// The stakes are the ones that the bank of a snapshot has frozen for the epoch. The leader schedule is
/// made of them as well, so the leader of every slot of the epoch is in this list.
#[derive(Debug, Clone)]
pub struct EpochValidators {
    /// `(vote, node, stake)` in the order of the leader schedule: the highest stake first, then the higher vote key.
    pub stakes: Vec<([u8; 32], [u8; 32], u64)>,
    /// Those of them that have a BLS key, if somebody has read the keys.
    pub bls: Option<EpochBlsSet>,
}

impl EpochValidators {
    /// `None` if no snapshot has brought the stakes of `epoch`. `active` is the set that the schedule holds.
    pub fn read(
        db: &StateDb,
        epoch: u64,
        active: Option<EpochBlsSet>,
    ) -> anyhow::Result<Option<Self>> {
        let mut stakes = db.get_epoch_vote_stakes(epoch)?.unwrap_or_default();
        stakes.retain(|(_, _, stake)| *stake > 0);
        if stakes.is_empty() {
            return Ok(None);
        }
        stakes.sort_unstable_by(|a, b| (b.2, b.0).cmp(&(a.2, a.0)));

        // A set can also be made of stakes that were only estimated.
        let frozen: HashSet<_> = stakes.iter().copied().collect();
        let is_made_of_these = |set: &EpochBlsSet| {
            let mut rows = set.validators.iter().map(|v| (v.vote_pubkey, v.node_pubkey, v.stake));
            rows.all(|row| frozen.contains(&row))
        };
        let bls = active
            .into_iter()
            .chain(db.get_epoch_bls_validators(epoch)?)
            .find(|set| set.epoch == epoch && is_made_of_these(set));
        Ok(Some(Self { stakes, bls }))
    }

    pub fn total_stake(&self) -> u64 {
        self.stakes.iter().map(|(_, _, stake)| stake).sum()
    }

    /// How much of the stake has a BLS key, in basis points.
    pub fn bls_stake_bps(&self) -> Option<u64> {
        let part = u128::from(self.bls.as_ref()?.bls_stake);
        Some((part * 10_000 / u128::from(self.total_stake())) as u64)
    }

    /// The root of the set of BLS keys. Without a single key there is none.
    pub fn bls_root(&self) -> Option<[u8; 32]> {
        let set = self.bls.as_ref().filter(|set| !set.validators.is_empty())?;
        Some(set.epoch_validator_set_root)
    }
}

/// Builds the `/v1/proof/epoch` & `blood_getEpochValidators` JSON payload. What is not known is `null`.
pub fn build_epoch_validators_json(
    db: &StateDb,
    signer: &ProofSigner,
    epoch: Option<u64>,
    known: Option<&EpochValidators>,
    limit: Option<usize>,
) -> Value {
    let bls = known.and_then(|known| known.bls.as_ref());
    let keys: HashMap<&[u8; 32], (usize, &[u8; 48])> = bls
        .into_iter()
        .flat_map(|set| set.validators.iter().enumerate())
        .map(|(rank, v)| (&v.vote_pubkey, (rank, &v.bls_pubkey)))
        .collect();
    let validators: Vec<Value> = known
        .into_iter()
        .flat_map(|known| known.stakes.iter().enumerate())
        .take(limit.unwrap_or(usize::MAX))
        .map(|(rank, (vote, node, stake))| {
            let mut row = json!({
                "rank": rank,
                "votePubkey": encode_pubkey(vote),
                "nodePubkey": encode_pubkey(node),
                "stake": stake,
            });
            if let Some((bls_rank, key)) = keys.get(vote) {
                row["blsRank"] = json!(bls_rank);
                row["blsPubkeyHex"] = json!(encode_hex(&key[..]));
                row["blsPubkeyBase58"] = json!(bs58::encode(key).into_string());
            }
            row
        })
        .collect();
    let root = known.and_then(EpochValidators::bls_root);

    json!({
        "ok": true,
        "epoch": epoch,
        "epochValidatorSetRoot": root.map(|root| encode_pubkey(&root)),
        "epochValidatorSetRootHex": root.map(|root| encode_hex(&root)),
        "totalStakeLamports": known.map(EpochValidators::total_stake),
        "blsStakeLamports": bls.map(|set| set.bls_stake),
        "blsStakeCoverageBps": known.and_then(EpochValidators::bls_stake_bps),
        "totalValidators": known.map(|known| known.stakes.len()),
        "blsValidatorCount": bls.map(|set| set.validators.len()),
        "ordering": "SIMD-0357 (stake DESC, bls_pubkey ASC)",
        "attestationPubkey": signer.pubkey_base58(),
        "attestationAlgorithm": "Ed25519",
        "proofsStoredCount": db.proofs_count(),
        "latestProofSlot": prove_newest_block(db, "block", None).ok().map(|proof| proof["slot"].clone()),
        "maxStoredProofSlots": crate::db::MAX_STORED_PROOF_SLOTS,
        "validators": validators,
    })
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use crate::manifest::{collect_epoch_bls_validators, VoteAccountStake};
    use crate::types::SYSTEM_PROGRAM_ID;
    use tempfile::tempdir;

    #[test]
    fn the_keys_of_an_epoch_count_only_with_the_frozen_stakes() {
        let dir = tempdir().unwrap();
        let db = StateDb::open(dir.path(), 16).unwrap();
        let entry = |n: u8, stake: u64, key: Option<u8>| VoteAccountStake {
            vote_pubkey: [n; 32],
            node_pubkey: [n + 100; 32],
            stake,
            bls_pubkey: key.map(|key| [key; 48]),
        };
        let entries = [
            entry(1, 50, Some(11)),
            entry(2, 300, None),
            entry(3, 50, Some(13)),
            entry(4, 0, Some(14)),
        ];
        let stakes: Vec<_> = entries
            .iter()
            .map(|e| (e.vote_pubkey, e.node_pubkey, e.stake))
            .collect();
        let set = collect_epoch_bls_validators(1129, &entries);
        assert!(EpochValidators::read(&db, 1129, Some(set.clone())).unwrap().is_none());

        db.put_epoch_vote_stakes(1129, &stakes).unwrap();
        let known = EpochValidators::read(&db, 1129, Some(set.clone())).unwrap().unwrap();
        assert_eq!(known.stakes, [stakes[1], stakes[2], stakes[0]]);
        assert_eq!((known.total_stake(), known.bls_stake_bps()), (400, Some(2_500)));
        assert_eq!(known.bls_root(), Some(set.epoch_validator_set_root));

        // The set of another epoch, and one whose stakes are the lamports of the vote accounts.
        let guessed = [entry(1, 27_074_400, Some(11)), entry(3, 27_074_400, Some(13))];
        for other in [
            collect_epoch_bls_validators(1130, &entries),
            collect_epoch_bls_validators(1129, &guessed),
        ] {
            let known = EpochValidators::read(&db, 1129, Some(other.clone())).unwrap().unwrap();
            assert_eq!((known.stakes.len(), known.bls_stake_bps(), known.bls), (3, None, None));
            // The stored one is used then.
            db.put_epoch_bls_set(1129, &set).unwrap();
            let known = EpochValidators::read(&db, 1129, Some(other)).unwrap().unwrap();
            assert_eq!(known.bls.as_ref(), Some(&set));
            db.put_epoch_bls_set(1129, &collect_epoch_bls_validators(1129, &guessed)).unwrap();
        }

        // Nobody has a key: a set is known, but there is nothing to make a root of.
        let bare = collect_epoch_bls_validators(1129, &[entry(1, 50, None), entry(2, 300, None)]);
        let known = EpochValidators::read(&db, 1129, Some(bare)).unwrap().unwrap();
        assert_eq!((known.bls_root(), known.bls_stake_bps()), (None, Some(0)));
    }

    #[test]
    fn a_proof_names_the_epoch_of_its_own_slot_or_none() {
        let entry = VoteAccountStake {
            vote_pubkey: [1; 32],
            node_pubkey: [2; 32],
            stake: 5,
            bls_pubkey: Some([3; 48]),
        };
        let set = collect_epoch_bls_validators(1129, &[entry]);
        for (slot, noted) in [
            (1129 * 432_000 - 1, false),
            (1129 * 432_000, true),
            (1130 * 432_000 - 1, true),
            (1130 * 432_000, false),
        ] {
            let mut unverified = serde_json::Map::new();
            note_epoch(&mut unverified, Some(&set), slot);
            let epoch = unverified.get("epoch").and_then(Value::as_u64);
            assert_eq!(epoch, noted.then_some(1129), "slot {slot}");
        }
    }

    #[test]
    fn sha256_matches_nist_test_vectors() {
        assert_eq!(
            encode_hex(&sha256(b"")),
            "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
        );
        assert_eq!(
            encode_hex(&sha256(b"abc")),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
        assert_eq!(
            encode_hex(&sha256(b"abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq")),
            "248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1"
        );
    }

    #[test]
    fn ed25519_matches_official_rfc8032_section_7_1_test_vectors() {
        // RFC 8032 Section 7.1 TEST 1 (empty message)
        let seed1: [u8; 32] = decode_hex(
            "9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60",
        )
        .unwrap()
        .try_into()
        .unwrap();
        let pk1 = ed25519_public_key(&seed1);
        assert_eq!(
            encode_hex(&pk1),
            "d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a"
        );
        let sig1 = ed25519_sign(&seed1, b"");
        assert_eq!(
            encode_hex(&sig1),
            "e5564300c360ac729086e2cc806e828a84877f1eb8e5d974d873e065224901555fb8821590a33bacc61e39701cf9b46bd25bf5f0595bbe24655141438e7a100b"
        );
        assert!(ed25519_verify(&pk1, b"", &sig1));
        assert!(!ed25519_verify(&pk1, b"x", &sig1));

        // RFC 8032 Section 7.1 TEST 2 (1-byte message 0x72)
        let seed2: [u8; 32] = decode_hex(
            "4ccd089b28ff96da9db6c346ec114e0f5b8a319f35aba624da8cf6ed4fb8a6fb",
        )
        .unwrap()
        .try_into()
        .unwrap();
        let pk2 = ed25519_public_key(&seed2);
        assert_eq!(
            encode_hex(&pk2),
            "3d4017c3e843895a92b70aa74d1b7ebc9c982ccf2ec4968cc0cd55f12af4660c"
        );
        let sig2 = ed25519_sign(&seed2, &[0x72]);
        assert_eq!(
            encode_hex(&sig2),
            "92a009a9f0d4cab8720e820b5f642540a2b27b5416503f8fb3762223ebdb69da085ac1e43e15996e458f3613d0f11d8c387b2eaeb4302aeeb00d291612bb0c00"
        );
        assert!(ed25519_verify(&pk2, &[0x72], &sig2));

        // RFC 8032 Section 7.1 TEST 3 (2-byte message 0xaf82)
        let seed3: [u8; 32] = decode_hex(
            "c5aa8df43f9f837bedb7442f31dcb7b166d38535076f094b85ce3a2e0b4458f7",
        )
        .unwrap()
        .try_into()
        .unwrap();
        let pk3 = ed25519_public_key(&seed3);
        assert_eq!(
            encode_hex(&pk3),
            "fc51cd8e6218a1a38da47ed00230f0580816ed13ba3303ac5deb911548908025"
        );
        let sig3 = ed25519_sign(&seed3, &[0xaf, 0x82]);
        assert_eq!(
            encode_hex(&sig3),
            "6291d657deec24024827e69c3abe01a30ce548a284743a445e3680d7db5ac3ac18ff9b538d16f290ae67f760984dc6594a7c15e9716ed28dc027beceea1ec40a"
        );
        assert!(ed25519_verify(&pk3, &[0xaf, 0x82], &sig3));

        // Tampering any bit in signature must fail verification.
        let mut bad_sig = sig3;
        bad_sig[63] ^= 0x01;
        assert!(!ed25519_verify(&pk3, &[0xaf, 0x82], &bad_sig));
    }

    #[test]
    fn block_id_branch_20_byte_truncated_merkle_proof_verifies_every_fec_leaf() {
        let parent_slot = 380_000_000u64;
        let parent_id = sha256(b"parent-block-id");
        let fec_roots: Vec<[u8; 32]> = (0u8..5)
            .map(|i| sha256(&[b'F', b'E', b'C', i]))
            .collect();

        // 1. Roots-only tree
        let root_only = compute_shred_merkle_root(&fec_roots);
        for (i, leaf) in fec_roots.iter().enumerate() {
            let (branch, computed) = build_shred_merkle_branch(&fec_roots, i).unwrap();
            assert_eq!(computed, root_only);
            assert_eq!(verify_block_id_branch(leaf, &branch), root_only);
            // Mutated leaf must never match block_id.
            let mut tampered = *leaf;
            tampered[0] ^= 0x80;
            assert_ne!(verify_block_id_branch(&tampered, &branch), root_only);
        }

        // 2. Parent-tied tree matching `node/shred.blood::block_id`
        let block_id = compute_block_id_with_parent(&fec_roots, parent_slot, &parent_id);
        let mut leaves = fec_roots.clone();
        leaves.push(parent_tie_leaf(parent_slot, &parent_id, fec_roots.len() as u32));
        for (i, leaf) in fec_roots.iter().enumerate() {
            let (branch, computed) = build_shred_merkle_branch(&leaves, i).unwrap();
            assert_eq!(computed, block_id);
            assert_eq!(verify_block_id_branch(leaf, &branch), block_id);
        }
    }

    #[test]
    fn tier1_and_tier2_proofs_are_honest_and_cryptographically_verified() {
        let dir = tempdir().unwrap();
        let db = StateDb::open(dir.path(), 32).unwrap();
        let signer = ProofSigner::from_db(&db);

        let leader_seed = [0x42u8; 32];
        let leader_pk = ed25519_public_key(&leader_seed);

        let parent_id = sha256(b"slot-999-id");
        let parent_proof = StoredBlockProof {
            slot: 999,
            parent_slot: 998,
            made_ms: 1_750_000_999_000,
            sig_count: 10,
            leader: leader_pk,
            block_id: parent_id,
            bank_hash: sha256(b"bank-999"),
            last_blockhash: sha256(b"bh-999"),
            fec_sets: vec![FecSetProof {
                fec_root: parent_id,
                fec_seal: ed25519_sign(&leader_seed, &parent_id),
            }],
        };
        db.put_block_proof(&parent_proof).unwrap();

        let [one, two] = two_transactions();
        let (proof_1000, shreds) = real_block(&leader_seed, 1000, &parent_proof, &one, &two);
        let block_id = proof_1000.block_id;
        db.put_block_proof(&proof_1000).unwrap();
        assert!(prove_block(&db, 1000, "block", None, None).is_err());

        // Tier-1 L1 proof verification
        db.put_block_shred_leaves(1000, &encode_block_shred_leaves_payload(&shreds))
            .unwrap();
        let tier1 = prove_block(&db, 1000, "block", None, None).unwrap();
        assert_eq!(tier1["proofVersion"], PROOF_VERSION_V3);
        assert_eq!(tier1["tier"], PROOF_TIER_L1);
        assert_eq!(tier1["slot"], 1000u64);
        assert_eq!(tier1["fecIndex"], 5);
        assert_eq!(tier1["unverified"]["fecSealVerified"], true);
        assert_eq!(tier1["unverified"]["blockIdBranchVerified"], true);
        assert_eq!(tier1["unverified"]["blockIdTreeMode"], "shred_merkle_20_parent_tied");
        assert!(!tier1["blockIdBranch"].as_array().unwrap().is_empty());

        // Tier-2 account proof V2 verification
        let alice = [0x11u8; 32];
        let acct = StoredAccount {
            slot: 1000,
            lamports: 42_000_000_000,
            owner: SYSTEM_PROGRAM_ID,
            executable: false,
            rent_epoch: 18446744073709551615,
            sure: true,
            stale: false,
            data: b"hello-account-data".to_vec(),
        };
        db.put_account(&alice, &acct).unwrap();

        let tier2 = build_tier2_account_proof_json(&db, &signer, &alice, Some(&acct), 1000, None);
        assert_eq!(tier2["proofVersion"], PROOF_VERSION_V2);
        assert_eq!(tier2["tier"], PROOF_TIER_ATTESTATION);
        assert_eq!(tier2["rentEpoch"], "18446744073709551615");
        assert_eq!(tier2["space"], 18u64);
        assert_eq!(
            tier2["dataSha256"],
            encode_pubkey(&sha256(b"hello-account-data"))
        );
        assert_eq!(tier2["accountSlot"], 1000u64);
        assert_eq!(tier2["sure"], true);
        assert_eq!(tier2["stale"], false);
        assert_eq!(tier2["anchorSlot"], 1000u64);
        assert_eq!(tier2["anchorBlockId"], encode_pubkey(&block_id));
        assert_eq!(tier2["anchorBankHash"], encode_pubkey(&proof_1000.bank_hash));
        assert_eq!(tier2["unverified"]["l1BoundaryNote"], L1_BOUNDARY_NOTE);
        assert_eq!(tier2["unverified"]["verifiedByNode"], true);
        assert_eq!(tier2["receipt"]["version"], PROOF_VERSION_V2);
        assert_eq!(tier2["receipt"]["attestationPubkey"], signer.pubkey_base58());
        assert!(tier2["receipt"].get("verified").is_none());
        assert_eq!(tier2["l1BlockAnchor"]["tier"], PROOF_TIER_L1);
        assert_eq!(tier2["l1BlockAnchor"]["proofVersion"], PROOF_VERSION_V3);
        assert_eq!(tier2["l1BlockAnchor"]["slot"], 1000u64);
        assert_eq!(tier2["l1BlockAnchor"]["unverified"]["fecSealVerified"], true);
    }

    #[test]
    fn account_v2_commitment_and_receipt_reject_every_field_mutation() {
        let signer = ProofSigner::from_seed([0x5Au8; 32]);
        let pubkey = [0x11u8; 32];
        let owner = [0x22u8; 32];
        let eff_slot = 390_123_456u64;
        let acct = StoredAccount {
            slot: 390_123_400,
            lamports: 9_470_000_000,
            owner,
            executable: false,
            rent_epoch: 99,
            sure: true,
            stale: false,
            data: b"token-balance-payload".to_vec(),
        };
        let (base_hash, base_data_sha) =
            compute_account_commitment_v2(&pubkey, eff_slot, Some(&acct), false, false);
        assert_eq!(base_data_sha.unwrap(), sha256(b"token-balance-payload"));

        // Every single account field mutation MUST change `compute_account_commitment_v2`.
        let mut mut_pk = pubkey;
        mut_pk[0] ^= 1;
        assert_ne!(
            compute_account_commitment_v2(&mut_pk, eff_slot, Some(&acct), false, false).0,
            base_hash
        );
        assert_ne!(
            compute_account_commitment_v2(&pubkey, eff_slot + 1, Some(&acct), false, false).0,
            base_hash
        );
        assert_ne!(
            compute_account_commitment_v2(&pubkey, eff_slot, None, true, false).0,
            base_hash
        );

        let mut a = acct.clone();
        a.slot += 1;
        assert_ne!(compute_account_commitment_v2(&pubkey, eff_slot, Some(&a), false, false).0, base_hash);

        let mut a = acct.clone();
        a.lamports = 9_999_999_000_000_000;
        assert_ne!(compute_account_commitment_v2(&pubkey, eff_slot, Some(&a), false, false).0, base_hash);

        let mut a = acct.clone();
        a.owner[0] ^= 1;
        assert_ne!(compute_account_commitment_v2(&pubkey, eff_slot, Some(&a), false, false).0, base_hash);

        let mut a = acct.clone();
        a.executable = true;
        assert_ne!(compute_account_commitment_v2(&pubkey, eff_slot, Some(&a), false, false).0, base_hash);

        let mut a = acct.clone();
        a.rent_epoch += 1;
        assert_ne!(compute_account_commitment_v2(&pubkey, eff_slot, Some(&a), false, false).0, base_hash);

        let mut a = acct.clone();
        a.data.push(0x00);
        assert_ne!(compute_account_commitment_v2(&pubkey, eff_slot, Some(&a), false, false).0, base_hash);

        let mut a = acct.clone();
        a.sure = false;
        assert_ne!(compute_account_commitment_v2(&pubkey, eff_slot, Some(&a), false, false).0, base_hash);

        let mut a = acct.clone();
        a.stale = true;
        assert_ne!(compute_account_commitment_v2(&pubkey, eff_slot, Some(&a), false, false).0, base_hash);

        // Even when `!exists`, mutating `sure` or `stale` MUST change `account_hash`.
        let (absent_base, absent_dsha) =
            compute_account_commitment_v2(&pubkey, eff_slot, None, false, false);
        assert!(absent_dsha.is_none());
        assert_ne!(
            compute_account_commitment_v2(&pubkey, eff_slot, None, true, false).0,
            absent_base
        );
        assert_ne!(
            compute_account_commitment_v2(&pubkey, eff_slot, None, false, true).0,
            absent_base
        );

        // Receipt V2 signature must fail when ANY receipt field is mutated.
        let anchor_slot = 390_123_455u64;
        let anchor_block_id = [0x33u8; 32];
        let anchor_bank_hash = [0x44u8; 32];
        let last_write_sig = [0x55u8; 64];
        let ts_ms = 1_765_000_000_123u64;
        let payload = encode_account_receipt_v2(
            &pubkey,
            eff_slot,
            &base_hash,
            acct.sure,
            acct.stale,
            anchor_slot,
            &anchor_block_id,
            &anchor_bank_hash,
            Some(&last_write_sig),
            ts_ms,
        );
        assert_eq!(payload.len(), 241);
        let (payload_hash, sig) = signer.sign_receipt_v2(&payload);
        assert!(ed25519_verify(signer.pubkey(), &payload_hash, &sig));

        let mutated_payloads = vec![
            encode_account_receipt_v2(&mut_pk, eff_slot, &base_hash, true, false, anchor_slot, &anchor_block_id, &anchor_bank_hash, Some(&last_write_sig), ts_ms),
            encode_account_receipt_v2(&pubkey, eff_slot + 1, &base_hash, true, false, anchor_slot, &anchor_block_id, &anchor_bank_hash, Some(&last_write_sig), ts_ms),
            encode_account_receipt_v2(&pubkey, eff_slot, &[0x99u8; 32], true, false, anchor_slot, &anchor_block_id, &anchor_bank_hash, Some(&last_write_sig), ts_ms),
            encode_account_receipt_v2(&pubkey, eff_slot, &base_hash, false, false, anchor_slot, &anchor_block_id, &anchor_bank_hash, Some(&last_write_sig), ts_ms),
            encode_account_receipt_v2(&pubkey, eff_slot, &base_hash, true, true, anchor_slot, &anchor_block_id, &anchor_bank_hash, Some(&last_write_sig), ts_ms),
            encode_account_receipt_v2(&pubkey, eff_slot, &base_hash, true, false, anchor_slot + 1, &anchor_block_id, &anchor_bank_hash, Some(&last_write_sig), ts_ms),
            encode_account_receipt_v2(&pubkey, eff_slot, &base_hash, true, false, anchor_slot, &[0x34u8; 32], &anchor_bank_hash, Some(&last_write_sig), ts_ms),
            encode_account_receipt_v2(&pubkey, eff_slot, &base_hash, true, false, anchor_slot, &anchor_block_id, &[0x45u8; 32], Some(&last_write_sig), ts_ms),
            encode_account_receipt_v2(&pubkey, eff_slot, &base_hash, true, false, anchor_slot, &anchor_block_id, &anchor_bank_hash, None, ts_ms),
            encode_account_receipt_v2(&pubkey, eff_slot, &base_hash, true, false, anchor_slot, &anchor_block_id, &anchor_bank_hash, Some(&[0x56u8; 64]), ts_ms),
            encode_account_receipt_v2(&pubkey, eff_slot, &base_hash, true, false, anchor_slot, &anchor_block_id, &anchor_bank_hash, Some(&last_write_sig), ts_ms + 1),
        ];
        for (i, mp) in mutated_payloads.iter().enumerate() {
            let mh = sha256(mp);
            assert_ne!(mh, payload_hash, "mutated receipt #{i} must alter payload_hash");
            assert!(!ed25519_verify(signer.pubkey(), &mh, &sig), "mutated receipt #{i} must fail Ed25519");
        }
    }

    /// A data shred of a set whose tree is not there yet.
    fn data_shred(slot: u64, shred_index: u32, ends: u8, data: &[u8], chained_root: &[u8; 32]) -> Vec<u8> {
        let mut raw = vec![0u8; SHRED_SIZE];
        raw[64] = 0x96; // Chained Merkle data shred (6 proof steps, proof_off = 1083)
        raw[65..73].copy_from_slice(&slot.to_le_bytes());
        raw[73..77].copy_from_slice(&shred_index.to_le_bytes());
        raw[77..79].copy_from_slice(&1u16.to_le_bytes());
        raw[79..83].copy_from_slice(&(shred_index - shred_index % SHRED_SET_SIZE).to_le_bytes());
        raw[83..85].copy_from_slice(&1u16.to_le_bytes());
        // The low bits count the ticks of the leader. All shreds of a set have the same.
        raw[85] = ends | 0x2a;
        let end = SHRED_DATA_HEADER_LEN + data.len();
        raw[86..88].copy_from_slice(&(end as u16).to_le_bytes());
        raw[SHRED_DATA_HEADER_LEN..end].copy_from_slice(data);
        raw[1083 - 32..1083].copy_from_slice(chained_root);
        raw
    }

    /// Seals 32 data shreds as a leader does: `(root, seal)`, with the way to the root behind every shred.
    fn seal_set(shreds: &mut [Vec<u8>], leader_seed: &[u8; 32]) -> FecSetProof {
        assert_eq!(shreds.len(), SET_SIZE);
        let mut leaves: Vec<[u8; 32]> = shreds.iter().map(|s| shred_leaf_hash(&s[64..1083])).collect();
        leaves.extend((0u8..32).map(|coding| sha256(&[b'C', coding])));
        let fec_root = compute_shred_merkle_root(&leaves);
        let fec_seal = ed25519_sign(leader_seed, &fec_root);
        for (i, shred) in shreds.iter_mut().enumerate() {
            let (branch, _) = build_shred_merkle_branch(&leaves, i).unwrap();
            shred[..64].copy_from_slice(&fec_seal);
            for (step, st) in branch.iter().enumerate() {
                shred[1083 + step * 20..][..20].copy_from_slice(&st.sibling);
            }
        }
        FecSetProof { fec_root, fec_seal }
    }

    /// The way to the root that a whole shred carries behind it.
    fn way_to_root(shred: &[u8]) -> Vec<BlockIdBranchStep> {
        let meta = parse_solana_data_shred_meta(shred).unwrap();
        (0..SHRED_TREE_STEPS)
            .map(|step| BlockIdBranchStep {
                sibling: shred[meta.proof_off + step * 20..][..20].try_into().unwrap(),
                is_right: (meta.shred_index_in_set >> step) & 1 == 0,
            })
            .collect()
    }

    /// A transaction that the key of `seed` has really signed, for `program` and with `data`, in one of the three
    /// forms that lie in blocks: `None` is the oldest one.
    pub(crate) fn signed_transaction(
        seed: &[u8; 32],
        version: Option<u8>,
        program: &[u8; 32],
        data: &[u8],
    ) -> Vec<u8> {
        let payer = ed25519_public_key(seed);
        let recent = sha256(b"recent-blockhash");
        if version == Some(1) {
            // One signer, one account that is only read, no settings. One instruction, two keys.
            let mut wire = vec![crate::solana::TX_V1_PREFIX, 1, 0, 1, 0, 0, 0, 0];
            wire.extend([&recent[..], &[1, 2], &payer, program, &[1, 1]].concat());
            wire.extend((data.len() as u16).to_le_bytes());
            wire.push(0);
            wire.extend(data);
            let signature = ed25519_sign(seed, &wire);
            wire.extend(signature);
            return wire;
        }
        let mut message = if version.is_some() { vec![0x80] } else { Vec::new() };
        message.extend([&[1, 0, 1, 2][..], &payer, program, &recent, &[1, 1, 1, 0]].concat());
        if data.len() < 0x80 {
            message.push(data.len() as u8);
        } else {
            message.extend([data.len() as u8 | 0x80, (data.len() >> 7) as u8]);
        }
        message.extend(data);
        if version.is_some() {
            message.push(0);
        }
        [&[1][..], &ed25519_sign(seed, &message), &message].concat()
    }

    /// The first signature of a transaction, which is its id.
    pub(crate) fn id_of(raw: &[u8]) -> [u8; 64] {
        let at = if raw[0] == crate::solana::TX_V1_PREFIX { raw.len() - 64 } else { 1 };
        raw[at..at + 64].try_into().unwrap()
    }

    fn a_vote(n: u8) -> Vec<u8> {
        signed_transaction(&[n; 32], None, &crate::types::VOTE_PROGRAM_ID, &[n; 120])
    }

    /// The first block of a test: only its id counts, for the block after it.
    pub(crate) fn parent_block(leader_seed: &[u8; 32], slot: u64) -> StoredBlockProof {
        let block_id = sha256(format!("parent-{slot}").as_bytes());
        StoredBlockProof {
            slot,
            parent_slot: slot - 1,
            made_ms: 1_770_000_000_000,
            sig_count: 1,
            leader: ed25519_public_key(leader_seed),
            block_id,
            bank_hash: sha256(b"bank-parent"),
            last_blockhash: sha256(b"bh-parent"),
            fec_sets: vec![FecSetProof {
                fec_root: block_id,
                fec_seal: ed25519_sign(leader_seed, &block_id),
            }],
        }
    }

    /// A block as leaders make them and as the node sends it, its record and its shreds. Its parts, each in FEC sets of
    /// its own: the header (set 0), a batch of entries with `single` between two votes (1), a longer one with `split`,
    /// which begins at the very end of its first set and goes on in the next (2 and 3), the footer (4) and the tick (5).
    pub(crate) fn real_block(
        leader_seed: &[u8; 32],
        slot: u64,
        parent: &StoredBlockProof,
        single: &[u8],
        split: &[u8],
    ) -> (StoredBlockProof, BlockShredLeavesRecord) {
        let last_blockhash = sha256(format!("last-tick-bh-{slot}").as_bytes());
        // Entries of one hash each. What the hashes are is not looked at here.
        let batch = |entries: &[&[&[u8]]]| {
            let mut out = (entries.len() as u64).to_le_bytes().to_vec();
            for (i, transactions) in entries.iter().enumerate() {
                out.extend(1u64.to_le_bytes());
                out.extend(sha256(&[i as u8]));
                out.extend((transactions.len() as u64).to_le_bytes());
                out.extend(transactions.concat());
            }
            out
        };
        let marker = |kind: u8, inside: &[&[u8]]| {
            let inside = [&[1][..], &inside.concat()].concat();
            [&[0; 8][..], &[1, 0, kind], &(inside.len() as u16).to_le_bytes(), &inside].concat()
        };
        let votes: Vec<Vec<u8>> = (1..=9).map(a_vote).collect();
        let first = batch(&[&[&votes[0]], &[single, &votes[1]]]);
        let filler = signed_transaction(&[0x0f; 32], None, &[0x0c; 32], &[0xaa; 900]);
        let before: Vec<&[u8]> = votes[2..8].iter().map(|v| &v[..]).chain([&filler[..]]).collect();
        let second = batch(&[&before, &[split, &votes[8]]]);
        let at = second.windows(split.len()).position(|w| w == split).unwrap();
        // How much a shred carries of it: 32 of them end behind the first bytes of `split`.
        let room = at / SET_SIZE + 1;
        assert!(room * SET_SIZE < at + split.len() && second.len() <= 2 * room * SET_SIZE && room <= 963);

        let parts: [(Vec<u8>, usize); 5] = [
            (marker(1, &[&parent.slot.to_le_bytes(), &parent.block_id]), 963),
            (first, 100),
            (second, room),
            (marker(0, &[&sha256(b"bank"), &1_770_000_000_400_000_000u64.to_le_bytes(), &[0]]), 963),
            ([&1u64.to_le_bytes()[..], &1u64.to_le_bytes(), &last_blockhash, &[0; 8]].concat(), 963),
        ];
        let mut fec_sets: Vec<FecSetProof> = Vec::new();
        let mut wire: Vec<Vec<u8>> = Vec::new();
        for (n, (part, room)) in parts.iter().enumerate() {
            let mut pieces: Vec<&[u8]> = part.chunks(*room).collect();
            pieces.resize(pieces.len().next_multiple_of(SET_SIZE), &[]);
            let ends = if n == parts.len() - 1 { 0xc0 } else { 0x40 };
            let last = wire.len() + pieces.len() - 1;
            for set in pieces.chunks(SET_SIZE) {
                let chained = fec_sets.last().map_or(parent.block_id, |set| set.fec_root);
                let from = wire.len();
                for (i, piece) in set.iter().enumerate() {
                    let flags = if from + i == last { ends } else { 0 };
                    wire.push(data_shred(slot, (from + i) as u32, flags, piece, &chained));
                }
                fec_sets.push(seal_set(&mut wire[from..], leader_seed));
            }
        }
        assert_eq!(fec_sets.len(), 6);

        // The node leaves out what carries nothing, and of the last set it sends only the tick.
        let tick = 5 * SET_SIZE;
        let data_shreds = wire[..tick].iter().enumerate().filter(|(_, shred)| shred[86..88] != [88, 0]);
        let shreds = BlockShredLeavesRecord {
            slot,
            tick_fec_set_index: 5,
            tick_shred_index_in_set: 0,
            blockhash_offset: 40,
            tick_shred_bytes: wire[tick][64..1083].to_vec(),
            tick_branch: way_to_root(&wire[tick]),
            data_shreds: data_shreds
                .map(|(index, shred)| StoredDataShredLeaf {
                    fec_set_index: (index / SET_SIZE) as u32,
                    shred_index_in_set: (index % SET_SIZE) as u32,
                    fec_root: fec_sets[index / SET_SIZE].fec_root,
                    fec_seal: fec_sets[index / SET_SIZE].fec_seal,
                    branch: way_to_root(shred),
                    shred_bytes: shred[64..1083].to_vec(),
                })
                .collect(),
        };
        let roots: Vec<[u8; 32]> = fec_sets.iter().map(|set| set.fec_root).collect();
        let record = StoredBlockProof {
            slot,
            parent_slot: parent.slot,
            made_ms: 1_770_000_000_400,
            sig_count: 12,
            leader: ed25519_public_key(leader_seed),
            block_id: compute_block_id_with_parent(&roots, parent.slot, &parent.block_id),
            bank_hash: sha256(format!("bank-{slot}").as_bytes()),
            last_blockhash,
            fec_sets,
        };
        (record, shreds)
    }

    /// Two transactions for a [`real_block`].
    pub(crate) fn two_transactions() -> [Vec<u8>; 2] {
        [None, Some(0)].map(|version| signed_transaction(&[0x5a; 32], version, &[0x0c; 32], b"two"))
    }

    /// Stores a [`real_block`] after `parent` and gives its record.
    pub(crate) fn put_real_block(
        db: &StateDb,
        leader_seed: &[u8; 32],
        slot: u64,
        parent: &StoredBlockProof,
        tx: &[u8],
    ) -> StoredBlockProof {
        let (record, shreds) = real_block(leader_seed, slot, parent, tx, &two_transactions()[1]);
        db.put_block_proof(&record).unwrap();
        db.put_block_shred_leaves(slot, &encode_block_shred_leaves_payload(&shreds))
            .unwrap();
        record
    }

    #[test]
    fn the_newest_proof_is_the_newest_one_that_can_be_checked() {
        let dir = tempdir().unwrap();
        let db = StateDb::open(dir.path(), 32).unwrap();
        let newest = || prove_newest_block(&db, "block", None).map(|proof| proof["slot"].clone());
        assert_eq!(newest().unwrap_err().slot, None);

        let seed = [0x77u8; 32];
        let [one, two] = two_transactions();
        let first = parent_block(&seed, 1_000);
        db.put_block_proof(&first).unwrap();
        assert!(newest().is_err(), "a record without shreds is no proof");
        let good = put_real_block(&db, &seed, 1_001, &first, &one);
        assert_eq!(newest().unwrap(), 1_001);

        // The record of the next block comes before its shreds.
        let (next, shreds) = real_block(&seed, 1_002, &good, &one, &two);
        let shreds = encode_block_shred_leaves_payload(&shreds);
        db.put_block_proof(&next).unwrap();
        assert_eq!(newest().unwrap(), 1_001);
        let why = prove_block(&db, 1_002, "block", None, None).unwrap_err();
        assert_eq!(why.message(), "The proof of slot 1002 is not stored yet");
        assert_eq!(why.data(), json!({ "slot": 1_002, "retryAfterMs": 1_000 }));
        db.put_block_shred_leaves(1_002, &shreds).unwrap();
        assert_eq!(newest().unwrap(), 1_002);

        // Shreds before the record, shreds that are cut off, those of another block, and a block whose parent is
        // not known: its id cannot be made of its shreds then.
        db.put_block_shred_leaves(1_003, &shreds).unwrap();
        let wrong = put_real_block(&db, &seed, 1_004, &next, &one);
        db.put_block_shred_leaves(1_004, &shreds[..shreds.len() - 1]).unwrap();
        put_real_block(&db, &seed, 1_005, &wrong, &one);
        db.put_block_shred_leaves(1_005, &shreds).unwrap();
        put_real_block(&db, &seed, 1_007, &parent_block(&seed, 1_006), &one);
        // Sealed by somebody else than the leader, and a blockhash that is not the one in the shreds.
        for (slot, is_stolen) in [(1_008, true), (1_009, false)] {
            let (mut record, shreds) = real_block(&seed, slot, &next, &one, &two);
            if is_stolen {
                record.leader = ed25519_public_key(&[0x78; 32]);
            } else {
                record.last_blockhash[31] ^= 1;
            }
            db.put_block_proof(&record).unwrap();
            db.put_block_shred_leaves(slot, &encode_block_shred_leaves_payload(&shreds)).unwrap();
        }
        assert_eq!(newest().unwrap(), 1_002);
        for slot in 1_003..=1_009 {
            assert!(prove_block(&db, slot, "block", None, None).is_err(), "slot {slot}");
        }

        // A block of the future is waited for as long as it takes, one of the past is not.
        let retry = |slot| prove_block(&db, slot, "block", None, None).unwrap_err().retry_ms;
        assert_eq!(retry(1_019), Some(5_000));
        assert_eq!(retry(1_009 - PROOF_CAN_COME + 1), Some(1_000));
        assert_eq!(retry(1_009 - PROOF_CAN_COME), None);
        assert_eq!(retry(u64::MAX), Some(u64::MAX));
    }

    /// The state's record of a transaction, as far as a proof asks for it.
    fn stored(signature: [u8; 64], slot: u64) -> StoredTx {
        StoredTx {
            signature,
            slot,
            tx_index: 1,
            block_time: 1_770_000_000,
            fee: 5_000,
            err: None,
            exec_verified: true,
            signers: vec![],
            writable: vec![],
            programs: vec![],
            raw: vec![],
        }
    }

    /// Follows the shreds of a proof as a verifier does and gives the entries that they carry.
    fn entries_of(proof: &Value, record: &StoredBlockProof) -> Vec<u8> {
        let shreds: Vec<Vec<u8>> = proof["entryShreds"]
            .as_array()
            .unwrap()
            .iter()
            .map(|shred| BASE64.decode(shred.as_str().unwrap()).unwrap())
            .collect();
        let metas: Vec<_> = shreds.iter().map(|s| parse_solana_data_shred_meta(s).unwrap()).collect();
        // The first one ends the batch before, and only the last one can end this one.
        assert_eq!(metas[0].flags & 0xc0, 0x40);
        assert!(metas[1..metas.len() - 1].iter().all(|meta| meta.flags & 0xc0 == 0));
        assert!(metas.windows(2).all(|two| two[1].shred_index == two[0].shred_index + 1));
        let mut sets: Vec<u64> = Vec::new();
        for (shred, meta) in shreds.iter().zip(&metas) {
            let set = meta.shred_index as usize / SET_SIZE;
            let leaf = shred_leaf_hash(&shred[SHRED_SEAL_LEN..meta.proof_off]);
            assert_eq!(verify_block_id_branch(&leaf, &way_to_root(shred)), record.fec_sets[set].fec_root);
            assert_eq!(shred[..SHRED_SEAL_LEN], record.fec_sets[set].fec_seal);
            sets.push(set as u64);
        }
        sets.dedup();
        let named: Vec<u64> = proof["entrySets"]
            .as_array()
            .unwrap()
            .iter()
            .map(|set| set["fecIndex"].as_u64().unwrap())
            .collect();
        assert_eq!(named, sets);
        let pieces = shreds[1..].iter().zip(&metas[1..]);
        pieces.flat_map(|(shred, meta)| shred[SHRED_DATA_HEADER_LEN..meta.data_end].to_vec()).collect()
    }

    #[test]
    fn a_transaction_is_shown_from_the_start_of_its_entry_batch_on() {
        let dir = tempdir().unwrap();
        let db = StateDb::open(dir.path(), 32).unwrap();
        let slot = 400_000_001u64;
        let parent = parent_block(&[0x77; 32], slot - 1);
        db.put_block_proof(&parent).unwrap();

        for version in [None, Some(0), Some(1)] {
            // `single` carries the id of a payment that is not in the block. That proves nothing.
            let elsewhere = signed_transaction(&[0x21; 32], version, &[0x0c; 32], b"never landed");
            let single = signed_transaction(&[0x22; 32], version, &[0x0c; 32], &id_of(&elsewhere));
            let split = signed_transaction(&[0x23; 32], version, &[0x0c; 32], &[0x55; 700]);
            let (record, shreds) = real_block(&[0x77; 32], slot, &parent, &single, &split);
            let encoded = encode_block_shred_leaves_payload(&shreds);
            assert_eq!(parse_block_shred_leaves_payload(&encoded).unwrap(), shreds);
            let prove = |id: Option<[u8; 64]>, shreds: &[u8]| {
                let tx = id.map(|id| stored(id, slot));
                let kind = if tx.is_some() { "tx" } else { "block" };
                build_tier1_block_proof_json(&db, &record, shreds, kind, None, tx.as_ref())
            };

            // The block: the tick stands alone in the last set, and the last shred of that set ends the block.
            let block = prove(None, &encoded).unwrap();
            assert_eq!((&block["proofVersion"], &block["fecIndex"]), (&json!(3), &json!(5)));
            assert_eq!(block["shredLeaf"]["blockhashOffset"], 104);
            assert_eq!(block["shredLeaf"]["fecRoot"], encode_pubkey(&record.fec_sets[5].fec_root));
            let tick = decode_hex(block["shredLeaf"]["shredBytesHex"].as_str().unwrap()).unwrap();
            assert_eq!(tick[104..136], record.last_blockhash);
            let last = BASE64.decode(block["lastShred"].as_str().unwrap()).unwrap();
            for (shred, place, ends) in [(&tick, 0, 0), (&last, 31, 0xc0)] {
                let meta = parse_solana_data_shred_meta(shred).unwrap();
                assert_eq!((meta.shred_index, meta.flags & 0xc0), (160 + place, ends));
                let leaf = shred_leaf_hash(&shred[SHRED_SEAL_LEN..meta.proof_off]);
                let root = verify_block_id_branch(&leaf, &way_to_root(shred));
                assert_eq!(root, record.fec_sets[5].fec_root);
            }
            assert!(block.get("bankHash").is_none(), "what nobody has signed stands in `unverified`");
            assert!(block["unverified"].get("bankHash").is_some());

            // The transactions: the entries before them are in the proof, and it stops behind their last byte.
            for (raw, sets) in [(&single, 1..=1), (&split, 2..=3)] {
                let proof = prove(Some(id_of(raw)), &encoded).unwrap();
                assert_eq!(proof["txSignature"], encode_signature(&id_of(raw)));
                assert_eq!(proof["transaction"], BASE64.encode(raw));
                assert_eq!(proof["entrySets"].as_array().unwrap().len(), sets.count() + 1);
                let entries = entries_of(&proof, &record);
                assert_eq!(&entries[find_in_entries(&entries, &id_of(raw)).unwrap()], &raw[..]);
                assert_eq!(entries[..8], 2u64.to_le_bytes(), "two entries, from the first on");
                let shown = proof["entryShreds"].as_array().unwrap().len();
                let meta_of = |n: usize| {
                    let shred = BASE64.decode(proof["entryShreds"][n].as_str().unwrap()).unwrap();
                    parse_solana_data_shred_meta(&shred).unwrap()
                };
                let last = meta_of(shown - 1);
                let without_last = &entries[..entries.len() - (last.data_end - SHRED_DATA_HEADER_LEN)];
                assert!(find_in_entries(without_last, &id_of(raw)).is_none());
                assert!(proof.get("txIndex").is_none());
                assert_eq!(proof["unverified"]["txIndex"], 1);
            }
            assert!(prove(Some(id_of(&elsewhere)), &encoded).is_none());

            // Whatever does not lead to the root that the leader has sealed is not shown, and the block still is.
            let changed = |change: &dyn Fn(&mut BlockShredLeavesRecord)| {
                let mut shreds = shreds.clone();
                change(&mut shreds);
                encode_block_shred_leaves_payload(&shreds)
            };
            let of_set = |set: u32| move |leaf: &StoredDataShredLeaf| leaf.fec_set_index == set;
            for (what, broken) in [
                ("a shred is missing", changed(&|s| {
                    s.data_shreds.remove(s.data_shreds.iter().position(of_set(2)).unwrap() + 3);
                })),
                ("the set is missing", changed(&|s| s.data_shreds.retain(|leaf| !of_set(3)(leaf)))),
                ("a byte is another one", changed(&|s| {
                    s.data_shreds.iter_mut().rfind(|leaf| of_set(3)(leaf)).unwrap().shred_bytes[30] ^= 1;
                })),
            ] {
                assert!(prove(Some(id_of(&split)), &broken).is_none(), "{what}");
                assert!(prove(Some(id_of(&single)), &broken).is_some(), "{what}");
                assert!(prove(None, &broken).is_some(), "{what}");
            }

            // 32 bytes of a transaction are not the last blockhash, wherever they stand.
            let memo = signed_transaction(&[0x24; 32], version, &[0x0c; 32], &[0x66; 64]);
            let (mut record, mut shreds) = real_block(&[0x77; 32], slot, &parent, &memo, &split);
            let holds = |leaf: &&StoredDataShredLeaf| leaf.shred_bytes.windows(32).any(|w| w == [0x66; 32]);
            let shred = shreds.data_shreds.iter().find(holds).unwrap().clone();
            let at = shred.shred_bytes.windows(32).position(|w| w == [0x66; 32]).unwrap();
            record.last_blockhash = [0x66; 32];
            shreds.tick_fec_set_index = 1;
            shreds.tick_shred_index_in_set = shred.shred_index_in_set;
            shreds.blockhash_offset = at as u32;
            shreds.tick_shred_bytes = shred.shred_bytes;
            shreds.tick_branch = shred.branch;
            let forged = encode_block_shred_leaves_payload(&shreds);
            assert!(build_tier1_block_proof_json(&db, &record, &forged, "block", None, None).is_none());
        }
    }

    /// Slot 487,846,104 of mainnet, read from our own node: the sets come together again with exactly the root that
    /// their leader has sealed, also with the shreds that the node does not send.
    #[test]
    fn the_sets_of_a_real_block_come_together_again() {
        let file = concat!(env!("CARGO_MANIFEST_DIR"), "/../packages/verify/fixtures/mainnet-batch.json");
        let kept: Value = serde_json::from_str(&std::fs::read_to_string(file).unwrap()).unwrap();
        let proof = &kept["proof"];
        let bytes = |text: &Value| BASE64.decode(text.as_str().unwrap()).unwrap();
        let key = |text: &Value| crate::types::decode_pubkey(text.as_str().unwrap()).unwrap();
        let leader = key(&proof["leader"]);
        let sealed = |shred: &[u8]| {
            let meta = parse_solana_data_shred_meta(shred).unwrap();
            let leaf = shred_leaf_hash(&shred[SHRED_SEAL_LEN..meta.proof_off]);
            FecSetProof {
                fec_root: verify_block_id_branch(&leaf, &way_to_root(shred)),
                fec_seal: shred[..SHRED_SEAL_LEN].try_into().unwrap(),
            }
        };
        // Puts a set together out of the shreds that carry something.
        let again = |shreds: &[Vec<u8>], ends_block: bool| {
            let ways: Vec<_> = shreds.iter().map(|shred| way_to_root(shred)).collect();
            let mut known: KnownSet = [None; SET_SIZE];
            for (shred, way) in shreds.iter().zip(&ways) {
                let shred = KnownShred::read(shred, way, 487_846_104).unwrap();
                if !shred.data().is_empty() {
                    known[shred.meta.shred_index_in_set as usize] = Some(shred);
                }
            }
            let found = find_transaction(&[known], &id_of(&bytes(&kept["transactions"][27])));
            (whole_set(&known, &sealed(&shreds[0]), &leader, ends_block), found)
        };

        let shreds: Vec<Vec<u8>> = proof["entryShreds"].as_array().unwrap()[1..].iter().map(bytes).collect();
        let (whole, found) = again(&shreds, false);
        assert_eq!(whole.unwrap(), shreds);
        assert_eq!(found.unwrap(), (bytes(&proof["transaction"]), 0, 30));
        assert!(again(&shreds, true).0.is_none(), "this set does not end the block");

        let tick = decode_hex(proof["shredLeaf"]["shredBytesHex"].as_str().unwrap()).unwrap();
        assert_eq!(sealed(&tick).fec_root, key(&proof["fecRoot"]));
        let last_set = again(&[tick.clone()], true).0.unwrap();
        assert_eq!((&last_set[0], &last_set[31]), (&tick, &bytes(&proof["lastShred"])));
        assert!(again(&[tick], false).0.is_none(), "this one does");
    }

    #[test]
    fn account_v2_cross_language_vector_is_deterministic() {
        let pubkey = [0x01u8; 32];
        let owner = [0x02u8; 32];
        let acct = StoredAccount {
            slot: 350_000_100,
            lamports: 9_470_000_000,
            owner,
            executable: false,
            rent_epoch: 7,
            sure: true,
            stale: false,
            data: b"blood-v2-vector".to_vec(),
        };
        let (acct_hash, data_sha) =
            compute_account_commitment_v2(&pubkey, 350_000_120, Some(&acct), false, false);
        let receipt_bytes = encode_account_receipt_v2(
            &pubkey,
            350_000_120,
            &acct_hash,
            true,
            false,
            350_000_120,
            &[0x03u8; 32],
            &[0x04u8; 32],
            Some(&[0x05u8; 64]),
            1_760_000_000_000,
        );
        let payload_hash = sha256(&receipt_bytes);
        assert_eq!(receipt_bytes.len(), 241);
        assert_eq!(data_sha.unwrap(), sha256(b"blood-v2-vector"));
        assert_eq!(
            encode_hex(&acct_hash),
            "8aee48429f9a9b76ff1e820b3dbe56d75e8c7ec55c79b192c42e7fd0f0f9b92c"
        );
        assert_eq!(
            encode_hex(&payload_hash),
            "61e805d7cad0e707af112381ef70a3a6fb0c76326ba8d99c0e3fc170bdb19182"
        );
    }
}
