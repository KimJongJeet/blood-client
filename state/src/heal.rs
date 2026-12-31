//! Keeps the accounts exact: again and again the newest incremental snapshot of a peer goes on top of the
//! stored rows, as the next layer (`exact.rs` says what that means).
//!
//! * We follow the newest base that a peer has, because its layers are the smallest. Peers make their full
//!   snapshots up to an hour apart. Once we stand on the newer base, the layers of those that are behind are left
//!   alone, even if they are newer: they are large, and what only they list is in doubt when we come back.
//! * A peer that has made a new full snapshot offers layers on that one only. But it has one more layer that
//!   ends exactly where the new base begins: the link. Its name follows from the names of the two full
//!   snapshots. It starts from the peer's last full snapshot or from an older one, so we ask for it with
//!   every base that we have followed. It goes first, and it stays on our disk, because we need it once more
//!   if the state goes back to an older slot, as it does when a full snapshot was loaded.
//! * Layers with other bases leave accounts in doubt. So we rather wait for the next one on a base of ours,
//!   or for the link, as long as our exact slot is still recent enough to answer from.
//! * Often the layers of the others have led us past a new base before the first peer offers it. Its link is still
//!   needed: the first layer on that base leaves accounts in doubt, and the link settles them. So it goes to our disk as
//!   soon as somebody has it, because it stays there for some minutes only.
//! * These are other people's validators. So there is one download at a time, the peers with the same file take
//!   turns, and on average it is not more than 8 MB/s. Only while something is wrong it goes faster: at the
//!   start, and if a block is missing.
//! * If nothing follows, we go on asking. As long as we do not know every account, the newest layer starts over
//!   after some minutes. Once we know them all, that would throw them away: they stay as they are and only get
//!   older. After half an hour without a way to the layers of the peers `snapshot.rs` brings in a new full
//!   snapshot, and that takes their place in one step.

use crate::appendvec::parse_appendvec_path_slot;
use crate::db::{Fit, LayerReport, StateDb};
use crate::events::SubscriptionHub;
use crate::exact::{Key, Layer};
use crate::db::fastload::ArchiveFile;
use crate::manifest::{parse_manifest_tar_path, MAX_MANIFEST_BYTES};
use crate::snapshot::{
    fetch_blood_node_peers, head_following_redirects, normalize_peer_base_url, peer_label_from_url,
    persist_manifest, redirects_on_same_host, ChannelReader, HeadProbeOutcome, SnapshotConfig,
};
use anyhow::{bail, Context, Result};
use futures_util::stream::{self, StreamExt};
use reqwest::{redirect::Policy, Client};
use std::cmp::Reverse;
use std::collections::{HashMap, HashSet};
use std::fmt;
use std::fs::{self, File};
use std::io::{self, BufReader, Read, Write};
use std::path::PathBuf;
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::sync::mpsc;
use tokio::time::{sleep, timeout};
use tracing::{info, warn};

/// On average no more than that is downloaded.
const BYTES_PER_SECOND: f64 = 8e6;
/// If the peers are so many slots ahead, their layer is taken at once. It is less than two minutes.
const FAR_BEHIND: u64 = 500;
/// A layer that would leave accounts in doubt is taken if it is so many slots ahead. That is three and a half
/// minutes. The smallest layers come every 300 slots, a new full snapshot takes a minute, and readers get no
/// lists any more if the exact slot is 1,500 slots old.
const PATIENCE: u64 = 1_000;
/// At most so often we go back to an older base because it settles what is in doubt.
const STEP_BACK_EVERY: Duration = Duration::from_secs(900);
/// Between two downloads, even if something is wrong.
const SHORTEST_PAUSE: Duration = Duration::from_secs(20);
/// A link that does not lead on may take so long. Then the next layer goes first.
const LINK_TIMEOUT: Duration = Duration::from_secs(90);
/// Links that stay on the disk, about 330 MB each. One comes every 90 minutes.
const LINKS_KEPT: usize = 8;
/// A peer that has not answered by then does not count in this round.
const ANSWER_TIMEOUT: Duration = Duration::from_secs(4);
/// So many peers from the gossip are asked if the configured ones have nothing, and not more often than this.
const STRANGERS: usize = 64;
const STRANGERS_EVERY: Duration = Duration::from_secs(60);
/// The newest layer of a stranger is not further behind our own chain. The peers make one every 100 or 200 slots.
const STRANGERS_BEHIND: u64 = 5_000;
/// An unpacked layer has 1 to 5 GB.
const MOST_UNPACKED: u64 = 24 << 30;

/// Settings of the loop.
#[derive(Debug, Clone)]
pub struct HealConfig {
    /// `SNAPSHOT_LAYER_DIR`: links are kept here, and layers that lie here already are taken as well. Without
    /// it `layers` next to `STATE_DIR`.
    pub dir: PathBuf,
    /// `SNAPSHOT_LAYER_PAUSE`: seconds from the beginning of one round to the next. A slot takes 0.22 seconds,
    /// and the peers have a new layer every 100 slots.
    pub pause: Duration,
    /// `SNAPSHOT_PEERS`
    pub peers: Vec<String>,
    /// Our own node, whose gossip knows more peers.
    pub node_url: String,
}

impl HealConfig {
    /// `None` if `STATE_HEAL=0`.
    pub fn from_env(db: &StateDb, snapshot: &SnapshotConfig) -> Option<Self> {
        let text = |name: &str| std::env::var(name).ok().map(|v| v.trim().to_string()).filter(|v| !v.is_empty());
        if text("STATE_HEAL").is_some_and(|v| v == "0" || v.eq_ignore_ascii_case("false")) {
            return None;
        }
        let pause = text("SNAPSHOT_LAYER_PAUSE").and_then(|v| v.parse::<f64>().ok());
        Some(Self {
            dir: text("SNAPSHOT_LAYER_DIR")
                .map_or_else(|| db.folder().with_file_name("layers"), PathBuf::from),
            pause: Duration::from_secs_f64(pause.filter(|p| (1.0..=3600.0).contains(p)).unwrap_or(40.0)),
            peers: snapshot.extra_peers.clone(),
            node_url: snapshot.node_url.clone(),
        })
    }
}

/// Waiting times. Tests have shorter ones.
#[derive(Debug, Clone, Copy)]
struct Times {
    /// Between two looks at whether there is something to do.
    look: Duration,
    /// So long nothing has to follow before we start over.
    give_up: Duration,
    /// The same if we know every account, before a new full snapshot is asked for.
    hold_on: Duration,
    /// A download that brings nothing for so long is given up.
    stall: Duration,
}

impl Default for Times {
    fn default() -> Self {
        Self {
            look: Duration::from_secs(5),
            give_up: Duration::from_secs(300),
            hold_on: Duration::from_secs(1800),
            stall: Duration::from_secs(10),
        }
    }
}

/// `incremental-snapshot-<base>-<slot>-<hash>.tar.zst`
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
struct Name {
    base: u64,
    slot: u64,
    /// Hash of the sum of all accounts at `slot`, so it is the same whatever the base is.
    hash: String,
}

impl Name {
    fn parse(file: &str) -> Option<Self> {
        let mut parts = file.strip_prefix("incremental-snapshot-")?.strip_suffix(".tar.zst")?.split('-');
        let name = Self {
            base: parts.next()?.parse().ok()?,
            slot: parts.next()?.parse().ok()?,
            hash: parts.next().filter(|hash| is_hash(hash))?.to_string(),
        };
        (parts.next().is_none() && name.base < name.slot).then_some(name)
    }
}

impl fmt::Display for Name {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "incremental-snapshot-{}-{}-{}.tar.zst", self.base, self.slot, self.hash)
    }
}

fn is_hash(text: &str) -> bool {
    bs58::decode(text).into_vec().is_ok_and(|bytes| bytes.len() == 32)
}

