//! HTTP JSON-RPC 2.0, read-only GET RPC, `/v1/*` REST, CORS, health, and metrics handlers
//! for the Blood Push-Edge server.
//!
//! Serves push-fed hot methods in sub-millisecond memory with zero-copy JSON-RPC `id` splicing,
//! accelerates `getBalance` / `getAccountInfo` via the dynamic account mirror, enforces
//! post-write read-your-own-writes consistency, and races write transactions regionally.

use crate::relay::SendTxOptions;
use crate::state::{now_ms, EdgeState, HotPushSnapshot, RPC_API_VERSION};
use crate::upstream::{forward_to_origin_get, forward_to_origin_rpc, OriginReply};
use axum::body::{Body, Bytes};
use axum::extract::{Path, Query, State};
use axum::http::{header, HeaderMap, HeaderName, HeaderValue, StatusCode, Uri};
use axum::response::Response;
use serde_json::{json, Value};
use std::borrow::Cow;
use std::collections::HashMap;
use std::sync::atomic::Ordering;
use std::sync::Arc;
use std::time::Instant;
use tracing::warn;

const VERSION_RESULT_JSON: &str = r#"{"solana-core":"2.2.0","feature-set":0}"#;
const HEALTH_RESULT_JSON: &str = r#""ok""#;

const CORS_ALLOW_ORIGIN: &str = "*";
const CORS_ALLOW_METHODS: &str = "GET, POST, OPTIONS";
const CORS_ALLOW_HEADERS: &str = "Content-Type, Authorization, solana-client, x-blood-bypass-cache, x-blood-after-write, x-blood-send-key, x-send-key";
const CORS_EXPOSE_HEADERS: &str = "X-Blood-Source, X-Blood-Rpc-Calls, X-Blood-Latency-Ms, X-Blood-Edge-Cache, X-Blood-Edge-Colo, X-Blood-Origin-Ms, X-Blood-Edge-Ms, X-Blood-Write-Ts, X-Blood-Relay-Winner";
const CORS_MAX_AGE: &str = "86400";

const ERR_PARSE: i64 = -32700;
const ERR_INVALID_REQUEST: i64 = -32600;
const ERR_INVALID_PARAMS: i64 = -32602;
const ERR_SERVER: i64 = -32000;

