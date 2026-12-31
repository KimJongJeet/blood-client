//! What the answers about accounts say, and at which slot. The rule stands at the top of `exact.rs`.

use super::super::tests::{
    build_engine, make_mint_data, make_token_account_data, read_response_json,
};
use super::super::units::tests::{mint_with, multiplier};
use super::super::{
    encode_pushed_account, RpcEngine, ERR_ACCOUNT_STALE, ERR_INVALID_PARAMS, FINALIZED_SLOT_LAG, SPL_TOKEN_PROGRAM_STR,
    TOKEN_2022_PROGRAM_STR,
};
use super::MAX_EXACT_LAG_SLOTS;
use crate::db::{StateDb, SYSVAR_CLOCK_ID};
use crate::events::AccountEncoding;
use crate::exact::Touches;
use crate::exact_tests::layer;
use crate::proof::{
    compute_account_commitment_v2, ed25519_verify, encode_account_receipt_v2, sha256,
};
use crate::types::{
    decode_pubkey, decode_signature, encode_pubkey, encode_signature, StoredAccount, StoredBlock,
    StoredTx, SPL_TOKEN_PROGRAM_ID, SYSTEM_PROGRAM_ID, TOKEN_2022_PROGRAM_ID, WRAPPED_SOL_MINT,
};
use axum::body::Bytes;
use axum::http::HeaderMap;
use axum::routing::post;
use axum::{Json, Router};
use base64::Engine as _;
use serde_json::{json, Value};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::Arc;

type Key = [u8; 32];

/// The slot of the snapshot.
const X: u64 = 480_000_000;
const ALICE: Key = [0xA1; 32];
const BOB: Key = [0xB2; 32];
/// Written by a block, but not in the snapshot.
const NEW: Key = [0xC3; 32];
/// No such account at all.
const NOBODY: Key = [0xD4; 32];
const MINT: Key = [0xE5; 32];

fn account(owner: Key, lamports: u64, data: Vec<u8>) -> StoredAccount {
    StoredAccount {
        slot: X,
        lamports,
        owner,
        executable: false,
        rent_epoch: u64::MAX,
        sure: true,
        stale: false,
        data,
    }
}

fn wallet(lamports: u64) -> StoredAccount {
    account(SYSTEM_PROGRAM_ID, lamports, Vec::new())
}

fn token(mint: Key, owner: Key, amount: u64) -> StoredAccount {
    account(SPL_TOKEN_PROGRAM_ID, 2_039_280, make_token_account_data(mint, owner, amount))
}

fn mint(decimals: u8, supply: u64) -> StoredAccount {
    account(SPL_TOKEN_PROGRAM_ID, 1_461_600, make_mint_data(decimals, supply, None))
}

/// The stored rows are all accounts of a full snapshot of `slot`.
pub(crate) fn complete_snapshot(db: &StateDb, slot: u64) {
    db.set_full_slot(slot).unwrap();
    db.set_snapshot_ready(slot).unwrap();
}

/// The accounts as they are at `slot`: in the full snapshot, and after that in a layer on top of it.
pub(crate) fn snapshot(db: &StateDb, slot: u64, accounts: &[(Key, StoredAccount)]) {
    if db.exact_slot() == 0 {
        db.put_accounts_batch(accounts).unwrap();
        complete_snapshot(db, slot);
    } else {
        db.apply_layer(layer(db.exact_slot(), slot, accounts), false)
            .unwrap();
    }
}

/// Records a block whose transactions could have written `touched`.
pub(crate) fn block(db: &StateDb, slot: u64, parent_slot: u64, touched: &[Key]) {
    let block = StoredBlock {
        slot,
        blockhash: encode_pubkey(&sha256(&slot.to_le_bytes())),
        parent_slot,
        block_time: 1_782_000_000,
        tx_count: 1,
        signatures: Vec::new(),
    };
    let tx = StoredTx {
        signature: signature_in(slot),
        slot,
        tx_index: 0,
        block_time: 1_782_000_000,
        fee: 5_000,
        err: None,
        exec_verified: true,
        signers: touched.iter().take(1).copied().collect(),
        writable: touched.to_vec(),
        programs: vec![SYSTEM_PROGRAM_ID],
        raw: vec![1, 2, 3],
    };
    let txs = if touched.is_empty() { &[][..] } else { std::slice::from_ref(&tx) };
    let touches = Touches {
        slot,
        parent: parent_slot,
        hash: sha256(&slot.to_le_bytes())[..8].try_into().unwrap(),
        keys: touched.to_vec(),
        ..Touches::default()
    };
    let indexed: Vec<Vec<Key>> = txs.iter().map(|tx| tx.writable.clone()).collect();
    db.put_block_with_touches(&block, txs, &indexed, Some(&touches))
        .unwrap();
}

