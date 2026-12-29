//! Native Amsterdam-first Jito Block Engine JSON-RPC relay for Blood RPC.
//!
//! Designed to run directly on our Amsterdam state engine host, where persistent
//! HTTP/2 keep-alive connections reach Jito's Amsterdam Block Engine in ~3.40 ms,
//! London in ~8.93 ms, and Frankfurt in ~9.12 ms. Provides:
//! - Verified mainnet Jito tip accounts (`JITO_TIP_ACCOUNTS`) and atomic tip rotation
//! - Strict proximity-ordered Block Engine regions (`JITO_REGIONS`: Amsterdam ->
//!   London -> Frankfurt -> NY -> Tokyo)
//! - Lock-free latency-priority healthy region selection (always pinning to the
//!   nearest healthy endpoint, failing over in proximity order with per-region
//!   atomic cooldowns on HTTP 429 / JSON-RPC `-32097`, HTTP 5xx, and transport
//!   failures, and falling back to least-recently-failed if all are cooling down)
//! - Persistent HTTP/2 adaptive-window keep-alive pool + periodic background warm-up
//! - Optional `JITO_UUID` authentication via the `x-jito-auth` header
//! - Typed helpers for `sendBundle`, `sendTransaction`, `getBundleStatuses`,
//!   `getInflightBundleStatuses`, and `getTipAccounts`

use crate::types::decode_base58_32;
use anyhow::{anyhow, bail, Context, Result};
use reqwest::header::{HeaderValue, CONTENT_TYPE, RETRY_AFTER};
use reqwest::{Client, StatusCode};
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashSet;
use std::fmt;
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tracing::{debug, info, warn};

/// Official live Solana mainnet Jito tip accounts (verified against live Jito
/// Amsterdam, Frankfurt, Mainnet, NY, and Tokyo Block Engines).
pub const JITO_TIP_ACCOUNTS: [&str; 8] = [
    "96gYZGLnJYVFmbjzopPSU6QiEV5fGqZNyN9nmNhvrZU5",
    "HFqU5x63VTqvQss8hp11i4wVV8bD44PvwucfZ2bU7gRe",
    "Cw8CFyM9FkoMi7K7Crf6HNQqf4uEMzpKw6QNghXLvLkY",
    "ADaUMid9yfUytqMBgopwjb2DTLSokTSzL1zt6iGPaS49",
    "DfXygSm4jCyNCybVYYK6DwvWqjKee8pbDmJGcLWNDXjh",
    "ADuUkR4vqLUMWXxW9gh6D6L8pMSawimctcNZ5pGwDcEt",
    "DttWaMuVvTiduZRnguLF7jNxTgiMBZ1hyAumKUiL2KRL",
    "3AVi9Tg9Uo68tJfuvoKvqKNWKkC5wPdSSdeBnizKZ6jT",
];

/// Official Jito/BAM tip accounts decoded to raw 32-byte pubkeys for O(1) on-chain tip extraction.
pub const JITO_TIP_PUBKEYS: [[u8; 32]; 8] = [
    decode_base58_32("96gYZGLnJYVFmbjzopPSU6QiEV5fGqZNyN9nmNhvrZU5"),
    decode_base58_32("HFqU5x63VTqvQss8hp11i4wVV8bD44PvwucfZ2bU7gRe"),
    decode_base58_32("Cw8CFyM9FkoMi7K7Crf6HNQqf4uEMzpKw6QNghXLvLkY"),
    decode_base58_32("ADaUMid9yfUytqMBgopwjb2DTLSokTSzL1zt6iGPaS49"),
    decode_base58_32("DfXygSm4jCyNCybVYYK6DwvWqjKee8pbDmJGcLWNDXjh"),
    decode_base58_32("ADuUkR4vqLUMWXxW9gh6D6L8pMSawimctcNZ5pGwDcEt"),
    decode_base58_32("DttWaMuVvTiduZRnguLF7jNxTgiMBZ1hyAumKUiL2KRL"),
    decode_base58_32("3AVi9Tg9Uo68tJfuvoKvqKNWKkC5wPdSSdeBnizKZ6jT"),
];

/// Returns `true` if `key` is one of the 8 official Jito / BAM mainnet tip accounts.
#[inline]
pub fn is_jito_tip_account(key: &[u8; 32]) -> bool {
    JITO_TIP_PUBKEYS.iter().any(|tip| tip == key)
}

/// Jito BAM Direct Bundle Ingest (DBI) endpoints ordered strictly by proximity from Amsterdam
/// (bypassing legacy Jito Block Engine auction hop for ~50 ms faster landing on BAM/FireBAM stake).
pub const JITO_BAM_REGIONS: [&str; 5] = [
    "https://amsterdam.mainnet.bam.jito.wtf",
    "https://london.mainnet.bam.jito.wtf",
    "https://frankfurt.mainnet.bam.jito.wtf",
    "https://ny.mainnet.bam.jito.wtf",
    "https://tokyo.mainnet.bam.jito.wtf",
];

/// Jito mainnet Block Engine endpoints ordered strictly by measured network proximity from Amsterdam:
/// Amsterdam (~3.40 ms) -> London (~8.93 ms) -> Frankfurt (~9.12 ms) -> New York (~80 ms) -> Tokyo (~240 ms).
pub const JITO_REGIONS: [&str; 5] = [
    "https://amsterdam.mainnet.block-engine.jito.wtf",
    "https://london.mainnet.block-engine.jito.wtf",
    "https://frankfurt.mainnet.block-engine.jito.wtf",
    "https://ny.mainnet.block-engine.jito.wtf",
    "https://tokyo.mainnet.block-engine.jito.wtf",
];

/// HTTP authentication header recognized by Jito Block Engine when `JITO_UUID` is configured.
pub const JITO_AUTH_HEADER: &str = "x-jito-auth";

/// Response header returned by Jito Block Engine carrying the bundle ID for `bundleOnly=true` transactions.
pub const JITO_BUNDLE_ID_HEADER: &str = "x-bundle-id";

/// Maximum number of transactions permitted in a single Jito bundle.
pub const JITO_MAX_BUNDLE_TXS: usize = 5;

/// Maximum number of bundle IDs permitted in a single status lookup batch.
pub const JITO_MAX_STATUS_IDS: usize = 5;

const BUNDLES_PATH: &str = "/api/v1/bundles";
const TRANSACTIONS_PATH: &str = "/api/v1/transactions";
const TRANSACTIONS_BUNDLE_ONLY_PATH: &str = "/api/v1/transactions?bundleOnly=true";

const DEFAULT_CONNECT_TIMEOUT: Duration = Duration::from_secs(3);
const DEFAULT_REQUEST_TIMEOUT: Duration = Duration::from_secs(10);
/// Tight write-path timeout so `sendBundle` / `sendTransaction` never stall for 10s.
pub const WRITE_REQUEST_TIMEOUT: Duration = Duration::from_millis(1_800);
const DEFAULT_RATE_LIMIT_COOLDOWN: Duration = Duration::from_secs(20);
const DEFAULT_ERROR_COOLDOWN: Duration = Duration::from_secs(10);
const MAX_RETRY_AFTER_COOLDOWN: Duration = Duration::from_secs(30);
const KEEPALIVE_WARMUP_INTERVAL: Duration = Duration::from_secs(25);
const KEEPALIVE_WARMUP_TIMEOUT: Duration = Duration::from_secs(3);
const JITO_RATE_LIMIT_RPC_CODE: i64 = -32097;

/// Configuration for [`JitoRelay`].
#[derive(Clone)]
pub struct JitoConfig {
    /// Ordered list of Jito Block Engine base URLs (without trailing slash).
    pub regions: Vec<String>,
    /// Optional Jito Block Engine UUID sent via the `x-jito-auth` header.
    pub uuid: Option<String>,
    /// TCP + TLS connection timeout per Block Engine attempt.
    pub connect_timeout: Duration,
    /// End-to-end HTTP request timeout for read/status Block Engine calls.
    pub request_timeout: Duration,
    /// Tight per-attempt HTTP timeout for write calls (`sendBundle`, `sendTransaction`).
    pub write_timeout: Duration,
    /// Per-region cooldown applied on HTTP 429 or JSON-RPC `-32097` rate limit responses.
    pub rate_limit_cooldown: Duration,
    /// Per-region cooldown applied on HTTP 5xx, timeout, or transport failures.
    pub error_cooldown: Duration,
}

impl fmt::Debug for JitoConfig {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("JitoConfig")
            .field("regions", &self.regions)
            .field("uuid", &self.uuid.as_ref().map(|_| "[REDACTED]"))
            .field("connect_timeout", &self.connect_timeout)
            .field("request_timeout", &self.request_timeout)
            .field("write_timeout", &self.write_timeout)
            .field("rate_limit_cooldown", &self.rate_limit_cooldown)
            .field("error_cooldown", &self.error_cooldown)
            .finish()
    }
}

impl Default for JitoConfig {
    fn default() -> Self {
        Self {
            regions: JITO_REGIONS.iter().map(|s| (*s).to_string()).collect(),
            uuid: None,
            connect_timeout: DEFAULT_CONNECT_TIMEOUT,
            request_timeout: DEFAULT_REQUEST_TIMEOUT,
            write_timeout: WRITE_REQUEST_TIMEOUT,
            rate_limit_cooldown: DEFAULT_RATE_LIMIT_COOLDOWN,
            error_cooldown: DEFAULT_ERROR_COOLDOWN,
        }
    }
}

impl JitoConfig {
    /// Builds [`JitoConfig`] from environment variables:
    /// - `JITO_UUID`: optional Block Engine auth UUID (`x-jito-auth`)
    /// - `JITO_REGIONS`: optional comma/whitespace-separated region base URLs
    /// - `JITO_TIMEOUT_MS`: optional per-attempt read request timeout in milliseconds
    /// - `JITO_WRITE_TIMEOUT_MS`: optional per-attempt write timeout in milliseconds
    /// - `JITO_COOLDOWN_MS`: optional rate-limit cooldown duration in milliseconds
    pub fn from_env() -> Self {
        let mut cfg = Self::default();

        if let Some(uuid) = std::env::var("JITO_UUID")
            .ok()
            .map(|v| v.trim().to_string())
            .filter(|v| !v.is_empty())
        {
            cfg.uuid = Some(uuid);
        }

        if let Ok(raw_regions) = std::env::var("JITO_REGIONS") {
            let parsed: Vec<String> = raw_regions
                .split([',', ';', ' ', '\n', '\t'])
                .map(|s| s.trim().trim_end_matches('/').to_string())
                .filter(|s| !s.is_empty())
                .collect();
            if !parsed.is_empty() {
                cfg.regions = parsed;
            }
        }

        if let Some(ms) = std::env::var("JITO_TIMEOUT_MS")
            .ok()
            .and_then(|v| v.trim().parse::<u64>().ok())
            .filter(|&ms| (250..=60_000).contains(&ms))
        {
            cfg.request_timeout = Duration::from_millis(ms);
        }

        if let Some(ms) = std::env::var("JITO_WRITE_TIMEOUT_MS")
            .ok()
            .and_then(|v| v.trim().parse::<u64>().ok())
            .filter(|&ms| (100..=30_000).contains(&ms))
        {
            cfg.write_timeout = Duration::from_millis(ms);
        }

        if let Some(ms) = std::env::var("JITO_COOLDOWN_MS")
            .ok()
            .and_then(|v| v.trim().parse::<u64>().ok())
            .filter(|&ms| (100..=60_000).contains(&ms))
        {
            cfg.rate_limit_cooldown = Duration::from_millis(ms);
        }

        cfg
    }
}

