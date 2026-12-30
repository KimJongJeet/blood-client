//! Block heights and transaction counts of the recorded chain: true, or unknown.
//!
//! A slot is not a height. Slots can pass without a block, and on mainnet the two are 22 million apart, so a
//! wallet that is given a slot as `lastValidBlockHeight` waits for weeks. Two things are true and need no
//! outside service: the header of a snapshot manifest holds the block height and the transaction count of its
//! bank, and every block after it adds one block and its own transactions along its parent.
//!
//! Each recorded block has one small row in the meta column family, written in the same batch as the block. It
//! holds the hash, the parent, the time and the number of transactions of the block, and the height and
//! transaction total as soon as a manifest is connected to it parent by parent. A hole in the recorded blocks
//! cuts that connection: what comes after it is unknown until a manifest from above the hole is read. Only
//! [`StateDb::block_height_at_most`] gives a bound instead, and says so in its name.

use super::{StateDb, CF_BLOCKS, CF_META};
use crate::types::{decode_pubkey, StoredBlock};
use anyhow::{anyhow, bail, Context, Result};
use parking_lot::RwLock;
use rocksdb::{BoundColumnFamily, Direction, IteratorMode, ReadOptions, WriteBatch, DB};
use serde::Deserialize;
use std::collections::BTreeMap;
use std::sync::Arc;
use std::time::Instant;
use tracing::{error, info, warn};

const ROW_PREFIX: &[u8; 4] = b"chn:";
const ROW_BYTES: usize = 69;
const ROW_LEFT: u8 = 1;
const ROW_COUNTED: u8 = 2;
const ROW_VOTELESS: u8 = 4;
const MANIFEST_PREFIX: &[u8; 4] = b"hgt:";

/// So many of the newest rows stay in memory, more than three hours of blocks. Older ones are read from disk.
const NEAR_ROWS: usize = 65_536;

/// So many of the newest manifests are remembered.
const MANIFESTS_MAX: usize = 64;

/// Rows of older blocks are written in batches of this size when an existing database gets its rows.
const BACKFILL_BATCH: usize = 4_096;

/// So many threads read those blocks, each a part of the slots and this much at a time. A stored block is large
/// because of its signatures, and the start waits for this.
const BACKFILL_READERS: u64 = 8;
const BACKFILL_READAHEAD: usize = 2 << 20;

/// Slot and block height of a mainnet bank, read from its snapshot manifest on 2026-12-30. Slots without a
/// block only widen the distance between slot and height, so no later block is higher than its slot less
/// this distance.
const MAINNET_BANK: (u64, u64) = (487_769_720, 465_768_600);

/// What the bank of a block has counted: all blocks and all transactions since genesis, its own included.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct Count {
    height: u64,
    txs: u64,
}

impl Count {
    /// The count of a block with `txs` transactions right after this one.
    fn after(self, txs: u32) -> Self {
        Self {
            height: self.height.saturating_add(1),
            txs: self.txs.saturating_add(u64::from(txs)),
        }
    }

    /// The count of the block before this one, which holds `txs` transactions itself.
    fn before(self, txs: u32) -> Option<Self> {
        Some(Self {
            height: self.height.checked_sub(1)?,
            txs: self.txs.checked_sub(u64::from(txs))?,
        })
    }
}

/// One recorded block.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct Row {
    /// The slot of the parent. A block that names no earlier slot has its own here.
    parent: u64,
    txs: u32,
    /// None of its transactions is a vote.
    voteless: bool,
    time: i64,
    hash: [u8; 32],
    /// The chain went on without this block.
    left: bool,
    count: Option<Count>,
}

impl Row {
    fn of(head: &BlockHead<'_>) -> Self {
        Self {
            parent: head.parent_slot.min(head.slot),
            txs: head.tx_count,
            voteless: head.signatures == u64::from(head.tx_count),
            time: head.block_time,
            hash: decode_pubkey(head.blockhash).unwrap_or_default(),
            left: false,
            count: None,
        }
    }

    /// Whether both were made of the same block.
    fn same_block(&self, other: &Self) -> bool {
        (self.parent, self.txs, self.time, self.hash)
            == (other.parent, other.txs, other.time, other.hash)
    }

    fn encode(&self) -> [u8; ROW_BYTES] {
        let mut out = [0u8; ROW_BYTES];
        if self.left {
            out[0] |= ROW_LEFT;
        }
        if self.voteless {
            out[0] |= ROW_VOTELESS;
        }
        out[1..9].copy_from_slice(&self.parent.to_le_bytes());
        out[9..13].copy_from_slice(&self.txs.to_le_bytes());
        out[13..21].copy_from_slice(&self.time.to_le_bytes());
        if let Some(count) = self.count {
            out[0] |= ROW_COUNTED;
            out[21..29].copy_from_slice(&count.height.to_le_bytes());
            out[29..37].copy_from_slice(&count.txs.to_le_bytes());
        }
        out[37..].copy_from_slice(&self.hash);
        out
    }

    fn decode(raw: &[u8]) -> Result<Self> {
        if raw.len() != ROW_BYTES {
            bail!("a chain row has {} bytes instead of {ROW_BYTES}", raw.len());
        }
        let word = |at: usize| u64::from_le_bytes(raw[at..at + 8].try_into().unwrap());
        Ok(Self {
            parent: word(1),
            txs: u32::from_le_bytes(raw[9..13].try_into().unwrap()),
            voteless: raw[0] & ROW_VOTELESS != 0,
            time: word(13) as i64,
            hash: raw[37..].try_into().unwrap(),
            left: raw[0] & ROW_LEFT != 0,
            count: (raw[0] & ROW_COUNTED != 0).then(|| Count {
                height: word(21),
                txs: word(29),
            }),
        })
    }
}

/// What is known about a slot.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SlotState {
    /// Its block is recorded and part of the chain.
    Recorded,
    /// The chain passed it without a block: the next recorded block names a parent below it.
    Skipped,
    /// It lies in a hole of the recorded blocks. There may have been a block.
    Missing,
    /// It lies above the newest recorded block.
    Ahead,
    /// It lies below the first recorded block.
    Before,
}

/// A recorded block of the chain, without its transactions.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ChainBlock {
    pub slot: u64,
    pub parent_slot: u64,
    pub blockhash: [u8; 32],
    /// Unix seconds, from the block itself. 0 if it named none.
    pub block_time: i64,
    pub tx_count: u32,
    /// None of its transactions is a vote.
    pub voteless: bool,
}

impl ChainBlock {
    fn of(slot: u64, row: &Row) -> Self {
        Self {
            slot,
            parent_slot: row.parent,
            blockhash: row.hash,
            block_time: row.time,
            tx_count: row.txs,
            voteless: row.voteless,
        }
    }
}

