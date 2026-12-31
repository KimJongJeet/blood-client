//! Zero-RPC ChaCha20 Epoch Leader Schedule Engine ("Prophet").
//!
//! Computes Solana epoch leader schedules locally from Level 3 RocksDB NVMe state
//! (`CF_EPOCH_STAKES` mirror of Stake, Vote, and Sysvar accounts) using exact Agave
//! `ChaChaRng` + `WeightedIndex<u64>` determinism, self-audits predictions against
//! cryptographically verified blocks observed on local Blood Node `/live`, and pushes
//! rolling 256-turn `BSCH` v1 binary schedule frames to `POST {node_url}/internal/schedule`.

use crate::db::{
    StateDb, STAKE_PROGRAM_ID, SYSVAR_EPOCH_SCHEDULE_ID, SYSVAR_STAKE_HISTORY_ID, VOTE_PROGRAM_ID,
};
use crate::manifest::{
    collect_epoch_bls_from_vote_accounts, collect_epoch_bls_validators, encode_bank_inflation_json,
    encode_bbls_frame, EpochBlsSet, VoteAccountStake,
};
use crate::snapshot::SnapshotConfig;
use crate::types::{decode_pubkey, encode_pubkey, StoredAccount};
use anyhow::{anyhow, bail, Context, Result};
use rand::{RngCore, SeedableRng};
use rand_chacha::ChaChaRng;
use reqwest::Client;
use serde::Serialize;
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, RwLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tracing::{debug, info, warn};

/// Number of consecutive slots assigned to each leader turn on Solana.
pub const NUM_CONSECUTIVE_LEADER_SLOTS: u64 = 4;

/// Standard mainnet-beta slots per normal epoch (108,000 leader turns).
pub const DEFAULT_SLOTS_PER_EPOCH: u64 = 432_000;

/// Legacy stake warmup/cooldown rate prior to SIMD-0093 (25% per epoch).
pub const DEFAULT_WARMUP_COOLDOWN_RATE: f64 = 0.25;

/// Post-SIMD-0093 stake warmup/cooldown rate (9% per epoch).
pub const NEW_WARMUP_COOLDOWN_RATE: f64 = 0.09;

/// Mainnet-beta activation epoch of SIMD-0093 (`reduce_stake_warmup_cooldown`,
/// feature `GwtDQBghCTBgmX2cpEGNPxTEBUTQRaDMGTr5qychdGMj`, slot 244,080,000).
pub const NEW_WARMUP_COOLDOWN_RATE_EPOCH: u64 = 565;

/// Mainnet-beta activation epoch of SIMD-0180 (vote-account-address keyed leader schedule).
pub const SIMD_0180_ACTIVATION_EPOCH: u64 = 841;

/// Locked `BSCH` v1 binary schedule frame magic bytes.
pub const BSCH_MAGIC: &[u8; 4] = b"BSCH";

/// Locked `BSCH` v1 protocol version.
pub const BSCH_VERSION: u8 = 1;

/// `BSCH` v1 header flag bit 0: strict leader verification enabled.
pub const BSCH_FLAG_STRICT: u8 = 1;

/// `BSCH` v1 binary frame header length in bytes.
pub const BSCH_HEADER_LEN: usize = 16;

/// `BSCH` v1 per-turn record length in bytes (`turn[8] + leader_key[32] + stake[8]`).
pub const BSCH_RECORD_LEN: usize = 48;

/// Maximum leader turns permitted in one `BSCH` v1 binary frame (matching `node/schedule.blood`).
pub const BSCH_MAX_RECORDS: usize = 256;

/// Turns in one push to Blood Node: as many as a frame holds, so that the node does without us for more than three minutes.
pub const BSCH_PUSH_LOOKAHEAD_TURNS: usize = BSCH_MAX_RECORDS;

/// So many of them lie behind the newest block. A node that starts looks at an older one first.
const PUSH_LOOKBACK_TURNS: u64 = 32;

/// A push that is due every 12 seconds comes at once if the network is this many turns away from the last one.
const PUSH_JUMP_TURNS: u64 = 64;

/// How far the network goes while the node sees no blocks, a little slower than it does.
const SLOT_MS: u64 = 230;

const MINIMUM_SLOTS_PER_EPOCH: u64 = 32;
const LIVE_POLL_INTERVAL: Duration = Duration::from_secs(2);
const PUSH_INTERVAL: Duration = Duration::from_secs(12);
const HTTP_TIMEOUT: Duration = Duration::from_secs(3);
const MANIFEST_RETRY_COOLDOWN: Duration = Duration::from_secs(180);
const SOURCE_MANIFEST: &str = "chacha20-manifest";
const SOURCE_ESTIMATE: &str = "chacha20-nvme";
const NEXT_EPOCH_PRELOAD_WINDOW_SLOTS: u64 = 10_000;
const STRICT_MIN_MATCHED_TURNS: u64 = 4;
const MIN_PUSH_ACCURACY_BPS: u64 = 9_000;
const MAX_AUDITED_TURNS_CACHE: usize = 8_192;
const MAX_OBSERVED_PROBE_SAMPLES: usize = 64;
const STATUS_UPCOMING_COUNT: usize = 8;

/// Parsed contents of `SysvarEpochSchedu1e111111111111111111111111`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SolanaEpochSchedule {
    pub slots_per_epoch: u64,
    pub leader_schedule_slot_offset: u64,
    pub warmup: bool,
    pub first_normal_epoch: u64,
    pub first_normal_slot: u64,
}

impl Default for SolanaEpochSchedule {
    /// Solana mainnet-beta `EpochSchedule` (`warmup = false`, `first_normal_epoch = 0`,
    /// `first_normal_slot = 0`, `slots_per_epoch = 432_000`).
    fn default() -> Self {
        Self {
            slots_per_epoch: DEFAULT_SLOTS_PER_EPOCH,
            leader_schedule_slot_offset: DEFAULT_SLOTS_PER_EPOCH,
            warmup: false,
            first_normal_epoch: 0,
            first_normal_slot: 0,
        }
    }
}

impl SolanaEpochSchedule {
    /// Returns the epoch containing `slot`.
    pub fn get_epoch(&self, slot: u64) -> u64 {
        let slots_per_epoch = self.slots_per_epoch.max(NUM_CONSECUTIVE_LEADER_SLOTS);
        if slot < self.first_normal_slot {
            let scaled = (slot + MINIMUM_SLOTS_PER_EPOCH) / MINIMUM_SLOTS_PER_EPOCH;
            let trailing = scaled.leading_zeros();
            let epoch = (u64::BITS - 1 - trailing) as u64;
            epoch.min(self.first_normal_epoch)
        } else {
            self.first_normal_epoch + (slot - self.first_normal_slot) / slots_per_epoch
        }
    }

    /// Returns the first slot of `epoch`.
    pub fn get_first_slot_in_epoch(&self, epoch: u64) -> u64 {
        if epoch <= self.first_normal_epoch {
            let shift = epoch.min(62);
            ((1u64 << shift) - 1).saturating_mul(MINIMUM_SLOTS_PER_EPOCH)
        } else {
            self.first_normal_slot
                .saturating_add((epoch - self.first_normal_epoch).saturating_mul(self.slots_per_epoch))
        }
    }

    /// Returns the number of slots in `epoch`.
    pub fn get_slots_in_epoch(&self, epoch: u64) -> u64 {
        if epoch < self.first_normal_epoch {
            MINIMUM_SLOTS_PER_EPOCH.saturating_mul(1u64 << epoch.min(58))
        } else {
            self.slots_per_epoch.max(NUM_CONSECUTIVE_LEADER_SLOTS)
        }
    }

    /// Returns the zero-based offset of `slot` within its epoch.
    pub fn get_slot_index_in_epoch(&self, slot: u64) -> u64 {
        let epoch = self.get_epoch(slot);
        slot.saturating_sub(self.get_first_slot_in_epoch(epoch))
    }

    /// Returns the leader-schedule epoch whose stakes are frozen at `slot`.
    pub fn get_leader_schedule_epoch(&self, slot: u64) -> u64 {
        if slot < self.first_normal_slot {
            self.get_epoch(slot).saturating_add(1)
        } else {
            let slots_per_epoch = self.slots_per_epoch.max(NUM_CONSECUTIVE_LEADER_SLOTS);
            self.first_normal_epoch
                + (slot - self.first_normal_slot + self.leader_schedule_slot_offset)
                    / slots_per_epoch
        }
    }
}

/// Computed Solana leader schedule for a single epoch (one entry per 4-slot turn).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EpochSchedule {
    pub epoch: u64,
    pub first_slot: u64,
    pub slots_per_epoch: u64,
    /// Leader turns `(validator_identity_pubkey, active_stake_lamports)` indexed by `(slot - first_slot) / 4`.
    pub turns: Vec<([u8; 32], u64)>,
    pub total_stake: u64,
    pub active_validators: usize,
}

impl EpochSchedule {
    /// Returns the scheduled `(leader_pubkey, active_stake_lamports)` for `slot`, if `slot` falls in this epoch.
    pub fn leader_for_slot(&self, slot: u64) -> Option<([u8; 32], u64)> {
        if slot < self.first_slot {
            return None;
        }
        let offset = slot - self.first_slot;
        if offset >= self.slots_per_epoch {
            return None;
        }
        let idx = (offset / NUM_CONSECUTIVE_LEADER_SLOTS) as usize;
        self.turns.get(idx).copied()
    }

    /// Returns the scheduled `(leader_pubkey, active_stake_lamports)` for `turn` (`turn = slot / 4`).
    pub fn leader_for_turn(&self, turn: u64) -> Option<([u8; 32], u64)> {
        let slot = turn.checked_mul(NUM_CONSECUTIVE_LEADER_SLOTS)?;
        self.leader_for_slot(slot)
    }

    /// Reconstructs an `EpochSchedule` from cached `turns` stored in RocksDB.
    pub fn from_cached_turns(
        epoch: u64,
        first_slot: u64,
        slots_per_epoch: u64,
        turns: Vec<([u8; 32], u64)>,
    ) -> Self {
        let mut by_validator: HashMap<[u8; 32], u64> = HashMap::new();
        for &(pk, stake) in &turns {
            let entry = by_validator.entry(pk).or_insert(0);
            if stake > *entry {
                *entry = stake;
            }
        }
        let total_stake = by_validator
            .values()
            .copied()
            .fold(0u64, u64::saturating_add);
        let active_validators = by_validator.len();
        Self {
            epoch,
            first_slot,
            slots_per_epoch,
            turns,
            total_stake,
            active_validators,
        }
    }
}

/// Exact Agave `agave_random::range::UniformU64Sampler::new_like_instance_sample`.
struct UniformU64Sampler {
    range_end: u64,
    zone: u64,
}

impl UniformU64Sampler {
    fn new(range_end: u64) -> Self {
        let ints_to_reject = (u64::MAX - range_end + 1) % range_end;
        let zone = u64::MAX - ints_to_reject;
        Self { range_end, zone }
    }

    #[inline]
    fn sample(&self, rng: &mut impl RngCore) -> u64 {
        loop {
            let tmp = (rng.next_u64() as u128) * (self.range_end as u128);
            let hi = (tmp >> 64) as u64;
            let lo = tmp as u64;
            if lo <= self.zone {
                return hi;
            }
        }
    }
}

/// Exact Agave `agave_random::weighted::WeightedU64Index` (bit-identical to `rand <= 0.8.5`).
struct WeightedU64Index {
    cumulative_weights: Vec<u64>,
    sampler: UniformU64Sampler,
}

impl WeightedU64Index {
    fn new(mut weights: Vec<u64>) -> Result<Self> {
        let mut total_weight = 0u64;
        for weight in weights.iter_mut() {
            total_weight = total_weight
                .checked_add(*weight)
                .ok_or_else(|| anyhow!("WeightedU64Index total weight overflow"))?;
            *weight = total_weight;
        }
        if weights.pop().is_none() || total_weight == 0 {
            bail!("WeightedU64Index requires non-empty positive weights");
        }
        Ok(Self {
            cumulative_weights: weights,
            sampler: UniformU64Sampler::new(total_weight),
        })
    }

    #[inline]
    fn sample(&self, rng: &mut impl RngCore) -> usize {
        let chosen = self.sampler.sample(rng);
        self.cumulative_weights.partition_point(|w| *w <= chosen)
    }
}

/// Exact Agave `solana-leader-schedule::sort_stakes`:
/// sorts descending by `stake` (`r_stake.cmp(l_stake)`), tie-breaking descending by `pubkey`
/// (`r_id.cmp(l_id)`), and deduplicates identical `(pubkey, stake)` entries.
pub fn sort_stakes(stakes: &mut Vec<([u8; 32], u64)>) {
    stakes.sort_unstable_by(|(l_id, l_stake), (r_id, r_stake)| {
        if r_stake == l_stake {
            r_id.cmp(l_id)
        } else {
            r_stake.cmp(l_stake)
        }
    });
    stakes.dedup_by(|(l_id, l_stake), (r_id, r_stake)| r_stake == l_stake && r_id == l_id);
}

/// Exact Agave SIMD-0180 vote-keyed stake sort (`leader-schedule/src/lib.rs::sort_stakes`):
/// sorts `(vote_pubkey, node_pubkey, stake)` descending by `stake`, tie-breaking descending by
/// `vote_pubkey` (`r_vote.cmp(l_vote)`), and deduplicates identical `(vote_pubkey, stake)` entries.
pub fn sort_vote_stakes(stakes: &mut Vec<([u8; 32], [u8; 32], u64)>) {
    stakes.sort_unstable_by(|(l_vote, _, l_stake), (r_vote, _, r_stake)| {
        if r_stake == l_stake {
            r_vote.cmp(l_vote)
        } else {
            r_stake.cmp(l_stake)
        }
    });
    stakes.dedup_by(|(l_vote, _, l_stake), (r_vote, _, r_stake)| {
        r_stake == l_stake && r_vote == l_vote
    });
}

/// Computes the deterministic Agave identity-keyed ChaCha20 leader schedule for `epoch`,
/// defaulting `first_slot` to `epoch * slots_per_epoch`.
#[allow(dead_code)]
pub fn compute_epoch_leader_schedule(
    epoch: u64,
    node_stakes: Vec<([u8; 32], u64)>,
    slots_per_epoch: u64,
) -> Result<EpochSchedule> {
    let first_slot = epoch.saturating_mul(slots_per_epoch);
    compute_epoch_leader_schedule_with_first_slot(epoch, node_stakes, slots_per_epoch, first_slot)
}

/// Computes the deterministic Agave identity-keyed ChaCha20 leader schedule for `epoch`
/// with an explicit `first_slot` from `SysvarEpochSchedule`.
pub fn compute_epoch_leader_schedule_with_first_slot(
    epoch: u64,
    mut node_stakes: Vec<([u8; 32], u64)>,
    slots_per_epoch: u64,
    first_slot: u64,
) -> Result<EpochSchedule> {
    if slots_per_epoch < NUM_CONSECUTIVE_LEADER_SLOTS {
        bail!("slots_per_epoch ({slots_per_epoch}) must be >= {NUM_CONSECUTIVE_LEADER_SLOTS}");
    }
    node_stakes.retain(|(id, stake)| *stake > 0 && *id != [0u8; 32]);
    if node_stakes.is_empty() {
        bail!("cannot compute leader schedule for epoch {epoch}: no positive validator stakes");
    }

    sort_stakes(&mut node_stakes);

    let total_stake = node_stakes
        .iter()
        .map(|(_, s)| *s)
        .fold(0u64, u64::saturating_add);
    let active_validators = node_stakes.len();

    let weights: Vec<u64> = node_stakes.iter().map(|(_, s)| *s).collect();
    let weighted = WeightedU64Index::new(weights)
        .map_err(|e| anyhow!("failed to build WeightedU64Index for epoch {epoch}: {e}"))?;

    let mut seed = [0u8; 32];
    seed[0..8].copy_from_slice(&epoch.to_le_bytes());
    let mut rng = ChaChaRng::from_seed(seed);

    let num_turns = (slots_per_epoch / NUM_CONSECUTIVE_LEADER_SLOTS) as usize;
    let mut turns = Vec::with_capacity(num_turns);
    for _ in 0..num_turns {
        let idx = weighted.sample(&mut rng);
        turns.push(node_stakes[idx]);
    }

    Ok(EpochSchedule {
        epoch,
        first_slot,
        slots_per_epoch,
        turns,
        total_stake,
        active_validators,
    })
}

/// Computes the deterministic Agave SIMD-0180 vote-account-address keyed ChaCha20 leader schedule.
///
/// Stakes are sorted descending by stake and tie-broken ascending by `vote_pubkey`, sampled using
/// `ChaChaRng::from_seed(epoch_le_padded_32)` + `WeightedIndex<u64>`, and mapped to each vote
/// account's validator identity (`node_pubkey`) for wire-level leader verification.
pub fn compute_vote_keyed_leader_schedule(
    epoch: u64,
    mut vote_stakes: Vec<([u8; 32], [u8; 32], u64)>,
    slots_per_epoch: u64,
    first_slot: u64,
) -> Result<EpochSchedule> {
    if slots_per_epoch < NUM_CONSECUTIVE_LEADER_SLOTS {
        bail!("slots_per_epoch ({slots_per_epoch}) must be >= {NUM_CONSECUTIVE_LEADER_SLOTS}");
    }
    vote_stakes.retain(|(vote_pk, node_pk, stake)| {
        *stake > 0 && *vote_pk != [0u8; 32] && *node_pk != [0u8; 32]
    });
    if vote_stakes.is_empty() {
        bail!(
            "cannot compute vote-keyed leader schedule for epoch {epoch}: no positive vote stakes"
        );
    }

    sort_vote_stakes(&mut vote_stakes);

    let total_stake = vote_stakes
        .iter()
        .map(|(_, _, s)| *s)
        .fold(0u64, u64::saturating_add);
    let mut unique_nodes: HashSet<[u8; 32]> = HashSet::with_capacity(vote_stakes.len());
    for &(_, node_pk, _) in &vote_stakes {
        unique_nodes.insert(node_pk);
    }
    let active_validators = unique_nodes.len();

    let weights: Vec<u64> = vote_stakes.iter().map(|(_, _, s)| *s).collect();
    let weighted = WeightedU64Index::new(weights)
        .map_err(|e| anyhow!("failed to build vote-keyed WeightedU64Index for epoch {epoch}: {e}"))?;

    let mut seed = [0u8; 32];
    seed[0..8].copy_from_slice(&epoch.to_le_bytes());
    let mut rng = ChaChaRng::from_seed(seed);

    let num_turns = (slots_per_epoch / NUM_CONSECUTIVE_LEADER_SLOTS) as usize;
    let mut turns = Vec::with_capacity(num_turns);
    for _ in 0..num_turns {
        let idx = weighted.sample(&mut rng);
        let (_, node_pk, stake) = vote_stakes[idx];
        turns.push((node_pk, stake));
    }

    Ok(EpochSchedule {
        epoch,
        first_slot,
        slots_per_epoch,
        turns,
        total_stake,
        active_validators,
    })
}

// ---------------------------------------------------------------------------
// Pure-Rust Solana Stake, Vote, and Sysvar Account Parsers
// ---------------------------------------------------------------------------

/// Parsed `Delegation` fields from a `StakeStateV2::Stake` account.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct StakeDelegation {
    pub voter_pubkey: [u8; 32],
    pub stake: u64,
    pub activation_epoch: u64,
    pub deactivation_epoch: u64,
    pub warmup_cooldown_rate: f64,
}

/// One epoch entry from `SysvarStakeHistory1111111111111111111111111`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct StakeHistoryEntry {
    pub epoch: u64,
    pub effective: u64,
    pub activating: u64,
    pub deactivating: u64,
}

/// Result of Agave's `Delegation::stake_activating_and_deactivating` calculation.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct StakeActivationStatus {
    pub effective: u64,
    pub activating: u64,
    pub deactivating: u64,
}

/// Parses validator identity `node_pubkey` from any `VoteStateVersions` bincode account (`V0_23_5`,
/// `V1_14_11`, `V3`, `V4`). Across all Agave vote state versions, `node_pubkey` occupies `[4..36]`.
pub fn parse_vote_node_pubkey(data: &[u8]) -> Option<[u8; 32]> {
    if data.len() < 36 {
        return None;
    }
    let tag = u32::from_le_bytes(data[0..4].try_into().ok()?);
    if tag > 4 {
        return None;
    }
    let mut node_pubkey = [0u8; 32];
    node_pubkey.copy_from_slice(&data[4..36]);
    if node_pubkey == [0u8; 32] {
        return None;
    }
    Some(node_pubkey)
}

/// Parses `StakeStateV2::Stake` (`tag == 2`) delegation metadata from raw Stake account bytes.
///
/// Layout: `tag(4) | Meta(120) | voter_pubkey(32) | stake(8) | activation_epoch(8) |
///          deactivation_epoch(8) | warmup_cooldown_rate(8)`.
pub fn parse_stake_delegation(data: &[u8]) -> Option<StakeDelegation> {
    if data.len() < 188 {
        return None;
    }
    let tag = u32::from_le_bytes(data[0..4].try_into().ok()?);
    if tag != 2 {
        return None;
    }

    let mut voter_pubkey = [0u8; 32];
    voter_pubkey.copy_from_slice(&data[124..156]);
    if voter_pubkey == [0u8; 32] {
        return None;
    }

    let stake = u64::from_le_bytes(data[156..164].try_into().ok()?);
    if stake == 0 {
        return None;
    }
    let activation_epoch = u64::from_le_bytes(data[164..172].try_into().ok()?);
    let deactivation_epoch = u64::from_le_bytes(data[172..180].try_into().ok()?);
    let warmup_cooldown_rate = f64::from_le_bytes(data[180..188].try_into().ok()?);

    Some(StakeDelegation {
        voter_pubkey,
        stake,
        activation_epoch,
        deactivation_epoch,
        warmup_cooldown_rate,
    })
}

