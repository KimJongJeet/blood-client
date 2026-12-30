use super::super::exact::tests::{block, complete_snapshot};
use super::super::tests::{build_engine, read_response_json};
use super::super::RpcEngine;
use super::*;
use crate::db::StateDb;
use crate::proof::{ed25519_public_key, ed25519_sign};
use crate::types::SYSTEM_PROGRAM_ID;
use axum::body::Bytes;
use axum::http::{HeaderMap, Uri};
use axum::routing::post;
use axum::{Json, Router};
use std::sync::{Arc, Mutex};
use tempfile::TempDir;
use tokio::net::TcpListener;

const SLOT: u64 = 420_000_007;

/// A transaction that does nothing, in the form of `kind`: 0 is the oldest one, 1 has lookup tables, and 2 has its
/// signatures at the end. All of its signatures are right.
fn signed(kind: u8, signers: u8) -> Vec<u8> {
    let seeds: Vec<[u8; 32]> = (1..=signers).map(|n| [n; 32]).collect();
    let keys = seeds.iter().map(ed25519_public_key).collect::<Vec<_>>().concat();
    let blockhash = [0x55; 32];
    let message = match kind {
        0 => [&[signers, 0, 0, signers][..], &keys, &blockhash, &[0]].concat(),
        1 => [&[0x80, signers, 0, 0, signers][..], &keys, &blockhash, &[0, 0]].concat(),
        _ => [&[TX_V1_PREFIX, signers, 0, 0, 0, 0, 0, 0][..], &blockhash, &[0, signers], &keys].concat(),
    };
    let signatures: Vec<u8> = seeds.iter().flat_map(|seed| ed25519_sign(seed, &message)).collect();
    match kind {
        0 | 1 => [&[signers][..], &signatures, &message].concat(),
        _ => [message, signatures].concat(),
    }
}

fn text(wire: &[u8]) -> String {
    base64::engine::general_purpose::STANDARD.encode(wire)
}

/// A server whose engine says `said` of every bundle, and how it was asked.
async fn simulator(said: Value) -> (RpcEngine, Arc<StateDb>, Arc<Mutex<Vec<String>>>, TempDir) {
    let asked = Arc::new(Mutex::new(Vec::new()));
    let answer = |said: Value| {
        let heard = Arc::clone(&asked);
        post(move |uri: Uri| {
            heard.lock().unwrap().push(uri.to_string());
            async move { Json(said) }
        })
    };
    let alone = json!({ "slot": SLOT, "sure": true, "err": null, "logs": [], "unitsConsumed": 150 });
    let router = Router::new()
        .route("/market/rpc/simulate", answer(alone))
        .route("/market/rpc/simulate-bundle", answer(said));
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    tokio::spawn(async move { axum::serve(listener, router).await });
    let (engine, db, dir) = build_engine(url, "");
    (engine, db, asked, dir)
}

async fn ask(engine: &RpcEngine, method: &str, params: Value) -> Value {
    let body = json!({ "jsonrpc": "2.0", "id": 1, "method": method, "params": params }).to_string();
    read_response_json(engine.handle_post(&HeaderMap::new(), Bytes::from(body)).await).await.2
}

