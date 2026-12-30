//! Zero-RPC Solana snapshot BankFields manifest (`snapshots/<slot>/<slot>`) parser.
//!
//! Extracts frozen per-epoch `VersionedEpochStakes` distributions directly from the
//! bincode-serialized `BankFields` manifest inside a Solana snapshot tar stream without
//! reading any AppendVec account files or querying external RPC nodes.
//!
//! Verified mainnet bincode layout for `versioned_epoch_stakes: HashMap<Epoch, VersionedEpochStakes>`
//! (located near the tail of `snapshots/<slot>/<slot>`, immediately preceding `AccountsLtHash`):
//!
//! ```text
//! map_len: u64 LE (1..=16, typically 5 for [E-3 ..= E+1])
//! Repeated map_len times:
//!   epoch: u64 LE
//!   variant: u32 LE (0 = VersionedEpochStakes::Current)
//!   Stakes<Stake>:
//!     vote_accounts_len: u64 LE (1..=20_000)
//!     Repeated vote_accounts_len times:
//!       vote_pubkey: [u8; 32]
//!       stake: u64 LE
//!       AccountSharedData:
//!         lamports: u64 LE
//!         data_len: u64 LE (<= 1_048_576)
//!         data: [u8; data_len] (VoteStateVersions: u32 tag <= 4, node_pubkey at data[4..36])
//!         owner: [u8; 32]
//!         executable: u8 (0 or 1)
//!         rent_epoch: u64 LE
//!     stake_delegations_len: u64 LE (typically 0 in VersionedEpochStakes)
//!     unused: u64 LE
//!     stakes_epoch: u64 LE
//!     stake_history_len: u64 LE (each entry = 32 bytes)
//!   total_stake: u64 LE                        // Checksum #1 == sum(vote_accounts.stake)
//!   node_id_to_vote_accounts: HashMap<Pubkey, NodeVoteAccounts>:
//!     nodes_len: u64 LE (1..=20_000)
//!     Repeated nodes_len times:
//!       node_pubkey: [u8; 32]
//!       vote_vec_len: u64 LE (1..=256)
//!       vote_pubkeys: [[u8; 32]; vote_vec_len]
//!       node_total_stake: u64 LE               // Checksum #2: sum(node_total_stake) == total_stake
//!   epoch_authorized_voters: HashMap<Pubkey, Pubkey>:
//!     auth_len: u64 LE (0..=20_000)
//!     entries: [(vote_pubkey: [u8; 32], authorized_voter: [u8; 32]); auth_len]
//! ```

use crate::schedule::{sort_stakes, sort_vote_stakes};
use anyhow::{bail, Context, Result};
use serde::{Deserialize, Serialize};
use std::cmp::Reverse;
use std::collections::{HashMap, HashSet};
use std::io::Read;
use tar::Archive;

/// Maximum uncompressed `snapshots/<slot>/<slot>` manifest size read into memory (512 MiB).
pub const MAX_MANIFEST_BYTES: usize = 512 * 1024 * 1024;

/// Tail window scanned first for `VersionedEpochStakes` (typically resides in the final 15-20 MiB).
const TAIL_SCAN_WINDOW_BYTES: usize = 48 * 1024 * 1024;

/// Minimum plausible serialized size of a 1-epoch, 1-vote-account, 1-node `VersionedEpochStakes` map.
const MIN_MAP_BYTES: usize = 261;

/// Minimum serialized size of one `(Pubkey, (u64, AccountSharedData))` entry with empty data.
const MIN_VOTE_ACCOUNT_RECORD_BYTES: usize = 97;

/// Minimum serialized size of one `(Pubkey, NodeVoteAccounts)` entry with one vote pubkey.
const MIN_NODE_RECORD_BYTES: usize = 80;

const MAX_EPOCH_MAP_LEN: usize = 16;
const DEFAULT_MIN_EPOCH: u64 = 100;
const MAX_EPOCH: u64 = 1_000_000;
const MAX_VOTE_ACCOUNTS: usize = 20_000;
const MAX_VOTE_ACCOUNT_DATA_LEN: usize = 1_048_576;
const MAX_VOTE_STATE_VERSION_TAG: u32 = 4;
const MAX_STAKE_DELEGATIONS: u64 = 5_000_000;
const MAX_STAKE_HISTORY_ENTRIES: usize = 4_096;
const STAKE_HISTORY_ENTRY_BYTES: usize = 32;
const MAX_NODE_ACCOUNTS: usize = 20_000;
const MAX_VOTES_PER_NODE: usize = 256;
const MAX_AUTHORIZED_VOTERS: usize = 20_000;
const AUTHORIZED_VOTER_ENTRY_BYTES: usize = 64;
const FALLBACK_CANDIDATE_BATCH_CAP: usize = 4_096;

/// Candidate byte strides for optional non-empty `stake_delegations: HashMap<Pubkey, Stake>`:
/// - `105`: `pubkey(32) + Delegation(64) + credits_observed(8) + StakeFlags(1)`
/// - `104`: `pubkey(32) + Delegation(64) + credits_observed(8)`
/// - `96`:  `pubkey(32) + Delegation(64)`
const STAKE_DELEGATION_ENTRY_STRIDES: [usize; 3] = [105, 104, 96];

/// Number of `u16` lanes in a SIMD-0215 `AccountsLtHash` (`1,024 * 2 = 2,048` bytes).
pub const ACCOUNTS_LTHASH_ELEMENTS: usize = 1_024;

/// Serialized byte length of a raw SIMD-0215 `AccountsLtHash`.
pub const ACCOUNTS_LTHASH_BYTES: usize = ACCOUNTS_LTHASH_ELEMENTS * 2;

/// Locked `BBLS` v1 binary Alpenglow Votor epoch validator set magic bytes.
pub const BBLS_MAGIC: &[u8; 4] = b"BBLS";

/// Locked `BBLS` v1 protocol version.
pub const BBLS_VERSION: u8 = 1;

/// `BBLS` v1 header byte length (`"BBLS"[4] | ver[1] | epoch[8] | count[4]`).
pub const BBLS_HEADER_LEN: usize = 17;

/// `BBLS` v1 per-validator record byte length (`vote32 | node32 | stake8 | bls48`).
pub const BBLS_RECORD_LEN: usize = 120;

/// One active validator carrying a valid 48-byte `VoteStateV4` compressed BLS12-381 public key,
/// ordered in SIMD-0357 stake-rank order (`stake DESC, bls_pubkey ASC`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EpochBlsValidator {
    pub vote_pubkey: [u8; 32],
    pub node_pubkey: [u8; 32],
    pub stake: u64,
    pub bls_pubkey: [u8; 48],
}

/// Complete Alpenglow Votor BLS validator set and deterministic SHA-256 Merkle root for one epoch.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EpochBlsSet {
    pub epoch: u64,
    pub total_stake: u64,
    pub bls_stake: u64,
    pub total_validators: usize,
    pub validators: Vec<EpochBlsValidator>,
    pub epoch_validator_set_root: [u8; 32],
}

impl EpochBlsSet {
    /// Puts the validators into the order in which the chain numbers them, as Agave does it
    /// (`BLSPubkeyToRankMap::new` in `runtime/src/epoch_stakes.rs`): the highest stake first, then the smaller
    /// compressed BLS key. That number is the bit of a validator in the certificates. Of the staked validators with a
    /// BLS key nobody gets one whose key or node occurs twice among them.
    pub fn new(
        epoch: u64,
        total_stake: u64,
        total_validators: usize,
        mut validators: Vec<EpochBlsValidator>,
    ) -> Self {
        // The same vote account twice in the list is one validator.
        validators.sort_unstable_by_key(|v| (v.vote_pubkey, Reverse(v.stake)));
        validators.dedup_by_key(|v| v.vote_pubkey);

        let mut keys: HashMap<[u8; 48], usize> = HashMap::with_capacity(validators.len());
        let mut nodes: HashMap<[u8; 32], usize> = HashMap::with_capacity(validators.len());
        for v in &validators {
            *keys.entry(v.bls_pubkey).or_default() += 1;
            *nodes.entry(v.node_pubkey).or_default() += 1;
        }
        validators.retain(|v| keys[&v.bls_pubkey] == 1 && nodes[&v.node_pubkey] == 1);
        validators.sort_unstable_by_key(|v| (Reverse(v.stake), v.bls_pubkey));

        Self {
            epoch,
            total_stake,
            bls_stake: validators.iter().map(|v| v.stake).fold(0, u64::saturating_add),
            total_validators,
            epoch_validator_set_root: compute_epoch_validator_set_root(epoch, &validators),
            validators,
        }
    }
}

/// Computes the deterministic 32-byte SHA-256 Merkle root (`epoch_validator_set_root`) over
/// SIMD-0357 stake-ranked `validators` for `epoch`.
pub fn compute_epoch_validator_set_root(
    epoch: u64,
    validators: &[EpochBlsValidator],
) -> [u8; 32] {
    if validators.is_empty() {
        return crate::proof::sha256_multi(&[b"BLOOD_VOTOR_EMPTY_V1", &epoch.to_le_bytes()]);
    }
    let epoch_le = epoch.to_le_bytes();
    let mut level: Vec<[u8; 32]> = validators
        .iter()
        .enumerate()
        .map(|(rank, v)| {
            crate::proof::sha256_multi(&[
                b"\x00BLOOD_VOTOR_VAL_V1",
                &epoch_le,
                &(rank as u32).to_le_bytes(),
                &v.vote_pubkey,
                &v.node_pubkey,
                &v.stake.to_le_bytes(),
                &v.bls_pubkey,
            ])
        })
        .collect();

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
            above.push(crate::proof::sha256_multi(&[
                b"\x01BLOOD_VOTOR_NODE_V1",
                left,
                right,
            ]));
            i += 2;
        }
        level = above;
    }
    level[0]
}

/// Collects all active validators with valid 48-byte `VoteStateV4` BLS pubkeys from manifest
/// `VoteAccountStake` records, ranks them as the chain does ([`EpochBlsSet::new`]), and computes the
/// deterministic 32-byte `epoch_validator_set_root`.
pub fn collect_epoch_bls_validators(epoch: u64, entries: &[VoteAccountStake]) -> EpochBlsSet {
    let mut total_stake = 0u64;
    let mut total_validators = 0usize;
    let mut validators: Vec<EpochBlsValidator> = Vec::new();

    for entry in entries {
        if entry.stake == 0 || entry.vote_pubkey == [0u8; 32] || entry.node_pubkey == [0u8; 32] {
            continue;
        }
        total_validators += 1;
        total_stake = total_stake.saturating_add(entry.stake);
        if let Some(bls_pubkey) = entry.bls_pubkey {
            if bls_pubkey != [0u8; 48] {
                validators.push(EpochBlsValidator {
                    vote_pubkey: entry.vote_pubkey,
                    node_pubkey: entry.node_pubkey,
                    stake: entry.stake,
                    bls_pubkey,
                });
            }
        }
    }

    EpochBlsSet::new(epoch, total_stake, total_validators, validators)
}

/// Collects active `VoteStateV4` BLS validators directly from mirrored Vote accounts in `StateDb`
/// (`extract_vote_state_v4_bls_pubkey`) joined with computed SIMD-0180 vote stakes.
pub fn collect_epoch_bls_from_vote_accounts(
    epoch: u64,
    vote_stakes: &[([u8; 32], [u8; 32], u64)],
    votes: &[([u8; 32], crate::types::StoredAccount)],
) -> EpochBlsSet {
    let mut bls_by_vote: HashMap<[u8; 32], [u8; 48]> = HashMap::with_capacity(votes.len());
    for (vote_pk, acct) in votes {
        if acct.lamports == 0 {
            continue;
        }
        if let Some(bls) = extract_vote_state_v4_bls_pubkey(&acct.data) {
            bls_by_vote.insert(*vote_pk, bls);
        }
    }

    let entries: Vec<VoteAccountStake> = vote_stakes
        .iter()
        .map(|&(vote_pubkey, node_pubkey, stake)| VoteAccountStake {
            vote_pubkey,
            node_pubkey,
            stake,
            bls_pubkey: bls_by_vote.get(&vote_pubkey).copied(),
        })
        .collect();
    collect_epoch_bls_validators(epoch, &entries)
}

/// Encodes a binary `BBLS` v1 epoch BLS validator frame for `POST {node_url}/internal/votor-epoch`:
/// `"BBLS"[4] | ver[u8=1] | epoch[u64 LE] | count[u32 LE] | count * (vote32 | node32 | stake8 | bls48)`.
pub fn encode_bbls_frame(epoch: u64, validators: &[EpochBlsValidator]) -> Result<Vec<u8>> {
    if validators.len() > MAX_VOTE_ACCOUNTS {
        bail!(
            "BBLS v1 validator count {} exceeds max {MAX_VOTE_ACCOUNTS}",
            validators.len()
        );
    }
    let mut out = Vec::with_capacity(BBLS_HEADER_LEN + validators.len() * BBLS_RECORD_LEN);
    out.extend_from_slice(BBLS_MAGIC);
    out.push(BBLS_VERSION);
    out.extend_from_slice(&epoch.to_le_bytes());
    out.extend_from_slice(&(validators.len() as u32).to_le_bytes());

    for v in validators {
        if v.vote_pubkey == [0u8; 32] || v.node_pubkey == [0u8; 32] {
            bail!("BBLS v1 validator pubkeys must be non-zero");
        }
        if v.stake == 0 {
            bail!("BBLS v1 validator stake must be positive");
        }
        if v.bls_pubkey == [0u8; 48] {
            bail!("BBLS v1 validator BLS pubkey must be non-zero");
        }
        out.extend_from_slice(&v.vote_pubkey);
        out.extend_from_slice(&v.node_pubkey);
        out.extend_from_slice(&v.stake.to_le_bytes());
        out.extend_from_slice(&v.bls_pubkey);
    }
    Ok(out)
}

