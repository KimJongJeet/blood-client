use crate::db::StateDb;
use crate::types::{
    decode_base58_32, StoredAccount, ALT_PROGRAM_ID, COMPUTE_BUDGET_PROGRAM_ID, INCINERATOR_ID,
    MEMO_V1_PROGRAM_ID, MEMO_V2_PROGRAM_ID, SPL_TOKEN_PROGRAM_ID, SYSTEM_PROGRAM_ID,
    TOKEN_2022_PROGRAM_ID, VOTE_PROGRAM_ID, WRAPPED_SOL_MINT,
};
use std::collections::{HashMap, HashSet};

const SIGNATURE_FEE: u64 = 5_000;
pub const MAX_LEGACY_TX_BYTES: usize = 1_232;
pub const MAX_V1_TX_BYTES: usize = 4_096;
pub const TX_V1_PREFIX: u8 = 0x81;
const MAX_ACCOUNT_LOCKS: usize = 64;
pub const MAX_COMPUTE_UNITS: u64 = 1_400_000;
const MIN_HEAP_FRAME: u64 = 32 * 1024;
const MAX_HEAP_FRAME: u64 = 256 * 1024;
const MAX_LOADED_ACCOUNTS_DATA_SIZE: u64 = 64 * 1024 * 1024;
const ALT_HEADER_LEN: usize = 56;

const NATIVE_LOADER: [u8; 32] = decode_base58_32("NativeLoader1111111111111111111111111111111");
const BPF_LOADER_1: [u8; 32] = decode_base58_32("BPFLoader1111111111111111111111111111111111");
const BPF_LOADER_2: [u8; 32] = decode_base58_32("BPFLoader2111111111111111111111111111111111");
pub const BPF_LOADER_UPGRADEABLE: [u8; 32] =
    decode_base58_32("BPFLoaderUpgradeab1e11111111111111111111111");
const LOADER_V4: [u8; 32] = decode_base58_32("LoaderV411111111111111111111111111111111111");
const SECP256K1_PROGRAM: [u8; 32] =
    decode_base58_32("KeccakSecp256k11111111111111111111111111111");
const ED25519_PROGRAM: [u8; 32] =
    decode_base58_32("Ed25519SigVerify111111111111111111111111111");
const SECP256R1_PROGRAM: [u8; 32] =
    decode_base58_32("Secp256r1SigVerify1111111111111111111111111");

/// Builtin programs and sysvars that Solana runtime always demotes to read-only.
const RESERVED_KEYS: [[u8; 32]; 31] = [
    SYSTEM_PROGRAM_ID,
    COMPUTE_BUDGET_PROGRAM_ID,
    BPF_LOADER_UPGRADEABLE,
    BPF_LOADER_2,
    BPF_LOADER_1,
    LOADER_V4,
    NATIVE_LOADER,
    ALT_PROGRAM_ID,
    VOTE_PROGRAM_ID,
    SECP256K1_PROGRAM,
    ED25519_PROGRAM,
    SECP256R1_PROGRAM,
    decode_base58_32("Sysvar1111111111111111111111111111111111111"),
    decode_base58_32("SysvarC1ock11111111111111111111111111111111"),
    decode_base58_32("SysvarRent111111111111111111111111111111111"),
    decode_base58_32("SysvarEpochSchedu1e111111111111111111111111"),
    decode_base58_32("SysvarEpochRewards1111111111111111111111111"),
    decode_base58_32("SysvarRecentB1ockHashes11111111111111111111"),
    decode_base58_32("SysvarS1otHashes111111111111111111111111111"),
    decode_base58_32("SysvarStakeHistory1111111111111111111111111"),
    decode_base58_32("SysvarLastRestartS1ot1111111111111111111111"),
    decode_base58_32("Sysvar1nstructions1111111111111111111111111"),
    decode_base58_32("SysvarFees111111111111111111111111111111111"),
    decode_base58_32("SysvarRewards111111111111111111111111111111"),
    decode_base58_32("SysvarS1otHistory11111111111111111111111111"),
    decode_base58_32("Config1111111111111111111111111111111111111"),
    decode_base58_32("Feature111111111111111111111111111111111111"),
    decode_base58_32("Stake11111111111111111111111111111111111111"),
    decode_base58_32("StakeConfig11111111111111111111111111111111"),
    decode_base58_32("ZkE1Gama1Proof11111111111111111111111111111"),
    decode_base58_32("ZkTokenProof1111111111111111111111111111111"),
];

#[inline]
fn is_reserved_key(key: &[u8; 32]) -> bool {
    RESERVED_KEYS.iter().any(|k| k == key)
}

#[inline]
fn is_native_program(key: &[u8; 32]) -> bool {
    *key == SYSTEM_PROGRAM_ID
        || *key == COMPUTE_BUDGET_PROGRAM_ID
        || *key == VOTE_PROGRAM_ID
        || *key == BPF_LOADER_UPGRADEABLE
        || *key == BPF_LOADER_2
        || *key == BPF_LOADER_1
        || *key == LOADER_V4
        || *key == SECP256K1_PROGRAM
        || *key == ED25519_PROGRAM
}

pub const SYSVAR_RENT_ID: [u8; 32] = decode_base58_32("SysvarRent111111111111111111111111111111111");

/// What an account must hold so that it may stay, as the Rent sysvar says it. The chain lowers it in steps, so it is
/// read there every time and never written down here.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Rent {
    lamports_per_byte: u64,
    /// How many times that has to be paid. It has been 1 since the price stands for the whole time.
    times: f64,
}

impl Rent {
    /// Every account counts for this many bytes more than its data has.
    const ACCOUNT_BYTES: u64 = 128;

    pub fn read(sysvar: &[u8]) -> Option<Self> {
        let rent = Self {
            lamports_per_byte: u64::from_le_bytes(sysvar.get(..8)?.try_into().ok()?),
            times: f64::from_le_bytes(sysvar.get(8..16)?.try_into().ok()?),
        };
        (rent.lamports_per_byte > 0 && rent.times.is_finite() && rent.times > 0.0).then_some(rent)
    }