#[tokio::test]
async fn signatures_are_checked_where_a_node_checks_them() {
    let ran = json!({ "err": null, "logs": [], "unitsConsumed": 150 });
    let (engine, _db, asked, _dir) = simulator(json!({ "slot": SLOT, "sure": true, "results": [ran, ran] })).await;
    let of_one = async |wire: &[u8], config: Value| {
        let answer = ask(&engine, "simulateTransaction", json!([text(wire), config])).await;
        (answer["error"]["code"].as_i64(), answer["result"]["value"]["err"].is_null())
    };
    let of_two = async |wires: [&[u8]; 2], config: Value| {
        let bundle = json!({ "encodedTransactions": wires.map(text) });
        let answer = ask(&engine, "simulateBundle", json!([bundle, config])).await;
        (answer["error"]["code"].as_i64(), answer["result"]["value"]["summary"].as_str().map(String::from))
    };
    let (wrong, succeeded) = (Some(ERR_WRONG_SIGNATURE), Some("succeeded".to_string()));
    for (kind, signers) in [(0, 1), (0, 2), (1, 1), (1, 3), (2, 1), (2, 2)] {
        let good = signed(kind, signers);
        assert_eq!(of_one(&good, json!({ "sigVerify": true })).await, (None, true));
        assert_eq!(of_two([&good, &good], json!({})).await, (None, succeeded.clone()));

        // Only the last signature is wrong, or something else was signed.
        let end = if kind == 2 { good.len() - 1 } else { usize::from(signers) * 64 };
        for at in [end, good.len() - 65 * usize::from(kind == 2) - 5] {
            let mut bad = good.clone();
            bad[at] ^= 1;
            assert_eq!(of_one(&bad, json!({ "sigVerify": true })).await, (wrong, true), "{kind} {signers} {at}");
            assert_eq!(of_two([&good, &bad], json!({})).await, (wrong, None), "{kind} {signers} {at}");
            // Nobody has to have signed yet if the caller says so.
            for config in [json!({}), json!({ "sigVerify": false, "replaceRecentBlockhash": true })] {
                assert_eq!(of_one(&bad, config).await, (None, true));
            }
            assert_eq!(of_two([&good, &bad], json!({ "skipSigVerify": true })).await, (None, succeeded.clone()));
        }
    }
    // With another blockhash no signature can be right.
    let both = json!({ "sigVerify": true, "replaceRecentBlockhash": true });
    asked.lock().unwrap().clear();
    assert_eq!(of_one(&signed(0, 1), both).await.0, Some(ERR_INVALID_PARAMS));
    assert!(asked.lock().unwrap().is_empty());
}

