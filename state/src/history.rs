//! The recorded transactions and the signature lists of the addresses, in volumes.
//!
//! They take many gigabytes an hour, so the disk is full after a few days, and then the oldest must go. Deleting them
//! row by row would write nearly every table of the rest anew. So the blocks are divided by slot into volumes, and each
//! volume has two column families of its own: it goes as a whole, together with its files, and nothing is rewritten.
//!
//! No number says how many slots stay. The oldest volume goes when less than `HISTORY_FREE_GB` is free on the disk, so
//! there is always as much history as the machine can hold. The first slot of what is left is
//! [`StateDb::first_recorded_slot`] from then on, for everybody who asks.
//!
//! What the transactions did stands in a third family of each volume, see `effects.rs`. It takes much room as well, and
//! the transactions are worth more. So it goes first, except for that of the last day.
//!
//! The first volume is the pair of families that every store has, with everything from before there were volumes.
//!
//! A transaction can name accounts by their place in a lookup table, and nobody could tell who they are once the table is
//! closed. So the last that it had is kept beside the transactions of the newest volume, under its address, which is
//! shorter than a signature. Whatever has used the table is in that volume or in an older one, so it goes before it.
//!
//! In a list, nearly every row is short. Its key names the address, the slot and the place in the block, so it is enough
//! to say which signature of the block it is. The signature itself is read from the block.

use super::fastload::CfOptions;
use super::{addr_sig_key, next_prefix_32, StateDb, CF_ADDR_SIGS, CF_BLOCKS, CF_EFFECTS, CF_LEAVES, CF_META, CF_TXS};
use crate::types::{decode_addr_sig_entry, decode_signature, AddrSigEntry, StoredAccount, StoredBlock, StoredTx};
use anyhow::{anyhow, bail, Context, Result};
use arc_swap::ArcSwap;
use rocksdb::{
    BoundColumnFamily, Direction, FlushOptions, IteratorMode, ReadOptions, WriteBatch, WriteOptions, DB,
};
use serde::{Deserialize, Serialize};
use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Duration;
use tracing::{error, info};

/// The volumes, the oldest first. What this row does not name is not part of the store: so a volume comes and goes in
/// one step, whenever the process ends.
const META_VOLUMES: &[u8] = b"history_volumes";

/// So many slots are in one volume, about three hours. That is also how much goes at a time.
const VOLUME_SLOTS: u64 = 50_000;

/// So many of the newest volumes, about a day, keep what their transactions did until they go themselves.
const WHOLE_VOLUMES: usize = 8;

/// So much of the disk stays free if `HISTORY_FREE_GB` says nothing else.
const FREE_GB: u64 = 200;
const LOOK_EVERY: Duration = Duration::from_secs(60);
/// So long after a volume went, or could not go, before the next one does.
const PAUSE: Duration = Duration::from_secs(600);

/// Bytes in a short row of a list: which signature of the block it is, and the first two bytes of that signature. If
/// another block takes the place of a block, the rows of the first one stay, and they must not name what is in the second.
/// The rows of older versions have everything in them, at least 85 bytes.
const SHORT_ROW: usize = 4;
/// A list is read by several threads if it goes through many blocks, by one for each so many of them. So are the
/// transactions of a whole block: they lie all over the disk, and one thread would wait for one after the other.
const BLOCKS_PER_READER: usize = 16;
const TXS_PER_READER: usize = if cfg!(test) { 2 } else { 32 };
const MOST_READERS: usize = 8;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub(super) struct Volume {
    /// Its first slot. Every block from there up to the next volume belongs to it, whenever it comes.
    from: u64,
    /// So many blocks, transactions and rows of lists are in the volumes before it.
    before: [u64; 3],
}

impl Volume {
    fn first() -> Self {
        Self { from: 0, before: [0; 3] }
    }

    fn family(&self, kind: &str) -> String {
        match self.from {
            0 => kind.to_string(),
            from => format!("{kind}@{from}"),
        }
    }

    pub(super) fn txs(&self) -> String {
        self.family(CF_TXS)
    }

    pub(super) fn lists(&self) -> String {
        self.family(CF_ADDR_SIGS)
    }

