//! What is known of all lamports together: how many there are, and how many of them do not circulate. The bank of a
//! snapshot layer tells the first number, for its own slot. The second one is counted here at the same slot, the way
//! Solana does it: some accounts are named in its code, others are stakes that are locked, or that belong to somebody
//! who is named there too. What accounts have earned, and which have the most, is not kept here, and it is not made up
//! either.

use super::exact::{is_recent, ReadAt};
use super::native::{epoch_and_time, stake_meta};
use super::refusal::Refusal;
use super::{
    param_arr_get, DispatchOutcome, RpcEngine, ERR_ACCOUNT_STALE, ERR_METHOD_NOT_FOUND, RPC_API_VERSION,
    STAKE_PROGRAM_ID,
};
use crate::db::fastload::lower_priority;
use crate::db::lists::ListOf;
use crate::db::{StateDb, SYSVAR_CLOCK_ID};
use crate::types::{decode_pubkey, encode_pubkey};
use anyhow::{anyhow, Context, Result};
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::sync::{Arc, OnceLock};
use tokio::sync::Mutex;

type Key = [u8; 32];

/// The lists of `runtime/src/non_circulating_supply.rs` in Agave 4.5.
struct Named {
    /// Accounts whose lamports do not circulate.
    accounts: Vec<Key>,
    /// Those whose stakes do not circulate.
    withdrawers: Vec<Key>,
}

/// All lamports at one slot.
pub(super) struct Supply {
    slot: u64,
    total: u64,
    /// So many of them do not circulate, and these accounts have them.
    kept: u64,
    keepers: Vec<String>,
}

/// The last count. Whoever has it may make the next one.
pub(super) type LastCount = Arc<Mutex<Option<Supply>>>;

fn named() -> &'static Named {
    static NAMED: OnceLock<Named> = OnceLock::new();
    NAMED.get_or_init(|| {
        let keys = |list: &str| list.lines().map(|line| decode_pubkey(line).expect("an address in a list")).collect();
        Named {
            accounts: keys(include_str!("supply/accounts.txt")),
            withdrawers: keys(include_str!("supply/withdrawers.txt")),
        }
    })
}

/// Counts at the exact slot. `None` if not everything is known of it at this moment.
fn count(db: &StateDb) -> Result<Option<Supply>> {
    if !db.is_stake_vote_mirrored() {
        return Ok(None);
    }
    let Some(picture) = db.picture(&ListOf::Program(STAKE_PROGRAM_ID, None, Vec::new())) else {
        return Ok(None);
    };
    let (Some(total), Some(clock)) = (db.bank_supply_at(picture.slot)?, picture.exact_account(&SYSVAR_CLOCK_ID)?) else {
        return Ok(None);
    };
    let (epoch, now) = epoch_and_time(&clock.data).context("the clock cannot be read")?;
    let named = named();
    let lamports = picture.known(&named.accounts, |account| account.map_or(0, |account| account.lamports))?;
    let Some(lamports) = lamports.into_iter().collect::<Option<Vec<u64>>>() else {
        return Ok(None);
    };
    let mut kept: BTreeMap<Key, u64> = named.accounts.iter().copied().zip(lamports).collect();
    for stake in picture.stakes()? {
        let (key, account) = stake?;
        let is_kept = stake_meta(&account.data).is_some_and(|meta| {
            meta.lockup_time > now || meta.lockup_epoch > epoch || named.withdrawers.contains(&meta.withdrawer)
        });
        if is_kept {
            kept.insert(key, account.lamports);
        }
    }
    Ok(picture.holds().then(|| Supply {
        slot: picture.slot,
        total,
        kept: kept.values().sum(),
        keepers: kept.keys().map(encode_pubkey).collect(),
    }))
}

/// Runs on a thread that lets everything else go first, above all whoever writes the blocks.
fn aside<T: Send>(work: impl FnOnce() -> Result<T> + Send) -> Result<T> {
    std::thread::scope(|scope| {
        let work = scope.spawn(|| {
            lower_priority();
            work()
        });
        work.join().map_err(|_| anyhow!("the work has broken off"))?
    })
}

