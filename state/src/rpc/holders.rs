//! `GET /state/holders/<mint>`: who holds a coin, the largest first, and how much of it lies in pools, in locks and at
//! dead addresses. With a lock comes until when its coins are locked.
//!
//! `db/holders.rs` counts. A count is right until the next layer comes, one or two minutes, so it is kept that long,
//! and every page is a part of it. Nobody waits twice for a coin that takes long.

use super::programs::{asked_by, caller, NoList};
use super::*;
use crate::db::{Count, HolderKind as Kind, MintFacts, Most, OwnerAccount, Terms, TOP};
use serde::Serialize;
use std::collections::BTreeMap;
use tokio::sync::OwnedMutexGuard;
use tokio::task::JoinHandle;

type Key = [u8; 32];
/// `None`: there is no such mint.
type Counted = Result<Option<Arc<Count>>, NoList>;

/// All counts that are kept have so many owners together. Each takes 48 bytes.
const MOST_KEPT: usize = if cfg!(test) { 6 } else { 2_000_000 };
/// A small count takes as much room as one with so many.
const LEAST_ROOM: usize = if cfg!(test) { 1 } else { 100 };
/// What is counted while the list is in doubt is kept for so many times as long as that took, up to `DOUBT_KEPT`.
const DOUBT_TIMES: u32 = 10;
const DOUBT_KEPT: Duration = Duration::from_secs(30);
/// A count that took so long is shown while the next one is made, up to `SLOW_KEPT` after it was made itself. Its slot
/// says how old it is.
const SLOW: Duration = Duration::from_millis(if cfg!(test) { 60_000 } else { 500 });
const SLOW_KEPT: Duration = Duration::from_secs(300);

const ROWS: usize = 1_000;
const MOST_ROWS: usize = 10_000;
const MOST_OWNERS: usize = 100;

const LOADING_MSG: &str = "the state is still loading";
const BUSY_MSG: &str = "too many lists are counted at this moment, ask again in some seconds";
const NO_MINT_MSG: &str = "there is no such mint";
const OWNERS_MSG: &str = "owners must be up to 100 addresses with commas between them";
const AFTER_MSG: &str = "after must be the next of another page";

/// The part of the list that somebody asks for. Without `from`, `after` and `owners` it begins with the largest.
#[derive(Debug, Default, Deserialize)]
pub(crate) struct HoldersQuery {
    limit: Option<usize>,
    from: Option<usize>,
    after: Option<String>,
    owners: Option<String>,
}

enum Part {
    /// So many rows as the limit says, from behind the last one of another page on.
    Rows(Option<(u64, Key)>),
    /// So many holders, from this rank on. What stands between them comes in addition.
    Ranks(usize),
    Owners(Vec<Key>),
}

impl HoldersQuery {
    fn part(&self) -> Result<Part, &'static str> {
        fn given(text: &Option<String>) -> Option<&str> {
            text.as_deref().map(str::trim).filter(|text| !text.is_empty())
        }
        if let Some(owners) = given(&self.owners) {
            let owners: Option<Vec<Key>> = owners.split(',').map(|owner| decode_pubkey(owner.trim())).collect();
            return owners.filter(|owners| owners.len() <= MOST_OWNERS).map(Part::Owners).ok_or(OWNERS_MSG);
        }
        if let Some(after) = given(&self.after) {
            let last = after.split_once('-').and_then(|(amount, owner)| {
                Some((amount.parse().ok()?, decode_pubkey(owner)?))
            });
            return last.map(|last| Part::Rows(Some(last))).ok_or(AFTER_MSG);
        }
        Ok(self.from.map_or(Part::Rows(None), Part::Ranks))
    }
}

