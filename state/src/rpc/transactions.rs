//! How a recorded transaction is written in an answer, and `getTransaction`.
//!
//! The bytes of a transaction tell everything but what became of it, and what is not known of that stays open:
//! `meta` is null until the result is known. The balances, the logs and the calls of the programs come from our own
//! engine. In the first minute or two after the block they are its word alone, like the result, and the note beside the
//! answer says so. After that they are only told if they fit the chain, see `effects.rs`: else the lists of the balances are
//! empty and the others null. Whoever asks with `finalized` only gets what is held against the chain.
//!
//! The addresses that a transaction takes from a lookup table stand in the table, not in its bytes. If we do not have the
//! table, because it was closed before our first slot, they are not known. Then the transaction is written as with
//! `json`, which names the table and the places in it.
//!
//! Bytes that this program cannot read, of a kind that is newer than it, are given as they are in base64, so
//! that the rest of their block can still be told.

use super::instructions::in_words;
use super::refusal::{word_param, Refusal, ERR_UNSUPPORTED_VERSION};
use super::{
    encode_pubkey, err_option_to_json, param_arr_get, parse_commitment_from_value, CommitmentLevel,
    DispatchOutcome, RpcEngine,
};
use super::units::Units;
use crate::db::effects::{is_same, Call, Effect, Effects, Purse, TOLD_WITHIN};
use crate::db::{ChainBlock, StateDb};
use crate::solana::{parse_transaction, parse_transaction_with_lookup, ParsedTx};
use crate::types::{
    decode_signature, encode_signature, StoredTx, MEMO_V1_PROGRAM_ID, MEMO_V2_PROGRAM_ID,
};
use anyhow::Context;
use base64::engine::general_purpose::STANDARD as BASE64;
use base64::Engine as _;
use serde_json::{json, Map, Value};

/// How deep in the calls the instructions of the transaction itself stand.
const TOP_LEVEL: u32 = 1;

/// The bit that says that a message has a version. The version is in the other bits of the byte.
const VERSIONED: u8 = 0x80;

/// What a call can ask for. `base64+zstd` is not from Solana, it has been here before.
const ENCODINGS: [&str; 5] = ["json", "jsonParsed", "base64", "base58", "base64+zstd"];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Encoding {
    Json,
    JsonParsed,
    Base64,
    Base64Zstd,
    Base58,
}

/// How a call wants its transactions.
#[derive(Debug, Clone, Copy)]
pub(super) struct TxForm {
    encoding: Encoding,
    /// The newest version that the client can read. One that names none reads only the oldest kind of
    /// transaction, and does not know that there are versions.
    max_version: Option<u8>,
}

impl TxForm {
    pub(super) fn read(config: Option<&Value>) -> Result<Self, Refusal> {
        let encoding = match word_param(config, "encoding", "json", &ENCODINGS)? {
            "jsonParsed" => Encoding::JsonParsed,
            "base64" => Encoding::Base64,
            "base64+zstd" => Encoding::Base64Zstd,
            "base58" => Encoding::Base58,
            _ => Encoding::Json,
        };
        let max_version = config.and_then(|config| config.get("maxSupportedTransactionVersion"));
        let max_version = match max_version {
            None | Some(Value::Null) => None,
            Some(version) => {
                let version = version.as_u64().and_then(|version| u8::try_from(version).ok());
                Some(version.ok_or_else(|| {
                    Refusal::params("maxSupportedTransactionVersion must be an integer up to 255")
                })?)
            }
        };
        Ok(Self {
            encoding,
            max_version,
        })
    }

    /// `transaction`, `meta` and, for a client that knows versions, `version`. `effect` is what it did, if that is
    /// known.
    pub(super) fn write(&self, tx: &StoredTx, effect: Option<&Effect<'_>>, db: &StateDb) -> Result<Value, Refusal> {
        let is_words = self.encoding == Encoding::JsonParsed;
        let parsed = parse(tx, db, is_words || tx.exec_verified);
        let effect = effect.filter(|_| names_all(parsed.as_ref()));
        let transaction = match (self.encoding, &parsed) {
            (Encoding::Json | Encoding::JsonParsed, Some(parsed)) => {
                let message = if is_words && parsed.alt_resolved {
                    message_in_words(tx, parsed)?
                } else {
                    message(tx, parsed)?
                };
                json!({ "signatures": signatures(parsed), "message": message })
            }
            (Encoding::Base58, _) => json!([bs58::encode(&tx.raw).into_string(), "base58"]),
            (Encoding::Base64Zstd, _) => {
                let packed = zstd::encode_all(tx.raw.as_slice(), 3).context("zstd failed")?;
                json!([BASE64.encode(packed), "base64+zstd"])
            }
            (Encoding::Base64, _) | (_, None) => in_base64(tx),
        };
        let mut meta = meta(tx, effect);
        if let Some(meta) = meta.as_object_mut() {
            let parsed = parsed.filter(|parsed| parsed.alt_resolved);
            let calls = effect.and_then(|effect| effect.calls.as_deref());
            let calls = calls.map(|calls| inner_instructions(calls, parsed.as_ref().filter(|_| is_words)));
            meta.insert("innerInstructions".to_string(), calls.transpose()?.unwrap_or(Value::Null));
            let log = effect.and_then(|effect| effect.log.as_ref());
            let log = log.map(|log| log.iter().map(|line| String::from_utf8_lossy(line)).collect::<Vec<_>>());
            meta.insert("logMessages".to_string(), json!(log));
            if let Some(effect) = effect {
                meta.insert("computeUnitsConsumed".to_string(), json!(effect.units));
            }
            if let Some((program, data)) = effect.and_then(|effect| effect.returned) {
                let returned = json!({ "programId": encode_pubkey(&program), "data": [BASE64.encode(data), "base64"] });
                meta.insert("returnData".to_string(), returned);
            }
            if let Some(parsed) = parsed.filter(|_| !is_words && self.max_version.is_some()) {
                let (writable, readonly) = loaded_addresses(&parsed);
                let names = |keys: &[[u8; 32]]| keys.iter().map(encode_pubkey).collect::<Vec<_>>();
                let loaded = json!({ "writable": names(writable), "readonly": names(readonly) });
                meta.insert("loadedAddresses".to_string(), loaded);
            }
        }
        self.whole(tx, transaction, meta)
    }

    /// Like [`TxForm::write`], but of the transaction only the signatures and the accounts.
    pub(super) fn write_accounts(
        &self,
        tx: &StoredTx,
        effect: Option<&Effect<'_>>,
        db: &StateDb,
    ) -> Result<Value, Refusal> {
        let parsed = parse(tx, db, true);
        let effect = effect.filter(|_| names_all(parsed.as_ref()));
        let transaction = parsed.map_or_else(
            || in_base64(tx),
            |parsed| {
                let mut transaction = json!({
                    "signatures": signatures(&parsed),
                    "accountKeys": accounts(&parsed),
                });
                if !parsed.alt_resolved {
                    transaction["addressTableLookups"] = lookups(&parsed);
                }
                transaction
            },
        );
        self.whole(tx, transaction, meta(tx, effect))
    }