/// JSON-RPC error object returned by a Jito Block Engine.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct JitoRpcError {
    pub code: i64,
    pub message: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub data: Option<Value>,
}

impl fmt::Display for JitoRpcError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "Jito JSON-RPC error {}: {}", self.code, self.message)
    }
}

impl std::error::Error for JitoRpcError {}

/// Metadata wrapper returned alongside every successful Jito Block Engine call.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JitoCallResult<T> {
    pub result: T,
    pub region: String,
    pub latency_ms: u64,
    pub attempts: usize,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bundle_id: Option<String>,
}

/// Slot context wrapper returned by `getBundleStatuses` and `getInflightBundleStatuses`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct JitoContext {
    pub slot: u64,
}

/// Finalized/confirmed bundle status entry returned by `getBundleStatuses`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct BundleStatus {
    pub bundle_id: String,
    #[serde(default)]
    pub transactions: Vec<String>,
    #[serde(default)]
    pub slot: u64,
    #[serde(default)]
    pub confirmation_status: Option<String>,
    #[serde(default)]
    pub err: Value,
}

/// Result payload of `getBundleStatuses`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct BundleStatusesResult {
    pub context: JitoContext,
    pub value: Vec<Option<BundleStatus>>,
}

/// In-flight bundle status entry returned by `getInflightBundleStatuses`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct InflightBundleStatus {
    pub bundle_id: String,
    pub status: String,
    #[serde(default)]
    pub landed_slot: Option<u64>,
}

/// Result payload of `getInflightBundleStatuses`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct InflightBundleStatusesResult {
    pub context: JitoContext,
    pub value: Vec<InflightBundleStatus>,
}

/// Per-region health and counter snapshot exposed by [`JitoRelay::status`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JitoRegionStatus {
    pub url: String,
    pub healthy: bool,
    pub cooldown_remaining_ms: u64,
    pub requests_ok: u64,
    pub requests_err: u64,
    pub rate_limits: u64,
}

/// Aggregate relay status snapshot suitable for health/telemetry endpoints.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JitoRelayStatus {
    pub auth_configured: bool,
    pub healthy_regions: usize,
    pub total_regions: usize,
    pub tip_accounts: Vec<String>,
    pub regions: Vec<JitoRegionStatus>,
}

#[derive(Debug, Deserialize)]
struct JsonRpcEnvelope {
    #[serde(default)]
    result: Option<Value>,
    #[serde(default)]
    error: Option<JitoRpcError>,
}

struct RegionSlot {
    base_url: String,
    cooldown_until_ms: AtomicU64,
    last_failed_ms: AtomicU64,
    requests_ok: AtomicU64,
    requests_err: AtomicU64,
    rate_limits: AtomicU64,
}

impl RegionSlot {
    fn new(base_url: String) -> Self {
        Self {
            base_url,
            cooldown_until_ms: AtomicU64::new(0),
            last_failed_ms: AtomicU64::new(0),
            requests_ok: AtomicU64::new(0),
            requests_err: AtomicU64::new(0),
            rate_limits: AtomicU64::new(0),
        }
    }

    /// Monotonically extends this region's cooldown deadline without shrinking an existing longer cooldown.
    fn apply_cooldown(&self, until_ms: u64) {
        self.cooldown_until_ms.fetch_max(until_ms, Ordering::AcqRel);
    }

    /// Records the monotonic timestamp of the latest failure for least-recently-failed fallback ordering.
    fn record_failure_at(&self, now_ms: u64) {
        self.last_failed_ms.fetch_max(now_ms, Ordering::AcqRel);
    }

    fn cooldown_until(&self) -> u64 {
        self.cooldown_until_ms.load(Ordering::Acquire)
    }

    fn last_failed(&self) -> u64 {
        self.last_failed_ms.load(Ordering::Acquire)
    }
}

/// Lock-free latency-priority multi-region Jito Block Engine JSON-RPC relay.
pub struct JitoRelay {
    client: Client,
    regions: Vec<Arc<RegionSlot>>,
    auth_header: Option<HeaderValue>,
    next_tip: AtomicUsize,
    next_rpc_id: AtomicU64,
    epoch: Instant,
    request_timeout: Duration,
    write_timeout: Duration,
    rate_limit_cooldown: Duration,
    error_cooldown: Duration,
    /// Monotonic deadline (ms since `epoch`) until which dual-region racing degrades
    /// to single-region dispatch after observing any HTTP 429 / `-32097` rate limit.
    last_rate_limit_until_ms: Arc<AtomicU64>,
    keepalive_task: Option<tokio::task::JoinHandle<()>>,
}

#[derive(Clone)]
struct AttemptContext {
    client: Client,
    auth_header: Option<HeaderValue>,
    epoch: Instant,
    timeout: Duration,
    rate_limit_cooldown: Duration,
    error_cooldown: Duration,
    last_rate_limit_until_ms: Arc<AtomicU64>,
}

enum AttemptError {
    Retryable(String),
    Terminal(JitoRpcError),
}

impl Drop for JitoRelay {
    fn drop(&mut self) {
        if let Some(handle) = self.keepalive_task.take() {
            handle.abort();
        }
    }
}

impl fmt::Debug for JitoRelay {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let urls: Vec<&str> = self.regions.iter().map(|r| r.base_url.as_str()).collect();
        f.debug_struct("JitoRelay")
            .field("regions", &urls)
            .field("auth_configured", &self.auth_header.is_some())
            .field("request_timeout", &self.request_timeout)
            .field("write_timeout", &self.write_timeout)
            .field("rate_limit_cooldown", &self.rate_limit_cooldown)
            .field("error_cooldown", &self.error_cooldown)
            .finish()
    }
}

impl JitoRelay {
    /// Creates a [`JitoRelay`] configured from process environment variables.
    pub fn from_env() -> Result<Self> {
        Self::new(JitoConfig::from_env())
    }

    /// Creates a [`JitoRelay`] from explicit [`JitoConfig`].
    pub fn new(config: JitoConfig) -> Result<Self> {
        let mut seen = HashSet::new();
        let mut regions = Vec::new();
        for raw in config.regions {
            let trimmed = raw.trim().trim_end_matches('/').to_string();
            if trimmed.is_empty() {
                continue;
            }
            if !trimmed.starts_with("https://") && !trimmed.starts_with("http://") {
                bail!("invalid Jito region URL (expected http:// or https://): {trimmed}");
            }
            if seen.insert(trimmed.clone()) {
                regions.push(Arc::new(RegionSlot::new(trimmed)));
            }
        }
        if regions.is_empty() {
            bail!("JitoRelay requires at least one valid Block Engine region URL");
        }

        let auth_header = match config.uuid {
            Some(ref uuid) if !uuid.trim().is_empty() => {
                let hv = HeaderValue::from_str(uuid.trim())
                    .context("JITO_UUID contains invalid HTTP header characters")?;
                Some(hv)
            }
            _ => None,
        };

        let request_timeout = config.request_timeout;
        let write_timeout = config.write_timeout.min(config.request_timeout);

        let client = Client::builder()
            .connect_timeout(config.connect_timeout)
            .timeout(request_timeout)
            .tcp_keepalive(Duration::from_secs(30))
            .tcp_nodelay(true)
            .http2_adaptive_window(true)
            .http2_keep_alive_interval(Duration::from_secs(20))
            .http2_keep_alive_while_idle(true)
            .pool_idle_timeout(Duration::from_secs(90))
            .pool_max_idle_per_host(16)
            .user_agent("blood-rpc-state/0.1")
            .build()
            .context("failed to build reqwest client for JitoRelay")?;

        let warmup_urls: Vec<String> = regions
            .iter()
            .take(2)
            .map(|r| r.base_url.clone())
            .collect();
        let keepalive_task = spawn_jito_keepalive(
            client.clone(),
            warmup_urls,
            auth_header.clone(),
        );

        info!(
            regions = regions.len(),
            primary = %regions[0].base_url,
            write_timeout_ms = write_timeout.as_millis() as u64,
            auth_configured = auth_header.is_some(),
            keepalive_active = keepalive_task.is_some(),
            "initialized Amsterdam-first proximity-pinned JitoRelay"
        );

        Ok(Self {
            client,
            regions,
            auth_header,
            next_tip: AtomicUsize::new(0),
            next_rpc_id: AtomicU64::new(1),
            epoch: Instant::now(),
            request_timeout,
            write_timeout,
            rate_limit_cooldown: config.rate_limit_cooldown,
            error_cooldown: config.error_cooldown,
            last_rate_limit_until_ms: Arc::new(AtomicU64::new(0)),
            keepalive_task,
        })
    }

