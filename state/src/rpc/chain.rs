//! Where the chain is: block heights, epoch info, blockhashes and transaction counts.
//!
//! These numbers come out of the recorded blocks and the snapshot manifests (`height.rs`). What those do not
//! know is said to be unknown; a slot is never handed out as a height.
//!
//! A new transaction is built on the blockhash of the newest recorded block. A block is recorded when the next one
//! has been built on it, so it stays: of 20,000 slots on 2026-12-30 five had no block in the end. The node names a
//! blockhash that is ten blocks old, and that one is only for the time in which no block is recorded.
//!
//! Three answers tell a client that a transaction of its own can no longer land: the block height (web3.js and
//! `solana program deploy`), the epoch info (@solana/kit), and whether a blockhash is still valid (the other
//! commands of Solana). A client that has not heard by then how the transaction ended takes it for lost, and
//! somebody signs a second one. We ourselves hear that about a minute after the block. So these three speak for
//! the last block up to which all results are known, whatever the commitment, and not for the newest one. The
//! newest slot and the newest blockhash are named at once.

use super::refusal::{commitment_param, Refusal, ERR_MIN_CONTEXT_SLOT};
use super::{
    decode_pubkey, encode_pubkey, err_outcome, is_empty_or_null_params_raw, json_u64_any,
    ok_outcome, param_arr_get, parse_commitment_from_value, CommitmentLevel, DispatchOutcome,
    RpcEngine, ERR_INTERNAL_ERROR, ERR_INVALID_PARAMS, ERR_SERVER_ERROR, RPC_API_VERSION,
};
use crate::db::{BlockhashAge, StateDb};
use crate::schedule::ScheduleManager;
use serde::Deserialize;
use serde_json::{json, Value};
use std::time::{SystemTime, UNIX_EPOCH};

/// A transaction may land in so many blocks after the block of its blockhash.
pub(super) const BLOCKHASH_LIFE: u64 = 150;

/// A blockhash further behind than this is not handed out. Too little of its life would be left.
const BLOCKHASH_MAX_LAG: u64 = 64;

/// The newest recorded block gives the blockhash for a new transaction while it is younger than this.
const BLOCKHASH_MAX_AGE_SECS: i64 = 15;

/// A blockhash to build a transaction on.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct RecentBlockhash {
    /// The slot of its block.
    pub slot: u64,
    pub hash: String,
    /// The height of its block and 150 more.
    pub last_valid_block_height: u64,
}

impl RecentBlockhash {
    /// After a hole in the recorded blocks the height of the block may be unknown for a moment. A wallet needs
    /// its blockhash all the same, so it gets the highest height that block can have: it may then wait some
    /// blocks longer than needed for a transaction that is lost, but never gives up one that can still land.
    fn new(db: &StateDb, slot: u64, hash: &str) -> Option<Self> {
        decode_pubkey(hash).filter(|hash| *hash != [0; 32])?;
        let height = db.block_height_at_most(slot)?;
        Some(Self {
            slot,
            hash: hash.to_string(),
            last_valid_block_height: height.saturating_add(BLOCKHASH_LIFE),
        })
    }

    /// The one that the node names in its answer to `/blockhash`, unless the chain has left it far behind.
    pub(super) fn from_node(db: &StateDb, raw: &Value) -> Option<Self> {
        let hash = raw.get("blockhash").and_then(Value::as_str)?;
        let slot = json_u64_any(raw, &["slot"])?;
        if slot.saturating_add(BLOCKHASH_MAX_LAG) < db.indexed_slot() {
            return None;
        }
        Self::new(db, slot, hash)
    }

    /// The one of the newest recorded block at `slot` or a little below it, with the time of that block.
    fn from_chain(db: &StateDb, slot: u64) -> Option<(Self, i64)> {
        let block = db.chain_block_below(slot).ok()??;
        if block.slot.saturating_add(BLOCKHASH_MAX_LAG) < slot {
            return None;
        }
        let found = Self::new(db, block.slot, &encode_pubkey(&block.blockhash))?;
        Some((found, block.block_time))
    }

    /// The one of the newest recorded block, as long as that is young.
    pub(super) fn newest(db: &StateDb) -> Option<Self> {
        let (found, block_time) = Self::from_chain(db, db.indexed_slot())?;
        let now = SystemTime::now().duration_since(UNIX_EPOCH).ok()?.as_secs() as i64;
        (now.saturating_sub(block_time) <= BLOCKHASH_MAX_AGE_SECS).then_some(found)
    }

