//! Holds what a running state tells its streams against what its JSON-RPC answers.
//!
//! `GRPC_SOCKET` is its socket, `RPC_URL` its JSON-RPC, and `GRPC_SECONDS` how long to listen: the results come one to
//! three minutes late.

use super::geyser::slot_status::{CONFIRMED, DEAD, FINALIZED, FIRST_SHRED_RECEIVED, PROCESSED};
use super::geyser::storage::{TokenBalance, TransactionStatusMeta};
use super::geyser::subscribe_update::UpdateOneof;
use super::geyser::*;
use super::stream_tests::{named, subscribe};
use super::*;
use crate::db::error_in_bincode;
use crate::jito::JITO_TIP_ACCOUNTS;
use base64::Engine as _;
use hyper_util::rt::TokioIo;
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashMap};
use std::hash::{DefaultHasher, Hash, Hasher};
use std::time::{Duration, Instant};
use tonic::transport::{Channel, Endpoint, Uri};

/// Of every so many slots one is held against the RPC.
const ONE_OF: u64 = 25;
/// The bonding curves of pump.fun: small accounts of one program, and some change in every block.
const CURVES: &str = "6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P";

type Heard = (Instant, Vec<String>, UpdateOneof);

async fn connect(socket: String) -> Channel {
    let to_socket = tower::service_fn(move |_: Uri| {
        let socket = socket.clone();
        async move { tokio::net::UnixStream::connect(socket).await.map(TokioIo::new) }
    });
    Endpoint::from_static("http://streams").connect_with_connector(to_socket).await.unwrap()
}

/// Listens until `end` and hands everything to `keep`.
async fn listen(channel: Channel, request: SubscribeRequest, end: Instant, mut keep: impl FnMut(Heard)) {
    let (to, requests) = mpsc::channel(1);
    to.send(request).await.unwrap();
    let mut updates = subscribe(&channel, None, ReceiverStream::new(requests)).await.unwrap();
    while let Ok(update) = tokio::time::timeout_at(end.into(), updates.message()).await {
        let update = update.unwrap().expect("the stream has ended");
        keep((Instant::now(), update.filters, update.update_oneof.unwrap()));
    }
}

fn text(bytes: &[u8]) -> String {
    bs58::encode(bytes).into_string()
}

fn texts(keys: &[Vec<u8>]) -> Vec<String> {
    keys.iter().map(|key| text(key)).collect()
}

/// What the RPC says of a transaction, from what a stream has told.
fn transaction(info: &SubscribeUpdateTransactionInfo) -> Value {
    let tx = info.transaction.as_ref().unwrap();
    let message = tx.message.as_ref().unwrap();
    let header = message.header.as_ref().unwrap();
    let instructions = message.instructions.iter().map(|call| {
        json!({ "programIdIndex": call.program_id_index, "accounts": call.accounts, "data": text(&call.data) })
    });
    let mut out = json!({
        "header": {
            "numRequiredSignatures": header.num_required_signatures,
            "numReadonlySignedAccounts": header.num_readonly_signed_accounts,
            "numReadonlyUnsignedAccounts": header.num_readonly_unsigned_accounts,
        },
        "accountKeys": texts(&message.account_keys),
        "recentBlockhash": text(&message.recent_blockhash),
        "instructions": instructions.collect::<Vec<_>>(),
    });
    let mut version = json!("legacy");
    if let Some(config) = &message.config {
        version = json!(1);
        out["transactionConfig"] = json!({
            "priorityFee": config.priority_fee,
            "computeUnitLimit": config.compute_unit_limit,
            "loadedAccountsDataSizeLimit": config.loaded_accounts_data_size_limit,
            "heapSize": config.heap_size,
        });
    } else if message.versioned {
        version = json!(0);
        let lookups = message.address_table_lookups.iter().map(|lookup| {
            json!({
                "accountKey": text(&lookup.account_key),
                "writableIndexes": lookup.writable_indexes,
                "readonlyIndexes": lookup.readonly_indexes,
            })
        });
        out["addressTableLookups"] = lookups.collect();
    }
    json!({ "version": version, "transaction": { "signatures": texts(&tx.signatures), "message": out } })
}

