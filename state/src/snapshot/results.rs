//! Learns from the peers how the recorded transactions ended. What counts of it is said in `results.rs` of the
//! store.
//!
//! The status cache of a bank tells about its last 300 blocks, and it stands near the front of every snapshot
//! archive, right behind the bank itself. The way there is about 72 MB of download. So a peer is only asked
//! for its archive when most of the 300 blocks are new to us, and left as soon as the cache is there. If our own
//! engine has told the same as the first peer, nobody else is asked. Otherwise it takes a second one, which makes that two
//! such downloads a minute.
//!
//! Right after a new full snapshot a peer has no archive for a short while, and most of them write theirs at the same slot.
//! So a peer without one is soon asked again.
//!
//! Some blocks are recorded late, above all after a restart, when the newest archives do not reach back to them any
//! more. A peer only says the name of its newest archive, but for some minutes it still hands out the ones before it.
//! So the names are remembered, over a restart as well.

use super::{
    detect_compression_from_name, detect_compression_magic, fetch_blood_node_peers,
    head_following_redirects, host_of, normalize_peer_base_url, redirects_on_same_host, ChannelReader,
    CompressionKind, HeadProbeOutcome, SnapshotConfig,
};
use crate::db::{Heard, OpenBlock, StateDb};
use crate::events::SubscriptionHub;
use anyhow::{bail, ensure, Context, Result};
use bytes::Bytes;
use bzip2::bufread::MultiBzDecoder;
use futures_util::stream::{self, StreamExt};
use reqwest::redirect::Policy;
use reqwest::{Client, StatusCode};
use std::cmp::Reverse;
use std::collections::{BTreeMap, HashMap, HashSet};
use std::io::{self, BufReader, Read};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tar::Archive;
use tokio::sync::mpsc;
use tokio::time::{sleep, timeout};
use tracing::{debug, info, warn};

/// Pause between two looks at what is missing.
const LOOK_EVERY: Duration = Duration::from_secs(8);

/// A status cache tells about so many blocks.
const CACHE_SLOTS: u64 = 300;

/// The oldest block that an archive tells something new about is at least so far behind the newest one. A lower
/// number brings the results sooner, and costs more downloads. All peers cut their archives at the same slots, one
/// every 100 or 200.
const PATIENCE_SLOTS: u64 = 190;

/// So long the peers were seen to hand out an archive after there was a newer one, or longer.
const KEPT_SLOTS: u64 = 1_000;

/// So many archives of one host are remembered, and no host can have more of them that still help.
const MOST_KEPT: usize = 12;

/// Blocks further back than this are in no archive any more.
const REACH_SLOTS: u64 = KEPT_SLOTS + CACHE_SLOTS;

/// A block that so many archives did not settle is not asked about any more. Maybe it is not the one of the others.
const MOST_ASKED: usize = 6;

/// A peer that does not name the transactions of so few blocks can still be right: maybe it is these blocks.
const FEW_BLOCKS: usize = 10;

/// So many peers are asked what they have.
const PEERS_ASKED: usize = 24;

/// The peers of the gossip are read again after this time.
const PEERS_EVERY: Duration = Duration::from_secs(60);

/// A peer that failed, or whose archive has nothing for us, is left alone for so long.
const LEAVE_FOR: Duration = Duration::from_secs(600);

/// One that has no archive is asked again after this time, and every further time in a row after twice as long, up to
/// [`LEAVE_FOR`].
const NONE_YET: Duration = Duration::from_secs(20);

/// Longest wait for one status cache.
const FETCH_TIMEOUT: Duration = Duration::from_secs(40);

const STATUS_CACHE: &str = "snapshots/status_cache";
const STATUS_CACHE_MAX_BYTES: u64 = 512 << 20;

/// Runs until `stop`, or not at all with `STATE_RESULTS=0`.
pub async fn keep_results_known(
    db: Arc<StateDb>,
    hub: Arc<SubscriptionHub>,
    cfg: SnapshotConfig,
    stop: Arc<AtomicBool>,
) {
    if std::env::var("STATE_RESULTS").is_ok_and(|v| matches!(v.trim(), "0" | "false")) {
        return;
    }
    let mut learner = match Learner::new(db, hub, cfg) {
        Ok(learner) => learner,
        Err(err) => return warn!(error = %format!("{err:#}"), "transaction results cannot be learned"),
    };
    while !stop.load(Ordering::Acquire) {
        if let Err(err) = learner.round().await {
            warn!(error = %format!("{err:#}"), "transaction results could not be looked for");
        }
        sleep(LOOK_EVERY).await;
    }
}

/// An archive of a peer.
#[derive(Debug, Clone)]
struct Offer {
    host: String,
    url: String,
    slot: u64,
    compression_hint: Option<CompressionKind>,
}

