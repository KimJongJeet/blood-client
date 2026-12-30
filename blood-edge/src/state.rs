//! Lock-free shared hot-push snapshot, mirrored account store, telemetry
//! counters, and root [`EdgeState`] for `blood-edge`.

use crate::config::EdgeConfig;
use crate::limit::ClientLimiter;
use crate::relay::RegionalRelay;
use anyhow::Context;
use arc_swap::{ArcSwap, ArcSwapOption};
use dashmap::mapref::entry::Entry;
use dashmap::DashMap;
use serde::Serialize;
use serde_json::{json, Value};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tokio::sync::{broadcast, mpsc};

/// Solana JSON-RPC `context.apiVersion` string embedded in pre-rendered envelopes.
pub const RPC_API_VERSION: &str = "2.2.0";

/// Broadcast channel capacity for live `bloodStateNotification` push fanout to
/// downstream WebSocket subscribers.
const HOT_BROADCAST_CAPACITY: usize = 256;

/// Returns current UNIX epoch time in milliseconds.
#[inline]
pub fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

#[derive(Serialize)]
struct RpcContext<'a> {
    #[serde(rename = "apiVersion")]
    api_version: &'a str,
    slot: u64,
}

#[derive(Serialize)]
struct BlockhashValue<'a> {
    blockhash: &'a str,
    #[serde(rename = "lastValidBlockHeight")]
    last_valid_block_height: u64,
}

#[derive(Serialize)]
struct BlockhashResult<'a> {
    context: RpcContext<'a>,
    value: BlockhashValue<'a>,
}

#[derive(Serialize)]
struct SlotV1<'a> {
    slot: u64,
    source: &'a str,
    colo: &'a str,
}

#[derive(Serialize)]
struct AccountValueEnvelope<'a> {
    context: RpcContext<'a>,
    value: &'a Value,
}

#[derive(Serialize)]
struct BalanceResultEnvelope<'a> {
    context: RpcContext<'a>,
    value: u64,
}

#[derive(Serialize)]
struct RecentPriorityFeeRow {
    slot: u64,
    #[serde(rename = "prioritizationFee")]
    prioritization_fee: u64,
}

/// Immutable, pre-serialized hot-chain snapshot updated on every upstream
/// `bloodStateNotification` push (~400 ms cadence).
#[derive(Clone, Debug)]
pub struct HotPushSnapshot {
    pub received_at_ms: u64,
    pub slot: u64,
    pub block_height: u64,
    pub blockhash: String,
    pub last_valid_block_height: u64,
    pub slot_result_json: Arc<String>,
    pub block_height_result_json: Arc<String>,
    pub blockhash_result_json: Arc<String>,
    pub fees_result_json: Option<Arc<String>>,
    pub recent_prioritization_fees_json: Option<Arc<String>>,
    pub schedule_result_json: Option<Arc<String>>,
    pub live_v1_json: Arc<String>,
    pub slot_v1_json: Arc<String>,
}

