#[cfg(target_os = "linux")]
#[global_allocator]
static GLOBAL: tikv_jemallocator::Jemalloc = tikv_jemallocator::Jemalloc;

mod appendvec;
mod curve;
mod db;
mod events;
mod exact;
#[cfg(test)]
mod exact_tests;
mod grpc;
mod heal;
mod http;
mod jito;
mod lattice;
mod manifest;
#[cfg(test)]
mod patience;
mod proof;
mod rpc;
mod schedule;
mod shm_tap;
mod snapshot;
mod solana;
mod spec_shm;
mod tap;
mod types;
mod ws;
mod zk;

use crate::db::StateDb;
use crate::http::{build_router, spawn_snapshot_if_idle, AppState, TracePhysicsRuntime};
use crate::rpc::RpcEngine;
use crate::schedule::{run_bls_scanner_loop, run_prophet_loop, ScheduleManager};
use crate::snapshot::SnapshotConfig;
use crate::tap::run_tap_loop;
use crate::types::SnapshotProgress;
use anyhow::{anyhow, Context, Result};
use socket2::{Domain, Protocol, SockAddr, Socket, Type};
use std::future::{Future, IntoFuture};
use std::net::ToSocketAddrs;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;
use tokio::net::TcpListener;
use tokio::sync::RwLock;
use tracing::{error, info, warn};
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

/// So many blocks that the engine has just run may wait until the clients are told of them.
const BLOCKS_JUST_RUN: usize = 32;
/// So long connections may stay open after the stop signal. Web sockets and streams do not end by themselves, and
/// systemd kills a process that has not ended after 90 seconds.
const OPEN_CONNECTIONS_MAY_STAY: Duration = Duration::from_secs(5);
/// So long the state goes on answering after the stop signal to write its memory to the disk, at most.
const FLUSH_BEFORE_STOP: Duration = Duration::from_secs(20);
/// So long of that a layer that is being written may take to end.
const LAYER_MAY_END: Duration = Duration::from_secs(6);
/// Then it has so long to end by itself.
const MOST_FOR_THE_END: Duration = Duration::from_secs(15);

