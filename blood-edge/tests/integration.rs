//! End-to-end integration tests for `blood-edge` (Push-Edge + Regional Write-Relay).
//!
//! Each test spins up hermetic loopback mock Amsterdam origin (HTTP + WebSocket) and,
//! where needed, a mock regional Jito Block Engine alongside a real `blood-edge` Axum
//! server bound to `127.0.0.1:0`, verifying:
//! 1. Zero-origin-call `PUSH-HIT` hot methods, `/v1/*`, `GET /rpc`, `text/plain` zero-preflight,
//!    exact JSON-RPC `id` splicing, and `405 Method Not Allowed` for write methods on `GET /rpc`.
//! 2. Dynamic on-demand `accountSubscribe` mirroring on cold `getBalance` misses -> `PUSH-MIRROR-HIT`.
//! 3. Post-write consistency bypass (`X-Blood-Write-Ts`, `Set-Cookie: blood_w=`, `x-blood-after-write`,
//!    `Cookie: blood_w=`) -> `BYPASS-WRITE`.
//! 4. Graceful `ORIGIN-FALLBACK` when upstream WS is unreachable or pushed state ages past `stale_max_age_ms`.
//! 5. Regional write-relay racing (`local-jito:...` vs `origin-prophet`), HTTP `429` cooldown marking
//!    (`is_endpoint_in_cooldown(0)`), and `sendBundle` racing.
//! 6. Downstream `/ws` serving local `bloodStateSubscribe` notifications and multiplexed `getSlot`
//!    directly out of `blood-edge` RAM.

use axum::extract::ws::{Message as AxumWsMessage, WebSocket, WebSocketUpgrade};
use axum::extract::State;
use axum::http::{HeaderMap, HeaderValue, StatusCode, Uri};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::Router;
use blood_edge::config::EdgeConfig;
use blood_edge::relay::{
    JITO_AMSTERDAM, JITO_FRANKFURT, JITO_LONDON, JITO_SINGAPORE, JITO_TOKYO,
};
use blood_edge::state::EdgeState;
use blood_edge::{build_app, upstream};
use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Value};
use std::net::SocketAddr;
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::net::TcpListener;
use tokio::sync::{broadcast, Mutex};
use tokio::time::{sleep, timeout};
use tokio_tungstenite::tungstenite::Message as ClientWsMessage;

const PUSHED_SLOT: u64 = 487_529_999;
const PUSHED_BLOCK_HEIGHT: u64 = 465_529_000;
const PUSHED_BLOCKHASH: &str = "DsDBLeuRGkExampleBlockhash111111111111111111";
const PUSHED_LAST_VALID_BLOCK_HEIGHT: u64 = 465_529_300;
const ACCOUNT_PUSH_SLOT: u64 = 487_530_001;
const ACCOUNT_PUSH_LAMPORTS: u64 = 987_654_321;
const ORIGIN_INITIAL_BALANCE: u64 = 111;
const ORIGIN_FALLBACK_SLOT: u64 = 487_530_555;

const SAMPLE_PUBKEY: &str = "96gYZGLnJYVFmbjzopPSU6QiEV5fGqZNyN9nmNhvrZU5";
// 120-byte dummy transaction payload encoded as standard base64 (160 chars).
const SAMPLE_TX_BASE64: &str = "AQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
const ORIGIN_TX_SIG: &str = "5OriginProphetSig111111111111111111111111111111111111111111111111111111111111111111111111";
const JITO_TX_SIG: &str = "4LocalJitoWinnerSig1111111111111111111111111111111111111111111111111111111111111111111111";
const ORIGIN_BUNDLE_ID: &str = "8OriginProphetBundleId111111111111111111111111111111111111111111";
const JITO_BUNDLE_ID: &str = "9LocalJitoBundleId1111111111111111111111111111111111111111111111";

// ---------------------------------------------------------------------------
// Mock Amsterdam Origin (HTTP + WebSocket)
// ---------------------------------------------------------------------------

struct MockOriginState {
    http_calls: AtomicUsize,
    account_subs: AtomicUsize,
    delay_ms: AtomicU64,
    origin_slot: AtomicU64,
    origin_balance: AtomicU64,
    push_tx: broadcast::Sender<String>,
}

impl MockOriginState {
    fn new() -> Arc<Self> {
        let (push_tx, _) = broadcast::channel(32);
        Arc::new(Self {
            http_calls: AtomicUsize::new(0),
            account_subs: AtomicUsize::new(0),
            delay_ms: AtomicU64::new(0),
            origin_slot: AtomicU64::new(ORIGIN_FALLBACK_SLOT),
            origin_balance: AtomicU64::new(ORIGIN_INITIAL_BALANCE),
            push_tx,
        })
    }

    fn http_calls(&self) -> usize {
        self.http_calls.load(Ordering::SeqCst)
    }

    fn set_delay_ms(&self, ms: u64) {
        self.delay_ms.store(ms, Ordering::SeqCst);
    }
}

struct MockOrigin {
    state: Arc<MockOriginState>,
    rpc_url: String,
    rest_base: String,
    ws_url: String,
}

fn blood_state_notification_frame(slot: u64) -> String {
    json!({
        "jsonrpc": "2.0",
        "method": "bloodStateNotification",
        "params": {
            "result": {
                "slot": slot,
                "blockHeight": PUSHED_BLOCK_HEIGHT,
                "blockhash": PUSHED_BLOCKHASH,
                "lastValidBlockHeight": PUSHED_LAST_VALID_BLOCK_HEIGHT,
                "fees": {
                    "p50": 12000,
                    "p75": 25000,
                    "p90": 50000,
                    "p99": 150000
                },
                "schedule": {
                    "epoch": 1128,
                    "source": "chacha20-manifest"
                }
            },
            "subscription": 2_000_000_000_000u64
        }
    })
    .to_string()
}

fn account_notification_frame(sub_id: u64) -> String {
    json!({
        "jsonrpc": "2.0",
        "method": "accountNotification",
        "params": {
            "result": {
                "context": {
                    "apiVersion": "2.2.0",
                    "slot": ACCOUNT_PUSH_SLOT
                },
                "value": {
                    "lamports": ACCOUNT_PUSH_LAMPORTS,
                    "owner": "11111111111111111111111111111111",
                    "data": ["", "base64"],
                    "executable": false,
                    "rentEpoch": 0,
                    "space": 0
                }
            },
            "subscription": sub_id
        }
    })
    .to_string()
}

async fn spawn_mock_origin() -> MockOrigin {
    let state = MockOriginState::new();
    let app = Router::new()
        .route("/", post(mock_origin_rpc))
        .route("/rpc", post(mock_origin_rpc))
        .route("/state/rpc", post(mock_origin_rpc))
        .route("/ws", get(mock_origin_ws_upgrade))
        .route("/state/ws", get(mock_origin_ws_upgrade))
        .route("/v1/slot", get(mock_origin_v1_slot))
        .route("/state/v1/slot", get(mock_origin_v1_slot))
        .with_state(Arc::clone(&state));

    let listener = TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind mock Amsterdam origin");
    let addr = listener.local_addr().expect("mock origin local_addr");
    tokio::spawn(async move {
        axum::serve(listener, app)
            .await
            .expect("serve mock Amsterdam origin");
    });

    MockOrigin {
        state,
        rpc_url: format!("http://{addr}/state/rpc"),
        rest_base: format!("http://{addr}/state"),
        ws_url: format!("ws://{addr}/state/ws"),
    }
}

