//! Brings a snapshot archive onto the disk and lets it be read while it still grows.
//!
//! A full snapshot has more than 130 GB, so a connection that breaks must not cost what has already come. The
//! archive is written to `<name>.part`, and after a break the download goes on at the byte where it stopped:
//!
//! * `Range` asks for the rest. `If-Range` with the etag of this peer makes sure that its file is still the same.
//! * The request begins a little before the end of what is there. The bytes of this seam must be the ones on the disk.
//! * A peer that does not know `Range` sends everything again. What is already there is compared and dropped.
//! * Under the same name two peers usually have different files: the name tells the slot and the hash of the accounts,
//!   not how they are packed. So another peer may only go on if its file has the same length and the same bytes.
//!
//! Next to the file lies a note (`<name>.json`) with what a restart of the process needs to go on. A file without a
//! note was not written by this service and is never touched.

use crate::db::fastload::ArchiveFile;
use anyhow::{bail, ensure, Context, Result};
use bytes::Bytes;
use futures_util::StreamExt;
use reqwest::header::{HeaderMap, CONTENT_LENGTH, CONTENT_RANGE, ETAG, IF_RANGE, RANGE};
use reqwest::{Client, StatusCode};
use serde::{Deserialize, Serialize};
use std::ffi::CString;
use std::fs::{self, File, OpenOptions};
use std::future::Future;
use std::io::{self, Read};
use std::mem::MaybeUninit;
use std::os::fd::AsRawFd;
use std::os::unix::ffi::OsStrExt;
use std::os::unix::fs::FileExt;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Condvar, Mutex, MutexGuard};
use std::time::{Duration, Instant};
use tokio::task::{spawn_blocking, JoinHandle};
use tokio::time::{sleep, timeout};
use tracing::{info, warn};

/// So much in front of the end of the file is asked for again and compared.
const SEAM: u64 = 64 << 10;
/// Size of one write.
const PIECE: usize = 4 << 20;
/// Before another peer goes on, its file is compared at so many places ...
const SAMPLES: u64 = 8;
/// ... of this size.
const SAMPLE_BYTES: u64 = 64 << 10;

/// How long a download puts up with a peer. Tests use shorter times.
#[derive(Debug, Clone)]
pub(super) struct Patience {
    /// A connection that brings nothing for so long counts as broken.
    pub stall: Duration,
    /// So does one that brings less than `least` bytes in this time ...
    pub window: Duration,
    /// ... because the layers of the peers would be on a newer snapshot long before the archive is here.
    pub least: u64,
    /// Wait after the first break. It doubles with every further one in a row ...
    pub first_wait: Duration,
    /// ... up to this.
    pub longest_wait: Duration,
    /// A connection that has brought so much was a good one: the breaks are counted from the beginning again.
    pub progress: u64,
    /// After so many breaks in a row other peers are asked for the same file ...
    pub ask_others_after: u32,
    /// ... and after so many the archive is given up.
    pub give_up_after: u32,
    /// After so many new bytes they are forced to the disk and noted.
    pub sync_every: u64,
}

impl Default for Patience {
    fn default() -> Self {
        Self {
            stall: Duration::from_secs(10),
            window: Duration::from_secs(60),
            least: 256 << 20,
            first_wait: Duration::from_millis(500),
            longest_wait: Duration::from_secs(60),
            progress: 16 << 20,
            ask_others_after: 6,
            give_up_after: 20,
            sync_every: 1 << 30,
        }
    }
}

impl Patience {
    fn wait(&self, breaks: u32) -> Duration {
        self.first_wait
            .saturating_mul(1 << breaks.saturating_sub(1).min(16))
            .min(self.longest_wait)
    }
}

// ============================================================================
// A file that grows
// ============================================================================

/// How far a file has come. Its [`Reporter`] tells, and those who read the file wait for it.
#[derive(Default)]
pub(super) struct Growth {
    now: Mutex<Extent>,
    changed: Condvar,
}