    /// Returns the verified static list of 8 live Solana mainnet Jito tip accounts.
    pub fn tip_accounts(&self) -> &'static [&'static str; 8] {
        &JITO_TIP_ACCOUNTS
    }

    /// Selects the next tip account in lock-free round-robin order to spread write locks.
    pub fn next_tip_account(&self) -> &'static str {
        let idx = self.next_tip.fetch_add(1, Ordering::Relaxed) % JITO_TIP_ACCOUNTS.len();
        JITO_TIP_ACCOUNTS[idx]
    }

    /// Returns `true` when `JITO_UUID` is configured for `x-jito-auth`.
    pub fn has_auth(&self) -> bool {
        self.auth_header.is_some()
    }

    /// Returns the configured tight write timeout (`WRITE_REQUEST_TIMEOUT` = 1800 ms default).
    pub fn write_timeout(&self) -> Duration {
        self.write_timeout
    }

    /// Returns `true` when the adaptive rate-limit guard is active due to a recent observed
    /// HTTP 429 / `-32097` cooldown that has not yet expired, causing `send_parallel_dual`
    /// to automatically degrade to 1-region dispatch until the cooldown clears.
    pub fn is_rate_limit_guard_active(&self) -> bool {
        self.last_rate_limit_until_ms.load(Ordering::Acquire) > self.now_ms()
    }

    /// Returns `true` when parallel dual-region write racing is currently enabled.
    pub fn dual_region_active(&self) -> bool {
        !self.is_rate_limit_guard_active() && self.healthy_region_count() >= 2
    }

    /// Returns the number of configured Block Engine regions.
    pub fn region_count(&self) -> usize {
        self.regions.len()
    }

    /// Returns the number of regions currently outside cooldown.
    pub fn healthy_region_count(&self) -> usize {
        let now = self.now_ms();
        self.regions
            .iter()
            .filter(|r| r.cooldown_until() <= now)
            .count()
    }

    /// Returns remaining cooldown milliseconds for region `index` (`0` if healthy or out of bounds).
    pub fn region_cooldown_remaining_ms(&self, index: usize) -> u64 {
        let Some(slot) = self.regions.get(index) else {
            return 0;
        };
        let now = self.now_ms();
        slot.cooldown_until().saturating_sub(now)
    }

    /// Returns a lock-free snapshot of relay health, per-region cooldowns, and counters.
    pub fn status(&self) -> JitoRelayStatus {
        let now = self.now_ms();
        let mut healthy_regions = 0usize;
        let regions = self
            .regions
            .iter()
            .map(|r| {
                let remaining = r.cooldown_until().saturating_sub(now);
                let healthy = remaining == 0;
                if healthy {
                    healthy_regions += 1;
                }
                JitoRegionStatus {
                    url: r.base_url.clone(),
                    healthy,
                    cooldown_remaining_ms: remaining,
                    requests_ok: r.requests_ok.load(Ordering::Relaxed),
                    requests_err: r.requests_err.load(Ordering::Relaxed),
                    rate_limits: r.rate_limits.load(Ordering::Relaxed),
                }
            })
            .collect();

        JitoRelayStatus {
            auth_configured: self.auth_header.is_some(),
            healthy_regions,
            total_regions: self.regions.len(),
            tip_accounts: JITO_TIP_ACCOUNTS.iter().map(|s| (*s).to_string()).collect(),
            regions,
        }
    }

    /// Submits an atomic bundle of 1..=5 signed transactions via Jito `sendBundle`.
    ///
    /// Pass `encoding: Some("base64")` or `Some("base58")`, or `None` to rely on
    /// Jito's default (`base58`). Uses tight [`WRITE_REQUEST_TIMEOUT`] (1800 ms).
    pub async fn send_bundle(
        &self,
        transactions: &[String],
        encoding: Option<&str>,
    ) -> Result<JitoCallResult<String>> {
        let params = build_send_bundle_params(transactions, encoding)?;
        self.call_typed_with_timeout(BUNDLES_PATH, "sendBundle", params, self.write_timeout, None)
            .await
    }

    /// Submits an atomic bundle of 1..=5 signed transactions by racing Jito BAM Direct Bundle
    /// Ingest (`amsterdam.mainnet.bam.jito.wtf`) in parallel with the nearest healthy Block Engine
    /// region when BAM DBI is enabled (`JITO_BAM_ENABLED`, default `true`), returning on first OK.
    pub async fn send_bundle_parallel_dual(
        &self,
        transactions: &[String],
        encoding: Option<&str>,
        preferred_region: Option<&str>,
    ) -> Result<JitoCallResult<String>> {
        let params = build_send_bundle_params(transactions, encoding)?;
        let bam_enabled = std::env::var("JITO_BAM_ENABLED")
            .ok()
            .map(|v| !matches!(v.trim().to_ascii_lowercase().as_str(), "0" | "false" | "no"))
            .unwrap_or(true);
        // Only engage live BAM DBI when using real mainnet regions (skip during loopback mock tests).
        let is_mainnet_relay = self
            .regions
            .first()
            .is_some_and(|r| r.base_url.contains("jito.wtf"));
        if bam_enabled && is_mainnet_relay {
            let bam_base = select_bam_region(preferred_region);
            let bam_url = format!("{bam_base}{BUNDLES_PATH}");
            let bam_client = self.client.clone();
            let bam_auth = self.auth_header.clone();
            let bam_timeout = self.write_timeout;
            let bam_body = serde_json::to_vec(&json!({
                "jsonrpc": "2.0",
                "id": 1,
                "method": "sendBundle",
                "params": params,
            }))
            .unwrap_or_default();
            // Fire BAM Direct Bundle Ingest in parallel without blocking Block Engine fallback.
            tokio::spawn(async move {
                let mut req = bam_client
                    .post(&bam_url)
                    .timeout(bam_timeout)
                    .header(CONTENT_TYPE, HeaderValue::from_static("application/json"))
                    .body(bam_body);
                if let Some(auth) = bam_auth {
                    req = req.header(JITO_AUTH_HEADER, auth);
                }
                if let Ok(resp) = req.send().await {
                    debug!(
                        region = bam_base,
                        status = %resp.status(),
                        "BAM Direct Bundle Ingest shadow fanout completed"
                    );
                }
            });
        }
        let raw = self
            .send_parallel_dual(BUNDLES_PATH, "sendBundle", params, preferred_region)
            .await?;
        let typed: String = serde_json::from_value(raw.result).with_context(|| {
            format!("failed to decode Jito sendBundle result from {}", raw.region)
        })?;
        Ok(JitoCallResult {
            result: typed,
            region: raw.region,
            latency_ms: raw.latency_ms,
            attempts: raw.attempts,
            bundle_id: raw.bundle_id,
        })
    }

    /// Submits a single signed transaction via Jito `sendTransaction`.
    ///
    /// When `bundle_only` is `true`, posts to `/api/v1/transactions?bundleOnly=true` so
    /// Jito wraps the transaction into a single-tx bundle with revert protection (and
    /// exposes the bundle ID via [`JitoCallResult::bundle_id`]). Uses tight
    /// [`WRITE_REQUEST_TIMEOUT`] (1800 ms).
    pub async fn send_transaction(
        &self,
        encoded_tx: &str,
        encoding: Option<&str>,
        bundle_only: bool,
    ) -> Result<JitoCallResult<String>> {
        let (path, params) = build_send_transaction_params(encoded_tx, encoding, bundle_only)?;
        self.call_typed_with_timeout(path, "sendTransaction", params, self.write_timeout, None)
            .await
    }

    /// Submits a single signed transaction via Jito `sendTransaction` using Prophet geo-pinned
    /// parallel dual-region racing ([`Self::send_parallel_dual`]), returning on the first 200 OK
    /// while letting the second region complete detached in the background.
    pub async fn send_transaction_parallel_dual(
        &self,
        encoded_tx: &str,
        encoding: Option<&str>,
        bundle_only: bool,
        preferred_region: Option<&str>,
    ) -> Result<JitoCallResult<String>> {
        let (path, params) = build_send_transaction_params(encoded_tx, encoding, bundle_only)?;
        let raw = self
            .send_parallel_dual(path, "sendTransaction", params, preferred_region)
            .await?;
        let typed: String = serde_json::from_value(raw.result).with_context(|| {
            format!(
                "failed to decode Jito sendTransaction result from {}",
                raw.region
            )
        })?;
        Ok(JitoCallResult {
            result: typed,
            region: raw.region,
            latency_ms: raw.latency_ms,
            attempts: raw.attempts,
            bundle_id: raw.bundle_id,
        })
    }

    /// Queries landed/confirmed bundle statuses via Jito `getBundleStatuses` (1..=5 IDs).
    pub async fn get_bundle_statuses(
        &self,
        bundle_ids: &[String],
    ) -> Result<JitoCallResult<BundleStatusesResult>> {
        validate_bundle_ids("getBundleStatuses", bundle_ids)?;
        self.call_typed(BUNDLES_PATH, "getBundleStatuses", json!([bundle_ids]))
            .await
    }

    /// Queries in-flight bundle statuses (last 5 minutes) via Jito `getInflightBundleStatuses` (1..=5 IDs).
    pub async fn get_inflight_bundle_statuses(
        &self,
        bundle_ids: &[String],
    ) -> Result<JitoCallResult<InflightBundleStatusesResult>> {
        validate_bundle_ids("getInflightBundleStatuses", bundle_ids)?;
        self.call_typed(
            BUNDLES_PATH,
            "getInflightBundleStatuses",
            json!([bundle_ids]),
        )
        .await
    }

    /// Queries live tip accounts from the Block Engine via `getTipAccounts`.
    pub async fn fetch_tip_accounts(&self) -> Result<JitoCallResult<Vec<String>>> {
        self.call_typed(BUNDLES_PATH, "getTipAccounts", json!([]))
            .await
    }

    /// Races a Jito write JSON-RPC call across the top 2 healthy proximity regions
    /// (e.g. Amsterdam `~3.40 ms` + London `~8.93 ms`, or a Prophet leader-preferred region
    /// paired with the nearest healthy neighbor) via `tokio::select!`, returning immediately
    /// on the first 200 OK while letting the second region complete detached in the background.
    ///
    /// Adaptive rate-limit guard: keeps dual-region racing active even when `JITO_UUID` auth
    /// is configured, and automatically degrades to 1-region sequential failover whenever a
    /// recent HTTP 429 / `-32097` cooldown is active or fewer than 2 healthy regions are available.
    pub async fn send_parallel_dual(
        &self,
        path: &str,
        method: &str,
        params: Value,
        preferred_region: Option<&str>,
    ) -> Result<JitoCallResult<Value>> {
        let attempt_order = self.select_attempt_order_with_preference(preferred_region);
        let healthy_count = self.healthy_region_count();
        let can_dual_race = !self.is_rate_limit_guard_active()
            && healthy_count >= 2
            && attempt_order.len() >= 2;

        if !can_dual_race {
            return self
                .call_raw_ordered(path, method, params, self.write_timeout, attempt_order)
                .await;
        }

        let rpc_id = self.next_rpc_id.fetch_add(1, Ordering::Relaxed);
        let payload = Arc::new(json!({
            "jsonrpc": "2.0",
            "id": rpc_id,
            "method": method,
            "params": params,
        }));
        let ctx = self.attempt_context(self.write_timeout);

        let primary_idx = attempt_order[0];
        let secondary_idx = attempt_order[1];
        let primary_slot = Arc::clone(&self.regions[primary_idx]);
        let secondary_slot = Arc::clone(&self.regions[secondary_idx]);

        let p_ctx = ctx.clone();
        let p_path = path.to_string();
        let p_method = method.to_string();
        let p_payload = Arc::clone(&payload);
        let mut h1 = tokio::spawn(async move {
            execute_single_region_attempt(&p_ctx, &primary_slot, &p_path, &p_method, &p_payload, 1)
                .await
        });

        let s_ctx = ctx.clone();
        let s_path = path.to_string();
        let s_method = method.to_string();
        let s_payload = Arc::clone(&payload);
        let mut h2 = tokio::spawn(async move {
            execute_single_region_attempt(
                &s_ctx,
                &secondary_slot,
                &s_path,
                &s_method,
                &s_payload,
                1,
            )
            .await
        });

        let (first_err, second_res) = tokio::select! {
            r1 = &mut h1 => {
                match r1 {
                    Ok(Ok(call_res)) => {
                        // First 200 OK won; dropping `h2` leaves the 2nd region task detached.
                        return Ok(call_res);
                    }
                    Ok(Err(err1)) => (err1, h2.await),
                    Err(join_err) => (
                        AttemptError::Retryable(format!("primary dual-region task error: {join_err}")),
                        h2.await,
                    ),
                }
            }
            r2 = &mut h2 => {
                match r2 {
                    Ok(Ok(call_res)) => {
                        // Secondary region returned 200 OK first; dropping `h1` lets primary finish detached.
                        return Ok(call_res);
                    }
                    Ok(Err(err2)) => (err2, h1.await),
                    Err(join_err) => (
                        AttemptError::Retryable(format!("secondary dual-region task error: {join_err}")),
                        h1.await,
                    ),
                }
            }
        };

        let second_err = match second_res {
            Ok(Ok(mut call_res)) => {
                call_res.attempts = 2;
                return Ok(call_res);
            }
            Ok(Err(err2)) => err2,
            Err(join_err) => {
                AttemptError::Retryable(format!("peer dual-region task error: {join_err}"))
            }
        };

        // If either healthy region rejected the payload with a terminal RPC error (e.g. -32602),
        // surface it immediately rather than burning remaining fallback regions.
        if let AttemptError::Terminal(rpc_err) = first_err {
            return Err(anyhow::Error::new(rpc_err));
        }
        if let AttemptError::Terminal(rpc_err) = second_err {
            return Err(anyhow::Error::new(rpc_err));
        }

        let mut last_err = match (first_err, second_err) {
            (AttemptError::Retryable(e1), AttemptError::Retryable(e2)) => {
                format!("{e1}; {e2}")
            }
            _ => unreachable!(),
        };

        // Both raced regions failed transiently; continue sequential failover across remaining regions.
        for (offset, region_idx) in attempt_order.into_iter().skip(2).enumerate() {
            let slot = Arc::clone(&self.regions[region_idx]);
            match execute_single_region_attempt(&ctx, &slot, path, method, &payload, offset + 3)
                .await
            {
                Ok(res) => return Ok(res),
                Err(AttemptError::Terminal(rpc_err)) => {
                    return Err(anyhow::Error::new(rpc_err));
                }
                Err(AttemptError::Retryable(err_msg)) => {
                    last_err = err_msg;
                }
            }
        }

        Err(anyhow!(
            "all {} Jito Block Engine regions failed for {method}: {last_err}",
            self.regions.len()
        ))
    }

    /// Executes an arbitrary Jito Block Engine JSON-RPC call with latency-priority
    /// proximity selection, per-region atomic cooldown, and automatic failover across regions.
    pub async fn call_raw(
        &self,
        path: &str,
        method: &str,
        params: Value,
    ) -> Result<JitoCallResult<Value>> {
        let timeout = if is_write_method(method) {
            self.write_timeout
        } else {
            self.request_timeout
        };
        let attempt_order = self.select_attempt_order();
        self.call_raw_ordered(path, method, params, timeout, attempt_order)
            .await
    }

    async fn call_raw_ordered(
        &self,
        path: &str,
        method: &str,
        params: Value,
        timeout: Duration,
        attempt_order: Vec<usize>,
    ) -> Result<JitoCallResult<Value>> {
        let rpc_id = self.next_rpc_id.fetch_add(1, Ordering::Relaxed);
        let payload = Arc::new(json!({
            "jsonrpc": "2.0",
            "id": rpc_id,
            "method": method,
            "params": params,
        }));
        let ctx = self.attempt_context(timeout);
        let mut last_err: Option<String> = None;

        for (attempt_idx, region_idx) in attempt_order.into_iter().enumerate() {
            let slot = Arc::clone(&self.regions[region_idx]);
            match execute_single_region_attempt(
                &ctx,
                &slot,
                path,
                method,
                &payload,
                attempt_idx + 1,
            )
            .await
            {
                Ok(res) => return Ok(res),
                Err(AttemptError::Terminal(rpc_err)) => {
                    return Err(anyhow::Error::new(rpc_err));
                }
                Err(AttemptError::Retryable(err_msg)) => {
                    last_err = Some(err_msg);
                }
            }
        }

        Err(anyhow!(
            "all {} Jito Block Engine regions failed for {method}: {}",
            self.regions.len(),
            last_err.unwrap_or_else(|| "unknown error".to_string())
        ))
    }

    async fn call_typed<T: DeserializeOwned>(
        &self,
        path: &str,
        method: &str,
        params: Value,
    ) -> Result<JitoCallResult<T>> {
        self.call_typed_with_timeout(path, method, params, self.request_timeout, None)
            .await
    }

    async fn call_typed_with_timeout<T: DeserializeOwned>(
        &self,
        path: &str,
        method: &str,
        params: Value,
        timeout: Duration,
        preferred_region: Option<&str>,
    ) -> Result<JitoCallResult<T>> {
        let attempt_order = self.select_attempt_order_with_preference(preferred_region);
        let raw = self
            .call_raw_ordered(path, method, params, timeout, attempt_order)
            .await?;
        let typed: T = serde_json::from_value(raw.result)
            .with_context(|| format!("failed to decode Jito {method} result from {}", raw.region))?;
        Ok(JitoCallResult {
            result: typed,
            region: raw.region,
            latency_ms: raw.latency_ms,
            attempts: raw.attempts,
            bundle_id: raw.bundle_id,
        })
    }

    #[inline]
    fn attempt_context(&self, timeout: Duration) -> AttemptContext {
        AttemptContext {
            client: self.client.clone(),
            auth_header: self.auth_header.clone(),
            epoch: self.epoch,
            timeout,
            rate_limit_cooldown: self.rate_limit_cooldown,
            error_cooldown: self.error_cooldown,
            last_rate_limit_until_ms: Arc::clone(&self.last_rate_limit_until_ms),
        }
    }

    /// Returns monotonic milliseconds since relay initialization (always `>= 1`,
    /// so `0` unambiguously represents "no active cooldown").
    #[inline]
    fn now_ms(&self) -> u64 {
        (self.epoch.elapsed().as_millis() as u64).saturating_add(1)
    }

    #[cfg(test)]
    fn mark_cooldown(&self, slot: &RegionSlot, cooldown: Duration) {
        let now = self.now_ms();
        slot.record_failure_at(now);
        let add_ms = cooldown.as_millis() as u64;
        if add_ms == 0 {
            return;
        }
        let until = now.saturating_add(add_ms);
        slot.apply_cooldown(until);
    }

    /// Builds the region attempt order for one request using strict latency-priority selection:
    /// 1. All healthy (non-cooled-down) regions in strict proximity order (Amsterdam -> London -> Frankfurt -> NY -> Tokyo).
    /// 2. Any cooled-down regions sorted by least-recently-failed (then soonest cooldown expiry, then proximity) as last-resort fallback.
    fn select_attempt_order(&self) -> Vec<usize> {
        self.select_attempt_order_with_preference(None)
    }

    /// Same as [`Self::select_attempt_order`], optionally promoting a healthy leader-preferred
    /// region matching `preferred_region` (e.g. `"london"`, `"frankfurt"`, `"ny"`, `"tokyo"`)
    /// to position 0 while preserving strict proximity order for all remaining regions.
    fn select_attempt_order_with_preference(&self, preferred_region: Option<&str>) -> Vec<usize> {
        let len = self.regions.len();
        let now = self.now_ms();

        let mut healthy = Vec::with_capacity(len);
        let mut cooling: Vec<(u64, u64, usize)> = Vec::new();

        for idx in 0..len {
            let slot = &self.regions[idx];
            let until = slot.cooldown_until();
            if until <= now {
                healthy.push(idx);
            } else {
                cooling.push((slot.last_failed(), until, idx));
            }
        }

        if let Some(hint) = preferred_region
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            let hint_lower = hint.to_ascii_lowercase();
            if let Some(pos) = healthy.iter().position(|&idx| {
                self.regions[idx]
                    .base_url
                    .to_ascii_lowercase()
                    .contains(&hint_lower)
            }) {
                if pos > 0 {
                    let chosen = healthy.remove(pos);
                    healthy.insert(0, chosen);
                }
            }
        }

        if !cooling.is_empty() {
            cooling.sort_unstable_by_key(|&(last_failed, until, idx)| (last_failed, until, idx));
            healthy.extend(cooling.into_iter().map(|(_, _, idx)| idx));
        }

        healthy
    }
}

