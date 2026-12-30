//! Learns from the peers how the recorded transactions ended. What counts of it is said in `results.rs` of the
//! store.
//!
//! The status cache of a bank tells about its last 300 blocks, and it stands near the front of every snapshot
//! archive, right behind the bank itself. The way there is about 72 MB of download. So a peer is only asked
//! for its archive when most of the 300 blocks are new to us, and left as soon as the cache is there. Two peers
//! have to tell the same, which makes that two such downloads a minute.

use super::{
    detect_compression_magic, fetch_blood_node_peers, head_following_redirects, host_of,
    normalize_peer_base_url, redirects_on_same_host, ChannelReader, CompressionKind,
    HeadProbeOutcome, SnapshotConfig,
};
use crate::db::{Heard, StateDb};
use crate::events::SubscriptionHub;
use anyhow::{bail, ensure, Context, Result};
use bytes::Bytes;
use bzip2::bufread::MultiBzDecoder;
use futures_util::stream::{self, StreamExt};
use reqwest::redirect::Policy;
use reqwest::Client;
use std::cmp::Reverse;
use std::collections::{HashMap, HashSet};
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

/// The oldest block that an archive tells something new about is at least so far behind it. A lower number
/// brings the results sooner, and costs more downloads. All peers cut their archives at the same slots, one every
/// 100. So with 200 there would be a single archive in which a second peer can tell about a block.
const PATIENCE_SLOTS: u64 = 190;

/// Blocks further back than this are in no archive any more.
const REACH_SLOTS: u64 = 600;

/// So many peers are asked what they have.
const PEERS_ASKED: usize = 24;

/// The peers of the gossip are read again after this time.
const PEERS_EVERY: Duration = Duration::from_secs(60);

/// A peer that failed, or that has nothing for us, is left alone for so long.
const LEAVE_FOR: Duration = Duration::from_secs(600);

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