async fn mock_origin_rpc(State(state): State<Arc<MockOriginState>>, body: String) -> Response {
    state.http_calls.fetch_add(1, Ordering::SeqCst);

    let delay = state.delay_ms.load(Ordering::SeqCst);
    if delay > 0 {
        sleep(Duration::from_millis(delay)).await;
    }

    let req: Value = serde_json::from_str(&body).unwrap_or_else(|_| json!({}));
    let id = req.get("id").cloned().unwrap_or(Value::Null);
    let method = req.get("method").and_then(Value::as_str).unwrap_or("");

    let origin_slot = state.origin_slot.load(Ordering::SeqCst);
    let origin_balance = state.origin_balance.load(Ordering::SeqCst);

    let result = match method {
        "getSlot" => json!(origin_slot),
        "getBlockHeight" => json!(PUSHED_BLOCK_HEIGHT + 1),
        "getLatestBlockhash" => json!({
            "context": { "apiVersion": "2.2.0", "slot": origin_slot },
            "value": {
                "blockhash": PUSHED_BLOCKHASH,
                "lastValidBlockHeight": PUSHED_LAST_VALID_BLOCK_HEIGHT
            }
        }),
        "getBalance" => json!({
            "context": { "apiVersion": "2.2.0", "slot": origin_slot },
            "value": origin_balance
        }),
        "getAccountInfo" => json!({
            "context": { "apiVersion": "2.2.0", "slot": origin_slot },
            "value": {
                "lamports": origin_balance,
                "owner": "11111111111111111111111111111111",
                "data": ["", "base64"],
                "executable": false,
                "rentEpoch": 0,
                "space": 0
            }
        }),
        "sendTransaction" => json!(ORIGIN_TX_SIG),
        "sendBundle" => json!(ORIGIN_BUNDLE_ID),
        "getPriorityFeeEstimate" => json!({ "p50": 12000, "p75": 25000, "p90": 50000, "p99": 150000 }),
        "blood_getLive" => json!({ "slot": origin_slot, "blockHeight": PUSHED_BLOCK_HEIGHT }),
        _ => Value::Null,
    };

    let mut headers = HeaderMap::new();
    headers.insert("content-type", HeaderValue::from_static("application/json"));
    headers.insert("x-blood-source", HeaderValue::from_static("blood-state"));
    headers.insert("x-blood-rpc-calls", HeaderValue::from_static("0"));
    headers.insert("x-blood-latency-ms", HeaderValue::from_static("0.20"));

    (
        StatusCode::OK,
        headers,
        json!({ "jsonrpc": "2.0", "id": id, "result": result }).to_string(),
    )
        .into_response()
}

async fn mock_origin_v1_slot(State(state): State<Arc<MockOriginState>>) -> Response {
    state.http_calls.fetch_add(1, Ordering::SeqCst);
    let slot = state.origin_slot.load(Ordering::SeqCst);
    let mut headers = HeaderMap::new();
    headers.insert("content-type", HeaderValue::from_static("application/json"));
    (
        StatusCode::OK,
        headers,
        json!({ "slot": slot, "source": "blood-state" }).to_string(),
    )
        .into_response()
}

async fn mock_origin_ws_upgrade(
    ws: WebSocketUpgrade,
    State(state): State<Arc<MockOriginState>>,
) -> Response {
    ws.on_upgrade(move |socket| handle_mock_origin_ws(socket, state))
}

async fn handle_mock_origin_ws(mut socket: WebSocket, state: Arc<MockOriginState>) {
    let mut push_rx = state.push_tx.subscribe();
    let mut blood_state_subscribed = false;

    loop {
        tokio::select! {
            maybe_push = push_rx.recv(), if blood_state_subscribed => {
                if let Ok(frame) = maybe_push {
                    if socket.send(AxumWsMessage::Text(frame.into())).await.is_err() {
                        break;
                    }
                }
            }
            maybe_msg = socket.recv() => {
                match maybe_msg {
                    Some(Ok(AxumWsMessage::Text(txt))) => {
                        let raw: &str = txt.as_ref();
                        let Ok(req) = serde_json::from_str::<Value>(raw) else {
                            continue;
                        };
                        let id = req.get("id").cloned().unwrap_or(Value::Null);
                        let method = req.get("method").and_then(Value::as_str).unwrap_or("");

                        match method {
                            "bloodStateSubscribe" => {
                                blood_state_subscribed = true;
                                let ack = json!({
                                    "jsonrpc": "2.0",
                                    "id": id,
                                    "result": 2_000_000_000_000u64
                                })
                                .to_string();
                                if socket.send(AxumWsMessage::Text(ack.into())).await.is_err() {
                                    break;
                                }
                                let push = blood_state_notification_frame(PUSHED_SLOT);
                                if socket.send(AxumWsMessage::Text(push.into())).await.is_err() {
                                    break;
                                }
                            }
                            "accountSubscribe" => {
                                state.account_subs.fetch_add(1, Ordering::SeqCst);
                                let sub_id = 42u64;
                                let ack = json!({
                                    "jsonrpc": "2.0",
                                    "id": id,
                                    "result": sub_id
                                })
                                .to_string();
                                if socket.send(AxumWsMessage::Text(ack.into())).await.is_err() {
                                    break;
                                }
                                let notif = account_notification_frame(sub_id);
                                if socket.send(AxumWsMessage::Text(notif.into())).await.is_err() {
                                    break;
                                }
                            }
                            "accountUnsubscribe" => {
                                let ack = json!({
                                    "jsonrpc": "2.0",
                                    "id": id,
                                    "result": true
                                })
                                .to_string();
                                if socket.send(AxumWsMessage::Text(ack.into())).await.is_err() {
                                    break;
                                }
                            }
                            _ => {}
                        }
                    }
                    Some(Ok(AxumWsMessage::Ping(payload))) => {
                        if socket.send(AxumWsMessage::Pong(payload)).await.is_err() {
                            break;
                        }
                    }
                    Some(Ok(AxumWsMessage::Close(_))) | Some(Err(_)) | None => break,
                    _ => {}
                }
            }
        }
    }
}

// ---------------------------------------------------------------------------
// Mock Local Jito Block Engine
// ---------------------------------------------------------------------------

struct MockJitoState {
    calls: AtomicUsize,
    delay_ms: AtomicU64,
    return_429: AtomicBool,
    uris: Mutex<Vec<String>>,
}

impl MockJitoState {
    fn new(delay_ms: u64) -> Arc<Self> {
        Arc::new(Self {
            calls: AtomicUsize::new(0),
            delay_ms: AtomicU64::new(delay_ms),
            return_429: AtomicBool::new(false),
            uris: Mutex::new(Vec::new()),
        })
    }
}

struct MockJito {
    state: Arc<MockJitoState>,
    base_url: String,
}

async fn spawn_mock_jito(delay_ms: u64) -> MockJito {
    let state = MockJitoState::new(delay_ms);
    let app = Router::new()
        .route("/api/v1/transactions", post(mock_jito_handler))
        .route("/api/v1/bundles", post(mock_jito_handler))
        .route("/", post(mock_jito_handler))
        .with_state(Arc::clone(&state));

    let listener = TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind mock Jito Block Engine");
    let addr = listener.local_addr().expect("mock Jito local_addr");
    tokio::spawn(async move {
        axum::serve(listener, app)
            .await
            .expect("serve mock Jito Block Engine");
    });

    MockJito {
        state,
        base_url: format!("http://{addr}"),
    }
}

async fn mock_jito_handler(
    State(state): State<Arc<MockJitoState>>,
    uri: Uri,
    body: String,
) -> Response {
    state.calls.fetch_add(1, Ordering::SeqCst);
    state.uris.lock().await.push(uri.to_string());

    let req: Value = serde_json::from_str(&body).unwrap_or_else(|_| json!({}));
    let id = req.get("id").cloned().unwrap_or(Value::Null);
    let method = req.get("method").and_then(Value::as_str).unwrap_or("");

    if state.return_429.load(Ordering::SeqCst) {
        let mut headers = HeaderMap::new();
        headers.insert("content-type", HeaderValue::from_static("application/json"));
        return (
            StatusCode::TOO_MANY_REQUESTS,
            headers,
            json!({
                "jsonrpc": "2.0",
                "id": id,
                "error": {
                    "code": -32097,
                    "message": "Rate limit exceeded"
                }
            })
            .to_string(),
        )
            .into_response();
    }

    let delay = state.delay_ms.load(Ordering::SeqCst);
    if delay > 0 {
        sleep(Duration::from_millis(delay)).await;
    }

    let result = match method {
        "sendBundle" => json!(JITO_BUNDLE_ID),
        "getTipAccounts" => json!(["96gYZGLnJYVFmbjzopPSU6QiEV5fGqZNyN9nmNhvrZU5"]),
        _ => json!(JITO_TX_SIG),
    };

    let mut headers = HeaderMap::new();
    headers.insert("content-type", HeaderValue::from_static("application/json"));
    (
        StatusCode::OK,
        headers,
        json!({ "jsonrpc": "2.0", "id": id, "result": result }).to_string(),
    )
        .into_response()
}

