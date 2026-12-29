mod appendvec;
mod db;
mod events;
mod http;
mod jito;
mod manifest;
mod rpc;
mod schedule;
mod snapshot;
mod solana;
mod tap;
mod types;
mod ws;

use crate::db::StateDb;
use crate::http::{build_router, spawn_snapshot_if_idle, AppState};
use crate::rpc::RpcEngine;
use crate::schedule::{run_prophet_loop, ScheduleManager};
use crate::snapshot::SnapshotConfig;
use crate::tap::run_tap_loop;
use crate::types::SnapshotProgress;
use anyhow::{anyhow, Context, Result};
use socket2::{Domain, Protocol, SockAddr, Socket, Type};
use std::net::ToSocketAddrs;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use tokio::net::TcpListener;
use tokio::sync::RwLock;
use tracing::{info, warn};
use tracing_subscriber::EnvFilter;

fn bind_tcp_listener(bind_addr: &str) -> Result<TcpListener> {
    let addrs: Vec<std::net::SocketAddr> = bind_addr
        .to_socket_addrs()
        .with_context(|| format!("failed to resolve bind address {bind_addr}"))?
        .collect();
    if addrs.is_empty() {
        return Err(anyhow!("bind address {bind_addr} resolved to no socket addresses"));
    }

    let mut last_err: Option<anyhow::Error> = None;
    for addr in addrs {
        let attempt = (|| -> Result<TcpListener> {
            let sock = Socket::new(Domain::for_address(addr), Type::STREAM, Some(Protocol::TCP))
                .with_context(|| format!("failed to create TCP socket for {addr}"))?;
            sock.set_reuse_address(true)
                .with_context(|| format!("failed to enable SO_REUSEADDR on {addr}"))?;
            sock.set_tcp_nodelay(true)
                .with_context(|| format!("failed to enable TCP_NODELAY on {addr}"))?;
            sock.set_nonblocking(true)
                .with_context(|| format!("failed to set nonblocking on {addr}"))?;
            sock.bind(&SockAddr::from(addr))
                .with_context(|| format!("failed to bind socket on {addr}"))?;
            sock.listen(4096)
                .with_context(|| format!("failed to listen(4096) on {addr}"))?;
            let std_listener: std::net::TcpListener = sock.into();
            TcpListener::from_std(std_listener)
                .with_context(|| format!("failed to adopt tokio TcpListener on {addr}"))
        })();

        match attempt {
            Ok(listener) => return Ok(listener),
            Err(err) => last_err = Some(err),
        }
    }

    Err(last_err.unwrap_or_else(|| anyhow!("failed to bind blood-state HTTP listener on {bind_addr}")))
}

fn env_string(key: &str, default: &str) -> String {
    std::env::var(key)
        .ok()
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty())
        .unwrap_or_else(|| default.to_string())
}

fn env_usize(key: &str, default: usize) -> usize {
    std::env::var(key)
        .ok()
        .and_then(|v| v.trim().parse::<usize>().ok())
        .unwrap_or(default)
}

fn env_u16(key: &str, default: u16) -> u16 {
    std::env::var(key)
        .ok()
        .and_then(|v| v.trim().parse::<u16>().ok())
        .unwrap_or(default)
}

fn env_bool(key: &str) -> bool {
    std::env::var(key)
        .ok()
        .map(|v| matches!(v.trim().to_ascii_lowercase().as_str(), "1" | "true" | "yes"))
        .unwrap_or(false)
}

async fn shutdown_signal() {
    let ctrl_c = async {
        if let Err(err) = tokio::signal::ctrl_c().await {
            warn!(error = %err, "failed to install Ctrl+C handler");
        }
    };

    #[cfg(unix)]
    let terminate = async {
        match tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate()) {
            Ok(mut sig) => {
                sig.recv().await;
            }
            Err(err) => {
                warn!(error = %err, "failed to install SIGTERM handler");
                std::future::pending::<()>().await;
            }
        }
    };

    #[cfg(not(unix))]
    let terminate = std::future::pending::<()>();

    tokio::select! {
        _ = ctrl_c => {
            info!("received SIGINT; shutting down blood-state gracefully");
        }
        _ = terminate => {
            info!("received SIGTERM; shutting down blood-state gracefully");
        }
    }
}

