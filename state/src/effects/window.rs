//! Goes through all blocks between two exact slots with what the engine says of them.

use super::frame::{Frame, Order, NO_SUM};
use super::judge::{Judge, Stand};
use super::{Call, Effect, Judged, Purse, Seen, Watch, PACKING};
use crate::db::results::Results;
use crate::db::{ChainBlock, Picture, StateDb};
use crate::exact::{Key, KeyState};
use crate::rpc::units::decimals_of;
use crate::solana::{parse_transaction_with_lookup, ParsedTx};
use crate::types::{decode_base58_32, StoredAccount, StoredTx, SPL_TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID, WRAPPED_SOL_MINT};
use anyhow::{Context, Result};
use serde_json::Value;
use std::cell::RefCell;
use std::collections::{BTreeMap, HashMap};
use std::hash::{BuildHasher, Hasher};

/// The runtime makes this account up for every transaction. It has no lamports, and is nowhere on the chain.
const INSTRUCTIONS_SYSVAR: Key = decode_base58_32("Sysvar1nstructions1111111111111111111111111");
/// The engine does not know the decimals of the mint.
const NO_DECIMALS: u8 = 255;
/// So many accounts are read at a time.
const READ_AT_ONCE: usize = 8_192;

/// What came of a window.
#[derive(Debug, Default, PartialEq, Eq)]
pub(super) struct Report {
    pub blocks: usize,
    /// So many of them the engine has told.
    pub told_blocks: usize,
    pub txs: usize,
    /// So many of them the engine has told, and so many of those count.
    pub told: usize,
    pub counted: usize,
    /// Those that ended otherwise than the peers say, or whose result nobody has told us.
    pub other_result: usize,
    /// Those that do not take just their fee.
    pub other_sum: usize,
    pub accounts: usize,
    pub torn: usize,
    pub ended_otherwise: usize,
}

/// A block that waits for the verdict.
struct Block {
    slot: u64,
    parent: u64,
    blockhash: Key,
    /// The numbers that the judge has given to the transactions in the body.
    numbers: Vec<usize>,
    body: Vec<u8>,
    watched: Vec<Watched>,
}

struct Watched {
    signature: [u8; 64],
    keys: Vec<Key>,
    /// Encoded, with its number.
    effect: Option<(Vec<u8>, usize)>,
}

struct Window<'a> {
    db: &'a StateDb,
    first: &'a Picture<'a>,
    last: &'a Picture<'a>,
    judge: Judge,
    results: Results<'a>,
    /// Makes the fingerprints of the token accounts.
    state: KeyState,
    /// The lookup tables that were asked for, and the decimals.
    tables: RefCell<HashMap<Key, Option<StoredAccount>>>,
    decimals: HashMap<Key, Option<u8>>,
    /// The number of the next transaction.
    next: usize,
    report: Report,
}

/// Judges what the engine says about the blocks after `first` up to `last`, keeps what counts and tells it to `watch`.
pub(super) fn judge(
    db: &StateDb,
    first: &Picture<'_>,
    last: &Picture<'_>,
    frames: &BTreeMap<u64, Vec<u8>>,
    watch: Option<&dyn Watch>,
) -> Result<Report> {
    let mut window = Window {
        db,
        first,
        last,
        judge: Judge::default(),
        results: db.results(),
        state: KeyState::default(),
        tables: RefCell::default(),
        decimals: HashMap::from([(WRAPPED_SOL_MINT, Some(9))]),
        next: 0,
        report: Report::default(),
    };
    let mut blocks = Vec::new();
    for chain in db.chain_blocks(first.slot + 1, last.slot, usize::MAX)? {
        blocks.push(window.go_through(&chain, frames.get(&chain.slot), watch)?);
    }
    let Window { judge, state, mut report, .. } = window;
    let verdict = judge.verdict(|keys| stands(last, &state, keys))?;
    report.accounts = verdict.accounts;
    report.torn = verdict.torn;
    report.ended_otherwise = verdict.ended_otherwise;

    let mut judged = Vec::with_capacity(blocks.len());
    for block in &mut blocks {
        let counts: Vec<bool> = block.numbers.iter().map(|number| verdict.counts[*number]).collect();
        report.counted += counts.iter().filter(|counts| **counts).count();
        if counts.contains(&true) {
            let body = std::mem::take(&mut block.body);
            judged.push(Judged { slot: block.slot, blockhash: block.blockhash, counts, body });
        }
    }
    db.put_effects((first.slot, last.slot), &judged)?;
    if let Some(watch) = watch {
        for block in &blocks {
            let seen: Vec<Seen<'_>> = block.watched.iter().map(|tx| tx.seen(&verdict.counts)).collect::<Result<_>>()?;
            watch.hear(block.slot, block.parent, &seen);
        }
    }
    Ok(report)
}

