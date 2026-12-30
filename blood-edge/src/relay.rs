//! Geo-proximity regional write-relay racing local Jito Block Engine endpoints
//! against the Amsterdam Blood origin (Prophet QUIC direct-to-leader + Amsterdam Jito).
//!
//! Responsibilities:
//! - Maps each regional POP IATA colo (`IST`, `FRA`, `EWR`, `SIN`, etc.) to its
//!   nearest primary and secondary Jito Block Engine base URLs, with deterministic
//!   hermetic override behavior when `relay_jito_url` is explicitly configured.
//! - Maintains a dedicated persistent HTTP/2 keep-alive `reqwest::Client` and a
//!   20-second background `getTipAccounts` warmup loop so TLS + HTTP/2 connections
//!   stay permanently hot.
//! - Enforces an adaptive per-endpoint 15-second cooldown on HTTP 429, HTTP 503,
//!   or Jito JSON-RPC rate-limit errors (`-32097` / `"rate limit"`).
//! - Races `sendTransaction` across MEV-safe (`?bundleOnly=true` Jito-only),
//!   preflight-enforced (`skipPreflight: false` origin-only), or dual-rail turbo
//!   (local/secondary Jito vs Amsterdam origin) modes, and `sendBundle` (up to 3 rails:
//!   primary Jito vs secondary Jito vs Amsterdam origin) concurrently via
//!   `FuturesUnordered`, returning on the first valid HTTP 200 JSON-RPC `"result"`
//!   response without `"error"`.

use anyhow::{bail, Context, Result};
use bytes::Bytes;
use futures_util::stream::{FuturesUnordered, StreamExt};
use http::StatusCode;
use reqwest::header::{HeaderValue, CONTENT_TYPE};
use reqwest::Client;
use serde_json::{json, Value};
use std::fmt;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::task::JoinHandle;
use tracing::{debug, info, warn};

/// Official Jito Block Engine endpoint base URLs by region.
pub const JITO_FRANKFURT: &str = "https://frankfurt.mainnet.block-engine.jito.wtf";
pub const JITO_AMSTERDAM: &str = "https://amsterdam.mainnet.block-engine.jito.wtf";
pub const JITO_LONDON: &str = "https://london.mainnet.block-engine.jito.wtf";
pub const JITO_NEW_YORK: &str = "https://ny.mainnet.block-engine.jito.wtf";
pub const JITO_SALT_LAKE: &str = "https://slc.mainnet.block-engine.jito.wtf";
pub const JITO_TOKYO: &str = "https://tokyo.mainnet.block-engine.jito.wtf";
pub const JITO_SINGAPORE: &str = "https://singapore.mainnet.block-engine.jito.wtf";

const JITO_TRANSACTIONS_PATH: &str = "/api/v1/transactions";
const JITO_TRANSACTIONS_BUNDLE_ONLY_PATH: &str = "/api/v1/transactions?bundleOnly=true";
const JITO_BUNDLES_PATH: &str = "/api/v1/bundles";
const JITO_AUTH_HEADER: &str = "x-jito-auth";
const BLOOD_SEND_KEY_HEADER: &str = "X-Blood-Send-Key";
const ORIGIN_SEND_KEY_HEADER: &str = "X-Send-Key";
const JITO_RATE_LIMIT_RPC_CODE: i64 = -32097;

const DEFAULT_COOLDOWN_MS: u64 = 15_000;
const MIN_RELAY_TIMEOUT_MS: u64 = 500;
const JITO_CONNECT_TIMEOUT: Duration = Duration::from_millis(1_200);
const JITO_POOL_IDLE_TIMEOUT: Duration = Duration::from_secs(90);
const JITO_POOL_MAX_IDLE_PER_HOST: usize = 16;
const JITO_HTTP2_KEEPALIVE_INTERVAL: Duration = Duration::from_secs(15);
const KEEPALIVE_LOOP_INTERVAL: Duration = Duration::from_secs(20);
const KEEPALIVE_PROBE_TIMEOUT: Duration = Duration::from_secs(3);

const WARMUP_GET_TIP_ACCOUNTS_BODY: &[u8] =
    br#"{"jsonrpc":"2.0","id":1,"method":"getTipAccounts","params":[]}"#;

/// Routing options parsed from `sendTransaction` `params[1]` (and optional URL query flags).
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct SendTxOptions {
    pub bundle_only: bool,
    pub skip_preflight: Option<bool>,
    pub jito_only: bool,
}

impl SendTxOptions {
    /// Parses `sendTransaction` routing flags from JSON-RPC `params` (`params[1]`).
    pub fn from_params(params: Option<&Value>) -> Self {
        let Some(opts) = params
            .and_then(Value::as_array)
            .and_then(|arr| arr.get(1))
            .and_then(Value::as_object)
        else {
            return Self::default();
        };

        let bundle_only = opts
            .get("bundleOnly")
            .or_else(|| opts.get("bundle_only"))
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let jito_only = opts
            .get("jitoOnly")
            .or_else(|| opts.get("jito_only"))
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let skip_preflight = opts
            .get("skipPreflight")
            .or_else(|| opts.get("skip_preflight"))
            .and_then(Value::as_bool);

        Self {
            bundle_only,
            skip_preflight,
            jito_only,
        }
    }

    /// Parses `sendTransaction` routing flags directly from a raw JSON-RPC request body.
    pub fn from_request_body(body: &[u8]) -> Self {
        let Ok(val) = serde_json::from_slice::<Value>(body) else {
            return Self::default();
        };
        Self::from_params(val.get("params"))
    }

    /// Returns `true` when MEV-protected Jito-only (`?bundleOnly=true`) routing is required.
    #[inline]
    pub fn requires_jito_bundle_only(&self) -> bool {
        self.bundle_only || self.jito_only
    }

    /// Returns `true` when the caller explicitly requested local simulation preflight
    /// (`skipPreflight: false`) without requesting Jito-only MEV protection.
    #[inline]
    pub fn requires_origin_preflight(&self) -> bool {
        !self.requires_jito_bundle_only() && self.skip_preflight == Some(false)
    }
}

/// Result returned by [`RegionalRelay::race_send_transaction`],
/// [`RegionalRelay::race_send_transaction_with_options`], and
/// [`RegionalRelay::race_send_bundle`].
#[derive(Clone, Debug)]
pub struct RelayOutcome {
    pub status: StatusCode,
    pub body: Bytes,
    pub winner: String,
    pub latency_ms: f64,
}

/// Maps a regional POP 3-letter IATA colo code to its default `(primary, secondary)`
/// Jito Block Engine base URLs ordered by network proximity.
pub fn default_jito_endpoints_for_colo(colo: &str) -> (&'static str, &'static str) {
    match colo.trim().to_ascii_uppercase().as_str() {
        "AMS" => (JITO_AMSTERDAM, JITO_LONDON),
        "LON" | "LHR" => (JITO_LONDON, JITO_AMSTERDAM),
        "FRA" | "IST" | "WAW" | "MAD" | "CDG" | "MXP" => (JITO_FRANKFURT, JITO_AMSTERDAM),
        "EWR" | "NYC" | "IAD" | "ORD" | "MIA" | "BOS" | "YYZ" => (JITO_NEW_YORK, JITO_SALT_LAKE),
        "SLC" | "LAX" | "SJC" | "SEA" | "DFW" => (JITO_SALT_LAKE, JITO_NEW_YORK),
        "SIN" | "SGP" => (JITO_SINGAPORE, JITO_TOKYO),
        "TYO" | "NRT" | "ICN" | "HKG" | "SYD" => (JITO_TOKYO, JITO_SINGAPORE),
        _ => (JITO_AMSTERDAM, JITO_FRANKFURT),
    }
}

/// Returns `true` when `body` is a valid JSON-RPC 2.0 response object containing a
/// non-null, non-empty `"result"` and no non-null `"error"` field.
pub fn is_jsonrpc_success(body: &[u8]) -> bool {
    let Ok(val) = serde_json::from_slice::<Value>(body) else {
        return false;
    };
    let Some(obj) = val.as_object() else {
        return false;
    };
    if obj.get("error").is_some_and(|v| !v.is_null()) {
        return false;
    }
    match obj.get("result") {
        Some(Value::Null) | None => false,
        Some(Value::String(s)) => !s.is_empty(),
        Some(_) => true,
    }
}