/// Slots of the chain that were not seen, both ends included. There was a block in the last one, because the next
/// recorded block names it as its parent.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Hole {
    pub from: u64,
    pub to: u64,
}

/// How old a blockhash is.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BlockhashAge {
    /// So many blocks came after its own.
    Blocks(u64),
    /// None of the blocks that were looked at has it.
    Older,
    /// The recorded blocks do not reach back far enough to say.
    Unknown,
}

/// The leading fields of a stored block, read without its signatures.
#[derive(Deserialize)]
struct BlockHead<'a> {
    slot: u64,
    #[serde(borrow)]
    blockhash: &'a str,
    parent_slot: u64,
    block_time: i64,
    tx_count: u32,
    /// How many signatures follow. Votes have none here.
    signatures: u64,
}

pub(super) fn key(prefix: &[u8; 4], slot: u64) -> [u8; 12] {
    let mut out = [0u8; 12];
    out[..4].copy_from_slice(prefix);
    out[4..].copy_from_slice(&slot.to_be_bytes());
    out
}

pub(super) fn slot_of(prefix: &[u8; 4], key: &[u8]) -> Option<u64> {
    let slot = key.strip_prefix(prefix)?;
    Some(u64::from_be_bytes(slot.try_into().ok()?))
}

/// The rows of the recorded blocks: the newest in memory, all of them on disk.
pub(super) struct Chain(RwLock<Rows>);

#[derive(Default)]
struct Rows {
    /// Every row from `floor` up.
    near: BTreeMap<u64, Row>,
    floor: u64,
    /// The first recorded slot.
    first: Option<u64>,
    /// What the newest manifests counted, by slot.
    manifests: BTreeMap<u64, Count>,
    /// The newest block with a known height.
    top: Option<(u64, u64)>,
}

impl Chain {
    /// Reads the newest rows and the manifests, and writes the rows of blocks that were recorded without one.
    pub(super) fn load(db: &DB) -> Result<Self> {
        let meta = db
            .cf_handle(CF_META)
            .ok_or_else(|| anyhow!("missing meta column family"))?;
        let mut rows = Rows::default();

        let from = key(MANIFEST_PREFIX, 0);
        for item in db.iterator_cf(&meta, IteratorMode::From(&from, Direction::Forward)) {
            let (k, v) = item?;
            let Some(slot) = slot_of(MANIFEST_PREFIX, &k) else {
                break;
            };
            if v.len() == 16 {
                let count = Count {
                    height: u64::from_le_bytes(v[..8].try_into().unwrap()),
                    txs: u64::from_le_bytes(v[8..].try_into().unwrap()),
                };
                rows.manifests.insert(slot, count);
            }
        }

        let from = key(ROW_PREFIX, u64::MAX);
        for item in db.iterator_cf(&meta, IteratorMode::From(&from, Direction::Reverse)) {
            let (k, v) = item?;
            let Some(slot) = slot_of(ROW_PREFIX, &k) else {
                break;
            };
            if rows.near.len() >= NEAR_ROWS {
                rows.floor = slot + 1;
                break;
            }
            rows.near.insert(slot, Row::decode(&v)?);
        }
        let from = key(ROW_PREFIX, 0);
        if let Some(item) = db
            .iterator_cf(&meta, IteratorMode::From(&from, Direction::Forward))
            .next()
        {
            rows.first = slot_of(ROW_PREFIX, &item?.0);
        }
        rows.find_top();

        rows.backfill(db, &meta)?;
        Ok(Self(RwLock::new(rows)))
    }
}

impl Rows {
    fn find_top(&mut self) {
        self.top = self
            .near
            .iter()
            .rev()
            .find_map(|(slot, row)| row.count.map(|count| (*slot, count.height)));
    }

    /// Gives every block above the newest row its own row: all of them in a database that was written before
    /// there were rows, and those that an older version recorded after a rollback.
    fn backfill(&mut self, db: &DB, meta: &Arc<BoundColumnFamily<'_>>) -> Result<()> {
        let started = Instant::now();
        let from = self
            .near
            .last_key_value()
            .map_or(0, |(slot, _)| slot.saturating_add(1));
        let Some((first, last)) = recorded_range(db, from)? else {
            return Ok(());
        };
        let step = (last - first) / BACKFILL_READERS + 1;
        let parts: Vec<Result<Vec<(u64, Row)>>> = std::thread::scope(|scope| {
            let readers: Vec<_> = (0..BACKFILL_READERS)
                .map(|n| first.saturating_add(n * step))
                .map(|from| scope.spawn(move || read_rows(db, from, from.saturating_add(step))))
                .collect();
            readers
                .into_iter()
                .map(|reader| {
                    reader
                        .join()
                        .unwrap_or_else(|_| Err(anyhow!("a reader of stored blocks panicked")))
                })
                .collect()
        });
        let mut written = 0usize;
        for part in parts {
            for fresh in part?.chunks(BACKFILL_BATCH) {
                self.write_rows(db, meta, fresh)?;
                written += fresh.len();
            }
        }
        info!(
            blocks = written,
            ms = started.elapsed().as_millis() as u64,
            "gave recorded blocks their chain rows"
        );
        Ok(())
    }

    fn write_rows(
        &mut self,
        db: &DB,
        meta: &Arc<BoundColumnFamily<'_>>,
        fresh: &[(u64, Row)],
    ) -> Result<()> {
        let mut batch = WriteBatch::default();
        for (slot, row) in fresh {
            let mut edit = Edit::new(db, meta, self);
            edit.add(*slot, *row)?;
            let changed = edit.changed;
            self.keep(meta, &mut batch, changed);
        }
        db.write(batch)?;
        Ok(())
    }

    /// Puts changed rows into `batch` and into memory.
    fn keep(
        &mut self,
        meta: &Arc<BoundColumnFamily<'_>>,
        batch: &mut WriteBatch,
        changed: BTreeMap<u64, Row>,
    ) {
        let mut top_lost = false;
        for (slot, row) in changed {
            batch.put_cf(meta, key(ROW_PREFIX, slot), row.encode());
            if slot >= self.floor {
                self.near.insert(slot, row);
            }
            self.first = Some(self.first.map_or(slot, |first| first.min(slot)));
            match (row.count, self.top) {
                (Some(count), Some((top, _))) if slot >= top => {
                    self.top = Some((slot, count.height));
                }
                (Some(count), None) => self.top = Some((slot, count.height)),
                (None, Some((top, _))) if slot == top => top_lost = true,
                _ => {}
            }
        }
        if top_lost {
            self.find_top();
        }
        while self.near.len() > NEAR_ROWS {
            if let Some((slot, _)) = self.near.pop_first() {
                self.floor = slot + 1;
            }
        }
    }
}