#[derive(Default)]
struct Extent {
    written: u64,
    /// The file has its full length.
    whole: bool,
    /// Why no more will come.
    lost: Option<String>,
}

impl Growth {
    /// The one who writes or watches the file gets the reporter.
    pub(super) fn start() -> (Reporter, Arc<Self>) {
        let growth = Arc::new(Self::default());
        (Reporter(Arc::clone(&growth)), growth)
    }

    fn now(&self) -> MutexGuard<'_, Extent> {
        self.now.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    pub(super) fn written(&self) -> u64 {
        self.now().written
    }

    pub(super) fn is_whole(&self) -> bool {
        self.now().whole
    }

    /// Why no more will come, if that is so.
    pub(super) fn lost(&self) -> Option<String> {
        self.now().lost.clone()
    }

    /// Waits until the file goes on behind `at` and returns how far. `at` itself means that the archive ends there.
    fn wait_behind(&self, at: u64) -> io::Result<u64> {
        let mut now = self.now();
        loop {
            if now.written > at {
                return Ok(now.written);
            }
            if now.whole {
                return Ok(at);
            }
            if let Some(why) = &now.lost {
                return Err(io::Error::other(why.clone()));
            }
            now = self
                .changed
                .wait(now)
                .unwrap_or_else(|poisoned| poisoned.into_inner());
        }
    }
}

/// Tells how far a file has come. When it is dropped before the end, the readers get an error: they must neither
/// wait for ever nor take the break for the end of the archive.
pub(super) struct Reporter(Arc<Growth>);

impl Reporter {
    pub(super) fn grew_to(&self, written: u64) {
        self.0.now().written = written;
        self.0.changed.notify_all();
    }

    pub(super) fn finish(&self) {
        self.0.now().whole = true;
        self.0.changed.notify_all();
    }

    pub(super) fn lose(&self, why: impl Into<String>) {
        let mut now = self.0.now();
        if !now.whole && now.lost.is_none() {
            now.lost = Some(why.into());
        }
        drop(now);
        self.0.changed.notify_all();
    }
}

impl Drop for Reporter {
    fn drop(&mut self) {
        self.lose("nobody writes the file any more");
    }
}

/// Reads an archive from its beginning while it grows. `Ok(0)` means that it was read to its end.
pub(super) struct GrowingFile {
    file: ArchiveFile,
    growth: Arc<Growth>,
    at: u64,
    until: u64,
}

impl GrowingFile {
    pub(super) fn new(file: &File, growth: &Arc<Growth>) -> io::Result<Self> {
        Ok(Self {
            file: ArchiveFile::of(file)?,
            growth: Arc::clone(growth),
            at: 0,
            until: 0,
        })
    }
}

impl Read for GrowingFile {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        if buf.is_empty() {
            return Ok(0);
        }
        if self.at == self.until {
            self.until = self.growth.wait_behind(self.at)?;
            if self.at == self.until {
                return Ok(0);
            }
        }
        let n = self.file.read_before(buf, self.until)?;
        if n == 0 {
            return Err(io::Error::new(
                io::ErrorKind::UnexpectedEof,
                format!("the archive has become shorter than {} bytes", self.until),
            ));
        }
        self.at += n as u64;
        Ok(n)
    }
}

/// Keeps a download from taking the whole line.
struct Pace {
    per_second: u64,
    from: Instant,
    at: u64,
}

impl Pace {
    /// How long to wait at this place of the file. What was not used for more than a second is not made up for:
    /// after a slow time the peer would have the whole line for minutes.
    fn ahead(&mut self, now: Instant, at: u64) -> Duration {
        let due = self.from + Duration::from_secs_f64((at - self.at) as f64 / self.per_second as f64);
        if now.saturating_duration_since(due) > Duration::from_secs(1) {
            (self.from, self.at) = (now, at);
        }
        due.saturating_duration_since(now)
    }
}