    pub(super) fn to_result(&self) -> Value {
        json!({
            "context": {
                "apiVersion": RPC_API_VERSION,
                "slot": self.slot,
            },
            "value": {
                "blockhash": self.hash,
                "lastValidBlockHeight": self.last_valid_block_height,
            }
        })
    }
}

/// `getEpochInfo` when the block of `slot` was the newest. The height and the count are left out while they are
/// unknown: web3.js accepts an answer without them, but not one with `null`.
pub(super) fn epoch_info(db: &StateDb, schedule: &ScheduleManager, slot: u64) -> Value {
    let epochs = schedule.epoch_schedule();
    let epoch = epochs.get_epoch(slot);
    let mut info = json!({
        "absoluteSlot": slot,
        "epoch": epoch,
        "slotIndex": epochs.get_slot_index_in_epoch(slot),
        "slotsInEpoch": epochs.get_slots_in_epoch(epoch),
    });
    if let Some(height) = db.block_height_at(slot) {
        info["blockHeight"] = json!(height);
    }
    if let Some(count) = db.transaction_count_at(slot) {
        info["transactionCount"] = json!(count);
    }
    info
}

/// Whether a call asks for the newest state and nothing else: no parameters, or only a commitment below
/// finalized. Everything else takes the long way, and so does what is wrong.
pub(super) fn asks_for_newest(params_raw: Option<&str>) -> bool {
    #[derive(Deserialize)]
    #[serde(deny_unknown_fields)]
    struct Config<'a> {
        #[serde(borrow)]
        commitment: Option<&'a str>,
    }

    if is_empty_or_null_params_raw(params_raw) {
        return true;
    }
    let commitment = match serde_json::from_str::<(Option<Config>,)>(params_raw.unwrap_or("[]")) {
        Ok((config,)) => config.and_then(|config| config.commitment),
        Err(_) => return false,
    };
    matches!(commitment, None | Some("processed" | "confirmed"))
}

pub(super) fn blockhash_unknown() -> Refusal {
    let message = "Blockhash validity is not known, some of the last blocks were not recorded";
    Refusal::new(ERR_SERVER_ERROR, message)
}

fn min_context_slot(config: Option<&Value>) -> Result<Option<u64>, &'static str> {
    match config.and_then(|config| config.get("minContextSlot")) {
        None | Some(Value::Null) => Ok(None),
        Some(slot) => slot
            .as_u64()
            .map(Some)
            .ok_or("minContextSlot must be a non-negative integer"),
    }
}

/// The slot a call is answered at.
#[derive(Debug, Clone, Copy)]
pub(super) struct AnswerSlot {
    pub slot: u64,
    finalized: bool,
    min_context_slot: Option<u64>,
}

impl AnswerSlot {
    /// Refuses the call if it wants an answer from a later slot.
    pub(super) fn check(self) -> Result<Self, Refusal> {
        if self.min_context_slot.is_some_and(|min| self.slot < min) {
            let message = "Minimum context slot has not been reached";
            let data = json!({ "contextSlot": self.slot });
            return Err(Refusal::new(ERR_MIN_CONTEXT_SLOT, message).with(data));
        }
        Ok(self)
    }
}

/// Lowers a slot to the last one of which a caller could have heard how his transactions ended.
pub(super) fn at_deadline(db: &StateDb, slot: u64) -> anyhow::Result<u64> {
    Ok(match db.deadline_slot()? {
        0 => slot,
        deadline => slot.min(deadline),
    })
}

impl RpcEngine {
    /// The slot that a commitment stands for: that of the newest recorded block, or the newest finalized one.
    pub(super) async fn chain_slot(&self, commitment: CommitmentLevel) -> u64 {
        let tip = match self.db.indexed_slot() {
            0 => self.current_slot().await,
            slot => slot,
        };
        if commitment == CommitmentLevel::Finalized {
            self.resolve_finalized_slot(tip).await
        } else {
            tip
        }
    }

    /// Reads the config at `index` of the parameters.
    pub(super) async fn answer_slot(
        &self,
        params: &Value,
        index: usize,
    ) -> Result<AnswerSlot, Refusal> {
        let commitment = commitment_param(params, index)?;
        let min_context_slot =
            min_context_slot(param_arr_get(params, index)).map_err(Refusal::params)?;
        let at = AnswerSlot {
            slot: self.chain_slot(commitment).await,
            finalized: commitment == CommitmentLevel::Finalized,
            min_context_slot,
        };
        at.check()
    }

