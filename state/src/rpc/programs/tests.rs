use super::super::tests::{build_engine, make_mint_data, make_token_account_data, read_response_json};
use super::*;
use crate::rpc::exact::tests::snapshot;

type Key = [u8; 32];

const X: u64 = 480_000_000;
const PROGRAM: Key = [0x71; 32];
const MINT: Key = [0xE5; 32];
const OWNER: Key = [0xA1; 32];

fn row(owner: Key, data: Vec<u8>) -> StoredAccount {
    StoredAccount {
        slot: X,
        lamports: 1,
        owner,
        executable: false,
        rent_epoch: u64::MAX,
        sure: true,
        stale: false,
        data,
    }
}

/// A token account whose delegate is [`OWNER`] too.
fn token(amount: u64) -> StoredAccount {
    let mut data = make_token_account_data(MINT, OWNER, amount);
    data[72] = 1;
    data[76..108].copy_from_slice(&OWNER);
    row(SPL_TOKEN_PROGRAM_ID, data)
}

fn with_mint(tokens: &[(u8, u64)]) -> Vec<(Key, StoredAccount)> {
    let mut rows = vec![(MINT, row(SPL_TOKEN_PROGRAM_ID, make_mint_data(0, 99, None)))];
    rows.extend(tokens.iter().map(|(n, amount)| ([*n; 32], token(*amount))));
    rows
}

async fn ask(engine: &RpcEngine, method: &str, params: Value) -> Value {
    let body = json!({ "jsonrpc": "2.0", "id": 1, "method": method, "params": params });
    let answer = engine.handle_post(&HeaderMap::new(), Bytes::from(body.to_string())).await;
    read_response_json(answer).await.2
}

fn numbers(accounts: &Value) -> Vec<u8> {
    let accounts = accounts.as_array().unwrap_or_else(|| panic!("no list: {accounts}"));
    let first = |name: &str, account: &Value| account[name].as_str().and_then(decode_pubkey).map(|key| key[0]);
    accounts.iter().map(|a| first("pubkey", a).or_else(|| first("address", a)).unwrap()).collect()
}

fn of_mint() -> Value {
    json!({ "memcmp": { "offset": 0, "bytes": encode_pubkey(&MINT) } })
}

fn amount_is(amount: u64) -> Value {
    json!({ "memcmp": { "offset": 64, "bytes": bs58::encode(amount.to_le_bytes()).into_string() } })
}

#[tokio::test]
async fn a_list_by_mint_says_when_the_empty_accounts_are_left_out() {
    let (engine, db, _dir) = build_engine(String::new(), "");
    snapshot(&db, X, &with_mint(&[(1, 5), (2, 0), (3, 7)]));
    let list = |filters: Vec<Value>| json!([SPL_TOKEN_PROGRAM_STR, { "filters": filters }]);
    let delegate = json!([encode_pubkey(&OWNER), { "mint": encode_pubkey(&MINT) }]);
    let largest = json!([encode_pubkey(&MINT)]);

    // As at a validator: sorted by the address, and the largest accounts are filled up with empty ones.
    let all = ask(&engine, "getProgramAccounts", list(vec![of_mint()])).await;
    assert_eq!((numbers(&all["result"]), all.get("blood")), (vec![1, 2, 3], None));
    let all = ask(&engine, "getProgramAccounts", list(vec![of_mint(), amount_is(0)])).await;
    assert_eq!((numbers(&all["result"]), all.get("blood")), (vec![2], None));
    let all = ask(&engine, "getTokenAccountsByDelegate", delegate.clone()).await;
    assert_eq!((numbers(&all["result"]["value"]), all.get("blood")), (vec![1, 2, 3], None));
    let all = ask(&engine, "getTokenLargestAccounts", largest.clone()).await;
    assert_eq!((numbers(&all["result"]["value"]), all.get("blood")), (vec![3, 1, 2], None));

    db.forget_empty_holders_for_tests();
    let left_out = json!({ "emptyAccountsLeftOut": true });
    let some = ask(&engine, "getProgramAccounts", list(vec![of_mint()])).await;
    assert_eq!((numbers(&some["result"]), &some["blood"]), (vec![1, 3], &left_out));
    let some = ask(&engine, "getProgramAccountsV2", list(vec![of_mint()])).await;
    assert_eq!((numbers(&some["result"]["accounts"]), &some["blood"]), (vec![3, 1], &left_out));
    let some = ask(&engine, "getTokenAccountsByDelegate", delegate).await;
    assert_eq!((numbers(&some["result"]["value"]), &some["blood"]), (vec![1, 3], &left_out));
    let some = ask(&engine, "getTokenLargestAccounts", largest).await;
    assert_eq!((numbers(&some["result"]["value"]), &some["blood"]), (vec![3, 1], &left_out));

    // Whoever asks for nothing but empty ones gets no list without them.
    let refused = ask(&engine, "getProgramAccounts", list(vec![of_mint(), amount_is(0)])).await;
    assert_eq!(refused["error"]["code"], ERR_ACCOUNT_STALE);
    assert_eq!(refused["error"]["data"], json!({ "exactSlot": X, "tip": X }));
    // Where they cannot be or are not missing, nobody has to know.
    let one = ask(&engine, "getProgramAccounts", list(vec![of_mint(), amount_is(5)])).await;
    assert_eq!((numbers(&one["result"]), one.get("blood")), (vec![1], None));
    let all = ask(&engine, "getProgramAccounts", list(vec![json!({ "dataSize": 165 })])).await;
    assert_eq!((numbers(&all["result"]), all.get("blood")), (vec![1, 2, 3], None));
}