    pub fn minimum(&self, data_len: usize) -> u64 {
        let once = (data_len as u64).saturating_add(Self::ACCOUNT_BYTES).saturating_mul(self.lamports_per_byte);
        if self.times == 1.0 { once } else { (once as f64 * self.times) as u64 }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CompiledInstruction {
    pub program_id_index: u8,
    pub accounts: Vec<u8>,
    pub data: Vec<u8>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AddressTableLookup {
    pub account_key: [u8; 32],
    pub writable_indexes: Vec<u8>,
    pub readonly_indexes: Vec<u8>,
}

#[derive(Debug, Clone)]
pub struct ParsedTx {
    pub versioned: bool,
    /// Transaction message version (`None` = legacy, `Some(0)` = v0, `Some(1)` = SIMD-0385 v1).
    pub tx_version: Option<u8>,
    pub signatures: Vec<[u8; 64]>,
    pub num_required_signatures: usize,
    pub static_key_count: usize,
    pub all_keys: Vec<[u8; 32]>,
    pub effective_writable: Vec<bool>,
    pub signers: Vec<[u8; 32]>,
    pub writable: Vec<[u8; 32]>,
    pub programs: Vec<[u8; 32]>,
    pub recent_blockhash: [u8; 32],
    pub instructions: Vec<CompiledInstruction>,
    pub lookups: Vec<AddressTableLookup>,
    pub alt_resolved: bool,
    pub fee: u64,
    /// Direct priority fee lamports (SIMD-0385 v1 `config_mask` bits 0+1, or derived from ComputeBudget).
    pub priority_fee_lamports: u64,
    /// Optional SIMD-0385 v1 compute unit limit (`config_mask` bit 2).
    pub compute_unit_limit: Option<u32>,
    /// Optional SIMD-0385 v1 loaded accounts data size limit (`config_mask` bit 3).
    pub loaded_accounts_data_size_limit: Option<u32>,
    /// Optional SIMD-0385 v1 heap frame size (`config_mask` bit 4).
    pub heap_size: Option<u32>,
}

impl ParsedTx {
    /// Whether this is the vote of a validator and nothing else. What the vote program does besides, a withdrawal
    /// for one, is a transaction like any other.
    pub fn is_vote_only(&self) -> bool {
        let mut votes = 0;
        for instruction in &self.instructions {
            match self.all_keys.get(usize::from(instruction.program_id_index)) {
                Some(program) if *program == VOTE_PROGRAM_ID && is_vote(&instruction.data) => votes += 1,
                Some(program) if *program == COMPUTE_BUDGET_PROGRAM_ID => {}
                _ => return false,
            }
        }
        votes > 0
    }
}

/// Vote, UpdateVoteState, CompactUpdateVoteState and TowerSync, and what each is called on another fork.
fn is_vote(instruction: &[u8]) -> bool {
    let number = instruction.first_chunk().map(|number| u32::from_le_bytes(*number));
    matches!(number, Some(2 | 6 | 8 | 9 | 12..=15))
}

#[derive(Debug, Clone)]
pub struct FastPathResult {
    pub updates: Vec<([u8; 32], StoredAccount)>,
    pub needs_stale_mark: bool,
}

struct Cursor<'a> {
    buf: &'a [u8],
    pos: usize,
}

impl<'a> Cursor<'a> {
    fn new(buf: &'a [u8]) -> Self {
        Self { buf, pos: 0 }
    }

    fn read_u8(&mut self) -> Option<u8> {
        let b = *self.buf.get(self.pos)?;
        self.pos += 1;
        Some(b)
    }

    fn read_bytes(&mut self, len: usize) -> Option<&'a [u8]> {
        let end = self.pos.checked_add(len)?;
        if end > self.buf.len() {
            return None;
        }
        let slice = &self.buf[self.pos..end];
        self.pos = end;
        Some(slice)
    }

    fn read_key32(&mut self) -> Option<[u8; 32]> {
        let s = self.read_bytes(32)?;
        let mut out = [0u8; 32];
        out.copy_from_slice(s);
        Some(out)
    }

    fn read_sig64(&mut self) -> Option<[u8; 64]> {
        let s = self.read_bytes(64)?;
        let mut out = [0u8; 64];
        out.copy_from_slice(s);
        Some(out)
    }

    fn read_u32_le(&mut self) -> Option<u32> {
        let s = self.read_bytes(4)?;
        Some(u32::from_le_bytes([s[0], s[1], s[2], s[3]]))
    }

    fn read_u64_le(&mut self) -> Option<u64> {
        let s = self.read_bytes(8)?;
        Some(u64::from_le_bytes([
            s[0], s[1], s[2], s[3], s[4], s[5], s[6], s[7],
        ]))
    }

    /// Reads canonical Solana `compact-u16` length encoding (1 to 3 bytes).
    fn read_compact_u16(&mut self) -> Option<usize> {
        let first = self.read_u8()? as usize;
        if first < 0x80 {
            return Some(first);
        }
        let second = self.read_u8()? as usize;
        if second == 0 {
            return None;
        }
        if second < 0x80 {
            return Some((first & 0x7f) | (second << 7));
        }
        let third = self.read_u8()? as usize;
        if third == 0 || third > 0x03 {
            return None;
        }
        Some((first & 0x7f) | ((second & 0x7f) << 7) | (third << 14))
    }
}

/// Decodes a raw SIMD-0385 Solana Transaction v1 (`0x81` prefix, `<= 4,096` bytes).
///
/// Exact mainnet wire layout (matching `svm/transaction.blood`):
/// ```text
/// [0]       0x81 (version 1 prefix)
/// [1]       num_required_signatures: u8 (>= 1)
/// [2]       num_readonly_signed: u8 (< num_required_signatures)
/// [3]       num_readonly_unsigned: u8
/// [4..8]    config_mask: u32 LE (<= 0x1f; bits 0 and 1 must match)
/// [8..40]   recent_blockhash: [u8; 32]
/// [40]      instruction_count: u8
/// [41]      static_key_count: u8 (<= 64, >= num_req_sigs + num_ro_unsigned)
/// [..]      static_keys: [[u8; 32]; static_key_count]
/// [..]      config values (in bit order):
///             bits 0+1: priority_fee_lamports: u64 LE
///             bit  2:   compute_unit_limit: u32 LE
///             bit  3:   loaded_accounts_data_size_limit: u32 LE
///             bit  4:   heap_size: u32 LE
/// [..]      instruction_headers: [(program_id_index: u8, acct_len: u8, data_len: u16 LE); ix_count]
/// [..]      contiguous instruction payloads: [(accounts[acct_len], data[data_len]); ix_count]
/// [..]      trailing signatures: [[u8; 64]; num_required_signatures] (zero trailing bytes)
/// ```
pub fn parse_v1_transaction(raw: &[u8]) -> Option<ParsedTx> {
    if raw.first() != Some(&TX_V1_PREFIX) || raw.len() > MAX_V1_TX_BYTES {
        return None;
    }

    let mut cur = Cursor::new(raw);
    let _prefix = cur.read_u8()?;
    let num_req_sigs = cur.read_u8()? as usize;
    let num_readonly_signed = cur.read_u8()? as usize;
    let num_readonly_unsigned = cur.read_u8()? as usize;

    let config_mask = cur.read_u32_le()?;
    if config_mask > 0x1f || (config_mask & 1) != ((config_mask >> 1) & 1) {
        return None;
    }

    let recent_blockhash = cur.read_key32()?;
    let ix_count = cur.read_u8()? as usize;
    let static_count = cur.read_u8()? as usize;

    if num_req_sigs == 0
        || static_count > MAX_ACCOUNT_LOCKS
        || num_readonly_signed >= num_req_sigs
        || num_req_sigs.checked_add(num_readonly_unsigned)? > static_count
    {
        return None;
    }

    let mut all_keys = Vec::with_capacity(static_count);
    for _ in 0..static_count {
        all_keys.push(cur.read_key32()?);
    }

    let priority_fee_lamports = if (config_mask & 1) != 0 {
        cur.read_u64_le()?
    } else {
        0
    };
    let compute_unit_limit = if ((config_mask >> 2) & 1) != 0 {
        Some(cur.read_u32_le()?)
    } else {
        None
    };
    let loaded_accounts_data_size_limit = if ((config_mask >> 3) & 1) != 0 {
        Some(cur.read_u32_le()?)
    } else {
        None
    };
    let heap_size = if ((config_mask >> 4) & 1) != 0 {
        Some(cur.read_u32_le()?)
    } else {
        None
    };

    let ix_headers = cur.read_bytes(ix_count.checked_mul(4)?)?;
    let mut instructions = Vec::with_capacity(ix_count);
    for i in 0..ix_count {
        let off = i * 4;
        let program_id_index = ix_headers[off];
        let acct_len = ix_headers[off + 1] as usize;
        let data_len = u16::from_le_bytes([ix_headers[off + 2], ix_headers[off + 3]]) as usize;
        let accounts = cur.read_bytes(acct_len)?.to_vec();
        let data = cur.read_bytes(data_len)?.to_vec();
        instructions.push(CompiledInstruction {
            program_id_index,
            accounts,
            data,
        });
    }

    let mut signatures = Vec::with_capacity(num_req_sigs);
    for _ in 0..num_req_sigs {
        signatures.push(cur.read_sig64()?);
    }

    // Strict zero-trailing-bytes check.
    if cur.pos != raw.len() {
        return None;
    }

    let mut raw_writable = Vec::with_capacity(static_count);
    for i in 0..static_count {
        let w = if i < num_req_sigs {
            i < (num_req_sigs - num_readonly_signed)
        } else {
            i < (static_count - num_readonly_unsigned)
        };
        raw_writable.push(w);
    }

    let mut programs = Vec::new();
    let mut invoked_indices: HashSet<usize> = HashSet::new();
    for ix in &instructions {
        let pidx = ix.program_id_index as usize;
        if pidx < static_count {
            invoked_indices.insert(pidx);
            let prog = all_keys[pidx];
            if !programs.contains(&prog) {
                programs.push(prog);
            }
        }
    }

    let has_upgradeable_loader = all_keys.iter().any(|k| *k == BPF_LOADER_UPGRADEABLE);
    let mut effective_writable = Vec::with_capacity(static_count);
    for (i, key) in all_keys.iter().enumerate() {
        let mut w = raw_writable[i] && !is_reserved_key(key);
        if w && !has_upgradeable_loader && invoked_indices.contains(&i) {
            w = false;
        }
        effective_writable.push(w);
    }

    let signers = all_keys[0..num_req_sigs].to_vec();
    let mut writable = Vec::new();
    for (i, &w) in effective_writable.iter().enumerate() {
        if w && !writable.contains(&all_keys[i]) {
            writable.push(all_keys[i]);
        }
    }

    let mut total_sigs = num_req_sigs as u64;
    for ix in &instructions {
        let pidx = ix.program_id_index as usize;
        if pidx < static_count {
            let prog = &all_keys[pidx];
            if (*prog == ED25519_PROGRAM || *prog == SECP256K1_PROGRAM || *prog == SECP256R1_PROGRAM)
                && !ix.data.is_empty()
            {
                total_sigs = total_sigs.saturating_add(ix.data[0] as u64);
            }
        }
    }
    let fee = total_sigs
        .saturating_mul(SIGNATURE_FEE)
        .saturating_add(priority_fee_lamports);

    Some(ParsedTx {
        versioned: true,
        tx_version: Some(1),
        signatures,
        num_required_signatures: num_req_sigs,
        static_key_count: static_count,
        all_keys,
        effective_writable,
        signers,
        writable,
        programs,
        recent_blockhash,
        instructions,
        lookups: Vec::new(),
        alt_resolved: true,
        fee,
        priority_fee_lamports,
        compute_unit_limit,
        loaded_accounts_data_size_limit,
        heap_size,
    })
}

/// Decodes a raw Solana wire transaction (Legacy, Versioned v0, or SIMD-0385 Versioned v1)
/// and resolves any Address Lookup Tables from `db`. Never panics on malformed input.
pub fn parse_transaction(raw: &[u8], db: &StateDb) -> Option<ParsedTx> {
    parse_transaction_with_lookup(raw, |key| db.get_alt_stored_account_cached(key))
}

/// Decodes a raw Solana wire transaction using a custom account lookup closure for ALT resolution.
pub fn parse_transaction_with_lookup<F>(raw: &[u8], lookup: F) -> Option<ParsedTx>
where
    F: Fn(&[u8; 32]) -> Option<StoredAccount>,
{
    if raw.first() == Some(&TX_V1_PREFIX) {
        return parse_v1_transaction(raw);
    }

    let mut cur = Cursor::new(raw);

    let sig_count = cur.read_compact_u16()?;
    if sig_count == 0 || sig_count > 127 {
        return None;
    }
    let mut signatures = Vec::with_capacity(sig_count);
    for _ in 0..sig_count {
        signatures.push(cur.read_sig64()?);
    }

    let first_msg_byte = cur.read_u8()?;
    let (versioned, num_req_sigs) = if (first_msg_byte & 0x80) != 0 {
        let version = first_msg_byte & 0x7f;
        if version != 0 {
            // Unsupported transaction version (e.g. non-v0).
            return None;
        }
        (true, cur.read_u8()? as usize)
    } else {
        (false, first_msg_byte as usize)
    };

    let num_readonly_signed = cur.read_u8()? as usize;
    let num_readonly_unsigned = cur.read_u8()? as usize;

    if num_req_sigs == 0 || num_req_sigs != sig_count || num_readonly_signed >= num_req_sigs {
        return None;
    }

    let static_count = cur.read_compact_u16()?;
    if num_req_sigs.checked_add(num_readonly_unsigned)? > static_count {
        return None;
    }

    let mut all_keys = Vec::with_capacity(static_count);
    for _ in 0..static_count {
        all_keys.push(cur.read_key32()?);
    }

    let recent_blockhash = cur.read_key32()?;

    let ix_count = cur.read_compact_u16()?;
    let mut instructions = Vec::with_capacity(ix_count);
    for _ in 0..ix_count {
        let program_id_index = cur.read_u8()?;
        let acct_len = cur.read_compact_u16()?;
        let accounts = cur.read_bytes(acct_len)?.to_vec();
        let data_len = cur.read_compact_u16()?;
        let data = cur.read_bytes(data_len)?.to_vec();
        instructions.push(CompiledInstruction {
            program_id_index,
            accounts,
            data,
        });
    }

    let mut lookups = Vec::new();
    let mut alt_resolved = true;
    let mut alt_writable: Vec<[u8; 32]> = Vec::new();
    let mut alt_readonly: Vec<[u8; 32]> = Vec::new();

    if versioned {
        let lookup_count = cur.read_compact_u16()?;
        lookups.reserve(lookup_count);
        for _ in 0..lookup_count {
            let account_key = cur.read_key32()?;
            let w_len = cur.read_compact_u16()?;
            let writable_indexes = cur.read_bytes(w_len)?.to_vec();
            let r_len = cur.read_compact_u16()?;
            let readonly_indexes = cur.read_bytes(r_len)?.to_vec();
            lookups.push(AddressTableLookup {
                account_key,
                writable_indexes,
                readonly_indexes,
            });
        }

        // Resolve ALTs in canonical Solana v0 order: all ALT writable keys first, then all ALT readonly keys.
        for lk in &lookups {
            match lookup(&lk.account_key) {
                Some(acct)
                    if acct.owner == ALT_PROGRAM_ID
                        && acct.data.len() >= ALT_HEADER_LEN
                        && (acct.data.len() - ALT_HEADER_LEN) % 32 == 0 =>
                {
                    let num_entries = (acct.data.len() - ALT_HEADER_LEN) / 32;
                    let mut table_ok = true;
                    for &idx in &lk.writable_indexes {
                        if (idx as usize) >= num_entries {
                            table_ok = false;
                            break;
                        }
                        let off = ALT_HEADER_LEN + (idx as usize) * 32;
                        let mut k = [0u8; 32];
                        k.copy_from_slice(&acct.data[off..off + 32]);
                        alt_writable.push(k);
                    }
                    if table_ok {
                        for &idx in &lk.readonly_indexes {
                            if (idx as usize) >= num_entries {
                                table_ok = false;
                                break;
                            }
                            let off = ALT_HEADER_LEN + (idx as usize) * 32;
                            let mut k = [0u8; 32];
                            k.copy_from_slice(&acct.data[off..off + 32]);
                            alt_readonly.push(k);
                        }
                    }
                    if !table_ok {
                        alt_resolved = false;
                    }
                }
                _ => {
                    alt_resolved = false;
                }
            }
        }
    }

    // Build initial writability flags matching static header + resolved ALT keys.
    let mut raw_writable = Vec::with_capacity(static_count + alt_writable.len() + alt_readonly.len());
    for i in 0..static_count {
        let w = if i < num_req_sigs {
            i < (num_req_sigs - num_readonly_signed)
        } else {
            i < (static_count - num_readonly_unsigned)
        };
        raw_writable.push(w);
    }

    if alt_resolved {
        for k in alt_writable {
            all_keys.push(k);
            raw_writable.push(true);
        }
        for k in alt_readonly {
            all_keys.push(k);
            raw_writable.push(false);
        }
    } else {
        // Keep any resolved ALT writable keys for dirty tracking even if another table failed?
        // Only static keys are indexed safely when ALT lookup is incomplete; `alt_resolved = false`
        // prevents fast-path balance mutation.
        for k in alt_writable {
            all_keys.push(k);
            raw_writable.push(true);
        }
    }

    // Collect invoked top-level programs (always static keys in Solana).
    let mut programs = Vec::new();
    let mut invoked_indices: HashSet<usize> = HashSet::new();
    for ix in &instructions {
        let pidx = ix.program_id_index as usize;
        if pidx < static_count {
            invoked_indices.insert(pidx);
            let prog = all_keys[pidx];
            if !programs.contains(&prog) {
                programs.push(prog);
            }
        }
    }

    // Apply Solana writability demotion (reserved sysvars/builtins and invoked programs unless upgradeable loader present).
    let has_upgradeable_loader = all_keys.iter().any(|k| *k == BPF_LOADER_UPGRADEABLE);
    let mut effective_writable = Vec::with_capacity(all_keys.len());
    for (i, key) in all_keys.iter().enumerate() {
        let mut w = raw_writable[i] && !is_reserved_key(key);
        if w && !has_upgradeable_loader && invoked_indices.contains(&i) {
            w = false;
        }
        effective_writable.push(w);
    }

    let signers = all_keys[0..num_req_sigs].to_vec();
    let mut writable = Vec::new();
    for (i, &w) in effective_writable.iter().enumerate() {
        if w && !writable.contains(&all_keys[i]) {
            writable.push(all_keys[i]);
        }
    }

    let (fee, priority_fee_lamports) =
        compute_transaction_fee_parts(num_req_sigs as u64, &all_keys, static_count, &instructions);

    Some(ParsedTx {
        versioned,
        tx_version: if versioned { Some(0) } else { None },
        signatures,
        num_required_signatures: num_req_sigs,
        static_key_count: static_count,
        all_keys,
        effective_writable,
        signers,
        writable,
        programs,
        recent_blockhash,
        instructions,
        lookups,
        alt_resolved,
        fee,
        priority_fee_lamports,
        compute_unit_limit: None,
        loaded_accounts_data_size_limit: None,
        heap_size: None,
    })
}

/// Computes exact Solana transaction fee = base signature fee + ComputeBudget priority fee.
fn compute_transaction_fee_parts(
    num_signers: u64,
    all_keys: &[[u8; 32]],
    static_count: usize,
    instructions: &[CompiledInstruction],
) -> (u64, u64) {
    let mut sigs = num_signers;
    let mut cu_limit_override: Option<u64> = None;
    let mut cu_price: u64 = 0;
    let mut default_cu: u64 = 0;

    for ix in instructions {
        let pidx = ix.program_id_index as usize;
        if pidx >= static_count {
            continue;
        }
        let prog = &all_keys[pidx];
        default_cu = default_cu.saturating_add(if is_native_program(prog) {
            3_000
        } else {
            200_000
        });

        if (*prog == ED25519_PROGRAM || *prog == SECP256K1_PROGRAM || *prog == SECP256R1_PROGRAM)
            && !ix.data.is_empty()
        {
            sigs = sigs.saturating_add(ix.data[0] as u64);
        } else if *prog == COMPUTE_BUDGET_PROGRAM_ID && !ix.data.is_empty() {
            // Solana reads the number and does not mind what stands behind it.
            match ix.data[0] {
                // SetComputeUnitLimit
                2 if ix.data.len() >= 5 => {
                    let lim = u32::from_le_bytes(ix.data[1..5].try_into().unwrap()) as u64;
                    cu_limit_override = Some(lim);
                }
                // SetComputeUnitPrice (micro-lamports per CU)
                3 if ix.data.len() >= 9 => {
                    cu_price = u64::from_le_bytes(ix.data[1..9].try_into().unwrap());
                }
                _ => {}
            }
        }
    }

    let base_fee = sigs.saturating_mul(SIGNATURE_FEE);
    let effective_limit = cu_limit_override
        .unwrap_or_else(|| default_cu.min(MAX_COMPUTE_UNITS))
        .min(MAX_COMPUTE_UNITS);
    let priority_fee = priority_fee_lamports(cu_price, effective_limit);
    (base_fee.saturating_add(priority_fee), priority_fee)
}

#[inline]
fn priority_fee_lamports(micro_lamports_per_cu: u64, cu_limit: u64) -> u64 {
    if micro_lamports_per_cu == 0 || cu_limit == 0 {
        return 0;
    }
    let prod = (micro_lamports_per_cu as u128) * (cu_limit as u128);
    let ceil_div = prod.div_ceil(1_000_000);
    ceil_div.min(u64::MAX as u128) as u64
}

/// Checks whether a Token-2022 token account contains TLV extensions other than `ImmutableOwner` (kind 7).
fn t22_account_has_blocked_ext(data: &[u8]) -> bool {
    if data.len() == 165 {
        return false;
    }
    if data.len() < 166 || data[165] != 2 {
        return true;
    }
    let mut at = 166usize;
    while at + 4 <= data.len() {
        let kind = u16::from_le_bytes(data[at..at + 2].try_into().unwrap());
        let len = u16::from_le_bytes(data[at + 2..at + 4].try_into().unwrap()) as usize;
        if kind == 0 {
            break;
        }
        let end = at + 4 + len;
        if end > data.len() {
            return true;
        }
        if kind != 7 {
            return true;
        }
        at = end;
    }
    false
}

/// Checks whether a Token-2022 mint carries transfer-altering extensions
/// (TransferFeeConfig=1, NonTransferable=9, TransferHook=14, Pausable=26).
fn t22_mint_has_blocked_ext(data: &[u8]) -> bool {
    if data.len() <= 165 {
        return false;
    }
    if data[165] != 1 {
        return true;
    }
    let mut at = 166usize;
    while at + 4 <= data.len() {
        let kind = u16::from_le_bytes(data[at..at + 2].try_into().unwrap());
        let len = u16::from_le_bytes(data[at + 2..at + 4].try_into().unwrap()) as usize;
        if kind == 0 {
            break;
        }
        let end = at + 4 + len;
        if end > data.len() {
            return true;
        }
        if matches!(kind, 1 | 9 | 14 | 26) {
            return true;
        }
        at = end;
    }
    false
}

struct StagedAccount {
    key_idx: usize,
    lamports: u64,
    was_lamports: u64,
    owner: [u8; 32],
    was_owner: [u8; 32],
    executable: bool,
    rent_epoch: u64,
    data: Vec<u8>,
    was_len: usize,
    dirty: bool,
}

/// Attempts exact pure-native/SPL fast-path balance delta computation against `StateDb`.
///
/// Only succeeds if EVERY instruction is strictly SystemProgram::Transfer (opcode 2),
/// ComputeBudget, Memo v1/v2, or SPL Token / Token-2022 Transfer (3), TransferChecked (12),
/// SyncNative (17), or CloseAccount (9), AND all touched accounts exist and are `sure && !stale`.
/// Never guesses or mutates state partially; returns `needs_stale_mark = true` on any uncertainty.
pub fn try_compute_fast_path(parsed: &ParsedTx, db: &StateDb, slot: u64) -> FastPathResult {
    try_compute_fast_path_with_lookup(parsed, slot, |key| db.get_account(key).ok().flatten())
}

/// Variant of `try_compute_fast_path` supporting an in-block overlay lookup so chained fast-path
/// transactions within the same block compose cleanly without stale false positives.
pub fn try_compute_fast_path_with_overlay(
    parsed: &ParsedTx,
    db: &StateDb,
    overlay: &HashMap<[u8; 32], StoredAccount>,
    poisoned: &HashSet<[u8; 32]>,
    slot: u64,
) -> FastPathResult {
    try_compute_fast_path_with_lookup(parsed, slot, |key| {
        if poisoned.contains(key) {
            return None;
        }
        if let Some(acct) = overlay.get(key) {
            return Some(acct.clone());
        }
        db.get_account(key).ok().flatten()
    })
}

fn bail_stale() -> FastPathResult {
    FastPathResult {
        updates: Vec::new(),
        needs_stale_mark: true,
    }
}

pub fn try_compute_fast_path_with_lookup<F>(
    parsed: &ParsedTx,
    slot: u64,
    lookup: F,
) -> FastPathResult
where
    F: Fn(&[u8; 32]) -> Option<StoredAccount>,
{
    if !parsed.alt_resolved
        || parsed.instructions.is_empty()
        || parsed.num_required_signatures == 0
        || parsed.all_keys.is_empty()
        || parsed.all_keys.len() > MAX_ACCOUNT_LOCKS
        || parsed.all_keys.len() != parsed.effective_writable.len()
        || !parsed.effective_writable[0]
    {
        return bail_stale();
    }

    // Reject duplicate loaded keys (Solana runtime rejects these).
    for i in 1..parsed.all_keys.len() {
        for j in 0..i {
            if parsed.all_keys[i] == parsed.all_keys[j] {
                return bail_stale();
            }
        }
    }

    // Pass 1: validate instruction shapes and ComputeBudget uniqueness/bounds.
    let mut has_heap = false;
    let mut has_units = false;
    let mut has_price = false;
    let mut has_loaded = false;
    let mut loaded_limit: u64 = MAX_LOADED_ACCOUNTS_DATA_SIZE;

    for ix in &parsed.instructions {
        let pidx = ix.program_id_index as usize;
        if pidx == 0 || pidx >= parsed.static_key_count || pidx >= parsed.all_keys.len() {
            return bail_stale();
        }
        for &aidx in &ix.accounts {
            if (aidx as usize) >= parsed.all_keys.len() {
                return bail_stale();
            }
        }

        let prog = parsed.all_keys[pidx];
        if prog == COMPUTE_BUDGET_PROGRAM_ID {
            if ix.data.len() < 5 {
                return bail_stale();
            }
            match ix.data[0] {
                1 => {
                    if has_heap || ix.data.len() != 5 {
                        return bail_stale();
                    }
                    let heap = u32::from_le_bytes(ix.data[1..5].try_into().unwrap()) as u64;
                    if !(MIN_HEAP_FRAME..=MAX_HEAP_FRAME).contains(&heap) || heap % 1024 != 0 {
                        return bail_stale();
                    }
                    has_heap = true;
                }
                2 => {
                    if has_units || ix.data.len() != 5 {
                        return bail_stale();
                    }
                    has_units = true;
                }
                3 => {
                    if has_price || ix.data.len() != 9 {
                        return bail_stale();
                    }
                    has_price = true;
                }
                4 => {
                    if has_loaded || ix.data.len() != 5 {
                        return bail_stale();
                    }
                    loaded_limit = u32::from_le_bytes(ix.data[1..5].try_into().unwrap()) as u64;
                    has_loaded = true;
                }
                _ => return bail_stale(),
            }
        } else if prog == MEMO_V1_PROGRAM_ID || prog == MEMO_V2_PROGRAM_ID {
            for &aidx in &ix.accounts {
                if (aidx as usize) >= parsed.num_required_signatures {
                    return bail_stale();
                }
            }
            if std::str::from_utf8(&ix.data).is_err() {
                return bail_stale();
            }
        } else if prog == SYSTEM_PROGRAM_ID {
            if ix.data.len() != 12 || ix.accounts.len() < 2 {
                return bail_stale();
            }
            let opcode = u32::from_le_bytes(ix.data[0..4].try_into().unwrap());
            if opcode != 2 {
                return bail_stale();
            }
        } else if prog == SPL_TOKEN_PROGRAM_ID || prog == TOKEN_2022_PROGRAM_ID {
            if ix.data.is_empty() {
                return bail_stale();
            }
            match ix.data[0] {
                3 => {
                    if ix.data.len() != 9 || ix.accounts.len() < 3 {
                        return bail_stale();
                    }
                }
                12 => {
                    if ix.data.len() != 10 || ix.accounts.len() < 4 {
                        return bail_stale();
                    }
                }
                17 => {
                    if ix.data.len() != 1 || ix.accounts.is_empty() {
                        return bail_stale();
                    }
                }
                9 => {
                    if ix.data.len() != 1 || ix.accounts.len() < 3 {
                        return bail_stale();
                    }
                }
                _ => return bail_stale(),
            }
        } else {
            return bail_stale();
        }
    }

    if loaded_limit == 0 {
        return bail_stale();
    }

    // Load and stage every effectively writable account; EVERY ONE must exist and be `sure && !stale`.
    let mut key_to_staged: Vec<Option<usize>> = vec![None; parsed.all_keys.len()];
    let mut staged: Vec<StagedAccount> = Vec::new();

    for (i, &w) in parsed.effective_writable.iter().enumerate() {
        if !w {
            continue;
        }
        let acct = match lookup(&parsed.all_keys[i]) {
            Some(a) if a.sure && !a.stale => a,
            _ => return bail_stale(),
        };
        let s_idx = staged.len();
        key_to_staged[i] = Some(s_idx);
        staged.push(StagedAccount {
            key_idx: i,
            lamports: acct.lamports,
            was_lamports: acct.lamports,
            owner: acct.owner,
            was_owner: acct.owner,
            executable: acct.executable,
            rent_epoch: acct.rent_epoch,
            was_len: acct.data.len(),
            data: acct.data,
            dirty: false,
        });
    }

    // Deduct transaction fee from fee payer (`all_keys[0]`).
    if key_to_staged[0] != Some(0) {
        return bail_stale();
    }
    if staged[0].owner != SYSTEM_PROGRAM_ID || !staged[0].data.is_empty() {
        return bail_stale();
    }
    if staged[0].lamports < parsed.fee {
        return bail_stale();
    }
    let Some(rent) = lookup(&SYSVAR_RENT_ID).and_then(|row| Rent::read(&row.data)) else {
        return bail_stale();
    };
    let payer_left = staged[0].lamports - parsed.fee;
    let rent0 = rent.minimum(0);
    if payer_left > 0 && payer_left < rent0 && staged[0].lamports >= rent0 {
        return bail_stale();
    }
    staged[0].lamports = payer_left;
    staged[0].was_lamports = payer_left;
    staged[0].dirty = true;

    // Pass 2: execute each instruction sequentially against staged accounts.
    for ix in &parsed.instructions {
        let prog = parsed.all_keys[ix.program_id_index as usize];
        if prog == COMPUTE_BUDGET_PROGRAM_ID
            || prog == MEMO_V1_PROGRAM_ID
            || prog == MEMO_V2_PROGRAM_ID
        {
            continue;
        }

        if prog == SYSTEM_PROGRAM_ID {
            let fi = ix.accounts[0] as usize;
            let ti = ix.accounts[1] as usize;
            if fi >= parsed.num_required_signatures {
                return bail_stale();
            }
            let (Some(fs), Some(ts)) = (key_to_staged[fi], key_to_staged[ti]) else {
                return bail_stale();
            };
            let amount = u64::from_le_bytes(ix.data[4..12].try_into().unwrap());
            if staged[fs].owner != SYSTEM_PROGRAM_ID || !staged[fs].data.is_empty() {
                return bail_stale();
            }
            if staged[fs].lamports < amount {
                return bail_stale();
            }
            if fs != ts {
                let Some(new_to) = staged[ts].lamports.checked_add(amount) else {
                    return bail_stale();
                };
                staged[fs].lamports -= amount;
                staged[fs].dirty = true;
                staged[ts].lamports = new_to;
                staged[ts].dirty = true;
            }
            continue;
        }

        // SPL Token / Token-2022 instructions.
        match ix.data[0] {
            // Transfer (3) or TransferChecked (12)
            3 | 12 => {
                let checked = ix.data[0] == 12;
                let src_i = ix.accounts[0] as usize;
                let dst_i = ix.accounts[if checked { 2 } else { 1 }] as usize;
                let auth_i = ix.accounts[if checked { 3 } else { 2 }] as usize;
                if auth_i >= parsed.num_required_signatures {
                    return bail_stale();
                }
                let (Some(ss), Some(ds)) = (key_to_staged[src_i], key_to_staged[dst_i]) else {
                    return bail_stale();
                };
                let amount = u64::from_le_bytes(ix.data[1..9].try_into().unwrap());

                if staged[ss].owner != prog || staged[ds].owner != prog {
                    return bail_stale();
                }
                if prog == SPL_TOKEN_PROGRAM_ID {
                    if staged[ss].data.len() != 165 || staged[ds].data.len() != 165 {
                        return bail_stale();
                    }
                } else {
                    if staged[ss].data.len() < 165
                        || staged[ds].data.len() < 165
                        || t22_account_has_blocked_ext(&staged[ss].data)
                        || t22_account_has_blocked_ext(&staged[ds].data)
                    {
                        return bail_stale();
                    }
                }

                // Both accounts must be strictly Initialized (1), not Frozen (2) or Uninitialized (0).
                if staged[ss].data[108] != 1 || staged[ds].data[108] != 1 {
                    return bail_stale();
                }

                let mut src_mint = [0u8; 32];
                src_mint.copy_from_slice(&staged[ss].data[0..32]);
                let mut dst_mint = [0u8; 32];
                dst_mint.copy_from_slice(&staged[ds].data[0..32]);
                if src_mint != dst_mint {
                    return bail_stale();
                }

                let mut src_owner = [0u8; 32];
                src_owner.copy_from_slice(&staged[ss].data[32..64]);
                if parsed.all_keys[auth_i] != src_owner {
                    return bail_stale();
                }

                // Verify mint for TransferChecked and for all Token-2022 transfers (guards TransferFee/TransferHook).
                if checked {
                    let mint_i = ix.accounts[1] as usize;
                    if parsed.all_keys[mint_i] != src_mint {
                        return bail_stale();
                    }
                    let ix_dec = ix.data[9];
                    let mint_acct = match lookup(&src_mint) {
                        Some(m) if m.sure && !m.stale => m,
                        _ => return bail_stale(),
                    };
                    if mint_acct.owner != prog
                        || mint_acct.data.len() < 82
                        || mint_acct.data[45] != 1
                        || mint_acct.data[44] != ix_dec
                    {
                        return bail_stale();
                    }
                    if prog == TOKEN_2022_PROGRAM_ID && t22_mint_has_blocked_ext(&mint_acct.data) {
                        return bail_stale();
                    }
                } else if prog == TOKEN_2022_PROGRAM_ID {
                    let mint_acct = match lookup(&src_mint) {
                        Some(m) if m.sure && !m.stale => m,
                        _ => return bail_stale(),
                    };
                    if mint_acct.owner != prog || t22_mint_has_blocked_ext(&mint_acct.data) {
                        return bail_stale();
                    }
                }

                let src_amt = u64::from_le_bytes(staged[ss].data[64..72].try_into().unwrap());
                let dst_amt = u64::from_le_bytes(staged[ds].data[64..72].try_into().unwrap());
                if src_amt < amount {
                    return bail_stale();
                }
                let src_native =
                    u32::from_le_bytes(staged[ss].data[109..113].try_into().unwrap()) == 1;
                let dst_native =
                    u32::from_le_bytes(staged[ds].data[109..113].try_into().unwrap()) == 1;
                if src_native != dst_native {
                    return bail_stale();
                }

                if ss != ds {
                    let Some(new_dst_amt) = dst_amt.checked_add(amount) else {
                        return bail_stale();
                    };
                    if src_native {
                        if staged[ss].lamports < amount {
                            return bail_stale();
                        }
                        let Some(new_dst_lamports) = staged[ds].lamports.checked_add(amount) else {
                            return bail_stale();
                        };
                        staged[ss].lamports -= amount;
                        staged[ds].lamports = new_dst_lamports;
                    }
                    staged[ss].data[64..72].copy_from_slice(&(src_amt - amount).to_le_bytes());
                    staged[ss].dirty = true;
                    staged[ds].data[64..72].copy_from_slice(&new_dst_amt.to_le_bytes());
                    staged[ds].dirty = true;
                }
            }
            // SyncNative (17)
            17 => {
                let acc_i = ix.accounts[0] as usize;
                let Some(as_) = key_to_staged[acc_i] else {
                    return bail_stale();
                };
                if staged[as_].owner != prog {
                    return bail_stale();
                }
                if prog == SPL_TOKEN_PROGRAM_ID {
                    if staged[as_].data.len() != 165 {
                        return bail_stale();
                    }
                } else if staged[as_].data.len() < 165
                    || (staged[as_].data.len() > 165 && staged[as_].data[165] != 2)
                {
                    return bail_stale();
                }
                if staged[as_].data[108] != 1 {
                    return bail_stale();
                }
                if staged[as_].data[0..32] != WRAPPED_SOL_MINT {
                    return bail_stale();
                }
                let is_native =
                    u32::from_le_bytes(staged[as_].data[109..113].try_into().unwrap()) == 1;
                let rent_reserve = if is_native {
                    u64::from_le_bytes(staged[as_].data[113..121].try_into().unwrap())
                } else {
                    rent.minimum(staged[as_].data.len())
                };
                if staged[as_].lamports < rent_reserve {
                    return bail_stale();
                }
                let new_amt = staged[as_].lamports - rent_reserve;
                let old_amt = u64::from_le_bytes(staged[as_].data[64..72].try_into().unwrap());
                if new_amt < old_amt {
                    return bail_stale();
                }
                staged[as_].data[64..72].copy_from_slice(&new_amt.to_le_bytes());
                staged[as_].dirty = true;
            }
            // CloseAccount (9)
            9 => {
                let acc_i = ix.accounts[0] as usize;
                let dst_i = ix.accounts[1] as usize;
                let auth_i = ix.accounts[2] as usize;
                if acc_i == dst_i || auth_i >= parsed.num_required_signatures {
                    return bail_stale();
                }
                let (Some(as_), Some(ds)) = (key_to_staged[acc_i], key_to_staged[dst_i]) else {
                    return bail_stale();
                };
                if staged[as_].owner != prog {
                    return bail_stale();
                }
                if prog == SPL_TOKEN_PROGRAM_ID {
                    if staged[as_].data.len() != 165 {
                        return bail_stale();
                    }
                } else if staged[as_].data.len() < 165
                    || t22_account_has_blocked_ext(&staged[as_].data)
                {
                    return bail_stale();
                }
                if staged[as_].data[108] == 0 {
                    return bail_stale();
                }

                let has_close_auth =
                    u32::from_le_bytes(staged[as_].data[129..133].try_into().unwrap()) == 1;
                let mut expected_auth = [0u8; 32];
                if has_close_auth {
                    expected_auth.copy_from_slice(&staged[as_].data[133..165]);
                } else {
                    expected_auth.copy_from_slice(&staged[as_].data[32..64]);
                }
                if parsed.all_keys[auth_i] != expected_auth {
                    return bail_stale();
                }

                let tok_amt = u64::from_le_bytes(staged[as_].data[64..72].try_into().unwrap());
                let is_wsol = staged[as_].data[0..32] == WRAPPED_SOL_MINT;
                if tok_amt != 0 && !is_wsol {
                    return bail_stale();
                }

                let close_lamports = staged[as_].lamports;
                let Some(new_dst) = staged[ds].lamports.checked_add(close_lamports) else {
                    return bail_stale();
                };
                staged[ds].lamports = new_dst;
                staged[ds].dirty = true;
                staged[as_].lamports = 0;
                staged[as_].owner = SYSTEM_PROGRAM_ID;
                staged[as_].data.clear();
                staged[as_].executable = false;
                staged[as_].dirty = true;
            }
            _ => return bail_stale(),
        }
    }

    // Enforce Solana post-transaction rent-exemption rules across all staged writable accounts.
    for s in &staged {
        if s.lamports == 0 || parsed.all_keys[s.key_idx] == INCINERATOR_ID {
            continue;
        }
        if s.lamports >= rent.minimum(s.data.len()) {
            continue;
        }
        let had = s.was_lamports > 0;
        if had
            && s.owner == s.was_owner
            && s.data.len() <= s.was_len
            && s.lamports >= s.was_lamports
        {
            continue;
        }
        return bail_stale();
    }

    let mut updates = Vec::new();
    for s in staged {
        if !s.dirty {
            continue;
        }
        let key = parsed.all_keys[s.key_idx];
        updates.push((
            key,
            StoredAccount {
                slot,
                lamports: s.lamports,
                owner: s.owner,
                executable: s.executable,
                rent_epoch: s.rent_epoch,
                sure: true,
                stale: false,
                data: s.data,
            },
        ));
    }

    FastPathResult {
        updates,
        needs_stale_mark: false,
    }
}

/// Extracts the `programdata_address` pubkey from a `BPFLoaderUpgradeable` `Program` account
/// (`UpgradeableLoaderState::Program`, discriminant `2u32 LE` at bytes `0..4`, 32-byte address at `4..36`).
pub fn parse_upgradeable_programdata_address(acct: &StoredAccount) -> Option<[u8; 32]> {
    if acct.owner != BPF_LOADER_UPGRADEABLE || acct.data.len() < 36 {
        return None;
    }
    let tag = u32::from_le_bytes(acct.data[0..4].try_into().ok()?);
    if tag != 2 {
        return None;
    }
    let mut pd = [0u8; 32];
    pd.copy_from_slice(&acct.data[4..36]);
    Some(pd)
}

/// Zero-copy view of one decoded Solana `Entry` inside a bincode-serialized `Vec<Entry>`.
#[derive(Debug, Clone, PartialEq, Eq)]
#[allow(dead_code)]
pub struct RawEntryView<'a> {
    pub num_hashes: u64,
    pub hash: [u8; 32],
    pub txs: Vec<&'a [u8]>,
}

