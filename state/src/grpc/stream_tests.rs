//! Tests of the streams over a real connection.

use super::budget::Budget;
use super::geyser::accounts_filter::{lamports, memcmp, Filter, Lamports, Memcmp};
use super::geyser::slot_status::{CONFIRMED, DEAD, FINALIZED, FIRST_SHRED_RECEIVED, PROCESSED};
use super::geyser::subscribe_update::UpdateOneof;
use super::geyser::*;
use super::results::{self, tell_at_once, tell_new_ones};
use super::tests::build_test_legacy_tx;
use super::*;
use crate::db::effects::tests::{effect, frame, purse, put_effects};
use crate::db::effects::{Call, Effect};
use crate::db::result_tests::{CUSTOM_1, CUSTOM_1_JSON};
use crate::db::JustRun;
use crate::events::{Commitment, Inbox, LiveAccountChange, LogsFilter, MAX_WS_CLIENTS_OF_ONE};
use crate::jito::{JitoConfig, JitoRelay};
use crate::schedule::ScheduleManager;
use crate::spec_shm::SpecRollbackFrame;
use crate::tap::{process_block, BtapBlock};
use crate::types::{encode_pubkey, encode_signature, SPL_TOKEN_PROGRAM_ID, SYSTEM_PROGRAM_ID, VOTE_PROGRAM_ID};
use futures_util::Stream;
use parking_lot::Mutex;
use std::collections::HashMap;
use std::sync::atomic::AtomicBool;
use std::time::Duration;
use tempfile::{tempdir, TempDir};
use tokio::net::TcpListener;
use tokio::time::{sleep, timeout};
use tokio_stream::wrappers::TcpListenerStream;
use tonic::transport::{Channel, Endpoint};
use tonic::{Code, Streaming};

const FIRST: u64 = 1_000;
const PAYER: [u8; 32] = [1; 32];
const SHOP: [u8; 32] = [2; 32];
const DEX: [u8; 32] = [3; 32];

type Told = (Vec<String>, UpdateOneof);

/// A node whose first block is recorded, and a client's way to it.
struct Node {
    _dir: TempDir,
    db: Arc<StateDb>,
    hub: Arc<SubscriptionHub>,
    /// What the clients have heard of the results.
    told: Arc<Mutex<results::Told>>,
    address: String,
    channel: Channel,
}

/// A client that listens. It has asked for something already.
struct Client {
    to: mpsc::Sender<SubscribeRequest>,
    updates: Streaming<SubscribeUpdate>,
}

impl Node {
    async fn start() -> Self {
        Self::with(Budget::default()).await
    }

    async fn with(budget: Budget) -> Self {
        let dir = tempdir().unwrap();
        let db = Arc::new(StateDb::open(dir.path(), 8).unwrap());
        let hub = Arc::new(SubscriptionHub::new());
        let jito = Arc::new(JitoRelay::new(JitoConfig::default()).unwrap());
        let schedule = Arc::new(ScheduleManager::new());
        let rpc = Arc::new(RpcEngine::new(Arc::clone(&db), jito, schedule, String::new(), String::new()));
        let mut service = BloodGeyserService::new(Arc::clone(&db), Arc::clone(&hub), rpc, String::new());
        service.budget = Arc::new(budget);
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = format!("http://{}", listener.local_addr().unwrap());
        let server = tonic::transport::Server::builder().add_service(service);
        tokio::spawn(server.serve_with_incoming(TcpListenerStream::new(listener)));
        let channel = connect(&address).await;
        let told = Arc::new(Mutex::new(results::Told::default()));
        told.lock().up_to = FIRST;
        let node = Self { _dir: dir, db, hub, told, address, channel };
        node.record(FIRST, FIRST - 1, Vec::new());
        node
    }

    /// Records a block as the tap does, and tells of it.
    fn record(&self, slot: u64, parent_slot: u64, raw_txs: Vec<Vec<u8>>) {
        let block = BtapBlock {
            slot,
            parent_slot,
            block_time: 1_800_000_000 + slot as i64,
            blockhash: [slot as u8; 32],
            tx_count: raw_txs.len() as u32,
            raw_txs,
        };
        process_block(&self.db, block, false, Some(Arc::clone(&self.hub))).unwrap();
    }

    /// Tells what is certain, as the thread beside does it. The answer is the slot up to which everything is told.
    async fn tell_results(&self) -> u64 {
        let (db, hub, told) = (Arc::clone(&self.db), Arc::clone(&self.hub), Arc::clone(&self.told));
        let tell = move || {
            tell_new_ones(&db, &hub, &told, &AtomicBool::new(false)).unwrap();
            let up_to = told.lock().up_to;
            up_to
        };
        tokio::task::spawn_blocking(tell).await.unwrap()
    }

