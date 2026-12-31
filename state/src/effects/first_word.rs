//! How the transactions of the newest blocks ended, by the word of our own engine.
//!
//! Two others tell it one to three minutes after the block. Whoever asks before that hears what the engine has said right
//! after it had run the block, by the same rule as everybody who wants `processed`, see `just_run.rs`. This is only kept in
//! memory: after a start the first ones wait for the two others.

use super::just_run::{JustRun, Ran};
use super::TOLD_WITHIN;
use crate::db::{ChainBlock, StateDb};
use crate::exact::Key;
use anyhow::Result;
use parking_lot::RwLock;
use std::collections::BTreeMap;
use std::ops::RangeInclusive;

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
    /// The places of the transactions in the block, in their order, and what went wrong.
    endings: Vec<(u32, Option<Box<str>>)>,
}

impl Words {
    fn put(&mut self, slot: u64, block: Block) {
        if self.taken_back.iter().any(|blocks| blocks.contains(&slot)) {
            return;
        }
        self.blocks.insert(slot, block);
        let oldest = slot.saturating_sub(TOLD_WITHIN);
        self.blocks = self.blocks.split_off(&oldest);
        self.taken_back.retain(|blocks| *blocks.end() >= oldest);
    }
}

impl StateDb {
    /// Reads what the engine says of a block that it has just run, and keeps how the transactions ended.
    pub(crate) fn hear<'a>(&self, block: &'a JustRun) -> Result<Option<(ChainBlock, Vec<Ran<'a>>)>> {
        let heard = block.read(self)?;
        if let Some((chain, ran)) = &heard {
            let ending = |ran: &Ran<'_>| (ran.effect.place, ran.effect.err.map(Box::from));
            let block = Block { blockhash: chain.blockhash, endings: ran.iter().map(ending).collect() };
            self.first_words.0.write().put(chain.slot, block);
        }
        Ok(heard)
    }

    /// How the transaction at this place of a block ended by the word of the engine: well, or with an error. `None` if the
    /// engine is not sure, or has not told of this block yet.
    pub fn first_word(&self, block: &ChainBlock, place: u32) -> Option<Option<String>> {
        let words = self.first_words.0.read();
        let said = words.blocks.get(&block.slot).filter(|said| said.blockhash == block.blockhash)?;
        let at = said.endings.binary_search_by_key(&place, |(place, _)| *place).ok()?;
        Some(said.endings[at].1.as_deref().map(str::to_string))
    }

    /// The engine says that it was wrong about these blocks.
    pub(super) fn take_back(&self, blocks: RangeInclusive<u64>) {
        let mut words = self.first_words.0.write();
        words.blocks.retain(|slot, _| !blocks.contains(slot));
        words.taken_back.push(blocks);
    }
}