/// Tells the system what becomes of a part of the file. It is only a hint, so nobody asks whether it worked.
fn advise(file: &File, at: u64, len: u64, advice: libc::c_int) {
    // SAFETY: the call takes nothing but numbers.
    unsafe {
        libc::posix_fadvise(file.as_raw_fd(), at as libc::off_t, len as libc::off_t, advice);
    }
}

/// Whether the file has `bytes` at this place.
fn has_at(file: &File, bytes: &[u8], at: u64) -> io::Result<bool> {
    let mut here = vec![0u8; bytes.len()];
    // Where the disk has no read-ahead, the pages would come one by one.
    advise(file, at, bytes.len() as u64, libc::POSIX_FADV_WILLNEED);
    match file.read_exact_at(&mut here, at) {
        Ok(()) => Ok(here == bytes),
        Err(e) if e.kind() == io::ErrorKind::UnexpectedEof => Ok(false),
        Err(e) => Err(e),
    }
}

// ============================================================================
// The file of a download
// ============================================================================

/// The archive of one peer.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct Offer {
    pub peer: String,
    pub url: String,
    /// `snapshot-<slot>-<hash>.tar.zst`
    pub name: String,
    pub total: u64,
    pub etag: Option<String>,
}

/// What must be known to go on with a file after a restart.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub(super) struct Note {
    pub name: String,
    pub url: String,
    pub etag: Option<String>,
    pub total: u64,
    /// So much of the file is on the disk for sure.
    pub safe: u64,
}

impl Note {
    fn path(dir: &Path, name: &str) -> PathBuf {
        dir.join(format!("{name}.json"))
    }

    fn write(&self, dir: &Path) -> Result<()> {
        let path = Self::path(dir, &self.name);
        let fresh = path.with_extension("json.new");
        fs::write(&fresh, serde_json::to_vec(self)?)
            .and_then(|()| fs::rename(&fresh, &path))
            .with_context(|| format!("failed to write {}", path.display()))
    }

    /// The archive is there from the first to the last byte.
    pub(super) fn is_whole(&self, dir: &Path) -> bool {
        self.safe == self.total
            && fs::metadata(dir.join(&self.name)).is_ok_and(|file| file.len() == self.total)
    }
}

/// The archives that this service has begun or finished to download into `dir`.
pub(super) fn notes(dir: &Path) -> Vec<Note> {
    let Ok(entries) = fs::read_dir(dir) else {
        return Vec::new();
    };
    entries
        .flatten()
        .filter(|entry| entry.path().extension().is_some_and(|ext| ext == "json"))
        .filter_map(|entry| serde_json::from_slice::<Note>(&fs::read(entry.path()).ok()?).ok())
        .filter(|note| Note::path(dir, &note.name).is_file())
        .collect()
}

/// Deletes a download of this service. The note goes last: as long as it is there, the file is known to be ours.
pub(super) fn remove(dir: &Path, name: &str) {
    if !Note::path(dir, name).is_file() {
        return;
    }
    for path in [dir.join(name), part_path(&dir.join(name)), Note::path(dir, name)] {
        match fs::remove_file(&path) {
            Err(e) if e.kind() != io::ErrorKind::NotFound => {
                warn!(file = %path.display(), error = %e, "failed to delete a snapshot archive");
            }
            _ => {}
        }
    }
}

fn part_path(path: &Path) -> PathBuf {
    let mut name = path.as_os_str().to_owned();
    name.push(".part");
    PathBuf::from(name)
}

/// The file that a download writes, with what an earlier one has left in it.
pub(super) struct PartFile {
    dir: PathBuf,
    file: Arc<File>,
    note: Note,
    /// So much is written.
    at: u64,
    sync: Option<JoinHandle<io::Result<u64>>>,
}