fn signature_in(slot: u64) -> [u8; 64] {
    let mut signature = [7u8; 64];
    signature[..8].copy_from_slice(&slot.to_le_bytes());
    signature
}

async fn ask_with(engine: &RpcEngine, headers: &HeaderMap, method: &str, params: Value) -> Value {
    let body = json!({ "jsonrpc": "2.0", "id": 1, "method": method, "params": params });
    let answer = engine
        .handle_post(headers, Bytes::from(body.to_string()))
        .await;
    read_response_json(answer).await.2
}

async fn ask(engine: &RpcEngine, method: &str, params: Value) -> Value {
    ask_with(engine, &HeaderMap::new(), method, params).await
}

fn slot_of(answer: &Value) -> u64 {
    answer["result"]["context"]["slot"]
        .as_u64()
        .unwrap_or_else(|| panic!("no slot in {answer}"))
}

/// Every method that says something about accounts.
fn questions() -> Vec<(&'static str, Value)> {
    let [alice, bob, mint] = [ALICE, BOB, MINT].map(|key| encode_pubkey(&key));
    let tokens = json!({ "programId": SPL_TOKEN_PROGRAM_STR });
    let with_context = json!({ "withContext": true });
    vec![
        ("getBalance", json!([alice])),
        ("getAccountInfo", json!([alice])),
        ("getMultipleAccounts", json!([[alice, bob]])),
        ("getTokenAccountBalance", json!([bob])),
        ("getTokenSupply", json!([mint])),
        ("getTokenAccountsByOwner", json!([alice, tokens])),
        ("getTokenAccountsByDelegate", json!([alice, tokens])),
        ("getTokenLargestAccounts", json!([mint])),
        ("getProgramAccounts", json!([SPL_TOKEN_PROGRAM_STR, with_context])),
        ("getProgramAccountsV2", json!([SPL_TOKEN_PROGRAM_STR, with_context])),
        ("getAsset", json!([mint])),
        ("getAssetsByOwner", json!([alice])),
    ]
}

/// Alice with a wallet and a token account at Bob's address.
fn world() -> Vec<(Key, StoredAccount)> {
    vec![
        (ALICE, wallet(10)),
        (BOB, token(MINT, ALICE, 5_000_000)),
        (MINT, mint(6, 9_000_000)),
    ]
}

#[tokio::test]
async fn untouched_accounts_are_right_at_the_tip_and_touched_ones_at_the_snapshot() {
    let (engine, db, _dir) = build_engine(String::new(), "");
    let clock = account(decode_pubkey("Sysvar1111111111111111111111111111111111111").unwrap(), 1, vec![0; 40]);
    snapshot(&db, X, &[(ALICE, wallet(10)), (BOB, wallet(20)), (SYSVAR_CLOCK_ID, clock)]);
    block(&db, X + 1, X, &[BOB, NEW]);
    // The leader of X + 2 made no block.
    block(&db, X + 3, X + 1, &[]);

    // No transaction names the clock, but every slot writes it.
    for (key, lamports, slot) in [
        (ALICE, 10, X + 3),
        (BOB, 20, X),
        (NOBODY, 0, X + 3),
        (NEW, 0, X),
        (SYSVAR_CLOCK_ID, 1, X),
    ] {
        let address = encode_pubkey(&key);
        // The second time the answer may come out of the fast path.
        for _ in 0..2 {
            let answer = ask(&engine, "getBalance", json!([address])).await;
            assert_eq!((slot_of(&answer), &answer["result"]["value"]), (slot, &json!(lamports)));
        }
        let answer = ask(&engine, "getAccountInfo", json!([address, { "encoding": "base64" }])).await;
        let value = &answer["result"]["value"];
        assert_eq!((slot_of(&answer), value["lamports"].as_u64().unwrap_or(0)), (slot, lamports));
        assert_eq!(value.is_null(), lamports == 0);
    }

    // One touched account, and the whole answer is the one of the snapshot.
    for (keys, slot) in [([ALICE, NOBODY], X + 3), ([ALICE, BOB], X), ([NOBODY, NEW], X)] {
        let answer = ask(&engine, "getMultipleAccounts", json!([keys.map(|k| encode_pubkey(&k))])).await;
        assert_eq!(slot_of(&answer), slot);
    }
}

