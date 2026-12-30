//! Standalone Rust Push-Edge and Regional Write-Relay library for Blood Client.

pub mod config;
pub mod limit;
pub mod relay;
pub mod rpc;
pub mod state;
pub mod upstream;
pub mod ws_proxy;

use axum::extract::Request;
use axum::http::{header, HeaderValue};
use axum::middleware::{self, Next};
use axum::response::Response;
use axum::routing::{get, post};
use axum::Router;
use std::sync::Arc;

const CORS_ALLOW_ORIGIN: &str = "*";
const CORS_ALLOW_METHODS: &str = "GET, POST, OPTIONS";
const CORS_ALLOW_HEADERS: &str =
    "Content-Type, Authorization, solana-client, x-blood-bypass-cache, x-blood-after-write";
const CORS_EXPOSE_HEADERS: &str = "X-Blood-Source, X-Blood-Rpc-Calls, X-Blood-Latency-Ms, X-Blood-Edge-Cache, X-Blood-Edge-Colo, X-Blood-Origin-Ms, X-Blood-Edge-Ms, X-Blood-Write-Ts, X-Blood-Relay-Winner";
const CORS_MAX_AGE: &str = "86400";

/// Ensures Blood Edge CORS headers are attached to every HTTP response without
/// overwriting headers explicitly populated by route handlers.
async fn attach_cors_headers(req: Request, next: Next) -> Response {
    let mut res = next.run(req).await;
    let headers = res.headers_mut();

    headers
        .entry(header::ACCESS_CONTROL_ALLOW_ORIGIN)
        .or_insert_with(|| HeaderValue::from_static(CORS_ALLOW_ORIGIN));
    headers
        .entry(header::ACCESS_CONTROL_ALLOW_METHODS)
        .or_insert_with(|| HeaderValue::from_static(CORS_ALLOW_METHODS));
    headers
        .entry(header::ACCESS_CONTROL_ALLOW_HEADERS)
        .or_insert_with(|| HeaderValue::from_static(CORS_ALLOW_HEADERS));
    headers
        .entry(header::ACCESS_CONTROL_EXPOSE_HEADERS)
        .or_insert_with(|| HeaderValue::from_static(CORS_EXPOSE_HEADERS));
    headers
        .entry(header::ACCESS_CONTROL_MAX_AGE)
        .or_insert_with(|| HeaderValue::from_static(CORS_MAX_AGE));

    res
}

/// Constructs the complete Axum router for `blood-edge`, wiring all JSON-RPC,
/// WebSocket proxy, `/edge/*` telemetry, and `/v1/*` REST routes with universal
/// CORS headers and zero-origin `OPTIONS` preflights.
pub fn build_app(state: Arc<state::EdgeState>) -> Router {
    Router::new()
        .route(
            "/",
            get(ws_proxy::handle_root_get)
                .post(rpc::handle_rpc_post)
                .options(rpc::handle_cors_preflight),
        )
        .route(
            "/rpc",
            post(rpc::handle_rpc_post)
                .get(rpc::handle_rpc_get)
                .options(rpc::handle_cors_preflight),
        )
        .route("/ws", get(ws_proxy::handle_ws_upgrade))
        .route(
            "/edge/health",
            get(rpc::handle_edge_health).options(rpc::handle_cors_preflight),
        )
        .route(
            "/edge/metrics",
            get(rpc::handle_edge_metrics).options(rpc::handle_cors_preflight),
        )
        .route(
            "/v1/slot",
            get(rpc::handle_v1_slot).options(rpc::handle_cors_preflight),
        )
        .route(
            "/v1/blockhash",
            get(rpc::handle_v1_blockhash).options(rpc::handle_cors_preflight),
        )
        .route(
            "/v1/fees",
            get(rpc::handle_v1_fees).options(rpc::handle_cors_preflight),
        )
        .route(
            "/v1/schedule",
            get(rpc::handle_v1_schedule).options(rpc::handle_cors_preflight),
        )
        .route(
            "/v1/live",
            get(rpc::handle_v1_live).options(rpc::handle_cors_preflight),
        )
        .route(
            "/v1/overview",
            get(rpc::handle_v1_overview).options(rpc::handle_cors_preflight),
        )
        .route(
            "/v1/tx/:sig",
            get(rpc::handle_v1_tx).options(rpc::handle_cors_preflight),
        )
        .route(
            "/v1/block/:slot",
            get(rpc::handle_v1_block).options(rpc::handle_cors_preflight),
        )
        .layer(middleware::from_fn_with_state(Arc::clone(&state), limit::limit_clients))
        .layer(middleware::from_fn(attach_cors_headers))
        .with_state(state)
}