    /// Refuses a question about a later slot than the newest recorded one, whatever the method reads of its config.
    /// What answers at an earlier slot than that one looks at it once more.
    pub(super) async fn check_min_context_slot(&self, params: &Value) -> Result<(), Refusal> {
        let config = params.as_array().and_then(|params| params.last());
        let Some(min) = min_context_slot(config).map_err(Refusal::params)? else {
            return Ok(());
        };
        // A wrong commitment is refused by the method.
        let Ok(commitment) = parse_commitment_from_value(config) else {
            return Ok(());
        };
        let at = AnswerSlot {
            slot: self.chain_slot(commitment).await,
            finalized: commitment == CommitmentLevel::Finalized,
            min_context_slot: Some(min),
        };
        at.check().map(|_| ())
    }

    /// The same for one of the answers by which a caller judges whether his transaction can still land.
    async fn deadline_answer_slot(
        &self,
        params: &Value,
        index: usize,
    ) -> Result<AnswerSlot, Refusal> {
        let mut at = self.answer_slot(params, index).await?;
        at.slot = at_deadline(&self.db, at.slot)?;
        at.check()
    }

    pub(super) async fn rpc_get_block_height(&self, id: Value, params: &Value) -> DispatchOutcome {
        let at = match self.deadline_answer_slot(params, 0).await {
            Ok(at) => at,
            Err(refusal) => return refusal.outcome(id),
        };
        match self.db.block_height_at(at.slot) {
            Some(height) => ok_outcome(id, json!(height), "blood-state"),
            None => err_outcome(
                id,
                ERR_SERVER_ERROR,
                "Block height is not known until the next snapshot manifest has been read",
                "blood-state",
            ),
        }
    }

    pub(super) async fn rpc_get_epoch_info(&self, id: Value, params: &Value) -> DispatchOutcome {
        let at = match self.deadline_answer_slot(params, 0).await {
            Ok(at) => at,
            Err(refusal) => return refusal.outcome(id),
        };
        if at.slot == 0 {
            return err_outcome(id, ERR_SERVER_ERROR, "Epoch info unavailable", "blood-state");
        }
        let info = epoch_info(&self.db, &self.schedule, at.slot);
        ok_outcome(id, info, "blood-state")
    }

    /// All transactions since genesis, or `null` while the total is not known.
    pub(super) async fn rpc_get_transaction_count(
        &self,
        id: Value,
        params: &Value,
    ) -> DispatchOutcome {
        match self.answer_slot(params, 0).await {
            Ok(at) => ok_outcome(
                id,
                json!(self.db.transaction_count_at(at.slot)),
                "blood-state",
            ),
            Err(refusal) => refusal.outcome(id),
        }
    }

    /// The blockhash for a new transaction.
    pub(super) async fn recent_blockhash(&self) -> Option<(RecentBlockhash, &'static str)> {
        if let Some(newest) = RecentBlockhash::newest(&self.db) {
            return Some((newest, "blood-state"));
        }
        let raw = self.cached_blockhash().await?;
        Some((RecentBlockhash::from_node(&self.db, &raw)?, "blood-node"))
    }

    pub(super) async fn rpc_get_latest_blockhash(
        &self,
        id: Value,
        params: &Value,
    ) -> DispatchOutcome {
        let at = match self.answer_slot(params, 0).await {
            Ok(at) => at,
            Err(refusal) => return refusal.outcome(id),
        };

        if at.finalized {
            if let Some((found, _)) = RecentBlockhash::from_chain(&self.db, at.slot) {
                return ok_outcome(id, found.to_result(), "blood-state");
            }
        }
        let Some((found, source)) = self.recent_blockhash().await else {
            return err_outcome(
                id,
                ERR_SERVER_ERROR,
                "Latest blockhash unavailable",
                "blood-node",
            );
        };
        match (AnswerSlot { slot: found.slot, ..at }).check() {
            Ok(_) => ok_outcome(id, found.to_result(), source),
            Err(refusal) => refusal.outcome(id),
        }
    }

