//! How the recorded transactions ended: as two witnesses tell it, or unknown.
//!
//! A block lists its transactions, but not what became of them. Every validator remembers that for the last 300
//! blocks in its status cache, and a copy of the cache is in every snapshot it hands out: a piece of each
//! signature, with the error of the transaction or without one.
//!
//! Nothing in an archive proves this copy, the hash in its name covers the accounts only. So a result counts
//! when two witnesses tell the same: two different peers, or one peer and our own engine, which has run the block
//! itself. The engine alone settles nothing. A transaction that a cache does not name is unknown and not fine:
//! some validators write caches without signatures and without errors.
//!
//! The results of a block are one small row in the meta column family, and everybody who reads a transaction
//! gets them from there. The flag and the error in the stored transaction itself do not count. Older versions
//! wrote there what the engine alone had said.
//!
//! They come about a minute after their block. In that minute the sender of a transaction must not hear that
//! its time is over: he would take it for lost and sign another one. So two slots follow behind the tip: up to
//! [`StateDb::settled_slot`] everything is known, and [`StateDb::deadline_slot`] is the one for whoever asks
//! whether a time is over.

use super::effects::is_same;
use super::height::{key, ChainBlock};
use super::{StateDb, CF_META};
use crate::types::{decode_signature, StoredBlock, StoredTx};
use anyhow::{bail, ensure, Context, Result};
use parking_lot::Mutex;
use rocksdb::WriteBatch;
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::collections::{BTreeMap, HashMap, VecDeque};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, Instant};
use tracing::warn;

const ROW_PREFIX: &[u8; 4] = b"res:";

/// The same row for a block of which one peer and our engine have not settled every transaction. The readers tell what is
/// in it, but the block stays open for a second peer.
const PART_PREFIX: &[u8; 4] = b"rsp:";

/// The archives that the peers had at last, see `snapshot/results.rs`.
const META_ARCHIVES: &[u8] = b"result_archives";

/// If so many peers contradict each other about a transaction, its result stays unknown.
const MOST_PEERS: usize = 4;

/// What a single peer told is forgotten when the chain is so many slots further.
const TOLD_SLOTS: u64 = 1_500;

/// So long the results of a block are waited for, and a block that was missed. An archive has the results of 300
/// blocks, it is the newest of its peer for 200 slots, and 200 more go by until it is there and read. What comes
/// later is still taken, but nobody waits for it.
const GIVEN_UP_SLOTS: u64 = 700;

/// So long after new results a time that runs out with them is still said to run. Some callers look for the
/// result only every few seconds, and at the time after that.
const HEAD_START: Duration = Duration::from_secs(5);

/// Bytes of a signature that a status cache keeps.
const PIECE: usize = 20;

/// How a transaction ended: with an error, in the JSON of Solana, or without one.
pub(super) type Ending = Option<String>;

/// The results of one block.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
struct Row {
    blockhash: [u8; 32],
    txs: u32,
    /// Every error that occurs, once.
    errors: Vec<String>,
    /// The place of each failed transaction in the block, and that of its error in `errors`.
    failed: Vec<(u16, u16)>,
    /// The places of the transactions whose result is unknown.
    unknown: Vec<u16>,
}

impl Row {
    fn new(blockhash: [u8; 32], endings: &[Option<Ending>]) -> Self {
        let mut row = Self {
            blockhash,
            txs: endings.len() as u32,
            errors: Vec::new(),
            failed: Vec::new(),
            unknown: Vec::new(),
        };
        let mut numbers: HashMap<&str, u16> = HashMap::new();
        for (place, ending) in endings.iter().enumerate() {
            match ending {
                None => row.unknown.push(place as u16),
                Some(None) => {}
                Some(Some(error)) => {
                    let number = *numbers.entry(error).or_insert_with(|| {
                        row.errors.push(error.clone());
                        row.errors.len() as u16 - 1
                    });
                    row.failed.push((place as u16, number));
                }
            }
        }
        row
    }

    fn ending(&self, place: u32) -> Option<Ending> {
        if place >= self.txs {
            return None;
        }
        let place = place as u16;
        if self.unknown.binary_search(&place).is_ok() {
            return None;
        }
        match self.failed.binary_search_by_key(&place, |(failed, _)| *failed) {
            Ok(at) => Some(Some(self.errors.get(usize::from(self.failed[at].1))?.clone())),
            Err(_) => Some(None),
        }
    }
}

/// Looks up results, and keeps those of the block that it saw last.
pub(super) struct Results<'a> {
    db: &'a StateDb,
    seen: Option<(u64, Option<Row>)>,
}

impl Results<'_> {
    /// The result of the transaction at `place` in the block of `slot`, as the readers hand it out: whether it
    /// is known, and the error if there is one.
    pub(super) fn of(&mut self, slot: u64, place: u32) -> Result<(bool, Option<String>)> {
        if self.seen.as_ref().is_none_or(|(seen, _)| *seen != slot) {
            self.seen = Some((slot, self.db.results_row(slot)?));
        }
        let row = self.seen.as_ref().and_then(|(_, row)| row.as_ref());
        let ending = row.and_then(|row| row.ending(place));
        Ok((ending.is_some(), ending.flatten()))
    }

    /// Writes into a stored transaction how it has ended, as far as that is known, and what it has paid.
    pub(super) fn complete(&mut self, tx: &mut StoredTx) -> Result<()> {
        (tx.exec_verified, tx.err) = self.of(tx.slot, tx.tx_index)?;
        if !has_paid(tx.err.as_deref()) {
            tx.fee = 0;
        }
        Ok(())
    }
}

/// What one peer tells about one block.
struct Telling {
    peer: String,
    blockhash: [u8; 32],
    /// So many transactions of the block are stored.
    stored: usize,
    endings: Vec<Option<Ending>>,
}

/// What was told about blocks that need more peers, and how far the results go.
#[derive(Default)]
pub(super) struct Told {
    blocks: Mutex<BTreeMap<u64, Vec<Telling>>>,
    /// The newest block that a peer has told of.
    newest: AtomicU64,
    settled: Mutex<Settled>,
}

/// Up to where nothing is open.
#[derive(Default)]
struct Settled {
    slot: u64,
    /// When new results were written, or none while they are, and the slot from before that. The oldest first, and
    /// none older than `HEAD_START`.
    before: VecDeque<(Option<Instant>, u64)>,
}

/// The endings that two witnesses agree about, and whether they contradict each other elsewhere. The witnesses are the
/// peers and our own engine. What two peers say goes first.
fn agreed(told: &[Telling], engine: &HashMap<u32, Ending>) -> (Vec<Option<Ending>>, bool) {
    let mut disputed = false;
    let endings = (0..told[0].endings.len()).map(|place| {
        let heard: Vec<&Ending> = told.iter().filter_map(|t| t.endings[place].as_ref()).collect();
        let ours = engine.get(&(place as u32));
        let is_ours = |ending: &&&Ending| ours.is_some_and(|ours| is_same(ending.as_deref(), ours.as_deref()));
        let by_two = heard.iter().enumerate().find(|(n, ending)| heard[..*n].contains(ending)).map(|(_, ending)| ending);
        let twice = by_two.or_else(|| heard.iter().find(is_ours));
        disputed |= twice.is_none() && heard.len() + usize::from(ours.is_some()) > 1;
        twice.map(|ending| (*ending).clone())
    });
    let endings = endings.collect();
    (endings, disputed)
}

/// A recorded block that somebody should tell the results of.
#[derive(Debug, PartialEq, Eq)]
pub struct OpenBlock {
    pub slot: u64,
    /// The peers that have told theirs.
    pub told_by: Vec<String>,
}

