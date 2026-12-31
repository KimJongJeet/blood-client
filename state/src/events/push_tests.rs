//! What subscribers hear about accounts: only values that are right at the slot that stands next to them, and
//! never an older one after a newer one.

use super::*;
use crate::exact_tests::{layer, record};
use crate::rpc::exact::tests::complete_snapshot;
use crate::spec_shm::{SpecAccountDelta, SpecDeltaFrame, SpecRollbackFrame, SpecTxDelta};
use tempfile::{tempdir, TempDir};

type Key = [u8; 32];

const A: Key = [0xA1; 32];
const B: Key = [0xB2; 32];
const C: Key = [0xC3; 32];
const D: Key = [0xD4; 32];
const PROGRAM: Key = [0x99; 32];

fn owned_by(owner: Key, lamports: u64) -> StoredAccount {
    StoredAccount {
        slot: 90,
        lamports,
        owner,
        executable: false,
        rent_epoch: u64::MAX,
        sure: true,
        stale: false,
        data: Vec::new(),
    }
}

fn sol(lamports: u64) -> StoredAccount {
    owned_by(SYSTEM_PROGRAM_ID, lamports)
}

struct Bench {
    _dir: TempDir,
    db: Arc<StateDb>,
    hub: SubscriptionHub,
    client: u64,
    inbox: Inbox,
}

/// One client, and the full snapshot of slot 100.
fn bench(accounts: &[(Key, StoredAccount)]) -> Bench {
    let dir = tempdir().unwrap();
    let db = Arc::new(StateDb::open(dir.path(), 8).unwrap());
    db.put_accounts_batch(accounts).unwrap();
    complete_snapshot(&db, 100);
    let hub = SubscriptionHub::new();
    hub.attach_db(Arc::clone(&db));
    let (client, inbox) = hub.register_client().unwrap();
    Bench { _dir: dir, db, hub, client, inbox }
}

impl Bench {
    fn watch(&self, key: Key, commitment: Commitment) -> u64 {
        self.hub
            .subscribe_account_with_commitment(self.client, key, AccountEncoding::Base64, commitment)
            .unwrap()
    }

    fn watch_program(&self, program: Key) -> u64 {
        let filter = ProgramSubFilter {
            form: AccountEncoding::Base64.into(),
            data_size: None,
            memcmp: Vec::new(),
        };
        self.hub.subscribe_program(self.client, program, filter).unwrap()
    }

    fn new_layer(&self, base: u64, slot: u64, accounts: &[(Key, StoredAccount)]) {
        let report = self.db.apply_layer(layer(base, slot, accounts), false).unwrap();
        self.hub.publish_layer(&self.db, &report.news).unwrap();
    }

    /// The engine has a value, with a checked bank hash.
    fn engine(&self, key: Key, slot: u64, lamports: u64) {
        let row = sol(lamports);
        let change = LiveAccountChange::of_engine(&self.db, key, slot, Some(&row)).unwrap();
        self.hub.publish_accounts(&[change]);
    }

    /// The engine is sure of a value, but its bank hash was not checked.
    fn sure_engine(&self, key: Key, slot: u64, lamports: u64) {
        let row = sol(lamports);
        let change = LiveAccountChange::of_engine(&self.db, key, slot, Some(&row)).unwrap();
        self.hub.publish_sure_accounts(&[change]);
    }

    /// The engine has a value of a block that still comes in.
    fn early(&self, key: Key, slot: u64, lamports: u64) {
        self.hub.publish_spec_delta(&SpecDeltaFrame {
            slot,
            parent_slot: slot - 1,
            set_idx: 0,
            flags: 0,
            fec_done_ns: 1,
            svm_done_ns: 2,
            txs: Vec::new(),
            accounts: vec![SpecAccountDelta {
                pubkey: key,
                owner: SYSTEM_PROGRAM_ID,
                lamports,
                executable: false,
                data: Vec::new(),
            }],
        });
    }

    fn messages(&mut self) -> Vec<Value> {
        std::iter::from_fn(|| self.inbox.try_recv().ok())
            .map(|raw| serde_json::from_str(&raw).unwrap())
            .collect()
    }

    /// The subscription, the slot and the lamports of everything that came in since the last time.
    fn heard(&mut self) -> Vec<(u64, u64, u64)> {
        let number = |value: &Value| value.as_u64().unwrap();
        self.messages()
            .iter()
            .map(|message| {
                let result = &message["params"]["result"];
                let value = result["value"].get("account").unwrap_or(&result["value"]);
                let subscription = number(&message["params"]["subscription"]);
                (subscription, number(&result["context"]["slot"]), number(&value["lamports"]))
            })
            .collect()
    }
}