/// Parses `SysvarStakeHistory` (`bincode` `Vec<(Epoch, StakeHistoryEntry)>`, max 512 entries).
pub fn parse_stake_history(data: &[u8]) -> Vec<StakeHistoryEntry> {
    if data.len() < 8 {
        return Vec::new();
    }
    let count = u64::from_le_bytes(data[0..8].try_into().unwrap()) as usize;
    let max_fit = (data.len() - 8) / 32;
    let len = count.min(max_fit).min(512);
    let mut out = Vec::with_capacity(len);
    let mut pos = 8usize;
    for _ in 0..len {
        let epoch = u64::from_le_bytes(data[pos..pos + 8].try_into().unwrap());
        let effective = u64::from_le_bytes(data[pos + 8..pos + 16].try_into().unwrap());
        let activating = u64::from_le_bytes(data[pos + 16..pos + 24].try_into().unwrap());
        let deactivating = u64::from_le_bytes(data[pos + 24..pos + 32].try_into().unwrap());
        pos += 32;
        out.push(StakeHistoryEntry {
            epoch,
            effective,
            activating,
            deactivating,
        });
    }
    out
}

/// Parses `SysvarEpochSchedule` (33-byte bincode struct).
pub fn parse_epoch_schedule_sysvar(data: &[u8]) -> Option<SolanaEpochSchedule> {
    if data.len() < 33 {
        return None;
    }
    let slots_per_epoch = u64::from_le_bytes(data[0..8].try_into().ok()?);
    let leader_schedule_slot_offset = u64::from_le_bytes(data[8..16].try_into().ok()?);
    let warmup_byte = data[16];
    if warmup_byte > 1 || slots_per_epoch < NUM_CONSECUTIVE_LEADER_SLOTS {
        return None;
    }
    let first_normal_epoch = u64::from_le_bytes(data[17..25].try_into().ok()?);
    let first_normal_slot = u64::from_le_bytes(data[25..33].try_into().ok()?);
    Some(SolanaEpochSchedule {
        slots_per_epoch,
        leader_schedule_slot_offset,
        warmup: warmup_byte == 1,
        first_normal_epoch,
        first_normal_slot,
    })
}

/// Fast O(1) lookup wrapper over `StakeHistory` entries used during full-mainnet stake aggregation.
struct StakeHistoryLookup {
    by_epoch: HashMap<u64, StakeHistoryEntry>,
}

impl StakeHistoryLookup {
    fn from_slice(entries: &[StakeHistoryEntry]) -> Self {
        let mut by_epoch = HashMap::with_capacity(entries.len());
        for &e in entries {
            by_epoch.insert(e.epoch, e);
        }
        Self { by_epoch }
    }

    #[inline]
    fn get(&self, epoch: u64) -> Option<StakeHistoryEntry> {
        self.by_epoch.get(&epoch).copied()
    }
}

#[inline]
fn warmup_cooldown_rate_for_epoch(
    current_epoch: u64,
    new_rate_activation_epoch: Option<u64>,
) -> f64 {
    match new_rate_activation_epoch {
        Some(activation_epoch) if current_epoch >= activation_epoch => NEW_WARMUP_COOLDOWN_RATE,
        _ => DEFAULT_WARMUP_COOLDOWN_RATE,
    }
}

fn stake_and_activating_lookup(
    delegation: &StakeDelegation,
    target_epoch: u64,
    history: &StakeHistoryLookup,
    new_rate_activation_epoch: Option<u64>,
) -> (u64, u64) {
    let delegated_stake = delegation.stake;
    if delegation.activation_epoch == u64::MAX {
        // Bootstrap stake is effective immediately from genesis.
        return (delegated_stake, 0);
    }
    if delegation.activation_epoch == delegation.deactivation_epoch {
        // Activated and deactivated in the same epoch: never becomes effective.
        return (0, 0);
    }
    if target_epoch == delegation.activation_epoch {
        return (0, delegated_stake);
    }
    if target_epoch < delegation.activation_epoch {
        return (0, 0);
    }

    let Some(mut prev_cluster_stake) = history.get(delegation.activation_epoch) else {
        // Activation epoch predates the 512-epoch StakeHistory window: fully effective.
        return (delegated_stake, 0);
    };

    let mut current_epoch = delegation.activation_epoch;
    let mut current_effective_stake = 0u64;
    let stop_epoch = target_epoch.min(delegation.deactivation_epoch);

    loop {
        current_epoch += 1;
        if prev_cluster_stake.activating == 0 {
            break;
        }
        let remaining_activating = delegated_stake.saturating_sub(current_effective_stake);
        let weight = remaining_activating as f64 / prev_cluster_stake.activating as f64;
        let rate = warmup_cooldown_rate_for_epoch(current_epoch, new_rate_activation_epoch);
        let newly_effective_cluster = prev_cluster_stake.effective as f64 * rate;
        let newly_effective = ((weight * newly_effective_cluster) as u64).max(1);

        current_effective_stake = current_effective_stake
            .saturating_add(newly_effective)
            .min(delegated_stake);

        if current_effective_stake >= delegated_stake {
            current_effective_stake = delegated_stake;
            break;
        }
        if current_epoch >= stop_epoch {
            break;
        }
        match history.get(current_epoch) {
            Some(next_cluster_stake) => prev_cluster_stake = next_cluster_stake,
            None => break,
        }
    }

    (
        current_effective_stake,
        delegated_stake.saturating_sub(current_effective_stake),
    )
}

fn stake_activating_and_deactivating_lookup(
    delegation: &StakeDelegation,
    target_epoch: u64,
    history: &StakeHistoryLookup,
    new_rate_activation_epoch: Option<u64>,
) -> StakeActivationStatus {
    let (effective_stake, activating_stake) =
        stake_and_activating_lookup(delegation, target_epoch, history, new_rate_activation_epoch);

    if target_epoch < delegation.deactivation_epoch {
        return StakeActivationStatus {
            effective: effective_stake,
            activating: activating_stake,
            deactivating: 0,
        };
    }
    if target_epoch == delegation.deactivation_epoch {
        return StakeActivationStatus {
            effective: effective_stake,
            activating: 0,
            deactivating: effective_stake,
        };
    }

    let Some(mut prev_cluster_stake) = history.get(delegation.deactivation_epoch) else {
        // Deactivation epoch predates the 512-epoch StakeHistory window: fully cooled down.
        return StakeActivationStatus {
            effective: 0,
            activating: 0,
            deactivating: 0,
        };
    };

    let mut current_epoch = delegation.deactivation_epoch;
    let mut current_effective_stake = effective_stake;

    loop {
        current_epoch += 1;
        if prev_cluster_stake.deactivating == 0 || current_effective_stake == 0 {
            break;
        }
        let weight = current_effective_stake as f64 / prev_cluster_stake.deactivating as f64;
        let rate = warmup_cooldown_rate_for_epoch(current_epoch, new_rate_activation_epoch);
        let newly_not_effective_cluster = prev_cluster_stake.effective as f64 * rate;
        let newly_not_effective = ((weight * newly_not_effective_cluster) as u64).max(1);

        current_effective_stake = current_effective_stake.saturating_sub(newly_not_effective);
        if current_effective_stake == 0 {
            break;
        }
        if current_epoch >= target_epoch {
            break;
        }
        match history.get(current_epoch) {
            Some(next_cluster_stake) => prev_cluster_stake = next_cluster_stake,
            None => break,
        }
    }

    StakeActivationStatus {
        effective: current_effective_stake,
        activating: 0,
        deactivating: current_effective_stake,
    }
}

/// Exact Agave `Delegation::stake_activating_and_deactivating` computation with explicit SIMD-0093 activation epoch.
#[allow(dead_code)]
pub fn stake_activating_and_deactivating(
    delegation: &StakeDelegation,
    target_epoch: u64,
    history: &[StakeHistoryEntry],
    new_rate_activation_epoch: Option<u64>,
) -> StakeActivationStatus {
    let lookup = StakeHistoryLookup::from_slice(history);
    stake_activating_and_deactivating_lookup(
        delegation,
        target_epoch,
        &lookup,
        new_rate_activation_epoch,
    )
}

/// Returns effective delegated stake lamports for `target_epoch` using the mainnet SIMD-0093 rate boundary.
#[allow(dead_code)]
pub fn effective_stake_for_epoch(
    delegation: &StakeDelegation,
    target_epoch: u64,
    history: &[StakeHistoryEntry],
) -> u64 {
    effective_stake_for_epoch_with_rate(
        delegation,
        target_epoch,
        history,
        Some(NEW_WARMUP_COOLDOWN_RATE_EPOCH),
    )
}

/// Returns effective delegated stake lamports for `target_epoch` with a configurable SIMD-0093 activation epoch.
#[allow(dead_code)]
pub fn effective_stake_for_epoch_with_rate(
    delegation: &StakeDelegation,
    target_epoch: u64,
    history: &[StakeHistoryEntry],
    new_rate_activation_epoch: Option<u64>,
) -> u64 {
    stake_activating_and_deactivating(delegation, target_epoch, history, new_rate_activation_epoch)
        .effective
}

/// Sums effective delegated stake per `voter_pubkey`, joins each `voter_pubkey` to its validator
/// identity `node_pubkey` via mirrored Vote accounts, and returns sorted SIMD-0180 entries
/// `(vote_pubkey, node_pubkey, effective_stake)`.
pub fn aggregate_vote_stakes(
    epoch: u64,
    stakes: &[([u8; 32], StoredAccount)],
    votes: &[([u8; 32], StoredAccount)],
    history: &[StakeHistoryEntry],
) -> Vec<([u8; 32], [u8; 32], u64)> {
    let mut vote_to_node: HashMap<[u8; 32], [u8; 32]> = HashMap::with_capacity(votes.len());
    for (vote_pk, acct) in votes {
        if acct.lamports == 0 || acct.owner != VOTE_PROGRAM_ID {
            continue;
        }
        if let Some(node_pk) = parse_vote_node_pubkey(&acct.data) {
            vote_to_node.insert(*vote_pk, node_pk);
        }
    }

    let lookup = StakeHistoryLookup::from_slice(history);
    let mut by_voter: HashMap<[u8; 32], u64> = HashMap::with_capacity(vote_to_node.len());

    for (_stake_pk, acct) in stakes {
        if acct.lamports == 0 || acct.owner != STAKE_PROGRAM_ID {
            continue;
        }
        let Some(deleg) = parse_stake_delegation(&acct.data) else {
            continue;
        };
        if !vote_to_node.contains_key(&deleg.voter_pubkey) {
            continue;
        }
        let eff = stake_activating_and_deactivating_lookup(
            &deleg,
            epoch,
            &lookup,
            Some(NEW_WARMUP_COOLDOWN_RATE_EPOCH),
        )
        .effective;
        if eff > 0 {
            let entry = by_voter.entry(deleg.voter_pubkey).or_insert(0);
            *entry = entry.saturating_add(eff);
        }
    }

    let mut out: Vec<([u8; 32], [u8; 32], u64)> = by_voter
        .into_iter()
        .filter_map(|(vote_pk, stake)| {
            if stake == 0 {
                return None;
            }
            let &node_pk = vote_to_node.get(&vote_pk)?;
            Some((vote_pk, node_pk, stake))
        })
        .collect();

    sort_vote_stakes(&mut out);
    out
}

/// Sums effective delegated stake per validator identity `node_pubkey` and returns sorted
/// `(node_pubkey, effective_stake)` pairs matching Agave `sort_stakes`.
pub fn aggregate_node_stakes(
    epoch: u64,
    stakes: &[([u8; 32], StoredAccount)],
    votes: &[([u8; 32], StoredAccount)],
    history: &[StakeHistoryEntry],
) -> Vec<([u8; 32], u64)> {
    let vote_stakes = aggregate_vote_stakes(epoch, stakes, votes, history);
    let mut by_node: HashMap<[u8; 32], u64> = HashMap::with_capacity(vote_stakes.len());
    for (_, node_pk, stake) in vote_stakes {
        let entry = by_node.entry(node_pk).or_insert(0);
        *entry = entry.saturating_add(stake);
    }
    let mut out: Vec<([u8; 32], u64)> = by_node
        .into_iter()
        .filter(|(_, stake)| *stake > 0)
        .collect();
    sort_stakes(&mut out);
    out
}

// ---------------------------------------------------------------------------
// Locked `BSCH` v1 Binary Frame Encoder
// ---------------------------------------------------------------------------

/// Encodes a locked `BSCH` v1 binary schedule frame for `POST {node_url}/internal/schedule`.
///
/// Wire layout (little-endian):
/// - `[0..4]`   magic `b"BSCH"`
/// - `[4]`      version `1u8`
/// - `[5]`      flags (`bit 0` = `strict`)
/// - `[6..14]`  `epoch: u64`
/// - `[14..16]` `count: u16` (`1..=256`)
/// - Followed by `count` records of 48 bytes: `turn(u64 LE) | leader_key([u8; 32]) | stake(u64 LE)`.
pub fn encode_bsch_frame(
    epoch: u64,
    strict: bool,
    records: &[(u64, [u8; 32], u64)],
) -> Result<Vec<u8>> {
    if records.is_empty() {
        bail!("BSCH v1 frame requires at least 1 record");
    }
    if records.len() > BSCH_MAX_RECORDS {
        bail!(
            "BSCH v1 record count {} exceeds max {BSCH_MAX_RECORDS}",
            records.len()
        );
    }

    let mut out = Vec::with_capacity(BSCH_HEADER_LEN + records.len() * BSCH_RECORD_LEN);
    out.extend_from_slice(BSCH_MAGIC);
    out.push(BSCH_VERSION);
    out.push(if strict { BSCH_FLAG_STRICT } else { 0u8 });
    out.extend_from_slice(&epoch.to_le_bytes());
    out.extend_from_slice(&(records.len() as u16).to_le_bytes());

    for &(turn, leader_key, stake_lamports) in records {
        if turn == 0 {
            bail!("BSCH v1 turn must be non-zero");
        }
        if leader_key == [0u8; 32] {
            bail!("BSCH v1 leader_key must be non-zero");
        }
        out.extend_from_slice(&turn.to_le_bytes());
        out.extend_from_slice(&leader_key);
        out.extend_from_slice(&stake_lamports.to_le_bytes());
    }

    Ok(out)
}

// ---------------------------------------------------------------------------
// Local Blood Node `/live` Parser (Zero External RPC)
// ---------------------------------------------------------------------------

/// Verified block observations parsed from local Blood Node `GET /live`. `lacks_schedule` says that the node has started and
/// nobody has told it yet who leads.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct LiveObservation {
    pub slot: u64,
    pub blocks: Vec<(u64, [u8; 32])>,
    pub lacks_schedule: bool,
}

fn extract_leader_pubkey_from_badge(val: &Value) -> Option<[u8; 32]> {
    if let Some(arr) = val.as_array() {
        // Blood Node `Badge`: `[id, base58_pubkey, client_id]`
        let name = arr.get(1)?.as_str()?;
        return decode_pubkey(name);
    }
    if let Some(obj) = val.as_object() {
        let name = obj
            .get("name")
            .or_else(|| obj.get("pubkey"))
            .or_else(|| obj.get("leader"))
            .and_then(Value::as_str)?;
        return decode_pubkey(name);
    }
    val.as_str().and_then(decode_pubkey)
}

/// Parses `slot` and cryptographically verified passed blocks (`(slot, leader_pubkey)`) from
/// Blood Node `GET /live` JSON (`node/feed.blood` + `node/feed_blocks.blood`).
pub fn parse_live_observation(body: &[u8]) -> Result<LiveObservation> {
    let root: Value =
        serde_json::from_slice(body).context("failed to parse Blood Node /live JSON")?;
    let mut slot = root.get("slot").and_then(Value::as_u64).unwrap_or(0);
    let mut blocks = Vec::new();

    // Primary Blood Node format (`node/feed_blocks.blood`):
    // `"blocks": [[slot, blockhash, [leader_id, leader_b58, client_id], shreds, txs, sigs, made, late, parent], ...]`
    if let Some(arr) = root.get("blocks").and_then(Value::as_array) {
        for entry in arr {
            if let Some(tuple) = entry.as_array() {
                let Some(blk_slot) = tuple.first().and_then(Value::as_u64) else {
                    continue;
                };
                if blk_slot == 0 {
                    continue;
                }
                let Some(leader_val) = tuple.get(2) else {
                    continue;
                };
                if let Some(leader_pk) = extract_leader_pubkey_from_badge(leader_val) {
                    blocks.push((blk_slot, leader_pk));
                }
            } else if let Some(obj) = entry.as_object() {
                let Some(blk_slot) = obj.get("slot").and_then(Value::as_u64) else {
                    continue;
                };
                if blk_slot == 0 {
                    continue;
                }
                if let Some(leader_val) = obj.get("leader") {
                    if let Some(leader_pk) = extract_leader_pubkey_from_badge(leader_val) {
                        blocks.push((blk_slot, leader_pk));
                    }
                }
            }
        }
    }

    // Secondary compatibility for `"past": [{ slot, leader }]` payloads.
    if blocks.is_empty() {
        if let Some(arr) = root.get("past").and_then(Value::as_array) {
            for entry in arr {
                if let Some(obj) = entry.as_object() {
                    let Some(blk_slot) = obj.get("slot").and_then(Value::as_u64) else {
                        continue;
                    };
                    if blk_slot == 0 {
                        continue;
                    }
                    if let Some(leader_val) = obj.get("leader") {
                        if let Some(leader_pk) = extract_leader_pubkey_from_badge(leader_val) {
                            blocks.push((blk_slot, leader_pk));
                        }
                    }
                }
            }
        }
    }

    // Also inspect the current block on the table when its phase is `"passed"`.
    if let Some(blk) = root.get("block").and_then(Value::as_object) {
        let passed = blk.get("phase").and_then(Value::as_str) == Some("passed");
        let blk_slot = blk.get("slot").and_then(Value::as_u64).unwrap_or(0);
        if blk_slot > slot {
            slot = blk_slot;
        }
        if passed && blk_slot > 0 {
            if let Some(leader_val) = blk.get("leader") {
                if let Some(leader_pk) = extract_leader_pubkey_from_badge(leader_val) {
                    if !blocks.iter().any(|(s, _)| *s == blk_slot) {
                        blocks.push((blk_slot, leader_pk));
                    }
                }
            }
        }
    }

    // Keep live observation tip aligned with the highest verified block slot (not lagging gossip slot).
    for &(blk_slot, _) in &blocks {
        if blk_slot > slot {
            slot = blk_slot;
        }
    }

    let lacks_schedule = root.pointer("/prophet/turns").and_then(Value::as_u64) == Some(0);
    Ok(LiveObservation { slot, blocks, lacks_schedule })
}

// ---------------------------------------------------------------------------
// ScheduleManager & HTTP Status DTOs (`GET /state/schedule`)
// ---------------------------------------------------------------------------

/// Whether a schedule follows from the stakes that the network froze for its epoch. Then it is the network's own one, strict from
/// its first turn on, and a block that somebody else signed is no reason to doubt it. All others are estimates, and have
/// to prove themselves on live blocks first.
fn is_frozen(source: &str) -> bool {
    source == SOURCE_MANIFEST
}

/// One upcoming 4-slot leader turn exposed via `GET /state/schedule`.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpcomingTurnResponse {
    pub turn: u64,
    pub slot: u64,
    pub leader: String,
    pub stake: u64,
}

/// CamelCase JSON status response served by `GET /state/schedule`.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ScheduleStatusResponse {
    pub ready: bool,
    pub epoch: u64,
    pub next_epoch_ready: bool,
    pub source: String,
    pub strict: bool,
    pub accuracy_bps: Option<u64>,
    pub verified_turns: u64,
    pub matched_turns: u64,
    pub mismatched_turns: u64,
    pub last_audited_slot: u64,
    pub total_stake_lamports: u64,
    pub total_stake_sol: f64,
    pub active_validators: usize,
    pub turns_count: usize,
    pub current_slot: u64,
    pub current_turn: u64,
    pub last_push_ms: u64,
    pub push_ok_count: u64,
    pub push_err_count: u64,
    pub last_error: Option<String>,
    pub mirror_backfill_running: bool,
    pub mirror_backfill_done: bool,
    pub upcoming: Vec<UpcomingTurnResponse>,
}

/// Outcome of auditing a batch of newly observed blocks against the active schedule.
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub struct AuditDelta {
    pub newly_audited: u64,
    pub strict_flipped_up: bool,
    pub strict_flipped_down: bool,
}

/// Telemetry for Alpenglow Votor `BBLS` v1 epoch validator set pushes (`POST /internal/votor-epoch`).
#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BlsPushStats {
    pub last_push_ms: u64,
    pub push_ok_count: u64,
    pub push_err_count: u64,
    pub last_pushed_epoch: Option<u64>,
    pub last_error: Option<String>,
}

