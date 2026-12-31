//! What the recorded transactions did: what their accounts had before and afterwards, whom their programs called, and
//! what was logged.
//!
//! A block says nothing of that, and no peer tells it. Our own engine runs every transaction and hands out what it saw,
//! block after block. But an engine can be wrong. So a block waits until the next layer of the exact accounts is there,
//! and then everything between the two exact slots is held against the chain, see `judge.rs`. What does not fit is not
//! told. What the chain can vouch for are the balances and the result. The units, the log, the calls and what was returned
//! are the engine's word, of a transaction whose balances are right. Whoever does not want to wait gets all of it by its
//! word at once, see `just_run.rs` and `first_word.rs`.
//!
//! Every block has one row, in a family of its own for each volume of the history. It goes with the volume at the latest,
//! and earlier if the disk gets full, see `history.rs`.

use super::history::Volume;
use super::{Picture, StateDb};
use crate::exact::Key;
use crate::types::{decode_stored_tx, decode_signature, StoredTx, SPL_TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID};
use anyhow::{ensure, Context, Result};
use rocksdb::{BoundColumnFamily, FlushOptions, WriteOptions};
use serde::{Deserialize, Serialize};
use std::sync::atomic::Ordering;
use std::sync::Arc;
use std::time::Instant;

#[path = "effects/frame.rs"]
mod frame;
#[path = "effects/first_word.rs"]
mod first_word;
#[path = "effects/judge.rs"]
mod judge;
#[path = "effects/just_run.rs"]
mod just_run;
#[path = "effects/listen.rs"]
mod listen;
#[path = "effects/window.rs"]
mod window;
pub use first_word::FirstWords;
pub use just_run::JustRun;
pub(crate) use just_run::Ran;
pub use listen::keep_effects_known;
pub(crate) use window::is_same;
#[cfg(test)]
pub(crate) use window::tests;

/// Nobody tells what the transactions of a block did if it is so many slots old and it is not known yet.
pub(crate) const TOLD_WITHIN: u64 = 2_000;

const ROW_VERSION: u8 = 1;
/// How much work goes into making the rows small. They are written once and stay for days.
const PACKING: i32 = 6;

/// What a transaction did. All indexes are those of Solana: the keys of the transaction itself, then all that it may
/// write out of its lookup tables, then all the others out of them.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Effect<'a> {
    /// Its place in the block.
    pub place: u32,
    /// Why it failed, in the JSON of Solana. `None` if it ended well.
    pub err: Option<&'a str>,
    pub units: u64,
    pub fee: u64,
    /// The lamports that each of its accounts had.
    pub before: Vec<u64>,
    /// The accounts that have another sum now, and that sum.
    pub after: Vec<(u8, u64)>,
    pub purses: Vec<Purse>,
    /// The instructions that its programs called, or `None` if it was over before a program ran.
    #[serde(borrow)]
    pub calls: Option<Vec<Call<'a>>>,
    /// The program that returned something at the end, and what.
    pub returned: Option<(Key, &'a [u8])>,
    pub log: Option<Vec<&'a [u8]>>,
}

/// One of its token accounts. One that has another owner or another mint now is there twice.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct Purse {
    pub account: u8,
    flags: u8,
    pub decimals: u8,
    pub mint: Key,
    pub owner: Key,
    before: u64,
    after: u64,
}

/// An instruction that a program has called.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Call<'a> {
    /// The instruction of the transaction that it belongs to.
    pub outer: u8,
    /// How deep it stands: 2 if an instruction of the transaction has called it.
    pub height: u8,
    pub program: u8,
    pub accounts: &'a [u8],
    pub data: &'a [u8],
}

impl Purse {
    const HAD: u8 = 1;
    const HAS: u8 = 2;
    const NEWER: u8 = 4;

    /// How much was in it, if it was a token account before the transaction.
    pub fn had(&self) -> Option<u64> {
        (self.flags & Self::HAD != 0).then_some(self.before)
    }

    /// How much is in it, if it is one afterwards.
    pub fn has(&self) -> Option<u64> {
        (self.flags & Self::HAS != 0).then_some(self.after)
    }

    pub fn program(&self) -> Key {
        if self.flags & Self::NEWER != 0 { TOKEN_2022_PROGRAM_ID } else { SPL_TOKEN_PROGRAM_ID }
    }
}

#[derive(Serialize, Deserialize)]
struct Row<'a> {
    version: u8,
    blockhash: Key,
    window: (u64, u64),
    counts: Vec<bool>,
    body: &'a [u8],
}

/// What the transactions of one block did.
pub struct Effects {
    /// The two exact slots between which everything fits. `None` as long as only our engine says it.
    pub window: Option<(u64, u64)>,
    /// Which ones count, or `None` if all do.
    counts: Option<Vec<bool>>,
    body: Vec<u8>,
}

impl Effects {
    /// Those that count, in the order of the block.
    pub fn read(&self) -> Result<Vec<Effect<'_>>> {
        let all: Vec<Effect<'_>> = bincode::deserialize(&self.body).context("failed to decode what a block did")?;
        let Some(counts) = &self.counts else {
            return Ok(all);
        };
        Ok(all.into_iter().zip(counts).filter(|(_, counts)| **counts).map(|(effect, _)| effect).collect())
    }
}

/// A block on its way into the store.
struct Judged {
    slot: u64,
    blockhash: Key,
    counts: Vec<bool>,
    /// Packed already.
    body: Vec<u8>,
}

/// The last blocks that were held against the chain, for `/state/health`.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LastWindow {
    /// The blocks after this slot, up to that one. Both are 0 if nothing was judged since the process started.
    pub from: u64,
    pub to: u64,
    pub transactions: u64,
    /// So many of them have balances now.
    pub told: u64,
    /// Since the verdict, or since the process started.
    pub age_seconds: f64,
    #[serde(skip)]
    at: Instant,
}

