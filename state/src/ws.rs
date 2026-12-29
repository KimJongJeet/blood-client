use crate::db::StateDb;
use crate::events::{
    AccountEncoding, LogsFilter, MemcmpFilter, ProgramSubFilter, SubscriptionHub,
};
use crate::types::{decode_pubkey, decode_signature};
use axum::extract::ws::{close_code, CloseFrame, Message, WebSocket, WebSocketUpgrade};
use axum::response::Response;
use base64::Engine as _;
use serde_json::{json, Map, Value};
use std::borrow::Cow;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::mpsc;
use tracing::{debug, warn};

/// Maximum inbound WebSocket frame / message size (64 KiB) for DoS protection.
pub const MAX_WS_FRAME_BYTES: usize = 64 * 1024;
/// Maximum number of JSON-RPC requests accepted in a single WebSocket batch array.
pub const MAX_WS_BATCH_SIZE: usize = 16;
/// Maximum number of filters allowed in a single `programSubscribe` request.
pub const MAX_PROGRAM_FILTERS: usize = 8;
/// Maximum decoded byte length allowed in a single `memcmp` filter.
pub const MAX_MEMCMP_BYTES: usize = 128;
/// Pre-decode character cap for `memcmp.bytes` (128 bytes in base58 <= 177 chars, base64 <= 172 chars).
const MAX_MEMCMP_ENCODED_LEN: usize = 256;
/// Keep-alive Ping heartbeat cadence.
const WS_PING_INTERVAL: Duration = Duration::from_secs(20);
/// Synthetic subscription ID range for already-confirmed `signatureSubscribe` hits.
/// Stays well below JS `Number.MAX_SAFE_INTEGER` (2^53 - 1) while avoiding collision
/// with sequential `SubscriptionHub` IDs starting at 1.
const IMMEDIATE_SIG_SUB_ID_START: u64 = 1_000_000_000_000;

const RPC_ERR_PARSE: i64 = -32700;
const RPC_ERR_INVALID_REQUEST: i64 = -32600;
const RPC_ERR_METHOD_NOT_FOUND: i64 = -32601;
const RPC_ERR_INVALID_PARAMS: i64 = -32602;
const RPC_ERR_INTERNAL: i64 = -32603;
const RPC_ERR_SUB_LIMIT: i64 = -32005;

static NEXT_IMMEDIATE_SIG_SUB_ID: AtomicU64 = AtomicU64::new(IMMEDIATE_SIG_SUB_ID_START);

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

/// Upgrades an HTTP connection into a Solana-compatible JSON-RPC 2.0 WebSocket stream
/// supporting all 12 standard subscribe/unsubscribe methods backed by `SubscriptionHub` and `StateDb`.
pub async fn handle_ws_upgrade(
    ws: WebSocketUpgrade,
    hub: Arc<SubscriptionHub>,
    db: Arc<StateDb>,
) -> Response {
    ws.max_frame_size(MAX_WS_FRAME_BYTES)
        .max_message_size(MAX_WS_FRAME_BYTES)
        .on_upgrade(move |socket| handle_socket(socket, hub, db))
}

async fn handle_socket(mut socket: WebSocket, hub: Arc<SubscriptionHub>, db: Arc<StateDb>) {
    let Some((client_id, rx)) = hub.register_client() else {
        warn!("rejecting websocket connection: subscription hub client capacity reached");
        let _ = socket
            .send(Message::Close(Some(CloseFrame {
                code: close_code::POLICY,
                reason: Cow::Borrowed("subscription capacity reached"),
            })))
            .await;
        return;
    };

    let _guard = ClientGuard {
        hub: Arc::clone(&hub),
        client_id,
    };
    debug!(client_id, "registered websocket client");

    run_ws_loop(socket, client_id, rx, hub, db).await;
}

