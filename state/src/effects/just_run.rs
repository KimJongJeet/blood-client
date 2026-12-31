//! What the engine says of a block right after it has run it.
//!
//! On Solana that is what `processed` means: a node has run it itself, and nobody else has confirmed it yet. Later the
//! same is held against the chain, see `judge.rs`. Here a transaction is left out if the engine is not sure of it, if what
//! it says cannot be true, and if it names somebody whom the chain also pays without a transaction, like a validator for
//! his blocks: nobody tells the engine of that, so it is wrong about what he has.

use super::frame::Frame;
use super::window::{names_tokens, paid, whole, NO_DECIMALS};
use super::Effect;
use crate::db::{is_non_mutable_reserved_key, ChainBlock, StateDb};
use crate::exact::{Key, EVERY_SLOT_SYSVARS};
use crate::rpc::transactions::balances_after;
use crate::rpc::units::decimals_of;
use crate::solana::{parse_transaction, ParsedTx};
use crate::types::StoredTx;
use anyhow::Result;
use axum::body::Bytes;
use std::collections::HashMap;

/// A block as the engine tells it.
pub struct JustRun {
    pub slot: u64,
    raw: Bytes,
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

impl JustRun {
    pub(crate) fn new(slot: u64, raw: impl Into<Bytes>) -> Self {
        Self { slot, raw: raw.into() }
    }

    /// The block with those of its transactions that count, in their order. `None` if it is not recorded as a block of the
    /// chain.
    pub(super) fn read(&self, db: &StateDb) -> Result<Option<(ChainBlock, Vec<Ran<'_>>)>> {
        let frame = Frame::read(&self.raw)?;
        let chain = db.chain_block(self.slot)?.filter(|chain| chain.blockhash == frame.blockhash);
        let Some((chain, txs)) = chain.zip(db.txs_in(self.slot)?) else {
            return Ok(None);
        };
        let paid_without = db.exact.runtime.load();
        // A vote account that nobody has set up yet names the system program as its validator, and most transactions name
        // that one as well. The chain never pays it anything.
        let is_paid_without = |key: &Key| {
            paid_without.contains(key) && !EVERY_SLOT_SYSVARS.contains(key) && !is_non_mutable_reserved_key(key)
        };
        let mut told: HashMap<[u8; 64], Effect<'_>> = frame.txs.into_iter().collect();
        let mut ran = Vec::with_capacity(told.len());
        for tx in txs {
            let Some(effect) = told.remove(&tx.signature) else { continue };
            let Some(parsed) = parse_transaction(&tx.raw, db).filter(|parsed| parsed.alt_resolved) else { continue };
            let effect = whole(effect, &parsed, frame.order).filter(|effect| can_be_true(effect, &parsed));
            let Some(mut effect) = effect else { continue };
            if parsed.all_keys.iter().any(is_paid_without) {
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
        Ok(Some((chain, ran)))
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
