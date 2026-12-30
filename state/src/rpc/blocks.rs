//! What is known of the recorded blocks: one of them, ranges of them, and what they add up to.
//!
//! A slot without a block was passed over by the chain, or its block is missing here, and the two are never
//! mixed up: only a slot that the next block has passed over is called skipped. An answer that lists or counts
//! blocks is refused if one may be missing among them, because whoever reads it takes what is not there for
//! skipped, and whoever looks for payments would never learn of those in it.

use super::{
    encode_pubkey, err_outcome, err_outcome_with_data, format_stored_tx_as_block_accounts,
    format_stored_tx_as_block_full, ok_outcome, param_arr_get, parse_commitment_from_value,
    validate_optional_config_arg, CommitmentLevel, DispatchOutcome, RpcEngine, ERR_INTERNAL_ERROR,
    ERR_INVALID_PARAMS, ERR_SERVER_ERROR, MAX_GET_BLOCKS_RANGE, RPC_API_VERSION,
};
use crate::db::{ChainBlock, SlotState, StateDb};
use crate::schedule::ScheduleManager;
use crate::types::{decode_pubkey, decode_signature};
use anyhow::{anyhow, Context};
use serde_json::{json, Map, Value};
use std::collections::HashMap;
use std::sync::{Arc, Mutex};

pub(super) const ERR_BLOCK_CLEANED_UP: i64 = -32001;
pub(super) const ERR_BLOCK_NOT_AVAILABLE: i64 = -32004;
pub(super) const ERR_SLOT_SKIPPED: i64 = -32007;

/// When the first bank of mainnet was made. Solana gives it as the time of slot 0.
const GENESIS_TIME: i64 = 1_584_368_940;

/// The blockhash that stands for a parent whose block is not here.
const NO_BLOCKHASH: [u8; 32] = [0; 32];

/// Most samples of `getRecentPerformanceSamples`, one for each minute.
const SAMPLES_MAX: usize = 720;
const SAMPLE_SECS: i64 = 60;

/// So many slots are read at a time on the way back through the minutes.
const SAMPLE_SLOTS: u64 = 16_384;

/// Why a call is not answered, in the numbers and words of Solana.
#[derive(Debug)]
struct Refusal {
    code: i64,
    message: String,
    data: Option<Value>,
}

impl Refusal {
    fn new(code: i64, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
            data: None,
        }
    }

    fn params(message: impl Into<String>) -> Self {
        Self::new(ERR_INVALID_PARAMS, message)
    }

    fn not_available(slot: u64) -> Self {
        Self::new(
            ERR_BLOCK_NOT_AVAILABLE,
            format!("Block not available for slot {slot}"),
        )
    }

    /// The slots from `first` to `last` are a hole in the recorded blocks.
    fn hole(first: u64, last: u64) -> Self {
        Self {
            data: Some(json!({ "firstMissingSlot": first, "lastMissingSlot": last })),
            ..Self::not_available(first)
        }
    }

    /// Why there is no block at `slot`.
    fn no_block(db: &StateDb, slot: u64) -> Self {
        match db.slot_state(slot) {
            Ok(SlotState::Skipped) => Self::new(
                ERR_SLOT_SKIPPED,
                format!("Slot {slot} was skipped, or missing due to ledger jump to recent snapshot"),
            ),
            Ok(SlotState::Before) => Self::new(
                ERR_BLOCK_CLEANED_UP,
                format!(
                    "Block {slot} cleaned up, does not exist on node. First available block: {}",
                    db.first_recorded_slot().unwrap_or(0)
                ),
            ),
            Ok(_) => Self::not_available(slot),
            Err(err) => err.into(),
        }
    }

    fn outcome(self, id: Value) -> DispatchOutcome {
        match self.data {
            Some(data) => {
                err_outcome_with_data(id, self.code, &self.message, data, "blood-state")
            }
            None => err_outcome(id, self.code, &self.message, "blood-state"),
        }
    }
}

impl From<anyhow::Error> for Refusal {
    fn from(err: anyhow::Error) -> Self {
        Self::new(ERR_INTERNAL_ERROR, format!("state db error: {err}"))
    }
}

fn slot_param(params: &Value, index: usize, message: &str) -> Result<u64, Refusal> {
    param_arr_get(params, index)
        .and_then(Value::as_u64)
        .ok_or_else(|| Refusal::params(message))
}

/// The commitment in the config at `index` of the parameters.
fn commitment_param(params: &Value, index: usize) -> Result<CommitmentLevel, Refusal> {
    validate_optional_config_arg(params, index).map_err(Refusal::params)?;
    parse_commitment_from_value(param_arr_get(params, index)).map_err(Refusal::params)
}

fn no_params(params: &Value, method: &str) -> Result<(), Refusal> {
    match params {
        Value::Null => Ok(()),
        Value::Array(list) if list.is_empty() => Ok(()),
        _ => Err(Refusal::params(format!("{method} does not accept parameters"))),
    }
}