/// Returns `true` when `body` is a valid JSON-RPC response object containing a non-null `"error"`.
fn has_jsonrpc_error(body: &[u8]) -> bool {
    let Ok(val) = serde_json::from_slice::<Value>(body) else {
        return false;
    };
    val.as_object()
        .and_then(|obj| obj.get("error"))
        .is_some_and(|err| !err.is_null())
}

/// Returns `true` when a Jito HTTP status or JSON-RPC error indicates rate-limiting
/// or temporary overload (`429`, `503`, JSON-RPC `-32097`, or `"rate limit"` text).
fn is_rate_limit_response(status: StatusCode, body: &[u8]) -> bool {
    if status == StatusCode::TOO_MANY_REQUESTS || status == StatusCode::SERVICE_UNAVAILABLE {
        return true;
    }
    let Ok(val) = serde_json::from_slice::<Value>(body) else {
        return false;
    };
    let Some(err) = val.get("error").filter(|v| !v.is_null()) else {
        return false;
    };
    if let Some(code) = err.get("code").and_then(Value::as_i64) {
        if code == JITO_RATE_LIMIT_RPC_CODE {
            return true;
        }
    }
    if let Some(msg) = err
        .get("message")
        .and_then(Value::as_str)
        .or_else(|| err.as_str())
    {
        let lower = msg.to_ascii_lowercase();
        if lower.contains("rate limit")
            || lower.contains("rate-limit")
            || lower.contains("too many requests")
            || lower.contains("globally rate limited")
        {
            return true;
        }
    }
    false
}

/// Extracts a concise region/host label for `X-Blood-Relay-Winner`
/// (e.g. `https://frankfurt.mainnet.block-engine.jito.wtf` -> `"frankfurt"`).
fn endpoint_label(base_url: &str) -> String {
    let without_scheme = base_url
        .strip_prefix("https://")
        .or_else(|| base_url.strip_prefix("http://"))
        .unwrap_or(base_url);
    let host = without_scheme.split('/').next().unwrap_or(without_scheme);
    let lower = host.to_ascii_lowercase();
    if lower.ends_with(".block-engine.jito.wtf") {
        if let Some(region) = lower.split('.').next().filter(|s| !s.is_empty()) {
            return region.to_string();
        }
    }
    if host.is_empty() {
        "custom".to_string()
    } else {
        host.to_string()
    }
}

fn normalize_url(raw: Option<&str>) -> Option<String> {
    raw.map(str::trim)
        .map(|s| s.trim_end_matches('/'))
        .filter(|s| !s.is_empty())
        .map(ToString::to_string)
}

fn validate_http_url(url: &str) -> Result<()> {
    if !url.starts_with("https://") && !url.starts_with("http://") {
        bail!("invalid Jito endpoint URL (expected http:// or https://): {url}");
    }
    Ok(())
}

fn extract_request_id(request_body: &[u8]) -> Value {
    serde_json::from_slice::<Value>(request_body)
        .ok()
        .and_then(|v| v.get("id").cloned())
        .unwrap_or(Value::Null)
}

struct JitoEndpoint {
    base_url: String,
    label: String,
    cooldown_until_ms: AtomicU64,
}

impl JitoEndpoint {
    fn new(base_url: String) -> Self {
        let label = endpoint_label(&base_url);
        Self {
            base_url,
            label,
            cooldown_until_ms: AtomicU64::new(0),
        }
    }
}

#[derive(Default)]
struct RelayStats {
    primary_attempts: AtomicU64,
    primary_wins: AtomicU64,
    primary_429s: AtomicU64,
    secondary_attempts: AtomicU64,
    secondary_wins: AtomicU64,
    secondary_429s: AtomicU64,
    origin_attempts: AtomicU64,
    origin_wins: AtomicU64,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum RailKind {
    PrimaryJito,
    SecondaryJito,
    Origin,
}

struct RailTarget {
    kind: RailKind,
    url: String,
    winner_label: String,
}

struct RailFailure {
    kind: RailKind,
    status: Option<StatusCode>,
    body: Option<Bytes>,
    has_jsonrpc_error: bool,
    transport_error: Option<String>,
}

enum RailAttempt {
    Success {
        kind: RailKind,
        status: StatusCode,
        body: Bytes,
        winner: String,
    },
    Failure(RailFailure),
}

/// Regional dual-rail write relay racing local Jito Block Engine endpoints
/// concurrently against the Amsterdam Blood origin (Prophet QUIC + Amsterdam Jito).
pub struct RegionalRelay {
    colo: String,
    jito_client: Client,
    origin_client: Client,
    endpoints: Vec<JitoEndpoint>,
    jito_auth: Option<HeaderValue>,
    timeout: Duration,
    cooldown_ms: u64,
    epoch: Instant,
    stats: RelayStats,
}

impl fmt::Debug for RegionalRelay {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let urls: Vec<&str> = self
            .endpoints
            .iter()
            .map(|e| e.base_url.as_str())
            .collect();
        f.debug_struct("RegionalRelay")
            .field("colo", &self.colo)
            .field("endpoints", &urls)
            .field("auth_configured", &self.jito_auth.is_some())
            .field("timeout", &self.timeout)
            .field("cooldown_ms", &self.cooldown_ms)
            .finish()
    }
}

impl RegionalRelay {
    /// Constructs a [`RegionalRelay`] from [`crate::config::EdgeConfig`] and a shared
    /// origin HTTP client.
    pub fn new(config: &crate::config::EdgeConfig, origin_client: Client) -> Result<Self> {
        Self::from_parts(
            &config.colo,
            config.relay_jito_url.as_deref(),
            config.relay_jito_secondary_url.as_deref(),
            config.relay_jito_auth.as_deref(),
            config.relay_timeout_ms,
            origin_client,
        )
    }

    fn from_parts(
        colo: &str,
        relay_jito_url: Option<&str>,
        relay_jito_secondary_url: Option<&str>,
        relay_jito_auth: Option<&str>,
        relay_timeout_ms: u64,
        origin_client: Client,
    ) -> Result<Self> {
        let normalized_colo = {
            let trimmed = colo.trim();
            if trimmed.is_empty() {
                "LOCAL".to_string()
            } else {
                trimmed.to_ascii_uppercase()
            }
        };

        let primary_override = normalize_url(relay_jito_url);
        let secondary_override = normalize_url(relay_jito_secondary_url);
        let (default_primary, default_secondary) =
            default_jito_endpoints_for_colo(&normalized_colo);

        // When `relay_jito_url` is explicitly configured (e.g. a local loopback mock in
        // integration tests), do NOT silently attach a public Jito secondary unless
        // `relay_jito_secondary_url` is explicitly configured as well.
        let (primary_url, secondary_url) = match (primary_override, secondary_override) {
            (Some(primary), Some(secondary)) => (primary, Some(secondary)),
            (Some(primary), None) => (primary, None),
            (None, Some(secondary)) => (default_primary.to_string(), Some(secondary)),
            (None, None) => (
                default_primary.to_string(),
                Some(default_secondary.to_string()),
            ),
        };

        validate_http_url(&primary_url)?;
        if let Some(ref sec) = secondary_url {
            validate_http_url(sec)?;
        }

        let mut endpoints = Vec::with_capacity(2);
        endpoints.push(JitoEndpoint::new(primary_url));
        if let Some(sec) = secondary_url {
            endpoints.push(JitoEndpoint::new(sec));
        }

        let jito_auth = match relay_jito_auth.map(str::trim).filter(|s| !s.is_empty()) {
            Some(token) => {
                let hv = HeaderValue::from_str(token)
                    .context("RELAY_JITO_AUTH contains invalid HTTP header characters")?;
                Some(hv)
            }
            None => None,
        };

        let timeout = Duration::from_millis(relay_timeout_ms.max(MIN_RELAY_TIMEOUT_MS));

        let jito_client = Client::builder()
            .tcp_nodelay(true)
            .tcp_keepalive(Duration::from_secs(30))
            .pool_idle_timeout(JITO_POOL_IDLE_TIMEOUT)
            .pool_max_idle_per_host(JITO_POOL_MAX_IDLE_PER_HOST)
            .http2_adaptive_window(true)
            .http2_keep_alive_interval(JITO_HTTP2_KEEPALIVE_INTERVAL)
            .http2_keep_alive_while_idle(true)
            .connect_timeout(JITO_CONNECT_TIMEOUT)
            .timeout(timeout)
            .user_agent("blood-edge/0.1")
            .build()
            .context("failed to build HTTP/2 keep-alive client for RegionalRelay")?;

        info!(
            colo = %normalized_colo,
            primary = %endpoints[0].base_url,
            secondary = endpoints.get(1).map(|e| e.base_url.as_str()).unwrap_or("none"),
            timeout_ms = timeout.as_millis() as u64,
            auth_configured = jito_auth.is_some(),
            "initialized RegionalRelay"
        );

        Ok(Self {
            colo: normalized_colo,
            jito_client,
            origin_client,
            endpoints,
            jito_auth,
            timeout,
            cooldown_ms: DEFAULT_COOLDOWN_MS,
            epoch: Instant::now(),
            stats: RelayStats::default(),
        })
    }