    /// What its transactions did. A store of an older version has none, and that version deletes it again.
    pub(super) fn effects(&self) -> String {
        format!("{CF_EFFECTS}@{}", self.from)
    }

    fn all(&self) -> [String; 3] {
        [self.txs(), self.lists(), self.effects()]
    }
}

/// Whether a family belongs to a volume after the first one.
pub(super) fn is_of_volume(family: &str) -> bool {
    family.contains('@') && family != CF_LEAVES
}

pub(super) struct History {
    /// The oldest first, and never none. Changed only under the block write lock.
    volumes: ArcSwap<Vec<Volume>>,
    volume_slots: AtomicU64,
    options: CfOptions,
}

/// What had to make room.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Made {
    /// What the transactions did of the volume that begins with this slot.
    Effects(u64),
    Volume(Gone),
}

/// What went with a volume.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Gone {
    /// The first slot of what is left.
    pub first: u64,
    pub blocks: u64,
    pub txs: u64,
}

impl History {
    /// `families` are the open ones. Those of a volume that was not complete when the process ended, or that was just
    /// being deleted, go now.
    pub(super) fn open(db: &DB, options: CfOptions, families: &[String]) -> Result<Self> {
        let meta = db.cf_handle(CF_META).ok_or_else(|| anyhow!("missing meta column family"))?;
        let volumes: Vec<Volume> = match db.get_cf(&meta, META_VOLUMES)? {
            Some(raw) => bincode::deserialize(&raw).context("failed to decode the volumes of the history")?,
            None => vec![Volume::first()],
        };
        if volumes.is_empty() {
            bail!("the history has no volume");
        }
        let named: Vec<String> = volumes.iter().flat_map(|volume| [volume.txs(), volume.lists()]).collect();
        if let Some(missing) = named.iter().find(|name| db.cf_handle(name).is_none()) {
            bail!("missing column family: {missing}");
        }
        let effects: Vec<String> = volumes.iter().map(Volume::effects).collect();
        let is_known = |name: &String| named.contains(name) || effects.contains(name);
        for name in families.iter().filter(|name| is_of_volume(name) && !is_known(name)) {
            db.drop_cf(name)?;
        }
        for name in effects.iter().filter(|name| db.cf_handle(name).is_none()) {
            db.create_cf(name, &options.of(name))?;
        }
        let history = Self {
            volumes: ArcSwap::from_pointee(volumes),
            volume_slots: AtomicU64::new(VOLUME_SLOTS),
            options,
        };
        if history.volumes.load()[0].from > 0 {
            history.empty_first_families(db)?;
        }
        Ok(history)
    }

    /// The families of the first volume are in every store, also when the volume is gone.
    fn empty_first_families(&self, db: &DB) -> Result<()> {
        for name in [CF_TXS, CF_ADDR_SIGS] {
            let has_rows = match db.cf_handle(name) {
                Some(cf) => db.iterator_cf(&cf, IteratorMode::Start).next().is_some(),
                None => false,
            };
            if has_rows {
                db.drop_cf(name)?;
            }
            if db.cf_handle(name).is_none() {
                db.create_cf(name, &self.options.of(name))?;
            }
        }
        Ok(())
    }

    /// The families of all volumes.
    pub(super) fn families(&self) -> Vec<String> {
        self.volumes.load().iter().flat_map(Volume::all).collect()
    }

    #[cfg(test)]
    pub(super) fn set_volume_slots(&self, slots: u64) {
        self.volume_slots.store(slots, Ordering::Relaxed);
    }
}

/// The volume that a block goes to, and the volumes as they are with it.
pub(super) struct Shelf {
    volume: Volume,
    volumes: Vec<Volume>,
    is_new: bool,
}

/// A row of a list, before its signature is looked up.
struct Listed {
    slot: u64,
    tx_index: u32,
    block_time: i64,
    value: Vec<u8>,
}

/// A stored block without the copies that [`StoredBlock`] makes of everything.
#[derive(Deserialize)]
struct Signatures<'a> {
    _slot: u64,
    #[serde(borrow)]
    _blockhash: &'a str,
    _parent_slot: u64,
    _block_time: i64,
    _tx_count: u32,
    #[serde(borrow)]
    signatures: Vec<&'a str>,
}

