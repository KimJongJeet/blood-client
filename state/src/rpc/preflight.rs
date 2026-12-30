//! What `sendTransaction` holds against a transaction before it goes out. Every node of Solana does that unless
//! `skipPreflight` is true.
//!
//! The signatures are the node's part, it sends nothing that is not signed. What is left is a transaction that is on
//! the chain already, one whose blockhash ran out, and one that fails in the engine. Only what is certain counts:
//! whatever may land goes out.

use super::chain::BLOCKHASH_LIFE;
use super::refusal::Refusal;
use super::signatures::on_chain;
use super::{RpcEngine, ERR_SEND_ERROR};
use crate::db::{BlockhashAge, StateDb};
use crate::solana::parse_transaction_with_lookup;
use anyhow::Result;
use serde_json::{json, Value};
use std::sync::Arc;
use std::time::Duration;
use tokio::time::timeout;

/// So long a transaction waits for its trial. Then it goes out without one.
const TRIAL_TIME: Duration = Duration::from_secs(1);

/// So far may the engine be behind our newest block. After a start it runs the last minutes first, and what it is sure
/// of then is old: it does not know yet who has been given money meanwhile.
const BEHIND_SLOTS: u64 = 8;

/// So many blocks back a blockhash is looked for. One that is not among them may be newer than our newest block, or
/// the value of a nonce.
const BLOCKS_LOOKED_AT: u64 = 1_000;

/// Solana's words for its errors. Programs look for some of them in the message.
const WORDS: [(&str, &str); 18] = [
    ("AccountNotFound", "Attempt to debit an account but found no record of a prior credit."),
    ("ProgramAccountNotFound", "Attempt to load a program that does not exist"),
    ("InsufficientFundsForFee", "Insufficient funds for fee"),
    ("InvalidAccountForFee", "This account may not be used to pay transaction fees"),
    ("AlreadyProcessed", "This transaction has already been processed"),
    ("BlockhashNotFound", "Blockhash not found"),
    ("InvalidArgument", "invalid program argument"),
    ("InvalidInstructionData", "invalid instruction data"),
    ("InvalidAccountData", "invalid account data for instruction"),
    ("InsufficientFunds", "insufficient funds for instruction"),
    ("IncorrectProgramId", "incorrect program id for instruction"),
    ("MissingRequiredSignature", "missing required signature for instruction"),
    ("AccountAlreadyInitialized", "instruction requires an uninitialized account"),
    ("UninitializedAccount", "instruction requires an initialized account"),
    ("NotEnoughAccountKeys", "insufficient account keys for instruction"),
    ("MissingAccount", "An account required by the instruction is missing"),
    ("ComputationalBudgetExceeded", "Computational budget exceeded"),
    ("ProgramFailedToComplete", "Program failed to complete"),
];

fn words(err: &Value) -> String {
    if let Some([index, err]) = err["InstructionError"].as_array().map(Vec::as_slice) {
        return format!("Error processing Instruction {index}: {}", words(err));
    }
    if let Some(code) = err["Custom"].as_u64() {
        return format!("custom program error: {code:#x}");
    }
    let known = WORDS.iter().find(|(name, _)| err.as_str() == Some(name));
    known.map_or_else(|| err.to_string(), |(_, words)| words.to_string())
}

/// In the form of a node of Solana. `trial` is what the engine says, if it ran.
fn refusal(err: Value, trial: &Value) -> Refusal {
    let message = format!("Transaction simulation failed: {}", words(&err));
    let logs = trial["logs"].as_array().cloned().unwrap_or_default();
    Refusal::new(ERR_SEND_ERROR, message).with(json!({
        "accounts": null,
        "err": err,
        "innerInstructions": null,
        "loadedAccountsDataSize": trial["loadedAccountsDataSize"].as_u64().unwrap_or(0),
        "logs": logs,
        "replacementBlockhash": null,
        "returnData": trial["returnData"],
        "unitsConsumed": trial["unitsConsumed"].as_u64().unwrap_or(0),
    }))
}

