//! Reads the transactions of Light, so that the accounts that they made are known.
//!
//! A block has the calls that its transactions make themselves, but Light is called from inside. Our own engine tells
//! what was called there, see `effects.rs`. Where it has not told it, for a block from before our node began to ask or
//! while the engine started, the transaction runs once more. It mostly fails this time, since what it spends is spent
//! already. That does not matter if Light was through before: what it made is held against the leaves of its trees.

use super::accounts::{Seen, Transaction};
use super::calls::{hands_on, read, Call, Changes};
use super::{ZkWatcher, LIGHT_SYSTEM_PROGRAM_ID};
use crate::db::effects::{Effect, TOLD_WITHIN};
use crate::db::StateDb;
use crate::rpc::compressed::Again;
use crate::rpc::RpcEngine;
use crate::solana::{parse_transaction_with_lookup, ParsedTx};
use crate::types::{decode_pubkey, StoredTx};
use anyhow::Result;
use serde_json::Value;
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::task::spawn_blocking;
use tokio::time::sleep;
use tracing::{info, warn};

const LOOK_EVERY: Duration = Duration::from_secs(20);
/// Between two runs, since the engine has other work.
const PAUSE: Duration = Duration::from_millis(if cfg!(test) { 0 } else { 200 });
/// So long the engine may refuse a transaction before it counts as one that cannot be read. After its start it lacks
/// accounts for some minutes.
const PATIENCE: Duration = Duration::from_secs(900);

/// Runs until `stop`, or not at all with `STATE_COMPRESSED=0`.
pub async fn keep_accounts_read(
    db: Arc<StateDb>,
    rpc: Arc<RpcEngine>,
    zk: Arc<ZkWatcher>,
    stop: Arc<AtomicBool>,
) {
    if std::env::var("STATE_COMPRESSED").is_ok_and(|v| matches!(v.trim(), "0" | "false")) {
        return;
    }
    let mut reader = Reader::new(db, rpc, zk);
    while !stop.load(Ordering::Acquire) {
        match reader.round().await {
            Ok(true) => continue,
            Ok(false) => {}
            Err(err) => warn!(error = %format!("{err:#}"), "the transactions of Light could not be read"),
        }
        sleep(LOOK_EVERY).await;
    }
}

pub(crate) struct Reader {
    db: Arc<StateDb>,
    rpc: Arc<RpcEngine>,
    zk: Arc<ZkWatcher>,
    /// The transactions that the engine refuses, or whose tree is not known, and since when.
    waiting: HashMap<[u8; 64], Instant>,
    /// So long they wait.
    pub patience: Duration,
    is_engine_away: bool,
}

/// How far a transaction comes without the engine.
enum Told {
    /// Whether it could be read.
    Through(bool),
    /// The engine may still tell what it did in its block.
    Later,
    RunAgain(Box<(StoredTx, ParsedTx)>),
}

impl Reader {
    pub fn new(db: Arc<StateDb>, rpc: Arc<RpcEngine>, zk: Arc<ZkWatcher>) -> Self {
        Self { db, rpc, zk, waiting: HashMap::new(), patience: PATIENCE, is_engine_away: false }
    }

    async fn blocking<T: Send + 'static>(
        &self,
        work: impl FnOnce(&StateDb, &ZkWatcher) -> Result<T> + Send + 'static,
    ) -> Result<T> {
        let (db, zk) = (Arc::clone(&self.db), Arc::clone(&self.zk));
        spawn_blocking(move || work(&db, &zk)).await?
    }

    /// Reads what there is to read, and returns whether there may be more.
    pub async fn round(&mut self) -> Result<bool> {
        let next = self.blocking(|db, zk| {
            zk.look_at_trees(db)?;
            zk.next(db)
        });
        let Some(next) = next.await? else { return Ok(false) };
        self.is_engine_away = false;
        let (mut read, mut unread, mut waiting) = (0, 0, Vec::new());
        for tx in &next.txs {
            match self.read(tx.into()).await? {
                Some(true) => read += 1,
                Some(false) => unread += 1,
                None => waiting.push(tx.slot),
            }
        }
        let (from, to, waits) = (next.from, next.to, waiting.len());
        self.blocking(move |db, zk| zk.reached(db, &next, &waiting)).await?;
        if read + unread > 0 {
            info!(read, unread, waits, from, to, "read transactions of Light");
        }
        Ok(read + unread > 0)
    }

    /// Reads a transaction. Returns whether that was possible, or `None` if it has to wait.
    async fn read(&mut self, by: Transaction) -> Result<Option<bool>> {
        let (tx, parsed) = match self.blocking(move |db, zk| read_what_is_told(db, zk, by)).await? {
            Told::Through(is_read) => return Ok(Some(is_read)),
            Told::RunAgain(tx) if !self.is_engine_away => *tx,
            Told::Later | Told::RunAgain(_) => return Ok(None),
        };
        let seen = match self.rpc.run_again(&tx.raw).await {
            Again::Ran(run) => Some(what_it_did(&tx, &parsed, &run)),
            Again::Refused => None,
            Again::Away => {
                self.is_engine_away = true;
                return Ok(None);
            }
        };
        sleep(PAUSE).await;
        if let Some(seen) = seen {
            if let Some(is_read) = self.blocking(move |db, zk| zk.take_in(db, by, seen)).await? {
                self.waiting.remove(&by.signature);
                return Ok(Some(is_read));
            }
        }
        let since = *self.waiting.entry(by.signature).or_insert_with(Instant::now);
        if since.elapsed() < self.patience {
            return Ok(None);
        }
        self.waiting.remove(&by.signature);
        self.blocking(move |db, zk| zk.take_in(db, by, Seen::Unread)).await
    }
}

