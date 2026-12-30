//! Native single-hop Solana JSON-RPC 2.0 + DAS + Priority Fee + QUIC/Jito server.
//!
//! Runs directly inside `blood-state` on Amsterdam bare metal, eliminating the
//! transatlantic double-hop so browsers and trading bots read local NVMe RocksDB
//! state, in-process `ScheduleManager` / `JitoRelay`, and localhost Blood Node /
//! Blood SVM with zero external RPC calls (`X-Blood-Rpc-Calls: 0`).

use crate::db::{CachedOwnerToken, StateDb, SYSVAR_STAKE_HISTORY_ID};
use crate::events::{FeeOracleSnapshot, SubscriptionHub};
use crate::jito::{JitoRelay, JitoRpcError, JITO_TIP_ACCOUNTS};
use crate::manifest::decode_bank_inflation_json;
use crate::proof::{
    build_epoch_validators_json, build_tier1_block_proof_json, build_tier2_account_proof_json,
    build_unanchored_block_fallback_json, decode_hex, ProofSigner, L1_BOUNDARY_NOTE,
    PROOF_TIER_ATTESTATION, PROOF_TIER_L1, PROOF_TIER_ZK,
};
use crate::schedule::{
    aggregate_vote_stakes, compute_epoch_leader_schedule_with_first_slot,
    compute_vote_keyed_leader_schedule, parse_stake_delegation, parse_stake_history,
    stake_activating_and_deactivating, ScheduleManager, NEW_WARMUP_COOLDOWN_RATE_EPOCH,
    NUM_CONSECUTIVE_LEADER_SLOTS, SIMD_0180_ACTIVATION_EPOCH,
};
use crate::solana::{
    parse_transaction, parse_v1_transaction, rent_exempt_minimum, MAX_LEGACY_TX_BYTES,
    MAX_V1_TX_BYTES, TX_V1_PREFIX,
};
use crate::types::{
    decode_base58_32, decode_pubkey, decode_signature, encode_pubkey, encode_signature,
    parse_token_account_meta, SnapshotProgress, StoredAccount, SPL_TOKEN_PROGRAM_ID,
    SYSTEM_PROGRAM_ID, TOKEN_2022_PROGRAM_ID, TOKEN_PROGRAM_TAG_2022, TOKEN_PROGRAM_TAG_SPL,
    VOTE_PROGRAM_ID,
};
use crate::zk::{
    bn254_pairing_check_be, decode_crypto_bytes, format_compressed_account_json,
    verify_groth16_bn254_raw, Groth16VerifyOutcome, ZkWatcher,
};
use arc_swap::{ArcSwap, ArcSwapOption};
use axum::body::{Body, Bytes};
use axum::extract::{Query, State};
use axum::http::{header, HeaderMap, HeaderName, HeaderValue, StatusCode};
use axum::response::Response;
use base64::Engine as _;
use futures_util::future::join_all;
use parking_lot::Mutex as ParkingMutex;
use reqwest::redirect::Policy;
use reqwest::Client;
use serde::Deserialize;
use serde_json::value::RawValue;
use serde_json::{json, Map, Value};
use std::cell::RefCell;
use std::collections::{HashMap, HashSet, VecDeque};
use std::io::{Cursor, Write as _};
use std::net::IpAddr;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::sync::RwLock;
use tracing::{debug, warn};

const RPC_API_VERSION: &str = "2.2.0";
const BLOOD_SOLANA_CORE_VERSION: &str = "blood-client-0.0.23";
const RPC_PUBLIC_ENDPOINT: &str = "https://rpc.bloodclient.app";
const WS_PUBLIC_ENDPOINT: &str = "wss://rpc.bloodclient.app";

const SPL_TOKEN_PROGRAM_STR: &str = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
const TOKEN_2022_PROGRAM_STR: &str = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb";
const MAINNET_GENESIS_HASH: &str = "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d";

const ZSTD_MIN_RESPONSE_BYTES: usize = 1_024;
const ZSTD_COMPRESSION_LEVEL: i32 = 1;

const MAX_BATCH_SIZE: usize = 100;
const MAX_RPC_BODY_BYTES: usize = 2_097_152;
const MAX_TX_BYTES: usize = MAX_LEGACY_TX_BYTES;
const MAX_SLOT_LEADERS_LIMIT: u64 = 5_000;
const MAX_GET_BLOCKS_RANGE: u64 = 500_000;
const MAX_ACCOUNTS_BATCH: usize = 100;
const MAX_STATUSES_BATCH: usize = 256;
const MAX_SIGS_LIMIT: usize = 1_000;
const MAX_TOKENS_LIMIT: usize = 500;
const MAX_BUNDLE_TXS: usize = 5;
const MAX_BUNDLE_STATUS_IDS: usize = 5;
const MAX_FEE_ACCOUNTS: usize = 128;
const MAX_BASE58_ACCOUNT_LEN: usize = 128;
const MAX_TRACKED_BUNDLES: usize = 1_000;
const SPL_TOKEN_ACCOUNT_RENT_LAMPORTS: u64 = 2_039_280;
const SPL_TOKEN_ACCOUNT_SPACE: usize = 165;

const NODE_HTTP_TIMEOUT: Duration = Duration::from_millis(2_500);
const NODE_CONNECT_TIMEOUT: Duration = Duration::from_millis(1_000);
const FINALIZED_SLOT_LAG: u64 = 32;
const DEFAULT_LAMPORTS_PER_SIGNATURE: u64 = 5_000;
const STAKE_MINIMUM_DELEGATION_LAMPORTS: u64 = 1_000_000_000;
const STAKE_PROGRAM_ID: [u8; 32] =
    decode_base58_32("Stake11111111111111111111111111111111111111");
const FEATURE_PROGRAM_ID: [u8; 32] =
    decode_base58_32("Feature111111111111111111111111111111111111");
const FULL_INFLATION_MAINNET_CERTUSONE_ENABLE: [u8; 32] =
    decode_base58_32("7XRJcS5Ud5vxGB54JbK9N2vBZVwnwdBNeJW1ibRgD9gx");
const FULL_INFLATION_DEVNET_TESTNET: [u8; 32] =
    decode_base58_32("DT4n6ABDqs6w4bnfwrXT9rsprcPf6cdDga1egctaPkLC");
const PICO_INFLATION_FEATURE: [u8; 32] =
    decode_base58_32("4RWNif6C2WCNiKVW7otP4G7dkmkHGyKQWRpuZ1pxKU5m");
/// SIMD-0525 ("Reduce Slot Time to 200ms") staged feature gates and exact wall-clock `slots_per_year`
/// matching `anza-xyz/agave` (`SECONDS_PER_YEAR = 365.242199 * 86_400.0 = 31_556_925.9936`).
const BASELINE_400MS_SLOTS_PER_YEAR: f64 = 31_556_925.9936 / 0.400;
const SIMD_0525_SLOT_TIME_FEATURES: [([u8; 32], f64); 4] = [
    (
        decode_base58_32("iBRL5RuWhw4yqaAZu96RUULHckHTZAoe2b77qaV38JZ"),
        31_556_925.9936 / 0.350,
    ),
    (
        decode_base58_32("iBRLL3k18HST852F1Mf3Lv83waTNQmmqvKDxvYGwQFL"),
        31_556_925.9936 / 0.300,
    ),
    (
        decode_base58_32("iBRLMc81UjRa8fn8A6eE8bJTnRbgQoPTynM51akENCV"),
        31_556_925.9936 / 0.250,
    ),
    (
        decode_base58_32("iBRLjhJnkmDZgNoZRDMW11d8ZV7HvsL3vAyRjZB5npW"),
        31_556_925.9936 / 0.200,
    ),
];
const LIVE_CACHE_TTL: Duration = Duration::from_millis(250);
const BLOCKHASH_CACHE_TTL: Duration = Duration::from_millis(250);
const FEES_CACHE_TTL: Duration = Duration::from_millis(350);
const EPOCH_CACHE_TTL: Duration = Duration::from_millis(500);
const WARM_REFRESH_LIVE_INTERVAL: Duration = Duration::from_millis(150);
const WARM_REFRESH_BLOCKHASH_INTERVAL: Duration = Duration::from_millis(150);
const WARM_REFRESH_EPOCH_INTERVAL: Duration = Duration::from_millis(300);
const WARM_REFRESH_FEES_INTERVAL: Duration = Duration::from_millis(250);
const WARM_REFRESH_TIMEOUT: Duration = Duration::from_millis(1_000);
const SWR_STALE_WINDOW: Duration = Duration::from_secs(4);
const SWR_CRITICAL_STALE_WINDOW: Duration = Duration::from_secs(5);
const SCHEDULE_TEMPLATE_TTL: Duration = Duration::from_millis(500);

/// Precomputed powers of 10 for zero-allocation `uiAmount` float conversion.
const POW10_F64: [f64; 20] = [
    1e0, 1e1, 1e2, 1e3, 1e4, 1e5, 1e6, 1e7, 1e8, 1e9, 1e10, 1e11, 1e12, 1e13, 1e14, 1e15, 1e16,
    1e17, 1e18, 1e19,
];

/// Compile-time decoded 32-byte pubkeys for all 8 official mainnet Jito tip accounts
/// used by zero-allocation auto-tip detection in `sendTransaction`.
const JITO_TIP_PUBKEYS: [[u8; 32]; 8] = [
    decode_base58_32(JITO_TIP_ACCOUNTS[0]),
    decode_base58_32(JITO_TIP_ACCOUNTS[1]),
    decode_base58_32(JITO_TIP_ACCOUNTS[2]),
    decode_base58_32(JITO_TIP_ACCOUNTS[3]),
    decode_base58_32(JITO_TIP_ACCOUNTS[4]),
    decode_base58_32(JITO_TIP_ACCOUNTS[5]),
    decode_base58_32(JITO_TIP_ACCOUNTS[6]),
    decode_base58_32(JITO_TIP_ACCOUNTS[7]),
];

const SVM_STALE_MEMO_SHARDS: usize = 64;
const SVM_STALE_MEMO_SHARD_MASK: usize = SVM_STALE_MEMO_SHARDS - 1;
const SVM_STALE_MEMO_MAX_PER_SHARD: usize = 256;

const ERR_PARSE_ERROR: i64 = -32700;
const ERR_INVALID_REQUEST: i64 = -32600;
const ERR_METHOD_NOT_FOUND: i64 = -32601;
const ERR_INVALID_PARAMS: i64 = -32602;
const ERR_INTERNAL_ERROR: i64 = -32603;
const ERR_SERVER_ERROR: i64 = -32000;
const ERR_SEND_ERROR: i64 = -32002;
const ERR_RATE_LIMITED: i64 = -32005;
const ERR_NO_SNAPSHOT: i64 = -32008;
const ERR_ACCOUNT_STALE: i64 = -32016;

const ACCOUNT_STALE_ERROR_MSG: &str = "account state stale pending full SVM replay";
const UNVERIFIED_TX_ERROR_MSG: &str =
    "unverified transaction execution status pending full SVM replay";
const GPA_TRUNCATED_ERROR_MSG: &str = "getProgramAccounts response exceeded cap; use getProgramAccountsV2 with cursor pagination or add dataSize/memcmp filters";

const SUPPORTED_METHODS: &[&str] = &[
    "getHealth",
    "getVersion",
    "getGenesisHash",
    "getMinimumBalanceForRentExemption",
    "getSlot",
    "getSlotLeader",
    "getSlotLeaders",
    "getLeaderSchedule",
    "getVoteAccounts",
    "getBlockHeight",
    "getEpochInfo",
    "getEpochSchedule",
    "getLatestBlockhash",
    "isBlockhashValid",
    "getFeeForMessage",
    "getTransactionCount",
    "getInflationGovernor",
    "getInflationRate",
    "getInflationReward",
    "getSupply",
    "getLargestAccounts",
    "getStakeMinimumDelegation",
    "getStakeActivation",
    "getClusterNodes",
    "getRecentPerformanceSamples",
    "getMaxRetransmitSlot",
    "getMaxShredInsertSlot",
    "getBlockCommitment",
    "getBlockProduction",
    "getBlocksWithLimit",
    "getIdentity",
    "minimumLedgerSlot",
    "getHighestSnapshotSlot",
    "getBalance",
    "getAccountInfo",
    "getMultipleAccounts",
    "getProgramAccounts",
    "getProgramAccountsV2",
    "getTokenAccountsByOwner",
    "getTokenAccountsByDelegate",
    "getTokenAccountBalance",
    "getTokenSupply",
    "getTokenLargestAccounts",
    "getSignaturesForAddress",
    "getSignatureStatuses",
    "getTransaction",
    "getBlock",
    "getBlockTime",
    "getBlocks",
    "getFirstAvailableBlock",
    "getPriorityFeeEstimate",
    "getRecentPrioritizationFees",
    "sendTransaction",
    "simulateTransaction",
    "sendBundle",
    "sendJitoTransaction",
    "simulateBundle",
    "getBundleStatuses",
    "getInflightBundleStatuses",
    "getTipAccounts",
    "getTipFloor",
    "getAsset",
    "getAssetsByOwner",
    "blood_getPriorityFees",
    "blood_getSchedule",
    "blood_getLive",
    "blood_getExplorerOverview",
    "blood_getFundingAncestry",
    "blood_getTerminalSpoofs",
    "blood_getProof",
    "blood_getEpochValidators",
    "getCompressedAccount",
    "getCompressedAccountProof",
    "blood_verifyGroth16",
];

/// Read-only allowlist accepted on HTTP/3 0-RTT idempotent `GET /rpc?m=<method>`.
const READ_ONLY_GET_RPC_METHODS: &[&str] = &[
    "getHealth",
    "getVersion",
    "getGenesisHash",
    "getMinimumBalanceForRentExemption",
    "getSlot",
    "getSlotLeader",
    "getSlotLeaders",
    "getLeaderSchedule",
    "getVoteAccounts",
    "getBlockHeight",
    "getEpochInfo",
    "getEpochSchedule",
    "getLatestBlockhash",
    "isBlockhashValid",
    "getFeeForMessage",
    "getTransactionCount",
    "getInflationGovernor",
    "getInflationRate",
    "getInflationReward",
    "getSupply",
    "getLargestAccounts",
    "getStakeMinimumDelegation",
    "getStakeActivation",
    "getClusterNodes",
    "getRecentPerformanceSamples",
    "getMaxRetransmitSlot",
    "getMaxShredInsertSlot",
    "getBlockCommitment",
    "getBlockProduction",
    "getBlocksWithLimit",
    "getIdentity",
    "minimumLedgerSlot",
    "getHighestSnapshotSlot",
    "getBalance",
    "getAccountInfo",
    "getMultipleAccounts",
    "getProgramAccounts",
    "getProgramAccountsV2",
    "getTokenAccountsByOwner",
    "getTokenAccountsByDelegate",
    "getTokenAccountBalance",
    "getTokenSupply",
    "getTokenLargestAccounts",
    "getSignaturesForAddress",
    "getSignatureStatuses",
    "getTransaction",
    "getBlock",
    "getBlockTime",
    "getBlocks",
    "getFirstAvailableBlock",
    "getPriorityFeeEstimate",
    "getRecentPrioritizationFees",
    "simulateTransaction",
    "simulateBundle",
    "getBundleStatuses",
    "getInflightBundleStatuses",
    "getTipAccounts",
    "getTipFloor",
    "getAsset",
    "getAssetsByOwner",
    "blood_getPriorityFees",
    "blood_getSchedule",
    "blood_getLive",
    "blood_getExplorerOverview",
    "blood_getFundingAncestry",
    "blood_getTerminalSpoofs",
    "blood_getProof",
    "blood_getEpochValidators",
    "getCompressedAccount",
    "getCompressedAccountProof",
    "blood_verifyGroth16",
];

/// Mutating write methods that MUST be rejected with HTTP 405 on `GET /rpc?m=...`.
const WRITE_RPC_METHODS: &[&str] = &["sendTransaction", "sendBundle", "sendJitoTransaction"];

const WS_SUBSCRIPTIONS: &[&str] = &[
    "slotSubscribe",
    "blockSubscribe",
    "signatureSubscribe",
    "accountSubscribe",
    "logsSubscribe",
    "programSubscribe",
    "bloodStateSubscribe",
];

thread_local! {
    static ZSTD_COMPRESSOR: RefCell<Option<zstd::bulk::Compressor<'static>>> =
        RefCell::new(zstd::bulk::Compressor::new(ZSTD_COMPRESSION_LEVEL).ok());
}

#[inline]
pub(crate) fn accepts_zstd(headers: &HeaderMap) -> bool {
    headers
        .get(header::ACCEPT_ENCODING)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|enc| {
            enc.split(',').any(|part| {
                let mut segs = part.split(';');
                let token = segs.next().unwrap_or("").trim();
                if !token.eq_ignore_ascii_case("zstd") {
                    return false;
                }
                for param in segs {
                    let p = param.trim();
                    if let Some(q) = p.strip_prefix("q=").or_else(|| p.strip_prefix("Q=")) {
                        if let Ok(val) = q.trim().parse::<f32>() {
                            if val <= 0.0 {
                                return false;
                            }
                        }
                    }
                }
                true
            })
        })
}

fn compress_zstd_tls(input: &[u8]) -> Option<Vec<u8>> {
    ZSTD_COMPRESSOR.with(|cell| {
        let mut borrow = cell.borrow_mut();
        let comp = borrow.as_mut()?;
        comp.compress(input).ok()
    })
}

// ---------------------------------------------------------------------------
// Internal Cache, Pre-Baked ArcSwap Templates, 64-Shard GCRA Limiter, Bundle Tracker
// ---------------------------------------------------------------------------

struct CachedJson {
    value: Arc<Value>,
    fetched_at: Instant,
    expires_at: Instant,
}

struct SwrCacheSlot {
    entry: RwLock<Option<CachedJson>>,
    revalidating: AtomicBool,
}

impl SwrCacheSlot {
    fn new() -> Arc<Self> {
        Arc::new(Self {
            entry: RwLock::new(None),
            revalidating: AtomicBool::new(false),
        })
    }

    async fn store(&self, value: Value, ttl: Duration) -> Arc<Value> {
        let arc = Arc::new(value);
        let now = Instant::now();
        let mut guard = self.entry.write().await;
        *guard = Some(CachedJson {
            value: Arc::clone(&arc),
            fetched_at: now,
            expires_at: now + ttl,
        });
        arc
    }

    async fn peek_recent(&self, max_age: Duration) -> Option<Arc<Value>> {
        let guard = self.entry.read().await;
        let entry = guard.as_ref()?;
        if entry.fetched_at.elapsed() <= max_age {
            Some(Arc::clone(&entry.value))
        } else {
            None
        }
    }
}

struct RevalidateGuard(Arc<SwrCacheSlot>);

impl Drop for RevalidateGuard {
    fn drop(&mut self) {
        self.0.revalidating.store(false, Ordering::Release);
    }
}

#[derive(Clone)]
struct HotTemplate {
    result_json: Arc<[u8]>,
    source: &'static str,
    updated_at: Option<Instant>,
}

impl HotTemplate {
    fn static_bytes(bytes: &[u8], source: &'static str) -> Self {
        Self {
            result_json: Arc::from(bytes),
            source,
            updated_at: None,
        }
    }

    fn dynamic_value(val: &Value, source: &'static str) -> Option<Self> {
        let bytes = serde_json::to_vec(val).ok()?;
        Some(Self {
            result_json: Arc::from(bytes.into_boxed_slice()),
            source,
            updated_at: Some(Instant::now()),
        })
    }

    #[inline]
    fn is_fresh(&self, max_age: Duration) -> bool {
        match self.updated_at {
            None => true,
            Some(ts) => ts.elapsed() <= max_age,
        }
    }
}

#[derive(Clone)]
struct HotTemplates {
    health: HotTemplate,
    version: HotTemplate,
    genesis_hash: HotTemplate,
    tip_accounts: HotTemplate,
    latest_blockhash: Option<HotTemplate>,
    epoch_info: Option<HotTemplate>,
    block_height: Option<HotTemplate>,
    priority_fee_estimate: Option<HotTemplate>,
    priority_fees_full: Option<HotTemplate>,
    fee_oracle_slot: u64,
    schedule: Option<HotTemplate>,
    live: Option<HotTemplate>,
    overview: Option<HotTemplate>,
    last_live_slot: u64,
    last_block_height: u64,
    last_blockhash: Option<String>,
    last_valid_block_height: u64,
    last_leader_region: Option<String>,
    last_fee_tiers: Option<[u64; 7]>,
    last_fee_samples: u64,
    last_published_state: (u64, u64, u64),
}

impl HotTemplates {
    fn new() -> Self {
        let version_bytes = serde_json::to_vec(&json!({
            "solana-core": BLOOD_SOLANA_CORE_VERSION,
            "feature-set": 0,
            "blood-svm": true,
        }))
        .unwrap_or_else(|_| b"{}".to_vec());
        let tips_bytes = serde_json::to_vec(&JITO_TIP_ACCOUNTS).unwrap_or_else(|_| b"[]".to_vec());
        let genesis_bytes =
            serde_json::to_vec(&MAINNET_GENESIS_HASH).unwrap_or_else(|_| b"\"\"".to_vec());
        Self {
            health: HotTemplate::static_bytes(br#""ok""#, "blood-node"),
            version: HotTemplate::static_bytes(&version_bytes, "blood-node"),
            genesis_hash: HotTemplate::static_bytes(&genesis_bytes, "blood-state"),
            tip_accounts: HotTemplate::static_bytes(&tips_bytes, "blood-jito"),
            latest_blockhash: None,
            epoch_info: None,
            block_height: None,
            priority_fee_estimate: None,
            priority_fees_full: None,
            fee_oracle_slot: 0,
            schedule: None,
            live: None,
            overview: None,
            last_live_slot: 0,
            last_block_height: 0,
            last_blockhash: None,
            last_valid_block_height: 0,
            last_leader_region: None,
            last_fee_tiers: None,
            last_fee_samples: 0,
            last_published_state: (0, 0, 0),
        }
    }
}

struct BundleTracker {
    order: VecDeque<String>,
    by_id: HashMap<String, Vec<String>>,
}

impl BundleTracker {
    fn new() -> Self {
        Self {
            order: VecDeque::new(),
            by_id: HashMap::new(),
        }
    }

    fn track(&mut self, bundle_id: &str, signatures: Vec<String>) {
        if signatures.is_empty() {
            return;
        }
        let key = bundle_id.to_ascii_lowercase();
        if !self.by_id.contains_key(&key) {
            while self.by_id.len() >= MAX_TRACKED_BUNDLES {
                if let Some(oldest) = self.order.pop_front() {
                    self.by_id.remove(&oldest);
                } else {
                    break;
                }
            }
            self.order.push_back(key.clone());
        }
        self.by_id.insert(key, signatures);
    }

    fn get(&self, bundle_id: &str) -> Option<Vec<String>> {
        self.by_id.get(&bundle_id.to_ascii_lowercase()).cloned()
    }
}

#[inline]
fn svm_stale_shard_index(key: &[u8; 32]) -> usize {
    let mixed = (key[0] as usize)
        ^ ((key[7] as usize).wrapping_mul(31))
        ^ ((key[15] as usize).wrapping_mul(131))
        ^ ((key[23] as usize).wrapping_mul(197))
        ^ ((key[31] as usize).wrapping_mul(257));
    mixed & SVM_STALE_MEMO_SHARD_MASK
}

/// 64-shard bounded per-slot memoization table recording `(pubkey -> indexed_slot)` when
/// localhost `blood-svm` returned `stale || !sure || !known`. Eliminates repeated ~1.28 ms
/// localhost SVM HTTP hops for already-checked stale accounts within the same indexed slot.
struct SvmStaleMemo {
    shards: Box<[ParkingMutex<HashMap<[u8; 32], u64>>; SVM_STALE_MEMO_SHARDS]>,
}

impl SvmStaleMemo {
    fn new() -> Self {
        let vec: Vec<ParkingMutex<HashMap<[u8; 32], u64>>> = (0..SVM_STALE_MEMO_SHARDS)
            .map(|_| ParkingMutex::new(HashMap::with_capacity(16)))
            .collect();
        let shards: Box<[ParkingMutex<HashMap<[u8; 32], u64>>; SVM_STALE_MEMO_SHARDS]> = vec
            .into_boxed_slice()
            .try_into()
            .unwrap_or_else(|_| unreachable!("exact SvmStaleMemo shard count"));
        Self { shards }
    }

    #[inline]
    fn is_checked_at(&self, key: &[u8; 32], indexed_slot: u64) -> bool {
        let shard = self.shards[svm_stale_shard_index(key)].lock();
        shard
            .get(key)
            .is_some_and(|&checked_slot| checked_slot >= indexed_slot)
    }

    #[inline]
    fn record(&self, key: [u8; 32], indexed_slot: u64) {
        let mut shard = self.shards[svm_stale_shard_index(&key)].lock();
        if !shard.contains_key(&key) && shard.len() >= SVM_STALE_MEMO_MAX_PER_SHARD {
            shard.retain(|_, &mut s| s >= indexed_slot);
            if shard.len() >= SVM_STALE_MEMO_MAX_PER_SHARD {
                shard.clear();
            }
        }
        shard
            .entry(key)
            .and_modify(|s| {
                if indexed_slot > *s {
                    *s = indexed_slot;
                }
            })
            .or_insert(indexed_slot);
    }

    #[inline]
    fn remove(&self, key: &[u8; 32]) {
        let mut shard = self.shards[svm_stale_shard_index(key)].lock();
        shard.remove(key);
    }
}

#[derive(Deserialize)]
struct BorrowedRpcRequest<'a> {
    jsonrpc: Option<&'a str>,
    #[serde(borrow)]
    id: Option<&'a RawValue>,
    method: Option<&'a str>,
    #[serde(borrow)]
    params: Option<&'a RawValue>,
}

// ---------------------------------------------------------------------------
// Public RpcEngine & Locked Axum Entrypoints
// ---------------------------------------------------------------------------

/// Native single-hop JSON-RPC 2.0 execution engine backed by RocksDB NVMe,
/// in-process `ScheduleManager` / `JitoRelay` / `FeeOracle`, pre-baked `ArcSwap`
/// templates, zero-DOM token streaming, and localhost Blood Node / SVM.
pub struct RpcEngine {
    db: Arc<StateDb>,
    jito: Arc<JitoRelay>,
    schedule: Arc<ScheduleManager>,
    hub: Arc<ArcSwapOption<SubscriptionHub>>,
    zk: Arc<ArcSwapOption<ZkWatcher>>,
    proof_signer: Arc<ProofSigner>,
    node_url: String,
    send_key: String,
    client: Client,
    live_cache: Arc<SwrCacheSlot>,
    blockhash_cache: Arc<SwrCacheSlot>,
    fees_cache: Arc<SwrCacheSlot>,
    epoch_cache: Arc<SwrCacheSlot>,
    overview_cache: Arc<SwrCacheSlot>,
    alpenglow_cache: Arc<SwrCacheSlot>,
    votor_finalized_slot: AtomicU64,
    templates: Arc<ArcSwap<HotTemplates>>,
    warm_refreshers: Vec<tokio::task::JoinHandle<()>>,
    tracked_bundles: Mutex<BundleTracker>,
    svm_stale_memo: SvmStaleMemo,
}

impl Drop for RpcEngine {
    fn drop(&mut self) {
        for handle in self.warm_refreshers.drain(..) {
            handle.abort();
        }
    }
}

fn fnv1a_hash_str(s: &str) -> u64 {
    let mut h: u64 = 0xcbf29ce484222325;
    for &b in s.as_bytes() {
        h ^= b as u64;
        h = h.wrapping_mul(0x100000001b3);
    }
    h
}

fn build_latest_blockhash_result(
    bh: &Value,
    epoch_opt: Option<&Value>,
    fallback_slot: u64,
) -> Option<(Value, u64, String, u64)> {
    let blockhash = bh
        .get("blockhash")
        .and_then(Value::as_str)
        .filter(|s| decode_pubkey(s).is_some())?;
    let slot = json_u64_any(bh, &["slot"]).unwrap_or(fallback_slot);
    let left = json_u64_any(bh, &["left"]).unwrap_or(150);
    let fallback_last_valid = json_u64_any(
        bh,
        &["valid_until_slot", "validUntilSlot", "lastValidBlockHeight"],
    )
    .unwrap_or_else(|| slot.saturating_add(left));

    let last_valid_block_height = epoch_opt
        .filter(|ep| ep.get("anchored").and_then(Value::as_bool) == Some(true))
        .and_then(|ep| json_u64_any(ep, &["blockHeight", "block_height"]))
        .map(|h| h.saturating_add(left))
        .unwrap_or(fallback_last_valid);

    let val = json!({
        "context": {
            "apiVersion": RPC_API_VERSION,
            "slot": slot,
        },
        "value": {
            "blockhash": blockhash,
            "lastValidBlockHeight": last_valid_block_height,
        }
    });
    Some((val, slot, blockhash.to_string(), last_valid_block_height))
}

fn build_epoch_info_result(epoch: &Value) -> Option<(Value, u64)> {
    if epoch.get("anchored").and_then(Value::as_bool) != Some(true) {
        return None;
    }
    let (Some(slot), Some(block_height), Some(ep), Some(slot_index)) = (
        json_u64_any(epoch, &["slot", "absoluteSlot"]),
        json_u64_any(epoch, &["blockHeight", "block_height"]),
        json_u64_any(epoch, &["epoch"]),
        json_u64_any(epoch, &["slotIndex", "slot_index"]),
    ) else {
        return None;
    };
    let slots_in_epoch = json_u64_any(epoch, &["slotsInEpoch", "slots_in_epoch"])
        .filter(|&v| v > 0)
        .unwrap_or(432_000);
    let tx_count = json_u64_any(epoch, &["transactionCount", "transaction_count"]);
    let val = json!({
        "absoluteSlot": slot,
        "blockHeight": block_height,
        "epoch": ep,
        "slotIndex": slot_index,
        "slotsInEpoch": slots_in_epoch,
        "transactionCount": tx_count,
    });
    Some((val, block_height))
}

fn normalize_jito_region_hint(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    let lower = trimmed.to_ascii_lowercase();
    let normalized = match lower.as_str() {
        "ams" | "amsterdam" => "amsterdam",
        "lon" | "lhr" | "london" => "london",
        "fra" | "frankfurt" => "frankfurt",
        "ny" | "nyc" | "ewr" | "new-york" | "new_york" | "newyork" => "ny",
        "tyo" | "nrt" | "hnd" | "tok" | "tokyo" => "tokyo",
        _ => return Some(lower),
    };
    Some(normalized.to_string())
}

fn parse_leader_region_hint(live: &Value) -> Option<String> {
    const KEYS: [&str; 5] = [
        "leaderRegion",
        "leader_region",
        "jitoRegion",
        "jito_region",
        "region",
    ];
    for container in [Some(live), live.get("prophet")] {
        let Some(obj) = container else {
            continue;
        };
        for key in KEYS {
            if let Some(s) = obj.get(key).and_then(Value::as_str) {
                if let Some(norm) = normalize_jito_region_hint(s) {
                    return Some(norm);
                }
            }
        }
    }
    None
}

fn build_blood_live_value(
    db: &StateDb,
    schedule: &ScheduleManager,
    tpl: &HotTemplates,
    raw_live: Option<&Value>,
    raw_overview: Option<&Value>,
) -> Value {
    let slot = db
        .indexed_slot()
        .max(db.snapshot_slot())
        .max(tpl.last_live_slot);
    let es = schedule.epoch_schedule();
    let epoch = es.get_epoch(slot);
    let slot_index = es.get_slot_index_in_epoch(slot);
    let slots_in_epoch = es.get_slots_in_epoch(epoch);
    let block_height = if tpl.last_block_height > 0 {
        tpl.last_block_height
    } else {
        slot
    };
    let sched_status = schedule.status();
    let fees_obj = match tpl.last_fee_tiers {
        Some([min, economy, standard, fast, turbo, ultra, max]) => json!({
            "min": min,
            "economy": economy,
            "standard": standard,
            "fast": fast,
            "turbo": turbo,
            "ultra": ultra,
            "max": max,
            "samples": tpl.last_fee_samples,
        }),
        None => Value::Null,
    };

    json!({
        "slot": slot,
        "blockHeight": block_height,
        "epoch": epoch,
        "slotIndex": slot_index,
        "slotsInEpoch": slots_in_epoch,
        "blockhash": tpl.last_blockhash,
        "lastValidBlockHeight": if tpl.last_valid_block_height > 0 { json!(tpl.last_valid_block_height) } else { Value::Null },
        "fees": fees_obj,
        "schedule": {
            "ready": sched_status.ready,
            "strict": sched_status.strict,
            "epoch": sched_status.epoch,
            "source": sched_status.source,
            "accuracyBps": sched_status.accuracy_bps,
        },
        "live": raw_live.cloned().unwrap_or(Value::Null),
        "overview": raw_overview.cloned().unwrap_or(Value::Null),
    })
}

fn maybe_publish_blood_state(
    hub_slot: &ArcSwapOption<SubscriptionHub>,
    db: &StateDb,
    schedule: &ScheduleManager,
    templates: &ArcSwap<HotTemplates>,
) {
    let Some(hub) = hub_slot.load_full() else {
        return;
    };
    let snap = templates.load();
    let slot = db
        .indexed_slot()
        .max(db.snapshot_slot())
        .max(snap.last_live_slot);
    let bh_hash = snap
        .last_blockhash
        .as_deref()
        .map(fnv1a_hash_str)
        .unwrap_or(0);
    let fee_p50 = snap.last_fee_tiers.map(|t| t[2]).unwrap_or(0);
    if slot == 0 && bh_hash == 0 && fee_p50 == 0 {
        return;
    }
    let key = (slot, bh_hash, fee_p50);
    if key == snap.last_published_state {
        return;
    }

    let sched = schedule.status();
    let fees_json = match snap.last_fee_tiers {
        Some([min, low, medium, high, very_high, ultra, max]) => json!({
            "min": min,
            "low": low,
            "medium": medium,
            "high": high,
            "veryHigh": very_high,
            "unsafeMax": ultra.max(max),
            "samples": snap.last_fee_samples,
        }),
        None => Value::Null,
    };
    let block_height = if snap.last_block_height > 0 {
        snap.last_block_height
    } else {
        slot
    };
    let delta = json!({
        "slot": slot,
        "blockHeight": block_height,
        "blockhash": snap.last_blockhash,
        "lastValidBlockHeight": if snap.last_valid_block_height > 0 { json!(snap.last_valid_block_height) } else { Value::Null },
        "fees": fees_json,
        "schedule": {
            "ready": sched.ready,
            "strict": sched.strict,
            "epoch": sched.epoch,
        },
    })
    .to_string();

    templates.rcu(|old| {
        let mut next = (**old).clone();
        next.last_published_state = key;
        next
    });
    hub.publish_blood_state(Arc::new(delta));
}

impl RpcEngine {
    /// Creates a new `RpcEngine` wired to local NVMe `StateDb`, in-process `JitoRelay`,
    /// in-process `ScheduleManager`, and localhost `node_url` (Blood Node + Blood SVM).
    pub fn new(
        db: Arc<StateDb>,
        jito: Arc<JitoRelay>,
        schedule: Arc<ScheduleManager>,
        node_url: String,
        send_key: String,
    ) -> Self {
        let client = Client::builder()
            .http1_only()
            .no_proxy()
            .connect_timeout(NODE_CONNECT_TIMEOUT)
            .timeout(NODE_HTTP_TIMEOUT)
            .redirect(Policy::none())
            .tcp_keepalive(Duration::from_secs(30))
            .tcp_nodelay(true)
            .pool_idle_timeout(Duration::from_secs(60))
            .pool_max_idle_per_host(32)
            .user_agent("blood-rpc-native/0.1")
            .build()
            .unwrap_or_else(|err| {
                warn!(error = %err, "failed to configure pooled RpcEngine reqwest client; falling back to default");
                Client::new()
            });

        let normalized_node_url = node_url.trim().trim_end_matches('/').to_string();
        let normalized_send_key = send_key.trim().to_string();
        let live_cache = SwrCacheSlot::new();
        let blockhash_cache = SwrCacheSlot::new();
        let fees_cache = SwrCacheSlot::new();
        let epoch_cache = SwrCacheSlot::new();
        let overview_cache = SwrCacheSlot::new();
        let alpenglow_cache = SwrCacheSlot::new();
        let hub = Arc::new(ArcSwapOption::empty());
        let zk = Arc::new(ArcSwapOption::from_pointee(ZkWatcher::new()));
        let proof_signer = Arc::new(ProofSigner::from_db(&db));
        let templates = Arc::new(ArcSwap::from_pointee(HotTemplates::new()));

        // Decoupled independent background warm refreshers so slow `/market/rpc/fees`
        // or `/market/explorer/overview` NEVER blocks `/live` or `/blockhash` refreshes.
        // Guarded via `Handle::try_current()` so synchronous unit tests never panic.
        let mut warm_refreshers = Vec::new();
        if !normalized_node_url.is_empty() {
            if let Ok(handle) = tokio::runtime::Handle::try_current() {
                // Task 1: Independent `/live` refresher (150 ms)
                {
                    let bg_client = client.clone();
                    let bg_node_url = normalized_node_url.clone();
                    let bg_send_key = normalized_send_key.clone();
                    let bg_live = Arc::clone(&live_cache);
                    let bg_overview = Arc::clone(&overview_cache);
                    let bg_tpl = Arc::clone(&templates);
                    let bg_db = Arc::clone(&db);
                    let bg_sched = Arc::clone(&schedule);
                    let bg_hub = Arc::clone(&hub);
                    warm_refreshers.push(handle.spawn(async move {
                        let mut interval = tokio::time::interval(WARM_REFRESH_LIVE_INTERVAL);
                        interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
                        interval.tick().await;
                        loop {
                            interval.tick().await;
                            if let Ok(Some(val)) = tokio::time::timeout(
                                WARM_REFRESH_TIMEOUT,
                                fetch_node_json_with(
                                    &bg_client,
                                    &bg_node_url,
                                    &bg_send_key,
                                    "/live",
                                    false,
                                ),
                            )
                            .await
                            {
                                let live_arc = bg_live.store(val, LIVE_CACHE_TTL).await;
                                let live_slot = parse_live_slot(&live_arc).unwrap_or(0);
                                let live_bh = parse_live_block_height(&live_arc).unwrap_or(0);
                                let leader_region = parse_leader_region_hint(&live_arc);
                                let ov_opt = bg_overview.peek_recent(Duration::from_secs(10)).await;
                                bg_tpl.rcu(|old| {
                                    let mut next = (**old).clone();
                                    if live_slot > 0 {
                                        next.last_live_slot = next.last_live_slot.max(live_slot);
                                    }
                                    if live_bh > 0 && next.block_height.is_none() {
                                        next.last_block_height = next.last_block_height.max(live_bh);
                                        next.block_height =
                                            HotTemplate::dynamic_value(&json!(live_bh), "blood-node");
                                    }
                                    next.last_leader_region = leader_region.clone();
                                    let live_payload = build_blood_live_value(
                                        &bg_db,
                                        &bg_sched,
                                        &next,
                                        Some(live_arc.as_ref()),
                                        ov_opt.as_deref(),
                                    );
                                    next.live =
                                        HotTemplate::dynamic_value(&live_payload, "blood-node");
                                    next
                                });
                                maybe_publish_blood_state(&bg_hub, &bg_db, &bg_sched, &bg_tpl);
                            }
                        }
                    }));
                }

                // Task 2: Independent `/blockhash` refresher (150 ms)
                {
                    let bg_client = client.clone();
                    let bg_node_url = normalized_node_url.clone();
                    let bg_send_key = normalized_send_key.clone();
                    let bg_bh = Arc::clone(&blockhash_cache);
                    let bg_epoch = Arc::clone(&epoch_cache);
                    let bg_tpl = Arc::clone(&templates);
                    let bg_db = Arc::clone(&db);
                    let bg_sched = Arc::clone(&schedule);
                    let bg_hub = Arc::clone(&hub);
                    warm_refreshers.push(handle.spawn(async move {
                        let mut interval = tokio::time::interval(WARM_REFRESH_BLOCKHASH_INTERVAL);
                        interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
                        interval.tick().await;
                        loop {
                            interval.tick().await;
                            if let Ok(Some(val)) = tokio::time::timeout(
                                WARM_REFRESH_TIMEOUT,
                                fetch_node_json_with(
                                    &bg_client,
                                    &bg_node_url,
                                    &bg_send_key,
                                    "/blockhash",
                                    true,
                                ),
                            )
                            .await
                            {
                                let bh_arc = bg_bh.store(val, BLOCKHASH_CACHE_TTL).await;
                                let ep_opt = bg_epoch.peek_recent(SWR_CRITICAL_STALE_WINDOW).await;
                                let fallback_slot =
                                    bg_db.indexed_slot().max(bg_db.snapshot_slot());
                                if let Some((res_val, slot, bh_str, lvh)) =
                                    build_latest_blockhash_result(
                                        &bh_arc,
                                        ep_opt.as_deref(),
                                        fallback_slot,
                                    )
                                {
                                    let baked =
                                        HotTemplate::dynamic_value(&res_val, "blood-node");
                                    bg_tpl.rcu(|old| {
                                        let mut next = (**old).clone();
                                        next.latest_blockhash = baked.clone();
                                        if slot > 0 {
                                            next.last_live_slot = next.last_live_slot.max(slot);
                                        }
                                        next.last_blockhash = Some(bh_str.clone());
                                        next.last_valid_block_height = lvh;
                                        next
                                    });
                                    maybe_publish_blood_state(&bg_hub, &bg_db, &bg_sched, &bg_tpl);
                                }
                            }
                        }
                    }));
                }

                // Task 3: Independent `/market/rpc/epoch` refresher (300 ms)
                {
                    let bg_client = client.clone();
                    let bg_node_url = normalized_node_url.clone();
                    let bg_send_key = normalized_send_key.clone();
                    let bg_epoch = Arc::clone(&epoch_cache);
                    let bg_bh = Arc::clone(&blockhash_cache);
                    let bg_tpl = Arc::clone(&templates);
                    let bg_db = Arc::clone(&db);
                    warm_refreshers.push(handle.spawn(async move {
                        tokio::time::sleep(WARM_REFRESH_LIVE_INTERVAL).await;
                        let mut interval = tokio::time::interval(WARM_REFRESH_EPOCH_INTERVAL);
                        interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
                        loop {
                            interval.tick().await;
                            if let Ok(Some(val)) = tokio::time::timeout(
                                WARM_REFRESH_TIMEOUT,
                                fetch_node_json_with(
                                    &bg_client,
                                    &bg_node_url,
                                    &bg_send_key,
                                    "/market/rpc/epoch",
                                    false,
                                ),
                            )
                            .await
                            {
                                let ep_arc = bg_epoch.store(val, EPOCH_CACHE_TTL).await;
                                if let Some((ep_val, bh)) = build_epoch_info_result(&ep_arc) {
                                    let ep_tpl =
                                        HotTemplate::dynamic_value(&ep_val, "blood-svm");
                                    let bh_height_tpl =
                                        HotTemplate::dynamic_value(&json!(bh), "blood-svm");
                                    let cached_bh =
                                        bg_bh.peek_recent(SWR_CRITICAL_STALE_WINDOW).await;
                                    let fallback_slot =
                                        bg_db.indexed_slot().max(bg_db.snapshot_slot());
                                    let updated_bh = cached_bh.as_deref().and_then(|raw_bh| {
                                        build_latest_blockhash_result(
                                            raw_bh,
                                            Some(ep_arc.as_ref()),
                                            fallback_slot,
                                        )
                                    });
                                    bg_tpl.rcu(|old| {
                                        let mut next = (**old).clone();
                                        next.epoch_info = ep_tpl.clone();
                                        next.block_height = bh_height_tpl.clone();
                                        next.last_block_height = bh;
                                        if let Some((ref res_val, _, ref bh_str, lvh)) = updated_bh
                                        {
                                            next.latest_blockhash =
                                                HotTemplate::dynamic_value(res_val, "blood-node");
                                            next.last_blockhash = Some(bh_str.clone());
                                            next.last_valid_block_height = lvh;
                                        }
                                        next
                                    });
                                }
                            }
                        }
                    }));
                }

                // Task 4: Independent 0-hop `FeeOracle` + `/market/rpc/fees` + schedule + overview refresher (250 ms)
                {
                    let bg_client = client.clone();
                    let bg_node_url = normalized_node_url.clone();
                    let bg_send_key = normalized_send_key.clone();
                    let bg_fees = Arc::clone(&fees_cache);
                    let bg_live = Arc::clone(&live_cache);
                    let bg_overview = Arc::clone(&overview_cache);
                    let bg_tpl = Arc::clone(&templates);
                    let bg_db = Arc::clone(&db);
                    let bg_sched = Arc::clone(&schedule);
                    let bg_hub = Arc::clone(&hub);
                    warm_refreshers.push(handle.spawn(async move {
                        tokio::time::sleep(WARM_REFRESH_LIVE_INTERVAL).await;
                        let mut interval = tokio::time::interval(WARM_REFRESH_FEES_INTERVAL);
                        interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
                        let mut tick_count: u64 = 0;
                        loop {
                            interval.tick().await;
                            tick_count = tick_count.wrapping_add(1);

                            // 1. Prefer 0-hop in-process FeeOracle before touching localhost SVM HTTP.
                            let oracle_fees = bg_hub
                                .load_full()
                                .and_then(|h| h.fee_oracle().snapshot(None))
                                .map(|snap| fee_oracle_to_normalized(&snap, None));

                            // 2. Independently keep `/market/rpc/fees` SWR cache warm without blocking other tasks.
                            let svm_fees = if let Ok(Some(val)) = tokio::time::timeout(
                                WARM_REFRESH_TIMEOUT,
                                fetch_node_json_with(
                                    &bg_client,
                                    &bg_node_url,
                                    &bg_send_key,
                                    "/market/rpc/fees",
                                    false,
                                ),
                            )
                            .await
                            {
                                let arc = bg_fees.store(val, FEES_CACHE_TTL).await;
                                parse_svm_fees(&arc)
                            } else {
                                None
                            };

                            let chosen_fees = oracle_fees.or(svm_fees);
                            let sched_tpl = serde_json::to_value(bg_sched.status())
                                .ok()
                                .and_then(|v| HotTemplate::dynamic_value(&v, "blood-state"));

                            // Periodically refresh `/market/explorer/overview` (every 4th tick ~1s).
                            let overview_arc = if tick_count == 1 || tick_count % 4 == 0 {
                                if let Ok(Some(ov)) = tokio::time::timeout(
                                    WARM_REFRESH_TIMEOUT,
                                    fetch_node_json_with(
                                        &bg_client,
                                        &bg_node_url,
                                        &bg_send_key,
                                        "/market/explorer/overview",
                                        false,
                                    ),
                                )
                                .await
                                {
                                    Some(bg_overview.store(ov, Duration::from_secs(2)).await)
                                } else {
                                    bg_overview.peek_recent(Duration::from_secs(10)).await
                                }
                            } else {
                                bg_overview.peek_recent(Duration::from_secs(10)).await
                            };
                            let live_arc = bg_live.peek_recent(SWR_CRITICAL_STALE_WINDOW).await;

                            let est_tpl = chosen_fees.as_ref().and_then(|f| {
                                let v = format_priority_fee_estimate(f, None);
                                HotTemplate::dynamic_value(&v, f.source)
                            });
                            let full_tpl = chosen_fees.as_ref().and_then(|f| {
                                let v = format_fees_oracle(f);
                                HotTemplate::dynamic_value(&v, f.source)
                            });
                            let ov_tpl = overview_arc
                                .as_deref()
                                .and_then(|v| HotTemplate::dynamic_value(v, "blood-svm"));

                            bg_tpl.rcu(|old| {
                                let mut next = (**old).clone();
                                if let Some(ref f) = chosen_fees {
                                    next.priority_fee_estimate = est_tpl.clone();
                                    next.priority_fees_full = full_tpl.clone();
                                    if f.source == "blood-state" {
                                        next.fee_oracle_slot = f.slot;
                                    }
                                    next.last_fee_tiers = Some([
                                        f.tiers.min,
                                        f.tiers.economy,
                                        f.tiers.standard,
                                        f.tiers.fast,
                                        f.tiers.turbo,
                                        f.tiers.ultra,
                                        f.tiers.max,
                                    ]);
                                    next.last_fee_samples = f.samples;
                                }
                                if sched_tpl.is_some() {
                                    next.schedule = sched_tpl.clone();
                                }
                                if ov_tpl.is_some() {
                                    next.overview = ov_tpl.clone();
                                }
                                let live_payload = build_blood_live_value(
                                    &bg_db,
                                    &bg_sched,
                                    &next,
                                    live_arc.as_deref(),
                                    overview_arc.as_deref(),
                                );
                                next.live =
                                    HotTemplate::dynamic_value(&live_payload, "blood-state");
                                next
                            });
                            maybe_publish_blood_state(&bg_hub, &bg_db, &bg_sched, &bg_tpl);
                        }
                    }));
                }
            }
        }

        Self {
            db,
            jito,
            schedule,
            hub,
            zk,
            proof_signer,
            node_url: normalized_node_url,
            send_key: normalized_send_key,
            client,
            live_cache,
            blockhash_cache,
            fees_cache,
            epoch_cache,
            overview_cache,
            alpenglow_cache,
            votor_finalized_slot: AtomicU64::new(0),
            templates,
            warm_refreshers,
            tracked_bundles: Mutex::new(BundleTracker::new()),
            svm_stale_memo: SvmStaleMemo::new(),
        }
    }

    /// Records the latest Votor-finalized slot so `commitment: "finalized"` reflects true
    /// Alpenglow finality whenever available instead of falling back to `head - 32`.
    #[allow(dead_code)]
    #[inline]
    pub fn set_votor_finalized_slot(&self, slot: u64) {
        if slot > 0 {
            self.votor_finalized_slot.fetch_max(slot, Ordering::Relaxed);
        }
    }

    /// Returns the normalized localhost Blood Node base URL (empty if unset).
    #[inline]
    pub fn node_url(&self) -> &str {
        &self.node_url
    }

    /// Attaches the live [`SubscriptionHub`] so `RpcEngine` can read the 0-hop in-process
    /// `FeeOracle` and publish `bloodStateSubscribe` deltas without breaking the 5-arg `new` signature.
    pub fn attach_hub(&self, hub: Arc<SubscriptionHub>) {
        self.hub.store(Some(hub));
    }

    /// Attaches the shared Sovereign Light Protocol [`ZkWatcher`] without breaking `RpcEngine::new`.
    pub fn attach_zk(&self, zk: Arc<ZkWatcher>) {
        self.zk.store(Some(zk));
    }

    /// Returns the deterministic process Ed25519 Tier-2 attestation signer.
    #[inline]
    pub fn proof_signer(&self) -> &Arc<ProofSigner> {
        &self.proof_signer
    }

    /// Returns the attached `ZkWatcher` (or a default empty watcher if detached).
    pub fn zk_watcher(&self) -> Arc<ZkWatcher> {
        self.zk
            .load_full()
            .unwrap_or_else(|| Arc::new(ZkWatcher::new()))
    }

    /// Builder variant of [`Self::attach_hub`].
    #[allow(dead_code)]
    pub fn with_hub(self, hub: Arc<SubscriptionHub>) -> Self {
        self.attach_hub(hub);
        self
    }

    /// Serves the `GET` capability summary for `/`, `/rpc`, and `/state/rpc`.
    pub async fn handle_get(&self) -> Response {
        let started = Instant::now();
        let body = json!({
            "ok": true,
            "service": "blood-rpc",
            "endpoint": RPC_PUBLIC_ENDPOINT,
            "websocket": WS_PUBLIC_ENDPOINT,
            "zeroRpc": true,
            "protocol": "JSON-RPC 2.0",
            "version": BLOOD_SOLANA_CORE_VERSION,
            "maxBatchSize": MAX_BATCH_SIZE,
            "methods": SUPPORTED_METHODS,
            "wsSubscriptions": WS_SUBSCRIPTIONS,
        });
        build_json_response(
            StatusCode::OK,
            &body,
            "blood-state",
            started,
            "public, max-age=60",
            false,
        )
    }

    /// Serves `GET /rpc` (and `GET /`, `GET /state/rpc`):
    /// - If `?m=<method>` is present, executes the read-only JSON-RPC allowlist (HTTP/3 0-RTT &
    ///   CDN-cacheable) and rejects mutating writes (`sendTransaction`, `sendBundle`,
    ///   `sendJitoTransaction`) with HTTP `405 Method Not Allowed`.
    /// - Otherwise returns the capability JSON summary.
    pub async fn handle_get_query(
        &self,
        headers: &HeaderMap,
        method: Option<&str>,
        params_raw: Option<&str>,
        id_raw: Option<&str>,
    ) -> Response {
        let Some(method_str) = method.map(str::trim).filter(|s| !s.is_empty()) else {
            return self.handle_get().await;
        };

        let started = Instant::now();
        let accept_zstd = accepts_zstd(headers);

        let id = parse_query_rpc_id(id_raw);

        if WRITE_RPC_METHODS.contains(&method_str) {
            let mut resp = build_json_response(
                StatusCode::METHOD_NOT_ALLOWED,
                &make_rpc_error(
                    id,
                    ERR_INVALID_REQUEST,
                    "Mutating JSON-RPC write methods require HTTP POST",
                    None,
                ),
                "blood-state",
                started,
                "no-store",
                accept_zstd,
            );
            resp.headers_mut()
                .insert(header::ALLOW, HeaderValue::from_static("POST, OPTIONS"));
            return resp;
        }

        if !READ_ONLY_GET_RPC_METHODS.contains(&method_str) {
            return build_json_response(
                StatusCode::OK,
                &make_rpc_error(
                    id,
                    ERR_METHOD_NOT_FOUND,
                    &format!("Method not found: {method_str}"),
                    None,
                ),
                "blood-state",
                started,
                "no-store",
                accept_zstd,
            );
        }

        let params = match params_raw.map(str::trim).filter(|s| !s.is_empty()) {
            None => Value::Array(Vec::new()),
            Some(raw) => match serde_json::from_str::<Value>(raw) {
                Ok(v @ Value::Array(_)) | Ok(v @ Value::Object(_)) => v,
                Ok(Value::Null) => Value::Array(Vec::new()),
                _ => {
                    return build_json_response(
                        StatusCode::OK,
                        &make_rpc_error(
                            id,
                            ERR_INVALID_PARAMS,
                            "Query parameter 'p' must be a JSON array or object",
                            None,
                        ),
                        "blood-state",
                        started,
                        "no-store",
                        accept_zstd,
                    );
                }
            },
        };

        let want_proof = headers_want_blood_proof(headers) || params_want_blood_proof(&params);
        let outcome = self
            .dispatch_single(RpcRequest {
                id,
                method: method_str.to_string(),
                params: params.clone(),
            })
            .await;
        let (outcome, proof_tier) = self
            .attach_blood_proof_if_requested(method_str, &params, outcome, want_proof)
            .await;

        let (cache_control, cdn_cache) = if want_proof {
            ("no-store", None)
        } else {
            match method_str {
                "getHealth"
                | "getVersion"
                | "getGenesisHash"
                | "getMinimumBalanceForRentExemption"
                | "getTipAccounts" => ("public, max-age=60", None),
                "getLatestBlockhash" => (
                    "public, max-age=1, stale-while-revalidate=2",
                    Some("public, max-age=1, stale-while-revalidate=2"),
                ),
                "getPriorityFeeEstimate"
                | "getRecentPrioritizationFees"
                | "blood_getPriorityFees"
                | "blood_getLive"
                | "blood_getExplorerOverview" => (
                    "public, max-age=1, stale-while-revalidate=3",
                    Some("public, max-age=1, stale-while-revalidate=3"),
                ),
                "blood_getSchedule" | "blood_getEpochValidators" => (
                    "public, max-age=5, stale-while-revalidate=30",
                    Some("public, max-age=5, stale-while-revalidate=30"),
                ),
                "getTransaction" | "getBlock" | "getBlockTime" => {
                    let non_null_result = match &outcome.payload {
                        RpcResponsePayload::Json(v) => {
                            v.get("error").is_none()
                                && v.get("result").is_some_and(|r| !r.is_null())
                        }
                        RpcResponsePayload::Raw(_) => false,
                    };
                    if non_null_result {
                        (
                            "public, max-age=60, s-maxage=86400, immutable",
                            Some("public, max-age=86400, immutable"),
                        )
                    } else {
                        ("no-store", None)
                    }
                }
                _ => ("no-store", None),
            }
        };

        let raw_bytes = outcome.payload.into_bytes();
        let mut resp = build_raw_json_response(
            StatusCode::OK,
            raw_bytes,
            outcome.source,
            started,
            cache_control,
            cdn_cache,
            accept_zstd,
            true,
        );
        attach_proof_tier_header(&mut resp, proof_tier);
        resp
    }

    // -----------------------------------------------------------------------
    // Idempotent `GET /v1/*` Endpoints (HTTP/3 0-RTT + Native CDN Cache)
    // -----------------------------------------------------------------------

    /// `GET /v1/slot` — 0-RTT safe live slot (`Cache-Control: no-store`).
    pub async fn handle_v1_slot(&self, headers: &HeaderMap) -> Response {
        let started = Instant::now();
        let accept_zstd = accepts_zstd(headers);

        let local = self.head_slot_local();
        let tpl = self.templates.load();
        let slot_and_src = if tpl.last_live_slot > 0 || (local > 0 && self.node_url.is_empty()) {
            let best = local.max(tpl.last_live_slot);
            let src = if local > tpl.last_live_slot {
                "blood-state"
            } else {
                "blood-node"
            };
            Some((best, src))
        } else {
            self.cached_slot().await
        };

        match slot_and_src {
            Some((slot, source)) => {
                let mut buf = Vec::with_capacity(64);
                let mut ibuf = itoa::Buffer::new();
                buf.extend_from_slice(br#"{"slot":"#);
                buf.extend_from_slice(ibuf.format(slot).as_bytes());
                buf.extend_from_slice(br#","source":""#);
                buf.extend_from_slice(source.as_bytes());
                buf.extend_from_slice(br#""}"#);
                build_raw_json_response(
                    StatusCode::OK,
                    buf,
                    source,
                    started,
                    "no-store",
                    None,
                    accept_zstd,
                    true,
                )
            }
            None => build_raw_json_response(
                StatusCode::SERVICE_UNAVAILABLE,
                br#"{"error":"Live slot unavailable"}"#.to_vec(),
                "blood-node",
                started,
                "no-store",
                None,
                accept_zstd,
                true,
            ),
        }
    }

    /// `GET /v1/blockhash` — CDN-cacheable (`max-age=1, stale-while-revalidate=2`).
    pub async fn handle_v1_blockhash(&self, headers: &HeaderMap) -> Response {
        let started = Instant::now();
        let accept_zstd = accepts_zstd(headers);

        const CC: &str = "public, max-age=1, stale-while-revalidate=2";
        let tpl = self.templates.load();
        if let Some(ref entry) = tpl.latest_blockhash {
            if entry.is_fresh(SWR_CRITICAL_STALE_WINDOW) {
                return build_raw_json_response(
                    StatusCode::OK,
                    entry.result_json.to_vec(),
                    entry.source,
                    started,
                    CC,
                    Some(CC),
                    accept_zstd,
                    true,
                );
            }
        }
        drop(tpl);

        let outcome = self
            .rpc_get_latest_blockhash(Value::Null, &Value::Array(Vec::new()))
            .await;
        extract_v1_from_rpc_outcome(outcome, started, CC, Some(CC), accept_zstd)
    }

    /// `GET /v1/fees` — CDN-cacheable (`max-age=1, stale-while-revalidate=3`), reads 0-hop `FeeOracle` first.
    pub async fn handle_v1_fees(&self, headers: &HeaderMap, account: Option<&str>) -> Response {
        let started = Instant::now();
        let accept_zstd = accepts_zstd(headers);

        const CC: &str = "public, max-age=1, stale-while-revalidate=3";
        let clean_account = account.map(str::trim).filter(|s| !s.is_empty());

        if clean_account.is_none() {
            if let Some(entry) = self.fresh_global_fees_full_template() {
                return build_raw_json_response(
                    StatusCode::OK,
                    entry.result_json.to_vec(),
                    entry.source,
                    started,
                    CC,
                    Some(CC),
                    accept_zstd,
                    true,
                );
            }
        }

        let params = match clean_account {
            Some(addr) => json!([addr]),
            None => Value::Array(Vec::new()),
        };
        let outcome = self.rpc_blood_get_priority_fees(Value::Null, &params).await;
        extract_v1_from_rpc_outcome(outcome, started, CC, Some(CC), accept_zstd)
    }

    /// `GET /v1/schedule` — CDN-cacheable (`max-age=5, stale-while-revalidate=30`).
    pub async fn handle_v1_schedule(&self, headers: &HeaderMap) -> Response {
        let started = Instant::now();
        let accept_zstd = accepts_zstd(headers);

        const CC: &str = "public, max-age=5, stale-while-revalidate=30";
        let tpl = self.templates.load();
        if let Some(ref entry) = tpl.schedule {
            if entry.is_fresh(SCHEDULE_TEMPLATE_TTL) {
                return build_raw_json_response(
                    StatusCode::OK,
                    entry.result_json.to_vec(),
                    entry.source,
                    started,
                    CC,
                    Some(CC),
                    accept_zstd,
                    true,
                );
            }
        }
        drop(tpl);

        match serde_json::to_vec(&self.schedule.status()) {
            Ok(bytes) => build_raw_json_response(
                StatusCode::OK,
                bytes,
                "blood-state",
                started,
                CC,
                Some(CC),
                accept_zstd,
                true,
            ),
            Err(err) => build_raw_json_response(
                StatusCode::INTERNAL_SERVER_ERROR,
                json!({ "error": format!("failed to serialize schedule status: {err}") })
                    .to_string()
                    .into_bytes(),
                "blood-state",
                started,
                "no-store",
                None,
                accept_zstd,
                true,
            ),
        }
    }

    /// `GET /v1/live` — Compact live telemetry (`max-age=1, stale-while-revalidate=3`).
    pub async fn handle_v1_live(&self, headers: &HeaderMap) -> Response {
        let started = Instant::now();
        let accept_zstd = accepts_zstd(headers);

        const CC: &str = "public, max-age=1, stale-while-revalidate=3";
        let tpl = self.templates.load();
        if let Some(ref entry) = tpl.live {
            if entry.is_fresh(SWR_CRITICAL_STALE_WINDOW) {
                return build_raw_json_response(
                    StatusCode::OK,
                    entry.result_json.to_vec(),
                    entry.source,
                    started,
                    CC,
                    Some(CC),
                    accept_zstd,
                    true,
                );
            }
        }
        drop(tpl);

        let outcome = self.rpc_blood_get_live(Value::Null).await;
        extract_v1_from_rpc_outcome(outcome, started, CC, Some(CC), accept_zstd)
    }

    /// `GET /v1/overview` — Blood Explorer overview (`max-age=1, stale-while-revalidate=3`).
    pub async fn handle_v1_overview(&self, headers: &HeaderMap) -> Response {
        let started = Instant::now();
        let accept_zstd = accepts_zstd(headers);

        const CC: &str = "public, max-age=1, stale-while-revalidate=3";
        let tpl = self.templates.load();
        if let Some(ref entry) = tpl.overview {
            if entry.is_fresh(SWR_CRITICAL_STALE_WINDOW) {
                return build_raw_json_response(
                    StatusCode::OK,
                    entry.result_json.to_vec(),
                    entry.source,
                    started,
                    CC,
                    Some(CC),
                    accept_zstd,
                    true,
                );
            }
        }
        drop(tpl);

        let outcome = self.rpc_blood_get_explorer_overview(Value::Null).await;
        extract_v1_from_rpc_outcome(outcome, started, CC, Some(CC), accept_zstd)
    }

    /// `GET /v1/tx/:sig` — Immutable transaction lookup (`public, max-age=60, s-maxage=86400, immutable` when found).
    pub async fn handle_v1_tx(
        &self,
        headers: &HeaderMap,
        sig: &str,
        encoding: Option<&str>,
    ) -> Response {
        let started = Instant::now();
        let accept_zstd = accepts_zstd(headers);
        if decode_signature(sig).is_none() {
            return build_raw_json_response(
                StatusCode::BAD_REQUEST,
                br#"{"error":"Invalid transaction signature"}"#.to_vec(),
                "blood-state",
                started,
                "no-store",
                None,
                accept_zstd,
                true,
            );
        }

        let enc = encoding
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("json");
        let outcome = self
            .rpc_get_transaction(Value::Null, &json!([sig, { "encoding": enc }]))
            .await;

        let source = outcome.source;
        let val = outcome.payload.into_value();
        if let Some(err) = val.get("error") {
            let msg = err
                .get("message")
                .and_then(Value::as_str)
                .unwrap_or("Invalid request");
            let code = if err.get("code").and_then(Value::as_i64) == Some(ERR_INVALID_PARAMS) {
                StatusCode::BAD_REQUEST
            } else {
                StatusCode::INTERNAL_SERVER_ERROR
            };
            return build_raw_json_response(
                code,
                json!({ "error": msg }).to_string().into_bytes(),
                source,
                started,
                "no-store",
                None,
                accept_zstd,
                true,
            );
        }

        match val.get("result") {
            Some(res) if !res.is_null() => {
                let bytes = serde_json::to_vec(res).unwrap_or_else(|_| b"{}".to_vec());
                build_raw_json_response(
                    StatusCode::OK,
                    bytes,
                    source,
                    started,
                    "public, max-age=60, s-maxage=86400, immutable",
                    Some("public, max-age=86400, immutable"),
                    accept_zstd,
                    true,
                )
            }
            _ => build_raw_json_response(
                StatusCode::NOT_FOUND,
                br#"{"found":false,"error":"transaction not found"}"#.to_vec(),
                source,
                started,
                "no-store",
                None,
                accept_zstd,
                true,
            ),
        }
    }

    /// `GET /v1/block/:slot` — Immutable block lookup (`public, max-age=60, s-maxage=86400, immutable` when found).
    pub async fn handle_v1_block(
        &self,
        headers: &HeaderMap,
        slot_str: &str,
        tx_details: Option<&str>,
    ) -> Response {
        let started = Instant::now();
        let accept_zstd = accepts_zstd(headers);
        let Ok(slot) = slot_str.trim().parse::<u64>() else {
            return build_raw_json_response(
                StatusCode::BAD_REQUEST,
                br#"{"error":"Invalid slot number"}"#.to_vec(),
                "blood-state",
                started,
                "no-store",
                None,
                accept_zstd,
                true,
            );
        };

        let details = tx_details
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("full");
        let outcome = self
            .rpc_get_block(Value::Null, &json!([slot, { "transactionDetails": details }]))
            .await;

        let source = outcome.source;
        let val = outcome.payload.into_value();
        if let Some(err) = val.get("error") {
            let msg = err
                .get("message")
                .and_then(Value::as_str)
                .unwrap_or("Invalid request");
            let code = if err.get("code").and_then(Value::as_i64) == Some(ERR_INVALID_PARAMS) {
                StatusCode::BAD_REQUEST
            } else {
                StatusCode::INTERNAL_SERVER_ERROR
            };
            return build_raw_json_response(
                code,
                json!({ "error": msg }).to_string().into_bytes(),
                source,
                started,
                "no-store",
                None,
                accept_zstd,
                true,
            );
        }

        match val.get("result") {
            Some(res) if !res.is_null() => {
                let bytes = serde_json::to_vec(res).unwrap_or_else(|_| b"{}".to_vec());
                build_raw_json_response(
                    StatusCode::OK,
                    bytes,
                    source,
                    started,
                    "public, max-age=60, s-maxage=86400, immutable",
                    Some("public, max-age=86400, immutable"),
                    accept_zstd,
                    true,
                )
            }
            _ => build_raw_json_response(
                StatusCode::NOT_FOUND,
                br#"{"found":false,"error":"block not found"}"#.to_vec(),
                source,
                started,
                "no-store",
                None,
                accept_zstd,
                true,
            ),
        }
    }

    // -----------------------------------------------------------------------
    // Multiplexed Full-Duplex WebSocket Unary JSON-RPC Entrypoint
    // -----------------------------------------------------------------------

    /// Executes a single unary JSON-RPC 2.0 request arriving over a native WebSocket
    /// connection, supporting BOTH `Array` and `Object` params and hitting pre-baked
    /// `ArcSwap` templates when warm. Rate limiting is enforced solely by `http.rs`.
    pub async fn execute_ws_item(
        &self,
        _client_ip: IpAddr,
        id: Value,
        method: String,
        params: Value,
    ) -> String {
        let want_proof = params_want_blood_proof(&params);
        let outcome = self
            .dispatch_single(RpcRequest {
                id,
                method: method.clone(),
                params: params.clone(),
            })
            .await;
        let (outcome, _) = self
            .attach_blood_proof_if_requested(&method, &params, outcome, want_proof)
            .await;
        outcome.payload.into_string()
    }

    /// Serves a single or batched JSON-RPC 2.0 `POST` request with borrowed `RawValue` +
    /// `ArcSwap<HotTemplates>` zero-DOM fast path, in-Rust thread-local `zstd` compression
    /// (`>= 1024 B`), and zero external RPC calls. Rate limiting is enforced solely by `http.rs`.
    pub async fn handle_post(&self, headers: &HeaderMap, body: Bytes) -> Response {
        let started = Instant::now();
        let accept_zstd = accepts_zstd(headers);

        if body.len() > MAX_RPC_BODY_BYTES {
            return build_json_response(
                StatusCode::PAYLOAD_TOO_LARGE,
                &make_rpc_error(
                    Value::Null,
                    ERR_INVALID_REQUEST,
                    "Request body exceeds maximum allowed size",
                    None,
                ),
                "blood-state",
                started,
                "no-store",
                accept_zstd,
            );
        }

        // Borrowed `RawValue` zero-DOM fast-path for single non-batch JSON-RPC objects (`{...}`).
        // Bypassed whenever opt-in `X-Blood-Proof: 1` header or `bloodProof` param is present.
        let header_wants_proof = headers_want_blood_proof(headers);
        let trimmed = trim_ascii_start(&body);
        if !header_wants_proof && trimmed.first() == Some(&b'{') {
            if let Ok(borrowed) = serde_json::from_slice::<BorrowedRpcRequest<'_>>(trimmed) {
                if borrowed.jsonrpc == Some("2.0") {
                    if let Some(method) = borrowed.method {
                        let id_raw = borrowed.id.map(RawValue::get).unwrap_or("null");
                        if is_valid_jsonrpc_id_raw(id_raw) {
                            let params_raw = borrowed.params.map(RawValue::get);
                            if !params_raw_wants_blood_proof(params_raw) {
                                if let Some((spliced, source)) =
                                    self.try_fast_path_template(method, params_raw, id_raw)
                                {
                                    return build_raw_json_response(
                                        StatusCode::OK,
                                        spliced,
                                        source,
                                        started,
                                        "no-store",
                                        None,
                                        accept_zstd,
                                        false,
                                    );
                                }
                            }
                        }
                    }
                }
            }
        }

        let parsed_json: Value = match serde_json::from_slice(&body) {
            Ok(v) => v,
            Err(_) => {
                return build_json_response(
                    StatusCode::OK,
                    &make_rpc_error(Value::Null, ERR_PARSE_ERROR, "Parse error", None),
                    "blood-state",
                    started,
                    "no-store",
                    accept_zstd,
                );
            }
        };

        let envelope = match parse_rpc_envelope(parsed_json) {
            Ok(env) => env,
            Err(err_resp) => {
                return build_json_response(
                    StatusCode::OK,
                    &err_resp,
                    "blood-state",
                    started,
                    "no-store",
                    accept_zstd,
                );
            }
        };

        if envelope.batch {
            let outcomes = join_all(
                envelope
                    .items
                    .into_iter()
                    .map(|item| self.dispatch_item_with_proof(item, header_wants_proof)),
            )
            .await;
            let sources: Vec<&'static str> = outcomes.iter().map(|(o, _)| o.source).collect();
            let merged_source = merge_sources(&sources);
            let mut buf = Vec::with_capacity(outcomes.len() * 128 + 16);
            buf.push(b'[');
            for (idx, (outcome, _)) in outcomes.into_iter().enumerate() {
                if idx > 0 {
                    buf.push(b',');
                }
                outcome.payload.write_into(&mut buf);
            }
            buf.push(b']');
            build_raw_json_response(
                StatusCode::OK,
                buf,
                merged_source,
                started,
                "no-store",
                None,
                accept_zstd,
                false,
            )
        } else {
            let item = envelope.items.into_iter().next().unwrap_or_else(|| {
                ParsedItem::Invalid(make_rpc_error(
                    Value::Null,
                    ERR_INVALID_REQUEST,
                    "Invalid Request",
                    None,
                ))
            });
            let (outcome, proof_tier) = self
                .dispatch_item_with_proof(item, header_wants_proof)
                .await;
            let mut resp = build_raw_json_response(
                StatusCode::OK,
                outcome.payload.into_bytes(),
                outcome.source,
                started,
                "no-store",
                None,
                accept_zstd,
                false,
            );
            attach_proof_tier_header(&mut resp, proof_tier);
            resp
        }
    }

    /// Synchronously refreshes the pre-baked global fee templates if the 0-hop in-process
    /// `FeeOracle` has advanced past `templates.fee_oracle_slot`.
    fn maybe_refresh_fee_templates_from_oracle(&self) -> Option<(HotTemplate, HotTemplate)> {
        let hub = self.hub.load_full()?;
        let snap = hub.fee_oracle().snapshot(None)?;
        let cur = self.templates.load();
        if snap.slot > 0 && snap.slot == cur.fee_oracle_slot {
            if let (Some(est), Some(full)) = (
                cur.priority_fee_estimate.as_ref(),
                cur.priority_fees_full.as_ref(),
            ) {
                return Some((est.clone(), full.clone()));
            }
        }
        let norm = fee_oracle_to_normalized(&snap, None);
        let est_val = format_priority_fee_estimate(&norm, None);
        let full_val = format_fees_oracle(&norm);
        let est_tpl = HotTemplate::dynamic_value(&est_val, "blood-state")?;
        let full_tpl = HotTemplate::dynamic_value(&full_val, "blood-state")?;
        self.templates.rcu(|old| {
            let mut next = (**old).clone();
            next.fee_oracle_slot = snap.slot;
            next.priority_fee_estimate = Some(est_tpl.clone());
            next.priority_fees_full = Some(full_tpl.clone());
            next.last_fee_tiers = Some([
                norm.tiers.min,
                norm.tiers.economy,
                norm.tiers.standard,
                norm.tiers.fast,
                norm.tiers.turbo,
                norm.tiers.ultra,
                norm.tiers.max,
            ]);
            next.last_fee_samples = norm.samples;
            next
        });
        Some((est_tpl, full_tpl))
    }

    fn fresh_global_fees_full_template(&self) -> Option<HotTemplate> {
        if let Some((_, full)) = self.maybe_refresh_fee_templates_from_oracle() {
            return Some(full);
        }
        let tpl = self.templates.load();
        tpl.priority_fees_full
            .as_ref()
            .filter(|e| e.is_fresh(SWR_CRITICAL_STALE_WINDOW))
            .cloned()
    }

    /// Attempts a lock-free, zero-DOM `ArcSwap<HotTemplates>` splice for single JSON-RPC requests.
    fn try_fast_path_template(
        &self,
        method: &str,
        params_raw: Option<&str>,
        id_raw: &str,
    ) -> Option<(Vec<u8>, &'static str)> {
        let tpl = self.templates.load();
        match method {
            "getBalance" => {
                let key = parse_fast_get_balance_pubkey(params_raw)?;
                let cached = self.db.get_account_hot_arc(&key)?;
                let head = self.head_slot_local();
                match cached {
                    Some(acct) => {
                        if acct.sure && !acct.stale {
                            return Some((
                                splice_balance_response_raw(
                                    id_raw,
                                    head.max(acct.slot),
                                    acct.lamports,
                                ),
                                "blood-state",
                            ));
                        }
                        None
                    }
                    None if self.db.is_snapshot_ready() => Some((
                        splice_balance_response_raw(id_raw, head, 0),
                        "blood-state",
                    )),
                    None => None,
                }
            }
            "getHealth" => {
                if !is_valid_jsonrpc_params_shape(params_raw) {
                    return None;
                }
                Some((
                    splice_rpc_result(id_raw, &tpl.health.result_json),
                    tpl.health.source,
                ))
            }
            "getVersion" => {
                if !is_valid_jsonrpc_params_shape(params_raw) {
                    return None;
                }
                Some((
                    splice_rpc_result(id_raw, &tpl.version.result_json),
                    tpl.version.source,
                ))
            }
            "getGenesisHash" => {
                if !is_empty_or_null_params_raw(params_raw) {
                    return None;
                }
                Some((
                    splice_rpc_result(id_raw, &tpl.genesis_hash.result_json),
                    tpl.genesis_hash.source,
                ))
            }
            "getTipAccounts" => {
                if !is_empty_or_null_params_raw(params_raw) {
                    return None;
                }
                Some((
                    splice_rpc_result(id_raw, &tpl.tip_accounts.result_json),
                    tpl.tip_accounts.source,
                ))
            }
            "getSlot" => {
                if !is_optional_config_params_raw(params_raw)
                    || params_raw_has_finalized(params_raw)
                {
                    return None;
                }
                let local = self.head_slot_local();
                if tpl.last_live_slot == 0 && !self.node_url.is_empty() {
                    return None;
                }
                let best = local.max(tpl.last_live_slot);
                if best == 0 {
                    return None;
                }
                let source = if local > tpl.last_live_slot {
                    "blood-state"
                } else {
                    "blood-node"
                };
                let mut ibuf = itoa::Buffer::new();
                let s = ibuf.format(best);
                Some((splice_rpc_result(id_raw, s.as_bytes()), source))
            }
            "getBlockHeight" => {
                if !is_optional_config_params_raw(params_raw)
                    || params_raw_has_finalized(params_raw)
                {
                    return None;
                }
                let entry = tpl.block_height.as_ref()?;
                if !entry.is_fresh(SWR_CRITICAL_STALE_WINDOW) {
                    return None;
                }
                Some((splice_rpc_result(id_raw, &entry.result_json), entry.source))
            }
            "getEpochInfo" => {
                if !is_optional_config_params_raw(params_raw)
                    || params_raw_has_finalized(params_raw)
                {
                    return None;
                }
                let entry = tpl.epoch_info.as_ref()?;
                if !entry.is_fresh(SWR_CRITICAL_STALE_WINDOW) {
                    return None;
                }
                Some((splice_rpc_result(id_raw, &entry.result_json), entry.source))
            }
            "getLatestBlockhash" => {
                if !is_optional_config_params_raw(params_raw)
                    || params_raw_has_finalized(params_raw)
                {
                    return None;
                }
                let entry = tpl.latest_blockhash.as_ref()?;
                if !entry.is_fresh(SWR_CRITICAL_STALE_WINDOW) {
                    return None;
                }
                Some((splice_rpc_result(id_raw, &entry.result_json), entry.source))
            }
            "getPriorityFeeEstimate" => {
                if !is_empty_object_or_null_params_raw(params_raw) {
                    return None;
                }
                drop(tpl);
                if let Some((est, _)) = self.maybe_refresh_fee_templates_from_oracle() {
                    return Some((splice_rpc_result(id_raw, &est.result_json), est.source));
                }
                let tpl2 = self.templates.load();
                let entry = tpl2.priority_fee_estimate.as_ref()?;
                if !entry.is_fresh(SWR_CRITICAL_STALE_WINDOW) {
                    return None;
                }
                Some((splice_rpc_result(id_raw, &entry.result_json), entry.source))
            }
            "blood_getSchedule" => {
                if !is_empty_object_or_null_params_raw(params_raw) {
                    return None;
                }
                let entry = tpl.schedule.as_ref()?;
                if !entry.is_fresh(SCHEDULE_TEMPLATE_TTL) {
                    return None;
                }
                Some((splice_rpc_result(id_raw, &entry.result_json), entry.source))
            }
            "blood_getLive" => {
                if !is_empty_object_or_null_params_raw(params_raw) {
                    return None;
                }
                let entry = tpl.live.as_ref()?;
                if !entry.is_fresh(SWR_CRITICAL_STALE_WINDOW) {
                    return None;
                }
                Some((splice_rpc_result(id_raw, &entry.result_json), entry.source))
            }
            "blood_getExplorerOverview" => {
                if !is_empty_object_or_null_params_raw(params_raw) {
                    return None;
                }
                let entry = tpl.overview.as_ref()?;
                if !entry.is_fresh(SWR_CRITICAL_STALE_WINDOW) {
                    return None;
                }
                Some((splice_rpc_result(id_raw, &entry.result_json), entry.source))
            }
            _ => None,
        }
    }

    // -----------------------------------------------------------------------
    // Localhost Cached & Uncached Node / SVM Fetchers (Zero External RPC)
    // -----------------------------------------------------------------------

    #[inline]
    fn head_slot_local(&self) -> u64 {
        self.db.indexed_slot().max(self.db.snapshot_slot())
    }

    async fn get_cached_json(
        &self,
        slot: &Arc<SwrCacheSlot>,
        path: &'static str,
        ttl: Duration,
        with_send_key: bool,
    ) -> Option<Arc<Value>> {
        let now = Instant::now();
        let mut swr_value: Option<Arc<Value>> = None;

        {
            let guard = slot.entry.read().await;
            if let Some(entry) = guard.as_ref() {
                if entry.expires_at > now {
                    return Some(Arc::clone(&entry.value));
                }
                let age = now.saturating_duration_since(entry.fetched_at);
                if age <= SWR_STALE_WINDOW {
                    // Within primary 4 s SWR window: return immediately in <0.05 ms.
                    swr_value = Some(Arc::clone(&entry.value));
                } else if age <= SWR_CRITICAL_STALE_WINDOW {
                    // Grace band (4 s..=5 s): still serve immediately while revalidating.
                    debug!(
                        path,
                        age_ms = age.as_millis() as u64,
                        "serving cached snapshot in late SWR window while revalidating"
                    );
                    swr_value = Some(Arc::clone(&entry.value));
                }
            }
        }

        if let Some(val) = swr_value {
            if !self.node_url.is_empty()
                && slot
                    .revalidating
                    .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
                    .is_ok()
            {
                if let Ok(handle) = tokio::runtime::Handle::try_current() {
                    let bg_client = self.client.clone();
                    let bg_node_url = self.node_url.clone();
                    let bg_send_key = self.send_key.clone();
                    let bg_slot = Arc::clone(slot);
                    handle.spawn(async move {
                        let _guard = RevalidateGuard(Arc::clone(&bg_slot));
                        if let Some(fetched) = fetch_node_json_with(
                            &bg_client,
                            &bg_node_url,
                            &bg_send_key,
                            path,
                            with_send_key,
                        )
                        .await
                        {
                            bg_slot.store(fetched, ttl).await;
                        }
                    });
                } else {
                    slot.revalidating.store(false, Ordering::Release);
                }
            }
            return Some(val);
        }

        // Cold start or critically stale (>5 s): await synchronous refresh.
        let fetched = self.fetch_node_json(path, with_send_key).await?;
        Some(slot.store(fetched, ttl).await)
    }

    async fn fetch_node_json(&self, path: &str, with_send_key: bool) -> Option<Value> {
        fetch_node_json_with(&self.client, &self.node_url, &self.send_key, path, with_send_key)
            .await
    }

    async fn post_node_json(
        &self,
        path: &str,
        content_type: &str,
        body: Vec<u8>,
        with_send_key: bool,
    ) -> Option<Value> {
        if self.node_url.is_empty() {
            return None;
        }
        let url = format!("{}{}", self.node_url, path);
        let mut req = self
            .client
            .post(&url)
            .header("content-type", content_type)
            .body(body);
        if with_send_key && !self.send_key.is_empty() {
            req = req.header("x-send-key", self.send_key.as_str());
        }
        let resp = match req.send().await {
            Ok(r) => r,
            Err(err) => {
                debug!(path, error = %err, "localhost node POST failed");
                return None;
            }
        };
        if !resp.status().is_success() {
            return None;
        }
        resp.json::<Value>().await.ok()
    }

    async fn post_node_ok(
        &self,
        path: &str,
        content_type: &str,
        body: Vec<u8>,
        with_send_key: bool,
    ) -> bool {
        post_node_ok_with(
            &self.client,
            &self.node_url,
            &self.send_key,
            path,
            content_type,
            body,
            with_send_key,
        )
        .await
    }

    async fn cached_live(&self) -> Option<Arc<Value>> {
        self.get_cached_json(&self.live_cache, "/live", LIVE_CACHE_TTL, false)
            .await
    }

    async fn cached_blockhash(&self) -> Option<Arc<Value>> {
        self.get_cached_json(
            &self.blockhash_cache,
            "/blockhash",
            BLOCKHASH_CACHE_TTL,
            true,
        )
        .await
    }

    async fn cached_priority_fee(&self) -> Option<Arc<Value>> {
        self.get_cached_json(&self.fees_cache, "/market/rpc/fees", FEES_CACHE_TTL, false)
            .await
    }

    async fn cached_epoch(&self) -> Option<Arc<Value>> {
        self.get_cached_json(
            &self.epoch_cache,
            "/market/rpc/epoch",
            EPOCH_CACHE_TTL,
            false,
        )
        .await
    }

    /// Returns the highest known slot by taking `max(cached_node_slot, db_head_slot)`
    /// so `getSlot` serves in `<0.05 ms` while immediately reflecting live BTAP tip advances.
    async fn cached_slot(&self) -> Option<(u64, &'static str)> {
        let local = self.head_slot_local();
        if let Some(live) = self.cached_live().await {
            if let Some(node_slot) = parse_live_slot(&live) {
                let best = node_slot.max(local);
                let source = if local > node_slot {
                    "blood-state"
                } else {
                    "blood-node"
                };
                return Some((best, source));
            }
        }
        if local > 0 {
            return Some((local, "blood-state"));
        }
        None
    }

    async fn current_slot(&self) -> u64 {
        self.cached_slot().await.map(|(slot, _)| slot).unwrap_or(0)
    }

    /// Resolves the authoritative `finalized` slot from Votor finality (`set_votor_finalized_slot`
    /// or localhost `/alpenglow` / `/live`) when > 0, falling back to `head_slot.saturating_sub(32)`.
    async fn resolve_finalized_slot(&self, head_slot: u64) -> u64 {
        let mut votor = self.votor_finalized_slot.load(Ordering::Relaxed);
        if votor == 0 && !self.node_url.is_empty() {
            if let Some(alpenglow) = self
                .get_cached_json(&self.alpenglow_cache, "/alpenglow", LIVE_CACHE_TTL, false)
                .await
            {
                if let Some(s) = json_u64_any(
                    &alpenglow,
                    &[
                        "finalizedSlot",
                        "finalized_slot",
                        "votorFinalizedSlot",
                        "votor_finalized_slot",
                    ],
                )
                .filter(|&s| s > 0)
                {
                    self.votor_finalized_slot.fetch_max(s, Ordering::Relaxed);
                    votor = s;
                }
            }
            if votor == 0 {
                if let Some(live) = self.cached_live().await {
                    if let Some(s) = json_u64_any(
                        &live,
                        &[
                            "finalizedSlot",
                            "finalized_slot",
                            "votorFinalizedSlot",
                            "votor_finalized_slot",
                        ],
                    )
                    .filter(|&s| s > 0)
                    {
                        self.votor_finalized_slot.fetch_max(s, Ordering::Relaxed);
                        votor = s;
                    }
                }
            }
        }
        if votor > 0 {
            if head_slot > 0 {
                votor.min(head_slot)
            } else {
                votor
            }
        } else {
            head_slot.saturating_sub(FINALIZED_SLOT_LAG)
        }
    }

    /// Hydrates missing/stale accounts from in-process RocksDB NVMe directly into localhost Blood SVM
    /// via binary `POST /market/rpc/seed` (0 external RPC). Skips individual stale/unsure NVMe entries
    /// (allowing `blood-svm` to use its own live RAM copy for those) while still seeding all fresh NVMe
    /// accounts. Returns `true` if at least one fresh account was seeded successfully.
    async fn hydrate_svm_from_nvme(&self, needed_keys: &[String], hint_slot: u64) -> bool {
        if needed_keys.is_empty() || needed_keys.len() > MAX_ACCOUNTS_BATCH {
            return false;
        }
        let mut decoded_keys = Vec::with_capacity(needed_keys.len());
        for k in needed_keys {
            if let Some(pk) = decode_pubkey(k) {
                decoded_keys.push(pk);
            }
        }
        if decoded_keys.is_empty() {
            return false;
        }

        let db = Arc::clone(&self.db);
        let batch_res = tokio::task::spawn_blocking(move || {
            let head = db.indexed_slot().max(db.snapshot_slot());
            let snap_ready = db.is_snapshot_ready();
            let accounts = db.multi_get_accounts_arc(&decoded_keys)?;
            Ok::<_, anyhow::Error>((head, snap_ready, decoded_keys, accounts))
        })
        .await;

        let Ok(Ok((head, snap_ready, keys, accounts))) = batch_res else {
            return false;
        };

        let mut seed_records: Vec<([u8; 32], Option<StoredAccount>)> =
            Vec::with_capacity(keys.len());
        let mut seed_slot = head.max(hint_slot);

        for (pk, maybe_acct) in keys.into_iter().zip(accounts.into_iter()) {
            match maybe_acct {
                Some(acct) if acct.sure && !acct.stale => {
                    seed_slot = seed_slot.max(acct.slot);
                    if acct.lamports == 0 {
                        seed_records.push((pk, None));
                    } else {
                        seed_records.push((pk, Some((*acct).clone())));
                    }
                }
                None if snap_ready => {
                    seed_records.push((pk, None));
                }
                _ => {
                    // Skip stale/unsure NVMe accounts so blood-svm keeps its live RAM copy
                    // while all remaining fresh NVMe accounts are still seeded cleanly.
                    continue;
                }
            }
        }

        if seed_records.is_empty() {
            return false;
        }

        if seed_slot == 0 {
            seed_slot = self.current_slot().await;
        }
        let payload = encode_binary_seed_batch(seed_slot, &seed_records);
        if payload.len() <= 10 {
            return false;
        }
        self.post_node_ok(
            "/market/rpc/seed",
            "application/octet-stream",
            payload,
            true,
        )
        .await
    }

    // -----------------------------------------------------------------------
    // Core JSON-RPC 2.0 Method Dispatch
    // -----------------------------------------------------------------------

    async fn dispatch_item_with_proof(
        &self,
        item: ParsedItem,
        header_wants_proof: bool,
    ) -> (DispatchOutcome, Option<&'static str>) {
        match item {
            ParsedItem::Invalid(err_resp) => (
                DispatchOutcome {
                    payload: RpcResponsePayload::Json(err_resp),
                    source: "blood-state",
                },
                None,
            ),
            ParsedItem::Valid(req) => {
                let want_proof = header_wants_proof || params_want_blood_proof(&req.params);
                let method = req.method.clone();
                let params = req.params.clone();
                let outcome = self.dispatch_single(req).await;
                self.attach_blood_proof_if_requested(&method, &params, outcome, want_proof)
                    .await
            }
        }
    }

    async fn attach_blood_proof_if_requested(
        &self,
        method: &str,
        params: &Value,
        outcome: DispatchOutcome,
        want_proof: bool,
    ) -> (DispatchOutcome, Option<&'static str>) {
        if !want_proof {
            return (outcome, None);
        }
        // Dedicated proof/ZK methods already return proof payloads directly.
        if matches!(
            method,
            "blood_getProof"
                | "blood_getEpochValidators"
                | "getCompressedAccountProof"
                | "blood_verifyGroth16"
        ) {
            return (outcome, None);
        }

        let mut val = outcome.payload.into_value();
        if val.get("error").is_some() || val.get("result").is_none() {
            return (
                DispatchOutcome {
                    payload: RpcResponsePayload::Json(val),
                    source: outcome.source,
                },
                None,
            );
        }

        let result_slot_hint = val
            .get("result")
            .and_then(|r| {
                r.as_u64()
                    .or_else(|| r.get("context").and_then(|c| c.get("slot")).and_then(Value::as_u64))
                    .or_else(|| r.get("slot").and_then(Value::as_u64))
            });
        let result_compressed_hash = val
            .get("result")
            .and_then(|r| r.get("value"))
            .and_then(|v| v.get("hash"))
            .and_then(Value::as_str)
            .and_then(decode_pubkey);

        let db = Arc::clone(&self.db);
        let signer = Arc::clone(&self.proof_signer);
        let zk = self.zk_watcher();
        let active_bls = self.schedule.active_bls_set();
        let method_owned = method.to_string();
        let params_owned = params.clone();

        let proof_pair: Option<(Value, &'static str)> = tokio::task::spawn_blocking(move || {
            let head = db.indexed_slot().max(db.snapshot_slot());
            match method_owned.as_str() {
                "getBalance" | "getAccountInfo" => {
                    let pk_str = param_arr_get(&params_owned, 0).and_then(Value::as_str)?;
                    let pk = decode_pubkey(pk_str)?;
                    let acct = db.get_account(&pk).ok().flatten();
                    let proof = build_tier2_account_proof_json(
                        &db,
                        &signer,
                        &pk,
                        acct.as_ref(),
                        head,
                        active_bls.as_ref(),
                    );
                    Some((proof, PROOF_TIER_ATTESTATION))
                }
                "getMultipleAccounts" => {
                    let arr = param_arr_get(&params_owned, 0).and_then(Value::as_array)?;
                    let mut proofs = Vec::new();
                    for item in arr.iter().take(16) {
                        if let Some(pk) = item.as_str().and_then(decode_pubkey) {
                            let acct = db.get_account(&pk).ok().flatten();
                            proofs.push(build_tier2_account_proof_json(
                                &db,
                                &signer,
                                &pk,
                                acct.as_ref(),
                                head,
                                active_bls.as_ref(),
                            ));
                        }
                    }
                    Some((
                        json!({
                            "tier": PROOF_TIER_ATTESTATION,
                            "kind": "multipleAccounts",
                            "l1BoundaryNote": L1_BOUNDARY_NOTE,
                            "attestationPubkey": signer.pubkey_base58(),
                            "accounts": proofs,
                        }),
                        PROOF_TIER_ATTESTATION,
                    ))
                }
                "getTransaction" => {
                    let sig_str = param_arr_get(&params_owned, 0).and_then(Value::as_str)?;
                    let sig = decode_signature(sig_str)?;
                    let tx = db.get_tx(&sig).ok().flatten()?;
                    if let Some(rec) = db.get_block_proof(tx.slot).ok().flatten() {
                        Some((
                            build_tier1_block_proof_json(
                                &db,
                                &rec,
                                "tx",
                                0,
                                active_bls.as_ref(),
                                Some(&tx),
                            ),
                            PROOF_TIER_L1,
                        ))
                    } else if let Some(blk) = db.get_block(tx.slot).ok().flatten() {
                        Some((
                            build_unanchored_block_fallback_json(&blk, &signer, Some(&tx)),
                            PROOF_TIER_ATTESTATION,
                        ))
                    } else {
                        None
                    }
                }
                "getBlock" | "getBlockTime" => {
                    let slot = param_arr_get(&params_owned, 0).and_then(Value::as_u64)?;
                    if let Some(rec) = db.get_block_proof(slot).ok().flatten() {
                        Some((
                            build_tier1_block_proof_json(
                                &db,
                                &rec,
                                "block",
                                0,
                                active_bls.as_ref(),
                                None,
                            ),
                            PROOF_TIER_L1,
                        ))
                    } else if let Some(blk) = db.get_block(slot).ok().flatten() {
                        Some((
                            build_unanchored_block_fallback_json(&blk, &signer, None),
                            PROOF_TIER_ATTESTATION,
                        ))
                    } else {
                        None
                    }
                }
                "getCompressedAccount" => {
                    let hash = result_compressed_hash?;
                    let view = zk.get_compressed_account_proof(&hash)?;
                    let val = serde_json::to_value(view).ok()?;
                    Some((val, PROOF_TIER_ZK))
                }
                "getLatestBlockhash" | "getSlot" | "getBlockHeight" => {
                    let kind = if method_owned == "getLatestBlockhash" {
                        "blockhash"
                    } else {
                        "block"
                    };
                    let rec_opt = result_slot_hint
                        .and_then(|s| db.get_block_proof(s).ok().flatten())
                        .or_else(|| db.get_latest_block_proof().ok().flatten());
                    if let Some(rec) = rec_opt {
                        Some((
                            build_tier1_block_proof_json(
                                &db,
                                &rec,
                                kind,
                                0,
                                active_bls.as_ref(),
                                None,
                            ),
                            PROOF_TIER_L1,
                        ))
                    } else if let Some(blk) = result_slot_hint
                        .and_then(|s| db.get_block(s).ok().flatten())
                        .or_else(|| db.get_block(head).ok().flatten())
                    {
                        Some((
                            build_unanchored_block_fallback_json(&blk, &signer, None),
                            PROOF_TIER_ATTESTATION,
                        ))
                    } else {
                        None
                    }
                }
                _ => db.get_latest_block_proof().ok().flatten().map(|rec| {
                    (
                        build_tier1_block_proof_json(
                            &db,
                            &rec,
                            "tip",
                            0,
                            active_bls.as_ref(),
                            None,
                        ),
                        PROOF_TIER_L1,
                    )
                }),
            }
        })
        .await
        .ok()
        .flatten();

        let Some((proof_val, tier)) = proof_pair else {
            return (
                DispatchOutcome {
                    payload: RpcResponsePayload::Json(val),
                    source: outcome.source,
                },
                None,
            );
        };

        if let Some(res_obj) = val.get_mut("result").and_then(Value::as_object_mut) {
            res_obj.insert("bloodProof".to_string(), proof_val);
        } else if let Some(top_obj) = val.as_object_mut() {
            top_obj.insert("bloodProof".to_string(), proof_val);
        }

        (
            DispatchOutcome {
                payload: RpcResponsePayload::Json(val),
                source: outcome.source,
            },
            Some(tier),
        )
    }

    async fn dispatch_single(&self, req: RpcRequest) -> DispatchOutcome {
        let RpcRequest { id, method, params } = req;
        match method.as_str() {
            "getHealth" => {
                let tpl = self.templates.load();
                DispatchOutcome {
                    payload: RpcResponsePayload::Raw(splice_rpc_result_from_value_id(
                        &id,
                        &tpl.health.result_json,
                    )),
                    source: tpl.health.source,
                }
            }
            "getVersion" => {
                let tpl = self.templates.load();
                DispatchOutcome {
                    payload: RpcResponsePayload::Raw(splice_rpc_result_from_value_id(
                        &id,
                        &tpl.version.result_json,
                    )),
                    source: tpl.version.source,
                }
            }
            "getGenesisHash" => self.rpc_get_genesis_hash(id, &params),
            "getMinimumBalanceForRentExemption" => {
                self.rpc_get_minimum_balance_for_rent_exemption(id, &params)
            }
            "getSlot" => self.rpc_get_slot(id, &params).await,
            "getSlotLeader" => self.rpc_get_slot_leader(id, &params).await,
            "getSlotLeaders" => self.rpc_get_slot_leaders(id, &params).await,
            "getLeaderSchedule" => self.rpc_get_leader_schedule(id, &params).await,
            "getVoteAccounts" => self.rpc_get_vote_accounts(id, &params).await,
            "getBlockHeight" => self.rpc_get_block_height(id, &params).await,
            "getEpochInfo" => self.rpc_get_epoch_info(id, &params).await,
            "getEpochSchedule" => self.rpc_get_epoch_schedule(id, &params),
            "getLatestBlockhash" => self.rpc_get_latest_blockhash(id, &params).await,
            "isBlockhashValid" => self.rpc_is_blockhash_valid(id, &params).await,
            "getFeeForMessage" => self.rpc_get_fee_for_message(id, &params).await,
            "getTransactionCount" => self.rpc_get_transaction_count(id, &params).await,
            "getInflationGovernor" => self.rpc_get_inflation_governor(id, &params).await,
            "getInflationRate" => self.rpc_get_inflation_rate(id, &params).await,
            "getInflationReward" => self.rpc_get_inflation_reward(id, &params).await,
            "getSupply" => self.rpc_get_supply(id, &params).await,
            "getLargestAccounts" => self.rpc_get_largest_accounts(id, &params).await,
            "getStakeMinimumDelegation" => {
                self.rpc_get_stake_minimum_delegation(id, &params).await
            }
            "getStakeActivation" => self.rpc_get_stake_activation(id, &params).await,
            "getClusterNodes" => self.rpc_get_cluster_nodes(id, &params).await,
            "getRecentPerformanceSamples" => {
                self.rpc_get_recent_performance_samples(id, &params).await
            }
            "getMaxRetransmitSlot" => self.rpc_get_max_retransmit_slot(id, &params).await,
            "getMaxShredInsertSlot" => self.rpc_get_max_shred_insert_slot(id, &params).await,
            "getBlockCommitment" => self.rpc_get_block_commitment(id, &params).await,
            "getBlockProduction" => self.rpc_get_block_production(id, &params).await,
            "getBlocksWithLimit" => self.rpc_get_blocks_with_limit(id, &params).await,
            "getIdentity" => self.rpc_get_identity(id, &params).await,
            "minimumLedgerSlot" => self.rpc_minimum_ledger_slot(id, &params).await,
            "getHighestSnapshotSlot" => self.rpc_get_highest_snapshot_slot(id, &params),
            "getBalance" => self.rpc_get_balance(id, &params).await,
            "getAccountInfo" => self.rpc_get_account_info(id, &params).await,
            "getMultipleAccounts" => self.rpc_get_multiple_accounts(id, &params).await,
            "getProgramAccounts" => self.rpc_get_program_accounts(id, &params, false).await,
            "getProgramAccountsV2" => self.rpc_get_program_accounts(id, &params, true).await,
            "getTokenAccountsByOwner" => self.rpc_get_token_accounts_by_owner(id, &params).await,
            "getTokenAccountsByDelegate" => {
                self.rpc_get_token_accounts_by_delegate(id, &params).await
            }
            "getTokenAccountBalance" => self.rpc_get_token_account_balance(id, &params).await,
            "getTokenSupply" => self.rpc_get_token_supply(id, &params).await,
            "getTokenLargestAccounts" => self.rpc_get_token_largest_accounts(id, &params).await,
            "getSignaturesForAddress" => self.rpc_get_signatures_for_address(id, &params).await,
            "getSignatureStatuses" => self.rpc_get_signature_statuses(id, &params).await,
            "getTransaction" => self.rpc_get_transaction(id, &params).await,
            "getBlock" => self.rpc_get_block(id, &params).await,
            "getBlockTime" => self.rpc_get_block_time(id, &params).await,
            "getBlocks" => self.rpc_get_blocks(id, &params).await,
            "getFirstAvailableBlock" => self.rpc_get_first_available_block(id, &params).await,
            "getPriorityFeeEstimate" => self.rpc_get_priority_fee_estimate(id, &params).await,
            "getRecentPrioritizationFees" => {
                self.rpc_get_recent_prioritization_fees(id, &params).await
            }
            "blood_getPriorityFees" => self.rpc_blood_get_priority_fees(id, &params).await,
            "sendTransaction" => self.rpc_send_transaction(id, &params).await,
            "simulateTransaction" => self.rpc_simulate_transaction(id, &params).await,
            "sendBundle" => self.rpc_send_bundle(id, &params).await,
            "sendJitoTransaction" => self.rpc_send_jito_transaction(id, &params).await,
            "simulateBundle" => self.rpc_simulate_bundle(id, &params).await,
            "getBundleStatuses" => self.rpc_get_bundle_statuses(id, &params).await,
            "getInflightBundleStatuses" => {
                self.rpc_get_inflight_bundle_statuses(id, &params).await
            }
            "getTipFloor" => self.rpc_get_tip_floor(id, &params).await,
            "getTipAccounts" => {
                if let Some(arr) = params.as_array() {
                    if !arr.is_empty() {
                        return DispatchOutcome {
                            payload: RpcResponsePayload::Json(make_rpc_error(
                                id,
                                ERR_INVALID_PARAMS,
                                "getTipAccounts does not accept parameters",
                                None,
                            )),
                            source: "blood-jito",
                        };
                    }
                } else if !params.is_null() {
                    return DispatchOutcome {
                        payload: RpcResponsePayload::Json(make_rpc_error(
                            id,
                            ERR_INVALID_PARAMS,
                            "getTipAccounts does not accept parameters",
                            None,
                        )),
                        source: "blood-jito",
                    };
                }
                let tpl = self.templates.load();
                DispatchOutcome {
                    payload: RpcResponsePayload::Raw(splice_rpc_result_from_value_id(
                        &id,
                        &tpl.tip_accounts.result_json,
                    )),
                    source: tpl.tip_accounts.source,
                }
            }
            "getAsset" => self.rpc_get_asset(id, &params).await,
            "getAssetsByOwner" => self.rpc_get_assets_by_owner(id, &params).await,
            "blood_getSchedule" => match serde_json::to_value(self.schedule.status()) {
                Ok(val) => DispatchOutcome {
                    payload: RpcResponsePayload::Json(make_rpc_result(id, val)),
                    source: "blood-state",
                },
                Err(err) => DispatchOutcome {
                    payload: RpcResponsePayload::Json(make_rpc_error(
                        id,
                        ERR_INTERNAL_ERROR,
                        &format!("failed to serialize schedule status: {err}"),
                        None,
                    )),
                    source: "blood-state",
                },
            },
            "blood_getLive" => self.rpc_blood_get_live(id).await,
            "blood_getExplorerOverview" => {
                self.rpc_blood_get_explorer_overview(id).await
            }
            "blood_getFundingAncestry" => {
                self.rpc_blood_get_funding_ancestry(id, &params).await
            }
            "blood_getTerminalSpoofs" => {
                self.rpc_blood_get_terminal_spoofs(id, &params).await
            }
            "blood_getProof" => self.rpc_blood_get_proof(id, &params).await,
            "blood_getEpochValidators" => {
                self.rpc_blood_get_epoch_validators(id, &params).await
            }
            "getCompressedAccount" => self.rpc_get_compressed_account(id, &params).await,
            "getCompressedAccountProof" => {
                self.rpc_get_compressed_account_proof(id, &params).await
            }
            "blood_verifyGroth16" => self.rpc_blood_verify_groth16(id, &params).await,
            _ => DispatchOutcome {
                payload: RpcResponsePayload::Json(make_rpc_error(
                    id,
                    ERR_METHOD_NOT_FOUND,
                    &format!("Method not found: {method}"),
                    None,
                )),
                source: "blood-state",
            },
        }
    }

    // -----------------------------------------------------------------------
    // Hot-Path Cached Node & Epoch Methods
    // -----------------------------------------------------------------------

    async fn rpc_get_slot(&self, id: Value, params: &Value) -> DispatchOutcome {
        if let Err(msg) = validate_optional_config_arg(params, 0) {
            return err_outcome(id, ERR_INVALID_PARAMS, msg, "blood-node");
        }
        let commitment = match parse_commitment_from_value(param_arr_get(params, 0)) {
            Ok(c) => c,
            Err(msg) => return err_outcome(id, ERR_INVALID_PARAMS, msg, "blood-node"),
        };
        if let Some((slot, source)) = self.cached_slot().await {
            let out_slot = if commitment == CommitmentLevel::Finalized {
                self.resolve_finalized_slot(slot).await
            } else {
                slot
            };
            return ok_outcome(id, json!(out_slot), source);
        }
        err_outcome(id, ERR_SERVER_ERROR, "Live slot unavailable", "blood-node")
    }

    async fn rpc_get_block_height(&self, id: Value, params: &Value) -> DispatchOutcome {
        if let Err(msg) = validate_optional_config_arg(params, 0) {
            return err_outcome(id, ERR_INVALID_PARAMS, msg, "blood-svm");
        }
        let commitment = match parse_commitment_from_value(param_arr_get(params, 0)) {
            Ok(c) => c,
            Err(msg) => return err_outcome(id, ERR_INVALID_PARAMS, msg, "blood-svm"),
        };
        if let Some(epoch) = self.cached_epoch().await {
            if epoch.get("anchored").and_then(Value::as_bool) == Some(true) {
                if let Some(bh) = json_u64_any(&epoch, &["blockHeight", "block_height"]) {
                    let tip_slot = json_u64_any(&epoch, &["slot", "absoluteSlot"])
                        .unwrap_or_else(|| self.head_slot_local().max(bh));
                    if commitment == CommitmentLevel::Finalized {
                        let fin_slot = self.resolve_finalized_slot(tip_slot).await;
                        let fin_bh = compute_anchored_block_height(fin_slot, Some((tip_slot, bh)));
                        return ok_outcome(id, json!(fin_bh), "blood-svm");
                    }
                    let val = json!(bh);
                    if let Some(baked) = HotTemplate::dynamic_value(&val, "blood-svm") {
                        self.templates.rcu(|old| {
                            let mut next = (**old).clone();
                            next.block_height = Some(baked.clone());
                            next.last_block_height = bh;
                            next
                        });
                    }
                    return ok_outcome(id, val, "blood-svm");
                }
            }
        }
        if let Some(live) = self.cached_live().await {
            if let Some(bh) = parse_live_block_height(&live) {
                if commitment == CommitmentLevel::Finalized {
                    let tip_slot = parse_live_slot(&live).unwrap_or(bh);
                    let fin_slot = self.resolve_finalized_slot(tip_slot).await;
                    let fin_bh = bh.saturating_sub(tip_slot.saturating_sub(fin_slot));
                    return ok_outcome(id, json!(fin_bh), "blood-node");
                }
                return ok_outcome(id, json!(bh), "blood-node");
            }
        }
        let local = self.head_slot_local();
        if local > 0 {
            let out_bh = if commitment == CommitmentLevel::Finalized {
                self.resolve_finalized_slot(local).await
            } else {
                local
            };
            return ok_outcome(id, json!(out_bh), "blood-state");
        }
        err_outcome(
            id,
            ERR_SERVER_ERROR,
            "Block height unavailable",
            "blood-node",
        )
    }

    async fn rpc_get_epoch_info(&self, id: Value, params: &Value) -> DispatchOutcome {
        if let Err(msg) = validate_optional_config_arg(params, 0) {
            return err_outcome(id, ERR_INVALID_PARAMS, msg, "blood-svm");
        }
        if let Some(epoch) = self.cached_epoch().await {
            if let Some((val, bh)) = build_epoch_info_result(&epoch) {
                if let Some(baked) = HotTemplate::dynamic_value(&val, "blood-svm") {
                    self.templates.rcu(|old| {
                        let mut next = (**old).clone();
                        next.epoch_info = Some(baked.clone());
                        next.last_block_height = bh;
                        next
                    });
                }
                return ok_outcome(id, val, "blood-svm");
            }
        }

        let (live_slot, live_height) = match self.cached_live().await {
            Some(live) => (parse_live_slot(&live), parse_live_block_height(&live)),
            None => (None, None),
        };
        let local = self.head_slot_local();
        let (slot, source) = match live_slot {
            Some(s) => (s, "blood-node"),
            None if local > 0 => (local, "blood-state"),
            None => {
                return err_outcome(
                    id,
                    ERR_SERVER_ERROR,
                    "Epoch info unavailable",
                    "blood-node",
                );
            }
        };
        let es = self.schedule.epoch_schedule();
        let ep = es.get_epoch(slot);
        let slot_index = es.get_slot_index_in_epoch(slot);
        let slots_in_epoch = es.get_slots_in_epoch(ep);
        let block_height = live_height.unwrap_or(slot);

        ok_outcome(
            id,
            json!({
                "absoluteSlot": slot,
                "blockHeight": block_height,
                "epoch": ep,
                "slotIndex": slot_index,
                "slotsInEpoch": slots_in_epoch,
                "transactionCount": Value::Null,
            }),
            source,
        )
    }

    async fn rpc_get_latest_blockhash(&self, id: Value, params: &Value) -> DispatchOutcome {
        if let Err(msg) = validate_optional_config_arg(params, 0) {
            return err_outcome(id, ERR_INVALID_PARAMS, msg, "blood-node");
        }
        let commitment = match parse_commitment_from_value(param_arr_get(params, 0)) {
            Ok(c) => c,
            Err(msg) => return err_outcome(id, ERR_INVALID_PARAMS, msg, "blood-node"),
        };

        if commitment == CommitmentLevel::Finalized {
            let tip_slot = self.current_slot().await.max(self.head_slot_local());
            let fin_slot = self.resolve_finalized_slot(tip_slot).await;
            let anchor = self.resolve_block_height_anchor().await;
            let db = Arc::clone(&self.db);
            let fin_blk = tokio::task::spawn_blocking(move || -> anyhow::Result<Option<(u64, String)>> {
                let floor = fin_slot.saturating_sub(128);
                let mut s = fin_slot;
                loop {
                    if let Some(blk) = db.get_block(s)? {
                        if !blk.blockhash.is_empty() {
                            return Ok(Some((blk.slot, blk.blockhash)));
                        }
                    }
                    if s == floor || s == 0 {
                        break;
                    }
                    s -= 1;
                }
                Ok(None)
            })
            .await;

            if let Ok(Ok(Some((blk_slot, blk_hash)))) = fin_blk {
                let last_valid = compute_anchored_block_height(blk_slot, anchor).saturating_add(150);
                return ok_outcome(
                    id,
                    json!({
                        "context": {
                            "apiVersion": RPC_API_VERSION,
                            "slot": blk_slot,
                        },
                        "value": {
                            "blockhash": blk_hash,
                            "lastValidBlockHeight": last_valid,
                        }
                    }),
                    "blood-state",
                );
            }
            // Fall back to cached blockhash with finalized slot context if local block history
            // hasn't retained `fin_slot` yet.
            let (bh_opt, epoch_opt) = tokio::join!(self.cached_blockhash(), self.cached_epoch());
            if let Some(bh) = bh_opt {
                if let Some((_, slot, bh_str, lvh)) = build_latest_blockhash_result(
                    &bh,
                    epoch_opt.as_deref(),
                    self.head_slot_local(),
                ) {
                    let lag = slot.saturating_sub(fin_slot);
                    return ok_outcome(
                        id,
                        json!({
                            "context": {
                                "apiVersion": RPC_API_VERSION,
                                "slot": fin_slot,
                            },
                            "value": {
                                "blockhash": bh_str,
                                "lastValidBlockHeight": lvh.saturating_sub(lag),
                            }
                        }),
                        "blood-node",
                    );
                }
            }
            return err_outcome(
                id,
                ERR_SERVER_ERROR,
                "Finalized blockhash unavailable",
                "blood-state",
            );
        }

        let (bh_opt, epoch_opt) = tokio::join!(self.cached_blockhash(), self.cached_epoch());
        let Some(bh) = bh_opt else {
            return err_outcome(
                id,
                ERR_SERVER_ERROR,
                "Latest blockhash unavailable",
                "blood-node",
            );
        };
        let Some((val, slot, bh_str, lvh)) = build_latest_blockhash_result(
            &bh,
            epoch_opt.as_deref(),
            self.head_slot_local(),
        ) else {
            return err_outcome(
                id,
                ERR_SERVER_ERROR,
                "Invalid blockhash payload from local node",
                "blood-node",
            );
        };

        if let Some(baked) = HotTemplate::dynamic_value(&val, "blood-node") {
            self.templates.rcu(|old| {
                let mut next = (**old).clone();
                next.latest_blockhash = Some(baked.clone());
                if slot > 0 {
                    next.last_live_slot = next.last_live_slot.max(slot);
                }
                next.last_blockhash = Some(bh_str.clone());
                next.last_valid_block_height = lvh;
                next
            });
        }

        ok_outcome(id, val, "blood-node")
    }

    async fn rpc_is_blockhash_valid(&self, id: Value, params: &Value) -> DispatchOutcome {
        let Some(hash) = param_arr_get(params, 0).and_then(Value::as_str) else {
            return err_outcome(id, ERR_INVALID_PARAMS, "Invalid blockhash parameter", "blood-node");
        };
        if decode_pubkey(hash).is_none() {
            return err_outcome(id, ERR_INVALID_PARAMS, "Invalid blockhash parameter", "blood-node");
        }
        if let Err(msg) = validate_optional_config_arg(params, 1) {
            return err_outcome(id, ERR_INVALID_PARAMS, msg, "blood-node");
        }

        let Some(raw) = self
            .fetch_node_json(&format!("/blockhash/{hash}"), true)
            .await
        else {
            return err_outcome(
                id,
                ERR_SERVER_ERROR,
                "Blockhash validity check unavailable",
                "blood-node",
            );
        };
        let Some(valid) = raw.get("valid").and_then(Value::as_bool) else {
            return err_outcome(
                id,
                ERR_SERVER_ERROR,
                "Invalid blockhash validity response from local node",
                "blood-node",
            );
        };
        let slot = match json_u64_any(&raw, &["slot"]).filter(|&s| s > 0) {
            Some(s) => s,
            None => self.current_slot().await,
        };

        ok_outcome(
            id,
            json!({
                "context": {
                    "apiVersion": RPC_API_VERSION,
                    "slot": slot,
                },
                "value": valid,
            }),
            "blood-node",
        )
    }

    // -----------------------------------------------------------------------
    // Direct In-Process RocksDB NVMe Account, Token, Block & Tx Methods
    // -----------------------------------------------------------------------

    async fn rpc_get_balance(&self, id: Value, params: &Value) -> DispatchOutcome {
        let Some(pubkey_str) = param_arr_get(params, 0).and_then(Value::as_str) else {
            return err_outcome(id, ERR_INVALID_PARAMS, "Invalid Solana address", "blood-state");
        };
        let Some(key) = decode_pubkey(pubkey_str) else {
            return err_outcome(id, ERR_INVALID_PARAMS, "Invalid Solana address", "blood-state");
        };
        if let Err(msg) = validate_optional_config_arg(params, 1) {
            return err_outcome(id, ERR_INVALID_PARAMS, msg, "blood-state");
        }
        let commitment = match parse_commitment_from_value(param_arr_get(params, 1)) {
            Ok(c) => c,
            Err(msg) => return err_outcome(id, ERR_INVALID_PARAMS, msg, "blood-state"),
        };

        // Zero-spawn_blocking, zero-clone hot RAM Arc fast-path before touching the blocking threadpool.
        let (head, snap_ready, mut stored): (u64, bool, Option<Arc<StoredAccount>>) =
            if let Some(cached_acct) = self.db.get_account_hot_arc(&key) {
                (
                    self.head_slot_local(),
                    self.db.is_snapshot_ready(),
                    cached_acct,
                )
            } else {
                let db = Arc::clone(&self.db);
                let lookup = tokio::task::spawn_blocking(move || {
                    let head = db.indexed_slot().max(db.snapshot_slot());
                    let snap_ready = db.is_snapshot_ready();
                    let acct = db.get_account(&key)?.map(Arc::new);
                    Ok::<_, anyhow::Error>((head, snap_ready, acct))
                })
                .await;

                match lookup {
                    Ok(Ok(v)) => v,
                    Ok(Err(err)) => {
                        return err_outcome(
                            id,
                            ERR_INTERNAL_ERROR,
                            &format!("state db error: {err}"),
                            "blood-state",
                        );
                    }
                    Err(err) => {
                        return err_outcome(
                            id,
                            ERR_INTERNAL_ERROR,
                            &format!("blocking task error: {err}"),
                            "blood-state",
                        );
                    }
                }
            };

        let finalized_slot = if commitment == CommitmentLevel::Finalized {
            let tip = head.max(self.current_slot().await);
            Some(self.resolve_finalized_slot(tip).await)
        } else {
            None
        };

        // If `finalized` is requested and the local account was written after `finalized_slot`,
        // consult the pre-state undo ring before returning.
        if let Some(fin_slot) = finalized_slot {
            if stored.as_ref().is_some_and(|a| a.slot > fin_slot) {
                if let Some(pre_opt) = self
                    .db
                    .get_account_prestate_at_slot(&key, fin_slot.saturating_add(1))
                {
                    stored = pre_opt.map(Arc::new);
                }
            }
        }

        // Strict correctness invariant: NEVER serve an account with `acct.stale || !acct.sure`
        // as authoritative from `blood-state` (even if memoized at the current slot).
        if let Some(ref acct) = stored {
            if acct.sure && !acct.stale {
                let ctx_slot = finalized_slot.unwrap_or_else(|| head.max(acct.slot));
                return DispatchOutcome {
                    payload: RpcResponsePayload::Raw(splice_balance_response_from_value_id(
                        &id,
                        ctx_slot,
                        acct.lamports,
                    )),
                    source: "blood-state",
                };
            }
        } else if snap_ready {
            let ctx_slot = finalized_slot.unwrap_or(head);
            return DispatchOutcome {
                payload: RpcResponsePayload::Raw(splice_balance_response_from_value_id(
                    &id, ctx_slot, 0,
                )),
                source: "blood-state",
            };
        }

        // Step 1: Check localhost Blood SVM RAM ONLY if not already checked stale at `head`.
        // Strict Item 2a invariant: ONLY accept and write-through SVM state when `bankHashVerified == true`!
        let skip_svm = stored
            .as_ref()
            .is_some_and(|a| a.stale && self.svm_stale_memo.is_checked_at(&key, head));
        if !skip_svm {
            if let Some(svm) = self
                .fetch_node_json(&format!("/market/rpc/balance/{pubkey_str}"), false)
                .await
            {
                if svm.get("known").and_then(Value::as_bool) == Some(true)
                    && svm.get("sure").and_then(Value::as_bool) == Some(true)
                    && svm.get("stale").and_then(Value::as_bool) != Some(true)
                    && svm_bank_hash_verified(&svm)
                {
                    self.svm_stale_memo.remove(&key);
                    let slot = json_u64_any(&svm, &["slot"]).unwrap_or(head);
                    let changed_slot =
                        json_u64_any(&svm, &["changedSlot", "changed_slot"]).unwrap_or(0);
                    let eff_slot = slot.max(changed_slot).max(head);
                    let lamports = json_u64_any(&svm, &["lamports"]).unwrap_or(0);

                    let can_direct_write_through = lamports == 0
                        || stored.as_ref().is_some_and(|prev| {
                            prev.owner == SYSTEM_PROGRAM_ID && prev.data.is_empty()
                        });
                    if can_direct_write_through {
                        let rent_epoch = stored.as_ref().map_or(0, |a| a.rent_epoch);
                        let wt_acct = StoredAccount {
                            slot: eff_slot,
                            lamports,
                            owner: SYSTEM_PROGRAM_ID,
                            executable: false,
                            rent_epoch,
                            sure: true,
                            stale: false,
                            data: Vec::new(),
                        };
                        write_through_svm_accounts(&self.db, true, vec![(key, wt_acct)]).await;
                    } else if !self.node_url.is_empty() {
                        let bg_client = self.client.clone();
                        let bg_node_url = self.node_url.clone();
                        let bg_send_key = self.send_key.clone();
                        let bg_db = Arc::clone(&self.db);
                        let bg_path = format!("/market/rpc/account/{pubkey_str}");
                        tokio::spawn(async move {
                            if let Some(full_svm) = fetch_node_json_with(
                                &bg_client,
                                &bg_node_url,
                                &bg_send_key,
                                &bg_path,
                                false,
                            )
                            .await
                            {
                                if let Some((acct_slot, svm_acct)) =
                                    parse_svm_account_response(&full_svm, eff_slot)
                                {
                                    let wt = svm_acct.unwrap_or_else(|| StoredAccount {
                                        slot: acct_slot,
                                        lamports: 0,
                                        owner: SYSTEM_PROGRAM_ID,
                                        executable: false,
                                        rent_epoch: 0,
                                        sure: true,
                                        stale: false,
                                        data: Vec::new(),
                                    });
                                    write_through_svm_accounts(&bg_db, true, vec![(key, wt)]).await;
                                }
                            }
                        });
                    }

                    let ctx_slot = finalized_slot.unwrap_or(eff_slot);
                    return DispatchOutcome {
                        payload: RpcResponsePayload::Raw(splice_balance_response_from_value_id(
                            &id, ctx_slot, lamports,
                        )),
                        source: "blood-svm",
                    };
                } else if svm_response_is_stale_or_unknown(&svm) {
                    self.svm_stale_memo.record(key, head);
                }
            }
        }

        // Step 2: Refuse to return stale/unsure or unverified `0` SOL balance as authoritative.
        stale_accounts_error_outcome(
            id,
            ACCOUNT_STALE_ERROR_MSG,
            vec![pubkey_str.to_string()],
            "blood-state",
        )
    }

    async fn rpc_get_account_info(&self, id: Value, params: &Value) -> DispatchOutcome {
        let Some(pubkey_str) = param_arr_get(params, 0).and_then(Value::as_str) else {
            return err_outcome(id, ERR_INVALID_PARAMS, "Invalid Solana address", "blood-state");
        };
        let Some(key) = decode_pubkey(pubkey_str) else {
            return err_outcome(id, ERR_INVALID_PARAMS, "Invalid Solana address", "blood-state");
        };
        let (encoding, data_slice) = match parse_account_config(param_arr_get(params, 1)) {
            Ok(cfg) => cfg,
            Err(msg) => return err_outcome(id, ERR_INVALID_PARAMS, msg, "blood-state"),
        };
        let commitment = match parse_commitment_from_value(param_arr_get(params, 1)) {
            Ok(c) => c,
            Err(msg) => return err_outcome(id, ERR_INVALID_PARAMS, msg, "blood-state"),
        };

        // Zero-spawn_blocking, zero-clone hot RAM Arc fast-path + hot mint decimals probe.
        let (head, snap_ready, mut stored, mut mint_decimals): (
            u64,
            bool,
            Option<Arc<StoredAccount>>,
            HashMap<[u8; 32], u8>,
        ) = if let Some(cached_acct) = self.db.get_account_hot_arc(&key) {
            let head = self.head_slot_local();
            let snap_ready = self.db.is_snapshot_ready();
            let mut mint_decimals = HashMap::new();
            if encoding == AccountEncoding::JsonParsed {
                if let Some(ref a) = cached_acct {
                    if a.lamports > 0 {
                        if let Some((mint_pk, _, _, _)) =
                            parse_token_account_meta(&a.owner, &a.data)
                        {
                            if let Some(dec) = self.db.get_mint_decimals_hot(&mint_pk) {
                                mint_decimals.insert(mint_pk, dec);
                            } else if let Some(maybe_mint) = self.db.get_account_hot_arc(&mint_pk)
                            {
                                if let Some(mint_acct) = maybe_mint {
                                    if let Some(dec) = parse_spl_mint_decimals(&mint_acct) {
                                        mint_decimals.insert(mint_pk, dec);
                                    }
                                }
                            } else {
                                let db_m = Arc::clone(&self.db);
                                if let Ok(Ok(map)) = tokio::task::spawn_blocking(move || {
                                    db_m.get_mint_decimals_batch(&[mint_pk])
                                })
                                .await
                                {
                                    mint_decimals = map;
                                }
                            }
                        }
                    }
                }
            }
            (head, snap_ready, cached_acct, mint_decimals)
        } else {
            let db = Arc::clone(&self.db);
            let lookup = tokio::task::spawn_blocking(move || {
                let head = db.indexed_slot().max(db.snapshot_slot());
                let snap_ready = db.is_snapshot_ready();
                let acct = db.get_account(&key)?.map(Arc::new);
                let mut mint_decimals = HashMap::new();
                if encoding == AccountEncoding::JsonParsed {
                    if let Some(ref a) = acct {
                        if a.lamports > 0 {
                            if let Some((mint_pk, _, _, _)) =
                                parse_token_account_meta(&a.owner, &a.data)
                            {
                                if let Some(dec) = db.get_mint_decimals_hot(&mint_pk) {
                                    mint_decimals.insert(mint_pk, dec);
                                } else {
                                    mint_decimals = db.get_mint_decimals_batch(&[mint_pk])?;
                                }
                            }
                        }
                    }
                }
                Ok::<_, anyhow::Error>((head, snap_ready, acct, mint_decimals))
            })
            .await;

            match lookup {
                Ok(Ok(v)) => v,
                Ok(Err(err)) => {
                    return err_outcome(
                        id,
                        ERR_INTERNAL_ERROR,
                        &format!("state db error: {err}"),
                        "blood-state",
                    );
                }
                Err(err) => {
                    return err_outcome(
                        id,
                        ERR_INTERNAL_ERROR,
                        &format!("blocking task error: {err}"),
                        "blood-state",
                    );
                }
            }
        };

        let finalized_slot = if commitment == CommitmentLevel::Finalized {
            let tip = head.max(self.current_slot().await);
            Some(self.resolve_finalized_slot(tip).await)
        } else {
            None
        };

        if let Some(fin_slot) = finalized_slot {
            if stored.as_ref().is_some_and(|a| a.slot > fin_slot) {
                if let Some(pre_opt) = self
                    .db
                    .get_account_prestate_at_slot(&key, fin_slot.saturating_add(1))
                {
                    stored = pre_opt.map(Arc::new);
                }
            }
        }

        let mut source = "blood-state";
        let mut eff_slot = head;

        let is_unresolved = |acct: &Option<Arc<StoredAccount>>| -> bool {
            match acct {
                Some(a) => !a.sure || a.stale,
                None => !snap_ready,
            }
        };

        let mut resolved = !is_unresolved(&stored);

        // Step 1: Check localhost Blood SVM RAM if unresolved and not already memoized stale at `head`.
        // `parse_svm_account_response` enforces `bankHashVerified == true` before accepting or writing through.
        if !resolved {
            let skip_svm = stored
                .as_ref()
                .is_some_and(|a| a.stale && self.svm_stale_memo.is_checked_at(&key, head));
            if !skip_svm {
                if let Some(svm) = self
                    .fetch_node_json(&format!("/market/rpc/account/{pubkey_str}"), false)
                    .await
                {
                    if let Some((svm_slot, svm_acct)) = parse_svm_account_response(&svm, head) {
                        self.svm_stale_memo.remove(&key);
                        eff_slot = eff_slot.max(svm_slot);
                        source = "blood-svm";
                        let wt_acct = svm_acct.clone().unwrap_or_else(|| StoredAccount {
                            slot: svm_slot,
                            lamports: 0,
                            owner: SYSTEM_PROGRAM_ID,
                            executable: false,
                            rent_epoch: 0,
                            sure: true,
                            stale: false,
                            data: Vec::new(),
                        });
                        write_through_svm_accounts(&self.db, true, vec![(key, wt_acct)]).await;
                        stored = svm_acct.map(Arc::new);
                        resolved = true;
                    } else if svm_response_is_stale_or_unknown(&svm) {
                        self.svm_stale_memo.record(key, head);
                    }
                }
            }
        }

        // Step 2: NEVER serve stale/unsure account as authoritative.
        if !resolved {
            return stale_accounts_error_outcome(
                id,
                ACCOUNT_STALE_ERROR_MSG,
                vec![pubkey_str.to_string()],
                "blood-state",
            );
        }

        if encoding == AccountEncoding::JsonParsed {
            if let Some(ref a) = stored {
                if let Some((mint_pk, _, _, _)) = parse_token_account_meta(&a.owner, &a.data) {
                    if !mint_decimals.contains_key(&mint_pk) {
                        if let Some(dec) = self.db.get_mint_decimals_hot(&mint_pk) {
                            mint_decimals.insert(mint_pk, dec);
                        } else if let Some(Some(mint_acct)) =
                            self.db.get_account_hot_arc(&mint_pk)
                        {
                            if let Some(dec) = parse_spl_mint_decimals(&mint_acct) {
                                mint_decimals.insert(mint_pk, dec);
                            }
                        } else {
                            let db_m = Arc::clone(&self.db);
                            if let Ok(Ok(map)) = tokio::task::spawn_blocking(move || {
                                db_m.get_mint_decimals_batch(&[mint_pk])
                            })
                            .await
                            {
                                mint_decimals.extend(map);
                            }
                        }
                    }
                }
            }
        }

        let value = match stored {
            Some(acct) if acct.lamports > 0 => {
                eff_slot = eff_slot.max(acct.slot);
                match encode_account_value(&acct, encoding, data_slice, &mint_decimals) {
                    Ok(v) => v,
                    Err(msg) => return err_outcome(id, ERR_INVALID_PARAMS, msg, source),
                }
            }
            Some(acct) => {
                eff_slot = eff_slot.max(acct.slot);
                Value::Null
            }
            None => Value::Null,
        };

        let ctx_slot = finalized_slot.unwrap_or(eff_slot);
        ok_outcome(
            id,
            json!({
                "context": {
                    "apiVersion": RPC_API_VERSION,
                    "slot": ctx_slot,
                },
                "value": value,
            }),
            source,
        )
    }

    async fn rpc_get_multiple_accounts(&self, id: Value, params: &Value) -> DispatchOutcome {
        let Some(raw_keys) = param_arr_get(params, 0).and_then(Value::as_array) else {
            return err_outcome(
                id,
                ERR_INVALID_PARAMS,
                "params[0] must be an array of up to 100 Solana addresses",
                "blood-state",
            );
        };
        if raw_keys.len() > MAX_ACCOUNTS_BATCH {
            return err_outcome(
                id,
                ERR_INVALID_PARAMS,
                "params[0] must contain at most 100 Solana addresses",
                "blood-state",
            );
        }
        let mut keys = Vec::with_capacity(raw_keys.len());
        let mut key_strs = Vec::with_capacity(raw_keys.len());
        for item in raw_keys {
            let Some(s) = item.as_str() else {
                return err_outcome(
                    id,
                    ERR_INVALID_PARAMS,
                    "Invalid Solana address in list",
                    "blood-state",
                );
            };
            let Some(pk) = decode_pubkey(s) else {
                return err_outcome(
                    id,
                    ERR_INVALID_PARAMS,
                    "Invalid Solana address in list",
                    "blood-state",
                );
            };
            keys.push(pk);
            key_strs.push(s.to_string());
        }
        let (encoding, data_slice) = match parse_account_config(param_arr_get(params, 1)) {
            Ok(cfg) => cfg,
            Err(msg) => return err_outcome(id, ERR_INVALID_PARAMS, msg, "blood-state"),
        };

        if keys.is_empty() {
            let slot = self.current_slot().await;
            return ok_outcome(
                id,
                json!({
                    "context": {
                        "apiVersion": RPC_API_VERSION,
                        "slot": slot,
                    },
                    "value": [],
                }),
                "blood-state",
            );
        }

        // Synchronous hot RAM probe (`get_accounts_hot_all`) before touching `spawn_blocking`.
        let (head, snap_ready, mut accounts, mint_decimals): (
            u64,
            bool,
            Vec<Option<Arc<StoredAccount>>>,
            HashMap<[u8; 32], u8>,
        ) = if let Some(hot_accounts) = self.db.get_accounts_hot_all(&keys) {
            let head = self.head_slot_local();
            let snap_ready = self.db.is_snapshot_ready();
            let mut mint_decimals = HashMap::new();
            if encoding == AccountEncoding::JsonParsed {
                let mut uncached_mints = Vec::new();
                let mut seen = HashSet::new();
                for acct in hot_accounts.iter().flatten() {
                    if acct.lamports > 0 {
                        if let Some((mint_pk, _, _, _)) =
                            parse_token_account_meta(&acct.owner, &acct.data)
                        {
                            if seen.insert(mint_pk) {
                                if let Some(dec) = self.db.get_mint_decimals_hot(&mint_pk) {
                                    mint_decimals.insert(mint_pk, dec);
                                } else if let Some(maybe_mint) =
                                    self.db.get_account_hot_arc(&mint_pk)
                                {
                                    if let Some(mint_acct) = maybe_mint {
                                        if let Some(dec) = parse_spl_mint_decimals(&mint_acct) {
                                            mint_decimals.insert(mint_pk, dec);
                                        }
                                    }
                                } else {
                                    uncached_mints.push(mint_pk);
                                }
                            }
                        }
                    }
                }
                if !uncached_mints.is_empty() {
                    let db_m = Arc::clone(&self.db);
                    if let Ok(Ok(map)) = tokio::task::spawn_blocking(move || {
                        db_m.get_mint_decimals_batch(&uncached_mints)
                    })
                    .await
                    {
                        mint_decimals.extend(map);
                    }
                }
            }
            (head, snap_ready, hot_accounts, mint_decimals)
        } else {
            let db = Arc::clone(&self.db);
            let keys_bg = keys.clone();
            let batch_res = tokio::task::spawn_blocking(move || {
                let head = db.indexed_slot().max(db.snapshot_slot());
                let snap_ready = db.is_snapshot_ready();
                let accounts = db.multi_get_accounts_arc(&keys_bg)?;

                let mut mint_decimals = HashMap::new();
                if encoding == AccountEncoding::JsonParsed {
                    let mut unique_mints = Vec::new();
                    let mut seen = HashSet::new();
                    for acct in accounts.iter().flatten() {
                        if acct.lamports > 0 {
                            if let Some((mint_pk, _, _, _)) =
                                parse_token_account_meta(&acct.owner, &acct.data)
                            {
                                if seen.insert(mint_pk) {
                                    if let Some(dec) = db.get_mint_decimals_hot(&mint_pk) {
                                        mint_decimals.insert(mint_pk, dec);
                                    } else {
                                        unique_mints.push(mint_pk);
                                    }
                                }
                            }
                        }
                    }
                    if !unique_mints.is_empty() {
                        let fetched_mints = db.get_mint_decimals_batch(&unique_mints)?;
                        mint_decimals.extend(fetched_mints);
                    }
                }
                Ok::<_, anyhow::Error>((head, snap_ready, accounts, mint_decimals))
            })
            .await;

            match batch_res {
                Ok(Ok(v)) => v,
                Ok(Err(err)) => {
                    return err_outcome(
                        id,
                        ERR_INTERNAL_ERROR,
                        &format!("state db error: {err}"),
                        "blood-state",
                    );
                }
                Err(err) => {
                    return err_outcome(
                        id,
                        ERR_INTERNAL_ERROR,
                        &format!("blocking task error: {err}"),
                        "blood-state",
                    );
                }
            }
        };

        let mut max_slot = head;
        let mut unresolved_indices = Vec::new();
        let mut svm_query_indices = Vec::new();
        for (idx, maybe_acct) in accounts.iter().enumerate() {
            match maybe_acct {
                Some(a) if a.sure && !a.stale => {
                    max_slot = max_slot.max(a.slot);
                }
                None if snap_ready => {}
                Some(a) if a.stale && self.svm_stale_memo.is_checked_at(&keys[idx], head) => {
                    unresolved_indices.push(idx);
                }
                _ => {
                    unresolved_indices.push(idx);
                    svm_query_indices.push(idx);
                }
            }
        }

        let mut used_svm = false;
        let mut resolved_set: HashSet<usize> = HashSet::new();
        let mut write_through_batch: Vec<([u8; 32], StoredAccount)> = Vec::new();
        if !svm_query_indices.is_empty() {
            let body_lines: String = svm_query_indices
                .iter()
                .map(|&i| key_strs[i].as_str())
                .collect::<Vec<_>>()
                .join("\n");
            if let Some(raw) = self
                .post_node_json(
                    "/market/rpc/accounts",
                    "text/plain; charset=utf-8",
                    body_lines.into_bytes(),
                    true,
                )
                .await
            {
                let batch_slot = json_u64_any(&raw, &["slot"]).unwrap_or(0);
                let batch_verified = svm_bank_hash_verified(&raw);
                if let Some(arr) = raw.get("accounts").and_then(Value::as_array) {
                    if arr.len() == svm_query_indices.len() {
                        for (&orig_idx, item) in svm_query_indices.iter().zip(arr.iter()) {
                            let pk = keys[orig_idx];
                            if let Some((slot, svm_acct)) = parse_svm_account_response_with_batch(
                                item,
                                batch_slot,
                                batch_verified,
                            ) {
                                self.svm_stale_memo.remove(&pk);
                                max_slot = max_slot.max(slot);
                                let wt_acct = svm_acct.clone().unwrap_or_else(|| StoredAccount {
                                    slot,
                                    lamports: 0,
                                    owner: SYSTEM_PROGRAM_ID,
                                    executable: false,
                                    rent_epoch: 0,
                                    sure: true,
                                    stale: false,
                                    data: Vec::new(),
                                });
                                write_through_batch.push((pk, wt_acct));
                                accounts[orig_idx] = svm_acct.map(Arc::new);
                                resolved_set.insert(orig_idx);
                                used_svm = true;
                            } else if svm_response_is_stale_or_unknown(item) {
                                self.svm_stale_memo.record(pk, head);
                            }
                        }
                    }
                }
            }
        }

        if !write_through_batch.is_empty() {
            write_through_svm_accounts(&self.db, true, write_through_batch).await;
        }

        // Strict correctness invariant: NEVER silently serve stale/unsure entries in a batch.
        let mut stale_accounts: Vec<String> = Vec::new();
        let mut seen_stale: HashSet<String> = HashSet::new();
        for &idx in &unresolved_indices {
            if !resolved_set.contains(&idx) && seen_stale.insert(key_strs[idx].clone()) {
                stale_accounts.push(key_strs[idx].clone());
            }
        }
        if !stale_accounts.is_empty() {
            return stale_accounts_error_outcome(
                id,
                ACCOUNT_STALE_ERROR_MSG,
                stale_accounts,
                "blood-state",
            );
        }

        let mut values = Vec::with_capacity(accounts.len());
        for maybe_acct in accounts {
            match maybe_acct {
                Some(acct) if acct.lamports > 0 => {
                    max_slot = max_slot.max(acct.slot);
                    match encode_account_value(&acct, encoding, data_slice, &mint_decimals) {
                        Ok(v) => values.push(v),
                        Err(msg) => {
                            return err_outcome(id, ERR_INVALID_PARAMS, msg, "blood-state");
                        }
                    }
                }
                Some(acct) => {
                    max_slot = max_slot.max(acct.slot);
                    values.push(Value::Null);
                }
                None => values.push(Value::Null),
            }
        }

        let source = if used_svm && unresolved_indices.len() == values.len() {
            "blood-svm"
        } else if used_svm {
            "mixed"
        } else {
            "blood-state"
        };

        ok_outcome(
            id,
            json!({
                "context": {
                    "apiVersion": RPC_API_VERSION,
                    "slot": max_slot,
                },
                "value": values,
            }),
            source,
        )
    }

    async fn rpc_get_token_accounts_by_owner(&self, id: Value, params: &Value) -> DispatchOutcome {
        let Some(owner_str) = param_arr_get(params, 0).and_then(Value::as_str) else {
            return err_outcome(
                id,
                ERR_INVALID_PARAMS,
                "Expected [ownerAddress, { mint } | { programId }, config?]",
                "blood-state",
            );
        };
        let Some(owner_key) = decode_pubkey(owner_str) else {
            return err_outcome(id, ERR_INVALID_PARAMS, "Invalid owner address", "blood-state");
        };
        let Some(filter_obj) = param_arr_get(params, 1).and_then(Value::as_object) else {
            return err_outcome(
                id,
                ERR_INVALID_PARAMS,
                "Expected [ownerAddress, { mint } | { programId }, config?]",
                "blood-state",
            );
        };

        let raw_mint = filter_obj.get("mint").filter(|v| !v.is_null());
        let raw_program = filter_obj.get("programId").filter(|v| !v.is_null());
        if (raw_mint.is_none() && raw_program.is_none())
            || (raw_mint.is_some() && raw_program.is_some())
        {
            return err_outcome(
                id,
                ERR_INVALID_PARAMS,
                "Filter must specify exactly one of mint or programId",
                "blood-state",
            );
        }

        let mint_filter = match raw_mint {
            Some(v) => {
                let Some(s) = v.as_str().and_then(decode_pubkey) else {
                    return err_outcome(
                        id,
                        ERR_INVALID_PARAMS,
                        "Invalid mint filter address",
                        "blood-state",
                    );
                };
                Some(s)
            }
            None => None,
        };

        let mut unsupported_program = false;
        let program_filter: Option<u8> = match raw_program {
            Some(v) => {
                let Some(pk) = v.as_str().and_then(decode_pubkey) else {
                    return err_outcome(
                        id,
                        ERR_INVALID_PARAMS,
                        "Invalid programId filter address",
                        "blood-state",
                    );
                };
                if pk == SPL_TOKEN_PROGRAM_ID {
                    Some(TOKEN_PROGRAM_TAG_SPL)
                } else if pk == TOKEN_2022_PROGRAM_ID {
                    Some(TOKEN_PROGRAM_TAG_2022)
                } else {
                    unsupported_program = true;
                    None
                }
            }
            None => None,
        };

        let (encoding, data_slice) = match parse_account_config(param_arr_get(params, 2)) {
            Ok(cfg) => cfg,
            Err(msg) => return err_outcome(id, ERR_INVALID_PARAMS, msg, "blood-state"),
        };

        if unsupported_program {
            let slot = self.current_slot().await;
            return ok_outcome(
                id,
                json!({
                    "context": {
                        "apiVersion": RPC_API_VERSION,
                        "slot": slot,
                    },
                    "value": [],
                }),
                "blood-state",
            );
        }

        // 1. Synchronous zero-`spawn_blocking` HOT RAM fast-path:
        //    Probe `get_owner_tokens_hot` -> `get_accounts_hot_all` -> `get_mint_decimals_hot` / `get_account_hot_arc`.
        let mut hot_hit: Option<(
            u64,
            bool,
            Vec<(CachedOwnerToken, Arc<StoredAccount>)>,
            HashMap<[u8; 32], u8>,
        )> = None;

        if let Some(entries) = self.db.get_owner_tokens_hot(
            &owner_key,
            program_filter,
            mint_filter.as_ref(),
            MAX_TOKENS_LIMIT,
        ) {
            let head = self.head_slot_local();
            let snap_ready = self.db.is_snapshot_ready();
            if entries.is_empty() {
                hot_hit = Some((head, snap_ready, Vec::new(), HashMap::new()));
            } else {
                let token_keys: Vec<[u8; 32]> = entries.iter().map(|e| e.token_account).collect();
                if let Some(token_accts) = self.db.get_accounts_hot_all(&token_keys) {
                    let mut all_mints_warm = true;
                    let mut mint_decimals = HashMap::new();
                    if encoding == AccountEncoding::JsonParsed {
                        for e in &entries {
                            if mint_decimals.contains_key(&e.mint) {
                                continue;
                            }
                            if let Some(dec) = self.db.get_mint_decimals_hot(&e.mint) {
                                mint_decimals.insert(e.mint, dec);
                            } else if let Some(maybe_mint) = self.db.get_account_hot_arc(&e.mint) {
                                let dec = maybe_mint
                                    .as_deref()
                                    .and_then(parse_spl_mint_decimals)
                                    .unwrap_or(0);
                                mint_decimals.insert(e.mint, dec);
                            } else {
                                all_mints_warm = false;
                                break;
                            }
                        }
                    }
                    if all_mints_warm {
                        let mut paired = Vec::with_capacity(entries.len());
                        for (entry, maybe_acct) in entries.into_iter().zip(token_accts.into_iter())
                        {
                            if let Some(acct) = maybe_acct {
                                if acct.lamports > 0 {
                                    paired.push((entry, acct));
                                }
                            }
                        }
                        hot_hit = Some((head, snap_ready, paired, mint_decimals));
                    }
                }
            }
        }

        // 2. Cold miss path: ONE `spawn_blocking` with ONE coalesced `multi_get_accounts_arc` wave
        //    fetching `token_keys ∪ uncached_mints` together (cuts 2 sequential NVMe waves to 1).
        let (head, snap_ready, mut paired, mint_decimals) = if let Some(warm) = hot_hit {
            warm
        } else {
            let db = Arc::clone(&self.db);
            let query_res = tokio::task::spawn_blocking(move || {
                let head = db.indexed_slot().max(db.snapshot_slot());
                let snap_ready = db.is_snapshot_ready();
                let entries = db.get_owner_tokens_cached(
                    &owner_key,
                    program_filter,
                    mint_filter.as_ref(),
                    MAX_TOKENS_LIMIT,
                )?;
                if entries.is_empty() {
                    return Ok::<_, anyhow::Error>((head, snap_ready, Vec::new(), HashMap::new()));
                }

                let token_count = entries.len();
                let mut combined: Vec<[u8; 32]> = Vec::with_capacity(token_count + 32);
                for e in &entries {
                    combined.push(e.token_account);
                }

                let mut mint_decimals: HashMap<[u8; 32], u8> = HashMap::new();
                let mut uncached_mints: Vec<[u8; 32]> = Vec::new();
                if encoding == AccountEncoding::JsonParsed {
                    let mut seen_mints: HashSet<[u8; 32]> = HashSet::new();
                    for e in &entries {
                        if seen_mints.insert(e.mint) {
                            if let Some(dec) = db.get_mint_decimals_hot(&e.mint) {
                                mint_decimals.insert(e.mint, dec);
                            } else {
                                uncached_mints.push(e.mint);
                                combined.push(e.mint);
                            }
                        }
                    }
                }

                // Single coalesced parallel NVMe `multi_get_accounts_arc` wave!
                let all_accts = db.multi_get_accounts_arc(&combined)?;
                let mut acct_iter = all_accts.into_iter();

                let mut paired = Vec::with_capacity(token_count);
                for entry in entries {
                    if let Some(Some(acct)) = acct_iter.next() {
                        if acct.lamports > 0 {
                            paired.push((entry, acct));
                        }
                    }
                }

                for (mint_pk, maybe_mint_acct) in uncached_mints.into_iter().zip(acct_iter) {
                    if let Some(mint_acct) = maybe_mint_acct {
                        if let Some(dec) = parse_spl_mint_decimals(&mint_acct) {
                            mint_decimals.insert(mint_pk, dec);
                        }
                    }
                }

                Ok((head, snap_ready, paired, mint_decimals))
            })
            .await;

            match query_res {
                Ok(Ok(v)) => v,
                Ok(Err(err)) => {
                    return err_outcome(
                        id,
                        ERR_INTERNAL_ERROR,
                        &format!("state db error: {err}"),
                        "blood-state",
                    );
                }
                Err(err) => {
                    return err_outcome(
                        id,
                        ERR_INTERNAL_ERROR,
                        &format!("blocking task error: {err}"),
                        "blood-state",
                    );
                }
            }
        };

        // Enforce stale/unsure invariant on every indexed token account before returning!
        let mut stale_tok_indices: Vec<usize> = Vec::new();
        for (idx, (_, acct)) in paired.iter().enumerate() {
            if acct.stale || !acct.sure {
                stale_tok_indices.push(idx);
            }
        }

        let mut tok_source = "blood-state";
        let mut eff_head = head;
        if !stale_tok_indices.is_empty() {
            let mut resolved_tok: HashSet<usize> = HashSet::new();
            let mut closed_tok: HashSet<usize> = HashSet::new();
            let mut wt_tok: Vec<([u8; 32], StoredAccount)> = Vec::new();

            // Step 1: Localhost Blood SVM batch lookup for stale token accounts.
            let svm_indices: Vec<usize> = stale_tok_indices
                .iter()
                .copied()
                .filter(|&i| !self.svm_stale_memo.is_checked_at(&paired[i].0.token_account, head))
                .collect();
            if !svm_indices.is_empty() {
                let body_lines: String = svm_indices
                    .iter()
                    .map(|&i| encode_pubkey(&paired[i].0.token_account))
                    .collect::<Vec<_>>()
                    .join("\n");
                if let Some(raw) = self
                    .post_node_json(
                        "/market/rpc/accounts",
                        "text/plain; charset=utf-8",
                        body_lines.into_bytes(),
                        true,
                    )
                    .await
                {
                    let batch_slot = json_u64_any(&raw, &["slot"]).unwrap_or(head);
                    let batch_verified = svm_bank_hash_verified(&raw);
                    if let Some(arr) = raw.get("accounts").and_then(Value::as_array) {
                        if arr.len() == svm_indices.len() {
                            for (&orig_idx, item) in svm_indices.iter().zip(arr.iter()) {
                                let pk = paired[orig_idx].0.token_account;
                                if let Some((slot, svm_acct)) =
                                    parse_svm_account_response_with_batch(
                                        item,
                                        batch_slot,
                                        batch_verified,
                                    )
                                {
                                    self.svm_stale_memo.remove(&pk);
                                    eff_head = eff_head.max(slot);
                                    let wt = svm_acct.clone().unwrap_or_else(|| StoredAccount {
                                        slot,
                                        lamports: 0,
                                        owner: SYSTEM_PROGRAM_ID,
                                        executable: false,
                                        rent_epoch: 0,
                                        sure: true,
                                        stale: false,
                                        data: Vec::new(),
                                    });
                                    wt_tok.push((pk, wt));
                                    match svm_acct {
                                        Some(a) if a.lamports > 0 => {
                                            paired[orig_idx].1 = Arc::new(a);
                                        }
                                        _ => {
                                            closed_tok.insert(orig_idx);
                                        }
                                    }
                                    resolved_tok.insert(orig_idx);
                                    tok_source = "blood-svm";
                                } else if svm_response_is_stale_or_unknown(item) {
                                    self.svm_stale_memo.record(pk, head);
                                }
                            }
                        }
                    }
                }
            }

            if !wt_tok.is_empty() {
                write_through_svm_accounts(&self.db, true, wt_tok).await;
            }

            let mut stale_accounts: Vec<String> = Vec::new();
            for &idx in &stale_tok_indices {
                if !resolved_tok.contains(&idx) {
                    stale_accounts.push(encode_pubkey(&paired[idx].0.token_account));
                }
            }
            if !stale_accounts.is_empty() {
                return stale_accounts_error_outcome(
                    id,
                    ACCOUNT_STALE_ERROR_MSG,
                    stale_accounts,
                    "blood-state",
                );
            }

            if !closed_tok.is_empty() {
                let mut filtered = Vec::with_capacity(paired.len());
                for (idx, item) in paired.into_iter().enumerate() {
                    if !closed_tok.contains(&idx) {
                        filtered.push(item);
                    }
                }
                paired = filtered;
            }
        }

        if !paired.is_empty() || snap_ready {
            // 3. Zero-DOM direct byte streaming into a single pre-sized Vec<u8> buffer!
            let streamed = match stream_token_accounts_response(
                &id,
                eff_head,
                owner_str,
                &owner_key,
                &paired,
                encoding,
                data_slice,
                &mint_decimals,
            ) {
                Ok(bytes) => bytes,
                Err(msg) => return err_outcome(id, ERR_INVALID_PARAMS, msg, tok_source),
            };
            return DispatchOutcome {
                payload: RpcResponsePayload::Raw(streamed),
                source: tok_source,
            };
        }

        // Snapshot not ready and owner_tokens empty in RocksDB: check localhost Blood SVM RAM tokens
        // ONLY if the SVM explicitly attests `bankHashVerified == true`!
        if let Some(raw) = self
            .fetch_node_json(&format!("/market/rpc/tokens/{owner_str}"), false)
            .await
        {
            if raw.get("stale").and_then(Value::as_bool) != Some(true)
                && raw.get("known").and_then(Value::as_bool) != Some(false)
                && svm_bank_hash_verified(&raw)
            {
                if let Some(formatted) = format_svm_tokens_fallback(
                    &raw,
                    owner_str,
                    mint_filter.as_ref().map(encode_pubkey).as_deref(),
                    program_filter,
                    encoding,
                    data_slice,
                    eff_head,
                ) {
                    return ok_outcome(id, formatted, "blood-svm");
                }
            }
        }

        stale_accounts_error_outcome(
            id,
            ACCOUNT_STALE_ERROR_MSG,
            vec![owner_str.to_string()],
            "blood-state",
        )
    }

    async fn rpc_get_token_account_balance(&self, id: Value, params: &Value) -> DispatchOutcome {
        let Some(pubkey_str) = param_arr_get(params, 0).and_then(Value::as_str) else {
            return err_outcome(
                id,
                ERR_INVALID_PARAMS,
                "Invalid token account address",
                "blood-state",
            );
        };
        let Some(token_key) = decode_pubkey(pubkey_str) else {
            return err_outcome(
                id,
                ERR_INVALID_PARAMS,
                "Invalid token account address",
                "blood-state",
            );
        };
        if let Err(msg) = validate_optional_config_arg(params, 1) {
            return err_outcome(id, ERR_INVALID_PARAMS, msg, "blood-state");
        }

        let db = Arc::clone(&self.db);
        let res = tokio::task::spawn_blocking(move || {
            let head = db.indexed_slot().max(db.snapshot_slot());
            let snap_ready = db.is_snapshot_ready();
            let acct = db.get_account(&token_key)?;
            Ok::<_, anyhow::Error>((head, snap_ready, acct))
        })
        .await;

        let (head, snap_ready, mut acct_opt) = match res {
            Ok(Ok(v)) => v,
            Ok(Err(err)) => {
                return err_outcome(
                    id,
                    ERR_INTERNAL_ERROR,
                    &format!("state db error: {err}"),
                    "blood-state",
                );
            }
            Err(err) => {
                return err_outcome(
                    id,
                    ERR_INTERNAL_ERROR,
                    &format!("blocking task error: {err}"),
                    "blood-state",
                );
            }
        };

        let mut source = "blood-state";
        let mut eff_slot = head;
        let unresolved = match &acct_opt {
            Some(a) => a.stale || !a.sure,
            None => !snap_ready,
        };
        if unresolved {
            let mut fixed = false;
            if let Some(svm) = self
                .fetch_node_json(&format!("/market/rpc/account/{pubkey_str}"), false)
                .await
            {
                if let Some((slot, svm_acct)) = parse_svm_account_response(&svm, head) {
                    eff_slot = eff_slot.max(slot);
                    let wt = svm_acct.clone().unwrap_or_else(|| StoredAccount {
                        slot,
                        lamports: 0,
                        owner: SYSTEM_PROGRAM_ID,
                        executable: false,
                        rent_epoch: 0,
                        sure: true,
                        stale: false,
                        data: Vec::new(),
                    });
                    write_through_svm_accounts(&self.db, true, vec![(token_key, wt)]).await;
                    acct_opt = svm_acct;
                    source = "blood-svm";
                    fixed = true;
                }
            }
            if !fixed {
                return stale_accounts_error_outcome(
                    id,
                    ACCOUNT_STALE_ERROR_MSG,
                    vec![pubkey_str.to_string()],
                    "blood-state",
                );
            }
        }

        let Some(acct) = acct_opt.filter(|a| a.lamports > 0) else {
            return err_outcome(
                id,
                ERR_INVALID_PARAMS,
                "Invalid param: could not find account",
                source,
            );
        };
        let Some((mint_pk, _, amount, _)) = parse_token_account_meta(&acct.owner, &acct.data)
        else {
            return err_outcome(
                id,
                ERR_INVALID_PARAMS,
                "Invalid param: not a Token account",
                source,
            );
        };
        let db_dec = Arc::clone(&self.db);
        let mint_res = tokio::task::spawn_blocking(move || -> anyhow::Result<Option<u8>> {
            let Some(mint_acct) = db_dec.get_account(&mint_pk)? else {
                return Ok(None);
            };
            if mint_acct.stale || !mint_acct.sure {
                return Ok(None);
            }
            let dec_map = db_dec.get_mint_decimals_batch(&[mint_pk])?;
            Ok(dec_map.get(&mint_pk).copied())
        })
        .await;

        let decimals = match mint_res {
            Ok(Ok(Some(d))) => d,
            Ok(Ok(None)) => {
                return stale_accounts_error_outcome(
                    id,
                    "mint decimals unknown or mint account stale",
                    vec![encode_pubkey(&mint_pk)],
                    "blood-state",
                );
            }
            Ok(Err(err)) => {
                return err_outcome(
                    id,
                    ERR_INTERNAL_ERROR,
                    &format!("state db error: {err}"),
                    "blood-state",
                );
            }
            Err(err) => {
                return err_outcome(
                    id,
                    ERR_INTERNAL_ERROR,
                    &format!("blocking task error: {err}"),
                    "blood-state",
                );
            }
        };

        ok_outcome(
            id,
            json!({
                "context": {
                    "apiVersion": RPC_API_VERSION,
                    "slot": eff_slot.max(acct.slot),
                },
                "value": token_amount_json(amount, decimals),
            }),
            source,
        )
    }

    async fn rpc_get_token_supply(&self, id: Value, params: &Value) -> DispatchOutcome {
        let Some(mint_str) = param_arr_get(params, 0).and_then(Value::as_str) else {
            return err_outcome(
                id,
                ERR_INVALID_PARAMS,
                "Invalid token mint address",
                "blood-state",
            );
        };
        let Some(mint_key) = decode_pubkey(mint_str) else {
            return err_outcome(
                id,
                ERR_INVALID_PARAMS,
                "Invalid token mint address",
                "blood-state",
            );
        };
        if let Err(msg) = validate_optional_config_arg(params, 1) {
            return err_outcome(id, ERR_INVALID_PARAMS, msg, "blood-state");
        }

        let db = Arc::clone(&self.db);
        let res = tokio::task::spawn_blocking(move || {
            let head = db.indexed_slot().max(db.snapshot_slot());
            let snap_ready = db.is_snapshot_ready();
            let acct = db.get_account(&mint_key)?;
            Ok::<_, anyhow::Error>((head, snap_ready, acct))
        })
        .await;

        let (head, snap_ready, mut acct_opt) = match res {
            Ok(Ok(v)) => v,
            Ok(Err(err)) => {
                return err_outcome(
                    id,
                    ERR_INTERNAL_ERROR,
                    &format!("state db error: {err}"),
                    "blood-state",
                );
            }
            Err(err) => {
                return err_outcome(
                    id,
                    ERR_INTERNAL_ERROR,
                    &format!("blocking task error: {err}"),
                    "blood-state",
                );
            }
        };

        let mut source = "blood-state";
        let mut eff_slot = head;
        let unresolved = match &acct_opt {
            Some(a) => a.stale || !a.sure,
            None => !snap_ready,
        };
        if unresolved {
            let mut fixed = false;
            if let Some(svm) = self
                .fetch_node_json(&format!("/market/rpc/account/{mint_str}"), false)
                .await
            {
                if let Some((slot, svm_acct)) = parse_svm_account_response(&svm, head) {
                    eff_slot = eff_slot.max(slot);
                    let wt = svm_acct.clone().unwrap_or_else(|| StoredAccount {
                        slot,
                        lamports: 0,
                        owner: SYSTEM_PROGRAM_ID,
                        executable: false,
                        rent_epoch: 0,
                        sure: true,
                        stale: false,
                        data: Vec::new(),
                    });
                    write_through_svm_accounts(&self.db, true, vec![(mint_key, wt)]).await;
                    acct_opt = svm_acct;
                    source = "blood-svm";
                    fixed = true;
                }
            }
            if !fixed {
                return stale_accounts_error_outcome(
                    id,
                    ACCOUNT_STALE_ERROR_MSG,
                    vec![mint_str.to_string()],
                    "blood-state",
                );
            }
        }

        let Some(acct) = acct_opt.filter(|a| a.lamports > 0) else {
            return err_outcome(
                id,
                ERR_INVALID_PARAMS,
                "Invalid param: could not find account",
                source,
            );
        };
        let Some(mint) = parse_spl_mint_account(&acct.owner, &acct.data) else {
            return err_outcome(
                id,
                ERR_INVALID_PARAMS,
                "Invalid param: not a Token mint",
                source,
            );
        };
        ok_outcome(
            id,
            json!({
                "context": {
                    "apiVersion": RPC_API_VERSION,
                    "slot": eff_slot.max(acct.slot),
                },
                "value": token_amount_json(mint.supply, mint.decimals),
            }),
            source,
        )
    }

    async fn rpc_get_signatures_for_address(&self, id: Value, params: &Value) -> DispatchOutcome {
        let Some(addr_str) = param_arr_get(params, 0).and_then(Value::as_str) else {
            return err_outcome(id, ERR_INVALID_PARAMS, "Invalid Solana address", "blood-state");
        };
        let Some(addr) = decode_pubkey(addr_str) else {
            return err_outcome(id, ERR_INVALID_PARAMS, "Invalid Solana address", "blood-state");
        };

        let mut limit = MAX_SIGS_LIMIT;
        let mut before: Option<[u8; 64]> = None;
        let mut until: Option<[u8; 64]> = None;
        let mut include_unverified = false;

        if let Some(cfg_val) = param_arr_get(params, 1).filter(|v| !v.is_null()) {
            let Some(cfg) = cfg_val.as_object() else {
                return err_outcome(
                    id,
                    ERR_INVALID_PARAMS,
                    "Optional config parameter must be an object",
                    "blood-state",
                );
            };
            if let Some(lim_val) = cfg.get("limit").filter(|v| !v.is_null()) {
                let Some(lim) = lim_val.as_u64() else {
                    return err_outcome(
                        id,
                        ERR_INVALID_PARAMS,
                        "limit must be a positive integer <= 1000",
                        "blood-state",
                    );
                };
                if lim == 0 || lim > MAX_SIGS_LIMIT as u64 {
                    return err_outcome(
                        id,
                        ERR_INVALID_PARAMS,
                        "limit must be a positive integer <= 1000",
                        "blood-state",
                    );
                }
                limit = lim as usize;
            }
            if let Some(b_val) = cfg.get("before").filter(|v| !v.is_null()) {
                let Some(sig) = b_val.as_str().and_then(decode_signature) else {
                    return err_outcome(
                        id,
                        ERR_INVALID_PARAMS,
                        "Invalid before signature",
                        "blood-state",
                    );
                };
                before = Some(sig);
            }
            if let Some(u_val) = cfg.get("until").filter(|v| !v.is_null()) {
                let Some(sig) = u_val.as_str().and_then(decode_signature) else {
                    return err_outcome(
                        id,
                        ERR_INVALID_PARAMS,
                        "Invalid until signature",
                        "blood-state",
                    );
                };
                until = Some(sig);
            }
            if let Some(inc_val) = cfg.get("includeUnverified").filter(|v| !v.is_null()) {
                let Some(b) = inc_val.as_bool() else {
                    return err_outcome(
                        id,
                        ERR_INVALID_PARAMS,
                        "includeUnverified must be a boolean",
                        "blood-state",
                    );
                };
                include_unverified = b;
            }
        }

        let db = Arc::clone(&self.db);
        let res = tokio::task::spawn_blocking(move || {
            db.get_signatures_for_address(&addr, limit, before.as_ref(), until.as_ref())
        })
        .await;

        match res {
            Ok(Ok(rows)) => {
                if !include_unverified {
                    let unverified: Vec<Value> = rows
                        .iter()
                        .filter(|r| !r.exec_verified)
                        .map(|r| {
                            json!({
                                "signature": encode_signature(&r.signature),
                                "slot": r.slot,
                            })
                        })
                        .collect();
                    if !unverified.is_empty() {
                        return err_outcome_with_data(
                            id,
                            ERR_ACCOUNT_STALE,
                            UNVERIFIED_TX_ERROR_MSG,
                            json!({ "unverifiedSignatures": unverified }),
                            "blood-state",
                        );
                    }
                }

                let items: Vec<Value> = rows
                    .into_iter()
                    .map(|r| {
                        let block_time = if r.block_time > 0 {
                            json!(r.block_time)
                        } else {
                            Value::Null
                        };
                        let mut obj = Map::new();
                        obj.insert("signature".to_string(), json!(encode_signature(&r.signature)));
                        obj.insert("slot".to_string(), json!(r.slot));
                        if r.exec_verified {
                            obj.insert("err".to_string(), err_option_to_json(r.err));
                        }
                        obj.insert("memo".to_string(), Value::Null);
                        obj.insert("blockTime".to_string(), block_time);
                        obj.insert("confirmationStatus".to_string(), json!("confirmed"));
                        if include_unverified {
                            obj.insert("execVerified".to_string(), json!(r.exec_verified));
                        }
                        Value::Object(obj)
                    })
                    .collect();
                ok_outcome(id, Value::Array(items), "blood-state")
            }
            Ok(Err(err)) => err_outcome(
                id,
                ERR_INTERNAL_ERROR,
                &format!("state db error: {err}"),
                "blood-state",
            ),
            Err(err) => err_outcome(
                id,
                ERR_INTERNAL_ERROR,
                &format!("blocking task error: {err}"),
                "blood-state",
            ),
        }
    }

    async fn rpc_get_signature_statuses(&self, id: Value, params: &Value) -> DispatchOutcome {
        let Some(raw_sigs) = param_arr_get(params, 0).and_then(Value::as_array) else {
            return err_outcome(
                id,
                ERR_INVALID_PARAMS,
                "params[0] must be an array of 1 to 256 transaction signatures",
                "blood-state",
            );
        };
        if raw_sigs.is_empty() || raw_sigs.len() > MAX_STATUSES_BATCH {
            return err_outcome(
                id,
                ERR_INVALID_PARAMS,
                "params[0] must be an array of 1 to 256 transaction signatures",
                "blood-state",
            );
        }
        if let Err(msg) = validate_optional_config_arg(params, 1) {
            return err_outcome(id, ERR_INVALID_PARAMS, msg, "blood-state");
        }
        let mut include_unverified = false;
        if let Some(cfg) = param_arr_get(params, 1).and_then(Value::as_object) {
            if let Some(inc_val) = cfg.get("includeUnverified").filter(|v| !v.is_null()) {
                let Some(b) = inc_val.as_bool() else {
                    return err_outcome(
                        id,
                        ERR_INVALID_PARAMS,
                        "includeUnverified must be a boolean",
                        "blood-state",
                    );
                };
                include_unverified = b;
            }
        }

        let mut sig_strs = Vec::with_capacity(raw_sigs.len());
        let mut decoded_sigs = Vec::with_capacity(raw_sigs.len());
        for item in raw_sigs {
            let Some(s) = item.as_str() else {
                return err_outcome(
                    id,
                    ERR_INVALID_PARAMS,
                    "Invalid transaction signature",
                    "blood-state",
                );
            };
            let Some(sig) = decode_signature(s) else {
                return err_outcome(
                    id,
                    ERR_INVALID_PARAMS,
                    "Invalid transaction signature",
                    "blood-state",
                );
            };
            sig_strs.push(s.to_string());
            decoded_sigs.push(sig);
        }

        let db = Arc::clone(&self.db);
        let sigs_bg = decoded_sigs.clone();
        let db_res = tokio::task::spawn_blocking(move || {
            let head = db.indexed_slot().max(db.snapshot_slot());
            let mut rows = Vec::with_capacity(sigs_bg.len());
            for sig in &sigs_bg {
                let st = db
                    .get_tx(sig)?
                    .map(|tx| (tx.slot, tx.err, tx.exec_verified));
                rows.push(st);
            }
            Ok::<_, anyhow::Error>((head, rows))
        })
        .await;

        let (head, db_statuses) = match db_res {
            Ok(Ok(v)) => v,
            Ok(Err(err)) => {
                return err_outcome(
                    id,
                    ERR_INTERNAL_ERROR,
                    &format!("state db error: {err}"),
                    "blood-state",
                );
            }
            Err(err) => {
                return err_outcome(
                    id,
                    ERR_INTERNAL_ERROR,
                    &format!("blocking task error: {err}"),
                    "blood-state",
                );
            }
        };

        let tip_slot = head.max(self.current_slot().await);
        let finalized_slot = self.resolve_finalized_slot(tip_slot).await;

        let mut results: Vec<Value> = vec![Value::Null; sig_strs.len()];
        let mut unresolved = Vec::new();
        let mut in_db_unverified: HashMap<usize, u64> = HashMap::new();
        let mut sources: Vec<&'static str> = Vec::new();
        let mut max_slot = head;

        for (idx, maybe_st) in db_statuses.into_iter().enumerate() {
            match maybe_st {
                Some((slot, err_opt, true)) => {
                    max_slot = max_slot.max(slot);
                    let err_val = err_option_to_json(err_opt);
                    let status_val = if err_val.is_null() {
                        json!({ "Ok": Value::Null })
                    } else {
                        json!({ "Err": &err_val })
                    };
                    let conf_status = if finalized_slot > 0 && slot <= finalized_slot {
                        "finalized"
                    } else {
                        "confirmed"
                    };
                    results[idx] = json!({
                        "slot": slot,
                        "confirmations": Value::Null,
                        "err": err_val,
                        "confirmationStatus": conf_status,
                        "status": status_val,
                    });
                    sources.push("blood-state");
                }
                Some((slot, _err_opt, false)) => {
                    // NEVER return `null` (which means "never landed") OR `err: null` for a
                    // known unexecuted raw-block tx (`exec_verified == false`).
                    max_slot = max_slot.max(slot);
                    in_db_unverified.insert(idx, slot);
                    unresolved.push(idx);
                }
                None => {
                    unresolved.push(idx);
                }
            }
        }

        // Tier 2: Localhost Blood SVM batch POST /market/rpc/statuses for unresolved signatures.
        let mut still_unresolved = Vec::new();
        let mut verified_cache_updates: Vec<([u8; 64], Option<String>)> = Vec::new();
        if !unresolved.is_empty() {
            let body: String = unresolved
                .iter()
                .map(|&i| sig_strs[i].as_str())
                .collect::<Vec<_>>()
                .join("\n");
            if let Some(raw) = self
                .post_node_json(
                    "/market/rpc/statuses",
                    "text/plain; charset=utf-8",
                    body.into_bytes(),
                    true,
                )
                .await
            {
                if let Some(batch_slot) = json_u64_any(&raw, &["slot"]) {
                    max_slot = max_slot.max(batch_slot);
                }
                if let Some(arr) = raw.get("statuses").and_then(Value::as_array) {
                    if arr.len() == unresolved.len() {
                        for (&orig_idx, item) in unresolved.iter().zip(arr.iter()) {
                            let found = item.get("found").and_then(Value::as_bool) == Some(true);
                            let item_slot = json_u64_any(item, &["slot"]);
                            let ok_opt = item.get("ok").and_then(Value::as_bool);
                            if found {
                                if let (Some(slot), Some(ok)) = (item_slot, ok_opt) {
                                    max_slot = max_slot.max(slot);
                                    let err_val = if ok {
                                        Value::Null
                                    } else {
                                        item.get("err")
                                            .cloned()
                                            .filter(|v| !v.is_null())
                                            .unwrap_or_else(|| json!({ "Custom": 0 }))
                                    };
                                    let err_str = if err_val.is_null() {
                                        None
                                    } else {
                                        Some(err_val.to_string())
                                    };
                                    if in_db_unverified.remove(&orig_idx).is_some() {
                                        verified_cache_updates
                                            .push((decoded_sigs[orig_idx], err_str));
                                    }
                                    let status_val = if err_val.is_null() {
                                        json!({ "Ok": Value::Null })
                                    } else {
                                        json!({ "Err": &err_val })
                                    };
                                    let conf_status =
                                        if finalized_slot > 0 && slot <= finalized_slot {
                                            "finalized"
                                        } else {
                                            "confirmed"
                                        };
                                    results[orig_idx] = json!({
                                        "slot": slot,
                                        "confirmations": Value::Null,
                                        "err": err_val,
                                        "confirmationStatus": conf_status,
                                        "status": status_val,
                                    });
                                    sources.push("blood-svm");
                                    continue;
                                }
                            }
                            still_unresolved.push(orig_idx);
                        }
                    } else {
                        still_unresolved = unresolved;
                    }
                } else {
                    still_unresolved = unresolved;
                }
            } else {
                still_unresolved = unresolved;
            }
        }

        // Persist newly verified statuses back to `StateDb` atomically.
        if !verified_cache_updates.is_empty() {
            let db_upd = Arc::clone(&self.db);
            let _ = tokio::task::spawn_blocking(move || {
                for (sig, err_opt) in verified_cache_updates {
                    let _ = db_upd.update_tx_verified_status(&sig, err_opt);
                }
            })
            .await;
        }

        // Item 2c: Known signatures in `CF_TXS` with `exec_verified == false` MUST NEVER return `null`!
        if !in_db_unverified.is_empty() {
            let mut remaining_unverified: Vec<(usize, u64)> =
                in_db_unverified.iter().map(|(&i, &s)| (i, s)).collect();
            remaining_unverified.sort_unstable_by_key(|&(i, _)| i);

            if !include_unverified {
                let unverified_entries: Vec<Value> = remaining_unverified
                    .into_iter()
                    .map(|(idx, slot)| {
                        json!({
                            "signature": sig_strs[idx],
                            "slot": slot,
                        })
                    })
                    .collect();
                return err_outcome_with_data(
                    id,
                    ERR_ACCOUNT_STALE,
                    UNVERIFIED_TX_ERROR_MSG,
                    json!({ "unverifiedSignatures": unverified_entries }),
                    "blood-state",
                );
            }

            for (idx, slot) in remaining_unverified {
                let conf_status = if finalized_slot > 0 && slot <= finalized_slot {
                    "finalized"
                } else {
                    "confirmed"
                };
                results[idx] = json!({
                    "slot": slot,
                    "confirmations": Value::Null,
                    "confirmationStatus": conf_status,
                    "execVerified": false,
                });
                sources.push("blood-state");
            }
        }

        // Tier 3: Localhost Blood Node /sent/<sig> ONLY for signatures NOT marked unverified in DB.
        let sent_candidates: Vec<usize> = still_unresolved
            .into_iter()
            .filter(|idx| !in_db_unverified.contains_key(idx))
            .collect();
        if !sent_candidates.is_empty() && sent_candidates.len() <= 8 {
            let checks = join_all(sent_candidates.iter().map(|&idx| {
                let path = format!("/sent/{}", sig_strs[idx]);
                async move { (idx, self.fetch_node_json(&path, true).await) }
            }))
            .await;

            for (idx, maybe_sent) in checks {
                if let Some(sent) = maybe_sent {
                    if let Some(slot) = json_u64_any(&sent, &["slot"]).filter(|&s| s > 0) {
                        max_slot = max_slot.max(slot);
                        let conf_status = if finalized_slot > 0 && slot <= finalized_slot {
                            "finalized"
                        } else {
                            "confirmed"
                        };
                        results[idx] = json!({
                            "slot": slot,
                            "confirmations": Value::Null,
                            "err": Value::Null,
                            "confirmationStatus": conf_status,
                            "status": { "Ok": Value::Null },
                        });
                        sources.push("blood-node");
                    }
                }
            }
        }

        if max_slot == 0 {
            max_slot = self.current_slot().await;
        }
        let source = if sources.is_empty() {
            "blood-state"
        } else {
            merge_sources(&sources)
        };

        ok_outcome(
            id,
            json!({
                "context": {
                    "apiVersion": RPC_API_VERSION,
                    "slot": max_slot,
                },
                "value": results,
            }),
            source,
        )
    }

    async fn rpc_get_transaction(&self, id: Value, params: &Value) -> DispatchOutcome {
        let Some(sig_str) = param_arr_get(params, 0).and_then(Value::as_str) else {
            return err_outcome(
                id,
                ERR_INVALID_PARAMS,
                "Invalid transaction signature",
                "blood-state",
            );
        };
        let Some(sig_bytes) = decode_signature(sig_str) else {
            return err_outcome(
                id,
                ERR_INVALID_PARAMS,
                "Invalid transaction signature",
                "blood-state",
            );
        };

        let mut encoding = "json";
        let mut commitment = CommitmentLevel::Confirmed;
        if let Some(cfg_val) = param_arr_get(params, 1).filter(|v| !v.is_null()) {
            if let Some(enc_str) = cfg_val.as_str() {
                encoding = enc_str;
            } else if let Some(cfg) = cfg_val.as_object() {
                if let Some(enc_val) = cfg.get("encoding").filter(|v| !v.is_null()) {
                    let Some(s) = enc_val.as_str() else {
                        return err_outcome(
                            id,
                            ERR_INVALID_PARAMS,
                            "encoding must be a string",
                            "blood-state",
                        );
                    };
                    encoding = s;
                }
                match parse_commitment_from_value(Some(cfg_val)) {
                    Ok(c) => commitment = c,
                    Err(msg) => return err_outcome(id, ERR_INVALID_PARAMS, msg, "blood-state"),
                }
            } else {
                return err_outcome(
                    id,
                    ERR_INVALID_PARAMS,
                    "Optional config parameter must be an object or encoding string",
                    "blood-state",
                );
            }
        }
        if !matches!(
            encoding,
            "json" | "jsonParsed" | "base64" | "base58" | "base64+zstd"
        ) {
            return err_outcome(
                id,
                ERR_INVALID_PARAMS,
                "Unsupported transaction encoding",
                "blood-state",
            );
        }

        let db = Arc::clone(&self.db);
        let db_res = tokio::task::spawn_blocking(move || {
            let head = db.indexed_slot().max(db.snapshot_slot());
            let tx = db.get_tx(&sig_bytes)?;
            Ok::<_, anyhow::Error>((head, tx))
        })
        .await;

        let (head, maybe_tx) = match db_res {
            Ok(Ok(v)) => v,
            Ok(Err(err)) => {
                return err_outcome(
                    id,
                    ERR_INTERNAL_ERROR,
                    &format!("state db error: {err}"),
                    "blood-state",
                );
            }
            Err(err) => {
                return err_outcome(
                    id,
                    ERR_INTERNAL_ERROR,
                    &format!("blocking task error: {err}"),
                    "blood-state",
                );
            }
        };

        if let Some(tx) = maybe_tx {
            if commitment == CommitmentLevel::Finalized {
                let tip = head.max(self.current_slot().await);
                let fin_slot = self.resolve_finalized_slot(tip).await;
                if tx.slot > fin_slot {
                    return ok_outcome(id, Value::Null, "blood-state");
                }
            }

            // Format from local RocksDB; when `tx.exec_verified == false` this strictly sets
            // `"meta": null` and NEVER fabricates `"err": null` / `"status": { "Ok": null }`.
            let db_fmt = Arc::clone(&self.db);
            let sig_owned = sig_str.to_string();
            let enc_owned = encoding.to_string();
            let formatted = tokio::task::spawn_blocking(move || {
                format_stored_tx_as_rpc(&sig_owned, &tx, &enc_owned, &db_fmt)
            })
            .await;
            return match formatted {
                Ok(val) => ok_outcome(id, val, "blood-state"),
                Err(err) => err_outcome(
                    id,
                    ERR_INTERNAL_ERROR,
                    &format!("blocking task error: {err}"),
                    "blood-state",
                ),
            };
        }

        // Localhost Blood SVM explorer fallback (0 external RPC).
        if let Some(svm_tx) = self
            .fetch_node_json(&format!("/market/explorer/tx/{sig_str}"), false)
            .await
        {
            if let Some(formatted) = format_svm_tx_as_rpc(sig_str, &svm_tx) {
                return ok_outcome(id, formatted, "blood-svm");
            }
        }

        ok_outcome(id, Value::Null, "blood-state")
    }

    async fn rpc_get_block(&self, id: Value, params: &Value) -> DispatchOutcome {
        let Some(slot) = param_arr_get(params, 0).and_then(Value::as_u64) else {
            return err_outcome(
                id,
                ERR_INVALID_PARAMS,
                "slot must be a non-negative integer",
                "blood-state",
            );
        };

        let mut tx_details = "full";
        let mut encoding = "json";
        let mut commitment = CommitmentLevel::Confirmed;
        if let Some(cfg_val) = param_arr_get(params, 1).filter(|v| !v.is_null()) {
            let Some(cfg) = cfg_val.as_object() else {
                return err_outcome(
                    id,
                    ERR_INVALID_PARAMS,
                    "Optional config parameter must be an object",
                    "blood-state",
                );
            };
            match parse_commitment_from_value(Some(cfg_val)) {
                Ok(c) => commitment = c,
                Err(msg) => return err_outcome(id, ERR_INVALID_PARAMS, msg, "blood-state"),
            }
            if let Some(td_val) = cfg.get("transactionDetails").filter(|v| !v.is_null()) {
                let Some(s) = td_val.as_str() else {
                    return err_outcome(
                        id,
                        ERR_INVALID_PARAMS,
                        "transactionDetails must be a string",
                        "blood-state",
                    );
                };
                if !matches!(s, "full" | "signatures" | "accounts" | "none") {
                    return err_outcome(
                        id,
                        ERR_INVALID_PARAMS,
                        "Unsupported transactionDetails option",
                        "blood-state",
                    );
                }
                tx_details = s;
            }
            if let Some(enc_val) = cfg.get("encoding").filter(|v| !v.is_null()) {
                let Some(s) = enc_val.as_str() else {
                    return err_outcome(
                        id,
                        ERR_INVALID_PARAMS,
                        "encoding must be a string",
                        "blood-state",
                    );
                };
                if !matches!(s, "json" | "jsonParsed" | "base64" | "base58" | "base64+zstd") {
                    return err_outcome(
                        id,
                        ERR_INVALID_PARAMS,
                        "Unsupported transaction encoding",
                        "blood-state",
                    );
                }
                encoding = s;
            }
        }

        if commitment == CommitmentLevel::Finalized {
            let tip = self.head_slot_local().max(self.current_slot().await);
            let fin_slot = self.resolve_finalized_slot(tip).await;
            if slot > fin_slot {
                return ok_outcome(id, Value::Null, "blood-state");
            }
        }

        // Resolve live epoch/slot blockHeight anchor before building the response.
        let anchor = self.resolve_block_height_anchor().await;

        let db = Arc::clone(&self.db);
        let td_owned = tx_details.to_string();
        let enc_owned = encoding.to_string();
        let db_res = tokio::task::spawn_blocking(move || {
            let Some(blk) = db.get_block(slot)? else {
                return Ok::<_, anyhow::Error>(None);
            };

            // Resolve real previousBlockhash from parent_slot (or slot - 1) in CF_BLOCKS.
            let mut parent_hash = None;
            if blk.parent_slot < blk.slot {
                if let Some(pblk) = db.get_block(blk.parent_slot)? {
                    parent_hash = Some(pblk.blockhash);
                }
            }
            if parent_hash.is_none() && blk.slot > 0 {
                let prev_slot = blk.slot - 1;
                if prev_slot != blk.parent_slot {
                    if let Some(pblk) = db.get_block(prev_slot)? {
                        parent_hash = Some(pblk.blockhash);
                    }
                }
            }
            let previous_blockhash = parent_hash.unwrap_or_default();

            let block_height = compute_anchored_block_height(blk.slot, anchor);
            let block_time = if blk.block_time > 0 {
                json!(blk.block_time)
            } else {
                Value::Null
            };

            let mut obj = Map::new();
            obj.insert("blockHeight".to_string(), json!(block_height));
            obj.insert("blockTime".to_string(), block_time);
            obj.insert("blockhash".to_string(), json!(blk.blockhash));
            obj.insert("parentSlot".to_string(), json!(blk.parent_slot));
            obj.insert("previousBlockhash".to_string(), json!(previous_blockhash));

            match td_owned.as_str() {
                "none" => {}
                "signatures" => {
                    obj.insert("signatures".to_string(), json!(blk.signatures));
                }
                "accounts" => {
                    let mut txs = Vec::with_capacity(blk.signatures.len());
                    for sig_str in &blk.signatures {
                        let stored = decode_signature(sig_str)
                            .and_then(|s| db.get_tx(&s).ok().flatten());
                        let entry = match stored {
                            Some(tx) => format_stored_tx_as_block_accounts(sig_str, &tx, &db),
                            None => json!({
                                "meta": Value::Null,
                                "transaction": {
                                    "accountKeys": [],
                                    "signatures": [sig_str],
                                }
                            }),
                        };
                        txs.push(entry);
                    }
                    obj.insert("transactions".to_string(), Value::Array(txs));
                }
                _ => {
                    let mut txs = Vec::with_capacity(blk.signatures.len());
                    for sig_str in &blk.signatures {
                        let stored = decode_signature(sig_str)
                            .and_then(|s| db.get_tx(&s).ok().flatten());
                        let entry = match stored {
                            Some(tx) => {
                                format_stored_tx_as_block_full(sig_str, &tx, &enc_owned, &db)
                            }
                            None => json!({
                                "meta": Value::Null,
                                "transaction": {
                                    "signatures": [sig_str],
                                    "message": { "accountKeys": [] },
                                }
                            }),
                        };
                        txs.push(entry);
                    }
                    obj.insert("transactions".to_string(), Value::Array(txs));
                }
            }

            Ok(Some(Value::Object(obj)))
        })
        .await;

        match db_res {
            Ok(Ok(Some(val))) => {
                return ok_outcome(id, val, "blood-state");
            }
            Ok(Ok(None)) => {}
            Ok(Err(err)) => {
                return err_outcome(
                    id,
                    ERR_INTERNAL_ERROR,
                    &format!("state db error: {err}"),
                    "blood-state",
                );
            }
            Err(err) => {
                return err_outcome(
                    id,
                    ERR_INTERNAL_ERROR,
                    &format!("blocking task error: {err}"),
                    "blood-state",
                );
            }
        }

        // Localhost Blood SVM explorer fallback (0 external RPC).
        if let Some(svm_blk) = self
            .fetch_node_json(&format!("/market/explorer/block/{slot}"), false)
            .await
        {
            if let Some(formatted) = format_svm_block_as_rpc(slot, &svm_blk, tx_details) {
                return ok_outcome(id, formatted, "blood-svm");
            }
        }

        ok_outcome(id, Value::Null, "blood-state")
    }

    // -----------------------------------------------------------------------
    // Zero-Index Standard Solana RPC Methods (Rent, Genesis, Schedule, Votes, Block Ranges)
    // -----------------------------------------------------------------------

    async fn resolve_block_height_anchor(&self) -> Option<(u64, u64)> {
        if let Some(ep) = self.epoch_cache.peek_recent(SWR_CRITICAL_STALE_WINDOW).await {
            if ep.get("anchored").and_then(Value::as_bool) == Some(true) {
                if let (Some(slot), Some(bh)) = (
                    json_u64_any(&ep, &["slot", "absoluteSlot"]),
                    json_u64_any(&ep, &["blockHeight", "block_height"]),
                ) {
                    if slot > 0 && bh > 0 && slot >= bh {
                        return Some((slot, bh));
                    }
                }
            }
        }

        {
            let tpl = self.templates.load();
            if tpl.last_live_slot > 0
                && tpl.last_block_height > 0
                && tpl.last_live_slot >= tpl.last_block_height
            {
                return Some((tpl.last_live_slot, tpl.last_block_height));
            }
        }

        if let Some(ep) = self.cached_epoch().await {
            if ep.get("anchored").and_then(Value::as_bool) == Some(true) {
                if let (Some(slot), Some(bh)) = (
                    json_u64_any(&ep, &["slot", "absoluteSlot"]),
                    json_u64_any(&ep, &["blockHeight", "block_height"]),
                ) {
                    if slot > 0 && bh > 0 && slot >= bh {
                        return Some((slot, bh));
                    }
                }
            }
        }

        if let Some(live) = self.cached_live().await {
            if let (Some(slot), Some(bh)) = (
                parse_live_slot(&live),
                json_u64_any(&live, &["blockHeight", "block_height"]).filter(|&v| v > 0),
            ) {
                if slot >= bh {
                    return Some((slot, bh));
                }
            }
        }

        None
    }

    fn rpc_get_minimum_balance_for_rent_exemption(
        &self,
        id: Value,
        params: &Value,
    ) -> DispatchOutcome {
        let Some(data_len_u64) = param_arr_get(params, 0).and_then(Value::as_u64) else {
            return err_outcome(
                id,
                ERR_INVALID_PARAMS,
                "dataLen must be a non-negative integer",
                "blood-state",
            );
        };
        if let Err(msg) = validate_optional_config_arg(params, 1) {
            return err_outcome(id, ERR_INVALID_PARAMS, msg, "blood-state");
        }
        let Ok(data_len) = usize::try_from(data_len_u64) else {
            return err_outcome(
                id,
                ERR_INVALID_PARAMS,
                "dataLen exceeds platform limits",
                "blood-state",
            );
        };
        ok_outcome(id, json!(rent_exempt_minimum(data_len)), "blood-state")
    }

    fn rpc_get_genesis_hash(&self, id: Value, params: &Value) -> DispatchOutcome {
        if let Some(arr) = params.as_array() {
            if !arr.is_empty() {
                return err_outcome(
                    id,
                    ERR_INVALID_PARAMS,
                    "getGenesisHash does not accept parameters",
                    "blood-state",
                );
            }
        } else if !params.is_null() {
            return err_outcome(
                id,
                ERR_INVALID_PARAMS,
                "getGenesisHash does not accept parameters",
                "blood-state",
            );
        }
        let tpl = self.templates.load();
        DispatchOutcome {
            payload: RpcResponsePayload::Raw(splice_rpc_result_from_value_id(
                &id,
                &tpl.genesis_hash.result_json,
            )),
            source: tpl.genesis_hash.source,
        }
    }

    async fn resolve_current_slot_for_schedule(&self) -> u64 {
        let cur = self.current_slot().await;
        if cur > 0 {
            return cur;
        }
        let st = self.schedule.status();
        if st.current_slot > 0 {
            return st.current_slot;
        }
        if st.ready {
            if let Some(first) = st.upcoming.first() {
                return first.slot;
            }
            return self
                .schedule
                .epoch_schedule()
                .get_first_slot_in_epoch(st.epoch);
        }
        0
    }

    /// Reads an epoch's leader turns from in-process `ScheduleManager` via chunked
    /// `prepare_push_payload(turn, true)` when `epoch` matches the active or precomputed next schedule.
    fn collect_epoch_turns_from_manager(&self, epoch: u64) -> Option<Vec<([u8; 32], u64)>> {
        let st = self.schedule.status();
        if !st.ready {
            return None;
        }
        let matches_active = st.epoch == epoch;
        let matches_next = st.next_epoch_ready && st.epoch.saturating_add(1) == epoch;
        if !matches_active && !matches_next {
            return None;
        }
        let es = self.schedule.epoch_schedule();
        let first_slot = es.get_first_slot_in_epoch(epoch);
        let slots_in_epoch = es.get_slots_in_epoch(epoch);
        let first_turn = first_slot / NUM_CONSECUTIVE_LEADER_SLOTS;
        let num_turns = (slots_in_epoch / NUM_CONSECUTIVE_LEADER_SLOTS) as usize;
        if num_turns == 0 {
            return None;
        }
        let mut turns = vec![([0u8; 32], 0u64); num_turns];
        let mut populated = 0usize;
        let mut offset = 0usize;
        while offset < num_turns {
            let query_turn = first_turn.saturating_add(offset as u64);
            let Some((_, _, recs)) = self.schedule.prepare_push_payload(query_turn, true) else {
                break;
            };
            let mut progressed = 0usize;
            for (t, leader, stake) in recs {
                if t >= first_turn {
                    let idx = (t - first_turn) as usize;
                    if idx < num_turns && turns[idx].0 == [0u8; 32] {
                        turns[idx] = (leader, stake);
                        populated += 1;
                        progressed += 1;
                    }
                }
            }
            if progressed == 0 && query_turn > 0 {
                break;
            }
            offset = offset.saturating_add(128);
        }
        if populated == 0 {
            None
        } else {
            Some(turns)
        }
    }

    async fn load_epoch_turns(&self, epoch: u64) -> Result<Option<Vec<([u8; 32], u64)>>, String> {
        let es = self.schedule.epoch_schedule();
        let db = Arc::clone(&self.db);
        let db_turns = tokio::task::spawn_blocking(move || -> anyhow::Result<Option<Vec<([u8; 32], u64)>>> {
            if let Some((_, turns)) = db.get_epoch_schedule(epoch)? {
                if !turns.is_empty() {
                    return Ok(Some(turns));
                }
            }
            let first_slot = es.get_first_slot_in_epoch(epoch);
            let slots_in_epoch = es.get_slots_in_epoch(epoch);
            if epoch >= SIMD_0180_ACTIVATION_EPOCH {
                if let Some(vs) = db.get_epoch_vote_stakes(epoch)? {
                    if !vs.is_empty() {
                        let sched = compute_vote_keyed_leader_schedule(
                            epoch,
                            vs,
                            slots_in_epoch,
                            first_slot,
                        )?;
                        return Ok(Some(sched.turns));
                    }
                }
            }
            if let Some(ns) = db.get_epoch_stakes(epoch)? {
                if !ns.is_empty() {
                    let sched = compute_epoch_leader_schedule_with_first_slot(
                        epoch,
                        ns,
                        slots_in_epoch,
                        first_slot,
                    )?;
                    return Ok(Some(sched.turns));
                }
            }
            Ok(None)
        })
        .await
        .map_err(|e| format!("blocking task error: {e}"))?
        .map_err(|e| format!("state db error: {e}"))?;

        if db_turns.is_some() {
            return Ok(db_turns);
        }
        Ok(self.collect_epoch_turns_from_manager(epoch))
    }

    async fn rpc_get_slot_leader(&self, id: Value, params: &Value) -> DispatchOutcome {
        if let Err(msg) = validate_optional_config_arg(params, 0) {
            return err_outcome(id, ERR_INVALID_PARAMS, msg, "blood-state");
        }
        let slot = self.resolve_current_slot_for_schedule().await;
        if slot == 0 {
            return err_outcome(id, ERR_SERVER_ERROR, "Live slot unavailable", "blood-state");
        }

        let turn = slot / NUM_CONSECUTIVE_LEADER_SLOTS;
        if turn > 0 {
            if let Some((_, _, recs)) = self.schedule.prepare_push_payload(turn, true) {
                if let Some(&(_, leader, _)) = recs.iter().find(|&&(t, _, _)| t == turn) {
                    return ok_outcome(id, json!(encode_pubkey(&leader)), "blood-state");
                }
            }
        }

        let es = self.schedule.epoch_schedule();
        let epoch = es.get_epoch(slot);
        let first_slot = es.get_first_slot_in_epoch(epoch);
        let turn_idx = ((slot - first_slot) / NUM_CONSECUTIVE_LEADER_SLOTS) as usize;

        match self.load_epoch_turns(epoch).await {
            Ok(Some(turns)) => {
                if let Some(&(leader, _)) = turns.get(turn_idx) {
                    if leader != [0u8; 32] {
                        return ok_outcome(id, json!(encode_pubkey(&leader)), "blood-state");
                    }
                }
                err_outcome(
                    id,
                    ERR_SERVER_ERROR,
                    "Leader schedule unavailable for current slot",
                    "blood-state",
                )
            }
            Ok(None) => err_outcome(
                id,
                ERR_SERVER_ERROR,
                "Leader schedule unavailable for current slot",
                "blood-state",
            ),
            Err(err) => err_outcome(id, ERR_INTERNAL_ERROR, &err, "blood-state"),
        }
    }

    async fn rpc_get_slot_leaders(&self, id: Value, params: &Value) -> DispatchOutcome {
        let Some(start_slot) = param_arr_get(params, 0).and_then(Value::as_u64) else {
            return err_outcome(
                id,
                ERR_INVALID_PARAMS,
                "startSlot must be a non-negative integer",
                "blood-state",
            );
        };
        let Some(limit) = param_arr_get(params, 1).and_then(Value::as_u64) else {
            return err_outcome(
                id,
                ERR_INVALID_PARAMS,
                "limit must be an integer between 1 and 5000",
                "blood-state",
            );
        };
        if limit == 0 || limit > MAX_SLOT_LEADERS_LIMIT {
            return err_outcome(
                id,
                ERR_INVALID_PARAMS,
                "Invalid limit: must be between 1 and 5000",
                "blood-state",
            );
        }
        let Some(end_slot_excl) = start_slot.checked_add(limit) else {
            return err_outcome(
                id,
                ERR_INVALID_PARAMS,
                "startSlot + limit overflow",
                "blood-state",
            );
        };

        let start_turn = start_slot / NUM_CONSECUTIVE_LEADER_SLOTS;
        let end_turn_incl = (end_slot_excl - 1) / NUM_CONSECUTIVE_LEADER_SLOTS;
        let mut turn_leaders: HashMap<u64, [u8; 32]> =
            HashMap::with_capacity((end_turn_incl.saturating_sub(start_turn) + 1) as usize);

        // Fast O(1) in-memory probe via ScheduleManager for active/next epoch turns.
        if end_turn_incl > 0 {
            let mut cur_t = start_turn.max(1);
            while cur_t <= end_turn_incl {
                let Some((_, _, recs)) = self.schedule.prepare_push_payload(cur_t, true) else {
                    break;
                };
                if recs.is_empty() {
                    break;
                }
                for (t, leader, _) in recs {
                    if t >= start_turn && t <= end_turn_incl && leader != [0u8; 32] {
                        turn_leaders.insert(t, leader);
                    }
                }
                cur_t = cur_t.saturating_add(128);
            }
        }

        // Fill any missing epochs directly from RocksDB CF_EPOCH_STAKES.
        let es = self.schedule.epoch_schedule();
        let start_epoch = es.get_epoch(start_slot);
        let end_epoch = es.get_epoch(end_slot_excl - 1);
        let mut cached_epochs: HashMap<u64, Vec<([u8; 32], u64)>> = HashMap::new();

        let mut leaders = Vec::with_capacity(limit as usize);
        for slot in start_slot..end_slot_excl {
            let turn = slot / NUM_CONSECUTIVE_LEADER_SLOTS;
            if let Some(pk) = turn_leaders.get(&turn) {
                leaders.push(encode_pubkey(pk));
                continue;
            }
            let ep = es.get_epoch(slot);
            if !cached_epochs.contains_key(&ep) && ep >= start_epoch && ep <= end_epoch {
                match self.load_epoch_turns(ep).await {
                    Ok(Some(turns)) => {
                        cached_epochs.insert(ep, turns);
                    }
                    Ok(None) => {
                        cached_epochs.insert(ep, Vec::new());
                    }
                    Err(err) => return err_outcome(id, ERR_INTERNAL_ERROR, &err, "blood-state"),
                }
            }
            let first_slot = es.get_first_slot_in_epoch(ep);
            let idx = ((slot - first_slot) / NUM_CONSECUTIVE_LEADER_SLOTS) as usize;
            if let Some(&(leader, _)) = cached_epochs.get(&ep).and_then(|v| v.get(idx)) {
                if leader != [0u8; 32] {
                    turn_leaders.insert(turn, leader);
                    leaders.push(encode_pubkey(&leader));
                    continue;
                }
            }
            break;
        }

        if leaders.is_empty() {
            return err_outcome(
                id,
                ERR_INVALID_PARAMS,
                "Invalid slot range: leader schedule unavailable",
                "blood-state",
            );
        }

        ok_outcome(id, json!(leaders), "blood-state")
    }

    async fn rpc_get_leader_schedule(&self, id: Value, params: &Value) -> DispatchOutcome {
        let (slot_opt, cfg_val): (Option<u64>, Option<&Value>) = match param_arr_get(params, 0) {
            None | Some(Value::Null) => (None, param_arr_get(params, 1)),
            Some(Value::Number(n)) => {
                let Some(s) = n.as_u64() else {
                    return err_outcome(
                        id,
                        ERR_INVALID_PARAMS,
                        "slot must be a non-negative integer",
                        "blood-state",
                    );
                };
                (Some(s), param_arr_get(params, 1))
            }
            Some(obj @ Value::Object(_)) => {
                if param_arr_get(params, 1).is_some_and(|v| !v.is_null()) {
                    return err_outcome(
                        id,
                        ERR_INVALID_PARAMS,
                        "Unexpected second parameter after config object",
                        "blood-state",
                    );
                }
                (None, Some(obj))
            }
            Some(_) => {
                return err_outcome(
                    id,
                    ERR_INVALID_PARAMS,
                    "First parameter must be a slot number, null, or config object",
                    "blood-state",
                );
            }
        };

        let mut identity_filter: Option<[u8; 32]> = None;
        if let Some(cv) = cfg_val.filter(|v| !v.is_null()) {
            let Some(cfg) = cv.as_object() else {
                return err_outcome(
                    id,
                    ERR_INVALID_PARAMS,
                    "Optional config parameter must be an object",
                    "blood-state",
                );
            };
            if let Some(id_val) = cfg.get("identity").filter(|v| !v.is_null()) {
                let Some(id_str) = id_val.as_str() else {
                    return err_outcome(
                        id,
                        ERR_INVALID_PARAMS,
                        "identity must be a base58 pubkey string",
                        "blood-state",
                    );
                };
                let Some(pk) = decode_pubkey(id_str) else {
                    return err_outcome(
                        id,
                        ERR_INVALID_PARAMS,
                        "Invalid identity pubkey",
                        "blood-state",
                    );
                };
                identity_filter = Some(pk);
            }
        }

        let target_slot = match slot_opt {
            Some(s) => s,
            None => self.resolve_current_slot_for_schedule().await,
        };
        if target_slot == 0 && slot_opt.is_none() {
            return ok_outcome(id, Value::Null, "blood-state");
        }

        let es = self.schedule.epoch_schedule();
        let epoch = es.get_epoch(target_slot);
        let slots_in_epoch = es.get_slots_in_epoch(epoch);

        let turns = match self.load_epoch_turns(epoch).await {
            Ok(Some(t)) => t,
            Ok(None) => return ok_outcome(id, Value::Null, "blood-state"),
            Err(err) => return err_outcome(id, ERR_INTERNAL_ERROR, &err, "blood-state"),
        };

        let mut by_leader: HashMap<[u8; 32], Vec<u64>> = HashMap::new();
        for (turn_idx, &(leader_pk, _)) in turns.iter().enumerate() {
            if leader_pk == [0u8; 32] {
                continue;
            }
            if let Some(ref want) = identity_filter {
                if leader_pk != *want {
                    continue;
                }
            }
            let base = (turn_idx as u64).saturating_mul(NUM_CONSECUTIVE_LEADER_SLOTS);
            if base >= slots_in_epoch {
                break;
            }
            let entry = by_leader.entry(leader_pk).or_default();
            for off in 0..NUM_CONSECUTIVE_LEADER_SLOTS {
                let rel = base + off;
                if rel < slots_in_epoch {
                    entry.push(rel);
                }
            }
        }

        let mut out = Map::with_capacity(by_leader.len());
        for (pk, slots) in by_leader {
            out.insert(encode_pubkey(&pk), json!(slots));
        }

        ok_outcome(id, Value::Object(out), "blood-state")
    }

    async fn rpc_get_vote_accounts(&self, id: Value, params: &Value) -> DispatchOutcome {
        let mut vote_filter: Option<[u8; 32]> = None;
        if let Some(cfg_val) = param_arr_get(params, 0).filter(|v| !v.is_null()) {
            let Some(cfg) = cfg_val.as_object() else {
                return err_outcome(
                    id,
                    ERR_INVALID_PARAMS,
                    "Optional config parameter must be an object",
                    "blood-state",
                );
            };
            if let Some(vp_val) = cfg.get("votePubkey").filter(|v| !v.is_null()) {
                let Some(vp_str) = vp_val.as_str() else {
                    return err_outcome(
                        id,
                        ERR_INVALID_PARAMS,
                        "votePubkey must be a base58 pubkey string",
                        "blood-state",
                    );
                };
                let Some(pk) = decode_pubkey(vp_str) else {
                    return err_outcome(
                        id,
                        ERR_INVALID_PARAMS,
                        "Invalid votePubkey",
                        "blood-state",
                    );
                };
                vote_filter = Some(pk);
            }
            if let Some(v) = cfg.get("keepUnstakedDelinquents").filter(|v| !v.is_null()) {
                if !v.is_boolean() {
                    return err_outcome(
                        id,
                        ERR_INVALID_PARAMS,
                        "keepUnstakedDelinquents must be a boolean",
                        "blood-state",
                    );
                }
            }
            if let Some(v) = cfg.get("delinquentSlotDistance").filter(|v| !v.is_null()) {
                if v.as_u64().is_none() {
                    return err_outcome(
                        id,
                        ERR_INVALID_PARAMS,
                        "delinquentSlotDistance must be a non-negative integer",
                        "blood-state",
                    );
                }
            }
        }

        let sched_status = self.schedule.status();
        let es = self.schedule.epoch_schedule();
        let cur_slot = self.head_slot_local().max(sched_status.current_slot);
        let target_epoch = if sched_status.ready && sched_status.epoch > 0 {
            sched_status.epoch
        } else if cur_slot > 0 {
            es.get_epoch(cur_slot)
        } else {
            0
        };

        let db = Arc::clone(&self.db);
        let db_res = tokio::task::spawn_blocking(move || -> anyhow::Result<Vec<Value>> {
            // 1. Fast O(1) point read of active epoch frozen vote stakes from CF_EPOCH_STAKES.
            let mut vote_stakes = db.get_epoch_vote_stakes(target_epoch)?;
            if vote_stakes.as_ref().is_none_or(Vec::is_empty) && target_epoch > 0 {
                vote_stakes = db.get_epoch_vote_stakes(target_epoch.saturating_sub(1))?;
            }
            if vote_stakes.as_ref().is_none_or(Vec::is_empty) {
                vote_stakes = db.get_epoch_vote_stakes(target_epoch.saturating_add(1))?;
            }

            // 2. Fallback: aggregate mirrored Stake + Vote accounts directly from CF_EPOCH_STAKES.
            if vote_stakes.as_ref().is_none_or(Vec::is_empty) {
                let (stakes, votes, sysvars) = db.scan_mirrored_stake_vote()?;
                if !stakes.is_empty() && !votes.is_empty() {
                    let history = sysvars
                        .get(&SYSVAR_STAKE_HISTORY_ID)
                        .map(|a| parse_stake_history(&a.data))
                        .unwrap_or_default();
                    let agg = aggregate_vote_stakes(
                        target_epoch.saturating_sub(1),
                        &stakes,
                        &votes,
                        &history,
                    );
                    if !agg.is_empty() {
                        vote_stakes = Some(agg);
                    }
                }
            }

            // 3. Final fallback: node stakes from CF_EPOCH_STAKES.
            let entries: Vec<([u8; 32], [u8; 32], u64)> = match vote_stakes {
                Some(v) if !v.is_empty() => v,
                _ => match db.get_epoch_stakes(target_epoch)? {
                    Some(ns) => ns.into_iter().map(|(n, s)| (n, n, s)).collect(),
                    None => Vec::new(),
                },
            };

            let mut current = Vec::with_capacity(if vote_filter.is_some() { 1 } else { entries.len() });
            for (vote_pk, node_pk, stake) in entries {
                if let Some(ref want) = vote_filter {
                    if vote_pk != *want {
                        continue;
                    }
                }
                let vote_acct_opt = if vote_filter.is_some() {
                    db.get_account(&vote_pk).ok().flatten()
                } else {
                    db.get_account_hot_arc(&vote_pk)
                        .flatten()
                        .map(|a| (*a).clone())
                };
                let commission = vote_acct_opt
                    .as_ref()
                    .and_then(|a| extract_vote_account_commission(&a.data))
                    .unwrap_or(0);
                current.push(json!({
                    "votePubkey": encode_pubkey(&vote_pk),
                    "nodePubkey": encode_pubkey(&node_pk),
                    "activatedStake": stake,
                    "epochVoteAccount": true,
                    "commission": commission,
                    "lastVote": 0,
                    "epochCredits": [],
                    "rootSlot": 0,
                }));
            }
            Ok(current)
        })
        .await;

        match db_res {
            Ok(Ok(current)) => ok_outcome(
                id,
                json!({
                    "current": current,
                    "delinquent": [],
                }),
                "blood-state",
            ),
            Ok(Err(err)) => err_outcome(
                id,
                ERR_INTERNAL_ERROR,
                &format!("state db error: {err}"),
                "blood-state",
            ),
            Err(err) => err_outcome(
                id,
                ERR_INTERNAL_ERROR,
                &format!("blocking task error: {err}"),
                "blood-state",
            ),
        }
    }

    async fn rpc_get_block_time(&self, id: Value, params: &Value) -> DispatchOutcome {
        let Some(slot) = param_arr_get(params, 0).and_then(Value::as_u64) else {
            return err_outcome(
                id,
                ERR_INVALID_PARAMS,
                "slot must be a non-negative integer",
                "blood-state",
            );
        };

        let db = Arc::clone(&self.db);
        let db_res = tokio::task::spawn_blocking(move || db.get_block(slot)).await;

        match db_res {
            Ok(Ok(Some(blk))) => {
                let val = if blk.block_time > 0 {
                    json!(blk.block_time)
                } else {
                    Value::Null
                };
                return ok_outcome(id, val, "blood-state");
            }
            Ok(Ok(None)) => {}
            Ok(Err(err)) => {
                return err_outcome(
                    id,
                    ERR_INTERNAL_ERROR,
                    &format!("state db error: {err}"),
                    "blood-state",
                );
            }
            Err(err) => {
                return err_outcome(
                    id,
                    ERR_INTERNAL_ERROR,
                    &format!("blocking task error: {err}"),
                    "blood-state",
                );
            }
        }

        // Optional localhost Blood SVM explorer fallback (0 external RPC).
        if let Some(svm_blk) = self
            .fetch_node_json(&format!("/market/explorer/block/{slot}"), false)
            .await
        {
            let blk = svm_blk.get("block").unwrap_or(&svm_blk);
            if let Some(at) = json_u64_any(blk, &["at", "blockTime", "block_time"]).filter(|&v| v > 0)
            {
                let ts = if at > 1_000_000_000_000 { at / 1000 } else { at };
                return ok_outcome(id, json!(ts), "blood-svm");
            }
        }

        ok_outcome(id, Value::Null, "blood-state")
    }

    async fn rpc_get_blocks(&self, id: Value, params: &Value) -> DispatchOutcome {
        let Some(start_slot) = param_arr_get(params, 0).and_then(Value::as_u64) else {
            return err_outcome(
                id,
                ERR_INVALID_PARAMS,
                "startSlot must be a non-negative integer",
                "blood-state",
            );
        };

        let end_slot: Option<u64> = match param_arr_get(params, 1) {
            None | Some(Value::Null) => {
                if let Err(msg) = validate_optional_config_arg(params, 2) {
                    return err_outcome(id, ERR_INVALID_PARAMS, msg, "blood-state");
                }
                None
            }
            Some(Value::Number(n)) => {
                let Some(end) = n.as_u64() else {
                    return err_outcome(
                        id,
                        ERR_INVALID_PARAMS,
                        "endSlot must be a non-negative integer",
                        "blood-state",
                    );
                };
                if let Err(msg) = validate_optional_config_arg(params, 2) {
                    return err_outcome(id, ERR_INVALID_PARAMS, msg, "blood-state");
                }
                Some(end)
            }
            Some(Value::Object(_)) => {
                if param_arr_get(params, 2).is_some_and(|v| !v.is_null()) {
                    return err_outcome(
                        id,
                        ERR_INVALID_PARAMS,
                        "Unexpected parameter after config object",
                        "blood-state",
                    );
                }
                None
            }
            Some(_) => {
                return err_outcome(
                    id,
                    ERR_INVALID_PARAMS,
                    "endSlot must be a non-negative integer or config object",
                    "blood-state",
                );
            }
        };

        if let Some(end) = end_slot {
            if end < start_slot {
                return ok_outcome(id, json!([]), "blood-state");
            }
            if end - start_slot > MAX_GET_BLOCKS_RANGE {
                return err_outcome(
                    id,
                    ERR_INVALID_PARAMS,
                    "Slot range too large; max 500000",
                    "blood-state",
                );
            }
        }

        let db = Arc::clone(&self.db);
        let db_res = tokio::task::spawn_blocking(move || -> anyhow::Result<Vec<u64>> {
            let indexed = db.indexed_slot();
            if indexed == 0 {
                if start_slot == 0 && db.get_block(0)?.is_some() {
                    return Ok(vec![0]);
                }
                return Ok(Vec::new());
            }

            let hi = match end_slot {
                Some(e) => e.min(indexed),
                None => start_slot.saturating_add(MAX_GET_BLOCKS_RANGE).min(indexed),
            };
            if start_slot > hi {
                return Ok(Vec::new());
            }

            let span = hi - start_slot;
            if span <= 4_096 {
                let mut slots = Vec::with_capacity((span as usize + 1).min(1_024));
                for s in start_slot..=hi {
                    if db.get_block(s)?.is_some() {
                        slots.push(s);
                    }
                }
                return Ok(slots);
            }

            // Large range (> 4,096 slots): follow CF_BLOCKS parent_slot chain backwards from
            // `hi` (or `indexed` when close), bridging skipped-slot gaps cleanly.
            let mut found: Vec<u64> = Vec::new();
            let mut cur = if db.get_block(hi)?.is_some() {
                hi
            } else {
                // Probe downward from `hi` across a skipped-slot window to anchor on a real block.
                let mut anchored = None;
                let probe_floor = hi.saturating_sub(256).max(start_slot);
                let mut p = hi;
                while p > probe_floor {
                    p -= 1;
                    if db.get_block(p)?.is_some() {
                        anchored = Some(p);
                        break;
                    }
                }
                match anchored {
                    Some(a) => a,
                    None if indexed.saturating_sub(hi) <= 4_096 => indexed,
                    None => return Ok(Vec::new()),
                }
            };

            const GAP_BRIDGE_SLOTS: u64 = 64;
            loop {
                if let Some(blk) = db.get_block(cur)? {
                    if blk.slot >= start_slot && blk.slot <= hi {
                        found.push(blk.slot);
                    }
                    if blk.slot <= start_slot {
                        break;
                    }
                    let next = if blk.parent_slot < blk.slot {
                        blk.parent_slot
                    } else {
                        blk.slot - 1
                    };
                    if next < start_slot {
                        break;
                    }
                    cur = next;
                } else {
                    // Bridge skipped/unlinked slots backwards up to GAP_BRIDGE_SLOTS.
                    let floor = cur.saturating_sub(GAP_BRIDGE_SLOTS).max(start_slot);
                    let mut bridged = None;
                    let mut p = cur;
                    while p > floor {
                        p -= 1;
                        if db.get_block(p)?.is_some() {
                            bridged = Some(p);
                            break;
                        }
                    }
                    match bridged {
                        Some(b) => cur = b,
                        None => break,
                    }
                }
            }

            found.sort_unstable();
            found.dedup();
            Ok(found)
        })
        .await;

        match db_res {
            Ok(Ok(slots)) => ok_outcome(id, json!(slots), "blood-state"),
            Ok(Err(err)) => err_outcome(
                id,
                ERR_INTERNAL_ERROR,
                &format!("state db error: {err}"),
                "blood-state",
            ),
            Err(err) => err_outcome(
                id,
                ERR_INTERNAL_ERROR,
                &format!("blocking task error: {err}"),
                "blood-state",
            ),
        }
    }

    async fn rpc_get_first_available_block(&self, id: Value, params: &Value) -> DispatchOutcome {
        if let Some(arr) = params.as_array() {
            if !arr.is_empty() {
                return err_outcome(
                    id,
                    ERR_INVALID_PARAMS,
                    "getFirstAvailableBlock does not accept parameters",
                    "blood-state",
                );
            }
        } else if !params.is_null() {
            return err_outcome(
                id,
                ERR_INVALID_PARAMS,
                "getFirstAvailableBlock does not accept parameters",
                "blood-state",
            );
        }

        let db = Arc::clone(&self.db);
        let db_res = tokio::task::spawn_blocking(move || -> anyhow::Result<u64> {
            let indexed = db.indexed_slot();
            if indexed == 0 {
                return Ok(0);
            }

            // Helper: finds the highest stored block within [slot.saturating_sub(radius) ..= slot].
            let probe_near = |center: u64, radius: u64| -> anyhow::Result<Option<u64>> {
                let lo = center.saturating_sub(radius);
                let mut s = center;
                loop {
                    if db.get_block(s)?.is_some() {
                        return Ok(Some(s));
                    }
                    if s == lo {
                        break;
                    }
                    s -= 1;
                }
                Ok(None)
            };

            let mut earliest = indexed;

            // Phase 1: fast parent_slot chain walk for up to 128 hops (covers small/recent stores in O(blocks)).
            let mut hops = 0u32;
            let mut reached_bottom = false;
            while hops < 128 {
                hops += 1;
                if let Some(blk) = db.get_block(earliest)? {
                    if blk.slot == 0 {
                        earliest = 0;
                        reached_bottom = true;
                        break;
                    }
                    let candidate = if blk.parent_slot < blk.slot {
                        blk.parent_slot
                    } else {
                        blk.slot - 1
                    };
                    if db.get_block(candidate)?.is_some() {
                        earliest = candidate;
                        continue;
                    }
                    // Bridge small skipped-slot gaps up to 64 slots.
                    if candidate > 0 {
                        if let Some(prev) = probe_near(candidate - 1, 63)? {
                            earliest = prev;
                            continue;
                        }
                    }
                    reached_bottom = true;
                    break;
                } else {
                    reached_bottom = true;
                    break;
                }
            }

            if !reached_bottom && earliest > 0 {
                // Phase 2: O(log N) exponential backoff + binary search for large multi-million-block stores.
                let mut step = 128u64;
                let mut absent_lo = 0u64;
                while earliest > 0 {
                    let probe = earliest.saturating_sub(step);
                    if let Some(found) = probe_near(probe, 32)? {
                        earliest = found;
                        if earliest == 0 {
                            break;
                        }
                        step = step.saturating_mul(2);
                    } else {
                        absent_lo = probe;
                        break;
                    }
                }

                // Binary search between `absent_lo` (no block within 32 slots) and `earliest` (known block).
                let mut lo = absent_lo;
                let mut hi = earliest;
                while hi.saturating_sub(lo) > 64 {
                    let mid = lo + (hi - lo) / 2;
                    if let Some(found) = probe_near(mid, 32)? {
                        hi = found;
                    } else {
                        lo = mid;
                    }
                }
                earliest = hi;

                // Final exact downward scan across the narrow remaining bracket.
                while earliest > lo {
                    if let Some(blk) = db.get_block(earliest)? {
                        let candidate = if blk.parent_slot < blk.slot {
                            blk.parent_slot
                        } else {
                            blk.slot - 1
                        };
                        if candidate < earliest && db.get_block(candidate)?.is_some() {
                            earliest = candidate;
                            continue;
                        }
                    }
                    if let Some(prev) = probe_near(earliest - 1, 63)? {
                        earliest = prev;
                    } else {
                        break;
                    }
                }
            }

            Ok(earliest)
        })
        .await;

        match db_res {
            Ok(Ok(first_slot)) => ok_outcome(id, json!(first_slot), "blood-state"),
            Ok(Err(err)) => err_outcome(
                id,
                ERR_INTERNAL_ERROR,
                &format!("state db error: {err}"),
                "blood-state",
            ),
            Err(err) => err_outcome(
                id,
                ERR_INTERNAL_ERROR,
                &format!("blocking task error: {err}"),
                "blood-state",
            ),
        }
    }

    // -----------------------------------------------------------------------
    // Additional Standard Solana JSON-RPC Methods (Full Ecosystem Compatibility)
    // -----------------------------------------------------------------------

    async fn rpc_get_transaction_count(&self, id: Value, params: &Value) -> DispatchOutcome {
        if let Err(msg) = validate_optional_config_arg(params, 0) {
            return err_outcome(id, ERR_INVALID_PARAMS, msg, "blood-state");
        }
        if let Err(msg) = parse_commitment_from_value(param_arr_get(params, 0)) {
            return err_outcome(id, ERR_INVALID_PARAMS, msg, "blood-state");
        }
        if let Some(epoch) = self.cached_epoch().await {
            if let Some(tc) = json_u64_any(&epoch, &["transactionCount", "transaction_count"]) {
                return ok_outcome(id, json!(tc), "blood-svm");
            }
        }
        let db = Arc::clone(&self.db);
        let count = tokio::task::spawn_blocking(move || {
            db.stats(SnapshotProgress::default()).txs_count
        })
        .await
        .unwrap_or(0);
        ok_outcome(id, json!(count), "blood-state")
    }

    async fn rpc_get_fee_for_message(&self, id: Value, params: &Value) -> DispatchOutcome {
        let Some(msg_b64) = param_arr_get(params, 0).and_then(Value::as_str) else {
            return err_outcome(
                id,
                ERR_INVALID_PARAMS,
                "params[0] must be a base64-encoded Solana message",
                "blood-state",
            );
        };
        if let Err(msg) = validate_optional_config_arg(params, 1) {
            return err_outcome(id, ERR_INVALID_PARAMS, msg, "blood-state");
        }
        let commitment = match parse_commitment_from_value(param_arr_get(params, 1)) {
            Ok(c) => c,
            Err(msg) => return err_outcome(id, ERR_INVALID_PARAMS, msg, "blood-state"),
        };

        let raw = match base64::engine::general_purpose::STANDARD.decode(msg_b64.trim()) {
            Ok(b) if !b.is_empty() => b,
            _ => {
                return err_outcome(
                    id,
                    ERR_INVALID_PARAMS,
                    "Invalid base64 message payload",
                    "blood-state",
                );
            }
        };

        let num_required_signatures = if (raw[0] & 0x80) != 0 {
            if raw.len() < 4 {
                return err_outcome(
                    id,
                    ERR_INVALID_PARAMS,
                    "Truncated versioned Solana message",
                    "blood-state",
                );
            }
            raw[1] as u64
        } else {
            if raw.len() < 3 {
                return err_outcome(
                    id,
                    ERR_INVALID_PARAMS,
                    "Truncated legacy Solana message",
                    "blood-state",
                );
            }
            raw[0] as u64
        };

        let tip = self.current_slot().await.max(self.head_slot_local());
        let ctx_slot = if commitment == CommitmentLevel::Finalized {
            self.resolve_finalized_slot(tip).await
        } else {
            tip
        };
        let fee = num_required_signatures.saturating_mul(DEFAULT_LAMPORTS_PER_SIGNATURE);

        ok_outcome(
            id,
            json!({
                "context": {
                    "apiVersion": RPC_API_VERSION,
                    "slot": ctx_slot,
                },
                "value": fee,
            }),
            "blood-state",
        )
    }

    fn rpc_get_epoch_schedule(&self, id: Value, params: &Value) -> DispatchOutcome {
        if let Some(arr) = params.as_array() {
            if !arr.is_empty() {
                return err_outcome(
                    id,
                    ERR_INVALID_PARAMS,
                    "getEpochSchedule does not accept parameters",
                    "blood-state",
                );
            }
        } else if !params.is_null() {
            return err_outcome(
                id,
                ERR_INVALID_PARAMS,
                "getEpochSchedule does not accept parameters",
                "blood-state",
            );
        }
        let es = self.schedule.epoch_schedule();
        ok_outcome(
            id,
            json!({
                "slotsPerEpoch": es.slots_per_epoch,
                "leaderScheduleSlotOffset": es.leader_schedule_slot_offset,
                "warmup": es.warmup,
                "firstNormalEpoch": es.first_normal_epoch,
                "firstNormalSlot": es.first_normal_slot,
            }),
            "blood-state",
        )
    }

    async fn rpc_get_inflation_governor(&self, id: Value, params: &Value) -> DispatchOutcome {
        if let Err(msg) = validate_optional_config_arg(params, 0) {
            return err_outcome(id, ERR_INVALID_PARAMS, msg, "blood-state");
        }
        if let Err(msg) = parse_commitment_from_value(param_arr_get(params, 0)) {
            return err_outcome(id, ERR_INVALID_PARAMS, msg, "blood-state");
        }

        let db = Arc::clone(&self.db);
        let infl_res = tokio::task::spawn_blocking(move || db.get_bank_inflation()).await;
        let raw_bytes = match infl_res {
            Ok(Ok(Some(bytes))) => bytes,
            Ok(Ok(None)) => {
                return err_outcome(
                    id,
                    ERR_ACCOUNT_STALE,
                    "bank inflation parameters not yet indexed from snapshot",
                    "blood-state",
                );
            }
            Ok(Err(err)) => {
                return err_outcome(
                    id,
                    ERR_INTERNAL_ERROR,
                    &format!("state db error: {err}"),
                    "blood-state",
                );
            }
            Err(err) => {
                return err_outcome(
                    id,
                    ERR_INTERNAL_ERROR,
                    &format!("blocking task error: {err}"),
                    "blood-state",
                );
            }
        };

        let Ok(cfg) = decode_bank_inflation_json(&raw_bytes) else {
            return err_outcome(
                id,
                ERR_ACCOUNT_STALE,
                "bank inflation parameters not yet indexed from snapshot",
                "blood-state",
            );
        };

        ok_outcome(
            id,
            json!({
                "initial": cfg.initial,
                "terminal": cfg.terminal,
                "taper": cfg.taper,
                "foundation": cfg.foundation,
                "foundationTerm": cfg.foundation_term,
            }),
            "blood-state",
        )
    }

    async fn rpc_get_inflation_rate(&self, id: Value, params: &Value) -> DispatchOutcome {
        if let Some(arr) = params.as_array() {
            if !arr.is_empty() {
                return err_outcome(
                    id,
                    ERR_INVALID_PARAMS,
                    "getInflationRate does not accept parameters",
                    "blood-state",
                );
            }
        } else if !params.is_null() {
            return err_outcome(
                id,
                ERR_INVALID_PARAMS,
                "getInflationRate does not accept parameters",
                "blood-state",
            );
        }

        let slot = self.current_slot().await.max(self.head_slot_local());
        let es = self.schedule.epoch_schedule();
        let epoch = if slot > 0 {
            es.get_epoch(slot)
        } else {
            self.schedule.active_epoch().unwrap_or(0)
        };

        let db = Arc::clone(&self.db);
        let lookup = tokio::task::spawn_blocking(
            move || -> anyhow::Result<(Option<Vec<u8>>, u64, Vec<(u64, f64)>)> {
                let infl_bytes = db.get_bank_inflation()?;
                // Match Agave `Bank::get_inflation_start_slot`: earliest activated full_inflation
                // feature slot, falling back to pico_inflation, or 0 if unactivated.
                let mut full_slots: Vec<u64> = Vec::new();
                for feat_pk in [
                    FULL_INFLATION_MAINNET_CERTUSONE_ENABLE,
                    FULL_INFLATION_DEVNET_TESTNET,
                ] {
                    if let Some(acct) = db.get_account(&feat_pk)? {
                        if let Some(s) = parse_feature_activation_slot(&acct) {
                            full_slots.push(s);
                        }
                    }
                }
                full_slots.sort_unstable();
                let activation_slot = if let Some(&earliest) = full_slots.first() {
                    earliest
                } else if let Some(pico) = db.get_account(&PICO_INFLATION_FEATURE)? {
                    parse_feature_activation_slot(&pico).unwrap_or(0)
                } else {
                    0
                };
                // Read SIMD-0525 staged slot-duration transitions straight from StateDb feature accounts.
                let mut slot_transitions: Vec<(u64, f64)> = Vec::new();
                for &(feat_pk, stage_spy) in &SIMD_0525_SLOT_TIME_FEATURES {
                    if let Some(acct) = db.get_account(&feat_pk)? {
                        if let Some(s) = parse_feature_activation_slot(&acct) {
                            slot_transitions.push((s, stage_spy));
                        }
                    }
                }
                slot_transitions.sort_unstable_by_key(|&(s, _)| s);
                Ok((infl_bytes, activation_slot, slot_transitions))
            },
        )
        .await;

        let (raw_bytes, feature_activation_slot, slot_transitions) = match lookup {
            Ok(Ok((Some(bytes), act_slot, transitions))) => (bytes, act_slot, transitions),
            Ok(Ok((None, _, _))) => {
                return err_outcome(
                    id,
                    ERR_ACCOUNT_STALE,
                    "bank inflation parameters not yet indexed from snapshot",
                    "blood-state",
                );
            }
            Ok(Err(err)) => {
                return err_outcome(
                    id,
                    ERR_INTERNAL_ERROR,
                    &format!("state db error: {err}"),
                    "blood-state",
                );
            }
            Err(err) => {
                return err_outcome(
                    id,
                    ERR_INTERNAL_ERROR,
                    &format!("blocking task error: {err}"),
                    "blood-state",
                );
            }
        };

        let Ok(cfg) = decode_bank_inflation_json(&raw_bytes) else {
            return err_outcome(
                id,
                ERR_ACCOUNT_STALE,
                "bank inflation parameters not yet indexed from snapshot",
                "blood-state",
            );
        };

        let activation_slot = cfg
            .inflation_start_slot
            .filter(|&s| s > 0)
            .unwrap_or(feature_activation_slot);
        let inflation_start_slot = if activation_slot > 0 {
            es.get_first_slot_in_epoch(es.get_epoch(activation_slot).saturating_sub(1))
        } else {
            0
        };
        let end_slot = es.get_first_slot_in_epoch(epoch);
        // Exact Agave `Bank::slot_range_duration_in_years(inflation_start_slot, end_slot)`:
        // integrate piecewise over SIMD-0525 slot-duration feature transitions when present.
        let year = if end_slot <= inflation_start_slot {
            0.0
        } else if slot_transitions.is_empty() {
            (end_slot - inflation_start_slot) as f64 / cfg.slots_per_year
        } else {
            let mut cursor = inflation_start_slot;
            let mut cur_spy = BASELINE_400MS_SLOTS_PER_YEAR;
            let mut duration = 0.0f64;
            for &(eff_slot, eff_spy) in &slot_transitions {
                if eff_slot <= inflation_start_slot {
                    cur_spy = eff_spy;
                    continue;
                }
                if eff_slot >= end_slot {
                    break;
                }
                duration += (eff_slot - cursor) as f64 / cur_spy;
                cursor = eff_slot;
                cur_spy = eff_spy;
            }
            duration + (end_slot - cursor) as f64 / cur_spy
        };
        let tapered = cfg.initial * (1.0 - cfg.taper).powf(year);
        let total = if tapered > cfg.terminal {
            tapered
        } else {
            cfg.terminal
        };
        let foundation = if year < cfg.foundation_term {
            total * cfg.foundation
        } else {
            0.0
        };
        let validator = total - foundation;

        ok_outcome(
            id,
            json!({
                "total": total,
                "validator": validator,
                "foundation": foundation,
                "epoch": epoch,
            }),
            "blood-state",
        )
    }

    async fn rpc_get_inflation_reward(&self, id: Value, params: &Value) -> DispatchOutcome {
        let Some(raw_addrs) = param_arr_get(params, 0).and_then(Value::as_array) else {
            return err_outcome(
                id,
                ERR_INVALID_PARAMS,
                "params[0] must be an array of Solana addresses",
                "blood-state",
            );
        };
        if raw_addrs.len() > MAX_ACCOUNTS_BATCH {
            return err_outcome(
                id,
                ERR_INVALID_PARAMS,
                "params[0] must contain at most 100 addresses",
                "blood-state",
            );
        }
        for item in raw_addrs {
            if item.as_str().and_then(decode_pubkey).is_none() {
                return err_outcome(
                    id,
                    ERR_INVALID_PARAMS,
                    "Invalid Solana address in list",
                    "blood-state",
                );
            }
        }
        if let Err(msg) = validate_optional_config_arg(params, 1) {
            return err_outcome(id, ERR_INVALID_PARAMS, msg, "blood-state");
        }
        if let Err(msg) = parse_commitment_from_value(param_arr_get(params, 1)) {
            return err_outcome(id, ERR_INVALID_PARAMS, msg, "blood-state");
        }

        // Never fabricate synthetic inflation reward lamports when reward history is absent.
        let nulls = vec![Value::Null; raw_addrs.len()];
        ok_outcome(id, Value::Array(nulls), "blood-state")
    }

    async fn rpc_get_supply(&self, id: Value, params: &Value) -> DispatchOutcome {
        if let Err(msg) = validate_optional_config_arg(params, 0) {
            return err_outcome(id, ERR_INVALID_PARAMS, msg, "blood-state");
        }
        let commitment = match parse_commitment_from_value(param_arr_get(params, 0)) {
            Ok(c) => c,
            Err(msg) => return err_outcome(id, ERR_INVALID_PARAMS, msg, "blood-state"),
        };
        let _exclude_list = param_arr_get(params, 0)
            .and_then(Value::as_object)
            .and_then(|c| c.get("excludeNonCirculatingAccountsList"))
            .and_then(Value::as_bool)
            .unwrap_or(false);

        let tip = self.current_slot().await.max(self.head_slot_local());
        let ctx_slot = if commitment == CommitmentLevel::Finalized {
            self.resolve_finalized_slot(tip).await
        } else {
            tip
        };

        let db = Arc::clone(&self.db);
        let supply_res = tokio::task::spawn_blocking(move || db.get_bank_supply()).await;
        let total_lamports = match supply_res {
            Ok(Ok(Some(lamports))) if lamports > 0 => lamports,
            Ok(Ok(_)) => {
                return err_outcome(
                    id,
                    ERR_ACCOUNT_STALE,
                    "bank supply not yet indexed from snapshot",
                    "blood-state",
                );
            }
            Ok(Err(err)) => {
                return err_outcome(
                    id,
                    ERR_INTERNAL_ERROR,
                    &format!("state db error: {err}"),
                    "blood-state",
                );
            }
            Err(err) => {
                return err_outcome(
                    id,
                    ERR_INTERNAL_ERROR,
                    &format!("blocking task error: {err}"),
                    "blood-state",
                );
            }
        };

        let non_circulating_accounts: Vec<String> = Vec::new();
        ok_outcome(
            id,
            json!({
                "context": {
                    "apiVersion": RPC_API_VERSION,
                    "slot": ctx_slot,
                },
                "value": {
                    "total": total_lamports,
                    "circulating": total_lamports,
                    "nonCirculating": 0u64,
                    "nonCirculatingAccounts": non_circulating_accounts,
                },
            }),
            "blood-state",
        )
    }

    async fn rpc_get_largest_accounts(&self, id: Value, params: &Value) -> DispatchOutcome {
        if let Err(msg) = validate_optional_config_arg(params, 0) {
            return err_outcome(id, ERR_INVALID_PARAMS, msg, "blood-state");
        }
        let commitment = match parse_commitment_from_value(param_arr_get(params, 0)) {
            Ok(c) => c,
            Err(msg) => return err_outcome(id, ERR_INVALID_PARAMS, msg, "blood-state"),
        };
        if let Some(filter) = param_arr_get(params, 0)
            .and_then(Value::as_object)
            .and_then(|c| c.get("filter"))
            .filter(|v| !v.is_null())
        {
            match filter.as_str() {
                Some("circulating") | Some("nonCirculating") => {}
                _ => {
                    return err_outcome(
                        id,
                        ERR_INVALID_PARAMS,
                        "filter must be 'circulating' or 'nonCirculating'",
                        "blood-state",
                    );
                }
            }
        }

        let tip = self.current_slot().await.max(self.head_slot_local());
        let ctx_slot = if commitment == CommitmentLevel::Finalized {
            self.resolve_finalized_slot(tip).await
        } else {
            tip
        };
        let epoch = self.schedule.epoch_schedule().get_epoch(tip);
        let db = Arc::clone(&self.db);
        let top_accounts = tokio::task::spawn_blocking(move || -> Vec<([u8; 32], u64)> {
            let mut by_pk: HashMap<[u8; 32], u64> = HashMap::new();
            for prog in [STAKE_PROGRAM_ID, VOTE_PROGRAM_ID, SPL_TOKEN_PROGRAM_ID] {
                if let Ok((rows, _)) =
                    db.get_program_accounts_indexed(&prog, None, &[], None, 2_000)
                {
                    for (pk, acct) in rows {
                        if acct.lamports > 0 {
                            by_pk
                                .entry(pk)
                                .and_modify(|v| *v = (*v).max(acct.lamports))
                                .or_insert(acct.lamports);
                        }
                    }
                }
            }
            if by_pk.is_empty() {
                if let Ok(Some(stakes)) = db.get_epoch_vote_stakes(epoch) {
                    for (vote_pk, _, stake) in stakes {
                        if stake > 0 {
                            by_pk.insert(vote_pk, stake);
                        }
                    }
                }
            }
            let mut list: Vec<([u8; 32], u64)> = by_pk.into_iter().collect();
            list.sort_unstable_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(&b.0)));
            list.truncate(20);
            list
        })
        .await
        .unwrap_or_default();

        let value: Vec<Value> = top_accounts
            .into_iter()
            .map(|(pk, lamports)| {
                json!({
                    "address": encode_pubkey(&pk),
                    "lamports": lamports,
                })
            })
            .collect();

        ok_outcome(
            id,
            json!({
                "context": {
                    "apiVersion": RPC_API_VERSION,
                    "slot": ctx_slot,
                },
                "value": value,
            }),
            "blood-state",
        )
    }

    async fn rpc_get_stake_minimum_delegation(&self, id: Value, params: &Value) -> DispatchOutcome {
        if let Err(msg) = validate_optional_config_arg(params, 0) {
            return err_outcome(id, ERR_INVALID_PARAMS, msg, "blood-state");
        }
        let commitment = match parse_commitment_from_value(param_arr_get(params, 0)) {
            Ok(c) => c,
            Err(msg) => return err_outcome(id, ERR_INVALID_PARAMS, msg, "blood-state"),
        };
        let tip = self.current_slot().await.max(self.head_slot_local());
        let ctx_slot = if commitment == CommitmentLevel::Finalized {
            self.resolve_finalized_slot(tip).await
        } else {
            tip
        };
        ok_outcome(
            id,
            json!({
                "context": {
                    "apiVersion": RPC_API_VERSION,
                    "slot": ctx_slot,
                },
                "value": STAKE_MINIMUM_DELEGATION_LAMPORTS,
            }),
            "blood-state",
        )
    }

    async fn rpc_get_stake_activation(&self, id: Value, params: &Value) -> DispatchOutcome {
        let Some(stake_str) = param_arr_get(params, 0).and_then(Value::as_str) else {
            return err_outcome(
                id,
                ERR_INVALID_PARAMS,
                "Invalid stake account address",
                "blood-state",
            );
        };
        let Some(stake_key) = decode_pubkey(stake_str) else {
            return err_outcome(
                id,
                ERR_INVALID_PARAMS,
                "Invalid stake account address",
                "blood-state",
            );
        };
        if let Err(msg) = validate_optional_config_arg(params, 1) {
            return err_outcome(id, ERR_INVALID_PARAMS, msg, "blood-state");
        }
        if let Err(msg) = parse_commitment_from_value(param_arr_get(params, 1)) {
            return err_outcome(id, ERR_INVALID_PARAMS, msg, "blood-state");
        }
        let explicit_epoch = param_arr_get(params, 1)
            .and_then(Value::as_object)
            .and_then(|c| c.get("epoch"))
            .and_then(Value::as_u64);

        let db = Arc::clone(&self.db);
        let lookup = tokio::task::spawn_blocking(move || {
            let head = db.indexed_slot().max(db.snapshot_slot());
            let snap_ready = db.is_snapshot_ready();
            let acct = db.get_account(&stake_key)?;
            let history = db
                .get_account(&SYSVAR_STAKE_HISTORY_ID)?
                .map(|a| parse_stake_history(&a.data))
                .unwrap_or_default();
            Ok::<_, anyhow::Error>((head, snap_ready, acct, history))
        })
        .await;

        let (head, snap_ready, mut acct_opt, history) = match lookup {
            Ok(Ok(v)) => v,
            Ok(Err(err)) => {
                return err_outcome(
                    id,
                    ERR_INTERNAL_ERROR,
                    &format!("state db error: {err}"),
                    "blood-state",
                );
            }
            Err(err) => {
                return err_outcome(
                    id,
                    ERR_INTERNAL_ERROR,
                    &format!("blocking task error: {err}"),
                    "blood-state",
                );
            }
        };

        let mut source = "blood-state";
        let unresolved = match &acct_opt {
            Some(a) => a.stale || !a.sure,
            None => !snap_ready,
        };
        if unresolved {
            let mut resolved = false;
            if let Some(svm) = self
                .fetch_node_json(&format!("/market/rpc/account/{stake_str}"), false)
                .await
            {
                if let Some((slot, svm_acct)) = parse_svm_account_response(&svm, head) {
                    let wt = svm_acct.clone().unwrap_or_else(|| StoredAccount {
                        slot,
                        lamports: 0,
                        owner: SYSTEM_PROGRAM_ID,
                        executable: false,
                        rent_epoch: 0,
                        sure: true,
                        stale: false,
                        data: Vec::new(),
                    });
                    write_through_svm_accounts(&self.db, true, vec![(stake_key, wt)]).await;
                    acct_opt = svm_acct;
                    source = "blood-svm";
                    resolved = true;
                }
            }
            if !resolved {
                return stale_accounts_error_outcome(
                    id,
                    ACCOUNT_STALE_ERROR_MSG,
                    vec![stake_str.to_string()],
                    "blood-state",
                );
            }
        }

        let Some(acct) = acct_opt.filter(|a| a.lamports > 0) else {
            return err_outcome(
                id,
                ERR_INVALID_PARAMS,
                "account not found",
                source,
            );
        };
        if acct.owner != STAKE_PROGRAM_ID {
            return err_outcome(
                id,
                ERR_INVALID_PARAMS,
                "account is not a Stake account",
                source,
            );
        }

        let cur_slot = head.max(self.current_slot().await);
        let target_epoch = explicit_epoch.unwrap_or_else(|| {
            if cur_slot > 0 {
                self.schedule.epoch_schedule().get_epoch(cur_slot)
            } else {
                self.schedule.active_epoch().unwrap_or(0)
            }
        });

        let Some(delegation) = parse_stake_delegation(&acct.data) else {
            return ok_outcome(
                id,
                json!({
                    "state": "inactive",
                    "active": 0u64,
                    "inactive": acct.lamports,
                }),
                source,
            );
        };

        let status = stake_activating_and_deactivating(
            &delegation,
            target_epoch,
            &history,
            Some(NEW_WARMUP_COOLDOWN_RATE_EPOCH),
        );
        let state = if status.deactivating > 0 {
            "deactivating"
        } else if status.activating > 0 {
            "activating"
        } else if status.effective > 0 {
            "active"
        } else {
            "inactive"
        };
        let inactive = delegation.stake.saturating_sub(status.effective);

        ok_outcome(
            id,
            json!({
                "state": state,
                "active": status.effective,
                "inactive": inactive,
            }),
            source,
        )
    }

    async fn rpc_get_cluster_nodes(&self, id: Value, params: &Value) -> DispatchOutcome {
        if let Some(arr) = params.as_array() {
            if !arr.is_empty() {
                return err_outcome(
                    id,
                    ERR_INVALID_PARAMS,
                    "getClusterNodes does not accept parameters",
                    "blood-node",
                );
            }
        } else if !params.is_null() {
            return err_outcome(
                id,
                ERR_INVALID_PARAMS,
                "getClusterNodes does not accept parameters",
                "blood-node",
            );
        }

        let mut out: Vec<Value> = Vec::new();
        let mut seen: HashSet<String> = HashSet::new();
        let mut source = "blood-state";

        let non_empty_str_val = |v: Option<&Value>| -> Value {
            v.and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(|s| Value::String(s.to_string()))
                .unwrap_or(Value::Null)
        };
        let obj_str_any = |obj: &Map<String, Value>, keys: &[&str]| -> Value {
            for &k in keys {
                let v = non_empty_str_val(obj.get(k));
                if !v.is_null() {
                    return v;
                }
            }
            Value::Null
        };

        let nodes_opt = match self.fetch_node_json("/internal/cluster-nodes", true).await {
            Some(v) => Some(v),
            None => self.fetch_node_json("/nodes", false).await,
        };
        if let Some(nodes_val) = nodes_opt {
            source = "blood-node";
            let default_shred_version =
                json_u64_any(&nodes_val, &["shredVersion", "shred_version"]);
            let arr_opt = nodes_val
                .as_array()
                .or_else(|| nodes_val.get("nodes").and_then(Value::as_array));
            if let Some(arr) = arr_opt {
                for entry in arr {
                    if let Some(tuple) = entry.as_array() {
                        // Blood Node `/nodes` tuple formats:
                        // - Legacy 6-item:  [id, name_b58, client_id, version_str, rtt, has_tvu]
                        // - Legacy 7-item:  [..., rpc]
                        // - Full 11+ item:  [id, name_b58, client_id, version_str, rtt, has_tvu,
                        //                    gossip, tpu, rpc, featureSet, shredVersion, tpuQuic?, pubsub?]
                        let Some(pk) = tuple
                            .get(1)
                            .and_then(Value::as_str)
                            .filter(|s| decode_pubkey(s).is_some())
                        else {
                            continue;
                        };
                        if !seen.insert(pk.to_string()) {
                            continue;
                        }
                        let version = non_empty_str_val(tuple.get(3));
                        let (gossip, tpu, rpc, feature_set, shred_version, tpu_quic, pubsub) =
                            if tuple.len() >= 9 {
                                let gossip = non_empty_str_val(tuple.get(6));
                                let tpu = non_empty_str_val(tuple.get(7));
                                let rpc = non_empty_str_val(tuple.get(8));
                                let feature_set = tuple
                                    .get(9)
                                    .and_then(Value::as_u64)
                                    .map(|n| json!(n))
                                    .unwrap_or(Value::Null);
                                let shred_version = tuple
                                    .get(10)
                                    .and_then(Value::as_u64)
                                    .or(default_shred_version)
                                    .map(|n| json!(n))
                                    .unwrap_or(Value::Null);
                                let tpu_quic = non_empty_str_val(tuple.get(11));
                                let pubsub = non_empty_str_val(tuple.get(12));
                                (gossip, tpu, rpc, feature_set, shred_version, tpu_quic, pubsub)
                            } else if tuple.len() == 7 {
                                (
                                    Value::Null,
                                    Value::Null,
                                    non_empty_str_val(tuple.get(6)),
                                    Value::Null,
                                    default_shred_version.map(|n| json!(n)).unwrap_or(Value::Null),
                                    Value::Null,
                                    Value::Null,
                                )
                            } else {
                                (
                                    non_empty_str_val(tuple.get(6)),
                                    non_empty_str_val(tuple.get(7)),
                                    Value::Null,
                                    Value::Null,
                                    default_shred_version.map(|n| json!(n)).unwrap_or(Value::Null),
                                    Value::Null,
                                    Value::Null,
                                )
                            };
                        out.push(json!({
                            "pubkey": pk,
                            "gossip": gossip,
                            "tpu": tpu,
                            "tpuQuic": tpu_quic,
                            "rpc": rpc,
                            "pubsub": pubsub,
                            "version": version,
                            "featureSet": feature_set,
                            "shredVersion": shred_version,
                        }));
                    } else if let Some(obj) = entry.as_object() {
                        if let Some(pk) = obj
                            .get("pubkey")
                            .or_else(|| obj.get("name"))
                            .or_else(|| obj.get("identity"))
                            .and_then(Value::as_str)
                            .filter(|s| decode_pubkey(s).is_some())
                        {
                            if seen.insert(pk.to_string()) {
                                let feature_set =
                                    json_u64_any(entry, &["featureSet", "feature_set"])
                                        .map(|n| json!(n))
                                        .unwrap_or(Value::Null);
                                let shred_version =
                                    json_u64_any(entry, &["shredVersion", "shred_version"])
                                        .or(default_shred_version)
                                        .map(|n| json!(n))
                                        .unwrap_or(Value::Null);
                                out.push(json!({
                                    "pubkey": pk,
                                    "gossip": obj_str_any(obj, &["gossip", "gossipAddr", "gossip_addr"]),
                                    "tpu": obj_str_any(obj, &["tpu", "tpuAddr", "tpu_addr"]),
                                    "tpuQuic": obj_str_any(obj, &["tpuQuic", "tpu_quic"]),
                                    "rpc": obj_str_any(obj, &["rpc", "rpcAddr", "rpc_addr"]),
                                    "pubsub": obj_str_any(obj, &["pubsub", "pubsubAddr", "pubsub_addr"]),
                                    "version": obj_str_any(obj, &["version"]),
                                    "featureSet": feature_set,
                                    "shredVersion": shred_version,
                                }));
                            }
                        }
                    }
                }
            }
        }

        if let Some(live) = self.cached_live().await {
            if let Some(me) = live
                .get("me")
                .and_then(Value::as_str)
                .filter(|s| decode_pubkey(s).is_some())
            {
                if seen.insert(me.to_string()) {
                    source = "blood-node";
                    let live_obj = live.as_object();
                    let gossip = live_obj
                        .map(|o| obj_str_any(o, &["gossip", "gossipAddr", "gossip_addr"]))
                        .unwrap_or(Value::Null);
                    let tpu = live_obj
                        .map(|o| obj_str_any(o, &["tpu", "tpuAddr", "tpu_addr"]))
                        .unwrap_or(Value::Null);
                    let tpu_quic = live_obj
                        .map(|o| obj_str_any(o, &["tpuQuic", "tpu_quic"]))
                        .unwrap_or(Value::Null);
                    let rpc = live_obj
                        .map(|o| obj_str_any(o, &["rpc", "rpcAddr", "rpc_addr"]))
                        .filter(|v| !v.is_null())
                        .unwrap_or_else(|| json!(RPC_PUBLIC_ENDPOINT));
                    let pubsub = live_obj
                        .map(|o| obj_str_any(o, &["pubsub", "pubsubAddr", "pubsub_addr"]))
                        .filter(|v| !v.is_null())
                        .unwrap_or_else(|| json!(WS_PUBLIC_ENDPOINT));
                    let feature_set = json_u64_any(&live, &["featureSet", "feature_set"])
                        .map(|n| json!(n))
                        .unwrap_or(Value::Null);
                    let shred_version = json_u64_any(&live, &["shredVersion", "shred_version"])
                        .map(|n| json!(n))
                        .unwrap_or(Value::Null);
                    out.push(json!({
                        "pubkey": me,
                        "gossip": gossip,
                        "tpu": tpu,
                        "tpuQuic": tpu_quic,
                        "rpc": rpc,
                        "pubsub": pubsub,
                        "version": BLOOD_SOLANA_CORE_VERSION,
                        "featureSet": feature_set,
                        "shredVersion": shred_version,
                    }));
                }
            }
        }

        ok_outcome(id, Value::Array(out), source)
    }

    async fn rpc_get_recent_performance_samples(
        &self,
        id: Value,
        params: &Value,
    ) -> DispatchOutcome {
        let limit = match param_arr_get(params, 0) {
            None | Some(Value::Null) => 60usize,
            Some(v) => match v.as_u64() {
                Some(n) if (1..=720).contains(&n) => n as usize,
                _ => {
                    return err_outcome(
                        id,
                        ERR_INVALID_PARAMS,
                        "limit must be an integer between 1 and 720",
                        "blood-state",
                    );
                }
            },
        };

        let db = Arc::clone(&self.db);
        let samples = tokio::task::spawn_blocking(move || -> anyhow::Result<Vec<Value>> {
            let head = db.indexed_slot();
            if head == 0 {
                return Ok(Vec::new());
            }

            let mut out: Vec<Value> = Vec::with_capacity(limit.min(64));
            let mut cur = head;
            let mut bucket_end_slot: Option<u64> = None;
            let mut bucket_end_time: Option<i64> = None;
            let mut num_slots: u64 = 0;
            let mut num_txs: u64 = 0;
            let mut visited = 0usize;
            let max_walk = limit.saturating_mul(160).min(12_000);

            while visited < max_walk && out.len() < limit {
                visited += 1;
                let Some(blk) = db.get_block(cur)? else {
                    if cur == 0 {
                        break;
                    }
                    cur -= 1;
                    continue;
                };

                let end_time = *bucket_end_time.get_or_insert(blk.block_time);
                let end_slot = *bucket_end_slot.get_or_insert(blk.slot);

                let same_window = if end_time > 0 && blk.block_time > 0 {
                    end_time.saturating_sub(blk.block_time) < 60
                } else {
                    end_slot.saturating_sub(blk.slot) < 150
                };

                if !same_window && num_slots > 0 {
                    out.push(json!({
                        "slot": end_slot,
                        "numTransactions": num_txs,
                        "numSlots": num_slots,
                        "samplePeriodSecs": 60u16,
                        "numNonVoteTransactions": Value::Null,
                    }));
                    bucket_end_slot = Some(blk.slot);
                    bucket_end_time = Some(blk.block_time);
                    num_slots = 0;
                    num_txs = 0;
                }

                num_slots = num_slots.saturating_add(1);
                num_txs = num_txs.saturating_add(blk.tx_count as u64);

                if blk.slot == 0 {
                    break;
                }
                cur = if blk.parent_slot < blk.slot {
                    blk.parent_slot
                } else {
                    blk.slot - 1
                };
            }

            if num_slots > 0 && out.len() < limit {
                if let Some(end_slot) = bucket_end_slot {
                    out.push(json!({
                        "slot": end_slot,
                        "numTransactions": num_txs,
                        "numSlots": num_slots,
                        "samplePeriodSecs": 60u16,
                        "numNonVoteTransactions": Value::Null,
                    }));
                }
            }

            Ok(out)
        })
        .await;

        match samples {
            Ok(Ok(list)) => ok_outcome(id, Value::Array(list), "blood-state"),
            Ok(Err(err)) => err_outcome(
                id,
                ERR_INTERNAL_ERROR,
                &format!("state db error: {err}"),
                "blood-state",
            ),
            Err(err) => err_outcome(
                id,
                ERR_INTERNAL_ERROR,
                &format!("blocking task error: {err}"),
                "blood-state",
            ),
        }
    }

    async fn rpc_get_max_retransmit_slot(&self, id: Value, params: &Value) -> DispatchOutcome {
        if let Some(arr) = params.as_array() {
            if !arr.is_empty() {
                return err_outcome(
                    id,
                    ERR_INVALID_PARAMS,
                    "getMaxRetransmitSlot does not accept parameters",
                    "blood-node",
                );
            }
        } else if !params.is_null() {
            return err_outcome(
                id,
                ERR_INVALID_PARAMS,
                "getMaxRetransmitSlot does not accept parameters",
                "blood-node",
            );
        }
        let (slot, source) = self
            .cached_slot()
            .await
            .unwrap_or((self.head_slot_local(), "blood-state"));
        ok_outcome(id, json!(slot), source)
    }

    async fn rpc_get_max_shred_insert_slot(&self, id: Value, params: &Value) -> DispatchOutcome {
        if let Some(arr) = params.as_array() {
            if !arr.is_empty() {
                return err_outcome(
                    id,
                    ERR_INVALID_PARAMS,
                    "getMaxShredInsertSlot does not accept parameters",
                    "blood-node",
                );
            }
        } else if !params.is_null() {
            return err_outcome(
                id,
                ERR_INVALID_PARAMS,
                "getMaxShredInsertSlot does not accept parameters",
                "blood-node",
            );
        }
        let (slot, source) = self
            .cached_slot()
            .await
            .unwrap_or((self.head_slot_local(), "blood-state"));
        ok_outcome(id, json!(slot), source)
    }

    async fn rpc_get_block_commitment(&self, id: Value, params: &Value) -> DispatchOutcome {
        let Some(slot) = param_arr_get(params, 0).and_then(Value::as_u64) else {
            return err_outcome(
                id,
                ERR_INVALID_PARAMS,
                "slot must be a non-negative integer",
                "blood-state",
            );
        };

        let tip = self.current_slot().await.max(self.head_slot_local());
        let fin_slot = self.resolve_finalized_slot(tip).await;
        let sched_stake = self.schedule.status().total_stake_lamports;
        let epoch = self.schedule.epoch_schedule().get_epoch(slot.max(tip));
        let db = Arc::clone(&self.db);
        let (has_blk, total_stake) = tokio::task::spawn_blocking(move || {
            let has_blk = db.get_block(slot).ok().flatten().is_some();
            let stake = if sched_stake > 0 {
                sched_stake
            } else {
                db.get_epoch_vote_stakes(epoch)
                    .ok()
                    .flatten()
                    .map(|rows| rows.iter().map(|(_, _, s)| *s).fold(0u64, u64::saturating_add))
                    .unwrap_or(0)
            };
            (has_blk, stake)
        })
        .await
        .unwrap_or((false, sched_stake));

        let commitment_arr = if has_blk && slot > fin_slot && slot <= tip {
            let mut arr = vec![0u64; 32];
            let depth = tip.saturating_sub(slot).min(31) as usize;
            arr[depth] = total_stake;
            json!(arr)
        } else {
            Value::Null
        };

        ok_outcome(
            id,
            json!({
                "commitment": commitment_arr,
                "totalStake": total_stake,
            }),
            "blood-state",
        )
    }

    async fn rpc_get_block_production(&self, id: Value, params: &Value) -> DispatchOutcome {
        if let Err(msg) = validate_optional_config_arg(params, 0) {
            return err_outcome(id, ERR_INVALID_PARAMS, msg, "blood-state");
        }
        let commitment = match parse_commitment_from_value(param_arr_get(params, 0)) {
            Ok(c) => c,
            Err(msg) => return err_outcome(id, ERR_INVALID_PARAMS, msg, "blood-state"),
        };

        let cfg = param_arr_get(params, 0).and_then(Value::as_object);
        let identity_filter: Option<[u8; 32]> = match cfg
            .and_then(|c| c.get("identity"))
            .filter(|v| !v.is_null())
        {
            None => None,
            Some(v) => match v.as_str().and_then(decode_pubkey) {
                Some(pk) => Some(pk),
                None => {
                    return err_outcome(
                        id,
                        ERR_INVALID_PARAMS,
                        "Invalid identity pubkey",
                        "blood-state",
                    );
                }
            },
        };

        let tip = self.current_slot().await.max(self.head_slot_local());
        let ctx_slot = if commitment == CommitmentLevel::Finalized {
            self.resolve_finalized_slot(tip).await
        } else {
            tip
        };
        let es = self.schedule.epoch_schedule();
        let cur_epoch = es.get_epoch(ctx_slot);
        let epoch_first_slot = es.get_first_slot_in_epoch(cur_epoch);

        let (first_slot, last_slot) = match cfg.and_then(|c| c.get("range")).filter(|v| !v.is_null())
        {
            None => (epoch_first_slot, ctx_slot),
            Some(Value::Object(r)) => {
                let Some(fs) = r.get("firstSlot").and_then(Value::as_u64) else {
                    return err_outcome(
                        id,
                        ERR_INVALID_PARAMS,
                        "range.firstSlot must be a non-negative integer",
                        "blood-state",
                    );
                };
                let ls = match r.get("lastSlot").filter(|v| !v.is_null()) {
                    None => ctx_slot,
                    Some(v) => match v.as_u64() {
                        Some(n) => n.min(ctx_slot.max(fs)),
                        None => {
                            return err_outcome(
                                id,
                                ERR_INVALID_PARAMS,
                                "range.lastSlot must be a non-negative integer",
                                "blood-state",
                            );
                        }
                    },
                };
                if ls < fs {
                    return err_outcome(
                        id,
                        ERR_INVALID_PARAMS,
                        "range.lastSlot must be >= range.firstSlot",
                        "blood-state",
                    );
                }
                (fs, ls)
            }
            Some(_) => {
                return err_outcome(
                    id,
                    ERR_INVALID_PARAMS,
                    "range must be an object",
                    "blood-state",
                );
            }
        };

        // Bound slot-by-slot DB inspection to keep latency fast even for wide epoch ranges.
        let scan_start = first_slot.max(last_slot.saturating_sub(4_096));
        let db = Arc::clone(&self.db);
        let sched = Arc::clone(&self.schedule);
        let by_id = tokio::task::spawn_blocking(move || -> Map<String, Value> {
            let mut stats: HashMap<[u8; 32], (u64, u64)> = HashMap::new();
            for s in scan_start..=last_slot {
                let Some((leader_pk, _)) = sched.leader_for_slot(s) else {
                    continue;
                };
                if let Some(filter_pk) = identity_filter {
                    if leader_pk != filter_pk {
                        continue;
                    }
                }
                let produced = db.get_block(s).ok().flatten().is_some();
                let entry = stats.entry(leader_pk).or_insert((0, 0));
                entry.0 += 1;
                if produced {
                    entry.1 += 1;
                }
            }
            let mut map = Map::with_capacity(stats.len());
            for (pk, (leader_slots, blocks_produced)) in stats {
                map.insert(encode_pubkey(&pk), json!([leader_slots, blocks_produced]));
            }
            map
        })
        .await
        .unwrap_or_default();

        ok_outcome(
            id,
            json!({
                "context": {
                    "apiVersion": RPC_API_VERSION,
                    "slot": ctx_slot,
                },
                "value": {
                    "byIdentity": Value::Object(by_id),
                    "range": {
                        "firstSlot": first_slot,
                        "lastSlot": last_slot,
                    }
                }
            }),
            "blood-state",
        )
    }

    async fn rpc_get_blocks_with_limit(&self, id: Value, params: &Value) -> DispatchOutcome {
        let Some(start_slot) = param_arr_get(params, 0).and_then(Value::as_u64) else {
            return err_outcome(
                id,
                ERR_INVALID_PARAMS,
                "startSlot must be a non-negative integer",
                "blood-state",
            );
        };
        let Some(limit) = param_arr_get(params, 1).and_then(Value::as_u64) else {
            return err_outcome(
                id,
                ERR_INVALID_PARAMS,
                "limit must be a non-negative integer",
                "blood-state",
            );
        };
        if limit > MAX_GET_BLOCKS_RANGE {
            return err_outcome(
                id,
                ERR_INVALID_PARAMS,
                "Limit too large; max 500000",
                "blood-state",
            );
        }
        if let Err(msg) = validate_optional_config_arg(params, 2) {
            return err_outcome(id, ERR_INVALID_PARAMS, msg, "blood-state");
        }
        let commitment = match parse_commitment_from_value(param_arr_get(params, 2)) {
            Ok(c) => c,
            Err(msg) => return err_outcome(id, ERR_INVALID_PARAMS, msg, "blood-state"),
        };

        if limit == 0 {
            return ok_outcome(id, json!([]), "blood-state");
        }

        let tip = self.head_slot_local().max(self.current_slot().await);
        let max_slot = if commitment == CommitmentLevel::Finalized {
            self.resolve_finalized_slot(tip).await
        } else {
            tip
        };
        let db = Arc::clone(&self.db);
        let res = tokio::task::spawn_blocking(move || -> anyhow::Result<Vec<u64>> {
            let indexed = db.indexed_slot();
            let hi = indexed.min(max_slot);
            if indexed == 0 || start_slot > hi {
                return Ok(Vec::new());
            }
            let cap = limit as usize;
            let mut slots = Vec::with_capacity(cap.min(1_024));
            let scan_end = start_slot.saturating_add(MAX_GET_BLOCKS_RANGE).min(hi);
            for s in start_slot..=scan_end {
                if db.get_block(s)?.is_some() {
                    slots.push(s);
                    if slots.len() >= cap {
                        break;
                    }
                }
            }
            Ok(slots)
        })
        .await;

        match res {
            Ok(Ok(slots)) => ok_outcome(id, json!(slots), "blood-state"),
            Ok(Err(err)) => err_outcome(
                id,
                ERR_INTERNAL_ERROR,
                &format!("state db error: {err}"),
                "blood-state",
            ),
            Err(err) => err_outcome(
                id,
                ERR_INTERNAL_ERROR,
                &format!("blocking task error: {err}"),
                "blood-state",
            ),
        }
    }

    async fn rpc_get_identity(&self, id: Value, params: &Value) -> DispatchOutcome {
        if let Some(arr) = params.as_array() {
            if !arr.is_empty() {
                return err_outcome(
                    id,
                    ERR_INVALID_PARAMS,
                    "getIdentity does not accept parameters",
                    "blood-node",
                );
            }
        } else if !params.is_null() {
            return err_outcome(
                id,
                ERR_INVALID_PARAMS,
                "getIdentity does not accept parameters",
                "blood-node",
            );
        }

        if let Some(live) = self.cached_live().await {
            if let Some(me) = live
                .get("me")
                .and_then(Value::as_str)
                .filter(|s| decode_pubkey(s).is_some())
            {
                return ok_outcome(id, json!({ "identity": me }), "blood-node");
            }
        }
        ok_outcome(
            id,
            json!({ "identity": self.proof_signer.pubkey_base58() }),
            "blood-state",
        )
    }

    async fn rpc_minimum_ledger_slot(&self, id: Value, params: &Value) -> DispatchOutcome {
        if let Some(arr) = params.as_array() {
            if !arr.is_empty() {
                return err_outcome(
                    id,
                    ERR_INVALID_PARAMS,
                    "minimumLedgerSlot does not accept parameters",
                    "blood-state",
                );
            }
        } else if !params.is_null() {
            return err_outcome(
                id,
                ERR_INVALID_PARAMS,
                "minimumLedgerSlot does not accept parameters",
                "blood-state",
            );
        }
        self.rpc_get_first_available_block(id, &Value::Array(Vec::new()))
            .await
    }

    fn rpc_get_highest_snapshot_slot(&self, id: Value, params: &Value) -> DispatchOutcome {
        if let Some(arr) = params.as_array() {
            if !arr.is_empty() {
                return err_outcome(
                    id,
                    ERR_INVALID_PARAMS,
                    "getHighestSnapshotSlot does not accept parameters",
                    "blood-state",
                );
            }
        } else if !params.is_null() {
            return err_outcome(
                id,
                ERR_INVALID_PARAMS,
                "getHighestSnapshotSlot does not accept parameters",
                "blood-state",
            );
        }
        let snap = self.db.snapshot_slot();
        if snap == 0 {
            return err_outcome(id, ERR_NO_SNAPSHOT, "No snapshot", "blood-state");
        }
        ok_outcome(
            id,
            json!({
                "full": snap,
                "incremental": Value::Null,
            }),
            "blood-state",
        )
    }

    async fn rpc_get_program_accounts(
        &self,
        id: Value,
        params: &Value,
        v2: bool,
    ) -> DispatchOutcome {
        let Some(arr) = params.as_array() else {
            return err_outcome(
                id,
                ERR_INVALID_PARAMS,
                "getProgramAccounts expects [programId, optional config]",
                "blood-state",
            );
        };
        let Some(prog_str) = arr.first().and_then(Value::as_str) else {
            return err_outcome(
                id,
                ERR_INVALID_PARAMS,
                "first param must be a Base58 program pubkey",
                "blood-state",
            );
        };
        let Some(program_id) = decode_pubkey(prog_str) else {
            return err_outcome(id, ERR_INVALID_PARAMS, "invalid Base58 programId", "blood-state");
        };
        if program_id == SYSTEM_PROGRAM_ID {
            return err_outcome(
                id,
                ERR_INVALID_PARAMS,
                "getProgramAccounts on SystemProgram is disabled for safety",
                "blood-state",
            );
        }

        let cfg = arr.get(1).and_then(Value::as_object);
        let encoding = match cfg
            .and_then(|c| c.get("encoding"))
            .and_then(Value::as_str)
            .unwrap_or("base64")
        {
            "base64" => AccountEncoding::Base64,
            "base64+zstd" => AccountEncoding::Base64Zstd,
            "base58" => AccountEncoding::Base58,
            "jsonParsed" => AccountEncoding::JsonParsed,
            _ => {
                return err_outcome(
                    id,
                    ERR_INVALID_PARAMS,
                    "unsupported encoding; expected base64, base64+zstd, base58, or jsonParsed",
                    "blood-state",
                );
            }
        };
        let with_context = cfg
            .and_then(|c| c.get("withContext"))
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let data_slice = match cfg.and_then(|c| c.get("dataSlice")) {
            None | Some(Value::Null) => None,
            Some(Value::Object(obj)) => {
                let Some(offset) = obj.get("offset").and_then(Value::as_u64) else {
                    return err_outcome(id, ERR_INVALID_PARAMS, "dataSlice.offset required", "blood-state");
                };
                let Some(length) = obj.get("length").and_then(Value::as_u64) else {
                    return err_outcome(id, ERR_INVALID_PARAMS, "dataSlice.length required", "blood-state");
                };
                Some(DataSlice {
                    offset: offset as usize,
                    length: length as usize,
                })
            }
            Some(_) => {
                return err_outcome(id, ERR_INVALID_PARAMS, "dataSlice must be an object", "blood-state");
            }
        };

        let mut data_size: Option<usize> = None;
        let mut memcmp: Vec<(usize, Vec<u8>)> = Vec::new();
        if let Some(filters) = cfg.and_then(|c| c.get("filters")).and_then(Value::as_array) {
            if filters.len() > 8 {
                return err_outcome(id, ERR_INVALID_PARAMS, "at most 8 filters supported", "blood-state");
            }
            for f in filters {
                let Some(obj) = f.as_object() else {
                    return err_outcome(id, ERR_INVALID_PARAMS, "filter must be an object", "blood-state");
                };
                if let Some(sz) = obj.get("dataSize").and_then(Value::as_u64) {
                    data_size = Some(sz as usize);
                } else if let Some(mc) = obj.get("memcmp").and_then(Value::as_object) {
                    let Some(offset) = mc.get("offset").and_then(Value::as_u64) else {
                        return err_outcome(id, ERR_INVALID_PARAMS, "memcmp.offset required", "blood-state");
                    };
                    let Some(bytes_str) = mc.get("bytes").and_then(Value::as_str) else {
                        return err_outcome(id, ERR_INVALID_PARAMS, "memcmp.bytes string required", "blood-state");
                    };
                    let enc = mc.get("encoding").and_then(Value::as_str).unwrap_or("base58");
                    let decoded = match enc {
                        "base64" => base64::engine::general_purpose::STANDARD.decode(bytes_str).ok(),
                        _ => bs58::decode(bytes_str).into_vec().ok(),
                    };
                    let Some(bytes) = decoded else {
                        return err_outcome(id, ERR_INVALID_PARAMS, "invalid memcmp.bytes encoding", "blood-state");
                    };
                    if bytes.len() > 128 {
                        return err_outcome(id, ERR_INVALID_PARAMS, "memcmp.bytes max length is 128", "blood-state");
                    }
                    memcmp.push((offset as usize, bytes));
                }
            }
        }

        let after_pubkey = match cfg
            .and_then(|c| c.get("paginationKey"))
            .and_then(Value::as_str)
        {
            Some(s) if !s.is_empty() => match decode_pubkey(s) {
                Some(pk) => Some(pk),
                None => {
                    return err_outcome(id, ERR_INVALID_PARAMS, "invalid Base58 paginationKey", "blood-state");
                }
            },
            _ => None,
        };
        let default_limit = if v2 { 1_000 } else { 2_500 };
        let limit = cfg
            .and_then(|c| c.get("limit"))
            .and_then(Value::as_u64)
            .map(|n| (n as usize).clamp(1, 10_000))
            .unwrap_or(default_limit);

        let db = Arc::clone(&self.db);
        let ctx_slot = self.db.indexed_slot().max(self.db.snapshot_slot());
        let db_res = tokio::task::spawn_blocking(move || {
            let (rows, next_cursor) = db.get_program_accounts_indexed(
                &program_id,
                data_size,
                &memcmp,
                after_pubkey.as_ref(),
                limit,
            )?;
            let mut mint_decimals: HashMap<[u8; 32], u8> = HashMap::new();
            if encoding == AccountEncoding::JsonParsed {
                for (_, acct) in &rows {
                    if let Some((mint, _, _, _)) = parse_token_account_meta(&acct.owner, &acct.data)
                    {
                        if !mint_decimals.contains_key(&mint) {
                            if let Some(d) = db.get_mint_decimals_hot(&mint) {
                                mint_decimals.insert(mint, d);
                            }
                        }
                    }
                }
            }
            let mut encoded_rows = Vec::with_capacity(rows.len());
            for (pk, acct) in rows {
                let val = match encode_account_value(&acct, encoding, data_slice, &mint_decimals) {
                    Ok(v) => v,
                    Err(msg) => return Err(anyhow::anyhow!(msg)),
                };
                encoded_rows.push(json!({
                    "pubkey": encode_pubkey(&pk),
                    "account": val,
                }));
            }
            Ok((encoded_rows, next_cursor.map(|k| encode_pubkey(&k))))
        })
        .await;

        match db_res {
            Ok(Ok((accounts, pagination_key))) => {
                if !v2 && pagination_key.is_some() {
                    return err_outcome(
                        id,
                        ERR_RATE_LIMITED,
                        GPA_TRUNCATED_ERROR_MSG,
                        "blood-state",
                    );
                }
                let result = if v2 {
                    let body = json!({
                        "accounts": accounts,
                        "paginationKey": pagination_key,
                    });
                    if with_context {
                        json!({ "context": { "slot": ctx_slot }, "value": body })
                    } else {
                        body
                    }
                } else if with_context {
                    json!({ "context": { "slot": ctx_slot }, "value": accounts })
                } else {
                    json!(accounts)
                };
                ok_outcome(id, result, "blood-state")
            }
            Ok(Err(err)) => err_outcome(
                id,
                ERR_INTERNAL_ERROR,
                &format!("getProgramAccounts error: {err}"),
                "blood-state",
            ),
            Err(err) => err_outcome(
                id,
                ERR_INTERNAL_ERROR,
                &format!("blocking task error: {err}"),
                "blood-state",
            ),
        }
    }

    async fn rpc_get_token_largest_accounts(&self, id: Value, params: &Value) -> DispatchOutcome {
        let Some(arr) = params.as_array() else {
            return err_outcome(
                id,
                ERR_INVALID_PARAMS,
                "getTokenLargestAccounts expects [mintPubkey]",
                "blood-state",
            );
        };
        let Some(mint_str) = arr.first().and_then(Value::as_str) else {
            return err_outcome(
                id,
                ERR_INVALID_PARAMS,
                "first param must be a Base58 mint pubkey",
                "blood-state",
            );
        };
        let Some(mint) = decode_pubkey(mint_str) else {
            return err_outcome(id, ERR_INVALID_PARAMS, "invalid Base58 mint pubkey", "blood-state");
        };
        if let Err(msg) = validate_optional_config_arg(params, 1) {
            return err_outcome(id, ERR_INVALID_PARAMS, msg, "blood-state");
        }
        if let Err(msg) = parse_commitment_from_value(param_arr_get(params, 1)) {
            return err_outcome(id, ERR_INVALID_PARAMS, msg, "blood-state");
        }

        let db = Arc::clone(&self.db);
        let mint_b58_owned = mint_str.to_string();
        let ctx_slot = self.db.indexed_slot().max(self.db.snapshot_slot());
        let db_res = tokio::task::spawn_blocking(
            move || -> anyhow::Result<Result<Vec<Value>, (&'static str, Vec<String>)>> {
                let snap_ready = db.is_snapshot_ready();
                let mut stale_accounts: Vec<String> = Vec::new();
                let mut seen_stale: HashSet<String> = HashSet::new();

                // 1. Validate mint account and fetch real decimals via `get_mint_decimals_batch`
                //    (NEVER invent `0` decimals when mint is missing or stale!).
                let mint_acct = db.get_account(&mint)?;
                let mint_stale_or_missing = match &mint_acct {
                    Some(m) => m.stale || !m.sure || m.lamports == 0,
                    None => true,
                };
                if mint_stale_or_missing {
                    if seen_stale.insert(mint_b58_owned.clone()) {
                        stale_accounts.push(mint_b58_owned.clone());
                    }
                    return Ok(Err((
                        "mint decimals unknown or mint account stale",
                        stale_accounts,
                    )));
                }
                let dec_map = db.get_mint_decimals_batch(&[mint])?;
                let Some(&decimals) = dec_map.get(&mint) else {
                    if seen_stale.insert(mint_b58_owned.clone()) {
                        stale_accounts.push(mint_b58_owned.clone());
                    }
                    return Ok(Err((
                        "mint decimals unknown or mint account stale",
                        stale_accounts,
                    )));
                };

                // 2. Fetch top-20 indexed candidates and verify EVERY holder account is fresh (`sure && !stale`)!
                let rows = db.get_token_largest_accounts_indexed(&mint, 20)?;
                if rows.is_empty() {
                    if !snap_ready {
                        if seen_stale.insert(mint_b58_owned.clone()) {
                            stale_accounts.push(mint_b58_owned);
                        }
                        return Ok(Err((ACCOUNT_STALE_ERROR_MSG, stale_accounts)));
                    }
                    return Ok(Ok(Vec::new()));
                }

                let ata_keys: Vec<[u8; 32]> = rows.iter().map(|(ata, _)| *ata).collect();
                let accts = db.multi_get_accounts_arc(&ata_keys)?;

                let mut live_holders: Vec<([u8; 32], u64)> = Vec::with_capacity(rows.len());
                for ((ata, indexed_amount), maybe_acct) in rows.into_iter().zip(accts.into_iter()) {
                    match maybe_acct {
                        Some(acct) => {
                            if acct.stale || !acct.sure {
                                let pk_s = encode_pubkey(&ata);
                                if seen_stale.insert(pk_s.clone()) {
                                    stale_accounts.push(pk_s);
                                }
                                continue;
                            }
                            if acct.lamports == 0 {
                                continue;
                            }
                            let amount = parse_token_account_meta(&acct.owner, &acct.data)
                                .map(|(_, _, amt, _)| amt)
                                .unwrap_or(indexed_amount);
                            live_holders.push((ata, amount));
                        }
                        None => {
                            if !snap_ready {
                                let pk_s = encode_pubkey(&ata);
                                if seen_stale.insert(pk_s.clone()) {
                                    stale_accounts.push(pk_s);
                                }
                            }
                        }
                    }
                }

                if !stale_accounts.is_empty() {
                    return Ok(Err((ACCOUNT_STALE_ERROR_MSG, stale_accounts)));
                }

                live_holders.sort_unstable_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(&b.0)));
                let mut out = Vec::with_capacity(live_holders.len());
                for (ata, amount) in live_holders {
                    let mut entry = token_amount_json(amount, decimals);
                    if let Some(obj) = entry.as_object_mut() {
                        obj.insert("address".to_string(), json!(encode_pubkey(&ata)));
                    }
                    out.push(entry);
                }
                Ok(Ok(out))
            },
        )
        .await;

        match db_res {
            Ok(Ok(Ok(holders))) => ok_outcome(
                id,
                json!({
                    "context": {
                        "apiVersion": RPC_API_VERSION,
                        "slot": ctx_slot,
                    },
                    "value": holders,
                }),
                "blood-state",
            ),
            Ok(Ok(Err((msg, stale_accounts)))) => {
                stale_accounts_error_outcome(id, msg, stale_accounts, "blood-state")
            }
            Ok(Err(err)) => err_outcome(
                id,
                ERR_INTERNAL_ERROR,
                &format!("getTokenLargestAccounts error: {err}"),
                "blood-state",
            ),
            Err(err) => err_outcome(
                id,
                ERR_INTERNAL_ERROR,
                &format!("blocking task error: {err}"),
                "blood-state",
            ),
        }
    }

    async fn rpc_get_token_accounts_by_delegate(
        &self,
        id: Value,
        params: &Value,
    ) -> DispatchOutcome {
        let Some(delegate_str) = param_arr_get(params, 0).and_then(Value::as_str) else {
            return err_outcome(
                id,
                ERR_INVALID_PARAMS,
                "Expected [delegateAddress, { mint } | { programId }, config?]",
                "blood-state",
            );
        };
        let Some(delegate_key) = decode_pubkey(delegate_str) else {
            return err_outcome(id, ERR_INVALID_PARAMS, "Invalid delegate address", "blood-state");
        };
        let Some(filter_obj) = param_arr_get(params, 1).and_then(Value::as_object) else {
            return err_outcome(
                id,
                ERR_INVALID_PARAMS,
                "Expected [delegateAddress, { mint } | { programId }, config?]",
                "blood-state",
            );
        };

        let raw_mint = filter_obj.get("mint").filter(|v| !v.is_null());
        let raw_program = filter_obj.get("programId").filter(|v| !v.is_null());
        if (raw_mint.is_none() && raw_program.is_none())
            || (raw_mint.is_some() && raw_program.is_some())
        {
            return err_outcome(
                id,
                ERR_INVALID_PARAMS,
                "Filter must specify exactly one of mint or programId",
                "blood-state",
            );
        }

        let mint_filter = match raw_mint {
            Some(v) => {
                let Some(s) = v.as_str().and_then(decode_pubkey) else {
                    return err_outcome(
                        id,
                        ERR_INVALID_PARAMS,
                        "Invalid mint filter address",
                        "blood-state",
                    );
                };
                Some(s)
            }
            None => None,
        };

        let mut unsupported_program = false;
        let programs_to_scan: Vec<[u8; 32]> = match raw_program {
            Some(v) => {
                let Some(pk) = v.as_str().and_then(decode_pubkey) else {
                    return err_outcome(
                        id,
                        ERR_INVALID_PARAMS,
                        "Invalid programId filter address",
                        "blood-state",
                    );
                };
                if pk == SPL_TOKEN_PROGRAM_ID || pk == TOKEN_2022_PROGRAM_ID {
                    vec![pk]
                } else {
                    unsupported_program = true;
                    Vec::new()
                }
            }
            None => vec![SPL_TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID],
        };

        let (encoding, data_slice) = match parse_account_config(param_arr_get(params, 2)) {
            Ok(cfg) => cfg,
            Err(msg) => return err_outcome(id, ERR_INVALID_PARAMS, msg, "blood-state"),
        };
        if let Err(msg) = parse_commitment_from_value(param_arr_get(params, 2)) {
            return err_outcome(id, ERR_INVALID_PARAMS, msg, "blood-state");
        }

        if unsupported_program {
            let slot = self.current_slot().await;
            return ok_outcome(
                id,
                json!({
                    "context": {
                        "apiVersion": RPC_API_VERSION,
                        "slot": slot,
                    },
                    "value": [],
                }),
                "blood-state",
            );
        }

        // SPL Token / Token-2022 Account layout:
        //   0..32   mint: Pubkey
        //   72..76  delegate COption tag (`1u32 LE` = Some)
        //   76..108 delegate: Pubkey
        let mut delegate_coption = Vec::with_capacity(36);
        delegate_coption.extend_from_slice(&1u32.to_le_bytes());
        delegate_coption.extend_from_slice(&delegate_key);

        let mut memcmp: Vec<(usize, Vec<u8>)> = Vec::with_capacity(2);
        if let Some(mint_pk) = mint_filter {
            memcmp.push((0, mint_pk.to_vec()));
        }
        memcmp.push((72, delegate_coption));

        let db = Arc::clone(&self.db);
        let delegate_str_owned = delegate_str.to_string();
        let db_res = tokio::task::spawn_blocking(
            move || -> anyhow::Result<Result<(u64, Vec<Value>), (&'static str, Vec<String>)>> {
                let head = db.indexed_slot().max(db.snapshot_slot());
                let snap_ready = db.is_snapshot_ready();
                let mut matched: Vec<([u8; 32], Arc<StoredAccount>)> = Vec::new();

                for prog_id in programs_to_scan {
                    let data_size = if prog_id == SPL_TOKEN_PROGRAM_ID {
                        Some(SPL_TOKEN_ACCOUNT_SPACE)
                    } else {
                        None
                    };
                    let max_pages: usize = if mint_filter.is_some() { 64 } else { 1 };
                    let mut cursor: Option<[u8; 32]> = None;
                    let mut truncated_program_scan = false;
                    for page in 0..max_pages {
                        if matched.len() >= MAX_TOKENS_LIMIT {
                            break;
                        }
                        let remaining = MAX_TOKENS_LIMIT - matched.len();
                        let (rows, next_cursor) = db.get_program_accounts_indexed(
                            &prog_id,
                            data_size,
                            &memcmp,
                            cursor.as_ref(),
                            remaining,
                        )?;
                        for (pk, acct) in rows {
                            if acct.lamports > 0
                                && parse_token_account_meta(&acct.owner, &acct.data).is_some()
                            {
                                matched.push((pk, acct));
                            }
                        }
                        if next_cursor.is_none() || next_cursor == cursor {
                            break;
                        }
                        if page + 1 >= max_pages {
                            truncated_program_scan = true;
                            break;
                        }
                        cursor = next_cursor;
                    }
                    if truncated_program_scan {
                        return Ok(Err((
                            "getTokenAccountsByDelegate by programId exceeds unindexed scan window; pass a { mint } filter",
                            vec![delegate_str_owned],
                        )));
                    }
                }

                // Refuse any stale/unsure matched delegated token accounts with `-32016` + `staleAccounts`!
                let mut stale_accounts: Vec<String> = Vec::new();
                let mut seen_stale: HashSet<String> = HashSet::new();
                for (pk, acct) in &matched {
                    if acct.stale || !acct.sure {
                        let s = encode_pubkey(pk);
                        if seen_stale.insert(s.clone()) {
                            stale_accounts.push(s);
                        }
                    }
                }
                if !stale_accounts.is_empty() {
                    return Ok(Err((ACCOUNT_STALE_ERROR_MSG, stale_accounts)));
                }
                if matched.is_empty() && !snap_ready {
                    return Ok(Err((ACCOUNT_STALE_ERROR_MSG, vec![delegate_str_owned])));
                }

                let mut mint_decimals: HashMap<[u8; 32], u8> = HashMap::new();
                if encoding == AccountEncoding::JsonParsed && !matched.is_empty() {
                    let mut unique_mints: Vec<[u8; 32]> = Vec::new();
                    let mut seen_mints: HashSet<[u8; 32]> = HashSet::new();
                    for (_, acct) in &matched {
                        if let Some((mint_pk, _, _, _)) =
                            parse_token_account_meta(&acct.owner, &acct.data)
                        {
                            if seen_mints.insert(mint_pk) {
                                unique_mints.push(mint_pk);
                            }
                        }
                    }
                    let mint_accts = db.multi_get_accounts_arc(&unique_mints)?;
                    let mut missing_or_stale_mints: Vec<String> = Vec::new();
                    for (mint_pk, maybe_m) in unique_mints.iter().zip(mint_accts.iter()) {
                        match maybe_m {
                            Some(m) if m.sure && !m.stale && m.lamports > 0 => {}
                            _ => missing_or_stale_mints.push(encode_pubkey(mint_pk)),
                        }
                    }
                    if !missing_or_stale_mints.is_empty() {
                        return Ok(Err((
                            "mint decimals unknown or mint account stale",
                            missing_or_stale_mints,
                        )));
                    }
                    let decs = db.get_mint_decimals_batch(&unique_mints)?;
                    for mint_pk in &unique_mints {
                        if !decs.contains_key(mint_pk) {
                            missing_or_stale_mints.push(encode_pubkey(mint_pk));
                        }
                    }
                    if !missing_or_stale_mints.is_empty() {
                        return Ok(Err((
                            "mint decimals unknown or mint account stale",
                            missing_or_stale_mints,
                        )));
                    }
                    mint_decimals = decs;
                }

                let mut max_slot = head;
                let mut out = Vec::with_capacity(matched.len());
                for (pk, acct) in matched {
                    max_slot = max_slot.max(acct.slot);
                    let encoded = match encode_account_value(
                        &acct,
                        encoding,
                        data_slice,
                        &mint_decimals,
                    ) {
                        Ok(v) => v,
                        Err(msg) => return Err(anyhow::anyhow!(msg)),
                    };
                    out.push(json!({
                        "pubkey": encode_pubkey(&pk),
                        "account": encoded,
                    }));
                }

                Ok(Ok((max_slot, out)))
            },
        )
        .await;

        match db_res {
            Ok(Ok(Ok((slot, values)))) => ok_outcome(
                id,
                json!({
                    "context": {
                        "apiVersion": RPC_API_VERSION,
                        "slot": slot,
                    },
                    "value": values,
                }),
                "blood-state",
            ),
            Ok(Ok(Err((msg, stale_accounts)))) => {
                stale_accounts_error_outcome(id, msg, stale_accounts, "blood-state")
            }
            Ok(Err(err)) => {
                let msg = err.to_string();
                if msg.contains("Encoded binary (base 58)") {
                    err_outcome(id, ERR_INVALID_PARAMS, &msg, "blood-state")
                } else {
                    err_outcome(
                        id,
                        ERR_INTERNAL_ERROR,
                        &format!("getTokenAccountsByDelegate error: {msg}"),
                        "blood-state",
                    )
                }
            }
            Err(err) => err_outcome(
                id,
                ERR_INTERNAL_ERROR,
                &format!("blocking task error: {err}"),
                "blood-state",
            ),
        }
    }

    async fn rpc_get_tip_floor(&self, id: Value, _params: &Value) -> DispatchOutcome {
        let snap = self.hub.load_full().and_then(|h| h.tip_oracle().snapshot());
        let value = match snap {
            Some(s) => serde_json::to_value(&s).unwrap_or(Value::Null),
            None => json!({
                "slot": self.db.indexed_slot().max(self.db.snapshot_slot()),
                "slots": 0,
                "samples": 0,
                "landed_tips_25th_percentile": 0.0,
                "landed_tips_50th_percentile": 0.0,
                "landed_tips_75th_percentile": 0.0,
                "landed_tips_95th_percentile": 0.0,
                "landed_tips_99th_percentile": 0.0,
                "ema_landed_tips_50th_percentile": 0.0,
                "p25_lamports": 0,
                "p50_lamports": 0,
                "p75_lamports": 0,
                "p95_lamports": 0,
                "p99_lamports": 0,
            }),
        };
        ok_outcome(id, value, "blood-jito")
    }

    // -----------------------------------------------------------------------
    // Priority Fee Oracle (`getPriorityFeeEstimate`, `getRecentPrioritizationFees`, `blood_getPriorityFees`)
    // -----------------------------------------------------------------------

    async fn fetch_normalized_fees(&self, account: Option<&str>) -> Option<NormalizedSvmFees> {
        // 0-hop in-process `FeeOracle` fast-path (both global and per-account) — zero HTTP!
        if let Some(hub) = self.hub.load_full() {
            let acct_pk = account.and_then(decode_pubkey);
            if let Some(snap) = hub.fee_oracle().snapshot(acct_pk.as_ref()) {
                return Some(fee_oracle_to_normalized(&snap, account));
            }
        }

        match account {
            None => {
                let raw = self.cached_priority_fee().await?;
                parse_svm_fees(&raw)
            }
            Some(addr) => {
                let raw = self
                    .fetch_node_json(&format!("/market/rpc/fees/{addr}"), false)
                    .await?;
                parse_svm_fees(&raw)
            }
        }
    }

    async fn rpc_get_priority_fee_estimate(&self, id: Value, params: &Value) -> DispatchOutcome {
        let cfg_obj = if let Some(arr) = params.as_array() {
            match arr.first() {
                None | Some(Value::Null) => None,
                Some(Value::Object(m)) => Some(m),
                Some(_) => {
                    return err_outcome(
                        id,
                        ERR_INVALID_PARAMS,
                        "params[0] must be an options object",
                        "blood-svm",
                    );
                }
            }
        } else if let Some(m) = params.as_object() {
            Some(m)
        } else if params.is_null() {
            None
        } else {
            return err_outcome(
                id,
                ERR_INVALID_PARAMS,
                "params must be an array or object",
                "blood-svm",
            );
        };

        let mut priority_level: Option<String> = None;
        let mut account: Option<String> = None;
        let mut account_pks: Vec<[u8; 32]> = Vec::new();

        if let Some(cfg) = cfg_obj {
            if let Some(lvl) = cfg.get("priorityLevel").and_then(Value::as_str) {
                priority_level = Some(lvl.to_string());
            } else if let Some(opts) = cfg.get("options").and_then(Value::as_object) {
                if let Some(lvl) = opts.get("priorityLevel").and_then(Value::as_str) {
                    priority_level = Some(lvl.to_string());
                }
            }

            if let Some(keys_val) = cfg.get("accountKeys").filter(|v| !v.is_null()) {
                let Some(keys) = keys_val.as_array() else {
                    return err_outcome(
                        id,
                        ERR_INVALID_PARAMS,
                        "accountKeys must be an array of Solana addresses",
                        "blood-svm",
                    );
                };
                if keys.len() > MAX_FEE_ACCOUNTS {
                    return err_outcome(
                        id,
                        ERR_INVALID_PARAMS,
                        "accountKeys exceeds maximum of 128 addresses",
                        "blood-svm",
                    );
                }
                for key in keys {
                    let Some(s) = key.as_str() else {
                        return err_outcome(
                            id,
                            ERR_INVALID_PARAMS,
                            "Invalid address in accountKeys",
                            "blood-svm",
                        );
                    };
                    let Some(pk) = decode_pubkey(s) else {
                        return err_outcome(
                            id,
                            ERR_INVALID_PARAMS,
                            "Invalid address in accountKeys",
                            "blood-svm",
                        );
                    };
                    account_pks.push(pk);
                }
                if let Some(first) = keys.first().and_then(Value::as_str) {
                    account = Some(first.to_string());
                }
            } else if let Some(acct_val) = cfg.get("account").filter(|v| !v.is_null()) {
                let Some(s) = acct_val.as_str() else {
                    return err_outcome(
                        id,
                        ERR_INVALID_PARAMS,
                        "Invalid account address",
                        "blood-svm",
                    );
                };
                let Some(pk) = decode_pubkey(s) else {
                    return err_outcome(
                        id,
                        ERR_INVALID_PARAMS,
                        "Invalid account address",
                        "blood-svm",
                    );
                };
                account_pks.push(pk);
                account = Some(s.to_string());
            }
        }

        // 0-hop in-process `FeeOracle` probe across all supplied `accountKeys` (or global) FIRST!
        if let Some(hub) = self.hub.load_full() {
            let oracle = hub.fee_oracle();
            let oracle_hit = if account_pks.is_empty() {
                oracle
                    .snapshot(None)
                    .map(|snap| fee_oracle_to_normalized(&snap, None))
            } else {
                // Pick the hottest matching account from `accountKeys` in O(k) RAM reads.
                let mut best: Option<FeeOracleSnapshot> = None;
                for pk in &account_pks {
                    if let Some(snap) = oracle.snapshot(Some(pk)) {
                        let replace = match &best {
                            None => true,
                            Some(cur) => snap.p75 > cur.p75 || (snap.p75 == cur.p75 && snap.samples > cur.samples),
                        };
                        if replace {
                            best = Some(snap);
                        }
                    }
                }
                best.map(|snap| fee_oracle_to_normalized(&snap, account.as_deref()))
            };

            if let Some(fees) = oracle_hit {
                let source = fees.source;
                let formatted = format_priority_fee_estimate(&fees, priority_level.as_deref());
                if account_pks.is_empty() && priority_level.is_none() {
                    if let Some(est_tpl) = HotTemplate::dynamic_value(&formatted, source) {
                        self.templates.rcu(|old| {
                            let mut next = (**old).clone();
                            next.priority_fee_estimate = Some(est_tpl.clone());
                            next.fee_oracle_slot = fees.slot;
                            next
                        });
                    }
                }
                return ok_outcome(id, formatted, source);
            }
        }

        let Some(fees) = self.fetch_normalized_fees(account.as_deref()).await else {
            return err_outcome(
                id,
                ERR_SERVER_ERROR,
                "Blood SVM priority fee oracle unavailable",
                "blood-svm",
            );
        };

        let source = fees.source;
        let formatted = format_priority_fee_estimate(&fees, priority_level.as_deref());
        if account.is_none() && priority_level.is_none() {
            if let Some(est_tpl) = HotTemplate::dynamic_value(&formatted, source) {
                self.templates.rcu(|old| {
                    let mut next = (**old).clone();
                    next.priority_fee_estimate = Some(est_tpl.clone());
                    next
                });
            }
        }
        ok_outcome(id, formatted, source)
    }

    async fn rpc_get_recent_prioritization_fees(
        &self,
        id: Value,
        params: &Value,
    ) -> DispatchOutcome {
        let mut account: Option<String> = None;
        if let Some(first) = param_arr_get(params, 0).filter(|v| !v.is_null()) {
            let Some(keys) = first.as_array() else {
                return err_outcome(
                    id,
                    ERR_INVALID_PARAMS,
                    "params[0] must be an array of up to 128 Solana addresses",
                    "blood-svm",
                );
            };
            if keys.len() > MAX_FEE_ACCOUNTS {
                return err_outcome(
                    id,
                    ERR_INVALID_PARAMS,
                    "params[0] must be an array of up to 128 Solana addresses",
                    "blood-svm",
                );
            }
            for key in keys {
                let Some(s) = key.as_str().filter(|s| decode_pubkey(s).is_some()) else {
                    return err_outcome(
                        id,
                        ERR_INVALID_PARAMS,
                        "Invalid address in account list",
                        "blood-svm",
                    );
                };
                if account.is_none() {
                    account = Some(s.to_string());
                }
            }
        }

        let Some(fees) = self.fetch_normalized_fees(account.as_deref()).await else {
            return err_outcome(
                id,
                ERR_SERVER_ERROR,
                "Blood SVM priority fee oracle unavailable",
                "blood-svm",
            );
        };

        let source = fees.source;
        let rows: Vec<Value> = fees
            .recent
            .iter()
            .map(|r| {
                json!({
                    "slot": r.slot,
                    "prioritizationFee": r.p50,
                })
            })
            .collect();
        ok_outcome(id, Value::Array(rows), source)
    }

    async fn rpc_blood_get_priority_fees(&self, id: Value, params: &Value) -> DispatchOutcome {
        let had_param = match params {
            Value::Array(arr) => arr.first().is_some_and(|v| !v.is_null()),
            Value::Object(map) => {
                map.get("account").is_some_and(|v| !v.is_null())
                    || map.get("address").is_some_and(|v| !v.is_null())
            }
            _ => false,
        };
        let maybe_account = extract_address_param(params, &["account", "address"]);
        if had_param && maybe_account.is_none() {
            return err_outcome(
                id,
                ERR_INVALID_PARAMS,
                "Invalid account address",
                "blood-svm",
            );
        }

        let Some(fees) = self.fetch_normalized_fees(maybe_account.as_deref()).await else {
            return err_outcome(
                id,
                ERR_SERVER_ERROR,
                "Blood SVM priority fee oracle unavailable",
                "blood-svm",
            );
        };

        let source = fees.source;
        let formatted = format_fees_oracle(&fees);
        if maybe_account.is_none() {
            if let Some(full_tpl) = HotTemplate::dynamic_value(&formatted, source) {
                self.templates.rcu(|old| {
                    let mut next = (**old).clone();
                    next.priority_fees_full = Some(full_tpl.clone());
                    next
                });
            }
        }
        ok_outcome(id, formatted, source)
    }

    // -----------------------------------------------------------------------
    // Direct QUIC & Jito Write Path & Local Simulation
    // -----------------------------------------------------------------------

    async fn rpc_send_transaction(&self, id: Value, params: &Value) -> DispatchOutcome {
        let Some(encoded_raw) = param_arr_get(params, 0).and_then(Value::as_str) else {
            return err_outcome(
                id,
                ERR_INVALID_PARAMS,
                "Transaction must be a non-empty encoded string",
                "blood-quic",
            );
        };
        let encoded = encoded_raw.trim();
        if encoded.is_empty() {
            return err_outcome(
                id,
                ERR_INVALID_PARAMS,
                "Transaction must be a non-empty encoded string",
                "blood-quic",
            );
        }

        let cfg = match param_arr_get(params, 1) {
            None | Some(Value::Null) => None,
            Some(Value::Object(m)) => Some(m),
            Some(_) => {
                return err_outcome(
                    id,
                    ERR_INVALID_PARAMS,
                    "Optional config parameter must be an object",
                    "blood-quic",
                );
            }
        };

        let encoding = match cfg
            .and_then(|c| c.get("encoding"))
            .filter(|v| !v.is_null())
        {
            None => "base64",
            Some(v) => match v.as_str() {
                Some("base64") => "base64",
                Some("base58") => "base58",
                _ => {
                    return err_outcome(
                        id,
                        ERR_INVALID_PARAMS,
                        "Unsupported encoding: use \"base64\" or \"base58\"",
                        "blood-quic",
                    );
                }
            },
        };

        let wire = match decode_tx_wire(encoded, Some(encoding)) {
            Ok(bytes) => bytes,
            Err(msg) => return err_outcome(id, ERR_INVALID_PARAMS, msg, "blood-quic"),
        };

        let first_sig = match extract_first_tx_signature(&wire) {
            Ok(sig) => sig,
            Err(msg) => return err_outcome(id, ERR_INVALID_PARAMS, msg, "blood-quic"),
        };
        let sig_b58 = encode_signature(&first_sig);

        let bundle_only = cfg
            .and_then(|c| c.get("bundleOnly"))
            .and_then(Value::as_bool)
            == Some(true);
        let use_jito = cfg.and_then(|c| c.get("jito")).and_then(Value::as_bool) == Some(true);
        let skip_preflight = cfg
            .and_then(|c| c.get("skipPreflight"))
            .and_then(Value::as_bool);
        let preferred_region = cfg
            .and_then(|c| c.get("jitoRegion").or_else(|| c.get("region")))
            .and_then(Value::as_str)
            .and_then(normalize_jito_region_hint)
            .or_else(|| self.templates.load().last_leader_region.clone());

        // MEV-protected bundle-only path: route exclusively through Jito (parallel dual-region), never leak to QUIC.
        if bundle_only {
            return match self
                .jito
                .send_transaction_parallel_dual(
                    encoded,
                    Some(encoding),
                    true,
                    preferred_region.as_deref(),
                )
                .await
            {
                Ok(res) => {
                    if let Some(bid) = res.bundle_id.as_deref() {
                        if is_valid_jito_bundle_id(bid) {
                            let mut tracker = self
                                .tracked_bundles
                                .lock()
                                .unwrap_or_else(|e| e.into_inner());
                            tracker.track(bid, vec![sig_b58.clone()]);
                        }
                    }
                    let returned_sig = if decode_signature(&res.result).is_some() {
                        res.result
                    } else {
                        sig_b58
                    };
                    ok_outcome(id, json!(returned_sig), "blood-jito")
                }
                Err(err) => {
                    let (code, message) = map_jito_error(&err);
                    err_outcome(id, code, &sanitize_error_message(&message), "blood-jito")
                }
            };
        }

        // Optional local preflight simulation when caller explicitly sets `skipPreflight: false`.
        if skip_preflight == Some(false) {
            if let Some(sim) = self
                .post_node_json(
                    "/market/rpc/simulate",
                    "application/octet-stream",
                    wire.clone(),
                    true,
                )
                .await
            {
                let sure = sim.get("sure").and_then(Value::as_bool) == Some(true);
                let sim_err = sim.get("err").filter(|v| !v.is_null());
                if sure {
                    if let Some(err_val) = sim_err {
                        let logs = sim
                            .get("logs")
                            .cloned()
                            .unwrap_or_else(|| Value::Array(Vec::new()));
                        return DispatchOutcome {
                            payload: RpcResponsePayload::Json(make_rpc_error(
                                id,
                                ERR_SEND_ERROR,
                                "Transaction simulation failed",
                                Some(json!({
                                    "err": err_val,
                                    "logs": logs,
                                })),
                            )),
                            source: "blood-svm",
                        };
                    }
                }
            }
        }

        // Dual-rail Blood Turbo race (`jito: true` OR auto-detected Jito tip account in static keys):
        // Launch BOTH Blood Prophet QUIC (`blood-node`) and Prophet geo-pinned parallel dual-region
        // Jito Block Engine in parallel, returning on the FIRST rail ACK while letting the slower
        // rail finish detached in the background.
        let auto_jito_tip = tx_contains_jito_tip(&wire);
        if use_jito || auto_jito_tip {
            let quic_client = self.client.clone();
            let quic_node_url = self.node_url.clone();
            let quic_send_key = self.send_key.clone();
            let quic_wire = wire.clone();
            let mut quic_handle = tokio::spawn(async move {
                post_node_ok_with(
                    &quic_client,
                    &quic_node_url,
                    &quic_send_key,
                    "/send",
                    "application/octet-stream",
                    quic_wire,
                    true,
                )
                .await
            });

            let jito = Arc::clone(&self.jito);
            let jito_encoded = encoded.to_string();
            let jito_encoding: &'static str = encoding;
            let jito_pref = preferred_region;
            let mut jito_handle = tokio::spawn(async move {
                jito.send_transaction_parallel_dual(
                    &jito_encoded,
                    Some(jito_encoding),
                    false,
                    jito_pref.as_deref(),
                )
                .await
            });

            tokio::select! {
                quic_res = &mut quic_handle => {
                    if matches!(quic_res, Ok(true)) {
                        // First ACK from Blood QUIC; `jito_handle` stays detached in the background.
                        return ok_outcome(id, json!(sig_b58), "blood-quic");
                    }
                    if let Ok(Ok(res)) = jito_handle.await {
                        let returned_sig = if decode_signature(&res.result).is_some() {
                            res.result
                        } else {
                            sig_b58
                        };
                        return ok_outcome(id, json!(returned_sig), "blood-jito");
                    }
                    return err_outcome(
                        id,
                        ERR_SEND_ERROR,
                        "Transaction rejected by both Blood QUIC courier and Jito relay",
                        "blood-quic",
                    );
                }
                jito_res = &mut jito_handle => {
                    if let Ok(Ok(res)) = jito_res {
                        // First ACK from Jito; `quic_handle` stays detached in the background.
                        let returned_sig = if decode_signature(&res.result).is_some() {
                            res.result
                        } else {
                            sig_b58
                        };
                        return ok_outcome(id, json!(returned_sig), "blood-jito");
                    }
                    if matches!(quic_handle.await, Ok(true)) {
                        return ok_outcome(id, json!(sig_b58), "blood-quic");
                    }
                    return err_outcome(
                        id,
                        ERR_SEND_ERROR,
                        "Transaction rejected by both Blood QUIC courier and Jito relay",
                        "blood-quic",
                    );
                }
            }
        }

        // Direct single-hop localhost Blood Node QUIC courier (`POST /send`).
        if self
            .post_node_ok("/send", "application/octet-stream", wire, true)
            .await
        {
            ok_outcome(id, json!(sig_b58), "blood-quic")
        } else {
            err_outcome(
                id,
                ERR_SEND_ERROR,
                "Blood Node QUIC courier did not accept the transaction",
                "blood-quic",
            )
        }
    }

    async fn rpc_simulate_transaction(&self, id: Value, params: &Value) -> DispatchOutcome {
        let Some(encoded_raw) = param_arr_get(params, 0).and_then(Value::as_str) else {
            return err_outcome(
                id,
                ERR_INVALID_PARAMS,
                "Transaction must be a non-empty encoded string",
                "blood-svm",
            );
        };
        let encoded = encoded_raw.trim();
        if encoded.is_empty() {
            return err_outcome(
                id,
                ERR_INVALID_PARAMS,
                "Transaction must be a non-empty encoded string",
                "blood-svm",
            );
        }

        let cfg = match param_arr_get(params, 1) {
            None | Some(Value::Null) => None,
            Some(Value::Object(m)) => Some(m),
            Some(_) => {
                return err_outcome(
                    id,
                    ERR_INVALID_PARAMS,
                    "Optional config parameter must be an object",
                    "blood-svm",
                );
            }
        };

        let explicit_encoding = match cfg
            .and_then(|c| c.get("encoding"))
            .filter(|v| !v.is_null())
        {
            None => None,
            Some(v) => match v.as_str() {
                Some("base64") => Some("base64"),
                Some("base58") => Some("base58"),
                _ => {
                    return err_outcome(
                        id,
                        ERR_INVALID_PARAMS,
                        "Unsupported encoding: use \"base64\" or \"base58\"",
                        "blood-svm",
                    );
                }
            },
        };

        let wire = match decode_tx_wire(encoded, explicit_encoding) {
            Ok(bytes) => bytes,
            Err(msg) => return err_outcome(id, ERR_INVALID_PARAMS, msg, "blood-svm"),
        };

        let want_inner = cfg
            .and_then(|c| c.get("innerInstructions"))
            .and_then(Value::as_bool)
            == Some(true);
        let sim_path = if want_inner {
            "/market/rpc/simulate?inner=1"
        } else {
            "/market/rpc/simulate"
        };

        let mut sim = match self
            .post_node_json(sim_path, "application/octet-stream", wire.clone(), true)
            .await
        {
            Some(v) => v,
            None => {
                return err_outcome(
                    id,
                    ERR_SERVER_ERROR,
                    "Blood SVM simulator unavailable",
                    "blood-svm",
                );
            }
        };

        let mut hydrated_from_state = false;
        if sim.get("sure").and_then(Value::as_bool) == Some(false) {
            let needed = collect_missing_and_stale_keys(&sim);
            if !needed.is_empty() && needed.len() <= MAX_ACCOUNTS_BATCH {
                let hint_slot = json_u64_any(&sim, &["slot"]).unwrap_or(0);
                if self.hydrate_svm_from_nvme(&needed, hint_slot).await {
                    if let Some(retried) = self
                        .post_node_json(sim_path, "application/octet-stream", wire, true)
                        .await
                    {
                        sim = retried;
                        hydrated_from_state = true;
                    }
                }
            }
        }

        if sim.get("sure").and_then(Value::as_bool) != Some(true) {
            return err_outcome(
                id,
                ERR_SERVER_ERROR,
                "Simulation could not resolve all required account state locally",
                "blood-svm",
            );
        }

        let slot = json_u64_any(&sim, &["slot"]).unwrap_or_else(|| self.head_slot_local());
        let err_val = sim.get("err").cloned().unwrap_or(Value::Null);
        let logs = sim
            .get("logs")
            .cloned()
            .filter(Value::is_array)
            .unwrap_or_else(|| Value::Array(Vec::new()));
        let units_consumed = json_u64_any(&sim, &["unitsConsumed", "units_consumed"]).unwrap_or(0);
        let loaded_size =
            json_u64_any(&sim, &["loadedAccountsDataSize", "loaded_accounts_data_size"])
                .unwrap_or(0);
        let return_data = sim
            .get("returnData")
            .or_else(|| sim.get("return_data"))
            .cloned()
            .unwrap_or(Value::Null);

        let mut val_obj = Map::new();
        val_obj.insert("err".to_string(), err_val);
        val_obj.insert("logs".to_string(), logs);
        val_obj.insert("accounts".to_string(), Value::Null);
        val_obj.insert("unitsConsumed".to_string(), json!(units_consumed));
        val_obj.insert("returnData".to_string(), return_data);
        val_obj.insert("loadedAccountsDataSize".to_string(), json!(loaded_size));
        if want_inner {
            let inner = sim
                .get("innerInstructions")
                .or_else(|| sim.get("inner_instructions"))
                .cloned()
                .filter(Value::is_array)
                .unwrap_or_else(|| Value::Array(Vec::new()));
            val_obj.insert("innerInstructions".to_string(), inner);
        }

        ok_outcome(
            id,
            json!({
                "context": {
                    "apiVersion": RPC_API_VERSION,
                    "slot": slot,
                },
                "value": Value::Object(val_obj),
            }),
            if hydrated_from_state {
                "blood-state"
            } else {
                "blood-svm"
            },
        )
    }

    async fn rpc_send_bundle(&self, id: Value, params: &Value) -> DispatchOutcome {
        let Some(raw_txs) = param_arr_get(params, 0).and_then(Value::as_array) else {
            return err_outcome(
                id,
                ERR_INVALID_PARAMS,
                "params[0] must be an array of 1 to 5 signed transactions",
                "blood-jito",
            );
        };
        if raw_txs.is_empty() || raw_txs.len() > MAX_BUNDLE_TXS {
            return err_outcome(
                id,
                ERR_INVALID_PARAMS,
                "params[0] must be an array of 1 to 5 signed transactions",
                "blood-jito",
            );
        }

        let cfg = match param_arr_get(params, 1) {
            None | Some(Value::Null) => None,
            Some(Value::Object(m)) => Some(m),
            Some(_) => {
                return err_outcome(
                    id,
                    ERR_INVALID_PARAMS,
                    "Optional config parameter must be an object",
                    "blood-jito",
                );
            }
        };

        let encoding = match cfg
            .and_then(|c| c.get("encoding"))
            .filter(|v| !v.is_null())
        {
            None => "base58",
            Some(v) => match v.as_str() {
                Some("base58") => "base58",
                Some("base64") => "base64",
                _ => {
                    return err_outcome(
                        id,
                        ERR_INVALID_PARAMS,
                        "Unsupported encoding: use \"base58\" or \"base64\"",
                        "blood-jito",
                    );
                }
            },
        };

        let mut encoded_txs = Vec::with_capacity(raw_txs.len());
        let mut signatures = Vec::with_capacity(raw_txs.len());
        for (i, item) in raw_txs.iter().enumerate() {
            let Some(raw) = item.as_str().map(str::trim).filter(|s| !s.is_empty()) else {
                return err_outcome(
                    id,
                    ERR_INVALID_PARAMS,
                    &format!("Bundle transaction[{i}] must be a non-empty encoded string"),
                    "blood-jito",
                );
            };
            let wire = match decode_tx_wire(raw, Some(encoding)) {
                Ok(b) => b,
                Err(msg) => {
                    return err_outcome(
                        id,
                        ERR_INVALID_PARAMS,
                        &format!("Bundle transaction[{i}]: {msg}"),
                        "blood-jito",
                    );
                }
            };
            let sig = match extract_first_tx_signature(&wire) {
                Ok(s) => encode_signature(&s),
                Err(msg) => {
                    return err_outcome(
                        id,
                        ERR_INVALID_PARAMS,
                        &format!("Bundle transaction[{i}]: {msg}"),
                        "blood-jito",
                    );
                }
            };
            encoded_txs.push(raw.to_string());
            signatures.push(sig);
        }

        let preferred_region = cfg
            .and_then(|c| c.get("jitoRegion").or_else(|| c.get("region")))
            .and_then(Value::as_str)
            .and_then(normalize_jito_region_hint)
            .or_else(|| self.templates.load().last_leader_region.clone());

        match self
            .jito
            .send_bundle_parallel_dual(&encoded_txs, Some(encoding), preferred_region.as_deref())
            .await
        {
            Ok(res) => {
                if is_valid_jito_bundle_id(&res.result) {
                    let mut tracker = self
                        .tracked_bundles
                        .lock()
                        .unwrap_or_else(|e| e.into_inner());
                    tracker.track(&res.result, signatures);
                }
                ok_outcome(id, json!(res.result), "blood-jito")
            }
            Err(err) => {
                let (code, message) = map_jito_error(&err);
                err_outcome(id, code, &sanitize_error_message(&message), "blood-jito")
            }
        }
    }

    async fn rpc_send_jito_transaction(&self, id: Value, params: &Value) -> DispatchOutcome {
        let Some(encoded_raw) = param_arr_get(params, 0).and_then(Value::as_str) else {
            return err_outcome(
                id,
                ERR_INVALID_PARAMS,
                "Transaction must be a non-empty encoded string",
                "blood-jito",
            );
        };
        let encoded = encoded_raw.trim();
        if encoded.is_empty() {
            return err_outcome(
                id,
                ERR_INVALID_PARAMS,
                "Transaction must be a non-empty encoded string",
                "blood-jito",
            );
        }

        let cfg = match param_arr_get(params, 1) {
            None | Some(Value::Null) => None,
            Some(Value::Object(m)) => Some(m),
            Some(_) => {
                return err_outcome(
                    id,
                    ERR_INVALID_PARAMS,
                    "Optional config parameter must be an object",
                    "blood-jito",
                );
            }
        };

        let encoding = match cfg
            .and_then(|c| c.get("encoding"))
            .filter(|v| !v.is_null())
        {
            None => "base64",
            Some(v) => match v.as_str() {
                Some("base64") => "base64",
                Some("base58") => "base58",
                _ => {
                    return err_outcome(
                        id,
                        ERR_INVALID_PARAMS,
                        "Unsupported encoding: use \"base64\" or \"base58\"",
                        "blood-jito",
                    );
                }
            },
        };
        let bundle_only = cfg
            .and_then(|c| c.get("bundleOnly"))
            .and_then(Value::as_bool)
            == Some(true);

        let wire = match decode_tx_wire(encoded, Some(encoding)) {
            Ok(b) => b,
            Err(msg) => return err_outcome(id, ERR_INVALID_PARAMS, msg, "blood-jito"),
        };
        let sig_b58 = match extract_first_tx_signature(&wire) {
            Ok(s) => encode_signature(&s),
            Err(msg) => return err_outcome(id, ERR_INVALID_PARAMS, msg, "blood-jito"),
        };

        let preferred_region = cfg
            .and_then(|c| c.get("jitoRegion").or_else(|| c.get("region")))
            .and_then(Value::as_str)
            .and_then(normalize_jito_region_hint)
            .or_else(|| self.templates.load().last_leader_region.clone());

        match self
            .jito
            .send_transaction_parallel_dual(
                encoded,
                Some(encoding),
                bundle_only,
                preferred_region.as_deref(),
            )
            .await
        {
            Ok(res) => {
                if let Some(bid) = res.bundle_id.as_deref() {
                    if is_valid_jito_bundle_id(bid) {
                        let mut tracker = self
                            .tracked_bundles
                            .lock()
                            .unwrap_or_else(|e| e.into_inner());
                        tracker.track(bid, vec![sig_b58.clone()]);
                    }
                }
                let returned_sig = if decode_signature(&res.result).is_some() {
                    res.result
                } else {
                    sig_b58
                };
                ok_outcome(id, json!(returned_sig), "blood-jito")
            }
            Err(err) => {
                let (code, message) = map_jito_error(&err);
                err_outcome(id, code, &sanitize_error_message(&message), "blood-jito")
            }
        }
    }

    async fn rpc_simulate_bundle(&self, id: Value, params: &Value) -> DispatchOutcome {
        let (raw_txs, cfg_map): (&Vec<Value>, Map<String, Value>) = match params {
            Value::Array(arr) => {
                let second_cfg = match arr.get(1) {
                    None | Some(Value::Null) => None,
                    Some(Value::Object(m)) => Some(m),
                    Some(_) => {
                        return err_outcome(
                            id,
                            ERR_INVALID_PARAMS,
                            "Optional config parameter must be an object",
                            "blood-svm",
                        );
                    }
                };
                match arr.first() {
                    Some(Value::Object(first)) => {
                        let Some(txs) = first
                            .get("encodedTransactions")
                            .and_then(Value::as_array)
                        else {
                            return err_outcome(
                                id,
                                ERR_INVALID_PARAMS,
                                "Expected [{ encodedTransactions: string[] }, config?] or [string[], config?]",
                                "blood-svm",
                            );
                        };
                        let mut merged = first.clone();
                        if let Some(sec) = second_cfg {
                            for (k, v) in sec {
                                merged.insert(k.clone(), v.clone());
                            }
                        }
                        (txs, merged)
                    }
                    Some(Value::Array(txs)) => (txs, second_cfg.cloned().unwrap_or_default()),
                    _ => {
                        return err_outcome(
                            id,
                            ERR_INVALID_PARAMS,
                            "Expected [{ encodedTransactions: string[] }, config?] or [string[], config?]",
                            "blood-svm",
                        );
                    }
                }
            }
            Value::Object(obj) => {
                let Some(txs) = obj
                    .get("encodedTransactions")
                    .and_then(Value::as_array)
                else {
                    return err_outcome(
                        id,
                        ERR_INVALID_PARAMS,
                        "Expected [{ encodedTransactions: string[] }, config?] or [string[], config?]",
                        "blood-svm",
                    );
                };
                (txs, obj.clone())
            }
            _ => {
                return err_outcome(
                    id,
                    ERR_INVALID_PARAMS,
                    "Expected [{ encodedTransactions: string[] }, config?] or [string[], config?]",
                    "blood-svm",
                );
            }
        };

        if raw_txs.is_empty() || raw_txs.len() > MAX_BUNDLE_TXS {
            return err_outcome(
                id,
                ERR_INVALID_PARAMS,
                "Bundle must contain between 1 and 5 transactions",
                "blood-svm",
            );
        }

        let explicit_encoding = match cfg_map.get("encoding").filter(|v| !v.is_null()) {
            None => None,
            Some(v) => match v.as_str() {
                Some("base64") => Some("base64"),
                Some("base58") => Some("base58"),
                _ => {
                    return err_outcome(
                        id,
                        ERR_INVALID_PARAMS,
                        "Unsupported encoding: use \"base64\" or \"base58\"",
                        "blood-svm",
                    );
                }
            },
        };
        let want_inner = cfg_map
            .get("innerInstructions")
            .and_then(Value::as_bool)
            == Some(true);

        let mut wire_txs = Vec::with_capacity(raw_txs.len());
        let mut tx_sigs: Vec<Option<String>> = Vec::with_capacity(raw_txs.len());
        for (i, item) in raw_txs.iter().enumerate() {
            let Some(raw) = item.as_str().map(str::trim).filter(|s| !s.is_empty()) else {
                return err_outcome(
                    id,
                    ERR_INVALID_PARAMS,
                    &format!("Bundle transaction[{i}] must be a non-empty encoded string"),
                    "blood-svm",
                );
            };
            let wire = match decode_tx_wire(raw, explicit_encoding) {
                Ok(b) => b,
                Err(msg) => {
                    return err_outcome(
                        id,
                        ERR_INVALID_PARAMS,
                        &format!("Bundle transaction[{i}]: {msg}"),
                        "blood-svm",
                    );
                }
            };
            tx_sigs.push(extract_first_tx_signature(&wire).ok().map(|s| encode_signature(&s)));
            wire_txs.push(wire);
        }

        let sim_path = if want_inner {
            "/market/rpc/simulate-bundle?inner=1"
        } else {
            "/market/rpc/simulate-bundle"
        };
        let payload = encode_simulate_bundle_payload(&wire_txs);

        let mut hydrated_from_state = false;
        if let Some(mut sim) = self
            .post_node_json(sim_path, "application/octet-stream", payload.clone(), true)
            .await
        {
            if sim.get("sure").and_then(Value::as_bool) == Some(false) {
                let needed = collect_missing_and_stale_keys(&sim);
                if !needed.is_empty() && needed.len() <= MAX_ACCOUNTS_BATCH {
                    let hint_slot = json_u64_any(&sim, &["slot"]).unwrap_or(0);
                    if self.hydrate_svm_from_nvme(&needed, hint_slot).await {
                        if let Some(retried) = self
                            .post_node_json(sim_path, "application/octet-stream", payload, true)
                            .await
                        {
                            sim = retried;
                            hydrated_from_state = true;
                        }
                    }
                }
            }

            if sim.get("sure").and_then(Value::as_bool) == Some(true) {
                if let Some(formatted) = format_svm_simulate_bundle(&sim, &tx_sigs, want_inner) {
                    return ok_outcome(
                        id,
                        formatted,
                        if hydrated_from_state {
                            "blood-state"
                        } else {
                            "blood-svm"
                        },
                    );
                }
            } else {
                return err_outcome(
                    id,
                    ERR_SERVER_ERROR,
                    "Bundle simulation could not resolve all required account state locally",
                    "blood-svm",
                );
            }
        }

        // Fallback: run sequential local `/market/rpc/simulate` for each tx when `/simulate-bundle` is unavailable.
        let single_path = if want_inner {
            "/market/rpc/simulate?inner=1"
        } else {
            "/market/rpc/simulate"
        };
        let mut results = Vec::with_capacity(wire_txs.len());
        let mut total_cu: u64 = 0;
        let mut max_slot: u64 = 0;
        let mut failed_index: Option<usize> = None;

        for (idx, wire) in wire_txs.into_iter().enumerate() {
            let Some(sim) = self
                .post_node_json(single_path, "application/octet-stream", wire, true)
                .await
            else {
                return err_outcome(
                    id,
                    ERR_SERVER_ERROR,
                    "Blood SVM bundle simulator unavailable",
                    "blood-svm",
                );
            };
            if sim.get("sure").and_then(Value::as_bool) != Some(true) {
                return err_outcome(
                    id,
                    ERR_SERVER_ERROR,
                    "Bundle simulation could not resolve all required account state locally",
                    "blood-svm",
                );
            }
            max_slot = max_slot.max(json_u64_any(&sim, &["slot"]).unwrap_or(0));
            let err_val = sim.get("err").cloned().unwrap_or(Value::Null);
            let cu = json_u64_any(&sim, &["unitsConsumed", "units_consumed"]).unwrap_or(0);
            total_cu = total_cu.saturating_add(cu);
            let logs = sim
                .get("logs")
                .cloned()
                .filter(Value::is_array)
                .unwrap_or_else(|| Value::Array(Vec::new()));
            let return_data = sim
                .get("returnData")
                .or_else(|| sim.get("return_data"))
                .cloned()
                .unwrap_or(Value::Null);
            let inner = if want_inner {
                sim.get("innerInstructions")
                    .or_else(|| sim.get("inner_instructions"))
                    .cloned()
                    .filter(Value::is_array)
                    .unwrap_or_else(|| Value::Array(Vec::new()))
            } else {
                Value::Null
            };

            let failed_here = !err_val.is_null();
            results.push(json!({
                "err": err_val,
                "logs": logs,
                "unitsConsumed": cu,
                "returnData": return_data,
                "innerInstructions": inner,
            }));
            if failed_here && failed_index.is_none() {
                failed_index = Some(idx);
                break;
            }
        }

        let summary = match failed_index {
            None => json!("succeeded"),
            Some(fi) => {
                let tx_err = results
                    .get(fi)
                    .and_then(|r| r.get("err"))
                    .cloned()
                    .unwrap_or_else(|| json!("failed"));
                let tx_sig = tx_sigs.get(fi).and_then(|s| s.clone());
                json!({
                    "failed": {
                        "error": {
                            "TransactionFailure": [fi, tx_err],
                        },
                        "txSignature": tx_sig,
                    }
                })
            }
        };

        ok_outcome(
            id,
            json!({
                "context": {
                    "apiVersion": "blood-svm",
                    "slot": max_slot,
                },
                "value": {
                    "summary": summary,
                    "transactionResults": results,
                    "totalUnitsConsumed": total_cu,
                }
            }),
            "blood-svm",
        )
    }

    async fn rpc_get_bundle_statuses(&self, id: Value, params: &Value) -> DispatchOutcome {
        let bundle_ids = match parse_bundle_id_list(params) {
            Ok(ids) => ids,
            Err(msg) => return err_outcome(id, ERR_INVALID_PARAMS, msg, "blood-jito"),
        };

        let res = match self.jito.get_bundle_statuses(&bundle_ids).await {
            Ok(r) => r,
            Err(err) => {
                let (code, message) = map_jito_error(&err);
                return err_outcome(id, code, &sanitize_error_message(&message), "blood-jito");
            }
        };

        let mut context_slot = res.result.context.slot;
        let mut merged_values: Vec<Value> = Vec::new();
        let mut found_ids: HashSet<String> = HashSet::new();

        for item in res.result.value.into_iter().flatten() {
            found_ids.insert(item.bundle_id.to_ascii_lowercase());
            if let Ok(v) = serde_json::to_value(item) {
                merged_values.push(v);
            }
        }

        // Cross-verify any missing tracked bundles against local RocksDB NVMe (0 external RPC).
        let missing_tracked: Vec<(String, Vec<String>)> = {
            let tracker = self
                .tracked_bundles
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            let mut out = Vec::new();
            let mut seen = HashSet::new();
            for bid in &bundle_ids {
                let norm = bid.to_ascii_lowercase();
                if found_ids.contains(&norm) || !seen.insert(norm) {
                    continue;
                }
                if let Some(sigs) = tracker.get(bid) {
                    out.push((bid.clone(), sigs));
                }
            }
            out
        };

        let mut synthesized = false;
        if !missing_tracked.is_empty() {
            let mut unique_sigs = Vec::new();
            let mut seen_sig = HashSet::new();
            for (_, sigs) in &missing_tracked {
                for s in sigs {
                    if let Some(bytes) = decode_signature(s) {
                        if seen_sig.insert(bytes) {
                            unique_sigs.push(bytes);
                        }
                    }
                }
            }
            if !unique_sigs.is_empty() {
                let db = Arc::clone(&self.db);
                let query_sigs = unique_sigs.clone();
                if let Ok(Ok(statuses)) = tokio::task::spawn_blocking(move || {
                    let mut out = Vec::with_capacity(query_sigs.len());
                    for s in &query_sigs {
                        let st = db
                            .get_tx(s)?
                            .map(|tx| (tx.slot, tx.err, tx.exec_verified));
                        out.push(st);
                    }
                    Ok::<_, anyhow::Error>(out)
                })
                .await
                {
                    let mut by_sig: HashMap<[u8; 64], (u64, Option<String>, bool)> = HashMap::new();
                    for (sig_b, maybe_st) in unique_sigs.into_iter().zip(statuses.into_iter()) {
                        if let Some(st) = maybe_st {
                            context_slot = context_slot.max(st.0);
                            by_sig.insert(sig_b, st);
                        }
                    }
                    for (bid, sigs) in missing_tracked {
                        let mut all_landed_and_verified = true;
                        let mut max_bundle_slot = 0u64;
                        let mut first_err: Option<Value> = None;
                        for s in &sigs {
                            let Some(sig_b) = decode_signature(s) else {
                                all_landed_and_verified = false;
                                break;
                            };
                            let Some((slot, err_opt, exec_verified)) = by_sig.get(&sig_b) else {
                                all_landed_and_verified = false;
                                break;
                            };
                            if !*exec_verified {
                                all_landed_and_verified = false;
                                break;
                            }
                            max_bundle_slot = max_bundle_slot.max(*slot);
                            if first_err.is_none() && err_opt.is_some() {
                                first_err = Some(err_option_to_json(err_opt.clone()));
                            }
                        }
                        if all_landed_and_verified {
                            context_slot = context_slot.max(max_bundle_slot);
                            let err_field = match first_err {
                                None => json!({ "Ok": Value::Null }),
                                Some(e) => json!({ "Err": e }),
                            };
                            merged_values.push(json!({
                                "bundle_id": bid,
                                "transactions": sigs,
                                "slot": max_bundle_slot,
                                "confirmation_status": "confirmed",
                                "err": err_field,
                            }));
                            synthesized = true;
                        }
                    }
                }
            }
        }

        let source = if synthesized && found_ids.is_empty() {
            "blood-state"
        } else if synthesized {
            "mixed"
        } else {
            "blood-jito"
        };

        ok_outcome(
            id,
            json!({
                "context": { "slot": context_slot },
                "value": merged_values,
            }),
            source,
        )
    }

    async fn rpc_get_inflight_bundle_statuses(&self, id: Value, params: &Value) -> DispatchOutcome {
        let bundle_ids = match parse_bundle_id_list(params) {
            Ok(ids) => ids,
            Err(msg) => return err_outcome(id, ERR_INVALID_PARAMS, msg, "blood-jito"),
        };

        match self.jito.get_inflight_bundle_statuses(&bundle_ids).await {
            Ok(res) => match serde_json::to_value(res.result) {
                Ok(val) => ok_outcome(id, val, "blood-jito"),
                Err(err) => err_outcome(
                    id,
                    ERR_INTERNAL_ERROR,
                    &format!("failed to encode Jito inflight status: {err}"),
                    "blood-jito",
                ),
            },
            Err(err) => {
                let (code, message) = map_jito_error(&err);
                err_outcome(id, code, &sanitize_error_message(&message), "blood-jito")
            }
        }
    }

    // -----------------------------------------------------------------------
    // DAS & Blood-Native Methods
    // -----------------------------------------------------------------------

    async fn rpc_get_asset(&self, id: Value, params: &Value) -> DispatchOutcome {
        let Some(mint_str) = extract_address_param(params, &["id", "mint", "address"]) else {
            return err_outcome(
                id,
                ERR_INVALID_PARAMS,
                "Expected { id: <mint> } or [<mint>]",
                "blood-svm",
            );
        };
        let Some(mint_key) = decode_pubkey(&mint_str) else {
            return err_outcome(
                id,
                ERR_INVALID_PARAMS,
                "Expected { id: <mint> } or [<mint>]",
                "blood-svm",
            );
        };

        let db = Arc::clone(&self.db);
        let db_fut = tokio::task::spawn_blocking(move || {
            let head = db.indexed_slot().max(db.snapshot_slot());
            let acct = db.get_account(&mint_key)?;
            Ok::<_, anyhow::Error>((head, acct))
        });

        let das_path = format!("/market/das/asset/{mint_str}");
        let rpc_path = format!("/market/rpc/asset/{mint_str}");
        let svm_fut = async {
            if let Some(v) = self.fetch_node_json(&das_path, false).await {
                if v.get("found").and_then(Value::as_bool) != Some(false) {
                    return Some(v);
                }
            }
            self.fetch_node_json(&rpc_path, false).await
        };

        let (db_res, svm_opt) = tokio::join!(db_fut, svm_fut);
        let db_mint = db_res
            .ok()
            .and_then(|r| r.ok())
            .and_then(|(_, maybe_acct)| {
                maybe_acct.and_then(|a| {
                    if a.lamports > 0 {
                        parse_spl_mint_account(&a.owner, &a.data)
                    } else {
                        None
                    }
                })
            });

        let svm_found = svm_opt
            .as_ref()
            .filter(|v| v.get("found").and_then(Value::as_bool) != Some(false));

        if svm_found.is_none() && db_mint.is_none() {
            return err_outcome(id, ERR_SERVER_ERROR, "Asset not found", "blood-state");
        }

        let source = if svm_found.is_some() {
            "blood-svm"
        } else {
            "blood-state"
        };
        let asset_json = format_das_asset_json(&mint_str, svm_found, db_mint.as_ref());
        ok_outcome(id, asset_json, source)
    }

    async fn rpc_get_assets_by_owner(&self, id: Value, params: &Value) -> DispatchOutcome {
        let Some(owner_str) =
            extract_address_param(params, &["ownerAddress", "owner", "address"])
        else {
            return err_outcome(
                id,
                ERR_INVALID_PARAMS,
                "Expected { ownerAddress: <wallet>, page?, limit? } or [<wallet>]",
                "blood-svm",
            );
        };
        let Some(owner_key) = decode_pubkey(&owner_str) else {
            return err_outcome(
                id,
                ERR_INVALID_PARAMS,
                "Invalid ownerAddress",
                "blood-svm",
            );
        };

        let opt_obj = match params {
            Value::Object(m) => Some(m),
            Value::Array(arr) => arr
                .first()
                .and_then(Value::as_object)
                .or_else(|| arr.get(1).and_then(Value::as_object)),
            _ => None,
        };
        let page = opt_obj
            .and_then(|o| o.get("page"))
            .and_then(Value::as_u64)
            .unwrap_or(1)
            .clamp(1, 1_000) as usize;
        let limit = opt_obj
            .and_then(|o| o.get("limit"))
            .and_then(Value::as_u64)
            .unwrap_or(100)
            .clamp(1, 1_000) as usize;

        let db = Arc::clone(&self.db);
        let db_fut = tokio::task::spawn_blocking(move || {
            let entries = db.get_owner_tokens(&owner_key, None, None, MAX_TOKENS_LIMIT)?;
            let mut unique_mints = Vec::new();
            let mut seen = HashSet::new();
            for e in &entries {
                if seen.insert(e.mint) {
                    unique_mints.push(e.mint);
                }
            }
            let mint_decimals = if !unique_mints.is_empty() {
                db.get_mint_decimals_batch(&unique_mints)?
            } else {
                HashMap::new()
            };
            Ok::<_, anyhow::Error>((entries, mint_decimals))
        });

        let das_path = format!("/market/das/owner/{owner_str}");
        let rpc_path = format!("/market/rpc/tokens/{owner_str}");
        let svm_fut = async {
            if let Some(v) = self.fetch_node_json(&das_path, false).await {
                return Some(v);
            }
            self.fetch_node_json(&rpc_path, false).await
        };

        let (db_res, svm_opt) = tokio::join!(db_fut, svm_fut);
        let (db_entries, mint_decimals) = db_res
            .ok()
            .and_then(|r| r.ok())
            .unwrap_or_else(|| (Vec::new(), HashMap::new()));

        let has_svm = svm_opt.is_some();
        let result = format_das_assets_by_owner_json(
            &owner_str,
            svm_opt.as_ref(),
            &db_entries,
            &mint_decimals,
            page,
            limit,
        );
        let source = if has_svm && !db_entries.is_empty() {
            "mixed"
        } else if has_svm {
            "blood-svm"
        } else {
            "blood-state"
        };
        ok_outcome(id, result, source)
    }

    async fn rpc_blood_get_live(&self, id: Value) -> DispatchOutcome {
        let tpl_snap = self.templates.load();
        if let Some(ref entry) = tpl_snap.live {
            if entry.is_fresh(SWR_CRITICAL_STALE_WINDOW) {
                return DispatchOutcome {
                    payload: RpcResponsePayload::Raw(splice_rpc_result_from_value_id(
                        &id,
                        &entry.result_json,
                    )),
                    source: entry.source,
                };
            }
        }
        drop(tpl_snap);

        let (live_opt, bh_opt, ov_opt, fees_opt) = tokio::join!(
            self.cached_live(),
            self.cached_blockhash(),
            self.fetch_node_json("/market/explorer/overview", false),
            self.fetch_normalized_fees(None),
        );
        let fallback_slot = self.head_slot_local();
        let live_slot = live_opt.as_deref().and_then(parse_live_slot).unwrap_or(0);
        let live_bh = live_opt
            .as_deref()
            .and_then(parse_live_block_height)
            .unwrap_or(0);
        let parsed_bh = bh_opt
            .as_deref()
            .and_then(|raw| build_latest_blockhash_result(raw, None, fallback_slot));

        let mut next = (**self.templates.load()).clone();
        if live_slot > 0 {
            next.last_live_slot = next.last_live_slot.max(live_slot);
        }
        if live_bh > 0 {
            next.last_block_height = next.last_block_height.max(live_bh);
        }
        if let Some((_, s, bh_str, lvh)) = parsed_bh {
            next.last_live_slot = next.last_live_slot.max(s);
            next.last_blockhash = Some(bh_str);
            next.last_valid_block_height = lvh;
        }
        if let Some(ref f) = fees_opt {
            next.last_fee_tiers = Some([
                f.tiers.min,
                f.tiers.economy,
                f.tiers.standard,
                f.tiers.fast,
                f.tiers.turbo,
                f.tiers.ultra,
                f.tiers.max,
            ]);
            next.last_fee_samples = f.samples;
        }

        let payload = build_blood_live_value(
            &self.db,
            &self.schedule,
            &next,
            live_opt.as_deref(),
            ov_opt.as_ref(),
        );
        let source = if live_opt.is_some() {
            "blood-node"
        } else if ov_opt.is_some() {
            "blood-svm"
        } else {
            "blood-state"
        };
        if let Some(baked) = HotTemplate::dynamic_value(&payload, source) {
            self.templates.rcu(|old| {
                let mut updated = (**old).clone();
                updated.live = Some(baked.clone());
                updated.last_live_slot = updated.last_live_slot.max(next.last_live_slot);
                updated.last_block_height = updated.last_block_height.max(next.last_block_height);
                if next.last_blockhash.is_some() {
                    updated.last_blockhash = next.last_blockhash.clone();
                    updated.last_valid_block_height = next.last_valid_block_height;
                }
                if next.last_fee_tiers.is_some() {
                    updated.last_fee_tiers = next.last_fee_tiers;
                    updated.last_fee_samples = next.last_fee_samples;
                }
                updated
            });
        }
        ok_outcome(id, payload, source)
    }

    async fn rpc_blood_get_explorer_overview(&self, id: Value) -> DispatchOutcome {
        let (overview_opt, live_opt) = tokio::join!(
            self.get_cached_json(
                &self.overview_cache,
                "/market/explorer/overview",
                Duration::from_secs(2),
                false,
            ),
            self.cached_live()
        );
        if let Some(overview) = overview_opt {
            if let Some(baked) = HotTemplate::dynamic_value(&overview, "blood-svm") {
                self.templates.rcu(|old| {
                    let mut next = (**old).clone();
                    next.overview = Some(baked.clone());
                    next
                });
            }
            return ok_outcome(id, (*overview).clone(), "blood-svm");
        }
        if let Some(live) = live_opt {
            return ok_outcome(id, (*live).clone(), "blood-node");
        }
        err_outcome(
            id,
            ERR_SERVER_ERROR,
            "Blood Explorer overview unavailable",
            "blood-svm",
        )
    }

    async fn rpc_blood_get_funding_ancestry(&self, id: Value, params: &Value) -> DispatchOutcome {
        let Some(wallet) = extract_address_param(params, &["address", "wallet"]) else {
            return err_outcome(
                id,
                ERR_INVALID_PARAMS,
                "Expected [<wallet>] or { address: <wallet> }",
                "blood-svm",
            );
        };
        let Some(raw) = self
            .fetch_node_json(&format!("/market/explorer/address/{wallet}"), false)
            .await
        else {
            return err_outcome(
                id,
                ERR_SERVER_ERROR,
                "Blood SVM funding ancestry unavailable",
                "blood-svm",
            );
        };

        let funding_chain = raw
            .get("fundingChain")
            .or_else(|| raw.get("funding_chain"))
            .or_else(|| raw.get("funders"))
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        let funded_children = raw
            .get("fundedChildren")
            .or_else(|| raw.get("funded_children"))
            .or_else(|| raw.get("funded"))
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        let root_funder = funding_chain.last().cloned().unwrap_or(Value::Null);
        let label = raw.get("label").cloned().unwrap_or(Value::Null);
        let label_kind = raw
            .get("labelKind")
            .or_else(|| raw.get("label_kind"))
            .cloned()
            .unwrap_or(Value::Null);

        let hops = funding_chain.len();
        ok_outcome(
            id,
            json!({
                "address": wallet,
                "label": label,
                "labelKind": label_kind,
                "hops": hops,
                "fundingChain": funding_chain,
                "fundedChildren": funded_children,
                "rootFunder": root_funder,
                "source": "blood-svm",
            }),
            "blood-svm",
        )
    }

    async fn rpc_blood_get_terminal_spoofs(&self, id: Value, params: &Value) -> DispatchOutcome {
        let Some(addr) = extract_address_param(params, &["address", "wallet", "mint"]) else {
            return err_outcome(
                id,
                ERR_INVALID_PARAMS,
                "Expected [<wallet>] or { address: <wallet> }",
                "blood-svm",
            );
        };
        let raw = match self
            .fetch_node_json(&format!("/market/explorer/address/{addr}"), false)
            .await
        {
            Some(v) => v,
            None => match self
                .fetch_node_json(&format!("/market/explorer/coin/{addr}"), false)
                .await
            {
                Some(v) => v,
                None => {
                    return err_outcome(
                        id,
                        ERR_SERVER_ERROR,
                        "Blood SVM terminal telemetry unavailable",
                        "blood-svm",
                    );
                }
            },
        };

        let terminals = raw
            .get("terminals")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        let spoofs = raw
            .get("spoofs")
            .or_else(|| raw.get("maskEvents"))
            .or_else(|| raw.get("mask_events"))
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        let total_masked: u64 = spoofs
            .iter()
            .map(|s| json_u64_any(s, &["count"]).unwrap_or(1))
            .sum();
        let primary_terminal = terminals.first().cloned().unwrap_or(Value::Null);
        let caught_spoofing = !spoofs.is_empty();

        ok_outcome(
            id,
            json!({
                "address": addr,
                "primaryTerminal": primary_terminal,
                "terminals": terminals,
                "spoofs": spoofs,
                "totalMaskedTrades": total_masked,
                "caughtSpoofing": caught_spoofing,
                "source": "blood-svm",
            }),
            "blood-svm",
        )
    }

    // -----------------------------------------------------------------------
    // BLOOD-PROOF & Sovereign Light Protocol ZK-Compression RPCs (Methods 49-53)
    // -----------------------------------------------------------------------

    async fn rpc_blood_get_proof(&self, id: Value, params: &Value) -> DispatchOutcome {
        let first = params
            .as_object()
            .map(|_| params)
            .or_else(|| param_arr_get(params, 0));

        let mut proof_type: Option<String> = None;
        let mut slot_opt: Option<u64> = None;
        let mut sig_opt: Option<String> = None;
        let mut pubkey_opt: Option<String> = None;
        let mut hash_opt: Option<String> = None;
        let mut address_opt: Option<String> = None;
        let mut fec_index: usize = 0;
        let mut epoch_opt: Option<u64> = None;
        let mut limit_opt: Option<usize> = None;

        if let Some(arg) = first {
            if let Some(s) = arg.as_u64() {
                proof_type = Some("block".to_string());
                slot_opt = Some(s);
            } else if let Some(s) = arg.as_str() {
                if decode_signature(s).is_some() {
                    proof_type = Some("tx".to_string());
                    sig_opt = Some(s.to_string());
                } else if decode_pubkey(s).is_some() {
                    proof_type = Some("account".to_string());
                    pubkey_opt = Some(s.to_string());
                } else {
                    return err_outcome(
                        id,
                        ERR_INVALID_PARAMS,
                        "Expected slot u64, base58 signature/pubkey, or proof query object",
                        "blood-state",
                    );
                }
            } else if let Some(obj) = arg.as_object() {
                proof_type = obj
                    .get("type")
                    .or_else(|| obj.get("kind"))
                    .and_then(Value::as_str)
                    .map(|s| s.trim().to_ascii_lowercase());
                slot_opt = obj.get("slot").and_then(Value::as_u64);
                sig_opt = obj
                    .get("signature")
                    .or_else(|| obj.get("sig"))
                    .and_then(Value::as_str)
                    .map(ToString::to_string);
                pubkey_opt = obj
                    .get("pubkey")
                    .or_else(|| obj.get("account"))
                    .and_then(Value::as_str)
                    .map(ToString::to_string);
                hash_opt = obj
                    .get("hash")
                    .and_then(Value::as_str)
                    .map(ToString::to_string);
                address_opt = obj
                    .get("address")
                    .and_then(Value::as_str)
                    .map(ToString::to_string);
                fec_index = obj
                    .get("fecIndex")
                    .or_else(|| obj.get("fec_index"))
                    .and_then(Value::as_u64)
                    .unwrap_or(0) as usize;
                epoch_opt = obj.get("epoch").and_then(Value::as_u64);
                limit_opt = obj
                    .get("limit")
                    .and_then(Value::as_u64)
                    .map(|v| v as usize);
            } else if !arg.is_null() {
                return err_outcome(
                    id,
                    ERR_INVALID_PARAMS,
                    "Invalid blood_getProof parameters",
                    "blood-state",
                );
            }
        }

        let resolved_type = proof_type.unwrap_or_else(|| {
            if sig_opt.is_some() {
                "tx".to_string()
            } else if pubkey_opt.is_some() {
                "account".to_string()
            } else if hash_opt.is_some() || address_opt.is_some() {
                "compressedaccount".to_string()
            } else if epoch_opt.is_some() {
                "epoch".to_string()
            } else {
                "block".to_string()
            }
        });

        let db = Arc::clone(&self.db);
        let signer = Arc::clone(&self.proof_signer);
        let zk = self.zk_watcher();
        let active_bls = self.schedule.active_bls_set();

        let res = tokio::task::spawn_blocking(move || -> Result<Value, (i64, &'static str)> {
            match resolved_type.as_str() {
                "block" | "blockhash" => {
                    let target_rec = match slot_opt {
                        Some(s) => db.get_block_proof(s).ok().flatten(),
                        None => db.get_latest_block_proof().ok().flatten(),
                    };
                    if let Some(rec) = target_rec {
                        return Ok(build_tier1_block_proof_json(
                            &db,
                            &rec,
                            if resolved_type == "blockhash" {
                                "blockhash"
                            } else {
                                "block"
                            },
                            fec_index,
                            active_bls.as_ref(),
                            None,
                        ));
                    }
                    let fallback_slot = slot_opt.unwrap_or_else(|| db.indexed_slot());
                    if let Some(blk) = db.get_block(fallback_slot).ok().flatten() {
                        return Ok(build_unanchored_block_fallback_json(&blk, &signer, None));
                    }
                    Ok(Value::Null)
                }
                "tx" | "transaction" => {
                    let Some(sig_str) = sig_opt.as_deref() else {
                        return Err((ERR_INVALID_PARAMS, "Missing transaction signature"));
                    };
                    let Some(sig) = decode_signature(sig_str) else {
                        return Err((ERR_INVALID_PARAMS, "Invalid transaction signature"));
                    };
                    let Some(tx) = db.get_tx(&sig).ok().flatten() else {
                        return Ok(Value::Null);
                    };
                    if let Some(rec) = db.get_block_proof(tx.slot).ok().flatten() {
                        return Ok(build_tier1_block_proof_json(
                            &db,
                            &rec,
                            "tx",
                            fec_index,
                            active_bls.as_ref(),
                            Some(&tx),
                        ));
                    }
                    if let Some(blk) = db.get_block(tx.slot).ok().flatten() {
                        return Ok(build_unanchored_block_fallback_json(
                            &blk,
                            &signer,
                            Some(&tx),
                        ));
                    }
                    Ok(Value::Null)
                }
                "account" | "balance" => {
                    let Some(pk_str) = pubkey_opt.as_deref().or(address_opt.as_deref()) else {
                        return Err((ERR_INVALID_PARAMS, "Missing account pubkey"));
                    };
                    let Some(pk) = decode_pubkey(pk_str) else {
                        return Err((ERR_INVALID_PARAMS, "Invalid account pubkey"));
                    };
                    let head = db.indexed_slot().max(db.snapshot_slot());
                    let acct = db.get_account(&pk).ok().flatten();
                    Ok(build_tier2_account_proof_json(
                        &db,
                        &signer,
                        &pk,
                        acct.as_ref(),
                        head,
                        active_bls.as_ref(),
                    ))
                }
                "compressed" | "compressedaccount" | "zk" => {
                    let hash = if let Some(h_str) = hash_opt.as_deref() {
                        decode_pubkey_or_hex32(h_str)
                            .ok_or((ERR_INVALID_PARAMS, "Invalid compressed account hash"))?
                    } else if let Some(a_str) = address_opt.as_deref() {
                        let addr = decode_pubkey_or_hex32(a_str)
                            .ok_or((ERR_INVALID_PARAMS, "Invalid compressed account address"))?;
                        match zk.get_compressed_account(None, Some(&addr)) {
                            Some(rec) => rec.hash,
                            None => return Ok(Value::Null),
                        }
                    } else {
                        return Err((
                            ERR_INVALID_PARAMS,
                            "Expected hash or address for compressedAccount proof",
                        ));
                    };
                    match zk.get_compressed_account_proof(&hash) {
                        Some(view) => Ok(serde_json::to_value(view).unwrap_or(Value::Null)),
                        None => Ok(Value::Null),
                    }
                }
                "epoch" | "validators" => {
                    let bls = match epoch_opt {
                        Some(ep) => {
                            if active_bls.as_ref().is_some_and(|s| s.epoch == ep) {
                                active_bls
                            } else {
                                db.get_epoch_bls_validators(ep).ok().flatten()
                            }
                        }
                        None => active_bls,
                    };
                    Ok(build_epoch_validators_json(
                        &db,
                        &signer,
                        bls.as_ref(),
                        limit_opt,
                    ))
                }
                _ => Err((
                    ERR_INVALID_PARAMS,
                    "Unsupported proof type: use block, tx, account, compressedAccount, or epoch",
                )),
            }
        })
        .await;

        match res {
            Ok(Ok(val)) => ok_outcome(id, val, "blood-state"),
            Ok(Err((code, msg))) => err_outcome(id, code, msg, "blood-state"),
            Err(e) => err_outcome(
                id,
                ERR_INTERNAL_ERROR,
                &format!("proof worker failed: {e}"),
                "blood-state",
            ),
        }
    }

    async fn rpc_blood_get_epoch_validators(&self, id: Value, params: &Value) -> DispatchOutcome {
        let mut epoch_opt: Option<u64> = None;
        let mut limit_opt: Option<usize> = None;

        let cfg = params
            .as_object()
            .or_else(|| param_arr_get(params, 0).and_then(Value::as_object));
        if let Some(obj) = cfg {
            epoch_opt = obj.get("epoch").and_then(Value::as_u64);
            limit_opt = obj
                .get("limit")
                .and_then(Value::as_u64)
                .map(|v| v as usize);
        } else if let Some(ep) = param_arr_get(params, 0).and_then(Value::as_u64) {
            epoch_opt = Some(ep);
        } else if let Some(first) = param_arr_get(params, 0) {
            if !first.is_null() {
                return err_outcome(
                    id,
                    ERR_INVALID_PARAMS,
                    "Optional param must be an epoch u64 or { epoch?, limit? } object",
                    "blood-state",
                );
            }
        }

        let db = Arc::clone(&self.db);
        let signer = Arc::clone(&self.proof_signer);
        let active_bls = self.schedule.active_bls_set();
        let current_epoch = self
            .schedule
            .epoch_schedule()
            .get_epoch(self.head_slot_local());

        match tokio::task::spawn_blocking(move || {
            let bls = match epoch_opt {
                Some(ep) => {
                    if active_bls.as_ref().is_some_and(|s| s.epoch == ep) {
                        active_bls
                    } else {
                        db.get_epoch_bls_validators(ep).ok().flatten()
                    }
                }
                None => active_bls
                    .or_else(|| db.get_epoch_bls_validators(current_epoch).ok().flatten()),
            };
            build_epoch_validators_json(&db, &signer, bls.as_ref(), limit_opt)
        })
        .await
        {
            Ok(val) => ok_outcome(id, val, "blood-state"),
            Err(e) => err_outcome(
                id,
                ERR_INTERNAL_ERROR,
                &format!("epoch validator worker failed: {e}"),
                "blood-state",
            ),
        }
    }

    async fn rpc_get_compressed_account(&self, id: Value, params: &Value) -> DispatchOutcome {
        let (hash_opt, addr_opt) = match parse_compressed_account_selector(params) {
            Ok(sel) => sel,
            Err(msg) => return err_outcome(id, ERR_INVALID_PARAMS, msg, "blood-state"),
        };
        let zk = self.zk_watcher();
        let slot = self.head_slot_local();
        let value = zk
            .get_compressed_account(hash_opt.as_ref(), addr_opt.as_ref())
            .map(|rec| format_compressed_account_json(&rec))
            .unwrap_or(Value::Null);

        ok_outcome(
            id,
            json!({
                "context": {
                    "apiVersion": RPC_API_VERSION,
                    "slot": slot,
                },
                "value": value,
            }),
            "blood-state",
        )
    }

    async fn rpc_get_compressed_account_proof(&self, id: Value, params: &Value) -> DispatchOutcome {
        let (hash_opt, addr_opt) = match parse_compressed_account_selector(params) {
            Ok(sel) => sel,
            Err(msg) => return err_outcome(id, ERR_INVALID_PARAMS, msg, "blood-state"),
        };
        let zk = self.zk_watcher();
        let slot = self.head_slot_local();
        let resolved_hash = match hash_opt {
            Some(h) => Some(h),
            None => addr_opt
                .as_ref()
                .and_then(|a| zk.get_compressed_account(None, Some(a)))
                .map(|r| r.hash),
        };
        let value = resolved_hash
            .and_then(|h| zk.get_compressed_account_proof(&h))
            .and_then(|v| serde_json::to_value(v).ok())
            .unwrap_or(Value::Null);

        ok_outcome(
            id,
            json!({
                "context": {
                    "apiVersion": RPC_API_VERSION,
                    "slot": slot,
                },
                "value": value,
            }),
            "blood-state",
        )
    }

    async fn rpc_blood_verify_groth16(&self, id: Value, params: &Value) -> DispatchOutcome {
        let Some(obj) = params
            .as_object()
            .or_else(|| param_arr_get(params, 0).and_then(Value::as_object))
        else {
            return err_outcome(
                id,
                ERR_INVALID_PARAMS,
                "Expected { proof: {a,b,c}, vk: {alpha,beta,gamma,delta,ic}, publicInputs: [...] } or { pairingInputHex }",
                "blood-state",
            );
        };

        let zk = self.zk_watcher();

        // Mode 1: Raw EIP-197 BN254 multi-pairing check (`pairingInputHex`).
        if let Some(hex_val) = obj
            .get("pairingInputHex")
            .or_else(|| obj.get("pairing_input_hex"))
            .and_then(Value::as_str)
        {
            let Some(raw) = decode_hex(hex_val) else {
                return err_outcome(
                    id,
                    ERR_INVALID_PARAMS,
                    "Invalid hex in pairingInputHex",
                    "blood-state",
                );
            };
            if raw.len() > 192 * 32 {
                return err_outcome(
                    id,
                    ERR_INVALID_PARAMS,
                    "pairingInputHex exceeds maximum 32 pairing pairs",
                    "blood-state",
                );
            }
            let res = tokio::task::spawn_blocking(move || {
                let started = Instant::now();
                let pairs_count = raw.len() / 192;
                match bn254_pairing_check_be(&raw) {
                    Ok(valid) => Groth16VerifyOutcome {
                        valid,
                        curve: "BN254",
                        protocol: "EIP-197-Pairing",
                        pairing_checks: pairs_count,
                        public_inputs_count: 0,
                        verify_us: started.elapsed().as_micros() as u64,
                        error: None,
                    },
                    Err(e) => Groth16VerifyOutcome {
                        valid: false,
                        curve: "BN254",
                        protocol: "EIP-197-Pairing",
                        pairing_checks: pairs_count,
                        public_inputs_count: 0,
                        verify_us: started.elapsed().as_micros() as u64,
                        error: Some(e.to_string()),
                    },
                }
            })
            .await;

            return match res {
                Ok(outcome) => {
                    zk.record_groth16_check(outcome.valid);
                    ok_outcome(
                        id,
                        serde_json::to_value(&outcome).unwrap_or(Value::Null),
                        "blood-state",
                    )
                }
                Err(e) => err_outcome(
                    id,
                    ERR_INTERNAL_ERROR,
                    &format!("BN254 pairing worker failed: {e}"),
                    "blood-state",
                ),
            };
        }

        // Mode 2: Full structured Groth16 verification.
        let Some(proof_obj) = obj.get("proof").and_then(Value::as_object) else {
            return err_outcome(
                id,
                ERR_INVALID_PARAMS,
                "Missing proof object { a, b, c }",
                "blood-state",
            );
        };
        let Some(vk_obj) = obj
            .get("vk")
            .or_else(|| obj.get("verifyingKey"))
            .and_then(Value::as_object)
        else {
            return err_outcome(
                id,
                ERR_INVALID_PARAMS,
                "Missing vk object { alpha, beta, gamma, delta, ic }",
                "blood-state",
            );
        };
        let Some(a) = proof_obj.get("a").and_then(decode_crypto_bytes::<64>) else {
            return err_outcome(id, ERR_INVALID_PARAMS, "Invalid 64-byte proof.a", "blood-state");
        };
        let Some(b) = proof_obj.get("b").and_then(decode_crypto_bytes::<128>) else {
            return err_outcome(id, ERR_INVALID_PARAMS, "Invalid 128-byte proof.b", "blood-state");
        };
        let Some(c) = proof_obj.get("c").and_then(decode_crypto_bytes::<64>) else {
            return err_outcome(id, ERR_INVALID_PARAMS, "Invalid 64-byte proof.c", "blood-state");
        };
        let Some(alpha) = vk_obj.get("alpha").and_then(decode_crypto_bytes::<64>) else {
            return err_outcome(id, ERR_INVALID_PARAMS, "Invalid 64-byte vk.alpha", "blood-state");
        };
        let Some(beta) = vk_obj.get("beta").and_then(decode_crypto_bytes::<128>) else {
            return err_outcome(id, ERR_INVALID_PARAMS, "Invalid 128-byte vk.beta", "blood-state");
        };
        let Some(gamma) = vk_obj.get("gamma").and_then(decode_crypto_bytes::<128>) else {
            return err_outcome(id, ERR_INVALID_PARAMS, "Invalid 128-byte vk.gamma", "blood-state");
        };
        let Some(delta) = vk_obj.get("delta").and_then(decode_crypto_bytes::<128>) else {
            return err_outcome(id, ERR_INVALID_PARAMS, "Invalid 128-byte vk.delta", "blood-state");
        };
        let Some(ic_arr) = vk_obj.get("ic").and_then(Value::as_array) else {
            return err_outcome(id, ERR_INVALID_PARAMS, "Missing vk.ic array", "blood-state");
        };
        if ic_arr.is_empty() || ic_arr.len() > 65 {
            return err_outcome(
                id,
                ERR_INVALID_PARAMS,
                "vk.ic length must be between 1 and 65",
                "blood-state",
            );
        }
        let mut ic = Vec::with_capacity(ic_arr.len());
        for item in ic_arr {
            let Some(pt) = decode_crypto_bytes::<64>(item) else {
                return err_outcome(
                    id,
                    ERR_INVALID_PARAMS,
                    "Invalid 64-byte G1 point in vk.ic",
                    "blood-state",
                );
            };
            ic.push(pt);
        }

        let inputs_arr = obj
            .get("publicInputs")
            .or_else(|| obj.get("public_inputs"))
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        if inputs_arr.len() > 64 {
            return err_outcome(
                id,
                ERR_INVALID_PARAMS,
                "publicInputs exceeds maximum 64 elements",
                "blood-state",
            );
        }
        let mut public_inputs = Vec::with_capacity(inputs_arr.len());
        for item in &inputs_arr {
            let Some(scalar) = decode_crypto_bytes::<32>(item) else {
                return err_outcome(
                    id,
                    ERR_INVALID_PARAMS,
                    "Invalid 32-byte BE scalar in publicInputs",
                    "blood-state",
                );
            };
            public_inputs.push(scalar);
        }

        let res = tokio::task::spawn_blocking(move || {
            verify_groth16_bn254_raw(
                &a,
                &b,
                &c,
                &alpha,
                &beta,
                &gamma,
                &delta,
                &ic,
                &public_inputs,
            )
        })
        .await;

        match res {
            Ok(outcome) => {
                zk.record_groth16_check(outcome.valid);
                ok_outcome(
                    id,
                    serde_json::to_value(&outcome).unwrap_or(Value::Null),
                    "blood-state",
                )
            }
            Err(e) => err_outcome(
                id,
                ERR_INTERNAL_ERROR,
                &format!("Groth16 verification worker failed: {e}"),
                "blood-state",
            ),
        }
    }
}

fn headers_want_blood_proof(headers: &HeaderMap) -> bool {
    headers
        .get("x-blood-proof")
        .and_then(|v| v.to_str().ok())
        .is_some_and(|v| {
            let t = v.trim();
            t == "1" || t.eq_ignore_ascii_case("true")
        })
}

#[inline]
fn params_raw_wants_blood_proof(params_raw: Option<&str>) -> bool {
    params_raw.is_some_and(|s| s.contains("bloodProof"))
}

fn params_want_blood_proof(params: &Value) -> bool {
    match params {
        Value::Object(map) => map.get("bloodProof").and_then(Value::as_bool) == Some(true),
        Value::Array(items) => items.iter().any(|item| {
            item.as_object()
                .and_then(|m| m.get("bloodProof"))
                .and_then(Value::as_bool)
                == Some(true)
        }),
        _ => false,
    }
}

fn attach_proof_tier_header(resp: &mut Response, tier: Option<&'static str>) {
    if let Some(t) = tier {
        resp.headers_mut().insert(
            HeaderName::from_static("x-blood-proof-tier"),
            HeaderValue::from_static(t),
        );
    }
}

fn decode_pubkey_or_hex32(s: &str) -> Option<[u8; 32]> {
    if let Some(pk) = decode_pubkey(s) {
        return Some(pk);
    }
    let hex_bytes = decode_hex(s)?;
    if hex_bytes.len() == 32 {
        let mut out = [0u8; 32];
        out.copy_from_slice(&hex_bytes);
        return Some(out);
    }
    None
}

fn parse_compressed_account_selector(
    params: &Value,
) -> Result<(Option<[u8; 32]>, Option<[u8; 32]>), &'static str> {
    let first = params
        .as_object()
        .map(|_| params)
        .or_else(|| param_arr_get(params, 0));
    let Some(arg) = first else {
        return Err("Expected { hash?, address? } or [<hash>]");
    };
    if let Some(s) = arg.as_str() {
        let h = decode_pubkey_or_hex32(s).ok_or("Invalid compressed account hash")?;
        return Ok((Some(h), None));
    }
    let Some(obj) = arg.as_object() else {
        return Err("Expected { hash?, address? } or [<hash>]");
    };
    let hash_opt = match obj.get("hash").filter(|v| !v.is_null()) {
        Some(v) => {
            let s = v.as_str().ok_or("hash must be a base58 or hex string")?;
            Some(decode_pubkey_or_hex32(s).ok_or("Invalid 32-byte compressed account hash")?)
        }
        None => None,
    };
    let addr_opt = match obj.get("address").filter(|v| !v.is_null()) {
        Some(v) => {
            let s = v.as_str().ok_or("address must be a base58 or hex string")?;
            Some(decode_pubkey_or_hex32(s).ok_or("Invalid 32-byte compressed account address")?)
        }
        None => None,
    };
    if hash_opt.is_none() && addr_opt.is_none() {
        return Err("Expected at least one of hash or address");
    }
    Ok((hash_opt, addr_opt))
}

async fn fetch_node_json_with(
    client: &Client,
    node_url: &str,
    send_key: &str,
    path: &str,
    with_send_key: bool,
) -> Option<Value> {
    if node_url.is_empty() {
        return None;
    }
    let url = format!("{node_url}{path}");
    let mut req = client.get(&url);
    if with_send_key && !send_key.is_empty() {
        req = req.header("x-send-key", send_key);
    }
    let resp = match req.send().await {
        Ok(r) => r,
        Err(err) => {
            debug!(path, error = %err, "localhost node GET failed");
            return None;
        }
    };
    if !resp.status().is_success() {
        return None;
    }
    resp.json::<Value>().await.ok()
}

async fn post_node_ok_with(
    client: &Client,
    node_url: &str,
    send_key: &str,
    path: &str,
    content_type: &str,
    body: Vec<u8>,
    with_send_key: bool,
) -> bool {
    if node_url.is_empty() {
        return false;
    }
    let url = format!("{node_url}{path}");
    let mut req = client
        .post(&url)
        .header("content-type", content_type)
        .body(body);
    if with_send_key && !send_key.is_empty() {
        req = req.header("x-send-key", send_key);
    }
    match req.send().await {
        Ok(resp) => resp.status().is_success(),
        Err(err) => {
            debug!(path, error = %err, "localhost node POST ok-check failed");
            false
        }
    }
}

const CORS_ALLOW_HEADERS: &str =
    "Content-Type, Authorization, solana-client, x-blood-bypass-cache, x-blood-after-write, x-blood-proof";
const CORS_EXPOSE_HEADERS: &str =
    "X-Blood-Source, X-Blood-Rpc-Calls, X-Blood-Latency-Ms, X-Blood-Edge-Cache, X-Blood-Edge-Colo, X-Blood-Origin-Ms, X-Blood-Edge-Ms, X-Blood-Write-Ts, X-Blood-Proof-Tier";

/// CORS preflight handler for cross-origin Solana JSON-RPC 2.0 callers.
pub async fn handle_rpc_options() -> Response {
    Response::builder()
        .status(StatusCode::NO_CONTENT)
        .header(header::ACCESS_CONTROL_ALLOW_ORIGIN, "*")
        .header(header::ACCESS_CONTROL_ALLOW_METHODS, "POST, GET, OPTIONS")
        .header(header::ACCESS_CONTROL_ALLOW_HEADERS, CORS_ALLOW_HEADERS)
        .header(header::ACCESS_CONTROL_EXPOSE_HEADERS, CORS_EXPOSE_HEADERS)
        .header(header::ACCESS_CONTROL_MAX_AGE, "86400")
        .header(HeaderName::from_static("x-blood-source"), "blood-state")
        .header(HeaderName::from_static("x-blood-rpc-calls"), "0")
        .header(HeaderName::from_static("x-blood-latency-ms"), "0")
        .body(Body::empty())
        .unwrap_or_else(|_| Response::new(Body::empty()))
}

/// Optional query parameters for idempotent HTTP/3 0-RTT read-only `GET /rpc?m=<method>`.
#[derive(Debug, Default, Deserialize)]
pub struct RpcGetQuery {
    pub m: Option<String>,
    pub p: Option<String>,
    pub params: Option<String>,
    pub id: Option<String>,
}

/// JSON-RPC GET handler (`GET /`, `GET /rpc`, `GET /state/rpc`):
/// executes read-only `?m=<method>` allowlist when query param `m` is present,
/// or serves the capability summary otherwise.
pub async fn handle_rpc_get(
    State(state): State<Arc<crate::http::AppState>>,
    headers: HeaderMap,
    Query(query): Query<RpcGetQuery>,
) -> Response {
    let params_str = query.p.as_deref().or(query.params.as_deref());
    state
        .rpc
        .handle_get_query(
            &headers,
            query.m.as_deref(),
            params_str,
            query.id.as_deref(),
        )
        .await
}

/// Native single-hop JSON-RPC 2.0 POST handler (`POST /`, `POST /rpc`, `POST /state/rpc`).
pub async fn handle_rpc_post(
    State(state): State<Arc<crate::http::AppState>>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    state.rpc.handle_post(&headers, body).await
}

// ---------------------------------------------------------------------------
// JSON-RPC 2.0 Envelope Parsing, Zero-DOM Streaming & Response Builders
// ---------------------------------------------------------------------------

struct RpcRequest {
    id: Value,
    method: String,
    params: Value,
}

enum ParsedItem {
    Valid(RpcRequest),
    Invalid(Value),
}

struct ParsedEnvelope {
    batch: bool,
    items: Vec<ParsedItem>,
}

enum RpcResponsePayload {
    Json(Value),
    /// Complete pre-formatted JSON-RPC 2.0 response bytes (`{"jsonrpc":"2.0","id":...,"result":...}`).
    Raw(Vec<u8>),
}

impl RpcResponsePayload {
    fn into_bytes(self) -> Vec<u8> {
        match self {
            Self::Raw(bytes) => bytes,
            Self::Json(val) => {
                let mut payload = Vec::with_capacity(256);
                if serde_json::to_writer(&mut payload, &val).is_err() {
                    payload.clear();
                    payload.extend_from_slice(b"{}");
                }
                payload
            }
        }
    }

    fn write_into(self, out: &mut Vec<u8>) {
        match self {
            Self::Raw(bytes) => out.extend_from_slice(&bytes),
            Self::Json(val) => {
                if serde_json::to_writer(&mut *out, &val).is_err() {
                    out.extend_from_slice(b"{}");
                }
            }
        }
    }

    fn into_string(self) -> String {
        match self {
            Self::Raw(bytes) => {
                String::from_utf8(bytes).unwrap_or_else(|_| "{}".to_string())
            }
            Self::Json(val) => val.to_string(),
        }
    }

    fn into_value(self) -> Value {
        match self {
            Self::Json(v) => v,
            Self::Raw(bytes) => serde_json::from_slice(&bytes).unwrap_or(Value::Null),
        }
    }
}

struct DispatchOutcome {
    payload: RpcResponsePayload,
    source: &'static str,
}

fn ok_outcome(id: Value, result: Value, source: &'static str) -> DispatchOutcome {
    DispatchOutcome {
        payload: RpcResponsePayload::Json(make_rpc_result(id, result)),
        source,
    }
}

fn err_outcome(id: Value, code: i64, message: &str, source: &'static str) -> DispatchOutcome {
    DispatchOutcome {
        payload: RpcResponsePayload::Json(make_rpc_error(id, code, message, None)),
        source,
    }
}

fn err_outcome_with_data(
    id: Value,
    code: i64,
    message: &str,
    data: Value,
    source: &'static str,
) -> DispatchOutcome {
    DispatchOutcome {
        payload: RpcResponsePayload::Json(make_rpc_error(id, code, message, Some(data))),
        source,
    }
}

fn stale_accounts_error_outcome(
    id: Value,
    message: &str,
    stale_accounts: Vec<String>,
    source: &'static str,
) -> DispatchOutcome {
    err_outcome_with_data(
        id,
        ERR_ACCOUNT_STALE,
        message,
        json!({ "staleAccounts": stale_accounts }),
        source,
    )
}

/// Parses an on-chain Solana `Feature` account (`Option<Slot>`: 1-byte tag + 8-byte LE slot).
fn parse_feature_activation_slot(acct: &StoredAccount) -> Option<u64> {
    if acct.lamports == 0 || acct.owner != FEATURE_PROGRAM_ID || acct.data.len() < 9 {
        return None;
    }
    if acct.data[0] != 1 {
        return None;
    }
    Some(u64::from_le_bytes(acct.data[1..9].try_into().ok()?))
}

fn trim_ascii_start(bytes: &[u8]) -> &[u8] {
    let mut i = 0;
    while i < bytes.len() && bytes[i].is_ascii_whitespace() {
        i += 1;
    }
    &bytes[i..]
}

#[inline]
fn is_valid_jsonrpc_id_raw(raw: &str) -> bool {
    let s = raw.trim();
    match s.as_bytes().first() {
        Some(b'"') | Some(b'-') | Some(b'0'..=b'9') => true,
        Some(b'n') => s == "null",
        _ => false,
    }
}

#[inline]
fn is_valid_jsonrpc_params_shape(params_raw: Option<&str>) -> bool {
    match params_raw.map(str::trim) {
        None => true,
        Some("null") => true,
        Some(s) => matches!(s.as_bytes().first(), Some(b'[') | Some(b'{')),
    }
}

#[inline]
fn is_empty_or_null_params_raw(params_raw: Option<&str>) -> bool {
    match params_raw.map(str::trim) {
        None | Some("null") => true,
        Some(s) => {
            if let Some(inner) = s.strip_prefix('[').and_then(|x| x.strip_suffix(']')) {
                inner.trim().is_empty()
            } else {
                false
            }
        }
    }
}

#[inline]
fn is_empty_object_or_null_params_raw(params_raw: Option<&str>) -> bool {
    if is_empty_or_null_params_raw(params_raw) {
        return true;
    }
    let Some(s) = params_raw.map(str::trim) else {
        return true;
    };
    if let Some(inner) = s.strip_prefix('{').and_then(|x| x.strip_suffix('}')) {
        return inner.trim().is_empty();
    }
    if let Some(inner) = s.strip_prefix('[').and_then(|x| x.strip_suffix(']')) {
        let t = inner.trim();
        if t == "null" {
            return true;
        }
        if let Some(obj_inner) = t.strip_prefix('{').and_then(|x| x.strip_suffix('}')) {
            return obj_inner.trim().is_empty();
        }
    }
    false
}

/// Checks whether raw JSON `params` is empty/null, `[null]`, or `[{...}]` (a single optional config object).
fn is_optional_config_params_raw(params_raw: Option<&str>) -> bool {
    if is_empty_or_null_params_raw(params_raw) {
        return true;
    }
    let Some(s) = params_raw.map(str::trim) else {
        return true;
    };
    let Some(inner) = s.strip_prefix('[').and_then(|x| x.strip_suffix(']')) else {
        return false;
    };
    let t = inner.trim();
    if t == "null" {
        return true;
    }
    // Single config object `[ {...} ]` without a second top-level array element:
    if t.starts_with('{') && t.ends_with('}') {
        let mut depth = 0i32;
        let mut in_str = false;
        let mut escape = false;
        for (idx, b) in t.bytes().enumerate() {
            if in_str {
                if escape {
                    escape = false;
                } else if b == b'\\' {
                    escape = true;
                } else if b == b'"' {
                    in_str = false;
                }
                continue;
            }
            match b {
                b'"' => in_str = true,
                b'{' => depth += 1,
                b'}' => {
                    depth -= 1;
                    if depth == 0 {
                        // Must be the very last character (no `, {...}` trailing item).
                        return idx + 1 == t.len();
                    }
                }
                _ => {}
            }
        }
    }
    false
}

#[inline]
fn splice_rpc_result(id_raw: &str, result_bytes: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(32 + id_raw.len() + result_bytes.len());
    out.extend_from_slice(br#"{"jsonrpc":"2.0","id":"#);
    out.extend_from_slice(id_raw.as_bytes());
    out.extend_from_slice(br#","result":"#);
    out.extend_from_slice(result_bytes);
    out.push(b'}');
    out
}

fn splice_rpc_result_from_value_id(id: &Value, result_bytes: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(48 + result_bytes.len());
    out.extend_from_slice(br#"{"jsonrpc":"2.0","id":"#);
    if serde_json::to_writer(&mut out, id).is_err() {
        out.extend_from_slice(b"null");
    }
    out.extend_from_slice(br#","result":"#);
    out.extend_from_slice(result_bytes);
    out.push(b'}');
    out
}

/// Zero-DOM parser for simple `getBalance` params: `["<pubkey>"]`, `["<pubkey>", null]`,
/// `["<pubkey>", {}]`, or `["<pubkey>", {"commitment":"confirmed"|"processed"}]`.
/// Intentionally bypasses `"finalized"` so it goes through `resolve_finalized_slot`.
fn parse_fast_get_balance_pubkey(params_raw: Option<&str>) -> Option<[u8; 32]> {
    let s = params_raw?.trim();
    let inner = s.strip_prefix('[')?.strip_suffix(']')?.trim();
    let after_open = inner.strip_prefix('"')?;
    let end_quote = after_open.find('"')?;
    let pk_str = &after_open[..end_quote];
    if pk_str.len() < 32 || pk_str.len() > 44 || pk_str.contains('\\') {
        return None;
    }
    let rest = after_open[end_quote + 1..].trim();
    if !rest.is_empty() {
        let cfg = rest.strip_prefix(',')?.trim();
        if cfg != "null" {
            let obj_inner = cfg.strip_prefix('{')?.strip_suffix('}')?.trim();
            if !obj_inner.is_empty() {
                let after_key = obj_inner.strip_prefix("\"commitment\"")?.trim_start();
                let after_colon = after_key.strip_prefix(':')?.trim_start();
                let rem = after_colon
                    .strip_prefix("\"confirmed\"")
                    .or_else(|| after_colon.strip_prefix("\"processed\""))?;
                if !rem.trim().is_empty() {
                    return None;
                }
            }
        }
    }
    decode_pubkey(pk_str)
}

#[inline]
fn params_raw_has_finalized(params_raw: Option<&str>) -> bool {
    let Some(raw) = params_raw else {
        return false;
    };
    raw.contains("\"finalized\"") || raw.contains("\"root\"") || raw.contains("\"max\"")
}

#[inline]
fn splice_balance_response_raw(id_raw: &str, slot: u64, lamports: u64) -> Vec<u8> {
    let mut sbuf = itoa::Buffer::new();
    let mut lbuf = itoa::Buffer::new();
    let slot_s = sbuf.format(slot);
    let lamp_s = lbuf.format(lamports);
    let mut out = Vec::with_capacity(96 + id_raw.len() + slot_s.len() + lamp_s.len());
    out.extend_from_slice(br#"{"jsonrpc":"2.0","id":"#);
    out.extend_from_slice(id_raw.as_bytes());
    out.extend_from_slice(br#","result":{"context":{"apiVersion":""#);
    out.extend_from_slice(RPC_API_VERSION.as_bytes());
    out.extend_from_slice(br#"","slot":"#);
    out.extend_from_slice(slot_s.as_bytes());
    out.extend_from_slice(br#"},"value":"#);
    out.extend_from_slice(lamp_s.as_bytes());
    out.extend_from_slice(br#"}}"#);
    out
}

fn splice_balance_response_from_value_id(id: &Value, slot: u64, lamports: u64) -> Vec<u8> {
    let mut sbuf = itoa::Buffer::new();
    let mut lbuf = itoa::Buffer::new();
    let slot_s = sbuf.format(slot);
    let lamp_s = lbuf.format(lamports);
    let mut out = Vec::with_capacity(112 + slot_s.len() + lamp_s.len());
    out.extend_from_slice(br#"{"jsonrpc":"2.0","id":"#);
    if serde_json::to_writer(&mut out, id).is_err() {
        out.extend_from_slice(b"null");
    }
    out.extend_from_slice(br#","result":{"context":{"apiVersion":""#);
    out.extend_from_slice(RPC_API_VERSION.as_bytes());
    out.extend_from_slice(br#"","slot":"#);
    out.extend_from_slice(slot_s.as_bytes());
    out.extend_from_slice(br#"},"value":"#);
    out.extend_from_slice(lamp_s.as_bytes());
    out.extend_from_slice(br#"}}"#);
    out
}

/// Returns `true` when localhost `blood-svm` explicitly reported `!known || !sure || stale`
/// (excluding `truncated: true` on otherwise fresh accounts so `getBalance` is never suppressed).
#[inline]
fn svm_response_is_stale_or_unknown(raw: &Value) -> bool {
    let Some(obj) = raw.as_object() else {
        return false;
    };
    let known = obj.get("known").and_then(Value::as_bool).unwrap_or(false);
    let sure = obj.get("sure").and_then(Value::as_bool).unwrap_or(false);
    let stale = obj.get("stale").and_then(Value::as_bool).unwrap_or(false);
    let truncated = obj.get("truncated").and_then(Value::as_bool).unwrap_or(false)
        || obj
            .get("account")
            .and_then(Value::as_object)
            .and_then(|a| a.get("truncated"))
            .and_then(Value::as_bool)
            .unwrap_or(false);
    if truncated && known && !stale {
        return false;
    }
    !known || !sure || stale
}

/// Writes fresh accounts returned by `blood-svm` through to `StateDb` (preserving slot
/// monotonicity against newer non-stale state) and immediately warms `HotAccountCache` from
/// RocksDB's memtable so repeat calls hit RAM without touching `blood-svm` again.
///
/// Strict Item 2a invariant: NEVER writes to RocksDB or clears a stale mark unless
/// `bank_hash_verified == true` (meaning the block's bank hash matched the on-chain BlockFooter!).
async fn write_through_svm_accounts(
    db: &Arc<StateDb>,
    bank_hash_verified: bool,
    mut updates: Vec<([u8; 32], StoredAccount)>,
) {
    if !bank_hash_verified || updates.is_empty() {
        return;
    }
    let db_clone = Arc::clone(db);
    let _ = tokio::task::spawn_blocking(move || {
        let mut dedup: HashMap<[u8; 32], StoredAccount> = HashMap::with_capacity(updates.len());
        for (k, acct) in updates.drain(..) {
            if !acct.sure || acct.stale {
                continue;
            }
            dedup
                .entry(k)
                .and_modify(|cur| {
                    if acct.slot >= cur.slot {
                        *cur = acct.clone();
                    }
                })
                .or_insert(acct);
        }
        let keys: Vec<[u8; 32]> = dedup.keys().copied().collect();
        if keys.is_empty() {
            return;
        }
        let existing = match db_clone.multi_get_accounts_arc(&keys) {
            Ok(v) => v,
            Err(_) => return,
        };
        let mut to_write: Vec<([u8; 32], StoredAccount)> = Vec::with_capacity(keys.len());
        let mut written_keys: Vec<[u8; 32]> = Vec::with_capacity(keys.len());
        for (key, maybe_cur) in keys.into_iter().zip(existing.into_iter()) {
            let Some(new_acct) = dedup.remove(&key) else {
                continue;
            };
            if let Some(ref cur) = maybe_cur {
                if !cur.stale && cur.sure && cur.slot > new_acct.slot {
                    continue;
                }
            }
            written_keys.push(key);
            to_write.push((key, new_acct));
        }
        if !to_write.is_empty() && db_clone.put_accounts_batch(&to_write).is_ok() {
            let _ = db_clone.multi_get_accounts_arc(&written_keys);
        }
    })
    .await;
}

fn parse_query_rpc_id(raw: Option<&str>) -> Value {
    match raw.map(str::trim).filter(|s| !s.is_empty()) {
        None => json!(1),
        Some(s) => {
            if let Ok(n) = s.parse::<i64>() {
                json!(n)
            } else {
                Value::String(s.to_string())
            }
        }
    }
}

fn extract_v1_from_rpc_outcome(
    outcome: DispatchOutcome,
    started: Instant,
    cache_control: &'static str,
    cdn_cache_control: Option<&'static str>,
    accept_zstd: bool,
) -> Response {
    let source = outcome.source;
    let val = outcome.payload.into_value();
    if let Some(err) = val.get("error") {
        let code = if err.get("code").and_then(Value::as_i64) == Some(ERR_INVALID_PARAMS) {
            StatusCode::BAD_REQUEST
        } else {
            StatusCode::SERVICE_UNAVAILABLE
        };
        let msg = err
            .get("message")
            .and_then(Value::as_str)
            .unwrap_or("Service unavailable");
        return build_raw_json_response(
            code,
            json!({ "error": msg }).to_string().into_bytes(),
            source,
            started,
            "no-store",
            None,
            accept_zstd,
            true,
        );
    }
    let bytes = match val.get("result") {
        Some(res) => serde_json::to_vec(res).unwrap_or_else(|_| b"{}".to_vec()),
        None => b"null".to_vec(),
    };
    build_raw_json_response(
        StatusCode::OK,
        bytes,
        source,
        started,
        cache_control,
        cdn_cache_control,
        accept_zstd,
        true,
    )
}

/// Zero-DOM streaming writer for SPL `tokenAmount` JSON objects using `itoa` + `ryu`
/// (zero heap allocations, zero `parse::<f64>()`).
fn write_token_amount_json(
    out: &mut Vec<u8>,
    amount: u64,
    decimals: u8,
    ibuf: &mut itoa::Buffer,
    dbuf: &mut itoa::Buffer,
    rbuf: &mut ryu::Buffer,
) {
    let amount_str = ibuf.format(amount);
    let dec_str = dbuf.format(decimals);

    out.extend_from_slice(br#"{"amount":""#);
    out.extend_from_slice(amount_str.as_bytes());
    out.extend_from_slice(br#"","decimals":"#);
    out.extend_from_slice(dec_str.as_bytes());
    out.extend_from_slice(br#","uiAmount":"#);

    if amount == 0 {
        out.extend_from_slice(br#"0,"uiAmountString":"0"}"#);
        return;
    }

    if decimals == 0 {
        out.extend_from_slice(amount_str.as_bytes());
        out.extend_from_slice(br#","uiAmountString":""#);
        out.extend_from_slice(amount_str.as_bytes());
        out.extend_from_slice(br#""}"#);
        return;
    }

    let divisor = POW10_F64
        .get(decimals as usize)
        .copied()
        .unwrap_or_else(|| 10f64.powi(i32::from(decimals)));
    let ui_f64 = (amount as f64) / divisor;
    if ui_f64.is_finite() {
        out.extend_from_slice(rbuf.format_finite(ui_f64).as_bytes());
    } else {
        out.push(b'0');
    }

    out.extend_from_slice(br#","uiAmountString":""#);
    let dec = decimals as usize;
    let digits = amount_str.as_bytes();
    if digits.len() <= dec {
        out.extend_from_slice(b"0.");
        let zeros = dec - digits.len();
        for _ in 0..zeros {
            out.push(b'0');
        }
        let mut end = digits.len();
        while end > 0 && digits[end - 1] == b'0' {
            end -= 1;
        }
        out.extend_from_slice(&digits[..end]);
    } else {
        let split = digits.len() - dec;
        out.extend_from_slice(&digits[..split]);
        let mut end = digits.len();
        while end > split && digits[end - 1] == b'0' {
            end -= 1;
        }
        if end > split {
            out.push(b'.');
            out.extend_from_slice(&digits[split..end]);
        }
    }
    out.extend_from_slice(br#""}"#);
}

#[inline]
fn program_owner_str<'a>(owner: &[u8; 32], scratch: &'a mut String) -> &'a str {
    if *owner == SPL_TOKEN_PROGRAM_ID {
        SPL_TOKEN_PROGRAM_STR
    } else if *owner == TOKEN_2022_PROGRAM_ID {
        TOKEN_2022_PROGRAM_STR
    } else {
        scratch.clear();
        scratch.push_str(&encode_pubkey(owner));
        scratch.as_str()
    }
}

/// Zero-DOM streaming serializer for `getTokenAccountsByOwner`.
///
/// Writes the complete JSON-RPC 2.0 envelope directly into a single pre-sized `Vec<u8>`
/// (`128 + count * 540`) using `CachedOwnerToken::token_str()` / `mint_str()`, caller's
/// `owner_str`, static `&'static str` program IDs, `itoa::Buffer`, and `ryu::Buffer` —
/// eliminating ~18,000 `serde_json::Value` allocations, 1,000+ redundant `bs58::encode`
/// calls, and 500 `parse::<f64>()` calls per 500-token wallet query.
#[allow(clippy::too_many_arguments)]
fn stream_token_accounts_response(
    id: &Value,
    head_slot: u64,
    owner_str: &str,
    owner_key: &[u8; 32],
    paired: &[(CachedOwnerToken, Arc<StoredAccount>)],
    encoding: AccountEncoding,
    data_slice: Option<DataSlice>,
    mint_decimals: &HashMap<[u8; 32], u8>,
) -> Result<Vec<u8>, &'static str> {
    let mut max_slot = head_slot;
    for (_, acct) in paired {
        if acct.slot > max_slot {
            max_slot = acct.slot;
        }
    }

    let mut ibuf = itoa::Buffer::new();
    let mut dbuf = itoa::Buffer::new();
    let mut rbuf = ryu::Buffer::new();
    let mut b64_scratch = String::new();
    let mut owner_scratch = String::new();
    let mut pk_scratch = String::new();

    let mut out = Vec::with_capacity(128 + paired.len() * 540);
    out.extend_from_slice(br#"{"jsonrpc":"2.0","id":"#);
    if serde_json::to_writer(&mut out, id).is_err() {
        out.extend_from_slice(b"null");
    }
    out.extend_from_slice(br#","result":{"context":{"apiVersion":""#);
    out.extend_from_slice(RPC_API_VERSION.as_bytes());
    out.extend_from_slice(br#"","slot":"#);
    out.extend_from_slice(ibuf.format(max_slot).as_bytes());
    out.extend_from_slice(br#"},"value":["#);

    for (idx, (entry, acct)) in paired.iter().enumerate() {
        if idx > 0 {
            out.push(b',');
        }
        out.extend_from_slice(br#"{"pubkey":""#);
        out.extend_from_slice(entry.token_str().as_bytes());
        out.extend_from_slice(br#"","account":{"data":"#);

        match encoding {
            AccountEncoding::Base64 => {
                let slice = slice_bytes(&acct.data, data_slice);
                b64_scratch.clear();
                base64::engine::general_purpose::STANDARD.encode_string(slice, &mut b64_scratch);
                out.extend_from_slice(br#"["#);
                out.push(b'"');
                out.extend_from_slice(b64_scratch.as_bytes());
                out.extend_from_slice(br#"","base64"]"#);
            }
            AccountEncoding::Base64Zstd => {
                let slice = slice_bytes(&acct.data, data_slice);
                let compressed = compress_zstd_tls(slice)
                    .or_else(|| zstd::encode_all(slice, 3).ok())
                    .ok_or("failed to compress account data with zstd")?;
                b64_scratch.clear();
                base64::engine::general_purpose::STANDARD
                    .encode_string(&compressed, &mut b64_scratch);
                out.extend_from_slice(br#"["#);
                out.push(b'"');
                out.extend_from_slice(b64_scratch.as_bytes());
                out.extend_from_slice(br#"","base64+zstd"]"#);
            }
            AccountEncoding::Base58 => {
                let slice = slice_bytes(&acct.data, data_slice);
                if slice.len() > MAX_BASE58_ACCOUNT_LEN {
                    return Err(
                        "Encoded binary (base 58) data should be less than 128 bytes, please use Base64 encoding.",
                    );
                }
                let encoded = bs58::encode(slice).into_string();
                out.extend_from_slice(br#"["#);
                out.push(b'"');
                out.extend_from_slice(encoded.as_bytes());
                out.extend_from_slice(br#"","base58"]"#);
            }
            AccountEncoding::JsonParsed => {
                let program_name = if acct.owner == TOKEN_2022_PROGRAM_ID {
                    Some("spl-token-2022")
                } else if acct.owner == SPL_TOKEN_PROGRAM_ID {
                    Some("spl-token")
                } else {
                    None
                };

                if let (Some(prog_name), Some((mint_pk, tok_owner_pk, amount, _tag))) =
                    (program_name, parse_token_account_meta(&acct.owner, &acct.data))
                {
                    let decimals = mint_decimals.get(&mint_pk).copied().unwrap_or(0);
                    let state = match acct.data[108] {
                        0 => "uninitialized",
                        2 => "frozen",
                        _ => "initialized",
                    };
                    let is_native = u32::from_le_bytes(acct.data[109..113].try_into().unwrap()) == 1;

                    let mint_s = if mint_pk == entry.mint {
                        entry.mint_str()
                    } else {
                        pk_scratch.clear();
                        pk_scratch.push_str(&encode_pubkey(&mint_pk));
                        pk_scratch.as_str()
                    };

                    out.extend_from_slice(br#"{"parsed":{"info":{"isNative":"#);
                    out.extend_from_slice(if is_native { b"true" } else { b"false" });
                    out.extend_from_slice(br#","mint":""#);
                    out.extend_from_slice(mint_s.as_bytes());
                    out.extend_from_slice(br#"","owner":""#);
                    if tok_owner_pk == *owner_key {
                        out.extend_from_slice(owner_str.as_bytes());
                    } else {
                        out.extend_from_slice(encode_pubkey(&tok_owner_pk).as_bytes());
                    }
                    out.extend_from_slice(br#"","state":""#);
                    out.extend_from_slice(state.as_bytes());
                    out.extend_from_slice(br#"","tokenAmount":"#);
                    write_token_amount_json(
                        &mut out,
                        amount,
                        decimals,
                        &mut ibuf,
                        &mut dbuf,
                        &mut rbuf,
                    );

                    if is_native {
                        let reserve = u64::from_le_bytes(acct.data[113..121].try_into().unwrap());
                        out.extend_from_slice(br#","rentExemptReserve":"#);
                        write_token_amount_json(
                            &mut out,
                            reserve,
                            decimals,
                            &mut ibuf,
                            &mut dbuf,
                            &mut rbuf,
                        );
                    }

                    if u32::from_le_bytes(acct.data[72..76].try_into().unwrap()) == 1 {
                        let mut del_pk = [0u8; 32];
                        del_pk.copy_from_slice(&acct.data[76..108]);
                        let del_amt = u64::from_le_bytes(acct.data[121..129].try_into().unwrap());
                        out.extend_from_slice(br#","delegate":""#);
                        out.extend_from_slice(encode_pubkey(&del_pk).as_bytes());
                        out.extend_from_slice(br#"","delegatedAmount":"#);
                        write_token_amount_json(
                            &mut out,
                            del_amt,
                            decimals,
                            &mut ibuf,
                            &mut dbuf,
                            &mut rbuf,
                        );
                    }

                    if u32::from_le_bytes(acct.data[129..133].try_into().unwrap()) == 1 {
                        let mut close_pk = [0u8; 32];
                        close_pk.copy_from_slice(&acct.data[133..165]);
                        out.extend_from_slice(br#","closeAuthority":""#);
                        out.extend_from_slice(encode_pubkey(&close_pk).as_bytes());
                        out.push(b'"');
                    }

                    out.extend_from_slice(br#"},"type":"account"},"program":""#);
                    out.extend_from_slice(prog_name.as_bytes());
                    out.extend_from_slice(br#"","space":"#);
                    out.extend_from_slice(ibuf.format(acct.data.len()).as_bytes());
                    out.push(b'}');
                } else {
                    let fallback = encode_json_parsed_account_data(acct, mint_decimals);
                    let _ = serde_json::to_writer(&mut out, &fallback);
                }
            }
        }

        out.extend_from_slice(br#","executable":"#);
        out.extend_from_slice(if acct.executable { b"true" } else { b"false" });
        out.extend_from_slice(br#","lamports":"#);
        out.extend_from_slice(ibuf.format(acct.lamports).as_bytes());
        out.extend_from_slice(br#","owner":""#);
        let acct_owner_s = program_owner_str(&acct.owner, &mut owner_scratch);
        out.extend_from_slice(acct_owner_s.as_bytes());
        out.extend_from_slice(br#"","rentEpoch":"#);
        out.extend_from_slice(ibuf.format(acct.rent_epoch).as_bytes());
        out.extend_from_slice(br#","space":"#);
        out.extend_from_slice(ibuf.format(acct.data.len()).as_bytes());
        out.extend_from_slice(br#"}}"#);
    }

    out.extend_from_slice(br#"]}}"#);
    Ok(out)
}

fn make_rpc_result(id: Value, result: Value) -> Value {
    json!({
        "jsonrpc": "2.0",
        "id": id,
        "result": result,
    })
}

fn make_rpc_error(id: Value, code: i64, message: &str, data: Option<Value>) -> Value {
    let mut err_obj = Map::new();
    err_obj.insert("code".to_string(), json!(code));
    err_obj.insert("message".to_string(), json!(message));
    if let Some(d) = data {
        err_obj.insert("data".to_string(), d);
    }
    json!({
        "jsonrpc": "2.0",
        "id": id,
        "error": Value::Object(err_obj),
    })
}

fn validate_rpc_item(raw: Value) -> ParsedItem {
    let Value::Object(mut obj) = raw else {
        return ParsedItem::Invalid(make_rpc_error(
            Value::Null,
            ERR_INVALID_REQUEST,
            "Invalid Request",
            None,
        ));
    };

    let id = match obj.remove("id") {
        None | Some(Value::Null) => Value::Null,
        Some(v @ Value::String(_)) | Some(v @ Value::Number(_)) => v,
        Some(_) => {
            return ParsedItem::Invalid(make_rpc_error(
                Value::Null,
                ERR_INVALID_REQUEST,
                "Invalid JSON-RPC id",
                None,
            ));
        }
    };

    let version_ok = obj
        .get("jsonrpc")
        .and_then(Value::as_str)
        .is_some_and(|v| v == "2.0");
    if !version_ok {
        return ParsedItem::Invalid(make_rpc_error(
            id,
            ERR_INVALID_REQUEST,
            "jsonrpc must be \"2.0\"",
            None,
        ));
    }

    let method = match obj.remove("method") {
        Some(Value::String(s)) if !s.is_empty() && s.len() <= 64 => s,
        _ => {
            return ParsedItem::Invalid(make_rpc_error(
                id,
                ERR_INVALID_REQUEST,
                "method must be a non-empty string",
                None,
            ));
        }
    };

    let params = match obj.remove("params") {
        None | Some(Value::Null) => Value::Array(Vec::new()),
        Some(v @ Value::Array(_)) | Some(v @ Value::Object(_)) => v,
        Some(_) => {
            return ParsedItem::Invalid(make_rpc_error(
                id,
                ERR_INVALID_PARAMS,
                "params must be an array or object",
                None,
            ));
        }
    };

    ParsedItem::Valid(RpcRequest { id, method, params })
}

fn parse_rpc_envelope(raw: Value) -> Result<ParsedEnvelope, Value> {
    match raw {
        Value::Array(items) => {
            if items.is_empty() {
                return Err(make_rpc_error(
                    Value::Null,
                    ERR_INVALID_REQUEST,
                    "Empty JSON-RPC batch",
                    None,
                ));
            }
            if items.len() > MAX_BATCH_SIZE {
                return Err(make_rpc_error(
                    Value::Null,
                    ERR_INVALID_REQUEST,
                    &format!("Batch size exceeds limit of {MAX_BATCH_SIZE} requests"),
                    None,
                ));
            }
            Ok(ParsedEnvelope {
                batch: true,
                items: items.into_iter().map(validate_rpc_item).collect(),
            })
        }
        Value::Object(_) => Ok(ParsedEnvelope {
            batch: false,
            items: vec![validate_rpc_item(raw)],
        }),
        _ => Err(make_rpc_error(
            Value::Null,
            ERR_INVALID_REQUEST,
            "Invalid Request",
            None,
        )),
    }
}

fn merge_sources(sources: &[&'static str]) -> &'static str {
    let Some(&first) = sources.first() else {
        return "blood-state";
    };
    if sources.iter().all(|&s| s == first) {
        first
    } else {
        "mixed"
    }
}

#[allow(clippy::too_many_arguments)]
fn build_raw_json_response(
    status: StatusCode,
    mut payload: Vec<u8>,
    source: &'static str,
    started: Instant,
    cache_control: &'static str,
    cdn_cache_control: Option<&'static str>,
    accept_zstd: bool,
    always_vary: bool,
) -> Response {
    let mut compressed_zstd = false;
    if accept_zstd && payload.len() >= ZSTD_MIN_RESPONSE_BYTES {
        if let Some(compressed) = compress_zstd_tls(&payload) {
            payload = compressed;
            compressed_zstd = true;
        }
    }

    // Format latency header into a 24-byte stack buffer to avoid heap `format!` allocation.
    let latency_ms = started.elapsed().as_secs_f64() * 1000.0;
    let mut lat_buf = [0u8; 24];
    let lat_len = {
        let mut cursor = Cursor::new(&mut lat_buf[..]);
        if write!(cursor, "{latency_ms:.2}").is_ok() {
            cursor.position() as usize
        } else {
            0
        }
    };
    let latency_hv = if lat_len > 0 {
        HeaderValue::from_bytes(&lat_buf[..lat_len]).unwrap_or_else(|_| HeaderValue::from_static("0"))
    } else {
        HeaderValue::from_static("0")
    };

    let mut headers = HeaderMap::with_capacity(14);
    headers.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("application/json"),
    );
    headers.insert(header::CACHE_CONTROL, HeaderValue::from_static(cache_control));
    if let Some(cdn_cc) = cdn_cache_control {
        headers.insert(
            HeaderName::from_static("cdn-cache-control"),
            HeaderValue::from_static(cdn_cc),
        );
    }
    if compressed_zstd {
        headers.insert(
            header::CONTENT_ENCODING,
            HeaderValue::from_static("zstd"),
        );
        headers.insert(header::VARY, HeaderValue::from_static("Accept-Encoding"));
    } else if always_vary {
        headers.insert(header::VARY, HeaderValue::from_static("Accept-Encoding"));
    }
    headers.insert(
        header::ACCESS_CONTROL_ALLOW_ORIGIN,
        HeaderValue::from_static("*"),
    );
    headers.insert(
        header::ACCESS_CONTROL_ALLOW_METHODS,
        HeaderValue::from_static("POST, GET, OPTIONS"),
    );
    headers.insert(
        header::ACCESS_CONTROL_ALLOW_HEADERS,
        HeaderValue::from_static(CORS_ALLOW_HEADERS),
    );
    headers.insert(
        header::ACCESS_CONTROL_EXPOSE_HEADERS,
        HeaderValue::from_static(CORS_EXPOSE_HEADERS),
    );
    headers.insert(
        HeaderName::from_static("x-blood-source"),
        HeaderValue::from_static(source),
    );
    headers.insert(
        HeaderName::from_static("x-blood-rpc-calls"),
        HeaderValue::from_static("0"),
    );
    headers.insert(HeaderName::from_static("x-blood-latency-ms"), latency_hv);

    let mut resp = Response::new(Body::from(payload));
    *resp.status_mut() = status;
    *resp.headers_mut() = headers;
    resp
}

fn build_json_response(
    status: StatusCode,
    body: &Value,
    source: &'static str,
    started: Instant,
    cache_control: &'static str,
    accept_zstd: bool,
) -> Response {
    let mut payload = Vec::with_capacity(256);
    if serde_json::to_writer(&mut payload, body).is_err() {
        payload.clear();
        payload.extend_from_slice(b"{}");
    }
    build_raw_json_response(
        status,
        payload,
        source,
        started,
        cache_control,
        None,
        accept_zstd,
        false,
    )
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum CommitmentLevel {
    Processed,
    Confirmed,
    Finalized,
}

fn parse_commitment_from_value(cfg: Option<&Value>) -> Result<CommitmentLevel, &'static str> {
    let Some(val) = cfg.filter(|v| !v.is_null()) else {
        return Ok(CommitmentLevel::Confirmed);
    };
    let Some(obj) = val.as_object() else {
        return Err("Optional config parameter must be an object");
    };
    let Some(c_val) = obj.get("commitment").filter(|v| !v.is_null()) else {
        return Ok(CommitmentLevel::Confirmed);
    };
    match c_val.as_str() {
        Some("processed") | Some("recent") => Ok(CommitmentLevel::Processed),
        Some("confirmed") | Some("single") | Some("singleGossip") => {
            Ok(CommitmentLevel::Confirmed)
        }
        Some("finalized") | Some("root") | Some("max") => Ok(CommitmentLevel::Finalized),
        _ => Err("Unsupported commitment level; expected processed, confirmed, or finalized"),
    }
}

// ---------------------------------------------------------------------------
// Parameter, Encoding, SPL Mint & Token Helpers
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum AccountEncoding {
    Base64,
    Base64Zstd,
    Base58,
    JsonParsed,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct DataSlice {
    offset: usize,
    length: usize,
}

#[derive(Debug, Clone)]
struct ParsedSplMint {
    mint_authority: Option<[u8; 32]>,
    supply: u64,
    decimals: u8,
    is_initialized: bool,
    freeze_authority: Option<[u8; 32]>,
    token_program: [u8; 32],
}

fn param_arr_get(params: &Value, index: usize) -> Option<&Value> {
    params.as_array().and_then(|a| a.get(index))
}

fn validate_optional_config_arg(params: &Value, index: usize) -> Result<(), &'static str> {
    match param_arr_get(params, index) {
        None | Some(Value::Null) | Some(Value::Object(_)) => Ok(()),
        Some(_) => Err("Optional config parameter must be an object"),
    }
}

fn parse_account_config(
    raw: Option<&Value>,
) -> Result<(AccountEncoding, Option<DataSlice>), &'static str> {
    let Some(val) = raw.filter(|v| !v.is_null()) else {
        return Ok((AccountEncoding::Base64, None));
    };
    let Some(cfg) = val.as_object() else {
        return Err("Optional config parameter must be an object");
    };

    let encoding = match cfg.get("encoding").filter(|v| !v.is_null()) {
        None => AccountEncoding::Base64,
        Some(v) => match v.as_str() {
            Some("base64") => AccountEncoding::Base64,
            Some("base64+zstd") => AccountEncoding::Base64Zstd,
            Some("base58") => AccountEncoding::Base58,
            Some("jsonParsed") => AccountEncoding::JsonParsed,
            _ => return Err("Unsupported encoding: use base64, base64+zstd, base58, or jsonParsed"),
        },
    };

    let data_slice = match cfg.get("dataSlice").filter(|v| !v.is_null()) {
        None => None,
        Some(v) => {
            let Some(ds) = v.as_object() else {
                return Err("dataSlice must be an object with offset and length");
            };
            let Some(offset) = ds.get("offset").and_then(Value::as_u64) else {
                return Err("dataSlice.offset must be a non-negative integer");
            };
            let Some(length) = ds.get("length").and_then(Value::as_u64) else {
                return Err("dataSlice.length must be a non-negative integer");
            };
            Some(DataSlice {
                offset: offset.min(usize::MAX as u64) as usize,
                length: length.min(usize::MAX as u64) as usize,
            })
        }
    };

    Ok((encoding, data_slice))
}

fn parse_spl_mint_account(owner: &[u8; 32], data: &[u8]) -> Option<ParsedSplMint> {
    if *owner != SPL_TOKEN_PROGRAM_ID && *owner != TOKEN_2022_PROGRAM_ID {
        return None;
    }
    // Classic SPL Mint is strictly 82 bytes; Token-2022 Mint is 82 bytes or >165 bytes with AccountType::Mint (1) at byte 165.
    let valid_len = if *owner == SPL_TOKEN_PROGRAM_ID {
        data.len() == 82
    } else {
        data.len() == 82 || (data.len() > 165 && data[165] == 1)
    };
    if !valid_len {
        return None;
    }
    let mint_auth_opt = u32::from_le_bytes(data[0..4].try_into().ok()?);
    let freeze_auth_opt = u32::from_le_bytes(data[46..50].try_into().ok()?);
    let is_init_byte = data[45];
    if mint_auth_opt > 1 || freeze_auth_opt > 1 || is_init_byte > 1 {
        return None;
    }
    let mint_authority = if mint_auth_opt == 1 {
        let mut k = [0u8; 32];
        k.copy_from_slice(&data[4..36]);
        Some(k)
    } else {
        None
    };
    let supply = u64::from_le_bytes(data[36..44].try_into().ok()?);
    let decimals = data[44];
    let freeze_authority = if freeze_auth_opt == 1 {
        let mut k = [0u8; 32];
        k.copy_from_slice(&data[50..82]);
        Some(k)
    } else {
        None
    };
    Some(ParsedSplMint {
        mint_authority,
        supply,
        decimals,
        is_initialized: is_init_byte == 1,
        freeze_authority,
        token_program: *owner,
    })
}

fn parse_spl_mint_decimals(acct: &StoredAccount) -> Option<u8> {
    if acct.lamports == 0 {
        return None;
    }
    let mint = parse_spl_mint_account(&acct.owner, &acct.data)?;
    if !mint.is_initialized {
        return None;
    }
    Some(mint.decimals)
}

fn format_ui_amount_string(amount: u64, decimals: u8) -> String {
    let dec = decimals as usize;
    if dec == 0 || amount == 0 {
        return amount.to_string();
    }
    let s = amount.to_string();
    if s.len() <= dec {
        let zeros = dec - s.len();
        let frac = format!("{}{}", "0".repeat(zeros), s);
        let trimmed = frac.trim_end_matches('0');
        if trimmed.is_empty() {
            "0".to_string()
        } else {
            format!("0.{trimmed}")
        }
    } else {
        let split = s.len() - dec;
        let whole = &s[..split];
        let frac = s[split..].trim_end_matches('0');
        if frac.is_empty() {
            whole.to_string()
        } else {
            format!("{whole}.{frac}")
        }
    }
}

fn token_amount_json(amount: u64, decimals: u8) -> Value {
    let ui_amount_string = format_ui_amount_string(amount, decimals);
    let ui_amount = if amount == 0 {
        json!(0)
    } else {
        ui_amount_string
            .parse::<f64>()
            .ok()
            .and_then(serde_json::Number::from_f64)
            .map(Value::Number)
            .unwrap_or_else(|| json!(0))
    };
    json!({
        "amount": amount.to_string(),
        "decimals": decimals,
        "uiAmount": ui_amount,
        "uiAmountString": ui_amount_string,
    })
}

fn slice_bytes(data: &[u8], data_slice: Option<DataSlice>) -> &[u8] {
    match data_slice {
        None => data,
        Some(ds) => {
            let start = ds.offset.min(data.len());
            let end = start.saturating_add(ds.length).min(data.len());
            &data[start..end]
        }
    }
}

fn encode_account_value(
    acct: &StoredAccount,
    encoding: AccountEncoding,
    data_slice: Option<DataSlice>,
    mint_decimals: &HashMap<[u8; 32], u8>,
) -> Result<Value, &'static str> {
    let space = acct.data.len();
    let encoded_data = match encoding {
        AccountEncoding::Base64 => {
            let slice = slice_bytes(&acct.data, data_slice);
            json!([
                base64::engine::general_purpose::STANDARD.encode(slice),
                "base64"
            ])
        }
        AccountEncoding::Base64Zstd => {
            let slice = slice_bytes(&acct.data, data_slice);
            let compressed = zstd::encode_all(slice, 3)
                .map_err(|_| "failed to compress account data with zstd")?;
            json!([
                base64::engine::general_purpose::STANDARD.encode(&compressed),
                "base64+zstd"
            ])
        }
        AccountEncoding::Base58 => {
            let slice = slice_bytes(&acct.data, data_slice);
            if slice.len() > MAX_BASE58_ACCOUNT_LEN {
                return Err(
                    "Encoded binary (base 58) data should be less than 128 bytes, please use Base64 encoding.",
                );
            }
            json!([bs58::encode(slice).into_string(), "base58"])
        }
        AccountEncoding::JsonParsed => {
            encode_json_parsed_account_data(acct, mint_decimals)
        }
    };

    Ok(json!({
        "data": encoded_data,
        "executable": acct.executable,
        "lamports": acct.lamports,
        "owner": encode_pubkey(&acct.owner),
        "rentEpoch": acct.rent_epoch,
        "space": space,
    }))
}

fn encode_json_parsed_account_data(
    acct: &StoredAccount,
    mint_decimals: &HashMap<[u8; 32], u8>,
) -> Value {
    let program_name = if acct.owner == TOKEN_2022_PROGRAM_ID {
        "spl-token-2022"
    } else if acct.owner == SPL_TOKEN_PROGRAM_ID {
        "spl-token"
    } else {
        return json!([
            base64::engine::general_purpose::STANDARD.encode(&acct.data),
            "base64"
        ]);
    };

    if let Some((mint_pk, owner_pk, amount, _tag)) =
        parse_token_account_meta(&acct.owner, &acct.data)
    {
        let decimals = mint_decimals.get(&mint_pk).copied().unwrap_or(0);
        let state = match acct.data[108] {
            0 => "uninitialized",
            2 => "frozen",
            _ => "initialized",
        };
        let is_native = u32::from_le_bytes(acct.data[109..113].try_into().unwrap()) == 1;

        let mut info = Map::new();
        info.insert("isNative".to_string(), json!(is_native));
        info.insert("mint".to_string(), json!(encode_pubkey(&mint_pk)));
        info.insert("owner".to_string(), json!(encode_pubkey(&owner_pk)));
        info.insert("state".to_string(), json!(state));
        info.insert(
            "tokenAmount".to_string(),
            token_amount_json(amount, decimals),
        );

        if is_native {
            let reserve = u64::from_le_bytes(acct.data[113..121].try_into().unwrap());
            info.insert(
                "rentExemptReserve".to_string(),
                token_amount_json(reserve, decimals),
            );
        }

        if u32::from_le_bytes(acct.data[72..76].try_into().unwrap()) == 1 {
            let mut del_pk = [0u8; 32];
            del_pk.copy_from_slice(&acct.data[76..108]);
            let del_amt = u64::from_le_bytes(acct.data[121..129].try_into().unwrap());
            info.insert("delegate".to_string(), json!(encode_pubkey(&del_pk)));
            info.insert(
                "delegatedAmount".to_string(),
                token_amount_json(del_amt, decimals),
            );
        }

        if u32::from_le_bytes(acct.data[129..133].try_into().unwrap()) == 1 {
            let mut close_pk = [0u8; 32];
            close_pk.copy_from_slice(&acct.data[133..165]);
            info.insert(
                "closeAuthority".to_string(),
                json!(encode_pubkey(&close_pk)),
            );
        }

        return json!({
            "parsed": {
                "info": Value::Object(info),
                "type": "account",
            },
            "program": program_name,
            "space": acct.data.len(),
        });
    }

    if let Some(mint) = parse_spl_mint_account(&acct.owner, &acct.data) {
        return json!({
            "parsed": {
                "info": {
                    "decimals": mint.decimals,
                    "freezeAuthority": mint.freeze_authority.as_ref().map(encode_pubkey),
                    "isInitialized": mint.is_initialized,
                    "mintAuthority": mint.mint_authority.as_ref().map(encode_pubkey),
                    "supply": mint.supply.to_string(),
                },
                "type": "mint",
            },
            "program": program_name,
            "space": acct.data.len(),
        });
    }

    json!([
        base64::engine::general_purpose::STANDARD.encode(&acct.data),
        "base64"
    ])
}

// ---------------------------------------------------------------------------
// Localhost Blood SVM / Node Payload Parsers & Formatters
// ---------------------------------------------------------------------------

fn json_u64_any(obj: &Value, keys: &[&str]) -> Option<u64> {
    let map = obj.as_object()?;
    for key in keys {
        if let Some(v) = map.get(*key) {
            if let Some(n) = v.as_u64() {
                return Some(n);
            }
            if let Some(f) = v.as_f64() {
                if f.is_finite() && f >= 0.0 && f <= (u64::MAX as f64) {
                    return Some(f as u64);
                }
            }
        }
    }
    None
}

fn json_f64_any(obj: &Value, keys: &[&str]) -> Option<f64> {
    let map = obj.as_object()?;
    for key in keys {
        if let Some(v) = map.get(*key) {
            if let Some(f) = v.as_f64() {
                if f.is_finite() && f >= 0.0 {
                    return Some(f);
                }
            }
        }
    }
    None
}

fn parse_live_slot(raw: &Value) -> Option<u64> {
    let mut slot = json_u64_any(raw, &["slot"]).unwrap_or(0);
    if let Some(blk_slot) = raw.get("block").and_then(|b| json_u64_any(b, &["slot"])) {
        slot = slot.max(blk_slot);
    }
    if slot > 0 {
        Some(slot)
    } else {
        None
    }
}

fn parse_live_block_height(raw: &Value) -> Option<u64> {
    json_u64_any(raw, &["blockHeight", "block_height"])
        .filter(|&v| v > 0)
        .or_else(|| parse_live_slot(raw))
}

#[inline]
fn svm_bank_hash_verified(raw: &Value) -> bool {
    let Some(obj) = raw.as_object() else {
        return false;
    };
    obj.get("bankHashVerified")
        .or_else(|| obj.get("bank_hash_verified"))
        .and_then(Value::as_bool)
        == Some(true)
}

#[inline]
fn svm_item_bank_hash_verified(item: &Value, batch_verified: bool) -> bool {
    let Some(obj) = item.as_object() else {
        return false;
    };
    match obj
        .get("bankHashVerified")
        .or_else(|| obj.get("bank_hash_verified"))
        .and_then(Value::as_bool)
    {
        Some(v) => v,
        None => batch_verified,
    }
}

fn parse_svm_account_response(
    raw: &Value,
    fallback_slot: u64,
) -> Option<(u64, Option<StoredAccount>)> {
    parse_svm_account_response_with_batch(raw, fallback_slot, false)
}

fn parse_svm_account_response_with_batch(
    raw: &Value,
    fallback_slot: u64,
    batch_bank_hash_verified: bool,
) -> Option<(u64, Option<StoredAccount>)> {
    let obj = raw.as_object()?;
    let known = obj.get("known").and_then(Value::as_bool)?;
    let sure = obj.get("sure").and_then(Value::as_bool)?;
    let stale = obj.get("stale").and_then(Value::as_bool).unwrap_or(false);
    if !known || !sure || stale || !svm_item_bank_hash_verified(raw, batch_bank_hash_verified) {
        return None;
    }
    if obj.get("truncated").and_then(Value::as_bool) == Some(true) {
        return None;
    }
    let slot = json_u64_any(raw, &["slot"])
        .unwrap_or(fallback_slot)
        .max(json_u64_any(raw, &["changedSlot", "changed_slot"]).unwrap_or(0));
    let Some(acct_val) = obj.get("account") else {
        return Some((slot, None));
    };
    if acct_val.is_null() {
        return Some((slot, None));
    }
    let acct_obj = acct_val.as_object()?;
    if acct_obj.get("truncated").and_then(Value::as_bool) == Some(true) {
        return None;
    }
    let lamports = json_u64_any(acct_val, &["lamports"])?;
    let owner = acct_obj
        .get("owner")
        .and_then(Value::as_str)
        .and_then(decode_pubkey)?;
    let executable = acct_obj
        .get("executable")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let data = match acct_obj.get("dataBase64") {
        Some(Value::Null) => return None,
        Some(Value::String(b64)) if !b64.is_empty() => base64::engine::general_purpose::STANDARD
            .decode(b64)
            .ok()?,
        _ => Vec::new(),
    };
    Some((
        slot,
        Some(StoredAccount {
            slot,
            lamports,
            owner,
            executable,
            rent_epoch: 0,
            sure: true,
            stale: false,
            data,
        }),
    ))
}

fn format_svm_tokens_fallback(
    raw: &Value,
    expected_owner: &str,
    mint_filter: Option<&str>,
    program_filter: Option<u8>,
    encoding: AccountEncoding,
    data_slice: Option<DataSlice>,
    fallback_slot: u64,
) -> Option<Value> {
    let list = raw.get("tokens")?.as_array()?;
    let slot = json_u64_any(raw, &["slot"]).unwrap_or(fallback_slot);
    let spl_str = encode_pubkey(&SPL_TOKEN_PROGRAM_ID);
    let t22_str = encode_pubkey(&TOKEN_2022_PROGRAM_ID);
    let mut items = Vec::new();

    for entry in list {
        let Some(mint_str) = entry.get("mint").and_then(Value::as_str) else {
            continue;
        };
        let Some(mint_pk) = decode_pubkey(mint_str) else {
            continue;
        };
        let Some(owner_pk) = decode_pubkey(expected_owner) else {
            continue;
        };
        if let Some(mf) = mint_filter {
            if mint_str != mf {
                continue;
            }
        }
        let prog_str = entry
            .get("tokenProgram")
            .or_else(|| entry.get("token_program"))
            .and_then(Value::as_str)
            .unwrap_or(spl_str.as_str());
        let prog_tag = if prog_str == t22_str {
            TOKEN_PROGRAM_TAG_2022
        } else {
            TOKEN_PROGRAM_TAG_SPL
        };
        if let Some(pf) = program_filter {
            if prog_tag != pf {
                continue;
            }
        }
        let Some(pubkey_str) = entry.get("pubkey").and_then(Value::as_str) else {
            continue;
        };
        let amount: u64 = entry
            .get("amountRaw")
            .or_else(|| entry.get("amount"))
            .and_then(|v| {
                v.as_str()
                    .and_then(|s| s.parse::<u64>().ok())
                    .or_else(|| v.as_u64())
            })
            .unwrap_or(0);
        let decimals = json_u64_any(entry, &["decimals"]).unwrap_or(6).min(18) as u8;

        let mut buf = vec![0u8; SPL_TOKEN_ACCOUNT_SPACE];
        buf[0..32].copy_from_slice(&mint_pk);
        buf[32..64].copy_from_slice(&owner_pk);
        buf[64..72].copy_from_slice(&amount.to_le_bytes());
        buf[108] = 1;

        let prog_pk = if prog_tag == TOKEN_PROGRAM_TAG_2022 {
            TOKEN_2022_PROGRAM_ID
        } else {
            SPL_TOKEN_PROGRAM_ID
        };
        let synthetic = StoredAccount {
            slot,
            lamports: SPL_TOKEN_ACCOUNT_RENT_LAMPORTS,
            owner: prog_pk,
            executable: false,
            rent_epoch: 0,
            sure: true,
            stale: false,
            data: buf,
        };
        let mut mint_dec = HashMap::new();
        mint_dec.insert(mint_pk, decimals);
        let Ok(encoded) = encode_account_value(&synthetic, encoding, data_slice, &mint_dec) else {
            continue;
        };
        items.push(json!({
            "pubkey": pubkey_str,
            "account": encoded,
        }));
    }

    Some(json!({
        "context": {
            "apiVersion": RPC_API_VERSION,
            "slot": slot,
        },
        "value": items,
    }))
}

fn err_option_to_json(err: Option<String>) -> Value {
    match err {
        None => Value::Null,
        Some(s) => serde_json::from_str::<Value>(&s).unwrap_or(Value::String(s)),
    }
}

fn build_stored_tx_meta(tx: &crate::types::StoredTx) -> Value {
    if !tx.exec_verified {
        // Standard Solana representation when execution metadata has not been verified:
        // NEVER fabricate `"err": null` / `"status": { "Ok": null }` for unexecuted txs!
        return Value::Null;
    }
    let err_val = err_option_to_json(tx.err.clone());
    let status_val = if err_val.is_null() {
        json!({ "Ok": Value::Null })
    } else {
        json!({ "Err": &err_val })
    };
    json!({
        "err": err_val,
        "status": status_val,
        "fee": tx.fee,
        "preBalances": [],
        "postBalances": [],
        "preTokenBalances": [],
        "postTokenBalances": [],
        "logMessages": [],
    })
}

fn format_stored_tx_as_rpc(
    sig: &str,
    tx: &crate::types::StoredTx,
    encoding: &str,
    db: &StateDb,
) -> Value {
    let block_time = if tx.block_time > 0 {
        json!(tx.block_time)
    } else {
        Value::Null
    };
    let meta = build_stored_tx_meta(tx);

    if encoding == "base64" && !tx.raw.is_empty() {
        return json!({
            "slot": tx.slot,
            "blockTime": block_time,
            "meta": meta,
            "transaction": [
                base64::engine::general_purpose::STANDARD.encode(&tx.raw),
                "base64"
            ],
        });
    }

    if encoding == "base64+zstd" && !tx.raw.is_empty() {
        if let Ok(compressed) = zstd::encode_all(tx.raw.as_slice(), 3) {
            return json!({
                "slot": tx.slot,
                "blockTime": block_time,
                "meta": meta,
                "transaction": [
                    base64::engine::general_purpose::STANDARD.encode(&compressed),
                    "base64+zstd"
                ],
            });
        }
    }

    if encoding == "base58" && !tx.raw.is_empty() {
        return json!({
            "slot": tx.slot,
            "blockTime": block_time,
            "meta": meta,
            "transaction": [bs58::encode(&tx.raw).into_string(), "base58"],
        });
    }

    if !tx.raw.is_empty() {
        if let Some(parsed) = parse_transaction(&tx.raw, db) {
            let version = match parsed.tx_version {
                Some(v) => json!(v),
                None => json!("legacy"),
            };
            let signatures: Vec<String> = parsed.signatures.iter().map(encode_signature).collect();
            let account_keys: Vec<String> = parsed.all_keys.iter().map(encode_pubkey).collect();
            let instructions: Vec<Value> = parsed
                .instructions
                .iter()
                .map(|ix| {
                    json!({
                        "programIdIndex": ix.program_id_index,
                        "accounts": ix.accounts,
                        "data": bs58::encode(&ix.data).into_string(),
                    })
                })
                .collect();
            return json!({
                "slot": tx.slot,
                "blockTime": block_time,
                "version": version,
                "meta": meta,
                "transaction": {
                    "signatures": signatures,
                    "message": {
                        "accountKeys": account_keys,
                        "recentBlockhash": encode_pubkey(&parsed.recent_blockhash),
                        "instructions": instructions,
                    }
                }
            });
        }
    }

    let mut account_keys: Vec<String> = Vec::with_capacity(tx.signers.len() + tx.programs.len());
    let mut seen: HashSet<[u8; 32]> = HashSet::new();
    for k in tx.signers.iter().chain(tx.programs.iter()) {
        if seen.insert(*k) {
            account_keys.push(encode_pubkey(k));
        }
    }

    json!({
        "slot": tx.slot,
        "blockTime": block_time,
        "meta": meta,
        "transaction": {
            "signatures": [sig],
            "message": {
                "accountKeys": account_keys,
            }
        }
    })
}

fn compute_anchored_block_height(slot: u64, anchor: Option<(u64, u64)>) -> u64 {
    if let Some((anchor_slot, anchor_bh)) = anchor {
        if anchor_slot > 0 && anchor_bh > 0 && anchor_slot >= anchor_bh {
            let offset = anchor_slot - anchor_bh;
            if slot >= offset {
                return slot - offset;
            }
        }
    }
    slot
}

fn extract_vote_account_commission(data: &[u8]) -> Option<u8> {
    if data.len() < 4 {
        return None;
    }
    let tag = u32::from_le_bytes([data[0], data[1], data[2], data[3]]);
    if tag <= 2 && data.len() >= 69 {
        let comm = data[68];
        if comm <= 100 {
            return Some(comm);
        }
    } else if tag == 3 && data.len() >= 134 {
        let bps = u16::from_le_bytes([data[132], data[133]]);
        return Some((bps / 100).min(100) as u8);
    }
    None
}

fn format_stored_tx_as_block_full(
    sig: &str,
    tx: &crate::types::StoredTx,
    encoding: &str,
    db: &StateDb,
) -> Value {
    let meta = build_stored_tx_meta(tx);

    if encoding == "base64" && !tx.raw.is_empty() {
        return json!({
            "meta": meta,
            "transaction": [
                base64::engine::general_purpose::STANDARD.encode(&tx.raw),
                "base64"
            ],
        });
    }

    if encoding == "base64+zstd" && !tx.raw.is_empty() {
        if let Ok(compressed) = zstd::encode_all(tx.raw.as_slice(), 3) {
            return json!({
                "meta": meta,
                "transaction": [
                    base64::engine::general_purpose::STANDARD.encode(&compressed),
                    "base64+zstd"
                ],
            });
        }
    }

    if encoding == "base58" && !tx.raw.is_empty() {
        return json!({
            "meta": meta,
            "transaction": [bs58::encode(&tx.raw).into_string(), "base58"],
        });
    }

    if !tx.raw.is_empty() {
        if let Some(parsed) = parse_transaction(&tx.raw, db) {
            let version = match parsed.tx_version {
                Some(v) => json!(v),
                None => json!("legacy"),
            };
            let signatures: Vec<String> = parsed.signatures.iter().map(encode_signature).collect();
            let account_keys: Vec<String> = parsed.all_keys.iter().map(encode_pubkey).collect();
            let instructions: Vec<Value> = parsed
                .instructions
                .iter()
                .map(|ix| {
                    json!({
                        "programIdIndex": ix.program_id_index,
                        "accounts": ix.accounts,
                        "data": bs58::encode(&ix.data).into_string(),
                    })
                })
                .collect();
            return json!({
                "version": version,
                "meta": meta,
                "transaction": {
                    "signatures": signatures,
                    "message": {
                        "accountKeys": account_keys,
                        "recentBlockhash": encode_pubkey(&parsed.recent_blockhash),
                        "instructions": instructions,
                    }
                }
            });
        }
    }

    let mut account_keys: Vec<String> =
        Vec::with_capacity(tx.signers.len() + tx.writable.len() + tx.programs.len());
    let mut seen: HashSet<[u8; 32]> = HashSet::new();
    for k in tx
        .signers
        .iter()
        .chain(tx.writable.iter())
        .chain(tx.programs.iter())
    {
        if seen.insert(*k) {
            account_keys.push(encode_pubkey(k));
        }
    }

    json!({
        "meta": meta,
        "transaction": {
            "signatures": [sig],
            "message": {
                "accountKeys": account_keys,
            }
        }
    })
}

fn format_stored_tx_as_block_accounts(
    sig: &str,
    tx: &crate::types::StoredTx,
    db: &StateDb,
) -> Value {
    let meta = build_stored_tx_meta(tx);

    if !tx.raw.is_empty() {
        if let Some(parsed) = parse_transaction(&tx.raw, db) {
            let version = match parsed.tx_version {
                Some(v) => json!(v),
                None => json!("legacy"),
            };
            let signatures: Vec<String> = parsed.signatures.iter().map(encode_signature).collect();
            let account_keys: Vec<Value> = parsed
                .all_keys
                .iter()
                .enumerate()
                .map(|(idx, k)| {
                    json!({
                        "pubkey": encode_pubkey(k),
                        "signer": idx < parsed.num_required_signatures,
                        "source": if idx < parsed.static_key_count { "transaction" } else { "lookupTable" },
                        "writable": parsed.effective_writable.get(idx).copied().unwrap_or(false),
                    })
                })
                .collect();
            return json!({
                "version": version,
                "meta": meta,
                "transaction": {
                    "accountKeys": account_keys,
                    "signatures": signatures,
                }
            });
        }
    }

    let mut account_keys: Vec<Value> = Vec::new();
    let mut seen: HashSet<[u8; 32]> = HashSet::new();
    for k in &tx.signers {
        if seen.insert(*k) {
            account_keys.push(json!({
                "pubkey": encode_pubkey(k),
                "signer": true,
                "source": "transaction",
                "writable": tx.writable.contains(k),
            }));
        }
    }
    for k in &tx.writable {
        if seen.insert(*k) {
            account_keys.push(json!({
                "pubkey": encode_pubkey(k),
                "signer": false,
                "source": "transaction",
                "writable": true,
            }));
        }
    }
    for k in &tx.programs {
        if seen.insert(*k) {
            account_keys.push(json!({
                "pubkey": encode_pubkey(k),
                "signer": false,
                "source": "transaction",
                "writable": false,
            }));
        }
    }

    json!({
        "meta": meta,
        "transaction": {
            "accountKeys": account_keys,
            "signatures": [sig],
        }
    })
}

fn format_svm_tx_as_rpc(sig: &str, raw: &Value) -> Option<Value> {
    let obj = raw.as_object()?;
    let slot = json_u64_any(raw, &["slot"])?;
    let at_ms = json_u64_any(raw, &["at"]);
    let block_time = at_ms.map(|v| if v > 1_000_000_000_000 { v / 1000 } else { v });
    let fee = json_u64_any(raw, &["fee"]).unwrap_or(5_000);
    let logs = obj
        .get("logs")
        .cloned()
        .filter(Value::is_array)
        .unwrap_or_else(|| Value::Array(Vec::new()));

    let meta = match obj.get("ok").and_then(Value::as_bool) {
        Some(true) => json!({
            "err": Value::Null,
            "status": { "Ok": Value::Null },
            "fee": fee,
            "preBalances": [],
            "postBalances": [],
            "preTokenBalances": [],
            "postTokenBalances": [],
            "logMessages": logs,
        }),
        Some(false) => {
            let err_val = obj
                .get("err")
                .cloned()
                .filter(|v| !v.is_null())
                .unwrap_or_else(|| json!({ "Custom": 0 }));
            json!({
                "err": err_val,
                "status": { "Err": &err_val },
                "fee": fee,
                "preBalances": [],
                "postBalances": [],
                "preTokenBalances": [],
                "postTokenBalances": [],
                "logMessages": logs,
            })
        }
        None => Value::Null,
    };

    let mut account_keys = Vec::new();
    for k in ["signer", "mint", "program"] {
        if let Some(s) = obj.get(k).and_then(Value::as_str) {
            if decode_pubkey(s).is_some() {
                account_keys.push(s.to_string());
            }
        }
    }

    Some(json!({
        "slot": slot,
        "blockTime": block_time,
        "meta": meta,
        "transaction": {
            "signatures": [sig],
            "message": {
                "accountKeys": account_keys,
            }
        }
    }))
}

fn format_svm_block_as_rpc(slot: u64, raw: &Value, tx_details: &str) -> Option<Value> {
    let blk = raw.get("block").unwrap_or(raw);
    if !blk.is_object() {
        return None;
    }
    let blk_slot = json_u64_any(blk, &["slot"]).unwrap_or(slot);
    let blockhash = blk
        .get("hash")
        .or_else(|| blk.get("blockhash"))
        .and_then(Value::as_str)
        .unwrap_or("");
    if blockhash.is_empty() && blk.get("slot").is_none() {
        return None;
    }
    let parent_slot = json_u64_any(blk, &["parent", "parentSlot", "parent_slot"])
        .unwrap_or_else(|| blk_slot.saturating_sub(1));
    let at_ms = json_u64_any(blk, &["at", "blockTime", "block_time"]);
    let block_time = at_ms.map(|v| if v > 1_000_000_000_000 { v / 1000 } else { v });

    let mut out = Map::new();
    out.insert("blockHeight".to_string(), json!(blk_slot));
    out.insert("blockTime".to_string(), json!(block_time));
    out.insert("blockhash".to_string(), json!(blockhash));
    out.insert("parentSlot".to_string(), json!(parent_slot));
    out.insert("previousBlockhash".to_string(), json!(""));

    let raw_txs = raw
        .get("txs")
        .or_else(|| raw.get("transactions"))
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();

    match tx_details {
        "none" => {}
        "signatures" => {
            let sigs: Vec<String> = raw_txs
                .iter()
                .filter_map(|t| {
                    t.get("sig")
                        .or_else(|| t.get("signature"))
                        .and_then(Value::as_str)
                        .map(ToString::to_string)
                })
                .collect();
            out.insert("signatures".to_string(), json!(sigs));
        }
        _ => {
            let txs: Vec<Value> = raw_txs
                .iter()
                .filter_map(|t| {
                    let sig = t
                        .get("sig")
                        .or_else(|| t.get("signature"))
                        .and_then(Value::as_str)?;
                    let fee = json_u64_any(t, &["fee"]).unwrap_or(5_000);
                    let meta = match t.get("ok").and_then(Value::as_bool) {
                        Some(true) => json!({
                            "err": Value::Null,
                            "status": { "Ok": Value::Null },
                            "fee": fee,
                        }),
                        Some(false) => {
                            let err_val = t
                                .get("err")
                                .cloned()
                                .filter(|v| !v.is_null())
                                .unwrap_or_else(|| json!({ "Custom": 0 }));
                            json!({
                                "err": err_val,
                                "status": { "Err": &err_val },
                                "fee": fee,
                            })
                        }
                        None => Value::Null,
                    };
                    Some(json!({
                        "meta": meta,
                        "transaction": {
                            "signatures": [sig],
                            "message": { "accountKeys": [] },
                        }
                    }))
                })
                .collect();
            out.insert("transactions".to_string(), Value::Array(txs));
        }
    }

    Some(Value::Object(out))
}

// ---------------------------------------------------------------------------
// Priority Fee Oracle Normalization (Matching `web/src/lib/blood-rpc.ts`)
// ---------------------------------------------------------------------------

struct SvmFeeSlot {
    slot: u64,
    at: Option<u64>,
    txs: u64,
    paid: u64,
    min: u64,
    p50: u64,
    p75: u64,
    p90: u64,
    p99: u64,
    max: u64,
}

struct SvmFeeTiers {
    min: u64,
    economy: u64,
    standard: u64,
    fast: u64,
    turbo: u64,
    ultra: u64,
    max: u64,
}

struct NormalizedSvmFees {
    at: Option<u64>,
    slot: u64,
    account: Option<String>,
    window: u64,
    samples: u64,
    source: &'static str,
    tiers: SvmFeeTiers,
    recent: Vec<SvmFeeSlot>,
}

fn fee_oracle_to_normalized(
    snap: &FeeOracleSnapshot,
    account: Option<&str>,
) -> NormalizedSvmFees {
    let recent: Vec<SvmFeeSlot> = snap
        .recent
        .iter()
        .map(|s| SvmFeeSlot {
            slot: s.slot,
            at: None,
            txs: s.paid_txs as u64,
            paid: s.paid_txs as u64,
            min: s.p25,
            p50: s.p50,
            p75: s.p75,
            p90: s.p90,
            p99: s.p99,
            max: s.p99,
        })
        .collect();
    let min_fee = recent
        .iter()
        .filter(|r| r.paid > 0)
        .map(|r| r.min)
        .min()
        .map(|m| m.min(snap.p25))
        .unwrap_or(snap.p25);
    let max_fee = recent
        .iter()
        .map(|r| r.max)
        .max()
        .map(|m| m.max(snap.p99))
        .unwrap_or(snap.p99);

    NormalizedSvmFees {
        at: None,
        slot: snap.slot,
        account: account.map(ToString::to_string),
        window: recent.len() as u64,
        samples: snap.samples,
        source: "blood-state",
        tiers: SvmFeeTiers {
            min: min_fee,
            economy: snap.p25,
            standard: snap.p50,
            fast: snap.p75,
            turbo: snap.p90,
            ultra: snap.p99,
            max: max_fee,
        },
        recent,
    }
}

fn percentile_sorted(sorted: &[u64], p: f64) -> u64 {
    if sorted.is_empty() {
        return 0;
    }
    let idx = (((sorted.len() - 1) as f64) * p)
        .floor()
        .clamp(0.0, (sorted.len() - 1) as f64) as usize;
    sorted[idx]
}

fn to_unix_ms(val: Option<u64>) -> Option<u64> {
    val.filter(|&v| v > 0)
        .map(|v| if v > 1_000_000_000_000 { v } else { v.saturating_mul(1000) })
}

fn parse_svm_fees(raw: &Value) -> Option<NormalizedSvmFees> {
    let obj = raw.as_object()?;
    let mut recent = Vec::new();
    if let Some(arr) = obj.get("recent").and_then(Value::as_array) {
        for item in arr {
            let Some(slot) = json_u64_any(item, &["slot"]).filter(|&s| s > 0) else {
                continue;
            };
            let p50 = json_u64_any(item, &["p50", "prioritizationFee"]).unwrap_or(0);
            let min = json_u64_any(item, &["min"]).unwrap_or(p50);
            let p75 = json_u64_any(item, &["p75"]).unwrap_or(p50);
            let p90 = json_u64_any(item, &["p90"]).unwrap_or(p75);
            let p99 = json_u64_any(item, &["p99"]).unwrap_or(p90);
            let max = json_u64_any(item, &["max"]).unwrap_or(p99);
            recent.push(SvmFeeSlot {
                slot,
                at: to_unix_ms(json_u64_any(item, &["at"])),
                txs: json_u64_any(item, &["txs"]).unwrap_or(0),
                paid: json_u64_any(item, &["paid"]).unwrap_or(0),
                min,
                p50,
                p75,
                p90,
                p99,
                max,
            });
        }
    }

    let slot = json_u64_any(raw, &["slot"])
        .filter(|&s| s > 0)
        .or_else(|| recent.last().map(|r| r.slot))
        .or_else(|| recent.first().map(|r| r.slot))
        .unwrap_or(0);
    let raw_tiers = obj.get("tiers").filter(|v| v.is_object());
    if raw_tiers.is_none() && recent.is_empty() && slot == 0 {
        return None;
    }

    let mut p50s: Vec<u64> = recent.iter().map(|r| r.p50).collect();
    p50s.sort_unstable();

    let tier = |name: &str, p: f64| -> u64 {
        raw_tiers
            .and_then(|t| json_u64_any(t, &[name]))
            .unwrap_or_else(|| percentile_sorted(&p50s, p))
    };

    let tiers = SvmFeeTiers {
        min: tier("min", 0.0),
        economy: tier("economy", 0.25),
        standard: tier("standard", 0.5),
        fast: tier("fast", 0.75),
        turbo: tier("turbo", 0.9),
        ultra: tier("ultra", 0.99),
        max: tier("max", 1.0),
    };

    let account = obj
        .get("account")
        .and_then(Value::as_str)
        .filter(|s| decode_pubkey(s).is_some())
        .map(ToString::to_string);
    let window = json_u64_any(raw, &["window"]).unwrap_or(recent.len() as u64);
    let samples = json_u64_any(raw, &["samples"])
        .unwrap_or_else(|| recent.iter().map(|r| r.paid).sum());

    Some(NormalizedSvmFees {
        at: to_unix_ms(json_u64_any(raw, &["at"])),
        slot,
        account,
        window,
        samples,
        source: "blood-svm",
        tiers,
        recent,
    })
}

fn format_priority_fee_estimate(fees: &NormalizedSvmFees, priority_level: Option<&str>) -> Value {
    let min = fees.tiers.min;
    let low = fees.tiers.economy;
    let medium = fees.tiers.standard;
    let high = fees.tiers.fast;
    let very_high = fees.tiers.turbo;
    let unsafe_max = fees.tiers.ultra.max(fees.tiers.max);

    let level = priority_level
        .map(|s| s.trim().to_ascii_lowercase())
        .unwrap_or_default();
    let estimate = match level.as_str() {
        "min" => min,
        "low" | "economy" => low,
        "high" | "fast" => high,
        "veryhigh" | "very_high" | "turbo" => very_high,
        "unsafemax" | "unsafe_max" | "ultra" | "max" => unsafe_max,
        _ => medium,
    };

    json!({
        "priorityFeeEstimate": estimate,
        "priorityFeeLevels": {
            "min": min,
            "low": low,
            "medium": medium,
            "high": high,
            "veryHigh": very_high,
            "unsafeMax": unsafe_max,
        },
        "slot": fees.slot,
        "samples": fees.samples,
        "source": fees.source,
    })
}

fn fee_tier_quote_json(micro_lamports_per_cu: u64) -> Value {
    let sol_per_200k = ((micro_lamports_per_cu as f64) * 200.0).round() / 1e12;
    json!({
        "microLamportsPerCu": micro_lamports_per_cu,
        "solPer200kCu": sol_per_200k,
    })
}

fn format_fees_oracle(fees: &NormalizedSvmFees) -> Value {
    let recent: Vec<Value> = fees
        .recent
        .iter()
        .map(|r| {
            json!({
                "slot": r.slot,
                "at": r.at,
                "txs": r.txs,
                "paid": r.paid,
                "min": r.min,
                "p50": r.p50,
                "p75": r.p75,
                "p90": r.p90,
                "p99": r.p99,
                "max": r.max,
            })
        })
        .collect();

    json!({
        "at": fees.at,
        "slot": fees.slot,
        "account": &fees.account,
        "window": fees.window,
        "samples": fees.samples,
        "source": fees.source,
        "tiers": {
            "min": fee_tier_quote_json(fees.tiers.min),
            "economy": fee_tier_quote_json(fees.tiers.economy),
            "standard": fee_tier_quote_json(fees.tiers.standard),
            "fast": fee_tier_quote_json(fees.tiers.fast),
            "turbo": fee_tier_quote_json(fees.tiers.turbo),
            "ultra": fee_tier_quote_json(fees.tiers.ultra),
            "max": fee_tier_quote_json(fees.tiers.max),
        },
        "recent": recent,
    })
}

// ---------------------------------------------------------------------------
// Transaction Wire Decoders, Seed & Bundle Binary Encoders
// ---------------------------------------------------------------------------

fn decode_tx_wire(
    encoded: &str,
    explicit_encoding: Option<&str>,
) -> Result<Vec<u8>, &'static str> {
    let validate_wire_len = |bytes: &[u8]| -> Result<(), &'static str> {
        let is_v1 = bytes.first() == Some(&TX_V1_PREFIX);
        let max_bytes = if is_v1 { MAX_V1_TX_BYTES } else { MAX_TX_BYTES };
        if bytes.is_empty() || bytes.len() > max_bytes {
            return Err(if is_v1 {
                "Version 1 transaction size must be between 1 and 4096 bytes"
            } else {
                "Transaction size must be between 1 and 1232 bytes"
            });
        }
        Ok(())
    };

    let try_b64 = |s: &str| -> Result<Vec<u8>, &'static str> {
        if s.is_empty() || s.len() > 5_600 {
            return Err("Invalid base64 transaction payload");
        }
        let bytes = base64::engine::general_purpose::STANDARD
            .decode(s)
            .map_err(|_| "Invalid base64 transaction payload")?;
        validate_wire_len(&bytes)?;
        Ok(bytes)
    };

    let try_b58 = |s: &str| -> Result<Vec<u8>, &'static str> {
        if s.is_empty() || s.len() > 5_800 {
            return Err("Invalid base58 transaction payload");
        }
        let bytes = bs58::decode(s)
            .into_vec()
            .map_err(|_| "Invalid base58 transaction payload")?;
        validate_wire_len(&bytes)?;
        Ok(bytes)
    };

    match explicit_encoding {
        Some("base64") => try_b64(encoded),
        Some("base58") => try_b58(encoded),
        None => {
            if let Ok(b) = try_b64(encoded) {
                if validate_tx_header(&b) {
                    return Ok(b);
                }
            }
            if let Ok(b) = try_b58(encoded) {
                if validate_tx_header(&b) {
                    return Ok(b);
                }
            }
            Err("Unable to decode Solana transaction (base64 or base58)")
        }
        _ => Err("Unsupported encoding: use \"base64\" or \"base58\""),
    }
}

fn read_compact_u16(buf: &[u8]) -> Option<(usize, usize)> {
    let first = *buf.first()? as usize;
    if first < 0x80 {
        return Some((first, 1));
    }
    let second = *buf.get(1)? as usize;
    if second == 0 {
        return None;
    }
    if second < 0x80 {
        return Some(((first & 0x7f) | (second << 7), 2));
    }
    let third = *buf.get(2)? as usize;
    if third == 0 || third > 0x03 {
        return None;
    }
    Some(((first & 0x7f) | ((second & 0x7f) << 7) | (third << 14), 3))
}

fn validate_tx_header(wire: &[u8]) -> bool {
    if wire.first() == Some(&TX_V1_PREFIX) {
        return parse_v1_transaction(wire).is_some();
    }
    let Some((sig_count, off)) = read_compact_u16(wire) else {
        return false;
    };
    if sig_count == 0 || sig_count > 127 {
        return false;
    }
    let Some(min_len) = sig_count.checked_mul(64).and_then(|n| n.checked_add(off + 4)) else {
        return false;
    };
    wire.len() >= min_len
}

fn extract_first_tx_signature(wire: &[u8]) -> Result<[u8; 64], &'static str> {
    if wire.first() == Some(&TX_V1_PREFIX) {
        let parsed = parse_v1_transaction(wire).ok_or("Malformed SIMD-0385 v1 transaction")?;
        let sig = *parsed
            .signatures
            .first()
            .ok_or("Transaction contains no signatures")?;
        if !sig.iter().any(|&b| b != 0) {
            return Err("Transaction must have a non-zero first signature");
        }
        return Ok(sig);
    }
    let Some((sig_count, off)) = read_compact_u16(wire) else {
        return Err("Malformed Solana transaction signature count");
    };
    if sig_count == 0 || sig_count > 127 {
        return Err("Transaction contains no signatures");
    }
    let Some(min_len) = sig_count.checked_mul(64).and_then(|n| n.checked_add(off + 4)) else {
        return Err("Malformed Solana transaction layout");
    };
    if wire.len() < min_len {
        return Err("Truncated Solana transaction payload");
    }
    let mut sig = [0u8; 64];
    sig.copy_from_slice(&wire[off..off + 64]);
    if !sig.iter().any(|&b| b != 0) {
        return Err("Transaction must have a non-zero first signature");
    }
    Ok(sig)
}

/// Fast, zero-allocation scanner that parses a raw Solana wire transaction (Legacy,
/// Versioned v0, or SIMD-0385 Versioned v1) and returns `true` if any static account key
/// matches one of the 8 official Jito mainnet tip accounts. Fully bounds-checked and
/// panic-free on arbitrary input.
fn tx_contains_jito_tip(tx_bytes: &[u8]) -> bool {
    if tx_bytes.first() == Some(&TX_V1_PREFIX) {
        return parse_v1_transaction(tx_bytes).is_some_and(|parsed| {
            parsed
                .all_keys
                .iter()
                .any(|key| JITO_TIP_PUBKEYS.iter().any(|tip| tip == key))
        });
    }
    let Some((sig_count, sig_off)) = read_compact_u16(tx_bytes) else {
        return false;
    };
    if sig_count == 0 || sig_count > 127 {
        return false;
    }
    let Some(mut pos) = sig_count
        .checked_mul(64)
        .and_then(|n| sig_off.checked_add(n))
    else {
        return false;
    };
    let Some(&first_msg_byte) = tx_bytes.get(pos) else {
        return false;
    };
    if (first_msg_byte & 0x80) != 0 {
        // Versioned message prefix: only v0 (`0x80`) is defined in Solana.
        if (first_msg_byte & 0x7f) != 0 {
            return false;
        }
        pos = match pos.checked_add(1) {
            Some(p) => p,
            None => return false,
        };
    }

    let Some(header_end) = pos.checked_add(3) else {
        return false;
    };
    let Some(header) = tx_bytes.get(pos..header_end) else {
        return false;
    };
    let num_req_sigs = header[0] as usize;
    let num_ro_signed = header[1] as usize;
    let num_ro_unsigned = header[2] as usize;
    if num_req_sigs == 0 || num_req_sigs != sig_count || num_ro_signed >= num_req_sigs {
        return false;
    }
    pos = header_end;

    let Some(rest) = tx_bytes.get(pos..) else {
        return false;
    };
    let Some((key_count, kc_len)) = read_compact_u16(rest) else {
        return false;
    };
    if key_count == 0 {
        return false;
    }
    if num_req_sigs
        .checked_add(num_ro_unsigned)
        .map_or(true, |min_keys| min_keys > key_count)
    {
        return false;
    }
    let Some(keys_start) = pos.checked_add(kc_len) else {
        return false;
    };
    let Some(keys_end) = key_count
        .checked_mul(32)
        .and_then(|bytes| keys_start.checked_add(bytes))
    else {
        return false;
    };
    // Require at least the 32-byte recent blockhash following static account keys.
    if keys_end.checked_add(32).map_or(true, |e| e > tx_bytes.len()) {
        return false;
    }
    let Some(keys_slice) = tx_bytes.get(keys_start..keys_end) else {
        return false;
    };
    for key in keys_slice.chunks_exact(32) {
        if JITO_TIP_PUBKEYS.iter().any(|tip| tip.as_slice() == key) {
            return true;
        }
    }
    false
}

fn encode_binary_seed_batch(slot: u64, records: &[([u8; 32], Option<StoredAccount>)]) -> Vec<u8> {
    let count = records.len().min(MAX_ACCOUNTS_BATCH);
    let mut out = Vec::with_capacity(10 + count * 128);
    out.extend_from_slice(&slot.to_le_bytes());
    out.extend_from_slice(&(count as u16).to_le_bytes());
    for (key, maybe_acct) in records.iter().take(count) {
        out.extend_from_slice(key);
        match maybe_acct {
            None => out.push(0),
            Some(acct) if acct.lamports == 0 => out.push(0),
            Some(acct) => {
                out.push(1);
                out.extend_from_slice(&acct.owner);
                out.extend_from_slice(&acct.lamports.to_le_bytes());
                out.push(u8::from(acct.executable));
                out.extend_from_slice(&(acct.data.len() as u32).to_le_bytes());
                out.extend_from_slice(&acct.data);
            }
        }
    }
    out
}

fn encode_simulate_bundle_payload(wire_txs: &[Vec<u8>]) -> Vec<u8> {
    let count = wire_txs.len().min(255);
    let total: usize = 1 + wire_txs.iter().take(count).map(|t| 4 + t.len()).sum::<usize>();
    let mut out = Vec::with_capacity(total);
    out.push(count as u8);
    for tx in wire_txs.iter().take(count) {
        out.extend_from_slice(&(tx.len() as u32).to_le_bytes());
        out.extend_from_slice(tx);
    }
    out
}

fn collect_missing_and_stale_keys(sim: &Value) -> Vec<String> {
    let mut keys = Vec::new();
    let mut seen = HashSet::new();
    for field in ["missing", "stale"] {
        if let Some(arr) = sim.get(field).and_then(Value::as_array) {
            for item in arr {
                if let Some(s) = item.as_str() {
                    if decode_pubkey(s).is_some() && seen.insert(s.to_string()) {
                        keys.push(s.to_string());
                    }
                }
            }
        }
    }
    keys
}

fn format_svm_simulate_bundle(
    sim: &Value,
    tx_sigs: &[Option<String>],
    want_inner: bool,
) -> Option<Value> {
    let raw_results = sim.get("results")?.as_array()?;
    let slot = json_u64_any(sim, &["slot"]).unwrap_or(0);
    let mut results = Vec::with_capacity(raw_results.len());
    let mut computed_cu: u64 = 0;
    let mut first_err_idx: Option<usize> = None;

    for (idx, item) in raw_results.iter().enumerate() {
        let err_val = item.get("err").cloned().unwrap_or(Value::Null);
        if !err_val.is_null() && first_err_idx.is_none() {
            first_err_idx = Some(idx);
        }
        let logs = item
            .get("logs")
            .cloned()
            .filter(Value::is_array)
            .unwrap_or_else(|| Value::Array(Vec::new()));
        let cu = json_u64_any(item, &["unitsConsumed", "units_consumed"]).unwrap_or(0);
        computed_cu = computed_cu.saturating_add(cu);
        let return_data = item
            .get("returnData")
            .or_else(|| item.get("return_data"))
            .cloned()
            .unwrap_or(Value::Null);
        let inner = if want_inner {
            item.get("innerInstructions")
                .or_else(|| item.get("inner_instructions"))
                .cloned()
                .filter(Value::is_array)
                .unwrap_or_else(|| Value::Array(Vec::new()))
        } else {
            Value::Null
        };

        results.push(json!({
            "err": err_val,
            "logs": logs,
            "unitsConsumed": cu,
            "returnData": return_data,
            "innerInstructions": inner,
        }));
    }

    let failed_index = match sim.get("failedIndex").or_else(|| sim.get("failed_index")) {
        Some(Value::Null) => None,
        Some(v) => v.as_u64().map(|n| n as usize),
        None => first_err_idx,
    };
    let total_cu =
        json_u64_any(sim, &["totalUnitsConsumed", "total_units_consumed"]).unwrap_or(computed_cu);

    let summary = match failed_index {
        None => json!("succeeded"),
        Some(fi) => {
            let tx_err = results
                .get(fi)
                .and_then(|r| r.get("err"))
                .cloned()
                .unwrap_or_else(|| json!("failed"));
            let tx_sig = tx_sigs.get(fi).and_then(|s| s.clone());
            json!({
                "failed": {
                    "error": {
                        "TransactionFailure": [fi, tx_err],
                    },
                    "txSignature": tx_sig,
                }
            })
        }
    };

    Some(json!({
        "context": {
            "apiVersion": "blood-svm",
            "slot": slot,
        },
        "value": {
            "summary": summary,
            "transactionResults": results,
            "totalUnitsConsumed": total_cu,
        }
    }))
}

// ---------------------------------------------------------------------------
// Jito Validation & Error Mapping
// ---------------------------------------------------------------------------

fn is_valid_jito_bundle_id(s: &str) -> bool {
    s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit())
}

fn parse_bundle_id_list(params: &Value) -> Result<Vec<String>, &'static str> {
    let Some(arr) = param_arr_get(params, 0).and_then(Value::as_array) else {
        return Err("params[0] must be an array of 1 to 5 Jito bundle IDs");
    };
    if arr.is_empty() || arr.len() > MAX_BUNDLE_STATUS_IDS {
        return Err("params[0] must be an array of 1 to 5 Jito bundle IDs");
    }
    let mut ids = Vec::with_capacity(arr.len());
    for item in arr {
        let Some(s) = item.as_str() else {
            return Err("Invalid Jito bundle ID");
        };
        if !is_valid_jito_bundle_id(s) {
            return Err("Invalid Jito bundle ID");
        }
        ids.push(s.to_string());
    }
    Ok(ids)
}

fn map_jito_error(err: &anyhow::Error) -> (i64, String) {
    if let Some(rpc_err) = err.downcast_ref::<JitoRpcError>() {
        return (rpc_err.code, rpc_err.message.clone());
    }
    let msg = err.to_string();
    let lower = msg.to_ascii_lowercase();
    let code = if lower.contains("requires at least")
        || lower.contains("requires a non-empty")
        || lower.contains("accepts at most")
        || lower.contains("unsupported jito transaction encoding")
    {
        ERR_INVALID_PARAMS
    } else if lower.contains("-32097")
        || lower.contains("http 429")
        || lower.contains("rate limit")
        || lower.contains("too many requests")
    {
        -32097
    } else {
        ERR_SEND_ERROR
    };
    (code, msg)
}

fn sanitize_error_message(raw: &str) -> String {
    let cleaned: String = raw
        .chars()
        .map(|c| if c.is_control() { ' ' } else { c })
        .collect();
    let trimmed = cleaned.trim();
    if trimmed.is_empty() {
        "RPC request failed".to_string()
    } else {
        trimmed.chars().take(240).collect()
    }
}

// ---------------------------------------------------------------------------
// DAS Asset & Owner Helpers
// ---------------------------------------------------------------------------

fn extract_address_param(params: &Value, keys: &[&str]) -> Option<String> {
    if let Some(arr) = params.as_array() {
        let first = arr.first()?;
        if let Some(s) = first.as_str() {
            return decode_pubkey(s).map(|_| s.to_string());
        }
        if let Some(obj) = first.as_object() {
            for key in keys {
                if let Some(s) = obj.get(*key).and_then(Value::as_str) {
                    if decode_pubkey(s).is_some() {
                        return Some(s.to_string());
                    }
                }
            }
        }
        return None;
    }
    if let Some(obj) = params.as_object() {
        for key in keys {
            if let Some(s) = obj.get(*key).and_then(Value::as_str) {
                if decode_pubkey(s).is_some() {
                    return Some(s.to_string());
                }
            }
        }
    }
    None
}

fn short_addr(addr: &str) -> String {
    if addr.len() <= 8 {
        addr.to_string()
    } else {
        format!("{}...{}", &addr[..4], &addr[addr.len() - 4..])
    }
}

fn format_das_asset_json(
    mint_str: &str,
    svm: Option<&Value>,
    db_mint: Option<&ParsedSplMint>,
) -> Value {
    let decimals = db_mint
        .map(|m| m.decimals)
        .or_else(|| svm.and_then(|v| json_u64_any(v, &["decimals"])).map(|d| d.min(18) as u8))
        .unwrap_or(6);

    let token_program = db_mint
        .map(|m| encode_pubkey(&m.token_program))
        .or_else(|| {
            svm.and_then(|v| {
                v.get("tokenProgram")
                    .or_else(|| v.get("token_program"))
                    .and_then(Value::as_str)
                    .filter(|s| decode_pubkey(s).is_some())
                    .map(ToString::to_string)
            })
        })
        .unwrap_or_else(|| encode_pubkey(&SPL_TOKEN_PROGRAM_ID));

    let mint_authority = db_mint
        .and_then(|m| m.mint_authority.as_ref().map(encode_pubkey))
        .or_else(|| {
            svm.and_then(|v| {
                v.get("mintAuthority")
                    .or_else(|| v.get("mint_authority"))
                    .and_then(Value::as_str)
                    .filter(|s| decode_pubkey(s).is_some())
                    .map(ToString::to_string)
            })
        });

    let freeze_authority = db_mint
        .and_then(|m| m.freeze_authority.as_ref().map(encode_pubkey))
        .or_else(|| {
            svm.and_then(|v| {
                v.get("freezeAuthority")
                    .or_else(|| v.get("freeze_authority"))
                    .and_then(Value::as_str)
                    .filter(|s| decode_pubkey(s).is_some())
                    .map(ToString::to_string)
            })
        });

    let supply_f64 = db_mint
        .map(|m| (m.supply as f64) / 10f64.powi(i32::from(m.decimals)))
        .or_else(|| svm.and_then(|v| json_f64_any(v, &["supply"])));

    let symbol = svm
        .and_then(|v| v.get("symbol").and_then(Value::as_str))
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string)
        .unwrap_or_else(|| short_addr(mint_str));

    let name = svm
        .and_then(|v| v.get("name").and_then(Value::as_str))
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string)
        .unwrap_or_else(|| symbol.clone());

    let uri = svm
        .and_then(|v| v.get("uri").and_then(Value::as_str))
        .unwrap_or("");
    let creator = svm
        .and_then(|v| v.get("creator").and_then(Value::as_str))
        .filter(|s| decode_pubkey(s).is_some())
        .map(ToString::to_string);
    let price_usd = svm.and_then(|v| json_f64_any(v, &["priceUsd", "price_usd"]));
    let mcap_usd = svm.and_then(|v| json_f64_any(v, &["marketCapUsd", "market_cap_usd"]));
    let holders = svm.and_then(|v| json_u64_any(v, &["holders"]));

    let mut authorities = Vec::new();
    if let Some(ref ma) = mint_authority {
        authorities.push(json!({ "address": ma, "scopes": ["full"] }));
    } else if let Some(ref cr) = creator {
        authorities.push(json!({ "address": cr, "scopes": ["metadata"] }));
    }

    let creators = match creator {
        Some(ref cr) => vec![json!({ "address": cr, "share": 100, "verified": true })],
        None => Vec::new(),
    };

    let mut token_info = Map::new();
    token_info.insert("symbol".to_string(), json!(&symbol));
    if let Some(sup) = supply_f64 {
        token_info.insert("supply".to_string(), json!(sup));
    }
    token_info.insert("decimals".to_string(), json!(decimals));
    token_info.insert("token_program".to_string(), json!(token_program));
    if let Some(ref ma) = mint_authority {
        token_info.insert("mint_authority".to_string(), json!(ma));
    }
    if let Some(ref fa) = freeze_authority {
        token_info.insert("freeze_authority".to_string(), json!(fa));
    }
    if let Some(price) = price_usd {
        token_info.insert(
            "price_info".to_string(),
            json!({
                "price_per_token": price,
                "currency": "USDC",
            }),
        );
    }

    let is_mutable = mint_authority.is_some();

    json!({
        "interface": "FungibleToken",
        "id": mint_str,
        "content": {
            "$schema": "https://schema.metaplex.com/nft1.0.json",
            "json_uri": uri,
            "files": [],
            "metadata": {
                "name": name,
                "symbol": symbol,
                "description": "",
                "token_standard": "Fungible",
            },
            "links": {},
        },
        "authorities": authorities,
        "compression": {
            "eligible": false,
            "compressed": false,
            "data_hash": "",
            "creator_hash": "",
            "asset_hash": "",
            "tree": "",
            "seq": 0,
            "leaf_id": 0,
        },
        "grouping": [],
        "royalty": {
            "royalty_model": "creators",
            "target": Value::Null,
            "percent": 0,
            "basis_points": 0,
            "primary_sale_happened": false,
            "locked": false,
        },
        "creators": creators,
        "ownership": {
            "frozen": false,
            "delegated": false,
            "delegate": Value::Null,
            "ownership_model": "token",
            "owner": "",
        },
        "supply": Value::Null,
        "mutable": is_mutable,
        "burnt": false,
        "token_info": Value::Object(token_info),
        "blood_forensics": {
            "market_cap_usd": mcap_usd,
            "holders": holders,
            "creator": creator,
            "mint_authority": mint_authority,
            "freeze_authority": freeze_authority,
        }
    })
}

fn format_das_assets_by_owner_json(
    owner_str: &str,
    svm: Option<&Value>,
    db_entries: &[crate::types::OwnerTokenEntry],
    mint_decimals: &HashMap<[u8; 32], u8>,
    page: usize,
    limit: usize,
) -> Value {
    struct MergedHolding {
        mint: String,
        name: String,
        symbol: String,
        amount: u64,
        decimals: u8,
        token_program: String,
        ata: String,
        price_usd: Option<f64>,
        value_usd: Option<f64>,
    }

    let spl_str = encode_pubkey(&SPL_TOKEN_PROGRAM_ID);
    let t22_str = encode_pubkey(&TOKEN_2022_PROGRAM_ID);

    // Index SVM metadata/prices by mint so RocksDB holdings inherit live symbol/name/price.
    let mut svm_meta: HashMap<String, (String, String, Option<f64>, Option<f64>, Option<u8>)> =
        HashMap::new();
    let mut svm_only: Vec<MergedHolding> = Vec::new();

    if let Some(raw) = svm {
        if let Some(list) = raw
            .get("tokens")
            .or_else(|| raw.get("items"))
            .and_then(Value::as_array)
        {
            for item in list {
                let Some(mint) = item
                    .get("mint")
                    .or_else(|| item.get("id"))
                    .and_then(Value::as_str)
                    .filter(|s| decode_pubkey(s).is_some())
                else {
                    continue;
                };
                let symbol = item
                    .get("symbol")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(ToString::to_string)
                    .unwrap_or_else(|| short_addr(mint));
                let name = item
                    .get("name")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(ToString::to_string)
                    .unwrap_or_else(|| symbol.clone());
                let price_usd = json_f64_any(item, &["priceUsd", "price_usd"]);
                let value_usd = json_f64_any(item, &["valueUsd", "value_usd"]);
                let dec = json_u64_any(item, &["decimals"]).map(|d| d.min(18) as u8);
                svm_meta.insert(
                    mint.to_string(),
                    (name.clone(), symbol.clone(), price_usd, value_usd, dec),
                );

                let amount: u64 = item
                    .get("amountRaw")
                    .or_else(|| item.get("amount"))
                    .and_then(|v| {
                        v.as_str()
                            .and_then(|s| s.parse::<u64>().ok())
                            .or_else(|| v.as_u64())
                    })
                    .unwrap_or(0);
                let token_program = item
                    .get("tokenProgram")
                    .or_else(|| item.get("token_program"))
                    .and_then(Value::as_str)
                    .filter(|s| *s == t22_str)
                    .map(ToString::to_string)
                    .unwrap_or_else(|| spl_str.clone());
                let ata = item
                    .get("pubkey")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
                svm_only.push(MergedHolding {
                    mint: mint.to_string(),
                    name,
                    symbol,
                    amount,
                    decimals: dec.unwrap_or(6),
                    token_program,
                    ata,
                    price_usd,
                    value_usd,
                });
            }
        }
    }

    let mut holdings: Vec<MergedHolding> = Vec::new();
    let mut seen_mints: HashSet<String> = HashSet::new();

    for entry in db_entries {
        if entry.amount == 0 {
            continue;
        }
        let mint_str = encode_pubkey(&entry.mint);
        seen_mints.insert(mint_str.clone());
        let (name, symbol, price_usd, value_usd, svm_dec) = svm_meta
            .get(&mint_str)
            .cloned()
            .unwrap_or_else(|| (short_addr(&mint_str), short_addr(&mint_str), None, None, None));
        let decimals = mint_decimals
            .get(&entry.mint)
            .copied()
            .or(svm_dec)
            .unwrap_or(0);
        let token_program = if entry.program == TOKEN_PROGRAM_TAG_2022 {
            t22_str.clone()
        } else {
            spl_str.clone()
        };
        holdings.push(MergedHolding {
            mint: mint_str,
            name,
            symbol,
            amount: entry.amount,
            decimals,
            token_program,
            ata: encode_pubkey(&entry.token_account),
            price_usd,
            value_usd,
        });
    }

    for extra in svm_only {
        if extra.amount > 0 && seen_mints.insert(extra.mint.clone()) {
            holdings.push(extra);
        }
    }

    let total = holdings.len();
    let start = page.saturating_sub(1).saturating_mul(limit);
    let items: Vec<Value> = holdings
        .into_iter()
        .skip(start)
        .take(limit)
        .map(|h| {
            let mut token_info = Map::new();
            token_info.insert("symbol".to_string(), json!(&h.symbol));
            token_info.insert("balance".to_string(), json!(h.amount));
            token_info.insert("decimals".to_string(), json!(h.decimals));
            token_info.insert("token_program".to_string(), json!(h.token_program));
            if !h.ata.is_empty() {
                token_info.insert("associated_token_address".to_string(), json!(h.ata));
            }
            if let Some(price) = h.price_usd {
                let mut pi = Map::new();
                pi.insert("price_per_token".to_string(), json!(price));
                if let Some(val) = h.value_usd {
                    pi.insert("total_price".to_string(), json!(val));
                }
                pi.insert("currency".to_string(), json!("USDC"));
                token_info.insert("price_info".to_string(), Value::Object(pi));
            }

            json!({
                "interface": "FungibleToken",
                "id": h.mint,
                "content": {
                    "$schema": "https://schema.metaplex.com/nft1.0.json",
                    "json_uri": "",
                    "files": [],
                    "metadata": {
                        "name": h.name,
                        "symbol": h.symbol,
                        "description": "",
                        "token_standard": "Fungible",
                    },
                    "links": {},
                },
                "authorities": [],
                "compression": {
                    "eligible": false,
                    "compressed": false,
                    "data_hash": "",
                    "creator_hash": "",
                    "asset_hash": "",
                    "tree": "",
                    "seq": 0,
                    "leaf_id": 0,
                },
                "grouping": [],
                "royalty": {
                    "royalty_model": "creators",
                    "target": Value::Null,
                    "percent": 0,
                    "basis_points": 0,
                    "primary_sale_happened": false,
                    "locked": false,
                },
                "creators": [],
                "ownership": {
                    "frozen": false,
                    "delegated": false,
                    "delegate": Value::Null,
                    "ownership_model": "token",
                    "owner": owner_str,
                },
                "supply": Value::Null,
                "mutable": false,
                "burnt": false,
                "token_info": Value::Object(token_info),
            })
        })
        .collect();

    json!({
        "total": total,
        "limit": limit,
        "page": page,
        "items": items,
    })
}

// ---------------------------------------------------------------------------
// Unit Tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use crate::jito::JitoConfig;
    use crate::types::{StoredBlock, StoredTx};
    use axum::extract::Path;
    use axum::routing::{get, post};
    use axum::{Json, Router};
    use std::sync::atomic::{AtomicUsize, Ordering};
    use tempfile::tempdir;
    use tokio::net::TcpListener;

    struct MockNodeCounters {
        live_hits: AtomicUsize,
        blockhash_hits: AtomicUsize,
        send_hits: AtomicUsize,
        sim_fail_next: Mutex<bool>,
        last_send_key: Mutex<Option<String>>,
        last_sent_wire: Mutex<Vec<u8>>,
    }

    impl MockNodeCounters {
        fn new() -> Self {
            Self {
                live_hits: AtomicUsize::new(0),
                blockhash_hits: AtomicUsize::new(0),
                send_hits: AtomicUsize::new(0),
                sim_fail_next: Mutex::new(false),
                last_send_key: Mutex::new(None),
                last_sent_wire: Mutex::new(Vec::new()),
            }
        }
    }

    async fn spawn_mock_node(
        expected_send_key: &str,
        sent_sig_hit: String,
        svm_sig_hit: String,
    ) -> (String, Arc<MockNodeCounters>) {
        let counters = Arc::new(MockNodeCounters::new());
        let expected_key = expected_send_key.to_string();

        let c_live = Arc::clone(&counters);
        let c_bh = Arc::clone(&counters);
        let c_send = Arc::clone(&counters);
        let c_sim = Arc::clone(&counters);
        let key_bh = expected_key.clone();
        let key_send = expected_key.clone();

        let router = Router::new()
            .route(
                "/live",
                get(move || {
                    let c = Arc::clone(&c_live);
                    async move {
                        c.live_hits.fetch_add(1, Ordering::SeqCst);
                        Json(json!({
                            "slot": 320_000_500u64,
                            "blockHeight": 298_000_123u64,
                            "passed": 1200,
                            "missed": 4,
                            "nodes": 1450
                        }))
                    }
                }),
            )
            .route(
                "/blockhash",
                get(move |headers: HeaderMap| {
                    let c = Arc::clone(&c_bh);
                    let expected = key_bh.clone();
                    async move {
                        c.blockhash_hits.fetch_add(1, Ordering::SeqCst);
                        let provided = headers
                            .get("x-send-key")
                            .and_then(|v| v.to_str().ok())
                            .unwrap_or("");
                        if !expected.is_empty() && provided != expected {
                            return (StatusCode::FORBIDDEN, Json(json!({ "error": "forbidden" })));
                        }
                        (
                            StatusCode::OK,
                            Json(json!({
                                "slot": 320_000_500u64,
                                "blockhash": encode_pubkey(&[0x55u8; 32]),
                                "left": 142u64,
                                "valid_until_slot": 320_000_642u64
                            })),
                        )
                    }
                }),
            )
            .route(
                "/blockhash/:hash",
                get(move |Path(hash): Path<String>| async move {
                    let valid = hash == encode_pubkey(&[0x55u8; 32]);
                    Json(json!({
                        "valid": valid,
                        "slot": 320_000_501u64,
                        "left": if valid { 140 } else { 0 }
                    }))
                }),
            )
            .route(
                "/send",
                post(move |headers: HeaderMap, body: Bytes| {
                    let c = Arc::clone(&c_send);
                    let expected = key_send.clone();
                    async move {
                        c.send_hits.fetch_add(1, Ordering::SeqCst);
                        let provided = headers
                            .get("x-send-key")
                            .and_then(|v| v.to_str().ok())
                            .map(ToString::to_string);
                        *c.last_send_key.lock().unwrap() = provided.clone();
                        if !expected.is_empty() && provided.as_deref() != Some(expected.as_str()) {
                            return (StatusCode::FORBIDDEN, Json(json!({ "ok": false })));
                        }
                        *c.last_sent_wire.lock().unwrap() = body.to_vec();
                        (StatusCode::OK, Json(json!({ "ok": true })))
                    }
                }),
            )
            .route(
                "/sent/:sig",
                get(move |Path(sig): Path<String>| {
                    let hit = sent_sig_hit.clone();
                    async move {
                        if sig == hit {
                            (StatusCode::OK, Json(json!({ "slot": 320_000_510u64 })))
                        } else {
                            (StatusCode::NOT_FOUND, Json(json!({ "found": false })))
                        }
                    }
                }),
            )
            .route(
                "/market/rpc/epoch",
                get(|| async {
                    Json(json!({
                        "slot": 320_000_500u64,
                        "blockHeight": 298_000_123u64,
                        "epoch": 740u64,
                        "slotIndex": 320_500u64,
                        "slotsInEpoch": 432_000u64,
                        "transactionCount": 98_765_432_100u64,
                        "anchored": true
                    }))
                }),
            )
            .route(
                "/market/rpc/fees",
                get(|| async {
                    Json(json!({
                        "at": 1_750_000_000_000u64,
                        "slot": 320_000_500u64,
                        "window": 2,
                        "samples": 48,
                        "tiers": {
                            "min": 1000,
                            "economy": 5000,
                            "standard": 25000,
                            "fast": 80000,
                            "turbo": 200000,
                            "ultra": 500000,
                            "max": 900000
                        },
                        "recent": [
                            { "slot": 320_000_499u64, "at": 1_750_000_000u64, "txs": 100, "paid": 24, "min": 1000, "p50": 20000, "p75": 70000, "p90": 180000, "p99": 450000, "max": 800000 },
                            { "slot": 320_000_500u64, "at": 1_750_000_001u64, "txs": 110, "paid": 24, "min": 2000, "p50": 30000, "p75": 90000, "p90": 220000, "p99": 550000, "max": 900000 }
                        ]
                    }))
                }),
            )
            .route(
                "/market/rpc/fees/:pk",
                get(|Path(pk): Path<String>| async move {
                    Json(json!({
                        "slot": 320_000_500u64,
                        "account": pk,
                        "window": 1,
                        "samples": 12,
                        "tiers": {
                            "min": 5000,
                            "economy": 10000,
                            "standard": 50000,
                            "fast": 120000,
                            "turbo": 350000,
                            "ultra": 750000,
                            "max": 1000000
                        },
                        "recent": [
                            { "slot": 320_000_500u64, "txs": 40, "paid": 12, "min": 5000, "p50": 50000, "p75": 120000, "p90": 350000, "p99": 750000, "max": 1000000 }
                        ]
                    }))
                }),
            )
            .route(
                "/market/rpc/balance/:pk",
                get(|Path(_pk): Path<String>| async move {
                    Json(json!({
                        "slot": 320_000_505u64,
                        "known": true,
                        "sure": true,
                        "stale": false,
                        "lamports": 4_200_000_000u64
                    }))
                }),
            )
            .route(
                "/market/rpc/statuses",
                post(move |body: Bytes| {
                    let hit = svm_sig_hit.clone();
                    async move {
                        let text = std::str::from_utf8(&body).unwrap_or("");
                        let statuses: Vec<Value> = text
                            .lines()
                            .map(|line| {
                                if line == hit {
                                    json!({ "found": true, "slot": 320_000_508u64, "ok": true })
                                } else {
                                    json!({ "found": false })
                                }
                            })
                            .collect();
                        Json(json!({
                            "slot": 320_000_508u64,
                            "statuses": statuses
                        }))
                    }
                }),
            )
            .route(
                "/market/rpc/simulate",
                post(move |_body: Bytes| {
                    let c = Arc::clone(&c_sim);
                    async move {
                        let fail = *c.sim_fail_next.lock().unwrap();
                        if fail {
                            Json(json!({
                                "slot": 320_000_500u64,
                                "sure": true,
                                "err": { "InstructionError": [0, "InsufficientFunds"] },
                                "logs": ["Program 11111111111111111111111111111111 invoke [1]", "Program failed"],
                                "unitsConsumed": 1500,
                                "loadedAccountsDataSize": 1024,
                                "returnData": null,
                                "innerInstructions": []
                            }))
                        } else {
                            Json(json!({
                                "slot": 320_000_500u64,
                                "sure": true,
                                "err": null,
                                "logs": ["Program 11111111111111111111111111111111 success"],
                                "unitsConsumed": 450,
                                "loadedAccountsDataSize": 512,
                                "returnData": null,
                                "innerInstructions": []
                            }))
                        }
                    }
                }),
            )
            .route(
                "/market/rpc/simulate-bundle",
                post(|body: Bytes| async move {
                    let count = body.first().copied().unwrap_or(0) as usize;
                    let results: Vec<Value> = (0..count)
                        .map(|_| {
                            json!({
                                "err": null,
                                "logs": ["ok"],
                                "unitsConsumed": 500,
                                "loadedAccountsDataSize": 256,
                                "returnData": null,
                                "innerInstructions": []
                            })
                        })
                        .collect();
                    Json(json!({
                        "slot": 320_000_500u64,
                        "sure": true,
                        "totalUnitsConsumed": (count as u64) * 500,
                        "failedIndex": null,
                        "results": results
                    }))
                }),
            )
            .route(
                "/market/das/asset/:id",
                get(|Path(id): Path<String>| async move {
                    Json(json!({
                        "found": true,
                        "id": id,
                        "name": "Blood Token",
                        "symbol": "BLOOD",
                        "uri": "https://example.invalid/blood.json",
                        "decimals": 6,
                        "priceUsd": 0.042,
                        "marketCapUsd": 42_000_000.0,
                        "holders": 12345
                    }))
                }),
            )
            .route(
                "/market/das/owner/:owner",
                get(|Path(owner): Path<String>| async move {
                    Json(json!({
                        "slot": 320_000_500u64,
                        "owner": owner,
                        "tokens": []
                    }))
                }),
            )
            .route(
                "/market/explorer/overview",
                get(|| async {
                    Json(json!({
                        "slot": 320_000_500u64,
                        "svmReady": true,
                        "svmCoins": 50000
                    }))
                }),
            )
            .route(
                "/market/explorer/address/:addr",
                get(|Path(addr): Path<String>| async move {
                    Json(json!({
                        "address": &addr,
                        "label": "Whale",
                        "labelKind": "exchange",
                        "fundingChain": [{ "wallet": &addr, "funder": encode_pubkey(&[0x77u8; 32]), "sol": 10.5 }],
                        "fundedChildren": [],
                        "terminals": [{ "code": 1, "count": 15, "maskedCount": 2 }],
                        "maskEvents": [{ "real": 1, "decoy": 2, "maskKind": 1, "count": 2 }]
                    }))
                }),
            );

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            let _ = axum::serve(listener, router).await;
        });
        (format!("http://{addr}"), counters)
    }

    async fn read_response_json(resp: Response) -> (StatusCode, HeaderMap, Value) {
        let status = resp.status();
        let headers = resp.headers().clone();
        let bytes = axum::body::to_bytes(resp.into_body(), 16 * 1024 * 1024)
            .await
            .unwrap();
        let val: Value = if bytes.is_empty() {
            Value::Null
        } else {
            serde_json::from_slice(&bytes).unwrap()
        };
        (status, headers, val)
    }

    fn build_minimal_signed_tx(sig_byte: u8) -> (Vec<u8>, String) {
        let mut wire = Vec::new();
        wire.push(1); // 1 signature
        let sig = [sig_byte; 64];
        wire.extend_from_slice(&sig);
        // Legacy message header: 1 req sig, 0 ro signed, 1 ro unsigned
        wire.push(1);
        wire.push(0);
        wire.push(1);
        // 2 static account keys: payer + SystemProgram
        wire.push(2);
        wire.extend_from_slice(&[0x99u8; 32]);
        wire.extend_from_slice(&SYSTEM_PROGRAM_ID);
        // Recent blockhash
        wire.extend_from_slice(&[0x55u8; 32]);
        // 0 instructions
        wire.push(0);
        (wire, encode_signature(&sig))
    }

    fn make_mint_data(decimals: u8, supply: u64, mint_auth: Option<[u8; 32]>) -> Vec<u8> {
        let mut data = vec![0u8; 82];
        if let Some(auth) = mint_auth {
            data[0..4].copy_from_slice(&1u32.to_le_bytes());
            data[4..36].copy_from_slice(&auth);
        }
        data[36..44].copy_from_slice(&supply.to_le_bytes());
        data[44] = decimals;
        data[45] = 1; // is_initialized
        data
    }

    fn make_token_account_data(mint: [u8; 32], owner: [u8; 32], amount: u64) -> Vec<u8> {
        let mut data = vec![0u8; 165];
        data[0..32].copy_from_slice(&mint);
        data[32..64].copy_from_slice(&owner);
        data[64..72].copy_from_slice(&amount.to_le_bytes());
        data[108] = 1; // Initialized
        data
    }

    fn build_engine(
        node_url: String,
        send_key: &str,
    ) -> (RpcEngine, Arc<StateDb>, tempfile::TempDir) {
        let dir = tempdir().unwrap();
        let db = Arc::new(StateDb::open(dir.path(), 32).unwrap());
        let jito = Arc::new(JitoRelay::new(JitoConfig::default()).unwrap());
        let schedule = Arc::new(ScheduleManager::new());
        let engine = RpcEngine::new(
            Arc::clone(&db),
            jito,
            schedule,
            node_url,
            send_key.to_string(),
        );
        (engine, db, dir)
    }

    #[tokio::test]
    async fn options_and_get_capability_headers_and_body() {
        let (engine, _db, _dir) = build_engine(String::new(), "");

        let opt_resp = handle_rpc_options().await;
        assert_eq!(opt_resp.status(), StatusCode::NO_CONTENT);
        assert_eq!(
            opt_resp.headers().get("access-control-allow-origin").unwrap(),
            "*"
        );
        assert_eq!(
            opt_resp.headers().get("access-control-max-age").unwrap(),
            "86400"
        );
        let opt_allow_headers = opt_resp
            .headers()
            .get("access-control-allow-headers")
            .unwrap()
            .to_str()
            .unwrap();
        assert!(opt_allow_headers.contains("x-blood-bypass-cache"));
        assert!(opt_allow_headers.contains("x-blood-after-write"));
        let opt_expose_headers = opt_resp
            .headers()
            .get("access-control-expose-headers")
            .unwrap()
            .to_str()
            .unwrap();
        assert!(opt_expose_headers.contains("X-Blood-Edge-Cache"));
        assert!(opt_expose_headers.contains("X-Blood-Write-Ts"));
        assert_eq!(opt_resp.headers().get("x-blood-rpc-calls").unwrap(), "0");

        let get_resp = engine.handle_get().await;
        let (status, headers, body) = read_response_json(get_resp).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(headers.get("cache-control").unwrap(), "public, max-age=60");
        let get_allow_headers = headers
            .get("access-control-allow-headers")
            .unwrap()
            .to_str()
            .unwrap();
        assert!(get_allow_headers.contains("x-blood-bypass-cache"));
        assert!(get_allow_headers.contains("x-blood-after-write"));
        let get_expose_headers = headers
            .get("access-control-expose-headers")
            .unwrap()
            .to_str()
            .unwrap();
        assert!(get_expose_headers.contains("X-Blood-Edge-Colo"));
        assert_eq!(headers.get("x-blood-rpc-calls").unwrap(), "0");
        assert_eq!(body["ok"], true);
        assert_eq!(body["service"], "blood-rpc");
        assert_eq!(body["endpoint"], "https://rpc.bloodclient.app");
        assert_eq!(body["websocket"], "wss://rpc.bloodclient.app");
        assert_eq!(body["zeroRpc"], true);
        assert!(body["methods"].as_array().unwrap().len() >= 30);
        assert!(body["methods"]
            .as_array()
            .unwrap()
            .iter()
            .any(|m| m == "blood_getLive"));
        assert_eq!(body["wsSubscriptions"].as_array().unwrap().len(), 7);
        assert!(body["wsSubscriptions"]
            .as_array()
            .unwrap()
            .iter()
            .any(|s| s == "bloodStateSubscribe"));
    }

    #[tokio::test]
    async fn health_version_slot_epoch_and_blockhash_cached() {
        let (mock_url, counters) = spawn_mock_node("secret-key", String::new(), String::new()).await;
        let (engine, _db, _dir) = build_engine(mock_url, "secret-key");
        let headers = HeaderMap::new();

        // Batch of 5 hot methods
        let payload = serde_json::to_vec(&json!([
            { "jsonrpc": "2.0", "id": 1, "method": "getHealth" },
            { "jsonrpc": "2.0", "id": 2, "method": "getVersion" },
            { "jsonrpc": "2.0", "id": 3, "method": "getSlot" },
            { "jsonrpc": "2.0", "id": 4, "method": "getEpochInfo" },
            { "jsonrpc": "2.0", "id": 5, "method": "getLatestBlockhash" }
        ]))
        .unwrap();

        let (status, resp_headers, body) =
            read_response_json(engine.handle_post(&headers, Bytes::from(payload)).await).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(resp_headers.get("x-blood-rpc-calls").unwrap(), "0");
        assert_eq!(resp_headers.get("cache-control").unwrap(), "no-store");

        let arr = body.as_array().unwrap();
        assert_eq!(arr.len(), 5);
        assert_eq!(arr[0]["result"], "ok");
        assert_eq!(arr[1]["result"]["blood-svm"], true);
        assert_eq!(arr[2]["result"], 320_000_500u64);
        assert_eq!(arr[3]["result"]["epoch"], 740u64);
        assert_eq!(arr[3]["result"]["blockHeight"], 298_000_123u64);
        assert_eq!(
            arr[4]["result"]["value"]["blockhash"],
            encode_pubkey(&[0x55u8; 32])
        );
        // Anchored epoch blockHeight (298_000_123) + left (142) = 298_000_265
        assert_eq!(
            arr[4]["result"]["value"]["lastValidBlockHeight"],
            298_000_265u64
        );

        // Second call within 250ms TTL must hit in-memory cache (no extra /live or /blockhash fetches).
        let live_before = counters.live_hits.load(Ordering::SeqCst);
        let bh_before = counters.blockhash_hits.load(Ordering::SeqCst);

        let second = serde_json::to_vec(&json!([
            { "jsonrpc": "2.0", "id": 6, "method": "getSlot" },
            { "jsonrpc": "2.0", "id": 7, "method": "getLatestBlockhash" }
        ]))
        .unwrap();
        let (_, _, body2) =
            read_response_json(engine.handle_post(&headers, Bytes::from(second)).await).await;
        assert_eq!(body2[0]["result"], 320_000_500u64);
        assert_eq!(
            body2[1]["result"]["value"]["blockhash"],
            encode_pubkey(&[0x55u8; 32])
        );
        assert_eq!(counters.live_hits.load(Ordering::SeqCst), live_before);
        assert_eq!(counters.blockhash_hits.load(Ordering::SeqCst), bh_before);

        // isBlockhashValid
        let valid_req = serde_json::to_vec(&json!({
            "jsonrpc": "2.0",
            "id": 8,
            "method": "isBlockhashValid",
            "params": [encode_pubkey(&[0x55u8; 32])]
        }))
        .unwrap();
        let (_, _, valid_res) =
            read_response_json(engine.handle_post(&headers, Bytes::from(valid_req)).await).await;
        assert_eq!(valid_res["result"]["value"], true);
    }

    #[tokio::test]
    async fn rocksdb_balance_and_account_info_encodings_and_slice() {
        let (engine, db, _dir) = build_engine(String::new(), "");
        let headers = HeaderMap::new();

        let wallet = [0x11u8; 32];
        let absent = [0x12u8; 32];
        let mint = [0x21u8; 32];
        let mint_auth = [0x22u8; 32];
        let tok_acct = [0x31u8; 32];

        let mint_data = make_mint_data(6, 1_000_000_000_000, Some(mint_auth));
        let tok_data = make_token_account_data(mint, wallet, 12_345_678);

        db.put_accounts_batch(&[
            (
                wallet,
                StoredAccount {
                    slot: 310_000_000,
                    lamports: 5_500_000_000,
                    owner: SYSTEM_PROGRAM_ID,
                    executable: false,
                    rent_epoch: 0,
                    sure: true,
                    stale: false,
                    data: vec![1, 2, 3, 4, 5, 6, 7, 8],
                },
            ),
            (
                mint,
                StoredAccount {
                    slot: 310_000_001,
                    lamports: 1_461_600,
                    owner: SPL_TOKEN_PROGRAM_ID,
                    executable: false,
                    rent_epoch: 0,
                    sure: true,
                    stale: false,
                    data: mint_data,
                },
            ),
            (
                tok_acct,
                StoredAccount {
                    slot: 310_000_002,
                    lamports: 2_039_280,
                    owner: SPL_TOKEN_PROGRAM_ID,
                    executable: false,
                    rent_epoch: 0,
                    sure: true,
                    stale: false,
                    data: tok_data.clone(),
                },
            ),
        ])
        .unwrap();
        db.set_snapshot_ready(310_000_005).unwrap();

        // getBalance existing & absent (snapshot ready => 0)
        let req = serde_json::to_vec(&json!([
            { "jsonrpc": "2.0", "id": 1, "method": "getBalance", "params": [encode_pubkey(&wallet)] },
            { "jsonrpc": "2.0", "id": 2, "method": "getBalance", "params": [encode_pubkey(&absent)] }
        ]))
        .unwrap();
        let (_, resp_headers, body) =
            read_response_json(engine.handle_post(&headers, Bytes::from(req)).await).await;
        assert_eq!(resp_headers.get("x-blood-source").unwrap(), "blood-state");
        assert_eq!(body[0]["result"]["value"], 5_500_000_000u64);
        assert_eq!(body[0]["result"]["context"]["apiVersion"], "2.2.0");
        assert_eq!(body[1]["result"]["value"], 0u64);

        // getAccountInfo: base64 + dataSlice
        let req_slice = serde_json::to_vec(&json!({
            "jsonrpc": "2.0",
            "id": 3,
            "method": "getAccountInfo",
            "params": [encode_pubkey(&wallet), { "encoding": "base64", "dataSlice": { "offset": 2, "length": 4 } }]
        }))
        .unwrap();
        let (_, _, res_slice) =
            read_response_json(engine.handle_post(&headers, Bytes::from(req_slice)).await).await;
        assert_eq!(res_slice["result"]["value"]["space"], 8);
        assert_eq!(
            res_slice["result"]["value"]["data"][0],
            base64::engine::general_purpose::STANDARD.encode([3u8, 4, 5, 6])
        );
        assert_eq!(res_slice["result"]["value"]["data"][1], "base64");

        // getAccountInfo: base64+zstd roundtrip
        let req_zstd = serde_json::to_vec(&json!({
            "jsonrpc": "2.0",
            "id": 4,
            "method": "getAccountInfo",
            "params": [encode_pubkey(&tok_acct), { "encoding": "base64+zstd" }]
        }))
        .unwrap();
        let (_, _, res_zstd) =
            read_response_json(engine.handle_post(&headers, Bytes::from(req_zstd)).await).await;
        assert_eq!(res_zstd["result"]["value"]["data"][1], "base64+zstd");
        let comp = base64::engine::general_purpose::STANDARD
            .decode(res_zstd["result"]["value"]["data"][0].as_str().unwrap())
            .unwrap();
        let decomp = zstd::decode_all(comp.as_slice()).unwrap();
        assert_eq!(decomp, tok_data);

        // getAccountInfo: base58 succeeds for <= 128B and rejects > 128B with -32602
        let req_b58_ok = serde_json::to_vec(&json!({
            "jsonrpc": "2.0",
            "id": 5,
            "method": "getAccountInfo",
            "params": [encode_pubkey(&wallet), { "encoding": "base58" }]
        }))
        .unwrap();
        let (_, _, res_b58_ok) =
            read_response_json(engine.handle_post(&headers, Bytes::from(req_b58_ok)).await).await;
        assert_eq!(res_b58_ok["result"]["value"]["data"][1], "base58");
        assert_eq!(
            bs58::decode(res_b58_ok["result"]["value"]["data"][0].as_str().unwrap())
                .into_vec()
                .unwrap(),
            vec![1u8, 2, 3, 4, 5, 6, 7, 8]
        );

        let req_b58_err = serde_json::to_vec(&json!({
            "jsonrpc": "2.0",
            "id": 6,
            "method": "getAccountInfo",
            "params": [encode_pubkey(&tok_acct), { "encoding": "base58" }]
        }))
        .unwrap();
        let (_, _, res_b58_err) =
            read_response_json(engine.handle_post(&headers, Bytes::from(req_b58_err)).await).await;
        assert_eq!(res_b58_err["error"]["code"], ERR_INVALID_PARAMS);

        // getAccountInfo: jsonParsed for SPL Mint and SPL Token Account (with mint decimals = 6)
        let req_jp = serde_json::to_vec(&json!([
            { "jsonrpc": "2.0", "id": 7, "method": "getAccountInfo", "params": [encode_pubkey(&mint), { "encoding": "jsonParsed" }] },
            { "jsonrpc": "2.0", "id": 8, "method": "getAccountInfo", "params": [encode_pubkey(&tok_acct), { "encoding": "jsonParsed" }] }
        ]))
        .unwrap();
        let (_, _, res_jp) =
            read_response_json(engine.handle_post(&headers, Bytes::from(req_jp)).await).await;
        assert_eq!(res_jp[0]["result"]["value"]["data"]["parsed"]["type"], "mint");
        assert_eq!(res_jp[0]["result"]["value"]["data"]["parsed"]["info"]["decimals"], 6);
        assert_eq!(
            res_jp[0]["result"]["value"]["data"]["parsed"]["info"]["supply"],
            "1000000000000"
        );
        assert_eq!(res_jp[1]["result"]["value"]["data"]["parsed"]["type"], "account");
        assert_eq!(
            res_jp[1]["result"]["value"]["data"]["parsed"]["info"]["tokenAmount"]["amount"],
            "12345678"
        );
        assert_eq!(
            res_jp[1]["result"]["value"]["data"]["parsed"]["info"]["tokenAmount"]["decimals"],
            6
        );
        assert_eq!(
            res_jp[1]["result"]["value"]["data"]["parsed"]["info"]["tokenAmount"]["uiAmountString"],
            "12.345678"
        );
    }

    #[tokio::test]
    async fn rocksdb_multiple_accounts_tokens_by_owner_balance_and_supply() {
        let (engine, db, _dir) = build_engine(String::new(), "");
        let headers = HeaderMap::new();

        let owner = [0x41u8; 32];
        let mint_spl = [0x42u8; 32];
        let mint_t22 = [0x43u8; 32];
        let tok_spl = [0x44u8; 32];
        let tok_t22 = [0x45u8; 32];

        db.put_accounts_batch(&[
            (
                mint_spl,
                StoredAccount {
                    slot: 315_000_000,
                    lamports: 1_461_600,
                    owner: SPL_TOKEN_PROGRAM_ID,
                    executable: false,
                    rent_epoch: 0,
                    sure: true,
                    stale: false,
                    data: make_mint_data(6, 500_000_000, None),
                },
            ),
            (
                mint_t22,
                StoredAccount {
                    slot: 315_000_000,
                    lamports: 1_461_600,
                    owner: TOKEN_2022_PROGRAM_ID,
                    executable: false,
                    rent_epoch: 0,
                    sure: true,
                    stale: false,
                    data: make_mint_data(9, 2_500_000_000_000, None),
                },
            ),
            (
                tok_spl,
                StoredAccount {
                    slot: 315_000_001,
                    lamports: 2_039_280,
                    owner: SPL_TOKEN_PROGRAM_ID,
                    executable: false,
                    rent_epoch: 0,
                    sure: true,
                    stale: false,
                    data: make_token_account_data(mint_spl, owner, 25_000_000),
                },
            ),
            (
                tok_t22,
                StoredAccount {
                    slot: 315_000_002,
                    lamports: 2_039_280,
                    owner: TOKEN_2022_PROGRAM_ID,
                    executable: false,
                    rent_epoch: 0,
                    sure: true,
                    stale: false,
                    data: make_token_account_data(mint_t22, owner, 1_500_000_000),
                },
            ),
        ])
        .unwrap();
        db.set_snapshot_ready(315_000_005).unwrap();

        // getMultipleAccounts
        let req_multi = serde_json::to_vec(&json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "getMultipleAccounts",
            "params": [[encode_pubkey(&tok_spl), encode_pubkey(&[0x98u8; 32]), encode_pubkey(&tok_t22)], { "encoding": "jsonParsed" }]
        }))
        .unwrap();
        let (_, _, res_multi) =
            read_response_json(engine.handle_post(&headers, Bytes::from(req_multi)).await).await;
        let vals = res_multi["result"]["value"].as_array().unwrap();
        assert_eq!(vals.len(), 3);
        assert_eq!(vals[0]["data"]["parsed"]["info"]["tokenAmount"]["uiAmountString"], "25");
        assert!(vals[1].is_null());
        assert_eq!(vals[2]["data"]["parsed"]["info"]["tokenAmount"]["uiAmountString"], "1.5");

        // getTokenAccountsByOwner filtered by SPL Token program (jsonParsed with real mint decimals)
        let req_tokens = serde_json::to_vec(&json!({
            "jsonrpc": "2.0",
            "id": 2,
            "method": "getTokenAccountsByOwner",
            "params": [
                encode_pubkey(&owner),
                { "programId": encode_pubkey(&SPL_TOKEN_PROGRAM_ID) },
                { "encoding": "jsonParsed" }
            ]
        }))
        .unwrap();
        let (_, _, res_tokens) =
            read_response_json(engine.handle_post(&headers, Bytes::from(req_tokens)).await).await;
        let t_list = res_tokens["result"]["value"].as_array().unwrap();
        assert_eq!(t_list.len(), 1);
        assert_eq!(t_list[0]["pubkey"], encode_pubkey(&tok_spl));
        assert_eq!(
            t_list[0]["account"]["data"]["parsed"]["info"]["tokenAmount"]["decimals"],
            6
        );
        assert_eq!(
            t_list[0]["account"]["data"]["parsed"]["info"]["tokenAmount"]["uiAmountString"],
            "25"
        );

        // getTokenAccountBalance & getTokenSupply
        let req_bal_sup = serde_json::to_vec(&json!([
            { "jsonrpc": "2.0", "id": 3, "method": "getTokenAccountBalance", "params": [encode_pubkey(&tok_t22)] },
            { "jsonrpc": "2.0", "id": 4, "method": "getTokenSupply", "params": [encode_pubkey(&mint_t22)] }
        ]))
        .unwrap();
        let (_, _, res_bs) =
            read_response_json(engine.handle_post(&headers, Bytes::from(req_bal_sup)).await).await;
        assert_eq!(res_bs[0]["result"]["value"]["amount"], "1500000000");
        assert_eq!(res_bs[0]["result"]["value"]["decimals"], 9);
        assert_eq!(res_bs[0]["result"]["value"]["uiAmountString"], "1.5");
        assert_eq!(res_bs[1]["result"]["value"]["amount"], "2500000000000");
        assert_eq!(res_bs[1]["result"]["value"]["decimals"], 9);
        assert_eq!(res_bs[1]["result"]["value"]["uiAmountString"], "2500");
    }

    #[tokio::test]
    async fn rocksdb_signatures_statuses_tx_and_block() {
        let sig_node = [0xAAu8; 64];
        let sig_svm = [0xBBu8; 64];
        let (mock_url, _) =
            spawn_mock_node("", encode_signature(&sig_node), encode_signature(&sig_svm)).await;
        let (engine, db, _dir) = build_engine(mock_url, "");
        let headers = HeaderMap::new();

        let signer = [0x61u8; 32];
        let (raw_tx1, sig1_b58) = build_minimal_signed_tx(0x11);
        let (raw_tx2, sig2_b58) = build_minimal_signed_tx(0x22);
        let sig1 = decode_signature(&sig1_b58).unwrap();
        let sig2 = decode_signature(&sig2_b58).unwrap();

        let blk = StoredBlock {
            slot: 318_000_000,
            blockhash: encode_pubkey(&[0x66u8; 32]),
            parent_slot: 317_999_999,
            block_time: 1_750_000_123,
            tx_count: 2,
            signatures: vec![sig1_b58.clone(), sig2_b58.clone()],
        };
        let txs = vec![
            StoredTx {
                signature: sig1,
                slot: 318_000_000,
                tx_index: 0,
                block_time: 1_750_000_123,
                fee: 5_000,
                err: None,
                exec_verified: true,
                signers: vec![signer],
                writable: vec![signer],
                programs: vec![SYSTEM_PROGRAM_ID],
                raw: raw_tx1,
            },
            StoredTx {
                signature: sig2,
                slot: 318_000_000,
                tx_index: 1,
                block_time: 1_750_000_123,
                fee: 5_000,
                err: Some("{\"Custom\":7}".to_string()),
                exec_verified: true,
                signers: vec![signer],
                writable: vec![signer],
                programs: vec![SYSTEM_PROGRAM_ID],
                raw: raw_tx2,
            },
        ];
        db.put_block_and_txs(&blk, &txs).unwrap();

        // getSignaturesForAddress
        let req_sigs = serde_json::to_vec(&json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "getSignaturesForAddress",
            "params": [encode_pubkey(&signer), { "limit": 10 }]
        }))
        .unwrap();
        let (_, _, res_sigs) =
            read_response_json(engine.handle_post(&headers, Bytes::from(req_sigs)).await).await;
        let rows = res_sigs["result"].as_array().unwrap();
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0]["signature"], sig2_b58);
        assert_eq!(rows[0]["err"]["Custom"], 7);
        assert_eq!(rows[1]["signature"], sig1_b58);
        assert!(rows[1]["err"].is_null());

        // getSignatureStatuses spanning RocksDB + Blood SVM + Blood Node /sent + unknown null
        let sig_missing = encode_signature(&[0xCCu8; 64]);
        let req_st = serde_json::to_vec(&json!({
            "jsonrpc": "2.0",
            "id": 2,
            "method": "getSignatureStatuses",
            "params": [[sig1_b58.clone(), encode_signature(&sig_svm), encode_signature(&sig_node), sig_missing]]
        }))
        .unwrap();
        let (_, _, res_st) =
            read_response_json(engine.handle_post(&headers, Bytes::from(req_st)).await).await;
        let st_vals = res_st["result"]["value"].as_array().unwrap();
        assert_eq!(st_vals[0]["slot"], 318_000_000u64);
        assert_eq!(st_vals[1]["slot"], 320_000_508u64);
        assert_eq!(st_vals[2]["slot"], 320_000_510u64);
        assert!(st_vals[3].is_null());

        // getTransaction & getBlock
        let req_tx_blk = serde_json::to_vec(&json!([
            { "jsonrpc": "2.0", "id": 3, "method": "getTransaction", "params": [sig1_b58, { "encoding": "json" }] },
            { "jsonrpc": "2.0", "id": 4, "method": "getBlock", "params": [318_000_000u64, { "transactionDetails": "signatures" }] }
        ]))
        .unwrap();
        let (_, _, res_tb) =
            read_response_json(engine.handle_post(&headers, Bytes::from(req_tx_blk)).await).await;
        assert_eq!(res_tb[0]["result"]["slot"], 318_000_000u64);
        assert_eq!(res_tb[0]["result"]["version"], "legacy");
        assert_eq!(res_tb[1]["result"]["blockhash"], encode_pubkey(&[0x66u8; 32]));
        assert_eq!(res_tb[1]["result"]["signatures"].as_array().unwrap().len(), 2);
    }

    #[tokio::test]
    async fn priority_fee_oracle_methods_work() {
        let (mock_url, _) = spawn_mock_node("", String::new(), String::new()).await;
        let (engine, _db, _dir) = build_engine(mock_url, "");
        let headers = HeaderMap::new();

        let acct = encode_pubkey(&[0x77u8; 32]);
        let payload = serde_json::to_vec(&json!([
            {
                "jsonrpc": "2.0",
                "id": 1,
                "method": "getPriorityFeeEstimate",
                "params": [{ "options": { "includeAllPriorityFeeLevels": true, "priorityLevel": "high" } }]
            },
            {
                "jsonrpc": "2.0",
                "id": 2,
                "method": "getPriorityFeeEstimate",
                "params": [{ "accountKeys": [acct] }]
            },
            {
                "jsonrpc": "2.0",
                "id": 3,
                "method": "getRecentPrioritizationFees",
                "params": []
            },
            {
                "jsonrpc": "2.0",
                "id": 4,
                "method": "blood_getPriorityFees",
                "params": []
            }
        ]))
        .unwrap();

        let (_, resp_headers, body) =
            read_response_json(engine.handle_post(&headers, Bytes::from(payload)).await).await;
        assert_eq!(resp_headers.get("x-blood-source").unwrap(), "blood-svm");
        assert_eq!(body[0]["result"]["priorityFeeEstimate"], 80_000u64);
        assert_eq!(body[0]["result"]["priorityFeeLevels"]["medium"], 25_000u64);
        assert_eq!(body[0]["result"]["source"], "blood-svm");
        assert_eq!(body[1]["result"]["priorityFeeEstimate"], 50_000u64);
        assert_eq!(body[2]["result"].as_array().unwrap().len(), 2);
        assert_eq!(body[2]["result"][0]["prioritizationFee"], 20_000u64);
        assert_eq!(body[3]["result"]["tiers"]["fast"]["microLamportsPerCu"], 80_000u64);
    }

    #[tokio::test]
    async fn send_transaction_and_simulate_against_mock_node() {
        let (mock_url, counters) = spawn_mock_node("send-secret", String::new(), String::new()).await;
        let (engine, _db, _dir) = build_engine(mock_url, "send-secret");
        let headers = HeaderMap::new();

        let (wire, expected_sig) = build_minimal_signed_tx(0x42);
        let tx_b64 = base64::engine::general_purpose::STANDARD.encode(&wire);
        let tx_b58 = bs58::encode(&wire).into_string();

        // Base64 sendTransaction succeeds and forwards x-send-key
        let req_send = serde_json::to_vec(&json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "sendTransaction",
            "params": [&tx_b64, { "encoding": "base64", "skipPreflight": true }]
        }))
        .unwrap();
        let (_, resp_headers, res_send) =
            read_response_json(engine.handle_post(&headers, Bytes::from(req_send)).await).await;
        assert_eq!(resp_headers.get("x-blood-source").unwrap(), "blood-quic");
        assert_eq!(res_send["result"], expected_sig);
        assert_eq!(counters.send_hits.load(Ordering::SeqCst), 1);
        assert_eq!(
            counters.last_send_key.lock().unwrap().as_deref(),
            Some("send-secret")
        );
        assert_eq!(*counters.last_sent_wire.lock().unwrap(), wire);

        // Base58 sendTransaction also succeeds
        let req_b58 = serde_json::to_vec(&json!({
            "jsonrpc": "2.0",
            "id": 2,
            "method": "sendTransaction",
            "params": [&tx_b58, { "encoding": "base58" }]
        }))
        .unwrap();
        let (_, _, res_b58) =
            read_response_json(engine.handle_post(&headers, Bytes::from(req_b58)).await).await;
        assert_eq!(res_b58["result"], expected_sig);
        assert_eq!(counters.send_hits.load(Ordering::SeqCst), 2);

        // skipPreflight: false rejects with -32002 when local simulator reports error
        *counters.sim_fail_next.lock().unwrap() = true;
        let req_preflight = serde_json::to_vec(&json!({
            "jsonrpc": "2.0",
            "id": 3,
            "method": "sendTransaction",
            "params": [&tx_b64, { "skipPreflight": false }]
        }))
        .unwrap();
        let (_, _, res_pre) =
            read_response_json(engine.handle_post(&headers, Bytes::from(req_preflight)).await)
                .await;
        assert_eq!(res_pre["error"]["code"], ERR_SEND_ERROR);

        // simulateTransaction and simulateBundle
        *counters.sim_fail_next.lock().unwrap() = false;
        let req_sims = serde_json::to_vec(&json!([
            { "jsonrpc": "2.0", "id": 4, "method": "simulateTransaction", "params": [&tx_b64] },
            { "jsonrpc": "2.0", "id": 5, "method": "simulateBundle", "params": [{ "encodedTransactions": [&tx_b64] }] }
        ]))
        .unwrap();
        let (_, _, res_sims) =
            read_response_json(engine.handle_post(&headers, Bytes::from(req_sims)).await).await;
        assert!(res_sims[0]["result"]["value"]["err"].is_null());
        assert_eq!(res_sims[0]["result"]["value"]["unitsConsumed"], 450u64);
        assert_eq!(res_sims[1]["result"]["value"]["summary"], "succeeded");
        assert_eq!(res_sims[1]["result"]["value"]["totalUnitsConsumed"], 500u64);

        // Oversized (> 1232B) and all-zero signature rejected with -32602
        let oversized = base64::engine::general_purpose::STANDARD.encode(vec![1u8; 1_300]);
        let (zero_wire, _) = build_minimal_signed_tx(0x00);
        let zero_b64 = base64::engine::general_purpose::STANDARD.encode(&zero_wire);
        let req_bad = serde_json::to_vec(&json!([
            { "jsonrpc": "2.0", "id": 6, "method": "sendTransaction", "params": [oversized] },
            { "jsonrpc": "2.0", "id": 7, "method": "sendTransaction", "params": [zero_b64] }
        ]))
        .unwrap();
        let (_, _, res_bad) =
            read_response_json(engine.handle_post(&headers, Bytes::from(req_bad)).await).await;
        assert_eq!(res_bad[0]["error"]["code"], ERR_INVALID_PARAMS);
        assert_eq!(res_bad[1]["error"]["code"], ERR_INVALID_PARAMS);
    }

    #[tokio::test]
    async fn jito_tips_schedule_das_and_blood_native_methods() {
        let (mock_url, _) = spawn_mock_node("", String::new(), String::new()).await;
        let (engine, db, _dir) = build_engine(mock_url, "");
        let headers = HeaderMap::new();

        let mint = [0x81u8; 32];
        let owner = [0x82u8; 32];
        let tok = [0x83u8; 32];
        db.put_accounts_batch(&[
            (
                mint,
                StoredAccount {
                    slot: 320_000_100,
                    lamports: 1_461_600,
                    owner: SPL_TOKEN_PROGRAM_ID,
                    executable: false,
                    rent_epoch: 0,
                    sure: true,
                    stale: false,
                    data: make_mint_data(6, 1_000_000_000_000_000, None),
                },
            ),
            (
                tok,
                StoredAccount {
                    slot: 320_000_100,
                    lamports: 2_039_280,
                    owner: SPL_TOKEN_PROGRAM_ID,
                    executable: false,
                    rent_epoch: 0,
                    sure: true,
                    stale: false,
                    data: make_token_account_data(mint, owner, 9_000_000),
                },
            ),
        ])
        .unwrap();

        let payload = serde_json::to_vec(&json!([
            { "jsonrpc": "2.0", "id": 1, "method": "getTipAccounts" },
            { "jsonrpc": "2.0", "id": 2, "method": "blood_getSchedule" },
            { "jsonrpc": "2.0", "id": 3, "method": "getAsset", "params": { "id": encode_pubkey(&mint) } },
            { "jsonrpc": "2.0", "id": 4, "method": "getAssetsByOwner", "params": { "ownerAddress": encode_pubkey(&owner), "limit": 10, "page": 1 } },
            { "jsonrpc": "2.0", "id": 5, "method": "blood_getExplorerOverview" },
            { "jsonrpc": "2.0", "id": 6, "method": "blood_getFundingAncestry", "params": [encode_pubkey(&owner)] },
            { "jsonrpc": "2.0", "id": 7, "method": "blood_getTerminalSpoofs", "params": [encode_pubkey(&owner)] }
        ]))
        .unwrap();

        let (_, _, body) =
            read_response_json(engine.handle_post(&headers, Bytes::from(payload)).await).await;
        assert_eq!(body[0]["result"].as_array().unwrap().len(), 8);
        assert_eq!(body[0]["result"][0], JITO_TIP_ACCOUNTS[0]);
        assert!(body[1]["result"]["source"].is_string());
        assert_eq!(body[2]["result"]["interface"], "FungibleToken");
        assert_eq!(body[2]["result"]["content"]["metadata"]["symbol"], "BLOOD");
        assert_eq!(body[2]["result"]["token_info"]["decimals"], 6);
        assert_eq!(body[3]["result"]["total"], 1);
        assert_eq!(body[3]["result"]["items"][0]["id"], encode_pubkey(&mint));
        assert_eq!(body[4]["result"]["svmReady"], true);
        assert_eq!(body[5]["result"]["hops"], 1);
        assert_eq!(body[6]["result"]["caughtSpoofing"], true);
        assert_eq!(body[6]["result"]["totalMaskedTrades"], 2);
    }

    #[tokio::test]
    async fn error_codes_batch_limits_and_rate_limiting() {
        let (engine, _db, _dir) = build_engine(String::new(), "");

        let headers = HeaderMap::new();

        // Parse error (-32700)
        let (st_parse, _, body_parse) =
            read_response_json(engine.handle_post(&headers, Bytes::from_static(b"{not-json")).await)
                .await;
        assert_eq!(st_parse, StatusCode::OK);
        assert_eq!(body_parse["error"]["code"], ERR_PARSE_ERROR);

        // Empty batch (-32600), batch > 10 (e.g. 25) succeeds, and > 100 batch (-32600)
        let (_, _, body_empty) =
            read_response_json(engine.handle_post(&headers, Bytes::from_static(b"[]")).await).await;
        assert_eq!(body_empty["error"]["code"], ERR_INVALID_REQUEST);

        let batch_25: Vec<Value> = (0..25)
            .map(|i| json!({ "jsonrpc": "2.0", "id": i, "method": "getHealth" }))
            .collect();
        let (st_25, _, body_25) = read_response_json(
            engine
                .handle_post(&headers, Bytes::from(serde_json::to_vec(&batch_25).unwrap()))
                .await,
        )
        .await;
        assert_eq!(st_25, StatusCode::OK);
        assert_eq!(body_25.as_array().unwrap().len(), 25);
        assert_eq!(body_25[24]["result"], "ok");

        let too_many: Vec<Value> = (0..101)
            .map(|i| json!({ "jsonrpc": "2.0", "id": i, "method": "getHealth" }))
            .collect();
        let (_, _, body_many) = read_response_json(
            engine
                .handle_post(&headers, Bytes::from(serde_json::to_vec(&too_many).unwrap()))
                .await,
        )
        .await;
        assert_eq!(body_many["error"]["code"], ERR_INVALID_REQUEST);

        // Unknown method (-32601) and invalid params (-32602)
        let bad_calls = serde_json::to_vec(&json!([
            { "jsonrpc": "2.0", "id": 1, "method": "doesNotExist" },
            { "jsonrpc": "2.0", "id": 2, "method": "getBalance", "params": ["not-a-pubkey"] }
        ]))
        .unwrap();
        let (_, _, body_bad) =
            read_response_json(engine.handle_post(&headers, Bytes::from(bad_calls)).await).await;
        assert_eq!(body_bad[0]["error"]["code"], ERR_METHOD_NOT_FOUND);
        assert_eq!(body_bad[1]["error"]["code"], ERR_INVALID_PARAMS);
    }

    fn build_tx_with_keys(versioned_v0: bool, sig_byte: u8, keys: &[[u8; 32]]) -> (Vec<u8>, String) {
        let mut wire = Vec::new();
        wire.push(1); // 1 signature
        let sig = [sig_byte; 64];
        wire.extend_from_slice(&sig);
        if versioned_v0 {
            wire.push(0x80); // v0 message prefix
        }
        // Header: 1 req sig, 0 ro signed, 1 ro unsigned
        wire.push(1);
        wire.push(0);
        wire.push(1);
        // Static account keys (compact-u16 for < 128 keys is 1 byte)
        wire.push(keys.len() as u8);
        for k in keys {
            wire.extend_from_slice(k);
        }
        // Recent blockhash
        wire.extend_from_slice(&[0x55u8; 32]);
        // 0 instructions
        wire.push(0);
        if versioned_v0 {
            // 0 address table lookups
            wire.push(0);
        }
        (wire, encode_signature(&sig))
    }

    #[test]
    fn tx_contains_jito_tip_legacy_v0_and_malformed_inputs() {
        let payer = [0x99u8; 32];
        let other = [0x44u8; 32];

        // Legacy without Jito tip -> false
        let (legacy_no_tip, _) = build_tx_with_keys(false, 0x11, &[payer, other, SYSTEM_PROGRAM_ID]);
        assert!(!tx_contains_jito_tip(&legacy_no_tip));

        // Versioned v0 without Jito tip -> false
        let (v0_no_tip, _) = build_tx_with_keys(true, 0x12, &[payer, other, SYSTEM_PROGRAM_ID]);
        assert!(!tx_contains_jito_tip(&v0_no_tip));

        // Legacy AND Versioned v0 containing each of the 8 official Jito tip accounts -> true
        for (idx, tip_str) in JITO_TIP_ACCOUNTS.iter().enumerate() {
            let tip_pk = decode_pubkey(tip_str).expect("valid tip pubkey");
            let (legacy_tip, _) =
                build_tx_with_keys(false, (idx as u8) + 1, &[payer, tip_pk, SYSTEM_PROGRAM_ID]);
            assert!(
                tx_contains_jito_tip(&legacy_tip),
                "legacy tx with tip[{idx}] must be detected"
            );

            let (v0_tip, _) =
                build_tx_with_keys(true, (idx as u8) + 1, &[payer, SYSTEM_PROGRAM_ID, tip_pk]);
            assert!(
                tx_contains_jito_tip(&v0_tip),
                "v0 tx with tip[{idx}] must be detected"
            );
        }

        // Unsupported version v1 (`0x81`) must return false without panicking
        let mut v1_tx = build_tx_with_keys(true, 0x22, &[payer, JITO_TIP_PUBKEYS[0], SYSTEM_PROGRAM_ID]).0;
        v1_tx[65] = 0x81;
        assert!(!tx_contains_jito_tip(&v1_tx));

        // Malformed / truncated / garbage inputs must return false without panicking
        assert!(!tx_contains_jito_tip(&[]));
        assert!(!tx_contains_jito_tip(&[0]));
        assert!(!tx_contains_jito_tip(&[1]));
        assert!(!tx_contains_jito_tip(&[0x80, 0x00]));
        assert!(!tx_contains_jito_tip(&[0xff, 0xff, 0xff]));
        let (valid_v0, _) = build_tx_with_keys(true, 0x33, &[payer, JITO_TIP_PUBKEYS[3], SYSTEM_PROGRAM_ID]);
        // Every prefix shorter than keys + recent_blockhash must safely return false
        for trunc in 0..valid_v0.len().saturating_sub(2) {
            // Skip prefixes that still happen to include full keys + 32-byte blockhash
            if trunc >= 1 + 64 + 1 + 3 + 1 + 3 * 32 + 32 {
                continue;
            }
            assert!(
                !tx_contains_jito_tip(&valid_v0[..trunc]),
                "truncated slice len {trunc} must return false"
            );
        }
    }

    #[test]
    fn rpc_engine_constructs_safely_without_tokio_runtime() {
        // Synchronous test (no Tokio runtime): RpcEngine::new must not panic when spawning warm refreshers.
        let (engine, _db, _dir) = build_engine("http://127.0.0.1:1".to_string(), "k");
        assert!(engine.warm_refreshers.is_empty());
    }

    #[tokio::test]
    async fn swr_cache_serves_stale_immediately_and_warm_refresher_populates() {
        let bh_version = Arc::new(AtomicUsize::new(1));
        let bh_delay_ms = Arc::new(AtomicUsize::new(0));
        let live_hits = Arc::new(AtomicUsize::new(0));

        let v_bh = Arc::clone(&bh_version);
        let d_bh = Arc::clone(&bh_delay_ms);
        let c_live = Arc::clone(&live_hits);

        let router = Router::new()
            .route(
                "/live",
                get(move || {
                    let c = Arc::clone(&c_live);
                    async move {
                        c.fetch_add(1, Ordering::SeqCst);
                        Json(json!({ "slot": 400_000_100u64, "blockHeight": 380_000_100u64 }))
                    }
                }),
            )
            .route(
                "/blockhash",
                get(move || {
                    let v = Arc::clone(&v_bh);
                    let d = Arc::clone(&d_bh);
                    async move {
                        let delay = d.load(Ordering::SeqCst) as u64;
                        if delay > 0 {
                            tokio::time::sleep(Duration::from_millis(delay)).await;
                        }
                        let ver = v.load(Ordering::SeqCst) as u8;
                        Json(json!({
                            "slot": 400_000_100u64 + ver as u64,
                            "blockhash": encode_pubkey(&[ver; 32]),
                            "left": 150u64,
                            "valid_until_slot": 400_000_250u64
                        }))
                    }
                }),
            )
            .route(
                "/market/rpc/epoch",
                get(|| async {
                    Json(json!({
                        "slot": 400_000_100u64,
                        "blockHeight": 380_000_100u64,
                        "epoch": 920u64,
                        "slotIndex": 100u64,
                        "slotsInEpoch": 432_000u64,
                        "anchored": true
                    }))
                }),
            )
            .route(
                "/market/rpc/fees",
                get(|| async {
                    Json(json!({
                        "slot": 400_000_100u64,
                        "window": 1,
                        "samples": 5,
                        "tiers": {
                            "min": 1000,
                            "economy": 2000,
                            "standard": 10000,
                            "fast": 25000,
                            "turbo": 50000,
                            "ultra": 100000,
                            "max": 200000
                        },
                        "recent": []
                    }))
                }),
            );

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let _ = axum::serve(listener, router).await;
        });

        let (engine, db, _dir) = build_engine(format!("http://{addr}"), "k");

        // 1. Wait ~220 ms with zero incoming RPC requests: proactive 150 ms warm refresher must populate all 4 caches.
        tokio::time::sleep(Duration::from_millis(230)).await;
        assert!(live_hits.load(Ordering::SeqCst) >= 1);
        assert!(engine.live_cache.entry.read().await.is_some());
        assert!(engine.blockhash_cache.entry.read().await.is_some());
        assert!(engine.epoch_cache.entry.read().await.is_some());
        assert!(engine.fees_cache.entry.read().await.is_some());

        // 2. getSlot must take max(cached_node_slot, db.indexed_slot()) to reflect live BTAP tip immediately.
        let blk = StoredBlock {
            slot: 400_000_999,
            blockhash: encode_pubkey(&[0x77u8; 32]),
            parent_slot: 400_000_998,
            block_time: 1_750_000_000,
            tx_count: 0,
            signatures: Vec::new(),
        };
        db.put_block_and_txs(&blk, &[]).unwrap();
        let headers = HeaderMap::new();
        let slot_req = Bytes::from_static(br#"{"jsonrpc":"2.0","id":1,"method":"getSlot"}"#);
        let (_, _, slot_res) =
            read_response_json(engine.handle_post(&headers, slot_req).await).await;
        assert_eq!(slot_res["result"], 400_000_999u64);

        // 3. Inject an expired-but-within-SWR (1 s old) blockhash entry while node has 250 ms delay:
        //    `cached_blockhash()` must return the SWR value IMMEDIATELY (< 50 ms) without blocking!
        bh_version.store(2, Ordering::SeqCst);
        bh_delay_ms.store(250, Ordering::SeqCst);
        {
            let past = Instant::now() - Duration::from_secs(1);
            let mut guard = engine.blockhash_cache.entry.write().await;
            *guard = Some(CachedJson {
                value: Arc::new(json!({
                    "slot": 400_000_101u64,
                    "blockhash": encode_pubkey(&[1u8; 32]),
                    "left": 150u64,
                    "valid_until_slot": 400_000_251u64
                })),
                fetched_at: past,
                expires_at: past,
            });
        }
        let t0 = Instant::now();
        let swr_bh = engine.cached_blockhash().await.expect("SWR hit");
        let swr_elapsed = t0.elapsed();
        assert_eq!(swr_bh["blockhash"], encode_pubkey(&[1u8; 32]));
        assert!(
            swr_elapsed < Duration::from_millis(80),
            "SWR hit should return immediately, took {:?}",
            swr_elapsed
        );

        // 4. Critically stale (> 5 s) entry must await synchronous refresh and return updated version 2!
        bh_delay_ms.store(10, Ordering::SeqCst);
        {
            let critical_past = Instant::now() - Duration::from_secs(6);
            let mut guard = engine.blockhash_cache.entry.write().await;
            *guard = Some(CachedJson {
                value: Arc::new(json!({
                    "slot": 400_000_101u64,
                    "blockhash": encode_pubkey(&[1u8; 32]),
                    "left": 150u64,
                    "valid_until_slot": 400_000_251u64
                })),
                fetched_at: critical_past,
                expires_at: critical_past,
            });
        }
        let fresh_bh = engine.cached_blockhash().await.expect("critical refresh");
        assert_eq!(fresh_bh["blockhash"], encode_pubkey(&[2u8; 32]));

        server.abort();
    }

    #[tokio::test]
    async fn send_transaction_auto_tip_triggers_dual_rail_first_ack_with_background_completion() {
        let quic_hits = Arc::new(AtomicUsize::new(0));
        let jito_hits = Arc::new(AtomicUsize::new(0));
        let quic_status = Arc::new(Mutex::new(StatusCode::OK));
        let jito_delay_ms = Arc::new(AtomicUsize::new(220));
        let jito_status = Arc::new(Mutex::new(StatusCode::OK));

        // Mock Blood Node `/send`
        let q_hits = Arc::clone(&quic_hits);
        let q_st = Arc::clone(&quic_status);
        let node_router = Router::new().route(
            "/send",
            post(move || {
                let hits = Arc::clone(&q_hits);
                let st = Arc::clone(&q_st);
                async move {
                    hits.fetch_add(1, Ordering::SeqCst);
                    let code = *st.lock().unwrap();
                    (code, Json(json!({ "ok": code.is_success() })))
                }
            }),
        );
        let node_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let node_addr = node_listener.local_addr().unwrap();
        let node_srv = tokio::spawn(async move {
            let _ = axum::serve(node_listener, node_router).await;
        });

        // Mock Jito Block Engine `/api/v1/transactions`
        let j_hits = Arc::clone(&jito_hits);
        let j_delay = Arc::clone(&jito_delay_ms);
        let j_st = Arc::clone(&jito_status);
        let jito_router = Router::new().route(
            "/api/v1/transactions",
            post(move || {
                let hits = Arc::clone(&j_hits);
                let delay = Arc::clone(&j_delay);
                let st = Arc::clone(&j_st);
                async move {
                    let ms = delay.load(Ordering::SeqCst) as u64;
                    if ms > 0 {
                        tokio::time::sleep(Duration::from_millis(ms)).await;
                    }
                    hits.fetch_add(1, Ordering::SeqCst);
                    let code = *st.lock().unwrap();
                    if code.is_success() {
                        (
                            StatusCode::OK,
                            Json(json!({ "jsonrpc": "2.0", "result": "jito-ack", "id": 1 })),
                        )
                    } else {
                        (
                            StatusCode::INTERNAL_SERVER_ERROR,
                            Json(json!({ "jsonrpc": "2.0", "error": { "code": -32000, "message": "boom" }, "id": 1 })),
                        )
                    }
                }
            }),
        );
        let jito_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let jito_addr = jito_listener.local_addr().unwrap();
        let jito_srv = tokio::spawn(async move {
            let _ = axum::serve(jito_listener, jito_router).await;
        });

        let dir = tempdir().unwrap();
        let db = Arc::new(StateDb::open(dir.path(), 32).unwrap());
        let jito = Arc::new(
            JitoRelay::new(JitoConfig {
                regions: vec![format!("http://{jito_addr}")],
                ..JitoConfig::default()
            })
            .unwrap(),
        );
        let schedule = Arc::new(ScheduleManager::new());
        let engine = RpcEngine::new(
            Arc::clone(&db),
            jito,
            schedule,
            format!("http://{node_addr}"),
            String::new(),
        );
        let headers = HeaderMap::new();

        // Build a v0 tx with a Jito tip account — do NOT pass `jito: true`!
        let payer = [0x55u8; 32];
        let (wire, expected_sig) =
            build_tx_with_keys(true, 0x7A, &[payer, JITO_TIP_PUBKEYS[0], SYSTEM_PROGRAM_ID]);
        let tx_b64 = base64::engine::general_purpose::STANDARD.encode(&wire);

        // 1. Auto-tip triggers dual-rail; fast Blood QUIC wins first-ACK in < 120 ms while slow 220 ms Jito completes detached.
        let req = serde_json::to_vec(&json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "sendTransaction",
            "params": [&tx_b64, { "encoding": "base64", "skipPreflight": true }]
        }))
        .unwrap();
        let t0 = Instant::now();
        let (status, resp_headers, body) =
            read_response_json(engine.handle_post(&headers, Bytes::from(req.clone())).await).await;
        let elapsed = t0.elapsed();
        assert_eq!(status, StatusCode::OK);
        assert_eq!(resp_headers.get("x-blood-source").unwrap(), "blood-quic");
        assert_eq!(body["result"], expected_sig);
        assert!(
            elapsed < Duration::from_millis(150),
            "first-ACK should not wait for 220 ms slower rail; took {:?}",
            elapsed
        );
        // Verify x-blood-latency-ms stack-buffer header parses as a valid f64.
        let lat_hdr = resp_headers
            .get("x-blood-latency-ms")
            .unwrap()
            .to_str()
            .unwrap();
        assert!(lat_hdr.parse::<f64>().is_ok(), "invalid latency header: {lat_hdr}");

        // Wait for detached Jito rail to finish in the background.
        tokio::time::sleep(Duration::from_millis(300)).await;
        assert_eq!(quic_hits.load(Ordering::SeqCst), 1);
        assert_eq!(jito_hits.load(Ordering::SeqCst), 1);

        // 2. When Blood QUIC fails and Jito succeeds -> succeeds via `blood-jito`.
        *quic_status.lock().unwrap() = StatusCode::INTERNAL_SERVER_ERROR;
        jito_delay_ms.store(0, Ordering::SeqCst);
        let (_, hdr2, body2) =
            read_response_json(engine.handle_post(&headers, Bytes::from(req.clone())).await).await;
        assert_eq!(hdr2.get("x-blood-source").unwrap(), "blood-jito");
        assert_eq!(body2["result"], expected_sig);

        // 3. When BOTH rails fail -> returns ERR_SEND_ERROR (-32002).
        *jito_status.lock().unwrap() = StatusCode::INTERNAL_SERVER_ERROR;
        let (_, _, body3) =
            read_response_json(engine.handle_post(&headers, Bytes::from(req)).await).await;
        assert_eq!(body3["error"]["code"], ERR_SEND_ERROR);

        node_srv.abort();
        jito_srv.abort();
    }

    #[tokio::test]
    async fn zero_dom_token_streaming_matches_schema_and_compresses_zstd_over_1024b() {
        let (engine, db, _dir) = build_engine(String::new(), "");

        let owner = [0x51u8; 32];
        let mut records = Vec::new();
        for i in 0u8..12 {
            let mut mint = [0x60u8; 32];
            mint[31] = i;
            let mut tok = [0x70u8; 32];
            tok[31] = i;
            let decimals = if i % 2 == 0 { 6 } else { 9 };
            let amount: u64 = if i == 0 {
                0
            } else if i == 1 {
                5
            } else {
                (i as u64) * 1_250_000
            };
            let mut tok_data = make_token_account_data(mint, owner, amount);
            if i == 2 {
                // Set delegate + closeAuthority + frozen to verify every optional field streams validly.
                tok_data[72..76].copy_from_slice(&1u32.to_le_bytes());
                tok_data[76..108].copy_from_slice(&[0x91u8; 32]);
                tok_data[108] = 2; // frozen
                tok_data[121..129].copy_from_slice(&500_000u64.to_le_bytes());
                tok_data[129..133].copy_from_slice(&1u32.to_le_bytes());
                tok_data[133..165].copy_from_slice(&[0x92u8; 32]);
            }
            let program = if i % 3 == 0 {
                TOKEN_2022_PROGRAM_ID
            } else {
                SPL_TOKEN_PROGRAM_ID
            };
            records.push((
                mint,
                StoredAccount {
                    slot: 500_000_000,
                    lamports: 1_461_600,
                    owner: program,
                    executable: false,
                    rent_epoch: 0,
                    sure: true,
                    stale: false,
                    data: make_mint_data(decimals, 1_000_000_000_000, None),
                },
            ));
            records.push((
                tok,
                StoredAccount {
                    slot: 500_000_001 + (i as u64),
                    lamports: 2_039_280,
                    owner: program,
                    executable: false,
                    rent_epoch: 0,
                    sure: true,
                    stale: false,
                    data: tok_data,
                },
            ));
        }
        db.put_accounts_batch(&records).unwrap();
        db.set_snapshot_ready(500_000_020).unwrap();

        let req_bytes = Bytes::from(
            serde_json::to_vec(&json!({
                "jsonrpc": "2.0",
                "id": "tok-stream",
                "method": "getTokenAccountsByOwner",
                "params": [
                    encode_pubkey(&owner),
                    { "programId": encode_pubkey(&SPL_TOKEN_PROGRAM_ID) },
                    { "encoding": "jsonParsed" }
                ]
            }))
            .unwrap(),
        );

        // 1. Cold coalesced path (plain JSON) -> 8 SPL tokens, valid schema + optional fields.
        let plain_headers = HeaderMap::new();
        let (st1, hdr1, body1) =
            read_response_json(engine.handle_post(&plain_headers, req_bytes.clone()).await).await;
        assert_eq!(st1, StatusCode::OK);
        assert!(hdr1.get(header::CONTENT_ENCODING).is_none());
        assert_eq!(body1["id"], "tok-stream");
        let list = body1["result"]["value"].as_array().unwrap();
        assert_eq!(list.len(), 8);
        let frozen_item = list
            .iter()
            .find(|item| item["account"]["data"]["parsed"]["info"]["state"] == "frozen")
            .expect("frozen token account with delegate & closeAuthority");
        assert_eq!(
            frozen_item["account"]["data"]["parsed"]["info"]["delegate"],
            encode_pubkey(&[0x91u8; 32])
        );
        assert_eq!(
            frozen_item["account"]["data"]["parsed"]["info"]["closeAuthority"],
            encode_pubkey(&[0x92u8; 32])
        );
        assert_eq!(
            frozen_item["account"]["data"]["parsed"]["info"]["delegatedAmount"]["uiAmountString"],
            "0.5"
        );
        let small_item = list
            .iter()
            .find(|item| {
                item["account"]["data"]["parsed"]["info"]["tokenAmount"]["amount"] == "5"
            })
            .expect("5 base-unit 9-decimal token");
        assert_eq!(
            small_item["account"]["data"]["parsed"]["info"]["tokenAmount"]["uiAmountString"],
            "0.000000005"
        );

        // 2. Warm hot RAM path WITH `Accept-Encoding: gzip, zstd` -> response > 1024 B MUST be zstd compressed!
        let mut zstd_headers = HeaderMap::new();
        zstd_headers.insert(
            header::ACCEPT_ENCODING,
            HeaderValue::from_static("gzip, zstd"),
        );
        let zstd_resp = engine.handle_post(&zstd_headers, req_bytes).await;
        assert_eq!(zstd_resp.status(), StatusCode::OK);
        assert_eq!(
            zstd_resp.headers().get(header::CONTENT_ENCODING).unwrap(),
            "zstd"
        );
        assert_eq!(
            zstd_resp.headers().get(header::VARY).unwrap(),
            "Accept-Encoding"
        );
        let compressed_body = axum::body::to_bytes(zstd_resp.into_body(), 1024 * 1024)
            .await
            .unwrap();
        let decompressed = zstd::decode_all(compressed_body.as_ref()).expect("valid zstd frame");
        assert!(decompressed.len() >= ZSTD_MIN_RESPONSE_BYTES);
        let body2: Value = serde_json::from_slice(&decompressed).expect("valid decompressed JSON");
        assert_eq!(body2, body1);

        // 3. Small response (< 1024 B) MUST NOT be zstd compressed even with `Accept-Encoding: zstd`.
        let small_req = Bytes::from_static(br#"{"jsonrpc":"2.0","id":7,"method":"getHealth"}"#);
        let small_resp = engine.handle_post(&zstd_headers, small_req).await;
        assert_eq!(small_resp.status(), StatusCode::OK);
        assert!(small_resp.headers().get(header::CONTENT_ENCODING).is_none());
    }

    #[tokio::test]
    async fn raw_value_template_splice_zero_hop_fee_oracle_and_blood_state_publish() {
        let (mock_url, _) = spawn_mock_node("secret-key", String::new(), String::new()).await;
        let (engine, _db, _dir) = build_engine(mock_url, "secret-key");
        let hub = Arc::new(SubscriptionHub::new());
        engine.attach_hub(Arc::clone(&hub));

        let mut state_rx = hub.subscribe_blood_state();

        // Record live 0-hop priority fees directly into `hub.fee_oracle()`!
        let hot_acct = [0xABu8; 32];
        hub.fee_oracle().record_block(
            555_000_001,
            &[
                (10_000, vec![hot_acct]),
                (40_000, vec![hot_acct]),
                (120_000, vec![hot_acct]),
                (450_000, vec![hot_acct]),
            ],
        );

        let headers = HeaderMap::new();

        // 1. Borrowed RawValue fast-path splices `id` (string, number, null) cleanly for static templates.
        for (raw_req, expected_id) in [
            (r#"{"jsonrpc":"2.0","id":42,"method":"getHealth"}"#, json!(42)),
            (
                r#"{"jsonrpc":"2.0","id":"req-abc","method":"getVersion"}"#,
                json!("req-abc"),
            ),
            (
                r#"{"jsonrpc":"2.0","id":null,"method":"getTipAccounts","params":[]}"#,
                Value::Null,
            ),
        ] {
            let (st, _, val) = read_response_json(
                engine
                    .handle_post(&headers, Bytes::from(raw_req.as_bytes().to_vec()))
                    .await,
            )
            .await;
            assert_eq!(st, StatusCode::OK);
            assert_eq!(val["jsonrpc"], "2.0");
            assert_eq!(val["id"], expected_id);
            assert!(!val["result"].is_null());
        }

        // 2. 0-hop FeeOracle serves global AND per-accountKeys `getPriorityFeeEstimate` directly from RAM (`blood-state`)!
        let global_fee_req = Bytes::from_static(
            br#"{"jsonrpc":"2.0","id":"fee-g","method":"getPriorityFeeEstimate","params":[{}]}"#,
        );
        let (_, hdr_g, body_g) =
            read_response_json(engine.handle_post(&headers, global_fee_req).await).await;
        assert_eq!(hdr_g.get("x-blood-source").unwrap(), "blood-state");
        assert_eq!(body_g["result"]["slot"], 555_000_001u64);
        assert_eq!(body_g["result"]["samples"], 4u64);
        assert_eq!(body_g["result"]["source"], "blood-state");

        let acct_fee_req = Bytes::from(
            serde_json::to_vec(&json!({
                "jsonrpc": "2.0",
                "id": "fee-a",
                "method": "getPriorityFeeEstimate",
                "params": [{ "accountKeys": [encode_pubkey(&hot_acct)], "priorityLevel": "veryHigh" }]
            }))
            .unwrap(),
        );
        let (_, hdr_a, body_a) =
            read_response_json(engine.handle_post(&headers, acct_fee_req).await).await;
        assert_eq!(hdr_a.get("x-blood-source").unwrap(), "blood-state");
        assert_eq!(body_a["result"]["slot"], 555_000_001u64);
        assert!(body_a["result"]["priorityFeeEstimate"].as_u64().unwrap() >= 120_000);

        // 3. Decoupled warm refreshers populate `HotTemplates` + `blood_getLive` + publish `bloodStateSubscribe` delta!
        let published = tokio::time::timeout(Duration::from_secs(2), state_rx.recv())
            .await
            .expect("warm refresher should publish bloodStateSubscribe delta")
            .expect("broadcast message");
        let state_json: Value = serde_json::from_str(&published).expect("valid delta JSON");
        assert!(state_json["slot"].as_u64().unwrap() >= 320_000_500);
        assert!(hub.latest_blood_state().is_some());

        // `blood_getLive` serves compact pre-baked live telemetry via RawValue fast-path.
        let live_req = Bytes::from_static(br#"{"jsonrpc":"2.0","id":99,"method":"blood_getLive"}"#);
        let (_, _, live_val) =
            read_response_json(engine.handle_post(&headers, live_req).await).await;
        assert_eq!(live_val["id"], 99);
        assert!(live_val["result"]["slot"].as_u64().unwrap() >= 320_000_500);
        assert!(live_val["result"]["schedule"].is_object());
    }

    #[tokio::test]
    async fn get_rpc_query_allowlist_rejects_writes_with_405_and_serves_reads() {
        let (mock_url, _) = spawn_mock_node("k", String::new(), String::new()).await;
        let (engine, _db, _dir) = build_engine(mock_url, "k");
        let headers = HeaderMap::new();

        // Read-only method succeeds over GET /rpc?m=getHealth&id=5
        let (st_ok, hdr_ok, val_ok) = read_response_json(
            engine
                .handle_get_query(&headers, Some("getHealth"), None, Some("5"))
                .await,
        )
        .await;
        assert_eq!(st_ok, StatusCode::OK);
        assert_eq!(val_ok["id"], 5);
        assert_eq!(val_ok["result"], "ok");
        assert_eq!(hdr_ok.get(header::VARY).unwrap(), "Accept-Encoding");

        // Mutating write methods MUST return 405 Method Not Allowed with Allow: POST, OPTIONS
        for write_method in ["sendTransaction", "sendBundle", "sendJitoTransaction"] {
            let (st_405, hdr_405, val_405) = read_response_json(
                engine
                    .handle_get_query(&headers, Some(write_method), Some("[\"AQID\"]"), Some("1"))
                    .await,
            )
            .await;
            assert_eq!(st_405, StatusCode::METHOD_NOT_ALLOWED, "{write_method}");
            assert_eq!(hdr_405.get(header::ALLOW).unwrap(), "POST, OPTIONS");
            assert_eq!(val_405["error"]["code"], ERR_INVALID_REQUEST);
        }
    }

    #[tokio::test]
    async fn zero_dom_get_balance_fast_path_per_slot_svm_stale_memo_and_write_through() {
        let balance_hits = Arc::new(AtomicUsize::new(0));
        let account_hits = Arc::new(AtomicUsize::new(0));
        let accounts_batch_hits = Arc::new(AtomicUsize::new(0));

        let stale_pk = [0xD1u8; 32];
        let fresh_svm_pk = [0xD2u8; 32];
        let batch_pk = [0xD3u8; 32];
        let hot_pk = [0xD4u8; 32];
        let fresh_ai_pk = [0xD5u8; 32];

        let stale_b58 = encode_pubkey(&stale_pk);
        let fresh_svm_b58 = encode_pubkey(&fresh_svm_pk);
        let batch_b58 = encode_pubkey(&batch_pk);
        let hot_b58 = encode_pubkey(&hot_pk);
        let fresh_ai_b58 = encode_pubkey(&fresh_ai_pk);

        let b_hits = Arc::clone(&balance_hits);
        let a_hits = Arc::clone(&account_hits);
        let ab_hits = Arc::clone(&accounts_batch_hits);
        let stale_b58_c1 = stale_b58.clone();
        let stale_b58_c2 = stale_b58.clone();
        let batch_b58_c = batch_b58.clone();

        let router = Router::new()
            .route(
                "/market/rpc/balance/:pk",
                get(move |Path(pk): Path<String>| {
                    let hits = Arc::clone(&b_hits);
                    let stale_s = stale_b58_c1.clone();
                    async move {
                        hits.fetch_add(1, Ordering::SeqCst);
                        if pk == stale_s {
                            Json(json!({
                                "slot": 410_000_000u64,
                                "known": true,
                                "sure": false,
                                "stale": true,
                                "lamports": 0u64
                            }))
                        } else {
                            Json(json!({
                                "slot": 410_000_005u64,
                                "changedSlot": 410_000_005u64,
                                "known": true,
                                "sure": true,
                                "stale": false,
                                "bankHashVerified": true,
                                "lamports": 7_777_000_000u64
                            }))
                        }
                    }
                }),
            )
            .route(
                "/market/rpc/account/:pk",
                get(move |Path(pk): Path<String>| {
                    let hits = Arc::clone(&a_hits);
                    let stale_s = stale_b58_c2.clone();
                    async move {
                        hits.fetch_add(1, Ordering::SeqCst);
                        if pk == stale_s {
                            Json(json!({
                                "slot": 410_000_000u64,
                                "known": false,
                                "sure": false,
                                "stale": true,
                                "account": null
                            }))
                        } else {
                            Json(json!({
                                "slot": 410_000_005u64,
                                "known": true,
                                "sure": true,
                                "stale": false,
                                "bankHashVerified": true,
                                "account": {
                                    "lamports": 7_777_000_000u64,
                                    "owner": encode_pubkey(&SYSTEM_PROGRAM_ID),
                                    "executable": false,
                                    "space": 0,
                                    "dataBase64": ""
                                }
                            }))
                        }
                    }
                }),
            )
            .route(
                "/market/rpc/accounts",
                post(move |body: Bytes| {
                    let hits = Arc::clone(&ab_hits);
                    let batch_s = batch_b58_c.clone();
                    async move {
                        hits.fetch_add(1, Ordering::SeqCst);
                        let text = std::str::from_utf8(&body).unwrap_or("");
                        let accounts: Vec<Value> = text
                            .lines()
                            .map(|line| {
                                if line == batch_s {
                                    json!({
                                        "slot": 410_000_005u64,
                                        "known": true,
                                        "sure": true,
                                        "stale": false,
                                        "bankHashVerified": true,
                                        "account": {
                                            "lamports": 3_333_000_000u64,
                                            "owner": encode_pubkey(&SYSTEM_PROGRAM_ID),
                                            "executable": false,
                                            "space": 0,
                                            "dataBase64": ""
                                        }
                                    })
                                } else {
                                    json!({
                                        "slot": 410_000_000u64,
                                        "known": false,
                                        "sure": false,
                                        "stale": true,
                                        "account": null
                                    })
                                }
                            })
                            .collect();
                        Json(json!({
                            "slot": 410_000_005u64,
                            "accounts": accounts
                        }))
                    }
                }),
            );

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let srv = tokio::spawn(async move {
            let _ = axum::serve(listener, router).await;
        });

        let (engine, db, _dir) = build_engine(format!("http://{addr}"), "");
        db.put_accounts_batch(&[
            (
                hot_pk,
                StoredAccount {
                    slot: 410_000_000,
                    lamports: 1_234_567_890,
                    owner: SYSTEM_PROGRAM_ID,
                    executable: false,
                    rent_epoch: 0,
                    sure: true,
                    stale: false,
                    data: Vec::new(),
                },
            ),
            (
                stale_pk,
                StoredAccount {
                    slot: 410_000_000,
                    lamports: 5_000_000_000,
                    owner: SYSTEM_PROGRAM_ID,
                    executable: false,
                    rent_epoch: 0,
                    sure: true,
                    stale: true,
                    data: Vec::new(),
                },
            ),
            (
                fresh_svm_pk,
                StoredAccount {
                    slot: 410_000_000,
                    lamports: 1_000_000_000,
                    owner: SYSTEM_PROGRAM_ID,
                    executable: false,
                    rent_epoch: 0,
                    sure: true,
                    stale: true,
                    data: Vec::new(),
                },
            ),
            (
                batch_pk,
                StoredAccount {
                    slot: 410_000_000,
                    lamports: 2_000_000_000,
                    owner: SYSTEM_PROGRAM_ID,
                    executable: false,
                    rent_epoch: 0,
                    sure: true,
                    stale: true,
                    data: Vec::new(),
                },
            ),
            (
                fresh_ai_pk,
                StoredAccount {
                    slot: 410_000_000,
                    lamports: 900_000_000,
                    owner: SYSTEM_PROGRAM_ID,
                    executable: false,
                    rent_epoch: 0,
                    sure: true,
                    stale: true,
                    data: Vec::new(),
                },
            ),
        ])
        .unwrap();
        db.set_snapshot_ready(410_000_000).unwrap();
        // Warm hot_pk into HotAccountCache.
        let _ = db.get_account(&hot_pk).unwrap();

        let headers = HeaderMap::new();

        // 1. Zero-DOM `getBalance` fast path handles `["<pk>"]` and `["<pk>",{"commitment":"confirmed"|"processed"}]`.
        for raw_params in [
            format!(r#"["{hot_b58}"]"#),
            format!(r#"["{hot_b58}",{{"commitment":"confirmed"}}]"#),
            format!(r#"["{hot_b58}",{{"commitment":"processed"}}]"#),
        ] {
            let (spliced, src) = engine
                .try_fast_path_template("getBalance", Some(&raw_params), "77")
                .expect("warm getBalance must hit zero-DOM fast path");
            assert_eq!(src, "blood-state");
            let parsed: Value = serde_json::from_slice(&spliced).unwrap();
            assert_eq!(parsed["id"], 77);
            assert_eq!(parsed["result"]["context"]["apiVersion"], "2.2.0");
            assert_eq!(parsed["result"]["context"]["slot"], 410_000_000u64);
            assert_eq!(parsed["result"]["value"], 1_234_567_890u64);
        }

        // 2. Stale account where SVM also returns stale/unsure:
        //    First call hits SVM ONCE, memoizes (stale_pk -> 410_000_000), and MUST return
        //    explicit JSON-RPC error -32016 instead of silently serving stale lamports.
        let stale_req = Bytes::from(format!(
            r#"{{"jsonrpc":"2.0","id":1,"method":"getBalance","params":["{stale_b58}"]}}"#
        ));
        let (_, hdr1, body1) =
            read_response_json(engine.handle_post(&headers, stale_req.clone()).await).await;
        assert_eq!(hdr1.get("x-blood-source").unwrap(), "blood-state");
        assert_eq!(body1["error"]["code"], ERR_ACCOUNT_STALE);
        assert_eq!(balance_hits.load(Ordering::SeqCst), 1);

        //    Repeat getBalance AND getAccountInfo at the SAME slot MUST skip SVM completely
        //    (0 new SVM calls via svm_stale_memo) while still refusing stale data with -32016!
        let (_, hdr2, body2) =
            read_response_json(engine.handle_post(&headers, stale_req.clone()).await).await;
        assert_eq!(hdr2.get("x-blood-source").unwrap(), "blood-state");
        assert_eq!(body2["error"]["code"], ERR_ACCOUNT_STALE);
        assert_eq!(
            balance_hits.load(Ordering::SeqCst),
            1,
            "second getBalance at same slot must hit svm_stale_memo with 0 SVM HTTP calls"
        );
        // Zero-DOM fast path MUST NEVER serve a stale account!
        assert!(engine
            .try_fast_path_template("getBalance", Some(&format!(r#"["{stale_b58}"]"#)), "2")
            .is_none());

        let stale_acct_req = Bytes::from(format!(
            r#"{{"jsonrpc":"2.0","id":3,"method":"getAccountInfo","params":["{stale_b58}"]}}"#
        ));
        let (_, _, body_ai) =
            read_response_json(engine.handle_post(&headers, stale_acct_req).await).await;
        assert_eq!(body_ai["error"]["code"], ERR_ACCOUNT_STALE);
        assert_eq!(
            account_hits.load(Ordering::SeqCst),
            0,
            "getAccountInfo must also skip SVM when svm_stale_memo checked current slot"
        );

        //    Advancing indexed_slot to 410_000_001 expires the per-slot memo and re-checks SVM once!
        db.put_block_and_txs(
            &StoredBlock {
                slot: 410_000_001,
                blockhash: encode_pubkey(&[0xAA; 32]),
                parent_slot: 410_000_000,
                block_time: 1_750_000_001,
                tx_count: 0,
                signatures: Vec::new(),
            },
            &[],
        )
        .unwrap();
        let _ = read_response_json(engine.handle_post(&headers, stale_req).await).await;
        assert_eq!(
            balance_hits.load(Ordering::SeqCst),
            2,
            "new indexed_slot must invalidate per-slot svm_stale_memo"
        );

        // 3. Fresh SVM hit on `getBalance` writes through to StateDb + HotAccountCache:
        //    First call hits SVM (returns 7_777_000_000), repeat call hits RAM with ZERO SVM hop!
        let fresh_req = Bytes::from(format!(
            r#"{{"jsonrpc":"2.0","id":4,"method":"getBalance","params":["{fresh_svm_b58}"]}}"#
        ));
        let (_, hdr_f1, body_f1) =
            read_response_json(engine.handle_post(&headers, fresh_req.clone()).await).await;
        assert_eq!(hdr_f1.get("x-blood-source").unwrap(), "blood-svm");
        assert_eq!(body_f1["result"]["value"], 7_777_000_000u64);
        let hits_after_first = balance_hits.load(Ordering::SeqCst);

        let (_, hdr_f2, body_f2) =
            read_response_json(engine.handle_post(&headers, fresh_req).await).await;
        assert_eq!(hdr_f2.get("x-blood-source").unwrap(), "blood-state");
        assert_eq!(body_f2["result"]["value"], 7_777_000_000u64);
        assert_eq!(
            balance_hits.load(Ordering::SeqCst),
            hits_after_first,
            "write-through must populate HotAccountCache so repeat getBalance hits RAM"
        );

        // 4. Fresh SVM hit on `getAccountInfo` writes through so repeat call hits RAM!
        let fresh_ai_req = Bytes::from(format!(
            r#"{{"jsonrpc":"2.0","id":45,"method":"getAccountInfo","params":["{fresh_ai_b58}"]}}"#
        ));
        let (_, hdr_ai1, body_ai1) =
            read_response_json(engine.handle_post(&headers, fresh_ai_req.clone()).await).await;
        assert_eq!(hdr_ai1.get("x-blood-source").unwrap(), "blood-svm");
        assert_eq!(body_ai1["result"]["value"]["lamports"], 7_777_000_000u64);
        assert_eq!(account_hits.load(Ordering::SeqCst), 1);

        let (_, hdr_ai2, body_ai2) =
            read_response_json(engine.handle_post(&headers, fresh_ai_req).await).await;
        assert_eq!(hdr_ai2.get("x-blood-source").unwrap(), "blood-state");
        assert_eq!(body_ai2["result"]["value"]["lamports"], 7_777_000_000u64);
        assert_eq!(
            account_hits.load(Ordering::SeqCst),
            1,
            "write-through must eliminate repeat SVM hop on getAccountInfo"
        );

        // 5. Fresh SVM hit on `getMultipleAccounts` writes through so repeat call hits RAM!
        let multi_req = Bytes::from(format!(
            r#"{{"jsonrpc":"2.0","id":5,"method":"getMultipleAccounts","params":[["{batch_b58}","{hot_b58}"]]}}"#
        ));
        let (_, hdr_m1, body_m1) =
            read_response_json(engine.handle_post(&headers, multi_req.clone()).await).await;
        assert_eq!(hdr_m1.get("x-blood-source").unwrap(), "mixed");
        assert_eq!(body_m1["result"]["value"][0]["lamports"], 3_333_000_000u64);
        assert_eq!(accounts_batch_hits.load(Ordering::SeqCst), 1);

        let (_, hdr_m2, body_m2) =
            read_response_json(engine.handle_post(&headers, multi_req).await).await;
        assert_eq!(hdr_m2.get("x-blood-source").unwrap(), "blood-state");
        assert_eq!(body_m2["result"]["value"][0]["lamports"], 3_333_000_000u64);
        assert_eq!(
            accounts_batch_hits.load(Ordering::SeqCst),
            1,
            "write-through must eliminate repeat SVM hop on getMultipleAccounts"
        );

        srv.abort();
    }

    #[tokio::test]
    async fn hydrate_svm_from_nvme_skips_stale_accounts_and_seeds_fresh_ones() {
        let fresh_pk = [0xE1u8; 32];
        let stale_pk = [0xE2u8; 32];
        let fresh_b58 = encode_pubkey(&fresh_pk);
        let stale_b58 = encode_pubkey(&stale_pk);

        let seeded_payloads: Arc<Mutex<Vec<Vec<u8>>>> = Arc::new(Mutex::new(Vec::new()));
        let sim_calls = Arc::new(AtomicUsize::new(0));

        let sp = Arc::clone(&seeded_payloads);
        let sc = Arc::clone(&sim_calls);
        let fresh_s = fresh_b58.clone();
        let stale_s = stale_b58.clone();

        let router = Router::new()
            .route(
                "/market/rpc/simulate",
                post(move |_body: Bytes| {
                    let calls = Arc::clone(&sc);
                    let f = fresh_s.clone();
                    let s = stale_s.clone();
                    async move {
                        let n = calls.fetch_add(1, Ordering::SeqCst);
                        if n == 0 {
                            // First attempt asks StateDb to hydrate BOTH a fresh account and a stale account.
                            Json(json!({
                                "slot": 420_000_000u64,
                                "sure": false,
                                "missing": [f],
                                "stale": [s]
                            }))
                        } else {
                            // Second attempt succeeds once fresh account was seeded while SVM kept live copy of stale_pk!
                            Json(json!({
                                "slot": 420_000_000u64,
                                "sure": true,
                                "err": null,
                                "logs": ["Program 11111111111111111111111111111111 success"],
                                "unitsConsumed": 300u64,
                                "loadedAccountsDataSize": 128u64
                            }))
                        }
                    }
                }),
            )
            .route(
                "/market/rpc/seed",
                post(move |body: Bytes| {
                    let sp_c = Arc::clone(&sp);
                    async move {
                        sp_c.lock().unwrap().push(body.to_vec());
                        (StatusCode::OK, Json(json!({ "ok": true })))
                    }
                }),
            );

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let srv = tokio::spawn(async move {
            let _ = axum::serve(listener, router).await;
        });

        let (engine, db, _dir) = build_engine(format!("http://{addr}"), "seed-key");
        db.put_accounts_batch(&[
            (
                fresh_pk,
                StoredAccount {
                    slot: 420_000_000,
                    lamports: 9_000_000,
                    owner: SYSTEM_PROGRAM_ID,
                    executable: false,
                    rent_epoch: 0,
                    sure: true,
                    stale: false,
                    data: Vec::new(),
                },
            ),
            (
                stale_pk,
                StoredAccount {
                    slot: 419_999_990,
                    lamports: 4_000_000,
                    owner: SYSTEM_PROGRAM_ID,
                    executable: false,
                    rent_epoch: 0,
                    sure: true,
                    stale: true,
                    data: Vec::new(),
                },
            ),
        ])
        .unwrap();
        db.set_snapshot_ready(420_000_000).unwrap();

        let (wire, _) = build_minimal_signed_tx(0x99);
        let tx_b64 = base64::engine::general_purpose::STANDARD.encode(&wire);
        let req = Bytes::from(
            serde_json::to_vec(&json!({
                "jsonrpc": "2.0",
                "id": 1,
                "method": "simulateTransaction",
                "params": [tx_b64]
            }))
            .unwrap(),
        );

        let headers = HeaderMap::new();
        let (status, resp_hdrs, body) =
            read_response_json(engine.handle_post(&headers, req).await).await;
        assert_eq!(status, StatusCode::OK);
        assert!(body.get("error").is_none(), "must not abort with -32000: {body}");
        assert_eq!(resp_hdrs.get("x-blood-source").unwrap(), "blood-state");
        assert_eq!(body["result"]["value"]["unitsConsumed"], 300u64);
        assert_eq!(sim_calls.load(Ordering::SeqCst), 2);

        // Verify `/market/rpc/seed` received ONLY the 1 fresh account (fresh_pk), skipping stale_pk!
        let payloads = seeded_payloads.lock().unwrap();
        assert_eq!(payloads.len(), 1);
        let raw_seed = &payloads[0];
        let count = u16::from_le_bytes(raw_seed[8..10].try_into().unwrap());
        assert_eq!(count, 1, "seed batch must contain only the 1 fresh account");
        assert_eq!(&raw_seed[10..42], &fresh_pk);

        srv.abort();
    }

    #[test]
    fn parse_leader_region_hint_handles_prophet_nested_and_short_codes() {
        assert_eq!(
            parse_leader_region_hint(&json!({ "leaderRegion": "London" })).as_deref(),
            Some("london")
        );
        assert_eq!(
            parse_leader_region_hint(&json!({ "prophet": { "leader_region": "lon" } })).as_deref(),
            Some("london")
        );
        assert_eq!(
            parse_leader_region_hint(&json!({ "prophet": { "jitoRegion": "fra" } })).as_deref(),
            Some("frankfurt")
        );
        assert_eq!(
            parse_leader_region_hint(&json!({ "prophet": { "region": "ams" } })).as_deref(),
            Some("amsterdam")
        );
        assert_eq!(
            parse_leader_region_hint(&json!({ "leader_region": "NYC" })).as_deref(),
            Some("ny")
        );
        assert_eq!(
            parse_leader_region_hint(&json!({ "prophet": { "leaderRegion": "TYO" } })).as_deref(),
            Some("tokyo")
        );
        assert_eq!(parse_leader_region_hint(&json!({ "slot": 123 })), None);
    }

    #[tokio::test]
    async fn rpc_rent_exemption_and_genesis_hash_zero_rpc() {
        let (engine, _db, _dir) = build_engine(String::new(), "");
        let headers = HeaderMap::new();

        // Single fast-path getGenesisHash (RawValue template splice)
        let (_, hdr_g, res_g) = read_response_json(
            engine
                .handle_post(
                    &headers,
                    Bytes::from_static(br#"{"jsonrpc":"2.0","id":"g1","method":"getGenesisHash"}"#),
                )
                .await,
        )
        .await;
        assert_eq!(hdr_g.get("x-blood-source").unwrap(), "blood-state");
        assert_eq!(res_g["id"], "g1");
        assert_eq!(res_g["result"], MAINNET_GENESIS_HASH);

        // Batch rent exemption + validation errors
        let req = serde_json::to_vec(&json!([
            { "jsonrpc": "2.0", "id": 1, "method": "getMinimumBalanceForRentExemption", "params": [0] },
            { "jsonrpc": "2.0", "id": 2, "method": "getMinimumBalanceForRentExemption", "params": [165] },
            { "jsonrpc": "2.0", "id": 3, "method": "getMinimumBalanceForRentExemption", "params": [82, { "commitment": "confirmed" }] },
            { "jsonrpc": "2.0", "id": 4, "method": "getMinimumBalanceForRentExemption", "params": ["bad"] },
            { "jsonrpc": "2.0", "id": 5, "method": "getGenesisHash", "params": ["unexpected"] }
        ]))
        .unwrap();
        let (_, _, body) =
            read_response_json(engine.handle_post(&headers, Bytes::from(req)).await).await;
        assert_eq!(body[0]["result"], rent_exempt_minimum(0));
        assert_eq!(body[1]["result"], rent_exempt_minimum(165));
        assert_eq!(body[2]["result"], rent_exempt_minimum(82));
        assert_eq!(body[3]["error"]["code"], ERR_INVALID_PARAMS);
        assert_eq!(body[4]["error"]["code"], ERR_INVALID_PARAMS);
    }

    #[tokio::test]
    async fn rpc_slot_leader_slot_leaders_and_leader_schedule() {
        let (mock_url, _) = spawn_mock_node("k", String::new(), String::new()).await;
        let dir = tempdir().unwrap();
        let db = Arc::new(StateDb::open(dir.path(), 32).unwrap());
        let jito = Arc::new(JitoRelay::new(JitoConfig::default()).unwrap());
        let schedule = Arc::new(ScheduleManager::new());

        let epoch = 740u64;
        let first_slot = epoch * 432_000;
        let val_a = [0xA1u8; 32];
        let val_b = [0xB2u8; 32];
        let vote_a = [0xC1u8; 32];
        let vote_b = [0xC2u8; 32];
        let vote_stakes = vec![
            (vote_a, val_a, 70_000_000_000u64),
            (vote_b, val_b, 30_000_000_000u64),
        ];
        db.put_epoch_vote_stakes(epoch, &vote_stakes).unwrap();
        let epoch_sched = compute_vote_keyed_leader_schedule(epoch, vote_stakes, 432_000, first_slot)
            .expect("compute epoch 740 schedule");
        db.put_epoch_schedule(epoch, "chacha20-manifest", &epoch_sched.turns)
            .unwrap();
        schedule.set_active_schedule(epoch_sched.clone(), "chacha20-manifest", true);

        let engine = RpcEngine::new(Arc::clone(&db), jito, schedule, mock_url, "k".to_string());
        let headers = HeaderMap::new();

        let expected_500 = encode_pubkey(&epoch_sched.leader_for_slot(320_000_500).unwrap().0);
        let expected_504 = encode_pubkey(&epoch_sched.leader_for_slot(320_000_504).unwrap().0);

        let req = serde_json::to_vec(&json!([
            { "jsonrpc": "2.0", "id": 1, "method": "getSlotLeader" },
            { "jsonrpc": "2.0", "id": 2, "method": "getSlotLeaders", "params": [320_000_500u64, 8] },
            { "jsonrpc": "2.0", "id": 3, "method": "getSlotLeaders", "params": [320_000_500u64, 0] },
            { "jsonrpc": "2.0", "id": 4, "method": "getSlotLeaders", "params": [320_000_500u64, 5001] },
            { "jsonrpc": "2.0", "id": 5, "method": "getLeaderSchedule", "params": [320_000_500u64, { "identity": encode_pubkey(&val_a) }] },
            { "jsonrpc": "2.0", "id": 6, "method": "getLeaderSchedule", "params": [{ "identity": encode_pubkey(&val_b) }] }
        ]))
        .unwrap();
        let (_, _, res) =
            read_response_json(engine.handle_post(&headers, Bytes::from(req)).await).await;
        assert_eq!(res[0]["result"], expected_500);
        let leaders_8 = res[1]["result"].as_array().unwrap();
        assert_eq!(leaders_8.len(), 8);
        assert_eq!(leaders_8[0], expected_500);
        assert_eq!(leaders_8[4], expected_504);
        assert_eq!(res[2]["error"]["code"], ERR_INVALID_PARAMS);
        assert_eq!(res[3]["error"]["code"], ERR_INVALID_PARAMS);

        let map_a = res[4]["result"].as_object().unwrap();
        assert_eq!(map_a.len(), 1);
        let slots_a = map_a[&encode_pubkey(&val_a)].as_array().unwrap();
        assert!(!slots_a.is_empty());

        let map_b = res[5]["result"].as_object().unwrap();
        assert_eq!(map_b.len(), 1);
        let slots_b = map_b[&encode_pubkey(&val_b)].as_array().unwrap();
        assert!(!slots_b.is_empty());
        assert_eq!(slots_a.len() + slots_b.len(), 432_000);
    }

    #[tokio::test]
    async fn rpc_vote_accounts_all_and_filtered() {
        let dir = tempdir().unwrap();
        let db = Arc::new(StateDb::open(dir.path(), 32).unwrap());
        let jito = Arc::new(JitoRelay::new(JitoConfig::default()).unwrap());
        let schedule = Arc::new(ScheduleManager::new());

        let epoch = 740u64;
        let first_slot = epoch * 432_000;
        let val_a = [0xA1u8; 32];
        let val_b = [0xB2u8; 32];
        let vote_a = [0xC1u8; 32];
        let vote_b = [0xC2u8; 32];
        let vote_stakes = vec![
            (vote_a, val_a, 70_000_000_000u64),
            (vote_b, val_b, 30_000_000_000u64),
        ];
        db.put_epoch_vote_stakes(epoch, &vote_stakes).unwrap();
        let epoch_sched = compute_vote_keyed_leader_schedule(epoch, vote_stakes, 432_000, first_slot)
            .expect("compute epoch 740 schedule");
        schedule.set_active_schedule(epoch_sched, "chacha20-manifest", true);

        // VoteStateV3 account with commission = 7%.
        let mut vote_acct_data = vec![0u8; 128];
        vote_acct_data[0..4].copy_from_slice(&2u32.to_le_bytes());
        vote_acct_data[4..36].copy_from_slice(&val_a);
        vote_acct_data[68] = 7;
        db.put_account(
            &vote_a,
            &StoredAccount {
                slot: 320_000_500,
                lamports: 27_000_000,
                owner: crate::types::VOTE_PROGRAM_ID,
                executable: false,
                rent_epoch: 0,
                sure: true,
                stale: false,
                data: vote_acct_data,
            },
        )
        .unwrap();

        let engine = RpcEngine::new(Arc::clone(&db), jito, schedule, String::new(), String::new());
        let headers = HeaderMap::new();

        let req = serde_json::to_vec(&json!([
            { "jsonrpc": "2.0", "id": 1, "method": "getVoteAccounts" },
            { "jsonrpc": "2.0", "id": 2, "method": "getVoteAccounts", "params": [{ "votePubkey": encode_pubkey(&vote_a) }] },
            { "jsonrpc": "2.0", "id": 3, "method": "getVoteAccounts", "params": [{ "votePubkey": "not-a-pubkey" }] }
        ]))
        .unwrap();
        let (_, _, res) =
            read_response_json(engine.handle_post(&headers, Bytes::from(req)).await).await;
        assert_eq!(res[0]["result"]["current"].as_array().unwrap().len(), 2);
        assert!(res[0]["result"]["delinquent"].as_array().unwrap().is_empty());

        let filtered = res[1]["result"]["current"].as_array().unwrap();
        assert_eq!(filtered.len(), 1);
        assert_eq!(filtered[0]["votePubkey"], encode_pubkey(&vote_a));
        assert_eq!(filtered[0]["nodePubkey"], encode_pubkey(&val_a));
        assert_eq!(filtered[0]["activatedStake"], 70_000_000_000u64);
        assert_eq!(filtered[0]["commission"], 7u64);
        assert_eq!(res[2]["error"]["code"], ERR_INVALID_PARAMS);
    }

    #[tokio::test]
    async fn rpc_block_time_get_blocks_and_first_available_block() {
        let (engine, db, _dir) = build_engine(String::new(), "");
        let headers = HeaderMap::new();

        // Empty DB -> getFirstAvailableBlock returns 0, getBlocks returns [], getBlockTime returns null.
        let empty_req = serde_json::to_vec(&json!([
            { "jsonrpc": "2.0", "id": 1, "method": "getFirstAvailableBlock" },
            { "jsonrpc": "2.0", "id": 2, "method": "getBlocks", "params": [100, 200] },
            { "jsonrpc": "2.0", "id": 3, "method": "getBlockTime", "params": [100] }
        ]))
        .unwrap();
        let (_, _, empty_res) =
            read_response_json(engine.handle_post(&headers, Bytes::from(empty_req)).await).await;
        assert_eq!(empty_res[0]["result"], 0u64);
        assert_eq!(empty_res[1]["result"], json!([]));
        assert!(empty_res[2]["result"].is_null());

        for (slot, parent) in [
            (320_000_498u64, 320_000_497u64),
            (320_000_499u64, 320_000_498u64),
            (320_000_502u64, 320_000_499u64), // skipped slots 500 & 501
        ] {
            db.put_block_and_txs(
                &StoredBlock {
                    slot,
                    blockhash: encode_pubkey(&[(slot & 0xff) as u8; 32]),
                    parent_slot: parent,
                    block_time: 1_750_000_000 + (slot - 320_000_000) as i64,
                    tx_count: 0,
                    signatures: Vec::new(),
                },
                &[],
            )
            .unwrap();
        }

        let req = serde_json::to_vec(&json!([
            { "jsonrpc": "2.0", "id": 1, "method": "getBlockTime", "params": [320_000_502u64] },
            { "jsonrpc": "2.0", "id": 2, "method": "getBlocks", "params": [320_000_495u64, 320_000_505u64] },
            { "jsonrpc": "2.0", "id": 3, "method": "getBlocks", "params": [320_000_499u64] },
            { "jsonrpc": "2.0", "id": 4, "method": "getBlocks", "params": [320_000_000u64, 320_500_001u64] },
            { "jsonrpc": "2.0", "id": 5, "method": "getFirstAvailableBlock" }
        ]))
        .unwrap();
        let (_, _, res) =
            read_response_json(engine.handle_post(&headers, Bytes::from(req)).await).await;
        assert_eq!(res[0]["result"], 1_750_000_502i64);
        assert_eq!(
            res[1]["result"],
            json!([320_000_498u64, 320_000_499u64, 320_000_502u64])
        );
        assert_eq!(res[2]["result"], json!([320_000_499u64, 320_000_502u64]));
        assert_eq!(res[3]["error"]["code"], ERR_INVALID_PARAMS);
        assert_eq!(res[4]["result"], 320_000_498u64);
    }

    #[tokio::test]
    async fn rpc_get_block_hydrates_real_txs_previous_blockhash_and_anchored_height() {
        let (mock_url, _) = spawn_mock_node("k", String::new(), String::new()).await;
        let (engine, db, _dir) = build_engine(mock_url, "k");
        let headers = HeaderMap::new();

        let parent_bh = encode_pubkey(&[0x44u8; 32]);
        let child_bh = encode_pubkey(&[0x55u8; 32]);
        let (raw_tx, sig_b58) = build_minimal_signed_tx(0x91);
        let sig_bytes = decode_signature(&sig_b58).unwrap();

        db.put_block_and_txs(
            &StoredBlock {
                slot: 320_000_499,
                blockhash: parent_bh.clone(),
                parent_slot: 320_000_498,
                block_time: 1_750_000_499,
                tx_count: 0,
                signatures: Vec::new(),
            },
            &[],
        )
        .unwrap();
        db.put_block_and_txs(
            &StoredBlock {
                slot: 320_000_500,
                blockhash: child_bh.clone(),
                parent_slot: 320_000_499,
                block_time: 1_750_000_500,
                tx_count: 1,
                signatures: vec![sig_b58.clone()],
            },
            &[StoredTx {
                signature: sig_bytes,
                slot: 320_000_500,
                tx_index: 0,
                block_time: 1_750_000_500,
                fee: 15_000,
                err: None,
                exec_verified: true,
                signers: vec![[0x99u8; 32]],
                writable: vec![[0x99u8; 32]],
                programs: vec![SYSTEM_PROGRAM_ID],
                raw: raw_tx,
            }],
        )
        .unwrap();

        let req_gb = serde_json::to_vec(&json!([
            { "jsonrpc": "2.0", "id": 1, "method": "getBlock", "params": [320_000_500u64, { "transactionDetails": "full" }] },
            { "jsonrpc": "2.0", "id": 2, "method": "getBlock", "params": [320_000_500u64, { "transactionDetails": "accounts" }] }
        ]))
        .unwrap();
        let (_, _, res_gb) =
            read_response_json(engine.handle_post(&headers, Bytes::from(req_gb)).await).await;

        let blk_full = &res_gb[0]["result"];
        assert_eq!(blk_full["blockhash"], child_bh);
        assert_eq!(blk_full["previousBlockhash"], parent_bh);
        assert_eq!(blk_full["blockHeight"], 298_000_123u64);
        let full_tx = &blk_full["transactions"][0];
        assert_eq!(full_tx["meta"]["fee"], 15_000u64);
        assert_eq!(full_tx["version"], "legacy");
        let full_keys = full_tx["transaction"]["message"]["accountKeys"]
            .as_array()
            .unwrap();
        assert_eq!(full_keys.len(), 2);
        assert_eq!(full_keys[0], encode_pubkey(&[0x99u8; 32]));
        assert_eq!(full_keys[1], encode_pubkey(&SYSTEM_PROGRAM_ID));

        let blk_accts = &res_gb[1]["result"];
        let acct_tx = &blk_accts["transactions"][0];
        assert_eq!(acct_tx["meta"]["fee"], 15_000u64);
        let acct_keys = acct_tx["transaction"]["accountKeys"].as_array().unwrap();
        assert_eq!(acct_keys.len(), 2);
        assert_eq!(acct_keys[0]["pubkey"], encode_pubkey(&[0x99u8; 32]));
        assert_eq!(acct_keys[0]["signer"], true);
        assert_eq!(acct_keys[0]["writable"], true);
        assert_eq!(acct_keys[1]["pubkey"], encode_pubkey(&SYSTEM_PROGRAM_ID));
        assert_eq!(acct_keys[1]["signer"], false);
        assert_eq!(acct_keys[1]["writable"], false);
    }

    #[test]
    fn rpc_simd_0385_v1_tx_wire_decode_signature_and_jito_tip() {
        let mut v1_wire = Vec::new();
        v1_wire.push(TX_V1_PREFIX);
        v1_wire.push(1); // 1 signer
        v1_wire.push(0); // 0 ro signed
        v1_wire.push(1); // 1 ro unsigned
        v1_wire.extend_from_slice(&0u32.to_le_bytes()); // config_mask = 0
        v1_wire.extend_from_slice(&[0xDDu8; 32]); // blockhash
        v1_wire.push(1); // 1 ix
        v1_wire.push(3); // 3 keys: payer, Jito tip, SystemProgram
        v1_wire.extend_from_slice(&[0x99u8; 32]);
        v1_wire.extend_from_slice(&JITO_TIP_PUBKEYS[0]);
        v1_wire.extend_from_slice(&SYSTEM_PROGRAM_ID);
        let payload_len = 2_000u16;
        v1_wire.push(2); // program index
        v1_wire.push(1); // 1 acct
        v1_wire.extend_from_slice(&payload_len.to_le_bytes());
        v1_wire.push(0); // acct idx 0
        v1_wire.extend(std::iter::repeat(0x41u8).take(payload_len as usize));
        let v1_sig = [0x5Au8; 64];
        v1_wire.extend_from_slice(&v1_sig);
        assert!(v1_wire.len() > MAX_TX_BYTES && v1_wire.len() <= MAX_V1_TX_BYTES);

        let v1_b64 = base64::engine::general_purpose::STANDARD.encode(&v1_wire);
        let decoded_b64 = decode_tx_wire(&v1_b64, Some("base64")).expect("v1 b64 > 1232B decodes");
        assert_eq!(decoded_b64, v1_wire);
        assert_eq!(extract_first_tx_signature(&decoded_b64).unwrap(), v1_sig);
        assert!(tx_contains_jito_tip(&decoded_b64));

        // Auto-detect encoding (None) also works for > 1,232B v1 transactions.
        let decoded_auto = decode_tx_wire(&v1_b64, None).expect("v1 auto-detect decodes");
        assert_eq!(decoded_auto, v1_wire);

        // > 4,096B v1 payload must still be rejected.
        let mut over_v1 = vec![TX_V1_PREFIX];
        over_v1.resize(MAX_V1_TX_BYTES + 1, 0x11);
        let over_v1_b64 = base64::engine::general_purpose::STANDARD.encode(&over_v1);
        assert!(decode_tx_wire(&over_v1_b64, Some("base64")).is_err());
    }

    #[tokio::test]
    async fn rpc_lifted_batch_and_2mib_body_limits() {
        let (engine, _db, _dir) = build_engine(String::new(), "");
        let headers = HeaderMap::new();

        // Batch of 100 requests succeeds (previously capped at 10).
        let batch_100: Vec<Value> = (0..100)
            .map(|i| json!({ "jsonrpc": "2.0", "id": i, "method": "getGenesisHash" }))
            .collect();
        let (st_100, _, body_100) = read_response_json(
            engine
                .handle_post(&headers, Bytes::from(serde_json::to_vec(&batch_100).unwrap()))
                .await,
        )
        .await;
        assert_eq!(st_100, StatusCode::OK);
        assert_eq!(body_100.as_array().unwrap().len(), 100);
        assert_eq!(body_100[99]["result"], MAINNET_GENESIS_HASH);

        // Body > 262_144B and <= 2 MiB is accepted (e.g. 300 KiB padded JSON).
        let mut padded_ok = Vec::with_capacity(310_000);
        padded_ok.extend(std::iter::repeat(b' ').take(300_000));
        padded_ok.extend_from_slice(br#"{"jsonrpc":"2.0","id":7,"method":"getHealth"}"#);
        let (st_pad, _, body_pad) =
            read_response_json(engine.handle_post(&headers, Bytes::from(padded_ok)).await).await;
        assert_eq!(st_pad, StatusCode::OK);
        assert_eq!(body_pad["result"], "ok");

        // Body > 2 MiB returns HTTP 413 Payload Too Large.
        let over_2mib = vec![b' '; MAX_RPC_BODY_BYTES + 1];
        let (st_413, _, body_413) =
            read_response_json(engine.handle_post(&headers, Bytes::from(over_2mib)).await).await;
        assert_eq!(st_413, StatusCode::PAYLOAD_TOO_LARGE);
        assert_eq!(body_413["error"]["code"], ERR_INVALID_REQUEST);
    }

    #[tokio::test]
    async fn rpc_53_methods_proof_carrying_opt_in_and_zk_rpcs() {
        use crate::manifest::{collect_epoch_bls_validators, VoteAccountStake};
        use crate::proof::{
            compute_block_id_with_parent, ed25519_public_key, ed25519_sign, encode_hex, sha256,
            FecSetProof, StoredBlockProof,
        };
        use crate::zk::CANONICAL_V2_STATE_TREE_1;

        assert_eq!(SUPPORTED_METHODS.len(), 74);

        let dir = tempdir().unwrap();
        let db = Arc::new(StateDb::open(dir.path(), 32).unwrap());
        let jito = Arc::new(JitoRelay::new(JitoConfig::default()).unwrap());
        let schedule = Arc::new(ScheduleManager::new());
        let zk = Arc::new(ZkWatcher::new());

        // Populate Epoch BLS validator set in ScheduleManager.
        let bls_set = collect_epoch_bls_validators(
            900,
            &[VoteAccountStake {
                vote_pubkey: [0xA1u8; 32],
                node_pubkey: [0xB1u8; 32],
                stake: 50_000_000_000,
                bls_pubkey: Some([0x99u8; 48]),
            }],
        );
        schedule.set_active_bls_set(bls_set.clone());

        let engine = RpcEngine::new(
            Arc::clone(&db),
            jito,
            Arc::clone(&schedule),
            String::new(),
            String::new(),
        );
        engine.attach_zk(Arc::clone(&zk));

        // Seed parent & child Tier-1 L1 block proofs in CF_PROOFS.
        let leader_seed = [0x31u8; 32];
        let leader_pk = ed25519_public_key(&leader_seed);
        let parent_id = sha256(b"rpc-parent-999");
        db.put_block_proof(&StoredBlockProof {
            slot: 999,
            parent_slot: 998,
            made_ms: 1_760_000_999_000,
            sig_count: 5,
            leader: leader_pk,
            block_id: parent_id,
            bank_hash: sha256(b"bank-999"),
            last_blockhash: sha256(b"bh-999"),
            fec_sets: vec![FecSetProof {
                fec_root: parent_id,
                fec_seal: ed25519_sign(&leader_seed, &parent_id),
            }],
        })
        .unwrap();

        let fec_roots = vec![sha256(b"rpc-fec-0"), sha256(b"rpc-fec-1")];
        let block_id = compute_block_id_with_parent(&fec_roots, 999, &parent_id);
        db.put_block_proof(&StoredBlockProof {
            slot: 1000,
            parent_slot: 999,
            made_ms: 1_760_001_000_000,
            sig_count: 12,
            leader: leader_pk,
            block_id,
            bank_hash: sha256(b"bank-1000"),
            last_blockhash: sha256(b"bh-1000"),
            fec_sets: fec_roots
                .iter()
                .map(|r| FecSetProof {
                    fec_root: *r,
                    fec_seal: ed25519_sign(&leader_seed, r),
                })
                .collect(),
        })
        .unwrap();

        let alice = [0x11u8; 32];
        let (raw_tx, sig_b58) = build_minimal_signed_tx(0x7A);
        let sig_bytes = decode_signature(&sig_b58).unwrap();
        db.put_account(
            &alice,
            &StoredAccount {
                slot: 1000,
                lamports: 7_500_000_000,
                owner: SYSTEM_PROGRAM_ID,
                executable: false,
                rent_epoch: 0,
                sure: true,
                stale: false,
                data: Vec::new(),
            },
        )
        .unwrap();
        db.put_block_and_txs(
            &StoredBlock {
                slot: 1000,
                blockhash: encode_pubkey(&sha256(b"bh-1000")),
                parent_slot: 999,
                block_time: 1_760_001_000,
                tx_count: 1,
                signatures: vec![sig_b58.clone()],
            },
            &[StoredTx {
                signature: sig_bytes,
                slot: 1000,
                tx_index: 0,
                block_time: 1_760_001_000,
                fee: 5_000,
                err: None,
                exec_verified: true,
                signers: vec![alice],
                writable: vec![alice],
                programs: vec![SYSTEM_PROGRAM_ID],
                raw: raw_tx,
            }],
        )
        .unwrap();

        // 1. Opt-in `X-Blood-Proof: 1` on getBalance -> honest Tier-2 FRAUD_PROVABLE_ATTESTATION!
        let mut proof_headers = HeaderMap::new();
        proof_headers.insert(
            HeaderName::from_static("x-blood-proof"),
            HeaderValue::from_static("1"),
        );
        let req_bal = Bytes::from(
            serde_json::to_vec(&json!({
                "jsonrpc": "2.0",
                "id": 1,
                "method": "getBalance",
                "params": [encode_pubkey(&alice)]
            }))
            .unwrap(),
        );
        let (st, hdrs, body) =
            read_response_json(engine.handle_post(&proof_headers, req_bal).await).await;
        assert_eq!(st, StatusCode::OK);
        assert_eq!(hdrs.get("x-blood-proof-tier").unwrap(), PROOF_TIER_ATTESTATION);
        assert_eq!(body["result"]["value"], 7_500_000_000u64);
        assert_eq!(body["result"]["bloodProof"]["tier"], PROOF_TIER_ATTESTATION);
        assert_eq!(body["result"]["bloodProof"]["proofVersion"], 2);
        assert_eq!(
            body["result"]["bloodProof"]["unverified"]["l1BoundaryNote"],
            L1_BOUNDARY_NOTE
        );
        assert_eq!(body["result"]["bloodProof"]["lastWriteSig"], sig_b58);
        assert_eq!(
            body["result"]["bloodProof"]["unverified"]["verifiedByNode"],
            true
        );
        assert_eq!(
            body["result"]["bloodProof"]["l1BlockAnchor"]["tier"],
            PROOF_TIER_L1
        );
        assert_eq!(
            body["result"]["bloodProof"]["l1BlockAnchor"]["unverified"]["fecSealVerified"],
            true
        );

        // 2. Opt-in `{"bloodProof": true}` param on getBlock -> Tier-1 L1_CRYPTOGRAPHIC_PROOF!
        let req_blk = Bytes::from(
            serde_json::to_vec(&json!({
                "jsonrpc": "2.0",
                "id": 2,
                "method": "getBlock",
                "params": [1000u64, { "transactionDetails": "signatures", "bloodProof": true }]
            }))
            .unwrap(),
        );
        let (_, hdrs_blk, body_blk) =
            read_response_json(engine.handle_post(&HeaderMap::new(), req_blk).await).await;
        assert_eq!(hdrs_blk.get("x-blood-proof-tier").unwrap(), PROOF_TIER_L1);
        assert_eq!(body_blk["result"]["bloodProof"]["tier"], PROOF_TIER_L1);
        assert_eq!(
            body_blk["result"]["bloodProof"]["unverified"]["blockIdBranchVerified"],
            true
        );

        // 3. `blood_getEpochValidators` returns SIMD-0357 validator set + attestation pubkey!
        let req_ep = Bytes::from(
            serde_json::to_vec(&json!({
                "jsonrpc": "2.0",
                "id": 3,
                "method": "blood_getEpochValidators",
                "params": []
            }))
            .unwrap(),
        );
        let (_, _, body_ep) =
            read_response_json(engine.handle_post(&HeaderMap::new(), req_ep).await).await;
        assert_eq!(body_ep["result"]["epoch"], 900u64);
        assert_eq!(body_ep["result"]["blsValidatorCount"], 1u64);
        assert_eq!(
            body_ep["result"]["attestationPubkey"],
            engine.proof_signer().pubkey_base58()
        );

        // 4. `blood_getProof` for tx & account
        let req_p = Bytes::from(
            serde_json::to_vec(&json!([
                { "jsonrpc": "2.0", "id": 10, "method": "blood_getProof", "params": [{ "type": "tx", "signature": sig_b58 }] },
                { "jsonrpc": "2.0", "id": 11, "method": "blood_getProof", "params": [{ "type": "account", "pubkey": encode_pubkey(&alice) }] }
            ]))
            .unwrap(),
        );
        let (_, _, body_p) =
            read_response_json(engine.handle_post(&HeaderMap::new(), req_p).await).await;
        assert_eq!(body_p[0]["result"]["tier"], PROOF_TIER_L1);
        assert_eq!(body_p[0]["result"]["txSignature"], sig_b58);
        assert_eq!(body_p[1]["result"]["tier"], PROOF_TIER_ATTESTATION);
        assert_eq!(
            body_p[1]["result"]["unverified"]["l1BoundaryNote"],
            L1_BOUNDARY_NOTE
        );

        // 5. `getCompressedAccount`, `getCompressedAccountProof`, and `blood_verifyGroth16`
        let c_hash = sha256(b"rpc-zk-leaf-1");
        let c_addr = sha256(b"rpc-zk-addr-1");
        zk.upsert_compressed_account(
            c_hash,
            Some(c_addr),
            alice,
            1_234_567,
            CANONICAL_V2_STATE_TREE_1,
            1000,
            sig_bytes,
            vec![1, 2, 3, 4],
        );

        // Build a valid BN254 EIP-197 empty-pair & generator-negation pairing check (e(G1,G2)*e(-G1,G2)==1).
        let mut g1_pos = [0u8; 64];
        g1_pos[31] = 1;
        g1_pos[63] = 2;
        let mut g1_neg = [0u8; 64];
        g1_neg[31] = 1;
        // q - 2 in big-endian: 0x30644e72e131a029b85045b68181585d97816a916871ca8d3c208c16d87cfd45
        let q_minus_2 = decode_hex(
            "30644e72e131a029b85045b68181585d97816a916871ca8d3c208c16d87cfd45",
        )
        .unwrap();
        g1_neg[32..64].copy_from_slice(&q_minus_2);
        let g2_gen = decode_hex(concat!(
            "198e9393920d483a7260bfb731fb5d25f1aa493335a9e71297e485b7aef312c2",
            "1800deef121f1e76426a00665e5c4479674322d4f75edadd46debd5cd992f6ed",
            "090689d0585ff075ec9e99ad690c3395bc4b313370b38ef355acdadcd122975b",
            "12c85ea5db8c6deb4aab71808dcb408fe3d1e7690c43d37b4ce6cc0166fa7daa",
        ))
        .unwrap();
        let mut pairing_ok = Vec::with_capacity(384);
        pairing_ok.extend_from_slice(&g1_pos);
        pairing_ok.extend_from_slice(&g2_gen);
        pairing_ok.extend_from_slice(&g1_neg);
        pairing_ok.extend_from_slice(&g2_gen);

        let req_zk = Bytes::from(
            serde_json::to_vec(&json!([
                { "jsonrpc": "2.0", "id": 20, "method": "getCompressedAccount", "params": [{ "address": encode_pubkey(&c_addr) }] },
                { "jsonrpc": "2.0", "id": 21, "method": "getCompressedAccountProof", "params": [{ "hash": encode_pubkey(&c_hash) }] },
                { "jsonrpc": "2.0", "id": 22, "method": "blood_verifyGroth16", "params": [{ "pairingInputHex": encode_hex(&pairing_ok) }] }
            ]))
            .unwrap(),
        );
        let (_, _, body_zk) =
            read_response_json(engine.handle_post(&HeaderMap::new(), req_zk).await).await;
        assert_eq!(body_zk[0]["result"]["value"]["lamports"], 1_234_567u64);
        assert_eq!(body_zk[1]["result"]["value"]["tier"], PROOF_TIER_ZK);
        assert_eq!(body_zk[1]["result"]["value"]["verified"], true);
        assert_eq!(body_zk[2]["result"]["valid"], true);
        assert_eq!(body_zk[2]["result"]["curve"], "BN254");
    }

    #[tokio::test]
    async fn audit_unverified_tx_never_reports_success_and_upstream_caches_real_status() {
        let (engine, db, _dir) = build_engine(String::new(), "");
        let headers = HeaderMap::new();

        let signer = [0x41u8; 32];
        let (raw_tx, sig_b58) = build_minimal_signed_tx(0xE1);
        let sig_bytes = decode_signature(&sig_b58).unwrap();

        // Store raw block tx with `exec_verified: false` (unexecuted shred/block arrival).
        db.put_block_and_txs(
            &StoredBlock {
                slot: 450_000_010,
                blockhash: encode_pubkey(&[0x71u8; 32]),
                parent_slot: 450_000_009,
                block_time: 1_765_000_010,
                tx_count: 1,
                signatures: vec![sig_b58.clone()],
            },
            &[StoredTx {
                signature: sig_bytes,
                slot: 450_000_010,
                tx_index: 0,
                block_time: 1_765_000_010,
                fee: 5_000,
                err: None,
                exec_verified: false,
                signers: vec![signer],
                writable: vec![signer],
                programs: vec![SYSTEM_PROGRAM_ID],
                raw: raw_tx.clone(),
            }],
        )
        .unwrap();

        // 1. Local-only fail-closed behavior: NEVER emit `err: null` / `Ok: null` / `null` status
        //    for a known unexecuted tx (`exec_verified == false`)!
        let req = serde_json::to_vec(&json!([
            { "jsonrpc": "2.0", "id": 1, "method": "getTransaction", "params": [sig_b58] },
            { "jsonrpc": "2.0", "id": 2, "method": "getSignatureStatuses", "params": [[sig_b58]] },
            { "jsonrpc": "2.0", "id": 3, "method": "getBlock", "params": [450_000_010u64, { "transactionDetails": "full" }] },
            { "jsonrpc": "2.0", "id": 4, "method": "getBlock", "params": [450_000_010u64, { "transactionDetails": "accounts" }] }
        ]))
        .unwrap();
        let (_, _, res) =
            read_response_json(engine.handle_post(&headers, Bytes::from(req)).await).await;
        assert!(
            res[0]["result"]["meta"].is_null(),
            "getTransaction must return meta: null for unverified tx, got {}",
            res[0]
        );
        assert_eq!(
            res[1]["error"]["code"], ERR_ACCOUNT_STALE,
            "getSignatureStatuses must return -32016 (never null!) for known unverified tx, got {}",
            res[1]
        );
        assert_eq!(
            res[1]["error"]["data"]["unverifiedSignatures"][0]["signature"],
            sig_b58
        );
        assert!(
            res[2]["result"]["transactions"][0]["meta"].is_null(),
            "getBlock(full) must return meta: null for unverified tx, got {}",
            res[2]
        );
        assert!(
            res[3]["result"]["transactions"][0]["meta"].is_null(),
            "getBlock(accounts) must return meta: null for unverified tx, got {}",
            res[3]
        );

        // 2. Once local SVM execution records verified status via `db.update_tx_verified_status`,
        //    `StateDb` serves the real failure locally with zero external RPC!
        db.update_tx_verified_status(
            &sig_bytes,
            Some(json!({ "InstructionError": [0, { "Custom": 6001 }] }).to_string()),
        )
        .unwrap();

        let cached_tx = db.get_tx(&sig_bytes).unwrap().unwrap();
        assert!(cached_tx.exec_verified);
        assert!(cached_tx.err.is_some());

        let req_st_local = Bytes::from(
            serde_json::to_vec(&json!({
                "jsonrpc": "2.0",
                "id": 10,
                "method": "getSignatureStatuses",
                "params": [[sig_b58]]
            }))
            .unwrap(),
        );
        let (_, hdr_loc, body_loc) =
            read_response_json(engine.handle_post(&headers, req_st_local).await).await;
        assert_eq!(hdr_loc.get("x-blood-source").unwrap(), "blood-state");
        assert_eq!(
            body_loc["result"]["value"][0]["err"]["InstructionError"][1]["Custom"],
            6001
        );
    }

    #[tokio::test]
    async fn audit_stale_and_post_snapshot_accounts_never_serve_wrong_balance() {
        let (engine, db, _dir) = build_engine(String::new(), "");
        let headers = HeaderMap::new();

        let existing_stale = [0x61u8; 32];
        let post_snapshot_new = [0x62u8; 32];
        let tok_owner = [0x63u8; 32];
        let tok_mint = [0x64u8; 32];
        let stale_ata = [0x65u8; 32];

        let mut ata_data = vec![0u8; 165];
        ata_data[0..32].copy_from_slice(&tok_mint);
        ata_data[32..64].copy_from_slice(&tok_owner);
        ata_data[64..72].copy_from_slice(&1_000_000u64.to_le_bytes());
        ata_data[108] = 1;

        db.put_accounts_batch(&[
            (
                existing_stale,
                StoredAccount {
                    slot: 460_000_000,
                    lamports: 9_999_000_000,
                    owner: SYSTEM_PROGRAM_ID,
                    executable: false,
                    rent_epoch: 0,
                    sure: false,
                    stale: true,
                    data: Vec::new(),
                },
            ),
            (
                stale_ata,
                StoredAccount {
                    slot: 460_000_000,
                    lamports: 2_039_280,
                    owner: SPL_TOKEN_PROGRAM_ID,
                    executable: false,
                    rent_epoch: 0,
                    sure: true,
                    stale: false,
                    data: ata_data,
                },
            ),
        ])
        .unwrap();
        db.set_snapshot_ready(460_000_000).unwrap();
        // Agent 1's contract: `mark_accounts_stale` marks BOTH existing token account AND
        // newly-created post-snapshot wallet `post_snapshot_new` with `stale = true, sure = false`.
        db.mark_accounts_stale(&[post_snapshot_new, stale_ata], 460_000_005)
            .unwrap();

        let existing_b58 = encode_pubkey(&existing_stale);
        let new_b58 = encode_pubkey(&post_snapshot_new);
        let owner_b58 = encode_pubkey(&tok_owner);

        // 1. NEVER return old lamports or wrong `0` SOL; return `-32016` with `error.data.staleAccounts`.
        let batch = serde_json::to_vec(&json!([
            { "jsonrpc": "2.0", "id": 1, "method": "getBalance", "params": [existing_b58] },
            { "jsonrpc": "2.0", "id": 2, "method": "getBalance", "params": [new_b58] },
            { "jsonrpc": "2.0", "id": 3, "method": "getAccountInfo", "params": [new_b58] },
            { "jsonrpc": "2.0", "id": 4, "method": "getMultipleAccounts", "params": [[existing_b58, new_b58]] },
            { "jsonrpc": "2.0", "id": 5, "method": "getTokenAccountsByOwner", "params": [owner_b58, { "programId": SPL_TOKEN_PROGRAM_STR }] }
        ]))
        .unwrap();
        let (_, _, res) =
            read_response_json(engine.handle_post(&headers, Bytes::from(batch)).await).await;
        for idx in 0..5 {
            assert_eq!(
                res[idx]["error"]["code"], ERR_ACCOUNT_STALE,
                "call {idx} must return -32016 on stale/unsure account, got {}",
                res[idx]
            );
            assert!(
                !res[idx]["error"]["data"]["staleAccounts"]
                    .as_array()
                    .unwrap()
                    .is_empty(),
                "call {idx} must populate error.data.staleAccounts, got {}",
                res[idx]
            );
        }

        // 2. Once local verified state updates RocksDB cleanly (`stale = false, sure = true`),
        //    subsequent local query succeeds directly from `blood-state`!
        db.put_account(
            &post_snapshot_new,
            &StoredAccount {
                slot: 460_000_009,
                lamports: 2_500_000_000,
                owner: SYSTEM_PROGRAM_ID,
                executable: false,
                rent_epoch: 0,
                sure: true,
                stale: false,
                data: Vec::new(),
            },
        )
        .unwrap();

        let req_new = Bytes::from(
            serde_json::to_vec(&json!({
                "jsonrpc": "2.0",
                "id": 7,
                "method": "getBalance",
                "params": [new_b58]
            }))
            .unwrap(),
        );
        let (_, hdr_loc, body_loc) =
            read_response_json(engine.handle_post(&headers, req_new).await).await;
        assert_eq!(hdr_loc.get("x-blood-source").unwrap(), "blood-state");
        assert_eq!(body_loc["result"]["value"], 2_500_000_000u64);
    }

    #[tokio::test]
    async fn audit_get_program_accounts_refuses_silent_truncation() {
        let (engine, db, _dir) = build_engine(String::new(), "");
        let headers = HeaderMap::new();
        let custom_prog = [0x88u8; 32];
        let prog_b58 = encode_pubkey(&custom_prog);

        let mut items = Vec::new();
        for i in 1u8..=5u8 {
            items.push((
                [i; 32],
                StoredAccount {
                    slot: 470_000_000,
                    lamports: 1_000_000 * (i as u64),
                    owner: custom_prog,
                    executable: false,
                    rent_epoch: 0,
                    sure: true,
                    stale: false,
                    data: vec![i; 16],
                },
            ));
        }
        db.put_accounts_batch(&items).unwrap();

        // 1. `getProgramAccounts` exceeding cap (`limit: 2` out of 5) -> MUST return `-32005` error!
        let req_trunc = Bytes::from(
            serde_json::to_vec(&json!({
                "jsonrpc": "2.0",
                "id": 1,
                "method": "getProgramAccounts",
                "params": [prog_b58, { "limit": 2 }]
            }))
            .unwrap(),
        );
        let (_, _, body_trunc) =
            read_response_json(engine.handle_post(&headers, req_trunc).await).await;
        assert_eq!(body_trunc["error"]["code"], ERR_RATE_LIMITED);
        assert!(body_trunc["error"]["message"]
            .as_str()
            .unwrap()
            .contains("getProgramAccountsV2"));

        // 2. `getProgramAccounts` within cap (`limit: 10`) -> returns all 5 cleanly.
        let req_ok = Bytes::from(
            serde_json::to_vec(&json!({
                "jsonrpc": "2.0",
                "id": 2,
                "method": "getProgramAccounts",
                "params": [prog_b58, { "limit": 10 }]
            }))
            .unwrap(),
        );
        let (_, _, body_ok) =
            read_response_json(engine.handle_post(&headers, req_ok).await).await;
        assert_eq!(body_ok["result"].as_array().unwrap().len(), 5);

        // 3. `getProgramAccountsV2` paginates cleanly with cursor across all 5 accounts!
        let mut collected = 0usize;
        let mut cursor: Option<String> = None;
        for _ in 0..5 {
            let mut cfg = json!({ "limit": 2 });
            if let Some(ref c) = cursor {
                cfg["paginationKey"] = json!(c);
            }
            let req_v2 = Bytes::from(
                serde_json::to_vec(&json!({
                    "jsonrpc": "2.0",
                    "id": 3,
                    "method": "getProgramAccountsV2",
                    "params": [prog_b58, cfg]
                }))
                .unwrap(),
            );
            let (_, _, body_v2) =
                read_response_json(engine.handle_post(&headers, req_v2).await).await;
            collected += body_v2["result"]["accounts"].as_array().unwrap().len();
            cursor = body_v2["result"]["paginationKey"]
                .as_str()
                .map(ToString::to_string);
            if cursor.is_none() {
                break;
            }
        }
        assert_eq!(collected, 5);
    }

    #[tokio::test]
    async fn audit_finalized_commitment_across_all_required_methods() {
        let (engine, db, _dir) = build_engine(String::new(), "");
        let headers = HeaderMap::new();

        let alice = [0x91u8; 32];
        let alice_b58 = encode_pubkey(&alice);
        let (raw_old, sig_old_b58) = build_minimal_signed_tx(0xA1);
        let (raw_tip, sig_tip_b58) = build_minimal_signed_tx(0xA2);
        let sig_old = decode_signature(&sig_old_b58).unwrap();
        let sig_tip = decode_signature(&sig_tip_b58).unwrap();

        let fin_hash = encode_pubkey(&[0x31u8; 32]);
        let tip_hash = encode_pubkey(&[0x32u8; 32]);

        // Seed block at slot 500_000 (finalized) and tip block at slot 500_100 (head).
        db.put_account(
            &alice,
            &StoredAccount {
                slot: 500_000,
                lamports: 4_000_000_000,
                owner: SYSTEM_PROGRAM_ID,
                executable: false,
                rent_epoch: 0,
                sure: true,
                stale: false,
                data: Vec::new(),
            },
        )
        .unwrap();
        db.put_block_and_txs(
            &StoredBlock {
                slot: 500_000,
                blockhash: fin_hash.clone(),
                parent_slot: 499_999,
                block_time: 1_770_000_000,
                tx_count: 1,
                signatures: vec![sig_old_b58.clone()],
            },
            &[StoredTx {
                signature: sig_old,
                slot: 500_000,
                tx_index: 0,
                block_time: 1_770_000_000,
                fee: 5_000,
                err: None,
                exec_verified: true,
                signers: vec![alice],
                writable: vec![alice],
                programs: vec![SYSTEM_PROGRAM_ID],
                raw: raw_old,
            }],
        )
        .unwrap();
        db.put_block_and_txs(
            &StoredBlock {
                slot: 500_100,
                blockhash: tip_hash.clone(),
                parent_slot: 500_099,
                block_time: 1_770_000_040,
                tx_count: 1,
                signatures: vec![sig_tip_b58.clone()],
            },
            &[StoredTx {
                signature: sig_tip,
                slot: 500_100,
                tx_index: 0,
                block_time: 1_770_000_040,
                fee: 5_000,
                err: None,
                exec_verified: true,
                signers: vec![alice],
                writable: vec![alice],
                programs: vec![SYSTEM_PROGRAM_ID],
                raw: raw_tip,
            }],
        )
        .unwrap();
        db.set_snapshot_ready(500_000).unwrap();

        // 1. Default finalized derivation: `head.saturating_sub(32)` -> 500_068.
        let req_default = serde_json::to_vec(&json!([
            { "jsonrpc": "2.0", "id": 1, "method": "getSlot", "params": [{ "commitment": "finalized" }] },
            { "jsonrpc": "2.0", "id": 2, "method": "getBlockHeight", "params": [{ "commitment": "finalized" }] },
            { "jsonrpc": "2.0", "id": 3, "method": "getLatestBlockhash", "params": [{ "commitment": "finalized" }] },
            { "jsonrpc": "2.0", "id": 4, "method": "getBalance", "params": [alice_b58, { "commitment": "finalized" }] },
            { "jsonrpc": "2.0", "id": 5, "method": "getAccountInfo", "params": [alice_b58, { "commitment": "finalized" }] },
            { "jsonrpc": "2.0", "id": 6, "method": "getBlock", "params": [500_100u64, { "commitment": "finalized", "transactionDetails": "none" }] },
            { "jsonrpc": "2.0", "id": 7, "method": "getBlock", "params": [500_000u64, { "commitment": "finalized", "transactionDetails": "none" }] },
            { "jsonrpc": "2.0", "id": 8, "method": "getSignatureStatuses", "params": [[sig_old_b58, sig_tip_b58]] }
        ]))
        .unwrap();
        let (_, _, res) =
            read_response_json(engine.handle_post(&headers, Bytes::from(req_default)).await).await;
        assert_eq!(res[0]["result"], 500_068u64);
        assert_eq!(res[1]["result"], 500_068u64);
        assert_eq!(res[2]["result"]["context"]["slot"], 500_000u64);
        assert_eq!(res[2]["result"]["value"]["blockhash"], fin_hash);
        assert_eq!(res[3]["result"]["context"]["slot"], 500_068u64);
        assert_eq!(res[3]["result"]["value"], 4_000_000_000u64);
        assert_eq!(res[4]["result"]["context"]["slot"], 500_068u64);
        assert_eq!(res[4]["result"]["value"]["lamports"], 4_000_000_000u64);
        assert!(res[5]["result"].is_null(), "tip block is not yet finalized");
        assert_eq!(res[6]["result"]["blockhash"], fin_hash);
        assert_eq!(res[7]["result"]["value"][0]["confirmationStatus"], "finalized");
        assert_eq!(res[7]["result"]["value"][1]["confirmationStatus"], "confirmed");

        // 2. Explicit Votor finalized slot takes precedence over `head - 32`!
        engine.set_votor_finalized_slot(500_095);
        let req_votor = Bytes::from(
            serde_json::to_vec(&json!({
                "jsonrpc": "2.0",
                "id": 9,
                "method": "getSlot",
                "params": [{ "commitment": "finalized" }]
            }))
            .unwrap(),
        );
        let (_, _, res_votor) =
            read_response_json(engine.handle_post(&headers, req_votor).await).await;
        assert_eq!(res_votor["result"], 500_095u64);
    }

    #[tokio::test]
    async fn audit_all_20_new_standard_solana_rpc_methods() {
        let dir = tempdir().unwrap();
        let db = Arc::new(StateDb::open(dir.path(), 32).unwrap());
        let jito = Arc::new(JitoRelay::new(JitoConfig::default()).unwrap());
        let schedule = Arc::new(ScheduleManager::new());

        let epoch = 750u64;
        let first_slot = epoch * 432_000;
        let val_a = [0xA5u8; 32];
        let vote_a = [0xC5u8; 32];
        let stake_acct_pk = [0xD5u8; 32];
        let vote_stakes = vec![(vote_a, val_a, 100_000_000_000u64)];
        db.put_epoch_vote_stakes(epoch, &vote_stakes).unwrap();
        let epoch_sched = compute_vote_keyed_leader_schedule(epoch, vote_stakes, 432_000, first_slot)
            .expect("compute epoch 750 schedule");
        schedule.set_active_schedule(epoch_sched, "test-sched", true);

        // Seed StakeStateV2::Stake (tag = 2) active since epoch 700, not deactivating.
        let mut stake_data = vec![0u8; 200];
        stake_data[0..4].copy_from_slice(&2u32.to_le_bytes());
        stake_data[124..156].copy_from_slice(&vote_a);
        stake_data[156..164].copy_from_slice(&50_000_000_000u64.to_le_bytes());
        stake_data[164..172].copy_from_slice(&700u64.to_le_bytes());
        stake_data[172..180].copy_from_slice(&u64::MAX.to_le_bytes());
        stake_data[180..188].copy_from_slice(&0.25f64.to_le_bytes());

        db.put_accounts_batch(&[
            (
                stake_acct_pk,
                StoredAccount {
                    slot: first_slot + 10,
                    lamports: 50_002_282_880,
                    owner: STAKE_PROGRAM_ID,
                    executable: false,
                    rent_epoch: 0,
                    sure: true,
                    stale: false,
                    data: stake_data,
                },
            ),
            (
                vote_a,
                StoredAccount {
                    slot: first_slot + 10,
                    lamports: 10_000_000_000,
                    owner: VOTE_PROGRAM_ID,
                    executable: false,
                    rent_epoch: 0,
                    sure: true,
                    stale: false,
                    data: vec![0u8; 64],
                },
            ),
        ])
        .unwrap();

        for i in 0..5u64 {
            db.put_block_and_txs(
                &StoredBlock {
                    slot: first_slot + i,
                    blockhash: encode_pubkey(&[(i as u8) + 1; 32]),
                    parent_slot: (first_slot + i).saturating_sub(1),
                    block_time: 1_775_000_000 + (i as i64) * 20,
                    tx_count: 10,
                    signatures: Vec::new(),
                },
                &[],
            )
            .unwrap();
        }
        db.set_snapshot_ready(first_slot + 4).unwrap();
        db.put_bank_supply(640_100_000_000_000_000).unwrap();
        let infl_bytes = crate::manifest::encode_bank_inflation_json(
            &crate::manifest::BankInflationConfig {
                initial: 0.08,
                terminal: 0.015,
                taper: 0.15,
                foundation: 0.0,
                foundation_term: 0.0,
                slots_per_year: 78_892_314.9839999973773956,
                inflation_start_slot: None,
            },
        )
        .unwrap();
        db.put_bank_inflation(&infl_bytes).unwrap();

        // Mock node exposing `/live` ("me") and `/nodes` for `getIdentity` & `getClusterNodes`.
        let node_me = encode_pubkey(&val_a);
        let peer_pk = encode_pubkey(&[0xE9u8; 32]);
        let node_me_live = node_me.clone();
        let peer_nodes = peer_pk.clone();
        let mock_node = Router::new()
            .route(
                "/live",
                get(move || {
                    let me = node_me_live.clone();
                    async move { Json(json!({ "slot": first_slot + 4, "me": me })) }
                }),
            )
            .route(
                "/nodes",
                get(move || {
                    let p = peer_nodes.clone();
                    async move {
                        Json(json!({
                            "at": 1_775_000_000_000u64,
                            "nodes": [[1, p, 2, "2.2.0", 12, true]]
                        }))
                    }
                }),
            );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let srv = tokio::spawn(async move {
            let _ = axum::serve(listener, mock_node).await;
        });

        let engine = RpcEngine::new(
            Arc::clone(&db),
            jito,
            schedule,
            format!("http://{addr}"),
            String::new(),
        );
        let headers = HeaderMap::new();

        // Minimal legacy message with 2 required signatures -> fee = 10_000 lamports.
        let msg_b64 = base64::engine::general_purpose::STANDARD.encode([2u8, 0, 1, 0]);
        let stake_b58 = encode_pubkey(&stake_acct_pk);

        let batch = serde_json::to_vec(&json!([
            { "jsonrpc": "2.0", "id": 1, "method": "getTransactionCount" },
            { "jsonrpc": "2.0", "id": 2, "method": "getFeeForMessage", "params": [msg_b64] },
            { "jsonrpc": "2.0", "id": 3, "method": "getEpochSchedule" },
            { "jsonrpc": "2.0", "id": 4, "method": "getInflationGovernor" },
            { "jsonrpc": "2.0", "id": 5, "method": "getInflationRate" },
            { "jsonrpc": "2.0", "id": 6, "method": "getInflationReward", "params": [[stake_b58]] },
            { "jsonrpc": "2.0", "id": 7, "method": "getSupply" },
            { "jsonrpc": "2.0", "id": 8, "method": "getLargestAccounts" },
            { "jsonrpc": "2.0", "id": 9, "method": "getStakeMinimumDelegation" },
            { "jsonrpc": "2.0", "id": 10, "method": "getStakeActivation", "params": [stake_b58] },
            { "jsonrpc": "2.0", "id": 11, "method": "getClusterNodes" },
            { "jsonrpc": "2.0", "id": 12, "method": "getRecentPerformanceSamples", "params": [5] },
            { "jsonrpc": "2.0", "id": 13, "method": "getMaxRetransmitSlot" },
            { "jsonrpc": "2.0", "id": 14, "method": "getMaxShredInsertSlot" },
            { "jsonrpc": "2.0", "id": 15, "method": "getBlockCommitment", "params": [first_slot + 4] },
            { "jsonrpc": "2.0", "id": 16, "method": "getBlockProduction", "params": [{ "range": { "firstSlot": first_slot, "lastSlot": first_slot + 4 } }] },
            { "jsonrpc": "2.0", "id": 17, "method": "getBlocksWithLimit", "params": [first_slot, 3] },
            { "jsonrpc": "2.0", "id": 18, "method": "getIdentity" },
            { "jsonrpc": "2.0", "id": 19, "method": "minimumLedgerSlot" },
            { "jsonrpc": "2.0", "id": 20, "method": "getHighestSnapshotSlot" }
        ]))
        .unwrap();
        let (_, _, res) =
            read_response_json(engine.handle_post(&headers, Bytes::from(batch)).await).await;

        for idx in 0..20 {
            assert!(
                res[idx].get("error").is_none(),
                "method #{idx} returned error: {}",
                res[idx]
            );
        }

        assert!(res[0]["result"].is_u64());
        assert_eq!(res[1]["result"]["value"], 10_000u64);
        assert_eq!(res[2]["result"]["slotsPerEpoch"], 432_000u64);
        assert_eq!(res[3]["result"]["initial"], 0.08);
        assert_eq!(res[4]["result"]["epoch"], epoch);
        assert_eq!(res[5]["result"], json!([Value::Null]));
        assert!(res[6]["result"]["value"]["total"].as_u64().unwrap() > 0);
        assert!(!res[7]["result"]["value"].as_array().unwrap().is_empty());
        assert_eq!(res[8]["result"]["value"], STAKE_MINIMUM_DELEGATION_LAMPORTS);
        assert_eq!(res[9]["result"]["state"], "active");
        assert_eq!(res[9]["result"]["active"], 50_000_000_000u64);
        let nodes = res[10]["result"].as_array().unwrap();
        assert!(nodes.iter().any(|n| n["pubkey"] == peer_pk));
        assert!(nodes.iter().any(|n| n["pubkey"] == node_me));
        assert!(!res[11]["result"].as_array().unwrap().is_empty());
        assert_eq!(res[12]["result"], first_slot + 4);
        assert_eq!(res[13]["result"], first_slot + 4);
        assert_eq!(res[14]["result"]["totalStake"], 100_000_000_000u64);
        assert_eq!(res[15]["result"]["value"]["byIdentity"][&node_me], json!([5, 5]));
        assert_eq!(
            res[16]["result"],
            json!([first_slot, first_slot + 1, first_slot + 2])
        );
        assert_eq!(res[17]["result"]["identity"], node_me);
        assert_eq!(res[18]["result"], first_slot);
        assert_eq!(res[19]["result"]["full"], first_slot + 4);

        srv.abort();
    }

    #[tokio::test]
    async fn audit2_item2a_svm_unverified_bank_hash_never_trusted_or_written_through() {
        let acct_pk = [0xA1u8; 32];
        let acct_b58 = encode_pubkey(&acct_pk);
        let tok_owner = [0xA2u8; 32];
        let tok_owner_b58 = encode_pubkey(&tok_owner);

        // 1. Direct unit check on `parse_svm_account_response`:
        //    Missing `bankHashVerified` or `bankHashVerified: false` MUST be rejected (`None`).
        let unverified_missing = json!({
            "slot": 480_000_010u64,
            "known": true,
            "sure": true,
            "stale": false,
            "account": {
                "lamports": 9_000_000_000u64,
                "owner": encode_pubkey(&SYSTEM_PROGRAM_ID),
                "executable": false,
                "dataBase64": ""
            }
        });
        assert!(
            parse_svm_account_response(&unverified_missing, 480_000_010).is_none(),
            "parse_svm_account_response must reject responses missing bankHashVerified"
        );

        let mut unverified_false = unverified_missing.clone();
        unverified_false["bankHashVerified"] = json!(false);
        assert!(
            parse_svm_account_response(&unverified_false, 480_000_010).is_none(),
            "parse_svm_account_response must reject bankHashVerified == false"
        );

        let mut verified_true = unverified_missing.clone();
        verified_true["bankHashVerified"] = json!(true);
        let (slot, parsed_acct) = parse_svm_account_response(&verified_true, 480_000_010)
            .expect("parse_svm_account_response must accept bankHashVerified == true");
        assert_eq!(slot, 480_000_010);
        assert_eq!(parsed_acct.unwrap().lamports, 9_000_000_000u64);

        // 2. Direct unit check on `write_through_svm_accounts`:
        //    `bank_hash_verified == false` MUST NEVER write into RocksDB or clear a stale mark!
        let verified_flag = Arc::new(AtomicBool::new(false));
        let vf_bal = Arc::clone(&verified_flag);
        let vf_acc = Arc::clone(&verified_flag);
        let vf_batch = Arc::clone(&verified_flag);
        let vf_tok = Arc::clone(&verified_flag);

        let router = Router::new()
            .route(
                "/market/rpc/balance/:pk",
                get(move || {
                    let v = vf_bal.load(Ordering::SeqCst);
                    async move {
                        Json(json!({
                            "slot": 480_000_010u64,
                            "changedSlot": 480_000_010u64,
                            "known": true,
                            "sure": true,
                            "stale": false,
                            "bankHashVerified": v,
                            "lamports": 9_999_000_000u64
                        }))
                    }
                }),
            )
            .route(
                "/market/rpc/account/:pk",
                get(move || {
                    let v = vf_acc.load(Ordering::SeqCst);
                    async move {
                        Json(json!({
                            "slot": 480_000_010u64,
                            "known": true,
                            "sure": true,
                            "stale": false,
                            "bankHashVerified": v,
                            "account": {
                                "lamports": 9_999_000_000u64,
                                "owner": encode_pubkey(&SYSTEM_PROGRAM_ID),
                                "executable": false,
                                "space": 0,
                                "dataBase64": ""
                            }
                        }))
                    }
                }),
            )
            .route(
                "/market/rpc/accounts",
                post(move |_body: Bytes| {
                    let v = vf_batch.load(Ordering::SeqCst);
                    async move {
                        Json(json!({
                            "slot": 480_000_010u64,
                            "bankHashVerified": v,
                            "accounts": [{
                                "slot": 480_000_010u64,
                                "known": true,
                                "sure": true,
                                "stale": false,
                                "bankHashVerified": v,
                                "account": {
                                    "lamports": 9_999_000_000u64,
                                    "owner": encode_pubkey(&SYSTEM_PROGRAM_ID),
                                    "executable": false,
                                    "space": 0,
                                    "dataBase64": ""
                                }
                            }]
                        }))
                    }
                }),
            )
            .route(
                "/market/rpc/tokens/:owner",
                get(move || {
                    let v = vf_tok.load(Ordering::SeqCst);
                    async move {
                        Json(json!({
                            "slot": 480_000_010u64,
                            "known": true,
                            "stale": false,
                            "bankHashVerified": v,
                            "tokens": []
                        }))
                    }
                }),
            );

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let srv = tokio::spawn(async move {
            let _ = axum::serve(listener, router).await;
        });

        let (engine, db, _dir) = build_engine(format!("http://{addr}"), "");
        db.put_account(
            &acct_pk,
            &StoredAccount {
                slot: 480_000_000,
                lamports: 1_000_000_000,
                owner: SYSTEM_PROGRAM_ID,
                executable: false,
                rent_epoch: 0,
                sure: false,
                stale: true,
                data: Vec::new(),
            },
        )
        .unwrap();

        write_through_svm_accounts(
            &db,
            false,
            vec![(
                acct_pk,
                StoredAccount {
                    slot: 480_000_010,
                    lamports: 9_999_000_000,
                    owner: SYSTEM_PROGRAM_ID,
                    executable: false,
                    rent_epoch: 0,
                    sure: true,
                    stale: false,
                    data: Vec::new(),
                },
            )],
        )
        .await;
        let still_stale = db.get_account(&acct_pk).unwrap().unwrap();
        assert!(still_stale.stale, "unverified write-through must never clear stale");
        assert!(!still_stale.sure, "unverified write-through must never mark sure=true");
        assert_eq!(still_stale.lamports, 1_000_000_000);

        // With SVM reporting `bankHashVerified: false`, ALL RPC reads MUST fail with `-32016`
        // + `error.data.staleAccounts` and leave RocksDB untouched!
        let headers = HeaderMap::new();
        let batch_unver = serde_json::to_vec(&json!([
            { "jsonrpc": "2.0", "id": 1, "method": "getBalance", "params": [acct_b58] },
            { "jsonrpc": "2.0", "id": 2, "method": "getAccountInfo", "params": [acct_b58] },
            { "jsonrpc": "2.0", "id": 3, "method": "getMultipleAccounts", "params": [[acct_b58]] },
            { "jsonrpc": "2.0", "id": 4, "method": "getTokenAccountsByOwner", "params": [tok_owner_b58, { "programId": SPL_TOKEN_PROGRAM_STR }] }
        ]))
        .unwrap();
        let (_, _, res_u) =
            read_response_json(engine.handle_post(&headers, Bytes::from(batch_unver)).await).await;
        for idx in 0..4 {
            assert_eq!(res_u[idx]["error"]["code"], ERR_ACCOUNT_STALE);
            assert!(
                !res_u[idx]["error"]["data"]["staleAccounts"]
                    .as_array()
                    .unwrap()
                    .is_empty(),
                "call {idx} must include error.data.staleAccounts: {}",
                res_u[idx]
            );
        }
        let after_unver = db.get_account(&acct_pk).unwrap().unwrap();
        assert!(after_unver.stale && !after_unver.sure);

        // Flip mock SVM to `bankHashVerified: true`: now getBalance succeeds and writes through!
        verified_flag.store(true, Ordering::SeqCst);
        let req_ok = Bytes::from(
            serde_json::to_vec(&json!({
                "jsonrpc": "2.0",
                "id": 5,
                "method": "getBalance",
                "params": [acct_b58]
            }))
            .unwrap(),
        );
        let (_, _, res_ok) = read_response_json(engine.handle_post(&headers, req_ok).await).await;
        assert_eq!(res_ok["result"]["value"], 9_999_000_000u64);
        let after_ver = db.get_account(&acct_pk).unwrap().unwrap();
        assert!(after_ver.sure && !after_ver.stale);
        assert_eq!(after_ver.lamports, 9_999_000_000u64);

        srv.abort();
    }

    #[tokio::test]
    async fn audit2_item2b_get_signatures_for_address_honest_unverified_handling() {
        let (engine, db, _dir) = build_engine(String::new(), "");
        let headers = HeaderMap::new();

        let signer = [0xB1u8; 32];
        let signer_b58 = encode_pubkey(&signer);
        let (raw_ver, sig_ver_b58) = build_minimal_signed_tx(0xB1);
        let (raw_unver, sig_unver_b58) = build_minimal_signed_tx(0xB2);
        let sig_ver = decode_signature(&sig_ver_b58).unwrap();
        let sig_unver = decode_signature(&sig_unver_b58).unwrap();

        db.put_block_and_txs(
            &StoredBlock {
                slot: 481_000_010,
                blockhash: encode_pubkey(&[0xB9u8; 32]),
                parent_slot: 481_000_009,
                block_time: 1_776_000_010,
                tx_count: 2,
                signatures: vec![sig_ver_b58.clone(), sig_unver_b58.clone()],
            },
            &[
                StoredTx {
                    signature: sig_ver,
                    slot: 481_000_010,
                    tx_index: 0,
                    block_time: 1_776_000_010,
                    fee: 5_000,
                    err: None,
                    exec_verified: true,
                    signers: vec![signer],
                    writable: vec![signer],
                    programs: vec![SYSTEM_PROGRAM_ID],
                    raw: raw_ver,
                },
                StoredTx {
                    signature: sig_unver,
                    slot: 481_000_010,
                    tx_index: 1,
                    block_time: 1_776_000_010,
                    fee: 5_000,
                    err: None,
                    exec_verified: false,
                    signers: vec![signer],
                    writable: vec![signer],
                    programs: vec![SYSTEM_PROGRAM_ID],
                    raw: raw_unver,
                },
            ],
        )
        .unwrap();

        // 1. Default (`includeUnverified` absent or `false`): MUST return `-32016` with `unverifiedSignatures`!
        let req_def = serde_json::to_vec(&json!([
            { "jsonrpc": "2.0", "id": 1, "method": "getSignaturesForAddress", "params": [signer_b58] },
            { "jsonrpc": "2.0", "id": 2, "method": "getSignaturesForAddress", "params": [signer_b58, { "includeUnverified": false }] }
        ]))
        .unwrap();
        let (_, _, res_def) =
            read_response_json(engine.handle_post(&headers, Bytes::from(req_def)).await).await;
        for idx in 0..2 {
            assert_eq!(res_def[idx]["error"]["code"], ERR_ACCOUNT_STALE);
            assert!(res_def[idx]["error"]["message"]
                .as_str()
                .unwrap()
                .contains("unverified"));
            let unv = res_def[idx]["error"]["data"]["unverifiedSignatures"]
                .as_array()
                .expect("error.data.unverifiedSignatures array");
            assert_eq!(unv.len(), 1);
            assert_eq!(unv[0]["signature"], sig_unver_b58);
            assert_eq!(unv[0]["slot"], 481_000_010u64);
        }

        // 2. With `includeUnverified: true`: unverified row has `execVerified: false` and OMITS `err` completely!
        let req_inc = Bytes::from(
            serde_json::to_vec(&json!({
                "jsonrpc": "2.0",
                "id": 3,
                "method": "getSignaturesForAddress",
                "params": [signer_b58, { "includeUnverified": true }]
            }))
            .unwrap(),
        );
        let (_, _, res_inc) = read_response_json(engine.handle_post(&headers, req_inc).await).await;
        let rows = res_inc["result"].as_array().unwrap();
        assert_eq!(rows.len(), 2);

        let row_unver = rows
            .iter()
            .find(|r| r["signature"] == sig_unver_b58)
            .expect("unverified row present");
        assert_eq!(row_unver["execVerified"], false);
        assert!(
            !row_unver.as_object().unwrap().contains_key("err"),
            "unverified signature row MUST omit `err` field completely, got {row_unver}"
        );

        let row_ver = rows
            .iter()
            .find(|r| r["signature"] == sig_ver_b58)
            .expect("verified row present");
        assert_eq!(row_ver["execVerified"], true);
        assert!(row_ver.as_object().unwrap().contains_key("err"));
        assert!(row_ver["err"].is_null());
    }

    #[tokio::test]
    async fn audit2_item2c_get_signature_statuses_never_returns_null_for_known_unverified() {
        let (engine, db, _dir) = build_engine(String::new(), "");
        let headers = HeaderMap::new();

        let signer = [0xC1u8; 32];
        let (raw_ver, sig_ver_b58) = build_minimal_signed_tx(0xC1);
        let (raw_unver, sig_unver_b58) = build_minimal_signed_tx(0xC2);
        let sig_ver = decode_signature(&sig_ver_b58).unwrap();
        let sig_unver = decode_signature(&sig_unver_b58).unwrap();
        let sig_unknown_b58 = encode_signature(&[0xC9u8; 64]);

        db.put_block_and_txs(
            &StoredBlock {
                slot: 482_000_050,
                blockhash: encode_pubkey(&[0xC8u8; 32]),
                parent_slot: 482_000_049,
                block_time: 1_776_000_050,
                tx_count: 2,
                signatures: vec![sig_ver_b58.clone(), sig_unver_b58.clone()],
            },
            &[
                StoredTx {
                    signature: sig_ver,
                    slot: 482_000_050,
                    tx_index: 0,
                    block_time: 1_776_000_050,
                    fee: 5_000,
                    err: None,
                    exec_verified: true,
                    signers: vec![signer],
                    writable: vec![signer],
                    programs: vec![SYSTEM_PROGRAM_ID],
                    raw: raw_ver,
                },
                StoredTx {
                    signature: sig_unver,
                    slot: 482_000_050,
                    tx_index: 1,
                    block_time: 1_776_000_050,
                    fee: 5_000,
                    err: None,
                    exec_verified: false,
                    signers: vec![signer],
                    writable: vec![signer],
                    programs: vec![SYSTEM_PROGRAM_ID],
                    raw: raw_unver,
                },
            ],
        )
        .unwrap();

        // 1. Default (`includeUnverified` absent): known unverified tx MUST return `-32016` with
        //    `error.data.unverifiedSignatures = [{ "signature": ..., "slot": N }]` — NEVER `null`!
        let req_def = Bytes::from(
            serde_json::to_vec(&json!({
                "jsonrpc": "2.0",
                "id": 1,
                "method": "getSignatureStatuses",
                "params": [[sig_unver_b58, sig_unknown_b58]]
            }))
            .unwrap(),
        );
        let (_, _, res_def) = read_response_json(engine.handle_post(&headers, req_def).await).await;
        assert_eq!(res_def["error"]["code"], ERR_ACCOUNT_STALE);
        let unv = res_def["error"]["data"]["unverifiedSignatures"]
            .as_array()
            .expect("unverifiedSignatures array");
        assert_eq!(unv.len(), 1);
        assert_eq!(unv[0]["signature"], sig_unver_b58);
        assert_eq!(unv[0]["slot"], 482_000_050u64);

        // 2. With `includeUnverified: true`:
        //    - known unverified tx returns `{ slot, confirmations, confirmationStatus, execVerified: false }` WITHOUT `err` or `status`
        //    - known verified tx returns full status with `err` and `status`
        //    - genuinely unseen signature returns `null`
        let req_inc = Bytes::from(
            serde_json::to_vec(&json!({
                "jsonrpc": "2.0",
                "id": 2,
                "method": "getSignatureStatuses",
                "params": [[sig_unver_b58, sig_ver_b58, sig_unknown_b58], { "includeUnverified": true }]
            }))
            .unwrap(),
        );
        let (_, _, res_inc) = read_response_json(engine.handle_post(&headers, req_inc).await).await;
        let vals = res_inc["result"]["value"].as_array().unwrap();
        assert_eq!(vals.len(), 3);

        let st_unver = vals[0].as_object().expect("unverified status object");
        assert_eq!(st_unver["slot"], 482_000_050u64);
        assert_eq!(st_unver["execVerified"], false);
        assert!(st_unver.contains_key("confirmations"));
        assert!(st_unver.contains_key("confirmationStatus"));
        assert!(
            !st_unver.contains_key("err") && !st_unver.contains_key("status"),
            "unverified status must omit err and status, got {:?}",
            st_unver
        );

        assert_eq!(vals[1]["slot"], 482_000_050u64);
        assert!(vals[1]["err"].is_null());
        assert!(vals[1]["status"]["Ok"].is_null());
        assert!(vals[2].is_null(), "only genuinely unknown signature may return null");
    }

    #[tokio::test]
    async fn audit2_item4d_get_token_largest_accounts_real_decimals_and_refuses_stale_holders() {
        let (engine, db, _dir) = build_engine(String::new(), "");
        let headers = HeaderMap::new();

        let missing_mint = [0xD1u8; 32];
        let missing_mint_b58 = encode_pubkey(&missing_mint);
        let mint = [0xD2u8; 32];
        let mint_b58 = encode_pubkey(&mint);
        let owner_a = [0xD3u8; 32];
        let owner_b = [0xD4u8; 32];
        let ata_a = [0xD5u8; 32];
        let ata_b = [0xD6u8; 32];
        let ata_a_b58 = encode_pubkey(&ata_a);

        db.set_snapshot_ready(483_000_000).unwrap();

        // 1. Missing mint account -> MUST return `-32016` with `staleAccounts: [missing_mint]`, NEVER invent 0 decimals!
        let req_missing = Bytes::from(
            serde_json::to_vec(&json!({
                "jsonrpc": "2.0",
                "id": 1,
                "method": "getTokenLargestAccounts",
                "params": [missing_mint_b58]
            }))
            .unwrap(),
        );
        let (_, _, res_miss) =
            read_response_json(engine.handle_post(&headers, req_missing).await).await;
        assert_eq!(res_miss["error"]["code"], ERR_ACCOUNT_STALE);
        assert_eq!(
            res_miss["error"]["data"]["staleAccounts"],
            json!([missing_mint_b58])
        );

        // 2. Seed mint (decimals=6, COLD in hot RAM cache!) + two holders, then mark top holder `ata_a` STALE.
        db.put_accounts_batch(&[
            (
                mint,
                StoredAccount {
                    slot: 483_000_000,
                    lamports: 1_461_600,
                    owner: SPL_TOKEN_PROGRAM_ID,
                    executable: false,
                    rent_epoch: 0,
                    sure: true,
                    stale: false,
                    data: make_mint_data(6, 10_000_000_000, None),
                },
            ),
            (
                ata_a,
                StoredAccount {
                    slot: 483_000_000,
                    lamports: 2_039_280,
                    owner: SPL_TOKEN_PROGRAM_ID,
                    executable: false,
                    rent_epoch: 0,
                    sure: true,
                    stale: false,
                    data: make_token_account_data(mint, owner_a, 9_000_000),
                },
            ),
            (
                ata_b,
                StoredAccount {
                    slot: 483_000_000,
                    lamports: 2_039_280,
                    owner: SPL_TOKEN_PROGRAM_ID,
                    executable: false,
                    rent_epoch: 0,
                    sure: true,
                    stale: false,
                    data: make_token_account_data(mint, owner_b, 2_000_000),
                },
            ),
        ])
        .unwrap();
        db.mark_accounts_stale(&[ata_a], 483_000_005).unwrap();

        let req_stale_holder = Bytes::from(
            serde_json::to_vec(&json!({
                "jsonrpc": "2.0",
                "id": 2,
                "method": "getTokenLargestAccounts",
                "params": [mint_b58]
            }))
            .unwrap(),
        );
        let (_, _, res_sh) =
            read_response_json(engine.handle_post(&headers, req_stale_holder.clone()).await).await;
        assert_eq!(res_sh["error"]["code"], ERR_ACCOUNT_STALE);
        let stale_list = res_sh["error"]["data"]["staleAccounts"]
            .as_array()
            .expect("staleAccounts array");
        assert!(
            stale_list.iter().any(|v| v == &ata_a_b58),
            "stale top holder must appear in error.data.staleAccounts, got {res_sh}"
        );

        // 3. Refresh `ata_a` to fresh: MUST return real decimals=6 via `get_mint_decimals_batch`!
        db.put_account(
            &ata_a,
            &StoredAccount {
                slot: 483_000_006,
                lamports: 2_039_280,
                owner: SPL_TOKEN_PROGRAM_ID,
                executable: false,
                rent_epoch: 0,
                sure: true,
                stale: false,
                data: make_token_account_data(mint, owner_a, 9_000_000),
            },
        )
        .unwrap();

        let (_, _, res_ok) =
            read_response_json(engine.handle_post(&headers, req_stale_holder).await).await;
        let holders = res_ok["result"]["value"].as_array().unwrap();
        assert_eq!(holders.len(), 2);
        assert_eq!(holders[0]["address"], ata_a_b58);
        assert_eq!(holders[0]["decimals"], 6);
        assert_eq!(holders[0]["amount"], "9000000");
        assert_eq!(holders[0]["uiAmountString"], "9");
        assert_eq!(holders[1]["decimals"], 6);
        assert_eq!(holders[1]["uiAmountString"], "2");
    }

    #[tokio::test]
    async fn audit2_item4f_real_supply_inflation_cluster_nodes_and_delegate_accounts() {
        let peer_obj_pk = encode_pubkey(&[0xF1u8; 32]);
        let peer_tup_pk = encode_pubkey(&[0xF2u8; 32]);
        let me_pk = encode_pubkey(&[0xF3u8; 32]);

        let p_obj = peer_obj_pk.clone();
        let p_tup = peer_tup_pk.clone();
        let me_c = me_pk.clone();
        let mock_node = Router::new()
            .route(
                "/live",
                get(move || {
                    let me = me_c.clone();
                    async move {
                        Json(json!({
                            "slot": 467_000_000u64,
                            "me": me,
                            "gossip": "198.51.100.1:8001",
                            "tpu": "198.51.100.1:8003",
                            "tpuQuic": "198.51.100.1:8009",
                            "shredVersion": 50093u16
                        }))
                    }
                }),
            )
            .route(
                "/nodes",
                get(move || {
                    let po = p_obj.clone();
                    let pt = p_tup.clone();
                    async move {
                        Json(json!({
                            "at": 1_776_000_000_000u64,
                            "shredVersion": 50093u16,
                            "nodes": [
                                {
                                    "pubkey": po,
                                    "gossip": "203.0.113.10:8001",
                                    "tpu": "203.0.113.10:8003",
                                    "tpuQuic": "203.0.113.10:8009",
                                    "rpc": "203.0.113.10:8899",
                                    "pubsub": "203.0.113.10:8900",
                                    "version": "2.2.14",
                                    "featureSet": 3294202862u64,
                                    "shredVersion": 50093u16
                                },
                                [2, pt, 2, "2.2.12", 4.5, 1, "203.0.113.20:8001", "203.0.113.20:8003", "203.0.113.20:8899", 3294202862u64, 50093u16]
                            ]
                        }))
                    }
                }),
            );
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let srv = tokio::spawn(async move {
            let _ = axum::serve(listener, mock_node).await;
        });

        let (engine, db, _dir) = build_engine(format!("http://{addr}"), "");
        let headers = HeaderMap::new();

        // 1. Before bank supply / inflation loaded: MUST return `-32016`, NEVER fake total stake or hardcoded inflation!
        let pre_batch = serde_json::to_vec(&json!([
            { "jsonrpc": "2.0", "id": 1, "method": "getSupply" },
            { "jsonrpc": "2.0", "id": 2, "method": "getInflationGovernor" },
            { "jsonrpc": "2.0", "id": 3, "method": "getInflationRate" }
        ]))
        .unwrap();
        let (_, _, res_pre) =
            read_response_json(engine.handle_post(&headers, Bytes::from(pre_batch)).await).await;
        for idx in 0..3 {
            assert_eq!(
                res_pre[idx]["error"]["code"], ERR_ACCOUNT_STALE,
                "unloaded economic RPC #{idx} must return -32016, got {}",
                res_pre[idx]
            );
        }

        // 2. Persist real mainnet bank capitalization (640.1M SOL) & inflation (foundation = 0.0)
        //    plus mainnet full_inflation feature activation account (slot 64_800_004 / epoch 150).
        let real_supply: u64 = 640_100_000_000_000_000;
        db.put_bank_supply(real_supply).unwrap();
        let infl_cfg = crate::manifest::BankInflationConfig {
            initial: 0.08,
            terminal: 0.015,
            taper: 0.15,
            foundation: 0.0,
            foundation_term: 0.0,
            slots_per_year: 78_892_314.9839999973773956,
            inflation_start_slot: None,
        };
        let infl_bytes = crate::manifest::encode_bank_inflation_json(&infl_cfg).unwrap();
        db.put_bank_inflation(&infl_bytes).unwrap();

        let full_infl_feature =
            decode_pubkey("7XRJcS5Ud5vxGB54JbK9N2vBZVwnwdBNeJW1ibRgD9gx").unwrap();
        let mut feat_data = vec![0u8; 9];
        feat_data[0] = 1; // Option::Some
        feat_data[1..9].copy_from_slice(&64_800_004u64.to_le_bytes());
        db.put_account(
            &full_infl_feature,
            &StoredAccount {
                slot: 467_000_000,
                lamports: 1_000_000,
                owner: decode_pubkey("Feature111111111111111111111111111111111111").unwrap(),
                executable: false,
                rent_epoch: 0,
                sure: true,
                stale: false,
                data: feat_data,
            },
        )
        .unwrap();
        db.set_snapshot_ready(467_000_000).unwrap();

        let post_batch = serde_json::to_vec(&json!([
            { "jsonrpc": "2.0", "id": 10, "method": "getSupply" },
            { "jsonrpc": "2.0", "id": 11, "method": "getInflationGovernor" },
            { "jsonrpc": "2.0", "id": 12, "method": "getInflationRate" },
            { "jsonrpc": "2.0", "id": 13, "method": "getClusterNodes" }
        ]))
        .unwrap();
        let (_, _, res_post) =
            read_response_json(engine.handle_post(&headers, Bytes::from(post_batch)).await).await;
        assert_eq!(res_post[0]["result"]["value"]["total"], real_supply);
        assert_eq!(res_post[1]["result"]["foundation"], 0.0);
        assert_eq!(res_post[1]["result"]["foundationTerm"], 0.0);
        assert_eq!(res_post[1]["result"]["initial"], 0.08);
        assert_eq!(res_post[2]["result"]["foundation"], 0.0);
        assert_eq!(res_post[2]["result"]["epoch"], 1_081u64);
        let rate_total = res_post[2]["result"]["total"].as_f64().unwrap();
        assert!(
            (rate_total - 0.0349).abs() < 0.0005,
            "expected mainnet inflation total ~0.0349 at epoch 1081, got {rate_total}"
        );
        assert_eq!(res_post[2]["result"]["validator"].as_f64().unwrap(), rate_total);

        // getClusterNodes must populate full peer fields (no null endpoints when known!)
        let nodes = res_post[3]["result"].as_array().unwrap();
        let n_obj = nodes.iter().find(|n| n["pubkey"] == peer_obj_pk).unwrap();
        assert_eq!(n_obj["gossip"], "203.0.113.10:8001");
        assert_eq!(n_obj["tpu"], "203.0.113.10:8003");
        assert_eq!(n_obj["rpc"], "203.0.113.10:8899");
        assert_eq!(n_obj["featureSet"], 3294202862u64);
        assert_eq!(n_obj["shredVersion"], 50093u64);
        assert_eq!(n_obj["version"], "2.2.14");

        let n_tup = nodes.iter().find(|n| n["pubkey"] == peer_tup_pk).unwrap();
        assert_eq!(n_tup["gossip"], "203.0.113.20:8001");
        assert_eq!(n_tup["tpu"], "203.0.113.20:8003");
        assert_eq!(n_tup["rpc"], "203.0.113.20:8899");
        assert_eq!(n_tup["featureSet"], 3294202862u64);
        assert_eq!(n_tup["shredVersion"], 50093u64);
        assert_eq!(n_tup["version"], "2.2.12");

        // 3. `getTokenAccountsByDelegate` across SPL Token & Token-2022, ignoring COption::None,
        //    and refusing stale delegated accounts with `-32016` + `staleAccounts`!
        let delegate = [0xE1u8; 32];
        let delegate_b58 = encode_pubkey(&delegate);
        let owner = [0xE2u8; 32];
        let mint = [0xE3u8; 32];
        let mint_b58 = encode_pubkey(&mint);
        let ata_spl = [0xE4u8; 32];
        let ata_none_dirty = [0xE5u8; 32];
        let ata_t22 = [0xE6u8; 32];

        let mut d_spl = make_token_account_data(mint, owner, 4_000_000);
        d_spl[72..76].copy_from_slice(&1u32.to_le_bytes()); // COption::Some
        d_spl[76..108].copy_from_slice(&delegate);
        d_spl[121..129].copy_from_slice(&1_500_000u64.to_le_bytes());

        // COption::None (tag=0) with matching delegate pubkey bytes left over -> MUST NOT match!
        let mut d_none = make_token_account_data(mint, owner, 5_000_000);
        d_none[72..76].copy_from_slice(&0u32.to_le_bytes());
        d_none[76..108].copy_from_slice(&delegate);

        let mut d_t22 = make_token_account_data(mint, owner, 7_000_000);
        d_t22[72..76].copy_from_slice(&1u32.to_le_bytes());
        d_t22[76..108].copy_from_slice(&delegate);
        d_t22[121..129].copy_from_slice(&2_000_000u64.to_le_bytes());

        db.put_accounts_batch(&[
            (
                mint,
                StoredAccount {
                    slot: 467_000_000,
                    lamports: 1_461_600,
                    owner: SPL_TOKEN_PROGRAM_ID,
                    executable: false,
                    rent_epoch: 0,
                    sure: true,
                    stale: false,
                    data: make_mint_data(6, 1_000_000_000, None),
                },
            ),
            (
                ata_spl,
                StoredAccount {
                    slot: 467_000_000,
                    lamports: 2_039_280,
                    owner: SPL_TOKEN_PROGRAM_ID,
                    executable: false,
                    rent_epoch: 0,
                    sure: true,
                    stale: false,
                    data: d_spl,
                },
            ),
            (
                ata_none_dirty,
                StoredAccount {
                    slot: 467_000_000,
                    lamports: 2_039_280,
                    owner: SPL_TOKEN_PROGRAM_ID,
                    executable: false,
                    rent_epoch: 0,
                    sure: true,
                    stale: false,
                    data: d_none,
                },
            ),
            (
                ata_t22,
                StoredAccount {
                    slot: 467_000_000,
                    lamports: 2_039_280,
                    owner: TOKEN_2022_PROGRAM_ID,
                    executable: false,
                    rent_epoch: 0,
                    sure: true,
                    stale: false,
                    data: d_t22,
                },
            ),
        ])
        .unwrap();

        let del_req = serde_json::to_vec(&json!([
            { "jsonrpc": "2.0", "id": 20, "method": "getTokenAccountsByDelegate", "params": [delegate_b58, { "programId": SPL_TOKEN_PROGRAM_STR }, { "encoding": "jsonParsed" }] },
            { "jsonrpc": "2.0", "id": 21, "method": "getTokenAccountsByDelegate", "params": [delegate_b58, { "mint": mint_b58 }, { "encoding": "jsonParsed" }] }
        ]))
        .unwrap();
        let (_, _, del_res) =
            read_response_json(engine.handle_post(&headers, Bytes::from(del_req)).await).await;
        let spl_vals = del_res[0]["result"]["value"].as_array().unwrap();
        assert_eq!(spl_vals.len(), 1);
        assert_eq!(spl_vals[0]["pubkey"], encode_pubkey(&ata_spl));
        assert_eq!(
            spl_vals[0]["account"]["data"]["parsed"]["info"]["delegate"],
            delegate_b58
        );
        assert_eq!(
            spl_vals[0]["account"]["data"]["parsed"]["info"]["tokenAmount"]["decimals"],
            6
        );

        let mint_vals = del_res[1]["result"]["value"].as_array().unwrap();
        assert_eq!(mint_vals.len(), 2);

        // Marking `ata_spl` stale must cause `getTokenAccountsByDelegate` to return `-32016` with `staleAccounts`.
        db.mark_accounts_stale(&[ata_spl], 467_000_005).unwrap();
        let del_stale_req = Bytes::from(
            serde_json::to_vec(&json!({
                "jsonrpc": "2.0",
                "id": 22,
                "method": "getTokenAccountsByDelegate",
                "params": [delegate_b58, { "programId": SPL_TOKEN_PROGRAM_STR }]
            }))
            .unwrap(),
        );
        let (_, _, del_stale_res) =
            read_response_json(engine.handle_post(&headers, del_stale_req).await).await;
        assert_eq!(del_stale_res["error"]["code"], ERR_ACCOUNT_STALE);
        assert_eq!(
            del_stale_res["error"]["data"]["staleAccounts"],
            json!([encode_pubkey(&ata_spl)])
        );

        srv.abort();
    }

    #[tokio::test]
    async fn audit2_item4g_stale_error_always_populates_stale_accounts_across_all_8_methods() {
        let (engine, db, _dir) = build_engine(String::new(), "");
        let headers = HeaderMap::new();

        let stale_wallet = [0x71u8; 32];
        let stale_mint = [0x72u8; 32];
        let stale_owner = [0x73u8; 32];
        let stale_delegate = [0x74u8; 32];
        let stale_ata = [0x75u8; 32];

        let mut ata_data = make_token_account_data(stale_mint, stale_owner, 5_000_000);
        ata_data[72..76].copy_from_slice(&1u32.to_le_bytes());
        ata_data[76..108].copy_from_slice(&stale_delegate);

        db.put_accounts_batch(&[
            (
                stale_wallet,
                StoredAccount {
                    slot: 484_000_000,
                    lamports: 1_000_000_000,
                    owner: SYSTEM_PROGRAM_ID,
                    executable: false,
                    rent_epoch: 0,
                    sure: true,
                    stale: false,
                    data: Vec::new(),
                },
            ),
            (
                stale_mint,
                StoredAccount {
                    slot: 484_000_000,
                    lamports: 1_461_600,
                    owner: SPL_TOKEN_PROGRAM_ID,
                    executable: false,
                    rent_epoch: 0,
                    sure: true,
                    stale: false,
                    data: make_mint_data(6, 100_000_000, None),
                },
            ),
            (
                stale_ata,
                StoredAccount {
                    slot: 484_000_000,
                    lamports: 2_039_280,
                    owner: SPL_TOKEN_PROGRAM_ID,
                    executable: false,
                    rent_epoch: 0,
                    sure: true,
                    stale: false,
                    data: ata_data,
                },
            ),
        ])
        .unwrap();
        db.set_snapshot_ready(484_000_000).unwrap();
        db.mark_accounts_stale(&[stale_wallet, stale_mint, stale_ata], 484_000_005)
            .unwrap();

        let w_b58 = encode_pubkey(&stale_wallet);
        let m_b58 = encode_pubkey(&stale_mint);
        let o_b58 = encode_pubkey(&stale_owner);
        let d_b58 = encode_pubkey(&stale_delegate);
        let a_b58 = encode_pubkey(&stale_ata);

        let batch = serde_json::to_vec(&json!([
            { "jsonrpc": "2.0", "id": 1, "method": "getBalance", "params": [w_b58] },
            { "jsonrpc": "2.0", "id": 2, "method": "getAccountInfo", "params": [w_b58] },
            { "jsonrpc": "2.0", "id": 3, "method": "getMultipleAccounts", "params": [[w_b58, m_b58]] },
            { "jsonrpc": "2.0", "id": 4, "method": "getTokenAccountsByOwner", "params": [o_b58, { "programId": SPL_TOKEN_PROGRAM_STR }] },
            { "jsonrpc": "2.0", "id": 5, "method": "getTokenAccountBalance", "params": [a_b58] },
            { "jsonrpc": "2.0", "id": 6, "method": "getTokenSupply", "params": [m_b58] },
            { "jsonrpc": "2.0", "id": 7, "method": "getTokenLargestAccounts", "params": [m_b58] },
            { "jsonrpc": "2.0", "id": 8, "method": "getTokenAccountsByDelegate", "params": [d_b58, { "programId": SPL_TOKEN_PROGRAM_STR }] }
        ]))
        .unwrap();

        let (_, _, res) =
            read_response_json(engine.handle_post(&headers, Bytes::from(batch)).await).await;
        let expected_keys: [Vec<&str>; 8] = [
            vec![w_b58.as_str()],
            vec![w_b58.as_str()],
            vec![w_b58.as_str(), m_b58.as_str()],
            vec![a_b58.as_str()],
            vec![a_b58.as_str()],
            vec![m_b58.as_str()],
            vec![m_b58.as_str()],
            vec![a_b58.as_str()],
        ];
        for idx in 0..8 {
            assert_eq!(
                res[idx]["error"]["code"], ERR_ACCOUNT_STALE,
                "method #{idx} must return -32016, got {}",
                res[idx]
            );
            let stale_arr = res[idx]["error"]["data"]["staleAccounts"]
                .as_array()
                .unwrap_or_else(|| {
                    panic!("method #{idx} missing error.data.staleAccounts: {}", res[idx])
                });
            for expected in &expected_keys[idx] {
                assert!(
                    stale_arr.iter().any(|v| v.as_str() == Some(*expected)),
                    "method #{idx} error.data.staleAccounts must contain {expected}, got {:?}",
                    stale_arr
                );
            }
        }
    }

    #[tokio::test]
    async fn audit2_item6_and_item8_no_duplicate_rpc_rate_limiter_or_cf_ip_spoofing() {
        let (engine, _db, _dir) = build_engine(String::new(), "");

        // Spoofed `CF-Connecting-IP` must NOT trigger any duplicate 600/min or 60/min rate limiter in `rpc.rs`;
        // rate limiting is enforced solely by the single authoritative middleware in `http.rs`.
        let mut spoofed_headers = HeaderMap::new();
        spoofed_headers.insert(
            HeaderName::from_static("cf-connecting-ip"),
            HeaderValue::from_static("203.0.113.99"),
        );

        let health_req = Bytes::from_static(br#"{"jsonrpc":"2.0","id":1,"method":"getHealth"}"#);
        for i in 0..650 {
            let (st, _, body) =
                read_response_json(engine.handle_post(&spoofed_headers, health_req.clone()).await)
                    .await;
            assert_eq!(
                st,
                StatusCode::OK,
                "RpcEngine must not impose duplicate 600/min limit on request #{i}: {body}"
            );
        }

        let send_req = Bytes::from(
            serde_json::to_vec(&json!({
                "jsonrpc": "2.0",
                "id": 2,
                "method": "sendTransaction",
                "params": ["invalid"]
            }))
            .unwrap(),
        );
        for i in 0..70 {
            let (st, _, body) =
                read_response_json(engine.handle_post(&spoofed_headers, send_req.clone()).await)
                    .await;
            assert_eq!(
                st,
                StatusCode::OK,
                "RpcEngine must not impose duplicate 60/min write limit on request #{i}: {body}"
            );
            assert_eq!(body["error"]["code"], ERR_INVALID_PARAMS);
        }
    }
}
