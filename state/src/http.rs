use crate::db::{LastWindow, StateDb};
use crate::events::{SubscriptionHub, WsStats};
use crate::exact::{ExactAccount, ExactBatch, HealStatus};
use crate::jito::{
    BundleStatusesResult, InflightBundleStatusesResult, JitoRelay, JitoRpcError,
    JITO_TIP_ACCOUNTS,
};
use crate::proof::{
    encode_hex, prove_block, prove_newest_block, EpochValidators, NoProof, PROOF_TIER_ATTESTATION,
    PROOF_TIER_L1,
};
use crate::rpc::exact::{self, NotExact, ReadAt};
use crate::rpc::holders::{Holders, HoldersQuery};
use crate::rpc::units::units_at;
use crate::rpc::{
    handle_rpc_get, handle_rpc_options, handle_rpc_post, RpcEngine, RpcGetQuery,
};
use crate::schedule::{ScheduleManager, ScheduleStatusResponse};
use crate::snapshot::{run_snapshot_bootstrap, SnapshotConfig};
use crate::solana::{parse_transaction, parse_upgradeable_programdata_address};
use crate::types::{
    decode_base58_32, decode_pubkey, decode_signature, encode_pubkey, encode_signature,
    parse_token_account_meta, SnapshotProgress, StateStats, StoredAccount, SPL_TOKEN_PROGRAM_ID, SYSTEM_PROGRAM_ID,
    TOKEN_2022_PROGRAM_ID, TOKEN_PROGRAM_TAG_2022, TOKEN_PROGRAM_TAG_SPL,
};
use crate::zk::ZkWatcher;
use axum::body::Bytes;
use axum::extract::ws::WebSocketUpgrade;
use axum::extract::{ConnectInfo, DefaultBodyLimit, Extension, Path, Query, State};
use axum::http::{HeaderMap, HeaderName, HeaderValue, Request, StatusCode};
use axum::middleware::{self, Next};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use base64::Engine as _;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{HashMap, HashSet, VecDeque};
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
use std::path::PathBuf;
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};
use subtle::ConstantTimeEq;
use tokio::io::AsyncWriteExt;
use tokio::sync::{RwLock, Semaphore};
use tracing::{error, info, warn};

/// So many accounts can be asked for at once from outside, and so much data they may have together.
const MAX_ACCOUNTS_BATCH: usize = 1_000;
const MAX_ACCOUNTS_BYTES: usize = 32 * 1024 * 1024;
/// Our own processes may ask for more: the engine reads all that it needs for a start.
const MAX_OWN_ACCOUNTS_BATCH: usize = 100_000;
const ACCOUNTS_BODY_LIMIT: usize = 8 * 1024 * 1024;
const ACCOUNTS_READ_AT_ONCE: usize = 100;
const ACCOUNTS_READ_TRIES: usize = 4;
const MAX_STATUSES_BATCH: usize = 256;
const MAX_SEED_BATCH: usize = 100;
const MAX_SEED_ACCOUNT_DATA: usize = 10 * 1024 * 1024;
const SEED_BODY_LIMIT: usize = 8 * 1024 * 1024;
const RPC_BODY_LIMIT: usize = 262_144;
const DEFAULT_TOKENS_LIMIT: usize = 1_000;
const MAX_TOKENS_LIMIT: usize = crate::rpc::MAX_LIST_ACCOUNTS;
const DEFAULT_SIGS_LIMIT: usize = 50;
const MAX_SIGS_LIMIT: usize = 1_000;
const BS01_MAGIC: &[u8; 4] = b"BS01";
const JITO_ERR_INVALID_PARAMS: i64 = -32602;
const JITO_ERR_RATE_LIMITED: i64 = -32097;
const JITO_ERR_SERVER: i64 = -32000;

const DEFAULT_BLOOD_SVM_BIN: &str = "/opt/bloodclient/svm";
const TRACE_MAX_CONCURRENCY: usize = 8;
const TRACE_MAX_QUEUE_DEPTH: usize = 32;
const TRACE_QUEUE_WAIT_TIMEOUT: Duration = Duration::from_secs(15);
const TRACE_TIMEOUT: Duration = Duration::from_millis(250);
const TRACE_REPLAY_BODY_LIMIT: usize = 262_144;
const TRACE_MAX_TOTAL_ACCOUNT_BYTES: usize = 32 * 1024 * 1024;
const TRACE_MAX_OVERRIDES: usize = 64;
const PHYSICS_FRESH_TTL: Duration = Duration::from_millis(500);
const PHYSICS_STALE_WINDOW: Duration = Duration::from_secs(5);
const PHYSICS_SLOT_CACHE_TTL: Duration = Duration::from_secs(30);
const PHYSICS_SLOT_CACHE_CAP: usize = 256;

const TRACE_SYSVARS: [[u8; 32]; 8] = [
    decode_base58_32("SysvarC1ock11111111111111111111111111111111"),
    decode_base58_32("SysvarRent111111111111111111111111111111111"),
    decode_base58_32("SysvarEpochSchedu1e111111111111111111111111"),
    decode_base58_32("SysvarS1otHashes111111111111111111111111111"),
    decode_base58_32("SysvarRecentB1ockHashes11111111111111111111"),
    decode_base58_32("SysvarStakeHistory1111111111111111111111111"),
    decode_base58_32("SysvarEpochRewards1111111111111111111111111"),
    decode_base58_32("SysvarLastRestartS1ot1111111111111111111111"),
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
    max_concurrency: usize,
    max_queue_depth: usize,
    queue_wait_timeout: Duration,
    trace_sem: Arc<Semaphore>,
    trace_queue_sem: Arc<Semaphore>,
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
        let max_concurrency = std::env::var("BLOOD_TRACE_MAX_CONCURRENCY")
            .ok()
            .and_then(|v| v.trim().parse::<usize>().ok())
            .filter(|&n| n > 0)
            .unwrap_or(TRACE_MAX_CONCURRENCY);
        let max_queue_depth = std::env::var("BLOOD_TRACE_MAX_QUEUE")
            .ok()
            .and_then(|v| v.trim().parse::<usize>().ok())
            .unwrap_or(TRACE_MAX_QUEUE_DEPTH);
        let queue_wait_ms = std::env::var("BLOOD_TRACE_QUEUE_WAIT_MS")
            .ok()
            .and_then(|v| v.trim().parse::<u64>().ok())
            .filter(|&ms| ms > 0)
            .unwrap_or(TRACE_QUEUE_WAIT_TIMEOUT.as_millis() as u64);
        Self::with_full_config(
            PathBuf::from(bin),
            max_concurrency,
            max_queue_depth,
            Duration::from_millis(queue_wait_ms),
            TRACE_TIMEOUT,
        )
    }

    pub fn with_config(svm_bin: PathBuf, max_concurrency: usize, trace_timeout: Duration) -> Self {
        Self::with_full_config(
            svm_bin,
            max_concurrency,
            TRACE_MAX_QUEUE_DEPTH,
            TRACE_QUEUE_WAIT_TIMEOUT,
            trace_timeout,
        )
    }

    pub fn with_full_config(
        svm_bin: PathBuf,
        max_concurrency: usize,
        max_queue_depth: usize,
        queue_wait_timeout: Duration,
        trace_timeout: Duration,
    ) -> Self {
        let safe_concurrency = max_concurrency.max(1);
        let total_slots = safe_concurrency.saturating_add(max_queue_depth);
        let node_client = reqwest::Client::builder()
            .connect_timeout(Duration::from_millis(300))
            .timeout(Duration::from_millis(1_500))
            .build()
            .unwrap_or_else(|_| reqwest::Client::new());
        Self {
            svm_bin,
            max_concurrency: safe_concurrency,
            max_queue_depth,
            queue_wait_timeout,
            trace_sem: Arc::new(Semaphore::new(safe_concurrency)),
            trace_queue_sem: Arc::new(Semaphore::new(total_slots)),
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

const DEFAULT_RPC_RATE_LIMIT_RPS: f64 = 500.0;
const RATE_LIMIT_MAX_BUCKETS: usize = 16_384;

/// Request extension inserted by the local Unix domain socket listener (`main.rs`) to identify
/// connections arriving from the trusted local Caddy reverse proxy (`unix//run/bloodclient/state.sock`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct TrustedUnixPeer;

/// Resolved rate-limit client identity produced by [`resolve_rate_limit_identity`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RateLimitIdentity {
    /// Effective IP bucket key charged by [`IpTokenBucketLimiter`].
    pub client_ip: IpAddr,
    /// `true` ONLY for genuine direct loopback connections with ZERO proxy/forwarding headers.
    /// NEVER `true` when `CF-Connecting-IP`, `X-Forwarded-For`, `X-Real-IP`, or `X-Blood-Real-Peer`
    /// is present — even if a spoofed header claims `127.0.0.1` or `::1`.
    pub exempt_loopback: bool,
}

#[derive(Debug, Clone, Copy)]
struct TokenBucketState {
    tokens: f64,
    last_refill: Instant,
}

/// Official Cloudflare IPv4 edge CIDRs (https://www.cloudflare.com/ips-v4/).
const CLOUDFLARE_IPV4_CIDRS: [([u8; 4], u32); 15] = [
    ([173, 245, 48, 0], 20),
    ([103, 21, 244, 0], 22),
    ([103, 22, 200, 0], 22),
    ([103, 31, 4, 0], 22),
    ([141, 101, 64, 0], 18),
    ([108, 162, 192, 0], 18),
    ([190, 93, 240, 0], 20),
    ([188, 114, 96, 0], 20),
    ([197, 234, 240, 0], 22),
    ([198, 41, 128, 0], 17),
    ([162, 158, 0, 0], 15),
    ([104, 16, 0, 0], 13),
    ([104, 24, 0, 0], 14),
    ([172, 64, 0, 0], 13),
    ([131, 0, 72, 0], 22),
];

/// Official Cloudflare IPv6 edge CIDRs (https://www.cloudflare.com/ips-v6/).
const CLOUDFLARE_IPV6_CIDRS: [([u16; 8], u32); 7] = [
    ([0x2400, 0xcb00, 0, 0, 0, 0, 0, 0], 32),
    ([0x2606, 0x4700, 0, 0, 0, 0, 0, 0], 32),
    ([0x2803, 0xf800, 0, 0, 0, 0, 0, 0], 32),
    ([0x2405, 0xb500, 0, 0, 0, 0, 0, 0], 32),
    ([0x2405, 0x8100, 0, 0, 0, 0, 0, 0], 32),
    ([0x2a06, 0x98c0, 0, 0, 0, 0, 0, 0], 29),
    ([0x2c0f, 0xf248, 0, 0, 0, 0, 0, 0], 32),
];

#[inline]
fn ipv4_in_cidr(ip: Ipv4Addr, net: [u8; 4], prefix_len: u32) -> bool {
    let mask = if prefix_len == 0 {
        0u32
    } else {
        !0u32 << (32 - prefix_len)
    };
    (u32::from(ip) & mask) == (u32::from(Ipv4Addr::from(net)) & mask)
}

#[inline]
fn ipv6_in_cidr(ip: Ipv6Addr, net: [u16; 8], prefix_len: u32) -> bool {
    let mask = if prefix_len == 0 {
        0u128
    } else {
        !0u128 << (128 - prefix_len)
    };
    let net_v6 = Ipv6Addr::new(
        net[0], net[1], net[2], net[3], net[4], net[5], net[6], net[7],
    );
    (u128::from(ip) & mask) == (u128::from(net_v6) & mask)
}

/// Returns `true` iff `ip` falls within one of Cloudflare's official published IPv4 or IPv6 CIDRs
/// (including IPv4-mapped IPv6 addresses like `::ffff:104.16.0.1`).
pub fn is_cloudflare_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => CLOUDFLARE_IPV4_CIDRS
            .iter()
            .any(|&(net, prefix)| ipv4_in_cidr(v4, net, prefix)),
        IpAddr::V6(v6) => {
            if let Some(v4) = v6.to_ipv4_mapped() {
                CLOUDFLARE_IPV4_CIDRS
                    .iter()
                    .any(|&(net, prefix)| ipv4_in_cidr(v4, net, prefix))
            } else {
                CLOUDFLARE_IPV6_CIDRS
                    .iter()
                    .any(|&(net, prefix)| ipv6_in_cidr(v6, net, prefix))
            }
        }
    }
}

/// Single authoritative per-IP token-bucket rate limiter for all HTTP routes.
///
/// Strictly validates trusted proxy origin (`is_cloudflare_ip` / local Unix or loopback Caddy
/// proxy) before ever consulting `CF-Connecting-IP`, and NEVER exempts a request based on a
/// spoofable forwarding header claiming `127.0.0.1` or `::1`.
pub struct IpTokenBucketLimiter {
    rps: f64,
    burst: f64,
    buckets: parking_lot::Mutex<HashMap<IpAddr, TokenBucketState>>,
}