/// What the recorded blocks have against the transaction.
fn cannot_land(db: &StateDb, wire: &[u8], signature: &[u8; 64]) -> Result<Option<&'static str>> {
    if on_chain(db, signature)?.is_some() {
        return Ok(Some("AlreadyProcessed"));
    }
    let Some(tx) = parse_transaction_with_lookup(wire, |_| None) else {
        return Ok(None);
    };
    let age = db.blockhash_age(&tx.recent_blockhash, db.indexed_slot(), BLOCKS_LOOKED_AT)?;
    let is_over = matches!(age, BlockhashAge::Blocks(age) if age > BLOCKHASH_LIFE);
    Ok(is_over.then_some("BlockhashNotFound"))
}

impl RpcEngine {
    /// Refuses a transaction that will not land.
    pub(super) async fn preflight(&self, wire: &[u8], signature: [u8; 64]) -> Result<(), Refusal> {
        let look = || {
            let (db, wire) = (Arc::clone(&self.db), wire.to_vec());
            tokio::task::spawn_blocking(move || cannot_land(&db, &wire, &signature))
        };
        if let Ok(Ok(Some(err))) = look().await {
            return Err(refusal(json!(err), &Value::Null));
        }
        let trial = self.post_node_json("/market/rpc/simulate", "application/octet-stream", wire.to_vec(), true);
        let Ok(Some(trial)) = timeout(TRIAL_TIME, trial).await else {
            return Ok(());
        };
        let is_new = trial["slot"].as_u64().is_some_and(|slot| slot + BEHIND_SLOTS >= self.db.indexed_slot());
        if !is_new || trial["sure"].as_bool() != Some(true) || trial["err"].is_null() {
            return Ok(());
        }
        // Maybe it landed in this very moment, and fails because it went through before.
        let err = match look().await {
            Ok(Ok(Some(err))) => json!(err),
            _ => trial["err"].clone(),
        };
        Err(refusal(err, &trial))
    }
}

#[cfg(test)]
mod tests {
    use super::super::chain::tests::{build_engine, call, hash, record};
    use super::*;
    use crate::db::result_tests;
    use crate::types::{encode_signature, SYSTEM_PROGRAM_ID};
    use axum::body::Bytes;
    use axum::routing::post;
    use axum::{Json, Router};
    use base64::engine::general_purpose::STANDARD as BASE64;
    use base64::Engine;
    use std::sync::Mutex;

    const TIP: u64 = 487_770_300;

    /// 200 blocks in a row.
    fn record_chain(db: &StateDb) {
        for slot in TIP - 199..=TIP {
            record(db, &[(slot, slot - 1)]);
        }
    }

    /// A transaction without instructions on the blockhash of this slot.
    fn transaction(signature: u8, slot: u64) -> Vec<u8> {
        let mut wire = vec![1];
        wire.extend([signature; 64]);
        wire.extend([1, 0, 1, 2]);
        wire.extend([0x99; 32]);
        wire.extend(SYSTEM_PROGRAM_ID);
        wire.extend(crate::types::decode_pubkey(&hash(slot)).unwrap());
        wire.push(0);
        wire
    }

    /// A node that takes every transaction, and an engine that says this about it. Gives what was sent.
    async fn node(trial: Value, wait: Duration) -> (String, Arc<Mutex<Vec<Vec<u8>>>>) {
        let sent = Arc::new(Mutex::new(Vec::new()));
        let taken = Arc::clone(&sent);
        let router = Router::new()
            .route(
                "/market/rpc/simulate",
                post(move || async move {
                    tokio::time::sleep(wait).await;
                    Json(trial)
                }),
            )
            .route(
                "/send",
                post(move |body: Bytes| async move {
                    taken.lock().unwrap().push(body.to_vec());
                    Json(json!({ "ok": true }))
                }),
            );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        tokio::spawn(async move { axum::serve(listener, router).await });
        (url, sent)
    }

    fn fails(sure: bool) -> Value {
        json!({
            "slot": TIP, "sure": sure, "err": { "InstructionError": [2, { "Custom": 6001 }] },
            "logs": ["Program log: slippage"], "unitsConsumed": 1_500, "returnData": null,
        })
    }

