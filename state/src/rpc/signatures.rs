//! `getSignatureStatuses` and `getSignaturesForAddress`: which transactions are on the chain, and how they
//! ended.
//!
//! That a transaction is in a block is known at once, how it ended one to three minutes later, when two others
//! have told the same. On Solana `processed` says less than that: the node has run the transaction itself. So this
//! is its status as soon as our own engine has run the block, a second behind it, with the result that the engine
//! has seen. If the engine is not sure, the status stays null until the two others have spoken, like that of one
//! which has not landed. Every client waits on after that, while an error ends the wait of most. None of them gives
//! the transaction up before its time is over, and the answers about that wait for the results as well (`chain.rs`).
//!
//! Some results never come, for one because the block is from a time when nobody asked for them. Null would
//! then stand until the time is over, and who believes that such a transaction has not landed pays twice. So a
//! call that comes to one of these is refused, and told which ones they are, unless the engine has its word. With
//! `includeUnverified` it gets every transaction that is in a block, without `err` where that is unknown.
//!
//! A list leaves out the newest blocks, whose results are still on their way. Else there would be none for an
//! address that is in every block. It also leaves out a transaction whose result nobody will tell any more, for
//! without `err` it would look like one that went well. The list goes on with the ones before it, and beside the
//! result, in `blood`, stands which ones are missing. With `until` a list has to be complete, because whoever asks
//! for all since the last time never asks for the same slots again. So there it is refused, and so is a first page
//! that would be empty: that one says that the address was never used.

use super::refusal::{Refusal, ERR_MIN_CONTEXT_SLOT};
use super::transactions::memos;
use super::{
    encode_signature, err_option_to_json, param_arr_get, validate_optional_config_arg,
    CommitmentLevel, DispatchOutcome, RpcEngine, RPC_API_VERSION,
};
use crate::db::{StateDb, TxStatus};
use crate::types::{decode_pubkey, decode_signature, StoredTx};
use anyhow::Result;
use serde_json::{json, Map, Value};

const MAX_STATUSES: usize = 256;
const MAX_LISTED: usize = 1_000;

/// So many rows are read for one list. An address that is in more transactions with an unknown result than that, one
/// after the other, is in nearly all of them.
const MOST_READ: usize = 64_000;

/// Solana counts the blocks on top of a transaction no further than that.
const MAX_CONFIRMATIONS: usize = 31;

fn signature_param(value: Option<&Value>) -> Result<Option<[u8; 64]>, Refusal> {
    match value {
        None | Some(Value::Null) => Ok(None),
        Some(text) => match text.as_str().and_then(decode_signature) {
            Some(signature) => Ok(Some(signature)),
            None => Err(Refusal::params("Invalid transaction signature")),
        },
    }
}

fn include_unverified(params: &Value) -> Result<bool, Refusal> {
    validate_optional_config_arg(params, 1).map_err(Refusal::params)?;
    match param_arr_get(params, 1).and_then(|config| config.get("includeUnverified")) {
        None | Some(Value::Null) => Ok(false),
        Some(Value::Bool(include)) => Ok(*include),
        Some(_) => Err(Refusal::params("includeUnverified must be a boolean")),
    }
}

/// The transactions of a call whose result is not known, and is not expected any more.
#[derive(Default)]
struct Open {
    /// The first of them by name.
    named: Vec<Value>,
    count: usize,
}

impl Open {
    fn add(&mut self, signature: &[u8; 64], slot: u64) {
        self.count += 1;
        if self.named.len() < MAX_LISTED {
            self.named.push(json!({ "signature": encode_signature(signature), "slot": slot }));
        }
    }

    /// Which ones they are, and how many if that is more than there are names.
    fn note(self) -> Map<String, Value> {
        let mut note = Map::new();
        if self.count > self.named.len() {
            note.insert("unverifiedCount".to_string(), json!(self.count));
        }
        if self.count > 0 {
            note.insert("unverifiedSignatures".to_string(), Value::Array(self.named));
        }
        note
    }

    fn refuse_unless(self, fine: bool) -> Result<Map<String, Value>, Refusal> {
        if self.count == 0 || fine {
            return Ok(self.note());
        }
        let message = "The transaction is in a block, but it is not known yet how it ended. \
            With includeUnverified it is shown without that";
        Err(Refusal::new(ERR_MIN_CONTEXT_SLOT, message).with(Value::Object(self.note())))
    }
}

fn confirmation_status(slot: u64, finalized: u64) -> &'static str {
    if slot <= finalized {
        "finalized"
    } else {
        "confirmed"
    }
}

/// The transaction, if its block is part of the chain.
pub(super) fn on_chain(db: &StateDb, signature: &[u8; 64]) -> Result<Option<StoredTx>> {
    match db.get_tx(signature)? {
        Some(tx) if db.chain_block(tx.slot)?.is_some() => Ok(Some(tx)),
        _ => Ok(None),
    }
}

