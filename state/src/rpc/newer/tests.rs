use super::super::tests::{build_engine, read_response_json};
use super::*;
use crate::exact_tests::call;
use crate::rpc::exact::tests::{block, snapshot};
use axum::routing::post;
use axum::{Json, Router};

const X: u64 = 480_000_000;
const US: Key = [0xA1; 32];
const THEM: Key = [0xB2; 32];

fn fees() -> Key {
    decode_pubkey("pfeeUxB6jkeY1Hxd7CsFCAjcbHA9rWtchMGdZ6VojVZ").unwrap()
}

fn pump() -> Key {
    decode_pubkey("6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P").unwrap()
}

/// How the fees of a coin are shared. Who gets the first part stands at 80.
fn split(first: Key) -> StoredAccount {
    let mut data = vec![7; 120];
    data[80..112].copy_from_slice(&first);
    StoredAccount {
        slot: X,
        lamports: 1,
        owner: fees(),
        executable: false,
        rent_epoch: u64::MAX,
        sure: true,
        stale: false,
        data,
    }
}

/// An engine: the last block that it has executed, the accounts that it knows, and those that it was asked for.
#[derive(Default)]
struct Mock {
    slot: AtomicU64,
    is_catching_up: AtomicBool,
    accounts: Mutex<HashMap<Key, Option<StoredAccount>>>,
    asked: Mutex<Vec<u8>>,
}

impl Mock {
    async fn start(self: &Arc<Self>) -> String {
        let mock = Arc::clone(self);
        serve(move |question| {
            let slot = mock.slot.load(Ordering::SeqCst);
            let accounts: Vec<Value> = question.split_whitespace().map(|key| mock.account(slot, key)).collect();
            async move { Json(json!({ "slot": slot, "bankHashVerified": false, "accounts": accounts })) }
        })
        .await
    }

    fn account(&self, slot: u64, key: &str) -> Value {
        let key = decode_pubkey(key).unwrap();
        self.asked.lock().unwrap().push(key[0]);
        let accounts = self.accounts.lock().unwrap();
        let known = accounts.get(&key);
        let is_catching_up = self.is_catching_up.load(Ordering::SeqCst);
        json!({
            "slot": slot,
            "known": known.is_some(),
            "sure": known.is_some() && !is_catching_up,
            "bankHashVerified": false,
            "stale": is_catching_up,
            "account": known.cloned().flatten().map(|row| json!({
                "lamports": row.lamports,
                "owner": encode_pubkey(&row.owner),
                "executable": false,
                "space": row.data.len(),
                "dataBase64": base64::engine::general_purpose::STANDARD.encode(&row.data),
            })),
        })
    }

    /// Executes a block that leaves these accounts like this.
    fn execute(&self, slot: u64, accounts: &[(u8, Option<StoredAccount>)]) {
        self.accounts.lock().unwrap().extend(accounts.iter().map(|(n, row)| ([*n; 32], row.clone())));
        self.slot.store(slot, Ordering::SeqCst);
    }

    fn asked(&self) -> Vec<u8> {
        let mut asked = std::mem::take(&mut *self.asked.lock().unwrap());
        asked.sort_unstable();
        asked
    }
}

