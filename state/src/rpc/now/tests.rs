use super::super::exact::tests::{block, snapshot};
use super::super::tests::{build_engine, make_mint_data, make_token_account_data, read_response_json};
use super::*;
use axum::routing::post;
use axum::{Json, Router};

const X: u64 = 480_000_000;
const ALICE: Key = [0xA1; 32];
const BOB: Key = [0xB2; 32];
const COIN: Key = [0xC3; 32];
const POUCH: Key = [0xD4; 32];
const NOBODY: Key = [0xE5; 32];

fn account(owner: Key, lamports: u64, data: Vec<u8>) -> StoredAccount {
    StoredAccount { slot: X, lamports, owner, executable: false, rent_epoch: u64::MAX, sure: true, stale: false, data }
}

fn wallet(lamports: u64) -> StoredAccount {
    account(SYSTEM_PROGRAM_ID, lamports, Vec::new())
}

fn mint(decimals: u8, supply: u64) -> StoredAccount {
    account(SPL_TOKEN_PROGRAM_ID, 1_461_600, make_mint_data(decimals, supply, None))
}

fn token(mint: Key, owner: Key, amount: u64) -> StoredAccount {
    account(SPL_TOKEN_PROGRAM_ID, 2_039_280, make_token_account_data(mint, owner, amount))
}

/// An engine: the last block that it has executed, the accounts that it is sure of, and how many accounts each question
/// was for.
#[derive(Default)]
struct Mock {
    slot: AtomicU64,
    accounts: Mutex<HashMap<Key, Option<StoredAccount>>>,
    questions: Mutex<Vec<usize>>,
    is_silent: AtomicBool,
    /// What happens after the next answer was made, before it is there.
    then: Mutex<Option<Box<dyn FnOnce() + Send>>>,
}

impl Mock {
    async fn start(self: &Arc<Self>) -> String {
        let mock = Arc::clone(self);
        let answer = move |question: String| {
            let mock = Arc::clone(&mock);
            async move {
                let slot = mock.slot.load(Ordering::SeqCst);
                let accounts: Vec<Value> = question.lines().map(|key| mock.account(slot, key)).collect();
                lock(&mock.questions).push(accounts.len());
                if let Some(then) = lock(&mock.then).take() {
                    then();
                }
                if mock.is_silent.load(Ordering::SeqCst) {
                    std::future::pending::<()>().await;
                }
                Json(json!({ "slot": slot, "bankHashVerified": false, "accounts": accounts }))
            }
        };
        let router = Router::new().route("/market/rpc/accounts", post(answer));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        tokio::spawn(async move { axum::serve(listener, router).await });
        url
    }

