//! Tells the streams, and those who have subscribed to logs, what became of the transactions.
//!
//! A validator tells it together with the block. Here a result counts when two others have told the same, and what a
//! transaction did when it fits the chain, see `results.rs` and `effects.rs`. Both come with the next snapshot layer, so
//! the blocks go out one to three minutes late. A transaction whose result nobody tells is left out: it must not look as
//! if it had gone well.

use super::block::{Outcome, StreamBlock, StreamTx};
use super::geyser::storage;
use crate::db::effects::{Call, Effect, Effects, Purse, TOLD_WITHIN};
use crate::db::fastload::lower_priority;
use crate::db::{error_in_bincode, ChainBlock, StateDb};
use crate::events::SubscriptionHub;
use crate::rpc::transactions::{balances_after, effect_of, loaded_addresses};
use crate::rpc::units::Units;
use crate::rpc::FINALIZED_SLOT_LAG;
use crate::solana::{parse_transaction, ParsedTx};
use crate::types::{encode_pubkey, StoredTx};
use anyhow::Result;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tracing::warn;

const LOOK_EVERY: Duration = Duration::from_millis(500);
/// The results of a hundred blocks and more come at once. Then the next block waits until every client has taken this one,
/// but no longer than this, so that they still go out faster than new ones come in.
const MOST_FOR_A_BLOCK: Duration = Duration::from_millis(150);
const PART_OF_A_BLOCK: Duration = Duration::from_millis(5);

/// Runs until `stop`.
pub fn keep_results_told(db: &StateDb, hub: &SubscriptionHub, stop: &AtomicBool) {
    lower_priority();
    let mut told = 0;
    while !stop.load(Ordering::Acquire) {
        std::thread::sleep(LOOK_EVERY);
        if let Err(err) = tell_new_ones(db, hub, stop, &mut told) {
            warn!(error = format!("{err:#}"), after = told, "nobody hears what became of a block");
        }
    }
}

/// Tells of the blocks behind `told`. While nobody wants to hear of them, they only count as told.
pub(super) fn tell_new_ones(db: &StateDb, hub: &SubscriptionHub, stop: &AtomicBool, told: &mut u64) -> Result<()> {
    let newest = db.indexed_slot();
    // What nobody has judged by then stays unknown.
    let judged = db.judged_slot().max(newest.saturating_sub(TOLD_WITHIN));
    let known = db.settled_slot()?.min(judged).min(newest.saturating_sub(FINALIZED_SLOT_LAG));
    let is_wanted = || hub.wants_results() || hub.wants_logs();
    if *told > 0 && is_wanted() {
        for block in db.chain_blocks(*told + 1, known, usize::MAX)? {
            if stop.load(Ordering::Acquire) || !is_wanted() {
                break;
            }
            *told = block.slot;
            let Some(block) = with_results(db, &block)? else { continue };
            let taken = Arc::clone(&block.taken);
            hub.publish_logs(&block);
            hub.publish_results(block);
            let since = Instant::now();
            while Arc::strong_count(&taken) > 1 && since.elapsed() < MOST_FOR_A_BLOCK {
                std::thread::sleep(PART_OF_A_BLOCK);
            }
        }
    }
    *told = known.max(*told);
    Ok(())
}

/// A block with those of its transactions whose results are known. `None` if it is not whole in the store.
pub(super) fn with_results(db: &StateDb, block: &ChainBlock) -> Result<Option<StreamBlock>> {
    let Some(rows) = db.txs_with_results(block.slot)? else {
        return Ok(None);
    };
    let effects = db.effects(block.slot)?;
    let effects = effects.as_ref().map(Effects::read).transpose()?.unwrap_or_default();
    let mut txs = Vec::with_capacity(rows.len());
    for tx in rows {
        let Some(parsed) = parse_transaction(&tx.raw, db) else { continue };
        let Some(outcome) = outcome(&tx, &parsed, effect_of(&tx, &effects)) else { continue };
        let (keys, _, _) = db.collect_all_indexed_keys_for_parsed_tx(&parsed);
        txs.push(StreamTx::new(tx.signature, tx.tx_index, false, keys, tx.raw).with(outcome));
    }
    Ok(Some(StreamBlock {
        slot: block.slot,
        parent_slot: block.parent_slot,
        blockhash: block.blockhash,
        parent_blockhash: None,
        block_time: block.block_time,
        block_height: None,
        tx_count: block.tx_count,
        txs: Some(txs),
        taken: Arc::default(),
    }))
}