    pub(super) async fn rpc_is_blockhash_valid(
        &self,
        id: Value,
        params: &Value,
    ) -> DispatchOutcome {
        let hash = param_arr_get(params, 0).and_then(Value::as_str);
        let Some(hash) = hash.and_then(decode_pubkey) else {
            return err_outcome(
                id,
                ERR_INVALID_PARAMS,
                "Invalid blockhash parameter",
                "blood-state",
            );
        };
        let at = match self.deadline_answer_slot(params, 1).await {
            Ok(at) => at,
            Err(refusal) => return refusal.outcome(id),
        };
        let (valid, source) = match self.knows_blockhash(&hash, at.slot, BLOCKHASH_LIFE).await {
            Ok(known) => known,
            Err(refusal) => return refusal.outcome(id),
        };
        match valid {
            Some(valid) => ok_outcome(
                id,
                json!({
                    "context": {
                        "apiVersion": RPC_API_VERSION,
                        "slot": at.slot,
                    },
                    "value": valid,
                }),
                source,
            ),
            None => blockhash_unknown().outcome(id),
        }
    }

    /// Whether the blockhash is the one of the newest block at `slot`, of one of the `max` blocks before it or of a
    /// later one, and who says so.
    pub(super) async fn knows_blockhash(
        &self,
        hash: &[u8; 32],
        slot: u64,
        max: u64,
    ) -> Result<(Option<bool>, &'static str), Refusal> {
        let age = self.db.blockhash_age(hash, slot, max)?;
        if let BlockhashAge::Blocks(_) = age {
            return Ok((Some(true), "blood-state"));
        }
        // The node may be a block ahead of the recorded ones, or know those that were missed.
        let path = format!("/blockhash/{}", encode_pubkey(hash));
        let known = self.fetch_node_json(&path, true).await;
        let known = known.and_then(|known| known.get("valid").and_then(Value::as_bool));
        Ok(match (known, age) {
            (Some(true), _) => (Some(true), "blood-node"),
            (_, BlockhashAge::Older) => (Some(false), "blood-state"),
            // A wallet signs again when it hears that a blockhash ran out, so this is not guessed.
            _ => (None, "blood-node"),
        })
    }
}

#[cfg(test)]
pub(super) mod tests {
    use super::*;
    use crate::db::result_tests;
    use crate::jito::{JitoConfig, JitoRelay};
    use crate::patience::LONG;
    use crate::types::StoredBlock;
    use axum::body::Bytes;
    use axum::http::HeaderMap;
    use axum::routing::get;
    use axum::{Json, Router};
    use std::sync::Arc;
    use tempfile::{tempdir, TempDir};

    pub(in crate::rpc) fn hash(slot: u64) -> String {
        let mut out = [7u8; 32];
        out[..8].copy_from_slice(&slot.to_le_bytes());
        encode_pubkey(&out)
    }

    fn unix_now() -> i64 {
        SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_secs() as i64
    }

    pub(in crate::rpc) fn build_engine(node_url: String) -> (RpcEngine, Arc<StateDb>, TempDir) {
        let dir = tempdir().unwrap();
        let db = Arc::new(StateDb::open(dir.path(), 8).unwrap());
        let jito = Arc::new(JitoRelay::new(JitoConfig::default()).unwrap());
        let schedule = Arc::new(ScheduleManager::new());
        let engine = RpcEngine::new(Arc::clone(&db), jito, schedule, node_url, String::new());
        (engine, db, dir)
    }

    /// Records blocks as `(slot, parent)` with ten transactions each, all of them votes. So nobody waits for
    /// their results.
    pub(in crate::rpc) fn record(db: &StateDb, blocks: &[(u64, u64)]) {
        for (slot, parent) in blocks {
            let block = StoredBlock {
                slot: *slot,
                blockhash: hash(*slot),
                parent_slot: *parent,
                block_time: unix_now(),
                tx_count: 10,
                signatures: Vec::new(),
            };
            db.put_block_and_txs(&block, &[]).unwrap();
        }
    }

    pub(in crate::rpc) async fn call(engine: &RpcEngine, method: &str, params: Value) -> Value {
        let request = json!({ "jsonrpc": "2.0", "id": 1, "method": method, "params": params });
        let body = Bytes::from(serde_json::to_vec(&request).unwrap());
        let response = engine.handle_post(&HeaderMap::new(), body).await;
        let body = axum::body::to_bytes(response.into_body(), usize::MAX).await.unwrap();
        serde_json::from_slice(&body).unwrap()
    }

