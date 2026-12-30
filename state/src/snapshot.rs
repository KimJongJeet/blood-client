//! Full snapshot bootstrap: finds an archive, brings it onto the disk, loads it and tells when it counts.
//!
//! 1. What is on the own disk goes first: a load that was finished before (`fastload.rs`), `SNAPSHOT_FILE`, or an own
//!    download that a restart has left. Otherwise the peers are asked with `HEAD`: `SNAPSHOT_URL`, `SNAPSHOT_PEERS`
//!    and the gossip of the local Blood Node. No outside service is ever asked.
//! 2. The archive is written to the disk ([`fetch`]) and loaded while it still comes in. A connection that breaks
//!    goes on where it stopped, and a load that fails begins again from the file.
//! 3. The snapshot counts as ready when incremental layers lie on it and the recorded blocks connect from there to
//!    the tip ([`Footing`]). Until then the service lives from what it has, and `/state/health` tells the reason.
//! 4. When the layers ever stop following it, it is no longer ready, and the next one is brought in.
//! 5. If accounts stay in doubt although the layers go on, the full snapshot that the newest layers lie on is read
//!    once, and only what it says about these accounts is taken over ([`pick`]).

pub mod bank;
mod fetch;
mod pick;
pub mod results;
#[cfg(test)]
mod test_peer;

use crate::appendvec::extract_snapshot_slot_from_filename;
use crate::db::fastload::{self, LoadProgress};
use crate::db::StateDb;
use crate::manifest::{
    collect_epoch_bls_validators, encode_bank_inflation_json, extract_manifest_bytes_from_tar,
    parse_manifest_bank_header, parse_manifest_epoch_stakes, ManifestBankHeader,
    ManifestEpochStakes, MAX_MANIFEST_BYTES,
};
use crate::types::SnapshotProgress;
use self::fetch::{Growth, GrowingFile, Offer};
use anyhow::{anyhow, bail, Context, Result};
use bzip2::bufread::MultiBzDecoder;
use bytes::Bytes;
use futures_util::stream::{self, StreamExt};
use reqwest::{redirect::Policy, Client, Url};
use serde_json::Value;
use std::collections::{BTreeSet, HashMap, HashSet};
use std::fs::{self, File};
use std::io::{self, BufRead, BufReader, Read};
use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::sync::{mpsc, oneshot, Notify, RwLock};
use tracing::{debug, info, warn};

/// Maximum number of peers probed with `HEAD`. Gossip knows about 170 with an open RPC port, 30 have a full snapshot.
const MAX_HEAD_PROBE_PEERS: usize = 256;

/// Maximum concurrent `HEAD` probes.
const HEAD_PROBE_CONCURRENCY: usize = 64;

/// Redirects that lead to an archive, at most.
const MAX_REDIRECTS: usize = 2;

/// Per-peer `HEAD` probe timeout.
const HEAD_PROBE_TIMEOUT: Duration = Duration::from_secs(3);

/// Number of top `HEAD`-verified candidates benchmarked for 1-second download speed.
const MAX_SPEED_PROBE_CANDIDATES: usize = 10;

/// Maximum concurrent 1-second throughput probes (bounded so NIC bandwidth isn't diluted).
const SPEED_PROBE_CONCURRENCY: usize = 4;

/// Throughput probe measurement window.
const SPEED_PROBE_DURATION: Duration = Duration::from_secs(1);

/// The log gets the same reason for not being ready again after this time.
const REPEAT_REASON_EVERY: Duration = Duration::from_secs(3600);

/// Room that a load needs for sorted pieces and finished files, in tenths of the size of the archive. Measured with
/// 136 GB: 168 GB and 401 GB, partly at the same time.
const ROOM_FOR_LOAD: u64 = 45;

/// So much must stay free on the disk of the store besides.
const SPARE_ROOM: u64 = 50 << 30;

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
pub(crate) enum CompressionKind {
    Zstd,
    Bzip2,
    UncompressedTar,
}

#[derive(Debug, Clone)]
pub(crate) struct RawPeer {
    pub(crate) base_url: String,
    pub(crate) rtt_ms: f64,
    is_explicit: bool,
}

#[derive(Debug, Clone)]
struct SnapshotCandidate {
    peer_label: String,
    final_url: String,
    /// `snapshot-<slot>-<hash>.tar.zst`
    name: String,
    snapshot_slot: u64,
    total_bytes: u64,
    etag: Option<String>,
    rtt_ms: f64,
    speed_mbps: f64,
    compression_hint: Option<CompressionKind>,
    /// From the configuration, not from gossip.
    configured: bool,
    /// How often a download from this peer was given up.
    letdowns: u32,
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

/// Archives on the own disk.
#[derive(Debug, Clone)]
struct ArchiveFiles {
    /// `SNAPSHOT_FILE`: an archive that somebody else puts on the disk, maybe right now (`<file>.part`).
    given: Option<PathBuf>,
    /// `SNAPSHOT_DIR`: the folder of the own downloads. Without it `snapshot` next to `STATE_DIR`.
    dir: PathBuf,
    /// `SNAPSHOT_KEEP_FILE`: a download stays after it was loaded.
    keep: bool,
    /// Room that must stay free on their disks.
    spare: u64,
}

impl ArchiveFiles {
    fn from_env(db: &StateDb) -> Self {
        let path = |name: &str| {
            std::env::var(name)
                .ok()
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
                .map(PathBuf::from)
        };
        Self {
            given: path("SNAPSHOT_FILE").map(|file| fetch::final_path(&file)),
            dir: path("SNAPSHOT_DIR").unwrap_or_else(|| db.folder().with_file_name("snapshot")),
            keep: env_flag_enabled("SNAPSHOT_KEEP_FILE"),
            spare: SPARE_ROOM,
        }
    }
}

/// Waiting times of the bootstrap. Tests use shorter ones.
#[derive(Debug, Clone)]
struct Times {
    patience: fetch::Patience,
    watch: fetch::Watch,
    /// Between two looks at whether layers and blocks connect.
    look: Duration,
    /// Wait after the first search or load that failed. It doubles with every further one ...
    first_retry: Duration,
    /// ... up to this.
    longest_retry: Duration,
    /// An archive that could not be loaded gets another chance after this time.
    forgive: Duration,
    /// Between two looks at whether the layers still follow a snapshot that is ready.
    guard: Duration,
    /// Accounts that are in doubt for so long are looked up in a full snapshot. Mostly the next layers settle them.
    doubt: Duration,
    /// Bytes per second of that snapshot at most. The line has 1 GBit/s, and the blocks and the layers of the peers
    /// come in over it at the same time.
    quiet_pace: u64,
}

impl Times {
    /// Wait after so many failures in a row, this one not counted.
    fn retry_after(&self, failures: u32) -> Duration {
        self.first_retry.saturating_mul(1 << failures.min(16)).min(self.longest_retry)
    }
}

impl Default for Times {
    fn default() -> Self {
        Self {
            patience: fetch::Patience::default(),
            watch: fetch::Watch::default(),
            look: Duration::from_millis(500),
            first_retry: Duration::from_secs(2),
            longest_retry: Duration::from_secs(600),
            forgive: Duration::from_secs(3600),
            guard: Duration::from_secs(30),
            doubt: Duration::from_secs(300),
            quiet_pace: 64 << 20,
        }
    }
}

/// What the store stands on, as far as it decides whether the full snapshot counts.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct Footing {
    /// Slot of the full snapshot that was read to its end, 0 if there is none.
    full: u64,
    /// The layers that came after it have followed one another, beginning with it.
    carries: bool,
    /// No layer of any peer follows the newest one any more.
    stranded: bool,
    /// Base of the newest layer.
    base: u64,
    /// Slot of the newest layer.
    exact: u64,
    /// The recorded blocks connect from `exact` to here, parent by parent.
    connected: u64,
    /// Newest recorded block.
    newest: u64,
    /// So many accounts are in doubt at `exact`.
    doubts: usize,
}

impl Footing {
    fn of(db: &StateDb) -> Self {
        // The newest block first: one that is recorded in the meantime must not look like a hole.
        let newest = db.indexed_slot();
        Self {
            full: db.full_slot(),
            carries: db.covers_all(),
            stranded: db.is_stranded(),
            base: db.layer_base(),
            exact: db.exact_slot(),
            connected: db.contiguous_slot(),
            newest,
            doubts: db.in_doubt().1.len(),
        }
    }

    /// Accounts are in doubt that the full snapshot of this slot knows, because the newest layers lie on it.
    fn doubts_at(&self, slot: u64) -> bool {
        !self.needs_full() && self.base == slot && self.doubts > 0
    }

    /// Every account is known at `exact`, however old that may be.
    fn knows_all(&self) -> bool {
        self.full > 0 && self.carries
    }

    /// There is no full snapshot, or the layers do not follow it any more, or the peers have none that follows these.
    fn needs_full(&self) -> bool {
        !self.knows_all() || self.stranded
    }

    /// The layers do not lead on from this slot any more, 0 if there is no such slot. To load a full snapshot that is
    /// not newer would end the same way.
    fn left_behind(&self) -> u64 {
        match (self.knows_all(), self.stranded) {
            (true, true) => self.exact,
            (true, false) => 0,
            (false, _) => self.full,
        }
    }

    /// Why the full snapshot does not count yet.
    fn missing(&self) -> Option<String> {
        let Self {
            full,
            carries,
            stranded,
            base,
            exact,
            connected,
            newest,
            ..
        } = *self;
        if full == 0 {
            Some("no full snapshot is loaded".to_string())
        } else if !carries {
            Some(format!(
                "the newest layer (base {base}, slot {exact}) does not follow the full snapshot at slot {full}"
            ))
        } else if stranded {
            Some(format!("no layer of any peer follows slot {exact} any more"))
        } else if exact <= full {
            Some(format!(
                "no incremental layer lies on the full snapshot at slot {full} yet"
            ))
        } else if newest <= exact {
            Some(format!(
                "no block after the newest layer at slot {exact} is recorded yet"
            ))
        } else if connected < newest {
            Some(format!(
                "the recorded blocks connect from the newest layer at slot {exact} only up to slot {connected}, \
                 the newest block is {newest}"
            ))
        } else {
            None
        }
    }
}

/// Entrypoint of the full snapshot bootstrap of `StateDb`. The snapshot counts as ready when
///
/// - an archive was read to its end,
/// - the newest incremental layer, or a chain of them, lies on it,
/// - and the recorded blocks connect from there to the tip, parent by parent.
///
/// Until then `progress.reason` tells what is missing. Peers that are gone, connections that break and archives that
/// cannot be read are only reasons to wait and to try again. The service goes on with what it has.
///
/// It stays when the snapshot is ready, and brings in the next one when the layers do not follow it any more. As long
/// as every account is known, that happens beside the store in use: it answers and counts as ready until the next one
/// takes its place, and keeps its place if a layer follows after all. If the bootstrap already runs for this store, a
/// second call only ends its wait.
pub async fn run_snapshot_bootstrap(
    db: Arc<StateDb>,
    cfg: SnapshotConfig,
    progress: Arc<RwLock<SnapshotProgress>>,
    snapshot_active: Arc<AtomicBool>,
) -> Result<()> {
    let files = ArchiveFiles::from_env(&db);
    let force = env_flag_enabled("SNAPSHOT_FORCE");
    Bootstrap::new(db, cfg, files, Times::default(), progress, snapshot_active)?
        .run(force)
        .await
}

/// The stores (by address) that a bootstrap is at work for.
static AT_WORK: Mutex<BTreeSet<usize>> = Mutex::new(BTreeSet::new());

/// Ends the wait of a bootstrap that has found no archive.
static SEARCH_NOW: Notify = Notify::const_new();

/// Held by the one bootstrap of a store.
struct Alone(usize);

impl Alone {
    fn with(db: &Arc<StateDb>) -> Option<Self> {
        let store = Arc::as_ptr(db) as usize;
        let is_free = AT_WORK.lock().unwrap().insert(store);
        is_free.then(|| Self(store))
    }
}

impl Drop for Alone {
    fn drop(&mut self) {
        AT_WORK.lock().unwrap().remove(&self.0);
    }
}

/// `snapshot_active` is set as long as an archive is really being loaded, not while the bootstrap waits.
struct WhileLoading<'a>(&'a AtomicBool);

impl<'a> WhileLoading<'a> {
    fn begin(active: &'a AtomicBool) -> Self {
        active.store(true, Ordering::Release);
        Self(active)
    }
}

impl Drop for WhileLoading<'_> {
    fn drop(&mut self) {
        self.0.store(false, Ordering::Release);
    }
}

/// What a full snapshot is brought in for.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Purpose {
    /// The store needs everything in it.
    Load,
    /// It is only read for the accounts in doubt.
    Settle,
}

/// Accounts are in doubt while the newest layers have this base.
#[derive(Default)]
struct Doubt {
    base: u64,
    since: Option<Instant>,
    /// So often the full snapshot of the base was already asked for.
    tries: u32,
}

impl Doubt {
    /// Whether it is time to read the full snapshot of the base. It has more than 130 GB, so if accounts are in doubt
    /// again after that, or if it did not work, the next time is later.
    fn is_due(&mut self, now: &Footing, wait: Duration) -> bool {
        if self.base != now.base {
            *self = Self { base: now.base, ..Self::default() };
        }
        if !now.doubts_at(now.base) {
            self.since = None;
            return false;
        }
        let since = *self.since.get_or_insert_with(Instant::now);
        let is_due = since.elapsed() >= wait.saturating_mul(1 << self.tries.min(16));
        if is_due {
            self.tries += 1;
            self.since = None;
        }
        is_due
    }
}

struct Bootstrap {
    db: Arc<StateDb>,
    cfg: SnapshotConfig,
    files: ArchiveFiles,
    times: Times,
    progress: Arc<RwLock<SnapshotProgress>>,
    active: Arc<AtomicBool>,
    probe_client: Client,
    stream_client: Client,
    /// Files that were there from the first to the last byte and could not be loaded: the path of a given one, or
    /// [`origin`] of a download. Under the same name another peer may have a good one.
    broken: Mutex<HashMap<String, Instant>>,
    /// How often a peer has let us down.
    letdowns: Mutex<HashMap<String, u32>>,
    /// The last reason in the log, without its numbers, and when it was written there.
    told: Mutex<Option<(String, Instant)>>,
    /// A full snapshot has to come in, whatever the store has.
    forced: AtomicBool,
}