impl HotPushSnapshot {
    /// Parses a `bloodStateNotification` `params.result` JSON object into a
    /// pre-rendered [`HotPushSnapshot`]. Returns `None` if `result` is not an
    /// object or lacks a positive `slot`.
    pub fn from_blood_state_result(
        result: &Value,
        colo: &str,
        received_at_ms: u64,
    ) -> Option<Self> {
        if !result.is_object() {
            return None;
        }

        let slot = result.get("slot").and_then(Value::as_u64)?;
        if slot == 0 {
            return None;
        }

        let block_height = result
            .get("blockHeight")
            .or_else(|| result.get("block_height"))
            .and_then(Value::as_u64)
            .filter(|&h| h > 0)
            .unwrap_or(slot);

        let blockhash = result
            .get("blockhash")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();

        let last_valid_block_height = result
            .get("lastValidBlockHeight")
            .or_else(|| result.get("last_valid_block_height"))
            .and_then(Value::as_u64)
            .unwrap_or(0);

        let mut ibuf = itoa::Buffer::new();
        let slot_result_json = Arc::new(ibuf.format(slot).to_owned());
        let block_height_result_json = Arc::new(ibuf.format(block_height).to_owned());

        let blockhash_result_json = Arc::new(
            serde_json::to_string(&BlockhashResult {
                context: RpcContext {
                    api_version: RPC_API_VERSION,
                    slot,
                },
                value: BlockhashValue {
                    blockhash: &blockhash,
                    last_valid_block_height,
                },
            })
            .ok()?,
        );

        let fees_val = result.get("fees").filter(|v| !v.is_null());
        let fees_result_json = fees_val.map(|v| Arc::new(v.to_string()));
        let recent_prioritization_fees_json =
            derive_recent_prioritization_fees(result, fees_val, slot);

        let schedule_result_json = result
            .get("schedule")
            .filter(|v| !v.is_null())
            .map(|v| Arc::new(v.to_string()));

        let live_v1_json = Arc::new(result.to_string());
        let slot_v1_json = Arc::new(
            serde_json::to_string(&SlotV1 {
                slot,
                source: "blood-edge",
                colo,
            })
            .ok()?,
        );

        Some(Self {
            received_at_ms,
            slot,
            block_height,
            blockhash,
            last_valid_block_height,
            slot_result_json,
            block_height_result_json,
            blockhash_result_json,
            fees_result_json,
            recent_prioritization_fees_json,
            schedule_result_json,
            live_v1_json,
            slot_v1_json,
        })
    }
}

fn derive_recent_prioritization_fees(
    result: &Value,
    fees_val: Option<&Value>,
    slot: u64,
) -> Option<Arc<String>> {
    if let Some(arr) = result
        .get("recentPrioritizationFees")
        .and_then(Value::as_array)
    {
        if !arr.is_empty() {
            return serde_json::to_string(arr).ok().map(Arc::new);
        }
    }

    let fees = fees_val?;

    if let Some(recent) = fees.get("recent").and_then(Value::as_array) {
        let rows: Vec<RecentPriorityFeeRow> = recent
            .iter()
            .filter_map(|item| {
                let row_slot = item.get("slot").and_then(Value::as_u64)?;
                let fee = item
                    .get("prioritizationFee")
                    .or_else(|| item.get("p50"))
                    .or_else(|| item.get("medium"))
                    .and_then(Value::as_u64)?;
                Some(RecentPriorityFeeRow {
                    slot: row_slot,
                    prioritization_fee: fee,
                })
            })
            .collect();
        if !rows.is_empty() {
            return serde_json::to_string(&rows).ok().map(Arc::new);
        }
    }

    let p50 = fees
        .get("medium")
        .or_else(|| fees.get("p50"))
        .or_else(|| fees.get("low"))
        .and_then(Value::as_u64)?;

    let row = [RecentPriorityFeeRow {
        slot,
        prioritization_fee: p50,
    }];
    serde_json::to_string(&row).ok().map(Arc::new)
}

/// Lock-free mirrored state for a single hot Solana account kept live via
/// upstream `accountSubscribe` / `accountNotification` pushes.
#[derive(Debug)]
pub struct AccountMirrorEntry {
    pub pubkey: String,
    pub slot: AtomicU64,
    pub lamports: AtomicU64,
    pub account_value_json: ArcSwap<String>,
    pub balance_result_json: ArcSwap<String>,
    pub updated_at_ms: AtomicU64,
    pub last_accessed_ms: AtomicU64,
    pub subscribed: AtomicBool,
}

impl AccountMirrorEntry {
    /// Creates an unsubscribed placeholder entry stamped with `now` as its last access time.
    pub fn new(pubkey: impl Into<String>, now: u64) -> Self {
        Self {
            pubkey: pubkey.into(),
            slot: AtomicU64::new(0),
            lamports: AtomicU64::new(0),
            account_value_json: ArcSwap::from_pointee(String::new()),
            balance_result_json: ArcSwap::from_pointee(String::new()),
            updated_at_ms: AtomicU64::new(0),
            last_accessed_ms: AtomicU64::new(now),
            subscribed: AtomicBool::new(false),
        }
    }

