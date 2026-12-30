use super::super::tests::{build_engine, make_mint_data, make_token_account_data};
use super::*;
use crate::rpc::exact::tests::snapshot;

const X: u64 = 480_000_000;
const MINT: Key = [0xE5; 32];
const DBC_SIGNER: Key = decode_base58_32("FhVo3mqL8PW5pH5U2CN4XE33DokiyZnUwuGpH2hmHLuM");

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

/// The addresses 1 to 9 in this order: those with a key come first.
fn owner(n: u8) -> Key {
    let mut all: Vec<Key> = (1..=9).map(|n| [n; 32]).collect();
    all.sort_by_key(|address| !crate::curve::is_on_curve(address));
    all[usize::from(n) - 1]
}

fn coin(mint: Key, amounts: &[(Key, u64)]) -> Vec<(Key, StoredAccount)> {
    let supply = amounts.iter().map(|(_, amount)| amount).sum();
    let mut rows = vec![(mint, row(SPL_TOKEN_PROGRAM_ID, make_mint_data(6, supply, None)))];
    rows.extend(amounts.iter().map(|(owner, amount)| {
        let key = *blake3::hash(&[&mint[..], owner].concat()).as_bytes();
        (key, row(SPL_TOKEN_PROGRAM_ID, make_token_account_data(mint, *owner, *amount)))
    }));
    rows
}

fn build() -> (Arc<RpcEngine>, Arc<StateDb>, tempfile::TempDir) {
    let (engine, db, dir) = build_engine(String::new(), "");
    (Arc::new(engine), db, dir)
}

async fn ask(engine: &Arc<RpcEngine>, mint: Key, query: Value) -> Result<Value, (u16, String)> {
    let query = serde_json::from_value(query).unwrap();
    let answer = engine.holders(mint, &query).await;
    answer.map(|holders| json!(holders)).map_err(|(status, why)| (status.as_u16(), why))
}

fn amounts(answer: &Value) -> Vec<u64> {
    let rows = answer["holders"].as_array().unwrap().iter();
    rows.map(|row| row["amount"].as_str().unwrap().parse().unwrap()).collect()
}

#[tokio::test]
async fn every_part_of_the_list_can_be_asked_for() {
    let (engine, db, _dir) = build();
    let held = [(owner(1), 50), (DBC_SIGNER, 900), (owner(2), 40), (owner(3), 30), (owner(4), 20)];
    let mut rows = coin(MINT, &held);
    // Somebody has a key for the address, but its account belongs to a program.
    rows.push((owner(2), row([0x77; 32], vec![1])));
    snapshot(&db, X, &rows);

    let all = ask(&engine, MINT, json!({})).await.unwrap();
    let person = |n: u8, amount: &str, rank: u8| {
        json!({
            "owner": encode_pubkey(&owner(n)), "amount": amount, "accounts": 1, "wallet": true, "program": null,
            "rank": rank, "lamports": 0, "kind": "wallet", "name": null,
        })
    };
    let mut second = person(2, "40", 2);
    second["wallet"] = json!(false);
    second["program"] = json!(encode_pubkey(&[0x77; 32]));
    (second["lamports"], second["kind"]) = (json!(1), json!("program"));
    let pool = json!({
        "owner": encode_pubkey(&DBC_SIGNER), "amount": "900", "accounts": 1, "wallet": false, "program": null,
        "rank": null, "lamports": 0, "kind": "pool", "name": "Meteora DBC",
    });
    assert_eq!(all, json!({
        "mint": encode_pubkey(&MINT), "slot": X, "complete": true, "stoppedAt": null, "decimals": 6, "supply": "1040",
        "holderCount": 4, "accountCount": 5, "top": { "10": "140", "50": "140", "100": "140", "1000": "140" },
        "pools": "900", "locked": "0", "burned": "0", "withheld": "0", "missing": "0",
        "holders": [pool, person(1, "50", 1), second, person(3, "30", 3), person(4, "20", 4)],
        "next": null,
    }));

    let mut query = json!({ "limit": 2 });
    let mut pages = Vec::new();
    loop {
        let page = ask(&engine, MINT, query.clone()).await.unwrap();
        pages.push(amounts(&page));
        let Some(next) = page["next"].as_str() else { break };
        query["after"] = json!(next);
    }
    assert_eq!(pages, [vec![900, 50], vec![40, 30], vec![20]]);
    // By ranks the pool is something extra.
    for (from, limit, rows, goes_on) in [
        (1, 2, vec![900, 50, 40], true),
        (3, 1, vec![30], true),
        (3, 2, vec![30, 20], false),
        (0, 9, vec![900, 50, 40, 30, 20], false),
    ] {
        let page = ask(&engine, MINT, json!({ "from": from, "limit": limit })).await.unwrap();
        assert_eq!((amounts(&page), page["next"].is_string()), (rows, goes_on), "from {from}");
    }
    assert!(amounts(&ask(&engine, MINT, json!({ "from": 99 })).await.unwrap()).is_empty());
    assert_eq!(amounts(&ask(&engine, MINT, json!({ "limit": 0 })).await.unwrap()), [900]);

    let named = [owner(4), [0xEE; 32], DBC_SIGNER].map(|owner| encode_pubkey(&owner)).join(", ");
    let page = ask(&engine, MINT, json!({ "owners": named })).await.unwrap();
    let rank_of = |row: usize| page["holders"][row]["rank"].clone();
    assert_eq!((amounts(&page), &page["next"], &page["top"]), (vec![20, 0, 900], &Value::Null, &all["top"]));
    assert_eq!([rank_of(0), rank_of(1), rank_of(2)], [json!(4), Value::Null, Value::Null]);

    for wrong in [json!({ "after": "5" }), json!({ "after": "x-y" }), json!({ "owners": "a,b" })] {
        assert_eq!(ask(&engine, MINT, wrong).await.unwrap_err().0, 400);
    }
    let many = vec![encode_pubkey(&MINT); 101].join(",");
    assert_eq!(ask(&engine, MINT, json!({ "owners": many })).await.unwrap_err().0, 400);
}