impl Bootstrap {
    fn new(
        db: Arc<StateDb>,
        cfg: SnapshotConfig,
        files: ArchiveFiles,
        times: Times,
        progress: Arc<RwLock<SnapshotProgress>>,
        active: Arc<AtomicBool>,
    ) -> Result<Arc<Self>> {
        let probe_client = Client::builder()
            .redirect(Policy::none())
            .connect_timeout(HEAD_PROBE_TIMEOUT)
            .timeout(HEAD_PROBE_TIMEOUT)
            .user_agent("blood-state/0.1")
            .build()
            .context("failed to construct snapshot probe HTTP client")?;
        let stream_client = Client::builder()
            .redirect(redirects_on_same_host())
            .connect_timeout(Duration::from_secs(10))
            .tcp_keepalive(Some(Duration::from_secs(15)))
            .user_agent("blood-state/0.1")
            .build()
            .context("failed to construct snapshot stream HTTP client")?;
        Ok(Arc::new(Self {
            db,
            cfg,
            files,
            times,
            progress,
            active,
            probe_client,
            stream_client,
            broken: Mutex::default(),
            letdowns: Mutex::default(),
            told: Mutex::default(),
            forced: AtomicBool::default(),
        }))
    }

    async fn run(self: &Arc<Self>, force: bool) -> Result<()> {
        let Some(_alone) = Alone::with(&self.db) else {
            // The one that is at work already goes on, and looks for peers right now if it waits for them.
            SEARCH_NOW.notify_waiters();
            return Ok(());
        };
        self.forced.store(force, Ordering::Release);
        let mut failures = 0;
        loop {
            let Err(e) = self.until_the_next_is_needed().await else {
                failures = 0;
                continue;
            };
            // Our own store could not write, mostly because the disk is full. That passes, and nobody would start
            // this once more.
            let why = format!("{e:#}");
            self.progress.write().await.last_error = Some(why.clone());
            self.waits("waiting", why).await;
            self.pause(self.times.retry_after(failures)).await;
            failures += 1;
        }
    }

    async fn until_the_next_is_needed(self: &Arc<Self>) -> Result<()> {
        self.until_ready().await?;
        let mut doubt = Doubt::default();
        let why = loop {
            let footing = self.footing().await?;
            if footing.needs_full() {
                break footing.missing().unwrap_or_default();
            }
            if doubt.is_due(&footing, self.times.doubt) {
                match self.settle_doubts(&footing).await {
                    Ok(()) => {}
                    Err(e) if self.is_wanted(footing.base, Purpose::Settle).await => {
                        warn!("the accounts in doubt were not looked up: {e:#}");
                    }
                    Err(e) => info!("the accounts in doubt are not looked up any more: {e:#}"),
                }
                self.show_ready().await;
                continue;
            }
            // A layer or a link may have settled what an earlier process has begun an archive for.
            self.delete_archives(&footing);
            self.pause(self.times.guard).await;
        };
        warn!("the next full snapshot is needed: {why}");
        Ok(())
    }

    async fn until_ready(self: &Arc<Self>) -> Result<()> {
        let mut failures = 0;
        loop {
            let footing = self.footing().await?;
            let is_forced = self.forced.load(Ordering::Acquire);
            // The mark was made when layers and blocks did connect. A block that is missing now does not take it away.
            let is_marked = self.db.is_snapshot_ready() && self.db.snapshot_slot() == footing.full;
            if is_marked && !is_forced && !footing.needs_full() {
                self.show_ready().await;
                info!(snapshot_slot = footing.full, "the full snapshot in the store is ready");
                return Ok(());
            }
            if is_forced || footing.needs_full() {
                if self.db.is_snapshot_ready() && !footing.knows_all() {
                    self.db.clear_snapshot_ready()?;
                }
                match self.load_one(footing, failures == 0).await {
                    Ok(slot) => {
                        info!(snapshot_slot = slot, "full snapshot loaded");
                        self.forced.store(false, Ordering::Release);
                        failures = 0;
                    }
                    Err(e) if !self.is_needed().await => info!("{e:#}"),
                    Err(e) => {
                        let why = format!("{e:#}");
                        self.progress.write().await.last_error = Some(why.clone());
                        self.waits("waiting", why).await;
                        self.pause(self.times.retry_after(failures)).await;
                        failures += 1;
                    }
                }
                continue;
            }
            match footing.missing() {
                Some(why) => {
                    if self.db.is_snapshot_ready() {
                        self.db.clear_snapshot_ready()?;
                    }
                    self.waits("connecting", why).await;
                    tokio::time::sleep(self.times.look).await;
                }
                None => {
                    let db = Arc::clone(&self.db);
                    tokio::task::spawn_blocking(move || db.set_snapshot_ready(footing.full))
                        .await
                        .context("the task that marks the snapshot ready panicked")?
                        .context("set_snapshot_ready failed")?;
                    self.show_ready().await;
                    info!(
                        snapshot_slot = footing.full,
                        layer_slot = footing.exact,
                        newest_block = footing.newest,
                        "full snapshot ready"
                    );
                    return Ok(());
                }
            }
        }
    }

    async fn footing(&self) -> Result<Footing> {
        let db = Arc::clone(&self.db);
        Ok(tokio::task::spawn_blocking(move || Footing::of(&db)).await?)
    }

    /// Whether a full snapshot has to come in, as things are now.
    async fn is_needed(&self) -> bool {
        let is_forced = self.forced.load(Ordering::Acquire);
        is_forced || self.footing().await.map_or(true, |footing| footing.needs_full())
    }

    /// Whether anybody still wants the full snapshot of this slot.
    async fn is_wanted(&self, slot: u64, purpose: Purpose) -> bool {
        match purpose {
            Purpose::Load => self.is_needed().await,
            Purpose::Settle => self.footing().await.is_ok_and(|footing| footing.doubts_at(slot)),
        }
    }

    /// Returns when that is over, because a layer has followed after all, or has settled what was in doubt.
    async fn until_unwanted(&self, slot: u64, purpose: Purpose) {
        while self.is_wanted(slot, purpose).await {
            tokio::time::sleep(self.times.guard).await;
        }
    }

    async fn show_ready(&self) {
        self.active.store(false, Ordering::Release);
        let exact = self.db.exact_slot();
        if let Err(e) = self.delete_leftovers(exact).await {
            warn!("{e:#}");
        }
        self.delete_archives(&Footing::of(&self.db));
        let mut p = self.progress.write().await;
        p.status = "ready".to_string();
        p.snapshot_slot = self.db.snapshot_slot();
        p.reason = None;
        p.last_error = None;
    }

    /// Deletes the archives that nobody needs any more. A process that ended right after a load has left its own. One
    /// that is newer than all we have was begun because nothing followed. That can happen again, and then it goes on. So
    /// does one that is read for accounts in doubt.
    fn delete_archives(&self, now: &Footing) {
        if self.files.keep {
            return;
        }
        for note in fetch::notes(&self.files.dir) {
            let settles = fits(&note.name, 0).is_ok_and(|slot| now.doubts_at(slot));
            if fits(&note.name, now.exact).is_err() && !settles {
                fetch::remove(&self.files.dir, &note.name);
            }
        }
    }

    /// Publishes why the snapshot is not ready. The log gets that when something else is missing, or once an hour.
    async fn waits(&self, status: &str, why: String) {
        self.active.store(false, Ordering::Release);
        let kind: String = why.chars().filter(|c| !c.is_ascii_digit()).collect();
        let is_news = {
            let mut told = self.told.lock().unwrap();
            let is_news = told
                .as_ref()
                .is_none_or(|(last, at)| *last != kind || at.elapsed() >= REPEAT_REASON_EVERY);
            if is_news {
                *told = Some((kind, Instant::now()));
            }
            is_news
        };
        if is_news {
            info!("the full snapshot is not ready: {why}");
        }
        let mut p = self.progress.write().await;
        p.status = status.to_string();
        p.reason = Some(why);
    }

    /// Waits, but not longer than until somebody asks for the snapshot again.
    async fn pause(&self, wait: Duration) {
        tokio::select! {
            () = tokio::time::sleep(wait) => {}
            () = SEARCH_NOW.notified() => {}
        }
    }

    /// Brings in one full snapshot and returns its slot. What is on the own disk goes first, even if the newest layers
    /// begin above it: the state goes back to the slot of the archive, and `heal.rs` puts the layers on top from there.
    async fn load_one(self: &Arc<Self>, footing: Footing, first_try: bool) -> Result<u64> {
        // Whoever forces a load wants the one that lies there, whatever its slot.
        let is_forced = self.forced.load(Ordering::Acquire);
        let above = if is_forced { 0 } else { footing.left_behind() };
        {
            let mut p = self.progress.write().await;
            p.status = "discovering".to_string();
            p.peer = None;
            p.bytes_downloaded = 0;
            p.total_bytes = 0;
            p.accounts_loaded = 0;
            p.owner_tokens_loaded = 0;
        }
        if first_try {
            fastload::bring_back_refused(&self.db)?;
        }
        // As long as a finished load lies there, nothing is wrong with it. It only has to wait for its hand-over.
        let finished = || fastload::finished_slot(&self.db).filter(|slot| *slot > above);
        let mut failed = Vec::new();
        if let Some(slot) = finished() {
            match self.take_over(slot).await {
                Ok(()) => return Ok(slot),
                Err(e) if finished().is_some() => return Err(e),
                Err(e) => failed.push(
                    e.context(format!("the finished load of slot {slot} was not taken over")),
                ),
            }
        }
        self.delete_leftovers(above).await?;
        if let Some(path) = &self.files.given {
            match self.load_given(path, above, first_try).await {
                Ok(slot) => return Ok(slot),
                Err(e) if finished().is_some() => return Err(e),
                Err(e) => failed.push(e.context(format!("{} was not loaded", path.display()))),
            }
        }
        for e in &failed {
            self.progress.write().await.last_error = Some(format!("{e:#}"));
            if first_try {
                warn!("{e:#}");
            }
        }
        for note in fetch::notes(&self.files.dir) {
            let can_be = fits(&note.name, above).is_ok_and(|slot| self.is_reached(slot, true));
            if can_be && note.is_whole(&self.files.dir) {
                return self.load_own(&note).await;
            }
        }
        self.load_from_peer(footing.base, above).await.map_err(|e| {
            let all: Vec<String> = std::iter::once(e)
                .chain(failed)
                .map(|e| format!("{e:#}"))
                .collect();
            anyhow!(all.join("; "))
        })
    }

    /// Deletes what a load has left that did not come to its end, or that is not newer than `slot`. It takes several
    /// times the room of an archive.
    async fn delete_leftovers(&self, slot: u64) -> Result<()> {
        let db = Arc::clone(&self.db);
        tokio::task::spawn_blocking(move || fastload::delete_leftovers(&db, slot)).await?
    }

    /// Takes over a load that was finished before a restart, or that was made elsewhere and put into the folder of the
    /// store. No archive is read.
    async fn take_over(&self, slot: u64) -> Result<()> {
        info!(slot, "taking over the finished load of a full snapshot");
        let _loading = self.begins_to_load(slot).await;
        self.run_loader(io::empty(), slot, None).await
    }

    fn is_broken(&self, file: &str) -> bool {
        let broken = self.broken.lock().unwrap();
        broken.get(file).is_some_and(|at| at.elapsed() < self.times.forgive)
    }

    /// Loads the archive that `SNAPSHOT_FILE` names. It is only read.
    async fn load_given(&self, path: &Path, above: u64, first_try: bool) -> Result<u64> {
        let slot = fits(&file_name(path), above)?;
        let origin = path.display().to_string();
        if self.is_broken(&origin) {
            bail!("it could not be loaded before");
        }
        let watch = &self.times.watch;
        let wait = if first_try { watch.appear } else { Duration::ZERO };
        let file = fetch::open_given(path, wait, watch).await?;
        self.make_room(file.metadata()?.len(), 0).await?;
        let (reporter, growth) = Growth::start();
        let _follow = AbortOnDrop::new(tokio::spawn(fetch::follow(
            Arc::clone(&file),
            path.to_path_buf(),
            reporter,
            watch.clone(),
        )));
        info!(file = %path.display(), slot, "loading a full snapshot from a local file");
        self.load(&origin, slot, &file, &growth).await?;
        Ok(slot)
    }

    /// Loads an archive that an earlier run has downloaded.
    async fn load_own(&self, note: &fetch::Note) -> Result<u64> {
        let slot = fits(&note.name, 0)?;
        self.make_room(note.total, 0).await?;
        self.read_own(note, slot, Purpose::Load).await?;
        Ok(slot)
    }

    async fn read_own(&self, note: &fetch::Note, slot: u64, purpose: Purpose) -> Result<()> {
        let path = self.files.dir.join(&note.name);
        let file = Arc::new(
            File::open(&path).with_context(|| format!("failed to open {}", path.display()))?,
        );
        let (reporter, growth) = Growth::start();
        reporter.grew_to(note.total);
        reporter.finish();
        info!(file = %path.display(), slot, ?purpose, "reading a full snapshot that was downloaded before");
        let origin = origin(&note.url, note.etag.as_deref());
        let done = self.read(&origin, slot, &file, &growth, purpose).await;
        if done.is_err() || !self.files.keep {
            fetch::remove(&self.files.dir, &note.name);
        }
        done
    }

    async fn read(
        &self,
        origin: &str,
        slot: u64,
        file: &Arc<File>,
        growth: &Arc<Growth>,
        purpose: Purpose,
    ) -> Result<()> {
        match purpose {
            Purpose::Load => self.load(origin, slot, file, growth).await,
            Purpose::Settle => self.settle(origin, slot, file, growth).await,
        }
    }

    /// Downloads the archive of a peer and loads it while it comes in.
    async fn load_from_peer(self: &Arc<Self>, base: u64, above: u64) -> Result<u64> {
        let offer = match self.offer_of_begun(|slot| slot > above && self.is_reached(slot, true)).await {
            Some(offer) => offer,
            None => {
                let offers = self.offers_to_load(base, above).await?;
                self.begun_or_best(&offers).context("no peer has a full snapshot that can be used")?
            }
        };
        let slot = fits(&offer.name, above)?;
        self.read_from_peer(offer, slot, Purpose::Load).await?;
        Ok(slot)
    }

    /// Looks up the accounts in doubt in the full snapshot that the newest layers lie on. The state stays in use
    /// meanwhile, and the layers go on.
    async fn settle_doubts(self: &Arc<Self>, now: &Footing) -> Result<()> {
        let slot = now.base;
        info!(
            slot,
            accounts = now.doubts,
            "accounts stay in doubt, they are looked up in the full snapshot of the newest layers"
        );
        for note in fetch::notes(&self.files.dir) {
            if note.is_whole(&self.files.dir) && fits(&note.name, 0).is_ok_and(|of| of == slot) {
                return self.read_own(&note, slot, Purpose::Settle).await;
            }
        }
        let offer = match self.offer_of_begun(|of| of == slot).await {
            Some(offer) => offer,
            None => {
                let mut offers = self.offers_by_peers().await;
                offers.retain(|c| c.snapshot_slot == slot && self.is_usable(c, 0));
                let offers = self.ranked(offers).await;
                self.begun_or_best(&offers)
                    .with_context(|| format!("no peer offers the full snapshot at slot {slot}"))?
            }
        };
        self.read_from_peer(offer, slot, Purpose::Settle).await
    }