/// What became of a transaction, if that is known.
fn outcome(tx: &StoredTx, parsed: &ParsedTx, effect: Option<&Effect<'_>>) -> Option<Outcome> {
    if !tx.exec_verified {
        return None;
    }
    let err = match &tx.err {
        Some(err) => Some(error_in_bincode(err)?),
        None => None,
    };
    let mut meta = storage::TransactionStatusMeta {
        err: err.clone().map(|err| storage::TransactionError { err }),
        fee: tx.fee,
        inner_instructions_none: true,
        log_messages_none: true,
        return_data_none: true,
        ..Default::default()
    };
    // Without all of its lookup tables nobody can say whose balances these are.
    if parsed.alt_resolved {
        let (writable, readonly) = loaded_addresses(parsed);
        meta.loaded_writable_addresses = writable.iter().map(|key| key.to_vec()).collect();
        meta.loaded_readonly_addresses = readonly.iter().map(|key| key.to_vec()).collect();
        if let Some(effect) = effect {
            add_effect(&mut meta, effect);
        }
    }
    Some(Outcome { err, err_json: tx.err.clone(), meta })
}

fn add_effect(meta: &mut storage::TransactionStatusMeta, effect: &Effect<'_>) {
    meta.pre_balances = effect.before.clone();
    meta.post_balances = balances_after(effect);
    meta.pre_token_balances = token_balances(effect, Purse::had);
    meta.post_token_balances = token_balances(effect, Purse::has);
    meta.compute_units_consumed = Some(effect.units);
    if let Some(calls) = &effect.calls {
        meta.inner_instructions = inner_instructions(calls);
        meta.inner_instructions_none = false;
    }
    if let Some(log) = &effect.log {
        meta.log_messages = log.iter().map(|line| String::from_utf8_lossy(line).into_owned()).collect();
        meta.log_messages_none = false;
    }
    if let Some((program, data)) = effect.returned {
        meta.return_data = Some(storage::ReturnData { program_id: program.to_vec(), data: data.to_vec() });
        meta.return_data_none = false;
    }
}

fn token_balances(effect: &Effect<'_>, amount: fn(&Purse) -> Option<u64>) -> Vec<storage::TokenBalance> {
    let balance = |purse: &Purse| {
        let amount = amount(purse)?;
        let units = Units::plain(purse.decimals);
        let ui_token_amount = storage::UiTokenAmount {
            ui_amount: units.json(amount)["uiAmount"].as_f64().unwrap_or_default(),
            decimals: purse.decimals.into(),
            amount: amount.to_string(),
            ui_amount_string: units.text(amount),
        };
        Some(storage::TokenBalance {
            account_index: purse.account.into(),
            mint: encode_pubkey(&purse.mint),
            ui_token_amount: Some(ui_token_amount),
            owner: encode_pubkey(&purse.owner),
            program_id: encode_pubkey(&purse.program()),
        })
    };
    effect.purses.iter().filter_map(balance).collect()
}

fn inner_instructions(calls: &[Call<'_>]) -> Vec<storage::InnerInstructions> {
    let of_one = |calls: &[Call<'_>]| storage::InnerInstructions {
        index: calls[0].outer.into(),
        instructions: calls
            .iter()
            .map(|call| storage::InnerInstruction {
                program_id_index: call.program.into(),
                accounts: call.accounts.to_vec(),
                data: call.data.to_vec(),
                stack_height: Some(call.height.into()),
            })
            .collect(),
    };
    calls.chunk_by(|one, next| one.outer == next.outer).map(of_one).collect()
}