    /// Puts the parts together, if the client can read this version at all.
    fn whole(&self, tx: &StoredTx, transaction: Value, meta: Value) -> Result<Value, Refusal> {
        let version = version(&tx.raw);
        if let Some(version) = version.filter(|version| Some(*version) > self.max_version) {
            return Err(Refusal::new(
                ERR_UNSUPPORTED_VERSION,
                format!(
                    "Transaction version ({version}) is not supported by the requesting client. \
                     Please try the request again with the following configuration parameter: \
                     \"maxSupportedTransactionVersion\": {version}"
                ),
            ));
        }
        let mut out = json!({ "transaction": transaction, "meta": meta });
        if self.max_version.is_some() {
            out["version"] = version.map_or_else(|| json!("legacy"), |version| json!(version));
        }
        Ok(out)
    }
}

/// Reads the bytes, and the lookup tables only `with_tables`: they cost a read each.
fn parse(tx: &StoredTx, db: &StateDb, with_tables: bool) -> Option<ParsedTx> {
    if with_tables {
        parse_transaction(&tx.raw, db)
    } else {
        parse_transaction_with_lookup(&tx.raw, |_| None)
    }
}

/// Whether all accounts of the transaction have a name. We may never have had one of its lookup tables, and then nobody
/// could tell whose balances those of its accounts are.
fn names_all(parsed: Option<&ParsedTx>) -> bool {
    parsed.is_some_and(|parsed| parsed.alt_resolved)
}

/// Whether the balances of a transaction are in its `meta`.
pub(super) fn has_balances(meta: &Value) -> bool {
    meta["preBalances"].as_array().is_some_and(|sums| !sums.is_empty())
}

/// The version in the first byte of the message, none for the oldest kind of transaction. The message stands
/// behind the signatures, and from version 1 on in front of them.
fn version(raw: &[u8]) -> Option<u8> {
    let first = *raw.first()?;
    let message = if first & VERSIONED != 0 {
        first
    } else {
        *raw.get(1 + usize::from(first) * 64)?
    };
    (message & VERSIONED != 0).then_some(message & !VERSIONED)
}

fn in_base64(tx: &StoredTx) -> Value {
    json!([BASE64.encode(&tx.raw), "base64"])
}

fn signatures(parsed: &ParsedTx) -> Vec<String> {
    parsed.signatures.iter().map(encode_signature).collect()
}

/// What `tx` did among what the transactions of its block did. It only counts with the result that the peers have told.
pub(crate) fn effect_of<'e, 'a>(tx: &StoredTx, effects: &'e [Effect<'a>]) -> Option<&'e Effect<'a>> {
    let at = effects.binary_search_by_key(&tx.tx_index, |effect| effect.place).ok()?;
    Some(&effects[at]).filter(|effect| tx.exec_verified && is_same(tx.err.as_deref(), effect.err))
}

/// What the transactions of `block` did. Whoever does not ask with `finalized` need not wait until that is held against the
/// chain: before, he gets the word of our engine.
pub(super) fn effects_of(db: &StateDb, block: &ChainBlock, commitment: CommitmentLevel) -> anyhow::Result<Option<Effects>> {
    let checked = db.effects(block.slot)?;
    if checked.is_some() || commitment == CommitmentLevel::Finalized {
        return Ok(checked);
    }
    db.first_effects(block)
}