    /// Spawns a background warmup loop every 20 seconds that sends a lightweight
    /// `getTipAccounts` POST to configured Jito endpoints (skipping any endpoint in
    /// cooldown) so TLS and HTTP/2 connections stay hot for live write traffic.
    pub fn spawn_keepalive_loop(self: &Arc<Self>) -> JoinHandle<()> {
        let relay = Arc::clone(self);
        tokio::spawn(async move {
            let mut interval = tokio::time::interval(KEEPALIVE_LOOP_INTERVAL);
            interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);

            loop {
                interval.tick().await;
                relay.warmup_endpoints_once().await;
            }
        })
    }

    /// Races a `sendTransaction` JSON-RPC request according to options parsed from `body`:
    /// - `bundleOnly: true` or `jitoOnly: true`: races ONLY Jito
    ///   `{jito}/api/v1/transactions?bundleOnly=true` rails (primary + secondary if configured),
    ///   never leaking to public TPU on origin.
    /// - `skipPreflight: false`: routes exclusively to `origin_url` so local simulation preflight
    ///   executes before any submission.
    /// - Default turbo (`skipPreflight: true` or omitted): races primary/secondary Jito against
    ///   Amsterdam Blood origin (`origin_url`, Prophet QUIC + Amsterdam Jito).
    pub async fn race_send_transaction(
        &self,
        body: Bytes,
        origin_url: &str,
        send_key: Option<&str>,
    ) -> RelayOutcome {
        let options = SendTxOptions::from_request_body(&body);
        self.race_send_transaction_with_options(body, origin_url, send_key, options)
            .await
    }

    /// Races a `sendTransaction` JSON-RPC request using caller-parsed [`SendTxOptions`].
    ///
    /// Returns immediately upon receiving the first HTTP 200 JSON-RPC response containing
    /// `"result"` and no `"error"`. If all rails fail, returns the most informative error
    /// (preferring origin's Solana simulation/preflight JSON-RPC error when available).
    pub async fn race_send_transaction_with_options(
        &self,
        body: Bytes,
        origin_url: &str,
        send_key: Option<&str>,
        options: SendTxOptions,
    ) -> RelayOutcome {
        // 1. Strict MEV protection (`bundleOnly: true` or `jitoOnly: true`):
        //    ONLY hit Jito `/api/v1/transactions?bundleOnly=true` rails, NEVER public TPU.
        if options.requires_jito_bundle_only() {
            let mut rails = Vec::with_capacity(self.endpoints.len());

            if !self.is_endpoint_in_cooldown(0) {
                let primary = &self.endpoints[0];
                rails.push(RailTarget {
                    kind: RailKind::PrimaryJito,
                    url: format!("{}{}", primary.base_url, JITO_TRANSACTIONS_BUNDLE_ONLY_PATH),
                    winner_label: format!("local-jito:{}", primary.label),
                });
            }

            if let Some(secondary) = self.endpoints.get(1) {
                if !self.is_endpoint_in_cooldown(1) {
                    rails.push(RailTarget {
                        kind: RailKind::SecondaryJito,
                        url: format!(
                            "{}{}",
                            secondary.base_url, JITO_TRANSACTIONS_BUNDLE_ONLY_PATH
                        ),
                        winner_label: format!("secondary-jito:{}", secondary.label),
                    });
                }
            }

            return self.race_rails(rails, body, send_key).await;
        }

        // 2. Explicit preflight enforcement (`skipPreflight: false`):
        //    Route exclusively to origin so `blood-state` / `blood-svm` runs preflight first.
        if options.requires_origin_preflight() {
            let mut rails = Vec::with_capacity(1);
            let trimmed_origin = origin_url.trim();
            if !trimmed_origin.is_empty() {
                rails.push(RailTarget {
                    kind: RailKind::Origin,
                    url: trimmed_origin.to_string(),
                    winner_label: "origin-preflight".to_string(),
                });
            }
            return self.race_rails(rails, body, send_key).await;
        }

        // 3. Default turbo non-bundleOnly (`skipPreflight: true` or omitted):
        //    Race local Jito (or secondary when primary is in cooldown) + origin-prophet.
        let mut rails = Vec::with_capacity(2);

        if !self.is_endpoint_in_cooldown(0) {
            let primary = &self.endpoints[0];
            rails.push(RailTarget {
                kind: RailKind::PrimaryJito,
                url: format!("{}{}", primary.base_url, JITO_TRANSACTIONS_PATH),
                winner_label: format!("local-jito:{}", primary.label),
            });
        } else if let Some(secondary) = self.endpoints.get(1) {
            if !self.is_endpoint_in_cooldown(1) {
                rails.push(RailTarget {
                    kind: RailKind::SecondaryJito,
                    url: format!("{}{}", secondary.base_url, JITO_TRANSACTIONS_PATH),
                    winner_label: format!("secondary-jito:{}", secondary.label),
                });
            }
        }

        let trimmed_origin = origin_url.trim();
        if !trimmed_origin.is_empty() {
            rails.push(RailTarget {
                kind: RailKind::Origin,
                url: trimmed_origin.to_string(),
                winner_label: "origin-prophet".to_string(),
            });
        }

        self.race_rails(rails, body, send_key).await
    }

    /// Races a `sendBundle` JSON-RPC request across primary local Jito
    /// (`{primary}/api/v1/bundles`), secondary Jito (if configured and not in cooldown),
    /// and Amsterdam Blood origin (`origin_url`), returning the first valid bundle ID.
    pub async fn race_send_bundle(
        &self,
        body: Bytes,
        origin_url: &str,
        send_key: Option<&str>,
    ) -> RelayOutcome {
        let mut rails = Vec::with_capacity(3);

        if !self.is_endpoint_in_cooldown(0) {
            let primary = &self.endpoints[0];
            rails.push(RailTarget {
                kind: RailKind::PrimaryJito,
                url: format!("{}{}", primary.base_url, JITO_BUNDLES_PATH),
                winner_label: format!("local-jito:{}", primary.label),
            });
        }

        if let Some(secondary) = self.endpoints.get(1) {
            if !self.is_endpoint_in_cooldown(1) {
                rails.push(RailTarget {
                    kind: RailKind::SecondaryJito,
                    url: format!("{}{}", secondary.base_url, JITO_BUNDLES_PATH),
                    winner_label: format!("secondary-jito:{}", secondary.label),
                });
            }
        }

        let trimmed_origin = origin_url.trim();
        if !trimmed_origin.is_empty() {
            rails.push(RailTarget {
                kind: RailKind::Origin,
                url: trimmed_origin.to_string(),
                winner_label: "origin-prophet".to_string(),
            });
        }

        self.race_rails(rails, body, send_key).await
    }

    /// Returns a lock-free JSON telemetry snapshot of configured endpoints, active
    /// cooldown states, and atomic attempt/win/429 counters.
    pub fn status_json(&self) -> Value {
        let now = self.now_ms();
        let primary = &self.endpoints[0];
        let primary_remaining_ms = primary
            .cooldown_until_ms
            .load(Ordering::Acquire)
            .saturating_sub(now);

        let (secondary_url, secondary_label, secondary_remaining_ms) = match self.endpoints.get(1) {
            Some(sec) => (
                Some(sec.base_url.as_str()),
                Some(sec.label.as_str()),
                sec.cooldown_until_ms
                    .load(Ordering::Acquire)
                    .saturating_sub(now),
            ),
            None => (None, None, 0),
        };

        json!({
            "colo": self.colo,
            "primary_jito_url": primary.base_url,
            "primary_label": primary.label,
            "primary_in_cooldown": primary_remaining_ms > 0,
            "primary_cooldown_remaining_ms": primary_remaining_ms,
            "secondary_jito_url": secondary_url,
            "secondary_label": secondary_label,
            "secondary_in_cooldown": secondary_remaining_ms > 0,
            "secondary_cooldown_remaining_ms": secondary_remaining_ms,
            "auth_configured": self.jito_auth.is_some(),
            "timeout_ms": self.timeout.as_millis() as u64,
            "cooldown_ms": self.cooldown_ms,
            "primary_attempts": self.stats.primary_attempts.load(Ordering::Relaxed),
            "primary_wins": self.stats.primary_wins.load(Ordering::Relaxed),
            "primary_429s": self.stats.primary_429s.load(Ordering::Relaxed),
            "secondary_attempts": self.stats.secondary_attempts.load(Ordering::Relaxed),
            "secondary_wins": self.stats.secondary_wins.load(Ordering::Relaxed),
            "secondary_429s": self.stats.secondary_429s.load(Ordering::Relaxed),
            "origin_attempts": self.stats.origin_attempts.load(Ordering::Relaxed),
            "origin_wins": self.stats.origin_wins.load(Ordering::Relaxed),
        })
    }

    /// Returns the configured primary regional Jito Block Engine base URL.
    pub fn primary_jito_url(&self) -> &str {
        &self.endpoints[0].base_url
    }

    /// Returns the configured secondary Jito Block Engine base URL, if present.
    pub fn secondary_jito_url(&self) -> Option<&str> {
        self.endpoints.get(1).map(|e| e.base_url.as_str())
    }

    /// Returns `true` if endpoint `index` (`0` = primary, `1` = secondary) is currently
    /// in adaptive rate-limit cooldown. Out-of-bounds indices return `false`.
    pub fn is_endpoint_in_cooldown(&self, index: usize) -> bool {
        let Some(endpoint) = self.endpoints.get(index) else {
            return false;
        };
        endpoint.cooldown_until_ms.load(Ordering::Acquire) > self.now_ms()
    }

    /// Monotonic milliseconds since relay initialization (`>= 1`, so `0` cleanly
    /// denotes "no active cooldown").
    #[inline]
    fn now_ms(&self) -> u64 {
        (self.epoch.elapsed().as_millis() as u64).saturating_add(1)
    }

    fn trigger_cooldown(&self, index: usize, duration_ms: u64) {
        let Some(endpoint) = self.endpoints.get(index) else {
            return;
        };
        if duration_ms == 0 {
            return;
        }
        let until = self.now_ms().saturating_add(duration_ms);
        endpoint.cooldown_until_ms.fetch_max(until, Ordering::AcqRel);
    }

    fn record_attempt(&self, kind: RailKind) {
        match kind {
            RailKind::PrimaryJito => {
                self.stats.primary_attempts.fetch_add(1, Ordering::Relaxed);
            }
            RailKind::SecondaryJito => {
                self.stats
                    .secondary_attempts
                    .fetch_add(1, Ordering::Relaxed);
            }
            RailKind::Origin => {
                self.stats.origin_attempts.fetch_add(1, Ordering::Relaxed);
            }
        }
    }

    fn record_win(&self, kind: RailKind) {
        match kind {
            RailKind::PrimaryJito => {
                self.stats.primary_wins.fetch_add(1, Ordering::Relaxed);
            }
            RailKind::SecondaryJito => {
                self.stats.secondary_wins.fetch_add(1, Ordering::Relaxed);
            }
            RailKind::Origin => {
                self.stats.origin_wins.fetch_add(1, Ordering::Relaxed);
            }
        }
    }

    fn record_jito_rate_limit(&self, index: usize) {
        self.trigger_cooldown(index, self.cooldown_ms);
        match index {
            0 => {
                self.stats.primary_429s.fetch_add(1, Ordering::Relaxed);
            }
            1 => {
                self.stats.secondary_429s.fetch_add(1, Ordering::Relaxed);
            }
            _ => {}
        }
    }

    async fn warmup_endpoints_once(&self) {
        let probe_timeout = KEEPALIVE_PROBE_TIMEOUT.min(self.timeout.max(Duration::from_secs(2)));
        for (idx, endpoint) in self.endpoints.iter().enumerate() {
            if self.is_endpoint_in_cooldown(idx) {
                debug!(
                    endpoint = %endpoint.base_url,
                    index = idx,
                    "skipping Jito keepalive probe while endpoint is in cooldown"
                );
                continue;
            }
            let url = format!("{}{}", endpoint.base_url, JITO_BUNDLES_PATH);
            let mut req = self
                .jito_client
                .post(&url)
                .timeout(probe_timeout)
                .header(CONTENT_TYPE, "application/json")
                .body(Bytes::from_static(WARMUP_GET_TIP_ACCOUNTS_BODY));
            if let Some(ref auth) = self.jito_auth {
                req = req.header(JITO_AUTH_HEADER, auth.clone());
            }

            match req.send().await {
                Ok(resp) => {
                    let status = resp.status();
                    // Drain body so Hyper cleanly returns the HTTP/2 stream to the idle pool.
                    let body = resp.bytes().await.unwrap_or_default();
                    if is_rate_limit_response(status, &body) {
                        self.trigger_cooldown(idx, self.cooldown_ms);
                        warn!(
                            endpoint = %endpoint.base_url,
                            status = status.as_u16(),
                            cooldown_ms = self.cooldown_ms,
                            "Jito keepalive probe hit rate limit/503; entering cooldown"
                        );
                    } else {
                        debug!(
                            endpoint = %endpoint.base_url,
                            status = status.as_u16(),
                            "Jito HTTP/2 keepalive warmup probe complete"
                        );
                    }
                }
                Err(err) => {
                    debug!(
                        endpoint = %endpoint.base_url,
                        error = %err,
                        "Jito HTTP/2 keepalive warmup probe failed"
                    );
                }
            }
        }
    }

    async fn race_rails(
        &self,
        rails: Vec<RailTarget>,
        body: Bytes,
        send_key: Option<&str>,
    ) -> RelayOutcome {
        let started = Instant::now();

        if rails.is_empty() {
            let err_body = synthesize_error_body(&body, "No healthy write relay rails available");
            return RelayOutcome {
                status: StatusCode::SERVICE_UNAVAILABLE,
                body: err_body,
                winner: "error".to_string(),
                latency_ms: started.elapsed().as_secs_f64() * 1_000.0,
            };
        }

        let mut race = FuturesUnordered::new();
        for rail in rails {
            let body_clone = body.clone();
            race.push(self.execute_rail(rail, body_clone, send_key));
        }

        let mut failures: Vec<RailFailure> = Vec::new();
        while let Some(attempt) = race.next().await {
            match attempt {
                RailAttempt::Success {
                    kind,
                    status,
                    body: resp_body,
                    winner,
                } => {
                    self.record_win(kind);
                    let latency_ms = started.elapsed().as_secs_f64() * 1_000.0;
                    debug!(
                        winner = %winner,
                        latency_ms = format!("{latency_ms:.2}"),
                        "regional write relay succeeded"
                    );
                    return RelayOutcome {
                        status,
                        body: resp_body,
                        winner,
                        latency_ms,
                    };
                }
                RailAttempt::Failure(failure) => {
                    failures.push(failure);
                }
            }
        }

        let (status, err_body) = select_best_error(failures, &body);
        RelayOutcome {
            status,
            body: err_body,
            winner: "error".to_string(),
            latency_ms: started.elapsed().as_secs_f64() * 1_000.0,
        }
    }

    async fn execute_rail(
        &self,
        rail: RailTarget,
        body: Bytes,
        send_key: Option<&str>,
    ) -> RailAttempt {
        self.record_attempt(rail.kind);

        let req = match rail.kind {
            RailKind::PrimaryJito | RailKind::SecondaryJito => {
                let mut builder = self
                    .jito_client
                    .post(&rail.url)
                    .timeout(self.timeout)
                    .header(CONTENT_TYPE, "application/json")
                    .body(body);
                if let Some(ref auth) = self.jito_auth {
                    builder = builder.header(JITO_AUTH_HEADER, auth.clone());
                }
                builder
            }
            RailKind::Origin => {
                let mut builder = self
                    .origin_client
                    .post(&rail.url)
                    .timeout(self.timeout)
                    .header(CONTENT_TYPE, "application/json")
                    .body(body);
                if let Some(key) = send_key.map(str::trim).filter(|k| !k.is_empty()) {
                    builder = builder
                        .header(BLOOD_SEND_KEY_HEADER, key)
                        .header(ORIGIN_SEND_KEY_HEADER, key);
                }
                builder
            }
        };

        // In a task of its own: whoever wins the race, the other rails still carry the transaction to its end.
        // Dropping a `JoinHandle` leaves its task running, dropping the request itself would cancel it.
        let sent = tokio::spawn(async move {
            let resp = req.send().await.map_err(|err| (None::<StatusCode>, err.to_string()))?;
            let status = resp.status();
            match resp.bytes().await {
                Ok(body) => Ok((status, body)),
                Err(err) => Err((Some(status), format!("body read error: {err}"))),
            }
        })
        .await
        .unwrap_or_else(|err| Err((None, format!("rail task error: {err}"))));

        let (status, resp_body) = match sent {
            Ok(answer) => answer,
            Err((status, err)) => {
                warn!(
                    rail = %rail.winner_label,
                    url = %rail.url,
                    status = status.map(|s| s.as_u16()),
                    error = %err,
                    "write relay rail transport failure"
                );
                return RailAttempt::Failure(RailFailure {
                    kind: rail.kind,
                    status,
                    body: None,
                    has_jsonrpc_error: false,
                    transport_error: Some(format!("{}: {err}", rail.winner_label)),
                });
            }
        };

        if status == StatusCode::OK && is_jsonrpc_success(&resp_body) {
            return RailAttempt::Success {
                kind: rail.kind,
                status,
                body: resp_body,
                winner: rail.winner_label,
            };
        }

        match rail.kind {
            RailKind::PrimaryJito if is_rate_limit_response(status, &resp_body) => {
                self.record_jito_rate_limit(0);
                warn!(
                    endpoint = %rail.url,
                    status = status.as_u16(),
                    cooldown_ms = self.cooldown_ms,
                    "primary Jito endpoint rate-limited/503; cooling down"
                );
            }
            RailKind::SecondaryJito if is_rate_limit_response(status, &resp_body) => {
                self.record_jito_rate_limit(1);
                warn!(
                    endpoint = %rail.url,
                    status = status.as_u16(),
                    cooldown_ms = self.cooldown_ms,
                    "secondary Jito endpoint rate-limited/503; cooling down"
                );
            }
            _ => {
                debug!(
                    rail = %rail.winner_label,
                    status = status.as_u16(),
                    "write relay rail returned non-success response"
                );
            }
        }

        let rpc_err = has_jsonrpc_error(&resp_body);
        RailAttempt::Failure(RailFailure {
            kind: rail.kind,
            status: Some(status),
            body: Some(resp_body),
            has_jsonrpc_error: rpc_err,
            transport_error: None,
        })
    }
}