/// Amounts are whole numbers without the decimals, as text: they can be larger than what JavaScript counts exactly.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Holders {
    mint: String,
    /// The list is the one of this slot.
    slot: u64,
    /// Whether nobody is missing and every amount is right: together they are the supply.
    complete: bool,
    /// Set if there are more token accounts than so many. Only these, the largest, are counted.
    stopped_at: Option<usize>,
    decimals: u8,
    supply: String,
    /// Without pools, locks and dead addresses, like `top` and the ranks.
    holder_count: usize,
    /// All token accounts, the empty ones too. `None` if nobody knows how many are empty.
    account_count: Option<usize>,
    /// What the first 10, 50, 100 and 1,000 holders have together.
    top: BTreeMap<usize, String>,
    pools: String,
    locked: String,
    burned: String,
    /// Fees of the coin itself that lie in its token accounts and that nobody has collected yet.
    withheld: String,
    /// So much of the supply is in none of the accounts that were counted: in those behind `stoppedAt`, or somewhere
    /// that nobody knows.
    missing: String,
    holders: Vec<Row>,
    /// The `after` of the next page.
    next: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct Row {
    owner: String,
    amount: String,
    /// So many of its token accounts have something in them.
    accounts: u32,
    wallet: bool,
    /// The program that the account of the owner belongs to. `None` if there is no such account.
    program: Option<String>,
    rank: Option<usize>,
    /// `None` if they are in doubt at this moment.
    lamports: Option<u64>,
    kind: Kind,
    name: Option<&'static str>,
    /// Nobody else has these.
    #[serde(flatten)]
    lock: Option<Lock>,
}

/// What the contract of a lock says. Everything is `None` if we cannot read it.
#[derive(Debug, Default, Serialize)]
struct Lock {
    /// When the last coins become free, in seconds. If it is over, nobody has taken them out yet.
    until: Option<u64>,
    /// When the first ones do.
    from: Option<u64>,
    /// Whether the sender or the recipient can end it before.
    cancelable: Option<bool>,
    contract: Option<String>,
}

impl Row {
    fn of(count: &Count, owner: &Key, place: Option<usize>, account: &OwnerAccount) -> Self {
        let holder = place.map(|place| &count.owners[place]);
        let kind = account.what.kind();
        let lock = || match count.terms.get(owner) {
            Some(&Terms { contract, from, until, cancelable }) => {
                Lock { until, from, cancelable, contract: Some(encode_pubkey(&contract)) }
            }
            None => Lock::default(),
        };
        Self {
            owner: encode_pubkey(owner),
            amount: holder.map_or(0, |holder| holder.amount).to_string(),
            accounts: holder.map_or(0, |holder| holder.accounts),
            wallet: kind == Kind::Wallet,
            program: account.program.as_ref().map(encode_pubkey),
            rank: place.and_then(|place| count.rank(place)),
            lamports: account.lamports,
            kind,
            name: account.what.name(),
            lock: (kind == Kind::Locked).then(lock),
        }
    }
}

/// The counts that are kept.
#[derive(Default)]
pub(super) struct Kept {
    /// Those who ask for the same mint share one of these, and whoever counts has it locked.
    gates: ParkingMutex<HashMap<Key, Arc<tokio::sync::Mutex<()>>>>,
    counts: ParkingMutex<HashMap<Key, KeptCount>>,
}

struct KeptCount {
    count: Arc<Count>,
    made: Instant,
    took: Duration,
    /// Set if the list was in doubt. Then it may be right before the next layer comes.
    until: Option<Instant>,
    asked: Instant,
}

impl KeptCount {
    fn room(&self) -> usize {
        self.count.owners.len().max(LEAST_ROOM)
    }

    /// Whether somebody still gets it when it is not the newest any more.
    fn stands_in(&self) -> bool {
        self.took >= SLOW && self.made.elapsed() < SLOW_KEPT
    }
}

impl Kept {
    fn gate(&self, mint: Key) -> Arc<tokio::sync::Mutex<()>> {
        let mut gates = self.gates.lock();
        gates.retain(|_, gate| Arc::strong_count(gate) > 1);
        Arc::clone(gates.entry(mint).or_default())
    }