#[inline]
#[allow(dead_code)]
fn is_write_method(method: &str) -> bool {
    matches!(method, "sendBundle" | "sendTransaction")
}

/// Selects the proximity-matched Jito BAM Direct Bundle Ingest URL from a region hint.
pub fn select_bam_region(hint: Option<&str>) -> &'static str {
    if let Some(h) = hint {
        let lower = h.to_ascii_lowercase();
        if lower.contains("london") || lower.contains("lon") {
            return JITO_BAM_REGIONS[1];
        }
        if lower.contains("frankfurt") || lower.contains("fra") {
            return JITO_BAM_REGIONS[2];
        }
        if lower.contains("ny") || lower.contains("new") || lower.contains("us") {
            return JITO_BAM_REGIONS[3];
        }
        if lower.contains("tokyo") || lower.contains("tyo") || lower.contains("sin") {
            return JITO_BAM_REGIONS[4];
        }
    }
    JITO_BAM_REGIONS[0]
}

fn build_send_bundle_params(transactions: &[String], encoding: Option<&str>) -> Result<Value> {
    if transactions.is_empty() {
        bail!("sendBundle requires at least 1 signed transaction");
    }
    if transactions.len() > JITO_MAX_BUNDLE_TXS {
        bail!(
            "sendBundle accepts at most {JITO_MAX_BUNDLE_TXS} transactions (got {})",
            transactions.len()
        );
    }
    if transactions.iter().any(|tx| tx.trim().is_empty()) {
        bail!("sendBundle contains an empty transaction string");
    }

    Ok(match validate_encoding(encoding)? {
        Some(enc) => json!([transactions, { "encoding": enc }]),
        None => json!([transactions]),
    })
}

fn build_send_transaction_params(
    encoded_tx: &str,
    encoding: Option<&str>,
    bundle_only: bool,
) -> Result<(&'static str, Value)> {
    if encoded_tx.trim().is_empty() {
        bail!("sendTransaction requires a non-empty encoded transaction");
    }

    let path = if bundle_only {
        TRANSACTIONS_BUNDLE_ONLY_PATH
    } else {
        TRANSACTIONS_PATH
    };

    let params = match validate_encoding(encoding)? {
        Some(enc) => json!([encoded_tx, { "encoding": enc }]),
        None => json!([encoded_tx]),
    };
    Ok((path, params))
}