/// A status with how the transaction ended, or without that if nobody knows it.
fn status_of(slot: u64, confirmations: Option<usize>, confirmed: &str, ending: Option<Option<String>>) -> Value {
    let mut status = json!({ "slot": slot, "confirmations": confirmations, "confirmationStatus": confirmed });
    match ending {
        Some(err) => {
            let err = err_option_to_json(err);
            status["status"] = if err.is_null() { json!({ "Ok": null }) } else { json!({ "Err": err }) };
            status["err"] = err;
        }
        None => status["execVerified"] = json!(false),
    }
    status
}

/// How many blocks are on top of this one, as Solana counts them: null stands for more than it counts.
fn confirmations(db: &StateDb, slot: u64, finalized: u64) -> Result<Option<usize>> {
    if slot <= finalized {
        return Ok(None);
    }
    Ok(Some(db.chain_blocks(slot + 1, u64::MAX, MAX_CONFIRMATIONS)?.len()))
}

impl RpcEngine {
    pub(super) async fn rpc_get_signature_statuses(
        &self,
        id: Value,
        params: &Value,
    ) -> DispatchOutcome {
        let read = || -> Result<(Vec<[u8; 64]>, bool), Refusal> {
            let list = param_arr_get(params, 0).and_then(Value::as_array);
            let list = list.filter(|list| list.len() <= MAX_STATUSES).ok_or_else(|| {
                Refusal::params(format!("Expected an array of up to {MAX_STATUSES} signatures"))
            })?;
            let signatures = list.iter().map(|text| {
                signature_param(Some(text))?
                    .ok_or_else(|| Refusal::params("Invalid transaction signature"))
            });
            Ok((signatures.collect::<Result<_, _>>()?, include_unverified(params)?))
        };
        let (signatures, include) = match read() {
            Ok(call) => call,
            Err(refusal) => return refusal.outcome(id),
        };
        let finalized = self.chain_slot(CommitmentLevel::Finalized).await;
        self.answer_from_db(id, move |db| {
            let settled = db.settled_slot()?;
            let mut open = Open::default();
            let mut statuses = Vec::with_capacity(signatures.len());
            let mut may_change = false;
            for (signature, tx) in signatures.iter().zip(db.statuses(&signatures)?) {
                let block = tx.as_ref().map(|tx| db.chain_block(tx.slot)).transpose()?.flatten();
                let Some((tx, block)) = tx.zip(block) else {
                    may_change |= !include;
                    statuses.push(Value::Null);
                    continue;
                };
                let TxStatus { slot, place, verified, err } = tx;
                if !verified && !include {
                    may_change = true;
                    if let Some(err) = db.first_word(&block, place) {
                        statuses.push(status_of(slot, Some(0), "processed", Some(err)));
                        continue;
                    }
                    if slot > settled {
                        statuses.push(Value::Null);
                        continue;
                    }
                }
                if !verified {
                    open.add(signature, slot);
                }
                let confirmations = confirmations(db, slot, finalized)?;
                let confirmed = confirmation_status(slot, finalized);
                statuses.push(status_of(slot, confirmations, confirmed, verified.then_some(err)));
            }
            open.refuse_unless(include)?;
            // Null says that the transaction has not landed by this slot. web3.js asks again while the slot is
            // below the one where it saw the nonce of the transaction used, and takes one that is only processed
            // by then for lost.
            let slot = if may_change { settled } else { db.indexed_slot() };
            Ok(json!({
                "context": { "apiVersion": RPC_API_VERSION, "slot": slot },
                "value": statuses,
            }))
        })
        .await
    }