impl Watched {
    fn seen(&self, counts: &[bool]) -> Result<Seen<'_>> {
        let effect = self.effect.as_ref().map(|(raw, _)| bincode::deserialize(raw)).transpose();
        Ok(Seen {
            signature: self.signature,
            keys: &self.keys,
            effect: effect.context("failed to decode what a transaction did")?,
            counts: self.effect.as_ref().is_some_and(|(_, number)| counts[*number]),
        })
    }
}

/// What accounts have in a picture, `None` where that is not known.
fn stands(picture: &Picture<'_>, state: &KeyState, keys: &[Key]) -> Result<Vec<Option<Stand>>> {
    let mut out = Vec::with_capacity(keys.len());
    for keys in keys.chunks(READ_AT_ONCE) {
        out.extend(picture.known(keys, |row| row.map_or_else(Stand::default, |row| stand_of(state, row)))?);
    }
    Ok(out)
}

fn stand_of(state: &KeyState, row: &StoredAccount) -> Stand {
    if row.lamports == 0 {
        return Stand::default();
    }
    let mut stand = Stand { lamports: row.lamports, ..Stand::default() };
    if crate::db::programs::is_token_account(row) {
        let key = |at: usize| row.data[at..at + 32].try_into().unwrap();
        stand.purse = purse_print(state, &key(0), &key(32), &row.owner);
        stand.amount = u64::from_le_bytes(row.data[64..72].try_into().unwrap());
    }
    stand
}

/// Never 0, which is no token account.
fn purse_print(state: &KeyState, mint: &Key, owner: &Key, program: &Key) -> u64 {
    let mut hasher = state.build_hasher();
    [mint, owner, program].into_iter().for_each(|key| hasher.write(key));
    hasher.finish().max(1)
}

