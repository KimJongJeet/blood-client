//! How the transactions of the newest blocks ended and what they did, by the word of our own engine.
//!
//! Others tell it one to three minutes after the block. Whoever asks before that hears what the engine has said right
//! after it had run the block, by the same rule as everybody who wants `processed`, see `just_run.rs`. This is only kept in
//! memory: after a start the first ones wait for two others.
//!
//! As soon as one peer tells the same ending, that is two witnesses, see `results.rs` of the store.

use super::just_run::{JustRun, Ran, Said};
use super::{Effect, Effects, TOLD_WITHIN};
use crate::db::{ChainBlock, StateDb};
use crate::exact::Key;
use anyhow::{Context, Result};
use parking_lot::RwLock;
use std::collections::{BTreeMap, HashMap};
use std::ops::RangeInclusive;
use std::sync::Arc;

/// Little work for the packing: it is only kept for a minute or two, and others wait for the thread that does it.
const PACKING: i32 = 1;

#[derive(Default)]
pub struct FirstWords(RwLock<Words>);

#[derive(Default)]
struct Words {
    blocks: BTreeMap<u64, Block>,
    /// What the engine says of these blocks does not count any more. One of them may still be on its way here.
    taken_back: Vec<RangeInclusive<u64>>,
}

struct Block {
    blockhash: Key,
    /// How its transactions ended, in their order.
    endings: Vec<Said>,
    /// What they did, packed. `None` as soon as it is held against the chain: then it is in the store, or not to be told.
    did: Option<Arc<[u8]>>,
}

impl Words {
    /// `judged`: the blocks up to this slot are held against the chain.
    fn put(&mut self, slot: u64, block: Block, judged: u64) {
        if self.taken_back.iter().any(|blocks| blocks.contains(&slot)) {
            return;
        }
        self.blocks.insert(slot, block);
        self.blocks.range_mut(..=judged).for_each(|(_, block)| block.did = None);
        let oldest = slot.saturating_sub(TOLD_WITHIN);
        self.blocks = self.blocks.split_off(&oldest);
        self.taken_back.retain(|blocks| *blocks.end() >= oldest);
    }
}

impl StateDb {
    /// Reads what the engine says of a block that it has just run, and keeps how the transactions ended and what they did.
    pub(crate) fn hear<'a>(&self, block: &'a JustRun) -> Result<Option<(ChainBlock, Vec<Ran<'a>>)>> {
        let Some((chain, ran, endings)) = block.read_all(self)? else {
            return Ok(None);
        };
        let did: Vec<&Effect<'_>> = ran.iter().filter(|ran| ran.knows_decimals()).map(|ran| &ran.effect).collect();
        let did = bincode::serialize(&did).context("failed to encode what the engine says of a block")?;
        let did = zstd::encode_all(did.as_slice(), PACKING).context("failed to pack what the engine says of a block")?;
        let block = Block { blockhash: chain.blockhash, endings, did: Some(did.into()) };
        self.first_words.0.write().put(chain.slot, block, self.judged_slot());
        self.settle_with_engine(chain.slot)?;
        Ok(Some((chain, ran)))
    }

    /// How the transaction at this place of a block ended by the word of the engine: well, or with an error. `None` if the
    /// engine is not sure, or has not told of this block yet.
    pub fn first_word(&self, block: &ChainBlock, place: u32) -> Option<Option<String>> {
        let words = self.first_words.0.read();
        let said = words.blocks.get(&block.slot).filter(|said| said.blockhash == block.blockhash)?;
        let at = said.endings.binary_search_by_key(&place, |said| said.place).ok()?;
        Some(&said.endings[at]).filter(|said| said.is_sure).map(|said| said.err.as_deref().map(str::to_string))
    }

    pub(crate) fn has_first_word(&self, slot: u64) -> bool {
        self.first_words.0.read().blocks.contains_key(&slot)
    }

    /// How the transactions of a block ended by the word of the engine, by their places. Those are in it as well of which it
    /// is not sure: this only counts together with a peer that tells the same.
    pub(crate) fn engine_endings(&self, slot: u64, blockhash: &Key) -> HashMap<u32, Option<String>> {
        let words = self.first_words.0.read();
        let said = words.blocks.get(&slot).filter(|said| said.blockhash == *blockhash);
        let endings = said.into_iter().flat_map(|said| &said.endings);
        endings.map(|said| (said.place, said.err.as_deref().map(str::to_string))).collect()
    }

    /// The engine has told that the transactions of a block ended like this.
    #[cfg(test)]
    pub(crate) fn engine_says(&self, slot: u64, endings: &[(u32, Option<&str>)]) {
        let blockhash = self.chain_block(slot).unwrap().unwrap().blockhash;
        let said = |(place, err): &(u32, Option<&str>)| Said { place: *place, is_sure: true, err: err.map(Box::from) };
        let block = Block { blockhash, endings: endings.iter().map(said).collect(), did: None };
        self.first_words.0.write().put(slot, block, 0);
        self.settle_with_engine(slot).unwrap();
    }

    /// What the transactions of a block did by the word of the engine, until that is held against the chain. `None` if it
    /// has not told of the block, or if nobody may believe it at the moment.
    pub fn first_effects(&self, block: &ChainBlock) -> Result<Option<Effects>> {
        let did = {
            let words = self.first_words.0.read();
            let said = words.blocks.get(&block.slot).filter(|said| said.blockhash == block.blockhash);
            said.and_then(|said| said.did.clone())
        };
        let Some(did) = did.filter(|_| !self.is_engine_wrong()) else {
            return Ok(None);
        };
        let body = zstd::decode_all(&did[..]).context("failed to unpack what the engine says of a block")?;
        Ok(Some(Effects { window: None, counts: None, body }))
    }

    /// The engine says that it was wrong about these blocks.
    pub(super) fn take_back(&self, blocks: RangeInclusive<u64>) {
        let mut words = self.first_words.0.write();
        words.blocks.retain(|slot, _| !blocks.contains(slot));
        words.taken_back.push(blocks);
    }
}