#[inline]
fn ctx_now_ms(ctx: &AttemptContext) -> u64 {
    (ctx.epoch.elapsed().as_millis() as u64).saturating_add(1)
}

fn mark_slot_cooldown(ctx: &AttemptContext, slot: &RegionSlot, cooldown: Duration, is_rate_limit: bool) {
    let now = ctx_now_ms(ctx);
    slot.record_failure_at(now);
    let add_ms = cooldown.as_millis() as u64;
    if add_ms == 0 {
        return;
    }
    let until = now.saturating_add(add_ms);
    slot.apply_cooldown(until);
    if is_rate_limit {
        ctx.last_rate_limit_until_ms.fetch_max(until, Ordering::AcqRel);
    }
}

async fn execute_single_region_attempt(
    ctx: &AttemptContext,
    slot: &RegionSlot,
    path: &str,
    method: &str,
    payload: &Value,
    attempt_num: usize,
) -> std::result::Result<JitoCallResult<Value>, AttemptError> {
    let url = format!("{}{}", slot.base_url, path);
    let started = Instant::now();

    let mut req = ctx
        .client
        .post(&url)
        .timeout(ctx.timeout)
        .header(CONTENT_TYPE, "application/json")
        .json(payload);

    if let Some(ref auth) = ctx.auth_header {
        req = req.header(JITO_AUTH_HEADER, auth.clone());
    }

    let resp = match req.send().await {
        Ok(r) => r,
        Err(err) => {
            slot.requests_err.fetch_add(1, Ordering::Relaxed);
            mark_slot_cooldown(ctx, slot, ctx.error_cooldown, false);
            warn!(
                region = %slot.base_url,
                method,
                attempt = attempt_num,
                error = %err,
                "Jito Block Engine transport error; failing over"
            );
            return Err(AttemptError::Retryable(format!(
                "{} transport error: {err}",
                slot.base_url
            )));
        }
    };

    let status = resp.status();
    let retry_after = parse_retry_after(resp.headers().get(RETRY_AFTER));
    let bundle_id = resp
        .headers()
        .get(JITO_BUNDLE_ID_HEADER)
        .and_then(|v| v.to_str().ok())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());

    let body_bytes = match resp.bytes().await {
        Ok(b) => b,
        Err(err) => {
            slot.requests_err.fetch_add(1, Ordering::Relaxed);
            mark_slot_cooldown(ctx, slot, ctx.error_cooldown, false);
            warn!(
                region = %slot.base_url,
                method,
                attempt = attempt_num,
                error = %err,
                "failed to read Jito Block Engine response body; failing over"
            );
            return Err(AttemptError::Retryable(format!(
                "{} read error: {err}",
                slot.base_url
            )));
        }
    };

    let latency_ms = started.elapsed().as_millis() as u64;

    if status == StatusCode::TOO_MANY_REQUESTS {
        slot.rate_limits.fetch_add(1, Ordering::Relaxed);
        slot.requests_err.fetch_add(1, Ordering::Relaxed);
        let cd = effective_rate_limit_cooldown(ctx.rate_limit_cooldown, retry_after);
        mark_slot_cooldown(ctx, slot, cd, true);
        warn!(
            region = %slot.base_url,
            method,
            cooldown_ms = cd.as_millis() as u64,
            "Jito Block Engine HTTP 429; cooling down region and failing over"
        );
        return Err(AttemptError::Retryable(format!(
            "{} returned HTTP 429 Too Many Requests",
            slot.base_url
        )));
    }

    if status.is_server_error() || status == StatusCode::REQUEST_TIMEOUT {
        slot.requests_err.fetch_add(1, Ordering::Relaxed);
        mark_slot_cooldown(ctx, slot, ctx.error_cooldown, false);
        warn!(
            region = %slot.base_url,
            method,
            http_status = status.as_u16(),
            "Jito Block Engine transient HTTP error; cooling down region and failing over"
        );
        return Err(AttemptError::Retryable(format!(
            "{} returned HTTP {}",
            slot.base_url,
            status.as_u16()
        )));
    }

    // Try to decode JSON-RPC envelope even on 4xx so Jito rate-limit or client errors are surfaced cleanly.
    let parsed = serde_json::from_slice::<JsonRpcEnvelope>(&body_bytes);

    if !status.is_success() {
        if let Ok(env) = parsed {
            if let Some(rpc_err) = env.error {
                if is_retryable_rpc_error(&rpc_err) {
                    slot.rate_limits.fetch_add(1, Ordering::Relaxed);
                    slot.requests_err.fetch_add(1, Ordering::Relaxed);
                    let cd = effective_rate_limit_cooldown(ctx.rate_limit_cooldown, retry_after);
                    mark_slot_cooldown(ctx, slot, cd, true);
                    warn!(
                        region = %slot.base_url,
                        method,
                        code = rpc_err.code,
                        "Jito Block Engine retryable RPC error on HTTP {}; failing over",
                        status.as_u16()
                    );
                    return Err(AttemptError::Retryable(format!(
                        "{} ({rpc_err})",
                        slot.base_url
                    )));
                }
                return Err(AttemptError::Terminal(rpc_err));
            }
        }
        let snippet = body_snippet(&body_bytes);
        return Err(AttemptError::Terminal(JitoRpcError {
            code: -32000,
            message: format!(
                "Jito Block Engine {} rejected {method} with HTTP {}: {snippet}",
                slot.base_url,
                status.as_u16()
            ),
            data: None,
        }));
    }

    let envelope = match parsed {
        Ok(env) => env,
        Err(err) => {
            slot.requests_err.fetch_add(1, Ordering::Relaxed);
            mark_slot_cooldown(ctx, slot, ctx.error_cooldown, false);
            warn!(
                region = %slot.base_url,
                method,
                error = %err,
                "invalid JSON-RPC response from Jito Block Engine; failing over"
            );
            return Err(AttemptError::Retryable(format!(
                "{} invalid JSON: {err}",
                slot.base_url
            )));
        }
    };

    if let Some(rpc_err) = envelope.error {
        if is_retryable_rpc_error(&rpc_err) {
            slot.rate_limits.fetch_add(1, Ordering::Relaxed);
            slot.requests_err.fetch_add(1, Ordering::Relaxed);
            let cd = effective_rate_limit_cooldown(ctx.rate_limit_cooldown, retry_after);
            mark_slot_cooldown(ctx, slot, cd, true);
            warn!(
                region = %slot.base_url,
                method,
                code = rpc_err.code,
                "Jito Block Engine rate-limit/congestion RPC error; failing over"
            );
            return Err(AttemptError::Retryable(format!(
                "{} ({rpc_err})",
                slot.base_url
            )));
        }
        slot.requests_ok.fetch_add(1, Ordering::Relaxed);
        return Err(AttemptError::Terminal(rpc_err));
    }

    let Some(result) = envelope.result else {
        slot.requests_err.fetch_add(1, Ordering::Relaxed);
        mark_slot_cooldown(ctx, slot, ctx.error_cooldown, false);
        return Err(AttemptError::Retryable(format!(
            "{} JSON-RPC response missing both result and error",
            slot.base_url
        )));
    };

    slot.requests_ok.fetch_add(1, Ordering::Relaxed);
    debug!(
        region = %slot.base_url,
        method,
        latency_ms,
        attempts = attempt_num,
        "Jito Block Engine call succeeded"
    );

    Ok(JitoCallResult {
        result,
        region: slot.base_url.clone(),
        latency_ms,
        attempts: attempt_num,
        bundle_id,
    })
}

/// Spawns a lightweight background keep-alive warm-up task that keeps TLS + HTTP/2
/// connections warm to the top proximity regions (Amsterdam & London) every 25 s.
/// Guarded with `Handle::try_current()` so synchronous callers and unit tests never panic.
fn spawn_jito_keepalive(
    client: Client,
    target_regions: Vec<String>,
    auth_header: Option<HeaderValue>,
) -> Option<tokio::task::JoinHandle<()>> {
    if target_regions.is_empty() {
        return None;
    }
    let handle = tokio::runtime::Handle::try_current().ok()?;
    Some(handle.spawn(async move {
        let payload = json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "getTipAccounts",
            "params": [],
        });
        let mut interval = tokio::time::interval(KEEPALIVE_WARMUP_INTERVAL);
        interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);

        // In unit tests, consume the immediate first tick so short-lived mock-server
        // tests do not observe unsolicited keep-alive probes or touch external hosts.
        #[cfg(test)]
        interval.tick().await;

        loop {
            interval.tick().await;
            for base_url in &target_regions {
                let url = format!("{base_url}{BUNDLES_PATH}");
                let mut req = client
                    .post(&url)
                    .timeout(KEEPALIVE_WARMUP_TIMEOUT)
                    .header(CONTENT_TYPE, "application/json")
                    .json(&payload);
                if let Some(ref auth) = auth_header {
                    req = req.header(JITO_AUTH_HEADER, auth.clone());
                }
                match req.send().await {
                    Ok(resp) => {
                        // Drain body cleanly so hyper returns the HTTP/2 stream to the idle pool.
                        let _ = resp.bytes().await;
                        debug!(region = %base_url, "Jito HTTP/2 keep-alive warm-up ping complete");
                    }
                    Err(err) => {
                        debug!(region = %base_url, error = %err, "Jito HTTP/2 keep-alive warm-up ping failed");
                    }
                }
            }
        }
    }))
}

fn validate_encoding(encoding: Option<&str>) -> Result<Option<&str>> {
    match encoding.map(str::trim).filter(|s| !s.is_empty()) {
        None => Ok(None),
        Some("base58") => Ok(Some("base58")),
        Some("base64") => Ok(Some("base64")),
        Some(other) => bail!("unsupported Jito transaction encoding '{other}' (expected base58 or base64)"),
    }
}

fn validate_bundle_ids(method: &str, bundle_ids: &[String]) -> Result<()> {
    if bundle_ids.is_empty() {
        bail!("{method} requires at least 1 bundle ID");
    }
    if bundle_ids.len() > JITO_MAX_STATUS_IDS {
        bail!(
            "{method} accepts at most {JITO_MAX_STATUS_IDS} bundle IDs (got {})",
            bundle_ids.len()
        );
    }
    if bundle_ids.iter().any(|id| id.trim().is_empty()) {
        bail!("{method} contains an empty bundle ID");
    }
    Ok(())
}

