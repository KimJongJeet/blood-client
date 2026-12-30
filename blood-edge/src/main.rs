//! Binary entrypoint for `blood-edge`: standalone Rust Push-Edge and Regional
//! Write-Relay server for Blood Client.

#[cfg(target_os = "linux")]
#[global_allocator]
static GLOBAL: tikv_jemallocator::Jemalloc = tikv_jemallocator::Jemalloc;

use anyhow::{Context, Result};
use blood_edge::build_app;
use blood_edge::config::EdgeConfig;
use blood_edge::state::EdgeState;
use blood_edge::upstream;
use std::net::SocketAddr;
use std::sync::Arc;
use tokio::net::TcpListener;
use tracing::{info, warn};
use tracing_subscriber::EnvFilter;

async fn shutdown_signal() {
    let ctrl_c = async {
        if let Err(err) = tokio::signal::ctrl_c().await {
            warn!(error = %err, "failed to install Ctrl+C signal handler");
        }
    };

    #[cfg(unix)]
    let terminate = async {
        match tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate()) {
            Ok(mut sig) => {
                sig.recv().await;
            }
            Err(err) => {
                warn!(error = %err, "failed to install SIGTERM signal handler");
                std::future::pending::<()>().await;
            }
        }
    };

    #[cfg(not(unix))]
    let terminate = std::future::pending::<()>();

    tokio::select! {
        _ = ctrl_c => {
            info!("received SIGINT; shutting down blood-edge gracefully");
        }
        _ = terminate => {
            info!("received SIGTERM; shutting down blood-edge gracefully");
        }
    }
}

#[tokio::main]
async fn main() -> Result<()> {
    let filter = EnvFilter::try_from_default_env()
        .unwrap_or_else(|_| EnvFilter::new("blood_edge=info,warn"));
    tracing_subscriber::fmt().with_env_filter(filter).init();

    let config = EdgeConfig::from_env();
    let bind_addr = config.bind_addr();

    info!(
        addr = %bind_addr,
        colo = %config.colo,
        origin_http = %config.origin_http_url,
        origin_rest = %config.origin_rest_base,
        origin_ws = %config.origin_ws_url,
        relay_jito_configured = config.relay_jito_url.is_some(),
        relay_jito_secondary_configured = config.relay_jito_secondary_url.is_some(),
        relay_jito_auth_configured = config.relay_jito_auth.is_some(),
        relay_send_key_configured = config.relay_send_key.is_some(),
        post_write_bypass_ms = config.post_write_bypass_ms,
        hot_account_max = config.hot_account_max,
        hot_account_ttl_secs = config.hot_account_ttl_secs,
        stale_max_age_ms = config.stale_max_age_ms,
        "starting blood-edge push-edge and regional write-relay server"
    );

    let (state, sub_rx) = EdgeState::new(config).context("failed to initialize EdgeState")?;

    let push_task = upstream::spawn_push_ingester(Arc::clone(&state), sub_rx);
    let relay_keepalive = state.relay.spawn_keepalive_loop();

    let listener = TcpListener::bind(&bind_addr)
        .await
        .with_context(|| format!("failed to bind blood-edge TCP listener on {bind_addr}"))?;

    let local_addr = listener
        .local_addr()
        .with_context(|| format!("failed to inspect local address for {bind_addr}"))?;
    info!(addr = %local_addr, colo = %state.config.colo, "blood-edge HTTP/WS server listening");

    let app = build_app(Arc::clone(&state));

    axum::serve(listener, app.into_make_service_with_connect_info::<SocketAddr>())
        .tcp_nodelay(true)
        .with_graceful_shutdown(shutdown_signal())
        .await
        .context("blood-edge HTTP server exited with error")?;

    push_task.abort();
    relay_keepalive.abort();

    info!("blood-edge shutdown complete");
    Ok(())
}