#[tokio::test]
async fn a_finalized_answer_is_not_newer_than_the_finalized_slot() {
    let (engine, db, _dir) = build_engine(String::new(), "");
    snapshot(&db, X, &[(ALICE, wallet(10)), (BOB, wallet(20))]);
    let tip = X + FINALIZED_SLOT_LAG + 8;
    for slot in X + 1..=tip {
        block(&db, slot, slot - 1, if slot == tip { &[BOB] } else { &[] });
        // The snapshot is made of a rooted bank: X is finalized, even if 32 slots have not passed.
        let finalized = X.max(slot - FINALIZED_SLOT_LAG);
        for (commitment, expected) in [("confirmed", slot), ("finalized", finalized)] {
            let params = json!([encode_pubkey(&ALICE), { "commitment": commitment }]);
            let answer = ask(&engine, "getBalance", params).await;
            assert_eq!(slot_of(&answer), expected, "{commitment} at {slot}");
        }
    }
    let both = [ALICE, BOB].map(|key| encode_pubkey(&key));
    let params = json!([both, { "commitment": "finalized" }]);
    assert_eq!(slot_of(&ask(&engine, "getMultipleAccounts", params).await), X);
}

#[tokio::test]
async fn behind_a_missing_block_nothing_is_known_of_untouched_accounts() {
    let (engine, db, _dir) = build_engine(String::new(), "");
    snapshot(&db, X, &[(ALICE, wallet(10))]);
    block(&db, X + 1, X, &[]);
    block(&db, X + 3, X + 2, &[]);
    let alice = json!([encode_pubkey(&ALICE)]);
    assert_eq!(slot_of(&ask(&engine, "getBalance", alice.clone()).await), X + 1);

    // It comes late, and it did write the account.
    block(&db, X + 2, X + 1, &[ALICE]);
    assert_eq!(slot_of(&ask(&engine, "getBalance", alice).await), X);
    let nobody = json!([encode_pubkey(&NOBODY)]);
    assert_eq!(slot_of(&ask(&engine, "getBalance", nobody).await), X + 3);
}

#[tokio::test]
async fn what_is_not_exact_is_refused_with_both_slots() {
    let (engine, db, _dir) = build_engine(String::new(), "");
    let refused = |answer: &Value, exact_slot: u64, tip: u64| {
        let error = &answer["error"];
        assert_eq!(error["code"], ERR_ACCOUNT_STALE, "{answer}");
        assert_eq!(error["data"]["exactSlot"], exact_slot, "{answer}");
        assert_eq!(error["data"]["tip"], tip, "{answer}");
    };

    // Rows are there, but the snapshot is not in completely.
    db.put_accounts_batch(&world()).unwrap();
    block(&db, X + 1, X, &[]);
    for (method, params) in questions() {
        refused(&ask(&engine, method, params).await, 0, X + 1);
    }

    complete_snapshot(&db, X);
    let farthest = X + MAX_EXACT_LAG_SLOTS;
    block(&db, farthest, farthest - 1, &[]);
    for (method, params) in questions() {
        let answer = ask(&engine, method, params).await;
        assert!(answer["error"].is_null(), "{method}: {answer}");
    }

    block(&db, farthest + 1, farthest, &[]);
    for (method, params) in questions() {
        refused(&ask(&engine, method, params).await, X, farthest + 1);
    }
}

/// The layers are there within seconds, the full snapshot takes much longer.
#[tokio::test]
async fn before_the_full_snapshot_is_in_only_what_a_layer_lists_is_known() {
    let (engine, db, _dir) = build_engine(String::new(), "");
    db.apply_layer(layer(X - 100, X, &world()), false).unwrap();
    let [alice, nobody] = [ALICE, NOBODY].map(|key| encode_pubkey(&key));
    let answer = ask(&engine, "getBalance", json!([alice])).await;
    assert_eq!((slot_of(&answer), &answer["result"]["value"]), (X, &json!(10)));

    // It may well be there, just not changed since the base of the layer.
    for (method, params) in [
        ("getBalance", json!([nobody])),
        ("getAccountInfo", json!([nobody])),
        ("getMultipleAccounts", json!([[alice, nobody]])),
    ] {
        let answer = ask(&engine, method, params).await;
        assert_eq!(answer["error"]["code"], ERR_ACCOUNT_STALE, "{method}: {answer}");
        assert_eq!(answer["error"]["data"]["staleAccounts"], json!([nobody]), "{method}");
    }
    for (method, params) in questions().into_iter().filter(|(_, params)| params[1].is_object()) {
        let answer = ask(&engine, method, params).await;
        assert_eq!(answer["error"]["code"], ERR_ACCOUNT_STALE, "{method}: {answer}");
    }
}