/// The row of a transaction in the lists of its addresses. It is number `rank` of the transactions of `block`.
pub(super) fn list_row(block: &StoredBlock, rank: usize, tx: &StoredTx) -> Result<Vec<u8>> {
    let named = block.signatures.get(rank).and_then(|signature| decode_signature(signature));
    if let Ok(rank) = u16::try_from(rank) {
        if named == Some(tx.signature) && tx.slot == block.slot {
            return Ok([rank.to_le_bytes(), [tx.signature[0], tx.signature[1]]].concat());
        }
    }
    let entry = AddrSigEntry {
        signature: tx.signature,
        slot: tx.slot,
        tx_index: tx.tx_index,
        block_time: tx.block_time,
        err: tx.err.clone(),
        exec_verified: tx.exec_verified,
    };
    bincode::serialize(&entry).context("failed to encode AddrSigEntry")
}

impl StateDb {
    /// The volume for the block of `slot`. A block that is newer than all the others opens a new one if the newest
    /// volume is full. `None` if everything of that time is gone already. The block write lock is held, and `shelve`
    /// follows.
    pub(super) fn shelf_for(&self, slot: u64) -> Result<Option<Shelf>> {
        let mut volumes = self.history.volumes.load().to_vec();
        let newest = volumes.last().context("the history has no volume")?;
        let began = match newest.from {
            0 => self.first_recorded_slot().unwrap_or(slot),
            from => from,
        };
        let is_full = slot.saturating_sub(began) >= self.history.volume_slots.load(Ordering::Relaxed);
        if is_full && slot > self.indexed_slot() {
            let counts = [&self.blocks_count, &self.txs_count, &self.sigs_count];
            let volume = Volume {
                from: slot,
                before: counts.map(|count| count.load(Ordering::Relaxed)),
            };
            for name in volume.all() {
                // It is there already if the disk did not take the block that it was made for.
                if self.db.cf_handle(&name).is_none() {
                    self.db.create_cf(&name, &self.history.options.of(&name))?;
                }
            }
            volumes.push(volume.clone());
            return Ok(Some(Shelf { volume, volumes, is_new: true }));
        }
        let volume = volumes.iter().rev().find(|volume| volume.from <= slot).cloned();
        Ok(volume.map(|volume| Shelf { volume, volumes, is_new: false }))
    }

    /// The volume of the block of `slot`, if it is still there.
    pub(super) fn volume_of(&self, slot: u64) -> Option<Volume> {
        self.history.volumes.load().iter().rev().find(|volume| volume.from <= slot).cloned()
    }

    /// The families of the transactions and of the lists.
    pub(super) fn families_of(&self, shelf: &Shelf) -> Result<[Arc<BoundColumnFamily<'_>>; 2]> {
        let family = |name: String| self.db.cf_handle(&name).ok_or_else(|| anyhow!("missing column family: {name}"));
        Ok([family(shelf.volume.txs())?, family(shelf.volume.lists())?])
    }

    /// Adds to the batch what changes about the volumes with a block. `added` are the blocks, transactions and rows
    /// that were not there before.
    pub(super) fn add_to_volumes(&self, batch: &mut WriteBatch, shelf: &mut Shelf, added: [u64; 3]) -> Result<()> {
        let mut is_changed = shelf.is_new;
        // A block that comes late goes to an older volume.
        for later in shelf.volumes.iter_mut().filter(|later| later.from > shelf.volume.from) {
            is_changed |= added != [0; 3];
            later.before.iter_mut().zip(added).for_each(|(count, more)| *count += more);
        }
        if is_changed {
            let raw = bincode::serialize(&shelf.volumes).context("failed to encode the volumes of the history")?;
            batch.put_cf(&self.cf(CF_META)?, META_VOLUMES, raw);
        }
        Ok(())
    }

    /// The batch is written.
    pub(super) fn shelve(&self, shelf: Shelf) {
        let Shelf { volume, volumes, is_new } = shelf;
        let previous = volumes.len().checked_sub(2).map(|n| volumes[n].clone());
        self.history.volumes.store(Arc::new(volumes));
        if !is_new {
            return;
        }
        info!(from = volume.from, "a new volume of the history begins");
        // Few blocks come to the one before it from now on, so nothing else would bring its last rows to the disk soon.
        let mut in_background = FlushOptions::default();
        in_background.set_wait(false);
        for name in previous.iter().flat_map(|volume| [volume.txs(), volume.lists()]) {
            if let Some(cf) = self.db.cf_handle(&name) {
                if let Err(err) = self.db.flush_cf_opt(&cf, &in_background) {
                    error!(error = %err, family = name, "the last rows of a volume are not on the disk yet");
                }
            }
        }
    }