/// What came of a status cache.
#[derive(Debug, Default, PartialEq, Eq)]
pub struct Heard {
    /// Recorded transactions from the blocks of the cache whose results were open.
    pub asked: usize,
    /// So many of them the cache names.
    pub named: usize,
    /// The blocks that have their results now.
    pub settled: Vec<u64>,
}

impl StateDb {
    pub(super) fn results(&self) -> Results<'_> {
        Results { db: self, seen: None }
    }

    /// Whether somebody can tell how the transactions of a block ended. A vote has a place in its block, but is not
    /// among the stored transactions, so nobody asks for its result.
    fn has_results(&self, block: &ChainBlock) -> Result<bool> {
        if block.tx_count == 0 || block.tx_count > u32::from(u16::MAX) {
            return Ok(false);
        }
        Ok(block.voteless || self.stored_txs(block.slot)? > 0)
    }

    /// The stored transactions of a block, each with its place in it.
    fn places(&self, block: &ChainBlock) -> Result<Vec<(usize, [u8; 64])>> {
        let signatures = self.get_block(block.slot)?.map(|block| block.signatures).unwrap_or_default();
        let mut places = Vec::with_capacity(signatures.len());
        for (rank, text) in signatures.iter().enumerate() {
            let Some(signature) = decode_signature(text) else {
                continue;
            };
            if block.voteless {
                places.push((rank, signature));
                continue;
            }
            // The list of the block does not say where the votes were. Every transaction knows its own place.
            let tx = self.get_tx(&signature)?.filter(|tx| tx.slot == block.slot);
            places.extend(tx.map(|tx| (tx.tx_index as usize, signature)));
        }
        Ok(places)
    }

    /// The results of the block that the chain has at `slot`, as far as they are known.
    fn results_row(&self, slot: u64) -> Result<Option<Row>> {
        Ok(match self.row_under(ROW_PREFIX, slot)? {
            None => self.row_under(PART_PREFIX, slot)?,
            row => row,
        })
    }

    /// Whether nobody is waited for any more who could tell the results of a block.
    fn is_settled(&self, block: &ChainBlock) -> Result<bool> {
        Ok(!self.has_results(block)? || self.row_under(ROW_PREFIX, block.slot)?.is_some())
    }

    fn row_under(&self, prefix: &[u8; 4], slot: u64) -> Result<Option<Row>> {
        let meta = self.cf(CF_META)?;
        let Some(raw) = self.db.get_cf(&meta, key(prefix, slot))? else {
            return Ok(None);
        };
        let row: Row = bincode::deserialize(&raw).context("failed to decode the results of a block")?;
        let block = self.chain_block(slot)?;
        Ok(block.filter(|block| block.blockhash == row.blockhash).map(|_| row))
    }

    /// Adds the results that came together with a block to the batch that writes it.
    pub(super) fn add_known_results(
        &self,
        batch: &mut WriteBatch,
        block: &StoredBlock,
        txs: &[StoredTx],
    ) -> Result<()> {
        let known = txs.iter().filter(|tx| tx.exec_verified);
        let known: Vec<_> = known.map(|tx| (tx.tx_index, tx.err.clone())).collect();
        if known.is_empty() {
            return Ok(());
        }
        let blockhash = crate::types::decode_pubkey(&block.blockhash).unwrap_or_default();
        let old = self.results_row(block.slot)?.filter(|row| row.blockhash == blockhash);
        let txs = known.iter().map(|(place, _)| place + 1).max().unwrap_or(0).max(block.tx_count);
        let mut endings: Vec<Option<Ending>> =
            (0..txs).map(|place| old.as_ref().and_then(|row| row.ending(place))).collect();
        for (place, ending) in known {
            endings[place as usize] = Some(ending);
        }
        self.put_results(batch, ROW_PREFIX, block.slot, &Row::new(blockhash, &endings))
    }

    pub(super) fn forget_results_before(&self, batch: &mut WriteBatch, first: u64) -> Result<()> {
        let meta = self.cf(CF_META)?;
        for prefix in [ROW_PREFIX, PART_PREFIX] {
            batch.delete_range_cf(&meta, key(prefix, 0), key(prefix, first));
        }
        Ok(())
    }

    fn put_results(&self, batch: &mut WriteBatch, prefix: &[u8; 4], slot: u64, row: &Row) -> Result<()> {
        let raw = bincode::serialize(row).context("failed to encode the results of a block")?;
        batch.put_cf(&self.cf(CF_META)?, key(prefix, slot), raw);
        Ok(())
    }

    /// The newest slot up to which nothing is open: every block of the chain is recorded, and has its results. A
    /// transaction that is not there by then has not landed by then. What stays open for too long is passed over,
    /// and so is the first block of all.
    pub fn settled_slot(&self) -> Result<u64> {
        let given_up = self.indexed_slot().saturating_sub(GIVEN_UP_SLOTS);
        let mut settled = self.told.settled.lock();
        if settled.slot < given_up {
            let below = self.chain_block_below(given_up)?.map_or(0, |block| block.slot);
            settled.slot = settled.slot.max(below);
        }
        if settled.slot == 0 {
            settled.slot = self.chain_block_above(0)?.map_or(0, |block| block.slot);
        }
        while let Some(next) = self.chain_block_above(settled.slot)? {
            let is_missed = next.parent_slot > settled.slot;
            if is_missed || !self.is_settled(&next)? {
                break;
            }
            settled.slot = next.slot;
        }
        Ok(settled.slot)
    }

    /// Whether every block behind the one of `after` up to that of `slot` is recorded and has its results. Here nothing is
    /// passed over because it is open for too long.
    pub(super) fn is_all_settled(&self, after: u64, slot: u64) -> Result<bool> {
        let mut parent = after;
        for block in self.chain_blocks(after + 1, slot, usize::MAX)? {
            if block.parent_slot != parent || !self.is_settled(&block)? {
                return Ok(false);
            }
            parent = block.slot;
        }
        Ok(parent == slot)
    }

    /// The slot by which a caller learns whether the time of a transaction is over. The settled one, but a moment
    /// after it: results come for hundreds of blocks at once, and whoever waits for one of them has to hear it
    /// before he hears that he waited too long.
    pub fn deadline_slot(&self) -> Result<u64> {
        let slot = self.settled_slot()?;
        let before = &mut self.told.settled.lock().before;
        let is_over = |when: Option<Instant>| when.is_some_and(|when| when.elapsed() >= HEAD_START);
        while before.front().is_some_and(|(when, _)| is_over(*when)) {
            before.pop_front();
        }
        Ok(before.front().map_or(slot, |(_, before)| slot.min(*before)))
    }

    /// The blocks of the last `slots` slots whose results are not all told yet, from old to new.
    pub fn blocks_without_results(&self, slots: u64) -> Result<Vec<OpenBlock>> {
        let newest = self.indexed_slot();
        let mut open = Vec::new();
        let blocks = self.chain_blocks(newest.saturating_sub(slots), newest, usize::MAX)?;
        for block in blocks {
            if !self.has_results(&block)? {
                continue;
            }
            let told = self.told.blocks.lock();
            let told_by = told.get(&block.slot).map(|told| told.iter().map(|t| t.peer.clone()).collect());
            drop(told);
            match told_by {
                Some(told_by) => open.push(OpenBlock { slot: block.slot, told_by }),
                None if self.row_under(ROW_PREFIX, block.slot)?.is_none() => {
                    open.push(OpenBlock { slot: block.slot, told_by: Vec::new() });
                }
                None => {}
            }
        }
        Ok(open)
    }

    /// Takes in the status cache from a snapshot of `peer`.
    pub fn hear_results(&self, peer: &str, status_cache: &[u8]) -> Result<Heard> {
        let newest = self.indexed_slot();
        let open = self.blocks_without_results(TOLD_SLOTS)?;
        let open: BTreeMap<u64, OpenBlock> = open.into_iter().map(|open| (open.slot, open)).collect();
        let tellings = read_status_cache(status_cache, |slot| {
            if !open.contains_key(&slot) {
                return Ok(None);
            }
            let Some(block) = self.chain_block(slot)? else {
                return Ok(None);
            };
            Ok(Some(Listener::new(&block, self.places(&block)?)))
        })?;

        let mut heard = Heard::default();
        let mut slots = Vec::with_capacity(tellings.len());
        let mut blocks = self.told.blocks.lock();
        for (slot, listener) in tellings {
            let named = listener.endings.iter().flatten().count();
            heard.asked += listener.stored.len();
            heard.named += named;
            if named == 0 {
                continue;
            }
            let telling = Telling {
                peer: peer.to_string(),
                blockhash: listener.blockhash,
                stored: listener.stored.len(),
                endings: listener.endings,
            };
            let told = blocks.entry(slot).or_default();
            told.retain(|other| other.peer != peer && other.blockhash == telling.blockhash);
            told.push(telling);
            slots.push(slot);
        }
        self.told.newest.fetch_max(slots.iter().copied().max().unwrap_or(0), Ordering::SeqCst);
        heard.settled = self.settle_results(&mut blocks, &slots)?;
        *blocks = blocks.split_off(&newest.saturating_sub(TOLD_SLOTS));
        Ok(heard)
    }

    /// Our own engine has told how the transactions of a block ended. That is the second word if a peer was faster.
    pub(super) fn settle_with_engine(&self, slot: u64) -> Result<()> {
        if slot <= self.told.newest.load(Ordering::SeqCst) {
            self.settle_results(&mut self.told.blocks.lock(), &[slot])?;
        }
        Ok(())
    }

    /// The open blocks after the one of `after` up to that of `slot` of which a peer has told, but our engine has not.
    pub(super) fn told_without_engine(&self, after: u64, slot: u64) -> Vec<u64> {
        let told: Vec<u64> = self.told.blocks.lock().range(after + 1..=slot).map(|(slot, _)| *slot).collect();
        told.into_iter().filter(|slot| !self.has_first_word(*slot)).collect()
    }

    /// Writes down what the witnesses agree about in the blocks of these `slots`. Gives those that have their results now:
    /// two peers have told them, or one peer and our engine agree about every transaction.
    fn settle_results(&self, blocks: &mut BTreeMap<u64, Vec<Telling>>, slots: &[u64]) -> Result<Vec<u64>> {
        let (mut batch, mut settled) = (WriteBatch::default(), Vec::new());
        for slot in slots.iter().copied() {
            let Some(told) = blocks.get(&slot) else { continue };
            let blockhash = told[0].blockhash;
            let (mut endings, disputed) = agreed(told, &self.engine_endings(slot, &blockhash));
            if disputed {
                let peers: Vec<&str> = told.iter().map(|t| t.peer.as_str()).collect();
                warn!(slot, ?peers, "the witnesses contradict each other about the results of a block");
            }
            // What two have agreed about once stays, even if one of them is not heard any more.
            if let Some(old) = self.results_row(slot)?.filter(|old| old.blockhash == blockhash) {
                for (place, ending) in (0..).zip(&mut endings).filter(|(_, ending)| ending.is_none()) {
                    *ending = old.ending(place);
                }
            }
            let known = endings.iter().flatten().count();
            let is_whole = known >= told[0].stored;
            let row = Row::new(blockhash, &endings);
            if told.len() < 2 && !is_whole {
                if known > 0 {
                    self.put_results(&mut batch, PART_PREFIX, slot, &row)?;
                }
                continue;
            }
            self.put_results(&mut batch, ROW_PREFIX, slot, &row)?;
            batch.delete_cf(&self.cf(CF_META)?, key(PART_PREFIX, slot));
            if is_whole || !disputed || told.len() >= MOST_PEERS {
                blocks.remove(&slot);
            }
            settled.push(slot);
        }
        if settled.is_empty() {
            if !batch.is_empty() {
                self.db.write(batch)?;
            }
            return Ok(settled);
        }
        let before = self.settled_slot()?;
        self.told.settled.lock().before.push_back((None, before));
        let written = self.db.write(batch);
        if let Some((when, _)) = self.told.settled.lock().before.back_mut() {
            *when = Some(Instant::now());
        }
        written?;
        Ok(settled)
    }

    /// Keeps the names of the archives that the peers had at last, for the time after a restart.
    pub fn keep_archives(&self, names: &[(String, String, u64)]) -> Result<()> {
        let raw = bincode::serialize(names).context("failed to encode the names of the archives")?;
        self.db.put_cf(&self.cf(CF_META)?, META_ARCHIVES, raw)?;
        Ok(())
    }

    pub fn kept_archives(&self) -> Result<Vec<(String, String, u64)>> {
        match self.db.get_cf(&self.cf(CF_META)?, META_ARCHIVES)? {
            Some(raw) => bincode::deserialize(&raw).context("failed to decode the names of the archives"),
            None => Ok(Vec::new()),
        }
    }

    /// Sets the result of one transaction, as if two peers had told it.
    #[cfg(test)]
    pub fn update_tx_verified_status(&self, signature: &[u8; 64], err: Option<String>) -> Result<()> {
        let Some(mut tx) = self.get_tx(signature)? else {
            return Ok(());
        };
        let block = self.get_block(tx.slot)?.context("the transaction has no block")?;
        (tx.exec_verified, tx.err) = (true, err);
        let mut batch = WriteBatch::default();
        self.add_known_results(&mut batch, &block, &[tx])?;
        self.db.write(batch)?;
        Ok(())
    }
}