#[tokio::test]
async fn a_lock_says_until_when_its_coins_are_locked() {
    let (engine, db, _dir) = build();
    let (lock, emptied) = (owner(9), owner(8));
    assert!(![lock, emptied].iter().any(crate::curve::is_on_curve));
    // Two parts, 100 seconds between them, and whoever has made it can cancel it.
    let mut contract = vec![0; 296];
    contract[..8].copy_from_slice(&0xf477b704497487c3_u64.to_be_bytes());
    contract[40..72].copy_from_slice(&MINT);
    contract[138] = 1;
    for (at, number) in [(144, 1_000_u64), (152, 100), (168, 5), (176, 2)] {
        contract[at..at + 8].copy_from_slice(&number.to_le_bytes());
    }
    let program = decode_base58_32("LocpQgucEQHbqNABEYvBvwoxCPsSbG91A1QaQhQQqjn");
    let shares = decode_base58_32("3f7GcQFG397GAaEnv51zR6tsTVihYRydnydDD1cXekxH");
    let mut rows = coin(MINT, &[(lock, 10), (shares, 7), (owner(1), 5)]);
    rows.extend([(lock, row(program, contract.clone())), (emptied, row(program, contract))]);
    snapshot(&db, X, &rows);

    let owners = [lock, shares, owner(1), emptied].map(|owner| encode_pubkey(&owner)).join(",");
    let page = ask(&engine, MINT, json!({ "owners": owners })).await.unwrap();
    let says = |row: usize| {
        let row = &page["holders"][row];
        let terms = ["until", "from", "cancelable", "contract"].map(|key| row.get(key).cloned());
        (row["kind"].clone(), row["amount"].clone(), terms)
    };
    let terms = [json!(1_200), json!(1_100), json!(true), json!(encode_pubkey(&lock))].map(Some);
    assert_eq!(says(0), (json!("locked"), json!("10"), terms));
    // Nobody can read the contract, or it has none of the coins.
    let unknown = [const { Some(Value::Null) }; 4];
    assert_eq!(says(1), (json!("locked"), json!("7"), unknown.clone()));
    assert_eq!(says(3), (json!("locked"), json!("0"), unknown));
    assert_eq!(says(2), (json!("wallet"), json!("5"), [const { None }; 4]));
}

#[tokio::test]
async fn a_count_is_kept_until_the_next_layer_comes() {
    let (engine, db, _dir) = build();
    assert_eq!(ask(&engine, MINT, json!({})).await.unwrap_err(), (503, LOADING_MSG.to_string()));
    snapshot(&db, X, &coin(MINT, &[(owner(1), 50), (owner(2), 40)]));
    assert_eq!(ask(&engine, [0xE6; 32], json!({})).await.unwrap_err(), (404, NO_MINT_MSG.to_string()));
    let token_account = coin(MINT, &[(owner(1), 50)])[1].0;
    assert_eq!(ask(&engine, token_account, json!({})).await.unwrap_err().0, 404);

    // Two who ask at once get the same count.
    let (first, second) = tokio::join!(engine.count_of(MINT), engine.count_of(MINT));
    let (Ok(Some(first)), Ok(Some(second))) = (first, second) else { panic!("no count") };
    assert!(Arc::ptr_eq(&first, &second));
    snapshot(&db, X + 9, &coin(MINT, &[(owner(1), 50), (owner(3), 45)]));
    let next = ask(&engine, MINT, json!({})).await.unwrap();
    assert_eq!((amounts(&next), &next["slot"], &next["supply"]), (vec![50, 45, 40], &json!(X + 9), &json!("95")));
    // The supply of the test does not fit the accounts any more, and the answer says that something is wrong.
    assert_eq!((&next["complete"], &next["stoppedAt"]), (&json!(false), &Value::Null));
}