/// Zero-copy JSON-RPC 2.0 `id` splicer producing
/// `{"jsonrpc":"2.0","id":<id_raw>,"result":<result_json>}` into a single pre-allocated
/// byte buffer with zero `serde_json::Value` tree serialization.
pub fn splice_jsonrpc_result(id_raw: &str, result_json: &str) -> Bytes {
    let safe_id = if id_raw.is_empty() { "null" } else { id_raw };
    let mut buf = Vec::with_capacity(32 + safe_id.len() + result_json.len());
    buf.extend_from_slice(br#"{"jsonrpc":"2.0","id":"#);
    buf.extend_from_slice(safe_id.as_bytes());
    buf.extend_from_slice(br#","result":"#);
    buf.extend_from_slice(result_json.as_bytes());
    buf.push(b'}');
    Bytes::from(buf)
}

pub(crate) fn splice_jsonrpc_error(id_raw: &str, code: i64, message: &str) -> Bytes {
    let safe_id = if id_raw.is_empty() { "null" } else { id_raw };
    let escaped_msg = serde_json::to_string(message).unwrap_or_else(|_| "\"error\"".to_string());
    let mut ibuf = itoa::Buffer::new();
    let code_str = ibuf.format(code);
    let mut buf = Vec::with_capacity(56 + safe_id.len() + code_str.len() + escaped_msg.len());
    buf.extend_from_slice(br#"{"jsonrpc":"2.0","id":"#);
    buf.extend_from_slice(safe_id.as_bytes());
    buf.extend_from_slice(br#","error":{"code":"#);
    buf.extend_from_slice(code_str.as_bytes());
    buf.extend_from_slice(br#","message":"#);
    buf.extend_from_slice(escaped_msg.as_bytes());
    buf.extend_from_slice(b"}}");
    Bytes::from(buf)
}

pub(crate) fn id_value_to_raw(id: Option<&Value>) -> Cow<'static, str> {
    match id {
        None | Some(Value::Null) => Cow::Borrowed("null"),
        Some(Value::Number(n)) => Cow::Owned(n.to_string()),
        Some(Value::String(s)) => {
            Cow::Owned(serde_json::to_string(s).unwrap_or_else(|_| "\"\"".to_string()))
        }
        Some(_) => Cow::Borrowed("null"),
    }
}

/// Resolves a local `PUSH-HIT` result JSON slice from a fresh `HotPushSnapshot`, when eligible.
pub(crate) fn resolve_local_hot_result<'a>(
    snap: &'a HotPushSnapshot,
    method: &str,
    params: Option<&Value>,
) -> Option<&'a str> {
    match method {
        "getSlot" => Some(snap.slot_result_json.as_str()),
        "getBlockHeight" => Some(snap.block_height_result_json.as_str()),
        "getLatestBlockhash" => {
            if snap.blockhash.is_empty() {
                None
            } else {
                Some(snap.blockhash_result_json.as_str())
            }
        }
        "getVersion" => Some(VERSION_RESULT_JSON),
        "getHealth" => Some(HEALTH_RESULT_JSON),
        "blood_getLive" => Some(snap.live_v1_json.as_str()),
        "blood_getSchedule" => snap.schedule_result_json.as_deref().map(String::as_str),
        "getPriorityFeeEstimate" => {
            if is_global_priority_fee_request(params) {
                snap.fees_result_json.as_deref().map(String::as_str)
            } else {
                None
            }
        }
        "getRecentPrioritizationFees" => {
            if is_unfiltered_recent_fees_request(params) {
                snap.recent_prioritization_fees_json
                    .as_deref()
                    .map(String::as_str)
            } else {
                None
            }
        }
        _ => None,
    }
}

fn is_global_priority_fee_request(params: Option<&Value>) -> bool {
    match params {
        None | Some(Value::Null) => true,
        Some(Value::Array(arr)) => {
            if arr.is_empty() {
                return true;
            }
            if arr.len() == 1 {
                if let Some(obj) = arr[0].as_object() {
                    return !has_non_empty_account_keys(obj);
                }
                return arr[0].is_null();
            }
            false
        }
        Some(Value::Object(obj)) => !has_non_empty_account_keys(obj),
        Some(_) => false,
    }
}

fn has_non_empty_account_keys(obj: &serde_json::Map<String, Value>) -> bool {
    match obj.get("accountKeys") {
        None | Some(Value::Null) => false,
        Some(Value::Array(keys)) => !keys.is_empty(),
        Some(_) => true,
    }
}

fn is_unfiltered_recent_fees_request(params: Option<&Value>) -> bool {
    match params {
        None | Some(Value::Null) => true,
        Some(Value::Array(arr)) => {
            if arr.is_empty() {
                return true;
            }
            arr.len() == 1
                && match &arr[0] {
                    Value::Null => true,
                    Value::Array(keys) => keys.is_empty(),
                    _ => false,
                }
        }
        Some(_) => false,
    }
}

fn is_write_method(method: &str) -> bool {
    matches!(
        method,
        "sendTransaction"
            | "sendBundle"
            | "sendJitoTransaction"
            | "requestAirdrop"
            | "sendRawTransaction"
    )
}

fn is_valid_base58_pubkey(s: &str) -> bool {
    let len = s.len();
    if !(32..=44).contains(&len) {
        return false;
    }
    s.bytes().all(|b| {
        matches!(
            b,
            b'1'..=b'9' | b'A'..=b'H' | b'J'..=b'N' | b'P'..=b'Z' | b'a'..=b'k' | b'm'..=b'z'
        )
    })
}

/// Checks whether a `getBalance` or `getAccountInfo` request is eligible for the
/// dynamic base64/confirmed account mirror and returns `(is_balance, pubkey)`.
fn extract_mirror_target<'a>(method: &str, params: Option<&'a Value>) -> Option<(bool, &'a str)> {
    let is_balance = match method {
        "getBalance" => true,
        "getAccountInfo" => false,
        _ => return None,
    };

    let arr = params?.as_array()?;
    let pubkey = arr.first()?.as_str()?;
    if !is_valid_base58_pubkey(pubkey) {
        return None;
    }

    if let Some(cfg) = arr.get(1).and_then(|v| v.as_object()) {
        // Upstream mirror subscribes with `confirmed`; bypass mirror if `finalized` requested.
        if let Some(commitment) = cfg.get("commitment").and_then(|v| v.as_str()) {
            if commitment.eq_ignore_ascii_case("finalized") {
                return None;
            }
        }
        if !is_balance {
            // `dataSlice` changes returned payload length, so bypass full-account mirror.
            if cfg.get("dataSlice").is_some_and(|v| !v.is_null()) {
                return None;
            }
            if let Some(enc) = cfg.get("encoding").and_then(|v| v.as_str()) {
                if enc != "base64" {
                    return None;
                }
            }
        }
    }

    Some((is_balance, pubkey))
}

fn resolve_local_mirror_entry(
    state: &EdgeState,
    is_balance: bool,
    pubkey: &str,
) -> Option<Arc<String>> {
    let entry = state.fresh_account(pubkey)?;
    let cached_json = if is_balance {
        entry.balance_result_json.load_full()
    } else {
        entry.account_value_json.load_full()
    };
    if cached_json.is_empty() {
        None
    } else {
        Some(cached_json)
    }
}

fn resolve_local_mirror_result(
    state: &EdgeState,
    method: &str,
    params: Option<&Value>,
) -> Option<Arc<String>> {
    let (is_balance, pubkey) = extract_mirror_target(method, params)?;
    resolve_local_mirror_entry(state, is_balance, pubkey)
}

fn query_flag_true(query: Option<&str>, key: &str) -> bool {
    let Some(q) = query else {
        return false;
    };
    for pair in q.split('&') {
        let mut parts = pair.splitn(2, '=');
        let k = parts.next().unwrap_or("").trim();
        if k.eq_ignore_ascii_case(key) {
            let v = parts.next().unwrap_or("true").trim();
            if v.is_empty() || v == "1" || v.eq_ignore_ascii_case("true") {
                return true;
            }
        }
    }
    false
}

fn has_post_write_bypass(headers: &HeaderMap, now: u64, window_ms: u64) -> bool {
    if let Some(raw) = headers.get("x-blood-bypass-cache").and_then(|v| v.to_str().ok()) {
        let trimmed = raw.trim();
        if trimmed == "1" || trimmed.eq_ignore_ascii_case("true") {
            return true;
        }
    }

    if let Some(cc) = headers.get(header::CACHE_CONTROL).and_then(|v| v.to_str().ok()) {
        for directive in cc.split(',') {
            let name = directive.split('=').next().unwrap_or("").trim();
            if name.eq_ignore_ascii_case("no-cache") || name.eq_ignore_ascii_case("no-store") {
                return true;
            }
        }
    }

    if let Some(raw) = headers.get("x-blood-after-write").and_then(|v| v.to_str().ok()) {
        if parse_within_write_window(raw, now, window_ms) {
            return true;
        }
    }

    if let Some(cookie_hdr) = headers.get(header::COOKIE).and_then(|v| v.to_str().ok()) {
        for pair in cookie_hdr.split(';') {
            let trimmed = pair.trim();
            if let Some(val) = trimmed.strip_prefix("blood_w=") {
                if parse_within_write_window(val, now, window_ms) {
                    return true;
                }
            }
        }
    }

    false
}

fn parse_within_write_window(raw: &str, now: u64, window_ms: u64) -> bool {
    let Ok(ts) = raw.trim().parse::<u64>() else {
        return false;
    };
    if ts == 0 {
        return false;
    }
    now.saturating_sub(ts) <= window_ms && ts.saturating_sub(now) <= window_ms
}

fn extract_accept_encoding(headers: &HeaderMap) -> Option<&str> {
    headers
        .get(header::ACCEPT_ENCODING)
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty())
}

fn is_supported_rpc_content_type(headers: &HeaderMap) -> bool {
    let Some(raw) = headers.get(header::CONTENT_TYPE).and_then(|v| v.to_str().ok()) else {
        return true;
    };
    let mime = raw.split(';').next().unwrap_or("").trim();
    mime.is_empty()
        || mime.eq_ignore_ascii_case("application/json")
        || mime.eq_ignore_ascii_case("text/plain")
}

// ---------------------------------------------------------------------------
// Response & Telemetry Header Builders
// ---------------------------------------------------------------------------

struct ResponseMeta<'a> {
    status: StatusCode,
    colo: &'a str,
    cache_status: &'a str,
    edge_ms: f64,
    origin_ms: f64,
    latency_ms_override: Option<&'a str>,
    content_encoding: Option<&'a str>,
    cache_control: &'a str,
    write_ts: Option<u64>,
    relay_winner: Option<&'a str>,
    allow_header: Option<&'a str>,
}

fn format_ms(ms: f64) -> String {
    if !ms.is_finite() || ms <= 0.0 {
        "0.00".to_string()
    } else {
        format!("{ms:.2}")
    }
}

