//! Persistent upstream push ingester (`bloodStateSubscribe` + dynamic `accountSubscribe`)
//! and warm HTTP/2 origin forwarding helpers for Blood Push-Edge.

use crate::state::{now_ms, EdgeMetrics, EdgeState, HotPushSnapshot};
use anyhow::{anyhow, Context};
use axum::http::{header, StatusCode};
use bytes::Bytes;
use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::sync::atomic::Ordering;
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::sync::mpsc::UnboundedReceiver;
use tokio::task::JoinHandle;
use tokio_tungstenite::tungstenite::Message as WsMessage;
use tracing::{debug, info, warn};

const INITIAL_BACKOFF_MS: u64 = 200;
const MAX_BACKOFF_MS: u64 = 5_000;
const PING_INTERVAL: Duration = Duration::from_secs(15);
const EVICTION_INTERVAL: Duration = Duration::from_secs(30);

/// Result of forwarding a request to the warm HTTP/2 origin server.
#[derive(Debug, Clone)]
pub struct OriginReply {
    pub status: StatusCode,
    pub body: Bytes,
    pub content_encoding: Option<String>,
    pub upstream_latency_ms: Option<String>,
    pub origin_ms: f64,
}

/// RAII guard ensuring `ws_connected` is always cleared if the active upstream session exits.
struct WsConnectedGuard(Arc<EdgeMetrics>);

impl WsConnectedGuard {
    fn new(metrics: Arc<EdgeMetrics>) -> Self {
        metrics.ws_connected.store(true, Ordering::Release);
        Self(metrics)
    }
}

impl Drop for WsConnectedGuard {
    fn drop(&mut self) {
        self.0.ws_connected.store(false, Ordering::Release);
    }
}

/// Spawns the persistent auto-reconnecting upstream WebSocket push ingester.
///
/// Subscribes to `bloodStateSubscribe` for live slot, blockhash, fee, and schedule updates,
/// dynamically subscribes to hot accounts requested over `sub_rx`, keeps the link alive
/// with 15s WebSocket pings, and evicts idle account mirrors every 30s.
pub fn spawn_push_ingester(
    state: Arc<EdgeState>,
    sub_rx: UnboundedReceiver<String>,
) -> JoinHandle<()> {
    tokio::spawn(async move {
        run_push_ingester(state, sub_rx).await;
    })
}

async fn run_push_ingester(state: Arc<EdgeState>, mut sub_rx: UnboundedReceiver<String>) {
    let mut backoff_ms = INITIAL_BACKOFF_MS;
    let mut first_attempt = true;

    loop {
        if !first_attempt {
            state.metrics.ws_reconnects.fetch_add(1, Ordering::Relaxed);
            debug!(
                backoff_ms,
                url = %state.config.origin_ws_url,
                "reconnecting upstream push websocket"
            );
            tokio::time::sleep(Duration::from_millis(backoff_ms)).await;
            backoff_ms = (backoff_ms.saturating_mul(2)).min(MAX_BACKOFF_MS);
        }
        first_attempt = false;

        let connect_result = tokio_tungstenite::connect_async(&state.config.origin_ws_url).await;
        let (ws_stream, _) = match connect_result {
            Ok(conn) => conn,
            Err(err) => {
                state.metrics.ws_connected.store(false, Ordering::Release);
                warn!(
                    error = %err,
                    url = %state.config.origin_ws_url,
                    "upstream push websocket connect failed"
                );
                continue;
            }
        };

        info!(
            url = %state.config.origin_ws_url,
            colo = %state.config.colo,
            "connected to upstream push websocket"
        );
        backoff_ms = INITIAL_BACKOFF_MS;

        let shutdown = run_connected_session(&state, ws_stream, &mut sub_rx).await;
        if shutdown {
            debug!("upstream push ingester shutting down cleanly");
            return;
        }
    }
}