#[tokio::test]
async fn a_slot_that_the_answer_does_not_reach_is_solanas_own_error() {
    let (engine, db, _dir) = build_engine(String::new(), "");
    snapshot(&db, X, &world());
    block(&db, X + 1, X, &[BOB]);
    let [alice, bob, mint] = [ALICE, BOB, MINT].map(|key| encode_pubkey(&key));
    let tokens = json!({ "programId": SPL_TOKEN_PROGRAM_STR });

    let cases = [
        ("getBalance", vec![json!(alice)], X + 1),
        ("getAccountInfo", vec![json!(alice)], X + 1),
        ("getMultipleAccounts", vec![json!([alice, bob])], X),
        ("getTokenAccountBalance", vec![json!(bob)], X),
        ("getTokenSupply", vec![json!(mint)], X + 1),
        ("getTokenLargestAccounts", vec![json!(mint)], X),
        ("getTokenAccountsByOwner", vec![json!(alice), tokens], X),
        ("getProgramAccounts", vec![json!(SPL_TOKEN_PROGRAM_STR)], X),
    ];
    for (method, params, slot) in cases {
        let with = |min: Value| {
            let mut params = params.clone();
            params.push(json!({ "minContextSlot": min, "encoding": "base64" }));
            Value::Array(params)
        };
        let answer = ask(&engine, method, with(json!(slot))).await;
        assert!(answer["error"].is_null(), "{method}: {answer}");

        let error = ask(&engine, method, with(json!(slot + 1))).await["error"].take();
        assert_eq!(error["code"], -32016, "{method}: {error}");
        assert_eq!(error["message"], "Minimum context slot has not been reached");
        assert_eq!(error["data"], json!({ "contextSlot": slot }));

        let error = ask(&engine, method, with(json!("soon"))).await["error"].take();
        assert_eq!(error["code"], ERR_INVALID_PARAMS, "{method}: {error}");
    }
}

#[tokio::test]
async fn a_list_is_the_whole_one_of_the_snapshot() {
    let (engine, db, _dir) = build_engine(String::new(), "");
    let mut accounts = vec![(MINT, mint(6, 9_000_000))];
    for i in 0..750u32 {
        let mut key = [0x11; 32];
        key[..4].copy_from_slice(&i.to_le_bytes());
        let mut row = token(MINT, ALICE, u64::from(i));
        // Alice may spend what is in her own accounts.
        row.data[72..76].copy_from_slice(&1u32.to_le_bytes());
        row.data[76..108].copy_from_slice(&BOB);
        accounts.push((key, row));
    }
    snapshot(&db, X, &accounts);
    block(&db, X + 1, X, &[accounts[1].0, NEW]);

    let [alice, bob, mint] = [ALICE, BOB, MINT].map(|key| encode_pubkey(&key));
    let tokens = json!({ "programId": SPL_TOKEN_PROGRAM_STR });
    let config = json!({ "encoding": "base64", "withContext": true, "filters": [{ "dataSize": 165 }] });
    for (method, params, len) in [
        ("getTokenAccountsByOwner", json!([alice, tokens, { "encoding": "jsonParsed" }]), 750),
        ("getTokenAccountsByDelegate", json!([bob, tokens, { "encoding": "jsonParsed" }]), 750),
        ("getTokenLargestAccounts", json!([mint]), 20),
        ("getProgramAccounts", json!([SPL_TOKEN_PROGRAM_STR, config]), 750),
    ] {
        let answer = ask(&engine, method, params).await;
        assert_eq!(slot_of(&answer), X, "{method}");
        assert_eq!(answer["result"]["value"].as_array().unwrap().len(), len, "{method}");
    }
}

/// Every layer closes a quarter of Alice's accounts and opens as many new ones.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_list_is_never_made_of_two_snapshots() {
    const LAYERS: u32 = 8;
    let (engine, db, _dir) = build_engine(String::new(), "");
    let accounts_in = |n: u32| -> Vec<(Key, StoredAccount)> {
        (n * 500..n * 500 + 2_000)
            .map(|i| {
                let mut key = [0x11; 32];
                key[..4].copy_from_slice(&i.to_be_bytes());
                (key, token(MINT, ALICE, u64::from(n)))
            })
            .collect()
    };
    snapshot(&db, X, &[(MINT, mint(0, 1))]);
    db.apply_layer(layer(X, X + 1, &accounts_in(0)), false).unwrap();

    let writer = tokio::task::spawn_blocking(move || {
        for n in 1..LAYERS {
            db.apply_layer(layer(X, X + 1 + u64::from(n), &accounts_in(n)), false).unwrap();
        }
    });
    let config = json!({ "encoding": "base64", "dataSlice": { "offset": 64, "length": 1 } });
    let list = json!([encode_pubkey(&ALICE), { "programId": SPL_TOKEN_PROGRAM_STR }, config]);
    let mut slot = 0;
    while slot < X + u64::from(LAYERS) {
        let answer = ask(&engine, "getTokenAccountsByOwner", list.clone()).await;
        slot = slot_of(&answer);
        let n = u32::try_from(slot - X - 1).unwrap();
        let mut found: Vec<u32> = Vec::new();
        for row in answer["result"]["value"].as_array().unwrap() {
            let key = decode_pubkey(row["pubkey"].as_str().unwrap()).unwrap();
            found.push(u32::from_be_bytes(key[..4].try_into().unwrap()));
            let amount = base64::engine::general_purpose::STANDARD.decode(row["account"]["data"][0].as_str().unwrap()).unwrap();
            assert_eq!(u32::from(amount[0]), n);
        }
        found.sort_unstable();
        assert!(found.into_iter().eq(n * 500..n * 500 + 2_000), "layer {n}");
    }
    writer.await.unwrap();
}