// ---------------------------------------------------------------------------
// Running `blood-edge` Harness & Helpers
// ---------------------------------------------------------------------------

struct RunningEdge {
    base_url: String,
    ws_url: String,
    state: Arc<EdgeState>,
    client: reqwest::Client,
}

async fn reserve_unused_loopback_port() -> u16 {
    let listener = TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind ephemeral port");
    let port = listener.local_addr().expect("ephemeral local_addr").port();
    drop(listener);
    port
}

async fn spawn_edge(config: EdgeConfig) -> RunningEdge {
    let (state, sub_rx) = EdgeState::new(config).expect("EdgeState::new");
    let _ = upstream::spawn_push_ingester(Arc::clone(&state), sub_rx);
    let app = build_app(Arc::clone(&state));

    let listener = TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind blood-edge server");
    let addr: SocketAddr = listener.local_addr().expect("blood-edge local_addr");
    tokio::spawn(async move {
        axum::serve(listener, app)
            .await
            .expect("serve blood-edge");
    });

    let client = reqwest::Client::builder()
        .no_proxy()
        .timeout(Duration::from_secs(5))
        .build()
        .expect("build test reqwest client");

    RunningEdge {
        base_url: format!("http://{addr}"),
        ws_url: format!("ws://{addr}/ws"),
        state,
        client,
    }
}

async fn base_edge_config(origin: &MockOrigin, jito_url: Option<String>) -> EdgeConfig {
    let mut cfg = EdgeConfig::default();
    cfg.host = "127.0.0.1".to_string();
    cfg.port = 0;
    cfg.colo = "IST".to_string();
    cfg.origin_http_url = origin.rpc_url.clone();
    cfg.origin_rest_base = origin.rest_base.clone();
    cfg.origin_ws_url = origin.ws_url.clone();
    // Keep tests 100% hermetic on loopback: when no mock Jito is supplied, point to a closed
    // ephemeral loopback port so `RegionalRelay` never contacts public internet Block Engines.
    cfg.relay_jito_url = match jito_url {
        Some(url) => Some(url),
        None => {
            let dead_port = reserve_unused_loopback_port().await;
            Some(format!("http://127.0.0.1:{dead_port}"))
        }
    };
    cfg.relay_jito_secondary_url = None;
    cfg.relay_jito_auth = None;
    cfg.relay_send_key = None;
    cfg.post_write_bypass_ms = 2500;
    cfg.hot_account_ttl_secs = 300;
    cfg.hot_account_max = 8192;
    cfg.stale_max_age_ms = 5000;
    cfg.origin_timeout_ms = 3000;
    cfg.relay_timeout_ms = 2000;
    cfg
}

async fn wait_for_push_ready(edge: &RunningEdge, expected_slot: u64) {
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        if let Ok(resp) = edge
            .client
            .get(format!("{}/edge/health", edge.base_url))
            .send()
            .await
        {
            if resp.status() == reqwest::StatusCode::OK {
                if let Ok(body) = resp.json::<Value>().await {
                    let ws_connected = body
                        .get("wsConnected")
                        .and_then(Value::as_bool)
                        .unwrap_or(false);
                    let slot = body
                        .get("currentSlot")
                        .or_else(|| body.get("slot"))
                        .and_then(Value::as_u64);
                    if ws_connected && slot == Some(expected_slot) {
                        return;
                    }
                }
            }
        }
        assert!(
            Instant::now() < deadline,
            "timed out waiting for /edge/health wsConnected=true and slot={expected_slot}"
        );
        sleep(Duration::from_millis(15)).await;
    }
}

struct HttpJsonReply {
    status: reqwest::StatusCode,
    headers: reqwest::header::HeaderMap,
    json: Value,
}

impl HttpJsonReply {
    fn header(&self, name: &str) -> &str {
        self.headers
            .get(name)
            .and_then(|v| v.to_str().ok())
            .unwrap_or("")
    }

    fn set_cookies(&self) -> Vec<String> {
        self.headers
            .get_all("set-cookie")
            .iter()
            .filter_map(|v| v.to_str().ok())
            .map(ToOwned::to_owned)
            .collect()
    }
}

async fn send_json_request(req: reqwest::RequestBuilder) -> HttpJsonReply {
    let resp = req.send().await.expect("HTTP request to blood-edge failed");
    let status = resp.status();
    let headers = resp.headers().clone();
    let text = resp.text().await.expect("read HTTP response body");
    let json: Value = serde_json::from_str(&text)
        .unwrap_or_else(|e| panic!("expected JSON response (status={status}): {e}; body={text}"));
    HttpJsonReply {
        status,
        headers,
        json,
    }
}

fn assert_push_hit_headers(reply: &HttpJsonReply, expected_colo: &str) {
    assert_eq!(reply.status, reqwest::StatusCode::OK);
    assert_eq!(reply.header("x-blood-edge-cache"), "PUSH-HIT");
    assert_eq!(reply.header("x-blood-edge-colo"), expected_colo);
    assert_eq!(reply.header("x-blood-source"), "blood-edge");
    assert_eq!(reply.header("x-blood-rpc-calls"), "0");
    assert_eq!(reply.header("x-blood-origin-ms"), "0.00");
    assert!(
        !reply.header("x-blood-edge-ms").is_empty(),
        "expected X-Blood-Edge-Ms header"
    );
}

// ---------------------------------------------------------------------------
// Test 1: PUSH-HIT hot methods, /v1/*, GET /rpc, text/plain, id splicing, 405
// ---------------------------------------------------------------------------

