//! Accounts that a block after X has written, as they are now.
//!
//! X is up to two minutes behind the chain, so a coin that was launched a moment ago did not exist for whoever asked
//! for it, and a balance was the one from before the last trade. The engine has executed the blocks after X. It says of
//! each account whether it is sure of it, and only then its word counts here. On 31 December 2026 it was held against
//! four layers: all 289,884 accounts that transactions had written were the same. What the runtime writes without a
//! transaction it does not see, so such accounts are never taken from it, see `ExactAccount::written`. Three hours later
//! it was wrong for eight minutes, about thousands of accounts. It finds that out by itself within a minute, and until it
//! is over nothing is taken from it, see `is_engine_wrong`.
//!
//! An answer has one slot at which all of its accounts are right. With the commitment `finalized` that slot is a
//! finalized one, so an account that was written after it cannot be told like this: the answer stays the one of X.

use super::exact::{ExactAccounts, ReadAt};
use super::*;
use crate::exact::ExactBatch;
use std::sync::MutexGuard;
use tokio::sync::oneshot;
use tokio::time::{sleep, timeout, timeout_at, Instant};

type Key = [u8; 32];
type Row = Option<Arc<StoredAccount>>;

/// So long an answer waits for the engine, and for the block that the engine already has. Then it is the one of X.
const WAIT: Duration = Duration::from_millis(400);
/// So often it looks whether the block has come.
const LOOK: Duration = Duration::from_millis(4);
/// So long the engine is left alone between two questions. All that comes meanwhile is one question.
const REST: Duration = Duration::from_millis(4);
/// So long nobody asks again for an account that the engine was not sure of, and so long it is left alone if it does not
/// answer.
const AGAIN: Duration = Duration::from_secs(1);
/// If more than this is kept, all of it is forgotten.
const MOST_ACCOUNTS: usize = 50_000;
const MOST_BYTES: usize = 128 << 20;

/// What the engine has said about an account.
struct Said {
    /// The newest block that it had executed then.
    slot: u64,
    /// `None` if it was not sure of the account.
    row: Option<Row>,
    at: Instant,
}

#[derive(Default)]
struct Kept {
    said: HashMap<Key, Said>,
    bytes: usize,
    exact_slot: u64,
}

impl Kept {
    fn keep(&mut self, key: Key, said: Said) {
        let size = |said: &Said| said.row.iter().flatten().map(|row| row.data.len()).sum::<usize>();
        if self.said.len() >= MOST_ACCOUNTS || self.bytes >= MOST_BYTES {
            (self.said, self.bytes) = (HashMap::new(), 0);
        }
        self.bytes += size(&said);
        if let Some(before) = self.said.insert(key, said) {
            self.bytes -= size(&before);
        }
    }

    /// What was said up to X stands in the database now.
    fn forget(&mut self, exact_slot: u64) {
        if exact_slot > self.exact_slot {
            self.exact_slot = exact_slot;
            self.said.retain(|_, said| said.slot > exact_slot);
            let rows = self.said.values().flat_map(|said| &said.row).flatten();
            self.bytes = rows.map(|row| row.data.len()).sum();
        }
    }
}

#[derive(Default)]
struct Waiting {
    /// The accounts of one answer stay together, so that all of them are said at the same slot.
    questions: VecDeque<(Vec<Key>, oneshot::Sender<()>)>,
    is_asking: bool,
    /// The engine did not answer, so nobody asks before that.
    not_before: Option<Instant>,
}

/// What can be made of the accounts that are known so far.
enum Next {
    Tell(ExactAccounts),
    /// These the engine has to be asked for.
    Ask(Vec<Key>),
    /// The engine is ahead: the database has not recorded its last block yet.
    Wait,
    /// Only X is known.
    Never,
}

/// Asks the engine for accounts, one question at a time, and keeps what it says until the next layer comes.
pub(super) struct Now {
    client: Client,
    node_url: String,
    send_key: String,
    waiting: Mutex<Waiting>,
    kept: Mutex<Kept>,
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

impl Now {
    pub(super) fn new(client: Client, node_url: String, send_key: String) -> Arc<Self> {
        Arc::new(Self { client, node_url, send_key, waiting: Mutex::default(), kept: Mutex::default() })
    }

    /// The accounts of `keys` at the newest slot at which all of them are known, if a block after X has written one of
    /// them. `None`: the answer of the database stands.
    pub(super) async fn accounts(self: &Arc<Self>, db: &Arc<StateDb>, keys: &[Key], at: ReadAt) -> Option<ExactAccounts> {
        if self.node_url.is_empty() || db.is_engine_wrong() {
            return None;
        }
        let began = Instant::now();
        let end = began + WAIT;
        // A second time only if a block comes meanwhile.
        let mut questions = 0;
        loop {
            let (of, asked) = (Arc::clone(db), keys.to_vec());
            let read = tokio::task::spawn_blocking(move || of.read_exact(&asked)).await.ok()?.ok()?;
            match self.next(keys, read, at, began) {
                Next::Tell(found) => return at.check(found.slot).is_ok().then_some(found),
                Next::Never => return None,
                Next::Ask(_) if questions == 2 => return None,
                Next::Ask(open) => {
                    questions += 1;
                    timeout_at(end, self.ask(open)?).await.ok()?.ok()?;
                }
                Next::Wait if Instant::now() >= end => return None,
                Next::Wait => sleep(LOOK).await,
            }
        }
    }

