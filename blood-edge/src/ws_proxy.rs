//! Multiplexed WebSocket edge proxy with local `bloodStateSubscribe` fan-out,
//! sub-10µs local unary RPC responses, and lazy upstream origin WebSocket tunneling.

use crate::limit::{questions, too_many, Client, ERR_TOO_MANY, TOO_MANY};
use crate::rpc::{
    handle_edge_health, id_value_to_raw, resolve_local_hot_result, splice_jsonrpc_error,
    splice_jsonrpc_result,
};
use crate::state::{EdgeMetrics, EdgeState};
use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::extract::State;
use axum::http::{header, HeaderMap};
use axum::Extension;
use axum::response::Response;
use futures_util::stream::{SplitSink, SplitStream};
use futures_util::{SinkExt, StreamExt};
use serde_json::Value;
use std::collections::HashSet;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::net::TcpStream;
use tokio::sync::broadcast;
use tokio_tungstenite::tungstenite::Message as WsMessage;
use tokio_tungstenite::{MaybeTlsStream, WebSocketStream};
use tracing::{debug, warn};

const MAX_WS_FRAME_BYTES: usize = 128 * 1024;
const CLIENT_PING_INTERVAL: Duration = Duration::from_secs(25);
const RPC_ERR_INVALID_PARAMS: i64 = -32602;
const RPC_ERR_UPSTREAM: i64 = -32000;

/// Synthetic subscription ID range for edge-local `bloodStateSubscribe` sessions.
/// Disjoint from origin sequential IDs (`1..`) and origin `bloodStateSubscribe` IDs (`2e12..`).
const EDGE_BLOOD_STATE_SUB_ID_START: u64 = 3_000_000_000_000;
static NEXT_EDGE_BLOOD_STATE_SUB_ID: AtomicU64 = AtomicU64::new(EDGE_BLOOD_STATE_SUB_ID_START);

type UpstreamWs = WebSocketStream<MaybeTlsStream<TcpStream>>;
type UpstreamSink = SplitSink<UpstreamWs, WsMessage>;
type UpstreamStream = SplitStream<UpstreamWs>;

/// RAII guard keeping `metrics.ws_clients_active` exact across disconnect, error, or panic.
struct ActiveWsGuard(Arc<EdgeMetrics>);

impl ActiveWsGuard {
    fn new(metrics: Arc<EdgeMetrics>) -> Self {
        metrics.ws_clients_active.fetch_add(1, Ordering::Relaxed);
        Self(metrics)
    }
}

impl Drop for ActiveWsGuard {
    fn drop(&mut self) {
        self.0.ws_clients_active.fetch_sub(1, Ordering::Relaxed);
    }
}

fn has_websocket_upgrade_header(headers: &HeaderMap) -> bool {
    headers
        .get(header::UPGRADE)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|v| v.trim().eq_ignore_ascii_case("websocket"))
}

/// `GET /` handler: upgrades to WebSocket when the client requests a WebSocket upgrade,
/// or returns edge health/info JSON (`200 OK`) for ordinary HTTP `GET /` requests.
pub async fn handle_root_get(
    State(state): State<Arc<EdgeState>>,
    headers: HeaderMap,
    client: Option<Extension<Client>>,
    ws: Option<WebSocketUpgrade>,
) -> Response {
    if let Some(upgrade) = ws {
        if has_websocket_upgrade_header(&headers) {
            return handle_ws_upgrade(client, State(state), upgrade).await;
        }
    }
    handle_edge_health(State(state)).await
}

/// `GET /ws` and `GET /state/ws` WebSocket upgrade handler.
pub async fn handle_ws_upgrade(
    client: Option<Extension<Client>>,
    State(state): State<Arc<EdgeState>>,
    ws: WebSocketUpgrade,
) -> Response {
    let client = client.map(|Extension(client)| client);
    let place = match client.map(|Client(ip)| state.clients.open(ip)) {
        Some(None) => return too_many(),
        place => place.flatten(),
    };
    ws.max_frame_size(MAX_WS_FRAME_BYTES)
        .max_message_size(MAX_WS_FRAME_BYTES)
        .on_upgrade(move |socket| async move {
            let _place = place;
            handle_ws_socket(socket, state, client).await
        })
}

fn may_ask(state: &EdgeState, client: Option<Client>, frame: &[u8]) -> bool {
    client.map_or(true, |Client(ip)| state.clients.take(ip, questions(frame), Instant::now()))
}