fn answer(supply: Option<&Supply>, tip: u64, at: ReadAt, without_list: bool) -> Result<Value, Refusal> {
    let slot = supply.map_or(0, |supply| supply.slot);
    let tip = tip.max(slot);
    let Some(supply) = supply.filter(|_| is_recent(slot, tip)) else {
        let refusal = Refusal::new(ERR_ACCOUNT_STALE, "the supply is not known at a recent slot");
        return Err(refusal.with(json!({ "exactSlot": slot, "tip": tip })));
    };
    at.check(slot)?;
    Ok(json!({
        "context": { "apiVersion": RPC_API_VERSION, "slot": slot },
        "value": {
            "total": supply.total,
            "circulating": supply.total.saturating_sub(supply.kept),
            "nonCirculating": supply.kept,
            "nonCirculatingAccounts": if without_list { &[][..] } else { &supply.keepers[..] },
        },
    }))
}

fn not_available(method: &str, why: &str) -> Refusal {
    let message = format!("{method} is not available on this node: {why}");
    Refusal::new(ERR_METHOD_NOT_FOUND, message)
}

impl RpcEngine {
    pub(super) async fn rpc_get_supply(&self, id: Value, params: &Value) -> DispatchOutcome {
        let at = match self.read_at(params, 0).await {
            Ok(at) => at,
            Err(message) => return Refusal::params(message).outcome(id),
        };
        let without_list = match param_arr_get(params, 0).and_then(|cfg| cfg.get("excludeNonCirculatingAccountsList")) {
            None => false,
            Some(Value::Bool(without)) => *without,
            Some(_) => return Refusal::params("excludeNonCirculatingAccountsList must be true or false").outcome(id),
        };
        // Nobody counts before somebody asks, and once for each layer is enough: all who ask meanwhile wait here.
        let mut last = Arc::clone(&self.supply).lock_owned().await;
        let read = move |db: &StateDb| {
            if last.as_ref().is_none_or(|last| last.slot != db.exact_slot()) {
                if let Some(supply) = aside(|| count(db))? {
                    *last = Some(supply);
                }
            }
            answer(last.as_ref(), db.indexed_slot(), at, without_list)
        };
        self.answer_from_db(id, read).await
    }

    /// Solana says `null` for an account that got no reward, so that is no answer for one of which it is unknown.
    pub(super) fn rpc_get_inflation_reward(&self, id: Value) -> DispatchOutcome {
        not_available("getInflationReward", "rewards are not in the blocks that it records").outcome(id)
    }

    pub(super) fn rpc_get_largest_accounts(&self, id: Value) -> DispatchOutcome {
        not_available("getLargestAccounts", "it does not order the accounts by their lamports").outcome(id)
    }
}

#[cfg(test)]
mod tests {
    use super::super::exact::tests::{block, clock, complete_snapshot, snapshot};
    use super::super::exact::MAX_EXACT_LAG_SLOTS;
    use super::super::tests::{build_engine, read_response_json};
    use super::super::ERR_INVALID_PARAMS;
    use super::*;
    use crate::types::{StoredAccount, SYSTEM_PROGRAM_ID, VOTE_PROGRAM_ID};
    use axum::body::Bytes;
    use axum::http::HeaderMap;
    use std::collections::HashSet;

    const TOTAL: u64 = 640_100_000_000_000_000;
    const EPOCH: u64 = 1_100;
    const NOW: i64 = 1_798_000_000;
    /// A lock that has just opened.
    const OPEN: (i64, u64) = (NOW, EPOCH);

    async fn ask(engine: &RpcEngine, method: &str, params: Value) -> Value {
        let call = json!({ "jsonrpc": "2.0", "id": 1, "method": method, "params": params });
        let answer = engine.handle_post(&HeaderMap::new(), Bytes::from(call.to_string())).await;
        read_response_json(answer).await.2
    }

    fn account(owner: Key, lamports: u64, data: Vec<u8>) -> StoredAccount {
        StoredAccount { slot: 1, lamports, owner, executable: false, rent_epoch: 0, sure: true, stale: false, data }
    }