    /// The offer that a begun download can go on with, or the first one.
    fn begun_or_best(&self, offers: &[Offer]) -> Option<Offer> {
        let begun = fetch::notes(&self.files.dir);
        let goes_on = |offer: &&Offer| {
            let same = |note: &fetch::Note| note.name == offer.name && note.total == offer.total;
            begun.iter().any(|note| note.safe > 0 && same(note))
        };
        offers.iter().find(goes_on).or(offers.first()).cloned()
    }

    /// Downloads an archive and reads it while it comes in.
    async fn read_from_peer(self: &Arc<Self>, offer: Offer, slot: u64, purpose: Purpose) -> Result<()> {
        let dir = &self.files.dir;
        for note in fetch::notes(dir).iter().filter(|note| note.name != offer.name) {
            fetch::remove(dir, &note.name);
        }
        let part = fetch::PartFile::open(dir, &offer)?;
        let still_to_come = offer.total - part.written();
        match purpose {
            Purpose::Load => self.make_room(offer.total, still_to_come).await?,
            Purpose::Settle => self.check_room(0, still_to_come)?,
        }
        info!(
            peer = %offer.peer,
            url = %offer.url,
            slot,
            at = part.written(),
            total_bytes = offer.total,
            ?purpose,
            "downloading a full snapshot"
        );
        {
            let mut p = self.progress.write().await;
            p.peer = Some(offer.peer.clone());
            p.total_bytes = offer.total;
        }

        let file = Arc::clone(part.file());
        let (reporter, growth) = Growth::start();
        let download = fetch::Download {
            client: self.stream_client.clone(),
            patience: self.times.patience.clone(),
            pace: (purpose == Purpose::Settle).then_some(self.times.quiet_pace),
        };
        let this = Arc::clone(self);
        let (peer, name) = (offer.peer.clone(), offer.name.clone());
        let origin = origin(&offer.url, offer.etag.as_deref());
        let mut download = AbortOnDrop::new(tokio::spawn(async move {
            let others = || async { this.offers_by_peers().await.iter().map(offer_of).collect() };
            tokio::select! {
                done = download.run(offer, part, &reporter, others) => {
                    if let Err(e) = done {
                        reporter.lose(format!("{e:#}"));
                    }
                }
                () = this.until_unwanted(slot, purpose) => reporter.lose("nobody needs it any more"),
            }
        }));
        let done = self.read(&origin, slot, &file, &growth, purpose).await;
        let is_lost = growth.lost().is_some();
        if done.is_ok() && self.files.keep {
            download.wait().await;
        } else {
            // It must not write into the folder any more.
            download.abort_and_wait().await;
        }
        if done.is_err() && !self.is_wanted(slot, purpose).await {
            // The peer has done nothing wrong. What has come in is deleted when the store has something newer.
        } else if is_lost {
            *self.letdowns.lock().unwrap().entry(peer).or_default() += 1;
        } else if done.is_err() || !self.files.keep {
            fetch::remove(dir, &name);
        }
        done
    }

    /// Checks the room for a load. If there is too little, a load that was put aside has to go.
    async fn make_room(&self, archive: u64, still_to_come: u64) -> Result<()> {
        let Err(e) = self.check_room(archive, still_to_come) else {
            return Ok(());
        };
        let db = Arc::clone(&self.db);
        if !tokio::task::spawn_blocking(move || fastload::delete_refused(&db)).await?? {
            return Err(e);
        }
        self.check_room(archive, still_to_come)
    }

    /// The store lives on the same disk, and nothing may fill it: not the load of an archive of this size (0 if it is
    /// only read), nor the rest of its download.
    fn check_room(&self, archive: u64, still_to_come: u64) -> Result<()> {
        let store = self.db.folder();
        let mut wanted = vec![(store, archive / 10 * ROOM_FOR_LOAD)];
        if still_to_come > 0 {
            let downloads = self.files.dir.as_path();
            if fs::metadata(store)?.dev() == fs::metadata(downloads)?.dev() {
                wanted[0].1 += still_to_come;
            } else {
                wanted.push((downloads, still_to_come));
            }
        }
        for (folder, bytes) in wanted {
            let (free, needed) = (fetch::free_bytes(folder)?, bytes + self.files.spare);
            if free < needed {
                bail!(
                    "{} has {} GB free, the full snapshot needs {} GB",
                    folder.display(),
                    free >> 30,
                    needed >> 30
                );
            }
        }
        Ok(())
    }

    /// Reads an archive to its end and takes over what it says about the accounts in doubt.
    async fn settle(
        &self,
        origin: &str,
        slot: u64,
        file: &Arc<File>,
        growth: &Arc<Growth>,
    ) -> Result<()> {
        let started = Instant::now();
        let accounts = self.db.in_doubt().1;
        self.progress.write().await.reason = Some(format!(
            "{} accounts are in doubt, they are looked up in the full snapshot at slot {slot}",
            accounts.len()
        ));
        let source = GrowingFile::new(file, growth)
            .with_context(|| format!("failed to open {origin} for reading"))?;
        let (tell, mut told) = oneshot::channel();
        let db = Arc::clone(&self.db);
        // A thread of its own, because its priority stays low.
        std::thread::Builder::new().name("pick".to_string()).spawn(move || {
            fastload::lower_priority();
            let wanted = accounts.keys().copied().collect();
            let is_wanted = || {
                let (base, doubts) = db.in_doubt();
                base == slot && !doubts.is_empty()
            };
            let _ = tell.send(pick::pick(source, slot, &wanted, &is_wanted));
        })?;
        let picked = loop {
            tokio::select! {
                picked = &mut told => break picked.context("the thread that reads the archive panicked")?,
                () = tokio::time::sleep(PROGRESS_UPDATE_INTERVAL) => {
                    self.progress.write().await.bytes_downloaded = growth.written();
                }
            }
        };
        let picked = match picked {
            Ok(picked) => picked,
            Err(_) if growth.lost().is_some() => {
                bail!("{origin} did not come in whole: {}", growth.lost().unwrap_or_default());
            }
            Err(e) => {
                if self.is_wanted(slot, Purpose::Settle).await {
                    self.broken.lock().unwrap().insert(origin.to_string(), Instant::now());
                }
                return Err(e.context(format!("{origin} could not be read")));
            }
        };
        let db = Arc::clone(&self.db);
        let settled = tokio::task::spawn_blocking(move || db.settle_doubts(&picked)).await??;
        info!(
            slot,
            accounts = settled,
            still_in_doubt = self.db.in_doubt().1.len(),
            seconds = started.elapsed().as_secs(),
            "accounts in doubt are settled"
        );
        Ok(())
    }

    async fn begins_to_load(&self, slot: u64) -> WhileLoading<'_> {
        let mut p = self.progress.write().await;
        p.snapshot_slot = slot;
        p.reason = Some(format!("the full snapshot at slot {slot} is being loaded"));
        WhileLoading::begin(&self.active)
    }

    /// Loads an archive that lies on the disk, or is still coming in. If only the load fails, it is tried once more
    /// from the same file.
    async fn load(
        &self,
        origin: &str,
        slot: u64,
        file: &Arc<File>,
        growth: &Arc<Growth>,
    ) -> Result<()> {
        let _loading = self.begins_to_load(slot).await;
        for last_try in [false, true] {
            let source = GrowingFile::new(file, growth)
                .with_context(|| format!("failed to open {origin} for reading"))?;
            match self.run_loader(source, slot, Some(growth)).await {
                Ok(()) => return Ok(()),
                Err(e) if !self.is_needed().await => return Err(e),
                Err(_) if growth.lost().is_some() => {
                    bail!("{origin} did not come in whole: {}", growth.lost().unwrap_or_default());
                }
                Err(e) if last_try => {
                    let mut broken = self.broken.lock().unwrap();
                    broken.insert(origin.to_string(), Instant::now());
                    return Err(e.context(format!("{origin} could not be loaded")));
                }
                Err(e) => warn!(origin, "loading failed, once more from the same file: {e:#}"),
            }
        }
        unreachable!("the last try returns")
    }

    /// Runs the loader on a thread of its own and shows how far it is.
    async fn run_loader(
        &self,
        source: impl Read + Send + 'static,
        slot: u64,
        growth: Option<&Growth>,
    ) -> Result<()> {
        let now = Arc::new(Mutex::new(LoadProgress::default()));
        let (db, told) = (Arc::clone(&self.db), Arc::clone(&now));
        let is_forced = self.forced.load(Ordering::Acquire);
        let mut loading = tokio::task::spawn_blocking(move || {
            let is_needed = || is_forced || Footing::of(&db).needs_full();
            fastload::load(source, &db, slot, &is_needed, &|now| *told.lock().unwrap() = now)
        });
        loop {
            let done = tokio::select! {
                done = &mut loading => Some(done),
                () = tokio::time::sleep(PROGRESS_UPDATE_INTERVAL) => None,
            };
            let now = *now.lock().unwrap();
            self.show(slot, &now, growth).await;
            if let Some(done) = done {
                let loaded = done.context("the loader panicked")??;
                let mut p = self.progress.write().await;
                p.accounts_loaded = loaded.accounts;
                p.owner_tokens_loaded = loaded.owner_tokens;
                return Ok(());
            }
        }
    }

    async fn show(&self, slot: u64, now: &LoadProgress, growth: Option<&Growth>) {
        // A second call of `run_snapshot_bootstrap` that ends resets it.
        self.active.store(true, Ordering::Release);
        let mut p = self.progress.write().await;
        p.status = "loading".to_string();
        if let Some(growth) = growth {
            p.bytes_downloaded = growth.written();
            if growth.is_whole() {
                p.total_bytes = p.bytes_downloaded;
            } else {
                p.status = "downloading".to_string();
            }
        }
        p.accounts_loaded = now.accounts;
        p.owner_tokens_loaded = now.owner_tokens;
        p.reason = Some(match now.stage {
            "" | "done" => format!("the full snapshot at slot {slot} is being loaded"),
            stage => format!("the full snapshot at slot {slot} is being loaded ({stage})"),
        });
    }

    /// A download that was begun before a restart goes on, if its peer still has the file. By now the peer may offer a
    /// newer one, but the layer that leads there stays as long as the file does.
    async fn offer_of_begun(&self, is_wanted: impl Fn(u64) -> bool) -> Option<Offer> {
        for note in fetch::notes(&self.files.dir) {
            if note.safe == 0 || !fits(&note.name, 0).is_ok_and(&is_wanted) {
                continue;
            }
            let peer = RawPeer {
                base_url: note.url.clone(),
                rtt_ms: 0.0,
                is_explicit: true,
            };
            let Some(found) = probe_archive(&self.probe_client, &peer, &note.url).await else {
                continue;
            };
            let offer = offer_of(&found);
            let is_same = (&offer.name, offer.total, &offer.etag) == (&note.name, note.total, &note.etag);
            let let_us_down = self.letdowns.lock().unwrap().contains_key(&offer.peer);
            if is_same && !let_us_down && !self.is_broken(&origin(&offer.url, offer.etag.as_deref())) {
                return Some(offer);
            }
        }
        None
    }

    /// The archives that can be loaded, the best one first. The newest layers begin at slot `base`. What lies below
    /// that is only taken if there is nothing else, and if its peer still makes layers for it.
    async fn offers_to_load(&self, base: u64, above: u64) -> Result<Vec<Offer>> {
        let all = self.offers_by_peers().await;
        if all.is_empty() {
            bail!("no peer offers a full snapshot");
        }
        let found = all.len();
        let (mut fitting, older): (Vec<_>, Vec<_>) = all
            .into_iter()
            .filter(|c| self.is_usable(c, above))
            .partition(|c| c.snapshot_slot >= base || self.cfg.explicit_url.is_some());
        if fitting.is_empty() {
            fitting = stream::iter(older)
                .map(|c| async move { self.has_layers(&c).await.then_some(c) })
                .buffer_unordered(HEAD_PROBE_CONCURRENCY)
                .filter_map(|c| async move { c })
                .collect()
                .await;
        }
        if fitting.is_empty() {
            bail!(
                "none of the {found} full snapshots of the peers can be used: the newest layers begin at slot {base}, \
                 and our own chain has come to slot {}",
                self.db.indexed_slot()
            );
        }
        Ok(self.ranked(fitting).await)
    }

    fn is_usable(&self, c: &SnapshotCandidate, above: u64) -> bool {
        c.total_bytes > 0
            && fits(&c.name, above).is_ok_and(|slot| self.is_reached(slot, c.configured))
            && !self.is_broken(&origin(&c.final_url, c.etag.as_deref()))
    }

    /// Whether our own chain has come to this slot. Nobody can have a snapshot of a later one. As long as no block is
    /// recorded, only a peer that was configured is believed.
    fn is_reached(&self, slot: u64, configured: bool) -> bool {
        let newest = self.db.indexed_slot();
        slot <= newest || newest == 0 && configured
    }

    /// The best one first.
    async fn ranked(&self, found: Vec<SnapshotCandidate>) -> Vec<Offer> {
        let letdowns = self.letdowns.lock().unwrap().clone();
        let ranked =
            benchmark_and_rank(&self.stream_client, found, &letdowns, self.cfg.min_speed_mbps).await;
        ranked.iter().map(offer_of).collect()
    }

    /// Whether the newest layer of the peer begins at its own full snapshot.
    async fn has_layers(&self, full: &SnapshotCandidate) -> bool {
        let at = Url::parse(&full.final_url).and_then(|url| url.join("/incremental-snapshot.tar.bz2"));
        let Ok(at) = at else {
            return false;
        };
        let begins_there = format!("incremental-snapshot-{}-", full.snapshot_slot);
        matches!(
            head_following_redirects(&self.probe_client, at.as_str()).await,
            HeadProbeOutcome::Found { name, .. } if name.starts_with(&begins_there)
        )
    }

    async fn offers_by_peers(&self) -> Vec<SnapshotCandidate> {
        match probe_snapshot_peers(&self.probe_client, &self.stream_client, &self.cfg).await {
            Ok(found) => found,
            Err(e) => {
                warn!(error = %format!("{e:#}"), "the search for snapshot peers failed");
                Vec::new()
            }
        }
    }
}

/// The slot of the archive called `name`, if it can be loaded and is newer than `above`, from where no layer leads on.
fn fits(name: &str, above: u64) -> Result<u64> {
    if is_incremental_snapshot_url(name) {
        bail!("it is not a full snapshot");
    }
    if !name.ends_with(".tar.zst") {
        bail!("only .tar.zst can be loaded");
    }
    let slot =
        extract_snapshot_slot_from_filename(name).context("its name does not tell the slot")?;
    if slot <= above {
        bail!("the layers do not lead on from slot {above} any more, and this one is of slot {slot}");
    }
    Ok(slot)
}

/// Names one file of one peer, for as long as the peer does not change it.
fn origin(url: &str, etag: Option<&str>) -> String {
    match etag {
        Some(etag) => format!("{url} {etag}"),
        None => url.to_string(),
    }
}