    /// A node and an engine that tell slots as heights, as they did on 2026-12-30, and a blockhash of `slot`.
    async fn spawn_node(slot: u64) -> String {
        let live = json!({ "slot": slot, "blockHeight": slot });
        let epoch = json!({
            "slot": slot,
            "blockHeight": slot,
            "epoch": slot / 432_000,
            "slotIndex": slot % 432_000,
            "slotsInEpoch": 432_000,
            "transactionCount": 12_345,
            "anchored": true,
        });
        let recent = json!({
            "slot": slot,
            "blockhash": hash(slot),
            "left": 140,
            "valid_until_slot": slot + 140,
        });
        let page = |value: Value| get(move || async move { Json(value) });
        let router = Router::new()
            .route("/live", page(live))
            .route("/market/rpc/epoch", page(epoch))
            .route("/blockhash", page(recent))
            .route("/blockhash/:hash", page(json!({ "valid": false })));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        tokio::spawn(async move {
            let _ = axum::serve(listener, router).await;
        });
        format!("http://{address}")
    }

    const TIP: u64 = 487_770_010;

    /// The manifest of slot 487,770,000 and nine blocks after it, of which one slot was skipped.
    fn record_chain(db: &StateDb) {
        db.note_bank_anchor(TIP - 10, 465_768_880, 573_000_000).unwrap();
        for slot in (TIP - 9..=TIP).filter(|slot| *slot != TIP - 4) {
            let parent = if slot == TIP - 3 { slot - 2 } else { slot - 1 };
            record(db, &[(slot, parent)]);
        }
    }

    #[tokio::test]
    async fn heights_come_from_the_recorded_chain_and_not_from_node_or_engine() {
        let (engine, db, _dir) = build_engine(spawn_node(TIP).await);
        record_chain(&db);
        // Long enough for everything that is fetched in the background.
        tokio::time::sleep(std::time::Duration::from_millis(500)).await;
        for params in [
            json!([]),
            json!([{ "commitment": "confirmed" }]),
            json!([{ "commitment": "processed", "minContextSlot": 5 }]),
        ] {
            let height = call(&engine, "getBlockHeight", params.clone()).await;
            assert_eq!(height["result"], 465_768_889, "{params}");
            let info = call(&engine, "getEpochInfo", params.clone()).await;
            assert_eq!(
                info["result"],
                json!({
                    "absoluteSlot": TIP,
                    "blockHeight": 465_768_889,
                    "epoch": 1_129,
                    "slotIndex": TIP - 1_129 * 432_000,
                    "slotsInEpoch": 432_000,
                    "transactionCount": 573_000_090,
                }),
                "{params}"
            );
            let count = call(&engine, "getTransactionCount", params.clone()).await;
            assert_eq!(count["result"], 573_000_090, "{params}");
        }
        let live = call(&engine, "blood_getLive", json!([])).await;
        assert_eq!(live["result"]["blockHeight"], 465_768_889);
        assert_eq!(live["result"]["lastValidBlockHeight"], 465_768_889 + 150);

        engine.set_votor_finalized_slot(TIP - 4);
        let finalized = json!([{ "commitment": "finalized" }]);
        let height = call(&engine, "getBlockHeight", finalized.clone()).await;
        assert_eq!(height["result"], 465_768_885);
        let info = call(&engine, "getEpochInfo", finalized.clone()).await;
        assert_eq!(info["result"]["absoluteSlot"], TIP - 4);
        assert_eq!(info["result"]["blockHeight"], 465_768_885);
        let count = call(&engine, "getTransactionCount", finalized).await;
        assert_eq!(count["result"], 573_000_050);
    }