    /// The families of a kind, the newest volume first: a new transaction is asked for much more often than an old one.
    /// A volume that was deleted a moment ago is not among them.
    fn volumes_of(&self, name: fn(&Volume) -> String) -> impl Iterator<Item = (u64, Arc<BoundColumnFamily<'_>>)> {
        let volumes = self.history.volumes.load_full();
        let names: Vec<(u64, String)> = volumes.iter().rev().map(|volume| (volume.from, name(volume))).collect();
        names.into_iter().filter_map(|(from, name)| Some((from, self.db.cf_handle(&name)?)))
    }

    /// The stored row of a transaction.
    pub(super) fn tx_row(&self, signature: &[u8; 64]) -> Result<Option<Vec<u8>>> {
        for (_, cf) in self.volumes_of(Volume::txs) {
            if let Some(raw) = self.db.get_cf(&cf, signature)? {
                return Ok(Some(raw));
            }
        }
        Ok(None)
    }

    /// The same for many.
    pub(super) fn tx_rows(&self, signatures: &[[u8; 64]]) -> Result<Vec<Option<Vec<u8>>>> {
        side_by_side(signatures, TXS_PER_READER, |signatures| self.read_tx_rows(signatures))
    }

    fn read_tx_rows(&self, signatures: &[[u8; 64]]) -> Result<Vec<Option<Vec<u8>>>> {
        let mut rows = vec![None; signatures.len()];
        let mut open: Vec<usize> = (0..signatures.len()).collect();
        for (_, cf) in self.volumes_of(Volume::txs) {
            if open.is_empty() {
                break;
            }
            let found = self.db.multi_get_cf(open.iter().map(|n| (&cf, signatures[*n].as_slice())));
            for (n, row) in open.iter().zip(found) {
                rows[*n] = row?;
            }
            open.retain(|n| rows[*n].is_none());
        }
        Ok(rows)
    }

    /// Keeps the row of a lookup table that is closed by the same batch.
    pub(super) fn keep_closed_table(&self, batch: &mut WriteBatch, key: &[u8; 32], row: &[u8]) -> Result<()> {
        let newest = self.history.volumes.load().last().map(Volume::txs).context("the history has no volume")?;
        batch.put_cf(&self.cf(&newest)?, key, row);
        Ok(())
    }

    /// The last that a lookup table had, if it is closed.
    pub(super) fn closed_table(&self, key: &[u8; 32]) -> Option<StoredAccount> {
        let row = self.volumes_of(Volume::txs).find_map(|(_, cf)| self.db.get_cf(&cf, key).ok().flatten())?;
        bincode::deserialize(&row).ok()
    }