impl<'a> Window<'a> {
    fn go_through(&mut self, chain: &ChainBlock, frame: Option<&Vec<u8>>, watch: Option<&dyn Watch>) -> Result<Block> {
        let txs = self.db.txs_in(chain.slot)?;
        let raw = frame.map(|frame| zstd::decode_all(frame.as_slice())).transpose().context("failed to unpack a block")?;
        let frame = raw.as_deref().map(Frame::read).transpose()?;
        // The engine can have run a block that the chain has left behind.
        let frame = frame.filter(|frame| (frame.slot, frame.blockhash) == (chain.slot, chain.blockhash));
        self.report.blocks += 1;
        self.report.told_blocks += usize::from(frame.is_some());
        self.report.txs += txs.len();
        let order = frame.as_ref().map_or(Order::Solana, |frame| frame.order);
        let mut told: HashMap<[u8; 64], Effect<'_>> =
            frame.map(|frame| frame.txs.into_iter().collect()).unwrap_or_default();

        let parsed: Vec<Option<ParsedTx>> =
            txs.iter().map(|tx| parse_transaction_with_lookup(&tx.raw, |key| self.table(key))).collect();
        let named = parsed.iter().flatten().flat_map(|tx| &tx.all_keys).filter(|key| **key != INSTRUCTIONS_SYSVAR);
        let new = self.judge.unknown(named);
        for (key, stand) in new.iter().zip(stands(self.first, &self.state, &new)?) {
            self.judge.meet(*key, stand);
        }

        let mut block = Block {
            slot: chain.slot,
            parent: chain.parent_slot,
            blockhash: chain.blockhash,
            numbers: Vec::new(),
            body: Vec::new(),
            watched: Vec::new(),
        };
        let mut effects = Vec::with_capacity(told.len());
        for (tx, parsed) in txs.iter().zip(&parsed) {
            let effect = match (told.remove(&tx.signature), parsed) {
                (Some(effect), Some(parsed)) => self.take(tx, parsed, effect, order)?,
                _ => None,
            };
            if effect.is_none() {
                let writes = parsed.iter().flat_map(|tx| &tx.writable);
                self.judge.miss(writes);
            }
            let keys = parsed.as_ref().map_or(&[][..], |tx| &tx.all_keys);
            if watch.is_some_and(|watch| watch.wants(keys)) {
                let encoded = effect.as_ref().map(bincode::serialize).transpose();
                let encoded = encoded.context("failed to encode what a transaction did")?;
                block.watched.push(Watched {
                    signature: tx.signature,
                    keys: keys.to_vec(),
                    effect: encoded.map(|raw| (raw, self.next)),
                });
            }
            if let Some(effect) = effect {
                self.report.told += 1;
                block.numbers.push(self.next);
                effects.push(effect);
            }
            self.next += 1;
        }
        let body = bincode::serialize(&effects).context("failed to encode what a block did")?;
        block.body = zstd::encode_all(body.as_slice(), PACKING).context("failed to pack what a block did")?;
        Ok(block)
    }

    /// A lookup table with everything that was ever in it. It only grows, until it is closed.
    fn table(&self, key: &Key) -> Option<StoredAccount> {
        let mut tables = self.tables.borrow_mut();
        let table = tables.entry(*key).or_insert_with(|| {
            let read = |picture: &Picture<'_>| picture.account(key).ok().flatten();
            read(self.last).or_else(|| read(self.first))
        });
        table.clone()
    }

