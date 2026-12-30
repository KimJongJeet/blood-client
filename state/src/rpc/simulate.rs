//! What `simulateTransaction` and `simulateBundle` have in common: the accounts that the caller wants to see, and the check
//! of the signatures.

use super::{
    encode_pushed_account, err_outcome, read_compact_u16, DispatchOutcome, RpcEngine, RpcResponsePayload,
    ERR_INVALID_PARAMS, ERR_SERVER_ERROR, MAX_ACCOUNTS_BATCH,
};
use crate::events::AccountEncoding;
use crate::proof::ed25519_verify;
use crate::solana::{parse_transaction_with_lookup, TX_V1_PREFIX};
use crate::types::{decode_pubkey, encode_pubkey, StoredAccount, SYSTEM_PROGRAM_ID};
use base64::Engine;
use serde_json::{json, Map, Value};

/// How a node refuses a transaction with a wrong signature.
pub(super) const ERR_WRONG_SIGNATURE: i64 = -32003;

/// The accounts that the caller wants to see once a transaction has run.
pub(super) struct SimulatedAccounts {
    pub keys: Vec<[u8; 32]>,
    encoding: AccountEncoding,
    encoding_name: &'static str,
}

impl SimulatedAccounts {
    /// `None` if the config names none.
    pub(super) fn parse(cfg: Option<&Map<String, Value>>) -> Result<Option<Self>, &'static str> {
        cfg.and_then(|c| c.get("accounts")).filter(|raw| !raw.is_null()).map(Self::read).transpose()
    }

    fn read(raw: &Value) -> Result<Self, &'static str> {
        use AccountEncoding as Wanted;
        let wanted = raw.as_object().ok_or("accounts must be an object with addresses and an optional encoding")?;
        let (encoding, encoding_name) = match wanted.get("encoding").filter(|v| !v.is_null()) {
            None => (Wanted::Base64, "base64"),
            Some(v) => match v.as_str() {
                Some("base64") => (Wanted::Base64, "base64"),
                Some("base64+zstd") => (Wanted::Base64Zstd, "base64+zstd"),
                Some("jsonParsed") => (Wanted::JsonParsed, "jsonParsed"),
                Some("base58") | Some("binary") => return Err("base58 encoding not supported"),
                _ => return Err("Unsupported encoding: use base64, base64+zstd, or jsonParsed"),
            },
        };
        let list = wanted
            .get("addresses")
            .and_then(Value::as_array)
            .ok_or("accounts.addresses must be an array of Solana addresses")?;
        if list.len() > MAX_ACCOUNTS_BATCH {
            return Err("Too many accounts provided; max 100");
        }
        let key = |item: &Value| item.as_str().and_then(decode_pubkey);
        let keys = list.iter().map(key).collect::<Option<Vec<_>>>();
        let keys = keys.ok_or("Invalid Solana address in accounts.addresses")?;
        Ok(Self { keys, encoding, encoding_name })
    }
}

/// The accounts that the caller wants to see in front of the transactions of a bundle, and behind them.
pub(super) struct BundleAccounts {
    /// One for each transaction, `None` where the caller does not ask.
    before: Vec<Option<SimulatedAccounts>>,
    after: Vec<Option<SimulatedAccounts>>,
    /// All of them, each once. The engine tells them in this order.
    pub keys: Vec<[u8; 32]>,
}