struct Learner {
    db: Arc<StateDb>,
    hub: Arc<SubscriptionHub>,
    cfg: SnapshotConfig,
    /// Follows redirects only where the code does it by hand.
    probe: Client,
    client: Client,
    /// Addresses of peers, the best first, and when they were read.
    peers: Vec<String>,
    peers_read: Option<Instant>,
    /// Hosts that are left alone until then.
    left: HashMap<String, Instant>,
    /// Hosts that had no archive: until when nobody asks them for one, and how often in a row that was so. What is known of
    /// their older ones can still be fetched.
    without: HashMap<String, (Instant, u32)>,
    /// When an archive of every host was read last.
    read: HashMap<String, Instant>,
    /// The archives that the hosts had, the newest and those before it.
    seen: Vec<Offer>,
    /// The hosts whose archive was read for a block that is still open.
    asked: BTreeMap<u64, Vec<String>>,
}

impl Learner {
    fn new(db: Arc<StateDb>, hub: Arc<SubscriptionHub>, cfg: SnapshotConfig) -> Result<Self> {
        let client = |policy| {
            Client::builder()
                .redirect(policy)
                .connect_timeout(Duration::from_secs(3))
                .user_agent("blood-state/0.1")
                .build()
        };
        let seen = db.kept_archives()?.into_iter().map(|(host, url, slot)| {
            let compression_hint = detect_compression_from_name(&url);
            Offer { host, url, slot, compression_hint }
        });
        Ok(Self {
            seen: seen.collect(),
            db,
            hub,
            cfg,
            probe: client(Policy::none())?,
            client: client(redirects_on_same_host())?,
            peers: Vec::new(),
            peers_read: None,
            left: HashMap::new(),
            without: HashMap::new(),
            read: HashMap::new(),
            asked: BTreeMap::new(),
        })
    }

    /// The blocks that somebody should still be asked about.
    fn open(&self) -> Result<Vec<OpenBlock>> {
        let mut open = self.db.blocks_without_results(REACH_SLOTS)?;
        open.retain(|block| self.asked.get(&block.slot).is_none_or(|hosts| hosts.len() < MOST_ASKED));
        Ok(open)
    }