fn offer_of(candidate: &SnapshotCandidate) -> Offer {
    Offer {
        peer: candidate.peer_label.clone(),
        url: candidate.final_url.clone(),
        name: candidate.name.clone(),
        total: candidate.total_bytes,
        etag: candidate.etag.clone(),
    }
}

fn file_name(path: &Path) -> String {
    path.file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .unwrap_or_default()
}

fn env_flag_enabled(name: &str) -> bool {
    matches!(
        std::env::var(name).ok().as_deref().map(str::trim),
        Some("1" | "true" | "TRUE" | "yes" | "YES")
    )
}

// ============================================================================
// Step 1: Snapshot Peer Discovery, HEAD Probe & 1-Second Speed Benchmark
// ============================================================================

/// Asks the peers with `HEAD` for their full snapshots: the configured ones, and those that the gossip of our own
/// Blood Node knows. No outside service is ever asked.
async fn probe_snapshot_peers(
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
        let peer = RawPeer {
            base_url: normalized.clone(),
            rtt_ms: 0.0,
            is_explicit: true,
        };
        let found = probe_archive(probe_client, &peer, &normalized).await;
        return Ok(found.into_iter().collect());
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

    // 2. Fetch Blood Node's own live Solana Gossip roster.
    // Strictly zero outside services: never query external public Solana RPCs.
    match fetch_blood_node_peers(stream_client, &cfg.node_url).await {
        Ok(peers) => {
            debug!(count = peers.len(), node_url = %cfg.node_url, "parsed RPC peers from the gossip of Blood Node");
            raw_peers.extend(peers);
        }
        Err(err) => {
            debug!(error = %err, node_url = %cfg.node_url, "could not read the gossip of Blood Node");
        }
    }

    let peers: Vec<RawPeer> = dedupe_and_sort_peers(raw_peers)
        .into_iter()
        .take(MAX_HEAD_PROBE_PEERS)
        .collect();
    debug!(peers = peers.len(), "probing snapshot peers with HEAD");

    let found: Vec<Option<SnapshotCandidate>> = stream::iter(peers)
        .map(|peer| {
            let client = probe_client.clone();
            async move { probe_peer_head(&client, &peer).await }
        })
        .buffer_unordered(HEAD_PROBE_CONCURRENCY)
        .collect()
        .await;
    Ok(drop_unconfirmed(found.into_iter().flatten().collect()))
}

/// A peer that only gossip knows is a stranger. The name of an archive holds the slot and the hash of its accounts,
/// which are the same at every honest peer. So what a stranger offers counts if a second host names the same.
///
/// Several hosts can still agree on a made-up one. Three in the gossip of mainnet did so, with 0.3 GB where the others
/// have 128, so one that is much smaller than the one in the middle does not count either.
fn drop_unconfirmed(mut found: Vec<SnapshotCandidate>) -> Vec<SnapshotCandidate> {
    let mut hosts: HashMap<String, HashSet<String>> = HashMap::new();
    for c in &found {
        hosts
            .entry(c.name.clone())
            .or_default()
            .insert(host_of(&c.final_url));
    }
    found.retain(|c| c.configured || hosts[&c.name].len() > 1);
    let mut sizes: Vec<u64> = found.iter().map(|c| c.total_bytes).collect();
    sizes.sort_unstable();
    let middle = sizes.get(sizes.len() / 2).copied().unwrap_or(0);
    found.retain(|c| c.configured || c.total_bytes >= middle / 2);
    found
}

/// Measures the download speed of the most promising archives and puts the best one first.
async fn benchmark_and_rank(
    stream_client: &Client,
    mut valid: Vec<SnapshotCandidate>,
    letdowns: &HashMap<String, u32>,
    min_speed_mbps: f64,
) -> Vec<SnapshotCandidate> {
    for c in &mut valid {
        c.letdowns = letdowns.get(&c.peer_label).copied().unwrap_or(0);
    }

    // Prefer fresh high-slot snapshots (within FRESH_SLOT_WINDOW of the highest slot seen). What a peer offers that
    // has let us down must not hide the others.
    let fewest = valid.iter().map(|c| c.letdowns).min().unwrap_or(0);
    let reliable = valid.iter().filter(|c| c.letdowns == fewest);
    let max_slot = reliable.map(|c| c.snapshot_slot).max().unwrap_or(0);
    valid.retain(|c| c.snapshot_slot >= max_slot.saturating_sub(FRESH_SLOT_WINDOW));

    // Pre-rank by lowest RTT before running 1-second speed probes.
    valid.sort_by(|a, b| {
        (a.letdowns, !a.configured)
            .cmp(&(b.letdowns, !b.configured))
            .then_with(|| a.rtt_ms.total_cmp(&b.rtt_ms))
            .then_with(|| b.snapshot_slot.cmp(&a.snapshot_slot))
    });
    valid.truncate(MAX_SPEED_PROBE_CANDIDATES);
    if valid.len() < 2 {
        return valid;
    }

    // 1-second download throughput probe on top candidates.
    let mut benchmarked: Vec<SnapshotCandidate> = stream::iter(valid)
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

    rank_candidates(&mut benchmarked, min_speed_mbps);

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

    benchmarked
}

/// Peers that have let us down go last, configured ones go before strangers, and among equals speed decides.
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

        (a.letdowns, !a.configured, tier(a_fast, a_fresh))
            .cmp(&(b.letdowns, !b.configured, tier(b_fast, b_fresh)))
            .then_with(|| b.speed_mbps.total_cmp(&a.speed_mbps))
            .then_with(|| b.snapshot_slot.cmp(&a.snapshot_slot))
            .then_with(|| a.rtt_ms.total_cmp(&b.rtt_ms))
    });
}

/// RPC addresses that the gossip of our own node knows. `/nodes` is the public list, which leaves them out in newer
/// versions of the node.
pub(crate) async fn fetch_blood_node_peers(client: &Client, node_url: &str) -> Result<Vec<RawPeer>> {
    let trimmed = node_url.trim().trim_end_matches('/');
    if trimmed.is_empty() {
        return Ok(Vec::new());
    }
    let mut result = Ok(Vec::new());
    for path in ["/internal/cluster-nodes", "/nodes"] {
        result = fetch_peers_from(client, &format!("{trimmed}{path}")).await;
        if result.as_ref().is_ok_and(|peers| !peers.is_empty()) {
            break;
        }
    }
    result
}