/// How much of a block a call wants.
#[derive(Debug, Clone)]
struct BlockForm {
    commitment: CommitmentLevel,
    details: String,
    encoding: String,
}

impl BlockForm {
    fn read(params: &Value) -> Result<Self, Refusal> {
        let commitment = commitment_param(params, 1)?;
        let option = |name: &str, default: &str, known: &[&str]| -> Result<String, Refusal> {
            match param_arr_get(params, 1).and_then(|config| config.get(name)) {
                None | Some(Value::Null) => Ok(default.to_string()),
                Some(Value::String(value)) if known.contains(&value.as_str()) => Ok(value.clone()),
                Some(Value::String(_)) => {
                    Err(Refusal::params(format!("Unsupported {name} option")))
                }
                Some(_) => Err(Refusal::params(format!("{name} must be a string"))),
            }
        };
        Ok(Self {
            commitment,
            details: option(
                "transactionDetails",
                "full",
                &["full", "signatures", "accounts", "none"],
            )?,
            encoding: option(
                "encoding",
                "json",
                &["json", "jsonParsed", "base64", "base58", "base64+zstd"],
            )?,
        })
    }

    /// The block of `slot`. Rewards are not recorded, so they are left out like in an answer without them.
    fn answer(&self, db: &StateDb, slot: u64) -> Result<Value, Refusal> {
        let Some(chain) = db.chain_block(slot)? else {
            return Err(Refusal::no_block(db, slot));
        };
        let block = db
            .get_block(slot)?
            .with_context(|| format!("the block of slot {slot} has a chain row but no body"))?;
        let parent = db.chain_block(chain.parent_slot)?;
        let parent = parent.filter(|_| chain.parent_slot < slot);
        let mut answer = json!({
            "blockHeight": db.block_height_at(slot),
            "blockTime": block_time(&chain),
            "blockhash": block.blockhash,
            "parentSlot": chain.parent_slot,
            "previousBlockhash": encode_pubkey(&parent.map_or(NO_BLOCKHASH, |parent| parent.blockhash)),
        });
        match self.details.as_str() {
            "none" => {}
            "signatures" => answer["signatures"] = json!(block.signatures),
            details => {
                let mut transactions = Vec::with_capacity(block.signatures.len());
                for text in &block.signatures {
                    let signature = decode_signature(text)
                        .ok_or_else(|| anyhow!("slot {slot} lists a signature that is none"))?;
                    let tx = db.get_tx(&signature)?.with_context(|| {
                        format!("transaction {text} of slot {slot} is not recorded")
                    })?;
                    transactions.push(if details == "accounts" {
                        format_stored_tx_as_block_accounts(text, &tx, db)
                    } else {
                        format_stored_tx_as_block_full(text, &tx, &self.encoding, db)
                    });
                }
                answer["transactions"] = Value::Array(transactions);
            }
        }
        Ok(answer)
    }
}

fn block_time(block: &ChainBlock) -> Option<i64> {
    (block.block_time > 0).then_some(block.block_time)
}

/// Whether an answer about the block of `slot` or a transaction in it stays as it is: the slot is finalized,
/// and nothing is missing in the answer that may become known later.
pub(super) fn is_lasting(answer: &Value, slot: u64, finalized: u64) -> bool {
    let is_open = |name: &str| answer.get(name).is_some_and(Value::is_null);
    let parent_unknown = answer.get("previousBlockhash").and_then(Value::as_str)
        == Some(encode_pubkey(&NO_BLOCKHASH).as_str());
    let transactions = answer.get("transactions").and_then(Value::as_array);
    slot <= finalized
        && !answer.is_null()
        && !parent_unknown
        && !["blockHeight", "blockTime", "meta"].into_iter().any(is_open)
        && transactions.is_none_or(|list| list.iter().all(|tx| !tx["meta"].is_null()))
}

/// The blocks from `from` to `to`, at most `max` of them. What lies before the first recorded block is left out,
/// like the blocks that a node of Solana has cleaned up.
fn blocks_between(
    db: &StateDb,
    from: u64,
    to: u64,
    max: usize,
) -> Result<Vec<ChainBlock>, Refusal> {
    let Some(first) = db.first_recorded_slot() else {
        return Ok(Vec::new());
    };
    let from = from.max(first);
    if from > to || max == 0 {
        return Ok(Vec::new());
    }
    let blocks = db.chain_blocks(from, to, max)?;
    let next = if blocks.len() < max {
        db.chain_block_above(to)?
    } else {
        None
    };
    // The first slot of which it is not known yet whether it had a block.
    let mut open = from;
    for block in blocks.iter().chain(&next) {
        if block.slot > open && block.parent_slot >= open {
            return Err(Refusal::hole(open, block.parent_slot.min(block.slot - 1).min(to)));
        }
        open = block.slot + 1;
        if open > to {
            break;
        }
    }
    Ok(blocks)
}

fn slots_of(blocks: Vec<ChainBlock>) -> Value {
    Value::Array(blocks.iter().map(|block| json!(block.slot)).collect())
}