    /// Atomically updates pre-rendered account & balance JSON payloads from an
    /// upstream `accountNotification` (or initial hydration response).
    pub fn update_from_notification(&self, slot: u64, value: &Value, now: u64) {
        let lamports = value
            .get("lamports")
            .and_then(Value::as_u64)
            .unwrap_or(0);

        let account_json = serde_json::to_string(&AccountValueEnvelope {
            context: RpcContext {
                api_version: RPC_API_VERSION,
                slot,
            },
            value,
        })
        .unwrap_or_else(|_| {
            format!(
                r#"{{"context":{{"apiVersion":"{RPC_API_VERSION}","slot":{slot}}},"value":null}}"#
            )
        });

        let balance_json = serde_json::to_string(&BalanceResultEnvelope {
            context: RpcContext {
                api_version: RPC_API_VERSION,
                slot,
            },
            value: lamports,
        })
        .unwrap_or_else(|_| {
            format!(
                r#"{{"context":{{"apiVersion":"{RPC_API_VERSION}","slot":{slot}}},"value":{lamports}}}"#
            )
        });

        // Publish pre-rendered payloads before releasing `updated_at_ms` so lock-free
        // readers observing `updated_at_ms > 0` always see valid JSON envelopes.
        self.account_value_json.store(Arc::new(account_json));
        self.balance_result_json.store(Arc::new(balance_json));
        self.slot.store(slot, Ordering::Release);
        self.lamports.store(lamports, Ordering::Release);
        self.updated_at_ms.store(now, Ordering::Release);
    }

    /// Refreshes the last-accessed timestamp for idle TTL retention.
    #[inline]
    pub fn touch(&self, now: u64) {
        self.last_accessed_ms.store(now, Ordering::Relaxed);
    }
}

/// Lock-free atomic operational counters exposed via `/edge/metrics` and `/edge/health`.
#[derive(Debug, Default)]
pub struct EdgeMetrics {
    pub push_hits: AtomicU64,
    pub mirror_hits: AtomicU64,
    pub origin_fallbacks: AtomicU64,
    pub post_write_bypasses: AtomicU64,
    pub relay_races: AtomicU64,
    pub relay_jito_wins: AtomicU64,
    pub relay_origin_wins: AtomicU64,
    pub relay_errors: AtomicU64,
    pub ws_reconnects: AtomicU64,
    pub ws_clients_active: AtomicU64,
    pub last_push_ms: AtomicU64,
    pub current_slot: AtomicU64,
    pub total_requests: AtomicU64,
    pub ws_connected: AtomicBool,
}