    pub(super) async fn rpc_get_signatures_for_address(
        &self,
        id: Value,
        params: &Value,
    ) -> DispatchOutcome {
        struct Call {
            address: [u8; 32],
            limit: usize,
            before: Option<[u8; 64]>,
            until: Option<[u8; 64]>,
            include: bool,
        }
        let read = || -> Result<Call, Refusal> {
            let address = param_arr_get(params, 0).and_then(Value::as_str).and_then(decode_pubkey);
            let include = include_unverified(params)?;
            let option = |name| param_arr_get(params, 1).and_then(|config| config.get(name));
            let limit = match option("limit") {
                None | Some(Value::Null) => MAX_LISTED,
                Some(limit) => limit
                    .as_u64()
                    .and_then(|limit| usize::try_from(limit).ok())
                    .filter(|limit| (1..=MAX_LISTED).contains(limit))
                    .ok_or_else(|| Refusal::params("limit must be from 1 to 1000"))?,
            };
            Ok(Call {
                address: address.ok_or_else(|| Refusal::params("Invalid Solana address"))?,
                limit,
                before: signature_param(option("before"))?,
                until: signature_param(option("until"))?,
                include,
            })
        };
        let call = match read() {
            Ok(call) => call,
            Err(refusal) => return refusal.outcome(id),
        };
        let mut at = match self.answer_slot(params, 1).await {
            Ok(at) => at,
            Err(refusal) => return refusal.outcome(id),
        };
        let finalized = self.chain_slot(CommitmentLevel::Finalized).await;
        self.answer_from_db_with_note(id, move |db| {
            // An empty list would say that there is nothing older.
            if let Some(before) = &call.before {
                if db.get_tx(before)?.is_none() {
                    return Err(Refusal::params("The transaction of before is not recorded here"));
                }
            }
            if !call.include {
                at.slot = at.slot.min(db.settled_slot()?);
                at.check()?;
            }
            // A page that is not full would say that it is the last one. So what is left out makes room for more.
            let mut wanted = call.limit;
            let rows = loop {
                let (before, until) = (call.before.as_ref(), call.until.as_ref());
                let rows = db.signatures_for_address_up_to(at.slot, &call.address, wanted, before, until)?;
                let known = rows.iter().filter(|tx| tx.exec_verified || call.include).count();
                if known >= call.limit || rows.len() < wanted || wanted >= MOST_READ {
                    break rows;
                }
                wanted *= 2;
            };
            let is_through = rows.len() < wanted;
            let mut open = Open::default();
            let mut list = Vec::with_capacity(call.limit.min(rows.len()));
            for tx in rows {
                if list.len() == call.limit {
                    break;
                }
                if !tx.exec_verified && !call.include {
                    open.add(&tx.signature, tx.slot);
                    continue;
                }
                let memo = db.get_tx(&tx.signature)?.and_then(|tx| memos(&tx.raw));
                let mut entry = json!({
                    "signature": encode_signature(&tx.signature),
                    "slot": tx.slot,
                    "memo": memo,
                    "blockTime": (tx.block_time > 0).then_some(tx.block_time),
                    "confirmationStatus": confirmation_status(tx.slot, finalized),
                });
                if call.include {
                    entry["execVerified"] = json!(tx.exec_verified);
                }
                if tx.exec_verified {
                    entry["err"] = err_option_to_json(tx.err);
                }
                list.push(entry);
            }
            let is_whole_page = is_through || list.len() == call.limit;
            let says_never_used = list.is_empty() && call.before.is_none();
            let is_fine = is_whole_page && !says_never_used && call.until.is_none();
            Ok((Value::Array(list), open.refuse_unless(is_fine)?))
        })
        .await
    }
}

#[cfg(test)]
mod tests {
    use super::super::chain::tests::{build_engine, call, hash};
    use super::*;
    use crate::db::effects::tests::{effect, frame, put_effects};
    use crate::db::effects::Effect;
    use crate::db::JustRun;
    use crate::types::{encode_pubkey, StoredBlock, MEMO_V2_PROGRAM_ID};

    const SLOT: u64 = 487_790_400;
    const TIME: i64 = 1_798_632_800;
    const PAYER: [u8; 32] = [0x41; 32];

    /// A transaction of `PAYER` with a memo, or without one.
    fn tx(slot: u64, index: u32, result: Option<Result<(), &str>>, memo: Option<&[u8]>) -> StoredTx {
        let mut signature = [index as u8 + 1; 64];
        signature[..8].copy_from_slice(&slot.to_le_bytes());
        let mut raw = vec![1];
        raw.extend(signature);
        raw.extend([1, 0, 1, 2]);
        raw.extend(PAYER);
        raw.extend(MEMO_V2_PROGRAM_ID);
        raw.extend([0; 32]);
        raw.push(u8::from(memo.is_some()));
        if let Some(memo) = memo {
            raw.extend([1, 0, memo.len() as u8]);
            raw.extend(memo);
        }
        StoredTx {
            signature,
            slot,
            tx_index: index,
            block_time: TIME + slot as i64,
            fee: 5_000,
            err: result.and_then(|result| result.err().map(str::to_string)),
            signers: vec![PAYER],
            writable: vec![PAYER],
            programs: vec![MEMO_V2_PROGRAM_ID],
            raw,
            exec_verified: result.is_some(),
        }
    }

    fn put(db: &StateDb, slot: u64, parent: u64, txs: &[StoredTx]) {
        let block = StoredBlock {
            slot,
            blockhash: hash(slot),
            parent_slot: parent,
            block_time: TIME + slot as i64,
            tx_count: txs.len() as u32,
            signatures: txs.iter().map(|tx| encode_signature(&tx.signature)).collect(),
        };
        db.put_block_and_txs(&block, txs).unwrap();
    }