fn apply_cors_headers(headers: &mut HeaderMap) {
    headers.insert(
        header::ACCESS_CONTROL_ALLOW_ORIGIN,
        HeaderValue::from_static(CORS_ALLOW_ORIGIN),
    );
    headers.insert(
        header::ACCESS_CONTROL_ALLOW_METHODS,
        HeaderValue::from_static(CORS_ALLOW_METHODS),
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
        header::ACCESS_CONTROL_MAX_AGE,
        HeaderValue::from_static(CORS_MAX_AGE),
    );
}

fn build_json_response(body: Bytes, meta: ResponseMeta<'_>) -> Response {
    let mut builder = Response::builder().status(meta.status);
    let edge_ms_str = format_ms(meta.edge_ms);
    let origin_ms_str = format_ms(meta.origin_ms);
    let latency_ms_str = meta
        .latency_ms_override
        .map(ToOwned::to_owned)
        .unwrap_or_else(|| edge_ms_str.clone());

    if let Some(headers) = builder.headers_mut() {
        headers.insert(
            header::CONTENT_TYPE,
            HeaderValue::from_static("application/json"),
        );
        if let Some(enc) = meta.content_encoding {
            if let Ok(val) = HeaderValue::from_str(enc) {
                headers.insert(header::CONTENT_ENCODING, val);
            }
        }
        if let Ok(cc) = HeaderValue::from_str(meta.cache_control) {
            headers.insert(header::CACHE_CONTROL, cc);
        }
        if let Some(allow) = meta.allow_header {
            if let Ok(val) = HeaderValue::from_str(allow) {
                headers.insert(header::ALLOW, val);
            }
        }

        headers.insert(
            HeaderName::from_static("x-blood-source"),
            HeaderValue::from_static("blood-edge"),
        );
        headers.insert(
            HeaderName::from_static("x-blood-rpc-calls"),
            HeaderValue::from_static("0"),
        );
        if let Ok(v) = HeaderValue::from_str(meta.colo) {
            headers.insert(HeaderName::from_static("x-blood-edge-colo"), v);
        }
        if let Ok(v) = HeaderValue::from_str(meta.cache_status) {
            headers.insert(HeaderName::from_static("x-blood-edge-cache"), v);
        }
        if let Ok(v) = HeaderValue::from_str(&edge_ms_str) {
            headers.insert(HeaderName::from_static("x-blood-edge-ms"), v);
        }
        if let Ok(v) = HeaderValue::from_str(&origin_ms_str) {
            headers.insert(HeaderName::from_static("x-blood-origin-ms"), v);
        }
        if let Ok(v) = HeaderValue::from_str(&latency_ms_str) {
            headers.insert(HeaderName::from_static("x-blood-latency-ms"), v);
        }

        if let Some(winner) = meta.relay_winner {
            if let Ok(v) = HeaderValue::from_str(winner) {
                headers.insert(HeaderName::from_static("x-blood-relay-winner"), v);
            }
        }
        if let Some(ts) = meta.write_ts {
            let mut ibuf = itoa::Buffer::new();
            let ts_str = ibuf.format(ts);
            if let Ok(v) = HeaderValue::from_str(ts_str) {
                headers.insert(HeaderName::from_static("x-blood-write-ts"), v);
            }
            let cookie = format!("blood_w={ts_str}; Max-Age=4; Path=/; SameSite=None; Secure");
            if let Ok(v) = HeaderValue::from_str(&cookie) {
                headers.append(header::SET_COOKIE, v);
            }
        }

        apply_cors_headers(headers);
    }

    builder
        .body(Body::from(body))
        .unwrap_or_else(|_| Response::new(Body::empty()))
}

fn origin_reply_to_response(
    state: &EdgeState,
    reply: OriginReply,
    cache_status: &str,
    started: Instant,
    cache_control: &str,
) -> Response {
    let edge_ms = started.elapsed().as_secs_f64() * 1_000.0;
    build_json_response(
        reply.body,
        ResponseMeta {
            status: reply.status,
            colo: &state.config.colo,
            cache_status,
            edge_ms,
            origin_ms: reply.origin_ms,
            latency_ms_override: reply.upstream_latency_ms.as_deref(),
            content_encoding: reply.content_encoding.as_deref(),
            cache_control,
            write_ts: None,
            relay_winner: None,
            allow_header: None,
        },
    )
}

fn origin_error_response(
    state: &EdgeState,
    id_raw: &str,
    cache_status: &str,
    started: Instant,
    err: &anyhow::Error,
) -> Response {
    warn!(error = %err, "origin forwarding failed");
    let edge_ms = started.elapsed().as_secs_f64() * 1_000.0;
    let body = splice_jsonrpc_error(id_raw, ERR_SERVER, "Origin RPC unavailable");
    build_json_response(
        body,
        ResponseMeta {
            status: StatusCode::BAD_GATEWAY,
            colo: &state.config.colo,
            cache_status,
            edge_ms,
            origin_ms: edge_ms,
            latency_ms_override: None,
            content_encoding: None,
            cache_control: "no-store",
            write_ts: None,
            relay_winner: None,
            allow_header: None,
        },
    )
}

