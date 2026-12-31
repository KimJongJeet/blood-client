use crate::db::StateDb;
use crate::events::{
    AccountEncoding, AccountForm, Commitment, Held, Inbox, LogsFilter, MemcmpFilter, NoSocket, Outbox,
    ProgramSubFilter, SpecEvent, SubscriptionHub,
};
use crate::http::{Allowance, TOO_FAST_MSG};
use crate::rpc::{parse_data_slice, RpcEngine};
use crate::types::{decode_pubkey, decode_signature};
use axum::extract::ws::{close_code, CloseFrame, Message, WebSocket, WebSocketUpgrade};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use base64::Engine as _;
use futures_util::future::join_all;
use serde_json::{json, Map, Value};
use std::borrow::Cow;
use std::collections::{HashMap, HashSet};
use std::future::Future;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::{broadcast, Semaphore};
use tracing::debug;

/// Maximum inbound WebSocket frame / message size (64 KiB) for DoS protection.
pub const MAX_WS_FRAME_BYTES: usize = 64 * 1024;
/// Maximum number of JSON-RPC requests accepted in a single WebSocket batch array.
pub const MAX_WS_BATCH_SIZE: usize = 16;
/// Maximum number of filters allowed in a single `programSubscribe` request.
pub const MAX_PROGRAM_FILTERS: usize = 8;
/// Maximum decoded byte length allowed in a single `memcmp` filter.
pub const MAX_MEMCMP_BYTES: usize = 128;
/// Maximum concurrent in-flight unary JSON-RPC calls per WebSocket connection.
const MAX_WS_CONCURRENT_RPC: usize = 16;
/// Within this time a message must be on its way, and a large one gets a second more for so many bytes.
const SEND_TIME: Duration = Duration::from_secs(30);
const SLOWEST_LINE: usize = 64 << 10;
const WAITS_MSG: &str = "too many questions wait on this socket; ask again when the last ones are answered";
/// Pre-decode character cap for `memcmp.bytes` (128 bytes in base58 <= 177 chars, base64 <= 172 chars).
const MAX_MEMCMP_ENCODED_LEN: usize = 256;
/// Keep-alive Ping heartbeat cadence.
const WS_PING_INTERVAL: Duration = Duration::from_secs(20);
/// Synthetic subscription ID range for already-confirmed `signatureSubscribe` hits.
/// Stays well below JS `Number.MAX_SAFE_INTEGER` (2^53 - 1) while avoiding collision
/// with sequential `SubscriptionHub` IDs starting at 1.
const IMMEDIATE_SIG_SUB_ID_START: u64 = 1_000_000_000_000;
/// Synthetic subscription ID range for `bloodStateSubscribe` stream subscriptions.
const BLOOD_STATE_SUB_ID_START: u64 = 2_000_000_000_000;
/// Synthetic subscription ID range for `bloodSpecSubscribe` speculative execution subscriptions.
const BLOOD_SPEC_SUB_ID_START: u64 = 3_000_000_000_000;

const RPC_ERR_PARSE: i64 = -32700;
const RPC_ERR_INVALID_REQUEST: i64 = -32600;
const RPC_ERR_METHOD_NOT_FOUND: i64 = -32601;
const RPC_ERR_INVALID_PARAMS: i64 = -32602;
const RPC_ERR_INTERNAL: i64 = -32603;
const RPC_ERR_SUB_LIMIT: i64 = -32005;

static NEXT_IMMEDIATE_SIG_SUB_ID: AtomicU64 = AtomicU64::new(IMMEDIATE_SIG_SUB_ID_START);
static NEXT_BLOOD_STATE_SUB_ID: AtomicU64 = AtomicU64::new(BLOOD_STATE_SUB_ID_START);
static NEXT_BLOOD_SPEC_SUB_ID: AtomicU64 = AtomicU64::new(BLOOD_SPEC_SUB_ID_START);

/// RAII drop guard guaranteeing `SubscriptionHub::unregister_client` runs on disconnect,
/// task cancellation, error, or panic so zero subscriptions ever leak.
struct ClientGuard {
    hub: Arc<SubscriptionHub>,
    client_id: u64,
}

impl Drop for ClientGuard {
    fn drop(&mut self) {
        self.hub.unregister_client(self.client_id);
        debug!(client_id = self.client_id, "unregistered websocket client");
    }
}

/// Upgrades an HTTP connection into a full-duplex multiplexed Solana JSON-RPC 2.0 WebSocket
/// stream supporting all 12 standard subscribe/unsubscribe methods, `bloodStateSubscribe` /
/// `bloodStateUnsubscribe`, `Commitment::Processed` shred-level pushes, AND non-blocking
/// unary JSON-RPC dispatch for all 35 RPC methods over the same persistent socket.
pub async fn handle_ws_upgrade(
    ws: WebSocketUpgrade,
    hub: Arc<SubscriptionHub>,
    db: Arc<StateDb>,
    rpc: Arc<RpcEngine>,
    allowance: Allowance,
) -> Response {
    let (client_id, outbox, inbox) = match hub.register_socket(allowance.counted_address()) {
        Ok(socket) => socket,
        Err(NoSocket::TooManyOfOne) => {
            return (StatusCode::TOO_MANY_REQUESTS, "too many sockets from one address").into_response();
        }
        Err(NoSocket::AllTaken) => {
            return (StatusCode::SERVICE_UNAVAILABLE, "all sockets are taken, try again later").into_response();
        }
    };
    let guard = ClientGuard { hub: Arc::clone(&hub), client_id };
    debug!(client_id, client_ip = %allowance.address(), "registered websocket client");
    ws.max_frame_size(MAX_WS_FRAME_BYTES)
        .max_message_size(MAX_WS_FRAME_BYTES)
        .on_upgrade(move |socket| async move {
            let _guard = guard;
            run_ws_loop(socket, client_id, outbox, inbox, hub, db, rpc, allowance).await;
        })
}

async fn recv_blood_state(
    rx_opt: &mut Option<broadcast::Receiver<Arc<String>>>,
) -> Result<Arc<String>, broadcast::error::RecvError> {
    match rx_opt {
        Some(rx) => rx.recv().await,
        None => std::future::pending().await,
    }
}

async fn recv_blood_spec(
    rx_opt: &mut Option<broadcast::Receiver<Arc<SpecEvent>>>,
) -> Result<Arc<SpecEvent>, broadcast::error::RecvError> {
    match rx_opt {
        Some(rx) => rx.recv().await,
        None => std::future::pending().await,
    }
}