/// Finds the transactions of one block among the pieces of a status cache.
struct Listener {
    blockhash: [u8; 32],
    /// The stored transactions, and their places.
    stored: Vec<(usize, [u8; 64])>,
    /// The place of every signature by its piece, for each byte where the pieces of this cache begin.
    places: HashMap<usize, HashMap<[u8; PIECE], usize>>,
    /// One for every place of the block, whether its transaction is stored or not.
    endings: Vec<Option<Ending>>,
}

impl Listener {
    fn new(block: &ChainBlock, stored: Vec<(usize, [u8; 64])>) -> Self {
        let last = stored.iter().map(|(place, _)| place + 1).max().unwrap_or(0);
        Self {
            blockhash: block.blockhash,
            endings: vec![None; last.max(block.tx_count as usize)],
            stored,
            places: HashMap::new(),
        }
    }

    fn hear(&mut self, from: usize, piece: [u8; PIECE], ending: Ending) {
        let places = self.places.entry(from).or_insert_with(|| {
            let piece = |signature: &[u8; 64]| signature[from..from + PIECE].try_into().unwrap();
            self.stored.iter().map(|(place, signature)| (piece(signature), *place)).collect()
        });
        if let Some(place) = places.get(&piece) {
            self.endings[*place] = Some(ending);
        }
    }
}