async fn run_ws_loop(
    mut socket: WebSocket,
    client_id: u64,
    mut rx: mpsc::Receiver<String>,
    hub: Arc<SubscriptionHub>,
    db: Arc<StateDb>,
) {
    let mut heartbeat = tokio::time::interval(WS_PING_INTERVAL);
    heartbeat.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    // Consume the immediate first tick so the first keep-alive Ping fires after 20 seconds.
    heartbeat.tick().await;
    let mut awaiting_pong = false;

    loop {
        tokio::select! {
            maybe_outbound = rx.recv() => {
                match maybe_outbound {
                    Some(payload) => {
                        if socket.send(Message::Text(payload)).await.is_err() {
                            break;
                        }
                    }
                    None => {
                        let _ = socket
                            .send(Message::Close(Some(CloseFrame {
                                code: close_code::AWAY,
                                reason: Cow::Borrowed("subscription channel closed"),
                            })))
                            .await;
                        break;
                    }
                }
            }
            _ = heartbeat.tick() => {
                if awaiting_pong {
                    debug!(client_id, "closing unresponsive websocket peer after missed pong");
                    let _ = socket
                        .send(Message::Close(Some(CloseFrame {
                            code: close_code::AWAY,
                            reason: Cow::Borrowed("keep-alive ping timeout"),
                        })))
                        .await;
                    break;
                }
                awaiting_pong = true;
                if socket.send(Message::Ping(b"blood-ws".to_vec())).await.is_err() {
                    break;
                }
            }
            maybe_inbound = socket.recv() => {
                match maybe_inbound {
                    Some(Ok(Message::Text(txt))) => {
                        let frames = dispatch_ws_text(&txt, client_id, &hub, &db).await;
                        for frame in frames {
                            if socket.send(Message::Text(frame)).await.is_err() {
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
                        if socket.send(Message::Text(err)).await.is_err() {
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
}

// ---------------------------------------------------------------------------
// JSON-RPC 2.0 Parsing & Dispatch
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq)]
struct RpcFailure {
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
    SlotSubscribe,
    SlotUnsubscribe(u64),
    BlockSubscribe {
        mentions: Option<[u8; 32]>,
    },
    BlockUnsubscribe(u64),
    SignatureSubscribe {
        signature: [u8; 64],
    },
    SignatureUnsubscribe(u64),
    AccountSubscribe {
        pubkey: [u8; 32],
        encoding: AccountEncoding,
    },
    AccountUnsubscribe(u64),
    LogsSubscribe {
        filter: LogsFilter,
    },
    LogsUnsubscribe(u64),
    ProgramSubscribe {
        program_id: [u8; 32],
        filter: ProgramSubFilter,
    },
    ProgramUnsubscribe(u64),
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

/// Parses and dispatches a single JSON-RPC 2.0 WebSocket text frame (either a single
/// request object or a batch array of up to `MAX_WS_BATCH_SIZE` requests).
///
/// Returns the outbound WebSocket text frames in exact wire order: the JSON-RPC reply
/// first, followed by any immediate notifications (e.g. `signatureNotification` for a
/// transaction already present in `StateDb`).
async fn dispatch_ws_text(
    txt: &str,
    client_id: u64,
    hub: &Arc<SubscriptionHub>,
    db: &Arc<StateDb>,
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
            return vec![rpc_error(Value::Null, RPC_ERR_PARSE, "Parse error").to_string()];
        }
    };

    match parsed {
        Value::Object(obj) => {
            let mut immediate_notifications = Vec::new();
            let reply =
                dispatch_single_object(obj, client_id, hub, db, &mut immediate_notifications).await;
            let mut frames = Vec::with_capacity(1 + immediate_notifications.len());
            frames.push(reply.to_string());
            frames.extend(immediate_notifications);
            frames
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

            let mut replies = Vec::with_capacity(items.len());
            let mut immediate_notifications = Vec::new();
            for item in items {
                match item {
                    Value::Object(obj) => {
                        let reply = dispatch_single_object(
                            obj,
                            client_id,
                            hub,
                            db,
                            &mut immediate_notifications,
                        )
                        .await;
                        replies.push(reply);
                    }
                    _ => {
                        replies.push(rpc_error(
                            Value::Null,
                            RPC_ERR_INVALID_REQUEST,
                            "Invalid Request: batch element must be an object",
                        ));
                    }
                }
            }

            let mut frames = Vec::with_capacity(1 + immediate_notifications.len());
            frames.push(Value::Array(replies).to_string());
            frames.extend(immediate_notifications);
            frames
        }
        _ => vec![rpc_error(
            Value::Null,
            RPC_ERR_INVALID_REQUEST,
            "Invalid Request: expected JSON object or array",
        )
        .to_string()],
    }
}

async fn dispatch_single_object(
    mut obj: Map<String, Value>,
    client_id: u64,
    hub: &Arc<SubscriptionHub>,
    db: &Arc<StateDb>,
    immediate_notifications: &mut Vec<String>,
) -> Value {
    let id = match obj.remove("id") {
        None => Value::Null,
        Some(v @ (Value::Null | Value::Number(_) | Value::String(_))) => v,
        Some(_) => {
            return rpc_error(
                Value::Null,
                RPC_ERR_INVALID_REQUEST,
                "Invalid Request: id must be a string, number, or null",
            );
        }
    };

    let version_ok = matches!(obj.get("jsonrpc"), Some(Value::String(v)) if v == "2.0");
    if !version_ok {
        return rpc_error(
            id,
            RPC_ERR_INVALID_REQUEST,
            "Invalid Request: jsonrpc must be \"2.0\"",
        );
    }

    let method = match obj.remove("method") {
        Some(Value::String(m)) if !m.is_empty() => m,
        _ => {
            return rpc_error(
                id,
                RPC_ERR_INVALID_REQUEST,
                "Invalid Request: method must be a non-empty string",
            );
        }
    };

    let params: Vec<Value> = match obj.remove("params") {
        None | Some(Value::Null) => Vec::new(),
        Some(Value::Array(arr)) => arr,
        Some(_) => {
            return rpc_error(id, RPC_ERR_INVALID_PARAMS, "Invalid params: expected array");
        }
    };

    let parsed = match parse_ws_method(&method, &params) {
        Ok(m) => m,
        Err(err) => return rpc_error(id, err.code, err.message),
    };

    match execute_ws_method(parsed, client_id, hub, db, immediate_notifications).await {
        Ok(result) => rpc_result(id, result),
        Err(err) => rpc_error(id, err.code, err.message),
    }
}

async fn execute_ws_method(
    parsed: ParsedWsMethod,
    client_id: u64,
    hub: &Arc<SubscriptionHub>,
    db: &Arc<StateDb>,
    immediate_notifications: &mut Vec<String>,
) -> Result<Value, RpcFailure> {
    match parsed {
        ParsedWsMethod::SlotSubscribe => {
            let sub_id = hub
                .subscribe_slot(client_id)
                .ok_or_else(RpcFailure::sub_limit)?;
            Ok(json!(sub_id))
        }
        ParsedWsMethod::SlotUnsubscribe(sub_id)
        | ParsedWsMethod::BlockUnsubscribe(sub_id)
        | ParsedWsMethod::SignatureUnsubscribe(sub_id)
        | ParsedWsMethod::AccountUnsubscribe(sub_id)
        | ParsedWsMethod::LogsUnsubscribe(sub_id)
        | ParsedWsMethod::ProgramUnsubscribe(sub_id) => {
            Ok(json!(hub.unsubscribe(client_id, sub_id)))
        }
        ParsedWsMethod::BlockSubscribe { mentions } => {
            let sub_id = hub
                .subscribe_block(client_id, mentions)
                .ok_or_else(RpcFailure::sub_limit)?;
            Ok(json!(sub_id))
        }
        ParsedWsMethod::SignatureSubscribe { signature } => {
            // Check StateDb immediately: if the transaction is already indexed, reply with
            // a subscription ID and queue an immediate `signatureNotification` without leaving
            // a lingering subscription in `SubscriptionHub`.
            let db_clone = Arc::clone(db);
            let existing = tokio::task::spawn_blocking(move || db_clone.get_tx(&signature))
                .await
                .map_err(|e| RpcFailure::new(RPC_ERR_INTERNAL, format!("db task error: {e}")))?
                .map_err(|e| RpcFailure::new(RPC_ERR_INTERNAL, format!("db lookup error: {e}")))?;

            if let Some(stored_tx) = existing {
                let sub_id = NEXT_IMMEDIATE_SIG_SUB_ID.fetch_add(1, Ordering::Relaxed);
                immediate_notifications.push(build_signature_notification(
                    sub_id,
                    stored_tx.slot,
                    stored_tx.err,
                ));
                return Ok(json!(sub_id));
            }

            let sub_id = hub
                .subscribe_signature(client_id, signature)
                .ok_or_else(RpcFailure::sub_limit)?;

            // Re-check StateDb after registration to close the microsecond race window where
            // a block finishes indexing between our initial lookup and `subscribe_signature`.
            let db_recheck = Arc::clone(db);
            let raced = tokio::task::spawn_blocking(move || db_recheck.get_tx(&signature))
                .await
                .map_err(|e| RpcFailure::new(RPC_ERR_INTERNAL, format!("db task error: {e}")))?
                .map_err(|e| RpcFailure::new(RPC_ERR_INTERNAL, format!("db lookup error: {e}")))?;

            if let Some(stored_tx) = raced {
                // Only emit the immediate notification if `hub` has not already fired and
                // auto-removed the one-shot signature subscription.
                if hub.unsubscribe(client_id, sub_id) {
                    immediate_notifications.push(build_signature_notification(
                        sub_id,
                        stored_tx.slot,
                        stored_tx.err,
                    ));
                }
            }

            Ok(json!(sub_id))
        }
        ParsedWsMethod::AccountSubscribe { pubkey, encoding } => {
            let sub_id = hub
                .subscribe_account(client_id, pubkey, encoding)
                .ok_or_else(RpcFailure::sub_limit)?;
            Ok(json!(sub_id))
        }
        ParsedWsMethod::LogsSubscribe { filter } => {
            let sub_id = hub
                .subscribe_logs(client_id, filter)
                .ok_or_else(RpcFailure::sub_limit)?;
            Ok(json!(sub_id))
        }
        ParsedWsMethod::ProgramSubscribe { program_id, filter } => {
            let sub_id = hub
                .subscribe_program(client_id, program_id, filter)
                .ok_or_else(RpcFailure::sub_limit)?;
            Ok(json!(sub_id))
        }
    }
}

// ---------------------------------------------------------------------------
// Strict Parameter Parsers for All 12 Solana WebSocket Methods
// ---------------------------------------------------------------------------

pub(crate) fn parse_ws_method(method: &str, params: &[Value]) -> Result<ParsedWsMethod, RpcFailure> {
    match method {
        "slotSubscribe" => {
            if !params.is_empty() {
                return Err(RpcFailure::invalid_params(
                    "slotSubscribe takes no parameters",
                ));
            }
            Ok(ParsedWsMethod::SlotSubscribe)
        }
        "slotUnsubscribe" => Ok(ParsedWsMethod::SlotUnsubscribe(parse_unsubscribe_id(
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
        other => Err(RpcFailure::method_not_found(other)),
    }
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

fn validate_optional_commitment(cfg: &Map<String, Value>) -> Result<(), RpcFailure> {
    if let Some(val) = cfg.get("commitment") {
        if val.is_null() {
            return Ok(());
        }
        let s = val
            .as_str()
            .ok_or_else(|| RpcFailure::invalid_params("commitment must be a string"))?;
        match s {
            "processed" | "confirmed" | "finalized" => {}
            _ => {
                return Err(RpcFailure::invalid_params(format!(
                    "unsupported commitment: {s}"
                )));
            }
        }
    }
    Ok(())
}

fn parse_optional_account_encoding(cfg: &Map<String, Value>) -> Result<AccountEncoding, RpcFailure> {
    match cfg.get("encoding") {
        None | Some(Value::Null) => Ok(AccountEncoding::Base64),
        Some(Value::String(s)) => match s.as_str() {
            "base64" => Ok(AccountEncoding::Base64),
            "base64+zstd" => Ok(AccountEncoding::Base64Zstd),
            "jsonParsed" => Ok(AccountEncoding::JsonParsed),
            other => Err(RpcFailure::invalid_params(format!(
                "unsupported account encoding: {other}"
            ))),
        },
        Some(_) => Err(RpcFailure::invalid_params("encoding must be a string")),
    }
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

    if let Some(cfg) = parse_optional_config("blockSubscribe", params)? {
        validate_optional_commitment(cfg)?;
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

    Ok(ParsedWsMethod::BlockSubscribe { mentions })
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

    if let Some(cfg) = parse_optional_config("signatureSubscribe", params)? {
        validate_optional_commitment(cfg)?;
        if let Some(v) = cfg.get("enableReceivedNotification") {
            if !v.is_null() && !v.is_boolean() {
                return Err(RpcFailure::invalid_params(
                    "enableReceivedNotification must be a boolean",
                ));
            }
        }
    }

    Ok(ParsedWsMethod::SignatureSubscribe { signature })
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

    let encoding = match parse_optional_config("accountSubscribe", params)? {
        Some(cfg) => {
            validate_optional_commitment(cfg)?;
            parse_optional_account_encoding(cfg)?
        }
        None => AccountEncoding::Base64,
    };

    Ok(ParsedWsMethod::AccountSubscribe { pubkey, encoding })
}

fn parse_logs_subscribe(params: &[Value]) -> Result<ParsedWsMethod, RpcFailure> {
    if params.is_empty() || params.len() > 2 {
        return Err(RpcFailure::invalid_params(
            "logsSubscribe requires 1 or 2 parameters",
        ));
    }

    let filter = match &params[0] {
        Value::String(s) if s == "all" => LogsFilter::All,
        Value::String(s) if s == "allWithVotes" => LogsFilter::AllWithVotes,
        Value::Object(obj) => {
            if obj.len() != 1 {
                return Err(RpcFailure::invalid_params(
                    "logsSubscribe object filter must contain only \"mentions\"",
                ));
            }
            let mentions = obj
                .get("mentions")
                .and_then(Value::as_array)
                .ok_or_else(|| {
                    RpcFailure::invalid_params(
                        "logsSubscribe filter must be \"all\", \"allWithVotes\", or { \"mentions\": [\"<pubkey>\"] }",
                    )
                })?;
            if mentions.len() != 1 {
                return Err(RpcFailure::invalid_params(
                    "logsSubscribe mentions array must contain exactly 1 pubkey",
                ));
            }
            let pk_str = mentions[0]
                .as_str()
                .ok_or_else(|| RpcFailure::invalid_params("mentions pubkey must be a string"))?;
            let pk = decode_pubkey(pk_str)
                .ok_or_else(|| RpcFailure::invalid_params("invalid base58 pubkey in mentions"))?;
            LogsFilter::Mentions(pk)
        }
        _ => {
            return Err(RpcFailure::invalid_params(
                "logsSubscribe filter must be \"all\", \"allWithVotes\", or { \"mentions\": [\"<pubkey>\"] }",
            ));
        }
    };

    if let Some(cfg) = parse_optional_config("logsSubscribe", params)? {
        validate_optional_commitment(cfg)?;
    }

    Ok(ParsedWsMethod::LogsSubscribe { filter })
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

    let mut encoding = AccountEncoding::Base64;
    let mut data_size: Option<usize> = None;
    let mut memcmp: Vec<MemcmpFilter> = Vec::new();

    if let Some(cfg) = parse_optional_config("programSubscribe", params)? {
        validate_optional_commitment(cfg)?;
        encoding = parse_optional_account_encoding(cfg)?;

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
            encoding,
            data_size,
            memcmp,
        },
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
mod tests {
    use super::*;
    use crate::events::{LiveAccountChange, LiveBlockEvent, LiveTxEvent, MAX_SUBS_PER_CLIENT};
    use crate::types::{
        encode_pubkey, encode_signature, StoredBlock, StoredTx, SPL_TOKEN_PROGRAM_ID,
        SYSTEM_PROGRAM_ID,
    };
    use axum::routing::get;
    use axum::Router;
    use std::net::SocketAddr;
    use tempfile::tempdir;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::{TcpListener, TcpStream};

    // -----------------------------------------------------------------------
    // Minimal RFC 6455 WebSocket Test Client (zero extra dev-dependencies)
    // -----------------------------------------------------------------------

    struct RawWsClient {
        stream: TcpStream,
    }

    impl RawWsClient {
        async fn connect(addr: SocketAddr, path: &str) -> Self {
            let mut stream = TcpStream::connect(addr).await.expect("tcp connect");
            let req = format!(
                "GET {path} HTTP/1.1\r\n\
                 Host: {addr}\r\n\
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
            assert!(
                hdr.starts_with("HTTP/1.1 101"),
                "expected 101 Switching Protocols, got: {hdr}"
            );
            Self { stream }
        }

        async fn send_frame(&mut self, opcode: u8, payload: &[u8]) {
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

        async fn send_text(&mut self, text: &str) {
            self.send_frame(0x1, text.as_bytes()).await;
        }

        async fn send_close(&mut self) {
            self.send_frame(0x8, &1000u16.to_be_bytes()).await;
        }

        async fn recv_frame(&mut self) -> Option<(u8, Vec<u8>)> {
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

        async fn recv_json(&mut self) -> Value {
            tokio::time::timeout(Duration::from_secs(5), async {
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
        assert_eq!(
            parse_ws_method("slotSubscribe", &[]).unwrap(),
            ParsedWsMethod::SlotSubscribe
        );
        assert_eq!(
            parse_ws_method("slotUnsubscribe", &[json!(7)]).unwrap(),
            ParsedWsMethod::SlotUnsubscribe(7)
        );

        // 3 & 4. blockSubscribe ("all" and mentionsAccountOrProgram) / blockUnsubscribe
        assert_eq!(
            parse_ws_method("blockSubscribe", &[json!("all")]).unwrap(),
            ParsedWsMethod::BlockSubscribe { mentions: None }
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
                mentions: Some(pk_a)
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
                signature: sig_bytes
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
                encoding: AccountEncoding::Base64,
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
                encoding: AccountEncoding::Base64Zstd,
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
                encoding: AccountEncoding::JsonParsed,
            }
        );
        assert_eq!(
            parse_ws_method("accountUnsubscribe", &[json!(3)]).unwrap(),
            ParsedWsMethod::AccountUnsubscribe(3)
        );

        // 9 & 10. logsSubscribe (all, allWithVotes, mentions) / logsUnsubscribe
        assert_eq!(
            parse_ws_method("logsSubscribe", &[json!("all")]).unwrap(),
            ParsedWsMethod::LogsSubscribe {
                filter: LogsFilter::All
            }
        );
        assert_eq!(
            parse_ws_method(
                "logsSubscribe",
                &[json!("allWithVotes"), json!({ "commitment": "confirmed" })]
            )
            .unwrap(),
            ParsedWsMethod::LogsSubscribe {
                filter: LogsFilter::AllWithVotes
            }
        );
        assert_eq!(
            parse_ws_method(
                "logsSubscribe",
                &[json!({ "mentions": [pk_a_str] })]
            )
            .unwrap(),
            ParsedWsMethod::LogsSubscribe {
                filter: LogsFilter::Mentions(pk_a)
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
                    encoding: AccountEncoding::Base64Zstd,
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
            }
        );
        assert_eq!(
            parse_ws_method("programUnsubscribe", &[json!(5)]).unwrap(),
            ParsedWsMethod::ProgramUnsubscribe(5)
        );
    }

    #[test]
    fn parse_rejects_invalid_params_and_dos_limits() {
        let valid_pk = encode_pubkey(&SPL_TOKEN_PROGRAM_ID);

        // Unknown method -> -32601
        assert_eq!(
            parse_ws_method("rootSubscribe", &[]).unwrap_err().code,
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
                signers: vec![payer],
                writable: vec![payer],
                programs: vec![SYSTEM_PROGRAM_ID],
                raw: vec![1, 2, 3],
            }],
        )
        .unwrap();

        let hub_for_route = Arc::clone(&hub);
        let db_for_route = Arc::clone(&db);
        let app = Router::new().route(
            "/ws",
            get(move |ws: WebSocketUpgrade| {
                handle_ws_upgrade(ws, Arc::clone(&hub_for_route), Arc::clone(&db_for_route))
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
        tokio::time::timeout(Duration::from_secs(2), async {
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

        let hub_for_route = Arc::clone(&hub);
        let db_for_route = Arc::clone(&db);
        let app = Router::new().route(
            "/ws",
            get(move |ws: WebSocketUpgrade| {
                handle_ws_upgrade(ws, Arc::clone(&hub_for_route), Arc::clone(&db_for_route))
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
                logs: vec!["Program Tokenkeg invoke [1]".to_string()],
                is_vote: false,
            }],
            &[LiveAccountChange {
                pubkey: acct_pk,
                slot: 400_000_001,
                lamports: 2_039_280,
                owner: SPL_TOKEN_PROGRAM_ID,
                executable: false,
                rent_epoch: 0,
                data: vec![0x00, 0xCA, 0xFE, 0x01],
            }],
        );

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
        tokio::time::timeout(Duration::from_secs(2), async {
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

        tokio::time::timeout(Duration::from_secs(2), async {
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
}