impl PartFile {
    pub(super) fn open(dir: &Path, offer: &Offer) -> Result<Self> {
        fs::create_dir_all(dir).with_context(|| format!("failed to create {}", dir.display()))?;
        let before = notes(dir)
            .into_iter()
            .find(|note| note.name == offer.name);
        let path = dir.join(&offer.name);
        ensure!(
            before.is_some() || !path.exists(),
            "{} is in the way, it was not written by this service",
            path.display()
        );
        let part = part_path(&path);
        let file = OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .open(&part)
            .with_context(|| format!("failed to open {}", part.display()))?;
        // Only what was forced to the disk counts. The rest may have been lost with the machine.
        let at = match before {
            Some(note) if note.total == offer.total => note.safe.min(file.metadata()?.len()),
            _ => 0,
        };
        file.set_len(at)?;
        let note = Note {
            name: offer.name.clone(),
            url: offer.url.clone(),
            etag: offer.etag.clone(),
            total: offer.total,
            safe: at,
        };
        note.write(dir)?;
        Ok(Self {
            dir: dir.to_path_buf(),
            file: Arc::new(file),
            note,
            at,
            sync: None,
        })
    }

    pub(super) fn file(&self) -> &Arc<File> {
        &self.file
    }

    pub(super) fn written(&self) -> u64 {
        self.at
    }

    async fn write(&mut self, bytes: Vec<u8>, sync_every: u64) -> Result<()> {
        let (file, at, len) = (Arc::clone(&self.file), self.at, bytes.len() as u64);
        spawn_blocking(move || file.write_all_at(&bytes, at))
            .await?
            .with_context(|| format!("failed to write {} to the disk", self.note.name))?;
        self.at += len;

        if let Some(done) = self.sync.take_if(|sync| sync.is_finished()) {
            self.note.safe = done.await?.context("failed to force an archive to the disk")?;
            self.note.write(&self.dir)?;
        }
        if self.sync.is_none() && self.at - self.note.safe >= sync_every {
            let (file, at) = (Arc::clone(&self.file), self.at);
            self.sync = Some(spawn_blocking(move || {
                file.sync_data()?;
                // The loader reads past the page cache, so the memory is better used for the store.
                advise(&file, 0, at, libc::POSIX_FADV_DONTNEED);
                Ok(at)
            }));
        }
        Ok(())
    }

    async fn has(&self, bytes: Bytes, at: u64) -> Result<bool> {
        let file = Arc::clone(&self.file);
        Ok(spawn_blocking(move || has_at(&file, &bytes, at)).await??)
    }

    /// Gives the whole file its final name.
    async fn finish(mut self) -> Result<()> {
        if let Some(sync) = self.sync.take() {
            let _ = sync.await;
        }
        spawn_blocking(move || {
            self.file.sync_all()?;
            let len = self.file.metadata()?.len();
            ensure!(
                len == self.note.total,
                "{} has {len} bytes, not {}",
                self.note.name,
                self.note.total
            );
            let path = self.dir.join(&self.note.name);
            fs::rename(part_path(&path), &path)
                .with_context(|| format!("failed to rename {}", path.display()))?;
            self.note.safe = self.note.total;
            self.note.write(&self.dir)
        })
        .await?
    }
}

// ============================================================================
// The download
// ============================================================================

enum Step {
    Whole,
    /// The connection is broken. The peer may still have the file.
    Broke(String),
    /// The connection is too slow. That it has brought something does not make it a good one.
    Slow(String),
    /// The peer no longer has the file, or it has another one.
    Gone(String),
}

pub(super) struct Download {
    pub client: Client,
    pub patience: Patience,
    /// Bytes per second at most, if the download must leave room on the line for everything else.
    pub pace: Option<u64>,
}