#[tokio::test]
async fn push_hit_serves_hot_methods_and_v1_with_zero_origin_calls_and_id_splicing() {
    let origin = spawn_mock_origin().await;
    let cfg = base_edge_config(&origin, None).await;
    let edge = spawn_edge(cfg).await;

    wait_for_push_ready(&edge, PUSHED_SLOT).await;
    assert_eq!(origin.state.http_calls(), 0);

    // 1. `getSlot` via zero-preflight `Content-Type: text/plain` with numeric, string, and null IDs.
    for id_val in [json!(42), json!("req-abc"), Value::Null] {
        let reply = send_json_request(
            edge.client
                .post(format!("{}/", edge.base_url))
                .header("content-type", "text/plain")
                .body(
                    json!({
                        "jsonrpc": "2.0",
                        "id": id_val,
                        "method": "getSlot",
                        "params": []
                    })
                    .to_string(),
                ),
        )
        .await;

        assert_push_hit_headers(&reply, "IST");
        assert_eq!(reply.json["jsonrpc"], "2.0");
        assert_eq!(reply.json["id"], id_val);
        assert_eq!(reply.json["result"], json!(PUSHED_SLOT));
    }

    // 2. `getLatestBlockhash`
    let bh = send_json_request(
        edge.client
            .post(format!("{}/", edge.base_url))
            .header("content-type", "text/plain")
            .body(
                json!({
                    "jsonrpc": "2.0",
                    "id": "bh-1",
                    "method": "getLatestBlockhash",
                    "params": []
                })
                .to_string(),
            ),
    )
    .await;
    assert_push_hit_headers(&bh, "IST");
    assert_eq!(bh.json["id"], "bh-1");
    assert_eq!(bh.json["result"]["context"]["slot"], json!(PUSHED_SLOT));
    assert_eq!(bh.json["result"]["value"]["blockhash"], PUSHED_BLOCKHASH);
    assert_eq!(
        bh.json["result"]["value"]["lastValidBlockHeight"],
        json!(PUSHED_LAST_VALID_BLOCK_HEIGHT)
    );

    // 3. `getBlockHeight`
    let height = send_json_request(
        edge.client
            .post(format!("{}/", edge.base_url))
            .header("content-type", "text/plain")
            .body(
                json!({
                    "jsonrpc": "2.0",
                    "id": 9,
                    "method": "getBlockHeight",
                    "params": []
                })
                .to_string(),
            ),
    )
    .await;
    assert_push_hit_headers(&height, "IST");
    assert_eq!(height.json["id"], json!(9));
    assert_eq!(height.json["result"], json!(PUSHED_BLOCK_HEIGHT));

    // 4. `getPriorityFeeEstimate`
    let fees_rpc = send_json_request(
        edge.client
            .post(format!("{}/", edge.base_url))
            .header("content-type", "text/plain")
            .body(
                json!({
                    "jsonrpc": "2.0",
                    "id": "fee-1",
                    "method": "getPriorityFeeEstimate",
                    "params": []
                })
                .to_string(),
            ),
    )
    .await;
    assert_push_hit_headers(&fees_rpc, "IST");
    assert_eq!(fees_rpc.json["id"], "fee-1");
    assert_eq!(fees_rpc.json["result"]["p50"], json!(12000));
    assert_eq!(fees_rpc.json["result"]["p99"], json!(150000));

    // 5. `blood_getLive`
    let live = send_json_request(
        edge.client
            .post(format!("{}/", edge.base_url))
            .header("content-type", "text/plain")
            .body(
                json!({
                    "jsonrpc": "2.0",
                    "id": "live-1",
                    "method": "blood_getLive",
                    "params": []
                })
                .to_string(),
            ),
    )
    .await;
    assert_push_hit_headers(&live, "IST");
    assert_eq!(live.json["id"], "live-1");
    assert_eq!(live.json["result"]["slot"], json!(PUSHED_SLOT));
    assert_eq!(live.json["result"]["blockhash"], PUSHED_BLOCKHASH);

    // 6. Compact `/v1/*` REST routes and HTTP/3 0-RTT `GET /rpc?m=getSlot`
    let v1_slot =
        send_json_request(edge.client.get(format!("{}/v1/slot", edge.base_url))).await;
    assert_push_hit_headers(&v1_slot, "IST");
    assert_eq!(v1_slot.json["slot"], json!(PUSHED_SLOT));

    let v1_bh =
        send_json_request(edge.client.get(format!("{}/v1/blockhash", edge.base_url))).await;
    assert_push_hit_headers(&v1_bh, "IST");
    let v1_bh_str = v1_bh
        .json
        .get("blockhash")
        .or_else(|| v1_bh.json.pointer("/value/blockhash"))
        .and_then(Value::as_str);
    assert_eq!(v1_bh_str, Some(PUSHED_BLOCKHASH));

    let v1_fees =
        send_json_request(edge.client.get(format!("{}/v1/fees", edge.base_url))).await;
    assert_push_hit_headers(&v1_fees, "IST");
    assert_eq!(v1_fees.json["p50"], json!(12000));
    assert_eq!(v1_fees.json["p75"], json!(25000));

    let get_rpc_slot = send_json_request(
        edge.client
            .get(format!("{}/rpc?m=getSlot&id=77", edge.base_url)),
    )
    .await;
    assert_push_hit_headers(&get_rpc_slot, "IST");
    assert_eq!(get_rpc_slot.json["id"], json!(77));
    assert_eq!(get_rpc_slot.json["result"], json!(PUSHED_SLOT));

    // Zero HTTP requests must have reached mock Amsterdam origin.
    assert_eq!(
        origin.state.http_calls(),
        0,
        "expected 0 HTTP calls to mock Amsterdam origin during PUSH-HIT reads"
    );

    // 7. Write methods on `GET /rpc` must be rejected with `405 Method Not Allowed`.
    let write_on_get = edge
        .client
        .get(format!("{}/rpc?m=sendTransaction", edge.base_url))
        .send()
        .await
        .expect("GET /rpc?m=sendTransaction request failed");
    assert_eq!(write_on_get.status(), reqwest::StatusCode::METHOD_NOT_ALLOWED);
    assert_eq!(origin.state.http_calls(), 0);
}

// ---------------------------------------------------------------------------
// Test 2: Dynamic account mirror subscribes on miss -> serves PUSH-MIRROR-HIT
// ---------------------------------------------------------------------------

#[tokio::test]
async fn dynamic_account_mirror_subscribes_on_miss_and_serves_push_mirror_hit() {
    let origin = spawn_mock_origin().await;
    let cfg = base_edge_config(&origin, None).await;
    let edge = spawn_edge(cfg).await;

    wait_for_push_ready(&edge, PUSHED_SLOT).await;

    // 1. First `getBalance` misses locally, hits mock Amsterdam HTTP (returns 111), and
    //    queues an upstream `accountSubscribe`.
    let first = send_json_request(
        edge.client
            .post(format!("{}/", edge.base_url))
            .header("content-type", "application/json")
            .body(
                json!({
                    "jsonrpc": "2.0",
                    "id": 101,
                    "method": "getBalance",
                    "params": [SAMPLE_PUBKEY]
                })
                .to_string(),
            ),
    )
    .await;

    assert_eq!(first.status, reqwest::StatusCode::OK);
    assert_eq!(first.header("x-blood-edge-cache"), "ORIGIN-FALLBACK");
    assert_eq!(first.json["id"], json!(101));
    assert_eq!(first.json["result"]["value"], json!(ORIGIN_INITIAL_BALANCE));
    assert_eq!(origin.state.http_calls(), 1);

    // 2. Wait deterministically for mock Amsterdam WS to receive `accountSubscribe`,
    //    acknowledge sub_id=42, and push `accountNotification` with lamports=987654321.
    let deadline = Instant::now() + Duration::from_secs(3);
    loop {
        let ready = edge
            .state
            .accounts
            .get(SAMPLE_PUBKEY)
            .is_some_and(|entry| {
                entry.subscribed.load(Ordering::Acquire)
                    && entry.lamports.load(Ordering::Acquire) == ACCOUNT_PUSH_LAMPORTS
            });
        if ready {
            break;
        }
        assert!(
            Instant::now() < deadline,
            "timed out waiting for dynamic account mirror push (account_subs={})",
            origin.state.account_subs.load(Ordering::SeqCst)
        );
        sleep(Duration::from_millis(10)).await;
    }
    assert!(
        origin.state.account_subs.load(Ordering::SeqCst) >= 1,
        "expected upstream accountSubscribe on miss"
    );

    // 3. Second `getBalance` must hit RAM (`PUSH-MIRROR-HIT`) with the pushed 987654321
    //    lamports, spliced string id, and ZERO additional origin HTTP calls.
    let second = send_json_request(
        edge.client
            .post(format!("{}/", edge.base_url))
            .header("content-type", "text/plain")
            .body(
                json!({
                    "jsonrpc": "2.0",
                    "id": "mirror-2",
                    "method": "getBalance",
                    "params": [SAMPLE_PUBKEY]
                })
                .to_string(),
            ),
    )
    .await;

    assert_eq!(second.status, reqwest::StatusCode::OK);
    assert_eq!(second.header("x-blood-edge-cache"), "PUSH-MIRROR-HIT");
    assert_eq!(second.header("x-blood-edge-colo"), "IST");
    assert_eq!(second.header("x-blood-source"), "blood-edge");
    assert_eq!(second.header("x-blood-rpc-calls"), "0");
    assert_eq!(second.header("x-blood-origin-ms"), "0.00");
    assert_eq!(second.json["id"], "mirror-2");
    assert_eq!(second.json["result"]["context"]["slot"], json!(ACCOUNT_PUSH_SLOT));
    assert_eq!(second.json["result"]["value"], json!(ACCOUNT_PUSH_LAMPORTS));
    assert_eq!(
        origin.state.http_calls(),
        1,
        "second getBalance must not make a second HTTP call to mock Amsterdam origin"
    );
}

// ---------------------------------------------------------------------------
// Test 3: Post-write consistency bypass after `sendTransaction`
// ---------------------------------------------------------------------------

