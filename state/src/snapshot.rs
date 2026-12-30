//! Zero-temp-disk streaming Solana full snapshot downloader & RocksDB bulk loader.
//!
//! Pipeline:
//! 1. Discover fastest EU snapshot peer strictly from P2P sources (`SNAPSHOT_URL`,
//!    local Blood Node `/nodes` gossip roster, and `SNAPSHOT_PEERS` — zero external RPCs),
//!    run concurrent `HEAD` probes (3s timeout, 1 redirect follow) across the top 40
//!    lowest-RTT peers, and run a 1-second download throughput benchmark across top candidates.
//! 2. Stream HTTP body directly through a bounded async->sync `ChannelReader` into
//!    multi-frame Zstd (`zstd::stream::read::Decoder`) or multi-stream Bzip2
//!    (`bzip2::bufread::MultiBzDecoder`) -> `tar::Archive` -> streaming `appendvec`
//!    parser -> `StateDb::bulk_put_snapshot_batch` (8,192-account batches, WAL disabled).
//!    Peak temp disk usage is 0 bytes.
//! 3. Reconcile any accounts touched by live `/tap` blocks `> snapshot_slot` via
//!    `StateDb::reconcile_dirty_since(snapshot_slot)`, flush SSTs and flip
//!    `StateDb::set_snapshot_ready(snapshot_slot)`, then clear `snapshot_active`.

use crate::appendvec::{
    extract_snapshot_slot_from_filename, parse_appendvec_path_slot, parse_appendvec_reader,
};
use crate::db::StateDb;
use crate::manifest::{
    encode_bank_inflation_json, extract_manifest_bytes_from_tar, parse_manifest_bank_header,
    parse_manifest_epoch_stakes, ManifestBankHeader, ManifestEpochStakes, MAX_MANIFEST_BYTES,
};
use crate::types::{SnapshotProgress, StoredAccount};
use anyhow::{anyhow, bail, Context, Result};
use bzip2::bufread::MultiBzDecoder;
use bytes::Bytes;
use futures_util::stream::{self, StreamExt};
use reqwest::{redirect::Policy, Client, StatusCode, Url};
use serde_json::Value;
use std::collections::HashMap;
use std::io::{self, BufRead, BufReader, Read};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tar::Archive;
use tokio::sync::{mpsc, RwLock};
use tracing::{debug, info, warn};

/// Number of accounts flushed per `StateDb::bulk_put_snapshot_batch` call.
const SNAPSHOT_BATCH_SIZE: usize = 8_192;

/// Number of compressed HTTP chunks buffered between the async downloader and blocking parser.
const STREAM_CHANNEL_CAPACITY: usize = 256;

/// Buffered reader size feeding the decompressor (1 MiB).
const DECOMPRESS_BUF_CAPACITY: usize = 1024 * 1024;

/// Maximum number of lowest-RTT peers probed with `HEAD`.
const MAX_HEAD_PROBE_PEERS: usize = 40;

/// Maximum concurrent `HEAD` probes.
const HEAD_PROBE_CONCURRENCY: usize = 20;

/// Per-peer `HEAD` probe timeout.
const HEAD_PROBE_TIMEOUT: Duration = Duration::from_secs(3);

/// Number of top `HEAD`-verified candidates benchmarked for 1-second download speed.
const MAX_SPEED_PROBE_CANDIDATES: usize = 10;

/// Maximum concurrent 1-second throughput probes (bounded so NIC bandwidth isn't diluted).
const SPEED_PROBE_CONCURRENCY: usize = 4;

/// Throughput probe measurement window.
const SPEED_PROBE_DURATION: Duration = Duration::from_secs(1);

/// Maximum stall time waiting for the next HTTP body chunk before failing over to next peer.
const STREAM_CHUNK_STALL_TIMEOUT: Duration = Duration::from_secs(30);

/// Maximum retry attempts across ranked snapshot peers.
const MAX_DOWNLOAD_ATTEMPTS: usize = 5;

/// Minimum progress update interval to keep `RwLock` contention negligible.
const PROGRESS_UPDATE_INTERVAL: Duration = Duration::from_millis(250);

/// Slot freshness window when comparing candidate peers (within 25,000 slots of best discovered).
const FRESH_SLOT_WINDOW: u64 = 25_000;

/// Maximum number of P2P gossip peers probed concurrently for manifest streaming.
const MAX_MANIFEST_PROBE_PEERS: usize = 12;

/// Maximum ranked P2P peers attempted sequentially when streaming a snapshot manifest.
const MAX_MANIFEST_FETCH_ATTEMPTS: usize = 4;

/// Total per-peer time cap for streaming and parsing a snapshot manifest over P2P.
const MANIFEST_STREAM_TOTAL_TIMEOUT: Duration = Duration::from_secs(25);

/// Bounded chunk channel capacity for manifest-only streaming (kept small so aborting
/// immediately after `snapshots/<slot>/<slot>` minimizes wasted wire bytes).
const MANIFEST_STREAM_CHANNEL_CAPACITY: usize = 32;

/// Buffered reader capacity feeding the decompressor during manifest-only streaming (256 KiB).
const MANIFEST_DECOMPRESS_BUF_CAPACITY: usize = 256 * 1024;

/// Configuration for the streaming full snapshot bootstrapper.
#[derive(Debug, Clone)]
pub struct SnapshotConfig {
    pub node_url: String,
    pub explicit_url: Option<String>,
    pub extra_peers: Vec<String>,
    pub min_speed_mbps: f64,
}

impl Default for SnapshotConfig {
    fn default() -> Self {
        Self {
            node_url: "http://127.0.0.1:4790".to_string(),
            explicit_url: None,
            extra_peers: Vec::new(),
            min_speed_mbps: 15.0,
        }
    }
}

impl SnapshotConfig {
    /// Builds `SnapshotConfig` from environment variables (`SNAPSHOT_URL`, `SNAPSHOT_PEERS`,
    /// `SNAPSHOT_MIN_SPEED_MBPS`) and `node_url`.
    pub fn from_env(node_url: String) -> Self {
        let explicit_url = std::env::var("SNAPSHOT_URL")
            .ok()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());

        let extra_peers = std::env::var("SNAPSHOT_PEERS")
            .ok()
            .map(|raw| {
                raw.split([',', ';', ' ', '\n', '\t'])
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(ToString::to_string)
                    .collect::<Vec<_>>()
            })
            .unwrap_or_default();

        let min_speed_mbps = std::env::var("SNAPSHOT_MIN_SPEED_MBPS")
            .ok()
            .and_then(|s| s.trim().parse::<f64>().ok())
            .filter(|v| v.is_finite() && *v > 0.0)
            .unwrap_or(15.0);

