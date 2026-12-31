//! The lists (accounts of a program, of a mint, of a token owner) while a layer is written, and those that are
//! in doubt.
//!
//! Four indexes in the database have the lists. A layer is visible at once, but its rows take seconds, up to a
//! minute, and meanwhile the indexes are partly old and partly new. What is read from them is right all the
//! same: the index rows of every account that the layer changes are skipped, whatever they say, and the rows
//! that the layer will write for these accounts come in at their places.

use super::{
    fields, mint_holder_key, mint_holder_val, owner_token_key, program_account_key, program_account_meta,
    CachedOwnerTokenList, StateDb, CF_ACCOUNTS, CF_EPOCH_STAKES, CF_FIELDS, CF_MINT_HOLDERS, CF_OWNER_TOKENS,
    CF_PROGRAM_ACCOUNTS, MIRROR_PREFIX_STAKE, STAKE_PROGRAM_ID,
};
use crate::exact::{Key, KeyState, Layer, View};
use crate::types::{parse_token_account_meta, OwnerTokenEntry, StoredAccount, SYSTEM_PROGRAM_ID};
use anyhow::{Context, Result};
use rayon::prelude::*;
use rocksdb::{Direction, IteratorMode, ReadOptions};
use std::collections::{HashMap, HashSet};
use std::iter;
use std::sync::Arc;

/// Of more accounts in doubt nobody looks up what they were. Then all lists are in doubt.
const MOST_KNOWN_DOUBTS: usize = 1_000_000;

/// In each of the four the last 32 bytes of a key are the account, and the first 32 say whose list it is.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Index {
    Programs,
    Mints,
    Owners,
    /// By an address at a fixed place, see `fields.rs`.
    Fields,
}

impl Index {
    fn column_family(self) -> &'static str {
        match self {
            Self::Programs => CF_PROGRAM_ACCOUNTS,
            Self::Mints => CF_MINT_HOLDERS,
            Self::Owners => CF_OWNER_TOKENS,
            Self::Fields => CF_FIELDS,
        }
    }
}

type Row = (Box<[u8]>, Box<[u8]>);

/// What the newest layer changes in the indexes, as long as it is not written out.
pub struct NewRows {
    layer: Arc<Layer>,
    /// All accounts whose rows the layer writes.
    changed: HashSet<Key, KeyState>,
    // The keys of the rows that it brings, in the order of the index.
    programs: Vec<[u8; 64]>,
    mints: Vec<[u8; 72]>,
    owners: Vec<[u8; 64]>,
    fields: Vec<[u8; 64]>,
}

impl NewRows {
    /// `changed` are the accounts whose stored rows are not up to date, `None` if that is not known.
    pub(super) fn of(layer: &Arc<Layer>, changed: Option<&[Key]>) -> Self {
        let changed: HashSet<Key, KeyState> = match changed {
            Some(keys) => keys.iter().copied().collect(),
            None => layer.keys().copied().collect(),
        };
        let open = |key: &Key| layer.find(key).filter(|account| account.lamports > 0);
        let mut programs: Vec<[u8; 64]> = changed
            .par_iter()
            .filter_map(|key| open(key).map(|account| (key, account.owner)))
            .filter(|(_, program)| *program != SYSTEM_PROGRAM_ID)
            .map(|(key, program)| program_account_key(&program, key))
            .collect();
        programs.par_sort_unstable();
        let tokens = changed.par_iter().filter_map(|key| {
            let account = open(key)?;
            let (mint, owner, amount, _) = parse_token_account_meta(&account.owner, account.data)?;
            Some((owner_token_key(&owner, key), mint_holder_key(&mint, amount, key)))
        });
        let (mut owners, mut mints): (Vec<[u8; 64]>, Vec<[u8; 72]>) = tokens.unzip();
        owners.par_sort_unstable();
        mints.par_sort_unstable();
        let rows = |key| {
            let account = open(key)?;
            Some(fields::rows_of(&account.owner, key, account.data))
        };
        let mut fields: Vec<[u8; 64]> = changed.par_iter().filter_map(rows).flatten_iter().collect();
        fields.par_sort_unstable();
        Self {
            layer: Arc::clone(layer),
            changed,
            programs,
            mints,
            owners,
            fields,
        }
    }

    /// Whether the token accounts of this owner that somebody has kept in memory may be old.
    pub(super) fn changes_list(&self, owner: &Key, kept: &CachedOwnerTokenList) -> bool {
        let at = self.owners.partition_point(|row| row[..32] < owner[..]);
        self.owners.get(at).is_some_and(|row| row[..32] == owner[..])
            || kept.entries.iter().any(|entry| self.changed.contains(&entry.token_account))
    }