/// The first and the last recorded slot from `from` on.
fn recorded_range(db: &DB, from: u64) -> Result<Option<(u64, u64)>> {
    let blocks = db
        .cf_handle(CF_BLOCKS)
        .ok_or_else(|| anyhow!("missing blocks column family"))?;
    let slot = |mode: IteratorMode| -> Result<Option<u64>> {
        let Some(item) = db.iterator_cf(&blocks, mode).next() else {
            return Ok(None);
        };
        Ok(item?.0.as_ref().try_into().ok().map(u64::from_be_bytes))
    };
    let first = slot(IteratorMode::From(&from.to_be_bytes(), Direction::Forward))?;
    Ok(first.zip(slot(IteratorMode::End)?))
}

/// Makes the rows of the blocks recorded from slot `from` up to `to`, without `to`.
fn read_rows(db: &DB, from: u64, to: u64) -> Result<Vec<(u64, Row)>> {
    let blocks = db
        .cf_handle(CF_BLOCKS)
        .ok_or_else(|| anyhow!("missing blocks column family"))?;
    let mut options = ReadOptions::default();
    options.set_readahead_size(BACKFILL_READAHEAD);
    options.fill_cache(false);
    options.set_iterate_upper_bound(to.to_be_bytes().to_vec());
    let mode = IteratorMode::From(&from.to_be_bytes(), Direction::Forward);
    db.iterator_cf_opt(&blocks, options, mode)
        .map(|item| {
            let (_, raw) = item?;
            let head: BlockHead =
                bincode::deserialize(&raw).context("failed to decode a stored block")?;
            Ok((head.slot, Row::of(&head)))
        })
        .collect()
}

/// The rows as they are, with the changes of one operation on top.
struct Edit<'a> {
    db: &'a DB,
    meta: &'a Arc<BoundColumnFamily<'a>>,
    rows: &'a Rows,
    changed: BTreeMap<u64, Row>,
}

impl<'a> Edit<'a> {
    fn new(db: &'a DB, meta: &'a Arc<BoundColumnFamily<'a>>, rows: &'a Rows) -> Self {
        Self {
            db,
            meta,
            rows,
            changed: BTreeMap::new(),
        }
    }

    fn row(&self, slot: u64) -> Result<Option<Row>> {
        if let Some(row) = self.changed.get(&slot) {
            return Ok(Some(*row));
        }
        if slot >= self.rows.floor {
            return Ok(self.rows.near.get(&slot).copied());
        }
        match self.db.get_pinned_cf(self.meta, key(ROW_PREFIX, slot))? {
            Some(raw) => Ok(Some(Row::decode(&raw)?)),
            None => Ok(None),
        }
    }

    /// The first row on disk from `slot` on, going up or down.
    fn far(&self, slot: u64, direction: Direction) -> Result<Option<(u64, Row)>> {
        let from = key(ROW_PREFIX, slot);
        let mut rows = self
            .db
            .iterator_cf(self.meta, IteratorMode::From(&from, direction));
        let Some(item) = rows.next() else {
            return Ok(None);
        };
        let (k, v) = item?;
        match slot_of(ROW_PREFIX, &k) {
            Some(slot) => Ok(Some((slot, Row::decode(&v)?))),
            None => Ok(None),
        }
    }

    /// The next recorded block above `slot`.
    fn above(&self, slot: u64) -> Result<Option<(u64, Row)>> {
        let Some(from) = slot.checked_add(1) else {
            return Ok(None);
        };
        let kept = if from >= self.rows.floor {
            let next = self.rows.near.range(from..).next();
            next.map(|(slot, row)| (*slot, *row))
        } else {
            self.far(from, Direction::Forward)?
        };
        let changed = self.changed.range(from..).next();
        Ok(match (kept, changed.map(|(slot, row)| (*slot, *row))) {
            (Some(kept), Some(changed)) if kept.0 < changed.0 => Some(kept),
            (kept, None) => kept,
            (_, changed) => changed,
        })
    }

    /// The next recorded block below `slot`.
    fn below(&self, slot: u64) -> Result<Option<(u64, Row)>> {
        let Some(from) = slot.checked_sub(1) else {
            return Ok(None);
        };
        let near = self.rows.near.range(..slot).next_back();
        let kept = match near.map(|(slot, row)| (*slot, *row)) {
            None if self.rows.floor > 0 => self.far(from, Direction::Reverse)?,
            near => near,
        };
        let changed = self.changed.range(..slot).next_back();
        Ok(match (kept, changed.map(|(slot, row)| (*slot, *row))) {
            (Some(kept), Some(changed)) if kept.0 > changed.0 => Some(kept),
            (kept, None) => kept,
            (_, changed) => changed,
        })
    }

    /// The next block of the chain above `slot`.
    fn chain_above(&self, slot: u64) -> Result<Option<(u64, Row)>> {
        let mut at = slot;
        while let Some((next, row)) = self.above(at)? {
            if !row.left {
                return Ok(Some((next, row)));
            }
            at = next;
        }
        Ok(None)
    }

    /// Takes in a recorded block. Blocks may come in any order, and more than once.
    fn add(&mut self, slot: u64, mut row: Row) -> Result<()> {
        if self.row(slot)?.is_some_and(|old| old.same_block(&row)) {
            return Ok(());
        }
        // The next block names a parent further down: the chain never went through this one.
        if let Some((_, next)) = self.chain_above(slot)? {
            row.left = next.parent < slot;
        }
        self.changed.insert(slot, row);
        if row.left {
            return Ok(());
        }
        let lowest = self.follow(slot)?;
        self.count(lowest)?;
        if lowest != slot && self.row(slot)?.is_some_and(|row| row.count.is_none()) {
            self.count(slot)?;
        }
        Ok(())
    }

    /// Makes the chain go through the block of `slot`: every recorded block between it and its parent was left
    /// behind, and a parent that had been left behind is part of the chain again. Returns the lowest block that
    /// came into the chain.
    fn follow(&mut self, slot: u64) -> Result<u64> {
        let mut at = slot;
        while let Some(row) = self.row(at)? {
            let mut beside = at;
            while let Some((other, mut other_row)) = self.below(beside)? {
                if other <= row.parent {
                    break;
                }
                if !other_row.left {
                    other_row.left = true;
                    other_row.count = None;
                    self.changed.insert(other, other_row);
                }
                beside = other;
            }
            if row.parent >= at {
                break;
            }
            match self.row(row.parent)? {
                Some(mut parent) if parent.left => {
                    parent.left = false;
                    self.changed.insert(row.parent, parent);
                    at = row.parent;
                }
                _ => break,
            }
        }
        Ok(at)
    }