struct ScannedWireTx<'a> {
    raw: &'a [u8],
    static_keys: &'a [u8],
    v0_lookups: Vec<([u8; 32], &'a [u8], &'a [u8])>,
}

/// Scans one raw Solana wire transaction (Legacy, v0, or SIMD-0385 v1 `0x81`) from `cur`,
/// returning its exact verbatim slice plus zero-copy static keys and v0 ALT lookup slices.
fn scan_wire_tx<'a>(cur: &mut Cursor<'a>, collect_lookups: bool) -> Option<ScannedWireTx<'a>> {
    let start = cur.pos;
    let first = *cur.buf.get(cur.pos)?;
    if first == TX_V1_PREFIX {
        let _prefix = cur.read_u8()?;
        let num_req_sigs = cur.read_u8()? as usize;
        let num_ro_signed = cur.read_u8()? as usize;
        let num_ro_unsigned = cur.read_u8()? as usize;
        let config_mask = cur.read_u32_le()?;
        if config_mask > 0x1f || (config_mask & 1) != ((config_mask >> 1) & 1) {
            return None;
        }
        let _bh = cur.read_bytes(32)?;
        let ix_count = cur.read_u8()? as usize;
        let static_count = cur.read_u8()? as usize;
        if num_req_sigs == 0
            || static_count > MAX_ACCOUNT_LOCKS
            || num_ro_signed >= num_req_sigs
            || num_req_sigs.checked_add(num_ro_unsigned)? > static_count
        {
            return None;
        }
        let static_keys = cur.read_bytes(static_count.checked_mul(32)?)?;
        if (config_mask & 1) != 0 {
            let _ = cur.read_bytes(8)?;
        }
        if ((config_mask >> 2) & 1) != 0 {
            let _ = cur.read_bytes(4)?;
        }
        if ((config_mask >> 3) & 1) != 0 {
            let _ = cur.read_bytes(4)?;
        }
        if ((config_mask >> 4) & 1) != 0 {
            let _ = cur.read_bytes(4)?;
        }
        let ix_headers = cur.read_bytes(ix_count.checked_mul(4)?)?;
        for i in 0..ix_count {
            let off = i * 4;
            let acct_len = ix_headers[off + 1] as usize;
            let data_len = u16::from_le_bytes([ix_headers[off + 2], ix_headers[off + 3]]) as usize;
            let _ = cur.read_bytes(acct_len.checked_add(data_len)?)?;
        }
        let _sigs = cur.read_bytes(num_req_sigs.checked_mul(64)?)?;
        let end = cur.pos;
        if end - start > MAX_V1_TX_BYTES {
            return None;
        }
        return Some(ScannedWireTx {
            raw: &cur.buf[start..end],
            static_keys,
            v0_lookups: Vec::new(),
        });
    }

    let sig_count = cur.read_compact_u16()?;
    if sig_count == 0 || sig_count > 127 {
        return None;
    }
    let _sigs = cur.read_bytes(sig_count.checked_mul(64)?)?;

    let first_msg_byte = cur.read_u8()?;
    let (versioned, num_req_sigs) = if (first_msg_byte & 0x80) != 0 {
        if (first_msg_byte & 0x7f) != 0 {
            return None;
        }
        (true, cur.read_u8()? as usize)
    } else {
        (false, first_msg_byte as usize)
    };
    let num_ro_signed = cur.read_u8()? as usize;
    let num_ro_unsigned = cur.read_u8()? as usize;
    if num_req_sigs == 0 || num_req_sigs != sig_count || num_ro_signed >= num_req_sigs {
        return None;
    }
    let static_count = cur.read_compact_u16()?;
    if num_req_sigs.checked_add(num_ro_unsigned)? > static_count {
        return None;
    }
    let static_keys = cur.read_bytes(static_count.checked_mul(32)?)?;
    let _bh = cur.read_bytes(32)?;

    let ix_count = cur.read_compact_u16()?;
    for _ in 0..ix_count {
        let _prog_idx = cur.read_u8()?;
        let acct_len = cur.read_compact_u16()?;
        let _accts = cur.read_bytes(acct_len)?;
        let data_len = cur.read_compact_u16()?;
        let _data = cur.read_bytes(data_len)?;
    }

    let mut v0_lookups = Vec::new();
    if versioned {
        let lookup_count = cur.read_compact_u16()?;
        if collect_lookups && lookup_count > 0 {
            v0_lookups.reserve(lookup_count);
        }
        for _ in 0..lookup_count {
            let table_key = cur.read_key32()?;
            let w_len = cur.read_compact_u16()?;
            let w_idxs = cur.read_bytes(w_len)?;
            let r_len = cur.read_compact_u16()?;
            let r_idxs = cur.read_bytes(r_len)?;
            if collect_lookups {
                v0_lookups.push((table_key, w_idxs, r_idxs));
            }
        }
    }

    let end = cur.pos;
    if end - start > MAX_LEGACY_TX_BYTES {
        return None;
    }
    Some(ScannedWireTx {
        raw: &cur.buf[start..end],
        static_keys,
        v0_lookups,
    })
}