#[test]
fn everybody_gets_the_part_of_the_data_that_they_want() {
    let row = |data: &[u8]| StoredAccount { data: data.to_vec(), ..owned_by(PROGRAM, 5) };
    let mut bench = bench(&[(A, row(&[0; 6]))]);
    let part = |offset: usize, length: usize| {
        let config = json!({ "dataSlice": { "offset": offset, "length": length } });
        let slice = crate::rpc::parse_data_slice(config.as_object().unwrap()).unwrap();
        AccountForm { encoding: AccountEncoding::Base64, slice }
    };
    let watch = |form: AccountForm| {
        bench.hub.subscribe_account_with_commitment(bench.client, A, form, Commitment::Confirmed).unwrap()
    };
    let [whole, some, none] = [AccountEncoding::Base64.into(), part(2, 3), part(9, 1)].map(watch);
    // The filters look at all of the data.
    let first = MemcmpFilter { offset: 0, bytes: vec![1] };
    let filter = ProgramSubFilter { form: part(4, 9), data_size: Some(6), memcmp: vec![first] };
    let program = bench.hub.subscribe_program(bench.client, PROGRAM, filter).unwrap();

    bench.new_layer(100, 150, &[(A, row(&[1, 2, 3, 4, 5, 6]))]);
    let base64 = &base64::engine::general_purpose::STANDARD;
    let heard = bench.messages().into_iter().map(|message| {
        let value = &message["params"]["result"]["value"];
        let account = value.get("account").unwrap_or(value);
        let data = base64.decode(account["data"][0].as_str().unwrap()).unwrap();
        (message["params"]["subscription"].as_u64().unwrap(), data, account["space"].as_u64())
    });
    let expected = [(whole, vec![1, 2, 3, 4, 5, 6]), (some, vec![3, 4, 5]), (none, vec![]), (program, vec![5, 6])];
    let expected = expected.map(|(subscription, data)| (subscription, data, Some(6)));
    assert_eq!(heard.collect::<Vec<_>>(), expected);
}

#[test]
fn a_new_layer_is_news_for_those_who_watch_what_it_has_changed() {
    let of_program = |lamports| owned_by(PROGRAM, lamports);
    let mut bench = bench(&[(A, sol(1)), (B, sol(2)), (C, of_program(3)), (D, sol(4))]);
    let [a, b, _same] = [A, B, D].map(|key| bench.watch(key, Commitment::Confirmed));
    let program = bench.watch_program(PROGRAM);

    // It closes B. Nobody watches the last one.
    let nobodys = ([0xE5; 32], sol(50));
    bench.new_layer(100, 150, &[(A, sol(10)), (B, sol(0)), (C, of_program(30)), nobodys]);
    assert_eq!(bench.heard(), [(a, 150, 10), (b, 150, 0), (program, 150, 30)]);

    // A closed account belongs to no program, not even to the one that it names, and looks like one that never was.
    let c = bench.watch(C, Commitment::Finalized);
    bench.watch_program(SYSTEM_PROGRAM_ID);
    bench.new_layer(100, 160, &[(A, sol(10)), (B, sol(0)), (C, of_program(0))]);
    let messages = bench.messages();
    assert_eq!(messages.len(), 1, "{messages:?}");
    assert_eq!(
        messages[0]["params"],
        json!({
            "subscription": c,
            "result": {
                "context": { "slot": 160 },
                "value": {
                    "lamports": 0,
                    "owner": encode_pubkey(&SYSTEM_PROGRAM_ID),
                    "executable": false,
                    "rentEpoch": 0,
                    "space": 0,
                    "data": ["", "base64"],
                },
            },
        })
    );
}