#[tokio::test]
async fn a_bundle_shows_the_accounts_that_the_caller_asks_for() {
    let keys = [[0xA1; 32], [0xA2; 32], [0xA3; 32]];
    let [one, two, three] = keys.map(|key| encode_pubkey(&key));
    // The engine tells what the first two have at every step, and does not know the third one. The second one is gone in the end.
    let told = |step: u64| {
        let stands = |lamports: u64| json!({ "known": true, "account": { "lamports": lamports, "owner": encode_pubkey(&SYSTEM_PROGRAM_ID), "executable": false, "dataBase64": "AQID" } });
        let second = if step == 3 { json!({ "known": true, "account": null }) } else { stands(20 + step) };
        json!([stands(10 + step), second, { "known": false, "account": null }])
    };
    let ran = |err: Value, after: Value| json!({ "err": err, "logs": [], "unitsConsumed": 150, "loadedAccountsDataSize": 99, "after": after });
    let config = json!({
        "skipSigVerify": true,
        "transactionEncoding": "base64",
        "preExecutionAccountsConfigs": [{ "addresses": [two] }, { "addresses": [two, one], "encoding": "base64" }, null],
        "postExecutionAccountsConfigs": [{ "addresses": [one] }, null, { "addresses": [three, one, two] }],
    });
    let wires = [signed(0, 1), signed(1, 1), signed(2, 1)].map(|wire| text(&wire));
    let run = async |results: &[Value], config: &Value| {
        let failed = results.iter().position(|result| !result["err"].is_null());
        let said = json!({ "slot": SLOT, "sure": true, "failedIndex": failed, "before": told(0), "results": results });
        let (engine, db, asked, dir) = simulator(said).await;
        let row = StoredAccount {
            slot: SLOT - 7, lamports: 5_000_000, owner: SYSTEM_PROGRAM_ID, executable: false, rent_epoch: 0, sure: true, stale: false, data: Vec::new(),
        };
        db.put_accounts_batch(&[(keys[2], row)]).unwrap();
        complete_snapshot(&db, SLOT - 7);
        let answer = ask(&engine, "simulateBundle", json!([{ "encodedTransactions": wires }, config])).await;
        let asked = asked.lock().unwrap().join(" ");
        drop(dir);
        (answer, asked)
    };
    let lamports = |list: &Value| -> Option<Vec<Option<u64>>> {
        Some(list.as_array()?.iter().map(|account| account["lamports"].as_u64()).collect())
    };
    let shown = |answer: &Value| -> Vec<[Option<Vec<Option<u64>>>; 2]> {
        let results = answer["result"]["value"]["transactionResults"].as_array().unwrap();
        results.iter().map(|result| ["preExecutionAccounts", "postExecutionAccounts"].map(|side| lamports(&result[side]))).collect()
    };

    let all = [1, 2, 3].map(|step| ran(Value::Null, told(step)));
    let (answer, asked) = run(&all, &config).await;
    assert_eq!(asked, format!("/market/rpc/simulate-bundle?after={one},{two},{three}"));
    let had = [
        [Some(vec![Some(20)]), Some(vec![Some(11)])],
        [Some(vec![Some(21), Some(11)]), None],
        // No transaction names the third account, so it is as the chain has it.
        [None, Some(vec![Some(5_000_000), Some(13), Some(0)])],
    ];
    assert_eq!((shown(&answer), answer.get("blood")), (had.to_vec(), None), "{answer}");
    let first = &answer["result"]["value"]["transactionResults"][0];
    assert_eq!(first["postExecutionAccounts"][0]["data"], json!(["AQID", "base64"]));
    assert_eq!(first["loadedAccountsDataSize"], 99);
    let nobody = json!({ "lamports": 0, "data": ["", "base64"], "owner": encode_pubkey(&SYSTEM_PROGRAM_ID), "executable": false, "rentEpoch": 0, "space": 0 });
    assert_eq!(answer["result"]["value"]["transactionResults"][2]["postExecutionAccounts"][2], nobody);

    // Nothing comes after one that fails.
    let mut stopped = config.clone();
    stopped["postExecutionAccountsConfigs"][1] = json!({ "addresses": [one, two] });
    let failure = json!({ "InstructionError": [0, { "Custom": 1 }] });
    let (answer, _) = run(&[all[0].clone(), ran(failure, json!([]))], &stopped).await;
    assert_eq!(shown(&answer)[1], [Some(vec![Some(21), Some(11)]), None], "{answer}");
    assert_eq!((&answer["result"]["value"]["summary"]["failed"]["tx_signature"], answer.get("blood")), (&answer["result"]["value"]["summary"]["failed"]["txSignature"], None));

    // An engine that does not tell them has run the bundle all the same. And of an account that the bundle has changed our
    // own copy says nothing.
    let silent = [(); 3].map(|()| ran(Value::Null, Value::Null));
    let too_large = json!({ "known": false, "moved": true, "account": null });
    let large = [1, 2, 3].map(|step| ran(Value::Null, json!([told(step)[0], told(step)[1], too_large])));
    for results in [&silent, &large] {
        let (answer, _) = run(results, &config).await;
        assert_eq!(answer["result"]["value"]["summary"], "succeeded");
        assert_eq!((shown(&answer)[2].clone(), &answer["blood"]), ([None, None], &json!({ "accountsLeftOut": true })), "{answer}");
    }
    // Nobody asks, nobody is told.
    let (answer, asked) = run(&silent, &json!({ "skipSigVerify": true })).await;
    assert_eq!((shown(&answer), answer.get("blood")), (vec![[None, None]; 3], None));
    assert_eq!(asked, "/market/rpc/simulate-bundle");

    // One for each transaction, and nobody gets more accounts by spreading them over the transactions.
    let many = |from: usize| json!({ "addresses": (from..from + 51).map(|n| encode_pubkey(&[n as u8; 32])).collect::<Vec<_>>() });
    for wrong in [
        json!([null, null]),
        json!({ "addresses": [one] }),
        json!([null, null, { "addresses": ["nobody"] }]),
        json!([null, { "addresses": [one], "encoding": "base58" }, null]),
        json!([many(1), many(52), null]),
    ] {
        let (answer, asked) = run(&all, &json!({ "skipSigVerify": true, "postExecutionAccountsConfigs": wrong })).await;
        assert_eq!((answer["error"]["code"].as_i64(), asked.as_str()), (Some(ERR_INVALID_PARAMS), ""), "{answer}");
    }
}

