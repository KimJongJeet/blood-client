//! At which slot an account answer is right.
//!
//! The database holds every account as it was at X (`exact_slot`), the slot of the newest snapshot
//! layer. The blocks recorded after X tell which accounts may have changed since: one that no block
//! wrote still has that value at C (`contiguous_slot`), the highest slot the blocks reach from X
//! without a gap; one that was written is known only as it was at X. So an answer carries C when
//! all of its accounts are untouched, and X as soon as one of them is not. A list (accounts of an
//! owner, a mint, a program) is always the list of X, because a block after X may have added an
//! account the index does not have yet. An account in doubt is known only at an older slot than X, so
//! it is answered with that slot, but never together with accounts that are known at X. What is not
//! known to be exact is refused, never guessed.

use super::{
    encode_pubkey, err_outcome, err_outcome_with_data, json, param_arr_get, DispatchOutcome, Value,
    ACCOUNT_STALE_ERROR_MSG, ERR_ACCOUNT_STALE, ERR_INTERNAL_ERROR,
};
use crate::db::lists::ListOf;
use crate::db::{Picture, StateDb};
use crate::types::StoredAccount;
use std::sync::Arc;
use std::time::{Duration, Instant};

/// X may lie this many slots behind the newest recorded block, not more.
pub(crate) const MAX_EXACT_LAG_SLOTS: u64 = 1_500;

/// A list is read again if a new layer has become visible meanwhile.
const LIST_WAIT: Duration = Duration::from_secs(5);
const LIST_POLL: Duration = Duration::from_millis(20);

const MIN_CONTEXT_SLOT_MSG: &str = "Minimum context slot has not been reached";

/// What the caller wants of the slot of the answer.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub(crate) struct ReadAt {
    /// The newest finalized slot, if the commitment is `finalized`.
    pub finalized_slot: Option<u64>,
    pub min_context_slot: Option<u64>,
}

impl ReadAt {
    pub(crate) fn check(&self, slot: u64) -> Result<(), NotExact> {
        match self.min_context_slot {
            Some(min) if slot < min => Err(NotExact::MinContextSlot { context_slot: slot }),
            _ => Ok(()),
        }
    }
}

/// Accounts as they all were at `slot`; `None` for one that did not exist then.
#[derive(Debug, Clone)]
pub(crate) struct ExactAccounts {
    pub slot: u64,
    pub rows: Vec<Option<Arc<StoredAccount>>>,
    pub source: &'static str,
}

/// Why there is no account answer.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum NotExact {
    /// No layer yet, or a too old one, or the full snapshot has not brought these accounts yet.
    Unknown {
        keys: Vec<[u8; 32]>,
        exact_slot: u64,
        tip: u64,
    },
    MinContextSlot { context_slot: u64 },
    Failed(String),
}

impl NotExact {
    pub(crate) fn unknown(db: &StateDb, keys: Vec<[u8; 32]>) -> Self {
        let exact_slot = db.exact_slot();
        Self::Unknown {
            keys,
            exact_slot,
            tip: db.indexed_slot().max(exact_slot),
        }
    }

    pub(crate) fn message(&self) -> &str {
        match self {
            Self::Unknown { .. } => ACCOUNT_STALE_ERROR_MSG,
            Self::MinContextSlot { .. } => MIN_CONTEXT_SLOT_MSG,
            Self::Failed(why) => why,
        }
    }

    pub(crate) fn data(&self) -> Option<Value> {
        match self {
            Self::Unknown {
                keys,
                exact_slot,
                tip,
            } => Some(json!({
                "staleAccounts": keys.iter().map(encode_pubkey).collect::<Vec<_>>(),
                "exactSlot": exact_slot,
                "tip": tip,
            })),
            Self::MinContextSlot { context_slot } => Some(json!({ "contextSlot": context_slot })),
            Self::Failed(_) => None,
        }
    }

    pub(super) fn outcome(self, id: Value) -> DispatchOutcome {
        match self.data() {
            Some(data) => {
                err_outcome_with_data(id, ERR_ACCOUNT_STALE, self.message(), data, "blood-state")
            }
            None => err_outcome(id, ERR_INTERNAL_ERROR, self.message(), "blood-state"),
        }
    }
}

/// Reads `minContextSlot` out of the config object at `index`.
pub(super) fn parse_min_context_slot(
    params: &Value,
    index: usize,
) -> Result<Option<u64>, &'static str> {
    match param_arr_get(params, index).and_then(|cfg| cfg.get("minContextSlot")) {
        None | Some(Value::Null) => Ok(None),
        Some(v) => v
            .as_u64()
            .map(Some)
            .ok_or("minContextSlot must be a non-negative integer"),
    }
}

/// Whether X is recent enough to answer from at all.
pub(super) fn is_recent(exact_slot: u64, tip: u64) -> bool {
    exact_slot > 0 && tip.saturating_sub(exact_slot) <= MAX_EXACT_LAG_SLOTS
}