    /// The count that can be shown, and whether it is as good as a new one.
    fn find(&self, mint: &Key, exact_slot: u64) -> Option<(Arc<Count>, bool)> {
        let (mut counts, now) = (self.counts.lock(), Instant::now());
        let kept = counts.get_mut(mint)?;
        kept.asked = now;
        let is_good = kept.count.slot >= exact_slot && kept.until.is_none_or(|until| now < until);
        (is_good || kept.stands_in()).then(|| (Arc::clone(&kept.count), is_good))
    }

    fn keep(&self, mint: Key, count: &Arc<Count>, took: Duration, until: Option<Instant>) {
        let (mut counts, now) = (self.counts.lock(), Instant::now());
        // Nobody gets the others any more.
        counts.retain(|_, kept| kept.count.slot >= count.slot || kept.stands_in());
        counts.insert(mint, KeptCount { count: Arc::clone(count), made: now, took, until, asked: now });
        let mut room: usize = counts.values().map(KeptCount::room).sum();
        if room > MOST_KEPT {
            let mut oldest: Vec<_> = counts.iter().map(|(mint, kept)| (kept.asked, *mint)).collect();
            oldest.sort_unstable();
            for (_, mint) in oldest {
                if room <= MOST_KEPT {
                    break;
                }
                room -= counts.remove(&mint).map_or(0, |kept| kept.room());
            }
        }
    }
}

/// Counts the holders in a picture, and says how long that took. The inner `None`: there is no such mint.
fn count(
    picture: &Picture,
    mint: &Key,
    most: &Most,
    is_exact: bool,
) -> anyhow::Result<Option<Option<(Count, Duration)>>> {
    let begun = Instant::now();
    let row = picture.account(mint)?;
    let parsed = row.as_ref().and_then(|row| parse_spl_mint_account(&row.owner, &row.data));
    let (Some(row), Some(parsed)) = (row, parsed.filter(|parsed| parsed.is_initialized)) else {
        return Ok(Some(None));
    };
    let facts = MintFacts::of(&row, parsed.decimals, parsed.supply);
    let count = picture.count_holders(mint, facts, most)?;
    let is_exact = is_exact && picture.exact_account(mint)?.is_some();
    Ok(count.map(|mut count| {
        count.complete &= is_exact;
        Some((count, begun.elapsed()))
    }))
}

/// The part of a count that is asked for, with what the accounts of the owners say now.
fn page(picture: &Picture, mint: &Key, count: &Count, part: &Part, limit: usize) -> anyhow::Result<Holders> {
    let end = count.owners.len();
    let (from, to) = match part {
        Part::Rows(last) => {
            let from = last.map_or(0, |(amount, owner)| count.place_behind(amount, &owner));
            (from, from + limit)
        }
        Part::Ranks(rank) => {
            let before = rank.saturating_sub(1);
            (count.place_behind_rank(before), count.place_behind_rank(before.saturating_add(limit)))
        }
        Part::Owners(_) => (end, end),
    };
    let to = to.min(from + MOST_ROWS).min(end);
    let last = (from < to && to < end).then(|| &count.owners[to - 1]);
    let shown: Vec<(Key, Option<usize>)> = match part {
        Part::Owners(owners) => owners.iter().copied().zip(count.places(owners)).collect(),
        _ => (from..to).map(|place| (count.owners[place].owner, Some(place))).collect(),
    };
    let what = |place: usize| count.owners[place].what;
    let owners: Vec<_> = shown.iter().map(|(owner, place)| (*owner, place.map(what))).collect();
    let accounts = picture.owner_accounts(&owners)?;
    let rows = shown.iter().zip(&accounts).map(|((owner, place), account)| Row::of(count, owner, *place, account));
    Ok(Holders {
        mint: encode_pubkey(mint),
        slot: count.slot,
        complete: count.complete,
        stopped_at: count.stopped_at,
        decimals: count.mint.decimals,
        supply: count.mint.supply.to_string(),
        holder_count: count.holders(),
        account_count: count.accounts,
        top: TOP.into_iter().zip(count.top).map(|(most, sum)| (most, sum.to_string())).collect(),
        pools: count.pools.to_string(),
        locked: count.locked.to_string(),
        burned: count.burned.to_string(),
        withheld: count.withheld.to_string(),
        missing: count.missing.to_string(),
        holders: rows.collect(),
        next: last.map(|last| format!("{}-{}", last.amount, encode_pubkey(&last.owner))),
    })
}