    /// Finds the count of a block of the chain from whatever is next to it, and carries it on in both directions.
    fn count(&mut self, slot: u64) -> Result<()> {
        let Some(row) = self.row(slot)? else {
            return Ok(());
        };
        let count = match self.rows.manifests.get(&slot) {
            Some(count) => Some(*count),
            None => match self.count_of_parent(slot, &row)? {
                Some(count) => Some(count.after(row.txs)),
                None => match self.chain_above(slot)? {
                    Some((_, next)) if next.parent == slot => {
                        next.count.and_then(|count| count.before(next.txs))
                    }
                    _ => None,
                },
            },
        };
        match count {
            Some(count) => self.carry(slot, row, count),
            None => Ok(()),
        }
    }

    fn count_of_parent(&self, slot: u64, row: &Row) -> Result<Option<Count>> {
        if row.parent >= slot {
            return Ok(None);
        }
        Ok(match self.row(row.parent)? {
            Some(parent) => parent.count,
            None => self.rows.manifests.get(&row.parent).copied(),
        })
    }

    /// Sets the count of a block, and from it those of the blocks connected to it: downwards where they are
    /// still unknown, upwards until the next manifest.
    fn carry(&mut self, slot: u64, mut row: Row, count: Count) -> Result<()> {
        row.count = Some(count);
        self.changed.insert(slot, row);

        let (mut at, mut from, mut known) = (slot, row, count);
        while from.parent < at {
            let Some(mut parent) = self.row(from.parent)? else {
                break;
            };
            if parent.left || parent.count.is_some() {
                break;
            }
            let Some(count) = known.before(from.txs) else {
                break;
            };
            parent.count = Some(count);
            self.changed.insert(from.parent, parent);
            (at, from, known) = (from.parent, parent, count);
        }

        let (mut at, mut known) = (slot, count);
        while let Some((next, mut next_row)) = self.chain_above(at)? {
            if next_row.parent != at {
                break;
            }
            let count = known.after(next_row.txs);
            if next_row.count == Some(count) {
                break;
            }
            if let Some(told) = self.rows.manifests.get(&next) {
                error!(
                    slot = next,
                    counted = ?count,
                    manifest = ?told,
                    "the recorded blocks do not add up to the snapshot manifest"
                );
                break;
            }
            next_row.count = Some(count);
            self.changed.insert(next, next_row);
            (at, known) = (next, count);
        }
        Ok(())
    }

    /// Takes in what the manifest of `slot` counted. It is already among `rows.manifests`.
    fn learn(&mut self, slot: u64, told: Count) -> Result<()> {
        let (slot, row, count) = match self.row(slot)? {
            Some(row) if row.left => {
                warn!(slot, "a snapshot manifest is from a block that the recorded chain left behind");
                return Ok(());
            }
            Some(row) => (slot, row, told),
            // Its block was not recorded. The one after it may be.
            None => match self.chain_above(slot)? {
                Some((next, row)) if row.parent == slot => (next, row, told.after(row.txs)),
                _ => return Ok(()),
            },
        };
        match row.count {
            Some(counted) if counted == count => return Ok(()),
            Some(counted) => error!(
                slot,
                ?counted,
                manifest = ?count,
                "the recorded blocks do not add up to the snapshot manifest"
            ),
            None => {}
        }
        self.carry(slot, row, count)
    }

    /// What the bank had counted when `slot` was over.
    fn count_at(&self, slot: u64) -> Result<Option<Count>> {
        match self.row(slot)? {
            Some(row) if !row.left => return Ok(row.count),
            _ => {}
        }
        if let Some(count) = self.rows.manifests.get(&slot) {
            return Ok(Some(*count));
        }
        let Some((_, next)) = self.chain_above(slot)? else {
            return Ok(None);
        };
        // Nothing was counted between the parent of the next block and that block.
        Ok(if next.parent <= slot {
            next.count.and_then(|count| count.before(next.txs))
        } else {
            None
        })
    }

    fn state(&self, slot: u64) -> Result<SlotState> {
        if self.row(slot)?.is_some_and(|row| !row.left) {
            return Ok(SlotState::Recorded);
        }
        Ok(match self.chain_above(slot)? {
            None => SlotState::Ahead,
            Some((_, next)) if next.parent < slot => SlotState::Skipped,
            Some(_) if self.rows.first.is_some_and(|first| slot < first) => SlotState::Before,
            Some(_) => SlotState::Missing,
        })
    }
}

impl StateDb {
    /// Adds the row of `block` to the batch that writes the block. The block write lock is held.
    pub(super) fn add_to_chain(&self, batch: &mut WriteBatch, block: &StoredBlock) -> Result<()> {
        let row = Row::of(&BlockHead {
            slot: block.slot,
            blockhash: &block.blockhash,
            parent_slot: block.parent_slot,
            block_time: block.block_time,
            tx_count: block.tx_count,
            signatures: block.signatures.len() as u64,
        });
        self.edit_chain(batch, |edit| edit.add(block.slot, row))
    }