        Self {
            node_url,
            explicit_url,
            extra_peers,
            min_speed_mbps,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum CompressionKind {
    Zstd,
    Bzip2,
    UncompressedTar,
}

#[derive(Debug, Clone)]
struct RawPeer {
    base_url: String,
    rtt_ms: f64,
    is_explicit: bool,
}

#[derive(Debug, Clone)]
struct SnapshotCandidate {
    peer_label: String,
    final_url: String,
    snapshot_slot: u64,
    total_bytes: u64,
    rtt_ms: f64,
    speed_mbps: f64,
    compression_hint: Option<CompressionKind>,
}

/// Result of streaming only the `snapshots/<slot>/<slot>` BankFields manifest from a P2P gossip peer.
#[derive(Debug, Clone)]
pub struct ManifestFetchResult {
    pub peer_label: String,
    pub snapshot_slot: u64,
    pub bytes_downloaded: u64,
    pub epochs: Vec<ManifestEpochStakes>,
    pub bank_header: Option<ManifestBankHeader>,
}

#[derive(Debug, Clone)]
struct ManifestPeerCandidate {
    peer_label: String,
    final_url: String,
    snapshot_slot: u64,
    is_incremental: bool,
    rtt_ms: f64,
    compression_hint: Option<CompressionKind>,
}

/// Entrypoint for streaming Solana mainnet full-snapshot bootstrap into `StateDb`.
///
/// - Idempotent: if `db.is_snapshot_ready()` is already `true` (unless `SNAPSHOT_FORCE=1`),
///   marks `progress.status = "ready"` with the stored `snapshot_slot` and returns immediately.
/// - Streams directly from HTTP -> zstd/bzip2 -> tar -> AppendVec -> RocksDB with 0 temp files.
/// - Retries automatically across ranked peers (up to 5 attempts with exponential backoff).
pub async fn run_snapshot_bootstrap(
    db: Arc<StateDb>,
    cfg: SnapshotConfig,
    progress: Arc<RwLock<SnapshotProgress>>,
    snapshot_active: Arc<AtomicBool>,
) -> Result<()> {
    let force = env_flag_enabled("SNAPSHOT_FORCE");
    run_snapshot_bootstrap_inner(
        db,
        cfg,
        progress,
        snapshot_active,
        force,
        Duration::from_secs(2),
    )
    .await
}

async fn run_snapshot_bootstrap_inner(
    db: Arc<StateDb>,
    cfg: SnapshotConfig,
    progress: Arc<RwLock<SnapshotProgress>>,
    snapshot_active: Arc<AtomicBool>,
    force: bool,
    base_retry_backoff: Duration,
) -> Result<()> {
    if db.is_snapshot_ready() && !force {
        let slot = db.snapshot_slot();
        snapshot_active.store(false, Ordering::Release);
        {
            let mut p = progress.write().await;
            p.status = "ready".to_string();
            p.snapshot_slot = slot;
            p.last_error = None;
        }
        info!(
            snapshot_slot = slot,
            "snapshot already loaded in RocksDB; skipping download (set SNAPSHOT_FORCE=1 to reload)"
        );
        return Ok(());
    }

    snapshot_active.store(true, Ordering::Release);
    {
        let mut p = progress.write().await;
        p.status = "discovering".to_string();
        p.peer = None;
        p.bytes_downloaded = 0;
        p.total_bytes = 0;
        p.accounts_loaded = 0;
        p.owner_tokens_loaded = 0;
        p.last_error = None;
    }

    let probe_client = Client::builder()
        .redirect(Policy::none())
        .connect_timeout(HEAD_PROBE_TIMEOUT)
        .timeout(HEAD_PROBE_TIMEOUT)
        .user_agent("blood-state/0.1")
        .build()
        .context("failed to construct snapshot probe HTTP client")?;

    let stream_client = Client::builder()
        .redirect(Policy::limited(5))
        .connect_timeout(Duration::from_secs(10))
        .tcp_keepalive(Some(Duration::from_secs(15)))
        .user_agent("blood-state/0.1")
        .build()
        .context("failed to construct snapshot stream HTTP client")?;

    let mut candidates = discover_snapshot_candidates(&probe_client, &stream_client, &cfg).await?;
    if candidates.is_empty() {
        snapshot_active.store(false, Ordering::Release);
        let msg = "no reachable snapshot peers found".to_string();
        {
            let mut p = progress.write().await;
            p.status = "error".to_string();
            p.last_error = Some(msg.clone());
        }
        bail!("{msg}");
    }

    let mut last_err: Option<anyhow::Error> = None;

    for attempt in 0..MAX_DOWNLOAD_ATTEMPTS {
        // Refresh candidate list if we exhausted every unique peer on earlier attempts.
        if attempt > 0
            && attempt >= candidates.len()
            && cfg.explicit_url.as_deref().map(str::trim).unwrap_or("").is_empty()
        {
            if let Ok(fresh) =
                discover_snapshot_candidates(&probe_client, &stream_client, &cfg).await
            {
                if !fresh.is_empty() {
                    candidates = fresh;
                }
            }
        }

        let candidate = candidates[attempt % candidates.len()].clone();
        info!(
            attempt = attempt + 1,
            max_attempts = MAX_DOWNLOAD_ATTEMPTS,
            peer = %candidate.peer_label,
            url = %candidate.final_url,
            snapshot_slot = candidate.snapshot_slot,
            total_bytes = candidate.total_bytes,
            speed_mbps = format_args!("{:.1}", candidate.speed_mbps),
            "starting streaming snapshot download"
        );

        {
            let mut p = progress.write().await;
            p.status = "downloading".to_string();
            p.peer = Some(candidate.peer_label.clone());
            p.snapshot_slot = candidate.snapshot_slot;
            p.bytes_downloaded = 0;
            p.total_bytes = candidate.total_bytes;
            p.accounts_loaded = 0;
            p.owner_tokens_loaded = 0;
        }

        match stream_download_and_ingest(
            &stream_client,
            Arc::clone(&db),
            &candidate,
            Arc::clone(&progress),
        )
        .await
        {
            Ok(summary) => {
                info!(
                    peer = %candidate.peer_label,
                    snapshot_slot = summary.snapshot_slot,
                    bytes_downloaded = summary.bytes_downloaded,
                    accounts_loaded = summary.accounts_loaded,
                    owner_tokens_loaded = summary.owner_tokens_loaded,
                    "snapshot stream ingestion complete; reconciling dirty slots"
                );

                {
                    let mut p = progress.write().await;
                    p.status = "reconciling".to_string();
                    p.snapshot_slot = summary.snapshot_slot;
                    p.bytes_downloaded = summary.bytes_downloaded;
                    if p.total_bytes == 0 {
                        p.total_bytes = summary.bytes_downloaded;
                    }
                    p.accounts_loaded = summary.accounts_loaded;
                    p.owner_tokens_loaded = summary.owner_tokens_loaded;
                    p.last_error = None;
                }

                let snap_slot = summary.snapshot_slot;
                let db_reconcile = Arc::clone(&db);
                let reconciled = tokio::task::spawn_blocking(move || -> Result<u64> {
                    let count = db_reconcile
                        .reconcile_dirty_since(snap_slot)
                        .context("reconcile_dirty_since failed")?;
                    db_reconcile
                        .set_snapshot_ready(snap_slot)
                        .context("set_snapshot_ready failed")?;
                    Ok(count)
                })
                .await
                .context("snapshot reconciliation task panicked")??;

                snapshot_active.store(false, Ordering::Release);
                {
                    let mut p = progress.write().await;
                    p.status = "ready".to_string();
                    p.snapshot_slot = snap_slot;
                    p.last_error = None;
                }

                info!(
                    snapshot_slot = snap_slot,
                    reconciled_dirty_accounts = reconciled,
                    accounts_loaded = summary.accounts_loaded,
                    owner_tokens_loaded = summary.owner_tokens_loaded,
                    "full snapshot ready"
                );
                return Ok(());
            }
            Err(err) => {
                warn!(
                    attempt = attempt + 1,
                    max_attempts = MAX_DOWNLOAD_ATTEMPTS,
                    peer = %candidate.peer_label,
                    error = %err,
                    "snapshot attempt failed"
                );
                {
                    let mut p = progress.write().await;
                    p.last_error = Some(format!("{}: {err:#}", candidate.peer_label));
                    if attempt + 1 < MAX_DOWNLOAD_ATTEMPTS {
                        p.status = "retrying".to_string();
                    }
                }
                last_err = Some(err);

                if attempt + 1 < MAX_DOWNLOAD_ATTEMPTS {
                    let shift = (attempt as u32).min(4);
                    let delay = base_retry_backoff.saturating_mul(1u32 << shift);
                    tokio::time::sleep(delay).await;
                }
            }
        }
    }

    snapshot_active.store(false, Ordering::Release);
    let final_err = last_err.unwrap_or_else(|| anyhow!("all snapshot download attempts failed"));
    {
        let mut p = progress.write().await;
        p.status = "error".to_string();
        p.last_error = Some(format!("{final_err:#}"));
    }
    Err(final_err)
}

fn env_flag_enabled(name: &str) -> bool {
    matches!(
        std::env::var(name).ok().as_deref().map(str::trim),
        Some("1" | "true" | "TRUE" | "yes" | "YES")
    )
}

// ============================================================================
// Step 1: EU Snapshot Peer Discovery, HEAD Probe & 1-Second Speed Benchmark
// ============================================================================

async fn discover_snapshot_candidates(
    probe_client: &Client,
    stream_client: &Client,
    cfg: &SnapshotConfig,
) -> Result<Vec<SnapshotCandidate>> {
    // Explicit SNAPSHOT_URL bypasses roster discovery and uses the target directly.
    if let Some(explicit) = cfg
        .explicit_url
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        let normalized = normalize_explicit_url(explicit)?;
        let candidate = probe_explicit_url(probe_client, &normalized).await;
        return Ok(vec![candidate]);
    }

    let mut raw_peers: Vec<RawPeer> = Vec::new();

    // 1. Add user-supplied extra peers (`SNAPSHOT_PEERS`) with highest RTT priority.
    for peer in &cfg.extra_peers {
        if let Some(base_url) = normalize_peer_base_url(peer) {
            raw_peers.push(RawPeer {
                base_url,
                rtt_ms: 0.0,
                is_explicit: true,
            });
        }
    }

    // 2. Fetch Blood Node's own live Solana Gossip roster (`GET {node_url}/nodes`).
    // Strictly zero outside services: never query external public Solana RPCs.
    match fetch_blood_node_peers(stream_client, &cfg.node_url).await {
        Ok(peers) => {
            debug!(count = peers.len(), node_url = %cfg.node_url, "parsed RPC peers from Blood Node /nodes");
            raw_peers.extend(peers);
        }
        Err(err) => {
            debug!(error = %err, node_url = %cfg.node_url, "could not read Blood Node /nodes");
        }
    }

    let deduped = dedupe_and_sort_peers(raw_peers);
    if deduped.is_empty() {
        return Ok(Vec::new());
    }

    let top_peers: Vec<RawPeer> = deduped.into_iter().take(MAX_HEAD_PROBE_PEERS).collect();
    info!(
        peers = top_peers.len(),
        "probing lowest-RTT snapshot peers with HEAD"
    );

    // Concurrent HEAD probe across top 40 lowest-RTT peers (3s timeout, 1 redirect follow).
    let head_results: Vec<Option<SnapshotCandidate>> = stream::iter(top_peers)
        .map(|peer| {
            let client = probe_client.clone();
            async move { probe_peer_head(&client, &peer).await }
        })
        .buffer_unordered(HEAD_PROBE_CONCURRENCY)
        .collect()
        .await;

    let mut valid: Vec<SnapshotCandidate> = head_results.into_iter().flatten().collect();
    if valid.is_empty() {
        return Ok(Vec::new());
    }

    // Prefer fresh high-slot snapshots (within FRESH_SLOT_WINDOW of the highest slot seen).
    let max_slot = valid.iter().map(|c| c.snapshot_slot).max().unwrap_or(0);
    if max_slot > FRESH_SLOT_WINDOW {
        let min_fresh_slot = max_slot - FRESH_SLOT_WINDOW;
        let fresh: Vec<SnapshotCandidate> = valid
            .iter()
            .filter(|c| c.snapshot_slot == 0 || c.snapshot_slot >= min_fresh_slot)
            .cloned()
            .collect();
        if !fresh.is_empty() {
            valid = fresh;
        }
    }

    // Pre-rank by highest slot band then lowest RTT before running 1-second speed probes.
    valid.sort_by(|a, b| {
        a.rtt_ms
            .total_cmp(&b.rtt_ms)
            .then_with(|| b.snapshot_slot.cmp(&a.snapshot_slot))
    });

    let to_benchmark: Vec<SnapshotCandidate> = valid
        .into_iter()
        .take(MAX_SPEED_PROBE_CANDIDATES)
        .collect();

    // 1-second download throughput probe on top candidates.
    let mut benchmarked: Vec<SnapshotCandidate> = stream::iter(to_benchmark)
        .map(|mut cand| {
            let client = stream_client.clone();
            async move {
                let speed = probe_candidate_speed_mbps(&client, &cand.final_url).await;
                cand.speed_mbps = speed;
                cand
            }
        })
        .buffer_unordered(SPEED_PROBE_CONCURRENCY)
        .collect()
        .await;

    rank_candidates(&mut benchmarked, cfg.min_speed_mbps);

    for (idx, c) in benchmarked.iter().take(5).enumerate() {
        info!(
            rank = idx + 1,
            peer = %c.peer_label,
            slot = c.snapshot_slot,
            size_mb = c.total_bytes / (1024 * 1024),
            rtt_ms = format_args!("{:.1}", c.rtt_ms),
            speed_mbps = format_args!("{:.1}", c.speed_mbps),
            "ranked snapshot peer"
        );
    }

    Ok(benchmarked)
}

fn rank_candidates(candidates: &mut [SnapshotCandidate], min_speed_mbps: f64) {
    let max_slot = candidates.iter().map(|c| c.snapshot_slot).max().unwrap_or(0);
    let fresh_floor = max_slot.saturating_sub(FRESH_SLOT_WINDOW);

    candidates.sort_by(|a, b| {
        let a_fast = a.speed_mbps >= min_speed_mbps;
        let b_fast = b.speed_mbps >= min_speed_mbps;
        let a_fresh = a.snapshot_slot == 0 || a.snapshot_slot >= fresh_floor;
        let b_fresh = b.snapshot_slot == 0 || b.snapshot_slot >= fresh_floor;

        // Tier 1: fresh AND >= min_speed_mbps; Tier 2: fresh; Tier 3: others.
        let tier = |fast: bool, fresh: bool| -> u8 {
            match (fast, fresh) {
                (true, true) => 0,
                (false, true) => 1,
                (true, false) => 2,
                (false, false) => 3,
            }
        };

        tier(a_fast, a_fresh)
            .cmp(&tier(b_fast, b_fresh))
            .then_with(|| b.speed_mbps.total_cmp(&a.speed_mbps))
            .then_with(|| b.snapshot_slot.cmp(&a.snapshot_slot))
            .then_with(|| a.rtt_ms.total_cmp(&b.rtt_ms))
    });
}

async fn probe_explicit_url(probe_client: &Client, url: &str) -> SnapshotCandidate {
    let label = peer_label_from_url(url);
    let mut final_url = url.to_string();
    let mut snapshot_slot = extract_snapshot_slot_from_filename(url).unwrap_or(0);
    let mut total_bytes = 0u64;
    let mut compression_hint = detect_compression_from_name(url);

    if let Some((resolved, slot, len, comp)) = head_with_single_redirect(probe_client, url).await {
        final_url = resolved;
        if slot > 0 {
            snapshot_slot = slot;
        }
        total_bytes = len;
        if comp.is_some() {
            compression_hint = comp;
        }
    }

    SnapshotCandidate {
        peer_label: label,
        final_url,
        snapshot_slot,
        total_bytes,
        rtt_ms: 0.0,
        speed_mbps: 0.0,
        compression_hint,
    }
}

async fn fetch_blood_node_peers(client: &Client, node_url: &str) -> Result<Vec<RawPeer>> {
    let trimmed = node_url.trim().trim_end_matches('/');
    if trimmed.is_empty() {
        return Ok(Vec::new());
    }
    let url = format!("{trimmed}/nodes");
    let resp = client
        .get(&url)
        .timeout(Duration::from_secs(5))
        .send()
        .await
        .with_context(|| format!("GET {url} failed"))?;

    if !resp.status().is_success() {
        bail!("GET {url} returned HTTP {}", resp.status());
    }

    let body: Value = resp
        .json()
        .await
        .with_context(|| format!("invalid JSON from {url}"))?;
    Ok(parse_nodes_json(&body))
}

/// Parses peer RPC addresses and RTT values from Blood Node `/nodes` JSON payloads.
///
/// Accepts both object entries (`{"rpc": "host:8899", "rtt": 4.2}` / `{"ip": "host", "rtt_ms": 4.2}`)
/// and array entries (`[id, name, client, version, rtt_ms, tvu, rpc_optional]`).
fn parse_nodes_json(body: &Value) -> Vec<RawPeer> {
    let arr = match body {
        Value::Array(a) => a,
        Value::Object(map) => match map.get("nodes").and_then(Value::as_array) {
            Some(a) => a,
            None => return Vec::new(),
        },
        _ => return Vec::new(),
    };

    let mut peers = Vec::new();
    for entry in arr {
        match entry {
            Value::Object(obj) => {
                let raw_addr = obj
                    .get("rpc")
                    .or_else(|| obj.get("rpc_addr"))
                    .or_else(|| obj.get("rpcAddr"))
                    .or_else(|| obj.get("snapshot_url"))
                    .or_else(|| obj.get("ip"))
                    .or_else(|| obj.get("host"))
                    .and_then(Value::as_str);

                let Some(addr) = raw_addr else {
                    continue;
                };
                let Some(base_url) = normalize_peer_base_url(addr) else {
                    continue;
                };

                let rtt_ms = obj
                    .get("rtt")
                    .or_else(|| obj.get("rtt_ms"))
                    .or_else(|| obj.get("rttMs"))
                    .or_else(|| obj.get("latency_ms"))
                    .and_then(Value::as_f64)
                    .filter(|v| v.is_finite() && *v > 0.0)
                    .unwrap_or(500.0);

                peers.push(RawPeer {
                    base_url,
                    rtt_ms,
                    is_explicit: false,
                });
            }
            Value::Array(items) => {
                // Blood Node compact format:
                // - Legacy 7-item: [id, name, client, version, rtt_ms, tvu, rpc]
                // - Full 9+ item:  [id, name, client, version, rtt_ms, tvu, gossip, tpu, rpc, ...]
                let rpc_str = if items.len() >= 9 {
                    items[8].as_str().filter(|s| !s.is_empty())
                } else if items.len() == 7 {
                    items[6].as_str().filter(|s| !s.is_empty())
                } else {
                    None
                };
                if let Some(addr) = rpc_str {
                    if let Some(base_url) = normalize_peer_base_url(addr) {
                        let rtt_ms = items[4]
                            .as_f64()
                            .filter(|v| v.is_finite() && *v > 0.0)
                            .unwrap_or(500.0);
                        peers.push(RawPeer {
                            base_url,
                            rtt_ms,
                            is_explicit: false,
                        });
                    }
                }
            }
            _ => {}
        }
    }
    peers
}

fn dedupe_and_sort_peers(peers: Vec<RawPeer>) -> Vec<RawPeer> {
    let mut best: HashMap<String, RawPeer> = HashMap::with_capacity(peers.len());
    for p in peers {
        match best.get_mut(&p.base_url) {
            Some(existing) => {
                if p.is_explicit && !existing.is_explicit {
                    *existing = p;
                } else if p.rtt_ms < existing.rtt_ms {
                    existing.rtt_ms = p.rtt_ms;
                }
            }
            None => {
                best.insert(p.base_url.clone(), p);
            }
        }
    }

    let mut out: Vec<RawPeer> = best.into_values().collect();
    out.sort_by(|a, b| {
        b.is_explicit
            .cmp(&a.is_explicit)
            .then_with(|| a.rtt_ms.total_cmp(&b.rtt_ms))
    });
    out
}

/// Probes `http://<rpc>/snapshot.tar.zst` and `http://<rpc>/snapshot.tar.bz2` with `HEAD`
/// (3s timeout, following 1 redirect to capture `full-snapshot-<SLOT>-<HASH>.tar.*` and
/// `Content-Length`).
async fn probe_peer_head(client: &Client, peer: &RawPeer) -> Option<SnapshotCandidate> {
    let start = Instant::now();
    // Try `.tar.bz2` and `.tar.zst`: Agave validators universally expose `/snapshot.tar.bz2`
    // as a 302 redirect to `/full-snapshot-<SLOT>-<HASH>.tar.zst` (or `.tar.bz2`), while some
    // mirrors expose `/snapshot.tar.zst` directly.
    let endpoints = [
        format!("{}/snapshot.tar.zst", peer.base_url),
        format!("{}/snapshot.tar.bz2", peer.base_url),
    ];

    let mut best: Option<SnapshotCandidate> = None;

    for probe_url in &endpoints {
        if let Some((final_url, slot, total_bytes, comp)) =
            head_with_single_redirect(client, probe_url).await
        {
            let measured_rtt = start.elapsed().as_secs_f64() * 1_000.0;
            let rtt_ms = if peer.rtt_ms > 0.0 && peer.rtt_ms < 500.0 {
                peer.rtt_ms
            } else {
                measured_rtt
            };

            let cand = SnapshotCandidate {
                peer_label: peer_label_from_url(&peer.base_url),
                final_url,
                snapshot_slot: slot,
                total_bytes,
                rtt_ms,
                speed_mbps: 0.0,
                compression_hint: comp,
            };

            let replace = match &best {
                None => true,
                Some(prev) => {
                    // Prefer higher slot, then Zstd over Bzip2 (faster decompression).
                    cand.snapshot_slot > prev.snapshot_slot
                        || (cand.snapshot_slot == prev.snapshot_slot
                            && cand.compression_hint == Some(CompressionKind::Zstd)
                            && prev.compression_hint != Some(CompressionKind::Zstd))
                }
            };
            if replace {
                best = Some(cand);
            }
            // Fast path: if the first probe already returned a fresh Zstd full snapshot, skip second HEAD.
            if best
                .as_ref()
                .map(|c| c.snapshot_slot > 0 && c.compression_hint == Some(CompressionKind::Zstd))
                .unwrap_or(false)
            {
                break;
            }
        }
    }

    best
}

enum HeadProbeOutcome {
    Found {
        final_url: String,
        snapshot_slot: u64,
        total_bytes: u64,
        compression_hint: Option<CompressionKind>,
    },
    NotFound,
    TransportError,
}

/// Sends `HEAD` to `url` with a 3s timeout, following at most 1 redirect to read the final
/// filename (`full-snapshot-<SLOT>-<HASH>.tar.zst` / `incremental-snapshot-<BASE>-<SLOT>-<HASH>.tar.zst`)
/// and `Content-Length`, distinguishing HTTP non-2xx responses from transport errors.
async fn head_with_single_redirect_outcome(client: &Client, url: &str) -> HeadProbeOutcome {
    let resp = match client.head(url).timeout(HEAD_PROBE_TIMEOUT).send().await {
        Ok(r) => r,
        Err(_) => return HeadProbeOutcome::TransportError,
    };
    let status = resp.status();

    if status.is_redirection() {
        let Some(location) = resp
            .headers()
            .get(reqwest::header::LOCATION)
            .and_then(|h| h.to_str().ok())
        else {
            return HeadProbeOutcome::NotFound;
        };
        let Some(resolved_str) = Url::parse(url)
            .ok()
            .and_then(|base| base.join(location).ok())
            .map(|u| u.to_string())
        else {
            return HeadProbeOutcome::NotFound;
        };

        let mut slot = extract_snapshot_slot_from_filename(&resolved_str).unwrap_or(0);
        let mut comp = detect_compression_from_name(&resolved_str);

        let resp2 = match client
            .head(&resolved_str)
            .timeout(HEAD_PROBE_TIMEOUT)
            .send()
            .await
        {
            Ok(r) => r,
            Err(_) => return HeadProbeOutcome::TransportError,
        };
        if !resp2.status().is_success() {
            return HeadProbeOutcome::NotFound;
        }
        if slot == 0 {
            if let Some(cd_name) = content_disposition_filename(resp2.headers()) {
                slot = extract_snapshot_slot_from_filename(&cd_name).unwrap_or(0);
                if comp.is_none() {
                    comp = detect_compression_from_name(&cd_name);
                }
            }
        }
        let len = parse_content_length(resp2.headers()).unwrap_or(0);
        return HeadProbeOutcome::Found {
            final_url: resolved_str,
            snapshot_slot: slot,
            total_bytes: len,
            compression_hint: comp,
        };
    }

    if status == StatusCode::OK {
        let mut slot = extract_snapshot_slot_from_filename(url).unwrap_or(0);
        let mut comp = detect_compression_from_name(url);
        if let Some(cd_name) = content_disposition_filename(resp.headers()) {
            if slot == 0 {
                slot = extract_snapshot_slot_from_filename(&cd_name).unwrap_or(0);
            }
            if comp.is_none() {
                comp = detect_compression_from_name(&cd_name);
            }
        }
        let len = parse_content_length(resp.headers()).unwrap_or(0);
        return HeadProbeOutcome::Found {
            final_url: url.to_string(),
            snapshot_slot: slot,
            total_bytes: len,
            compression_hint: comp,
        };
    }

    HeadProbeOutcome::NotFound
}

/// Sends `HEAD` to `url` with a 3s timeout, following at most 1 redirect to read the final
/// filename (`full-snapshot-<SLOT>-<HASH>.tar.zst` / `.tar.bz2`) and `Content-Length`.
async fn head_with_single_redirect(
    client: &Client,
    url: &str,
) -> Option<(String, u64, u64, Option<CompressionKind>)> {
    match head_with_single_redirect_outcome(client, url).await {
        HeadProbeOutcome::Found {
            final_url,
            snapshot_slot,
            total_bytes,
            compression_hint,
        } => Some((final_url, snapshot_slot, total_bytes, compression_hint)),
        HeadProbeOutcome::NotFound | HeadProbeOutcome::TransportError => None,
    }
}

/// Benchmarks download throughput on `url` for up to 1 second and returns MiB/s.
async fn probe_candidate_speed_mbps(client: &Client, url: &str) -> f64 {
    let resp = match tokio::time::timeout(
        HEAD_PROBE_TIMEOUT,
        client.get(url).send(),
    )
    .await
    {
        Ok(Ok(r)) if r.status().is_success() => r,
        _ => return 0.0,
    };

    let mut body_stream = resp.bytes_stream();
    let start = Instant::now();
    let deadline = tokio::time::Instant::now() + SPEED_PROBE_DURATION;
    let mut received: u64 = 0;

    loop {
        let now = tokio::time::Instant::now();
        if now >= deadline {
            break;
        }
        let remaining = deadline - now;
        match tokio::time::timeout(remaining, body_stream.next()).await {
            Ok(Some(Ok(chunk))) => {
                received = received.saturating_add(chunk.len() as u64);
            }
            Ok(Some(Err(_))) => return 0.0,
            Ok(None) => break, // Small archive finished inside 1s
            Err(_) => break,   // 1s benchmark window elapsed
        }
    }

    let elapsed = start.elapsed().as_secs_f64().max(0.001);
    (received as f64) / (1024.0 * 1024.0) / elapsed
}

fn parse_content_length(headers: &reqwest::header::HeaderMap) -> Option<u64> {
    headers
        .get(reqwest::header::CONTENT_LENGTH)?
        .to_str()
        .ok()?
        .trim()
        .parse::<u64>()
        .ok()
}

fn content_disposition_filename(headers: &reqwest::header::HeaderMap) -> Option<String> {
    let raw = headers
        .get(reqwest::header::CONTENT_DISPOSITION)?
        .to_str()
        .ok()?;
    for part in raw.split(';') {
        let trimmed = part.trim();
        if let Some(val) = trimmed.strip_prefix("filename=") {
            return Some(val.trim_matches('"').to_string());
        }
    }
    None
}

fn normalize_explicit_url(raw: &str) -> Result<String> {
    let trimmed = raw.trim();
    if trimmed.starts_with("http://") || trimmed.starts_with("https://") {
        Url::parse(trimmed).with_context(|| format!("invalid SNAPSHOT_URL: {trimmed}"))?;
        Ok(trimmed.to_string())
    } else {
        let candidate = format!("http://{trimmed}");
        Url::parse(&candidate).with_context(|| format!("invalid SNAPSHOT_URL: {trimmed}"))?;
        Ok(candidate)
    }
}

fn normalize_peer_base_url(raw: &str) -> Option<String> {
    let trimmed = raw.trim().trim_end_matches('/');
    if trimmed.is_empty() {
        return None;
    }
    if trimmed.starts_with("http://") || trimmed.starts_with("https://") {
        let url = Url::parse(trimmed).ok()?;
        let host = url.host_str()?;
        let port_part = url.port().map(|p| format!(":{p}")).unwrap_or_default();
        let path_part = url.path().trim_end_matches('/');
        if path_part.is_empty() || path_part == "/" {
            return Some(format!("{}://{host}{port_part}", url.scheme()));
        }
        return Some(format!("{}://{host}{port_part}{path_part}", url.scheme()));
    }

    // Bare `host:port`, `[ipv6]:port`, or bare IP/hostname (defaulting to port 8899).
    let with_port = if trimmed.starts_with('[') {
        if trimmed.contains("]:") {
            trimmed.to_string()
        } else {
            format!("{trimmed}:8899")
        }
    } else if trimmed.contains(':') {
        trimmed.to_string()
    } else {
        format!("{trimmed}:8899")
    };

    let candidate = format!("http://{with_port}");
    Url::parse(&candidate).ok()?;
    Some(candidate)
}

fn peer_label_from_url(url: &str) -> String {
    match Url::parse(url) {
        Ok(u) => {
            let host = u.host_str().unwrap_or(url);
            match u.port() {
                Some(p) => format!("{host}:{p}"),
                None => host.to_string(),
            }
        }
        Err(_) => url.to_string(),
    }
}

fn detect_compression_from_name(name: &str) -> Option<CompressionKind> {
    let lower = name.split('?').next().unwrap_or(name).to_ascii_lowercase();
    if lower.ends_with(".tar.zst") || lower.ends_with(".zst") {
        Some(CompressionKind::Zstd)
    } else if lower.ends_with(".tar.bz2") || lower.ends_with(".bz2") {
        Some(CompressionKind::Bzip2)
    } else if lower.ends_with(".tar") {
        Some(CompressionKind::UncompressedTar)
    } else {
        None
    }
}

fn is_incremental_snapshot_url(url: &str) -> bool {
    let no_query = url.split('?').next().unwrap_or(url);
    let filename = no_query.rsplit('/').next().unwrap_or(no_query);
    filename
        .to_ascii_lowercase()
        .starts_with("incremental-snapshot")
}

// ============================================================================
// Step 2: Zero-Temp-Disk Streaming Decompress + Tar + AppendVec -> RocksDB
// ============================================================================

struct IngestSummary {
    snapshot_slot: u64,
    bytes_downloaded: u64,
    accounts_loaded: u64,
    owner_tokens_loaded: u64,
}

/// Bridges an async `tokio::sync::mpsc::Receiver<io::Result<Bytes>>` to a synchronous
/// `std::io::Read` for zero-temp-disk streaming into `zstd`/`bzip2` + `tar::Archive`.
struct ChannelReader {
    rx: mpsc::Receiver<io::Result<Bytes>>,
    current: Bytes,
    offset: usize,
    eof: bool,
}

impl ChannelReader {
    fn new(rx: mpsc::Receiver<io::Result<Bytes>>) -> Self {
        Self {
            rx,
            current: Bytes::new(),
            offset: 0,
            eof: false,
        }
    }
}

impl Read for ChannelReader {
    fn read(&mut self, dst: &mut [u8]) -> io::Result<usize> {
        if dst.is_empty() || self.eof {
            return Ok(0);
        }

        while self.offset >= self.current.len() {
            match self.rx.blocking_recv() {
                Some(Ok(chunk)) => {
                    if chunk.is_empty() {
                        continue;
                    }
                    self.current = chunk;
                    self.offset = 0;
                }
                Some(Err(err)) => {
                    self.eof = true;
                    return Err(err);
                }
                None => {
                    self.eof = true;
                    return Ok(0);
                }
            }
        }

        let avail = &self.current[self.offset..];
        let n = avail.len().min(dst.len());
        dst[..n].copy_from_slice(&avail[..n]);
        self.offset += n;
        Ok(n)
    }
}

async fn stream_download_and_ingest(
    client: &Client,
    db: Arc<StateDb>,
    candidate: &SnapshotCandidate,
    progress: Arc<RwLock<SnapshotProgress>>,
) -> Result<IngestSummary> {
    let resp = client
        .get(&candidate.final_url)
        .send()
        .await
        .with_context(|| format!("GET {} failed", candidate.final_url))?;

    if !resp.status().is_success() {
        bail!(
            "GET {} returned HTTP {}",
            candidate.final_url,
            resp.status()
        );
    }

    let resolved_url = resp.url().to_string();
    let expected_total = parse_content_length(resp.headers()).unwrap_or(candidate.total_bytes);
    let url_slot = extract_snapshot_slot_from_filename(&resolved_url)
        .or_else(|| {
            content_disposition_filename(resp.headers())
                .and_then(|n| extract_snapshot_slot_from_filename(&n))
        })
        .unwrap_or(candidate.snapshot_slot);
    let compression_hint = detect_compression_from_name(&resolved_url).or(candidate.compression_hint);

    {
        let mut p = progress.write().await;
        p.status = "downloading".to_string();
        p.total_bytes = expected_total;
        if url_slot > 0 {
            p.snapshot_slot = url_slot;
        }
    }

    let bytes_downloaded = Arc::new(AtomicU64::new(0));
    let (tx, rx) = mpsc::channel::<io::Result<Bytes>>(STREAM_CHANNEL_CAPACITY);

    // Async producer: pulls HTTP chunks with stall timeout and feeds bounded channel.
    let bytes_dl_prod = Arc::clone(&bytes_downloaded);
    let progress_prod = Arc::clone(&progress);
    let producer = tokio::spawn(async move {
        let mut body = resp.bytes_stream();
        let mut downloaded: u64 = 0;
        let mut last_sync = Instant::now();

        loop {
            match tokio::time::timeout(STREAM_CHUNK_STALL_TIMEOUT, body.next()).await {
                Ok(Some(Ok(chunk))) => {
                    if chunk.is_empty() {
                        continue;
                    }
                    downloaded = downloaded.saturating_add(chunk.len() as u64);
                    bytes_dl_prod.store(downloaded, Ordering::Relaxed);

                    if last_sync.elapsed() >= PROGRESS_UPDATE_INTERVAL {
                        if let Ok(mut p) = progress_prod.try_write() {
                            p.bytes_downloaded = downloaded;
                        }
                        last_sync = Instant::now();
                    }

                    if tx.send(Ok(chunk)).await.is_err() {
                        // Consumer aborted early; stop reading immediately.
                        return Err(anyhow!("snapshot consumer closed channel early"));
                    }
                }
                Ok(Some(Err(err))) => {
                    let msg = format!("HTTP stream read error after {downloaded} bytes: {err}");
                    let _ = tx.send(Err(io::Error::other(msg.clone()))).await;
                    return Err(anyhow!(msg));
                }
                Ok(None) => {
                    if expected_total > 0 && downloaded < expected_total {
                        let msg = format!(
                            "truncated snapshot stream: got {downloaded} of {expected_total} bytes"
                        );
                        let _ = tx
                            .send(Err(io::Error::new(io::ErrorKind::UnexpectedEof, msg.clone())))
                            .await;
                        return Err(anyhow!(msg));
                    }
                    return Ok(downloaded);
                }
                Err(_) => {
                    let msg = format!(
                        "snapshot stream stalled for >{}s after {downloaded} bytes",
                        STREAM_CHUNK_STALL_TIMEOUT.as_secs()
                    );
                    let _ = tx
                        .send(Err(io::Error::new(io::ErrorKind::TimedOut, msg.clone())))
                        .await;
                    return Err(anyhow!(msg));
                }
            }
        }
    });

    // Blocking consumer: single-pass decompress -> tar -> AppendVec -> RocksDB bulk batch.
    let bytes_dl_cons = Arc::clone(&bytes_downloaded);
    let progress_cons = Arc::clone(&progress);
    let consumer = tokio::task::spawn_blocking(move || -> Result<IngestSummary> {
        let channel_reader = ChannelReader::new(rx);
        let mut buf_reader = BufReader::with_capacity(DECOMPRESS_BUF_CAPACITY, channel_reader);

        let compression = detect_compression_magic(&mut buf_reader, compression_hint)?;
        info!(compression = ?compression, "detected snapshot compression format");

        match compression {
            CompressionKind::Zstd => {
                let decoder = zstd::stream::read::Decoder::with_buffer(buf_reader)
                    .context("failed to initialize zstd streaming decoder")?;
                ingest_tar_stream(
                    decoder,
                    &db,
                    url_slot,
                    &bytes_dl_cons,
                    &progress_cons,
                )
            }
            CompressionKind::Bzip2 => {
                let decoder = MultiBzDecoder::new(buf_reader);
                ingest_tar_stream(
                    decoder,
                    &db,
                    url_slot,
                    &bytes_dl_cons,
                    &progress_cons,
                )
            }
            CompressionKind::UncompressedTar => ingest_tar_stream(
                buf_reader,
                &db,
                url_slot,
                &bytes_dl_cons,
                &progress_cons,
            ),
        }
    });

    let consumer_res = consumer.await.context("snapshot consumer task panicked")?;
    let producer_res = producer.await.context("snapshot producer task panicked")?;

    let mut summary = consumer_res?;
    let producer_bytes = producer_res?;
    summary.bytes_downloaded = producer_bytes.max(summary.bytes_downloaded);
    Ok(summary)
}

/// Peeks the first 4 bytes of `reader` to identify Zstd (`28 B5 2F FD`) or Bzip2 (`BZh`),
/// falling back to the filename/URL compression hint.
fn detect_compression_magic<R: BufRead>(
    reader: &mut R,
    hint: Option<CompressionKind>,
) -> Result<CompressionKind> {
    let head = reader
        .fill_buf()
        .context("failed reading compression header bytes from snapshot stream")?;
    if head.is_empty() {
        bail!("snapshot stream returned 0 bytes");
    }
    if head.len() >= 4 && head[0..4] == [0x28, 0xB5, 0x2F, 0xFD] {
        return Ok(CompressionKind::Zstd);
    }
    if head.len() >= 3 && &head[0..3] == b"BZh" {
        return Ok(CompressionKind::Bzip2);
    }
    if let Some(h) = hint {
        return Ok(h);
    }
    // Check POSIX tar "ustar" magic at offset 257 if buffered.
    if head.len() >= 262 && &head[257..262] == b"ustar" {
        return Ok(CompressionKind::UncompressedTar);
    }
    Ok(CompressionKind::Zstd)
}

/// Streams a decompressed tar archive directly into `StateDb::bulk_put_snapshot_batch`
/// without creating any temporary files on disk.
fn ingest_tar_stream<R: Read>(
    reader: R,
    db: &StateDb,
    url_slot: u64,
    bytes_downloaded: &AtomicU64,
    progress: &RwLock<SnapshotProgress>,
) -> Result<IngestSummary> {
    let mut archive = Archive::new(reader);
    let mut batch: Vec<([u8; 32], StoredAccount)> = Vec::with_capacity(SNAPSHOT_BATCH_SIZE);

    let mut accounts_loaded: u64 = 0;
    let mut owner_tokens_loaded: u64 = 0;
    let mut total_parsed_accounts: u64 = 0;
    let mut manifest_slot: Option<u64> = None;
    let mut max_appendvec_slot: u64 = 0;
    let mut last_progress_sync = Instant::now();

    {
        let entries = archive
            .entries()
            .context("failed to read entries from snapshot tar stream")?;

        for entry_res in entries {
            let mut entry = entry_res.context("failed reading tar entry header")?;
            if !entry.header().entry_type().is_file() {
                continue;
            }

            let path_str = entry
                .path()
                .context("invalid UTF-8/path in tar entry")?
                .to_string_lossy()
                .into_owned();

            if let Some(mslot) = parse_manifest_path_slot(&path_str) {
                manifest_slot = Some(manifest_slot.map_or(mslot, |prev| prev.max(mslot)));
                let max_bytes_u64 = MAX_MANIFEST_BYTES as u64;
                let entry_size = entry.header().size().unwrap_or(0);
                if entry_size > 0 && entry_size <= max_bytes_u64 {
                    let mut manifest_buf = Vec::with_capacity(entry_size as usize);
                    (&mut entry)
                        .take(max_bytes_u64)
                        .read_to_end(&mut manifest_buf)
                        .with_context(|| format!("failed reading snapshot manifest {path_str}"))?;

                    let manifest_len = manifest_buf.len();
                    match parse_manifest_bank_header(&manifest_buf, Some(mslot)) {
                        Ok(hdr) => {
                            if let Err(err) = db.put_bank_supply(hdr.capitalization) {
                                warn!(
                                    manifest_slot = mslot,
                                    capitalization = hdr.capitalization,
                                    error = %err,
                                    "failed persisting Bank capitalization to RocksDB"
                                );
                            }
                            match encode_bank_inflation_json(&hdr.inflation) {
                                Ok(json_bytes) => {
                                    if let Err(err) = db.put_bank_inflation(&json_bytes) {
                                        warn!(
                                            manifest_slot = mslot,
                                            error = %err,
                                            "failed persisting Bank inflation config to RocksDB"
                                        );
                                    }
                                }
                                Err(err) => {
                                    warn!(
                                        manifest_slot = mslot,
                                        error = %err,
                                        "failed encoding Bank inflation config JSON"
                                    );
                                }
                            }
                            info!(
                                manifest_slot = mslot,
                                capitalization = hdr.capitalization,
                                slots_per_year = hdr.slots_per_year,
                                foundation = hdr.inflation.foundation,
                                "persisted real Bank capitalization and inflation from snapshot manifest"
                            );
                        }
                        Err(err) => {
                            debug!(
                                manifest_slot = mslot,
                                manifest_bytes = manifest_len,
                                error = %err,
                                "non-fatal: snapshot manifest did not carry a parseable BankFields header"
                            );
                        }
                    }

                    let parsed = parse_manifest_epoch_stakes(&manifest_buf, None);
                    drop(manifest_buf);

                    match parsed {
                        Ok(epochs) => {
                            let mut persisted_epochs = Vec::with_capacity(epochs.len());
                            for ep in &epochs {
                                let mut saved = false;
                                if !ep.vote_stakes.is_empty() {
                                    if let Err(err) =
                                        db.put_epoch_vote_stakes(ep.epoch, &ep.vote_stakes)
                                    {
                                        warn!(
                                            epoch = ep.epoch,
                                            manifest_slot = mslot,
                                            error = %err,
                                            "failed persisting manifest vote stakes to RocksDB"
                                        );
                                    } else {
                                        saved = true;
                                    }
                                }
                                if !ep.node_stakes.is_empty() {
                                    if let Err(err) = db.put_epoch_stakes(ep.epoch, &ep.node_stakes)
                                    {
                                        warn!(
                                            epoch = ep.epoch,
                                            manifest_slot = mslot,
                                            error = %err,
                                            "failed persisting manifest node stakes to RocksDB"
                                        );
                                    } else {
                                        saved = true;
                                    }
                                }
                                if saved {
                                    persisted_epochs.push(ep.epoch);
                                }
                            }
                            if !persisted_epochs.is_empty() {
                                info!(
                                    manifest_slot = mslot,
                                    manifest_bytes = manifest_len,
                                    epochs = ?persisted_epochs,
                                    "persisted frozen EpochStakes from snapshot manifest"
                                );
                            }
                        }
                        Err(err) => {
                            warn!(
                                manifest_slot = mslot,
                                manifest_bytes = manifest_len,
                                error = %err,
                                "non-fatal: failed parsing EpochStakes from snapshot manifest; continuing ingest"
                            );
                        }
                    }
                } else if entry_size > max_bytes_u64 {
                    warn!(
                        manifest_slot = mslot,
                        entry_size,
                        max_manifest_bytes = MAX_MANIFEST_BYTES,
                        "snapshot manifest exceeds MAX_MANIFEST_BYTES; skipping EpochStakes extraction"
                    );
                }
                continue;
            }

            let Some(file_slot) = parse_appendvec_path_slot(&path_str) else {
                continue;
            };
            if file_slot > max_appendvec_slot {
                max_appendvec_slot = file_slot;
            }

            let report = parse_appendvec_reader(&mut entry, file_slot, |pubkey, acct| {
                batch.push((pubkey, acct));
                if batch.len() >= SNAPSHOT_BATCH_SIZE {
                    let (a_written, t_written) = db
                        .bulk_put_snapshot_batch(&batch)
                        .context("bulk_put_snapshot_batch failed")?;
                    accounts_loaded = accounts_loaded.saturating_add(a_written);
                    owner_tokens_loaded = owner_tokens_loaded.saturating_add(t_written);
                    batch.clear();

                    if last_progress_sync.elapsed() >= PROGRESS_UPDATE_INTERVAL {
                        let current_slot = manifest_slot
                            .or((url_slot > 0).then_some(url_slot))
                            .unwrap_or(max_appendvec_slot);
                        let mut p = progress.blocking_write();
                        p.bytes_downloaded = bytes_downloaded.load(Ordering::Relaxed);
                        p.accounts_loaded = accounts_loaded;
                        p.owner_tokens_loaded = owner_tokens_loaded;
                        if current_slot > 0 {
                            p.snapshot_slot = current_slot;
                        }
                        last_progress_sync = Instant::now();
                    }
                }
                Ok(())
            })
            .with_context(|| format!("failed streaming AppendVec {path_str}"))?;

            total_parsed_accounts = total_parsed_accounts.saturating_add(report.accounts_parsed);
        }
    }

    // Flush tail batch.
    if !batch.is_empty() {
        let (a_written, t_written) = db
            .bulk_put_snapshot_batch(&batch)
            .context("final bulk_put_snapshot_batch failed")?;
        accounts_loaded = accounts_loaded.saturating_add(a_written);
        owner_tokens_loaded = owner_tokens_loaded.saturating_add(t_written);
        batch.clear();
    }

    // Drain any trailing POSIX tar block padding so the decompressor verifies its final frame
    // checksum and the HTTP producer reaches clean EOF.
    let mut inner = archive.into_inner();
    io::copy(&mut inner, &mut io::sink())
        .context("snapshot archive failed final decompression/checksum verification")?;

    if total_parsed_accounts == 0 {
        bail!("snapshot archive contained zero valid AppendVec accounts");
    }

    let final_slot = manifest_slot
        .or((url_slot > 0).then_some(url_slot))
        .unwrap_or(max_appendvec_slot);

    let final_bytes = bytes_downloaded.load(Ordering::Relaxed);
    {
        let mut p = progress.blocking_write();
        p.bytes_downloaded = final_bytes;
        p.accounts_loaded = accounts_loaded;
        p.owner_tokens_loaded = owner_tokens_loaded;
        p.snapshot_slot = final_slot;
    }

    Ok(IngestSummary {
        snapshot_slot: final_slot,
        bytes_downloaded: final_bytes,
        accounts_loaded,
        owner_tokens_loaded,
    })
}

/// Extracts `<slot>` from `snapshots/<slot>/<slot>` inside a Solana snapshot tar archive.
fn parse_manifest_path_slot(path: &str) -> Option<u64> {
    let normalized = path.replace('\\', "/");
    let trimmed = normalized
        .trim_start_matches("./")
        .trim_start_matches('/');
    let rest = trimmed.strip_prefix("snapshots/")?;
    let (dir_slot, file_name) = rest.split_once('/')?;
    if file_name.contains('/') || dir_slot != file_name {
        return None;
    }
    dir_slot.parse::<u64>().ok()
}

// ============================================================================
// Step 3: Zero-RPC P2P Snapshot Manifest `EpochStakes` Fetcher
// ============================================================================

/// Aborts a spawned producer task immediately when dropped (on timeout or early consumer exit)
/// so the underlying HTTP connection closes and `tx` drops without leaking background tasks.
struct AbortOnDrop(Option<tokio::task::JoinHandle<()>>);

impl AbortOnDrop {
    fn new(handle: tokio::task::JoinHandle<()>) -> Self {
        Self(Some(handle))
    }