    fn wallet(lamports: u64) -> StoredAccount {
        account(SYSTEM_PROGRAM_ID, lamports, Vec::new())
    }

    /// A stake as the program keeps it: `kind` 0 is not set up, 1 is set up, 2 is delegated.
    fn stake(kind: u32, lamports: u64, withdrawer: Key, (time, epoch): (i64, u64)) -> StoredAccount {
        let mut data = bincode::serialize(&(kind, 2_282_880u64, [3u8; 32], withdrawer, time, epoch, [4u8; 32])).unwrap();
        data.resize(200, 0);
        account(STAKE_PROGRAM_ID, lamports, data)
    }

    /// The slot, what does not circulate, and who has it besides those that are named.
    fn kept(answer: &Value) -> (u64, u64, Vec<Key>) {
        let (value, slot) = (&answer["result"]["value"], &answer["result"]["context"]["slot"]);
        let number = |field: &str| value[field].as_u64().unwrap_or_else(|| panic!("{answer}"));
        let kept = number("nonCirculating");
        assert_eq!((number("total"), number("circulating")), (TOTAL, TOTAL - kept));
        let keepers = value["nonCirculatingAccounts"].as_array().unwrap().iter();
        let mut keepers: Vec<Key> = keepers.map(|key| decode_pubkey(key.as_str().unwrap()).unwrap()).collect();
        assert!(named().accounts.iter().all(|key| keepers.contains(key)));
        keepers.retain(|key| !named().accounts.contains(key));
        (slot.as_u64().unwrap(), kept, keepers)
    }

    #[test]
    fn every_name_is_there_once() {
        let Named { accounts, withdrawers } = named();
        let different = |keys: &[Key]| keys.iter().collect::<HashSet<_>>().len();
        assert_eq!((accounts.len(), withdrawers.len()), (214, 114));
        assert_eq!((different(accounts), different(withdrawers)), (214, 114));
    }

    #[test]
    #[cfg(target_os = "linux")]
    fn whoever_counts_lets_everything_else_go_first() {
        // SAFETY: a plain call; on Linux it takes 0 for the calling thread.
        let here = || (std::thread::current().id(), unsafe { libc::getpriority(libc::PRIO_PROCESS, 0) });
        let before = here();
        let aside = aside(|| Ok(here())).unwrap();
        assert!(aside.0 != before.0 && aside.1 >= 15, "{aside:?}");
        assert_eq!(here(), before);
    }