/// Reads accounts at one slot at which every one of them is right.
pub(crate) fn read_accounts(
    db: &StateDb,
    keys: &[[u8; 32]],
    at: ReadAt,
) -> Result<ExactAccounts, NotExact> {
    let read = db
        .read_exact(keys)
        .map_err(|err| NotExact::Failed(format!("state db error: {err}")))?;
    let (exact_slot, tip) = (read.exact_slot, read.tip.max(read.exact_slot));
    // C if all are untouched, X if one is not, and lower than that only with an account in doubt.
    let slots = read.accounts.iter().map(|account| account.slot);
    let lowest = slots.clone().min().unwrap_or(read.contiguous);
    let floor = if slots.clone().all(|slot| slot == lowest) {
        lowest
    } else {
        exact_slot
    };
    let recent = is_recent(exact_slot, tip) && is_recent(floor.min(exact_slot), tip);

    let mut unknown: Vec<[u8; 32]> = Vec::new();
    for (key, account) in keys.iter().zip(&read.accounts) {
        let known = recent && account.exact && account.slot >= floor;
        if !known && !unknown.contains(key) {
            unknown.push(*key);
        }
    }
    if !unknown.is_empty() {
        return Err(NotExact::Unknown {
            keys: unknown,
            exact_slot,
            tip,
        });
    }

    let slot = if lowest <= exact_slot {
        lowest
    } else {
        let newest = lowest.min(tip).max(exact_slot);
        // A layer is made of a rooted bank, so X itself is always finalized.
        at.finalized_slot
            .map_or(newest, |slot| newest.min(slot.max(exact_slot)))
    };
    at.check(slot)?;

    Ok(ExactAccounts {
        slot,
        rows: read
            .accounts
            .into_iter()
            .map(|account| account.row.filter(|row| row.lamports > 0))
            .collect(),
        source: "blood-state",
    })
}

/// Runs `read` over the indexes, and returns what it found with the slot at which that is the
/// complete list.
pub(crate) async fn read_list<T, F>(
    db: &Arc<StateDb>,
    list: impl Into<ListOf>,
    at: ReadAt,
    read: F,
) -> Result<(u64, T), NotExact>
where
    T: Send + 'static,
    F: Fn(&StateDb) -> anyhow::Result<T> + Send + Sync + 'static,
{
    let list = Arc::new(list.into());
    let of = Arc::clone(&list);
    read_one(db, &list, at, move |db| {
        // The epoch before the slot: it turns odd no later than the slot moves on.
        let epoch = db.exact_epoch();
        let slot = db.exact_slot();
        let value = read(db)?;
        // The epoch last: if it is still the same, then nothing has moved while the list was looked up either.
        let is_one = epoch % 2 == 0 && db.list_is_exact(&of) && db.exact_epoch() == epoch;
        Ok(is_one.then_some((slot, value)))
    })
    .await
}

/// The same for what can take longer than the time between two layers: `read` gets a picture of the store that
/// no later layer changes.
pub(crate) async fn read_picture<T, F>(
    db: &Arc<StateDb>,
    list: impl Into<ListOf>,
    at: ReadAt,
    read: F,
) -> Result<(u64, T), NotExact>
where
    T: Send + 'static,
    F: Fn(&Picture) -> anyhow::Result<T> + Send + Sync + 'static,
{
    let list = Arc::new(list.into());
    let of = Arc::clone(&list);
    read_one(db, &list, at, move |db| {
        let Some(picture) = db.picture(&of) else {
            return Ok(None);
        };
        let value = read(&picture)?;
        Ok(picture.holds().then_some((picture.slot, value)))
    })
    .await
}

/// Runs `read` until all that it has read belongs to one exact slot.
async fn read_one<T, F>(
    db: &Arc<StateDb>,
    list: &ListOf,
    at: ReadAt,
    read: F,
) -> Result<(u64, T), NotExact>
where
    T: Send + 'static,
    F: Fn(&StateDb) -> anyhow::Result<Option<(u64, T)>> + Send + Sync + 'static,
{
    let read = Arc::new(read);
    let deadline = Instant::now() + LIST_WAIT;
    loop {
        let exact_slot = db.exact_slot();
        if !db.list_is_exact(list) || !is_recent(exact_slot, db.indexed_slot().max(exact_slot)) {
            return Err(NotExact::unknown(db, vec![list.key()]));
        }
        at.check(exact_slot)?;

        if db.exact_epoch() % 2 == 0 {
            let (task_db, task_read) = (Arc::clone(db), Arc::clone(&read));
            let found = tokio::task::spawn_blocking(move || task_read(&task_db))
                .await
                .map_err(|err| NotExact::Failed(format!("blocking task error: {err}")))?
                .map_err(|err| NotExact::Failed(format!("state db error: {err}")))?;
            if let Some((slot, value)) = found {
                at.check(slot)?;
                return Ok((slot, value));
            }
        }
        if Instant::now() >= deadline {
            return Err(NotExact::unknown(db, vec![list.key()]));
        }
        tokio::time::sleep(LIST_POLL).await;
    }
}

#[cfg(test)]
pub(crate) mod tests;