struct ScheduleRuntime {
    epoch_schedule: SolanaEpochSchedule,
    active_schedule: Option<EpochSchedule>,
    next_schedule: Option<EpochSchedule>,
    active_bls_set: Option<EpochBlsSet>,
    next_bls_set: Option<EpochBlsSet>,
    bls_last_push_ms: u64,
    bls_push_ok_count: u64,
    bls_push_err_count: u64,
    bls_last_pushed_epoch: Option<u64>,
    bls_last_pushed_root: Option<[u8; 32]>,
    bls_last_error: Option<String>,
    next_source: String,
    source: String,
    strict: bool,
    verified_turns: u64,
    matched_turns: u64,
    mismatched_turns: u64,
    last_audited_slot: u64,
    current_slot: u64,
    audited_turns: HashSet<u64>,
    observed_samples: Vec<(u64, [u8; 32])>,
    fallback_probed_for_epoch: bool,
    persisted_active_epoch: Option<u64>,
    pending_push: bool,
    last_push_ms: u64,
    push_ok_count: u64,
    push_err_count: u64,
    last_error: Option<String>,
    mirror_backfill_running: bool,
    mirror_backfill_done: bool,
}

impl Default for ScheduleRuntime {
    fn default() -> Self {
        Self {
            epoch_schedule: SolanaEpochSchedule::default(),
            active_schedule: None,
            next_schedule: None,
            active_bls_set: None,
            next_bls_set: None,
            bls_last_push_ms: 0,
            bls_push_ok_count: 0,
            bls_push_err_count: 0,
            bls_last_pushed_epoch: None,
            bls_last_pushed_root: None,
            bls_last_error: None,
            next_source: "chacha20-nvme".to_string(),
            source: "warming".to_string(),
            strict: false,
            verified_turns: 0,
            matched_turns: 0,
            mismatched_turns: 0,
            last_audited_slot: 0,
            current_slot: 0,
            audited_turns: HashSet::new(),
            observed_samples: Vec::new(),
            fallback_probed_for_epoch: false,
            persisted_active_epoch: None,
            pending_push: false,
            last_push_ms: 0,
            push_ok_count: 0,
            push_err_count: 0,
            last_error: None,
            mirror_backfill_running: false,
            mirror_backfill_done: false,
        }
    }
}

/// Thread-safe Prophet leader schedule state shared between `run_prophet_loop` and `GET /state/schedule`.
pub struct ScheduleManager {
    inner: RwLock<ScheduleRuntime>,
}

impl Default for ScheduleManager {
    fn default() -> Self {
        Self::new()
    }
}

impl ScheduleManager {
    pub fn new() -> Self {
        Self {
            inner: RwLock::new(ScheduleRuntime::default()),
        }
    }

    /// Returns a lock-free JSON status snapshot for `GET /state/schedule`.
    pub fn status(&self) -> ScheduleStatusResponse {
        let rt = self.inner.read().expect("schedule rwlock poisoned");
        let accuracy_bps = if rt.verified_turns > 0 {
            Some(((rt.matched_turns.saturating_mul(10_000)) / rt.verified_turns).min(10_000))
        } else {
            None
        };
        let current_turn = rt.current_slot / NUM_CONSECUTIVE_LEADER_SLOTS;
        let upcoming = collect_upcoming_views(&rt, current_turn, STATUS_UPCOMING_COUNT);

        let (ready, epoch, total_stake_lamports, active_validators, turns_count) =
            match &rt.active_schedule {
                Some(sched) => (
                    true,
                    sched.epoch,
                    sched.total_stake,
                    sched.active_validators,
                    sched.turns.len(),
                ),
                None => (false, 0, 0, 0, 0),
            };
        let total_stake_sol =
            ((total_stake_lamports as f64 / 1_000_000_000.0) * 100.0).round() / 100.0;

        ScheduleStatusResponse {
            ready,
            epoch,
            next_epoch_ready: rt.next_schedule.is_some(),
            source: rt.source.clone(),
            strict: rt.strict,
            accuracy_bps,
            verified_turns: rt.verified_turns,
            matched_turns: rt.matched_turns,
            mismatched_turns: rt.mismatched_turns,
            last_audited_slot: rt.last_audited_slot,
            total_stake_lamports,
            total_stake_sol,
            active_validators,
            turns_count,
            current_slot: rt.current_slot,
            current_turn,
            last_push_ms: rt.last_push_ms,
            push_ok_count: rt.push_ok_count,
            push_err_count: rt.push_err_count,
            last_error: rt.last_error.clone(),
            mirror_backfill_running: rt.mirror_backfill_running,
            mirror_backfill_done: rt.mirror_backfill_done,
            upcoming,
        }
    }

    /// Installs a new active epoch schedule and resets the live self-audit counters. It is strict at once if it `is_frozen`,
    /// and otherwise after it has proved itself against live blocks (`matched_turns >= 4 && mismatched_turns == 0`).
    pub fn set_active_schedule(
        &self,
        schedule: EpochSchedule,
        source: impl Into<String>,
        already_persisted: bool,
    ) {
        let mut rt = self.inner.write().expect("schedule rwlock poisoned");
        let epoch = schedule.epoch;
        rt.active_schedule = Some(schedule);
        rt.source = source.into();
        rt.strict = is_frozen(&rt.source);
        rt.verified_turns = 0;
        rt.matched_turns = 0;
        rt.mismatched_turns = 0;
        rt.last_audited_slot = 0;
        rt.audited_turns.clear();
        rt.observed_samples.clear();
        rt.fallback_probed_for_epoch = false;
        rt.persisted_active_epoch = if already_persisted { Some(epoch) } else { None };
    }

    /// Installs a pre-computed next-epoch schedule (`epoch + 1`) for seamless boundary rollover.
    #[allow(dead_code)]
    pub fn set_next_schedule(&self, schedule: EpochSchedule) {
        self.set_next_schedule_with_source(schedule, "chacha20-nvme");
    }

    /// Installs a pre-computed next-epoch schedule (`epoch + 1`) with an explicit source tag. Frozen stakes never change: if they
    /// do, somebody gave us wrong ones, and what comes of them counts as an estimate.
    pub fn set_next_schedule_with_source(
        &self,
        schedule: EpochSchedule,
        source: impl Into<String>,
    ) {
        let mut rt = self.inner.write().expect("schedule rwlock poisoned");
        let disputed = is_frozen(&rt.next_source)
            && rt
                .next_schedule
                .as_ref()
                .is_some_and(|known| known.epoch == schedule.epoch && known.turns != schedule.turns);
        if disputed {
            warn!(epoch = schedule.epoch, "the stakes of the next epoch are not the ones that we had before");
        }
        rt.next_schedule = Some(schedule);
        rt.next_source = if disputed { SOURCE_ESTIMATE.to_string() } else { source.into() };
    }

    /// Installs a manifest-sourced active schedule. The one that came from a manifest before stays if both say the same, or if live
    /// blocks have proved it: another manifest does not outweigh them.
    fn install_manifest_active_schedule(&self, schedule: EpochSchedule) {
        let mut rt = self.inner.write().expect("schedule rwlock poisoned");
        let proved = rt.matched_turns >= STRICT_MIN_MATCHED_TURNS && rt.mismatched_turns == 0;
        let stays = is_frozen(&rt.source)
            && rt.active_schedule.as_ref().is_some_and(|cur| {
                cur.epoch == schedule.epoch && (proved || cur.turns == schedule.turns)
            });
        if stays {
            rt.last_error = None;
            return;
        }
        let epoch = schedule.epoch;
        rt.active_schedule = Some(schedule);
        rt.source = SOURCE_MANIFEST.to_string();
        rt.strict = true;
        rt.verified_turns = 0;
        rt.matched_turns = 0;
        rt.mismatched_turns = 0;
        rt.last_audited_slot = 0;
        rt.audited_turns.clear();
        rt.observed_samples.clear();
        rt.fallback_probed_for_epoch = false;
        rt.persisted_active_epoch = Some(epoch);
        rt.last_error = None;
        rt.pending_push = true;
    }

    /// Installs the active Alpenglow Votor BLS validator set for the current epoch.
    pub fn set_active_bls_set(&self, set: EpochBlsSet) {
        let mut rt = self.inner.write().expect("schedule rwlock poisoned");
        rt.active_bls_set = Some(set);
    }

    /// Installs the pre-computed next-epoch Alpenglow Votor BLS validator set.
    pub fn set_next_bls_set(&self, set: EpochBlsSet) {
        let mut rt = self.inner.write().expect("schedule rwlock poisoned");
        rt.next_bls_set = Some(set);
    }

    /// Returns a snapshot of the active epoch BLS validator set (`VoteStateV4`), if available.
    pub fn active_bls_set(&self) -> Option<EpochBlsSet> {
        self.inner
            .read()
            .expect("schedule rwlock poisoned")
            .active_bls_set
            .clone()
    }

    /// Returns telemetry counters for `BBLS` v1 pushes to `NODE_URL/internal/votor-epoch`.
    pub fn bls_push_stats(&self) -> BlsPushStats {
        let rt = self.inner.read().expect("schedule rwlock poisoned");
        BlsPushStats {
            last_push_ms: rt.bls_last_push_ms,
            push_ok_count: rt.bls_push_ok_count,
            push_err_count: rt.bls_push_err_count,
            last_pushed_epoch: rt.bls_last_pushed_epoch,
            last_error: rt.bls_last_error.clone(),
        }
    }

    /// Returns `(epoch, root, validators)` when a non-empty `EpochBlsSet` should be pushed to
    /// `NODE_URL/internal/votor-epoch` (either epoch/root changed or periodic push is due).
    fn prepare_bbls_push_payload(
        &self,
        periodic_due: bool,
    ) -> Option<(u64, [u8; 32], Vec<crate::manifest::EpochBlsValidator>)> {
        let rt = self.inner.read().expect("schedule rwlock poisoned");
        let set = rt.active_bls_set.as_ref()?;
        if set.validators.is_empty() {
            return None;
        }
        let changed = rt.bls_last_pushed_epoch != Some(set.epoch)
            || rt.bls_last_pushed_root != Some(set.epoch_validator_set_root);
        if !changed && !periodic_due {
            return None;
        }
        Some((set.epoch, set.epoch_validator_set_root, set.validators.clone()))
    }

    fn record_bls_push_ok(&self, epoch: u64, root: [u8; 32]) {
        let mut rt = self.inner.write().expect("schedule rwlock poisoned");
        rt.bls_push_ok_count += 1;
        rt.bls_last_push_ms = now_unix_ms();
        rt.bls_last_pushed_epoch = Some(epoch);
        rt.bls_last_pushed_root = Some(root);
        rt.bls_last_error = None;
    }

    fn record_bls_push_err(&self, err: String) {
        let mut rt = self.inner.write().expect("schedule rwlock poisoned");
        rt.bls_push_err_count += 1;
        rt.bls_last_error = Some(err);
    }

    /// Promotes `next_schedule` to `active_schedule` when `current_epoch` matches `next_schedule.epoch`.
    fn try_promote_next_epoch(&self, current_epoch: u64) -> bool {
        let mut rt = self.inner.write().expect("schedule rwlock poisoned");
        let matches = rt
            .next_schedule
            .as_ref()
            .map(|s| s.epoch == current_epoch)
            .unwrap_or(false);
        if !matches {
            return false;
        }
        let next = rt.next_schedule.take().unwrap();
        if let Some(next_bls) = rt.next_bls_set.take() {
            if next_bls.epoch == current_epoch {
                rt.active_bls_set = Some(next_bls);
            }
        }
        let promoted_source = if rt.next_source.is_empty() {
            "chacha20-nvme".to_string()
        } else {
            rt.next_source.clone()
        };
        rt.active_schedule = Some(next);
        rt.source = promoted_source;
        rt.strict = is_frozen(&rt.source);
        rt.verified_turns = 0;
        rt.matched_turns = 0;
        rt.mismatched_turns = 0;
        rt.last_audited_slot = 0;
        rt.audited_turns.clear();
        rt.observed_samples.clear();
        rt.fallback_probed_for_epoch = false;
        rt.persisted_active_epoch = Some(current_epoch);
        true
    }

    /// Audits newly observed `(slot, leader_pubkey)` blocks from local Blood Node `/live` against
    /// the active schedule. An estimate is strict while `matched >= 4 && mismatched == 0`. A frozen one stays strict, and what does
    /// not fit is only counted.
    pub fn audit_observed_blocks(&self, blocks: &[(u64, [u8; 32])]) -> AuditDelta {
        let mut rt = self.inner.write().expect("schedule rwlock poisoned");
        if rt.active_schedule.is_none() {
            return AuditDelta::default();
        }

        let prev_strict = rt.strict;
        let mut newly_audited = 0u64;

        for &(blk_slot, observed_leader) in blocks {
            if blk_slot == 0 || observed_leader == [0u8; 32] {
                continue;
            }
            let Some((expected_leader, _)) = rt
                .active_schedule
                .as_ref()
                .and_then(|s| s.leader_for_slot(blk_slot))
            else {
                continue;
            };
            let turn = blk_slot / NUM_CONSECUTIVE_LEADER_SLOTS;
            if turn == 0 || rt.audited_turns.contains(&turn) {
                continue;
            }
            if rt.audited_turns.len() >= MAX_AUDITED_TURNS_CACHE {
                rt.audited_turns.clear();
            }
            rt.audited_turns.insert(turn);

            if rt.observed_samples.len() < MAX_OBSERVED_PROBE_SAMPLES {
                rt.observed_samples.push((blk_slot, observed_leader));
            }

            rt.verified_turns += 1;
            newly_audited += 1;
            if expected_leader == observed_leader {
                rt.matched_turns += 1;
            } else {
                rt.mismatched_turns += 1;
                warn!(
                    slot = blk_slot,
                    turn,
                    expected = %encode_pubkey(&expected_leader),
                    observed = %encode_pubkey(&observed_leader),
                    source = %rt.source,
                    "Prophet live audit mismatch"
                );
            }
            if blk_slot > rt.last_audited_slot {
                rt.last_audited_slot = blk_slot;
            }
        }

        let new_strict = is_frozen(&rt.source)
            || (rt.matched_turns >= STRICT_MIN_MATCHED_TURNS && rt.mismatched_turns == 0);
        rt.strict = new_strict;

        AuditDelta {
            newly_audited,
            strict_flipped_up: !prev_strict && new_strict,
            strict_flipped_down: prev_strict && !new_strict,
        }
    }

    /// Collects rolling `BSCH` v1 push parameters `(epoch, strict, should_push, records)` for `cur_turn`.
    pub fn prepare_push_payload(
        &self,
        cur_turn: u64,
        force_downgrade: bool,
    ) -> Option<(u64, bool, Vec<(u64, [u8; 32], u64)>)> {
        let rt = self.inner.read().expect("schedule rwlock poisoned");
        let active = rt.active_schedule.as_ref()?;
        let accuracy_bps = if rt.verified_turns > 0 {
            (rt.matched_turns.saturating_mul(10_000)) / rt.verified_turns
        } else {
            10_000
        };
        let allowed = force_downgrade
            || is_frozen(&rt.source)
            || accuracy_bps >= MIN_PUSH_ACCURACY_BPS
            || rt.verified_turns < STRICT_MIN_MATCHED_TURNS;
        if !allowed {
            return None;
        }

        let start_turn = cur_turn.saturating_sub(PUSH_LOOKBACK_TURNS).max(1);
        let mut strict = rt.strict;
        let mut records = Vec::with_capacity(BSCH_PUSH_LOOKAHEAD_TURNS);
        for offset in 0..BSCH_PUSH_LOOKAHEAD_TURNS as u64 {
            let turn = start_turn.saturating_add(offset);
            let found = active.leader_for_turn(turn).or_else(|| {
                let found = rt
                    .next_schedule
                    .as_ref()
                    .and_then(|next| next.leader_for_turn(turn));
                // A frame is strict as a whole.
                strict &= found.is_none() || is_frozen(&rt.next_source);
                found
            });
            if let Some((leader_key, stake)) = found {
                if leader_key != [0u8; 32] {
                    records.push((turn, leader_key, stake));
                }
            }
        }
        if records.is_empty() {
            return None;
        }
        Some((active.epoch, strict, records))
    }

    fn set_current_slot(&self, slot: u64) {
        let mut rt = self.inner.write().expect("schedule rwlock poisoned");
        if slot > rt.current_slot {
            rt.current_slot = slot;
        }
    }

    fn set_epoch_schedule(&self, sched: SolanaEpochSchedule) {
        let mut rt = self.inner.write().expect("schedule rwlock poisoned");
        rt.epoch_schedule = sched;
    }

    /// Returns the active `SolanaEpochSchedule` mapping slots to epochs.
    pub fn epoch_schedule(&self) -> SolanaEpochSchedule {
        self.inner
            .read()
            .expect("schedule rwlock poisoned")
            .epoch_schedule
    }

    fn manifest_trigger_snapshot(&self) -> (Option<u64>, Option<u64>, String, u64, u64) {
        let rt = self.inner.read().expect("schedule rwlock poisoned");
        (
            rt.active_schedule.as_ref().map(|s| s.epoch),
            rt.next_schedule.as_ref().map(|s| s.epoch),
            rt.source.clone(),
            rt.verified_turns,
            rt.mismatched_turns,
        )
    }

    fn take_pending_push(&self) -> bool {
        let mut rt = self.inner.write().expect("schedule rwlock poisoned");
        std::mem::take(&mut rt.pending_push)
    }

    /// Returns the currently loaded active epoch, if any.
    pub fn active_epoch(&self) -> Option<u64> {
        self.inner
            .read()
            .expect("schedule rwlock poisoned")
            .active_schedule
            .as_ref()
            .map(|s| s.epoch)
    }

    /// Resolves `(leader_pubkey, stake)` for `slot` from the active or next epoch schedule.
    pub fn leader_for_slot(&self, slot: u64) -> Option<([u8; 32], u64)> {
        let rt = self.inner.read().expect("schedule rwlock poisoned");
        rt.active_schedule
            .as_ref()
            .and_then(|s| s.leader_for_slot(slot))
            .or_else(|| {
                rt.next_schedule
                    .as_ref()
                    .and_then(|s| s.leader_for_slot(slot))
            })
    }

    fn next_epoch(&self) -> Option<u64> {
        self.inner
            .read()
            .expect("schedule rwlock poisoned")
            .next_schedule
            .as_ref()
            .map(|s| s.epoch)
    }

    fn set_backfill_state(&self, running: bool, done: bool) {
        let mut rt = self.inner.write().expect("schedule rwlock poisoned");
        rt.mirror_backfill_running = running;
        rt.mirror_backfill_done = done;
    }

    fn try_start_backfill(&self) -> bool {
        let mut rt = self.inner.write().expect("schedule rwlock poisoned");
        if rt.mirror_backfill_running || rt.mirror_backfill_done {
            return false;
        }
        rt.mirror_backfill_running = true;
        true
    }

    fn record_push_ok(&self) {
        let mut rt = self.inner.write().expect("schedule rwlock poisoned");
        rt.push_ok_count += 1;
        rt.last_push_ms = now_unix_ms();
        rt.last_error = None;
    }

    fn record_push_err(&self, err: String) {
        let mut rt = self.inner.write().expect("schedule rwlock poisoned");
        rt.push_err_count += 1;
        rt.last_error = Some(err);
    }

    fn set_last_error(&self, err: String) {
        let mut rt = self.inner.write().expect("schedule rwlock poisoned");
        rt.last_error = Some(err);
    }

    fn take_verified_schedule_to_persist(&self) -> Option<(u64, String, Vec<([u8; 32], u64)>)> {
        let mut rt = self.inner.write().expect("schedule rwlock poisoned");
        if !rt.strict {
            return None;
        }
        let (epoch, turns) = {
            let active = rt.active_schedule.as_ref()?;
            if rt.persisted_active_epoch == Some(active.epoch) {
                return None;
            }
            (active.epoch, active.turns.clone())
        };
        rt.persisted_active_epoch = Some(epoch);
        Some((epoch, rt.source.clone(), turns))
    }

    fn maybe_claim_fallback_probe(&self) -> Option<(u64, Vec<(u64, [u8; 32])>)> {
        let mut rt = self.inner.write().expect("schedule rwlock poisoned");
        let active_epoch = rt.active_schedule.as_ref()?.epoch;
        if rt.fallback_probed_for_epoch
            || rt.mismatched_turns == 0
            || rt.observed_samples.len() < STRICT_MIN_MATCHED_TURNS as usize
        {
            return None;
        }
        rt.fallback_probed_for_epoch = true;
        Some((active_epoch, rt.observed_samples.clone()))
    }

    fn adopt_verified_fallback(
        &self,
        schedule: EpochSchedule,
        source: String,
        matched_count: u64,
        last_slot: u64,
    ) -> bool {
        let mut rt = self.inner.write().expect("schedule rwlock poisoned");
        let same_epoch = rt
            .active_schedule
            .as_ref()
            .map(|s| s.epoch == schedule.epoch)
            .unwrap_or(false);
        if !same_epoch {
            return false;
        }
        rt.active_schedule = Some(schedule);
        rt.source = source;
        rt.verified_turns = matched_count;
        rt.matched_turns = matched_count;
        rt.mismatched_turns = 0;
        rt.last_audited_slot = rt.last_audited_slot.max(last_slot);
        rt.strict = matched_count >= STRICT_MIN_MATCHED_TURNS;
        rt.persisted_active_epoch = None;
        true
    }
}

fn collect_upcoming_views(
    rt: &ScheduleRuntime,
    cur_turn: u64,
    limit: usize,
) -> Vec<UpcomingTurnResponse> {
    let Some(active) = rt.active_schedule.as_ref() else {
        return Vec::new();
    };
    let start_turn = if cur_turn > 0 {
        cur_turn
    } else {
        (active.first_slot / NUM_CONSECUTIVE_LEADER_SLOTS).max(1)
    };
    let mut out = Vec::with_capacity(limit);
    for offset in 0..limit as u64 {
        let turn = start_turn.saturating_add(offset);
        let found = active.leader_for_turn(turn).or_else(|| {
            rt.next_schedule
                .as_ref()
                .and_then(|next| next.leader_for_turn(turn))
        });
        if let Some((leader_key, stake)) = found {
            out.push(UpcomingTurnResponse {
                turn,
                slot: turn.saturating_mul(NUM_CONSECUTIVE_LEADER_SLOTS),
                leader: encode_pubkey(&leader_key),
                stake,
            });
        }
    }
    out
}

