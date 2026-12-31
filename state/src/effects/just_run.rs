//! What the engine says of a block right after it has run it.
//!
//! On Solana that is what `processed` means: a node has run it itself, and nobody else has confirmed it yet. Later the
//! same is held against the chain, see `judge.rs`. Here a transaction is left out if the engine is not sure of it, if what
//! it says cannot be true, and if it names somebody whom the chain also pays without a transaction, like a validator for
//! his blocks: nobody tells the engine of that, so it is wrong about what he has.
//!
//! A vote account is written in every block, but only its votes. What it has changes when an epoch begins: then it pays for
//! its place and gets its share of the rewards. So whoever only names one is told, see `Paid`.

use super::frame::Frame;
use super::window::{names_tokens, paid, whole, NO_DECIMALS};
use super::Effect;
use crate::db::{is_non_mutable_reserved_key, ChainBlock, StateDb, VOTE_PROGRAM_ID};
use crate::exact::{Key, EVERY_SLOT_SYSVARS, SLOTS_PER_EPOCH};
use crate::rpc::transactions::balances_after;
use crate::rpc::units::decimals_of;
use crate::solana::{parse_transaction, ParsedTx};
use crate::types::{decode_base58_32, StoredTx};
use anyhow::Result;
use axum::body::Bytes;
use std::collections::{HashMap, HashSet};
use std::sync::Arc;

/// With this feature a vote account gets the part of its validator's fees that goes to those who stake with him, and that
/// in each of his blocks (SIMD-0123).
const BLOCK_REVENUE_SHARING: Key = decode_base58_32("BSJU9mabq6RAZb9cYsunqts1LfZ4Fp9GDAZxFWwevumX");

/// A block as the engine tells it.
pub struct JustRun {
    pub slot: u64,
    raw: Bytes,
}

/// How a transaction ended by the word of the engine.
pub(super) struct Said {
    /// Its place in the block.
    pub place: u32,
    /// Whether the engine cannot be wrong about what its accounts had. If it can, others have to tell the same first.
    pub is_sure: bool,
    /// What went wrong.
    pub err: Option<Box<str>>,
}

/// One of its transactions, and what it did.
pub(crate) struct Ran<'a> {
    pub tx: StoredTx,
    pub parsed: ParsedTx,
    pub effect: Effect<'a>,
}

impl Ran<'_> {
    /// Whether it can be told how much of each coin it moved.
    pub fn knows_decimals(&self) -> bool {
        self.effect.purses.iter().all(|purse| purse.decimals != NO_DECIMALS)
    }
}

/// The first block of an epoch takes the ticket out of the vote accounts and gives them their rewards, and no other block
/// does.
pub(super) fn is_other_epoch(exact: u64, slot: u64) -> bool {
    exact / SLOTS_PER_EPOCH != slot / SLOTS_PER_EPOCH
}

/// Whom the chain pays without a transaction.
struct Paid<'a> {
    db: &'a StateDb,
    written: Arc<HashSet<Key>>,
    payees: Arc<HashSet<Key>>,
    /// Whether vote accounts can have been paid behind the exact slot.
    also_votes: bool,
    /// What the vote accounts had at the exact slot, `None` for all that are something else.
    votes: HashMap<Key, Option<u64>>,
}

impl<'a> Paid<'a> {
    fn new(db: &'a StateDb, slot: u64) -> Result<Self> {
        let is_shared = db.get_account(&BLOCK_REVENUE_SHARING)?.is_some_and(|row| row.data.first() == Some(&1));
        Ok(Self {
            db,
            written: db.exact.runtime.load_full(),
            payees: db.exact.payees.load_full(),
            also_votes: is_shared || is_other_epoch(db.exact_slot(), slot),
            votes: HashMap::new(),
        })
    }