    #[tokio::test]
    async fn a_transaction_that_fails_for_sure_goes_out_only_if_the_caller_wants_it() {
        let quick = Duration::ZERO;
        let (url, sent) = node(fails(true), quick).await;
        let (engine, db, _dir) = build_engine(url);
        record_chain(&db);
        let wire = transaction(1, TIP);
        let text = BASE64.encode(&wire);
        // Without a word about it, as at every node of Solana.
        for params in [json!([text]), json!([text, { "encoding": "base64" }]), json!([text, { "skipPreflight": false }])] {
            let answer = call(&engine, "sendTransaction", params).await;
            assert_eq!(answer["error"]["code"], -32002);
            assert_eq!(
                answer["error"]["message"],
                "Transaction simulation failed: Error processing Instruction 2: custom program error: 0x1771"
            );
            let data = &answer["error"]["data"];
            assert_eq!(data["err"], fails(true)["err"]);
            assert_eq!(data["logs"], json!(["Program log: slippage"]));
            assert_eq!(data["unitsConsumed"], 1_500);
        }
        assert!(sent.lock().unwrap().is_empty());
        let answer = call(&engine, "sendTransaction", json!([text, { "skipPreflight": true }])).await;
        assert_eq!(answer["result"], encode_signature(&[1; 64]));
        assert_eq!(*sent.lock().unwrap(), [wire.clone()]);

        // Where the engine has a doubt, has fallen behind or says nothing in time, the transaction goes out.
        let at = |slot: Value| {
            let mut trial = fails(true);
            trial["slot"] = slot;
            trial
        };
        for (trial, wait) in [
            (fails(false), quick),
            (fails(true), TRIAL_TIME * 3),
            (json!({ "slot": TIP, "sure": true, "err": null }), quick),
            (at(json!(TIP - BEHIND_SLOTS - 1)), quick),
            (at(Value::Null), quick),
        ] {
            let (url, sent) = node(trial, wait).await;
            let (engine, db, _dir) = build_engine(url);
            record_chain(&db);
            let answer = call(&engine, "sendTransaction", json!([text])).await;
            assert_eq!(answer["result"], encode_signature(&[1; 64]));
            assert_eq!(*sent.lock().unwrap(), [wire.clone()]);
        }
    }

    #[tokio::test]
    async fn a_transaction_that_landed_or_ran_out_is_not_sent() {
        let (url, sent) = node(json!({ "sure": true, "err": null }), Duration::ZERO).await;
        let (engine, db, _dir) = build_engine(url);
        record_chain(&db);
        let send = |wire: Vec<u8>| {
            let engine = &engine;
            async move { call(engine, "sendTransaction", json!([BASE64.encode(wire)])).await }
        };
        // The last block in which it can land is number 150 after the one of its blockhash.
        let answer = send(transaction(1, TIP - BLOCKHASH_LIFE)).await;
        assert_eq!(answer["result"], encode_signature(&[1; 64]));
        let answer = send(transaction(2, TIP - BLOCKHASH_LIFE - 1)).await;
        assert_eq!(answer["error"]["message"], "Transaction simulation failed: Blockhash not found");
        assert_eq!(answer["error"]["data"]["err"], "BlockhashNotFound");
        // A blockhash that no recorded block has is maybe one block ahead of us, or a nonce.
        let answer = send(transaction(3, TIP + 1)).await;
        assert_eq!(answer["result"], encode_signature(&[3; 64]));

        result_tests::record(&db, TIP + 1, 1);
        let landed = db.get_tx(&result_tests::signature(TIP + 1, 0)).unwrap().unwrap();
        let mut wire = transaction(4, TIP);
        wire[1..65].copy_from_slice(&landed.signature);
        let answer = send(wire).await;
        assert_eq!(
            answer["error"]["message"],
            "Transaction simulation failed: This transaction has already been processed"
        );
        assert_eq!(answer["error"]["data"]["err"], "AlreadyProcessed");
        assert_eq!(answer["error"]["data"]["logs"], json!([]));
        assert_eq!(sent.lock().unwrap().len(), 2);
    }
}