impl EdgeMetrics {
    /// Captures a JSON snapshot of all edge operational metrics.
    pub fn snapshot_json(
        &self,
        colo: &str,
        mirrored_accounts: usize,
        hot_age_ms: Option<u64>,
        relay_status: Value,
    ) -> Value {
        let push_hits = self.push_hits.load(Ordering::Relaxed);
        let mirror_hits = self.mirror_hits.load(Ordering::Relaxed);
        let origin_fallbacks = self.origin_fallbacks.load(Ordering::Relaxed);
        let post_write_bypasses = self.post_write_bypasses.load(Ordering::Relaxed);
        let relay_races = self.relay_races.load(Ordering::Relaxed);
        let relay_jito_wins = self.relay_jito_wins.load(Ordering::Relaxed);
        let relay_origin_wins = self.relay_origin_wins.load(Ordering::Relaxed);
        let relay_errors = self.relay_errors.load(Ordering::Relaxed);
        let ws_reconnects = self.ws_reconnects.load(Ordering::Relaxed);
        let ws_clients_active = self.ws_clients_active.load(Ordering::Relaxed);
        let last_push_ms = self.last_push_ms.load(Ordering::Relaxed);
        let current_slot = self.current_slot.load(Ordering::Relaxed);
        let total_requests = self.total_requests.load(Ordering::Relaxed);
        let ws_connected = self.ws_connected.load(Ordering::Acquire);

        let edge_hits = push_hits.saturating_add(mirror_hits);
        let edge_hit_ratio = if total_requests > 0 {
            edge_hits as f64 / total_requests as f64
        } else {
            0.0
        };

        json!({
            "colo": colo,
            "wsConnected": ws_connected,
            "currentSlot": current_slot,
            "lastPushMs": last_push_ms,
            "hotAgeMs": hot_age_ms,
            "mirroredAccounts": mirrored_accounts,
            "totalRequests": total_requests,
            "pushHits": push_hits,
            "mirrorHits": mirror_hits,
            "originFallbacks": origin_fallbacks,
            "postWriteBypasses": post_write_bypasses,
            "edgeHitRatio": edge_hit_ratio,
            "wsReconnects": ws_reconnects,
            "wsClientsActive": ws_clients_active,
            "relay": {
                "races": relay_races,
                "jitoWins": relay_jito_wins,
                "originWins": relay_origin_wins,
                "errors": relay_errors,
                "status": relay_status,
            }
        })
    }
}

/// Shared application state injected into Axum routes, WebSocket proxies, and
/// upstream push-ingester background tasks.
pub struct EdgeState {
    pub config: EdgeConfig,
    pub hot: ArcSwapOption<HotPushSnapshot>,
    pub hot_broadcast: broadcast::Sender<Arc<String>>,
    pub accounts: DashMap<String, Arc<AccountMirrorEntry>>,
    pub sub_requests_tx: mpsc::UnboundedSender<String>,
    pub origin_client: reqwest::Client,
    pub relay: Arc<RegionalRelay>,
    pub metrics: Arc<EdgeMetrics>,
    pub clients: Arc<ClientLimiter>,
}

impl EdgeState {
    /// Initializes [`EdgeState`], its persistent HTTP/2 origin pool, regional
    /// write relay, hot-push broadcast bus, and account subscription request queue.
    pub fn new(config: EdgeConfig) -> anyhow::Result<(Arc<Self>, mpsc::UnboundedReceiver<String>)> {
        let origin_timeout = Duration::from_millis(config.origin_timeout_ms.max(100));
        let origin_client = reqwest::Client::builder()
            .pool_max_idle_per_host(64)
            .pool_idle_timeout(Duration::from_secs(90))
            .tcp_nodelay(true)
            .tcp_keepalive(Duration::from_secs(30))
            .http2_adaptive_window(true)
            .http2_keep_alive_interval(Duration::from_secs(20))
            .http2_keep_alive_timeout(Duration::from_secs(10))
            .http2_keep_alive_while_idle(true)
            .connect_timeout(Duration::from_secs(5))
            .timeout(origin_timeout)
            .gzip(true)
            .zstd(true)
            .user_agent(format!("blood-edge/0.1.0 ({})", config.colo))
            .build()
            .context("failed to build origin reqwest client")?;

        let relay = Arc::new(
            RegionalRelay::new(&config, origin_client.clone())
                .context("failed to initialize regional write relay")?,
        );
        let (hot_broadcast, _) = broadcast::channel::<Arc<String>>(HOT_BROADCAST_CAPACITY);
        let (sub_requests_tx, sub_requests_rx) = mpsc::unbounded_channel::<String>();

        let state = Arc::new(Self {
            clients: Arc::new(ClientLimiter::new(&config)),
            config,
            hot: ArcSwapOption::empty(),
            hot_broadcast,
            accounts: DashMap::new(),
            sub_requests_tx,
            origin_client,
            relay,
            metrics: Arc::new(EdgeMetrics::default()),
        });

        Ok((state, sub_requests_rx))
    }