    /// The blocks among the `open` ones that the archive can tell something new about.
    fn news<'a>(&'a self, open: &'a [OpenBlock], offer: &'a Offer) -> impl Iterator<Item = u64> + 'a {
        let was_asked = move |slot: u64| self.asked.get(&slot).is_some_and(|hosts| hosts.contains(&offer.host));
        let blocks = open.iter().filter(move |block| {
            let is_in = block.slot <= offer.slot && offer.slot < block.slot + CACHE_SLOTS;
            is_in && !block.told_by.contains(&offer.host) && !was_asked(block.slot)
        });
        blocks.map(|block| block.slot)
    }

    /// Reads status caches until no peer has one that is worth it.
    async fn round(&mut self) -> Result<()> {
        let newest = self.db.indexed_slot();
        if self.open()?.first().is_none_or(|oldest| oldest.slot + PATIENCE_SLOTS > newest) {
            return Ok(());
        }
        let offers = self.offers().await;
        self.remember(offers)?;
        self.asked = self.asked.split_off(&newest.saturating_sub(REACH_SLOTS));
        while let Some(offer) = self.choose()? {
            let news: Vec<u64> = self.news(&self.open()?, &offer).collect();
            let began = Instant::now();
            let heard = match timeout(FETCH_TIMEOUT, self.learn_from(&offer)).await {
                Ok(heard) => heard,
                Err(_) => Err(anyhow::anyhow!("it took too long")),
            };
            self.read.insert(offer.host.clone(), began);
            if heard.is_ok() {
                for slot in &news {
                    self.asked.entry(*slot).or_default().push(offer.host.clone());
                }
            }
            match heard {
                Ok(heard) if heard.named * 2 >= heard.asked || news.len() <= FEW_BLOCKS => info!(
                    peer = %offer.host,
                    slot = offer.slot,
                    transactions = heard.asked,
                    named = heard.named,
                    blocks_settled = heard.settled.len(),
                    seconds = began.elapsed().as_secs_f32(),
                    "read how the transactions of the last blocks ended"
                ),
                Ok(heard) => {
                    debug!(peer = %offer.host, ?heard, "the status cache of the peer has no signatures");
                    self.leave(&offer.host);
                }
                Err(err) => {
                    debug!(peer = %offer.host, slot = offer.slot, error = %format!("{err:#}"), "no status cache");
                    // An older archive is gone sooner or later. That says nothing about the peer.
                    let status = err.downcast_ref::<reqwest::Error>().and_then(|err| err.status());
                    if status != Some(StatusCode::NOT_FOUND) {
                        self.leave(&offer.host);
                    }
                    self.seen.retain(|seen| seen.url != offer.url);
                }
            }
        }
        Ok(())
    }

    /// Adds the newest archives of the peers to the ones that were seen before. The slot of an archive is only what
    /// its peer calls it, so it is held against our own chain and not against the archives of the others.
    fn remember(&mut self, offers: Vec<Offer>) -> Result<()> {
        for offer in offers {
            self.seen.retain(|seen| (&seen.host, seen.slot) != (&offer.host, offer.slot));
            self.seen.push(offer);
        }
        let newest = self.db.indexed_slot();
        let near = newest.saturating_sub(KEPT_SLOTS)..=newest + CACHE_SLOTS;
        self.seen.retain(|seen| near.contains(&seen.slot));
        self.seen.sort_by_key(|seen| Reverse(seen.slot));
        let mut kept: HashMap<String, usize> = HashMap::new();
        self.seen.retain(|seen| {
            let count = kept.entry(seen.host.clone()).or_default();
            *count += 1;
            *count <= MOST_KEPT
        });
        let names = self.seen.iter().map(|seen| (seen.host.clone(), seen.url.clone(), seen.slot));
        self.db.keep_archives(&names.collect::<Vec<_>>())
    }

    fn leave(&mut self, host: &str) {
        self.left.insert(host.to_string(), Instant::now() + LEAVE_FOR);
    }

    /// The host has said that it has no archive, or nothing at all.
    fn has_none(&mut self, host: &str) {
        let times = self.without.get(host).map_or(0, |(_, times)| *times);
        let pause = NONE_YET.saturating_mul(1 << times.min(16)).min(LEAVE_FOR);
        self.without.insert(host.to_string(), (Instant::now() + pause, times + 1));
    }

    fn may_be_asked(&self, host: &str) -> bool {
        let has_rested = self.without.get(host).is_none_or(|(until, _)| *until <= Instant::now());
        has_rested && !self.left.contains_key(host)
    }

    /// The archive that tells about the most blocks that its peer has not told us about yet, if there is one
    /// that is worth the download. Among equals it is the turn of the peer that had the longest rest.
    fn choose(&self) -> Result<Option<Offer>> {
        let open = self.open()?;
        let newest = self.seen.iter().map(|offer| offer.slot).max().unwrap_or(0).min(self.db.indexed_slot());
        let best = self
            .seen
            .iter()
            .filter(|offer| !self.left.contains_key(&offer.host))
            .filter_map(|offer| {
                let mut news = self.news(&open, offer);
                let oldest = news.next()?;
                (oldest + PATIENCE_SLOTS <= newest).then(|| (news.count(), offer))
            })
            .max_by_key(|(news, offer)| (*news, Reverse(self.read.get(&offer.host))));
        Ok(best.map(|(_, offer)| offer.clone()))
    }

    /// Asks the peers for the names of their newest archives.
    async fn offers(&mut self) -> Vec<Offer> {
        let now = Instant::now();
        self.left.retain(|_, until| *until > now);
        if self.peers_read.is_none_or(|read| now - read >= PEERS_EVERY) {
            self.peers_read = Some(now);
            let configured = self.cfg.extra_peers.iter().filter_map(|peer| normalize_peer_base_url(peer));
            let mut peers: Vec<String> = configured.collect();
            if !self.cfg.node_url.trim().is_empty() {
                match fetch_blood_node_peers(&self.client, &self.cfg.node_url).await {
                    Ok(mut known) => {
                        known.sort_by(|a, b| a.rtt_ms.total_cmp(&b.rtt_ms));
                        peers.extend(known.into_iter().map(|peer| peer.base_url));
                    }
                    Err(err) => debug!(error = %err, "the node names no peers"),
                }
            }
            self.peers = peers;
        }
        let mut hosts = HashSet::new();
        let asked: Vec<(String, String)> = self
            .peers
            .iter()
            .map(|peer| (host_of(peer), peer.clone()))
            .filter(|(host, _)| self.may_be_asked(host) && hosts.insert(host.clone()))
            .take(PEERS_ASKED)
            .collect();
        let answers = stream::iter(asked).map(|(host, peer)| {
            let probe = self.probe.clone();
            async move {
                let url = format!("{peer}/incremental-snapshot.tar.bz2");
                (host, head_following_redirects(&probe, &url).await)
            }
        });
        let answers: Vec<_> = answers.buffer_unordered(PEERS_ASKED).collect().await;
        let mut offers = Vec::new();
        for (host, answer) in answers {
            match answer {
                HeadProbeOutcome::Found { final_url, snapshot_slot, compression_hint, .. } => {
                    self.without.remove(&host);
                    offers.push(Offer { host, url: final_url, slot: snapshot_slot, compression_hint });
                }
                _ => self.has_none(&host),
            }
        }
        offers
    }

    /// Reads the status cache of an archive, and tells the subscribers what it says.
    async fn learn_from(&self, offer: &Offer) -> Result<Heard> {
        let response = self.client.get(&offer.url).send().await?.error_for_status()?;
        let (sender, receiver) = mpsc::channel::<io::Result<Bytes>>(32);
        let (db, hub) = (Arc::clone(&self.db), Arc::clone(&self.hub));
        let (host, hint) = (offer.host.clone(), offer.compression_hint);
        let reader = tokio::task::spawn_blocking(move || {
            let packed = BufReader::with_capacity(256 << 10, ChannelReader::new(receiver));
            let status_cache = status_cache_of(packed, hint)?;
            let heard = db.hear_results(&host, &status_cache)?;
            tell_subscribers(&db, &hub)?;
            Ok(heard)
        });
        let mut body = response.bytes_stream();
        while let Some(piece) = body.next().await {
            // Nobody listens any more as soon as the status cache is there.
            if sender.send(piece.map_err(io::Error::other)).await.is_err() {
                break;
            }
        }
        drop((body, sender));
        reader.await.context("reading a status cache panicked")?
    }
}