    async fn abort_and_wait(mut self) {
        if let Some(handle) = self.0.take() {
            handle.abort();
            let _ = handle.await;
        }
    }
}

impl Drop for AbortOnDrop {
    fn drop(&mut self) {
        if let Some(handle) = self.0.take() {
            handle.abort();
        }
    }
}

/// Fetches and parses frozen `VersionedEpochStakes` directly from a P2P gossip validator's
/// `incremental-snapshot` (falling back to `snapshot`) tar stream with 0 temp disk and 0 external RPC.
/// Stops downloading immediately once `snapshots/<slot>/<slot>` is read (~25–35 MB compressed, ~2–5s).
pub async fn fetch_manifest_epoch_stakes_p2p(
    cfg: &SnapshotConfig,
    expected_epoch: Option<u64>,
) -> Result<ManifestFetchResult> {
    let probe_client = Client::builder()
        .redirect(Policy::none())
        .connect_timeout(HEAD_PROBE_TIMEOUT)
        .timeout(HEAD_PROBE_TIMEOUT)
        .user_agent("blood-state/0.1")
        .build()
        .context("failed to construct manifest probe HTTP client")?;

    let stream_client = Client::builder()
        .redirect(Policy::limited(5))
        .connect_timeout(Duration::from_secs(10))
        .tcp_keepalive(Some(Duration::from_secs(15)))
        .user_agent("blood-state/0.1")
        .build()
        .context("failed to construct manifest stream HTTP client")?;

    let candidates = discover_manifest_candidates(&probe_client, &stream_client, cfg).await?;
    if candidates.is_empty() {
        bail!("no reachable P2P snapshot peers found for manifest EpochStakes fetch");
    }

    let attempts = candidates.len().min(MAX_MANIFEST_FETCH_ATTEMPTS);
    let mut last_err: Option<anyhow::Error> = None;

    for (idx, candidate) in candidates.iter().take(attempts).enumerate() {
        info!(
            attempt = idx + 1,
            max_attempts = attempts,
            peer = %candidate.peer_label,
            url = %candidate.final_url,
            snapshot_slot = candidate.snapshot_slot,
            incremental = candidate.is_incremental,
            rtt_ms = format_args!("{:.1}", candidate.rtt_ms),
            expected_epoch = ?expected_epoch,
            "streaming P2P snapshot manifest for EpochStakes"
        );

        let attempt_res = tokio::time::timeout(
            MANIFEST_STREAM_TOTAL_TIMEOUT,
            stream_and_extract_manifest(&stream_client, candidate, expected_epoch),
        )
        .await;

        match attempt_res {
            Ok(Ok(result)) => {
                let epoch_ids: Vec<u64> = result.epochs.iter().map(|e| e.epoch).collect();
                info!(
                    peer = %result.peer_label,
                    snapshot_slot = result.snapshot_slot,
                    bytes_downloaded = result.bytes_downloaded,
                    epochs_extracted = result.epochs.len(),
                    epochs = ?epoch_ids,
                    "fetched frozen EpochStakes from P2P snapshot manifest"
                );
                return Ok(result);
            }
            Ok(Err(err)) => {
                warn!(
                    attempt = idx + 1,
                    max_attempts = attempts,
                    peer = %candidate.peer_label,
                    error = %err,
                    "P2P snapshot manifest fetch attempt failed"
                );
                last_err = Some(err);
            }
            Err(_) => {
                let err = anyhow!(
                    "P2P snapshot manifest stream from {} exceeded {}s timeout",
                    candidate.peer_label,
                    MANIFEST_STREAM_TOTAL_TIMEOUT.as_secs()
                );
                warn!(
                    attempt = idx + 1,
                    max_attempts = attempts,
                    peer = %candidate.peer_label,
                    timeout_secs = MANIFEST_STREAM_TOTAL_TIMEOUT.as_secs(),
                    "P2P snapshot manifest fetch attempt timed out"
                );
                last_err = Some(err);
            }
        }
    }

    Err(last_err.unwrap_or_else(|| anyhow!("all P2P snapshot manifest fetch attempts failed")))
}

/// Discovers and ranks P2P snapshot peers strictly from local/configured sources
/// (`cfg.extra_peers`, local Blood Node `{cfg.node_url}/nodes`, and `cfg.explicit_url`),
/// never calling external Solana RPC endpoints.
async fn discover_manifest_candidates(
    probe_client: &Client,
    stream_client: &Client,
    cfg: &SnapshotConfig,
) -> Result<Vec<ManifestPeerCandidate>> {
    let mut raw_peers: Vec<RawPeer> = Vec::new();
    let mut direct_explicit_url: Option<String> = None;

    // 1. Configured P2P gossip peers (`SNAPSHOT_PEERS`).
    for peer in &cfg.extra_peers {
        if let Some(base_url) = normalize_peer_base_url(peer) {
            raw_peers.push(RawPeer {
                base_url,
                rtt_ms: 0.0,
                is_explicit: true,
            });
        }
    }

    // 2. Local Blood Node gossip roster (`GET {node_url}/nodes`).
    if !cfg.node_url.trim().is_empty() {
        match fetch_blood_node_peers(stream_client, &cfg.node_url).await {
            Ok(peers) => {
                debug!(
                    count = peers.len(),
                    node_url = %cfg.node_url,
                    "parsed P2P gossip peers from Blood Node /nodes for manifest fetch"
                );
                raw_peers.extend(peers);
            }
            Err(err) => {
                debug!(
                    error = %err,
                    node_url = %cfg.node_url,
                    "could not read Blood Node /nodes for manifest fetch"
                );
            }
        }
    }

    // 3. Explicit snapshot URL (`SNAPSHOT_URL`), if configured.
    if let Some(explicit) = cfg
        .explicit_url
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        match normalize_explicit_url(explicit) {
            Ok(normalized) => {
                let is_base_only = Url::parse(&normalized)
                    .map(|u| u.path().is_empty() || u.path() == "/")
                    .unwrap_or(false);
                if is_base_only {
                    if let Some(base_url) = normalize_peer_base_url(&normalized) {
                        raw_peers.push(RawPeer {
                            base_url,
                            rtt_ms: 0.0,
                            is_explicit: true,
                        });
                    }
                } else {
                    direct_explicit_url = Some(normalized);
                }
            }
            Err(err) => {
                warn!(
                    error = %err,
                    "ignoring invalid explicit SNAPSHOT_URL for manifest fetch"
                );
            }
        }
    }