/// Parses a bincode-serialized `Vec<solana_entry::entry::Entry>` into zero-copy entry views.
#[allow(dead_code)]
pub fn parse_bincode_entries(bytes: &[u8]) -> Option<Vec<RawEntryView<'_>>> {
    let mut cur = Cursor::new(bytes);
    let entry_count = cur.read_u64_le()? as usize;
    if entry_count > 65_536 {
        return None;
    }
    let mut out = Vec::with_capacity(entry_count.min(1_024));
    for _ in 0..entry_count {
        let num_hashes = cur.read_u64_le()?;
        let hash = cur.read_key32()?;
        let tx_count = cur.read_u64_le()? as usize;
        if tx_count > 65_536 {
            return None;
        }
        let mut txs = Vec::with_capacity(tx_count.min(1_024));
        for _ in 0..tx_count {
            let scanned = scan_wire_tx(&mut cur, false)?;
            txs.push(scanned.raw);
        }
        out.push(RawEntryView {
            num_hashes,
            hash,
            txs,
        });
    }
    Some(out)
}

/// Where the transaction with this id lies in the entries that `bytes` begin with. The id is its first signature,
/// which stands in front of the message, or behind it in a transaction v1.
pub fn find_in_entries(bytes: &[u8], signature: &[u8; 64]) -> Option<std::ops::Range<usize>> {
    let mut cur = Cursor::new(bytes);
    for _ in 0..cur.read_u64_le()? {
        let _hashes_and_hash = cur.read_bytes(8 + 32)?;
        for _ in 0..cur.read_u64_le()? {
            let from = cur.pos;
            let raw = scan_wire_tx(&mut cur, false)?.raw;
            let id_at = if raw[0] == TX_V1_PREFIX { raw.len() - usize::from(raw[1]) * 64 } else { 1 };
            if raw[id_at..id_at + 64] == signature[..] {
                return Some(from..cur.pos);
            }
        }
    }
    None
}