/// Reads a status cache as validators write it, with bincode: for every slot a map from the blockhash that the
/// transactions were built on to the pieces of their message hashes and signatures. `listen` says who wants to
/// hear about a slot.
fn read_status_cache(
    raw: &[u8],
    mut listen: impl FnMut(u64) -> Result<Option<Listener>>,
) -> Result<Vec<(u64, Listener)>> {
    let mut raw = Raw(raw);
    let mut listeners = Vec::new();
    for _ in 0..raw.u64()? {
        let slot = raw.u64()?;
        let is_root = raw.u8()? != 0;
        let mut listener = if is_root { listen(slot)? } else { None };
        for _ in 0..raw.u64()? {
            let _blockhash = raw.array::<32>()?;
            // Validators cut a key that is too short for the common beginning from its last bytes.
            let from = usize::try_from(raw.u64()?)?.min(64 - PIECE - 1);
            for _ in 0..raw.u64()? {
                let piece = raw.array()?;
                let ending = match raw.u32()? {
                    0 => None,
                    1 => Some(raw.transaction_error()?),
                    other => bail!("{other} is neither a success nor an error"),
                };
                if let Some(listener) = &mut listener {
                    listener.hear(from, piece, ending);
                }
            }
        }
        listeners.extend(listener.map(|listener| (slot, listener)));
    }
    ensure!(raw.0.is_empty(), "{} bytes follow the end of the status cache", raw.0.len());
    Ok(listeners)
}

/// The rest of a status cache.
struct Raw<'a>(&'a [u8]);

impl Raw<'_> {
    fn array<const N: usize>(&mut self) -> Result<[u8; N]> {
        let (array, rest) = self.0.split_first_chunk().context("the status cache ends too early")?;
        self.0 = rest;
        Ok(*array)
    }

    fn u8(&mut self) -> Result<u8> {
        Ok(self.array::<1>()?[0])
    }

    fn u32(&mut self) -> Result<u32> {
        Ok(u32::from_le_bytes(self.array()?))
    }

    fn u64(&mut self) -> Result<u64> {
        Ok(u64::from_le_bytes(self.array()?))
    }

    /// A `TransactionError` in the words of Solana's JSON.
    fn transaction_error(&mut self) -> Result<String> {
        let number = self.u32()?;
        let error = match number {
            8 => json!({ "InstructionError": [self.u8()?, self.instruction_error()?] }),
            30 => json!({ "DuplicateInstruction": self.u8()? }),
            31 => json!({ "InsufficientFundsForRent": { "account_index": self.u8()? } }),
            35 => json!({
                "ProgramExecutionTemporarilyRestricted": { "account_index": self.u8()? }
            }),
            _ => json!(TRANSACTION_ERRORS
                .get(number as usize)
                .with_context(|| format!("there is no transaction error {number}"))?),
        };
        Ok(error.to_string())
    }

    fn instruction_error(&mut self) -> Result<serde_json::Value> {
        let number = self.u32()?;
        Ok(match number {
            25 => json!({ "Custom": self.u32()? }),
            44 => match self.text() {
                Some(text) => json!({ "BorshIoError": text }),
                None => json!("BorshIoError"),
            },
            _ => json!(INSTRUCTION_ERRORS
                .get(number as usize)
                .with_context(|| format!("there is no instruction error {number}"))?),
        })
    }

    /// Older validators write a short text here, newer ones nothing. What follows then are the bytes of a hash
    /// or a slot, and neither can be taken for the length of a short text.
    fn text(&mut self) -> Option<String> {
        let (length, rest) = self.0.split_first_chunk()?;
        let length = usize::try_from(u64::from_le_bytes(*length)).ok().filter(|n| *n <= 1_024)?;
        let text = std::str::from_utf8(rest.get(..length)?).ok()?;
        self.0 = &rest[length..];
        Some(text.to_string())
    }
}

/// An error in the words of Solana's JSON, as Solana's bincode writes it. `None` if it is none that we know.
pub fn error_in_bincode(json: &str) -> Option<Vec<u8>> {
    let error = serde_json::from_str(json).ok()?;
    let (name, fields) = name_and_fields(&error)?;
    let mut out = number_of(name, &TRANSACTION_ERRORS)?;
    match name {
        "InstructionError" => {
            out.push(small(fields.get(0)?)?);
            let (name, fields) = name_and_fields(fields.get(1)?)?;
            out.extend(number_of(name, &INSTRUCTION_ERRORS)?);
            match name {
                "Custom" => out.extend(u32::try_from(fields.as_u64()?).ok()?.to_le_bytes()),
                // Older clients read a text here, and newer ones do not mind what follows.
                "BorshIoError" => {
                    let text = fields.as_str().unwrap_or_default();
                    out.extend((text.len() as u64).to_le_bytes());
                    out.extend(text.as_bytes());
                }
                _ => {}
            }
        }
        "DuplicateInstruction" => out.push(small(fields)?),
        "InsufficientFundsForRent" | "ProgramExecutionTemporarilyRestricted" => {
            out.push(small(fields.get("account_index")?)?);
        }
        _ => {}
    }
    Some(out)
}

/// What Solana looks at before it takes the fee: the payer, and the blockhash or the nonce. With one of these errors a
/// transaction is in its block for nothing.
const UNPAID_ERRORS: [&str; 5] = [
    r#""AccountNotFound""#,
    r#""InsufficientFundsForFee""#,
    r#""InvalidAccountForFee""#,
    r#""AlreadyProcessed""#,
    r#""BlockhashNotFound""#,
];

/// Whether a transaction with this error, or without one, has paid its fee.
pub(super) fn has_paid(err: Option<&str>) -> bool {
    !err.is_some_and(|err| UNPAID_ERRORS.contains(&err))
}

/// An error without fields is only its name.
fn name_and_fields(error: &serde_json::Value) -> Option<(&str, &serde_json::Value)> {
    match error {
        serde_json::Value::String(name) => Some((name, &serde_json::Value::Null)),
        serde_json::Value::Object(parts) => parts.iter().next().map(|(name, fields)| (name.as_str(), fields)),
        _ => None,
    }
}

fn number_of(name: &str, names: &[&str]) -> Option<Vec<u8>> {
    let number = names.iter().position(|known| *known == name)?;
    Some((number as u32).to_le_bytes().to_vec())
}

fn small(number: &serde_json::Value) -> Option<u8> {
    u8::try_from(number.as_u64()?).ok()
}

/// The names in the order of Solana's `TransactionError`. Those with fields are read apart.
const TRANSACTION_ERRORS: [&str; 39] = [
    "AccountInUse",
    "AccountLoadedTwice",
    "AccountNotFound",
    "ProgramAccountNotFound",
    "InsufficientFundsForFee",
    "InvalidAccountForFee",
    "AlreadyProcessed",
    "BlockhashNotFound",
    "InstructionError",
    "CallChainTooDeep",
    "MissingSignatureForFee",
    "InvalidAccountIndex",
    "SignatureFailure",
    "InvalidProgramForExecution",
    "SanitizeFailure",
    "ClusterMaintenance",
    "AccountBorrowOutstanding",
    "WouldExceedMaxBlockCostLimit",
    "UnsupportedVersion",
    "InvalidWritableAccount",
    "WouldExceedMaxAccountCostLimit",
    "WouldExceedAccountDataBlockLimit",
    "TooManyAccountLocks",
    "AddressLookupTableNotFound",
    "InvalidAddressLookupTableOwner",
    "InvalidAddressLookupTableData",
    "InvalidAddressLookupTableIndex",
    "InvalidRentPayingAccount",
    "WouldExceedMaxVoteCostLimit",
    "WouldExceedAccountDataTotalLimit",
    "DuplicateInstruction",
    "InsufficientFundsForRent",
    "MaxLoadedAccountsDataSizeExceeded",
    "InvalidLoadedAccountsDataSizeLimit",
    "ResanitizationNeeded",
    "ProgramExecutionTemporarilyRestricted",
    "UnbalancedTransaction",
    "ProgramCacheHitMaxLimit",
    "CommitCancelled",
];