/// What was written around the base of a layer that does not list it may have been closed since.
#[tokio::test]
async fn an_account_in_doubt_is_answered_at_the_last_slot_at_which_it_was_known() {
    let (engine, db, _dir) = build_engine(String::new(), "");
    snapshot(&db, X, &[(ALICE, wallet(10))]);
    let in_all = (MINT, mint(6, 1));
    for (base, slot, accounts) in [
        (X, X + 100, vec![in_all.clone()]),
        (X, X + 200, vec![in_all.clone(), (BOB, wallet(20)), (NEW, wallet(30)), ([0x77; 32], token(MINT, BOB, 1))]),
        (X + 150, X + 210, vec![in_all]),
    ] {
        db.apply_layer(layer(base, slot, &accounts), false).unwrap();
    }

    let read = async |keys: &[Key]| {
        let keys: Vec<_> = keys.iter().map(encode_pubkey).collect();
        ask(&engine, "getMultipleAccounts", json!([keys])).await
    };
    for (keys, slot, lamports) in [
        (vec![ALICE], X + 210, vec![10]),
        (vec![BOB], X + 200, vec![20]),
        (vec![NEW, BOB], X + 200, vec![30, 20]),
    ] {
        let answer = read(&keys).await;
        assert_eq!(slot_of(&answer), slot);
        let found = answer["result"]["value"].as_array().unwrap().iter();
        assert!(found.map(|row| row["lamports"].as_u64().unwrap()).eq(lamports), "{answer}");
    }

    // There is no slot at which both are known.
    let refused = read(&[ALICE, BOB]).await;
    assert_eq!(refused["error"]["code"], ERR_ACCOUNT_STALE, "{refused}");
    assert_eq!(refused["error"]["data"]["staleAccounts"], json!([encode_pubkey(&BOB)]));
    // The list that an account in doubt was in may not be whole, and the others are.
    let tokens = json!({ "programId": SPL_TOKEN_PROGRAM_STR });
    let [of_bob, of_alice] = [BOB, ALICE].map(|owner| json!([encode_pubkey(&owner), tokens]));
    let list = ask(&engine, "getTokenAccountsByOwner", of_bob).await;
    assert_eq!(list["error"]["code"], ERR_ACCOUNT_STALE, "{list}");
    let list = ask(&engine, "getTokenAccountsByOwner", of_alice).await;
    assert_eq!((slot_of(&list), &list["result"]["value"]), (X + 210, &json!([])));

    // Its slot gets too old before that of the others does.
    let tip = X + 200 + MAX_EXACT_LAG_SLOTS + 1;
    block(&db, tip, X + 210, &[]);
    assert_eq!(slot_of(&read(&[ALICE]).await), tip);
    assert_eq!(read(&[BOB]).await["error"]["code"], ERR_ACCOUNT_STALE);
}

#[tokio::test]
async fn a_token_program_that_there_is_not_is_no_empty_list() {
    let (engine, db, _dir) = build_engine(String::new(), "");
    snapshot(&db, X, &world());
    let other = json!({ "programId": encode_pubkey(&SYSTEM_PROGRAM_ID) });
    for method in ["getTokenAccountsByOwner", "getTokenAccountsByDelegate"] {
        let answer = ask(&engine, method, json!([encode_pubkey(&ALICE), other])).await;
        assert_eq!(answer["error"]["code"], ERR_INVALID_PARAMS, "{method}: {answer}");
    }
}

/// The clock as the bank writes it.
pub(crate) fn clock(epoch: u64, now: i64) -> StoredAccount {
    let data = [&[0; 16][..], &epoch.to_le_bytes(), &[0; 8], &now.to_le_bytes()].concat();
    let owner = decode_pubkey("Sysvar1111111111111111111111111111111111111").unwrap();
    StoredAccount { slot: 1, ..account(owner, 1, data) }
}

