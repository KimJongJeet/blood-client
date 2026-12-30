use crate::db::StateDb;
use crate::events::{SubscriptionHub, WsStats};
use crate::jito::{
    BundleStatusesResult, InflightBundleStatusesResult, JitoRelay, JitoRpcError,
    JITO_TIP_ACCOUNTS,
};
use crate::proof::{
    build_epoch_validators_json, build_tier1_block_proof_json, build_tier2_account_proof_json,
    build_unanchored_block_fallback_json, encode_hex, PROOF_TIER_ATTESTATION, PROOF_TIER_L1,
};
use crate::rpc::{
    extract_client_ip, handle_rpc_get, handle_rpc_options, handle_rpc_post, RpcEngine, RpcGetQuery,
};
use crate::schedule::{ScheduleManager, ScheduleStatusResponse};
use crate::snapshot::{run_snapshot_bootstrap, SnapshotConfig};
use crate::solana::{parse_transaction, parse_upgradeable_programdata_address};
use crate::types::{
    decode_base58_32, decode_pubkey, decode_signature, encode_pubkey, encode_signature,
    SnapshotProgress, StateStats, StoredAccount, SPL_TOKEN_PROGRAM_ID, SYSTEM_PROGRAM_ID,
    TOKEN_2022_PROGRAM_ID, TOKEN_PROGRAM_TAG_2022, TOKEN_PROGRAM_TAG_SPL,
};
use crate::zk::ZkWatcher;
use axum::body::Bytes;
use axum::extract::ws::WebSocketUpgrade;
use axum::extract::{ConnectInfo, DefaultBodyLimit, Path, Query, State};
use axum::http::{HeaderMap, HeaderName, HeaderValue, Request, StatusCode};
use axum::middleware::{self, Next};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use base64::Engine as _;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{HashMap, HashSet, VecDeque};
use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::path::PathBuf;
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};
use subtle::ConstantTimeEq;
use tokio::io::AsyncWriteExt;
use tokio::sync::{RwLock, Semaphore};
use tracing::{error, info, warn};

const MAX_ACCOUNTS_BATCH: usize = 100;
const MAX_STATUSES_BATCH: usize = 256;
const MAX_SEED_BATCH: usize = 100;
const MAX_SEED_ACCOUNT_DATA: usize = 10 * 1024 * 1024;
const SEED_BODY_LIMIT: usize = 8 * 1024 * 1024;
const RPC_BODY_LIMIT: usize = 262_144;
const DEFAULT_TOKENS_LIMIT: usize = 200;
const MAX_TOKENS_LIMIT: usize = 500;
const DEFAULT_SIGS_LIMIT: usize = 50;
const MAX_SIGS_LIMIT: usize = 1_000;
const BS01_MAGIC: &[u8; 4] = b"BS01";
const JITO_ERR_INVALID_PARAMS: i64 = -32602;
const JITO_ERR_RATE_LIMITED: i64 = -32097;
const JITO_ERR_SERVER: i64 = -32000;

const DEFAULT_BLOOD_SVM_BIN: &str = "/opt/bloodclient/svm";
const TRACE_MAX_CONCURRENCY: usize = 2;
const TRACE_TIMEOUT: Duration = Duration::from_millis(250);
const TRACE_REPLAY_BODY_LIMIT: usize = 262_144;
const TRACE_MAX_TOTAL_ACCOUNT_BYTES: usize = 32 * 1024 * 1024;
const TRACE_MAX_OVERRIDES: usize = 64;
const PHYSICS_FRESH_TTL: Duration = Duration::from_millis(500);
const PHYSICS_STALE_WINDOW: Duration = Duration::from_secs(5);
const PHYSICS_SLOT_CACHE_TTL: Duration = Duration::from_secs(30);
const PHYSICS_SLOT_CACHE_CAP: usize = 256;

const TRACE_SYSVARS: [[u8; 32]; 6] = [
    decode_base58_32("SysvarC1ock11111111111111111111111111111111"),
    decode_base58_32("SysvarRent111111111111111111111111111111111"),
    decode_base58_32("SysvarEpochSchedu1e111111111111111111111111"),
    decode_base58_32("SysvarS1otHashes11111111111111111111111111"),
    decode_base58_32("SysvarRecentB1ockHashes11111111111111111111"),
    decode_base58_32("SysvarStakeHistory1111111111111111111111111"),
];

#[derive(Clone)]
struct CachedPhysicsBody {
    body: Bytes,
    fetched_at: Instant,
}

#[derive(Default)]
struct PhysicsSlotCache {
    entries: HashMap<u64, CachedPhysicsBody>,
    fifo: VecDeque<u64>,
}

/// Shared runtime state for `/v1/physics` SWR caching and bounded local `svm trace` execution.
pub struct TracePhysicsRuntime {
    svm_bin: PathBuf,
    trace_sem: Arc<Semaphore>,
    trace_timeout: Duration,
    node_client: reqwest::Client,
    physics_latest: Arc<parking_lot::RwLock<Option<CachedPhysicsBody>>>,
    physics_refreshing: Arc<AtomicBool>,
    physics_by_slot: Arc<parking_lot::RwLock<PhysicsSlotCache>>,
}

impl TracePhysicsRuntime {
    pub fn from_env() -> Self {
        let bin = std::env::var("BLOOD_SVM_BIN")
            .ok()
            .map(|v| v.trim().to_string())
            .filter(|v| !v.is_empty())
            .unwrap_or_else(|| DEFAULT_BLOOD_SVM_BIN.to_string());
        Self::with_config(PathBuf::from(bin), TRACE_MAX_CONCURRENCY, TRACE_TIMEOUT)
    }

    pub fn with_config(svm_bin: PathBuf, max_concurrency: usize, trace_timeout: Duration) -> Self {
        let node_client = reqwest::Client::builder()
            .connect_timeout(Duration::from_millis(300))
            .timeout(Duration::from_millis(1_500))
            .build()
            .unwrap_or_else(|_| reqwest::Client::new());
        Self {
            svm_bin,
            trace_sem: Arc::new(Semaphore::new(max_concurrency.max(1))),
            trace_timeout,
            node_client,
            physics_latest: Arc::new(parking_lot::RwLock::new(None)),
            physics_refreshing: Arc::new(AtomicBool::new(false)),
            physics_by_slot: Arc::new(parking_lot::RwLock::new(PhysicsSlotCache::default())),
        }
    }

    pub fn svm_bin(&self) -> &std::path::Path {
        &self.svm_bin
    }

    fn insert_slot_physics(&self, slot: u64, body: Bytes) {
        let mut cache = self.physics_by_slot.write();
        if !cache.entries.contains_key(&slot) {
            if cache.entries.len() >= PHYSICS_SLOT_CACHE_CAP {
                if let Some(evicted) = cache.fifo.pop_front() {
                    cache.entries.remove(&evicted);
                }
            }
            cache.fifo.push_back(slot);
        }
        cache.entries.insert(
            slot,
            CachedPhysicsBody {
                body,
                fetched_at: Instant::now(),
            },
        );
    }
}

/// Shared application state for the Level 3 Blood State HTTP server.
pub struct AppState {
    pub db: Arc<StateDb>,
    pub hub: Arc<SubscriptionHub>,
    pub zk: Arc<ZkWatcher>,
    pub jito: Arc<JitoRelay>,
    pub schedule: Arc<ScheduleManager>,
    pub rpc: Arc<RpcEngine>,
    pub send_key: String,
    pub snapshot_progress: Arc<RwLock<SnapshotProgress>>,
    pub snapshot_active: Arc<AtomicBool>,
    pub snapshot_config: SnapshotConfig,
    pub trace: Arc<TracePhysicsRuntime>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct ErrorBody {
    ok: bool,
    error: String,
}

fn error_response(status: StatusCode, msg: impl Into<String>) -> (StatusCode, Json<ErrorBody>) {
    (
        status,
        Json(ErrorBody {
            ok: false,
            error: msg.into(),
        }),
    )
}

/// Constant-time `X-Send-Key` authentication check.
/// Returns `403 Forbidden` whenever `SEND_KEY` is configured and the request header is missing or mismatched.
fn verify_send_key(
    headers: &HeaderMap,
    expected: &str,
) -> Result<(), (StatusCode, Json<ErrorBody>)> {
    if expected.is_empty() {
        return Ok(());
    }
    let Some(provided) = headers.get("x-send-key").and_then(|v| v.to_str().ok()) else {
        return Err(error_response(
            StatusCode::FORBIDDEN,
            "missing X-Send-Key header",
        ));
    };
    if bool::from(provided.as_bytes().ct_eq(expected.as_bytes())) {
        Ok(())
    } else {
        Err(error_response(
            StatusCode::FORBIDDEN,
            "invalid X-Send-Key header",
        ))
    }
}

/// RAII guard ensuring `snapshot_active` is always cleared if the background bootstrap task exits or panics.
struct SnapshotActiveGuard(Arc<AtomicBool>);

impl Drop for SnapshotActiveGuard {
    fn drop(&mut self) {
        self.0.store(false, Ordering::Release);
    }
}

/// Spawns `run_snapshot_bootstrap` in the background if one is not already active.
/// Returns `true` if a new bootstrap task was launched, or `false` if one is already running.
pub fn spawn_snapshot_if_idle(state: &Arc<AppState>) -> bool {
    if state
        .snapshot_active
        .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
        .is_err()
    {
        return false;
    }

    let db = Arc::clone(&state.db);
    let cfg = state.snapshot_config.clone();
    let progress = Arc::clone(&state.snapshot_progress);
    let active = Arc::clone(&state.snapshot_active);

    tokio::spawn(async move {
        let _guard = SnapshotActiveGuard(Arc::clone(&active));
        if let Err(err) = run_snapshot_bootstrap(db, cfg, Arc::clone(&progress), active).await {
            error!(error = %format!("{err:#}"), "snapshot bootstrap failed");
            let mut p = progress.write().await;
            p.status = "error".to_string();
            p.last_error = Some(format!("{err:#}"));
        }
    });

    true
}

const DEFAULT_RPC_RATE_LIMIT_RPS: f64 = 120.0;
const RATE_LIMIT_MAX_BUCKETS: usize = 16_384;

#[derive(Debug, Clone, Copy)]
struct TokenBucketState {
    tokens: f64,
    last_refill: Instant,
}

/// In-process per-IP token-bucket rate limiter for all HTTP routes.
///
/// Respects `CF-Connecting-IP`, then the first IP in `X-Forwarded-For`, then peer socket IP,
/// and always exempts localhost loopback (`127.0.0.1` / `::1`) so local node and health checks
/// are never throttled.
pub struct IpTokenBucketLimiter {
    rps: f64,
    burst: f64,
    buckets: parking_lot::Mutex<HashMap<IpAddr, TokenBucketState>>,
}

impl IpTokenBucketLimiter {
    /// Creates a token-bucket rate limiter from `BLOOD_RPC_RATE_LIMIT_RPS` (default 120 RPS, burst 240).
    pub fn from_env() -> Self {
        let rps = std::env::var("BLOOD_RPC_RATE_LIMIT_RPS")
            .ok()
            .and_then(|v| v.trim().parse::<f64>().ok())
            .filter(|v| v.is_finite() && *v > 0.0)
            .unwrap_or(DEFAULT_RPC_RATE_LIMIT_RPS);
        Self::new(rps, rps * 2.0)
    }

    /// Creates a token-bucket rate limiter with explicit refill rate (`rps`) and maximum `burst`.
    pub fn new(rps: f64, burst: f64) -> Self {
        let safe_rps = if rps.is_finite() && rps > 0.0 {
            rps
        } else {
            DEFAULT_RPC_RATE_LIMIT_RPS
        };
        let safe_burst = if burst.is_finite() && burst >= 1.0 {
            burst
        } else {
            (safe_rps * 2.0).max(1.0)
        };
        Self {
            rps: safe_rps,
            burst: safe_burst,
            buckets: parking_lot::Mutex::new(HashMap::with_capacity(256)),
        }
    }

    /// Checks and consumes one token for `ip` at `now`. Loopback IPs are always exempt.
    pub fn check_ip(&self, ip: IpAddr, now: Instant) -> bool {
        if ip.is_loopback() {
            return true;
        }
        let mut map = self.buckets.lock();
        if !map.contains_key(&ip) && map.len() >= RATE_LIMIT_MAX_BUCKETS {
            // Evict idle buckets that have fully refilled to bound memory under IP-spoofing floods.
            let idle_cutoff = Duration::from_secs_f64((self.burst / self.rps).max(60.0));
            map.retain(|_, b| now.saturating_duration_since(b.last_refill) < idle_cutoff);
            if map.len() >= RATE_LIMIT_MAX_BUCKETS {
                let mut oldest: Vec<(Instant, IpAddr)> =
                    map.iter().map(|(&k, v)| (v.last_refill, k)).collect();
                oldest.sort_unstable_by_key(|&(ts, _)| ts);
                let drop_n = oldest
                    .len()
                    .min(64.max(map.len() - RATE_LIMIT_MAX_BUCKETS + 1));
                for (_, old_ip) in oldest.into_iter().take(drop_n) {
                    map.remove(&old_ip);
                }
            }
        }

        let bucket = map.entry(ip).or_insert(TokenBucketState {
            tokens: self.burst,
            last_refill: now,
        });
        let elapsed = now
            .saturating_duration_since(bucket.last_refill)
            .as_secs_f64();
        if elapsed > 0.0 {
            bucket.tokens = (bucket.tokens + elapsed * self.rps).min(self.burst);
            bucket.last_refill = now;
        }
        if bucket.tokens >= 1.0 {
            bucket.tokens -= 1.0;
            true
        } else {
            false
        }
    }
}

fn parse_ip_header_token(raw: &str) -> Option<IpAddr> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    if let Ok(ip) = trimmed.parse::<IpAddr>() {
        return Some(ip);
    }
    if let Ok(sa) = trimmed.parse::<SocketAddr>() {
        return Some(sa.ip());
    }
    None
}

/// Extracts client IP strictly prioritizing `CF-Connecting-IP`, then first `X-Forwarded-For`,
/// then peer socket address, falling back to localhost loopback.
pub fn extract_rate_limit_ip(headers: &HeaderMap, peer: Option<SocketAddr>) -> IpAddr {
    if let Some(cf_ip) = headers
        .get("cf-connecting-ip")
        .and_then(|v| v.to_str().ok())
        .and_then(parse_ip_header_token)
    {
        return cf_ip;
    }
    if let Some(xff) = headers.get("x-forwarded-for").and_then(|v| v.to_str().ok()) {
        for part in xff.split(',') {
            if let Some(ip) = parse_ip_header_token(part) {
                return ip;
            }
        }
    }
    if let Some(addr) = peer {
        return addr.ip();
    }
    IpAddr::V4(Ipv4Addr::LOCALHOST)
}

async fn rate_limit_middleware(
    State(limiter): State<Arc<IpTokenBucketLimiter>>,
    req: Request<axum::body::Body>,
    next: Next,
) -> Response {
    let peer = req
        .extensions()
        .get::<ConnectInfo<SocketAddr>>()
        .map(|ci| ci.0);
    let client_ip = extract_rate_limit_ip(req.headers(), peer);
    if !limiter.check_ip(client_ip, Instant::now()) {
        let mut resp = cors_json_response(
            StatusCode::TOO_MANY_REQUESTS,
            "no-store",
            None,
            serde_json::json!({
                "jsonrpc": "2.0",
                "id": Value::Null,
                "error": {
                    "code": -32005,
                    "message": "Rate limit exceeded. Slow down and retry."
                }
            })
            .to_string(),
        );
        resp.headers_mut().insert(
            HeaderName::from_static("retry-after"),
            HeaderValue::from_static("1"),
        );
        return resp;
    }
    next.run(req).await
}

/// Builds the Axum HTTP router serving all Level 3 Blood State endpoints under `/state/*`, `/ws`,
/// direct single-hop Solana JSON-RPC 2.0 on `/`, `/rpc`, and `/state/rpc` (including read-only
/// `GET /rpc?m=...`), idempotent HTTP/3 0-RTT CDN-cacheable `GET /v1/*` routes, and WebSocket
/// upgrade defense-in-depth on `GET /`, guarded by the per-IP token-bucket rate limiter.
pub fn build_router(state: Arc<AppState>) -> Router {
    build_router_with_rate_limiter(state, Arc::new(IpTokenBucketLimiter::from_env()))
}

/// Builds the Axum HTTP router with an explicit [`IpTokenBucketLimiter`] instance.
pub fn build_router_with_rate_limiter(
    state: Arc<AppState>,
    limiter: Arc<IpTokenBucketLimiter>,
) -> Router {
    // Attach the shared SubscriptionHub & ZkWatcher so RpcEngine reads 0-hop FeeOracle
    // snapshots, Light Protocol ZK state, and publishes `bloodStateSubscribe` deltas.
    state.rpc.attach_hub(Arc::clone(&state.hub));
    state.rpc.attach_zk(Arc::clone(&state.zk));

    let seed_route = post(handle_seed).layer(DefaultBodyLimit::max(SEED_BODY_LIMIT));
    let root_route = get(handle_root_get)
        .post(handle_rpc_post)
        .options(handle_rpc_options)
        .layer(DefaultBodyLimit::max(RPC_BODY_LIMIT));
    let rpc_route = || {
        get(handle_rpc_get)
            .post(handle_rpc_post)
            .options(handle_rpc_options)
            .layer(DefaultBodyLimit::max(RPC_BODY_LIMIT))
    };

    Router::new()
        .route("/", root_route)
        .route("/rpc", rpc_route())
        .route("/state/rpc", rpc_route())
        .route("/v1/slot", get(handle_v1_slot).options(handle_rpc_options))
        .route(
            "/v1/blockhash",
            get(handle_v1_blockhash).options(handle_rpc_options),
        )
        .route("/v1/fees", get(handle_v1_fees).options(handle_rpc_options))
        .route(
            "/v1/tip-floor",
            get(handle_v1_tip_floor).options(handle_rpc_options),
        )
        .route(
            "/v1/schedule",
            get(handle_v1_schedule).options(handle_rpc_options),
        )
        .route("/v1/live", get(handle_v1_live).options(handle_rpc_options))
        .route(
            "/v1/overview",
            get(handle_v1_overview).options(handle_rpc_options),
        )
        .route(
            "/v1/tx/:sig",
            get(handle_v1_tx).options(handle_rpc_options),
        )
        .route(
            "/v1/block/:slot",
            get(handle_v1_block).options(handle_rpc_options),
        )
        .route("/v1/shreds", get(handle_v1_shreds).options(handle_rpc_options))
        .route(
            "/v1/spec/status",
            get(handle_v1_spec_status).options(handle_rpc_options),
        )
        .route(
            "/v1/physics",
            get(handle_v1_physics).options(handle_rpc_options),
        )
        .route(
            "/v1/physics/:slot",
            get(handle_v1_physics_slot).options(handle_rpc_options),
        )
        .route(
            "/v1/trace/:sig",
            get(handle_v1_trace_sig).options(handle_rpc_options),
        )
        .route(
            "/v1/trace/replay",
            post(handle_v1_trace_replay)
                .options(handle_rpc_options)
                .layer(DefaultBodyLimit::max(TRACE_REPLAY_BODY_LIMIT)),
        )
        .route(
            "/v1/alpenglow",
            get(handle_v1_alpenglow).options(handle_rpc_options),
        )
        .route(
            "/v1/bankhash",
            get(handle_v1_bankhash).options(handle_rpc_options),
        )
        .route(
            "/v1/proof/epoch",
            get(handle_v1_proof_epoch).options(handle_rpc_options),
        )
        .route(
            "/v1/proof/block/:slot",
            get(handle_v1_proof_block).options(handle_rpc_options),
        )
        .route(
            "/v1/proof/tx/:sig",
            get(handle_v1_proof_tx).options(handle_rpc_options),
        )
        .route(
            "/v1/proof/account/:pubkey",
            get(handle_v1_proof_account).options(handle_rpc_options),
        )
        .route(
            "/v1/zk/status",
            get(handle_v1_zk_status).options(handle_rpc_options),
        )
        .route("/state/v1/slot", get(handle_v1_slot).options(handle_rpc_options))
        .route(
            "/state/v1/blockhash",
            get(handle_v1_blockhash).options(handle_rpc_options),
        )
        .route("/state/v1/fees", get(handle_v1_fees).options(handle_rpc_options))
        .route(
            "/state/v1/tip-floor",
            get(handle_v1_tip_floor).options(handle_rpc_options),
        )
        .route(
            "/state/v1/schedule",
            get(handle_v1_schedule).options(handle_rpc_options),
        )
        .route("/state/v1/live", get(handle_v1_live).options(handle_rpc_options))
        .route(
            "/state/v1/overview",
            get(handle_v1_overview).options(handle_rpc_options),
        )
        .route(
            "/state/v1/tx/:sig",
            get(handle_v1_tx).options(handle_rpc_options),
        )
        .route(
            "/state/v1/block/:slot",
            get(handle_v1_block).options(handle_rpc_options),
        )
        .route(
            "/state/v1/shreds",
            get(handle_v1_shreds).options(handle_rpc_options),
        )
        .route(
            "/state/v1/spec/status",
            get(handle_v1_spec_status).options(handle_rpc_options),
        )
        .route(
            "/state/v1/physics",
            get(handle_v1_physics).options(handle_rpc_options),
        )
        .route(
            "/state/v1/physics/:slot",
            get(handle_v1_physics_slot).options(handle_rpc_options),
        )
        .route(
            "/state/v1/trace/:sig",
            get(handle_v1_trace_sig).options(handle_rpc_options),
        )
        .route(
            "/state/v1/trace/replay",
            post(handle_v1_trace_replay)
                .options(handle_rpc_options)
                .layer(DefaultBodyLimit::max(TRACE_REPLAY_BODY_LIMIT)),
        )
        .route(
            "/state/v1/alpenglow",
            get(handle_v1_alpenglow).options(handle_rpc_options),
        )
        .route(
            "/state/v1/bankhash",
            get(handle_v1_bankhash).options(handle_rpc_options),
        )
        .route(
            "/state/v1/proof/epoch",
            get(handle_v1_proof_epoch).options(handle_rpc_options),
        )
        .route(
            "/state/v1/proof/block/:slot",
            get(handle_v1_proof_block).options(handle_rpc_options),
        )
        .route(
            "/state/v1/proof/tx/:sig",
            get(handle_v1_proof_tx).options(handle_rpc_options),
        )
        .route(
            "/state/v1/proof/account/:pubkey",
            get(handle_v1_proof_account).options(handle_rpc_options),
        )
        .route(
            "/state/v1/zk/status",
            get(handle_v1_zk_status).options(handle_rpc_options),
        )
        .route("/state/health", get(handle_health))
        .route("/state/schedule", get(handle_get_schedule))
        .route("/state/schedule/refresh", post(handle_schedule_refresh))
        .route("/state/ws", get(ws_endpoint))
        .route("/ws", get(ws_endpoint))
        .route("/state/account/:pubkey", get(handle_get_account))
        .route("/state/accounts", post(handle_post_accounts))
        .route("/state/tokens/:owner", get(handle_get_tokens))
        .route("/state/signatures/:address", get(handle_get_signatures))
        .route("/state/statuses", post(handle_post_statuses))
        .route("/state/tx/:sig", get(handle_get_tx))
        .route("/state/block/:slot", get(handle_get_block))
        .route("/state/seed", seed_route)
        .route("/state/snapshot/start", post(handle_snapshot_start))
        .route("/state/backfill-indexes", post(handle_backfill_indexes))
        .route("/state/jito/tips", get(handle_jito_tips))
        .route("/state/jito/bundles", post(handle_jito_bundles))
        .route("/state/jito/transactions", post(handle_jito_transactions))
        .route("/state/jito/statuses", post(handle_jito_statuses))
        .route("/state/jito/inflight", post(handle_jito_inflight))
        .with_state(state)
        .layer(middleware::from_fn_with_state(limiter, rate_limit_middleware))
}

// ---------------------------------------------------------------------------
// Response & Request DTOs (camelCase JSON)
// ---------------------------------------------------------------------------

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct SnapshotProgressResponse {
    status: String,
    peer: Option<String>,
    snapshot_slot: u64,
    bytes_downloaded: u64,
    total_bytes: u64,
    accounts_loaded: u64,
    owner_tokens_loaded: u64,
    last_error: Option<String>,
}