/// The same for `InstructionError`.
const INSTRUCTION_ERRORS: [&str; 54] = [
    "GenericError",
    "InvalidArgument",
    "InvalidInstructionData",
    "InvalidAccountData",
    "AccountDataTooSmall",
    "InsufficientFunds",
    "IncorrectProgramId",
    "MissingRequiredSignature",
    "AccountAlreadyInitialized",
    "UninitializedAccount",
    "UnbalancedInstruction",
    "ModifiedProgramId",
    "ExternalAccountLamportSpend",
    "ExternalAccountDataModified",
    "ReadonlyLamportChange",
    "ReadonlyDataModified",
    "DuplicateAccountIndex",
    "ExecutableModified",
    "RentEpochModified",
    "NotEnoughAccountKeys",
    "AccountDataSizeChanged",
    "AccountNotExecutable",
    "AccountBorrowFailed",
    "AccountBorrowOutstanding",
    "DuplicateAccountOutOfSync",
    "Custom",
    "InvalidError",
    "ExecutableDataModified",
    "ExecutableLamportChange",
    "ExecutableAccountNotRentExempt",
    "UnsupportedProgramId",
    "CallDepth",
    "MissingAccount",
    "ReentrancyNotAllowed",
    "MaxSeedLengthExceeded",
    "InvalidSeeds",
    "InvalidRealloc",
    "ComputationalBudgetExceeded",
    "PrivilegeEscalation",
    "ProgramEnvironmentSetupFailure",
    "ProgramFailedToComplete",
    "ProgramFailedToCompile",
    "Immutable",
    "IncorrectAuthority",
    "BorshIoError",
    "AccountNotRentExempt",
    "InvalidAccountOwner",
    "ArithmeticOverflow",
    "UnsupportedSysvar",
    "IllegalOwner",
    "MaxAccountsDataAllocationsExceeded",
    "MaxAccountsExceeded",
    "MaxInstructionTraceLengthExceeded",
    "BuiltinProgramsMustConsumeComputeUnits",
];

#[cfg(test)]
pub(crate) mod tests {
    use super::super::CF_TXS;
    use super::*;
    use crate::types::{encode_pubkey, encode_signature};
    use tempfile::{tempdir, TempDir};

    const SLOT: u64 = 487_790_400;

    /// `Custom(1)` in the first instruction, as a status cache has it.
    pub(crate) const CUSTOM_1: &[u8] = &[8, 0, 0, 0, 0, 25, 0, 0, 0, 1, 0, 0, 0];
    pub(crate) const CUSTOM_1_JSON: &str = r#"{"InstructionError":[0,{"Custom":1}]}"#;

    pub(crate) fn signature(slot: u64, place: u8) -> [u8; 64] {
        let mut out = [place + 1; 64];
        out[..8].copy_from_slice(&slot.to_le_bytes());
        out[60..].copy_from_slice(&(slot as u32).to_le_bytes());
        out
    }

    /// Records a block of `txs` transactions whose results are unknown.
    pub(crate) fn record(db: &StateDb, slot: u64, txs: u8) {
        put(db, slot, [slot as u8; 32], txs, false);
    }

    fn put(db: &StateDb, slot: u64, blockhash: [u8; 32], txs: u8, exec_verified: bool) {
        let txs: Vec<StoredTx> = (0..txs)
            .map(|place| StoredTx {
                signature: signature(slot, place),
                slot,
                tx_index: u32::from(place),
                block_time: 1_800_000_000,
                fee: 5_000,
                err: None,
                signers: vec![[0x41; 32]],
                writable: vec![[0x41; 32]],
                programs: Vec::new(),
                raw: Vec::new(),
                exec_verified,
            })
            .collect();
        let block = StoredBlock {
            slot,
            blockhash: encode_pubkey(&blockhash),
            parent_slot: slot - 1,
            block_time: 1_800_000_000,
            tx_count: txs.len() as u32,
            signatures: txs.iter().map(|tx| encode_signature(&tx.signature)).collect(),
        };
        db.put_block_and_txs(&block, &txs).unwrap();
    }

    /// The status cache of a validator that has these blocks: in each the place of a transaction, and its error.
    pub(crate) fn status_cache(blocks: &[(u64, &[(u8, Option<&[u8]>)])], from: usize) -> Vec<u8> {
        status_cache_of(blocks, from, signature)
    }

    /// The same, if the transactions have other signatures.
    pub(crate) fn status_cache_of(
        blocks: &[(u64, &[(u8, Option<&[u8]>)])],
        from: usize,
        signature: impl Fn(u64, u8) -> [u8; 64],
    ) -> Vec<u8> {
        let mut out = (blocks.len() as u64).to_le_bytes().to_vec();
        for (slot, txs) in blocks {
            out.extend(slot.to_le_bytes());
            out.push(1);
            out.extend(1u64.to_le_bytes());
            out.extend([0x77; 32]);
            out.extend((from as u64).to_le_bytes());
            out.extend((2 * txs.len() as u64).to_le_bytes());
            for (place, error) in *txs {
                let signature = signature(*slot, *place);
                let message_hash = [!place; 20];
                for piece in [&message_hash[..], &signature[from..from + 20]] {
                    out.extend(piece);
                    out.extend(u32::from(error.is_some()).to_le_bytes());
                    out.extend(error.unwrap_or_default());
                }
            }
        }
        out
    }

    fn open() -> (TempDir, StateDb) {
        let dir = tempdir().unwrap();
        let db = StateDb::open(dir.path(), 8).unwrap();
        (dir, db)
    }

    /// What the readers say about the transactions of a block: `?`, `ok`, or the error.
    fn endings(db: &StateDb, slot: u64, txs: u8) -> Vec<String> {
        let word = |known: bool, err: Option<String>| match (known, err) {
            (false, None) => "?".to_string(),
            (true, None) => "ok".to_string(),
            (true, Some(err)) => err,
            (false, Some(err)) => panic!("{err} of an unknown result"),
        };
        let signatures: Vec<_> = (0..txs).map(|place| signature(slot, place)).collect();
        let one = |signature| db.get_tx(signature).unwrap().unwrap();
        let out: Vec<_> = signatures.iter().map(one).map(|tx| word(tx.exec_verified, tx.err)).collect();
        let many = db.get_txs_status_batch_verified(&signatures).unwrap().into_iter().flatten();
        assert_eq!(many.map(|(_, err, known)| word(known, err)).collect::<Vec<_>>(), out);
        let listed = db.get_signatures_for_address(&[0x41; 32], 1_000, None, None).unwrap();
        let listed = listed.into_iter().rev().filter(|tx| tx.slot == slot);
        assert_eq!(listed.map(|tx| word(tx.exec_verified, tx.err)).collect::<Vec<_>>(), out);
        out
    }