impl Download {
    /// Writes the archive of `offer` into `part`, no matter how often the connection breaks. `ask_others` finds the
    /// archives that peers have right now.
    pub(super) async fn run<F, Fut>(
        &self,
        mut offer: Offer,
        mut part: PartFile,
        out: &Reporter,
        ask_others: F,
    ) -> Result<()>
    where
        F: Fn() -> Fut,
        Fut: Future<Output = Vec<Offer>>,
    {
        out.grew_to(part.at);
        let mut breaks = 0;
        loop {
            let before = part.at;
            let step = self.go_on(&offer, &mut part, out).await?;
            let is_slow = matches!(step, Step::Slow(_));
            if part.at - before >= self.patience.progress && !is_slow {
                breaks = 0;
            }
            breaks += 1;
            let (why, gone) = match step {
                Step::Whole => {
                    part.finish().await?;
                    out.finish();
                    return Ok(());
                }
                Step::Broke(why) | Step::Slow(why) => (why, false),
                Step::Gone(why) => (why, true),
            };
            warn!(
                peer = %offer.peer,
                at = part.at,
                total = offer.total,
                breaks,
                "the snapshot download was interrupted: {why}"
            );
            if breaks >= self.patience.give_up_after {
                bail!("{}: {why}, {breaks} times in a row", offer.peer);
            }
            if gone || breaks >= self.patience.ask_others_after {
                match self.same_file_elsewhere(&offer, &part, ask_others().await).await {
                    Some(other) => {
                        info!(peer = %other.peer, at = part.at, "another peer has the same file, the download goes on there");
                        part.note.url.clone_from(&other.url);
                        part.note.etag.clone_from(&other.etag);
                        part.note.write(&part.dir)?;
                        offer = other;
                        continue;
                    }
                    None if gone => {
                        // Nobody can complete it.
                        remove(&part.dir, &offer.name);
                        bail!("{}: {why}, and no other peer has the same file", offer.peer);
                    }
                    None => {}
                }
            }
            sleep(self.patience.wait(breaks)).await;
        }
    }

    /// Reads from the peer until the file is whole or the connection breaks. An error is one of the own disk.
    async fn go_on(&self, offer: &Offer, part: &mut PartFile, out: &Reporter) -> Result<Step> {
        let known = part.at;
        let from = known.saturating_sub(SEAM);
        let mut request = self.client.get(&offer.url);
        if from > 0 {
            request = request.header(RANGE, format!("bytes={from}-"));
            // A weak etag does not promise the same bytes and is not allowed here.
            if let Some(etag) = offer.etag.as_ref().filter(|etag| !etag.starts_with("W/")) {
                request = request.header(IF_RANGE, etag);
            }
        }
        let stall = self.patience.stall;
        let answer = match timeout(stall, request.send()).await {
            Ok(Ok(answer)) => answer,
            Ok(Err(e)) => return Ok(Step::Broke(with_causes(e))),
            Err(_) => return Ok(Step::Broke(format!("no answer for {stall:?}"))),
        };
        let headers = answer.headers();
        let mut at = match answer.status() {
            StatusCode::PARTIAL_CONTENT => match content_range(headers) {
                Some((_, total)) if total != offer.total => {
                    return Ok(Step::Gone(format!("its file has {total} bytes now")));
                }
                Some((start, _)) if start == from => from,
                _ => return Ok(Step::Broke("it answers with another range".into())),
            },
            // Everything from the beginning: the peer does not know ranges, or its file is another one now.
            StatusCode::OK => match content_length(headers) {
                Some(total) if total == offer.total => 0,
                Some(total) => return Ok(Step::Gone(format!("its file has {total} bytes now"))),
                None => return Ok(Step::Gone("it does not tell the length of its file".into())),
            },
            StatusCode::RANGE_NOT_SATISFIABLE => {
                return Ok(Step::Gone("its file is shorter now".into()));
            }
            status @ (StatusCode::NOT_FOUND | StatusCode::GONE) => {
                return Ok(Step::Gone(format!("HTTP {status}")));
            }
            status => return Ok(Step::Broke(format!("HTTP {status}"))),
        };
        if let (Some(before), Some(now)) = (&offer.etag, etag(headers)) {
            if *before != now {
                return Ok(Step::Gone("its file has changed".into()));
            }
        }

        let mut body = answer.bytes_stream();
        let mut piece: Vec<u8> = Vec::with_capacity(PIECE);
        let mut window = (Instant::now(), at);
        let mut pace = self.pace.map(|per_second| Pace { per_second, from: Instant::now(), at });
        let step = loop {
            let mut chunk = match timeout(stall, body.next()).await {
                Ok(Some(Ok(chunk))) => chunk,
                Ok(Some(Err(e))) => break Step::Broke(with_causes(e)),
                Ok(None) if at == offer.total => break Step::Whole,
                Ok(None) => break Step::Broke(format!("it ended after {at} bytes")),
                Err(_) => break Step::Broke(format!("no bytes for {stall:?}")),
            };
            if at < known {
                let there = chunk.split_to((known - at).min(chunk.len() as u64) as usize);
                let len = there.len() as u64;
                if !part.has(there, at).await? {
                    return Ok(Step::Gone("its file has other bytes".into()));
                }
                at += len;
            }
            at += chunk.len() as u64;
            if at > offer.total {
                return Ok(Step::Gone(format!("its file has more than {} bytes", offer.total)));
            }
            piece.extend_from_slice(&chunk);
            if piece.len() >= PIECE {
                let full = std::mem::replace(&mut piece, Vec::with_capacity(PIECE));
                part.write(full, self.patience.sync_every).await?;
                out.grew_to(part.at);
            }
            let (took, came) = (window.0.elapsed(), at - window.1);
            if took >= self.patience.window {
                if came < self.patience.least {
                    break Step::Slow(format!("only {} MB came in {} seconds", came >> 20, took.as_secs()));
                }
                window = (Instant::now(), at);
            }
            let early = pace.as_mut().map_or(Duration::ZERO, |pace| pace.ahead(Instant::now(), at));
            if !early.is_zero() {
                sleep(early).await;
            }
        };
        if !piece.is_empty() {
            part.write(piece, self.patience.sync_every).await?;
            out.grew_to(part.at);
        }
        Ok(step)
    }

