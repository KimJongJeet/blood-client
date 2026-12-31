//! Real-time Yellowstone/Geyser-style WebSocket subscription hub for `blood-state`.
//!
//! Manages connected WebSocket clients and O(1)-indexed Solana JSON-RPC 2.0
//! subscriptions (`slotSubscribe`, `blockSubscribe`, `signatureSubscribe`,
//! `accountSubscribe`, `logsSubscribe`, `programSubscribe`) with strict
//! non-blocking backpressure (`try_send` only; slow clients never stall fast ones).

mod lowest_fees;
mod outbox;

use crate::db::StateDb;
use crate::grpc::{StreamBlock, StreamTx};
use crate::rpc::DataSlice;
use crate::solana::{count_bincode_entries_and_txs, parse_transaction_with_lookup};
use crate::spec_shm::{SpecDeltaFrame, SpecRollbackFrame, SpecTxDelta, SpecTxOutcome};
use crate::types::{
    encode_pubkey, encode_signature, StoredAccount, SYSTEM_PROGRAM_ID, VOTE_PROGRAM_ID,
};
use arc_swap::ArcSwapOption;
use base64::Engine as _;
use lowest_fees::LowestFees;
pub use outbox::{Held, Inbox, Outbox};
use serde::Serialize;
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet, VecDeque};
use std::net::{IpAddr, Ipv6Addr};
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, OnceLock, RwLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tokio::sync::broadcast;

/// Maximum simultaneous WebSocket clients allowed in the hub.
pub const MAX_WS_CLIENTS: usize = 20_000;

/// So many of them can come from one address, or from one network of IPv6, which is a single line or machine.
pub const MAX_WS_CLIENTS_OF_ONE: usize = 200;

/// Maximum simultaneous active subscriptions allowed per WebSocket client.
pub const MAX_SUBS_PER_CLIENT: usize = 128;

/// Bounded broadcast channel capacity for `bloodStateSubscribe` snapshots.
const BLOOD_STATE_CHANNEL_CAPACITY: usize = 256;
/// Bounded broadcast channel capacity for Yellowstone Dragon's Mouth gRPC live subscribers.
const GRPC_EVENT_CHANNEL_CAPACITY: usize = 1_024;
/// Bounded broadcast channel capacity for drop-in ShredStream gRPC `SubscribeEntries` subscribers.
const SHRED_ENTRY_CHANNEL_CAPACITY: usize = 2_048;
/// Bounded broadcast channel capacity for `bloodSpecSubscribe` speculative execution events.
const SPEC_EVENT_CHANNEL_CAPACITY: usize = 1_024;
/// Rolling recent entry-batch window exposed via `GET /v1/shreds`.
const SHRED_RECENT_BATCHES_CAP: usize = 32;
/// Default max concurrent ShredStream subscribers (overridden by `STATE_SHREDSTREAM_MAX_SUBS`).
pub const DEFAULT_SHREDSTREAM_MAX_SUBS: usize = 64;
/// Rolling slot window maintained by [`TipFloorOracle`] for zero-hop Jito/BAM tip percentiles.
const TIP_ORACLE_WINDOW_SLOTS: usize = 30;

/// Rolling slot window maintained by [`FeeOracle`] for `getRecentPrioritizationFees` history.
const FEE_ORACLE_WINDOW_SLOTS: usize = 150;
/// Rolling recent-slot window used to compute smooth median fee tiers (matches `svm/fees.blood`).
const FEE_ORACLE_TIER_WINDOW_SLOTS: usize = 20;
/// Maximum tracked writable accounts in [`FeeOracle`] before O(1) FIFO eviction.
const FEE_ORACLE_MAX_ACCOUNTS: usize = 4_096;

/// So many accounts of a new layer are read at once, and then the clients get this pause to take what was
/// sent to them.
const LAYER_PUSH_BATCH: usize = 256;
const LAYER_PUSH_PAUSE: Duration = Duration::from_millis(10);

/// So many slots after a checked bank hash the engine is trusted with a block that still comes in.
const EARLY_TRUST_SLOTS: u64 = 32;

/// Of so many accounts is remembered what went out ahead of the layers.
const TOLD_AHEAD_MAX: usize = 1 << 20;

const EARLY_SLOTS_DEDUP_CAP: usize = 128;
const EARLY_SIGS_DEDUP_CAP: usize = 8_192;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Default)]
pub enum Commitment {
    Processed,
    #[default]
    Confirmed,
    Finalized,
}

#[derive(Clone, Debug)]
pub struct EarlyTxEvent {
    pub signature: String,
    pub account_keys: Vec<[u8; 32]>,
    pub program_ids: Vec<[u8; 32]>,
    pub logs: Vec<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FeeOracleSlot {
    pub slot: u64,
    pub p25: u64,
    pub p50: u64,
    pub p75: u64,
    pub p90: u64,
    pub p99: u64,
    pub paid_txs: u32,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FeeOracleSnapshot {
    pub slot: u64,
    pub samples: u64,
    pub p25: u64,
    pub p50: u64,
    pub p75: u64,
    pub p90: u64,
    pub p99: u64,
    pub recent: Vec<FeeOracleSlot>,
}

/// Zero-hop in-process Jito/BAM tip-floor snapshot derived strictly from live confirmed blocks.
#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct TipFloorSnapshot {
    pub slot: u64,
    pub slots: usize,
    pub samples: u64,
    pub landed_tips_25th_percentile: f64,
    pub landed_tips_50th_percentile: f64,
    pub landed_tips_75th_percentile: f64,
    pub landed_tips_95th_percentile: f64,
    pub landed_tips_99th_percentile: f64,
    pub ema_landed_tips_50th_percentile: f64,
    pub p25_lamports: u64,
    pub p50_lamports: u64,
    pub p75_lamports: u64,
    pub p95_lamports: u64,
    pub p99_lamports: u64,
}

#[derive(Clone, Debug)]
struct TipSlotRecord {
    slot: u64,
    samples: u32,
    p25: u64,
    p50: u64,
    p75: u64,
    p95: u64,
    p99: u64,
}

#[derive(Debug, Default)]
struct TipOracleInner {
    slots: VecDeque<TipSlotRecord>,
    ema_p50_lamports: f64,
}

/// Lock-free readable rolling 30-slot median Jito/BAM tip-floor oracle (0 external HTTP calls).
pub struct TipFloorOracle {
    inner: parking_lot::RwLock<TipOracleInner>,
    latest: ArcSwapOption<TipFloorSnapshot>,
}

impl Default for TipFloorOracle {
    fn default() -> Self {
        Self::new()
    }
}

impl TipFloorOracle {
    pub fn new() -> Self {
        Self {
            inner: parking_lot::RwLock::new(TipOracleInner::default()),
            latest: ArcSwapOption::empty(),
        }
    }

    pub fn record_slot_tips(&self, slot: u64, tips: &[u64]) {
        if tips.is_empty() {
            return;
        }
        let mut sorted: Vec<u64> = tips.iter().copied().filter(|&v| v > 0).collect();
        if sorted.is_empty() {
            return;
        }
        sorted.sort_unstable();
        let rec = TipSlotRecord {
            slot,
            samples: sorted.len().min(u32::MAX as usize) as u32,
            p25: tip_percentile(&sorted, 25),
            p50: tip_percentile(&sorted, 50),
            p75: tip_percentile(&sorted, 75),
            p95: tip_percentile(&sorted, 95),
            p99: tip_percentile(&sorted, 99),
        };
        let snap = {
            let mut inner = self.inner.write();
            if let Some(back) = inner.slots.back_mut() {
                if back.slot == slot {
                    *back = rec.clone();
                } else if slot > back.slot {
                    inner.slots.push_back(rec.clone());
                    while inner.slots.len() > TIP_ORACLE_WINDOW_SLOTS {
                        inner.slots.pop_front();
                    }
                }
            } else {
                inner.slots.push_back(rec.clone());
            }
            if inner.ema_p50_lamports == 0.0 {
                inner.ema_p50_lamports = rec.p50 as f64;
            } else {
                inner.ema_p50_lamports = inner.ema_p50_lamports * 0.8 + (rec.p50 as f64) * 0.2;
            }
            let median = |f: fn(&TipSlotRecord) -> u64| -> u64 {
                let mut vals: Vec<u64> = inner.slots.iter().map(f).collect();
                vals.sort_unstable();
                vals[vals.len() / 2]
            };
            let p25 = median(|r| r.p25);
            let p50 = median(|r| r.p50);
            let p75 = median(|r| r.p75);
            let p95 = median(|r| r.p95);
            let p99 = median(|r| r.p99);
            let samples: u64 = inner.slots.iter().map(|r| r.samples as u64).sum();
            let lamports_to_sol = |l: u64| (l as f64) / 1_000_000_000.0;
            TipFloorSnapshot {
                slot: inner.slots.back().map(|r| r.slot).unwrap_or(slot),
                slots: inner.slots.len(),
                samples,
                landed_tips_25th_percentile: lamports_to_sol(p25),
                landed_tips_50th_percentile: lamports_to_sol(p50),
                landed_tips_75th_percentile: lamports_to_sol(p75),
                landed_tips_95th_percentile: lamports_to_sol(p95),
                landed_tips_99th_percentile: lamports_to_sol(p99),
                ema_landed_tips_50th_percentile: inner.ema_p50_lamports / 1_000_000_000.0,
                p25_lamports: p25,
                p50_lamports: p50,
                p75_lamports: p75,
                p95_lamports: p95,
                p99_lamports: p99,
            }
        };
        self.latest.store(Some(Arc::new(snap)));
    }

    pub fn snapshot(&self) -> Option<TipFloorSnapshot> {
        self.latest.load_full().map(|arc| (*arc).clone())
    }
}

#[inline]
fn tip_percentile(sorted: &[u64], pct: usize) -> u64 {
    if sorted.is_empty() {
        return 0;
    }
    let idx = ((sorted.len() - 1) * pct) / 100;
    sorted[idx]
}

/// One raw ShredStream entry batch decoded from `BSHM` v3 `TAP_TYPE_EARLY_ENTRIES` (`type = 4`).
#[derive(Debug, Clone)]
#[allow(dead_code)]
pub struct ShredEntryEvent {
    pub slot: u64,
    pub parent_slot: u64,
    pub from_set: u32,
    pub to_set: u32,
    pub flags: u8,
    pub first_shred_ns: u64,
    pub fec_done_ns: u64,
    pub entries_bytes: Vec<u8>,
}

/// Compact JSON summary of one recent ShredStream entry batch exposed on `GET /v1/shreds`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ShredBatchSummary {
    pub slot: u64,
    pub parent_slot: u64,
    pub from_set: u32,
    pub to_set: u32,
    pub fec_set: u32,
    pub flags: u8,
    pub fec_recovered: bool,
    pub rs_fec_recovered: bool,
    pub contiguous: bool,
    pub ends_block: bool,
    pub first_shred_ns: u64,
    pub fec_done_ns: u64,
    pub fec_latency_us: u64,
    pub bytes: usize,
    pub entries_bytes: usize,
    pub entry_count: u32,
    pub tx_count: u32,
}

/// Live ShredStream telemetry + latest 32 entry batches exposed on `GET /v1/shreds`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ShredStreamStatsSnapshot {
    pub endpoint: &'static str,
    pub service: &'static str,
    pub slot: u64,
    pub latest_slot: u64,
    pub active_subscribers: u64,
    pub subscribers: u64,
    pub max_subscribers: u64,
    pub total_batches: u64,
    pub fec_sets_total: u64,
    pub total_entries: u64,
    pub total_transactions: u64,
    pub total_bytes: u64,
    pub fec_recovered_batches: u64,
    pub rs_fec_recovered_total: u64,
    pub aborted_slots: u64,
    pub dropped_frames: u64,
    pub recent_batches: Vec<ShredBatchSummary>,
    pub entries: Vec<ShredBatchSummary>,
}

#[derive(Debug, Default)]
struct ShredStatsInner {
    total_batches: u64,
    total_entries: u64,
    total_transactions: u64,
    total_bytes: u64,
    fec_recovered_batches: u64,
    aborted_slots: u64,
    latest_slot: u64,
    recent: VecDeque<ShredBatchSummary>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SpecTxSummary {
    pub signature: String,
    pub status: &'static str,
    pub exec_verified: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub compute_units: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub err: Option<Value>,
    pub logs_count: usize,
    /// The accounts and programs that it names.
    #[serde(skip)]
    pub mentions: Vec<[u8; 32]>,
}

/// A transaction that has come in, and that nobody has run yet.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SeenTx {
    pub signature: String,
    pub is_vote: bool,
    pub accounts: Vec<[u8; 32]>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SpecAccountSummary {
    pub pubkey: String,
    pub owner: String,
    pub lamports: u64,
    pub space: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SpecRollbackRecord {
    pub slot: u64,
    pub parent_slot: u64,
    pub set_idx: u32,
    pub reason: u8,
    pub source: &'static str,
}

/// Real-time speculative execution event broadcast on `spec_tx` for `bloodSpecSubscribe`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum SpecEvent {
    /// Transactions of a part of a block that has just come in, `received_ns` nanoseconds after 1970. How they
    /// end nobody knows yet. Everybody gets only the signatures of those that they want, see `json_for`.
    #[serde(skip)]
    Seen { slot: u64, received_ns: u64, txs: Vec<SeenTx> },
    #[serde(rename_all = "camelCase")]
    Delta {
        slot: u64,
        parent_slot: u64,
        set_idx: u32,
        flags: u8,
        fec_done_ns: u64,
        svm_done_ns: u64,
        svm_exec_us: u64,
        #[serde(skip_serializing_if = "Option::is_none")]
        signature: Option<String>,
        tx_count: usize,
        account_count: usize,
        txs: Vec<SpecTxSummary>,
        accounts: Vec<SpecAccountSummary>,
    },
    #[serde(rename_all = "camelCase")]
    Rollback {
        slot: u64,
        parent_slot: u64,
        set_idx: u32,
        flags: u8,
        fec_done_ns: u64,
        svm_done_ns: u64,
        reason: u8,
        source: &'static str,
    },
}

impl SpecEvent {
    /// What somebody with this filter gets of it, `None` if that is nothing.
    pub fn json_for(&self, filter: LogsFilter) -> Option<String> {
        match (self, filter) {
            (Self::Seen { slot, received_ns, txs }, _) => {
                let wanted = txs.iter().filter(|tx| match filter {
                    LogsFilter::All => !tx.is_vote,
                    LogsFilter::AllWithVotes => true,
                    LogsFilter::Mentions(key) => tx.accounts.contains(&key),
                });
                let signatures: Vec<&str> = wanted.map(|tx| &tx.signature[..]).collect();
                let event = json!({
                    "kind": "seen",
                    "slot": slot,
                    "receivedNs": received_ns,
                    "signatures": signatures,
                });
                (!signatures.is_empty()).then(|| event.to_string())
            }
            (Self::Delta { .. }, LogsFilter::Mentions(key)) => {
                let mut event = self.clone();
                if let Self::Delta { signature, tx_count, account_count, txs, accounts, .. } = &mut event {
                    let address = encode_pubkey(&key);
                    txs.retain(|tx| tx.mentions.contains(&key));
                    accounts.retain(|account| account.pubkey == address);
                    if txs.is_empty() && accounts.is_empty() {
                        return None;
                    }
                    *signature = txs.first().map(|tx| tx.signature.clone());
                    (*tx_count, *account_count) = (txs.len(), accounts.len());
                }
                serde_json::to_string(&event).ok()
            }
            _ => serde_json::to_string(self).ok(),
        }
    }
}

/// Speculative `BSPEC` v1 reader status snapshot exposed on `GET /v1/spec/status`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SpecStatusSnapshot {
    pub enabled: bool,
    pub connected: bool,
    pub ring_path: String,
    pub rocksdb_writes: u64,
    pub latest_slot: u64,
    pub latest_parent_slot: u64,
    pub latest_set_idx: u32,
    pub deltas_received: u64,
    pub rollbacks_received: u64,
    pub slot_aborts_received: u64,
    pub txs_pushed: u64,
    pub accounts_pushed: u64,
    pub overruns: u64,
    pub last_svm_exec_us: u64,
    pub active_spec_subscribers: u64,
    pub last_rollback: Option<SpecRollbackRecord>,
}

#[derive(Debug)]
struct SpecStatsInner {
    ring_path: String,
    connected: bool,
    latest_slot: u64,
    latest_parent_slot: u64,
    latest_set_idx: u32,
    deltas_received: u64,
    rollbacks_received: u64,
    slot_aborts_received: u64,
    txs_pushed: u64,
    accounts_pushed: u64,
    overruns: u64,
    last_svm_exec_us: u64,
    last_rollback: Option<SpecRollbackRecord>,
}

impl Default for SpecStatsInner {
    fn default() -> Self {
        Self {
            ring_path: crate::spec_shm::DEFAULT_SPEC_RING_PATH.to_string(),
            connected: false,
            latest_slot: 0,
            latest_parent_slot: 0,
            latest_set_idx: 0,
            deltas_received: 0,
            rollbacks_received: 0,
            slot_aborts_received: 0,
            txs_pushed: 0,
            accounts_pushed: 0,
            overruns: 0,
            last_svm_exec_us: 0,
            last_rollback: None,
        }
    }
}

/// What the hub tells the streams of Yellowstone's gRPC, if there are any.
#[derive(Debug)]
pub enum GrpcStreamEvent {
    /// The first part of a block is here.
    EarlySlot {
        slot: u64,
        parent: u64,
    },
    /// Values that the engine has in the middle of a block, if it was checked shortly before.
    SpecDelta {
        accounts: Vec<LiveAccountChange>,
        /// The version of the first one. Every other one has the next.
        version: u64,
    },
    /// A slot that comes to nothing.
    SpecRollback {
        slot: u64,
        parent_slot: u64,
        reason: u8,
    },
    /// A recorded block. Nobody knows yet what became of its transactions.
    ConfirmedBlock {
        block: StreamBlock,
    },
    /// An older block with those of its transactions whose results are known.
    Results {
        block: StreamBlock,
    },
    AccountUpdates {
        accounts: Vec<LiveAccountChange>,
        version: u64,
    },
}

#[derive(Clone, Debug)]
struct OracleSlotRecord {
    summary: FeeOracleSlot,
}

#[derive(Debug)]
struct AccountFeeRing {
    slots: VecDeque<OracleSlotRecord>,
    gen: u64,
}

#[derive(Debug, Default)]
struct FeeOracleInner {
    global_slots: VecDeque<OracleSlotRecord>,
    accounts: HashMap<[u8; 32], AccountFeeRing>,
    account_fifo: VecDeque<([u8; 32], u64)>,
    next_gen: u64,
}

impl FeeOracleInner {
    fn prune_front_tombstones(&mut self, max_steps: usize) {
        for _ in 0..max_steps {
            let Some(&(k, g)) = self.account_fifo.front() else {
                break;
            };
            if self.accounts.get(&k).is_some_and(|ring| ring.gen == g) {
                break;
            }
            self.account_fifo.pop_front();
        }
    }
}

/// Zero-hop in-process Solana priority-fee oracle fed directly by `tap.rs` from parsed
/// `ComputeBudget::SetComputeUnitPrice` instructions.
///
/// Serves lock-free global snapshots via `ArcSwapOption` alongside a 150-slot rolling window
/// and a bounded 4,096-account per-key fee ring.
pub struct FeeOracle {
    pub lowest: LowestFees,
    global_snapshot: ArcSwapOption<FeeOracleSnapshot>,
    inner: parking_lot::RwLock<FeeOracleInner>,
}

impl Default for FeeOracle {
    fn default() -> Self {
        Self::new()
    }
}

#[inline]
fn percentile_sorted(sorted: &[u64], pct: usize) -> u64 {
    if sorted.is_empty() {
        return 0;
    }
    let n = sorted.len();
    let rank = (n * pct).div_ceil(100).saturating_sub(1).min(n - 1);
    sorted[rank]
}

fn build_slot_record(slot: u64, mut paid_fees: Vec<u64>) -> OracleSlotRecord {
    let paid_txs = paid_fees.len().min(u32::MAX as usize) as u32;
    if paid_fees.is_empty() {
        return OracleSlotRecord {
            summary: FeeOracleSlot {
                slot,
                p25: 0,
                p50: 0,
                p75: 0,
                p90: 0,
                p99: 0,
                paid_txs: 0,
            },
        };
    }

    paid_fees.sort_unstable();
    let summary = FeeOracleSlot {
        slot,
        p25: percentile_sorted(&paid_fees, 25),
        p50: percentile_sorted(&paid_fees, 50),
        p75: percentile_sorted(&paid_fees, 75),
        p90: percentile_sorted(&paid_fees, 90),
        p99: percentile_sorted(&paid_fees, 99),
        paid_txs,
    };

    OracleSlotRecord { summary }
}

fn compute_snapshot_from_ring(slots: &VecDeque<OracleSlotRecord>) -> Option<FeeOracleSnapshot> {
    let latest_slot = slots.back()?.summary.slot;
    let recent: Vec<FeeOracleSlot> = slots.iter().map(|rec| rec.summary.clone()).collect();

    // Match `svm/fees.blood` (`FeeOracle.tiers(20)`): compute each tier as the median of
    // per-slot quantiles across the newest 20 paid slots so single-tx MEV/oracle spikes
    // (e.g. 300-CU transactions bidding 550M uL/CU) never blow up the Ultra (p99) tier.
    let mut tier_samples: u64 = 0;
    let mut p25s: Vec<u64> = Vec::with_capacity(FEE_ORACLE_TIER_WINDOW_SLOTS);
    let mut p50s: Vec<u64> = Vec::with_capacity(FEE_ORACLE_TIER_WINDOW_SLOTS);
    let mut p75s: Vec<u64> = Vec::with_capacity(FEE_ORACLE_TIER_WINDOW_SLOTS);
    let mut p90s: Vec<u64> = Vec::with_capacity(FEE_ORACLE_TIER_WINDOW_SLOTS);
    let mut p99s: Vec<u64> = Vec::with_capacity(FEE_ORACLE_TIER_WINDOW_SLOTS);

    for rec in slots.iter().rev().take(FEE_ORACLE_TIER_WINDOW_SLOTS) {
        if rec.summary.paid_txs == 0 {
            continue;
        }
        tier_samples = tier_samples.saturating_add(rec.summary.paid_txs as u64);
        p25s.push(rec.summary.p25);
        p50s.push(rec.summary.p50);
        p75s.push(rec.summary.p75);
        p90s.push(rec.summary.p90);
        p99s.push(rec.summary.p99);
    }

    p25s.sort_unstable();
    p50s.sort_unstable();
    p75s.sort_unstable();
    p90s.sort_unstable();
    p99s.sort_unstable();

    Some(FeeOracleSnapshot {
        slot: latest_slot,
        samples: tier_samples,
        p25: percentile_sorted(&p25s, 50),
        p50: percentile_sorted(&p50s, 50),
        p75: percentile_sorted(&p75s, 50),
        p90: percentile_sorted(&p90s, 50),
        p99: percentile_sorted(&p99s, 50),
        recent,
    })
}

