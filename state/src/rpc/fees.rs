//! What a message costs, and what others paid to get into the last blocks.

use super::chain::{blockhash_unknown, BLOCKHASH_LIFE};
use super::exact::{read_accounts, ReadAt};
use super::refusal::Refusal;
use super::{ok_outcome, param_arr_get, DispatchOutcome, RpcEngine, MAX_FEE_ACCOUNTS, RPC_API_VERSION};
use crate::db::StateDb;
use crate::solana::{parse_transaction_with_lookup, ParsedTx};
use crate::types::{decode_pubkey, SYSTEM_PROGRAM_ID};
use base64::engine::general_purpose::STANDARD as BASE64;
use base64::Engine;
use serde_json::{json, Value};

/// A bank knows the price of a signature for this many blocks after the blockhash, twice as long as a
/// transaction may use it.
const PRICE_LIFE: u64 = 2 * BLOCKHASH_LIFE;

/// The first byte of the newest kind of message. Its signatures come after it.
const NEWEST_KIND: u8 = 0x81;
const VERSIONED: u8 = 0x80;

/// Reads a message as the transaction that it would be in, with empty signatures.
fn read_message(text: &str) -> Option<ParsedTx> {
    let message = BASE64.decode(text.trim()).ok()?;
    let first = *message.first()?;
    let signers = *message.get(usize::from(first & VERSIONED != 0))?;
    // More than 127 signers would need a longer number, and do not fit into a transaction.
    let signatures = vec![0; usize::from(signers & 0x7f) * 64];
    let raw = if first == NEWEST_KIND {
        [message, signatures].concat()
    } else {
        [vec![signers & 0x7f], signatures, message].concat()
    };
    parse_transaction_with_lookup(&raw, |_| None)
}

/// The nonce account that lends a message its blockhash. Only the first instruction can do that.
fn nonce_account(message: &ParsedTx) -> Option<[u8; 32]> {
    const ADVANCE_NONCE: [u8; 4] = [4, 0, 0, 0];
    let first = message.instructions.first()?;
    let program = message.all_keys.get(usize::from(first.program_id_index))?;
    if *program != SYSTEM_PROGRAM_ID || !first.data.starts_with(&ADVANCE_NONCE) {
        return None;
    }
    message.all_keys.get(usize::from(*first.accounts.first()?)).copied()
}

/// Whether the nonce account has this value now.
fn has_nonce(db: &StateDb, account: [u8; 32], value: &[u8; 32]) -> Result<bool, Refusal> {
    // Version, state, who may use it, value.
    const INITIALIZED: [u8; 4] = [1, 0, 0, 0];
    let read = read_accounts(db, &[account], ReadAt::default())?;
    Ok(read.rows[0].as_ref().is_some_and(|row| {
        row.owner == SYSTEM_PROGRAM_ID
            && row.data.get(4..8) == Some(&INITIALIZED)
            && row.data.get(40..72) == Some(value)
    }))
}

impl RpcEngine {
    /// The fee is null for a message that nobody can send any more, as Solana has it.
    pub(super) async fn rpc_get_fee_for_message(&self, id: Value, params: &Value) -> DispatchOutcome {
        match self.fee_for_message(params).await {
            Ok((slot, fee)) => {
                let context = json!({ "apiVersion": RPC_API_VERSION, "slot": slot });
                ok_outcome(id, json!({ "context": context, "value": fee }), "blood-state")
            }
            Err(refusal) => refusal.outcome(id),
        }
    }

    async fn fee_for_message(&self, params: &Value) -> Result<(u64, Option<u64>), Refusal> {
        let text = param_arr_get(params, 0).and_then(Value::as_str);
        let message = text
            .and_then(read_message)
            .ok_or_else(|| Refusal::params("params[0] must be a message in base64"))?;
        let at = self.answer_slot(params, 1).await?;
        let hash = message.recent_blockhash;
        let (mut can_be_sent, _) = self.knows_blockhash(&hash, at.slot, PRICE_LIFE).await?;
        if can_be_sent != Some(true) {
            if let Some(account) = nonce_account(&message) {
                can_be_sent = Some(has_nonce(&self.db, account, &hash)?);
            }
        }
        match can_be_sent {
            Some(can) => Ok((at.slot, can.then_some(message.fee))),
            None => Err(blockhash_unknown()),
        }
    }