/// Decodes a binary `BBLS` v1 frame back into `(epoch, Vec<EpochBlsValidator>)`.
#[allow(dead_code)]
pub fn decode_bbls_frame(buf: &[u8]) -> Result<(u64, Vec<EpochBlsValidator>)> {
    if buf.len() < BBLS_HEADER_LEN {
        bail!("BBLS v1 frame truncated: {} < {BBLS_HEADER_LEN}", buf.len());
    }
    if &buf[0..4] != BBLS_MAGIC {
        bail!("invalid BBLS magic");
    }
    if buf[4] != BBLS_VERSION {
        bail!("unsupported BBLS version: {}", buf[4]);
    }
    let epoch = u64::from_le_bytes(buf[5..13].try_into().unwrap());
    let count = u32::from_le_bytes(buf[13..17].try_into().unwrap()) as usize;
    let expected = BBLS_HEADER_LEN
        .checked_add(
            count
                .checked_mul(BBLS_RECORD_LEN)
                .ok_or_else(|| anyhow::anyhow!("BBLS record length overflow"))?,
        )
        .ok_or_else(|| anyhow::anyhow!("BBLS frame length overflow"))?;
    if buf.len() != expected {
        bail!("BBLS v1 length mismatch: got {}, expected {expected}", buf.len());
    }
    let mut out = Vec::with_capacity(count);
    let mut pos = BBLS_HEADER_LEN;
    for _ in 0..count {
        let mut vote_pubkey = [0u8; 32];
        let mut node_pubkey = [0u8; 32];
        let mut bls_pubkey = [0u8; 48];
        vote_pubkey.copy_from_slice(&buf[pos..pos + 32]);
        node_pubkey.copy_from_slice(&buf[pos + 32..pos + 64]);
        let stake = u64::from_le_bytes(buf[pos + 64..pos + 72].try_into().unwrap());
        bls_pubkey.copy_from_slice(&buf[pos + 72..pos + 120]);
        pos += BBLS_RECORD_LEN;
        out.push(EpochBlsValidator {
            vote_pubkey,
            node_pubkey,
            stake,
            bls_pubkey,
        });
    }
    Ok((epoch, out))
}

/// Parsed validator vote-account stake entry from `VersionedEpochStakes`, carrying optional
/// Alpenglow SIMD-0185 / SIMD-0387 compressed BLS12-381 public key extracted from `VoteStateV4`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VoteAccountStake {
    pub vote_pubkey: [u8; 32],
    pub node_pubkey: [u8; 32],
    pub stake: u64,
    pub bls_pubkey: Option<[u8; 48]>,
}

/// Inflation governor and timing parameters extracted from the snapshot `BankFields`
/// header (`snapshots/<slot>/<slot>`) and persisted into `StateDb` (`put_bank_inflation`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct BankInflationConfig {
    pub initial: f64,
    pub terminal: f64,
    pub taper: f64,
    pub foundation: f64,
    pub foundation_term: f64,
    pub slots_per_year: f64,
    /// Optional inflation activation slot (e.g. mainnet `full_inflation::mainnet::certusone::enable`
    /// at slot 64_800_004 / epoch 150) if recorded alongside the config.
    #[serde(default)]
    pub inflation_start_slot: Option<u64>,
}

/// Core Bank economic and timing metadata extracted from the bincode prefix of
/// `snapshots/<slot>/<slot>` (`DeserializableVersionedBank`).
#[derive(Debug, Clone, PartialEq)]
pub struct ManifestBankHeader {
    pub slot: u64,
    pub parent_slot: u64,
    pub epoch: u64,
    pub block_height: u64,
    /// All transactions since genesis, those of this bank included.
    pub transaction_count: u64,
    pub capitalization: u64,
    pub slots_per_year: f64,
    pub inflation: BankInflationConfig,
}

/// Serializes [`BankInflationConfig`] as compact UTF-8 JSON bytes for `StateDb::put_bank_inflation`.
pub fn encode_bank_inflation_json(cfg: &BankInflationConfig) -> Result<Vec<u8>> {
    serde_json::to_vec(cfg).context("failed to encode BankInflationConfig JSON")
}

/// Deserializes [`BankInflationConfig`] from JSON bytes stored via `StateDb::put_bank_inflation`.
pub fn decode_bank_inflation_json(bytes: &[u8]) -> Result<BankInflationConfig> {
    let cfg: BankInflationConfig =
        serde_json::from_slice(bytes).context("failed to decode BankInflationConfig JSON")?;
    if !cfg.initial.is_finite()
        || !cfg.terminal.is_finite()
        || !cfg.taper.is_finite()
        || !cfg.foundation.is_finite()
        || !cfg.foundation_term.is_finite()
        || !cfg.slots_per_year.is_finite()
        || cfg.slots_per_year <= 0.0
    {
        bail!("invalid non-finite or non-positive BankInflationConfig fields");
    }
    Ok(cfg)
}

/// Frozen per-epoch stake distribution extracted from a Solana snapshot BankFields manifest.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ManifestEpochStakes {
    pub epoch: u64,
    pub total_stake: u64,
    /// SIMD-0180 entries `(vote_pubkey, node_pubkey, stake_lamports)`, sorted via `sort_vote_stakes`.
    pub vote_stakes: Vec<([u8; 32], [u8; 32], u64)>,
    /// Validator identity entries `(node_pubkey, stake_lamports)`, sorted via `sort_stakes`.
    pub node_stakes: Vec<([u8; 32], u64)>,
    /// Rich SIMD-0180 vote-account stake entries carrying optional `VoteStateV4.bls_pubkey_compressed`.
    pub vote_account_stakes: Vec<VoteAccountStake>,
    /// Optional SIMD-0215 `AccountsLtHash` (`1,024 * u16 = 2,048` bytes) extracted from the manifest
    /// tail following `VersionedEpochStakes`, when present.
    pub accounts_lthash: Option<[u16; 1024]>,
}

/// Bounds-checked little-endian binary reader for unaligned bincode buffers.
#[derive(Clone, Copy)]
struct Cursor<'a> {
    buf: &'a [u8],
    pos: usize,
}

impl<'a> Cursor<'a> {
    #[inline]
    fn new(buf: &'a [u8], pos: usize) -> Self {
        Self { buf, pos }
    }

    #[inline]
    fn remaining(&self) -> usize {
        self.buf.len().saturating_sub(self.pos)
    }

    #[inline]
    fn read_u8(&mut self) -> Option<u8> {
        let byte = *self.buf.get(self.pos)?;
        self.pos += 1;
        Some(byte)
    }

    #[inline]
    fn read_u32_le(&mut self) -> Option<u32> {
        let end = self.pos.checked_add(4)?;
        let bytes = self.buf.get(self.pos..end)?;
        self.pos = end;
        Some(u32::from_le_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]))
    }

    #[inline]
    fn read_u64_le(&mut self) -> Option<u64> {
        let end = self.pos.checked_add(8)?;
        let bytes = self.buf.get(self.pos..end)?;
        self.pos = end;
        Some(u64::from_le_bytes([
            bytes[0], bytes[1], bytes[2], bytes[3], bytes[4], bytes[5], bytes[6], bytes[7],
        ]))
    }

    #[inline]
    fn read_i64_le(&mut self) -> Option<i64> {
        self.read_u64_le().map(|v| v as i64)
    }

    #[inline]
    fn read_u128_le(&mut self) -> Option<u128> {
        let end = self.pos.checked_add(16)?;
        let bytes = self.buf.get(self.pos..end)?;
        self.pos = end;
        let mut arr = [0u8; 16];
        arr.copy_from_slice(bytes);
        Some(u128::from_le_bytes(arr))
    }

    #[inline]
    fn read_f64_le(&mut self) -> Option<f64> {
        self.read_u64_le().map(f64::from_bits)
    }

    #[inline]
    fn read_array32(&mut self) -> Option<[u8; 32]> {
        let end = self.pos.checked_add(32)?;
        let bytes = self.buf.get(self.pos..end)?;
        self.pos = end;
        let mut out = [0u8; 32];
        out.copy_from_slice(bytes);
        Some(out)
    }

    #[inline]
    fn read_slice(&mut self, len: usize) -> Option<&'a [u8]> {
        let end = self.pos.checked_add(len)?;
        let bytes = self.buf.get(self.pos..end)?;
        self.pos = end;
        Some(bytes)
    }

    #[inline]
    fn skip(&mut self, len: usize) -> Option<()> {
        let end = self.pos.checked_add(len)?;
        if end > self.buf.len() {
            return None;
        }
        self.pos = end;
        Some(())
    }
}

struct ParsedEpochMap {
    epochs: Vec<ManifestEpochStakes>,
    end_offset: usize,
}

impl ParsedEpochMap {
    fn contains_epoch(&self, epoch: u64) -> bool {
        self.epochs.iter().any(|entry| entry.epoch == epoch)
    }

    fn rank_key(&self, expected_epoch: Option<u64>) -> (bool, bool, usize, u64, usize) {
        let contains_expected = expected_epoch.is_some_and(|e| self.contains_epoch(e));
        let has_near_expected = expected_epoch.is_some_and(|e| {
            let lo = e.saturating_sub(10);
            let hi = e.saturating_add(2);
            self.epochs
                .iter()
                .any(|entry| entry.epoch >= lo && entry.epoch <= hi)
        });
        let max_epoch = self.epochs.last().map_or(0, |entry| entry.epoch);
        (
            contains_expected,
            has_near_expected,
            self.epochs.len(),
            max_epoch,
            self.end_offset,
        )
    }
}