impl FeeOracle {
    pub fn new() -> Self {
        Self {
            lowest: LowestFees::default(),
            global_snapshot: ArcSwapOption::empty(),
            inner: parking_lot::RwLock::new(FeeOracleInner::default()),
        }
    }

    /// Records one indexed block's per-transaction `(cu_price_micro_lamports, account_keys)` samples,
    /// updating both the 150-slot global ring (publishing a lock-free `ArcSwap` snapshot) and the
    /// bounded 4,096-account per-key ring.
    pub fn record_block(&self, slot: u64, fees: &[(u64, Vec<[u8; 32]>)]) {
        self.lowest.record_block(slot, fees);
        let mut paid_global: Vec<u64> = Vec::with_capacity(fees.len());
        let mut per_account: HashMap<[u8; 32], Vec<u64>> = HashMap::new();
        let mut tx_seen_keys: HashSet<[u8; 32]> = HashSet::new();

        for (cu_price, keys) in fees {
            if *cu_price == 0 {
                continue;
            }
            paid_global.push(*cu_price);
            tx_seen_keys.clear();
            for &key in keys {
                if tx_seen_keys.insert(key) {
                    per_account.entry(key).or_default().push(*cu_price);
                }
            }
        }

        let global_record = build_slot_record(slot, paid_global);
        let account_records: Vec<([u8; 32], OracleSlotRecord)> = per_account
            .into_iter()
            .map(|(k, vals)| (k, build_slot_record(slot, vals)))
            .collect();

        let new_global_snapshot = {
            let mut inner = self.inner.write();

            // Maintain monotonic 150-slot global ring.
            if let Some(back) = inner.global_slots.back_mut() {
                if back.summary.slot == slot {
                    *back = global_record;
                } else if slot > back.summary.slot {
                    inner.global_slots.push_back(global_record);
                    while inner.global_slots.len() > FEE_ORACLE_WINDOW_SLOTS {
                        inner.global_slots.pop_front();
                    }
                }
            } else {
                inner.global_slots.push_back(global_record);
            }

            // Update per-account rings with bounded 4,096-account O(1) FIFO eviction.
            for (acct_key, rec) in account_records {
                let gen = {
                    inner.next_gen = inner.next_gen.wrapping_add(1);
                    if inner.next_gen == 0 {
                        inner.next_gen = 1;
                    }
                    inner.next_gen
                };

                if let Some(ring) = inner.accounts.get_mut(&acct_key) {
                    ring.gen = gen;
                    if let Some(back) = ring.slots.back_mut() {
                        if back.summary.slot == slot {
                            *back = rec;
                        } else if slot > back.summary.slot {
                            ring.slots.push_back(rec);
                            while ring.slots.len() > FEE_ORACLE_WINDOW_SLOTS {
                                ring.slots.pop_front();
                            }
                        }
                    } else {
                        ring.slots.push_back(rec);
                    }
                    inner.account_fifo.push_back((acct_key, gen));
                    inner.prune_front_tombstones(2);
                } else {
                    while inner.accounts.len() >= FEE_ORACLE_MAX_ACCOUNTS {
                        let Some((old_key, old_gen)) = inner.account_fifo.pop_front() else {
                            inner.accounts.clear();
                            break;
                        };
                        if inner
                            .accounts
                            .get(&old_key)
                            .is_some_and(|ring| ring.gen == old_gen)
                        {
                            inner.accounts.remove(&old_key);
                        }
                    }
                    inner.prune_front_tombstones(4);
                    let mut slots = VecDeque::with_capacity(8);
                    slots.push_back(rec);
                    inner
                        .accounts
                        .insert(acct_key, AccountFeeRing { slots, gen });
                    inner.account_fifo.push_back((acct_key, gen));
                }
            }

            compute_snapshot_from_ring(&inner.global_slots)
        };

        if let Some(snap) = new_global_snapshot {
            self.global_snapshot.store(Some(Arc::new(snap)));
        }
    }

    /// Returns the latest fee oracle snapshot globally (`account == None`, lock-free `ArcSwap`)
    /// or scoped to a specific writable account (`account == Some(pubkey)`).
    pub fn snapshot(&self, account: Option<&[u8; 32]>) -> Option<FeeOracleSnapshot> {
        match account {
            None => self.global_snapshot.load_full().map(|arc| (*arc).clone()),
            Some(key) => {
                let inner = self.inner.read();
                let ring = inner.accounts.get(key)?;
                compute_snapshot_from_ring(&ring.slots)
            }
        }
    }
}

#[derive(Debug, Clone)]
pub struct LiveAccountChange {
    pub pubkey: [u8; 32],
    pub slot: u64,
    pub lamports: u64,
    pub owner: [u8; 32],
    pub executable: bool,
    pub rent_epoch: u64,
    pub data: Vec<u8>,
}

impl LiveAccountChange {
    /// The account as it is at `slot`. A closed one looks like one that never was.
    pub fn at(pubkey: [u8; 32], slot: u64, row: Option<&StoredAccount>) -> Self {
        let row = row.filter(|row| row.lamports > 0);
        Self {
            pubkey,
            slot,
            lamports: row.map_or(0, |row| row.lamports),
            owner: row.map_or(SYSTEM_PROGRAM_ID, |row| row.owner),
            executable: row.is_some_and(|row| row.executable),
            rent_epoch: row.map_or(0, |row| row.rent_epoch),
            data: row.map_or_else(Vec::new, |row| row.data.clone()),
        }
    }

    /// The same with a value of the engine, which does not tell the rent epoch. A transaction that writes an
    /// account marks it as exempt from rent for good, if it has enough lamports, and new accounts without
    /// enough are refused. So the mark is certain where a row has it, or where there was no account. Otherwise
    /// `None`: a layer has to tell.
    pub fn of_engine(
        db: &StateDb,
        pubkey: [u8; 32],
        slot: u64,
        row: Option<&StoredAccount>,
    ) -> Option<Self> {
        let mut change = Self::at(pubkey, slot, row);
        if change.lamports > 0 {
            let before = db.read_exact(&[pubkey]).ok()?.accounts.pop()?;
            let is_exempt = before.row.map_or(before.known, |row| row.rent_epoch == u64::MAX);
            change.rent_epoch = is_exempt.then_some(u64::MAX)?;
        }
        Some(change)
    }
}