fn now_unix_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

// ---------------------------------------------------------------------------
// NVMe Loading & Frozen-Boundary Computation Helpers
// ---------------------------------------------------------------------------

struct LoadedEpochSchedule {
    schedule: EpochSchedule,
    source: String,
    already_persisted: bool,
    epoch_schedule_sysvar: Option<SolanaEpochSchedule>,
    bls_set: Option<EpochBlsSet>,
}

fn load_epoch_schedule_sysvar_from_db(db: &StateDb) -> Option<SolanaEpochSchedule> {
    db.get_account(&SYSVAR_EPOCH_SCHEDULE_ID)
        .ok()
        .flatten()
        .and_then(|acct| parse_epoch_schedule_sysvar(&acct.data))
}

/// Computes the schedule of `epoch` from the stakes that a snapshot manifest gave us for it, if there are any.
fn compute_from_frozen_stakes(
    db: &StateDb,
    epoch: u64,
    slots_in_epoch: u64,
    first_slot: u64,
) -> Result<Option<EpochSchedule>> {
    if epoch >= SIMD_0180_ACTIVATION_EPOCH {
        if let Some(stakes) = db.get_epoch_vote_stakes(epoch)?.filter(|s| !s.is_empty()) {
            return compute_vote_keyed_leader_schedule(epoch, stakes, slots_in_epoch, first_slot).map(Some);
        }
    }
    let Some(stakes) = db.get_epoch_stakes(epoch)?.filter(|s| !s.is_empty()) else {
        return Ok(None);
    };
    compute_epoch_leader_schedule_with_first_slot(epoch, stakes, slots_in_epoch, first_slot).map(Some)
}

fn load_or_compute_epoch_schedule(
    db: &StateDb,
    epoch: u64,
    fallback_epoch_sched: SolanaEpochSchedule,
    allow_live_mirror_scan: bool,
) -> Result<Option<LoadedEpochSchedule>> {
    let sysvar_sched = load_epoch_schedule_sysvar_from_db(db);
    let es = sysvar_sched.unwrap_or(fallback_epoch_sched);
    let first_slot = es.get_first_slot_in_epoch(epoch);
    let slots_in_epoch = es.get_slots_in_epoch(epoch);

    // 1. The stakes that the network froze for this epoch (< 40 ms). Only snapshot manifests write them to `CF_EPOCH_STAKES`, so
    // they count more than any schedule that we kept.
    if let Some(sched) = compute_from_frozen_stakes(db, epoch, slots_in_epoch, first_slot)? {
        if db.get_epoch_schedule(epoch)?.is_none_or(|(_, turns)| turns != sched.turns) {
            let _ = db.put_epoch_schedule(epoch, SOURCE_MANIFEST, &sched.turns);
        }
        return Ok(Some(LoadedEpochSchedule {
            schedule: sched,
            source: SOURCE_MANIFEST.to_string(),
            already_persisted: true,
            epoch_schedule_sysvar: sysvar_sched,
            bls_set: db.get_epoch_bls_validators(epoch).ok().flatten(),
        }));
    }

    // 2. A schedule that was kept after live blocks had proved it.
    if let Some((cached_source, turns)) = db.get_epoch_schedule(epoch)? {
        if !turns.is_empty() {
            let sched = EpochSchedule::from_cached_turns(epoch, first_slot, slots_in_epoch, turns);
            let source = if cached_source.is_empty() {
                "chacha20-cached".to_string()
            } else {
                cached_source
            };
            let bls_set = db.get_epoch_bls_validators(epoch).ok().flatten();
            return Ok(Some(LoadedEpochSchedule {
                schedule: sched,
                source,
                already_persisted: true,
                epoch_schedule_sysvar: sysvar_sched,
                bls_set,
            }));
        }
    }

    if !allow_live_mirror_scan {
        return Ok(None);
    }

    // 3. Pure NVMe scan of mirrored Stake + Vote + Sysvar accounts (< 80 ms).
    let (stakes, votes, sysvars) = db.scan_mirrored_stake_vote()?;
    if stakes.is_empty() || votes.is_empty() {
        return Ok(None);
    }

    let eff_es = sysvars
        .get(&SYSVAR_EPOCH_SCHEDULE_ID)
        .and_then(|a| parse_epoch_schedule_sysvar(&a.data))
        .or(sysvar_sched)
        .unwrap_or(fallback_epoch_sched);
    let eff_first_slot = eff_es.get_first_slot_in_epoch(epoch);
    let eff_slots = eff_es.get_slots_in_epoch(epoch);

    let history = sysvars
        .get(&SYSVAR_STAKE_HISTORY_ID)
        .map(|a| parse_stake_history(&a.data))
        .or_else(|| {
            db.get_account(&SYSVAR_STAKE_HISTORY_ID)
                .ok()
                .flatten()
                .map(|a| parse_stake_history(&a.data))
        })
        .unwrap_or_default();

    // Solana freezes epoch E's leader schedule from epoch (E - 1)'s effective stakes.
    let stake_epoch = epoch.saturating_sub(1);
    let vote_stakes_for_bls = aggregate_vote_stakes(stake_epoch, &stakes, &votes, &history);
    let bls_set = if !vote_stakes_for_bls.is_empty() {
        let derived = collect_epoch_bls_from_vote_accounts(epoch, &vote_stakes_for_bls, &votes);
        let _ = db.put_epoch_bls_validators(epoch, &derived);
        Some(db.get_frozen_epoch_bls_set(epoch).ok().flatten().unwrap_or(derived))
    } else {
        db.get_epoch_bls_validators(epoch).ok().flatten()
    };

    let sched = if epoch >= SIMD_0180_ACTIVATION_EPOCH {
        if vote_stakes_for_bls.is_empty() {
            return Ok(None);
        }
        compute_vote_keyed_leader_schedule(epoch, vote_stakes_for_bls, eff_slots, eff_first_slot)?
    } else {
        let node_stakes = aggregate_node_stakes(stake_epoch, &stakes, &votes, &history);
        if node_stakes.is_empty() {
            return Ok(None);
        }
        compute_epoch_leader_schedule_with_first_slot(
            epoch,
            node_stakes,
            eff_slots,
            eff_first_slot,
        )?
    };

    // Wait for live self-audit confirmation before caching mid-epoch estimates permanently to disk.
    Ok(Some(LoadedEpochSchedule {
        schedule: sched,
        source: "chacha20-nvme".to_string(),
        already_persisted: false,
        epoch_schedule_sysvar: Some(eff_es),
        bls_set,
    }))
}

/// Tests alternate pure-NVMe derivations (vote-keyed vs identity-keyed, `epoch` vs `epoch - 1`)
/// against live verified blocks when a cold mid-epoch startup sees mismatches. Only returns a
/// candidate if it achieves 100% agreement across all observed turns (`>= 4` matches, `0` mismatches).
fn probe_alternate_nvme_schedules(
    db: &StateDb,
    epoch: u64,
    es: SolanaEpochSchedule,
    samples: &[(u64, [u8; 32])],
) -> Result<Option<(EpochSchedule, String)>> {
    if samples.len() < STRICT_MIN_MATCHED_TURNS as usize {
        return Ok(None);
    }
    let (stakes, votes, sysvars) = db.scan_mirrored_stake_vote()?;
    if stakes.is_empty() || votes.is_empty() {
        return Ok(None);
    }
    let history = sysvars
        .get(&SYSVAR_STAKE_HISTORY_ID)
        .map(|a| parse_stake_history(&a.data))
        .or_else(|| {
            db.get_account(&SYSVAR_STAKE_HISTORY_ID)
                .ok()
                .flatten()
                .map(|a| parse_stake_history(&a.data))
        })
        .unwrap_or_default();

    let first_slot = es.get_first_slot_in_epoch(epoch);
    let slots_in_epoch = es.get_slots_in_epoch(epoch);

    let candidates: [(bool, u64); 3] = if epoch >= SIMD_0180_ACTIVATION_EPOCH {
        [
            (true, epoch),
            (false, epoch.saturating_sub(1)),
            (false, epoch),
        ]
    } else {
        [
            (false, epoch),
            (true, epoch.saturating_sub(1)),
            (true, epoch),
        ]
    };

    for (vote_keyed, stake_epoch) in candidates {
        let sched = if vote_keyed {
            let vs = aggregate_vote_stakes(stake_epoch, &stakes, &votes, &history);
            if vs.is_empty() {
                continue;
            }
            match compute_vote_keyed_leader_schedule(epoch, vs, slots_in_epoch, first_slot) {
                Ok(s) => s,
                Err(_) => continue,
            }
        } else {
            let ns = aggregate_node_stakes(stake_epoch, &stakes, &votes, &history);
            if ns.is_empty() {
                continue;
            }
            match compute_epoch_leader_schedule_with_first_slot(
                epoch,
                ns,
                slots_in_epoch,
                first_slot,
            ) {
                Ok(s) => s,
                Err(_) => continue,
            }
        };

        let all_match = samples
            .iter()
            .all(|&(blk_slot, leader_pk)| sched.leader_for_slot(blk_slot).map(|(k, _)| k) == Some(leader_pk));
        if all_match {
            return Ok(Some((sched, "chacha20-nvme".to_string())));
        }
    }

    Ok(None)
}

// ---------------------------------------------------------------------------
// P2P Snapshot Manifest EpochStakes Sync (Zero External RPC)
// ---------------------------------------------------------------------------

type ManifestEpochEntry = (
    u64,
    u64,
    Vec<([u8; 32], [u8; 32], u64)>,
    Vec<([u8; 32], u64)>,
    Vec<VoteAccountStake>,
);

struct ManifestPersistOutcome {
    persisted: usize,
    target_epoch: u64,
    sysvar_sched: Option<SolanaEpochSchedule>,
    active_sched: Option<EpochSchedule>,
    next_sched: Option<EpochSchedule>,
    active_bls: Option<EpochBlsSet>,
    next_bls: Option<EpochBlsSet>,
}

fn persist_manifest_epoch_entries(
    db: &StateDb,
    fallback_es: SolanaEpochSchedule,
    snapshot_slot: u64,
    current_epoch: u64,
    entries: Vec<ManifestEpochEntry>,
) -> Result<ManifestPersistOutcome> {
    let sysvar_sched = load_epoch_schedule_sysvar_from_db(db);
    let es = sysvar_sched.unwrap_or(fallback_es);
    let target_epoch = if current_epoch > 0 {
        current_epoch
    } else if snapshot_slot > 0 {
        es.get_epoch(snapshot_slot)
    } else {
        entries.iter().map(|(ep, _, _, _, _)| *ep).max().unwrap_or(0)
    };
    let next_epoch = target_epoch.saturating_add(1);

    let mut persisted = 0usize;
    let mut active_sched: Option<EpochSchedule> = None;
    let mut next_sched: Option<EpochSchedule> = None;
    let mut active_bls: Option<EpochBlsSet> = None;
    let mut next_bls: Option<EpochBlsSet> = None;

    for (epoch, total_stake, vote_stakes, node_stakes, vote_account_stakes) in entries {
        if vote_stakes.is_empty() && node_stakes.is_empty() {
            debug!(
                epoch,
                total_stake,
                "skipping empty P2P manifest EpochStakes entry"
            );
            continue;
        }

        if !vote_stakes.is_empty() {
            db.put_epoch_vote_stakes(epoch, &vote_stakes)?;
        }
        if !node_stakes.is_empty() {
            db.put_epoch_stakes(epoch, &node_stakes)?;
        }

        let bls_set = if !vote_account_stakes.is_empty() {
            let set = collect_epoch_bls_validators(epoch, &vote_account_stakes);
            db.put_frozen_epoch_bls_set(epoch, &set)?;
            Some(set)
        } else {
            None
        };

        let first_slot = es.get_first_slot_in_epoch(epoch);
        let slots_in_epoch = es.get_slots_in_epoch(epoch);
        let sched = if epoch >= SIMD_0180_ACTIVATION_EPOCH {
            if !vote_stakes.is_empty() {
                compute_vote_keyed_leader_schedule(epoch, vote_stakes, slots_in_epoch, first_slot)?
            } else {
                compute_epoch_leader_schedule_with_first_slot(
                    epoch,
                    node_stakes,
                    slots_in_epoch,
                    first_slot,
                )?
            }
        } else if !node_stakes.is_empty() {
            compute_epoch_leader_schedule_with_first_slot(
                epoch,
                node_stakes,
                slots_in_epoch,
                first_slot,
            )?
        } else {
            compute_vote_keyed_leader_schedule(epoch, vote_stakes, slots_in_epoch, first_slot)?
        };

        db.put_epoch_schedule(epoch, SOURCE_MANIFEST, &sched.turns)?;
        debug!(
            epoch,
            total_stake,
            computed_total_stake = sched.total_stake,
            validators = sched.active_validators,
            turns = sched.turns.len(),
            "persisted manifest EpochStakes and ChaCha20 schedule"
        );
        persisted += 1;

        if epoch == target_epoch {
            active_sched = Some(sched);
            active_bls = bls_set;
        } else if epoch == next_epoch {
            next_sched = Some(sched);
            next_bls = bls_set;
        }
    }

    if persisted == 0 {
        bail!("P2P snapshot manifest contained no non-empty EpochStakes entries");
    }

    Ok(ManifestPersistOutcome {
        persisted,
        target_epoch,
        sysvar_sched,
        active_sched,
        next_sched,
        active_bls,
        next_bls,
    })
}

/// Fetches frozen `VersionedEpochStakes` from a P2P Solana snapshot manifest (zero external RPC),
/// persists all extracted epochs and exact ChaCha20 schedules into `CF_EPOCH_STAKES`, and installs
/// `active_schedule` (`current_epoch`) and `next_schedule` (`current_epoch + 1`) on `manager`.
pub async fn sync_epoch_stakes_from_manifest(
    db: &Arc<StateDb>,
    manager: &Arc<ScheduleManager>,
    cfg: &SnapshotConfig,
    current_epoch: u64,
) -> Result<usize> {
    let expected_epoch = (current_epoch > 0).then_some(current_epoch);
    let fetched = crate::snapshot::fetch_manifest_epoch_stakes_p2p(cfg, expected_epoch)
        .await
        .context("failed to fetch EpochStakes from P2P snapshot manifest")?;

    if fetched.epochs.is_empty() {
        bail!(
            "P2P snapshot manifest from {} (slot {}) contained no EpochStakes entries",
            fetched.peer_label,
            fetched.snapshot_slot
        );
    }

    let peer_label = fetched.peer_label;
    let snapshot_slot = fetched.snapshot_slot;
    let bytes_downloaded = fetched.bytes_downloaded;
    let manifest_epoch_count = fetched.epochs.len();
    let bank_header = fetched.bank_header;
    let entries: Vec<ManifestEpochEntry> = fetched
        .epochs
        .into_iter()
        .map(|ep| {
            (
                ep.epoch,
                ep.total_stake,
                ep.vote_stakes,
                ep.node_stakes,
                ep.vote_account_stakes,
            )
        })
        .collect();

    let db_clone = Arc::clone(db);
    let fallback_es = manager.epoch_schedule();
    let outcome = tokio::task::spawn_blocking(move || {
        if let Some(hdr) = bank_header {
            if let Err(err) =
                db_clone.note_bank_anchor(hdr.slot, hdr.block_height, hdr.transaction_count)
            {
                warn!(snapshot_slot, error = %err, "failed persisting block height from P2P manifest");
            }
            if let Err(err) = db_clone.put_bank_supply(hdr.slot, hdr.capitalization) {
                warn!(
                    snapshot_slot,
                    capitalization = hdr.capitalization,
                    error = %err,
                    "failed persisting Bank capitalization from P2P manifest"
                );
            }
            if let Ok(json_bytes) = encode_bank_inflation_json(&hdr.inflation) {
                if let Err(err) = db_clone.put_bank_inflation(&json_bytes) {
                    warn!(
                        snapshot_slot,
                        error = %err,
                        "failed persisting Bank inflation config from P2P manifest"
                    );
                }
            }
        }
        persist_manifest_epoch_entries(&db_clone, fallback_es, snapshot_slot, current_epoch, entries)
    })
    .await
    .context("P2P manifest EpochStakes persistence task panicked")??;

    if let Some(sysvar_es) = outcome.sysvar_sched {
        manager.set_epoch_schedule(sysvar_es);
    }
    if snapshot_slot > 0 {
        manager.set_current_slot(snapshot_slot);
    }
    if let Some(active) = outcome.active_sched {
        manager.install_manifest_active_schedule(active);
    }
    if let Some(next) = outcome.next_sched {
        manager.set_next_schedule_with_source(next, SOURCE_MANIFEST);
    }
    if let Some(active_bls) = outcome.active_bls {
        manager.set_active_bls_set(active_bls);
    }
    if let Some(next_bls) = outcome.next_bls {
        manager.set_next_bls_set(next_bls);
    }

    info!(
        peer = %peer_label,
        snapshot_slot,
        bytes_downloaded,
        epochs = manifest_epoch_count,
        current_epoch = outcome.target_epoch,
        "synced frozen EpochStakes from P2P snapshot manifest"
    );

    Ok(outcome.persisted)
}

// ---------------------------------------------------------------------------
// Zero-RPC Prophet Background Loop
// ---------------------------------------------------------------------------

async fn push_bsch_frame(
    client: &Client,
    push_url: &str,
    send_key: &str,
    epoch: u64,
    strict: bool,
    records: &[(u64, [u8; 32], u64)],
) -> Result<()> {
    let payload = encode_bsch_frame(epoch, strict, records)?;
    let mut req = client
        .post(push_url)
        .header("content-type", "application/octet-stream")
        .body(payload);
    if !send_key.is_empty() {
        req = req.header("x-send-key", send_key);
    }
    let resp = req
        .send()
        .await
        .with_context(|| format!("failed to POST BSCH frame to {push_url}"))?;
    let status = resp.status();
    if !status.is_success() {
        let body = resp.text().await.unwrap_or_default();
        bail!("POST {push_url} returned HTTP {status}: {body}");
    }
    Ok(())
}

/// Pushes a binary `BBLS` v1 Alpenglow Votor epoch validator set frame to
/// `POST {node_url}/internal/votor-epoch` with `X-Send-Key`.
pub async fn push_bbls_frame(
    client: &Client,
    push_url: &str,
    send_key: &str,
    epoch: u64,
    validators: &[crate::manifest::EpochBlsValidator],
) -> Result<()> {
    let payload = encode_bbls_frame(epoch, validators)?;
    let mut req = client
        .post(push_url)
        .header("content-type", "application/octet-stream")
        .body(payload);
    if !send_key.is_empty() {
        req = req.header("x-send-key", send_key);
    }
    let resp = req
        .send()
        .await
        .with_context(|| format!("failed to POST BBLS frame to {push_url}"))?;
    let status = resp.status();
    if !status.is_success() {
        let body = resp.text().await.unwrap_or_default();
        bail!("POST {push_url} returned HTTP {status}: {body}");
    }
    Ok(())
}

/// Scans local `Vote1111...` accounts in `StateDb` for `VoteStateV4` compressed BLS12-381
/// public keys, persists and installs the resulting SIMD-0357 `EpochBlsSet` into `StateDb`
/// and `ScheduleManager`, and pushes the binary `BBLS` v1 payload to `node/internal/votor-epoch`.
pub async fn scan_and_push_vote_accounts_bls(
    db: &Arc<StateDb>,
    manager: &Arc<ScheduleManager>,
    client: &Client,
    votor_push_url: &str,
    send_key: &str,
    epoch: u64,
) -> Result<Option<EpochBlsSet>> {
    let db_scan = Arc::clone(db);
    let bls_set = tokio::task::spawn_blocking(move || db_scan.scan_vote_accounts_for_bls(epoch))
        .await
        .context("vote account BLS scan task panicked")??;

    if bls_set.total_validators == 0 && bls_set.validators.is_empty() {
        return Ok(None);
    }

    let db_persist = Arc::clone(db);
    let set_to_persist = bls_set.clone();
    let _ = tokio::task::spawn_blocking(move || {
        db_persist.put_epoch_bls_validators(set_to_persist.epoch, &set_to_persist)
    })
    .await;

    manager.set_active_bls_set(bls_set.clone());

    if !bls_set.validators.is_empty() && !votor_push_url.is_empty() {
        match push_bbls_frame(
            client,
            votor_push_url,
            send_key,
            bls_set.epoch,
            &bls_set.validators,
        )
        .await
        {
            Ok(()) => {
                manager.record_bls_push_ok(bls_set.epoch, bls_set.epoch_validator_set_root);
                info!(
                    epoch = bls_set.epoch,
                    total_validators = bls_set.total_validators,
                    bls_validators = bls_set.validators.len(),
                    "pushed scanned Vote1111 BBLS v1 validator set to node/internal/votor-epoch"
                );
            }
            Err(err) => {
                let msg = format!("{err:#}");
                manager.record_bls_push_err(msg.clone());
                warn!(
                    epoch = bls_set.epoch,
                    bls_validators = bls_set.validators.len(),
                    error = %msg,
                    "failed to push scanned Vote1111 BBLS v1 validator set; will retry"
                );
            }
        }
    }

    Ok(Some(bls_set))
}

/// Whether the BLS set in use has to be looked up anew: there is none for `epoch`, or the chain froze another one.
fn bls_set_is_out_of_date(epoch: u64, active: Option<&EpochBlsSet>, frozen: Option<&EpochBlsSet>) -> bool {
    active.is_none_or(|s| {
        s.epoch != epoch
            || s.validators.is_empty()
            || frozen.is_some_and(|f| f.epoch_validator_set_root != s.epoch_validator_set_root)
    })
}