    /// Returns newest-first transaction signatures touching `addr`, without the ones after slot `newest`, supporting
    /// Solana `before` and `until` cursors.
    pub fn signatures_for_address_up_to(
        &self,
        newest: u64,
        addr: &[u8; 32],
        limit: usize,
        before: Option<&[u8; 64]>,
        until: Option<&[u8; 64]>,
    ) -> Result<Vec<AddrSigEntry>> {
        if limit == 0 {
            return Ok(Vec::new());
        }
        // A list is ordered by slot and place, so that it can be entered right behind `before`. A transaction that is
        // not stored is in no list either.
        let place = |signature: Option<&[u8; 64]>| -> Result<Option<(u64, u32)>> {
            let tx = signature.map(|signature| self.get_tx(signature)).transpose()?.flatten();
            Ok(tx.map(|tx| (tx.slot, tx.tx_index)))
        };
        let (is_begun, before, until) = (before.is_some(), place(before)?, place(until)?);
        if is_begun && before.is_none() {
            return Ok(Vec::new());
        }
        let begin = before.map_or((newest, u32::MAX), |before| before.min((newest, u32::MAX)));

        let mut out = Vec::with_capacity(limit.min(128));
        // The slot that was looked at last, and the time of its block if that is still part of the chain.
        let mut looked_at = (u64::MAX, None);
        for (from, cf) in self.volumes_of(Volume::lists) {
            if from > begin.0 {
                continue;
            }
            let mut ropts = ReadOptions::default();
            ropts.set_prefix_same_as_start(true);
            ropts.set_iterate_lower_bound(addr.to_vec());
            if let Some(upper) = next_prefix_32(addr) {
                ropts.set_iterate_upper_bound(upper.to_vec());
            }
            let begin = addr_sig_key(addr, begin.0, begin.1);
            let mut stored = self.db.iterator_cf_opt(&cf, ropts, IteratorMode::From(&begin, Direction::Forward));
            loop {
                let mut rows = Vec::new();
                let mut is_through = false;
                while rows.len() < limit - out.len() {
                    let Some((key, value)) = stored.next().transpose()? else {
                        is_through = true;
                        break;
                    };
                    let Some((slot, tx_index)) = place_in(addr, &key) else {
                        is_through = true;
                        break;
                    };
                    if until.is_some_and(|until| (slot, tx_index) <= until) {
                        out.extend(self.entries_of(&rows)?);
                        return Ok(out);
                    }
                    if looked_at.0 != slot {
                        looked_at = (slot, self.chain_block(slot)?.map(|block| block.block_time));
                    }
                    let Some(block_time) = looked_at.1.filter(|_| Some((slot, tx_index)) != before) else {
                        continue;
                    };
                    rows.push(Listed { slot, tx_index, block_time, value: value.into_vec() });
                }
                out.extend(self.entries_of(&rows)?);
                if out.len() >= limit {
                    return Ok(out);
                }
                if is_through {
                    break;
                }
            }
        }
        Ok(out)
    }

    /// The rows with their signatures and results. A row whose block has given its place to another one is left out.
    fn entries_of(&self, rows: &[Listed]) -> Result<Vec<AddrSigEntry>> {
        let blocks: Vec<&[Listed]> = rows.chunk_by(|a, b| a.slot == b.slot).collect();
        let read = |blocks: &[&[Listed]]| -> Result<Vec<AddrSigEntry>> {
            let mut entries = Vec::new();
            for rows in blocks {
                self.add_entries(&mut entries, rows)?;
            }
            Ok(entries)
        };
        let mut entries = side_by_side(&blocks, BLOCKS_PER_READER, read)?;
        let mut results = self.results();
        for entry in &mut entries {
            (entry.exec_verified, entry.err) = results.of(entry.slot, entry.tx_index)?;
        }
        Ok(entries)
    }