/// Parses the real Agave `DeserializableVersionedBank` header from the start of
/// `snapshots/<slot>/<slot>`, extracting `capitalization`, `slots_per_year`, and `inflation`
/// with strict multi-field cross-validation (`slot == expected_slot`, `parent_slot < slot`,
/// `rent_collector.epoch == epoch`, `rent_collector.slots_per_year == slots_per_year`, and
/// exact 33-byte equality between `rent_collector.epoch_schedule` and `bank.epoch_schedule`).
pub fn parse_manifest_bank_header(
    buf: &[u8],
    expected_slot: Option<u64>,
) -> Result<ManifestBankHeader> {
    const MAX_BLOCKHASH_AGES: u64 = 10_000;
    const MAX_ANCESTORS: u64 = 2_000_000;
    const MAX_HARD_FORKS: u64 = 10_000;
    const BLOCKHASH_AGE_ENTRY_BYTES: usize = 32 + 8 + 8 + 8; // Hash + FeeCalculator + hash_index + timestamp
    const EPOCH_SCHEDULE_BYTES: usize = 33;

    let mut cur = Cursor::new(buf, 0);

    // 1. BlockhashQueue
    let _last_hash_index = cur
        .read_u64_le()
        .ok_or_else(|| anyhow::anyhow!("truncated BlockhashQueue.last_hash_index"))?;
    let last_hash_tag = cur
        .read_u8()
        .ok_or_else(|| anyhow::anyhow!("truncated BlockhashQueue.last_hash tag"))?;
    match last_hash_tag {
        0 => {}
        1 => {
            cur.skip(32)
                .ok_or_else(|| anyhow::anyhow!("truncated BlockhashQueue.last_hash"))?;
        }
        other => bail!("invalid BlockhashQueue.last_hash Option tag: {other}"),
    }
    let ages_len = cur
        .read_u64_le()
        .ok_or_else(|| anyhow::anyhow!("truncated BlockhashQueue.ages length"))?;
    if ages_len > MAX_BLOCKHASH_AGES {
        bail!("implausible BlockhashQueue.ages length: {ages_len}");
    }
    let ages_bytes = (ages_len as usize)
        .checked_mul(BLOCKHASH_AGE_ENTRY_BYTES)
        .ok_or_else(|| anyhow::anyhow!("BlockhashQueue.ages byte length overflow"))?;
    cur.skip(ages_bytes)
        .ok_or_else(|| anyhow::anyhow!("truncated BlockhashQueue.ages entries"))?;
    let max_age = cur
        .read_u64_le()
        .ok_or_else(|| anyhow::anyhow!("truncated BlockhashQueue.max_age"))?;
    if max_age == 0 || max_age > MAX_BLOCKHASH_AGES {
        bail!("implausible BlockhashQueue.max_age: {max_age}");
    }

    // 2. AncestorsForSerialization: HashMap<Slot, usize>
    let ancestors_len = cur
        .read_u64_le()
        .ok_or_else(|| anyhow::anyhow!("truncated ancestors length"))?;
    if ancestors_len > MAX_ANCESTORS {
        bail!("implausible ancestors length: {ancestors_len}");
    }
    let ancestors_bytes = (ancestors_len as usize)
        .checked_mul(16)
        .ok_or_else(|| anyhow::anyhow!("ancestors byte length overflow"))?;
    cur.skip(ancestors_bytes)
        .ok_or_else(|| anyhow::anyhow!("truncated ancestors entries"))?;

    // 3. hash(32), parent_hash(32), parent_slot(8)
    cur.skip(64)
        .ok_or_else(|| anyhow::anyhow!("truncated bank hash/parent_hash"))?;
    let parent_slot = cur
        .read_u64_le()
        .ok_or_else(|| anyhow::anyhow!("truncated parent_slot"))?;

    // 4. HardForks: Vec<(Slot, usize)>
    let hard_forks_len = cur
        .read_u64_le()
        .ok_or_else(|| anyhow::anyhow!("truncated hard_forks length"))?;
    if hard_forks_len > MAX_HARD_FORKS {
        bail!("implausible hard_forks length: {hard_forks_len}");
    }
    let hard_forks_bytes = (hard_forks_len as usize)
        .checked_mul(16)
        .ok_or_else(|| anyhow::anyhow!("hard_forks byte length overflow"))?;
    cur.skip(hard_forks_bytes)
        .ok_or_else(|| anyhow::anyhow!("truncated hard_forks entries"))?;

    // 5. transaction_count, tick_height, signature_count, capitalization, max_tick_height
    let transaction_count = cur
        .read_u64_le()
        .ok_or_else(|| anyhow::anyhow!("truncated transaction_count"))?;
    let _tick_height = cur
        .read_u64_le()
        .ok_or_else(|| anyhow::anyhow!("truncated tick_height"))?;
    let _signature_count = cur
        .read_u64_le()
        .ok_or_else(|| anyhow::anyhow!("truncated signature_count"))?;
    let capitalization = cur
        .read_u64_le()
        .ok_or_else(|| anyhow::anyhow!("truncated capitalization"))?;
    if capitalization == 0 {
        bail!("bank header capitalization must be non-zero");
    }
    let _max_tick_height = cur
        .read_u64_le()
        .ok_or_else(|| anyhow::anyhow!("truncated max_tick_height"))?;

    // 6. hashes_per_tick: Option<u64>, ticks_per_slot, ns_per_slot, genesis_creation_time, slots_per_year
    let hpt_tag = cur
        .read_u8()
        .ok_or_else(|| anyhow::anyhow!("truncated hashes_per_tick tag"))?;
    match hpt_tag {
        0 => {}
        1 => {
            cur.skip(8)
                .ok_or_else(|| anyhow::anyhow!("truncated hashes_per_tick value"))?;
        }
        other => bail!("invalid hashes_per_tick Option tag: {other}"),
    }
    let ticks_per_slot = cur
        .read_u64_le()
        .ok_or_else(|| anyhow::anyhow!("truncated ticks_per_slot"))?;
    if ticks_per_slot == 0 || ticks_per_slot > 10_000 {
        bail!("implausible ticks_per_slot: {ticks_per_slot}");
    }
    let ns_per_slot = cur
        .read_u128_le()
        .ok_or_else(|| anyhow::anyhow!("truncated ns_per_slot"))?;
    if ns_per_slot == 0 {
        bail!("ns_per_slot must be positive");
    }
    let _genesis_creation_time = cur
        .read_i64_le()
        .ok_or_else(|| anyhow::anyhow!("truncated genesis_creation_time"))?;
    let slots_per_year = cur
        .read_f64_le()
        .ok_or_else(|| anyhow::anyhow!("truncated slots_per_year"))?;
    if !slots_per_year.is_finite() || slots_per_year < 1_000.0 || slots_per_year > 1e12 {
        bail!("implausible slots_per_year: {slots_per_year}");
    }

    let after_spy = cur;

    // Cross-validate across standard Agave layout (`accounts_data_len: u64`, `fee_calculator: u64`)
    // plus forward-compatible variants if either legacy u64 padding slot is omitted.
    for (adl_skip, fc_skip) in [(8usize, 8usize), (8, 0), (0, 8), (0, 0)] {
        let mut probe = after_spy;
        if probe.skip(adl_skip).is_none() {
            continue;
        }
        let Some(slot) = probe.read_u64_le() else {
            continue;
        };
        let Some(epoch) = probe.read_u64_le() else {
            continue;
        };
        let Some(block_height) = probe.read_u64_le() else {
            continue;
        };
        if let Some(exp) = expected_slot {
            if slot != exp {
                continue;
            }
        }
        if slot > 0 && parent_slot >= slot {
            continue;
        }
        if epoch > MAX_EPOCH {
            continue;
        }

        // collector_id(32) + collector_fees(8) + optional fee_calculator
        if probe.skip(32 + 8 + fc_skip).is_none() {
            continue;
        }

        // FeeRateGovernor: 5 * u64 + burn_percent: u8
        if probe.skip(40).is_none() {
            continue;
        }
        let Some(fee_burn_pct) = probe.read_u8() else {
            continue;
        };
        if fee_burn_pct > 100 {
            continue;
        }

        // collected_rent: u64
        if probe.skip(8).is_none() {
            continue;
        }

        // RentCollector: epoch(8) + EpochSchedule(33) + slots_per_year(8) + Rent(17)
        // On Agave 1.x this mirrors `bank.epoch`, `bank.epoch_schedule`, and `slots_per_year`.
        // On Agave 2.x/3.x (post-SIMD-0194), `BankFieldsToSerialize` writes deprecated zeroed
        // defaults for `epoch` and `RentCollector` while `bank.epoch_schedule` remains populated.
        let Some(rc_epoch) = probe.read_u64_le() else {
            continue;
        };
        let Some(rc_es) = probe.read_slice(EPOCH_SCHEDULE_BYTES) else {
            continue;
        };
        let Some(rc_spy) = probe.read_f64_le() else {
            continue;
        };
        // Rent: lamports_per_byte_year(8) + exemption_threshold(f64) + burn_percent(u8)
        let Some(rc_lpby) = probe.read_u64_le() else {
            continue;
        };
        let Some(exemption_threshold) = probe.read_f64_le() else {
            continue;
        };
        let Some(rent_burn_pct) = probe.read_u8() else {
            continue;
        };
        if rent_burn_pct > 100 {
            continue;
        }

        let rc_is_zeroed = rc_epoch == 0
            && rc_es.iter().all(|&b| b == 0)
            && rc_spy == 0.0
            && rc_lpby == 0
            && exemption_threshold == 0.0
            && rent_burn_pct == 0;

        // Bank.epoch_schedule(33) is always populated and self-validating.
        let Some(bank_es) = probe.read_slice(EPOCH_SCHEDULE_BYTES) else {
            continue;
        };
        if bank_es[16] > 1 {
            continue;
        }
        let bank_spe = u64::from_le_bytes(bank_es[0..8].try_into().unwrap());
        if bank_spe < 4 {
            continue;
        }
        if !rc_is_zeroed {
            if rc_epoch != epoch
                || bank_es != rc_es
                || !rc_spy.is_finite()
                || (rc_spy - slots_per_year).abs() > 1e-6
                || !exemption_threshold.is_finite()
                || exemption_threshold <= 0.0
            {
                continue;
            }
        }
        let resolved_epoch = if epoch == 0 && slot >= bank_spe {
            slot / bank_spe
        } else {
            epoch
        };

        // Inflation: 6 * f64 (initial, terminal, taper, foundation, foundation_term, __unused)
        let (
            Some(initial),
            Some(terminal),
            Some(taper),
            Some(foundation),
            Some(foundation_term),
            Some(_unused),
        ) = (
            probe.read_f64_le(),
            probe.read_f64_le(),
            probe.read_f64_le(),
            probe.read_f64_le(),
            probe.read_f64_le(),
            probe.read_f64_le(),
        )
        else {
            continue;
        };

        let inflation_valid = initial.is_finite()
            && terminal.is_finite()
            && taper.is_finite()
            && foundation.is_finite()
            && foundation_term.is_finite()
            && (0.0..=10.0).contains(&initial)
            && (0.0..=10.0).contains(&terminal)
            && (0.0..=1.0).contains(&taper)
            && (0.0..=1.0).contains(&foundation)
            && (0.0..=1_000.0).contains(&foundation_term);
        if !inflation_valid {
            continue;
        }

        return Ok(ManifestBankHeader {
            slot,
            parent_slot,
            epoch: resolved_epoch,
            block_height,
            transaction_count,
            capitalization,
            slots_per_year,
            inflation: BankInflationConfig {
                initial,
                terminal,
                taper,
                foundation,
                foundation_term,
                slots_per_year,
                inflation_start_slot: None,
            },
        });
    }

    bail!(
        "failed to self-validate Agave BankFields header in {} byte manifest (expected_slot={:?})",
        buf.len(),
        expected_slot
    )
}

/// Parses all frozen `VersionedEpochStakes` entries from raw `snapshots/<slot>/<slot>` bytes.
/// Self-validates every epoch with dual exact 0-lamport checksums
/// (`sum(vote_stakes) == total_stake == sum(node_stakes)`).
pub fn parse_manifest_epoch_stakes(
    buf: &[u8],
    expected_epoch: Option<u64>,
) -> Result<Vec<ManifestEpochStakes>> {
    if buf.len() < MIN_MAP_BYTES {
        bail!(
            "snapshot manifest buffer too small ({} bytes; minimum valid map is {} bytes)",
            buf.len(),
            MIN_MAP_BYTES
        );
    }

    let max_start = buf.len() - MIN_MAP_BYTES;
    let tail_start = buf.len().saturating_sub(TAIL_SCAN_WINDOW_BYTES).min(max_start);

    // Fast path: scan the final 48 MiB window first where VersionedEpochStakes resides on mainnet.
    let mut best = scan_range(buf, tail_start, max_start, expected_epoch);

    let satisfied_in_tail = match (&best, expected_epoch) {
        (Some(_), None) => true,
        (Some(found), Some(target)) => found.contains_epoch(target),
        (None, _) => false,
    };

    // Fallback: scan the earlier prefix if the tail did not yield the requested epoch map.
    if !satisfied_in_tail && tail_start > 0 {
        let prefix_end = (tail_start - 1).min(max_start);
        if let Some(prefix_best) = scan_range(buf, 0, prefix_end, expected_epoch) {
            let take_prefix = match &best {
                None => true,
                Some(current) => {
                    prefix_best.rank_key(expected_epoch) > current.rank_key(expected_epoch)
                }
            };
            if take_prefix {
                best = Some(prefix_best);
            }
        }
    }

    match best {
        Some(found) => Ok(found.epochs),
        None => bail!(
            "failed to locate valid VersionedEpochStakes map in {} byte snapshot manifest (expected_epoch={:?})",
            buf.len(),
            expected_epoch
        ),
    }
}

/// Streams a decompressed tar archive until the `snapshots/<slot>/<slot>` BankFields file is read,
/// returning `(manifest_slot, raw_bytes)` immediately without reading any AppendVecs.
pub fn extract_manifest_bytes_from_tar<R: Read>(
    reader: R,
    max_bytes: usize,
) -> Result<(u64, Vec<u8>)> {
    if max_bytes == 0 {
        bail!("max_bytes must be greater than zero");
    }

    let mut archive = Archive::new(reader);
    let entries = archive
        .entries()
        .context("failed to read entries from snapshot tar stream")?;

    for entry_res in entries {
        let mut entry = entry_res.context("failed reading tar entry header")?;
        if !entry.header().entry_type().is_file() {
            continue;
        }

        let path_str = entry
            .path()
            .context("invalid path in snapshot tar entry")?
            .to_string_lossy()
            .into_owned();

        let Some(manifest_slot) = parse_manifest_tar_path(&path_str) else {
            continue;
        };

        let declared_size = entry
            .header()
            .size()
            .with_context(|| format!("failed reading tar size for {path_str}"))?;
        if declared_size == 0 {
            bail!("snapshot manifest {path_str} is empty (0 bytes)");
        }
        if declared_size > max_bytes as u64 {
            bail!(
                "snapshot manifest {path_str} size ({declared_size} bytes) exceeds max_bytes limit ({max_bytes} bytes)"
            );
        }

        let initial_cap = (declared_size as usize)
            .min(max_bytes)
            .min(256 * 1024 * 1024);
        let mut raw_bytes = Vec::with_capacity(initial_cap);
        let read_limit = (max_bytes as u64).saturating_add(1);
        (&mut entry)
            .take(read_limit)
            .read_to_end(&mut raw_bytes)
            .with_context(|| format!("failed reading snapshot manifest {path_str}"))?;

        if raw_bytes.len() > max_bytes {
            bail!(
                "snapshot manifest {path_str} exceeded max_bytes limit ({max_bytes} bytes)"
            );
        }
        if raw_bytes.len() as u64 != declared_size {
            bail!(
                "truncated snapshot manifest {path_str}: read {} of {declared_size} bytes",
                raw_bytes.len()
            );
        }

        // Return immediately before touching any trailing accounts/<slot>.<id> AppendVecs.
        return Ok((manifest_slot, raw_bytes));
    }

    bail!("snapshot tar archive did not contain a snapshots/<slot>/<slot> manifest entry")
}

/// Returns `Some(slot)` if a tar entry path matches `snapshots/<slot>/<slot>`.
pub fn parse_manifest_tar_path(path: &str) -> Option<u64> {
    let normalized = path.replace('\\', "/");
    let mut trimmed = normalized.as_str();
    loop {
        if let Some(rest) = trimmed.strip_prefix("./") {
            trimmed = rest;
        } else if let Some(rest) = trimmed.strip_prefix('/') {
            trimmed = rest;
        } else {
            break;
        }
    }

    let rest = trimmed.strip_prefix("snapshots/")?;
    let (dir_slot, file_name) = rest.split_once('/')?;
    if dir_slot.is_empty()
        || file_name.contains('/')
        || dir_slot != file_name
        || !dir_slot.bytes().all(|b| b.is_ascii_digit())
    {
        return None;
    }

    dir_slot.parse::<u64>().ok()
}