    /// For every one of the last blocks the lowest price per compute unit that got a transaction into it which
    /// writes the given accounts, in micro-lamports.
    pub(super) fn rpc_get_recent_prioritization_fees(&self, id: Value, params: &Value) -> DispatchOutcome {
        let accounts = match param_arr_get(params, 0) {
            None | Some(Value::Null) => Some(Vec::new()),
            Some(Value::Array(list)) if list.len() <= MAX_FEE_ACCOUNTS => {
                list.iter().map(|key| key.as_str().and_then(decode_pubkey)).collect()
            }
            Some(_) => None,
        };
        let Some(accounts) = accounts else {
            let message = format!("params[0] must be a list of up to {MAX_FEE_ACCOUNTS} addresses");
            return Refusal::params(message).outcome(id);
        };
        let hub = self.hub.load_full();
        let fees = hub.map(|hub| hub.fee_oracle().lowest.for_accounts(&accounts)).unwrap_or_default();
        let fees = fees.into_iter().map(|(slot, fee)| json!({ "slot": slot, "prioritizationFee": fee }));
        ok_outcome(id, fees.collect(), "blood-state")
    }
}

#[cfg(test)]
mod tests {
    use super::super::exact::tests::{block, snapshot};
    use super::super::tests::{build_engine, read_response_json};
    use super::super::{ERR_ACCOUNT_STALE, ERR_INVALID_PARAMS, ERR_SERVER_ERROR};
    use super::*;
    use crate::events::SubscriptionHub;
    use crate::types::{encode_pubkey, StoredAccount, COMPUTE_BUDGET_PROGRAM_ID};
    use axum::body::Bytes;
    use axum::http::HeaderMap;
    use std::sync::Arc;

    const TIP: u64 = 1_400;
    const NONCE: [u8; 32] = [2; 32];
    const HALF_A_LAMPORT: [u8; 9] = [3, 0x20, 0xa1, 0x07, 0, 0, 0, 0, 0];

    /// The hash of the test block at `slot`.
    fn hash_of(slot: u64) -> [u8; 32] {
        crate::proof::sha256(&slot.to_le_bytes())
    }

    /// A message with two signers whose only instruction calls `program` with the nonce account.
    fn message(kind: Option<u8>, hash: [u8; 32], program: [u8; 32], data: &[u8]) -> String {
        let keys = [[1; 32], [9; 32], NONCE, program].concat();
        let mut out: Vec<u8> = kind.into_iter().map(|kind| VERSIONED | kind).collect();
        out.extend([2, 0, 1]);
        if kind == Some(1) {
            // The whole priority fee in lamports, and the limit of compute units.
            out.extend(0b111u32.to_le_bytes());
            out.extend(hash);
            out.extend([1, 4]);
            out.extend(keys);
            out.extend(777u64.to_le_bytes());
            out.extend(200_000u32.to_le_bytes());
            out.extend([3, 1, data.len() as u8, 0, 2]);
            out.extend(data);
        } else {
            out.push(4);
            out.extend(keys);
            out.extend(hash);
            out.extend([1, 3, 1, 2, data.len() as u8]);
            out.extend(data);
            out.extend(kind);
        }
        BASE64.encode(out)
    }

    fn nonce_account(value: [u8; 32]) -> StoredAccount {
        let data = [&[1, 0, 0, 0, 1, 0, 0, 0][..], &[1; 32], &value, &5_000u64.to_le_bytes()].concat();
        StoredAccount {
            slot: TIP - 1,
            lamports: 1_447_680,
            owner: SYSTEM_PROGRAM_ID,
            executable: false,
            rent_epoch: u64::MAX,
            sure: true,
            stale: false,
            data,
        }
    }

    async fn ask(engine: &RpcEngine, method: &str, params: Value) -> Value {
        let call = json!({ "jsonrpc": "2.0", "id": 1, "method": method, "params": params });
        let answer = engine.handle_post(&HeaderMap::new(), Bytes::from(call.to_string())).await;
        read_response_json(answer).await.2
    }

    /// Blocks from slot 1,001 to the tip, and a nonce account in the snapshot.
    fn chain() -> (RpcEngine, Arc<StateDb>, tempfile::TempDir) {
        let (engine, db, dir) = build_engine(String::new(), "");
        snapshot(&db, TIP - 1, &[(NONCE, nonce_account([77; 32]))]);
        (1_001..=TIP).for_each(|slot| block(&db, slot, slot - 1, &[]));
        (engine, db, dir)
    }