    let top_peers: Vec<RawPeer> = dedupe_and_sort_peers(raw_peers)
        .into_iter()
        .take(MAX_MANIFEST_PROBE_PEERS)
        .collect();

    let mut candidates: Vec<ManifestPeerCandidate> = if top_peers.is_empty() {
        Vec::new()
    } else {
        debug!(
            peers = top_peers.len(),
            "probing top P2P gossip peers with HEAD for incremental/full snapshot manifest"
        );
        stream::iter(top_peers)
            .map(|peer| {
                let client = probe_client.clone();
                async move { probe_manifest_peer_head(&client, &peer).await }
            })
            .buffer_unordered(MAX_MANIFEST_PROBE_PEERS)
            .collect::<Vec<_>>()
            .await
            .into_iter()
            .flatten()
            .collect()
    };

    if let Some(explicit_url) = direct_explicit_url {
        let explicit_cand = probe_explicit_manifest_url(probe_client, &explicit_url).await;
        candidates.push(explicit_cand);
    }

    let mut by_url: HashMap<String, ManifestPeerCandidate> =
        HashMap::with_capacity(candidates.len());
    for cand in candidates {
        match by_url.get_mut(&cand.final_url) {
            Some(existing) => {
                if cand.is_incremental && !existing.is_incremental {
                    existing.is_incremental = true;
                }
                if cand.snapshot_slot > existing.snapshot_slot {
                    existing.snapshot_slot = cand.snapshot_slot;
                }
                if cand.rtt_ms < existing.rtt_ms {
                    existing.rtt_ms = cand.rtt_ms;
                }
            }
            None => {
                by_url.insert(cand.final_url.clone(), cand);
            }
        }
    }