/// Tokenized shares are split by a multiplier in the mint, from a certain time on.
#[tokio::test]
async fn multiplied_amounts_are_those_of_the_slot_of_the_answer() {
    let (engine, db, _dir) = build_engine(String::new(), "");
    let of_token = |account| StoredAccount { owner: TOKEN_2022_PROGRAM_ID, ..account };
    let shares = StoredAccount { slot: X, ..mint_with(8, 900_000_000, &[multiplier(1.0, 1_000, 10.0)]) };
    snapshot(&db, X, &[
        (MINT, shares),
        (BOB, of_token(token(MINT, ALICE, 150_000_000))),
        (SYSVAR_CLOCK_ID, clock(0, 999)),
    ]);
    block(&db, X + 1, X, &[]);

    let [alice, bob, mint] = [ALICE, BOB, MINT].map(|key| encode_pubkey(&key));
    let parsed = json!({ "encoding": "jsonParsed", "withContext": true });
    let of_program = json!({ "programId": TOKEN_2022_PROGRAM_STR });
    let of_account = "/account/data/parsed/info/tokenAmount";
    let questions = [
        ("getTokenAccountBalance", json!([bob]), "/value".to_string(), 1.5),
        ("getTokenSupply", json!([mint]), "/value".to_string(), 9.0),
        ("getTokenLargestAccounts", json!([mint]), "/value/0".to_string(), 1.5),
        ("getAccountInfo", json!([bob, parsed]), "/value/data/parsed/info/tokenAmount".to_string(), 1.5),
        ("getMultipleAccounts", json!([[alice, bob], parsed]),
            "/value/1/data/parsed/info/tokenAmount".to_string(), 1.5),
        ("getTokenAccountsByOwner", json!([alice, of_program, parsed]), format!("/value/0{of_account}"), 1.5),
        ("getProgramAccounts", json!([TOKEN_2022_PROGRAM_STR, parsed]), format!("/value/0{of_account}"), 1.5),
    ];
    // The clock belongs to the snapshot, so nothing is answered for a later slot.
    for (method, params, place, shown) in &questions {
        let answer = ask(&engine, method, params.clone()).await;
        assert_eq!(slot_of(&answer), X, "{method}");
        let amount = answer["result"].pointer(place).unwrap_or_else(|| panic!("{method}: {answer}"));
        assert_eq!((&amount["uiAmount"], &amount["decimals"]), (&json!(shown), &json!(8)), "{method}");
        assert_eq!(amount["uiAmountString"], shown.to_string(), "{method}");
    }

    // Nobody has written the mint, but its time has come.
    snapshot(&db, X + 1, &[(SYSVAR_CLOCK_ID, clock(0, 1_000))]);
    for (method, params, place, shown) in &questions {
        let answer = ask(&engine, method, params.clone()).await;
        let amount = answer["result"].pointer(place).unwrap_or_else(|| panic!("{method}: {answer}"));
        assert_eq!((slot_of(&answer), &amount["uiAmount"]), (X + 1, &json!(shown * 10.0)), "{method}");
    }

    // The mint itself says why.
    let answer = ask(&engine, "getAccountInfo", json!([mint, parsed])).await;
    let extensions = &answer["result"]["value"]["data"]["parsed"]["info"]["extensions"];
    assert_eq!(extensions[0]["extension"], "scaledUiAmountConfig");
    assert_eq!(extensions[0]["state"]["newMultiplier"], "10");

    // Subscribers get the same, or the bytes if the value belongs to another slot than the clock.
    let pushed = |slot| {
        let row = StoredAccount { slot, ..of_token(token(MINT, ALICE, 150_000_000)) };
        encode_pushed_account(&[7; 32], &row, AccountEncoding::JsonParsed, Some(&db))["data"].take()
    };
    assert_eq!(pushed(X + 1)["parsed"]["info"]["tokenAmount"]["uiAmountString"], "15");
    assert_eq!(pushed(X)[1], "base64");
    assert_eq!(pushed(X + 2)[1], "base64");
}

#[tokio::test]
async fn several_owners_of_one_token_account_are_told() {
    let (engine, db, _dir) = build_engine(String::new(), "");
    let mut data = [&[2, 3, 1][..], &ALICE, &BOB, &NEW].concat();
    data.resize(355, 0);
    snapshot(&db, X, &[(NOBODY, account(SPL_TOKEN_PROGRAM_ID, 1, data))]);
    let params = json!([encode_pubkey(&NOBODY), { "encoding": "jsonParsed" }]);
    let answer = ask(&engine, "getAccountInfo", params).await;
    assert_eq!(
        answer["result"]["value"]["data"],
        json!({ "program": "spl-token", "space": 355, "parsed": { "type": "multisig", "info": {
            "numRequiredSigners": 2,
            "numValidSigners": 3,
            "isInitialized": true,
            "signers": [encode_pubkey(&ALICE), encode_pubkey(&BOB), encode_pubkey(&NEW)],
        } } })
    );
}