/// One minute of the chain, counted from its last block backwards.
#[derive(Debug, Clone, Copy)]
struct Minute {
    last_slot: u64,
    transactions: u64,
    /// None of its transactions is a vote.
    voteless: bool,
}

impl Minute {
    /// The sample, when the last block of the minute before was that of `slot_before`.
    fn sample(&self, slot_before: u64) -> Value {
        json!({
            "slot": self.last_slot,
            "numTransactions": self.transactions,
            "numNonVoteTransactions": self.voteless.then_some(self.transactions),
            "numSlots": self.last_slot - slot_before,
            "samplePeriodSecs": SAMPLE_SECS,
        })
    }
}

/// The samples of the last full minutes, the newest first. A minute with a hole in its blocks has none.
fn samples(db: &StateDb, max: usize) -> anyhow::Result<Vec<Value>> {
    let mut out = Vec::new();
    let (Some(first), tip) = (db.first_recorded_slot(), db.indexed_slot()) else {
        return Ok(out);
    };
    let mut later: Option<(ChainBlock, i64)> = None;
    let mut counted: Option<Minute> = None;
    let mut end = tip;
    let mut oldest = i64::MIN;
    'back: loop {
        let start = end.saturating_sub(SAMPLE_SLOTS - 1).max(first);
        for block in db.chain_blocks(start, end, usize::MAX)?.into_iter().rev() {
            let minute = block.block_time.div_euclid(SAMPLE_SECS);
            let Some((after, minute_after)) = later else {
                oldest = minute - max as i64;
                later = Some((block, minute));
                continue;
            };
            let minute = minute.min(minute_after);
            if minute < oldest {
                break 'back;
            }
            later = Some((block, minute));
            if after.parent_slot != block.slot {
                counted = None;
                continue;
            }
            if minute < minute_after {
                if let Some(full) = counted.take() {
                    out.push(full.sample(block.slot));
                }
                if out.len() >= max {
                    break 'back;
                }
                counted = Some(Minute {
                    last_slot: block.slot,
                    transactions: 0,
                    voteless: true,
                });
            }
            if let Some(minute) = &mut counted {
                minute.transactions += u64::from(block.tx_count);
                minute.voteless &= block.voteless;
            }
        }
        if start <= first {
            break;
        }
        end = start - 1;
    }
    Ok(out)
}

/// The samples of `getRecentPerformanceSamples` with the minute they were counted in. A full minute does not
/// change any more, so they are counted once a minute.
#[derive(Default)]
pub(super) struct SampleCache(Mutex<Option<(i64, Arc<Vec<Value>>)>>);

impl SampleCache {
    fn read(&self, db: &StateDb) -> anyhow::Result<Arc<Vec<Value>>> {
        let newest = db.chain_block_below(db.indexed_slot())?;
        let minute = newest.map_or(0, |block| block.block_time.div_euclid(SAMPLE_SECS));
        let mut cached = self.0.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        if let Some((at, samples)) = &*cached {
            if *at == minute {
                return Ok(Arc::clone(samples));
            }
        }
        let fresh = Arc::new(samples(db, SAMPLES_MAX)?);
        *cached = Some((minute, Arc::clone(&fresh)));
        Ok(fresh)
    }
}

/// Counts who should have made a block in the slots up to `last` and who did, as far back as no block can be
/// missing, but not below `first`. The range in the answer tells which slots were counted.
fn production(
    db: &StateDb,
    schedule: &ScheduleManager,
    first: u64,
    last: u64,
    only: Option<[u8; 32]>,
) -> Result<Value, Refusal> {
    let first = first.max(db.first_recorded_slot().unwrap_or(u64::MAX));
    let blocks = if first <= last {
        db.chain_blocks(first, last, usize::MAX)?
    } else {
        Vec::new()
    };
    // The lowest slot from which on nothing is missing. A block tells of its own slot and of those between it and
    // its parent, which it has passed over.
    let mut from = last + 1;
    for block in db.chain_block_above(last)?.iter().chain(blocks.iter().rev()) {
        if block.slot + 1 < from {
            break;
        }
        from = from.min(block.slot).min(block.parent_slot + 1);
    }
    let from = from.max(first);
    if from > last {
        return Err(Refusal::no_block(db, last));
    }

    let mut made = blocks.iter().map(|block| block.slot).skip_while(|slot| *slot < from).peekable();
    let mut count: HashMap<[u8; 32], (u64, u64)> = HashMap::new();
    for slot in from..=last {
        let has_block = made.next_if_eq(&slot).is_some();
        let Some((leader, _)) = schedule.leader_for_slot(slot) else {
            return Err(Refusal::new(
                ERR_SERVER_ERROR,
                "The leader schedule of these slots is not known",
            ));
        };
        if only.is_none_or(|only| only == leader) {
            let (slots, blocks) = count.entry(leader).or_default();
            *slots += 1;
            *blocks += u64::from(has_block);
        }
    }
    let by_identity: Map<String, Value> = count
        .iter()
        .map(|(leader, (slots, blocks))| (encode_pubkey(leader), json!([slots, blocks])))
        .collect();
    Ok(json!({
        "byIdentity": by_identity,
        "range": { "firstSlot": from, "lastSlot": last },
    }))
}