async fn fetch_peers_from(client: &Client, url: &str) -> Result<Vec<RawPeer>> {
    let resp = client
        .get(url)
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
/// (3s timeout, following the redirects to `full-snapshot-<SLOT>-<HASH>.tar.*` to capture its
/// `Content-Length`).
async fn probe_peer_head(client: &Client, peer: &RawPeer) -> Option<SnapshotCandidate> {
    // Try `.tar.bz2` and `.tar.zst`: Agave validators universally expose `/snapshot.tar.bz2`
    // as a 302 redirect to `/full-snapshot-<SLOT>-<HASH>.tar.zst` (or `.tar.bz2`), while some
    // mirrors expose `/snapshot.tar.zst` directly.
    let mut best: Option<SnapshotCandidate> = None;
    for path in ["/snapshot.tar.zst", "/snapshot.tar.bz2"] {
        let url = format!("{}{path}", peer.base_url);
        let Some(cand) = probe_archive(client, peer, &url).await else {
            continue;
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
            .is_some_and(|c| c.snapshot_slot > 0 && c.compression_hint == Some(CompressionKind::Zstd))
        {
            break;
        }
    }
    best
}

/// Asks `peer` with `HEAD` for the archive behind `url`.
async fn probe_archive(client: &Client, peer: &RawPeer, url: &str) -> Option<SnapshotCandidate> {
    let start = Instant::now();
    let HeadProbeOutcome::Found {
        final_url,
        name,
        snapshot_slot,
        total_bytes,
        etag,
        compression_hint,
    } = head_following_redirects(client, url).await
    else {
        return None;
    };
    let rtt_ms = if peer.rtt_ms > 0.0 && peer.rtt_ms < 500.0 {
        peer.rtt_ms
    } else {
        start.elapsed().as_secs_f64() * 1_000.0
    };
    Some(SnapshotCandidate {
        peer_label: peer_label_from_url(&peer.base_url),
        final_url,
        name,
        snapshot_slot,
        total_bytes,
        etag,
        rtt_ms,
        speed_mbps: 0.0,
        compression_hint,
        configured: peer.is_explicit,
        letdowns: 0,
    })
}

pub(crate) enum HeadProbeOutcome {
    Found {
        final_url: String,
        /// Name of the archive, as the URL or the peer tells it.
        name: String,
        snapshot_slot: u64,
        total_bytes: u64,
        etag: Option<String>,
        compression_hint: Option<CompressionKind>,
    },
    NotFound,
    TransportError,
}

/// Validators point from `/snapshot.tar.bz2` to the real name of the file, and some of them first to another port.
/// A redirect to another host is not followed.
fn may_follow(from: &Url, to: &Url) -> bool {
    from.host() == to.host() && matches!(to.scheme(), "http" | "https")
}

/// The same rule for requests that follow redirects by themselves.
pub(crate) fn redirects_on_same_host() -> Policy {
    Policy::custom(|attempt| {
        let hops = attempt.previous();
        if hops.len() <= MAX_REDIRECTS && hops.first().is_some_and(|from| may_follow(from, attempt.url())) {
            attempt.follow()
        } else {
            attempt.stop()
        }
    })
}

/// Sends `HEAD` to `url` with a 3s timeout and follows up to [`MAX_REDIRECTS`] redirects on the same host to read
/// the final filename (`full-snapshot-<SLOT>-<HASH>.tar.zst` / `incremental-snapshot-<BASE>-<SLOT>-<HASH>.tar.zst`)
/// and `Content-Length`, distinguishing HTTP non-2xx responses from transport errors.
pub(crate) async fn head_following_redirects(client: &Client, url: &str) -> HeadProbeOutcome {
    let Ok(mut at) = Url::parse(url) else {
        return HeadProbeOutcome::NotFound;
    };
    for _ in 0..=MAX_REDIRECTS {
        let Ok(resp) = client.head(at.clone()).timeout(HEAD_PROBE_TIMEOUT).send().await else {
            return HeadProbeOutcome::TransportError;
        };
        let headers = resp.headers();
        if resp.status().is_redirection() {
            let next = headers
                .get(reqwest::header::LOCATION)
                .and_then(|h| h.to_str().ok())
                .and_then(|location| at.join(location).ok())
                .filter(|next| may_follow(&at, next));
            match next {
                Some(next) => at = next,
                None => return HeadProbeOutcome::NotFound,
            }
            continue;
        }
        if !resp.status().is_success() {
            return HeadProbeOutcome::NotFound;
        }
        let in_url = at.path().rsplit('/').next().unwrap_or_default().to_string();
        let mut name = in_url.clone();
        if extract_snapshot_slot_from_filename(&in_url).is_none() {
            // Only a plain file name: it becomes the name of a file on our disk.
            if let Some(told) = content_disposition_filename(headers).filter(|n| !n.contains(['/', '\\'])) {
                name = told;
            }
        }
        return HeadProbeOutcome::Found {
            snapshot_slot: extract_snapshot_slot_from_filename(&name).unwrap_or(0),
            compression_hint: detect_compression_from_name(&in_url)
                .or_else(|| detect_compression_from_name(&name)),
            total_bytes: parse_content_length(headers).unwrap_or(0),
            etag: fetch::etag(headers),
            name,
            final_url: at.to_string(),
        };
    }
    HeadProbeOutcome::NotFound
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

pub(crate) fn normalize_peer_base_url(raw: &str) -> Option<String> {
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

pub(crate) fn peer_label_from_url(url: &str) -> String {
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

fn host_of(url: &str) -> String {
    Url::parse(url)
        .ok()
        .and_then(|u| u.host_str().map(str::to_string))
        .unwrap_or_default()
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
// Step 2: Streaming Decompress + Tar + AppendVec -> RocksDB
// ============================================================================

/// Bridges an async `tokio::sync::mpsc::Receiver<io::Result<Bytes>>` to a synchronous
/// `std::io::Read` for zero-temp-disk streaming into `zstd`/`bzip2` + `tar::Archive`.
pub(crate) struct ChannelReader {
    rx: mpsc::Receiver<io::Result<Bytes>>,
    current: Bytes,
    offset: usize,
    eof: bool,
}

impl ChannelReader {
    pub(crate) fn new(rx: mpsc::Receiver<io::Result<Bytes>>) -> Self {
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

/// Stores what the bank manifest (`snapshots/<slot>/<slot>`) of an archive says about supply, inflation, block
/// height and the stakes of the epochs. A manifest that cannot be read is no reason to give up an archive, so that is
/// only logged; an error means that the store could not be written.
pub(crate) fn persist_manifest(db: &StateDb, slot: u64, manifest: &[u8]) -> Result<()> {
    match parse_manifest_bank_header(manifest, Some(slot)) {
        Ok(hdr) => {
            if let Err(err) =
                db.note_bank_anchor(hdr.slot, hdr.block_height, hdr.transaction_count)
            {
                warn!(manifest_slot = slot, error = %err, "failed persisting the Bank block height");
            }
            db.put_bank_supply(hdr.slot, hdr.capitalization)
                .context("failed persisting Bank capitalization")?;
            match encode_bank_inflation_json(&hdr.inflation) {
                Ok(json_bytes) => db
                    .put_bank_inflation(&json_bytes)
                    .context("failed persisting Bank inflation config")?,
                Err(err) => warn!(
                    manifest_slot = slot,
                    error = %err,
                    "failed encoding Bank inflation config JSON"
                ),
            }
            info!(
                manifest_slot = slot,
                capitalization = hdr.capitalization,
                slots_per_year = hdr.slots_per_year,
                foundation = hdr.inflation.foundation,
                "persisted real Bank capitalization and inflation from snapshot manifest"
            );
        }
        Err(err) => debug!(
            manifest_slot = slot,
            manifest_bytes = manifest.len(),
            error = %err,
            "non-fatal: snapshot manifest did not carry a parseable BankFields header"
        ),
    }

    match parse_manifest_epoch_stakes(manifest, None) {
        Ok(epochs) => {
            let mut persisted_epochs = Vec::with_capacity(epochs.len());
            for ep in &epochs {
                if !ep.vote_stakes.is_empty() {
                    db.put_epoch_vote_stakes(ep.epoch, &ep.vote_stakes)
                        .context("failed persisting manifest vote stakes")?;
                }
                if !ep.node_stakes.is_empty() {
                    db.put_epoch_stakes(ep.epoch, &ep.node_stakes)
                        .context("failed persisting manifest node stakes")?;
                }
                if !ep.vote_account_stakes.is_empty() {
                    let bls = collect_epoch_bls_validators(ep.epoch, &ep.vote_account_stakes);
                    db.put_epoch_bls_validators(ep.epoch, &bls)
                        .context("failed persisting manifest BLS keys")?;
                }
                if !ep.vote_stakes.is_empty() || !ep.node_stakes.is_empty() {
                    persisted_epochs.push(ep.epoch);
                }
            }
            if !persisted_epochs.is_empty() {
                info!(
                    manifest_slot = slot,
                    manifest_bytes = manifest.len(),
                    epochs = ?persisted_epochs,
                    "persisted frozen EpochStakes from snapshot manifest"
                );
            }
        }
        Err(err) => warn!(
            manifest_slot = slot,
            manifest_bytes = manifest.len(),
            error = %err,
            "non-fatal: failed parsing EpochStakes from snapshot manifest; continuing ingest"
        ),
    }
    Ok(())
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

    async fn wait(&mut self) {
        if let Some(handle) = self.0.as_mut() {
            let _ = handle.await;
            self.0 = None;
        }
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
        .redirect(redirects_on_same_host())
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
        match head_following_redirects(client, &probe_url).await {
            HeadProbeOutcome::Found {
                final_url,
                snapshot_slot,
                compression_hint,
                ..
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
        compression_hint: comp,
        ..
    } = head_following_redirects(probe_client, url).await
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
    use super::test_peer::{Archive, Peer, Trouble};
    use super::*;
    use crate::appendvec::encode_appendvec_record;
    use crate::types::{SPL_TOKEN_PROGRAM_ID, SYSTEM_PROGRAM_ID};
    use axum::extract::State;
    use axum::http::{header, StatusCode as AxumStatus};
    use axum::response::{IntoResponse, Redirect, Response};
    use axum::routing::get;
    use axum::Router;
    use std::io::Write;
    use tempfile::tempdir;
    use tokio::net::TcpListener;
    use tokio::task::JoinHandle;

    pub(super) fn build_synthetic_snapshot_tar(snapshot_slot: u64, accounts_files: &[(&str, Vec<u8>)]) -> Vec<u8> {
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
    async fn end_to_end_streaming_zstd_redirect_and_out_of_order_appendvecs() {
        let snap_slot: u64 = 300_000_500;
        let wallet_a = [0x11u8; 32];
        let wallet_b = [0x22u8; 32];
        let mint = [0x33u8; 32];
        let token_ata = [0x44u8; 32];
        let quiet_key = [0x55u8; 32];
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
        // An account that only the older AppendVec has.
        older_av.extend_from_slice(&encode_appendvec_record(
            1,
            &quiet_key,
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

        let mut bench = Bench::with_peers(&[]);
        bench.cfg.extra_peers = vec![format!("127.0.0.1:{}", addr.port())];
        assert_eq!(bench.load_one().await.unwrap(), snap_slot);
        let db = &bench.db;
        assert_eq!(db.full_slot(), snap_slot);
        assert!(!bench.active.load(Ordering::Acquire));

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

        assert_eq!(db.get_account(&quiet_key).unwrap().unwrap().lamports, 4_200_000);

        let p = bench.progress.read().await.clone();
        assert_eq!(p.snapshot_slot, snap_slot);
        assert!(p.accounts_loaded >= 4);
        assert_eq!(p.owner_tokens_loaded, 1);
        assert!(hits.load(Ordering::Relaxed) >= 1);

        server_task.abort();
    }

    #[test]
    fn only_full_archives_that_the_loader_can_read_are_used() {
        assert_eq!(fits("snapshot-300-Hash.tar.zst", 299).unwrap(), 300);
        assert!(fits("snapshot-300-Hash.tar.zst", 300).is_err());
        assert!(fits("snapshot-300-Hash.tar.bz2", 0).is_err());
        assert!(fits("incremental-snapshot-200-300-Hash.tar.zst", 0).is_err());
        assert!(fits("snapshot.tar.zst", 0).is_err());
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

    pub(super) fn build_tar_with_manifest(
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

        let bench = Bench::with_url(format!(
            "http://127.0.0.1:{}/full-snapshot-300012000-ManifestHash.tar.zst",
            addr.port()
        ));
        bench.load_one().await.unwrap();
        let db = &bench.db;

        let stored_acct = db.get_account(&acct_pk).unwrap().unwrap();
        assert_eq!(stored_acct.lamports, 5_555_555);

        let vote_stakes = db.get_epoch_vote_stakes(902).unwrap().unwrap();
        assert_eq!(vote_stakes, vec![(vote_pk, node_pk, 77_000_000)]);
        let node_stakes = db.get_epoch_stakes(902).unwrap().unwrap();
        assert_eq!(node_stakes, vec![(node_pk, 77_000_000)]);

        server_task.abort();
    }

    /// The beginning of a valid manifest: an Agave `DeserializableVersionedBank`.
    pub(super) fn bank_header(snap_slot: u64, cap: u64, spy: f64) -> Vec<u8> {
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
        manifest
    }

    #[tokio::test]
    async fn full_snapshot_ingest_persists_bank_supply_and_inflation_from_manifest() {
        let snap_slot: u64 = 467_000_000;
        let cap: u64 = 640_100_000_000_000_000;
        let spy: f64 = 78_892_314.9839999973773956;
        let vote_pk = [0xD2u8; 32];
        let node_pk = [0xE2u8; 32];
        let acct_pk = [0xF2u8; 32];

        let mut manifest = bank_header(snap_slot, cap, spy);
        // Append valid EpochStakes map too
        manifest.extend_from_slice(&build_synthetic_bank_manifest_bytes(&[(
            1_081,
            &[(vote_pk, node_pk, 99_000_000)],
        )]));
        // The only account is everything that the bank has, or the load would be refused.
        let sum = crate::lattice::Lattice::of(&acct_pk, cap, &SYSTEM_PROGRAM_ID, false, b"ok");
        manifest.extend_from_slice(&sum.to_bytes());

        let av = encode_appendvec_record(
            1,
            &acct_pk,
            cap,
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

        let bench = Bench::with_url(format!(
            "http://127.0.0.1:{}/full-snapshot-467000000-BankHash.tar.zst",
            addr.port()
        ));
        bench.load_one().await.unwrap();
        let db = &bench.db;

        assert_eq!(db.get_bank_supply().unwrap(), Some((snap_slot, cap)));
        assert_eq!(db.block_height_at(snap_slot), Some(445_000_000));
        assert_eq!(db.transaction_count_at(snap_slot), Some(1_000));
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
        let cands = probe_snapshot_peers(&probe_client, &stream_client, &cfg)
            .await
            .unwrap();
        assert!(
            cands.is_empty(),
            "unconfigured snapshot discovery must NEVER fall back to external public Solana RPCs"
        );
    }

    fn quick_times() -> Times {
        Times {
            patience: fetch::Patience {
                stall: Duration::from_millis(500),
                window: Duration::from_secs(60),
                least: 0,
                first_wait: Duration::from_millis(5),
                longest_wait: Duration::from_millis(20),
                progress: 1,
                ask_others_after: 3,
                give_up_after: 6,
                sync_every: 256 << 10,
            },
            watch: fetch::Watch {
                tick: Duration::from_millis(5),
                appear: Duration::from_millis(200),
                settle: Duration::from_millis(50),
                silence: Duration::from_millis(500),
            },
            look: Duration::from_millis(5),
            first_retry: Duration::from_millis(10),
            longest_retry: Duration::from_millis(50),
            forgive: Duration::from_secs(3600),
            guard: Duration::from_millis(5),
            doubt: Duration::from_millis(50),
            quiet_pace: 20_000_000,
        }
    }

    /// A store with a bootstrap of its own, in folders that are gone afterwards.
    struct Bench {
        db: Arc<StateDb>,
        progress: Arc<RwLock<SnapshotProgress>>,
        active: Arc<AtomicBool>,
        cfg: SnapshotConfig,
        files: ArchiveFiles,
        times: Times,
        _dir: tempfile::TempDir,
    }

    impl Bench {
        fn with_peers(peers: &[&Peer]) -> Self {
            let dir = tempdir().unwrap();
            let db = Arc::new(StateDb::open(&dir.path().join("rocksdb"), 64).unwrap());
            Self {
                progress: Arc::default(),
                active: Arc::default(),
                cfg: SnapshotConfig {
                    node_url: String::new(),
                    explicit_url: None,
                    extra_peers: peers.iter().map(|peer| peer.addr.clone()).collect(),
                    min_speed_mbps: 0.01,
                },
                files: ArchiveFiles {
                    given: None,
                    spare: 0,
                    ..ArchiveFiles::from_env(&db)
                },
                times: quick_times(),
                db,
                _dir: dir,
            }
        }

        fn with_url(url: String) -> Self {
            let mut bench = Self::with_peers(&[]);
            bench.cfg.explicit_url = Some(url);
            bench
        }

        fn bootstrap(&self) -> Arc<Bootstrap> {
            Bootstrap::new(
                Arc::clone(&self.db),
                self.cfg.clone(),
                self.files.clone(),
                self.times.clone(),
                Arc::clone(&self.progress),
                Arc::clone(&self.active),
            )
            .unwrap()
        }

        /// Loads one, whether the store needs it or not.
        async fn load_one(&self) -> Result<u64> {
            let bootstrap = self.bootstrap();
            bootstrap.forced.store(true, Ordering::Release);
            bootstrap.load_one(Footing::of(&self.db), true).await
        }

        fn start(&self) -> JoinHandle<Result<()>> {
            let bootstrap = self.bootstrap();
            tokio::spawn(async move { bootstrap.run(false).await })
        }

        /// Waits until the reason for not being ready contains `words`.
        async fn waits_for(&self, words: &str) -> SnapshotProgress {
            let started = Instant::now();
            loop {
                let now = self.progress.read().await.clone();
                if now.reason.as_ref().is_some_and(|why| why.contains(words)) {
                    return now;
                }
                assert!(
                    started.elapsed() < Duration::from_secs(20),
                    "no reason with {words:?}, but {now:?}"
                );
                tokio::time::sleep(Duration::from_millis(2)).await;
            }
        }

        async fn is_ready(&self) {
            let started = Instant::now();
            while !self.db.is_snapshot_ready() || self.progress.read().await.status != "ready" {
                assert!(started.elapsed() < Duration::from_secs(20), "not ready");
                tokio::time::sleep(Duration::from_millis(2)).await;
            }
        }

        fn record_block(&self, slot: u64, parent_slot: u64) {
            crate::exact_tests::record(&self.db, slot, parent_slot, &[]);
        }

        /// Applies a layer with one account that has nothing to do with the archive.
        fn put_layer(&self, base: u64, slot: u64, start_over: bool) {
            let account = crate::exact::tests::account(slot, 1, b"");
            let layer = crate::exact_tests::layer(base, slot, &[([0x55; 32], account)]);
            self.db.apply_layer(layer, start_over).unwrap();
        }

        /// Leaves a finished load in the folder of the store, as a restart or an offline run does.
        fn finish_load(&self, archive: &[u8]) -> PathBuf {
            let cfg = fastload::FastloadConfig {
                account_parts: 4,
                index_parts: 2,
                ..fastload::FastloadConfig::new(self.db.folder().join("fastload"))
            };
            let source = fastload::Source {
                name: NAME.to_string(),
                slot: Some(SLOT),
                read: archive,
            };
            fastload::run(&cfg, source, &|_| {}).unwrap();
            cfg.out
        }

        /// Leaves a whole download in the own folder, as a restart does.
        async fn finish_download(&self, archive: Vec<u8>) {
            let peer = Peer::start(Archive::new(NAME, archive)).await;
            let offer = peer.offer();
            let part = fetch::PartFile::open(&self.files.dir, &offer).unwrap();
            let download = fetch::Download {
                client: Client::new(),
                patience: quick_times().patience,
                pace: None,
            };
            let (reporter, _growth) = Growth::start();
            download
                .run(offer, part, &reporter, || async { Vec::new() })
                .await
                .unwrap();
        }

        fn files_left(&self) -> usize {
            std::fs::read_dir(&self.files.dir).map_or(0, Iterator::count)
        }
    }

    const SLOT: u64 = 300_000_500;
    const NAME: &str = "snapshot-300000500-Hash.tar.zst";

    /// A snapshot with one account, and with 2 MB that do not pack, so that it comes in many pieces.
    fn small_archive(lamports: u64) -> Vec<u8> {
        small_archive_of(SLOT, lamports)
    }

    fn small_archive_of(slot: u64, lamports: u64) -> Vec<u8> {
        let mut accounts = encode_appendvec_record(
            1,
            &[0x77u8; 32],
            lamports,
            0,
            &SYSTEM_PROGRAM_ID,
            false,
            &[0u8; 32],
            b"here",
        );
        let filling = deterministic_incompressible_bytes(2_000_000);
        for (i, filling) in (0..20u8).zip(filling.chunks(100_000)) {
            accounts.extend_from_slice(&encode_appendvec_record(
                1,
                &[i; 32],
                1,
                0,
                &[0x99u8; 32],
                false,
                &[0u8; 32],
                filling,
            ));
        }
        compress_zstd_multiframe(&build_synthetic_snapshot_tar(
            slot,
            &[(&format!("accounts/{slot}.0"), accounts)],
        ))
    }

    fn lamports(db: &StateDb) -> Option<u64> {
        db.get_account(&[0x77u8; 32]).unwrap().map(|a| a.lamports)
    }

    #[tokio::test]
    async fn a_broken_connection_does_not_begin_the_load_again() {
        let peer = Peer::start(Archive::new(NAME, small_archive(5))).await;
        peer.archive
            .trouble([Trouble::BreakAfter(700_000), Trouble::BreakAfter(500_000)]);
        let bench = Bench::with_peers(&[&peer]);

        assert_eq!(bench.load_one().await.unwrap(), SLOT);

        assert_eq!(lamports(&bench.db), Some(5));
        assert_eq!(bench.db.full_slot(), SLOT);
        let from_the_beginning = peer
            .archive
            .seen()
            .iter()
            .filter(|get| get.range.is_none())
            .count();
        assert_eq!((from_the_beginning, peer.archive.seen().len()), (1, 3));
        let progress = bench.progress.read().await.clone();
        assert_eq!(progress.bytes_downloaded, progress.total_bytes);
        assert_eq!(progress.accounts_loaded, 21);
        // What is loaded needs no file any more.
        assert_eq!(bench.files_left(), 0);
        assert!(!bench.active.load(Ordering::Acquire));
    }

    #[tokio::test]
    async fn the_snapshot_counts_only_when_layers_and_blocks_connect() {
        let peer = Peer::start(Archive::new(NAME, small_archive(5))).await;
        let bench = Bench::with_peers(&[&peer]);
        let running = bench.start();

        // The archive alone is not enough.
        let now = bench.waits_for("no incremental layer lies on").await;
        assert_eq!(now.status, "connecting");
        assert!(!bench.db.is_snapshot_ready());
        assert!(!bench.active.load(Ordering::Acquire));

        // The first recorded block does not connect to the layer: there is a hole.
        bench.put_layer(SLOT, SLOT + 100, false);
        bench.waits_for("no block after the newest layer").await;
        bench.record_block(SLOT + 105, SLOT + 104);
        let now = bench.waits_for("only up to slot 300000600").await;
        assert!(now.reason.unwrap().contains("the newest block is 300000605"));
        assert!(!running.is_finished() && !bench.db.is_snapshot_ready());

        // A slot without a block is no hole, because the next block names its parent.
        bench.record_block(SLOT + 102, SLOT + 100);
        bench.record_block(SLOT + 104, SLOT + 102);
        bench.is_ready().await;
        assert_eq!(bench.db.snapshot_slot(), SLOT);
        assert_eq!(bench.progress.read().await.reason, None);
        running.abort();
        let _ = running.await;

        // The next start has nothing to do.
        let requests = peer.archive.requests.load(Ordering::Relaxed);
        bench.bootstrap().until_ready().await.unwrap();
        assert_eq!(peer.archive.requests.load(Ordering::Relaxed), requests);
    }

    #[tokio::test]
    async fn what_a_load_has_left_does_not_take_the_room_of_the_next_one() {
        let peer = Peer::start(Archive::new(NAME, small_archive(5))).await;
        let mut bench = Bench::with_peers(&[&peer]);
        let folder = bench.db.folder().join("fastload");
        let refused = bench.db.folder().join("fastload.refused");
        bench.files.spare = u64::MAX / 2;
        // The process ended in the middle of a load.
        std::fs::create_dir_all(folder.join("parts")).unwrap();
        assert!(format!("{:#}", bench.load_one().await.unwrap_err()).contains("GB free"));
        assert!(!folder.exists());

        // One file of a finished load is gone, so it is put aside, and then it has to make room.
        bench.finish_load(&small_archive(5));
        std::fs::remove_file(folder.join("manifest.bin")).unwrap();
        let why = format!("{:#}", bench.load_one().await.unwrap_err());
        assert!(why.contains("GB free") && why.contains("was not taken over"), "{why}");
        assert!(!folder.exists() && !refused.exists());
    }

    #[tokio::test]
    async fn a_finished_load_waits_for_its_hand_over_while_the_disk_is_full() {
        let newer = format!("snapshot-{}-Hash.tar.zst", SLOT + 25_000);
        let peer = Peer::start(Archive::new(&newer, small_archive_of(SLOT + 25_000, 6))).await;
        let bench = Bench::with_peers(&[&peer]);
        bench.finish_load(&small_archive(5));
        bench.db.break_next_write_for_tests(crate::exact::Broken::HandOver);
        let running = bench.start();
        bench.waits_for("no incremental layer lies on the full snapshot at slot 300000500").await;
        assert!(peer.archive.seen().is_empty());
        running.abort();
    }

    #[tokio::test]
    async fn a_load_that_was_put_aside_gets_another_chance_at_the_next_start() {
        let bench = Bench::with_peers(&[]);
        let folder = bench.finish_load(&small_archive(5));
        std::fs::rename(&folder, folder.with_extension("refused")).unwrap();
        assert_eq!(bench.load_one().await.unwrap(), SLOT);
    }

    #[tokio::test]
    async fn a_disk_that_is_full_for_a_moment_does_not_end_the_bootstrap() {
        let bench = Bench::with_peers(&[]);
        bench.finish_load(&small_archive(5));
        bench.db.break_next_write_for_tests(crate::exact::Broken::Mark);
        let running = bench.start();
        bench.waits_for("no incremental layer lies on").await;
        bench.put_layer(SLOT, SLOT + 100, false);
        bench.record_block(SLOT + 101, SLOT + 100);
        bench.is_ready().await;
        assert!(!running.is_finished());
        running.abort();
    }

    #[test]
    fn a_full_snapshot_below_the_layers_does_not_count() {
        let whole = Footing {
            doubts: 0,
            full: 1000,
            carries: true,
            stranded: false,
            base: 1000,
            exact: 1500,
            connected: 1520,
            newest: 1520,
        };
        assert_eq!(whole.missing(), None);
        assert!(!whole.needs_full());

        let above = Footing { carries: false, base: 1100, ..whole };
        assert!(above.needs_full());
        assert!(above.missing().unwrap().contains("does not follow the full snapshot"));
        assert!(Footing { full: 0, carries: false, ..whole }.needs_full());
        let hole = Footing { connected: 1519, ..whole };
        assert!(!hole.needs_full());
        assert!(hole.missing().unwrap().contains("only up to slot 1519"));
        let only_archive = Footing { exact: 1000, ..whole };
        assert!(only_archive.missing().unwrap().contains("no incremental layer"));
        // The state is whole but gets old: only something newer than all of it helps.
        let stranded = Footing { stranded: true, ..whole };
        assert!(stranded.needs_full() && stranded.knows_all());
        assert!(stranded.missing().unwrap().contains("follows slot 1500 any more"));
        assert_eq!([whole, above, stranded].map(|footing| footing.left_behind()), [0, 1000, 1500]);
    }

    #[tokio::test]
    async fn the_next_full_snapshot_comes_when_the_layers_lose_the_first_one() {
        let peer = Peer::start(Archive::new(NAME, small_archive(5))).await;
        let bench = Bench::with_peers(&[&peer]);
        let running = bench.start();
        bench.waits_for("no incremental layer lies on").await;
        bench.put_layer(SLOT, SLOT + 100, false);
        bench.record_block(SLOT + 101, SLOT + 100);
        bench.is_ready().await;

        // The service was away for a long time: the peers only have layers with a newer base.
        let next = SLOT + 25_000;
        bench.record_block(next, next - 1);
        bench.put_layer(next, next + 100, true);
        let now = bench.waits_for("can be used").await;
        assert!(now.reason.unwrap().contains("the newest layers begin at slot 300025500"));
        assert!(!bench.db.is_snapshot_ready());

        *peer.archive.bytes.lock().unwrap() = Arc::new(small_archive_of(next, 6));
        *peer.archive.etag.lock().unwrap() = Some("\"two\"".into());
        *peer.archive.name.lock().unwrap() = format!("snapshot-{next}-Hash.tar.zst");
        bench.waits_for("no incremental layer lies on the full snapshot at slot 300025500").await;
        assert_eq!(lamports(&bench.db), Some(6));
        bench.put_layer(next, next + 100, false);
        bench.record_block(next + 101, next + 100);
        bench.is_ready().await;
        assert_eq!(bench.db.snapshot_slot(), next);
        running.abort();
    }

    /// A store with a full snapshot, a layer and a block, which counts as ready. The next full snapshot of the peer
    /// is 25,000 slots newer.
    async fn ready_with_a_newer_peer() -> (Bench, Peer, u64) {
        let next = SLOT + 25_000;
        let name = format!("snapshot-{next}-Hash.tar.zst");
        let peer = Peer::start(Archive::new(&name, small_archive_of(next, 6))).await;
        let bench = Bench::with_peers(&[&peer]);
        bench.finish_load(&small_archive(5));
        bench.load_one().await.unwrap();
        bench.put_layer(SLOT, SLOT + 100, false);
        bench.record_block(SLOT + 101, SLOT + 100);
        bench.db.set_snapshot_ready(SLOT).unwrap();
        (bench, peer, next)
    }

    #[tokio::test]
    async fn a_state_that_nothing_follows_answers_until_the_next_full_snapshot_is_in() {
        let (bench, peer, next) = ready_with_a_newer_peer().await;
        bench.record_block(next, next - 1);
        let running = bench.start();
        bench.is_ready().await;
        assert!(peer.archive.seen().is_empty());

        // The archive comes in up to its middle, and nothing more for a while.
        peer.archive.trouble([Trouble::SilentAfter(1_000_000)]);
        bench.db.note_stranded(SLOT + 100);
        while peer.archive.sent.load(Ordering::Relaxed) < 1_000_000 {
            assert!(bench.db.is_snapshot_ready() && bench.db.covers_all());
            assert_eq!((bench.db.exact_slot(), lamports(&bench.db)), (SLOT + 100, Some(5)));
            tokio::time::sleep(Duration::from_millis(1)).await;
        }
        assert!(bench.db.is_snapshot_ready());

        // Then it takes the place of the old state in one step, and counts when a layer lies on it.
        bench.waits_for("no incremental layer lies on the full snapshot at slot 300025500").await;
        assert_eq!((bench.db.exact_slot(), lamports(&bench.db)), (next, Some(6)));
        assert!(!bench.db.is_snapshot_ready());
        bench.put_layer(next, next + 100, false);
        bench.record_block(next + 101, next + 100);
        bench.is_ready().await;
        assert_eq!(bench.db.snapshot_slot(), next);
        running.abort();
    }

    #[tokio::test]
    async fn a_state_that_goes_on_after_all_keeps_its_place() {
        let (bench, peer, next) = ready_with_a_newer_peer().await;
        bench.record_block(next, next - 1);
        peer.archive.trouble([Trouble::SilentAfter(1_000_000); 6]);
        bench.db.note_stranded(SLOT + 100);
        let running = bench.start();
        while peer.archive.sent.load(Ordering::Relaxed) < 1_000_000 {
            tokio::time::sleep(Duration::from_millis(1)).await;
        }
        assert_ne!(bench.progress.read().await.status, "ready");

        // Somebody has the link after all, and the newest layer.
        bench.put_layer(SLOT + 100, SLOT + 25_000, false);
        bench.put_layer(SLOT + 25_000, SLOT + 25_100, false);
        bench.is_ready().await;
        assert_eq!((bench.db.exact_slot(), lamports(&bench.db)), (SLOT + 25_100, Some(5)));
        assert_eq!((bench.db.full_slot(), bench.db.snapshot_slot()), (SLOT, SLOT));
        // The download has ended, and what it has brought is older than the state now.
        let requests = peer.archive.seen().len();
        tokio::time::sleep(Duration::from_millis(100)).await;
        assert_eq!((peer.archive.seen().len(), bench.files_left()), (requests, 0));
        running.abort();
    }

    /// The same, but the peers have gone on to their next full snapshot, and nobody has had the layer that leads there.
    /// The account of the archives was touched in between.
    async fn in_doubt_after_a_gap() -> (Bench, Peer, u64) {
        let (bench, peer, next) = ready_with_a_newer_peer().await;
        crate::exact_tests::record(&bench.db, next, SLOT + 101, &[[0x77; 32]]);
        bench.record_block(next + 100, next);
        bench.put_layer(next, next + 100, false);
        bench.record_block(next + 101, next + 100);
        let doubts = bench.db.in_doubt();
        assert_eq!((doubts.0, doubts.1.len(), lamports(&bench.db)), (next, 1, Some(5)));
        (bench, peer, next)
    }

    async fn until_nothing_is_in_doubt(bench: &Bench) {
        let started = Instant::now();
        while !bench.db.in_doubt().1.is_empty() {
            assert!(bench.db.is_snapshot_ready() && bench.db.covers_all());
            assert!(started.elapsed() < Duration::from_secs(20), "still in doubt");
            tokio::time::sleep(Duration::from_millis(1)).await;
        }
    }

    #[tokio::test]
    async fn accounts_that_stay_in_doubt_are_looked_up_in_the_full_snapshot_of_the_newest_layers() {
        let (bench, peer, next) = in_doubt_after_a_gap().await;
        peer.archive.trouble([Trouble::BreakAfter(700_000)]);
        let begun = Instant::now();
        let running = bench.start();
        until_nothing_is_in_doubt(&bench).await;
        assert_eq!((bench.db.exact_slot(), lamports(&bench.db)), (next + 100, Some(6)));
        // Never the whole line.
        let size = peer.archive.bytes.lock().unwrap().len();
        assert!(begun.elapsed().as_secs_f64() > size as f64 / quick_times().quiet_pace as f64);
        // All of that beside a state that has stayed what it was.
        assert_eq!((bench.db.full_slot(), bench.db.snapshot_slot()), (SLOT, SLOT));
        let seen = peer.archive.seen();
        assert_eq!((seen.len(), seen[1].range.is_some()), (2, true), "{seen:?}");

        // The archive is of no use any more, and nobody asks for it again.
        tokio::time::sleep(Duration::from_millis(200)).await;
        assert_eq!((peer.archive.seen().len(), bench.files_left()), (2, 0));
        let now = bench.progress.read().await.clone();
        assert_eq!((now.status.as_str(), now.reason, now.last_error), ("ready", None, None));
        running.abort();
    }

    /// The same, and a process has begun to download the archive and has ended.
    async fn with_a_begun_archive() -> (Bench, Peer, u64) {
        let (bench, peer, next) = in_doubt_after_a_gap().await;
        // What a connection has brought is written when it ends, and is noted as safe with the write after that. By then
        // the archive must not be whole yet, or the process looks everything up before it is ended here.
        let bit = Trouble::SilentAfter(200_000);
        peer.archive.trouble([Trouble::SilentAfter(1_000_000), bit, bit, bit, bit]);
        let running = bench.start();
        while fetch::notes(&bench.files.dir).iter().all(|note| note.safe < 1_000_000) {
            tokio::time::sleep(Duration::from_millis(1)).await;
        }
        running.abort();
        let _ = running.await;
        peer.archive.troubles.lock().unwrap().clear();
        // The task of the download ends a little later.
        tokio::time::sleep(Duration::from_millis(50)).await;
        (bench, peer, next)
    }

    #[tokio::test]
    async fn after_a_restart_the_archive_for_the_accounts_in_doubt_goes_on() {
        let (bench, peer, _) = with_a_begun_archive().await;
        let before = peer.archive.seen().len();
        let running = bench.start();
        until_nothing_is_in_doubt(&bench).await;
        assert_eq!(lamports(&bench.db), Some(6));
        let seen = peer.archive.seen();
        assert!(seen[before..].iter().all(|request| request.range.is_some()), "{seen:?}");
        running.abort();
    }

    #[tokio::test]
    async fn an_archive_that_an_earlier_process_has_begun_goes_when_nobody_is_in_doubt_any_more() {
        let (mut bench, peer, next) = with_a_begun_archive().await;
        let before = peer.archive.seen().len();
        // It does not go on at once, and before that a layer settles everything.
        bench.times.doubt = Duration::from_secs(3600);
        let running = bench.start();
        bench.is_ready().await;
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert!(bench.files_left() > 0);
        let account = crate::exact::tests::account(0, 7, b"");
        let layer = crate::exact_tests::layer(next, next + 200, &[([0x77; 32], account)]);
        bench.db.apply_layer(layer, false).unwrap();
        let started = Instant::now();
        while bench.files_left() > 0 {
            assert!(started.elapsed() < Duration::from_secs(20), "the archive is still there");
            tokio::time::sleep(Duration::from_millis(1)).await;
        }
        assert_eq!((peer.archive.seen().len(), lamports(&bench.db)), (before, Some(7)));
        running.abort();
    }

    #[tokio::test]
    async fn what_a_layer_settles_in_the_meantime_is_not_looked_up_any_more() {
        let (bench, peer, next) = in_doubt_after_a_gap().await;
        peer.archive.trouble([Trouble::SilentAfter(1_500_000); 6]);
        let bootstrap = bench.bootstrap();
        let running = {
            let bootstrap = Arc::clone(&bootstrap);
            tokio::spawn(async move { bootstrap.run(false).await })
        };
        while peer.archive.sent.load(Ordering::Relaxed) < 1_500_000 {
            tokio::time::sleep(Duration::from_millis(1)).await;
        }
        let account = crate::exact::tests::account(0, 7, b"");
        let layer = crate::exact_tests::layer(next, next + 200, &[([0x77; 32], account)]);
        bench.db.apply_layer(layer, false).unwrap();
        while bench.files_left() > 0 {
            tokio::time::sleep(Duration::from_millis(1)).await;
        }
        let requests = peer.archive.seen().len();
        tokio::time::sleep(Duration::from_millis(200)).await;
        assert_eq!(peer.archive.seen().len(), requests);
        assert!(peer.archive.sent.load(Ordering::Relaxed) < peer.archive.bytes.lock().unwrap().len() as u64);
        assert_eq!((bench.db.exact_slot(), lamports(&bench.db)), (next + 200, Some(7)));
        // Neither the archive nor its peer has done anything wrong.
        assert!(bootstrap.broken.lock().unwrap().is_empty());
        assert!(bootstrap.letdowns.lock().unwrap().is_empty());
        running.abort();
    }

    #[test]
    fn a_full_snapshot_is_read_again_and_again_only_after_longer_and_longer_waits() {
        let now = Footing {
            full: 100,
            carries: true,
            stranded: false,
            base: 200,
            exact: 250,
            connected: 260,
            newest: 260,
            doubts: 3,
        };
        let short = Duration::from_millis(20);
        let mut doubt = Doubt::default();
        for tries in 0..3 {
            let begun = Instant::now();
            while !doubt.is_due(&now, short) {
                std::thread::sleep(Duration::from_millis(1));
            }
            assert!(begun.elapsed() >= short * (1 << tries));
        }
        // Mostly the next layers settle them, and then the time begins again.
        let mut doubt = Doubt::default();
        let long = Duration::from_secs(60);
        assert!(!doubt.is_due(&now, long) && doubt.since.is_some());
        assert!(!doubt.is_due(&Footing { doubts: 0, ..now }, long) && doubt.since.is_none());
        // Layers on another base: that is another full snapshot.
        doubt.tries = 5;
        assert!(!doubt.is_due(&Footing { base: 300, ..now }, long) && doubt.tries == 0);
        // Without a complete state there is nothing to settle.
        assert!(!doubt.is_due(&Footing { stranded: true, ..now }, Duration::ZERO));
    }

    #[tokio::test]
    async fn a_begun_download_that_is_newer_than_the_state_survives_a_restart() {
        let (bench, peer, _) = ready_with_a_newer_peer().await;
        let part = fetch::PartFile::open(&bench.files.dir, &peer.offer()).unwrap();
        drop(part);
        // The load of it ended in the middle.
        let half = bench.db.folder().join("fastload");
        std::fs::create_dir_all(half.join("parts")).unwrap();
        bench.bootstrap().until_ready().await.unwrap();
        assert_eq!((bench.files_left(), half.exists()), (2, false));
        // Once the state is newer it is of no use.
        bench.put_layer(SLOT + 100, SLOT + 25_000, false);
        bench.bootstrap().until_ready().await.unwrap();
        assert_eq!(bench.files_left(), 0);
    }

    #[tokio::test]
    async fn a_finished_load_is_taken_over_without_an_archive() {
        let bench = Bench::with_peers(&[]);
        let folder = bench.finish_load(&small_archive(5));

        assert_eq!(bench.load_one().await.unwrap(), SLOT);
        assert_eq!((bench.db.full_slot(), lamports(&bench.db)), (SLOT, Some(5)));
        assert!(!folder.exists());
        assert_eq!(bench.progress.read().await.accounts_loaded, 21);
    }

    /// `SNAPSHOT_FORCE`: somebody has put a finished load into the folder of a store that is ready and newer, or that
    /// the layers have led away from this very snapshot.
    #[tokio::test]
    async fn a_forced_start_takes_the_finished_load_that_lies_there_whatever_its_slot() {
        for layers_follow in [true, false] {
            let bench = Bench::with_peers(&[]);
            bench.finish_load(&small_archive(5));
            bench.load_one().await.unwrap();
            bench.put_layer(SLOT + if layers_follow { 0 } else { 50 }, SLOT + 100, !layers_follow);
            bench.record_block(SLOT + 101, SLOT + 100);
            bench.db.set_snapshot_ready(SLOT).unwrap();
            assert_eq!(bench.db.covers_all(), layers_follow);

            let folder = bench.finish_load(&small_archive(6));
            let bootstrap = bench.bootstrap();
            let running = tokio::spawn(async move { bootstrap.run(true).await });
            bench.waits_for("no incremental layer lies on the full snapshot at slot 300000500").await;
            assert_eq!((bench.db.exact_slot(), lamports(&bench.db)), (SLOT, Some(6)));
            assert!(!folder.exists());
            running.abort();
        }
    }

    /// Rows that were streamed into a store in use would mix with the ones that are there: a closed account would
    /// stay alive, and a label above the archive would beat it.
    #[tokio::test]
    async fn no_source_touches_the_rows_of_a_store_in_use_before_the_hand_over() {
        let whole = small_archive(5);
        let plain = zstd::stream::decode_all(&whole[..]).unwrap();
        // That it is no good turns out behind the last account.
        let cut = compress_zstd_multiframe(&plain[..plain.len() - 1024]);
        let (in_both, closed, only_in_archive) = ([0x77u8; 32], [0x66u8; 32], [3u8; 32]);

        for source in ["a finished load", "a given file", "an own download", "a peer"] {
            let peer = Peer::start(Archive::new(NAME, Vec::new())).await;
            let folder = tempdir().unwrap();
            let given = folder.path().join(NAME);
            let mut bench = Bench::with_peers(&[]);
            match source {
                "a given file" => bench.files.given = Some(given.clone()),
                "a peer" => bench.cfg.extra_peers = vec![peer.addr.clone()],
                _ => {}
            }
            let row = |slot, lamports| crate::exact::tests::account(slot, lamports, b"");
            let rows = [(in_both, row(SLOT + 50, 1)), (closed, row(SLOT - 50, 2))];
            bench.db.bulk_put_snapshot_batch(&rows).unwrap();

            for (archive, is_good) in [(&cut, false), (&whole, true)] {
                match source {
                    "a finished load" => {
                        let finished = bench.finish_load(&whole);
                        let mut files = std::fs::read_dir(finished).unwrap().map(|f| f.unwrap().path());
                        if !is_good {
                            let part = files.find(|f| f.extension().is_some_and(|e| e == "sst"));
                            std::fs::remove_file(part.unwrap()).unwrap();
                        }
                    }
                    "a given file" => std::fs::write(&given, archive).unwrap(),
                    "an own download" => bench.finish_download(archive.clone()).await,
                    _ => *peer.archive.bytes.lock().unwrap() = Arc::new(archive.clone()),
                }
                let loaded = bench.load_one().await;
                assert_eq!(loaded.is_ok(), is_good, "{source}: {loaded:?}");
                let rows = [in_both, closed, only_in_archive]
                    .map(|key| bench.db.get_account(&key).unwrap().map(|a| a.lamports));
                let expected = if is_good {
                    [Some(5), None, Some(1)]
                } else {
                    [Some(1), Some(2), None]
                };
                assert_eq!(rows, expected, "{source}, good: {is_good}");
            }
        }
    }

    #[tokio::test]
    async fn a_load_does_not_fill_the_disk() {
        let peer = Peer::start(Archive::new(NAME, small_archive(5))).await;
        let mut bench = Bench::with_peers(&[&peer]);
        bench.files.spare = u64::MAX / 2;
        let why = format!("{:#}", bench.load_one().await.unwrap_err());
        assert!(why.contains("GB free, the full snapshot needs"), "{why}");
        assert!(peer.archive.seen().is_empty());
    }

    #[tokio::test]
    async fn a_given_file_is_loaded_while_it_is_still_being_written() {
        let folder = tempdir().unwrap();
        let path = folder.path().join(NAME);
        let mut bench = Bench::with_peers(&[]);
        bench.files.given = Some(path.clone());
        let bytes = small_archive(5);
        let part = folder.path().join(format!("{NAME}.part"));
        std::fs::write(&part, &bytes[..bytes.len() / 2]).unwrap();

        let bootstrap = bench.bootstrap();
        let footing = Footing::of(&bench.db);
        let loading = tokio::spawn(async move { bootstrap.load_one(footing, true).await });
        tokio::time::sleep(Duration::from_millis(200)).await;
        assert!(!loading.is_finished());
        assert!(bench.active.load(Ordering::Acquire));
        let mut out = std::fs::OpenOptions::new().append(true).open(&part).unwrap();
        out.write_all(&bytes[bytes.len() / 2..]).unwrap();
        std::fs::rename(&part, &path).unwrap();

        assert_eq!(loading.await.unwrap().unwrap(), SLOT);
        assert_eq!(lamports(&bench.db), Some(5));
        // It belongs to somebody else and stays.
        assert!(std::fs::read(&path).unwrap() == bytes);
    }

    #[tokio::test]
    async fn a_given_file_that_is_no_good_does_not_stop_the_search() {
        let folder = tempdir().unwrap();
        let path = folder.path().join(NAME);
        std::fs::write(&path, b"this is no archive at all").unwrap();
        let peer = Peer::start(Archive::new(NAME, small_archive(5))).await;
        let mut bench = Bench::with_peers(&[&peer]);
        // The same name: that the given file is broken says nothing about the one of the peer.
        bench.files.given = Some(path.clone());
        assert_eq!(bench.load_one().await.unwrap(), SLOT);
        assert_eq!(lamports(&bench.db), Some(5));
        assert_eq!(std::fs::read(&path).unwrap(), b"this is no archive at all");
    }

    #[tokio::test]
    async fn an_archive_without_an_end_is_loaded_twice_but_downloaded_once() {
        let whole = zstd::stream::decode_all(&small_archive(5)[..]).unwrap();
        // Without the two empty blocks at the end. The download itself is as long as announced.
        let cut = compress_zstd_multiframe(&whole[..whole.len() - 1024]);
        let peer = Peer::start(Archive::new(NAME, cut)).await;
        let bench = Bench::with_peers(&[&peer]);
        let bootstrap = bench.bootstrap();

        let footing = Footing::of(&bench.db);
        let why = format!("{:#}", bootstrap.load_one(footing, true).await.unwrap_err());
        assert!(why.contains("without its end marker"), "{why}");
        assert_eq!(bench.db.full_slot(), 0);
        assert_eq!(peer.archive.seen().len(), 1);
        assert_eq!(bench.files_left(), 0);

        // It is not tried again and again.
        let why = format!("{:#}", bootstrap.load_one(footing, false).await.unwrap_err());
        assert!(why.contains("can be used"), "{why}");
        assert_eq!(peer.archive.seen().len(), 1);
    }

    #[tokio::test]
    async fn without_a_peer_the_service_lives_on_and_tries_again() {
        let peer = Peer::start(Archive::new("nothing-yet", small_archive(5))).await;
        *peer.archive.points_to.lock().unwrap() = Some(format!("/{NAME}"));
        let bench = Bench::with_peers(&[&peer]);
        let running = bench.start();

        let now = bench.waits_for("no peer offers a full snapshot").await;
        assert_eq!(now.status, "waiting");
        assert!(!bench.active.load(Ordering::Acquire));
        let requests = peer.archive.requests.load(Ordering::Relaxed);
        tokio::time::sleep(Duration::from_millis(300)).await;
        assert!(peer.archive.requests.load(Ordering::Relaxed) > requests);
        assert!(!running.is_finished());

        // A second start does not run beside the first one.
        bench.start().await.unwrap().unwrap();
        assert!(!running.is_finished());

        *peer.archive.name.lock().unwrap() = NAME.to_string();
        bench.waits_for("no incremental layer lies on").await;
        assert_eq!(peer.archive.seen().len(), 1);
        bench.put_layer(SLOT, SLOT + 1, false);
        bench.record_block(SLOT + 2, SLOT + 1);
        bench.is_ready().await;
        running.abort();
    }

    #[tokio::test]
    async fn a_finished_download_is_loaded_after_a_restart_without_a_peer() {
        let bench = Bench::with_peers(&[]);
        bench.finish_download(small_archive(5)).await;

        assert_eq!(bench.load_one().await.unwrap(), SLOT);
        assert_eq!(lamports(&bench.db), Some(5));
        assert_eq!(bench.files_left(), 0);
    }

    /// A service that has just started gets the newest layer within seconds, long before its full snapshot.
    #[tokio::test]
    async fn what_is_on_the_disk_is_loaded_even_if_the_layers_begin_above_it() {
        for source in ["a finished load", "a given file", "an own download"] {
            let folder = tempdir().unwrap();
            let given = folder.path().join(NAME);
            let mut bench = Bench::with_peers(&[]);
            bench.put_layer(SLOT + 25_000, SLOT + 25_100, false);
            let prepare = async |bench: &mut Bench| match source {
                "a finished load" => _ = bench.finish_load(&small_archive(5)),
                "an own download" => bench.finish_download(small_archive(5)).await,
                _ => {
                    std::fs::write(&given, small_archive(5)).unwrap();
                    bench.files.given = Some(given.clone());
                }
            };
            prepare(&mut bench).await;
            assert_eq!(bench.load_one().await.unwrap(), SLOT, "{source}");
            assert_eq!((bench.db.exact_slot(), lamports(&bench.db)), (SLOT, Some(5)), "{source}");

            // But not once more, if the layers did not find the way from there.
            bench.put_layer(SLOT + 50_000, SLOT + 50_100, true);
            prepare(&mut bench).await;
            let once_more = bench.bootstrap().load_one(Footing::of(&bench.db), true).await;
            assert!(once_more.is_err(), "{source}");
            assert_eq!(bench.db.exact_slot(), SLOT + 50_100, "{source}");
        }
    }

    #[tokio::test]
    async fn an_older_archive_of_a_peer_is_loaded_if_the_peer_still_makes_layers_for_it() {
        let peer = Peer::start(Archive::new(NAME, small_archive(5))).await;
        let bench = Bench::with_peers(&[&peer]);
        bench.put_layer(SLOT + 25_000, SLOT + 25_100, false);
        let why = format!("{:#}", bench.load_one().await.unwrap_err());
        assert!(why.contains("the newest layers begin at slot 300025500"), "{why}");

        peer.archive.has_layer(&format!("incremental-snapshot-{}-{}-Hash.tar.zst", SLOT - 9, SLOT + 25_200), b"");
        assert!(bench.load_one().await.is_err());
        assert!(peer.archive.seen().is_empty());

        peer.archive.has_layer(&format!("incremental-snapshot-{SLOT}-{}-Hash.tar.zst", SLOT + 25_200), b"");
        assert_eq!(bench.load_one().await.unwrap(), SLOT);
    }

    #[tokio::test]
    async fn a_begun_download_goes_on_although_the_peer_has_a_newer_archive() {
        let peer = Peer::start(Archive::new(NAME, small_archive(5))).await;
        let bench = Bench::with_peers(&[&peer]);
        // What a process leaves that ended in the middle of a download.
        let begin = || {
            let (dir, offer) = (&bench.files.dir, peer.offer());
            let note = fetch::Note {
                name: offer.name,
                url: offer.url,
                etag: offer.etag,
                total: offer.total,
                safe: 1_000_000,
            };
            std::fs::create_dir_all(dir).unwrap();
            let bytes = Arc::clone(&peer.archive.bytes.lock().unwrap());
            std::fs::write(dir.join(format!("{NAME}.part")), &bytes[..1_000_000]).unwrap();
            let note = serde_json::to_vec(&note).unwrap();
            std::fs::write(dir.join(format!("{NAME}.json")), note).unwrap();
        };
        begin();
        let newer = format!("snapshot-{}-Hash.tar.zst", SLOT + 25_000);
        peer.archive.has_file(&newer, &small_archive_of(SLOT + 25_000, 6));
        *peer.archive.points_to.lock().unwrap() = Some(format!("/{newer}"));

        assert_eq!(bench.load_one().await.unwrap(), SLOT);
        let ranges: Vec<_> = peer.archive.seen().into_iter().map(|get| get.range).collect();
        assert_eq!(ranges.len(), 1);
        assert!(ranges[0].is_some());

        // Under the same name lies something else now.
        begin();
        *peer.archive.etag.lock().unwrap() = Some("\"two\"".into());
        assert_eq!(bench.load_one().await.unwrap(), SLOT + 25_000);
        assert_eq!((lamports(&bench.db), bench.files_left()), (Some(6), 0));
    }

    /// Both loops, as in the service: `heal.rs` brings the layers, and this one the full snapshot below them.
    #[tokio::test]
    async fn the_full_snapshot_and_the_layers_find_each_other() {
        let hash = bs58::encode([9u8; 32]).into_string();
        let (old, new, tip) = (SLOT, SLOT + 25_000, SLOT + 25_300);
        let layer_name = |base: u64, slot: u64| format!("incremental-snapshot-{base}-{slot}-{hash}.tar.zst");
        let layer = |slot: u64, accounts: &[([u8; 32], u64)]| {
            let of = |(key, lamports): &([u8; 32], u64)| {
                encode_appendvec_record(1, key, *lamports, 0, &[0x99u8; 32], false, &[0u8; 32], b"")
            };
            let accounts = accounts.iter().flat_map(of).collect();
            compress_zstd_multiframe(&build_synthetic_snapshot_tar(
                slot,
                &[(&format!("accounts/{slot}.0"), accounts)],
            ))
        };
        // The peer is one full snapshot further than the load that lies in the folder of the store.
        let archive = Archive::new(&format!("snapshot-{new}-{hash}.tar.zst"), small_archive_of(new, 6));
        let peer = Peer::start(archive).await;
        peer.archive.has_file(&layer_name(old, new), &layer(new, &[([0x77; 32], 7), ([3; 32], 0)]));
        peer.archive.has_layer(&layer_name(new, tip), &layer(tip, &[([4; 32], 9)]));
        let bench = Bench::with_peers(&[&peer]);
        bench.finish_load(&small_archive(5));
        bench.record_block(tip + 1, tip);

        let config = crate::heal::HealConfig {
            dir: bench.files.dir.with_file_name("layers"),
            pause: Duration::from_secs(1),
            peers: bench.cfg.extra_peers.clone(),
            node_url: String::new(),
        };
        let hub = Arc::new(crate::events::SubscriptionHub::new());
        let healing = tokio::spawn(crate::heal::run(Arc::clone(&bench.db), hub, config));
        let running = bench.start();
        bench.is_ready().await;

        assert_eq!((bench.db.full_slot(), bench.db.exact_slot()), (old, tip));
        let rows = [[5; 32], [0x77; 32], [3; 32], [4; 32]]
            .map(|key| bench.db.read_exact(&[key]).unwrap().accounts.remove(0));
        let lamports = rows.each_ref().map(|a| a.row.as_ref().map_or(0, |row| row.lamports));
        assert_eq!(lamports, [1, 7, 0, 9]);
        // The full archive of the peer was not needed.
        assert!(peer.archive.seen().is_empty());
        healing.abort();
        running.abort();
    }

    #[tokio::test]
    async fn redirects_are_followed_twice_but_only_on_the_same_host() {
        let bench = Bench::with_peers(&[]);
        let client = bench.bootstrap().probe_client.clone();
        let real = Peer::start(Archive::new(NAME, small_archive(5))).await;
        let front = Peer::start(Archive::new("unused", Vec::new())).await;
        let ask = |addr: String| {
            let client = client.clone();
            let peer = RawPeer {
                base_url: format!("http://{addr}"),
                rtt_ms: 0.0,
                is_explicit: true,
            };
            async move { probe_peer_head(&client, &peer).await }
        };

        *front.archive.points_to.lock().unwrap() =
            Some(format!("http://{}/snapshot.tar.bz2", real.addr));
        let found = ask(front.addr.clone()).await.unwrap();
        assert_eq!(found.final_url, format!("http://{}/{NAME}", real.addr));
        assert_eq!((found.name.as_str(), found.snapshot_slot), (NAME, SLOT));
        assert_eq!(found.etag.as_deref(), Some("\"one\""));

        let elsewhere = Peer::start_on("127.0.0.2", Archive::new(NAME, small_archive(5))).await;
        *front.archive.points_to.lock().unwrap() =
            Some(format!("http://{}/snapshot.tar.bz2", elsewhere.addr));
        assert!(ask(front.addr.clone()).await.is_none());
        assert_eq!(elsewhere.archive.requests.load(Ordering::Relaxed), 0);
    }

    #[tokio::test]
    async fn strangers_from_gossip_need_a_second_host_with_the_same_name() {
        let bytes = small_archive(5);
        let one = Peer::start_on("127.0.0.2", Archive::new(NAME, bytes.clone())).await;
        let two = Peer::start_on("127.0.0.3", Archive::new(NAME, bytes.clone())).await;
        let liar_name = "snapshot-300000900-Alone.tar.zst";
        let liar = Peer::start_on("127.0.0.4", Archive::new(liar_name, bytes.clone())).await;
        let gossip = serde_json::json!({"at": 1, "nodes": [
            {"pubkey": "a", "rpc": one.addr},
            {"pubkey": "b", "rpc": two.addr},
            {"pubkey": "c", "rpc": liar.addr},
            {"pubkey": "d", "rpc": null},
        ]});
        let app = Router::new().route(
            "/internal/cluster-nodes",
            get(move || async move { axum::Json(gossip) }),
        );
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let node = format!("http://{}", listener.local_addr().unwrap());
        let server = AbortOnDrop::new(tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        }));

        let mut bench = Bench::with_peers(&[]);
        bench.cfg.node_url = node;
        bench.record_block(SLOT + 1_000, SLOT + 999);
        let mut found: Vec<String> = bench
            .bootstrap()
            .offers_to_load(0, 0)
            .await
            .unwrap()
            .into_iter()
            .map(|offer| offer.peer)
            .collect();
        found.sort();
        assert_eq!(found, [one.addr.clone(), two.addr.clone()]);

        // A configured peer goes first, until it has let us down.
        let own = Peer::start(Archive::new(NAME, bytes)).await;
        bench.cfg.extra_peers.push(own.addr.clone());
        let bootstrap = bench.bootstrap();
        assert_eq!(bootstrap.offers_to_load(0, 0).await.unwrap()[0].peer, own.addr);
        bootstrap.letdowns.lock().unwrap().insert(own.addr.clone(), 1);
        let offers = bootstrap.offers_to_load(0, 0).await.unwrap();
        assert_eq!(offers.last().unwrap().peer, own.addr);
        drop(server);
    }

    #[tokio::test]
    async fn a_made_up_snapshot_does_not_count_however_many_hosts_name_it() {
        // Three hosts in the gossip of mainnet had the same one: far ahead of the chain, and much too small.
        let mut peers = Vec::new();
        for (name, archive, hosts) in [
            ("snapshot-300306500-Ahead.tar.zst", small_archive(5), 2..=4),
            ("snapshot-300000900-Small.tar.zst", vec![7; 5_000], 5..=7),
            (NAME, small_archive(5), 8..=14),
        ] {
            for host in hosts {
                let host = format!("127.0.0.{host}");
                peers.push(Peer::start_on(&host, Archive::new(name, archive.clone())).await);
            }
        }
        let node = |(i, peer): (usize, &Peer)| serde_json::json!({"pubkey": i.to_string(), "rpc": peer.addr});
        let nodes: Vec<_> = peers.iter().enumerate().map(node).collect();
        let app = Router::new().route(
            "/internal/cluster-nodes",
            get(move || async move { axum::Json(serde_json::json!({"at": 1, "nodes": nodes})) }),
        );
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let node = format!("http://{}", listener.local_addr().unwrap());
        let _server = AbortOnDrop::new(tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        }));

        let mut bench = Bench::with_peers(&[]);
        bench.cfg.node_url = node;
        // Before the first block nobody can say which of them is right.
        assert!(bench.bootstrap().offers_to_load(0, 0).await.is_err());
        bench.record_block(SLOT + 1_000, SLOT + 999);
        let offers = bench.bootstrap().offers_to_load(0, 0).await.unwrap();
        assert!(!offers.is_empty() && offers.iter().all(|offer| offer.name == NAME), "{offers:?}");

        // Nor does one that is far ahead count if its peer was configured.
        bench.cfg = SnapshotConfig { node_url: String::new(), extra_peers: vec![peers[0].addr.clone()], ..bench.cfg };
        assert!(bench.bootstrap().offers_to_load(0, 0).await.is_err());
        bench.record_block(300_306_500, 300_306_499);
        assert_eq!(bench.bootstrap().offers_to_load(0, 0).await.unwrap().len(), 1);
    }

    #[tokio::test]
    async fn a_peer_that_let_us_down_does_not_hide_older_archives() {
        let newest = "snapshot-300100500-Hash.tar.zst";
        let new = Peer::start(Archive::new(newest, small_archive(5))).await;
        let old = Peer::start(Archive::new(NAME, small_archive(5))).await;
        let bootstrap = Bench::with_peers(&[&new, &old]).bootstrap();
        let peers = |offers: Vec<Offer>| -> Vec<String> {
            offers.into_iter().map(|offer| offer.peer).collect()
        };
        let offers = bootstrap.offers_to_load(0, 0).await.unwrap();
        assert_eq!(peers(offers), [new.addr.clone()]);
        bootstrap.letdowns.lock().unwrap().insert(new.addr.clone(), 1);
        let offers = bootstrap.offers_to_load(0, 0).await.unwrap();
        assert_eq!(peers(offers), [old.addr.clone(), new.addr.clone()]);
    }

    /// Passes everything on to `to`, but cuts each connection after `limit` bytes.
    async fn cutting_proxy(to: String, limit: u64) -> String {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap().to_string();
        tokio::spawn(async move {
            while let Ok((mut client, _)) = listener.accept().await {
                let mut server = tokio::net::TcpStream::connect(&to).await.unwrap();
                tokio::spawn(async move {
                    let (mut asks, mut gets) = client.split();
                    let (answers, mut requests) = server.split();
                    let mut answers = tokio::io::AsyncReadExt::take(answers, limit);
                    tokio::select! {
                        _ = tokio::io::copy(&mut asks, &mut requests) => {}
                        _ = tokio::io::copy(&mut answers, &mut gets) => {}
                    }
                });
            }
        });
        addr
    }

    /// Finds real peers as the service does (`NODE_URL`, `SNAPSHOT_PEERS` or `SNAPSHOT_URL`), downloads 2 GB of the best
    /// archive with a break every 300 MB and a restart in the middle, and compares them with `SNAPSHOT_COPY`.
    #[tokio::test]
    #[ignore = "needs real snapshot peers"]
    async fn a_real_archive_goes_on_after_breaks_and_a_restart() {
        const PART: u64 = 1 << 30;
        let mut bench = Bench::with_peers(&[]);
        bench.cfg = SnapshotConfig::from_env(std::env::var("NODE_URL").unwrap_or_default());
        let offers = bench.bootstrap().offers_to_load(0, 0).await.unwrap();
        for offer in &offers {
            println!("{} {} {} {:?}", offer.peer, offer.name, offer.total, offer.etag);
        }
        let mut offer = offers[0].clone();
        let mut url = Url::parse(&offer.url).unwrap();
        let peer = format!("{}:{}", url.host_str().unwrap(), url.port_or_known_default().unwrap());
        let proxy = cutting_proxy(peer, 300 << 20).await;
        url.set_ip_host("127.0.0.1".parse().unwrap()).unwrap();
        url.set_port(proxy.rsplit(':').next().unwrap().parse().ok()).unwrap();
        offer.url = url.to_string();

        let download = Arc::new(fetch::Download {
            client: Client::new(),
            patience: fetch::Patience {
                sync_every: 64 << 20,
                ..fetch::Patience::default()
            },
            pace: None,
        });
        for until in [PART, 2 * PART] {
            let part = fetch::PartFile::open(&bench.files.dir, &offer).unwrap();
            let (begun_at, file) = (part.written(), Arc::clone(part.file()));
            assert!(begun_at + (512 << 20) > until - PART, "it began again at {begun_at}");
            let (reporter, growth) = Growth::start();
            let started = Instant::now();
            let (download, offer) = (Arc::clone(&download), offer.clone());
            let running = AbortOnDrop::new(tokio::spawn(async move {
                let nobody = || async { Vec::new() };
                if let Err(e) = download.run(offer, part, &reporter, nobody).await {
                    reporter.lose(format!("{e:#}"));
                }
            }));
            while growth.written() < until {
                assert_eq!(growth.lost(), None);
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
            running.abort_and_wait().await;
            let mb = (growth.written() - begun_at) as f64 / 1e6;
            println!("from {begun_at} to {}: {:.0} MB/s", growth.written(), mb / started.elapsed().as_secs_f64());

            if let Ok(copy) = std::env::var("SNAPSHOT_COPY") {
                let mut copy = File::open(copy).unwrap().take(until);
                let mut ours = GrowingFile::new(&file, &growth).unwrap().take(until);
                let (mut a, mut b) = (vec![0; 1 << 20], vec![0; 1 << 20]);
                for at in 0..until >> 20 {
                    copy.read_exact(&mut a).unwrap();
                    ours.read_exact(&mut b).unwrap();
                    assert!(a == b, "other bytes in MB {at}");
                }
                println!("the first {until} bytes are the same as in the copy");
            }
        }
    }
}