    /// How many transactions of a recorded block are stored. Votes are not, and what nobody could read is not either.
    pub(super) fn stored_txs(&self, slot: u64) -> Result<u64> {
        let raw = self.db.get_pinned_cf(&self.cf(CF_BLOCKS)?, slot.to_be_bytes())?;
        let head = raw.as_deref().map(bincode::deserialize::<BlockHead<'_>>).transpose();
        Ok(head.context("failed to decode a stored block")?.map_or(0, |head| head.signatures))
    }

    /// Forgets every block before `first`. The block write lock is held.
    pub(super) fn cut_chain(&self, batch: &mut WriteBatch, first: u64) -> Result<()> {
        let left = self.read_chain(|chain| match chain.row(first)? {
            Some(_) => Ok(Some(first)),
            None => Ok(chain.above(first)?.map(|(slot, _)| slot)),
        })?;
        batch.delete_range_cf(&self.cf(CF_META)?, key(ROW_PREFIX, 0), key(ROW_PREFIX, first));
        let mut rows = self.chain.0.write();
        rows.near = rows.near.split_off(&first);
        rows.first = left;
        Ok(())
    }

    fn edit_chain(
        &self,
        batch: &mut WriteBatch,
        change: impl FnOnce(&mut Edit<'_>) -> Result<()>,
    ) -> Result<()> {
        let meta = self.cf(CF_META)?;
        let mut rows = self.chain.0.write();
        let mut edit = Edit::new(&self.db, &meta, &rows);
        change(&mut edit)?;
        let changed = edit.changed;
        rows.keep(&meta, batch, changed);
        Ok(())
    }

    fn read_chain<T>(&self, read: impl FnOnce(&Edit<'_>) -> Result<T>) -> Result<T> {
        let meta = self.cf(CF_META)?;
        let rows = self.chain.0.read();
        read(&Edit::new(&self.db, &meta, &rows))
    }

    /// Records what the bank of a snapshot manifest says about itself: its block height and all transactions
    /// since genesis. To be called for every manifest that is read, before or after the blocks around it.
    pub fn note_bank_anchor(
        &self,
        slot: u64,
        block_height: u64,
        transaction_count: u64,
    ) -> Result<()> {
        if block_height == 0 || block_height > slot {
            bail!("a bank at slot {slot} cannot have the block height {block_height}");
        }
        let told = Count {
            height: block_height,
            txs: transaction_count,
        };
        let _guard = self
            .block_write_lock
            .lock()
            .map_err(|_| anyhow!("state db block write lock poisoned"))?;
        let meta = self.cf(CF_META)?;
        let mut batch = WriteBatch::default();
        {
            let mut rows = self.chain.0.write();
            if rows.manifests.insert(slot, told) == Some(told) {
                return Ok(());
            }
            let mut value = [0u8; 16];
            value[..8].copy_from_slice(&block_height.to_le_bytes());
            value[8..].copy_from_slice(&transaction_count.to_le_bytes());
            batch.put_cf(&meta, key(MANIFEST_PREFIX, slot), value);
            while rows.manifests.len() > MANIFESTS_MAX {
                if let Some((old, _)) = rows.manifests.pop_first() {
                    batch.delete_cf(&meta, key(MANIFEST_PREFIX, old));
                }
            }
        }
        self.edit_chain(&mut batch, |edit| edit.learn(slot, told))?;
        self.db.write(batch)?;
        Ok(())
    }

    fn count_at(&self, slot: u64) -> Option<Count> {
        match self.read_chain(|chain| chain.count_at(slot)) {
            Ok(count) => count,
            Err(err) => {
                warn!(slot, error = %err, "could not read the chain rows");
                None
            }
        }
    }

    /// The block height when `slot` was over: that of its block, or of the last block before it if the slot was
    /// skipped. `None` if it is not known: above the newest recorded block, in a hole of the recorded blocks,
    /// and after a hole until a manifest from above it was read. Never a guess.
    pub fn block_height_at(&self, slot: u64) -> Option<u64> {
        self.count_at(slot).map(|count| count.height)
    }

    /// All transactions since genesis when `slot` was over, known and unknown like the height.
    pub fn transaction_count_at(&self, slot: u64) -> Option<u64> {
        self.count_at(slot).map(|count| count.txs)
    }

    /// The block height of `slot`, or while it is unknown the highest it can be: every slot after the last
    /// known block had one. Good for a deadline that must not be too early, and for nothing else.
    pub fn block_height_at_most(&self, slot: u64) -> Option<u64> {
        if let Some(height) = self.block_height_at(slot) {
            return Some(height);
        }
        let rows = self.chain.0.read();
        let manifest = rows.manifests.range(..=slot).next_back();
        [
            rows.top,
            manifest.map(|(slot, count)| (*slot, count.height)),
            Some(MAINNET_BANK),
        ]
        .into_iter()
        .flatten()
        .filter(|(known, _)| *known <= slot)
        .max()
        .map(|(known, height)| height + (slot - known))
    }

    /// While the height of the newest block is unknown: the lowest slot whose manifest makes it known, because
    /// the recorded blocks go on from there without a hole. `None` as soon as it is known.
    pub fn height_wanted_from(&self) -> Option<u64> {
        let tip = self.indexed_slot();
        if tip == 0 || self.block_height_at(tip).is_some() {
            return None;
        }
        let rows = self.chain.0.read();
        let mut at = tip;
        while let Some(row) = rows.near.get(&at) {
            if row.parent >= at {
                break;
            }
            at = row.parent;
        }
        Some(at)
    }

    /// Whether a bank at `slot` can have this height, judged by the last known block before it: the chain went on
    /// by at least one block, and by no more than one for each slot.
    pub fn can_have_height(&self, slot: u64, height: u64) -> bool {
        let rows = self.chain.0.read();
        let manifest = rows.manifests.range(..slot).next_back();
        let known = [
            rows.top,
            manifest.map(|(slot, count)| (*slot, count.height)),
            Some(MAINNET_BANK),
        ];
        let before = known.into_iter().flatten().filter(|(known, _)| *known < slot).max();
        before.map_or(true, |(known, at)| height > at && height - at <= slot - known)
    }

    /// The holes between the recorded blocks from slot `from` on, the oldest first. Looks only at the rows in
    /// memory.
    pub fn holes(&self, from: u64) -> Vec<Hole> {
        let rows = self.chain.0.read();
        let mut holes = Vec::new();
        let mut below = None;
        for (slot, row) in rows.near.range(from..).filter(|(_, row)| !row.left) {
            if let Some(below) = below.filter(|below| *below < row.parent) {
                holes.push(Hole { from: below + 1, to: row.parent });
            }
            below = Some(*slot);
        }
        holes
    }

    /// Whether the chain has a block at `slot`, passed it, or was not seen there.
    pub fn slot_state(&self, slot: u64) -> Result<SlotState> {
        self.read_chain(|chain| chain.state(slot))
    }

    /// The first recorded slot.
    pub fn first_recorded_slot(&self) -> Option<u64> {
        self.chain.0.read().first
    }

    /// The recorded block of the chain at `slot`.
    pub fn chain_block(&self, slot: u64) -> Result<Option<ChainBlock>> {
        let row = self.read_chain(|chain| chain.row(slot))?;
        Ok(row.filter(|row| !row.left).map(|row| ChainBlock::of(slot, &row)))
    }

    /// The newest recorded block of the chain at `slot` or below it.
    pub fn chain_block_below(&self, slot: u64) -> Result<Option<ChainBlock>> {
        if let Some(block) = self.chain_block(slot)? {
            return Ok(Some(block));
        }
        self.read_chain(|chain| {
            let mut at = slot;
            while let Some((below, row)) = chain.below(at)? {
                if !row.left {
                    return Ok(Some(ChainBlock::of(below, &row)));
                }
                at = below;
            }
            Ok(None)
        })
    }

    /// The first recorded block of the chain above `slot`.
    pub fn chain_block_above(&self, slot: u64) -> Result<Option<ChainBlock>> {
        let next = self.read_chain(|chain| chain.chain_above(slot))?;
        Ok(next.map(|(slot, row)| ChainBlock::of(slot, &row)))
    }

    /// Looks for the block of a blockhash among the newest block at `slot`, the `max` blocks before it and all
    /// that came later. A later one has the age 0.
    pub fn blockhash_age(&self, hash: &[u8; 32], slot: u64, max: u64) -> Result<BlockhashAge> {
        let Some(newest) = self.chain_block_below(slot)? else {
            return Ok(BlockhashAge::Unknown);
        };
        let (mut below, mut is_missing) = (newest.slot, false);
        for later in self.chain_blocks(newest.slot + 1, u64::MAX, usize::MAX)? {
            if later.blockhash == *hash {
                return Ok(BlockhashAge::Blocks(0));
            }
            is_missing |= later.parent_slot > below;
            below = later.slot;
        }
        self.read_chain(|chain| {
            let mut at = newest.slot;
            for age in 0..=max {
                let Some(row) = chain.row(at)? else {
                    return Ok(BlockhashAge::Unknown);
                };
                if row.hash == *hash {
                    return Ok(BlockhashAge::Blocks(age));
                }
                if row.parent >= at {
                    return Ok(BlockhashAge::Unknown);
                }
                at = row.parent;
            }
            Ok(if is_missing { BlockhashAge::Unknown } else { BlockhashAge::Older })
        })
    }

    /// The recorded blocks of the chain from `from` to `to`, both included, at most `max` of them. Blocks that
    /// the chain left behind are not among them, and nothing says where blocks are missing except their parents.
    pub fn chain_blocks(&self, from: u64, to: u64, max: usize) -> Result<Vec<ChainBlock>> {
        let mut out = Vec::new();
        let mut from = from;
        let floor = self.chain.0.read().floor;
        if from < floor {
            let meta = self.cf(CF_META)?;
            let start = key(ROW_PREFIX, from);
            for item in self
                .db
                .iterator_cf(&meta, IteratorMode::From(&start, Direction::Forward))
            {
                let (k, v) = item?;
                match slot_of(ROW_PREFIX, &k) {
                    Some(slot) if slot < floor && slot <= to && out.len() < max => {
                        let row = Row::decode(&v)?;
                        if !row.left {
                            out.push(ChainBlock::of(slot, &row));
                        }
                    }
                    _ => break,
                }
            }
            from = floor;
        }
        if from <= to {
            let rows = self.chain.0.read();
            let near = rows.near.range(from..=to).filter(|(_, row)| !row.left);
            let more = max.saturating_sub(out.len());
            out.extend(near.take(more).map(|(slot, row)| ChainBlock::of(*slot, row)));
        }
        Ok(out)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::types::encode_pubkey;
    use tempfile::{tempdir, TempDir};

    fn hash(slot: u64) -> [u8; 32] {
        let mut out = [7u8; 32];
        out[..8].copy_from_slice(&slot.to_le_bytes());
        out
    }

    fn block(slot: u64, parent_slot: u64, tx_count: u32) -> StoredBlock {
        StoredBlock {
            slot,
            blockhash: encode_pubkey(&hash(slot)),
            parent_slot,
            block_time: 1_700_000_000 + slot as i64,
            tx_count,
            signatures: vec!["sig".to_string(); 3],
        }
    }

    fn open() -> (TempDir, StateDb) {
        let dir = tempdir().unwrap();
        let db = StateDb::open(dir.path(), 8).unwrap();
        (dir, db)
    }

    /// Records blocks as `(slot, parent)` with ten transactions each.
    fn record(db: &StateDb, blocks: &[(u64, u64)]) {
        for (slot, parent) in blocks {
            db.put_block_and_txs(&block(*slot, *parent, 10), &[]).unwrap();
        }
    }

    fn listed(db: &StateDb, from: u64, to: u64) -> Vec<u64> {
        let blocks = db.chain_blocks(from, to, 1_000).unwrap();
        blocks.iter().map(|block| block.slot).collect()
    }

    fn heights(db: &StateDb, slots: impl IntoIterator<Item = u64>) -> Vec<Option<u64>> {
        slots.into_iter().map(|slot| db.block_height_at(slot)).collect()
    }

    fn known(heights: impl IntoIterator<Item = u64>) -> Vec<Option<u64>> {
        heights.into_iter().map(Some).collect()
    }

    #[test]
    fn a_height_is_unknown_without_a_manifest_and_never_the_slot() {
        let (_dir, db) = open();
        assert_eq!(db.block_height_at(1_000), None);
        record(&db, &[(1_001, 1_000), (1_002, 1_001)]);
        assert_eq!(heights(&db, 1_000..=1_003), vec![None; 4]);
        assert_eq!(db.transaction_count_at(1_002), None);
        assert_eq!(db.block_height_at_most(1_002), None);
    }

    #[test]
    fn each_block_adds_one_along_its_parent_and_a_skipped_slot_adds_nothing() {
        let (_dir, db) = open();
        db.note_bank_anchor(1_000, 700, 50_000).unwrap();
        assert_eq!(db.block_height_at(1_000), Some(700));
        record(&db, &[(1_001, 1_000), (1_004, 1_001), (1_005, 1_004)]);
        assert_eq!(heights(&db, 1_000..=1_005), known([700, 701, 701, 701, 702, 703]));
        assert_eq!(db.block_height_at(1_006), None);
        assert_eq!(db.transaction_count_at(1_003), Some(50_010));
        assert_eq!(db.transaction_count_at(1_005), Some(50_030));
        assert_eq!(db.slot_state(1_002).unwrap(), SlotState::Skipped);
        assert_eq!(db.slot_state(1_004).unwrap(), SlotState::Recorded);
        assert_eq!(db.slot_state(1_006).unwrap(), SlotState::Ahead);
        assert_eq!(db.slot_state(900).unwrap(), SlotState::Before);
        assert_eq!(listed(&db, 1_001, 1_005), vec![1_001, 1_004, 1_005]);
        let next = db.chain_blocks(1_002, 9_999, 1).unwrap();
        assert_eq!(
            next,
            vec![ChainBlock {
                slot: 1_004,
                parent_slot: 1_001,
                blockhash: hash(1_004),
                block_time: 1_700_001_004,
                tx_count: 10,
                voteless: false,
            }]
        );
        assert_eq!(db.chain_block(1_004).unwrap(), Some(next[0]));
        assert_eq!(db.chain_block(1_003).unwrap(), None);
        let below = |slot| db.chain_block_below(slot).unwrap().map(|block| block.slot);
        assert_eq!(below(1_003), Some(1_001));
        assert_eq!(below(1_004), Some(1_004));
        assert_eq!(below(1_000), None);
    }

    #[test]
    fn a_manifest_counts_blocks_that_were_recorded_before_it_was_read() {
        let (_dir, db) = open();
        record(&db, &[(1_001, 1_000), (1_002, 1_001), (1_005, 1_002), (1_006, 1_005)]);
        db.note_bank_anchor(1_002, 800, 9_000).unwrap();
        assert_eq!(heights(&db, 1_000..=1_006), known([798, 799, 800, 800, 800, 801, 802]));
        assert_eq!(db.transaction_count_at(1_001), Some(8_990));
        assert_eq!(db.transaction_count_at(1_006), Some(9_020));
    }

    #[test]
    fn two_manifests_differ_by_the_recorded_blocks_between_them() {
        let (_dir, db) = open();
        db.note_bank_anchor(5_000, 4_000, 1_000_000).unwrap();
        let mut parent = 5_000;
        for slot in (5_001..5_400).filter(|slot| slot % 7 != 0) {
            record(&db, &[(slot, parent)]);
            parent = slot;
        }
        let blocks = listed(&db, 5_001, 5_398).len() as u64;
        let height = db.block_height_at(5_398).unwrap();
        assert_eq!(height - 4_000, blocks);
        // The second manifest says the same, so nothing moves.
        db.note_bank_anchor(5_398, height, 1_000_000 + 10 * blocks).unwrap();
        assert_eq!(db.block_height_at(5_399), Some(height + 1));
    }

    #[test]
    fn after_a_hole_the_height_is_unknown_until_a_manifest_from_above_it() {
        let (_dir, db) = open();
        db.note_bank_anchor(1_000, 700, 50_000).unwrap();
        record(&db, &[(1_001, 1_000), (1_002, 1_001)]);
        // 1,003 to 1,010 were missed.
        record(&db, &[(1_011, 1_010), (1_012, 1_011)]);
        assert_eq!(db.slot_state(1_005).unwrap(), SlotState::Missing);
        assert_eq!(db.block_height_at(1_002), Some(702));
        assert_eq!(heights(&db, [1_005, 1_010, 1_011, 1_012]), vec![None; 4]);
        assert_eq!(db.transaction_count_at(1_012), None);
        // Not later than this: 702 at slot 1,002 and at most one block in each slot after it.
        assert_eq!(db.block_height_at_most(1_012), Some(712));

        db.note_bank_anchor(1_011, 709, 60_000).unwrap();
        record(&db, &[(1_013, 1_012)]);
        assert_eq!(heights(&db, [1_002, 1_010, 1_011, 1_013]), known([702, 708, 709, 711]));
        assert_eq!(db.block_height_at(1_005), None);
        assert_eq!(db.block_height_at_most(1_013), Some(711));
        assert_eq!(db.transaction_count_at(1_013), Some(60_020));
    }

    #[test]
    fn a_manifest_of_a_block_that_was_missed_counts_for_the_block_after_it() {
        for manifest_first in [true, false] {
            let (_dir, db) = open();
            if manifest_first {
                db.note_bank_anchor(1_010, 700, 50_000).unwrap();
            }
            record(&db, &[(1_013, 1_010), (1_014, 1_013)]);
            if !manifest_first {
                db.note_bank_anchor(1_010, 700, 50_000).unwrap();
            }
            assert_eq!(heights(&db, 1_010..=1_014), known([700, 700, 700, 701, 702]));
            assert_eq!(db.transaction_count_at(1_014), Some(50_020));
        }
    }

    #[test]
    fn a_hole_that_is_filled_later_connects_both_sides_in_any_order() {
        for order in [[1_003, 1_004, 1_005], [1_005, 1_004, 1_003], [1_004, 1_003, 1_005]] {
            let (_dir, db) = open();
            db.note_bank_anchor(1_000, 700, 50_000).unwrap();
            record(&db, &[(1_001, 1_000), (1_002, 1_001), (1_006, 1_005), (1_007, 1_006)]);
            assert_eq!(db.block_height_at(1_007), None);
            for slot in order {
                record(&db, &[(slot, slot - 1)]);
            }
            assert_eq!(heights(&db, 1_001..=1_007), known(701..=707));
            assert_eq!(db.transaction_count_at(1_007), Some(50_070));
        }
    }

    #[test]
    fn a_hole_ends_with_the_parent_of_the_next_block() {
        let (_dir, db) = open();
        assert!(db.holes(0).is_empty());
        // Nothing was recorded at 1,003, and that is no hole.
        record(&db, &[(1_001, 1_000), (1_002, 1_001), (1_004, 1_002), (1_010, 1_009), (1_020, 1_012)]);
        let (first, second) = (Hole { from: 1_005, to: 1_009 }, Hole { from: 1_011, to: 1_012 });
        assert_eq!(db.holes(0), [first, second]);
        assert_eq!(db.holes(1_010), [second]);
        // A hole closes from both ends.
        record(&db, &[(1_009, 1_007), (1_005, 1_004), (1_012, 1_010)]);
        assert_eq!(db.holes(0), [Hole { from: 1_006, to: 1_007 }]);
        // The chain did not go through 1,006, so this one does not close it.
        record(&db, &[(1_006, 1_005)]);
        assert_eq!(db.holes(0), [Hole { from: 1_007, to: 1_007 }]);
        record(&db, &[(1_007, 1_005)]);
        assert!(db.holes(0).is_empty());
        assert_eq!(db.slot_state(1_006).unwrap(), SlotState::Skipped);
    }

    #[test]
    fn heights_are_right_after_a_restart() {
        let dir = tempdir().unwrap();
        {
            let db = StateDb::open(dir.path(), 8).unwrap();
            db.note_bank_anchor(1_000, 700, 50_000).unwrap();
            record(&db, &[(1_001, 1_000), (1_003, 1_001)]);
            record(&db, &[(1_009, 1_008)]);
            db.note_bank_anchor(1_020, 715, 70_000).unwrap();
        }
        let db = StateDb::open(dir.path(), 8).unwrap();
        assert_eq!(heights(&db, 1_000..=1_003), known([700, 701, 701, 702]));
        assert_eq!(db.transaction_count_at(1_003), Some(50_020));
        assert_eq!(db.slot_state(1_005).unwrap(), SlotState::Missing);
        assert_eq!(db.first_recorded_slot(), Some(1_001));
        assert_eq!(db.block_height_at_most(1_009), Some(708));
        // The chain goes on where it was, and so does a manifest that was still waiting for its block.
        record(&db, &[(1_004, 1_003), (1_021, 1_020)]);
        assert_eq!(db.block_height_at(1_004), Some(703));
        assert_eq!(db.block_height_at(1_021), Some(716));
    }

    #[test]
    fn blocks_recorded_without_rows_get_them_when_the_database_opens() {
        let dir = tempdir().unwrap();
        {
            let db = StateDb::open(dir.path(), 8).unwrap();
            record(&db, &[(1_001, 1_000), (1_002, 1_001), (1_005, 1_002), (1_009, 1_008)]);
            db.note_bank_anchor(1_002, 800, 9_000).unwrap();
            let meta = db.cf(CF_META).unwrap();
            for slot in [1_001, 1_002, 1_005, 1_009] {
                db.db.delete_cf(&meta, key(ROW_PREFIX, slot)).unwrap();
            }
        }
        let db = StateDb::open(dir.path(), 8).unwrap();
        assert_eq!(heights(&db, [1_001, 1_002, 1_004, 1_005]), known([799, 800, 800, 801]));
        assert_eq!(db.block_height_at(1_009), None);
        assert_eq!(db.transaction_count_at(1_005), Some(9_010));
        assert_eq!(listed(&db, 0, u64::MAX), vec![1_001, 1_002, 1_005, 1_009]);
    }

    #[test]
    fn a_block_the_chain_left_behind_is_neither_counted_nor_listed() {
        let (_dir, db) = open();
        db.note_bank_anchor(1_000, 700, 50_000).unwrap();
        // 1,002 and 1,003 are built on 1,001, then the chain goes on from 1,001 at 1,004.
        record(&db, &[(1_001, 1_000), (1_002, 1_001), (1_003, 1_002), (1_004, 1_001)]);
        assert_eq!(heights(&db, 1_001..=1_004), known([701, 701, 701, 702]));
        assert_eq!(db.slot_state(1_002).unwrap(), SlotState::Skipped);
        assert_eq!(listed(&db, 1_000, 2_000), vec![1_001, 1_004]);
        assert_eq!(db.chain_block(1_003).unwrap(), None);
        assert_eq!(db.chain_block_below(1_003).unwrap().unwrap().slot, 1_001);
        assert_eq!(db.transaction_count_at(1_004), Some(50_020));
        // And back again: 1,005 is built on 1,003.
        record(&db, &[(1_005, 1_003)]);
        assert_eq!(heights(&db, 1_001..=1_005), known([701, 702, 703, 703, 704]));
        assert_eq!(db.slot_state(1_004).unwrap(), SlotState::Skipped);
        assert_eq!(listed(&db, 1_000, 2_000), vec![1_001, 1_002, 1_003, 1_005]);
        assert_eq!(db.transaction_count_at(1_005), Some(50_040));
        // A late block beside the chain changes nothing.
        record(&db, &[(1_006, 1_005), (1_009, 1_006), (1_008, 1_006)]);
        assert_eq!(db.slot_state(1_008).unwrap(), SlotState::Skipped);
        assert_eq!(db.block_height_at(1_009), Some(706));
    }

    #[test]
    fn a_manifest_that_disagrees_wins_from_its_slot_on() {
        let (_dir, db) = open();
        db.note_bank_anchor(1_000, 700, 50_000).unwrap();
        record(&db, &[(1_001, 1_000), (1_002, 1_001), (1_003, 1_002), (1_004, 1_003)]);
        db.note_bank_anchor(1_003, 703, 50_035).unwrap();
        assert_eq!(db.transaction_count_at(1_002), Some(50_020));
        assert_eq!(db.transaction_count_at(1_003), Some(50_035));
        assert_eq!(db.transaction_count_at(1_004), Some(50_045));
        assert_eq!(db.block_height_at(1_004), Some(704));
    }

    #[test]
    fn a_blockhash_ages_with_the_blocks_and_not_with_the_slots() {
        let (_dir, db) = open();
        record(&db, &[(1_001, 1_000), (1_002, 1_001), (1_010, 1_002), (1_011, 1_010)]);
        let age = |of, slot, max| db.blockhash_age(&hash(of), slot, max).unwrap();
        assert_eq!(age(1_011, 1_011, 150), BlockhashAge::Blocks(0));
        assert_eq!(age(1_002, 1_011, 150), BlockhashAge::Blocks(2));
        assert_eq!(age(1_002, 1_009, 150), BlockhashAge::Blocks(0));
        assert_eq!(age(1_011, 1_009, 150), BlockhashAge::Blocks(0));
        assert_eq!(age(1_001, 1_011, 2), BlockhashAge::Older);
        // Slot 1,000 was not recorded, so nobody knows what its hash was.
        assert_eq!(age(1_000, 1_011, 150), BlockhashAge::Unknown);
        assert_eq!(age(1_001, 900, 150), BlockhashAge::Unknown);
    }

    #[test]
    fn another_block_in_the_same_slot_takes_the_place_of_the_first() {
        let (_dir, db) = open();
        record(&db, &[(1_001, 1_000), (1_002, 1_001)]);
        let mut other = block(1_002, 1_001, 10);
        other.blockhash = encode_pubkey(&[9u8; 32]);
        db.put_block_and_txs(&other, &[]).unwrap();
        assert_eq!(db.chain_block(1_002).unwrap().unwrap().blockhash, [9u8; 32]);
    }

    #[test]
    fn a_header_that_cannot_be_true_is_refused() {
        let (_dir, db) = open();
        assert!(db.note_bank_anchor(1_000, 1_001, 5).is_err());
        assert!(db.note_bank_anchor(1_000, 0, 5).is_err());
        assert_eq!(db.block_height_at(1_000), None);
    }

    #[test]
    fn without_any_manifest_mainnet_heights_are_bounded_by_a_bank_that_was_read() {
        let (_dir, db) = open();
        let (slot, height) = MAINNET_BANK;
        record(&db, &[(slot + 500, slot + 499)]);
        assert_eq!(db.block_height_at(slot + 500), None);
        assert_eq!(db.block_height_at_most(slot + 500), Some(height + 500));
    }

    #[test]
    fn rows_beyond_the_memory_are_read_from_disk() {
        let (_dir, db) = open();
        record(&db, &(1_001..1_050).map(|slot| (slot, slot - 1)).collect::<Vec<_>>());
        {
            let mut rows = db.chain.0.write();
            rows.near.retain(|slot, _| *slot >= 1_040);
            rows.floor = 1_040;
        }
        db.note_bank_anchor(1_020, 700, 50_000).unwrap();
        let slots = [1_000, 1_001, 1_019, 1_039, 1_040, 1_049];
        assert_eq!(heights(&db, slots), known([680, 681, 699, 719, 720, 729]));
        assert_eq!(listed(&db, 1_030, 1_045), (1_030..=1_045).collect::<Vec<_>>());
        assert_eq!(db.chain_blocks(1_030, 1_045, 12).unwrap().len(), 12);
        assert_eq!(db.slot_state(1_005).unwrap(), SlotState::Recorded);
        assert_eq!(db.slot_state(500).unwrap(), SlotState::Before);
    }

    #[test]
    fn a_row_survives_its_encoding_and_a_block_head_its_decoding() {
        for count in [None, Some(Count { height: 7, txs: u64::MAX })] {
            for left in [false, true] {
                let row = Row {
                    parent: 9,
                    txs: 8,
                    voteless: !left,
                    time: -7,
                    hash: hash(5),
                    left,
                    count,
                };
                assert_eq!(Row::decode(&row.encode()).unwrap(), row);
            }
        }
        let raw = bincode::serialize(&block(77, 75, 31)).unwrap();
        let head: BlockHead = bincode::deserialize(&raw).unwrap();
        assert_eq!((head.slot, head.parent_slot, head.tx_count), (77, 75, 31));
        assert_eq!((head.block_time, head.signatures), (1_700_000_077, 3));
        assert_eq!(Row::of(&head).hash, hash(77));
    }
}