#[test]
fn nobody_hears_an_older_value_after_a_newer_one() {
    let mut bench = bench(&[(A, sol(1))]);
    let confirmed = bench.watch(A, Commitment::Confirmed);
    let processed = bench.watch(A, Commitment::Processed);
    let both = |slot, lamports| vec![(confirmed, slot, lamports), (processed, slot, lamports)];

    bench.engine(A, 110, 10);
    assert_eq!(bench.heard(), both(110, 10));
    // This layer says how it was before that.
    bench.new_layer(100, 105, &[(A, sol(10))]);
    assert_eq!(bench.heard(), []);
    // The next one does not change it, but only now what the engine has said is exact.
    bench.new_layer(100, 120, &[(A, sol(10)), (B, sol(2))]);
    assert_eq!(bench.heard(), both(120, 10));
    bench.new_layer(100, 121, &[(A, sol(10)), (B, sol(3))]);
    assert_eq!(bench.heard(), []);

    bench.early(A, 125, 25);
    assert_eq!(bench.heard(), [(processed, 125, 25)]);
    bench.engine(A, 122, 22);
    assert_eq!(bench.heard(), [(confirmed, 122, 22)]);
    // That block is taken back.
    bench.hub.publish_spec_rollback(&SpecRollbackFrame {
        slot: 125,
        parent_slot: 124,
        set_idx: 0,
        flags: 0,
        fec_done_ns: 1,
        svm_done_ns: 2,
        reason: 1,
    });
    bench.engine(A, 124, 24);
    assert_eq!(bench.heard(), both(124, 24));

    // This answer of the engine took longer than the next layer.
    bench.new_layer(100, 130, &[(A, sol(30))]);
    assert_eq!(bench.heard(), both(130, 30));
    bench.engine(A, 128, 28);
    assert_eq!(bench.heard(), []);
}

#[test]
fn what_nobody_has_checked_goes_only_to_those_who_do_not_wait_for_the_end() {
    let mut bench = bench(&[(A, sol(1))]);
    let [processed, confirmed, finalized] =
        [Commitment::Processed, Commitment::Confirmed, Commitment::Finalized].map(|commitment| bench.watch(A, commitment));

    bench.sure_engine(A, 110, 10);
    assert_eq!(bench.heard(), [(processed, 110, 10), (confirmed, 110, 10)]);
    // The layers go on for the third one, and the others hear nothing older than what they have.
    bench.new_layer(100, 105, &[(A, sol(5))]);
    assert_eq!(bench.heard(), [(finalized, 105, 5)]);
    bench.new_layer(100, 112, &[(A, sol(10))]);
    assert_eq!(bench.heard(), [(processed, 112, 10), (confirmed, 112, 10), (finalized, 112, 10)]);
    bench.sure_engine(A, 111, 11);
    assert_eq!(bench.heard(), []);

    // It says nothing about blocks that still come in.
    bench.sure_engine(A, 120, 20);
    bench.early(A, 121, 21);
    assert_eq!(bench.heard(), [(processed, 120, 20), (confirmed, 120, 20)]);
    // Checked is checked.
    bench.engine(A, 122, 22);
    assert_eq!(bench.heard(), [(processed, 122, 22), (confirmed, 122, 22), (finalized, 122, 22)]);
}

#[test]
fn early_values_go_out_only_shortly_after_the_engine_was_checked() {
    let mut bench = bench(&[(A, sol(1)), (B, sol(2))]);
    let processed = bench.watch(A, Commitment::Processed);
    bench.early(A, 200, 1);
    assert_eq!(bench.heard(), []);
    bench.engine(B, 200, 2);
    bench.early(A, 200 + EARLY_TRUST_SLOTS, 3);
    assert_eq!(bench.heard(), [(processed, 200 + EARLY_TRUST_SLOTS, 3)]);
    bench.early(A, 201 + EARLY_TRUST_SLOTS, 4);
    assert_eq!(bench.heard(), []);
}