/// Boot-time and periodic epoch-transition mainnet `Vote1111...` BLS scanner task.
///
/// Runs immediately on startup (and re-scans on every epoch transition or while the active
/// BLS set is empty), calling `StateDb::scan_vote_accounts_for_bls(current_epoch)` and pushing
/// the resulting `BBLS` v1 payload to `POST {node_url}/internal/votor-epoch` so `/v1/alpenglow`
/// and `/v1/proof/epoch` serve live mainnet validator data instead of `0`.
pub async fn run_bls_scanner_loop(
    db: Arc<StateDb>,
    manager: Arc<ScheduleManager>,
    node_url: String,
    send_key: String,
    snapshot_active: Arc<AtomicBool>,
    shutdown: Arc<AtomicBool>,
) {
    let base = node_url.trim().trim_end_matches('/').to_string();
    let votor_push_url = if base.is_empty() {
        String::new()
    } else {
        format!("{base}/internal/votor-epoch")
    };

    let client = match Client::builder()
        .connect_timeout(HTTP_TIMEOUT)
        .timeout(HTTP_TIMEOUT)
        .user_agent("blood-state-bls-scanner/0.1")
        .build()
    {
        Ok(c) => c,
        Err(err) => {
            warn!(error = %err, "failed to construct BLS scanner HTTP client");
            return;
        }
    };

    let mut last_scanned_epoch: Option<u64> = None;
    let mut last_pushed_epoch: Option<u64> = None;

    info!(
        votor_push_url = %votor_push_url,
        "Vote1111 boot-time and epoch-transition BLS scanner loop started"
    );

    while !shutdown.load(Ordering::Acquire) {
        if snapshot_active.load(Ordering::Acquire) {
            sleep_interruptible(Duration::from_secs(5), &shutdown).await;
            continue;
        }

        let slot = manager
            .status()
            .current_slot
            .max(db.indexed_slot())
            .max(db.snapshot_slot());
        let current_epoch = if slot > 0 {
            manager.epoch_schedule().get_epoch(slot)
        } else {
            manager.active_epoch().unwrap_or(0)
        };

        let active_bls = manager.active_bls_set();
        // Every layer brings the keys that the chain froze. If they differ from the ones in use, they take their place at once.
        let db_frozen = Arc::clone(&db);
        let frozen = tokio::task::spawn_blocking(move || db_frozen.get_frozen_epoch_bls_set(current_epoch))
            .await
            .ok()
            .and_then(Result::ok)
            .flatten();
        let need_scan = last_scanned_epoch != Some(current_epoch)
            || bls_set_is_out_of_date(current_epoch, active_bls.as_ref(), frozen.as_ref());

        if need_scan {
            match scan_and_push_vote_accounts_bls(
                &db,
                &manager,
                &client,
                &votor_push_url,
                &send_key,
                current_epoch,
            )
            .await
            {
                Ok(Some(set)) => {
                    if !set.validators.is_empty() {
                        last_scanned_epoch = Some(current_epoch);
                        if manager.bls_push_stats().last_pushed_epoch == Some(current_epoch) {
                            last_pushed_epoch = Some(current_epoch);
                        }
                    } else if set.total_validators > 0 {
                        // Vote accounts exist but none have BLS keys yet; avoid tight re-scans.
                        last_scanned_epoch = Some(current_epoch);
                    }
                }
                Ok(None) => {
                    debug!(
                        epoch = current_epoch,
                        "Vote1111 BLS scanner found no vote accounts yet; will retry"
                    );
                }
                Err(err) => {
                    warn!(
                        epoch = current_epoch,
                        error = %err,
                        "Vote1111 BLS scan failed; will retry"
                    );
                }
            }
        } else if last_pushed_epoch != Some(current_epoch) && !votor_push_url.is_empty() {
            if let Some(set) = active_bls {
                if !set.validators.is_empty() {
                    match push_bbls_frame(
                        &client,
                        &votor_push_url,
                        &send_key,
                        set.epoch,
                        &set.validators,
                    )
                    .await
                    {
                        Ok(()) => {
                            manager.record_bls_push_ok(set.epoch, set.epoch_validator_set_root);
                            last_pushed_epoch = Some(current_epoch);
                        }
                        Err(err) => {
                            let msg = format!("{err:#}");
                            manager.record_bls_push_err(msg);
                        }
                    }
                }
            }
        }

        let sleep_dur = if last_scanned_epoch == Some(current_epoch)
            && (votor_push_url.is_empty() || last_pushed_epoch == Some(current_epoch))
        {
            Duration::from_secs(30)
        } else {
            Duration::from_secs(5)
        };
        sleep_interruptible(sleep_dur, &shutdown).await;
    }

    info!("Vote1111 BLS scanner loop stopped");
}

/// Zero-RPC Prophet loop:
/// 1. Polls local Blood Node `GET {node_url}/live` every 2s for current slot + verified passed blocks.
/// 2. Ensures `CF_EPOCH_STAKES` Stake/Vote/Sysvar mirror is populated (running one-time non-blocking
///    background backfill on pre-existing NVMe DBs).
/// 3. Loads or computes the ChaCha20 epoch leader schedule purely from RocksDB NVMe, and that of `epoch + 1` as soon as
///    a snapshot has brought its stakes.
/// 4. Continuously self-audits predictions against verified blocks on `/live` (an estimate is strict while
///    `matched >= 4 && mismatched == 0`, a schedule from frozen stakes always).
/// 5. Automatically bootstraps or self-heals frozen `VersionedEpochStakes` directly from P2P Solana
///    snapshot manifests (cold start, live audit drift, or late-epoch `epoch + 1` preload).
/// 6. Pushes rolling 256-turn `BSCH` v1 binary frames to `POST {node_url}/internal/schedule` every 12s
///    (and immediately on manifest sync, epoch rollover, `strict` transitions, or when the node has started).
pub async fn run_prophet_loop(
    db: Arc<StateDb>,
    manager: Arc<ScheduleManager>,
    node_url: String,
    send_key: String,
    snapshot_active: Arc<AtomicBool>,
    snapshot_config: SnapshotConfig,
    shutdown: Arc<AtomicBool>,
) {
    let base = node_url.trim().trim_end_matches('/').to_string();
    let live_url = format!("{base}/live");
    let push_url = format!("{base}/internal/schedule");
    let votor_push_url = format!("{base}/internal/votor-epoch");

    let client = match Client::builder()
        .connect_timeout(HTTP_TIMEOUT)
        .timeout(HTTP_TIMEOUT)
        .user_agent("blood-state-prophet/0.1")
        .build()
    {
        Ok(c) => c,
        Err(err) => {
            warn!(error = %err, "failed to construct Prophet HTTP client");
            manager.set_last_error(format!("http client init failed: {err}"));
            return;
        }
    };

    if db.is_stake_vote_mirrored() {
        manager.set_backfill_state(false, true);
    }

    let mut last_push_at: Option<Instant> = None;
    let mut last_push_turn = 0;
    let mut head: Option<(u64, Instant)> = None;
    let mut looked_twice: Option<u64> = None;
    let mut last_compute_attempt_at: Option<Instant> = None;
    let mut last_manifest_attempt: Option<(u64, Instant)> = None;

    info!(live_url = %live_url, push_url = %push_url, "Prophet 0-RPC ChaCha20 leader schedule loop started");

    while !shutdown.load(Ordering::Acquire) {
        // 1. Trigger one-time background Stake/Vote mirror backfill on already-bootstrapped NVMe DBs.
        if db.is_snapshot_ready()
            && !snapshot_active.load(Ordering::Acquire)
            && !db.is_stake_vote_mirrored()
            && manager.try_start_backfill()
        {
            let db_clone = Arc::clone(&db);
            let mgr_clone = Arc::clone(&manager);
            let cancel_clone = Arc::clone(&shutdown);
            info!("starting one-time background CF_EPOCH_STAKES Stake/Vote mirror backfill");
            tokio::task::spawn_blocking(move || {
                match db_clone.backfill_stake_vote_mirror_from_accounts(&cancel_clone) {
                    Ok((stakes, votes)) => {
                        let done = db_clone.is_stake_vote_mirrored();
                        mgr_clone.set_backfill_state(false, done);
                        info!(
                            stakes,
                            votes,
                            done,
                            "finished CF_EPOCH_STAKES Stake/Vote mirror backfill"
                        );
                    }
                    Err(err) => {
                        mgr_clone.set_backfill_state(false, false);
                        mgr_clone.set_last_error(format!("mirror backfill failed: {err}"));
                        warn!(error = %err, "CF_EPOCH_STAKES mirror backfill failed");
                    }
                }
            });
        } else if db.is_stake_vote_mirrored() {
            manager.set_backfill_state(false, true);
        }

        // 2. Poll local Blood Node `/live` (zero external RPC).
        let obs = match client.get(&live_url).send().await {
            Ok(resp) if resp.status().is_success() => match resp.bytes().await {
                Ok(bytes) => match parse_live_observation(&bytes) {
                    Ok(parsed) => parsed,
                    Err(err) => {
                        debug!(error = %err, "failed to parse Blood Node /live payload");
                        LiveObservation::default()
                    }
                },
                Err(err) => {
                    debug!(error = %err, "failed to read Blood Node /live body");
                    LiveObservation::default()
                }
            },
            Ok(resp) => {
                debug!(status = %resp.status(), "Blood Node /live returned non-2xx");
                LiveObservation::default()
            }
            Err(err) => {
                debug!(error = %err, "Blood Node /live poll failed");
                LiveObservation::default()
            }
        };

        // The newest block that the node has checked tells where the network is, and after it the clock. What the gossip says has to
        // do only before there was any block at all, because it costs nothing to say anything there.
        if let Some(top) = obs.blocks.iter().map(|&(blk_slot, _)| blk_slot).max() {
            if head.is_none_or(|(known, _)| known != top) {
                head = Some((top, Instant::now()));
            }
        }
        let kept = db.indexed_slot().max(db.snapshot_slot());
        let slot = match head {
            Some((top, seen)) => top + seen.elapsed().as_millis() as u64 / SLOT_MS,
            None if kept > 0 => kept,
            None => obs.slot,
        };

        if slot == 0 {
            sleep_interruptible(LIVE_POLL_INTERVAL, &shutdown).await;
            continue;
        }
        manager.set_current_slot(slot);

        let cur_es = manager.epoch_schedule();
        let current_epoch = cur_es.get_epoch(slot);
        let slot_in_epoch = cur_es.get_slot_index_in_epoch(slot);
        let slots_in_epoch = cur_es.get_slots_in_epoch(current_epoch);
        let cur_turn = (slot / NUM_CONSECUTIVE_LEADER_SLOTS).max(1);
        let mut force_push = manager.take_pending_push()
            || obs.lacks_schedule
            || cur_turn.abs_diff(last_push_turn) > PUSH_JUMP_TURNS;
        let mut force_downgrade_push = false;

        // 3. Load or compute active schedule for `current_epoch`.
        let need_active = manager.active_epoch() != Some(current_epoch);
        if need_active {
            if manager.try_promote_next_epoch(current_epoch) {
                info!(epoch = current_epoch, "promoted pre-computed next epoch schedule");
                force_push = true;
            } else {
                let retry_due = last_compute_attempt_at
                    .map(|t| t.elapsed() >= Duration::from_secs(10))
                    .unwrap_or(true);
                if retry_due {
                    last_compute_attempt_at = Some(Instant::now());
                    let db_clone = Arc::clone(&db);
                    // Wait until the full Stake/Vote mirror backfill finishes on pre-existing NVMe DBs
                    // so we never compute a partial schedule from an in-progress mirror scan.
                    let allow_scan = !snapshot_active.load(Ordering::Acquire)
                        && (!db.is_snapshot_ready() || db.is_stake_vote_mirrored());
                    let res = tokio::task::spawn_blocking(move || {
                        load_or_compute_epoch_schedule(&db_clone, current_epoch, cur_es, allow_scan)
                    })
                    .await;
                    match res {
                        Ok(Ok(Some(loaded))) => {
                            if let Some(sysvar_es) = loaded.epoch_schedule_sysvar {
                                manager.set_epoch_schedule(sysvar_es);
                            }
                            info!(
                                epoch = loaded.schedule.epoch,
                                source = %loaded.source,
                                validators = loaded.schedule.active_validators,
                                turns = loaded.schedule.turns.len(),
                                "loaded active ChaCha20 epoch leader schedule"
                            );
                            manager.set_active_schedule(
                                loaded.schedule,
                                loaded.source,
                                loaded.already_persisted,
                            );
                            if let Some(bls_set) = loaded.bls_set {
                                manager.set_active_bls_set(bls_set);
                            }
                            force_push = true;
                        }
                        Ok(Ok(None)) => {}
                        Ok(Err(err)) => {
                            warn!(epoch = current_epoch, error = %err, "failed to compute epoch schedule");
                            manager.set_last_error(format!("schedule compute error: {err}"));
                        }
                        Err(err) => {
                            warn!(error = %err, "schedule compute task panicked");
                        }
                    }
                }
            }
        }

        // 4. The schedule of `epoch + 1`, as soon as its stakes are here, and once more when the epoch comes to its end. By then
        // hundreds of snapshots have brought them, and they have to be the same.
        let next_epoch = cur_es
            .get_leader_schedule_epoch(slot)
            .max(current_epoch.saturating_add(1));
        let near_epoch_end =
            slots_in_epoch.saturating_sub(slot_in_epoch) < NEXT_EPOCH_PRELOAD_WINDOW_SLOTS;
        let look_again = near_epoch_end && looked_twice != Some(next_epoch);

        if (look_again || manager.next_epoch() != Some(next_epoch))
            && !snapshot_active.load(Ordering::Acquire)
        {
            let db_clone = Arc::clone(&db);
            let es_copy = manager.epoch_schedule();
            let res = tokio::task::spawn_blocking(move || {
                load_or_compute_epoch_schedule(&db_clone, next_epoch, es_copy, false)
            })
            .await;

            match res {
                Ok(Ok(Some(next))) => {
                    info!(
                        next_epoch = next.schedule.epoch,
                        source = %next.source,
                        validators = next.schedule.active_validators,
                        look_again,
                        "loaded next epoch ChaCha20 leader schedule"
                    );
                    manager.set_next_schedule_with_source(next.schedule, next.source);
                    if let Some(next_bls) = next.bls_set {
                        manager.set_next_bls_set(next_bls);
                    }
                    if look_again {
                        looked_twice = Some(next_epoch);
                    }
                }
                Ok(Ok(None)) => {}
                Ok(Err(err)) => {
                    debug!(next_epoch, error = %err, "next-epoch precompute deferred");
                }
                Err(err) => {
                    warn!(error = %err, "next-epoch precompute task panicked");
                }
            }
        }

        // 5. Live self-audit against verified blocks observed on local Blood Node `/live`.
        if !obs.blocks.is_empty() {
            let delta = manager.audit_observed_blocks(&obs.blocks);
            if delta.strict_flipped_up {
                info!(
                    epoch = current_epoch,
                    "Prophet live self-audit verified >= 4 consecutive turns with 0 mismatches; enabling strict mode"
                );
                force_push = true;
                if let Some((ep, src, turns)) = manager.take_verified_schedule_to_persist() {
                    let db_clone = Arc::clone(&db);
                    tokio::task::spawn_blocking(move || {
                        if let Err(err) = db_clone.put_epoch_schedule(ep, &src, &turns) {
                            warn!(epoch = ep, error = %err, "failed to persist verified epoch schedule");
                        }
                    });
                }
            } else if delta.strict_flipped_down {
                warn!(
                    epoch = current_epoch,
                    "Prophet live self-audit observed mismatch; immediately dropping strict mode"
                );
                force_push = true;
                force_downgrade_push = true;
            }
        }

        // 6. Mid-epoch cold-start fallback probe (pure NVMe, zero external RPC).
        if let Some((probe_epoch, samples)) = manager.maybe_claim_fallback_probe() {
            if !snapshot_active.load(Ordering::Acquire) {
                let db_clone = Arc::clone(&db);
                let es_copy = manager.epoch_schedule();
                let sample_count = samples.len() as u64;
                let max_sample_slot = samples.iter().map(|(s, _)| *s).max().unwrap_or(0);
                let res = tokio::task::spawn_blocking(move || {
                    probe_alternate_nvme_schedules(&db_clone, probe_epoch, es_copy, &samples)
                })
                .await;
                if let Ok(Ok(Some((sched, src)))) = res {
                    info!(
                        epoch = probe_epoch,
                        matched_samples = sample_count,
                        "Prophet alternate pure-NVMe schedule matched 100% of live observed turns"
                    );
                    if manager.adopt_verified_fallback(sched, src, sample_count, max_sample_slot) {
                        force_push = true;
                        if let Some((ep, psrc, turns)) = manager.take_verified_schedule_to_persist() {
                            let db_clone = Arc::clone(&db);
                            tokio::task::spawn_blocking(move || {
                                let _ = db_clone.put_epoch_schedule(ep, &psrc, &turns);
                            });
                        }
                    }
                }
            }
        }

        // 6b. Automatic P2P snapshot manifest EpochStakes sync (zero external RPC).
        // Triggers automatically when `!snapshot_active` and cooldown elapsed if:
        //   (a) cold start (`active_epoch != Some(current_epoch)` and no cached vote stakes),
        //   (b) live self-audit saw `mismatched_turns >= 2` on an estimate, or that one turn in ten does not fit a frozen one, or
        //   (c) within `NEXT_EPOCH_PRELOAD_WINDOW_SLOTS` of epoch end and `next_epoch` is missing.
        let manifest_cooldown_elapsed = match last_manifest_attempt {
            Some((attempted_epoch, at)) if attempted_epoch == current_epoch => {
                at.elapsed() >= MANIFEST_RETRY_COOLDOWN
            }
            _ => true,
        };
        if !snapshot_active.load(Ordering::Acquire)
            && !shutdown.load(Ordering::Acquire)
            && manifest_cooldown_elapsed
        {
            let (active_ep, next_ep_loaded, active_src, verified_turns, mismatched_turns) =
                manager.manifest_trigger_snapshot();

            let need_cold_manifest = if active_ep != Some(current_epoch) {
                let db_clone = Arc::clone(&db);
                tokio::task::spawn_blocking(move || {
                    db_clone
                        .get_epoch_vote_stakes(current_epoch)
                        .ok()
                        .flatten()
                        .map(|v| v.is_empty())
                        .unwrap_or(true)
                })
                .await
                .unwrap_or(false)
            } else {
                false
            };

            let need_heal_manifest = active_ep == Some(current_epoch)
                && mismatched_turns >= 2
                && (!is_frozen(&active_src) || mismatched_turns * 10 > verified_turns);

            let need_next_epoch_manifest = near_epoch_end && next_ep_loaded != Some(next_epoch);

            let need_bank_header = if !need_cold_manifest && !need_heal_manifest && !need_next_epoch_manifest {
                let db_clone = Arc::clone(&db);
                tokio::task::spawn_blocking(move || {
                    db_clone.get_bank_supply().ok().flatten().is_none()
                        || db_clone.get_bank_inflation().ok().flatten().is_none()
                })
                .await
                .unwrap_or(false)
            } else {
                false
            };

            let trigger_reason = if need_cold_manifest {
                Some("cold_start")
            } else if need_heal_manifest {
                Some("audit_mismatch_self_heal")
            } else if need_next_epoch_manifest {
                Some("next_epoch_preload")
            } else if need_bank_header {
                Some("missing_bank_header")
            } else {
                None
            };

            if let Some(reason) = trigger_reason {
                info!(
                    epoch = current_epoch,
                    reason,
                    "triggering automatic P2P snapshot manifest EpochStakes sync"
                );
                match sync_epoch_stakes_from_manifest(
                    &db,
                    &manager,
                    &snapshot_config,
                    current_epoch,
                )
                .await
                {
                    Ok(epochs_synced) => {
                        last_manifest_attempt = Some((current_epoch, Instant::now()));
                        let _ = manager.take_pending_push();
                        info!(
                            epoch = current_epoch,
                            reason,
                            epochs_synced,
                            "P2P snapshot manifest sync complete; pushing frame and auditing on next tick"
                        );
                        force_push = true;
                    }
                    Err(err) => {
                        last_manifest_attempt = Some((current_epoch, Instant::now()));
                        let msg = format!("P2P manifest sync failed ({reason}): {err:#}");
                        manager.set_last_error(msg.clone());
                        warn!(
                            epoch = current_epoch,
                            reason,
                            error = %msg,
                            cooldown_secs = MANIFEST_RETRY_COOLDOWN.as_secs(),
                            "automatic P2P snapshot manifest sync failed; retrying after cooldown"
                        );
                    }
                }
            }
        }

        // 7. Rolling 256-turn `BSCH` v1 push to `POST {node_url}/internal/schedule`.
        let push_due = force_push
            || last_push_at
                .map(|t| t.elapsed() >= PUSH_INTERVAL)
                .unwrap_or(true);
        if push_due {
            if let Some((epoch, strict, records)) =
                manager.prepare_push_payload(cur_turn, force_downgrade_push)
            {
                last_push_turn = cur_turn;
                match push_bsch_frame(&client, &push_url, &send_key, epoch, strict, &records).await
                {
                    Ok(()) => {
                        manager.record_push_ok();
                        last_push_at = Some(Instant::now());
                        debug!(
                            epoch,
                            strict,
                            cur_turn,
                            count = records.len(),
                            "pushed BSCH v1 leader schedule frame to Blood Node"
                        );
                    }
                    Err(err) => {
                        let msg = format!("{err:#}");
                        manager.record_push_err(msg.clone());
                        last_push_at = Some(Instant::now());
                        warn!(epoch, strict, error = %msg, "failed to push BSCH v1 frame to Blood Node");
                    }
                }
            }
        }

        // 7b. Alpenglow Votor `BBLS` v1 epoch BLS validator push alongside `BSCH` to
        // `POST {node_url}/internal/votor-epoch` (with `X-Send-Key`).
        if let Some((bls_epoch, bls_root, bls_validators)) =
            manager.prepare_bbls_push_payload(push_due)
        {
            match push_bbls_frame(
                &client,
                &votor_push_url,
                &send_key,
                bls_epoch,
                &bls_validators,
            )
            .await
            {
                Ok(()) => {
                    manager.record_bls_push_ok(bls_epoch, bls_root);
                    debug!(
                        epoch = bls_epoch,
                        validators = bls_validators.len(),
                        "pushed BBLS v1 epoch BLS validator set to Blood Node /internal/votor-epoch"
                    );
                }
                Err(err) => {
                    let msg = format!("{err:#}");
                    manager.record_bls_push_err(msg.clone());
                    debug!(
                        epoch = bls_epoch,
                        error = %msg,
                        "BBLS v1 push to /internal/votor-epoch deferred"
                    );
                }
            }
        }

        sleep_interruptible(LIVE_POLL_INTERVAL, &shutdown).await;
    }

    info!("Prophet 0-RPC ChaCha20 leader schedule loop stopped");
}