/// The transaction with its result by the word of the engine, if `effects` are its word and nobody else has told the
/// result yet.
pub(super) fn with_first_word(mut tx: StoredTx, effects: Option<&Effects>, list: &[Effect<'_>]) -> StoredTx {
    if tx.exec_verified || effects.is_none_or(|effects| effects.window.is_some()) {
        return tx;
    }
    if let Ok(at) = list.binary_search_by_key(&tx.tx_index, |effect| effect.place) {
        tx.exec_verified = true;
        tx.err = list[at].err.map(str::to_string);
        tx.fee = list[at].fee;
    }
    tx
}

/// Says beside a result where the balances, the logs and the calls in it come from: our own engine has run so many of
/// its `transactions`, and between two exact slots all their sums fit the chain. Null instead of the two slots says that
/// this is not known yet.
pub(super) fn note_of(effects: Option<&Effects>, transactions: usize) -> Map<String, Value> {
    let Some(effects) = effects.filter(|_| transactions > 0) else {
        return Map::new();
    };
    let checked = effects.window.map(|(after, up_to)| [after, up_to]);
    let note = json!({ "transactions": transactions, "balancesCheckedBetweenSlots": checked });
    Map::from_iter([("engine".to_string(), note)])
}

/// What became of the transaction, null while that is not known. Without its effect the balances are open: null where
/// Solana allows it, and for the lamports no numbers at all.
fn meta(tx: &StoredTx, effect: Option<&Effect<'_>>) -> Value {
    if !tx.exec_verified {
        return Value::Null;
    }
    let err = err_option_to_json(tx.err.clone());
    let status = if err.is_null() {
        json!({ "Ok": null })
    } else {
        json!({ "Err": err })
    };
    json!({
        "err": err,
        "status": status,
        "fee": tx.fee,
        "preBalances": effect.map_or(&[][..], |effect| &effect.before),
        "postBalances": effect.map_or_else(Vec::new, balances_after),
        "preTokenBalances": effect.map(|effect| token_balances(effect, Purse::had)),
        "postTokenBalances": effect.map(|effect| token_balances(effect, Purse::has)),
    })
}

pub(crate) fn balances_after(effect: &Effect<'_>) -> Vec<u64> {
    let mut sums = effect.before.clone();
    for (account, sum) in &effect.after {
        sums[usize::from(*account)] = *sum;
    }
    sums
}

/// The token accounts that there are at one end of the transaction. Solana writes these amounts with the decimals alone,
/// whatever else a mint says about them, and none of a part as null.
fn token_balances(effect: &Effect<'_>, amount: fn(&Purse) -> Option<u64>) -> Vec<Value> {
    let balance = |purse: &Purse| {
        let mut amount = Units::plain(purse.decimals).json(amount(purse)?);
        if amount["uiAmount"].as_f64().is_some_and(|number| number <= f64::EPSILON) {
            amount["uiAmount"] = Value::Null;
        }
        Some(json!({
            "accountIndex": purse.account,
            "mint": encode_pubkey(&purse.mint),
            "owner": encode_pubkey(&purse.owner),
            "programId": encode_pubkey(&purse.program()),
            "uiTokenAmount": amount,
        }))
    };
    effect.purses.iter().filter_map(balance).collect()
}

/// The instructions that programs have called, for every instruction of the transaction that has led to some. In words
/// with the accounts of `parsed`.
fn inner_instructions(calls: &[Call<'_>], parsed: Option<&ParsedTx>) -> Result<Value, Refusal> {
    let names = parsed.map(|parsed| parsed.all_keys.iter().map(encode_pubkey).collect::<Vec<_>>());
    let mut out = Vec::new();
    for calls in calls.chunk_by(|one, next| one.outer == next.outer) {
        let instructions = calls.iter().map(|call| {
            let height = u32::from(call.height);
            match parsed.zip(names.as_deref()) {
                Some((parsed, names)) => {
                    instruction_in_words(parsed, names, call.program, call.accounts, call.data, height)
                }
                None => Ok(instruction(call.program, call.accounts, call.data, height)),
            }
        });
        let instructions = instructions.collect::<Result<Vec<_>, Refusal>>()?;
        out.push(json!({ "index": calls[0].outer, "instructions": instructions }));
    }
    Ok(Value::Array(out))
}

fn instruction(program: u8, accounts: &[u8], data: &[u8], height: u32) -> Value {
    json!({
        "programIdIndex": program,
        "accounts": accounts,
        "data": bs58::encode(data).into_string(),
        "stackHeight": height,
    })
}

/// An instruction with addresses instead of indexes, and in words if its program is known. `names` are the addresses of
/// all accounts.
fn instruction_in_words(
    parsed: &ParsedTx,
    names: &[String],
    program: u8,
    accounts: &[u8],
    data: &[u8],
    height: u32,
) -> Result<Value, Refusal> {
    let named = |index: &u8| names.get(usize::from(*index)).cloned();
    let accounts: Option<Vec<String>> = accounts.iter().map(named).collect();
    let (program, accounts) = parsed
        .all_keys
        .get(usize::from(program))
        .zip(accounts)
        .context("an instruction names an account that the transaction does not have")?;
    let mut out = in_words(program, &accounts, data).unwrap_or_else(|| {
        let data = bs58::encode(data).into_string();
        Map::from_iter([("accounts".to_string(), json!(accounts)), ("data".to_string(), json!(data))])
    });
    out.insert("programId".to_string(), json!(encode_pubkey(program)));
    out.insert("stackHeight".to_string(), json!(height));
    Ok(Value::Object(out))
}

/// How many signers there are, how many of them are read only, and how many of the other accounts.
pub(crate) fn header(raw: &[u8], parsed: &ParsedTx) -> Option<[u8; 3]> {
    let at = match parsed.tx_version {
        Some(1) => 1,
        // The number of signatures is one byte long, because there are never more than 127.
        version => 1 + parsed.signatures.len() * 64 + usize::from(version.is_some()),
    };
    raw.get(at..at + 3)?.try_into().ok()
}

/// The message as it is: indexes into the accounts, and the data of the instructions in base58.
fn message(tx: &StoredTx, parsed: &ParsedTx) -> Result<Value, Refusal> {
    let [signers, readonly_signed, readonly_unsigned] =
        header(&tx.raw, parsed).context("a transaction without a header")?;
    let instructions =
        parsed.instructions.iter().map(|ix| instruction(ix.program_id_index, &ix.accounts, &ix.data, TOP_LEVEL));
    let own_keys = &parsed.all_keys[..parsed.static_key_count];
    let mut message = json!({
        "header": {
            "numRequiredSignatures": signers,
            "numReadonlySignedAccounts": readonly_signed,
            "numReadonlyUnsignedAccounts": readonly_unsigned,
        },
        "accountKeys": own_keys.iter().map(encode_pubkey).collect::<Vec<_>>(),
        "recentBlockhash": encode_pubkey(&parsed.recent_blockhash),
        "instructions": instructions.collect::<Vec<_>>(),
    });
    add_version_parts(&mut message, tx, parsed);
    Ok(message)
}

/// The message with addresses instead of indexes, and with known instructions in words.
fn message_in_words(tx: &StoredTx, parsed: &ParsedTx) -> Result<Value, Refusal> {
    let names: Vec<String> = parsed.all_keys.iter().map(encode_pubkey).collect();
    let instructions = parsed.instructions.iter().map(|ix| {
        instruction_in_words(parsed, &names, ix.program_id_index, &ix.accounts, &ix.data, TOP_LEVEL)
    });
    let instructions = instructions.collect::<Result<Vec<_>, Refusal>>()?;
    let mut message = json!({
        "accountKeys": accounts(parsed),
        "recentBlockhash": encode_pubkey(&parsed.recent_blockhash),
        "instructions": instructions,
    });
    add_version_parts(&mut message, tx, parsed);
    Ok(message)
}

/// What only the messages of one version have.
fn add_version_parts(message: &mut Value, tx: &StoredTx, parsed: &ParsedTx) {
    match parsed.tx_version {
        Some(0) => message["addressTableLookups"] = lookups(parsed),
        Some(1) => {
            message["transactionConfig"] = json!({
                "priorityFee": priority_fee(&tx.raw, parsed),
                "computeUnitLimit": parsed.compute_unit_limit,
                "loadedAccountsDataSizeLimit": parsed.loaded_accounts_data_size_limit,
                "heapSize": parsed.heap_size,
            });
        }
        _ => {}
    }
}

/// The priority fee of a message of version 1. The first bit of the mask behind the header says whether one is given at
/// all.
pub(crate) fn priority_fee(raw: &[u8], parsed: &ParsedTx) -> Option<u64> {
    raw.get(4).is_some_and(|mask| mask & 1 != 0).then_some(parsed.priority_fee_lamports)
}

fn lookups(parsed: &ParsedTx) -> Value {
    let lookups = parsed.lookups.iter().map(|lookup| {
        json!({
            "accountKey": encode_pubkey(&lookup.account_key),
            "writableIndexes": lookup.writable_indexes,
            "readonlyIndexes": lookup.readonly_indexes,
        })
    });
    Value::Array(lookups.collect())
}

/// The addresses out of its lookup tables: those that it may write to, and the others.
pub(crate) fn loaded_addresses(parsed: &ParsedTx) -> (&[[u8; 32]], &[[u8; 32]]) {
    let loaded = &parsed.all_keys[parsed.static_key_count..];
    let writable: usize = parsed.lookups.iter().map(|lookup| lookup.writable_indexes.len()).sum();
    loaded.split_at(writable.min(loaded.len()))
}

/// The accounts with what the transaction may do to them. Without its lookup tables only its own.
fn accounts(parsed: &ParsedTx) -> Vec<Value> {
    let known = if parsed.alt_resolved {
        parsed.all_keys.len()
    } else {
        parsed.static_key_count
    };
    let known = parsed.all_keys[..known].iter().enumerate();
    known
        .map(|(index, key)| {
            json!({
                "pubkey": encode_pubkey(key),
                "writable": parsed.effective_writable.get(index).copied().unwrap_or(false),
                "signer": index < parsed.num_required_signatures,
                "source": if index < parsed.static_key_count { "transaction" } else { "lookupTable" },
            })
        })
        .collect()
}

/// The memos of a transaction as Solana puts them into a list: each one behind its length in bytes.
pub(super) fn memos(raw: &[u8]) -> Option<String> {
    let parsed = parse_transaction_with_lookup(raw, |_| None)?;
    let mut memos = Vec::new();
    for ix in &parsed.instructions {
        let program = parsed.all_keys.get(usize::from(ix.program_id_index));
        if matches!(program, Some(&MEMO_V1_PROGRAM_ID | &MEMO_V2_PROGRAM_ID)) {
            let text = std::str::from_utf8(&ix.data).unwrap_or("(unparseable)");
            memos.push(format!("[{}] {text}", ix.data.len()));
        }
    }
    (!memos.is_empty()).then(|| memos.join("; "))
}

impl RpcEngine {
    pub(super) async fn rpc_get_transaction(&self, id: Value, params: &Value) -> DispatchOutcome {
        let read = || -> Result<([u8; 64], TxForm, CommitmentLevel), Refusal> {
            let signature = param_arr_get(params, 0)
                .and_then(Value::as_str)
                .and_then(decode_signature)
                .ok_or_else(|| Refusal::params("Invalid transaction signature"))?;
            // In the oldest form of the call the encoding stands alone.
            let config = match param_arr_get(params, 1) {
                Some(Value::String(encoding)) => Some(json!({ "encoding": encoding })),
                Some(config @ Value::Object(_)) => Some(config.clone()),
                None | Some(Value::Null) => None,
                Some(_) => {
                    return Err(Refusal::params(
                        "Optional config parameter must be an object or encoding string",
                    ));
                }
            };
            let commitment = parse_commitment_from_value(config.as_ref()).map_err(Refusal::params)?;
            Ok((signature, TxForm::read(config.as_ref())?, commitment))
        };
        let (signature, form, commitment) = match read() {
            Ok(call) => call,
            Err(refusal) => return refusal.outcome(id),
        };
        let newest = match commitment {
            CommitmentLevel::Finalized => self.chain_slot(commitment).await,
            _ => u64::MAX,
        };
        self.answer_from_db_with_note(id, move |db| {
            let Some(tx) = db.get_tx(&signature)?.filter(|tx| tx.slot <= newest) else {
                return Ok((Value::Null, Map::new()));
            };
            // The chain has gone on without the block of this transaction.
            let Some(block) = db.chain_block(tx.slot)? else {
                return Ok((Value::Null, Map::new()));
            };
            // Whoever asks with `finalized` waits until the result is certain, just as he waits for the votes: he would take
            // one without a result for one that has none.
            let is_certain = tx.exec_verified || tx.slot + TOLD_WITHIN <= db.indexed_slot();
            if commitment == CommitmentLevel::Finalized && !is_certain {
                return Ok((Value::Null, Map::new()));
            }
            let effects = effects_of(db, &block, commitment)?;
            let list = effects.as_ref().map(Effects::read).transpose()?.unwrap_or_default();
            let tx = with_first_word(tx, effects.as_ref(), &list);
            let effect = effect_of(&tx, &list);
            let mut answer = form.write(&tx, effect, db)?;
            answer["slot"] = json!(tx.slot);
            answer["blockTime"] = json!((tx.block_time > 0).then_some(tx.block_time));
            let known = usize::from(has_balances(&answer["meta"]));
            Ok((answer, note_of(effects.as_ref(), known)))
        })
        .await
    }
}

#[cfg(test)]
mod tests {
    use super::super::chain::tests::{build_engine, call, hash};
    use super::*;
    use crate::db::effects::tests::{effect, purse, put_effects};
    use crate::types::{decode_base58_32, StoredAccount, StoredBlock, ALT_PROGRAM_ID};
    use crate::types::{SYSTEM_PROGRAM_ID, TOKEN_2022_PROGRAM_ID};

    // Transactions from the chain, one of every kind, as the validators have sent them.
    /// Pays a nonce, opens a token account and sends USDT.
    const LEGACY: &str = "\
        Ary3pz4BYMWW/m/HGsVEYQH4tpgqEKCfMHa0AIa7sWG5WI2HEGMJTWjLLLfEdmo6vBo47suop03h54QKFVpKYwBU\
        By7uAM4deQ3ov+EZifrljfOXHPgcvHRBBWlfdcs36OuDLUzlbSChz62TOX1lxYXb7vQUZ6+tsLZyU9o9Kv8LAgEH\
        DJ/q+P0+npM7czDhx0ef0tFi4rtMyM48rpgHMBgJv1XlyyFnxfq0vbvAqZuqyPd+uMoG7UsWCmkX8p96nKQke5vC\
        7tHq8CsWC2YDOvbe7gFCC15YsYCBUaB3TBIBKMAKMQmGii7eyOqxVXH2eSCzF5/e91YdO2A/n730rd7VMJif5GW4\
        av78GIY7kHDZkgnM91krs9gQIJ9MR5rWpUk3uTIAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAGm59ryP\
        z3Zvzts8gt8npBp3pHMQMRuuSHw9JBgOuNvwjJclj04kifG7PRApFI4NgwtaE5na/xCEBI572Nvp+FkDBkZv5SEX\
        Mv/srbpyw5vnvIzlu8X3EmssQ5s6QAAAAM4BDmCv7bInF71jGS9UFFo/llozu4LSxwKess4eIIJkBqfVFxksVo7g\
        ioRfc9KXiM8DXDFFshqzRNgGLqlAAAAG3fbh12Whk9nL4UbO63msHLSF7V9bN5E6jPWFfv8AqZzXhzqgo6mBx5q4\
        mOY19drOV7bV5ysNYrNc2UIG2cQQBQUDBAoBBAQAAAAHBgACBgkFCwEBCwQDCQIACgyg37QBAAAAAAYIAAUCQEIP\
        AAgACQO2+wAAAAAAAA==";
    /// Opens a token account. Three of the accounts come from two lookup tables.
    const VERSION_0: &str = "\
        AbZ5G7MnIC2vNw1FRAery8wPRDQXqrxyPv0eOibDWsynTkaFOJ5pr/Bx7ajQWSpNmHjAGgQbtVbsDe3/nmzGqAyA\
        AQADBYYGDbDpZeoz5TOxZ4bTCagk0v0iHF01JBPFUWso9AVRZEREiKEN4Qn6SuEuFQH9a5Bm09bi/N4prnTm/YMC\
        XcMDBkZv5SEXMv/srbpyw5vnvIzlu8X3EmssQ5s6QAAAAIyXJY9OJInxuz0QKRSODYMLWhOZ2v8QhASOe9jb6fhZ\
        ONE4Tkz4im3/yJND6utjF3wHNIsxewAE/EPj4lMq6MMaOw+ub97g7/EaCywIVvPXHSFK31AARP684zyOKmB3BQIC\
        AAkDBQAAAAAAAAADBgABBAcFBgACQQf2X6FXFuwJZJrxmWqR0NnMZE8lFY7USIZ15lmATj0AAnx6oXDCKeLk2UfM\
        9ape64HCDv8K9FU8079sem0l9VV3A8sAAUs=";
    /// Sends 0.18 SOL with two memos and pays a priority fee.
    const VERSION_1: &str = "\
        gQEAAg8AAADz9GnjUk6cAzoMO9H1s/4Tu7Q+skDuCyg+jtxihmaQaAMEMVk2o68bMlecJbSBWmCVdSYMiP1DYsBT\
        mTct/O0AVJQO+RqJ3zN6wJaz8d10ZQ5CNupw4ST/PAbZpmddgancyQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA\
        AAAAAAAABUpTWpkpIQZNJOhxYNo4fHw1td28kruB5B+oQEEFRI18DgAAAAAAACn0AAAAAAAEAgIMAAMAQgADAEIA\
        AAECAAAA/b0eCwAAAAAweDE5Y2U0OTMyZjU2YjExOTIwYWJkN2NhNGQ3M2IxNzdkNWJmYTUyYjRjOGQ3OGMwNjhl\
        MWQ5Yzc0MmY5ZmUxZDAweDE3OTg2MzI3MzVhYjM1MGRmNDUwOWEyZDllOTI2MmFkMzIyZjdiMTU3ZDA0YTdiMDU4\
        ZjJlZjc0MzM3OGUwNTTnmCdL51HtEgcAnjceGbEbmexbpLWwQyTpSdV0sUzKzm5gRmyMzZsiaTBsrmOen3+ZfbTJ\
        Ut9i40vZSu78HoIM";

    const SLOT: u64 = 487_790_446;
    const TIME: i64 = 1_798_632_865;

    fn tx(raw: &str, index: u32) -> StoredTx {
        let raw = BASE64.decode(raw).unwrap();
        let parsed = parse_transaction_with_lookup(&raw, |_| None).unwrap();
        StoredTx {
            signature: parsed.signatures[0],
            slot: SLOT,
            tx_index: index,
            block_time: TIME,
            fee: 5_000,
            err: None,
            signers: Vec::new(),
            writable: Vec::new(),
            programs: Vec::new(),
            raw,
            exec_verified: false,
        }
    }

    /// Records the three transactions in one block, and gives their signatures.
    fn record(db: &StateDb) -> [String; 3] {
        let txs = [tx(LEGACY, 0), tx(VERSION_0, 1), tx(VERSION_1, 2)];
        let signatures = txs.each_ref().map(|tx| encode_signature(&tx.signature));
        let block = StoredBlock {
            slot: SLOT,
            blockhash: hash(SLOT),
            parent_slot: SLOT - 1,
            block_time: TIME,
            tx_count: 3,
            signatures: signatures.to_vec(),
        };
        db.put_block_and_txs(&block, &txs).unwrap();
        signatures
    }

    /// A lookup table with `keys` at their places.
    fn table_with(keys: &[(usize, [u8; 32])]) -> StoredAccount {
        let length = keys.iter().map(|(place, _)| place + 1).max().unwrap_or(0);
        let mut data = vec![0; 56 + length * 32];
        for (place, key) in keys {
            data[56 + place * 32..][..32].copy_from_slice(key);
        }
        StoredAccount {
            slot: SLOT - 1,
            lamports: 1,
            owner: ALT_PROGRAM_ID,
            executable: false,
            rent_epoch: u64::MAX,
            sure: true,
            stale: false,
            data,
        }
    }

    fn put_table(db: &StateDb, table: &str, keys: &[(usize, [u8; 32])]) {
        db.put_account(&decode_base58_32(table), &table_with(keys)).unwrap();
    }

    const USDT: [u8; 32] = decode_base58_32("Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB");

    fn put_tables(db: &StateDb) {
        let programs = [(122, TOKEN_2022_PROGRAM_ID), (124, SYSTEM_PROGRAM_ID)];
        put_table(db, "5NrYTRkLRsSSJGgfX2vNRbSXiEFi9yUHV5n7bs7VM9P2", &programs);
        put_table(db, "BsCN5mSd41m8xHUjxpoYjAW3omyXXHBqdsynb4wkbUiv", &[(75, USDT)]);
    }

    fn with(encoding: &str) -> Value {
        json!({ "encoding": encoding, "maxSupportedTransactionVersion": 1 })
    }

    #[tokio::test]
    async fn json_holds_everything_a_client_needs_to_build_the_message_again() {
        let (engine, db, _dir) = build_engine(String::new());
        let [legacy, version_0, version_1] = record(&db);
        // A wallet that names no version gets the oldest kind, and no word about versions.
        let answer = call(&engine, "getTransaction", json!([legacy])).await;
        assert_eq!(
            answer["result"],
            json!({
                "slot": SLOT,
                "blockTime": TIME,
                "meta": null,
                "transaction": {
                    "signatures": [
                        legacy,
                        "2gSVDjSd49vzDXLMTZzK3Mo6E4ourpKf8mFUrfo671Qm2NEcQzRuKB5JNNzkdrtjDPwX2QXkqyuC13TtMCRfsWgr",
                    ],
                    "message": {
                        "header": {
                            "numRequiredSignatures": 2,
                            "numReadonlySignedAccounts": 1,
                            "numReadonlyUnsignedAccounts": 7,
                        },
                        "accountKeys": [
                            "BmFdpraQhkiDQE6SnfG5omcA1VwzqfXrwtNYBwWTymy6",
                            "EfwJn8cXCYhcGrsavxWSDbUFHPrCK9gvdCr6AVywFBPg",
                            "E7wJofoL5Zv9mdPSiz8i1h813am3Gxj6sxkRWSUS62zk",
                            "eBf6x8EATXYLxRqbAgXHG6zYASCrqRhADuokW1uXnop",
                            "GNZvCAUzx9Sfh5nibgb2HBLQk7t24mUaMKrReXaYGWrV",
                            "11111111111111111111111111111111",
                            "87iGz8vLqehhT7ZbWbtp3R9cpXo4nmPJFoiT29ZoUzZM",
                            "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL",
                            "ComputeBudget111111111111111111111111111111",
                            "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB",
                            "SysvarRecentB1ockHashes11111111111111111111",
                            "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA",
                        ],
                        "recentBlockhash": "BZFDUeyS1wEfP3PE17Tyd6hP38GMphWXhy3eMyxuosn7",
                        "instructions": [
                            ix(5, &[4, 10, 1], "6vx8P"),
                            ix(7, &[0, 2, 6, 9, 5, 11], "2"),
                            ix(11, &[3, 9, 2, 0], "i9iU2yRCFcs8q"),
                            ix(8, &[], "FjL4FH"),
                            ix(8, &[], "3k4hhqKKwgfR"),
                        ],
                    },
                },
            })
        );

        let answer = call(&engine, "getTransaction", json!([version_0, with("json")])).await;
        let message = &answer["result"]["transaction"]["message"];
        assert_eq!(answer["result"]["version"], 0);
        assert_eq!(message["accountKeys"].as_array().unwrap().len(), 5, "only its own");
        assert_eq!(message["instructions"][1], ix(3, &[0, 1, 4, 7, 5, 6], ""));
        assert_eq!(
            message["addressTableLookups"],
            json!([
                {
                    "accountKey": "5NrYTRkLRsSSJGgfX2vNRbSXiEFi9yUHV5n7bs7VM9P2",
                    "writableIndexes": [],
                    "readonlyIndexes": [124, 122],
                },
                {
                    "accountKey": "BsCN5mSd41m8xHUjxpoYjAW3omyXXHBqdsynb4wkbUiv",
                    "writableIndexes": [],
                    "readonlyIndexes": [75],
                },
            ])
        );
        assert!(message.get("transactionConfig").is_none());

        let answer = call(&engine, "getTransaction", json!([version_1, with("json")])).await;
        let message = &answer["result"]["transaction"]["message"];
        assert_eq!(answer["result"]["version"], 1);
        assert_eq!(
            message["header"],
            json!({
                "numRequiredSignatures": 1,
                "numReadonlySignedAccounts": 0,
                "numReadonlyUnsignedAccounts": 2,
            })
        );
        assert_eq!(
            message["transactionConfig"],
            json!({
                "priorityFee": 3_708,
                "computeUnitLimit": 62_505,
                "loadedAccountsDataSizeLimit": 67_108_864,
                "heapSize": null,
            })
        );
        assert!(message.get("addressTableLookups").is_none());
    }

    fn ix(program: u8, accounts: &[u8], data: &str) -> Value {
        json!({ "programIdIndex": program, "accounts": accounts, "data": data, "stackHeight": 1 })
    }

    #[tokio::test]
    async fn json_parsed_names_the_accounts_and_tells_known_instructions_in_words() {
        let (engine, db, _dir) = build_engine(String::new());
        put_tables(&db);
        let [legacy, version_0, version_1] = record(&db);
        let ask = |signature| call(&engine, "getTransaction", json!([signature, with("jsonParsed")]));
        let answer = ask(legacy).await;
        let message = &answer["result"]["transaction"]["message"];
        assert!(message.get("header").is_none());
        let account = |index: usize| message["accountKeys"][index].clone();
        let own = |key: &str, signer: bool, writable: bool| {
            json!({ "pubkey": key, "signer": signer, "writable": writable, "source": "transaction" })
        };
        assert_eq!(account(0), own("BmFdpraQhkiDQE6SnfG5omcA1VwzqfXrwtNYBwWTymy6", true, true));
        assert_eq!(account(1), own("EfwJn8cXCYhcGrsavxWSDbUFHPrCK9gvdCr6AVywFBPg", true, false));
        assert_eq!(account(2), own("E7wJofoL5Zv9mdPSiz8i1h813am3Gxj6sxkRWSUS62zk", false, true));
        assert_eq!(account(11), own("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA", false, false));
        let instructions = &message["instructions"];
        assert_eq!(
            instructions[0],
            json!({
                "program": "system",
                "programId": "11111111111111111111111111111111",
                "parsed": {
                    "type": "advanceNonce",
                    "info": {
                        "nonceAccount": "GNZvCAUzx9Sfh5nibgb2HBLQk7t24mUaMKrReXaYGWrV",
                        "recentBlockhashesSysvar": "SysvarRecentB1ockHashes11111111111111111111",
                        "nonceAuthority": "EfwJn8cXCYhcGrsavxWSDbUFHPrCK9gvdCr6AVywFBPg",
                    },
                },
                "stackHeight": 1,
            })
        );
        assert_eq!(instructions[1]["program"], "spl-associated-token-account");
        assert_eq!(instructions[1]["parsed"]["type"], "createIdempotent");
        assert_eq!(
            instructions[2]["parsed"],
            json!({
                "type": "transferChecked",
                "info": {
                    "source": "eBf6x8EATXYLxRqbAgXHG6zYASCrqRhADuokW1uXnop",
                    "mint": "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB",
                    "destination": "E7wJofoL5Zv9mdPSiz8i1h813am3Gxj6sxkRWSUS62zk",
                    "authority": "BmFdpraQhkiDQE6SnfG5omcA1VwzqfXrwtNYBwWTymy6",
                    "tokenAmount": {
                        "amount": "28630944",
                        "decimals": 6,
                        "uiAmount": 28.630944,
                        "uiAmountString": "28.630944",
                    },
                },
            })
        );
        // Solana has no words for the compute budget either.
        assert_eq!(
            instructions[3],
            json!({
                "programId": "ComputeBudget111111111111111111111111111111",
                "accounts": [],
                "data": "FjL4FH",
                "stackHeight": 1,
            })
        );

        let answer = ask(version_0).await;
        let message = &answer["result"]["transaction"]["message"];
        let keys = message["accountKeys"].as_array().unwrap();
        assert_eq!(keys.len(), 8);
        let looked_up = json!({
            "pubkey": "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB",
            "signer": false,
            "writable": false,
            "source": "lookupTable",
        });
        assert_eq!(keys[7], looked_up);
        assert_eq!(message["addressTableLookups"].as_array().unwrap().len(), 2);
        assert_eq!(
            message["instructions"][1]["parsed"],
            json!({
                "type": "create",
                "info": {
                    "source": "A2Az9K1QzuHDZd6MCSKQpiJ19btKuPQDJyC7bqUFpfgC",
                    "account": "7kQ9URtQN2drFXfadKGerztnE5mEHZbWc7Rs3wknBqri",
                    "wallet": "4pnsF5dV7oTFUcN6maaD3zDWEMexcBPLB7WUMD9sEq9C",
                    "mint": "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB",
                    "systemProgram": "11111111111111111111111111111111",
                    "tokenProgram": "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb",
                },
            })
        );

        let answer = ask(version_1).await;
        let message = &answer["result"]["transaction"]["message"];
        assert_eq!(message["transactionConfig"]["priorityFee"], 3_708);
        assert_eq!(message["instructions"][0]["parsed"]["type"], "transfer");
        assert_eq!(message["instructions"][0]["parsed"]["info"]["lamports"], 186_564_093);
        assert_eq!(message["instructions"][1]["program"], "spl-memo");
        assert_eq!(
            message["instructions"][1]["parsed"],
            "0x19ce4932f56b11920abd7ca4d73b177d5bfa52b4c8d78c068e1d9c742f9fe1d0"
        );
    }

    #[tokio::test]
    async fn addresses_from_a_table_that_is_gone_are_not_guessed() {
        let (engine, db, _dir) = build_engine(String::new());
        let [_, signature, _] = record(&db);
        let answer = call(&engine, "getTransaction", json!([signature, with("jsonParsed")])).await;
        let message = &answer["result"]["transaction"]["message"];
        assert_eq!(message["instructions"][1], ix(3, &[0, 1, 4, 7, 5, 6], ""));
        assert_eq!(message["addressTableLookups"][1]["readonlyIndexes"], json!([75]));
        let config = json!([SLOT, {
            "transactionDetails": "accounts",
            "maxSupportedTransactionVersion": 1,
        }]);
        let block = call(&engine, "getBlock", config).await;
        let listed = &block["result"]["transactions"][1]["transaction"];
        assert_eq!(listed["accountKeys"].as_array().unwrap().len(), 5);
        assert_eq!(listed["addressTableLookups"].as_array().unwrap().len(), 2);
    }

    #[tokio::test]
    async fn a_client_is_never_given_a_version_that_it_does_not_know() {
        let (engine, db, _dir) = build_engine(String::new());
        let [legacy, version_0, version_1] = record(&db);
        let refusal = |version: u8| {
            json!({
                "code": -32015,
                "message": format!(
                    "Transaction version ({version}) is not supported by the requesting client. \
                     Please try the request again with the following configuration parameter: \
                     \"maxSupportedTransactionVersion\": {version}"
                ),
            })
        };
        let ask = |signature: &str, max: Value| {
            let config = json!({ "encoding": "base64", "maxSupportedTransactionVersion": max });
            call(&engine, "getTransaction", json!([signature, config]))
        };
        assert_eq!(ask(&legacy, Value::Null).await["result"].get("version"), None);
        assert_eq!(ask(&legacy, json!(0)).await["result"]["version"], "legacy");
        assert_eq!(ask(&version_0, Value::Null).await["error"], refusal(0));
        assert_eq!(ask(&version_0, json!(0)).await["result"]["version"], 0);
        assert_eq!(ask(&version_1, json!(0)).await["error"], refusal(1));
        assert_eq!(ask(&version_1, json!(1)).await["result"]["version"], 1);
        for wrong in [json!("0"), json!(-1), json!(256), json!(0.5)] {
            assert_eq!(ask(&legacy, wrong.clone()).await["error"]["code"], -32602, "{wrong}");
        }

        // One transaction is enough to refuse a block, unless it is not written at all.
        for (config, code) in [
            (json!({}), json!(-32015)),
            (json!({ "maxSupportedTransactionVersion": 0 }), json!(-32015)),
            (json!({ "maxSupportedTransactionVersion": 1 }), Value::Null),
            (json!({ "transactionDetails": "accounts" }), json!(-32015)),
            (json!({ "transactionDetails": "signatures" }), Value::Null),
            (json!({ "transactionDetails": "none" }), Value::Null),
        ] {
            let block = call(&engine, "getBlock", json!([SLOT, config])).await;
            assert_eq!(block["error"]["code"], code, "{config}");
        }
    }

    #[tokio::test]
    async fn a_kind_that_is_newer_than_this_program_does_not_hide_its_block() {
        let (engine, db, _dir) = build_engine(String::new());
        let mut newer = tx(VERSION_1, 1);
        newer.raw[0] = VERSIONED | 2;
        newer.signature = [2; 64];
        let txs = [tx(LEGACY, 0), newer.clone()];
        let block = StoredBlock {
            slot: SLOT,
            blockhash: hash(SLOT),
            parent_slot: SLOT - 1,
            block_time: TIME,
            tx_count: 2,
            signatures: txs.iter().map(|tx| encode_signature(&tx.signature)).collect(),
        };
        db.put_block_and_txs(&block, &txs).unwrap();
        for details in ["full", "accounts"] {
            let ask = |max: u8| {
                let config = json!({
                    "transactionDetails": details,
                    "maxSupportedTransactionVersion": max,
                });
                call(&engine, "getBlock", json!([SLOT, config]))
            };
            assert_eq!(ask(1).await["error"]["code"], -32015, "{details}");
            let answer = ask(2).await;
            let txs = answer["result"]["transactions"].as_array().unwrap();
            assert_eq!(txs[0]["transaction"]["signatures"][0], block.signatures[0], "{details}");
            assert_eq!(txs[1]["version"], 2, "{details}");
            let bytes = json!([BASE64.encode(&newer.raw), "base64"]);
            assert_eq!(txs[1]["transaction"], bytes, "{details}");
        }
    }

    #[tokio::test]
    async fn the_bytes_are_given_back_as_they_came() {
        let (engine, db, _dir) = build_engine(String::new());
        let [_, _, signature] = record(&db);
        let raw = BASE64.decode(VERSION_1).unwrap();
        for encoding in ["base64", "base58", "base64+zstd"] {
            let answer = call(&engine, "getTransaction", json!([signature, with(encoding)])).await;
            let [text, name] = answer["result"]["transaction"].as_array().unwrap().as_slice()
            else {
                panic!("{answer}");
            };
            let text = text.as_str().unwrap();
            let bytes = match encoding {
                "base58" => bs58::decode(text).into_vec().unwrap(),
                "base64" => BASE64.decode(text).unwrap(),
                _ => zstd::decode_all(BASE64.decode(text).unwrap().as_slice()).unwrap(),
            };
            assert_eq!(name, encoding);
            assert_eq!(bytes, raw, "{encoding}");
        }
        // The oldest form of the call has the encoding alone, which leaves no room for a version.
        let short = call(&engine, "getTransaction", json!([signature, "base64"])).await;
        assert_eq!(short["error"]["code"], -32015);
        for wrong in [json!("base32"), json!({ "encoding": 58 }), json!(5)] {
            let refused = call(&engine, "getTransaction", json!([signature, wrong])).await;
            assert_eq!(refused["error"]["code"], -32602, "{wrong}");
        }
    }

    #[tokio::test]
    async fn what_became_of_a_transaction_is_open_until_it_is_known() {
        let (engine, db, _dir) = build_engine(String::new());
        put_tables(&db);
        let signatures = record(&db);
        let answer = call(&engine, "getTransaction", json!([signatures[1], with("json")])).await;
        assert_eq!(answer["result"]["meta"], Value::Null);

        let failed = r#"{"InstructionError":[1,{"Custom":1}]}"#;
        let signature = decode_signature(&signatures[1]).unwrap();
        db.update_tx_verified_status(&signature, Some(failed.to_string())).unwrap();
        let answer = call(&engine, "getTransaction", json!([signatures[1], with("json")])).await;
        let err = json!({ "InstructionError": [1, { "Custom": 1 }] });
        let known = json!({
            "err": err,
            "status": { "Err": err },
            "fee": 5_000,
            "preBalances": [],
            "postBalances": [],
            "preTokenBalances": null,
            "postTokenBalances": null,
            "innerInstructions": null,
            "logMessages": null,
            "loadedAddresses": {
                "writable": [],
                "readonly": [
                    "11111111111111111111111111111111",
                    "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb",
                    "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB",
                ],
            },
        });
        assert_eq!(answer["result"]["meta"], known);
        // In the list of accounts they stand already, and of logs and inner instructions there is no talk.
        let config = json!([SLOT, {
            "transactionDetails": "accounts",
            "maxSupportedTransactionVersion": 1,
        }]);
        let block = call(&engine, "getBlock", config).await;
        let txs = block["result"]["transactions"].as_array().unwrap();
        assert_eq!([&txs[0]["meta"], &txs[2]["meta"]], [&Value::Null; 2]);
        let meta = txs[1]["meta"].as_object().unwrap();
        assert_eq!(meta["err"], known["err"]);
        for left_out in ["innerInstructions", "logMessages", "loadedAddresses"] {
            assert!(!meta.contains_key(left_out), "{left_out}");
        }
        assert_eq!(txs[1]["transaction"]["accountKeys"].as_array().unwrap().len(), 8);
        assert_eq!(txs[1]["version"], 0);
    }

    #[tokio::test]
    async fn what_a_transaction_did_is_told_as_soon_as_it_fits_the_chain() {
        let (engine, db, _dir) = build_engine(String::new());
        put_tables(&db);
        let signatures = record(&db);
        let ended = |n: usize, err: Option<&str>| {
            let signature = decode_signature(&signatures[n]).unwrap();
            db.update_tx_verified_status(&signature, err.map(String::from)).unwrap();
        };
        (0..3).for_each(|n| ended(n, None));

        // It opens a token account: the payer pays the rent, and the associated token program calls two others.
        let owner = decode_base58_32("4pnsF5dV7oTFUcN6maaD3zDWEMexcBPLB7WUMD9sEq9C");
        let open = [&[0; 4][..], &2_074_080u64.to_le_bytes(), &170u64.to_le_bytes(), &TOKEN_2022_PROGRAM_ID].concat();
        let set_up = [&[18][..], &owner].concat();
        let mut opens = effect(&[9_000_000, 0, 1, 4, 5, 1, 1, 1_461_600], &[(0, 6_920_920), (1, 2_074_080)]);
        (opens.place, opens.units) = (1, 21_007);
        opens.purses = vec![purse(1, USDT, owner, [None, Some(0)]), purse(3, USDT, SYSTEM_PROGRAM_ID, [Some(1_500_000), None])];
        opens.calls = Some(vec![
            Call { outer: 1, height: 2, program: 5, accounts: &[0, 1], data: &open },
            Call { outer: 1, height: 3, program: 6, accounts: &[1, 7], data: &set_up },
            Call { outer: 2, height: 2, program: 2, accounts: &[4], data: &[1, 2] },
        ]);
        opens.returned = Some((TOKEN_2022_PROGRAM_ID, &[170, 0]));
        opens.log = Some(vec![b"Program log: Create", b"Program log: \xFF"]);
        // The engine says of the last one that it has failed, and that is not what the peers tell.
        let mut fails = effect(&[1; 5], &[]);
        (fails.place, fails.err) = (2, Some("\"AccountNotFound\""));
        let pays = effect(&[70_000; 12], &[(0, 65_000)]);
        put_effects(&db, SLOT, &[pays, opens, fails], &[false, true, true]);

        let ask = |n: usize, encoding: &str| call(&engine, "getTransaction", json!([signatures[n], with(encoding)]));
        let answer = ask(1, "json").await;
        let amount = |amount: &str, number: Value, text: &str| {
            json!({ "amount": amount, "decimals": 6, "uiAmount": number, "uiAmountString": text })
        };
        let mut known = json!({
            "err": null,
            "status": { "Ok": null },
            "fee": 5_000,
            "preBalances": [9_000_000, 0, 1, 4, 5, 1, 1, 1_461_600],
            "postBalances": [6_920_920, 2_074_080, 1, 4, 5, 1, 1, 1_461_600],
            "preTokenBalances": [{
                "accountIndex": 3,
                "mint": "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB",
                "owner": "11111111111111111111111111111111",
                "programId": "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA",
                "uiTokenAmount": amount("1500000", json!(1.5), "1.5"),
            }],
            "postTokenBalances": [{
                "accountIndex": 1,
                "mint": "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB",
                "owner": "4pnsF5dV7oTFUcN6maaD3zDWEMexcBPLB7WUMD9sEq9C",
                "programId": "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA",
                "uiTokenAmount": amount("0", Value::Null, "0"),
            }],
            "innerInstructions": [
                {
                    "index": 1,
                    "instructions": [
                        {
                            "programIdIndex": 5,
                            "accounts": [0, 1],
                            "data": bs58::encode(&open).into_string(),
                            "stackHeight": 2,
                        },
                        {
                            "programIdIndex": 6,
                            "accounts": [1, 7],
                            "data": bs58::encode(&set_up).into_string(),
                            "stackHeight": 3,
                        },
                    ],
                },
                {
                    "index": 2,
                    "instructions": [{ "programIdIndex": 2, "accounts": [4], "data": "5T", "stackHeight": 2 }],
                },
            ],
            "logMessages": ["Program log: Create", "Program log: \u{FFFD}"],
            "computeUnitsConsumed": 21_007,
            "returnData": { "programId": "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb", "data": ["qgA=", "base64"] },
            "loadedAddresses": {
                "writable": [],
                "readonly": [
                    "11111111111111111111111111111111",
                    "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb",
                    "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB",
                ],
            },
        });
        assert_eq!(answer["result"]["meta"], known);
        let whole = known.clone();
        let note = |transactions: u64| {
            json!({ "engine": { "transactions": transactions, "balancesCheckedBetweenSlots": [SLOT - 1, SLOT] } })
        };
        assert_eq!(answer["blood"], note(1));

        // In words, the calls of the programs are written like the instructions of the transaction itself.
        let answer = ask(1, "jsonParsed").await;
        let calls = &answer["result"]["meta"]["innerInstructions"];
        assert_eq!(
            calls[0]["instructions"][0],
            json!({
                "program": "system",
                "programId": "11111111111111111111111111111111",
                "parsed": {
                    "type": "createAccount",
                    "info": {
                        "source": "A2Az9K1QzuHDZd6MCSKQpiJ19btKuPQDJyC7bqUFpfgC",
                        "newAccount": "7kQ9URtQN2drFXfadKGerztnE5mEHZbWc7Rs3wknBqri",
                        "lamports": 2_074_080,
                        "space": 170,
                        "owner": "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb",
                    },
                },
                "stackHeight": 2,
            })
        );
        assert_eq!(calls[0]["instructions"][1]["parsed"]["type"], "initializeAccount3");
        assert_eq!((&calls[1]["index"], &calls[1]["instructions"][0]["data"]), (&json!(2), &json!("5T")));

        // What does not fit is not told, and neither is what says something else than the peers.
        for n in [0, 2] {
            let answer = ask(n, "json").await;
            let meta = &answer["result"]["meta"];
            assert_eq!((&meta["err"], &meta["preBalances"], &meta["postBalances"]), (&Value::Null, &json!([]), &json!([])));
            for unknown in ["preTokenBalances", "postTokenBalances", "innerInstructions", "logMessages"] {
                assert_eq!(meta.get(unknown), Some(&Value::Null), "{unknown}");
            }
            assert_eq!((meta.get("computeUnitsConsumed"), answer.get("blood")), (None, None));
        }

        // The block says the same of all of them, and its list of accounts has the balances alone.
        let block = |details: &str| {
            let config = json!({ "transactionDetails": details, "maxSupportedTransactionVersion": 1 });
            call(&engine, "getBlock", json!([SLOT, config]))
        };
        let full = block("full").await;
        assert_eq!((&full["result"]["transactions"][1]["meta"], &full["blood"]), (&known, &note(1)));
        assert_eq!(full["result"]["transactions"][0]["meta"]["preBalances"], json!([]));
        let accounts = block("accounts").await;
        for left_out in ["innerInstructions", "logMessages", "loadedAddresses", "computeUnitsConsumed", "returnData"] {
            known.as_object_mut().unwrap().remove(left_out);
        }
        assert_eq!((&accounts["result"]["transactions"][1]["meta"], &accounts["blood"]), (&known, &note(1)));
        assert_eq!(block("signatures").await.get("blood"), None);

        // The names stay when a lookup table is closed.
        let table = "BsCN5mSd41m8xHUjxpoYjAW3omyXXHBqdsynb4wkbUiv";
        let closed = StoredAccount { lamports: 0, owner: SYSTEM_PROGRAM_ID, data: Vec::new(), ..table_with(&[]) };
        db.put_account(&decode_base58_32(table), &closed).unwrap();
        assert_eq!(ask(1, "json").await["result"]["meta"], whole);

        // If the table does not have them, nobody could say whose balances these are.
        put_table(&db, table, &[(74, USDT)]);
        for encoding in ["json", "base64"] {
            let answer = ask(1, encoding).await;
            let meta = &answer["result"]["meta"];
            assert_eq!((&meta["err"], &meta["preBalances"], answer.get("blood")), (&Value::Null, &json!([]), None), "{encoding}");
        }
        let accounts = block("accounts").await;
        let meta = &accounts["result"]["transactions"][1]["meta"];
        assert_eq!((&meta["preBalances"], accounts.get("blood")), (&json!([]), None));
        put_table(&db, table, &[(75, USDT)]);
        assert_eq!(ask(1, "json").await["result"]["meta"], whole);

        // As soon as the peers say something else, it counts no more.
        ended(1, Some("\"AccountNotFound\""));
        let meta = &ask(1, "json").await["result"]["meta"];
        assert_eq!((&meta["err"], &meta["preBalances"]), (&json!("AccountNotFound"), &json!([])));
    }

    #[tokio::test]
    async fn a_transaction_that_is_not_there_yet_or_not_any_more_is_null() {
        let (engine, db, _dir) = build_engine(String::new());
        let [signature, ..] = record(&db);
        let unknown = call(&engine, "getTransaction", json!([encode_signature(&[7; 64])])).await;
        assert_eq!(unknown, json!({ "jsonrpc": "2.0", "id": 1, "result": null }));
        engine.set_votor_finalized_slot(SLOT - 1);
        let finalized = json!([signature, { "commitment": "finalized" }]);
        let early = call(&engine, "getTransaction", finalized.clone()).await;
        assert_eq!(early["result"], Value::Null);
        engine.set_votor_finalized_slot(SLOT);
        let not_told = call(&engine, "getTransaction", finalized.clone()).await;
        assert_eq!(not_told["result"], Value::Null, "nobody has told yet how it ended");
        db.update_tx_verified_status(&decode_signature(&signature).unwrap(), None).unwrap();
        let final_now = call(&engine, "getTransaction", finalized).await;
        assert_eq!(final_now["result"]["slot"], SLOT);
        for wrong in [json!([]), json!(["abc"]), json!([5])] {
            let refused = call(&engine, "getTransaction", wrong.clone()).await;
            assert_eq!(refused["error"]["code"], -32602, "{wrong}");
        }
    }
}
