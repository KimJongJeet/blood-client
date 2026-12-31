//! Goes through all blocks between two exact slots with what the engine says of them.

use super::frame::{Frame, Order, NO_SUM};
use super::judge::{Change, Judge, Stand};
use super::{Call, Effect, Judged, Purse, PACKING};
use crate::db::results::{has_paid, Results};
use crate::db::{ChainBlock, Picture, StateDb};
use crate::exact::{Key, KeyState};
use crate::rpc::units::decimals_of;
use crate::solana::{parse_transaction_with_lookup, CompiledInstruction, ParsedTx, Rent, SYSVAR_RENT_ID};
use crate::types::{
    decode_base58_32, StoredAccount, StoredTx, COMPUTE_BUDGET_PROGRAM_ID, MEMO_V1_PROGRAM_ID, MEMO_V2_PROGRAM_ID,
    SPL_TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID, WRAPPED_SOL_MINT,
};
use anyhow::{Context, Result};
use serde_json::Value;
use std::cell::RefCell;
use std::collections::{BTreeMap, HashMap};
use std::hash::{BuildHasher, Hasher};

/// The runtime makes this account up for every transaction. It has no lamports, and is nowhere on the chain.
const INSTRUCTIONS_SYSVAR: Key = decode_base58_32("Sysvar1nstructions1111111111111111111111111");
/// The engine does not know the decimals of the mint.
pub(super) const NO_DECIMALS: u8 = 255;
const TOKEN_PROGRAMS: [Key; 2] = [SPL_TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID];
/// Jito's. Half of all transactions put a tip into one of its eight accounts, and with every new leader it takes out all but
/// their rent, for the leader before and for whoever builds the blocks. The new one pays the fee, and his account is
/// always wrong here: nobody tells the engine what he earns with his blocks.
const TIP_PAYMENT: Key = decode_base58_32("T1pyyaTNZsKv2WcRAB8oVnk93mLJw2XzjtVYqCsaHqt");
const TIP_ACCOUNTS: [Key; 8] = [
    decode_base58_32("96gYZGLnJYVFmbjzopPSU6QiEV5fGqZNyN9nmNhvrZU5"),
    decode_base58_32("HFqU5x63VTqvQss8hp11i4wVV8bD44PvwucfZ2bU7gRe"),
    decode_base58_32("Cw8CFyM9FkoMi7K7Crf6HNQqf4uEMzpKw6QNghXLvLkY"),
    decode_base58_32("ADaUMid9yfUytqMBgopwjb2DTLSokTSzL1zt6iGPaS49"),
    decode_base58_32("DfXygSm4jCyNCybVYYK6DwvWqjKee8pbDmJGcLWNDXjh"),
    decode_base58_32("ADuUkR4vqLUMWXxW9gh6D6L8pMSawimctcNZ5pGwDcEt"),
    decode_base58_32("DttWaMuVvTiduZRnguLF7jNxTgiMBZ1hyAumKUiL2KRL"),
    decode_base58_32("3AVi9Tg9Uo68tJfuvoKvqKNWKkC5wPdSSdeBnizKZ6jT"),
];
/// So many bytes each of the eight has.
const TIPS_SIZE: usize = 8;
/// The builder gets so many hundredths of the tips, and the leader before gets the rest.
const TIPS_ARE_SHARED_BY: u64 = 100;
/// Many leaders put a memo behind it.
const MOVE_NOTHING: [Key; 3] = [COMPUTE_BUDGET_PROGRAM_ID, MEMO_V1_PROGRAM_ID, MEMO_V2_PROGRAM_ID];
/// So many accounts are read at a time.
const READ_AT_ONCE: usize = 8_192;

/// What came of a window.
#[derive(Debug, Default, PartialEq, Eq)]
pub(super) struct Report {
    /// The slot in front of which a block is missing, or of whose block not everything is known that it has written.
    /// Then nothing counts.
    pub hole: Option<u64>,
    pub blocks: usize,
    /// So many of them the engine has told.
    pub told_blocks: usize,
    pub txs: usize,
    /// So many of them the engine has told, and so many of those count.
    pub told: usize,
    pub counted: usize,
    /// Those whose result nobody has told us, and those that ended otherwise than the peers say.
    pub no_result: usize,
    pub other_result: usize,
    /// Those that do not take just their fee.
    pub other_sum: usize,
    /// Those with a mint whose decimals nobody knows.
    pub no_decimals: usize,
    pub accounts: usize,
    pub torn: usize,
    pub ended_otherwise: usize,
}