    #[tokio::test]
    async fn an_unknown_height_is_said_to_be_unknown_and_a_blockhash_is_given_all_the_same() {
        let (engine, db, _dir) = build_engine(spawn_node(TIP + 20).await);
        record_chain(&db);
        // Blocks TIP + 1 to TIP + 18 were missed.
        record(&db, &[(TIP + 19, TIP + 18), (TIP + 20, TIP + 19)]);
        tokio::time::sleep(std::time::Duration::from_millis(500)).await;

        let count = call(&engine, "getTransactionCount", json!([])).await;
        assert_eq!(count.get("result"), Some(&Value::Null));
        let live = call(&engine, "blood_getLive", json!([])).await;
        assert_eq!(live["result"]["blockHeight"], Value::Null);
        // Not a block too early: every missed slot may have had a block.
        let recent = call(&engine, "getLatestBlockhash", json!([])).await;
        assert_eq!(recent["result"]["value"]["blockhash"], hash(TIP + 20));
        let last_valid = &recent["result"]["value"]["lastValidBlockHeight"];
        assert_eq!(*last_valid, 465_768_889 + 20 + 150);

        // Whoever waits for a transaction hears the last height from before the hole until it is closed. When
        // that takes too long, the time goes on.
        assert_eq!(call(&engine, "getBlockHeight", json!([])).await["result"], 465_768_889);
        let info = call(&engine, "getEpochInfo", json!([])).await;
        assert_eq!(info["result"]["absoluteSlot"], TIP);
        record(&db, &(TIP + 21..=TIP + 1_000).map(|slot| (slot, slot - 1)).collect::<Vec<_>>());
        let height = call(&engine, "getBlockHeight", json!([])).await;
        assert_eq!(height["error"]["code"], ERR_SERVER_ERROR);
        let info = call(&engine, "getEpochInfo", json!([])).await;
        assert_eq!(info["result"]["absoluteSlot"], TIP + 1_000);
        assert!(info["result"].get("blockHeight").is_none());
        assert!(info["result"].get("transactionCount").is_none());

        // The next manifest from above the hole tells everything again. Two of the missed slots had no block.
        db.note_bank_anchor(TIP + 19, 465_768_906, 573_000_500).unwrap();
        let height = call(&engine, "getBlockHeight", json!([])).await;
        assert_eq!(height["result"], 465_768_906 + 981);
        let params = json!([{ "minContextSlot": TIP + 1_000 }]);
        let recent = call(&engine, "getLatestBlockhash", params).await;
        assert_eq!(recent["result"]["value"]["blockhash"], hash(TIP + 1_000));
        let last_valid = &recent["result"]["value"]["lastValidBlockHeight"];
        assert_eq!(*last_valid, 465_768_906 + 981 + 150);
    }

    #[tokio::test]
    async fn the_time_of_a_transaction_runs_as_far_as_the_results_are_known() {
        let (engine, db, _dir) = build_engine(String::new());
        record_chain(&db);
        for slot in TIP + 1..=TIP + 5 {
            result_tests::record(&db, slot, 1);
        }
        let hash = |slot: u64| encode_pubkey(&[slot as u8; 32]);
        engine.set_votor_finalized_slot(TIP + 3);
        for config in [
            json!({}),
            json!({ "commitment": "processed" }),
            json!({ "commitment": "confirmed", "minContextSlot": TIP }),
            json!({ "commitment": "finalized" }),
        ] {
            let ask = |method| call(&engine, method, json!([config]));
            assert_eq!(ask("getBlockHeight").await["result"], 465_768_889, "{config}");
            let info = ask("getEpochInfo").await;
            assert_eq!(info["result"]["absoluteSlot"], TIP, "{config}");
            assert_eq!(info["result"]["blockHeight"], 465_768_889, "{config}");
            assert_eq!(info["result"]["transactionCount"], 573_000_090, "{config}");
            let valid = call(&engine, "isBlockhashValid", json!([hash(TIP + 5), config])).await;
            assert_eq!(valid["result"]["context"]["slot"], TIP, "{config}");
            assert_eq!(valid["result"]["value"], true, "{config}");
            // Whoever sends something new needs the newest.
            let newest = if config["commitment"] == "finalized" { TIP + 3 } else { TIP + 5 };
            assert_eq!(ask("getSlot").await["result"], newest, "{config}");
            let recent = ask("getLatestBlockhash").await;
            assert_eq!(recent["result"]["value"]["blockhash"], hash(newest), "{config}");
            let last_valid = 465_768_889 + (newest - TIP) + 150;
            assert_eq!(recent["result"]["value"]["lastValidBlockHeight"], last_valid, "{config}");
        }
        for method in ["getBlockHeight", "getEpochInfo"] {
            let answer = call(&engine, method, json!([{ "minContextSlot": TIP + 1 }])).await;
            assert_eq!(answer["error"]["code"], ERR_MIN_CONTEXT_SLOT, "{method}");
            assert_eq!(answer["error"]["data"]["contextSlot"], TIP, "{method}");
        }

        for slot in TIP + 1..=TIP + 5 {
            db.update_tx_verified_status(&result_tests::signature(slot, 0), None).unwrap();
        }
        assert_eq!(call(&engine, "getBlockHeight", json!([])).await["result"], 465_768_894);
    }