fn v1_origin_error_response(
    state: &EdgeState,
    cache_status: &str,
    started: Instant,
    err: &anyhow::Error,
) -> Response {
    warn!(error = %err, "origin REST GET failed");
    let edge_ms = started.elapsed().as_secs_f64() * 1_000.0;
    let body = Bytes::from_static(br#"{"ok":false,"error":"Origin unavailable"}"#);
    build_json_response(
        body,
        ResponseMeta {
            status: StatusCode::BAD_GATEWAY,
            colo: &state.config.colo,
            cache_status,
            edge_ms,
            origin_ms: edge_ms,
            latency_ms_override: None,
            content_encoding: None,
            cache_control: "no-store",
            write_ts: None,
            relay_winner: None,
            allow_header: None,
        },
    )
}

// ---------------------------------------------------------------------------
// Account Mirror Seeding on Cold Miss
// ---------------------------------------------------------------------------

fn seed_account_mirror_from_origin(
    state: &EdgeState,
    pubkey: &str,
    is_balance: bool,
    body: &Bytes,
) {
    let Ok(parsed) = serde_json::from_slice::<Value>(body) else {
        return;
    };
    if parsed.get("error").is_some_and(|v| !v.is_null()) {
        return;
    }
    let Some(result) = parsed.get("result") else {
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

    let now = now_ms();

    // Registers the placeholder entry in `state.accounts` (when under `hot_account_max`)
    // and queues upstream `accountSubscribe` for future mutations.
    state.request_account_mirror(pubkey);

    let Some(entry) = state.accounts.get(pubkey) else {
        return;
    };

    if is_balance {
        let Some(lamports) = value.as_u64() else {
            return;
        };
        let balance_json = format!(
            r#"{{"context":{{"apiVersion":"{RPC_API_VERSION}","slot":{slot}}},"value":{lamports}}}"#
        );
        entry.balance_result_json.store(Arc::new(balance_json));
        entry.slot.store(slot, Ordering::Release);
        entry.lamports.store(lamports, Ordering::Release);
        entry.updated_at_ms.store(now, Ordering::Release);
        entry.touch(now);
    } else {
        entry.update_from_notification(slot, value, now);
        entry.touch(now);
    }
}

// ---------------------------------------------------------------------------
// Core JSON-RPC Execution Engine (shared by POST and read-only GET)
// ---------------------------------------------------------------------------

async fn dispatch_rpc_payload(
    state: &EdgeState,
    headers: &HeaderMap,
    query: Option<&str>,
    body: Bytes,
    started: Instant,
) -> Response {
    state.metrics.total_requests.fetch_add(1, Ordering::Relaxed);

    let parsed: Value = match serde_json::from_slice(&body) {
        Ok(v) => v,
        Err(_) => {
            let edge_ms = started.elapsed().as_secs_f64() * 1_000.0;
            return build_json_response(
                splice_jsonrpc_error("null", ERR_PARSE, "Parse error"),
                ResponseMeta {
                    status: StatusCode::BAD_REQUEST,
                    colo: &state.config.colo,
                    cache_status: "EDGE-ERROR",
                    edge_ms,
                    origin_ms: 0.0,
                    latency_ms_override: None,
                    content_encoding: None,
                    cache_control: "no-store",
                    write_ts: None,
                    relay_winner: None,
                    allow_header: None,
                },
            );
        }
    };

    let now = now_ms();
    let bypass_write = has_post_write_bypass(headers, now, state.config.post_write_bypass_ms);
    let accept_encoding = extract_accept_encoding(headers);

    match parsed {
        Value::Array(items) => {
            handle_batch_rpc(state, items, body, bypass_write, accept_encoding, started).await
        }
        Value::Object(obj) => {
            handle_single_rpc(
                state,
                obj,
                query,
                body,
                bypass_write,
                accept_encoding,
                started,
            )
            .await
        }
        _ => {
            let edge_ms = started.elapsed().as_secs_f64() * 1_000.0;
            build_json_response(
                splice_jsonrpc_error("null", ERR_INVALID_REQUEST, "Invalid Request"),
                ResponseMeta {
                    status: StatusCode::BAD_REQUEST,
                    colo: &state.config.colo,
                    cache_status: "EDGE-ERROR",
                    edge_ms,
                    origin_ms: 0.0,
                    latency_ms_override: None,
                    content_encoding: None,
                    cache_control: "no-store",
                    write_ts: None,
                    relay_winner: None,
                    allow_header: None,
                },
            )
        }
    }
}

async fn handle_single_rpc(
    state: &EdgeState,
    obj: serde_json::Map<String, Value>,
    query: Option<&str>,
    raw_body: Bytes,
    bypass_write: bool,
    accept_encoding: Option<&str>,
    started: Instant,
) -> Response {
    let id_raw = id_value_to_raw(obj.get("id"));
    let Some(method) = obj.get("method").and_then(|v| v.as_str()) else {
        let edge_ms = started.elapsed().as_secs_f64() * 1_000.0;
        return build_json_response(
            splice_jsonrpc_error(&id_raw, ERR_INVALID_REQUEST, "Invalid Request: missing method"),
            ResponseMeta {
                status: StatusCode::BAD_REQUEST,
                colo: &state.config.colo,
                cache_status: "EDGE-ERROR",
                edge_ms,
                origin_ms: 0.0,
                latency_ms_override: None,
                content_encoding: None,
                cache_control: "no-store",
                write_ts: None,
                relay_winner: None,
                allow_header: None,
            },
        );
    };
    let params = obj.get("params");

    // 1. Regional write relay racing (`sendTransaction`, `sendBundle`).
    if method == "sendTransaction" || method == "sendBundle" {
        state.metrics.relay_races.fetch_add(1, Ordering::Relaxed);
        let send_key = state
            .config
            .relay_send_key
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let outcome = if method == "sendTransaction" {
            let mut send_opts = SendTxOptions::from_params(params);
            if query_flag_true(query, "bundleOnly") || query_flag_true(query, "bundle_only") {
                send_opts.bundle_only = true;
            }
            if query_flag_true(query, "jitoOnly") || query_flag_true(query, "jito_only") {
                send_opts.jito_only = true;
            }
            state
                .relay
                .race_send_transaction_with_options(
                    raw_body,
                    &state.config.origin_http_url,
                    send_key,
                    send_opts,
                )
                .await
        } else {
            state
                .relay
                .race_send_bundle(raw_body, &state.config.origin_http_url, send_key)
                .await
        };

        let winner_lower = outcome.winner.to_ascii_lowercase();
        if !outcome.status.is_success() || winner_lower == "error" || winner_lower == "none" {
            state.metrics.relay_errors.fetch_add(1, Ordering::Relaxed);
        } else if winner_lower.contains("jito") {
            state
                .metrics
                .relay_jito_wins
                .fetch_add(1, Ordering::Relaxed);
        } else {
            state
                .metrics
                .relay_origin_wins
                .fetch_add(1, Ordering::Relaxed);
        }

        let write_ts = now_ms();
        let edge_ms = started.elapsed().as_secs_f64() * 1_000.0;
        return build_json_response(
            outcome.body,
            ResponseMeta {
                status: outcome.status,
                colo: &state.config.colo,
                cache_status: "RELAY-WRITE",
                edge_ms,
                origin_ms: outcome.latency_ms,
                latency_ms_override: None,
                content_encoding: None,
                cache_control: "no-store",
                write_ts: Some(write_ts),
                relay_winner: Some(&outcome.winner),
                allow_header: None,
            },
        );
    }

    // 2. Post-write read-your-own-writes bypass: forward directly to warm HTTP/2 origin.
    if bypass_write {
        state
            .metrics
            .post_write_bypasses
            .fetch_add(1, Ordering::Relaxed);
        return match forward_to_origin_rpc(state, raw_body, accept_encoding).await {
            Ok(reply) => {
                origin_reply_to_response(state, reply, "BYPASS-WRITE", started, "no-store")
            }
            Err(err) => origin_error_response(state, &id_raw, "BYPASS-WRITE", started, &err),
        };
    }

    // 3. Local push-fed hot methods (`PUSH-HIT`, zero origin latency).
    if let Some(snap) = state.fresh_hot() {
        if let Some(result_json) = resolve_local_hot_result(&snap, method, params) {
            state.metrics.push_hits.fetch_add(1, Ordering::Relaxed);
            let payload = splice_jsonrpc_result(&id_raw, result_json);
            let edge_ms = started.elapsed().as_secs_f64() * 1_000.0;
            return build_json_response(
                payload,
                ResponseMeta {
                    status: StatusCode::OK,
                    colo: &state.config.colo,
                    cache_status: "PUSH-HIT",
                    edge_ms,
                    origin_ms: 0.0,
                    latency_ms_override: None,
                    content_encoding: None,
                    cache_control: "no-store",
                    write_ts: None,
                    relay_winner: None,
                    allow_header: None,
                },
            );
        }
    }

    // 4. Dynamic Account Mirror (`getBalance`, `getAccountInfo` with base64/default encoding).
    if let Some((is_balance, pubkey)) = extract_mirror_target(method, params) {
        if let Some(cached_json) = resolve_local_mirror_entry(state, is_balance, pubkey) {
            state.metrics.mirror_hits.fetch_add(1, Ordering::Relaxed);
            let payload = splice_jsonrpc_result(&id_raw, &cached_json);
            let edge_ms = started.elapsed().as_secs_f64() * 1_000.0;
            return build_json_response(
                payload,
                ResponseMeta {
                    status: StatusCode::OK,
                    colo: &state.config.colo,
                    cache_status: "PUSH-MIRROR-HIT",
                    edge_ms,
                    origin_ms: 0.0,
                    latency_ms_override: None,
                    content_encoding: None,
                    cache_control: "no-store",
                    write_ts: None,
                    relay_winner: None,
                    allow_header: None,
                },
            );
        }

        // Mirror miss: forward uncompressed so we can parse and seed the account mirror immediately.
        state
            .metrics
            .origin_fallbacks
            .fetch_add(1, Ordering::Relaxed);
        return match forward_to_origin_rpc(state, raw_body, None).await {
            Ok(reply) => {
                if reply.status == StatusCode::OK && reply.content_encoding.is_none() {
                    seed_account_mirror_from_origin(state, pubkey, is_balance, &reply.body);
                }
                origin_reply_to_response(state, reply, "ORIGIN-FALLBACK", started, "no-store")
            }
            Err(err) => origin_error_response(state, &id_raw, "ORIGIN-FALLBACK", started, &err),
        };
    }

    // 5. Cold fallback to warm HTTP/2 origin.
    state
        .metrics
        .origin_fallbacks
        .fetch_add(1, Ordering::Relaxed);
    match forward_to_origin_rpc(state, raw_body, accept_encoding).await {
        Ok(reply) => origin_reply_to_response(state, reply, "ORIGIN-FALLBACK", started, "no-store"),
        Err(err) => origin_error_response(state, &id_raw, "ORIGIN-FALLBACK", started, &err),
    }
}

async fn handle_batch_rpc(
    state: &EdgeState,
    items: Vec<Value>,
    raw_body: Bytes,
    bypass_write: bool,
    accept_encoding: Option<&str>,
    started: Instant,
) -> Response {
    if items.is_empty() {
        let edge_ms = started.elapsed().as_secs_f64() * 1_000.0;
        return build_json_response(
            splice_jsonrpc_error("null", ERR_INVALID_REQUEST, "Invalid Request: empty batch"),
            ResponseMeta {
                status: StatusCode::BAD_REQUEST,
                colo: &state.config.colo,
                cache_status: "EDGE-ERROR",
                edge_ms,
                origin_ms: 0.0,
                latency_ms_override: None,
                content_encoding: None,
                cache_control: "no-store",
                write_ts: None,
                relay_winner: None,
                allow_header: None,
            },
        );
    }

    if !bypass_write {
        if let Some(snap) = state.fresh_hot() {
            let mut local_responses: Vec<Bytes> = Vec::with_capacity(items.len());
            let mut hot_count: u64 = 0;
            let mut mirror_count: u64 = 0;
            let mut all_local = true;

            for item in &items {
                let Some(obj) = item.as_object() else {
                    all_local = false;
                    break;
                };
                let Some(method) = obj.get("method").and_then(|v| v.as_str()) else {
                    all_local = false;
                    break;
                };
                let params = obj.get("params");
                let id_raw = id_value_to_raw(obj.get("id"));

                if let Some(result_json) = resolve_local_hot_result(&snap, method, params) {
                    local_responses.push(splice_jsonrpc_result(&id_raw, result_json));
                    hot_count += 1;
                } else if let Some(cached_json) = resolve_local_mirror_result(state, method, params)
                {
                    local_responses.push(splice_jsonrpc_result(&id_raw, &cached_json));
                    mirror_count += 1;
                } else {
                    all_local = false;
                    break;
                }
            }

            if all_local {
                let total_len: usize =
                    local_responses.iter().map(|b| b.len() + 1).sum::<usize>() + 2;
                let mut out = Vec::with_capacity(total_len);
                out.push(b'[');
                for (idx, part) in local_responses.iter().enumerate() {
                    if idx > 0 {
                        out.push(b',');
                    }
                    out.extend_from_slice(part);
                }
                out.push(b']');

                if hot_count > 0 {
                    state
                        .metrics
                        .push_hits
                        .fetch_add(hot_count, Ordering::Relaxed);
                }
                if mirror_count > 0 {
                    state
                        .metrics
                        .mirror_hits
                        .fetch_add(mirror_count, Ordering::Relaxed);
                }
                let cache_status = if mirror_count > 0 {
                    "PUSH-MIRROR-HIT"
                } else {
                    "PUSH-HIT"
                };
                let edge_ms = started.elapsed().as_secs_f64() * 1_000.0;
                return build_json_response(
                    Bytes::from(out),
                    ResponseMeta {
                        status: StatusCode::OK,
                        colo: &state.config.colo,
                        cache_status,
                        edge_ms,
                        origin_ms: 0.0,
                        latency_ms_override: None,
                        content_encoding: None,
                        cache_control: "no-store",
                        write_ts: None,
                        relay_winner: None,
                        allow_header: None,
                    },
                );
            }
        }
    }

    let cache_status = if bypass_write {
        state
            .metrics
            .post_write_bypasses
            .fetch_add(1, Ordering::Relaxed);
        "BYPASS-WRITE"
    } else {
        state
            .metrics
            .origin_fallbacks
            .fetch_add(1, Ordering::Relaxed);
        "ORIGIN-FALLBACK"
    };

    match forward_to_origin_rpc(state, raw_body, accept_encoding).await {
        Ok(reply) => origin_reply_to_response(state, reply, cache_status, started, "no-store"),
        Err(err) => origin_error_response(state, "null", cache_status, started, &err),
    }
}

// ---------------------------------------------------------------------------
// Public Axum Handlers
// ---------------------------------------------------------------------------

/// `POST /`, `POST /rpc`, `POST /state/rpc` JSON-RPC 2.0 handler.
/// Accepts both `application/json` and `text/plain` to avoid browser CORS preflight overhead.
pub async fn handle_rpc_post(
    State(state): State<Arc<EdgeState>>,
    uri: Uri,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let started = Instant::now();
    if !is_supported_rpc_content_type(&headers) {
        let edge_ms = started.elapsed().as_secs_f64() * 1_000.0;
        return build_json_response(
            splice_jsonrpc_error(
                "null",
                ERR_INVALID_REQUEST,
                "Unsupported Content-Type; use application/json or text/plain",
            ),
            ResponseMeta {
                status: StatusCode::UNSUPPORTED_MEDIA_TYPE,
                colo: &state.config.colo,
                cache_status: "EDGE-ERROR",
                edge_ms,
                origin_ms: 0.0,
                latency_ms_override: None,
                content_encoding: None,
                cache_control: "no-store",
                write_ts: None,
                relay_winner: None,
                allow_header: None,
            },
        );
    }

    dispatch_rpc_payload(&state, &headers, uri.query(), body, started).await
}

/// Read-only `GET /rpc?m=<method>&p=<json_params>&id=<id>` handler.
/// Rejects write methods (`sendTransaction`, `sendBundle`, `requestAirdrop`, etc.) with `405`.
pub async fn handle_rpc_get(
    State(state): State<Arc<EdgeState>>,
    headers: HeaderMap,
    Query(params): Query<HashMap<String, String>>,
) -> Response {
    let started = Instant::now();
    let Some(method) = params
        .get("m")
        .map(|s| s.trim())
        .filter(|s| !s.is_empty())
    else {
        return handle_edge_health(State(state)).await;
    };

    let id_val = parse_get_rpc_id(params.get("id").map(String::as_str));
    let id_raw = id_value_to_raw(Some(&id_val));

    if is_write_method(method) {
        let edge_ms = started.elapsed().as_secs_f64() * 1_000.0;
        return build_json_response(
            splice_jsonrpc_error(
                &id_raw,
                ERR_INVALID_REQUEST,
                "Write RPC methods are not allowed on GET; use POST",
            ),
            ResponseMeta {
                status: StatusCode::METHOD_NOT_ALLOWED,
                colo: &state.config.colo,
                cache_status: "EDGE-ERROR",
                edge_ms,
                origin_ms: 0.0,
                latency_ms_override: None,
                content_encoding: None,
                cache_control: "no-store",
                write_ts: None,
                relay_winner: None,
                allow_header: Some("POST, OPTIONS"),
            },
        );
    }

    let raw_params = params
        .get("p")
        .or_else(|| params.get("params"))
        .map(|s| s.trim())
        .filter(|s| !s.is_empty());

    let parsed_params: Value = match raw_params {
        None => Value::Array(Vec::new()),
        Some(p_str) => match serde_json::from_str::<Value>(p_str) {
            Ok(v @ (Value::Array(_) | Value::Object(_))) => v,
            _ => {
                let edge_ms = started.elapsed().as_secs_f64() * 1_000.0;
                return build_json_response(
                    splice_jsonrpc_error(
                        &id_raw,
                        ERR_INVALID_PARAMS,
                        "Invalid params query value; expected JSON array or object",
                    ),
                    ResponseMeta {
                        status: StatusCode::BAD_REQUEST,
                        colo: &state.config.colo,
                        cache_status: "EDGE-ERROR",
                        edge_ms,
                        origin_ms: 0.0,
                        latency_ms_override: None,
                        content_encoding: None,
                        cache_control: "no-store",
                        write_ts: None,
                        relay_winner: None,
                        allow_header: None,
                    },
                );
            }
        },
    };

    let synthetic = json!({
        "jsonrpc": "2.0",
        "id": id_val,
        "method": method,
        "params": parsed_params,
    });
    let body = Bytes::from(synthetic.to_string());
    dispatch_rpc_payload(&state, &headers, None, body, started).await
}

fn parse_get_rpc_id(raw: Option<&str>) -> Value {
    let Some(trimmed) = raw.map(str::trim).filter(|s| !s.is_empty()) else {
        return Value::Number(1.into());
    };
    if trimmed == "null" {
        return Value::Null;
    }
    if let Ok(n) = trimmed.parse::<i64>() {
        return Value::Number(n.into());
    }
    if let Ok(n) = trimmed.parse::<u64>() {
        return Value::Number(n.into());
    }
    if trimmed.starts_with('"') && trimmed.ends_with('"') {
        if let Ok(Value::String(s)) = serde_json::from_str::<Value>(trimmed) {
            return Value::String(s);
        }
    }
    Value::String(trimmed.to_string())
}

/// Zero-origin `OPTIONS` CORS preflight handler.
pub async fn handle_cors_preflight() -> Response {
    let mut builder = Response::builder().status(StatusCode::NO_CONTENT);
    if let Some(headers) = builder.headers_mut() {
        apply_cors_headers(headers);
        headers.insert(
            HeaderName::from_static("x-blood-source"),
            HeaderValue::from_static("blood-edge"),
        );
        headers.insert(
            HeaderName::from_static("x-blood-rpc-calls"),
            HeaderValue::from_static("0"),
        );
        headers.insert(
            HeaderName::from_static("x-blood-edge-cache"),
            HeaderValue::from_static("PREFLIGHT"),
        );
        headers.insert(
            HeaderName::from_static("x-blood-edge-ms"),
            HeaderValue::from_static("0.00"),
        );
        headers.insert(
            HeaderName::from_static("x-blood-origin-ms"),
            HeaderValue::from_static("0.00"),
        );
        headers.insert(
            HeaderName::from_static("x-blood-latency-ms"),
            HeaderValue::from_static("0.00"),
        );
    }
    builder
        .body(Body::empty())
        .unwrap_or_else(|_| Response::new(Body::empty()))
}

// ---------------------------------------------------------------------------
// `/v1/*` REST Handlers
// ---------------------------------------------------------------------------

async fn serve_v1_origin_fallback(
    state: &EdgeState,
    headers: &HeaderMap,
    path_and_query: &str,
    bypass_write: bool,
    cache_control: &str,
    started: Instant,
) -> Response {
    let cache_status = if bypass_write {
        state
            .metrics
            .post_write_bypasses
            .fetch_add(1, Ordering::Relaxed);
        "BYPASS-WRITE"
    } else {
        state
            .metrics
            .origin_fallbacks
            .fetch_add(1, Ordering::Relaxed);
        "ORIGIN-FALLBACK"
    };
    let accept_encoding = extract_accept_encoding(headers);
    match forward_to_origin_get(state, path_and_query, accept_encoding).await {
        Ok(reply) => origin_reply_to_response(state, reply, cache_status, started, cache_control),
        Err(err) => v1_origin_error_response(state, cache_status, started, &err),
    }
}

fn serve_v1_push_hit(
    state: &EdgeState,
    body_str: &str,
    cache_control: &str,
    started: Instant,
) -> Response {
    state.metrics.push_hits.fetch_add(1, Ordering::Relaxed);
    let edge_ms = started.elapsed().as_secs_f64() * 1_000.0;
    build_json_response(
        Bytes::copy_from_slice(body_str.as_bytes()),
        ResponseMeta {
            status: StatusCode::OK,
            colo: &state.config.colo,
            cache_status: "PUSH-HIT",
            edge_ms,
            origin_ms: 0.0,
            latency_ms_override: None,
            content_encoding: None,
            cache_control,
            write_ts: None,
            relay_winner: None,
            allow_header: None,
        },
    )
}

/// `GET /v1/slot`
pub async fn handle_v1_slot(State(state): State<Arc<EdgeState>>, headers: HeaderMap) -> Response {
    let started = Instant::now();
    state.metrics.total_requests.fetch_add(1, Ordering::Relaxed);
    let bypass = has_post_write_bypass(&headers, now_ms(), state.config.post_write_bypass_ms);
    if !bypass {
        if let Some(snap) = state.fresh_hot() {
            return serve_v1_push_hit(&state, &snap.slot_v1_json, "no-store", started);
        }
    }
    serve_v1_origin_fallback(&state, &headers, "/v1/slot", bypass, "no-store", started).await
}

/// `GET /v1/blockhash`
pub async fn handle_v1_blockhash(
    State(state): State<Arc<EdgeState>>,
    headers: HeaderMap,
) -> Response {
    let started = Instant::now();
    state.metrics.total_requests.fetch_add(1, Ordering::Relaxed);
    const CC: &str = "public, max-age=1, stale-while-revalidate=2";
    let bypass = has_post_write_bypass(&headers, now_ms(), state.config.post_write_bypass_ms);
    if !bypass {
        if let Some(snap) = state.fresh_hot() {
            if !snap.blockhash.is_empty() {
                return serve_v1_push_hit(&state, &snap.blockhash_result_json, CC, started);
            }
        }
    }
    serve_v1_origin_fallback(&state, &headers, "/v1/blockhash", bypass, CC, started).await
}

/// `GET /v1/fees`
pub async fn handle_v1_fees(
    State(state): State<Arc<EdgeState>>,
    headers: HeaderMap,
    Query(params): Query<HashMap<String, String>>,
) -> Response {
    let started = Instant::now();
    state.metrics.total_requests.fetch_add(1, Ordering::Relaxed);
    const CC: &str = "public, max-age=1, stale-while-revalidate=3";
    let bypass = has_post_write_bypass(&headers, now_ms(), state.config.post_write_bypass_ms);
    let account_filter = params
        .get("account")
        .map(|s| s.trim())
        .filter(|s| !s.is_empty());

    if !bypass && account_filter.is_none() {
        if let Some(snap) = state.fresh_hot() {
            if let Some(ref fees_json) = snap.fees_result_json {
                return serve_v1_push_hit(&state, fees_json, CC, started);
            }
        }
    }

    let path = match account_filter {
        Some(acct) => format!("/v1/fees?account={acct}"),
        None => "/v1/fees".to_string(),
    };
    serve_v1_origin_fallback(&state, &headers, &path, bypass, CC, started).await
}

/// `GET /v1/schedule`
pub async fn handle_v1_schedule(
    State(state): State<Arc<EdgeState>>,
    headers: HeaderMap,
) -> Response {
    let started = Instant::now();
    state.metrics.total_requests.fetch_add(1, Ordering::Relaxed);
    const CC: &str = "public, max-age=5, stale-while-revalidate=30";
    let bypass = has_post_write_bypass(&headers, now_ms(), state.config.post_write_bypass_ms);
    if !bypass {
        if let Some(snap) = state.fresh_hot() {
            if let Some(ref sched_json) = snap.schedule_result_json {
                return serve_v1_push_hit(&state, sched_json, CC, started);
            }
        }
    }
    serve_v1_origin_fallback(&state, &headers, "/v1/schedule", bypass, CC, started).await
}

/// `GET /v1/live`
pub async fn handle_v1_live(State(state): State<Arc<EdgeState>>, headers: HeaderMap) -> Response {
    let started = Instant::now();
    state.metrics.total_requests.fetch_add(1, Ordering::Relaxed);
    const CC: &str = "public, max-age=1, stale-while-revalidate=3";
    let bypass = has_post_write_bypass(&headers, now_ms(), state.config.post_write_bypass_ms);
    if !bypass {
        if let Some(snap) = state.fresh_hot() {
            return serve_v1_push_hit(&state, &snap.live_v1_json, CC, started);
        }
    }
    serve_v1_origin_fallback(&state, &headers, "/v1/live", bypass, CC, started).await
}

/// `GET /v1/overview` (warm HTTP/2 passthrough)
pub async fn handle_v1_overview(
    State(state): State<Arc<EdgeState>>,
    headers: HeaderMap,
) -> Response {
    let started = Instant::now();
    state.metrics.total_requests.fetch_add(1, Ordering::Relaxed);
    const CC: &str = "public, max-age=1, stale-while-revalidate=3";
    serve_v1_origin_fallback(&state, &headers, "/v1/overview", false, CC, started).await
}

/// `GET /v1/tx/:sig` (warm HTTP/2 passthrough)
pub async fn handle_v1_tx(
    State(state): State<Arc<EdgeState>>,
    headers: HeaderMap,
    Path(sig): Path<String>,
) -> Response {
    let started = Instant::now();
    state.metrics.total_requests.fetch_add(1, Ordering::Relaxed);
    const CC: &str = "public, max-age=60, s-maxage=86400, immutable";
    let path = format!("/v1/tx/{sig}");
    serve_v1_origin_fallback(&state, &headers, &path, false, CC, started).await
}

/// `GET /v1/block/:slot` (warm HTTP/2 passthrough)
pub async fn handle_v1_block(
    State(state): State<Arc<EdgeState>>,
    headers: HeaderMap,
    Path(slot): Path<String>,
) -> Response {
    let started = Instant::now();
    state.metrics.total_requests.fetch_add(1, Ordering::Relaxed);
    const CC: &str = "public, max-age=60, s-maxage=86400, immutable";
    let path = format!("/v1/block/{slot}");
    serve_v1_origin_fallback(&state, &headers, &path, false, CC, started).await
}

// ---------------------------------------------------------------------------
// Edge Health & Metrics Handlers
// ---------------------------------------------------------------------------

/// `GET /edge/health` (and non-WS `GET /` info response)
pub async fn handle_edge_health(State(state): State<Arc<EdgeState>>) -> Response {
    let started = Instant::now();
    let hot_age_ms = state.hot_age_ms();
    let fresh = state.fresh_hot().is_some();
    let ws_connected = state.metrics.ws_connected.load(Ordering::Acquire);
    let current_slot = state.metrics.current_slot.load(Ordering::Acquire);

    let payload = json!({
        "ok": true,
        "service": "blood-edge",
        "colo": state.config.colo,
        "wsConnected": ws_connected,
        "fresh": fresh,
        "hotAgeMs": hot_age_ms,
        "slot": current_slot,
        "mirroredAccounts": state.accounts.len(),
        "relay": state.relay.status_json(),
    });
    let body = Bytes::from(payload.to_string());
    let edge_ms = started.elapsed().as_secs_f64() * 1_000.0;

    build_json_response(
        body,
        ResponseMeta {
            status: StatusCode::OK,
            colo: &state.config.colo,
            cache_status: if fresh { "PUSH-HIT" } else { "COLD" },
            edge_ms,
            origin_ms: 0.0,
            latency_ms_override: None,
            content_encoding: None,
            cache_control: "no-store",
            write_ts: None,
            relay_winner: None,
            allow_header: None,
        },
    )
}

/// `GET /edge/metrics`
pub async fn handle_edge_metrics(State(state): State<Arc<EdgeState>>) -> Response {
    let started = Instant::now();
    let hot_age_ms = state.hot_age_ms();
    let snapshot = state.metrics.snapshot_json(
        &state.config.colo,
        state.accounts.len(),
        hot_age_ms,
        state.relay.status_json(),
    );
    let body = Bytes::from(snapshot.to_string());
    let edge_ms = started.elapsed().as_secs_f64() * 1_000.0;

    build_json_response(
        body,
        ResponseMeta {
            status: StatusCode::OK,
            colo: &state.config.colo,
            cache_status: "PUSH-HIT",
            edge_ms,
            origin_ms: 0.0,
            latency_ms_override: None,
            content_encoding: None,
            cache_control: "no-store",
            write_ts: None,
            relay_winner: None,
            allow_header: None,
        },
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn splice_jsonrpc_result_handles_numeric_string_and_null_ids() {
        assert_eq!(
            splice_jsonrpc_result("42", "320000123"),
            Bytes::from_static(br#"{"jsonrpc":"2.0","id":42,"result":320000123}"#)
        );
        assert_eq!(
            splice_jsonrpc_result(r#""req-1""#, r#""ok""#),
            Bytes::from_static(br#"{"jsonrpc":"2.0","id":"req-1","result":"ok"}"#)
        );
        assert_eq!(
            splice_jsonrpc_result("", "null"),
            Bytes::from_static(br#"{"jsonrpc":"2.0","id":null,"result":null}"#)
        );
    }

    #[test]
    fn post_write_bypass_detects_header_cookie_and_explicit_flag() {
        let mut h = HeaderMap::new();
        assert!(!has_post_write_bypass(&h, 10_000, 2_500));

        h.insert("x-blood-after-write", HeaderValue::from_static("8500"));
        assert!(has_post_write_bypass(&h, 10_000, 2_500));
        assert!(!has_post_write_bypass(&h, 15_000, 2_500));

        let mut h2 = HeaderMap::new();
        h2.insert(
            header::COOKIE,
            HeaderValue::from_static("foo=bar; blood_w=9200; baz=1"),
        );
        assert!(has_post_write_bypass(&h2, 10_000, 2_500));
        assert!(!has_post_write_bypass(&h2, 13_000, 2_500));

        let mut h3 = HeaderMap::new();
        h3.insert("x-blood-bypass-cache", HeaderValue::from_static("1"));
        assert!(has_post_write_bypass(&h3, 999_999, 2_500));
    }

    #[test]
    fn mirror_target_respects_encoding_and_commitment() {
        let pk = "11111111111111111111111111111111";
        assert_eq!(
            extract_mirror_target("getBalance", Some(&json!([pk]))),
            Some((true, pk))
        );
        assert_eq!(
            extract_mirror_target("getAccountInfo", Some(&json!([pk]))),
            Some((false, pk))
        );
        assert_eq!(
            extract_mirror_target("getAccountInfo", Some(&json!([pk, {"encoding": "base64"}]))),
            Some((false, pk))
        );
        assert_eq!(
            extract_mirror_target(
                "getAccountInfo",
                Some(&json!([pk, {"encoding": "jsonParsed"}]))
            ),
            None
        );
        assert_eq!(
            extract_mirror_target(
                "getAccountInfo",
                Some(&json!([pk, {"commitment": "finalized"}]))
            ),
            None
        );
    }

    #[test]
    fn priority_fee_global_detection_checks_account_keys() {
        assert!(is_global_priority_fee_request(None));
        assert!(is_global_priority_fee_request(Some(&json!([]))));
        assert!(is_global_priority_fee_request(Some(&json!([{}]))));
        assert!(is_global_priority_fee_request(Some(&json!([{"accountKeys": []}]))));
        assert!(!is_global_priority_fee_request(Some(
            &json!([{"accountKeys": ["11111111111111111111111111111111"]}])
        )));
    }

    #[test]
    fn query_flag_true_parses_bundle_only_flags() {
        assert!(query_flag_true(Some("bundleOnly=true"), "bundleOnly"));
        assert!(query_flag_true(Some("foo=1&bundleOnly=1"), "bundleOnly"));
        assert!(query_flag_true(Some("bundleOnly"), "bundleOnly"));
        assert!(!query_flag_true(Some("bundleOnly=false"), "bundleOnly"));
        assert!(!query_flag_true(Some("bundleOnly=0"), "bundleOnly"));
        assert!(!query_flag_true(None, "bundleOnly"));
    }
}