async fn sleep_interruptible(dur: Duration, shutdown: &AtomicBool) {
    let step = Duration::from_millis(200);
    let mut remaining = dur;
    while !remaining.is_zero() {
        if shutdown.load(Ordering::Acquire) {
            return;
        }
        let chunk = remaining.min(step);
        tokio::time::sleep(chunk).await;
        remaining = remaining.saturating_sub(chunk);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::{
        SYSVAR_CLOCK_ID, SYSVAR_EPOCH_SCHEDULE_ID, SYSVAR_STAKE_HISTORY_ID,
    };
    use crate::types::SYSTEM_PROGRAM_ID;
    use axum::body::Bytes;
    use axum::extract::State as AxumState;
    use axum::http::{HeaderMap, StatusCode};
    use axum::routing::{get, post};
    use axum::Router;
    use std::sync::Mutex;
    use tempfile::tempdir;
    use tokio::net::TcpListener;

    fn make_vote_account_data(tag: u32, node_pubkey: [u8; 32]) -> Vec<u8> {
        let mut data = vec![0u8; 128];
        data[0..4].copy_from_slice(&tag.to_le_bytes());
        data[4..36].copy_from_slice(&node_pubkey);
        data
    }

    fn make_stake_account_data(
        tag: u32,
        voter_pubkey: [u8; 32],
        stake: u64,
        activation_epoch: u64,
        deactivation_epoch: u64,
        rate: f64,
    ) -> Vec<u8> {
        let mut data = vec![0u8; 200];
        data[0..4].copy_from_slice(&tag.to_le_bytes());
        data[124..156].copy_from_slice(&voter_pubkey);
        data[156..164].copy_from_slice(&stake.to_le_bytes());
        data[164..172].copy_from_slice(&activation_epoch.to_le_bytes());
        data[172..180].copy_from_slice(&deactivation_epoch.to_le_bytes());
        data[180..188].copy_from_slice(&rate.to_le_bytes());
        data
    }

    fn encode_stake_history(entries: &[StakeHistoryEntry]) -> Vec<u8> {
        let mut buf = Vec::with_capacity(8 + entries.len() * 32);
        buf.extend_from_slice(&(entries.len() as u64).to_le_bytes());
        for e in entries {
            buf.extend_from_slice(&e.epoch.to_le_bytes());
            buf.extend_from_slice(&e.effective.to_le_bytes());
            buf.extend_from_slice(&e.activating.to_le_bytes());
            buf.extend_from_slice(&e.deactivating.to_le_bytes());
        }
        buf
    }

    fn encode_epoch_schedule(es: &SolanaEpochSchedule) -> Vec<u8> {
        let mut buf = Vec::with_capacity(33);
        buf.extend_from_slice(&es.slots_per_epoch.to_le_bytes());
        buf.extend_from_slice(&es.leader_schedule_slot_offset.to_le_bytes());
        buf.push(u8::from(es.warmup));
        buf.extend_from_slice(&es.first_normal_epoch.to_le_bytes());
        buf.extend_from_slice(&es.first_normal_slot.to_le_bytes());
        buf
    }

    fn stored(slot: u64, lamports: u64, owner: [u8; 32], data: Vec<u8>) -> StoredAccount {
        StoredAccount {
            slot,
            lamports,
            owner,
            executable: false,
            rent_epoch: 0,
            sure: true,
            stale: false,
            data,
        }
    }

    #[test]
    fn sort_stakes_orders_descending_stake_then_descending_pubkey() {
        let pk_low = [0x01u8; 32];
        let pk_mid = [0x02u8; 32];
        let pk_high = [0x03u8; 32];

        let mut stakes = vec![
            (pk_high, 500),
            (pk_low, 500),
            (pk_mid, 1_000),
            (pk_mid, 500),
            (pk_mid, 500), // duplicate must dedup
        ];
        sort_stakes(&mut stakes);
        assert_eq!(
            stakes,
            vec![(pk_mid, 1_000), (pk_high, 500), (pk_mid, 500), (pk_low, 500)]
        );

        let mut vote_stakes = vec![
            (pk_high, pk_low, 700),
            (pk_low, pk_high, 700),
            (pk_mid, pk_mid, 900),
            (pk_low, pk_high, 700), // duplicate must dedup
        ];
        sort_vote_stakes(&mut vote_stakes);
        assert_eq!(
            vote_stakes,
            vec![
                (pk_mid, pk_mid, 900),
                (pk_high, pk_low, 700),
                (pk_low, pk_high, 700),
            ]
        );
    }

    #[test]
    fn chacha20_leader_schedule_is_deterministic_and_matches_exact_seed_vector() {
        let id_a = [0x10u8; 32];
        let id_b = [0x20u8; 32];
        let id_c = [0x30u8; 32];

        let input_1 = vec![(id_c, 100), (id_a, 300), (id_b, 300), ([0x40; 32], 0)];
        let input_2 = vec![(id_b, 300), (id_c, 100), (id_a, 300)];

        let s1 = compute_epoch_leader_schedule(900, input_1, 400).unwrap();
        let s2 = compute_epoch_leader_schedule(900, input_2, 400).unwrap();
        assert_eq!(s1, s2);
        assert_eq!(s1.turns.len(), 100);
        assert_eq!(s1.total_stake, 700);
        assert_eq!(s1.active_validators, 3);
        assert_eq!(s1.first_slot, 900 * 400);

        // Verify exact Agave ChaChaRng::from_seed + WeightedU64Index sampling vector directly
        // (tie-break descending by pubkey: id_b before id_a).
        let ordered = vec![(id_b, 300u64), (id_a, 300u64), (id_c, 100u64)];
        let weights = vec![300u64, 300u64, 100u64];
        let dist = WeightedU64Index::new(weights).unwrap();
        let mut seed = [0u8; 32];
        seed[0..8].copy_from_slice(&900u64.to_le_bytes());
        let mut rng = ChaChaRng::from_seed(seed);
        for turn_idx in 0..100 {
            let expected = ordered[dist.sample(&mut rng)];
            assert_eq!(s1.turns[turn_idx], expected);
            // All 4 consecutive slots in the turn map to the exact same leader.
            let base_slot = s1.first_slot + (turn_idx as u64) * 4;
            for sub in 0..4 {
                assert_eq!(s1.leader_for_slot(base_slot + sub), Some(expected));
            }
        }

        // Verify exact official Agave `agave_random::weighted::WeightedU64Index` test vectors.
        let mut rng_agave = ChaChaRng::from_seed([16u8; 32]);
        let idx_100 = WeightedU64Index::new((0u64..100).map(|_| 1u64).collect()).unwrap();
        let got_100: Vec<usize> = (0..10).map(|_| idx_100.sample(&mut rng_agave)).collect();
        assert_eq!(got_100, vec![95, 2, 28, 92, 17, 64, 2, 78, 75, 42]);

        let mut rng_agave2 = ChaChaRng::from_seed([16u8; 32]);
        let idx_1k = WeightedU64Index::new((0u64..1_000).collect()).unwrap();
        let got_1k: Vec<usize> = (0..10).map(|_| idx_1k.sample(&mut rng_agave2)).collect();
        assert_eq!(got_1k, vec![975, 160, 534, 962, 420, 805, 172, 884, 871, 654]);

        // Different epoch seed produces a distinct schedule.
        let s_other =
            compute_epoch_leader_schedule(901, vec![(id_a, 300), (id_b, 300), (id_c, 100)], 400)
                .unwrap();
        assert_ne!(s1.turns, s_other.turns);

        // SIMD-0180 vote-keyed schedule breaks ties descending on vote_pubkey while emitting node_pubkey.
        let vote_1 = [0x01u8; 32];
        let vote_2 = [0x02u8; 32];
        let vk = compute_vote_keyed_leader_schedule(
            900,
            vec![(vote_2, id_a, 500), (vote_1, id_b, 500)],
            40,
            900 * 40,
        )
        .unwrap();
        assert_eq!(vk.turns.len(), 10);
        assert_eq!(vk.active_validators, 2);
        assert_eq!(vk.total_stake, 1_000);
        assert!(vk.turns.iter().all(|(pk, _)| *pk == id_a || *pk == id_b));
    }

    #[test]
    fn parse_vote_node_pubkey_handles_all_versions_and_rejects_invalid() {
        let node = [0xABu8; 32];
        for tag in 0u32..=4u32 {
            let buf = make_vote_account_data(tag, node);
            assert_eq!(parse_vote_node_pubkey(&buf), Some(node));
        }

        // Tag > 4 rejected
        let bad_tag = make_vote_account_data(5, node);
        assert_eq!(parse_vote_node_pubkey(&bad_tag), None);

        // Short buffer rejected
        assert_eq!(parse_vote_node_pubkey(&[0u8; 35]), None);

        // Zero node pubkey rejected
        let zero_node = make_vote_account_data(2, [0u8; 32]);
        assert_eq!(parse_vote_node_pubkey(&zero_node), None);
    }

    #[test]
    fn parse_stake_delegation_and_effective_stake_warmup_cooldown_simd0093() {
        let voter = [0xCDu8; 32];
        let raw = make_stake_account_data(2, voter, 1_000_000, 600, u64::MAX, 0.25);
        let parsed = parse_stake_delegation(&raw).expect("valid StakeStateV2::Stake");
        assert_eq!(parsed.voter_pubkey, voter);
        assert_eq!(parsed.stake, 1_000_000);
        assert_eq!(parsed.activation_epoch, 600);
        assert_eq!(parsed.deactivation_epoch, u64::MAX);
        assert!((parsed.warmup_cooldown_rate - 0.25).abs() < 1e-12);

        // Non-Stake enum variant (1 = Initialized) or short buffer rejected.
        let init_only = make_stake_account_data(1, voter, 1_000_000, 600, u64::MAX, 0.25);
        assert_eq!(parse_stake_delegation(&init_only), None);
        assert_eq!(parse_stake_delegation(&raw[..187]), None);

        // Bootstrap stake is immediately fully active.
        let bootstrap = StakeDelegation {
            voter_pubkey: voter,
            stake: 500_000,
            activation_epoch: u64::MAX,
            deactivation_epoch: u64::MAX,
            warmup_cooldown_rate: 0.25,
        };
        assert_eq!(effective_stake_for_epoch(&bootstrap, 10, &[]), 500_000);

        // Same-epoch activation and deactivation -> 0 effective.
        let cancelled = StakeDelegation {
            voter_pubkey: voter,
            stake: 500_000,
            activation_epoch: 600,
            deactivation_epoch: 600,
            warmup_cooldown_rate: 0.25,
        };
        assert_eq!(effective_stake_for_epoch(&cancelled, 601, &[]), 0);

        // Pre-SIMD-0093 warmup (epoch 500 < 565 -> 25% rate):
        // Cluster effective = 10_000, activating = 5_000; our stake = 5_000 (weight = 1.0).
        // At epoch 501, newly effective = 10_000 * 0.25 = 2_500 -> effective = 2_500.
        let pre_history = vec![
            StakeHistoryEntry {
                epoch: 500,
                effective: 10_000,
                activating: 5_000,
                deactivating: 0,
            },
            StakeHistoryEntry {
                epoch: 501,
                effective: 12_500,
                activating: 2_500,
                deactivating: 0,
            },
        ];
        let pre_deleg = StakeDelegation {
            voter_pubkey: voter,
            stake: 5_000,
            activation_epoch: 500,
            deactivation_epoch: u64::MAX,
            warmup_cooldown_rate: 0.25,
        };
        assert_eq!(effective_stake_for_epoch(&pre_deleg, 500, &pre_history), 0);
        assert_eq!(
            effective_stake_for_epoch(&pre_deleg, 501, &pre_history),
            2_500
        );
        assert_eq!(
            effective_stake_for_epoch(&pre_deleg, 502, &pre_history),
            5_000
        );

        // Post-SIMD-0093 warmup + cooldown (epoch 700 >= 565 -> 9% rate):
        // Cluster effective = 10_000, activating = 2_000; our stake = 2_000 (weight = 1.0).
        // At epoch 701, newly effective = 10_000 * 0.09 = 900.
        // At epoch 702, cluster effective = 10_900, activating = 1_100 -> newly effective = 981 -> total 1_881.
        // Deactivating at epoch 705 (fully active = 2_000): at epoch 705 still effective = 2_000;
        // at epoch 706, cluster effective = 10_000, deactivating = 2_000 -> cooled down = 900 -> remaining 1_100.
        let post_history = vec![
            StakeHistoryEntry {
                epoch: 700,
                effective: 10_000,
                activating: 2_000,
                deactivating: 0,
            },
            StakeHistoryEntry {
                epoch: 701,
                effective: 10_900,
                activating: 1_100,
                deactivating: 0,
            },
            StakeHistoryEntry {
                epoch: 702,
                effective: 11_881,
                activating: 119,
                deactivating: 0,
            },
            StakeHistoryEntry {
                epoch: 705,
                effective: 10_000,
                activating: 0,
                deactivating: 2_000,
            },
        ];
        let post_raw = encode_stake_history(&post_history);
        let reparsed_history = parse_stake_history(&post_raw);
        assert_eq!(reparsed_history, post_history);

        let post_deleg = StakeDelegation {
            voter_pubkey: voter,
            stake: 2_000,
            activation_epoch: 700,
            deactivation_epoch: 705,
            warmup_cooldown_rate: 0.25,
        };
        assert_eq!(
            effective_stake_for_epoch(&post_deleg, 701, &reparsed_history),
            900
        );
        assert_eq!(
            effective_stake_for_epoch(&post_deleg, 702, &reparsed_history),
            1_881
        );
        // On deactivation epoch 705 itself, stake is still effective while cooling down.
        let status_705 = stake_activating_and_deactivating(
            &post_deleg,
            705,
            &reparsed_history,
            Some(NEW_WARMUP_COOLDOWN_RATE_EPOCH),
        );
        assert_eq!(status_705.effective, 2_000);
        assert_eq!(status_705.deactivating, 2_000);
        // One epoch after deactivation (706), 9% of 10_000 = 900 cooled down -> 1_100 effective.
        assert_eq!(
            effective_stake_for_epoch(&post_deleg, 706, &reparsed_history),
            1_100
        );

        // EpochSchedule sysvar round-trip.
        let es = SolanaEpochSchedule::default();
        let es_raw = encode_epoch_schedule(&es);
        assert_eq!(parse_epoch_schedule_sysvar(&es_raw), Some(es));
        assert_eq!(es.get_epoch(432_000 * 900 + 17), 900);
        assert_eq!(es.get_first_slot_in_epoch(900), 432_000 * 900);
        assert_eq!(es.get_slot_index_in_epoch(432_000 * 900 + 17), 17);
        assert_eq!(es.get_leader_schedule_epoch(432_000 * 900), 901);
    }

    #[test]
    fn encode_bsch_frame_matches_locked_wire_contract() {
        let key_a = [0x11u8; 32];
        let key_b = [0x22u8; 32];
        let records = vec![(100_000u64, key_a, 5_000_000_000u64), (100_001u64, key_b, 9_000_000_000u64)];

        let frame = encode_bsch_frame(888, true, &records).unwrap();
        assert_eq!(frame.len(), 16 + 2 * 48);
        assert_eq!(&frame[0..4], b"BSCH");
        assert_eq!(frame[4], 1);
        assert_eq!(frame[5], 1);
        assert_eq!(u64::from_le_bytes(frame[6..14].try_into().unwrap()), 888);
        assert_eq!(u16::from_le_bytes(frame[14..16].try_into().unwrap()), 2);

        // Record 0
        assert_eq!(
            u64::from_le_bytes(frame[16..24].try_into().unwrap()),
            100_000
        );
        assert_eq!(&frame[24..56], &key_a);
        assert_eq!(
            u64::from_le_bytes(frame[56..64].try_into().unwrap()),
            5_000_000_000
        );

        // Record 1
        assert_eq!(
            u64::from_le_bytes(frame[64..72].try_into().unwrap()),
            100_001
        );
        assert_eq!(&frame[72..104], &key_b);
        assert_eq!(
            u64::from_le_bytes(frame[104..112].try_into().unwrap()),
            9_000_000_000
        );

        // Non-strict flag
        let warmup = encode_bsch_frame(888, false, &records).unwrap();
        assert_eq!(warmup[5], 0);

        // Validation rejections
        assert!(encode_bsch_frame(888, false, &[]).is_err());
        assert!(encode_bsch_frame(888, false, &[(0, key_a, 1)]).is_err());
        assert!(encode_bsch_frame(888, false, &[(1, [0u8; 32], 1)]).is_err());
        let too_many: Vec<(u64, [u8; 32], u64)> = (1..=257).map(|t| (t, key_a, 10)).collect();
        assert!(encode_bsch_frame(888, false, &too_many).is_err());
    }

    #[test]
    fn parse_live_observation_and_strict_audit_invariant() {
        let leader_a = [0x31u8; 32];
        let leader_b = [0x32u8; 32];
        let epoch = 900u64;
        let first_slot = epoch * DEFAULT_SLOTS_PER_EPOCH;

        let sched = compute_epoch_leader_schedule_with_first_slot(
            epoch,
            vec![(leader_a, 500), (leader_b, 500)],
            DEFAULT_SLOTS_PER_EPOCH,
            first_slot,
        )
        .unwrap();

        let mgr = ScheduleManager::new();
        mgr.set_active_schedule(sched.clone(), "chacha20-nvme", false);

        // Build exact Blood Node `/live` JSON with 3 matching blocks -> strict must stay false.
        let mut live_blocks = Vec::new();
        for t in 0..3u64 {
            let s = first_slot + t * 4;
            let (pk, _) = sched.leader_for_slot(s).unwrap();
            live_blocks.push(serde_json::json!([
                s,
                encode_pubkey(&[0xAA; 32]),
                [t + 1, encode_pubkey(&pk), 5],
                64,
                100,
                120,
                1_750_000_000_000u64,
                80,
                s - 1
            ]));
        }
        let body = serde_json::to_vec(&serde_json::json!({
            "slot": first_slot + 12,
            "blocks": live_blocks
        }))
        .unwrap();
        let obs = parse_live_observation(&body).unwrap();
        assert_eq!(obs.slot, first_slot + 12);
        assert_eq!(obs.blocks.len(), 3);

        let d1 = mgr.audit_observed_blocks(&obs.blocks);
        assert_eq!(d1.newly_audited, 3);
        assert!(!d1.strict_flipped_up);
        assert!(!mgr.status().strict);

        // 4th matching turn -> strict flips UP to true!
        let s4 = first_slot + 12;
        let (pk4, _) = sched.leader_for_slot(s4).unwrap();
        let d2 = mgr.audit_observed_blocks(&[(s4, pk4)]);
        assert_eq!(d2.newly_audited, 1);
        assert!(d2.strict_flipped_up);
        assert!(mgr.status().strict);
        assert_eq!(mgr.status().accuracy_bps, Some(10_000));

        // Duplicate turn is ignored (idempotent audit).
        let d_dup = mgr.audit_observed_blocks(&[(s4 + 1, pk4)]);
        assert_eq!(d_dup.newly_audited, 0);
        assert!(mgr.status().strict);

        // Single mismatch on turn 5 -> strict IMMEDIATELY drops to false!
        let s5 = first_slot + 16;
        let (pk5, _) = sched.leader_for_slot(s5).unwrap();
        let wrong_pk = if pk5 == leader_a { leader_b } else { leader_a };
        let d3 = mgr.audit_observed_blocks(&[(s5, wrong_pk)]);
        assert_eq!(d3.newly_audited, 1);
        assert!(d3.strict_flipped_down);
        assert!(!mgr.status().strict);
        assert_eq!(mgr.status().mismatched_turns, 1);
        assert_eq!(mgr.status().accuracy_bps, Some(8_000));
    }

    #[test]
    fn state_db_epoch_stakes_cf_roundtrip_mirroring_and_backfill() {
        let dir = tempdir().unwrap();

        let vote_1 = [0xA1u8; 32];
        let vote_2 = [0xA2u8; 32];
        let node_1 = [0xB1u8; 32];
        let node_2 = [0xB2u8; 32];
        let stake_1 = [0xC1u8; 32];
        let stake_2 = [0xC2u8; 32];
        let regular_acct = [0xD1u8; 32];

        // Verify StoredAccount bincode header offsets used by `CF_EPOCH_STAKES` fast mirror/backfill.
        let probe_acct = stored(12345, 999_999, STAKE_PROGRAM_ID, vec![1, 2, 3, 4, 5]);
        let probe_bin = bincode::serialize(&probe_acct).unwrap();
        assert_eq!(u64::from_le_bytes(probe_bin[0..8].try_into().unwrap()), 12345);
        assert_eq!(u64::from_le_bytes(probe_bin[8..16].try_into().unwrap()), 999_999);
        assert_eq!(&probe_bin[16..48], STAKE_PROGRAM_ID.as_slice());
        assert_eq!(u64::from_le_bytes(probe_bin[59..67].try_into().unwrap()), 5);

        // Verify all 5 program/sysvar constants match canonical Base58 strings.
        assert_eq!(
            encode_pubkey(&STAKE_PROGRAM_ID),
            "Stake11111111111111111111111111111111111111"
        );
        assert_eq!(
            encode_pubkey(&VOTE_PROGRAM_ID),
            "Vote111111111111111111111111111111111111111"
        );
        assert_eq!(
            encode_pubkey(&SYSVAR_CLOCK_ID),
            "SysvarC1ock11111111111111111111111111111111"
        );
        assert_eq!(
            encode_pubkey(&SYSVAR_EPOCH_SCHEDULE_ID),
            "SysvarEpochSchedu1e111111111111111111111111"
        );
        assert_eq!(
            encode_pubkey(&SYSVAR_STAKE_HISTORY_ID),
            "SysvarStakeHistory1111111111111111111111111"
        );

        let epoch_turns: Vec<([u8; 32], u64)> = (0..1_000)
            .map(|i| if i % 2 == 0 { (node_1, 300) } else { (node_2, 700) })
            .collect();

        {
            let db = StateDb::open(dir.path(), 64).unwrap();

            // 1. Epoch stakes + vote stakes + epoch schedule round-trip.
            let node_stakes = vec![(node_2, 700), (node_1, 300)];
            let vote_stakes = vec![(vote_2, node_2, 700), (vote_1, node_1, 300)];
            db.put_epoch_stakes(900, &node_stakes).unwrap();
            db.put_epoch_vote_stakes(900, &vote_stakes).unwrap();
            db.put_epoch_schedule(900, "chacha20-nvme", &epoch_turns)
                .unwrap();

            assert_eq!(db.get_epoch_stakes(900).unwrap(), Some(node_stakes));
            assert_eq!(db.get_epoch_vote_stakes(900).unwrap(), Some(vote_stakes));
            assert_eq!(
                db.get_epoch_schedule(900).unwrap(),
                Some(("chacha20-nvme".to_string(), epoch_turns.clone()))
            );
            assert_eq!(db.get_epoch_stakes(901).unwrap(), None);

            // 2. Automatic mirroring on BOTH `bulk_put_snapshot_batch` and `put_accounts_batch`.
            let vote_1_acct = stored(100, 1_000_000, VOTE_PROGRAM_ID, make_vote_account_data(2, node_1));
            let stake_1_acct = stored(
                100,
                5_000_000_000,
                STAKE_PROGRAM_ID,
                make_stake_account_data(2, vote_1, 5_000_000_000, 10, u64::MAX, 0.25),
            );
            let sysvar_es_acct = stored(
                100,
                1_000_000,
                SYSTEM_PROGRAM_ID,
                encode_epoch_schedule(&SolanaEpochSchedule::default()),
            );
            let regular = stored(100, 50_000, SYSTEM_PROGRAM_ID, vec![7, 8, 9]);

            db.bulk_put_snapshot_batch(&[
                (vote_1, vote_1_acct),
                (stake_1, stake_1_acct),
                (SYSVAR_EPOCH_SCHEDULE_ID, sysvar_es_acct),
                (regular_acct, regular),
            ])
            .unwrap();

            let vote_2_acct = stored(101, 1_000_000, VOTE_PROGRAM_ID, make_vote_account_data(3, node_2));
            let stake_2_acct = stored(
                101,
                9_000_000_000,
                STAKE_PROGRAM_ID,
                make_stake_account_data(2, vote_2, 9_000_000_000, 10, u64::MAX, 0.25),
            );
            db.put_accounts_batch(&[(vote_2, vote_2_acct), (stake_2, stake_2_acct)])
                .unwrap();

            let (stakes, votes, sysvars) = db.scan_mirrored_stake_vote().unwrap();
            assert_eq!(stakes.len(), 2);
            assert_eq!(votes.len(), 2);
            assert!(sysvars.contains_key(&SYSVAR_EPOCH_SCHEDULE_ID));

            // Aggregation produces sorted node stakes matching both vote delegations.
            let agg = aggregate_node_stakes(900, &stakes, &votes, &[]);
            assert_eq!(agg, vec![(node_2, 9_000_000_000), (node_1, 5_000_000_000)]);

            // Closing stake_2 (lamports = 0, owner reset to System Program) removes its mirror cleanly.
            let closed = stored(102, 0, SYSTEM_PROGRAM_ID, Vec::new());
            db.put_account(&stake_2, &closed).unwrap();
            let (stakes_after_close, _, _) = db.scan_mirrored_stake_vote().unwrap();
            assert_eq!(stakes_after_close.len(), 1);
            assert_eq!(stakes_after_close[0].0, stake_1);

            // Backfill scan marks `stake_vote_mirrored = true` and counts live stake/vote accounts.
            assert!(!db.is_stake_vote_mirrored());
            let cancel = AtomicBool::new(false);
            let (s_cnt, v_cnt) = db.backfill_stake_vote_mirror_from_accounts(&cancel).unwrap();
            assert_eq!((s_cnt, v_cnt), (1, 2));
            assert!(db.is_stake_vote_mirrored());
        }

        // Reopen from disk and verify persistence across restarts.
        let db2 = StateDb::open(dir.path(), 64).unwrap();
        assert!(db2.is_stake_vote_mirrored());
        assert_eq!(
            db2.get_epoch_schedule(900).unwrap(),
            Some(("chacha20-nvme".to_string(), epoch_turns))
        );
    }

    #[tokio::test]
    async fn prophet_loop_computes_audits_and_pushes_strict_bsch_frame_to_mock_node() {
        #[derive(Clone)]
        struct MockNode {
            live_payload: Arc<Value>,
            expected_key: String,
            received: Arc<Mutex<Vec<Vec<u8>>>>,
        }

        async fn mock_live(AxumState(state): AxumState<MockNode>) -> axum::Json<Value> {
            axum::Json((*state.live_payload).clone())
        }

        async fn mock_internal_schedule(
            AxumState(state): AxumState<MockNode>,
            headers: HeaderMap,
            body: Bytes,
        ) -> (StatusCode, axum::Json<Value>) {
            let provided = headers
                .get("x-send-key")
                .and_then(|v| v.to_str().ok())
                .unwrap_or("");
            if provided != state.expected_key {
                return (
                    StatusCode::FORBIDDEN,
                    axum::Json(serde_json::json!({ "ok": false })),
                );
            }
            state.received.lock().unwrap().push(body.to_vec());
            (StatusCode::OK, axum::Json(serde_json::json!({ "ok": true })))
        }

        let dir = tempdir().unwrap();
        let db = Arc::new(StateDb::open(dir.path(), 32).unwrap());

        let vote_a = [0x41u8; 32];
        let vote_b = [0x42u8; 32];
        let node_a = [0x51u8; 32];
        let node_b = [0x52u8; 32];
        let stake_a = [0x61u8; 32];
        let stake_b = [0x62u8; 32];

        let epoch = 900u64;
        let first_slot = epoch * DEFAULT_SLOTS_PER_EPOCH;
        let cur_slot = first_slot + 600;

        db.put_accounts_batch(&[
            (
                vote_a,
                stored(cur_slot, 1_000_000, VOTE_PROGRAM_ID, make_vote_account_data(2, node_a)),
            ),
            (
                vote_b,
                stored(cur_slot, 1_000_000, VOTE_PROGRAM_ID, make_vote_account_data(2, node_b)),
            ),
            (
                stake_a,
                stored(
                    cur_slot,
                    8_000_000_000,
                    STAKE_PROGRAM_ID,
                    make_stake_account_data(2, vote_a, 8_000_000_000, 10, u64::MAX, 0.25),
                ),
            ),
            (
                stake_b,
                stored(
                    cur_slot,
                    4_000_000_000,
                    STAKE_PROGRAM_ID,
                    make_stake_account_data(2, vote_b, 4_000_000_000, 10, u64::MAX, 0.25),
                ),
            ),
            (
                SYSVAR_EPOCH_SCHEDULE_ID,
                stored(
                    cur_slot,
                    1_000_000,
                    SYSTEM_PROGRAM_ID,
                    encode_epoch_schedule(&SolanaEpochSchedule::default()),
                ),
            ),
        ])
        .unwrap();

        // Compute the expected SIMD-0180 vote-keyed schedule to build 5 real matching blocks on /live.
        let expected_sched = compute_vote_keyed_leader_schedule(
            epoch,
            vec![(vote_a, node_a, 8_000_000_000), (vote_b, node_b, 4_000_000_000)],
            DEFAULT_SLOTS_PER_EPOCH,
            first_slot,
        )
        .unwrap();

        let mut blocks_json = Vec::new();
        for t in 10..15u64 {
            let s = first_slot + t * 4;
            let (pk, _) = expected_sched.leader_for_slot(s).unwrap();
            blocks_json.push(serde_json::json!([
                s,
                encode_pubkey(&[0xEE; 32]),
                [t, encode_pubkey(&pk), 5],
                64,
                50,
                60,
                1_750_000_000_000u64,
                40,
                s - 1
            ]));
        }

        let received = Arc::new(Mutex::new(Vec::<Vec<u8>>::new()));
        let mock = MockNode {
            live_payload: Arc::new(serde_json::json!({
                "slot": cur_slot,
                "blocks": blocks_json
            })),
            expected_key: "prophet-secret".to_string(),
            received: Arc::clone(&received),
        };

        let router = Router::new()
            .route("/live", get(mock_live))
            .route("/internal/schedule", post(mock_internal_schedule))
            .with_state(mock);
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let srv = tokio::spawn(async move {
            let _ = axum::serve(listener, router).await;
        });

        let manager = Arc::new(ScheduleManager::new());
        let snapshot_active = Arc::new(AtomicBool::new(false));
        let shutdown = Arc::new(AtomicBool::new(false));

        let loop_handle = tokio::spawn(run_prophet_loop(
            Arc::clone(&db),
            Arc::clone(&manager),
            format!("http://{addr}"),
            "prophet-secret".to_string(),
            Arc::clone(&snapshot_active),
            SnapshotConfig::default(),
            Arc::clone(&shutdown),
        ));

        // Wait for first cycle to compute, audit 5 turns, flip strict, and push BSCH.
        for _ in 0..300 {
            let st = manager.status();
            if st.strict && st.push_ok_count >= 1 {
                break;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }

        shutdown.store(true, Ordering::Release);
        let _ = loop_handle.await;
        srv.abort();

        let status = manager.status();
        assert!(status.ready);
        assert_eq!(status.epoch, epoch);
        assert!(status.strict);
        assert_eq!(status.matched_turns, 5);
        assert_eq!(status.mismatched_turns, 0);
        assert_eq!(status.accuracy_bps, Some(10_000));
        assert!(status.push_ok_count >= 1);
        assert_eq!(status.push_err_count, 0);
        assert_eq!(status.active_validators, 2);

        let frames = received.lock().unwrap();
        assert!(!frames.is_empty());
        let frame = frames.last().unwrap();
        assert_eq!(&frame[0..4], b"BSCH");
        assert_eq!(frame[4], 1);
        assert_eq!(frame[5], 1); // strict = true!
        assert_eq!(u64::from_le_bytes(frame[6..14].try_into().unwrap()), epoch);
        // The newest block is in turn 14 of the epoch, so that 18 of the turns before it belong to the last one.
        let count = u16::from_le_bytes(frame[14..16].try_into().unwrap()) as usize;
        assert_eq!(count, BSCH_PUSH_LOOKAHEAD_TURNS - 18);
        assert_eq!(frame.len(), BSCH_HEADER_LEN + count * BSCH_RECORD_LEN);
        assert_eq!(
            u64::from_le_bytes(frame[16..24].try_into().unwrap()),
            first_slot / 4
        );
    }

    #[test]
    fn manifest_persist_preserves_source_on_reload_strict_reapply_and_rollover() {
        let dir = tempdir().unwrap();
        let db = StateDb::open(dir.path(), 32).unwrap();
        let mgr = ScheduleManager::new();

        let vote_a = [0x11u8; 32];
        let vote_b = [0x22u8; 32];
        let node_a = [0x33u8; 32];
        let node_b = [0x44u8; 32];

        let epoch = 1_128u64;
        let next_epoch = epoch + 1;
        let es = SolanaEpochSchedule::default();
        let snap_slot = es.get_first_slot_in_epoch(epoch) + 500;

        let entries: Vec<ManifestEpochEntry> = vec![
            (
                epoch,
                15_000_000_000,
                vec![(vote_a, node_a, 10_000_000_000), (vote_b, node_b, 5_000_000_000)],
                vec![(node_a, 10_000_000_000), (node_b, 5_000_000_000)],
                vec![
                    VoteAccountStake {
                        vote_pubkey: vote_a,
                        node_pubkey: node_a,
                        stake: 10_000_000_000,
                        bls_pubkey: Some([0xA1; 48]),
                    },
                    VoteAccountStake {
                        vote_pubkey: vote_b,
                        node_pubkey: node_b,
                        stake: 5_000_000_000,
                        bls_pubkey: Some([0xB2; 48]),
                    },
                ],
            ),
            (
                next_epoch,
                18_000_000_000,
                vec![(vote_a, node_a, 12_000_000_000), (vote_b, node_b, 6_000_000_000)],
                vec![(node_a, 12_000_000_000), (node_b, 6_000_000_000)],
                vec![
                    VoteAccountStake {
                        vote_pubkey: vote_a,
                        node_pubkey: node_a,
                        stake: 12_000_000_000,
                        bls_pubkey: Some([0xA1; 48]),
                    },
                    VoteAccountStake {
                        vote_pubkey: vote_b,
                        node_pubkey: node_b,
                        stake: 6_000_000_000,
                        bls_pubkey: Some([0xB2; 48]),
                    },
                ],
            ),
        ];

        let outcome =
            persist_manifest_epoch_entries(&db, es, snap_slot, epoch, entries.clone()).unwrap();
        assert_eq!(outcome.persisted, 2);
        assert_eq!(outcome.target_epoch, epoch);
        let active = outcome.active_sched.expect("active epoch installed");
        let next = outcome.next_sched.expect("next epoch installed");
        let active_bls = outcome.active_bls.expect("active BLS validator set extracted");
        assert_eq!(active_bls.validators.len(), 2);
        assert_eq!(active_bls.validators[0].vote_pubkey, vote_a);
        assert_eq!(active_bls.validators[1].vote_pubkey, vote_b);
        assert_eq!(db.get_epoch_bls_validators(epoch).unwrap(), Some(active_bls.clone()));

        mgr.install_manifest_active_schedule(active.clone());
        mgr.set_next_schedule_with_source(next, SOURCE_MANIFEST);
        mgr.set_active_bls_set(active_bls);
        if let Some(next_bls) = outcome.next_bls {
            mgr.set_next_bls_set(next_bls);
        }

        let st = mgr.status();
        assert!(st.ready);
        assert_eq!(st.epoch, epoch);
        assert!(st.next_epoch_ready);
        assert_eq!(st.source, "chacha20-manifest");
        assert!(st.strict);

        // Persisted in RocksDB and reloads with exact "chacha20-manifest" source.
        assert!(db.get_epoch_vote_stakes(epoch).unwrap().is_some());
        assert!(db.get_epoch_stakes(epoch).unwrap().is_some());
        assert!(db.get_epoch_vote_stakes(next_epoch).unwrap().is_some());
        let reloaded = load_or_compute_epoch_schedule(&db, epoch, es, false)
            .unwrap()
            .expect("cached manifest schedule reloaded");
        assert_eq!(reloaded.source, "chacha20-manifest");
        assert_eq!(reloaded.schedule.turns, active.turns);

        // Audit 4 matching turns -> strict stays true at 10,000 bps.
        let mut samples = Vec::new();
        for t in 0..4u64 {
            let s = active.first_slot + t * 4;
            let (pk, _) = active.leader_for_slot(s).unwrap();
            samples.push((s, pk));
        }
        assert_eq!(mgr.audit_observed_blocks(&samples).newly_audited, 4);
        assert!(mgr.status().strict);
        assert_eq!(mgr.status().accuracy_bps, Some(10_000));

        // Re-installing an identical manifest schedule (e.g. late-epoch preload) keeps strict = true.
        mgr.install_manifest_active_schedule(active);
        assert!(mgr.status().strict);
        assert_eq!(mgr.status().matched_turns, 4);

        // Epoch rollover promotes `next_schedule` while preserving "chacha20-manifest".
        assert!(mgr.try_promote_next_epoch(next_epoch));
        let promoted = mgr.status();
        assert_eq!(promoted.epoch, next_epoch);
        assert_eq!(promoted.source, "chacha20-manifest");
        assert!(promoted.strict);
        assert_eq!(mgr.active_bls_set().unwrap().epoch, next_epoch);
    }

    /// The stakes of a small network, some of them equal: vote account, node and stake.
    fn stakes_of(epoch: u64) -> Vec<([u8; 32], [u8; 32], u64)> {
        (1..=7u8).map(|i| ([i; 32], [0x80 + i; 32], (1 + u64::from(i) / 2) * 1_000_000_000 + epoch)).collect()
    }

    /// The schedule of `epoch` that follows from `stakes`.
    fn schedule_from(epoch: u64, stakes: Vec<([u8; 32], [u8; 32], u64)>) -> EpochSchedule {
        let first_slot = epoch * DEFAULT_SLOTS_PER_EPOCH;
        compute_vote_keyed_leader_schedule(epoch, stakes, DEFAULT_SLOTS_PER_EPOCH, first_slot).unwrap()
    }

    /// Keeps the stakes of `epoch` as every snapshot does, and says what schedule follows from them.
    fn freeze(db: &StateDb, epoch: u64) -> EpochSchedule {
        db.put_epoch_vote_stakes(epoch, &stakes_of(epoch)).unwrap();
        schedule_from(epoch, stakes_of(epoch))
    }

    /// A manager after its start, on a database that knows the stakes of `epoch`.
    fn started(db: &StateDb, epoch: u64) -> ScheduleManager {
        let mgr = ScheduleManager::new();
        let loaded = load_or_compute_epoch_schedule(db, epoch, SolanaEpochSchedule::default(), false)
            .unwrap()
            .expect("the stakes are there");
        mgr.set_active_schedule(loaded.schedule, loaded.source, loaded.already_persisted);
        mgr
    }

    #[test]
    fn a_schedule_from_frozen_stakes_is_strict_before_the_first_block_and_no_block_changes_that() {
        let dir = tempdir().unwrap();
        let db = StateDb::open(dir.path(), 32).unwrap();
        let right = freeze(&db, 1_129);
        let mgr = started(&db, 1_129);
        let turn = right.first_slot / 4 + 1_000;
        let (_, strict, _) = mgr.prepare_push_payload(turn, false).expect("the first frame");
        assert!(strict);

        // Twenty turns in a row that strangers signed, and not one that was right.
        let forged: Vec<_> = (0..20).map(|i| ((turn + i) * 4, [0xEE; 32])).collect();
        let delta = mgr.audit_observed_blocks(&forged);
        assert_eq!((delta.newly_audited, delta.strict_flipped_down), (20, false));
        assert_eq!(mgr.status().mismatched_turns, 20);
        let (epoch, strict, records) = mgr.prepare_push_payload(turn, false).expect("the node goes on getting it");
        assert_eq!((epoch, strict, records.len()), (1_129, true, BSCH_MAX_RECORDS));
        for (turn, key, stake) in records {
            assert_eq!(right.leader_for_turn(turn), Some((key, stake)));
        }
    }

    #[test]
    fn the_next_epoch_begins_as_strict_as_the_last_one_ends() {
        let dir = tempdir().unwrap();
        let db = StateDb::open(dir.path(), 32).unwrap();
        let (now, next) = (freeze(&db, 1_129), freeze(&db, 1_130));
        let mgr = started(&db, 1_129);
        let change = next.first_slot / 4;

        // Estimated turns may stand in a frame, but not in a strict one.
        mgr.set_next_schedule_with_source(next.clone(), "chacha20-nvme");
        assert!(mgr.prepare_push_payload(change - 300, false).unwrap().1);
        assert!(!mgr.prepare_push_payload(change - 10, false).unwrap().1);

        mgr.set_next_schedule_with_source(next.clone(), SOURCE_MANIFEST);
        let (_, strict, records) = mgr.prepare_push_payload(change - 10, false).unwrap();
        assert!(strict);
        assert_eq!(records.len(), BSCH_MAX_RECORDS);
        for (turn, key, stake) in records {
            let of = if turn < change { &now } else { &next };
            assert_eq!(of.leader_for_turn(turn), Some((key, stake)), "turn {turn}");
        }

        assert!(mgr.try_promote_next_epoch(1_130));
        let (epoch, strict, records) = mgr.prepare_push_payload(change, false).unwrap();
        assert_eq!((epoch, strict, records[0].0), (1_130, true, change));
    }

    #[test]
    fn stakes_that_change_before_their_epoch_begins_have_to_prove_themselves() {
        let dir = tempdir().unwrap();
        let db = StateDb::open(dir.path(), 32).unwrap();
        let next = freeze(&db, 1_130);
        freeze(&db, 1_129);
        let mgr = started(&db, 1_129);
        mgr.set_next_schedule_with_source(next.clone(), SOURCE_MANIFEST);
        mgr.set_next_schedule_with_source(schedule_from(1_130, stakes_of(7)), SOURCE_MANIFEST);
        assert!(mgr.try_promote_next_epoch(1_130));
        assert!(!mgr.status().strict);

        // One more manifest settles it, and one that says something else does not count after four right turns.
        mgr.install_manifest_active_schedule(next.clone());
        assert!(mgr.status().strict);
        let seen: Vec<_> = (0..4).map(|i| next.first_slot + i * 4).map(|slot| (slot, next.leader_for_slot(slot).unwrap().0)).collect();
        mgr.audit_observed_blocks(&seen);
        mgr.install_manifest_active_schedule(schedule_from(1_130, stakes_of(7)));
        assert_eq!(mgr.leader_for_slot(next.first_slot), next.leader_for_slot(next.first_slot));
        assert_eq!(mgr.status().matched_turns, 4);
    }

    #[test]
    fn an_old_schedule_in_the_cache_gives_way_to_the_stakes_of_a_snapshot() {
        let dir = tempdir().unwrap();
        let db = StateDb::open(dir.path(), 32).unwrap();
        let right = freeze(&db, 1_130);
        let old = schedule_from(1_130, stakes_of(7));
        assert_ne!(old.turns, right.turns);
        db.put_epoch_schedule(1_130, "chacha20-nvme", &old.turns).unwrap();

        let loaded = load_or_compute_epoch_schedule(&db, 1_130, SolanaEpochSchedule::default(), false).unwrap().unwrap();
        assert_eq!(loaded.schedule.turns, right.turns);
        assert_eq!(loaded.source, SOURCE_MANIFEST);
        assert_eq!(db.get_epoch_schedule(1_130).unwrap(), Some((SOURCE_MANIFEST.to_string(), right.turns)));
    }

    /// A node that answers `/live` with `answers`, one after the other and the last one for ever, and keeps the frames it gets.
    async fn node_that_says(answers: Vec<Value>) -> (String, Arc<Mutex<Vec<Vec<u8>>>>, tokio::task::JoinHandle<()>) {
        type Said = (Arc<Mutex<Vec<Value>>>, Arc<Mutex<Vec<Vec<u8>>>>);
        async fn live(AxumState((answers, _)): AxumState<Said>) -> axum::Json<Value> {
            let mut answers = answers.lock().unwrap();
            axum::Json(if answers.len() > 1 { answers.remove(0) } else { answers[0].clone() })
        }
        async fn schedule(AxumState((_, frames)): AxumState<Said>, body: Bytes) -> StatusCode {
            frames.lock().unwrap().push(body.to_vec());
            StatusCode::OK
        }
        let frames = Arc::new(Mutex::new(Vec::new()));
        let router = Router::new()
            .route("/live", get(live))
            .route("/internal/schedule", post(schedule))
            .with_state((Arc::new(Mutex::new(answers)), Arc::clone(&frames)));
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let node = tokio::spawn(async move {
            let _ = axum::serve(listener, router).await;
        });
        (format!("http://{addr}"), frames, node)
    }

    #[tokio::test]
    async fn the_node_gets_a_strict_schedule_after_every_start_and_through_the_change_of_the_epoch() {
        let dir = tempdir().unwrap();
        let db = Arc::new(StateDb::open(dir.path(), 32).unwrap());
        let (now, next) = (freeze(&db, 1_129), freeze(&db, 1_130));
        db.put_bank_supply(1, 1).unwrap();
        db.put_bank_inflation(b"{}").unwrap();
        // Both have just started, ten turns before the change. In the gossip somebody claims a slot of an epoch far away.
        let change = next.first_slot;
        db.set_snapshot_ready(change - 40).unwrap();
        let started = serde_json::json!({ "slot": change + 9 * DEFAULT_SLOTS_PER_EPOCH, "blocks": [], "prophet": { "turns": 0 } });
        let block = |slot: u64, leader: [u8; 32]| {
            serde_json::json!([slot, encode_pubkey(&[0xEE; 32]), [0, encode_pubkey(&leader), 5], 64, 50, 60, 1_750_000_000_000u64, 40, slot - 1])
        };
        let (last, first) = (now.leader_for_slot(change - 1).unwrap().0, next.leader_for_slot(change).unwrap().0);
        let changed = serde_json::json!({
            "slot": change - 60,
            "blocks": [block(change - 1, last), block(change, first), block(change + 4, [0xDD; 32])],
            "prophet": { "turns": 256 }
        });
        let (url, frames, node) = node_that_says(vec![started.clone(), started, changed]).await;

        let manager = Arc::new(ScheduleManager::new());
        let shutdown = Arc::new(AtomicBool::new(false));
        let handle = tokio::spawn(run_prophet_loop(
            Arc::clone(&db),
            Arc::clone(&manager),
            url,
            String::new(),
            Arc::new(AtomicBool::new(false)),
            SnapshotConfig::default(),
            Arc::clone(&shutdown),
        ));
        for _ in 0..300 {
            if frames.lock().unwrap().len() >= 3 {
                break;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        shutdown.store(true, Ordering::Release);
        let _ = handle.await;
        node.abort();

        // One for each start, and one as soon as the first block of the new epoch is there.
        let frames = frames.lock().unwrap();
        let heads: Vec<_> = frames.iter().map(|f| (u64::from_le_bytes(f[6..14].try_into().unwrap()), f[5])).collect();
        assert_eq!(heads, [(1_129, 1), (1_129, 1), (1_130, 1)]);
        for frame in frames.iter() {
            let turns: Vec<_> = frame[BSCH_HEADER_LEN..]
                .chunks(BSCH_RECORD_LEN)
                .map(|r| (u64::from_le_bytes(r[..8].try_into().unwrap()), &r[8..40]))
                .collect();
            assert!(turns.first().unwrap().0 * 4 <= change && turns.last().unwrap().0 * 4 > change + 800);
            for (turn, key) in turns {
                let of = if turn * 4 < change { &now } else { &next };
                assert_eq!(of.leader_for_turn(turn).unwrap().0, key, "turn {turn}");
            }
        }
        let status = manager.status();
        assert_eq!((status.epoch, status.strict, status.mismatched_turns), (1_130, true, 1));
    }

    #[tokio::test]
    async fn prophet_loop_pushes_bbls_v1_to_internal_votor_epoch_alongside_bsch() {
        #[derive(Clone)]
        struct VotorMockNode {
            live_payload: Arc<Value>,
            expected_key: String,
            bsch_frames: Arc<Mutex<Vec<Vec<u8>>>>,
            bbls_frames: Arc<Mutex<Vec<Vec<u8>>>>,
        }

        async fn mock_live(AxumState(state): AxumState<VotorMockNode>) -> axum::Json<Value> {
            axum::Json((*state.live_payload).clone())
        }

        async fn mock_schedule(
            AxumState(state): AxumState<VotorMockNode>,
            headers: HeaderMap,
            body: Bytes,
        ) -> StatusCode {
            if headers.get("x-send-key").and_then(|v| v.to_str().ok())
                != Some(state.expected_key.as_str())
            {
                return StatusCode::FORBIDDEN;
            }
            state.bsch_frames.lock().unwrap().push(body.to_vec());
            StatusCode::OK
        }

        async fn mock_votor_epoch(
            AxumState(state): AxumState<VotorMockNode>,
            headers: HeaderMap,
            body: Bytes,
        ) -> StatusCode {
            if headers.get("x-send-key").and_then(|v| v.to_str().ok())
                != Some(state.expected_key.as_str())
            {
                return StatusCode::FORBIDDEN;
            }
            state.bbls_frames.lock().unwrap().push(body.to_vec());
            StatusCode::OK
        }

        let dir = tempdir().unwrap();
        let db = Arc::new(StateDb::open(dir.path(), 32).unwrap());

        let vote_a = [0x41u8; 32];
        let vote_b = [0x42u8; 32];
        let node_a = [0x51u8; 32];
        let node_b = [0x52u8; 32];
        let stake_a = [0x61u8; 32];
        let stake_b = [0x62u8; 32];
        let bls_a = [0xAAu8; 48];
        let bls_b = [0xBBu8; 48];

        let epoch = 910u64;
        let first_slot = epoch * DEFAULT_SLOTS_PER_EPOCH;
        let cur_slot = first_slot + 300;

        // Build VoteStateV4 accounts (tag == 3) carrying 48-byte BLS pubkeys at [144..193].
        let mut vote_a_data = vec![0u8; 256];
        vote_a_data[0..4].copy_from_slice(&3u32.to_le_bytes());
        vote_a_data[4..36].copy_from_slice(&node_a);
        vote_a_data[144] = 1;
        vote_a_data[145..193].copy_from_slice(&bls_a);

        let mut vote_b_data = vec![0u8; 256];
        vote_b_data[0..4].copy_from_slice(&3u32.to_le_bytes());
        vote_b_data[4..36].copy_from_slice(&node_b);
        vote_b_data[144] = 1;
        vote_b_data[145..193].copy_from_slice(&bls_b);

        db.put_accounts_batch(&[
            (vote_a, stored(cur_slot, 1_000_000, VOTE_PROGRAM_ID, vote_a_data)),
            (vote_b, stored(cur_slot, 1_000_000, VOTE_PROGRAM_ID, vote_b_data)),
            (
                stake_a,
                stored(
                    cur_slot,
                    4_000_000_000,
                    STAKE_PROGRAM_ID,
                    make_stake_account_data(2, vote_a, 4_000_000_000, 10, u64::MAX, 0.25),
                ),
            ),
            (
                stake_b,
                stored(
                    cur_slot,
                    9_000_000_000,
                    STAKE_PROGRAM_ID,
                    make_stake_account_data(2, vote_b, 9_000_000_000, 10, u64::MAX, 0.25),
                ),
            ),
            (
                SYSVAR_EPOCH_SCHEDULE_ID,
                stored(
                    cur_slot,
                    1_000_000,
                    SYSTEM_PROGRAM_ID,
                    encode_epoch_schedule(&SolanaEpochSchedule::default()),
                ),
            ),
        ])
        .unwrap();

        let bsch_frames = Arc::new(Mutex::new(Vec::new()));
        let bbls_frames = Arc::new(Mutex::new(Vec::new()));
        let mock = VotorMockNode {
            live_payload: Arc::new(serde_json::json!({ "slot": cur_slot, "blocks": [] })),
            expected_key: "votor-key".to_string(),
            bsch_frames: Arc::clone(&bsch_frames),
            bbls_frames: Arc::clone(&bbls_frames),
        };
        let router = Router::new()
            .route("/live", get(mock_live))
            .route("/internal/schedule", post(mock_schedule))
            .route("/internal/votor-epoch", post(mock_votor_epoch))
            .with_state(mock);
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let srv = tokio::spawn(async move {
            let _ = axum::serve(listener, router).await;
        });

        let manager = Arc::new(ScheduleManager::new());
        let snapshot_active = Arc::new(AtomicBool::new(false));
        let shutdown = Arc::new(AtomicBool::new(false));
        let loop_handle = tokio::spawn(run_prophet_loop(
            Arc::clone(&db),
            Arc::clone(&manager),
            format!("http://{addr}"),
            "votor-key".to_string(),
            Arc::clone(&snapshot_active),
            SnapshotConfig::default(),
            Arc::clone(&shutdown),
        ));

        for _ in 0..300 {
            if manager.bls_push_stats().push_ok_count >= 1 && manager.status().push_ok_count >= 1 {
                break;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        shutdown.store(true, Ordering::Release);
        let _ = loop_handle.await;
        srv.abort();

        assert!(manager.bls_push_stats().push_ok_count >= 1);
        let bbls = bbls_frames.lock().unwrap();
        assert!(!bbls.is_empty(), "must push BBLS v1 to /internal/votor-epoch");
        let (pushed_epoch, pushed_vals) = crate::manifest::decode_bbls_frame(&bbls[0]).unwrap();
        assert_eq!(pushed_epoch, epoch);
        assert_eq!(pushed_vals.len(), 2);
        // SIMD-0357 order: stake DESC -> vote_b (9B) before vote_a (4B).
        assert_eq!(pushed_vals[0].vote_pubkey, vote_b);
        assert_eq!(pushed_vals[0].bls_pubkey, bls_b);
        assert_eq!(pushed_vals[1].vote_pubkey, vote_a);
        assert_eq!(pushed_vals[1].bls_pubkey, bls_a);
    }

    #[tokio::test]
    async fn boot_time_bls_scanner_scans_vote_accounts_and_pushes_votor_epoch() {
        use axum::body::Bytes;
        use axum::extract::State as AxumState;
        use axum::http::{HeaderMap, StatusCode};
        use axum::routing::post;
        use axum::Router;
        use std::sync::Mutex;
        use tokio::net::TcpListener;

        let dir = tempdir().unwrap();
        let db = Arc::new(StateDb::open(dir.path(), 32).unwrap());

        let vote_pk = [0x71u8; 32];
        let node_pk = [0x81u8; 32];
        let stake_pk = [0x91u8; 32];
        let bls_pk = [0xCCu8; 48];
        let epoch = 915u64;
        let slot = epoch * DEFAULT_SLOTS_PER_EPOCH + 10;

        let mut vote_data = vec![0u8; 256];
        vote_data[0..4].copy_from_slice(&3u32.to_le_bytes());
        vote_data[4..36].copy_from_slice(&node_pk);
        vote_data[144] = 1;
        vote_data[145..193].copy_from_slice(&bls_pk);

        db.put_accounts_batch(&[
            (vote_pk, stored(slot, 1_000_000, VOTE_PROGRAM_ID, vote_data)),
            (
                stake_pk,
                stored(
                    slot,
                    12_000_000_000,
                    STAKE_PROGRAM_ID,
                    make_stake_account_data(2, vote_pk, 12_000_000_000, 10, u64::MAX, 0.25),
                ),
            ),
        ])
        .unwrap();
        db.set_snapshot_ready(slot).unwrap();

        let pushed_frames: Arc<Mutex<Vec<Vec<u8>>>> = Arc::new(Mutex::new(Vec::new()));
        let frames_clone = Arc::clone(&pushed_frames);
        let router = Router::new()
            .route(
                "/internal/votor-epoch",
                post(
                    move |AxumState(frames): AxumState<Arc<Mutex<Vec<Vec<u8>>>>>,
                          headers: HeaderMap,
                          body: Bytes| async move {
                        if headers.get("x-send-key").and_then(|v| v.to_str().ok())
                            != Some("scan-key")
                        {
                            return StatusCode::FORBIDDEN;
                        }
                        frames.lock().unwrap().push(body.to_vec());
                        StatusCode::OK
                    },
                ),
            )
            .with_state(frames_clone);
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let srv = tokio::spawn(async move {
            let _ = axum::serve(listener, router).await;
        });

        let manager = Arc::new(ScheduleManager::new());
        let snapshot_active = Arc::new(AtomicBool::new(false));
        let shutdown = Arc::new(AtomicBool::new(false));
        let handle = tokio::spawn(run_bls_scanner_loop(
            Arc::clone(&db),
            Arc::clone(&manager),
            format!("http://{addr}"),
            "scan-key".to_string(),
            snapshot_active,
            Arc::clone(&shutdown),
        ));

        for _ in 0..600 {
            if manager.bls_push_stats().push_ok_count >= 1 {
                break;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        shutdown.store(true, Ordering::Release);
        let _ = handle.await;
        srv.abort();

        assert!(manager.bls_push_stats().push_ok_count >= 1);
        let active = manager.active_bls_set().expect("active BLS set installed");
        assert_eq!(active.epoch, epoch);
        assert_eq!(active.validators.len(), 1);
        assert_eq!(active.validators[0].bls_pubkey, bls_pk);

        let frames = pushed_frames.lock().unwrap();
        assert!(!frames.is_empty());
        let (pushed_epoch, pushed_vals) = crate::manifest::decode_bbls_frame(&frames[0]).unwrap();
        assert_eq!(pushed_epoch, epoch);
        assert_eq!(pushed_vals.len(), 1);
        assert_eq!(pushed_vals[0].vote_pubkey, vote_pk);
    }

    /// Mainnet, epoch 1130: the vote account 4YykTGwg94GgHZEPSsQfbaMaEE9HHAHqSuXT65L6C6wf had changed its BLS key, and the chain went
    /// on counting its votes under the older one. With the newer one 201 of 255 recorded certificates failed.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn the_key_that_the_chain_froze_stands_above_the_one_of_today() {
        use axum::extract::State as AxumState;
        use axum::routing::post;
        use std::sync::Mutex;

        const EPOCH: u64 = 1130;
        const STAKE: u64 = 199_731_041_859_633;
        let vote: [u8; 32] =
            bs58::decode("4YykTGwg94GgHZEPSsQfbaMaEE9HHAHqSuXT65L6C6wf").into_vec().unwrap().try_into().unwrap();
        let key = |hex: &str| -> [u8; 48] {
            std::array::from_fn(|i| u8::from_str_radix(&hex[i * 2..i * 2 + 2], 16).unwrap())
        };
        let older = key("b0f82eddc9d738978169a491f8b18ba4f3d8ee7728bb41254d7c3d09232c0bbeed4ee6235d456b800ba33139206edf09");
        let newer = key("94fa66ae7cf1bbe1796ad4584258088ff6283fa1100d22f94813926286cc9a4ef0b0c72bdc800998b78f88301acc5fc8");
        let node = [7u8; 32];
        let slot = EPOCH * DEFAULT_SLOTS_PER_EPOCH + 10;

        let dir = tempdir().unwrap();
        let db = Arc::new(StateDb::open(dir.path(), 32).unwrap());
        let mut data = vec![0u8; 256];
        data[0..4].copy_from_slice(&3u32.to_le_bytes());
        data[4..36].copy_from_slice(&node);
        data[144] = 1;
        data[145..193].copy_from_slice(&newer);
        db.put_accounts_batch(&[(vote, stored(slot, 1_000_000, VOTE_PROGRAM_ID, data))]).unwrap();
        db.put_epoch_vote_stakes(EPOCH, &[(vote, node, STAKE)]).unwrap();
        db.set_snapshot_ready(slot).unwrap();
        let of = |set: &EpochBlsSet| (set.validators[0].stake, set.validators[0].bls_pubkey);

        let frames: Arc<Mutex<Vec<Vec<u8>>>> = Arc::default();
        let router = axum::Router::new()
            .route(
                "/internal/votor-epoch",
                post(|AxumState(frames): AxumState<Arc<Mutex<Vec<Vec<u8>>>>>, body: Bytes| async move {
                    frames.lock().unwrap().push(body.to_vec());
                }),
            )
            .with_state(Arc::clone(&frames));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let srv = tokio::spawn(async move { axum::serve(listener, router).await });
        let client = Client::new();
        let url = format!("http://{addr}/internal/votor-epoch");
        let manager = Arc::new(ScheduleManager::new());
        let pushed = || decode_last(&frames.lock().unwrap());
        fn decode_last(frames: &[Vec<u8>]) -> [u8; 48] {
            crate::manifest::decode_bbls_frame(frames.last().unwrap()).unwrap().1[0].bls_pubkey
        }

        // No manifest has told the keys of this epoch: the vote accounts of today are all there is.
        let first = scan_and_push_vote_accounts_bls(&db, &manager, &client, &url, "key", EPOCH).await.unwrap().unwrap();
        assert_eq!(of(&first), (STAKE, newer));
        assert_eq!(pushed(), newer);

        // The next layer brings the frozen ones. The loop hands them to the node, without a start of anything.
        let frozen = collect_epoch_bls_validators(
            EPOCH,
            &[crate::manifest::VoteAccountStake { vote_pubkey: vote, node_pubkey: node, stake: STAKE, bls_pubkey: Some(older) }],
        );
        assert!(!bls_set_is_out_of_date(EPOCH, manager.active_bls_set().as_ref(), None));
        db.put_frozen_epoch_bls_set(EPOCH, &frozen).unwrap();
        assert!(bls_set_is_out_of_date(EPOCH, manager.active_bls_set().as_ref(), Some(&frozen)));
        assert!(!bls_set_is_out_of_date(EPOCH, Some(&frozen), Some(&frozen)));
        let shutdown = Arc::new(AtomicBool::new(false));
        let quiet = Arc::new(AtomicBool::new(false));
        let handle = tokio::spawn(run_bls_scanner_loop(
            Arc::clone(&db),
            Arc::clone(&manager),
            format!("http://{addr}"),
            "key".into(),
            quiet,
            Arc::clone(&shutdown),
        ));
        for _ in 0..200 {
            if pushed() == older {
                break;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        shutdown.store(true, Ordering::Release);
        let _ = handle.await;
        assert_eq!(pushed(), older);
        assert_eq!(manager.active_bls_set(), Some(frozen.clone()));

        // Neither another look at the accounts of today nor what was made of them takes its place, and the questions get the same one.
        db.put_epoch_bls_set(EPOCH, &first).unwrap();
        assert_eq!(db.scan_vote_accounts_for_bls(EPOCH).unwrap(), frozen);
        assert_eq!(db.get_epoch_bls_set(EPOCH).unwrap(), Some(frozen.clone()));
        let known = crate::proof::EpochValidators::read(&db, EPOCH, Some(first)).unwrap().unwrap();
        assert_eq!(known.bls_root(), Some(frozen.epoch_validator_set_root));
        assert_eq!(known.bls, Some(frozen));
        srv.abort();
    }
}