/// Scans unaligned candidate offsets `pos in start_pos..=end_pos` for a valid
/// `HashMap<Epoch, VersionedEpochStakes>` starting at `pos`.
///
/// Every valid header has `first_epoch <= 1_000_000` (bytes `pos+11..pos+16 == [0; 5]`)
/// immediately followed by `variant == 0u32` (bytes `pos+16..pos+20 == [0; 4]`), forming
/// a 9-byte zero run `pos+11..pos+20`. For every byte offset `pos >= 0`, the unique 4-byte
/// aligned offset `w = (pos + 14) & !3` lies strictly inside `pos+11..pos+20` with
/// `w - pos` in `11..=14`. Stepping `w` by 4 bytes covers every unaligned byte offset
/// exactly once while skipping non-zero data and all-zero padding at multi-GB/s speed.
fn scan_range(
    buf: &[u8],
    start_pos: usize,
    end_pos: usize,
    expected_epoch: Option<u64>,
) -> Option<ParsedEpochMap> {
    if start_pos > end_pos || end_pos + MIN_MAP_BYTES > buf.len() {
        return None;
    }

    let min_epoch = expected_epoch.map_or(DEFAULT_MIN_EPOCH, |e| {
        e.saturating_sub(10).min(DEFAULT_MIN_EPOCH)
    });
    let priority_bounds = expected_epoch.map(|e| (e.saturating_sub(10), e.saturating_add(2)));

    let w_start = (start_pos + 14) & !3;
    let w_end = (end_pos + 14) & !3;

    let mut best: Option<ParsedEpochMap> = None;
    let mut fallback_candidates: Vec<usize> = Vec::new();

    let mut w = w_start;
    while w <= w_end {
        // Every valid header has buf[w..w+4] == [0, 0, 0, 0] inside the 9-byte zero run.
        if buf[w..w + 4] == [0u8; 4] {
            // Fast skip for all-zero padding regions: if all 4 candidate map_len low bytes are 0,
            // none of pos in (w-14..=w-11) can have map_len in 1..=16.
            let skip_zero_prefix = w >= 14 && buf[w - 14..w - 10] == [0u8; 4];
            if !skip_zero_prefix {
                for shift in (11usize..=14).rev() {
                    if w < shift {
                        continue;
                    }
                    let pos = w - shift;
                    if pos < start_pos || pos > end_pos {
                        continue;
                    }

                    let Some(first_epoch) = quick_header_check(buf, pos, min_epoch) else {
                        continue;
                    };

                    let is_priority = priority_bounds
                        .map_or(true, |(lo, hi)| first_epoch >= lo && first_epoch <= hi);

                    if is_priority {
                        if let Some(parsed) = try_parse_epoch_stakes_map(buf, pos, min_epoch) {
                            update_best(&mut best, parsed, expected_epoch);
                        }
                    } else if !has_exact_expected(&best, expected_epoch) {
                        fallback_candidates.push(pos);
                        if fallback_candidates.len() >= FALLBACK_CANDIDATE_BATCH_CAP {
                            for &cand in &fallback_candidates {
                                if let Some(parsed) =
                                    try_parse_epoch_stakes_map(buf, cand, min_epoch)
                                {
                                    update_best(&mut best, parsed, expected_epoch);
                                }
                            }
                            fallback_candidates.clear();
                        }
                    }
                }
            }
        }
        w += 4;
    }

    if !has_exact_expected(&best, expected_epoch) {
        for cand in fallback_candidates {
            if let Some(parsed) = try_parse_epoch_stakes_map(buf, cand, min_epoch) {
                update_best(&mut best, parsed, expected_epoch);
            }
        }
    }

    best
}

#[inline]
fn has_exact_expected(best: &Option<ParsedEpochMap>, expected_epoch: Option<u64>) -> bool {
    match (best, expected_epoch) {
        (Some(found), Some(target)) => found.contains_epoch(target),
        _ => false,
    }
}

#[inline]
fn update_best(
    best: &mut Option<ParsedEpochMap>,
    candidate: ParsedEpochMap,
    expected_epoch: Option<u64>,
) {
    let replace = match best {
        None => true,
        Some(current) => candidate.rank_key(expected_epoch) > current.rank_key(expected_epoch),
    };
    if replace {
        *best = Some(candidate);
    }
}

/// Performs a zero-allocation O(1) header + first-vote-account sanity check at `pos`,
/// returning `Some(first_epoch)` on match.
#[inline]
fn quick_header_check(buf: &[u8], pos: usize, min_epoch: u64) -> Option<u64> {
    let map_len = buf[pos];
    if map_len == 0 || map_len as usize > MAX_EPOCH_MAP_LEN {
        return None;
    }
    if buf[pos + 1..pos + 8] != [0u8; 7] {
        return None;
    }
    if buf[pos + 16..pos + 20] != [0u8; 4] {
        return None;
    }
    if buf[pos + 22..pos + 28] != [0u8; 6] {
        return None;
    }

    let first_epoch = u64::from_le_bytes([
        buf[pos + 8],
        buf[pos + 9],
        buf[pos + 10],
        buf[pos + 11],
        buf[pos + 12],
        buf[pos + 13],
        buf[pos + 14],
        buf[pos + 15],
    ]);
    if first_epoch < min_epoch || first_epoch > MAX_EPOCH {
        return None;
    }

    let vote_accounts_len = u64::from_le_bytes([
        buf[pos + 20],
        buf[pos + 21],
        buf[pos + 22],
        buf[pos + 23],
        buf[pos + 24],
        buf[pos + 25],
        buf[pos + 26],
        buf[pos + 27],
    ]);
    if vote_accounts_len == 0 || vote_accounts_len as usize > MAX_VOTE_ACCOUNTS {
        return None;
    }

    // Zero-allocation sanity check on vote account #0 before allocating any Vec/HashSet:
    // layout at pos+28: vote_pubkey(32) + stake(8) + lamports(8) + data_len(8) + data(data_len)
    //                   + owner(32) + executable(1) + rent_epoch(8).
    let remaining = buf.len() - (pos + 28);
    let min_needed = (vote_accounts_len as usize).checked_mul(MIN_VOTE_ACCOUNT_RECORD_BYTES)?;
    if remaining < min_needed {
        return None;
    }

    let data_len_u64 = u64::from_le_bytes([
        buf[pos + 76],
        buf[pos + 77],
        buf[pos + 78],
        buf[pos + 79],
        buf[pos + 80],
        buf[pos + 81],
        buf[pos + 82],
        buf[pos + 83],
    ]);
    if data_len_u64 > MAX_VOTE_ACCOUNT_DATA_LEN as u64 {
        return None;
    }
    let data_len = data_len_u64 as usize;
    let data_start = pos + 84;
    let exec_offset = data_start.checked_add(data_len)?.checked_add(32)?;
    let entry_end = exec_offset.checked_add(9)?;
    if entry_end > buf.len() {
        return None;
    }
    if buf[exec_offset] > 1 {
        return None;
    }
    if data_len >= 36 {
        let tag = u32::from_le_bytes([
            buf[data_start],
            buf[data_start + 1],
            buf[data_start + 2],
            buf[data_start + 3],
        ]);
        if tag > MAX_VOTE_STATE_VERSION_TAG {
            return None;
        }
    }

    Some(first_epoch)
}

/// Strictly parses an entire `HashMap<Epoch, VersionedEpochStakes>` starting at `start`.
fn try_parse_epoch_stakes_map(
    buf: &[u8],
    start: usize,
    min_epoch: u64,
) -> Option<ParsedEpochMap> {
    let mut cur = Cursor::new(buf, start);

    let map_len_u64 = cur.read_u64_le()?;
    if map_len_u64 == 0 || map_len_u64 as usize > MAX_EPOCH_MAP_LEN {
        return None;
    }
    let map_len = map_len_u64 as usize;

    let mut epochs = Vec::with_capacity(map_len);
    let mut seen_epochs = HashSet::with_capacity(map_len);

    for _ in 0..map_len {
        let epoch = cur.read_u64_le()?;
        if epoch < min_epoch || epoch > MAX_EPOCH || !seen_epochs.insert(epoch) {
            return None;
        }

        let variant = cur.read_u32_le()?;
        if variant != 0 {
            return None;
        }

        let vote_accounts_len_u64 = cur.read_u64_le()?;
        if vote_accounts_len_u64 == 0 || vote_accounts_len_u64 as usize > MAX_VOTE_ACCOUNTS {
            return None;
        }
        let vote_accounts_len = vote_accounts_len_u64 as usize;
        if cur.remaining() < vote_accounts_len.checked_mul(MIN_VOTE_ACCOUNT_RECORD_BYTES)? {
            return None;
        }

        let mut raw_votes: Vec<([u8; 32], u64, Option<[u8; 32]>, Option<[u8; 48]>)> =
            Vec::with_capacity(vote_accounts_len);
        let mut seen_vote_keys: HashSet<[u8; 32]> = HashSet::with_capacity(vote_accounts_len);
        let mut vote_stake_sum: u64 = 0;

        for _ in 0..vote_accounts_len {
            let vote_pubkey = cur.read_array32()?;
            if !seen_vote_keys.insert(vote_pubkey) {
                return None;
            }
            let stake = cur.read_u64_le()?;
            vote_stake_sum = vote_stake_sum.checked_add(stake)?;

            // AccountSharedData
            let _lamports = cur.read_u64_le()?;
            let data_len_u64 = cur.read_u64_le()?;
            if data_len_u64 as usize > MAX_VOTE_ACCOUNT_DATA_LEN {
                return None;
            }
            let data = cur.read_slice(data_len_u64 as usize)?;
            let data_node_pubkey = extract_vote_state_node_pubkey(data)?;
            let bls_pubkey = extract_vote_state_v4_bls_pubkey(data);

            let _owner = cur.read_array32()?;
            let executable = cur.read_u8()?;
            if executable > 1 {
                return None;
            }
            let _rent_epoch = cur.read_u64_le()?;

            raw_votes.push((vote_pubkey, stake, data_node_pubkey, bls_pubkey));
        }

        if vote_stake_sum == 0 {
            return None;
        }

        let stake_delegations_len = cur.read_u64_le()?;
        if stake_delegations_len > MAX_STAKE_DELEGATIONS {
            return None;
        }

        let parsed_epoch = if stake_delegations_len == 0 {
            parse_epoch_stakes_tail(&mut cur, epoch, vote_stake_sum, &raw_votes)?
        } else {
            let mut matched = None;
            for stride in STAKE_DELEGATION_ENTRY_STRIDES {
                let Some(skip_bytes) = (stake_delegations_len as usize).checked_mul(stride) else {
                    continue;
                };
                let mut probe = cur;
                if probe.skip(skip_bytes).is_none() {
                    continue;
                }
                if let Some(ep) =
                    parse_epoch_stakes_tail(&mut probe, epoch, vote_stake_sum, &raw_votes)
                {
                    cur = probe;
                    matched = Some(ep);
                    break;
                }
            }
            matched?
        };

        epochs.push(parsed_epoch);
    }

    epochs.sort_by_key(|entry| entry.epoch);

    let accounts_lthash = parse_accounts_lthash_tail(&buf[cur.pos..]);
    if let Some(lt) = accounts_lthash {
        for entry in &mut epochs {
            entry.accounts_lthash = Some(lt);
        }
    }

    Some(ParsedEpochMap {
        epochs,
        end_offset: cur.pos,
    })
}

/// Extracts `VoteStateV4.bls_pubkey_compressed` (`Option<[u8; 48]>`) at exact SIMD-0185 / SIMD-0387
/// offset `144..193` (`data[144]` = bincode Option tag, `data[145..193]` = 48-byte G1 key).
///
/// Always non-fatal: returns `None` for older VoteState versions (`tag != 3`), `Option::None`,
/// shorter buffers, or all-zero keys so legacy/synthetic vote accounts never fail parsing.
#[inline]
pub fn extract_vote_state_v4_bls_pubkey(data: &[u8]) -> Option<[u8; 48]> {
    if data.len() < 193 {
        return None;
    }
    let tag = u32::from_le_bytes([data[0], data[1], data[2], data[3]]);
    if tag != 3 {
        return None;
    }
    if data[144] != 1 {
        return None;
    }
    let mut bls = [0u8; 48];
    bls.copy_from_slice(&data[145..193]);
    (bls != [0u8; 48]).then_some(bls)
}

/// Parses a 2,048-byte SIMD-0215 `AccountsLtHash` (`[u16; 1024]` LE) from the manifest tail
/// following `VersionedEpochStakes`.
///
/// Supports:
/// - Exact raw 2,048-byte `AccountsLtHash` slice (`buf.len() == 2048`),
/// - Agave bincode `Option::Some(SerdeAccountsLtHash)` (`buf[0] == 1` followed by 2,048 bytes and
///   optional trailing extra fields),
/// - Preceding `Option::None` followed by `Option::Some(SerdeAccountsLtHash)` (`buf[0..2] == [0, 1]`).
///
/// Non-fatal: returns `None` when absent, truncated, or untagged.
pub fn parse_accounts_lthash_tail(buf: &[u8]) -> Option<[u16; 1024]> {
    let payload = if buf.len() == ACCOUNTS_LTHASH_BYTES {
        buf
    } else if buf.len() >= 1 + ACCOUNTS_LTHASH_BYTES && buf[0] == 1 {
        &buf[1..1 + ACCOUNTS_LTHASH_BYTES]
    } else if buf.len() >= 2 + ACCOUNTS_LTHASH_BYTES && buf[0] == 0 && buf[1] == 1 {
        &buf[2..2 + ACCOUNTS_LTHASH_BYTES]
    } else {
        return None;
    };

    let mut out = [0u16; ACCOUNTS_LTHASH_ELEMENTS];
    for (dst, chunk) in out.iter_mut().zip(payload.chunks_exact(2)) {
        *dst = u16::from_le_bytes([chunk[0], chunk[1]]);
    }
    Some(out)
}