    /// Whether the engine can be wrong about what this account had, which it says is `sum`.
    fn is_in_doubt(&mut self, key: &Key, sum: u64) -> Result<bool> {
        // A vote account that nobody has set up yet names the system program as its validator, and most transactions name
        // that one as well. The chain never pays it anything.
        if !self.written.contains(key) || EVERY_SLOT_SYSVARS.contains(key) || is_non_mutable_reserved_key(key) {
            return Ok(false);
        }
        if self.also_votes || self.payees.contains(key) {
            return Ok(true);
        }
        if !self.votes.contains_key(key) {
            let row = self.db.get_account(key)?.filter(|row| row.owner == VOTE_PROGRAM_ID);
            self.votes.insert(*key, row.map(|row| row.lamports));
        }
        Ok(self.votes[key] != Some(sum))
    }
}

impl JustRun {
    pub(crate) fn new(slot: u64, raw: impl Into<Bytes>) -> Self {
        Self { slot, raw: raw.into() }
    }

    /// Only those of its transactions that count.
    #[cfg(test)]
    pub(super) fn read(&self, db: &StateDb) -> Result<Option<(ChainBlock, Vec<Ran<'_>>)>> {
        Ok(self.read_all(db)?.map(|(chain, ran, _)| (chain, ran)))
    }

    /// The block with those of its transactions that count, and how all ended of which the engine says something that can be
    /// true, both in their order. `None` if it is not recorded as a block of the chain.
    pub(super) fn read_all(&self, db: &StateDb) -> Result<Option<(ChainBlock, Vec<Ran<'_>>, Vec<Said>)>> {
        let frame = Frame::read(&self.raw)?;
        let chain = db.chain_block(self.slot)?.filter(|chain| chain.blockhash == frame.blockhash);
        let Some((chain, txs)) = chain.zip(db.txs_in(self.slot)?) else {
            return Ok(None);
        };
        let mut paid = Paid::new(db, self.slot)?;
        let mut told: HashMap<[u8; 64], Effect<'_>> = frame.txs.into_iter().collect();
        let (mut ran, mut said) = (Vec::with_capacity(told.len()), Vec::with_capacity(told.len()));
        for tx in txs {
            let Some(effect) = told.remove(&tx.signature) else { continue };
            let Some(parsed) = parse_transaction(&tx.raw, db).filter(|parsed| parsed.alt_resolved) else { continue };
            let effect = whole(effect, &parsed, frame.order).filter(|effect| can_be_true(effect, &parsed));
            let Some(mut effect) = effect else { continue };
            let mut in_doubt = false;
            for (key, sum) in parsed.all_keys.iter().zip(&effect.before) {
                in_doubt = in_doubt || paid.is_in_doubt(key, *sum)?;
            }
            said.push(Said { place: tx.tx_index, is_sure: !in_doubt, err: effect.err.map(Box::from) });
            if in_doubt {
                continue;
            }
            effect.place = tx.tx_index;
            if !names_tokens(&parsed) {
                effect.purses.clear();
            }
            for purse in effect.purses.iter_mut().filter(|purse| purse.decimals == NO_DECIMALS) {
                let mint = db.get_account(&purse.mint)?;
                purse.decimals = mint.as_ref().and_then(decimals_of).unwrap_or(NO_DECIMALS);
            }
            ran.push(Ran { tx, parsed, effect });
        }
        Ok(Some((chain, ran, said)))
    }
}

/// Whether a transaction has taken just its fee and, if it has failed, changed nothing else.
fn can_be_true(effect: &Effect<'_>, parsed: &ParsedTx) -> bool {
    let fee = paid(parsed, effect.err);
    let sum = |sums: &[u64]| sums.iter().map(|sum| u128::from(*sum)).sum::<u128>();
    let only_pays = effect.after.iter().all(|(account, _)| *account == 0)
        && effect.purses.iter().all(|purse| purse.had() == purse.has());
    effect.fee == fee
        && sum(&effect.before) == sum(&balances_after(effect)) + u128::from(fee)
        && (effect.err.is_none() || only_pays)
}