fn balances(list: &[TokenBalance]) -> Value {
    let one = |balance: &TokenBalance| {
        let amount = balance.ui_token_amount.as_ref().unwrap();
        json!({
            "accountIndex": balance.account_index,
            "mint": balance.mint,
            "owner": balance.owner,
            "programId": balance.program_id,
            "uiTokenAmount": {
                "amount": amount.amount,
                "decimals": amount.decimals,
                "uiAmount": (amount.ui_amount > f64::EPSILON).then_some(amount.ui_amount as f32),
                "uiAmountString": amount.ui_amount_string,
            },
        })
    };
    list.iter().map(one).collect()
}

/// The same for what became of it, but the error stays as it is.
fn meta(meta: &TransactionStatusMeta) -> Value {
    let has_effect = !meta.pre_balances.is_empty();
    let inner = meta.inner_instructions.iter().map(|inner| {
        let calls = inner.instructions.iter().map(|call| {
            json!({
                "programIdIndex": call.program_id_index,
                "accounts": call.accounts,
                "data": text(&call.data),
                "stackHeight": call.stack_height,
            })
        });
        json!({ "index": inner.index, "instructions": calls.collect::<Vec<_>>() })
    });
    let mut out = json!({
        "err": meta.err.as_ref().map(|err| err.err.clone()),
        "fee": meta.fee,
        "preBalances": meta.pre_balances,
        "postBalances": meta.post_balances,
        "preTokenBalances": has_effect.then(|| balances(&meta.pre_token_balances)),
        "postTokenBalances": has_effect.then(|| balances(&meta.post_token_balances)),
        "innerInstructions": (!meta.inner_instructions_none).then(|| inner.collect::<Vec<_>>()),
        "logMessages": (!meta.log_messages_none).then_some(&meta.log_messages),
        "loadedAddresses": {
            "writable": texts(&meta.loaded_writable_addresses),
            "readonly": texts(&meta.loaded_readonly_addresses),
        },
    });
    if let Some(units) = meta.compute_units_consumed {
        out["computeUnitsConsumed"] = json!(units);
    }
    if let Some(returned) = &meta.return_data {
        let data = base64::engine::general_purpose::STANDARD.encode(&returned.data);
        out["returnData"] = json!({ "programId": text(&returned.program_id), "data": [data, "base64"] });
    }
    out
}

/// Fingerprints of how a transaction ended, of its balances, and of everything else.
fn prints(meta: &TransactionStatusMeta) -> [u64; 3] {
    let ending = TransactionStatusMeta { err: meta.err.clone(), fee: meta.fee, ..Default::default() };
    let balances = TransactionStatusMeta {
        pre_balances: meta.pre_balances.clone(),
        post_balances: meta.post_balances.clone(),
        pre_token_balances: meta.pre_token_balances.clone(),
        post_token_balances: meta.post_token_balances.clone(),
        ..Default::default()
    };
    let rest = TransactionStatusMeta {
        err: None,
        fee: 0,
        pre_balances: Vec::new(),
        post_balances: Vec::new(),
        pre_token_balances: Vec::new(),
        post_token_balances: Vec::new(),
        ..meta.clone()
    };
    [ending, balances, rest].map(|part| {
        let mut hasher = DefaultHasher::new();
        part.encode_to_vec().hash(&mut hasher);
        hasher.finish()
    })
}