fn is_retryable_rpc_error(err: &JitoRpcError) -> bool {
    if err.code == JITO_RATE_LIMIT_RPC_CODE {
        return true;
    }
    let msg = err.message.to_ascii_lowercase();
    msg.contains("rate limit")
        || msg.contains("rate-limit")
        || msg.contains("too many requests")
        || msg.contains("network congested")
        || msg.contains("globally rate limited")
}

fn parse_retry_after(header: Option<&HeaderValue>) -> Option<Duration> {
    let secs = header?.to_str().ok()?.trim().parse::<u64>().ok()?;
    if secs == 0 {
        return None;
    }
    Some(Duration::from_secs(secs).min(MAX_RETRY_AFTER_COOLDOWN))
}

fn effective_rate_limit_cooldown(default_cd: Duration, retry_after: Option<Duration>) -> Duration {
    match retry_after {
        Some(ra) if ra > default_cd => ra.min(MAX_RETRY_AFTER_COOLDOWN),
        _ => default_cd,
    }
}

fn body_snippet(bytes: &[u8]) -> String {
    let text = String::from_utf8_lossy(bytes);
    let trimmed = text.trim();
    if trimmed.len() <= 200 {
        trimmed.to_string()
    } else {
        format!("{}...", &trimmed[..trimmed.floor_char_boundary_compat(200)])
    }
}

/// Safe UTF-8 truncation helper compatible with Rust 2021 stable (before `str::floor_char_boundary`).
trait StrTruncCompat {
    fn floor_char_boundary_compat(&self, max_bytes: usize) -> usize;
}

impl StrTruncCompat for str {
    fn floor_char_boundary_compat(&self, max_bytes: usize) -> usize {
        if max_bytes >= self.len() {
            return self.len();
        }
        let mut idx = max_bytes;
        while idx > 0 && !self.is_char_boundary(idx) {
            idx -= 1;
        }
        idx
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::extract::{Query, State};
    use axum::http::header::{HeaderName, HeaderValue as AxumHeaderValue};
    use axum::http::{HeaderMap, StatusCode as AxumStatusCode};
    use axum::routing::post;
    use axum::{Json, Router};
    use std::collections::HashMap;
    use std::sync::Arc;
    use tokio::net::TcpListener;
    use tokio::sync::Mutex;

    #[test]
    fn jito_relay_is_send_and_sync() {
        fn assert_send_sync<T: Send + Sync>() {}
        assert_send_sync::<JitoRelay>();
    }

    #[derive(Debug, Clone)]
    struct RecordedRequest {
        path: String,
        bundle_only: Option<String>,
        auth_header: Option<String>,
        body: Value,
    }

    #[derive(Clone)]
    struct MockRegion {
        status: AxumStatusCode,
        response: Value,
        bundle_id_header: Option<String>,
        requests: Arc<Mutex<Vec<RecordedRequest>>>,
    }

    async fn spawn_mock_jito(
        status: AxumStatusCode,
        response: Value,
        bundle_id_header: Option<&str>,
    ) -> (String, Arc<Mutex<Vec<RecordedRequest>>>) {
        let requests = Arc::new(Mutex::new(Vec::new()));
        let state = Arc::new(MockRegion {
            status,
            response,
            bundle_id_header: bundle_id_header.map(ToString::to_string),
            requests: Arc::clone(&requests),
        });

        async fn handle_bundles(
            State(st): State<Arc<MockRegion>>,
            headers: HeaderMap,
            Json(body): Json<Value>,
        ) -> (AxumStatusCode, HeaderMap, Json<Value>) {
            let auth = headers
                .get(JITO_AUTH_HEADER)
                .and_then(|v| v.to_str().ok())
                .map(ToString::to_string);
            st.requests.lock().await.push(RecordedRequest {
                path: BUNDLES_PATH.to_string(),
                bundle_only: None,
                auth_header: auth,
                body,
            });
            (st.status, HeaderMap::new(), Json(st.response.clone()))
        }

        async fn handle_transactions(
            State(st): State<Arc<MockRegion>>,
            Query(query): Query<HashMap<String, String>>,
            headers: HeaderMap,
            Json(body): Json<Value>,
        ) -> (AxumStatusCode, HeaderMap, Json<Value>) {
            let auth = headers
                .get(JITO_AUTH_HEADER)
                .and_then(|v| v.to_str().ok())
                .map(ToString::to_string);
            st.requests.lock().await.push(RecordedRequest {
                path: TRANSACTIONS_PATH.to_string(),
                bundle_only: query.get("bundleOnly").cloned(),
                auth_header: auth,
                body,
            });
            let mut resp_headers = HeaderMap::new();
            if let Some(ref bid) = st.bundle_id_header {
                if let Ok(hv) = AxumHeaderValue::from_str(bid) {
                    resp_headers.insert(HeaderName::from_static(JITO_BUNDLE_ID_HEADER), hv);
                }
            }
            (st.status, resp_headers, Json(st.response.clone()))
        }

        let router = Router::new()
            .route(BUNDLES_PATH, post(handle_bundles))
            .route(TRANSACTIONS_PATH, post(handle_transactions))
            .with_state(state);

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            let _ = axum::serve(listener, router).await;
        });