/// Computes the exact SIMD-0215 `LtHash::checksum` (BLAKE3-256 over the 2,048 little-endian bytes
/// of `lt`) in pure Rust with zero external crate dependencies.
pub fn lthash_checksum(lt: &[u16; 1024]) -> [u8; 32] {
    const IV: [u32; 8] = [
        0x6A09_E667,
        0xBB67_AE85,
        0x3C6E_F372,
        0xA54F_F53A,
        0x510E_527F,
        0x9B05_688C,
        0x1F83_D9AB,
        0x5BE0_CD19,
    ];
    const MSG_PERM: [usize; 16] = [2, 6, 3, 10, 7, 0, 4, 13, 1, 11, 12, 5, 9, 14, 15, 8];
    const CHUNK_START: u32 = 1 << 0;
    const CHUNK_END: u32 = 1 << 1;
    const PARENT: u32 = 1 << 2;
    const ROOT: u32 = 1 << 3;

    #[inline]
    fn g(s: &mut [u32; 16], a: usize, b: usize, c: usize, d: usize, mx: u32, my: u32) {
        s[a] = s[a].wrapping_add(s[b]).wrapping_add(mx);
        s[d] = (s[d] ^ s[a]).rotate_right(16);
        s[c] = s[c].wrapping_add(s[d]);
        s[b] = (s[b] ^ s[c]).rotate_right(12);
        s[a] = s[a].wrapping_add(s[b]).wrapping_add(my);
        s[d] = (s[d] ^ s[a]).rotate_right(8);
        s[c] = s[c].wrapping_add(s[d]);
        s[b] = (s[b] ^ s[c]).rotate_right(7);
    }

    #[inline]
    fn round(s: &mut [u32; 16], m: &[u32; 16]) {
        g(s, 0, 4, 8, 12, m[0], m[1]);
        g(s, 1, 5, 9, 13, m[2], m[3]);
        g(s, 2, 6, 10, 14, m[4], m[5]);
        g(s, 3, 7, 11, 15, m[6], m[7]);
        g(s, 0, 5, 10, 15, m[8], m[9]);
        g(s, 1, 6, 11, 12, m[10], m[11]);
        g(s, 2, 7, 8, 13, m[12], m[13]);
        g(s, 3, 4, 9, 14, m[14], m[15]);
    }

    fn compress(
        cv: &[u32; 8],
        block_words: &[u32; 16],
        counter: u64,
        block_len: u32,
        flags: u32,
    ) -> [u32; 8] {
        let mut s = [
            cv[0],
            cv[1],
            cv[2],
            cv[3],
            cv[4],
            cv[5],
            cv[6],
            cv[7],
            IV[0],
            IV[1],
            IV[2],
            IV[3],
            counter as u32,
            (counter >> 32) as u32,
            block_len,
            flags,
        ];
        let mut m = *block_words;
        for r in 0..7 {
            round(&mut s, &m);
            if r < 6 {
                let prev = m;
                for i in 0..16 {
                    m[i] = prev[MSG_PERM[i]];
                }
            }
        }
        let mut out = [0u32; 8];
        for i in 0..8 {
            out[i] = s[i] ^ s[i + 8];
        }
        out
    }

    // 2,048 bytes = exactly 2 BLAKE3 chunks of 1,024 bytes (16 blocks of 64 bytes = 32 u16 lanes each).
    let chunk_cv = |chunk_idx: usize| -> [u32; 8] {
        let mut cv = IV;
        let base_lane = chunk_idx * 512;
        for block_idx in 0..16 {
            let lane_off = base_lane + block_idx * 32;
            let mut words = [0u32; 16];
            for w in 0..16 {
                let lo = lt[lane_off + w * 2] as u32;
                let hi = lt[lane_off + w * 2 + 1] as u32;
                words[w] = lo | (hi << 16);
            }
            let flags = match block_idx {
                0 => CHUNK_START,
                15 => CHUNK_END,
                _ => 0,
            };
            cv = compress(&cv, &words, chunk_idx as u64, 64, flags);
        }
        cv
    };

    let cv0 = chunk_cv(0);
    let cv1 = chunk_cv(1);
    let mut parent_block = [0u32; 16];
    parent_block[0..8].copy_from_slice(&cv0);
    parent_block[8..16].copy_from_slice(&cv1);
    let root = compress(&IV, &parent_block, 0, 64, PARENT | ROOT);

    let mut digest = [0u8; 32];
    for (i, word) in root.iter().enumerate() {
        digest[i * 4..i * 4 + 4].copy_from_slice(&word.to_le_bytes());
    }
    digest
}

/// Validates and extracts `node_pubkey` at `data[4..36]` from `VoteStateVersions` bytes.
/// Returns `None` if `data` has a corrupt `VoteStateVersions` tag (`> 4`).
#[inline]
fn extract_vote_state_node_pubkey(data: &[u8]) -> Option<Option<[u8; 32]>> {
    if data.len() < 36 {
        return Some(None);
    }
    let tag = u32::from_le_bytes([data[0], data[1], data[2], data[3]]);
    if tag > MAX_VOTE_STATE_VERSION_TAG {
        return None;
    }
    let mut node_pubkey = [0u8; 32];
    node_pubkey.copy_from_slice(&data[4..36]);
    Some((node_pubkey != [0u8; 32]).then_some(node_pubkey))
}