impl RpcEngine {
    /// Who holds the coins of a mint, or why nobody can say it.
    pub(crate) async fn holders(
        self: &Arc<Self>,
        mint: Key,
        query: &HoldersQuery,
    ) -> Result<Holders, (StatusCode, String)> {
        let part = query.part().map_err(|why| (StatusCode::BAD_REQUEST, why.to_string()))?;
        let limit = query.limit.unwrap_or(ROWS).clamp(1, MOST_ROWS);
        if !self.db.is_snapshot_ready() {
            return Err((StatusCode::SERVICE_UNAVAILABLE, LOADING_MSG.to_string()));
        }
        let failed = |why: String| (StatusCode::INTERNAL_SERVER_ERROR, why);
        let count = self.count_of(mint).await.map_err(|why| match why {
            NoList::Refused(..) => (StatusCode::SERVICE_UNAVAILABLE, BUSY_MSG.to_string()),
            NoList::NotExact(why) => failed(why.message().to_string()),
        })?;
        let count = count.ok_or_else(|| (StatusCode::NOT_FOUND, NO_MINT_MSG.to_string()))?;
        let db = Arc::clone(&self.db);
        let page = move || page(&db.picture_as_it_is(), &mint, &count, &part, limit);
        let page = tokio::task::spawn_blocking(page).await.map_err(|err| failed(format!("task error: {err}")))?;
        page.map_err(|err| failed(format!("db error: {err}")))
    }

    /// The kept count of a mint, or a new one.
    async fn count_of(self: &Arc<Self>, mint: Key) -> Counted {
        let found = self.holders.find(&mint, self.db.exact_slot());
        if let Some((count, true)) = found {
            return Ok(Some(count));
        }
        let gate = self.holders.gate(mint);
        if let Some((count, _)) = found {
            // Whoever has the gate makes the next one already.
            if let Ok(gate) = gate.try_lock_owned() {
                self.count_apart(mint, gate);
            }
            return Ok(Some(count));
        }
        let gate = gate.lock_owned().await;
        // Meanwhile somebody else may have counted.
        if let Some((count, _)) = self.holders.find(&mint, self.db.exact_slot()) {
            return Ok(Some(count));
        }
        let failed = |err| Err(NotExact::Failed(format!("task error: {err}")).into());
        self.count_apart(mint, gate).await.unwrap_or_else(failed)
    }

    /// Counts in a task of its own. That goes on if whoever asks does not wait for the end, and the next one finds what
    /// has come out.
    fn count_apart(self: &Arc<Self>, mint: Key, gate: OwnedMutexGuard<()>) -> JoinHandle<Counted> {
        let engine = Arc::clone(self);
        tokio::spawn(asked_by(caller(), async move {
            let _gate = gate;
            engine.count_now(mint).await
        }))
    }

    async fn count_now(&self, mint: Key) -> Counted {
        let exact = self.look_through(ListOf::Tokens(mint), ReadAt::default(), move |picture, most| {
            count(picture, &mint, &most, true)
        });
        let (found, is_exact) = match exact.await {
            Ok((_, found)) => (found, true),
            // What there is can be shown, as long as the answer says that something may be wrong.
            Err(NoList::NotExact(NotExact::Unknown { .. })) => {
                let as_it_is = self.look_in_doubt(move |picture, most| count(picture, &mint, &most, false));
                (as_it_is.await?, false)
            }
            Err(why) => return Err(why),
        };
        let Some((count, took)) = found else {
            return Ok(None);
        };
        let count = Arc::new(count);
        let until = (!is_exact).then(|| Instant::now() + (took * DOUBT_TIMES).min(DOUBT_KEPT));
        self.holders.keep(mint, &count, took, until);
        Ok(Some(count))
    }
}

#[cfg(test)]
mod tests;