fn failure_priority(failure: &RailFailure) -> u8 {
    let has_body = failure.body.as_ref().is_some_and(|b| !b.is_empty());
    match failure.kind {
        // Prefer origin's structured Solana simulation / preflight JSON-RPC error first.
        RailKind::Origin if failure.has_jsonrpc_error && has_body => 0,
        // Next, prefer a structured JSON-RPC error from Jito over an opaque non-JSON HTTP error.
        RailKind::PrimaryJito | RailKind::SecondaryJito
            if failure.has_jsonrpc_error && has_body =>
        {
            1
        }
        // Next, any non-empty HTTP response from origin, then Jito.
        RailKind::Origin if has_body => 2,
        RailKind::PrimaryJito | RailKind::SecondaryJito if has_body => 3,
        _ => 4,
    }
}

fn select_best_error(failures: Vec<RailFailure>, request_body: &[u8]) -> (StatusCode, Bytes) {
    let best = failures.iter().min_by_key(|f| failure_priority(f));
    if let Some(failure) = best {
        if failure_priority(failure) < 4 {
            if let (Some(status), Some(body)) = (failure.status, failure.body.clone()) {
                return (status, body);
            }
        }
    }

    let summary: Vec<&str> = failures
        .iter()
        .filter_map(|f| f.transport_error.as_deref())
        .collect();
    let message = if summary.is_empty() {
        "All regional write relay rails failed".to_string()
    } else {
        format!(
            "All regional write relay rails failed: {}",
            summary.join("; ")
        )
    };
    (
        StatusCode::BAD_GATEWAY,
        synthesize_error_body(request_body, &message),
    )
}