impl RpcEngine {
    /// Answers from the database, on a thread that may block.
    async fn answer_from_db(
        &self,
        id: Value,
        read: impl FnOnce(&StateDb) -> Result<Value, Refusal> + Send + 'static,
    ) -> DispatchOutcome {
        let db = Arc::clone(&self.db);
        match tokio::task::spawn_blocking(move || read(&db)).await {
            Ok(Ok(answer)) => ok_outcome(id, answer, "blood-state"),
            Ok(Err(refusal)) => refusal.outcome(id),
            Err(err) => {
                let message = format!("blocking task error: {err}");
                err_outcome(id, ERR_INTERNAL_ERROR, &message, "blood-state")
            }
        }
    }

    pub(super) async fn rpc_get_block(&self, id: Value, params: &Value) -> DispatchOutcome {
        let slot = slot_param(params, 0, "slot must be a non-negative integer");
        let (slot, form) = match slot.and_then(|slot| Ok((slot, BlockForm::read(params)?))) {
            Ok(call) => call,
            Err(refusal) => return refusal.outcome(id),
        };
        if form.commitment == CommitmentLevel::Finalized
            && slot > self.chain_slot(form.commitment).await
        {
            return Refusal::not_available(slot).outcome(id);
        }
        self.answer_from_db(id, move |db| form.answer(db, slot)).await
    }

    pub(super) async fn rpc_get_block_time(&self, id: Value, params: &Value) -> DispatchOutcome {
        let slot = match slot_param(params, 0, "slot must be a non-negative integer") {
            Ok(slot) => slot,
            Err(refusal) => return refusal.outcome(id),
        };
        self.answer_from_db(id, move |db| match db.chain_block(slot)? {
            Some(block) => Ok(json!(block_time(&block))),
            None if slot == 0 => Ok(json!(GENESIS_TIME)),
            None => Err(Refusal::no_block(db, slot)),
        })
        .await
    }

    pub(super) async fn rpc_get_blocks(&self, id: Value, params: &Value) -> DispatchOutcome {
        let read = || -> Result<(u64, Option<u64>, CommitmentLevel), Refusal> {
            let start = slot_param(params, 0, "startSlot must be a non-negative integer")?;
            let (end, config) = match param_arr_get(params, 1) {
                None | Some(Value::Null) => (None, 2),
                Some(Value::Object(_)) => {
                    if param_arr_get(params, 2).is_some_and(|more| !more.is_null()) {
                        return Err(Refusal::params("Unexpected parameter after config object"));
                    }
                    (None, 1)
                }
                Some(end) => {
                    let end = end.as_u64().ok_or_else(|| {
                        Refusal::params("endSlot must be a non-negative integer or config object")
                    })?;
                    (Some(end), 2)
                }
            };
            if end.is_some_and(|end| end.saturating_sub(start) > MAX_GET_BLOCKS_RANGE) {
                let message = format!("Slot range too large; max {MAX_GET_BLOCKS_RANGE}");
                return Err(Refusal::params(message));
            }
            Ok((start, end, commitment_param(params, config)?))
        };
        let (start, end, commitment) = match read() {
            Ok(call) => call,
            Err(refusal) => return refusal.outcome(id),
        };
        let end = end.unwrap_or(start.saturating_add(MAX_GET_BLOCKS_RANGE));
        let end = end.min(self.chain_slot(commitment).await);
        self.answer_from_db(id, move |db| {
            Ok(slots_of(blocks_between(db, start, end, usize::MAX)?))
        })
        .await
    }

    pub(super) async fn rpc_get_blocks_with_limit(
        &self,
        id: Value,
        params: &Value,
    ) -> DispatchOutcome {
        let read = || -> Result<(u64, usize, CommitmentLevel), Refusal> {
            let start = slot_param(params, 0, "startSlot must be a non-negative integer")?;
            let limit = slot_param(params, 1, "limit must be a non-negative integer")?;
            if limit > MAX_GET_BLOCKS_RANGE {
                let message = format!("Limit too large; max {MAX_GET_BLOCKS_RANGE}");
                return Err(Refusal::params(message));
            }
            Ok((start, limit as usize, commitment_param(params, 2)?))
        };
        let (start, limit, commitment) = match read() {
            Ok(call) => call,
            Err(refusal) => return refusal.outcome(id),
        };
        let end = self.chain_slot(commitment).await;
        self.answer_from_db(id, move |db| Ok(slots_of(blocks_between(db, start, end, limit)?)))
            .await
    }

    pub(super) fn rpc_get_first_available_block(&self, id: Value, params: &Value) -> DispatchOutcome {
        match no_params(params, "getFirstAvailableBlock") {
            Ok(()) => ok_outcome(id, json!(self.db.first_recorded_slot().unwrap_or(0)), "blood-state"),
            Err(refusal) => refusal.outcome(id),
        }
    }