/// A block that waits for the verdict.
struct Block {
    slot: u64,
    blockhash: Key,
    /// The numbers that the judge has given to the transactions in the body.
    numbers: Vec<usize>,
    body: Vec<u8>,
}

struct Window<'a> {
    db: &'a StateDb,
    first: &'a Picture<'a>,
    last: &'a Picture<'a>,
    rent: Rent,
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

/// Judges what the engine says about the blocks after `first` up to `last` and keeps what counts.
pub(super) fn judge(
    db: &StateDb,
    first: &Picture<'_>,
    last: &Picture<'_>,
    frames: &BTreeMap<u64, Vec<u8>>,
) -> Result<Report> {
    let chain = db.chain_blocks(first.slot + 1, last.slot, usize::MAX)?;
    let report = Report { blocks: chain.len(), ..Report::default() };
    let mut parent = first.slot;
    for block in &chain {
        if block.parent_slot != parent {
            return Ok(Report { hole: Some(block.slot), ..report });
        }
        parent = block.slot;
    }
    if parent != last.slot {
        return Ok(Report { hole: Some(last.slot), ..report });
    }

    let rent = last.exact_account(&SYSVAR_RENT_ID)?.and_then(|row| Rent::read(&row.data)).context("the rent is not known")?;
    let mut window = Window {
        db,
        first,
        last,
        judge: Judge::new(&rent),
        rent,
        results: db.results(),
        state: KeyState::default(),
        tables: RefCell::default(),
        decimals: HashMap::from([(WRAPPED_SOL_MINT, Some(9))]),
        next: 0,
        report,
    };
    let mut blocks = Vec::with_capacity(chain.len());
    for block in &chain {
        let Some(told) = window.go_through(block, frames.get(&block.slot))? else {
            return Ok(Report { hole: Some(block.slot), ..window.report });
        };
        blocks.push(told);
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
    Ok(report)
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
    if crate::db::programs::is_token_account(&row.owner, &row.data) {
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

/// Whether coins of this mint were made or burned by a transaction with these token accounts. The last piece does not
/// count, there is never more of an NFT. Neither does wrapped SOL: its lamports show where it went.
fn is_made(purses: &[Purse], mint: &Key) -> bool {
    let sum = |of: fn(&Purse) -> Option<u64>| {
        let amounts = purses.iter().filter(|purse| purse.mint == *mint).filter_map(of);
        amounts.map(u128::from).sum::<u128>()
    };
    let (had, has) = (sum(Purse::had), sum(Purse::has));
    had != has && had.max(has) > 1 && *mint != WRAPPED_SOL_MINT
}

impl<'a> Window<'a> {
    /// Hands the next block to the judge. `None` if we do not know everything that it could have written.
    fn go_through(&mut self, chain: &ChainBlock, frame: Option<&Vec<u8>>) -> Result<Option<Block>> {
        if self.db.exact.touch.is_unreadable(chain.slot) {
            return Ok(None);
        }
        let Some(txs) = self.db.txs_in(chain.slot)? else {
            return Ok(None);
        };
        let parse = |tx: &StoredTx| {
            parse_transaction_with_lookup(&tx.raw, |key| self.table(key)).filter(|parsed| parsed.alt_resolved)
        };
        let Some(parsed) = txs.iter().map(parse).collect::<Option<Vec<ParsedTx>>>() else {
            return Ok(None);
        };
        let raw = frame.map(|frame| zstd::decode_all(frame.as_slice())).transpose().context("failed to unpack a block")?;
        let frame = raw.as_deref().map(Frame::read).transpose()?;
        // The engine can have run a block that the chain has left behind.
        let frame = frame.filter(|frame| (frame.slot, frame.blockhash) == (chain.slot, chain.blockhash));
        self.report.told_blocks += usize::from(frame.is_some());
        self.report.txs += txs.len();
        let order = frame.as_ref().map_or(Order::Solana, |frame| frame.order);
        let mut told: HashMap<[u8; 64], Effect<'_>> =
            frame.map(|frame| frame.txs.into_iter().collect()).unwrap_or_default();

        let named = parsed.iter().flat_map(|tx| &tx.all_keys).filter(|key| **key != INSTRUCTIONS_SYSVAR);
        let new = self.judge.unknown(named);
        for (key, stand) in new.iter().zip(stands(self.first, &self.state, &new)?) {
            self.judge.meet(*key, stand);
        }

        let mut block = Block {
            slot: chain.slot,
            blockhash: chain.blockhash,
            numbers: Vec::new(),
            body: Vec::new(),
        };
        let mut effects = Vec::with_capacity(told.len());
        for (tx, parsed) in txs.iter().zip(&parsed) {
            let ending = self.results.of(tx.slot, tx.tx_index)?;
            match told.remove(&tx.signature).and_then(|effect| whole(effect, parsed, order)) {
                Some(mut effect) => {
                    if self.hear(tx, parsed, &mut effect, &ending)? {
                        block.numbers.push(self.next);
                        effects.push(effect);
                    }
                }
                None if has_failed(&ending) => {
                    self.judge.pay(&parsed.all_keys[0], paid(parsed, ending.1.as_deref()));
                }
                None => self.judge.miss(parsed.writable.iter()),
            }
            self.next += 1;
        }
        let body = bincode::serialize(&effects).context("failed to encode what a block did")?;
        block.body = zstd::encode_all(body.as_slice(), PACKING).context("failed to pack what a block did")?;
        Ok(Some(block))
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

    /// Hands to the judge what a transaction did. False if nobody can be told of it, because nobody knows the decimals of
    /// one of its mints, or because it has failed otherwise than the engine says.
    fn hear(&mut self, tx: &StoredTx, parsed: &ParsedTx, effect: &mut Effect<'_>, ending: &Ending) -> Result<bool> {
        let keys = &parsed.all_keys;
        effect.place = tx.tx_index;

        let mut changes: Vec<Change> = Vec::with_capacity(keys.len());
        changes.extend(effect.before.iter().zip(&parsed.effective_writable).map(|(sum, writable)| {
            let stand = Stand { lamports: *sum, ..Stand::default() };
            Change { before: stand, after: stand, writable: *writable, ..Change::default() }
        }));
        for (account, sum) in &effect.after {
            changes[usize::from(*account)].after.lamports = *sum;
        }
        if effect.err.is_none() && takes_out_tips(parsed) {
            let left = self.rent.minimum(TIPS_SIZE);
            let mut tips = 0;
            for (change, _) in changes.iter_mut().zip(keys).filter(|(_, key)| TIP_ACCOUNTS.contains(key)) {
                change.is_drained = change.writable && change.after.lamports == left;
                tips += if change.is_drained { change.before.lamports.saturating_sub(left) } else { 0 };
            }
            // Whoever gets nothing of so many that everybody's share is at least a lamport never gets any, like the one who
            // is only named as the next. He who pays gets none either if he is not named as somebody else as well.
            let is_named_once = |named: &CompiledInstruction| named.accounts.iter().filter(|key| **key == 0).count() < 2;
            for (n, change) in changes.iter_mut().enumerate() {
                let pays = if n == 0 { parsed.fee } else { 0 };
                change.only_pays = change.before.lamports.checked_sub(change.after.lamports) == Some(pays)
                    && (tips >= TIPS_ARE_SHARED_BY || n == 0 && parsed.instructions.iter().all(is_named_once));
            }
        }
        for purse in &effect.purses {
            let change = &mut changes[usize::from(purse.account)];
            let print = purse_print(&self.state, &purse.mint, &purse.owner, &purse.program());
            for (stand, amount) in [(&mut change.before, purse.had()), (&mut change.after, purse.has())] {
                if let Some(amount) = amount {
                    (stand.purse, stand.amount) = (print, amount);
                }
            }
            change.made |= is_made(&effect.purses, &purse.mint);
        }
        if !names_tokens(parsed) {
            effect.purses.clear();
        }

        let sum = |of: fn(&Change) -> u64| changes.iter().map(|change| u128::from(of(change))).sum::<u128>();
        let fee = paid(parsed, ending.1.as_deref());
        let takes_its_fee = effect.fee == fee
            && sum(|change| change.before.lamports) == sum(|change| change.after.lamports) + u128::from(fee);
        let (is_known, err) = ending;
        let ends_as_told = *is_known && is_same(err.as_deref(), effect.err);
        let mut has_decimals = true;
        for purse in &mut effect.purses {
            has_decimals &= self.name_decimals(purse);
        }
        self.report.told += 1;
        self.report.other_sum += usize::from(!takes_its_fee);
        self.report.no_result += usize::from(!is_known);
        self.report.other_result += usize::from(*is_known && !ends_as_told);
        self.report.no_decimals += usize::from(!has_decimals);
        let fits = takes_its_fee && ends_as_told;
        if has_failed(ending) {
            // Nothing can have gone from one of its accounts to another one.
            let (payer, others) = changes.split_first_mut().context("a transaction without an account")?;
            if !fits || others.iter().any(|change| change.before != change.after) {
                self.judge.pay(&keys[0], fee);
                return Ok(false);
            }
            payer.only_pays = true;
            others.iter_mut().for_each(|change| change.writable = false);
        }
        let named = keys.iter().zip(changes).filter(|(key, _)| **key != INSTRUCTIONS_SYSVAR);
        self.judge.hear(named, fits);
        Ok(has_decimals)
    }

    /// Fills in the decimals if the engine did not know them, because the mint is gone by now. It can be so short-lived
    /// that no exact slot has it, like the NFT of a position. Then an earlier transaction has told them. False if nobody
    /// has.
    fn name_decimals(&mut self, purse: &mut Purse) -> bool {
        if purse.decimals != NO_DECIMALS {
            self.decimals.insert(purse.mint, Some(purse.decimals));
            return true;
        }
        let known = self.decimals.entry(purse.mint).or_insert_with(|| {
            let read = |picture: &Picture<'_>| decimals_of(&picture.account(&purse.mint).ok().flatten()?);
            read(self.first).or_else(|| read(self.last))
        });
        known.map(|decimals| purse.decimals = decimals).is_some()
    }
}

/// Whether it is settled how a transaction has ended, see `results.rs` of the store, and its error if it has failed.
type Ending = (bool, Option<String>);

fn has_failed((is_known, err): &Ending) -> bool {
    *is_known && err.is_some()
}

/// What a transaction with this error, or without one, has paid. That is nothing if Solana has refused its payer.
pub(super) fn paid(parsed: &ParsedTx, err: Option<&str>) -> u64 {
    if has_paid(err) {
        parsed.fee
    } else {
        0
    }
}

/// Solana only looks for token accounts if the transaction names one of their programs.
pub(super) fn names_tokens(parsed: &ParsedTx) -> bool {
    parsed.all_keys.iter().any(|key| TOKEN_PROGRAMS.contains(key))
}

/// Whether a transaction calls Jito's program for the tips, and beside it only programs that move nothing.
fn takes_out_tips(parsed: &ParsedTx) -> bool {
    let program = |call: &CompiledInstruction| parsed.all_keys.get(usize::from(call.program_id_index));
    let is_one = |program: Option<&Key>| {
        program.is_some_and(|program| *program == TIP_PAYMENT || MOVE_NOTHING.contains(program))
    };
    parsed.instructions.iter().map(program).any(|program| program == Some(&TIP_PAYMENT))
        && parsed.instructions.iter().map(program).all(is_one)
}

/// Whether two errors in the JSON of Solana are the same.
pub(crate) fn is_same(one: Option<&str>, other: Option<&str>) -> bool {
    let read = |err: Option<&str>| err.map(serde_json::from_str::<Value>).transpose().ok();
    one == other || read(one).is_some_and(|one| Some(one) == read(other))
}

/// An effect in the order of Solana. `None` if it does not belong to the transaction, or if the engine does not know
/// everything.
pub(super) fn whole<'e>(mut effect: Effect<'e>, parsed: &ParsedTx, order: Order) -> Option<Effect<'e>> {
    let keys = &parsed.all_keys;
    if effect.before.len() != keys.len() {
        return None;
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
    is_whole.then_some(effect)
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