    /// Our engine has run a block, and says this of its transactions.
    fn run(db: &StateDb, slot: u64, said: &[(&StoredTx, Effect<'_>)]) {
        let said: Vec<_> = said.iter().map(|(tx, effect)| (tx.signature, effect.clone())).collect();
        let blockhash = decode_pubkey(&hash(slot)).unwrap();
        db.hear(&JustRun::new(slot, frame(2, [slot, slot - 1], blockhash, &said))).unwrap().unwrap();
    }

    /// What a transaction does that pays its fee and nothing else.
    fn pays(err: Option<&'static str>) -> Effect<'static> {
        Effect { err, ..effect(&[1_000_000, 1], &[(0, 995_000)]) }
    }

    fn names(txs: &[&StoredTx]) -> Vec<String> {
        txs.iter().map(|tx| encode_signature(&tx.signature)).collect()
    }

    fn listed(answer: &Value) -> Vec<String> {
        let list = answer["result"].as_array().unwrap_or_else(|| panic!("{answer}"));
        list.iter().map(|entry| entry["signature"].as_str().unwrap().to_string()).collect()
    }

    #[tokio::test]
    async fn a_status_counts_the_blocks_on_top_until_the_transaction_is_final() {
        let (engine, db, _dir) = build_engine(String::new());
        let failed = r#"{"InstructionError":[0,{"Custom":1}]}"#;
        let (fine, bad) = (tx(SLOT, 0, Some(Ok(())), None), tx(SLOT + 2, 0, Some(Err(failed)), None));
        put(&db, SLOT, SLOT - 1, &[fine.clone()]);
        put(&db, SLOT + 2, SLOT, &[bad.clone()]);
        put(&db, SLOT + 3, SLOT + 2, &[]);
        engine.set_votor_finalized_slot(SLOT);
        let ask = || call(&engine, "getSignatureStatuses", json!([names(&[&fine, &bad])]));
        let err = json!({ "InstructionError": [0, { "Custom": 1 }] });
        let answer = ask().await;
        assert_eq!(answer["result"]["context"]["slot"], SLOT + 3);
        assert_eq!(
            answer["result"]["value"],
            json!([
                {
                    "slot": SLOT,
                    "confirmations": null,
                    "confirmationStatus": "finalized",
                    "err": null,
                    "status": { "Ok": null },
                },
                {
                    "slot": SLOT + 2,
                    "confirmations": 1,
                    "confirmationStatus": "confirmed",
                    "err": err,
                    "status": { "Err": err },
                },
            ])
        );
        for slot in SLOT + 4..SLOT + 34 {
            put(&db, slot, slot - 1, &[]);
        }
        assert_eq!(ask().await["result"]["value"][1]["confirmations"], 31);
        put(&db, SLOT + 34, SLOT + 33, &[]);
        let answer = ask().await;
        assert_eq!(answer["result"]["value"][1]["confirmations"], Value::Null, "32 blocks later it is final in any case");
        assert_eq!(answer["result"]["value"][1]["confirmationStatus"], "finalized");

        let none = call(&engine, "getSignatureStatuses", json!([[]])).await;
        assert_eq!(none["result"]["value"], json!([]));
        let too_many = vec![encode_signature(&[1; 64]); 257];
        for wrong in [json!([]), json!([["abc"]]), json!([[5]]), json!([[null]]), json!([too_many])] {
            let refused = call(&engine, "getSignatureStatuses", wrong).await;
            assert_eq!(refused["error"]["code"], -32602, "{refused}");
        }
    }

    #[tokio::test]
    async fn a_young_transaction_is_told_by_the_word_of_our_engine() {
        let (engine, db, _dir) = build_engine(String::new());
        let failed = r#"{"InstructionError":[0,{"Custom":1}]}"#;
        let [fine, bad, unsure] = [0, 1, 2].map(|index| tx(SLOT, index, None, None));
        put(&db, SLOT, SLOT - 1, &[fine.clone(), bad.clone(), unsure.clone()]);
        engine.set_votor_finalized_slot(SLOT);
        let ask = |tx: &StoredTx, commitment: &str| {
            let params = json!([encode_signature(&tx.signature), { "commitment": commitment }]);
            let engine = &engine;
            async move { call(engine, "getTransaction", params).await }
        };
        assert_eq!(ask(&fine, "confirmed").await["result"]["meta"], Value::Null);

        run(&db, SLOT, &[(&fine, pays(None)), (&bad, pays(Some(failed)))]);
        let err = json!({ "InstructionError": [0, { "Custom": 1 }] });
        for (tx, err) in [(&fine, Value::Null), (&bad, err.clone())] {
            let answer = ask(tx, "confirmed").await;
            let meta = &answer["result"]["meta"];
            assert_eq!([&meta["err"], &meta["fee"]], [&err, &json!(5_000)]);
            assert_eq!([&meta["preBalances"], &meta["postBalances"]], [&json!([1_000_000, 1]), &json!([995_000, 1])]);
            // The note says that nobody has held them against the chain yet.
            let note = json!({ "engine": { "transactions": 1, "balancesCheckedBetweenSlots": null } });
            assert_eq!(answer["blood"], note);
            // Whoever wants to be certain waits.
            assert_eq!(ask(tx, "finalized").await["result"], Value::Null);
        }
        assert_eq!(ask(&unsure, "confirmed").await["result"]["meta"], Value::Null);
        let metas = |block: &Value| {
            let txs = block["result"]["transactions"].as_array().unwrap_or_else(|| panic!("{block}"));
            txs.iter().map(|tx| !tx["meta"].is_null()).collect::<Vec<_>>()
        };
        for (commitment, known) in [("confirmed", [true, true, false]), ("finalized", [false; 3])] {
            let block = call(&engine, "getBlock", json!([SLOT, { "commitment": commitment }])).await;
            assert_eq!(metas(&block), known, "{commitment}");
        }

        // Nobody believes the engine while another run has come to something else.
        db.set_engine_wrong(true);
        assert_eq!(ask(&fine, "confirmed").await["result"]["meta"], Value::Null);
        db.set_engine_wrong(false);
        // The others say that this one went well: then it is not known what it did.
        db.update_tx_verified_status(&bad.signature, None).unwrap();
        for commitment in ["confirmed", "finalized"] {
            let meta = &ask(&bad, commitment).await["result"]["meta"];
            assert_eq!([&meta["err"], &meta["preBalances"]], [&Value::Null, &json!([])], "{commitment}");
        }
        // What is held against the chain takes the place of its word.
        put_effects(&db, SLOT, &[pays(None)], &[true]);
        let answer = ask(&fine, "confirmed").await;
        assert_eq!(answer["blood"]["engine"]["balancesCheckedBetweenSlots"], Value::Null, "nobody else has told it yet");
        db.update_tx_verified_status(&fine.signature, None).unwrap();
        let answer = ask(&fine, "finalized").await;
        assert_eq!(answer["blood"]["engine"]["balancesCheckedBetweenSlots"], json!([SLOT - 1, SLOT]));
        assert_eq!(answer["result"]["meta"]["postBalances"], json!([995_000, 1]));
    }

    /// Before, whoever asked heard nothing until two others had told the result.
    #[tokio::test]
    async fn a_status_is_processed_as_soon_as_our_own_engine_has_run_the_block() {
        let (engine, db, _dir) = build_engine(String::new());
        let failed = r#"{"InstructionError":[0,{"Custom":1}]}"#;
        let [fine, bad, unsure, untold] = [0, 1, 2, 3].map(|index| tx(SLOT + 1, index, None, None));
        put(&db, SLOT, SLOT - 1, &[]);
        put(&db, SLOT + 1, SLOT, &[fine.clone(), bad.clone(), unsure.clone(), untold.clone()]);
        put(&db, SLOT + 2, SLOT + 1, &[]);
        let ask = |txs: &[&StoredTx], config: Value| {
            call(&engine, "getSignatureStatuses", json!([names(txs), config]))
        };
        let all = [&fine, &bad, &unsure, &untold];
        assert_eq!(ask(&all, json!({})).await["result"]["value"], json!([null, null, null, null]));

        // What it says of the third one cannot be true.
        let wrong = effect(&[1_000_000, 1], &[(0, 994_000)]);
        run(&db, SLOT + 1, &[(&fine, pays(None)), (&bad, pays(Some(failed))), (&unsure, wrong)]);
        let err = json!({ "InstructionError": [0, { "Custom": 1 }] });
        let status = |err: &Value, status: Value| {
            json!({
                "slot": SLOT + 1,
                "confirmations": 0,
                "confirmationStatus": "processed",
                "err": err,
                "status": status,
            })
        };
        let went_well = status(&Value::Null, json!({ "Ok": null }));
        let processed = json!([went_well, status(&err, json!({ "Err": err })), null, null]);
        let told = ask(&all, json!({ "searchTransactionHistory": true })).await;
        assert_eq!(told["result"]["value"], processed);
        // By the slot of an answer everything in it is certain. web3.js takes one that is not confirmed by the slot
        // where its nonce was used for lost.
        assert_eq!(told["result"]["context"]["slot"], SLOT);
        assert_eq!(ask(&[&fine], json!({})).await["result"]["context"]["slot"], SLOT);
        let with = &ask(&[&fine], json!({ "includeUnverified": true })).await["result"]["value"][0];
        assert_eq!((&with["execVerified"], with.get("err")), (&json!(false), None));

        // Only the two others can make more of it, no matter how old it is.
        for slot in SLOT + 3..SLOT + 50 {
            put(&db, slot, slot - 1, &[]);
        }
        engine.set_votor_finalized_slot(SLOT + 40);
        assert_eq!(ask(&all, json!({})).await["result"]["value"], processed);
        db.update_tx_verified_status(&fine.signature, None).unwrap();
        db.update_tx_verified_status(&bad.signature, Some(failed.to_string())).unwrap();
        let told = ask(&[&fine, &bad], json!({})).await;
        assert_eq!(told["result"]["context"]["slot"], SLOT + 49);
        for (n, err) in [Value::Null, err].into_iter().enumerate() {
            let status = &told["result"]["value"][n];
            assert_eq!((&status["confirmationStatus"], &status["err"]), (&json!("finalized"), &err));
        }
    }

    #[tokio::test]
    async fn a_processed_transaction_has_not_landed_if_the_chain_leaves_its_block() {
        let (engine, db, _dir) = build_engine(String::new());
        let (dropped, kept) = (tx(SLOT + 1, 0, None, None), tx(SLOT + 2, 0, None, None));
        put(&db, SLOT, SLOT - 1, &[]);
        put(&db, SLOT + 1, SLOT, &[dropped.clone()]);
        run(&db, SLOT + 1, &[(&dropped, pays(None))]);
        let ask = || async {
            let both = json!([names(&[&dropped, &kept])]);
            let value = call(&engine, "getSignatureStatuses", both).await["result"]["value"].clone();
            [0, 1].map(|n| value[n]["confirmationStatus"].clone())
        };
        assert_eq!(ask().await, [json!("processed"), Value::Null]);
        // The chain goes on from the block below.
        put(&db, SLOT + 2, SLOT, &[kept.clone()]);
        run(&db, SLOT + 2, &[(&kept, pays(None))]);
        assert_eq!(ask().await, [Value::Null, json!("processed")]);
    }

    #[tokio::test]
    async fn a_transaction_of_a_block_that_the_chain_left_has_not_landed() {
        let (engine, db, _dir) = build_engine(String::new());
        let (dropped, kept) = (tx(SLOT + 1, 0, Some(Ok(())), None), tx(SLOT + 2, 0, Some(Ok(())), None));
        put(&db, SLOT, SLOT - 1, &[]);
        put(&db, SLOT + 1, SLOT, &[dropped.clone()]);
        let list = || call(&engine, "getSignaturesForAddress", json!([encode_pubkey(&PAYER)]));
        assert_eq!(listed(&list().await), names(&[&dropped]));
        // The chain goes on from the block below.
        put(&db, SLOT + 2, SLOT, &[kept.clone()]);
        assert_eq!(listed(&list().await), names(&[&kept]));
        let statuses = call(&engine, "getSignatureStatuses", json!([names(&[&dropped, &kept])])).await;
        assert_eq!(statuses["result"]["value"][0], Value::Null);
        assert_eq!(statuses["result"]["value"][1]["slot"], SLOT + 2);
        let gone = call(&engine, "getTransaction", json!([names(&[&dropped])[0]])).await;
        assert_eq!(gone["result"], Value::Null);
    }

    #[tokio::test]
    async fn the_transactions_of_an_address_are_listed_as_solana_lists_them() {
        let (engine, db, _dir) = build_engine(String::new());
        let failed = r#"{"InstructionError":[0,"InvalidArgument"]}"#;
        let old = tx(SLOT, 0, Some(Ok(())), Some(b"gm"));
        let bad = tx(SLOT, 1, Some(Err(failed)), Some(&[0xff, 0xfe]));
        let new = tx(SLOT + 1, 0, Some(Ok(())), None);
        put(&db, SLOT, SLOT - 1, &[old.clone(), bad.clone()]);
        put(&db, SLOT + 1, SLOT, &[new.clone()]);
        engine.set_votor_finalized_slot(SLOT);
        let ask = |config: Value| {
            call(&engine, "getSignaturesForAddress", json!([encode_pubkey(&PAYER), config]))
        };
        assert_eq!(
            ask(json!({})).await["result"],
            json!([
                {
                    "signature": encode_signature(&new.signature),
                    "slot": SLOT + 1,
                    "err": null,
                    "memo": null,
                    "blockTime": new.block_time,
                    "confirmationStatus": "confirmed",
                },
                {
                    "signature": encode_signature(&bad.signature),
                    "slot": SLOT,
                    "err": { "InstructionError": [0, "InvalidArgument"] },
                    "memo": "[2] (unparseable)",
                    "blockTime": bad.block_time,
                    "confirmationStatus": "finalized",
                },
                {
                    "signature": encode_signature(&old.signature),
                    "slot": SLOT,
                    "err": null,
                    "memo": "[2] gm",
                    "blockTime": old.block_time,
                    "confirmationStatus": "finalized",
                },
            ])
        );
        let finalized = ask(json!({ "commitment": "finalized" })).await;
        assert_eq!(listed(&finalized), names(&[&bad, &old]));
        let name = |tx: &StoredTx| encode_signature(&tx.signature);
        let page = ask(json!({ "before": name(&new), "until": name(&old) })).await;
        assert_eq!(listed(&page), names(&[&bad]));
        // A cursor above the commitment does not bring back what is not final yet.
        let page = ask(json!({ "before": name(&new), "commitment": "finalized", "limit": 1 })).await;
        assert_eq!(listed(&page), names(&[&bad]));

        // An empty page would say that there is nothing before a transaction that nobody here knows.
        let unknown = encode_signature(&[9; 64]);
        for (config, code) in [
            (json!({ "before": unknown }), -32602),
            (json!({ "before": "abc" }), -32602),
            (json!({ "limit": 0 }), -32602),
            (json!({ "limit": 1_001 }), -32602),
            (json!({ "limit": "5" }), -32602),
            (json!({ "includeUnverified": 1 }), -32602),
            (json!({ "minContextSlot": SLOT + 9 }), -32016),
        ] {
            assert_eq!(ask(config.clone()).await["error"]["code"], code, "{config}");
        }
        assert_eq!(listed(&ask(json!({ "until": unknown })).await).len(), 3);
        let wrong = call(&engine, "getSignaturesForAddress", json!(["abc"])).await;
        assert_eq!(wrong["error"]["code"], -32602);
    }

    #[tokio::test]
    async fn a_status_is_null_until_its_result_is_told_and_refused_when_nobody_tells_it() {
        let (engine, db, _dir) = build_engine(String::new());
        let (known, open) = (tx(SLOT, 0, Some(Ok(())), None), tx(SLOT + 1, 0, None, None));
        put(&db, SLOT, SLOT - 1, &[known.clone()]);
        put(&db, SLOT + 1, SLOT, &[open.clone()]);
        put(&db, SLOT + 2, SLOT + 1, &[]);
        let ask = |txs: &[&StoredTx], config: Value| {
            call(&engine, "getSignatureStatuses", json!([names(txs), config]))
        };
        let both = ask(&[&known, &open], json!({})).await;
        assert_eq!(both["result"]["value"][0]["err"], Value::Null);
        assert_eq!(both["result"]["value"][0]["slot"], SLOT);
        assert_eq!(both["result"]["value"][1], Value::Null);
        assert_eq!(both["result"]["context"]["slot"], SLOT);
        let alone = ask(&[&known], json!({})).await;
        assert_eq!(alone["result"]["context"]["slot"], SLOT + 2);
        let with = ask(&[&known, &open], json!({ "includeUnverified": true })).await;
        assert_eq!(with["result"]["value"][1]["slot"], SLOT + 1);
        assert_eq!(with["result"]["value"][1].get("err"), None);
        assert_eq!(with["result"]["value"][1]["execVerified"], false);
        assert_eq!(with["result"]["context"]["slot"], SLOT + 2);

        // Null would now say that it has not landed.
        put(&db, SLOT + 1_500, SLOT + 2, &[]);
        let refused = ask(&[&known, &open], json!({})).await;
        assert_eq!(refused["error"]["code"], -32016);
        assert_eq!(
            refused["error"]["data"]["unverifiedSignatures"],
            json!([{ "signature": encode_signature(&open.signature), "slot": SLOT + 1 }])
        );
        // The word of the engine is better than none.
        run(&db, SLOT + 1, &[(&open, pays(None))]);
        let told = ask(&[&known, &open], json!({})).await;
        assert_eq!(told["result"]["value"][1]["confirmationStatus"], "processed");
        db.update_tx_verified_status(&open.signature, None).unwrap();
        let told = ask(&[&known, &open], json!({})).await;
        assert_eq!(told["result"]["value"][1]["status"], json!({ "Ok": null }));
    }

    /// Whether the time of a transaction is over, as web3.js and `solana program deploy` find it out, @solana/kit,
    /// and the other commands of Solana.
    async fn is_over(engine: &RpcEngine, blockhash: &Value, last_valid: u64) -> [bool; 3] {
        let config = json!({ "commitment": "confirmed" });
        let height = call(engine, "getBlockHeight", json!([config])).await;
        let info = call(engine, "getEpochInfo", json!([config])).await;
        let valid = call(engine, "isBlockhashValid", json!([blockhash, config])).await;
        [
            height["result"].as_u64().unwrap() > last_valid,
            info["result"]["blockHeight"].as_u64().unwrap() > last_valid,
            !valid["result"]["value"].as_bool().unwrap(),
        ]
    }

    #[tokio::test]
    async fn no_client_gives_up_a_transaction_whose_result_is_on_its_way() {
        let (engine, db, _dir) = build_engine(String::new());
        put(&db, SLOT, SLOT - 1, &[]);
        db.note_bank_anchor(SLOT, 465_789_280, 573_000_000).unwrap();
        let recent = &call(&engine, "getLatestBlockhash", json!([])).await["result"]["value"];
        let last_valid = recent["lastValidBlockHeight"].as_u64().unwrap();
        assert_eq!(last_valid, 465_789_280 + 150);
        let (landed, lost) = (tx(SLOT + 1, 0, None, None), tx(SLOT + 1, 1, None, None));
        put(&db, SLOT + 1, SLOT, &[landed.clone()]);
        let statuses = || async {
            let both = json!([names(&[&landed, &lost])]);
            call(&engine, "getSignatureStatuses", both).await["result"]["value"].clone()
        };
        // By the newest block their time is over since 250 blocks.
        for slot in SLOT + 2..=SLOT + 400 {
            put(&db, slot, slot - 1, &[]);
        }
        assert_eq!(statuses().await, json!([null, null]));
        assert_eq!(is_over(&engine, &recent["blockhash"], last_valid).await, [false; 3]);

        db.update_tx_verified_status(&landed.signature, None).unwrap();
        let told = statuses().await;
        assert_eq!(told[0]["status"], json!({ "Ok": null }));
        assert_eq!(told[1], Value::Null);
        assert_eq!(is_over(&engine, &recent["blockhash"], last_valid).await, [true; 3]);
    }

    #[tokio::test]
    async fn a_list_leaves_out_what_is_not_known_goes_on_below_it_and_says_so() {
        let (engine, db, _dir) = build_engine(String::new());
        let put_block = |slot: u64, results: &[bool]| -> Vec<StoredTx> {
            let result = |known: &bool| known.then_some(Ok(()));
            let txs = results.iter().zip(0..).map(|(known, index)| tx(slot, index, result(known), None));
            let txs: Vec<_> = txs.collect();
            put(&db, slot, slot - 1, &txs);
            txs
        };
        let old = put_block(SLOT, &[true, true]);
        let open = put_block(SLOT + 1, &[false, false, false]);
        let mixed = put_block(SLOT + 2, &[true, false, true]);
        put(&db, SLOT + 1_500, SLOT + 2, &[]);
        let list = |config: Value| {
            call(&engine, "getSignaturesForAddress", json!([encode_pubkey(&PAYER), config]))
        };
        let missing = |txs: &[&StoredTx]| -> Value {
            let name = |tx: &&StoredTx| json!({ "signature": encode_signature(&tx.signature), "slot": tx.slot });
            json!({ "unverifiedSignatures": txs.iter().map(name).collect::<Vec<_>>() })
        };
        let all = list(json!({})).await;
        assert_eq!(listed(&all), names(&[&mixed[2], &mixed[0], &old[1], &old[0]]));
        assert_eq!(all["blood"], missing(&[&mixed[1], &open[2], &open[1], &open[0]]));
        // A page that is not full is the last one for many. So it is filled up with what comes after the gap, and
        // names only what lies between its own rows.
        let first = list(json!({ "limit": 2 })).await;
        assert_eq!(listed(&first), names(&[&mixed[2], &mixed[0]]));
        assert_eq!(first["blood"], missing(&[&mixed[1]]));
        let next = list(json!({ "limit": 2, "before": names(&[&mixed[0]])[0] })).await;
        assert_eq!(listed(&next), names(&[&old[1], &old[0]]));
        assert_eq!(next["blood"], missing(&[&open[2], &open[1], &open[0]]));
        let last = list(json!({ "limit": 2, "before": names(&[&old[0]])[0] })).await;
        assert_eq!((listed(&last), last.get("blood")), (vec![], None));
        // Nothing is missing from a list that shows them all.
        let shown = list(json!({ "includeUnverified": true })).await;
        assert_eq!((listed(&shown).len(), shown.get("blood")), (8, None));

        // Whoever asks for all since the last time would never hear of them.
        let since = list(json!({ "until": names(&[&old[1]])[0] })).await;
        assert_eq!(since["error"]["code"], -32016);
        assert_eq!(since["error"]["data"], missing(&[&mixed[1], &open[2], &open[1], &open[0]]));
        let newer = list(json!({ "until": names(&[&mixed[1]])[0] })).await;
        assert_eq!(listed(&newer), names(&[&mixed[2]]));
        // The end of the list with nothing but them. An empty first page would say that nobody used the address.
        let other = [0x42; 32];
        let mut only = tx(SLOT + 1_501, 0, None, None);
        only.signers = vec![other];
        only.writable = vec![other];
        put(&db, SLOT + 1_501, SLOT + 1_500, &[only.clone()]);
        put(&db, SLOT + 3_001, SLOT + 1_501, &[]);
        let never = call(&engine, "getSignaturesForAddress", json!([encode_pubkey(&other)])).await;
        assert_eq!((&never["error"]["code"], &never["error"]["data"]), (&json!(-32016), &missing(&[&only])));
    }

    #[tokio::test]
    async fn a_list_ends_before_the_blocks_whose_results_are_on_their_way() {
        let (engine, db, _dir) = build_engine(String::new());
        let (known, open) = (tx(SLOT, 0, Some(Ok(())), None), tx(SLOT + 1, 0, None, None));
        put(&db, SLOT, SLOT - 1, &[known.clone()]);
        put(&db, SLOT + 1, SLOT, &[open.clone()]);
        let list = |config: Value| {
            call(&engine, "getSignaturesForAddress", json!([encode_pubkey(&PAYER), config]))
        };
        assert_eq!(listed(&list(json!({})).await), names(&[&known]));
        // Who needs the newer slot is told that the list does not reach it.
        let refused = list(json!({ "minContextSlot": SLOT + 1 })).await;
        assert_eq!(refused["error"]["code"], -32016);
        assert_eq!(refused["error"]["data"]["contextSlot"], SLOT);

        let all = list(json!({ "includeUnverified": true })).await;
        assert_eq!(listed(&all), names(&[&open, &known]));
        assert_eq!(all["result"][0].get("err"), None);
        assert_eq!(all["result"][0]["execVerified"], false);
        assert_eq!(all["result"][1]["execVerified"], true);

        // After five minutes nobody will tell how it ended.
        put(&db, SLOT + 1_502, SLOT + 1, &[]);
        let refuses = |refused: Value| {
            assert_eq!(refused["error"]["code"], -32016);
            assert_eq!(
                refused["error"]["data"]["unverifiedSignatures"],
                json!([{ "signature": encode_signature(&open.signature), "slot": SLOT + 1 }])
            );
        };
        assert_eq!(listed(&list(json!({})).await), names(&[&known]));
        let older = list(json!({ "before": encode_signature(&open.signature) })).await;
        assert_eq!(listed(&older), names(&[&known]));

        let new = tx(SLOT + 1_503, 0, Some(Ok(())), None);
        put(&db, SLOT + 1_503, SLOT + 1_502, &[new.clone()]);
        assert_eq!(listed(&list(json!({})).await), names(&[&new, &known]));
        refuses(list(json!({ "until": encode_signature(&known.signature) })).await);
        assert_eq!(listed(&list(json!({ "until": encode_signature(&open.signature) })).await), names(&[&new]));
        let all = list(json!({ "includeUnverified": true })).await;
        assert_eq!(listed(&all), names(&[&new, &open, &known]));
    }
}