    /// Returns the latest hot push snapshot only if it is within `stale_max_age_ms`.
    #[inline]
    pub fn fresh_hot(&self) -> Option<Arc<HotPushSnapshot>> {
        let snap = self.hot.load_full()?;
        let age = now_ms().saturating_sub(snap.received_at_ms);
        if age <= self.config.stale_max_age_ms {
            Some(snap)
        } else {
            None
        }
    }

    /// Returns the age in milliseconds of the latest hot push snapshot, if any.
    #[inline]
    pub fn hot_age_ms(&self) -> Option<u64> {
        let snap = self.hot.load_full()?;
        Some(now_ms().saturating_sub(snap.received_at_ms))
    }

    /// Registers `pubkey` for live upstream `accountSubscribe` mirroring if not
    /// already present and under `hot_account_max`, queueing a subscription
    /// request for the upstream push ingester.
    pub fn request_account_mirror(&self, pubkey: &str) {
        let key = pubkey.trim();
        if key.is_empty() {
            return;
        }

        let now = now_ms();
        if let Some(existing) = self.accounts.get(key) {
            existing.touch(now);
            return;
        }

        if self.accounts.len() >= self.config.hot_account_max {
            return;
        }

        match self.accounts.entry(key.to_owned()) {
            Entry::Occupied(occ) => {
                occ.get().touch(now);
            }
            Entry::Vacant(vac) => {
                vac.insert(Arc::new(AccountMirrorEntry::new(key, now)));
                let _ = self.sub_requests_tx.send(key.to_owned());
            }
        }
    }

    /// Returns a mirrored account entry only when the upstream WebSocket is
    /// connected, hot push heartbeats are fresh (proving the stream is not
    /// black-holed), the account is actively subscribed, and it has received at
    /// least one authoritative payload (`updated_at_ms > 0`).
    ///
    /// Because `accountNotification` only fires on account mutation, a subscribed
    /// account remains fresh indefinitely while the upstream push stream is healthy.
    #[inline]
    pub fn fresh_account(&self, pubkey: &str) -> Option<Arc<AccountMirrorEntry>> {
        if !self.metrics.ws_connected.load(Ordering::Acquire) {
            return None;
        }
        if self.fresh_hot().is_none() {
            return None;
        }

        let entry = self.accounts.get(pubkey)?;
        if !entry.subscribed.load(Ordering::Acquire) {
            return None;
        }
        if entry.updated_at_ms.load(Ordering::Acquire) == 0 {
            return None;
        }

        entry.touch(now_ms());
        Some(Arc::clone(entry.value()))
    }