#[tokio::main]
async fn main() -> Result<()> {
    let filter = EnvFilter::try_from_default_env()
        .unwrap_or_else(|_| EnvFilter::new("blood_state=info,warn"));
    tracing_subscriber::fmt().with_env_filter(filter).init();

    let state_host = env_string("STATE_HOST", "127.0.0.1");
    let state_port = env_u16("STATE_PORT", 8090);
    let state_dir = PathBuf::from(env_string("STATE_DIR", "/data/level3/rocksdb"));
    let state_cache_mb = env_usize("STATE_CACHE_MB", 4096);
    let node_url = env_string("NODE_URL", "http://127.0.0.1:8080");
    let send_key = std::env::var("SEND_KEY")
        .ok()
        .map(|v| v.trim().to_string())
        .unwrap_or_default();
    let snapshot_auto = env_bool("SNAPSHOT_AUTO");
    let snapshot_config = SnapshotConfig::from_env(node_url.clone());

    info!(
        host = %state_host,
        port = state_port,
        dir = %state_dir.display(),
        cache_mb = state_cache_mb,
        node_url = %node_url,
        snapshot_auto,
        send_key_configured = !send_key.is_empty(),
        "starting blood-state Level 3 NVMe engine"
    );

    let db = Arc::new(
        StateDb::open(&state_dir, state_cache_mb)
            .with_context(|| format!("failed to open StateDb at {}", state_dir.display()))?,
    );

    let mut initial_progress = SnapshotProgress::default();
    if db.is_snapshot_ready() {
        initial_progress.status = "ready".to_string();
        initial_progress.snapshot_slot = db.snapshot_slot();
    }

    let hub = Arc::new(events::SubscriptionHub::new());
    let jito = Arc::new(
        jito::JitoRelay::new(jito::JitoConfig::from_env())
            .context("failed to initialize JitoRelay")?,
    );
    let schedule = Arc::new(ScheduleManager::new());
    let rpc = Arc::new(RpcEngine::new(
        Arc::clone(&db),
        Arc::clone(&jito),
        Arc::clone(&schedule),
        node_url.clone(),
        send_key.clone(),
    ));
    let snapshot_progress = Arc::new(RwLock::new(initial_progress));
    let snapshot_active = Arc::new(AtomicBool::new(false));
    let shutdown_flag = Arc::new(AtomicBool::new(false));

    let prophet_snapshot_config = snapshot_config.clone();

    let app_state = Arc::new(AppState {
        db: Arc::clone(&db),
        hub: Arc::clone(&hub),
        jito: Arc::clone(&jito),
        schedule: Arc::clone(&schedule),
        rpc: Arc::clone(&rpc),
        send_key: send_key.clone(),
        snapshot_progress: Arc::clone(&snapshot_progress),
        snapshot_active: Arc::clone(&snapshot_active),
        snapshot_config,
    });

    // Live BTAP v1 block stream indexer + Blood SVM stale-account hydrator + WebSocket event fanout.
    let tap_handle = tokio::spawn(run_tap_loop(
        Arc::clone(&db),
        node_url.clone(),
        send_key.clone(),
        Arc::clone(&snapshot_active),
        Arc::clone(&hub),
    ));

    // Zero-RPC Prophet ChaCha20 epoch leader schedule engine + live self-auditor + BSCH v1 pusher.
    let prophet_handle = tokio::spawn(run_prophet_loop(
        Arc::clone(&db),
        Arc::clone(&schedule),
        node_url,
        send_key,
        Arc::clone(&snapshot_active),
        prophet_snapshot_config,
        Arc::clone(&shutdown_flag),
    ));

    // Optional automatic snapshot bootstrap on startup when RocksDB has not yet loaded a full snapshot.
    if snapshot_auto && !db.is_snapshot_ready() {
        info!("SNAPSHOT_AUTO enabled and snapshot not ready; starting background snapshot bootstrap");
        spawn_snapshot_if_idle(&app_state);
    }

    let router = build_router(Arc::clone(&app_state));
    let bind_addr = format!("{state_host}:{state_port}");
    let listener = bind_tcp_listener(&bind_addr)
        .with_context(|| format!("failed to bind blood-state HTTP listener on {bind_addr}"))?;

    info!(addr = %bind_addr, "blood-state HTTP server listening");

    axum::serve(listener, router)
        .tcp_nodelay(true)
        .with_graceful_shutdown(shutdown_signal())
        .await
        .context("blood-state HTTP server exited with error")?;

    // Cancel background tasks and drop remaining Arc<StateDb> handles so RocksDB flushes cleanly.
    shutdown_flag.store(true, Ordering::Release);
    tap_handle.abort();
    prophet_handle.abort();
    let _ = tap_handle.await;
    let _ = prophet_handle.await;
    drop(app_state);
    drop(rpc);
    drop(schedule);
    drop(jito);
    drop(hub);
    drop(db);

    info!("blood-state shutdown complete; RocksDB closed cleanly");
    Ok(())
}

#[cfg(test)]
mod main_tests {
    use super::*;

    #[tokio::test]
    async fn bind_tcp_listener_binds_with_nodelay_and_backlog() {
        let listener = bind_tcp_listener("127.0.0.1:0").expect("bind ephemeral loopback port");
        let addr = listener.local_addr().expect("read local addr");
        assert!(addr.port() > 0);
    }
}