#[tokio::test]
async fn the_pages_of_a_mint_go_on_when_amounts_change_and_say_so() {
    let (engine, db, _dir) = build_engine(String::new(), "");
    snapshot(&db, X, &with_mint(&[(1, 60), (2, 50), (3, 40), (4, 30)]));
    let page = |filters: Vec<Value>, key: Value| {
        json!([SPL_TOKEN_PROGRAM_STR, { "filters": filters, "limit": 2, "paginationKey": key }])
    };
    let first = ask(&engine, "getProgramAccountsV2", page(vec![of_mint()], Value::Null)).await;
    assert_eq!((numbers(&first["result"]["accounts"]), first.get("blood")), (vec![1, 2], None));
    let key = first["result"]["paginationKey"].clone();
    let second = ask(&engine, "getProgramAccountsV2", page(vec![of_mint()], key.clone())).await;
    assert_eq!((numbers(&second["result"]["accounts"]), second.get("blood")), (vec![3, 4], None));
    assert_eq!(second["result"]["paginationKey"], Value::Null);

    snapshot(&db, X + 200, &[([2; 32], token(35))]);
    let second = ask(&engine, "getProgramAccountsV2", page(vec![of_mint()], key.clone())).await;
    assert_eq!(numbers(&second["result"]["accounts"]), [3, 2]);
    assert_eq!(second["blood"], json!({ "pageBeforeSlot": X }));

    // The key of another list, and one that only names an account.
    let by_program = vec![json!({ "dataSize": 165 })];
    let address = json!(encode_pubkey(&[2; 32]));
    for (filters, key) in [(by_program.clone(), key), (vec![of_mint()], address.clone())] {
        let refused = ask(&engine, "getProgramAccountsV2", page(filters, key)).await;
        assert_eq!(refused["error"]["code"], ERR_INVALID_PARAMS, "{refused}");
    }
    let rest = ask(&engine, "getProgramAccountsV2", page(by_program, address)).await;
    assert_eq!((numbers(&rest["result"]["accounts"]), rest.get("blood")), (vec![3, 4], None));
}

#[tokio::test]
async fn a_filter_that_we_do_not_know_is_refused() {
    let (engine, db, _dir) = build_engine(String::new(), "");
    let rows = [(1, vec![1; 9]), (2, vec![2; 9]), (3, vec![3; 5])];
    snapshot(&db, X, &rows.map(|(n, data)| ([n; 32], row(PROGRAM, data))));
    let memcmp = |bytes: &str, encoding: Value| {
        json!({ "memcmp": { "offset": 0, "bytes": bytes, "encoding": encoding } })
    };
    let ask = |cfg: Value| ask(&engine, "getProgramAccounts", json!([encode_pubkey(&PROGRAM), cfg]));
    for cfg in [
        json!({ "filters": { "dataSize": 9 } }),
        json!({ "filters": [{ "dataSize": "9" }] }),
        json!({ "filters": [{ "lamports": 1 }] }),
        json!({ "filters": ["dataSize"] }),
        json!({ "filters": [{ "dataSize": 9, "memcmp": { "offset": 0, "bytes": "2" } }] }),
        json!({ "filters": [memcmp("AQ==", json!("hex"))] }),
        json!({ "filters": [memcmp("AQ==", Value::Null)] }),
        json!({ "changedSinceSlot": "480000000" }),
    ] {
        let refused = ask(cfg.clone()).await;
        assert_eq!(refused["error"]["code"], ERR_INVALID_PARAMS, "{cfg}: {refused}");
    }
    for (cfg, expected) in [
        (json!({ "filters": null }), vec![1, 2, 3]),
        (json!({ "filters": [{ "dataSize": 9 }] }), vec![1, 2]),
        (json!({ "filters": [{ "dataSize": 9 }, { "dataSize": 5 }] }), vec![]),
        (json!({ "filters": [memcmp("AQ==", json!("base64"))] }), vec![1]),
        (json!({ "filters": [memcmp("3", json!("base58"))] }), vec![2]),
        (json!({ "filters": ["tokenAccountState"] }), vec![]),
        (json!({ "changedSinceSlot": X }), vec![1, 2, 3]),
        (json!({ "changedSinceSlot": X + 1 }), vec![]),
    ] {
        assert_eq!(numbers(&ask(cfg.clone()).await["result"]), expected, "{cfg}");
    }
}