/// Runs one live upstream WebSocket session until disconnect or graceful shutdown.
/// Returns `true` if `sub_rx` closed (caller shutting down), `false` to reconnect.
async fn run_connected_session(
    state: &Arc<EdgeState>,
    ws_stream: tokio_tungstenite::WebSocketStream<
        tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>,
    >,
    sub_rx: &mut UnboundedReceiver<String>,
) -> bool {
    let _connected_guard = WsConnectedGuard::new(Arc::clone(&state.metrics));
    let (mut ws_write, mut ws_read) = ws_stream.split();

    let mut pending_subs: HashMap<u64, String> = HashMap::new();
    let mut active_subs: HashMap<u64, String> = HashMap::new();
    let mut subscribed_pubkeys: HashMap<String, u64> = HashMap::new();
    let mut in_flight_pubkeys: HashSet<String> = HashSet::new();
    let mut next_rpc_id: u64 = 2;

    // 1. Subscribe immediately to the origin push state stream.
    let state_sub_frame = r#"{"jsonrpc":"2.0","id":1,"method":"bloodStateSubscribe","params":[]}"#;
    if let Err(err) = ws_write
        .send(WsMessage::Text(state_sub_frame.to_string()))
        .await
    {
        warn!(error = %err, "failed to send bloodStateSubscribe");
        return false;
    }

    // 2. Collect existing mirrored pubkeys and reset their subscribed flag before re-subscribing
    //    so DashMap shard guards are never held across `.await`.
    let existing_pubkeys: Vec<String> = {
        let mut keys = Vec::with_capacity(state.accounts.len());
        for entry in state.accounts.iter() {
            entry.value().subscribed.store(false, Ordering::Release);
            keys.push(entry.key().clone());
        }
        keys
    };

    let max_accounts = state.config.hot_account_max;
    for pubkey in existing_pubkeys {
        if in_flight_pubkeys.len() >= max_accounts {
            break;
        }
        if !in_flight_pubkeys.insert(pubkey.clone()) {
            continue;
        }
        let req_id = next_rpc_id;
        next_rpc_id = next_rpc_id.wrapping_add(1);
        let sub_msg = build_account_subscribe_msg(req_id, &pubkey);
        if let Err(err) = ws_write.send(WsMessage::Text(sub_msg)).await {
            warn!(error = %err, pubkey = %pubkey, "failed to re-subscribe mirrored account");
            return false;
        }
        pending_subs.insert(req_id, pubkey);
    }

    let mut ping_ticker = tokio::time::interval(PING_INTERVAL);
    ping_ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    ping_ticker.tick().await;

    let mut evict_ticker = tokio::time::interval(EVICTION_INTERVAL);
    evict_ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    evict_ticker.tick().await;

    loop {
        tokio::select! {
            maybe_msg = ws_read.next() => {
                match maybe_msg {
                    Some(Ok(WsMessage::Text(text))) => {
                        handle_upstream_text(
                            state,
                            text.as_str(),
                            &mut pending_subs,
                            &mut active_subs,
                            &mut subscribed_pubkeys,
                            &mut in_flight_pubkeys,
                        );
                    }
                    Some(Ok(WsMessage::Ping(payload))) => {
                        if ws_write.send(WsMessage::Pong(payload)).await.is_err() {
                            return false;
                        }
                    }
                    Some(Ok(WsMessage::Pong(_))) => {}
                    Some(Ok(WsMessage::Binary(_))) => {}
                    Some(Ok(WsMessage::Close(frame))) => {
                        debug!(?frame, "upstream push websocket closed by origin");
                        return false;
                    }
                    Some(Ok(_)) => {}
                    Some(Err(err)) => {
                        warn!(error = %err, "upstream push websocket read error");
                        return false;
                    }
                    None => {
                        debug!("upstream push websocket stream ended");
                        return false;
                    }
                }
            }
            maybe_pubkey = sub_rx.recv() => {
                let Some(pubkey) = maybe_pubkey else {
                    let _ = ws_write.send(WsMessage::Close(None)).await;
                    return true;
                };
                if subscribed_pubkeys.contains_key(&pubkey) || in_flight_pubkeys.contains(&pubkey) {
                    continue;
                }
                if subscribed_pubkeys.len() + in_flight_pubkeys.len() >= max_accounts {
                    debug!(
                        pubkey = %pubkey,
                        max_accounts,
                        "hot account mirror cap reached; deferring subscription"
                    );
                    continue;
                }
                let req_id = next_rpc_id;
                next_rpc_id = next_rpc_id.wrapping_add(1);
                let sub_msg = build_account_subscribe_msg(req_id, &pubkey);
                if let Err(err) = ws_write.send(WsMessage::Text(sub_msg)).await {
                    warn!(error = %err, pubkey = %pubkey, "failed to send accountSubscribe");
                    return false;
                }
                in_flight_pubkeys.insert(pubkey.clone());
                pending_subs.insert(req_id, pubkey);
            }
            _ = evict_ticker.tick() => {
                let evicted = state.evict_idle_accounts(now_ms());
                for pubkey in evicted {
                    in_flight_pubkeys.remove(&pubkey);
                    if let Some(sub_id) = subscribed_pubkeys.remove(&pubkey) {
                        active_subs.remove(&sub_id);
                        let req_id = next_rpc_id;
                        next_rpc_id = next_rpc_id.wrapping_add(1);
                        let unsub_msg = build_account_unsubscribe_msg(req_id, sub_id);
                        if let Err(err) = ws_write.send(WsMessage::Text(unsub_msg)).await {
                            warn!(error = %err, sub_id, "failed to send accountUnsubscribe");
                            return false;
                        }
                    }
                }
            }
            _ = ping_ticker.tick() => {
                if let Err(err) = ws_write
                    .send(WsMessage::Ping(b"blood-edge".to_vec()))
                    .await
                {
                    warn!(error = %err, "upstream push websocket ping failed");
                    return false;
                }
            }
        }
    }
}