/// The newest archive of a peer.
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
    /// The slot of the last archive from every host, and when it was read.
    read: HashMap<String, (u64, Instant)>,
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
        Ok(Self {
            db,
            hub,
            cfg,
            probe: client(Policy::none())?,
            client: client(redirects_on_same_host())?,
            peers: Vec::new(),
            peers_read: None,
            left: HashMap::new(),
            read: HashMap::new(),
        })
    }

    /// Reads status caches until no peer has one that is worth it.
    async fn round(&mut self) -> Result<()> {
        let newest = self.db.indexed_slot();
        let open = self.db.blocks_without_results(REACH_SLOTS)?;
        if open.first().is_none_or(|oldest| oldest.slot + PATIENCE_SLOTS > newest) {
            return Ok(());
        }
        let offers = self.offers().await;
        while let Some(offer) = self.choose(&offers)? {
            let began = Instant::now();
            let heard = match timeout(FETCH_TIMEOUT, self.learn_from(&offer)).await {
                Ok(heard) => heard,
                Err(_) => Err(anyhow::anyhow!("it took too long")),
            };
            self.read.insert(offer.host.clone(), (offer.slot, began));
            match heard {
                Ok(heard) if heard.named * 2 >= heard.asked => info!(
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
                    debug!(peer = %offer.host, error = %format!("{err:#}"), "no status cache");
                    self.leave(&offer.host);
                }
            }
        }
        Ok(())
    }

    fn leave(&mut self, host: &str) {
        self.left.insert(host.to_string(), Instant::now() + LEAVE_FOR);
    }

    /// The archive that tells about the most blocks that its peer has not told us about yet, if there is one
    /// that is worth the download. Among equals it is the turn of the peer that had the longest rest.
    fn choose(&self, offers: &[Offer]) -> Result<Option<Offer>> {
        let open = self.db.blocks_without_results(REACH_SLOTS)?;
        let best = offers
            .iter()
            .filter(|offer| !self.left.contains_key(&offer.host))
            .filter(|offer| self.read.get(&offer.host).is_none_or(|(slot, _)| *slot < offer.slot))
            .filter_map(|offer| {
                let mut news = open.iter().filter(|block| {
                    let is_in = block.slot <= offer.slot && offer.slot < block.slot + CACHE_SLOTS;
                    is_in && !block.told_by.contains(&offer.host)
                });
                let oldest = news.next()?.slot;
                (oldest + PATIENCE_SLOTS <= offer.slot).then(|| (news.count(), offer))
            })
            .max_by_key(|(news, offer)| {
                (*news, Reverse(self.read.get(&offer.host).map(|(_, when)| *when)))
            });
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
            .filter(|(host, _)| !self.left.contains_key(host) && hosts.insert(host.clone()))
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
                    offers.push(Offer { host, url: final_url, slot: snapshot_slot, compression_hint });
                }
                _ => self.leave(&host),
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
    use crate::types::encode_pubkey;
    use axum::body::Body;
    use axum::http::Method;
    use axum::response::Redirect;
    use axum::routing::get;
    use axum::Router;
    use serde_json::{json, Value};
    use std::sync::atomic::AtomicUsize;
    use tempfile::{tempdir, TempDir};

    const SLOT: u64 = 487_790_400;
    const PIECE: usize = 64 << 10;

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

    /// What a peer has handed out.
    #[derive(Debug, Default)]
    struct Served {
        downloads: AtomicUsize,
        pieces: AtomicUsize,
    }

    /// A peer under this name of the own computer.
    async fn peer(host: &str, slot: u64, archive: &Bytes) -> (String, Arc<Served>) {
        let name = format!("/incremental-snapshot-487700000-{slot}-{}.tar.zst", encode_pubkey(&[9; 32]));
        let served = Arc::new(Served::default());
        let (count, target, archive) = (Arc::clone(&served), name.clone(), archive.clone());
        let serve = move |method: Method| {
            let (count, archive) = (Arc::clone(&count), archive.clone());
            // Whoever only asks for the head comes here as well.
            if method == Method::GET {
                count.downloads.fetch_add(1, Ordering::Relaxed);
            }
            let pieces = (0..archive.len().div_ceil(PIECE)).map(move |n| {
                count.pieces.fetch_add(1, Ordering::Relaxed);
                Ok::<_, io::Error>(archive.slice(n * PIECE..archive.len().min((n + 1) * PIECE)))
            });
            async move { Body::from_stream(stream::iter(pieces)) }
        };
        let router = Router::new()
            .route("/incremental-snapshot.tar.bz2", get(move || async move { Redirect::to(&target) }))
            .route(&name, get(serve));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        tokio::spawn(async move {
            let _ = axum::serve(listener, router).await;
        });
        (format!("http://{host}:{port}"), served)
    }

    fn learner(peers: &[&str]) -> (Learner, TempDir) {
        let dir = tempdir().unwrap();
        let db = Arc::new(StateDb::open(dir.path(), 8).unwrap());
        let cfg = SnapshotConfig {
            node_url: String::new(),
            explicit_url: None,
            extra_peers: peers.iter().map(|peer| peer.to_string()).collect(),
            min_speed_mbps: 0.0,
        };
        (Learner::new(db, Arc::new(SubscriptionHub::new()), cfg).unwrap(), dir)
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

        learner.round().await.unwrap();
        assert!(!known(&learner, SLOT + 7));
        assert_eq!(learner.db.blocks_without_results(600).unwrap()[6].told_by, ["127.0.0.1"]);
        assert!(messages.try_recv().is_err());
        // Most of the archive are accounts, and they stayed where they are.
        let pieces = archive.len().div_ceil(PIECE);
        assert!(served.pieces.load(Ordering::Relaxed) < pieces * 2 / 3, "{served:?} of {pieces}");
        // This archive has nothing new any more. The pieces do not tell that: the peer may still be sending some
        // that nobody takes.
        learner.round().await.unwrap();
        assert_eq!(served.downloads.load(Ordering::Relaxed), 1);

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

    #[tokio::test]
    async fn a_second_peer_has_two_archives_for_every_block() {
        let (mut learner, _dir) = learner(&[]);
        for slot in SLOT + 1..=SLOT + 600 {
            record(&learner.db, slot, 1);
        }
        let txs: &[(u8, Option<&[u8]>)] = &[(0, None)];
        let choose = |learner: &Learner, host: &str, slot| {
            let offer = Offer { host: host.to_string(), url: String::new(), slot, compression_hint: None };
            learner.choose(&[offer]).unwrap().is_some()
        };
        let mut read = |learner: &mut Learner, host: &str, slot: u64| {
            let told: Vec<_> = (slot - 299..=slot).map(|slot| (slot, txs)).collect();
            learner.db.hear_results(host, &status_cache(&told, 0)).unwrap();
            learner.read.insert(host.to_string(), (slot, Instant::now()));
        };
        read(&mut learner, "a", SLOT + 300);
        read(&mut learner, "b", SLOT + 300);
        // The next archive but one of the first peer.
        assert!(!choose(&learner, "a", SLOT + 400));
        assert!(choose(&learner, "a", SLOT + 500));
        read(&mut learner, "a", SLOT + 500);
        // Nobody else had this one in time. The one after it is not too late.
        assert!(choose(&learner, "b", SLOT + 600));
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
        let choose = |learner: &Learner, offers: &[Offer]| {
            learner.choose(offers).unwrap().map(|offer| (offer.host, offer.slot))
        };
        // 189 slots are not enough yet.
        assert_eq!(choose(&learner, &[offer("a", SLOT + 190)]), None);
        for slot in SLOT + 191..=SLOT + 500 {
            record(&learner.db, slot, 1);
        }
        let offers = [offer("a", SLOT + 300), offer("b", SLOT + 250), offer("c", SLOT + 300)];
        let long_ago = Instant::now();
        learner.read.insert("a".to_string(), (SLOT, Instant::now()));
        learner.read.insert("c".to_string(), (SLOT, long_ago));
        assert_eq!(choose(&learner, &offers), Some(("c".to_string(), SLOT + 300)));
        learner.read.insert("c".to_string(), (SLOT + 300, Instant::now()));
        assert_eq!(choose(&learner, &offers), Some(("a".to_string(), SLOT + 300)));
        learner.leave("a");
        assert_eq!(choose(&learner, &offers), Some(("b".to_string(), SLOT + 250)));
    }
}