    /// Of `offers` the first one that is the very same file as the one of `offer`, on another peer or put there anew.
    async fn same_file_elsewhere(
        &self,
        offer: &Offer,
        part: &PartFile,
        offers: Vec<Offer>,
    ) -> Option<Offer> {
        for other in offers {
            let alike = other.name == offer.name && other.total == offer.total;
            let known = other.url == offer.url && other.etag == offer.etag;
            if !alike || known {
                continue;
            }
            match self.agrees(&other, part).await {
                Ok(true) => return Some(other),
                Ok(false) => info!(peer = %other.peer, "the file with the same name is another one"),
                Err(e) => info!(peer = %other.peer, error = %format!("{e:#}"), "failed to compare the file"),
            }
        }
        None
    }

    /// Compares the file of `other` with what is already here, at some places.
    async fn agrees(&self, other: &Offer, part: &PartFile) -> Result<bool> {
        let stall = self.patience.stall;
        for i in 0..SAMPLES {
            let from = part.at / SAMPLES * i;
            let len = SAMPLE_BYTES.min(part.at - from);
            if len == 0 {
                break;
            }
            let request = self
                .client
                .get(&other.url)
                .header(RANGE, format!("bytes={from}-{}", from + len - 1));
            let answer = timeout(stall, request.send()).await??;
            match answer.status() {
                StatusCode::PARTIAL_CONTENT => {
                    if content_range(answer.headers()) != Some((from, other.total))
                        || content_length(answer.headers()) != Some(len)
                    {
                        return Ok(false);
                    }
                    let bytes = timeout(stall, answer.bytes()).await??;
                    if bytes.len() as u64 != len || !part.has(bytes, from).await? {
                        return Ok(false);
                    }
                }
                // Without ranges everything comes again, and is compared on the way.
                StatusCode::OK => return Ok(true),
                status => bail!("HTTP {status}"),
            }
        }
        Ok(true)
    }
}

fn with_causes(e: reqwest::Error) -> String {
    format!("{:#}", anyhow::Error::from(e))
}

pub(super) fn etag(headers: &HeaderMap) -> Option<String> {
    Some(headers.get(ETAG)?.to_str().ok()?.trim().to_string())
}