/// Reads a transaction if it is known what it did in its block.
fn read_what_is_told(db: &StateDb, zk: &ZkWatcher, by: Transaction) -> Result<Told> {
    let through = |changes: Option<Changes>| {
        let is_read = zk.take_in(db, by, changes.map_or(Seen::Unread, Seen::InBlock))?;
        Ok(is_read.map_or(Told::Later, Told::Through))
    };
    let Some(tx) = db.get_tx(&by.signature)? else { return through(None) };
    let table = |key: &[u8; 32]| db.get_account(key).ok().flatten();
    let Some(parsed) = parse_transaction_with_lookup(&tx.raw, table).filter(|tx| tx.alt_resolved) else {
        return through(None);
    };
    if tx.exec_verified && tx.err.is_some() {
        return through(Some(Changes::default()));
    }
    match db.effects(by.slot)? {
        Some(effects) => {
            if let Some(effect) = effects.read()?.iter().find(|effect| effect.place == by.place) {
                return through(calls_in_block(&parsed, effect).and_then(|calls| read(&calls)));
            }
        }
        None if by.slot + TOLD_WITHIN > db.indexed_slot() => return Ok(Told::Later),
        None => {}
    }
    Ok(Told::RunAgain(Box::new((tx, parsed))))
}

/// What a transaction did, as far as its second run tells.
fn what_it_did(tx: &StoredTx, parsed: &ParsedTx, run: &Value) -> Seen {
    let changes = calls_of_run(parsed, &run["value"]).and_then(|calls| read(&calls));
    match (changes, run["context"]["slot"].as_u64()) {
        // An account that stands in a tree tells that its transaction was fine. Nothing tells it of one that only spent.
        (Some(changes), Some(ran_in)) if tx.exec_verified || !changes.made.is_empty() || changes.spent.is_empty() => {
            Seen::Again(changes, ran_in)
        }
        _ => Seen::Unread,
    }
}

/// The calls that a transaction made in its block, in their order.
fn calls_in_block(tx: &ParsedTx, effect: &Effect<'_>) -> Option<Vec<Call>> {
    if effect.err.is_some() {
        return Some(Vec::new());
    }
    let key = |place: &u8| tx.all_keys.get(usize::from(*place)).copied();
    let inner = effect.calls.as_ref()?;
    let mut calls = Vec::new();
    for (n, own) in own_calls(tx)?.into_iter().enumerate() {
        calls.push(own);
        for call in inner.iter().filter(|call| usize::from(call.outer) == n) {
            calls.push(Call {
                program: key(&call.program)?,
                accounts: call.accounts.iter().map(key).collect::<Option<_>>()?,
                data: call.data.to_vec(),
            });
        }
    }
    Some(calls)
}

/// The calls of a second run in their order. `None` if Light was not through when the run failed.
pub(super) fn calls_of_run(tx: &ParsedTx, run: &Value) -> Option<Vec<Call>> {
    let failed = match &run["err"] {
        Value::Null => usize::MAX,
        err => err["InstructionError"][0].as_u64()? as usize,
    };
    let inner = run["innerInstructions"].as_array()?;
    let mut calls = Vec::new();
    for (n, own) in own_calls(tx)?.into_iter().enumerate() {
        let can_call_light = own.program == LIGHT_SYSTEM_PROGRAM_ID || own.accounts.contains(&LIGHT_SYSTEM_PROGRAM_ID);
        let first = calls.len();
        calls.push(own);
        for inner in inner.iter().filter(|inner| inner["index"].as_u64() == Some(n as u64)) {
            for call in inner["instructions"].as_array()? {
                calls.push(inner_call(call)?);
            }
        }
        // The hashes are the last thing that Light hands on.
        if n >= failed && can_call_light && !calls[first..].iter().any(hands_on) {
            return None;
        }
    }
    Some(calls)
}

/// The calls that a transaction makes itself.
fn own_calls(tx: &ParsedTx) -> Option<Vec<Call>> {
    let key = |place: &u8| tx.all_keys.get(usize::from(*place)).copied();
    let call = |own: &crate::solana::CompiledInstruction| {
        let accounts = own.accounts.iter().map(key).collect::<Option<_>>()?;
        Some(Call { program: key(&own.program_id_index)?, accounts, data: own.data.clone() })
    };
    tx.instructions.iter().map(call).collect()
}

/// A call out of the answer of `simulateTransaction`.
fn inner_call(call: &Value) -> Option<Call> {
    let key = |key: &Value| decode_pubkey(key.as_str()?);
    Some(Call {
        program: key(&call["programId"])?,
        accounts: call["accounts"].as_array()?.iter().map(key).collect::<Option<_>>()?,
        data: bs58::decode(call["data"].as_str()?).into_vec().ok()?,
    })
}