#[tokio::test]
async fn post_write_consistency_bypass_hits_origin_after_send_transaction() {
    let origin = spawn_mock_origin().await;
    let cfg = base_edge_config(&origin, None).await;
    let edge = spawn_edge(cfg).await;

    wait_for_push_ready(&edge, PUSHED_SLOT).await;

    // 1. Send `sendTransaction` -> succeeds via mock Amsterdam (`RELAY-WRITE`) and stamps
    //    `X-Blood-Write-Ts` + `Set-Cookie: blood_w=<ts>`.
    let write_reply = send_json_request(
        edge.client
            .post(format!("{}/", edge.base_url))
            .header("content-type", "application/json")
            .body(
                json!({
                    "jsonrpc": "2.0",
                    "id": "tx-write-1",
                    "method": "sendTransaction",
                    "params": [SAMPLE_TX_BASE64, { "encoding": "base64" }]
                })
                .to_string(),
            ),
    )
    .await;

    assert_eq!(write_reply.status, reqwest::StatusCode::OK);
    assert_eq!(write_reply.header("x-blood-edge-cache"), "RELAY-WRITE");
    assert_eq!(write_reply.header("x-blood-relay-winner"), "origin-prophet");
    assert_eq!(write_reply.json["result"], ORIGIN_TX_SIG);

    let write_ts_raw = write_reply.header("x-blood-write-ts");
    let write_ts: u64 = write_ts_raw
        .parse()
        .unwrap_or_else(|e| panic!("expected numeric X-Blood-Write-Ts, got '{write_ts_raw}': {e}"));
    assert!(write_ts > 0, "X-Blood-Write-Ts must be positive");

    let cookies = write_reply.set_cookies();
    assert!(
        cookies.iter().any(|c| c.contains(&format!("blood_w={write_ts}"))),
        "expected Set-Cookie containing blood_w={write_ts}, got {cookies:?}"
    );

    let origin_calls_after_write = origin.state.http_calls();
    assert_eq!(origin_calls_after_write, 1);

    // 2. Follow-up `getSlot` with `x-blood-after-write: <ts>` bypasses RAM and hits origin.
    let bypass_via_header = send_json_request(
        edge.client
            .post(format!("{}/", edge.base_url))
            .header("content-type", "application/json")
            .header("x-blood-after-write", write_ts.to_string())
            .body(
                json!({
                    "jsonrpc": "2.0",
                    "id": "bypass-hdr",
                    "method": "getSlot",
                    "params": []
                })
                .to_string(),
            ),
    )
    .await;

    assert_eq!(bypass_via_header.status, reqwest::StatusCode::OK);
    assert_eq!(bypass_via_header.header("x-blood-edge-cache"), "BYPASS-WRITE");
    assert_eq!(bypass_via_header.json["id"], "bypass-hdr");
    assert_eq!(bypass_via_header.json["result"], json!(ORIGIN_FALLBACK_SLOT));
    assert_eq!(origin.state.http_calls(), origin_calls_after_write + 1);

    // 3. Follow-up `getBalance` with `Cookie: blood_w=<ts>` also bypasses RAM and hits origin.
    let bypass_via_cookie = send_json_request(
        edge.client
            .post(format!("{}/", edge.base_url))
            .header("content-type", "application/json")
            .header("cookie", format!("blood_w={write_ts}"))
            .body(
                json!({
                    "jsonrpc": "2.0",
                    "id": "bypass-cookie",
                    "method": "getBalance",
                    "params": [SAMPLE_PUBKEY]
                })
                .to_string(),
            ),
    )
    .await;

    assert_eq!(bypass_via_cookie.status, reqwest::StatusCode::OK);
    assert_eq!(bypass_via_cookie.header("x-blood-edge-cache"), "BYPASS-WRITE");
    assert_eq!(bypass_via_cookie.json["id"], "bypass-cookie");
    assert_eq!(
        bypass_via_cookie.json["result"]["value"],
        json!(ORIGIN_INITIAL_BALANCE)
    );
    assert_eq!(origin.state.http_calls(), origin_calls_after_write + 2);
}

// ---------------------------------------------------------------------------
// Test 4: Stale snapshot / unreachable WS falls back gracefully to origin
// ---------------------------------------------------------------------------

#[tokio::test]
async fn stale_snapshot_falls_back_gracefully_to_warm_origin() {
    // Sub-case A: Unreachable WS endpoint -> cold edge falls back cleanly to warm HTTP origin.
    let origin_cold = spawn_mock_origin().await;
    let dead_ws_port = reserve_unused_loopback_port().await;
    let mut cold_cfg = base_edge_config(&origin_cold, None).await;
    cold_cfg.origin_ws_url = format!("ws://127.0.0.1:{dead_ws_port}/state/ws");
    let cold_edge = spawn_edge(cold_cfg).await;

    let cold_reply = send_json_request(
        cold_edge
            .client
            .post(format!("{}/", cold_edge.base_url))
            .header("content-type", "application/json")
            .body(
                json!({
                    "jsonrpc": "2.0",
                    "id": "cold-fallback",
                    "method": "getSlot",
                    "params": []
                })
                .to_string(),
            ),
    )
    .await;

    assert_eq!(cold_reply.status, reqwest::StatusCode::OK);
    assert_eq!(cold_reply.header("x-blood-edge-cache"), "ORIGIN-FALLBACK");
    assert_eq!(cold_reply.header("x-blood-edge-colo"), "IST");
    assert_eq!(cold_reply.json["id"], "cold-fallback");
    assert_eq!(cold_reply.json["result"], json!(ORIGIN_FALLBACK_SLOT));
    assert_eq!(origin_cold.state.http_calls(), 1);

    // Sub-case B: Connected WS with `stale_max_age_ms = 50` -> once push ages out, falls back.
    let origin_stale = spawn_mock_origin().await;
    let mut stale_cfg = base_edge_config(&origin_stale, None).await;
    stale_cfg.stale_max_age_ms = 50;
    let stale_edge = spawn_edge(stale_cfg).await;

    wait_for_push_ready(&stale_edge, PUSHED_SLOT).await;
    sleep(Duration::from_millis(120)).await;

    let stale_reply = send_json_request(
        stale_edge
            .client
            .post(format!("{}/", stale_edge.base_url))
            .header("content-type", "application/json")
            .body(
                json!({
                    "jsonrpc": "2.0",
                    "id": "stale-fallback",
                    "method": "getSlot",
                    "params": []
                })
                .to_string(),
            ),
    )
    .await;

    assert_eq!(stale_reply.status, reqwest::StatusCode::OK);
    assert_eq!(stale_reply.header("x-blood-edge-cache"), "ORIGIN-FALLBACK");
    assert_eq!(stale_reply.json["id"], "stale-fallback");
    assert_eq!(stale_reply.json["result"], json!(ORIGIN_FALLBACK_SLOT));
    assert_eq!(origin_stale.state.http_calls(), 1);
}

// ---------------------------------------------------------------------------
// Test 5: Regional write relay races local Jito, handles 429 cooldown, races sendBundle
// ---------------------------------------------------------------------------