    pub(super) fn rpc_minimum_ledger_slot(&self, id: Value, params: &Value) -> DispatchOutcome {
        match no_params(params, "minimumLedgerSlot") {
            Ok(()) => ok_outcome(id, json!(self.db.first_recorded_slot().unwrap_or(0)), "blood-state"),
            Err(refusal) => refusal.outcome(id),
        }
    }

    pub(super) async fn rpc_get_recent_performance_samples(
        &self,
        id: Value,
        params: &Value,
    ) -> DispatchOutcome {
        let limit = match param_arr_get(params, 0) {
            None | Some(Value::Null) => SAMPLES_MAX,
            Some(limit) => match limit.as_u64() {
                Some(limit) if limit <= SAMPLES_MAX as u64 => limit as usize,
                _ => {
                    let message = format!("Invalid limit; max {SAMPLES_MAX}");
                    return Refusal::params(message).outcome(id);
                }
            },
        };
        let cache = Arc::clone(&self.sample_cache);
        self.answer_from_db(id, move |db| {
            let samples = cache.read(db)?;
            Ok(json!(&samples[..limit.min(samples.len())]))
        })
        .await
    }

    pub(super) async fn rpc_get_block_production(
        &self,
        id: Value,
        params: &Value,
    ) -> DispatchOutcome {
        let commitment = match commitment_param(params, 0) {
            Ok(commitment) => commitment,
            Err(refusal) => return refusal.outcome(id),
        };
        let slot = self.chain_slot(commitment).await;
        let epochs = self.schedule.epoch_schedule();
        let epoch_start = epochs.get_first_slot_in_epoch(epochs.get_epoch(slot));
        let read = || -> Result<(u64, u64, Option<[u8; 32]>), Refusal> {
            let option = |name| {
                param_arr_get(params, 0)
                    .and_then(|config| config.get(name))
                    .filter(|value: &&Value| !value.is_null())
            };
            let only = match option("identity") {
                None => None,
                Some(identity) => Some(
                    identity
                        .as_str()
                        .and_then(decode_pubkey)
                        .ok_or_else(|| Refusal::params("Invalid identity pubkey"))?,
                ),
            };
            let Some(range) = option("range") else {
                return Ok((epoch_start, slot, only));
            };
            let end = |name| match range.get(name) {
                None | Some(Value::Null) => Ok(None),
                Some(end) => end.as_u64().map(Some).ok_or_else(|| {
                    Refusal::params(format!("range.{name} must be a non-negative integer"))
                }),
            };
            let first = end("firstSlot")?
                .ok_or_else(|| Refusal::params("range.firstSlot must be a non-negative integer"))?;
            let last = end("lastSlot")?.unwrap_or(slot);
            let wrong = if first < epoch_start {
                format!("firstSlot, {first}, is too small; min {epoch_start}")
            } else if last > slot {
                format!("lastSlot, {last}, is too large; max {slot}")
            } else if last < first {
                format!("lastSlot, {last}, cannot be less than firstSlot, {first}")
            } else {
                return Ok((first, last, only));
            };
            Err(Refusal::params(wrong))
        };
        let (first, last, only) = match read() {
            Ok(call) => call,
            Err(refusal) => return refusal.outcome(id),
        };
        let schedule = Arc::clone(&self.schedule);
        self.answer_from_db(id, move |db| {
            Ok(json!({
                "context": { "apiVersion": RPC_API_VERSION, "slot": slot },
                "value": production(db, &schedule, first, last, only)?,
            }))
        })
        .await
    }

    /// Nobody tells this node which stake has voted on a block, so the commitment is unknown for every block.
    pub(super) async fn rpc_get_block_commitment(
        &self,
        id: Value,
        params: &Value,
    ) -> DispatchOutcome {
        let slot = match slot_param(params, 0, "slot must be a non-negative integer") {
            Ok(slot) => slot,
            Err(refusal) => return refusal.outcome(id),
        };
        let known = self.schedule.status().total_stake_lamports;
        let tip = self.chain_slot(CommitmentLevel::Confirmed).await;
        let epoch = self.schedule.epoch_schedule().get_epoch(slot.max(tip));
        self.answer_from_db(id, move |db| {
            let stake = match known {
                0 => db
                    .get_epoch_vote_stakes(epoch)?
                    .map_or(0, |votes| votes.iter().map(|(_, _, stake)| *stake).sum()),
                known => known,
            };
            if stake == 0 {
                return Err(Refusal::new(
                    ERR_SERVER_ERROR,
                    "The stake of this epoch is not known",
                ));
            }
            Ok(json!({ "commitment": null, "totalStake": stake }))
        })
        .await
    }
}

#[cfg(test)]
mod tests {
    use super::super::chain::tests::{build_engine, call, hash};
    use super::*;
    use crate::jito::{JitoConfig, JitoRelay};
    use crate::schedule::compute_vote_keyed_leader_schedule;
    use crate::types::StoredBlock;
    use axum::http::{HeaderMap, StatusCode};
    use tempfile::{tempdir, TempDir};