fn build_blood_state_notification(sub_id: u64, state_json: &str) -> String {
    let mut out = String::with_capacity(state_json.len() + 96);
    out.push_str(r#"{"jsonrpc":"2.0","method":"bloodStateNotification","params":{"result":"#);
    out.push_str(state_json);
    out.push_str(r#","subscription":"#);
    let mut ibuf = itoa::Buffer::new();
    out.push_str(ibuf.format(sub_id));
    out.push_str("}}");
    out
}

fn build_blood_spec_notification(sub_id: u64, spec_json: &str) -> String {
    let mut out = String::with_capacity(spec_json.len() + 96);
    out.push_str(r#"{"jsonrpc":"2.0","method":"bloodSpecNotification","params":{"result":"#);
    out.push_str(spec_json);
    out.push_str(r#","subscription":"#);
    let mut ibuf = itoa::Buffer::new();
    out.push_str(ibuf.format(sub_id));
    out.push_str("}}");
    out
}

/// Whether the client has taken the message. It gets the time that a slow line needs, but not if so much more waits
/// for it that it cannot be reading.
async fn send(socket: &mut WebSocket, inbox: &Inbox, message: Message) -> bool {
    let bytes = if let Message::Text(text) = &message { text.len() } else { 0 };
    let time = SEND_TIME + Duration::from_secs((bytes / SLOWEST_LINE) as u64);
    tokio::select! {
        sent = tokio::time::timeout(time, socket.send(message)) => matches!(sent, Ok(Ok(()))),
        () = inbox.too_much() => false,
    }
}

#[allow(clippy::too_many_arguments)]
async fn run_ws_loop(
    mut socket: WebSocket,
    client_id: u64,
    outbox: Outbox,
    mut inbox: Inbox,
    hub: Arc<SubscriptionHub>,
    db: Arc<StateDb>,
    rpc: Arc<RpcEngine>,
    allowance: Allowance,
) {
    let mut heartbeat = tokio::time::interval(WS_PING_INTERVAL);
    heartbeat.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    // Consume the immediate first tick so the first keep-alive Ping fires after 20 seconds.
    heartbeat.tick().await;
    let mut awaiting_pong = false;

    let places = Arc::new(Semaphore::new(MAX_WS_CONCURRENT_RPC));
    let mut blood_state_subs: HashSet<u64> = HashSet::new();
    let mut blood_state_rx: Option<broadcast::Receiver<Arc<String>>> = None;
    let mut blood_spec_subs: HashMap<u64, LogsFilter> = HashMap::new();
    let mut blood_spec_rx: Option<broadcast::Receiver<Arc<SpecEvent>>> = None;

    loop {
        tokio::select! {
            Some(payload) = inbox.recv() => {
                if !send(&mut socket, &inbox, Message::Text(payload)).await {
                    break;
                }
            }
            state_res = recv_blood_state(&mut blood_state_rx), if !blood_state_subs.is_empty() => {
                match state_res {
                    Ok(state_json) => {
                        for &sub_id in &blood_state_subs {
                            let frame = build_blood_state_notification(sub_id, &state_json);
                            if !send(&mut socket, &inbox, Message::Text(frame)).await {
                                return;
                            }
                        }
                    }
                    Err(broadcast::error::RecvError::Lagged(_)) => {
                        // Skip lagged frames smoothly without dropping the live socket.
                    }
                    Err(broadcast::error::RecvError::Closed) => {
                        blood_state_rx = None;
                    }
                }
            }
            spec_res = recv_blood_spec(&mut blood_spec_rx), if !blood_spec_subs.is_empty() => {
                match spec_res {
                    Ok(spec_ev) => {
                        for (&sub_id, &filter) in &blood_spec_subs {
                            let Some(spec_json) = spec_ev.json_for(filter) else { continue };
                            let frame = build_blood_spec_notification(sub_id, &spec_json);
                            if !send(&mut socket, &inbox, Message::Text(frame)).await {
                                return;
                            }
                        }
                    }
                    Err(broadcast::error::RecvError::Lagged(_)) => {
                        // Skip lagged speculative frames smoothly without dropping the live socket.
                    }
                    Err(broadcast::error::RecvError::Closed) => {
                        blood_spec_rx = None;
                    }
                }
            }
            _ = heartbeat.tick() => {
                if awaiting_pong {
                    debug!(client_id, "closing unresponsive websocket peer after missed pong");
                    say_goodbye(&mut socket, close_code::AWAY, "keep-alive ping timeout").await;
                    return;
                }
                awaiting_pong = true;
                if !send(&mut socket, &inbox, Message::Ping(b"blood-ws".to_vec())).await {
                    break;
                }
            }
            maybe_inbound = socket.recv() => {
                match maybe_inbound {
                    Some(Ok(Message::Text(txt))) => {
                        let frames = dispatch_ws_text(
                            &txt,
                            client_id,
                            &allowance,
                            &hub,
                            &db,
                            &rpc,
                            &outbox,
                            &places,
                            &mut blood_state_subs,
                            &mut blood_state_rx,
                            &mut blood_spec_subs,
                            &mut blood_spec_rx,
                        )
                        .await;
                        for frame in frames {
                            if !send(&mut socket, &inbox, Message::Text(frame)).await {
                                return;
                            }
                        }
                    }
                    Some(Ok(Message::Binary(_))) => {
                        let err = rpc_error(
                            Value::Null,
                            RPC_ERR_INVALID_REQUEST,
                            "binary websocket frames are not supported; send JSON-RPC text",
                        )
                        .to_string();
                        if !send(&mut socket, &inbox, Message::Text(err)).await {
                            break;
                        }
                    }
                    Some(Ok(Message::Ping(_))) => {
                        // axum/tungstenite automatically queues a Pong reply for incoming Pings.
                    }
                    Some(Ok(Message::Pong(_))) => {
                        awaiting_pong = false;
                    }
                    Some(Ok(Message::Close(_))) | None => {
                        break;
                    }
                    Some(Err(err)) => {
                        debug!(client_id, error = %err, "websocket receive error; closing");
                        break;
                    }
                }
            }
        }
    }
    if inbox.has_too_much() {
        debug!(client_id, "closing a websocket whose client does not read");
        say_goodbye(&mut socket, close_code::POLICY, "too much waits for this client, it does not read").await;
    }
}

/// Tells a client why its socket is closed, if it still listens.
async fn say_goodbye(socket: &mut WebSocket, code: u16, reason: &'static str) {
    let goodbye = Message::Close(Some(CloseFrame { code, reason: Cow::Borrowed(reason) }));
    let _ = tokio::time::timeout(Duration::from_secs(1), socket.send(goodbye)).await;
}

// ---------------------------------------------------------------------------
// JSON-RPC 2.0 Parsing & Multiplexed Dispatch
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct RpcFailure {
    code: i64,
    message: String,
}

impl RpcFailure {
    fn new(code: i64, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
        }
    }

    fn method_not_found(method: &str) -> Self {
        Self::new(
            RPC_ERR_METHOD_NOT_FOUND,
            format!("Method not found: {method}"),
        )
    }

    fn invalid_params(message: impl Into<String>) -> Self {
        Self::new(RPC_ERR_INVALID_PARAMS, message)
    }

    fn sub_limit() -> Self {
        Self::new(RPC_ERR_SUB_LIMIT, "Subscription limit exceeded")
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum ParsedWsMethod {
    SlotSubscribe {
        commitment: Commitment,
    },
    SlotUnsubscribe(u64),
    RootSubscribe,
    RootUnsubscribe(u64),
    VoteSubscribe,
    VoteUnsubscribe(u64),
    BlockSubscribe {
        mentions: Option<[u8; 32]>,
        commitment: Commitment,
    },
    BlockUnsubscribe(u64),
    SignatureSubscribe {
        signature: [u8; 64],
        commitment: Commitment,
    },
    SignatureUnsubscribe(u64),
    AccountSubscribe {
        pubkey: [u8; 32],
        form: AccountForm,
        commitment: Commitment,
    },
    AccountUnsubscribe(u64),
    LogsSubscribe {
        filter: LogsFilter,
        commitment: Commitment,
    },
    LogsUnsubscribe(u64),
    ProgramSubscribe {
        program_id: [u8; 32],
        filter: ProgramSubFilter,
        commitment: Commitment,
    },
    ProgramUnsubscribe(u64),
    BloodStateSubscribe,
    BloodStateUnsubscribe(u64),
    BloodSpecSubscribe(LogsFilter),
    BloodSpecUnsubscribe(u64),
}

#[inline]
fn is_ws_subscription_method(method: &str) -> bool {
    matches!(
        method,
        "slotSubscribe"
            | "slotUnsubscribe"
            | "rootSubscribe"
            | "rootUnsubscribe"
            | "voteSubscribe"
            | "voteUnsubscribe"
            | "blockSubscribe"
            | "blockUnsubscribe"
            | "signatureSubscribe"
            | "signatureUnsubscribe"
            | "accountSubscribe"
            | "accountUnsubscribe"
            | "logsSubscribe"
            | "logsUnsubscribe"
            | "programSubscribe"
            | "programUnsubscribe"
            | "bloodStateSubscribe"
            | "bloodStateUnsubscribe"
            | "bloodSpecSubscribe"
            | "bloodSpecUnsubscribe"
    )
}

fn rpc_result(id: Value, result: Value) -> Value {
    json!({
        "jsonrpc": "2.0",
        "id": id,
        "result": result,
    })
}

fn rpc_error(id: Value, code: i64, message: impl Into<String>) -> Value {
    json!({
        "jsonrpc": "2.0",
        "id": id,
        "error": {
            "code": code,
            "message": message.into(),
        },
    })
}

fn err_option_to_json(err: Option<String>) -> Value {
    match err {
        None => Value::Null,
        Some(s) => serde_json::from_str::<Value>(&s).unwrap_or(Value::String(s)),
    }
}

fn build_signature_notification(sub_id: u64, slot: u64, err: Option<String>) -> String {
    json!({
        "jsonrpc": "2.0",
        "method": "signatureNotification",
        "params": {
            "result": {
                "context": {
                    "slot": slot,
                },
                "value": {
                    "err": err_option_to_json(err),
                },
            },
            "subscription": sub_id,
        },
    })
    .to_string()
}

enum ClassifiedItem {
    ImmediateReply(String),
    UnaryRpc {
        id: Value,
        method: String,
        params: Value,
    },
}

/// Parses and dispatches a single JSON-RPC 2.0 WebSocket text frame (either a single
/// request object or a batch array of up to `MAX_WS_BATCH_SIZE` requests).
///
/// Subscription calls execute inline and return immediate outbound frames (reply first,
/// followed by any immediate notifications such as already-confirmed `signatureNotification`
/// or `bloodStateNotification` snapshot). Non-subscription unary JSON-RPC calls are spawned
/// asynchronously onto `rpc.execute_ws_item(...)`, as many at once as there are `places`, and put
/// their reply into `outbox` with zero head-of-line blocking on live subscriptions.
#[allow(clippy::too_many_arguments)]
async fn dispatch_ws_text(
    txt: &str,
    client_id: u64,
    allowance: &Allowance,
    hub: &Arc<SubscriptionHub>,
    db: &Arc<StateDb>,
    rpc: &Arc<RpcEngine>,
    outbox: &Outbox,
    places: &Arc<Semaphore>,
    blood_state_subs: &mut HashSet<u64>,
    blood_state_rx: &mut Option<broadcast::Receiver<Arc<String>>>,
    blood_spec_subs: &mut HashMap<u64, LogsFilter>,
    blood_spec_rx: &mut Option<broadcast::Receiver<Arc<SpecEvent>>>,
) -> Vec<String> {
    if txt.len() > MAX_WS_FRAME_BYTES {
        return vec![rpc_error(
            Value::Null,
            RPC_ERR_INVALID_REQUEST,
            format!("frame exceeds maximum size of {MAX_WS_FRAME_BYTES} bytes"),
        )
        .to_string()];
    }

    let parsed: Value = match serde_json::from_str(txt) {
        Ok(v) => v,
        Err(_) => {
            allowance.take(1);
            return vec![rpc_error(Value::Null, RPC_ERR_PARSE, "Parse error").to_string()];
        }
    };
    let questions = parsed.as_array().map_or(1, |items| items.len().clamp(1, MAX_WS_BATCH_SIZE));
    if !allowance.take(questions) {
        return vec![refuse(&parsed, TOO_FAST_MSG)];
    }
    let client_ip = allowance.address();

    match parsed {
        Value::Object(obj) => {
            let mut immediate_notifications = Vec::new();
            match classify_and_run_object(
                obj,
                client_id,
                hub,
                db,
                &mut immediate_notifications,
                blood_state_subs,
                blood_state_rx,
                blood_spec_subs,
                blood_spec_rx,
            )
            .await
            {
                ClassifiedItem::ImmediateReply(reply) => {
                    let mut frames = Vec::with_capacity(1 + immediate_notifications.len());
                    frames.push(reply);
                    frames.extend(immediate_notifications);
                    frames
                }
                ClassifiedItem::UnaryRpc { id, method, params } => {
                    let Some(room) = outbox.room_for(txt.len()) else {
                        return vec![rpc_error(id, RPC_ERR_SUB_LIMIT, WAITS_MSG).to_string()];
                    };
                    let rpc_clone = Arc::clone(rpc);
                    let is_deed = is_deed(&method);
                    let reply = async move {
                        (rpc_clone.execute_ws_item(client_ip, id, method, params).await, Vec::new())
                    };
                    answer_in_turn(outbox, places, room, is_deed, reply);
                    Vec::new()
                }
            }
        }
        Value::Array(items) => {
            if items.is_empty() {
                return vec![rpc_error(
                    Value::Null,
                    RPC_ERR_INVALID_REQUEST,
                    "Invalid Request: empty batch",
                )
                .to_string()];
            }
            if items.len() > MAX_WS_BATCH_SIZE {
                return vec![rpc_error(
                    Value::Null,
                    RPC_ERR_INVALID_REQUEST,
                    format!("Invalid Request: batch size exceeds maximum of {MAX_WS_BATCH_SIZE}"),
                )
                .to_string()];
            }

            let Some(room) = outbox.room_for(txt.len()) else {
                return vec![refuse(&Value::Array(items), WAITS_MSG)];
            };
            let mut replies: Vec<Option<String>> = vec![None; items.len()];
            let mut unary_jobs: Vec<(usize, Value, String, Value)> = Vec::new();
            let mut immediate_notifications = Vec::new();

            for (idx, item) in items.into_iter().enumerate() {
                match item {
                    Value::Object(obj) => {
                        match classify_and_run_object(
                            obj,
                            client_id,
                            hub,
                            db,
                            &mut immediate_notifications,
                            blood_state_subs,
                            blood_state_rx,
                            blood_spec_subs,
                            blood_spec_rx,
                        )
                        .await
                        {
                            ClassifiedItem::ImmediateReply(reply) => {
                                replies[idx] = Some(reply);
                            }
                            ClassifiedItem::UnaryRpc { id, method, params } => {
                                unary_jobs.push((idx, id, method, params));
                            }
                        }
                    }
                    _ => {
                        replies[idx] = Some(
                            rpc_error(
                                Value::Null,
                                RPC_ERR_INVALID_REQUEST,
                                "Invalid Request: batch element must be an object",
                            )
                            .to_string(),
                        );
                    }
                }
            }

            if unary_jobs.is_empty() {
                let mut frames = Vec::with_capacity(1 + immediate_notifications.len());
                frames.push(assemble_json_array_strings(
                    replies.into_iter().map(|r| r.unwrap_or_else(|| "null".to_string())),
                ));
                frames.extend(immediate_notifications);
                frames
            } else {
                let rpc_clone = Arc::clone(rpc);
                let has_deed = unary_jobs.iter().any(|(_, _, method, _)| is_deed(method));
                let reply = async move {
                    let results = join_all(unary_jobs.into_iter().map(
                        |(idx, id, method, params)| {
                            let rpc_ref = Arc::clone(&rpc_clone);
                            async move {
                                let out = rpc_ref
                                    .execute_ws_item(client_ip, id, method, params)
                                    .await;
                                (idx, out)
                            }
                        },
                    ))
                    .await;
                    for (idx, out) in results {
                        replies[idx] = Some(out);
                    }
                    let batch_frame = assemble_json_array_strings(
                        replies.into_iter().map(|r| r.unwrap_or_else(|| "null".to_string())),
                    );
                    (batch_frame, immediate_notifications)
                };
                answer_in_turn(outbox, places, room, has_deed, reply);
                Vec::new()
            }
        }
        _ => vec![rpc_error(
            Value::Null,
            RPC_ERR_INVALID_REQUEST,
            "Invalid Request: expected JSON object or array",
        )
        .to_string()],
    }
}

/// What has to be done even if the client goes before it hears of it.
fn is_deed(method: &str) -> bool {
    method.starts_with("send")
}

/// Answers a question when it is its turn, and what comes after the answer goes out after it. If the client goes,
/// nobody works for it any more, except on its deeds.
fn answer_in_turn(
    outbox: &Outbox,
    places: &Arc<Semaphore>,
    room: Held,
    is_deed: bool,
    reply: impl Future<Output = (String, Vec<String>)> + Send + 'static,
) {
    let (outbox, places) = (outbox.clone(), Arc::clone(places));
    tokio::spawn(async move {
        let answered = async {
            let place = places.acquire_owned().await.ok()?;
            let (answer, after) = reply.await;
            Some((place, answer, after))
        };
        tokio::select! {
            Some((place, answer, after)) = answered => {
                let _ = outbox.answer(answer, place);
                for message in after {
                    let _ = outbox.try_send(message);
                }
            }
            () = outbox.gone(), if !is_deed => {}
            else => {}
        }
        drop(room);
    });
}

/// The refusal of a question, or one for each question of a batch.
fn refuse(asked: &Value, message: &str) -> String {
    let one = |question: &Value| {
        let id = question.get("id").filter(|id| id.is_string() || id.is_number());
        rpc_error(id.cloned().unwrap_or(Value::Null), RPC_ERR_SUB_LIMIT, message)
    };
    match asked {
        Value::Array(all) if (1..=MAX_WS_BATCH_SIZE).contains(&all.len()) => {
            Value::Array(all.iter().map(one).collect()).to_string()
        }
        _ => one(asked).to_string(),
    }
}

fn assemble_json_array_strings(items: impl IntoIterator<Item = String>) -> String {
    let mut out = String::from("[");
    let mut first = true;
    for item in items {
        if !first {
            out.push(',');
        }
        first = false;
        out.push_str(&item);
    }
    out.push(']');
    out
}

#[allow(clippy::too_many_arguments)]
async fn classify_and_run_object(
    mut obj: Map<String, Value>,
    client_id: u64,
    hub: &Arc<SubscriptionHub>,
    db: &Arc<StateDb>,
    immediate_notifications: &mut Vec<String>,
    blood_state_subs: &mut HashSet<u64>,
    blood_state_rx: &mut Option<broadcast::Receiver<Arc<String>>>,
    blood_spec_subs: &mut HashMap<u64, LogsFilter>,
    blood_spec_rx: &mut Option<broadcast::Receiver<Arc<SpecEvent>>>,
) -> ClassifiedItem {
    let id = match obj.remove("id") {
        None => Value::Null,
        Some(v @ (Value::Null | Value::Number(_) | Value::String(_))) => v,
        Some(_) => {
            return ClassifiedItem::ImmediateReply(
                rpc_error(
                    Value::Null,
                    RPC_ERR_INVALID_REQUEST,
                    "Invalid Request: id must be a string, number, or null",
                )
                .to_string(),
            );
        }
    };

    let version_ok = matches!(obj.get("jsonrpc"), Some(Value::String(v)) if v == "2.0");
    if !version_ok {
        return ClassifiedItem::ImmediateReply(
            rpc_error(
                id,
                RPC_ERR_INVALID_REQUEST,
                "Invalid Request: jsonrpc must be \"2.0\"",
            )
            .to_string(),
        );
    }

    let method = match obj.remove("method") {
        Some(Value::String(m)) if !m.is_empty() => m,
        _ => {
            return ClassifiedItem::ImmediateReply(
                rpc_error(
                    id,
                    RPC_ERR_INVALID_REQUEST,
                    "Invalid Request: method must be a non-empty string",
                )
                .to_string(),
            );
        }
    };

    let raw_params = obj.remove("params");

    if !is_ws_subscription_method(&method) {
        // Unary JSON-RPC method: supports BOTH `Array` and `Object` params (e.g. DAS `getAsset` / `getPriorityFeeEstimate`).
        let params = match raw_params {
            None | Some(Value::Null) => Value::Array(Vec::new()),
            Some(v @ Value::Array(_)) | Some(v @ Value::Object(_)) => v,
            Some(_) => {
                return ClassifiedItem::ImmediateReply(
                    rpc_error(
                        id,
                        RPC_ERR_INVALID_PARAMS,
                        "Invalid params: expected array or object",
                    )
                    .to_string(),
                );
            }
        };
        return ClassifiedItem::UnaryRpc { id, method, params };
    }

    let params: Vec<Value> = match raw_params {
        None | Some(Value::Null) => Vec::new(),
        Some(Value::Array(arr)) => arr,
        Some(_) => {
            return ClassifiedItem::ImmediateReply(
                rpc_error(id, RPC_ERR_INVALID_PARAMS, "Invalid params: expected array").to_string(),
            );
        }
    };

    let parsed = match parse_ws_method(&method, &params) {
        Ok(m) => m,
        Err(err) => {
            return ClassifiedItem::ImmediateReply(
                rpc_error(id, err.code, err.message).to_string(),
            );
        }
    };

    let reply_val = match execute_ws_method(
        parsed,
        client_id,
        hub,
        db,
        immediate_notifications,
        blood_state_subs,
        blood_state_rx,
        blood_spec_subs,
        blood_spec_rx,
    )
    .await
    {
        Ok(result) => rpc_result(id, result),
        Err(err) => rpc_error(id, err.code, err.message),
    };
    ClassifiedItem::ImmediateReply(reply_val.to_string())
}

#[allow(clippy::too_many_arguments)]
async fn execute_ws_method(
    parsed: ParsedWsMethod,
    client_id: u64,
    hub: &Arc<SubscriptionHub>,
    db: &Arc<StateDb>,
    immediate_notifications: &mut Vec<String>,
    blood_state_subs: &mut HashSet<u64>,
    blood_state_rx: &mut Option<broadcast::Receiver<Arc<String>>>,
    blood_spec_subs: &mut HashMap<u64, LogsFilter>,
    blood_spec_rx: &mut Option<broadcast::Receiver<Arc<SpecEvent>>>,
) -> Result<Value, RpcFailure> {
    match parsed {
        ParsedWsMethod::SlotSubscribe { commitment } => {
            let sub_id = hub
                .subscribe_slot_with_commitment(client_id, commitment)
                .ok_or_else(RpcFailure::sub_limit)?;
            Ok(json!(sub_id))
        }
        ParsedWsMethod::RootSubscribe => {
            let sub_id = hub
                .subscribe_root(client_id)
                .ok_or_else(RpcFailure::sub_limit)?;
            Ok(json!(sub_id))
        }
        ParsedWsMethod::VoteSubscribe => {
            let sub_id = hub
                .subscribe_vote(client_id)
                .ok_or_else(RpcFailure::sub_limit)?;
            Ok(json!(sub_id))
        }
        ParsedWsMethod::SlotUnsubscribe(sub_id)
        | ParsedWsMethod::RootUnsubscribe(sub_id)
        | ParsedWsMethod::VoteUnsubscribe(sub_id)
        | ParsedWsMethod::BlockUnsubscribe(sub_id)
        | ParsedWsMethod::SignatureUnsubscribe(sub_id)
        | ParsedWsMethod::AccountUnsubscribe(sub_id)
        | ParsedWsMethod::LogsUnsubscribe(sub_id)
        | ParsedWsMethod::ProgramUnsubscribe(sub_id) => {
            Ok(json!(hub.unsubscribe(client_id, sub_id)))
        }
        ParsedWsMethod::BlockSubscribe {
            mentions,
            commitment,
        } => {
            let sub_id = hub
                .subscribe_block_with_commitment(client_id, mentions, commitment)
                .ok_or_else(RpcFailure::sub_limit)?;
            Ok(json!(sub_id))
        }
        ParsedWsMethod::SignatureSubscribe {
            signature,
            commitment,
        } => {
            // Check StateDb immediately: if the transaction is already indexed, reply with
            // a subscription ID and queue an immediate `signatureNotification` without leaving
            // a lingering subscription in `SubscriptionHub`.
            let db_clone = Arc::clone(db);
            let existing = tokio::task::spawn_blocking(move || db_clone.get_tx(&signature))
                .await
                .map_err(|e| RpcFailure::new(RPC_ERR_INTERNAL, format!("db task error: {e}")))?
                .map_err(|e| RpcFailure::new(RPC_ERR_INTERNAL, format!("db lookup error: {e}")))?;

            if let Some(stored_tx) = existing {
                if stored_tx.exec_verified {
                    let sub_id = NEXT_IMMEDIATE_SIG_SUB_ID.fetch_add(1, Ordering::Relaxed);
                    immediate_notifications.push(build_signature_notification(
                        sub_id,
                        stored_tx.slot,
                        stored_tx.err,
                    ));
                    return Ok(json!(sub_id));
                }
            }

            let sub_id = hub
                .subscribe_signature_with_commitment(client_id, signature, commitment)
                .ok_or_else(RpcFailure::sub_limit)?;

            // Re-check StateDb after registration to close the microsecond race window where
            // a block finishes indexing between our initial lookup and `subscribe_signature`.
            let db_recheck = Arc::clone(db);
            let raced = tokio::task::spawn_blocking(move || db_recheck.get_tx(&signature))
                .await
                .map_err(|e| RpcFailure::new(RPC_ERR_INTERNAL, format!("db task error: {e}")))?
                .map_err(|e| RpcFailure::new(RPC_ERR_INTERNAL, format!("db lookup error: {e}")))?;

            if let Some(stored_tx) = raced {
                // Only emit the immediate notification if execution status is verified AND
                // `hub` has not already fired and auto-removed the one-shot subscription.
                if stored_tx.exec_verified && hub.unsubscribe(client_id, sub_id) {
                    immediate_notifications.push(build_signature_notification(
                        sub_id,
                        stored_tx.slot,
                        stored_tx.err,
                    ));
                }
            }

            Ok(json!(sub_id))
        }
        ParsedWsMethod::AccountSubscribe {
            pubkey,
            form,
            commitment,
        } => {
            let sub_id = hub
                .subscribe_account_with_commitment(client_id, pubkey, form, commitment)
                .ok_or_else(RpcFailure::sub_limit)?;
            Ok(json!(sub_id))
        }
        ParsedWsMethod::LogsSubscribe { filter, commitment } => {
            let sub_id = hub
                .subscribe_logs_with_commitment(client_id, filter, commitment)
                .ok_or_else(RpcFailure::sub_limit)?;
            Ok(json!(sub_id))
        }
        ParsedWsMethod::ProgramSubscribe {
            program_id,
            filter,
            commitment,
        } => {
            let sub_id = hub
                .subscribe_program_with_commitment(client_id, program_id, filter, commitment)
                .ok_or_else(RpcFailure::sub_limit)?;
            Ok(json!(sub_id))
        }
        ParsedWsMethod::BloodStateSubscribe => {
            if blood_state_subs.len() >= crate::events::MAX_SUBS_PER_CLIENT {
                return Err(RpcFailure::sub_limit());
            }
            let sub_id = NEXT_BLOOD_STATE_SUB_ID.fetch_add(1, Ordering::Relaxed);
            if blood_state_rx.is_none() {
                *blood_state_rx = Some(hub.subscribe_blood_state());
            }
            blood_state_subs.insert(sub_id);
            if let Some(latest) = hub.latest_blood_state() {
                immediate_notifications.push(build_blood_state_notification(sub_id, &latest));
            }
            Ok(json!(sub_id))
        }
        ParsedWsMethod::BloodStateUnsubscribe(sub_id) => {
            let removed = blood_state_subs.remove(&sub_id);
            if blood_state_subs.is_empty() {
                *blood_state_rx = None;
            }
            Ok(json!(removed))
        }
        ParsedWsMethod::BloodSpecSubscribe(filter) => {
            if blood_spec_subs.len() >= crate::events::MAX_SUBS_PER_CLIENT {
                return Err(RpcFailure::sub_limit());
            }
            let sub_id = NEXT_BLOOD_SPEC_SUB_ID.fetch_add(1, Ordering::Relaxed);
            if blood_spec_rx.is_none() {
                *blood_spec_rx = Some(hub.subscribe_spec());
            }
            blood_spec_subs.insert(sub_id, filter);
            Ok(json!(sub_id))
        }
        ParsedWsMethod::BloodSpecUnsubscribe(sub_id) => {
            let removed = blood_spec_subs.remove(&sub_id).is_some();
            if blood_spec_subs.is_empty() {
                *blood_spec_rx = None;
            }
            Ok(json!(removed))
        }
    }
}

// ---------------------------------------------------------------------------
// Strict Parameter Parsers for All 14 WebSocket Subscription Methods
// ---------------------------------------------------------------------------

pub(crate) fn parse_ws_method(method: &str, params: &[Value]) -> Result<ParsedWsMethod, RpcFailure> {
    match method {
        "slotSubscribe" => parse_slot_subscribe(params),
        "slotUnsubscribe" => Ok(ParsedWsMethod::SlotUnsubscribe(parse_unsubscribe_id(
            method, params,
        )?)),
        "rootSubscribe" => parse_root_subscribe(params),
        "rootUnsubscribe" => Ok(ParsedWsMethod::RootUnsubscribe(parse_unsubscribe_id(
            method, params,
        )?)),
        "voteSubscribe" => parse_vote_subscribe(params),
        "voteUnsubscribe" => Ok(ParsedWsMethod::VoteUnsubscribe(parse_unsubscribe_id(
            method, params,
        )?)),
        "blockSubscribe" => parse_block_subscribe(params),
        "blockUnsubscribe" => Ok(ParsedWsMethod::BlockUnsubscribe(parse_unsubscribe_id(
            method, params,
        )?)),
        "signatureSubscribe" => parse_signature_subscribe(params),
        "signatureUnsubscribe" => Ok(ParsedWsMethod::SignatureUnsubscribe(
            parse_unsubscribe_id(method, params)?,
        )),
        "accountSubscribe" => parse_account_subscribe(params),
        "accountUnsubscribe" => Ok(ParsedWsMethod::AccountUnsubscribe(parse_unsubscribe_id(
            method, params,
        )?)),
        "logsSubscribe" => parse_logs_subscribe(params),
        "logsUnsubscribe" => Ok(ParsedWsMethod::LogsUnsubscribe(parse_unsubscribe_id(
            method, params,
        )?)),
        "programSubscribe" => parse_program_subscribe(params),
        "programUnsubscribe" => Ok(ParsedWsMethod::ProgramUnsubscribe(parse_unsubscribe_id(
            method, params,
        )?)),
        "bloodStateSubscribe" => parse_blood_state_subscribe(params),
        "bloodStateUnsubscribe" => Ok(ParsedWsMethod::BloodStateUnsubscribe(
            parse_unsubscribe_id(method, params)?,
        )),
        "bloodSpecSubscribe" => parse_blood_spec_subscribe(params),
        "bloodSpecUnsubscribe" => Ok(ParsedWsMethod::BloodSpecUnsubscribe(
            parse_unsubscribe_id(method, params)?,
        )),
        other => Err(RpcFailure::method_not_found(other)),
    }
}

/// Without a wish a slot is told when its first shred is here, as every validator does it, and not a whole slot later when
/// its block is complete.
fn parse_slot_subscribe(params: &[Value]) -> Result<ParsedWsMethod, RpcFailure> {
    if params.is_empty() {
        return Ok(ParsedWsMethod::SlotSubscribe {
            commitment: Commitment::Processed,
        });
    }
    if params.len() > 1 {
        return Err(RpcFailure::invalid_params(
            "slotSubscribe accepts at most 1 optional config object",
        ));
    }
    match &params[0] {
        Value::Null => Ok(ParsedWsMethod::SlotSubscribe {
            commitment: Commitment::Processed,
        }),
        Value::Object(cfg) => {
            let commitment = match cfg.get("commitment") {
                None | Some(Value::Null) => Commitment::Processed,
                Some(_) => parse_optional_commitment(cfg)?,
            };
            Ok(ParsedWsMethod::SlotSubscribe { commitment })
        }
        _ => Err(RpcFailure::invalid_params(
            "slotSubscribe optional parameter must be a config object",
        )),
    }
}

fn parse_root_subscribe(params: &[Value]) -> Result<ParsedWsMethod, RpcFailure> {
    if params.is_empty() {
        return Ok(ParsedWsMethod::RootSubscribe);
    }
    if params.len() > 1 {
        return Err(RpcFailure::invalid_params(
            "rootSubscribe accepts at most 1 optional config object",
        ));
    }
    match &params[0] {
        Value::Null | Value::Object(_) => Ok(ParsedWsMethod::RootSubscribe),
        _ => Err(RpcFailure::invalid_params(
            "rootSubscribe optional parameter must be a config object",
        )),
    }
}

fn parse_vote_subscribe(params: &[Value]) -> Result<ParsedWsMethod, RpcFailure> {
    if params.is_empty() {
        return Ok(ParsedWsMethod::VoteSubscribe);
    }
    if params.len() > 1 {
        return Err(RpcFailure::invalid_params(
            "voteSubscribe accepts at most 1 optional config object",
        ));
    }
    match &params[0] {
        Value::Null | Value::Object(_) => Ok(ParsedWsMethod::VoteSubscribe),
        _ => Err(RpcFailure::invalid_params(
            "voteSubscribe optional parameter must be a config object",
        )),
    }
}

fn parse_blood_state_subscribe(params: &[Value]) -> Result<ParsedWsMethod, RpcFailure> {
    if params.is_empty() {
        return Ok(ParsedWsMethod::BloodStateSubscribe);
    }
    if params.len() > 1 {
        return Err(RpcFailure::invalid_params(
            "bloodStateSubscribe takes at most 1 optional config object",
        ));
    }
    match &params[0] {
        Value::Null | Value::Object(_) => Ok(ParsedWsMethod::BloodStateSubscribe),
        _ => Err(RpcFailure::invalid_params(
            "bloodStateSubscribe optional parameter must be a config object",
        )),
    }
}

fn parse_blood_spec_subscribe(params: &[Value]) -> Result<ParsedWsMethod, RpcFailure> {
    let is_config = |value: &Value| match value {
        Value::Object(config) => !config.contains_key("mentions"),
        other => other.is_null(),
    };
    let filter = match params {
        [] => LogsFilter::All,
        [config] if is_config(config) => LogsFilter::All,
        [filter] => parse_transaction_filter("bloodSpecSubscribe", filter)?,
        [filter, config] if is_config(config) => parse_transaction_filter("bloodSpecSubscribe", filter)?,
        _ => {
            return Err(RpcFailure::invalid_params(
                "bloodSpecSubscribe takes an optional filter and an optional config object",
            ))
        }
    };
    Ok(ParsedWsMethod::BloodSpecSubscribe(filter))
}

fn parse_unsubscribe_id(method: &str, params: &[Value]) -> Result<u64, RpcFailure> {
    if params.len() != 1 {
        return Err(RpcFailure::invalid_params(format!(
            "{method} requires exactly 1 parameter: [subscriptionId]"
        )));
    }
    params[0].as_u64().ok_or_else(|| {
        RpcFailure::invalid_params(format!(
            "{method} subscriptionId must be an unsigned integer"
        ))
    })
}

fn parse_optional_config<'a>(
    method: &str,
    params: &'a [Value],
) -> Result<Option<&'a Map<String, Value>>, RpcFailure> {
    match params.get(1) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::Object(cfg)) => Ok(Some(cfg)),
        Some(_) => Err(RpcFailure::invalid_params(format!(
            "{method} second parameter must be a config object"
        ))),
    }
}

fn parse_optional_commitment(cfg: &Map<String, Value>) -> Result<Commitment, RpcFailure> {
    match cfg.get("commitment") {
        None | Some(Value::Null) => Ok(Commitment::Confirmed),
        Some(val) => {
            let s = val
                .as_str()
                .ok_or_else(|| RpcFailure::invalid_params("commitment must be a string"))?;
            match s {
                "processed" => Ok(Commitment::Processed),
                "confirmed" => Ok(Commitment::Confirmed),
                "finalized" => Ok(Commitment::Finalized),
                _ => Err(RpcFailure::invalid_params(format!(
                    "unsupported commitment: {s}"
                ))),
            }
        }
    }
}

fn parse_account_form(cfg: &Map<String, Value>) -> Result<AccountForm, RpcFailure> {
    let encoding = match cfg.get("encoding") {
        None | Some(Value::Null) => AccountEncoding::Base64,
        Some(Value::String(s)) => match s.as_str() {
            "base64" => AccountEncoding::Base64,
            "base64+zstd" => AccountEncoding::Base64Zstd,
            "jsonParsed" => AccountEncoding::JsonParsed,
            other => {
                return Err(RpcFailure::invalid_params(format!(
                    "unsupported account encoding: {other}"
                )))
            }
        },
        Some(_) => return Err(RpcFailure::invalid_params("encoding must be a string")),
    };
    let slice = parse_data_slice(cfg).map_err(RpcFailure::invalid_params)?;
    Ok(AccountForm { encoding, slice })
}

fn parse_block_subscribe(params: &[Value]) -> Result<ParsedWsMethod, RpcFailure> {
    if params.is_empty() || params.len() > 2 {
        return Err(RpcFailure::invalid_params(
            "blockSubscribe requires 1 or 2 parameters",
        ));
    }

    let mentions = match &params[0] {
        Value::String(s) if s == "all" => None,
        Value::Object(obj) => {
            if obj.len() != 1 {
                return Err(RpcFailure::invalid_params(
                    "blockSubscribe object filter must contain only mentionsAccountOrProgram",
                ));
            }
            let pk_str = obj
                .get("mentionsAccountOrProgram")
                .and_then(Value::as_str)
                .ok_or_else(|| {
                    RpcFailure::invalid_params(
                        "blockSubscribe filter must be \"all\" or { \"mentionsAccountOrProgram\": \"<pubkey>\" }",
                    )
                })?;
            let pk = decode_pubkey(pk_str).ok_or_else(|| {
                RpcFailure::invalid_params("invalid base58 pubkey in mentionsAccountOrProgram")
            })?;
            Some(pk)
        }
        _ => {
            return Err(RpcFailure::invalid_params(
                "blockSubscribe filter must be \"all\" or { \"mentionsAccountOrProgram\": \"<pubkey>\" }",
            ));
        }
    };

    let mut commitment = Commitment::Confirmed;
    if let Some(cfg) = parse_optional_config("blockSubscribe", params)? {
        commitment = parse_optional_commitment(cfg)?;
        if let Some(v) = cfg.get("showRewards") {
            if !v.is_null() && !v.is_boolean() {
                return Err(RpcFailure::invalid_params("showRewards must be a boolean"));
            }
        }
        if let Some(v) = cfg.get("maxSupportedTransactionVersion") {
            if !v.is_null() && v.as_u64().is_none() {
                return Err(RpcFailure::invalid_params(
                    "maxSupportedTransactionVersion must be an unsigned integer",
                ));
            }
        }
        if let Some(v) = cfg.get("transactionDetails") {
            if !v.is_null() {
                match v.as_str() {
                    Some("full" | "accounts" | "signatures" | "none") => {}
                    _ => {
                        return Err(RpcFailure::invalid_params(
                            "invalid transactionDetails value",
                        ));
                    }
                }
            }
        }
        if let Some(v) = cfg.get("encoding") {
            if !v.is_null() {
                match v.as_str() {
                    Some("json" | "jsonParsed" | "base58" | "base64" | "base64+zstd") => {}
                    _ => {
                        return Err(RpcFailure::invalid_params("invalid block encoding"));
                    }
                }
            }
        }
    }

    Ok(ParsedWsMethod::BlockSubscribe {
        mentions,
        commitment,
    })
}

fn parse_signature_subscribe(params: &[Value]) -> Result<ParsedWsMethod, RpcFailure> {
    if params.is_empty() || params.len() > 2 {
        return Err(RpcFailure::invalid_params(
            "signatureSubscribe requires 1 or 2 parameters",
        ));
    }

    let sig_str = params[0]
        .as_str()
        .ok_or_else(|| RpcFailure::invalid_params("signature must be a base58 string"))?;
    let signature = decode_signature(sig_str)
        .ok_or_else(|| RpcFailure::invalid_params("invalid base58 transaction signature"))?;

    let mut commitment = Commitment::Confirmed;
    if let Some(cfg) = parse_optional_config("signatureSubscribe", params)? {
        commitment = parse_optional_commitment(cfg)?;
        if let Some(v) = cfg.get("enableReceivedNotification") {
            if !v.is_null() && !v.is_boolean() {
                return Err(RpcFailure::invalid_params(
                    "enableReceivedNotification must be a boolean",
                ));
            }
        }
    }

    Ok(ParsedWsMethod::SignatureSubscribe {
        signature,
        commitment,
    })
}

fn parse_account_subscribe(params: &[Value]) -> Result<ParsedWsMethod, RpcFailure> {
    if params.is_empty() || params.len() > 2 {
        return Err(RpcFailure::invalid_params(
            "accountSubscribe requires 1 or 2 parameters",
        ));
    }

    let pk_str = params[0]
        .as_str()
        .ok_or_else(|| RpcFailure::invalid_params("account pubkey must be a base58 string"))?;
    let pubkey = decode_pubkey(pk_str)
        .ok_or_else(|| RpcFailure::invalid_params("invalid base58 account pubkey"))?;

    let (form, commitment) = match parse_optional_config("accountSubscribe", params)? {
        Some(cfg) => (parse_account_form(cfg)?, parse_optional_commitment(cfg)?),
        None => (AccountEncoding::Base64.into(), Commitment::Confirmed),
    };

    Ok(ParsedWsMethod::AccountSubscribe {
        pubkey,
        form,
        commitment,
    })
}

fn parse_logs_subscribe(params: &[Value]) -> Result<ParsedWsMethod, RpcFailure> {
    if params.is_empty() || params.len() > 2 {
        return Err(RpcFailure::invalid_params(
            "logsSubscribe requires 1 or 2 parameters",
        ));
    }

    let filter = parse_transaction_filter("logsSubscribe", &params[0])?;
    let commitment = match parse_optional_config("logsSubscribe", params)? {
        Some(cfg) => parse_optional_commitment(cfg)?,
        None => Commitment::Confirmed,
    };

    Ok(ParsedWsMethod::LogsSubscribe { filter, commitment })
}

/// Which transactions somebody wants to hear of.
fn parse_transaction_filter(method: &str, filter: &Value) -> Result<LogsFilter, RpcFailure> {
    let refuse = |what: &str| Err(RpcFailure::invalid_params(format!("{method} {what}")));
    let mentions = match filter {
        Value::String(text) if text == "all" => return Ok(LogsFilter::All),
        Value::String(text) if text == "allWithVotes" => return Ok(LogsFilter::AllWithVotes),
        Value::Object(filter) if filter.len() == 1 => filter.get("mentions").and_then(Value::as_array),
        _ => None,
    };
    let Some(mentions) = mentions else {
        return refuse(
            "filter must be \"all\", \"allWithVotes\", or { \"mentions\": [\"<pubkey>\"] }",
        );
    };
    let [mention] = &mentions[..] else {
        return refuse("mentions array must contain exactly 1 pubkey");
    };
    match mention.as_str().and_then(decode_pubkey) {
        Some(key) => Ok(LogsFilter::Mentions(key)),
        None => refuse("mentions pubkey must be a base58 address"),
    }
}

fn parse_program_subscribe(params: &[Value]) -> Result<ParsedWsMethod, RpcFailure> {
    if params.is_empty() || params.len() > 2 {
        return Err(RpcFailure::invalid_params(
            "programSubscribe requires 1 or 2 parameters",
        ));
    }

    let prog_str = params[0]
        .as_str()
        .ok_or_else(|| RpcFailure::invalid_params("programId must be a base58 string"))?;
    let program_id = decode_pubkey(prog_str)
        .ok_or_else(|| RpcFailure::invalid_params("invalid base58 programId"))?;

    let mut form = AccountEncoding::Base64.into();
    let mut commitment = Commitment::Confirmed;
    let mut data_size: Option<usize> = None;
    let mut memcmp: Vec<MemcmpFilter> = Vec::new();

    if let Some(cfg) = parse_optional_config("programSubscribe", params)? {
        commitment = parse_optional_commitment(cfg)?;
        form = parse_account_form(cfg)?;

        if let Some(filters_val) = cfg.get("filters") {
            if !filters_val.is_null() {
                let filters_arr = filters_val.as_array().ok_or_else(|| {
                    RpcFailure::invalid_params("programSubscribe filters must be an array")
                })?;
                if filters_arr.len() > MAX_PROGRAM_FILTERS {
                    return Err(RpcFailure::invalid_params(format!(
                        "programSubscribe supports at most {MAX_PROGRAM_FILTERS} filters"
                    )));
                }

                for item in filters_arr {
                    let fobj = item.as_object().ok_or_else(|| {
                        RpcFailure::invalid_params("each programSubscribe filter must be an object")
                    })?;
                    if fobj.len() != 1 {
                        return Err(RpcFailure::invalid_params(
                            "each filter object must specify exactly one of dataSize or memcmp",
                        ));
                    }

                    if let Some(ds_val) = fobj.get("dataSize") {
                        let size_u64 = ds_val.as_u64().ok_or_else(|| {
                            RpcFailure::invalid_params("dataSize must be an unsigned integer")
                        })?;
                        let size = usize::try_from(size_u64).map_err(|_| {
                            RpcFailure::invalid_params("dataSize overflows platform usize")
                        })?;
                        if let Some(prev) = data_size {
                            if prev != size {
                                return Err(RpcFailure::invalid_params(
                                    "conflicting dataSize filters in programSubscribe",
                                ));
                            }
                        }
                        data_size = Some(size);
                    } else if let Some(mc_val) = fobj.get("memcmp") {
                        let mc = parse_memcmp_filter(mc_val)?;
                        memcmp.push(mc);
                    } else {
                        return Err(RpcFailure::invalid_params(
                            "unsupported programSubscribe filter; expected dataSize or memcmp",
                        ));
                    }
                }
            }
        }
    }

    Ok(ParsedWsMethod::ProgramSubscribe {
        program_id,
        filter: ProgramSubFilter {
            form,
            data_size,
            memcmp,
        },
        commitment,
    })
}

fn parse_memcmp_filter(val: &Value) -> Result<MemcmpFilter, RpcFailure> {
    let obj = val
        .as_object()
        .ok_or_else(|| RpcFailure::invalid_params("memcmp filter must be an object"))?;

    for key in obj.keys() {
        if !matches!(key.as_str(), "offset" | "bytes" | "encoding") {
            return Err(RpcFailure::invalid_params(format!(
                "unknown field in memcmp filter: {key}"
            )));
        }
    }

    let offset_u64 = obj
        .get("offset")
        .and_then(Value::as_u64)
        .ok_or_else(|| RpcFailure::invalid_params("memcmp.offset must be an unsigned integer"))?;
    let offset = usize::try_from(offset_u64)
        .map_err(|_| RpcFailure::invalid_params("memcmp.offset overflows platform usize"))?;

    let bytes_str = obj
        .get("bytes")
        .and_then(Value::as_str)
        .ok_or_else(|| RpcFailure::invalid_params("memcmp.bytes must be a string"))?;
    if bytes_str.len() > MAX_MEMCMP_ENCODED_LEN {
        return Err(RpcFailure::invalid_params(format!(
            "memcmp.bytes exceeds maximum encoded length for {MAX_MEMCMP_BYTES} bytes"
        )));
    }

    let encoding = match obj.get("encoding") {
        None | Some(Value::Null) => "base58",
        Some(Value::String(s)) => s.as_str(),
        Some(_) => {
            return Err(RpcFailure::invalid_params(
                "memcmp.encoding must be \"base58\" or \"base64\"",
            ));
        }
    };

    let bytes = match encoding {
        "base58" => bs58::decode(bytes_str)
            .into_vec()
            .map_err(|_| RpcFailure::invalid_params("invalid base58 in memcmp.bytes"))?,
        "base64" => base64::engine::general_purpose::STANDARD
            .decode(bytes_str)
            .map_err(|_| RpcFailure::invalid_params("invalid base64 in memcmp.bytes"))?,
        other => {
            return Err(RpcFailure::invalid_params(format!(
                "unsupported memcmp.encoding: {other}"
            )));
        }
    };

    if bytes.len() > MAX_MEMCMP_BYTES {
        return Err(RpcFailure::invalid_params(format!(
            "memcmp.bytes decoded length {} exceeds maximum of {MAX_MEMCMP_BYTES} bytes",
            bytes.len()
        )));
    }

    Ok(MemcmpFilter { offset, bytes })
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use crate::rpc::exact::tests::complete_snapshot;
    use crate::events::{
        EarlyTxEvent, LiveAccountChange, LiveBlockEvent, LiveTxEvent, MAX_SUBS_PER_CLIENT,
    };
    use crate::jito::{JitoConfig, JitoRelay};
    use crate::patience::LONG;
    use crate::schedule::ScheduleManager;
    use crate::types::{
        encode_pubkey, encode_signature, StoredAccount, StoredBlock, StoredTx,
        SPL_TOKEN_PROGRAM_ID, SYSTEM_PROGRAM_ID,
    };
    use axum::routing::get;
    use axum::Router;
    use std::net::{Ipv4Addr, SocketAddr};
    use tempfile::tempdir;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::{TcpListener, TcpStream};

    fn make_test_rpc(db: &Arc<StateDb>, hub: &Arc<SubscriptionHub>) -> Arc<RpcEngine> {
        let jito = Arc::new(JitoRelay::new(JitoConfig::default()).unwrap());
        let schedule = Arc::new(ScheduleManager::new());
        Arc::new(
            RpcEngine::new(
                Arc::clone(db),
                jito,
                schedule,
                String::new(),
                String::new(),
            )
            .with_hub(Arc::clone(hub)),
        )
    }

    // -----------------------------------------------------------------------
    // Minimal RFC 6455 WebSocket Test Client (zero extra dev-dependencies)
    // -----------------------------------------------------------------------

    pub(crate) struct RawWsClient {
        stream: TcpStream,
    }

    impl RawWsClient {
        async fn connect(addr: SocketAddr, path: &str) -> Self {
            Self::connect_with(addr, path, "").await.expect("expected 101 Switching Protocols")
        }

        /// With more headers, each with its line end. Gives the first line of the answer if there is no socket.
        pub(crate) async fn connect_with(addr: SocketAddr, path: &str, headers: &str) -> Result<Self, String> {
            let mut stream = TcpStream::connect(addr).await.expect("tcp connect");
            let req = format!(
                "GET {path} HTTP/1.1\r\n\
                 Host: {addr}\r\n\
                 {headers}\
                 Upgrade: websocket\r\n\
                 Connection: Upgrade\r\n\
                 Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\
                 Sec-WebSocket-Version: 13\r\n\
                 \r\n"
            );
            stream.write_all(req.as_bytes()).await.expect("write upgrade");
            stream.flush().await.expect("flush upgrade");

            let mut resp = Vec::with_capacity(256);
            let mut byte = [0u8; 1];
            loop {
                stream.read_exact(&mut byte).await.expect("read upgrade hdr");
                resp.push(byte[0]);
                if resp.ends_with(b"\r\n\r\n") {
                    break;
                }
                assert!(resp.len() < 4096, "oversized HTTP upgrade response");
            }
            let hdr = String::from_utf8(resp).expect("utf8 headers");
            if hdr.starts_with("HTTP/1.1 101") {
                Ok(Self { stream })
            } else {
                Err(hdr.lines().next().unwrap_or_default().to_string())
            }
        }

        pub(crate) async fn send_frame(&mut self, opcode: u8, payload: &[u8]) {
            let mask: [u8; 4] = [0x37, 0xfa, 0x21, 0x3d];
            let mut frame = Vec::with_capacity(14 + payload.len());
            frame.push(0x80 | (opcode & 0x0f));
            if payload.len() < 126 {
                frame.push(0x80 | (payload.len() as u8));
            } else if payload.len() <= u16::MAX as usize {
                frame.push(0x80 | 126);
                frame.extend_from_slice(&(payload.len() as u16).to_be_bytes());
            } else {
                frame.push(0x80 | 127);
                frame.extend_from_slice(&(payload.len() as u64).to_be_bytes());
            }
            frame.extend_from_slice(&mask);
            for (i, b) in payload.iter().enumerate() {
                frame.push(b ^ mask[i % 4]);
            }
            self.stream.write_all(&frame).await.expect("write ws frame");
            self.stream.flush().await.expect("flush ws frame");
        }

        pub(crate) async fn send_text(&mut self, text: &str) {
            self.send_frame(0x1, text.as_bytes()).await;
        }

        async fn send_close(&mut self) {
            self.send_frame(0x8, &1000u16.to_be_bytes()).await;
        }

        pub(crate) async fn recv_frame(&mut self) -> Option<(u8, Vec<u8>)> {
            let mut hdr = [0u8; 2];
            if self.stream.read_exact(&mut hdr).await.is_err() {
                return None;
            }
            let opcode = hdr[0] & 0x0f;
            let masked = (hdr[1] & 0x80) != 0;
            let len7 = hdr[1] & 0x7f;
            let payload_len: usize = match len7 {
                0..=125 => len7 as usize,
                126 => {
                    let mut b = [0u8; 2];
                    self.stream.read_exact(&mut b).await.ok()?;
                    u16::from_be_bytes(b) as usize
                }
                127 => {
                    let mut b = [0u8; 8];
                    self.stream.read_exact(&mut b).await.ok()?;
                    u64::from_be_bytes(b) as usize
                }
                _ => unreachable!(),
            };
            let mask_key = if masked {
                let mut m = [0u8; 4];
                self.stream.read_exact(&mut m).await.ok()?;
                Some(m)
            } else {
                None
            };
            let mut payload = vec![0u8; payload_len];
            self.stream.read_exact(&mut payload).await.ok()?;
            if let Some(m) = mask_key {
                for (i, b) in payload.iter_mut().enumerate() {
                    *b ^= m[i % 4];
                }
            }
            Some((opcode, payload))
        }

        pub(crate) async fn recv_json(&mut self) -> Value {
            tokio::time::timeout(LONG, async {
                loop {
                    let (opcode, payload) = self
                        .recv_frame()
                        .await
                        .expect("expected websocket frame before EOF");
                    match opcode {
                        0x1 => {
                            let text = String::from_utf8(payload).expect("utf8 text frame");
                            return serde_json::from_str(&text).expect("valid JSON frame");
                        }
                        0x9 => {
                            // Reply to server Ping with masked Pong.
                            self.send_frame(0xA, &payload).await;
                        }
                        0xA => {}
                        other => panic!("unexpected opcode {other} waiting for text frame"),
                    }
                }
            })
            .await
            .expect("timed out waiting for websocket JSON frame")
        }
    }

    // -----------------------------------------------------------------------
    // Parameter Parsing Unit Tests (All 12 Methods + Edge Cases)
    // -----------------------------------------------------------------------

    #[test]
    fn parse_all_12_methods_valid_inputs() {
        let pk_a = [0x11u8; 32];
        let pk_a_str = encode_pubkey(&pk_a);
        let prog_str = encode_pubkey(&SPL_TOKEN_PROGRAM_ID);
        let mut sig_bytes = [0u8; 64];
        sig_bytes[0] = 9;
        sig_bytes[63] = 42;
        let sig_str = encode_signature(&sig_bytes);

        // 1 & 2. slotSubscribe / slotUnsubscribe
        let told = |commitment| ParsedWsMethod::SlotSubscribe { commitment };
        for params in [vec![], vec![Value::Null], vec![json!({})], vec![json!({ "commitment": "processed" })]] {
            assert_eq!(parse_ws_method("slotSubscribe", &params).unwrap(), told(Commitment::Processed));
        }
        for wish in ["confirmed", "finalized"] {
            let is_told = parse_ws_method("slotSubscribe", &[json!({ "commitment": wish })]).unwrap();
            assert_ne!(is_told, told(Commitment::Processed), "{wish}");
        }
        assert_eq!(
            parse_ws_method("slotUnsubscribe", &[json!(7)]).unwrap(),
            ParsedWsMethod::SlotUnsubscribe(7)
        );

        // 3 & 4. blockSubscribe ("all" and mentionsAccountOrProgram) / blockUnsubscribe
        assert_eq!(
            parse_ws_method("blockSubscribe", &[json!("all")]).unwrap(),
            ParsedWsMethod::BlockSubscribe {
                mentions: None,
                commitment: Commitment::Confirmed,
            }
        );
        assert_eq!(
            parse_ws_method(
                "blockSubscribe",
                &[
                    json!({ "mentionsAccountOrProgram": pk_a_str }),
                    json!({ "commitment": "confirmed", "encoding": "json", "transactionDetails": "signatures", "showRewards": false, "maxSupportedTransactionVersion": 0 }),
                ],
            )
            .unwrap(),
            ParsedWsMethod::BlockSubscribe {
                mentions: Some(pk_a),
                commitment: Commitment::Confirmed,
            }
        );
        assert_eq!(
            parse_ws_method("blockUnsubscribe", &[json!(12)]).unwrap(),
            ParsedWsMethod::BlockUnsubscribe(12)
        );

        // 5 & 6. signatureSubscribe / signatureUnsubscribe
        assert_eq!(
            parse_ws_method(
                "signatureSubscribe",
                &[json!(sig_str), json!({ "commitment": "finalized", "enableReceivedNotification": true })]
            )
            .unwrap(),
            ParsedWsMethod::SignatureSubscribe {
                signature: sig_bytes,
                commitment: Commitment::Finalized,
            }
        );
        assert_eq!(
            parse_ws_method("signatureUnsubscribe", &[json!(99)]).unwrap(),
            ParsedWsMethod::SignatureUnsubscribe(99)
        );

        // 7 & 8. accountSubscribe (default base64, base64+zstd, jsonParsed) / accountUnsubscribe
        assert_eq!(
            parse_ws_method("accountSubscribe", &[json!(pk_a_str)]).unwrap(),
            ParsedWsMethod::AccountSubscribe {
                pubkey: pk_a,
                form: AccountEncoding::Base64.into(),
                commitment: Commitment::Confirmed,
            }
        );
        assert_eq!(
            parse_ws_method(
                "accountSubscribe",
                &[json!(pk_a_str), json!({ "encoding": "base64+zstd", "commitment": "processed" })]
            )
            .unwrap(),
            ParsedWsMethod::AccountSubscribe {
                pubkey: pk_a,
                form: AccountEncoding::Base64Zstd.into(),
                commitment: Commitment::Processed,
            }
        );
        assert_eq!(
            parse_ws_method(
                "accountSubscribe",
                &[json!(pk_a_str), json!({ "encoding": "jsonParsed" })]
            )
            .unwrap(),
            ParsedWsMethod::AccountSubscribe {
                pubkey: pk_a,
                form: AccountEncoding::JsonParsed.into(),
                commitment: Commitment::Confirmed,
            }
        );
        let config = json!({ "encoding": "base64", "dataSlice": { "offset": 1 } });
        let half_a_slice = parse_ws_method("accountSubscribe", &[json!(pk_a_str), config]);
        assert_eq!(half_a_slice.unwrap_err().code, RPC_ERR_INVALID_PARAMS);
        assert_eq!(
            parse_ws_method("accountUnsubscribe", &[json!(3)]).unwrap(),
            ParsedWsMethod::AccountUnsubscribe(3)
        );

        // 9 & 10. logsSubscribe (all, allWithVotes, mentions) / logsUnsubscribe
        assert_eq!(
            parse_ws_method("logsSubscribe", &[json!("all")]).unwrap(),
            ParsedWsMethod::LogsSubscribe {
                filter: LogsFilter::All,
                commitment: Commitment::Confirmed,
            }
        );
        assert_eq!(
            parse_ws_method(
                "logsSubscribe",
                &[json!("allWithVotes"), json!({ "commitment": "processed" })]
            )
            .unwrap(),
            ParsedWsMethod::LogsSubscribe {
                filter: LogsFilter::AllWithVotes,
                commitment: Commitment::Processed,
            }
        );
        assert_eq!(
            parse_ws_method(
                "logsSubscribe",
                &[json!({ "mentions": [pk_a_str] })]
            )
            .unwrap(),
            ParsedWsMethod::LogsSubscribe {
                filter: LogsFilter::Mentions(pk_a),
                commitment: Commitment::Confirmed,
            }
        );
        assert_eq!(
            parse_ws_method("logsUnsubscribe", &[json!(4)]).unwrap(),
            ParsedWsMethod::LogsUnsubscribe(4)
        );

        // 11 & 12. programSubscribe (dataSize + base58 memcmp + base64 memcmp) / programUnsubscribe
        let raw_b58_bytes = vec![0xDE, 0xAD, 0xBE, 0xEF];
        let b58_encoded = bs58::encode(&raw_b58_bytes).into_string();
        let raw_b64_bytes = vec![1, 2, 3, 4, 5, 6];
        let b64_encoded = base64::engine::general_purpose::STANDARD.encode(&raw_b64_bytes);

        let parsed_prog = parse_ws_method(
            "programSubscribe",
            &[
                json!(prog_str),
                json!({
                    "encoding": "base64+zstd",
                    "commitment": "confirmed",
                    "filters": [
                        { "dataSize": 165 },
                        { "memcmp": { "offset": 32, "bytes": b58_encoded } },
                        { "memcmp": { "offset": 64, "bytes": b64_encoded, "encoding": "base64" } }
                    ]
                }),
            ],
        )
        .unwrap();

        assert_eq!(
            parsed_prog,
            ParsedWsMethod::ProgramSubscribe {
                program_id: SPL_TOKEN_PROGRAM_ID,
                filter: ProgramSubFilter {
                    form: AccountEncoding::Base64Zstd.into(),
                    data_size: Some(165),
                    memcmp: vec![
                        MemcmpFilter {
                            offset: 32,
                            bytes: raw_b58_bytes,
                        },
                        MemcmpFilter {
                            offset: 64,
                            bytes: raw_b64_bytes,
                        },
                    ],
                },
                commitment: Commitment::Confirmed,
            }
        );
        assert_eq!(
            parse_ws_method("programUnsubscribe", &[json!(5)]).unwrap(),
            ParsedWsMethod::ProgramUnsubscribe(5)
        );

        // 13 & 14. bloodStateSubscribe / bloodStateUnsubscribe
        assert_eq!(
            parse_ws_method("bloodStateSubscribe", &[]).unwrap(),
            ParsedWsMethod::BloodStateSubscribe
        );
        assert_eq!(
            parse_ws_method("bloodStateUnsubscribe", &[json!(42)]).unwrap(),
            ParsedWsMethod::BloodStateUnsubscribe(42)
        );
    }

    #[test]
    fn blood_spec_subscribe_takes_the_same_filters_as_logs_subscribe() {
        let key = [7; 32];
        let mentions = json!({ "mentions": [encode_pubkey(&key)] });
        let config = json!({ "commitment": "processed" });
        let parse = |params: &[Value]| parse_ws_method("bloodSpecSubscribe", params);
        for (params, filter) in [
            (vec![], LogsFilter::All),
            (vec![Value::Null], LogsFilter::All),
            (vec![config.clone()], LogsFilter::All),
            (vec![json!("all"), config.clone()], LogsFilter::All),
            (vec![json!("allWithVotes")], LogsFilter::AllWithVotes),
            (vec![mentions.clone()], LogsFilter::Mentions(key)),
            (vec![mentions.clone(), config.clone()], LogsFilter::Mentions(key)),
        ] {
            assert_eq!(parse(&params).unwrap(), ParsedWsMethod::BloodSpecSubscribe(filter), "{params:?}");
        }
        for params in [
            vec![json!("some")],
            vec![json!({ "mentions": [] })],
            vec![json!({ "mentions": ["not an address"] })],
            vec![mentions.clone(), json!("all")],
            vec![config.clone(), config.clone(), config.clone()],
        ] {
            assert_eq!(parse(&params).unwrap_err().code, RPC_ERR_INVALID_PARAMS, "{params:?}");
        }
    }

    #[test]
    fn parse_rejects_invalid_params_and_dos_limits() {
        let valid_pk = encode_pubkey(&SPL_TOKEN_PROGRAM_ID);

        // Unknown method -> -32601
        assert_eq!(
            parse_ws_method("unknownBogusSubscribe", &[]).unwrap_err().code,
            RPC_ERR_METHOD_NOT_FOUND
        );

        // slotSubscribe with extra param -> -32602
        assert_eq!(
            parse_ws_method("slotSubscribe", &[json!(1)]).unwrap_err().code,
            RPC_ERR_INVALID_PARAMS
        );

        // Unsubscribe invalid sub IDs -> -32602
        assert_eq!(
            parse_ws_method("slotUnsubscribe", &[]).unwrap_err().code,
            RPC_ERR_INVALID_PARAMS
        );
        assert_eq!(
            parse_ws_method("accountUnsubscribe", &[json!(-1)]).unwrap_err().code,
            RPC_ERR_INVALID_PARAMS
        );
        assert_eq!(
            parse_ws_method("logsUnsubscribe", &[json!("42")]).unwrap_err().code,
            RPC_ERR_INVALID_PARAMS
        );

        // blockSubscribe invalid filter
        assert_eq!(
            parse_ws_method("blockSubscribe", &[json!("invalid")]).unwrap_err().code,
            RPC_ERR_INVALID_PARAMS
        );
        assert_eq!(
            parse_ws_method(
                "blockSubscribe",
                &[json!({ "mentionsAccountOrProgram": "not-a-pubkey" })]
            )
            .unwrap_err()
            .code,
            RPC_ERR_INVALID_PARAMS
        );

        // signatureSubscribe invalid signature
        assert_eq!(
            parse_ws_method("signatureSubscribe", &[json!("short")]).unwrap_err().code,
            RPC_ERR_INVALID_PARAMS
        );

        // accountSubscribe invalid encoding and commitment
        assert_eq!(
            parse_ws_method(
                "accountSubscribe",
                &[json!(valid_pk), json!({ "encoding": "xml" })]
            )
            .unwrap_err()
            .code,
            RPC_ERR_INVALID_PARAMS
        );
        assert_eq!(
            parse_ws_method(
                "accountSubscribe",
                &[json!(valid_pk), json!({ "commitment": "instant" })]
            )
            .unwrap_err()
            .code,
            RPC_ERR_INVALID_PARAMS
        );

        // logsSubscribe mentions must have exactly 1 valid pubkey
        assert_eq!(
            parse_ws_method("logsSubscribe", &[json!({ "mentions": [] })])
                .unwrap_err()
                .code,
            RPC_ERR_INVALID_PARAMS
        );
        assert_eq!(
            parse_ws_method(
                "logsSubscribe",
                &[json!({ "mentions": [valid_pk, valid_pk] })]
            )
            .unwrap_err()
            .code,
            RPC_ERR_INVALID_PARAMS
        );

        // programSubscribe: >8 filters rejected
        let nine_filters: Vec<Value> = (0..9)
            .map(|i| json!({ "memcmp": { "offset": i, "bytes": "1" } }))
            .collect();
        assert_eq!(
            parse_ws_method(
                "programSubscribe",
                &[json!(valid_pk), json!({ "filters": nine_filters })]
            )
            .unwrap_err()
            .code,
            RPC_ERR_INVALID_PARAMS
        );

        // programSubscribe: >128 decoded bytes in memcmp rejected (base64 & base58)
        let too_big_b64 = base64::engine::general_purpose::STANDARD.encode(vec![0xABu8; 129]);
        assert_eq!(
            parse_ws_method(
                "programSubscribe",
                &[
                    json!(valid_pk),
                    json!({ "filters": [{ "memcmp": { "offset": 0, "bytes": too_big_b64, "encoding": "base64" } }] })
                ]
            )
            .unwrap_err()
            .code,
            RPC_ERR_INVALID_PARAMS
        );

        let too_big_b58 = bs58::encode(vec![0x01u8; 129]).into_string();
        assert_eq!(
            parse_ws_method(
                "programSubscribe",
                &[
                    json!(valid_pk),
                    json!({ "filters": [{ "memcmp": { "offset": 0, "bytes": too_big_b58, "encoding": "base58" } }] })
                ]
            )
            .unwrap_err()
            .code,
            RPC_ERR_INVALID_PARAMS
        );

        // programSubscribe: exact 128 bytes is allowed
        let exact_128_b64 = base64::engine::general_purpose::STANDARD.encode(vec![0x55u8; 128]);
        assert!(parse_ws_method(
            "programSubscribe",
            &[
                json!(valid_pk),
                json!({ "filters": [{ "memcmp": { "offset": 0, "bytes": exact_128_b64, "encoding": "base64" } }] })
            ]
        )
        .is_ok());

        // programSubscribe: invalid base64 / invalid memcmp encoding / conflicting dataSize
        assert_eq!(
            parse_ws_method(
                "programSubscribe",
                &[
                    json!(valid_pk),
                    json!({ "filters": [{ "memcmp": { "offset": 0, "bytes": "!!!not-b64!!!", "encoding": "base64" } }] })
                ]
            )
            .unwrap_err()
            .code,
            RPC_ERR_INVALID_PARAMS
        );
        assert_eq!(
            parse_ws_method(
                "programSubscribe",
                &[
                    json!(valid_pk),
                    json!({ "filters": [{ "memcmp": { "offset": 0, "bytes": "11", "encoding": "hex" } }] })
                ]
            )
            .unwrap_err()
            .code,
            RPC_ERR_INVALID_PARAMS
        );
        assert_eq!(
            parse_ws_method(
                "programSubscribe",
                &[
                    json!(valid_pk),
                    json!({ "filters": [{ "dataSize": 165 }, { "dataSize": 82 }] })
                ]
            )
            .unwrap_err()
            .code,
            RPC_ERR_INVALID_PARAMS
        );
    }

    // -----------------------------------------------------------------------
    // Live End-to-End WebSocket Upgrade + Subscribe + Notification + Unsubscribe
    // -----------------------------------------------------------------------

    #[tokio::test]
    async fn live_ws_upgrade_subscribe_notifications_batch_and_unsubscribe() {
        let dir = tempdir().unwrap();
        let db = Arc::new(StateDb::open(dir.path(), 32).unwrap());
        let hub = Arc::new(SubscriptionHub::new());

        // Seed one already-confirmed transaction in StateDb to verify immediate
        // `signatureSubscribe` reply + immediate `signatureNotification` delivery.
        let mut confirmed_sig = [0u8; 64];
        confirmed_sig[0] = 0xAA;
        confirmed_sig[63] = 0x55;
        let confirmed_sig_b58 = encode_signature(&confirmed_sig);
        let payer = [0x22u8; 32];

        db.put_block_and_txs(
            &StoredBlock {
                slot: 321_000_000,
                blockhash: encode_pubkey(&[0x77u8; 32]),
                parent_slot: 320_999_999,
                block_time: 1_760_000_000,
                tx_count: 1,
                signatures: vec![confirmed_sig_b58.clone()],
            },
            &[StoredTx {
                signature: confirmed_sig,
                slot: 321_000_000,
                tx_index: 0,
                block_time: 1_760_000_000,
                fee: 5_000,
                err: None,
                exec_verified: true,
                signers: vec![payer],
                writable: vec![payer],
                programs: vec![SYSTEM_PROGRAM_ID],
                raw: vec![1, 2, 3],
            }],
        )
        .unwrap();

        let rpc = make_test_rpc(&db, &hub);
        let hub_for_route = Arc::clone(&hub);
        let db_for_route = Arc::clone(&db);
        let rpc_for_route = Arc::clone(&rpc);
        let app = Router::new().route(
            "/ws",
            get(move |ws: WebSocketUpgrade| {
                handle_ws_upgrade(
                    ws,
                    Arc::clone(&hub_for_route),
                    Arc::clone(&db_for_route),
                    Arc::clone(&rpc_for_route),
                    Allowance::unlimited(Ipv4Addr::LOCALHOST.into()),
                )
            }),
        );

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

        let mut client = RawWsClient::connect(addr, "/ws").await;

        // 1. slotSubscribe + slotUnsubscribe
        client
            .send_text(&json!({ "jsonrpc": "2.0", "id": 1, "method": "slotSubscribe" }).to_string())
            .await;
        let r1 = client.recv_json().await;
        assert_eq!(r1["id"], 1);
        let slot_sub_id = r1["result"].as_u64().expect("numeric slot sub id");

        client
            .send_text(
                &json!({ "jsonrpc": "2.0", "id": 2, "method": "slotUnsubscribe", "params": [slot_sub_id] })
                    .to_string(),
            )
            .await;
        let r2 = client.recv_json().await;
        assert_eq!(r2["id"], 2);
        assert_eq!(r2["result"], true);

        // Second unsubscribe on same ID returns false
        client
            .send_text(
                &json!({ "jsonrpc": "2.0", "id": 3, "method": "slotUnsubscribe", "params": [slot_sub_id] })
                    .to_string(),
            )
            .await;
        let r3 = client.recv_json().await;
        assert_eq!(r3["result"], false);

        // 2. signatureSubscribe for ALREADY-CONFIRMED tx in StateDb:
        //    Must send JSON-RPC reply first, then immediately send signatureNotification!
        client
            .send_text(
                &json!({
                    "jsonrpc": "2.0",
                    "id": "sig-hit",
                    "method": "signatureSubscribe",
                    "params": [confirmed_sig_b58, { "commitment": "confirmed" }]
                })
                .to_string(),
            )
            .await;
        let sig_reply = client.recv_json().await;
        assert_eq!(sig_reply["id"], "sig-hit");
        let sig_sub_id = sig_reply["result"].as_u64().expect("numeric sig sub id");

        let sig_notif = client.recv_json().await;
        assert_eq!(sig_notif["jsonrpc"], "2.0");
        assert_eq!(sig_notif["method"], "signatureNotification");
        assert_eq!(sig_notif["params"]["subscription"], sig_sub_id);
        assert_eq!(sig_notif["params"]["result"]["context"]["slot"], 321_000_000);
        assert!(sig_notif["params"]["result"]["value"]["err"].is_null());

        // No lingering subscription was registered in hub for the already-confirmed hit.
        client
            .send_text(
                &json!({
                    "jsonrpc": "2.0",
                    "id": "sig-unsub-hit",
                    "method": "signatureUnsubscribe",
                    "params": [sig_sub_id]
                })
                .to_string(),
            )
            .await;
        assert_eq!(client.recv_json().await["result"], false);

        // 3. Batch JSON-RPC request covering accountSubscribe, logsSubscribe,
        //    programSubscribe, blockSubscribe, and an error element in one batch.
        let payer_b58 = encode_pubkey(&payer);
        let spl_b58 = encode_pubkey(&SPL_TOKEN_PROGRAM_ID);
        let batch_req = json!([
            { "jsonrpc": "2.0", "id": 10, "method": "accountSubscribe", "params": [payer_b58, { "encoding": "jsonParsed" }] },
            { "jsonrpc": "2.0", "id": 11, "method": "logsSubscribe", "params": [{ "mentions": [payer_b58] }] },
            { "jsonrpc": "2.0", "id": 12, "method": "programSubscribe", "params": [spl_b58, { "encoding": "base64", "filters": [{ "dataSize": 165 }] }] },
            { "jsonrpc": "2.0", "id": 13, "method": "blockSubscribe", "params": ["all"] },
            { "jsonrpc": "2.0", "id": 14, "method": "unknownSubscribe", "params": [] }
        ]);
        client.send_text(&batch_req.to_string()).await;
        let batch_resp = client.recv_json().await;
        let arr = batch_resp.as_array().expect("batch array response");
        assert_eq!(arr.len(), 5);
        let acc_sub = arr[0]["result"].as_u64().unwrap();
        let logs_sub = arr[1]["result"].as_u64().unwrap();
        let prog_sub = arr[2]["result"].as_u64().unwrap();
        let blk_sub = arr[3]["result"].as_u64().unwrap();
        assert_eq!(arr[4]["error"]["code"], RPC_ERR_METHOD_NOT_FOUND);

        // Unsubscribe all 4 via batch
        let unsub_batch = json!([
            { "jsonrpc": "2.0", "id": 20, "method": "accountUnsubscribe", "params": [acc_sub] },
            { "jsonrpc": "2.0", "id": 21, "method": "logsUnsubscribe", "params": [logs_sub] },
            { "jsonrpc": "2.0", "id": 22, "method": "programUnsubscribe", "params": [prog_sub] },
            { "jsonrpc": "2.0", "id": 23, "method": "blockUnsubscribe", "params": [blk_sub] }
        ]);
        client.send_text(&unsub_batch.to_string()).await;
        let unsub_resp = client.recv_json().await;
        for entry in unsub_resp.as_array().unwrap() {
            assert_eq!(entry["result"], true);
        }

        // 4. Strict JSON-RPC error codes: -32700 parse error, -32600 empty batch / >16 batch
        client.send_text("{not-valid-json").await;
        assert_eq!(client.recv_json().await["error"]["code"], RPC_ERR_PARSE);

        client.send_text("[]").await;
        assert_eq!(
            client.recv_json().await["error"]["code"],
            RPC_ERR_INVALID_REQUEST
        );

        let too_large_batch: Vec<Value> = (0..17)
            .map(|i| json!({ "jsonrpc": "2.0", "id": i, "method": "slotSubscribe" }))
            .collect();
        client
            .send_text(&Value::Array(too_large_batch).to_string())
            .await;
        assert_eq!(
            client.recv_json().await["error"]["code"],
            RPC_ERR_INVALID_REQUEST
        );

        client.send_close().await;

        // Wait briefly for RAII ClientGuard cleanup and verify zero leaked clients/subs.
        tokio::time::timeout(LONG, async {
            loop {
                let st = hub.stats();
                if st.clients == 0 && st.subscriptions == 0 {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("hub should unregister client and drop all subs on disconnect");

        server.abort();
    }

    #[tokio::test]
    async fn live_ws_delivers_hub_publish_block_notifications_and_enforces_limits() {
        let dir = tempdir().unwrap();
        let db = Arc::new(StateDb::open(dir.path(), 32).unwrap());
        let hub = Arc::new(SubscriptionHub::new());

        let rpc = make_test_rpc(&db, &hub);
        let hub_for_route = Arc::clone(&hub);
        let db_for_route = Arc::clone(&db);
        let rpc_for_route = Arc::clone(&rpc);
        let app = Router::new().route(
            "/ws",
            get(move |ws: WebSocketUpgrade| {
                handle_ws_upgrade(
                    ws,
                    Arc::clone(&hub_for_route),
                    Arc::clone(&db_for_route),
                    Arc::clone(&rpc_for_route),
                    Allowance::unlimited(Ipv4Addr::LOCALHOST.into()),
                )
            }),
        );

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

        let mut client = RawWsClient::connect(addr, "/ws").await;

        let acct_pk = [0x44u8; 32];
        let acct_pk_b58 = encode_pubkey(&acct_pk);
        let spl_b58 = encode_pubkey(&SPL_TOKEN_PROGRAM_ID);
        let mut pending_sig = [0u8; 64];
        pending_sig[0] = 0x99;
        pending_sig[63] = 0x11;
        let pending_sig_b58 = encode_signature(&pending_sig);

        // Subscribe to slot, account, logs (mentions), program (dataSize + memcmp), and pending signature.
        let memcmp_tag = bs58::encode(&[0xCA, 0xFE]).into_string();
        let batch = json!([
            { "jsonrpc": "2.0", "id": 1, "method": "slotSubscribe" },
            { "jsonrpc": "2.0", "id": 2, "method": "accountSubscribe", "params": [acct_pk_b58, { "encoding": "base64" }] },
            { "jsonrpc": "2.0", "id": 3, "method": "logsSubscribe", "params": [{ "mentions": [acct_pk_b58] }] },
            { "jsonrpc": "2.0", "id": 4, "method": "programSubscribe", "params": [spl_b58, { "encoding": "base64", "filters": [{ "dataSize": 4 }, { "memcmp": { "offset": 1, "bytes": memcmp_tag } }] }] },
            { "jsonrpc": "2.0", "id": 5, "method": "signatureSubscribe", "params": [pending_sig_b58] }
        ]);
        client.send_text(&batch.to_string()).await;
        let resp = client.recv_json().await;
        let ids: Vec<u64> = resp
            .as_array()
            .unwrap()
            .iter()
            .map(|r| r["result"].as_u64().unwrap())
            .collect();
        let (slot_sub, acct_sub, logs_sub, prog_sub, sig_sub) =
            (ids[0], ids[1], ids[2], ids[3], ids[4]);

        assert_eq!(hub.stats().clients, 1);
        assert_eq!(hub.stats().subscriptions, 5);

        // Publish a live block through SubscriptionHub and verify all 5 notifications arrive over WS.
        hub.publish_block(
            &LiveBlockEvent {
                slot: 400_000_001,
                parent_slot: 400_000_000,
                blockhash: encode_pubkey(&[0x12u8; 32]),
                block_time: 1_760_000_100,
                tx_count: 1,
                signatures: vec![pending_sig_b58.clone()],
            },
            &[LiveTxEvent {
                signature: pending_sig,
                slot: 400_000_001,
                err: None,
                mentions: vec![acct_pk],
                logs: vec!["Program log: token transfer executed".to_string()],
                is_vote: false,
            }],
        );
        hub.publish_accounts(&[LiveAccountChange {
            pubkey: acct_pk,
            slot: 400_000_001,
            lamports: 2_039_280,
            owner: SPL_TOKEN_PROGRAM_ID,
            executable: false,
            rent_epoch: 0,
            data: vec![0x00, 0xCA, 0xFE, 0x01],
        }]);

        let mut methods_seen = std::collections::HashMap::new();
        for _ in 0..5 {
            let notif = client.recv_json().await;
            let method = notif["method"].as_str().unwrap().to_string();
            let sub = notif["params"]["subscription"].as_u64().unwrap();
            methods_seen.insert(method, (sub, notif));
        }

        assert_eq!(methods_seen["slotNotification"].0, slot_sub);
        assert_eq!(
            methods_seen["slotNotification"].1["params"]["result"]["slot"],
            400_000_001
        );
        assert_eq!(methods_seen["accountNotification"].0, acct_sub);
        assert_eq!(
            methods_seen["accountNotification"].1["params"]["result"]["value"]["lamports"],
            2_039_280
        );
        assert_eq!(methods_seen["programNotification"].0, prog_sub);
        assert_eq!(
            methods_seen["programNotification"].1["params"]["result"]["value"]["pubkey"],
            acct_pk_b58
        );
        assert_eq!(methods_seen["logsNotification"].0, logs_sub);
        assert_eq!(
            methods_seen["logsNotification"].1["params"]["result"]["value"]["signature"],
            pending_sig_b58
        );
        assert_eq!(methods_seen["signatureNotification"].0, sig_sub);
        assert!(methods_seen["signatureNotification"].1["params"]["result"]["value"]["err"].is_null());

        // One-shot signature sub was auto-removed; 4 subs remain.
        assert_eq!(hub.stats().subscriptions, 4);

        // Fill up to MAX_SUBS_PER_CLIENT (128), then verify the next subscribe returns -32005.
        let remaining = MAX_SUBS_PER_CLIENT - 4;
        for i in 0..remaining {
            client
                .send_text(
                    &json!({ "jsonrpc": "2.0", "id": 1000 + i, "method": "slotSubscribe" })
                        .to_string(),
                )
                .await;
            let r = client.recv_json().await;
            assert!(r["result"].as_u64().is_some());
        }
        assert_eq!(hub.stats().subscriptions, MAX_SUBS_PER_CLIENT as u64);

        client
            .send_text(&json!({ "jsonrpc": "2.0", "id": 9999, "method": "slotSubscribe" }).to_string())
            .await;
        let limit_err = client.recv_json().await;
        assert_eq!(limit_err["error"]["code"], RPC_ERR_SUB_LIMIT);

        // Abruptly drop TCP stream without Close frame; RAII ClientGuard must clean up all 128 subs!
        drop(client);
        tokio::time::timeout(LONG, async {
            loop {
                let st = hub.stats();
                if st.clients == 0 && st.subscriptions == 0 {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("RAII drop guard must remove all subscriptions on abrupt TCP drop");

        // Verify oversized inbound frame (> 64 KiB) closes the connection cleanly without leaking.
        let mut big_client = RawWsClient::connect(addr, "/ws").await;
        let oversized = "x".repeat(MAX_WS_FRAME_BYTES + 1024);
        big_client.send_text(&oversized).await;
        let _ = tokio::time::timeout(Duration::from_secs(2), big_client.recv_frame()).await;
        drop(big_client);

        tokio::time::timeout(LONG, async {
            loop {
                if hub.stats().clients == 0 {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("oversized frame client must be unregistered");

        server.abort();
    }

    #[tokio::test]
    async fn ws_multiplexed_unary_rpc_blood_state_subscribe_and_processed_commitment() {
        let dir = tempdir().unwrap();
        let db = Arc::new(StateDb::open(dir.path(), 32).unwrap());
        let hub = Arc::new(SubscriptionHub::new());
        let rpc = make_test_rpc(&db, &hub);

        // Seed an account in StateDb + 0-hop FeeOracle samples + initial bloodState snapshot.
        let wallet = [0x88u8; 32];
        db.put_accounts_batch(&[(
            wallet,
            StoredAccount {
                slot: 600_000_000,
                lamports: 9_876_543_210,
                owner: SYSTEM_PROGRAM_ID,
                executable: false,
                rent_epoch: 0,
                sure: true,
                stale: false,
                data: Vec::new(),
            },
        )])
        .unwrap();
        complete_snapshot(&db, 600_000_000);

        hub.fee_oracle()
            .record_block(600_000_001, &[(25_000, vec![wallet]), (75_000, vec![wallet])]);
        hub.publish_blood_state(Arc::new(
            json!({ "slot": 600_000_001u64, "blockhash": "initial-bh" }).to_string(),
        ));

        let hub_for_route = Arc::clone(&hub);
        let db_for_route = Arc::clone(&db);
        let rpc_for_route = Arc::clone(&rpc);
        let app = Router::new().route(
            "/ws",
            get(move |ws: WebSocketUpgrade| {
                handle_ws_upgrade(
                    ws,
                    Arc::clone(&hub_for_route),
                    Arc::clone(&db_for_route),
                    Arc::clone(&rpc_for_route),
                    Allowance::unlimited(Ipv4Addr::LOCALHOST.into()),
                )
            }),
        );

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

        let mut client = RawWsClient::connect(addr, "/ws").await;

        // 1. bloodStateSubscribe immediately returns sub_id AND immediately pushes latest snapshot!
        client
            .send_text(
                &json!({ "jsonrpc": "2.0", "id": "bs-1", "method": "bloodStateSubscribe" })
                    .to_string(),
            )
            .await;
        let bs_reply = client.recv_json().await;
        assert_eq!(bs_reply["id"], "bs-1");
        let bs_sub_id = bs_reply["result"].as_u64().expect("numeric bloodState sub id");

        let bs_initial = client.recv_json().await;
        assert_eq!(bs_initial["method"], "bloodStateNotification");
        assert_eq!(bs_initial["params"]["subscription"], bs_sub_id);
        assert_eq!(bs_initial["params"]["result"]["slot"], 600_000_001u64);
        assert_eq!(bs_initial["params"]["result"]["blockhash"], "initial-bh");

        // Publish a live delta -> forwarded immediately as `bloodStateNotification`.
        hub.publish_blood_state(Arc::new(
            json!({ "slot": 600_000_002u64, "blockhash": "next-bh" }).to_string(),
        ));
        let bs_delta = client.recv_json().await;
        assert_eq!(bs_delta["method"], "bloodStateNotification");
        assert_eq!(bs_delta["params"]["result"]["slot"], 600_000_002u64);
        assert_eq!(bs_delta["params"]["result"]["blockhash"], "next-bh");

        // Unsubscribe bloodStateSubscribe -> returns true, second time returns false.
        client
            .send_text(
                &json!({ "jsonrpc": "2.0", "id": "bs-unsub", "method": "bloodStateUnsubscribe", "params": [bs_sub_id] })
                    .to_string(),
            )
            .await;
        assert_eq!(client.recv_json().await["result"], true);

        // 2. Multiplexed full-duplex unary JSON-RPC over native WS:
        //    - Array params (`getBalance`)
        //    - Object params (`getPriorityFeeEstimate` via 0-hop FeeOracle!)
        //    - No params (`getHealth`)
        client
            .send_text(
                &json!({ "jsonrpc": "2.0", "id": "u-health", "method": "getHealth" }).to_string(),
            )
            .await;
        client
            .send_text(
                &json!({
                    "jsonrpc": "2.0",
                    "id": "u-bal",
                    "method": "getBalance",
                    "params": [encode_pubkey(&wallet)]
                })
                .to_string(),
            )
            .await;
        client
            .send_text(
                &json!({
                    "jsonrpc": "2.0",
                    "id": "u-fee",
                    "method": "getPriorityFeeEstimate",
                    "params": { "accountKeys": [encode_pubkey(&wallet)], "priorityLevel": "high" }
                })
                .to_string(),
            )
            .await;

        let mut unary_replies = std::collections::HashMap::new();
        for _ in 0..3 {
            let msg = client.recv_json().await;
            let id = msg["id"].as_str().unwrap().to_string();
            unary_replies.insert(id, msg);
        }
        assert_eq!(unary_replies["u-health"]["result"], "ok");
        assert_eq!(
            unary_replies["u-bal"]["result"]["value"],
            9_876_543_210u64
        );
        assert_eq!(
            unary_replies["u-fee"]["result"]["slot"],
            600_000_001u64
        );
        assert_eq!(unary_replies["u-fee"]["result"]["source"], "blood-state");

        // 3. Commitment::Processed persistence on slotSubscribe, signatureSubscribe, logsSubscribe:
        //    Receives BTAP v2 shred-level `publish_early_slot` & `publish_early_batch` pushes!
        let early_sig = [0x7Eu8; 64];
        let early_sig_b58 = encode_signature(&early_sig);
        let proc_batch = json!([
            { "jsonrpc": "2.0", "id": 101, "method": "slotSubscribe", "params": [{ "commitment": "processed" }] },
            { "jsonrpc": "2.0", "id": 102, "method": "signatureSubscribe", "params": [early_sig_b58, { "commitment": "processed" }] },
            { "jsonrpc": "2.0", "id": 103, "method": "logsSubscribe", "params": [{ "mentions": [encode_pubkey(&wallet)] }, { "commitment": "processed" }] }
        ]);
        client.send_text(&proc_batch.to_string()).await;
        let proc_resp = client.recv_json().await;
        let p_ids: Vec<u64> = proc_resp
            .as_array()
            .unwrap()
            .iter()
            .map(|r| r["result"].as_u64().unwrap())
            .collect();
        assert!(hub.has_processed_subs());

        hub.publish_early_slot(600_000_010, 600_000_009);
        // Unexecuted raw shred early batches must NEVER emit synthetic invoke/success logs or err: null.
        hub.publish_early_batch(
            600_000_010,
            &[EarlyTxEvent {
                signature: early_sig_b58.clone(),
                account_keys: vec![wallet],
                program_ids: vec![SYSTEM_PROGRAM_ID],
                logs: vec![
                    "Program 11111111111111111111111111111111 invoke [1]".to_string(),
                    "Program 11111111111111111111111111111111 success".to_string(),
                ],
            }],
        );
        // Real SVM execution via publish_spec_delta delivers Processed logsNotification & signatureNotification.
        use crate::spec_shm::{SpecDeltaFrame, SpecTxDelta, SpecTxOutcome};
        hub.publish_accounts(&[LiveAccountChange::at([0xAB; 32], 600_000_009, None)]);
        hub.publish_spec_delta(&SpecDeltaFrame {
            slot: 600_000_010,
            parent_slot: 600_000_009,
            set_idx: 0,
            flags: 0,
            fec_done_ns: 1_000,
            svm_done_ns: 1_500,
            txs: vec![SpecTxDelta {
                signature: early_sig,
                outcome: SpecTxOutcome::Ok,
                compute_units: 300,
                mentions: vec![wallet],
                logs: vec!["Program log: spec transfer".to_string()],
            }],
            accounts: Vec::new(),
        });

        let mut early_notifs = std::collections::HashMap::new();
        for _ in 0..3 {
            let n = client.recv_json().await;
            early_notifs.insert(n["method"].as_str().unwrap().to_string(), n);
        }
        assert_eq!(early_notifs["slotNotification"]["params"]["subscription"], p_ids[0]);
        assert_eq!(
            early_notifs["slotNotification"]["params"]["result"]["slot"],
            600_000_010
        );
        assert_eq!(
            early_notifs["signatureNotification"]["params"]["subscription"],
            p_ids[1]
        );
        assert_eq!(
            early_notifs["logsNotification"]["params"]["subscription"],
            p_ids[2]
        );
        assert_eq!(
            early_notifs["logsNotification"]["params"]["result"]["value"]["signature"],
            early_sig_b58
        );

        client.send_close().await;
        server.abort();
    }

    #[tokio::test]
    async fn ws_blood_spec_subscribe_receives_delta_and_rollback_and_unsubscribes() {
        use crate::spec_shm::{
            SpecAccountDelta, SpecDeltaFrame, SpecRollbackFrame, SpecTxDelta, SpecTxOutcome,
        };

        let dir = tempdir().unwrap();
        let db = Arc::new(StateDb::open(dir.path(), 32).unwrap());
        let hub = Arc::new(SubscriptionHub::new());
        let rpc = make_test_rpc(&db, &hub);

        let hub_for_route = Arc::clone(&hub);
        let db_for_route = Arc::clone(&db);
        let rpc_for_route = Arc::clone(&rpc);
        let app = Router::new().route(
            "/ws",
            get(move |ws: WebSocketUpgrade| {
                handle_ws_upgrade(
                    ws,
                    Arc::clone(&hub_for_route),
                    Arc::clone(&db_for_route),
                    Arc::clone(&rpc_for_route),
                    Allowance::unlimited(Ipv4Addr::LOCALHOST.into()),
                )
            }),
        );
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

        let mut client = RawWsClient::connect(addr, "/ws").await;

        client
            .send_text(&json!({
                "jsonrpc": "2.0",
                "id": 91,
                "method": "bloodSpecSubscribe",
                "params": []
            }).to_string())
            .await;
        let sub_resp = client.recv_json().await;
        assert_eq!(sub_resp["id"], 91);
        let sub_id = sub_resp["result"].as_u64().expect("bloodSpecSubscribe sub_id");
        assert!(sub_id >= BLOOD_SPEC_SUB_ID_START);

        hub.publish_spec_delta(&SpecDeltaFrame {
            slot: 777_001,
            parent_slot: 777_000,
            set_idx: 4,
            flags: 0b011,
            fec_done_ns: 1_000_000,
            svm_done_ns: 1_200_000,
            txs: vec![SpecTxDelta {
                signature: [0x22; 64],
                outcome: SpecTxOutcome::Ok,
                compute_units: 18_000,
                mentions: vec![[0x11; 32]],
                logs: vec!["Program log: ok".to_string()],
            }],
            accounts: vec![SpecAccountDelta {
                pubkey: [0x11; 32],
                owner: SYSTEM_PROGRAM_ID,
                lamports: 42_000,
                executable: false,
                data: Vec::new(),
            }],
        });

        let notif = client.recv_json().await;
        assert_eq!(notif["method"], "bloodSpecNotification");
        assert_eq!(notif["params"]["subscription"], sub_id);
        assert_eq!(notif["params"]["result"]["kind"], "delta");
        assert_eq!(notif["params"]["result"]["slot"], 777_001);
        assert_eq!(notif["params"]["result"]["svmExecUs"], 200);
        assert_eq!(notif["params"]["result"]["txCount"], 1);
        assert_eq!(notif["params"]["result"]["accountCount"], 1);

        hub.publish_spec_rollback(&SpecRollbackFrame {
            slot: 777_001,
            parent_slot: 777_000,
            set_idx: 4,
            flags: 0,
            fec_done_ns: 1_000_000,
            svm_done_ns: 1_300_000,
            reason: 2,
        });
        let rb_notif = client.recv_json().await;
        assert_eq!(rb_notif["method"], "bloodSpecNotification");
        assert_eq!(rb_notif["params"]["result"]["kind"], "rollback");
        assert_eq!(rb_notif["params"]["result"]["reason"], 2);

        client
            .send_text(&json!({
                "jsonrpc": "2.0",
                "id": 92,
                "method": "bloodSpecUnsubscribe",
                "params": [sub_id]
            }).to_string())
            .await;
        let unsub = client.recv_json().await;
        assert_eq!(unsub["id"], 92);
        assert_eq!(unsub["result"], true);

        client.send_close().await;
        server.abort();
    }

    /// Transactions are told as soon as they come in, long before anybody has run them.
    #[tokio::test]
    async fn blood_spec_subscribe_tells_which_transactions_have_come_in() {
        use crate::spec_shm::{SpecAccountDelta, SpecDeltaFrame, SpecTxDelta, SpecTxOutcome};

        let dir = tempdir().unwrap();
        let db = Arc::new(StateDb::open(dir.path(), 32).unwrap());
        let hub = Arc::new(SubscriptionHub::new());
        let rpc = make_test_rpc(&db, &hub);
        let parts = (Arc::clone(&hub), db, rpc);
        let app = Router::new().route(
            "/ws",
            get(move |ws: WebSocketUpgrade| {
                let (hub, db, rpc) = parts.clone();
                handle_ws_upgrade(ws, hub, db, rpc, Allowance::unlimited(Ipv4Addr::LOCALHOST.into()))
            }),
        );
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move { axum::serve(listener, app).await });

        let (pool, other) = ([0x11; 32], [0x12; 32]);
        let mut clients = Vec::new();
        for filter in [json!("all"), json!({ "mentions": [encode_pubkey(&pool)] })] {
            assert_eq!(hub.wants_early_batches(), !clients.is_empty());
            let mut client = RawWsClient::connect(addr, "/ws").await;
            let ask = json!({ "jsonrpc": "2.0", "id": 1, "method": "bloodSpecSubscribe", "params": [filter] });
            client.send_text(&ask.to_string()).await;
            assert!(client.recv_json().await["result"].is_u64());
            clients.push(client);
        }

        let tx = |signature: &str, accounts: Vec<[u8; 32]>, program: [u8; 32]| EarlyTxEvent {
            signature: signature.to_string(),
            account_keys: [accounts, vec![program]].concat(),
            program_ids: vec![program],
            logs: Vec::new(),
        };
        let vote = tx("vote", vec![other], crate::types::VOTE_PROGRAM_ID);
        hub.publish_early_batch(700, std::slice::from_ref(&vote));
        let swap = tx("swap", vec![pool], SPL_TOKEN_PROGRAM_ID);
        hub.publish_early_batch(701, &[vote, swap, tx("transfer", vec![other], [0; 32])]);
        let ran = |signature: u8, key: [u8; 32]| SpecTxDelta {
            signature: [signature; 64],
            outcome: SpecTxOutcome::Ok,
            compute_units: 1,
            mentions: vec![key],
            logs: Vec::new(),
        };
        let delta = |txs: Vec<SpecTxDelta>| SpecDeltaFrame {
            slot: 701,
            parent_slot: 700,
            set_idx: 0,
            flags: 0,
            fec_done_ns: 1,
            svm_done_ns: 2,
            txs,
            accounts: vec![SpecAccountDelta {
                pubkey: other,
                owner: SYSTEM_PROGRAM_ID,
                lamports: 1,
                executable: false,
                data: Vec::new(),
            }],
        };
        // Its bank hash is checked, so that its values count.
        hub.publish_accounts(&[crate::events::LiveAccountChange::at([0xAB; 32], 701, None)]);
        hub.publish_spec_delta(&delta(vec![ran(1, other)]));
        hub.publish_spec_delta(&delta(vec![ran(1, other), ran(2, pool)]));

        for (client, seen, deltas) in [
            (0, json!(["swap", "transfer"]), vec![(1, 1), (2, 1)]),
            (1, json!(["swap"]), vec![(1, 0)]),
        ] {
            let client = &mut clients[client];
            let mut next = client.recv_json().await["params"]["result"].take();
            assert!(next["receivedNs"].take().as_u64() > Some(1_600_000_000_000_000_000));
            let expected = json!({ "kind": "seen", "slot": 701, "receivedNs": null, "signatures": seen });
            assert_eq!(next, expected);
            for (txs, accounts) in deltas {
                let next = client.recv_json().await["params"]["result"].take();
                assert_eq!((&next["kind"], &next["txCount"]), (&json!("delta"), &json!(txs)));
                assert_eq!(next["txs"].as_array().unwrap().len(), txs);
                assert_eq!(next["accountCount"], accounts);
                assert_eq!(next["accounts"].as_array().unwrap().len(), accounts);
                assert_eq!(next["signature"], next["txs"][0]["signature"]);
            }
        }
        for client in &mut clients {
            client.send_close().await;
        }
        server.abort();
    }

    #[tokio::test]
    async fn ws_signature_subscribe_does_not_immediately_confirm_unverified_tx() {
        let dir = tempdir().unwrap();
        let db = Arc::new(StateDb::open(dir.path(), 32).unwrap());
        let hub = Arc::new(SubscriptionHub::new());
        let rpc = make_test_rpc(&db, &hub);

        let mut unverified_sig = [0u8; 64];
        unverified_sig[0] = 0x5A;
        unverified_sig[63] = 0xA5;
        let sig_b58 = encode_signature(&unverified_sig);
        let payer = [0x33u8; 32];

        db.put_block_and_txs(
            &StoredBlock {
                slot: 325_000_000,
                blockhash: encode_pubkey(&[0x88u8; 32]),
                parent_slot: 324_999_999,
                block_time: 1_760_000_500,
                tx_count: 1,
                signatures: vec![sig_b58.clone()],
            },
            &[StoredTx {
                signature: unverified_sig,
                slot: 325_000_000,
                tx_index: 0,
                block_time: 1_760_000_500,
                fee: 5_000,
                err: None,
                exec_verified: false,
                signers: vec![payer],
                writable: vec![payer],
                programs: vec![SYSTEM_PROGRAM_ID],
                raw: vec![1, 2, 3],
            }],
        )
        .unwrap();

        let hub_for_route = Arc::clone(&hub);
        let db_for_route = Arc::clone(&db);
        let rpc_for_route = Arc::clone(&rpc);
        let app = Router::new().route(
            "/ws",
            get(move |ws: WebSocketUpgrade| {
                handle_ws_upgrade(
                    ws,
                    Arc::clone(&hub_for_route),
                    Arc::clone(&db_for_route),
                    Arc::clone(&rpc_for_route),
                    Allowance::unlimited(Ipv4Addr::LOCALHOST.into()),
                )
            }),
        );
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

        let mut client = RawWsClient::connect(addr, "/ws").await;
        client
            .send_text(
                &json!({
                    "jsonrpc": "2.0",
                    "id": "unverified-sig",
                    "method": "signatureSubscribe",
                    "params": [sig_b58, { "commitment": "confirmed" }]
                })
                .to_string(),
            )
            .await;

        let reply = client.recv_json().await;
        assert_eq!(reply["id"], "unverified-sig");
        let sub_id = reply["result"].as_u64().expect("sub id");
        assert!(
            sub_id < IMMEDIATE_SIG_SUB_ID_START,
            "unverified tx must register a live sub instead of firing immediate fake err: null"
        );

        // Must NOT receive any spurious immediate signatureNotification claiming err: null.
        let maybe_extra =
            tokio::time::timeout(Duration::from_millis(120), client.recv_frame()).await;
        assert!(
            maybe_extra.is_err(),
            "unverified tx must never emit immediate signatureNotification with err: null"
        );

        client.send_close().await;
        server.abort();
    }

    #[tokio::test]
    async fn tdd_4f_ws_root_subscribe_and_vote_subscribe_roundtrip() {
        let dir = tempdir().unwrap();
        let db = Arc::new(StateDb::open(dir.path(), 32).unwrap());
        let hub = Arc::new(SubscriptionHub::new());
        let rpc = make_test_rpc(&db, &hub);

        let hub_for_route = Arc::clone(&hub);
        let db_for_route = Arc::clone(&db);
        let rpc_for_route = Arc::clone(&rpc);
        let app = Router::new().route(
            "/ws",
            get(move |ws: WebSocketUpgrade| {
                handle_ws_upgrade(
                    ws,
                    Arc::clone(&hub_for_route),
                    Arc::clone(&db_for_route),
                    Arc::clone(&rpc_for_route),
                    Allowance::unlimited(Ipv4Addr::LOCALHOST.into()),
                )
            }),
        );
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

        let mut client = RawWsClient::connect(addr, "/ws").await;

        // 1. rootSubscribe must succeed with a numeric subscription id.
        client
            .send_text(&json!({ "jsonrpc": "2.0", "id": 1, "method": "rootSubscribe" }).to_string())
            .await;
        let root_resp = client.recv_json().await;
        let root_sub = root_resp["result"]
            .as_u64()
            .unwrap_or_else(|| panic!("expected numeric rootSubscribe id, got: {root_resp}"));

        // 2. voteSubscribe must succeed with a numeric subscription id.
        client
            .send_text(&json!({ "jsonrpc": "2.0", "id": 2, "method": "voteSubscribe" }).to_string())
            .await;
        let vote_resp = client.recv_json().await;
        let vote_sub = vote_resp["result"]
            .as_u64()
            .unwrap_or_else(|| panic!("expected numeric voteSubscribe id, got: {vote_resp}"));

        // 2b. Verify live rootNotification and voteNotification delivery over WS!
        hub.publish_root(487_900_000);
        let root_notif = client.recv_json().await;
        assert_eq!(root_notif["method"], "rootNotification");
        assert_eq!(root_notif["params"]["subscription"], root_sub);
        assert_eq!(root_notif["params"]["result"], 487_900_000u64);

        let vote_acct = [0x44u8; 32];
        let vote_sig = [0x55u8; 64];
        let vote_hash = [0x66u8; 32];
        hub.publish_votes(&[crate::events::LiveVoteEvent {
            vote_pubkey: vote_acct,
            signature: vote_sig,
            hash: vote_hash,
            slots: vec![487_900_030, 487_900_031],
            timestamp: Some(1_760_001_000),
        }]);
        let vote_notif = client.recv_json().await;
        assert_eq!(vote_notif["method"], "voteNotification");
        assert_eq!(vote_notif["params"]["subscription"], vote_sub);
        assert_eq!(vote_notif["params"]["result"]["hash"], encode_pubkey(&vote_hash));
        assert_eq!(
            vote_notif["params"]["result"]["slots"],
            json!([487_900_030u64, 487_900_031u64])
        );
        assert_eq!(vote_notif["params"]["result"]["timestamp"], 1_760_001_000i64);
        assert_eq!(
            vote_notif["params"]["result"]["signature"],
            encode_signature(&vote_sig)
        );
        assert_eq!(
            vote_notif["params"]["result"]["votePubkey"],
            encode_pubkey(&vote_acct)
        );

        // 3. Unsubscribe both cleanly (and second unsubscribe returns false).
        client
            .send_text(
                &json!({ "jsonrpc": "2.0", "id": 3, "method": "rootUnsubscribe", "params": [root_sub] })
                    .to_string(),
            )
            .await;
        assert_eq!(client.recv_json().await["result"], true);

        client
            .send_text(
                &json!({ "jsonrpc": "2.0", "id": 4, "method": "voteUnsubscribe", "params": [vote_sub] })
                    .to_string(),
            )
            .await;
        assert_eq!(client.recv_json().await["result"], true);

        client
            .send_text(
                &json!({ "jsonrpc": "2.0", "id": 5, "method": "rootUnsubscribe", "params": [root_sub] })
                    .to_string(),
            )
            .await;
        assert_eq!(client.recv_json().await["result"], false);

        client.send_close().await;
        server.abort();
    }
}