    #[tokio::test]
    async fn the_fee_of_a_message_has_its_priority_fee_in_it() {
        let (engine, _db, _dir) = chain();
        // Half a lamport for each of the 3,000 units that a builtin program gets.
        for (kind, expected) in [(None, 11_500), (Some(0), 11_500), (Some(1), 10_777)] {
            let message = message(kind, hash_of(TIP - 200), COMPUTE_BUDGET_PROGRAM_ID, &HALF_A_LAMPORT);
            let answer = ask(&engine, "getFeeForMessage", json!([message, { "commitment": "confirmed" }])).await;
            let context = json!({ "apiVersion": RPC_API_VERSION, "slot": TIP });
            assert_eq!(answer["result"], json!({ "context": context, "value": expected }), "{kind:?}");
        }
    }

    #[tokio::test]
    async fn a_message_that_nobody_can_send_has_no_fee() {
        let (engine, db, _dir) = chain();
        let call = |hash| json!([message(None, hash, SYSTEM_PROGRAM_ID, &[2, 0, 0, 0])]);
        let old = ask(&engine, "getFeeForMessage", call(hash_of(TIP - 301))).await;
        assert_eq!(old["result"]["value"], Value::Null);
        assert_eq!(old["result"]["context"]["slot"], TIP);

        // After a hole nobody can say how old a blockhash is that is not among the newest ones.
        block(&db, TIP + 10, TIP + 9, &[]);
        let unknown = ask(&engine, "getFeeForMessage", call(hash_of(TIP - 301))).await;
        assert_eq!(unknown["error"]["code"], ERR_SERVER_ERROR);
        let newest = ask(&engine, "getFeeForMessage", call(hash_of(TIP + 10))).await;
        assert_eq!(newest["result"]["value"], 10_000);

        for wrong in [json!("not base64!"), json!(BASE64.encode([2, 0, 1, 0])), json!(5), Value::Null] {
            let answer = ask(&engine, "getFeeForMessage", json!([wrong])).await;
            assert_eq!(answer["error"]["code"], ERR_INVALID_PARAMS, "{answer}");
        }
    }

    #[tokio::test]
    async fn a_nonce_stands_in_for_the_blockhash() {
        let (engine, db, _dir) = chain();
        let fee = |hash| ask(&engine, "getFeeForMessage", json!([message(None, hash, SYSTEM_PROGRAM_ID, &[4, 0, 0, 0])]));
        assert_eq!(fee([77; 32]).await["result"]["value"], 10_000);
        assert_eq!(fee([78; 32]).await["result"]["value"], Value::Null);
        // Somebody has written the nonce account since the last layer, and that was too long ago.
        block(&db, TIP + 2_000, TIP, &[NONCE]);
        assert_eq!(fee([77; 32]).await["error"]["code"], ERR_ACCOUNT_STALE);
    }

    #[tokio::test]
    async fn recent_fees_are_the_lowest_ones() {
        let (engine, _db, _dir) = build_engine(String::new(), "");
        assert_eq!(ask(&engine, "getRecentPrioritizationFees", json!([])).await["result"], json!([]));
        let hub = Arc::new(SubscriptionHub::new());
        engine.attach_hub(Arc::clone(&hub));
        let (busy, quiet) = ([1; 32], [2; 32]);
        hub.fee_oracle().record_block(500, &[(0, vec![]), (90, vec![busy]), (40, vec![busy, quiet])]);
        hub.fee_oracle().record_block(501, &[(7, vec![quiet])]);
        let all = json!([{ "slot": 500, "prioritizationFee": 0 }, { "slot": 501, "prioritizationFee": 7 }]);
        assert_eq!(ask(&engine, "getRecentPrioritizationFees", json!([])).await["result"], all);
        assert_eq!(ask(&engine, "getRecentPrioritizationFees", json!([[]])).await["result"], all);
        let of_busy = json!([{ "slot": 500, "prioritizationFee": 40 }, { "slot": 501, "prioritizationFee": 7 }]);
        let params = json!([[encode_pubkey(&quiet), encode_pubkey(&busy)]]);
        assert_eq!(ask(&engine, "getRecentPrioritizationFees", params).await["result"], of_busy);

        let too_many = vec![encode_pubkey(&busy); MAX_FEE_ACCOUNTS + 1];
        for wrong in [json!(["bad-key!"]), json!(too_many), json!("one"), json!([5])] {
            let answer = ask(&engine, "getRecentPrioritizationFees", json!([wrong])).await;
            assert_eq!(answer["error"]["code"], ERR_INVALID_PARAMS, "{answer}");
        }
    }
}