/// Allocation-free count of `(entry_count, tx_count)` in a bincode-serialized `Vec<Entry>`.
/// Returns `(0, 0)` on malformed or empty input.
pub fn count_bincode_entries_and_txs(bytes: &[u8]) -> (u32, u32) {
    let mut cur = Cursor::new(bytes);
    let Some(entry_count) = cur.read_u64_le() else {
        return (0, 0);
    };
    if entry_count > 65_536 {
        return (0, 0);
    }
    let mut total_txs: u64 = 0;
    for _ in 0..entry_count {
        if cur.read_u64_le().is_none() || cur.read_bytes(32).is_none() {
            return (entry_count.min(u32::MAX as u64) as u32, total_txs.min(u32::MAX as u64) as u32);
        }
        let Some(tx_count) = cur.read_u64_le() else {
            return (entry_count.min(u32::MAX as u64) as u32, total_txs.min(u32::MAX as u64) as u32);
        };
        if tx_count > 65_536 {
            return (entry_count.min(u32::MAX as u64) as u32, total_txs.min(u32::MAX as u64) as u32);
        }
        total_txs = total_txs.saturating_add(tx_count);
        for _ in 0..tx_count {
            if scan_wire_tx(&mut cur, false).is_none() {
                return (
                    entry_count.min(u32::MAX as u64) as u32,
                    total_txs.min(u32::MAX as u64) as u32,
                );
            }
        }
    }
    (
        entry_count.min(u32::MAX as u64) as u32,
        total_txs.min(u32::MAX as u64) as u32,
    )
}