fn status_cache_of(
    mut packed: BufReader<ChannelReader>,
    hint: Option<CompressionKind>,
) -> Result<Vec<u8>> {
    match detect_compression_magic(&mut packed, hint)? {
        CompressionKind::Zstd => find_status_cache(zstd::stream::read::Decoder::with_buffer(packed)?),
        CompressionKind::Bzip2 => find_status_cache(MultiBzDecoder::new(packed)),
        CompressionKind::UncompressedTar => find_status_cache(packed),
    }
}

/// Reads an archive up to the end of its status cache.
fn find_status_cache(archive: impl Read) -> Result<Vec<u8>> {
    let mut archive = Archive::new(archive);
    for entry in archive.entries()? {
        let entry = entry?;
        let path = entry.path()?.to_string_lossy().trim_start_matches("./").to_string();
        if path == STATUS_CACHE {
            let size = entry.size();
            ensure!(size <= STATUS_CACHE_MAX_BYTES, "a status cache of {size} bytes");
            let mut raw = Vec::with_capacity(size as usize);
            entry.take(size).read_to_end(&mut raw)?;
            ensure!(raw.len() as u64 == size, "the archive ends within the status cache");
            return Ok(raw);
        }
        // The accounts come last, and they are the most of it.
        if path.starts_with("accounts/") {
            break;
        }
    }
    bail!("there is no status cache in front of the accounts")
}