#[tokio::test]
async fn a_count_goes_on_when_its_caller_has_gone() {
    let (engine, db, _dir) = build();
    // To look at twelve accounts, most of them empty, is no quick look, and the caller is at a long one already.
    let held: Vec<_> = (1..=12).map(|n| ([n; 32], 5 / u64::from(n))).collect();
    snapshot(&db, X, &coin(MINT, &held));
    let somebody = std::net::IpAddr::from([198, 51, 100, 7]);
    let turn = engine.take_turn_for_tests(somebody).await;
    let asked = asked_by(Some(somebody), ask(&engine, MINT, json!({})));
    assert!(tokio::time::timeout(Duration::from_millis(100), asked).await.is_err());
    assert!(engine.holders.find(&MINT, X).is_none());
    drop(turn);
    let begun = Instant::now();
    while engine.holders.find(&MINT, X).is_none() {
        assert!(begun.elapsed() < Duration::from_secs(20), "nobody counts any more");
        tokio::time::sleep(Duration::from_millis(1)).await;
    }
}

#[tokio::test]
async fn a_count_that_took_long_is_shown_until_the_next_one_is_there() {
    let (engine, db, _dir) = build();
    let other = [0xE6; 32];
    snapshot(&db, X, &[coin(MINT, &[(owner(1), 50)]), coin(other, &[(owner(1), 7)])].concat());
    let Ok(Some(count)) = engine.count_of(MINT).await else { panic!("no count") };
    engine.holders.keep(MINT, &count, SLOW, None);
    snapshot(&db, X + 9, &coin(MINT, &[(owner(1), 60)]));
    // That of another coin does not take its place.
    assert_eq!(ask(&engine, other, json!({})).await.unwrap()["slot"], json!(X + 9));
    let shown = |page: &Value| (amounts(page), page["slot"].as_u64().unwrap());
    assert_eq!(shown(&ask(&engine, MINT, json!({})).await.unwrap()), (vec![50], X));
    let begun = Instant::now();
    loop {
        let page = ask(&engine, MINT, json!({})).await.unwrap();
        if shown(&page) == (vec![60], X + 9) {
            break;
        }
        assert_eq!(shown(&page), (vec![50], X));
        assert!(begun.elapsed() < Duration::from_secs(20), "the next count does not come");
        tokio::time::sleep(Duration::from_millis(1)).await;
    }

    // Nobody gets one that is too old for that.
    engine.holders.keep(MINT, &count, SLOW, None);
    engine.holders.counts.lock().get_mut(&MINT).unwrap().made -= SLOW_KEPT;
    assert_eq!(shown(&ask(&engine, MINT, json!({})).await.unwrap()), (vec![60], X + 9));
}

#[tokio::test]
async fn a_list_in_doubt_is_shown_and_says_so() {
    use crate::exact_tests::{layer, record};
    let (engine, db, _dir) = build();
    let held = [(owner(1), 50), (owner(2), 40)];
    snapshot(&db, X, &coin(MINT, &held));
    // A block has written a token account, and the next layer begins only after that block.
    let account = coin(MINT, &held)[1].0;
    record(&db, X + 1, X, &[account]);
    record(&db, X + 2, X + 1, &[[0x55; 32]]);
    let other = row([0x77; 32], vec![1]);
    db.apply_layer(layer(X + 1, X + 2, &[([0x55; 32], other)]), false).unwrap();
    let page = ask(&engine, MINT, json!({})).await.unwrap();
    assert_eq!((amounts(&page), &page["complete"], &page["slot"]), (vec![50, 40], &json!(false), &json!(X + 2)));
    let kept = engine.holders.counts.lock().get(&MINT).unwrap().until;
    assert!(kept.is_some_and(|until| until < Instant::now() + DOUBT_KEPT));
}

#[tokio::test]
async fn the_counts_that_nobody_has_asked_for_the_longest_time_go_first() {
    let (engine, db, _dir) = build();
    let mints = [[0xE1; 32], [0xE2; 32], [0xE3; 32], [0xE4; 32]];
    let rows: Vec<_> = mints.iter().flat_map(|mint| coin(*mint, &[(owner(1), 5), (owner(2), 4)])).collect();
    snapshot(&db, X, &rows);
    // There is room for three with two owners each.
    for mint in [0, 1, 2, 0, 3].map(|n| mints[n]) {
        ask(&engine, mint, json!({})).await.unwrap();
    }
    let kept = |engine: &RpcEngine| {
        let mut kept: Vec<Key> = engine.holders.counts.lock().keys().copied().collect();
        kept.sort_unstable();
        kept
    };
    assert_eq!(kept(&engine), [mints[0], mints[2], mints[3]]);
    snapshot(&db, X + 9, &coin(mints[1], &[(owner(3), 5)]));
    ask(&engine, mints[1], json!({})).await.unwrap();
    assert_eq!(kept(&engine), [mints[1]]);
    // Only those who are asking now have a gate.
    engine.holders.gate([0; 32]);
    assert_eq!(engine.holders.gates.lock().len(), 1);
}