#[inline]
fn scanned_tx_matches_program_filter(
    scanned: &ScannedWireTx<'_>,
    filter: &HashSet<[u8; 32]>,
    db: Option<&StateDb>,
) -> bool {
    for chunk in scanned.static_keys.chunks_exact(32) {
        let key: &[u8; 32] = chunk.try_into().unwrap();
        if filter.contains(key) {
            return true;
        }
    }
    if scanned.v0_lookups.is_empty() {
        return false;
    }
    let Some(db_ref) = db else {
        return false;
    };
    for (table_key, w_idxs, r_idxs) in &scanned.v0_lookups {
        if filter.contains(table_key) {
            return true;
        }
        let acct = db_ref
            .get_account_hot_arc(table_key)
            .flatten()
            .or_else(|| db_ref.get_account(table_key).ok().flatten().map(std::sync::Arc::new));
        let Some(acct) = acct else {
            continue;
        };
        if acct.owner != ALT_PROGRAM_ID
            || acct.data.len() < ALT_HEADER_LEN
            || (acct.data.len() - ALT_HEADER_LEN) % 32 != 0
        {
            continue;
        }
        let num_entries = (acct.data.len() - ALT_HEADER_LEN) / 32;
        for &idx in w_idxs.iter().chain(r_idxs.iter()) {
            if (idx as usize) < num_entries {
                let off = ALT_HEADER_LEN + (idx as usize) * 32;
                let key: &[u8; 32] = acct.data[off..off + 32].try_into().unwrap();
                if filter.contains(key) {
                    return true;
                }
            }
        }
    }
    false
}

/// Filters a bincode-serialized `Vec<Entry>` server-side, keeping only entries that contain at
/// least one transaction mentioning any pubkey/program in `filter` (checking static keys zero-copy
/// first, then optional local `StateDb` ALT resolution for v0 CPI programs).
///
/// Returns `Some(filtered_bincode_bytes)` when at least one transaction matched, or `None` when
/// the batch contains zero matching transactions (allowing ShredStream to skip sending empty frames).
pub fn filter_bincode_entries_by_programs(
    bytes: &[u8],
    filter: &HashSet<[u8; 32]>,
    db: Option<&StateDb>,
) -> Option<Vec<u8>> {
    if filter.is_empty() {
        return Some(bytes.to_vec());
    }
    let mut cur = Cursor::new(bytes);
    let entry_count = cur.read_u64_le()? as usize;
    if entry_count == 0 || entry_count > 65_536 {
        return None;
    }

    let mut kept_entries: Vec<(u64, [u8; 32], Vec<&[u8]>)> = Vec::new();
    let mut out_bytes_est: usize = 8;

    for _ in 0..entry_count {
        let num_hashes = cur.read_u64_le()?;
        let hash = cur.read_key32()?;
        let tx_count = cur.read_u64_le()? as usize;
        if tx_count > 65_536 {
            return None;
        }
        let mut kept_txs: Vec<&[u8]> = Vec::new();
        for _ in 0..tx_count {
            let scanned = scan_wire_tx(&mut cur, db.is_some())?;
            if scanned_tx_matches_program_filter(&scanned, filter, db) {
                out_bytes_est = out_bytes_est.saturating_add(scanned.raw.len());
                kept_txs.push(scanned.raw);
            }
        }
        if !kept_txs.is_empty() {
            out_bytes_est = out_bytes_est.saturating_add(48);
            kept_entries.push((num_hashes, hash, kept_txs));
        }
    }

    if kept_entries.is_empty() {
        return None;
    }

    let mut out = Vec::with_capacity(out_bytes_est);
    out.extend_from_slice(&(kept_entries.len() as u64).to_le_bytes());
    for (num_hashes, hash, txs) in kept_entries {
        out.extend_from_slice(&num_hashes.to_le_bytes());
        out.extend_from_slice(&hash);
        out.extend_from_slice(&(txs.len() as u64).to_le_bytes());
        for raw in txs {
            out.extend_from_slice(raw);
        }
    }
    Some(out)
}