impl BundleAccounts {
    /// `count` transactions are in the bundle.
    pub(super) fn parse(cfg: &Map<String, Value>, count: usize) -> Result<Self, String> {
        let read = |name: &str| match cfg.get(name) {
            None | Some(Value::Null) => Ok((0..count).map(|_| None).collect()),
            Some(Value::Array(list)) if list.len() == count => {
                let read = |(place, raw): (usize, &Value)| match raw {
                    Value::Null => Ok(None),
                    raw => SimulatedAccounts::read(raw).map(Some).map_err(|why| format!("{name}[{place}]: {why}")),
                };
                list.iter().enumerate().map(read).collect::<Result<Vec<_>, _>>()
            }
            Some(_) => Err(format!("{name} must be an array with one entry for each transaction")),
        };
        let (before, after) = (read("preExecutionAccountsConfigs")?, read("postExecutionAccountsConfigs")?);
        let wanted = before.iter().chain(&after).flatten();
        let mut keys: Vec<[u8; 32]> = wanted.flat_map(|wanted| wanted.keys.iter().copied()).collect();
        keys.sort_unstable();
        keys.dedup();
        if keys.len() > MAX_ACCOUNTS_BATCH {
            return Err("Too many accounts provided; max 100".to_string());
        }
        Ok(Self { before, after, keys })
    }

    /// What the engine tells of the accounts that the caller asks for, in his order.
    fn pick<'a>(&self, told: &'a Value, wanted: &SimulatedAccounts) -> Option<Vec<&'a Value>> {
        let told = told.as_array().filter(|told| told.len() == self.keys.len())?;
        wanted.keys.iter().map(|key| told.get(self.keys.binary_search(key).ok()?)).collect()
    }
}

/// Where the engine runs something: with the calls inside if they are wanted, and with how `keys` stand afterwards.
pub(super) fn simulation_path(page: &str, want_inner: bool, keys: &[[u8; 32]]) -> String {
    let keys: Vec<String> = keys.iter().map(encode_pubkey).collect();
    let after = (!keys.is_empty()).then(|| format!("after={}", keys.join(",")));
    let asked: Vec<String> = want_inner.then(|| "inner=1".to_string()).into_iter().chain(after).collect();
    if asked.is_empty() { page.to_string() } else { format!("{page}?{}", asked.join("&")) }
}

/// Whether everybody has signed who has to. Otherwise the code and the words that a node says.
fn check_signatures(wire: &[u8]) -> Result<(), (i64, &'static str)> {
    let malformed = (ERR_INVALID_PARAMS, "Malformed Solana transaction");
    let parsed = parse_transaction_with_lookup(wire, |_| None).ok_or(malformed)?;
    let signatures = parsed.signatures.len() * 64;
    // The newest kind has its signatures behind the message, every other one in front of it.
    let message = if wire.first() == Some(&TX_V1_PREFIX) {
        wire.len().checked_sub(signatures).map(|end| &wire[..end])
    } else {
        read_compact_u16(wire).and_then(|(_, at)| wire.get(at + signatures..))
    };
    let message = message.ok_or(malformed)?;
    let mut signed = parsed.signatures.iter().zip(&parsed.all_keys);
    if parsed.signatures.len() == parsed.num_required_signatures
        && signed.all(|(signature, key)| ed25519_verify(key, message, signature))
    {
        Ok(())
    } else {
        Err((ERR_WRONG_SIGNATURE, "Transaction signature verification failure"))
    }
}

/// The same for all of `wires`, on a thread that may take its time.
pub(super) async fn check_all_signatures(wires: &[Vec<u8>]) -> Result<(), (i64, &'static str)> {
    let wires = wires.to_vec();
    let check = move || wires.iter().try_for_each(|wire| check_signatures(wire));
    let failed = (ERR_SERVER_ERROR, "The signatures could not be checked");
    tokio::task::spawn_blocking(check).await.unwrap_or(Err(failed))
}

/// An account that is not there, for those who know no `null`.
fn nobody(slot: u64) -> StoredAccount {
    StoredAccount {
        slot,
        lamports: 0,
        owner: SYSTEM_PROGRAM_ID,
        executable: false,
        rent_epoch: 0,
        sure: true,
        stale: false,
        data: Vec::new(),
    }
}

fn parse_simulated_account(raw: &Value, slot: u64) -> Option<StoredAccount> {
    Some(StoredAccount {
        slot,
        lamports: raw["lamports"].as_u64()?,
        owner: raw["owner"].as_str().and_then(decode_pubkey)?,
        executable: raw["executable"].as_bool().unwrap_or(false),
        rent_epoch: u64::MAX,
        sure: true,
        stale: false,
        data: base64::engine::general_purpose::STANDARD.decode(raw["dataBase64"].as_str()?).ok()?,
    })
}

