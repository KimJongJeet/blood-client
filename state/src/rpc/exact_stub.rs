//! Stand-in for the exactness functions of `db.rs`, until fix/heal is merged.
//!
//! Same names and meaning as the real ones, built only on what `StateDb` offers today. At the
//! merge this file and its `mod` line in `rpc.rs` go away and nothing else has to change.

use crate::db::{StateDb, SYSVAR_CLOCK_ID};
use crate::types::{decode_base58_32, StoredAccount};
use anyhow::Result;
use std::sync::Arc;

const SYSVAR_SLOT_HASHES_ID: [u8; 32] =
    decode_base58_32("SysvarS1otHashes111111111111111111111111111");
const SYSVAR_SLOT_HISTORY_ID: [u8; 32] =
    decode_base58_32("SysvarS1otHistory11111111111111111111111111");
const SYSVAR_RECENT_BLOCKHASHES_ID: [u8; 32] =
    decode_base58_32("SysvarRecentB1ockHashes11111111111111111111");

/// The walk ends here; an answer this far behind the tip is refused anyway.
const MAX_WALK_SLOTS: u64 = 2_000;

pub struct ExactAccount {
    pub row: Option<Arc<StoredAccount>>,
    pub exact: bool,
    pub touched: bool,
}

pub struct ExactBatch {
    pub tip: u64,
    pub exact_slot: u64,
    pub contiguous: u64,
    pub accounts: Vec<ExactAccount>,
}

impl StateDb {
    pub fn exact_slot(&self) -> u64 {
        if self.is_snapshot_ready() {
            self.snapshot_slot().max(self.full_slot())
        } else {
            self.full_slot()
        }
    }

    pub fn contiguous_slot(&self) -> u64 {
        let exact = self.exact_slot();
        let mut at = exact;
        if exact == 0 {
            return 0;
        }
        let end = self.indexed_slot().min(exact.saturating_add(MAX_WALK_SLOTS));
        for slot in exact.saturating_add(1)..=end {
            match self.get_block(slot) {
                Ok(Some(block)) if block.parent_slot == at => at = slot,
                Ok(_) => {}
                Err(_) => break,
            }
        }
        at
    }

    pub fn touched_since_exact(&self, key: &[u8; 32]) -> bool {
        [
            SYSVAR_CLOCK_ID,
            SYSVAR_SLOT_HASHES_ID,
            SYSVAR_SLOT_HISTORY_ID,
            SYSVAR_RECENT_BLOCKHASHES_ID,
        ]
        .contains(key)
            || matches!(self.get_account(key), Ok(Some(row)) if row.stale || !row.sure)
    }

    pub fn account_known_at_exact(&self, _key: &[u8; 32], _row: Option<&StoredAccount>) -> bool {
        self.is_snapshot_ready()
    }

    pub fn index_epoch(&self) -> u64 {
        0
    }

    pub fn lists_exact(&self) -> bool {
        self.is_snapshot_ready()
    }

    pub fn read_exact(&self, keys: &[[u8; 32]]) -> Result<ExactBatch> {
        let exact_slot = self.exact_slot();
        let contiguous = self.contiguous_slot();
        let rows = self.multi_get_accounts_arc(keys)?;
        let accounts = keys
            .iter()
            .zip(rows)
            .map(|(key, row)| ExactAccount {
                touched: self.touched_since_exact(key),
                exact: exact_slot > 0 && self.account_known_at_exact(key, row.as_deref()),
                row: row.filter(|r| r.lamports > 0),
            })
            .collect();
        Ok(ExactBatch {
            tip: self.indexed_slot().max(exact_slot),
            exact_slot,
            contiguous,
            accounts,
        })
    }
}