/// Parses the post-`stake_delegations` tail of one `VersionedEpochStakes::Current` entry
/// and enforces both exact 0-lamport stake checksums.
fn parse_epoch_stakes_tail(
    cur: &mut Cursor<'_>,
    epoch: u64,
    vote_stake_sum: u64,
    raw_votes: &[([u8; 32], u64, Option<[u8; 32]>, Option<[u8; 48]>)],
) -> Option<ManifestEpochStakes> {
    let _unused = cur.read_u64_le()?;
    let stakes_epoch = cur.read_u64_le()?;
    if stakes_epoch > MAX_EPOCH {
        return None;
    }

    let stake_history_len_u64 = cur.read_u64_le()?;
    if stake_history_len_u64 as usize > MAX_STAKE_HISTORY_ENTRIES {
        return None;
    }
    let history_bytes = (stake_history_len_u64 as usize).checked_mul(STAKE_HISTORY_ENTRY_BYTES)?;
    cur.skip(history_bytes)?;

    // STRICT CHECKSUM #1: exact 0-lamport match against sum(vote_accounts.stake).
    let total_stake = cur.read_u64_le()?;
    if total_stake != vote_stake_sum {
        return None;
    }

    // node_id_to_vote_accounts: HashMap<Pubkey, NodeVoteAccounts>
    let nodes_len_u64 = cur.read_u64_le()?;
    if nodes_len_u64 == 0 || nodes_len_u64 as usize > MAX_NODE_ACCOUNTS {
        return None;
    }
    let nodes_len = nodes_len_u64 as usize;
    if cur.remaining() < nodes_len.checked_mul(MIN_NODE_RECORD_BYTES)? {
        return None;
    }

    let mut node_stakes: Vec<([u8; 32], u64)> = Vec::with_capacity(nodes_len);
    let mut seen_nodes: HashSet<[u8; 32]> = HashSet::with_capacity(nodes_len);
    let mut vote_to_node: HashMap<[u8; 32], [u8; 32]> = HashMap::with_capacity(raw_votes.len());
    let mut node_stake_sum: u64 = 0;

    for _ in 0..nodes_len {
        let node_pubkey = cur.read_array32()?;
        if !seen_nodes.insert(node_pubkey) {
            return None;
        }

        let vote_vec_len_u64 = cur.read_u64_le()?;
        if vote_vec_len_u64 == 0 || vote_vec_len_u64 as usize > MAX_VOTES_PER_NODE {
            return None;
        }
        let vote_vec_len = vote_vec_len_u64 as usize;
        if cur.remaining() < vote_vec_len.checked_mul(32)?.checked_add(8)? {
            return None;
        }

        for _ in 0..vote_vec_len {
            let vote_pk = cur.read_array32()?;
            vote_to_node.insert(vote_pk, node_pubkey);
        }

        let node_total_stake = cur.read_u64_le()?;
        node_stake_sum = node_stake_sum.checked_add(node_total_stake)?;
        if node_total_stake > 0 {
            if node_pubkey == [0u8; 32] {
                return None;
            }
            node_stakes.push((node_pubkey, node_total_stake));
        }
    }

    // STRICT CHECKSUM #2: exact 0-lamport match against sum(node_total_stake).
    if node_stake_sum != total_stake {
        return None;
    }

    // epoch_authorized_voters: HashMap<Pubkey, Pubkey>
    let auth_len_u64 = cur.read_u64_le()?;
    if auth_len_u64 as usize > MAX_AUTHORIZED_VOTERS {
        return None;
    }
    let auth_bytes = (auth_len_u64 as usize).checked_mul(AUTHORIZED_VOTER_ENTRY_BYTES)?;
    cur.skip(auth_bytes)?;

    // Build sorted SIMD-0180 vote_stakes and identity-keyed node_stakes, filtering out stake == 0.
    let mut vote_stakes: Vec<([u8; 32], [u8; 32], u64)> = Vec::with_capacity(raw_votes.len());
    let mut vote_bls: HashMap<[u8; 32], [u8; 48]> = HashMap::new();
    let mut active_vote_sum: u64 = 0;

    for &(vote_pubkey, stake, data_node_pubkey, bls_pubkey) in raw_votes {
        if stake == 0 {
            continue;
        }
        if vote_pubkey == [0u8; 32] {
            return None;
        }
        let node_pubkey = vote_to_node
            .get(&vote_pubkey)
            .copied()
            .filter(|pk| *pk != [0u8; 32])
            .or(data_node_pubkey)?;
        active_vote_sum = active_vote_sum.checked_add(stake)?;
        if let Some(bls) = bls_pubkey {
            vote_bls.insert(vote_pubkey, bls);
        }
        vote_stakes.push((vote_pubkey, node_pubkey, stake));
    }

    if active_vote_sum != total_stake || vote_stakes.is_empty() || node_stakes.is_empty() {
        return None;
    }

    sort_vote_stakes(&mut vote_stakes);
    sort_stakes(&mut node_stakes);

    let vote_account_stakes: Vec<VoteAccountStake> = vote_stakes
        .iter()
        .map(|&(vote_pubkey, node_pubkey, stake)| VoteAccountStake {
            vote_pubkey,
            node_pubkey,
            stake,
            bls_pubkey: vote_bls.get(&vote_pubkey).copied(),
        })
        .collect();

    Some(ManifestEpochStakes {
        epoch,
        total_stake,
        vote_stakes,
        node_stakes,
        vote_account_stakes,
        accounts_lthash: None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{self, Cursor as IoCursor};

    /// Vote program ID bytes (`Vote111111111111111111111111111111111111111`).
    const TEST_VOTE_PROGRAM_ID: [u8; 32] = [
        7, 97, 72, 29, 53, 116, 116, 187, 124, 77, 118, 36, 235, 211, 189, 179, 216, 53, 94, 115,
        209, 16, 67, 252, 13, 163, 83, 128, 0, 0, 0, 0,
    ];

    struct SyntheticVoteEntry {
        vote_pubkey: [u8; 32],
        node_pubkey: [u8; 32],
        stake: u64,
        vote_state_tag: u32,
        data_len: usize,
    }

    struct SyntheticEpochSpec {
        epoch: u64,
        stakes_epoch: u64,
        votes: Vec<SyntheticVoteEntry>,
        stake_history_entries: usize,
        stake_delegations_count: usize,
        total_stake_delta: i64,
        node_stake_delta: i64,
    }

    fn pk(tag: u8, id: u8) -> [u8; 32] {
        let mut out = [0u8; 32];
        out[0] = tag;
        out[1] = id;
        out[31] = tag ^ id ^ 0x5A;
        out
    }

    fn make_vote_state_bytes(tag: u32, node_pubkey: [u8; 32], len: usize) -> Vec<u8> {
        let actual_len = len.max(36);
        let mut data = vec![0xAAu8; actual_len];
        data[0..4].copy_from_slice(&tag.to_le_bytes());
        data[4..36].copy_from_slice(&node_pubkey);
        data
    }

    fn encode_epoch_stakes_map(specs: &[SyntheticEpochSpec]) -> Vec<u8> {
        let mut out = Vec::new();
        out.extend_from_slice(&(specs.len() as u64).to_le_bytes());

        for spec in specs {
            out.extend_from_slice(&spec.epoch.to_le_bytes());
            out.extend_from_slice(&0u32.to_le_bytes()); // VersionedEpochStakes::Current

            // Stakes<Stake>::vote_accounts
            out.extend_from_slice(&(spec.votes.len() as u64).to_le_bytes());
            let mut sum_stake: u64 = 0;
            let mut by_node: Vec<([u8; 32], Vec<[u8; 32]>, u64)> = Vec::new();

            for entry in &spec.votes {
                sum_stake += entry.stake;
                out.extend_from_slice(&entry.vote_pubkey);
                out.extend_from_slice(&entry.stake.to_le_bytes());

                // AccountSharedData
                let lamports = 27_074_400u64;
                let data =
                    make_vote_state_bytes(entry.vote_state_tag, entry.node_pubkey, entry.data_len);
                out.extend_from_slice(&lamports.to_le_bytes());
                out.extend_from_slice(&(data.len() as u64).to_le_bytes());
                out.extend_from_slice(&data);
                out.extend_from_slice(&TEST_VOTE_PROGRAM_ID);
                out.push(0u8); // executable = false
                out.extend_from_slice(&u64::MAX.to_le_bytes()); // rent_epoch

                if let Some((_, vote_list, node_stake)) =
                    by_node.iter_mut().find(|(n, _, _)| *n == entry.node_pubkey)
                {
                    vote_list.push(entry.vote_pubkey);
                    *node_stake += entry.stake;
                } else {
                    by_node.push((entry.node_pubkey, vec![entry.vote_pubkey], entry.stake));
                }
            }

            // stake_delegations (0 normally, or 105-byte Stake records when testing non-zero)
            out.extend_from_slice(&(spec.stake_delegations_count as u64).to_le_bytes());
            for i in 0..spec.stake_delegations_count {
                out.extend_from_slice(&[0x33u8 ^ (i as u8); 105]);
            }

            // unused + stakes_epoch
            out.extend_from_slice(&0u64.to_le_bytes());
            out.extend_from_slice(&spec.stakes_epoch.to_le_bytes());

            // stake_history (32 bytes per entry)
            out.extend_from_slice(&(spec.stake_history_entries as u64).to_le_bytes());
            for i in 0..spec.stake_history_entries {
                let hist_epoch = spec.stakes_epoch.saturating_sub(i as u64);
                out.extend_from_slice(&hist_epoch.to_le_bytes());
                out.extend_from_slice(&sum_stake.to_le_bytes());
                out.extend_from_slice(&1_000_000u64.to_le_bytes());
                out.extend_from_slice(&500_000u64.to_le_bytes());
            }

            // total_stake (Checksum #1)
            let encoded_total_stake = (sum_stake as i128 + spec.total_stake_delta as i128) as u64;
            out.extend_from_slice(&encoded_total_stake.to_le_bytes());

            // node_id_to_vote_accounts (Checksum #2)
            out.extend_from_slice(&(by_node.len() as u64).to_le_bytes());
            for (idx, (node_pk, vote_pks, node_stake)) in by_node.iter().enumerate() {
                out.extend_from_slice(node_pk);
                out.extend_from_slice(&(vote_pks.len() as u64).to_le_bytes());
                for vpk in vote_pks {
                    out.extend_from_slice(vpk);
                }
                let adjusted_stake = if idx == 0 {
                    (*node_stake as i128 + spec.node_stake_delta as i128) as u64
                } else {
                    *node_stake
                };
                out.extend_from_slice(&adjusted_stake.to_le_bytes());
            }

            // epoch_authorized_voters
            out.extend_from_slice(&(spec.votes.len() as u64).to_le_bytes());
            for entry in &spec.votes {
                out.extend_from_slice(&entry.vote_pubkey);
                out.extend_from_slice(&entry.node_pubkey);
            }
        }

        out
    }

    fn make_deterministic_noise(len: usize, seed: u64) -> Vec<u8> {
        let mut state = seed;
        let mut out = Vec::with_capacity(len);
        for _ in 0..len {
            state = state
                .wrapping_mul(6_364_136_223_846_793_005)
                .wrapping_add(1_442_695_040_888_963_407);
            out.push((state >> 56) as u8);
        }
        out
    }

    fn build_five_epoch_specs() -> Vec<SyntheticEpochSpec> {
        // Deliberately serialize in scrambled HashMap order (1128, 1125, 1129, 1126, 1127).
        let epochs = [1128u64, 1125, 1129, 1126, 1127];
        epochs
            .into_iter()
            .map(|ep| {
                let delta = (ep - 1125) * 1_000_000_000;
                let node_multi = pk(0x20, 1);
                let node_tie_a = pk(0x30, 1);
                let node_tie_b = pk(0x30, 2);
                let node_zero = pk(0x40, 9);

                SyntheticEpochSpec {
                    epoch: ep,
                    stakes_epoch: ep - 2,
                    votes: vec![
                        // Multi-vote-account validator (two vote accounts -> combined node stake)
                        SyntheticVoteEntry {
                            vote_pubkey: pk(0xA1, 2),
                            node_pubkey: node_multi,
                            stake: 50_000_000_000 + delta,
                            vote_state_tag: 3,
                            data_len: 3762,
                        },
                        SyntheticVoteEntry {
                            vote_pubkey: pk(0xA1, 1),
                            node_pubkey: node_multi,
                            stake: 30_000_000_000,
                            vote_state_tag: 2,
                            data_len: 3762,
                        },
                        // Equal-stake tie-break pair (pk(0xB1, 1) must sort before pk(0xB1, 2))
                        SyntheticVoteEntry {
                            vote_pubkey: pk(0xB1, 2),
                            node_pubkey: node_tie_b,
                            stake: 40_000_000_000,
                            vote_state_tag: 4,
                            data_len: 3762,
                        },
                        SyntheticVoteEntry {
                            vote_pubkey: pk(0xB1, 1),
                            node_pubkey: node_tie_a,
                            stake: 40_000_000_000,
                            vote_state_tag: 1,
                            data_len: 3762,
                        },
                        // Zero-stake vote account (must be filtered out of vote_stakes & node_stakes)
                        SyntheticVoteEntry {
                            vote_pubkey: pk(0xC0, 9),
                            node_pubkey: node_zero,
                            stake: 0,
                            vote_state_tag: 2,
                            data_len: 512,
                        },
                    ],
                    stake_history_entries: 64,
                    stake_delegations_count: 0,
                    total_stake_delta: 0,
                    node_stake_delta: 0,
                }
            })
            .collect()
    }

    #[test]
    fn parses_five_unaligned_epochs_with_multi_vote_validator_and_lthash_tail() {
        let specs = build_five_epoch_specs();
        let encoded_map = encode_epoch_stakes_map(&specs);

        // Unaligned random prefix noise (65,539 bytes -> offset % 8 == 3) + 2,082-byte AccountsLtHash tail.
        let mut manifest = make_deterministic_noise(65_539, 0xDEAD_BEEF_CAFE_1234);
        // Inject an all-zero padding block before the map to exercise zero-run skipping.
        manifest.extend_from_slice(&vec![0u8; 4_096]);
        manifest.extend_from_slice(&encoded_map);
        manifest.extend_from_slice(&make_deterministic_noise(2_082, 0x7777_8888_9999_AAAA));

        let parsed = parse_manifest_epoch_stakes(&manifest, Some(1129))
            .expect("must parse all 5 VersionedEpochStakes epochs");

        assert_eq!(parsed.len(), 5);
        let parsed_epochs: Vec<u64> = parsed.iter().map(|e| e.epoch).collect();
        assert_eq!(parsed_epochs, vec![1125, 1126, 1127, 1128, 1129]);

        for entry in &parsed {
            let delta = (entry.epoch - 1125) * 1_000_000_000;
            let expected_total = (50_000_000_000 + delta) + 30_000_000_000 + 40_000_000_000 * 2;
            assert_eq!(entry.total_stake, expected_total);

            let vote_sum: u64 = entry.vote_stakes.iter().map(|(_, _, s)| *s).sum();
            let node_sum: u64 = entry.node_stakes.iter().map(|(_, s)| *s).sum();
            assert_eq!(vote_sum, expected_total);
            assert_eq!(node_sum, expected_total);

            // Zero-stake entries must be excluded.
            assert_eq!(entry.vote_stakes.len(), 4);
            assert_eq!(entry.node_stakes.len(), 3);

            // Exact Agave SIMD-0180 sort: descending stake, tie-breaking descending by vote_pubkey.
            assert_eq!(
                entry.vote_stakes,
                vec![
                    (pk(0xA1, 2), pk(0x20, 1), 50_000_000_000 + delta),
                    (pk(0xB1, 2), pk(0x30, 2), 40_000_000_000),
                    (pk(0xB1, 1), pk(0x30, 1), 40_000_000_000),
                    (pk(0xA1, 1), pk(0x20, 1), 30_000_000_000),
                ]
            );

            // Exact identity sort: multi-vote validator combines 50B+delta+30B = 80B+delta.
            assert_eq!(
                entry.node_stakes,
                vec![
                    (pk(0x20, 1), 80_000_000_000 + delta),
                    (pk(0x30, 2), 40_000_000_000),
                    (pk(0x30, 1), 40_000_000_000),
                ]
            );
        }
    }

    #[test]
    fn parses_every_byte_alignment_offset_0_through_7() {
        let mut specs = build_five_epoch_specs();
        specs.truncate(1);
        specs[0].epoch = 1129;
        let encoded_map = encode_epoch_stakes_map(&specs);

        for prefix_len in [0usize, 1, 2, 3, 4, 5, 6, 7, 13, 29] {
            let mut buf = make_deterministic_noise(prefix_len, 0x100 + prefix_len as u64);
            buf.extend_from_slice(&encoded_map);
            buf.extend_from_slice(&make_deterministic_noise(128, 0x999));

            let parsed = parse_manifest_epoch_stakes(&buf, Some(1129))
                .unwrap_or_else(|err| panic!("failed at prefix_len={prefix_len}: {err}"));
            assert_eq!(parsed.len(), 1);
            assert_eq!(parsed[0].epoch, 1129);
        }
    }

    #[test]
    fn rejects_corrupt_total_stake_and_corrupt_node_stake_off_by_one_lamport() {
        // Off-by-1 lamport in total_stake -> fails Checksum #1.
        let mut corrupt_total = build_five_epoch_specs();
        corrupt_total[2].total_stake_delta = 1;
        let mut buf1 = make_deterministic_noise(4_099, 0x1234);
        buf1.extend_from_slice(&encode_epoch_stakes_map(&corrupt_total));
        buf1.extend_from_slice(&make_deterministic_noise(2_082, 0x5678));
        assert!(parse_manifest_epoch_stakes(&buf1, Some(1129)).is_err());

        // Off-by-1 lamport in node_total_stake -> passes Checksum #1, fails Checksum #2.
        let mut corrupt_node = build_five_epoch_specs();
        corrupt_node[2].node_stake_delta = -1;
        let mut buf2 = make_deterministic_noise(4_101, 0x4321);
        buf2.extend_from_slice(&encode_epoch_stakes_map(&corrupt_node));
        buf2.extend_from_slice(&make_deterministic_noise(2_082, 0x8765));
        assert!(parse_manifest_epoch_stakes(&buf2, Some(1129)).is_err());
    }

    #[test]
    fn skips_nonzero_stake_delegations_cleanly() {
        let mut specs = build_five_epoch_specs();
        specs.truncate(1);
        specs[0].epoch = 1129;
        specs[0].stake_delegations_count = 3;

        let mut buf = make_deterministic_noise(77, 0x55AA);
        buf.extend_from_slice(&encode_epoch_stakes_map(&specs));
        buf.extend_from_slice(&make_deterministic_noise(2_082, 0xAA55));

        let parsed = parse_manifest_epoch_stakes(&buf, Some(1129))
            .expect("must skip non-zero stake_delegations entries cleanly");
        assert_eq!(parsed.len(), 1);
        assert_eq!(parsed[0].epoch, 1129);
    }

    struct TrackingReader<R> {
        inner: R,
        bytes_read: usize,
        forbidden_offset: usize,
    }

    impl<R: Read> Read for TrackingReader<R> {
        fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
            if self.bytes_read >= self.forbidden_offset {
                return Err(io::Error::new(
                    io::ErrorKind::Other,
                    "reader advanced into trailing accounts/ entry",
                ));
            }
            let max_allowed = self.forbidden_offset - self.bytes_read;
            let capped = buf.len().min(max_allowed);
            let n = self.inner.read(&mut buf[..capped])?;
            self.bytes_read += n;
            Ok(n)
        }
    }

    fn build_test_snapshot_tar(manifest_slot: u64, manifest_payload: &[u8], accounts_len: usize) -> (Vec<u8>, usize) {
        let mut tar_buf = Vec::new();
        let manifest_end_offset;
        {
            let mut builder = tar::Builder::new(&mut tar_buf);

            let version = b"1.2.0";
            let mut vhdr = tar::Header::new_gnu();
            vhdr.set_size(version.len() as u64);
            vhdr.set_cksum();
            builder.append_data(&mut vhdr, "version", &version[..]).unwrap();

            let mut mhdr = tar::Header::new_gnu();
            mhdr.set_size(manifest_payload.len() as u64);
            mhdr.set_cksum();
            builder
                .append_data(
                    &mut mhdr,
                    format!("snapshots/{manifest_slot}/{manifest_slot}"),
                    manifest_payload,
                )
                .unwrap();

            // Record exact byte offset before the trailing AppendVec entry is appended.
            manifest_end_offset = builder.get_ref().len();

            let huge_appendvec = vec![0xEEu8; accounts_len];
            let mut ahdr = tar::Header::new_gnu();
            ahdr.set_size(huge_appendvec.len() as u64);
            ahdr.set_cksum();
            builder
                .append_data(
                    &mut ahdr,
                    format!("accounts/{manifest_slot}.1"),
                    huge_appendvec.as_slice(),
                )
                .unwrap();

            builder.finish().unwrap();
        }
        (tar_buf, manifest_end_offset)
    }

    #[test]
    fn extract_manifest_bytes_from_tar_exits_early_and_enforces_max_bytes() {
        let slot = 487_474_982u64;
        let payload = b"synthetic-bank-fields-manifest-payload-0123456789".to_vec();
        let accounts_len = 512 * 1024;
        let (tar_bytes, manifest_end_offset) = build_test_snapshot_tar(slot, &payload, accounts_len);

        // Wrap in TrackingReader that errors if we ever read past the manifest entry's tar block.
        let mut tracker = TrackingReader {
            inner: IoCursor::new(tar_bytes.as_slice()),
            bytes_read: 0,
            forbidden_offset: manifest_end_offset,
        };

        let (found_slot, extracted) =
            extract_manifest_bytes_from_tar(&mut tracker, MAX_MANIFEST_BYTES)
                .expect("must extract manifest without reading accounts/");
        assert_eq!(found_slot, slot);
        assert_eq!(extracted, payload);
        assert!(
            tracker.bytes_read <= manifest_end_offset,
            "must stop before reading trailing accounts/ entry (read {} vs boundary {})",
            tracker.bytes_read,
            manifest_end_offset
        );

        // Enforce max_bytes rejection when manifest exceeds limit.
        let err = extract_manifest_bytes_from_tar(
            IoCursor::new(tar_bytes.as_slice()),
            payload.len() - 1,
        )
        .expect_err("must reject manifest larger than max_bytes");
        assert!(err.to_string().contains("exceeds max_bytes limit"));
    }

    #[test]
    fn parse_manifest_tar_path_handles_edge_cases() {
        assert_eq!(
            parse_manifest_tar_path("./snapshots/487474982/487474982"),
            Some(487_474_982)
        );
        assert_eq!(parse_manifest_tar_path("snapshots/123/123"), Some(123));
        assert_eq!(parse_manifest_tar_path("/snapshots/999/999"), Some(999));
        assert_eq!(
            parse_manifest_tar_path("././snapshots/42/42"),
            Some(42)
        );
        assert_eq!(
            parse_manifest_tar_path(r"snapshots\777\777"),
            Some(777)
        );

        assert_eq!(parse_manifest_tar_path("snapshots/123/456"), None);
        assert_eq!(parse_manifest_tar_path("accounts/123.1"), None);
        assert_eq!(parse_manifest_tar_path("snapshots/123/status_cache"), None);
        assert_eq!(parse_manifest_tar_path("snapshots/123/123/extra"), None);
        assert_eq!(parse_manifest_tar_path("snapshots/+123/+123"), None);
        assert_eq!(parse_manifest_tar_path("snapshots//"), None);
        assert_eq!(parse_manifest_tar_path("version"), None);
    }

    #[test]
    fn extracts_vote_state_v4_bls_pubkey_and_accounts_lthash_tail() {
        // 1. Direct VoteStateV4 BLS extraction unit checks (tag == 3 at offset 144..193).
        let expected_bls: [u8; 48] = std::array::from_fn(|i| 0xA0u8.wrapping_add(i as u8));
        let mut v4_some = vec![0u8; 256];
        v4_some[0..4].copy_from_slice(&3u32.to_le_bytes());
        v4_some[4..36].copy_from_slice(&pk(0x10, 1));
        v4_some[144] = 1; // Option::Some
        v4_some[145..193].copy_from_slice(&expected_bls);
        assert_eq!(extract_vote_state_v4_bls_pubkey(&v4_some), Some(expected_bls));

        // Option::None on V4 -> None.
        let mut v4_none = v4_some.clone();
        v4_none[144] = 0;
        assert_eq!(extract_vote_state_v4_bls_pubkey(&v4_none), None);

        // Truncated V4 (< 193 bytes) -> None without panicking.
        assert_eq!(extract_vote_state_v4_bls_pubkey(&v4_some[..192]), None);

        // Older V3 (tag == 2) with identical bytes at 144..193 -> None.
        let mut v3_bytes = v4_some.clone();
        v3_bytes[0..4].copy_from_slice(&2u32.to_le_bytes());
        assert_eq!(extract_vote_state_v4_bls_pubkey(&v3_bytes), None);

        // 2. End-to-end manifest parsing with VoteStateV4 BLS pubkey + 2,048B AccountsLtHash tail.
        let mut specs = build_five_epoch_specs();
        specs.truncate(1);
        specs[0].epoch = 1129;
        let mut encoded_map = encode_epoch_stakes_map(&specs);

        // Patch VoteStateV4 entry (vote_pubkey = pk(0xA1, 2), tag = 3) with Option::Some(expected_bls)
        // at offset 144..193 inside its AccountSharedData.data slice.
        let needle = pk(0xA1, 2);
        let vote_pos = encoded_map
            .windows(32)
            .position(|w| w == needle.as_slice())
            .expect("locate V4 vote entry in encoded map");
        // Layout: vote_pubkey(32) + stake(8) + lamports(8) + data_len(8) = 56 bytes before data[0].
        let data_start = vote_pos + 56;
        assert_eq!(
            u32::from_le_bytes(encoded_map[data_start..data_start + 4].try_into().unwrap()),
            3
        );
        encoded_map[data_start + 144] = 1;
        encoded_map[data_start + 145..data_start + 193].copy_from_slice(&expected_bls);

        // Build deterministic SIMD-0215 AccountsLtHash (2,048 bytes LE) matching official BLAKE3 vector:
        // byte[i] = (i % 251) as u8 -> little-endian u16 lanes.
        let mut raw_lt_bytes = [0u8; ACCOUNTS_LTHASH_BYTES];
        for (i, b) in raw_lt_bytes.iter_mut().enumerate() {
            *b = (i % 251) as u8;
        }
        let expected_lt = parse_accounts_lthash_tail(&raw_lt_bytes)
            .expect("raw 2048B AccountsLtHash must parse");

        // Append Agave Option::Some(AccountsLtHash) + 33 bytes of trailing ExtraFields (2,082B total).
        let mut manifest = make_deterministic_noise(127, 0xCAFE_BABE);
        manifest.extend_from_slice(&encoded_map);
        manifest.push(1u8); // Option::Some
        manifest.extend_from_slice(&raw_lt_bytes);
        manifest.extend_from_slice(&[0u8; 33]);

        let parsed = parse_manifest_epoch_stakes(&manifest, Some(1129))
            .expect("manifest with V4 BLS and AccountsLtHash must parse");
        assert_eq!(parsed.len(), 1);
        let ep = &parsed[0];
        assert_eq!(ep.accounts_lthash, Some(expected_lt));

        let v4_entry = ep
            .vote_account_stakes
            .iter()
            .find(|v| v.vote_pubkey == pk(0xA1, 2))
            .expect("V4 vote entry present");
        assert_eq!(v4_entry.bls_pubkey, Some(expected_bls));

        // Older V3 vote account in the same epoch must have bls_pubkey == None.
        let v3_entry = ep
            .vote_account_stakes
            .iter()
            .find(|v| v.vote_pubkey == pk(0xA1, 1))
            .expect("V3 vote entry present");
        assert_eq!(v3_entry.bls_pubkey, None);

        // Official BLAKE3-256 test vector for 2,048-byte input `bytes[i] = i % 251`:
        // e776b6028c7cd22a4d0ba182a8bf62205d2ef576467e838ed6f2529b85fba24a
        let expected_pat_checksum: [u8; 32] = [
            0xe7, 0x76, 0xb6, 0x02, 0x8c, 0x7c, 0xd2, 0x2a, 0x4d, 0x0b, 0xa1, 0x82, 0xa8, 0xbf,
            0x62, 0x20, 0x5d, 0x2e, 0xf5, 0x76, 0x46, 0x7e, 0x83, 0x8e, 0xd6, 0xf2, 0x52, 0x9b,
            0x85, 0xfb, 0xa2, 0x4a,
        ];
        let csum = lthash_checksum(&expected_lt);
        assert_eq!(csum, expected_pat_checksum);
        assert_eq!(csum, lthash_checksum(&ep.accounts_lthash.unwrap()));

        // Check sensitivity to a single flipped bit.
        let mut mutated_lt = expected_lt;
        mutated_lt[1023] ^= 1;
        assert_ne!(csum, lthash_checksum(&mutated_lt));

        // Non-fatal fallback: short/missing tail leaves accounts_lthash == None.
        assert_eq!(parse_accounts_lthash_tail(&[]), None);
        assert_eq!(parse_accounts_lthash_tail(&[0u8; 2_049]), None);
        assert_eq!(parse_accounts_lthash_tail(&[1u8; 1_000]), None);
    }

    /// What `/v1/proof/epoch` shows is what the bank of the snapshot has frozen.
    #[test]
    fn the_validators_of_an_epoch_come_out_of_the_manifest_with_their_keys() {
        let mut specs = build_five_epoch_specs();
        specs.truncate(1);
        specs[0].epoch = 1129;
        let mut map = encode_epoch_stakes_map(&specs);
        let vote = pk(0xA1, 2);
        let data = map.windows(32).position(|w| w == vote).unwrap() + 56;
        map[data + 144] = 1;
        map[data + 145..data + 193].copy_from_slice(&[0xB7; 48]);
        let mut manifest = make_deterministic_noise(127, 0xCAFE_BABE);
        manifest.extend_from_slice(&map);
        manifest.extend_from_slice(&[0; 34]);

        let dir = tempfile::tempdir().unwrap();
        let db = crate::db::StateDb::open(dir.path(), 16).unwrap();
        crate::snapshot::persist_manifest(&db, 487_728_100, &manifest).unwrap();

        let known = crate::proof::EpochValidators::read(&db, 1129, None).unwrap().unwrap();
        let staked = |votes: &[SyntheticVoteEntry]| -> Vec<_> {
            let mut rows: Vec<_> = votes
                .iter()
                .filter(|v| v.stake > 0)
                .map(|v| (v.vote_pubkey, v.node_pubkey, v.stake))
                .collect();
            rows.sort_unstable_by_key(|(vote, _, stake)| std::cmp::Reverse((*stake, *vote)));
            rows
        };
        assert_eq!(known.stakes, staked(&specs[0].votes));
        let keys = known.bls.unwrap().validators;
        assert_eq!(keys.len(), 1);
        assert_eq!((keys[0].vote_pubkey, keys[0].bls_pubkey), (vote, [0xB7; 48]));
        assert!(crate::proof::EpochValidators::read(&db, 1130, None).unwrap().is_none());
    }

    #[test]
    fn accounts_lthash_identity_checksum_matches_official_blake3_and_none_prefix_tail() {
        // Official BLAKE3-256 of 2,048 zero bytes (SIMD-0215 LtHash::identity().checksum()):
        // be2a8de3dcf46c94ce85cdc8e07ac308f4d8a95490d956c38d780fd610db0813
        let expected_zero_checksum: [u8; 32] = [
            0xbe, 0x2a, 0x8d, 0xe3, 0xdc, 0xf4, 0x6c, 0x94, 0xce, 0x85, 0xcd, 0xc8, 0xe0, 0x7a,
            0xc3, 0x08, 0xf4, 0xd8, 0xa9, 0x54, 0x90, 0xd9, 0x56, 0xc3, 0x8d, 0x78, 0x0f, 0xd6,
            0x10, 0xdb, 0x08, 0x13,
        ];
        let identity = [0u16; ACCOUNTS_LTHASH_ELEMENTS];
        assert_eq!(lthash_checksum(&identity), expected_zero_checksum);

        // Preceding Option::None + Option::Some(AccountsLtHash) tail parses cleanly.
        let mut tagged = vec![0u8, 1u8];
        for i in 0u16..1024 {
            tagged.extend_from_slice(&i.to_le_bytes());
        }
        let parsed = parse_accounts_lthash_tail(&tagged).expect("must parse [0, 1] + 2048B tail");
        assert_eq!(parsed[0], 0);
        assert_eq!(parsed[1023], 1023);
    }

    #[test]
    fn collect_epoch_bls_sorts_simd0357_computes_merkle_root_and_encodes_bbls_v1() {
        let bls_a: [u8; 48] = std::array::from_fn(|i| 0x11u8.wrapping_add(i as u8));
        let bls_b: [u8; 48] = std::array::from_fn(|i| 0x22u8.wrapping_add(i as u8));
        let bls_c: [u8; 48] = std::array::from_fn(|i| 0x33u8.wrapping_add(i as u8));

        let entries = vec![
            // Equal stake tie: vote pk(0xB0, 1) must rank BEFORE pk(0xB0, 2) (bls_pubkey ASC).
            VoteAccountStake {
                vote_pubkey: pk(0xB0, 2),
                node_pubkey: pk(0x20, 2),
                stake: 50_000_000_000,
                bls_pubkey: Some(bls_b),
            },
            VoteAccountStake {
                vote_pubkey: pk(0xB0, 1),
                node_pubkey: pk(0x20, 1),
                stake: 50_000_000_000,
                bls_pubkey: Some(bls_a),
            },
            // Highest stake ranks 0.
            VoteAccountStake {
                vote_pubkey: pk(0xA0, 1),
                node_pubkey: pk(0x10, 1),
                stake: 90_000_000_000,
                bls_pubkey: Some(bls_c),
            },
            // Legacy V3 validator without BLS pubkey counts toward total_stake but not BLS set.
            VoteAccountStake {
                vote_pubkey: pk(0xC0, 1),
                node_pubkey: pk(0x30, 1),
                stake: 10_000_000_000,
                bls_pubkey: None,
            },
        ];

        let set = collect_epoch_bls_validators(950, &entries);
        assert_eq!(set.epoch, 950);
        assert_eq!(set.total_validators, 4);
        assert_eq!(set.total_stake, 200_000_000_000);
        assert_eq!(set.bls_stake, 190_000_000_000);
        assert_eq!(set.validators.len(), 3);
        assert_eq!(set.validators[0].vote_pubkey, pk(0xA0, 1));
        assert_eq!(set.validators[1].vote_pubkey, pk(0xB0, 1));
        assert_eq!(set.validators[2].vote_pubkey, pk(0xB0, 2));
        assert_ne!(set.epoch_validator_set_root, [0u8; 32]);

        // Order independence: shuffled input produces bit-identical root & wire frame.
        let mut rev_entries = entries.clone();
        rev_entries.reverse();
        let set2 = collect_epoch_bls_validators(950, &rev_entries);
        assert_eq!(set, set2);

        // Exact BBLS v1 wire encoding + round-trip decode.
        let frame = encode_bbls_frame(950, &set.validators).unwrap();
        assert_eq!(frame.len(), BBLS_HEADER_LEN + 3 * BBLS_RECORD_LEN);
        assert_eq!(&frame[0..4], b"BBLS");
        assert_eq!(frame[4], 1);
        assert_eq!(u64::from_le_bytes(frame[5..13].try_into().unwrap()), 950);
        assert_eq!(u32::from_le_bytes(frame[13..17].try_into().unwrap()), 3);

        let (dec_epoch, dec_vals) = decode_bbls_frame(&frame).unwrap();
        assert_eq!(dec_epoch, 950);
        assert_eq!(dec_vals, set.validators);
    }

    #[test]
    fn a_bls_key_or_a_node_that_occurs_twice_has_no_rank() {
        let entry = |vote: u8, node: u8, stake: u64, key: Option<u8>| VoteAccountStake {
            vote_pubkey: pk(vote, 1),
            node_pubkey: pk(node, 1),
            stake,
            bls_pubkey: key.map(|key| [key; 48]),
        };
        let entries = [
            entry(0xA1, 1, 90, Some(9)),
            // Two vote accounts with one BLS key.
            entry(0xA2, 2, 80, Some(8)),
            entry(0xA3, 3, 70, Some(8)),
            // Two with one node.
            entry(0xA4, 4, 60, Some(4)),
            entry(0xA5, 4, 50, Some(5)),
            // The other one of this node has no BLS key, or no stake.
            entry(0xA6, 6, 40, Some(6)),
            entry(0xA7, 6, 30, None),
            entry(0xA8, 6, 0, Some(6)),
            // The same vote account twice.
            entry(0xA9, 7, 40, Some(3)),
            entry(0xA9, 7, 40, Some(3)),
        ];
        let set = collect_epoch_bls_validators(950, &entries);
        let ranked: Vec<_> = set.validators.iter().map(|v| (v.vote_pubkey, v.stake)).collect();
        assert_eq!(ranked, [(pk(0xA1, 1), 90), (pk(0xA9, 1), 40), (pk(0xA6, 1), 40)]);
        assert_eq!(set.bls_stake, 170);
        assert_eq!(set.epoch_validator_set_root, compute_epoch_validator_set_root(950, &set.validators));
    }

    #[test]
    fn a_stored_set_of_an_older_version_is_ranked_anew() {
        let dir = tempfile::tempdir().unwrap();
        let db = crate::db::StateDb::open(dir.path(), 16).unwrap();
        let entry = |vote: u8, key: u8| VoteAccountStake {
            vote_pubkey: pk(vote, 1),
            node_pubkey: pk(vote, 2),
            stake: 50,
            bls_pubkey: Some([key; 48]),
        };
        let set = collect_epoch_bls_validators(950, &[entry(0xB1, 1), entry(0xB2, 2)]);
        let mut old = set.clone();
        old.validators.reverse();
        old.epoch_validator_set_root = compute_epoch_validator_set_root(950, &old.validators);
        assert_ne!(old.epoch_validator_set_root, set.epoch_validator_set_root);
        db.put_epoch_bls_set(950, &old).unwrap();
        assert_eq!(db.get_epoch_bls_set(950).unwrap(), Some(set));
    }

    /// Helper encoding a realistic Agave `DeserializableVersionedBank` bincode header prefix.
    fn encode_synthetic_bank_header(
        slot: u64,
        parent_slot: u64,
        epoch: u64,
        block_height: u64,
        capitalization: u64,
        slots_per_year: f64,
        inflation: (f64, f64, f64, f64, f64, f64),
        include_fee_calculator: bool,
        corrupt_rent_schedule: bool,
    ) -> Vec<u8> {
        let mut out = Vec::new();
        // 1. BlockhashQueue
        out.extend_from_slice(&300u64.to_le_bytes()); // last_hash_index
        out.push(1u8); // last_hash = Some(...)
        out.extend_from_slice(&[0xABu8; 32]);
        out.extend_from_slice(&2u64.to_le_bytes()); // ages.len = 2
        for i in 0u8..2 {
            out.extend_from_slice(&[0x10u8 + i; 32]); // hash
            out.extend_from_slice(&5_000u64.to_le_bytes()); // fee_calculator
            out.extend_from_slice(&(299u64 + i as u64).to_le_bytes()); // hash_index
            out.extend_from_slice(&1_770_000_000_000u64.to_le_bytes()); // timestamp
        }
        out.extend_from_slice(&300u64.to_le_bytes()); // max_age

        // 2. AncestorsForSerialization: HashMap<Slot, usize>
        out.extend_from_slice(&2u64.to_le_bytes());
        out.extend_from_slice(&parent_slot.to_le_bytes());
        out.extend_from_slice(&1u64.to_le_bytes());
        out.extend_from_slice(&slot.to_le_bytes());
        out.extend_from_slice(&0u64.to_le_bytes());

        // 3. hash, parent_hash, parent_slot
        out.extend_from_slice(&[0x22u8; 32]);
        out.extend_from_slice(&[0x33u8; 32]);
        out.extend_from_slice(&parent_slot.to_le_bytes());

        // 4. HardForks: Vec<(Slot, usize)>
        out.extend_from_slice(&1u64.to_le_bytes());
        out.extend_from_slice(&53_180_900u64.to_le_bytes());
        out.extend_from_slice(&1u64.to_le_bytes());

        // 5. transaction_count, tick_height, signature_count, capitalization, max_tick_height
        out.extend_from_slice(&450_000_000_000u64.to_le_bytes());
        out.extend_from_slice(&(slot * 64).to_le_bytes());
        out.extend_from_slice(&1_234u64.to_le_bytes());
        out.extend_from_slice(&capitalization.to_le_bytes());
        out.extend_from_slice(&((slot + 1) * 64).to_le_bytes());

        // 6. hashes_per_tick: Option<u64>, ticks_per_slot, ns_per_slot, genesis_creation_time, slots_per_year
        out.push(1u8);
        out.extend_from_slice(&12_500u64.to_le_bytes());
        out.extend_from_slice(&64u64.to_le_bytes());
        out.extend_from_slice(&400_000_000u128.to_le_bytes());
        out.extend_from_slice(&1_584_368_940i64.to_le_bytes());
        out.extend_from_slice(&slots_per_year.to_le_bytes());

        // 7. accounts_data_len, slot, epoch, block_height, collector_id, collector_fees
        out.extend_from_slice(&120_000_000_000u64.to_le_bytes());
        out.extend_from_slice(&slot.to_le_bytes());
        out.extend_from_slice(&epoch.to_le_bytes());
        out.extend_from_slice(&block_height.to_le_bytes());
        out.extend_from_slice(&[0x44u8; 32]);
        out.extend_from_slice(&150_000u64.to_le_bytes());

        // 8. Optional FeeCalculator (8B) + FeeRateGovernor (41B) + collected_rent (8B)
        if include_fee_calculator {
            out.extend_from_slice(&5_000u64.to_le_bytes());
        }
        out.extend_from_slice(&5_000u64.to_le_bytes()); // lamports_per_signature
        out.extend_from_slice(&10_000u64.to_le_bytes()); // target_lamports_per_signature
        out.extend_from_slice(&20_000u64.to_le_bytes()); // target_signatures_per_slot
        out.extend_from_slice(&5_000u64.to_le_bytes()); // min_lamports_per_signature
        out.extend_from_slice(&100_000u64.to_le_bytes()); // max_lamports_per_signature
        out.push(50u8); // burn_percent
        out.extend_from_slice(&0u64.to_le_bytes()); // collected_rent

        // 9. RentCollector: epoch(8) + EpochSchedule(33) + slots_per_year(8) + Rent(17)
        let write_epoch_schedule = |buf: &mut Vec<u8>, spe: u64| {
            buf.extend_from_slice(&spe.to_le_bytes());
            buf.extend_from_slice(&spe.to_le_bytes());
            buf.push(0u8); // warmup = false
            buf.extend_from_slice(&0u64.to_le_bytes());
            buf.extend_from_slice(&0u64.to_le_bytes());
        };
        out.extend_from_slice(&epoch.to_le_bytes());
        write_epoch_schedule(&mut out, if corrupt_rent_schedule { 999_999 } else { 432_000 });
        out.extend_from_slice(&slots_per_year.to_le_bytes());
        out.extend_from_slice(&3_480u64.to_le_bytes()); // lamports_per_byte_year
        out.extend_from_slice(&2.0f64.to_le_bytes()); // exemption_threshold
        out.push(50u8); // burn_percent

        // 10. EpochSchedule (33B)
        write_epoch_schedule(&mut out, 432_000);

        // 11. Inflation (6 * f64 = 48B)
        out.extend_from_slice(&inflation.0.to_le_bytes());
        out.extend_from_slice(&inflation.1.to_le_bytes());
        out.extend_from_slice(&inflation.2.to_le_bytes());
        out.extend_from_slice(&inflation.3.to_le_bytes());
        out.extend_from_slice(&inflation.4.to_le_bytes());
        out.extend_from_slice(&inflation.5.to_le_bytes());

        // Trailing arbitrary stakes payload
        out.extend_from_slice(&[0u8; 64]);
        out
    }

    #[test]
    fn parse_manifest_bank_header_extracts_capitalization_inflation_and_slots_per_year() {
        let cap: u64 = 640_100_000_000_000_000;
        let spy: f64 = 78_892_314.9839999973773956;
        let raw = encode_synthetic_bank_header(
            467_000_000,
            466_999_999,
            1_081,
            445_000_000,
            cap,
            spy,
            (0.08, 0.015, 0.15, 0.0, 0.0, 0.0),
            true,
            false,
        );

        let hdr = parse_manifest_bank_header(&raw, Some(467_000_000))
            .expect("must parse valid Agave BankFields header");
        assert_eq!(hdr.slot, 467_000_000);
        assert_eq!(hdr.parent_slot, 466_999_999);
        assert_eq!(hdr.epoch, 1_081);
        assert_eq!(hdr.block_height, 445_000_000);
        assert_eq!(hdr.transaction_count, 450_000_000_000);
        assert_eq!(hdr.capitalization, cap);
        assert!((hdr.slots_per_year - spy).abs() < 1e-6);
        assert_eq!(hdr.inflation.initial, 0.08);
        assert_eq!(hdr.inflation.terminal, 0.015);
        assert_eq!(hdr.inflation.taper, 0.15);
        assert_eq!(hdr.inflation.foundation, 0.0);
        assert_eq!(hdr.inflation.foundation_term, 0.0);
        assert!((hdr.inflation.slots_per_year - spy).abs() < 1e-6);

        let json_bytes = encode_bank_inflation_json(&hdr.inflation).unwrap();
        let decoded = decode_bank_inflation_json(&json_bytes).unwrap();
        assert_eq!(decoded, hdr.inflation);

        // Also supports layout variant without deprecated FeeCalculator u64.
        let raw_no_fc = encode_synthetic_bank_header(
            467_000_000,
            466_999_999,
            1_081,
            445_000_000,
            cap,
            spy,
            (0.08, 0.015, 0.15, 0.0, 0.0, 0.0),
            false,
            false,
        );
        let hdr2 = parse_manifest_bank_header(&raw_no_fc, Some(467_000_000))
            .expect("must parse BankFields without fee_calculator");
        assert_eq!(hdr2.capitalization, cap);
        assert_eq!(hdr2.inflation.foundation, 0.0);
    }

    #[test]
    fn parse_manifest_bank_header_rejects_corrupt_or_mismatched_headers() {
        let cap: u64 = 640_100_000_000_000_000;
        let spy: f64 = 78_892_314.984;

        // Mismatched expected_slot must fail closed.
        let raw = encode_synthetic_bank_header(
            467_000_000,
            466_999_999,
            1_081,
            445_000_000,
            cap,
            spy,
            (0.08, 0.015, 0.15, 0.0, 0.0, 0.0),
            true,
            false,
        );
        assert!(parse_manifest_bank_header(&raw, Some(467_000_123)).is_err());

        // Mismatched RentCollector.epoch_schedule vs Bank.epoch_schedule must fail closed.
        let corrupt = encode_synthetic_bank_header(
            467_000_000,
            466_999_999,
            1_081,
            445_000_000,
            cap,
            spy,
            (0.08, 0.015, 0.15, 0.0, 0.0, 0.0),
            true,
            true,
        );
        assert!(parse_manifest_bank_header(&corrupt, Some(467_000_000)).is_err());

        // Zero capitalization must fail closed.
        let zero_cap = encode_synthetic_bank_header(
            467_000_000,
            466_999_999,
            1_081,
            445_000_000,
            0,
            spy,
            (0.08, 0.015, 0.15, 0.0, 0.0, 0.0),
            true,
            false,
        );
        assert!(parse_manifest_bank_header(&zero_cap, Some(467_000_000)).is_err());
    }

    #[test]
    fn parse_manifest_bank_header_accepts_agave_v2_v3_zeroed_rent_collector() {
        let slot: u64 = 487_754_720;
        let parent_slot: u64 = 487_754_719;
        let cap: u64 = 640_158_366_309_134_576;
        let spy: f64 = 157_784_629.968;
        let mut buf = Vec::new();
        buf.extend_from_slice(&483_191_854u64.to_le_bytes()); // last_hash_index
        buf.push(0); // last_hash = None
        buf.extend_from_slice(&0u64.to_le_bytes()); // ages len = 0
        buf.extend_from_slice(&300u64.to_le_bytes()); // max_age
        buf.extend_from_slice(&0u64.to_le_bytes()); // ancestors len = 0
        buf.extend_from_slice(&[0x11u8; 64]); // hash + parent_hash
        buf.extend_from_slice(&parent_slot.to_le_bytes());
        buf.extend_from_slice(&0u64.to_le_bytes()); // hard_forks len = 0
        buf.extend_from_slice(&573_586_551_841u64.to_le_bytes()); // tx_count
        buf.extend_from_slice(&31_216_302_144u64.to_le_bytes()); // tick_height
        buf.extend_from_slice(&482u64.to_le_bytes()); // signature_count
        buf.extend_from_slice(&cap.to_le_bytes()); // capitalization
        buf.extend_from_slice(&31_216_302_144u64.to_le_bytes()); // max_tick_height
        buf.push(0); // hashes_per_tick = None
        buf.extend_from_slice(&64u64.to_le_bytes()); // ticks_per_slot
        buf.extend_from_slice(&200_000_000u128.to_le_bytes()); // ns_per_slot (200ms)
        buf.extend_from_slice(&1_584_368_940i64.to_le_bytes()); // genesis_creation_time
        buf.extend_from_slice(&spy.to_le_bytes()); // slots_per_year
        buf.extend_from_slice(&360_077_308_673u64.to_le_bytes()); // accounts_data_len
        buf.extend_from_slice(&slot.to_le_bytes()); // slot
        buf.extend_from_slice(&0u64.to_le_bytes()); // deprecated zeroed epoch
        buf.extend_from_slice(&465_753_600u64.to_le_bytes()); // block_height
        buf.extend_from_slice(&[0x22u8; 32]); // collector_id
        buf.extend_from_slice(&0u64.to_le_bytes()); // collector_fees
        buf.extend_from_slice(&0u64.to_le_bytes()); // fee_calculator
        buf.extend_from_slice(&[0u8; 40]); // FeeRateGovernor 5 * u64
        buf.push(50); // burn_percent = 50
        buf.extend_from_slice(&0u64.to_le_bytes()); // collected_rent
        buf.extend_from_slice(&[0u8; 66]); // Agave 2.x/3.x zeroed RentCollector
        // Bank.epoch_schedule (33 bytes): 432_000, 432_000, false, 0, 0
        buf.extend_from_slice(&432_000u64.to_le_bytes());
        buf.extend_from_slice(&432_000u64.to_le_bytes());
        buf.push(0);
        buf.extend_from_slice(&0u64.to_le_bytes());
        buf.extend_from_slice(&0u64.to_le_bytes());
        // Bank.inflation (6 * f64)
        for v in [0.08f64, 0.015, 0.15, 0.0, 0.0, 0.0] {
            buf.extend_from_slice(&v.to_le_bytes());
        }

        let hdr = parse_manifest_bank_header(&buf, Some(slot))
            .expect("must parse Agave 2.x/3.x zeroed-RentCollector manifest");
        assert_eq!(hdr.slot, slot);
        assert_eq!(hdr.epoch, 1129);
        assert_eq!(hdr.capitalization, cap);
        assert!((hdr.slots_per_year - spy).abs() < 1e-6);
        assert_eq!(hdr.inflation.initial, 0.08);
        assert_eq!(hdr.inflation.terminal, 0.015);
        assert_eq!(hdr.inflation.taper, 0.15);
        assert_eq!(hdr.inflation.foundation, 0.0);
        assert_eq!(hdr.inflation.foundation_term, 0.0);
    }
}