fn build_account_subscribe_msg(req_id: u64, pubkey: &str) -> String {
    json!({
        "jsonrpc": "2.0",
        "id": req_id,
        "method": "accountSubscribe",
        "params": [
            pubkey,
            {
                "encoding": "base64",
                "commitment": "confirmed"
            }
        ]
    })
    .to_string()
}

fn build_account_unsubscribe_msg(req_id: u64, sub_id: u64) -> String {
    json!({
        "jsonrpc": "2.0",
        "id": req_id,
        "method": "accountUnsubscribe",
        "params": [sub_id]
    })
    .to_string()
}

fn handle_upstream_text(
    state: &Arc<EdgeState>,
    raw: &str,
    pending_subs: &mut HashMap<u64, String>,
    active_subs: &mut HashMap<u64, String>,
    subscribed_pubkeys: &mut HashMap<String, u64>,
    in_flight_pubkeys: &mut HashSet<String>,
) {
    let val: Value = match serde_json::from_str(raw) {
        Ok(v) => v,
        Err(err) => {
            debug!(error = %err, "ignoring malformed JSON from upstream websocket");
            return;
        }
    };

    if let Some(method) = val.get("method").and_then(|v| v.as_str()) {
        match method {
            "bloodStateNotification" => {
                if let Some(result) = val.get("params").and_then(|p| p.get("result")) {
                    let now = now_ms();
                    if let Some(snapshot) =
                        HotPushSnapshot::from_blood_state_result(result, &state.config.colo, now)
                    {
                        let slot = snapshot.slot;
                        let broadcast_payload = Arc::clone(&snapshot.live_v1_json);
                        state.hot.store(Some(Arc::new(snapshot)));
                        state.metrics.last_push_ms.store(now, Ordering::Release);
                        state.metrics.current_slot.store(slot, Ordering::Release);
                        let _ = state.hot_broadcast.send(broadcast_payload);
                    }
                }
            }
            "accountNotification" => {
                let Some(params) = val.get("params") else {
                    return;
                };
                let Some(sub_id) = params.get("subscription").and_then(|v| v.as_u64()) else {
                    return;
                };
                let Some(pubkey) = active_subs.get(&sub_id) else {
                    return;
                };
                let Some(result) = params.get("result") else {
                    return;
                };
                let slot = result
                    .get("context")
                    .and_then(|c| c.get("slot"))
                    .and_then(|s| s.as_u64())
                    .unwrap_or(0);
                let Some(value) = result.get("value") else {
                    return;
                };
                if let Some(entry) = state.accounts.get(pubkey) {
                    entry.update_from_notification(slot, value, now_ms());
                }
            }
            _ => {}
        }
        return;
    }

    // Subscription acknowledgement: `{"jsonrpc":"2.0","id":N,"result":SUB_ID}`
    if let Some(req_id) = val.get("id").and_then(|v| v.as_u64()) {
        if let Some(pubkey) = pending_subs.remove(&req_id) {
            in_flight_pubkeys.remove(&pubkey);
            if let Some(sub_id) = val.get("result").and_then(|v| v.as_u64()) {
                active_subs.insert(sub_id, pubkey.clone());
                subscribed_pubkeys.insert(pubkey.clone(), sub_id);
                if let Some(entry) = state.accounts.get(&pubkey) {
                    entry.subscribed.store(true, Ordering::Release);
                }
            } else if let Some(err_val) = val.get("error") {
                debug!(
                    pubkey = %pubkey,
                    error = %err_val,
                    "upstream rejected accountSubscribe"
                );
            }
        }
    }
}