    #[test]
    fn a_result_counts_when_two_peers_tell_it() {
        let (dir, db) = open();
        record(&db, SLOT, 4);
        let told: &[(u8, Option<&[u8]>)] = &[(0, None), (1, Some(CUSTOM_1)), (2, None)];
        let cache = status_cache(&[(SLOT, told), (SLOT + 1, told)], 0);
        assert_eq!(db.blocks_without_results(600).unwrap().len(), 1);

        let heard = db.hear_results("10.0.0.1", &cache).unwrap();
        assert_eq!((heard.asked, heard.named, heard.settled), (4, 3, vec![]));
        // The same peer again is still one peer.
        assert!(db.hear_results("10.0.0.1", &cache).unwrap().settled.is_empty());
        assert_eq!(endings(&db, SLOT, 4), ["?", "?", "?", "?"]);
        let open = db.blocks_without_results(600).unwrap();
        assert_eq!(open, [OpenBlock { slot: SLOT, told_by: vec!["10.0.0.1".to_string()] }]);

        // Another validator begins its pieces somewhere else.
        let other = status_cache(&[(SLOT, told)], 43);
        assert_eq!(db.hear_results("10.0.0.2", &other).unwrap().settled, [SLOT]);
        // Nobody named the last transaction, so nobody says that it went well.
        assert_eq!(endings(&db, SLOT, 4), ["ok", CUSTOM_1_JSON, "ok", "?"]);
        assert!(db.blocks_without_results(600).unwrap().is_empty());
        drop(db);
        let db = StateDb::open(dir.path(), 8).unwrap();
        assert_eq!(endings(&db, SLOT, 4), ["ok", CUSTOM_1_JSON, "ok", "?"]);
    }

    /// The same error as the engine writes it.
    const CUSTOM_1_OF_OURS: &str = r#"{"InstructionError": [0, {"Custom": 1}]}"#;

    #[test]
    fn our_own_engine_is_a_witness_like_a_peer() {
        let told: &[(u8, Option<&[u8]>)] = &[(0, None), (1, Some(CUSTOM_1)), (2, None)];
        let ours = [(0, None), (1, Some(CUSTOM_1_OF_OURS)), (2, None)];
        for is_engine_first in [true, false] {
            let (dir, db) = open();
            put(&db, SLOT - 1, [1; 32], 1, true);
            record(&db, SLOT, 3);
            record(&db, SLOT + 1, 3);
            let hear = || db.hear_results("10.0.0.1", &status_cache(&[(SLOT, told), (SLOT + 1, told)], 0)).unwrap();
            if is_engine_first {
                db.engine_says(SLOT, &ours);
                // Its word alone settles nothing.
                assert_eq!((endings(&db, SLOT, 3), db.settled_slot().unwrap()), (vec!["?".to_string(); 3], SLOT - 1));
                assert_eq!(hear().settled, [SLOT]);
            } else {
                assert!(hear().settled.is_empty());
                assert_eq!(endings(&db, SLOT, 3), ["?", "?", "?"]);
                db.engine_says(SLOT, &ours);
            }
            assert_eq!(endings(&db, SLOT, 3), ["ok", CUSTOM_1_JSON, "ok"]);
            // Nobody else is asked for this block, and the next one still waits for its second witness.
            assert_eq!(db.settled_slot().unwrap(), SLOT);
            let open = db.blocks_without_results(600).unwrap();
            assert_eq!(open, [OpenBlock { slot: SLOT + 1, told_by: vec!["10.0.0.1".to_string()] }]);
            assert_eq!(endings(&db, SLOT + 1, 3), ["?", "?", "?"]);
            drop(db);
            assert_eq!(endings(&StateDb::open(dir.path(), 8).unwrap(), SLOT, 3), ["ok", CUSTOM_1_JSON, "ok"]);
        }
    }

    #[test]
    fn when_a_peer_and_our_engine_contradict_each_other_a_second_peer_decides() {
        let fine: &[(u8, Option<&[u8]>)] = &[(0, None), (1, None), (2, None)];
        let failed: &[(u8, Option<&[u8]>)] = &[(0, None), (1, Some(CUSTOM_1)), (2, None)];
        let ours = [(0, None), (1, Some(CUSTOM_1_OF_OURS))];
        for (second, decided) in [(fine, "ok"), (failed, CUSTOM_1_JSON)] {
            let (dir, db) = open();
            put(&db, SLOT - 1, [1; 32], 1, true);
            record(&db, SLOT, 3);
            db.engine_says(SLOT, &ours);
            assert!(db.hear_results("10.0.0.1", &status_cache(&[(SLOT, fine)], 0)).unwrap().settled.is_empty());
            // What the two agree about is known at once. Of the last one the engine says nothing.
            let is_open = |db: &StateDb, told_by: &[&str]| {
                assert_eq!(endings(db, SLOT, 3), ["ok", "?", "?"]);
                assert_eq!(db.blocks_without_results(600).unwrap()[0].told_by, told_by);
                assert_eq!(db.settled_slot().unwrap(), SLOT - 1);
                assert!(!db.is_all_settled(SLOT - 1, SLOT).unwrap());
            };
            is_open(&db, &["10.0.0.1"]);
            drop(db);
            // It is still known after a restart, and the block is still open.
            let db = StateDb::open(dir.path(), 8).unwrap();
            is_open(&db, &[]);
            db.engine_says(SLOT, &ours);
            db.hear_results("10.0.0.1", &status_cache(&[(SLOT, fine)], 0)).unwrap();
            is_open(&db, &["10.0.0.1"]);
            assert_eq!(db.hear_results("10.0.0.2", &status_cache(&[(SLOT, second)], 0)).unwrap().settled, [SLOT]);
            assert_eq!(endings(&db, SLOT, 3), ["ok", decided, "ok"]);
            assert!(db.blocks_without_results(600).unwrap().is_empty() && db.is_all_settled(SLOT - 1, SLOT).unwrap());
            assert_eq!(db.settled_slot().unwrap(), SLOT);
        }
    }

    #[test]
    fn what_two_witnesses_have_agreed_about_stays() {
        let (_dir, db) = open();
        record(&db, SLOT, 3);
        db.engine_says(SLOT, &[(0, None)]);
        db.hear_results("10.0.0.1", &status_cache(&[(SLOT, &[(0, None), (1, None), (2, None)])], 0)).unwrap();
        // The engine takes back what it has said, and the second peer does not name everything.
        db.engine_says(SLOT, &[]);
        db.hear_results("10.0.0.2", &status_cache(&[(SLOT, &[(1, None)])], 0)).unwrap();
        assert_eq!(endings(&db, SLOT, 3), ["ok", "ok", "?"]);
        // Two peers go before the engine.
        record(&db, SLOT + 1, 1);
        for peer in ["10.0.0.1", "10.0.0.2", "10.0.0.3"] {
            let err = (peer != "10.0.0.1").then_some(CUSTOM_1);
            db.hear_results(peer, &status_cache(&[(SLOT + 1, &[(0, err)])], 0)).unwrap();
        }
        assert_eq!(endings(&db, SLOT + 1, 1), [CUSTOM_1_JSON]);
    }