/// Brings an answer of the RPC into the same form. The last digits of `uiAmount` get lost when it is read.
fn from_rpc(mut answer: Value) -> Value {
    for call in answer["transaction"]["message"]["instructions"].as_array_mut().unwrap() {
        call.as_object_mut().unwrap().remove("stackHeight");
    }
    if let Some(meta) = answer["meta"].as_object_mut() {
        meta.remove("status");
        let err = meta["err"].clone();
        meta["err"] = (!err.is_null()).then(|| error_in_bincode(&err.to_string()).unwrap()).into();
        for name in ["preTokenBalances", "postTokenBalances"] {
            for balance in meta[name].as_array_mut().into_iter().flatten() {
                let amount = &mut balance["uiTokenAmount"]["uiAmount"];
                *amount = json!(amount.as_f64().map(|amount| amount as f32));
            }
        }
    }
    answer
}

async fn ask(url: &str, method: &str, params: Value) -> Value {
    let question = json!({ "jsonrpc": "2.0", "id": 1, "method": method, "params": params });
    let answer = reqwest::Client::new().post(url).json(&question).send().await.unwrap();
    let answer: Value = answer.json().await.unwrap();
    assert!(answer.get("result").is_some(), "{method}: {answer}");
    answer["result"].clone()
}

async fn block(url: &str, slot: u64) -> Value {
    let how = json!({ "encoding": "json", "maxSupportedTransactionVersion": 1, "rewards": false });
    ask(url, "getBlock", json!([slot, how])).await
}