    #[tokio::test]
    async fn a_new_transaction_is_built_on_the_newest_recorded_block() {
        // The node names the blockhash of the block right after the skipped slot. While nothing is recorded, that
        // one has to do, but not for a caller who has seen a newer block.
        let (engine, db, _dir) = build_engine(spawn_node(TIP - 3).await);
        db.note_bank_anchor(TIP - 10, 465_768_880, 573_000_000).unwrap();
        let recent = call(&engine, "getLatestBlockhash", json!([])).await;
        assert_eq!(recent["result"]["value"]["blockhash"], hash(TIP - 3), "{recent}");
        let params = json!([{ "minContextSlot": TIP - 1 }]);
        let refused = call(&engine, "getLatestBlockhash", params).await;
        assert_eq!(refused["error"]["code"], ERR_MIN_CONTEXT_SLOT, "{refused}");

        record_chain(&db);
        let newest = json!({ "blockhash": hash(TIP), "lastValidBlockHeight": 465_768_889 + 150 });
        for params in [
            json!([]),
            json!([{ "commitment": "processed" }]),
            json!([{ "commitment": "confirmed" }]),
            json!([{ "commitment": "confirmed", "minContextSlot": TIP }]),
        ] {
            let recent = call(&engine, "getLatestBlockhash", params.clone()).await;
            assert_eq!(recent["result"]["context"]["slot"], TIP, "{params}");
            assert_eq!(recent["result"]["value"], newest, "{params}");
        }
        let page = engine.handle_v1_blockhash(&HeaderMap::new()).await;
        let page = axum::body::to_bytes(page.into_body(), usize::MAX).await.unwrap();
        let page: Value = serde_json::from_slice(&page).unwrap();
        assert_eq!(page["value"], newest, "{page}");
        // The page for our own site is made anew several times a second.
        let limit = tokio::time::Instant::now() + LONG;
        let mut live = call(&engine, "blood_getLive", json!([])).await;
        while live["result"]["blockhash"] != hash(TIP) && tokio::time::Instant::now() < limit {
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
            live = call(&engine, "blood_getLive", json!([])).await;
        }
        assert_eq!(live["result"]["blockhash"], hash(TIP));
        assert_eq!(live["result"]["lastValidBlockHeight"], 465_768_889 + 150);

        engine.set_votor_finalized_slot(TIP - 4);
        let params = json!([{ "commitment": "finalized" }]);
        let finalized = call(&engine, "getLatestBlockhash", params).await;
        assert_eq!(finalized["result"]["context"]["slot"], TIP - 5);
        assert_eq!(
            finalized["result"]["value"],
            json!({ "blockhash": hash(TIP - 5), "lastValidBlockHeight": 465_768_885 + 150 })
        );
    }

    #[tokio::test]
    async fn without_the_node_the_newest_recorded_block_gives_the_blockhash() {
        let (engine, db, _dir) = build_engine(String::new());
        let nothing = call(&engine, "getLatestBlockhash", json!([])).await;
        assert_eq!(nothing["error"]["code"], ERR_SERVER_ERROR);
        record_chain(&db);
        let recent = call(&engine, "getLatestBlockhash", json!([])).await;
        assert_eq!(recent["result"]["value"]["blockhash"], hash(TIP));
        let last_valid = &recent["result"]["value"]["lastValidBlockHeight"];
        assert_eq!(*last_valid, 465_768_889 + 150);

        // One that is about to run out is not handed out.
        let old = StoredBlock {
            slot: TIP + 1,
            blockhash: hash(TIP + 1),
            parent_slot: TIP,
            block_time: unix_now() - BLOCKHASH_MAX_AGE_SECS - 5,
            tx_count: 0,
            signatures: Vec::new(),
        };
        db.put_block_and_txs(&old, &[]).unwrap();
        let nothing = call(&engine, "getLatestBlockhash", json!([])).await;
        assert_eq!(nothing["error"]["code"], ERR_SERVER_ERROR);
    }

    #[tokio::test]
    async fn a_blockhash_that_nobody_can_judge_is_not_called_invalid() {
        let (engine, db, _dir) = build_engine(spawn_node(TIP).await);
        record_chain(&db);
        let known = call(&engine, "isBlockhashValid", json!([hash(TIP - 5)])).await;
        assert_eq!(known["result"]["value"], true);
        assert_eq!(known["result"]["context"]["slot"], TIP);
        // Only ten blocks are recorded, so this one may well be valid.
        let unknown = call(&engine, "isBlockhashValid", json!([hash(5)])).await;
        assert_eq!(unknown["error"]["code"], ERR_SERVER_ERROR);

        record(&db, &(TIP + 1..=TIP + 160).map(|slot| (slot, slot - 1)).collect::<Vec<_>>());
        let validity = |slot| call(&engine, "isBlockhashValid", json!([hash(slot)]));
        assert_eq!(validity(TIP + 10).await["result"]["value"], true);
        assert_eq!(validity(TIP + 9).await["result"]["value"], false);
        assert_eq!(validity(5).await["result"]["value"], false);
        // It may be the one of a block that was missed.
        record(&db, &[(TIP + 171, TIP + 170)]);
        assert_eq!(validity(TIP + 171).await["result"]["value"], true);
        assert_eq!(validity(5).await["error"]["code"], ERR_SERVER_ERROR);
        let wrong = call(&engine, "isBlockhashValid", json!(["abc"])).await;
        assert_eq!(wrong["error"]["code"], ERR_INVALID_PARAMS);
    }