    /// The first slot of epoch 1,129.
    const EPOCH: u64 = 1_129 * 432_000;
    const START: i64 = 1_798_000_020;

    fn put(db: &StateDb, slot: u64, parent: u64, time: i64, txs: u32, votes: u32) {
        let block = StoredBlock {
            slot,
            blockhash: hash(slot),
            parent_slot: parent,
            block_time: time,
            tx_count: txs,
            signatures: (votes..txs).map(|n| format!("{slot}:{n}")).collect(),
        };
        db.put_block_and_txs(&block, &[]).unwrap();
    }

    /// Blocks from slot 100 on: 103 and 104 are skipped, 107 to 109 are missing, 112 is the newest.
    fn record_with_hole(db: &StateDb) {
        for (slot, parent) in [
            (100, 99),
            (101, 100),
            (102, 101),
            (105, 102),
            (106, 105),
            (110, 109),
            (111, 110),
            (112, 111),
        ] {
            put(db, EPOCH + slot, EPOCH + parent, START + slot as i64, 0, 0);
        }
    }

    fn slots(answer: &Value) -> Vec<u64> {
        let list = answer["result"].as_array().unwrap_or_else(|| panic!("{answer}"));
        list.iter().map(|slot| slot.as_u64().unwrap() - EPOCH).collect()
    }

    #[tokio::test]
    async fn a_slot_without_a_block_says_why_in_the_codes_of_solana() {
        let (engine, db, _dir) = build_engine(String::new());
        record_with_hole(&db);
        for (slot, code, message) in [
            (103, -32007, "was skipped, or missing due to ledger jump to recent snapshot"),
            (104, -32007, "was skipped, or missing due to ledger jump to recent snapshot"),
            (107, -32004, "Block not available for slot"),
            (109, -32004, "Block not available for slot"),
            (113, -32004, "Block not available for slot"),
            (99, -32001, "First available block: 487728100"),
        ] {
            for method in ["getBlock", "getBlockTime"] {
                let answer = call(&engine, method, json!([EPOCH + slot])).await;
                assert_eq!(answer["error"]["code"], code, "{method} {slot}: {answer}");
                let text = answer["error"]["message"].as_str().unwrap();
                assert!(text.contains(message), "{method} {slot}: {text}");
                assert!(text.contains(&(EPOCH + slot).to_string()), "{method} {slot}: {text}");
            }
        }
        let time = call(&engine, "getBlockTime", json!([EPOCH + 105])).await;
        assert_eq!(time["result"], START + 105);
        let genesis = call(&engine, "getBlockTime", json!([0])).await;
        assert_eq!(genesis["result"], GENESIS_TIME);
    }

    #[tokio::test]
    async fn a_list_of_blocks_is_whole_or_refused() {
        let (engine, db, _dir) = build_engine(String::new());
        let empty = call(&engine, "getBlocks", json!([EPOCH, EPOCH + 5])).await;
        assert_eq!(empty["result"], json!([]));
        record_with_hole(&db);

        let whole = call(&engine, "getBlocks", json!([EPOCH, EPOCH + 106])).await;
        assert_eq!(slots(&whole), [100, 101, 102, 105, 106]);
        let after = call(&engine, "getBlocks", json!([EPOCH + 110])).await;
        assert_eq!(slots(&after), [110, 111, 112]);
        let skipped = call(&engine, "getBlocks", json!([EPOCH + 103, EPOCH + 104])).await;
        assert_eq!(slots(&skipped), [] as [u64; 0]);
        let limited = call(&engine, "getBlocksWithLimit", json!([EPOCH + 101, 4])).await;
        assert_eq!(slots(&limited), [101, 102, 105, 106]);
        let none = call(&engine, "getBlocksWithLimit", json!([EPOCH + 107, 0])).await;
        assert_eq!(slots(&none), [] as [u64; 0]);

        for (method, params, first, last) in [
            ("getBlocks", json!([EPOCH + 100, EPOCH + 107]), 107, 107),
            ("getBlocks", json!([EPOCH + 100]), 107, 109),
            ("getBlocks", json!([EPOCH + 108, EPOCH + 112]), 108, 109),
            ("getBlocks", json!([EPOCH + 108, EPOCH + 108]), 108, 108),
            ("getBlocksWithLimit", json!([EPOCH + 101, 5]), 107, 109),
        ] {
            let refused = call(&engine, method, params.clone()).await;
            assert_eq!(refused["error"]["code"], -32004, "{method} {params}: {refused}");
            let hole = json!({ "firstMissingSlot": EPOCH + first, "lastMissingSlot": EPOCH + last });
            assert_eq!(refused["error"]["data"], hole, "{method} {params}");
        }

        engine.set_votor_finalized_slot(EPOCH + 111);
        let finalized = json!([EPOCH + 110, { "commitment": "finalized" }]);
        let rooted = call(&engine, "getBlocks", finalized).await;
        assert_eq!(slots(&rooted), [110, 111]);
        let too_wide = call(&engine, "getBlocks", json!([1, 500_002])).await;
        assert_eq!(too_wide["error"]["code"], -32602);
        for method in ["getFirstAvailableBlock", "minimumLedgerSlot"] {
            let first = call(&engine, method, json!([])).await;
            assert_eq!(first["result"], EPOCH + 100, "{method}");
        }
    }