#[tokio::test]
async fn decimals_come_from_the_mint_or_not_at_all() {
    let (engine, db, _dir) = build_engine(String::new(), "");
    let [known, wrapped, unknown] = [[0x21; 32], [0x22; 32], [0x23; 32]];
    snapshot(
        &db,
        X,
        &[
            (MINT, mint(2, 9_000)),
            (known, token(MINT, ALICE, 150)),
            (wrapped, token(WRAPPED_SOL_MINT, ALICE, 1_500_000_000)),
            (unknown, token(NOBODY, ALICE, 150)),
        ],
    );
    let parsed = json!({ "encoding": "jsonParsed" });
    let answer = ask(
        &engine,
        "getTokenAccountsByOwner",
        json!([encode_pubkey(&ALICE), { "programId": SPL_TOKEN_PROGRAM_STR }, parsed]),
    )
    .await;
    let list = answer["result"]["value"].as_array().unwrap();
    let of = |key: Key| {
        let address = encode_pubkey(&key);
        &list.iter().find(|item| item["pubkey"] == address).unwrap()["account"]["data"]
    };
    let ui = |data: &Value| data["parsed"]["info"]["tokenAmount"]["uiAmountString"].clone();
    assert_eq!(ui(of(known)), "1.5");
    assert_eq!(ui(of(wrapped)), "1.5");
    // Solana's own nodes give the bytes then.
    assert_eq!(of(unknown)[1], "base64");

    let answer = ask(&engine, "getTokenAccountBalance", json!([encode_pubkey(&unknown)])).await;
    assert_eq!(answer["error"]["code"], ERR_INVALID_PARAMS);
    assert!(answer["error"]["message"].as_str().unwrap().contains("could not find mint"));
}

/// An engine that knows Alice only.
async fn mock_engine() -> (String, Arc<AtomicUsize>, Arc<AtomicBool>) {
    let (asked, checked) = (Arc::new(AtomicUsize::new(0)), Arc::new(AtomicBool::new(true)));
    let (count, flag) = (Arc::clone(&asked), Arc::clone(&checked));
    let router = Router::new().route(
        "/market/rpc/accounts",
        post(move |body: String| {
            count.fetch_add(1, Ordering::SeqCst);
            let checked = flag.load(Ordering::SeqCst);
            async move {
                let alice = encode_pubkey(&ALICE);
                let accounts: Vec<Value> = body
                    .split_whitespace()
                    .map(|key| {
                        let known = key == alice;
                        json!({
                            "slot": X + 7,
                            "known": known,
                            "sure": known,
                            "stale": false,
                            "bankHashVerified": checked,
                            "account": known.then(|| json!({
                                "lamports": 77,
                                "owner": encode_pubkey(&SYSTEM_PROGRAM_ID),
                                "executable": false,
                                "space": 0,
                                "dataBase64": "",
                            })),
                        })
                    })
                    .collect();
                Json(json!({ "slot": X + 7, "bankHashVerified": checked, "accounts": accounts }))
            }
        }),
    );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    tokio::spawn(async move { axum::serve(listener, router).await });
    (url, asked, checked)
}

#[tokio::test]
async fn the_engine_is_asked_only_for_numbers_that_the_database_does_not_have() {
    let (url, asked, checked) = mock_engine().await;
    let (engine, db, _dir) = build_engine(url, "");
    let [alice, bob] = [ALICE, BOB].map(|key| encode_pubkey(&key));
    let refused = |answer: Value| assert_eq!(answer["error"]["code"], ERR_ACCOUNT_STALE, "{answer}");
    block(&db, X + 1, X, &[]);

    // There is no snapshot yet, but the engine has checked its state against the chain.
    let answer = ask(&engine, "getBalance", json!([alice])).await;
    assert_eq!((slot_of(&answer), &answer["result"]["value"]), (X + 7, &json!(77)));
    // It does not tell the rent epoch, so it cannot show the account itself.
    refused(ask(&engine, "getAccountInfo", json!([alice])).await);
    refused(ask(&engine, "getMultipleAccounts", json!([[alice, bob]])).await);
    // What it says does not become ours.
    assert!(db.get_account(&ALICE).unwrap().is_none());

    checked.store(false, Ordering::SeqCst);
    block(&db, X + 2, X + 1, &[]);
    refused(ask(&engine, "getBalance", json!([alice])).await);

    // What it does not know it is asked once per block.
    checked.store(true, Ordering::SeqCst);
    let before = asked.load(Ordering::SeqCst);
    for _ in 0..3 {
        refused(ask(&engine, "getBalance", json!([bob])).await);
    }
    assert_eq!(asked.load(Ordering::SeqCst), before + 1);

    // The snapshot is in: the engine is asked only for what a block has written since, see `now`.
    snapshot(&db, X, &world());
    let before = asked.load(Ordering::SeqCst);
    let answer = ask(&engine, "getBalance", json!([alice])).await;
    assert_eq!((slot_of(&answer), &answer["result"]["value"]), (X + 2, &json!(10)));
    assert_eq!(asked.load(Ordering::SeqCst), before);
    block(&db, X + 3, X + 2, &[ALICE]);
    let answer = ask(&engine, "getBalance", json!([alice])).await;
    assert_eq!((slot_of(&answer), &answer["result"]["value"]), (X + 7, &json!(77)));
    assert_eq!(asked.load(Ordering::SeqCst), before + 1);
}