/// Waits until a server has ended, but not longer than `patience` after the stop signal. `None` if it still had
/// connections then.
async fn ended_in_time<T>(
    server: impl Future<Output = T>,
    mut stop: tokio::sync::watch::Receiver<bool>,
    patience: Duration,
) -> Option<T> {
    tokio::select! {
        ended = server => Some(ended),
        _ = async {
            let _ = stop.wait_for(|&stop| stop).await;
            tokio::time::sleep(patience).await;
        } => None,
    }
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

fn build_tokio_runtime_with_workers(workers: Option<usize>) -> Result<tokio::runtime::Runtime> {
    let mut builder = tokio::runtime::Builder::new_multi_thread();
    builder.enable_all();
    if let Some(threads) = workers.filter(|&n| n > 0) {
        builder.worker_threads(threads);
    }
    builder
        .build()
        .context("failed to construct blood-state tokio runtime")
}

fn build_tokio_runtime() -> Result<tokio::runtime::Runtime> {
    let workers = std::env::var("TOKIO_WORKER_THREADS")
        .ok()
        .and_then(|v| v.trim().parse::<usize>().ok())
        .filter(|&n| n > 0);
    build_tokio_runtime_with_workers(workers)
}

#[cfg(unix)]
fn bind_unix_listener(socket_path: &std::path::Path) -> Result<tokio::net::UnixListener> {
    use std::os::unix::fs::PermissionsExt;

    if let Some(parent) = socket_path.parent() {
        if !parent.as_os_str().is_empty() {
            std::fs::create_dir_all(parent).with_context(|| {
                format!("failed to create unix socket directory {}", parent.display())
            })?;
        }
    }

    match std::fs::remove_file(socket_path) {
        Ok(()) => {}
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {}
        Err(err) => {
            return Err(err).with_context(|| {
                format!(
                    "failed to remove stale unix socket {}",
                    socket_path.display()
                )
            });
        }
    }

    let listener = tokio::net::UnixListener::bind(socket_path)
        .with_context(|| format!("failed to bind unix socket {}", socket_path.display()))?;

    std::fs::set_permissions(socket_path, std::fs::Permissions::from_mode(0o666)).with_context(
        || {
            format!(
                "failed to chmod 0666 on unix socket {}",
                socket_path.display()
            )
        },
    )?;

    Ok(listener)
}

#[cfg(unix)]
async fn serve_unix_listener(
    listener: tokio::net::UnixListener,
    router: axum::Router,
    mut shutdown_rx: tokio::sync::watch::Receiver<bool>,
) {
    use hyper::body::Incoming;
    use hyper_util::rt::{TokioExecutor, TokioIo};
    use hyper_util::server::conn::auto::Builder;
    use hyper_util::service::TowerToHyperService;
    use tower::ServiceExt as _;

    loop {
        tokio::select! {
            changed = shutdown_rx.changed() => {
                if changed.is_err() || *shutdown_rx.borrow() {
                    break;
                }
            }
            accepted = listener.accept() => {
                let (stream, _) = match accepted {
                    Ok(conn) => conn,
                    Err(err) => {
                        warn!(error = %err, "unix socket accept error");
                        tokio::time::sleep(std::time::Duration::from_millis(25)).await;
                        continue;
                    }
                };
                let io = TokioIo::new(stream);
                let svc = router.clone().map_request(|mut req: hyper::Request<Incoming>| {
                    req.extensions_mut().insert(crate::http::TrustedUnixPeer);
                    req.map(axum::body::Body::new)
                });
                let hyper_svc = TowerToHyperService::new(svc);
                tokio::spawn(async move {
                    if let Err(err) = Builder::new(TokioExecutor::new())
                        .serve_connection_with_upgrades(io, hyper_svc)
                        .await
                    {
                        tracing::debug!(error = %err, "unix socket connection closed");
                    }
                });
            }
        }
    }
}

fn main() -> Result<()> {
    let args: Vec<String> = std::env::args().skip(1).collect();
    if let Some(("fastload", rest)) = args.split_first().map(|(cmd, rest)| (cmd.as_str(), rest)) {
        return db::fastload::run_cli(rest);
    }
    let rt = build_tokio_runtime()?;
    rt.block_on(async_main())
}

async fn async_main() -> Result<()> {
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
    let spec_ring_path = PathBuf::from(env_string(
        "STATE_SPEC_RING_PATH",
        spec_shm::DEFAULT_SPEC_RING_PATH,
    ));
    let shredstream_max_subs = grpc::BloodShredstreamService::max_subs_from_env();
    let trace_runtime = Arc::new(TracePhysicsRuntime::from_env());

    info!(
        host = %state_host,
        port = state_port,
        dir = %state_dir.display(),
        cache_mb = state_cache_mb,
        node_url = %node_url,
        io_uring = cfg!(feature = "io-uring"),
        spec_ring = %spec_ring_path.display(),
        shredstream_max_subs,
        svm_bin = %trace_runtime.svm_bin().display(),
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
    let zk = Arc::new(zk::ZkWatcher::new());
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
    rpc.attach_hub(Arc::clone(&hub));
    rpc.attach_zk(Arc::clone(&zk));
    let snapshot_progress = Arc::new(RwLock::new(initial_progress));
    let snapshot_active = Arc::new(AtomicBool::new(false));
    let shutdown_flag = Arc::new(AtomicBool::new(false));

    let prophet_snapshot_config = snapshot_config.clone();

    let app_state = Arc::new(AppState {
        db: Arc::clone(&db),
        hub: Arc::clone(&hub),
        zk: Arc::clone(&zk),
        jito: Arc::clone(&jito),
        schedule: Arc::clone(&schedule),
        rpc: Arc::clone(&rpc),
        send_key: send_key.clone(),
        snapshot_progress: Arc::clone(&snapshot_progress),
        snapshot_active: Arc::clone(&snapshot_active),
        snapshot_config,
        trace: trace_runtime,
    });

    // Live BTAP v1/v2/v3 block + ShredStream + BLOCK_PROOF indexer & WebSocket/ZK event fanout.
    let tap_handle = tokio::spawn(run_tap_loop(
        Arc::clone(&db),
        node_url.clone(),
        send_key.clone(),
        Arc::clone(&snapshot_active),
        Arc::clone(&hub),
        Arc::clone(&zk),
        Arc::clone(&schedule),
    ));

    // Optional read-only BSPEC v1 speculative state reader (STRICT INVARIANT: zero StateDb access!).
    let spec_handle = tokio::spawn(spec_shm::run_spec_shm_loop(
        Arc::clone(&hub),
        spec_ring_path,
        Arc::clone(&shutdown_flag),
    ));

    // Reads the block height from a peer's snapshot while the recorded blocks cannot tell it.
    let height_handle = tokio::spawn(snapshot::bank::keep_height_known(
        Arc::clone(&db),
        prophet_snapshot_config.clone(),
        Arc::clone(&shutdown_flag),
    ));

    // Reads from the peers' snapshots how the recorded transactions ended.
    let results_handle = tokio::spawn(snapshot::results::keep_results_known(
        Arc::clone(&db),
        Arc::clone(&hub),
        prophet_snapshot_config.clone(),
        Arc::clone(&shutdown_flag),
    ));

    // Asks the engine what the transactions did, and holds it against the chain.
    let (just_run, blocks_just_run) = std::sync::mpsc::sync_channel(BLOCKS_JUST_RUN);
    let effects_handle = tokio::spawn(db::keep_effects_known(
        Arc::clone(&db),
        node_url.clone(),
        just_run,
        Arc::clone(&shutdown_flag),
    ));

    // Reads which compressed accounts the transactions of Light made.
    let compressed_handle = tokio::spawn(zk::reader::keep_accounts_read(
        Arc::clone(&db),
        Arc::clone(&rpc),
        Arc::clone(&zk),
        Arc::clone(&shutdown_flag),
    ));

    // The oldest transactions make room for new ones when the disk gets full.
    let history_handle = tokio::spawn(db::keep_disk_free(Arc::clone(&db), Arc::clone(&shutdown_flag)));
    let fields_handle = tokio::spawn(db::keep_fields_filled(Arc::clone(&db), Arc::clone(&shutdown_flag)));

    // Puts the newest incremental snapshots of the peers on top, again and again, so the accounts stay exact.
    let heal_handle = heal::HealConfig::from_env(&db, &prophet_snapshot_config)
        .map(|config| tokio::spawn(heal::run(Arc::clone(&db), Arc::clone(&hub), config)));

    // Zero-RPC Prophet ChaCha20 epoch leader schedule engine + live self-auditor + BSCH v1 pusher.
    let prophet_handle = tokio::spawn(run_prophet_loop(
        Arc::clone(&db),
        Arc::clone(&schedule),
        node_url.clone(),
        send_key.clone(),
        Arc::clone(&snapshot_active),
        prophet_snapshot_config,
        Arc::clone(&shutdown_flag),
    ));

    // Boot-time and epoch-transition mainnet Vote1111 BLS scanner -> POST node/internal/votor-epoch.
    let bls_scanner_handle = tokio::spawn(run_bls_scanner_loop(
        Arc::clone(&db),
        Arc::clone(&schedule),
        node_url,
        send_key,
        Arc::clone(&snapshot_active),
        Arc::clone(&shutdown_flag),
    ));

    // Brings in a full snapshot if RocksDB has none, and the next one when the layers no longer follow it.
    if snapshot_auto {
        info!("SNAPSHOT_AUTO enabled; starting background snapshot bootstrap");
        spawn_snapshot_if_idle(&app_state);
    }

    // Optional background online backfill for `CF_PROGRAM_ACCOUNTS` & `CF_MINT_HOLDERS`.
    if env_bool("STATE_BACKFILL_INDEXES") && db.is_snapshot_ready() && !db.is_indexes_ready() {
        info!("STATE_BACKFILL_INDEXES enabled; starting background GPAv2 + MintHolders backfill");
        let db_bg = Arc::clone(&db);
        tokio::task::spawn_blocking(move || match db_bg.backfill_program_and_mint_indexes() {
            Ok((p, h)) => info!(
                program_accounts = p,
                mint_holders = h,
                "completed background GPAv2 & MintHolders backfill"
            ),
            Err(err) => warn!(error = %err, "background index backfill failed"),
        });
    }

    let router = build_router(Arc::clone(&app_state));
    let bind_addr = format!("{state_host}:{state_port}");
    let listener = bind_tcp_listener(&bind_addr)
        .with_context(|| format!("failed to bind blood-state HTTP listener on {bind_addr}"))?;

    let (shutdown_tx, shutdown_rx) = tokio::sync::watch::channel(false);
    let mut tcp_shutdown_rx = shutdown_rx.clone();

    // Optional Yellowstone Dragon's Mouth (`geyser.Geyser`) + Drop-In ShredStream
    // (`shredstream.ShredstreamProxy`) HTTP/2 gRPC listener (Unix socket and/or TCP).
    let grpc_token = env_string("GRPC_X_TOKEN", "");
    let grpc_svc = grpc::BloodGeyserService::new(
        Arc::clone(&db),
        Arc::clone(&hub),
        Arc::clone(&rpc),
        grpc_token.clone(),
    );
    let shred_svc = grpc::BloodShredstreamService::new(
        Arc::clone(&db),
        Arc::clone(&hub),
        grpc_token,
        shredstream_max_subs,
    );
    // Tells the gRPC streams and the subscribers what became of the transactions.
    let results_told = {
        let (db, hub, stop) = (Arc::clone(&db), Arc::clone(&hub), Arc::clone(&shutdown_flag));
        let tell = move || grpc::keep_results_told(&db, &hub, blocks_just_run, &stop);
        std::thread::Builder::new().name("results-told".to_string()).spawn(tell)
    };
    if let Err(err) = results_told {
        warn!(error = %err, "nobody hears what became of the transactions");
    }

    #[cfg(unix)]
    let grpc_unix_handle = {
        let grpc_sock_env = env_string("STATE_GRPC_UNIX_SOCKET", "");
        if !grpc_sock_env.is_empty() {
            let sock_path = PathBuf::from(grpc_sock_env);
            let svc = grpc_svc.clone();
            let shred = shred_svc.clone();
            let rx = shutdown_rx.clone();
            Some(tokio::spawn(async move {
                if let Err(err) = grpc::serve_grpc_unix(&sock_path, svc, shred, rx).await {
                    warn!(error = %err, "Yellowstone/ShredStream gRPC Unix server stopped");
                }
            }))
        } else {
            None
        }
    };
    let grpc_tcp_handle = {
        let grpc_addr_env = env_string("STATE_GRPC_ADDR", "");
        if !grpc_addr_env.is_empty() {
            match grpc_addr_env.parse::<std::net::SocketAddr>() {
                Ok(addr) => {
                    let svc = grpc_svc.clone();
                    let shred = shred_svc.clone();
                    let rx = shutdown_rx.clone();
                    Some(tokio::spawn(async move {
                        if let Err(err) = grpc::serve_grpc_tcp(addr, svc, shred, rx).await {
                            warn!(error = %err, "Yellowstone/ShredStream gRPC TCP server stopped");
                        }
                    }))
                }
                Err(err) => {
                    warn!(addr = %grpc_addr_env, error = %err, "invalid STATE_GRPC_ADDR");
                    None
                }
            }
        } else {
            None
        }
    };

    #[cfg(unix)]
    let (unix_socket_path, unix_handle) = {
        let sock_env = env_string("STATE_UNIX_SOCKET", "");
        if !sock_env.is_empty() {
            let sock_path = PathBuf::from(&sock_env);
            let unix_listener = bind_unix_listener(&sock_path)?;
            info!(socket = %sock_path.display(), "blood-state Unix domain socket listening");
            let handle = tokio::spawn(serve_unix_listener(
                unix_listener,
                router.clone(),
                shutdown_rx.clone(),
            ));
            (Some(sock_path), Some(handle))
        } else {
            (None, None)
        }
    };

    let stopped_db = Arc::clone(&db);
    tokio::spawn(async move {
        shutdown_signal().await;
        flush_before_stop(&stopped_db).await;
        let _ = shutdown_tx.send(true);
        // Whatever still waits for somebody, a connection to the Unix socket for example, does not hold the end up.
        tokio::time::sleep(MOST_FOR_THE_END).await;
        leave(&stopped_db)
    });

    info!(addr = %bind_addr, "blood-state HTTP server listening");

    let server = axum::serve(
        listener,
        router.into_make_service_with_connect_info::<std::net::SocketAddr>(),
    )
        .tcp_nodelay(true)
        .with_graceful_shutdown(async move {
            let _ = tcp_shutdown_rx.wait_for(|&v| v).await;
        });
    match ended_in_time(server.into_future(), shutdown_rx.clone(), OPEN_CONNECTIONS_MAY_STAY).await {
        Some(ended) => ended.context("blood-state HTTP server exited with error")?,
        None => info!("the connections that are still open are closed now"),
    }

    #[cfg(unix)]
    {
        if let Some(handle) = unix_handle {
            let _ = handle.await;
        }
        if let Some(sock_path) = unix_socket_path {
            let _ = std::fs::remove_file(&sock_path);
        }
        if let Some(mut handle) = grpc_unix_handle {
            if ended_in_time(&mut handle, shutdown_rx.clone(), Duration::from_secs(1)).await.is_none() {
                handle.abort();
            }
        }
    }
    if let Some(mut handle) = grpc_tcp_handle {
        if ended_in_time(&mut handle, shutdown_rx.clone(), Duration::from_secs(1)).await.is_none() {
            handle.abort();
        }
    }

    // Cancel the background tasks, so that nothing new is written.
    shutdown_flag.store(true, Ordering::Release);
    tap_handle.abort();
    spec_handle.abort();
    height_handle.abort();
    results_handle.abort();
    effects_handle.abort();
    compressed_handle.abort();
    history_handle.abort();
    fields_handle.abort();
    if let Some(heal_handle) = heal_handle {
        heal_handle.abort();
        let _ = heal_handle.await;
    }
    prophet_handle.abort();
    bls_scanner_handle.abort();
    let _ = tap_handle.await;
    let _ = spec_handle.await;
    let _ = height_handle.await;
    let _ = results_handle.await;
    let _ = compressed_handle.await;
    let _ = prophet_handle.await;
    let _ = bls_scanner_handle.await;
    leave(&db)
}

/// Writes the memory of the database to tables while everybody still gets answers, so that the next start has almost
/// nothing to replay. What is not done in time is replayed from the log.
async fn flush_before_stop(db: &Arc<StateDb>) {
    let (db, began) = (Arc::clone(db), std::time::Instant::now());
    let flush = tokio::task::spawn_blocking(move || {
        match db.leave_prints(LAYER_MAY_END) {
            Ok(true) => {}
            Ok(false) => info!("the next start has to compare its first layer with all the rows"),
            Err(err) => warn!(error = format!("{err:#}"), "the fingerprints of the newest layer are not kept"),
        }
        db.flush_memtables()
    });
    match tokio::time::timeout(FLUSH_BEFORE_STOP, flush).await {
        Ok(Ok(Ok(families))) => {
            info!(families, seconds = began.elapsed().as_secs_f64(), "flushed before the stop")
        }
        Ok(Ok(Err(err))) => warn!(error = format!("{err:#}"), "not everything is flushed before the stop"),
        Ok(Err(err)) => warn!(error = %err, "the flush before the stop broke off"),
        Err(_) => warn!("the flush before the stop takes too long"),
    }
}

/// Ends the process as soon as the log of the database is on disk. Blocking tasks and the database's own threads
/// still work then, and to wait for them takes minutes. What they do not finish is done after the next start.
fn leave(db: &StateDb) -> ! {
    let code = match db.sync_log() {
        Ok(()) => {
            info!("blood-state shutdown complete; everything is written");
            0
        }
        Err(err) => {
            error!(error = format!("{err:#}"), "blood-state ends, but its log may not be on disk");
            1
        }
    };
    // `std::process::exit` takes RocksDB down while its threads still use it.
    #[cfg(unix)]
    unsafe {
        libc::_exit(code)
    }
    #[cfg(not(unix))]
    std::process::exit(code)
}

#[cfg(test)]
mod main_tests {
    use super::*;

    #[test]
    fn nothing_that_still_runs_holds_the_end_up() {
        const FOLDER: &str = "BLOOD_STATE_LEAVE_TEST";
        if let Some(folder) = std::env::var_os(FOLDER) {
            // This is the process that has to end.
            let db = Arc::new(StateDb::open(std::path::Path::new(&folder), 8).unwrap());
            db.put_bank_supply(7, 1_000).unwrap();
            build_tokio_runtime_with_workers(Some(2)).unwrap().block_on(async {
                let held = Arc::clone(&db);
                tokio::task::spawn_blocking(move || {
                    std::thread::sleep(Duration::from_secs(600));
                    drop(held);
                });
                tokio::time::sleep(Duration::from_millis(50)).await;
                leave(&db)
            })
        }
        let dir = tempfile::tempdir().unwrap();
        let mut child = std::process::Command::new(std::env::current_exe().unwrap())
            .args(["--exact", "main_tests::nothing_that_still_runs_holds_the_end_up"])
            .env(FOLDER, dir.path())
            .spawn()
            .unwrap();
        let ended = (0..100).find_map(|_| {
            std::thread::sleep(Duration::from_millis(100));
            child.try_wait().unwrap()
        });
        let _ = child.kill();
        assert!(ended.expect("the process still runs").success());
        let db = StateDb::open(dir.path(), 8).unwrap();
        assert_eq!(db.get_bank_supply().unwrap(), Some((7, 1_000)));
    }

    #[test]
    fn build_tokio_runtime_accepts_explicit_and_default_worker_counts() {
        let rt_explicit =
            build_tokio_runtime_with_workers(Some(2)).expect("build 2-worker tokio runtime");
        let val = rt_explicit.block_on(async { 42u32 });
        assert_eq!(val, 42);

        let rt_default =
            build_tokio_runtime_with_workers(None).expect("build default tokio runtime");
        let val2 = rt_default.block_on(async { 99u32 });
        assert_eq!(val2, 99);
    }

    #[tokio::test]
    async fn bind_tcp_listener_binds_with_nodelay_and_backlog() {
        let listener = bind_tcp_listener("127.0.0.1:0").expect("bind ephemeral loopback port");
        let addr = listener.local_addr().expect("read local addr");
        assert!(addr.port() > 0);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn unix_domain_socket_cleans_stale_sets_0666_and_serves_http() {
        use axum::routing::get;
        use std::os::unix::fs::PermissionsExt;
        use tokio::io::{AsyncReadExt, AsyncWriteExt};

        let dir = tempfile::tempdir().unwrap();
        let sock_path = dir.path().join("blood-state-test.sock");
        // Write a stale file at the socket path to verify stale cleanup works.
        std::fs::write(&sock_path, b"stale").unwrap();

        let listener = bind_unix_listener(&sock_path).expect("bind unix socket");
        let mode = std::fs::metadata(&sock_path).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o666);

        let router = axum::Router::new().route("/ping", get(|| async { "pong" }));
        let (tx, rx) = tokio::sync::watch::channel(false);
        let server_task = tokio::spawn(serve_unix_listener(listener, router, rx));

        let mut client = tokio::net::UnixStream::connect(&sock_path)
            .await
            .expect("connect to unix socket");
        client
            .write_all(b"GET /ping HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n")
            .await
            .unwrap();
        let mut resp = String::new();
        client.read_to_string(&mut resp).await.unwrap();
        assert!(resp.starts_with("HTTP/1.1 200 OK"), "unexpected response: {resp}");
        assert!(resp.ends_with("pong"), "unexpected body: {resp}");

        let _ = tx.send(true);
        server_task.await.unwrap();
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn an_open_connection_does_not_hold_up_the_end() {
        use tokio::io::AsyncWriteExt;
        for is_open in [true, false] {
            let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
            let addr = listener.local_addr().unwrap();
            let (arrived, mut has_arrived) = tokio::sync::mpsc::unbounded_channel();
            let never = move || {
                arrived.send(()).unwrap();
                std::future::pending::<&'static str>()
            };
            let (stop, stopped) = tokio::sync::watch::channel(false);
            let mut signal = stopped.clone();
            let server = axum::serve(listener, axum::Router::new().route("/", axum::routing::get(never)))
                .with_graceful_shutdown(async move {
                    let _ = signal.wait_for(|&stop| stop).await;
                });
            let patience = Duration::from_millis(if is_open { 50 } else { 60_000 });
            let server = tokio::spawn(ended_in_time(server.into_future(), stopped, patience));
            let mut client = None;
            if is_open {
                let mut connection = tokio::net::TcpStream::connect(addr).await.unwrap();
                connection.write_all(b"GET / HTTP/1.1\r\nhost: state\r\n\r\n").await.unwrap();
                has_arrived.recv().await.unwrap();
                client = Some(connection);
            }
            stop.send(true).unwrap();
            let ended = tokio::time::timeout(Duration::from_secs(10), server).await;
            assert_eq!(ended.expect("the server did not end").unwrap().is_none(), is_open);
            drop(client);
        }
    }

    #[tokio::test]
    async fn tdd_8_unix_socket_listener_enforces_anti_spoof_rate_limit() {
        use crate::http::{build_router_with_rate_limiter, IpTokenBucketLimiter};
        use crate::jito::{JitoConfig, JitoRelay};
        use tokio::io::{AsyncReadExt, AsyncWriteExt};

        let dir = tempfile::tempdir().unwrap();
        let sock_path = dir.path().join("blood-state-rl-test.sock");
        let listener = bind_unix_listener(&sock_path).expect("bind unix socket");

        let db = Arc::new(StateDb::open(dir.path(), 32).unwrap());
        let hub = Arc::new(events::SubscriptionHub::new());
        let zk = Arc::new(zk::ZkWatcher::new());
        let jito = Arc::new(JitoRelay::new(JitoConfig::default()).unwrap());
        let schedule = Arc::new(ScheduleManager::new());
        let rpc = Arc::new(RpcEngine::new(
            Arc::clone(&db),
            Arc::clone(&jito),
            Arc::clone(&schedule),
            String::new(),
            String::new(),
        ));
        let state = Arc::new(AppState {
            db,
            hub,
            zk,
            jito,
            schedule,
            rpc,
            send_key: String::new(),
            snapshot_progress: Arc::new(RwLock::new(SnapshotProgress::default())),
            snapshot_active: Arc::new(AtomicBool::new(false)),
            snapshot_config: SnapshotConfig::default(),
            trace: Arc::new(TracePhysicsRuntime::from_env()),
        });

        let limiter = Arc::new(IpTokenBucketLimiter::new(1.0, 2.0));
        let router = build_router_with_rate_limiter(state, limiter);
        let (tx, rx) = tokio::sync::watch::channel(false);
        let server_task = tokio::spawn(serve_unix_listener(listener, router, rx));

        let send_unix = |headers: &str| {
            let sock_path = sock_path.clone();
            let req = format!(
                "GET /state/health HTTP/1.1\r\nHost: localhost\r\n{headers}Connection: close\r\n\r\n"
            );
            async move {
                let mut client = tokio::net::UnixStream::connect(&sock_path)
                    .await
                    .expect("connect unix");
                client.write_all(req.as_bytes()).await.unwrap();
                let mut resp = String::new();
                client.read_to_string(&mut resp).await.unwrap();
                resp
            }
        };

        // Direct attacker behind Caddy on unix socket spoofing CF-Connecting-IP: 127.0.0.1!
        for _ in 0..2 {
            let r = send_unix("CF-Connecting-IP: 127.0.0.1\r\nX-Forwarded-For: 198.51.100.77\r\n").await;
            assert!(r.starts_with("HTTP/1.1 200"), "expected 200, got: {r}");
        }
        let blocked = send_unix("CF-Connecting-IP: 127.0.0.1\r\nX-Forwarded-For: 198.51.100.77\r\n").await;
        assert!(
            blocked.starts_with("HTTP/1.1 429"),
            "unix socket MUST enforce anti-spoof rate limit on spoofed CF-Connecting-IP: 127.0.0.1, got: {blocked}"
        );

        // Legitimate Cloudflare-proxied user via Caddy (`X-Blood-Real-Peer: 104.16.10.20`) IS tracked by CF-Connecting-IP!
        for _ in 0..2 {
            let r = send_unix("CF-Connecting-IP: 203.0.113.45\r\nX-Blood-Real-Peer: 104.16.10.20\r\n").await;
            assert!(r.starts_with("HTTP/1.1 200"), "expected 200, got: {r}");
        }
        let cf_blocked = send_unix("CF-Connecting-IP: 203.0.113.45\r\nX-Blood-Real-Peer: 104.16.10.20\r\n").await;
        assert!(
            cf_blocked.starts_with("HTTP/1.1 429"),
            "Cloudflare-proxied client over unix socket must enforce burst per CF-Connecting-IP, got: {cf_blocked}"
        );

        let _ = tx.send(true);
        server_task.await.unwrap();
    }
}