/// Forwards a JSON-RPC POST payload to `state.config.origin_http_url` over the
/// warm HTTP/2 `origin_client` connection pool.
pub async fn forward_to_origin_rpc(
    state: &EdgeState,
    body: Bytes,
    accept_encoding: Option<&str>,
) -> anyhow::Result<OriginReply> {
    let started = Instant::now();
    let mut req = state
        .origin_client
        .post(&state.config.origin_http_url)
        .header(header::CONTENT_TYPE, "application/json")
        .timeout(Duration::from_millis(state.config.origin_timeout_ms));

    if let Some(enc) = accept_encoding.map(str::trim).filter(|s| !s.is_empty()) {
        req = req.header(header::ACCEPT_ENCODING, enc);
    }
    if let Some(send_key) = state
        .config
        .relay_send_key
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        req = req
            .header("X-Blood-Send-Key", send_key)
            .header("X-Send-Key", send_key);
    }

    let resp = req
        .body(body)
        .send()
        .await
        .context("origin RPC request failed")?;
    read_origin_reply(resp, started).await
}

/// Forwards a REST GET request to `{origin_rest_base}{path_and_query}` over the
/// warm HTTP/2 `origin_client` connection pool.
pub async fn forward_to_origin_get(
    state: &EdgeState,
    path_and_query: &str,
    accept_encoding: Option<&str>,
) -> anyhow::Result<OriginReply> {
    let started = Instant::now();
    let base = state.config.origin_rest_base.trim_end_matches('/');
    let url = if path_and_query.starts_with('/') {
        format!("{base}{path_and_query}")
    } else {
        format!("{base}/{path_and_query}")
    };

    let mut req = state
        .origin_client
        .get(&url)
        .timeout(Duration::from_millis(state.config.origin_timeout_ms));

    if let Some(enc) = accept_encoding.map(str::trim).filter(|s| !s.is_empty()) {
        req = req.header(header::ACCEPT_ENCODING, enc);
    }

    let resp = req
        .send()
        .await
        .with_context(|| format!("origin GET {path_and_query} failed"))?;
    read_origin_reply(resp, started).await
}

async fn read_origin_reply(resp: reqwest::Response, started: Instant) -> anyhow::Result<OriginReply> {
    let status = StatusCode::from_u16(resp.status().as_u16())
        .map_err(|err| anyhow!("invalid upstream status code: {err}"))?;
    let content_encoding = resp
        .headers()
        .get(header::CONTENT_ENCODING)
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned);
    let upstream_latency_ms = resp
        .headers()
        .get("x-blood-latency-ms")
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned);

    let body = resp
        .bytes()
        .await
        .context("failed to read origin response body")?;
    let origin_ms = started.elapsed().as_secs_f64() * 1_000.0;

    Ok(OriginReply {
        status,
        body,
        content_encoding,
        upstream_latency_ms,
        origin_ms,
    })
}
