//! What is known of all lamports together: how many there are. The bank of the newest snapshot layer tells that,
//! for its own slot. Where they lie and what they earned is not kept here, and it is not made up either.

use super::exact::{is_recent, ReadAt};
use super::refusal::Refusal;
use super::{DispatchOutcome, RpcEngine, ERR_ACCOUNT_STALE, ERR_METHOD_NOT_FOUND, RPC_API_VERSION};
use crate::db::StateDb;
use serde_json::{json, Value};

/// Which accounts do not circulate stands in a list in the code of Solana, and in the lockups of all stake
/// accounts. So those parts of the answer are unknown.
fn supply(db: &StateDb, at: ReadAt) -> Result<Value, Refusal> {
    let known = db.get_bank_supply()?;
    let slot = known.map_or(0, |(slot, _)| slot);
    let tip = db.indexed_slot().max(slot);
    let Some((slot, lamports)) = known.filter(|_| is_recent(slot, tip)) else {
        let refusal = Refusal::new(ERR_ACCOUNT_STALE, "the supply is not known at a recent slot");
        return Err(refusal.with(json!({ "exactSlot": slot, "tip": tip })));
    };
    at.check(slot)?;
    Ok(json!({
        "context": { "apiVersion": RPC_API_VERSION, "slot": slot },
        "value": {
            "total": lamports,
            "circulating": null,
            "nonCirculating": null,
            "nonCirculatingAccounts": null,
        },
    }))
}

fn not_available(method: &str, why: &str) -> Refusal {
    let message = format!("{method} is not available on this node: {why}");
    Refusal::new(ERR_METHOD_NOT_FOUND, message)
}

impl RpcEngine {
    pub(super) async fn rpc_get_supply(&self, id: Value, params: &Value) -> DispatchOutcome {
        match self.read_at(params, 0).await {
            Ok(at) => self.answer_from_db(id, move |db| supply(db, at)).await,
            Err(message) => Refusal::params(message).outcome(id),
        }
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
    use super::super::exact::tests::{block, complete_snapshot};
    use super::super::exact::MAX_EXACT_LAG_SLOTS;
    use super::super::tests::{build_engine, read_response_json};
    use super::*;
    use axum::body::Bytes;
    use axum::http::HeaderMap;

    async fn ask(engine: &RpcEngine, method: &str, params: Value) -> Value {
        let call = json!({ "jsonrpc": "2.0", "id": 1, "method": method, "params": params });
        let answer = engine.handle_post(&HeaderMap::new(), Bytes::from(call.to_string())).await;
        read_response_json(answer).await.2
    }

    #[tokio::test]
    async fn the_supply_has_the_slot_of_the_bank_that_counted_it() {
        let (engine, db, _dir) = build_engine(String::new(), "");
        assert_eq!(ask(&engine, "getSupply", json!([])).await["error"]["code"], ERR_ACCOUNT_STALE);

        complete_snapshot(&db, 1_000);
        db.put_bank_supply(1_000, 640_100_000_000_000_000).unwrap();
        block(&db, 1_001, 1_000, &[]);
        let expected = json!({
            "context": { "apiVersion": RPC_API_VERSION, "slot": 1_000 },
            "value": {
                "total": 640_100_000_000_000_000u64,
                "circulating": null,
                "nonCirculating": null,
                "nonCirculatingAccounts": null,
            },
        });
        assert_eq!(ask(&engine, "getSupply", json!([])).await["result"], expected);
        // A full snapshot that is loaded late does not take it back.
        db.put_bank_supply(900, 1).unwrap();
        let config = json!([{ "commitment": "finalized", "excludeNonCirculatingAccountsList": true }]);
        assert_eq!(ask(&engine, "getSupply", config).await["result"], expected);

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