    #[tokio::test]
    async fn a_block_does_not_hide_what_is_unknown_of_it() {
        let (engine, db, _dir) = build_engine(String::new());
        record_with_hole(&db);
        let params = |slot: u64| json!([EPOCH + slot, { "transactionDetails": "none" }]);
        let first = call(&engine, "getBlock", params(110)).await;
        assert_eq!(
            first["result"],
            json!({
                "blockHeight": null,
                "blockTime": START + 110,
                "blockhash": hash(EPOCH + 110),
                "parentSlot": EPOCH + 109,
                "previousBlockhash": "11111111111111111111111111111111",
            })
        );
        db.note_bank_anchor(EPOCH + 109, 465_727_000, 573_000_000).unwrap();
        let second = call(&engine, "getBlock", params(111)).await;
        assert_eq!(second["result"]["blockHeight"], 465_727_002);
        assert_eq!(second["result"]["previousBlockhash"], hash(EPOCH + 110));

        engine.set_votor_finalized_slot(EPOCH + 111);
        for (slot, code) in [(111, Value::Null), (112, json!(-32004))] {
            let config = json!([EPOCH + slot, { "commitment": "finalized" }]);
            let block = call(&engine, "getBlock", config).await;
            assert_eq!(block["error"]["code"], code, "{slot}: {block}");
        }
    }

    #[tokio::test]
    async fn an_answer_is_cached_for_good_only_when_nothing_in_it_can_change() {
        let (engine, db, _dir) = build_engine(String::new());
        record_with_hole(&db);
        db.note_bank_anchor(EPOCH + 109, 465_727_000, 573_000_000).unwrap();
        engine.set_votor_finalized_slot(EPOCH + 111);
        for (slot, status, lasting) in [
            // Its height is unknown.
            (105, StatusCode::OK, false),
            // The hash of its parent is unknown.
            (110, StatusCode::OK, false),
            (111, StatusCode::OK, true),
            // Not finalized.
            (112, StatusCode::OK, false),
            (104, StatusCode::NOT_FOUND, false),
            (108, StatusCode::NOT_FOUND, false),
            (5, StatusCode::NOT_FOUND, false),
        ] {
            let path = (EPOCH + slot).to_string();
            let answer = engine.handle_v1_block(&HeaderMap::new(), &path, Some("none")).await;
            assert_eq!(answer.status(), status, "{slot}");
            let cache = answer.headers()["cache-control"].to_str().unwrap();
            assert_eq!(cache.contains("immutable"), lasting, "{slot}: {cache}");
            if status == StatusCode::OK {
                let params = format!("[{path},{{\"transactionDetails\":\"none\"}}]");
                let get = engine
                    .handle_get_query(&HeaderMap::new(), Some("getBlock"), Some(&params), None)
                    .await;
                let cache = get.headers()["cache-control"].to_str().unwrap();
                assert_eq!(cache.contains("immutable"), lasting, "GET {slot}: {cache}");
            }
        }
    }

    #[tokio::test]
    async fn samples_are_whole_minutes_without_a_missing_block() {
        let (engine, db, _dir) = build_engine(String::new());
        let none = call(&engine, "getRecentPerformanceSamples", json!([])).await;
        assert_eq!(none["result"], json!([]));

        // Six minutes with a block every ten seconds and ten transactions in each. The third minute has two
        // skipped slots and some votes, and a block of the fifth is missing.
        let mut slot = EPOCH;
        for step in 0..36u64 {
            let parent = slot;
            slot += if step == 14 { 3 } else { 1 };
            if step == 26 {
                continue;
            }
            let votes = if step == 13 { 4 } else { 0 };
            let time = START.div_euclid(60) * 60 + step as i64 * 10;
            put(&db, slot, parent, time, 10, votes);
        }
        let answer = call(&engine, "getRecentPerformanceSamples", json!([])).await;
        let sample = |slot: u64, slots: u64, voteless: bool| {
            json!({
                "slot": EPOCH + slot,
                "numSlots": slots,
                "numTransactions": 60,
                "numNonVoteTransactions": voteless.then_some(60),
                "samplePeriodSecs": 60,
            })
        };
        // The first minute may have begun earlier, and the last one is not over.
        let whole = [sample(26, 6, true), sample(20, 8, false), sample(12, 6, true)];
        assert_eq!(answer["result"], json!(whole));
        let one = call(&engine, "getRecentPerformanceSamples", json!([1])).await;
        assert_eq!(one["result"], json!([sample(26, 6, true)]));
        let many = call(&engine, "getRecentPerformanceSamples", json!([721])).await;
        assert_eq!(many["error"]["code"], -32602);

        // A minute later the sixth is over and counted, the fifth still has its hole.
        put(&db, slot + 1, slot, START.div_euclid(60) * 60 + 360, 10, 0);
        let answer = call(&engine, "getRecentPerformanceSamples", json!([1])).await;
        assert_eq!(answer["result"], json!([sample(38, 6, true)]));
    }