/// Answers questions for accounts, and returns where.
async fn serve<F, A>(answer: impl Fn(String) -> F + Clone + Send + Sync + 'static) -> String
where
    F: std::future::Future<Output = A> + Send + 'static,
    A: axum::response::IntoResponse + 'static,
{
    let router = Router::new().route("/market/rpc/accounts", post(answer));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    tokio::spawn(async move { axum::serve(listener, router).await });
    url
}

/// Records a block that calls `program` with these accounts.
fn calls(db: &StateDb, slot: u64, program: Key, accounts: &[u8]) {
    let keys: Vec<Key> = accounts.iter().map(|n| [*n; 32]).collect();
    db.note_calls(slot, &[call(program, &keys, &[])]);
    block(db, slot, slot - 1, &keys);
}

/// What belongs to a program and has our address at 80, with everything that stands beside it.
async fn answer(engine: &RpcEngine, method: &str, program: Key, mut config: Value) -> Value {
    config["encoding"] = json!("base64");
    config["filters"] = json!([{ "memcmp": { "offset": 80, "bytes": encode_pubkey(&US) } }]);
    let params = json!([encode_pubkey(&program), config]);
    let body = json!({ "jsonrpc": "2.0", "id": 1, "method": method, "params": params });
    let answer = engine.handle_post(&HeaderMap::new(), Bytes::from(body.to_string())).await;
    read_response_json(answer).await.2
}

async fn ask(engine: &RpcEngine, method: &str, program: Key, config: Value) -> Value {
    answer(engine, method, program, config).await["result"].clone()
}

/// The accounts that an answer shows as they were at a slot after its own.
fn newer(answer: &Value) -> Vec<(u8, u64)> {
    let slots = answer["blood"]["newerAccounts"].as_object().into_iter().flatten();
    let mut newer: Vec<_> =
        slots.map(|(key, slot)| (decode_pubkey(key).unwrap()[0], slot.as_u64().unwrap())).collect();
    newer.sort_unstable();
    newer
}

fn numbers(accounts: &Value) -> Vec<u8> {
    let accounts = accounts.as_array().unwrap_or_else(|| panic!("no list: {accounts}"));
    accounts.iter().map(|account| decode_pubkey(account["pubkey"].as_str().unwrap()).unwrap()[0]).collect()
}

async fn ours(engine: &RpcEngine, commitment: &str) -> Vec<u8> {
    numbers(&ask(engine, "getProgramAccounts", fees(), json!({ "commitment": commitment })).await)
}

#[tokio::test]
async fn an_account_is_in_the_list_as_soon_as_the_engine_has_executed_its_block() {
    let mock = Arc::new(Mock::default());
    let (engine, db, _dir) = build_engine(mock.start().await, "");
    let ours = |commitment| ours(&engine, commitment);
    snapshot(&db, X, &[([1; 32], split(US)), ([2; 32], split(THEM)), ([3; 32], split(US))]);
    assert_eq!((ours("processed").await, mock.asked()), (vec![1, 3], vec![]));

    // Of those that were there before one is ours now. Nobody has checked these, so only `processed` has them.
    calls(&db, X + 1, fees(), &[2, 3, 4, 5]);
    mock.execute(X + 1, &[2, 3, 4].map(|n| (n, Some(split(US)))));
    mock.execute(X + 1, &[(5, Some(split(THEM)))]);
    for commitment in ["finalized", "confirmed"] {
        assert_eq!((ours(commitment).await, mock.asked()), (vec![1, 3], vec![]));
    }
    assert_eq!((ours("processed").await, mock.asked()), (vec![1, 2, 3, 4], vec![2, 3, 4, 5]));
    assert_eq!((ours("processed").await, mock.asked()), (vec![1, 2, 3, 4], vec![]));
    let whole = ask(&engine, "getProgramAccounts", fees(), json!({ "commitment": "processed" })).await;
    assert_eq!(whole[3]["account"], whole[0]["account"]);

    // However often it is asked: the engine is behind this block, and then it is not.
    calls(&db, X + 2, fees(), &[6]);
    for _ in 0..6 {
        assert_eq!((ours("processed").await, mock.asked()), (vec![1, 2, 3, 4], vec![6]));
    }
    mock.execute(X + 2, &[(6, Some(split(US)))]);
    assert_eq!((ours("processed").await, mock.asked()), (vec![1, 2, 3, 4, 6], vec![6]));

    // Two are closed again, one of them stands in the list of X. One the engine does not know.
    calls(&db, X + 3, fees(), &[3, 4, 7]);
    mock.execute(X + 3, &[(3, None), (4, None)]);
    assert_eq!((ours("processed").await, mock.asked()), (vec![1, 2, 6], vec![3, 4, 7]));
    assert_eq!((ours("processed").await, mock.asked()), (vec![1, 2, 6], vec![]));
    tokio::time::sleep(AGAIN).await;
    assert_eq!((ours("processed").await, mock.asked()), (vec![1, 2, 6], vec![7]));
    calls(&db, X + 4, fees(), &[7]);
    mock.execute(X + 4, &[(7, Some(split(US)))]);
    assert_eq!((ours("processed").await, mock.asked()), (vec![1, 2, 6, 7], vec![7]));

    // The next layer has all of them, and something else about one.
    let gone = StoredAccount { lamports: 0, ..split(US) };
    snapshot(&db, X + 4, &[([2; 32], split(THEM)), ([3; 32], gone), ([6; 32], split(US)), ([7; 32], split(US))]);
    for commitment in ["finalized", "confirmed", "processed"] {
        assert_eq!((ours(commitment).await, mock.asked()), (vec![1, 6, 7], vec![]));
    }
}

#[tokio::test]
async fn no_account_is_lost_while_the_engine_catches_up() {
    let mock = Arc::new(Mock::default());
    let (engine, db, _dir) = build_engine(mock.start().await, "");
    snapshot(&db, X, &[([1; 32], split(US))]);
    let new: Vec<u8> = (2..=250).collect();
    calls(&db, X + 1, fees(), &new);
    mock.execute(X + 1, &new.iter().map(|n| (*n, Some(split(US)))).collect::<Vec<_>>());
    mock.is_catching_up.store(true, Ordering::SeqCst);

    // It is sure of nothing, so it is asked only once for each question.
    for part in [&new[..100], &new[100..200], &new[200..], &[], &[]] {
        assert_eq!((ours(&engine, "processed").await, mock.asked()), (vec![1], part.to_vec()));
    }
    mock.is_catching_up.store(false, Ordering::SeqCst);
    tokio::time::sleep(AGAIN).await;
    assert_eq!((ours(&engine, "processed").await, mock.asked()), ((1..=250).collect(), new));
}

#[tokio::test]
async fn the_accounts_of_now_stand_at_their_places_in_the_pages() {
    let mock = Arc::new(Mock::default());
    let (engine, db, _dir) = build_engine(mock.start().await, "");
    snapshot(&db, X, &[2, 4, 6, 8].map(|n| ([n; 32], split(US))));
    calls(&db, X + 1, fees(), &[1, 3, 4, 5, 9]);
    mock.execute(X + 1, &[1, 3, 5, 9].map(|n| (n, Some(split(US)))));
    mock.execute(X + 1, &[(4, None)]);
    // Each page says which of its accounts are from a later slot than all others, and which it no longer has for that.
    for (limit, commitment, expected) in [
        (3, "processed", vec![(vec![1, 2, 3], vec![1, 3]), (vec![5, 6, 8], vec![4, 5]), (vec![9], vec![9])]),
        (7, "processed", vec![(vec![1, 2, 3, 5, 6, 8, 9], vec![1, 3, 4, 5, 9])]),
        (3, "confirmed", vec![(vec![2, 4, 6], vec![]), (vec![8], vec![])]),
    ] {
        let mut key = Value::Null;
        for (i, (page, of_now)) in expected.iter().enumerate() {
            let config = json!({ "commitment": commitment, "limit": limit, "paginationKey": key });
            let answer = answer(&engine, "getProgramAccountsV2", fees(), config).await;
            assert_eq!(numbers(&answer["result"]["accounts"]), *page, "{limit} {commitment}");
            let slots: Vec<_> = of_now.iter().map(|n| (*n, X + 1)).collect();
            assert_eq!(newer(&answer), slots, "{limit} {commitment} {page:?}");
            key = answer["result"]["paginationKey"].clone();
            assert_eq!(key.is_null(), i + 1 == expected.len(), "{limit} {commitment} {page:?}");
        }
    }
}

#[tokio::test]
async fn nobody_waits_long_for_the_engine_or_for_the_accounts_of_another_program() {
    let mock = Arc::new(Mock::default());
    mock.execute(X + 1, &[(4, Some(split(US)))]);
    let slow = encode_pubkey(&[9; 32]);
    let engine_url = serve(move |question: String| {
        let (mock, is_slow) = (Arc::clone(&mock), question.contains(&slow));
        async move {
            if is_slow {
                std::future::pending::<()>().await;
            }
            let accounts: Vec<Value> = question.split_whitespace().map(|key| mock.account(X + 1, key)).collect();
            Json(json!({ "slot": X + 1, "accounts": accounts }))
        }
    });
    let (engine, db, _dir) = build_engine(engine_url.await, "");
    snapshot(&db, X, &[([1; 32], split(US)), ([2; 32], StoredAccount { owner: pump(), ..split(US) })]);
    calls(&db, X + 1, fees(), &[4]);
    calls(&db, X + 2, pump(), &[9]);
    let began = std::time::Instant::now();
    let of_pump = || async {
        let list = ask(&engine, "getProgramAccounts", pump(), json!({ "commitment": "processed" })).await;
        (numbers(&list), began.elapsed())
    };
    let of_fees = async { (ours(&engine, "processed").await, began.elapsed()) };
    let (first, second, (fees, soon)) = tokio::join!(of_pump(), of_pump(), of_fees);
    assert_eq!((first.0, second.0, fees), (vec![2], vec![2], vec![1, 4]));
    assert!(soon < WAIT && first.1 < 3 * WAIT && second.1 < 3 * WAIT, "{soon:?} {:?} {:?}", first.1, second.1);
}