/// Slot and hash of `snapshot-<slot>-<hash>.tar.zst`.
fn full_name(file: &str) -> Option<(u64, String)> {
    let (slot, hash) = file.strip_prefix("snapshot-")?.strip_suffix(".tar.zst")?.split_once('-')?;
    Some((slot.parse().ok()?, is_hash(hash).then(|| hash.to_string())?))
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum Place {
    Disk(PathBuf),
    Peer { label: String, url: String },
}

/// A layer that we could take.
#[derive(Debug, Clone, PartialEq, Eq)]
struct Offer {
    name: Name,
    place: Place,
}

impl Offer {
    fn label(&self) -> &str {
        match &self.place {
            Place::Disk(_) => "disk",
            Place::Peer { label, .. } => label,
        }
    }
}

/// The best of the offers that follow the exact slot: what follows by itself goes before what could leave
/// accounts in doubt, then what does not go back to a base before `stand`, then what starts before the accounts
/// that are in doubt already (`doubt` is the oldest slot at which one of them was right), because it settles them.
/// Then a link goes before the layers that do not lead to a newer base, then the newest base, whose layers are the
/// smallest, then the newest slot. `rested` says which of the peers with the same file had more time since we were
/// there.
fn choose<T: Ord>(
    offers: &[Offer],
    exact_slot: u64,
    stand: u64,
    doubt: Option<u64>,
    fit: impl Fn(&Name) -> Fit,
    rested: impl Fn(&Offer) -> T,
) -> Option<&Offer> {
    let leads_on = |link: &Name| {
        exact_slot > 0
            && offers.iter().any(|next| next.name.base == link.slot && next.name.slot > link.slot)
    };
    offers
        .iter()
        .filter(|offer| offer.name.slot > exact_slot)
        .map(|offer| (fit(&offer.name), offer))
        .filter(|(fit, _)| *fit != Fit::StartsOver)
        .max_by_key(|(fit, offer)| {
            let name = &offer.name;
            let is_here = matches!(offer.place, Place::Disk(_));
            let settles = doubt.is_some_and(|slot| name.base <= slot);
            let goes_on = name.base >= stand || leads_on(name);
            (*fit, goes_on, settles, leads_on(name), name.base, name.slot, is_here, rested(offer))
        })
        .map(|(_, offer)| offer)
}

/// The layers that fit to the time of our own chain, which has come to slot `newest`, and the links that lead to their
/// bases. Any number of hosts can hand out the same made-up file, but our own chain tells which slots there can be.
/// Three hosts in the gossip of mainnet had one that was 306,000 slots ahead.
fn of_now(offers: Vec<Offer>, newest: u64) -> Vec<Offer> {
    let is_of_now = |name: &Name| name.slot <= newest && name.slot + STRANGERS_BEHIND >= newest;
    let layers = offers.iter().filter(|offer| is_of_now(&offer.name));
    let bases: HashSet<u64> = layers.map(|offer| offer.name.base).collect();
    let counts = |offer: &Offer| is_of_now(&offer.name) || bases.contains(&offer.name.slot);
    offers.into_iter().filter(counts).collect()
}

/// A peer that sends less than so many bytes in a second is left. When a layer came in so slowly, many newer ones
/// would be there already.
const SLOWEST: f64 = 1e6;

/// What the loop remembers about a peer.
#[derive(Debug, Clone, Copy, Default)]
struct PeerNote {
    used: Option<Instant>,
    failures: u32,
    leave_until: Option<Instant>,
}

impl PeerNote {
    /// It is left alone for `first`, twice as long with every further failure, but not more than `doublings` times.
    fn failed(&mut self, first: Duration, doublings: u32) {
        self.used = Some(Instant::now());
        self.leave_until = Some(Instant::now() + first * (1 << self.failures.min(doublings)));
        self.failures += 1;
    }

    fn rests(&self) -> bool {
        self.leave_until.is_some_and(|until| Instant::now() < until)
    }
}

/// Tells the subscribers what the layers have changed. That has its own thread, because it can take longer
/// than the next layer does. It ends when the sender is gone.
fn spawn_news(db: Arc<StateDb>, hub: Arc<SubscriptionHub>) -> std::sync::mpsc::Sender<Vec<Key>> {
    let (sender, receiver) = std::sync::mpsc::channel::<Vec<Key>>();
    std::thread::spawn(move || {
        while let Ok(mut news) = receiver.recv() {
            news.extend(receiver.try_iter().flatten());
            if let Err(err) = hub.publish_layer(&db, &news) {
                warn!(error = %format!("{err:#}"), "the subscribers miss what a layer has changed");
            }
        }
    });
    sender
}

struct Healer {
    db: Arc<StateDb>,
    /// Takes the accounts that a layer has changed, see `spawn_news`.
    news: std::sync::mpsc::Sender<Vec<Key>>,
    cfg: HealConfig,
    times: Times,
    /// Follows redirects only where the code does it by hand.
    probe: Client,
    client: Client,
    peers: HashMap<String, PeerNote>,
    /// Files on the disk that could not be read. Maybe somebody is still copying them.
    broken: HashMap<PathBuf, PeerNote>,
    /// Our own database, when it could not take a layer.
    store: PeerNote,
    strangers_asked: Option<Instant>,
    /// Then we went back to an older base the last time.
    stepped_back: Option<Instant>,
    /// The links to the base of the newest layer or to a later one that we have read, each with the accounts that were still in doubt after
    /// it, see `settle_by_link`.
    read_links: HashMap<Name, Arc<HashMap<Key, u64>>>,
    /// The exact slot that nothing follows, for how long, and when we have seen that for the last time.
    nothing_follows: Option<(u64, Duration, Instant)>,
    last_download: Option<Instant>,
    /// The next round is due then.
    next: Instant,
}

/// Runs until it is aborted.
pub async fn run(db: Arc<StateDb>, hub: Arc<SubscriptionHub>, cfg: HealConfig) {
    let mut healer = match Healer::new(db, hub, cfg, Times::default()) {
        Ok(healer) => healer,
        Err(err) => return warn!(error = %format!("{err:#}"), "the heal loop cannot start"),
    };
    info!(
        peers = healer.cfg.peers.len(),
        dir = %healer.cfg.dir.display(),
        pause_seconds = healer.cfg.pause.as_secs_f64(),
        "heal loop started"
    );
    loop {
        if !healer.look().await {
            sleep(healer.times.look).await;
        }
    }
}

impl Healer {
    fn new(
        db: Arc<StateDb>,
        hub: Arc<SubscriptionHub>,
        cfg: HealConfig,
        times: Times,
    ) -> Result<Self> {
        db.take_snapshots_only();
        let client = |policy| {
            Client::builder()
                .redirect(policy)
                .connect_timeout(Duration::from_secs(3))
                .user_agent("blood-state/0.1")
                .build()
        };
        Ok(Self {
            news: spawn_news(Arc::clone(&db), hub),
            db,
            cfg,
            times,
            probe: client(Policy::none())?,
            client: client(redirects_on_same_host())?,
            peers: HashMap::new(),
            broken: HashMap::new(),
            store: PeerNote::default(),
            strangers_asked: None,
            stepped_back: None,
            read_links: HashMap::new(),
            nothing_follows: None,
            last_download: None,
            next: Instant::now(),
        })
    }

    /// Looks whether there is something to do, and does it. `true` if the next look should follow at once.
    async fn look(&mut self) -> bool {
        // A block that was read while a new layer became visible does not know the address tables of that.
        if let Err(err) = self.db.name_open_accounts(None) {
            warn!(error = %format!("{err:#}"), "the accounts of some blocks stay unknown");
        }
        if Instant::now() < self.next && !self.is_urgent() {
            return false;
        }
        match self.round().await {
            // The first layer on the new base is there already.
            Ok(leads_on) => leads_on,
            Err(err) => {
                let why = format!("{err:#}");
                warn!(error = %why, exact_slot = self.db.exact_slot(), "no new snapshot layer");
                self.db.update_heal_status(|status| status.last_error = Some(why));
                false
            }
        }
    }

    /// Something is wrong that a layer would mend, so it is worth asking the peers more often.
    fn is_urgent(&self) -> bool {
        let exact = self.db.exact_slot();
        exact == 0
            || self.db.missing_block().is_some()
            || self.db.indexed_slot() > exact + 2 * FAR_BEHIND
    }

    /// Whether this layer would mend it.
    fn mends(&self, name: &Name) -> bool {
        let exact = self.db.exact_slot();
        exact == 0
            || name.slot > exact + FAR_BEHIND
            || self.db.missing_block().is_some_and(|slot| slot <= name.slot)
    }

    /// Takes one layer if there is a new one. `true` if the next one should follow at once.
    async fn round(&mut self) -> Result<bool> {
        if self.store.rests() {
            return Ok(false);
        }
        let began = Instant::now();
        let (exact, starts) = (self.db.exact_slot(), self.db.link_starts());
        let mut offers = self.on_disk();
        offers.extend(self.offers_of_peers(exact, &starts).await);
        let mut chosen = self.best(&offers, exact);
        let may_ask = self.strangers_asked.is_none_or(|at| at.elapsed() >= STRANGERS_EVERY);
        // Before the first block nobody can say which of them is right.
        let newest = self.db.indexed_slot();
        if chosen.is_none() && may_ask && newest > 0 {
            self.strangers_asked = Some(Instant::now());
            offers.extend(of_now(self.offers_of_strangers(exact, &starts).await, newest));
            chosen = self.best(&offers, exact);
        }
        if chosen.as_ref().is_some_and(|offer| self.can_wait(offer, &offers, exact)) {
            return Ok(false);
        }
        let mut starts_over = false;
        if chosen.is_none() && offers.iter().any(|offer| offer.name.slot > exact) {
            let waited = self.count_refusal(exact);
            if self.db.covers_all() {
                self.ask_for_full(exact, waited);
            } else {
                starts_over = waited >= self.times.give_up;
            }
            if starts_over {
                chosen =
                    choose(&offers, exact, 0, None, |_| Fit::Clean, |o| Reverse(self.note(o).used)).cloned();
            } else {
                self.db.update_heal_status(|status| {
                    status.last_error = Some(format!("no layer follows the exact slot {exact}"));
                });
            }
        }
        let Some(offer) = chosen else {
            return Ok(false);
        };
        let leads_on = offers.iter().any(|next| next.name.base == offer.name.slot);
        let steps_back = !leads_on && offer.name.base < self.stand(&offers, exact);
        let is_quick = leads_on || matches!(offer.place, Place::Disk(_));
        if Instant::now() < self.next && !is_quick {
            let rested = self.last_download.is_none_or(|at| at.elapsed() >= SHORTEST_PAUSE);
            if !(rested && self.mends(&offer.name)) {
                return Ok(false);
            }
        }

        let bytes = match self.take(&offer, leads_on, starts_over.then_some(exact), began).await {
            Ok(bytes) => bytes,
            // The disk is full, or something like that. Another file would end the same way.
            Err(err) if err.chain().any(|cause| cause.is::<rocksdb::Error>()) => {
                self.store.failed(self.times.look, 4);
                return Err(err.context(format!("{} could not be written", offer.name)));
            }
            Err(err) => {
                // If a full snapshot has come in meanwhile, the peer has done nothing wrong.
                if self.db.exact_slot() == exact {
                    self.blame(&offer);
                }
                return Err(err.context(format!("{} from {}", offer.name, offer.label())));
            }
        };
        self.store = PeerNote::default();
        if steps_back {
            self.stepped_back = Some(began);
        }
        self.has_loaded(&offer, bytes, began);
        if !leads_on {
            self.next = self.next.max(began + self.cfg.pause);
            // The layer counts all the same.
            if let Err(err) = self.settle_by_link().await {
                warn!(error = %format!("{err:#}"), "the accounts in doubt stay so");
            } else if let Err(err) = self.keep_link(&offers).await {
                warn!(error = %format!("{err:#}"), "the link to the next base is not here yet");
            }
        }
        Ok(leads_on)
    }

    fn has_loaded(&mut self, offer: &Offer, bytes: u64, began: Instant) {
        if let Place::Peer { label, .. } = &offer.place {
            self.last_download = Some(began);
            self.peers.insert(label.clone(), PeerNote { used: Some(began), ..PeerNote::default() });
            // What was loaded in a hurry is waited for later.
            let paid = Duration::from_secs_f64(bytes as f64 / BYTES_PER_SECOND);
            self.next = (self.next.max(began) + paid).min(began + 10 * self.cfg.pause);
        }
    }

    /// Looks up the accounts in doubt in a link that ends at the base of the newest layer. If nobody has one now, a peer
    /// that comes to this base later will. If some stay in doubt, the next round tries one that begins earlier.
    async fn settle_by_link(&mut self) -> Result<()> {
        let (base, lost) = self.db.in_doubt();
        self.read_links.retain(|link, _| link.slot >= base);
        if lost.is_empty() || !self.db.covers_all() {
            return Ok(());
        }
        let began = Instant::now();
        let Some((link, Unpacked { layer, bytes, .. })) = self.link_to(base, &lost).await? else {
            return Ok(());
        };
        let db = Arc::clone(&self.db);
        let settled = tokio::task::spawn_blocking(move || db.settle_by_link(&layer)).await??;
        let left = self.db.in_doubt().1;
        info!(
            base = link.name.base,
            slot = base,
            from = link.label(),
            accounts = settled,
            still_in_doubt = left.len(),
            megabytes = bytes / 1_000_000,
            seconds = began.elapsed().as_secs_f64(),
            "the link settles accounts in doubt"
        );
        self.read_links.insert(link.name, left);
        Ok(())
    }

    /// Puts the link to the new base of a peer on our disk, if normal layers have led us there or past it. We need it
    /// when we come to that base, and whenever accounts are in doubt later on.
    async fn keep_link(&mut self, offers: &[Offer]) -> Result<()> {
        let passed = self.db.layer_base().max(1)..=self.db.exact_slot();
        let bases = offers.iter().map(|offer| offer.name.base);
        let Some(base) = bases.filter(|base| passed.contains(base)).max() else {
            return Ok(());
        };
        if self.on_disk().iter().any(|link| link.name.slot == base) {
            return Ok(());
        }
        if let Some((link, unpacked)) = self.link_to(base, &HashMap::new()).await? {
            info!(
                base = link.name.base,
                slot = base,
                from = link.label(),
                megabytes = unpacked.bytes / 1_000_000,
                "the link to the next base is kept"
            );
            // Not again and again if the disk does not take it.
            self.read_links.entry(link.name).or_default();
        }
        Ok(())
    }

    /// A link that ends at `base`, from our disk or from somebody who has it, and then it stays on our disk. It must be
    /// new to one of the accounts in doubt, `lost`, which are there with the slots at which they were right.
    async fn link_to(&mut self, base: u64, lost: &HashMap<Key, u64>) -> Result<Option<(Offer, Unpacked)>> {
        let mut starts = self.db.link_starts();
        starts.retain(|start| *start < base);
        let read = self.read_links.clone();
        let is_new = |link: &Offer| {
            let left = read.get(&link.name);
            let is_new = |left: &HashMap<_, _>| lost.iter().any(|(key, since)| left.get(key) != Some(since));
            link.name.slot == base && left.is_none_or(|left| is_new(left))
        };
        let mut links = self.on_disk();
        links.retain(is_new);
        if links.is_empty() && !starts.is_empty() {
            links = self.offers_of_peers(base - 1, &starts).await;
            links.retain(is_new);
            let may_ask = self.strangers_asked.is_none_or(|at| at.elapsed() >= STRANGERS_EVERY);
            if links.is_empty() && !lost.is_empty() && may_ask {
                self.strangers_asked = Some(Instant::now());
                links = self.offers_of_strangers(base - 1, &starts).await;
                links.retain(is_new);
            }
        }
        // It knows an account that it does not list only if ours was right at its base or later.
        let doubt = lost.values().min().copied();
        let settles = |link: &Offer| doubt.is_none_or(|slot| link.name.base <= slot);
        let order = |link: &&Offer| (settles(link), link.name.base, Reverse(self.note(link).used));
        let Some(link) = links.iter().max_by_key(order).cloned() else {
            return Ok(None);
        };
        let began = Instant::now();
        let fetched = timeout(LINK_TIMEOUT, self.fetch(&link, true)).await;
        match fetched.unwrap_or_else(|_| bail!("it takes more than {} seconds", LINK_TIMEOUT.as_secs())) {
            Ok(unpacked) => {
                self.has_loaded(&link, unpacked.bytes, began);
                Ok(Some((link, unpacked)))
            }
            Err(err) => {
                self.blame(&link);
                Err(err.context(format!("{} from {}", link.name, link.label())))
            }
        }
    }

    /// There are newer layers, but none follows `exact`. Returns for how long that has been so. A time in which
    /// nobody had anything newer does not count: whoever comes back then may have what follows.
    fn count_refusal(&mut self, exact: u64) -> Duration {
        let now = Instant::now();
        let waited = match self.nothing_follows {
            Some((slot, waited, seen)) if slot == exact => waited + (now - seen).min(12 * self.times.look),
            _ => Duration::ZERO,
        };
        self.nothing_follows = Some((exact, waited, now));
        waited
    }

    /// We know every account at `exact`. That stays, however old it gets, until a new full snapshot is in.
    fn ask_for_full(&self, exact: u64, waited: Duration) {
        // On a full snapshot that has no layer yet nobody relies, so the next one may come sooner.
        let is_bare = exact == self.db.full_slot();
        let patience = if is_bare { self.times.give_up } else { self.times.hold_on };
        if waited >= patience && !self.db.is_stranded() {
            warn!(
                exact_slot = exact,
                minutes = waited.as_secs() / 60,
                "no layer of any peer follows any more, a new full snapshot is needed"
            );
            self.db.note_stranded(exact);
        }
    }

    fn note(&self, offer: &Offer) -> PeerNote {
        self.peers.get(offer.label()).copied().unwrap_or_default()
    }

    fn best(&self, offers: &[Offer], exact: u64) -> Option<Offer> {
        let stand = self.stand(offers, exact);
        // The base on which we stand has not settled it.
        let doubt = self.db.oldest_doubt().map(|slot| slot.min(stand.saturating_sub(1)));
        let goes_on = if doubt.is_some() && self.can_step_back() { 0 } else { stand };
        let rested = |offer: &Offer| Reverse(self.note(offer).used);
        choose(offers, exact, goes_on, doubt, |name| self.fit(name), rested).cloned()
    }

    fn can_step_back(&self) -> bool {
        self.stepped_back.is_none_or(|at| at.elapsed() >= STEP_BACK_EVERY)
    }

    /// The base on which we stand: that of the newest layer, or the exact slot itself if a link has led to it.
    fn stand(&self, offers: &[Offer], exact: u64) -> u64 {
        let is_base = |offer: &Offer| {
            offer.name.base == exact || offer.name.slot == exact && matches!(offer.place, Place::Disk(_))
        };
        if offers.iter().any(is_base) { exact } else { self.db.layer_base() }
    }

    fn fit(&self, name: &Name) -> Fit {
        self.db.layer_fit(name.base, name.slot)
    }

    /// Whether to leave the best offer for now, because something may come that leaves nothing in doubt: the
    /// next layer on a base of ours, or the link to the new full snapshot of a peer. Nor do we go back to an
    /// older base so soon, unless it settles what is in doubt: its layers are the big ones.
    fn can_wait(&self, offer: &Offer, offers: &[Offer], exact: u64) -> bool {
        let is_early = offer.name.slot <= exact + PATIENCE;
        let leads_on = offers.iter().any(|next| next.name.base == offer.name.slot);
        if !leads_on && offer.name.base < self.stand(offers, exact) {
            let settles = self.db.oldest_doubt().is_some_and(|slot| offer.name.base <= slot);
            if !(settles && self.can_step_back()) {
                return is_early;
            }
        }
        match self.fit(&offer.name) {
            Fit::Clean | Fit::StartsOver => false,
            Fit::Above | Fit::Below => is_early,
            // The link on our disk settles them at once. Otherwise it depends on whether a peer follows us still.
            Fit::Beside => {
                let is_here = |other: &Offer| matches!(other.place, Place::Disk(_));
                let has_link = offers.iter().any(|link| is_here(link) && link.name.slot == offer.name.base);
                let follows = |other: &Offer| !is_here(other) && self.db.has_followed(other.name.base);
                is_early && !has_link && offers.iter().any(follows)
            }
        }
    }

    fn blame(&mut self, offer: &Offer) {
        let note = match &offer.place {
            Place::Disk(path) => self.broken.entry(path.clone()).or_default(),
            Place::Peer { label, .. } => self.peers.entry(label.clone()).or_default(),
        };
        note.failed(self.times.look, 7);
    }

    /// Layers that lie on our disk.
    fn on_disk(&self) -> Vec<Offer> {
        let files = fs::read_dir(&self.cfg.dir).into_iter().flatten().flatten();
        files
            .map(|file| file.path())
            .filter(|path| !self.broken.get(path).is_some_and(PeerNote::rests))
            .filter_map(|path| {
                let name = Name::parse(path.file_name()?.to_str()?)?;
                Some(Offer { name, place: Place::Disk(path) })
            })
            .collect()
    }

    async fn offers_of_peers(&self, exact: u64, starts: &[u64]) -> Vec<Offer> {
        let peers: Vec<String> = self
            .cfg
            .peers
            .iter()
            .filter_map(|peer| normalize_peer_base_url(peer))
            .filter(|peer| !self.peers.get(&peer_label_from_url(peer)).is_some_and(PeerNote::rests))
            .collect();
        self.ask(peers, exact, starts).await
    }

    /// Peers that only the gossip knows. Their file counts if two of them have it, or one of our own peers.
    async fn offers_of_strangers(&self, exact: u64, starts: &[u64]) -> Vec<Offer> {
        let Ok(known) = fetch_blood_node_peers(&self.client, &self.cfg.node_url).await else {
            return Vec::new();
        };
        let mut peers: Vec<_> = known.into_iter().map(|peer| (peer.rtt_ms, peer.base_url)).collect();
        peers.sort_by(|a, b| a.0.total_cmp(&b.0));
        peers.truncate(STRANGERS);
        let found = self.ask(peers.into_iter().map(|(_, url)| url).collect(), exact, starts).await;
        let mut hosts: HashMap<&Name, HashSet<&str>> = HashMap::new();
        for offer in &found {
            let host = offer.label().split(':').next().unwrap_or_default();
            hosts.entry(&offer.name).or_default().insert(host);
        }
        found.iter().filter(|offer| hosts[&offer.name].len() > 1).cloned().collect()
    }

    async fn ask(&self, peers: Vec<String>, exact: u64, starts: &[u64]) -> Vec<Offer> {
        let answers = stream::iter(peers).map(|peer| {
            let probe = self.probe.clone();
            async move {
                timeout(ANSWER_TIMEOUT, offers_of(&probe, &peer, exact, starts)).await.unwrap_or_default()
            }
        });
        answers.buffer_unordered(16).concat().await
    }

    /// Gets a layer and applies it. Returns how many bytes it had.
    async fn take(
        &self,
        offer: &Offer,
        is_link: bool,
        start_over_from: Option<u64>,
        began: Instant,
    ) -> Result<u64> {
        let Unpacked { layer, manifest, bytes } = self.fetch(offer, is_link).await?;
        let fetched = began.elapsed();
        let (db, slot) = (Arc::clone(&self.db), offer.name.slot);
        let mut report: LayerReport = tokio::task::spawn_blocking(move || {
            let report = db.apply_layer_from(layer, start_over_from)?;
            persist_manifest(&db, slot, &manifest)?;
            anyhow::Ok(report)
        })
        .await
        .context("applying the layer panicked")??;
        let _ = self.news.send(std::mem::take(&mut report.news));

        let seconds = (fetched + report.visible).as_secs_f64();
        info!(
            base = offer.name.base,
            slot,
            from = offer.label(),
            is_link,
            accounts = report.accounts,
            changed = report.changed,
            closed = report.closed,
            silent = report.silent,
            as_before = report.as_before,
            lost = report.lost,
            untold = report.untold.len(),
            started_over = report.started_over,
            megabytes = bytes / 1_000_000,
            fetch_seconds = fetched.as_secs_f64(),
            seconds,
            write_seconds = report.written.as_secs_f64(),
            "snapshot layer applied"
        );
        self.db.update_heal_status(|status| {
            status.rounds += 1;
            status.last_peer = Some(offer.label().to_string());
            status.last_error = None;
            status.last_at = Instant::now().checked_sub(report.written);
            status.last_seconds = seconds;
            status.last_write_seconds = report.written.as_secs_f64();
            status.last_bytes = bytes;
            status.accounts = report.accounts as u64;
            status.changed = report.changed as u64;
            status.closed += report.closed as u64;
            status.silent += report.silent as u64;
            status.silent_now = report.silent as u64;
            status.as_before = report.as_before as u64;
            status.untold += report.untold.len() as u64;
            if let Some(key) = report.untold.first() {
                status.untold_example = Some(bs58::encode(key).into_string());
            }
        });
        Ok(bytes)
    }

    async fn fetch(&self, offer: &Offer, keep: bool) -> Result<Unpacked> {
        let name = offer.name.clone();
        let url = match &offer.place {
            Place::Disk(path) => {
                let source = ArchiveFile::open(path)?;
                let bytes = fs::metadata(path)?.len();
                let unpacked = tokio::task::spawn_blocking(move || unpack(source, &name)).await?;
                return unpacked.map(|unpacked| Unpacked { bytes, ..unpacked });
            }
            Place::Peer { url, .. } => url,
        };
        let response = self.client.get(url).send().await?.error_for_status()?;
        let size = response.content_length();
        let kept = keep.then(|| self.cfg.dir.join(name.to_string()));
        let part = kept.as_ref().map(|path| path.with_extension("part"));
        let copy = part.as_deref().and_then(|part| {
            let file = fs::create_dir_all(&self.cfg.dir).and_then(|()| File::create(part));
            file.map_err(|err| warn!(error = %err, file = %part.display(), "the link is not kept")).ok()
        });
        let is_copied = copy.is_some();
        let (send, receive) = mpsc::channel(64);
        let source = Copied { source: ChannelReader::new(receive), copy };
        let reader = tokio::task::spawn_blocking(move || unpack(source, &name));

        let mut body = response.bytes_stream();
        let mut bytes = 0;
        let mut window = (Instant::now(), 0);
        loop {
            let Ok(piece) = timeout(self.times.stall, body.next()).await else {
                bail!("nothing came for {} seconds after {bytes} bytes", self.times.stall.as_secs_f64());
            };
            let Some(piece) = piece else { break };
            let piece = piece.with_context(|| format!("the download broke after {bytes} bytes"))?;
            bytes += piece.len() as u64;
            let (took, came) = (window.0.elapsed(), bytes - window.1);
            if took >= self.times.stall {
                if (came as f64) < SLOWEST * took.as_secs_f64() {
                    bail!("only {came} bytes came in {} seconds", took.as_secs_f64());
                }
                window = (Instant::now(), bytes);
            }
            // The reader has found something wrong, and says it below.
            if send.send(Ok(piece)).await.is_err() {
                break;
            }
        }
        drop(send);
        let unpacked = reader.await.context("unpacking the layer panicked")??;
        if size.is_some_and(|size| size != bytes) {
            bail!("the download ended after {bytes} of {size:?} bytes");
        }
        if let (Some(kept), Some(part), true) = (&kept, &part, is_copied) {
            if fs::metadata(part).map_or(true, |copy| copy.len() != bytes) {
                let _ = fs::remove_file(part);
                return Ok(Unpacked { bytes, ..unpacked });
            }
            match fs::rename(part, kept) {
                Ok(()) => self.forget_old_links(),
                Err(err) => warn!(error = %err, file = %kept.display(), "the link is not kept"),
            }
        }
        Ok(Unpacked { bytes, ..unpacked })
    }

    fn forget_old_links(&self) {
        let mut links = self.on_disk();
        links.sort_by_key(|link| Reverse(link.name.slot));
        for link in links.iter().skip(LINKS_KEPT) {
            if let Place::Disk(path) = &link.place {
                let _ = fs::remove_file(path);
            }
        }
    }
}

/// The newest layer of a peer. If its base is above the exact slot, also the link from there or from the base
/// that we follow, if the peer has it.
async fn offers_of(probe: &Client, peer: &str, exact: u64, starts: &[u64]) -> Vec<Offer> {
    let label = peer_label_from_url(peer);
    let ask = |url: String| async move {
        match head_following_redirects(probe, &url).await {
            HeadProbeOutcome::Found { final_url, name, .. } => Some((final_url, name)),
            _ => None,
        }
    };
    let offer = |name, url| Offer { name, place: Place::Peer { label: label.clone(), url } };

    let Some((url, file)) = ask(format!("{peer}/incremental-snapshot.tar.bz2")).await else {
        return Vec::new();
    };
    let Some(name) = Name::parse(&file) else {
        return Vec::new();
    };
    let new_base = name.base;
    let mut found = vec![offer(name, url)];
    if new_base <= exact || starts.is_empty() {
        return found;
    }
    let Some((url, file)) = ask(format!("{peer}/snapshot.tar.bz2")).await else {
        return found;
    };
    let Some((slot, hash)) = full_name(&file).filter(|(slot, _)| *slot > exact) else {
        return found;
    };
    for &start in starts {
        let link = Name { base: start, slot, hash: hash.clone() };
        let folder = &url[..url.rfind('/').map_or(0, |at| at + 1)];
        if let Some((url, _)) = ask(format!("{folder}{link}")).await {
            found.push(offer(link, url));
        }
    }
    found
}

struct Unpacked {
    layer: Layer,
    manifest: Vec<u8>,
    bytes: u64,
}

/// Writes down what is read, as long as the disk takes it.
struct Copied<R> {
    source: R,
    copy: Option<File>,
}

impl<R: Read> Read for Copied<R> {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        let n = self.source.read(buf)?;
        // The layer itself is worth more than its copy.
        if let Some(Err(err)) = self.copy.as_mut().map(|copy| copy.write_all(&buf[..n])) {
            warn!(error = %err, "the link is not kept");
            self.copy = None;
        }
        Ok(n)
    }
}