fn content_length(headers: &HeaderMap) -> Option<u64> {
    headers.get(CONTENT_LENGTH)?.to_str().ok()?.trim().parse().ok()
}

/// Start and total length out of `bytes <start>-<end>/<total>`.
fn content_range(headers: &HeaderMap) -> Option<(u64, u64)> {
    let value = headers.get(CONTENT_RANGE)?.to_str().ok()?;
    let (range, total) = value.trim().strip_prefix("bytes ")?.split_once('/')?;
    let (start, _) = range.split_once('-')?;
    Some((start.trim().parse().ok()?, total.trim().parse().ok()?))
}

// ============================================================================
// A file that somebody else writes
// ============================================================================

/// How long to wait for a file that somebody else writes. Tests use shorter times.
#[derive(Debug, Clone)]
pub(super) struct Watch {
    pub tick: Duration,
    /// The file, or its `.part`, must be there after so long.
    pub appear: Duration,
    /// A file with its final name that has not grown for so long is whole.
    pub settle: Duration,
    /// A file without its final name that has not grown for so long will not be finished.
    pub silence: Duration,
}

impl Default for Watch {
    fn default() -> Self {
        Self {
            tick: Duration::from_millis(500),
            appear: Duration::from_secs(60),
            settle: Duration::from_secs(3),
            silence: Duration::from_secs(120),
        }
    }
}

/// The final name of a file that may be given with the name that it has while it is written.
pub(super) fn final_path(path: &Path) -> PathBuf {
    match path.to_str().and_then(|name| name.strip_suffix(".part")) {
        Some(name) => PathBuf::from(name),
        None => path.to_path_buf(),
    }
}

/// Opens the file at `path`, or `<path>.part` as long as it is still being written.
pub(super) async fn open_given(path: &Path, wait: Duration, watch: &Watch) -> Result<Arc<File>> {
    let started = Instant::now();
    loop {
        let missing = match File::open(path).or_else(|_| File::open(part_path(path))) {
            Ok(file) => return Ok(Arc::new(file)),
            Err(e) => e,
        };
        if started.elapsed() >= wait {
            return Err(missing).with_context(|| format!("failed to open {}", path.display()));
        }
        sleep(watch.tick).await;
    }
}

/// Reports how far the file has come that will be called `path` in the end. It must be written from its beginning
/// to its end, and get its final name when it is whole.
pub(super) async fn follow(file: Arc<File>, path: PathBuf, out: Reporter, watch: Watch) {
    let mut len = 0;
    let mut since = Instant::now();
    loop {
        let now = match file.metadata() {
            Ok(meta) => meta.len(),
            Err(e) => return out.lose(format!("failed to look at {}: {e}", path.display())),
        };
        let quiet = since.elapsed();
        if now < len {
            return out.lose(format!("{} has become shorter", path.display()));
        }
        if now > len {
            len = now;
            since = Instant::now();
            out.grew_to(len);
        } else if len > 0
            && quiet >= watch.settle
            && fs::metadata(&path).is_ok_and(|there| there.len() == len)
        {
            return out.finish();
        } else if quiet >= watch.silence {
            return out.lose(format!(
                "{} is not finished and has not grown for {quiet:.0?}",
                path.display()
            ));
        }
        sleep(watch.tick).await;
    }
}

/// Free room on the disk of `dir` for a user who is not root.
pub(super) fn free_bytes(dir: &Path) -> Result<u64> {
    let path = CString::new(dir.as_os_str().as_bytes())?;
    let mut disk = MaybeUninit::<libc::statvfs>::uninit();
    // SAFETY: `path` ends with a zero byte, and the call fills `disk` when it returns 0.
    let disk = unsafe {
        if libc::statvfs(path.as_ptr(), disk.as_mut_ptr()) != 0 {
            return Err(io::Error::last_os_error())
                .with_context(|| format!("failed to look at the disk of {}", dir.display()));
        }
        disk.assume_init()
    };
    Ok(disk.f_bavail as u64 * disk.f_frsize as u64)
}

#[cfg(test)]
mod tests;