    fn account(&self, slot: u64, key: &str) -> Value {
        let accounts = lock(&self.accounts);
        let known = accounts.get(&decode_pubkey(key).unwrap());
        json!({
            "slot": slot,
            "known": known.is_some(),
            "sure": known.is_some(),
            "bankHashVerified": false,
            "stale": false,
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
    fn execute(&self, slot: u64, accounts: &[(Key, Option<StoredAccount>)]) {
        lock(&self.accounts).extend(accounts.iter().cloned());
        self.slot.store(slot, Ordering::SeqCst);
    }

    fn questions(&self) -> Vec<usize> {
        std::mem::take(&mut *lock(&self.questions))
    }
}

async fn ask(engine: &RpcEngine, method: &str, params: Value) -> Value {
    let body = json!({ "jsonrpc": "2.0", "id": 1, "method": method, "params": params });
    let answer = engine.handle_post(&HeaderMap::new(), Bytes::from(body.to_string())).await;
    read_response_json(answer).await.2
}

/// The slot of an answer and its value.
async fn tell(engine: &RpcEngine, method: &str, asked: Value, config: Value) -> (u64, Value) {
    let answer = ask(engine, method, json!([asked, config])).await;
    let slot = answer["result"]["context"]["slot"].as_u64();
    (slot.unwrap_or_else(|| panic!("{method}: {answer}")), answer["result"]["value"].clone())
}

async fn balance(engine: &RpcEngine, key: Key, commitment: &str) -> (u64, u64) {
    let (slot, value) = tell(engine, "getBalance", json!(encode_pubkey(&key)), json!({ "commitment": commitment })).await;
    (slot, value.as_u64().unwrap())
}

#[tokio::test]
async fn a_coin_is_there_as_soon_as_the_engine_has_executed_the_block_that_made_it() {
    let mock = Arc::new(Mock::default());
    let (engine, db, _dir) = build_engine(mock.start().await, "");
    snapshot(&db, X, &[(ALICE, wallet(5)), (BOB, wallet(7))]);
    block(&db, X + 1, X, &[ALICE, COIN, POUCH]);
    let made = [(ALICE, wallet(3)), (COIN, mint(6, 1_000)), (POUCH, token(COIN, ALICE, 600))];
    mock.execute(X + 1, &made.map(|(key, row)| (key, Some(row))));
    let [alice, bob, coin, pouch, nobody] = [ALICE, BOB, COIN, POUCH, NOBODY].map(|key| encode_pubkey(&key));

    for commitment in ["processed", "confirmed"] {
        let config = |encoding| json!({ "commitment": commitment, "encoding": encoding });
        let tell = |method, asked, encoding| tell(&engine, method, asked, config(encoding));
        assert_eq!(balance(&engine, ALICE, commitment).await, (X + 1, 3));
        assert_eq!(balance(&engine, BOB, commitment).await, (X + 1, 7));
        let (slot, value) = tell("getAccountInfo", json!(coin), "base64").await;
        assert_eq!((slot, &value["lamports"], &value["rentEpoch"]), (X + 1, &json!(1_461_600), &json!(u64::MAX)));
        // Those that no block has written stand beside it, and the one that does not exist.
        let (slot, value) = tell("getMultipleAccounts", json!([bob, coin, nobody, alice]), "base64").await;
        let lamports: Vec<_> = value.as_array().unwrap().iter().map(|row| row["lamports"].as_u64()).collect();
        assert_eq!((slot, lamports), (X + 1, vec![Some(7), Some(1_461_600), None, Some(3)]));
        // The mint of the coin is not in the database either.
        let (slot, supply) = tell("getTokenSupply", json!(coin), "base64").await;
        assert_eq!((slot, &supply["amount"], &supply["decimals"]), (X + 1, &json!("1000"), &json!(6)));
        let (slot, amount) = tell("getTokenAccountBalance", json!(pouch), "base64").await;
        assert_eq!((slot, &amount["uiAmountString"]), (X + 1, &json!("0.0006")));
        let (_, parsed) = tell("getAccountInfo", json!(pouch), "jsonParsed").await;
        assert_eq!(parsed["data"]["parsed"]["info"]["tokenAmount"], amount, "{parsed}");
    }

    // For `finalized` that block is too new, and then it is not.
    assert_eq!(balance(&engine, ALICE, "finalized").await, (X, 5));
    let coin_at = || tell(&engine, "getAccountInfo", json!(coin), json!({ "commitment": "finalized", "encoding": "base64" }));
    assert_eq!(coin_at().await, (X, Value::Null));
    for slot in X + 2..=X + 40 {
        block(&db, slot, slot - 1, &[]);
    }
    mock.execute(X + 40, &[]);
    assert_eq!(balance(&engine, ALICE, "finalized").await, (X + 40 - FINALIZED_SLOT_LAG, 3));
    let (slot, value) = coin_at().await;
    assert_eq!((slot, &value["lamports"]), (X + 40 - FINALIZED_SLOT_LAG, &json!(1_461_600)));

    // Whoever wants a later slot than X gets it, but none that is not there yet.
    let at_least = |slot: u64| json!([alice, { "commitment": "confirmed", "minContextSlot": slot }]);
    assert_eq!(ask(&engine, "getBalance", at_least(X + 40)).await["result"]["value"], 3);
    assert_eq!(ask(&engine, "getBalance", at_least(X + 41)).await["error"]["code"], ERR_ACCOUNT_STALE);

    // A receipt signs only what a snapshot has said, and what a layer says counts more than the engine.
    let receipt = ask(&engine, "getBalance", json!([alice, { "commitment": "confirmed", "bloodProof": true }])).await;
    assert_eq!((&receipt["result"]["context"]["slot"], &receipt["result"]["value"]), (&json!(X), &json!(5)));
    snapshot(&db, X + 40, &[(ALICE, wallet(4)), (COIN, mint(6, 1_000)), (POUCH, token(COIN, ALICE, 600))]);
    assert_eq!(balance(&engine, ALICE, "confirmed").await, (X + 40, 4));
}

#[tokio::test]
async fn without_a_sure_word_of_the_engine_the_answer_is_the_one_of_x() {
    let mock = Arc::new(Mock::default());
    let (engine, db, _dir) = build_engine(mock.start().await, "");
    let old = StoredAccount { rent_epoch: 361, ..wallet(9) };
    let clock = StoredAccount { data: vec![1; 40], ..account([6; 32], 1, Vec::new()) };
    snapshot(&db, X, &[(ALICE, wallet(5)), (BOB, old), (SYSVAR_CLOCK_ID, clock)]);
    block(&db, X + 1, X, &[ALICE, BOB, SYSVAR_CLOCK_ID]);

    // It is not sure of one. Nobody asks again for a while.
    mock.execute(X + 1, &[(BOB, Some(wallet(8))), (SYSVAR_CLOCK_ID, Some(wallet(2)))]);
    for expected in [vec![1], vec![], vec![]] {
        assert_eq!((balance(&engine, ALICE, "confirmed").await, mock.questions()), ((X, 5), expected));
    }
    tokio::time::sleep(AGAIN).await;
    mock.execute(X + 1, &[(ALICE, Some(wallet(3)))]);
    assert_eq!((balance(&engine, ALICE, "confirmed").await, mock.questions()), ((X + 1, 3), vec![1]));

    // Nobody but a snapshot can say whether the rent of the old one is settled, and the runtime writes the clock.
    assert_eq!((balance(&engine, BOB, "confirmed").await, mock.questions()), ((X, 9), vec![]));
    assert_eq!((balance(&engine, SYSVAR_CLOCK_ID, "confirmed").await, mock.questions()), ((X, 1), vec![]));

    // It does not answer at all. One waits for it, and the others do not.
    block(&db, X + 2, X + 1, &[ALICE]);
    mock.is_silent.store(true, Ordering::SeqCst);
    let began = Instant::now();
    assert_eq!((balance(&engine, ALICE, "confirmed").await, mock.questions()), ((X, 5), vec![1]));
    assert!(began.elapsed() < 3 * WAIT, "{:?}", began.elapsed());
    let began = Instant::now();
    assert_eq!((balance(&engine, ALICE, "confirmed").await, mock.questions()), ((X, 5), vec![]));
    assert!(began.elapsed() < WAIT, "{:?}", began.elapsed());
}

#[tokio::test]
async fn an_engine_that_was_found_wrong_is_not_asked() {
    let mock = Arc::new(Mock::default());
    let (engine, db, _dir) = build_engine(mock.start().await, "");
    snapshot(&db, X, &[(ALICE, wallet(5))]);
    block(&db, X + 1, X, &[ALICE]);
    mock.execute(X + 1, &[(ALICE, Some(wallet(9)))]);
    assert_eq!((balance(&engine, ALICE, "confirmed").await, mock.questions()), ((X + 1, 9), vec![1]));

    // What it has said before does not count either.
    db.set_engine_wrong(true);
    assert_eq!((balance(&engine, ALICE, "confirmed").await, mock.questions()), ((X, 5), vec![]));
    db.set_engine_wrong(false);
    assert_eq!(balance(&engine, ALICE, "confirmed").await, (X + 1, 9));
}

#[tokio::test]
async fn the_accounts_of_an_answer_are_all_from_one_slot() {
    let mock = Arc::new(Mock::default());
    let (engine, db, _dir) = build_engine(mock.start().await, "");
    snapshot(&db, X, &[(ALICE, wallet(5)), (BOB, wallet(7))]);
    block(&db, X + 1, X, &[ALICE]);
    let both = json!([ALICE, BOB].map(|key| encode_pubkey(&key)));
    let ask = || async {
        let (slot, value) = tell(&engine, "getMultipleAccounts", both.clone(), json!({ "commitment": "confirmed" })).await;
        (slot, [0, 1].map(|i| value[i]["lamports"].as_u64().unwrap()))
    };

    // The engine has a block more than the database, and that one never comes.
    mock.execute(X + 2, &[(ALICE, Some(wallet(4))), (BOB, Some(wallet(8)))]);
    assert_eq!(ask().await, (X, [5, 7]));
    // Alone she needs no other account to be known then.
    assert_eq!(balance(&engine, ALICE, "confirmed").await, (X + 2, 4));

    // It comes while the answer waits for it, and it has written the other one.
    let late = Arc::clone(&db);
    let (answer, ()) = tokio::join!(ask(), async move {
        tokio::time::sleep(WAIT / 4).await;
        block(&late, X + 2, X + 1, &[BOB]);
    });
    assert_eq!(answer, (X + 2, [4, 8]));

    // The database is a block ahead: the answer is the one before that block.
    block(&db, X + 3, X + 2, &[ALICE]);
    assert_eq!(ask().await, (X + 2, [4, 8]));
    mock.execute(X + 3, &[(ALICE, None)]);
    assert_eq!(balance(&engine, ALICE, "confirmed").await, (X + 3, 0));

    // A block comes right after the engine was asked and writes both. What it had said does not fit any more.
    snapshot(&db, X + 3, &[(ALICE, wallet(1)), (BOB, wallet(8))]);
    block(&db, X + 4, X + 3, &[ALICE]);
    mock.execute(X + 4, &[(ALICE, Some(wallet(2)))]);
    mock.questions();
    let (late, engine_of_it) = (Arc::clone(&db), Arc::clone(&mock));
    *lock(&mock.then) = Some(Box::new(move || {
        block(&late, X + 5, X + 4, &[ALICE, BOB]);
        engine_of_it.execute(X + 5, &[(ALICE, Some(wallet(3))), (BOB, Some(wallet(9)))]);
    }));
    assert_eq!((ask().await, mock.questions().len()), ((X + 5, [3, 9]), 2));
}

#[tokio::test]
async fn many_at_once_are_few_questions() {
    let mock = Arc::new(Mock::default());
    let (engine, db, _dir) = build_engine(mock.start().await, "");
    let key = |n: usize| -> Key { [[n as u8, (n >> 8) as u8, 7, 7].as_slice(), &[1; 28]].concat().try_into().unwrap() };
    let keys: Vec<Key> = (0..250).map(key).collect();
    snapshot(&db, X, &keys.iter().map(|key| (*key, wallet(1))).collect::<Vec<_>>());
    block(&db, X + 1, X, &keys);
    let rows: Vec<_> = keys.iter().enumerate().map(|(n, key)| (*key, Some(wallet(1_000 + n as u64)))).collect();
    mock.execute(X + 1, &rows);

    let ask_all = || async {
        let answers = join_all(keys.iter().map(|key| balance(&engine, *key, "confirmed"))).await;
        let expected: Vec<_> = (0..250).map(|n| (X + 1, 1_000 + n)).collect();
        assert_eq!(answers, expected);
        mock.questions()
    };
    let questions = ask_all().await;
    assert_eq!(questions.iter().sum::<usize>(), 250);
    assert!(questions.len() < 25 && questions.iter().all(|n| *n <= MAX_ACCOUNTS_BATCH), "{questions:?}");
    // It is asked again only for what a block has written since.
    assert_eq!(ask_all().await, Vec::<usize>::new());
    block(&db, X + 2, X + 1, &keys[..1]);
    mock.execute(X + 2, &[(keys[0], Some(wallet(2)))]);
    assert_eq!((balance(&engine, keys[0], "confirmed").await, mock.questions()), ((X + 2, 2), vec![1]));
    assert_eq!((balance(&engine, keys[1], "confirmed").await, mock.questions()), ((X + 2, 1_001), vec![]));
}