#[tokio::test]
async fn regional_relay_races_local_jito_and_handles_429_cooldown() {
    let origin = spawn_mock_origin().await;
    let jito = spawn_mock_jito(1).await;

    // Case A: Mock Amsterdam sleeps 150ms while mock local Jito replies in 1ms.
    origin.state.set_delay_ms(150);
    let cfg = base_edge_config(&origin, Some(jito.base_url.clone())).await;
    let edge = spawn_edge(cfg).await;

    wait_for_push_ready(&edge, PUSHED_SLOT).await;

    let started = Instant::now();
    let case_a = send_json_request(
        edge.client
            .post(format!("{}/", edge.base_url))
            .header("content-type", "application/json")
            .body(
                json!({
                    "jsonrpc": "2.0",
                    "id": "race-a",
                    "method": "sendTransaction",
                    "params": [SAMPLE_TX_BASE64, { "encoding": "base64" }]
                })
                .to_string(),
            ),
    )
    .await;
    let case_a_elapsed = started.elapsed();

    assert_eq!(case_a.status, reqwest::StatusCode::OK);
    assert_eq!(case_a.header("x-blood-edge-cache"), "RELAY-WRITE");
    assert!(
        case_a.header("x-blood-relay-winner").starts_with("local-jito"),
        "expected X-Blood-Relay-Winner starting with 'local-jito', got '{}'",
        case_a.header("x-blood-relay-winner")
    );
    assert_eq!(case_a.json["result"], JITO_TX_SIG);
    assert!(
        case_a_elapsed < Duration::from_millis(140),
        "expected local Jito to win well before 150ms origin sleep (took {:?})",
        case_a_elapsed
    );
    assert!(jito.state.calls.load(Ordering::SeqCst) >= 1);
    assert!(!edge.state.relay.is_endpoint_in_cooldown(0));

    // Case B: Mock local Jito immediately returns HTTP 429; mock Amsterdam finishes slightly
    // after so local Jito's 429 completes first and triggers cooldown while origin succeeds.
    jito.state.delay_ms.store(0, Ordering::SeqCst);
    jito.state.return_429.store(true, Ordering::SeqCst);
    origin.state.set_delay_ms(40);

    let case_b = send_json_request(
        edge.client
            .post(format!("{}/", edge.base_url))
            .header("content-type", "application/json")
            .body(
                json!({
                    "jsonrpc": "2.0",
                    "id": "race-b",
                    "method": "sendTransaction",
                    "params": [SAMPLE_TX_BASE64, { "encoding": "base64" }]
                })
                .to_string(),
            ),
    )
    .await;

    assert_eq!(case_b.status, reqwest::StatusCode::OK);
    assert_eq!(case_b.header("x-blood-edge-cache"), "RELAY-WRITE");
    assert_eq!(case_b.header("x-blood-relay-winner"), "origin-prophet");
    assert_eq!(case_b.json["result"], ORIGIN_TX_SIG);
    assert!(
        edge.state.relay.is_endpoint_in_cooldown(0),
        "expected local Jito endpoint 0 to be marked in cooldown after HTTP 429"
    );

    // Case C: `sendBundle` races cleanly (both with healthy local Jito AND under cooldown).
    // C1: Cooled-down relay routes `sendBundle` cleanly via `origin-prophet`.
    let bundle_cooldown = send_json_request(
        edge.client
            .post(format!("{}/", edge.base_url))
            .header("content-type", "application/json")
            .body(
                json!({
                    "jsonrpc": "2.0",
                    "id": "bundle-cooldown",
                    "method": "sendBundle",
                    "params": [[SAMPLE_TX_BASE64], { "encoding": "base64" }]
                })
                .to_string(),
            ),
    )
    .await;
    assert_eq!(bundle_cooldown.status, reqwest::StatusCode::OK);
    assert_eq!(bundle_cooldown.header("x-blood-edge-cache"), "RELAY-WRITE");
    assert_eq!(
        bundle_cooldown.header("x-blood-relay-winner"),
        "origin-prophet"
    );
    assert_eq!(bundle_cooldown.json["result"], ORIGIN_BUNDLE_ID);
    assert!(!bundle_cooldown.header("x-blood-write-ts").is_empty());

    // C2: Fresh relay with healthy 1ms local Jito vs 150ms origin wins `sendBundle` via local Jito.
    jito.state.return_429.store(false, Ordering::SeqCst);
    jito.state.delay_ms.store(1, Ordering::SeqCst);
    origin.state.set_delay_ms(150);
    let fresh_cfg = base_edge_config(&origin, Some(jito.base_url.clone())).await;
    let fresh_edge = spawn_edge(fresh_cfg).await;

    let bundle_fast = send_json_request(
        fresh_edge
            .client
            .post(format!("{}/", fresh_edge.base_url))
            .header("content-type", "application/json")
            .body(
                json!({
                    "jsonrpc": "2.0",
                    "id": "bundle-fast",
                    "method": "sendBundle",
                    "params": [[SAMPLE_TX_BASE64], { "encoding": "base64" }]
                })
                .to_string(),
            ),
    )
    .await;
    assert_eq!(bundle_fast.status, reqwest::StatusCode::OK);
    assert_eq!(bundle_fast.header("x-blood-edge-cache"), "RELAY-WRITE");
    assert!(
        bundle_fast
            .header("x-blood-relay-winner")
            .starts_with("local-jito"),
        "expected local Jito winner on sendBundle race, got '{}'",
        bundle_fast.header("x-blood-relay-winner")
    );
    assert_eq!(bundle_fast.json["result"], JITO_BUNDLE_ID);
    assert!(
        bundle_fast
            .set_cookies()
            .iter()
            .any(|c| c.contains("blood_w=")),
        "expected Set-Cookie containing blood_w= on sendBundle"
    );
}

// ---------------------------------------------------------------------------
// Test 6: Downstream `/ws` serves local `bloodStateNotification` + multiplexed `getSlot`
// ---------------------------------------------------------------------------

#[tokio::test]
async fn downstream_ws_serves_local_blood_state_and_multiplexed_get_slot() {
    let origin = spawn_mock_origin().await;
    let cfg = base_edge_config(&origin, None).await;
    let edge = spawn_edge(cfg).await;

    wait_for_push_ready(&edge, PUSHED_SLOT).await;
    assert_eq!(origin.state.http_calls(), 0);

    let (mut ws_stream, _) = tokio_tungstenite::connect_async(&edge.ws_url)
        .await
        .expect("connect tokio-tungstenite client to blood-edge /ws");

    let sub_req = json!({
        "jsonrpc": "2.0",
        "id": 1,
        "method": "bloodStateSubscribe",
        "params": []
    })
    .to_string();
    ws_stream
        .send(ClientWsMessage::Text(sub_req.into()))
        .await
        .expect("send bloodStateSubscribe");

    let slot_req = json!({
        "jsonrpc": "2.0",
        "id": "ws-slot-1",
        "method": "getSlot",
        "params": []
    })
    .to_string();
    ws_stream
        .send(ClientWsMessage::Text(slot_req.into()))
        .await
        .expect("send multiplexed getSlot");

    let mut got_sub_ack = false;
    let mut got_state_notif = false;
    let mut got_slot_reply = false;

    timeout(Duration::from_secs(5), async {
        while !(got_sub_ack && got_state_notif && got_slot_reply) {
            let next = ws_stream.next().await.expect("ws stream ended early");
            let msg = next.expect("ws frame error");
            let ClientWsMessage::Text(txt) = msg else {
                continue;
            };
            let raw: &str = txt.as_ref();
            let val: Value = serde_json::from_str(raw)
                .unwrap_or_else(|e| panic!("invalid JSON from /ws: {e}; frame={raw}"));

            if val.get("id") == Some(&json!(1)) && val.get("result").and_then(Value::as_u64).is_some()
            {
                got_sub_ack = true;
            } else if val.get("method").and_then(Value::as_str) == Some("bloodStateNotification") {
                assert_eq!(
                    val["params"]["result"]["slot"],
                    json!(PUSHED_SLOT),
                    "bloodStateNotification carried unexpected slot"
                );
                assert_eq!(
                    val["params"]["result"]["blockhash"],
                    json!(PUSHED_BLOCKHASH)
                );
                got_state_notif = true;
            } else if val.get("id") == Some(&json!("ws-slot-1")) {
                assert_eq!(
                    val["result"],
                    json!(PUSHED_SLOT),
                    "multiplexed getSlot returned unexpected slot"
                );
                got_slot_reply = true;
            }
        }
    })
    .await
    .expect("timed out waiting for bloodStateSubscribe ack, bloodStateNotification, and getSlot reply");

    let _ = ws_stream.close(None).await;

    assert_eq!(
        origin.state.http_calls(),
        0,
        "local /ws bloodStateSubscribe and multiplexed getSlot must incur 0 origin HTTP calls"
    );
}

// ---------------------------------------------------------------------------
// Test 7: `bundleOnly: true` / `jitoOnly: true` MEV protection never leaks to origin
// ---------------------------------------------------------------------------