#[tokio::test]
async fn a_bundle_that_stops_at_an_account_in_doubt_gets_the_account_and_runs_again() {
    // At each of the first two transactions it doubts another account, until it has been told how that stands.
    let doubted = [[0xB1; 32], [0xB2; 32]];
    let seeds = Arc::new(Mutex::new(Vec::<[u8; 32]>::new()));
    let (seen, heard) = (Arc::clone(&seeds), Arc::clone(&seeds));
    let router = Router::new()
        .route(
            "/market/rpc/simulate-bundle",
            post(move || async move {
                let known = seen.lock().unwrap().len();
                let results = vec![json!({ "err": null, "logs": [], "unitsConsumed": 150 }); (known + 1).min(3)];
                let stale: Vec<String> = doubted.iter().skip(known).take(1).map(encode_pubkey).collect();
                Json(json!({ "slot": SLOT, "sure": stale.is_empty(), "doubt": false, "failedIndex": null, "results": results, "missing": [], "stale": stale }))
            }),
        )
        .route(
            "/market/rpc/seed",
            post(move |body: Bytes| async move {
                heard.lock().unwrap().push(body[10..42].try_into().unwrap());
                Json(json!({ "ok": true }))
            }),
        );
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    tokio::spawn(async move { axum::serve(listener, router).await });
    let (engine, db, _dir) = build_engine(url, "seed-key");
    let row = |lamports| StoredAccount { lamports, rent_epoch: u64::MAX, ..nobody(SLOT - 7) };
    db.put_accounts_batch(&doubted.map(|key| (key, row(5_000_000)))).unwrap();
    complete_snapshot(&db, SLOT - 7);

    let wires = [signed(0, 1), signed(1, 1), signed(2, 1)].map(|wire| text(&wire));
    let answer = ask(&engine, "simulateBundle", json!([{ "encodedTransactions": wires }])).await;
    assert_eq!(answer["result"]["value"]["summary"], "succeeded", "{answer}");
    assert_eq!(answer["result"]["value"]["transactionResults"].as_array().map(Vec::len), Some(3));
    assert_eq!(*seeds.lock().unwrap(), doubted);
}

#[tokio::test]
async fn the_engine_gets_an_account_that_it_doubts_even_if_it_could_run_without() {
    // Both may have changed since the engine has seen them. One is known here, the other one was written to by a block.
    let (known, hot) = ([0xC1; 32], [0xC2; 32]);
    let seeds = Arc::new(Mutex::new(Vec::<Bytes>::new()));
    let run = || {
        let seeds = Arc::clone(&seeds);
        post(move || async move {
            let is_told = !seeds.lock().unwrap().is_empty();
            let units = if is_told { 200 } else { 150 };
            let stale: Vec<String> = [hot, known].iter().take(2 - usize::from(is_told)).map(encode_pubkey).collect();
            let mut said = json!({ "err": null, "logs": [], "unitsConsumed": units });
            said["results"] = json!([said.clone()]);
            for (name, value) in [("slot", json!(SLOT)), ("sure", json!(false)), ("doubt", json!(false)), ("missing", json!([])), ("stale", json!(stale))] {
                said[name] = value;
            }
            Json(said)
        })
    };
    let heard = Arc::clone(&seeds);
    let seed = post(move |body: Bytes| async move {
        heard.lock().unwrap().push(body);
        Json(json!({ "ok": true }))
    });
    let router = Router::new()
        .route("/market/rpc/simulate", run())
        .route("/market/rpc/simulate-bundle", run())
        .route("/market/rpc/seed", seed);
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    tokio::spawn(async move { axum::serve(listener, router).await });
    let (engine, db, _dir) = build_engine(url, "seed-key");
    let row = StoredAccount { lamports: 5_000_000, rent_epoch: u64::MAX, ..nobody(SLOT - 7) };
    db.put_accounts_batch(&[(known, row.clone()), (hot, row)]).unwrap();
    complete_snapshot(&db, SLOT - 7);
    block(&db, SLOT - 6, SLOT - 7, &[hot]);

    let wire = text(&signed(0, 1));
    for (method, params, units) in [
        ("simulateTransaction", json!([wire]), "/result/value/unitsConsumed"),
        ("simulateBundle", json!([[wire]]), "/result/value/transactionResults/0/unitsConsumed"),
    ] {
        seeds.lock().unwrap().clear();
        let answer = ask(&engine, method, params).await;
        assert_eq!(answer.pointer(units), Some(&json!(200)), "{answer}");
        let given = seeds.lock().unwrap();
        assert_eq!((given.len(), &given[0][8..10], &given[0][10..42]), (1, &[1, 0][..], &known[..]), "{method}");
    }
}