impl IpTokenBucketLimiter {
    /// Creates a token-bucket rate limiter from `BLOOD_RPC_RATE_LIMIT_RPS` (default 500 RPS,
    /// burst 1000, optional `BLOOD_RPC_RATE_LIMIT_BURST` override).
    pub fn from_env() -> Self {
        let rps = std::env::var("BLOOD_RPC_RATE_LIMIT_RPS")
            .ok()
            .and_then(|v| v.trim().parse::<f64>().ok())
            .filter(|v| v.is_finite() && *v > 0.0)
            .unwrap_or(DEFAULT_RPC_RATE_LIMIT_RPS);
        let burst = std::env::var("BLOOD_RPC_RATE_LIMIT_BURST")
            .ok()
            .and_then(|v| v.trim().parse::<f64>().ok())
            .filter(|v| v.is_finite() && *v >= 1.0)
            .unwrap_or(rps * 2.0);
        Self::new(rps, burst)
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

    /// Checks and consumes one token for `identity` at `now`.
    /// Exempts ONLY when `identity.exempt_loopback` is `true` (direct localhost with NO proxy headers).
    pub fn check_identity(&self, identity: RateLimitIdentity, now: Instant) -> bool {
        if identity.exempt_loopback {
            return true;
        }
        self.consume_bucket(identity.client_ip, 1.0, now)
    }

    /// Checks and consumes one token for direct `ip` at `now`. Direct loopback IPs are exempt.
    pub fn check_ip(&self, ip: IpAddr, now: Instant) -> bool {
        if ip.is_loopback() {
            return true;
        }
        self.consume_bucket(ip, 1.0, now)
    }

    /// Takes so many tokens of `ip`, or none if it does not have them.
    fn consume_bucket(&self, ip: IpAddr, tokens: f64, now: Instant) -> bool {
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
        if bucket.tokens >= tokens {
            bucket.tokens -= tokens;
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

fn parse_all_xff_ips(headers: &HeaderMap) -> Vec<IpAddr> {
    let mut out = Vec::new();
    for val in headers.get_all("x-forwarded-for") {
        if let Ok(s) = val.to_str() {
            for part in s.split(',') {
                if let Some(ip) = parse_ip_header_token(part) {
                    out.push(ip);
                }
            }
        }
    }
    out
}

/// Resolves the effective client IP and loopback-exemption flag with strict anti-spoofing rules:
///
/// 1. Direct TCP peer that is NOT loopback:
///    - NEVER exempt (`exempt_loopback = false`).
///    - If peer IP is an official Cloudflare CIDR (`is_cloudflare_ip`), trusts `CF-Connecting-IP`
///      (falling back to rightmost non-Cloudflare XFF IP, then peer IP).
///    - Otherwise ignores ALL forwarding headers (`CF-Connecting-IP`, `X-Forwarded-For`,
///      `X-Real-IP`, `X-Blood-Real-Peer`) and keys strictly on the TCP socket peer IP.
/// 2. Local Unix socket (`is_unix_peer`) or loopback TCP proxy (`127.0.0.1` / `::1`):
///    - Genuine direct localhost requests (loopback TCP with ZERO forwarding headers) get
///      `exempt_loopback = true`.
///    - Any request carrying ANY forwarding header (`CF-Connecting-IP`, `X-Forwarded-For`,
///      `X-Real-IP`, `X-Blood-Real-Peer`) ALWAYS has `exempt_loopback = false` (even if a header
///      claims `127.0.0.1` or `::1`!).
///    - Reads the immediate remote peer observed by Caddy from `X-Blood-Real-Peer` or the last
///      (rightmost) hop of `X-Forwarded-For` (or `X-Real-IP`).
///    - Trusts `CF-Connecting-IP` ONLY when that immediate Caddy peer is an official Cloudflare IP!
///      If Caddy forwarded a direct non-Cloudflare public client, `CF-Connecting-IP` is IGNORED and
///      rate limiting keys strictly on Caddy's real remote peer IP.
pub fn resolve_rate_limit_identity(
    headers: &HeaderMap,
    peer: Option<SocketAddr>,
    is_unix_peer: bool,
) -> RateLimitIdentity {
    let has_proxy_header = headers.contains_key("cf-connecting-ip")
        || headers.contains_key("x-forwarded-for")
        || headers.contains_key("x-real-ip")
        || headers.contains_key("x-blood-real-peer");

    let cf_ip = headers
        .get("cf-connecting-ip")
        .and_then(|v| v.to_str().ok())
        .and_then(parse_ip_header_token);
    let xff_ips = parse_all_xff_ips(headers);

    // Case 1: Direct non-loopback TCP connection.
    if let Some(addr) = peer {
        let peer_ip = addr.ip();
        if !peer_ip.is_loopback() {
            if is_cloudflare_ip(peer_ip) {
                let effective = cf_ip
                    .or_else(|| xff_ips.iter().rev().copied().find(|&ip| !is_cloudflare_ip(ip)))
                    .or_else(|| xff_ips.first().copied())
                    .unwrap_or(peer_ip);
                return RateLimitIdentity {
                    client_ip: effective,
                    exempt_loopback: false,
                };
            }
            // Untrusted public / LAN peer: ignore ALL client-supplied forwarding headers!
            return RateLimitIdentity {
                client_ip: peer_ip,
                exempt_loopback: false,
            };
        }
    }

    // Case 2: Trusted local proxy (Unix domain socket or loopback TCP) or direct localhost.
    let local_ip = peer
        .map(|a| a.ip())
        .unwrap_or(IpAddr::V4(Ipv4Addr::LOCALHOST));

    if !has_proxy_header {
        // Direct localhost TCP request (or in-process test without ConnectInfo) with zero proxy
        // headers -> exempt; Unix socket with missing proxy headers is NOT exempt (fail closed).
        return RateLimitIdentity {
            client_ip: local_ip,
            exempt_loopback: !is_unix_peer,
        };
    }

    // Any request with forwarding headers is NEVER loopback-exempt!
    let real_peer_hdr = headers
        .get("x-blood-real-peer")
        .and_then(|v| v.to_str().ok())
        .and_then(parse_ip_header_token);
    let x_real_ip_hdr = headers
        .get("x-real-ip")
        .and_then(|v| v.to_str().ok())
        .and_then(parse_ip_header_token);

    // Caddy sets `X-Blood-Real-Peer` or appends the immediate remote peer as the rightmost XFF hop.
    let upstream_hop = real_peer_hdr
        .or_else(|| xff_ips.last().copied())
        .or(x_real_ip_hdr);

    if let Some(hop_ip) = upstream_hop {
        if is_cloudflare_ip(hop_ip) {
            let effective = cf_ip
                .or_else(|| xff_ips.iter().rev().copied().find(|&ip| !is_cloudflare_ip(ip)))
                .or_else(|| xff_ips.first().copied())
                .unwrap_or(hop_ip);
            return RateLimitIdentity {
                client_ip: effective,
                exempt_loopback: false,
            };
        }
        // Direct non-Cloudflare client hit Caddy: IGNORE spoofed CF-Connecting-IP and charge `hop_ip`!
        return RateLimitIdentity {
            client_ip: hop_ip,
            exempt_loopback: false,
        };
    }

    // Forwarding header present (e.g. bare spoofed `CF-Connecting-IP`) with NO trusted peer hop:
    // IGNORE `CF-Connecting-IP` and charge the local peer bucket without loopback exemption!
    RateLimitIdentity {
        client_ip: local_ip,
        exempt_loopback: false,
    }
}

/// Extracts the effective client IP for rate limiting using [`resolve_rate_limit_identity`].
pub fn extract_rate_limit_ip(headers: &HeaderMap, peer: Option<SocketAddr>) -> IpAddr {
    resolve_rate_limit_identity(headers, peer, false).client_ip
}

/// The caller is a process on this machine, or our site: it knows the send key.
#[derive(Clone, Copy)]
struct Ours;

pub(crate) const TOO_FAST_MSG: &str = "Rate limit exceeded. Slow down and retry.";

/// How many questions a caller may still ask. The router counts one for each request. What comes on top, in a batch
/// or over a socket, is taken here.
#[derive(Clone)]
pub struct Allowance {
    address: IpAddr,
    /// Nobody counts what `Ours` ask.
    counted_by: Option<Arc<IpTokenBucketLimiter>>,
}

impl Allowance {
    pub fn unlimited(address: IpAddr) -> Self {
        Self { address, counted_by: None }
    }

    pub fn address(&self) -> IpAddr {
        self.address
    }

    /// The address, if somebody counts what comes from there.
    pub fn counted_address(&self) -> Option<IpAddr> {
        self.counted_by.as_ref().map(|_| self.address)
    }

    /// Takes so many questions, or none if there are not so many left.
    pub fn take(&self, questions: usize) -> bool {
        self.counted_by
            .as_ref()
            .map_or(true, |limiter| limiter.consume_bucket(self.address, questions as f64, Instant::now()))
    }
}

pub(crate) fn too_many_questions() -> Response {
    let body = serde_json::json!({
        "jsonrpc": "2.0",
        "id": Value::Null,
        "error": { "code": -32005, "message": TOO_FAST_MSG }
    });
    let mut resp = cors_json_response(StatusCode::TOO_MANY_REQUESTS, "no-store", None, body.to_string());
    resp.headers_mut().insert(HeaderName::from_static("retry-after"), HeaderValue::from_static("1"));
    resp
}

async fn rate_limit_middleware(
    State((limiter, send_key)): State<(Arc<IpTokenBucketLimiter>, Arc<str>)>,
    mut req: Request<axum::body::Body>,
    next: Next,
) -> Response {
    let peer = req
        .extensions()
        .get::<ConnectInfo<SocketAddr>>()
        .map(|ci| ci.0);
    let is_unix_peer = req.extensions().get::<TrustedUnixPeer>().is_some();
    let identity = resolve_rate_limit_identity(req.headers(), peer, is_unix_peer);
    let has_key = !send_key.is_empty() && verify_send_key(req.headers(), &send_key).is_ok();
    let mut allowance = Allowance::unlimited(identity.client_ip);
    if identity.exempt_loopback || has_key {
        req.extensions_mut().insert(Ours);
    } else if limiter.check_identity(identity, Instant::now()) {
        allowance.counted_by = Some(limiter);
    } else {
        return too_many_questions();
    }
    req.extensions_mut().insert(allowance);
    req.extensions_mut().insert(identity);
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

    let send_key: Arc<str> = state.send_key.as_str().into();
    let seed_route = post(handle_seed).layer(DefaultBodyLimit::max(SEED_BODY_LIMIT));
    let accounts_route =
        post(handle_post_accounts).layer(DefaultBodyLimit::max(ACCOUNTS_BODY_LIMIT));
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
        .route("/state/accounts", accounts_route)
        .route("/state/tokens/:owner", get(handle_get_tokens))
        .route("/state/holders/:mint", get(handle_get_holders))
        .route("/state/signatures/:address", get(handle_get_signatures))
        .route("/state/address/:address", get(handle_get_address))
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
        .layer(middleware::from_fn_with_state((limiter, send_key), rate_limit_middleware))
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
    reason: Option<String>,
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
            reason: p.reason,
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
    /// At which slot all accounts are right, and how the loop that takes in newer snapshots is doing.
    heal: HealStatus,
    /// How many of the last transactions have balances.
    effects: LastWindow,
}

impl HealthResponse {
    fn from_stats(s: StateStats, ws: WsStats, heal: HealStatus, effects: LastWindow) -> Self {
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
            heal,
            effects,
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
    /// The slot of the value. With `exact` it is the newest one at which the value is known to be right.
    slot: u64,
    /// Without it `account: null` says nothing.
    known: bool,
    /// Exact at the newest recorded block.
    sure: bool,
    /// A block after the exact slot could have written the account.
    stale: bool,
    exact: bool,
    /// From a full snapshot that is not in completely, so a newer version may still come.
    partial: bool,
    changed_slot: Option<u64>,
    account: Option<AccountDataResponse>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct AccountsBatchResponse {
    /// The newest recorded block.
    slot: u64,
    exact_slot: u64,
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
    /// The amount for the eye. A mint can say that its amounts are multiplied, or that they grow with interest.
    /// `None` if it is not known what the mint says at `slot`.
    ui_amount_string: Option<String>,
    /// Whether the account is known exactly as it was at `slot`.
    exact: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct TokensResponse {
    /// The list is the one of this slot.
    slot: u64,
    exact_slot: u64,
    /// The newest recorded block.
    tip: u64,
    /// False if token accounts may be missing: while the full snapshot is loading, or beyond `limit`.
    complete: bool,
    /// How many there are. `None` if they are too many to look for the richest, then none is listed.
    total: Option<usize>,
    /// The ones with the most in them come first.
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
    exec_verified: bool,
    status: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    err: Option<Value>,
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
struct AddressResponse {
    slot: u64,
    address: String,
    account: AccountLookupResponse,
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
    exec_verified: bool,
    status: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    err: Option<Value>,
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
    exec_verified: bool,
    status: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    err: Option<Value>,
    raw_base64: String,
    signers: Vec<String>,
    programs: Vec<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct BlockTxSummaryResponse {
    signature: String,
    exec_verified: bool,
    status: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    err: Option<Value>,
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
    transactions: Vec<BlockTxSummaryResponse>,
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

#[inline]
fn tx_exec_status(exec_verified: bool, err: Option<&str>) -> &'static str {
    if !exec_verified {
        "unknown"
    } else if err.is_none() {
        "ok"
    } else {
        "failed"
    }
}

#[inline]
fn tx_exec_err_json(exec_verified: bool, err: Option<String>) -> Option<Value> {
    if !exec_verified {
        None
    } else {
        Some(err_option_to_json(err))
    }
}

/// What we know about one account of `read`, see [`AccountLookupResponse`].
fn account_lookup(read: &ExactBatch, account: ExactAccount) -> AccountLookupResponse {
    let row = account.row.as_deref();
    AccountLookupResponse {
        slot: match row {
            Some(row) if !account.exact => row.slot,
            _ => account.slot,
        },
        known: account.known,
        // Without all the blocks up to the newest one nobody knows what they have written.
        sure: account.exact && !account.touched && read.contiguous >= read.tip,
        stale: account.touched,
        exact: account.exact,
        partial: account.partial,
        changed_slot: account.changed_slot,
        account: row.map(|row| AccountDataResponse {
            lamports: row.lamports,
            owner: encode_pubkey(&row.owner),
            executable: row.executable,
            space: row.data.len(),
            data_base64: base64::engine::general_purpose::STANDARD.encode(&row.data),
        }),
    }
}

fn read_one_account(db: &StateDb, key: &[u8; 32]) -> anyhow::Result<AccountLookupResponse> {
    let mut read = db.read_exact(std::slice::from_ref(key))?;
    let account = read.accounts.remove(0);
    Ok(account_lookup(&read, account))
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
    allowance: Option<Extension<Allowance>>,
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    query: Query<RpcGetQuery>,
) -> Response {
    if let Some(ws) = ws {
        return ws_endpoint(ws, allowance, State(state), headers).await;
    }
    let caller = allowance.map(|Extension(allowance)| allowance.address());
    crate::rpc::programs::asked_by(caller, handle_rpc_get(State(state), headers, query)).await
}

async fn ws_endpoint(
    ws: WebSocketUpgrade,
    allowance: Option<Extension<Allowance>>,
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
) -> Response {
    let allowance = allowance.map_or_else(
        || Allowance::unlimited(extract_rate_limit_ip(&headers, None)),
        |Extension(allowance)| allowance,
    );
    crate::ws::handle_ws_upgrade(
        ws,
        Arc::clone(&state.hub),
        Arc::clone(&state.db),
        Arc::clone(&state.rpc),
        allowance,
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

fn stamp_tx_object_exec_status(
    obj: &mut serde_json::Map<String, Value>,
    db_override: Option<(bool, bool)>,
) {
    let (exec_verified, failed) = if let Some(meta) = obj.get("meta") {
        if let Some(meta_obj) = meta.as_object() {
            let has_err = meta_obj.get("err").is_some_and(|e| !e.is_null());
            (true, has_err)
        } else {
            (false, false)
        }
    } else if let Some(explicit) = obj.get("execVerified").and_then(Value::as_bool) {
        let has_err = obj.get("err").is_some_and(|e| !e.is_null());
        (explicit, explicit && has_err)
    } else if let Some((ver, fail)) = db_override {
        (ver, ver && fail)
    } else {
        (false, false)
    };

    obj.insert("execVerified".to_string(), Value::Bool(exec_verified));
    obj.insert(
        "status".to_string(),
        Value::String(
            if !exec_verified {
                "unknown"
            } else if failed {
                "failed"
            } else {
                "ok"
            }
            .to_string(),
        ),
    );
    if !exec_verified {
        if obj.get("ok") == Some(&Value::Bool(true)) {
            obj.remove("ok");
        }
        if obj.get("err") == Some(&Value::Null) {
            obj.remove("err");
        }
    }
}

async fn enrich_v1_json_response<F>(resp: Response, transform: F) -> Response
where
    F: FnOnce(&mut Value),
{
    if resp.status() != StatusCode::OK {
        return resp;
    }
    let (mut parts, body) = resp.into_parts();
    let is_zstd = parts
        .headers
        .get(axum::http::header::CONTENT_ENCODING)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|enc| enc.eq_ignore_ascii_case("zstd"));

    let Ok(bytes) = axum::body::to_bytes(body, 32 * 1024 * 1024).await else {
        return StatusCode::INTERNAL_SERVER_ERROR.into_response();
    };
    let raw_json = if is_zstd {
        match zstd::decode_all(bytes.as_ref()) {
            Ok(decoded) => decoded,
            Err(_) => {
                return axum::http::Response::from_parts(parts, axum::body::Body::from(bytes));
            }
        }
    } else {
        bytes.to_vec()
    };

    let Ok(mut val) = serde_json::from_slice::<Value>(&raw_json) else {
        return axum::http::Response::from_parts(parts, axum::body::Body::from(bytes));
    };
    transform(&mut val);
    let Ok(mut out_bytes) = serde_json::to_vec(&val) else {
        return axum::http::Response::from_parts(parts, axum::body::Body::from(bytes));
    };
    if is_zstd {
        match zstd::encode_all(out_bytes.as_slice(), 3) {
            Ok(comp) => out_bytes = comp,
            Err(_) => {
                parts.headers.remove(axum::http::header::CONTENT_ENCODING);
            }
        }
    }
    parts.headers.remove(axum::http::header::CONTENT_LENGTH);
    axum::http::Response::from_parts(parts, axum::body::Body::from(out_bytes))
}

async fn handle_v1_overview(State(state): State<Arc<AppState>>, headers: HeaderMap) -> Response {
    let resp = state.rpc.handle_v1_overview(&headers).await;
    let db = Arc::clone(&state.db);
    enrich_v1_json_response(resp, move |val| {
        let Some(root) = val.as_object_mut() else {
            return;
        };
        for field in ["txs", "transactions"] {
            if let Some(arr) = root.get_mut(field).and_then(Value::as_array_mut) {
                for item in arr.iter_mut() {
                    if let Some(obj) = item.as_object_mut() {
                        let db_override = obj
                            .get("signature")
                            .and_then(Value::as_str)
                            .and_then(decode_signature)
                            .and_then(|sig| db.get_tx(&sig).ok().flatten())
                            .map(|tx| (tx.exec_verified, tx.err.is_some()));
                        stamp_tx_object_exec_status(obj, db_override);
                    }
                }
            }
        }
    })
    .await
}

async fn handle_v1_tx(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(sig): Path<String>,
    Query(q): Query<V1TxQuery>,
) -> Response {
    let resp = state
        .rpc
        .handle_v1_tx(&headers, &sig, q.encoding.as_deref())
        .await;
    enrich_v1_json_response(resp, |val| {
        if let Some(obj) = val.as_object_mut() {
            stamp_tx_object_exec_status(obj, None);
        }
    })
    .await
}

async fn handle_v1_block(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(slot): Path<String>,
    Query(q): Query<V1BlockQuery>,
) -> Response {
    let resp = state
        .rpc
        .handle_v1_block(&headers, &slot, q.transaction_details.as_deref())
        .await;
    enrich_v1_json_response(resp, |val| {
        if let Some(txs) = val
            .as_object_mut()
            .and_then(|obj| obj.get_mut("transactions"))
            .and_then(Value::as_array_mut)
        {
            for item in txs.iter_mut() {
                if let Some(obj) = item.as_object_mut() {
                    stamp_tx_object_exec_status(obj, None);
                }
            }
        }
    })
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
    let db = Arc::clone(&state.db);
    let known = tokio::task::spawn_blocking(move || {
        EpochValidators::read(&db, current_epoch, active_bls).ok().flatten()
    })
    .await
    .ok()
    .flatten();
    let bls = known.as_ref().and_then(|known| known.bls.as_ref());
    let root = known.as_ref().and_then(EpochValidators::bls_root);
    let push_stats = state.schedule.bls_push_stats();

    let payload = serde_json::json!({
        "ok": true,
        "slot": head,
        "epoch": current_epoch,
        "epochValidatorSetRoot": root.map(|root| encode_pubkey(&root)),
        "epochValidatorSetRootHex": root.map(|root| encode_hex(&root)),
        "totalValidators": known.as_ref().map(|known| known.stakes.len()),
        "blsValidatorCount": bls.map(|set| set.validators.len()),
        "totalStakeLamports": known.as_ref().map(EpochValidators::total_stake),
        "blsStakeLamports": bls.map(|set| set.bls_stake),
        "blsStakeCoverageBps": known.as_ref().and_then(EpochValidators::bls_stake_bps),
        "ordering": "SIMD-0357 (stake DESC, bls_pubkey ASC)",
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

/// `GET /v1/proof/epoch` (& `/state/v1/proof/epoch`) — every validator of an epoch with its stake and node
/// identity, to pin the leader of a block proof with, and the key that signs our receipts.
async fn handle_v1_proof_epoch(
    State(state): State<Arc<AppState>>,
    Query(q): Query<ProofEpochQuery>,
) -> Response {
    match state.rpc.epoch_validators(q.epoch, q.limit).await {
        Ok(val) => cors_json_response(
            StatusCode::OK,
            "public, max-age=5, stale-while-revalidate=30",
            None,
            val.to_string(),
        ),
        Err(err) => cors_json_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "no-store",
            None,
            serde_json::json!({ "ok": false, "error": format!("epoch validators failed: {err:#}") })
                .to_string(),
        ),
    }
}

/// A proof never changes, so it can be kept. That there is none (yet) must not be.
fn block_proof_response(proof: Result<Value, NoProof>, cache_control: &'static str) -> Response {
    let why = match proof {
        Ok(proof) => {
            return cors_proof_json_response(
                StatusCode::OK,
                cache_control,
                Some(PROOF_TIER_L1),
                proof,
            )
        }
        Err(why) => why,
    };
    let mut body = why.data();
    body["ok"] = Value::Bool(false);
    body["error"] = Value::String(why.message());
    let mut resp = cors_json_response(StatusCode::NOT_FOUND, "no-store", None, body.to_string());
    if let Some(ms) = why.retry_ms {
        resp.headers_mut().insert(
            axum::http::header::RETRY_AFTER,
            axum::http::HeaderValue::from(ms.div_ceil(1_000)),
        );
    }
    resp
}

/// `GET /v1/proof/block/:slot` (& `/state/v1/proof/block/:slot`) — Tier-1 `L1_CRYPTOGRAPHIC_PROOF`
/// from `CF_PROOFS`. `:slot = "latest"` is the newest block whose proof can be checked, a slot whose proof
/// is not (or no longer) here is a 404.
async fn handle_v1_proof_block(
    State(state): State<Arc<AppState>>,
    Path(slot_str): Path<String>,
) -> Response {
    let text = slot_str.trim();
    let slot = match text.parse::<u64>() {
        Ok(slot) => Some(slot),
        Err(_) if text.eq_ignore_ascii_case("latest") => None,
        Err(_) => {
            return cors_json_response(
                StatusCode::BAD_REQUEST,
                "no-store",
                None,
                serde_json::json!({ "ok": false, "error": "invalid slot number" }).to_string(),
            );
        }
    };
    let db = Arc::clone(&state.db);
    let bls = state.schedule.active_bls_set();

    match tokio::task::spawn_blocking(move || match slot {
        Some(slot) => prove_block(&db, slot, "block", bls.as_ref(), None),
        None => prove_newest_block(&db, "block", bls.as_ref()),
    })
    .await
    {
        Ok(proof) => block_proof_response(
            proof,
            if slot.is_some() {
                "public, max-age=60, s-maxage=86400, immutable"
            } else {
                "public, max-age=1, stale-while-revalidate=3"
            },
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
/// anchored to `tx.slot`, or 404 like the block route.
async fn handle_v1_proof_tx(
    State(state): State<Arc<AppState>>,
    Path(sig_str): Path<String>,
) -> Response {
    let Some(sig) = decode_signature(sig_str.trim()) else {
        return cors_json_response(
            StatusCode::BAD_REQUEST,
            "no-store",
            None,
            serde_json::json!({ "ok": false, "error": "invalid transaction signature" }).to_string(),
        );
    };
    let db = Arc::clone(&state.db);
    let bls = state.schedule.active_bls_set();

    match tokio::task::spawn_blocking(move || {
        let tx = db.get_tx(&sig).ok().flatten()?;
        Some(prove_block(&db, tx.slot, "tx", bls.as_ref(), Some(&tx)))
    })
    .await
    {
        Ok(Some(proof)) => {
            block_proof_response(proof, "public, max-age=60, s-maxage=86400, immutable")
        }
        Ok(None) => cors_json_response(
            StatusCode::NOT_FOUND,
            "no-store",
            None,
            serde_json::json!({ "ok": false, "error": "transaction not found" }).to_string(),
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
    match state.rpc.account_receipt(pk).await {
        Ok(val) => {
            cors_proof_json_response(StatusCode::OK, "no-store", Some(PROOF_TIER_ATTESTATION), val)
        }
        Err(why) => {
            let mut body = serde_json::json!({ "ok": false, "error": why.message() });
            if let (Some(body), Some(Value::Object(data))) = (body.as_object_mut(), why.data()) {
                body.extend(data);
            }
            cors_json_response(StatusCode::SERVICE_UNAVAILABLE, "no-store", None, body.to_string())
        }
    }
}

/// `GET /v1/zk/status` (& `/state/v1/zk/status`): the roots of Light's trees out of its own accounts, and what came by.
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
    /// The slot at which all accounts of the run are right that the caller has not brought along. `None` if there is
    /// no such slot.
    accounts_slot: Option<u64>,
    accounts_loaded: usize,
    program_data_loaded: usize,
    alt_tables_loaded: usize,
    original_status_verified: Option<bool>,
    original_err: Option<Value>,
    stdin_json: Vec<u8>,
}

#[derive(Debug)]
struct TracePrepareError {
    status: StatusCode,
    code: Option<&'static str>,
    state_mode: Option<&'static str>,
    error: String,
}

impl TracePrepareError {
    fn simple(status: StatusCode, error: impl Into<String>) -> Self {
        Self {
            status,
            code: None,
            state_mode: None,
            error: error.into(),
        }
    }

    fn prestate_unavailable() -> Self {
        Self {
            status: StatusCode::UNPROCESSABLE_ENTITY,
            code: Some("PRESTATE_UNAVAILABLE"),
            state_mode: Some("unavailable"),
            error: "Historical pre-state for this slot is outside the 256-slot undo window; refusing inaccurate tip-state replay."
                .to_string(),
        }
    }

    fn into_response(self) -> Response {
        let mut body = serde_json::Map::new();
        body.insert("ok".to_string(), Value::Bool(false));
        if let Some(code) = self.code {
            body.insert("code".to_string(), Value::String(code.to_string()));
        }
        if let Some(mode) = self.state_mode {
            body.insert("stateMode".to_string(), Value::String(mode.to_string()));
        }
        body.insert("error".to_string(), Value::String(self.error));
        cors_json_response(self.status, "no-store", None, Value::Object(body).to_string())
    }
}

/// The accounts for a run, and the slot at which all of them are right. Without such a slot, as they are stored.
fn accounts_for_trace(
    db: &StateDb,
    keys: &[[u8; 32]],
) -> Result<(Option<u64>, Vec<Option<Arc<StoredAccount>>>), TracePrepareError> {
    let failed = |why| {
        let why = format!("StateDb multi_get error: {why}");
        TracePrepareError::simple(StatusCode::INTERNAL_SERVER_ERROR, why)
    };
    match exact::read_accounts(db, keys, ReadAt::default()) {
        Ok(read) => Ok((Some(read.slot), read.rows)),
        Err(NotExact::Failed(why)) => Err(failed(why)),
        Err(_) => {
            let rows = db.multi_get_accounts_arc(keys).map_err(|e| failed(e.to_string()))?;
            Ok((None, rows))
        }
    }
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
) -> Result<PreparedTraceInput, TracePrepareError> {
    let parsed = parse_transaction(&raw_tx, db).ok_or_else(|| {
        TracePrepareError::simple(
            StatusCode::BAD_REQUEST,
            "failed to parse Solana wire transaction",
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
    // What the caller brings along himself need not be known here.
    fallback_keys.retain(|key| !overrides.iter().any(|(own, _)| own == key));

    let mut accounts_slot = None;
    if !fallback_keys.is_empty() {
        let (slot, loaded_primary) = accounts_for_trace(db, &fallback_keys)?;
        accounts_slot = slot;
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

    for (_, own) in &overrides {
        let of_own = parse_upgradeable_programdata_address(own);
        programdata_keys.extend(of_own.filter(|key| !seen.contains(key) && programdata_seen.insert(*key)));
    }
    programdata_keys.retain(|key| !overrides.iter().any(|(own, _)| own == key));

    // 3. Batch-load BPFLoaderUpgradeable ProgramData ELF accounts straight from local RocksDB (0 RPC!),
    //    also checking pre-state undo ring first for historical traces.
    let mut program_data_loaded = 0usize;
    let mut restored_pd_from_prestate: HashSet<[u8; 32]> = HashSet::new();
    let all_programdata_keys = programdata_keys.clone();
    if !programdata_keys.is_empty() {
        let mut pd_fallback: Vec<[u8; 32]> = Vec::new();
        if is_historical_from_db {
            for &pd_key in &programdata_keys {
                if let Some(maybe_pre_pd) = db.get_account_prestate_at_slot(&pd_key, slot) {
                    restored_pd_from_prestate.insert(pd_key);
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
            // The others once more, so that all of them belong to one slot.
            let count = fallback_keys.len();
            fallback_keys.extend(pd_fallback);
            let (slot, rows) = accounts_for_trace(db, &fallback_keys)?;
            accounts_slot = slot;
            for (i, (key, row)) in fallback_keys.iter().zip(rows).enumerate() {
                match row {
                    Some(row) => _ = account_map.insert(*key, (*row).clone()),
                    None => _ = account_map.remove(key),
                }
                program_data_loaded += usize::from(i >= count && account_map.contains_key(key));
            }
        }
    }

    // 4. Apply any caller-supplied account overrides (POST /v1/trace/replay).
    let has_overrides = !overrides.is_empty();
    for (k, acct) in overrides {
        account_map.insert(k, acct);
    }

    // 5. Strict historical pre-state honesty:
    //    For historical txs (`is_historical_from_db && !has_overrides`), verify that all touched
    //    non-sysvar accounts (and ProgramData ELFs) were either restored from the 256-slot
    //    Pre-State Undo Ring or provably unchanged since before `slot` (`a.slot < slot`).
    //    When pre-state is unavailable, REFUSE inaccurate tip-state replay with HTTP 422
    //    `PRESTATE_UNAVAILABLE` unless the caller explicitly requested `stateMode: "tip_replay"`
    //    on `POST /v1/trace/replay`.
    let mut saw_touched = false;
    let mut all_prestate_found = !restored_from_prestate.is_empty();
    if all_prestate_found {
        for k in &keys {
            if sysvar_set.contains(k)
                || *k == SYSTEM_PROGRAM_ID
                || *k == crate::solana::BPF_LOADER_UPGRADEABLE
                || *k == crate::types::ALT_PROGRAM_ID
                || *k == crate::types::COMPUTE_BUDGET_PROGRAM_ID
                || *k == crate::types::VOTE_PROGRAM_ID
                || *k == crate::db::STAKE_PROGRAM_ID
            {
                continue;
            }
            saw_touched = true;
            if restored_from_prestate.contains(k) {
                continue;
            }
            if !account_map.get(k).is_some_and(|a| a.slot < slot) {
                all_prestate_found = false;
                break;
            }
        }
        if all_prestate_found {
            for pd_k in &all_programdata_keys {
                if restored_pd_from_prestate.contains(pd_k) {
                    continue;
                }
                if !account_map.get(pd_k).is_some_and(|a| a.slot < slot) {
                    all_prestate_found = false;
                    break;
                }
            }
        }
    }
    let all_prestate_found = saw_touched && all_prestate_found;

    let state_mode: &'static str = match explicit_state_mode {
        Some("tip_replay") => "tip_replay",
        Some("pre_state") => {
            if is_historical_from_db && !has_overrides && !all_prestate_found {
                return Err(TracePrepareError::prestate_unavailable());
            }
            "pre_state"
        }
        _ if has_overrides => "pre_state",
        // Only if we know all accounts as they are now is that the state before this transaction.
        _ if !is_historical_from_db && accounts_slot.is_some() => "pre_state",
        _ if !is_historical_from_db => "tip_replay",
        _ => {
            if all_prestate_found {
                "pre_state"
            } else {
                return Err(TracePrepareError::prestate_unavailable());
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
            return Err(TracePrepareError::simple(
                StatusCode::PAYLOAD_TOO_LARGE,
                "referenced accounts + ProgramData ELFs exceed 32 MiB trace cap",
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
        TracePrepareError::simple(
            StatusCode::INTERNAL_SERVER_ERROR,
            format!("failed to encode trace request JSON: {e}"),
        )
    })?;

    Ok(PreparedTraceInput {
        slot,
        signature,
        state_mode,
        accounts_slot: accounts_slot.filter(|_| restored_from_prestate.is_empty()),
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

    // 1. Bounded wait queue admission check (`max_concurrency + max_queue_depth` total permits).
    let Ok(_queue_permit) = Arc::clone(&state.trace.trace_queue_sem).try_acquire_owned() else {
        let slot_physics = slot_physics_fut.await;
        return cors_json_response(
            StatusCode::TOO_MANY_REQUESTS,
            "no-store",
            None,
            serde_json::json!({
                "ok": false,
                "error": format!(
                    "svm trace queue full (max {} in-flight, {} queued)",
                    state.trace.max_concurrency, state.trace.max_queue_depth
                ),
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

    // 2. Async FIFO wait for an execution permit up to `queue_wait_timeout` (default 15s).
    let _permit = match tokio::time::timeout(
        state.trace.queue_wait_timeout,
        Arc::clone(&state.trace.trace_sem).acquire_owned(),
    )
    .await
    {
        Ok(Ok(permit)) => permit,
        Ok(Err(_)) => {
            let slot_physics = slot_physics_fut.await;
            return cors_json_response(
                StatusCode::SERVICE_UNAVAILABLE,
                "no-store",
                None,
                serde_json::json!({
                    "ok": false,
                    "error": "svm trace scheduler unavailable",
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
        Err(_) => {
            let slot_physics = slot_physics_fut.await;
            return cors_json_response(
                StatusCode::TOO_MANY_REQUESTS,
                "no-store",
                None,
                serde_json::json!({
                    "ok": false,
                    "error": format!(
                        "svm trace wait queue timed out after {}ms",
                        state.trace.queue_wait_timeout.as_millis()
                    ),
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
                    "accountsSlot".to_string(),
                    prepared.accounts_slot.map_or(Value::Null, Value::from),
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
            .map_err(|e| {
                TracePrepareError::simple(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    format!("StateDb error: {e}"),
                )
            })?
            .ok_or_else(|| {
                TracePrepareError::simple(
                    StatusCode::NOT_FOUND,
                    "transaction not found in local StateDb",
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
            tx_exec_err_json(tx.exec_verified, tx.err),
        )
    })
    .await;

    let prepared = match prep_res {
        Ok(Ok(p)) => p,
        Ok(Err(err)) => return err.into_response(),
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
                .map_err(|e| {
                    TracePrepareError::simple(
                        StatusCode::INTERNAL_SERVER_ERROR,
                        format!("StateDb error: {e}"),
                    )
                })?
                .ok_or_else(|| {
                    TracePrepareError::simple(
                        StatusCode::NOT_FOUND,
                        "transaction not found in local StateDb",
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
                tx_exec_err_json(tx.exec_verified, tx.err),
            )
        }
    })
    .await;

    let prepared = match prep_res {
        Ok(Ok(p)) => p,
        Ok(Err(err)) => return err.into_response(),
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
    let numbers = move || (db.stats(progress), db.heal_status(), db.last_window());
    let (stats, heal, effects) = tokio::task::spawn_blocking(numbers)
        .await
        .map_err(|e| error_response(StatusCode::INTERNAL_SERVER_ERROR, format!("task error: {e}")))?;
    Ok(Json(HealthResponse::from_stats(stats, ws_stats, heal, effects)))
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
        read_one_account(&db, &key)
    })
    .await
    .map_err(|e| error_response(StatusCode::INTERNAL_SERVER_ERROR, format!("task error: {e}")))?
    .map_err(|e| error_response(StatusCode::INTERNAL_SERVER_ERROR, format!("db error: {e}")))?;

    Ok(Json(resp))
}

async fn handle_post_accounts(
    State(state): State<Arc<AppState>>,
    ours: Option<Extension<Ours>>,
    body: Bytes,
) -> Result<Json<AccountsBatchResponse>, (StatusCode, Json<ErrorBody>)> {
    let tokens: Vec<String> = split_tokens(&body)
        .map_err(|e| error_response(StatusCode::BAD_REQUEST, e))?
        .into_iter()
        .map(ToString::to_string)
        .collect();

    let (most, most_bytes) = match ours {
        Some(_) => (MAX_OWN_ACCOUNTS_BATCH, usize::MAX),
        None => (MAX_ACCOUNTS_BATCH, MAX_ACCOUNTS_BYTES),
    };
    if tokens.len() > most {
        return Err(error_response(
            StatusCode::BAD_REQUEST,
            format!("too many pubkeys (max {most})"),
        ));
    }

    let db = Arc::clone(&state.db);
    tokio::task::spawn_blocking(move || read_accounts_together(&db, &tokens, most_bytes))
        .await
        .map_err(|e| error_response(StatusCode::INTERNAL_SERVER_ERROR, format!("task error: {e}")))?
        .map_err(|e| error_response(StatusCode::INTERNAL_SERVER_ERROR, format!("db error: {e}")))?
        .map(Json)
        .ok_or_else(|| {
            error_response(
                StatusCode::BAD_REQUEST,
                "these accounts have more than 32 MB of data, ask for fewer at once",
            )
        })
}

/// Reads any number of accounts, all with the same exact slot. `None` if they have more than `most_bytes` of data.
fn read_accounts_together(
    db: &StateDb,
    tokens: &[String],
    most_bytes: usize,
) -> anyhow::Result<Option<AccountsBatchResponse>> {
    'again: for _ in 0..ACCOUNTS_READ_TRIES {
        let first = db.read_exact(&[])?;
        let mut answer = AccountsBatchResponse {
            slot: first.tip.max(first.exact_slot),
            exact_slot: first.exact_slot,
            accounts: Vec::with_capacity(tokens.len()),
        };
        let mut bytes = 0;
        for part in tokens.chunks(ACCOUNTS_READ_AT_ONCE) {
            let keys: Vec<Option<[u8; 32]>> = part.iter().map(|text| decode_pubkey(text)).collect();
            let mut read = db.read_exact(&keys.iter().flatten().copied().collect::<Vec<_>>())?;
            if read.exact_slot != answer.exact_slot {
                // A new layer has come in between.
                continue 'again;
            }
            answer.slot = read.tip.max(read.exact_slot);
            let mut found = std::mem::take(&mut read.accounts).into_iter();
            for key in keys {
                let account = key.and_then(|_| found.next());
                let row = account.as_ref().and_then(|account| account.row.as_ref());
                bytes += row.map_or(0, |row| row.data.len());
                answer.accounts.push(match account {
                    Some(account) => account_lookup(&read, account),
                    // What is no address stays unknown.
                    None => AccountLookupResponse {
                        slot: read.exact_slot,
                        known: false,
                        sure: false,
                        stale: false,
                        exact: false,
                        partial: false,
                        changed_slot: None,
                        account: None,
                    },
                });
            }
            if bytes > most_bytes {
                return Ok(None);
            }
        }
        return Ok(Some(answer));
    }
    anyhow::bail!("the exact slot moved on each time while the accounts were read")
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

    let read = move |db: &StateDb| {
        if unsupported_program {
            return Ok((Vec::new(), Some(0)));
        }
        read_owner_tokens(db, &owner_key, mint_filter.as_ref(), program_filter, limit)
    };

    let db = &state.db;
    let (slot, (tokens, total), whole) =
        match exact::read_list(db, owner_key, ReadAt::default(), read).await {
            Ok((slot, found)) => (slot, found, true),
            // The site may show what there is, as long as it says that something may be missing.
            Err(NotExact::Unknown { exact_slot, .. }) => {
                let task_db = Arc::clone(db);
                let found = tokio::task::spawn_blocking(move || read(&task_db))
                    .await
                    .map_err(|e| {
                        error_response(StatusCode::INTERNAL_SERVER_ERROR, format!("task error: {e}"))
                    })?
                    .map_err(|e| {
                        error_response(StatusCode::INTERNAL_SERVER_ERROR, format!("db error: {e}"))
                    })?;
                (exact_slot, found, false)
            }
            Err(why) => {
                return Err(error_response(StatusCode::INTERNAL_SERVER_ERROR, why.message()))
            }
        };

    Ok(Json(TokensResponse {
        slot,
        exact_slot: slot,
        tip: db.indexed_slot().max(slot),
        complete: whole && total == Some(tokens.len()),
        total,
        tokens,
    }))
}

/// Who holds the coins of a mint, see `rpc/holders.rs`.
async fn handle_get_holders(
    State(state): State<Arc<AppState>>,
    allowance: Option<Extension<Allowance>>,
    Path(mint): Path<String>,
    Query(query): Query<HoldersQuery>,
) -> Result<Json<Holders>, (StatusCode, Json<ErrorBody>)> {
    let mint = decode_pubkey(&mint).ok_or_else(|| error_response(StatusCode::BAD_REQUEST, "invalid mint"))?;
    let caller = allowance.map(|Extension(allowance)| allowance.address());
    let holders = crate::rpc::programs::asked_by(caller, state.rpc.holders(mint, &query)).await;
    holders.map(Json).map_err(|(status, why)| error_response(status, why))
}

/// The `limit` token accounts of an owner with the most in them, and how many there are. Nobody looks for the
/// richest among more than [`MAX_TOKENS_LIMIT`].
fn read_owner_tokens(
    db: &StateDb,
    owner: &[u8; 32],
    mint_filter: Option<&[u8; 32]>,
    program_filter: Option<u8>,
    limit: usize,
) -> anyhow::Result<(Vec<TokenAccountItemResponse>, Option<usize>)> {
    let mut entries =
        db.get_owner_tokens(owner, mint_filter, program_filter, MAX_TOKENS_LIMIT + 1)?;
    if entries.len() > MAX_TOKENS_LIMIT {
        return Ok((Vec::new(), None));
    }
    let total = entries.len();
    entries.sort_unstable_by_key(|entry| (std::cmp::Reverse(entry.amount), entry.token_account));
    entries.truncate(limit);

    let keys: Vec<[u8; 32]> = entries.iter().map(|e| e.token_account).collect();
    let read = db.read_exact(&keys)?;

    let mut seen: HashSet<[u8; 32]> = HashSet::new();
    let mints: Vec<[u8; 32]> = entries
        .iter()
        .map(|e| e.mint)
        .filter(|mint| seen.insert(*mint))
        .collect();
    let mint_decimals: HashMap<[u8; 32], u8> = mints
        .iter()
        .zip(db.multi_get_accounts_arc(&mints)?)
        .filter_map(|(mint, row)| Some((*mint, parse_spl_mint_decimals(row.as_deref()?)?)))
        .collect();

    let owner_b58 = encode_pubkey(owner);
    let exact_slot = read.exact_slot;
    let units = units_at(db, &mints, exact_slot)?;
    let tokens = entries
        .into_iter()
        .zip(read.accounts)
        .filter_map(|(entry, account)| {
            // The row counts, its place in the index may be a layer older.
            let row = account.row.filter(|row| row.lamports > 0)?;
            let (mint, holder, amount, _) = parse_token_account_meta(&row.owner, &row.data)?;
            if holder != *owner {
                return None;
            }
            // The value of an account in doubt is right at an older slot.
            let slot = if account.exact { account.slot.min(exact_slot) } else { row.slot };
            let units = units.get(&mint).filter(|units| units.is_plain() || slot == exact_slot);
            Some(TokenAccountItemResponse {
                pubkey: encode_pubkey(&entry.token_account),
                mint: encode_pubkey(&mint),
                owner: owner_b58.clone(),
                amount: amount.to_string(),
                program: encode_pubkey(&row.owner),
                slot,
                lamports: row.lamports,
                data_base64: base64::engine::general_purpose::STANDARD.encode(&row.data),
                decimals: mint_decimals.get(&mint).copied(),
                ui_amount_string: units.map(|units| units.text(amount)),
                exact: account.exact,
            })
        })
        .collect();
    Ok((tokens, Some(total)))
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
        let sig_keys: Vec<[u8; 64]> = rows.iter().map(|r| r.signature).collect();
        let verified_statuses = db.get_txs_status_batch_verified(&sig_keys)?;
        let signatures = rows
            .into_iter()
            .zip(verified_statuses.into_iter())
            .map(|(r, maybe_st)| {
                let (exec_verified, eff_err) = match maybe_st {
                    Some((_, tx_err, ver)) => (ver, tx_err),
                    None => (false, r.err),
                };
                let status = tx_exec_status(exec_verified, eff_err.as_deref());
                let err = tx_exec_err_json(exec_verified, eff_err);
                SignatureItemResponse {
                    signature: encode_signature(&r.signature),
                    slot: r.slot,
                    exec_verified,
                    status,
                    err,
                    memo: None,
                    block_time: r.block_time,
                    confirmation_status: "confirmed",
                }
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

async fn handle_get_address(
    State(state): State<Arc<AppState>>,
    Path(addr_str): Path<String>,
    Query(query): Query<SignaturesQuery>,
) -> Result<Json<AddressResponse>, (StatusCode, Json<ErrorBody>)> {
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
    let addr_out = addr_str.clone();
    let resp = tokio::task::spawn_blocking(move || -> anyhow::Result<AddressResponse> {
        let head = head_slot(db.as_ref());
        let snap = db.snapshot_slot();
        let indexed_since = if snap > 0 { Some(snap) } else { None };
        let account = read_one_account(&db, &addr)?;
        let rows = db.get_signatures_for_address(&addr, limit, before.as_ref(), until.as_ref())?;
        let sig_keys: Vec<[u8; 64]> = rows.iter().map(|r| r.signature).collect();
        let verified_statuses = db.get_txs_status_batch_verified(&sig_keys)?;
        let signatures = rows
            .into_iter()
            .zip(verified_statuses.into_iter())
            .map(|(r, maybe_st)| {
                let (exec_verified, eff_err) = match maybe_st {
                    Some((_, tx_err, ver)) => (ver, tx_err),
                    None => (false, r.err),
                };
                let status = tx_exec_status(exec_verified, eff_err.as_deref());
                let err = tx_exec_err_json(exec_verified, eff_err);
                SignatureItemResponse {
                    signature: encode_signature(&r.signature),
                    slot: r.slot,
                    exec_verified,
                    status,
                    err,
                    memo: None,
                    block_time: r.block_time,
                    confirmation_status: "confirmed",
                }
            })
            .collect();

        Ok(AddressResponse {
            slot: head,
            address: addr_out,
            account,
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

        let fetched = db.get_txs_status_batch_verified(&valid_sigs)?;
        let mut out: Vec<StatusItemResponse> = tokens
            .iter()
            .map(|sig_str| StatusItemResponse {
                signature: sig_str.clone(),
                found: false,
                slot: 0,
                exec_verified: false,
                status: "not_found",
                err: None,
                confirmation_status: "confirmed",
            })
            .collect();

        let mut max_slot = head;
        for (pos, maybe_status) in valid_positions.into_iter().zip(fetched.into_iter()) {
            if let Some((tx_slot, err_opt, exec_verified)) = maybe_status {
                if tx_slot > max_slot {
                    max_slot = tx_slot;
                }
                out[pos].found = true;
                out[pos].slot = tx_slot;
                out[pos].exec_verified = exec_verified;
                out[pos].status = tx_exec_status(exec_verified, err_opt.as_deref());
                out[pos].err = tx_exec_err_json(exec_verified, err_opt);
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

    let status = tx_exec_status(tx.exec_verified, tx.err.as_deref());
    let err = tx_exec_err_json(tx.exec_verified, tx.err);

    Ok(Json(TxResponse {
        found: true,
        slot: tx.slot,
        block_time: tx.block_time,
        fee: tx.fee,
        exec_verified: tx.exec_verified,
        status,
        err,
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
    let found = tokio::task::spawn_blocking(move || -> anyhow::Result<Option<BlockResponse>> {
        let Some(blk) = db.get_block(slot)? else {
            return Ok(None);
        };
        let mut valid_sigs = Vec::with_capacity(blk.signatures.len());
        let mut valid_pos = Vec::with_capacity(blk.signatures.len());
        for (idx, s) in blk.signatures.iter().enumerate() {
            if let Some(sb) = decode_signature(s) {
                valid_sigs.push(sb);
                valid_pos.push(idx);
            }
        }
        let fetched = db.get_txs_status_batch_verified(&valid_sigs)?;
        let mut transactions: Vec<BlockTxSummaryResponse> = blk
            .signatures
            .iter()
            .map(|sig| BlockTxSummaryResponse {
                signature: sig.clone(),
                exec_verified: false,
                status: "unknown",
                err: None,
            })
            .collect();
        for (pos, maybe_st) in valid_pos.into_iter().zip(fetched.into_iter()) {
            if let Some((_, err_opt, exec_verified)) = maybe_st {
                transactions[pos].exec_verified = exec_verified;
                transactions[pos].status = tx_exec_status(exec_verified, err_opt.as_deref());
                transactions[pos].err = tx_exec_err_json(exec_verified, err_opt);
            }
        }
        Ok(Some(BlockResponse {
            found: true,
            slot: blk.slot,
            blockhash: blk.blockhash,
            parent_slot: blk.parent_slot,
            block_time: blk.block_time,
            tx_count: blk.tx_count,
            signatures: blk.signatures,
            transactions,
        }))
    })
    .await
    .map_err(|e| error_response(StatusCode::INTERNAL_SERVER_ERROR, format!("task error: {e}")))?
    .map_err(|e| error_response(StatusCode::INTERNAL_SERVER_ERROR, format!("db error: {e}")))?;

    let Some(resp) = found else {
        return Err(error_response(StatusCode::NOT_FOUND, "block not found"));
    };

    Ok(Json(resp))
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
    use crate::db::effects::tests as effects;
    use crate::ws::tests::RawWsClient;
    use crate::rpc::exact::tests::{block, complete_snapshot, snapshot};
    use crate::jito::{JitoConfig, JITO_BUNDLE_ID_HEADER};
    use crate::patience::{until, LONG};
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
        complete_snapshot(&state.db, 1_005);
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
        complete_snapshot(&state.db, 9_876);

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
                    LONG,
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
            until("the client is unregistered", || state.hub.stats().clients == 0).await;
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
                raw: effects::raw(sig_bytes, &[signer, SYSTEM_PROGRAM_ID], 1, &[]),
            }],
        )
        .unwrap();

        // The block before it, their height, and that both are finalized: only then nothing can change any more.
        let parent = StoredBlock {
            slot: 700_000_099,
            blockhash: encode_pubkey(&[0x99u8; 32]),
            parent_slot: 700_000_098,
            block_time: 1_760_000_099,
            tx_count: 0,
            signatures: Vec::new(),
        };
        db.put_block_and_txs(&parent, &[]).unwrap();
        db.note_bank_anchor(700_000_099, 650_000_099, 5_000_000).unwrap();
        state.rpc.set_votor_finalized_slot(700_000_100);
        // And what the transaction did is known.
        effects::put_effects(&db, 700_000_100, &[effects::effect(&[5_000, 1], &[(0, 0)])], &[true]);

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
            let slow_script = "#!/bin/sh\nexec sleep 5\n";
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
            LONG,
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

        // Seed pre-slot `payer` at 800_000_004 first so updating at 800_000_005 captures authentic pre-state!
        db.put_account(
            &payer,
            &StoredAccount {
                slot: 800_000_004,
                lamports: 10_005_000,
                owner: SYSTEM_PROGRAM_ID,
                executable: false,
                rent_epoch: 0,
                sure: true,
                stale: false,
                data: Vec::new(),
            },
        )
        .unwrap();
        db.put_accounts_batch(&[
            (
                payer,
                StoredAccount {
                    slot: 800_000_005, // updated at tx slot -> undo ring captures 10_005_000 pre-state!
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

        // Record pre-state undo-ring entry for `payer` (mutated at tx slot 800_000_005)
        // so `GET /v1/trace/:sig` runs with accurate pre-state (without undo ring it returns 422!).
        db.record_account_prestate(
            800_000_005,
            payer,
            Some(StoredAccount {
                slot: 800_000_004,
                lamports: 10_005_000,
                owner: SYSTEM_PROGRAM_ID,
                executable: false,
                rent_epoch: 0,
                sure: true,
                stale: false,
                data: Vec::new(),
            }),
        );

        #[cfg(unix)]
        {
            // GET /v1/trace/:sig -> loads ALT + ProgramData ELF from RocksDB, runs mock svm trace,
            // enriches with slotPhysics and stateMode: "pre_state".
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
            assert_eq!(j_trace["stateMode"], "pre_state");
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

            // POST /v1/trace/replay with a raw base64 tx: "pre_state" as soon as all of its accounts are known.
            let replay = || async {
                let sent = client.post(format!("{base}/v1/trace/replay")).json(&serde_json::json!({
                    "transaction": base64::engine::general_purpose::STANDARD.encode(&raw_tx),
                    "slot": 800_000_005u64
                }));
                let answer = sent.send().await.unwrap();
                assert_eq!(answer.status(), StatusCode::OK);
                answer.json::<Value>().await.unwrap()
            };
            let early = replay().await;
            assert_eq!((&early["stateMode"], &early["accountsSlot"]), (&"tip_replay".into(), &Value::Null));
            complete_snapshot(&db, 800_000_005);
            let j_replay = replay().await;
            assert_eq!(j_replay["accountsSlot"], 800_000_005u64);
            assert_eq!(j_replay["ok"], true);
            assert_eq!(j_replay["stateMode"], "pre_state");
            assert_eq!(j_replay["slotPhysics"]["slot"], 800_000_005u64);
            assert_eq!(j_replay["programDataLoaded"], 1);

            // Slow binary (> 1 s timeout) -> 504 Gateway Timeout graceful JSON!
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
                trace: Arc::new(TracePhysicsRuntime::with_full_config(
                    slow_svm_path,
                    2,
                    0, // zero queue depth -> 3rd simultaneous call hits 429 queue full
                    Duration::from_millis(50),
                    Duration::from_secs(1),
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
            assert_eq!(j_timeout["stateMode"], "pre_state");

            // Bounded queue overflow (max_concurrency=2, max_queue=0): 3 simultaneous trace calls -> 1 gets 429!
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
                "expected 429 when bounded trace queue overflows, got {statuses:?}"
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
                LONG,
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
        assert_eq!(j_miss["stateMode"], "pre_state");
        assert_eq!(j_miss["programDataLoaded"], 1);
        assert_eq!(j_miss["slotPhysics"]["leader"], "Leader111");

        miss_srv.abort();
        srv.abort();
        mock_srv.abort();
    }

    /// The price engine and the site read these answers. An account is sure at the newest block only if every
    /// block after the exact slot is there and none of them has touched it.
    #[tokio::test]
    async fn account_answers_say_at_which_slot_they_are_right() {
        let (base, state, _dir) = spawn_test_server("").await;
        let client = reqwest::Client::new();
        let [touched, quiet, absent] = [[0xA1u8; 32], [0xB2; 32], [0xC3; 32]];
        let account = |lamports| StoredAccount {
            slot: 90,
            lamports,
            owner: SYSTEM_PROGRAM_ID,
            executable: false,
            rent_epoch: 0,
            sure: true,
            stale: false,
            data: Vec::new(),
        };
        snapshot(&state.db, 100, &[(touched, account(1)), (quiet, account(2))]);
        block(&state.db, 101, 100, &[touched]);
        block(&state.db, 102, 101, &[]);

        let ask = || async {
            let keys = [touched, quiet, absent].map(|key| encode_pubkey(&key)).join("\n");
            let answer = client.post(format!("{base}/state/accounts")).body(keys + "\nnoaddress");
            let batch: Value = answer.send().await.unwrap().json().await.unwrap();
            for (i, key) in [touched, quiet, absent].iter().enumerate() {
                let one = format!("{base}/state/account/{}", encode_pubkey(key));
                let one: Value = client.get(one).send().await.unwrap().json().await.unwrap();
                assert_eq!(one, batch["accounts"][i]);
                let page = format!("{base}/state/address/{}", encode_pubkey(key));
                let page: Value = client.get(page).send().await.unwrap().json().await.unwrap();
                assert_eq!(page["account"], batch["accounts"][i]);
            }
            batch
        };
        let short = |a: &Value| {
            let flags = ["known", "exact", "sure", "stale"].map(|flag| a[flag].as_bool().unwrap());
            (a["slot"].as_u64().unwrap(), flags, a["account"]["lamports"].as_u64())
        };

        let all = ask().await;
        assert_eq!((&all["slot"], &all["exactSlot"]), (&102.into(), &100.into()));
        let accounts = &all["accounts"];
        assert_eq!(short(&accounts[0]), (100, [true, true, false, true], Some(1)));
        assert_eq!(short(&accounts[1]), (102, [true, true, true, false], Some(2)));
        assert_eq!(short(&accounts[2]), (102, [true, true, true, false], None));
        assert_eq!(short(&accounts[3]), (100, [false; 4], None));
        assert_eq!(accounts[1]["changedSlot"], 90);

        // Block 103 is missing, and it could have written any account.
        block(&state.db, 104, 103, &[]);
        let all = ask().await;
        assert_eq!((&all["slot"], &all["exactSlot"]), (&104.into(), &100.into()));
        let health = client.get(format!("{base}/state/health")).send().await.unwrap();
        let health = health.json::<Value>().await.unwrap();
        let effects = ["from", "to", "transactions", "told"].map(|n| health["effects"][n].as_u64());
        assert!(effects == [Some(0); 4] && health["effects"]["ageSeconds"].as_f64().unwrap() > 0.0);
        let heal = &health["heal"];
        let numbers = ["exactSlot", "contiguousSlot", "lagSlots", "missingBlock"].map(|n| heal[n].as_u64());
        assert_eq!(numbers, [100, 102, 4, 103].map(Some));
        let accounts = &all["accounts"];
        assert_eq!(short(&accounts[0]), (100, [true, true, false, true], Some(1)));
        assert_eq!(short(&accounts[1]), (102, [true, true, false, false], Some(2)));
        assert_eq!(short(&accounts[2]), (102, [true, true, false, false], None));
    }

    /// A thousand accounts from outside, any number for our own processes and for the site with its key.
    #[tokio::test]
    async fn many_accounts_are_read_at_once_and_only_our_own_callers_have_no_limit() {
        let (_, state, _dir) = spawn_test_server("the-key").await;
        let long = StoredAccount {
            slot: 90,
            lamports: 1,
            owner: [7; 32],
            executable: false,
            rent_epoch: 0,
            sure: true,
            stale: false,
            data: vec![1; 9 * 1024 * 1024],
        };
        let short = StoredAccount { data: vec![2; 3], ..long.clone() };
        let key = |n: u16| {
            let mut key = [3; 32];
            key[..2].copy_from_slice(&n.to_be_bytes());
            key
        };
        let mut rows: Vec<_> = (0..1_001).map(|n| (key(n), short.clone())).collect();
        rows.extend((2_000..2_004).map(|n| (key(n), long.clone())));
        snapshot(&state.db, 100, &rows);

        // One question a minute for everybody else.
        let limiter = Arc::new(IpTokenBucketLimiter::new(1.0 / 60.0, 1.0));
        let router = build_router_with_rate_limiter(Arc::clone(&state), limiter);
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/state/accounts", listener.local_addr().unwrap());
        tokio::spawn(async move {
            let app = router.into_make_service_with_connect_info::<SocketAddr>();
            axum::serve(listener, app).await.unwrap();
        });
        let client = reqwest::Client::new();
        let ask = |keys: std::ops::Range<u16>, from: &'static str, send_key: &'static str| {
            let body = keys.map(|n| encode_pubkey(&key(n))).collect::<Vec<_>>().join("\n");
            let mut request = client.post(&url).body(body);
            if !from.is_empty() {
                request = request.header("x-blood-real-peer", from);
            }
            if !send_key.is_empty() {
                request = request.header("x-send-key", send_key);
            }
            async move {
                let answer = request.send().await.unwrap();
                (answer.status().as_u16(), answer.json::<Value>().await.unwrap())
            }
        };

        let (status, all) = ask(0..1_001, "", "").await;
        assert_eq!((status, all["accounts"].as_array().unwrap().len()), (200, 1_001));
        assert_eq!(all["exactSlot"], 100);
        assert!(all["accounts"].as_array().unwrap().iter().all(|a| a["account"]["dataBase64"] == "AgIC"));
        assert_eq!(ask(2_000..2_004, "", "").await.0, 200);

        assert_eq!(ask(0..1_000, "203.0.113.1", "").await.0, 200);
        assert_eq!(ask(0..1_001, "203.0.113.2", "").await.0, 400);
        assert_eq!(ask(2_000..2_003, "203.0.113.3", "").await.0, 200);
        assert_eq!(ask(2_000..2_004, "203.0.113.4", "").await.0, 400);

        for _ in 0..3 {
            assert_eq!(ask(0..1_001, "203.0.113.5", "the-key").await.0, 200);
        }
        assert_eq!(ask(0..1, "203.0.113.5", "the-kex").await.0, 200);
        assert_eq!(ask(0..1, "203.0.113.5", "the-kex").await.0, 429);
        assert_eq!(ask(0..1, "203.0.113.5", "").await.0, 429);
    }

    /// The doors of `state` with so many questions for each address, and hardly any more after them.
    async fn doors_with(state: &Arc<AppState>, questions: f64) -> SocketAddr {
        let limiter = Arc::new(IpTokenBucketLimiter::new(1.0 / 3_600.0, questions));
        let router = build_router_with_rate_limiter(Arc::clone(state), limiter);
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            let app = router.into_make_service_with_connect_info::<SocketAddr>();
            axum::serve(listener, app).await.unwrap();
        });
        addr
    }

    fn health_question(id: u64) -> Value {
        serde_json::json!({ "jsonrpc": "2.0", "id": id, "method": "getVersion" })
    }

    #[tokio::test]
    async fn every_question_of_a_batch_counts() {
        let (_base, state, _dir) = spawn_test_server("the-key").await;
        let addr = doors_with(&state, 7.0).await;
        let client = reqwest::Client::new();
        let ask = |from: &'static str, key: &'static str, questions: u64| {
            let request = client
                .post(format!("http://{addr}/"))
                .header("x-blood-real-peer", from)
                .header("x-send-key", key)
                .json(&(0..questions).map(health_question).collect::<Vec<_>>());
            async move {
                let answer = request.send().await.unwrap();
                (answer.status().as_u16(), answer.json::<Value>().await.unwrap())
            }
        };
        assert_eq!(ask("203.0.113.1", "", 5).await.1.as_array().unwrap().len(), 5);
        let (status, refused) = ask("203.0.113.1", "", 4).await;
        assert_eq!((status, &refused["error"]["code"]), (429, &serde_json::json!(-32005)));
        // One has gone for the refused batch, and there is one left.
        assert_eq!(ask("203.0.113.1", "", 1).await.0, 200);
        assert_eq!(ask("203.0.113.1", "", 1).await.0, 429);
        assert_eq!(ask("203.0.113.2", "", 7).await.0, 200);
        // Our own site and this machine may ask as much as they like.
        for _ in 0..3 {
            assert_eq!(ask("203.0.113.3", "the-key", 50).await.0, 200);
        }
        let own = client.post(format!("http://{addr}/")).json(&(0..50).map(health_question).collect::<Vec<_>>());
        assert_eq!(own.send().await.unwrap().status(), 200);
    }

    #[tokio::test]
    async fn questions_over_a_socket_count_too() {
        let (_base, state, _dir) = spawn_test_server("the-key").await;
        let addr = doors_with(&state, 6.0).await;
        let from = "x-blood-real-peer: 203.0.113.1\r\n";
        let mut socket = RawWsClient::connect_with(addr, "/ws", from).await.unwrap();
        for id in 1..=2 {
            socket.send_text(&health_question(id).to_string()).await;
            assert!(socket.recv_json().await["result"].is_object());
        }
        // One was for the socket itself. A batch of four does not fit any more, and each question hears of it.
        let batch: Vec<_> = (10..14).map(health_question).collect();
        socket.send_text(&serde_json::json!(batch).to_string()).await;
        let refused = socket.recv_json().await;
        let ids: Vec<_> = refused.as_array().unwrap().iter().map(|one| one["id"].as_u64().unwrap()).collect();
        assert_eq!(ids, [10, 11, 12, 13]);
        assert!(refused.as_array().unwrap().iter().all(|one| one["error"]["code"] == -32005));
        // Subscriptions are questions as well.
        for (id, is_answered) in [(3, true), (4, true), (5, true), (6, false)] {
            let question = serde_json::json!({ "jsonrpc": "2.0", "id": id, "method": "slotSubscribe" });
            socket.send_text(&question.to_string()).await;
            let answer = socket.recv_json().await;
            assert_eq!((&answer["id"], answer["result"].is_u64()), (&serde_json::json!(id), is_answered), "{answer}");
        }
        assert_eq!(RawWsClient::connect_with(addr, "/ws", from).await.err().unwrap(), "HTTP/1.1 429 Too Many Requests");

        let ours = "x-blood-real-peer: 203.0.113.2\r\nx-send-key: the-key\r\n";
        let mut socket = RawWsClient::connect_with(addr, "/", ours).await.unwrap();
        for id in 0..30 {
            socket.send_text(&health_question(id).to_string()).await;
            assert!(socket.recv_json().await["result"].is_object());
        }
    }

    #[tokio::test]
    async fn an_address_with_too_many_sockets_gets_no_more() {
        let (_base, state, _dir) = spawn_test_server("the-key").await;
        let addr = doors_with(&state, 1_000.0).await;
        let crowd: std::net::IpAddr = "203.0.113.1".parse().unwrap();
        let mut sockets: Vec<_> = (0..crate::events::MAX_WS_CLIENTS_OF_ONE)
            .map(|_| state.hub.register_socket(Some(crowd)).unwrap())
            .collect();
        let connect = |headers: &'static str| RawWsClient::connect_with(addr, "/ws", headers);
        let from_there = "x-blood-real-peer: 203.0.113.1\r\n";
        assert_eq!(connect(from_there).await.err().unwrap(), "HTTP/1.1 429 Too Many Requests");
        assert!(connect("x-blood-real-peer: 203.0.113.2\r\n").await.is_ok());
        assert!(connect("x-blood-real-peer: 203.0.113.1\r\nx-send-key: the-key\r\n").await.is_ok());
        state.hub.unregister_client(sockets.pop().unwrap().0);
        // A socket that is closed makes room for the next one.
        for _ in 0..3 {
            drop(connect(from_there).await.ok().expect("a free socket"));
            let of_all = state.hub.stats().clients;
            for _ in 0..200 {
                if state.hub.stats().clients < of_all {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        }
    }

    #[tokio::test]
    async fn a_client_that_does_not_read_loses_its_socket() {
        let (_base, state, _dir) = spawn_test_server("").await;
        let addr = doors_with(&state, 1_000.0).await;
        let subscribe = serde_json::json!({
            "jsonrpc": "2.0", "id": 1, "method": "accountSubscribe",
            "params": [encode_pubkey(&[7; 32]), { "encoding": "base64" }],
        });
        let mut sockets = Vec::new();
        for _ in 0..2 {
            let mut socket = RawWsClient::connect_with(addr, "/ws", "").await.unwrap();
            socket.send_text(&subscribe.to_string()).await;
            assert!(socket.recv_json().await["result"].is_u64());
            sockets.push(socket);
        }
        let _asleep = sockets.pop().unwrap();
        let mut awake = sockets.pop().unwrap();
        let read = Arc::new(std::sync::atomic::AtomicU64::new(0));
        let count = Arc::clone(&read);
        let reader = tokio::spawn(async move {
            while let Some((opcode, payload)) = awake.recv_frame().await {
                if opcode == 9 {
                    // Whoever does not answer a ping is taken for one asleep, too.
                    awake.send_frame(10, &payload).await;
                }
                count.fetch_add(u64::from(opcode == 1), Ordering::Relaxed);
            }
        });
        // Four megabytes with every change, more than the lines and all that may wait hold.
        for slot in 0..30 {
            state.hub.publish_accounts(&[crate::events::LiveAccountChange {
                pubkey: [7; 32],
                slot: 1_000 + slot,
                lamports: slot,
                owner: [8; 32],
                executable: false,
                rent_epoch: 0,
                data: vec![1; 3 << 20],
            }]);
            until("whoever reads misses nothing", || read.load(Ordering::Relaxed) == slot + 1).await;
        }
        until("the socket of the one asleep is gone", || state.hub.stats().clients == 1).await;
        reader.abort();
    }

    /// Everybody has one long look at a time, whichever way the question comes in.
    #[tokio::test]
    async fn a_long_look_waits_for_the_last_one_of_the_same_caller() {
        let (base, state, _dir) = spawn_test_server("").await;
        let program = [0x61; 32];
        let row = StoredAccount {
            slot: 90,
            lamports: 1,
            owner: program,
            executable: false,
            rent_epoch: 0,
            sure: true,
            stale: false,
            data: vec![1; 9],
        };
        // More than a quick look sees.
        let rows: Vec<_> = (1..=40).map(|n| ([n; 32], row.clone())).collect();
        snapshot(&state.db, 100, &rows);
        let ask = |from: &'static str, get: bool, limit: Duration| {
            let program = encode_pubkey(&program);
            let client = reqwest::Client::new();
            let request = if get {
                client.get(format!("{base}/?m=getProgramAccounts&p=[\"{program}\"]"))
            } else {
                client.post(&base).json(&serde_json::json!({
                    "jsonrpc": "2.0", "id": 1, "method": "getProgramAccounts", "params": [program],
                }))
            };
            let answer = request.header("x-blood-real-peer", from).send();
            async move {
                let answer = tokio::time::timeout(limit, answer).await.ok()?;
                let answer: Value = answer.unwrap().json().await.unwrap();
                Some(answer["result"].as_array().unwrap_or_else(|| panic!("{answer}")).len())
            }
        };
        let turn = state.rpc.take_turn_for_tests("203.0.113.1".parse().unwrap()).await;
        for get in [false, true] {
            assert_eq!(ask("203.0.113.1", get, Duration::from_millis(700)).await, None);
            assert_eq!(ask("203.0.113.2", get, LONG).await, Some(40));
        }
        drop(turn);
        assert_eq!(ask("203.0.113.1", false, LONG).await, Some(40));
    }

    /// Whoever has more token accounts than fit in must not lose the ones with something in them.
    #[tokio::test]
    async fn the_token_accounts_with_the_most_in_them_come_first() {
        let (base, state, _dir) = spawn_test_server("").await;
        let (owner, mint) = ([0x51; 32], [0x52; 32]);
        let rows: Vec<_> = [0, 5, 0, 9, 7, 5]
            .iter()
            .zip(1..)
            .map(|(&amount, n)| {
                let mut data = vec![0; 165];
                data[..32].copy_from_slice(&mint);
                data[32..64].copy_from_slice(&owner);
                data[64..72].copy_from_slice(&u64::to_le_bytes(amount));
                data[108] = 1;
                let row = StoredAccount {
                    slot: 90,
                    lamports: 2_039_280,
                    owner: SPL_TOKEN_PROGRAM_ID,
                    executable: false,
                    rent_epoch: 0,
                    sure: true,
                    stale: false,
                    data,
                };
                ([n; 32], row)
            })
            .collect();
        snapshot(&state.db, 100, &rows);

        let read = |query: &str| {
            let url = format!("{base}/state/tokens/{}{query}", encode_pubkey(&owner));
            async move {
                let page: Value = reqwest::get(url).await.unwrap().json().await.unwrap();
                let tokens = page["tokens"].as_array().unwrap().iter();
                let of = |t: &Value| (decode_pubkey(t["pubkey"].as_str().unwrap()).unwrap()[0], t["amount"].clone());
                let tokens: Vec<_> = tokens.map(of).map(|(n, a)| (n, a.as_str().unwrap().to_owned())).collect();
                (tokens, page["total"].clone(), page["complete"].clone())
            }
        };
        let list = |tokens: &[(u8, &str)]| -> Vec<_> {
            tokens.iter().map(|(n, amount)| (*n, (*amount).to_string())).collect()
        };
        let all = list(&[(4, "9"), (5, "7"), (2, "5"), (6, "5"), (1, "0"), (3, "0")]);
        assert_eq!(read("").await, (all.clone(), 6.into(), true.into()));
        assert_eq!(read("?limit=6").await, (all.clone(), 6.into(), true.into()));
        assert_eq!(read("?limit=3").await, (all[..3].to_vec(), 6.into(), false.into()));
        let other_program = format!("?program={}", encode_pubkey(&mint));
        assert_eq!(read(&other_program).await, (Vec::new(), 0.into(), true.into()));
    }

    #[tokio::test]
    async fn the_holders_of_a_coin_are_read_by_its_mint() {
        let (base, state, _dir) = spawn_test_server("").await;
        let (mint, alice) = ([0x52; 32], decode_pubkey("83astBRguLMdt2h5U1Tpdq5tjFoJ6noeGwaY3mDLVcri").unwrap());
        let read = |what: String| {
            let url = format!("{base}/state/holders/{what}");
            async move {
                let answer = reqwest::get(url).await.unwrap();
                (answer.status().as_u16(), answer.json::<Value>().await.unwrap())
            }
        };
        let sentence = |text: &str| serde_json::json!({ "ok": false, "error": text });
        assert_eq!(read(encode_pubkey(&mint)).await, (503, sentence("the state is still loading")));

        let row = |data: Vec<u8>| StoredAccount {
            slot: 90,
            lamports: 2_039_280,
            owner: SPL_TOKEN_PROGRAM_ID,
            executable: false,
            rent_epoch: 0,
            sure: true,
            stale: false,
            data,
        };
        let mut coin = vec![0; 82];
        (coin[36], coin[44], coin[45]) = (12, 6, 1);
        let token = |amount: u8| {
            let mut data = vec![0; 165];
            data[..32].copy_from_slice(&mint);
            data[32..64].copy_from_slice(&alice);
            (data[64], data[108]) = (amount, 1);
            row(data)
        };
        snapshot(&state.db, 100, &[(mint, row(coin)), ([1; 32], token(5)), ([2; 32], token(7))]);

        let (status, answer) = read(format!("{}?limit=5", encode_pubkey(&mint))).await;
        assert_eq!((status, &answer["slot"], &answer["complete"]), (200, &100.into(), &true.into()));
        assert_eq!((&answer["supply"], &answer["top"]["10"]), (&"12".into(), &"12".into()));
        let holder = &answer["holders"][0];
        assert_eq!((&holder["amount"], &holder["accounts"], &holder["rank"]), (&"12".into(), &2.into(), &1.into()));

        assert_eq!(read(encode_pubkey(&alice)).await, (404, sentence("there is no such mint")));
        assert_eq!(read("nothing".to_string()).await, (400, sentence("invalid mint")));
        let wrong = read(format!("{}?after=5", encode_pubkey(&mint))).await;
        assert_eq!(wrong, (400, sentence("after must be the next of another page")));
    }

    #[tokio::test]
    async fn v1_alpenglow_bankhash_proof_and_zk_endpoints_and_state_mirrors_work() {
        use crate::manifest::{collect_epoch_bls_validators, VoteAccountStake};
        use crate::proof::tests::{id_of, parent_block, put_real_block, two_transactions};
        use crate::proof::{sha256, L1_BOUNDARY_NOTE};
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

        // Slot 900,001 is in epoch 2. More validators than any default number of rows.
        let mut stakes = vec![
            ([0xA1u8; 32], [0xB1u8; 32], 80_000_000_000),
            ([0xA2u8; 32], [0xB2u8; 32], 19_999_999_401),
        ];
        stakes.extend((1..600u16).map(|n| {
            let mut key = [0xA3u8; 32];
            key[..2].copy_from_slice(&n.to_be_bytes());
            (key, sha256(&key), 1)
        }));
        db.put_epoch_vote_stakes(2, &stakes).unwrap();
        let bls_set = collect_epoch_bls_validators(
            2,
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
                    stake: 19_999_999_401,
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
        let [raw_tx, _] = two_transactions();
        let sig_bytes = id_of(&raw_tx);
        let parent = parent_block(&leader_seed, 900_000);
        db.put_block_proof(&parent).unwrap();
        let mut record = put_real_block(&db, &leader_seed, 900_001, &parent, &raw_tx);
        record.bank_hash = expected_bank_hash;
        db.put_block_proof(&record).unwrap();

        let alice = [0x19u8; 32];
        let sig_b58 = encode_signature(&sig_bytes);
        let tree_root = sha256(b"v2-tree-root-900001");
        // Build an authentic Light Protocol V1 StateMerkleTreeAccount buffer (height=26, roots cap=2, last_index=0).
        let h_v1: usize = 26;
        let changelog_entry_sz = ((33 * h_v1 + 7) / 8) * 8 + 8; // 872
        let filled_sz = h_v1 * 32; // 832
        let roots_off = 384 + filled_sz + changelog_entry_sz; // changelog_cap = 1
        let mut tree_data = vec![0u8; roots_off + 2 * 32];
        tree_data[0..8].copy_from_slice(&[0xac, 0x2b, 0xac, 0xba, 0x1d, 0x49, 0xdb, 0x54]);
        tree_data[224..232].copy_from_slice(&(h_v1 as u64).to_le_bytes());
        tree_data[232..240].copy_from_slice(&0u64.to_le_bytes());
        tree_data[240..248].copy_from_slice(&55u64.to_le_bytes());
        tree_data[248..256].copy_from_slice(&12u64.to_le_bytes());
        tree_data[288..296].copy_from_slice(&(h_v1 as u64).to_le_bytes());
        tree_data[296..304].copy_from_slice(&(h_v1 as u64).to_le_bytes());
        tree_data[304..312].copy_from_slice(&1u64.to_le_bytes());
        tree_data[312..320].copy_from_slice(&1u64.to_le_bytes());
        tree_data[336..344].copy_from_slice(&2u64.to_le_bytes());
        tree_data[344..352].copy_from_slice(&1u64.to_le_bytes());
        tree_data[352..360].copy_from_slice(&0u64.to_le_bytes());
        tree_data[360..368].copy_from_slice(&0u64.to_le_bytes());
        tree_data[roots_off..roots_off + 32].copy_from_slice(&tree_root);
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
                raw: raw_tx,
            }],
        )
        .unwrap();

        // Until the snapshot is in, nobody knows whether there is such an account.
        let early = client
            .get(format!("{base}/v1/proof/account/{}", encode_pubkey(&alice)))
            .send()
            .await
            .unwrap();
        assert_eq!(early.status(), StatusCode::SERVICE_UNAVAILABLE);
        let early: Value = early.json().await.unwrap();
        assert_eq!((&early["ok"], &early["exactSlot"]), (&Value::Bool(false), &serde_json::json!(0)));
        assert!(early.get("exists").is_none());
        complete_snapshot(&db, 900_001);

        // 1. /v1/alpenglow & /state/v1/alpenglow
        for p in ["/v1/alpenglow", "/state/v1/alpenglow"] {
            let r = client.get(format!("{base}{p}")).send().await.unwrap();
            assert_eq!(r.status(), StatusCode::OK);
            assert_eq!(r.headers().get("access-control-allow-origin").unwrap(), "*");
            let j: Value = r.json().await.unwrap();
            assert_eq!(j["ok"], true);
            assert_eq!(j["epoch"], 2);
            assert_eq!(j["totalValidators"], 601);
            assert_eq!(j["totalStakeLamports"], 100_000_000_000u64);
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
        assert_eq!(j_ep["epoch"], 2);
        assert_eq!(j_ep["totalValidators"], 601);
        assert_eq!(j_ep["totalStakeLamports"], 100_000_000_000u64);
        assert_eq!(j_ep["blsStakeCoverageBps"], 8_000);
        assert_eq!(j_ep["attestationPubkey"], rpc.proof_signer().pubkey_base58());
        let rows = j_ep["validators"].as_array().unwrap();
        assert_eq!(rows.len(), 601);
        assert_eq!(rows[0]["nodePubkey"], encode_pubkey(&[0xB1; 32]));
        assert_eq!((&rows[0]["blsRank"], &rows[1]["blsRank"]), (&serde_json::json!(0), &Value::Null));
        assert!(stakes.iter().all(|(vote, node, stake)| rows.iter().any(|row| {
            row["votePubkey"] == encode_pubkey(vote)
                && row["nodePubkey"] == encode_pubkey(node)
                && row["stake"] == *stake
        })));

        // An epoch that no snapshot has brought: its own number, and nothing that looks like a count.
        let other: Value = client
            .get(format!("{base}/v1/proof/epoch?epoch=3"))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!((&other["epoch"], &other["validators"]), (&serde_json::json!(3), &serde_json::json!([])));
        for name in ["totalValidators", "totalStakeLamports", "blsValidatorCount", "epochValidatorSetRoot"] {
            assert!(other[name].is_null(), "{name}");
        }
        assert_eq!(other["attestationPubkey"], rpc.proof_signer().pubkey_base58());

        // 4. /v1/proof/block/:slot
        let r_blk = client
            .get(format!("{base}/v1/proof/block/900001"))
            .send()
            .await
            .unwrap();
        assert_eq!(r_blk.status(), StatusCode::OK);
        assert_eq!(r_blk.headers().get("x-blood-proof-tier").unwrap(), PROOF_TIER_L1);
        let j_blk: Value = r_blk.json().await.unwrap();
        assert_eq!(j_blk["tier"], PROOF_TIER_L1);
        assert_eq!(j_blk["proofVersion"], 3);
        assert_eq!(j_blk["fecIndex"], 5);
        assert_eq!(j_blk["shredLeaf"]["slot"], 900_001);
        assert!(
            j_blk.get("attestationPubkey").is_none(),
            "Tier-1 L1 block proof must not inject unsigned attestationPubkey at top level"
        );
        assert_eq!(j_blk["unverified"]["fecSealVerified"], true);
        assert_eq!(j_blk["unverified"]["blockIdBranchVerified"], true);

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
        assert_eq!(j_tx["entrySets"].as_array().unwrap().len(), 2);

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
        assert_eq!(j_acc["proofVersion"], 2);
        assert_eq!(j_acc["unverified"]["l1BoundaryNote"], L1_BOUNDARY_NOTE);
        assert_eq!(j_acc["lastWriteSig"], sig_b58);
        assert_eq!(j_acc["unverified"]["verifiedByNode"], true);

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

    /// The site gets the tokens of a wallet also while something is missing, but it is told so, and every
    /// token account has the slot at which it was right.
    #[tokio::test]
    async fn the_token_list_says_what_is_missing_and_how_old_each_account_is() {
        use crate::exact_tests::{layer, record};

        let (base, state, _dir) = spawn_test_server("").await;
        let db = &state.db;
        let (alice, mint, sure, lost) = ([0x41u8; 32], [0x42u8; 32], [0x43u8; 32], [0x44u8; 32]);
        let row = |amount: u64| {
            let mut data = vec![0u8; 165];
            data[..32].copy_from_slice(&mint);
            data[32..64].copy_from_slice(&alice);
            data[64..72].copy_from_slice(&amount.to_le_bytes());
            data[108] = 1;
            StoredAccount {
                slot: 90,
                lamports: 2_039_280,
                owner: SPL_TOKEN_PROGRAM_ID,
                executable: false,
                rent_epoch: u64::MAX,
                sure: true,
                stale: false,
                data,
            }
        };
        let read = || async {
            let url = format!("{base}/state/tokens/{}", encode_pubkey(&alice));
            let list: serde_json::Value = reqwest::get(url).await.unwrap().json().await.unwrap();
            let mut tokens: Vec<(String, u64, bool)> = list["tokens"]
                .as_array()
                .unwrap()
                .iter()
                .map(|token| {
                    let amount = token["amount"].as_str().unwrap().to_string();
                    (amount, token["slot"].as_u64().unwrap(), token["exact"] == true)
                })
                .collect();
            tokens.sort();
            (list["exactSlot"].as_u64().unwrap(), list["complete"] == true, tokens)
        };
        let token = |amount: &str, slot: u64, exact: bool| (amount.to_string(), slot, exact);

        // The full snapshot is still coming in: these are accounts of a layer, there may be more.
        db.put_accounts_batch(&[(lost, row(7))]).unwrap();
        db.apply_layer(layer(80, 100, &[(sure, row(5))]), false).unwrap();
        assert_eq!(read().await, (100, false, vec![token("5", 100, true), token("7", 90, false)]));

        complete_snapshot(db, 100);
        assert_eq!(read().await, (100, true, vec![token("5", 100, true), token("7", 100, true)]));

        // A block writes one of them, and the next layer begins only after that block.
        record(db, 101, 100, &[lost]);
        record(db, 102, 101, &[sure]);
        db.apply_layer(layer(101, 102, &[(sure, row(6))]), false).unwrap();
        assert_eq!(read().await, (102, false, vec![token("6", 102, true), token("7", 100, true)]));
    }

    #[tokio::test]
    async fn the_token_list_writes_each_amount_the_way_its_mint_says() {
        use crate::db::SYSVAR_CLOCK_ID;
        use crate::rpc::units::tests::{mint_with, multiplier};
        use serde_json::json;

        let (base, state, _dir) = spawn_test_server("").await;
        let (alice, plain, shares, unknown) = ([0x41u8; 32], [0x42u8; 32], [0x43u8; 32], [0x44u8; 32]);
        let row = |mint: [u8; 32], amount: u64| {
            let mut data = vec![0u8; 165];
            data[..32].copy_from_slice(&mint);
            data[32..64].copy_from_slice(&alice);
            data[64..72].copy_from_slice(&amount.to_le_bytes());
            data[108] = 1;
            StoredAccount { slot: 90, data, ..mint_with(0, 0, &[]) }
        };
        let clock = |now: i64| {
            let data = [&[0; 32][..], &now.to_le_bytes()].concat();
            (SYSVAR_CLOCK_ID, StoredAccount { data, ..mint_with(0, 0, &[]) })
        };
        // The shares are split by ten when the clock shows 1,000.
        let split = StoredAccount { slot: 90, ..mint_with(8, 1, &[multiplier(1.0, 1_000, 10.0)]) };
        snapshot(&state.db, 100, &[
            (plain, StoredAccount { slot: 90, ..mint_with(6, 1, &[]) }),
            (shares, split),
            ([1; 32], row(plain, 2_500_000)),
            ([2; 32], row(shares, 150_000_000)),
            ([3; 32], row(unknown, 7)),
            clock(999),
        ]);
        let read = || async {
            let url = format!("{base}/state/tokens/{}", encode_pubkey(&alice));
            let list: Value = reqwest::get(url).await.unwrap().json().await.unwrap();
            let of = |token: &Value| ["amount", "decimals", "uiAmountString"].map(|name| token[name].clone());
            list["tokens"].as_array().unwrap().iter().map(of).collect::<Vec<_>>()
        };
        let expected = |shown: &str| {
            [
                [json!("150000000"), json!(8), json!(shown)],
                [json!("2500000"), json!(6), json!("2.5")],
                [json!("7"), Value::Null, Value::Null],
            ]
        };
        assert_eq!(read().await, expected("1.5"));
        snapshot(&state.db, 101, &[clock(1_000)]);
        assert_eq!(read().await, expected("15"));

        // An amount that is right at an older slot is not multiplied by what the mint says now.
        crate::exact_tests::record(&state.db, 102, 101, &[[2; 32]]);
        crate::exact_tests::record(&state.db, 103, 102, &[]);
        let next = crate::exact_tests::layer(102, 103, &[clock(1_001)]);
        state.db.apply_layer(next, false).unwrap();
        assert_eq!(read().await[0], [json!("150000000"), json!(8), Value::Null]);
    }

    /// What the proof routes serve has to hold in the verifier that visitors use, so it is kept in the file
    /// that `packages/verify/verify.test.ts` checks. With `UPDATE_PROOF_FIXTURE=1` this test writes it anew.
    #[tokio::test]
    async fn the_served_proofs_are_the_ones_that_the_verifier_checks() {
        use crate::manifest::{collect_epoch_bls_validators, VoteAccountStake};
        use crate::proof::encode_block_shred_leaves_payload;
        use crate::proof::tests::{id_of, parent_block, real_block, signed_transaction};

        let (base, state, _dir) = spawn_test_server("").await;
        let db = &state.db;
        let slot = 487_000_001;
        let epoch = slot / 432_000;
        // The newest form of a transaction goes over the end of an FEC set.
        let single = signed_transaction(&[0x31; 32], None, &[0x0c; 32], b"a memo");
        let split = signed_transaction(&[0x32; 32], Some(1), &[0x0c; 32], &[0x55; 700]);
        let seed = [0x77; 32];
        let parent = parent_block(&seed, slot - 1);
        let (record, shreds) = real_block(&seed, slot, &parent, &single, &split);
        db.put_block_proof(&parent).unwrap();
        db.put_block_proof(&record).unwrap();
        db.put_block_shred_leaves(slot, &encode_block_shred_leaves_payload(&shreds))
            .unwrap();

        let validators = [
            ([0xA1; 32], record.leader, 70_000_000_000, Some([0x99; 48])),
            ([0xA2; 32], [0xB2; 32], 90_000_000_000, None),
        ]
        .map(|(vote_pubkey, node_pubkey, stake, bls_pubkey)| VoteAccountStake {
            vote_pubkey,
            node_pubkey,
            stake,
            bls_pubkey,
        });
        let stakes: Vec<_> = validators
            .iter()
            .map(|v| (v.vote_pubkey, v.node_pubkey, v.stake))
            .collect();
        db.put_epoch_vote_stakes(epoch, &stakes).unwrap();
        state.schedule.set_active_bls_set(collect_epoch_bls_validators(epoch, &validators));

        let (alice, nobody) = ([0x19u8; 32], [0x1Au8; 32]);
        let tx = |raw: &[u8], tx_index| StoredTx {
            signature: id_of(raw),
            slot,
            tx_index,
            block_time: 1_798_000_000,
            fee: 5_000,
            err: None,
            exec_verified: true,
            signers: vec![alice],
            writable: vec![alice],
            programs: vec![SYSTEM_PROGRAM_ID],
            raw: raw.to_vec(),
        };
        db.put_block_and_txs(
            &StoredBlock {
                slot,
                blockhash: encode_pubkey(&record.last_blockhash),
                parent_slot: slot - 1,
                block_time: 1_798_000_000,
                tx_count: 2,
                signatures: [&single, &split].map(|raw| encode_signature(&id_of(raw))).to_vec(),
            },
            &[tx(&single, 0), tx(&split, 1)],
        )
        .unwrap();
        db.put_account(
            &alice,
            &StoredAccount {
                slot,
                // More than a JavaScript number can hold.
                lamports: 12_345_678_901_234_567,
                owner: SYSTEM_PROGRAM_ID,
                executable: false,
                rent_epoch: u64::MAX,
                sure: true,
                stale: false,
                data: vec![7; 40],
            },
        )
        .unwrap();
        complete_snapshot(db, slot);

        let mut served = serde_json::Map::new();
        for (name, path) in [
            ("epoch", "epoch".to_string()),
            ("block", "block/latest".to_string()),
            ("transaction", format!("tx/{}", encode_signature(&id_of(&single)))),
            ("splitTransaction", format!("tx/{}", encode_signature(&id_of(&split)))),
            ("account", format!("account/{}", encode_pubkey(&alice))),
            ("noAccount", format!("account/{}", encode_pubkey(&nobody))),
        ] {
            let resp = reqwest::get(format!("{base}/v1/proof/{path}")).await.unwrap();
            assert_eq!(resp.status(), StatusCode::OK, "{name}");
            served.insert(name.to_string(), resp.json().await.unwrap());
        }

        let file = concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../packages/verify/fixtures/served-proofs.json"
        );
        if std::env::var_os("UPDATE_PROOF_FIXTURE").is_some() {
            std::fs::create_dir_all(std::path::Path::new(file).parent().unwrap()).unwrap();
            let text = serde_json::to_string_pretty(&served).unwrap();
            std::fs::write(file, text + "\n").unwrap();
        }
        let mut kept = serde_json::from_str(&std::fs::read_to_string(file).unwrap()).unwrap();
        // The key of the test server and the time are new in every run.
        for proofs in [&mut served, &mut kept] {
            proofs["epoch"]["attestationPubkey"].take();
            for name in ["account", "noAccount"] {
                for field in ["attestationPubkey", "timestampMs", "payloadHash", "signature"] {
                    assert!(!proofs[name]["receipt"][field].take().is_null(), "{name} {field}");
                }
            }
        }
        assert_eq!(served, kept, "write the file anew and run the tests of packages/verify");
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

        // 2. CF-Connecting-IP is trusted ONLY when forwarded from an official Cloudflare peer IP!
        for _ in 0..2 {
            let resp = client
                .get(format!("{base}/state/health"))
                .header("cf-connecting-ip", "203.0.113.10")
                .header("x-forwarded-for", "203.0.113.10, 104.16.10.20")
                .send()
                .await
                .unwrap();
            assert_eq!(resp.status(), StatusCode::OK);
        }

        let limited = client
            .get(format!("{base}/state/health"))
            .header("cf-connecting-ip", "203.0.113.10")
            .header("x-blood-real-peer", "172.64.5.9")
            .send()
            .await
            .unwrap();
        assert_eq!(limited.status(), StatusCode::TOO_MANY_REQUESTS);
        assert_eq!(limited.headers().get("retry-after").unwrap(), "1");
        let body: Value = limited.json().await.unwrap();
        assert_eq!(body["error"]["code"], -32005);

        // 3. A different direct external IP via Caddy X-Forwarded-For uses rightmost real remote IP.
        let other = client
            .get(format!("{base}/state/health"))
            .header("x-forwarded-for", "10.0.0.1, 198.51.100.42")
            .send()
            .await
            .unwrap();
        assert_eq!(other.status(), StatusCode::OK);

        // 4. Loopback header NEVER sets exempt_loopback=true; direct loopback without headers DOES.
        let mut h_v6 = HeaderMap::new();
        h_v6.insert("x-forwarded-for", HeaderValue::from_static("::1"));
        let v6_id = resolve_rate_limit_identity(
            &h_v6,
            Some(SocketAddr::from((Ipv4Addr::LOCALHOST, 12345))),
            false,
        );
        assert_eq!(v6_id.client_ip, IpAddr::V6(Ipv6Addr::LOCALHOST));
        assert!(!v6_id.exempt_loopback);

        // Direct arbitrary public peer ignores ALL forwarding headers completely!
        let mut spoof_hdrs = HeaderMap::new();
        spoof_hdrs.insert("cf-connecting-ip", HeaderValue::from_static("127.0.0.1"));
        spoof_hdrs.insert("x-forwarded-for", HeaderValue::from_static("127.0.0.1, 104.16.0.1"));
        spoof_hdrs.insert("x-blood-real-peer", HeaderValue::from_static("104.16.0.1"));
        let attacker_peer = SocketAddr::from(([198, 51, 100, 9], 54321));
        let attacker_id = resolve_rate_limit_identity(&spoof_hdrs, Some(attacker_peer), false);
        assert_eq!(attacker_id.client_ip, IpAddr::V4(Ipv4Addr::new(198, 51, 100, 9)));
        assert!(!attacker_id.exempt_loopback);

        // Official Cloudflare IPv4 & IPv6 CIDR verification.
        assert!(is_cloudflare_ip("173.245.48.1".parse().unwrap()));
        assert!(is_cloudflare_ip("104.16.0.1".parse().unwrap()));
        assert!(is_cloudflare_ip("172.64.0.1".parse().unwrap()));
        assert!(is_cloudflare_ip("131.0.72.1".parse().unwrap()));
        assert!(is_cloudflare_ip("2606:4700::1".parse().unwrap()));
        assert!(is_cloudflare_ip("2a06:98c0::1".parse().unwrap()));
        assert!(is_cloudflare_ip("::ffff:104.16.0.5".parse().unwrap()));
        assert!(!is_cloudflare_ip("198.51.100.9".parse().unwrap()));
        assert!(!is_cloudflare_ip("127.0.0.1".parse().unwrap()));
        assert!(!is_cloudflare_ip("::1".parse().unwrap()));
        assert!(!is_cloudflare_ip("8.8.8.8".parse().unwrap()));

        srv.abort();
    }

    #[tokio::test]
    async fn v1_proof_block_latest_and_prestate_trace_metadata() {
        use crate::manifest::{collect_epoch_bls_validators, VoteAccountStake};
        use crate::proof::encode_block_shred_leaves_payload;
        use crate::proof::tests::{parent_block, put_real_block, real_block, two_transactions};

        let dir = tempdir().unwrap();
        let db = Arc::new(StateDb::open(dir.path(), 32).unwrap());
        let hub = Arc::new(SubscriptionHub::new());
        let zk = Arc::new(ZkWatcher::new());
        let jito = Arc::new(JitoRelay::new(JitoConfig::default()).unwrap());
        let schedule = Arc::new(ScheduleManager::new());

        // Slot 910,005 is in epoch 2.
        let bls_set = collect_epoch_bls_validators(
            2,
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

        // The newest block is 910_006, but its shreds are still on their way.
        let leader_seed = [0x44u8; 32];
        let parent = parent_block(&leader_seed, 910_000);
        db.put_block_proof(&parent).unwrap();
        let [one, two] = two_transactions();
        let latest = put_real_block(&db, &leader_seed, 910_005, &parent, &one);
        let (newer, newer_shreds) = real_block(&leader_seed, 910_006, &latest, &one, &two);
        db.put_block_proof(&newer).unwrap();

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
        assert_eq!(body["shredLeaf"]["slot"], 910_005);
        // Nothing stands beside the proof that it does not prove.
        assert!(body.get("attestationPubkey").is_none());
        assert!(body.get("epoch").is_none() && body.get("epochValidatorSetRoot").is_none());
        assert_eq!(body["unverified"]["epoch"], 2);
        assert_eq!(body["unverified"]["epochValidatorSetRoot"], expected_epoch_root);
        let authority = rpc.epoch_validators(None, None).await.unwrap();
        assert_eq!(authority["latestProofSlot"], 910_005);

        // The proof of a block is there when its shreds are, and "not yet" is never kept by a cache.
        let ask = |slot: u64| client.get(format!("http://{addr}/v1/proof/block/{slot}")).send();
        let early = ask(910_006).await.unwrap();
        assert_eq!(early.status(), StatusCode::NOT_FOUND);
        assert_eq!(early.headers()["cache-control"], "no-store");
        assert_eq!(early.headers()["retry-after"], "1");
        assert!(early.headers().get("x-blood-proof-tier").is_none());
        let why: Value = early.json().await.unwrap();
        assert_eq!(
            why,
            serde_json::json!({
                "ok": false,
                "error": "The proof of slot 910006 is not stored yet",
                "slot": 910_006,
                "retryAfterMs": 1_000,
            })
        );
        db.put_block_shred_leaves(910_006, &encode_block_shred_leaves_payload(&newer_shreds))
            .unwrap();
        let there = ask(910_006).await.unwrap();
        assert_eq!(there.status(), StatusCode::OK);
        assert!(there.headers()["cache-control"].to_str().unwrap().contains("immutable"));

        // An old block has none. It must not get a receipt that looks like one.
        db.put_block_and_txs(
            &StoredBlock {
                slot: 900_000,
                blockhash: encode_pubkey(&[9; 32]),
                parent_slot: 899_999,
                block_time: 1_760_900_000,
                tx_count: 0,
                signatures: Vec::new(),
            },
            &[],
        )
        .unwrap();
        let gone = ask(900_000).await.unwrap();
        assert_eq!(gone.status(), StatusCode::NOT_FOUND);
        assert!(gone.headers().get("retry-after").is_none());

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

        // Without undo-ring entries -> historical trace MUST refuse tip replay with 422 PRESTATE_UNAVAILABLE!
        let missing_pre_err = prepare_trace_from_db(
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
            None,
        )
        .err()
        .expect("missing pre-state must return PRESTATE_UNAVAILABLE error");
        assert_eq!(missing_pre_err.status, StatusCode::UNPROCESSABLE_ENTITY);
        assert_eq!(missing_pre_err.code, Some("PRESTATE_UNAVAILABLE"));
        assert_eq!(missing_pre_err.state_mode, Some("unavailable"));

        // Explicit `stateMode: "tip_replay"` (POST /v1/trace/replay opt-in) still works when requested explicitly.
        let tip_prep = prepare_trace_from_db(
            db.as_ref(),
            raw_tx.clone(),
            910_005,
            1_760_910_005,
            Some(encode_signature(&sig)),
            true,
            Some("tip_replay"),
            None,
            Vec::new(),
            Some(false),
            None,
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

    #[test]
    fn a_replay_tells_at_which_slot_its_accounts_are_right() {
        use crate::solana::BPF_LOADER_UPGRADEABLE;
        use crate::types::ALT_PROGRAM_ID;

        let dir = tempfile::tempdir().unwrap();
        let db = StateDb::open(dir.path(), 16).unwrap();
        let (payer, program, program_data, table, paid) =
            ([0x11u8; 32], [0x22u8; 32], [0x23u8; 32], [0x33u8; 32], [0x44u8; 32]);
        let raw = build_test_v0_tx_with_alt_and_upgradeable([0x55; 64], payer, program, table);
        let account = |lamports: u64, owner: [u8; 32], data: Vec<u8>| StoredAccount {
            slot: 100,
            lamports,
            owner,
            executable: false,
            rent_epoch: 0,
            sure: true,
            stale: false,
            data,
        };
        let own = |key: [u8; 32], lamports: u64| (key, account(lamports, SYSTEM_PROGRAM_ID, Vec::new()));
        let run = |mode: Option<&str>, overrides: Vec<([u8; 32], StoredAccount)>| {
            prepare_trace_from_db(&db, raw.clone(), 105, 0, None, false, mode, None, overrides, None, None).unwrap()
        };
        let lamports = |run: &PreparedTraceInput, key: [u8; 32]| {
            let sent: Value = serde_json::from_slice(&run.stdin_json).unwrap();
            let sent = sent["accounts"].as_array().unwrap().iter().find(|a| a["pubkey"] == encode_pubkey(&key));
            sent.and_then(|account| account["lamports"].as_u64())
        };

        // Nobody knows yet whether these are all accounts, and at which slot they are right.
        let program_row = [&2u32.to_le_bytes()[..], &program_data].concat();
        let table_row = [&[0u8; 56][..], &paid].concat();
        let all = [
            own(payer, 7),
            own(paid, 8),
            (program, account(1, BPF_LOADER_UPGRADEABLE, program_row)),
            (program_data, account(1, BPF_LOADER_UPGRADEABLE, vec![3; 61])),
            (table, account(1, ALT_PROGRAM_ID, table_row)),
        ];
        db.put_accounts_batch(&all).unwrap();
        let early = run(None, Vec::new());
        assert_eq!((early.state_mode, early.accounts_slot, early.program_data_loaded), ("tip_replay", None, 1));

        complete_snapshot(&db, 100);
        let now = run(None, Vec::new());
        assert_eq!((now.state_mode, now.accounts_slot, now.program_data_loaded), ("pre_state", Some(100), 1));
        // A run also takes the clock and the slot hashes, which every block writes. So all accounts are taken as they
        // were at the exact slot, and the answer does not claim to be from the newest block.
        block(&db, 101, 100, &[paid]);
        let later = run(None, Vec::new());
        assert_eq!((later.state_mode, later.accounts_slot, lamports(&later, paid)), ("pre_state", Some(100), Some(8)));
        // What the caller brings along himself counts, whatever we know of it.
        let brought = run(None, vec![own(paid, 9)]);
        assert_eq!((brought.state_mode, lamports(&brought, paid)), ("pre_state", Some(9)));

        // An answer from accounts that are far behind is not called the state before the transaction.
        block(&db, 101 + exact::MAX_EXACT_LAG_SLOTS, 101, &[[9; 32]]);
        let old = run(None, Vec::new());
        assert_eq!((old.state_mode, old.accounts_slot, lamports(&old, payer)), ("tip_replay", None, Some(7)));
        assert_eq!(run(Some("tip_replay"), Vec::new()).state_mode, "tip_replay");
    }

    #[test]
    fn the_sysvars_of_a_replay_are_real_ones() {
        for key in TRACE_SYSVARS {
            assert!(encode_pubkey(&key).starts_with("Sysvar") && crate::db::is_non_mutable_reserved_key(&key));
        }
    }

    #[tokio::test]
    async fn tdd_2d_state_and_v1_routes_emit_exec_verified_and_honest_unknown_status() {
        let (base, state, _dir) = spawn_test_server("").await;
        let client = reqwest::Client::new();

        let signer = [0x61u8; 32];
        let mut sig_unver = [0u8; 64];
        sig_unver[0] = 0xAA;
        let mut sig_ok = [0u8; 64];
        sig_ok[0] = 0xBB;
        let mut sig_fail = [0u8; 64];
        sig_fail[0] = 0xCC;

        let sig_unver_b58 = encode_signature(&sig_unver);
        let sig_ok_b58 = encode_signature(&sig_ok);
        let sig_fail_b58 = encode_signature(&sig_fail);

        state
            .db
            .put_block_and_txs(
                &StoredBlock {
                    slot: 420_001,
                    blockhash: encode_pubkey(&[0x77; 32]),
                    parent_slot: 420_000,
                    block_time: 1_760_420_001,
                    tx_count: 3,
                    signatures: vec![
                        sig_unver_b58.clone(),
                        sig_ok_b58.clone(),
                        sig_fail_b58.clone(),
                    ],
                },
                &[
                    StoredTx {
                        signature: sig_unver,
                        slot: 420_001,
                        tx_index: 0,
                        block_time: 1_760_420_001,
                        fee: 5_000,
                        err: None,
                        exec_verified: false,
                        signers: vec![signer],
                        writable: vec![signer],
                        programs: vec![SYSTEM_PROGRAM_ID],
                        raw: vec![1, 2, 3],
                    },
                    StoredTx {
                        signature: sig_ok,
                        slot: 420_001,
                        tx_index: 1,
                        block_time: 1_760_420_001,
                        fee: 5_000,
                        err: None,
                        exec_verified: true,
                        signers: vec![signer],
                        writable: vec![signer],
                        programs: vec![SYSTEM_PROGRAM_ID],
                        raw: vec![4, 5, 6],
                    },
                    StoredTx {
                        signature: sig_fail,
                        slot: 420_001,
                        tx_index: 2,
                        block_time: 1_760_420_001,
                        fee: 5_000,
                        err: Some(r#"{"Custom":7}"#.to_string()),
                        exec_verified: true,
                        signers: vec![signer],
                        writable: vec![signer],
                        programs: vec![SYSTEM_PROGRAM_ID],
                        raw: vec![7, 8, 9],
                    },
                ],
            )
            .unwrap();

        // 1. /state/tx/:sig MUST include execVerified + status and NEVER emit err: null for unverified tx!
        let r_unver: Value = client
            .get(format!("{base}/state/tx/{sig_unver_b58}"))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(r_unver["execVerified"], false);
        assert_eq!(r_unver["status"], "unknown");
        assert!(
            r_unver.as_object().unwrap().get("err").is_none(),
            "unverified /state/tx MUST NOT emit err: null pretending success, got: {r_unver}"
        );

        let r_ok: Value = client
            .get(format!("{base}/state/tx/{sig_ok_b58}"))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(r_ok["execVerified"], true);
        assert_eq!(r_ok["status"], "ok");
        assert!(r_ok["err"].is_null());

        let r_fail: Value = client
            .get(format!("{base}/state/tx/{sig_fail_b58}"))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(r_fail["execVerified"], true);
        assert_eq!(r_fail["status"], "failed");
        assert_eq!(r_fail["err"]["Custom"], 7);

        // 2. /state/block/:slot MUST include per-tx execVerified & status!
        let r_blk: Value = client
            .get(format!("{base}/state/block/420001"))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        let blk_txs = r_blk["transactions"].as_array().expect("block transactions array");
        assert_eq!(blk_txs.len(), 3);
        assert_eq!(blk_txs[0]["execVerified"], false);
        assert_eq!(blk_txs[0]["status"], "unknown");
        assert!(blk_txs[0].as_object().unwrap().get("err").is_none());
        assert_eq!(blk_txs[1]["execVerified"], true);
        assert_eq!(blk_txs[1]["status"], "ok");
        assert_eq!(blk_txs[2]["execVerified"], true);
        assert_eq!(blk_txs[2]["status"], "failed");

        // 3. /state/signatures/:address MUST include execVerified & status without err: null for unverified!
        let r_sigs: Value = client
            .get(format!("{base}/state/signatures/{}", encode_pubkey(&signer)))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        let unver_row = r_sigs["signatures"]
            .as_array()
            .unwrap()
            .iter()
            .find(|row| row["signature"] == sig_unver_b58)
            .expect("unverified sig row");
        assert_eq!(unver_row["execVerified"], false);
        assert_eq!(unver_row["status"], "unknown");
        assert!(unver_row.as_object().unwrap().get("err").is_none());

        // 3b. /state/address/:address and POST /state/statuses MUST also include execVerified & status!
        let r_addr: Value = client
            .get(format!("{base}/state/address/{}", encode_pubkey(&signer)))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        let addr_unver = r_addr["signatures"]
            .as_array()
            .unwrap()
            .iter()
            .find(|row| row["signature"] == sig_unver_b58)
            .expect("address unverified row");
        assert_eq!(addr_unver["execVerified"], false);
        assert_eq!(addr_unver["status"], "unknown");
        assert!(addr_unver.as_object().unwrap().get("err").is_none());

        let r_statuses: Value = client
            .post(format!("{base}/state/statuses"))
            .body(format!("{sig_unver_b58},{sig_ok_b58},{sig_fail_b58}"))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(r_statuses["statuses"][0]["execVerified"], false);
        assert_eq!(r_statuses["statuses"][0]["status"], "unknown");
        assert!(r_statuses["statuses"][0].as_object().unwrap().get("err").is_none());
        assert_eq!(r_statuses["statuses"][1]["execVerified"], true);
        assert_eq!(r_statuses["statuses"][1]["status"], "ok");
        assert!(r_statuses["statuses"][1]["err"].is_null());
        assert_eq!(r_statuses["statuses"][2]["execVerified"], true);
        assert_eq!(r_statuses["statuses"][2]["status"], "failed");

        // 4. /v1/tx/:sig and /v1/block/:slot MUST include explicit execVerified & status!
        let v1_tx_unver: Value = client
            .get(format!("{base}/v1/tx/{sig_unver_b58}"))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(v1_tx_unver["execVerified"], false);
        assert_eq!(v1_tx_unver["status"], "unknown");

        let v1_blk: Value = client
            .get(format!("{base}/v1/block/420001"))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        let v1_blk_txs = v1_blk["transactions"].as_array().unwrap();
        assert_eq!(v1_blk_txs[0]["execVerified"], false);
        assert_eq!(v1_blk_txs[0]["status"], "unknown");
        assert_eq!(v1_blk_txs[1]["execVerified"], true);
        assert_eq!(v1_blk_txs[1]["status"], "ok");
        assert_eq!(v1_blk_txs[2]["execVerified"], true);
        assert_eq!(v1_blk_txs[2]["status"], "failed");

        // 5. /v1/overview MUST enrich object tx rows with explicit execVerified & honest status
        //    (never pretending ok: true or err: null for unverified rows)!
        let ov_unver = sig_unver_b58.clone();
        let ov_ok = sig_ok_b58.clone();
        let ov_fail = sig_fail_b58.clone();
        let mock_ov_router = Router::new().route(
            "/market/explorer/overview",
            get(move || {
                let u = ov_unver.clone();
                let o = ov_ok.clone();
                let f = ov_fail.clone();
                async move {
                    Json(serde_json::json!({
                        "slot": 420_001u64,
                        "blocks": [],
                        "txs": [
                            { "signature": u, "ok": true, "err": Value::Null },
                            { "signature": o },
                            { "signature": f }
                        ]
                    }))
                }
            }),
        );
        let mock_ov_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let mock_ov_addr = mock_ov_listener.local_addr().unwrap();
        let mock_ov_srv = tokio::spawn(async move {
            let _ = axum::serve(mock_ov_listener, mock_ov_router).await;
        });

        let ov_rpc = Arc::new(RpcEngine::new(
            Arc::clone(&state.db),
            Arc::clone(&state.jito),
            Arc::clone(&state.schedule),
            format!("http://{mock_ov_addr}"),
            String::new(),
        ));
        let ov_state = Arc::new(AppState {
            db: Arc::clone(&state.db),
            hub: Arc::clone(&state.hub),
            zk: Arc::clone(&state.zk),
            jito: Arc::clone(&state.jito),
            schedule: Arc::clone(&state.schedule),
            rpc: ov_rpc,
            send_key: String::new(),
            snapshot_progress: Arc::new(RwLock::new(SnapshotProgress::default())),
            snapshot_active: Arc::new(AtomicBool::new(false)),
            snapshot_config: SnapshotConfig::default(),
            trace: Arc::clone(&state.trace),
        });
        let ov_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let ov_addr = ov_listener.local_addr().unwrap();
        let ov_srv = tokio::spawn(async move {
            let _ = axum::serve(ov_listener, build_router(ov_state)).await;
        });

        let v1_ov: Value = client
            .get(format!("http://{ov_addr}/v1/overview"))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        let ov_txs = v1_ov["txs"].as_array().unwrap();
        assert_eq!(ov_txs[0]["execVerified"], false);
        assert_eq!(ov_txs[0]["status"], "unknown");
        assert!(ov_txs[0].as_object().unwrap().get("ok").is_none());
        assert!(ov_txs[0].as_object().unwrap().get("err").is_none());
        assert_eq!(ov_txs[1]["execVerified"], true);
        assert_eq!(ov_txs[1]["status"], "ok");
        assert_eq!(ov_txs[2]["execVerified"], true);
        assert_eq!(ov_txs[2]["status"], "failed");

        ov_srv.abort();
        mock_ov_srv.abort();
    }

    #[tokio::test]
    async fn tdd_5_trace_refuses_tip_replay_with_422_and_queues_concurrent_requests() {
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
            String::new(),
            String::new(),
        ));

        let payer = [0x44u8; 32];
        let sig = [0x88u8; 64];
        let sig_b58 = encode_signature(&sig);
        let mut raw_tx = Vec::new();
        raw_tx.push(1);
        raw_tx.extend_from_slice(&sig);
        raw_tx.extend_from_slice(&[1, 0, 1]);
        raw_tx.push(2);
        raw_tx.extend_from_slice(&payer);
        raw_tx.extend_from_slice(&SYSTEM_PROGRAM_ID);
        raw_tx.extend_from_slice(&[0xABu8; 32]);
        raw_tx.push(0);

        // Tip state is at slot 920_010 while tx executed at slot 920_005 (outside pre-state undo ring!).
        db.put_accounts_batch(&[
            (
                payer,
                StoredAccount {
                    slot: 920_010,
                    lamports: 100,
                    owner: SYSTEM_PROGRAM_ID,
                    executable: false,
                    rent_epoch: 0,
                    sure: true,
                    stale: false,
                    data: Vec::new(),
                },
            ),
            (
                SYSTEM_PROGRAM_ID,
                StoredAccount {
                    slot: 920_000,
                    lamports: 1,
                    owner: [0u8; 32],
                    executable: true,
                    rent_epoch: 0,
                    sure: true,
                    stale: false,
                    data: Vec::new(),
                },
            ),
        ])
        .unwrap();
        db.put_block_and_txs(
            &StoredBlock {
                slot: 920_005,
                blockhash: encode_pubkey(&[0xABu8; 32]),
                parent_slot: 920_004,
                block_time: 1_760_920_005,
                tx_count: 1,
                signatures: vec![sig_b58.clone()],
            },
            &[StoredTx {
                signature: sig,
                slot: 920_005,
                tx_index: 0,
                block_time: 1_760_920_005,
                fee: 5_000,
                err: None,
                exec_verified: true,
                signers: vec![payer],
                writable: vec![payer],
                programs: vec![SYSTEM_PROGRAM_ID],
                raw: raw_tx,
            }],
        )
        .unwrap();

        #[cfg(unix)]
        let mock_svm_path = {
            use std::os::unix::fs::PermissionsExt;
            let p = dir.path().join("queued-mock-svm");
            std::fs::write(
                &p,
                "#!/bin/sh\nsleep 0.06\nprintf '{\"ok\":true,\"err\":null,\"units_consumed\":500}\\n'\n",
            )
            .unwrap();
            std::fs::set_permissions(&p, std::fs::Permissions::from_mode(0o755)).unwrap();
            p
        };
        #[cfg(not(unix))]
        let mock_svm_path = dir.path().join("missing-svm");

        let state = Arc::new(AppState {
            db: Arc::clone(&db),
            hub,
            zk,
            jito,
            schedule,
            rpc,
            send_key: String::new(),
            snapshot_progress: Arc::new(RwLock::new(SnapshotProgress::default())),
            snapshot_active: Arc::new(AtomicBool::new(false)),
            snapshot_config: SnapshotConfig::default(),
            trace: Arc::new(TracePhysicsRuntime::with_full_config(
                mock_svm_path,
                2,
                TRACE_MAX_QUEUE_DEPTH,
                LONG,
                LONG,
            )),
        });
        let router = build_router(Arc::clone(&state));
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let srv = tokio::spawn(async move {
            let _ = axum::serve(listener, router).await;
        });

        let client = reqwest::Client::new();
        let url = format!("http://{addr}/v1/trace/{sig_b58}");

        // 1. Without pre-state in the 256-slot undo ring -> MUST return 422 PRESTATE_UNAVAILABLE!
        let r_unavail = client.get(&url).send().await.unwrap();
        assert_eq!(
            r_unavail.status(),
            StatusCode::UNPROCESSABLE_ENTITY,
            "missing pre-state MUST return HTTP 422 instead of inaccurate tip-state replay"
        );
        let j_unavail: Value = r_unavail.json().await.unwrap();
        assert_eq!(j_unavail["ok"], false);
        assert_eq!(j_unavail["code"], "PRESTATE_UNAVAILABLE");
        assert_eq!(j_unavail["stateMode"], "unavailable");

        // 2. Now seed pre-state undo ring and fire 4 simultaneous requests against max_concurrency=2:
        //    bounded async wait queue MUST let all 4 succeed (zero premature 429)!
        #[cfg(unix)]
        {
            db.record_account_prestate(
                920_005,
                payer,
                Some(StoredAccount {
                    slot: 920_004,
                    lamports: 9_000_000,
                    owner: SYSTEM_PROGRAM_ID,
                    executable: false,
                    rent_epoch: 0,
                    sure: true,
                    stale: false,
                    data: Vec::new(),
                }),
            );
            let (r1, r2, r3, r4) = tokio::join!(
                client.get(&url).send(),
                client.get(&url).send(),
                client.get(&url).send(),
                client.get(&url).send()
            );
            for (idx, r) in [r1, r2, r3, r4].into_iter().enumerate() {
                let resp = r.unwrap();
                assert_eq!(
                    resp.status(),
                    StatusCode::OK,
                    "queued trace request #{idx} must wait in bounded queue and succeed, not 429"
                );
            }
        }

        srv.abort();
    }

    #[tokio::test]
    async fn tdd_8_spoofed_cf_connecting_ip_loopback_cannot_bypass_rate_limit() {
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

        // 1. Spoofed `CF-Connecting-IP: 127.0.0.1` MUST NOT exempt client from rate limiting!
        for _ in 0..2 {
            let resp = client
                .get(format!("{base}/state/health"))
                .header("cf-connecting-ip", "127.0.0.1")
                .header("x-forwarded-for", "198.51.100.55")
                .send()
                .await
                .unwrap();
            assert_eq!(resp.status(), StatusCode::OK);
        }
        let blocked = client
            .get(format!("{base}/state/health"))
            .header("cf-connecting-ip", "127.0.0.1")
            .header("x-forwarded-for", "198.51.100.55")
            .send()
            .await
            .unwrap();
        assert_eq!(
            blocked.status(),
            StatusCode::TOO_MANY_REQUESTS,
            "spoofed CF-Connecting-IP: 127.0.0.1 MUST NOT bypass rate limit!"
        );

        // 2. Direct attacker rotating fake CF-Connecting-IP behind non-Cloudflare XFF MUST STILL hit 429!
        for fake_ip in ["203.0.113.1", "203.0.113.2"] {
            let resp = client
                .get(format!("{base}/state/health"))
                .header("cf-connecting-ip", fake_ip)
                .header("x-forwarded-for", "198.51.100.88")
                .send()
                .await
                .unwrap();
            assert_eq!(resp.status(), StatusCode::OK);
        }
        let rotated_blocked = client
            .get(format!("{base}/state/health"))
            .header("cf-connecting-ip", "203.0.113.3")
            .header("x-forwarded-for", "198.51.100.88")
            .send()
            .await
            .unwrap();
        assert_eq!(
            rotated_blocked.status(),
            StatusCode::TOO_MANY_REQUESTS,
            "rotating CF-Connecting-IP from non-Cloudflare peer MUST be ignored and hit 429"
        );

        // 3. Even a bare spoofed `CF-Connecting-IP: 127.0.0.1` with NO XFF MUST NOT bypass rate limit!
        for _ in 0..2 {
            let resp = client
                .get(format!("{base}/state/health"))
                .header("cf-connecting-ip", "127.0.0.1")
                .send()
                .await
                .unwrap();
            assert_eq!(resp.status(), StatusCode::OK);
        }
        let bare_cf_blocked = client
            .get(format!("{base}/state/health"))
            .header("cf-connecting-ip", "127.0.0.1")
            .send()
            .await
            .unwrap();
        assert_eq!(
            bare_cf_blocked.status(),
            StatusCode::TOO_MANY_REQUESTS,
            "bare spoofed CF-Connecting-IP: 127.0.0.1 MUST NOT trigger loopback exemption"
        );

        // 4. Verify TRACE_MAX_CONCURRENCY default is raised to 8 and default rate limit RPS is 500.
        assert_eq!(TRACE_MAX_CONCURRENCY, 8);
        assert_eq!(DEFAULT_RPC_RATE_LIMIT_RPS, 500.0);

        srv.abort();
    }
}
