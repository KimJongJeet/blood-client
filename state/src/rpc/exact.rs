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
use crate::db::StateDb;
use crate::types::StoredAccount;
use std::sync::Arc;
use std::time::{Duration, Instant};

/// X may lie this many slots behind the newest recorded block, not more.
pub(crate) const MAX_EXACT_LAG_SLOTS: u64 = 1_500;

/// While a new layer is written into the indexes, which takes 1 to 3 seconds, a list waits.
const INDEX_REST_WAIT: Duration = Duration::from_secs(5);
const INDEX_REST_POLL: Duration = Duration::from_millis(20);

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

/// Runs `read` over the indexes while no layer is being written into them, and returns what it
/// found with the slot at which that is the complete list. `subject` is whose list it is.
pub(crate) async fn read_list<T, F>(
    db: &Arc<StateDb>,
    subject: [u8; 32],
    at: ReadAt,
    read: F,
) -> Result<(u64, T), NotExact>
where
    T: Send + 'static,
    F: Fn(&StateDb) -> anyhow::Result<T> + Send + Sync + 'static,
{
    let read = Arc::new(read);
    let deadline = Instant::now() + INDEX_REST_WAIT;
    loop {
        let exact_slot = db.exact_slot();
        if !db.lists_exact() || !is_recent(exact_slot, db.indexed_slot().max(exact_slot)) {
            return Err(NotExact::unknown(db, vec![subject]));
        }
        at.check(exact_slot)?;

        if db.index_epoch() % 2 == 0 {
            let (task_db, task_read) = (Arc::clone(db), Arc::clone(&read));
            let found = tokio::task::spawn_blocking(move || {
                // The epoch before the slot: it turns odd no later than the slot moves on.
                let epoch = task_db.index_epoch();
                let slot = task_db.exact_slot();
                let value = task_read(&task_db)?;
                let at_rest = epoch % 2 == 0
                    && task_db.index_epoch() == epoch
                    && task_db.exact_slot() == slot
                    && task_db.lists_exact();
                anyhow::Ok(at_rest.then_some((slot, value)))
            })
            .await
            .map_err(|err| NotExact::Failed(format!("blocking task error: {err}")))?
            .map_err(|err| NotExact::Failed(format!("state db error: {err}")))?;
            if let Some((slot, value)) = found {
                at.check(slot)?;
                return Ok((slot, value));
            }
        }
        if Instant::now() >= deadline {
            return Err(NotExact::unknown(db, vec![subject]));
        }
        tokio::time::sleep(INDEX_REST_POLL).await;
    }
}

#[cfg(test)]
pub(crate) mod tests;