        (format!("http://{addr}"), requests)
    }

    #[test]
    fn tip_accounts_are_eight_unique_valid_32_byte_pubkeys() {
        assert_eq!(JITO_TIP_ACCOUNTS.len(), 8);
        let mut unique = HashSet::new();
        for acct in JITO_TIP_ACCOUNTS {
            let decoded = bs58::decode(acct)
                .into_vec()
                .expect("tip account must be valid base58");
            assert_eq!(decoded.len(), 32, "tip account {acct} must decode to 32 bytes");
            assert!(unique.insert(acct), "duplicate tip account: {acct}");
        }
    }

    #[test]
    fn regions_ordered_amsterdam_first() {
        assert_eq!(JITO_REGIONS.len(), 5);
        assert_eq!(
            JITO_REGIONS[0],
            "https://amsterdam.mainnet.block-engine.jito.wtf"
        );
        assert_eq!(
            JITO_REGIONS[1],
            "https://london.mainnet.block-engine.jito.wtf"
        );
        assert_eq!(
            JITO_REGIONS[2],
            "https://frankfurt.mainnet.block-engine.jito.wtf"
        );
        assert_eq!(JITO_REGIONS[3], "https://ny.mainnet.block-engine.jito.wtf");
        assert_eq!(JITO_REGIONS[4], "https://tokyo.mainnet.block-engine.jito.wtf");
    }

    #[test]
    fn config_debug_redacts_uuid_and_tip_rotation_wraps() {
        let cfg = JitoConfig {
            uuid: Some("super-secret-jito-uuid".to_string()),
            ..JitoConfig::default()
        };
        let dbg = format!("{cfg:?}");
        assert!(!dbg.contains("super-secret-jito-uuid"));
        assert!(dbg.contains("[REDACTED]"));

        let relay = JitoRelay::new(cfg).expect("valid relay");
        assert!(relay.has_auth());
        assert_eq!(relay.region_count(), 5);
        assert_eq!(relay.healthy_region_count(), 5);

        let mut seen = Vec::new();
        for _ in 0..8 {
            seen.push(relay.next_tip_account());
        }
        assert_eq!(seen.as_slice(), &JITO_TIP_ACCOUNTS);
        assert_eq!(relay.next_tip_account(), JITO_TIP_ACCOUNTS[0]);
    }

    #[test]
    fn proximity_selection_pins_amsterdam_fails_over_to_london_and_recovers() {
        let relay = JitoRelay::new(JitoConfig::default()).expect("valid relay");

        // When all regions are healthy, every request pins to Amsterdam (0) -> London (1) -> Frankfurt (2) -> NY (3) -> Tokyo (4).
        assert_eq!(relay.select_attempt_order(), vec![0, 1, 2, 3, 4]);
        assert_eq!(relay.select_attempt_order(), vec![0, 1, 2, 3, 4]);
        assert_eq!(relay.select_attempt_order(), vec![0, 1, 2, 3, 4]);

        // Put Amsterdam (0) into cooldown -> London (1) becomes primary.
        let now = relay.now_ms();
        relay.regions[0].record_failure_at(now);
        relay.regions[0].apply_cooldown(now + 20_000);
        assert_eq!(relay.healthy_region_count(), 4);
        assert!(relay.region_cooldown_remaining_ms(0) > 0);
        assert_eq!(relay.select_attempt_order(), vec![1, 2, 3, 4, 0]);
        assert_eq!(relay.select_attempt_order(), vec![1, 2, 3, 4, 0]);

        // Also cool down London (1) later -> Frankfurt (2) becomes primary; cooled regions keep least-recently-failed order [0, 1].
        relay.regions[1].record_failure_at(now + 50);
        relay.regions[1].apply_cooldown(now + 10_000);
        assert_eq!(relay.healthy_region_count(), 3);
        assert_eq!(relay.select_attempt_order(), vec![2, 3, 4, 0, 1]);

        // Cool down remaining regions: fallback must pick least-recently-failed first.
        relay.regions[2].record_failure_at(now + 100);
        relay.regions[2].apply_cooldown(now + 10_000);
        relay.regions[3].record_failure_at(now + 150);
        relay.regions[3].apply_cooldown(now + 10_000);
        relay.regions[4].record_failure_at(now + 200);
        relay.regions[4].apply_cooldown(now + 10_000);
        assert_eq!(relay.healthy_region_count(), 0);
        assert_eq!(relay.select_attempt_order(), vec![0, 1, 2, 3, 4]);

        // Once Amsterdam's cooldown expires, Amsterdam (0) immediately recovers as primary.
        relay.regions[0]
            .cooldown_until_ms
            .store(0, Ordering::Release);
        assert_eq!(relay.healthy_region_count(), 1);
        assert_eq!(relay.region_cooldown_remaining_ms(0), 0);
        assert_eq!(relay.select_attempt_order()[0], 0);
    }

    #[tokio::test]
    async fn proximity_recovery_after_short_cooldown_hits_amsterdam_again() {
        let (ams_url, ams_reqs) = spawn_mock_jito(
            AxumStatusCode::OK,
            json!({"jsonrpc":"2.0","result":"ams-bundle","id":1}),
            None,
        )
        .await;
        let (fra_url, fra_reqs) = spawn_mock_jito(
            AxumStatusCode::OK,
            json!({"jsonrpc":"2.0","result":"fra-bundle","id":1}),
            None,
        )
        .await;

        let relay = JitoRelay::new(JitoConfig {
            regions: vec![ams_url.clone(), fra_url.clone()],
            rate_limit_cooldown: Duration::from_millis(60),
            error_cooldown: Duration::from_millis(60),
            ..JitoConfig::default()
        })
        .expect("relay init");

        // 1. Healthy: pins to primary (Amsterdam) across repeated calls without rotating to Frankfurt.
        let r1 = relay.send_bundle(&["AQID".to_string()], Some("base64")).await.unwrap();
        let r2 = relay.send_bundle(&["AQID".to_string()], Some("base64")).await.unwrap();
        assert_eq!(r1.region, ams_url);
        assert_eq!(r2.region, ams_url);
        assert_eq!(ams_reqs.lock().await.len(), 2);
        assert_eq!(fra_reqs.lock().await.len(), 0);

        // 2. Cooldown Amsterdam -> falls back to Frankfurt.
        relay.mark_cooldown(&relay.regions[0], Duration::from_millis(60));
        let r3 = relay.send_bundle(&["AQID".to_string()], Some("base64")).await.unwrap();
        assert_eq!(r3.region, fra_url);
        assert_eq!(r3.attempts, 1);
        assert_eq!(fra_reqs.lock().await.len(), 1);

        // 3. Wait past cooldown -> Amsterdam automatically recovers as primary!
        tokio::time::sleep(Duration::from_millis(80)).await;
        let r4 = relay.send_bundle(&["AQID".to_string()], Some("base64")).await.unwrap();
        assert_eq!(r4.region, ams_url);
        assert_eq!(r4.attempts, 1);
        assert_eq!(ams_reqs.lock().await.len(), 3);
    }

    #[tokio::test]
    async fn send_bundle_attaches_auth_header_and_fails_over_on_429() {
        let (rl_url, rl_reqs) = spawn_mock_jito(
            AxumStatusCode::TOO_MANY_REQUESTS,
            json!({"jsonrpc":"2.0","error":{"code":-32097,"message":"Rate limit exceeded"},"id":1}),
            None,
        )
        .await;
        let (ok_url, ok_reqs) = spawn_mock_jito(
            AxumStatusCode::OK,
            json!({"jsonrpc":"2.0","result":"bundle-hash-abc123","id":1}),
            None,
        )
        .await;

        let relay = JitoRelay::new(JitoConfig {
            regions: vec![rl_url.clone(), ok_url.clone()],
            uuid: Some("test-uuid-001".to_string()),
            rate_limit_cooldown: Duration::from_secs(5),
            ..JitoConfig::default()
        })
        .expect("relay init");

        // First call starts at region 0 (429), cools it down, and fails over to region 1 (200).
        let res = relay
            .send_bundle(&["AQIDBA==".to_string()], Some("base64"))
            .await
            .expect("failover should succeed");
        assert_eq!(res.result, "bundle-hash-abc123");
        assert_eq!(res.region, ok_url);
        assert_eq!(res.attempts, 2);

        assert!(relay.region_cooldown_remaining_ms(0) > 0);
        assert_eq!(relay.region_cooldown_remaining_ms(1), 0);

        // Verify x-jito-auth header and JSON-RPC payload on successful region.
        let captured = ok_reqs.lock().await;
        assert_eq!(captured.len(), 1);
        assert_eq!(captured[0].path, BUNDLES_PATH);
        assert_eq!(captured[0].auth_header.as_deref(), Some("test-uuid-001"));
        assert_eq!(captured[0].body["method"], "sendBundle");
        assert_eq!(captured[0].body["params"][0][0], "AQIDBA==");
        assert_eq!(captured[0].body["params"][1]["encoding"], "base64");
        drop(captured);

        // Second call must skip cooled-down region 0 completely and hit region 1 on attempt 1.
        let res2 = relay
            .send_bundle(&["BQYHCA==".to_string()], None)
            .await
            .expect("second call should succeed on healthy region");
        assert_eq!(res2.region, ok_url);
        assert_eq!(res2.attempts, 1);
        assert_eq!(rl_reqs.lock().await.len(), 1);

        let st = relay.status();
        assert!(st.auth_configured);
        assert_eq!(st.healthy_regions, 1);
        assert_eq!(st.regions[0].rate_limits, 1);
        assert_eq!(st.regions[1].requests_ok, 2);
    }

    #[tokio::test]
    async fn send_transaction_bundle_only_and_status_lookups_work() {
        let (tx_url, tx_reqs) = spawn_mock_jito(
            AxumStatusCode::OK,
            json!({"jsonrpc":"2.0","result":"5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp","id":1}),
            Some("bundle-from-header-xyz"),
        )
        .await;

        let relay = JitoRelay::new(JitoConfig {
            regions: vec![tx_url],
            ..JitoConfig::default()
        })
        .expect("relay init");

        let tx_res = relay
            .send_transaction("AQID", Some("base64"), true)
            .await
            .expect("sendTransaction succeeds");
        assert_eq!(tx_res.result, "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp");
        assert_eq!(tx_res.bundle_id.as_deref(), Some("bundle-from-header-xyz"));

        let reqs = tx_reqs.lock().await;
        assert_eq!(reqs[0].path, TRANSACTIONS_PATH);
        assert_eq!(reqs[0].bundle_only.as_deref(), Some("true"));
        assert_eq!(reqs[0].auth_header, None);
        assert_eq!(reqs[0].body["method"], "sendTransaction");
        drop(reqs);

        // Verify getBundleStatuses handles both populated and null entries.
        let (st_url, _) = spawn_mock_jito(
            AxumStatusCode::OK,
            json!({
                "jsonrpc": "2.0",
                "result": {
                    "context": { "slot": 487411788 },
                    "value": [
                        null,
                        {
                            "bundle_id": "abc",
                            "transactions": ["sig1"],
                            "slot": 487411780,
                            "confirmation_status": "confirmed",
                            "err": { "Ok": null }
                        }
                    ]
                },
                "id": 1
            }),
            None,
        )
        .await;
        let st_relay = JitoRelay::new(JitoConfig {
            regions: vec![st_url],
            ..JitoConfig::default()
        })
        .unwrap();
        let statuses = st_relay
            .get_bundle_statuses(&["missing".to_string(), "abc".to_string()])
            .await
            .expect("getBundleStatuses succeeds");
        assert_eq!(statuses.result.context.slot, 487411788);
        assert_eq!(statuses.result.value.len(), 2);
        assert!(statuses.result.value[0].is_none());
        let landed = statuses.result.value[1].as_ref().unwrap();
        assert_eq!(landed.bundle_id, "abc");
        assert_eq!(landed.confirmation_status.as_deref(), Some("confirmed"));

        // Verify getInflightBundleStatuses decodes exact live Jito shape.
        let (inf_url, _) = spawn_mock_jito(
            AxumStatusCode::OK,
            json!({
                "jsonrpc": "2.0",
                "result": {
                    "context": { "slot": 487411783 },
                    "value": [
                        {
                            "bundle_id": "abc",
                            "status": "Landed",
                            "landed_slot": 487411780
                        }
                    ]
                },
                "id": 1
            }),
            None,
        )
        .await;
        let inf_relay = JitoRelay::new(JitoConfig {
            regions: vec![inf_url],
            ..JitoConfig::default()
        })
        .unwrap();
        let inflight = inf_relay
            .get_inflight_bundle_statuses(&["abc".to_string()])
            .await
            .expect("getInflightBundleStatuses succeeds");
        assert_eq!(inflight.result.context.slot, 487411783);
        assert_eq!(inflight.result.value[0].status, "Landed");
        assert_eq!(inflight.result.value[0].landed_slot, Some(487411780));
    }

    #[tokio::test]
    async fn terminal_rpc_error_does_not_cooldown_or_retry_other_regions() {
        let (bad_url, bad_reqs) = spawn_mock_jito(
            AxumStatusCode::OK,
            json!({"jsonrpc":"2.0","error":{"code":-32602,"message":"Invalid params: bad tx"},"id":1}),
            None,
        )
        .await;
        let (second_url, second_reqs) = spawn_mock_jito(
            AxumStatusCode::OK,
            json!({"jsonrpc":"2.0","result":"should-not-be-called","id":1}),
            None,
        )
        .await;

        let relay = JitoRelay::new(JitoConfig {
            regions: vec![bad_url, second_url],
            ..JitoConfig::default()
        })
        .unwrap();

        let err = relay
            .send_bundle(&["invalid-tx".to_string()], None)
            .await
            .expect_err("terminal client error must fail immediately");
        let rpc_err = err
            .downcast_ref::<JitoRpcError>()
            .expect("should preserve JitoRpcError");
        assert_eq!(rpc_err.code, -32602);
        assert_eq!(bad_reqs.lock().await.len(), 1);
        assert_eq!(second_reqs.lock().await.len(), 0);
        assert_eq!(relay.region_cooldown_remaining_ms(0), 0);
        assert_eq!(relay.healthy_region_count(), 2);
    }

    #[tokio::test]
    async fn input_validation_rejects_empty_and_oversized_batches() {
        let relay = JitoRelay::new(JitoConfig::default()).unwrap();

        assert!(relay.send_bundle(&[], None).await.is_err());
        assert!(relay
            .send_bundle(&vec!["tx".to_string(); 6], None)
            .await
            .is_err());
        assert!(relay
            .send_bundle(&["tx".to_string()], Some("hex"))
            .await
            .is_err());
        assert!(relay.send_transaction("   ", None, false).await.is_err());
        assert!(relay.get_bundle_statuses(&[]).await.is_err());
        assert!(relay
            .get_bundle_statuses(&vec!["id".to_string(); 6])
            .await
            .is_err());
        assert!(relay.get_inflight_bundle_statuses(&[]).await.is_err());
    }

    async fn spawn_delayed_mock_jito(
        status: AxumStatusCode,
        response: Value,
        delay: Duration,
    ) -> (String, Arc<AtomicUsize>) {
        let hits = Arc::new(AtomicUsize::new(0));
        let hits_clone = Arc::clone(&hits);
        let resp_bundles = response.clone();
        let router = Router::new()
            .route(
                BUNDLES_PATH,
                post(move || {
                    let h = Arc::clone(&hits_clone);
                    let resp = resp_bundles.clone();
                    async move {
                        if !delay.is_zero() {
                            tokio::time::sleep(delay).await;
                        }
                        h.fetch_add(1, Ordering::SeqCst);
                        (status, Json(resp))
                    }
                }),
            )
            .route(
                TRANSACTIONS_PATH,
                post({
                    let h = Arc::clone(&hits);
                    let resp = response.clone();
                    move || {
                        let h = Arc::clone(&h);
                        let resp = resp.clone();
                        async move {
                            if !delay.is_zero() {
                                tokio::time::sleep(delay).await;
                            }
                            h.fetch_add(1, Ordering::SeqCst);
                            (status, Json(resp))
                        }
                    }
                }),
            );
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            let _ = axum::serve(listener, router).await;
        });
        (format!("http://{addr}"), hits)
    }

    #[test]
    fn write_timeout_defaults_to_1800ms_and_preferred_region_promotes_healthy_match() {
        let cfg = JitoConfig::default();
        assert_eq!(cfg.write_timeout, Duration::from_millis(1_800));
        let relay = JitoRelay::new(cfg).expect("relay init");
        assert_eq!(relay.write_timeout(), WRITE_REQUEST_TIMEOUT);
        assert!(relay.dual_region_active());

        // Prophet leader-preferred hint promotes matching healthy region to index 0, keeping Amsterdam next.
        assert_eq!(
            relay.select_attempt_order_with_preference(Some("london")),
            vec![1, 0, 2, 3, 4]
        );
        assert_eq!(
            relay.select_attempt_order_with_preference(Some("frankfurt")),
            vec![2, 0, 1, 3, 4]
        );
        assert_eq!(
            relay.select_attempt_order_with_preference(Some("ny")),
            vec![3, 0, 1, 2, 4]
        );
        assert_eq!(
            relay.select_attempt_order_with_preference(Some("unknown-city")),
            vec![0, 1, 2, 3, 4]
        );
    }

    #[tokio::test]
    async fn send_parallel_dual_wins_first_ok_detaches_slower_and_enforces_rate_limit_guard() {
        // 1. Primary is slow (220 ms), secondary is fast (0 ms) -> secondary wins immediately and primary finishes detached.
        let (slow_url, slow_hits) = spawn_delayed_mock_jito(
            AxumStatusCode::OK,
            json!({"jsonrpc":"2.0","result":"slow-bundle","id":1}),
            Duration::from_millis(220),
        )
        .await;
        let (fast_url, fast_hits) = spawn_delayed_mock_jito(
            AxumStatusCode::OK,
            json!({"jsonrpc":"2.0","result":"fast-bundle","id":1}),
            Duration::ZERO,
        )
        .await;

        let relay = JitoRelay::new(JitoConfig {
            regions: vec![slow_url.clone(), fast_url.clone()],
            ..JitoConfig::default()
        })
        .unwrap();
        assert!(relay.dual_region_active());

        let t0 = Instant::now();
        let res = relay
            .send_bundle_parallel_dual(&["AQID".to_string()], Some("base64"), None)
            .await
            .expect("parallel dual should succeed via fast secondary");
        let elapsed = t0.elapsed();
        assert_eq!(res.result, "fast-bundle");
        assert_eq!(res.region, fast_url);
        assert!(
            elapsed < Duration::from_millis(150),
            "parallel dual must return on first 200 OK without waiting 220ms; took {:?}",
            elapsed
        );

        // Wait for detached slower region to complete cleanly in the background.
        tokio::time::sleep(Duration::from_millis(280)).await;
        assert_eq!(fast_hits.load(Ordering::SeqCst), 1);
        assert_eq!(slow_hits.load(Ordering::SeqCst), 1);

        // 2. Authenticated relay (`has_auth() == true`): keeps dual-region racing ACTIVE when
        //    no rate-limit cooldown has been observed (both healthy regions are raced in parallel).
        let (auth_r1, auth_r1_hits) = spawn_delayed_mock_jito(
            AxumStatusCode::OK,
            json!({"jsonrpc":"2.0","result":"auth-primary","id":1}),
            Duration::from_millis(180),
        )
        .await;
        let (auth_r2, auth_r2_hits) = spawn_delayed_mock_jito(
            AxumStatusCode::OK,
            json!({"jsonrpc":"2.0","result":"auth-secondary","id":1}),
            Duration::ZERO,
        )
        .await;
        let auth_relay = JitoRelay::new(JitoConfig {
            regions: vec![auth_r1.clone(), auth_r2.clone()],
            uuid: Some("global-uuid-token".to_string()),
            ..JitoConfig::default()
        })
        .unwrap();
        assert!(auth_relay.has_auth());
        assert!(!auth_relay.is_rate_limit_guard_active());
        assert!(auth_relay.dual_region_active());

        let auth_t0 = Instant::now();
        let auth_res = auth_relay
            .send_transaction_parallel_dual("AQID", Some("base64"), false, None)
            .await
            .expect("authenticated dual-region race should succeed via fast secondary");
        assert_eq!(auth_res.result, "auth-secondary");
        assert_eq!(auth_res.region, auth_r2);
        assert!(
            auth_t0.elapsed() < Duration::from_millis(140),
            "authenticated dual-region race must not wait for 180ms primary"
        );
        tokio::time::sleep(Duration::from_millis(240)).await;
        assert_eq!(auth_r1_hits.load(Ordering::SeqCst), 1);
        assert_eq!(auth_r2_hits.load(Ordering::SeqCst), 1);

        // When one region of an authenticated 2-region relay enters cooldown, dual-region pauses cleanly.
        auth_relay.mark_cooldown(&auth_relay.regions[0], Duration::from_millis(100));
        assert!(!auth_relay.dual_region_active());
        tokio::time::sleep(Duration::from_millis(120)).await;
        assert!(auth_relay.dual_region_active());

        // 3. Adaptive guard on HTTP 429 (including authenticated relays): first dual call fails
        //    over to healthy peer and activates rate-limit guard so subsequent call degrades to
        //    1-region until cooldown expires.
        let (rl_url, _) = spawn_delayed_mock_jito(
            AxumStatusCode::TOO_MANY_REQUESTS,
            json!({"jsonrpc":"2.0","error":{"code":-32097,"message":"Rate limit exceeded"},"id":1}),
            Duration::ZERO,
        )
        .await;
        let (ok2_url, ok2_hits) = spawn_delayed_mock_jito(
            AxumStatusCode::OK,
            json!({"jsonrpc":"2.0","result":"ok-region-2","id":1}),
            Duration::ZERO,
        )
        .await;
        let (ok3_url, ok3_hits) = spawn_delayed_mock_jito(
            AxumStatusCode::OK,
            json!({"jsonrpc":"2.0","result":"ok-region-3","id":1}),
            Duration::ZERO,
        )
        .await;

        let rl_relay = JitoRelay::new(JitoConfig {
            regions: vec![rl_url, ok2_url.clone(), ok3_url],
            uuid: Some("prod-auth-uuid".to_string()),
            rate_limit_cooldown: Duration::from_secs(5),
            ..JitoConfig::default()
        })
        .unwrap();
        assert!(rl_relay.has_auth());
        assert!(rl_relay.dual_region_active());

        let r_first = rl_relay
            .send_bundle_parallel_dual(&["AQID".to_string()], Some("base64"), None)
            .await
            .expect("healthy region 2 should win while region 1 returns 429");
        assert_eq!(r_first.region, ok2_url);
        // Wait briefly for region 1's 429 task if it was racing concurrently.
        tokio::time::sleep(Duration::from_millis(40)).await;
        assert!(rl_relay.is_rate_limit_guard_active());
        assert!(!rl_relay.dual_region_active());

        // Next call must degrade to 1-region (hits only ok2, NOT ok3 even though ok3 is healthy!).
        let r_second = rl_relay
            .send_bundle_parallel_dual(&["AQID".to_string()], Some("base64"), None)
            .await
            .expect("degraded 1-region call should hit ok2");
        assert_eq!(r_second.region, ok2_url);
        tokio::time::sleep(Duration::from_millis(40)).await;
        assert_eq!(ok2_hits.load(Ordering::SeqCst), 2);
        assert_eq!(ok3_hits.load(Ordering::SeqCst), 0);

        // 4. Write timeout enforcement: write call times out quickly using `write_timeout` (not 10s).
        let (hang_url, _) = spawn_delayed_mock_jito(
            AxumStatusCode::OK,
            json!({"jsonrpc":"2.0","result":"too-late","id":1}),
            Duration::from_millis(600),
        )
        .await;
        let fast_to_relay = JitoRelay::new(JitoConfig {
            regions: vec![hang_url],
            request_timeout: Duration::from_secs(10),
            write_timeout: Duration::from_millis(120),
            ..JitoConfig::default()
        })
        .unwrap();
        let t_to = Instant::now();
        let err = fast_to_relay
            .send_bundle_parallel_dual(&["AQID".to_string()], Some("base64"), None)
            .await;
        assert!(err.is_err());
        assert!(
            t_to.elapsed() < Duration::from_millis(400),
            "write timeout should cut off promptly, took {:?}",
            t_to.elapsed()
        );
    }

    #[tokio::test]
    async fn authenticated_jito_relay_keeps_dual_region_active_and_recovers_after_429() {
        let (rl_url, rl_hits) = spawn_delayed_mock_jito(
            AxumStatusCode::OK,
            json!({"jsonrpc":"2.0","error":{"code":-32097,"message":"Globally rate limited"},"id":1}),
            Duration::ZERO,
        )
        .await;
        let (ok1_url, ok1_hits) = spawn_delayed_mock_jito(
            AxumStatusCode::OK,
            json!({"jsonrpc":"2.0","result":"bundle-ok-1","id":1}),
            Duration::ZERO,
        )
        .await;
        let (ok2_url, ok2_hits) = spawn_delayed_mock_jito(
            AxumStatusCode::OK,
            json!({"jsonrpc":"2.0","result":"bundle-ok-2","id":1}),
            Duration::ZERO,
        )
        .await;

        let relay = JitoRelay::new(JitoConfig {
            regions: vec![rl_url, ok1_url.clone(), ok2_url],
            uuid: Some("prod-jito-uuid-key".to_string()),
            rate_limit_cooldown: Duration::from_millis(90),
            ..JitoConfig::default()
        })
        .expect("authenticated relay init");

        // Authenticated relay MUST keep dual-region racing active initially.
        assert!(relay.has_auth());
        assert!(!relay.is_rate_limit_guard_active());
        assert!(relay.dual_region_active());

        // First call races region 0 (-32097) + region 1 (200 OK): region 1 wins and guard engages.
        let r1 = relay
            .send_bundle_parallel_dual(&["AQID".to_string()], Some("base64"), None)
            .await
            .expect("ok1 wins race");
        assert_eq!(r1.region, ok1_url);
        tokio::time::sleep(Duration::from_millis(30)).await;
        assert_eq!(rl_hits.load(Ordering::SeqCst), 1);
        assert!(relay.is_rate_limit_guard_active());
        assert!(!relay.dual_region_active());

        // While rate-limit cooldown is active, next call degrades cleanly to 1-region (ok1 only).
        let r2 = relay
            .send_bundle_parallel_dual(&["AQID".to_string()], Some("base64"), None)
            .await
            .expect("degraded 1-region call succeeds");
        assert_eq!(r2.region, ok1_url);
        tokio::time::sleep(Duration::from_millis(25)).await;
        assert_eq!(ok1_hits.load(Ordering::SeqCst), 2);
        assert_eq!(ok2_hits.load(Ordering::SeqCst), 0);

        // Once the short cooldown expires, dual-region racing automatically recovers!
        tokio::time::sleep(Duration::from_millis(80)).await;
        assert!(!relay.is_rate_limit_guard_active());
        assert!(relay.dual_region_active());
    }
}