/// The Rent sysvar as it was on mainnet on 2026-12-30, with another price.
#[cfg(test)]
pub(crate) fn rent_sysvar(lamports_per_byte: u64) -> StoredAccount {
    StoredAccount {
        slot: 1,
        lamports: 1_009_200,
        owner: decode_base58_32("Sysvar1111111111111111111111111111111111111"),
        executable: false,
        rent_epoch: u64::MAX,
        sure: true,
        stale: false,
        data: [&lamports_per_byte.to_le_bytes()[..], &1f64.to_le_bytes(), &[50]].concat(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn the_rent_is_what_the_sysvar_says() {
        // The bytes of mainnet, and what its accounts hold: an empty one, a token account, the mint of a coin.
        let mainnet = Rent::read(&rent_sysvar(2_575).data).unwrap();
        assert_eq!([0, 165, 415].map(|len| mainnet.minimum(len)), [329_600, 754_475, 1_398_225]);
        // As it was before, for two years at a time.
        let before = [&3_480u64.to_le_bytes()[..], &2f64.to_le_bytes(), &[50]].concat();
        assert_eq!(Rent::read(&before).unwrap().minimum(165), 2_039_280);
        assert_eq!(mainnet.minimum(usize::MAX), u64::MAX);
        for broken in [&before[..15], &[0; 17], &[]] {
            assert_eq!(Rent::read(broken), None);
        }
    }

    fn encode_compact_u16(out: &mut Vec<u8>, mut val: usize) {
        loop {
            let mut b = (val & 0x7f) as u8;
            val >>= 7;
            if val == 0 {
                out.push(b);
                break;
            }
            b |= 0x80;
            out.push(b);
        }
    }

    fn build_legacy_tx(
        sigs: &[[u8; 64]],
        num_ro_signed: u8,
        num_ro_unsigned: u8,
        keys: &[[u8; 32]],
        ixs: &[(u8, &[u8], &[u8])],
    ) -> Vec<u8> {
        let mut raw = Vec::new();
        encode_compact_u16(&mut raw, sigs.len());
        for s in sigs {
            raw.extend_from_slice(s);
        }
        raw.push(sigs.len() as u8);
        raw.push(num_ro_signed);
        raw.push(num_ro_unsigned);
        encode_compact_u16(&mut raw, keys.len());
        for k in keys {
            raw.extend_from_slice(k);
        }
        raw.extend_from_slice(&[0xAAu8; 32]); // recent blockhash
        encode_compact_u16(&mut raw, ixs.len());
        for (pid, accts, data) in ixs {
            raw.push(*pid);
            encode_compact_u16(&mut raw, accts.len());
            raw.extend_from_slice(accts);
            encode_compact_u16(&mut raw, data.len());
            raw.extend_from_slice(data);
        }
        raw
    }

    fn build_v0_tx(
        sigs: &[[u8; 64]],
        num_ro_signed: u8,
        num_ro_unsigned: u8,
        keys: &[[u8; 32]],
        ixs: &[(u8, &[u8], &[u8])],
        lookups: &[([u8; 32], &[u8], &[u8])],
    ) -> Vec<u8> {
        let mut raw = Vec::new();
        encode_compact_u16(&mut raw, sigs.len());
        for s in sigs {
            raw.extend_from_slice(s);
        }
        raw.push(0x80); // v0 prefix
        raw.push(sigs.len() as u8);
        raw.push(num_ro_signed);
        raw.push(num_ro_unsigned);
        encode_compact_u16(&mut raw, keys.len());
        for k in keys {
            raw.extend_from_slice(k);
        }
        raw.extend_from_slice(&[0xBBu8; 32]); // recent blockhash
        encode_compact_u16(&mut raw, ixs.len());
        for (pid, accts, data) in ixs {
            raw.push(*pid);
            encode_compact_u16(&mut raw, accts.len());
            raw.extend_from_slice(accts);
            encode_compact_u16(&mut raw, data.len());
            raw.extend_from_slice(data);
        }
        encode_compact_u16(&mut raw, lookups.len());
        for (table, w_idxs, r_idxs) in lookups {
            raw.extend_from_slice(table);
            encode_compact_u16(&mut raw, w_idxs.len());
            raw.extend_from_slice(w_idxs);
            encode_compact_u16(&mut raw, r_idxs.len());
            raw.extend_from_slice(r_idxs);
        }
        raw
    }

    fn sys_transfer_data(lamports: u64) -> Vec<u8> {
        let mut d = Vec::with_capacity(12);
        d.extend_from_slice(&2u32.to_le_bytes());
        d.extend_from_slice(&lamports.to_le_bytes());
        d
    }

    #[test]
    fn legacy_sol_transfer_with_compute_budget_and_memo_fast_path() {
        let dir = tempdir().unwrap();
        let db = StateDb::open(dir.path(), 64).unwrap();
        db.put_account(&SYSVAR_RENT_ID, &rent_sysvar(2_575)).unwrap();

        let alice = [0x10u8; 32];
        let bob = [0x20u8; 32];
        db.put_accounts_batch(&[
            (
                alice,
                StoredAccount {
                    slot: 10,
                    lamports: 10_000_000,
                    owner: SYSTEM_PROGRAM_ID,
                    executable: false,
                    rent_epoch: 0,
                    sure: true,
                    stale: false,
                    data: Vec::new(),
                },
            ),
            (
                bob,
                StoredAccount {
                    slot: 10,
                    lamports: 2_000_000,
                    owner: SYSTEM_PROGRAM_ID,
                    executable: false,
                    rent_epoch: 0,
                    sure: true,
                    stale: false,
                    data: Vec::new(),
                },
            ),
        ])
        .unwrap();

        let mut cu_limit = vec![2u8];
        cu_limit.extend_from_slice(&10_000u32.to_le_bytes());
        let mut cu_price = vec![3u8];
        cu_price.extend_from_slice(&500_000u64.to_le_bytes()); // 10_000 * 500_000 / 1e6 = 5_000 lamports priority fee
        let xfer = sys_transfer_data(1_500_000);

        let keys = [
            alice,
            bob,
            COMPUTE_BUDGET_PROGRAM_ID,
            SYSTEM_PROGRAM_ID,
            MEMO_V2_PROGRAM_ID,
        ];
        let raw = build_legacy_tx(
            &[[0x55u8; 64]],
            0,
            3,
            &keys,
            &[
                (2, &[], &cu_limit),
                (2, &[], &cu_price),
                (4, &[0], b"blood"),
                (3, &[0, 1], &xfer),
            ],
        );

        let parsed = parse_transaction(&raw, &db).expect("valid legacy tx");
        assert!(!parsed.versioned);
        assert!(!parsed.is_vote_only());
        assert_eq!(parsed.fee, 10_000); // 5_000 base + 5_000 priority
        assert_eq!(parsed.signers, vec![alice]);
        assert_eq!(parsed.writable, vec![alice, bob]);

        let fp = try_compute_fast_path(&parsed, &db, 11);
        assert!(!fp.needs_stale_mark);
        assert_eq!(fp.updates.len(), 2);

        let map: HashMap<[u8; 32], StoredAccount> = fp.updates.into_iter().collect();
        assert_eq!(map[&alice].lamports, 10_000_000 - 10_000 - 1_500_000);
        assert_eq!(map[&bob].lamports, 2_000_000 + 1_500_000);
        assert_eq!(map[&alice].slot, 11);
    }

    #[test]
    fn a_compute_budget_counts_with_bytes_behind_its_number() {
        // As in 22PLYRC4F62zaq7FaFHr…: a limit of 1,000,000 in eight bytes instead of four.
        let limit = [2, 0x40, 0x42, 0x0f, 0, 0, 0, 0, 0];
        let price = [3, 100, 0, 0, 0, 0, 0, 0, 0, 7];
        let keys = [[0x10; 32], COMPUTE_BUDGET_PROGRAM_ID];
        let raw = build_legacy_tx(&[[0x55; 64]], 0, 1, &keys, &[(1, &[], &limit), (1, &[], &price)]);
        let parsed = parse_transaction_with_lookup(&raw, |_| None).unwrap();
        assert_eq!((parsed.fee, parsed.priority_fee_lamports), (5_100, 100));
    }

    #[test]
    fn v0_alt_resolution_and_spl_token_transfer_fast_path() {
        let dir = tempdir().unwrap();
        let db = StateDb::open(dir.path(), 64).unwrap();
        db.put_account(&SYSVAR_RENT_ID, &rent_sysvar(2_575)).unwrap();

        let owner = [0x11u8; 32];
        let mint = [0x22u8; 32];
        let src_ata = [0x33u8; 32];
        let dst_ata = [0x44u8; 32];
        let alt_key = [0x55u8; 32];

        // Build ALT with 56-byte header + [src_ata, dst_ata]
        let mut alt_data = vec![0u8; 56 + 64];
        alt_data[56..88].copy_from_slice(&src_ata);
        alt_data[88..120].copy_from_slice(&dst_ata);

        let mk_tok = |amt: u64| {
            let mut d = vec![0u8; 165];
            d[0..32].copy_from_slice(&mint);
            d[32..64].copy_from_slice(&owner);
            d[64..72].copy_from_slice(&amt.to_le_bytes());
            d[108] = 1;
            StoredAccount {
                slot: 50,
                lamports: 2_039_280,
                owner: SPL_TOKEN_PROGRAM_ID,
                executable: false,
                rent_epoch: 0,
                sure: true,
                stale: false,
                data: d,
            }
        };

        db.put_accounts_batch(&[
            (
                owner,
                StoredAccount {
                    slot: 50,
                    lamports: 5_000_000,
                    owner: SYSTEM_PROGRAM_ID,
                    executable: false,
                    rent_epoch: 0,
                    sure: true,
                    stale: false,
                    data: Vec::new(),
                },
            ),
            (
                alt_key,
                StoredAccount {
                    slot: 50,
                    lamports: 1_500_000,
                    owner: ALT_PROGRAM_ID,
                    executable: false,
                    rent_epoch: 0,
                    sure: true,
                    stale: false,
                    data: alt_data,
                },
            ),
            (src_ata, mk_tok(1_000)),
            (dst_ata, mk_tok(250)),
        ])
        .unwrap();

        let mut spl_xfer = vec![3u8];
        spl_xfer.extend_from_slice(&400u64.to_le_bytes());

        // Static keys: [0: owner, 1: SPL_TOKEN_PROGRAM_ID]
        // ALT writable: [2: src_ata, 3: dst_ata]
        let raw = build_v0_tx(
            &[[0x77u8; 64]],
            0,
            1,
            &[owner, SPL_TOKEN_PROGRAM_ID],
            &[(1, &[2, 3, 0], &spl_xfer)],
            &[(alt_key, &[0, 1], &[])],
        );

        let parsed = parse_transaction(&raw, &db).expect("valid v0 tx");
        assert!(parsed.versioned);
        assert!(parsed.alt_resolved);
        assert_eq!(parsed.all_keys.len(), 4);
        assert_eq!(parsed.writable, vec![owner, src_ata, dst_ata]);

        let fp = try_compute_fast_path(&parsed, &db, 51);
        assert!(!fp.needs_stale_mark);
        let map: HashMap<[u8; 32], StoredAccount> = fp.updates.into_iter().collect();
        assert_eq!(map[&owner].lamports, 5_000_000 - 5_000);
        assert_eq!(
            u64::from_le_bytes(map[&src_ata].data[64..72].try_into().unwrap()),
            600
        );
        assert_eq!(
            u64::from_le_bytes(map[&dst_ata].data[64..72].try_into().unwrap()),
            650
        );
    }

    #[test]
    fn exotic_or_stale_account_bails_out_safely() {
        let dir = tempdir().unwrap();
        let db = StateDb::open(dir.path(), 64).unwrap();
        db.put_account(&SYSVAR_RENT_ID, &rent_sysvar(2_575)).unwrap();

        let alice = [0x01u8; 32];
        let bob = [0x02u8; 32];
        let exotic_prog = [0x99u8; 32];

        // Alice is stale -> fast path must bail!
        db.put_accounts_batch(&[
            (
                alice,
                StoredAccount {
                    slot: 1,
                    lamports: 10_000_000,
                    owner: SYSTEM_PROGRAM_ID,
                    executable: false,
                    rent_epoch: 0,
                    sure: true,
                    stale: true,
                    data: Vec::new(),
                },
            ),
            (
                bob,
                StoredAccount {
                    slot: 1,
                    lamports: 10_000_000,
                    owner: SYSTEM_PROGRAM_ID,
                    executable: false,
                    rent_epoch: 0,
                    sure: true,
                    stale: false,
                    data: Vec::new(),
                },
            ),
        ])
        .unwrap();

        let raw = build_legacy_tx(
            &[[1u8; 64]],
            0,
            1,
            &[alice, bob, SYSTEM_PROGRAM_ID],
            &[(2, &[0, 1], &sys_transfer_data(1000))],
        );
        let parsed = parse_transaction(&raw, &db).unwrap();
        let fp = try_compute_fast_path(&parsed, &db, 2);
        assert!(fp.needs_stale_mark);
        assert!(fp.updates.is_empty());

        // Exotic program must also bail even if accounts are fresh.
        let raw_exotic = build_legacy_tx(
            &[[2u8; 64]],
            0,
            1,
            &[alice, bob, exotic_prog],
            &[(2, &[0, 1], &[1, 2, 3])],
        );
        let parsed_exotic = parse_transaction(&raw_exotic, &db).unwrap();
        assert!(try_compute_fast_path(&parsed_exotic, &db, 2).needs_stale_mark);

        // A TowerSync is a vote. A withdrawal from a vote account is none.
        for (number, is_vote) in [(14, true), (3, false)] {
            let raw_vote = build_legacy_tx(
                &[[3u8; 64]],
                0,
                1,
                &[alice, bob, VOTE_PROGRAM_ID],
                &[(2, &[1, 0], &[number, 0, 0, 0])],
            );
            let parsed_vote = parse_transaction(&raw_vote, &db).unwrap();
            assert_eq!(parsed_vote.is_vote_only(), is_vote);
        }
    }

    #[test]
    fn spl_transfer_checked_sync_native_close_account_and_t22_guard() {
        let dir = tempdir().unwrap();
        let db = StateDb::open(dir.path(), 64).unwrap();
        db.put_account(&SYSVAR_RENT_ID, &rent_sysvar(2_575)).unwrap();

        let owner = [0x11u8; 32];
        let mint = [0x22u8; 32];
        let src_ata = [0x33u8; 32];
        let dst_ata = [0x44u8; 32];
        let wsol_ata = [0x55u8; 32];

        let mut mint_data = vec![0u8; 82];
        mint_data[44] = 6; // decimals
        mint_data[45] = 1; // is_initialized

        let mk_tok = |prog: [u8; 32], m: [u8; 32], amt: u64, lamports: u64, native: bool| {
            let mut d = vec![0u8; 165];
            d[0..32].copy_from_slice(&m);
            d[32..64].copy_from_slice(&owner);
            d[64..72].copy_from_slice(&amt.to_le_bytes());
            d[108] = 1;
            if native {
                d[109..113].copy_from_slice(&1u32.to_le_bytes());
                d[113..121].copy_from_slice(&2_039_280u64.to_le_bytes());
            }
            StoredAccount {
                slot: 10,
                lamports,
                owner: prog,
                executable: false,
                rent_epoch: 0,
                sure: true,
                stale: false,
                data: d,
            }
        };

        db.put_accounts_batch(&[
            (
                owner,
                StoredAccount {
                    slot: 10,
                    lamports: 10_000_000,
                    owner: SYSTEM_PROGRAM_ID,
                    executable: false,
                    rent_epoch: 0,
                    sure: true,
                    stale: false,
                    data: Vec::new(),
                },
            ),
            (
                mint,
                StoredAccount {
                    slot: 10,
                    lamports: 1_461_600,
                    owner: TOKEN_2022_PROGRAM_ID,
                    executable: false,
                    rent_epoch: 0,
                    sure: true,
                    stale: false,
                    data: mint_data.clone(),
                },
            ),
            (src_ata, mk_tok(TOKEN_2022_PROGRAM_ID, mint, 1_000, 2_039_280, false)),
            (dst_ata, mk_tok(TOKEN_2022_PROGRAM_ID, mint, 0, 2_039_280, false)),
            (
                wsol_ata,
                mk_tok(SPL_TOKEN_PROGRAM_ID, WRAPPED_SOL_MINT, 0, 2_039_280 + 500_000, true),
            ),
        ])
        .unwrap();

        // 1. Token-2022 TransferChecked (tag 12, amount=1000, decimals=6) + CloseAccount (tag 9) on emptied src_ata.
        let mut xfer_checked = vec![12u8];
        xfer_checked.extend_from_slice(&1_000u64.to_le_bytes());
        xfer_checked.push(6u8);

        let keys = [owner, src_ata, dst_ata, mint, TOKEN_2022_PROGRAM_ID];
        let raw = build_legacy_tx(
            &[[0x88u8; 64]],
            0,
            2,
            &keys,
            &[
                (4, &[1, 3, 2, 0], &xfer_checked),
                (4, &[1, 0, 0], &[9u8]),
            ],
        );
        let parsed = parse_transaction(&raw, &db).unwrap();
        let fp = try_compute_fast_path(&parsed, &db, 11);
        assert!(!fp.needs_stale_mark);
        let map: HashMap<[u8; 32], StoredAccount> = fp.updates.into_iter().collect();
        assert_eq!(map[&src_ata].lamports, 0);
        assert!(map[&src_ata].data.is_empty());
        assert_eq!(
            u64::from_le_bytes(map[&dst_ata].data[64..72].try_into().unwrap()),
            1_000
        );
        assert_eq!(map[&owner].lamports, 10_000_000 - 5_000 + 2_039_280);

        // 2. SyncNative (tag 17) updates WSOL token amount to lamports - rent_reserve (500_000).
        let raw_sync = build_legacy_tx(
            &[[0x89u8; 64]],
            0,
            1,
            &[owner, wsol_ata, SPL_TOKEN_PROGRAM_ID],
            &[(2, &[1], &[17u8])],
        );
        let parsed_sync = parse_transaction(&raw_sync, &db).unwrap();
        let fp_sync = try_compute_fast_path(&parsed_sync, &db, 11);
        assert!(!fp_sync.needs_stale_mark);
        let map_sync: HashMap<[u8; 32], StoredAccount> = fp_sync.updates.into_iter().collect();
        assert_eq!(
            u64::from_le_bytes(map_sync[&wsol_ata].data[64..72].try_into().unwrap()),
            500_000
        );

        // 3. Token-2022 mint with TransferFeeConfig (TLV kind=1) must bail safely!
        let mut fee_mint_data = vec![0u8; 174];
        fee_mint_data[0..82].copy_from_slice(&mint_data);
        fee_mint_data[165] = 1; // AccountType::Mint
        fee_mint_data[166..168].copy_from_slice(&1u16.to_le_bytes()); // TransferFeeConfig
        fee_mint_data[168..170].copy_from_slice(&4u16.to_le_bytes());
        db.put_account(
            &mint,
            &StoredAccount {
                slot: 11,
                lamports: 1_461_600,
                owner: TOKEN_2022_PROGRAM_ID,
                executable: false,
                rent_epoch: 0,
                sure: true,
                stale: false,
                data: fee_mint_data,
            },
        )
        .unwrap();
        let fp_blocked = try_compute_fast_path(&parsed, &db, 12);
        assert!(fp_blocked.needs_stale_mark);
    }

    fn build_v1_tx(
        sigs: &[[u8; 64]],
        num_ro_signed: u8,
        num_ro_unsigned: u8,
        config_mask: u32,
        keys: &[[u8; 32]],
        tip: Option<u64>,
        units: Option<u32>,
        loaded: Option<u32>,
        heap: Option<u32>,
        ixs: &[(u8, &[u8], &[u8])],
    ) -> Vec<u8> {
        let mut raw = Vec::new();
        raw.push(TX_V1_PREFIX);
        raw.push(sigs.len() as u8);
        raw.push(num_ro_signed);
        raw.push(num_ro_unsigned);
        raw.extend_from_slice(&config_mask.to_le_bytes());
        raw.extend_from_slice(&[0xDDu8; 32]); // recent blockhash
        raw.push(ixs.len() as u8);
        raw.push(keys.len() as u8);
        for k in keys {
            raw.extend_from_slice(k);
        }
        if (config_mask & 1) != 0 {
            raw.extend_from_slice(&tip.unwrap_or(0).to_le_bytes());
        }
        if ((config_mask >> 2) & 1) != 0 {
            raw.extend_from_slice(&units.unwrap_or(0).to_le_bytes());
        }
        if ((config_mask >> 3) & 1) != 0 {
            raw.extend_from_slice(&loaded.unwrap_or(0).to_le_bytes());
        }
        if ((config_mask >> 4) & 1) != 0 {
            raw.extend_from_slice(&heap.unwrap_or(0).to_le_bytes());
        }
        for (pid, accts, data) in ixs {
            raw.push(*pid);
            raw.push(accts.len() as u8);
            raw.extend_from_slice(&(data.len() as u16).to_le_bytes());
        }
        for (_pid, accts, data) in ixs {
            raw.extend_from_slice(accts);
            raw.extend_from_slice(data);
        }
        for s in sigs {
            raw.extend_from_slice(s);
        }
        raw
    }

    #[test]
    fn simd_0385_v1_tx_parses_priority_fee_large_payload_and_fast_path() {
        let dir = tempdir().unwrap();
        let db = StateDb::open(dir.path(), 64).unwrap();
        db.put_account(&SYSVAR_RENT_ID, &rent_sysvar(2_575)).unwrap();

        let alice = [0x31u8; 32];
        let bob = [0x32u8; 32];
        db.put_accounts_batch(&[
            (
                alice,
                StoredAccount {
                    slot: 100,
                    lamports: 20_000_000,
                    owner: SYSTEM_PROGRAM_ID,
                    executable: false,
                    rent_epoch: 0,
                    sure: true,
                    stale: false,
                    data: Vec::new(),
                },
            ),
            (
                bob,
                StoredAccount {
                    slot: 100,
                    lamports: 1_000_000,
                    owner: SYSTEM_PROGRAM_ID,
                    executable: false,
                    rent_epoch: 0,
                    sure: true,
                    stale: false,
                    data: Vec::new(),
                },
            ),
        ])
        .unwrap();

        let sig = [0x66u8; 64];
        let xfer = sys_transfer_data(2_500_000);
        // config_mask = 0x1f: bits 0+1 (priority fee), bit 2 (CU limit), bit 3 (loaded size), bit 4 (heap)
        let raw = build_v1_tx(
            &[sig],
            0,
            1,
            0x1f,
            &[alice, bob, SYSTEM_PROGRAM_ID],
            Some(125_000),
            Some(200_000),
            Some(1_048_576),
            Some(65_536),
            &[(2, &[0, 1], &xfer)],
        );

        let parsed = parse_transaction(&raw, &db).expect("valid SIMD-0385 v1 tx");
        assert!(parsed.versioned);
        assert_eq!(parsed.tx_version, Some(1));
        assert!(parsed.alt_resolved);
        assert_eq!(parsed.signatures, vec![sig]);
        assert_eq!(parsed.signers, vec![alice]);
        assert_eq!(parsed.writable, vec![alice, bob]);
        assert_eq!(parsed.programs, vec![SYSTEM_PROGRAM_ID]);
        assert_eq!(parsed.recent_blockhash, [0xDDu8; 32]);
        assert_eq!(parsed.priority_fee_lamports, 125_000);
        assert_eq!(parsed.compute_unit_limit, Some(200_000));
        assert_eq!(parsed.loaded_accounts_data_size_limit, Some(1_048_576));
        assert_eq!(parsed.heap_size, Some(65_536));
        assert_eq!(parsed.fee, 5_000 + 125_000);

        let fp = try_compute_fast_path(&parsed, &db, 101);
        assert!(!fp.needs_stale_mark);
        let map: HashMap<[u8; 32], StoredAccount> = fp.updates.into_iter().collect();
        assert_eq!(map[&alice].lamports, 20_000_000 - 130_000 - 2_500_000);
        assert_eq!(map[&bob].lamports, 1_000_000 + 2_500_000);

        // Large v1 transaction strictly > 1,232B and <= 4,096B (exact 4,096B boundary!) must parse cleanly.
        let base_overhead = 1 + 3 + 4 + 32 + 2 + 2 * 32 + 4 + 1 + 64; // 175 bytes
        let max_memo_len = MAX_V1_TX_BYTES - base_overhead;
        let large_memo = vec![b'A'; max_memo_len];
        let large_raw = build_v1_tx(
            &[[0x77u8; 64]],
            0,
            1,
            0x00,
            &[alice, MEMO_V2_PROGRAM_ID],
            None,
            None,
            None,
            None,
            &[(1, &[0], &large_memo)],
        );
        assert_eq!(large_raw.len(), MAX_V1_TX_BYTES);
        let parsed_large = parse_transaction(&large_raw, &db).expect("exact 4096B v1 tx");
        assert_eq!(parsed_large.tx_version, Some(1));
        assert_eq!(parsed_large.instructions[0].data.len(), max_memo_len);
        assert_eq!(parsed_large.fee, 5_000);
    }

    #[test]
    fn simd_0385_v1_rejects_oversized_trailing_or_malformed_payloads() {
        let dir = tempdir().unwrap();
        let db = StateDb::open(dir.path(), 64).unwrap();
        db.put_account(&SYSVAR_RENT_ID, &rent_sysvar(2_575)).unwrap();
        let alice = [0x41u8; 32];
        let sig = [0x88u8; 64];

        // 1. > 4,096 bytes rejected
        let too_big_memo = vec![b'B'; 4_000];
        let over_raw = build_v1_tx(
            &[sig],
            0,
            1,
            0x00,
            &[alice, MEMO_V2_PROGRAM_ID],
            None,
            None,
            None,
            None,
            &[(1, &[0], &too_big_memo)],
        );
        assert!(over_raw.len() > MAX_V1_TX_BYTES);
        assert!(parse_v1_transaction(&over_raw).is_none());

        // 2. Trailing extra byte rejected (must have zero trailing bytes)
        let mut with_trailing = build_v1_tx(
            &[sig],
            0,
            1,
            0x00,
            &[alice, MEMO_V2_PROGRAM_ID],
            None,
            None,
            None,
            None,
            &[(1, &[0], b"hi")],
        );
        assert!(parse_v1_transaction(&with_trailing).is_some());
        with_trailing.push(0x00);
        assert!(parse_v1_transaction(&with_trailing).is_none());

        // 3. Truncated signature tail rejected
        let truncated = &with_trailing[..with_trailing.len() - 2];
        assert!(parse_v1_transaction(truncated).is_none());

        // 4. Invalid config_mask bits (bit0 != bit1, or > 0x1f) rejected
        for bad_mask in [0x01u32, 0x02u32, 0x20u32, 0xffff_ffffu32] {
            let mut bad = build_v1_tx(
                &[sig],
                0,
                1,
                0x00,
                &[alice, MEMO_V2_PROGRAM_ID],
                None,
                None,
                None,
                None,
                &[(1, &[0], b"x")],
            );
            bad[4..8].copy_from_slice(&bad_mask.to_le_bytes());
            assert!(
                parse_transaction(&bad, &db).is_none(),
                "config_mask {bad_mask:#x} must be rejected"
            );
        }

        // 5. Zero signers or > 64 keys rejected
        let mut zero_sig = build_v1_tx(
            &[sig],
            0,
            1,
            0x00,
            &[alice, MEMO_V2_PROGRAM_ID],
            None,
            None,
            None,
            None,
            &[],
        );
        zero_sig[1] = 0;
        assert!(parse_v1_transaction(&zero_sig).is_none());

        let too_many_keys: Vec<[u8; 32]> = (0u8..65).map(|i| [i; 32]).collect();
        let over_keys = build_v1_tx(
            &[sig],
            0,
            0,
            0x00,
            &too_many_keys,
            None,
            None,
            None,
            None,
            &[],
        );
        assert!(parse_v1_transaction(&over_keys).is_none());
    }

    #[test]
    fn simd_0385_v1_multi_signer_writability_demotion_and_precompile_fee() {
        let payer = [0x51u8; 32];
        let ro_signer = [0x52u8; 32];
        let rw_other = [0x53u8; 32];
        let custom_prog = [0x54u8; 32];

        // 2 signers (1 readonly signed -> ro_signer), 1 readonly unsigned (ED25519_PROGRAM).
        // custom_prog is marked writable in header (before ro_unsigned) but invoked -> must be demoted!
        let keys = [payer, ro_signer, rw_other, custom_prog, ED25519_PROGRAM];
        let ed25519_ix = [2u8, 0u8]; // 2 precompile signatures
        let raw = build_v1_tx(
            &[[0x11u8; 64], [0x22u8; 64]],
            1,
            1,
            0x03, // priority_fee_lamports only (bits 0 + 1)
            &keys,
            Some(7_500),
            None,
            None,
            None,
            &[(3, &[0, 2], &[9, 8, 7]), (4, &[], &ed25519_ix)],
        );

        let parsed = parse_v1_transaction(&raw).expect("valid multi-signer v1 tx");
        assert_eq!(parsed.num_required_signatures, 2);
        assert_eq!(parsed.signatures.len(), 2);
        assert_eq!(parsed.signers, vec![payer, ro_signer]);
        // Only payer and rw_other remain writable; ro_signer is ro-signed, custom_prog is demoted, ED25519 is reserved.
        assert_eq!(parsed.writable, vec![payer, rw_other]);
        // Base fee: (2 tx sigs + 2 ed25519 sigs) * 5_000 = 20_000 + 7_500 priority = 27_500.
        assert_eq!(parsed.fee, 27_500);
        assert_eq!(parsed.priority_fee_lamports, 7_500);
        assert_eq!(parsed.compute_unit_limit, None);
    }

    #[test]
    fn malformed_transactions_never_panic() {
        let dir = tempdir().unwrap();
        let db = StateDb::open(dir.path(), 64).unwrap();
        db.put_account(&SYSVAR_RENT_ID, &rent_sysvar(2_575)).unwrap();

        let bad_inputs: &[&[u8]] = &[
            &[],
            &[0],
            &[0x80, 0x00],       // non-canonical compact-u16
            &[1, 0, 0, 0],       // truncated signature
            &[0x81, 1, 0, 0, 0], // unsupported version
        ];
        for bytes in bad_inputs {
            assert!(parse_transaction(bytes, &db).is_none());
        }
    }
}
