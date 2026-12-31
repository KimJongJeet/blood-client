//! Accounts of a program as they are now, for lists that otherwise show them as they were at X.
//!
//! X is a minute or two behind the chain, so a coin that was launched just now would be missing in its list until the
//! next layer comes. For the programs of `fields.rs` it is taken down which accounts the blocks after X have called
//! them with. The engine has executed these blocks, so it is asked for these accounts, and the lists for the
//! commitment `processed` show what it is sure of. Nobody has checked that against the chain yet, so the lists for
//! the other two stay as they are.
//!
//! What a program does when it is called from inside of another one is not noticed here. It comes with the next layer.

use super::*;
use crate::db::{End, Page, Place, Wanted};
use std::collections::BTreeMap;
use tokio::time::{timeout_at, Instant};

type Key = [u8; 32];

/// So long a question waits for the engine. What has not come by then is in the answer to a later one.
const WAIT: Duration = Duration::from_millis(700);
/// So long nobody asks for an account again that the engine was not sure of.
const AGAIN: Duration = Duration::from_secs(1);

/// What the engine has said, by program. Each program has a lock of its own: whoever comes second finds what the first
/// one has asked for, and nobody waits for the accounts of another program.
#[derive(Default)]
pub(super) struct Newer(Mutex<HashMap<Key, Arc<tokio::sync::Mutex<Answers>>>>);

type Answers = HashMap<Key, Answer>;

struct Answer {
    /// The newest block that had called the program with this account when it was asked for.
    called: u64,
    now: Option<Now>,
    /// When it is asked for again, because the engine was not sure of it.
    again: Option<Instant>,
}

/// The slot at which an account was seen, and the account, if there was one.
pub(super) type Now = (u64, Option<Arc<StoredAccount>>);

impl RpcEngine {
    /// The accounts that blocks after X have called `program` with, as they are now. Some can be missing if the engine
    /// is slow or behind.
    pub(super) async fn newer_accounts(&self, program: Key) -> HashMap<Key, Now> {
        let called = self.db.called_since_exact(&program);
        if called.is_empty() || self.node_url.is_empty() || self.db.is_engine_wrong() {
            return HashMap::new();
        }
        let end = Instant::now() + WAIT;
        let answers = {
            let mut programs = self.newer.0.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
            Arc::clone(programs.entry(program).or_default())
        };
        let Ok(mut answers) = timeout_at(end, answers.lock()).await else {
            return HashMap::new();
        };
        let exact_slot = self.db.exact_slot();
        answers.retain(|_, answer| answer.called > exact_slot);
        let _ = timeout_at(end, self.ask_engine(&called, &mut answers)).await;
        answers.iter().filter_map(|(key, answer)| Some((*key, answer.now.clone()?))).collect()
    }

    /// Asks for all accounts that were called since they were asked for, the newest first. `None` if the engine does
    /// not answer.
    async fn ask_engine(&self, called: &[(Key, u64)], answers: &mut Answers) -> Option<()> {
        let now = Instant::now();
        let is_open = |(key, called): &&(Key, u64)| {
            answers.get(key).is_none_or(|last| last.called < *called || last.again.is_some_and(|again| again <= now))
        };
        let open: Vec<_> = called.iter().filter(is_open).copied().collect();
        for part in open.chunks(MAX_ACCOUNTS_BATCH) {
            let keys = part.iter().map(|(key, _)| encode_pubkey(key)).collect::<Vec<_>>().join("\n");
            let text = "text/plain; charset=utf-8";
            let answer = self.post_node_json("/market/rpc/accounts", text, keys.into_bytes(), true).await?;
            let rows = answer.get("accounts")?.as_array().filter(|rows| rows.len() == part.len())?;
            let (mut sure, mut unsure) = (0, 0);
            for ((key, called), row) in part.iter().zip(rows) {
                let slot = json_u64_any(row, &["slot"]).unwrap_or(0);
                if slot < *called {
                    // It has not executed this block yet, or never will.
                    continue;
                }
                let last = answers.entry(*key).or_insert(Answer { called: 0, now: None, again: None });
                last.called = *called;
                if let Some((slot, row)) = sure_account_of_engine(row, slot) {
                    let row = row.filter(|row| row.lamports > 0).map(|mut row| {
                        // The engine does not tell it, but whatever a transaction writes gets this one.
                        row.rent_epoch = u64::MAX;
                        Arc::new(row)
                    });
                    (last.now, last.again) = (Some((slot, row)), None);
                    sure += 1;
                } else {
                    last.again = Some(now + AGAIN);
                    unsure += 1;
                }
            }
            if sure == 0 && unsure > 0 {
                // It is sure of nothing while it catches up with the chain. There is no use in asking for more then.
                break;
            }
        }
        Some(())
    }
}

/// Shows the accounts of a page as they are now, as far as that is `newer` than the slot of the page. It begins
/// behind `after` and has at most so many `rows`. Returned are the slots of the accounts for which it does so: of
/// those that are in the page now, and of those that are not in it any more.
pub(super) fn renew(
    page: &mut Page,
    newer: &HashMap<Key, Now>,
    slot: u64,
    after: Option<Place>,
    wanted: &Wanted,
    rows: usize,
) -> BTreeMap<Key, u64> {
    let mut slots = BTreeMap::new();
    if newer.is_empty() {
        return slots;
    }
    let is_newer = |(at, _): &Now| *at > slot;
    page.rows.retain(|(key, _)| {
        let now = newer.get(key).filter(|now| is_newer(now));
        slots.extend(now.map(|(at, _)| (*key, *at)));
        now.is_none()
    });
    let (after, next) = (after.map(|place| place.key), page.next.map(|place| place.key));
    let is_here = |key: &Key| after.is_none_or(|after| *key > after) && next.is_none_or(|next| *key <= next);
    let of_now = newer.iter().filter(|(key, now)| is_newer(now) && is_here(key));
    for (key, (at, row)) in of_now {
        if let Some(row) = row.clone().filter(|row| wanted.fits(row)) {
            slots.insert(*key, *at);
            page.rows.push((*key, row));
        }
    }
    page.rows.sort_unstable_by_key(|(key, _)| *key);
    if page.rows.len() > rows {
        page.rows.truncate(rows);
        page.next = page.rows.last().map(|(key, _)| Place { amount: 0, key: *key });
        page.end = End::Rows;
        let next = page.next.map(|place| place.key);
        slots.retain(|key, _| next.is_some_and(|next| *key <= next));
    }
    slots
}

#[cfg(test)]
mod tests;