/// Looks up the transactions that subscribers wait for.
fn tell_subscribers(db: &StateDb, hub: &SubscriptionHub) -> Result<()> {
    for signature in hub.awaited_signatures() {
        if let Some(tx) = db.get_tx(&signature)?.filter(|tx| tx.exec_verified) {
            hub.publish_signature_result(&signature, tx.slot, tx.err.as_deref());
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::result_tests::{record, signature, status_cache, CUSTOM_1};
    use crate::types::{encode_pubkey, encode_signature};
    use axum::body::Body;
    use axum::http::{Method, Uri};
    use axum::response::{IntoResponse, Redirect};
    use axum::Router;
    use serde_json::{json, Value};
    use std::sync::atomic::AtomicUsize;
    use std::sync::{Mutex, OnceLock};
    use tempfile::{tempdir, TempDir};

    const SLOT: u64 = 487_790_400;

    /// An archive with this status cache behind its bank, and 16 MB of accounts that do not compress.
    fn archive(slot: u64, status_cache: &[u8]) -> Bytes {
        let mut noise = 0x9e37_79b9_7f4a_7c15u64;
        let accounts: Vec<u8> = (0..2 << 20)
            .flat_map(|_| {
                noise ^= noise << 13;
                noise ^= noise >> 7;
                noise ^= noise << 17;
                noise.to_le_bytes()
            })
            .collect();
        let mut tar = tar::Builder::new(Vec::new());
        for (path, data) in [
            ("version".to_string(), &b"1.2.0"[..]),
            (format!("snapshots/{slot}/{slot}"), &accounts[..1 << 20]),
            (STATUS_CACHE.to_string(), status_cache),
            (format!("accounts/{slot}.1"), &accounts),
        ] {
            let mut header = tar::Header::new_gnu();
            header.set_size(data.len() as u64);
            header.set_cksum();
            tar.append_data(&mut header, path, data).unwrap();
        }
        zstd::stream::encode_all(tar.into_inner().unwrap().as_slice(), 1).unwrap().into()
    }

    /// What a peer has, the newest last, and what it has handed out.
    #[derive(Default)]
    struct Served {
        archives: Mutex<Vec<(u64, Bytes)>>,
        downloads: Mutex<Vec<u64>>,
        /// So often it was asked for the name of its newest one.
        asked: AtomicUsize,
        /// It has just written a full snapshot, and there is none that goes with it.
        has_none: AtomicBool,
        /// So many bytes of an archive come, and whoever wants the rest waits for good.
        only: OnceLock<usize>,
    }

    impl Served {
        fn downloads(&self) -> Vec<u64> {
            self.downloads.lock().unwrap().clone()
        }
    }

    /// A peer under this name of the own computer. Like a validator it names its newest archive only.
    async fn peer(host: &str, slot: u64, archive: &Bytes) -> (String, Arc<Served>) {
        let served = Arc::new(Served::default());
        served.archives.lock().unwrap().push((slot, archive.clone()));
        let name = |slot: u64| {
            format!("/incremental-snapshot-487700000-{slot}-{}.tar.zst", encode_pubkey(&[9; 32]))
        };
        let peer = Arc::clone(&served);
        let serve = move |method: Method, uri: Uri| {
            let peer = Arc::clone(&peer);
            async move {
                let archives = peer.archives.lock().unwrap().clone();
                if uri.path() == "/incremental-snapshot.tar.bz2" {
                    peer.asked.fetch_add(1, Ordering::SeqCst);
                    if peer.has_none.load(Ordering::SeqCst) {
                        return StatusCode::NOT_FOUND.into_response();
                    }
                    return Redirect::to(&name(archives.last().unwrap().0)).into_response();
                }
                let Some((slot, archive)) = archives.into_iter().find(|(slot, _)| name(*slot) == uri.path()) else {
                    return StatusCode::NOT_FOUND.into_response();
                };
                // Whoever only asks for the head comes here as well.
                if method == Method::GET {
                    peer.downloads.lock().unwrap().push(slot);
                }
                let only = *peer.only.get().unwrap_or(&archive.len());
                let rest = if only < archive.len() {
                    stream::pending().left_stream()
                } else {
                    stream::empty().right_stream()
                };
                let some = stream::iter([Ok::<_, io::Error>(archive.slice(..only))]);
                Body::from_stream(some.chain(rest)).into_response()
            }
        };
        let router = Router::new().fallback(serve);
        let listener = tokio::net::TcpListener::bind((host, 0)).await.unwrap();
        let port = listener.local_addr().unwrap().port();
        tokio::spawn(async move {
            let _ = axum::serve(listener, router).await;
        });
        (format!("http://{host}:{port}"), served)
    }

    fn learner(peers: &[&str]) -> (Learner, TempDir) {
        let dir = tempdir().unwrap();
        let db = Arc::new(StateDb::open(dir.path(), 8).unwrap());
        (learner_of(db, peers), dir)
    }

    fn learner_of(db: Arc<StateDb>, peers: &[&str]) -> Learner {
        let cfg = SnapshotConfig {
            node_url: String::new(),
            explicit_url: None,
            extra_peers: peers.iter().map(|peer| peer.to_string()).collect(),
            min_speed_mbps: 0.0,
        };
        Learner::new(db, Arc::new(SubscriptionHub::new()), cfg).unwrap()
    }

    fn known(learner: &Learner, slot: u64) -> bool {
        learner.db.get_tx(&signature(slot, 0)).unwrap().unwrap().exec_verified
    }

    #[tokio::test]
    async fn two_peers_tell_the_results_and_the_subscribers_hear_them() {
        let blocks: Vec<u64> = (SLOT + 1..=SLOT + 300).collect();
        let txs: &[(u8, Option<&[u8]>)] = &[(0, None), (1, Some(CUSTOM_1))];
        let told: Vec<_> = blocks.iter().map(|slot| (*slot, txs)).collect();
        let archive = archive(SLOT + 300, &status_cache(&told, 0));
        let (one, served) = peer("127.0.0.1", SLOT + 300, &archive).await;
        // The same computer under another port is no second opinion.
        let (twin, _) = peer("127.0.0.1", SLOT + 300, &archive).await;
        let (mut learner, _dir) = learner(&[&one, &twin]);
        for slot in &blocks {
            record(&learner.db, *slot, 2);
        }
        record(&learner.db, SLOT + 301, 2);
        let (client, mut messages) = learner.hub.register_client().unwrap();
        let failed = learner.hub.subscribe_signature(client, signature(SLOT + 7, 1)).unwrap();
        learner.hub.subscribe_signature(client, signature(SLOT + 301, 0)).unwrap();

        // Most of the archive are accounts, and nobody waits for them.
        served.only.set(archive.len() / 2).unwrap();
        learner.round().await.unwrap();
        assert!(!known(&learner, SLOT + 7));
        assert_eq!(learner.db.blocks_without_results(600).unwrap()[6].told_by, ["127.0.0.1"]);
        assert!(messages.try_recv().is_err());
        // This archive has nothing new any more.
        learner.round().await.unwrap();
        assert_eq!(served.downloads(), [SLOT + 300]);

        let (other, _) = peer("localhost", SLOT + 300, &archive).await;
        learner.cfg.extra_peers.push(other);
        learner.peers_read = None;
        learner.round().await.unwrap();
        assert!(known(&learner, SLOT + 1) && known(&learner, SLOT + 300));
        assert!(!known(&learner, SLOT + 301));
        let message: Value = serde_json::from_str(&messages.try_recv().unwrap()).unwrap();
        assert_eq!(message["method"], "signatureNotification");
        assert_eq!(message["params"]["subscription"], failed);
        let err = json!({ "InstructionError": [0, { "Custom": 1 }] });
        assert_eq!(
            message["params"]["result"],
            json!({ "context": { "slot": SLOT + 7 }, "value": { "err": err } })
        );
        // The other one is still waiting.
        assert!(messages.try_recv().is_err());
        assert_eq!(learner.hub.awaited_signatures(), [signature(SLOT + 301, 0)]);
    }

    /// The archives of these slots, in which every block has one transaction that went well.
    fn archive_of_successes(slot: u64) -> Bytes {
        let told: Vec<_> = (slot - 299..=slot).map(|slot| (slot, &[(0, None)][..])).collect();
        archive(slot, &status_cache(&told, 0))
    }

    #[tokio::test]
    async fn a_block_that_was_recorded_late_is_asked_for_in_an_older_archive() {
        let old = archive_of_successes(SLOT + 300);
        let (one, first) = peer("127.0.0.1", SLOT + 300, &old).await;
        let (other, second) = peer("localhost", SLOT + 300, &old).await;
        let (mut learner, _dir) = learner(&[&one, &other]);
        let late = SLOT + 10..=SLOT + 31;
        for slot in (SLOT + 1..=SLOT + 300).filter(|slot| !late.contains(slot)) {
            record(&learner.db, slot, 1);
        }
        learner.round().await.unwrap();
        assert!(known(&learner, SLOT + 9) && known(&learner, SLOT + 300));

        // Then the state starts anew. The next archives of the peers do not reach back to what comes in now.
        let mut learner = learner_of(Arc::clone(&learner.db), &[&one, &other]);
        let new = archive_of_successes(SLOT + 500);
        for served in [&first, &second] {
            served.archives.lock().unwrap().push((SLOT + 500, new.clone()));
        }
        for slot in (SLOT + 301..=SLOT + 500).filter(|slot| *slot != SLOT + 350).chain(late.clone()) {
            record(&learner.db, slot, 1);
        }
        learner.round().await.unwrap();
        assert!(late.clone().all(|slot| known(&learner, slot)) && known(&learner, SLOT + 500));
        for served in [&first, &second] {
            assert_eq!(served.downloads(), [SLOT + 300, SLOT + 500, SLOT + 300]);
        }

        // An archive that its peer has deleted is forgotten, and that is no reason to leave the peer alone.
        let next = archive_of_successes(SLOT + 700);
        for served in [&first, &second] {
            *served.archives.lock().unwrap() = vec![(SLOT + 700, next.clone())];
        }
        for slot in (SLOT + 501..=SLOT + 700).chain([SLOT + 350]) {
            record(&learner.db, slot, 1);
        }
        learner.round().await.unwrap();
        assert!(known(&learner, SLOT + 700) && !known(&learner, SLOT + 350));
        assert!(learner.left.is_empty());
        assert!(learner.seen.iter().all(|seen| seen.slot != SLOT + 500), "{:?}", learner.seen);
    }

    #[tokio::test]
    async fn a_peer_that_has_no_archive_for_a_while_is_soon_asked_again() {
        let old = archive_of_successes(SLOT + 300);
        let (one, first) = peer("127.0.0.1", SLOT + 300, &old).await;
        let (other, second) = peer("localhost", SLOT + 300, &old).await;
        let (mut learner, _dir) = learner(&[&one, &other]);
        for slot in SLOT + 1..=SLOT + 300 {
            record(&learner.db, slot, 1);
        }
        learner.round().await.unwrap();
        assert!(known(&learner, SLOT + 1) && known(&learner, SLOT + 300) && learner.without.is_empty());

        // Both write a new full snapshot at the same slot, and the first one is done with it earlier.
        for slot in SLOT + 301..=SLOT + 500 {
            record(&learner.db, slot, 1);
        }
        let new = archive_of_successes(SLOT + 500);
        first.archives.lock().unwrap().push((SLOT + 500, new.clone()));
        second.has_none.store(true, Ordering::SeqCst);
        learner.round().await.unwrap();
        assert!(!known(&learner, SLOT + 500) && learner.left.is_empty());
        let asked = || second.asked.load(Ordering::SeqCst);
        let pause = |learner: &Learner| learner.without["localhost"].0.duration_since(Instant::now()).as_secs_f64().ceil();
        let rest = |learner: &mut Learner| learner.without.get_mut("localhost").unwrap().0 = Instant::now();
        assert_eq!((asked(), pause(&learner)), (2, 20.0));
        // Not before the time is over, and then after twice as long.
        learner.round().await.unwrap();
        assert_eq!(asked(), 2);
        rest(&mut learner);
        learner.round().await.unwrap();
        assert_eq!((asked(), pause(&learner)), (3, 40.0));

        // As soon as it has one it is the second peer again.
        second.archives.lock().unwrap().push((SLOT + 500, new));
        second.has_none.store(false, Ordering::SeqCst);
        rest(&mut learner);
        learner.round().await.unwrap();
        assert!(known(&learner, SLOT + 301) && known(&learner, SLOT + 500) && learner.without.is_empty());

        // Whoever never has one is asked less and less.
        let mut pauses = Vec::new();
        for _ in 0..8 {
            learner.has_none("localhost");
            pauses.push(pause(&learner));
        }
        assert_eq!(pauses, [20.0, 40.0, 80.0, 160.0, 320.0, 600.0, 600.0, 600.0]);
    }

    #[tokio::test]
    async fn an_older_archive_of_a_peer_without_a_new_one_is_still_read() {
        let old = archive_of_successes(SLOT + 300);
        let (one, first) = peer("127.0.0.1", SLOT + 300, &old).await;
        let (other, second) = peer("localhost", SLOT + 300, &old).await;
        let (mut learner, _dir) = learner(&[&one, &other]);
        let late = SLOT + 10..=SLOT + 31;
        for slot in (SLOT + 1..=SLOT + 300).filter(|slot| !late.contains(slot)) {
            record(&learner.db, slot, 1);
        }
        learner.round().await.unwrap();
        // The state starts anew, and blocks come in late. Neither of the two has a new archive.
        let mut learner = learner_of(Arc::clone(&learner.db), &[&one, &other]);
        [&first, &second].iter().for_each(|peer| peer.has_none.store(true, Ordering::SeqCst));
        for slot in late.clone() {
            record(&learner.db, slot, 1);
        }
        learner.round().await.unwrap();
        assert_eq!((learner.without.len(), learner.left.len()), (2, 0));
        assert!(late.clone().all(|slot| known(&learner, slot)));
    }

    #[tokio::test]
    async fn if_our_engine_has_told_the_same_nobody_else_is_asked() {
        let archive = archive_of_successes(SLOT + 300);
        let (one, first) = peer("127.0.0.1", SLOT + 300, &archive).await;
        let (other, second) = peer("localhost", SLOT + 300, &archive).await;
        let (mut learner, _dir) = learner(&[&one, &other]);
        for slot in SLOT + 1..=SLOT + 300 {
            record(&learner.db, slot, 1);
            learner.db.engine_says(slot, &[(0, None)]);
        }
        let (client, mut messages) = learner.hub.register_client().unwrap();
        learner.hub.subscribe_signature(client, signature(SLOT + 7, 0)).unwrap();
        assert!(!known(&learner, SLOT + 7));
        learner.round().await.unwrap();
        assert!(known(&learner, SLOT + 1) && known(&learner, SLOT + 300));
        assert_eq!(first.downloads().len() + second.downloads().len(), 1);
        assert!(messages.try_recv().unwrap().contains("signatureNotification"));
    }

    #[tokio::test]
    async fn archives_with_a_made_up_slot_do_not_drive_out_the_others() {
        // Three validators named this one on 2026-12-30, 306,000 slots ahead of the chain.
        const MADE_UP: u64 = 488_170_000;
        let archive = archive_of_successes(SLOT + 300);
        let (one, _) = peer("127.0.0.1", SLOT + 300, &archive).await;
        let (other, _) = peer("localhost", SLOT + 300, &archive).await;
        let mut liars = Vec::new();
        for host in ["127.0.0.7", "127.0.0.8", "127.0.0.9"] {
            let (url, asked) = peer(host, MADE_UP, &archive).await;
            liars.push((host, url, asked));
        }
        for kept in [false, true] {
            let (learner, _dir) = learner(&[]);
            for slot in SLOT + 1..=SLOT + 300 {
                record(&learner.db, slot, 1);
            }
            let mut peers = vec![one.as_str(), &other];
            if kept {
                let slots = [MADE_UP, MADE_UP, u64::MAX];
                let names = liars.iter().zip(slots).map(|((host, url, _), slot)| (host.to_string(), url.clone(), slot));
                learner.db.keep_archives(&names.collect::<Vec<_>>()).unwrap();
            } else {
                peers.extend(liars.iter().map(|(_, url, _)| url.as_str()));
            }
            let mut learner = learner_of(Arc::clone(&learner.db), &peers);
            learner.round().await.unwrap();
            assert!(known(&learner, SLOT + 1) && known(&learner, SLOT + 300), "kept: {kept}");
            assert!(learner.seen.iter().all(|seen| seen.slot == SLOT + 300), "{:?}", learner.seen);
            assert!(learner.db.kept_archives().unwrap().iter().all(|(_, _, slot)| *slot == SLOT + 300));
        }
        assert!(liars.iter().all(|(_, _, asked)| asked.downloads().is_empty()));

        // Nor does one that names another slot at every question fill the memory.
        let (mut learner, _dir) = learner(&[]);
        record(&learner.db, SLOT + 300, 1);
        for slot in SLOT..SLOT + 100 {
            let offer = Offer { host: "a".to_string(), url: slot.to_string(), slot, compression_hint: None };
            learner.remember(vec![offer]).unwrap();
        }
        let left: Vec<u64> = learner.seen.iter().map(|seen| seen.slot).collect();
        assert_eq!(left, (SLOT + 100 - MOST_KEPT as u64..SLOT + 100).rev().collect::<Vec<_>>());
    }

    #[tokio::test]
    async fn a_peer_that_breaks_off_is_left_alone() {
        let archive = archive_of_successes(SLOT + 300);
        let (url, _) = peer("127.0.0.1", SLOT + 300, &archive.slice(..archive.len() / 64)).await;
        let (mut learner, _dir) = learner(&[&url]);
        for slot in SLOT + 1..=SLOT + 300 {
            record(&learner.db, slot, 1);
        }
        // It has a newer archive as well, and would break off there too.
        let newer = Offer { host: "127.0.0.1".to_string(), url: format!("{url}/newer"), slot: SLOT + 301, compression_hint: None };
        learner.seen.push(newer);
        learner.round().await.unwrap();
        assert!(learner.left.contains_key("127.0.0.1"));
    }

    #[tokio::test]
    async fn a_block_that_nobody_knows_is_not_asked_about_for_ever() {
        let archive = archive_of_successes(SLOT + 300);
        let (mut learner, _dir) = learner(&[]);
        let mut peers = Vec::new();
        for n in 1..=MOST_ASKED + 3 {
            let (url, served) = peer(&format!("127.0.0.{n}"), SLOT + 300, &archive).await;
            peers.push(served);
            learner.cfg.extra_peers.push(url);
        }
        // The others have another block in this slot, so their caches do not name the transaction of this one.
        record(&learner.db, SLOT + 1, 1);
        let mut block = learner.db.get_block(SLOT + 1).unwrap().unwrap();
        let mut tx = learner.db.get_tx(&signature(SLOT + 1, 0)).unwrap().unwrap();
        tx.signature = [0x5a; 64];
        block.blockhash = encode_pubkey(&[0x5a; 32]);
        block.signatures = vec![encode_signature(&tx.signature)];
        learner.db.put_block_and_txs(&block, &[tx]).unwrap();
        record(&learner.db, SLOT + 301, 1);
        for _ in 0..3 {
            learner.round().await.unwrap();
        }
        assert_eq!(learner.db.blocks_without_results(600).unwrap()[0].slot, SLOT + 1);
        assert_eq!(peers.iter().map(|served| served.downloads().len()).sum::<usize>(), MOST_ASKED);
        assert!(learner.left.is_empty());
    }

    #[tokio::test]
    async fn a_second_peer_has_two_archives_for_every_block() {
        let (mut learner, _dir) = learner(&[]);
        for slot in SLOT + 1..=SLOT + 600 {
            record(&learner.db, slot, 1);
        }
        let txs: &[(u8, Option<&[u8]>)] = &[(0, None)];
        let choose = |learner: &mut Learner, host: &str, slot| {
            let offer = Offer { host: host.to_string(), url: String::new(), slot, compression_hint: None };
            learner.seen = vec![offer];
            learner.choose().unwrap().is_some()
        };
        let read = |learner: &mut Learner, host: &str, slot: u64| {
            let told: Vec<_> = (slot - 299..=slot).map(|slot| (slot, txs)).collect();
            learner.db.hear_results(host, &status_cache(&told, 0)).unwrap();
            learner.read.insert(host.to_string(), Instant::now());
        };
        read(&mut learner, "a", SLOT + 300);
        read(&mut learner, "b", SLOT + 300);
        // The next archive but one of the first peer.
        assert!(!choose(&mut learner, "a", SLOT + 400));
        assert!(choose(&mut learner, "a", SLOT + 500));
        read(&mut learner, "a", SLOT + 500);
        // Nobody else had this one in time. The one after it is not too late.
        assert!(choose(&mut learner, "b", SLOT + 600));
        read(&mut learner, "b", SLOT + 600);
        assert_eq!(learner.db.blocks_without_results(600).unwrap()[0].slot, SLOT + 501);
    }

    #[tokio::test]
    async fn no_peer_is_asked_before_it_is_worth_it() {
        let (mut learner, _dir) = learner(&["http://127.0.0.1:1"]);
        for slot in SLOT + 1..=SLOT + 190 {
            record(&learner.db, slot, 1);
        }
        learner.round().await.unwrap();
        assert!(learner.peers_read.is_none());
        let offer = |host: &str, slot| Offer {
            host: host.to_string(),
            url: String::new(),
            slot,
            compression_hint: None,
        };
        let choose = |learner: &mut Learner, offers: &[Offer]| {
            learner.seen = offers.to_vec();
            learner.choose().unwrap().map(|offer| (offer.host, offer.slot))
        };
        // 189 slots are not enough yet.
        assert_eq!(choose(&mut learner, &[offer("a", SLOT + 190)]), None);
        for slot in SLOT + 191..=SLOT + 500 {
            record(&learner.db, slot, 1);
        }
        let offers = [offer("a", SLOT + 300), offer("b", SLOT + 250), offer("c", SLOT + 300)];
        let long_ago = Instant::now();
        learner.read.insert("a".to_string(), Instant::now());
        learner.read.insert("c".to_string(), long_ago);
        assert_eq!(choose(&mut learner, &offers), Some(("c".to_string(), SLOT + 300)));
        learner.read.insert("c".to_string(), Instant::now());
        assert_eq!(choose(&mut learner, &offers), Some(("a".to_string(), SLOT + 300)));
        learner.leave("a");
        learner.leave("c");
        assert_eq!(choose(&mut learner, &offers), Some(("b".to_string(), SLOT + 250)));
    }
}