#[tokio::test]
async fn send_transaction_bundle_only_hits_jito_bundle_only_and_never_origin() {
    let origin = spawn_mock_origin().await;
    // Make mock origin instantaneous (0ms) and mock Jito slower (35ms): if origin were
    // mistakenly raced, origin would win and increment `origin.state.http_calls()`.
    origin.state.set_delay_ms(0);
    let jito = spawn_mock_jito(35).await;

    let cfg = base_edge_config(&origin, Some(jito.base_url.clone())).await;
    let edge = spawn_edge(cfg).await;
    wait_for_push_ready(&edge, PUSHED_SLOT).await;
    assert_eq!(origin.state.http_calls(), 0);

    // 1. `params[1].bundleOnly = true`
    let reply = send_json_request(
        edge.client
            .post(format!("{}/", edge.base_url))
            .header("content-type", "application/json")
            .body(
                json!({
                    "jsonrpc": "2.0",
                    "id": "mev-1",
                    "method": "sendTransaction",
                    "params": [SAMPLE_TX_BASE64, { "encoding": "base64", "bundleOnly": true }]
                })
                .to_string(),
            ),
    )
    .await;

    assert_eq!(reply.status, reqwest::StatusCode::OK);
    assert_eq!(reply.header("x-blood-edge-cache"), "RELAY-WRITE");
    assert!(
        reply.header("x-blood-relay-winner").starts_with("local-jito:"),
        "expected local-jito winner for bundleOnly, got '{}'",
        reply.header("x-blood-relay-winner")
    );
    assert_eq!(reply.json["id"], "mev-1");
    assert_eq!(reply.json["result"], JITO_TX_SIG);

    // 2. `params[1].jitoOnly = true` combined with `skipPreflight = false` still prioritizes MEV safety.
    let reply_jito_only = send_json_request(
        edge.client
            .post(format!("{}/", edge.base_url))
            .header("content-type", "application/json")
            .body(
                json!({
                    "jsonrpc": "2.0",
                    "id": "mev-2",
                    "method": "sendTransaction",
                    "params": [SAMPLE_TX_BASE64, { "encoding": "base64", "jitoOnly": true, "skipPreflight": false }]
                })
                .to_string(),
            ),
    )
    .await;
    assert_eq!(reply_jito_only.status, reqwest::StatusCode::OK);
    assert!(reply_jito_only
        .header("x-blood-relay-winner")
        .starts_with("local-jito:"));
    assert_eq!(reply_jito_only.json["result"], JITO_TX_SIG);

    // 3. URL query flag `?bundleOnly=true` also enforces Jito bundleOnly without origin leak.
    let reply_query = send_json_request(
        edge.client
            .post(format!("{}/rpc?bundleOnly=true", edge.base_url))
            .header("content-type", "application/json")
            .body(
                json!({
                    "jsonrpc": "2.0",
                    "id": "mev-3",
                    "method": "sendTransaction",
                    "params": [SAMPLE_TX_BASE64, { "encoding": "base64" }]
                })
                .to_string(),
            ),
    )
    .await;
    assert_eq!(reply_query.status, reqwest::StatusCode::OK);
    assert!(reply_query
        .header("x-blood-relay-winner")
        .starts_with("local-jito:"));
    assert_eq!(reply_query.json["result"], JITO_TX_SIG);

    // Assert every Jito hit carried `?bundleOnly=true` and ZERO calls hit origin TPU.
    let uris = jito.state.uris.lock().await;
    assert_eq!(uris.len(), 3);
    for uri in uris.iter() {
        assert_eq!(uri, "/api/v1/transactions?bundleOnly=true");
    }
    assert_eq!(
        origin.state.http_calls(),
        0,
        "bundleOnly/jitoOnly transactions must make 0 calls to origin public TPU"
    );
}

// ---------------------------------------------------------------------------
// Test 8: `skipPreflight: false` routes strictly to origin with 0 Jito calls
// ---------------------------------------------------------------------------

#[tokio::test]
async fn send_transaction_skip_preflight_false_routes_strictly_to_origin() {
    let origin = spawn_mock_origin().await;
    // Make origin slower (40ms) and mock Jito instantaneous (0ms): if Jito were mistakenly
    // raced, Jito would win and `jito.state.calls` would be > 0.
    origin.state.set_delay_ms(40);
    let jito = spawn_mock_jito(0).await;

    let cfg = base_edge_config(&origin, Some(jito.base_url.clone())).await;
    let edge = spawn_edge(cfg).await;
    wait_for_push_ready(&edge, PUSHED_SLOT).await;

    let reply = send_json_request(
        edge.client
            .post(format!("{}/", edge.base_url))
            .header("content-type", "application/json")
            .body(
                json!({
                    "jsonrpc": "2.0",
                    "id": "preflight-1",
                    "method": "sendTransaction",
                    "params": [SAMPLE_TX_BASE64, { "encoding": "base64", "skipPreflight": false }]
                })
                .to_string(),
            ),
    )
    .await;

    assert_eq!(reply.status, reqwest::StatusCode::OK);
    assert_eq!(reply.header("x-blood-edge-cache"), "RELAY-WRITE");
    assert_eq!(reply.header("x-blood-relay-winner"), "origin-preflight");
    assert_eq!(reply.json["id"], "preflight-1");
    assert_eq!(reply.json["result"], ORIGIN_TX_SIG);
    assert_eq!(origin.state.http_calls(), 1);
    assert_eq!(
        jito.state.calls.load(Ordering::SeqCst),
        0,
        "skipPreflight: false must never hit Jito directly"
    );
}

// ---------------------------------------------------------------------------
// Test 9: Regional Jito routing maps SIN -> Singapore and aligns EU AMS/LON/FRA/IST
// ---------------------------------------------------------------------------

#[tokio::test]
async fn regional_colo_jito_endpoint_mapping_is_proximity_optimal() {
    let check = |colo: &str, expected_primary: &str, expected_secondary: &str| {
        let mut cfg = EdgeConfig::default();
        cfg.colo = colo.to_string();
        cfg.relay_jito_url = None;
        cfg.relay_jito_secondary_url = None;
        let (state, _rx) = EdgeState::new(cfg).expect("EdgeState::new");
        assert_eq!(
            state.relay.primary_jito_url(),
            expected_primary,
            "unexpected primary Jito URL for colo {colo}"
        );
        assert_eq!(
            state.relay.secondary_jito_url(),
            Some(expected_secondary),
            "unexpected secondary Jito URL for colo {colo}"
        );
    };

    check("SIN", JITO_SINGAPORE, JITO_TOKYO);
    check("SGP", JITO_SINGAPORE, JITO_TOKYO);
    check("TYO", JITO_TOKYO, JITO_SINGAPORE);
    check("AMS", JITO_AMSTERDAM, JITO_LONDON);
    check("LON", JITO_LONDON, JITO_AMSTERDAM);
    check("FRA", JITO_FRANKFURT, JITO_AMSTERDAM);
    check("IST", JITO_FRANKFURT, JITO_AMSTERDAM);
}

// ---------------------------------------------------------------------------
// Test 10: Batch RPC resolves hot + mirrored accounts 100% locally with 0 origin calls
// ---------------------------------------------------------------------------