    /// The engine has run a block, and this is what it says of the transactions.
    fn run(&self, slot: u64, txs: &[([u8; 64], Effect<'_>)]) {
        let block = JustRun::new(slot, frame(2, [slot, slot - 1], [slot as u8; 32], txs));
        tell_at_once(&self.db, &self.hub, &block, &self.told, &AtomicBool::new(false)).unwrap();
    }

    /// A stream that has heard what is asked for.
    async fn ask(&self, request: SubscribeRequest) -> Client {
        let (to, requests) = mpsc::channel(8);
        to.send(request).await.unwrap();
        let updates = subscribe(&self.channel, None, ReceiverStream::new(requests)).await.unwrap();
        let mut client = Client { to, updates };
        assert_eq!(client.rest().await, []);
        client
    }

    /// Why a request is refused.
    async fn refusal(&self, request: SubscribeRequest) -> Status {
        let mut updates = subscribe(&self.channel, None, tokio_stream::once(request)).await.unwrap();
        timeout(Duration::from_secs(20), updates.message()).await.unwrap().unwrap_err()
    }
}

impl Client {
    async fn next(&mut self) -> Result<SubscribeUpdate, Status> {
        let update = timeout(Duration::from_secs(20), self.updates.message()).await.expect("nothing comes")?;
        Ok(update.expect("the stream has ended"))
    }

    /// Everything that is told until now: what the hub was told before this question comes before the answer.
    async fn rest(&mut self) -> Vec<Told> {
        let ping = Some(SubscribeRequestPing { id: 7 });
        self.to.send(SubscribeRequest { ping, ..Default::default() }).await.unwrap();
        let mut told = Vec::new();
        loop {
            let update = self.next().await.unwrap();
            assert!(update.created_at.is_some());
            match update.update_oneof.unwrap() {
                UpdateOneof::Pong(pong) => {
                    assert_eq!((pong.id, update.filters.len()), (7, 0));
                    return told;
                }
                UpdateOneof::Ping(_) => {}
                other => told.push((update.filters, other)),
            }
        }
    }
}

async fn connect(address: &str) -> Channel {
    Endpoint::from_shared(address.to_string()).unwrap().connect().await.unwrap()
}

pub(super) async fn subscribe(
    channel: &Channel,
    from: Option<&str>,
    requests: impl Stream<Item = SubscribeRequest> + Send + 'static,
) -> Result<Streaming<SubscribeUpdate>, Status> {
    let mut request = Request::new(requests);
    if let Some(from) = from {
        request.metadata_mut().insert("x-forwarded-for", from.parse().unwrap());
    }
    let mut client = tonic::client::Grpc::new(channel.clone()).max_decoding_message_size(usize::MAX);
    client.ready().await.unwrap();
    let path = http::uri::PathAndQuery::from_static("/geyser.Geyser/Subscribe");
    Ok(client.streaming(request, path, ProstCodec::default()).await?.into_inner())
}

pub(super) fn named<F>(filters: impl IntoIterator<Item = (&'static str, F)>) -> HashMap<String, F> {
    filters.into_iter().map(|(name, filter)| (name.to_string(), filter)).collect()
}

fn texts(keys: &[[u8; 32]]) -> Vec<String> {
    keys.iter().map(encode_pubkey).collect()
}

/// Number `n` pays `to` something.
fn transfer(n: u16, to: [u8; 32]) -> Vec<u8> {
    let mut raw = build_test_legacy_tx(9, PAYER, to, SYSTEM_PROGRAM_ID);
    raw[1..3].copy_from_slice(&n.to_le_bytes());
    raw
}

fn signature(n: u16) -> [u8; 64] {
    transfer(n, SHOP)[1..65].try_into().unwrap()
}

fn vote() -> Vec<u8> {
    let mut raw = build_test_legacy_tx(8, [8; 32], [88; 32], VOTE_PROGRAM_ID);
    // The last four bytes are what the instruction says: a vote for a tower.
    let at = raw.len() - 4;
    raw[at..].copy_from_slice(&14u32.to_le_bytes());
    raw
}

fn account(pubkey: u8, owner: [u8; 32], lamports: u64, data: &[u8]) -> LiveAccountChange {
    LiveAccountChange {
        pubkey: [pubkey; 32],
        slot: FIRST + 1,
        lamports,
        owner,
        executable: false,
        rent_epoch: u64::MAX,
        data: data.to_vec(),
    }
}

fn transactions(told: Vec<Told>) -> Vec<(Vec<String>, u64, SubscribeUpdateTransactionInfo)> {
    let only = |(filters, update)| match update {
        UpdateOneof::Transaction(tx) => (filters, tx.slot, tx.transaction.unwrap()),
        other => panic!("{other:?}"),
    };
    told.into_iter().map(only).collect()
}

fn statuses(told: Vec<Told>) -> Vec<(u64, i32)> {
    let only = |(_, update)| match update {
        UpdateOneof::Slot(slot) => (slot.slot, slot.status),
        other => panic!("{other:?}"),
    };
    told.into_iter().map(only).collect()
}

#[tokio::test]
async fn a_large_block_comes_whole_and_in_its_order() {
    let node = Node::start().await;
    let of_shop = SubscribeRequestFilterBlocks { account_include: texts(&[SHOP]), ..Default::default() };
    let empty = SubscribeRequestFilterBlocks { include_transactions: Some(false), ..Default::default() };
    let mut client = node
        .ask(SubscribeRequest {
            transactions: named([("all", SubscribeRequestFilterTransactions::default())]),
            blocks: named([("whole", SubscribeRequestFilterBlocks::default()), ("shop", of_shop), ("empty", empty)]),
            blocks_meta: named([("meta", SubscribeRequestFilterBlocksMeta {})]),
            slots: named([("slots", SubscribeRequestFilterSlots::default())]),
            ..Default::default()
        })
        .await;
    // The second one is a vote, and a few go to the shop.
    let mut raws: Vec<_> = (0..1_500).map(|n| transfer(n, if n < 5 { SHOP } else { DEX })).collect();
    raws.insert(1, vote());
    node.record(FIRST + 1, FIRST, raws.clone());

    let mut told = client.rest().await;
    let rest = told.split_off(1_501);
    let txs = transactions(told);
    for (place, ((filters, slot, tx), raw)) in txs.iter().zip(&raws).enumerate() {
        assert_eq!((filters.as_slice(), *slot, tx.index), (["all".to_string()].as_slice(), FIRST + 1, place as u64));
        assert_eq!((tx.signature.as_slice(), tx.is_vote), (&raw[1..65], place == 1));
        // Nobody knows yet what becomes of it.
        assert_eq!(tx.meta, None);
    }
    let first = txs[0].2.transaction.clone().unwrap();
    assert_eq!(first.signatures, [signature(0).to_vec()]);
    let message = first.message.unwrap();
    let header = message.header.unwrap();
    let raw = &raws[0][65..];
    assert_eq!(
        [header.num_required_signatures, header.num_readonly_signed_accounts, header.num_readonly_unsigned_accounts],
        [raw[0], raw[1], raw[2]].map(u32::from)
    );
    assert_eq!(message.account_keys, [PAYER, SHOP, SYSTEM_PROGRAM_ID].map(Vec::from));
    assert_eq!((message.instructions.len(), message.instructions[0].program_id_index), (1, 2));
    assert!(!message.versioned && message.config.is_none());

    let mut blocks = Vec::new();
    for (filters, update) in &rest[..3] {
        let UpdateOneof::Block(block) = update else { panic!("{update:?}") };
        assert_eq!((block.slot, block.parent_slot, block.executed_transaction_count), (FIRST + 1, FIRST, 1_501));
        assert_eq!(block.blockhash, encode_pubkey(&[(FIRST + 1) as u8; 32]));
        assert_eq!(block.parent_blockhash, encode_pubkey(&[FIRST as u8; 32]));
        assert_eq!(block.block_time.as_ref().unwrap().timestamp, 1_800_000_000 + FIRST as i64 + 1);
        blocks.push((filters[0].as_str(), block.transactions.len()));
        if filters[0] == "whole" {
            assert_eq!(block.transactions, txs.iter().map(|(_, _, tx)| tx.clone()).collect::<Vec<_>>());
        }
    }
    assert_eq!(blocks, [("empty", 0), ("shop", 5), ("whole", 1_501)]);
    let UpdateOneof::BlockMeta(meta) = &rest[3].1 else { panic!("{:?}", rest[3]) };
    assert_eq!((meta.slot, meta.executed_transaction_count), (FIRST + 1, 1_501));
    assert_eq!(statuses(rest[4..].to_vec()), [(FIRST + 1, PROCESSED), (FIRST + 1, CONFIRMED)]);
}

#[tokio::test]
async fn transactions_come_by_what_is_in_them() {
    let node = Node::start().await;
    let filter = SubscribeRequestFilterTransactions::default;
    let with = |include: &[[u8; 32]], exclude: &[[u8; 32]], required: &[[u8; 32]]| SubscribeRequestFilterTransactions {
        account_include: texts(include),
        account_exclude: texts(exclude),
        account_required: texts(required),
        ..Default::default()
    };
    let mut client = node
        .ask(SubscribeRequest {
            transactions: named([
                ("votes", SubscribeRequestFilterTransactions { vote: Some(true), ..filter() }),
                ("others", SubscribeRequestFilterTransactions { vote: Some(false), ..filter() }),
                ("one", SubscribeRequestFilterTransactions { signature: Some(encode_signature(&signature(1))), ..filter() }),
                ("shop or dex", with(&[SHOP, DEX], &[], &[])),
                ("not to the shop", with(&[], &[SHOP], &[])),
                ("payer and dex", with(&[], &[], &[PAYER, DEX])),
                ("nobody", with(&[PAYER], &[PAYER], &[])),
            ]),
            ..Default::default()
        })
        .await;
    node.record(FIRST + 1, FIRST, vec![transfer(0, SHOP), transfer(1, DEX), vote()]);
    let txs = transactions(client.rest().await);
    let names: Vec<Vec<&str>> = txs.iter().map(|tx| tx.0.iter().map(String::as_str).collect()).collect();
    assert_eq!(names[0], ["others", "shop or dex"]);
    assert_eq!(names[1], ["not to the shop", "one", "others", "payer and dex", "shop or dex"]);
    assert_eq!(names[2], ["not to the shop", "votes"]);
    assert_eq!(names.len(), 3);
}

/// Before, a transaction whose result was not known went out like one that had gone well.
#[tokio::test]
async fn what_became_of_a_transaction_is_told_only_when_it_is_known() {
    let node = Node::start().await;
    let filter = |failed| SubscribeRequestFilterTransactions { failed, ..Default::default() };
    let mut client = node
        .ask(SubscribeRequest {
            transactions: named([("now", filter(None)), ("good", filter(Some(false))), ("bad", filter(Some(true)))]),
            transactions_status: named([("status", filter(None)), ("bad status", filter(Some(true)))]),
            ..Default::default()
        })
        .await;
    let slot = FIRST + 1;
    node.record(slot, FIRST, vec![vote(), transfer(0, SHOP), transfer(1, SHOP), transfer(2, SHOP), transfer(3, SHOP)]);
    // No other slot between them, so that nothing is missing.
    node.record(slot + 40, slot, Vec::new());
    let now = transactions(client.rest().await);
    assert_eq!(now.len(), 5);
    assert!(now.iter().all(|(filters, _, tx)| filters == &["now"] && tx.meta.is_none()));

    node.db.set_judged(slot + 40);
    let up_to = node.tell_results().await;
    assert_eq!((client.rest().await, up_to), (vec![], FIRST));

    // Nobody has told the last one.
    node.db.update_tx_verified_status(&signature(0), None).unwrap();
    node.db.update_tx_verified_status(&signature(1), Some(CUSTOM_1_JSON.to_string())).unwrap();
    node.db.update_tx_verified_status(&signature(2), None).unwrap();
    let mut good = effect(&[10_000_000, 1, 1], &[(0, 9_994_000), (1, 1_001)]);
    good.purses = vec![purse(1, DEX, PAYER, [Some(1_500_000), None])];
    good.calls = Some(vec![
        Call { outer: 0, height: 2, program: 2, accounts: &[0, 1], data: &[7] },
        Call { outer: 0, height: 3, program: 2, accounts: &[1], data: &[8, 9] },
    ]);
    good.returned = Some((DEX, b"back"));
    good.log = Some(vec![b"Program log: paid"]);
    good.place = 1;
    put_effects(&node.db, slot, &[good], &[true]);
    node.tell_results().await;
    let results = client.rest().await;
    // It is told once.
    let up_to = node.tell_results().await;
    assert_eq!((client.rest().await, up_to), (vec![], slot + 8));

    let mut seen = Vec::new();
    let mut metas = Vec::new();
    for (filters, update) in results {
        match update {
            UpdateOneof::Transaction(tx) => {
                let info = tx.transaction.unwrap();
                let meta = info.meta.unwrap();
                seen.push((filters, info.index, meta.err.clone().map(|err| err.err)));
                metas.push(meta);
            }
            UpdateOneof::TransactionStatus(status) => {
                assert_eq!(status.slot, slot);
                assert_eq!(status.signature, signature(status.index as u16 - 1));
                seen.push((filters, status.index, status.err.map(|err| err.err)));
            }
            other => panic!("{other:?}"),
        }
    }
    let names = |names: &[&str]| names.iter().map(|name| name.to_string()).collect::<Vec<_>>();
    let failed = || Some(CUSTOM_1.to_vec());
    assert_eq!(
        seen,
        [
            (names(&["good"]), 1, None),
            (names(&["status"]), 1, None),
            (names(&["bad"]), 2, failed()),
            (names(&["bad status", "status"]), 2, failed()),
            (names(&["good"]), 3, None),
            (names(&["status"]), 3, None),
        ]
    );

    let meta = &metas[0];
    assert_eq!((meta.fee, meta.compute_units_consumed), (5_000, Some(150)));
    assert_eq!((&meta.pre_balances, &meta.post_balances), (&vec![10_000_000, 1, 1], &vec![9_994_000, 1_001, 1]));
    let [balance] = &meta.pre_token_balances[..] else { panic!("{meta:?}") };
    let amount = balance.ui_token_amount.as_ref().unwrap();
    assert_eq!((balance.account_index, &balance.mint, &balance.owner), (1, &encode_pubkey(&DEX), &encode_pubkey(&PAYER)));
    assert_eq!((amount.amount.as_str(), amount.ui_amount_string.as_str(), amount.ui_amount), ("1500000", "1.5", 1.5));
    assert_eq!((amount.decimals, &balance.program_id), (6, &encode_pubkey(&SPL_TOKEN_PROGRAM_ID)));
    assert_eq!(meta.post_token_balances, []);
    let [inner] = &meta.inner_instructions[..] else { panic!("{meta:?}") };
    let calls: Vec<_> = inner.instructions.iter().map(|call| (call.stack_height, call.data.len())).collect();
    assert_eq!((inner.index, calls), (0, vec![(Some(2), 1), (Some(3), 2)]));
    assert_eq!((&meta.log_messages, meta.log_messages_none), (&vec!["Program log: paid".to_string()], false));
    assert_eq!(meta.return_data.as_ref().unwrap().data, b"back");
    // Of the others only the result is known, and that says so.
    for meta in &metas[1..] {
        assert!(meta.inner_instructions_none && meta.log_messages_none && meta.return_data_none);
        assert_eq!((meta.pre_balances.len(), meta.compute_units_consumed), (0, None));
    }
}

/// Before, nobody who had subscribed to logs ever heard anything.
#[tokio::test]
async fn subscribers_of_logs_hear_of_every_transaction_whose_result_is_known() {
    let node = Node::start().await;
    let (client, mut inbox) = node.hub.register_client().unwrap();
    let ask = |filter, commitment| node.hub.subscribe_logs_with_commitment(client, filter, commitment).unwrap();
    let all = ask(LogsFilter::All, Commitment::Processed);
    let shop = ask(LogsFilter::Mentions(SHOP), Commitment::Finalized);
    let nobody = ask(LogsFilter::Mentions([77; 32]), Commitment::Confirmed);
    let slot = FIRST + 1;
    node.record(slot, FIRST, vec![transfer(0, SHOP), transfer(1, DEX), transfer(2, DEX), transfer(3, SHOP)]);
    node.record(slot + 40, slot, Vec::new());
    node.db.update_tx_verified_status(&signature(0), None).unwrap();
    node.db.update_tx_verified_status(&signature(1), Some(CUSTOM_1_JSON.to_string())).unwrap();
    node.db.update_tx_verified_status(&signature(2), None).unwrap();
    let (mut good, mut bad) = (effect(&[10_000_000, 1, 1], &[]), effect(&[10_000_000, 1, 1], &[]));
    good.log = Some(vec![b"Program log: paid"]);
    (bad.place, bad.err) = (1, Some(CUSTOM_1_JSON));
    bad.log = Some(vec![b"Program log: no"]);
    put_effects(&node.db, slot, &[good, bad], &[true, true]);
    node.db.set_judged(slot + 40);
    assert!(inbox.try_recv().is_err());
    node.tell_results().await;

    let told: Vec<_> = std::iter::from_fn(|| inbox.try_recv().ok())
        .map(|text| {
            let told: serde_json::Value = serde_json::from_str(&text).unwrap();
            assert_eq!(told["method"], "logsNotification");
            assert_eq!(told["params"]["result"]["context"]["slot"], slot);
            (told["params"]["subscription"].as_u64().unwrap(), told["params"]["result"]["value"].clone())
        })
        .collect();
    let value = |n, err: Option<&str>, logs: &[&str]| {
        let err = err.map(|err| serde_json::from_str::<serde_json::Value>(err).unwrap());
        serde_json::json!({ "signature": encode_signature(&signature(n)), "err": err, "logs": logs })
    };
    let paid = value(0, None, &["Program log: paid"]);
    let mut unknown = value(2, None, &[]);
    unknown["blood"] = serde_json::json!({ "logsUnknown": true });
    // Nobody has told what became of the last one.
    let expected = [(all, paid.clone()), (shop, paid), (all, value(1, Some(CUSTOM_1_JSON), &["Program log: no"])), (all, unknown)];
    assert_eq!(told, expected);
    assert!(told.iter().all(|(sub, _)| *sub != nobody));
}

/// What a socket has been told: of which subscription, and the value.
fn heard(inbox: &mut Inbox) -> Vec<(u64, serde_json::Value)> {
    let read = |text: String| {
        let mut told: serde_json::Value = serde_json::from_str(&text).unwrap();
        (told["params"]["subscription"].as_u64().unwrap(), told["params"]["result"]["value"].take())
    };
    std::iter::from_fn(|| inbox.try_recv().ok()).map(read).collect()
}

/// Before, everybody had to wait until two others had told the result.
#[tokio::test]
async fn whoever_wants_processed_hears_at_once_what_the_engine_is_sure_of() {
    let node = Node::start().await;
    let filter = |failed| SubscribeRequestFilterTransactions { failed, ..Default::default() };
    let request = |commitment| SubscribeRequest {
        transactions: named([("good", filter(Some(false))), ("bad", filter(Some(true)))]),
        transactions_status: named([("status", filter(None))]),
        commitment,
        ..Default::default()
    };
    // Whoever names no commitment wants `processed` here.
    let (mut first, mut later) = (node.ask(request(None)).await, node.ask(request(Some(CONFIRMED))).await);
    let (client, mut inbox) = node.hub.register_client().unwrap();
    let logs = |commitment| node.hub.subscribe_logs_with_commitment(client, LogsFilter::All, commitment).unwrap();
    let waits = |n, commitment| {
        node.hub.subscribe_signature_with_commitment(client, signature(n), commitment).unwrap()
    };
    let (first_logs, later_logs) = (logs(Commitment::Processed), logs(Commitment::Confirmed));
    let ends = [waits(0, Commitment::Processed), waits(1, Commitment::Processed)];
    waits(0, Commitment::Confirmed);
    waits(2, Commitment::Processed);

    let slot = FIRST + 1;
    node.record(slot, FIRST, (0..4).map(|n| transfer(n, SHOP)).collect());
    let mut good = effect(&[10_000_000, 1, 1], &[(0, 9_994_000), (1, 1_001)]);
    good.log = Some(vec![b"Program log: paid"]);
    let mut bad = effect(&[9_994_000, 1, 1], &[(0, 9_989_000)]);
    bad.err = Some(CUSTOM_1_JSON);
    bad.log = Some(vec![b"Program log: no"]);
    // It is not sure of the third one, and in the last one something is missing.
    let wrong = effect(&[9_989_000, 1, 1], &[(0, 9_983_000)]);
    node.run(slot, &[(signature(0), good.clone()), (signature(1), bad), (signature(3), wrong)]);

    let seen = |told: Vec<Told>| {
        let one = |(filters, update): Told| match update {
            UpdateOneof::Transaction(tx) => {
                let info = tx.transaction.unwrap();
                let meta = info.meta.unwrap();
                (filters.join(", "), info.index, meta.err.map(|err| err.err), meta.post_balances)
            }
            UpdateOneof::TransactionStatus(status) => {
                (filters.join(", "), status.index, status.err.map(|err| err.err), Vec::new())
            }
            other => panic!("{other:?}"),
        };
        told.into_iter().map(one).collect::<Vec<_>>()
    };
    let one = |name: &str, place, err: Option<&[u8]>, sums: &[u64]| {
        (name.to_string(), place, err.map(<[u8]>::to_vec), sums.to_vec())
    };
    assert_eq!(
        seen(first.rest().await),
        [
            one("good", 0, None, &[9_994_000, 1_001, 1]),
            one("status", 0, None, &[]),
            one("bad", 1, Some(CUSTOM_1), &[9_989_000, 1, 1]),
            one("status", 1, Some(CUSTOM_1), &[]),
        ]
    );
    assert_eq!(later.rest().await, []);
    let failed: serde_json::Value = serde_json::from_str(CUSTOM_1_JSON).unwrap();
    let logged = |n, err: &serde_json::Value, logs: &[&str]| {
        serde_json::json!({ "signature": encode_signature(&signature(n)), "err": err, "logs": logs })
    };
    let (paid, no) = (logged(0, &serde_json::Value::Null, &["Program log: paid"]), logged(1, &failed, &["Program log: no"]));
    assert_eq!(
        heard(&mut inbox),
        [
            (first_logs, paid.clone()),
            (first_logs, no),
            (ends[0], serde_json::json!({ "err": null })),
            (ends[1], serde_json::json!({ "err": failed })),
        ]
    );
    // Whoever waits for two others goes on waiting, and so does everybody of whose transaction the engine is not sure.
    let mut awaited = node.hub.awaited_signatures();
    awaited.sort_unstable();
    assert_eq!(awaited, [signature(0), signature(2)]);

    // For somebody who comes now the block is an old one.
    node.record(slot + 40, slot, Vec::new());
    let mut last = node.ask(request(Some(PROCESSED))).await;
    for n in 0..4 {
        let err = (n == 1).then(|| CUSTOM_1_JSON.to_string());
        node.db.update_tx_verified_status(&signature(n), err).unwrap();
    }
    put_effects(&node.db, slot, &[good], &[true]);
    node.db.set_judged(slot + 40);
    node.tell_results().await;
    let rest = [2, 3].map(|place| [one("good", place, None, &[]), one("status", place, None, &[])]).concat();
    let all = [
        &[one("good", 0, None, &[9_994_000, 1_001, 1]), one("status", 0, None, &[])][..],
        &[one("bad", 1, Some(CUSTOM_1), &[]), one("status", 1, Some(CUSTOM_1), &[])],
        &rest,
    ];
    let heard_by = [seen(first.rest().await), seen(later.rest().await), seen(last.rest().await)];
    assert_eq!(heard_by, [rest.clone(), all.concat(), Vec::new()]);
    let unknown = |n, err| {
        let mut value = logged(n, err, &[]);
        value["blood"] = serde_json::json!({ "logsUnknown": true });
        value
    };
    let [two, three] = [2, 3].map(|n| unknown(n, &serde_json::Value::Null));
    assert_eq!(
        heard(&mut inbox),
        [
            (later_logs, paid),
            (later_logs, unknown(1, &failed)),
            (first_logs, two.clone()),
            (later_logs, two),
            (first_logs, three.clone()),
            (later_logs, three),
        ]
    );
}

#[tokio::test]
async fn the_word_of_the_engine_only_goes_out_while_somebody_wants_it() {
    let node = Node::start().await;
    let statuses = |commitment| SubscribeRequest {
        transactions_status: named([("all", SubscribeRequestFilterTransactions::default())]),
        commitment: Some(commitment),
        ..Default::default()
    };
    let (client, _inbox) = node.hub.register_client().unwrap();
    let logs = |filter, commitment| node.hub.subscribe_logs_with_commitment(client, filter, commitment).unwrap();
    let ends = |commitment| node.hub.subscribe_signature_with_commitment(client, signature(0), commitment).unwrap();
    let mut stream = node.ask(statuses(CONFIRMED)).await;
    (logs(LogsFilter::All, Commitment::Confirmed), ends(Commitment::Finalized));
    // Blocks go out before the engine has run them.
    let blocks = SubscribeRequest { blocks: named([("all", Default::default())]), ..Default::default() };
    let _blocks = node.ask(blocks).await;
    assert!(!node.hub.wants_at_once());
    for (commitment, is_wanted) in [(PROCESSED, true), (FINALIZED, false)] {
        stream.to.send(statuses(commitment)).await.unwrap();
        stream.rest().await;
        assert_eq!(node.hub.wants_at_once(), is_wanted);
    }
    let subscriptions: [&dyn Fn() -> u64; 3] = [
        &|| logs(LogsFilter::All, Commitment::Processed),
        &|| logs(LogsFilter::Mentions(SHOP), Commitment::Processed),
        &|| ends(Commitment::Processed),
    ];
    for subscribe in subscriptions {
        let subscription = subscribe();
        assert!(node.hub.wants_at_once());
        assert!(node.hub.unsubscribe(client, subscription));
        assert!(!node.hub.wants_at_once());
    }
}

#[tokio::test]
async fn nobody_who_wants_processed_hears_of_a_block_that_was_run_before_he_came() {
    let node = Node::start().await;
    let slot = FIRST + 1;
    let pays = || effect(&[10_000_000, 1, 1], &[(0, 9_994_000), (1, 1_001)]);
    node.record(slot, FIRST, vec![transfer(0, SHOP)]);
    node.run(slot, &[(signature(0), pays())]);
    // But whoever asks for the status hears it.
    let block = node.db.chain_block(slot).unwrap().unwrap();
    assert_eq!(node.db.first_word(&block, 0), Some(None));
    let (client, mut inbox) = node.hub.register_client().unwrap();
    let logs = |commitment| node.hub.subscribe_logs_with_commitment(client, LogsFilter::All, commitment).unwrap();
    let (first, later) = (logs(Commitment::Processed), logs(Commitment::Finalized));
    // The engine says nothing of the next block.
    node.record(slot + 1, slot, vec![transfer(1, SHOP)]);
    node.record(slot + 40, slot + 1, Vec::new());
    for n in 0..2 {
        node.db.update_tx_verified_status(&signature(n), None).unwrap();
    }
    node.db.set_judged(slot + 40);
    node.tell_results().await;
    let told: Vec<_> = heard(&mut inbox).into_iter().map(|(sub, value)| (sub, value["signature"].clone())).collect();
    let [old, new] = [0, 1].map(|n| serde_json::Value::from(encode_signature(&signature(n))));
    assert_eq!(told, [(later, old), (first, new.clone()), (later, new)]);
    // Too late for the engine: it is told already.
    node.run(slot + 1, &[(signature(1), pays())]);
    assert_eq!(heard(&mut inbox), []);
}

#[tokio::test]
async fn accounts_come_by_what_is_in_them() {
    let node = Node::start().await;
    let filters = |filters: Vec<Filter>| SubscribeRequestFilterAccounts {
        owner: texts(&[DEX]),
        filters: filters
            .into_iter()
            .map(|filter| SubscribeRequestFilterAccountsFilter { filter: Some(filter) })
            .collect(),
        ..Default::default()
    };
    let memcmp = |offset, data| Filter::Memcmp(Memcmp { offset, data: Some(data) });
    let lamports = |cmp| Filter::Lamports(Lamports { cmp: Some(cmp) });
    let mut client = node
        .ask(SubscribeRequest {
            accounts: named([
                ("dex", filters(Vec::new())),
                ("five", filters(vec![Filter::Datasize(5)])),
                ("2 at 1", filters(vec![memcmp(1, memcmp::Data::Bytes(vec![2]))])),
                ("base58", filters(vec![memcmp(0, memcmp::Data::Base58(bs58::encode([1, 2]).into_string()))])),
                ("base64", filters(vec![memcmp(3, memcmp::Data::Base64("BAU=".to_string()))])),
                ("poor", filters(vec![lamports(lamports::Cmp::Lt(100)), lamports(lamports::Cmp::Ne(50))])),
                ("rich", filters(vec![lamports(lamports::Cmp::Gt(100))])),
                ("coin", SubscribeRequestFilterAccounts {
                    account: texts(&[[4; 32]]),
                    filters: vec![SubscribeRequestFilterAccountsFilter { filter: Some(Filter::TokenAccountState(true)) }],
                    ..Default::default()
                }),
                ("both", SubscribeRequestFilterAccounts {
                    account: texts(&[[1; 32], [3; 32]]),
                    owner: texts(&[DEX]),
                    ..Default::default()
                }),
            ]),
            accounts_data_slice: vec![
                SubscribeRequestAccountsDataSlice { offset: 0, length: 1 },
                SubscribeRequestAccountsDataSlice { offset: 3, length: 2 },
                SubscribeRequestAccountsDataSlice { offset: 5, length: 9 },
            ],
            ..Default::default()
        })
        .await;
    let mut coin = vec![0; 165];
    coin[108] = 1;
    node.hub.publish_accounts(&[
        account(1, DEX, 100, &[1, 2, 3, 4, 5]),
        account(2, DEX, 50, &[1]),
        account(3, SHOP, 1_000, &[1, 2, 3, 4, 5]),
        account(4, SPL_TOKEN_PROGRAM_ID, 1, &coin),
        account(5, DEX, 101, &[]),
        // It has the length of a token account, but it is not set up.
        account(4, SPL_TOKEN_PROGRAM_ID, 1, &[0; 165]),
    ]);
    let mut seen = Vec::new();
    for (filters, update) in client.rest().await {
        let UpdateOneof::Account(update) = update else { panic!("{update:?}") };
        let account = update.account.unwrap();
        assert_eq!((update.slot, update.is_startup, account.rent_epoch), (FIRST + 1, false, u64::MAX));
        seen.push((account.pubkey[0], filters.join(", "), account.data));
    }
    let told = |key, names: &str, data: &[u8]| (key, names.to_string(), data.to_vec());
    assert_eq!(
        seen,
        [
            told(1, "2 at 1, base58, base64, both, dex, five", &[1, 4, 5]),
            told(2, "dex", &[1]),
            told(4, "coin", &[&[0][..], &[0; 2], &[0; 9]].concat()),
            told(5, "dex, rich", &[]),
        ]
    );
}

/// The client sorts updates of the same slot by their version. Before, that was the slot itself.
#[tokio::test]
async fn a_later_update_of_an_account_has_a_higher_version() {
    let node = Node::start().await;
    let request = |commitment, owner| SubscribeRequest {
        accounts: named([("a", SubscribeRequestFilterAccounts { owner: texts(&[owner]), ..Default::default() })]),
        commitment: Some(commitment),
        ..Default::default()
    };
    let mut one = node.ask(request(PROCESSED, DEX)).await;
    let mut other = node.ask(request(CONFIRMED, SHOP)).await;
    for lamports in 1..4 {
        node.hub.publish_accounts(&[account(1, DEX, lamports, &[]), account(2, SHOP, lamports, &[])]);
    }
    let versions = |told: Vec<Told>| {
        let version = |(_, update)| match update {
            UpdateOneof::Account(update) => update.account.map(|account| (account.lamports, account.write_version)).unwrap(),
            other => panic!("{other:?}"),
        };
        told.into_iter().map(version).collect::<Vec<_>>()
    };
    let (one, other) = (versions(one.rest().await), versions(other.rest().await));
    let first = one[0].1;
    assert_eq!(one, [(1, first), (2, first + 2), (3, first + 4)]);
    assert_eq!(other, [(1, first + 1), (2, first + 3), (3, first + 5)]);
    // A node that starts later begins above all of them.
    let later = Node::start().await;
    let mut client = later.ask(request(PROCESSED, DEX)).await;
    later.hub.publish_accounts(&[account(1, DEX, 9, &[])]);
    assert!(versions(client.rest().await)[0].1 > first + 5);
}

/// Before, a wrong address was left out of its filter in silence, and the filter fitted everything.
#[tokio::test]
async fn what_cannot_be_served_is_refused_with_the_reason() {
    let node = Node::start().await;
    let of_accounts = |filter: SubscribeRequestFilterAccounts| SubscribeRequest {
        accounts: named([("a", filter)]),
        ..Default::default()
    };
    let of_txs = |filter: SubscribeRequestFilterTransactions| SubscribeRequest {
        transactions: named([("t", filter)]),
        ..Default::default()
    };
    let of_blocks = |filter: SubscribeRequestFilterBlocks| SubscribeRequest {
        blocks: named([("b", filter)]),
        ..Default::default()
    };
    let of_dex = |filter: Option<Filter>| {
        of_accounts(SubscribeRequestFilterAccounts {
            owner: texts(&[DEX]),
            filters: vec![SubscribeRequestFilterAccountsFilter { filter }],
            ..Default::default()
        })
    };
    let bytes = |data| of_dex(Some(Filter::Memcmp(Memcmp { offset: 0, data })));
    let odd = || vec!["not an address".to_string()];
    let slices = |parts: &[(u64, u64)]| SubscribeRequest {
        accounts_data_slice: parts
            .iter()
            .map(|(offset, length)| SubscribeRequestAccountsDataSlice { offset: *offset, length: *length })
            .collect(),
        ..Default::default()
    };
    let many = (0..1_001).map(|n| (n.to_string(), SubscribeRequestFilterSlots::default())).collect();
    let tx = SubscribeRequestFilterTransactions::default;
    let wrong = [
        (SubscribeRequest { commitment: Some(3), ..Default::default() }, "commitment"),
        (SubscribeRequest { slots: many, ..Default::default() }, "1001 filters"),
        (of_accounts(SubscribeRequestFilterAccounts::default()), "filter \"a\""),
        (of_accounts(SubscribeRequestFilterAccounts { account: odd(), ..Default::default() }), "not an address"),
        (of_accounts(SubscribeRequestFilterAccounts { owner: odd(), ..Default::default() }), "not an address"),
        (of_dex(None), "kind of filter"),
        (of_dex(Some(Filter::TokenAccountState(false))), "token_account_state"),
        (of_dex(Some(Filter::Lamports(Lamports { cmp: None }))), "lamports"),
        (bytes(None), "memcmp"),
        (bytes(Some(memcmp::Data::Base58("0OIl".to_string()))), "memcmp"),
        (bytes(Some(memcmp::Data::Base64("?".to_string()))), "memcmp"),
        (bytes(Some(memcmp::Data::Bytes(vec![0; 129]))), "128 bytes"),
        (bytes(Some(memcmp::Data::Base58("2".repeat(100_000)))), "128 bytes"),
        (of_txs(SubscribeRequestFilterTransactions { signature: Some("x".to_string()), ..tx() }), "no signature"),
        (of_txs(SubscribeRequestFilterTransactions { account_include: odd(), ..tx() }), "not an address"),
        (of_txs(SubscribeRequestFilterTransactions { account_exclude: odd(), ..tx() }), "not an address"),
        (of_txs(SubscribeRequestFilterTransactions { account_required: odd(), ..tx() }), "not an address"),
        (of_blocks(SubscribeRequestFilterBlocks { account_include: odd(), ..Default::default() }), "not an address"),
        (slices(&[(0, 5), (4, 5)]), "overlap"),
        (slices(&[(5, 5), (0, 5)]), "out of order"),
        (slices(&[(u64::MAX, 1)]), "accounts_data_slice"),
    ];
    for (request, why) in wrong {
        let status = node.refusal(request).await;
        assert_eq!(status.code(), Code::InvalidArgument, "{status:?}");
        assert!(status.message().contains(why), "{status:?} for {why}");
    }
    let status = |filter| SubscribeRequest { transactions_status: named([("t", filter)]), ..Default::default() };
    let not_ours = [
        SubscribeRequest { from_slot: Some(5), ..Default::default() },
        of_txs(SubscribeRequestFilterTransactions { vote: Some(true), failed: Some(false), ..tx() }),
        status(SubscribeRequestFilterTransactions { vote: Some(true), ..tx() }),
        of_blocks(SubscribeRequestFilterBlocks { include_accounts: Some(true), ..Default::default() }),
        of_blocks(SubscribeRequestFilterBlocks { include_entries: Some(true), ..Default::default() }),
        of_accounts(SubscribeRequestFilterAccounts {
            owner: texts(&[DEX]),
            nonempty_txn_signature: Some(true),
            ..Default::default()
        }),
    ];
    for request in not_ours {
        let status = node.refusal(request).await;
        assert_eq!(status.code(), Code::Unimplemented, "{status:?}");
    }
    // Nobody of them keeps a place or a filter.
    for _ in 0..200 {
        if node.hub.stats().clients == 0 {
            break;
        }
        sleep(Duration::from_millis(10)).await;
    }
    assert_eq!(node.hub.stats().clients, 0);
}

/// Before, finalized meant the same as confirmed, and nobody was ever told that a slot is final.
#[tokio::test]
async fn final_is_what_the_chain_has_kept_for_32_slots() {
    let node = Node::start().await;
    let request = |commitment| SubscribeRequest {
        commitment: Some(commitment),
        slots: named([("s", SubscribeRequestFilterSlots::default())]),
        blocks_meta: named([("m", SubscribeRequestFilterBlocksMeta {})]),
        accounts: named([("a", SubscribeRequestFilterAccounts { owner: texts(&[DEX]), ..Default::default() })]),
        ..Default::default()
    };
    let mut early = node.ask(request(PROCESSED)).await;
    let mut late = node.ask(request(FINALIZED)).await;
    fn short(told: Vec<Told>) -> Vec<(char, u64, i32)> {
        let one = |(_, update)| match update {
            UpdateOneof::Slot(slot) => ('s', slot.slot, slot.status),
            UpdateOneof::BlockMeta(meta) => ('m', meta.slot, 0),
            UpdateOneof::Account(account) => ('a', account.slot, 0),
            other => panic!("{other:?}"),
        };
        told.into_iter().map(one).collect()
    }

    let [one, left, two] = [FIRST + 1, FIRST + 2, FIRST + 3];
    node.record(one, FIRST, Vec::new());
    node.hub.publish_accounts(&[account(1, DEX, 1, &[])]);
    // The chain goes on without this one.
    node.record(left, one, Vec::new());
    node.record(two, one, Vec::new());
    let blocks = |slot| [('m', slot, 0), ('s', slot, PROCESSED), ('s', slot, CONFIRMED)];
    assert_eq!(
        short(early.rest().await),
        [&blocks(one)[..], &[('a', one, 0)], &blocks(left), &blocks(two)].concat()
    );
    let slots = |slot| [('s', slot, PROCESSED), ('s', slot, CONFIRMED)];
    assert_eq!(short(late.rest().await), [slots(one), slots(left), slots(two)].concat());

    let tip = left + 32;
    node.record(tip, two, Vec::new());
    assert_eq!(short(early.rest().await), [&blocks(tip)[..], &[('s', one, FINALIZED)]].concat());
    let final_one = [('m', one, 0), ('s', one, FINALIZED), ('a', one, 0)];
    assert_eq!(short(late.rest().await), [&slots(tip)[..], &final_one].concat());
    node.record(tip + 1, tip, Vec::new());
    let final_two = [('m', two, 0), ('s', two, FINALIZED)];
    assert_eq!(short(late.rest().await), [&slots(tip + 1)[..], &final_two].concat());
}

#[tokio::test]
async fn a_slot_filter_says_which_states_it_wants() {
    let node = Node::start().await;
    let filter = |by_commitment, with_all| SubscribeRequestFilterSlots {
        filter_by_commitment: by_commitment,
        interslot_updates: with_all,
    };
    let mut clients = Vec::new();
    for (commitment, filter) in [
        (PROCESSED, filter(None, None)),
        (CONFIRMED, filter(Some(true), None)),
        (FINALIZED, filter(Some(true), Some(true))),
        (PROCESSED, filter(None, Some(true))),
    ] {
        let slots = named([("s", filter)]);
        clients.push(node.ask(SubscribeRequest { commitment: Some(commitment), slots, ..Default::default() }).await);
    }
    let slot = FIRST + 1;
    node.hub.publish_early_slot(slot, FIRST);
    node.record(slot, FIRST, Vec::new());
    let rollback = |reason| SpecRollbackFrame {
        slot: slot + 1,
        parent_slot: slot,
        set_idx: 0,
        flags: 0,
        fec_done_ns: 0,
        svm_done_ns: 0,
        reason,
    };
    node.hub.publish_spec_rollback(&rollback(1));
    node.record(slot + 32, slot, Vec::new());
    let mut told = Vec::new();
    for client in &mut clients {
        told.push(client.rest().await);
    }
    let UpdateOneof::Slot(dead) = &told[3][3].1 else { panic!("{:?}", told[3][3]) };
    assert_eq!((dead.slot, dead.parent, dead.dead_error.as_deref()), (slot + 1, Some(slot), Some("skipped")));
    let mut told = told.into_iter().map(statuses);
    let next = [(slot + 32, PROCESSED), (slot + 32, CONFIRMED), (slot, FINALIZED)];
    let recorded = [(slot, PROCESSED), (slot, CONFIRMED)];
    assert_eq!(told.next().unwrap(), [&recorded[..], &next].concat());
    assert_eq!(told.next().unwrap(), [(slot, CONFIRMED), (slot + 32, CONFIRMED)]);
    assert_eq!(told.next().unwrap(), [(slot, FINALIZED)]);
    let all = [&[(slot, FIRST_SHRED_RECEIVED)][..], &recorded, &[(slot + 1, DEAD)], &next];
    assert_eq!(told.next().unwrap(), all.concat());
}

#[tokio::test]
async fn a_block_that_was_missed_is_told_late_but_only_once() {
    let node = Node::start().await;
    let slots = named([("s", SubscribeRequestFilterSlots { filter_by_commitment: Some(true), ..Default::default() })]);
    let mut client = node.ask(SubscribeRequest { slots, ..Default::default() }).await;
    node.record(FIRST + 3, FIRST + 2, Vec::new());
    node.record(FIRST + 1, FIRST, Vec::new());
    node.record(FIRST + 2, FIRST + 1, Vec::new());
    // This one was missed before the stream began.
    node.record(FIRST - 1, FIRST - 2, Vec::new());
    let told = statuses(client.rest().await);
    assert_eq!(told, [3, 1, 2].map(|n| (FIRST + n, PROCESSED)));
}

/// Before, what did not fit into its queue was left out, and the client never knew.
#[tokio::test]
async fn a_client_that_does_not_keep_up_is_sent_away_with_the_reason() {
    let node = Node::start().await;
    let accounts = named([("a", SubscribeRequestFilterAccounts { owner: texts(&[DEX]), ..Default::default() })]);
    let mut client = node.ask(SubscribeRequest { accounts, ..Default::default() }).await;
    assert_eq!(node.hub.watched().programs, HashSet::from([DEX]));
    let data = vec![7; 8 << 20];
    for key in 0..20 {
        node.hub.publish_accounts(&[account(key, DEX, 1, &data)]);
    }
    let mut got = Vec::new();
    let why = loop {
        match client.next().await {
            Ok(update) => {
                let Some(UpdateOneof::Account(update)) = update.update_oneof else { panic!("{update:?}") };
                got.push(update.account.unwrap().pubkey[0]);
            }
            Err(why) => break why,
        }
    };
    assert_eq!((why.code(), why.message().contains("too much waits")), (Code::ResourceExhausted, true), "{why:?}");
    // What has come until then is without a gap.
    assert_eq!(got, (0..got.len() as u8).collect::<Vec<_>>());
    assert!((1..20).contains(&got.len()), "{got:?}");
    drop(client);
    for _ in 0..200 {
        if node.hub.stats().clients == 0 {
            break;
        }
        sleep(Duration::from_millis(10)).await;
    }
    assert_eq!((node.hub.stats().clients, node.hub.watched().programs.len()), (0, 0));
}

#[tokio::test]
async fn a_client_whose_filters_take_too_much_work_is_sent_away_with_the_reason() {
    let node = Node::with(Budget::new(Duration::ZERO)).await;
    let slots = named([("s", SubscribeRequestFilterSlots::default())]);
    let why = node.refusal(SubscribeRequest { slots, ..Default::default() }).await;
    assert_eq!((why.code(), why.message().contains("too much work")), (Code::ResourceExhausted, true), "{why:?}");
}

#[tokio::test]
async fn one_address_gets_only_so_many_streams() {
    let node = Node::start().await;
    // A connection carries 200 streams.
    let channels = [connect(&node.address).await, connect(&node.address).await];
    let open = |n: usize, from: &'static str| {
        let channel = channels[n % 2].clone();
        let (to, requests) = mpsc::channel(1);
        async move { Ok((to, subscribe(&channel, Some(from), ReceiverStream::new(requests)).await?)) }
    };
    let mut streams = Vec::new();
    for n in 0..MAX_WS_CLIENTS_OF_ONE {
        streams.push(open(n, "203.0.113.7").await.unwrap());
    }
    let why: Status = open(0, "203.0.113.7").await.unwrap_err();
    assert_eq!((why.code(), why.message()), (Code::ResourceExhausted, "too many streams from one address"));
    let _other = open(1, "203.0.113.8").await.unwrap();
    streams.pop();
    for _ in 0..200 {
        if node.hub.stats().clients == MAX_WS_CLIENTS_OF_ONE as u64 {
            break;
        }
        sleep(Duration::from_millis(10)).await;
    }
    open(0, "203.0.113.7").await.unwrap();
}

/// Before, the stream ended with the last request.
#[tokio::test]
async fn a_client_that_has_nothing_more_to_ask_still_listens() {
    let node = Node::start().await;
    let request = SubscribeRequest {
        blocks_meta: named([("m", SubscribeRequestFilterBlocksMeta {})]),
        ..Default::default()
    };
    let ping = SubscribeRequest { ping: Some(SubscribeRequestPing { id: 1 }), ..Default::default() };
    let mut updates = subscribe(&node.channel, None, tokio_stream::iter([request, ping])).await.unwrap();
    let pong = updates.message().await.unwrap().unwrap().update_oneof;
    assert_eq!(pong, Some(UpdateOneof::Pong(SubscribeUpdatePong { id: 1 })));
    sleep(Duration::from_millis(50)).await;
    node.record(FIRST + 1, FIRST, Vec::new());
    let update = timeout(Duration::from_secs(20), updates.message()).await.unwrap().unwrap().unwrap();
    let Some(UpdateOneof::BlockMeta(meta)) = update.update_oneof else { panic!("{update:?}") };
    assert_eq!(meta.slot, FIRST + 1);
}

/// A new request takes the place of the one before, and the hub brings what this one wants.
#[tokio::test]
async fn a_stream_can_ask_for_something_else() {
    let node = Node::start().await;
    let of = |key: [u8; 32]| SubscribeRequest {
        accounts: named([("a", SubscribeRequestFilterAccounts { account: texts(&[key]), ..Default::default() })]),
        ..Default::default()
    };
    let mut one = node.ask(of([1; 32])).await;
    let mut other = node.ask(of([1; 32])).await;
    assert!(node.hub.watches_account(&[1; 32]) && !node.hub.watches_programs());
    one.to.send(of([2; 32])).await.unwrap();
    assert_eq!(one.rest().await, []);
    assert!(node.hub.watches_account(&[1; 32]) && node.hub.watches_account(&[2; 32]));
    node.hub.publish_accounts(&[account(1, DEX, 1, &[]), account(2, DEX, 1, &[])]);
    let keys = |told: Vec<Told>| {
        let key = |(_, update)| match update {
            UpdateOneof::Account(update) => update.account.unwrap().pubkey[0],
            other => panic!("{other:?}"),
        };
        told.into_iter().map(key).collect::<Vec<_>>()
    };
    assert_eq!((keys(one.rest().await), keys(other.rest().await)), (vec![2], vec![1]));
    other.to.send(SubscribeRequest::default()).await.unwrap();
    assert_eq!(other.rest().await, []);
    assert!(!node.hub.watches_account(&[1; 32]) && !node.hub.wants_transactions() && !node.hub.wants_results());
}