fn synthesize_error_body(request_body: &[u8], message: &str) -> Bytes {
    let id = extract_request_id(request_body);
    let payload = json!({
        "jsonrpc": "2.0",
        "error": {
            "code": -32000,
            "message": message,
        },
        "id": id,
    });
    Bytes::from(serde_json::to_vec(&payload).unwrap_or_else(|_| {
        br#"{"jsonrpc":"2.0","error":{"code":-32000,"message":"write relay error"},"id":null}"#
            .to_vec()
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::EdgeConfig;
    use axum::http::{HeaderMap, Uri};
    use axum::routing::post;
    use axum::Router;
    use tokio::net::TcpListener;
    use tokio::sync::Mutex;

    #[test]
    fn regional_relay_is_send_and_sync() {
        fn assert_send_sync<T: Send + Sync + 'static>() {}
        assert_send_sync::<RegionalRelay>();
    }

    #[test]
    fn geo_proximity_default_jito_endpoints_for_all_regions() {
        assert_eq!(
            default_jito_endpoints_for_colo("AMS"),
            (JITO_AMSTERDAM, JITO_LONDON)
        );
        assert_eq!(
            default_jito_endpoints_for_colo(" ams "),
            (JITO_AMSTERDAM, JITO_LONDON)
        );
        for colo in ["LON", "lon", "LHR"] {
            assert_eq!(
                default_jito_endpoints_for_colo(colo),
                (JITO_LONDON, JITO_AMSTERDAM),
                "unexpected endpoints for London colo {colo}"
            );
        }
        for colo in ["IST", "ist", " fra ", "WAW", "MAD", "CDG", "MXP"] {
            assert_eq!(
                default_jito_endpoints_for_colo(colo),
                (JITO_FRANKFURT, JITO_AMSTERDAM),
                "unexpected endpoints for EU colo {colo}"
            );
        }
        for colo in ["EWR", "NYC", "IAD", "ORD", "MIA", "BOS", "YYZ"] {
            assert_eq!(
                default_jito_endpoints_for_colo(colo),
                (JITO_NEW_YORK, JITO_SALT_LAKE),
                "unexpected endpoints for US-East colo {colo}"
            );
        }
        for colo in ["SLC", "LAX", "SJC", "SEA", "DFW"] {
            assert_eq!(
                default_jito_endpoints_for_colo(colo),
                (JITO_SALT_LAKE, JITO_NEW_YORK),
                "unexpected endpoints for US-West colo {colo}"
            );
        }
        for colo in ["SIN", "sin", "SGP"] {
            assert_eq!(
                default_jito_endpoints_for_colo(colo),
                (JITO_SINGAPORE, JITO_TOKYO),
                "unexpected endpoints for Singapore colo {colo}"
            );
        }
        for colo in ["TYO", "NRT", "HKG", "ICN", "SYD"] {
            assert_eq!(
                default_jito_endpoints_for_colo(colo),
                (JITO_TOKYO, JITO_SINGAPORE),
                "unexpected endpoints for APAC colo {colo}"
            );
        }
        for colo in ["LOCAL", "GRU", "JNB", ""] {
            assert_eq!(
                default_jito_endpoints_for_colo(colo),
                (JITO_AMSTERDAM, JITO_FRANKFURT),
                "unexpected fallback endpoints for colo {colo}"
            );
        }
    }

    #[test]
    fn send_tx_options_parses_bundle_only_jito_only_and_skip_preflight() {
        assert_eq!(SendTxOptions::from_params(None), SendTxOptions::default());
        assert_eq!(
            SendTxOptions::from_params(Some(&json!(["AAAA"]))),
            SendTxOptions::default()
        );

        let bundle = SendTxOptions::from_params(Some(&json!([
            "AAAA",
            {"encoding": "base64", "bundleOnly": true}
        ])));
        assert!(bundle.bundle_only);
        assert!(!bundle.jito_only);
        assert_eq!(bundle.skip_preflight, None);
        assert!(bundle.requires_jito_bundle_only());
        assert!(!bundle.requires_origin_preflight());

        let jito_only = SendTxOptions::from_params(Some(&json!([
            "AAAA",
            {"encoding": "base64", "jitoOnly": true, "skipPreflight": false}
        ])));
        assert!(!jito_only.bundle_only);
        assert!(jito_only.jito_only);
        assert_eq!(jito_only.skip_preflight, Some(false));
        assert!(jito_only.requires_jito_bundle_only());
        assert!(!jito_only.requires_origin_preflight());

        let preflight = SendTxOptions::from_params(Some(&json!([
            "AAAA",
            {"encoding": "base64", "skipPreflight": false}
        ])));
        assert!(!preflight.requires_jito_bundle_only());
        assert!(preflight.requires_origin_preflight());

        let turbo = SendTxOptions::from_params(Some(&json!([
            "AAAA",
            {"encoding": "base64", "skipPreflight": true}
        ])));
        assert!(!turbo.requires_jito_bundle_only());
        assert!(!turbo.requires_origin_preflight());
    }

    #[test]
    fn new_from_edge_config_and_hermetic_primary_override() {
        let origin_client = Client::new();

        let default_cfg = EdgeConfig {
            colo: "IST".to_string(),
            ..EdgeConfig::default()
        };
        let default_relay =
            RegionalRelay::new(&default_cfg, origin_client.clone()).expect("default relay");
        assert_eq!(default_relay.primary_jito_url(), JITO_FRANKFURT);
        assert_eq!(default_relay.secondary_jito_url(), Some(JITO_AMSTERDAM));

        let hermetic_cfg = EdgeConfig {
            colo: "IST".to_string(),
            relay_jito_url: Some("http://127.0.0.1:19991/".to_string()),
            relay_jito_secondary_url: None,
            ..EdgeConfig::default()
        };
        let hermetic_relay =
            RegionalRelay::new(&hermetic_cfg, origin_client.clone()).expect("override relay");
        assert_eq!(hermetic_relay.primary_jito_url(), "http://127.0.0.1:19991");
        assert_eq!(hermetic_relay.secondary_jito_url(), None);

        let dual_cfg = EdgeConfig {
            colo: "IST".to_string(),
            relay_jito_url: Some("http://127.0.0.1:19991".to_string()),
            relay_jito_secondary_url: Some("http://127.0.0.1:19992/".to_string()),
            relay_jito_auth: Some("secret-uuid".to_string()),
            ..EdgeConfig::default()
        };
        let dual_relay = RegionalRelay::new(&dual_cfg, origin_client).expect("dual override relay");
        assert_eq!(dual_relay.primary_jito_url(), "http://127.0.0.1:19991");
        assert_eq!(
            dual_relay.secondary_jito_url(),
            Some("http://127.0.0.1:19992")
        );
        let dbg = format!("{dual_relay:?}");
        assert!(!dbg.contains("secret-uuid"));
    }

    #[test]
    fn jsonrpc_success_and_rate_limit_detection() {
        assert!(is_jsonrpc_success(
            br#"{"jsonrpc":"2.0","result":"5abcSignature","id":1}"#
        ));
        assert!(is_jsonrpc_success(
            br#"{"jsonrpc":"2.0","result":"bundleId123","error":null,"id":"a"}"#
        ));

        assert!(!is_jsonrpc_success(
            br#"{"jsonrpc":"2.0","error":{"code":-32097,"message":"Rate limit exceeded"},"id":1}"#
        ));
        assert!(!is_jsonrpc_success(
            br#"{"jsonrpc":"2.0","result":"sig","error":{"code":-32002,"message":"bad"},"id":1}"#
        ));
        assert!(!is_jsonrpc_success(
            br#"{"jsonrpc":"2.0","result":null,"id":1}"#
        ));
        assert!(!is_jsonrpc_success(
            br#"{"jsonrpc":"2.0","result":"","id":1}"#
        ));
        assert!(!is_jsonrpc_success(br#"{"jsonrpc":"2.0","id":1}"#));
        assert!(!is_jsonrpc_success(b"<html>502 Bad Gateway</html>"));
        assert!(!is_jsonrpc_success(b"[]"));

        assert!(is_rate_limit_response(
            StatusCode::TOO_MANY_REQUESTS,
            b"Too Many Requests"
        ));
        assert!(is_rate_limit_response(
            StatusCode::SERVICE_UNAVAILABLE,
            b"Service Unavailable"
        ));
        assert!(is_rate_limit_response(
            StatusCode::OK,
            br#"{"jsonrpc":"2.0","error":{"code":-32097,"message":"congested"},"id":1}"#
        ));
        assert!(is_rate_limit_response(
            StatusCode::OK,
            br#"{"jsonrpc":"2.0","error":{"code":-32000,"message":"Network Rate Limit hit"},"id":1}"#
        ));
        assert!(!is_rate_limit_response(
            StatusCode::OK,
            br#"{"jsonrpc":"2.0","error":{"code":-32002,"message":"Transaction simulation failed"},"id":1}"#
        ));
    }

    #[test]
    fn endpoint_label_extracts_jito_region_and_custom_hosts() {
        assert_eq!(endpoint_label(JITO_FRANKFURT), "frankfurt");
        assert_eq!(endpoint_label(JITO_AMSTERDAM), "amsterdam");
        assert_eq!(endpoint_label(JITO_LONDON), "london");
        assert_eq!(endpoint_label(JITO_NEW_YORK), "ny");
        assert_eq!(endpoint_label(JITO_SALT_LAKE), "slc");
        assert_eq!(endpoint_label(JITO_TOKYO), "tokyo");
        assert_eq!(endpoint_label(JITO_SINGAPORE), "singapore");
        assert_eq!(endpoint_label("http://127.0.0.1:8899"), "127.0.0.1:8899");
    }

    #[tokio::test]
    async fn cooldown_transitions_and_expiry() {
        let relay = RegionalRelay::from_parts("IST", None, None, None, 1_500, Client::new())
            .expect("relay");

        assert!(!relay.is_endpoint_in_cooldown(0));
        assert!(!relay.is_endpoint_in_cooldown(1));
        assert!(!relay.is_endpoint_in_cooldown(99));

        relay.trigger_cooldown(0, 60);
        assert!(relay.is_endpoint_in_cooldown(0));
        assert!(!relay.is_endpoint_in_cooldown(1));

        let status = relay.status_json();
        assert_eq!(status["primary_in_cooldown"], Value::Bool(true));
        assert_eq!(status["secondary_in_cooldown"], Value::Bool(false));

        tokio::time::sleep(Duration::from_millis(85)).await;
        assert!(!relay.is_endpoint_in_cooldown(0));
    }

    async fn spawn_mock_http_server(
        status: StatusCode,
        response_body: &'static str,
        delay: Duration,
    ) -> (String, Arc<Mutex<Vec<(String, HeaderMap)>>>) {
        let seen_requests: Arc<Mutex<Vec<(String, HeaderMap)>>> = Arc::new(Mutex::new(Vec::new()));
        let capture = Arc::clone(&seen_requests);

        let handler = move |uri: Uri, headers: HeaderMap, _body: Bytes| {
            let capture = Arc::clone(&capture);
            async move {
                capture.lock().await.push((uri.to_string(), headers));
                if !delay.is_zero() {
                    tokio::time::sleep(delay).await;
                }
                (
                    status,
                    [(axum::http::header::CONTENT_TYPE, "application/json")],
                    response_body,
                )
            }
        };

        let router = Router::new()
            .route("/", post(handler.clone()))
            .route(JITO_TRANSACTIONS_PATH, post(handler.clone()))
            .route(JITO_BUNDLES_PATH, post(handler));

        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind mock");
        let addr = listener.local_addr().expect("local addr");
        tokio::spawn(async move {
            let _ = axum::serve(listener, router).await;
        });

        (format!("http://{addr}"), seen_requests)
    }

    #[tokio::test]
    async fn race_send_transaction_jito_429_triggers_cooldown_and_origin_wins() {
        let (jito_url, jito_requests) = spawn_mock_http_server(
            StatusCode::TOO_MANY_REQUESTS,
            r#"{"jsonrpc":"2.0","error":{"code":-32097,"message":"Rate limit exceeded"},"id":1}"#,
            Duration::from_millis(5),
        )
        .await;
        let (origin_url, origin_requests) = spawn_mock_http_server(
            StatusCode::OK,
            r#"{"jsonrpc":"2.0","result":"OriginProphetSig111","id":1}"#,
            Duration::from_millis(35),
        )
        .await;

        let relay = RegionalRelay::from_parts(
            "IST",
            Some(&jito_url),
            None,
            Some("test-jito-uuid"),
            1_500,
            Client::new(),
        )
        .expect("relay");

        let req_body = Bytes::from_static(
            br#"{"jsonrpc":"2.0","id":1,"method":"sendTransaction","params":["AAAA"]}"#,
        );
        let outcome = relay
            .race_send_transaction(req_body.clone(), &origin_url, Some("send-key-1"))
            .await;

        assert_eq!(outcome.status, StatusCode::OK);
        assert_eq!(outcome.winner, "origin-prophet");
        assert!(is_jsonrpc_success(&outcome.body));
        assert!(relay.is_endpoint_in_cooldown(0));

        // Verify auth headers forwarded to Jito and Origin rails.
        let jh = jito_requests.lock().await;
        assert_eq!(jh.len(), 1);
        assert_eq!(jh[0].0, JITO_TRANSACTIONS_PATH);
        assert_eq!(
            jh[0].1.get(JITO_AUTH_HEADER).and_then(|v| v.to_str().ok()),
            Some("test-jito-uuid")
        );
        drop(jh);

        let oh = origin_requests.lock().await;
        assert_eq!(oh.len(), 1);
        assert_eq!(
            oh[0].1.get("x-blood-send-key").and_then(|v| v.to_str().ok()),
            Some("send-key-1")
        );
        drop(oh);

        // Next write while primary is in cooldown must skip primary completely.
        let outcome2 = relay
            .race_send_transaction(req_body, &origin_url, Some("send-key-1"))
            .await;
        assert_eq!(outcome2.status, StatusCode::OK);
        assert_eq!(outcome2.winner, "origin-prophet");

        let stats = relay.status_json();
        assert_eq!(stats["primary_attempts"], json!(1));
        assert_eq!(stats["primary_429s"], json!(1));
        assert_eq!(stats["origin_attempts"], json!(2));
        assert_eq!(stats["origin_wins"], json!(2));
    }

    #[tokio::test]
    async fn race_send_transaction_fast_local_jito_beats_slow_origin() {
        let (jito_url, _) = spawn_mock_http_server(
            StatusCode::OK,
            r#"{"jsonrpc":"2.0","result":"LocalJitoSigFast","id":3}"#,
            Duration::from_millis(5),
        )
        .await;
        let (origin_url, _) = spawn_mock_http_server(
            StatusCode::OK,
            r#"{"jsonrpc":"2.0","result":"OriginSlowSig","id":3}"#,
            Duration::from_millis(120),
        )
        .await;

        let relay = RegionalRelay::from_parts(
            "IST",
            Some(&jito_url),
            None,
            None,
            1_500,
            Client::new(),
        )
        .expect("relay");

        let req_body = Bytes::from_static(
            br#"{"jsonrpc":"2.0","id":3,"method":"sendTransaction","params":["AAAA"]}"#,
        );
        let outcome = relay.race_send_transaction(req_body, &origin_url, None).await;

        assert_eq!(outcome.status, StatusCode::OK);
        assert!(outcome.winner.starts_with("local-jito:"));
        assert!(String::from_utf8_lossy(&outcome.body).contains("LocalJitoSigFast"));
        assert_eq!(relay.status_json()["primary_wins"], json!(1));
    }

    #[tokio::test]
    async fn the_slower_rail_still_finishes_after_the_race_is_won() {
        let (jito_url, _) = spawn_mock_http_server(
            StatusCode::OK,
            r#"{"jsonrpc":"2.0","result":"LocalJitoSigFast","id":3}"#,
            Duration::ZERO,
        )
        .await;

        // An origin that hands the transaction on only after its preflight, as `blood-state` does.
        let handed_on = Arc::new(AtomicU64::new(0));
        let counter = Arc::clone(&handed_on);
        let router = Router::new().route(
            "/",
            post(move || async move {
                tokio::time::sleep(Duration::from_millis(150)).await;
                counter.fetch_add(1, Ordering::SeqCst);
                r#"{"jsonrpc":"2.0","result":"OriginSlowSig","id":3}"#
            }),
        );
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind origin");
        let origin_url = format!("http://{}", listener.local_addr().expect("local addr"));
        tokio::spawn(async move { axum::serve(listener, router).await });

        let relay =
            RegionalRelay::from_parts("IST", Some(&jito_url), None, None, 1_500, Client::new())
                .expect("relay");
        let req_body = Bytes::from_static(
            br#"{"jsonrpc":"2.0","id":3,"method":"sendTransaction","params":["AAAA"]}"#,
        );
        let outcome = relay.race_send_transaction(req_body, &origin_url, None).await;

        assert!(outcome.winner.starts_with("local-jito:"));
        assert_eq!(handed_on.load(Ordering::SeqCst), 0, "Jito answers first");
        tokio::time::sleep(Duration::from_millis(500)).await;
        assert_eq!(handed_on.load(Ordering::SeqCst), 1, "the origin still gets to hand it on");
    }

    #[tokio::test]
    async fn race_send_transaction_all_failed_prefers_origin_simulation_error() {
        let (jito_url, _) = spawn_mock_http_server(
            StatusCode::TOO_MANY_REQUESTS,
            r#"{"jsonrpc":"2.0","error":{"code":-32097,"message":"Rate limit"},"id":9}"#,
            Duration::from_millis(5),
        )
        .await;
        let (origin_url, _) = spawn_mock_http_server(
            StatusCode::OK,
            r#"{"jsonrpc":"2.0","error":{"code":-32002,"message":"Transaction simulation failed"},"id":9}"#,
            Duration::from_millis(25),
        )
        .await;

        let relay = RegionalRelay::from_parts(
            "IST",
            Some(&jito_url),
            None,
            None,
            1_500,
            Client::new(),
        )
        .expect("relay");

        let req_body = Bytes::from_static(
            br#"{"jsonrpc":"2.0","id":9,"method":"sendTransaction","params":["AAAA"]}"#,
        );
        let outcome = relay.race_send_transaction(req_body, &origin_url, None).await;

        assert_eq!(outcome.status, StatusCode::OK);
        assert_eq!(outcome.winner, "error");
        let text = String::from_utf8_lossy(&outcome.body);
        assert!(text.contains("Transaction simulation failed"));
    }

    #[tokio::test]
    async fn race_send_bundle_secondary_wins_when_primary_429_and_origin_slow() {
        let (primary_url, _) = spawn_mock_http_server(
            StatusCode::TOO_MANY_REQUESTS,
            r#"{"jsonrpc":"2.0","error":{"code":-32097,"message":"Rate limit"},"id":2}"#,
            Duration::from_millis(5),
        )
        .await;
        let (secondary_url, _) = spawn_mock_http_server(
            StatusCode::OK,
            r#"{"jsonrpc":"2.0","result":"bundleSecondaryWin","id":2}"#,
            Duration::from_millis(15),
        )
        .await;
        let (origin_url, _) = spawn_mock_http_server(
            StatusCode::OK,
            r#"{"jsonrpc":"2.0","result":"bundleOriginSlow","id":2}"#,
            Duration::from_millis(120),
        )
        .await;

        let relay = RegionalRelay::from_parts(
            "IST",
            Some(&primary_url),
            Some(&secondary_url),
            None,
            1_500,
            Client::new(),
        )
        .expect("relay");

        let req_body = Bytes::from_static(
            br#"{"jsonrpc":"2.0","id":2,"method":"sendBundle","params":[["AAAA"]]}"#,
        );
        let outcome = relay.race_send_bundle(req_body, &origin_url, None).await;

        assert_eq!(outcome.status, StatusCode::OK);
        assert!(outcome.winner.starts_with("secondary-jito:"));
        assert!(String::from_utf8_lossy(&outcome.body).contains("bundleSecondaryWin"));
        assert!(relay.is_endpoint_in_cooldown(0));
        assert!(!relay.is_endpoint_in_cooldown(1));
        assert_eq!(relay.status_json()["secondary_wins"], json!(1));
    }

    #[tokio::test]
    async fn race_send_transaction_bundle_only_uses_query_param_and_never_hits_origin() {
        let (primary_url, primary_reqs) = spawn_mock_http_server(
            StatusCode::OK,
            r#"{"jsonrpc":"2.0","result":"JitoBundleOnlySig","id":11}"#,
            Duration::from_millis(25),
        )
        .await;
        let (origin_url, origin_reqs) = spawn_mock_http_server(
            StatusCode::OK,
            r#"{"jsonrpc":"2.0","result":"OriginShouldNotBeCalled","id":11}"#,
            Duration::from_millis(1),
        )
        .await;

        let relay = RegionalRelay::from_parts(
            "SIN",
            Some(&primary_url),
            None,
            None,
            1_500,
            Client::new(),
        )
        .expect("relay");

        let req_body = Bytes::from_static(
            br#"{"jsonrpc":"2.0","id":11,"method":"sendTransaction","params":["AAAA",{"encoding":"base64","bundleOnly":true}]}"#,
        );
        let outcome = relay.race_send_transaction(req_body, &origin_url, None).await;

        assert_eq!(outcome.status, StatusCode::OK);
        assert!(outcome.winner.starts_with("local-jito:"));
        assert!(String::from_utf8_lossy(&outcome.body).contains("JitoBundleOnlySig"));

        let pr = primary_reqs.lock().await;
        assert_eq!(pr.len(), 1);
        assert_eq!(pr[0].0, JITO_TRANSACTIONS_BUNDLE_ONLY_PATH);
        drop(pr);

        assert_eq!(
            origin_reqs.lock().await.len(),
            0,
            "bundleOnly transaction must NEVER be sent to origin public TPU"
        );
    }

    #[tokio::test]
    async fn race_send_transaction_bundle_only_fails_over_to_secondary_jito_and_fails_closed_on_cooldown(
    ) {
        let (primary_url, primary_reqs) = spawn_mock_http_server(
            StatusCode::TOO_MANY_REQUESTS,
            r#"{"jsonrpc":"2.0","error":{"code":-32097,"message":"Rate limit"},"id":13}"#,
            Duration::from_millis(5),
        )
        .await;
        let (secondary_url, secondary_reqs) = spawn_mock_http_server(
            StatusCode::OK,
            r#"{"jsonrpc":"2.0","result":"SecondaryJitoBundleOnlySig","id":13}"#,
            Duration::from_millis(20),
        )
        .await;
        let (origin_url, origin_reqs) = spawn_mock_http_server(
            StatusCode::OK,
            r#"{"jsonrpc":"2.0","result":"OriginMustNotBeCalled","id":13}"#,
            Duration::from_millis(1),
        )
        .await;

        let relay = RegionalRelay::from_parts(
            "SIN",
            Some(&primary_url),
            Some(&secondary_url),
            None,
            1_500,
            Client::new(),
        )
        .expect("relay");

        let req_body = Bytes::from_static(
            br#"{"jsonrpc":"2.0","id":13,"method":"sendTransaction","params":["AAAA",{"encoding":"base64","bundleOnly":true}]}"#,
        );
        let outcome = relay
            .race_send_transaction(req_body.clone(), &origin_url, None)
            .await;

        assert_eq!(outcome.status, StatusCode::OK);
        assert!(outcome.winner.starts_with("secondary-jito:"));
        assert!(String::from_utf8_lossy(&outcome.body).contains("SecondaryJitoBundleOnlySig"));
        assert!(relay.is_endpoint_in_cooldown(0));
        assert!(!relay.is_endpoint_in_cooldown(1));
        assert_eq!(
            primary_reqs.lock().await[0].0,
            JITO_TRANSACTIONS_BUNDLE_ONLY_PATH
        );
        assert_eq!(
            secondary_reqs.lock().await[0].0,
            JITO_TRANSACTIONS_BUNDLE_ONLY_PATH
        );
        assert_eq!(
            origin_reqs.lock().await.len(),
            0,
            "bundleOnly failover must never leak to origin public TPU"
        );

        // If secondary is also cooled down, bundleOnly MUST fail closed (503) rather than leak to origin.
        relay.trigger_cooldown(1, 15_000);
        let fail_closed = relay
            .race_send_transaction(req_body, &origin_url, None)
            .await;
        assert_eq!(fail_closed.status, StatusCode::SERVICE_UNAVAILABLE);
        assert_eq!(fail_closed.winner, "error");
        assert_eq!(
            origin_reqs.lock().await.len(),
            0,
            "bundleOnly must fail closed when all Jito endpoints are in cooldown"
        );
    }

    #[tokio::test]
    async fn race_send_transaction_skip_preflight_false_routes_exclusively_to_origin() {
        let (jito_url, jito_reqs) = spawn_mock_http_server(
            StatusCode::OK,
            r#"{"jsonrpc":"2.0","result":"JitoShouldNotBeCalled","id":12}"#,
            Duration::from_millis(1),
        )
        .await;
        let (origin_url, origin_reqs) = spawn_mock_http_server(
            StatusCode::OK,
            r#"{"jsonrpc":"2.0","result":"OriginPreflightSig","id":12}"#,
            Duration::from_millis(25),
        )
        .await;

        let relay = RegionalRelay::from_parts(
            "AMS",
            Some(&jito_url),
            None,
            None,
            1_500,
            Client::new(),
        )
        .expect("relay");

        let req_body = Bytes::from_static(
            br#"{"jsonrpc":"2.0","id":12,"method":"sendTransaction","params":["AAAA",{"encoding":"base64","skipPreflight":false}]}"#,
        );
        let outcome = relay.race_send_transaction(req_body, &origin_url, None).await;

        assert_eq!(outcome.status, StatusCode::OK);
        assert_eq!(outcome.winner, "origin-preflight");
        assert!(String::from_utf8_lossy(&outcome.body).contains("OriginPreflightSig"));

        assert_eq!(
            jito_reqs.lock().await.len(),
            0,
            "skipPreflight: false must NOT bypass origin simulation via Jito"
        );
        assert_eq!(origin_reqs.lock().await.len(), 1);
    }
}