/// Of a program with a million accounts often only a few fit, and they can be the last ones.
#[tokio::test]
async fn a_list_is_looked_for_to_the_end() {
    let (engine, db, _dir) = build_engine(String::new(), "");
    let rows: Vec<_> = (1..=40).map(|n| ([n; 32], row(PROGRAM, vec![n; 9]))).collect();
    snapshot(&db, X, &rows);
    let program = encode_pubkey(&PROGRAM);
    let last = json!([{ "memcmp": { "offset": 8, "bytes": bs58::encode([40]).into_string() } }]);
    let found = ask(&engine, "getProgramAccounts", json!([program, { "filters": last }])).await;
    assert_eq!(numbers(&found["result"]), [40]);
    // A page without any account would be the end for some clients.
    let found = ask(&engine, "getProgramAccountsV2", json!([program, { "filters": last }])).await;
    assert_eq!(numbers(&found["result"]["accounts"]), [40]);
    assert_eq!(found["result"]["paginationKey"], Value::Null);

    let (mut all, mut key) = (Vec::new(), Value::Null);
    loop {
        let page = ask(&engine, "getProgramAccountsV2", json!([program, { "paginationKey": key }])).await;
        all.extend(numbers(&page["result"]["accounts"]));
        key = page["result"]["paginationKey"].clone();
        if key.is_null() {
            break;
        }
    }
    assert_eq!(all, (1..=40).collect::<Vec<u8>>());
    let refused = ask(&engine, "getProgramAccounts", json!([program, { "limit": 39 }])).await;
    assert_eq!(refused["error"]["code"], ERR_RATE_LIMITED);
}

/// Much data takes a long look too, because it takes much memory.
#[tokio::test]
async fn accounts_with_much_data_are_listed_as_far_as_they_fit_in() {
    let (engine, db, _dir) = build_engine(String::new(), "");
    let rows: Vec<_> = (1..=3).map(|n| ([n; 32], row(PROGRAM, vec![n; 400_000]))).collect();
    snapshot(&db, X, &rows[..2]);
    let list = json!([encode_pubkey(&PROGRAM), { "dataSlice": { "offset": 0, "length": 1 } }]);
    assert_eq!(numbers(&ask(&engine, "getProgramAccounts", list.clone()).await["result"]), [1, 2]);

    snapshot(&db, X + 200, &rows[2..]);
    let refused = ask(&engine, "getProgramAccounts", list.clone()).await;
    assert_eq!(refused["error"]["message"], TOO_MANY_MSG);
    let first = ask(&engine, "getProgramAccountsV2", list).await;
    assert_eq!(numbers(&first["result"]["accounts"]), [1, 2]);
    assert_eq!(first["result"]["paginationKey"], encode_pubkey(&[2; 32]));
}

#[tokio::test]
async fn a_caller_has_one_long_look_at_a_time_and_all_together_have_four() {
    let looks = Looks::default();
    let turn = |n: u8| {
        let turn = asked_by(Some(IpAddr::from([203, 0, 113, n])), looks.long.turn());
        tokio::time::timeout(Duration::from_millis(50), turn)
    };
    let first = turn(1).await.unwrap();
    assert!(first.is_some() && turn(1).await.is_err());
    let others = [turn(2).await.unwrap(), turn(3).await.unwrap(), turn(4).await.unwrap()];
    assert!(turn(5).await.is_err());
    drop(first);
    assert!(turn(5).await.is_ok());
    drop(others);
    drop(turn(6).await.unwrap());
    // Nobody is remembered for ever.
    assert_eq!(looks.long.callers.lock().unwrap().len(), 1);
}