/// An engine that is off says of a failed transaction that it went through.
#[test]
fn early_results_go_out_only_shortly_after_the_engine_was_checked() {
    let mut bench = bench(&[(B, sol(2))]);
    let (mut feed, mut streams) = (bench.hub.subscribe_spec(), bench.hub.subscribe_grpc());
    let signature = [7; 64];
    bench.hub.subscribe_signature_with_commitment(bench.client, signature, Commitment::Processed).unwrap();
    bench.hub.subscribe_logs_with_commitment(bench.client, LogsFilter::All, Commitment::Processed).unwrap();
    let frame = |slot| SpecDeltaFrame {
        slot,
        parent_slot: slot - 1,
        set_idx: 0,
        flags: 0,
        fec_done_ns: 1,
        svm_done_ns: 2,
        txs: vec![SpecTxDelta {
            signature,
            outcome: SpecTxOutcome::Ok,
            compute_units: 450,
            mentions: vec![A],
            logs: vec!["Program log: paid".to_string()],
        }],
        accounts: vec![SpecAccountDelta {
            pubkey: A,
            owner: SYSTEM_PROGRAM_ID,
            lamports: 5,
            executable: false,
            data: Vec::new(),
        }],
    };
    let mut told = || serde_json::to_value(&*feed.try_recv().unwrap()).unwrap();

    bench.hub.publish_spec_delta(&frame(200));
    assert_eq!(bench.messages(), Vec::<Value>::new());
    assert!(streams.try_recv().is_err());
    let delta = told();
    let unknown = json!({
        "signature": encode_signature(&signature), "status": "unknown", "execVerified": false, "logsCount": 1,
    });
    assert_eq!((&delta["txs"], &delta["accounts"]), (&json!([unknown]), &json!([])));

    bench.engine(B, 200, 2);
    streams.try_recv().unwrap();
    bench.hub.publish_spec_delta(&frame(200 + EARLY_TRUST_SLOTS));
    let methods: HashSet<_> = bench.messages().iter().map(|m| m["method"].as_str().unwrap().to_string()).collect();
    assert_eq!(methods, ["signatureNotification", "logsNotification"].map(String::from).into());
    let GrpcStreamEvent::SpecDelta { accounts, .. } = &*streams.try_recv().unwrap() else { panic!("no delta") };
    assert_eq!(accounts.len(), 1);
    let delta = told();
    assert_eq!((&delta["txs"][0]["status"], &delta["txs"][0]["err"]), (&json!("ok"), &Value::Null));
    assert_eq!(delta["accounts"][0]["lamports"], 5);
}

#[test]
fn the_rent_epoch_that_the_engine_does_not_tell_is_never_made_up() {
    let old = StoredAccount { rent_epoch: 361, ..sol(2) };
    let bench = bench(&[(A, sol(1)), (B, old)]);
    let rent_epoch = |key, lamports| {
        LiveAccountChange::of_engine(&bench.db, key, 110, Some(&sol(lamports))).map(|change| change.rent_epoch)
    };
    assert_eq!(rent_epoch(A, 5), Some(u64::MAX));
    // The mark is missing in our row, and nothing says that the block has set it.
    assert_eq!(rent_epoch(B, 5), None);
    // A new account, and a closed one.
    assert_eq!(rent_epoch(C, 5), Some(u64::MAX));
    assert_eq!(rent_epoch(B, 0), Some(0));

    // Without a full snapshot an account that is missing here can still be an old one.
    let dir = tempdir().unwrap();
    let empty = StateDb::open(dir.path(), 8).unwrap();
    assert!(LiveAccountChange::of_engine(&empty, C, 110, Some(&sol(5))).is_none());
}

#[test]
fn an_account_in_doubt_is_no_news() {
    let mut bench = bench(&[(A, sol(1)), (B, sol(2))]);
    let a = bench.watch(A, Commitment::Confirmed);
    // A block writes it, and the next layer begins only after that block.
    record(&bench.db, 101, 100, &[A]);
    record(&bench.db, 102, 101, &[B]);
    bench.engine(A, 101, 11);
    assert_eq!(bench.heard(), [(a, 101, 11)]);
    bench.new_layer(101, 102, &[(B, sol(3))]);
    assert_eq!(bench.heard(), []);
    bench.new_layer(101, 103, &[(A, sol(12)), (B, sol(3))]);
    assert_eq!(bench.heard(), [(a, 103, 12)]);
}

#[test]
fn who_waits_for_a_signature_hears_its_result_once() {
    let mut bench = bench(&[]);
    let (first, other) = ([1; 64], [2; 64]);
    let sub = bench.hub.subscribe_signature(bench.client, first).unwrap();
    bench.hub.subscribe_signature(bench.client, other).unwrap();
    let mut awaited = bench.hub.awaited_signatures();
    awaited.sort();
    assert_eq!(awaited, [first, other]);

    let err = r#"{"InstructionError":[0,{"Custom":1}]}"#;
    bench.hub.publish_signature_result(&first, 77, Some(err));
    let heard: Value = serde_json::from_str(&bench.inbox.try_recv().unwrap()).unwrap();
    assert_eq!(heard["method"], "signatureNotification");
    assert_eq!(heard["params"]["subscription"], sub);
    let failed = json!({ "err": { "InstructionError": [0, { "Custom": 1 }] } });
    assert_eq!(
        heard["params"]["result"],
        json!({ "context": { "slot": 77 }, "value": failed })
    );

    // The subscription is over, and the other one goes on.
    bench.hub.publish_signature_result(&first, 77, Some(err));
    assert!(bench.inbox.try_recv().is_err());
    assert_eq!(bench.hub.awaited_signatures(), [other]);
    assert_eq!(bench.hub.stats().subscriptions, 1);
}