    /// Removes mirrored accounts that have not been accessed within
    /// `hot_account_ttl_secs` and returns their pubkeys for upstream unsubscription.
    pub fn evict_idle_accounts(&self, now: u64) -> Vec<String> {
        let ttl_ms = self.config.hot_account_ttl_secs.saturating_mul(1000);
        let mut evicted = Vec::new();
        self.accounts.retain(|pubkey, entry| {
            let last = entry.last_accessed_ms.load(Ordering::Relaxed);
            if now.saturating_sub(last) > ttl_ms {
                evicted.push(pubkey.clone());
                false
            } else {
                true
            }
        });
        evicted
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hot_push_snapshot_parses_full_blood_state_result() {
        let payload = json!({
            "slot": 487_529_171u64,
            "blockHeight": 450_000_123u64,
            "blockhash": "EkSnNWid2cvwEVnVx9aBqawnmiCNiDgp3gUdkDPTKN1N",
            "lastValidBlockHeight": 450_000_273u64,
            "fees": {
                "min": 0,
                "low": 1000,
                "medium": 5000,
                "high": 25000,
                "veryHigh": 100000,
                "unsafeMax": 500000,
                "samples": 150
            },
            "schedule": {
                "ready": true,
                "strict": true,
                "epoch": 900
            }
        });

        let snap = HotPushSnapshot::from_blood_state_result(&payload, "IST", 1_700_000_000_000)
            .expect("valid snapshot");

        assert_eq!(snap.slot, 487_529_171);
        assert_eq!(snap.block_height, 450_000_123);
        assert_eq!(snap.blockhash, "EkSnNWid2cvwEVnVx9aBqawnmiCNiDgp3gUdkDPTKN1N");
        assert_eq!(snap.last_valid_block_height, 450_000_273);
        assert_eq!(snap.slot_result_json.as_str(), "487529171");
        assert_eq!(snap.block_height_result_json.as_str(), "450000123");
        assert_eq!(
            snap.blockhash_result_json.as_str(),
            r#"{"context":{"apiVersion":"2.2.0","slot":487529171},"value":{"blockhash":"EkSnNWid2cvwEVnVx9aBqawnmiCNiDgp3gUdkDPTKN1N","lastValidBlockHeight":450000273}}"#
        );
        assert!(snap.fees_result_json.is_some());
        assert_eq!(
            snap.recent_prioritization_fees_json.as_deref().map(String::as_str),
            Some(r#"[{"slot":487529171,"prioritizationFee":5000}]"#)
        );
        assert!(snap.schedule_result_json.is_some());
        assert_eq!(
            snap.slot_v1_json.as_str(),
            r#"{"slot":487529171,"source":"blood-edge","colo":"IST"}"#
        );
    }

    #[test]
    fn account_mirror_entry_updates_envelopes_for_present_and_null_values() {
        let entry = AccountMirrorEntry::new("11111111111111111111111111111111", 100);
        assert_eq!(entry.updated_at_ms.load(Ordering::Acquire), 0);

        let val = json!({
            "lamports": 42_000_000u64,
            "data": ["", "base64"],
            "owner": "11111111111111111111111111111111",
            "executable": false,
            "rentEpoch": 0
        });
        entry.update_from_notification(500, &val, 200);
        assert_eq!(entry.slot.load(Ordering::Acquire), 500);
        assert_eq!(entry.lamports.load(Ordering::Acquire), 42_000_000);
        assert_eq!(entry.updated_at_ms.load(Ordering::Acquire), 200);
        assert_eq!(
            entry.balance_result_json.load().as_str(),
            r#"{"context":{"apiVersion":"2.2.0","slot":500},"value":42000000}"#
        );
        let parsed: Value = serde_json::from_str(&entry.account_value_json.load()).unwrap();
        assert_eq!(parsed["context"]["apiVersion"], "2.2.0");
        assert_eq!(parsed["context"]["slot"], 500);
        assert_eq!(parsed["value"]["lamports"], 42_000_000);

        entry.update_from_notification(501, &Value::Null, 300);
        assert_eq!(entry.lamports.load(Ordering::Acquire), 0);
        assert_eq!(
            entry.account_value_json.load().as_str(),
            r#"{"context":{"apiVersion":"2.2.0","slot":501},"value":null}"#
        );
        assert_eq!(
            entry.balance_result_json.load().as_str(),
            r#"{"context":{"apiVersion":"2.2.0","slot":501},"value":0}"#
        );
    }

    #[test]
    fn metrics_snapshot_json_includes_all_fields() {
        let metrics = EdgeMetrics::default();
        metrics.ws_connected.store(true, Ordering::Release);
        metrics.push_hits.store(8, Ordering::Relaxed);
        metrics.mirror_hits.store(2, Ordering::Relaxed);
        metrics.total_requests.store(10, Ordering::Relaxed);
        metrics.current_slot.store(12345, Ordering::Relaxed);

        let snap = metrics.snapshot_json("IST", 4, Some(120), json!({ "enabled": true }));
        assert_eq!(snap["colo"], "IST");
        assert_eq!(snap["wsConnected"], true);
        assert_eq!(snap["mirroredAccounts"], 4);
        assert_eq!(snap["hotAgeMs"], 120);
        assert_eq!(snap["pushHits"], 8);
        assert_eq!(snap["mirrorHits"], 2);
        assert_eq!(snap["edgeHitRatio"], 1.0);
        assert_eq!(snap["relay"]["status"]["enabled"], true);
    }
}