/// Counts what a client gets, subscriptions too. False if it owes so much that its socket has to go.
fn may_get(state: &EdgeState, client: Option<Client>, bytes: usize) -> bool {
    client.map_or(true, |Client(ip)| state.clients.sent(ip, bytes, Instant::now()))
}

fn refusal(text: &str) -> String {
    let asked = serde_json::from_str::<Value>(text).unwrap_or_default();
    String::from_utf8_lossy(&splice_jsonrpc_error(&id_value_to_raw(asked.get("id")), ERR_TOO_MANY, TOO_MANY)).into_owned()
}

fn build_blood_state_notification(sub_id: u64, state_json: &str) -> String {
    let mut ibuf = itoa::Buffer::new();
    let sub_str = ibuf.format(sub_id);
    let mut out = String::with_capacity(state_json.len() + sub_str.len() + 80);
    out.push_str(r#"{"jsonrpc":"2.0","method":"bloodStateNotification","params":{"result":"#);
    out.push_str(state_json);
    out.push_str(r#","subscription":"#);
    out.push_str(sub_str);
    out.push_str("}}");
    out
}

async fn recv_blood_state(
    rx_opt: &mut Option<broadcast::Receiver<Arc<String>>>,
) -> Result<Arc<String>, broadcast::error::RecvError> {
    match rx_opt {
        Some(rx) => rx.recv().await,
        None => std::future::pending().await,
    }
}

async fn recv_upstream(
    stream_opt: &mut Option<UpstreamStream>,
) -> Option<Result<WsMessage, tokio_tungstenite::tungstenite::Error>> {
    match stream_opt {
        Some(stream) => stream.next().await,
        None => std::future::pending().await,
    }
}

enum LocalWsOutcome {
    /// Handled 100% locally at the edge; send these frames back to the client immediately.
    Handled(Vec<String>),
    /// Needs origin upstream WebSocket forwarding (original text payload + parsed id for errors).
    ForwardToOrigin { id_raw: String },
}

fn try_handle_ws_text_locally(
    state: &EdgeState,
    text: &str,
    blood_state_subs: &mut HashSet<u64>,
    blood_state_rx: &mut Option<broadcast::Receiver<Arc<String>>>,
) -> LocalWsOutcome {
    let Ok(Value::Object(obj)) = serde_json::from_str::<Value>(text) else {
        return LocalWsOutcome::ForwardToOrigin {
            id_raw: "null".to_string(),
        };
    };

    let id_raw = id_value_to_raw(obj.get("id")).into_owned();
    let Some(method) = obj.get("method").and_then(|v| v.as_str()) else {
        return LocalWsOutcome::ForwardToOrigin { id_raw };
    };
    let params = obj.get("params");

    // 1. Edge-local `bloodStateSubscribe` (0 origin sockets, immediate snapshot + 400ms push fan-out).
    if method == "bloodStateSubscribe" {
        let sub_id = NEXT_EDGE_BLOOD_STATE_SUB_ID.fetch_add(1, Ordering::Relaxed);
        if blood_state_rx.is_none() {
            *blood_state_rx = Some(state.hot_broadcast.subscribe());
        }
        blood_state_subs.insert(sub_id);

        let mut ibuf = itoa::Buffer::new();
        let sub_id_str = ibuf.format(sub_id);
        let ack = String::from_utf8_lossy(&splice_jsonrpc_result(&id_raw, sub_id_str)).into_owned();
        let mut frames = Vec::with_capacity(2);
        frames.push(ack);

        if let Some(snap) = state.fresh_hot() {
            frames.push(build_blood_state_notification(sub_id, &snap.live_v1_json));
        }
        state.metrics.push_hits.fetch_add(1, Ordering::Relaxed);
        return LocalWsOutcome::Handled(frames);
    }

    // 2. Edge-local `bloodStateUnsubscribe`.
    if method == "bloodStateUnsubscribe" {
        let Some(sub_id) = params
            .and_then(|p| p.as_array())
            .and_then(|arr| arr.first())
            .and_then(|v| v.as_u64())
        else {
            let err = String::from_utf8_lossy(&splice_jsonrpc_error(
                &id_raw,
                RPC_ERR_INVALID_PARAMS,
                "Invalid params: expected subscription id",
            ))
            .into_owned();
            return LocalWsOutcome::Handled(vec![err]);
        };

        let removed = blood_state_subs.remove(&sub_id);
        if blood_state_subs.is_empty() {
            *blood_state_rx = None;
        }
        let res_str = if removed { "true" } else { "false" };
        let ack = String::from_utf8_lossy(&splice_jsonrpc_result(&id_raw, res_str)).into_owned();
        return LocalWsOutcome::Handled(vec![ack]);
    }

    // 3. Sub-10µs local unary RPCs over WS without opening an upstream origin WS.
    if is_ws_local_unary_method(method) {
        if let Some(snap) = state.fresh_hot() {
            if let Some(result_json) = resolve_local_hot_result(&snap, method, params) {
                state.metrics.push_hits.fetch_add(1, Ordering::Relaxed);
                let reply =
                    String::from_utf8_lossy(&splice_jsonrpc_result(&id_raw, result_json))
                        .into_owned();
                return LocalWsOutcome::Handled(vec![reply]);
            }
        }
    }

    // 4. Everything else (Solana account/logs/signature/program/slot/block subscriptions or uncached RPCs)
    //    lazily opens an upstream WebSocket connection to origin.
    LocalWsOutcome::ForwardToOrigin { id_raw }
}

#[inline]
fn is_ws_local_unary_method(method: &str) -> bool {
    matches!(
        method,
        "getSlot"
            | "getBlockHeight"
            | "getLatestBlockhash"
            | "getVersion"
            | "getHealth"
            | "blood_getLive"
            | "blood_getSchedule"
            | "getPriorityFeeEstimate"
    )
}

async fn ensure_upstream_connected<'a>(
    state: &EdgeState,
    upstream_tx: &'a mut Option<UpstreamSink>,
    upstream_rx: &mut Option<UpstreamStream>,
) -> Result<&'a mut UpstreamSink, String> {
    if upstream_tx.is_none() {
        let (ws_stream, _) = tokio_tungstenite::connect_async(&state.config.origin_ws_url)
            .await
            .map_err(|err| format!("failed to connect upstream websocket: {err}"))?;
        let (sink, stream) = ws_stream.split();
        *upstream_tx = Some(sink);
        *upstream_rx = Some(stream);
        debug!(url = %state.config.origin_ws_url, "opened lazy upstream ws proxy connection");
    }
    upstream_tx
        .as_mut()
        .ok_or_else(|| "upstream websocket unavailable".to_string())
}