#[derive(Debug, Clone)]
pub struct LiveTxEvent {
    pub signature: [u8; 64],
    pub slot: u64,
    pub err: Option<String>,
    pub mentions: Vec<[u8; 32]>,
    pub logs: Vec<String>,
    pub is_vote: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LiveVoteEvent {
    pub vote_pubkey: [u8; 32],
    pub signature: [u8; 64],
    pub hash: [u8; 32],
    pub slots: Vec<u64>,
    pub timestamp: Option<i64>,
}

#[derive(Debug, Clone)]
pub struct LiveBlockEvent {
    pub slot: u64,
    pub parent_slot: u64,
    pub blockhash: String,
    pub block_time: i64,
    #[allow(dead_code)]
    pub tx_count: u32,
    pub signatures: Vec<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AccountEncoding {
    Base64,
    Base64Zstd,
    JsonParsed,
}

/// How a subscriber wants to have the accounts.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct AccountForm {
    pub encoding: AccountEncoding,
    pub slice: Option<DataSlice>,
}

impl From<AccountEncoding> for AccountForm {
    fn from(encoding: AccountEncoding) -> Self {
        Self { encoding, slice: None }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LogsFilter {
    All,
    AllWithVotes,
    Mentions([u8; 32]),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MemcmpFilter {
    pub offset: usize,
    pub bytes: Vec<u8>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProgramSubFilter {
    pub form: AccountForm,
    pub data_size: Option<usize>,
    pub memcmp: Vec<MemcmpFilter>,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WsStats {
    pub clients: u64,
    pub subscriptions: u64,
    pub notifications_sent: u64,
}

#[derive(Debug, Clone, Copy)]
enum SubKind {
    Slot,
    Root,
    Vote,
    BlockAll,
    BlockMention([u8; 32]),
    Signature([u8; 64]),
    Account([u8; 32]),
    LogsAll,
    LogsMention([u8; 32]),
    Program([u8; 32]),
}

#[derive(Debug)]
struct ClientEntry {
    /// Where it comes from, if its sockets are counted.
    from: Option<IpAddr>,
    sender: Outbox,
    subs: HashMap<u64, (SubKind, Commitment)>,
}

#[derive(Debug, Clone, Copy)]
struct SlotSub {
    sub_id: u64,
    client_id: u64,
    commitment: Commitment,
}

#[derive(Debug, Clone, Copy)]
struct RootSub {
    sub_id: u64,
    client_id: u64,
}

#[derive(Debug, Clone, Copy)]
struct VoteSub {
    sub_id: u64,
    client_id: u64,
}

#[derive(Debug, Clone, Copy)]
struct BlockSub {
    sub_id: u64,
    client_id: u64,
    #[allow(dead_code)]
    commitment: Commitment,
}

#[derive(Debug, Clone, Copy)]
struct SignatureSub {
    sub_id: u64,
    client_id: u64,
    commitment: Commitment,
}

#[derive(Debug, Clone, Copy)]
struct AccountSub {
    sub_id: u64,
    client_id: u64,
    form: AccountForm,
    commitment: Commitment,
}

#[derive(Debug, Clone, Copy)]
struct LogsAllSub {
    sub_id: u64,
    client_id: u64,
    include_votes: bool,
    commitment: Commitment,
}

#[derive(Debug, Clone, Copy)]
struct LogsMentionSub {
    sub_id: u64,
    client_id: u64,
    commitment: Commitment,
}

#[derive(Debug, Clone)]
struct ProgramSub {
    sub_id: u64,
    client_id: u64,
    filter: ProgramSubFilter,
    commitment: Commitment,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum PushedFrom {
    /// The engine, while the block still comes in. That is only for those who want `processed`.
    EarlyBlock,
    /// The engine, after a block, with a checked bank hash.
    Engine,
    /// The engine, after a block, sure of the account, but nobody has checked its bank hash. That is not for those who
    /// want `finalized`.
    SureEngine,
    /// A new layer, so it is exact.
    Layer,
}

/// Who gets a value.
#[derive(Debug, Clone, Copy)]
struct Reach {
    processed: bool,
    confirmed: bool,
    finalized: bool,
}

impl Reach {
    fn has(self, commitment: Commitment) -> bool {
        match commitment {
            Commitment::Processed => self.processed,
            Commitment::Confirmed => self.confirmed,
            Commitment::Finalized => self.finalized,
        }
    }
}

/// The slots of the newest values of an account that went out ahead of the layers.
#[derive(Debug, Default, Clone, Copy)]
struct Ahead {
    /// To everybody.
    checked: u64,
    /// To everybody but those who want `finalized`.
    sure: u64,
    /// While the block still came in.
    early: u64,
}

/// What went out already.
#[derive(Debug, Default)]
struct Told {
    /// The exact slot of the newest layer.
    layer: u64,
    /// The newest slot at which the bank hash of the engine was checked.
    engine: u64,
    ahead: HashMap<[u8; 32], Ahead>,
}

impl Told {
    /// Who gets the value of an account at `slot`: nobody gets an older one after a newer one.
    fn reach(&mut self, key: &[u8; 32], slot: u64, from: PushedFrom) -> Reach {
        let ahead = self.ahead.get(key).copied().unwrap_or_default();
        let is_new = slot >= ahead.checked.max(self.layer);
        let is_newest = is_new && slot >= ahead.sure;
        let reach = Reach {
            processed: is_newest && slot >= ahead.early,
            confirmed: is_newest && from != PushedFrom::EarlyBlock,
            finalized: is_new && matches!(from, PushedFrom::Engine | PushedFrom::Layer),
        };
        if is_new && from != PushedFrom::Layer {
            if self.ahead.len() >= TOLD_AHEAD_MAX {
                self.ahead.clear();
            }
            let ahead = self.ahead.entry(*key).or_default();
            match from {
                PushedFrom::EarlyBlock => ahead.early = ahead.early.max(slot),
                PushedFrom::SureEngine => ahead.sure = ahead.sure.max(slot),
                _ => ahead.checked = slot,
            }
        }
        reach
    }
}

/// What somebody wants to hear about: accounts by their address, and all accounts of a program.
#[derive(Debug, Default)]
pub struct Watched {
    pub accounts: HashSet<[u8; 32]>,
    pub programs: HashSet<[u8; 32]>,
    /// The transactions of every new block.
    pub transactions: bool,
    /// What became of the transactions of older blocks.
    pub results: bool,
    /// The same as soon as the engine has run a block.
    pub at_once: bool,
}

/// Keeps in the hub what a gRPC stream wants to hear about, until it is dropped.
pub struct StreamWatch {
    hub: Arc<SubscriptionHub>,
    watched: Watched,
}

impl Drop for StreamWatch {
    fn drop(&mut self) {
        self.hub.stream_watches.write().remove(&self.watched);
    }
}

/// How many gRPC streams want to hear about something. One stream can name a hundred thousand accounts, so they are
/// not put together anew for every block.
#[derive(Debug, Default)]
struct StreamWatches {
    accounts: HashMap<[u8; 32], usize>,
    programs: HashMap<[u8; 32], usize>,
    transactions: usize,
    results: usize,
    at_once: usize,
}

impl StreamWatches {
    fn add(&mut self, watched: &Watched) {
        for (counts, keys) in [(&mut self.accounts, &watched.accounts), (&mut self.programs, &watched.programs)] {
            for key in keys {
                *counts.entry(*key).or_default() += 1;
            }
        }
        self.transactions += usize::from(watched.transactions);
        self.results += usize::from(watched.results);
        self.at_once += usize::from(watched.at_once);
    }

    fn remove(&mut self, watched: &Watched) {
        for (counts, keys) in [(&mut self.accounts, &watched.accounts), (&mut self.programs, &watched.programs)] {
            for key in keys {
                if let Some(count) = counts.get_mut(key) {
                    *count -= 1;
                    if *count == 0 {
                        counts.remove(key);
                    }
                }
            }
        }
        self.transactions -= usize::from(watched.transactions);
        self.results -= usize::from(watched.results);
        self.at_once -= usize::from(watched.at_once);
    }
}

#[derive(Debug, Default)]
struct HubInner {
    clients: HashMap<u64, ClientEntry>,
    total_subscriptions: usize,
    slot_subs: Vec<SlotSub>,
    root_subs: Vec<RootSub>,
    vote_subs: Vec<VoteSub>,
    last_root_slot: u64,
    block_all_subs: Vec<BlockSub>,
    block_mention_subs: HashMap<[u8; 32], Vec<BlockSub>>,
    signature_subs: HashMap<[u8; 64], Vec<SignatureSub>>,
    account_subs: HashMap<[u8; 32], Vec<AccountSub>>,
    logs_all_subs: Vec<LogsAllSub>,
    logs_mention_subs: HashMap<[u8; 32], Vec<LogsMentionSub>>,
    program_subs: HashMap<[u8; 32], Vec<ProgramSub>>,
    early_slots_ring: VecDeque<u64>,
    early_slots_set: HashSet<u64>,
    early_sigs_ring: VecDeque<[u8; 64]>,
    early_sigs_set: HashSet<[u8; 64]>,
}

impl HubInner {
    /// The subscriptions that want the logs of a transaction, each once, and the way to their clients. While there is only
    /// the word of the engine they are those with `processed`, and later all but those who have heard it.
    fn wanted_logs(&self, tx: &StreamTx, at_once: bool) -> Vec<(&Outbox, u64)> {
        let of_all = self.logs_all_subs.iter().filter(|sub| !tx.is_vote || sub.include_votes);
        let of_all = of_all.map(|sub| (sub.sub_id, sub.client_id, sub.commitment));
        let of_some = tx.keys.iter().filter_map(|key| self.logs_mention_subs.get(key)).flatten();
        let of_some = of_some.map(|sub| (sub.sub_id, sub.client_id, sub.commitment));
        let is_told = tx.is_told || self.early_sigs_set.contains(&tx.signature);
        let fits = |commitment| if commitment == Commitment::Processed { !is_told } else { !at_once };
        let mut seen = HashSet::new();
        of_all
            .chain(of_some)
            .filter(|(sub, _, commitment)| fits(*commitment) && seen.insert(*sub))
            .filter_map(|(sub, client, _)| Some((&self.clients.get(&client)?.sender, sub)))
            .collect()
    }
}

/// Thread-safe (`Send + Sync`) real-time WebSocket + Yellowstone gRPC + ShredStream + speculative
/// `BSPEC` v1 subscription hub + in-process `FeeOracle` + `TipFloorOracle` + `bloodStateSubscribe`.
pub struct SubscriptionHub {
    pub fee_oracle: Arc<FeeOracle>,
    pub tip_oracle: Arc<TipFloorOracle>,
    inner: RwLock<HubInner>,
    /// What all clients together have not taken yet.
    waiting_bytes: Arc<AtomicUsize>,
    next_client_id: AtomicU64,
    next_sub_id: AtomicU64,
    /// Every account update for the gRPC streams has a higher number than all before it, also after a restart.
    next_version: AtomicU64,
    notifications_sent: AtomicU64,
    processed_subs: AtomicU64,
    blood_state_tx: broadcast::Sender<Arc<String>>,
    latest_blood_state: ArcSwapOption<String>,
    grpc_tx: broadcast::Sender<Arc<GrpcStreamEvent>>,
    shred_tx: broadcast::Sender<Arc<ShredEntryEvent>>,
    spec_tx: broadcast::Sender<Arc<SpecEvent>>,
    shred_active_subs: AtomicU64,
    shred_max_subs: AtomicU64,
    shred_dropped_frames: AtomicU64,
    shred_stats: parking_lot::RwLock<ShredStatsInner>,
    spec_stats: parking_lot::RwLock<SpecStatsInner>,
    /// The newest blocks, so that each of them is told as a root when several become final at once.
    recent_blocks: parking_lot::Mutex<VecDeque<u64>>,
    /// For what the engine does not say about an account.
    db: OnceLock<Arc<StateDb>>,
    stream_watches: parking_lot::RwLock<StreamWatches>,
    told: parking_lot::Mutex<Told>,
}

impl Default for SubscriptionHub {
    fn default() -> Self {
        Self::new()
    }
}

/// The account as the answer to `getAccountInfo` has it.
fn format_account_value(
    acct: &LiveAccountChange,
    form: AccountForm,
    db: Option<&StateDb>,
) -> Value {
    let row = StoredAccount {
        slot: acct.slot,
        lamports: acct.lamports,
        owner: acct.owner,
        executable: acct.executable,
        rent_epoch: acct.rent_epoch,
        sure: true,
        stale: false,
        data: acct.data.clone(),
    };
    crate::rpc::encode_pushed_account(&acct.pubkey, &row, form, db)
}

/// Why nobody gets one more socket now.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum NoSocket {
    TooManyOfOne,
    AllTaken,
}

/// All addresses of one line: an IPv6 network has more of them than anybody can count.
pub(crate) fn line_of(address: IpAddr) -> IpAddr {
    match address.to_canonical() {
        IpAddr::V4(address) => IpAddr::V4(address),
        IpAddr::V6(address) => {
            let [a, b, c, d, ..] = address.segments();
            IpAddr::V6(Ipv6Addr::new(a, b, c, d, 0, 0, 0, 0))
        }
    }
}

impl SubscriptionHub {
    /// Creates a new empty `SubscriptionHub` with an attached in-process [`FeeOracle`],
    /// [`TipFloorOracle`], `bloodStateSubscribe`, Yellowstone gRPC, ShredStream, and speculative
    /// `bloodSpecSubscribe` broadcast channels.
    pub fn new() -> Self {
        let (blood_state_tx, _) = broadcast::channel(BLOOD_STATE_CHANNEL_CAPACITY);
        let (grpc_tx, _) = broadcast::channel(GRPC_EVENT_CHANNEL_CAPACITY);
        let (shred_tx, _) = broadcast::channel(SHRED_ENTRY_CHANNEL_CAPACITY);
        let (spec_tx, _) = broadcast::channel(SPEC_EVENT_CHANNEL_CAPACITY);
        Self {
            fee_oracle: Arc::new(FeeOracle::new()),
            tip_oracle: Arc::new(TipFloorOracle::new()),
            inner: RwLock::new(HubInner::default()),
            waiting_bytes: Arc::default(),
            next_client_id: AtomicU64::new(1),
            next_sub_id: AtomicU64::new(1),
            next_version: AtomicU64::new(
                SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_micros() as u64,
            ),
            notifications_sent: AtomicU64::new(0),
            processed_subs: AtomicU64::new(0),
            blood_state_tx,
            latest_blood_state: ArcSwapOption::empty(),
            grpc_tx,
            shred_tx,
            spec_tx,
            shred_active_subs: AtomicU64::new(0),
            shred_max_subs: AtomicU64::new(DEFAULT_SHREDSTREAM_MAX_SUBS as u64),
            shred_dropped_frames: AtomicU64::new(0),
            shred_stats: parking_lot::RwLock::new(ShredStatsInner::default()),
            spec_stats: parking_lot::RwLock::new(SpecStatsInner::default()),
            db: OnceLock::new(),
            stream_watches: parking_lot::RwLock::default(),
            told: parking_lot::Mutex::default(),
            recent_blocks: parking_lot::Mutex::default(),
        }
    }

    /// Returns a reference to the shared in-process [`FeeOracle`].
    #[inline]
    pub fn fee_oracle(&self) -> &Arc<FeeOracle> {
        &self.fee_oracle
    }

    /// Returns a reference to the shared in-process [`TipFloorOracle`].
    #[inline]
    pub fn tip_oracle(&self) -> &Arc<TipFloorOracle> {
        &self.tip_oracle
    }

    /// Subscribes a Yellowstone Dragon's Mouth gRPC client to live stream events.
    #[inline]
    pub fn subscribe_grpc(&self) -> broadcast::Receiver<Arc<GrpcStreamEvent>> {
        self.grpc_tx.subscribe()
    }

    /// Subscribes a drop-in ShredStream gRPC client to raw bincode `Vec<Entry>` batches.
    #[inline]
    pub fn subscribe_shreds(&self) -> broadcast::Receiver<Arc<ShredEntryEvent>> {
        self.shred_tx.subscribe()
    }

    /// Subscribes a `bloodSpecSubscribe` WebSocket client to speculative delta/rollback events.
    #[inline]
    pub fn subscribe_spec(&self) -> broadcast::Receiver<Arc<SpecEvent>> {
        self.spec_tx.subscribe()
    }

    /// Configures the reported maximum concurrent ShredStream subscriber limit.
    #[inline]
    pub fn set_shredstream_max_subs(&self, max_subs: usize) {
        self.shred_max_subs
            .store(max_subs.max(1) as u64, Ordering::Relaxed);
    }

    #[inline]
    pub fn inc_shred_subs(&self) {
        self.shred_active_subs.fetch_add(1, Ordering::Relaxed);
    }

    #[inline]
    pub fn dec_shred_subs(&self) {
        self.shred_active_subs.fetch_sub(1, Ordering::Relaxed);
    }

    #[inline]
    pub fn inc_shred_dropped(&self, n: u64) {
        if n > 0 {
            self.shred_dropped_frames.fetch_add(n, Ordering::Relaxed);
        }
    }

    /// Publishes one decoded `BSHM` v3 `TAP_TYPE_EARLY_ENTRIES` (`type = 4`) frame.
    ///
    /// Updates lightweight rolling stats (latest 32 batches) for `GET /v1/shreds` and broadcasts
    /// to active ShredStream gRPC subscribers with **zero `Arc` allocation when 0 receivers** are
    /// connected.
    #[allow(clippy::too_many_arguments)]
    pub fn publish_shred_entries(
        &self,
        slot: u64,
        parent_slot: u64,
        from_set: u32,
        to_set: u32,
        flags: u8,
        first_shred_ns: u64,
        fec_done_ns: u64,
        entries_bytes: Vec<u8>,
    ) {
        let bytes_len = entries_bytes.len();
        let (entry_count, tx_count) = count_bincode_entries_and_txs(&entries_bytes);
        let fec_recovered = (flags & 0x01) != 0;
        let contiguous = (flags & 0x02) != 0;
        let ends_block = (flags & 0x04) != 0;
        let fec_latency_us = fec_done_ns.saturating_sub(first_shred_ns) / 1_000;

        {
            let mut st = self.shred_stats.write();
            st.total_batches = st.total_batches.saturating_add(1);
            st.total_entries = st.total_entries.saturating_add(entry_count as u64);
            st.total_transactions = st.total_transactions.saturating_add(tx_count as u64);
            st.total_bytes = st.total_bytes.saturating_add(bytes_len as u64);
            if fec_recovered {
                st.fec_recovered_batches = st.fec_recovered_batches.saturating_add(1);
            }
            if slot > st.latest_slot {
                st.latest_slot = slot;
            }
            if st.recent.len() >= SHRED_RECENT_BATCHES_CAP {
                st.recent.pop_front();
            }
            st.recent.push_back(ShredBatchSummary {
                slot,
                parent_slot,
                from_set,
                to_set,
                fec_set: to_set,
                flags,
                fec_recovered,
                rs_fec_recovered: fec_recovered,
                contiguous,
                ends_block,
                first_shred_ns,
                fec_done_ns,
                fec_latency_us,
                bytes: bytes_len,
                entries_bytes: bytes_len,
                entry_count,
                tx_count,
            });
        }

        // Strict 0-alloc fast path when zero ShredStream subscribers are active.
        if self.shred_tx.receiver_count() > 0 {
            let ev = Arc::new(ShredEntryEvent {
                slot,
                parent_slot,
                from_set,
                to_set,
                flags,
                first_shred_ns,
                fec_done_ns,
                entries_bytes,
            });
            let _ = self.shred_tx.send(ev);
        }
    }

    /// Records a `BSHM` v3 `TAP_TYPE_SLOT_ABORT` (`type = 5`) frame and fans out rollback alerts
    /// to `bloodSpecSubscribe` and Yellowstone `PROCESSED` subscribers without touching RocksDB.
    pub fn publish_slot_abort(&self, slot: u64, parent_slot: u64, reason: u8) {
        {
            let mut st = self.shred_stats.write();
            st.aborted_slots = st.aborted_slots.saturating_add(1);
        }
        {
            let mut sp = self.spec_stats.write();
            sp.slot_aborts_received = sp.slot_aborts_received.saturating_add(1);
            sp.last_rollback = Some(SpecRollbackRecord {
                slot,
                parent_slot,
                set_idx: 0,
                reason,
                source: "slot_abort",
            });
        }
        if self.grpc_tx.receiver_count() > 0 {
            let _ = self.grpc_tx.send(Arc::new(GrpcStreamEvent::SpecRollback {
                slot,
                parent_slot,
                reason,
            }));
        }
        if self.spec_tx.receiver_count() > 0 {
            let _ = self.spec_tx.send(Arc::new(SpecEvent::Rollback {
                slot,
                parent_slot,
                set_idx: 0,
                flags: 0,
                fec_done_ns: 0,
                svm_done_ns: 0,
                reason,
                source: "slot_abort",
            }));
        }
    }

    /// Returns a JSON-ready snapshot of ShredStream stats + latest 32 entry batches (newest first).
    pub fn shred_stats_snapshot(&self) -> ShredStreamStatsSnapshot {
        let st = self.shred_stats.read();
        let active_subs = self.shred_active_subs.load(Ordering::Relaxed);
        let recent_vec: Vec<ShredBatchSummary> = st.recent.iter().rev().cloned().collect();
        ShredStreamStatsSnapshot {
            endpoint: "shreds.bloodclient.app:443",
            service: "shredstream.ShredstreamProxy/SubscribeEntries",
            slot: st.latest_slot,
            latest_slot: st.latest_slot,
            active_subscribers: active_subs,
            subscribers: active_subs,
            max_subscribers: self.shred_max_subs.load(Ordering::Relaxed),
            total_batches: st.total_batches,
            fec_sets_total: st.total_batches,
            total_entries: st.total_entries,
            total_transactions: st.total_transactions,
            total_bytes: st.total_bytes,
            fec_recovered_batches: st.fec_recovered_batches,
            rs_fec_recovered_total: st.fec_recovered_batches,
            aborted_slots: st.aborted_slots,
            dropped_frames: self.shred_dropped_frames.load(Ordering::Relaxed),
            recent_batches: recent_vec.clone(),
            entries: recent_vec,
        }
    }

    /// Updates `BSPEC` v1 shared-memory ring connection metadata for `GET /v1/spec/status`.
    pub fn update_spec_ring_status(&self, ring_path: String, connected: bool, overruns: u64) {
        let mut sp = self.spec_stats.write();
        sp.ring_path = ring_path;
        sp.connected = connected;
        sp.overruns = overruns;
    }

    /// Returns a JSON-ready snapshot of the speculative `BSPEC` v1 consumer (`rocksdbWrites` is always 0).
    pub fn spec_status_snapshot(&self) -> SpecStatusSnapshot {
        let sp = self.spec_stats.read();
        SpecStatusSnapshot {
            enabled: true,
            connected: sp.connected,
            ring_path: sp.ring_path.clone(),
            rocksdb_writes: 0,
            latest_slot: sp.latest_slot,
            latest_parent_slot: sp.latest_parent_slot,
            latest_set_idx: sp.latest_set_idx,
            deltas_received: sp.deltas_received,
            rollbacks_received: sp.rollbacks_received,
            slot_aborts_received: sp.slot_aborts_received,
            txs_pushed: sp.txs_pushed,
            accounts_pushed: sp.accounts_pushed,
            overruns: sp.overruns,
            last_svm_exec_us: sp.last_svm_exec_us,
            active_spec_subscribers: self.spec_tx.receiver_count() as u64,
            last_rollback: sp.last_rollback.clone(),
        }
    }

    /// Fans out a speculative `BSPEC` v1 `SpecDelta` frame EXCLUSIVELY to `Commitment::Processed`
    /// WebSocket subscribers (`accountSubscribe`, `programSubscribe`, `logsSubscribe`,
    /// `signatureSubscribe`), `bloodSpecSubscribe`, and Yellowstone gRPC (`PROCESSED`) streams.
    ///
    /// NEVER writes to RocksDB and NEVER emits to `Commitment::Confirmed` or `Finalized` clients.
    pub fn publish_spec_delta(&self, delta: &SpecDeltaFrame) {
        let svm_exec_us = delta.svm_done_ns.saturating_sub(delta.fec_done_ns) / 1_000;
        {
            let mut sp = self.spec_stats.write();
            sp.deltas_received = sp.deltas_received.saturating_add(1);
            sp.txs_pushed = sp.txs_pushed.saturating_add(delta.txs.len() as u64);
            sp.accounts_pushed = sp.accounts_pushed.saturating_add(delta.accounts.len() as u64);
            sp.latest_slot = delta.slot;
            sp.latest_parent_slot = delta.parent_slot;
            sp.latest_set_idx = delta.set_idx;
            sp.last_svm_exec_us = svm_exec_us;
        }

        // While its bank hash is not checked, all that the engine says can be wrong: the values, and also that
        // a transaction went through.
        let is_trusted = delta.slot <= self.told.lock().engine.saturating_add(EARLY_TRUST_SLOTS);
        let outcome_of = |tx: &SpecTxDelta| {
            if is_trusted { tx.outcome.clone() } else { SpecTxOutcome::Unknown }
        };

        // 1. Zero-alloc `bloodSpecSubscribe` fanout only when at least one receiver exists.
        if self.spec_tx.receiver_count() > 0 {
            let txs_summary: Vec<SpecTxSummary> = delta
                .txs
                .iter()
                .map(|t| {
                    let outcome = outcome_of(t);
                    let err = match &outcome {
                        SpecTxOutcome::Unknown => None,
                        SpecTxOutcome::Ok => Some(Value::Null),
                        SpecTxOutcome::Failed(Some(real_err)) => Some(err_to_json(Some(real_err))),
                        SpecTxOutcome::Failed(None) => None,
                    };
                    SpecTxSummary {
                        signature: encode_signature(&t.signature),
                        status: outcome.as_str(),
                        exec_verified: outcome.is_verified(),
                        compute_units: outcome.is_verified().then_some(t.compute_units),
                        err,
                        logs_count: t.logs.len(),
                        mentions: t.mentions.clone(),
                    }
                })
                .collect();
            let first_sig = txs_summary.first().map(|t| t.signature.clone());
            let accts_summary: Vec<SpecAccountSummary> = delta
                .accounts
                .iter()
                .filter(|_| is_trusted)
                .map(|a| SpecAccountSummary {
                    pubkey: encode_pubkey(&a.pubkey),
                    owner: encode_pubkey(&a.owner),
                    lamports: a.lamports,
                    space: a.data.len(),
                })
                .collect();
            let _ = self.spec_tx.send(Arc::new(SpecEvent::Delta {
                slot: delta.slot,
                parent_slot: delta.parent_slot,
                set_idx: delta.set_idx,
                flags: delta.flags,
                fec_done_ns: delta.fec_done_ns,
                svm_done_ns: delta.svm_done_ns,
                svm_exec_us,
                signature: first_sig,
                tx_count: delta.txs.len(),
                account_count: delta.accounts.len(),
                txs: txs_summary,
                accounts: accts_summary,
            }));
        }

        let need_grpc = self.grpc_tx.receiver_count() > 0;
        let need_ws = self.processed_subs.load(Ordering::Relaxed) > 0;
        if !need_grpc && !need_ws {
            return;
        }

        let live_accounts: Vec<LiveAccountChange> = delta
            .accounts
            .iter()
            .filter(|_| is_trusted)
            .filter_map(|a| {
                let row = StoredAccount {
                    slot: delta.slot,
                    lamports: a.lamports,
                    owner: a.owner,
                    executable: a.executable,
                    rent_epoch: 0,
                    sure: true,
                    stale: false,
                    data: a.data.clone(),
                };
                LiveAccountChange::of_engine(self.db.get()?, a.pubkey, delta.slot, Some(&row))
            })
            .collect();

        // Include mutated account pubkeys & owners in tx mentions when batch has 1 tx or as fallback
        // so `logsSubscribe({ mentions: [pubkey] }, { commitment: "processed" })` matches cleanly.
        let mut batch_acct_mentions: Vec<[u8; 32]> = Vec::new();
        if !delta.txs.is_empty() && !delta.accounts.is_empty() {
            let mut seen_m = HashSet::new();
            for a in &delta.accounts {
                if seen_m.insert(a.pubkey) {
                    batch_acct_mentions.push(a.pubkey);
                }
                if seen_m.insert(a.owner) {
                    batch_acct_mentions.push(a.owner);
                }
            }
        }

        // STRICT HONESTY INVARIANT:
        // NEVER emit `Unknown` (unexecuted / unsure) transactions or fabricate `"SpecExecutionFailed"`
        // on `logsSubscribe` or `signatureSubscribe`!
        // Only genuinely executed `Ok` or `Failed(Some(real_err))` transactions are emitted.
        let live_txs: Vec<LiveTxEvent> = delta
            .txs
            .iter()
            .filter_map(|t| {
                let err = match outcome_of(t) {
                    SpecTxOutcome::Unknown => return None,
                    SpecTxOutcome::Ok => None,
                    SpecTxOutcome::Failed(Some(real_err)) => Some(real_err),
                    SpecTxOutcome::Failed(None) => return None,
                };
                let mut mentions = t.mentions.clone();
                if delta.txs.len() == 1 {
                    for &k in &batch_acct_mentions {
                        if !mentions.contains(&k) {
                            mentions.push(k);
                        }
                    }
                }
                Some(LiveTxEvent {
                    signature: t.signature,
                    slot: delta.slot,
                    err,
                    mentions,
                    logs: t.logs.clone(),
                    is_vote: false,
                })
            })
            .collect();

        // 2. The gRPC streams for `processed` get the accounts. What became of a transaction they hear when it is sure.
        if need_grpc && !live_accounts.is_empty() {
            let accounts = live_accounts.clone();
            let version = self.versions(&accounts);
            let _ = self.grpc_tx.send(Arc::new(GrpcStreamEvent::SpecDelta { accounts, version }));
        }

        // 3. WebSocket `Commitment::Processed` ONLY push for accountSubscribe, programSubscribe,
        //    logsSubscribe, and one-shot signatureSubscribe.
        if !need_ws {
            return;
        }

        self.push_accounts(&live_accounts, PushedFrom::EarlyBlock);

        let mut deliveries: Vec<(Outbox, String)> = Vec::new();
        let mut matched_sig_indices: Vec<usize> = Vec::new();

        {
            let inner = self.inner.read().unwrap_or_else(|e| e.into_inner());
            if inner.clients.is_empty() || inner.total_subscriptions == 0 {
                return;
            }

            if !live_txs.is_empty() {
                if !inner.signature_subs.is_empty() {
                    for (idx, tx) in live_txs.iter().enumerate() {
                        if inner
                            .signature_subs
                            .get(&tx.signature)
                            .is_some_and(|subs| subs.iter().any(|s| s.commitment == Commitment::Processed))
                        {
                            matched_sig_indices.push(idx);
                        }
                    }
                }

                if !inner.logs_all_subs.is_empty() || !inner.logs_mention_subs.is_empty() {
                    let mut matched: Vec<(u64, u64)> = Vec::new();
                    let mut seen_subs: HashSet<u64> = HashSet::new();
                    for tx in &live_txs {
                        let real_logs = sanitize_execution_logs(&tx.logs);
                        if real_logs.is_empty() {
                            continue;
                        }
                        matched.clear();
                        seen_subs.clear();

                        for sub in &inner.logs_all_subs {
                            if sub.commitment == Commitment::Processed
                                && (!tx.is_vote || sub.include_votes)
                                && seen_subs.insert(sub.sub_id)
                            {
                                matched.push((sub.sub_id, sub.client_id));
                            }
                        }

                        if !inner.logs_mention_subs.is_empty() {
                            for mention in &tx.mentions {
                                if let Some(subs) = inner.logs_mention_subs.get(mention) {
                                    for sub in subs {
                                        if sub.commitment == Commitment::Processed
                                            && seen_subs.insert(sub.sub_id)
                                        {
                                            matched.push((sub.sub_id, sub.client_id));
                                        }
                                    }
                                }
                            }
                        }

                        if matched.is_empty() {
                            continue;
                        }

                        let result_str = json!({
                            "context": { "slot": delta.slot },
                            "value": {
                                "signature": encode_signature(&tx.signature),
                                "err": err_to_json(tx.err.as_deref()),
                                "logs": real_logs,
                            }
                        })
                        .to_string();

                        for &(sub_id, client_id) in &matched {
                            if let Some(client) = inner.clients.get(&client_id) {
                                deliveries.push((
                                    client.sender.clone(),
                                    build_notification("logsNotification", &result_str, sub_id),
                                ));
                            }
                        }
                    }
                }
            }
        }

        if !live_txs.is_empty() {
            let mut inner = self.inner.write().unwrap_or_else(|e| e.into_inner());
            for tx in &live_txs {
                if inner.early_sigs_set.insert(tx.signature) {
                    inner.early_sigs_ring.push_back(tx.signature);
                    while inner.early_sigs_ring.len() > EARLY_SIGS_DEDUP_CAP {
                        if let Some(evicted) = inner.early_sigs_ring.pop_front() {
                            inner.early_sigs_set.remove(&evicted);
                        }
                    }
                }
            }

            if !matched_sig_indices.is_empty() {
                let mut removed_processed = 0u64;
                for tx_idx in matched_sig_indices {
                    let tx = &live_txs[tx_idx];
                    let Some(bucket) = inner.signature_subs.get_mut(&tx.signature) else {
                        continue;
                    };
                    let mut fired: Vec<SignatureSub> = Vec::new();
                    bucket.retain(|s| {
                        if s.commitment == Commitment::Processed {
                            fired.push(*s);
                            false
                        } else {
                            true
                        }
                    });
                    if bucket.is_empty() {
                        inner.signature_subs.remove(&tx.signature);
                    }
                    if fired.is_empty() {
                        continue;
                    }
                    let result_str = json!({
                        "context": { "slot": delta.slot },
                        "value": {
                            "err": err_to_json(tx.err.as_deref()),
                        }
                    })
                    .to_string();

                    for sub in fired {
                        let removed_sender =
                            inner.clients.get_mut(&sub.client_id).and_then(|client| {
                                client.subs.remove(&sub.sub_id).map(|_| client.sender.clone())
                            });
                        if let Some(sender) = removed_sender {
                            inner.total_subscriptions =
                                inner.total_subscriptions.saturating_sub(1);
                            removed_processed += 1;
                            deliveries.push((
                                sender,
                                build_notification(
                                    "signatureNotification",
                                    &result_str,
                                    sub.sub_id,
                                ),
                            ));
                        }
                    }
                }
                if removed_processed > 0 {
                    self.processed_subs
                        .fetch_sub(removed_processed, Ordering::Relaxed);
                }
            }
        }

        let mut sent = 0u64;
        for (sender, msg) in deliveries {
            if sender.try_send(msg).is_ok() {
                sent += 1;
            }
        }
        if sent > 0 {
            self.notifications_sent.fetch_add(sent, Ordering::Relaxed);
        }
    }

    /// Fans out a `BSPEC` v1 `SpecRollback` frame to `bloodSpecSubscribe` and Yellowstone
    /// `PROCESSED` subscribers without touching RocksDB.
    pub fn publish_spec_rollback(&self, rb: &SpecRollbackFrame) {
        {
            let mut sp = self.spec_stats.write();
            sp.rollbacks_received = sp.rollbacks_received.saturating_add(1);
            sp.last_rollback = Some(SpecRollbackRecord {
                slot: rb.slot,
                parent_slot: rb.parent_slot,
                set_idx: rb.set_idx,
                reason: rb.reason,
                source: "bspec_rollback",
            });
        }
        // What went out of that block does not count any more. The next values correct it.
        for ahead in self.told.lock().ahead.values_mut() {
            ahead.early = ahead.early.min(rb.parent_slot);
        }
        if self.grpc_tx.receiver_count() > 0 {
            let _ = self.grpc_tx.send(Arc::new(GrpcStreamEvent::SpecRollback {
                slot: rb.slot,
                parent_slot: rb.parent_slot,
                reason: rb.reason,
            }));
        }
        if self.spec_tx.receiver_count() > 0 {
            let _ = self.spec_tx.send(Arc::new(SpecEvent::Rollback {
                slot: rb.slot,
                parent_slot: rb.parent_slot,
                set_idx: rb.set_idx,
                flags: rb.flags,
                fec_done_ns: rb.fec_done_ns,
                svm_done_ns: rb.svm_done_ns,
                reason: rb.reason,
                source: "bspec_rollback",
            }));
        }
    }

    /// Returns `true` when at least one WebSocket or Yellowstone gRPC subscriber is active.
    #[inline]
    pub fn has_live_consumers(&self) -> bool {
        self.grpc_tx.receiver_count() > 0 || self.stats().subscriptions > 0
    }

    /// Subscribes to the `bloodStateSubscribe` live JSON frame broadcast stream.
    #[inline]
    pub fn subscribe_blood_state(&self) -> broadcast::Receiver<Arc<String>> {
        self.blood_state_tx.subscribe()
    }

    /// Atomically stores `frame_json` as the latest snapshot and broadcasts it to all
    /// `bloodStateSubscribe` receivers without blocking.
    #[inline]
    pub fn publish_blood_state(&self, frame_json: Arc<String>) {
        self.latest_blood_state.store(Some(Arc::clone(&frame_json)));
        let _ = self.blood_state_tx.send(frame_json);
    }

    /// Lock-free read of the latest published `bloodStateSubscribe` snapshot frame.
    #[inline]
    pub fn latest_blood_state(&self) -> Option<Arc<String>> {
        self.latest_blood_state.load_full()
    }

    /// Lock-free check indicating whether at least one `Commitment::Processed` WebSocket or gRPC
    /// subscription is active.
    #[inline]
    pub fn has_processed_subs(&self) -> bool {
        self.processed_subs.load(Ordering::Relaxed) > 0 || self.grpc_tx.receiver_count() > 0
    }

    /// Whether anybody wants to hear of transactions before they are run.
    pub fn wants_early_batches(&self) -> bool {
        self.spec_tx.receiver_count() > 0
    }

    /// Where the decimals of mints and the rent epochs are found.
    pub fn attach_db(&self, db: Arc<StateDb>) {
        let _ = self.db.set(db);
    }

    /// Registers the socket of a client that comes from this address, or from one that nobody counts. Gives its number,
    /// the way to it, and what its socket has to send.
    pub fn register_socket(&self, from: Option<IpAddr>) -> Result<(u64, Outbox, Inbox), NoSocket> {
        let from = from.map(line_of);
        let mut inner = self.inner.write().unwrap_or_else(|e| e.into_inner());
        if inner.clients.len() >= MAX_WS_CLIENTS {
            return Err(NoSocket::AllTaken);
        }
        if from.is_some() && inner.clients.values().filter(|other| other.from == from).count() >= MAX_WS_CLIENTS_OF_ONE {
            return Err(NoSocket::TooManyOfOne);
        }
        let client_id = self.next_client_id.fetch_add(1, Ordering::Relaxed);
        let (outbox, inbox) = Outbox::new(&self.waiting_bytes);
        let sender = outbox.clone();
        inner.clients.insert(client_id, ClientEntry { from, sender, subs: HashMap::new() });
        Ok((client_id, outbox, inbox))
    }

    #[cfg(test)]
    pub fn register_client(&self) -> Option<(u64, Inbox)> {
        let (client_id, _, inbox) = self.register_socket(None).ok()?;
        Some((client_id, inbox))
    }

    /// Removes a client and cleanly tears down every subscription owned by `client_id`
    /// across all index maps.
    pub fn unregister_client(&self, client_id: u64) {
        let mut inner = self.inner.write().unwrap_or_else(|e| e.into_inner());
        let Some(client) = inner.clients.remove(&client_id) else {
            return;
        };
        let mut removed_processed = 0u64;
        for (sub_id, (kind, commitment)) in client.subs {
            remove_sub_from_index(&mut inner, sub_id, kind);
            inner.total_subscriptions = inner.total_subscriptions.saturating_sub(1);
            if commitment == Commitment::Processed {
                removed_processed += 1;
            }
        }
        if removed_processed > 0 {
            self.processed_subs
                .fetch_sub(removed_processed, Ordering::Relaxed);
        }
    }

    fn alloc_sub(
        &self,
        inner: &mut HubInner,
        client_id: u64,
        kind: SubKind,
        commitment: Commitment,
    ) -> Option<u64> {
        let client = inner.clients.get_mut(&client_id)?;
        if client.subs.len() >= MAX_SUBS_PER_CLIENT {
            return None;
        }
        let sub_id = self.next_sub_id.fetch_add(1, Ordering::Relaxed);
        client.subs.insert(sub_id, (kind, commitment));
        inner.total_subscriptions += 1;
        if commitment == Commitment::Processed {
            self.processed_subs.fetch_add(1, Ordering::Relaxed);
        }
        Some(sub_id)
    }

    /// Registers a `slotSubscribe` subscription for `client_id` (`Commitment::Confirmed`).
    #[allow(dead_code)]
    pub fn subscribe_slot(&self, client_id: u64) -> Option<u64> {
        self.subscribe_slot_with_commitment(client_id, Commitment::Confirmed)
    }

    /// Registers a `slotSubscribe` subscription for `client_id` with explicit [`Commitment`].
    pub fn subscribe_slot_with_commitment(
        &self,
        client_id: u64,
        commitment: Commitment,
    ) -> Option<u64> {
        let mut inner = self.inner.write().unwrap_or_else(|e| e.into_inner());
        let sub_id = self.alloc_sub(&mut inner, client_id, SubKind::Slot, commitment)?;
        inner.slot_subs.push(SlotSub {
            sub_id,
            client_id,
            commitment,
        });
        Some(sub_id)
    }

    /// Registers a `rootSubscribe` subscription for `client_id` (`Commitment::Finalized`).
    pub fn subscribe_root(&self, client_id: u64) -> Option<u64> {
        let mut inner = self.inner.write().unwrap_or_else(|e| e.into_inner());
        let sub_id = self.alloc_sub(&mut inner, client_id, SubKind::Root, Commitment::Finalized)?;
        inner.root_subs.push(RootSub { sub_id, client_id });
        Some(sub_id)
    }

    /// Registers a `voteSubscribe` subscription for `client_id` (`Commitment::Confirmed`).
    pub fn subscribe_vote(&self, client_id: u64) -> Option<u64> {
        let mut inner = self.inner.write().unwrap_or_else(|e| e.into_inner());
        let sub_id = self.alloc_sub(&mut inner, client_id, SubKind::Vote, Commitment::Confirmed)?;
        inner.vote_subs.push(VoteSub { sub_id, client_id });
        Some(sub_id)
    }

    /// Returns `true` when at least one `voteSubscribe` subscription is active.
    pub fn has_vote_subs(&self) -> bool {
        let inner = self.inner.read().unwrap_or_else(|e| e.into_inner());
        !inner.vote_subs.is_empty()
    }

    /// Publishes a finalized/rooted slot advance to all `rootSubscribe` clients.
    ///
    /// Strictly monotonic: ignores zero, duplicate, or regressive root slots.
    pub fn publish_root(&self, root_slot: u64) {
        if root_slot == 0 {
            return;
        }
        let mut deliveries: Vec<(Outbox, String)> = Vec::new();
        {
            let mut inner = self.inner.write().unwrap_or_else(|e| e.into_inner());
            if root_slot <= inner.last_root_slot {
                return;
            }
            inner.last_root_slot = root_slot;
            if inner.clients.is_empty() || inner.root_subs.is_empty() {
                return;
            }
            let result_str = root_slot.to_string();
            for sub in &inner.root_subs {
                if let Some(client) = inner.clients.get(&sub.client_id) {
                    deliveries.push((
                        client.sender.clone(),
                        build_notification("rootNotification", &result_str, sub.sub_id),
                    ));
                }
            }
        }
        let mut sent = 0u64;
        for (sender, msg) in deliveries {
            if sender.try_send(msg).is_ok() {
                sent += 1;
            }
        }
        if sent > 0 {
            self.notifications_sent.fetch_add(sent, Ordering::Relaxed);
        }
    }

    /// Publishes real parsed Solana mainnet vote events to all active `voteSubscribe` clients.
    pub fn publish_votes(&self, votes: &[LiveVoteEvent]) {
        if votes.is_empty() {
            return;
        }
        let mut deliveries: Vec<(Outbox, String)> = Vec::new();
        {
            let inner = self.inner.read().unwrap_or_else(|e| e.into_inner());
            if inner.clients.is_empty() || inner.vote_subs.is_empty() {
                return;
            }
            for vote in votes {
                let result_str = json!({
                    "hash": encode_pubkey(&vote.hash),
                    "slots": vote.slots,
                    "timestamp": vote.timestamp,
                    "signature": encode_signature(&vote.signature),
                    "votePubkey": encode_pubkey(&vote.vote_pubkey),
                })
                .to_string();
                for sub in &inner.vote_subs {
                    if let Some(client) = inner.clients.get(&sub.client_id) {
                        deliveries.push((
                            client.sender.clone(),
                            build_notification("voteNotification", &result_str, sub.sub_id),
                        ));
                    }
                }
            }
        }
        let mut sent = 0u64;
        for (sender, msg) in deliveries {
            if sender.try_send(msg).is_ok() {
                sent += 1;
            }
        }
        if sent > 0 {
            self.notifications_sent.fetch_add(sent, Ordering::Relaxed);
        }
    }

    /// Parses real mainnet Vote1111 transactions from raw wire bytes and emits `voteNotification`
    /// events to active `voteSubscribe` clients (zero-alloc no-op when no vote subscribers exist).
    #[allow(dead_code)]
    pub fn publish_votes_from_raw_txs(&self, raw_txs: &[Vec<u8>]) {
        if raw_txs.is_empty() || !self.has_vote_subs() {
            return;
        }
        let mut parsed_votes = Vec::new();
        for raw in raw_txs {
            parsed_votes.extend(extract_votes_from_raw_tx(raw));
        }
        if !parsed_votes.is_empty() {
            self.publish_votes(&parsed_votes);
        }
    }

    /// Registers a `blockSubscribe` subscription for `client_id`, optionally filtered to
    /// blocks containing at least one transaction mentioning `mentions`.
    #[allow(dead_code)]
    pub fn subscribe_block(&self, client_id: u64, mentions: Option<[u8; 32]>) -> Option<u64> {
        self.subscribe_block_with_commitment(client_id, mentions, Commitment::Confirmed)
    }

    /// Registers a `blockSubscribe` subscription with explicit [`Commitment`].
    pub fn subscribe_block_with_commitment(
        &self,
        client_id: u64,
        mentions: Option<[u8; 32]>,
        commitment: Commitment,
    ) -> Option<u64> {
        let mut inner = self.inner.write().unwrap_or_else(|e| e.into_inner());
        match mentions {
            None => {
                let sub_id =
                    self.alloc_sub(&mut inner, client_id, SubKind::BlockAll, commitment)?;
                inner.block_all_subs.push(BlockSub {
                    sub_id,
                    client_id,
                    commitment,
                });
                Some(sub_id)
            }
            Some(addr) => {
                let sub_id = self.alloc_sub(
                    &mut inner,
                    client_id,
                    SubKind::BlockMention(addr),
                    commitment,
                )?;
                inner
                    .block_mention_subs
                    .entry(addr)
                    .or_default()
                    .push(BlockSub {
                        sub_id,
                        client_id,
                        commitment,
                    });
                Some(sub_id)
            }
        }
    }

    /// Registers a one-shot `signatureSubscribe` subscription for `client_id` (`Commitment::Confirmed`).
    #[allow(dead_code)]
    pub fn subscribe_signature(&self, client_id: u64, sig: [u8; 64]) -> Option<u64> {
        self.subscribe_signature_with_commitment(client_id, sig, Commitment::Confirmed)
    }

    /// Registers a one-shot `signatureSubscribe` subscription with explicit [`Commitment`].
    pub fn subscribe_signature_with_commitment(
        &self,
        client_id: u64,
        sig: [u8; 64],
        commitment: Commitment,
    ) -> Option<u64> {
        let mut inner = self.inner.write().unwrap_or_else(|e| e.into_inner());
        let sub_id =
            self.alloc_sub(&mut inner, client_id, SubKind::Signature(sig), commitment)?;
        inner
            .signature_subs
            .entry(sig)
            .or_default()
            .push(SignatureSub {
                sub_id,
                client_id,
                commitment,
            });
        Some(sub_id)
    }

    /// Registers an `accountSubscribe` subscription for `client_id` (`Commitment::Confirmed`).
    #[allow(dead_code)]
    pub fn subscribe_account(
        &self,
        client_id: u64,
        pubkey: [u8; 32],
        encoding: AccountEncoding,
    ) -> Option<u64> {
        self.subscribe_account_with_commitment(client_id, pubkey, encoding, Commitment::Confirmed)
    }

    /// Registers an `accountSubscribe` subscription with explicit [`Commitment`].
    pub fn subscribe_account_with_commitment(
        &self,
        client_id: u64,
        pubkey: [u8; 32],
        form: impl Into<AccountForm>,
        commitment: Commitment,
    ) -> Option<u64> {
        let mut inner = self.inner.write().unwrap_or_else(|e| e.into_inner());
        let sub_id =
            self.alloc_sub(&mut inner, client_id, SubKind::Account(pubkey), commitment)?;
        inner
            .account_subs
            .entry(pubkey)
            .or_default()
            .push(AccountSub {
                sub_id,
                client_id,
                form: form.into(),
                commitment,
            });
        Some(sub_id)
    }

    /// Registers a `logsSubscribe` subscription for `client_id` (`Commitment::Confirmed`).
    #[allow(dead_code)]
    pub fn subscribe_logs(&self, client_id: u64, filter: LogsFilter) -> Option<u64> {
        self.subscribe_logs_with_commitment(client_id, filter, Commitment::Confirmed)
    }

    /// Registers a `logsSubscribe` subscription with explicit [`Commitment`].
    pub fn subscribe_logs_with_commitment(
        &self,
        client_id: u64,
        filter: LogsFilter,
        commitment: Commitment,
    ) -> Option<u64> {
        let mut inner = self.inner.write().unwrap_or_else(|e| e.into_inner());
        match filter {
            LogsFilter::All => {
                let sub_id =
                    self.alloc_sub(&mut inner, client_id, SubKind::LogsAll, commitment)?;
                inner.logs_all_subs.push(LogsAllSub {
                    sub_id,
                    client_id,
                    include_votes: false,
                    commitment,
                });
                Some(sub_id)
            }
            LogsFilter::AllWithVotes => {
                let sub_id =
                    self.alloc_sub(&mut inner, client_id, SubKind::LogsAll, commitment)?;
                inner.logs_all_subs.push(LogsAllSub {
                    sub_id,
                    client_id,
                    include_votes: true,
                    commitment,
                });
                Some(sub_id)
            }
            LogsFilter::Mentions(pubkey) => {
                let sub_id = self.alloc_sub(
                    &mut inner,
                    client_id,
                    SubKind::LogsMention(pubkey),
                    commitment,
                )?;
                inner
                    .logs_mention_subs
                    .entry(pubkey)
                    .or_default()
                    .push(LogsMentionSub {
                        sub_id,
                        client_id,
                        commitment,
                    });
                Some(sub_id)
            }
        }
    }

    /// Registers a `programSubscribe` subscription for `client_id` (`Commitment::Confirmed`).
    #[allow(dead_code)]
    pub fn subscribe_program(
        &self,
        client_id: u64,
        program_id: [u8; 32],
        filter: ProgramSubFilter,
    ) -> Option<u64> {
        self.subscribe_program_with_commitment(
            client_id,
            program_id,
            filter,
            Commitment::Confirmed,
        )
    }

    /// Registers a `programSubscribe` subscription with explicit [`Commitment`].
    pub fn subscribe_program_with_commitment(
        &self,
        client_id: u64,
        program_id: [u8; 32],
        filter: ProgramSubFilter,
        commitment: Commitment,
    ) -> Option<u64> {
        let mut inner = self.inner.write().unwrap_or_else(|e| e.into_inner());
        let sub_id = self.alloc_sub(
            &mut inner,
            client_id,
            SubKind::Program(program_id),
            commitment,
        )?;
        inner
            .program_subs
            .entry(program_id)
            .or_default()
            .push(ProgramSub {
                sub_id,
                client_id,
                filter,
                commitment,
            });
        Some(sub_id)
    }

    /// Cancels `sub_id` if and only if it belongs to `client_id`.
    pub fn unsubscribe(&self, client_id: u64, sub_id: u64) -> bool {
        let mut inner = self.inner.write().unwrap_or_else(|e| e.into_inner());
        let Some(client) = inner.clients.get_mut(&client_id) else {
            return false;
        };
        let Some((kind, commitment)) = client.subs.remove(&sub_id) else {
            return false;
        };
        remove_sub_from_index(&mut inner, sub_id, kind);
        inner.total_subscriptions = inner.total_subscriptions.saturating_sub(1);
        if commitment == Commitment::Processed {
            self.processed_subs.fetch_sub(1, Ordering::Relaxed);
        }
        true
    }

    /// Everything that somebody wants to hear about, over WebSocket or gRPC.
    pub fn watched(&self) -> Watched {
        let mut watched = {
            let streams = self.stream_watches.read();
            Watched {
                accounts: streams.accounts.keys().copied().collect(),
                programs: streams.programs.keys().copied().collect(),
                transactions: streams.transactions > 0,
                results: streams.results > 0,
                at_once: streams.at_once > 0,
            }
        };
        let inner = self.inner.read().unwrap_or_else(|e| e.into_inner());
        watched.accounts.extend(inner.account_subs.keys());
        watched.programs.extend(inner.program_subs.keys());
        watched
    }

    /// Whether somebody watches an account by its address.
    pub fn watches_account(&self, account: &[u8; 32]) -> bool {
        self.stream_watches.read().accounts.contains_key(account)
            || self.inner.read().unwrap_or_else(|e| e.into_inner()).account_subs.contains_key(account)
    }

    /// Whether somebody watches the accounts of this program.
    pub fn watches_program(&self, program: &[u8; 32]) -> bool {
        self.stream_watches.read().programs.contains_key(program)
            || self.inner.read().unwrap_or_else(|e| e.into_inner()).program_subs.contains_key(program)
    }

    /// Whether somebody watches the accounts of any program.
    pub fn watches_programs(&self) -> bool {
        !self.stream_watches.read().programs.is_empty()
            || !self.inner.read().unwrap_or_else(|e| e.into_inner()).program_subs.is_empty()
    }

    /// What a gRPC stream has asked for. It counts as long as the returned value lives.
    pub fn watch_for_stream(self: &Arc<Self>, watched: Watched) -> StreamWatch {
        self.stream_watches.write().add(&watched);
        StreamWatch { hub: Arc::clone(self), watched }
    }

    /// Takes a version for each of the updates, and says the first one.
    fn versions(&self, accounts: &[LiveAccountChange]) -> u64 {
        self.next_version.fetch_add(accounts.len() as u64, Ordering::Relaxed)
    }

    pub fn has_streams(&self) -> bool {
        self.grpc_tx.receiver_count() > 0
    }

    /// Whether a gRPC stream wants the transactions of new blocks.
    pub fn wants_transactions(&self) -> bool {
        self.stream_watches.read().transactions > 0
    }

    /// Whether a gRPC stream wants to know what became of transactions.
    pub fn wants_results(&self) -> bool {
        self.stream_watches.read().results > 0
    }

    /// Whether somebody has subscribed to logs.
    pub fn wants_logs(&self) -> bool {
        let inner = self.inner.read().unwrap_or_else(|e| e.into_inner());
        !inner.logs_all_subs.is_empty() || !inner.logs_mention_subs.is_empty()
    }

    /// Whether somebody wants to know what the engine says of a block as soon as it has run it.
    pub fn wants_at_once(&self) -> bool {
        if self.stream_watches.read().at_once > 0 {
            return true;
        }
        if self.processed_subs.load(Ordering::Relaxed) == 0 {
            return false;
        }
        let inner = self.inner.read().unwrap_or_else(|e| e.into_inner());
        let of_all = inner.logs_all_subs.iter().map(|sub| sub.commitment);
        let of_some = inner.logs_mention_subs.values().flatten().map(|sub| sub.commitment);
        let of_one = inner.signature_subs.values().flatten().map(|sub| sub.commitment);
        of_all.chain(of_some).chain(of_one).any(|commitment| commitment == Commitment::Processed)
    }

    /// Tells the subscribers of logs what became of the transactions of a block. If it is not certain what one has logged,
    /// it comes without its logs and says so: many only want to hear that there is one.
    pub fn publish_logs(&self, block: &StreamBlock) {
        let mut deliveries: Vec<(Outbox, String)> = Vec::new();
        {
            let inner = self.inner.read().unwrap_or_else(|e| e.into_inner());
            for tx in block.txs.iter().flatten() {
                let Some(outcome) = &tx.outcome else { continue };
                let wanted = inner.wanted_logs(tx, block.at_once);
                if wanted.is_empty() {
                    continue;
                }
                let mut value = json!({
                    "signature": encode_signature(&tx.signature),
                    "err": err_to_json(outcome.err_json.as_deref()),
                    "logs": outcome.meta.log_messages,
                });
                if outcome.meta.log_messages_none {
                    value["blood"] = json!({ "logsUnknown": true });
                }
                let result = json!({ "context": { "slot": block.slot }, "value": value }).to_string();
                let message = |sub| build_notification("logsNotification", &result, sub);
                deliveries.extend(wanted.into_iter().map(|(to, sub)| (to.clone(), message(sub))));
            }
        }
        let sent = deliveries.into_iter().filter_map(|(to, message)| to.send_part(message, &block.taken).ok());
        self.notifications_sent.fetch_add(sent.count() as u64, Ordering::Relaxed);
    }

    /// Tells the gRPC streams of a new block.
    pub fn publish_stream_block(&self, block: StreamBlock) {
        let _ = self.grpc_tx.send(Arc::new(GrpcStreamEvent::ConfirmedBlock { block }));
    }

    /// Tells the gRPC streams what became of the transactions of a block.
    pub fn publish_results(&self, block: StreamBlock) {
        let _ = self.grpc_tx.send(Arc::new(GrpcStreamEvent::Results { block }));
    }

    /// Tells the subscribers of `rootSubscribe` which blocks are final now that `slot` is, one after the other.
    pub fn publish_final(&self, slot: u64) {
        let blocks: Vec<u64> = {
            let mut recent = self.recent_blocks.lock();
            let ready = recent.iter().take_while(|&&block| block <= slot).count();
            recent.drain(..ready).collect()
        };
        for block in blocks {
            self.publish_root(block);
        }
        self.publish_root(slot);
    }

    /// Delivers a BTAP v2 `EARLY_SLOT` notification exclusively to `Commitment::Processed`
    /// `slotSubscribe` and Yellowstone gRPC subscribers without touching RocksDB.
    pub fn publish_early_slot(&self, slot: u64, parent: u64) {
        if self.grpc_tx.receiver_count() > 0 {
            let _ = self
                .grpc_tx
                .send(Arc::new(GrpcStreamEvent::EarlySlot { slot, parent }));
        }
        if self.processed_subs.load(Ordering::Relaxed) == 0 {
            return;
        }
        let mut deliveries: Vec<(Outbox, String)> = Vec::new();
        {
            let mut inner = self.inner.write().unwrap_or_else(|e| e.into_inner());
            if inner.clients.is_empty() || inner.slot_subs.is_empty() {
                return;
            }
            if inner.early_slots_set.insert(slot) {
                inner.early_slots_ring.push_back(slot);
                while inner.early_slots_ring.len() > EARLY_SLOTS_DEDUP_CAP {
                    if let Some(evicted) = inner.early_slots_ring.pop_front() {
                        inner.early_slots_set.remove(&evicted);
                    }
                }
            }

            let result_str = json!({
                "parent": parent,
                "root": slot.saturating_sub(32).max(inner.last_root_slot.min(slot)),
                "slot": slot,
            })
            .to_string();

            for sub in &inner.slot_subs {
                if sub.commitment != Commitment::Processed {
                    continue;
                }
                if let Some(client) = inner.clients.get(&sub.client_id) {
                    deliveries.push((
                        client.sender.clone(),
                        build_notification("slotNotification", &result_str, sub.sub_id),
                    ));
                }
            }
        }

        let mut sent = 0u64;
        for (sender, msg) in deliveries {
            if sender.try_send(msg).is_ok() {
                sent += 1;
            }
        }
        if sent > 0 {
            self.notifications_sent.fetch_add(sent, Ordering::Relaxed);
        }
    }

    /// Tells the subscribers of `bloodSpecSubscribe` which transactions have come in with a part of a block.
    ///
    /// Nobody has run them yet, so nobody else hears of them: neither that they went through nor any logs. That
    /// comes from `publish_spec_delta`.
    pub fn publish_early_batch(&self, slot: u64, txs: &[EarlyTxEvent]) {
        if !self.wants_early_batches() {
            return;
        }
        let since_1970 = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default();
        let is_vote = |programs: &[[u8; 32]]| {
            !programs.is_empty() && programs.iter().all(|program| *program == VOTE_PROGRAM_ID)
        };
        let txs = txs.iter().map(|tx| SeenTx {
            signature: tx.signature.clone(),
            is_vote: is_vote(&tx.program_ids),
            accounts: tx.account_keys.clone(),
        });
        let _ = self.spec_tx.send(Arc::new(SpecEvent::Seen {
            slot,
            received_ns: since_1970.as_nanos() as u64,
            txs: txs.collect(),
        }));
    }

    /// Pushes values that the engine has after a block, with a checked bank hash. They run ahead of the
    /// layers.
    pub fn publish_accounts(&self, accounts: &[LiveAccountChange]) {
        self.push_accounts(accounts, PushedFrom::Engine);
    }

    /// Pushes values that the engine has after a block and is sure of, though nobody has checked its bank hash.
    pub fn publish_sure_accounts(&self, accounts: &[LiveAccountChange]) {
        self.push_accounts(accounts, PushedFrom::SureEngine);
    }

    /// Pushes what a new layer has changed: `news`, see [`crate::db::LayerReport`]. The accounts are read
    /// anew, so everything that goes out is exact at its slot. One thread calls this for one layer after the
    /// other. It takes its time, because a layer can have more for a client than fits in its queue.
    pub fn publish_layer(&self, db: &StateDb, news: &[[u8; 32]]) -> anyhow::Result<()> {
        let watched = self.watched();
        if watched.accounts.is_empty() && watched.programs.is_empty() {
            self.told.lock().ahead.clear();
            return Ok(());
        }
        // Of what went out ahead of the layers, the exact value goes out as well.
        let mut keys: Vec<[u8; 32]> = self.told.lock().ahead.keys().copied().collect();
        keys.extend(
            news.iter()
                .filter(|key| !watched.programs.is_empty() || watched.accounts.contains(*key)),
        );
        keys.sort_unstable();
        keys.dedup();
        for part in keys.chunks(LAYER_PUSH_BATCH) {
            let read = db.read_exact(part)?;
            let slot = read.exact_slot;
            let accounts: Vec<LiveAccountChange> = part
                .iter()
                .zip(read.accounts)
                // One in doubt follows as soon as a layer lists it again.
                .filter(|(_, account)| account.exact && account.slot >= slot)
                .map(|(key, account)| LiveAccountChange::at(*key, slot, account.row.as_deref()))
                .filter(|change| {
                    watched.accounts.contains(&change.pubkey)
                        || watched.programs.contains(&change.owner)
                })
                .collect();
            if !accounts.is_empty() {
                self.push_accounts(&accounts, PushedFrom::Layer);
                std::thread::sleep(LAYER_PUSH_PAUSE);
            }
        }
        let mut told = self.told.lock();
        let layer = told.layer;
        told.ahead.retain(|_, ahead| ahead.checked.max(ahead.sure).max(ahead.early) > layer);
        Ok(())
    }

    /// Pushes those of `accounts` that somebody watches, unless a newer value went out already.
    fn push_accounts(&self, accounts: &[LiveAccountChange], from: PushedFrom) {
        let Some(newest) = accounts.iter().map(|account| account.slot).max() else {
            return;
        };
        // Held until everything is sent, so that the values of two threads cannot change places.
        let mut told = self.told.lock();
        match from {
            PushedFrom::EarlyBlock | PushedFrom::SureEngine => {}
            PushedFrom::Engine => told.engine = told.engine.max(newest),
            PushedFrom::Layer => told.layer = told.layer.max(newest),
        }
        // Their streams get early values by themselves.
        let has_streams = from != PushedFrom::EarlyBlock && self.grpc_tx.receiver_count() > 0;
        let mut deliveries: Vec<(Outbox, String)> = Vec::new();
        let mut for_streams: Vec<LiveAccountChange> = Vec::new();
        {
            let inner = self.inner.read().unwrap_or_else(|e| e.into_inner());
            for account in accounts {
                let is_watched = inner.account_subs.contains_key(&account.pubkey)
                    || inner.program_subs.contains_key(&account.owner);
                if !is_watched && !has_streams {
                    continue;
                }
                let reach = told.reach(&account.pubkey, account.slot, from);
                // A stream that wants `finalized` keeps it until then.
                if reach.confirmed && has_streams {
                    for_streams.push(account.clone());
                }
                let db = self.db.get().map(AsRef::as_ref);
                collect_account_deliveries(&inner, account, reach, db, &mut deliveries);
            }
        }
        if !for_streams.is_empty() {
            let accounts = for_streams;
            let version = self.versions(&accounts);
            let _ = self.grpc_tx.send(Arc::new(GrpcStreamEvent::AccountUpdates { accounts, version }));
        }
        let mut sent = 0u64;
        for (sender, msg) in deliveries {
            if sender.try_send(msg).is_ok() {
                sent += 1;
            }
        }
        if sent > 0 {
            self.notifications_sent.fetch_add(sent, Ordering::Relaxed);
        }
    }

    /// Fans out Solana JSON-RPC 2.0 notifications for a newly indexed block to all matching
    /// subscribers without blocking or awaiting while holding any lock. What it has written goes out on its
    /// own, see `publish_accounts`.
    pub fn publish_block(&self, block: &LiveBlockEvent, txs: &[LiveTxEvent]) {
        {
            let mut recent = self.recent_blocks.lock();
            while recent.back().is_some_and(|&newest| newest >= block.slot) || recent.len() >= 32 {
                if recent.back().is_some_and(|&newest| newest >= block.slot) { recent.pop_back() } else { recent.pop_front() };
            }
            recent.push_back(block.slot);
        }
        // A block that nobody has proven to be final is taken for final by then.
        let rooted_slot = block.slot.saturating_sub(32);
        let mut deliveries: Vec<(Outbox, String)> = Vec::new();
        let mut matched_sig_tx_indices: Vec<usize> = Vec::new();
        let mut need_root_advance = false;

        {
            let inner = self.inner.read().unwrap_or_else(|e| e.into_inner());
            if rooted_slot > 0 && rooted_slot > inner.last_root_slot {
                need_root_advance = true;
            }
            if inner.clients.is_empty() || inner.total_subscriptions == 0 {
                if need_root_advance {
                    drop(inner);
                    self.publish_root(rooted_slot);
                }
                return;
            }

            // 1. slotNotification (skip Processed subs if this slot was already emitted via publish_early_slot)
            if !inner.slot_subs.is_empty() {
                let slot_sent_early = inner.early_slots_set.contains(&block.slot);
                let result_str = json!({
                    "parent": block.parent_slot,
                    "root": rooted_slot.max(inner.last_root_slot.min(block.slot)),
                    "slot": block.slot,
                })
                .to_string();

                for sub in &inner.slot_subs {
                    if slot_sent_early && sub.commitment == Commitment::Processed {
                        continue;
                    }
                    if let Some(client) = inner.clients.get(&sub.client_id) {
                        deliveries.push((
                            client.sender.clone(),
                            build_notification("slotNotification", &result_str, sub.sub_id),
                        ));
                    }
                }
            }

            // 2. blockNotification (unfiltered + mentions-filtered)
            if !inner.block_all_subs.is_empty() {
                let txs_json: Vec<Value> = if !txs.is_empty() {
                    txs.iter().map(format_block_tx).collect()
                } else {
                    block
                        .signatures
                        .iter()
                        .map(|sig| {
                            json!({
                                "transaction": { "signatures": [sig] },
                                "meta": Value::Null
                            })
                        })
                        .collect()
                };
                let result_str = format_block_result(block, txs_json);
                for sub in &inner.block_all_subs {
                    if let Some(client) = inner.clients.get(&sub.client_id) {
                        deliveries.push((
                            client.sender.clone(),
                            build_notification("blockNotification", &result_str, sub.sub_id),
                        ));
                    }
                }
            }

            if !inner.block_mention_subs.is_empty() && !txs.is_empty() {
                let mut matched_by_addr: HashMap<[u8; 32], Vec<usize>> = HashMap::new();
                for (tx_idx, tx) in txs.iter().enumerate() {
                    for mention in &tx.mentions {
                        if inner.block_mention_subs.contains_key(mention) {
                            let list = matched_by_addr.entry(*mention).or_default();
                            if list.last() != Some(&tx_idx) {
                                list.push(tx_idx);
                            }
                        }
                    }
                }

                for (addr, tx_indices) in matched_by_addr {
                    if let Some(subs) = inner.block_mention_subs.get(&addr) {
                        let txs_json: Vec<Value> = tx_indices
                            .iter()
                            .map(|&idx| format_block_tx(&txs[idx]))
                            .collect();
                        let result_str = format_block_result(block, txs_json);
                        for sub in subs {
                            if let Some(client) = inner.clients.get(&sub.client_id) {
                                deliveries.push((
                                    client.sender.clone(),
                                    build_notification("blockNotification", &result_str, sub.sub_id),
                                ));
                            }
                        }
                    }
                }
            }

            // 3. Detect signatureSubscribe hits (removed atomically under brief write lock below;
            //    NEVER fire for unexecuted synthetic-only txs!)
            if !inner.signature_subs.is_empty() {
                for (tx_idx, tx) in txs.iter().enumerate() {
                    if is_unexecuted_or_synthetic_tx(tx) {
                        continue;
                    }
                    if inner.signature_subs.contains_key(&tx.signature) {
                        matched_sig_tx_indices.push(tx_idx);
                    }
                }
            }

            // 4. logsNotification (O(1) mentions lookup with per-tx sub_id deduplication + all/allWithVotes)
            if !inner.logs_all_subs.is_empty() || !inner.logs_mention_subs.is_empty() {
                let mut matched: Vec<(u64, u64)> = Vec::new();
                let mut seen_subs: HashSet<u64> = HashSet::new();

                for tx in txs {
                    if tx.err.as_deref() == Some("SpecExecutionFailed") {
                        continue;
                    }
                    let real_logs = sanitize_execution_logs(&tx.logs);
                    if real_logs.is_empty() {
                        continue;
                    }
                    matched.clear();
                    seen_subs.clear();
                    let tx_sent_early = inner.early_sigs_set.contains(&tx.signature);

                    for sub in &inner.logs_all_subs {
                        if tx_sent_early && sub.commitment == Commitment::Processed {
                            continue;
                        }
                        if (!tx.is_vote || sub.include_votes) && seen_subs.insert(sub.sub_id) {
                            matched.push((sub.sub_id, sub.client_id));
                        }
                    }

                    if !inner.logs_mention_subs.is_empty() {
                        for mention in &tx.mentions {
                            if let Some(subs) = inner.logs_mention_subs.get(mention) {
                                for sub in subs {
                                    if tx_sent_early && sub.commitment == Commitment::Processed {
                                        continue;
                                    }
                                    if seen_subs.insert(sub.sub_id) {
                                        matched.push((sub.sub_id, sub.client_id));
                                    }
                                }
                            }
                        }
                    }

                    if matched.is_empty() {
                        continue;
                    }

                    let result_str = json!({
                        "context": { "slot": tx.slot },
                        "value": {
                            "signature": encode_signature(&tx.signature),
                            "err": err_to_json(tx.err.as_deref()),
                            "logs": real_logs,
                        }
                    })
                    .to_string();

                    for &(sub_id, client_id) in &matched {
                        if let Some(client) = inner.clients.get(&client_id) {
                            deliveries.push((
                                client.sender.clone(),
                                build_notification("logsNotification", &result_str, sub_id),
                            ));
                        }
                    }
                }
            }
        }

        // 3b. One-shot signatureNotification removal + monotonic rootNotification advance under brief write lock.
        if !matched_sig_tx_indices.is_empty() || need_root_advance {
            let mut inner = self.inner.write().unwrap_or_else(|e| e.into_inner());
            if need_root_advance && rooted_slot > inner.last_root_slot {
                inner.last_root_slot = rooted_slot;
                if !inner.root_subs.is_empty() {
                    let result_str = rooted_slot.to_string();
                    for sub in &inner.root_subs {
                        if let Some(client) = inner.clients.get(&sub.client_id) {
                            deliveries.push((
                                client.sender.clone(),
                                build_notification("rootNotification", &result_str, sub.sub_id),
                            ));
                        }
                    }
                }
            }
            let mut removed_processed = 0u64;
            for tx_idx in matched_sig_tx_indices {
                let tx = &txs[tx_idx];
                let Some(subs) = inner.signature_subs.remove(&tx.signature) else {
                    continue;
                };
                let result_str = json!({
                    "context": { "slot": tx.slot },
                    "value": {
                        "err": err_to_json(tx.err.as_deref()),
                    }
                })
                .to_string();

                for sub in subs {
                    let removed_sender =
                        inner.clients.get_mut(&sub.client_id).and_then(|client| {
                            client.subs.remove(&sub.sub_id).map(|_| client.sender.clone())
                        });
                    if let Some(sender) = removed_sender {
                        inner.total_subscriptions = inner.total_subscriptions.saturating_sub(1);
                        if sub.commitment == Commitment::Processed {
                            removed_processed += 1;
                        }
                        deliveries.push((
                            sender,
                            build_notification("signatureNotification", &result_str, sub.sub_id),
                        ));
                    }
                }
            }
            if removed_processed > 0 {
                self.processed_subs
                    .fetch_sub(removed_processed, Ordering::Relaxed);
            }
        }

        // 7. Non-blocking fanout with zero locks held; full/closed client channels are skipped.
        let mut sent = 0u64;
        for (sender, msg) in deliveries {
            if sender.try_send(msg).is_ok() {
                sent += 1;
            }
        }
        if sent > 0 {
            self.notifications_sent.fetch_add(sent, Ordering::Relaxed);
        }
    }

    /// The signatures that subscribers wait for.
    pub fn awaited_signatures(&self) -> Vec<[u8; 64]> {
        let inner = self.inner.read().unwrap_or_else(|e| e.into_inner());
        inner.signature_subs.keys().copied().collect()
    }

    /// Tells everybody who waits for `signature` how its transaction ended. That ends their subscriptions.
    pub fn publish_signature_result(&self, signature: &[u8; 64], slot: u64, err: Option<&str>) {
        self.end_signature_subs(signature, slot, err, |_| true);
    }

    /// Tells those who wait with `processed` how a transaction of this block ended.
    pub fn publish_signatures(&self, block: &StreamBlock) {
        let is_processed = |commitment| commitment == Commitment::Processed;
        let awaited: Vec<&StreamTx> = {
            let inner = self.inner.read().unwrap_or_else(|e| e.into_inner());
            let waits = |tx: &&StreamTx| {
                let subs = inner.signature_subs.get(&tx.signature);
                subs.is_some_and(|subs| subs.iter().any(|sub| is_processed(sub.commitment)))
            };
            block.txs.iter().flatten().filter(waits).collect()
        };
        for tx in awaited {
            if let Some(outcome) = &tx.outcome {
                self.end_signature_subs(&tx.signature, block.slot, outcome.err_json.as_deref(), is_processed);
            }
        }
    }

    /// The same for those with a commitment that `fits`. The others go on waiting.
    fn end_signature_subs(&self, signature: &[u8; 64], slot: u64, err: Option<&str>, fits: impl Fn(Commitment) -> bool) {
        let result = json!({
            "context": { "slot": slot },
            "value": { "err": err_to_json(err) },
        })
        .to_string();
        let mut deliveries = Vec::new();
        {
            let mut guard = self.inner.write().unwrap_or_else(|e| e.into_inner());
            let inner = &mut *guard;
            let subs = inner.signature_subs.remove(signature).unwrap_or_default();
            let (over, others): (Vec<_>, Vec<_>) = subs.into_iter().partition(|sub| fits(sub.commitment));
            if !others.is_empty() {
                inner.signature_subs.insert(*signature, others);
            }
            for sub in over {
                let Some(client) = inner.clients.get_mut(&sub.client_id) else {
                    continue;
                };
                if client.subs.remove(&sub.sub_id).is_none() {
                    continue;
                }
                inner.total_subscriptions = inner.total_subscriptions.saturating_sub(1);
                if sub.commitment == Commitment::Processed {
                    self.processed_subs.fetch_sub(1, Ordering::Relaxed);
                }
                let message = build_notification("signatureNotification", &result, sub.sub_id);
                deliveries.push((client.sender.clone(), message));
            }
        }
        let sent = deliveries.into_iter().filter_map(|(to, message)| to.try_send(message).ok());
        self.notifications_sent.fetch_add(sent.count() as u64, Ordering::Relaxed);
    }

    /// Returns a point-in-time snapshot of hub client, subscription, and notification metrics.
    pub fn stats(&self) -> WsStats {
        let inner = self.inner.read().unwrap_or_else(|e| e.into_inner());
        WsStats {
            clients: inner.clients.len() as u64,
            subscriptions: inner.total_subscriptions as u64,
            notifications_sent: self.notifications_sent.load(Ordering::Relaxed),
        }
    }
}

fn err_to_json(err: Option<&str>) -> Value {
    match err {
        None => Value::Null,
        Some(s) => serde_json::from_str::<Value>(s).unwrap_or_else(|_| Value::String(s.to_string())),
    }
}

#[inline]
fn build_notification(method: &str, result_json: &str, sub_id: u64) -> String {
    let mut out = String::with_capacity(result_json.len() + method.len() + 64);
    out.push_str(r#"{"jsonrpc":"2.0","method":""#);
    out.push_str(method);
    out.push_str(r#"","params":{"result":"#);
    out.push_str(result_json);
    out.push_str(r#","subscription":"#);
    out.push_str(&sub_id.to_string());
    out.push_str("}}");
    out
}

/// Returns `true` if `line` is a synthetic invoke/success log line fabricated from
/// instruction parsing rather than genuine SVM runtime execution.
#[inline]
fn is_synthetic_invoke_or_success_line(line: &str) -> bool {
    if !line.starts_with("Program ") {
        return false;
    }
    line.ends_with(" invoke [1]") || line.ends_with(" success")
}

/// Returns `true` when `logs` contain authentic runtime execution markers emitted by
/// real SVM execution (compute-unit metering, real runtime failure lines, program data, or return data).
#[inline]
fn has_runtime_execution_markers(logs: &[String]) -> bool {
    logs.iter().any(|l| {
        l.contains(" consumed ")
            || l.contains(" failed: ")
            || l.starts_with("Program data: ")
            || l.starts_with("Program return: ")
    })
}

#[inline]
pub(crate) fn is_unexecuted_or_synthetic_tx(tx: &LiveTxEvent) -> bool {
    if tx.err.as_deref() == Some("SpecExecutionFailed") {
        return true;
    }
    tx.err.is_none() && sanitize_execution_logs(&tx.logs).is_empty()
}

/// Parses a single real Solana mainnet Vote1111 instruction into a [`LiveVoteEvent`].
///
/// Supports `Vote(2)`, `VoteSwitch(6)`, `UpdateVoteState(9)`, `UpdateVoteStateSwitch(10)`,
/// `CompactUpdateVoteState(12)`, `CompactUpdateVoteStateSwitch(13)`, `TowerSync(14)`,
/// and `TowerSyncSwitch(15)`. Returns `None` for non-vote opcodes or truncated data.
pub fn parse_vote_instruction_event(
    signature: [u8; 64],
    vote_pubkey: [u8; 32],
    ix_data: &[u8],
) -> Option<LiveVoteEvent> {
    if ix_data.len() < 4 {
        return None;
    }
    let opcode = u32::from_le_bytes(ix_data[0..4].try_into().ok()?);
    let mut pos = 4usize;

    let read_u8 = |p: &mut usize| -> Option<u8> {
        let b = *ix_data.get(*p)?;
        *p += 1;
        Some(b)
    };
    let read_u32 = |p: &mut usize| -> Option<u32> {
        let end = p.checked_add(4)?;
        let s = ix_data.get(*p..end)?;
        *p = end;
        Some(u32::from_le_bytes(s.try_into().ok()?))
    };
    let read_u64 = |p: &mut usize| -> Option<u64> {
        let end = p.checked_add(8)?;
        let s = ix_data.get(*p..end)?;
        *p = end;
        Some(u64::from_le_bytes(s.try_into().ok()?))
    };
    let read_i64 = |p: &mut usize| -> Option<i64> {
        let end = p.checked_add(8)?;
        let s = ix_data.get(*p..end)?;
        *p = end;
        Some(i64::from_le_bytes(s.try_into().ok()?))
    };
    let read_key32 = |p: &mut usize| -> Option<[u8; 32]> {
        let end = p.checked_add(32)?;
        let s = ix_data.get(*p..end)?;
        *p = end;
        let mut out = [0u8; 32];
        out.copy_from_slice(s);
        Some(out)
    };
    let read_opt_u64 = |p: &mut usize| -> Option<Option<u64>> {
        match read_u8(p)? {
            0 => Some(None),
            1 => Some(Some(read_u64(p)?)),
            _ => None,
        }
    };
    let read_opt_i64 = |p: &mut usize| -> Option<Option<i64>> {
        match read_u8(p)? {
            0 => Some(None),
            1 => Some(Some(read_i64(p)?)),
            _ => None,
        }
    };
    let read_compact_u16 = |p: &mut usize| -> Option<usize> {
        let b0 = read_u8(p)? as usize;
        if b0 < 0x80 {
            return Some(b0);
        }
        let b1 = read_u8(p)? as usize;
        if b1 == 0 {
            return None;
        }
        if b1 < 0x80 {
            return Some((b0 & 0x7f) | (b1 << 7));
        }
        let b2 = read_u8(p)? as usize;
        if b2 == 0 || b2 > 0x03 {
            return None;
        }
        Some((b0 & 0x7f) | ((b1 & 0x7f) << 7) | (b2 << 14))
    };
    let read_varint_u64 = |p: &mut usize| -> Option<u64> {
        let mut val = 0u64;
        let mut shift = 0u32;
        for _ in 0..10 {
            let b = read_u8(p)?;
            val |= ((b & 0x7f) as u64).checked_shl(shift)?;
            if (b & 0x80) == 0 {
                return Some(val);
            }
            shift += 7;
        }
        None
    };

    match opcode {
        // Vote(2) | VoteSwitch(6)
        2 | 6 => {
            let count = usize::try_from(read_u64(&mut pos)?).ok()?;
            if count > 1_024 {
                return None;
            }
            let mut slots = Vec::with_capacity(count);
            for _ in 0..count {
                slots.push(read_u64(&mut pos)?);
            }
            let hash = read_key32(&mut pos)?;
            let timestamp = read_opt_i64(&mut pos)?;
            if opcode == 6 {
                let _switch_proof = read_key32(&mut pos)?;
            }
            Some(LiveVoteEvent {
                vote_pubkey,
                signature,
                hash,
                slots,
                timestamp,
            })
        }
        // UpdateVoteState(9) | UpdateVoteStateSwitch(10)
        9 | 10 => {
            let count = usize::try_from(read_u64(&mut pos)?).ok()?;
            if count > 1_024 {
                return None;
            }
            let mut slots = Vec::with_capacity(count);
            for _ in 0..count {
                let slot = read_u64(&mut pos)?;
                let _conf = read_u32(&mut pos)?;
                slots.push(slot);
            }
            let _root = read_opt_u64(&mut pos)?;
            let hash = read_key32(&mut pos)?;
            let timestamp = read_opt_i64(&mut pos)?;
            if opcode == 10 {
                let _switch_proof = read_key32(&mut pos)?;
            }
            Some(LiveVoteEvent {
                vote_pubkey,
                signature,
                hash,
                slots,
                timestamp,
            })
        }
        // CompactUpdateVoteState(12) | CompactUpdateVoteStateSwitch(13)
        12 | 13 => {
            let root = read_u64(&mut pos)?;
            let count = read_compact_u16(&mut pos)?;
            if count > 1_024 {
                return None;
            }
            let mut prev_slot = if root == u64::MAX { 0 } else { root };
            let mut slots = Vec::with_capacity(count);
            for _ in 0..count {
                let delta = read_varint_u64(&mut pos)?;
                let _conf = read_u8(&mut pos)?;
                prev_slot = prev_slot.checked_add(delta)?;
                slots.push(prev_slot);
            }
            let hash = read_key32(&mut pos)?;
            let timestamp = read_opt_i64(&mut pos)?;
            if opcode == 13 {
                let _switch_proof = read_key32(&mut pos)?;
            }
            Some(LiveVoteEvent {
                vote_pubkey,
                signature,
                hash,
                slots,
                timestamp,
            })
        }
        // TowerSync(14) | TowerSyncSwitch(15)
        14 | 15 => {
            let count = usize::try_from(read_u64(&mut pos)?).ok()?;
            if count > 1_024 {
                return None;
            }
            let mut slots = Vec::with_capacity(count);
            for _ in 0..count {
                let slot = read_u64(&mut pos)?;
                let _conf = read_u32(&mut pos)?;
                slots.push(slot);
            }
            let _root = read_opt_u64(&mut pos)?;
            let hash = read_key32(&mut pos)?;
            let timestamp = read_opt_i64(&mut pos)?;
            let _block_id = read_key32(&mut pos)?;
            if opcode == 15 {
                let _switch_proof = read_key32(&mut pos)?;
            }
            Some(LiveVoteEvent {
                vote_pubkey,
                signature,
                hash,
                slots,
                timestamp,
            })
        }
        _ => None,
    }
}

/// Extracts all real parsed mainnet Vote1111 instructions from a raw Solana wire transaction.
pub fn extract_votes_from_raw_tx(raw_tx: &[u8]) -> Vec<LiveVoteEvent> {
    let Some(parsed) = parse_transaction_with_lookup(raw_tx, |_| None) else {
        return Vec::new();
    };
    let Some(&sig) = parsed.signatures.first() else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for ix in &parsed.instructions {
        let pidx = ix.program_id_index as usize;
        if parsed.all_keys.get(pidx) != Some(&VOTE_PROGRAM_ID) {
            continue;
        }
        let Some(&vote_acct_idx) = ix.accounts.first() else {
            continue;
        };
        let Some(&vote_pubkey) = parsed.all_keys.get(vote_acct_idx as usize) else {
            continue;
        };
        if let Some(ev) = parse_vote_instruction_event(sig, vote_pubkey, &ix.data) {
            out.push(ev);
        }
    }
    out
}

/// Strips synthetic/fabricated invoke/success log lines (`"Program ... invoke [1]"`,
/// `"Program ... success"`) when genuine SVM runtime execution evidence is absent.
///
/// Never emits fake `"success"` lines for unexecuted transactions.
pub fn sanitize_execution_logs(logs: &[String]) -> Vec<String> {
    if logs.is_empty() {
        return Vec::new();
    }
    if has_runtime_execution_markers(logs) {
        return logs.to_vec();
    }
    logs.iter()
        .filter(|line| !is_synthetic_invoke_or_success_line(line))
        .cloned()
        .collect()
}

fn format_block_tx(tx: &LiveTxEvent) -> Value {
    let real_logs = sanitize_execution_logs(&tx.logs);
    let meta = if real_logs.is_empty() && tx.err.is_none() {
        Value::Null
    } else {
        json!({
            "err": err_to_json(tx.err.as_deref()),
            "logMessages": real_logs,
        })
    };
    json!({
        "transaction": {
            "signatures": [encode_signature(&tx.signature)],
        },
        "meta": meta,
    })
}

fn format_block_result(block: &LiveBlockEvent, transactions: Vec<Value>) -> String {
    json!({
        "context": { "slot": block.slot },
        "value": {
            "slot": block.slot,
            "block": {
                "blockhash": &block.blockhash,
                "previousBlockhash": "",
                "parentSlot": block.parent_slot,
                "blockTime": block.block_time,
                "blockHeight": Value::Null,
                "transactions": transactions,
            },
            "err": Value::Null,
        }
    })
    .to_string()
}

fn matches_program_filter(data: &[u8], filter: &ProgramSubFilter) -> bool {
    if let Some(sz) = filter.data_size {
        if data.len() != sz {
            return false;
        }
    }
    for m in &filter.memcmp {
        let Some(end) = m.offset.checked_add(m.bytes.len()) else {
            return false;
        };
        if end > data.len() || &data[m.offset..end] != m.bytes.as_slice() {
            return false;
        }
    }
    true
}

/// What has been made for a form. It is made only once.
fn in_form<T>(made: &mut Vec<(AccountForm, T)>, form: AccountForm, make: impl FnOnce() -> T) -> &T {
    let at = made.iter().position(|(of, _)| *of == form).unwrap_or_else(|| {
        made.push((form, make()));
        made.len() - 1
    });
    &made[at].1
}

fn collect_account_deliveries(
    inner: &HubInner,
    acct: &LiveAccountChange,
    reach: Reach,
    db: Option<&StateDb>,
    deliveries: &mut Vec<(Outbox, String)>,
) {
    let mut values = Vec::new();

    if let Some(subs) = inner.account_subs.get(&acct.pubkey) {
        let mut results = Vec::new();
        for sub in subs.iter().filter(|sub| reach.has(sub.commitment)) {
            let Some(client) = inner.clients.get(&sub.client_id) else {
                continue;
            };
            let result_str = in_form(&mut results, sub.form, || {
                let val = in_form(&mut values, sub.form, || format_account_value(acct, sub.form, db));
                json!({
                    "context": { "slot": acct.slot },
                    "value": val,
                })
                .to_string()
            });
            deliveries.push((
                client.sender.clone(),
                build_notification("accountNotification", result_str, sub.sub_id),
            ));
        }
    }

    // A closed account belongs to no program.
    if let Some(subs) = inner.program_subs.get(&acct.owner).filter(|_| acct.lamports > 0) {
        let mut pubkey_b58: Option<String> = None;
        let mut results = Vec::new();
        for sub in subs.iter().filter(|sub| reach.has(sub.commitment)) {
            if !matches_program_filter(&acct.data, &sub.filter) {
                continue;
            }
            let Some(client) = inner.clients.get(&sub.client_id) else {
                continue;
            };
            let form = sub.filter.form;
            let result_str = in_form(&mut results, form, || {
                let pk_str = pubkey_b58.get_or_insert_with(|| encode_pubkey(&acct.pubkey));
                let val = in_form(&mut values, form, || format_account_value(acct, form, db));
                json!({
                    "context": { "slot": acct.slot },
                    "value": {
                        "pubkey": pk_str,
                        "account": val,
                    }
                })
                .to_string()
            });
            deliveries.push((
                client.sender.clone(),
                build_notification("programNotification", result_str, sub.sub_id),
            ));
        }
    }
}

fn remove_sub_from_index(inner: &mut HubInner, sub_id: u64, kind: SubKind) {
    match kind {
        SubKind::Slot => {
            inner.slot_subs.retain(|s| s.sub_id != sub_id);
        }
        SubKind::Root => {
            inner.root_subs.retain(|s| s.sub_id != sub_id);
        }
        SubKind::Vote => {
            inner.vote_subs.retain(|s| s.sub_id != sub_id);
        }
        SubKind::BlockAll => {
            inner.block_all_subs.retain(|s| s.sub_id != sub_id);
        }
        SubKind::BlockMention(addr) => {
            if let Some(bucket) = inner.block_mention_subs.get_mut(&addr) {
                bucket.retain(|s| s.sub_id != sub_id);
                if bucket.is_empty() {
                    inner.block_mention_subs.remove(&addr);
                }
            }
        }
        SubKind::Signature(sig) => {
            if let Some(bucket) = inner.signature_subs.get_mut(&sig) {
                bucket.retain(|s| s.sub_id != sub_id);
                if bucket.is_empty() {
                    inner.signature_subs.remove(&sig);
                }
            }
        }
        SubKind::Account(pubkey) => {
            if let Some(bucket) = inner.account_subs.get_mut(&pubkey) {
                bucket.retain(|s| s.sub_id != sub_id);
                if bucket.is_empty() {
                    inner.account_subs.remove(&pubkey);
                }
            }
        }
        SubKind::LogsAll => {
            inner.logs_all_subs.retain(|s| s.sub_id != sub_id);
        }
        SubKind::LogsMention(pubkey) => {
            if let Some(bucket) = inner.logs_mention_subs.get_mut(&pubkey) {
                bucket.retain(|s| s.sub_id != sub_id);
                if bucket.is_empty() {
                    inner.logs_mention_subs.remove(&pubkey);
                }
            }
        }
        SubKind::Program(program_id) => {
            if let Some(bucket) = inner.program_subs.get_mut(&program_id) {
                bucket.retain(|s| s.sub_id != sub_id);
                if bucket.is_empty() {
                    inner.program_subs.remove(&program_id);
                }
            }
        }
    }
}

#[cfg(test)]
mod push_tests;

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::sync::mpsc;
    use crate::types::{SPL_TOKEN_PROGRAM_ID, SYSTEM_PROGRAM_ID, TOKEN_2022_PROGRAM_ID};

    fn make_block(slot: u64) -> LiveBlockEvent {
        LiveBlockEvent {
            slot,
            parent_slot: slot.saturating_sub(1),
            blockhash: "4vJ9JU1bJJE96FWSJKvHsmmFADCg4gpZQff4P3bkLKi".to_string(),
            block_time: 1_750_000_000,
            tx_count: 1,
            signatures: vec!["5VERv8NMvzbJMEkV8xnrLkEaWRtSz9CosKDYjCJjBRnbJLgp8uirBgmQpjKhoR4tjF3ZpRzrFmBV6UjKdiSZkQUW".to_string()],
        }
    }

    fn make_spl_token_data(mint: [u8; 32], owner: [u8; 32], amount: u64, state: u8) -> Vec<u8> {
        let mut data = vec![0u8; 165];
        data[0..32].copy_from_slice(&mint);
        data[32..64].copy_from_slice(&owner);
        data[64..72].copy_from_slice(&amount.to_le_bytes());
        data[108] = state;
        data
    }

    fn parse_frame(rx: &mut Inbox) -> Value {
        let raw = rx.try_recv().expect("expected notification frame");
        serde_json::from_str(&raw).expect("valid JSON-RPC 2.0 notification")
    }

    #[test]
    fn hub_is_send_and_sync_and_default_stats_are_zero() {
        fn assert_send_sync<T: Send + Sync>() {}
        assert_send_sync::<SubscriptionHub>();

        let hub = SubscriptionHub::default();
        assert_eq!(
            hub.stats(),
            WsStats {
                clients: 0,
                subscriptions: 0,
                notifications_sent: 0,
            }
        );
        let serialized = serde_json::to_value(hub.stats()).unwrap();
        assert_eq!(
            serialized,
            json!({
                "clients": 0,
                "subscriptions": 0,
                "notificationsSent": 0,
            })
        );
    }

    #[test]
    fn slot_notification_format_and_root_saturation() {
        let hub = SubscriptionHub::new();
        let (c1, mut rx1) = hub.register_client().unwrap();
        let sub_id = hub.subscribe_slot(c1).unwrap();

        hub.publish_block(&make_block(500), &[]);
        let msg = parse_frame(&mut rx1);
        assert_eq!(msg["jsonrpc"], "2.0");
        assert_eq!(msg["method"], "slotNotification");
        assert_eq!(msg["params"]["subscription"], sub_id);
        assert_eq!(
            msg["params"]["result"],
            json!({
                "parent": 499,
                "root": 468,
                "slot": 500,
            })
        );

        assert_eq!(hub.stats().notifications_sent, 1);

        // Slot < 32 saturates root to 0 without underflow.
        let hub = SubscriptionHub::new();
        let (c1, mut rx1) = hub.register_client().unwrap();
        hub.subscribe_slot(c1).unwrap();
        hub.publish_block(&make_block(10), &[]);
        let low = parse_frame(&mut rx1);
        assert_eq!(low["params"]["result"]["parent"], 9);
        assert_eq!(low["params"]["result"]["root"], 0);
        assert_eq!(low["params"]["result"]["slot"], 10);
    }

    #[test]
    fn block_notification_all_and_mentions_filter() {
        let hub = SubscriptionHub::new();
        let (c_all, mut rx_all) = hub.register_client().unwrap();
        let (c_mention, mut rx_mention) = hub.register_client().unwrap();

        let watched = [0xAAu8; 32];
        let other = [0xBBu8; 32];
        let sub_all = hub.subscribe_block(c_all, None).unwrap();
        let sub_mention = hub.subscribe_block(c_mention, Some(watched)).unwrap();

        let block = make_block(1_000);

        // Block with tx mentioning only `other`: unfiltered fires, mention-filtered stays silent.
        let tx_other = LiveTxEvent {
            signature: [1u8; 64],
            slot: 1_000,
            err: None,
            mentions: vec![other],
            logs: vec!["Program log: unrelated".to_string()],
            is_vote: false,
        };
        hub.publish_block(&block, &[tx_other]);

        let msg_all = parse_frame(&mut rx_all);
        assert_eq!(msg_all["jsonrpc"], "2.0");
        assert_eq!(msg_all["method"], "blockNotification");
        assert_eq!(msg_all["params"]["subscription"], sub_all);
        assert_eq!(msg_all["params"]["result"]["context"]["slot"], 1_000);
        assert_eq!(msg_all["params"]["result"]["value"]["slot"], 1_000);
        assert_eq!(msg_all["params"]["result"]["value"]["err"], Value::Null);
        assert_eq!(
            msg_all["params"]["result"]["value"]["block"]["blockhash"],
            block.blockhash
        );
        assert_eq!(
            msg_all["params"]["result"]["value"]["block"]["previousBlockhash"],
            ""
        );
        assert_eq!(
            msg_all["params"]["result"]["value"]["block"]["parentSlot"],
            999
        );
        assert_eq!(
            msg_all["params"]["result"]["value"]["block"]["blockTime"],
            1_750_000_000
        );
        assert_eq!(
            msg_all["params"]["result"]["value"]["block"]["blockHeight"],
            Value::Null
        );
        assert_eq!(
            msg_all["params"]["result"]["value"]["block"]["transactions"]
                .as_array()
                .unwrap()
                .len(),
            1
        );
        assert!(rx_mention.try_recv().is_err());

        // Block where one tx mentions `watched` twice: mention-filtered fires ONCE with 1 tx.
        let tx_match = LiveTxEvent {
            signature: [2u8; 64],
            slot: 1_001,
            err: None,
            mentions: vec![watched, other, watched],
            logs: vec!["Program log: matched".to_string()],
            is_vote: false,
        };
        hub.publish_block(&make_block(1_001), &[tx_match]);

        let _ = parse_frame(&mut rx_all);
        let msg_m = parse_frame(&mut rx_mention);
        assert_eq!(msg_m["method"], "blockNotification");
        assert_eq!(msg_m["params"]["subscription"], sub_mention);
        let txs_arr = msg_m["params"]["result"]["value"]["block"]["transactions"]
            .as_array()
            .unwrap();
        assert_eq!(txs_arr.len(), 1);
        assert_eq!(
            txs_arr[0]["transaction"]["signatures"][0],
            encode_signature(&[2u8; 64])
        );
        assert!(rx_mention.try_recv().is_err());
    }

    #[test]
    fn signature_notification_is_one_shot_and_auto_cleans_up() {
        let hub = SubscriptionHub::new();
        let (c1, mut rx1) = hub.register_client().unwrap();
        let (c2, mut rx2) = hub.register_client().unwrap();

        let sig_ok = [0x11u8; 64];
        let sig_err = [0x22u8; 64];

        let sub1 = hub.subscribe_signature(c1, sig_ok).unwrap();
        let sub2 = hub.subscribe_signature(c2, sig_ok).unwrap();
        let sub3 = hub.subscribe_signature(c1, sig_err).unwrap();
        assert_eq!(hub.stats().subscriptions, 3);

        let tx_ok = LiveTxEvent {
            signature: sig_ok,
            slot: 2_000,
            err: None,
            mentions: vec![],
            logs: vec!["Program log: executed ok".to_string()],
            is_vote: false,
        };
        hub.publish_block(&make_block(2_000), &[tx_ok.clone()]);

        let m1 = parse_frame(&mut rx1);
        let m2 = parse_frame(&mut rx2);
        assert_eq!(m1["jsonrpc"], "2.0");
        assert_eq!(m1["method"], "signatureNotification");
        assert_eq!(m1["params"]["subscription"], sub1);
        assert_eq!(m1["params"]["result"]["context"]["slot"], 2_000);
        assert_eq!(m1["params"]["result"]["value"]["err"], Value::Null);
        assert_eq!(m2["params"]["subscription"], sub2);
        assert_eq!(m2["params"]["result"]["value"]["err"], Value::Null);

        // One-shot cleanup removed sub1 and sub2, leaving only sub3.
        assert_eq!(hub.stats().subscriptions, 1);
        assert!(!hub.unsubscribe(c1, sub1));
        assert!(!hub.unsubscribe(c2, sub2));

        // Re-publishing the same signature must NOT fire again.
        hub.publish_block(&make_block(2_001), &[tx_ok]);
        assert!(rx1.try_recv().is_err());
        assert!(rx2.try_recv().is_err());

        // Now deliver sig_err with structured JSON error payload.
        let tx_err = LiveTxEvent {
            signature: sig_err,
            slot: 2_002,
            err: Some(r#"{"InstructionError":[0,{"Custom":42}]}"#.to_string()),
            mentions: vec![],
            logs: vec![],
            is_vote: false,
        };
        hub.publish_block(&make_block(2_002), &[tx_err]);
        let m3 = parse_frame(&mut rx1);
        assert_eq!(m3["params"]["subscription"], sub3);
        assert_eq!(m3["params"]["result"]["context"]["slot"], 2_002);
        assert_eq!(
            m3["params"]["result"]["value"]["err"],
            json!({"InstructionError": [0, {"Custom": 42}]})
        );
        assert_eq!(hub.stats().subscriptions, 0);
    }

    #[test]
    fn account_notification_formats_base64_zstd_and_json_parsed() {
        let hub = SubscriptionHub::new();
        let dir = tempfile::tempdir().unwrap();
        let db = Arc::new(StateDb::open(dir.path(), 8).unwrap());
        let mut mint_data = vec![0u8; 82];
        mint_data[44..46].copy_from_slice(&[6, 1]);
        let mint_row = StoredAccount {
            slot: 2_000,
            lamports: 1_461_600,
            owner: SPL_TOKEN_PROGRAM_ID,
            executable: false,
            rent_epoch: u64::MAX,
            sure: true,
            stale: false,
            data: mint_data,
        };
        db.put_accounts_batch(&[([0x33u8; 32], mint_row)]).unwrap();
        db.set_full_slot(2_000).unwrap();
        hub.attach_db(db);
        let (c1, mut rx1) = hub.register_client().unwrap();
        let (c2, mut rx2) = hub.register_client().unwrap();
        let (c3, mut rx3) = hub.register_client().unwrap();

        let mint = [0x33u8; 32];
        let wallet = [0x44u8; 32];
        let token_pk = [0x55u8; 32];
        let t22_pk = [0x66u8; 32];
        let sys_pk = [0x77u8; 32];
        let other_pk = [0x88u8; 32];

        let sub_b64 = hub
            .subscribe_account(c1, token_pk, AccountEncoding::Base64)
            .unwrap();
        let sub_zstd = hub
            .subscribe_account(c2, token_pk, AccountEncoding::Base64Zstd)
            .unwrap();
        let sub_parsed_spl = hub
            .subscribe_account(c3, token_pk, AccountEncoding::JsonParsed)
            .unwrap();
        let sub_parsed_t22 = hub
            .subscribe_account(c3, t22_pk, AccountEncoding::JsonParsed)
            .unwrap();
        let sub_parsed_fallback = hub
            .subscribe_account(c3, sys_pk, AccountEncoding::JsonParsed)
            .unwrap();
        let sub_unknown_mint = hub
            .subscribe_account(c3, other_pk, AccountEncoding::JsonParsed)
            .unwrap();

        assert_eq!(hub.watched().accounts, HashSet::from([token_pk, t22_pk, sys_pk, other_pk]));

        let spl_data = make_spl_token_data(mint, wallet, 9_876_543, 1);
        let mut t22_data = make_spl_token_data(mint, wallet, 555, 2);
        t22_data.extend_from_slice(&[2, 0, 0, 0, 0]); // Token-2022 AccountType::Account TLV tail
        let sys_data = b"hello-solana".to_vec();
        let other_data = make_spl_token_data([0x34u8; 32], wallet, 5, 1);

        let accounts = vec![
            LiveAccountChange {
                pubkey: token_pk,
                slot: 3_000,
                lamports: 2_039_280,
                owner: SPL_TOKEN_PROGRAM_ID,
                executable: false,
                rent_epoch: 361,
                data: spl_data.clone(),
            },
            LiveAccountChange {
                pubkey: t22_pk,
                slot: 3_000,
                lamports: 2_100_000,
                owner: TOKEN_2022_PROGRAM_ID,
                executable: false,
                rent_epoch: 361,
                data: t22_data.clone(),
            },
            LiveAccountChange {
                pubkey: sys_pk,
                slot: 3_000,
                lamports: 1_000_000_000,
                owner: SYSTEM_PROGRAM_ID,
                executable: false,
                rent_epoch: 0,
                data: sys_data.clone(),
            },
            LiveAccountChange {
                pubkey: other_pk,
                slot: 3_000,
                lamports: 2_039_280,
                owner: SPL_TOKEN_PROGRAM_ID,
                executable: false,
                rent_epoch: 361,
                data: other_data.clone(),
            },
        ];

        hub.publish_accounts(&accounts);

        // 1. Base64
        let m_b64 = parse_frame(&mut rx1);
        assert_eq!(m_b64["method"], "accountNotification");
        assert_eq!(m_b64["params"]["subscription"], sub_b64);
        assert_eq!(m_b64["params"]["result"]["context"]["slot"], 3_000);
        let val_b64 = &m_b64["params"]["result"]["value"];
        assert_eq!(val_b64["lamports"], 2_039_280);
        assert_eq!(val_b64["owner"], encode_pubkey(&SPL_TOKEN_PROGRAM_ID));
        assert_eq!(val_b64["executable"], false);
        assert_eq!(val_b64["rentEpoch"], 361);
        assert_eq!(val_b64["space"], 165);
        assert_eq!(
            val_b64["data"],
            json!([
                base64::engine::general_purpose::STANDARD.encode(&spl_data),
                "base64"
            ])
        );

        // 2. Base64Zstd roundtrip
        let m_zstd = parse_frame(&mut rx2);
        assert_eq!(m_zstd["params"]["subscription"], sub_zstd);
        let z_arr = m_zstd["params"]["result"]["value"]["data"]
            .as_array()
            .unwrap();
        assert_eq!(z_arr[1], "base64+zstd");
        let compressed = base64::engine::general_purpose::STANDARD
            .decode(z_arr[0].as_str().unwrap())
            .unwrap();
        let decompressed = zstd::stream::decode_all(compressed.as_slice()).unwrap();
        assert_eq!(decompressed, spl_data);

        // 3. JsonParsed SPL Token
        let m_spl = parse_frame(&mut rx3);
        assert_eq!(m_spl["params"]["subscription"], sub_parsed_spl);
        assert_eq!(
            m_spl["params"]["result"]["value"]["data"],
            json!({
                "program": "spl-token",
                "parsed": {
                    "type": "account",
                    "info": {
                        "isNative": false,
                        "mint": encode_pubkey(&mint),
                        "owner": encode_pubkey(&wallet),
                        "state": "initialized",
                        "tokenAmount": {
                            "amount": "9876543",
                            "decimals": 6,
                            "uiAmount": 9.876543,
                            "uiAmountString": "9.876543",
                        }
                    }
                },
                "space": 165,
            })
        );

        // 4. JsonParsed Token-2022 (frozen state)
        let m_t22 = parse_frame(&mut rx3);
        assert_eq!(m_t22["params"]["subscription"], sub_parsed_t22);
        assert_eq!(
            m_t22["params"]["result"]["value"]["data"]["program"],
            "spl-token-2022"
        );
        assert_eq!(
            m_t22["params"]["result"]["value"]["data"]["parsed"]["info"]["state"],
            "frozen"
        );
        assert_eq!(
            m_t22["params"]["result"]["value"]["data"]["parsed"]["info"]["tokenAmount"]["amount"],
            "555"
        );
        assert_eq!(
            m_t22["params"]["result"]["value"]["data"]["space"],
            t22_data.len()
        );

        // 5. JsonParsed fallback for non-token account
        let m_fb = parse_frame(&mut rx3);
        assert_eq!(m_fb["params"]["subscription"], sub_parsed_fallback);
        assert_eq!(
            m_fb["params"]["result"]["value"]["data"],
            json!([
                base64::engine::general_purpose::STANDARD.encode(&sys_data),
                "base64"
            ])
        );

        // 6. Nobody knows the decimals of that mint, so there is no amount that could be told.
        let m_unknown = parse_frame(&mut rx3);
        assert_eq!(m_unknown["params"]["subscription"], sub_unknown_mint);
        assert_eq!(
            m_unknown["params"]["result"]["value"]["data"],
            json!([
                base64::engine::general_purpose::STANDARD.encode(&other_data),
                "base64"
            ])
        );
    }

    #[test]
    fn logs_notification_all_vs_all_with_votes_vs_mentions_dedup() {
        let hub = SubscriptionHub::new();
        let (c_all, mut rx_all) = hub.register_client().unwrap();
        let (c_votes, mut rx_votes) = hub.register_client().unwrap();
        let (c_mention, mut rx_mention) = hub.register_client().unwrap();

        let target = [0x99u8; 32];
        let sub_all = hub.subscribe_logs(c_all, LogsFilter::All).unwrap();
        let sub_votes = hub
            .subscribe_logs(c_votes, LogsFilter::AllWithVotes)
            .unwrap();
        let sub_mention = hub
            .subscribe_logs(c_mention, LogsFilter::Mentions(target))
            .unwrap();

        let vote_tx = LiveTxEvent {
            signature: [0xA1u8; 64],
            slot: 4_000,
            err: None,
            mentions: vec![[0x01u8; 32]],
            logs: vec!["Program log: vote processed".to_string()],
            is_vote: true,
        };
        let dup_mention_tx = LiveTxEvent {
            signature: [0xB2u8; 64],
            slot: 4_000,
            err: Some("InsufficientFunds".to_string()),
            mentions: vec![target, [0x02u8; 32], target, target],
            logs: vec!["Program log: swap".to_string()],
            is_vote: false,
        };

        hub.publish_block(&make_block(4_000), &[vote_tx, dup_mention_tx]);

        // LogsFilter::All skips vote_tx, receives only dup_mention_tx.
        let m_all = parse_frame(&mut rx_all);
        assert_eq!(m_all["method"], "logsNotification");
        assert_eq!(m_all["params"]["subscription"], sub_all);
        assert_eq!(m_all["params"]["result"]["context"]["slot"], 4_000);
        assert_eq!(
            m_all["params"]["result"]["value"]["signature"],
            encode_signature(&[0xB2u8; 64])
        );
        assert_eq!(
            m_all["params"]["result"]["value"]["err"],
            "InsufficientFunds"
        );
        assert_eq!(
            m_all["params"]["result"]["value"]["logs"],
            json!(["Program log: swap"])
        );
        assert!(rx_all.try_recv().is_err());

        // LogsFilter::AllWithVotes receives BOTH vote_tx and dup_mention_tx.
        let m_v1 = parse_frame(&mut rx_votes);
        let m_v2 = parse_frame(&mut rx_votes);
        assert_eq!(m_v1["params"]["subscription"], sub_votes);
        assert_eq!(
            m_v1["params"]["result"]["value"]["signature"],
            encode_signature(&[0xA1u8; 64])
        );
        assert_eq!(
            m_v2["params"]["result"]["value"]["signature"],
            encode_signature(&[0xB2u8; 64])
        );
        assert!(rx_votes.try_recv().is_err());

        // LogsFilter::Mentions receives dup_mention_tx EXACTLY ONCE despite 3 duplicate mentions.
        let m_m = parse_frame(&mut rx_mention);
        assert_eq!(m_m["params"]["subscription"], sub_mention);
        assert_eq!(
            m_m["params"]["result"]["value"]["signature"],
            encode_signature(&[0xB2u8; 64])
        );
        assert!(rx_mention.try_recv().is_err());
    }

    #[test]
    fn program_notification_filters_datasize_memcmp_and_overflow() {
        let hub = SubscriptionHub::new();
        let (c1, mut rx1) = hub.register_client().unwrap();
        let (c2, mut rx2) = hub.register_client().unwrap();

        assert!(hub.watched().programs.is_empty());

        let prog = [0xDEu8; 32];
        let sub_filtered = hub
            .subscribe_program(
                c1,
                prog,
                ProgramSubFilter {
                    form: AccountEncoding::Base64.into(),
                    data_size: Some(16),
                    memcmp: vec![
                        MemcmpFilter {
                            offset: 0,
                            bytes: vec![0xAA, 0xBB],
                        },
                        MemcmpFilter {
                            offset: 8,
                            bytes: vec![0xCC, 0xDD],
                        },
                    ],
                },
            )
            .unwrap();

        // Overflowing memcmp offset must never panic and must never match.
        let _sub_overflow = hub
            .subscribe_program(
                c2,
                prog,
                ProgramSubFilter {
                    form: AccountEncoding::Base64.into(),
                    data_size: None,
                    memcmp: vec![MemcmpFilter {
                        offset: usize::MAX,
                        bytes: vec![1, 2, 3, 4],
                    }],
                },
            )
            .unwrap();

        assert_eq!(hub.watched().programs, HashSet::from([prog]));

        let mut good_data = vec![0u8; 16];
        good_data[0..2].copy_from_slice(&[0xAA, 0xBB]);
        good_data[8..10].copy_from_slice(&[0xCC, 0xDD]);

        let mut wrong_size = good_data.clone();
        wrong_size.push(0);

        let mut wrong_second_memcmp = good_data.clone();
        wrong_second_memcmp[9] = 0xEE;

        let good_pk = [0x01u8; 32];
        let accounts = vec![
            // Wrong program owner
            LiveAccountChange {
                pubkey: [0x02u8; 32],
                slot: 5_000,
                lamports: 100,
                owner: SYSTEM_PROGRAM_ID,
                executable: false,
                rent_epoch: 0,
                data: good_data.clone(),
            },
            // Wrong data_size (17 != 16)
            LiveAccountChange {
                pubkey: [0x03u8; 32],
                slot: 5_000,
                lamports: 100,
                owner: prog,
                executable: false,
                rent_epoch: 0,
                data: wrong_size,
            },
            // Second memcmp mismatch
            LiveAccountChange {
                pubkey: [0x04u8; 32],
                slot: 5_000,
                lamports: 100,
                owner: prog,
                executable: false,
                rent_epoch: 0,
                data: wrong_second_memcmp,
            },
            // Exact match
            LiveAccountChange {
                pubkey: good_pk,
                slot: 5_000,
                lamports: 777,
                owner: prog,
                executable: false,
                rent_epoch: 12,
                data: good_data.clone(),
            },
        ];

        hub.publish_accounts(&accounts);

        let msg = parse_frame(&mut rx1);
        assert_eq!(msg["jsonrpc"], "2.0");
        assert_eq!(msg["method"], "programNotification");
        assert_eq!(msg["params"]["subscription"], sub_filtered);
        assert_eq!(msg["params"]["result"]["context"]["slot"], 5_000);
        assert_eq!(msg["params"]["result"]["value"]["pubkey"], encode_pubkey(&good_pk));
        assert_eq!(msg["params"]["result"]["value"]["account"]["lamports"], 777);
        assert_eq!(
            msg["params"]["result"]["value"]["account"]["owner"],
            encode_pubkey(&prog)
        );
        assert_eq!(msg["params"]["result"]["value"]["account"]["space"], 16);
        assert_eq!(
            msg["params"]["result"]["value"]["account"]["data"],
            json!([
                base64::engine::general_purpose::STANDARD.encode(&good_data),
                "base64"
            ])
        );
        assert!(rx1.try_recv().is_err());
        assert!(rx2.try_recv().is_err());
    }

    #[test]
    fn unregister_client_and_unsubscribe_clean_all_maps() {
        let hub = SubscriptionHub::new();
        let (c1, mut rx1) = hub.register_client().unwrap();
        let (c2, mut rx2) = hub.register_client().unwrap();

        let acct1 = [0x10u8; 32];
        let acct2 = [0x20u8; 32];
        let prog1 = [0x30u8; 32];
        let prog2 = [0x40u8; 32];
        let sig1 = [0x50u8; 64];

        let s_slot = hub.subscribe_slot(c1).unwrap();
        let _s_blk_all = hub.subscribe_block(c1, None).unwrap();
        let _s_blk_m = hub.subscribe_block(c1, Some(acct1)).unwrap();
        let _s_sig = hub.subscribe_signature(c1, sig1).unwrap();
        let _s_acct = hub
            .subscribe_account(c1, acct1, AccountEncoding::Base64)
            .unwrap();
        let _s_logs_all = hub.subscribe_logs(c1, LogsFilter::All).unwrap();
        let _s_logs_m = hub.subscribe_logs(c1, LogsFilter::Mentions(acct1)).unwrap();
        let _s_prog = hub
            .subscribe_program(
                c1,
                prog1,
                ProgramSubFilter {
                    form: AccountEncoding::Base64.into(),
                    data_size: None,
                    memcmp: vec![],
                },
            )
            .unwrap();

        let c2_acct = hub
            .subscribe_account(c2, acct2, AccountEncoding::Base64)
            .unwrap();
        let c2_prog = hub
            .subscribe_program(
                c2,
                prog2,
                ProgramSubFilter {
                    form: AccountEncoding::Base64.into(),
                    data_size: None,
                    memcmp: vec![],
                },
            )
            .unwrap();

        assert_eq!(hub.stats().clients, 2);
        assert_eq!(hub.stats().subscriptions, 10);

        // Cross-client unsubscribe must be rejected.
        assert!(!hub.unsubscribe(c2, s_slot));
        assert!(hub.unsubscribe(c1, s_slot));
        assert!(!hub.unsubscribe(c1, s_slot));
        assert_eq!(hub.stats().subscriptions, 9);

        // Full unregister of c1 removes all remaining 7 subscriptions cleanly across all maps.
        hub.unregister_client(c1);
        assert_eq!(hub.stats().clients, 1);
        assert_eq!(hub.stats().subscriptions, 2);
        assert_eq!(hub.watched().accounts, HashSet::from([acct2]));
        assert_eq!(hub.watched().programs, HashSet::from([prog2]));
        assert!(matches!(
            rx1.try_recv(),
            Err(mpsc::error::TryRecvError::Disconnected)
        ));

        // Verify internal buckets for c1 are empty and c2 still receives updates.
        {
            let inner = hub.inner.read().unwrap();
            assert!(inner.slot_subs.is_empty());
            assert!(inner.block_all_subs.is_empty());
            assert!(inner.block_mention_subs.is_empty());
            assert!(inner.signature_subs.is_empty());
            assert!(inner.logs_all_subs.is_empty());
            assert!(inner.logs_mention_subs.is_empty());
            assert!(!inner.account_subs.contains_key(&acct1));
            assert!(!inner.program_subs.contains_key(&prog1));
        }

        hub.publish_accounts(&[LiveAccountChange {
            pubkey: acct2,
            slot: 6_000,
            lamports: 42,
            owner: prog2,
            executable: false,
            rent_epoch: 0,
            data: vec![1, 2, 3],
        }]);
        let m1 = parse_frame(&mut rx2);
        let m2 = parse_frame(&mut rx2);
        let sub_ids: HashSet<u64> = [
            m1["params"]["subscription"].as_u64().unwrap(),
            m2["params"]["subscription"].as_u64().unwrap(),
        ]
        .into_iter()
        .collect();
        assert!(sub_ids.contains(&c2_acct));
        assert!(sub_ids.contains(&c2_prog));

        // Unregister c2 -> completely empty hub.
        hub.unregister_client(c2);
        assert_eq!(hub.stats().clients, 0);
        assert_eq!(hub.stats().subscriptions, 0);
        assert!(hub.watched().accounts.is_empty() && hub.watched().programs.is_empty());
    }

    #[test]
    fn max_subs_per_client_and_max_ws_clients_enforced() {
        let hub = SubscriptionHub::new();

        // Unknown client cannot subscribe.
        assert!(hub.subscribe_slot(999_999).is_none());

        let (c1, _rx1) = hub.register_client().unwrap();
        let mut subs = Vec::with_capacity(MAX_SUBS_PER_CLIENT);
        for i in 0..MAX_SUBS_PER_CLIENT {
            let mut pk = [0u8; 32];
            pk[0..8].copy_from_slice(&(i as u64).to_le_bytes());
            let id = hub
                .subscribe_account(c1, pk, AccountEncoding::Base64)
                .expect("within MAX_SUBS_PER_CLIENT");
            subs.push(id);
        }

        // 129th subscription is rejected across all subscribe methods.
        assert!(hub.subscribe_slot(c1).is_none());
        assert!(hub.subscribe_block(c1, None).is_none());
        assert!(hub.subscribe_logs(c1, LogsFilter::All).is_none());
        assert_eq!(hub.stats().subscriptions, MAX_SUBS_PER_CLIENT as u64);

        // Unsubscribing one frees a slot.
        assert!(hub.unsubscribe(c1, subs[0]));
        assert!(hub.subscribe_slot(c1).is_some());
        assert!(hub.subscribe_slot(c1).is_none());
        hub.unregister_client(c1);

        // Enforce MAX_WS_CLIENTS cap.
        let mut clients = Vec::with_capacity(MAX_WS_CLIENTS);
        for _ in 0..MAX_WS_CLIENTS {
            clients.push(hub.register_client().expect("within MAX_WS_CLIENTS"));
        }
        assert!(hub.register_client().is_none());
        assert_eq!(hub.stats().clients, MAX_WS_CLIENTS as u64);

        // Freeing one client allows a new client to register.
        let (freed_id, _rx) = clients.pop().unwrap();
        hub.unregister_client(freed_id);
        assert!(hub.register_client().is_some());
    }

    #[test]
    fn a_slow_client_loses_nothing_and_never_holds_up_the_others() {
        let hub = SubscriptionHub::new();
        let (slow_id, mut rx_slow) = hub.register_client().unwrap();
        let (fast_id, mut rx_fast) = hub.register_client().unwrap();

        let _slow_sub = hub.subscribe_slot(slow_id).unwrap();
        let _fast_sub = hub.subscribe_slot(fast_id).unwrap();

        let total_blocks = 2_000;
        let mut fast_received = 0usize;

        for i in 0..total_blocks {
            hub.publish_block(&make_block(10_000 + i as u64), &[]);
            while rx_fast.try_recv().is_ok() {
                fast_received += 1;
            }
        }

        assert_eq!(fast_received, total_blocks);

        let mut slow_received = 0usize;
        while rx_slow.try_recv().is_ok() {
            slow_received += 1;
        }
        assert_eq!(slow_received, total_blocks);
        assert_eq!(hub.stats().notifications_sent, 2 * total_blocks as u64);
    }

    #[test]
    fn one_address_cannot_take_all_sockets() {
        let hub = SubscriptionHub::new();
        let open = |from: &str| hub.register_socket(Some(from.parse().unwrap()));
        let refused = |from: &str| open(from).err() == Some(NoSocket::TooManyOfOne);
        let mut sockets: Vec<_> = ["203.0.113.1", "::ffff:203.0.113.1"]
            .iter()
            .cycle()
            .take(MAX_WS_CLIENTS_OF_ONE)
            .map(|from| open(from).unwrap())
            .collect();
        assert!(refused("203.0.113.1") && open("203.0.113.2").is_ok());
        // Nobody counts those of this machine and of our own site.
        assert!(hub.register_socket(None).is_ok());
        hub.unregister_client(sockets.pop().unwrap().0);
        assert!(open("203.0.113.1").is_ok() && refused("203.0.113.1"));

        // One line has a whole network of IPv6.
        for n in 0..MAX_WS_CLIENTS_OF_ONE {
            open(&format!("2001:db8:1:2:{n:x}::1")).unwrap();
        }
        assert!(refused("2001:db8:1:2:ffff::1") && open("2001:db8:1:3::1").is_ok());
    }

    #[test]
    fn fee_oracle_computes_global_and_per_account_percentiles_and_bounds_rings() {
        let oracle = FeeOracle::new();
        assert!(oracle.snapshot(None).is_none());

        let acct_a = [0xAAu8; 32];
        let acct_b = [0xBBu8; 32];

        // Record slot 100 with 4 paid txs and 1 zero-fee tx (zero-fee excluded from paid quantiles).
        oracle.record_block(
            100,
            &[
                (0, vec![acct_a]),
                (1_000, vec![acct_a, acct_a]), // duplicate key in one tx counted once
                (2_000, vec![acct_a, acct_b]),
                (3_000, vec![acct_b]),
                (4_000, vec![acct_b]),
            ],
        );

        let global = oracle.snapshot(None).expect("global snapshot");
        assert_eq!(global.slot, 100);
        assert_eq!(global.samples, 4);
        assert_eq!(global.p25, 1_000);
        assert_eq!(global.p50, 2_000);
        assert_eq!(global.p75, 3_000);
        assert_eq!(global.p90, 4_000);
        assert_eq!(global.p99, 4_000);
        assert_eq!(global.recent.len(), 1);
        assert_eq!(global.recent[0].paid_txs, 4);

        let snap_a = oracle.snapshot(Some(&acct_a)).expect("acct_a snapshot");
        assert_eq!(snap_a.samples, 2);
        assert_eq!(snap_a.p50, 1_000);
        assert_eq!(snap_a.p99, 2_000);

        let snap_b = oracle.snapshot(Some(&acct_b)).expect("acct_b snapshot");
        assert_eq!(snap_b.samples, 3);
        assert_eq!(snap_b.p50, 3_000);
        assert_eq!(snap_b.p99, 4_000);
        assert!(oracle.snapshot(Some(&[0xCCu8; 32])).is_none());

        // Push 160 more slots -> rolling global window capped strictly at 150 slots.
        for s in 101u64..=260 {
            oracle.record_block(s, &[(s * 10, vec![acct_a])]);
        }
        let rolled = oracle.snapshot(None).unwrap();
        assert_eq!(rolled.slot, 260);
        assert_eq!(rolled.recent.len(), FEE_ORACLE_WINDOW_SLOTS);
        assert_eq!(rolled.recent[0].slot, 111);
        assert_eq!(rolled.recent.last().unwrap().slot, 260);

        // Enforce 4,096-account cap via O(1) FIFO eviction.
        let mut many_fees = Vec::with_capacity(4_200);
        for i in 0u32..4_200 {
            let mut k = [0u8; 32];
            k[0..4].copy_from_slice(&i.to_le_bytes());
            many_fees.push((5_000 + i as u64, vec![k]));
        }
        oracle.record_block(261, &many_fees);
        let acct_count = oracle.inner.read().accounts.len();
        assert!(acct_count <= FEE_ORACLE_MAX_ACCOUNTS);

        // Single-tx p100 outlier (e.g. 550M uL/CU on a tiny CU tx) must NOT blow up p99.
        let outlier_oracle = FeeOracle::new();
        for s in 1_000u64..1_020 {
            let mut fees: Vec<(u64, Vec<[u8; 32]>)> = (0..199)
                .map(|j| (10_000 + (j as u64) * 5_000, vec![acct_a]))
                .collect();
            fees.push((550_000_000, vec![acct_a]));
            outlier_oracle.record_block(s, &fees);
        }
        let snap = outlier_oracle.snapshot(None).unwrap();
        assert_eq!(snap.samples, 20 * 200);
        assert!(
            snap.p99 < 2_000_000,
            "single-tx 550M outlier must not inflate p99: got {}",
            snap.p99
        );
    }

    #[test]
    fn early_slot_and_batch_deliver_only_to_processed_and_dedup_against_confirmed_block() {
        let hub = SubscriptionHub::new();
        let (c_proc, mut rx_proc) = hub.register_client().unwrap();
        let (c_conf, mut rx_conf) = hub.register_client().unwrap();

        let watched_acct = [0x42u8; 32];
        let sig_bytes = [0x77u8; 64];
        let sig_b58 = encode_signature(&sig_bytes);

        let proc_slot_sub = hub
            .subscribe_slot_with_commitment(c_proc, Commitment::Processed)
            .unwrap();
        let conf_slot_sub = hub.subscribe_slot(c_conf).unwrap();

        let proc_logs_sub = hub
            .subscribe_logs_with_commitment(
                c_proc,
                LogsFilter::Mentions(watched_acct),
                Commitment::Processed,
            )
            .unwrap();
        let conf_logs_sub = hub
            .subscribe_logs(c_conf, LogsFilter::Mentions(watched_acct))
            .unwrap();

        let proc_sig_sub = hub
            .subscribe_signature_with_commitment(c_proc, sig_bytes, Commitment::Processed)
            .unwrap();
        let conf_sig_sub = hub.subscribe_signature(c_conf, sig_bytes).unwrap();

        assert!(hub.has_processed_subs());

        // 1. Early slot arrives -> ONLY Processed client receives it.
        hub.publish_early_slot(900, 899);
        let m_slot = parse_frame(&mut rx_proc);
        assert_eq!(m_slot["method"], "slotNotification");
        assert_eq!(m_slot["params"]["subscription"], proc_slot_sub);
        assert_eq!(m_slot["params"]["result"]["slot"], 900);
        assert!(rx_conf.try_recv().is_err());

        // 2. Unexecuted early shred batch MUST NOT emit fake logsNotification or err: null signatureNotification.
        hub.publish_early_batch(
            900,
            &[EarlyTxEvent {
                signature: sig_b58.clone(),
                account_keys: vec![watched_acct],
                program_ids: vec![SYSTEM_PROGRAM_ID],
                logs: vec![
                    "Program 11111111111111111111111111111111 invoke [1]".to_string(),
                    "Program 11111111111111111111111111111111 success".to_string(),
                ],
            }],
        );
        assert!(
            rx_proc.try_recv().is_err(),
            "unexecuted EarlyTxEvent must never emit fabricated logs or err: null status"
        );
        assert!(rx_conf.try_recv().is_err());

        // 2b. Genuine speculative SVM execution via publish_spec_delta delivers to Processed ONLY
        //     and deduplicates against the subsequent confirmed block.
        hub.publish_accounts(&[LiveAccountChange::at([0xAB; 32], 899, None)]);
        hub.publish_spec_delta(&SpecDeltaFrame {
            slot: 900,
            parent_slot: 899,
            set_idx: 0,
            flags: 0,
            fec_done_ns: 1_000,
            svm_done_ns: 2_000,
            txs: vec![SpecTxDelta {
                signature: sig_bytes,
                outcome: SpecTxOutcome::Ok,
                compute_units: 450,
                mentions: vec![watched_acct],
                logs: vec!["Program log: real svm transfer".to_string()],
            }],
            accounts: Vec::new(),
        });
        let m1 = parse_frame(&mut rx_proc);
        let m2 = parse_frame(&mut rx_proc);
        let methods: HashSet<&str> = [
            m1["method"].as_str().unwrap(),
            m2["method"].as_str().unwrap(),
        ]
        .into_iter()
        .collect();
        assert!(methods.contains("logsNotification"));
        assert!(methods.contains("signatureNotification"));
        let sig_frame = if m1["method"] == "signatureNotification" { &m1 } else { &m2 };
        assert_eq!(sig_frame["params"]["subscription"], proc_sig_sub);
        let log_frame = if m1["method"] == "logsNotification" { &m1 } else { &m2 };
        assert_eq!(log_frame["params"]["subscription"], proc_logs_sub);
        assert!(rx_conf.try_recv().is_err());

        // 3. Confirmed block 900 arrives -> Confirmed client gets slot + logs + signature;
        //    Processed client does NOT receive duplicate slot/logs/signature for slot 900!
        let tx = LiveTxEvent {
            signature: sig_bytes,
            slot: 900,
            err: None,
            mentions: vec![watched_acct],
            logs: vec!["Program log: real svm transfer".to_string()],
            is_vote: false,
        };
        hub.publish_block(&make_block(900), &[tx]);

        assert!(rx_proc.try_recv().is_err(), "Processed must not double-receive slot 900");

        let mut conf_msgs = Vec::new();
        while let Ok(raw) = rx_conf.try_recv() {
            conf_msgs.push(serde_json::from_str::<Value>(&raw).unwrap());
        }
        assert_eq!(conf_msgs.len(), 3);
        assert!(conf_msgs.iter().any(|m| m["params"]["subscription"] == conf_slot_sub));
        assert!(conf_msgs.iter().any(|m| m["params"]["subscription"] == conf_logs_sub));
        assert!(conf_msgs.iter().any(|m| m["params"]["subscription"] == conf_sig_sub));
    }

    #[test]
    fn synthetic_logs_are_stripped_and_unexecuted_txs_never_emit_fake_success() {
        let hub = SubscriptionHub::new();
        let (c_logs, mut rx_logs) = hub.register_client().unwrap();
        let (c_blk, mut rx_blk) = hub.register_client().unwrap();
        let _logs_sub = hub.subscribe_logs(c_logs, LogsFilter::All).unwrap();
        let _blk_sub = hub.subscribe_block(c_blk, None).unwrap();

        let synthetic_only = vec![
            "Program 11111111111111111111111111111111 invoke [1]".to_string(),
            "Program 11111111111111111111111111111111 success".to_string(),
        ];
        assert!(sanitize_execution_logs(&synthetic_only).is_empty());

        // Real SVM execution logs with compute unit metering keep invoke/success intact.
        let real_svm_logs = vec![
            "Program 11111111111111111111111111111111 invoke [1]".to_string(),
            "Program 11111111111111111111111111111111 consumed 150 of 200000 compute units".to_string(),
            "Program 11111111111111111111111111111111 success".to_string(),
        ];
        assert_eq!(sanitize_execution_logs(&real_svm_logs), real_svm_logs);

        // Publishing an unexecuted tx with fabricated invoke/success emits NO logsNotification
        // and emits meta: null in blockNotification (never meta: { err: null }).
        let unexec_tx = LiveTxEvent {
            signature: [0xEEu8; 64],
            slot: 9_001,
            err: None,
            mentions: vec![[0x11u8; 32]],
            logs: synthetic_only,
            is_vote: false,
        };
        hub.publish_block(&make_block(9_001), &[unexec_tx]);
        assert!(
            rx_logs.try_recv().is_err(),
            "fabricated invoke/success logs must never trigger logsNotification"
        );
        let blk_msg = parse_frame(&mut rx_blk);
        assert!(
            blk_msg["params"]["result"]["value"]["block"]["transactions"][0]["meta"].is_null(),
            "unexecuted block tx must have meta: null"
        );
    }

    #[test]
    fn blood_state_broadcast_and_lock_free_latest_snapshot() {
        let hub = SubscriptionHub::new();
        assert!(hub.latest_blood_state().is_none());

        let mut rx = hub.subscribe_blood_state();
        let frame1 = Arc::new(r#"{"slot":123,"feeP50":5000}"#.to_string());
        hub.publish_blood_state(Arc::clone(&frame1));

        assert_eq!(hub.latest_blood_state().as_deref(), Some(frame1.as_ref()));
        let got = rx.try_recv().expect("received blood state frame");
        assert!(Arc::ptr_eq(&got, &frame1));

        // Late subscriber immediately sees latest snapshot via lock-free ArcSwapOption.
        let frame2 = Arc::new(r#"{"slot":124,"feeP50":6000}"#.to_string());
        hub.publish_blood_state(Arc::clone(&frame2));
        assert_eq!(hub.latest_blood_state().as_deref(), Some(frame2.as_ref()));
    }

    #[test]
    fn spec_delta_fans_out_strictly_to_processed_and_blood_spec_never_confirmed() {
        use crate::spec_shm::{
            SpecAccountDelta, SpecDeltaFrame, SpecRollbackFrame, SpecTxDelta, SpecTxOutcome,
        };

        let hub = SubscriptionHub::new();
        let (c_proc, mut rx_proc) = hub.register_client().unwrap();
        let (c_conf, mut rx_conf) = hub.register_client().unwrap();

        let watched_acct = [0xAAu8; 32];
        let watched_prog = [0xBBu8; 32];
        let sig = [0xCCu8; 64];

        let p_acct = hub
            .subscribe_account_with_commitment(
                c_proc,
                watched_acct,
                AccountEncoding::Base64,
                Commitment::Processed,
            )
            .unwrap();
        let p_prog = hub
            .subscribe_program_with_commitment(
                c_proc,
                watched_prog,
                ProgramSubFilter {
                    form: AccountEncoding::Base64.into(),
                    data_size: Some(4),
                    memcmp: Vec::new(),
                },
                Commitment::Processed,
            )
            .unwrap();
        let p_logs = hub
            .subscribe_logs_with_commitment(
                c_proc,
                LogsFilter::Mentions(watched_acct),
                Commitment::Processed,
            )
            .unwrap();
        let p_sig = hub
            .subscribe_signature_with_commitment(c_proc, sig, Commitment::Processed)
            .unwrap();

        // Identical subscriptions at Confirmed commitment MUST NOT receive speculative pushes!
        let _c_acct = hub
            .subscribe_account_with_commitment(
                c_conf,
                watched_acct,
                AccountEncoding::Base64,
                Commitment::Confirmed,
            )
            .unwrap();
        let _c_prog = hub
            .subscribe_program_with_commitment(
                c_conf,
                watched_prog,
                ProgramSubFilter {
                    form: AccountEncoding::Base64.into(),
                    data_size: Some(4),
                    memcmp: Vec::new(),
                },
                Commitment::Confirmed,
            )
            .unwrap();
        let _c_logs = hub
            .subscribe_logs_with_commitment(
                c_conf,
                LogsFilter::Mentions(watched_acct),
                Commitment::Confirmed,
            )
            .unwrap();
        let _c_sig = hub
            .subscribe_signature_with_commitment(c_conf, sig, Commitment::Confirmed)
            .unwrap();

        // The account is new, and the engine was checked at the block before.
        let dir = tempfile::tempdir().unwrap();
        let db = Arc::new(StateDb::open(dir.path(), 8).unwrap());
        crate::rpc::exact::tests::complete_snapshot(&db, 554_000);
        hub.attach_db(db);
        hub.publish_accounts(&[LiveAccountChange::at([0xAB; 32], 555_000, None)]);

        let mut spec_rx = hub.subscribe_spec();
        let mut grpc_rx = hub.subscribe_grpc();

        let delta = SpecDeltaFrame {
            slot: 555_001,
            parent_slot: 555_000,
            set_idx: 2,
            flags: 0b011,
            fec_done_ns: 10_000_000,
            svm_done_ns: 10_350_000,
            txs: vec![SpecTxDelta {
                signature: sig,
                outcome: SpecTxOutcome::Ok,
                compute_units: 25_000,
                mentions: vec![watched_acct, watched_prog],
                logs: vec!["Program log: spec swap".to_string()],
            }],
            accounts: vec![SpecAccountDelta {
                pubkey: watched_acct,
                owner: watched_prog,
                lamports: 777_777,
                executable: false,
                data: vec![1, 2, 3, 4],
            }],
        };

        hub.publish_spec_delta(&delta);

        // Confirmed subscriber received ZERO frames.
        assert!(rx_conf.try_recv().is_err());

        // Processed subscriber received all 4 notifications (account, program, logs, signature).
        let mut proc_subs_seen = HashSet::new();
        while let Ok(raw) = rx_proc.try_recv() {
            let v: Value = serde_json::from_str(&raw).unwrap();
            proc_subs_seen.insert(v["params"]["subscription"].as_u64().unwrap());
        }
        assert!(proc_subs_seen.contains(&p_acct));
        assert!(proc_subs_seen.contains(&p_prog));
        assert!(proc_subs_seen.contains(&p_logs));
        assert!(proc_subs_seen.contains(&p_sig));

        // bloodSpecSubscribe and Yellowstone gRPC streams received the SpecDelta.
        match &*spec_rx.try_recv().unwrap() {
            SpecEvent::Delta {
                slot,
                svm_exec_us,
                tx_count,
                account_count,
                ..
            } => {
                assert_eq!(*slot, 555_001);
                assert_eq!(*svm_exec_us, 350);
                assert_eq!(*tx_count, 1);
                assert_eq!(*account_count, 1);
            }
            other => panic!("expected SpecEvent::Delta, got {other:?}"),
        }
        assert!(matches!(
            &*grpc_rx.try_recv().unwrap(),
            GrpcStreamEvent::SpecDelta { accounts, .. } if accounts[0].slot == 555_001
        ));

        // Rollback broadcast + status snapshot invariants (rocksdb_writes == 0).
        hub.publish_spec_rollback(&SpecRollbackFrame {
            slot: 555_001,
            parent_slot: 555_000,
            set_idx: 2,
            flags: 0,
            fec_done_ns: 10_000_000,
            svm_done_ns: 10_500_000,
            reason: 1,
        });
        assert!(matches!(
            &*spec_rx.try_recv().unwrap(),
            SpecEvent::Rollback { slot: 555_001, reason: 1, .. }
        ));
        let st = hub.spec_status_snapshot();
        assert_eq!(st.rocksdb_writes, 0);
        assert_eq!(st.deltas_received, 1);
        assert_eq!(st.rollbacks_received, 1);
        assert_eq!(st.accounts_pushed, 1);
        assert_eq!(st.txs_pushed, 1);
    }

    #[test]
    fn shred_entries_stats_cap_at_32_and_zero_receiver_broadcast_works() {
        let hub = SubscriptionHub::new();
        // Publish 40 empty-entry batches with 0 ShredStream subscribers (zero Arc alloc path).
        let empty_entries = 0u64.to_le_bytes().to_vec();
        for i in 0..40u64 {
            hub.publish_shred_entries(
                1_000 + i,
                999 + i,
                0,
                0,
                if i % 2 == 0 { 0b011 } else { 0b010 },
                1_000_000,
                1_250_000,
                empty_entries.clone(),
            );
        }
        let snap = hub.shred_stats_snapshot();
        assert_eq!(snap.total_batches, 40);
        assert_eq!(snap.fec_recovered_batches, 20);
        assert_eq!(snap.latest_slot, 1_039);
        assert_eq!(snap.recent_batches.len(), 32);
        assert_eq!(snap.recent_batches[0].slot, 1_039); // newest first
        assert_eq!(snap.recent_batches[31].slot, 1_008);

        // With an active receiver, broadcast delivers the exact ShredEntryEvent.
        let mut rx = hub.subscribe_shreds();
        hub.publish_shred_entries(1_040, 1_039, 1, 2, 0b111, 2_000_000, 2_100_000, vec![0; 8]);
        let ev = rx.try_recv().unwrap();
        assert_eq!(ev.slot, 1_040);
        assert_eq!(ev.from_set, 1);
        assert_eq!(ev.to_set, 2);
        assert_eq!(ev.flags, 0b111);
    }

    #[test]
    fn tdd_4b_4c_unknown_spec_tx_never_emits_spec_execution_failed_or_ws_grpc_events() {
        use crate::spec_shm::{decode_spec_frame, SpecFrame, BSPEC_KIND_DELTA, BSPEC_MAGIC_BYTES, BSPEC_VERSION};

        let hub = SubscriptionHub::new();
        let (c_proc, mut rx_proc) = hub.register_client().unwrap();
        let sig_unknown = [0x91u8; 64];

        let _p_sig = hub
            .subscribe_signature_with_commitment(c_proc, sig_unknown, Commitment::Processed)
            .unwrap();
        let _p_logs = hub
            .subscribe_logs_with_commitment(c_proc, LogsFilter::All, Commitment::Processed)
            .unwrap();
        let mut spec_rx = hub.subscribe_spec();
        let mut grpc_rx = hub.subscribe_grpc();

        // Build raw BSPEC v1 frame with status byte 0 (Unknown — unexecuted / unsure).
        let mut wire = Vec::new();
        wire.extend_from_slice(BSPEC_MAGIC_BYTES);
        wire.push(BSPEC_VERSION);
        wire.push(BSPEC_KIND_DELTA);
        wire.extend_from_slice(&888_001u64.to_le_bytes());
        wire.extend_from_slice(&888_000u64.to_le_bytes());
        wire.extend_from_slice(&0u32.to_le_bytes());
        wire.push(0);
        wire.extend_from_slice(&1_000u64.to_le_bytes());
        wire.extend_from_slice(&1_500u64.to_le_bytes());
        wire.extend_from_slice(&1u32.to_le_bytes()); // 1 tx
        wire.extend_from_slice(&sig_unknown);
        wire.push(0); // status = 0 = Unknown
        wire.extend_from_slice(&0u64.to_le_bytes());
        let log_b = b"Program log: partial";
        wire.extend_from_slice(&(log_b.len() as u32).to_le_bytes());
        wire.extend_from_slice(log_b);
        wire.extend_from_slice(&0u32.to_le_bytes()); // 0 accounts

        let SpecFrame::Delta(delta) = decode_spec_frame(&wire).unwrap() else {
            panic!("expected SpecFrame::Delta");
        };
        hub.publish_spec_delta(&delta);

        // 1. bloodSpecSubscribe summary MUST NOT fabricate "SpecExecutionFailed"!
        let spec_ev = spec_rx.try_recv().expect("spec event");
        let spec_json = serde_json::to_string(&*spec_ev).unwrap();
        assert!(
            !spec_json.contains("SpecExecutionFailed"),
            "MUST NEVER synthesize SpecExecutionFailed for Unknown tx, got: {spec_json}"
        );

        // 2. Processed WS logsSubscribe & signatureSubscribe MUST receive ZERO frames for Unknown tx!
        assert!(
            rx_proc.try_recv().is_err(),
            "Unknown spec tx must NEVER fire logsNotification or signatureNotification"
        );

        // 3. The gRPC streams hear of no transaction here.
        assert!(grpc_rx.try_recv().is_err());

        // 4. Genuine Failed(Some(real_err)) DOES emit real error string (never SpecExecutionFailed)!
        let sig_fail = [0x92u8; 64];
        let fail_sub = hub
            .subscribe_signature_with_commitment(c_proc, sig_fail, Commitment::Processed)
            .unwrap();
        let mut wire_fail = Vec::new();
        wire_fail.extend_from_slice(BSPEC_MAGIC_BYTES);
        wire_fail.push(BSPEC_VERSION);
        wire_fail.push(BSPEC_KIND_DELTA);
        wire_fail.extend_from_slice(&888_002u64.to_le_bytes());
        wire_fail.extend_from_slice(&888_001u64.to_le_bytes());
        wire_fail.extend_from_slice(&0u32.to_le_bytes());
        wire_fail.push(0);
        wire_fail.extend_from_slice(&1_000u64.to_le_bytes());
        wire_fail.extend_from_slice(&1_500u64.to_le_bytes());
        wire_fail.extend_from_slice(&1u32.to_le_bytes());
        wire_fail.extend_from_slice(&sig_fail);
        wire_fail.push(2); // status = 2 = Failed
        wire_fail.extend_from_slice(&600u64.to_le_bytes());
        let fail_logs = b"Program 11111111111111111111111111111111 invoke [1]\nProgram 11111111111111111111111111111111 failed: custom program error: 0x2a";
        wire_fail.extend_from_slice(&(fail_logs.len() as u32).to_le_bytes());
        wire_fail.extend_from_slice(fail_logs);
        wire_fail.extend_from_slice(&0u32.to_le_bytes());

        let SpecFrame::Delta(delta_fail) = decode_spec_frame(&wire_fail).unwrap() else {
            panic!("expected SpecFrame::Delta");
        };
        hub.publish_accounts(&[LiveAccountChange::at([0xAB; 32], 888_001, None)]);
        hub.publish_spec_delta(&delta_fail);
        let mut got_sig = false;
        let mut got_logs = false;
        while let Ok(raw) = rx_proc.try_recv() {
            let v: Value = serde_json::from_str(&raw).unwrap();
            if v["method"] == "signatureNotification" {
                assert_eq!(v["params"]["subscription"], fail_sub);
                assert_eq!(v["params"]["result"]["value"]["err"], "custom program error: 0x2a");
                got_sig = true;
            } else if v["method"] == "logsNotification" {
                assert_eq!(v["params"]["result"]["value"]["err"], "custom program error: 0x2a");
                got_logs = true;
            }
        }
        assert!(got_sig && got_logs, "real Failed(Some(err)) must emit real error on WS");
    }

    #[test]
    fn tdd_4f_root_and_vote_subscriptions_deliver_monotonic_root_and_parsed_votes() {
        let hub = SubscriptionHub::new();
        let (c1, mut rx1) = hub.register_client().unwrap();
        let root_sub = hub.subscribe_root(c1).unwrap();
        let vote_sub = hub.subscribe_vote(c1).unwrap();
        assert!(hub.has_vote_subs());

        // 1. Confirmed block 500 advances root to 468.
        hub.publish_block(&make_block(500), &[]);
        let m1 = parse_frame(&mut rx1);
        assert_eq!(m1["method"], "rootNotification");
        assert_eq!(m1["params"]["subscription"], root_sub);
        assert_eq!(m1["params"]["result"], 468u64);

        // Regressive or duplicate block (499, 500) must NOT re-emit rootNotification!
        hub.publish_block(&make_block(499), &[]);
        hub.publish_block(&make_block(500), &[]);
        assert!(rx1.try_recv().is_err());

        // Explicit finalized root advance (e.g., Votor) advances monotonically to 500.
        hub.publish_root(500);
        let m2 = parse_frame(&mut rx1);
        assert_eq!(m2["method"], "rootNotification");
        assert_eq!(m2["params"]["result"], 500u64);

        // Subsequent block 505 (rooted 473 <= 500) must NOT regress root!
        hub.publish_block(&make_block(505), &[]);
        assert!(rx1.try_recv().is_err());

        // The votes for 505 finalize 503 with it: each block is told, in order, and none twice.
        hub.publish_block(&make_block(503), &[]);
        hub.publish_block(&make_block(505), &[]);
        hub.publish_block(&make_block(506), &[]);
        hub.publish_final(505);
        hub.publish_final(505);
        for block in [503u64, 505] {
            assert_eq!(parse_frame(&mut rx1)["params"]["result"], block);
        }
        assert!(rx1.try_recv().is_err());

        // 2. Real Solana TowerSync (opcode 14) wire vote transaction parses & notifies accurately!
        let vote_acct = [0x51u8; 32];
        let payer = [0x52u8; 32];
        let vote_hash = [0x7Au8; 32];
        let block_id = [0x8Bu8; 32];
        let sig = [0x9Cu8; 64];

        let mut ix_data = Vec::new();
        ix_data.extend_from_slice(&14u32.to_le_bytes()); // TowerSync
        ix_data.extend_from_slice(&2u64.to_le_bytes()); // 2 lockouts
        ix_data.extend_from_slice(&500u64.to_le_bytes());
        ix_data.extend_from_slice(&2u32.to_le_bytes());
        ix_data.extend_from_slice(&501u64.to_le_bytes());
        ix_data.extend_from_slice(&1u32.to_le_bytes());
        ix_data.push(1); // Some(root)
        ix_data.extend_from_slice(&468u64.to_le_bytes());
        ix_data.extend_from_slice(&vote_hash);
        ix_data.push(1); // Some(timestamp)
        ix_data.extend_from_slice(&1_760_000_501i64.to_le_bytes());
        ix_data.extend_from_slice(&block_id);

        let mut raw_vote_tx = Vec::new();
        raw_vote_tx.push(1); // 1 sig
        raw_vote_tx.extend_from_slice(&sig);
        raw_vote_tx.extend_from_slice(&[1, 0, 1]); // header
        raw_vote_tx.push(3); // 3 static keys
        raw_vote_tx.extend_from_slice(&payer);
        raw_vote_tx.extend_from_slice(&vote_acct);
        raw_vote_tx.extend_from_slice(&VOTE_PROGRAM_ID);
        raw_vote_tx.extend_from_slice(&[0xEEu8; 32]); // blockhash
        raw_vote_tx.push(1); // 1 instruction
        raw_vote_tx.push(2); // VOTE_PROGRAM_ID
        raw_vote_tx.push(1); // 1 account: vote_acct
        raw_vote_tx.push(1);
        raw_vote_tx.push(ix_data.len() as u8);
        raw_vote_tx.extend_from_slice(&ix_data);

        hub.publish_votes_from_raw_txs(&[raw_vote_tx]);
        let mv = parse_frame(&mut rx1);
        assert_eq!(mv["method"], "voteNotification");
        assert_eq!(mv["params"]["subscription"], vote_sub);
        assert_eq!(mv["params"]["result"]["hash"], encode_pubkey(&vote_hash));
        assert_eq!(mv["params"]["result"]["slots"], json!([500u64, 501u64]));
        assert_eq!(mv["params"]["result"]["timestamp"], 1_760_000_501i64);
        assert_eq!(mv["params"]["result"]["signature"], encode_signature(&sig));
        assert_eq!(mv["params"]["result"]["votePubkey"], encode_pubkey(&vote_acct));

        // CompactUpdateVoteState (opcode 12) parser verification.
        let mut compact_ix = Vec::new();
        compact_ix.extend_from_slice(&12u32.to_le_bytes()); // CompactUpdateVoteState
        compact_ix.extend_from_slice(&1_000u64.to_le_bytes()); // root
        compact_ix.push(2); // compact-u16 len = 2
        compact_ix.push(5); // delta +5 => 1005
        compact_ix.push(2); // conf = 2
        compact_ix.push(3); // delta +3 => 1008
        compact_ix.push(1); // conf = 1
        compact_ix.extend_from_slice(&vote_hash);
        compact_ix.push(0); // timestamp = None
        let parsed_compact = parse_vote_instruction_event(sig, vote_acct, &compact_ix).unwrap();
        assert_eq!(parsed_compact.slots, vec![1_005, 1_008]);
        assert_eq!(parsed_compact.timestamp, None);

        assert!(hub.unsubscribe(c1, root_sub));
        assert!(hub.unsubscribe(c1, vote_sub));
        assert!(!hub.has_vote_subs());
    }
}