    #[tokio::test]
    async fn locked_stakes_and_named_accounts_do_not_circulate() {
        let (engine, db, _dir) = build_engine(String::new(), "");
        let (named_wallet, named_stake) = (named().accounts[0], named().accounts[1]);
        let (withdrawer, nobody) = (named().withdrawers[0], [7; 32]);
        let rows = [
            (SYSVAR_CLOCK_ID, clock(EPOCH, NOW)),
            (named_wallet, wallet(1)),
            // It is locked as well, but counts only once.
            (named_stake, stake(2, 20, nobody, (NOW + 1, 0))),
            ([10; 32], stake(1, 300, nobody, (NOW + 1, 0))),
            ([11; 32], stake(2, 4_000, nobody, (0, EPOCH + 1))),
            ([12; 32], stake(2, 50_000, withdrawer, OPEN)),
            // All of these circulate.
            ([20; 32], stake(2, 600_000, nobody, OPEN)),
            ([21; 32], stake(0, 600_000, withdrawer, (NOW + 1, 0))),
            ([22; 32], account(STAKE_PROGRAM_ID, 600_000, vec![1, 0, 0, 0])),
            ([23; 32], account(VOTE_PROGRAM_ID, 600_000, stake(2, 1, withdrawer, OPEN).data)),
            ([24; 32], wallet(600_000)),
        ];
        snapshot(&db, 1_000, &rows);
        db.put_bank_supply(1_000, TOTAL).unwrap();
        let answer = ask(&engine, "getSupply", json!([])).await;
        assert_eq!(kept(&answer), (1_000, 54_321, vec![[10; 32], [11; 32], [12; 32]]));
        let without = ask(&engine, "getSupply", json!([{ "excludeNonCirculatingAccountsList": true }])).await;
        assert_eq!(without["result"]["value"]["nonCirculating"], 54_321);
        assert_eq!(without["result"]["value"]["nonCirculatingAccounts"], json!([]));

        // The first lock opens. One stake is closed, one is new, and one has another withdrawer now.
        let rows = [
            (SYSVAR_CLOCK_ID, clock(EPOCH, NOW + 1)),
            (named_wallet, wallet(2)),
            ([11; 32], wallet(0)),
            ([12; 32], stake(2, 50_000, nobody, OPEN)),
            ([13; 32], stake(2, 700_000, nobody, (NOW + 2, 0))),
        ];
        // The bank of an archive is known before its accounts are.
        db.put_bank_supply(1_100, TOTAL).unwrap();
        assert_eq!(kept(&ask(&engine, "getSupply", json!([])).await).0, 1_000);
        snapshot(&db, 1_100, &rows);
        assert_eq!(kept(&ask(&engine, "getSupply", json!([])).await), (1_100, 700_022, vec![[13; 32]]));

        // Nobody tells how many lamports there are at the next slot.
        snapshot(&db, 1_200, &[(SYSVAR_CLOCK_ID, clock(EPOCH, NOW + 2))]);
        assert_eq!(kept(&ask(&engine, "getSupply", json!([])).await).0, 1_100);
        db.put_bank_supply(1_200, TOTAL).unwrap();
        assert_eq!(kept(&ask(&engine, "getSupply", json!([])).await), (1_200, 22, vec![]));

        let wrong = ask(&engine, "getSupply", json!([{ "excludeNonCirculatingAccountsList": 1 }])).await;
        assert_eq!(wrong["error"]["code"], ERR_INVALID_PARAMS, "{wrong}");
    }

    #[tokio::test]
    async fn the_supply_has_the_slot_of_the_bank_that_counted_it() {
        let (engine, db, _dir) = build_engine(String::new(), "");
        assert_eq!(ask(&engine, "getSupply", json!([])).await["error"]["code"], ERR_ACCOUNT_STALE);

        snapshot(&db, 1_000, &[(SYSVAR_CLOCK_ID, clock(EPOCH, NOW))]);
        db.put_bank_supply(1_000, TOTAL).unwrap();
        block(&db, 1_001, 1_000, &[]);
        assert_eq!(kept(&ask(&engine, "getSupply", json!([])).await), (1_000, 0, vec![]));
        // A full snapshot that is loaded late does not take it back.
        db.put_bank_supply(900, 1).unwrap();
        assert_eq!(kept(&ask(&engine, "getSupply", json!([{ "commitment": "finalized" }])).await), (1_000, 0, vec![]));

        // It is not the one of the newest block, which the caller has seen already.
        let answer = ask(&engine, "getSupply", json!([{ "minContextSlot": 1_001 }])).await;
        assert_eq!(answer["error"]["data"], json!({ "contextSlot": 1_000 }), "{answer}");

        block(&db, 1_001 + MAX_EXACT_LAG_SLOTS, 1_001, &[]);
        let answer = ask(&engine, "getSupply", json!([])).await;
        assert_eq!(answer["error"]["code"], ERR_ACCOUNT_STALE);
        let data = json!({ "exactSlot": 1_000, "tip": 1_001 + MAX_EXACT_LAG_SLOTS });
        assert_eq!(answer["error"]["data"], data);
    }

    #[tokio::test]
    async fn what_nobody_here_knows_is_an_error_and_not_null() {
        let (engine, db, _dir) = build_engine(String::new(), "");
        complete_snapshot(&db, 1_000);
        let address = json!([["11111111111111111111111111111111"]]);
        for (method, params) in [("getInflationReward", address), ("getLargestAccounts", json!([]))] {
            let answer = ask(&engine, method, params).await;
            assert_eq!(answer["error"]["code"], ERR_METHOD_NOT_FOUND, "{answer}");
            assert!(answer["error"]["message"].as_str().unwrap().starts_with(method), "{answer}");
        }
    }
}