    /// The new rows of an index from `start` on, or back from there.
    fn rows_from<'a>(&'a self, index: Index, start: &[u8], back: bool) -> Box<dyn Iterator<Item = Row> + 'a> {
        type Keys<'a> = Box<dyn Iterator<Item = &'a [u8]> + 'a>;
        fn from<'a, const N: usize>(keys: &'a [[u8; N]], start: &[u8], back: bool) -> Keys<'a> {
            if back {
                Box::new(keys[..keys.partition_point(|key| key[..] <= *start)].iter().rev().map(|key| &key[..]))
            } else {
                Box::new(keys[keys.partition_point(|key| key[..] < *start)..].iter().map(|key| &key[..]))
            }
        }
        let keys: Keys<'a> = match index {
            Index::Programs => from(&self.programs, start, back),
            Index::Mints => from(&self.mints, start, back),
            Index::Owners => from(&self.owners, start, back),
            Index::Fields => from(&self.fields, start, back),
        };
        Box::new(keys.filter_map(move |key| Some((key.into(), self.value(index, account_of(key)?)?))))
    }

    /// The accounts of the Stake program that the layer writes.
    fn stakes(&self) -> impl Iterator<Item = (Key, StoredAccount)> + '_ {
        let rows = self.rows_from(Index::Programs, &STAKE_PROGRAM_ID, false);
        let rows = rows.take_while(|(key, _)| key.starts_with(&STAKE_PROGRAM_ID));
        rows.filter_map(|(key, _)| account_of(&key).and_then(|key| Some((*key, self.layer.row(key)?))))
    }

    /// What stands in the row of an account, the same as `write_accounts_internal` will write.
    fn value(&self, index: Index, key: &Key) -> Option<Box<[u8]>> {
        let (account, slot) = (self.layer.find(key)?, self.layer.slot);
        if index == Index::Programs {
            return Some(program_account_meta(slot, account.data).into());
        }
        if index == Index::Fields {
            return Some(Box::default());
        }
        let (mint, owner, amount, program) = parse_token_account_meta(&account.owner, account.data)?;
        if index == Index::Mints {
            return Some(mint_holder_val(&owner, program).into());
        }
        let entry = OwnerTokenEntry { token_account: *key, mint, amount, program, slot };
        bincode::serialize(&entry).ok().map(Vec::into_boxed_slice)
    }
}

fn account_of(row_key: &[u8]) -> Option<&Key> {
    row_key.last_chunk()
}

/// A list that somebody wants to have.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ListOf {
    /// The token accounts with this mint, owner or delegate.
    Tokens(Key),
    /// The accounts of a program that have data of this size, and these bytes at these places.
    Program(Key, Option<usize>, Vec<(usize, Vec<u8>)>),
}

impl From<Key> for ListOf {
    fn from(key: Key) -> Self {
        Self::Tokens(key)
    }
}

impl ListOf {
    pub fn key(&self) -> Key {
        match self {
            Self::Tokens(key) | Self::Program(key, ..) => *key,
        }
    }
}

/// What the accounts in doubt could be. The lists that they could be in may not be complete, or have something
/// that is gone.
#[derive(Default)]
pub struct Doubts {
    /// One of them could be anything by now, so it could be missing in every list.
    all: bool,
    // Otherwise each of them is as it was, or closed.
    /// The mints, owners and delegates of the token accounts.
    tokens: HashSet<Key>,
    /// The accounts of each program.
    programs: HashMap<Key, Vec<StoredAccount>>,
}

impl Doubts {
    fn add(&mut self, was: StoredAccount) {
        if was.lamports == 0 || was.owner == SYSTEM_PROGRAM_ID {
            return;
        }
        if let Some((mint, owner, ..)) = parse_token_account_meta(&was.owner, &was.data) {
            self.tokens.extend([mint, owner]);
            if was.data[72..76] == [1, 0, 0, 0] {
                self.tokens.extend(was.data[76..].first_chunk::<32>());
            }
        }
        self.programs.entry(was.owner).or_default().push(was);
    }

    fn concern(&self, list: &ListOf) -> bool {
        self.all
            || match list {
                ListOf::Tokens(key) => self.tokens.contains(key),
                ListOf::Program(program, size, bytes) => {
                    let is_in = |was: &StoredAccount| {
                        size.is_none_or(|size| was.data.len() == size)
                            && bytes.iter().all(|(at, bytes)| {
                                was.data.get(*at..).is_some_and(|rest| rest.starts_with(bytes))
                            })
                    };
                    self.programs.get(program).is_some_and(|accounts| accounts.iter().any(is_in))
                }
            }
    }
}