/// The middle and the largest of some times, in milliseconds.
fn times(mut all: Vec<Duration>) -> [u128; 2] {
    all.sort_unstable();
    [all.len() / 2, all.len().saturating_sub(1)].map(|n| all.get(n).map_or(0, Duration::as_millis))
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "needs a running state"]
async fn a_running_state_streams_what_its_rpc_answers() {
    let var = |name| std::env::var(name).unwrap();
    let (socket, url) = (var("GRPC_SOCKET"), var("RPC_URL"));
    let seconds = std::env::var("GRPC_SECONDS").map_or(240, |text| text.parse().unwrap());
    let end = Instant::now() + Duration::from_secs(seconds);
    let channel = connect(socket).await;
    let any = SubscribeRequestFilterTransactions::default;
    let slots = |filter_by_commitment, interslot_updates| SubscribeRequestFilterSlots {
        filter_by_commitment: Some(filter_by_commitment),
        interslot_updates: Some(interslot_updates),
    };
    let is_checked = |slot: u64| slot % ONE_OF == 0;

    let now = SubscribeRequest {
        transactions: named([("all", any())]),
        blocks: named([("whole", SubscribeRequestFilterBlocks::default())]),
        blocks_meta: named([("meta", SubscribeRequestFilterBlocksMeta {})]),
        slots: named([("slots", slots(false, true))]),
        ..Default::default()
    };
    // The blocks in the order in which they came, the slots with the times of their states, and whole ones to check.
    let (mut metas, mut states) = (Vec::new(), BTreeMap::<u64, HashMap<i32, Instant>>::new());
    let (mut whole, mut parts) = (BTreeMap::new(), Vec::new());
    let (mut txs, mut out_of_order, mut other_parts) = (0, 0, 0);
    let now = listen(channel.clone(), now, end, |(at, _, update)| match update {
        UpdateOneof::Transaction(tx) => {
            let info = tx.transaction.unwrap();
            out_of_order += usize::from(info.index != parts.len() as u64);
            parts.push(info);
        }
        UpdateOneof::Block(block) => {
            txs += parts.len();
            other_parts += usize::from(block.transactions != std::mem::take(&mut parts));
            if is_checked(block.slot) {
                whole.insert(block.slot, block);
            }
        }
        UpdateOneof::BlockMeta(meta) => metas.push(meta),
        UpdateOneof::Slot(slot) => {
            states.entry(slot.slot).or_default().entry(slot.status).or_insert(at);
        }
        _ => {}
    });

    let results = |commitment| SubscribeRequest {
        transactions: named([
            ("good", SubscribeRequestFilterTransactions { failed: Some(false), ..any() }),
            ("bad", SubscribeRequestFilterTransactions { failed: Some(true), ..any() }),
        ]),
        transactions_status: named([("status", any())]),
        commitment: Some(commitment),
        ..Default::default()
    };
    // What the engine says as soon as it has run a block, and when.
    let (mut at_once, mut at_once_at) = (HashMap::<Vec<u8>, (u64, [u64; 3])>::new(), BTreeMap::<u64, Instant>::new());
    let mut twice = 0;
    let engine = listen(channel.clone(), results(PROCESSED), end, |(at, _, update)| {
        if let UpdateOneof::Transaction(tx) = update {
            let info = tx.transaction.unwrap();
            at_once_at.entry(tx.slot).or_insert(at);
            twice += usize::from(at_once.insert(info.signature, (tx.slot, prints(&info.meta.unwrap()))).is_some());
        }
    });
    let mut certain = HashMap::<Vec<u8>, (u64, [u64; 3], bool)>::new();
    let (mut told, mut told_at) = (BTreeMap::<u64, Vec<SubscribeUpdateTransactionInfo>>::new(), BTreeMap::new());
    let (mut with_effect, mut good, mut bad, mut other_status) = (0, 0, 0, 0);
    let mut last = None;
    let results = listen(channel.clone(), results(CONFIRMED), end, |(at, names, update)| match update {
        UpdateOneof::Transaction(tx) => {
            let info = tx.transaction.unwrap();
            let meta = info.meta.as_ref().unwrap();
            with_effect += usize::from(!meta.pre_balances.is_empty());
            *(if names == ["good"] { &mut good } else { &mut bad }) += 1;
            other_status += usize::from((names == ["bad"]) != meta.err.is_some());
            told_at.insert(tx.slot, at);
            last = Some((info.signature.clone(), meta.err.clone()));
            certain.insert(info.signature.clone(), (tx.slot, prints(meta), !meta.pre_balances.is_empty()));
            if is_checked(tx.slot) {
                told.entry(tx.slot).or_default().push(info);
            }
        }
        UpdateOneof::TransactionStatus(status) => {
            other_status += usize::from(last.take() != Some((status.signature, status.err)));
        }
        _ => {}
    });

    let finals = SubscribeRequest {
        blocks_meta: named([("meta", SubscribeRequestFilterBlocksMeta {})]),
        slots: named([("slots", slots(true, false))]),
        commitment: Some(FINALIZED),
        ..Default::default()
    };
    let (mut final_metas, mut final_slots) = (Vec::new(), Vec::new());
    let finals = listen(channel.clone(), finals, end, |(_, _, update)| match update {
        UpdateOneof::BlockMeta(meta) => final_metas.push(meta),
        UpdateOneof::Slot(slot) => final_slots.push((slot.slot, slot.status)),
        _ => {}
    });

    let curves = SubscribeRequestFilterAccounts { owner: vec![CURVES.to_string()], ..Default::default() };
    let tips = JITO_TIP_ACCOUNTS.iter().map(|tip| tip.to_string()).collect();
    let tips = SubscribeRequestFilterAccounts { account: tips, ..Default::default() };
    let accounts = SubscribeRequest { accounts: named([("curves", curves), ("tips", tips)]), ..Default::default() };
    let (mut newest, mut updates, mut old_versions) = (HashMap::new(), HashMap::<String, usize>::new(), 0);
    let accounts = listen(channel.clone(), accounts, end, |(_, names, update)| {
        if let UpdateOneof::Account(account) = update {
            let info = account.account.unwrap();
            *updates.entry(names[0].clone()).or_default() += 1;
            let before = newest.insert(info.pubkey.clone(), (account.slot, info.clone()));
            old_versions += usize::from(before.is_some_and(|(_, before)| before.write_version >= info.write_version));
        }
    });
    tokio::join!(now, engine, results, finals, accounts);

    // The accounts first: their answers are of the newest exact slot.
    let (mut same_accounts, mut other_accounts, mut moved_on) = (0, Vec::new(), 0);
    let told_accounts: Vec<_> = newest.into_iter().collect();
    for part in told_accounts.chunks(100) {
        let keys: Vec<String> = part.iter().map(|(key, _)| text(key)).collect();
        let answer = ask(&url, "getMultipleAccounts", json!([keys, { "encoding": "base64" }])).await;
        for ((key, (slot, info)), now) in part.iter().zip(answer["value"].as_array().unwrap()) {
            let data = base64::engine::general_purpose::STANDARD.encode(&info.data);
            let is_gone = info.lamports == 0 && now.is_null();
            if is_gone || now["lamports"] == info.lamports && now["data"][0] == data && now["owner"] == text(&info.owner) {
                same_accounts += 1;
            } else if answer["context"]["slot"].as_u64() == Some(*slot) {
                other_accounts.push((text(key), *slot));
            } else {
                moved_on += 1;
            }
        }
    }
    println!(
        "accounts: {updates:?} updates of {} accounts, {same_accounts} as the RPC has them, {moved_on} have moved on, \
         other at the same slot {other_accounts:?}, versions that do not rise {old_versions}",
        told_accounts.len()
    );

    let since = |slot: &u64, status| states.get(slot).and_then(|states| states.get(&status)).copied();
    let shreds = metas.iter().filter_map(|meta| {
        Some(since(&meta.slot, PROCESSED)?.duration_since(since(&meta.slot, FIRST_SHRED_RECEIVED)?))
    });
    let count = |status| states.values().filter(|states| states.contains_key(&status)).count();
    println!(
        "now: {} blocks with {txs} transactions, {out_of_order} out of order, {other_parts} blocks other than their \
         transactions; slots processed {}, confirmed {}, final {}, dead {}; told so many ms behind the first shred \
         (middle, most) {:?}",
        metas.len(),
        count(PROCESSED),
        count(CONFIRMED),
        count(FINALIZED),
        count(DEAD),
        times(shreds.collect())
    );
    let (mut checked, mut other) = (0, 0);
    for (slot, streamed) in &whole {
        let answer = block(&url, *slot).await;
        let head = json!({
            "blockHeight": streamed.block_height.as_ref().map(|height| height.block_height),
            "blockTime": streamed.block_time.as_ref().map(|time| time.timestamp),
            "blockhash": streamed.blockhash,
            "parentSlot": streamed.parent_slot,
            "previousBlockhash": streamed.parent_blockhash,
        });
        let is_same = head.as_object().unwrap().iter().all(|(name, value)| answer[name] == *value);
        let others: Vec<_> = streamed.transactions.iter().filter(|tx| !tx.is_vote).collect();
        let answers = answer["transactions"].as_array().unwrap();
        checked += others.len();
        let differ = others.iter().zip(answers).filter(|(tx, answer)| {
            let mut answer = from_rpc((*answer).clone());
            answer.as_object_mut().unwrap().remove("meta");
            transaction(tx) != answer
        });
        let differ = differ.count();
        if !is_same || others.len() != answers.len() || differ > 0 {
            other += 1;
            println!("slot {slot}: head same {is_same}, {} of {} transactions, {differ} differ", others.len(), answers.len());
        }
    }
    println!("now against the RPC: {} blocks, {checked} transactions, {other} blocks differ", whole.len());

    let late = told_at.iter().filter_map(|(slot, at)| Some(at.duration_since(since(slot, PROCESSED)?)));
    println!(
        "results: {} blocks, {good} good, {bad} bad, {with_effect} with balances, {other_status} other statuses; told so \
         many ms behind the block (middle, most) {:?}",
        told_at.len(),
        times(late.collect())
    );
    let (mut checked, mut differ, mut left_out, mut later) = (0, 0, 0, 0);
    for (slot, streamed) in &told {
        // The first block may have begun before the stream.
        let answer = block(&url, *slot).await;
        let answers = answer["transactions"].as_array().unwrap().iter().filter(|tx| !tx["meta"].is_null());
        let mut answers: HashMap<String, Value> =
            answers.map(|tx| (tx["transaction"]["signatures"][0].as_str().unwrap().to_string(), tx.clone())).collect();
        for info in streamed {
            checked += 1;
            let Some(answer) = answers.remove(&text(&info.signature)) else {
                differ += 1;
                println!("slot {slot}: the RPC knows no result of {}", text(&info.signature));
                continue;
            };
            let (mut answer, mut own) = (from_rpc(answer), transaction(info));
            own["meta"] = meta(info.meta.as_ref().unwrap());
            if own["meta"]["preBalances"] == json!([]) && answer["meta"]["preBalances"] != json!([]) {
                later += 1;
                for name in ["err", "fee"] {
                    (own[name], answer[name]) = (own["meta"][name].take(), answer["meta"][name].take());
                }
                (own["meta"], answer["meta"]) = (Value::Null, Value::Null);
            }
            if own != answer {
                differ += 1;
                if differ <= 3 {
                    println!("slot {slot}: {} differs\n  stream {own}\n  rpc    {answer}", text(&info.signature));
                }
            }
        }
        left_out += answers.len();
    }
    println!(
        "results against the RPC: {} blocks, {checked} transactions, {differ} differ, {left_out} left out, {later} whose \
         balances the RPC knows by now",
        told.len()
    );

    // Those that come later than the others of their block are not the engine's word any more.
    let late = at_once_at.iter().filter_map(|(slot, at)| Some(at.duration_since(since(slot, PROCESSED)?)));
    let [_, most] = times(late.clone().collect());
    println!(
        "at once: {} blocks, {} transactions, {twice} told twice; told so many ms behind the block (middle, most) {:?}",
        at_once_at.len(),
        at_once.len(),
        times(late.collect())
    );
    let (from, up_to) = (at_once_at.keys().next().copied(), told_at.keys().next_back().copied());
    let is_in = |slot: &u64| from.is_some_and(|from| from <= *slot) && up_to.is_some_and(|up_to| *slot <= up_to);
    let (mut both, mut with_balances, mut not_at_once, mut otherwise) = (0, 0, 0, [0; 3]);
    for (signature, (slot, later, has_effect)) in certain.iter().filter(|(_, (slot, ..))| is_in(slot)) {
        let Some((_, first)) = at_once.get(signature) else {
            not_at_once += 1;
            continue;
        };
        both += 1;
        with_balances += usize::from(*has_effect);
        let kinds = if *has_effect { 3 } else { 1 };
        for kind in (0..kinds).filter(|kind| first[*kind] != later[*kind]) {
            otherwise[kind] += 1;
            if otherwise[kind] <= 5 {
                println!("slot {slot}: {} is certain with another {}", text(signature), ["end", "balance", "rest"][kind]);
            }
        }
    }
    let never = at_once.iter().filter(|(signature, (slot, _))| is_in(slot) && !certain.contains_key(*signature)).count();
    println!(
        "at once against what is certain: {both} transactions, {with_balances} of them with balances, with another \
         [end, balance, rest] {otherwise:?}; {not_at_once} not told at once, {never} never told again; most ms {most}"
    );

    let first = final_metas.first().map_or(0, |meta| meta.slot);
    let up_to = final_metas.last().map_or(0, |meta| meta.slot);
    let expected: Vec<_> = metas.iter().filter(|meta| (first..=up_to).contains(&meta.slot)).cloned().collect();
    let is_rising = final_slots.is_sorted_by(|one, next| one.0 < next.0);
    println!(
        "final: {} blocks, the same as at first {}, {} slots, rising {is_rising}, all of them final {}",
        final_metas.len(),
        expected == final_metas,
        final_slots.len(),
        final_slots.iter().all(|(_, status)| *status == FINALIZED)
    );
    let wrong = [out_of_order, other_parts, other, other_status, differ, other_accounts.len(), old_versions, twice];
    assert_eq!(wrong, [0; 8]);
}