async fn handle_ws_socket(mut client_ws: WebSocket, state: Arc<EdgeState>, client: Option<Client>) {
    let _active_guard = ActiveWsGuard::new(Arc::clone(&state.metrics));

    let mut blood_state_subs: HashSet<u64> = HashSet::new();
    let mut blood_state_rx: Option<broadcast::Receiver<Arc<String>>> = None;
    let mut upstream_tx: Option<UpstreamSink> = None;
    let mut upstream_rx: Option<UpstreamStream> = None;

    let mut ping_ticker = tokio::time::interval(CLIENT_PING_INTERVAL);
    ping_ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    ping_ticker.tick().await;

    loop {
        tokio::select! {
            maybe_client_msg = client_ws.recv() => {
                match maybe_client_msg {
                    Some(Ok(Message::Text(txt))) if !may_ask(&state, client, txt.as_bytes()) => {
                        if client_ws.send(Message::Text(refusal(&txt))).await.is_err() {
                            return;
                        }
                    }
                    Some(Ok(Message::Binary(bin))) if !may_ask(&state, client, &bin) => {}
                    Some(Ok(Message::Text(txt))) => {
                        match try_handle_ws_text_locally(
                            &state,
                            txt.as_str(),
                            &mut blood_state_subs,
                            &mut blood_state_rx,
                        ) {
                            LocalWsOutcome::Handled(frames) => {
                                for frame in frames {
                                    may_get(&state, client, frame.len());
                                    if client_ws.send(Message::Text(frame)).await.is_err() {
                                        return;
                                    }
                                }
                            }
                            LocalWsOutcome::ForwardToOrigin { id_raw } => {
                                match ensure_upstream_connected(
                                    &state,
                                    &mut upstream_tx,
                                    &mut upstream_rx,
                                )
                                .await
                                {
                                    Ok(sink) => {
                                        if let Err(err) = sink.send(WsMessage::Text(txt)).await {
                                            warn!(error = %err, "failed forwarding ws frame to origin");
                                            upstream_tx = None;
                                            upstream_rx = None;
                                            let err_frame = String::from_utf8_lossy(
                                                &splice_jsonrpc_error(
                                                    &id_raw,
                                                    RPC_ERR_UPSTREAM,
                                                    "Upstream WebSocket send failed",
                                                ),
                                            )
                                            .into_owned();
                                            let _ = client_ws.send(Message::Text(err_frame)).await;
                                        }
                                    }
                                    Err(err) => {
                                        warn!(error = %err, "lazy upstream ws connect failed");
                                        let err_frame = String::from_utf8_lossy(
                                            &splice_jsonrpc_error(
                                                &id_raw,
                                                RPC_ERR_UPSTREAM,
                                                "Origin WebSocket unavailable",
                                            ),
                                        )
                                        .into_owned();
                                        if client_ws.send(Message::Text(err_frame)).await.is_err() {
                                            return;
                                        }
                                    }
                                }
                            }
                        }
                    }
                    Some(Ok(Message::Binary(bin))) => {
                        if let Ok(sink) = ensure_upstream_connected(
                            &state,
                            &mut upstream_tx,
                            &mut upstream_rx,
                        )
                        .await
                        {
                            if sink.send(WsMessage::Binary(bin)).await.is_err() {
                                upstream_tx = None;
                                upstream_rx = None;
                            }
                        }
                    }
                    Some(Ok(Message::Ping(_))) | Some(Ok(Message::Pong(_))) => {}
                    Some(Ok(Message::Close(_))) | None => {
                        if let Some(mut sink) = upstream_tx.take() {
                            let _ = sink.send(WsMessage::Close(None)).await;
                        }
                        break;
                    }
                    Some(Err(err)) => {
                        debug!(error = %err, "client websocket receive error");
                        if let Some(mut sink) = upstream_tx.take() {
                            let _ = sink.send(WsMessage::Close(None)).await;
                        }
                        break;
                    }
                }
            }

            state_res = recv_blood_state(&mut blood_state_rx), if !blood_state_subs.is_empty() => {
                match state_res {
                    Ok(state_json) => {
                        for &sub_id in &blood_state_subs {
                            let frame = build_blood_state_notification(sub_id, &state_json);
                            let paid = may_get(&state, client, frame.len());
                            if client_ws.send(Message::Text(frame)).await.is_err() || !paid {
                                return;
                            }
                        }
                    }
                    Err(broadcast::error::RecvError::Lagged(_)) => {
                        // Drop stale broadcast frames smoothly so slow clients stay connected.
                    }
                    Err(broadcast::error::RecvError::Closed) => {
                        blood_state_rx = None;
                    }
                }
            }

            maybe_up_msg = recv_upstream(&mut upstream_rx), if upstream_rx.is_some() => {
                match maybe_up_msg {
                    Some(Ok(WsMessage::Text(txt))) => {
                        let paid = may_get(&state, client, txt.len());
                        if client_ws.send(Message::Text(txt)).await.is_err() || !paid {
                            break;
                        }
                    }
                    Some(Ok(WsMessage::Binary(bin))) => {
                        let paid = may_get(&state, client, bin.len());
                        if client_ws.send(Message::Binary(bin)).await.is_err() || !paid {
                            break;
                        }
                    }
                    Some(Ok(WsMessage::Ping(payload))) => {
                        if let Some(ref mut sink) = upstream_tx {
                            if sink.send(WsMessage::Pong(payload)).await.is_err() {
                                let _ = client_ws.send(Message::Close(None)).await;
                                break;
                            }
                        }
                    }
                    Some(Ok(WsMessage::Pong(_))) => {}
                    Some(Ok(WsMessage::Close(_))) | Some(Err(_)) | None => {
                        // Upstream closed while proxying live subscriptions; close the client
                        // socket cleanly so downstream SDKs reconnect and re-subscribe.
                        let _ = client_ws.send(Message::Close(None)).await;
                        break;
                    }
                    Some(Ok(_)) => {}
                }
            }

            _ = ping_ticker.tick() => {
                if client_ws
                    .send(Message::Ping(b"blood-edge".to_vec()))
                    .await
                    .is_err()
                {
                    break;
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn build_blood_state_notification_formats_jsonrpc_envelope() {
        let frame = build_blood_state_notification(3_000_000_000_001, r#"{"slot":123}"#);
        let parsed: Value = serde_json::from_str(&frame).expect("valid json");
        assert_eq!(parsed["jsonrpc"], "2.0");
        assert_eq!(parsed["method"], "bloodStateNotification");
        assert_eq!(parsed["params"]["subscription"], 3_000_000_000_001u64);
        assert_eq!(parsed["params"]["result"]["slot"], 123);
    }

    #[test]
    fn upgrade_header_detection_is_case_insensitive() {
        let mut h = HeaderMap::new();
        assert!(!has_websocket_upgrade_header(&h));

        h.insert(header::UPGRADE, axum::http::HeaderValue::from_static("WebSocket"));
        assert!(has_websocket_upgrade_header(&h));
    }
}