#[tokio::test]
async fn a_receipt_signs_the_slot_and_the_value_of_its_answer() {
    let (engine, db, _dir) = build_engine(String::new(), "");
    db.put_accounts_batch(&[(ALICE, wallet(10)), (BOB, wallet(20))]).unwrap();
    block(&db, X - 1, X - 2, &[BOB]);
    db.put_accounts_batch(&[(BOB, wallet(20))]).unwrap();
    snapshot(&db, X, &[]);
    block(&db, X + 1, X, &[BOB, NEW]);

    let mut headers = HeaderMap::new();
    headers.insert("x-blood-proof", "1".parse().unwrap());
    for (key, row, slot, last) in [
        (ALICE, Some(wallet(10)), X + 1, None),
        (BOB, Some(wallet(20)), X, Some(signature_in(X - 1))),
        (NEW, None, X, None),
    ] {
        let address = encode_pubkey(&key);
        for (method, params) in [
            ("getBalance", json!([address])),
            ("getAccountInfo", json!([address])),
            ("blood_getProof", json!([address])),
        ] {
            let answer = ask_with(&engine, &headers, method, params).await;
            let receipt = if method == "blood_getProof" {
                &answer["result"]
            } else {
                assert_eq!(slot_of(&answer), slot, "{method}");
                &answer["result"]["bloodProof"]
            };
            assert_eq!(receipt["slot"], slot, "{method}: {answer}");
            assert_eq!(receipt["exists"], row.is_some());
            assert_eq!(receipt["lamports"], row.as_ref().map_or(0, |row| row.lamports));
            assert_eq!(receipt["sure"], true);
            assert_eq!(receipt["stale"], false);
            // BOB is in a block after the snapshot too, but its receipt speaks of the snapshot.
            assert_eq!(receipt["lastWriteSig"], json!(last.as_ref().map(encode_signature)));

            // Put together again from what the receipt shows, it is what was signed.
            let (hash, _) = compute_account_commitment_v2(&key, slot, row.as_ref(), true, false);
            assert_eq!(receipt["accountHash"], encode_pubkey(&hash));
            let signed = encode_account_receipt_v2(
                &key,
                slot,
                &hash,
                true,
                false,
                0,
                &[0; 32],
                &[0; 32],
                last.as_ref(),
                receipt["receipt"]["timestampMs"].as_u64().unwrap(),
            );
            let signer = decode_pubkey(receipt["receipt"]["attestationPubkey"].as_str().unwrap()).unwrap();
            let signature = decode_signature(receipt["receipt"]["signature"].as_str().unwrap()).unwrap();
            assert!(ed25519_verify(&signer, &sha256(&signed), &signature), "{method}");
        }
    }

    let answer = ask_with(
        &engine,
        &headers,
        "getMultipleAccounts",
        json!([[encode_pubkey(&ALICE), encode_pubkey(&BOB)]]),
    )
    .await;
    assert_eq!(slot_of(&answer), X);
    for receipt in answer["result"]["bloodProof"]["accounts"].as_array().unwrap() {
        assert_eq!(receipt["slot"], X);
    }
}

#[tokio::test]
async fn an_account_that_is_not_known_gets_no_receipt_that_says_it_is_not_there() {
    let (engine, db, _dir) = build_engine(String::new(), "");
    block(&db, X + 1, X, &[]);
    let mut headers = HeaderMap::new();
    headers.insert("x-blood-proof", "1".parse().unwrap());
    for method in ["getBalance", "getAccountInfo", "blood_getProof"] {
        let answer = ask_with(&engine, &headers, method, json!([encode_pubkey(&MINT)])).await;
        assert_eq!(answer["error"]["code"], ERR_ACCOUNT_STALE, "{method}: {answer}");
        assert!(answer["result"].is_null());
    }
    assert!(engine.account_receipt(MINT).await.is_err());
}