    fn next(&self, keys: &[Key], read: ExactBatch, at: ReadAt, began: Instant) -> Next {
        let mut kept = lock(&self.kept);
        kept.forget(read.exact_slot);
        let finalized = at.finalized_slot.map_or(u64::MAX, |slot| slot.max(read.exact_slot));
        // The slots at which every account so far is right.
        let (mut from, mut to) = (read.exact_slot, finalized);
        let (mut open, mut old, mut is_newer, mut is_ahead) = (Vec::new(), Vec::new(), false, false);
        let mut rows = Vec::with_capacity(keys.len());
        for (key, account) in keys.iter().zip(read.accounts) {
            if !account.touched {
                if !account.exact {
                    return Next::Never;
                }
                to = to.min(read.contiguous);
                rows.push(account.row);
                continue;
            }
            // Whatever a transaction has written is marked as exempt from rent for good. The engine does not tell that
            // mark, so it has to be there already, or there was no account. See `LiveAccountChange::of_engine`.
            let is_exempt = account.row.as_ref().map_or(account.known, |row| row.rent_epoch == u64::MAX);
            let Some(written) = account.written.filter(|written| is_exempt && *written <= finalized) else {
                return Next::Never;
            };
            is_newer = true;
            // What it said before that block counts only if it was asked for this answer.
            let said = kept.said.get(key).filter(|said| said.slot >= written || said.at >= began);
            match said {
                None => open.push(*key),
                Some(Said { row: None, at, .. }) if *at < began && at.elapsed() >= AGAIN => open.push(*key),
                Some(Said { row: None, .. }) => return Next::Never,
                Some(Said { row: Some(row), slot, .. }) => {
                    if *slot > read.contiguous {
                        // The blocks up to there could still name it, so it is right at this slot only.
                        is_ahead = true;
                        (from, to) = (from.max(*slot), to.min(*slot));
                    } else if written <= *slot {
                        (from, to) = (from.max(written), to.min(read.contiguous));
                    } else {
                        old.push(*key);
                        (from, to) = (from.max(*slot), to.min(*slot));
                    }
                    rows.push(row.clone());
                }
            }
        }
        if !is_newer {
            return Next::Never;
        }
        if open.is_empty() && from <= to {
            return Next::Tell(ExactAccounts { slot: to, rows, source: "blood-svm" });
        }
        if open.is_empty() && is_ahead {
            return Next::Wait;
        }
        // Those that were said before a block that has come since do not fit to what is said now.
        open.append(&mut old);
        Next::Ask(open)
    }

    /// Puts the accounts into the next question. What comes back says when they were asked for. `None` while the engine
    /// is left alone.
    fn ask(self: &Arc<Self>, keys: Vec<Key>) -> Option<oneshot::Receiver<()>> {
        let (tell, told) = oneshot::channel();
        let mut waiting = lock(&self.waiting);
        if waiting.not_before.is_some_and(|until| Instant::now() < until) {
            return None;
        }
        waiting.questions.push_back((keys, tell));
        if !std::mem::replace(&mut waiting.is_asking, true) {
            tokio::spawn(Arc::clone(self).ask_all());
        }
        Some(told)
    }

    /// Asks until nobody waits any more. It does not hang on any of the answers, so none of them has to wait for another
    /// one that was given up.
    async fn ask_all(self: Arc<Self>) {
        loop {
            let (mut keys, mut waiting_for_it) = (Vec::new(), Vec::new());
            {
                let mut waiting = lock(&self.waiting);
                while let Some((question, tell)) = waiting.questions.pop_front() {
                    let more: Vec<Key> = question.iter().filter(|key| !keys.contains(*key)).copied().collect();
                    if !keys.is_empty() && keys.len() + more.len() > MAX_ACCOUNTS_BATCH {
                        waiting.questions.push_front((question, tell));
                        break;
                    }
                    keys.extend(more);
                    waiting_for_it.push(tell);
                }
                if keys.is_empty() {
                    waiting.is_asking = false;
                    return;
                }
            }
            if !matches!(timeout(WAIT, self.question(&keys)).await, Ok(Some(()))) {
                let mut waiting = lock(&self.waiting);
                waiting.not_before = Some(Instant::now() + AGAIN);
                // They are told that nothing comes.
                waiting.questions.clear();
            }
            for tell in waiting_for_it {
                // Whoever has given up does not hear it.
                let _ = tell.send(());
            }
            sleep(REST).await;
        }
    }

    /// Asks one question and keeps the answer.
    async fn question(&self, keys: &[Key]) -> Option<()> {
        let body = keys.iter().map(encode_pubkey).collect::<Vec<_>>().join("\n");
        let url = format!("{}/market/rpc/accounts", self.node_url);
        let mut request = self.client.post(url).header("content-type", "text/plain; charset=utf-8").body(body);
        if !self.send_key.is_empty() {
            request = request.header("x-send-key", self.send_key.as_str());
        }
        let answer = request.send().await.ok()?.error_for_status().ok()?.json::<Value>().await.ok()?;
        let items = answer.get("accounts")?.as_array().filter(|items| items.len() == keys.len())?;
        let slot = json_u64_any(&answer, &["slot"])?;
        let at = Instant::now();
        let mut kept = lock(&self.kept);
        for (key, item) in keys.iter().zip(items) {
            let sure = sure_account_of_engine(item, slot).filter(|(at, _)| *at == slot);
            let row = sure.map(|(_, row)| {
                row.filter(|row| row.lamports > 0).map(|row| Arc::new(StoredAccount { rent_epoch: u64::MAX, ..row }))
            });
            kept.keep(*key, Said { slot, row, at });
        }
        Some(())
    }
}

#[cfg(test)]
mod tests;