impl RpcEngine {
    /// The accounts that the caller asked for, in his order, with what the engine has `told` of each. What it cannot say
    /// is not named by the transaction, so it is as the chain has it. If one of them is not known, the whole question is
    /// refused: `null` would say that there is no such account.
    pub(super) async fn simulated_accounts(
        &self,
        id: &Value,
        told: &[&Value],
        slot: u64,
        wanted: &SimulatedAccounts,
    ) -> Result<Value, DispatchOutcome> {
        let count = wanted.keys.len();
        if told.len() != count {
            let why = "The engine does not tell how the accounts stand after the run";
            return Err(err_outcome(id.clone(), ERR_SERVER_ERROR, why, "blood-svm"));
        }
        let mut out = vec![Value::Null; count];
        let mut rest = Vec::new();
        for (i, told) in told.iter().enumerate() {
            if told["known"].as_bool() != Some(true) {
                // Our own copy is from before the run.
                if told["moved"].as_bool() == Some(true) {
                    let why = "An account is too large to be shown after the run";
                    return Err(err_outcome(id.clone(), ERR_SERVER_ERROR, why, "blood-svm"));
                }
                rest.push(i);
            } else if let Some(account) = parse_simulated_account(&told["account"], slot) {
                out[i] = encode_pushed_account(&wanted.keys[i], &account, wanted.encoding, Some(&self.db));
            }
        }
        if !rest.is_empty() {
            let keys: Vec<String> = rest.iter().map(|i| encode_pubkey(&wanted.keys[*i])).collect();
            let params = json!([keys, { "encoding": wanted.encoding_name }]);
            let DispatchOutcome { payload, source } =
                self.rpc_get_multiple_accounts(id.clone(), &params).await;
            let mut answer = payload.into_value();
            match answer.pointer_mut("/result/value").and_then(Value::as_array_mut) {
                Some(found) => rest.into_iter().zip(found).for_each(|(i, value)| out[i] = value.take()),
                None => return Err(DispatchOutcome { payload: RpcResponsePayload::Json(answer), source }),
            }
        }
        Ok(Value::Array(out))
    }

    /// Puts the accounts that the caller asked for beside the results of a bundle. False if some of them are not known.
    /// Those lists stay `null`, because the run is worth something without them as well. Within a list Jito has no `null`:
    /// an account that is not there is an empty one.
    pub(super) async fn show_accounts(
        &self,
        results: &mut [Value],
        sim: &Value,
        slot: u64,
        wanted: &BundleAccounts,
    ) -> bool {
        let mut is_whole = true;
        for (i, result) in results.iter_mut().enumerate() {
            let has_failed = !result["err"].is_null();
            // What one of them leaves behind is what the next one finds.
            let before = i.checked_sub(1).map_or(&sim["before"], |last| &sim["results"][last]["after"]);
            let sides = [
                ("preExecutionAccounts", wanted.before.get(i), before, true),
                // Nothing comes after a transaction that fails.
                ("postExecutionAccounts", wanted.after.get(i), &sim["results"][i]["after"], !has_failed),
            ];
            for (name, asked, told, is_there) in sides {
                let Some(Some(asked)) = asked.filter(|_| is_there) else { continue };
                let told = wanted.pick(told, asked).unwrap_or_default();
                match self.simulated_accounts(&Value::Null, &told, slot, asked).await {
                    Ok(mut accounts) => {
                        let found = accounts.as_array_mut().into_iter().flatten();
                        for (key, account) in asked.keys.iter().zip(found).filter(|(_, account)| account.is_null()) {
                            *account = encode_pushed_account(key, &nobody(slot), asked.encoding, None);
                        }
                        result[name] = accounts;
                    }
                    Err(_) => is_whole = false,
                }
            }
        }
        is_whole
    }
}

#[cfg(test)]
mod tests;