impl From<SnapshotProgress> for SnapshotProgressResponse {
    fn from(p: SnapshotProgress) -> Self {
        Self {
            status: p.status,
            peer: p.peer,
            snapshot_slot: p.snapshot_slot,
            bytes_downloaded: p.bytes_downloaded,
            total_bytes: p.total_bytes,
            accounts_loaded: p.accounts_loaded,
            owner_tokens_loaded: p.owner_tokens_loaded,
            last_error: p.last_error,
        }
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct HealthResponse {
    ready: bool,
    snapshot_ready: bool,
    snapshot_slot: u64,
    indexed_slot: u64,
    accounts_count: u64,
    owner_tokens_count: u64,
    blocks_count: u64,
    txs_count: u64,
    sigs_count: u64,
    disk_bytes: u64,
    snapshot: SnapshotProgressResponse,
    ws: WsStats,
}

impl HealthResponse {
    fn from_stats(s: StateStats, ws: WsStats) -> Self {
        Self {
            ready: s.ready,
            snapshot_ready: s.snapshot_ready,
            snapshot_slot: s.snapshot_slot,
            indexed_slot: s.indexed_slot,
            accounts_count: s.accounts_count,
            owner_tokens_count: s.owner_tokens_count,
            blocks_count: s.blocks_count,
            txs_count: s.txs_count,
            sigs_count: s.sigs_count,
            disk_bytes: s.disk_bytes,
            snapshot: SnapshotProgressResponse::from(s.snapshot),
            ws,
        }
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct AccountDataResponse {
    lamports: u64,
    owner: String,
    executable: bool,
    space: usize,
    data_base64: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct AccountLookupResponse {
    slot: u64,
    known: bool,
    sure: bool,
    stale: bool,
    changed_slot: Option<u64>,
    account: Option<AccountDataResponse>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct AccountsBatchResponse {
    slot: u64,
    accounts: Vec<AccountLookupResponse>,
}

#[derive(Debug, Deserialize)]
struct TokensQuery {
    mint: Option<String>,
    program: Option<String>,
    limit: Option<usize>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct TokenAccountItemResponse {
    pubkey: String,
    mint: String,
    owner: String,
    amount: String,
    program: String,
    slot: u64,
    lamports: u64,
    data_base64: String,
    decimals: Option<u8>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct TokensResponse {
    slot: u64,
    complete: bool,
    tokens: Vec<TokenAccountItemResponse>,
}

#[derive(Debug, Deserialize)]
struct SignaturesQuery {
    limit: Option<usize>,
    before: Option<String>,
    until: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct SignatureItemResponse {
    signature: String,
    slot: u64,
    err: Value,
    memo: Option<String>,
    block_time: i64,
    confirmation_status: &'static str,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct SignaturesResponse {
    slot: u64,
    complete: bool,
    indexed_since: Option<u64>,
    signatures: Vec<SignatureItemResponse>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct StatusItemResponse {
    signature: String,
    found: bool,
    slot: u64,
    err: Value,
    confirmation_status: &'static str,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct StatusesBatchResponse {
    slot: u64,
    statuses: Vec<StatusItemResponse>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct TxResponse {
    found: bool,
    slot: u64,
    block_time: i64,
    fee: u64,
    err: Value,
    raw_base64: String,
    signers: Vec<String>,
    programs: Vec<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct BlockResponse {
    found: bool,
    slot: u64,
    blockhash: String,
    parent_slot: u64,
    block_time: i64,
    tx_count: u32,
    signatures: Vec<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SeedJsonRequest {
    slot: u64,
    accounts: Vec<SeedJsonAccount>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SeedJsonAccount {
    pubkey: String,
    #[serde(default)]
    lamports: u64,
    #[serde(default)]
    owner: Option<String>,
    #[serde(default)]
    executable: bool,
    #[serde(default)]
    data_base64: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct SeedResponse {
    ok: bool,
    seeded: usize,
    slot: u64,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct SnapshotStartResponse {
    ok: bool,
    started: bool,
    status: &'static str,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct ScheduleRefreshResponse {
    ok: bool,
    epochs_synced: usize,
    schedule: ScheduleStatusResponse,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct JitoTipsResponse {
    tip_accounts: &'static [&'static str; 8],
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct JitoBundlesRequest {
    transactions: Vec<String>,
    #[serde(default)]
    encoding: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct JitoTransactionRequest {
    transaction: String,
    #[serde(default)]
    encoding: Option<String>,
    #[serde(default)]
    bundle_only: bool,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct JitoBundleIdsRequest {
    bundle_ids: Vec<String>,
}

#[derive(Debug, Serialize)]
#[serde(untagged)]
enum JitoBundlesResponse {
    Ok {
        ok: bool,
        #[serde(rename = "bundleId")]
        bundle_id: String,
        region: String,
    },
    Err {
        ok: bool,
        code: i64,
        message: String,
    },
}

#[derive(Debug, Serialize)]
#[serde(untagged)]
enum JitoTransactionResponse {
    Ok {
        ok: bool,
        signature: String,
        #[serde(rename = "bundleId")]
        bundle_id: Option<String>,
        region: String,
    },
    Err {
        ok: bool,
        code: i64,
        message: String,
    },
}

#[derive(Debug, Serialize)]
#[serde(untagged)]
enum JitoRpcResultResponse<T: Serialize> {
    Ok {
        ok: bool,
        result: T,
        region: String,
    },
    Err {
        ok: bool,
        code: i64,
        message: String,
    },
}

// ---------------------------------------------------------------------------
// Pure Mapping & Binary Seed Decoders
// ---------------------------------------------------------------------------

#[inline]
fn head_slot(db: &StateDb) -> u64 {
    db.indexed_slot().max(db.snapshot_slot())
}

fn err_option_to_json(err: Option<String>) -> Value {
    match err {
        None => Value::Null,
        Some(s) => serde_json::from_str::<Value>(&s).unwrap_or(Value::String(s)),
    }
}

fn build_account_lookup(
    head: u64,
    snapshot_ready: bool,
    stored: Option<StoredAccount>,
) -> AccountLookupResponse {
    match stored {
        Some(acct) => {
            let eff_slot = head.max(acct.slot);
            let account = if acct.lamports == 0 {
                None
            } else {
                let space = acct.data.len();
                let data_base64 = base64::engine::general_purpose::STANDARD.encode(&acct.data);
                Some(AccountDataResponse {
                    lamports: acct.lamports,
                    owner: encode_pubkey(&acct.owner),
                    executable: acct.executable,
                    space,
                    data_base64,
                })
            };
            AccountLookupResponse {
                slot: eff_slot,
                known: true,
                sure: acct.sure,
                stale: acct.stale,
                changed_slot: Some(acct.slot),
                account,
            }
        }
        None => {
            if snapshot_ready {
                // Full mainnet snapshot is loaded on NVMe: an absent key is provably empty (0 lamports).
                AccountLookupResponse {
                    slot: head,
                    known: true,
                    sure: true,
                    stale: false,
                    changed_slot: None,
                    account: None,
                }
            } else {
                AccountLookupResponse {
                    slot: head,
                    known: false,
                    sure: false,
                    stale: false,
                    changed_slot: None,
                    account: None,
                }
            }
        }
    }
}

fn unknown_account_lookup(head: u64) -> AccountLookupResponse {
    AccountLookupResponse {
        slot: head,
        known: false,
        sure: false,
        stale: false,
        changed_slot: None,
        account: None,
    }
}

fn split_tokens(body: &[u8]) -> Result<Vec<&str>, &'static str> {
    let text = std::str::from_utf8(body).map_err(|_| "request body must be valid UTF-8")?;
    let tokens: Vec<&str> = text
        .split(|c: char| c == '\n' || c == '\r' || c == ',' || c == ' ' || c == '\t')
        .filter(|s| !s.is_empty())
        .collect();
    Ok(tokens)
}

fn parse_spl_mint_decimals(acct: &StoredAccount) -> Option<u8> {
    if acct.lamports == 0 || acct.data.len() < 82 {
        return None;
    }
    if acct.owner != SPL_TOKEN_PROGRAM_ID && acct.owner != TOKEN_2022_PROGRAM_ID {
        return None;
    }
    // Offset 45 is `is_initialized` (1); offset 44 is `decimals`.
    if acct.data[45] != 1 {
        return None;
    }
    Some(acct.data[44])
}

/// Decodes the exact binary wire layout produced by `web/src/lib/blood-rpc.ts` (`encodeSeedBatch`)
/// and consumed by `svm/state_rpc.blood` (`apply_rpc_seed`):
/// `slot(u64 LE) + count(u16 LE) + count * (key(32B) + present(1B) + [owner(32B) + lamports(u64 LE) + exec(1B) + data_len(u32 LE) + data])`.
/// Also supports an optional leading 4-byte `BS01` magic prefix if raw offset-0 parsing fails.
pub fn decode_binary_seed_batch(body: &[u8]) -> Result<(u64, Vec<([u8; 32], StoredAccount)>), String> {
    match decode_binary_seed_raw(body) {
        Ok(parsed) => Ok(parsed),
        Err(raw_err) => {
            if body.len() >= 14 && &body[0..4] == BS01_MAGIC {
                decode_binary_seed_raw(&body[4..])
            } else {
                Err(raw_err)
            }
        }
    }
}

fn decode_binary_seed_raw(buf: &[u8]) -> Result<(u64, Vec<([u8; 32], StoredAccount)>), String> {
    if buf.len() < 10 {
        return Err("binary seed batch shorter than 10-byte header".to_string());
    }
    let slot = u64::from_le_bytes(buf[0..8].try_into().unwrap());
    let count = u16::from_le_bytes(buf[8..10].try_into().unwrap()) as usize;
    if count > MAX_SEED_BATCH {
        return Err(format!(
            "seed batch count {count} exceeds maximum {MAX_SEED_BATCH}"
        ));
    }

    let mut pos = 10usize;
    let mut records = Vec::with_capacity(count);

    for idx in 0..count {
        if pos + 33 > buf.len() {
            return Err(format!("truncated record header at index {idx}"));
        }
        let mut key = [0u8; 32];
        key.copy_from_slice(&buf[pos..pos + 32]);
        pos += 32;

        let present = buf[pos];
        pos += 1;

        match present {
            0 => {
                records.push((
                    key,
                    StoredAccount {
                        slot,
                        lamports: 0,
                        owner: SYSTEM_PROGRAM_ID,
                        executable: false,
                        rent_epoch: 0,
                        sure: true,
                        stale: false,
                        data: Vec::new(),
                    },
                ));
            }
            1 => {
                if pos + 45 > buf.len() {
                    return Err(format!("truncated account metadata at index {idx}"));
                }
                let mut owner = [0u8; 32];
                owner.copy_from_slice(&buf[pos..pos + 32]);
                pos += 32;

                let lamports = u64::from_le_bytes(buf[pos..pos + 8].try_into().unwrap());
                pos += 8;

                let exec_byte = buf[pos];
                if exec_byte > 1 {
                    return Err(format!("invalid executable byte {exec_byte} at index {idx}"));
                }
                pos += 1;

                let data_len = u32::from_le_bytes(buf[pos..pos + 4].try_into().unwrap()) as usize;
                pos += 4;
                if data_len > MAX_SEED_ACCOUNT_DATA {
                    return Err(format!("account data_len {data_len} exceeds max at index {idx}"));
                }
                if pos + data_len > buf.len() {
                    return Err(format!("truncated account data at index {idx}"));
                }
                let data = buf[pos..pos + data_len].to_vec();
                pos += data_len;

                let acct = if lamports == 0 {
                    StoredAccount {
                        slot,
                        lamports: 0,
                        owner: SYSTEM_PROGRAM_ID,
                        executable: false,
                        rent_epoch: 0,
                        sure: true,
                        stale: false,
                        data: Vec::new(),
                    }
                } else {
                    StoredAccount {
                        slot,
                        lamports,
                        owner,
                        executable: exec_byte == 1,
                        rent_epoch: 0,
                        sure: true,
                        stale: false,
                        data,
                    }
                };
                records.push((key, acct));
            }
            other => {
                return Err(format!("invalid present flag {other} at index {idx}"));
            }
        }
    }

    if pos != buf.len() {
        return Err(format!(
            "unexpected trailing bytes in binary seed payload ({} unread)",
            buf.len() - pos
        ));
    }

    Ok((slot, records))
}

fn decode_json_seed_batch(body: &[u8]) -> Result<(u64, Vec<([u8; 32], StoredAccount)>), String> {
    let req: SeedJsonRequest =
        serde_json::from_slice(body).map_err(|e| format!("invalid seed JSON: {e}"))?;
    if req.accounts.len() > MAX_SEED_BATCH {
        return Err(format!(
            "seed batch count {} exceeds maximum {MAX_SEED_BATCH}",
            req.accounts.len()
        ));
    }

    let mut records = Vec::with_capacity(req.accounts.len());
    for (idx, item) in req.accounts.into_iter().enumerate() {
        let key = decode_pubkey(&item.pubkey)
            .ok_or_else(|| format!("invalid pubkey at index {idx}"))?;
        if item.lamports == 0 {
            records.push((
                key,
                StoredAccount {
                    slot: req.slot,
                    lamports: 0,
                    owner: SYSTEM_PROGRAM_ID,
                    executable: false,
                    rent_epoch: 0,
                    sure: true,
                    stale: false,
                    data: Vec::new(),
                },
            ));
            continue;
        }

        let owner_str = item
            .owner
            .as_deref()
            .ok_or_else(|| format!("missing owner for funded account at index {idx}"))?;
        let owner = decode_pubkey(owner_str)
            .ok_or_else(|| format!("invalid owner pubkey at index {idx}"))?;
        let data = match item.data_base64.as_deref() {
            Some(b64) if !b64.is_empty() => base64::engine::general_purpose::STANDARD
                .decode(b64)
                .map_err(|e| format!("invalid dataBase64 at index {idx}: {e}"))?,
            _ => Vec::new(),
        };
        if data.len() > MAX_SEED_ACCOUNT_DATA {
            return Err(format!(
                "account data length {} exceeds max at index {idx}",
                data.len()
            ));
        }

        records.push((
            key,
            StoredAccount {
                slot: req.slot,
                lamports: item.lamports,
                owner,
                executable: item.executable,
                rent_epoch: 0,
                sure: true,
                stale: false,
                data,
            },
        ));
    }

    Ok((req.slot, records))
}

// ---------------------------------------------------------------------------
// HTTP Route Handlers
// ---------------------------------------------------------------------------

#[derive(Debug, Default, Deserialize)]
struct V1FeesQuery {
    account: Option<String>,
}

#[derive(Debug, Default, Deserialize)]
struct V1TxQuery {
    encoding: Option<String>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct V1BlockQuery {
    transaction_details: Option<String>,
}

async fn handle_root_get(
    ws: Option<WebSocketUpgrade>,
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    query: Query<RpcGetQuery>,
) -> Response {
    if let Some(ws) = ws {
        let client_ip = extract_client_ip(&headers);
        return crate::ws::handle_ws_upgrade(
            ws,
            Arc::clone(&state.hub),
            Arc::clone(&state.db),
            Arc::clone(&state.rpc),
            client_ip,
        )
        .await;
    }
    handle_rpc_get(State(state), headers, query).await
}

async fn ws_endpoint(
    ws: WebSocketUpgrade,
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
) -> Response {
    let client_ip = extract_client_ip(&headers);
    crate::ws::handle_ws_upgrade(
        ws,
        Arc::clone(&state.hub),
        Arc::clone(&state.db),
        Arc::clone(&state.rpc),
        client_ip,
    )
    .await
}

async fn handle_v1_slot(State(state): State<Arc<AppState>>, headers: HeaderMap) -> Response {
    state.rpc.handle_v1_slot(&headers).await
}

async fn handle_v1_blockhash(State(state): State<Arc<AppState>>, headers: HeaderMap) -> Response {
    state.rpc.handle_v1_blockhash(&headers).await
}

async fn handle_v1_fees(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Query(q): Query<V1FeesQuery>,
) -> Response {
    state.rpc.handle_v1_fees(&headers, q.account.as_deref()).await
}

async fn handle_v1_tip_floor(State(state): State<Arc<AppState>>) -> Response {
    let val = match state.hub.tip_oracle().snapshot() {
        Some(s) => serde_json::to_value(&s).unwrap_or(serde_json::Value::Null),
        None => serde_json::json!({
            "slot": state.db.indexed_slot().max(state.db.snapshot_slot()),
            "slots": 0,
            "samples": 0,
            "landed_tips_25th_percentile": 0.0,
            "landed_tips_50th_percentile": 0.0,
            "landed_tips_75th_percentile": 0.0,
            "landed_tips_95th_percentile": 0.0,
            "landed_tips_99th_percentile": 0.0,
            "ema_landed_tips_50th_percentile": 0.0,
        }),
    };
    (
        StatusCode::OK,
        [
            (axum::http::header::CONTENT_TYPE, "application/json"),
            (
                axum::http::header::CACHE_CONTROL,
                "public, max-age=1, stale-while-revalidate=3",
            ),
            (axum::http::header::ACCESS_CONTROL_ALLOW_ORIGIN, "*"),
        ],
        val.to_string(),
    )
        .into_response()
}

async fn handle_backfill_indexes(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
) -> Response {
    if let Err(err_resp) = verify_send_key(&headers, &state.send_key) {
        return err_resp.into_response();
    }
    if state.db.is_indexes_ready() {
        return (
            StatusCode::OK,
            Json(serde_json::json!({ "ok": true, "status": "already_ready" })),
        )
            .into_response();
    }
    let db = Arc::clone(&state.db);
    tokio::task::spawn_blocking(move || match db.backfill_program_and_mint_indexes() {
        Ok((prog, holders)) => {
            info!(
                program_accounts = prog,
                mint_holders = holders,
                "completed online CF_PROGRAM_ACCOUNTS & CF_MINT_HOLDERS backfill"
            );
        }
        Err(err) => {
            warn!(error = %err, "online index backfill failed");
        }
    });
    (
        StatusCode::ACCEPTED,
        Json(serde_json::json!({ "ok": true, "status": "started" })),
    )
        .into_response()
}

async fn handle_v1_schedule(State(state): State<Arc<AppState>>, headers: HeaderMap) -> Response {
    state.rpc.handle_v1_schedule(&headers).await
}

async fn handle_v1_live(State(state): State<Arc<AppState>>, headers: HeaderMap) -> Response {
    state.rpc.handle_v1_live(&headers).await
}

async fn handle_v1_overview(State(state): State<Arc<AppState>>, headers: HeaderMap) -> Response {
    state.rpc.handle_v1_overview(&headers).await
}

async fn handle_v1_tx(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(sig): Path<String>,
    Query(q): Query<V1TxQuery>,
) -> Response {
    state
        .rpc
        .handle_v1_tx(&headers, &sig, q.encoding.as_deref())
        .await
}

async fn handle_v1_block(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(slot): Path<String>,
    Query(q): Query<V1BlockQuery>,
) -> Response {
    state
        .rpc
        .handle_v1_block(&headers, &slot, q.transaction_details.as_deref())
        .await
}

fn cors_json_response(
    status: StatusCode,
    cache_control: &'static str,
    cache_state: Option<&'static str>,
    body: impl Into<axum::body::Body>,
) -> Response {
    let mut builder = axum::http::Response::builder()
        .status(status)
        .header(axum::http::header::CONTENT_TYPE, "application/json")
        .header(axum::http::header::CACHE_CONTROL, cache_control)
        .header(axum::http::header::ACCESS_CONTROL_ALLOW_ORIGIN, "*")
        .header(
            axum::http::header::ACCESS_CONTROL_ALLOW_METHODS,
            "GET, POST, OPTIONS",
        )
        .header(
            axum::http::header::ACCESS_CONTROL_ALLOW_HEADERS,
            "Content-Type, Authorization, X-Send-Key, X-Blood-Proof",
        )
        .header(
            axum::http::header::ACCESS_CONTROL_EXPOSE_HEADERS,
            "X-Blood-Cache, X-Blood-Source, X-Blood-Rpc-Calls, X-Blood-Latency-Ms, X-Blood-Proof-Tier",
        );
    if let Some(cs) = cache_state {
        builder = builder.header("x-blood-cache", cs);
    }
    builder
        .body(body.into())
        .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response())
}

#[derive(Debug, Default, Deserialize)]
struct ProofEpochQuery {
    epoch: Option<u64>,
    limit: Option<usize>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ProofFecQuery {
    #[serde(alias = "fec_index")]
    fec_index: Option<usize>,
}

fn cors_proof_json_response(
    status: StatusCode,
    cache_control: &'static str,
    tier: Option<&'static str>,
    body: Value,
) -> Response {
    let mut resp = cors_json_response(status, cache_control, None, body.to_string());
    if let Some(t) = tier {
        resp.headers_mut().insert(
            axum::http::header::HeaderName::from_static("x-blood-proof-tier"),
            axum::http::header::HeaderValue::from_static(t),
        );
    }
    resp
}

/// `GET /v1/alpenglow` (& `/state/v1/alpenglow`) — proxies `NODE_URL/alpenglow` and merges
/// active SIMD-0357 epoch BLS validator metadata + `BBLS` v1 push telemetry.
async fn handle_v1_alpenglow(State(state): State<Arc<AppState>>) -> Response {
    let node_url = state.rpc.node_url().to_string();
    let (node_reachable, node_status, node_alpenglow) = if node_url.is_empty() {
        (false, None, Value::Null)
    } else {
        match fetch_node_physics_raw(&state.trace.node_client, &node_url, &state.send_key, "/alpenglow").await {
            Ok((status, bytes)) if status.is_success() => {
                let parsed = serde_json::from_slice::<Value>(&bytes).unwrap_or(Value::Null);
                (true, Some(status.as_u16()), parsed)
            }
            Ok((status, _)) => (false, Some(status.as_u16()), Value::Null),
            Err(_) => (false, None, Value::Null),
        }
    };

    let head = head_slot(&state.db);
    let current_epoch = state.schedule.epoch_schedule().get_epoch(head);
    let active_bls = state.schedule.active_bls_set();
    let db_clone = Arc::clone(&state.db);
    let bls_set = match active_bls {
        Some(set) => Some(set),
        None => tokio::task::spawn_blocking(move || {
            db_clone.get_epoch_bls_validators(current_epoch).ok().flatten()
        })
        .await
        .ok()
        .flatten(),
    };
    let push_stats = state.schedule.bls_push_stats();

    let (
        epoch,
        root_b58,
        root_hex,
        total_validators,
        bls_validator_count,
        total_stake,
        bls_stake,
        bls_coverage_bps,
    ) = match bls_set {
        Some(ref set) => {
            let bps = if set.total_stake > 0 {
                (((set.bls_stake as u128) * 10_000) / (set.total_stake as u128)) as u64
            } else {
                0
            };
            (
                set.epoch,
                Some(encode_pubkey(&set.epoch_validator_set_root)),
                Some(encode_hex(&set.epoch_validator_set_root)),
                set.total_validators,
                set.validators.len(),
                set.total_stake,
                set.bls_stake,
                bps,
            )
        }
        None => (current_epoch, None, None, 0, 0, 0, 0, 0),
    };

    let payload = serde_json::json!({
        "ok": true,
        "slot": head,
        "epoch": epoch,
        "epochValidatorSetRoot": root_b58,
        "epochValidatorSetRootHex": root_hex,
        "totalValidators": total_validators,
        "blsValidatorCount": bls_validator_count,
        "totalStakeLamports": total_stake,
        "blsStakeLamports": bls_stake,
        "blsStakeCoverageBps": bls_coverage_bps,
        "ordering": "SIMD-0357 (stake DESC, vote_pubkey DESC)",
        "attestationPubkey": state.rpc.proof_signer().pubkey_base58(),
        "bblsPush": {
            "lastPushedEpoch": push_stats.last_pushed_epoch,
            "lastPushMs": push_stats.last_push_ms,
            "pushOkCount": push_stats.push_ok_count,
            "pushErrCount": push_stats.push_err_count,
            "lastError": push_stats.last_error,
        },
        "nodeReachable": node_reachable,
        "nodeStatus": node_status,
        "nodeAlpenglow": node_alpenglow,
    });

    cors_json_response(
        StatusCode::OK,
        "public, max-age=1, stale-while-revalidate=3",
        None,
        payload.to_string(),
    )
}

/// `GET /v1/bankhash` (& `/state/v1/bankhash`) — proxies SVM `/market/bankhash` and merges
/// the latest verified `BlockFooterV1.bank_hash` from rolling `CF_PROOFS`.
async fn handle_v1_bankhash(State(state): State<Arc<AppState>>) -> Response {
    let node_url = state.rpc.node_url().to_string();
    let (svm_reachable, svm_status, svm_bankhash) = if node_url.is_empty() {
        (false, None, Value::Null)
    } else {
        match fetch_node_physics_raw(
            &state.trace.node_client,
            &node_url,
            &state.send_key,
            "/market/bankhash",
        )
        .await
        {
            Ok((status, bytes)) if status.is_success() => {
                let parsed = serde_json::from_slice::<Value>(&bytes).unwrap_or(Value::Null);
                (true, Some(status.as_u16()), parsed)
            }
            Ok((status, _)) => (false, Some(status.as_u16()), Value::Null),
            Err(_) => (false, None, Value::Null),
        }
    };

    let db_clone = Arc::clone(&state.db);
    let latest_proof = tokio::task::spawn_blocking(move || {
        db_clone.get_latest_block_proof().ok().flatten()
    })
    .await
    .ok()
    .flatten();

    let svm_slot = svm_bankhash
        .get("slot")
        .and_then(Value::as_u64);
    let svm_hash_str = svm_bankhash
        .get("bankHash")
        .or_else(|| svm_bankhash.get("bank_hash"))
        .and_then(Value::as_str);

    // If SVM reported a specific slot and we have that exact slot's BlockFooter in CF_PROOFS,
    // prefer the slot-matched footer for bankHashMatch comparison; otherwise use latest footer.
    let footer_proof = match (svm_slot, &latest_proof) {
        (Some(s), Some(latest)) if latest.slot != s => {
            let db_slot = Arc::clone(&state.db);
            tokio::task::spawn_blocking(move || db_slot.get_block_proof(s).ok().flatten())
                .await
                .ok()
                .flatten()
                .or(latest_proof)
        }
        _ => latest_proof,
    };

    let (block_footer_json, bank_hash_match, slot_delta) = match footer_proof {
        Some(ref rec) => {
            let footer_bh = encode_pubkey(&rec.bank_hash);
            let delta = svm_slot.map(|s| (rec.slot as i64) - (s as i64));
            let matched = match (svm_hash_str, svm_slot) {
                (Some(sh), Some(ss)) if ss == rec.slot => Some(sh == footer_bh),
                (Some(sh), None) => Some(sh == footer_bh),
                _ => None,
            };
            (
                serde_json::json!({
                    "present": true,
                    "slot": rec.slot,
                    "parentSlot": rec.parent_slot,
                    "blockId": encode_pubkey(&rec.block_id),
                    "bankHash": footer_bh,
                    "lastBlockhash": encode_pubkey(&rec.last_blockhash),
                    "leader": encode_pubkey(&rec.leader),
                    "fecCount": rec.fec_sets.len(),
                    "madeMs": rec.made_ms,
                }),
                matched,
                delta,
            )
        }
        None => (
            serde_json::json!({
                "present": false,
                "slot": 0,
                "parentSlot": 0,
                "blockId": Value::Null,
                "bankHash": Value::Null,
                "lastBlockhash": Value::Null,
                "leader": Value::Null,
                "fecCount": 0,
                "madeMs": 0,
            }),
            None,
            None,
        ),
    };

    let payload = serde_json::json!({
        "ok": true,
        "slot": head_slot(&state.db),
        "svmReachable": svm_reachable,
        "svmStatus": svm_status,
        "svmBankhash": svm_bankhash,
        "blockFooter": block_footer_json,
        "bankHashMatch": bank_hash_match,
        "slotDelta": slot_delta,
        "proofsStoredCount": state.db.proofs_count(),
    });

    cors_json_response(
        StatusCode::OK,
        "public, max-age=1, stale-while-revalidate=3",
        None,
        payload.to_string(),
    )
}

/// `GET /v1/proof/epoch` (& `/state/v1/proof/epoch`) — SIMD-0357 epoch BLS validator set & attestation key.
async fn handle_v1_proof_epoch(
    State(state): State<Arc<AppState>>,
    Query(q): Query<ProofEpochQuery>,
) -> Response {
    let db = Arc::clone(&state.db);
    let signer = Arc::clone(state.rpc.proof_signer());
    let active_bls = state.schedule.active_bls_set();
    let cur_epoch = state.schedule.epoch_schedule().get_epoch(head_slot(&db));
    let requested_epoch = q.epoch;
    let limit = q.limit;

    match tokio::task::spawn_blocking(move || {
        let bls = match requested_epoch {
            Some(ep) => {
                if active_bls.as_ref().is_some_and(|s| s.epoch == ep) {
                    active_bls
                } else {
                    db.get_epoch_bls_validators(ep).ok().flatten()
                }
            }
            None => active_bls.or_else(|| db.get_epoch_bls_validators(cur_epoch).ok().flatten()),
        };
        build_epoch_validators_json(&db, &signer, bls.as_ref(), limit)
    })
    .await
    {
        Ok(val) => cors_json_response(
            StatusCode::OK,
            "public, max-age=5, stale-while-revalidate=30",
            None,
            val.to_string(),
        ),
        Err(e) => cors_json_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "no-store",
            None,
            serde_json::json!({ "ok": false, "error": format!("proof epoch task error: {e}") })
                .to_string(),
        ),
    }
}

/// `GET /v1/proof/block/:slot` (& `/state/v1/proof/block/:slot`) — Tier-1 `L1_CRYPTOGRAPHIC_PROOF`
/// from `CF_PROOFS` (supporting `:slot = "latest"` via `db.get_latest_block_proof()`, or honest
/// Tier-2 receipt fallback when a numeric slot is outside the rolling proof window).
async fn handle_v1_proof_block(
    State(state): State<Arc<AppState>>,
    Path(slot_str): Path<String>,
    Query(q): Query<ProofFecQuery>,
) -> Response {
    let trimmed = slot_str.trim();
    let is_latest = trimmed.eq_ignore_ascii_case("latest");
    let parsed_slot = if is_latest {
        None
    } else {
        match trimmed.parse::<u64>() {
            Ok(s) => Some(s),
            Err(_) => {
                return cors_json_response(
                    StatusCode::BAD_REQUEST,
                    "no-store",
                    None,
                    serde_json::json!({ "ok": false, "error": "invalid slot number" }).to_string(),
                );
            }
        }
    };

    let fec_index = q.fec_index.unwrap_or(0);
    let db = Arc::clone(&state.db);
    let signer = Arc::clone(state.rpc.proof_signer());
    let active_bls = state.schedule.active_bls_set();
    let cur_epoch = state.schedule.epoch_schedule().get_epoch(head_slot(&db));

    match tokio::task::spawn_blocking(move || {
        let bls_set = active_bls
            .or_else(|| db.get_epoch_bls_validators(cur_epoch).ok().flatten());
        let enrich = |mut val: Value| -> Value {
            if let Some(obj) = val.as_object_mut() {
                obj.entry("attestationPubkey".to_string())
                    .or_insert_with(|| Value::String(signer.pubkey_base58().to_string()));
                if let Some(ref bls) = bls_set {
                    let needs_root = obj
                        .get("epochValidatorSetRoot")
                        .is_none_or(Value::is_null);
                    if needs_root {
                        obj.insert(
                            "epochValidatorSetRoot".to_string(),
                            Value::String(encode_pubkey(&bls.epoch_validator_set_root)),
                        );
                    }
                    let needs_epoch = obj.get("epoch").is_none_or(Value::is_null);
                    if needs_epoch {
                        obj.insert("epoch".to_string(), Value::from(bls.epoch));
                    }
                }
            }
            val
        };

        if is_latest {
            if let Some(rec) = db.get_latest_block_proof().ok().flatten() {
                let val = enrich(build_tier1_block_proof_json(
                    &db,
                    &rec,
                    "block",
                    fec_index,
                    bls_set.as_ref(),
                    None,
                ));
                return Some((val, PROOF_TIER_L1, false));
            }
            let head = head_slot(&db);
            if head > 0 {
                if let Some(blk) = db.get_block(head).ok().flatten() {
                    let val = enrich(build_unanchored_block_fallback_json(&blk, &signer, None));
                    return Some((val, PROOF_TIER_ATTESTATION, false));
                }
            }
            return None;
        }

        let slot = parsed_slot.unwrap();
        if let Some(rec) = db.get_block_proof(slot).ok().flatten() {
            let val = enrich(build_tier1_block_proof_json(
                &db,
                &rec,
                "block",
                fec_index,
                bls_set.as_ref(),
                None,
            ));
            return Some((val, PROOF_TIER_L1, true));
        }
        if let Some(blk) = db.get_block(slot).ok().flatten() {
            let val = enrich(build_unanchored_block_fallback_json(&blk, &signer, None));
            return Some((val, PROOF_TIER_ATTESTATION, false));
        }
        None
    })
    .await
    {
        Ok(Some((val, tier, is_immutable))) => cors_proof_json_response(
            StatusCode::OK,
            if is_immutable {
                "public, max-age=60, s-maxage=86400, immutable"
            } else if is_latest {
                "public, max-age=1, stale-while-revalidate=3"
            } else {
                "public, max-age=5, stale-while-revalidate=30"
            },
            Some(tier),
            val,
        ),
        Ok(None) => cors_json_response(
            StatusCode::NOT_FOUND,
            "no-store",
            None,
            serde_json::json!({
                "ok": false,
                "error": if is_latest {
                    "latest block proof not found".to_string()
                } else {
                    format!("block proof not found for slot {}", parsed_slot.unwrap_or(0))
                }
            })
            .to_string(),
        ),
        Err(e) => cors_json_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "no-store",
            None,
            serde_json::json!({ "ok": false, "error": format!("block proof task error: {e}") })
                .to_string(),
        ),
    }
}

/// `GET /v1/proof/tx/:sig` (& `/state/v1/proof/tx/:sig`) — Tier-1 `L1_CRYPTOGRAPHIC_PROOF`
/// anchored to `tx.slot` (or honest Tier-2 receipt fallback when slot is outside `CF_PROOFS`).
async fn handle_v1_proof_tx(
    State(state): State<Arc<AppState>>,
    Path(sig_str): Path<String>,
    Query(q): Query<ProofFecQuery>,
) -> Response {
    let Some(sig) = decode_signature(sig_str.trim()) else {
        return cors_json_response(
            StatusCode::BAD_REQUEST,
            "no-store",
            None,
            serde_json::json!({ "ok": false, "error": "invalid transaction signature" }).to_string(),
        );
    };
    let fec_index = q.fec_index.unwrap_or(0);
    let db = Arc::clone(&state.db);
    let signer = Arc::clone(state.rpc.proof_signer());
    let active_bls = state.schedule.active_bls_set();

    match tokio::task::spawn_blocking(move || {
        let tx = db.get_tx(&sig).ok().flatten()?;
        if let Some(rec) = db.get_block_proof(tx.slot).ok().flatten() {
            return Some((
                build_tier1_block_proof_json(
                    &db,
                    &rec,
                    "tx",
                    fec_index,
                    active_bls.as_ref(),
                    Some(&tx),
                ),
                PROOF_TIER_L1,
                true,
            ));
        }
        if let Some(blk) = db.get_block(tx.slot).ok().flatten() {
            return Some((
                build_unanchored_block_fallback_json(&blk, &signer, Some(&tx)),
                PROOF_TIER_ATTESTATION,
                false,
            ));
        }
        None
    })
    .await
    {
        Ok(Some((val, tier, is_l1))) => cors_proof_json_response(
            StatusCode::OK,
            if is_l1 {
                "public, max-age=60, s-maxage=86400, immutable"
            } else {
                "public, max-age=5, stale-while-revalidate=30"
            },
            Some(tier),
            val,
        ),
        Ok(None) => cors_json_response(
            StatusCode::NOT_FOUND,
            "no-store",
            None,
            serde_json::json!({ "ok": false, "error": "transaction proof not found" }).to_string(),
        ),
        Err(e) => cors_json_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "no-store",
            None,
            serde_json::json!({ "ok": false, "error": format!("tx proof task error: {e}") })
                .to_string(),
        ),
    }
}

/// `GET /v1/proof/account/:pubkey` (& `/state/v1/proof/account/:pubkey`) — Brutally honest Tier-2
/// `FRAUD_PROVABLE_ATTESTATION` (explicit SIMD-0215 boundary note + Tier-1 L1 block anchor +
/// `lastWriteSig` + Ed25519 signed Blood receipt).
async fn handle_v1_proof_account(
    State(state): State<Arc<AppState>>,
    Path(pubkey_str): Path<String>,
) -> Response {
    let Some(pk) = decode_pubkey(pubkey_str.trim()) else {
        return cors_json_response(
            StatusCode::BAD_REQUEST,
            "no-store",
            None,
            serde_json::json!({ "ok": false, "error": "invalid Solana pubkey" }).to_string(),
        );
    };
    let db = Arc::clone(&state.db);
    let signer = Arc::clone(state.rpc.proof_signer());
    let active_bls = state.schedule.active_bls_set();

    match tokio::task::spawn_blocking(move || {
        let head = head_slot(&db);
        let acct = db.get_account(&pk).ok().flatten();
        build_tier2_account_proof_json(&db, &signer, &pk, acct.as_ref(), head, active_bls.as_ref())
    })
    .await
    {
        Ok(val) => {
            cors_proof_json_response(StatusCode::OK, "no-store", Some(PROOF_TIER_ATTESTATION), val)
        }
        Err(e) => cors_json_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "no-store",
            None,
            serde_json::json!({ "ok": false, "error": format!("account proof task error: {e}") })
                .to_string(),
        ),
    }
}

/// `GET /v1/zk/status` (& `/state/v1/zk/status`) — Sovereign Light Protocol ZK-Compression status,
/// live compressed tx metrics, and tree roots read directly from local `StateDb` `CF_ACCOUNTS`.
async fn handle_v1_zk_status(State(state): State<Arc<AppState>>) -> Response {
    let db = Arc::clone(&state.db);
    let zk = Arc::clone(&state.zk);
    match tokio::task::spawn_blocking(move || zk.status_json(&db)).await {
        Ok(val) => cors_json_response(
            StatusCode::OK,
            "public, max-age=1, stale-while-revalidate=3",
            None,
            val.to_string(),
        ),
        Err(e) => cors_json_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "no-store",
            None,
            serde_json::json!({ "ok": false, "error": format!("zk status task error: {e}") })
                .to_string(),
        ),
    }
}

async fn handle_v1_shreds(State(state): State<Arc<AppState>>) -> Response {
    let snap = state.hub.shred_stats_snapshot();
    match serde_json::to_vec(&snap) {
        Ok(bytes) => cors_json_response(
            StatusCode::OK,
            "public, max-age=1, stale-while-revalidate=2",
            None,
            bytes,
        ),
        Err(e) => cors_json_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "no-store",
            None,
            serde_json::json!({ "ok": false, "error": format!("failed to serialize shreds: {e}") })
                .to_string(),
        ),
    }
}

async fn handle_v1_spec_status(State(state): State<Arc<AppState>>) -> Response {
    let snap = state.hub.spec_status_snapshot();
    match serde_json::to_vec(&snap) {
        Ok(bytes) => cors_json_response(StatusCode::OK, "no-store", None, bytes),
        Err(e) => cors_json_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "no-store",
            None,
            serde_json::json!({ "ok": false, "error": format!("failed to serialize spec status: {e}") })
                .to_string(),
        ),
    }
}

async fn fetch_node_physics_raw(
    client: &reqwest::Client,
    node_url: &str,
    send_key: &str,
    path: &str,
) -> Result<(StatusCode, Bytes), String> {
    let base = node_url.trim_end_matches('/');
    if base.is_empty() {
        return Err("NODE_URL is not configured".to_string());
    }
    let url = format!("{base}{path}");
    let mut req = client.get(&url);
    if !send_key.is_empty() {
        req = req.header("X-Send-Key", send_key);
    }
    let resp = req
        .send()
        .await
        .map_err(|e| format!("failed to query blood-node {path}: {e}"))?;
    let status = StatusCode::from_u16(resp.status().as_u16()).unwrap_or(StatusCode::BAD_GATEWAY);
    let body = resp
        .bytes()
        .await
        .map_err(|e| format!("failed reading blood-node {path} body: {e}"))?;
    Ok((status, body))
}

async fn get_physics_overview_cached(state: &Arc<AppState>) -> Result<(Bytes, &'static str), (StatusCode, String)> {
    let node_url = state.rpc.node_url();
    if node_url.is_empty() {
        return Err((
            StatusCode::SERVICE_UNAVAILABLE,
            "NODE_URL is not configured for /v1/physics".to_string(),
        ));
    }

    if let Some(entry) = state.trace.physics_latest.read().clone() {
        let age = entry.fetched_at.elapsed();
        if age <= PHYSICS_FRESH_TTL {
            return Ok((entry.body, "HIT"));
        }
        if age <= PHYSICS_STALE_WINDOW {
            if state
                .trace
                .physics_refreshing
                .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
                .is_ok()
            {
                let client = state.trace.node_client.clone();
                let url = node_url.to_string();
                let key = state.send_key.clone();
                let cache = Arc::clone(&state.trace.physics_latest);
                let flag = Arc::clone(&state.trace.physics_refreshing);
                tokio::spawn(async move {
                    if let Ok((StatusCode::OK, body)) =
                        fetch_node_physics_raw(&client, &url, &key, "/physics").await
                    {
                        *cache.write() = Some(CachedPhysicsBody {
                            body,
                            fetched_at: Instant::now(),
                        });
                    }
                    flag.store(false, Ordering::Release);
                });
            }
            return Ok((entry.body, "STALE"));
        }
    }

    match fetch_node_physics_raw(&state.trace.node_client, node_url, &state.send_key, "/physics")
        .await
    {
        Ok((StatusCode::OK, body)) => {
            *state.trace.physics_latest.write() = Some(CachedPhysicsBody {
                body: body.clone(),
                fetched_at: Instant::now(),
            });
            Ok((body, "MISS"))
        }
        Ok((status, body)) => Err((
            if status.is_client_error() {
                status
            } else {
                StatusCode::BAD_GATEWAY
            },
            format!(
                "blood-node /physics returned {}: {}",
                status.as_u16(),
                String::from_utf8_lossy(&body)
                    .chars()
                    .take(200)
                    .collect::<String>()
            ),
        )),
        Err(msg) => Err((StatusCode::BAD_GATEWAY, msg)),
    }
}

fn find_slot_in_physics_overview(overview_bytes: &[u8], target_slot: u64) -> Option<Value> {
    let val: Value = serde_json::from_slice(overview_bytes).ok()?;
    let candidates = val
        .get("slots")
        .and_then(Value::as_array)
        .or_else(|| val.get("recent").and_then(Value::as_array))
        .or_else(|| val.as_array())?;
    for item in candidates {
        if item.get("slot").and_then(Value::as_u64) == Some(target_slot) {
            return Some(item.clone());
        }
    }
    None
}

async fn fetch_slot_physics_bytes(
    state: &Arc<AppState>,
    slot: u64,
) -> Result<(Bytes, &'static str), (StatusCode, String)> {
    if let Some(entry) = state.trace.physics_by_slot.read().entries.get(&slot).cloned() {
        if entry.fetched_at.elapsed() <= PHYSICS_SLOT_CACHE_TTL {
            return Ok((entry.body, "HIT"));
        }
    }

    let node_url = state.rpc.node_url();
    if node_url.is_empty() {
        return Err((
            StatusCode::SERVICE_UNAVAILABLE,
            "NODE_URL is not configured for /v1/physics/:slot".to_string(),
        ));
    }

    let path = format!("/physics/{slot}");
    match fetch_node_physics_raw(&state.trace.node_client, node_url, &state.send_key, &path).await {
        Ok((StatusCode::OK, body)) => {
            state.trace.insert_slot_physics(slot, body.clone());
            Ok((body, "MISS"))
        }
        Ok((StatusCode::NOT_FOUND, _)) => {
            // Fallback: check overview `/physics` SWR cache in case node exposes slot history there.
            if let Ok((overview, _)) = get_physics_overview_cached(state).await {
                if let Some(found) = find_slot_in_physics_overview(&overview, slot) {
                    if let Ok(vec) = serde_json::to_vec(&found) {
                        let bytes = Bytes::from(vec);
                        state.trace.insert_slot_physics(slot, bytes.clone());
                        return Ok((bytes, "MISS"));
                    }
                }
            }
            Err((
                StatusCode::NOT_FOUND,
                format!("slot physics not found for slot {slot}"),
            ))
        }
        Ok((status, body)) => Err((
            StatusCode::BAD_GATEWAY,
            format!(
                "blood-node {path} returned {}: {}",
                status.as_u16(),
                String::from_utf8_lossy(&body)
                    .chars()
                    .take(200)
                    .collect::<String>()
            ),
        )),
        Err(msg) => Err((StatusCode::BAD_GATEWAY, msg)),
    }
}

async fn fetch_slot_physics_optional_json(state: &Arc<AppState>, slot: u64) -> Option<Value> {
    if slot == 0 || state.rpc.node_url().is_empty() {
        return None;
    }
    let (bytes, _) = fetch_slot_physics_bytes(state, slot).await.ok()?;
    serde_json::from_slice::<Value>(&bytes).ok()
}

async fn handle_v1_physics(State(state): State<Arc<AppState>>) -> Response {
    match get_physics_overview_cached(&state).await {
        Ok((body, cache_state)) => cors_json_response(
            StatusCode::OK,
            "public, max-age=1, stale-while-revalidate=3",
            Some(cache_state),
            body,
        ),
        Err((status, msg)) => cors_json_response(
            status,
            "no-store",
            None,
            serde_json::json!({ "ok": false, "error": msg }).to_string(),
        ),
    }
}

async fn handle_v1_physics_slot(
    State(state): State<Arc<AppState>>,
    Path(slot_str): Path<String>,
) -> Response {
    let Ok(slot) = slot_str.parse::<u64>() else {
        return cors_json_response(
            StatusCode::BAD_REQUEST,
            "no-store",
            None,
            serde_json::json!({ "ok": false, "error": "invalid slot number" }).to_string(),
        );
    };

    match fetch_slot_physics_bytes(&state, slot).await {
        Ok((body, cache_state)) => cors_json_response(
            StatusCode::OK,
            "public, max-age=10, stale-while-revalidate=60",
            Some(cache_state),
            body,
        ),
        Err((status, msg)) => cors_json_response(
            status,
            "no-store",
            None,
            serde_json::json!({ "ok": false, "error": msg }).to_string(),
        ),
    }
}

// ---------------------------------------------------------------------------
// Zero-RPC Local SVM Transaction Tracer (`GET /v1/trace/:sig`, `POST /v1/trace/replay`)
// ---------------------------------------------------------------------------

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct TraceAccountOverride {
    pubkey: String,
    #[serde(default)]
    lamports: u64,
    owner: String,
    #[serde(default)]
    executable: bool,
    #[serde(default)]
    rent_epoch: u64,
    #[serde(default)]
    data_base64: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct TraceWindowRequest {
    #[serde(default)]
    from: Option<u64>,
    #[serde(default)]
    to: Option<u64>,
    #[serde(default, alias = "max_steps")]
    max_steps: Option<u64>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct TraceSigQuery {
    #[serde(default)]
    from: Option<u64>,
    #[serde(default)]
    to: Option<u64>,
    #[serde(default, alias = "max_steps")]
    max_steps: Option<u64>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct TraceReplayRequest {
    #[serde(default, alias = "tx", alias = "tx_base64")]
    transaction: Option<String>,
    #[serde(default)]
    encoding: Option<String>,
    #[serde(default)]
    signature: Option<String>,
    #[serde(default)]
    slot: Option<u64>,
    #[serde(default)]
    state_mode: Option<String>,
    #[serde(default)]
    window: Option<TraceWindowRequest>,
    #[serde(default)]
    account_overrides: Vec<TraceAccountOverride>,
}

#[derive(Debug, Serialize)]
struct SvmTraceWindowJson {
    #[serde(skip_serializing_if = "Option::is_none")]
    from: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    to: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    max_steps: Option<u64>,
}

/// Exact account object schema read by `svm/trace.blood::trace_json_cli`.
#[derive(Debug, Serialize)]
struct TraceRequestAccount {
    pubkey: String,
    lamports: u64,
    owner: String,
    executable: bool,
    data: String,
}

/// Exact stdin JSON schema read by `svm/trace.blood::trace_json_cli`.
#[derive(Debug, Serialize)]
struct SvmTraceStdinRequest {
    tx: String,
    slot: u64,
    block_time: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    parent_hash: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    window: Option<SvmTraceWindowJson>,
    accounts: Vec<TraceRequestAccount>,
}

struct PreparedTraceInput {
    slot: u64,
    signature: String,
    state_mode: &'static str,
    accounts_loaded: usize,
    program_data_loaded: usize,
    alt_tables_loaded: usize,
    original_status_verified: Option<bool>,
    original_err: Option<Value>,
    stdin_json: Vec<u8>,
}

#[allow(clippy::too_many_arguments)]
fn prepare_trace_from_db(
    db: &StateDb,
    raw_tx: Vec<u8>,
    slot: u64,
    block_time: i64,
    signature_hint: Option<String>,
    is_historical_from_db: bool,
    explicit_state_mode: Option<&str>,
    window: Option<SvmTraceWindowJson>,
    overrides: Vec<([u8; 32], StoredAccount)>,
    original_status_verified: Option<bool>,
    original_err: Option<Value>,
) -> Result<PreparedTraceInput, (StatusCode, String)> {
    let parsed = parse_transaction(&raw_tx, db).ok_or_else(|| {
        (
            StatusCode::BAD_REQUEST,
            "failed to parse Solana wire transaction".to_string(),
        )
    })?;

    let signature = signature_hint.unwrap_or_else(|| {
        parsed
            .signatures
            .first()
            .map(encode_signature)
            .unwrap_or_default()
    });

    // 1. Collect all unique referenced pubkeys: static + ALT-resolved + ALT tables + core sysvars.
    let mut keys: Vec<[u8; 32]> = Vec::with_capacity(parsed.all_keys.len() + parsed.lookups.len() + TRACE_SYSVARS.len());
    let mut seen: HashSet<[u8; 32]> = HashSet::with_capacity(parsed.all_keys.len() + 16);
    for &k in &parsed.all_keys {
        if seen.insert(k) {
            keys.push(k);
        }
    }
    let alt_tables_loaded = parsed.lookups.len();
    for lk in &parsed.lookups {
        if seen.insert(lk.account_key) {
            keys.push(lk.account_key);
        }
    }
    let sysvar_set: HashSet<[u8; 32]> = TRACE_SYSVARS.iter().copied().collect();
    for &sv in &TRACE_SYSVARS {
        if seen.insert(sv) {
            keys.push(sv);
        }
    }

    // 2. For historical txs, check the pre-state undo ring (`get_account_prestate_at_slot`)
    //    for every referenced account BEFORE falling back to tip state from RocksDB.
    let mut account_map: HashMap<[u8; 32], StoredAccount> = HashMap::with_capacity(keys.len() + 8);
    let mut restored_from_prestate: HashSet<[u8; 32]> = HashSet::new();
    let mut fallback_keys: Vec<[u8; 32]> = Vec::with_capacity(keys.len());
    let mut programdata_keys: Vec<[u8; 32]> = Vec::new();
    let mut programdata_seen: HashSet<[u8; 32]> = HashSet::new();

    if is_historical_from_db {
        let snap_ready = db.is_snapshot_ready();
        let signer_set: HashSet<[u8; 32]> = parsed.signers.iter().copied().collect();
        for &key in &keys {
            if let Some(maybe_pre) = db.get_account_prestate_at_slot(&key, slot) {
                match maybe_pre {
                    Some(pre_acct) => {
                        restored_from_prestate.insert(key);
                        if let Some(pd_key) = parse_upgradeable_programdata_address(&pre_acct) {
                            if !seen.contains(&pd_key) && programdata_seen.insert(pd_key) {
                                programdata_keys.push(pd_key);
                            }
                        }
                        account_map.insert(key, pre_acct);
                    }
                    None if snap_ready && !signer_set.contains(&key) => {
                        // Authoritative pre-state absence (account created during `slot` after
                        // full snapshot was loaded).
                        restored_from_prestate.insert(key);
                    }
                    None => {
                        // Account was first observed at `slot` without full snapshot or is a tx
                        // signer (which must pre-exist); fall back to tip state instead of dropping it.
                        fallback_keys.push(key);
                    }
                }
            } else {
                fallback_keys.push(key);
            }
        }
    } else {
        fallback_keys.extend_from_slice(&keys);
    }

    if !fallback_keys.is_empty() {
        let loaded_primary = db.multi_get_accounts_arc(&fallback_keys).map_err(|e| {
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                format!("StateDb multi_get error: {e}"),
            )
        })?;
        for (key, maybe_acct) in fallback_keys.iter().zip(loaded_primary.into_iter()) {
            if let Some(acct_arc) = maybe_acct {
                if let Some(pd_key) = parse_upgradeable_programdata_address(&acct_arc) {
                    if !seen.contains(&pd_key) && programdata_seen.insert(pd_key) {
                        programdata_keys.push(pd_key);
                    }
                }
                account_map.insert(*key, (*acct_arc).clone());
            }
        }
    }

    // 3. Batch-load BPFLoaderUpgradeable ProgramData ELF accounts straight from local RocksDB (0 RPC!),
    //    also checking pre-state undo ring first for historical traces.
    let mut program_data_loaded = 0usize;
    if !programdata_keys.is_empty() {
        let mut pd_fallback: Vec<[u8; 32]> = Vec::new();
        if is_historical_from_db {
            for &pd_key in &programdata_keys {
                if let Some(maybe_pre_pd) = db.get_account_prestate_at_slot(&pd_key, slot) {
                    if let Some(pre_pd) = maybe_pre_pd {
                        program_data_loaded += 1;
                        account_map.insert(pd_key, pre_pd);
                    }
                } else {
                    pd_fallback.push(pd_key);
                }
            }
        } else {
            pd_fallback = programdata_keys;
        }
        if !pd_fallback.is_empty() {
            let loaded_pd = db.multi_get_accounts_arc(&pd_fallback).map_err(|e| {
                (
                    StatusCode::INTERNAL_SERVER_ERROR,
                    format!("StateDb ProgramData load error: {e}"),
                )
            })?;
            for (pd_key, maybe_pd) in pd_fallback.into_iter().zip(loaded_pd.into_iter()) {
                if let Some(pd_arc) = maybe_pd {
                    program_data_loaded += 1;
                    account_map.insert(pd_key, (*pd_arc).clone());
                }
            }
        }
    }

    // 4. Apply any caller-supplied account overrides (POST /v1/trace/replay).
    let has_overrides = !overrides.is_empty();
    for (k, acct) in overrides {
        account_map.insert(k, acct);
    }

    // 5. Determine explicit `stateMode: "pre_state" | "tip_replay"`.
    //    For historical txs: "pre_state" when at least one touched account was restored from
    //    the pre-state undo ring and every remaining touched non-sysvar account is unchanged
    //    since before `slot` (or also restored from the undo ring), else "tip_replay".
    let state_mode: &'static str = match explicit_state_mode {
        Some("pre_state") => "pre_state",
        Some("tip_replay") => "tip_replay",
        _ if !is_historical_from_db => "pre_state",
        _ if has_overrides => "pre_state",
        _ => {
            let mut saw_touched = false;
            let mut all_touched_prestate = !restored_from_prestate.is_empty();
            if all_touched_prestate {
                for k in &keys {
                    if sysvar_set.contains(k) {
                        continue;
                    }
                    saw_touched = true;
                    if restored_from_prestate.contains(k) {
                        continue;
                    }
                    if !account_map.get(k).is_some_and(|a| a.slot < slot) {
                        all_touched_prestate = false;
                        break;
                    }
                }
            }
            if saw_touched && all_touched_prestate {
                "pre_state"
            } else {
                "tip_replay"
            }
        }
    };

    // 6. Build compact JSON trace payload bounded by TRACE_MAX_TOTAL_ACCOUNT_BYTES.
    let mut total_data_bytes = 0usize;
    let mut accounts_out: Vec<TraceRequestAccount> = Vec::with_capacity(account_map.len());
    let mut ordered_keys: Vec<[u8; 32]> = account_map.keys().copied().collect();
    ordered_keys.sort_unstable();
    for k in ordered_keys {
        let acct = &account_map[&k];
        total_data_bytes = total_data_bytes.saturating_add(acct.data.len());
        if total_data_bytes > TRACE_MAX_TOTAL_ACCOUNT_BYTES {
            return Err((
                StatusCode::PAYLOAD_TOO_LARGE,
                "referenced accounts + ProgramData ELFs exceed 32 MiB trace cap".to_string(),
            ));
        }
        accounts_out.push(TraceRequestAccount {
            pubkey: encode_pubkey(&k),
            lamports: acct.lamports,
            owner: encode_pubkey(&acct.owner),
            executable: acct.executable,
            data: base64::engine::general_purpose::STANDARD.encode(&acct.data),
        });
    }

    let parent_hash = db
        .get_block(slot)
        .ok()
        .flatten()
        .and_then(|blk| db.get_block(blk.parent_slot).ok().flatten())
        .map(|parent_blk| parent_blk.blockhash)
        .filter(|bh| !bh.is_empty());

    let accounts_loaded = accounts_out.len();
    let req_obj = SvmTraceStdinRequest {
        tx: base64::engine::general_purpose::STANDARD.encode(&raw_tx),
        slot,
        block_time: block_time.max(0) as u64,
        parent_hash,
        window,
        accounts: accounts_out,
    };
    let stdin_json = serde_json::to_vec(&req_obj).map_err(|e| {
        (
            StatusCode::INTERNAL_SERVER_ERROR,
            format!("failed to encode trace request JSON: {e}"),
        )
    })?;

    Ok(PreparedTraceInput {
        slot,
        signature,
        state_mode,
        accounts_loaded,
        program_data_loaded,
        alt_tables_loaded,
        original_status_verified,
        original_err,
        stdin_json,
    })
}

async fn execute_svm_trace(
    state: &Arc<AppState>,
    prepared: PreparedTraceInput,
    cache_control: &'static str,
) -> Response {
    let slot_physics_fut = fetch_slot_physics_optional_json(state, prepared.slot);

    let Ok(_permit) = Arc::clone(&state.trace.trace_sem).try_acquire_owned() else {
        let slot_physics = slot_physics_fut.await;
        return cors_json_response(
            StatusCode::TOO_MANY_REQUESTS,
            "no-store",
            None,
            serde_json::json!({
                "ok": false,
                "error": "svm trace concurrency limit reached (max 2 in-flight)",
                "signature": prepared.signature,
                "slot": prepared.slot,
                "stateMode": prepared.state_mode,
                "slotPhysics": slot_physics,
                "accountsLoaded": prepared.accounts_loaded,
                "programDataLoaded": prepared.program_data_loaded,
                "altTablesLoaded": prepared.alt_tables_loaded,
            })
            .to_string(),
        );
    };

    let started = Instant::now();
    let svm_bin = state.trace.svm_bin.clone();
    let timeout_dur = state.trace.trace_timeout;

    let spawn_res = tokio::process::Command::new(&svm_bin)
        .arg("trace")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .spawn();

    let mut child = match spawn_res {
        Ok(c) => c,
        Err(e) => {
            let slot_physics = slot_physics_fut.await;
            return cors_json_response(
                StatusCode::SERVICE_UNAVAILABLE,
                "no-store",
                None,
                serde_json::json!({
                    "ok": false,
                    "error": format!("svm trace binary unavailable: {e}"),
                    "binary": svm_bin.display().to_string(),
                    "signature": prepared.signature,
                    "slot": prepared.slot,
                    "stateMode": prepared.state_mode,
                    "slotPhysics": slot_physics,
                    "accountsLoaded": prepared.accounts_loaded,
                    "programDataLoaded": prepared.program_data_loaded,
                    "altTablesLoaded": prepared.alt_tables_loaded,
                })
                .to_string(),
            );
        }
    };

    let stdin_payload = prepared.stdin_json;
    let exec_fut = async move {
        if let Some(mut stdin) = child.stdin.take() {
            if let Err(e) = stdin.write_all(&stdin_payload).await {
                if e.kind() != std::io::ErrorKind::BrokenPipe {
                    return Err(format!("failed writing trace request to svm stdin: {e}"));
                }
            }
            let _ = stdin.shutdown().await;
            drop(stdin);
        }
        child
            .wait_with_output()
            .await
            .map_err(|e| format!("failed waiting for svm trace process: {e}"))
    };

    let (trace_res, slot_physics) = tokio::join!(
        tokio::time::timeout(timeout_dur, exec_fut),
        slot_physics_fut
    );
    let exec_ms = started.elapsed().as_millis() as u64;

    match trace_res {
        Err(_) => cors_json_response(
            StatusCode::GATEWAY_TIMEOUT,
            "no-store",
            None,
            serde_json::json!({
                "ok": false,
                "error": format!("svm trace timed out after {}ms", timeout_dur.as_millis()),
                "signature": prepared.signature,
                "slot": prepared.slot,
                "stateMode": prepared.state_mode,
                "slotPhysics": slot_physics,
                "accountsLoaded": prepared.accounts_loaded,
                "programDataLoaded": prepared.program_data_loaded,
                "altTablesLoaded": prepared.alt_tables_loaded,
                "execMs": exec_ms,
            })
            .to_string(),
        ),
        Ok(Err(msg)) => cors_json_response(
            StatusCode::BAD_GATEWAY,
            "no-store",
            None,
            serde_json::json!({
                "ok": false,
                "error": msg,
                "signature": prepared.signature,
                "slot": prepared.slot,
                "stateMode": prepared.state_mode,
                "slotPhysics": slot_physics,
                "accountsLoaded": prepared.accounts_loaded,
                "programDataLoaded": prepared.program_data_loaded,
                "altTablesLoaded": prepared.alt_tables_loaded,
                "execMs": exec_ms,
            })
            .to_string(),
        ),
        Ok(Ok(output)) if !output.status.success() => {
            let stderr_snip: String = String::from_utf8_lossy(&output.stderr)
                .trim()
                .chars()
                .take(400)
                .collect();
            cors_json_response(
                StatusCode::BAD_GATEWAY,
                "no-store",
                None,
                serde_json::json!({
                    "ok": false,
                    "error": format!(
                        "svm trace exited with status {}{}",
                        output.status,
                        if stderr_snip.is_empty() { String::new() } else { format!(": {stderr_snip}") }
                    ),
                    "signature": prepared.signature,
                    "slot": prepared.slot,
                    "stateMode": prepared.state_mode,
                    "slotPhysics": slot_physics,
                    "accountsLoaded": prepared.accounts_loaded,
                    "programDataLoaded": prepared.program_data_loaded,
                    "altTablesLoaded": prepared.alt_tables_loaded,
                    "execMs": exec_ms,
                })
                .to_string(),
            )
        }
        Ok(Ok(output)) => match serde_json::from_slice::<Value>(&output.stdout) {
            Ok(Value::Object(mut obj)) => {
                // Preserve `svm trace` execution `ok` if explicitly present (default true);
                // also expose camelCase `unitsConsumed` / `totalCu` aliases alongside `units_consumed`.
                if !obj.contains_key("ok") {
                    obj.insert("ok".to_string(), Value::Bool(true));
                }
                if let Some(cu) = obj.get("units_consumed").and_then(Value::as_u64) {
                    obj.entry("unitsConsumed".to_string())
                        .or_insert_with(|| Value::from(cu));
                    obj.entry("totalCu".to_string())
                        .or_insert_with(|| Value::from(cu));
                }
                obj.insert(
                    "signature".to_string(),
                    Value::String(prepared.signature),
                );
                obj.insert("slot".to_string(), Value::from(prepared.slot));
                obj.insert(
                    "stateMode".to_string(),
                    Value::String(prepared.state_mode.to_string()),
                );
                obj.insert(
                    "slotPhysics".to_string(),
                    slot_physics.unwrap_or(Value::Null),
                );
                obj.insert(
                    "accountsLoaded".to_string(),
                    Value::from(prepared.accounts_loaded),
                );
                obj.insert(
                    "programDataLoaded".to_string(),
                    Value::from(prepared.program_data_loaded),
                );
                obj.insert(
                    "altTablesLoaded".to_string(),
                    Value::from(prepared.alt_tables_loaded),
                );
                obj.insert("execMs".to_string(), Value::from(exec_ms));
                if let Some(verified) = prepared.original_status_verified {
                    obj.insert(
                        "originalStatusVerified".to_string(),
                        Value::Bool(verified),
                    );
                }
                if let Some(orig_err) = prepared.original_err {
                    obj.insert("originalErr".to_string(), orig_err);
                }
                cors_json_response(
                    StatusCode::OK,
                    cache_control,
                    None,
                    Value::Object(obj).to_string(),
                )
            }
            Ok(other) => {
                let mut body = serde_json::json!({
                    "ok": true,
                    "signature": prepared.signature,
                    "slot": prepared.slot,
                    "stateMode": prepared.state_mode,
                    "slotPhysics": slot_physics,
                    "accountsLoaded": prepared.accounts_loaded,
                    "programDataLoaded": prepared.program_data_loaded,
                    "altTablesLoaded": prepared.alt_tables_loaded,
                    "execMs": exec_ms,
                    "trace": other,
                });
                if let Some(obj) = body.as_object_mut() {
                    if let Some(verified) = prepared.original_status_verified {
                        obj.insert(
                            "originalStatusVerified".to_string(),
                            Value::Bool(verified),
                        );
                    }
                    if let Some(orig_err) = prepared.original_err {
                        obj.insert("originalErr".to_string(), orig_err);
                    }
                }
                cors_json_response(StatusCode::OK, cache_control, None, body.to_string())
            }
            Err(e) => cors_json_response(
                StatusCode::BAD_GATEWAY,
                "no-store",
                None,
                serde_json::json!({
                    "ok": false,
                    "error": format!("svm trace returned invalid JSON: {e}"),
                    "signature": prepared.signature,
                    "slot": prepared.slot,
                    "stateMode": prepared.state_mode,
                    "slotPhysics": slot_physics,
                    "accountsLoaded": prepared.accounts_loaded,
                    "programDataLoaded": prepared.program_data_loaded,
                    "altTablesLoaded": prepared.alt_tables_loaded,
                    "execMs": exec_ms,
                })
                .to_string(),
            ),
        },
    }
}

async fn handle_v1_trace_sig(
    State(state): State<Arc<AppState>>,
    Path(sig_str): Path<String>,
    Query(q): Query<TraceSigQuery>,
) -> Response {
    let Some(sig_bytes) = decode_signature(&sig_str) else {
        return cors_json_response(
            StatusCode::BAD_REQUEST,
            "no-store",
            None,
            serde_json::json!({ "ok": false, "error": "invalid base58 transaction signature" })
                .to_string(),
        );
    };

    let window = if q.from.is_some() || q.to.is_some() || q.max_steps.is_some() {
        Some(SvmTraceWindowJson {
            from: q.from,
            to: q.to,
            max_steps: q.max_steps,
        })
    } else {
        None
    };

    let db = Arc::clone(&state.db);
    let sig_clone = sig_str.clone();
    let prep_res = tokio::task::spawn_blocking(move || {
        let tx = db
            .get_tx(&sig_bytes)
            .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, format!("StateDb error: {e}")))?
            .ok_or_else(|| {
                (
                    StatusCode::NOT_FOUND,
                    "transaction not found in local StateDb".to_string(),
                )
            })?;
        prepare_trace_from_db(
            db.as_ref(),
            tx.raw,
            tx.slot,
            tx.block_time,
            Some(sig_clone),
            true,
            None,
            window,
            Vec::new(),
            Some(tx.exec_verified),
            Some(err_option_to_json(tx.err)),
        )
    })
    .await;

    let prepared = match prep_res {
        Ok(Ok(p)) => p,
        Ok(Err((status, msg))) => {
            return cors_json_response(
                status,
                "no-store",
                None,
                serde_json::json!({ "ok": false, "error": msg }).to_string(),
            );
        }
        Err(e) => {
            return cors_json_response(
                StatusCode::INTERNAL_SERVER_ERROR,
                "no-store",
                None,
                serde_json::json!({ "ok": false, "error": format!("trace prepare task failed: {e}") })
                    .to_string(),
            );
        }
    };

    execute_svm_trace(&state, prepared, "public, max-age=5, stale-while-revalidate=30").await
}

async fn handle_v1_trace_replay(
    State(state): State<Arc<AppState>>,
    body: Bytes,
) -> Response {
    let req: TraceReplayRequest = match serde_json::from_slice(&body) {
        Ok(r) => r,
        Err(e) => {
            return cors_json_response(
                StatusCode::BAD_REQUEST,
                "no-store",
                None,
                serde_json::json!({ "ok": false, "error": format!("invalid replay JSON body: {e}") })
                    .to_string(),
            );
        }
    };

    if req.account_overrides.len() > TRACE_MAX_OVERRIDES {
        return cors_json_response(
            StatusCode::BAD_REQUEST,
            "no-store",
            None,
            serde_json::json!({
                "ok": false,
                "error": format!("accountOverrides exceeds max {TRACE_MAX_OVERRIDES}")
            })
            .to_string(),
        );
    }

    if let Some(ref mode) = req.state_mode {
        if mode != "pre_state" && mode != "tip_replay" {
            return cors_json_response(
                StatusCode::BAD_REQUEST,
                "no-store",
                None,
                serde_json::json!({
                    "ok": false,
                    "error": "stateMode must be \"pre_state\" or \"tip_replay\""
                })
                .to_string(),
            );
        }
    }

    let mut parsed_overrides: Vec<([u8; 32], StoredAccount)> =
        Vec::with_capacity(req.account_overrides.len());
    let override_slot = req.slot.unwrap_or_else(|| head_slot(state.db.as_ref()));
    for (idx, ov) in req.account_overrides.into_iter().enumerate() {
        let Some(pk) = decode_pubkey(&ov.pubkey) else {
            return cors_json_response(
                StatusCode::BAD_REQUEST,
                "no-store",
                None,
                serde_json::json!({
                    "ok": false,
                    "error": format!("invalid pubkey in accountOverrides[{idx}]")
                })
                .to_string(),
            );
        };
        let Some(owner) = decode_pubkey(&ov.owner) else {
            return cors_json_response(
                StatusCode::BAD_REQUEST,
                "no-store",
                None,
                serde_json::json!({
                    "ok": false,
                    "error": format!("invalid owner in accountOverrides[{idx}]")
                })
                .to_string(),
            );
        };
        let data = if ov.data_base64.is_empty() {
            Vec::new()
        } else {
            match base64::engine::general_purpose::STANDARD.decode(&ov.data_base64) {
                Ok(d) if d.len() <= MAX_SEED_ACCOUNT_DATA => d,
                Ok(_) => {
                    return cors_json_response(
                        StatusCode::BAD_REQUEST,
                        "no-store",
                        None,
                        serde_json::json!({
                            "ok": false,
                            "error": format!("dataBase64 exceeds max size in accountOverrides[{idx}]")
                        })
                        .to_string(),
                    );
                }
                Err(e) => {
                    return cors_json_response(
                        StatusCode::BAD_REQUEST,
                        "no-store",
                        None,
                        serde_json::json!({
                            "ok": false,
                            "error": format!("invalid dataBase64 in accountOverrides[{idx}]: {e}")
                        })
                        .to_string(),
                    );
                }
            }
        };
        parsed_overrides.push((
            pk,
            StoredAccount {
                slot: override_slot,
                lamports: ov.lamports,
                owner,
                executable: ov.executable,
                rent_epoch: ov.rent_epoch,
                sure: true,
                stale: false,
                data,
            },
        ));
    }

    let decoded_raw_tx: Option<Vec<u8>> = match req.transaction.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        Some(tx_str) => {
            let enc = req
                .encoding
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or("base64");
            let bytes = match enc {
                "base64" => base64::engine::general_purpose::STANDARD
                    .decode(tx_str)
                    .map_err(|e| format!("invalid base64 transaction: {e}")),
                "base58" => bs58::decode(tx_str)
                    .into_vec()
                    .map_err(|e| format!("invalid base58 transaction: {e}")),
                other => Err(format!("unsupported transaction encoding: {other}")),
            };
            match bytes {
                Ok(b) => Some(b),
                Err(msg) => {
                    return cors_json_response(
                        StatusCode::BAD_REQUEST,
                        "no-store",
                        None,
                        serde_json::json!({ "ok": false, "error": msg }).to_string(),
                    );
                }
            }
        }
        None => None,
    };

    let sig_lookup: Option<(String, [u8; 64])> = if decoded_raw_tx.is_none() {
        let Some(sig_s) = req.signature.as_deref().map(str::trim).filter(|s| !s.is_empty()) else {
            return cors_json_response(
                StatusCode::BAD_REQUEST,
                "no-store",
                None,
                serde_json::json!({
                    "ok": false,
                    "error": "replay request requires either \"transaction\" or \"signature\""
                })
                .to_string(),
            );
        };
        let Some(sig_b) = decode_signature(sig_s) else {
            return cors_json_response(
                StatusCode::BAD_REQUEST,
                "no-store",
                None,
                serde_json::json!({ "ok": false, "error": "invalid base58 signature" }).to_string(),
            );
        };
        Some((sig_s.to_string(), sig_b))
    } else {
        None
    };

    let db = Arc::clone(&state.db);
    let slot_override = req.slot;
    let explicit_mode = req.state_mode;
    let window = req.window.map(|w| SvmTraceWindowJson {
        from: w.from,
        to: w.to,
        max_steps: w.max_steps,
    });
    let prep_res = tokio::task::spawn_blocking(move || {
        if let Some(raw_tx) = decoded_raw_tx {
            let eff_slot = slot_override.unwrap_or_else(|| head_slot(db.as_ref()));
            let block_time = db
                .get_block(eff_slot)
                .ok()
                .flatten()
                .map(|b| b.block_time)
                .unwrap_or(0);
            prepare_trace_from_db(
                db.as_ref(),
                raw_tx,
                eff_slot,
                block_time,
                None,
                false,
                explicit_mode.as_deref(),
                window,
                parsed_overrides,
                None,
                None,
            )
        } else {
            let (sig_s, sig_b) = sig_lookup.unwrap();
            let tx = db
                .get_tx(&sig_b)
                .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, format!("StateDb error: {e}")))?
                .ok_or_else(|| {
                    (
                        StatusCode::NOT_FOUND,
                        "transaction not found in local StateDb".to_string(),
                    )
                })?;
            let eff_slot = slot_override.unwrap_or(tx.slot);
            prepare_trace_from_db(
                db.as_ref(),
                tx.raw,
                eff_slot,
                tx.block_time,
                Some(sig_s),
                true,
                explicit_mode.as_deref(),
                window,
                parsed_overrides,
                Some(tx.exec_verified),
                Some(err_option_to_json(tx.err)),
            )
        }
    })
    .await;

    let prepared = match prep_res {
        Ok(Ok(p)) => p,
        Ok(Err((status, msg))) => {
            return cors_json_response(
                status,
                "no-store",
                None,
                serde_json::json!({ "ok": false, "error": msg }).to_string(),
            );
        }
        Err(e) => {
            return cors_json_response(
                StatusCode::INTERNAL_SERVER_ERROR,
                "no-store",
                None,
                serde_json::json!({ "ok": false, "error": format!("trace replay task failed: {e}") })
                    .to_string(),
            );
        }
    };

    execute_svm_trace(&state, prepared, "no-store").await
}

async fn handle_health(
    State(state): State<Arc<AppState>>,
) -> Result<Json<HealthResponse>, (StatusCode, Json<ErrorBody>)> {
    let progress = state.snapshot_progress.read().await.clone();
    let ws_stats = state.hub.stats();
    let db = Arc::clone(&state.db);
    let stats = tokio::task::spawn_blocking(move || db.stats(progress))
        .await
        .map_err(|e| error_response(StatusCode::INTERNAL_SERVER_ERROR, format!("task error: {e}")))?;
    Ok(Json(HealthResponse::from_stats(stats, ws_stats)))
}

async fn handle_get_schedule(State(state): State<Arc<AppState>>) -> Json<ScheduleStatusResponse> {
    Json(state.schedule.status())
}

async fn handle_schedule_refresh(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
) -> Result<Json<ScheduleRefreshResponse>, (StatusCode, Json<ErrorBody>)> {
    verify_send_key(&headers, &state.send_key)?;

    let status_slot = state.schedule.status().current_slot;
    let slot = if status_slot > 0 {
        status_slot
    } else {
        head_slot(state.db.as_ref())
    };
    let current_epoch = if slot > 0 {
        state.schedule.epoch_schedule().get_epoch(slot)
    } else {
        0
    };

    info!(
        slot,
        current_epoch,
        "P2P snapshot manifest EpochStakes refresh requested via POST /state/schedule/refresh"
    );

    let epochs_synced = crate::schedule::sync_epoch_stakes_from_manifest(
        &state.db,
        &state.schedule,
        &state.snapshot_config,
        current_epoch,
    )
    .await
    .map_err(|err| {
        let msg = format!("{err:#}");
        warn!(
            slot,
            current_epoch,
            error = %msg,
            "POST /state/schedule/refresh failed"
        );
        error_response(StatusCode::BAD_GATEWAY, msg)
    })?;

    Ok(Json(ScheduleRefreshResponse {
        ok: true,
        epochs_synced,
        schedule: state.schedule.status(),
    }))
}

async fn handle_get_account(
    State(state): State<Arc<AppState>>,
    Path(pubkey_str): Path<String>,
) -> Result<Json<AccountLookupResponse>, (StatusCode, Json<ErrorBody>)> {
    let key = decode_pubkey(&pubkey_str)
        .ok_or_else(|| error_response(StatusCode::BAD_REQUEST, "invalid base58 pubkey"))?;
    let db = Arc::clone(&state.db);
    let resp = tokio::task::spawn_blocking(move || -> anyhow::Result<AccountLookupResponse> {
        let head = head_slot(db.as_ref());
        let snap_ready = db.is_snapshot_ready();
        let stored = db.get_account(&key)?;
        Ok(build_account_lookup(head, snap_ready, stored))
    })
    .await
    .map_err(|e| error_response(StatusCode::INTERNAL_SERVER_ERROR, format!("task error: {e}")))?
    .map_err(|e| error_response(StatusCode::INTERNAL_SERVER_ERROR, format!("db error: {e}")))?;

    Ok(Json(resp))
}

async fn handle_post_accounts(
    State(state): State<Arc<AppState>>,
    body: Bytes,
) -> Result<Json<AccountsBatchResponse>, (StatusCode, Json<ErrorBody>)> {
    let tokens: Vec<String> = split_tokens(&body)
        .map_err(|e| error_response(StatusCode::BAD_REQUEST, e))?
        .into_iter()
        .map(ToString::to_string)
        .collect();

    if tokens.len() > MAX_ACCOUNTS_BATCH {
        return Err(error_response(
            StatusCode::BAD_REQUEST,
            format!("too many pubkeys (max {MAX_ACCOUNTS_BATCH})"),
        ));
    }

    let db = Arc::clone(&state.db);
    let resp = tokio::task::spawn_blocking(move || -> anyhow::Result<AccountsBatchResponse> {
        let head = head_slot(db.as_ref());
        let snap_ready = db.is_snapshot_ready();

        let mut valid_keys = Vec::with_capacity(tokens.len());
        let mut valid_positions = Vec::with_capacity(tokens.len());
        for (idx, tok) in tokens.iter().enumerate() {
            if let Some(pk) = decode_pubkey(tok) {
                valid_keys.push(pk);
                valid_positions.push(idx);
            }
        }

        let fetched = db.get_accounts_batch(&valid_keys)?;
        let mut out: Vec<AccountLookupResponse> = (0..tokens.len())
            .map(|_| unknown_account_lookup(head))
            .collect();

        let mut max_slot = head;
        for (pos, stored) in valid_positions.into_iter().zip(fetched.into_iter()) {
            let item = build_account_lookup(head, snap_ready, stored);
            if item.slot > max_slot {
                max_slot = item.slot;
            }
            out[pos] = item;
        }

        Ok(AccountsBatchResponse {
            slot: max_slot,
            accounts: out,
        })
    })
    .await
    .map_err(|e| error_response(StatusCode::INTERNAL_SERVER_ERROR, format!("task error: {e}")))?
    .map_err(|e| error_response(StatusCode::INTERNAL_SERVER_ERROR, format!("db error: {e}")))?;

    Ok(Json(resp))
}

async fn handle_get_tokens(
    State(state): State<Arc<AppState>>,
    Path(owner_str): Path<String>,
    Query(query): Query<TokensQuery>,
) -> Result<Json<TokensResponse>, (StatusCode, Json<ErrorBody>)> {
    let owner_key = decode_pubkey(&owner_str)
        .ok_or_else(|| error_response(StatusCode::BAD_REQUEST, "invalid owner pubkey"))?;

    let mint_filter = match query.mint.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        Some(m) => Some(
            decode_pubkey(m)
                .ok_or_else(|| error_response(StatusCode::BAD_REQUEST, "invalid mint filter"))?,
        ),
        None => None,
    };

    let mut unsupported_program = false;
    let program_filter: Option<u8> = match query
        .program
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        None => None,
        Some(p) if p.eq_ignore_ascii_case("spl") => Some(TOKEN_PROGRAM_TAG_SPL),
        Some(p) if p.eq_ignore_ascii_case("token2022") || p.eq_ignore_ascii_case("token-2022") => {
            Some(TOKEN_PROGRAM_TAG_2022)
        }
        Some(p) => {
            let pk = decode_pubkey(p)
                .ok_or_else(|| error_response(StatusCode::BAD_REQUEST, "invalid program filter"))?;
            if pk == SPL_TOKEN_PROGRAM_ID {
                Some(TOKEN_PROGRAM_TAG_SPL)
            } else if pk == TOKEN_2022_PROGRAM_ID {
                Some(TOKEN_PROGRAM_TAG_2022)
            } else {
                unsupported_program = true;
                None
            }
        }
    };

    let limit = query
        .limit
        .unwrap_or(DEFAULT_TOKENS_LIMIT)
        .min(MAX_TOKENS_LIMIT);

    let db = Arc::clone(&state.db);
    let resp = tokio::task::spawn_blocking(move || -> anyhow::Result<TokensResponse> {
        let head = head_slot(db.as_ref());
        let complete = db.is_snapshot_ready();

        if unsupported_program || limit == 0 {
            return Ok(TokensResponse {
                slot: head,
                complete,
                tokens: Vec::new(),
            });
        }

        let entries = db.get_owner_tokens(&owner_key, mint_filter.as_ref(), program_filter, limit)?;
        if entries.is_empty() {
            return Ok(TokensResponse {
                slot: head,
                complete,
                tokens: Vec::new(),
            });
        }

        let token_keys: Vec<[u8; 32]> = entries.iter().map(|e| e.token_account).collect();
        let token_accounts = db.get_accounts_batch(&token_keys)?;

        // Batch-read unique mint accounts from NVMe to provide accurate SPL/T22 decimals at 0 RPC.
        let mut unique_mints: Vec<[u8; 32]> = Vec::new();
        let mut seen_mints: HashSet<[u8; 32]> = HashSet::new();
        for e in &entries {
            if seen_mints.insert(e.mint) {
                unique_mints.push(e.mint);
            }
        }
        let mint_accounts = db.get_accounts_batch(&unique_mints)?;
        let mut mint_decimals: HashMap<[u8; 32], u8> = HashMap::with_capacity(unique_mints.len());
        for (mint_pk, maybe_acct) in unique_mints.into_iter().zip(mint_accounts.into_iter()) {
            if let Some(acct) = maybe_acct {
                if let Some(dec) = parse_spl_mint_decimals(&acct) {
                    mint_decimals.insert(mint_pk, dec);
                }
            }
        }

        let owner_b58 = encode_pubkey(&owner_key);
        let spl_b58 = encode_pubkey(&SPL_TOKEN_PROGRAM_ID);
        let t22_b58 = encode_pubkey(&TOKEN_2022_PROGRAM_ID);

        let mut tokens = Vec::with_capacity(entries.len());
        let mut max_slot = head;

        for (entry, maybe_acct) in entries.into_iter().zip(token_accounts.into_iter()) {
            let Some(acct) = maybe_acct else {
                continue;
            };
            if acct.lamports == 0 {
                continue;
            }
            let item_slot = acct.slot.max(entry.slot);
            if item_slot > max_slot {
                max_slot = item_slot;
            }
            let program = if entry.program == TOKEN_PROGRAM_TAG_2022 {
                t22_b58.clone()
            } else {
                spl_b58.clone()
            };
            let data_base64 = base64::engine::general_purpose::STANDARD.encode(&acct.data);
            tokens.push(TokenAccountItemResponse {
                pubkey: encode_pubkey(&entry.token_account),
                mint: encode_pubkey(&entry.mint),
                owner: owner_b58.clone(),
                amount: entry.amount.to_string(),
                program,
                slot: item_slot,
                lamports: acct.lamports,
                data_base64,
                decimals: mint_decimals.get(&entry.mint).copied(),
            });
        }

        Ok(TokensResponse {
            slot: max_slot,
            complete,
            tokens,
        })
    })
    .await
    .map_err(|e| error_response(StatusCode::INTERNAL_SERVER_ERROR, format!("task error: {e}")))?
    .map_err(|e| error_response(StatusCode::INTERNAL_SERVER_ERROR, format!("db error: {e}")))?;

    Ok(Json(resp))
}

async fn handle_get_signatures(
    State(state): State<Arc<AppState>>,
    Path(addr_str): Path<String>,
    Query(query): Query<SignaturesQuery>,
) -> Result<Json<SignaturesResponse>, (StatusCode, Json<ErrorBody>)> {
    let addr = decode_pubkey(&addr_str)
        .ok_or_else(|| error_response(StatusCode::BAD_REQUEST, "invalid Solana address"))?;

    let before = match query
        .before
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        Some(s) => Some(
            decode_signature(s)
                .ok_or_else(|| error_response(StatusCode::BAD_REQUEST, "invalid before signature"))?,
        ),
        None => None,
    };

    let until = match query
        .until
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        Some(s) => Some(
            decode_signature(s)
                .ok_or_else(|| error_response(StatusCode::BAD_REQUEST, "invalid until signature"))?,
        ),
        None => None,
    };

    let limit = query
        .limit
        .unwrap_or(DEFAULT_SIGS_LIMIT)
        .min(MAX_SIGS_LIMIT);

    let db = Arc::clone(&state.db);
    let resp = tokio::task::spawn_blocking(move || -> anyhow::Result<SignaturesResponse> {
        let head = head_slot(db.as_ref());
        let snap = db.snapshot_slot();
        let indexed_since = if snap > 0 { Some(snap) } else { None };
        let rows = db.get_signatures_for_address(&addr, limit, before.as_ref(), until.as_ref())?;
        let signatures = rows
            .into_iter()
            .map(|r| SignatureItemResponse {
                signature: encode_signature(&r.signature),
                slot: r.slot,
                err: err_option_to_json(r.err),
                memo: None,
                block_time: r.block_time,
                confirmation_status: "confirmed",
            })
            .collect();

        Ok(SignaturesResponse {
            slot: head,
            complete: false,
            indexed_since,
            signatures,
        })
    })
    .await
    .map_err(|e| error_response(StatusCode::INTERNAL_SERVER_ERROR, format!("task error: {e}")))?
    .map_err(|e| error_response(StatusCode::INTERNAL_SERVER_ERROR, format!("db error: {e}")))?;

    Ok(Json(resp))
}

async fn handle_post_statuses(
    State(state): State<Arc<AppState>>,
    body: Bytes,
) -> Result<Json<StatusesBatchResponse>, (StatusCode, Json<ErrorBody>)> {
    let tokens: Vec<String> = split_tokens(&body)
        .map_err(|e| error_response(StatusCode::BAD_REQUEST, e))?
        .into_iter()
        .map(ToString::to_string)
        .collect();

    if tokens.len() > MAX_STATUSES_BATCH {
        return Err(error_response(
            StatusCode::BAD_REQUEST,
            format!("too many signatures (max {MAX_STATUSES_BATCH})"),
        ));
    }

    let db = Arc::clone(&state.db);
    let resp = tokio::task::spawn_blocking(move || -> anyhow::Result<StatusesBatchResponse> {
        let head = head_slot(db.as_ref());

        let mut valid_sigs = Vec::with_capacity(tokens.len());
        let mut valid_positions = Vec::with_capacity(tokens.len());
        for (idx, tok) in tokens.iter().enumerate() {
            if let Some(sig) = decode_signature(tok) {
                valid_sigs.push(sig);
                valid_positions.push(idx);
            }
        }

        let fetched = db.get_txs_status_batch(&valid_sigs)?;
        let mut out: Vec<StatusItemResponse> = tokens
            .iter()
            .map(|sig_str| StatusItemResponse {
                signature: sig_str.clone(),
                found: false,
                slot: 0,
                err: Value::Null,
                confirmation_status: "confirmed",
            })
            .collect();

        let mut max_slot = head;
        for (pos, maybe_status) in valid_positions.into_iter().zip(fetched.into_iter()) {
            if let Some((tx_slot, err_opt)) = maybe_status {
                if tx_slot > max_slot {
                    max_slot = tx_slot;
                }
                out[pos].found = true;
                out[pos].slot = tx_slot;
                out[pos].err = err_option_to_json(err_opt);
            }
        }

        Ok(StatusesBatchResponse {
            slot: max_slot,
            statuses: out,
        })
    })
    .await
    .map_err(|e| error_response(StatusCode::INTERNAL_SERVER_ERROR, format!("task error: {e}")))?
    .map_err(|e| error_response(StatusCode::INTERNAL_SERVER_ERROR, format!("db error: {e}")))?;

    Ok(Json(resp))
}

async fn handle_get_tx(
    State(state): State<Arc<AppState>>,
    Path(sig_str): Path<String>,
) -> Result<Json<TxResponse>, (StatusCode, Json<ErrorBody>)> {
    let sig = decode_signature(&sig_str)
        .ok_or_else(|| error_response(StatusCode::BAD_REQUEST, "invalid transaction signature"))?;

    let db = Arc::clone(&state.db);
    let found = tokio::task::spawn_blocking(move || db.get_tx(&sig))
        .await
        .map_err(|e| error_response(StatusCode::INTERNAL_SERVER_ERROR, format!("task error: {e}")))?
        .map_err(|e| error_response(StatusCode::INTERNAL_SERVER_ERROR, format!("db error: {e}")))?;

    let Some(tx) = found else {
        return Err(error_response(
            StatusCode::NOT_FOUND,
            "transaction not found",
        ));
    };

    Ok(Json(TxResponse {
        found: true,
        slot: tx.slot,
        block_time: tx.block_time,
        fee: tx.fee,
        err: err_option_to_json(tx.err),
        raw_base64: base64::engine::general_purpose::STANDARD.encode(&tx.raw),
        signers: tx.signers.iter().map(encode_pubkey).collect(),
        programs: tx.programs.iter().map(encode_pubkey).collect(),
    }))
}

async fn handle_get_block(
    State(state): State<Arc<AppState>>,
    Path(slot_str): Path<String>,
) -> Result<Json<BlockResponse>, (StatusCode, Json<ErrorBody>)> {
    let slot: u64 = slot_str
        .parse()
        .map_err(|_| error_response(StatusCode::BAD_REQUEST, "invalid slot number"))?;

    let db = Arc::clone(&state.db);
    let found = tokio::task::spawn_blocking(move || db.get_block(slot))
        .await
        .map_err(|e| error_response(StatusCode::INTERNAL_SERVER_ERROR, format!("task error: {e}")))?
        .map_err(|e| error_response(StatusCode::INTERNAL_SERVER_ERROR, format!("db error: {e}")))?;

    let Some(blk) = found else {
        return Err(error_response(StatusCode::NOT_FOUND, "block not found"));
    };

    Ok(Json(BlockResponse {
        found: true,
        slot: blk.slot,
        blockhash: blk.blockhash,
        parent_slot: blk.parent_slot,
        block_time: blk.block_time,
        tx_count: blk.tx_count,
        signatures: blk.signatures,
    }))
}

async fn handle_seed(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    body: Bytes,
) -> Result<Json<SeedResponse>, (StatusCode, Json<ErrorBody>)> {
    verify_send_key(&headers, &state.send_key)?;

    if body.is_empty() {
        return Err(error_response(StatusCode::BAD_REQUEST, "empty seed body"));
    }

    let first_non_ws = body.iter().copied().find(|b| !b.is_ascii_whitespace());
    let content_type = headers
        .get("content-type")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    let looks_json = first_non_ws == Some(b'{')
        || content_type.to_ascii_lowercase().contains("application/json");

    let (slot, records) = if looks_json {
        decode_json_seed_batch(&body)
            .map_err(|e| error_response(StatusCode::BAD_REQUEST, e))?
    } else {
        decode_binary_seed_batch(&body)
            .map_err(|e| error_response(StatusCode::BAD_REQUEST, e))?
    };

    if records.is_empty() {
        return Ok(Json(SeedResponse {
            ok: true,
            seeded: 0,
            slot,
        }));
    }

    let db = Arc::clone(&state.db);
    let seeded = tokio::task::spawn_blocking(move || -> anyhow::Result<usize> {
        let keys: Vec<[u8; 32]> = records.iter().map(|(k, _)| *k).collect();
        let existing = db.get_accounts_batch(&keys)?;

        let mut to_write = Vec::with_capacity(records.len());
        for ((key, acct), cur) in records.into_iter().zip(existing.into_iter()) {
            // Preserve freshness: never overwrite a strictly newer non-stale record.
            if let Some(prev) = cur {
                if !prev.stale && prev.slot > acct.slot {
                    continue;
                }
            }
            to_write.push((key, acct));
        }

        let count = to_write.len();
        if count > 0 {
            db.put_accounts_batch(&to_write)?;
        }
        Ok(count)
    })
    .await
    .map_err(|e| error_response(StatusCode::INTERNAL_SERVER_ERROR, format!("task error: {e}")))?
    .map_err(|e| error_response(StatusCode::INTERNAL_SERVER_ERROR, format!("db error: {e}")))?;

    Ok(Json(SeedResponse {
        ok: true,
        seeded,
        slot,
    }))
}

async fn handle_snapshot_start(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
) -> Result<(StatusCode, Json<SnapshotStartResponse>), (StatusCode, Json<ErrorBody>)> {
    verify_send_key(&headers, &state.send_key)?;

    if spawn_snapshot_if_idle(&state) {
        info!("snapshot bootstrap triggered on demand via POST /state/snapshot/start");
        Ok((
            StatusCode::ACCEPTED,
            Json(SnapshotStartResponse {
                ok: true,
                started: true,
                status: "started",
            }),
        ))
    } else {
        warn!("POST /state/snapshot/start ignored because snapshot bootstrap is already running");
        Ok((
            StatusCode::ACCEPTED,
            Json(SnapshotStartResponse {
                ok: true,
                started: false,
                status: "already_running",
            }),
        ))
    }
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
        || lower.contains("contains an empty")
        || lower.contains("unsupported jito transaction encoding")
    {
        JITO_ERR_INVALID_PARAMS
    } else if lower.contains("-32097")
        || lower.contains("http 429")
        || lower.contains("rate limit")
        || lower.contains("rate-limit")
        || lower.contains("too many requests")
        || lower.contains("congested")
    {
        JITO_ERR_RATE_LIMITED
    } else {
        JITO_ERR_SERVER
    };
    (code, msg)
}

async fn handle_jito_tips() -> Json<JitoTipsResponse> {
    Json(JitoTipsResponse {
        tip_accounts: &JITO_TIP_ACCOUNTS,
    })
}

async fn handle_jito_bundles(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    body: Bytes,
) -> Result<Json<JitoBundlesResponse>, (StatusCode, Json<ErrorBody>)> {
    verify_send_key(&headers, &state.send_key)?;

    let req: JitoBundlesRequest = serde_json::from_slice(&body)
        .map_err(|e| error_response(StatusCode::BAD_REQUEST, format!("invalid JSON body: {e}")))?;

    match state
        .jito
        .send_bundle(&req.transactions, req.encoding.as_deref())
        .await
    {
        Ok(res) => Ok(Json(JitoBundlesResponse::Ok {
            ok: true,
            bundle_id: res.result,
            region: res.region,
        })),
        Err(err) => {
            let (code, message) = map_jito_error(&err);
            Ok(Json(JitoBundlesResponse::Err {
                ok: false,
                code,
                message,
            }))
        }
    }
}

async fn handle_jito_transactions(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    body: Bytes,
) -> Result<Json<JitoTransactionResponse>, (StatusCode, Json<ErrorBody>)> {
    verify_send_key(&headers, &state.send_key)?;

    let req: JitoTransactionRequest = serde_json::from_slice(&body)
        .map_err(|e| error_response(StatusCode::BAD_REQUEST, format!("invalid JSON body: {e}")))?;

    match state
        .jito
        .send_transaction(&req.transaction, req.encoding.as_deref(), req.bundle_only)
        .await
    {
        Ok(res) => Ok(Json(JitoTransactionResponse::Ok {
            ok: true,
            signature: res.result,
            bundle_id: res.bundle_id,
            region: res.region,
        })),
        Err(err) => {
            let (code, message) = map_jito_error(&err);
            Ok(Json(JitoTransactionResponse::Err {
                ok: false,
                code,
                message,
            }))
        }
    }
}

async fn handle_jito_statuses(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    body: Bytes,
) -> Result<Json<JitoRpcResultResponse<BundleStatusesResult>>, (StatusCode, Json<ErrorBody>)> {
    verify_send_key(&headers, &state.send_key)?;

    let req: JitoBundleIdsRequest = serde_json::from_slice(&body)
        .map_err(|e| error_response(StatusCode::BAD_REQUEST, format!("invalid JSON body: {e}")))?;

    match state.jito.get_bundle_statuses(&req.bundle_ids).await {
        Ok(res) => Ok(Json(JitoRpcResultResponse::Ok {
            ok: true,
            result: res.result,
            region: res.region,
        })),
        Err(err) => {
            let (code, message) = map_jito_error(&err);
            Ok(Json(JitoRpcResultResponse::Err {
                ok: false,
                code,
                message,
            }))
        }
    }
}

async fn handle_jito_inflight(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    body: Bytes,
) -> Result<Json<JitoRpcResultResponse<InflightBundleStatusesResult>>, (StatusCode, Json<ErrorBody>)>
{
    verify_send_key(&headers, &state.send_key)?;

    let req: JitoBundleIdsRequest = serde_json::from_slice(&body)
        .map_err(|e| error_response(StatusCode::BAD_REQUEST, format!("invalid JSON body: {e}")))?;

    match state.jito.get_inflight_bundle_statuses(&req.bundle_ids).await {
        Ok(res) => Ok(Json(JitoRpcResultResponse::Ok {
            ok: true,
            result: res.result,
            region: res.region,
        })),
        Err(err) => {
            let (code, message) = map_jito_error(&err);
            Ok(Json(JitoRpcResultResponse::Err {
                ok: false,
                code,
                message,
            }))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::jito::{JitoConfig, JITO_BUNDLE_ID_HEADER};
    use crate::types::{StoredBlock, StoredTx};
    use axum::http::header::{HeaderName, HeaderValue};
    use tempfile::tempdir;
    use tokio::net::TcpListener;

    async fn spawn_test_server_with_jito(
        send_key: &str,
        jito: Arc<JitoRelay>,
    ) -> (String, Arc<AppState>, tempfile::TempDir) {
        let dir = tempdir().unwrap();
        let db = Arc::new(StateDb::open(dir.path(), 32).unwrap());
        let schedule = Arc::new(ScheduleManager::new());
        let rpc = Arc::new(RpcEngine::new(
            Arc::clone(&db),
            Arc::clone(&jito),
            Arc::clone(&schedule),
            "http://127.0.0.1:1".to_string(),
            send_key.to_string(),
        ));
        let state = Arc::new(AppState {
            db,
            hub: Arc::new(SubscriptionHub::new()),
            zk: Arc::new(ZkWatcher::new()),
            jito,
            schedule,
            rpc,
            send_key: send_key.to_string(),
            snapshot_progress: Arc::new(RwLock::new(SnapshotProgress::default())),
            snapshot_active: Arc::new(AtomicBool::new(false)),
            snapshot_config: SnapshotConfig::default(),
            trace: Arc::new(TracePhysicsRuntime::from_env()),
        });
        let router = build_router(Arc::clone(&state));
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            let _ = axum::serve(listener, router).await;
        });
        (format!("http://{addr}"), state, dir)
    }

    async fn spawn_test_server(
        send_key: &str,
    ) -> (String, Arc<AppState>, tempfile::TempDir) {
        let jito = Arc::new(JitoRelay::new(JitoConfig::default()).unwrap());
        spawn_test_server_with_jito(send_key, jito).await
    }

    fn encode_web_seed_batch(
        slot: u64,
        records: &[([u8; 32], Option<([u8; 32], u64, bool, &[u8])>)],
    ) -> Vec<u8> {
        let mut out = Vec::new();
        out.extend_from_slice(&slot.to_le_bytes());
        out.extend_from_slice(&(records.len() as u16).to_le_bytes());
        for (key, maybe_acc) in records {
            out.extend_from_slice(key);
            match maybe_acc {
                None => out.push(0),
                Some((owner, lamports, exec, data)) => {
                    out.push(1);
                    out.extend_from_slice(owner);
                    out.extend_from_slice(&lamports.to_le_bytes());
                    out.push(u8::from(*exec));
                    out.extend_from_slice(&(data.len() as u32).to_le_bytes());
                    out.extend_from_slice(data);
                }
            }
        }
        out
    }

    #[tokio::test]
    async fn health_accounts_tokens_sigs_tx_block_endpoints_work_end_to_end() {
        let (base, state, _dir) = spawn_test_server("super-secret-key").await;
        let client = reqwest::Client::new();

        let owner = [0x11u8; 32];
        let mint_a = [0x22u8; 32];
        let mint_b = [0x23u8; 32];
        let tok_a = [0x31u8; 32];
        let tok_b = [0x32u8; 32];
        let closed_acct = [0x33u8; 32];
        let absent_acct = [0x34u8; 32];

        // Mint A (SPL, decimals=6) and Mint B (Token-2022, decimals=9)
        let mut mint_a_data = vec![0u8; 82];
        mint_a_data[44] = 6;
        mint_a_data[45] = 1;
        let mut mint_b_data = vec![0u8; 82];
        mint_b_data[44] = 9;
        mint_b_data[45] = 1;

        let mut tok_a_data = vec![0u8; 165];
        tok_a_data[0..32].copy_from_slice(&mint_a);
        tok_a_data[32..64].copy_from_slice(&owner);
        tok_a_data[64..72].copy_from_slice(&500_000_000u64.to_le_bytes());
        tok_a_data[108] = 1;

        let mut tok_b_data = vec![0u8; 170];
        tok_b_data[0..32].copy_from_slice(&mint_b);
        tok_b_data[32..64].copy_from_slice(&owner);
        tok_b_data[64..72].copy_from_slice(&9_000_000_000u64.to_le_bytes());
        tok_b_data[108] = 1;
        tok_b_data[165] = 2;

        state
            .db
            .put_accounts_batch(&[
                (
                    mint_a,
                    StoredAccount {
                        slot: 1_000,
                        lamports: 1_461_600,
                        owner: SPL_TOKEN_PROGRAM_ID,
                        executable: false,
                        rent_epoch: 0,
                        sure: true,
                        stale: false,
                        data: mint_a_data,
                    },
                ),
                (
                    mint_b,
                    StoredAccount {
                        slot: 1_000,
                        lamports: 1_461_600,
                        owner: TOKEN_2022_PROGRAM_ID,
                        executable: false,
                        rent_epoch: 0,
                        sure: true,
                        stale: false,
                        data: mint_b_data,
                    },
                ),
                (
                    tok_a,
                    StoredAccount {
                        slot: 1_000,
                        lamports: 2_039_280,
                        owner: SPL_TOKEN_PROGRAM_ID,
                        executable: false,
                        rent_epoch: 0,
                        sure: true,
                        stale: false,
                        data: tok_a_data.clone(),
                    },
                ),
                (
                    tok_b,
                    StoredAccount {
                        slot: 1_001,
                        lamports: 2_157_600,
                        owner: TOKEN_2022_PROGRAM_ID,
                        executable: false,
                        rent_epoch: 0,
                        sure: true,
                        stale: false,
                        data: tok_b_data.clone(),
                    },
                ),
                (
                    closed_acct,
                    StoredAccount {
                        slot: 1_002,
                        lamports: 0,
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

        let mut sig1 = [0u8; 64];
        sig1[0] = 7;
        let mut sig2 = [0u8; 64];
        sig2[0] = 8;
        let sig1_b58 = encode_signature(&sig1);
        let sig2_b58 = encode_signature(&sig2);

        state
            .db
            .put_block_and_txs(
                &StoredBlock {
                    slot: 1_005,
                    blockhash: encode_pubkey(&[0xAA; 32]),
                    parent_slot: 1_004,
                    block_time: 1_750_000_005,
                    tx_count: 2,
                    signatures: vec![sig1_b58.clone(), sig2_b58.clone()],
                },
                &[
                    StoredTx {
                        signature: sig1,
                        slot: 1_005,
                        tx_index: 0,
                        block_time: 1_750_000_005,
                        fee: 5_000,
                        err: None,
                        exec_verified: true,
                        signers: vec![owner],
                        writable: vec![owner, tok_a],
                        programs: vec![SPL_TOKEN_PROGRAM_ID],
                        raw: vec![1, 2, 3],
                    },
                    StoredTx {
                        signature: sig2,
                        slot: 1_005,
                        tx_index: 1,
                        block_time: 1_750_000_005,
                        fee: 10_000,
                        err: Some("{\"Custom\":9}".to_string()),
                        exec_verified: true,
                        signers: vec![owner],
                        writable: vec![owner],
                        programs: vec![SYSTEM_PROGRAM_ID],
                        raw: vec![4, 5, 6],
                    },
                ],
            )
            .unwrap();

        // 1. Health endpoint emits camelCase keys
        let health: Value = client
            .get(format!("{base}/state/health"))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(health["ready"], true);
        assert_eq!(health["snapshotReady"], false);
        assert_eq!(health["indexedSlot"], 1_005);
        assert_eq!(health["blocksCount"], 1);
        assert_eq!(health["txsCount"], 2);
        assert!(health["snapshot"]["snapshotSlot"].is_u64());
        assert_eq!(health["ws"]["clients"], 0);
        assert_eq!(health["ws"]["subscriptions"], 0);
        assert_eq!(health["ws"]["notificationsSent"], 0);

        // Verify both /state/ws and /ws routes are mounted (plain GET returns non-404 upgrade error).
        let ws_plain = client.get(format!("{base}/ws")).send().await.unwrap();
        assert_ne!(ws_plain.status(), StatusCode::NOT_FOUND);
        let state_ws_plain = client.get(format!("{base}/state/ws")).send().await.unwrap();
        assert_ne!(state_ws_plain.status(), StatusCode::NOT_FOUND);

        // 2. Absent account before snapshot ready -> known: false
        let absent_before: Value = client
            .get(format!("{base}/state/account/{}", encode_pubkey(&absent_acct)))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(absent_before["known"], false);
        assert_eq!(absent_before["sure"], false);

        // Mark snapshot ready and re-check absent + closed + present accounts!
        state.db.set_snapshot_ready(1_005).unwrap();
        let absent_after: Value = client
            .get(format!("{base}/state/account/{}", encode_pubkey(&absent_acct)))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(absent_after["known"], true);
        assert_eq!(absent_after["sure"], true);
        assert!(absent_after["account"].is_null());

        let closed_res: Value = client
            .get(format!("{base}/state/account/{}", encode_pubkey(&closed_acct)))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(closed_res["known"], true);
        assert_eq!(closed_res["sure"], true);
        assert_eq!(closed_res["changedSlot"], 1_002);
        assert!(closed_res["account"].is_null());

        // 3. Batch POST /state/accounts
        let batch_res: Value = client
            .post(format!("{base}/state/accounts"))
            .body(format!("{}\n{}", encode_pubkey(&tok_a), encode_pubkey(&closed_acct)))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(batch_res["accounts"].as_array().unwrap().len(), 2);
        assert_eq!(batch_res["accounts"][0]["account"]["lamports"], 2_039_280);
        assert_eq!(batch_res["accounts"][0]["account"]["space"], 165);
        assert!(batch_res["accounts"][1]["account"].is_null());

        // 4. GET /state/tokens/:owner (all, program=token2022, mint filter)
        let toks_all: Value = client
            .get(format!("{base}/state/tokens/{}", encode_pubkey(&owner)))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(toks_all["complete"], true);
        assert_eq!(toks_all["tokens"].as_array().unwrap().len(), 2);

        let toks_t22: Value = client
            .get(format!(
                "{base}/state/tokens/{}?program=token2022",
                encode_pubkey(&owner)
            ))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(toks_t22["tokens"].as_array().unwrap().len(), 1);
        assert_eq!(toks_t22["tokens"][0]["amount"], "9000000000");
        assert_eq!(toks_t22["tokens"][0]["decimals"], 9);
        assert_eq!(
            toks_t22["tokens"][0]["dataBase64"],
            base64::engine::general_purpose::STANDARD.encode(&tok_b_data)
        );

        // 5. GET /state/signatures/:address
        let sigs: Value = client
            .get(format!(
                "{base}/state/signatures/{}?limit=10",
                encode_pubkey(&owner)
            ))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(sigs["complete"], false);
        assert_eq!(sigs["signatures"].as_array().unwrap().len(), 2);
        assert_eq!(sigs["signatures"][0]["signature"], sig2_b58);
        assert_eq!(sigs["signatures"][0]["err"]["Custom"], 9);
        assert_eq!(sigs["signatures"][1]["signature"], sig1_b58);
        assert!(sigs["signatures"][1]["err"].is_null());

        // 6. POST /state/statuses
        let unknown_sig = encode_signature(&[0x55u8; 64]);
        let statuses: Value = client
            .post(format!("{base}/state/statuses"))
            .body(format!("{sig1_b58},{sig2_b58},{unknown_sig}"))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(statuses["statuses"][0]["found"], true);
        assert_eq!(statuses["statuses"][0]["slot"], 1_005);
        assert_eq!(statuses["statuses"][1]["found"], true);
        assert_eq!(statuses["statuses"][1]["err"]["Custom"], 9);
        assert_eq!(statuses["statuses"][2]["found"], false);

        // 7. GET /state/tx/:sig (200 & 404)
        let tx_ok: Value = client
            .get(format!("{base}/state/tx/{sig1_b58}"))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(tx_ok["found"], true);
        assert_eq!(tx_ok["fee"], 5_000);
        assert_eq!(
            tx_ok["rawBase64"],
            base64::engine::general_purpose::STANDARD.encode([1u8, 2, 3])
        );
        let tx_404 = client
            .get(format!("{base}/state/tx/{unknown_sig}"))
            .send()
            .await
            .unwrap();
        assert_eq!(tx_404.status(), StatusCode::NOT_FOUND);

        // 8. GET /state/block/:slot (200 & 404)
        let blk_ok: Value = client
            .get(format!("{base}/state/block/1005"))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(blk_ok["found"], true);
        assert_eq!(blk_ok["txCount"], 2);
        let blk_404 = client
            .get(format!("{base}/state/block/999999"))
            .send()
            .await
            .unwrap();
        assert_eq!(blk_404.status(), StatusCode::NOT_FOUND);
    }

    #[tokio::test]
    async fn seed_and_snapshot_start_enforce_auth_and_decode_json_and_binary_formats() {
        let (base, state, _dir) = spawn_test_server("top-secret-42").await;
        let client = reqwest::Client::new();

        let key_a = [0x41u8; 32];
        let key_b = [0x42u8; 32];
        let key_c = [0x43u8; 32];
        let bin_payload = encode_web_seed_batch(
            5_000,
            &[
                (key_a, Some((SPL_TOKEN_PROGRAM_ID, 9_999, true, &[0xDE, 0xAD, 0xBE, 0xEF]))),
                (key_b, None),
            ],
        );

        // Missing key -> 403
        let r_missing = client
            .post(format!("{base}/state/seed"))
            .body(bin_payload.clone())
            .send()
            .await
            .unwrap();
        assert_eq!(r_missing.status(), StatusCode::FORBIDDEN);

        // Wrong key -> 403
        let r_wrong = client
            .post(format!("{base}/state/seed"))
            .header("X-Send-Key", "wrong-key")
            .body(bin_payload.clone())
            .send()
            .await
            .unwrap();
        assert_eq!(r_wrong.status(), StatusCode::FORBIDDEN);

        // Correct key + exact binary encodeSeedBatch payload -> 200
        let r_bin = client
            .post(format!("{base}/state/seed"))
            .header("X-Send-Key", "top-secret-42")
            .body(bin_payload)
            .send()
            .await
            .unwrap();
        assert_eq!(r_bin.status(), StatusCode::OK);
        let j_bin: Value = r_bin.json().await.unwrap();
        assert_eq!(j_bin["ok"], true);
        assert_eq!(j_bin["seeded"], 2);
        assert_eq!(j_bin["slot"], 5_000);

        let stored_a = state.db.get_account(&key_a).unwrap().unwrap();
        assert_eq!(stored_a.slot, 5_000);
        assert_eq!(stored_a.lamports, 9_999);
        assert!(stored_a.executable);
        assert_eq!(stored_a.data, vec![0xDE, 0xAD, 0xBE, 0xEF]);

        let stored_b = state.db.get_account(&key_b).unwrap().unwrap();
        assert_eq!(stored_b.lamports, 0);

        // Stale binary seed (slot 4999 < 5000) must NOT overwrite key_a!
        let mut bs01_prefixed = BS01_MAGIC.to_vec();
        bs01_prefixed.extend_from_slice(&encode_web_seed_batch(
            4_999,
            &[(key_a, Some((SYSTEM_PROGRAM_ID, 1, false, &[])))],
        ));
        let r_stale: Value = client
            .post(format!("{base}/state/seed"))
            .header("X-Send-Key", "top-secret-42")
            .body(bs01_prefixed)
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(r_stale["seeded"], 0);
        assert_eq!(state.db.get_account(&key_a).unwrap().unwrap().lamports, 9_999);

        // JSON seed payload -> 200
        let json_body = serde_json::json!({
            "slot": 5_010,
            "accounts": [{
                "pubkey": encode_pubkey(&key_c),
                "lamports": 123_456,
                "owner": encode_pubkey(&SYSTEM_PROGRAM_ID),
                "executable": false,
                "dataBase64": base64::engine::general_purpose::STANDARD.encode([1u8, 2, 3, 4])
            }]
        });
        let r_json: Value = client
            .post(format!("{base}/state/seed"))
            .header("X-Send-Key", "top-secret-42")
            .json(&json_body)
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(r_json["ok"], true);
        assert_eq!(r_json["seeded"], 1);
        assert_eq!(state.db.get_account(&key_c).unwrap().unwrap().lamports, 123_456);

        // POST /state/snapshot/start auth + idempotency when already active
        let snap_unauth = client
            .post(format!("{base}/state/snapshot/start"))
            .send()
            .await
            .unwrap();
        assert_eq!(snap_unauth.status(), StatusCode::FORBIDDEN);

        state.snapshot_active.store(true, Ordering::Release);
        let snap_busy = client
            .post(format!("{base}/state/snapshot/start"))
            .header("X-Send-Key", "top-secret-42")
            .send()
            .await
            .unwrap();
        assert_eq!(snap_busy.status(), StatusCode::ACCEPTED);
        let snap_body: Value = snap_busy.json().await.unwrap();
        assert_eq!(snap_body["started"], false);
        assert_eq!(snap_body["status"], "already_running");
    }

    #[tokio::test]
    async fn jito_tips_and_send_key_auth_enforcement() {
        let (base, _state, _dir) = spawn_test_server("jito-secret-key").await;
        let client = reqwest::Client::new();

        // Read-only GET /state/jito/tips requires no X-Send-Key and returns all 8 tip accounts.
        let tips_resp = client
            .get(format!("{base}/state/jito/tips"))
            .send()
            .await
            .unwrap();
        assert_eq!(tips_resp.status(), StatusCode::OK);
        let tips_json: Value = tips_resp.json().await.unwrap();
        let tips = tips_json["tipAccounts"].as_array().unwrap();
        assert_eq!(tips.len(), 8);
        for (idx, expected) in JITO_TIP_ACCOUNTS.iter().enumerate() {
            assert_eq!(tips[idx].as_str(), Some(*expected));
        }

        // Missing or wrong X-Send-Key on POST /state/jito/bundles -> 403 Forbidden.
        let bundle_body = serde_json::json!({
            "transactions": ["AQIDBA=="],
            "encoding": "base64"
        });
        let r_missing = client
            .post(format!("{base}/state/jito/bundles"))
            .json(&bundle_body)
            .send()
            .await
            .unwrap();
        assert_eq!(r_missing.status(), StatusCode::FORBIDDEN);

        let r_empty_unauth = client
            .post(format!("{base}/state/jito/bundles"))
            .send()
            .await
            .unwrap();
        assert_eq!(r_empty_unauth.status(), StatusCode::FORBIDDEN);

        let r_wrong = client
            .post(format!("{base}/state/jito/bundles"))
            .header("X-Send-Key", "wrong-key")
            .json(&bundle_body)
            .send()
            .await
            .unwrap();
        assert_eq!(r_wrong.status(), StatusCode::FORBIDDEN);

        // Other authenticated Jito POST routes also enforce X-Send-Key -> 403 Forbidden.
        for path in [
            "/state/jito/transactions",
            "/state/jito/statuses",
            "/state/jito/inflight",
        ] {
            let r = client
                .post(format!("{base}{path}"))
                .json(&serde_json::json!({}))
                .send()
                .await
                .unwrap();
            assert_eq!(r.status(), StatusCode::FORBIDDEN, "expected 403 on {path}");
        }
    }

    #[tokio::test]
    async fn jito_endpoints_round_trip_with_mock_block_engine() {
        async fn mock_bundles(Json(body): Json<Value>) -> Json<Value> {
            let method = body.get("method").and_then(Value::as_str).unwrap_or("");
            match method {
                "sendBundle" => {
                    let first_tx = body["params"][0][0].as_str().unwrap_or("");
                    if first_tx == "trigger-rpc-error" {
                        Json(serde_json::json!({
                            "jsonrpc": "2.0",
                            "error": {
                                "code": -32602,
                                "message": "Invalid bundle tx"
                            },
                            "id": 1
                        }))
                    } else {
                        assert_eq!(body["params"][1]["encoding"], "base64");
                        Json(serde_json::json!({
                            "jsonrpc": "2.0",
                            "result": "bundle-id-999",
                            "id": 1
                        }))
                    }
                }
                "getBundleStatuses" => Json(serde_json::json!({
                    "jsonrpc": "2.0",
                    "result": {
                        "context": { "slot": 487411788 },
                        "value": [{
                            "bundle_id": "bundle-id-999",
                            "transactions": ["sig1"],
                            "slot": 487411780,
                            "confirmation_status": "confirmed",
                            "err": { "Ok": null }
                        }]
                    },
                    "id": 1
                })),
                "getInflightBundleStatuses" => Json(serde_json::json!({
                    "jsonrpc": "2.0",
                    "result": {
                        "context": { "slot": 487411783 },
                        "value": [{
                            "bundle_id": "bundle-id-999",
                            "status": "Landed",
                            "landed_slot": 487411780
                        }]
                    },
                    "id": 1
                })),
                other => panic!("unexpected mock Jito bundles method: {other}"),
            }
        }

        async fn mock_transactions(
            Query(query): Query<HashMap<String, String>>,
            Json(body): Json<Value>,
        ) -> (StatusCode, HeaderMap, Json<Value>) {
            assert_eq!(body["method"], "sendTransaction");
            let mut resp_headers = HeaderMap::new();
            if query.get("bundleOnly").map(String::as_str) == Some("true") {
                resp_headers.insert(
                    HeaderName::from_static(JITO_BUNDLE_ID_HEADER),
                    HeaderValue::from_static("hdr-bundle-42"),
                );
            }
            (
                StatusCode::OK,
                resp_headers,
                Json(serde_json::json!({
                    "jsonrpc": "2.0",
                    "result": "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp",
                    "id": 1
                })),
            )
        }

        let mock_router = Router::new()
            .route("/api/v1/bundles", post(mock_bundles))
            .route("/api/v1/transactions", post(mock_transactions));
        let mock_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let mock_addr = mock_listener.local_addr().unwrap();
        tokio::spawn(async move {
            let _ = axum::serve(mock_listener, mock_router).await;
        });
        let mock_url = format!("http://{mock_addr}");

        let relay = Arc::new(
            JitoRelay::new(JitoConfig {
                regions: vec![mock_url.clone()],
                ..JitoConfig::default()
            })
            .unwrap(),
        );
        let (base, _state, _dir) = spawn_test_server_with_jito("jito-secret-key", relay).await;
        let client = reqwest::Client::new();

        // 1. POST /state/jito/bundles -> 200 ok: true
        let r_bundle = client
            .post(format!("{base}/state/jito/bundles"))
            .header("X-Send-Key", "jito-secret-key")
            .json(&serde_json::json!({
                "transactions": ["AQIDBA=="],
                "encoding": "base64"
            }))
            .send()
            .await
            .unwrap();
        assert_eq!(r_bundle.status(), StatusCode::OK);
        let j_bundle: Value = r_bundle.json().await.unwrap();
        assert_eq!(j_bundle["ok"], true);
        assert_eq!(j_bundle["bundleId"], "bundle-id-999");
        assert_eq!(j_bundle["region"], mock_url);

        // 2. POST /state/jito/bundles RPC error -> 200 structured { ok: false, code, message }
        let r_bundle_err = client
            .post(format!("{base}/state/jito/bundles"))
            .header("X-Send-Key", "jito-secret-key")
            .json(&serde_json::json!({
                "transactions": ["trigger-rpc-error"],
                "encoding": "base58"
            }))
            .send()
            .await
            .unwrap();
        assert_eq!(r_bundle_err.status(), StatusCode::OK);
        let j_bundle_err: Value = r_bundle_err.json().await.unwrap();
        assert_eq!(j_bundle_err["ok"], false);
        assert_eq!(j_bundle_err["code"], -32602);
        assert_eq!(j_bundle_err["message"], "Invalid bundle tx");

        // 3. POST /state/jito/bundles invalid empty params -> 200 structured { ok: false, code: -32602 }
        let r_bundle_empty = client
            .post(format!("{base}/state/jito/bundles"))
            .header("X-Send-Key", "jito-secret-key")
            .json(&serde_json::json!({
                "transactions": [],
                "encoding": "base64"
            }))
            .send()
            .await
            .unwrap();
        assert_eq!(r_bundle_empty.status(), StatusCode::OK);
        let j_bundle_empty: Value = r_bundle_empty.json().await.unwrap();
        assert_eq!(j_bundle_empty["ok"], false);
        assert_eq!(j_bundle_empty["code"], -32602);

        // 4. POST /state/jito/transactions (bundleOnly: true -> returns bundleId from x-bundle-id)
        let r_tx_bo = client
            .post(format!("{base}/state/jito/transactions"))
            .header("X-Send-Key", "jito-secret-key")
            .json(&serde_json::json!({
                "transaction": "AQID",
                "encoding": "base64",
                "bundleOnly": true
            }))
            .send()
            .await
            .unwrap();
        assert_eq!(r_tx_bo.status(), StatusCode::OK);
        let j_tx_bo: Value = r_tx_bo.json().await.unwrap();
        assert_eq!(j_tx_bo["ok"], true);
        assert_eq!(j_tx_bo["signature"], "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp");
        assert_eq!(j_tx_bo["bundleId"], "hdr-bundle-42");
        assert_eq!(j_tx_bo["region"], mock_url);

        // 5. POST /state/jito/transactions (bundleOnly: false -> bundleId is null)
        let r_tx_plain = client
            .post(format!("{base}/state/jito/transactions"))
            .header("X-Send-Key", "jito-secret-key")
            .json(&serde_json::json!({
                "transaction": "AQID",
                "encoding": "base58",
                "bundleOnly": false
            }))
            .send()
            .await
            .unwrap();
        assert_eq!(r_tx_plain.status(), StatusCode::OK);
        let j_tx_plain: Value = r_tx_plain.json().await.unwrap();
        assert_eq!(j_tx_plain["ok"], true);
        assert_eq!(j_tx_plain["signature"], "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp");
        assert!(j_tx_plain["bundleId"].is_null());
        assert_eq!(j_tx_plain["region"], mock_url);

        // 6. POST /state/jito/statuses -> 200 ok: true with Jito result object
        let r_statuses = client
            .post(format!("{base}/state/jito/statuses"))
            .header("X-Send-Key", "jito-secret-key")
            .json(&serde_json::json!({
                "bundleIds": ["bundle-id-999"]
            }))
            .send()
            .await
            .unwrap();
        assert_eq!(r_statuses.status(), StatusCode::OK);
        let j_statuses: Value = r_statuses.json().await.unwrap();
        assert_eq!(j_statuses["ok"], true);
        assert_eq!(j_statuses["region"], mock_url);
        assert_eq!(j_statuses["result"]["context"]["slot"], 487411788);
        assert_eq!(j_statuses["result"]["value"][0]["bundle_id"], "bundle-id-999");
        assert_eq!(
            j_statuses["result"]["value"][0]["confirmation_status"],
            "confirmed"
        );

        // 7. POST /state/jito/inflight -> 200 ok: true with Jito inflight result object
        let r_inflight = client
            .post(format!("{base}/state/jito/inflight"))
            .header("X-Send-Key", "jito-secret-key")
            .json(&serde_json::json!({
                "bundleIds": ["bundle-id-999"]
            }))
            .send()
            .await
            .unwrap();
        assert_eq!(r_inflight.status(), StatusCode::OK);
        let j_inflight: Value = r_inflight.json().await.unwrap();
        assert_eq!(j_inflight["ok"], true);
        assert_eq!(j_inflight["region"], mock_url);
        assert_eq!(j_inflight["result"]["context"]["slot"], 487411783);
        assert_eq!(j_inflight["result"]["value"][0]["bundle_id"], "bundle-id-999");
        assert_eq!(j_inflight["result"]["value"][0]["status"], "Landed");
        assert_eq!(j_inflight["result"]["value"][0]["landed_slot"], 487411780);
    }

    #[tokio::test]
    async fn schedule_endpoint_serves_camel_case_prophet_status() {
        let (base, state, _dir) = spawn_test_server("sched-key").await;
        let client = reqwest::Client::new();

        // Warmup state before any schedule is loaded
        let initial: Value = client
            .get(format!("{base}/state/schedule"))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(initial["ready"], false);
        assert_eq!(initial["strict"], false);
        assert_eq!(initial["source"], "warming");
        assert!(initial["accuracyBps"].is_null());
        assert_eq!(initial["verifiedTurns"], 0);
        assert_eq!(initial["upcoming"].as_array().unwrap().len(), 0);

        // Install a computed ChaCha20 schedule and audit 4 matching turns
        let leader = [0x99u8; 32];
        let epoch = 900u64;
        let sched = crate::schedule::compute_epoch_leader_schedule(
            epoch,
            vec![(leader, 25_000_000_000)],
            4_000,
        )
        .unwrap();
        let first_slot = sched.first_slot;
        state
            .schedule
            .set_active_schedule(sched, "chacha20-nvme", false);
        state.schedule.audit_observed_blocks(&[
            (first_slot, leader),
            (first_slot + 4, leader),
            (first_slot + 8, leader),
            (first_slot + 12, leader),
        ]);

        let active: Value = client
            .get(format!("{base}/state/schedule"))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(active["ready"], true);
        assert_eq!(active["epoch"], epoch);
        assert_eq!(active["strict"], true);
        assert_eq!(active["source"], "chacha20-nvme");
        assert_eq!(active["accuracyBps"], 10_000);
        assert_eq!(active["verifiedTurns"], 4);
        assert_eq!(active["matchedTurns"], 4);
        assert_eq!(active["mismatchedTurns"], 0);
        assert_eq!(active["activeValidators"], 1);
        assert_eq!(active["totalStakeSol"], 25.0);
        assert!(!active["upcoming"].as_array().unwrap().is_empty());
        assert_eq!(
            active["upcoming"][0]["leader"].as_str(),
            Some(encode_pubkey(&leader).as_str())
        );
    }

    #[tokio::test]
    async fn schedule_refresh_endpoint_enforces_send_key_and_returns_502_on_fetch_error() {
        // Bind a local mock server returning 404 so the P2P fetch fails deterministically without
        // touching any external network host.
        async fn not_found() -> StatusCode {
            StatusCode::NOT_FOUND
        }
        let mock_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let mock_addr = mock_listener.local_addr().unwrap();
        let mock_srv = tokio::spawn(async move {
            let _ = axum::serve(
                mock_listener,
                Router::new().route("/full-snapshot-100-Hash.tar.zst", get(not_found)),
            )
            .await;
        });

        let dir = tempdir().unwrap();
        let db = Arc::new(StateDb::open(dir.path(), 32).unwrap());
        let jito = Arc::new(JitoRelay::new(JitoConfig::default()).unwrap());
        let schedule = Arc::new(ScheduleManager::new());
        let rpc = Arc::new(RpcEngine::new(
            Arc::clone(&db),
            Arc::clone(&jito),
            Arc::clone(&schedule),
            "http://127.0.0.1:1".to_string(),
            "refresh-secret".to_string(),
        ));
        let state = Arc::new(AppState {
            db,
            hub: Arc::new(SubscriptionHub::new()),
            zk: Arc::new(ZkWatcher::new()),
            jito,
            schedule,
            rpc,
            send_key: "refresh-secret".to_string(),
            snapshot_progress: Arc::new(RwLock::new(SnapshotProgress::default())),
            snapshot_active: Arc::new(AtomicBool::new(false)),
            snapshot_config: SnapshotConfig {
                node_url: String::new(),
                explicit_url: Some(format!(
                    "http://{mock_addr}/full-snapshot-100-Hash.tar.zst"
                )),
                extra_peers: Vec::new(),
                min_speed_mbps: 1.0,
            },
            trace: Arc::new(TracePhysicsRuntime::from_env()),
        });
        let router = build_router(Arc::clone(&state));
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let srv = tokio::spawn(async move {
            let _ = axum::serve(listener, router).await;
        });

        let client = reqwest::Client::new();
        let url = format!("http://{addr}/state/schedule/refresh");

        // Missing key -> 403 Forbidden
        let r_unauth = client.post(&url).send().await.unwrap();
        assert_eq!(r_unauth.status(), StatusCode::FORBIDDEN);

        // Wrong key -> 403 Forbidden
        let r_wrong = client
            .post(&url)
            .header("X-Send-Key", "wrong-key")
            .send()
            .await
            .unwrap();
        assert_eq!(r_wrong.status(), StatusCode::FORBIDDEN);

        // Valid key + failing P2P peer -> 502 Bad Gateway with structured error body
        let r_err = client
            .post(&url)
            .header("X-Send-Key", "refresh-secret")
            .send()
            .await
            .unwrap();
        assert_eq!(r_err.status(), StatusCode::BAD_GATEWAY);
        let body: Value = r_err.json().await.unwrap();
        assert_eq!(body["ok"], false);
        assert!(body["error"].as_str().map(|s| !s.is_empty()).unwrap_or(false));

        srv.abort();
        mock_srv.abort();
    }

    #[tokio::test]
    async fn direct_rpc_routes_serve_get_options_and_jsonrpc_post_with_cors() {
        let (base, state, _dir) = spawn_test_server("rpc-test-key").await;
        let client = reqwest::Client::new();

        // 1. OPTIONS / -> 204 No Content with wildcard CORS header
        let opt_resp = client
            .request(reqwest::Method::OPTIONS, format!("{base}/"))
            .send()
            .await
            .unwrap();
        assert_eq!(opt_resp.status(), StatusCode::NO_CONTENT);
        assert_eq!(
            opt_resp
                .headers()
                .get("access-control-allow-origin")
                .and_then(|v| v.to_str().ok()),
            Some("*")
        );

        // 2. GET /, GET /rpc, and GET /state/rpc -> 200 JSON with ok: true, zeroRpc: true, x-blood-rpc-calls: 0
        for path in ["/", "/rpc", "/state/rpc"] {
            let get_resp = client.get(format!("{base}{path}")).send().await.unwrap();
            assert_eq!(get_resp.status(), StatusCode::OK, "GET {path} failed");
            assert_eq!(
                get_resp
                    .headers()
                    .get("x-blood-rpc-calls")
                    .and_then(|v| v.to_str().ok()),
                Some("0"),
                "GET {path} expected x-blood-rpc-calls: 0"
            );
            assert_eq!(
                get_resp
                    .headers()
                    .get("access-control-allow-origin")
                    .and_then(|v| v.to_str().ok()),
                Some("*"),
                "GET {path} expected wildcard CORS"
            );
            let body: Value = get_resp.json().await.unwrap();
            assert_eq!(body["ok"], true, "GET {path} expected ok: true");
            assert_eq!(body["zeroRpc"], true, "GET {path} expected zeroRpc: true");
        }

        // 3. POST / with getHealth + getTipAccounts batch -> 200 JSON-RPC 2.0 array at 0 RPC
        let batch_resp = client
            .post(format!("{base}/"))
            .json(&serde_json::json!([
                { "jsonrpc": "2.0", "id": 1, "method": "getHealth" },
                { "jsonrpc": "2.0", "id": 2, "method": "getTipAccounts" }
            ]))
            .send()
            .await
            .unwrap();
        assert_eq!(batch_resp.status(), StatusCode::OK);
        assert_eq!(
            batch_resp
                .headers()
                .get("x-blood-rpc-calls")
                .and_then(|v| v.to_str().ok()),
            Some("0")
        );
        assert_eq!(
            batch_resp
                .headers()
                .get("access-control-allow-origin")
                .and_then(|v| v.to_str().ok()),
            Some("*")
        );
        let batch_json: Value = batch_resp.json().await.unwrap();
        let items = batch_json
            .as_array()
            .expect("batch response must be a JSON array");
        assert_eq!(items.len(), 2);
        assert_eq!(items[0]["jsonrpc"], "2.0");
        assert_eq!(items[0]["id"], 1);
        assert_eq!(items[0]["result"], "ok");
        assert_eq!(items[1]["jsonrpc"], "2.0");
        assert_eq!(items[1]["id"], 2);
        let tips = items[1]["result"]
            .as_array()
            .expect("getTipAccounts result must be a JSON array");
        assert_eq!(tips.len(), JITO_TIP_ACCOUNTS.len());
        assert_eq!(tips[0].as_str(), Some(JITO_TIP_ACCOUNTS[0]));

        // 4. POST /rpc with getBalance on a seeded RocksDB account -> exact lamports at 0 RPC
        let funded_key = [0x77u8; 32];
        let expected_lamports = 42_123_456_789u64;
        state
            .db
            .put_accounts_batch(&[(
                funded_key,
                StoredAccount {
                    slot: 9_876,
                    lamports: expected_lamports,
                    owner: SYSTEM_PROGRAM_ID,
                    executable: false,
                    rent_epoch: 0,
                    sure: true,
                    stale: false,
                    data: Vec::new(),
                },
            )])
            .unwrap();
        state.db.set_snapshot_ready(9_876).unwrap();

        let bal_resp = client
            .post(format!("{base}/rpc"))
            .json(&serde_json::json!({
                "jsonrpc": "2.0",
                "id": "bal-1",
                "method": "getBalance",
                "params": [encode_pubkey(&funded_key)]
            }))
            .send()
            .await
            .unwrap();
        assert_eq!(bal_resp.status(), StatusCode::OK);
        assert_eq!(
            bal_resp
                .headers()
                .get("x-blood-rpc-calls")
                .and_then(|v| v.to_str().ok()),
            Some("0")
        );
        assert_eq!(
            bal_resp
                .headers()
                .get("access-control-allow-origin")
                .and_then(|v| v.to_str().ok()),
            Some("*")
        );
        let bal_json: Value = bal_resp.json().await.unwrap();
        assert_eq!(bal_json["jsonrpc"], "2.0");
        assert_eq!(bal_json["id"], "bal-1");
        assert_eq!(bal_json["result"]["value"], expected_lamports);
        assert_eq!(bal_json["result"]["context"]["slot"], 9_876);
    }

    #[tokio::test]
    async fn root_get_upgrades_websocket_and_preserves_http_and_ws_routes() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        use tokio::net::TcpStream;

        let (base, state, _dir) = spawn_test_server("ws-root-key").await;
        let host_port = base.trim_start_matches("http://");

        // 1. Standard HTTP GET / still serves JSON-RPC capability summary (200 OK).
        let client = reqwest::Client::new();
        let http_resp = client.get(format!("{base}/")).send().await.unwrap();
        assert_eq!(http_resp.status(), StatusCode::OK);
        let http_json: Value = http_resp.json().await.unwrap();
        assert_eq!(http_json["ok"], true);
        assert_eq!(http_json["service"], "blood-rpc");

        // 2. WebSocket upgrade on GET /, GET /ws, and GET /state/ws all return 101 Switching Protocols
        //    with the canonical RFC 6455 accept digest and register in SubscriptionHub.
        for path in ["/", "/ws", "/state/ws"] {
            let mut stream = TcpStream::connect(host_port).await.unwrap();
            let req = format!(
                "GET {path} HTTP/1.1\r\n\
                 Host: {host_port}\r\n\
                 Upgrade: websocket\r\n\
                 Connection: Upgrade\r\n\
                 Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\
                 Sec-WebSocket-Version: 13\r\n\r\n"
            );
            stream.write_all(req.as_bytes()).await.unwrap();

            let mut buf = Vec::with_capacity(512);
            let mut tmp = [0u8; 256];
            loop {
                let n = tokio::time::timeout(
                    std::time::Duration::from_secs(2),
                    stream.read(&mut tmp),
                )
                .await
                .expect("WS upgrade handshake timed out")
                .unwrap();
                assert!(n > 0, "unexpected EOF waiting for 101 response on {path}");
                buf.extend_from_slice(&tmp[..n]);
                if buf.windows(4).any(|w| w == b"\r\n\r\n") {
                    break;
                }
            }
            let head = String::from_utf8_lossy(&buf);
            assert!(
                head.starts_with("HTTP/1.1 101"),
                "expected HTTP 101 upgrade on {path}, got: {head}"
            );
            let lower = head.to_ascii_lowercase();
            assert!(
                lower.contains("sec-websocket-accept: s3pplmbitaq9kygzzhzrbk+xoo=")
                    || head.contains("s3pPLMBiTxaQ9kYGzzhZRbK+xOo="),
                "expected RFC 6455 Sec-WebSocket-Accept header on {path}, got: {head}"
            );

            // Drop the socket and confirm hub unregisters cleanly.
            drop(stream);
            tokio::time::timeout(std::time::Duration::from_secs(2), async {
                loop {
                    if state.hub.stats().clients == 0 {
                        break;
                    }
                    tokio::time::sleep(std::time::Duration::from_millis(10)).await;
                }
            })
            .await
            .expect("WS client must unregister cleanly after disconnect");
        }
    }

    #[tokio::test]
    async fn v1_idempotent_routes_and_read_only_get_rpc_emit_cdn_cache_and_cors_headers() {
        // Mock local Blood Node / SVM backing `/live`, `/blockhash`, `/market/explorer/overview`.
        let mock_node_router = Router::new()
            .route(
                "/live",
                get(|| async {
                    Json(serde_json::json!({
                        "slot": 700_000_123u64,
                        "blockHeight": 650_000_123u64
                    }))
                }),
            )
            .route(
                "/blockhash",
                get(|| async {
                    Json(serde_json::json!({
                        "slot": 700_000_123u64,
                        "blockhash": encode_pubkey(&[0x33u8; 32]),
                        "left": 150u64,
                        "valid_until_slot": 700_000_273u64
                    }))
                }),
            )
            .route(
                "/market/rpc/epoch",
                get(|| async {
                    Json(serde_json::json!({
                        "slot": 700_000_123u64,
                        "blockHeight": 650_000_123u64,
                        "epoch": 810u64,
                        "slotIndex": 1000u64,
                        "slotsInEpoch": 432_000u64,
                        "anchored": true
                    }))
                }),
            )
            .route(
                "/market/explorer/overview",
                get(|| async {
                    Json(serde_json::json!({
                        "slot": 700_000_123u64,
                        "svmReady": true,
                        "svmCoins": 1234
                    }))
                }),
            );
        let mock_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let mock_addr = mock_listener.local_addr().unwrap();
        let mock_srv = tokio::spawn(async move {
            let _ = axum::serve(mock_listener, mock_node_router).await;
        });

        let dir = tempdir().unwrap();
        let db = Arc::new(StateDb::open(dir.path(), 32).unwrap());
        let hub = Arc::new(SubscriptionHub::new());
        let jito = Arc::new(JitoRelay::new(JitoConfig::default()).unwrap());
        let schedule = Arc::new(ScheduleManager::new());
        let rpc = Arc::new(RpcEngine::new(
            Arc::clone(&db),
            Arc::clone(&jito),
            Arc::clone(&schedule),
            format!("http://{mock_addr}"),
            String::new(),
        ));
        let state = Arc::new(AppState {
            db: Arc::clone(&db),
            hub: Arc::clone(&hub),
            zk: Arc::new(ZkWatcher::new()),
            jito,
            schedule,
            rpc,
            send_key: String::new(),
            snapshot_progress: Arc::new(RwLock::new(SnapshotProgress::default())),
            snapshot_active: Arc::new(AtomicBool::new(false)),
            snapshot_config: SnapshotConfig::default(),
            trace: Arc::new(TracePhysicsRuntime::from_env()),
        });
        let router = build_router(Arc::clone(&state));
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let srv = tokio::spawn(async move {
            let _ = axum::serve(listener, router).await;
        });
        let base = format!("http://{addr}");
        let client = reqwest::Client::new();

        // Seed 0-hop FeeOracle + 1 block & tx in RocksDB for `/v1/fees`, `/v1/tx/:sig`, `/v1/block/:slot`.
        let signer = [0x44u8; 32];
        let sig_bytes = [0x5Au8; 64];
        let sig_b58 = encode_signature(&sig_bytes);
        hub.fee_oracle()
            .record_block(700_000_123, &[(15_000, vec![signer]), (65_000, vec![signer])]);
        db.put_block_and_txs(
            &StoredBlock {
                slot: 700_000_100,
                blockhash: encode_pubkey(&[0x9Au8; 32]),
                parent_slot: 700_000_099,
                block_time: 1_760_000_100,
                tx_count: 1,
                signatures: vec![sig_b58.clone()],
            },
            &[StoredTx {
                signature: sig_bytes,
                slot: 700_000_100,
                tx_index: 0,
                block_time: 1_760_000_100,
                fee: 5_000,
                err: None,
                exec_verified: true,
                signers: vec![signer],
                writable: vec![signer],
                programs: vec![SYSTEM_PROGRAM_ID],
                raw: vec![],
            }],
        )
        .unwrap();

        // 1. GET /v1/slot -> Cache-Control: no-store + CORS + Vary: Accept-Encoding
        let r_slot = client.get(format!("{base}/v1/slot")).send().await.unwrap();
        assert_eq!(r_slot.status(), StatusCode::OK);
        assert_eq!(r_slot.headers().get("cache-control").unwrap(), "no-store");
        assert_eq!(
            r_slot.headers().get("access-control-allow-origin").unwrap(),
            "*"
        );
        assert_eq!(r_slot.headers().get("vary").unwrap(), "Accept-Encoding");
        let j_slot: Value = r_slot.json().await.unwrap();
        assert_eq!(j_slot["slot"], 700_000_123u64);

        // 2. GET /v1/blockhash -> CDN-Cache-Control: public, max-age=1, stale-while-revalidate=2
        let r_bh = client.get(format!("{base}/v1/blockhash")).send().await.unwrap();
        assert_eq!(r_bh.status(), StatusCode::OK);
        assert_eq!(
            r_bh.headers().get("cdn-cache-control").unwrap(),
            "public, max-age=1, stale-while-revalidate=2"
        );
        assert_eq!(r_bh.headers().get("vary").unwrap(), "Accept-Encoding");
        let j_bh: Value = r_bh.json().await.unwrap();
        assert_eq!(j_bh["value"]["blockhash"], encode_pubkey(&[0x33u8; 32]));

        // 3. GET /v1/fees -> CDN-Cache-Control: public, max-age=1, stale-while-revalidate=3 (served from 0-hop FeeOracle!)
        let r_fees = client.get(format!("{base}/v1/fees")).send().await.unwrap();
        assert_eq!(r_fees.status(), StatusCode::OK);
        assert_eq!(
            r_fees.headers().get("cdn-cache-control").unwrap(),
            "public, max-age=1, stale-while-revalidate=3"
        );
        assert_eq!(r_fees.headers().get("x-blood-source").unwrap(), "blood-state");
        let j_fees: Value = r_fees.json().await.unwrap();
        assert_eq!(j_fees["slot"], 700_000_123u64);
        assert_eq!(j_fees["samples"], 2u64);

        // 4. GET /v1/schedule -> CDN-Cache-Control: public, max-age=5, stale-while-revalidate=30
        let r_sched = client.get(format!("{base}/v1/schedule")).send().await.unwrap();
        assert_eq!(r_sched.status(), StatusCode::OK);
        assert_eq!(
            r_sched.headers().get("cdn-cache-control").unwrap(),
            "public, max-age=5, stale-while-revalidate=30"
        );
        assert_eq!(
            r_sched.headers().get("access-control-allow-origin").unwrap(),
            "*"
        );

        // 5. GET /v1/live & GET /v1/overview -> CDN-Cache-Control: public, max-age=1, stale-while-revalidate=3
        let r_live = client.get(format!("{base}/v1/live")).send().await.unwrap();
        assert_eq!(r_live.status(), StatusCode::OK);
        assert_eq!(
            r_live.headers().get("cdn-cache-control").unwrap(),
            "public, max-age=1, stale-while-revalidate=3"
        );
        let j_live: Value = r_live.json().await.unwrap();
        assert_eq!(j_live["slot"], 700_000_123u64);

        let r_ov = client.get(format!("{base}/v1/overview")).send().await.unwrap();
        assert_eq!(r_ov.status(), StatusCode::OK);
        assert_eq!(
            r_ov.headers().get("cdn-cache-control").unwrap(),
            "public, max-age=1, stale-while-revalidate=3"
        );
        let j_ov: Value = r_ov.json().await.unwrap();
        assert_eq!(j_ov["svmReady"], true);

        // 6. GET /v1/tx/:sig & GET /v1/block/:slot -> immutable cache when found, 404 + no-store when missing
        let r_tx = client
            .get(format!("{base}/v1/tx/{sig_b58}"))
            .send()
            .await
            .unwrap();
        assert_eq!(r_tx.status(), StatusCode::OK);
        assert_eq!(
            r_tx.headers().get("cache-control").unwrap(),
            "public, max-age=60, s-maxage=86400, immutable"
        );
        assert_eq!(r_tx.headers().get("vary").unwrap(), "Accept-Encoding");
        let j_tx: Value = r_tx.json().await.unwrap();
        assert_eq!(j_tx["slot"], 700_000_100u64);

        let r_tx_404 = client
            .get(format!("{base}/v1/tx/{}", encode_signature(&[0xEEu8; 64])))
            .send()
            .await
            .unwrap();
        assert_eq!(r_tx_404.status(), StatusCode::NOT_FOUND);
        assert_eq!(r_tx_404.headers().get("cache-control").unwrap(), "no-store");

        let r_blk = client
            .get(format!("{base}/v1/block/700000100?transactionDetails=signatures"))
            .send()
            .await
            .unwrap();
        assert_eq!(r_blk.status(), StatusCode::OK);
        assert_eq!(
            r_blk.headers().get("cache-control").unwrap(),
            "public, max-age=60, s-maxage=86400, immutable"
        );
        let j_blk: Value = r_blk.json().await.unwrap();
        assert_eq!(j_blk["signatures"][0], sig_b58);

        let r_blk_404 = client
            .get(format!("{base}/v1/block/999999999"))
            .send()
            .await
            .unwrap();
        assert_eq!(r_blk_404.status(), StatusCode::NOT_FOUND);
        assert_eq!(r_blk_404.headers().get("cache-control").unwrap(), "no-store");

        // 7. GET /rpc?m=getSlot executes read-only JSON-RPC; GET /rpc?m=sendTransaction returns 405!
        let r_get_rpc = client
            .get(format!("{base}/rpc?m=getSlot&id=77"))
            .send()
            .await
            .unwrap();
        assert_eq!(r_get_rpc.status(), StatusCode::OK);
        let j_get_rpc: Value = r_get_rpc.json().await.unwrap();
        assert_eq!(j_get_rpc["id"], 77);
        assert_eq!(j_get_rpc["result"], 700_000_123u64);

        let r_get_write = client
            .get(format!("{base}/rpc?m=sendTransaction"))
            .send()
            .await
            .unwrap();
        assert_eq!(r_get_write.status(), StatusCode::METHOD_NOT_ALLOWED);

        let r_get_bundle = client
            .get(format!("{base}/rpc?m=sendBundle"))
            .send()
            .await
            .unwrap();
        assert_eq!(r_get_bundle.status(), StatusCode::METHOD_NOT_ALLOWED);

        srv.abort();
        mock_srv.abort();
    }

    fn build_test_v0_tx_with_alt_and_upgradeable(
        sig: [u8; 64],
        payer: [u8; 32],
        prog: [u8; 32],
        alt_table: [u8; 32],
    ) -> Vec<u8> {
        let mut raw = Vec::new();
        raw.push(1); // 1 signature
        raw.extend_from_slice(&sig);
        raw.push(0x80); // v0 message prefix
        raw.push(1); // num_required_signatures
        raw.push(0); // num_readonly_signed
        raw.push(1); // num_readonly_unsigned (prog)
        raw.push(2); // 2 static keys: payer, prog
        raw.extend_from_slice(&payer);
        raw.extend_from_slice(&prog);
        raw.extend_from_slice(&[0xEEu8; 32]); // recent_blockhash
        raw.push(1); // 1 instruction
        raw.push(1); // program_id_index = prog
        raw.push(2); // 2 accounts: payer (0) + ALT key (2)
        raw.push(0);
        raw.push(2);
        raw.push(4); // 4B ix data
        raw.extend_from_slice(&[0xAA, 0xBB, 0xCC, 0xDD]);
        raw.push(1); // 1 ALT lookup
        raw.extend_from_slice(&alt_table);
        raw.push(1); // 1 writable index
        raw.push(0); // index 0 in ALT
        raw.push(0); // 0 readonly indexes
        raw
    }

    #[tokio::test]
    async fn v1_shreds_spec_status_physics_and_trace_endpoints_work_end_to_end() {
        use crate::solana::BPF_LOADER_UPGRADEABLE;
        use crate::types::ALT_PROGRAM_ID;
        use std::sync::atomic::AtomicUsize;

        let physics_hits = Arc::new(AtomicUsize::new(0));
        let physics_hits_c = Arc::clone(&physics_hits);

        let mock_node_router = Router::new()
            .route(
                "/physics",
                get(move || {
                    let hits = Arc::clone(&physics_hits_c);
                    async move {
                        let n = hits.fetch_add(1, Ordering::Relaxed) + 1;
                        Json(serde_json::json!({
                            "slot": 800_000_005u64,
                            "hits": n,
                            "slots": [
                                { "slot": 800_000_005u64, "shredSpanMs": 142.5, "fecRecovered": 3 },
                                { "slot": 800_000_004u64, "shredSpanMs": 128.0, "fecRecovered": 0 }
                            ]
                        }))
                    }
                }),
            )
            .route(
                "/physics/:slot",
                get(|Path(slot): Path<u64>| async move {
                    if slot == 800_000_005 {
                        (
                            StatusCode::OK,
                            Json(serde_json::json!({
                                "slot": slot,
                                "shredSpanMs": 142.5,
                                "fecRecovered": 3,
                                "leader": "Leader111"
                            })),
                        )
                            .into_response()
                    } else {
                        StatusCode::NOT_FOUND.into_response()
                    }
                }),
            );

        let mock_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let mock_addr = mock_listener.local_addr().unwrap();
        let mock_srv = tokio::spawn(async move {
            let _ = axum::serve(mock_listener, mock_node_router).await;
        });

        let dir = tempdir().unwrap();

        // Create a tiny executable mock `svm` binary on Unix that inspects stdin JSON and emits a trace.
        #[cfg(unix)]
        let (mock_svm_path, slow_svm_path) = {
            use std::os::unix::fs::PermissionsExt;
            let mock_path = dir.path().join("mock-svm");
            let script = r#"#!/bin/sh
if [ "$1" != "trace" ]; then
  echo "expected trace subcommand" >&2
  exit 2
fi
cat > "$0.last_req.json"
printf '{"ok":true,"err":null,"units_consumed":31415,"logs":["Program mock invoke [1]","Program mock success"]}\n'
"#;
            std::fs::write(&mock_path, script).unwrap();
            std::fs::set_permissions(&mock_path, std::fs::Permissions::from_mode(0o755)).unwrap();

            let slow_path = dir.path().join("slow-svm");
            let slow_script = "#!/bin/sh\nsleep 1\nprintf '{\"ok\":true}\\n'\n";
            std::fs::write(&slow_path, slow_script).unwrap();
            std::fs::set_permissions(&slow_path, std::fs::Permissions::from_mode(0o755)).unwrap();
            (mock_path, slow_path)
        };
        #[cfg(not(unix))]
        let (mock_svm_path, slow_svm_path) = (
            dir.path().join("missing-svm"),
            dir.path().join("missing-slow-svm"),
        );

        let db = Arc::new(StateDb::open(dir.path(), 32).unwrap());
        let hub = Arc::new(SubscriptionHub::new());
        let jito = Arc::new(JitoRelay::new(JitoConfig::default()).unwrap());
        let schedule = Arc::new(ScheduleManager::new());
        let rpc = Arc::new(RpcEngine::new(
            Arc::clone(&db),
            Arc::clone(&jito),
            Arc::clone(&schedule),
            format!("http://{mock_addr}"),
            String::new(),
        ));
        let trace_rt = Arc::new(TracePhysicsRuntime::with_config(
            mock_svm_path.clone(),
            2,
            Duration::from_millis(250),
        ));
        let state = Arc::new(AppState {
            db: Arc::clone(&db),
            hub: Arc::clone(&hub),
            zk: Arc::new(ZkWatcher::new()),
            jito: Arc::clone(&jito),
            schedule: Arc::clone(&schedule),
            rpc: Arc::clone(&rpc),
            send_key: String::new(),
            snapshot_progress: Arc::new(RwLock::new(SnapshotProgress::default())),
            snapshot_active: Arc::new(AtomicBool::new(false)),
            snapshot_config: SnapshotConfig::default(),
            trace: Arc::clone(&trace_rt),
        });
        let router = build_router(Arc::clone(&state));
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let srv = tokio::spawn(async move {
            let _ = axum::serve(listener, router).await;
        });
        let base = format!("http://{addr}");
        let client = reqwest::Client::new();

        // 1. GET /v1/shreds & GET /v1/spec/status
        hub.publish_shred_entries(800_000_005, 800_000_004, 0, 1, 0b011, 100_000, 350_000, vec![0; 8]);
        let r_shreds = client.get(format!("{base}/v1/shreds")).send().await.unwrap();
        assert_eq!(r_shreds.status(), StatusCode::OK);
        assert_eq!(
            r_shreds.headers().get("access-control-allow-origin").unwrap(),
            "*"
        );
        let j_shreds: Value = r_shreds.json().await.unwrap();
        assert_eq!(j_shreds["endpoint"], "shreds.bloodclient.app:443");
        assert_eq!(j_shreds["totalBatches"], 1);
        assert_eq!(j_shreds["recentBatches"][0]["slot"], 800_000_005u64);
        assert_eq!(j_shreds["recentBatches"][0]["fecRecovered"], true);

        let r_spec = client
            .get(format!("{base}/v1/spec/status"))
            .send()
            .await
            .unwrap();
        assert_eq!(r_spec.status(), StatusCode::OK);
        assert_eq!(
            r_spec.headers().get("access-control-allow-origin").unwrap(),
            "*"
        );
        let j_spec: Value = r_spec.json().await.unwrap();
        assert_eq!(j_spec["rocksdbWrites"], 0);
        assert_eq!(j_spec["connected"], false);

        // 2. GET /v1/physics -> MISS then SWR HIT; GET /v1/physics/:slot -> direct + fallback
        let r_phys1 = client.get(format!("{base}/v1/physics")).send().await.unwrap();
        assert_eq!(r_phys1.status(), StatusCode::OK);
        assert_eq!(r_phys1.headers().get("x-blood-cache").unwrap(), "MISS");
        assert_eq!(
            r_phys1.headers().get("access-control-allow-origin").unwrap(),
            "*"
        );
        let j_phys1: Value = r_phys1.json().await.unwrap();
        assert_eq!(j_phys1["hits"], 1);

        let r_phys2 = client.get(format!("{base}/v1/physics")).send().await.unwrap();
        assert_eq!(r_phys2.status(), StatusCode::OK);
        assert_eq!(r_phys2.headers().get("x-blood-cache").unwrap(), "HIT");
        assert_eq!(physics_hits.load(Ordering::Relaxed), 1);

        let r_slot5 = client
            .get(format!("{base}/v1/physics/800000005"))
            .send()
            .await
            .unwrap();
        assert_eq!(r_slot5.status(), StatusCode::OK);
        let j_slot5: Value = r_slot5.json().await.unwrap();
        assert_eq!(j_slot5["leader"], "Leader111");

        // Slot 800000004 returns 404 on /physics/800000004, falls back to /physics overview!
        let r_slot4 = client
            .get(format!("{base}/v1/physics/800000004"))
            .send()
            .await
            .unwrap();
        assert_eq!(r_slot4.status(), StatusCode::OK);
        let j_slot4: Value = r_slot4.json().await.unwrap();
        assert_eq!(j_slot4["slot"], 800_000_004u64);
        assert_eq!(j_slot4["shredSpanMs"], 128.0);

        // 3. Seed v0 tx + payer + ALT table + ALT-resolved account + BPFLoaderUpgradeable Program + ProgramData ELF!
        let payer = [0x11; 32];
        let prog = [0x22; 32];
        let prog_data_addr = [0x23; 32];
        let alt_table = [0x33; 32];
        let alt_resolved_key = [0x44; 32];
        let sig = [0x55; 64];
        let sig_b58 = encode_signature(&sig);

        let mut alt_data = vec![0u8; 56 + 32];
        alt_data[56..88].copy_from_slice(&alt_resolved_key);

        let mut prog_account_data = vec![0u8; 36];
        prog_account_data[0..4].copy_from_slice(&2u32.to_le_bytes()); // UpgradeableLoaderState::Program
        prog_account_data[4..36].copy_from_slice(&prog_data_addr);

        let mut pd_elf_data = vec![0u8; 45 + 16];
        pd_elf_data[0..4].copy_from_slice(&3u32.to_le_bytes()); // UpgradeableLoaderState::ProgramData
        pd_elf_data[45..49].copy_from_slice(b"\x7fELF");

        db.put_accounts_batch(&[
            (
                payer,
                StoredAccount {
                    slot: 800_000_005, // updated at tx slot -> tip_replay!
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
                prog,
                StoredAccount {
                    slot: 700_000_000,
                    lamports: 1_141_440,
                    owner: BPF_LOADER_UPGRADEABLE,
                    executable: true,
                    rent_epoch: 0,
                    sure: true,
                    stale: false,
                    data: prog_account_data,
                },
            ),
            (
                prog_data_addr,
                StoredAccount {
                    slot: 700_000_000,
                    lamports: 500_000_000,
                    owner: BPF_LOADER_UPGRADEABLE,
                    executable: false,
                    rent_epoch: 0,
                    sure: true,
                    stale: false,
                    data: pd_elf_data.clone(),
                },
            ),
            (
                alt_table,
                StoredAccount {
                    slot: 750_000_000,
                    lamports: 1_461_600,
                    owner: ALT_PROGRAM_ID,
                    executable: false,
                    rent_epoch: 0,
                    sure: true,
                    stale: false,
                    data: alt_data,
                },
            ),
            (
                alt_resolved_key,
                StoredAccount {
                    slot: 799_000_000,
                    lamports: 5_555_555,
                    owner: SYSTEM_PROGRAM_ID,
                    executable: false,
                    rent_epoch: 0,
                    sure: true,
                    stale: false,
                    data: vec![7, 7, 7],
                },
            ),
        ])
        .unwrap();

        let raw_tx = build_test_v0_tx_with_alt_and_upgradeable(sig, payer, prog, alt_table);
        db.put_block_and_txs(
            &StoredBlock {
                slot: 800_000_005,
                blockhash: encode_pubkey(&[0xEE; 32]),
                parent_slot: 800_000_004,
                block_time: 1_798_586_500,
                tx_count: 1,
                signatures: vec![sig_b58.clone()],
            },
            &[StoredTx {
                signature: sig,
                slot: 800_000_005,
                tx_index: 0,
                block_time: 1_798_586_500,
                fee: 5_000,
                err: None,
                exec_verified: true,
                signers: vec![payer],
                writable: vec![payer, alt_resolved_key],
                programs: vec![prog],
                raw: raw_tx.clone(),
            }],
        )
        .unwrap();

        #[cfg(unix)]
        {
            // GET /v1/trace/:sig -> loads ALT + ProgramData ELF from RocksDB, runs mock svm trace,
            // enriches with slotPhysics and stateMode: "tip_replay".
            let r_trace = client
                .get(format!("{base}/v1/trace/{sig_b58}"))
                .send()
                .await
                .unwrap();
            assert_eq!(r_trace.status(), StatusCode::OK);
            assert_eq!(
                r_trace.headers().get("access-control-allow-origin").unwrap(),
                "*"
            );
            let j_trace: Value = r_trace.json().await.unwrap();
            assert_eq!(j_trace["ok"], true);
            assert_eq!(j_trace["signature"], sig_b58);
            assert_eq!(j_trace["slot"], 800_000_005u64);
            assert_eq!(j_trace["stateMode"], "tip_replay");
            assert_eq!(j_trace["units_consumed"], 31_415);
            assert_eq!(j_trace["unitsConsumed"], 31_415);
            assert_eq!(j_trace["totalCu"], 31_415);
            assert_eq!(j_trace["programDataLoaded"], 1);
            assert_eq!(j_trace["altTablesLoaded"], 1);
            assert_eq!(j_trace["accountsLoaded"], 5);
            assert_eq!(j_trace["slotPhysics"]["leader"], "Leader111");

            // Inspect JSON passed to `svm trace` stdin to verify exact `svm/trace.blood` schema!
            let sent_req: Value = serde_json::from_slice(
                &std::fs::read(dir.path().join("mock-svm.last_req.json")).unwrap(),
            )
            .unwrap();
            assert_eq!(
                sent_req["tx"],
                base64::engine::general_purpose::STANDARD.encode(&raw_tx)
            );
            assert_eq!(sent_req["block_time"], 1_798_586_500u64);
            let sent_accts = sent_req["accounts"].as_array().unwrap();
            let pd_b58 = encode_pubkey(&prog_data_addr);
            let alt_res_b58 = encode_pubkey(&alt_resolved_key);
            let pd_entry = sent_accts.iter().find(|a| a["pubkey"] == pd_b58).unwrap();
            assert_eq!(
                pd_entry["data"],
                base64::engine::general_purpose::STANDARD.encode(&pd_elf_data)
            );
            assert!(sent_accts.iter().any(|a| a["pubkey"] == alt_res_b58));

            // POST /v1/trace/replay with raw base64 tx -> stateMode: "pre_state"!
            let r_replay = client
                .post(format!("{base}/v1/trace/replay"))
                .json(&serde_json::json!({
                    "transaction": base64::engine::general_purpose::STANDARD.encode(&raw_tx),
                    "slot": 800_000_005u64
                }))
                .send()
                .await
                .unwrap();
            assert_eq!(r_replay.status(), StatusCode::OK);
            let j_replay: Value = r_replay.json().await.unwrap();
            assert_eq!(j_replay["ok"], true);
            assert_eq!(j_replay["stateMode"], "pre_state");
            assert_eq!(j_replay["slotPhysics"]["slot"], 800_000_005u64);
            assert_eq!(j_replay["programDataLoaded"], 1);

            // Slow binary (> 250ms timeout) -> 504 Gateway Timeout graceful JSON!
            let slow_state = Arc::new(AppState {
                db: Arc::clone(&db),
                hub: Arc::clone(&hub),
                zk: Arc::new(ZkWatcher::new()),
                jito: Arc::clone(&jito),
                schedule: Arc::clone(&schedule),
                rpc: Arc::clone(&rpc),
                send_key: String::new(),
                snapshot_progress: Arc::new(RwLock::new(SnapshotProgress::default())),
                snapshot_active: Arc::new(AtomicBool::new(false)),
                snapshot_config: SnapshotConfig::default(),
                trace: Arc::new(TracePhysicsRuntime::with_config(
                    slow_svm_path,
                    2,
                    Duration::from_millis(120),
                )),
            });
            let slow_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
            let slow_addr = slow_listener.local_addr().unwrap();
            let slow_srv = tokio::spawn(async move {
                let _ = axum::serve(slow_listener, build_router(slow_state)).await;
            });
            let r_timeout = client
                .get(format!("http://{slow_addr}/v1/trace/{sig_b58}"))
                .send()
                .await
                .unwrap();
            assert_eq!(r_timeout.status(), StatusCode::GATEWAY_TIMEOUT);
            let j_timeout: Value = r_timeout.json().await.unwrap();
            assert_eq!(j_timeout["ok"], false);
            assert_eq!(j_timeout["stateMode"], "tip_replay");

            // Bounded semaphore concurrency (=2): 3 simultaneous trace calls -> 2 time out, 1 gets 429!
            let u = format!("http://{slow_addr}/v1/trace/{sig_b58}");
            let (ra, rb, rc) = tokio::join!(
                client.get(&u).send(),
                client.get(&u).send(),
                client.get(&u).send()
            );
            let statuses = [
                ra.unwrap().status(),
                rb.unwrap().status(),
                rc.unwrap().status(),
            ];
            assert!(
                statuses.contains(&StatusCode::TOO_MANY_REQUESTS),
                "expected 429 when >2 concurrent traces run, got {statuses:?}"
            );
            slow_srv.abort();
        }

        // Missing binary -> graceful 503 Service Unavailable JSON with stateMode & slotPhysics!
        let missing_state = Arc::new(AppState {
            db: Arc::clone(&db),
            hub: Arc::clone(&hub),
            zk: Arc::new(ZkWatcher::new()),
            jito: Arc::clone(&jito),
            schedule: Arc::clone(&schedule),
            rpc: Arc::clone(&rpc),
            send_key: String::new(),
            snapshot_progress: Arc::new(RwLock::new(SnapshotProgress::default())),
            snapshot_active: Arc::new(AtomicBool::new(false)),
            snapshot_config: SnapshotConfig::default(),
            trace: Arc::new(TracePhysicsRuntime::with_config(
                PathBuf::from("/nonexistent/bloodclient/svm"),
                2,
                Duration::from_millis(250),
            )),
        });
        let miss_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let miss_addr = miss_listener.local_addr().unwrap();
        let miss_srv = tokio::spawn(async move {
            let _ = axum::serve(miss_listener, build_router(missing_state)).await;
        });
        let r_miss = client
            .get(format!("http://{miss_addr}/v1/trace/{sig_b58}"))
            .send()
            .await
            .unwrap();
        assert_eq!(r_miss.status(), StatusCode::SERVICE_UNAVAILABLE);
        let j_miss: Value = r_miss.json().await.unwrap();
        assert_eq!(j_miss["ok"], false);
        assert_eq!(j_miss["stateMode"], "tip_replay");
        assert_eq!(j_miss["programDataLoaded"], 1);
        assert_eq!(j_miss["slotPhysics"]["leader"], "Leader111");

        miss_srv.abort();
        srv.abort();
        mock_srv.abort();
    }

    #[tokio::test]
    async fn v1_alpenglow_bankhash_proof_and_zk_endpoints_and_state_mirrors_work() {
        use crate::manifest::{collect_epoch_bls_validators, VoteAccountStake};
        use crate::proof::{
            compute_block_id_with_parent, ed25519_public_key, ed25519_sign, sha256, FecSetProof,
            StoredBlockProof, L1_BOUNDARY_NOTE,
        };
        use crate::zk::{ACCOUNT_COMPRESSION_PROGRAM_ID, CANONICAL_V2_STATE_TREE_1};

        let expected_bank_hash = sha256(b"http-bank-hash-900001");
        let expected_bank_hash_b58 = encode_pubkey(&expected_bank_hash);
        let bh_for_mock = expected_bank_hash_b58.clone();

        let mock_node_router = Router::new()
            .route(
                "/alpenglow",
                get(|| async {
                    Json(serde_json::json!({
                        "votorReady": true,
                        "finalizedSlot": 900_001u64,
                        "fastFinalityMs": 148
                    }))
                }),
            )
            .route(
                "/market/bankhash",
                get(move || {
                    let bh = bh_for_mock.clone();
                    async move {
                        Json(serde_json::json!({
                            "slot": 900_001u64,
                            "bankHash": bh,
                            "accountsLtHashReady": true
                        }))
                    }
                }),
            );
        let mock_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let mock_addr = mock_listener.local_addr().unwrap();
        let mock_srv = tokio::spawn(async move {
            let _ = axum::serve(mock_listener, mock_node_router).await;
        });

        let dir = tempdir().unwrap();
        let db = Arc::new(StateDb::open(dir.path(), 32).unwrap());
        let hub = Arc::new(SubscriptionHub::new());
        let zk = Arc::new(ZkWatcher::new());
        let jito = Arc::new(JitoRelay::new(JitoConfig::default()).unwrap());
        let schedule = Arc::new(ScheduleManager::new());

        let bls_set = collect_epoch_bls_validators(
            901,
            &[
                VoteAccountStake {
                    vote_pubkey: [0xA1u8; 32],
                    node_pubkey: [0xB1u8; 32],
                    stake: 80_000_000_000,
                    bls_pubkey: Some([0x11u8; 48]),
                },
                VoteAccountStake {
                    vote_pubkey: [0xA2u8; 32],
                    node_pubkey: [0xB2u8; 32],
                    stake: 20_000_000_000,
                    bls_pubkey: None,
                },
            ],
        );
        schedule.set_active_bls_set(bls_set);

        let rpc = Arc::new(RpcEngine::new(
            Arc::clone(&db),
            Arc::clone(&jito),
            Arc::clone(&schedule),
            format!("http://{mock_addr}"),
            String::new(),
        ));
        let state = Arc::new(AppState {
            db: Arc::clone(&db),
            hub,
            zk: Arc::clone(&zk),
            jito,
            schedule,
            rpc: Arc::clone(&rpc),
            send_key: String::new(),
            snapshot_progress: Arc::new(RwLock::new(SnapshotProgress::default())),
            snapshot_active: Arc::new(AtomicBool::new(false)),
            snapshot_config: SnapshotConfig::default(),
            trace: Arc::new(TracePhysicsRuntime::from_env()),
        });
        let router = build_router(Arc::clone(&state));
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let srv = tokio::spawn(async move {
            let _ = axum::serve(listener, router).await;
        });
        let base = format!("http://{addr}");
        let client = reqwest::Client::new();

        // Seed CF_PROOFS, CF_BLOCKS/CF_TXS, CF_ACCOUNTS (alice + V2 state tree).
        let leader_seed = [0x55u8; 32];
        let leader_pk = ed25519_public_key(&leader_seed);
        let parent_id = sha256(b"http-parent-900000");
        db.put_block_proof(&StoredBlockProof {
            slot: 900_000,
            parent_slot: 899_999,
            made_ms: 1_760_900_000_000,
            sig_count: 10,
            leader: leader_pk,
            block_id: parent_id,
            bank_hash: sha256(b"bh-900000"),
            last_blockhash: sha256(b"lbh-900000"),
            fec_sets: vec![FecSetProof {
                fec_root: parent_id,
                fec_seal: ed25519_sign(&leader_seed, &parent_id),
            }],
        })
        .unwrap();

        let fec_roots = vec![sha256(b"http-fec-0"), sha256(b"http-fec-1")];
        let block_id = compute_block_id_with_parent(&fec_roots, 900_000, &parent_id);
        db.put_block_proof(&StoredBlockProof {
            slot: 900_001,
            parent_slot: 900_000,
            made_ms: 1_760_900_001_000,
            sig_count: 42,
            leader: leader_pk,
            block_id,
            bank_hash: expected_bank_hash,
            last_blockhash: sha256(b"lbh-900001"),
            fec_sets: fec_roots
                .iter()
                .map(|r| FecSetProof {
                    fec_root: *r,
                    fec_seal: ed25519_sign(&leader_seed, r),
                })
                .collect(),
        })
        .unwrap();

        let alice = [0x19u8; 32];
        let sig_bytes = [0x6Au8; 64];
        let sig_b58 = encode_signature(&sig_bytes);
        let mut tree_data = vec![0u8; 64];
        let tree_root = sha256(b"v2-tree-root-900001");
        tree_data[8..16].copy_from_slice(&55u64.to_le_bytes());
        tree_data[16..24].copy_from_slice(&12u64.to_le_bytes());
        tree_data[24..56].copy_from_slice(&tree_root);
        db.put_accounts_batch(&[
            (
                alice,
                StoredAccount {
                    slot: 900_001,
                    lamports: 9_876_543,
                    owner: SYSTEM_PROGRAM_ID,
                    executable: false,
                    rent_epoch: 0,
                    sure: true,
                    stale: false,
                    data: Vec::new(),
                },
            ),
            (
                CANONICAL_V2_STATE_TREE_1,
                StoredAccount {
                    slot: 900_001,
                    lamports: 1_000_000,
                    owner: ACCOUNT_COMPRESSION_PROGRAM_ID,
                    executable: false,
                    rent_epoch: 0,
                    sure: true,
                    stale: false,
                    data: tree_data,
                },
            ),
        ])
        .unwrap();
        db.put_block_and_txs(
            &StoredBlock {
                slot: 900_001,
                blockhash: encode_pubkey(&sha256(b"lbh-900001")),
                parent_slot: 900_000,
                block_time: 1_760_900_001,
                tx_count: 1,
                signatures: vec![sig_b58.clone()],
            },
            &[StoredTx {
                signature: sig_bytes,
                slot: 900_001,
                tx_index: 0,
                block_time: 1_760_900_001,
                fee: 5_000,
                err: None,
                exec_verified: true,
                signers: vec![alice],
                writable: vec![alice],
                programs: vec![SYSTEM_PROGRAM_ID],
                raw: vec![1, 2, 3],
            }],
        )
        .unwrap();

        // 1. /v1/alpenglow & /state/v1/alpenglow
        for p in ["/v1/alpenglow", "/state/v1/alpenglow"] {
            let r = client.get(format!("{base}{p}")).send().await.unwrap();
            assert_eq!(r.status(), StatusCode::OK);
            assert_eq!(r.headers().get("access-control-allow-origin").unwrap(), "*");
            let j: Value = r.json().await.unwrap();
            assert_eq!(j["ok"], true);
            assert_eq!(j["epoch"], 901u64);
            assert_eq!(j["blsValidatorCount"], 1u64);
            assert_eq!(j["blsStakeCoverageBps"], 8000u64);
            assert_eq!(j["nodeReachable"], true);
            assert_eq!(j["nodeAlpenglow"]["votorReady"], true);
        }

        // 2. /v1/bankhash & /state/v1/bankhash
        for p in ["/v1/bankhash", "/state/v1/bankhash"] {
            let r = client.get(format!("{base}{p}")).send().await.unwrap();
            assert_eq!(r.status(), StatusCode::OK);
            assert_eq!(r.headers().get("access-control-allow-origin").unwrap(), "*");
            let j: Value = r.json().await.unwrap();
            assert_eq!(j["svmReachable"], true);
            assert_eq!(j["blockFooter"]["present"], true);
            assert_eq!(j["blockFooter"]["bankHash"], expected_bank_hash_b58);
            assert_eq!(j["bankHashMatch"], true);
        }

        // 3. /v1/proof/epoch
        let r_ep = client
            .get(format!("{base}/state/v1/proof/epoch"))
            .send()
            .await
            .unwrap();
        assert_eq!(r_ep.status(), StatusCode::OK);
        let j_ep: Value = r_ep.json().await.unwrap();
        assert_eq!(j_ep["epoch"], 901u64);
        assert_eq!(j_ep["attestationPubkey"], rpc.proof_signer().pubkey_base58());

        // 4. /v1/proof/block/:slot
        let r_blk = client
            .get(format!("{base}/v1/proof/block/900001?fecIndex=1"))
            .send()
            .await
            .unwrap();
        assert_eq!(r_blk.status(), StatusCode::OK);
        assert_eq!(r_blk.headers().get("x-blood-proof-tier").unwrap(), PROOF_TIER_L1);
        let j_blk: Value = r_blk.json().await.unwrap();
        assert_eq!(j_blk["tier"], PROOF_TIER_L1);
        assert_eq!(j_blk["fecIndex"], 1u64);
        assert_eq!(j_blk["fecSealVerified"], true);
        assert_eq!(j_blk["blockIdBranchVerified"], true);

        // 5. /v1/proof/tx/:sig
        let r_tx = client
            .get(format!("{base}/state/v1/proof/tx/{sig_b58}"))
            .send()
            .await
            .unwrap();
        assert_eq!(r_tx.status(), StatusCode::OK);
        let j_tx: Value = r_tx.json().await.unwrap();
        assert_eq!(j_tx["tier"], PROOF_TIER_L1);
        assert_eq!(j_tx["txSignature"], sig_b58);

        // 6. /v1/proof/account/:pubkey
        let r_acc = client
            .get(format!("{base}/v1/proof/account/{}", encode_pubkey(&alice)))
            .send()
            .await
            .unwrap();
        assert_eq!(r_acc.status(), StatusCode::OK);
        assert_eq!(
            r_acc.headers().get("x-blood-proof-tier").unwrap(),
            PROOF_TIER_ATTESTATION
        );
        let j_acc: Value = r_acc.json().await.unwrap();
        assert_eq!(j_acc["tier"], PROOF_TIER_ATTESTATION);
        assert_eq!(j_acc["l1BoundaryNote"], L1_BOUNDARY_NOTE);
        assert_eq!(j_acc["lastWriteSig"], sig_b58);
        assert_eq!(j_acc["receipt"]["verified"], true);

        // 7. /v1/zk/status & /state/v1/zk/status
        for p in ["/v1/zk/status", "/state/v1/zk/status"] {
            let r_zk = client.get(format!("{base}{p}")).send().await.unwrap();
            assert_eq!(r_zk.status(), StatusCode::OK);
            let j_zk: Value = r_zk.json().await.unwrap();
            assert_eq!(j_zk["ok"], true);
            let v2 = j_zk["trees"]
                .as_array()
                .unwrap()
                .iter()
                .find(|t| t["tree"] == "smt2rJAFdyJJupwMKAqTNAJwvjhmiZ4JYGZmbVRw1Ho")
                .unwrap();
            assert_eq!(v2["presentInStateDb"], true);
            assert_eq!(v2["root"], encode_pubkey(&tree_root));
        }

        srv.abort();
        mock_srv.abort();
    }

    #[tokio::test]
    async fn per_ip_rate_limiter_enforces_429_and_exempts_loopback() {
        let dir = tempdir().unwrap();
        let db = Arc::new(StateDb::open(dir.path(), 32).unwrap());
        let hub = Arc::new(SubscriptionHub::new());
        let zk = Arc::new(ZkWatcher::new());
        let jito = Arc::new(JitoRelay::new(JitoConfig::default()).unwrap());
        let schedule = Arc::new(ScheduleManager::new());
        let rpc = Arc::new(RpcEngine::new(
            Arc::clone(&db),
            Arc::clone(&jito),
            Arc::clone(&schedule),
            "http://127.0.0.1:1".to_string(),
            String::new(),
        ));
        let state = Arc::new(AppState {
            db,
            hub,
            zk,
            jito,
            schedule,
            rpc,
            send_key: String::new(),
            snapshot_progress: Arc::new(RwLock::new(SnapshotProgress::default())),
            snapshot_active: Arc::new(AtomicBool::new(false)),
            snapshot_config: SnapshotConfig::default(),
            trace: Arc::new(TracePhysicsRuntime::from_env()),
        });

        // Strict limiter: 1 RPS / burst 2 so the 3rd rapid request from an external IP hits 429.
        let limiter = Arc::new(IpTokenBucketLimiter::new(1.0, 2.0));
        let router = build_router_with_rate_limiter(state, limiter);
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let srv = tokio::spawn(async move {
            let _ = axum::serve(
                listener,
                router.into_make_service_with_connect_info::<std::net::SocketAddr>(),
            )
            .await;
        });

        let client = reqwest::Client::new();
        let base = format!("http://{addr}");

        // 1. Loopback requests (no proxy headers) are exempt even above burst.
        for _ in 0..6 {
            let resp = client.get(format!("{base}/state/health")).send().await.unwrap();
            assert_eq!(resp.status(), StatusCode::OK);
        }

        // 2. CF-Connecting-IP takes precedence over X-Forwarded-For and enforces burst 2.
        for _ in 0..2 {
            let resp = client
                .get(format!("{base}/state/health"))
                .header("cf-connecting-ip", "203.0.113.10")
                .header("x-forwarded-for", "198.51.100.77")
                .send()
                .await
                .unwrap();
            assert_eq!(resp.status(), StatusCode::OK);
        }

        let limited = client
            .get(format!("{base}/state/health"))
            .header("cf-connecting-ip", "203.0.113.10")
            .header("x-forwarded-for", "198.51.100.99")
            .send()
            .await
            .unwrap();
        assert_eq!(limited.status(), StatusCode::TOO_MANY_REQUESTS);
        assert_eq!(limited.headers().get("retry-after").unwrap(), "1");
        let body: Value = limited.json().await.unwrap();
        assert_eq!(body["error"]["code"], -32005);

        // 3. A different external IP via X-Forwarded-For has its own independent bucket.
        let other = client
            .get(format!("{base}/state/health"))
            .header("x-forwarded-for", "198.51.100.42, 10.0.0.1")
            .send()
            .await
            .unwrap();
        assert_eq!(other.status(), StatusCode::OK);

        // 4. Explicit loopback header extraction check for IPv4 & IPv6.
        let mut h_v6 = HeaderMap::new();
        h_v6.insert("x-forwarded-for", HeaderValue::from_static("::1"));
        assert_eq!(
            extract_rate_limit_ip(&h_v6, None),
            IpAddr::V6(std::net::Ipv6Addr::LOCALHOST)
        );
        let lim = IpTokenBucketLimiter::new(1.0, 1.0);
        let now = Instant::now();
        for _ in 0..5 {
            assert!(lim.check_ip(IpAddr::V4(std::net::Ipv4Addr::LOCALHOST), now));
            assert!(lim.check_ip(IpAddr::V6(std::net::Ipv6Addr::LOCALHOST), now));
        }

        srv.abort();
    }

    #[tokio::test]
    async fn v1_proof_block_latest_and_prestate_trace_metadata() {
        use crate::manifest::{collect_epoch_bls_validators, VoteAccountStake};
        use crate::proof::{compute_block_id_with_parent, ed25519_public_key, ed25519_sign, sha256, FecSetProof, StoredBlockProof};

        let dir = tempdir().unwrap();
        let db = Arc::new(StateDb::open(dir.path(), 32).unwrap());
        let hub = Arc::new(SubscriptionHub::new());
        let zk = Arc::new(ZkWatcher::new());
        let jito = Arc::new(JitoRelay::new(JitoConfig::default()).unwrap());
        let schedule = Arc::new(ScheduleManager::new());

        let bls_set = collect_epoch_bls_validators(
            905,
            &[VoteAccountStake {
                vote_pubkey: [0xC1u8; 32],
                node_pubkey: [0xD1u8; 32],
                stake: 50_000_000_000,
                bls_pubkey: Some([0x22u8; 48]),
            }],
        );
        let expected_epoch_root = encode_pubkey(&bls_set.epoch_validator_set_root);
        schedule.set_active_bls_set(bls_set);

        let rpc = Arc::new(RpcEngine::new(
            Arc::clone(&db),
            Arc::clone(&jito),
            Arc::clone(&schedule),
            "http://127.0.0.1:1".to_string(),
            String::new(),
        ));

        // Seed two block proofs (slot 910_000 and 910_005) to verify /v1/proof/block/latest picks 910_005.
        let leader_seed = [0x44u8; 32];
        let leader_pk = ed25519_public_key(&leader_seed);
        let parent_id = sha256(b"latest-parent-910000");
        db.put_block_proof(&StoredBlockProof {
            slot: 910_000,
            parent_slot: 909_999,
            made_ms: 1_760_910_000_000,
            sig_count: 5,
            leader: leader_pk,
            block_id: parent_id,
            bank_hash: sha256(b"bh-910000"),
            last_blockhash: sha256(b"lbh-910000"),
            fec_sets: vec![FecSetProof {
                fec_root: parent_id,
                fec_seal: ed25519_sign(&leader_seed, &parent_id),
            }],
        })
        .unwrap();

        let latest_fec = vec![sha256(b"latest-fec-910005")];
        let latest_block_id = compute_block_id_with_parent(&latest_fec, 910_000, &parent_id);
        db.put_block_proof(&StoredBlockProof {
            slot: 910_005,
            parent_slot: 910_000,
            made_ms: 1_760_910_005_000,
            sig_count: 19,
            leader: leader_pk,
            block_id: latest_block_id,
            bank_hash: sha256(b"bh-910005"),
            last_blockhash: sha256(b"lbh-910005"),
            fec_sets: latest_fec
                .iter()
                .map(|r| FecSetProof {
                    fec_root: *r,
                    fec_seal: ed25519_sign(&leader_seed, r),
                })
                .collect(),
        })
        .unwrap();

        let state = Arc::new(AppState {
            db: Arc::clone(&db),
            hub,
            zk,
            jito,
            schedule,
            rpc: Arc::clone(&rpc),
            send_key: String::new(),
            snapshot_progress: Arc::new(RwLock::new(SnapshotProgress::default())),
            snapshot_active: Arc::new(AtomicBool::new(false)),
            snapshot_config: SnapshotConfig::default(),
            trace: Arc::new(TracePhysicsRuntime::from_env()),
        });
        let router = build_router(Arc::clone(&state));
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let srv = tokio::spawn(async move {
            let _ = axum::serve(listener, router).await;
        });

        let client = reqwest::Client::new();
        let resp = client
            .get(format!("http://{addr}/v1/proof/block/latest"))
            .send()
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::OK);
        let body: Value = resp.json().await.unwrap();
        assert_eq!(body["slot"], 910_005u64);
        assert_eq!(body["tier"], PROOF_TIER_L1);
        assert_eq!(body["attestationPubkey"], rpc.proof_signer().pubkey_base58());
        assert_eq!(body["epochValidatorSetRoot"], expected_epoch_root);

        // Verify pre-state restoration in `prepare_trace_from_db`:
        // Construct a simple legacy transaction touching `payer` and `SYSTEM_PROGRAM_ID`.
        let payer = [0x33u8; 32];
        let sig = [0x77u8; 64];
        let mut raw_tx = Vec::new();
        raw_tx.push(1); // 1 signature
        raw_tx.extend_from_slice(&sig);
        raw_tx.extend_from_slice(&[1, 0, 1]); // 1 req sig, 0 ro signed, 1 ro unsigned
        raw_tx.push(2); // 2 account keys
        raw_tx.extend_from_slice(&payer);
        raw_tx.extend_from_slice(&SYSTEM_PROGRAM_ID);
        raw_tx.extend_from_slice(&[0xABu8; 32]); // recent blockhash
        raw_tx.push(0); // 0 instructions

        // Current tip has mutated lamports (100), while pre-state undo ring at slot 910_005 has 9_000_000.
        let pre_payer = StoredAccount {
            slot: 910_004,
            lamports: 9_000_000,
            owner: SYSTEM_PROGRAM_ID,
            executable: false,
            rent_epoch: 0,
            sure: true,
            stale: false,
            data: Vec::new(),
        };
        let tip_payer = StoredAccount {
            slot: 910_006,
            lamports: 100,
            owner: SYSTEM_PROGRAM_ID,
            executable: false,
            rent_epoch: 0,
            sure: true,
            stale: false,
            data: Vec::new(),
        };
        let pre_sys = StoredAccount {
            slot: 910_004,
            lamports: 1,
            owner: [0u8; 32],
            executable: true,
            rent_epoch: 0,
            sure: true,
            stale: false,
            data: Vec::new(),
        };
        db.put_accounts_batch(&[(payer, tip_payer), (SYSTEM_PROGRAM_ID, pre_sys.clone())])
            .unwrap();

        // Without undo-ring entries -> stateMode falls back to "tip_replay".
        let tip_prep = prepare_trace_from_db(
            db.as_ref(),
            raw_tx.clone(),
            910_005,
            1_760_910_005,
            Some(encode_signature(&sig)),
            true,
            None,
            None,
            Vec::new(),
            Some(false),
            Some(Value::String("{\"Custom\":42}".to_string())),
        )
        .unwrap();
        assert_eq!(tip_prep.state_mode, "tip_replay");
        assert_eq!(tip_prep.original_status_verified, Some(false));

        // Record pre-state in the undo ring for all touched accounts -> stateMode becomes "pre_state"
        // and serialized stdin payload carries the 9_000_000 pre-state lamports rather than tip 100!
        db.record_account_prestate(910_005, payer, Some(pre_payer));
        db.record_account_prestate(910_005, SYSTEM_PROGRAM_ID, Some(pre_sys));
        let pre_prep = prepare_trace_from_db(
            db.as_ref(),
            raw_tx,
            910_005,
            1_760_910_005,
            Some(encode_signature(&sig)),
            true,
            None,
            None,
            Vec::new(),
            Some(true),
            Some(Value::Null),
        )
        .unwrap();
        assert_eq!(pre_prep.state_mode, "pre_state");
        assert_eq!(pre_prep.original_status_verified, Some(true));
        let stdin_val: Value = serde_json::from_slice(&pre_prep.stdin_json).unwrap();
        let payer_b58 = encode_pubkey(&payer);
        let payer_entry = stdin_val["accounts"]
            .as_array()
            .unwrap()
            .iter()
            .find(|a| a["pubkey"] == payer_b58)
            .unwrap();
        assert_eq!(payer_entry["lamports"], 9_000_000u64);

        srv.abort();
    }
}