/// Reads an incremental snapshot to its end.
fn unpack(source: impl Read, name: &Name) -> Result<Unpacked> {
    let source = BufReader::with_capacity(1 << 20, source);
    let mut archive = tar::Archive::new(zstd::stream::read::Decoder::with_buffer(source)?);
    let mut layer = Layer::new(name.base, name.slot);
    let mut manifest = None;
    let mut unpacked = 0;
    for entry in archive.entries()? {
        let mut entry = entry.context("the archive is broken")?;
        if !entry.header().entry_type().is_file() {
            continue;
        }
        let path = entry.path()?.to_string_lossy().into_owned();
        let label = parse_appendvec_path_slot(&path);
        let is_manifest = parse_manifest_tar_path(&path) == Some(name.slot);
        if label.is_none() && !is_manifest {
            continue;
        }
        unpacked += entry.size();
        if unpacked > MOST_UNPACKED || is_manifest && entry.size() > MAX_MANIFEST_BYTES as u64 {
            bail!("{path} makes the archive too large");
        }
        let mut body = Vec::with_capacity(entry.size() as usize);
        entry.read_to_end(&mut body).with_context(|| format!("{path} is broken"))?;
        match label {
            Some(label) => layer.add_file(label, body)?,
            None => manifest = Some(body),
        }
    }
    // Two empty blocks end a tar. The first one has ended the loop above. Without the second it is cut off.
    let rest = io::copy(&mut archive.into_inner(), &mut io::sink()).context("the archive is broken")?;
    if rest < 512 {
        bail!("the archive has no end");
    }
    let manifest = manifest.context("the archive has no bank manifest of its slot")?;
    Ok(Unpacked { layer, manifest, bytes: 0 })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::exact::tests::{account, file};
    use crate::exact::Touches;
    use crate::exact_tests::record;
    use crate::solana::AddressTableLookup;
    use crate::types::{StoredAccount, StoredBlock};
    use axum::body::Body;
    use axum::extract::State;
    use axum::http::{header, StatusCode, Uri};
    use axum::response::{IntoResponse, Response};
    use std::collections::BTreeMap;
    use std::sync::Mutex;

    /// Some hash for a slot, the same one for every base.
    fn hash(slot: u64) -> String {
        let mut bytes = [7u8; 32];
        bytes[..8].copy_from_slice(&slot.to_le_bytes());
        bs58::encode(bytes).into_string()
    }

    fn name(base: u64, slot: u64) -> Name {
        Name { base, slot, hash: hash(slot) }
    }

    fn full(slot: u64) -> String {
        format!("snapshot-{slot}-{}.tar.zst", hash(slot))
    }

    fn at(base: u64, slot: u64, peer: &str) -> Offer {
        let place = Place::Peer { label: peer.into(), url: format!("http://{peer}/{}", name(base, slot)) };
        Offer { name: name(base, slot), place }
    }

    #[test]
    fn only_whole_names_count() {
        let good = name(100, 200).to_string();
        assert_eq!(Name::parse(&good), Some(name(100, 200)));
        let bad = [
            good.replace("100-200", "200-100"),
            good.replace(".zst", ".bz2"),
            good.replace("incremental-", ""),
            good.replace("-200-", "-200-3-"),
            good.replace("-200-", "-200-../"),
            format!("incremental-snapshot-1-2-{}.tar.zst", "a".repeat(20)),
            format!("{good}.part"),
        ];
        for bad in bad {
            assert_eq!(Name::parse(&bad), None, "{bad}");
        }
        assert_eq!(full_name(&full(200)), Some((200, hash(200))));
        assert_eq!(full_name("snapshot-200-x.tar.zst"), None);
    }

    #[test]
    fn the_smallest_layer_that_follows_is_taken_and_links_go_first() {
        // We are at 150 and follow the base 100.
        let fit = |name: &Name| match name.base {
            100 | 150 => Fit::Clean,
            101..150 => Fit::Beside,
            _ => Fit::StartsOver,
        };
        let pick = |offers: &[Offer]| {
            choose(offers, 150, 0, None, fit, |_| 0).map(|o| (o.name.base, o.name.slot, o.label().to_string()))
        };
        let own = |base, slot, peer: &str| Some((base, slot, peer.to_string()));
        assert_eq!(pick(&[]), None);
        assert_eq!(pick(&[at(100, 150, "a"), at(100, 140, "b")]), None);
        assert_eq!(pick(&[at(100, 170, "a"), at(100, 180, "b"), at(50, 190, "c")]), own(100, 180, "b"));
        // A base in between could leave accounts in doubt.
        assert_eq!(pick(&[at(100, 170, "a"), at(120, 180, "b")]), own(100, 170, "a"));
        assert_eq!(pick(&[at(50, 170, "a"), at(120, 180, "b")]), own(120, 180, "b"));
        // The link leads to the new base of peer b.
        let link = at(100, 160, "b");
        assert_eq!(pick(&[at(100, 170, "a"), link.clone(), at(160, 180, "b")]), own(100, 160, "b"));
        assert_eq!(pick(&[at(100, 170, "a"), link, at(161, 180, "b")]), own(100, 170, "a"));
        // Nothing follows.
        assert_eq!(pick(&[at(160, 180, "b"), at(50, 190, "c")]), None);

        // At the very beginning everything will do, and the newest base is the fastest.
        let first = [at(100, 160, "a"), at(160, 180, "b"), at(50, 190, "c")];
        assert_eq!(choose(&first, 0, 0, None, |_| Fit::Clean, |_| 0), Some(&first[1]));
        // A layer that starts before the accounts in doubt settles them.
        assert_eq!(choose(&first, 0, 0, Some(110), |_| Fit::Clean, |_| 0), Some(&first[0]));
        // But not if it leads back to an older base.
        let stand = first[1].name.base;
        assert_eq!(choose(&first, 0, stand, Some(110), |_| Fit::Clean, |_| 0), Some(&first[1]));
        // Peers with the same file take turns, and a file on the disk costs nobody anything.
        let same = [at(100, 170, "a"), at(100, 170, "b"), at(100, 170, "c")];
        assert_eq!(choose(&same, 150, 0, None, fit, |o| o.label() == "b"), Some(&same[1]));
        let disk = Offer { place: Place::Disk("x".into()), ..same[0].clone() };
        let with_disk = [same[0].clone(), disk.clone(), same[1].clone()];
        assert_eq!(choose(&with_disk, 150, 0, None, fit, |o| o.label() == "b"), Some(&disk));
    }

    fn archive(slot: u64, accounts: &[(Key, StoredAccount)]) -> Vec<u8> {
        let mut tar = tar::Builder::new(Vec::new());
        let mut put = |path: String, body: &[u8]| {
            let mut head = tar::Header::new_gnu();
            head.set_size(body.len() as u64);
            head.set_mode(0o644);
            tar.append_data(&mut head, path, body).unwrap();
        };
        put("version".into(), b"1.2.0");
        put(format!("snapshots/{slot}/{slot}"), b"a bank");
        for (i, part) in accounts.chunks(2).enumerate() {
            put(format!("accounts/{}.{i}", slot - 1), &file(part));
        }
        zstd::encode_all(&tar.into_inner().unwrap()[..], 1).unwrap()
    }

    #[derive(Default)]
    struct Files {
        by_name: BTreeMap<String, Vec<u8>>,
        /// `/incremental-snapshot.tar.bz2` and `/snapshot.tar.bz2`
        newest: BTreeMap<String, String>,
        asked: Vec<String>,
        /// The connection breaks after half of the next file.
        breaks: bool,
        /// Only a byte comes now and then.
        trickles: bool,
    }

    /// A peer with some files. It breaks off, or has something else inside, on demand.
    struct Peer {
        addr: String,
        files: Arc<Mutex<Files>>,
        server: tokio::task::JoinHandle<()>,
    }

    impl Drop for Peer {
        fn drop(&mut self) {
            self.server.abort();
        }
    }

    impl Peer {
        async fn start() -> Self {
            Self::start_on("127.0.0.1").await
        }

        async fn start_on(host: &str) -> Self {
            let files = Arc::new(Mutex::new(Files::default()));
            let app = axum::Router::new().fallback(Self::answer).with_state(Arc::clone(&files));
            let listener = tokio::net::TcpListener::bind((host, 0)).await.unwrap();
            let addr = listener.local_addr().unwrap().to_string();
            let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
            Self { addr, files, server }
        }

        async fn answer(State(files): State<Arc<Mutex<Files>>>, method: axum::http::Method, uri: Uri) -> Response {
            let mut files = files.lock().unwrap();
            let path = uri.path().trim_start_matches('/').to_string();
            if let Some(to) = files.newest.get(&path) {
                return (StatusCode::FOUND, [(header::LOCATION, format!("/{to}"))]).into_response();
            }
            let Some(body) = files.by_name.get(&path).cloned() else {
                return StatusCode::NOT_FOUND.into_response();
            };
            let size = [(header::CONTENT_LENGTH, body.len().to_string())];
            if method == axum::http::Method::HEAD {
                return (size, Body::empty()).into_response();
            }
            files.asked.push(path);
            if std::mem::take(&mut files.breaks) {
                let half = bytes::Bytes::copy_from_slice(&body[..body.len() / 2]);
                let pieces = [Ok(half), Err(io::Error::other("the connection breaks"))];
                return (size, Body::from_stream(stream::iter(pieces))).into_response();
            }
            if files.trickles {
                let bytes = stream::iter(body).then(|byte| async move {
                    sleep(Duration::from_millis(50)).await;
                    Ok::<_, io::Error>(bytes::Bytes::copy_from_slice(&[byte]))
                });
                return (size, Body::from_stream(bytes)).into_response();
            }
            (size, body).into_response()
        }

        /// From now on this is the newest layer of the peer.
        fn offer(&self, base: u64, slot: u64, accounts: &[(Key, StoredAccount)]) {
            let mut files = self.files.lock().unwrap();
            let file = name(base, slot).to_string();
            files.by_name.insert(file.clone(), archive(slot, accounts));
            files.by_name.entry(full(base)).or_default();
            files.newest.insert("incremental-snapshot.tar.bz2".into(), file);
            files.newest.insert("snapshot.tar.bz2".into(), full(base));
        }

        /// It has this one too, but one has to know the name.
        fn keep(&self, base: u64, slot: u64, accounts: &[(Key, StoredAccount)]) {
            let file = name(base, slot).to_string();
            self.files.lock().unwrap().by_name.insert(file, archive(slot, accounts));
        }

        fn asked(&self) -> Vec<String> {
            std::mem::take(&mut self.files.lock().unwrap().asked)
        }
    }

    struct Bench {
        _folder: tempfile::TempDir,
        db: Arc<StateDb>,
        hub: Arc<SubscriptionHub>,
        healer: Healer,
    }

    fn bench(peers: &[&Peer]) -> Bench {
        let folder = tempfile::tempdir().unwrap();
        let db = Arc::new(StateDb::open(&folder.path().join("db"), 8).unwrap());
        let cfg = HealConfig {
            dir: folder.path().join("layers"),
            pause: Duration::ZERO,
            peers: peers.iter().map(|peer| peer.addr.clone()).collect(),
            node_url: String::new(),
        };
        let times = Times {
            look: Duration::ZERO,
            give_up: Duration::from_secs(3600),
            hold_on: Duration::from_secs(3600),
            stall: Duration::from_secs(5),
        };
        let hub = Arc::new(SubscriptionHub::new());
        let mut healer = Healer::new(Arc::clone(&db), Arc::clone(&hub), cfg, times).unwrap();
        healer.next = Instant::now();
        Bench { _folder: folder, db, hub, healer }
    }

    impl Bench {
        async fn round(&mut self) -> Result<bool> {
            self.healer.next = Instant::now();
            self.healer.round().await
        }

        /// Lamports of the accounts that are exact at the exact slot, 0 for a closed one, `None` if it is not exact.
        fn exact(&self, keys: &[Key]) -> (u64, Vec<Option<u64>>) {
            let batch = self.db.read_exact(keys).unwrap();
            let value = |a: &crate::exact::ExactAccount| a.exact.then(|| a.row.as_ref().map_or(0, |r| r.lamports));
            (batch.exact_slot, batch.accounts.iter().map(value).collect())
        }

        fn load_full(&self, slot: u64, accounts: &[(Key, StoredAccount)]) {
            self.db.bulk_put_snapshot_batch(accounts).unwrap();
            self.db.set_full_slot(slot).unwrap();
        }

        /// The accounts of a block with one transaction that names some by themselves and some by a table.
        fn touches(&self, slot: u64, keys: &[Key], in_tables: &[(Key, u8)]) -> Touches {
            let lookups = in_tables.iter().map(|(table, index)| AddressTableLookup {
                account_key: *table,
                writable_indexes: vec![*index],
                readonly_indexes: Vec::new(),
            });
            let writable = [&[[0xEE; 32]], keys].concat();
            let tx = crate::exact_tests::tx(&writable, lookups.collect(), Vec::new());
            self.db.touches_of(slot, slot - 1, &[7; 32], [Some(&tx)].into_iter())
        }

        fn put(&self, touches: &Touches) {
            let block = StoredBlock {
                slot: touches.slot,
                blockhash: format!("x{}", touches.slot),
                parent_slot: touches.parent,
                block_time: 1,
                tx_count: 1,
                signatures: Vec::new(),
            };
            self.db.put_block_with_touches(&block, &[], &[], Some(touches)).unwrap();
        }

        fn record(&self, slot: u64, keys: &[Key]) {
            self.put(&self.touches(slot, keys, &[]));
        }
    }

    const A: Key = [1; 32];
    const B: Key = [2; 32];
    const C: Key = [3; 32];
    const D: Key = [4; 32];

    fn has(key: Key, lamports: u64) -> (Key, StoredAccount) {
        (key, account(0, lamports, b"data"))
    }

    #[tokio::test]
    async fn the_loop_follows_a_peer_over_the_link_to_its_new_full_snapshot() {
        let peer = Peer::start().await;
        let mut bench = bench(&[&peer]);
        bench.load_full(1_000, &[has(A, 1), has(B, 1), has(C, 1)]);

        peer.offer(1_000, 1_100, &[has(A, 2)]);
        assert!(!bench.round().await.unwrap());
        assert_eq!(bench.exact(&[A, B, C]), (1_100, vec![Some(2), Some(1), Some(1)]));
        assert_eq!(peer.asked(), [name(1_000, 1_100).to_string()]);
        // Nothing new.
        assert!(!bench.round().await.unwrap());
        assert_eq!(peer.asked(), [""; 0]);

        // The peer has a new full snapshot, and offers layers on that one only. B was written before it.
        peer.keep(1_000, 2_000, &[has(A, 2), has(B, 3)]);
        peer.offer(2_000, 2_100, &[has(C, 0)]);
        assert!(bench.round().await.unwrap(), "the layer after the link follows at once");
        assert_eq!(bench.exact(&[A, B, C]), (2_000, vec![Some(2), Some(3), Some(1)]));
        assert!(!bench.round().await.unwrap());
        assert_eq!(bench.exact(&[A, B, C]), (2_100, vec![Some(2), Some(3), Some(0)]));
        assert!(bench.db.covers_all());
        assert_eq!(peer.asked(), [name(1_000, 2_000).to_string(), name(2_000, 2_100).to_string()]);

        let status = bench.db.heal_status();
        assert!(status.age_seconds.is_some_and(|age| age < 60.0));
        assert_eq!((status.exact_slot, status.base_slot, status.rounds), (2_100, 2_000, 3));
        assert_eq!((status.last_peer, status.last_error), (Some(peer.addr.clone()), None));
        assert!(status.last_bytes > 0 && status.last_seconds > 0.0);

        // The full snapshot is loaded once more: the link lies on our disk now.
        bench.load_full(1_000, &[has(A, 1), has(B, 1), has(C, 1)]);
        assert!(bench.round().await.unwrap());
        assert!(!bench.round().await.unwrap());
        assert_eq!(bench.exact(&[A, B, C]), (2_100, vec![Some(2), Some(3), Some(0)]));
        assert_eq!(peer.asked(), [name(2_000, 2_100).to_string()]);
    }

    #[tokio::test]
    async fn a_layer_that_three_hosts_have_made_up_is_not_taken() {
        // As it was seen in the gossip of mainnet: the same file at three hosts, 306,000 slots ahead of the chain.
        let mut hosts = Vec::new();
        for n in 1..=5 {
            hosts.push(Peer::start_on(&format!("127.0.0.{n}")).await);
        }
        let (made_up, honest) = hosts.split_at(3);
        made_up.iter().for_each(|peer| peer.offer(395_000, 406_000, &[has(A, 666)]));
        honest.iter().for_each(|peer| peer.offer(50_000, 99_900, &[has(A, 1)]));
        let node = |(i, peer): (usize, &Peer)| serde_json::json!({"pubkey": i.to_string(), "rpc": peer.addr});
        let nodes: Vec<_> = hosts.iter().enumerate().map(node).collect();
        let nodes = move || async move { axum::Json(serde_json::json!({"at": 1, "nodes": nodes})) };
        let app = axum::Router::new().route("/internal/cluster-nodes", axum::routing::get(nodes));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let node = format!("http://{}", listener.local_addr().unwrap());
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });

        let mut first = bench(&[]);
        first.healer.cfg.node_url = node.clone();
        // Before the first block nobody can say which of them is right.
        first.round().await.unwrap();
        assert_eq!(first.db.exact_slot(), 0);
        first.record(100_000, &[]);
        first.round().await.unwrap();
        assert_eq!(first.db.exact_slot(), 99_900);

        // Later on the chain has come to the made-up slot too, but the peers are further by then.
        honest.iter().for_each(|peer| peer.offer(390_000, 419_900, &[has(A, 2)]));
        let mut second = bench(&[]);
        second.healer.cfg.node_url = node;
        second.record(420_000, &[]);
        second.round().await.unwrap();
        assert_eq!(second.db.exact_slot(), 419_900);
        assert!(made_up.iter().all(|peer| peer.asked().is_empty()));
        server.abort();
    }

    #[tokio::test]
    async fn a_link_may_start_from_any_base_that_we_have_followed() {
        let peer = Peer::start().await;
        let mut bench = bench(&[&peer]);
        bench.load_full(100, &[has(A, 1), has(B, 1)]);
        peer.keep(100, 110, &[has(A, 2)]);
        peer.offer(110, 112, &[has(C, 2)]);
        while bench.round().await.unwrap() {}
        assert_eq!(bench.exact(&[A, B, C]), (112, vec![Some(2), Some(1), Some(2)]));

        // The peer has a link to its next full snapshot, but it starts from the first one. The layer does not list C,
        // which was opened after that and is closed again. What the blocks have touched is known up to the new base.
        for slot in 113..=122 {
            bench.record(slot, if slot == 114 { &[B, C] } else { &[] });
        }
        peer.keep(100, 120, &[has(A, 2), has(B, 3)]);
        peer.offer(120, 122, &[has(A, 4)]);
        peer.asked();
        while bench.round().await.unwrap() {}
        assert_eq!(peer.asked(), [name(100, 120).to_string(), name(120, 122).to_string()]);
        assert_eq!(bench.exact(&[A, B, C]), (122, vec![Some(4), Some(3), Some(0)]));
        assert_eq!(bench.db.oldest_doubt(), None);
    }

    #[tokio::test]
    async fn a_layer_that_leaves_accounts_in_doubt_is_taken_only_after_a_while() {
        let (ours, other) = (Peer::start().await, Peer::start().await);
        let mut bench = bench(&[&ours, &other]);
        bench.load_full(100, &[has(A, 1), has(B, 1)]);
        ours.offer(100, 110, &[has(A, 2)]);
        bench.round().await.unwrap();
        for slot in 111..=1_120 {
            bench.record(slot, if slot == 111 { &[B] } else { &[] });
        }

        // The base of the other peer lies below our full snapshot. B could have been opened after it, and
        // closed in the block 111.
        other.offer(50, 120, &[has(A, 2)]);
        assert!(!bench.round().await.unwrap());
        assert_eq!((bench.db.exact_slot(), other.asked().len()), (110, 0));
        // Our peer has no layer for a while: better a few accounts in doubt than an old slot.
        other.offer(50, 1_111, &[has(A, 2)]);
        bench.round().await.unwrap();
        assert_eq!(bench.db.exact_slot(), 1_111);
        assert_eq!(bench.db.oldest_doubt(), Some(110));

        // As soon as our peer is back we follow it again, and not the base of the layer before.
        other.offer(50, 1_120, &[has(A, 2)]);
        ours.offer(100, 1_118, &[has(A, 2)]);
        bench.round().await.unwrap();
        assert_eq!(bench.exact(&[A, B]), (1_118, vec![Some(2), Some(1)]));
        assert_eq!(bench.db.oldest_doubt(), None);
        assert!(!bench.round().await.unwrap());
        assert_eq!(bench.db.exact_slot(), 1_118);
    }

    #[tokio::test]
    async fn a_new_full_snapshot_of_a_peer_waits_for_its_link() {
        let peer = Peer::start().await;
        let mut bench = bench(&[&peer]);
        bench.load_full(100, &[has(A, 1), has(B, 1)]);
        for slot in 101..=1_200 {
            bench.record(slot, if slot == 111 { &[B] } else { &[] });
        }
        peer.offer(120, 130, &[has(A, 2)]);
        assert!(!bench.round().await.unwrap());
        assert_eq!(bench.exact(&[A, B]), (100, vec![Some(1), Some(1)]));
        // There it is.
        peer.keep(100, 120, &[has(B, 7)]);
        while bench.round().await.unwrap() {}
        assert_eq!(bench.exact(&[A, B]), (130, vec![Some(2), Some(7)]));

        // The next one has none.
        peer.offer(140, 1_130, &[has(A, 3)]);
        assert!(!bench.round().await.unwrap());
        assert_eq!(bench.db.exact_slot(), 130);
        peer.offer(140, 1_131, &[has(A, 3)]);
        bench.round().await.unwrap();
        assert_eq!(bench.exact(&[A, B]), (1_131, vec![Some(3), Some(7)]));
    }

    #[tokio::test]
    async fn a_block_that_was_read_with_the_tables_of_the_layer_before_is_named_in_the_next_look() {
        let peer = Peer::start().await;
        let mut bench = bench(&[&peer]);
        bench.load_full(100, &[has(A, 1)]);
        let table: Key = [9; 32];
        let block = bench.touches(111, &[], &[(table, 0)]);
        assert_eq!(block.open.len(), 1);
        peer.offer(100, 110, &[(table, crate::exact_tests::table(&[A]))]);
        bench.round().await.unwrap();
        // It was read before the layer became visible, and is recorded only now.
        bench.put(&block);
        assert_eq!(bench.db.contiguous_slot(), 110);

        bench.healer.next = Instant::now() + Duration::from_secs(60);
        assert!(!bench.healer.look().await);
        assert_eq!(bench.db.contiguous_slot(), 111);
        assert!(bench.db.touched_since_exact(&A));
    }

    #[tokio::test]
    async fn subscribers_hear_what_a_layer_has_changed() {
        let peer = Peer::start().await;
        let mut bench = bench(&[&peer]);
        let (client, mut inbox) = bench.hub.register_client().unwrap();
        bench.hub.subscribe_account(client, [7; 32], crate::events::AccountEncoding::Base64).unwrap();
        peer.offer(100, 150, &[([7; 32], account(140, 77, b"x"))]);
        bench.round().await.unwrap();
        let message = timeout(Duration::from_secs(20), inbox.recv()).await.unwrap().unwrap();
        let message: serde_json::Value = serde_json::from_str(&message).unwrap();
        assert_eq!(message["method"], "accountNotification");
        assert_eq!(message["params"]["result"]["context"]["slot"], 150);
        assert_eq!(message["params"]["result"]["value"]["lamports"], 77);
    }

    #[tokio::test]
    async fn a_download_that_breaks_changes_nothing_and_another_peer_is_asked() {
        let (one, two) = (Peer::start().await, Peer::start().await);
        let mut bench = bench(&[&one, &two]);
        bench.load_full(1_000, &[has(A, 1)]);
        for peer in [&one, &two] {
            peer.offer(1_000, 1_100, &[has(A, 2)]);
            peer.files.lock().unwrap().breaks = true;
        }
        bench.healer.times.look = Duration::from_secs(60);
        for _ in 0..2 {
            assert!(bench.round().await.is_err());
            assert_eq!(bench.exact(&[A]), (1_000, vec![Some(1)]));
        }
        assert_eq!((one.asked().len(), two.asked().len()), (1, 1));
        // Both are left alone for a while.
        assert!(!bench.round().await.unwrap());
        bench.healer.peers.values_mut().for_each(|note| note.leave_until = None);
        assert!(!bench.round().await.unwrap());
        assert_eq!(bench.exact(&[A]), (1_100, vec![Some(2)]));
    }

    #[tokio::test]
    async fn peers_with_the_same_file_take_turns() {
        let (one, two) = (Peer::start().await, Peer::start().await);
        let mut bench = bench(&[&one, &two]);
        bench.load_full(1_000, &[has(A, 1)]);
        for round in 1..=4 {
            for peer in [&one, &two] {
                peer.offer(1_000, 1_000 + round * 100, &[has(A, round)]);
            }
            bench.round().await.unwrap();
        }
        assert_eq!((one.asked().len(), two.asked().len()), (2, 2));
        assert_eq!(bench.exact(&[A]), (1_400, vec![Some(4)]));
    }

    #[tokio::test]
    async fn a_file_with_something_else_inside_is_refused() {
        let peer = Peer::start().await;
        let mut bench = bench(&[&peer]);
        bench.load_full(1_000, &[has(A, 1)]);
        peer.offer(1_000, 1_100, &[has(A, 2)]);
        let good = archive(1_100, &[has(A, 2)]);
        let raw = zstd::decode_all(&good[..]).unwrap();
        let bad = [
            // The bank of another slot, half an archive, a tar without its end, no archive.
            archive(1_200, &[has(A, 2)]),
            good[..good.len() / 2].to_vec(),
            zstd::encode_all(&raw[..raw.len() - 1_024], 1).unwrap(),
            b"nothing".to_vec(),
        ];
        for (i, bad) in bad.into_iter().enumerate() {
            peer.files.lock().unwrap().by_name.insert(name(1_000, 1_100).to_string(), bad);
            assert!(bench.round().await.is_err(), "{i}");
            assert_eq!(bench.exact(&[A]), (1_000, vec![Some(1)]));
        }
        peer.offer(1_000, 1_100, &[has(A, 2)]);
        bench.round().await.unwrap();
        assert_eq!(bench.exact(&[A]), (1_100, vec![Some(2)]));
    }

    #[tokio::test]
    async fn if_nothing_follows_the_newest_layer_starts_over() {
        let peer = Peer::start().await;
        let mut bench = bench(&[&peer]);
        peer.offer(1_000, 1_100, &[has(A, 1), has(B, 1)]);
        bench.round().await.unwrap();
        // The peer has no link any more.
        peer.offer(2_000, 2_100, &[has(A, 2)]);
        assert!(!bench.round().await.unwrap());
        assert_eq!(bench.exact(&[A, B]), (1_100, vec![Some(1), Some(1)]));
        assert!(bench.db.heal_status().last_error.unwrap().contains("no layer follows"));

        bench.healer.times.give_up = Duration::ZERO;
        bench.round().await.unwrap();
        assert_eq!(bench.exact(&[A, B]), (2_100, vec![Some(2), None]));
    }

    #[tokio::test]
    async fn what_we_know_of_every_account_is_never_thrown_away_for_a_layer() {
        let peer = Peer::start().await;
        let mut bench = bench(&[&peer]);
        bench.load_full(1_000, &[has(A, 1), has(B, 1)]);
        peer.offer(1_000, 1_100, &[has(A, 2)]);
        bench.round().await.unwrap();
        // The peer has a new full snapshot, and nobody has the link.
        peer.offer(2_000, 2_100, &[has(A, 3)]);
        bench.healer.times.give_up = Duration::ZERO;
        for _ in 0..3 {
            assert!(!bench.round().await.unwrap());
        }
        assert_eq!(bench.exact(&[A, B]), (1_100, vec![Some(2), Some(1)]));
        assert!(bench.db.covers_all() && !bench.db.is_stranded());

        // After a long time a new full snapshot is asked for. That costs nothing of what we have.
        bench.healer.times.hold_on = Duration::ZERO;
        assert!(!bench.round().await.unwrap());
        assert!(bench.db.is_stranded() && bench.db.covers_all());
        assert_eq!(bench.exact(&[A, B]), (1_100, vec![Some(2), Some(1)]));

        // The link turns up after all.
        peer.keep(1_000, 2_000, &[has(A, 2), has(B, 0)]);
        assert!(bench.round().await.unwrap());
        assert!(!bench.db.is_stranded());
        assert!(!bench.round().await.unwrap());
        assert_eq!(bench.exact(&[A, B]), (2_100, vec![Some(3), Some(0)]));
        assert!(bench.db.covers_all());
    }

    #[tokio::test]
    async fn a_full_snapshot_without_any_layer_does_not_wait_so_long_for_the_next_one() {
        let peer = Peer::start().await;
        let mut bench = bench(&[&peer]);
        bench.load_full(1_000, &[has(A, 1)]);
        peer.offer(2_000, 2_100, &[has(A, 3)]);
        assert!(!bench.round().await.unwrap() && !bench.db.is_stranded());
        bench.healer.times.give_up = Duration::ZERO;
        assert!(!bench.round().await.unwrap() && bench.db.is_stranded());
        assert_eq!(bench.exact(&[A]), (1_000, vec![Some(1)]));
    }

    #[tokio::test]
    async fn while_nobody_has_anything_newer_the_time_does_not_run() {
        let peer = Peer::start().await;
        let mut bench = bench(&[&peer]);
        peer.offer(1_000, 1_100, &[has(A, 1)]);
        bench.round().await.unwrap();
        bench.healer.times.look = Duration::from_millis(10);
        bench.healer.times.give_up = Duration::from_millis(300);
        peer.offer(2_000, 2_100, &[has(A, 2)]);
        assert!(!bench.round().await.unwrap());
        // The peer is away for a while.
        let newest = std::mem::take(&mut peer.files.lock().unwrap().newest);
        sleep(Duration::from_millis(400)).await;
        assert!(!bench.round().await.unwrap());
        // It is back. The link is there a moment later than the layer.
        peer.files.lock().unwrap().newest = newest;
        assert!(!bench.round().await.unwrap());
        assert_eq!(bench.exact(&[A]), (1_100, vec![Some(1)]));
        peer.keep(1_000, 2_000, &[has(A, 3)]);
        assert!(bench.round().await.unwrap());
        assert_eq!(bench.exact(&[A]), (2_000, vec![Some(3)]));

        // While somebody has something newer it does run.
        peer.offer(3_000, 3_100, &[has(A, 4)]);
        let began = Instant::now();
        while bench.db.exact_slot() == 2_000 {
            assert!(began.elapsed() < Duration::from_secs(20));
            bench.round().await.unwrap();
            sleep(Duration::from_millis(5)).await;
        }
        assert!(began.elapsed() >= Duration::from_millis(300));
        assert_eq!(bench.exact(&[A]), (3_100, vec![Some(4)]));
    }

    #[tokio::test]
    async fn a_link_that_is_still_being_copied_to_the_disk_is_taken_later() {
        let mut bench = bench(&[]);
        bench.load_full(1_000, &[has(A, 1)]);
        fs::create_dir_all(&bench.healer.cfg.dir).unwrap();
        let path = bench.healer.cfg.dir.join(name(1_000, 2_000).to_string());
        let whole = archive(2_000, &[has(A, 2)]);
        fs::write(&path, &whole[..whole.len() / 2]).unwrap();
        assert!(bench.round().await.is_err());
        fs::write(&path, &whole).unwrap();
        bench.round().await.unwrap();
        assert_eq!(bench.exact(&[A]), (2_000, vec![Some(2)]));
    }

    #[tokio::test]
    async fn if_our_own_database_cannot_write_nobody_else_is_left_alone_for_it() {
        let peer = Peer::start().await;
        let mut bench = bench(&[&peer]);
        bench.load_full(1_000, &[has(A, 1)]);
        peer.offer(1_000, 1_100, &[has(A, 2)]);
        bench.healer.times.look = Duration::from_secs(60);
        bench.db.break_next_write_for_tests(crate::exact::Broken::Judge);
        let why = bench.round().await.unwrap_err();
        assert!(format!("{why:#}").contains("could not be written"), "{why:#}");
        assert_eq!((bench.exact(&[A]), bench.healer.peers.len()), ((1_000, vec![Some(1)]), 0));
        // It is not downloaded again and again meanwhile.
        assert!(!bench.round().await.unwrap());
        assert_eq!(peer.asked().len(), 1);
        // A minute later.
        bench.healer.store.leave_until = Some(Instant::now());
        bench.round().await.unwrap();
        assert_eq!(bench.exact(&[A]), (1_100, vec![Some(2)]));
        assert_eq!(bench.healer.store.failures, 0);
    }

    #[cfg(target_os = "linux")]
    #[tokio::test]
    async fn a_link_that_cannot_be_kept_is_applied_all_the_same() {
        let peer = Peer::start().await;
        let mut bench = bench(&[&peer]);
        bench.load_full(1_000, &[has(A, 1)]);
        peer.keep(1_000, 2_000, &[has(A, 2)]);
        peer.offer(2_000, 2_100, &[has(B, 3)]);
        // Everything that is written there fails with "no space left on device".
        let dir = bench.healer.cfg.dir.clone();
        fs::create_dir_all(&dir).unwrap();
        let kept = dir.join(name(1_000, 2_000).to_string());
        std::os::unix::fs::symlink("/dev/full", kept.with_extension("part")).unwrap();
        assert!(bench.round().await.unwrap());
        assert_eq!(bench.exact(&[A]), (2_000, vec![Some(2)]));
        assert!(kept.symlink_metadata().is_err(), "half a link is kept");
    }

    #[tokio::test]
    async fn what_we_have_computed_before_the_first_layer_is_not_exact_after_the_second() {
        let bench = bench(&[]);
        // The engine says that there is no such account as A, and a block has written C.
        bench.db.put_accounts_batch(&[(A, StoredAccount { slot: 2_050, ..account(0, 0, b"") })]).unwrap();
        bench.db.mark_accounts_stale(&[C], 2_050).unwrap();
        let layer = |slot| {
            let mut layer = Layer::new(2_000, slot);
            layer.add_file(1_999, file(&[has(B, slot)])).unwrap();
            layer
        };
        bench.db.apply_layer(layer(2_040), false).unwrap();
        bench.db.apply_layer(layer(2_100), false).unwrap();
        assert_eq!(bench.exact(&[A, B, C]), (2_100, vec![None, Some(2_100), None]));
    }

    #[tokio::test]
    async fn a_peer_that_only_trickles_is_left() {
        let peer = Peer::start().await;
        let mut bench = bench(&[&peer]);
        bench.load_full(1_000, &[has(A, 1)]);
        peer.offer(1_000, 1_100, &[has(A, 2)]);
        peer.files.lock().unwrap().trickles = true;
        bench.healer.times.stall = Duration::from_millis(300);
        let why = timeout(Duration::from_secs(60), bench.round()).await.expect("still loading");
        assert!(format!("{:#}", why.unwrap_err()).contains("bytes came in"));
        assert_eq!(bench.healer.peers[&peer.addr].failures, 1);
    }

    #[tokio::test]
    async fn a_full_snapshot_that_comes_in_during_the_download_is_not_thrown_away() {
        let peer = Peer::start().await;
        let mut bench = bench(&[&peer]);
        bench.load_full(1_000, &[has(A, 1), has(B, 1)]);
        peer.offer(2_000, 2_100, &[has(A, 2)]);
        let offer = at(2_000, 2_100, &peer.addr);
        // Starting over was decided for the slot 900.
        let taken = bench.healer.take(&offer, false, Some(900), Instant::now()).await;
        assert!(taken.unwrap_err().to_string().contains("does not follow"));
        assert_eq!(bench.exact(&[A, B]), (1_000, vec![Some(1), Some(1)]));
        assert!(bench.db.covers_all());
        bench.healer.take(&offer, false, Some(1_000), Instant::now()).await.unwrap();
        assert_eq!(bench.exact(&[A, B]), (2_100, vec![Some(2), None]));
    }

    #[tokio::test]
    async fn the_first_layer_needs_no_full_snapshot() {
        let peer = Peer::start().await;
        let mut bench = bench(&[&peer]);
        peer.offer(1_000, 1_100, &[has(A, 2)]);
        bench.round().await.unwrap();
        assert_eq!(bench.exact(&[A, B]), (1_100, vec![Some(2), None]));
    }

    #[tokio::test]
    async fn on_a_new_base_a_peer_that_is_a_base_behind_is_left_alone() {
        let (new, old) = (Peer::start().await, Peer::start().await);
        let mut bench = bench(&[&new, &old]);
        bench.load_full(1_000, &[has(A, 1), has(B, 1), has(C, 1)]);
        bench.db.set_snapshot_ready(1_000).unwrap();
        new.keep(1_000, 2_000, &[has(A, 2)]);
        new.offer(2_000, 2_100, &[has(C, 2_100)]);
        while bench.round().await.unwrap() {}
        assert_eq!(bench.exact(&[A, B, C]), (2_100, vec![Some(2), Some(1), Some(2_100)]));
        new.asked();

        // Their layers come in turns. In every block a transaction names A, but none of them goes through.
        let mut last = 2_100;
        for slot in (2_150..=2_500).step_by(50) {
            record(&bench.db, slot, last, &[A, C]);
            last = slot;
            let exact = if slot % 100 == 0 {
                new.offer(2_000, slot, &[has(C, slot)]);
                slot
            } else {
                old.offer(1_000, slot, &[has(A, 2), has(C, slot)]);
                slot - 50
            };
            bench.round().await.unwrap();
            assert_eq!(bench.exact(&[A, B, C]), (exact, vec![Some(2), Some(1), Some(exact)]));
            assert_eq!((bench.db.heal_status().lost, bench.db.lists_exact()), (0, true));
        }
        assert_eq!((new.asked().len(), old.asked().len()), (4, 0));

        // Nobody has the newer base any more. That is no reason to go back, until our accounts are too old.
        for slot in [2_500, 2_501, 2_600].map(|slot| slot + PATIENCE) {
            record(&bench.db, slot, last, &[A, C]);
            last = slot;
        }
        old.offer(1_000, 2_500 + PATIENCE, &[has(A, 2), has(C, 3)]);
        assert!(!bench.round().await.unwrap());
        assert_eq!((bench.db.exact_slot(), old.asked().len()), (2_500, 0));
        old.offer(1_000, 2_501 + PATIENCE, &[has(A, 2), has(C, 3)]);
        bench.round().await.unwrap();
        assert_eq!(bench.exact(&[A, B, C]), (2_501 + PATIENCE, vec![Some(2), Some(1), Some(3)]));
        // From now on it is the base on which we stand, until the newer one comes back. Though a block has named A
        // again, it is not in doubt.
        old.offer(1_000, 2_600 + PATIENCE, &[has(A, 2), has(C, 4)]);
        bench.round().await.unwrap();
        assert_eq!(bench.exact(&[C]), (2_600 + PATIENCE, vec![Some(4)]));
        record(&bench.db, 2_700 + PATIENCE, last, &[A, B, C]);
        new.offer(2_000, 2_700 + PATIENCE, &[has(C, 5)]);
        bench.round().await.unwrap();
        assert_eq!(bench.exact(&[A, B, C]), (2_700 + PATIENCE, vec![Some(2), Some(1), Some(5)]));
        assert_eq!((bench.db.heal_status().lost, bench.db.lists_exact()), (0, true));
    }

    #[tokio::test]
    async fn a_step_back_settles_what_is_in_doubt_but_not_all_the_time() {
        let (new, old) = (Peer::start().await, Peer::start().await);
        let mut bench = bench(&[&new, &old]);
        bench.load_full(1_000, &[has(A, 1), has(B, 1)]);
        old.offer(1_000, 2_050, &[has(A, 2)]);
        bench.round().await.unwrap();
        // The next peer has a newer base, and nobody knows whether A was written before or after it.
        record(&bench.db, 2_100, 2_050, &[A]);
        record(&bench.db, 2_100 + PATIENCE, 2_100, &[A]);
        bench.healer.cfg.peers.remove(1);
        new.offer(2_000, 2_100 + PATIENCE, &[has(C, 1)]);
        bench.round().await.unwrap();
        let lost = |bench: &Bench| (bench.db.exact_slot(), bench.db.heal_status().lost);
        assert_eq!(lost(&bench), (2_100 + PATIENCE, 1));

        // Both have a next one. The old base settles it, and what was not in doubt cannot come into it any more.
        bench.healer.cfg.peers.push(old.addr.clone());
        for (by, keys, asked) in [(100, vec![A, B], 1), (200, vec![B, C], 0), (300, vec![B, C], 0)] {
            let slot = 2_100 + PATIENCE + by;
            record(&bench.db, slot, slot - 100, &keys);
            new.offer(2_000, slot, &[has(C, by)]);
            old.offer(1_000, slot, &[has(A, 2), has(C, by)]);
            old.asked();
            bench.round().await.unwrap();
            assert_eq!((lost(&bench), old.asked().len()), ((slot, 0), asked));
            assert_eq!(bench.exact(&[A, B]).1, vec![Some(2), Some(1)]);
        }
        // If there is a next doubt soon, the newer base goes first all the same.
        assert!(!bench.healer.can_step_back());
    }

    /// A peer has a new full snapshot of 2,000, but the layers of another one have led us past it to 2,050. A is as it
    /// was at 2,000. C was opened after it, and is closed again.
    async fn past_a_new_base() -> (Peer, Bench) {
        let (new, old) = (Peer::start().await, Peer::start().await);
        let mut bench = bench(&[&new, &old]);
        bench.load_full(1_000, &[has(A, 1), has(B, 1)]);
        bench.db.set_snapshot_ready(1_000).unwrap();
        old.offer(1_000, 2_050, &[has(A, 2), has(C, 3)]);
        assert!(!bench.round().await.unwrap());
        bench.healer.cfg.peers.remove(1);
        new.offer(2_000, 2_100, &[has(B, 5)]);
        (new, bench)
    }

    fn doubts(bench: &Bench) -> (u64, usize, bool) {
        (bench.db.exact_slot(), bench.db.in_doubt().1.len(), bench.db.lists_exact())
    }

    #[tokio::test]
    async fn right_after_the_first_layer_on_a_new_base_the_link_settles_what_it_leaves_in_doubt() {
        let (peer, mut bench) = past_a_new_base().await;
        peer.keep(1_000, 2_000, &[has(A, 2)]);
        // An older link on our disk does not mean that somebody still follows the old base.
        fs::create_dir_all(&bench.healer.cfg.dir).unwrap();
        let older = bench.healer.cfg.dir.join(name(1_000, 1_500).to_string());
        fs::write(older, archive(1_500, &[has(A, 2)])).unwrap();
        // One round, so it takes seconds.
        assert!(!bench.round().await.unwrap());
        assert_eq!(doubts(&bench), (2_100, 0, true));
        assert_eq!(bench.exact(&[A, B, C]).1, [Some(2), Some(5), Some(0)]);
        assert_eq!(peer.asked(), [name(2_000, 2_100).to_string(), name(1_000, 2_000).to_string()]);

        // Nor does the next layer leave them in doubt, though a transaction names them.
        record(&bench.db, 2_101, 2_100, &[A, C]);
        record(&bench.db, 2_200, 2_101, &[]);
        peer.offer(2_000, 2_200, &[has(B, 6)]);
        bench.round().await.unwrap();
        assert_eq!(doubts(&bench), (2_200, 0, true));
        assert_eq!(bench.exact(&[A, B, C]).1, [Some(2), Some(6), Some(0)]);
        assert_eq!(peer.asked(), [name(2_000, 2_200).to_string()]);
        // It is kept as any other link.
        assert_eq!(bench.healer.on_disk().len(), 2);
    }

    #[tokio::test]
    async fn a_link_may_come_later_than_the_first_layer_on_its_base() {
        let (peer, mut bench) = past_a_new_base().await;
        bench.round().await.unwrap();
        assert_eq!(doubts(&bench), (2_100, 2, false));
        // Something is wrong with this one. The layer counts all the same.
        peer.files.lock().unwrap().by_name.insert(name(1_000, 2_000).to_string(), b"nothing".to_vec());
        peer.offer(2_000, 2_200, &[has(B, 6)]);
        bench.round().await.unwrap();
        assert_eq!((doubts(&bench), bench.healer.peers[&peer.addr].failures), ((2_200, 2, false), 1));
        peer.keep(1_000, 2_000, &[has(A, 2)]);
        peer.offer(2_000, 2_300, &[has(B, 7)]);
        bench.round().await.unwrap();
        assert_eq!(doubts(&bench), (2_300, 0, true));
        assert_eq!(bench.exact(&[A, B, C]).1, [Some(2), Some(7), Some(0)]);
    }

    #[tokio::test]
    async fn the_link_to_a_new_base_is_on_our_disk_before_we_come_there() {
        let (peer, mut bench) = past_a_new_base().await;
        let old = Peer::start().await;
        bench.healer.cfg.peers.push(old.addr.clone());
        peer.keep(1_000, 2_000, &[has(A, 2)]);
        for slot in [2_110, 2_120] {
            // The old base still leaves nobody in doubt.
            old.offer(1_000, slot, &[has(A, 2), has(B, 5), has(C, 3)]);
            bench.round().await.unwrap();
            assert_eq!(doubts(&bench), (slot, 0, true));
        }
        assert_eq!(peer.asked(), [name(1_000, 2_000).to_string()]);

        // By now the peer has thrown it away. Nor is there a reason to wait for the next layer on the old base.
        peer.files.lock().unwrap().by_name.remove(&name(1_000, 2_000).to_string());
        peer.offer(2_000, 2_200, &[has(B, 6)]);
        bench.round().await.unwrap();
        assert_eq!(doubts(&bench), (2_200, 0, true));
        assert_eq!(bench.exact(&[A, B, C]).1, [Some(2), Some(6), Some(0)]);
        assert_eq!(peer.asked(), [name(2_000, 2_200).to_string()]);
    }

    #[tokio::test]
    async fn the_link_is_kept_too_if_a_normal_layer_has_led_us_to_the_new_base() {
        let peer = Peer::start().await;
        let mut bench = bench(&[&peer]);
        bench.load_full(1_000, &[has(A, 1), has(B, 1)]);
        // Nobody knows yet that this one is a link.
        peer.offer(1_000, 2_000, &[has(A, 2)]);
        bench.round().await.unwrap();
        assert_eq!((doubts(&bench).0, bench.healer.on_disk().len()), (2_000, 0));
        for slot in [2_100, 2_200] {
            peer.offer(2_000, slot, &[has(B, slot)]);
            bench.round().await.unwrap();
            assert_eq!((bench.exact(&[A, B]), doubts(&bench).1), ((slot, vec![Some(2), Some(slot)]), 0));
        }
        let asked = [name(1_000, 2_000), name(2_000, 2_100), name(1_000, 2_000), name(2_000, 2_200)];
        assert_eq!(peer.asked(), asked.map(|name| name.to_string()));
        assert_eq!(bench.healer.on_disk().len(), 1);
    }

    #[tokio::test]
    async fn what_one_link_does_not_settle_another_one_does_that_begins_earlier() {
        let peer = Peer::start().await;
        let mut bench = bench(&[&peer]);
        bench.load_full(1_000, &[has(A, 1), has(B, 1)]);
        peer.offer(1_000, 1_100, &[has(A, 2)]);
        bench.round().await.unwrap();
        // The blocks are known, but there was no link to 1,500 when we came there. A was closed before.
        record(&bench.db, 1_200, 1_100, &[A, B]);
        record(&bench.db, 2_101, 1_200, &[]);
        peer.offer(1_500, 2_101, &[has(C, 3)]);
        bench.round().await.unwrap();
        assert_eq!(doubts(&bench).1, 2);
        peer.asked();
        // The link from there does not know what they were at 1,500. One from 1,000 does, and it comes later.
        peer.keep(1_500, 2_100, &[has(C, 3)]);
        for (slot, parent, left) in [(2_200, 2_101, 2), (2_300, 2_200, 0), (2_400, 2_300, 0)] {
            record(&bench.db, slot, parent, &[]);
            peer.offer(2_100, slot, &[has(D, slot)]);
            bench.round().await.unwrap();
            assert_eq!(doubts(&bench).1, left, "at {slot}");
            peer.keep(1_000, 2_100, &[has(A, 0), has(C, 3)]);
        }
        assert_eq!(bench.exact(&[A, B, C]), (2_400, vec![Some(0), Some(1), Some(3)]));
        let asked = [(2_100, 2_200), (1_500, 2_100), (2_100, 2_300), (1_000, 2_100), (2_100, 2_400)];
        assert_eq!(peer.asked(), asked.map(|(base, slot)| name(base, slot).to_string()));
    }

    #[cfg(target_os = "linux")]
    #[tokio::test]
    async fn a_link_that_the_disk_does_not_take_is_not_downloaded_again_and_again() {
        let (peer, mut bench) = past_a_new_base().await;
        let old = Peer::start().await;
        bench.healer.cfg.peers.push(old.addr.clone());
        peer.keep(1_000, 2_000, &[has(A, 2)]);
        let dir = bench.healer.cfg.dir.clone();
        fs::create_dir_all(&dir).unwrap();
        let part = dir.join(name(1_000, 2_000).to_string()).with_extension("part");
        for slot in [2_110, 2_120, 2_130] {
            // Everything that is written there fails with "no space left on device".
            let _ = fs::remove_file(&part);
            std::os::unix::fs::symlink("/dev/full", &part).unwrap();
            old.offer(1_000, slot, &[has(A, 2), has(B, 5), has(C, 3)]);
            bench.round().await.unwrap();
            assert_eq!(bench.healer.on_disk().len(), 0);
        }
        assert_eq!(peer.asked(), [name(1_000, 2_000).to_string()]);
        // When it is needed it is loaded once more.
        peer.offer(2_000, 2_200, &[has(B, 6)]);
        bench.healer.cfg.peers.pop();
        bench.round().await.unwrap();
        assert_eq!((doubts(&bench), peer.asked().len()), ((2_200, 0, true), 2));
    }

    #[tokio::test]
    async fn a_link_is_read_only_once_for_the_same_accounts() {
        let peer = Peer::start().await;
        let mut bench = bench(&[&peer]);
        bench.load_full(1_000, &[has(A, 1), has(B, 1)]);
        peer.offer(1_000, 1_100, &[has(A, 2)]);
        bench.round().await.unwrap();
        // No link leads to 1,500, and nobody has one later. B was named in between.
        record(&bench.db, 1_200, 1_100, &[B]);
        record(&bench.db, 2_101, 1_200, &[]);
        peer.offer(1_500, 2_101, &[has(A, 3)]);
        bench.round().await.unwrap();
        assert_eq!(doubts(&bench).1, 1);
        // Neither does the link from there to the next base know what B was at 1,500.
        peer.asked();
        peer.keep(1_500, 2_100, &[has(A, 3)]);
        for (slot, parent) in [(2_200, 2_101), (2_300, 2_200)] {
            record(&bench.db, slot, parent, &[]);
            peer.offer(2_100, slot, &[has(C, slot)]);
            bench.round().await.unwrap();
            assert_eq!((doubts(&bench).1, bench.db.oldest_doubt()), (1, Some(1_100)));
        }
        let asked = [name(2_100, 2_200), name(1_500, 2_100), name(2_100, 2_300)];
        assert_eq!(peer.asked(), asked.map(|name| name.to_string()));
    }

    #[tokio::test]
    async fn after_a_link_the_old_base_counts_as_left_too() {
        let (new, old) = (Peer::start().await, Peer::start().await);
        let mut bench = bench(&[&new, &old]);
        bench.load_full(1_000, &[has(A, 1)]);
        new.keep(1_000, 2_000, &[has(A, 2)]);
        new.offer(2_000, 2_100, &[has(A, 3)]);
        assert!(bench.round().await.unwrap());
        // The peer with the new base is gone before we have its first layer.
        bench.healer.cfg.peers.remove(0);
        old.offer(1_000, 2_200, &[has(A, 4)]);
        assert!(!bench.round().await.unwrap());
        assert_eq!((bench.exact(&[A]), old.asked().len()), ((2_000, vec![Some(2)]), 0));
        old.offer(1_000, 2_001 + PATIENCE, &[has(A, 5)]);
        bench.round().await.unwrap();
        assert_eq!(bench.exact(&[A]), (2_001 + PATIENCE, vec![Some(5)]));
    }

    #[tokio::test]
    async fn a_download_waits_for_its_turn_unless_something_is_wrong() {
        let peer = Peer::start().await;
        let mut bench = bench(&[&peer]);
        bench.load_full(1_000, &[has(A, 1)]);
        peer.offer(1_000, 1_100, &[has(A, 2)]);
        bench.healer.next = Instant::now() + Duration::from_secs(60);
        assert!(!bench.healer.round().await.unwrap());
        assert_eq!(bench.db.exact_slot(), 1_000);
        // The peers are far ahead.
        peer.offer(1_000, 2_500, &[has(A, 2)]);
        bench.healer.round().await.unwrap();
        assert_eq!(bench.db.exact_slot(), 2_500);
        // Not twice in a row.
        peer.offer(1_000, 4_000, &[has(A, 3)]);
        bench.healer.next = Instant::now() + Duration::from_secs(60);
        assert!(!bench.healer.round().await.unwrap());
        assert_eq!(bench.db.exact_slot(), 2_500);
    }

    #[test]
    fn only_the_newest_links_stay_on_the_disk() {
        let folder = tempfile::tempdir().unwrap();
        let db = Arc::new(StateDb::open(&folder.path().join("db"), 8).unwrap());
        let dir = folder.path().join("layers");
        fs::create_dir(&dir).unwrap();
        for i in 0..LINKS_KEPT as u64 + 3 {
            fs::write(dir.join(name(i, i + 1).to_string()), b"x").unwrap();
        }
        fs::write(dir.join("something else"), b"x").unwrap();
        let cfg = HealConfig { dir: dir.clone(), pause: Duration::ZERO, peers: vec![], node_url: String::new() };
        let hub = Arc::new(SubscriptionHub::new());
        let healer = Healer::new(db, hub, cfg, Times::default()).unwrap();
        healer.forget_old_links();
        let mut left: Vec<u64> = healer.on_disk().iter().map(|offer| offer.name.base).collect();
        left.sort_unstable();
        assert_eq!(left, (3..LINKS_KEPT as u64 + 3).collect::<Vec<_>>());
        assert!(dir.join("something else").exists());
    }
}