    #[test]
    fn an_error_is_written_as_it_was_read() {
        let mut errors = Vec::new();
        for number in (0..TRANSACTION_ERRORS.len() as u32).filter(|number| *number != 8) {
            let fields: &[u8] = if [30, 31, 35].contains(&number) { &[7] } else { &[] };
            errors.push([&number.to_le_bytes()[..], fields].concat());
        }
        for number in 0..INSTRUCTION_ERRORS.len() as u32 {
            let fields: &[u8] = match number {
                25 => &[1, 2, 3, 4],
                44 => &[2, 0, 0, 0, 0, 0, 0, 0, b'n', b'o'],
                _ => &[],
            };
            errors.push([&[8, 0, 0, 0, 5][..], &number.to_le_bytes(), fields].concat());
        }
        for bytes in errors {
            let json = Raw(&bytes).transaction_error().unwrap();
            assert_eq!(error_in_bincode(&json), Some(bytes), "{json}");
        }
        let without_text = error_in_bincode(r#"{"InstructionError":[0,"BorshIoError"]}"#);
        assert_eq!(without_text.unwrap(), [8, 0, 0, 0, 0, 44, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
        let unknown = [r#"{"InstructionError":[0,"Never"]}"#, r#"{"InstructionError":[300,"InvalidArgument"]}"#];
        for unknown in unknown.into_iter().chain(["", "null", "{}", r#""Never""#, r#""DuplicateInstruction""#]) {
            assert_eq!(error_in_bincode(unknown), None, "{unknown}");
        }
    }

    #[test]
    fn when_peers_contradict_each_other_the_next_one_decides() {
        let (_dir, db) = open();
        record(&db, SLOT, 2);
        let fine = status_cache(&[(SLOT, &[(0, None), (1, None)])], 0);
        let failed = status_cache(&[(SLOT, &[(0, None), (1, Some(CUSTOM_1))])], 0);
        db.hear_results("10.0.0.1", &fine).unwrap();
        db.hear_results("10.0.0.2", &failed).unwrap();
        assert_eq!(endings(&db, SLOT, 2), ["ok", "?"]);
        assert_eq!(db.blocks_without_results(600).unwrap()[0].told_by.len(), 2);
        db.hear_results("10.0.0.3", &failed).unwrap();
        assert_eq!(endings(&db, SLOT, 2), ["ok", CUSTOM_1_JSON]);
        assert!(db.blocks_without_results(600).unwrap().is_empty());
    }

    #[test]
    fn a_cache_that_does_not_name_our_transactions_tells_nothing() {
        let (_dir, db) = open();
        record(&db, SLOT, 2);
        // Only the pieces of other signatures, and no errors: both could be read as "all went well".
        let foreign = status_cache(&[(SLOT, &[(7, None), (8, None)])], 0);
        for peer in ["10.0.0.1", "10.0.0.2"] {
            let heard = db.hear_results(peer, &foreign).unwrap();
            assert_eq!((heard.asked, heard.named, heard.settled), (2, 0, vec![]));
        }
        assert_eq!(endings(&db, SLOT, 2), ["?", "?"]);
        assert!(db.blocks_without_results(600).unwrap()[0].told_by.is_empty());
    }

    #[test]
    fn a_cache_that_is_cut_off_or_goes_on_is_refused() {
        let (_dir, db) = open();
        record(&db, SLOT, 2);
        let whole = status_cache(&[(SLOT, &[(0, Some(CUSTOM_1)), (1, None)])], 0);
        for length in 0..whole.len() {
            assert!(db.hear_results("10.0.0.1", &whole[..length]).is_err(), "{length}");
        }
        assert!(db.hear_results("10.0.0.1", &[&whole[..], &[0]].concat()).is_err());
        assert!(db.blocks_without_results(600).unwrap()[0].told_by.is_empty());
        db.hear_results("10.0.0.1", &whole).unwrap();
        assert_eq!(db.blocks_without_results(600).unwrap()[0].told_by, ["10.0.0.1"]);
    }

    /// Records a block of four transactions, of which the second one is a vote. It keeps its place, and is not stored.
    fn put_with_a_vote(db: &StateDb, slot: u64) {
        put(db, slot, [slot as u8; 32], 4, false);
        let mut block = db.get_block(slot).unwrap().unwrap();
        let mut txs: Vec<_> = (0..4).map(|place| db.get_tx(&signature(slot, place)).unwrap().unwrap()).collect();
        block.blockhash = encode_pubkey(&[0xee; 32]);
        block.signatures.remove(1);
        txs.remove(1);
        db.put_block_and_txs(&block, &txs).unwrap();
    }

    #[test]
    fn a_vote_does_not_hide_how_the_others_in_its_block_ended() {
        let (_dir, db) = open();
        put_with_a_vote(&db, SLOT);
        assert_eq!(db.chain_block(SLOT).unwrap().map(|block| (block.tx_count, block.voteless)), Some((4, false)));
        assert_eq!(db.blocks_without_results(600).unwrap().len(), 1);
        // The caches name the vote as well.
        let told: &[(u8, Option<&[u8]>)] = &[(0, None), (1, None), (2, Some(CUSTOM_1)), (3, None)];
        let heard = db.hear_results("10.0.0.1", &status_cache(&[(SLOT, told)], 0)).unwrap();
        assert_eq!((heard.asked, heard.named, heard.settled), (3, 3, vec![]));
        let heard = db.hear_results("10.0.0.2", &status_cache(&[(SLOT, told)], 21)).unwrap();
        assert_eq!(heard.settled, [SLOT]);
        let ending = |place| {
            let tx = db.get_tx(&signature(SLOT, place)).unwrap().unwrap();
            assert_eq!((tx.slot, tx.tx_index), (SLOT, u32::from(place)));
            (tx.exec_verified, tx.err)
        };
        assert_eq!(ending(0), (true, None));
        assert_eq!(ending(2), (true, Some(CUSTOM_1_JSON.to_string())));
        assert_eq!(ending(3), (true, None));
        assert!(db.blocks_without_results(600).unwrap().is_empty());
    }

    #[test]
    fn a_block_of_votes_holds_nothing_up() {
        let (_dir, db) = open();
        put(&db, SLOT, [1; 32], 1, true);
        let votes = StoredBlock {
            slot: SLOT + 1,
            blockhash: encode_pubkey(&[2; 32]),
            parent_slot: SLOT,
            block_time: 1_800_000_000,
            tx_count: 3,
            signatures: Vec::new(),
        };
        db.put_block_and_txs(&votes, &[]).unwrap();
        assert!(db.blocks_without_results(600).unwrap().is_empty());
        assert_eq!(db.settled_slot().unwrap(), SLOT + 1);
        // But one with something else among them is waited for.
        put_with_a_vote(&db, SLOT + 2);
        assert_eq!(db.settled_slot().unwrap(), SLOT + 1);
    }

    #[test]
    fn a_result_belongs_to_its_block() {
        let (_dir, db) = open();
        put(&db, SLOT, [1; 32], 2, true);
        assert_eq!(endings(&db, SLOT, 2), ["ok", "ok"]);
        // Another block in the same slot, with the same transactions.
        put(&db, SLOT, [2; 32], 2, false);
        assert_eq!(endings(&db, SLOT, 2), ["?", "?"]);
        assert_eq!(db.blocks_without_results(600).unwrap().len(), 1);
    }

    #[test]
    fn what_older_versions_wrote_into_a_transaction_does_not_count() {
        let (_dir, db) = open();
        record(&db, SLOT, 1);
        let signature = signature(SLOT, 0);
        let mut tx = db.get_tx(&signature).unwrap().unwrap();
        tx.exec_verified = true;
        let txs = db.cf(CF_TXS).unwrap();
        db.db.put_cf(&txs, signature, bincode::serialize(&tx).unwrap()).unwrap();
        assert!(!db.get_tx(&signature).unwrap().unwrap().exec_verified);
    }

    #[test]
    fn a_transaction_that_could_not_pay_shows_no_fee() {
        let (_dir, db) = open();
        record(&db, SLOT, 1);
        let signature = signature(SLOT, 0);
        let fees = |err: Option<&str>| {
            db.update_tx_verified_status(&signature, err.map(String::from)).unwrap();
            let of_block = db.txs_with_results(SLOT).unwrap().unwrap();
            [db.get_tx(&signature).unwrap().unwrap().fee, of_block[0].fee]
        };
        for err in ["AccountNotFound", "InsufficientFundsForFee", "InvalidAccountForFee"] {
            assert_eq!(fees(Some(&format!("\"{err}\""))), [0; 2], "{err}");
        }
        let no_rent = r#"{"InsufficientFundsForRent":{"account_index":0}}"#;
        for err in [None, Some(CUSTOM_1_JSON), Some(no_rent), Some(r#""ProgramAccountNotFound""#)] {
            assert_eq!(fees(err), [5_000; 2], "{err:?}");
        }
    }

    #[test]
    fn errors_are_named_as_solana_names_them() {
        let read = |raw: &[u8]| -> Result<(String, usize)> {
            let mut raw = Raw(raw);
            Ok((raw.transaction_error()?, raw.0.len()))
        };
        let slot = SLOT.to_le_bytes();
        for (raw, rest, json) in [
            (&[0, 0, 0, 0][..], &[][..], r#""AccountInUse""#),
            (&[7, 0, 0, 0], &[], r#""BlockhashNotFound""#),
            (&[38, 0, 0, 0], &[], r#""CommitCancelled""#),
            (CUSTOM_1, &[], CUSTOM_1_JSON),
            (&[8, 0, 0, 0, 2, 25, 0, 0, 0, 0x71, 0x17, 0, 0], &[], r#"{"InstructionError":[2,{"Custom":6001}]}"#),
            (&[8, 0, 0, 0, 0, 1, 0, 0, 0], &[], r#"{"InstructionError":[0,"InvalidArgument"]}"#),
            (&[8, 0, 0, 0, 3, 40, 0, 0, 0], &[], r#"{"InstructionError":[3,"ProgramFailedToComplete"]}"#),
            (
                &[8, 0, 0, 0, 1, 53, 0, 0, 0],
                &[],
                r#"{"InstructionError":[1,"BuiltinProgramsMustConsumeComputeUnits"]}"#,
            ),
            // With a text from older validators, without one from newer ones, whatever follows.
            (
                &[8, 0, 0, 0, 1, 44, 0, 0, 0, 7, 0, 0, 0, 0, 0, 0, 0, b'U', b'n', b'k', b'n', b'o', b'w', b'n'],
                &[5; 20],
                r#"{"InstructionError":[1,{"BorshIoError":"Unknown"}]}"#,
            ),
            (&[8, 0, 0, 0, 1, 44, 0, 0, 0], &[0x9c; 20], r#"{"InstructionError":[1,"BorshIoError"]}"#),
            (&[8, 0, 0, 0, 1, 44, 0, 0, 0], &slot, r#"{"InstructionError":[1,"BorshIoError"]}"#),
            (&[8, 0, 0, 0, 1, 44, 0, 0, 0], &[], r#"{"InstructionError":[1,"BorshIoError"]}"#),
            (&[30, 0, 0, 0, 3], &[], r#"{"DuplicateInstruction":3}"#),
            (&[31, 0, 0, 0, 4], &[], r#"{"InsufficientFundsForRent":{"account_index":4}}"#),
            (&[35, 0, 0, 0, 1], &[], r#"{"ProgramExecutionTemporarilyRestricted":{"account_index":1}}"#),
        ] {
            let read = read(&[raw, rest].concat()).unwrap();
            assert_eq!(read, (json.to_string(), rest.len()), "{raw:?}");
        }
        // An error that we do not know could be of any length, so nothing after it can be read.
        assert!(read(&[39, 0, 0, 0, 0, 0, 0, 0]).is_err());
        assert!(read(&[8, 0, 0, 0, 0, 54, 0, 0, 0, 0, 0, 0, 0]).is_err());
    }

    #[test]
    fn the_row_of_a_full_block_is_small() {
        let errors = [CUSTOM_1_JSON, r#"{"InstructionError":[3,{"Custom":6001}]}"#, r#""AccountNotFound""#];
        let endings: Vec<Option<Ending>> = (0..700)
            .map(|place| (place != 13).then(|| (place % 4 == 0).then(|| errors[place % 3].to_string())))
            .collect();
        let row = Row::new([7; 32], &endings);
        assert_eq!((row.failed.len(), row.errors.len(), &row.unknown[..]), (175, 3, &[13][..]));
        let raw = bincode::serialize(&row).unwrap();
        assert!(raw.len() < 1_000, "{} bytes", raw.len());
        let row: Row = bincode::deserialize(&raw).unwrap();
        let read: Vec<_> = (0..700).map(|place| row.ending(place)).collect();
        assert_eq!(read, endings);
        assert_eq!(row.ending(700), None);
        assert_eq!(row.ending(u32::from(u16::MAX) + 2), None);
    }

    #[test]
    fn nothing_is_open_up_to_the_settled_slot() {
        let (dir, db) = open();
        let settled = || db.settled_slot().unwrap();
        let known = |slot: u64| put(&db, slot, [slot as u8; 32], 1, true);
        assert_eq!(settled(), 0);
        record(&db, SLOT, 1);
        record(&db, SLOT + 1, 1);
        known(SLOT + 2);
        assert_eq!(settled(), SLOT);
        db.update_tx_verified_status(&signature(SLOT + 1, 0), None).unwrap();
        assert_eq!(settled(), SLOT + 2);
        // A transaction may be in a block that was missed.
        known(SLOT + 4);
        assert_eq!(settled(), SLOT + 2);
        known(SLOT + 3);
        assert_eq!(settled(), SLOT + 4);
        // Without transactions there is nothing to wait for.
        record(&db, SLOT + 5, 0);
        assert_eq!(settled(), SLOT + 5);

        // Whatever is still open after a while stays open, first the results of a block and then a missed one.
        record(&db, SLOT + 6, 1);
        known(SLOT + 7);
        known(SLOT + 5 + GIVEN_UP_SLOTS);
        assert_eq!(settled(), SLOT + 5);
        known(SLOT + 6 + GIVEN_UP_SLOTS);
        assert_eq!(settled(), SLOT + 7);
        known(SLOT + 4 + 2 * GIVEN_UP_SLOTS);
        assert_eq!(settled(), SLOT + 7);
        known(SLOT + 5 + 2 * GIVEN_UP_SLOTS);
        assert_eq!(settled(), SLOT + 6 + GIVEN_UP_SLOTS);
        drop(db);
        let db = StateDb::open(dir.path(), 8).unwrap();
        assert_eq!(db.settled_slot().unwrap(), SLOT + 6 + GIVEN_UP_SLOTS);
    }

    #[test]
    fn a_result_is_heard_before_the_time_is_over() {
        let (_dir, db) = open();
        put(&db, SLOT, [1; 32], 1, true);
        for slot in SLOT + 1..=SLOT + 200 {
            record(&db, slot, 1);
        }
        let slots = || (db.settled_slot().unwrap(), db.deadline_slot().unwrap());
        let tell = |peer: &str, slots: std::ops::RangeInclusive<u64>| {
            let told: Vec<_> = slots.map(|slot| (slot, &[(0, None)][..])).collect();
            db.hear_results(peer, &status_cache(&told, 0)).unwrap();
        };
        let wait = |step: usize| {
            let when = &mut db.told.settled.lock().before[step].0;
            *when = when.map(|when| when - HEAD_START);
        };
        tell("10.0.0.1", SLOT + 1..=SLOT + 200);
        assert_eq!(slots(), (SLOT, SLOT));
        tell("10.0.0.2", SLOT + 1..=SLOT + 100);
        assert_eq!(slots(), (SLOT + 100, SLOT));
        tell("10.0.0.3", SLOT + 1..=SLOT + 200);
        assert_eq!(slots(), (SLOT + 200, SLOT));
        wait(0);
        assert_eq!(slots(), (SLOT + 200, SLOT + 100));
        wait(0);
        assert_eq!(slots(), (SLOT + 200, SLOT + 200));
    }
}