    let mut ranked: Vec<ManifestPeerCandidate> = by_url.into_values().collect();
    rank_manifest_candidates(&mut ranked);
    Ok(ranked)
}

/// Probes a P2P peer with `HEAD` (3s timeout, `Policy::none()` redirect resolution):
/// tries `/incremental-snapshot.tar.bz2` first, falling back to `/snapshot.tar.bz2`
/// (and `/snapshot.tar.zst`) only when the peer responds with a non-2xx HTTP status.
async fn probe_manifest_peer_head(
    client: &Client,
    peer: &RawPeer,
) -> Option<ManifestPeerCandidate> {
    let endpoints: [(&str, bool); 3] = [
        ("/incremental-snapshot.tar.bz2", true),
        ("/snapshot.tar.bz2", false),
        ("/snapshot.tar.zst", false),
    ];

    for (path, probed_incremental) in endpoints {
        let probe_url = format!("{}{path}", peer.base_url);
        let probe_start = Instant::now();
        match head_with_single_redirect_outcome(client, &probe_url).await {
            HeadProbeOutcome::Found {
                final_url,
                snapshot_slot,
                total_bytes: _,
                compression_hint,
            } => {
                let rtt_ms = probe_start.elapsed().as_secs_f64() * 1_000.0;
                let is_incremental =
                    probed_incremental || is_incremental_snapshot_url(&final_url);
                return Some(ManifestPeerCandidate {
                    peer_label: peer_label_from_url(&peer.base_url),
                    final_url,
                    snapshot_slot,
                    is_incremental,
                    rtt_ms,
                    compression_hint,
                });
            }
            HeadProbeOutcome::NotFound => continue,
            HeadProbeOutcome::TransportError => return None,
        }
    }

    None
}

async fn probe_explicit_manifest_url(probe_client: &Client, url: &str) -> ManifestPeerCandidate {
    let start = Instant::now();
    let label = peer_label_from_url(url);
    let mut final_url = url.to_string();
    let mut snapshot_slot = extract_snapshot_slot_from_filename(url).unwrap_or(0);
    let mut compression_hint = detect_compression_from_name(url);
    let mut rtt_ms = 10_000.0;

    if let HeadProbeOutcome::Found {
        final_url: resolved,
        snapshot_slot: slot,
        total_bytes: _,
        compression_hint: comp,
    } = head_with_single_redirect_outcome(probe_client, url).await
    {
        rtt_ms = start.elapsed().as_secs_f64() * 1_000.0;
        final_url = resolved;
        if slot > 0 {
            snapshot_slot = slot;
        }
        if comp.is_some() {
            compression_hint = comp;
        }
    }

    let is_incremental =
        is_incremental_snapshot_url(&final_url) || is_incremental_snapshot_url(url);

    ManifestPeerCandidate {
        peer_label: label,
        final_url,
        snapshot_slot,
        is_incremental,
        rtt_ms,
        compression_hint,
    }
}

/// Ranks reachable manifest peers by `(is_incremental DESC, snapshot_slot DESC, rtt_ms ASC)`.
fn rank_manifest_candidates(candidates: &mut [ManifestPeerCandidate]) {
    candidates.sort_by(|a, b| {
        b.is_incremental
            .cmp(&a.is_incremental)
            .then_with(|| b.snapshot_slot.cmp(&a.snapshot_slot))
            .then_with(|| a.rtt_ms.total_cmp(&b.rtt_ms))
    });
}