    #[tokio::test]
    async fn no_method_answers_from_before_the_slot_that_the_caller_has_seen() {
        let (engine, db, _dir) = build_engine(spawn_node(TIP).await);
        record_chain(&db);
        let signature = bs58::encode([5u8; 64]).into_string();
        let ask = |method: &'static str, config: Value| {
            let params = match method {
                "getLeaderSchedule" => json!([null, config]),
                "getBlock" => json!([TIP, config]),
                "getBlocks" => json!([TIP - 5, TIP, config]),
                "getBlocksWithLimit" => json!([TIP - 5, 2, config]),
                "getSignatureStatuses" => json!([[signature], config]),
                "getTransaction" => json!([signature, config]),
                _ => json!([config]),
            };
            call(&engine, method, params)
        };
        let methods = [
            "getSlot",
            "getSlotLeader",
            "getStakeMinimumDelegation",
            "getSupply",
            "getVoteAccounts",
            "getBlockProduction",
            "getInflationGovernor",
            "getLeaderSchedule",
            "getBlock",
            "getBlocks",
            "getBlocksWithLimit",
            "getSignatureStatuses",
            "getTransaction",
        ];
        engine.set_votor_finalized_slot(TIP - 4);
        for method in methods {
            for (config, slot) in [
                (json!({ "minContextSlot": TIP + 1 }), TIP),
                (json!({ "commitment": "finalized", "minContextSlot": TIP }), TIP - 4),
            ] {
                let answer = ask(method, config).await;
                assert_eq!(answer["error"]["code"], ERR_MIN_CONTEXT_SLOT, "{method} {answer}");
                assert_eq!(answer["error"]["data"], json!({ "contextSlot": slot }), "{method} {answer}");
            }
            let wrong = ask(method, json!({ "minContextSlot": "soon" })).await;
            assert_eq!(wrong["error"]["code"], ERR_INVALID_PARAMS, "{method} {wrong}");
        }
        assert_eq!(ask("getSlot", json!({ "minContextSlot": TIP })).await["result"], TIP);
        let blocks = ask("getBlocks", json!({ "minContextSlot": TIP })).await;
        assert_eq!(blocks["result"].as_array().map(Vec::len), Some(5), "{blocks}");
    }

    #[tokio::test]
    async fn a_min_context_slot_above_the_chain_is_refused_with_the_slot_of_the_chain() {
        let (engine, db, _dir) = build_engine(spawn_node(TIP).await);
        record_chain(&db);
        for method in ["getBlockHeight", "getEpochInfo", "getLatestBlockhash", "getTransactionCount"] {
            let answer = call(&engine, method, json!([{ "minContextSlot": TIP + 1 }])).await;
            assert_eq!(answer["error"]["code"], ERR_MIN_CONTEXT_SLOT, "{method}");
            assert_eq!(answer["error"]["data"]["contextSlot"], TIP, "{method}");
            let wrong = call(&engine, method, json!([{ "commitment": "soon" }])).await;
            assert_eq!(wrong["error"]["code"], ERR_INVALID_PARAMS, "{method}");
        }
    }

    #[test]
    fn only_a_plain_call_takes_the_short_way() {
        for params in [None, Some("[]"), Some("null"), Some("[null]"), Some("[{}]")] {
            assert!(asks_for_newest(params), "{params:?}");
        }
        assert!(asks_for_newest(Some(r#"[{"commitment":"confirmed"}]"#)));
        assert!(asks_for_newest(Some(r#"[{ "commitment" : "processed" }]"#)));
        for params in [
            r#"[{"commitment":"finalized"}]"#,
            r#"[{"commitment":"soon"}]"#,
            r#"[{"minContextSlot":5}]"#,
            r#"[{"commitment":"confirmed"},1]"#,
            r#"["confirmed"]"#,
        ] {
            assert!(!asks_for_newest(Some(params)), "{params}");
        }
    }
}