impl Default for LastWindow {
    fn default() -> Self {
        Self { from: 0, to: 0, transactions: 0, told: 0, age_seconds: 0.0, at: Instant::now() }
    }
}

impl StateDb {
    pub fn last_window(&self) -> LastWindow {
        let last = self.last_window.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).clone();
        LastWindow { age_seconds: last.at.elapsed().as_secs_f64(), ..last }
    }

    fn note_window(&self, from: u64, to: u64, transactions: usize, told: usize) {
        let [transactions, told] = [transactions, told].map(|n| n as u64);
        *self.last_window.lock().unwrap_or_else(|poisoned| poisoned.into_inner()) =
            LastWindow { from, to, transactions, told, ..LastWindow::default() };
    }

    /// What the transactions of a block did, if that was told and held against the chain.
    pub fn effects(&self, slot: u64) -> Result<Option<Effects>> {
        let Some(cf) = self.effects_family(slot) else {
            return Ok(None);
        };
        let Some(raw) = self.db.get_pinned_cf(&cf, slot.to_be_bytes())? else {
            return Ok(None);
        };
        let row: Row<'_> = bincode::deserialize(&raw).context("failed to decode the effects of a block")?;
        ensure!(row.version == ROW_VERSION, "effects of slot {slot} in version {}", row.version);
        let block = self.chain_block(slot)?;
        if block.is_none_or(|block| block.blockhash != row.blockhash) {
            return Ok(None);
        }
        let body = zstd::decode_all(row.body).context("failed to unpack the effects of a block")?;
        Ok(Some(Effects { window: Some(row.window), counts: Some(row.counts), body }))
    }

    fn effects_family(&self, slot: u64) -> Option<Arc<BoundColumnFamily<'_>>> {
        let name = self.volume_of(slot).map(|volume| Volume::effects(&volume))?;
        self.db.cf_handle(&name)
    }

    /// Without the log for a crash: these rows are large, and the answers are right without them.
    fn put_effects(&self, window: (u64, u64), blocks: &[Judged]) -> Result<()> {
        let mut options = WriteOptions::default();
        options.disable_wal(true);
        for block in blocks {
            let Some(cf) = self.effects_family(block.slot) else { continue };
            let row = Row {
                version: ROW_VERSION,
                blockhash: block.blockhash,
                window,
                counts: block.counts.clone(),
                body: &block.body,
            };
            let raw = bincode::serialize(&row).context("failed to encode the effects of a block")?;
            self.db.put_cf_opt(&cf, block.slot.to_be_bytes(), raw, &options)?;
        }
        let volume = |block: Option<&Judged>| block.and_then(|block| self.volume_of(block.slot));
        let (first, last) = (volume(blocks.first()), volume(blocks.last()));
        if first != last {
            // Nothing else would bring the last rows of a volume that is over to the disk.
            let mut in_background = FlushOptions::default();
            in_background.set_wait(false);
            if let Some(cf) = first.and_then(|volume| self.db.cf_handle(&volume.effects())) {
                self.db.flush_cf_opt(&cf, &in_background)?;
            }
        }
        Ok(())
    }

    /// What the transactions of the blocks up to this slot did is in the store, or nobody will tell it any more.
    pub fn judged_slot(&self) -> u64 {
        self.judged.load(Ordering::Acquire)
    }

    pub(crate) fn set_judged(&self, slot: u64) {
        self.judged.fetch_max(slot, Ordering::AcqRel);
    }

    /// Whether nobody may believe the engine at the moment what is in an account, however sure it is of it: a second run
    /// from a snapshot of the chain has come to other accounts, or there was none since it began anew.
    pub fn is_engine_wrong(&self) -> bool {
        self.engine_wrong.load(Ordering::Acquire)
    }

    pub(crate) fn set_engine_wrong(&self, is_wrong: bool) {
        self.engine_wrong.store(is_wrong, Ordering::Release);
    }

    /// The stored transactions of a block in their order, with their results as far as those are known. `None` if one is
    /// missing.
    pub fn txs_with_results(&self, slot: u64) -> Result<Option<Vec<StoredTx>>> {
        let Some(mut txs) = self.txs_in(slot)? else {
            return Ok(None);
        };
        let mut results = self.results();
        for tx in &mut txs {
            results.complete(tx)?;
        }
        Ok(Some(txs))
    }

    /// The stored transactions of a block in their order. `None` if one is missing: its row can name another block, which
    /// the chain has left behind.
    fn txs_in(&self, slot: u64) -> Result<Option<Vec<StoredTx>>> {
        let Some(block) = self.get_block(slot)? else {
            return Ok(None);
        };
        let signatures: Vec<[u8; 64]> = block.signatures.iter().filter_map(|text| decode_signature(text)).collect();
        let mut txs = Vec::with_capacity(signatures.len());
        for raw in self.tx_rows(&signatures)?.into_iter().flatten() {
            let tx = decode_stored_tx(&raw).context("failed to decode StoredTx")?;
            if tx.slot == slot {
                txs.push(tx);
            }
        }
        txs.sort_by_key(|tx| tx.tx_index);
        Ok((txs.len() == block.signatures.len()).then_some(txs))
    }

    /// The store at the newest exact slot, if that is after `slot` and all its rows are written.
    fn settled_picture(&self, slot: u64) -> Option<Picture<'_>> {
        let epoch = self.exact_epoch();
        let picture = self.picture_as_it_is();
        let is_one = epoch % 2 == 0 && picture.is_written() && self.exact_epoch() == epoch;
        (is_one && picture.slot > slot).then_some(picture)
    }
}