async fn stream_and_extract_manifest(
    client: &Client,
    candidate: &ManifestPeerCandidate,
    expected_epoch: Option<u64>,
) -> Result<ManifestFetchResult> {
    let resp = client
        .get(&candidate.final_url)
        .send()
        .await
        .with_context(|| format!("GET {} failed", candidate.final_url))?;

    if !resp.status().is_success() {
        bail!(
            "GET {} returned HTTP {}",
            candidate.final_url,
            resp.status()
        );
    }

    let resolved_url = resp.url().to_string();
    let url_slot = extract_snapshot_slot_from_filename(&resolved_url)
        .or_else(|| {
            content_disposition_filename(resp.headers())
                .and_then(|n| extract_snapshot_slot_from_filename(&n))
        })
        .unwrap_or(candidate.snapshot_slot);
    let compression_hint =
        detect_compression_from_name(&resolved_url).or(candidate.compression_hint);

    let bytes_downloaded = Arc::new(AtomicU64::new(0));
    let (tx, rx) = mpsc::channel::<io::Result<Bytes>>(MANIFEST_STREAM_CHANNEL_CAPACITY);

    // Async HTTP producer: streams compressed chunks into the bounded channel and aborts
    // the moment the blocking consumer drops `rx` after extracting `snapshots/<slot>/<slot>`.
    let bytes_dl_prod = Arc::clone(&bytes_downloaded);
    let producer_guard = AbortOnDrop::new(tokio::spawn(async move {
        let mut body = resp.bytes_stream();
        let mut downloaded: u64 = 0;

        loop {
            tokio::select! {
                biased;
                _ = tx.closed() => {
                    break;
                }
                next = body.next() => {
                    match next {
                        Some(Ok(chunk)) => {
                            if chunk.is_empty() {
                                continue;
                            }
                            downloaded = downloaded.saturating_add(chunk.len() as u64);
                            bytes_dl_prod.store(downloaded, Ordering::Relaxed);
                            if tx.send(Ok(chunk)).await.is_err() {
                                break;
                            }
                        }
                        Some(Err(err)) => {
                            let msg = format!(
                                "HTTP manifest stream read error after {downloaded} bytes: {err}"
                            );
                            let _ = tx.send(Err(io::Error::other(msg))).await;
                            break;
                        }
                        None => break,
                    }
                }
            }
        }
    }));

    // Blocking consumer: decompress -> extract ONLY `snapshots/<slot>/<slot>` -> drop reader
    // immediately so the HTTP stream aborts -> parse `VersionedEpochStakes`.
    let consumer = tokio::task::spawn_blocking(
        move || -> Result<(u64, Vec<ManifestEpochStakes>, Option<ManifestBankHeader>)> {
            let (manifest_slot, raw_bytes) = {
                let channel_reader = ChannelReader::new(rx);
                let mut buf_reader =
                    BufReader::with_capacity(MANIFEST_DECOMPRESS_BUF_CAPACITY, channel_reader);
                let compression = detect_compression_magic(&mut buf_reader, compression_hint)?;
                debug!(compression = ?compression, "detected manifest compression format");

                match compression {
                    CompressionKind::Zstd => {
                        let decoder = zstd::stream::read::Decoder::with_buffer(buf_reader)
                            .context("failed to initialize zstd streaming decoder")?;
                        extract_manifest_bytes_from_tar(decoder, MAX_MANIFEST_BYTES)
                            .context("failed extracting manifest from zstd tar stream")?
                    }
                    CompressionKind::Bzip2 => {
                        let decoder = MultiBzDecoder::new(buf_reader);
                        extract_manifest_bytes_from_tar(decoder, MAX_MANIFEST_BYTES)
                            .context("failed extracting manifest from bzip2 tar stream")?
                    }
                    CompressionKind::UncompressedTar => {
                        extract_manifest_bytes_from_tar(buf_reader, MAX_MANIFEST_BYTES)
                            .context("failed extracting manifest from uncompressed tar stream")?
                    }
                }
            };
            // `decoder`, `buf_reader`, `channel_reader`, and `rx` are dropped here before
            // parsing starts, closing the HTTP stream immediately with zero wasted bandwidth.

            let bank_header = parse_manifest_bank_header(
                &raw_bytes,
                (manifest_slot > 0).then_some(manifest_slot),
            )
            .ok();
            let epochs = parse_manifest_epoch_stakes(&raw_bytes, expected_epoch)
                .context("failed parsing VersionedEpochStakes from snapshot manifest")?;
            drop(raw_bytes);
            Ok((manifest_slot, epochs, bank_header))
        },
    );

    let consumer_res = consumer
        .await
        .context("manifest consumer task panicked")?;
    producer_guard.abort_and_wait().await;

    let (manifest_slot, epochs, bank_header) = consumer_res?;
    let snapshot_slot = if manifest_slot > 0 {
        manifest_slot
    } else {
        url_slot
    };
    let downloaded = bytes_downloaded.load(Ordering::Relaxed);

    if epochs.is_empty() {
        bail!(
            "manifest at slot {} from {} contained zero EpochStakes entries",
            snapshot_slot,
            candidate.peer_label
        );
    }
    if let Some(exp) = expected_epoch {
        if !epochs.iter().any(|x| x.epoch == exp) {
            let found: Vec<u64> = epochs.iter().map(|x| x.epoch).collect();
            bail!(
                "manifest at slot {} from {} missing expected epoch {} (found {:?})",
                snapshot_slot,
                candidate.peer_label,
                exp,
                found
            );
        }
    }

    Ok(ManifestFetchResult {
        peer_label: candidate.peer_label.clone(),
        snapshot_slot,
        bytes_downloaded: downloaded,
        epochs,
        bank_header,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::appendvec::encode_appendvec_record;
    use crate::types::{SPL_TOKEN_PROGRAM_ID, SYSTEM_PROGRAM_ID};
    use axum::extract::State;
    use axum::http::{header, StatusCode as AxumStatus};
    use axum::response::{IntoResponse, Redirect, Response};
    use axum::routing::get;
    use axum::Router;
    use bzip2::write::BzEncoder;
    use bzip2::Compression as BzCompression;
    use std::io::Write;
    use tempfile::tempdir;
    use tokio::net::TcpListener;

    fn build_synthetic_snapshot_tar(snapshot_slot: u64, accounts_files: &[(&str, Vec<u8>)]) -> Vec<u8> {
        let mut tar_buf = Vec::new();
        {
            let mut builder = tar::Builder::new(&mut tar_buf);

            // version file
            let version = b"1.2.0";
            let mut hdr = tar::Header::new_gnu();
            hdr.set_size(version.len() as u64);
            hdr.set_cksum();
            builder.append_data(&mut hdr, "version", &version[..]).unwrap();

            // snapshots/<slot>/<slot> manifest stub
            let manifest = b"stub-bank-manifest";
            let mut mhdr = tar::Header::new_gnu();
            mhdr.set_size(manifest.len() as u64);
            mhdr.set_cksum();
            builder
                .append_data(
                    &mut mhdr,
                    format!("snapshots/{snapshot_slot}/{snapshot_slot}"),
                    &manifest[..],
                )
                .unwrap();

            for (path, data) in accounts_files {
                let mut ahdr = tar::Header::new_gnu();
                ahdr.set_size(data.len() as u64);
                ahdr.set_cksum();
                builder
                    .append_data(&mut ahdr, *path, data.as_slice())
                    .unwrap();
            }

            builder.finish().unwrap();
        }
        tar_buf
    }

    fn compress_zstd_multiframe(raw: &[u8]) -> Vec<u8> {
        let mid = raw.len() / 2;
        let mut out = zstd::stream::encode_all(&raw[..mid], 1).unwrap();
        let part2 = zstd::stream::encode_all(&raw[mid..], 1).unwrap();
        out.extend_from_slice(&part2);
        out
    }

    fn compress_bzip2(raw: &[u8]) -> Vec<u8> {
        let mut enc = BzEncoder::new(Vec::new(), BzCompression::fast());
        enc.write_all(raw).unwrap();
        enc.finish().unwrap()
    }

    fn make_spl_account_bytes(mint: [u8; 32], owner: [u8; 32], amount: u64) -> Vec<u8> {
        let mut data = vec![0u8; 165];
        data[0..32].copy_from_slice(&mint);
        data[32..64].copy_from_slice(&owner);
        data[64..72].copy_from_slice(&amount.to_le_bytes());
        data[108] = 1; // Initialized
        data
    }

    #[test]
    fn parses_nodes_json_variants_and_normalizes_urls() {
        let json = serde_json::json!({
            "at": 1750000000000u64,
            "nodes": [
                {"rpc": "198.51.100.10:8899", "rtt": 4.5},
                {"ip": "198.51.100.11", "rtt_ms": 12.0},
                [1, "validator", 3, "2.2.0", 2.1, 1, "198.51.100.12:8899"],
                [2, "private-only", 3, "2.2.0", 1.0, 1]
            ]
        });
        let peers = parse_nodes_json(&json);
        assert_eq!(peers.len(), 3);
        let sorted = dedupe_and_sort_peers(peers);
        assert_eq!(sorted[0].base_url, "http://198.51.100.12:8899");
        assert_eq!(sorted[1].base_url, "http://198.51.100.10:8899");
        assert_eq!(sorted[2].base_url, "http://198.51.100.11:8899");

        assert_eq!(
            parse_manifest_path_slot("snapshots/312345678/312345678"),
            Some(312_345_678)
        );
        assert_eq!(parse_manifest_path_slot("snapshots/312345678/status_cache"), None);
    }

    #[tokio::test]
    async fn end_to_end_streaming_zstd_redirect_out_of_order_reconcile_and_idempotent() {
        let snap_slot: u64 = 300_000_500;
        let wallet_a = [0x11u8; 32];
        let wallet_b = [0x22u8; 32];
        let mint = [0x33u8; 32];
        let token_ata = [0x44u8; 32];
        let dirty_key = [0x55u8; 32];
        let closed_key = [0x66u8; 32];

        // Newer AppendVec appears FIRST in tar; older AppendVec appears SECOND!
        let mut newer_av = Vec::new();
        newer_av.extend_from_slice(&encode_appendvec_record(
            2,
            &wallet_a,
            9_000_000,
            0,
            &SYSTEM_PROGRAM_ID,
            false,
            &[0u8; 32],
            &[],
        ));
        newer_av.extend_from_slice(&encode_appendvec_record(
            2,
            &token_ata,
            2_039_280,
            0,
            &SPL_TOKEN_PROGRAM_ID,
            false,
            &[0u8; 32],
            &make_spl_account_bytes(mint, wallet_a, 777_000),
        ));
        // Zero-lamport tombstone in newer slot closes `closed_key`.
        newer_av.extend_from_slice(&encode_appendvec_record(
            2,
            &closed_key,
            0,
            0,
            &SYSTEM_PROGRAM_ID,
            false,
            &[0u8; 32],
            &[],
        ));
        // Trailing zeros inside AppendVec must stop cleanly.
        newer_av.extend_from_slice(&[0u8; 512]);

        let mut older_av = Vec::new();
        // Stale older balance for wallet_a must NOT overwrite slot 300_000_500.
        older_av.extend_from_slice(&encode_appendvec_record(
            1,
            &wallet_a,
            100,
            0,
            &SYSTEM_PROGRAM_ID,
            false,
            &[0u8; 32],
            &[],
        ));
        // Stale older SPL token for closed_key must NOT resurrect closed_key.
        older_av.extend_from_slice(&encode_appendvec_record(
            1,
            &closed_key,
            2_039_280,
            0,
            &SPL_TOKEN_PROGRAM_ID,
            false,
            &[0u8; 32],
            &make_spl_account_bytes(mint, wallet_b, 999),
        ));
        // Account touched in live block > snap_slot during download -> must reconcile to stale=true.
        older_av.extend_from_slice(&encode_appendvec_record(
            1,
            &dirty_key,
            4_200_000,
            0,
            &SYSTEM_PROGRAM_ID,
            false,
            &[0u8; 32],
            &[1, 2, 3],
        ));

        let tar_bytes = build_synthetic_snapshot_tar(
            snap_slot,
            &[
                (&format!("accounts/{snap_slot}.1"), newer_av),
                ("accounts/300000100.0", older_av),
            ],
        );
        let zst_payload = Arc::new(compress_zstd_multiframe(&tar_bytes));
        let hits = Arc::new(AtomicU64::new(0));

        #[derive(Clone)]
        struct TestSrv {
            payload: Arc<Vec<u8>>,
            hits: Arc<AtomicU64>,
            snap_slot: u64,
        }

        async fn redirect_snap(State(s): State<TestSrv>) -> impl IntoResponse {
            Redirect::temporary(&format!("/full-snapshot-{}-TestHash.tar.zst", s.snap_slot))
        }

        async fn serve_snap(State(s): State<TestSrv>) -> Response {
            s.hits.fetch_add(1, Ordering::Relaxed);
            (
                AxumStatus::OK,
                [(header::CONTENT_LENGTH, s.payload.len().to_string())],
                (*s.payload).clone(),
            )
                .into_response()
        }

        let app = Router::new()
            .route("/snapshot.tar.zst", get(redirect_snap).head(redirect_snap))
            .route("/snapshot.tar.bz2", get(redirect_snap).head(redirect_snap))
            .route(
                "/full-snapshot-300000500-TestHash.tar.zst",
                get(serve_snap).head(serve_snap),
            )
            .with_state(TestSrv {
                payload: Arc::clone(&zst_payload),
                hits: Arc::clone(&hits),
                snap_slot,
            });

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server_task = tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

        let dir = tempdir().unwrap();
        let db = Arc::new(StateDb::open(dir.path(), 64).unwrap());
        // Simulate live /tap block at slot > snap_slot mutating `dirty_key` while snapshot loads.
        db.record_dirty_slot(snap_slot + 5, &[dirty_key]).unwrap();

        let progress = Arc::new(RwLock::new(SnapshotProgress::default()));
        let active = Arc::new(AtomicBool::new(false));

        let cfg = SnapshotConfig {
            node_url: String::new(),
            explicit_url: None,
            extra_peers: vec![format!("127.0.0.1:{}", addr.port())],
            min_speed_mbps: 0.01,
        };

        run_snapshot_bootstrap_inner(
            Arc::clone(&db),
            cfg.clone(),
            Arc::clone(&progress),
            Arc::clone(&active),
            false,
            Duration::from_millis(10),
        )
        .await
        .unwrap();

        assert!(db.is_snapshot_ready());
        assert_eq!(db.snapshot_slot(), snap_slot);
        assert!(!active.load(Ordering::Acquire));

        // Verify newer slot won over out-of-order older slot!
        let acc_a = db.get_account(&wallet_a).unwrap().unwrap();
        assert_eq!(acc_a.slot, snap_slot);
        assert_eq!(acc_a.lamports, 9_000_000);
        assert!(!acc_a.stale);

        // Verify SPL token indexed for wallet_a and tombstone kept wallet_b ghost-free!
        let tok_a = db.get_owner_tokens(&wallet_a, None, None, 10).unwrap();
        assert_eq!(tok_a.len(), 1);
        assert_eq!(tok_a[0].token_account, token_ata);
        assert_eq!(tok_a[0].amount, 777_000);
        assert!(db.get_owner_tokens(&wallet_b, None, None, 10).unwrap().is_empty());

        // Verify dirty account was reconciled to stale = true!
        let acc_dirty = db.get_account(&dirty_key).unwrap().unwrap();
        assert!(acc_dirty.stale);

        let p = progress.read().await.clone();
        assert_eq!(p.status, "ready");
        assert_eq!(p.snapshot_slot, snap_slot);
        assert!(p.accounts_loaded >= 4);
        assert_eq!(p.owner_tokens_loaded, 1);
        assert!(p.last_error.is_none());

        // Verify idempotency: running bootstrap again skips network completely!
        let hits_before = hits.load(Ordering::Relaxed);
        run_snapshot_bootstrap_inner(
            Arc::clone(&db),
            cfg,
            Arc::clone(&progress),
            Arc::clone(&active),
            false,
            Duration::from_millis(10),
        )
        .await
        .unwrap();
        assert_eq!(hits.load(Ordering::Relaxed), hits_before);

        server_task.abort();
    }

    #[tokio::test]
    async fn end_to_end_bzip2_and_midstream_disconnect_failover() {
        let snap_slot: u64 = 300_000_900;
        let pk = [0x9Au8; 32];
        let av = encode_appendvec_record(
            1,
            &pk,
            12_345_678,
            0,
            &SYSTEM_PROGRAM_ID,
            false,
            &[0u8; 32],
            b"hello-bz2",
        );
        let tar_bytes =
            build_synthetic_snapshot_tar(snap_slot, &[(&format!("accounts/{snap_slot}.0"), av)]);
        let bz2_payload = Arc::new(compress_bzip2(&tar_bytes));
        let attempt_counter = Arc::new(AtomicU64::new(0));

        #[derive(Clone)]
        struct FlakySrv {
            payload: Arc<Vec<u8>>,
            attempts: Arc<AtomicU64>,
        }

        async fn head_ok(State(s): State<FlakySrv>) -> Response {
            (
                AxumStatus::OK,
                [(header::CONTENT_LENGTH, s.payload.len().to_string())],
            )
                .into_response()
        }

        async fn get_flaky(State(s): State<FlakySrv>) -> Response {
            let n = s.attempts.fetch_add(1, Ordering::Relaxed);
            if n == 0 {
                // First GET returns truncated corrupt body -> must fail and retry cleanly!
                let half = s.payload[..(s.payload.len() / 2).max(1)].to_vec();
                return (
                    AxumStatus::OK,
                    [(header::CONTENT_LENGTH, s.payload.len().to_string())],
                    half,
                )
                    .into_response();
            }
            (
                AxumStatus::OK,
                [(header::CONTENT_LENGTH, s.payload.len().to_string())],
                (*s.payload).clone(),
            )
                .into_response()
        }

        let app = Router::new()
            .route(
                "/full-snapshot-300000900-Hash.tar.bz2",
                get(get_flaky).head(head_ok),
            )
            .with_state(FlakySrv {
                payload: Arc::clone(&bz2_payload),
                attempts: Arc::clone(&attempt_counter),
            });

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server_task = tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

        let dir = tempdir().unwrap();
        let db = Arc::new(StateDb::open(dir.path(), 64).unwrap());
        let progress = Arc::new(RwLock::new(SnapshotProgress::default()));
        let active = Arc::new(AtomicBool::new(false));

        let cfg = SnapshotConfig {
            node_url: String::new(),
            explicit_url: Some(format!(
                "http://127.0.0.1:{}/full-snapshot-300000900-Hash.tar.bz2",
                addr.port()
            )),
            extra_peers: Vec::new(),
            min_speed_mbps: 0.01,
        };

        run_snapshot_bootstrap_inner(
            Arc::clone(&db),
            cfg,
            Arc::clone(&progress),
            Arc::clone(&active),
            false,
            Duration::from_millis(20),
        )
        .await
        .unwrap();

        assert!(attempt_counter.load(Ordering::Relaxed) >= 2);
        assert!(db.is_snapshot_ready());
        assert_eq!(db.snapshot_slot(), snap_slot);
        let acc = db.get_account(&pk).unwrap().unwrap();
        assert_eq!(acc.lamports, 12_345_678);
        assert_eq!(acc.data, b"hello-bz2");

        server_task.abort();
    }

    #[test]
    fn manifest_peer_ranking_and_incremental_detection() {
        assert!(is_incremental_snapshot_url(
            "http://198.51.100.1:8899/incremental-snapshot-300000000-300005000-Hash.tar.zst"
        ));
        assert!(is_incremental_snapshot_url(
            "http://198.51.100.1:8899/incremental-snapshot.tar.bz2?token=abc"
        ));
        assert!(!is_incremental_snapshot_url(
            "http://198.51.100.1:8899/full-snapshot-300005000-Hash.tar.zst"
        ));
        assert!(!is_incremental_snapshot_url(
            "http://198.51.100.1:8899/snapshot.tar.bz2"
        ));

        let mut cands = vec![
            ManifestPeerCandidate {
                peer_label: "full-high".to_string(),
                final_url: "http://a/full-snapshot-400000000-H.tar.zst".to_string(),
                snapshot_slot: 400_000_000,
                is_incremental: false,
                rtt_ms: 1.0,
                compression_hint: Some(CompressionKind::Zstd),
            },
            ManifestPeerCandidate {
                peer_label: "inc-slow-same-slot".to_string(),
                final_url: "http://b/incremental-snapshot-399900000-399990000-H.tar.zst".to_string(),
                snapshot_slot: 399_990_000,
                is_incremental: true,
                rtt_ms: 25.0,
                compression_hint: Some(CompressionKind::Zstd),
            },
            ManifestPeerCandidate {
                peer_label: "inc-fast-same-slot".to_string(),
                final_url: "http://c/incremental-snapshot-399900000-399990000-H.tar.zst".to_string(),
                snapshot_slot: 399_990_000,
                is_incremental: true,
                rtt_ms: 4.0,
                compression_hint: Some(CompressionKind::Zstd),
            },
            ManifestPeerCandidate {
                peer_label: "inc-newest-slot".to_string(),
                final_url: "http://d/incremental-snapshot-399900000-399995000-H.tar.zst".to_string(),
                snapshot_slot: 399_995_000,
                is_incremental: true,
                rtt_ms: 18.0,
                compression_hint: Some(CompressionKind::Zstd),
            },
        ];

        rank_manifest_candidates(&mut cands);
        let labels: Vec<&str> = cands.iter().map(|c| c.peer_label.as_str()).collect();
        assert_eq!(
            labels,
            vec![
                "inc-newest-slot",
                "inc-fast-same-slot",
                "inc-slow-same-slot",
                "full-high",
            ]
        );
    }

    #[tokio::test]
    async fn manifest_head_probe_prefers_incremental_and_falls_back_to_full() {
        async fn redirect_inc() -> impl IntoResponse {
            Redirect::temporary("/incremental-snapshot-300000000-300005000-IncHash.tar.zst")
        }
        async fn redirect_full() -> impl IntoResponse {
            Redirect::temporary("/full-snapshot-300010000-FullHash.tar.zst")
        }
        async fn ok_head() -> Response {
            (AxumStatus::OK, [(header::CONTENT_LENGTH, "1024")]).into_response()
        }

        let app_inc = Router::new()
            .route(
                "/incremental-snapshot.tar.bz2",
                get(redirect_inc).head(redirect_inc),
            )
            .route(
                "/incremental-snapshot-300000000-300005000-IncHash.tar.zst",
                get(ok_head).head(ok_head),
            );

        let app_full = Router::new()
            .route("/snapshot.tar.bz2", get(redirect_full).head(redirect_full))
            .route(
                "/full-snapshot-300010000-FullHash.tar.zst",
                get(ok_head).head(ok_head),
            );

        let l_inc = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let a_inc = l_inc.local_addr().unwrap();
        let t_inc = tokio::spawn(async move {
            let _ = axum::serve(l_inc, app_inc).await;
        });

        let l_full = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let a_full = l_full.local_addr().unwrap();
        let t_full = tokio::spawn(async move {
            let _ = axum::serve(l_full, app_full).await;
        });

        let probe_client = Client::builder()
            .redirect(Policy::none())
            .connect_timeout(HEAD_PROBE_TIMEOUT)
            .timeout(HEAD_PROBE_TIMEOUT)
            .build()
            .unwrap();
        let stream_client = Client::builder()
            .redirect(Policy::limited(5))
            .connect_timeout(Duration::from_secs(5))
            .build()
            .unwrap();

        let cfg = SnapshotConfig {
            node_url: String::new(),
            explicit_url: None,
            extra_peers: vec![
                format!("127.0.0.1:{}", a_full.port()),
                format!("127.0.0.1:{}", a_inc.port()),
            ],
            min_speed_mbps: 1.0,
        };

        let ranked = discover_manifest_candidates(&probe_client, &stream_client, &cfg)
            .await
            .unwrap();
        assert_eq!(ranked.len(), 2);
        assert!(ranked[0].is_incremental);
        assert_eq!(ranked[0].snapshot_slot, 300_005_000);
        assert!(!ranked[1].is_incremental);
        assert_eq!(ranked[1].snapshot_slot, 300_010_000);

        t_inc.abort();
        t_full.abort();
    }

    #[tokio::test]
    async fn manifest_p2p_fetch_fails_fast_without_external_rpc_when_unconfigured() {
        let cfg = SnapshotConfig {
            node_url: String::new(),
            explicit_url: None,
            extra_peers: Vec::new(),
            min_speed_mbps: 1.0,
        };
        let started = Instant::now();
        let res = fetch_manifest_epoch_stakes_p2p(&cfg, Some(900)).await;
        assert!(res.is_err());
        assert!(
            started.elapsed() < Duration::from_secs(2),
            "expected immediate zero-RPC failure when no local peers configured"
        );
    }

    /// Builds a valid bincode `VersionedEpochStakes` BankFields manifest payload for tests.
    fn build_synthetic_bank_manifest_bytes(
        epochs: &[(u64, &[([u8; 32], [u8; 32], u64)])],
    ) -> Vec<u8> {
        let mut buf = Vec::new();
        // Prefix bytes mimicking earlier BankFields fields before `versioned_epoch_stakes`.
        buf.extend_from_slice(&[0x5Au8; 64]);

        // HashMap<Epoch, VersionedEpochStakes>
        buf.extend_from_slice(&(epochs.len() as u64).to_le_bytes());
        for &(epoch, entries) in epochs {
            buf.extend_from_slice(&epoch.to_le_bytes());
            buf.extend_from_slice(&0u32.to_le_bytes()); // VersionedEpochStakes::Current

            // vote_accounts: HashMap<Pubkey, (u64, AccountSharedData)>
            buf.extend_from_slice(&(entries.len() as u64).to_le_bytes());
            let mut total_stake: u64 = 0;
            let mut by_node: HashMap<[u8; 32], (Vec<[u8; 32]>, u64)> = HashMap::new();

            for &(vote_pk, node_pk, stake) in entries {
                total_stake = total_stake.saturating_add(stake);
                let node_entry = by_node.entry(node_pk).or_insert_with(|| (Vec::new(), 0));
                node_entry.0.push(vote_pk);
                node_entry.1 = node_entry.1.saturating_add(stake);

                buf.extend_from_slice(&vote_pk);
                buf.extend_from_slice(&stake.to_le_bytes());
                // AccountSharedData
                buf.extend_from_slice(&1_000_000u64.to_le_bytes()); // lamports
                let mut vote_data = vec![0xBBu8; 40];
                vote_data[0..4].copy_from_slice(&2u32.to_le_bytes()); // VoteStateVersions::Current
                vote_data[4..36].copy_from_slice(&node_pk);
                buf.extend_from_slice(&(vote_data.len() as u64).to_le_bytes());
                buf.extend_from_slice(&vote_data);
                buf.extend_from_slice(&crate::db::VOTE_PROGRAM_ID); // owner
                buf.push(0u8); // executable
                buf.extend_from_slice(&0u64.to_le_bytes()); // rent_epoch
            }

            // stake_delegations (empty), unused, stakes_epoch, stake_history (empty)
            buf.extend_from_slice(&0u64.to_le_bytes());
            buf.extend_from_slice(&0u64.to_le_bytes());
            buf.extend_from_slice(&epoch.saturating_sub(1).to_le_bytes());
            buf.extend_from_slice(&0u64.to_le_bytes());

            // total_stake (Checksum #1)
            buf.extend_from_slice(&total_stake.to_le_bytes());

            // node_id_to_vote_accounts: HashMap<Pubkey, NodeVoteAccounts>
            buf.extend_from_slice(&(by_node.len() as u64).to_le_bytes());
            for (node_pk, (vote_pks, node_stake)) in &by_node {
                buf.extend_from_slice(node_pk);
                buf.extend_from_slice(&(vote_pks.len() as u64).to_le_bytes());
                for vpk in vote_pks {
                    buf.extend_from_slice(vpk);
                }
                buf.extend_from_slice(&node_stake.to_le_bytes()); // Checksum #2
            }

            // epoch_authorized_voters (empty)
            buf.extend_from_slice(&0u64.to_le_bytes());
        }

        // Trailing bytes mimicking AccountsLtHash.
        buf.extend_from_slice(&[0xC3u8; 64]);
        buf
    }

    fn build_tar_with_manifest(
        snapshot_slot: u64,
        manifest_bytes: &[u8],
        accounts_files: &[(&str, Vec<u8>)],
    ) -> Vec<u8> {
        let mut tar_buf = Vec::new();
        {
            let mut builder = tar::Builder::new(&mut tar_buf);

            let version = b"1.2.0";
            let mut hdr = tar::Header::new_gnu();
            hdr.set_size(version.len() as u64);
            hdr.set_cksum();
            builder.append_data(&mut hdr, "version", &version[..]).unwrap();

            let mut mhdr = tar::Header::new_gnu();
            mhdr.set_size(manifest_bytes.len() as u64);
            mhdr.set_cksum();
            builder
                .append_data(
                    &mut mhdr,
                    format!("snapshots/{snapshot_slot}/{snapshot_slot}"),
                    manifest_bytes,
                )
                .unwrap();

            for (path, data) in accounts_files {
                let mut ahdr = tar::Header::new_gnu();
                ahdr.set_size(data.len() as u64);
                ahdr.set_cksum();
                builder
                    .append_data(&mut ahdr, *path, data.as_slice())
                    .unwrap();
            }

            builder.finish().unwrap();
        }
        tar_buf
    }

    fn deterministic_incompressible_bytes(len: usize) -> Vec<u8> {
        let mut out = vec![0u8; len];
        let mut state: u64 = 0x9E37_79B9_7F4A_7C15;
        for chunk in out.chunks_mut(8) {
            state ^= state << 13;
            state ^= state >> 7;
            state ^= state << 17;
            let bytes = state.to_le_bytes();
            let n = chunk.len();
            chunk.copy_from_slice(&bytes[..n]);
        }
        out
    }

    #[tokio::test]
    async fn p2p_manifest_fetch_aborts_stream_early_and_fails_over_on_missing_epoch() {
        let vote_a = [0xA1u8; 32];
        let node_a = [0xB1u8; 32];
        let vote_b = [0xA2u8; 32];
        let node_b = [0xB2u8; 32];

        // Peer 1 (higher slot incremental) only has epoch 899 -> must be rejected for expected_epoch=901.
        let stale_manifest =
            build_synthetic_bank_manifest_bytes(&[(899, &[(vote_a, node_a, 5_000_000)])]);
        let stale_tar = build_tar_with_manifest(300_009_000, &stale_manifest, &[]);
        let stale_zst = Arc::new(zstd::stream::encode_all(stale_tar.as_slice(), 1).unwrap());

        // Peer 2 (next ranked incremental) has epochs 900 & 901 followed by 4 MiB of incompressible AppendVec payload.
        let fresh_manifest = build_synthetic_bank_manifest_bytes(&[
            (900, &[(vote_a, node_a, 10_000_000)]),
            (
                901,
                &[(vote_a, node_a, 12_000_000), (vote_b, node_b, 8_000_000)],
            ),
        ]);
        let big_appendvec = deterministic_incompressible_bytes(4 * 1024 * 1024);
        let fresh_tar = build_tar_with_manifest(
            300_005_000,
            &fresh_manifest,
            &[("accounts/300005000.0", big_appendvec)],
        );
        // Compress tar prefix (manifest) and tail (4 MiB AppendVec) into multi-frame zstd so the
        // manifest completes in the first tiny frame and the huge tail must never be downloaded.
        let split_at = fresh_manifest.len() + 2048;
        let mut fresh_zst_vec = zstd::stream::encode_all(&fresh_tar[..split_at], 1).unwrap();
        let tail_zst = zstd::stream::encode_all(&fresh_tar[split_at..], 1).unwrap();
        fresh_zst_vec.extend_from_slice(&tail_zst);
        let total_fresh_zst_len = fresh_zst_vec.len() as u64;
        let fresh_zst = Arc::new(fresh_zst_vec);
        let server_sent = Arc::new(AtomicU64::new(0));

        #[derive(Clone)]
        struct StaleSrv {
            payload: Arc<Vec<u8>>,
        }

        async fn stale_redir() -> impl IntoResponse {
            Redirect::temporary("/incremental-snapshot-300000000-300009000-Stale.tar.zst")
        }
        async fn stale_get(State(s): State<StaleSrv>) -> Response {
            (
                AxumStatus::OK,
                [(header::CONTENT_LENGTH, s.payload.len().to_string())],
                (*s.payload).clone(),
            )
                .into_response()
        }

        #[derive(Clone)]
        struct FreshSrv {
            payload: Arc<Vec<u8>>,
            sent: Arc<AtomicU64>,
        }

        async fn fresh_redir() -> impl IntoResponse {
            Redirect::temporary("/incremental-snapshot-300000000-300005000-Fresh.tar.zst")
        }
        async fn fresh_head(State(s): State<FreshSrv>) -> Response {
            (
                AxumStatus::OK,
                [(header::CONTENT_LENGTH, s.payload.len().to_string())],
            )
                .into_response()
        }
        async fn fresh_get(State(s): State<FreshSrv>) -> Response {
            let payload = Arc::clone(&s.payload);
            let sent = Arc::clone(&s.sent);
            let len = payload.len();
            let chunk_stream = stream::unfold(0usize, move |offset| {
                let payload = Arc::clone(&payload);
                let sent = Arc::clone(&sent);
                async move {
                    if offset >= payload.len() {
                        return None;
                    }
                    let end = (offset + 32 * 1024).min(payload.len());
                    if offset > 0 {
                        tokio::time::sleep(Duration::from_millis(2)).await;
                    }
                    let bytes = Bytes::copy_from_slice(&payload[offset..end]);
                    sent.fetch_add(bytes.len() as u64, Ordering::Relaxed);
                    Some((Ok::<Bytes, io::Error>(bytes), end))
                }
            });
            Response::builder()
                .status(AxumStatus::OK)
                .header(header::CONTENT_LENGTH, len.to_string())
                .body(axum::body::Body::from_stream(chunk_stream))
                .unwrap()
        }

        let app1 = Router::new()
            .route(
                "/incremental-snapshot.tar.bz2",
                get(stale_redir).head(stale_redir),
            )
            .route(
                "/incremental-snapshot-300000000-300009000-Stale.tar.zst",
                get(stale_get).head(stale_get),
            )
            .with_state(StaleSrv { payload: stale_zst });

        let app2 = Router::new()
            .route(
                "/incremental-snapshot.tar.bz2",
                get(fresh_redir).head(fresh_redir),
            )
            .route(
                "/incremental-snapshot-300000000-300005000-Fresh.tar.zst",
                get(fresh_get).head(fresh_head),
            )
            .with_state(FreshSrv {
                payload: fresh_zst,
                sent: Arc::clone(&server_sent),
            });

        let l1 = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let a1 = l1.local_addr().unwrap();
        let t1 = tokio::spawn(async move {
            let _ = axum::serve(l1, app1).await;
        });

        let l2 = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let a2 = l2.local_addr().unwrap();
        let t2 = tokio::spawn(async move {
            let _ = axum::serve(l2, app2).await;
        });

        let cfg = SnapshotConfig {
            node_url: String::new(),
            explicit_url: None,
            extra_peers: vec![
                format!("127.0.0.1:{}", a1.port()),
                format!("127.0.0.1:{}", a2.port()),
            ],
            min_speed_mbps: 0.01,
        };

        let result = fetch_manifest_epoch_stakes_p2p(&cfg, Some(901))
            .await
            .unwrap();
        assert_eq!(result.snapshot_slot, 300_005_000);
        assert_eq!(result.epochs.len(), 2);
        let ep901 = result.epochs.iter().find(|e| e.epoch == 901).unwrap();
        assert_eq!(ep901.total_stake, 20_000_000);
        assert_eq!(ep901.vote_stakes.len(), 2);
        assert_eq!(ep901.node_stakes.len(), 2);

        // Verify the HTTP stream aborted immediately after reading snapshots/<slot>/<slot>.
        assert!(
            result.bytes_downloaded < total_fresh_zst_len / 4,
            "expected early HTTP stream abort: downloaded {} of {} compressed bytes",
            result.bytes_downloaded,
            total_fresh_zst_len
        );
        assert!(
            server_sent.load(Ordering::Relaxed) < total_fresh_zst_len / 2,
            "expected server stream to terminate early after client drop"
        );

        t1.abort();
        t2.abort();
    }

    #[tokio::test]
    async fn full_snapshot_ingest_persists_manifest_epoch_stakes_into_db() {
        let snap_slot: u64 = 300_012_000;
        let vote_pk = [0xD1u8; 32];
        let node_pk = [0xE1u8; 32];
        let acct_pk = [0xF1u8; 32];

        let manifest =
            build_synthetic_bank_manifest_bytes(&[(902, &[(vote_pk, node_pk, 77_000_000)])]);
        let av = encode_appendvec_record(
            1,
            &acct_pk,
            5_555_555,
            0,
            &SYSTEM_PROGRAM_ID,
            false,
            &[0u8; 32],
            b"ok",
        );
        let tar_bytes = build_tar_with_manifest(
            snap_slot,
            &manifest,
            &[(&format!("accounts/{snap_slot}.0"), av)],
        );
        let zst_payload = Arc::new(compress_zstd_multiframe(&tar_bytes));

        async fn serve_full(State(payload): State<Arc<Vec<u8>>>) -> Response {
            (
                AxumStatus::OK,
                [(header::CONTENT_LENGTH, payload.len().to_string())],
                (*payload).clone(),
            )
                .into_response()
        }

        let app = Router::new()
            .route(
                "/full-snapshot-300012000-ManifestHash.tar.zst",
                get(serve_full).head(serve_full),
            )
            .with_state(zst_payload);

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server_task = tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

        let dir = tempdir().unwrap();
        let db = Arc::new(StateDb::open(dir.path(), 64).unwrap());
        let progress = Arc::new(RwLock::new(SnapshotProgress::default()));
        let active = Arc::new(AtomicBool::new(false));
        let cfg = SnapshotConfig {
            node_url: String::new(),
            explicit_url: Some(format!(
                "http://127.0.0.1:{}/full-snapshot-300012000-ManifestHash.tar.zst",
                addr.port()
            )),
            extra_peers: Vec::new(),
            min_speed_mbps: 0.01,
        };

        run_snapshot_bootstrap_inner(
            Arc::clone(&db),
            cfg,
            Arc::clone(&progress),
            Arc::clone(&active),
            false,
            Duration::from_millis(10),
        )
        .await
        .unwrap();

        assert!(db.is_snapshot_ready());
        let stored_acct = db.get_account(&acct_pk).unwrap().unwrap();
        assert_eq!(stored_acct.lamports, 5_555_555);

        let vote_stakes = db.get_epoch_vote_stakes(902).unwrap().unwrap();
        assert_eq!(vote_stakes, vec![(vote_pk, node_pk, 77_000_000)]);
        let node_stakes = db.get_epoch_stakes(902).unwrap().unwrap();
        assert_eq!(node_stakes, vec![(node_pk, 77_000_000)]);

        server_task.abort();
    }

    #[tokio::test]
    async fn full_snapshot_ingest_persists_bank_supply_and_inflation_from_manifest() {
        let snap_slot: u64 = 467_000_000;
        let cap: u64 = 640_100_000_000_000_000;
        let spy: f64 = 78_892_314.9839999973773956;
        let vote_pk = [0xD2u8; 32];
        let node_pk = [0xE2u8; 32];
        let acct_pk = [0xF2u8; 32];

        // Prefix manifest with a valid Agave DeserializableVersionedBank header + EpochStakes tail.
        let mut manifest = Vec::new();
        manifest.extend_from_slice(&300u64.to_le_bytes()); // last_hash_index
        manifest.push(1u8); // last_hash Some
        manifest.extend_from_slice(&[0xAAu8; 32]);
        manifest.extend_from_slice(&0u64.to_le_bytes()); // ages len
        manifest.extend_from_slice(&300u64.to_le_bytes()); // max_age
        manifest.extend_from_slice(&0u64.to_le_bytes()); // ancestors len
        manifest.extend_from_slice(&[0x11u8; 32]); // hash
        manifest.extend_from_slice(&[0x22u8; 32]); // parent_hash
        manifest.extend_from_slice(&(snap_slot - 1).to_le_bytes()); // parent_slot
        manifest.extend_from_slice(&0u64.to_le_bytes()); // hard_forks len
        manifest.extend_from_slice(&1_000u64.to_le_bytes()); // tx_count
        manifest.extend_from_slice(&(snap_slot * 64).to_le_bytes()); // tick_height
        manifest.extend_from_slice(&10u64.to_le_bytes()); // signature_count
        manifest.extend_from_slice(&cap.to_le_bytes()); // capitalization
        manifest.extend_from_slice(&((snap_slot + 1) * 64).to_le_bytes()); // max_tick_height
        manifest.push(1u8);
        manifest.extend_from_slice(&12_500u64.to_le_bytes()); // hashes_per_tick
        manifest.extend_from_slice(&64u64.to_le_bytes()); // ticks_per_slot
        manifest.extend_from_slice(&400_000_000u128.to_le_bytes()); // ns_per_slot
        manifest.extend_from_slice(&1_584_368_940i64.to_le_bytes()); // genesis_creation_time
        manifest.extend_from_slice(&spy.to_le_bytes()); // slots_per_year
        manifest.extend_from_slice(&100_000_000u64.to_le_bytes()); // accounts_data_len
        manifest.extend_from_slice(&snap_slot.to_le_bytes()); // slot
        manifest.extend_from_slice(&1_081u64.to_le_bytes()); // epoch
        manifest.extend_from_slice(&445_000_000u64.to_le_bytes()); // block_height
        manifest.extend_from_slice(&[0x33u8; 32]); // collector_id
        manifest.extend_from_slice(&5_000u64.to_le_bytes()); // collector_fees
        manifest.extend_from_slice(&5_000u64.to_le_bytes()); // fee_calculator
        manifest.extend_from_slice(&5_000u64.to_le_bytes()); // fee_rate_governor
        manifest.extend_from_slice(&10_000u64.to_le_bytes());
        manifest.extend_from_slice(&20_000u64.to_le_bytes());
        manifest.extend_from_slice(&5_000u64.to_le_bytes());
        manifest.extend_from_slice(&100_000u64.to_le_bytes());
        manifest.push(50u8); // burn_percent
        manifest.extend_from_slice(&0u64.to_le_bytes()); // collected_rent
        // RentCollector
        manifest.extend_from_slice(&1_081u64.to_le_bytes());
        for _ in 0..2 {
            manifest.extend_from_slice(&432_000u64.to_le_bytes());
        }
        manifest.push(0u8);
        manifest.extend_from_slice(&0u64.to_le_bytes());
        manifest.extend_from_slice(&0u64.to_le_bytes());
        manifest.extend_from_slice(&spy.to_le_bytes());
        manifest.extend_from_slice(&3_480u64.to_le_bytes());
        manifest.extend_from_slice(&2.0f64.to_le_bytes());
        manifest.push(50u8);
        // EpochSchedule
        for _ in 0..2 {
            manifest.extend_from_slice(&432_000u64.to_le_bytes());
        }
        manifest.push(0u8);
        manifest.extend_from_slice(&0u64.to_le_bytes());
        manifest.extend_from_slice(&0u64.to_le_bytes());
        // Inflation (mainnet: foundation = 0.0, foundation_term = 0.0)
        for v in [0.08f64, 0.015, 0.15, 0.0, 0.0, 0.0] {
            manifest.extend_from_slice(&v.to_le_bytes());
        }
        // Append valid EpochStakes map too
        manifest.extend_from_slice(&build_synthetic_bank_manifest_bytes(&[(
            1_081,
            &[(vote_pk, node_pk, 99_000_000)],
        )]));

        let av = encode_appendvec_record(
            1,
            &acct_pk,
            8_888_888,
            0,
            &SYSTEM_PROGRAM_ID,
            false,
            &[0u8; 32],
            b"ok",
        );
        let tar_bytes = build_tar_with_manifest(
            snap_slot,
            &manifest,
            &[(&format!("accounts/{snap_slot}.0"), av)],
        );
        let zst_payload = Arc::new(compress_zstd_multiframe(&tar_bytes));

        async fn serve_bank_snap(State(payload): State<Arc<Vec<u8>>>) -> Response {
            (
                AxumStatus::OK,
                [(header::CONTENT_LENGTH, payload.len().to_string())],
                (*payload).clone(),
            )
                .into_response()
        }

        let app = Router::new()
            .route(
                "/full-snapshot-467000000-BankHash.tar.zst",
                get(serve_bank_snap).head(serve_bank_snap),
            )
            .with_state(zst_payload);
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let srv = tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

        let dir = tempdir().unwrap();
        let db = Arc::new(StateDb::open(dir.path(), 64).unwrap());
        let progress = Arc::new(RwLock::new(SnapshotProgress::default()));
        let active = Arc::new(AtomicBool::new(false));
        let cfg = SnapshotConfig {
            node_url: String::new(),
            explicit_url: Some(format!(
                "http://127.0.0.1:{}/full-snapshot-467000000-BankHash.tar.zst",
                addr.port()
            )),
            extra_peers: Vec::new(),
            min_speed_mbps: 0.01,
        };

        run_snapshot_bootstrap_inner(
            Arc::clone(&db),
            cfg,
            Arc::clone(&progress),
            Arc::clone(&active),
            false,
            Duration::from_millis(10),
        )
        .await
        .unwrap();

        assert_eq!(db.get_bank_supply().unwrap(), Some(cap));
        let infl_bytes = db
            .get_bank_inflation()
            .unwrap()
            .expect("bank inflation must be persisted from snapshot manifest");
        let infl = crate::manifest::decode_bank_inflation_json(&infl_bytes).unwrap();
        assert_eq!(infl.initial, 0.08);
        assert_eq!(infl.terminal, 0.015);
        assert_eq!(infl.taper, 0.15);
        assert_eq!(infl.foundation, 0.0);
        assert_eq!(infl.foundation_term, 0.0);
        assert!((infl.slots_per_year - spy).abs() < 1e-6);

        srv.abort();
    }

    #[tokio::test]
    async fn snapshot_discovery_uses_zero_external_rpc_endpoints() {
        let probe_client = Client::builder()
            .redirect(Policy::none())
            .timeout(Duration::from_secs(1))
            .build()
            .unwrap();
        let stream_client = Client::builder()
            .timeout(Duration::from_secs(1))
            .build()
            .unwrap();
        let cfg = SnapshotConfig {
            node_url: String::new(),
            explicit_url: None,
            extra_peers: Vec::new(),
            min_speed_mbps: 15.0,
        };
        let cands = discover_snapshot_candidates(&probe_client, &stream_client, &cfg)
            .await
            .unwrap();
        assert!(
            cands.is_empty(),
            "unconfigured snapshot discovery must NEVER fall back to external public Solana RPCs"
        );
    }
}