    /// An engine that knows the leaders of epoch 1,129: two validators with the same stake.
    fn build_scheduled() -> (RpcEngine, Arc<StateDb>, Arc<ScheduleManager>, TempDir) {
        let dir = tempdir().unwrap();
        let db = Arc::new(StateDb::open(dir.path(), 8).unwrap());
        let jito = Arc::new(JitoRelay::new(JitoConfig::default()).unwrap());
        let schedule = Arc::new(ScheduleManager::new());
        let stakes = vec![([1; 32], [11; 32], 7_000_000), ([2; 32], [12; 32], 7_000_000)];
        let leaders = compute_vote_keyed_leader_schedule(1_129, stakes, 432_000, EPOCH).unwrap();
        schedule.set_active_schedule(leaders, "test", true);
        let (url, key) = (String::new(), String::new());
        let engine = RpcEngine::new(Arc::clone(&db), jito, Arc::clone(&schedule), url, key);
        (engine, db, schedule, dir)
    }

    #[tokio::test]
    async fn production_counts_only_slots_whose_fate_is_known_and_says_which() {
        let (engine, db, schedule, _dir) = build_scheduled();
        record_with_hole(&db);
        let answer = |range: Value| {
            let engine = &engine;
            async move { call(engine, "getBlockProduction", json!([{ "range": range }])).await }
        };
        let expected = |first: u64, last: u64, made: &[u64]| {
            let mut count: HashMap<[u8; 32], [u64; 2]> = HashMap::new();
            for slot in first..=last {
                let entry = count.entry(schedule.leader_for_slot(EPOCH + slot).unwrap().0);
                let entry = entry.or_default();
                entry[0] += 1;
                entry[1] += u64::from(made.contains(&slot));
            }
            let count = count.iter().map(|(leader, count)| (encode_pubkey(leader), json!(count)));
            json!({
                "byIdentity": count.collect::<Map<_, _>>(),
                "range": { "firstSlot": EPOCH + first, "lastSlot": EPOCH + last },
            })
        };

        let up_to = |slot: u64| json!({ "firstSlot": EPOCH, "lastSlot": EPOCH + slot });
        let before_hole = answer(up_to(106)).await;
        assert_eq!(before_hole["result"]["value"], expected(100, 106, &[100, 101, 102, 105, 106]));
        let after_hole = call(&engine, "getBlockProduction", json!([])).await;
        assert_eq!(after_hole["result"]["value"], expected(110, 112, &[110, 111, 112]));
        assert_eq!(after_hole["result"]["context"]["slot"], EPOCH + 112);
        let skipped = answer(json!({ "firstSlot": EPOCH + 103, "lastSlot": EPOCH + 104 })).await;
        assert_eq!(skipped["result"]["value"], expected(103, 104, &[]));
        let ends_skipped = answer(json!({ "firstSlot": EPOCH + 101, "lastSlot": EPOCH + 104 })).await;
        assert_eq!(ends_skipped["result"]["value"], expected(101, 104, &[101, 102]));
        let missing = answer(up_to(108)).await;
        assert_eq!(missing["error"]["code"], -32004, "{missing}");

        let leader = encode_pubkey(&schedule.leader_for_slot(EPOCH + 110).unwrap().0);
        let own = call(&engine, "getBlockProduction", json!([{ "identity": leader }])).await;
        let own = own["result"]["value"]["byIdentity"].as_object().unwrap().clone();
        assert_eq!(own.keys().collect::<Vec<_>>(), [&leader]);

        for (range, message) in [
            (json!({ "firstSlot": EPOCH - 1 }), "is too small; min"),
            (json!({ "firstSlot": EPOCH, "lastSlot": EPOCH + 113 }), "is too large; max"),
            (json!({ "firstSlot": EPOCH + 5, "lastSlot": EPOCH + 4 }), "cannot be less than"),
        ] {
            let wrong = answer(range).await;
            assert_eq!(wrong["error"]["code"], -32602);
            let text = wrong["error"]["message"].as_str().unwrap();
            assert!(text.contains(message), "{text}");
        }
    }

    #[tokio::test]
    async fn a_commitment_that_nobody_counted_is_null() {
        let (engine, db, _schedule, _dir) = build_scheduled();
        record_with_hole(&db);
        for slot in [112, 105, 300] {
            let answer = call(&engine, "getBlockCommitment", json!([EPOCH + slot])).await;
            let unknown = json!({ "commitment": null, "totalStake": 14_000_000 });
            assert_eq!(answer["result"], unknown, "{slot}");
        }
        let (engine, _db, _dir) = build_engine(String::new());
        let answer = call(&engine, "getBlockCommitment", json!([EPOCH])).await;
        assert_eq!(answer["error"]["code"], ERR_SERVER_ERROR);
    }
}