    /// Brings an effect into the order of Solana and hands it to the judge. `None` if it does not belong to the
    /// transaction, or if the engine does not know everything.
    fn take<'e>(
        &mut self,
        tx: &StoredTx,
        parsed: &ParsedTx,
        mut effect: Effect<'e>,
        order: Order,
    ) -> Result<Option<Effect<'e>>> {
        let keys = &parsed.all_keys;
        if !parsed.alt_resolved || effect.before.len() != keys.len() {
            return Ok(None);
        }
        if order == Order::Tables {
            put_in_order(&mut effect, parsed);
        }
        for (key, sum) in keys.iter().zip(&mut effect.before) {
            if *key == INSTRUCTIONS_SYSVAR && *sum == NO_SUM {
                *sum = 0;
            }
        }
        let known = |account: &u8| usize::from(*account) < keys.len();
        let is_whole = effect.before.iter().chain(effect.after.iter().map(|(_, sum)| sum)).all(|sum| *sum != NO_SUM)
            && effect.after.iter().map(|(account, _)| account).all(known)
            && effect.purses.iter().map(|purse| &purse.account).all(known)
            && effect.calls.iter().flatten().all(|call| known(&call.program) && call.accounts.iter().all(known));
        if !is_whole {
            return Ok(None);
        }
        effect.place = tx.tx_index;

        let mut stands: Vec<(Stand, Stand)> = Vec::with_capacity(keys.len());
        stands.extend(effect.before.iter().map(|sum| {
            let stand = Stand { lamports: *sum, ..Stand::default() };
            (stand, stand)
        }));
        for (account, sum) in &effect.after {
            stands[usize::from(*account)].1.lamports = *sum;
        }
        for purse in &effect.purses {
            let (before, after) = &mut stands[usize::from(purse.account)];
            let print = purse_print(&self.state, &purse.mint, &purse.owner, &purse.program());
            for (stand, amount) in [(before, purse.had()), (after, purse.has())] {
                if let Some(amount) = amount {
                    (stand.purse, stand.amount) = (print, amount);
                }
            }
        }

        let sum = |of: fn(&(Stand, Stand)) -> u64| stands.iter().map(|stand| u128::from(of(stand))).sum::<u128>();
        let takes_its_fee = effect.fee == parsed.fee
            && sum(|(before, _)| before.lamports) == sum(|(_, after)| after.lamports) + u128::from(parsed.fee);
        let ends_as_told = match self.results.of(tx.slot, tx.tx_index)? {
            (true, err) => is_same(err.as_deref(), effect.err),
            (false, _) => false,
        };
        self.report.other_sum += usize::from(!takes_its_fee);
        self.report.other_result += usize::from(!ends_as_told);
        let named = keys.iter().zip(&stands).filter(|(key, _)| **key != INSTRUCTIONS_SYSVAR);
        self.judge.hear(named.map(|(key, (before, after))| (key, *before, *after)), takes_its_fee && ends_as_told);

        // Solana only looks for token accounts if the transaction names one of their programs.
        if !keys.iter().any(|key| [SPL_TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID].contains(key)) {
            effect.purses.clear();
        }
        let mut purses = std::mem::take(&mut effect.purses);
        purses.retain_mut(|purse| self.name_decimals(purse));
        effect.purses = purses;
        Ok(Some(effect))
    }

    /// Fills in the decimals if the engine did not know them. False if the mint does not exist.
    fn name_decimals(&mut self, purse: &mut Purse) -> bool {
        if purse.decimals != NO_DECIMALS {
            return true;
        }
        let known = self.decimals.entry(purse.mint).or_insert_with(|| {
            let read = |picture: &Picture<'_>| picture.account(&purse.mint).ok().flatten();
            let mint = read(self.last).or_else(|| read(self.first))?;
            decimals_of(&mint)
        });
        known.map(|decimals| purse.decimals = decimals).is_some()
    }
}

/// Whether two errors in the JSON of Solana are the same.
pub(crate) fn is_same(one: Option<&str>, other: Option<&str>) -> bool {
    let read = |err: Option<&str>| err.map(serde_json::from_str::<Value>).transpose().ok();
    one == other || read(one).is_some_and(|one| Some(one) == read(other))
}

/// Brings the balances from the order of the tables into that of Solana.
fn put_in_order(effect: &mut Effect<'_>, parsed: &ParsedTx) {
    let own = parsed.static_key_count;
    let mut readable = own + parsed.lookups.iter().map(|table| table.writable_indexes.len()).sum::<usize>();
    let mut writable = own;
    let mut places: Vec<usize> = (0..own).collect();
    for table in &parsed.lookups {
        for (next, count) in [(&mut writable, table.writable_indexes.len()), (&mut readable, table.readonly_indexes.len())] {
            places.extend(*next..*next + count);
            *next += count;
        }
    }
    if places.len() != effect.before.len() {
        return;
    }
    let sums = std::mem::replace(&mut effect.before, vec![0; places.len()]);
    for (place, sum) in places.iter().zip(sums) {
        effect.before[*place] = sum;
    }
    let place = |account: &mut u8| {
        if let Some(place) = places.get(usize::from(*account)) {
            *account = *place as u8;
        }
    };
    effect.after.iter_mut().for_each(|(account, _)| place(account));
    effect.after.sort_by_key(|(account, _)| *account);
    effect.purses.iter_mut().for_each(|purse| place(&mut purse.account));
    effect.purses.sort_by_key(|purse| purse.account);
}

#[cfg(test)]
#[path = "tests.rs"]
pub(crate) mod tests;