impl StateDb {
    /// The rows of an index from `start` on, as they are when the newest layer has been written out. The view
    /// has to be there before the rows are read: a later one may not say any more that they are old.
    pub(super) fn index_rows<'a>(
        &'a self,
        view: &'a View,
        index: Index,
        start: &[u8],
        options: ReadOptions,
    ) -> Result<impl Iterator<Item = Result<Row, rocksdb::Error>> + 'a> {
        self.index_rows_towards(view, index, start, options, Direction::Forward)
    }

    /// The same, or back from `start`.
    pub(super) fn index_rows_towards<'a>(
        &'a self,
        view: &'a View,
        index: Index,
        start: &[u8],
        options: ReadOptions,
        direction: Direction,
    ) -> Result<impl Iterator<Item = Result<Row, rocksdb::Error>> + 'a> {
        let back = matches!(direction, Direction::Reverse);
        let new = view.new_rows.as_deref();
        let is_old = move |key: &[u8]| {
            new.is_some_and(|new| account_of(key).is_some_and(|account| new.changed.contains(account)))
        };
        let from = IteratorMode::From(start, direction);
        let mut stored = self
            .db
            .iterator_cf_opt(&self.cf(index.column_family())?, options, from)
            .filter(move |row| !row.as_ref().is_ok_and(|(key, _)| is_old(key)))
            .peekable();
        let mut fresh = new.map(|new| new.rows_from(index, start, back)).into_iter().flatten().peekable();
        Ok(iter::from_fn(move || {
            let fresh_is_next = match (stored.peek(), fresh.peek()) {
                (Some(Ok((old, _))), Some((new, _))) => (new < old) != back,
                (None, Some(_)) => true,
                _ => false,
            };
            if fresh_is_next {
                fresh.next().map(Ok)
            } else {
                stored.next()
            }
        }))
    }

    /// All accounts of the Stake program that have data, as they are when the newest layer has been written out. They
    /// also stand side by side in a column family of their own, so nobody has to look for each of them.
    pub(super) fn stakes<'a>(
        &'a self,
        view: &'a View,
        mut options: ReadOptions,
    ) -> Result<impl Iterator<Item = Result<(Key, StoredAccount)>> + 'a> {
        let new = view.new_rows.as_deref();
        let is_old = move |key: &Key| new.is_some_and(|new| new.changed.contains(key));
        options.set_iterate_upper_bound(vec![MIRROR_PREFIX_STAKE + 1]);
        let from = IteratorMode::From(&[MIRROR_PREFIX_STAKE], Direction::Forward);
        let stored = self.db.iterator_cf_opt(&self.cf(CF_EPOCH_STAKES)?, options, from).filter_map(move |row| {
            let (key, row) = match row {
                Ok(row) => row,
                Err(err) => return Some(Err(err.into())),
            };
            let key = account_of(&key).filter(|key| !is_old(key))?;
            let account = bincode::deserialize(&row).context("failed to decode StoredAccount");
            Some(account.map(|account| (*key, account)))
        });
        Ok(new.into_iter().flat_map(NewRows::stakes).map(Ok).chain(stored))
    }

    /// Whether every list is complete at the exact slot.
    pub fn lists_exact(&self) -> bool {
        self.no_doubt(|doubts| !doubts.all && doubts.programs.is_empty())
    }

    /// Whether this list is complete at the exact slot. It can be read all the time, also while a layer is
    /// written: if [`Self::exact_epoch`] is even and the same before and after, it belongs to one exact slot.
    pub fn list_is_exact(&self, list: &ListOf) -> bool {
        self.no_doubt(|doubts| !doubts.concern(list))
    }

    /// An account in doubt could be missing in a list, and so could one that an unfinished layer has written.
    fn no_doubt(&self, none: impl Fn(&Doubts) -> bool) -> bool {
        let view = self.exact.view.load();
        self.is_snapshot_ready()
            && view.covers_all()
            && none(&view.doubts)
            && self.exact.unfinished.lock().layers.is_empty()
    }

    /// What the accounts in doubt of this view were, by the rows that stand in the database.
    pub(super) fn doubts_of(&self, view: &View) -> Result<Doubts> {
        let mut lost: Vec<(Key, u64)> = view.lost.iter().map(|(key, since)| (*key, *since)).collect();
        if lost.iter().any(|(_, since)| *since == 0) {
            let silenced = self.silenced()?;
            lost.retain(|(key, since)| *since > 0 || !silenced.contains(key));
        }
        let mut doubts = Doubts {
            all: lost.len() > MOST_KNOWN_DOUBTS || lost.iter().any(|(_, since)| view.could_be_anything(*since)),
            ..Doubts::default()
        };
        if doubts.all {
            return Ok(doubts);
        }
        for part in lost.chunks(4_096) {
            let keys: Vec<Key> = part.iter().map(|(key, _)| *key).collect();
            for ((_, since), row) in part.iter().zip(self.stored_rows(CF_ACCOUNTS, &keys)?) {
                let Some(row) = row else { continue };
                let was: StoredAccount =
                    bincode::deserialize(&row).context("failed to decode StoredAccount")?;
                // A layer that was not finished has written it, over what it was.
                doubts.all |= was.slot > *since;
                doubts.add(was);
            }
        }
        Ok(doubts)
    }
}