    /// Adds what the rows of one block say.
    fn add_entries(&self, entries: &mut Vec<AddrSigEntry>, rows: &[Listed]) -> Result<()> {
        let is_short = |row: &Listed| row.value.len() == SHORT_ROW;
        let raw = match rows.iter().find(|row| is_short(row)) {
            Some(row) => self.db.get_pinned_cf(&self.cf(CF_BLOCKS)?, row.slot.to_be_bytes())?,
            None => None,
        };
        let block = raw.as_deref().map(bincode::deserialize::<Signatures<'_>>).transpose();
        let signatures = block.context("failed to decode the signatures of a block")?.map(|block| block.signatures);
        for row in rows {
            if !is_short(row) {
                entries.push(decode_addr_sig_entry(&row.value).context("failed to decode AddrSigEntry")?);
                continue;
            }
            let rank = usize::from(u16::from_le_bytes([row.value[0], row.value[1]]));
            let signature = signatures.as_ref().and_then(|all| decode_signature(all.get(rank)?));
            if let Some(signature) = signature.filter(|signature| signature[..2] == row.value[2..]) {
                entries.push(AddrSigEntry {
                    signature,
                    slot: row.slot,
                    tx_index: row.tx_index,
                    block_time: row.block_time,
                    err: None,
                    exec_verified: false,
                });
            }
        }
        Ok(())
    }

    /// Deletes the oldest volume and the blocks of its slots. The newest volume and the full one before it stay in any
    /// case: then there is nothing to delete.
    pub(crate) fn drop_oldest_volume(&self) -> Result<Option<Gone>> {
        let (oldest, gone) = {
            let _guard = self
                .block_write_lock
                .lock()
                .map_err(|_| anyhow!("state db block write lock poisoned"))?;
            let mut volumes = self.history.volumes.load().to_vec();
            if volumes.len() < 3 {
                return Ok(None);
            }
            let oldest = volumes.remove(0);
            let Volume { from: first, before } = volumes[0].clone();
            for volume in &mut volumes {
                volume.before.iter_mut().zip(before).for_each(|(count, less)| *count = count.saturating_sub(less));
            }
            let counts = [&self.blocks_count, &self.txs_count, &self.sigs_count];
            let left: Vec<u64> =
                counts.iter().zip(before).map(|(count, less)| count.load(Ordering::Relaxed).saturating_sub(less)).collect();

            let meta = self.cf(CF_META)?;
            let mut batch = WriteBatch::default();
            let raw = bincode::serialize(&volumes).context("failed to encode the volumes of the history")?;
            batch.put_cf(&meta, META_VOLUMES, raw);
            for (name, left) in [super::META_BLOCKS_COUNT, super::META_TXS_COUNT, super::META_SIGS_COUNT].iter().zip(&left) {
                batch.put_cf(&meta, name, left.to_le_bytes());
            }
            batch.delete_range_cf(&self.cf(CF_BLOCKS)?, 0u64.to_be_bytes(), first.to_be_bytes());
            self.forget_results_before(&mut batch, first)?;
            self.cut_chain(&mut batch, first)?;
            let mut wopts = WriteOptions::default();
            wopts.set_sync(true);
            self.db.write_opt(batch, &wopts)?;

            self.history.volumes.store(Arc::new(volumes));
            counts.iter().zip(left).for_each(|(count, left)| count.store(left, Ordering::Release));
            (oldest, Gone { first, blocks: before[0], txs: before[1] })
        };
        // Their files are deleted here, which takes seconds. New blocks do not wait for that.
        // What the transactions did can be gone already.
        if self.db.cf_handle(&oldest.effects()).is_some() {
            self.db.drop_cf(&oldest.effects())?;
        }
        if oldest.from == 0 {
            self.history.empty_first_families(&self.db)?;
        } else {
            for name in [oldest.txs(), oldest.lists()] {
                self.db.drop_cf(&name)?;
            }
        }
        self.db.delete_file_in_range_cf(&self.cf(CF_BLOCKS)?, 0u64.to_be_bytes(), gone.first.to_be_bytes())?;
        Ok(Some(gone))
    }

    /// Deletes what the transactions did of the oldest volume that still has that, and gives its first slot. `None` if
    /// only the newest volumes have it.
    fn drop_oldest_effects(&self) -> Result<Option<u64>> {
        let volumes = self.history.volumes.load_full();
        for volume in &volumes[..volumes.len().saturating_sub(WHOLE_VOLUMES)] {
            let name = volume.effects();
            let has_rows = self
                .db
                .cf_handle(&name)
                .is_some_and(|cf| self.db.iterator_cf(&cf, IteratorMode::Start).next().is_some());
            if has_rows {
                self.db.drop_cf(&name)?;
                return Ok(Some(volume.from));
            }
        }
        Ok(None)
    }

    /// Bytes of the files of the oldest volume, and how many of them become free with it: a copy of the store that is
    /// made of hard links keeps the files.
    fn oldest_volume_bytes(&self) -> Result<(u64, u64)> {
        let names = self.history.volumes.load()[0].all();
        let (mut all, mut free) = (0, 0);
        for file in self.db.live_files()? {
            if names.contains(&file.column_family_name) {
                all += file.size as u64;
                if !is_linked(&self.path.join(file.name.trim_start_matches('/'))) {
                    free += file.size as u64;
                }
            }
        }
        Ok((all, free))
    }

    /// Deletes the oldest of the history if less than `wanted` bytes are free. An error says why it is still there.
    fn make_room(&self, wanted: u64) -> Result<Option<Made>> {
        let Some(free) = free_bytes(&self.path).filter(|free| *free < wanted) else {
            return Ok(None);
        };
        if let Some(from) = self.drop_oldest_effects()? {
            return Ok(Some(Made::Effects(from)));
        }
        let gb = |bytes: u64| bytes / 1_000_000_000;
        let (all, with_it) = self.oldest_volume_bytes()?;
        if with_it < all / 2 {
            bail!(
                "{} GB are free, and a copy of the store holds the files of the oldest history: {} GB, of which only {} would become free",
                gb(free), gb(all), gb(with_it)
            );
        }
        match self.drop_oldest_volume()? {
            Some(gone) => Ok(Some(Made::Volume(gone))),
            None => bail!("{} GB are free, and the history is as short as it can be", gb(free)),
        }
    }
}

/// The slot and the place in the block that the key of a row in the list of `addr` has.
fn place_in(addr: &[u8; 32], key: &[u8]) -> Option<(u64, u32)> {
    let rest = key.strip_prefix(addr)?;
    let slot = u64::from_be_bytes(rest.get(..8)?.try_into().ok()?);
    let tx_index = u32::from_be_bytes(rest[8..].try_into().ok()?);
    Some((!slot, !tx_index))
}

/// Keeps `HISTORY_FREE_GB` of the disk free, at the cost of the oldest history. With 0 all of it stays.
pub async fn keep_disk_free(db: Arc<StateDb>, shutdown: Arc<AtomicBool>) {
    let wanted = std::env::var("HISTORY_FREE_GB").ok().and_then(|gb| gb.trim().parse().ok()).unwrap_or(FREE_GB);
    info!(free_gb = wanted, "the oldest history goes when less of the disk is free");
    while !shutdown.load(Ordering::Acquire) {
        tokio::time::sleep(LOOK_EVERY).await;
        let db = Arc::clone(&db);
        let made = tokio::task::spawn_blocking(move || db.make_room(wanted.saturating_mul(1_000_000_000))).await;
        match made.unwrap_or_else(|err| Err(err.into())) {
            Ok(None) => continue,
            Ok(Some(Made::Effects(from))) => info!(
                from,
                "what the transactions of a volume did is gone, because the disk is short of room"
            ),
            Ok(Some(Made::Volume(gone))) => info!(
                first = gone.first,
                blocks = gone.blocks,
                transactions = gone.txs,
                "the oldest history is gone, because the disk is short of room"
            ),
            Err(err) => error!(error = %format!("{err:#}"), "the history cannot make room on the disk"),
        }
        tokio::time::sleep(PAUSE).await;
    }
}

/// What a service may still write to the disk of `path`.
#[cfg(target_os = "linux")]
fn free_bytes(path: &Path) -> Option<u64> {
    use std::os::unix::ffi::OsStrExt;
    let path = std::ffi::CString::new(path.as_os_str().as_bytes()).ok()?;
    let mut stat: libc::statvfs = unsafe { std::mem::zeroed() };
    let is_ok = unsafe { libc::statvfs(path.as_ptr(), &mut stat) } == 0;
    is_ok.then(|| stat.f_bavail as u64 * stat.f_frsize as u64)
}

#[cfg(not(target_os = "linux"))]
fn free_bytes(_path: &Path) -> Option<u64> {
    None
}

#[cfg(unix)]
fn is_linked(path: &Path) -> bool {
    use std::os::unix::fs::MetadataExt;
    std::fs::metadata(path).is_ok_and(|file| file.nlink() > 1)
}

#[cfg(not(unix))]
fn is_linked(_path: &Path) -> bool {
    false
}

/// What `read` makes of all these, in their order: by several threads if they are many, by one for each `part` of them.
fn side_by_side<T: Sync, R: Send>(
    all: &[T],
    part: usize,
    read: impl Fn(&[T]) -> Result<Vec<R>> + Sync,
) -> Result<Vec<R>> {
    let readers = all.len().div_ceil(part).min(MOST_READERS);
    if readers < 2 {
        return read(all);
    }
    std::thread::scope(|scope| {
        let read = &read;
        let readers: Vec<_> =
            all.chunks(all.len().div_ceil(readers)).map(|part| scope.spawn(move || read(part))).collect();
        let mut out = Vec::with_capacity(all.len());
        for reader in readers {
            out.extend(reader.join().unwrap_or_else(|_| Err(anyhow!("a reader of the history panicked")))?);
        }
        Ok(out)
    })
}

#[cfg(test)]
#[path = "history_tests.rs"]
mod tests;