#[tokio::test]
async fn batch_rpc_resolves_hot_and_mirrored_accounts_locally_with_zero_origin_calls() {
    let origin = spawn_mock_origin().await;
    let cfg = base_edge_config(&origin, None).await;
    let edge = spawn_edge(cfg).await;

    wait_for_push_ready(&edge, PUSHED_SLOT).await;

    // 1. Seed the account mirror via a cold `getBalance` miss and wait for upstream push.
    let cold = send_json_request(
        edge.client
            .post(format!("{}/", edge.base_url))
            .header("content-type", "application/json")
            .body(
                json!({
                    "jsonrpc": "2.0",
                    "id": "seed-1",
                    "method": "getBalance",
                    "params": [SAMPLE_PUBKEY]
                })
                .to_string(),
            ),
    )
    .await;
    assert_eq!(cold.header("x-blood-edge-cache"), "ORIGIN-FALLBACK");
    assert_eq!(origin.state.http_calls(), 1);

    let deadline = Instant::now() + Duration::from_secs(3);
    loop {
        let ready = edge.state.accounts.get(SAMPLE_PUBKEY).is_some_and(|entry| {
            entry.subscribed.load(Ordering::Acquire)
                && entry.lamports.load(Ordering::Acquire) == ACCOUNT_PUSH_LAMPORTS
        });
        if ready {
            break;
        }
        assert!(
            Instant::now() < deadline,
            "timed out waiting for account mirror subscription"
        );
        sleep(Duration::from_millis(10)).await;
    }

    // 2. Send a mixed batch: `[getSlot, getBalance(mirrored), getAccountInfo(mirrored), getLatestBlockhash]`.
    let batch_reply = send_json_request(
        edge.client
            .post(format!("{}/", edge.base_url))
            .header("content-type", "text/plain")
            .body(
                json!([
                    {
                        "jsonrpc": "2.0",
                        "id": 1,
                        "method": "getSlot",
                        "params": []
                    },
                    {
                        "jsonrpc": "2.0",
                        "id": "bal-1",
                        "method": "getBalance",
                        "params": [SAMPLE_PUBKEY]
                    },
                    {
                        "jsonrpc": "2.0",
                        "id": "acct-1",
                        "method": "getAccountInfo",
                        "params": [SAMPLE_PUBKEY, { "encoding": "base64" }]
                    },
                    {
                        "jsonrpc": "2.0",
                        "id": 4,
                        "method": "getLatestBlockhash",
                        "params": []
                    }
                ])
                .to_string(),
            ),
    )
    .await;

    assert_eq!(batch_reply.status, reqwest::StatusCode::OK);
    assert_eq!(batch_reply.header("x-blood-edge-cache"), "PUSH-MIRROR-HIT");
    assert_eq!(batch_reply.header("x-blood-origin-ms"), "0.00");
    assert_eq!(
        origin.state.http_calls(),
        1,
        "mixed hot + mirrored batch must incur 0 additional origin HTTP calls"
    );

    let items = batch_reply
        .json
        .as_array()
        .expect("expected JSON array batch response");
    assert_eq!(items.len(), 4);

    assert_eq!(items[0]["id"], json!(1));
    assert_eq!(items[0]["result"], json!(PUSHED_SLOT));

    assert_eq!(items[1]["id"], json!("bal-1"));
    assert_eq!(items[1]["result"]["context"]["slot"], json!(ACCOUNT_PUSH_SLOT));
    assert_eq!(items[1]["result"]["value"], json!(ACCOUNT_PUSH_LAMPORTS));

    assert_eq!(items[2]["id"], json!("acct-1"));
    assert_eq!(items[2]["result"]["context"]["slot"], json!(ACCOUNT_PUSH_SLOT));
    assert_eq!(
        items[2]["result"]["value"]["lamports"],
        json!(ACCOUNT_PUSH_LAMPORTS)
    );

    assert_eq!(items[3]["id"], json!(4));
    assert_eq!(items[3]["result"]["value"]["blockhash"], PUSHED_BLOCKHASH);

    // Verify metrics recorded both hot hits (2) and mirror hits (2).
    assert_eq!(edge.state.metrics.push_hits.load(Ordering::Relaxed), 2);
    assert_eq!(edge.state.metrics.mirror_hits.load(Ordering::Relaxed), 2);

    // 3. Pure mirror-only batch `[getBalance(mirrored), getAccountInfo(mirrored)]` also resolves in RAM.
    let mirror_only = send_json_request(
        edge.client
            .post(format!("{}/", edge.base_url))
            .header("content-type", "application/json")
            .body(
                json!([
                    {
                        "jsonrpc": "2.0",
                        "id": "m-1",
                        "method": "getBalance",
                        "params": [SAMPLE_PUBKEY]
                    },
                    {
                        "jsonrpc": "2.0",
                        "id": "m-2",
                        "method": "getAccountInfo",
                        "params": [SAMPLE_PUBKEY]
                    }
                ])
                .to_string(),
            ),
    )
    .await;
    assert_eq!(mirror_only.status, reqwest::StatusCode::OK);
    assert_eq!(mirror_only.header("x-blood-edge-cache"), "PUSH-MIRROR-HIT");
    assert_eq!(mirror_only.header("x-blood-origin-ms"), "0.00");
    assert_eq!(origin.state.http_calls(), 1);
    let m_items = mirror_only.json.as_array().expect("mirror-only array");
    assert_eq!(m_items.len(), 2);
    assert_eq!(m_items[0]["result"]["value"], json!(ACCOUNT_PUSH_LAMPORTS));
    assert_eq!(
        m_items[1]["result"]["value"]["lamports"],
        json!(ACCOUNT_PUSH_LAMPORTS)
    );

    // 4. Pure hot batch `[getSlot, getBlockHeight]` stays `PUSH-HIT` with 0 origin calls.
    let hot_only = send_json_request(
        edge.client
            .post(format!("{}/", edge.base_url))
            .header("content-type", "application/json")
            .body(
                json!([
                    {
                        "jsonrpc": "2.0",
                        "id": "h-1",
                        "method": "getSlot",
                        "params": []
                    },
                    {
                        "jsonrpc": "2.0",
                        "id": "h-2",
                        "method": "getBlockHeight",
                        "params": []
                    }
                ])
                .to_string(),
            ),
    )
    .await;
    assert_eq!(hot_only.status, reqwest::StatusCode::OK);
    assert_eq!(hot_only.header("x-blood-edge-cache"), "PUSH-HIT");
    assert_eq!(hot_only.header("x-blood-origin-ms"), "0.00");
    assert_eq!(origin.state.http_calls(), 1);
}

#[tokio::test]
async fn one_client_runs_into_its_limit_and_nobody_else_does() {
    use tokio_tungstenite::tungstenite::client::IntoClientRequest;

    let origin = spawn_mock_origin().await;
    let mut config = base_edge_config(&origin, None).await;
    (config.client_rps, config.client_burst, config.client_sockets) = (1, 6, 1);
    let edge = spawn_edge(config).await;
    wait_for_push_ready(&edge, PUSHED_SLOT).await;

    let ask = |ip: &'static str, body: &'static str| {
        let req = edge.client.post(&edge.base_url).header("x-forwarded-for", ip).header("content-type", "application/json").body(body);
        async move { req.send().await.expect("answer") }
    };
    const ONE: &str = r#"{"jsonrpc":"2.0","id":7,"method":"getSlot"}"#;
    const THREE: &str = r#"[{"jsonrpc":"2.0","id":1,"method":"getSlot"},{"jsonrpc":"2.0","id":2,"method":"getSlot"},{"jsonrpc":"2.0","id":3,"method":"getSlot"}]"#;

    assert_eq!(ask("203.0.113.1", THREE).await.status(), 200);
    assert_eq!(ask("203.0.113.1", ONE).await.status(), 200);
    let refused = ask("198.51.100.7, 203.0.113.1", THREE).await;
    assert_eq!(refused.status(), 429);
    assert_eq!(refused.headers()["retry-after"], "1");
    assert_eq!(refused.headers()["access-control-allow-origin"], "*");
    assert_eq!(refused.json::<Value>().await.expect("json")["error"]["code"], -32005);
    assert_eq!(ask("203.0.113.2", THREE).await.status(), 200);

    // A WebSocket has the same bucket, and a client may have only so many of them.
    let open = || {
        let mut req = edge.ws_url.as_str().into_client_request().expect("request");
        req.headers_mut().insert("x-forwarded-for", HeaderValue::from_static("203.0.113.3"));
        tokio_tungstenite::connect_async(req)
    };
    let (mut ws, _) = open().await.expect("first socket");
    assert!(open().await.is_err(), "one more than it may have");
    let mut refusals = 0;
    for _ in 0..12 {
        ws.send(ClientWsMessage::Text(ONE.into())).await.expect("send");
        let frame = timeout(Duration::from_secs(5), ws.next()).await.expect("in time").expect("open").expect("frame");
        let said: Value = serde_json::from_str(frame.to_text().expect("text")).expect("json");
        assert_eq!(said["id"], 7);
        refusals += (said["error"]["code"] == -32005) as usize;
    }
    assert!((6..12).contains(&refusals), "{refusals} refusals");
    drop(ws);
    timeout(Duration::from_secs(10), async {
        while open().await.is_err() {
            sleep(Duration::from_millis(200)).await;
        }
    })
    .await
    .expect("the place is free again");
}
