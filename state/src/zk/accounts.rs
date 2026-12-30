//! The compressed accounts that our node knows: what is in them, where they stand, and which of them are spent.
//!
//! Only the hash of a compressed account is on the chain, its contents went by in a transaction. So we know the
//! accounts of the transactions that we have read, and of every other hash we say so: it may be older.

use super::calls::{as_in_slot, Changes, Made};
use super::hash::Leaves;
use super::trees::{climb, Queue, Tree, QUEUE};
use super::{
    TreeRootSnapshot, ZkWatcher, ACCOUNT_COMPRESSION_PROGRAM_ID, CANONICAL_TREES, LIGHT_SYSTEM_PROGRAM_ID,
    LIGHT_TREE_AUTHORITY, LIGHT_V1_ADDRESS_TREE_DISCRIMINATOR, LIGHT_V1_STATE_TREE_DISCRIMINATOR,
    LIGHT_V2_BATCHED_TREE_DISCRIMINATOR,
};
use crate::db::{Kind, Most, Rows, StateDb, Wanted};
use crate::proof::encode_hex;
use crate::types::{encode_pubkey, encode_signature, serde_sig64, AddrSigEntry, StoredAccount};
use anyhow::Result;
use base64::engine::general_purpose::STANDARD;
use base64::Engine;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::cmp::Reverse;
use std::collections::{BTreeMap, HashMap, HashSet};
use std::time::{Duration, Instant};

type Key = [u8; 32];

/// What stands in a leaf whose account was spent.
const EMPTY: Key = [0; 32];
/// What somebody is told who asks for the proof of such an account.
pub const SPENT_SINCE: &str = "This account was spent, and its leaf is empty now.";

pub(crate) const ACCOUNT: Kind = b"zka:";
const SPENT: Kind = b"zks:";
/// The newest account with an address.
const ADDRESS: Kind = b"zkd:";
/// Which transactions are through, and whether they could be read.
const THROUGH: Kind = b"zkt:";
const PROGRESS: Kind = b"zkp:";
/// The trees that have an account that we know, and the last change of each whose nodes are kept.
const FOLLOWED: Kind = b"zkf:";
const NODE: Kind = b"zkn:";

/// Every tree is looked at again after this time, whatever the lists say has changed.
const ALL_TREES_EVERY: Duration = Duration::from_secs(3_600);
/// Data of the trees that is in memory at once.
const TREES_AT_ONCE: usize = 8 << 20;
/// So many leaves are looked at to find the one that a transaction made, from the newest on.
const LEAVES_LOOKED_AT: usize = 4_000;
/// A block that was missed comes in later, but not after so many slots.
const LATE_SLOTS: u64 = 1_500;
/// So many transactions a page of new ones has, and so many older ones are read before new ones are looked for again.
const NEW_AT_ONCE: usize = if cfg!(test) { 3 } else { 1_000 };
const OLD_AT_ONCE: usize = if cfg!(test) { 4 } else { 50 };
/// So many of the newest accounts are remembered, and so many of those that are not spent does the status name.
const REMEMBERED: usize = 50;
const NAMED: usize = 8;

/// An account of a tree, and the transaction that made it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Account {
    pub made: Made,
    pub by: Transaction,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct Transaction {
    pub slot: u64,
    pub place: u32,
    #[serde(with = "serde_sig64")]
    pub signature: [u8; 64],
}

impl From<&AddrSigEntry> for Transaction {
    fn from(listed: &AddrSigEntry) -> Self {
        Self { slot: listed.slot, place: listed.tx_index, signature: listed.signature }
    }
}

/// What a transaction did, as far as we have seen it.
pub enum Seen {
    InBlock(Changes),
    /// In a second run in this slot. The leaves had got other places by then.
    Again(Changes, u64),
    /// Nothing that can be read.
    Unread,
}

/// Where the accounts of a second run stand.
enum Placed {
    AsInBlock(Changes),
    Nowhere,
    /// The account of the tree is not known up to the block.
    Later,
}

/// Which transactions are read: all from one slot to another, except for those that could not be read.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Progress {
    pub from: u64,
    pub to: u64,
    pub read: u64,
    pub unread: u64,
    pub made: u64,
    pub spent: u64,
    /// The newest accounts, each with its slot.
    newest: Vec<(u64, Key)>,
}

/// What our node has in memory.
#[derive(Default)]
pub(super) struct Light {
    progress: Option<Progress>,
    trees: BTreeMap<Key, Known>,
    /// The slot up to which the trees are looked at, and when that was done for all of them.
    looked_at: Option<(u64, Instant)>,
}

/// A tree or a queue as it was when it was looked at.
#[derive(Default)]
struct Known {
    changed_slot: u64,
    /// `None` for a queue.
    head: Option<TreeRootSnapshot>,
    /// Where every hash stands or stood that the account has, also of accounts that we have not read.
    leaves: HashMap<Key, u32>,
    /// The leaves whose account was spent.
    emptied: HashSet<u32>,
}

/// The transactions that are to be read, the newest first, and how far everything is read with them.
pub struct Next {
    pub txs: Vec<AddrSigEntry>,
    pub from: u64,
    pub to: u64,
}

/// What we can say about an account.
#[derive(Debug, PartialEq)]
pub enum Answer {
    Here(Box<Account>),
    /// By this transaction, if we have read it.
    Spent(Option<Transaction>),
    /// Its hash stands in this tree or queue, but what it holds went by before we read.
    Unread { at: Key, leaf: u32 },
    Unknown,
}

/// Shows that an account is in its tree.
#[derive(Debug, PartialEq)]
pub struct Proof {
    /// The slot at which the account of the tree or the queue is right.
    pub slot: u64,
    pub hash: Key,
    pub leaf: u32,
    pub tree: Key,
    pub how: How,
}

#[derive(Debug, PartialEq)]
pub enum How {
    /// The nodes beside its way to the root that the tree has now.
    Way { nodes: Vec<Key>, root: Key, seq: u64 },
    /// The hash stands at this byte of the account of the queue.
    InQueue { queue: Key, at: usize },
}

impl ZkWatcher {
    fn progress(&self, db: &StateDb) -> Result<Option<Progress>> {
        if let Some(progress) = &self.light.read().progress {
            return Ok(Some(progress.clone()));
        }
        let progress = db.compressed_row(PROGRESS, b"")?;
        self.light.write().progress.clone_from(&progress);
        Ok(progress)
    }

    /// From where to where the transactions are read. `None` before the first are.
    pub fn read_slots(&self, db: &StateDb) -> Result<Option<Progress>> {
        Ok(self.progress(db)?.filter(|progress| progress.from <= progress.to))
    }

    /// Looks at the trees and queues that have changed, and keeps the nodes that will be needed when the tree itself
    /// has forgotten them.
    pub fn look_at_trees(&self, db: &StateDb) -> Result<()> {
        let looked_at = self.light.read().looked_at.filter(|(_, all)| all.elapsed() < ALL_TREES_EVERY);
        let changed_since = looked_at.map_or(0, |(slot, _)| slot.saturating_sub(LATE_SLOTS));
        let picture = db.picture_as_it_is();
        let most = Most { bytes: TREES_AT_ONCE, ..Most::everything() };
        // With the place at which each kind names its authority.
        let kinds = [
            (LIGHT_V1_STATE_TREE_DISCRIMINATOR, 8),
            (LIGHT_V1_ADDRESS_TREE_DISCRIMINATOR, 8),
            (LIGHT_V2_BATCHED_TREE_DISCRIMINATOR, 16),
            (QUEUE, 8),
        ];
        for (kind, place) in kinds {
            let memcmp = vec![(0, kind.to_vec()), (place, LIGHT_TREE_AUTHORITY.to_vec())];
            let wanted =
                Wanted { program: ACCOUNT_COMPRESSION_PROGRAM_ID, memcmp, changed_since, ..Wanted::default() };
            let mut after = None;
            loop {
                let page = picture.page(&wanted, after, &most)?;
                for (key, row) in &page.rows {
                    let is_known = |known: &Known| known.changed_slot == row.slot;
                    if !self.light.read().trees.get(key).is_some_and(is_known) {
                        let known = self.look_at(db, key, row)?;
                        self.light.write().trees.insert(*key, known);
                    }
                }
                after = page.next;
                if after.is_none() {
                    break;
                }
            }
        }
        let all = looked_at.map_or_else(Instant::now, |(_, all)| all);
        self.light.write().looked_at = Some((picture.slot, all));
        Ok(())
    }

    fn look_at(&self, db: &StateDb, key: &Key, row: &StoredAccount) -> Result<Known> {
        let mut known = Known { changed_slot: row.slot, ..Known::default() };
        let mut add = |leaf, hash| match hash {
            EMPTY => drop(known.emptied.insert(leaf)),
            _ => drop(known.leaves.insert(hash, leaf)),
        };
        if let Some(queue) = Queue::of(&row.owner, &row.data) {
            queue.leaves().for_each(|(leaf, hash)| add(leaf, hash));
            return Ok(known);
        }
        if let Some(tree) = Tree::of(&row.owner, &row.data) {
            tree.changes().filter_map(|change| Some((change.leaf, change.hash()?))).for_each(|(leaf, hash)| add(leaf, hash));
            let kept: Option<u64> = db.compressed_row(FOLLOWED, key)?;
            if let Some(kept) = kept.filter(|kept| *kept < tree.seq) {
                let mut rows = Rows::default();
                for ((level, place), hash) in tree.nodes_since(kept) {
                    rows.put(NODE, &node_key(key, level, place), &hash)?;
                }
                rows.put(FOLLOWED, key, &tree.seq)?;
                db.write_compressed_rows(rows)?;
            }
        }
        known.head = Some(super::tree_snapshot(&name_of(key), key, "unknown", Some(row)));
        Ok(known)
    }

    /// The transactions of Light that are to be read next. `None` if everything is read.
    pub fn next(&self, db: &StateDb) -> Result<Option<Next>> {
        // Up to there the trees are right, and it is known how the transactions ended.
        let newest = db.exact_slot().min(db.settled_slot()?);
        if newest == 0 {
            return Ok(None);
        }
        let progress = match self.progress(db)? {
            Some(progress) => progress,
            None => self.move_on(db, Rows::default(), |progress| (progress.from, progress.to) = (newest + 1, newest))?,
        };
        let list = |newest, limit, before: Option<&[u8; 64]>| {
            db.signatures_for_address_up_to(newest, &LIGHT_SYSTEM_PROGRAM_ID, limit, before, None)
        };
        let mut txs: Vec<AddrSigEntry> = Vec::new();
        let (mut from, mut to) = (progress.from, progress.to);
        if newest > to {
            // Those before `from` come in their turn.
            let known = to.saturating_sub(LATE_SLOTS).max(from - 1);
            to = newest;
            loop {
                let page = list(newest, NEW_AT_ONCE, txs.last().map(|tx| &tx.signature))?;
                let is_last = page.len() < NEW_AT_ONCE || page.last().is_some_and(|tx| tx.slot <= known);
                txs.extend(page.into_iter().filter(|tx| tx.slot > known));
                if is_last {
                    break;
                }
            }
        }
        let first = db.first_recorded_slot().unwrap_or(newest);
        if from > first {
            let page = list(from - 1, OLD_AT_ONCE, None)?;
            from = match page.last() {
                // Its slot may have more of them than fit on the page.
                Some(last) if page.len() == OLD_AT_ONCE => (last.slot + 1).min(from - 1),
                _ => first,
            };
            txs.extend(page);
        }
        let mut open = Vec::with_capacity(txs.len());
        for tx in txs {
            if db.compressed_row::<bool>(THROUGH, &tx.signature)?.is_none() {
                open.push(tx);
            }
        }
        Ok(((from, to) != (progress.from, progress.to) || !open.is_empty()).then_some(Next { txs: open, from, to }))
    }

    /// These transactions are read, except for those in the slots of `waiting`.
    pub fn reached(&self, db: &StateDb, next: &Next, waiting: &[u64]) -> Result<()> {
        let _one_at_a_time = self.taking.lock();
        self.move_on(db, Rows::default(), |progress| {
            let (new, old): (Vec<u64>, Vec<u64>) = waiting.iter().partition(|slot| **slot >= progress.from);
            progress.to = new.iter().min().map_or(next.to, |slot| slot - 1);
            progress.from = old.iter().max().map_or(next.from, |slot| slot + 1);
        })?;
        Ok(())
    }

    fn move_on(&self, db: &StateDb, mut rows: Rows, step: impl FnOnce(&mut Progress)) -> Result<Progress> {
        let mut progress = self.progress(db)?.unwrap_or_default();
        step(&mut progress);
        rows.put(PROGRESS, b"", &progress)?;
        db.write_compressed_rows(rows)?;
        self.light.write().progress = Some(progress.clone());
        Ok(progress)
    }

    /// Takes in what a transaction did, once. Returns whether it could be read, or `None` if that is to be seen later.
    pub fn take_in(&self, db: &StateDb, by: Transaction, seen: Seen) -> Result<Option<bool>> {
        let _one_at_a_time = self.taking.lock();
        if let Some(was_read) = db.compressed_row(THROUGH, &by.signature)? {
            return Ok(Some(was_read));
        }
        let changes = match seen {
            Seen::InBlock(changes) => Some(changes),
            Seen::Again(changes, ran_in) => match self.as_in_block(db, &by, changes, ran_in)? {
                Placed::AsInBlock(changes) => Some(changes),
                Placed::Nowhere => None,
                Placed::Later => return Ok(None),
            },
            Seen::Unread => None,
        };
        let mut rows = Rows::default();
        rows.put(THROUGH, &by.signature, &changes.is_some())?;
        let Some(changes) = changes else {
            self.move_on(db, rows, |progress| progress.unread += 1)?;
            return Ok(Some(false));
        };
        for hash in &changes.spent {
            rows.put(SPENT, hash, &by)?;
        }
        for made in &changes.made {
            rows.put(ACCOUNT, &made.hash, &Account { made: made.clone(), by })?;
            if let Some(address) = &made.contents.address {
                let newest: Option<(Transaction, Key)> = db.compressed_row(ADDRESS, address)?;
                if newest.is_none_or(|(newest, _)| (newest.slot, newest.place) <= (by.slot, by.place)) {
                    rows.put(ADDRESS, address, &(by, made.hash))?;
                }
            }
            if made.queue.is_none() && db.compressed_row::<u64>(FOLLOWED, &made.tree)?.is_none() {
                rows.put(FOLLOWED, &made.tree, &0u64)?;
            }
        }
        self.move_on(db, rows, |progress| {
            progress.read += 1;
            progress.made += changes.made.len() as u64;
            progress.spent += changes.spent.len() as u64;
            progress.newest.extend(changes.made.iter().map(|made| (by.slot, made.hash)));
            progress.newest.sort_by_key(|(slot, _)| Reverse(*slot));
            progress.newest.truncate(REMEMBERED);
        })?;
        Ok(Some(true))
    }

    /// The changes of a second run as the block made them. In the second run the new accounts got other places, but all
    /// of them moved by the same distance: nobody gets a place in between. So it looks for the distance at which their
    /// hashes stand in the tree.
    fn as_in_block(&self, db: &StateDb, by: &Transaction, changes: Changes, ran_in: u64) -> Result<Placed> {
        let mut by_tree: BTreeMap<Key, Vec<Made>> = BTreeMap::new();
        for made in changes.made {
            let of_tree = by_tree.entry(made.at()).or_default();
            of_tree.push(Made { contents: as_in_slot(made.contents, ran_in, by.slot), ..made });
        }
        let mut out = Changes { made: Vec::new(), spent: changes.spent };
        for (at, made) in by_tree {
            let account = db.read_exact(&[at])?.accounts.remove(0);
            let stand = account.row.and_then(|row| Stand::of(&row)).unwrap_or_default();
            let mut found = None;
            for leaf in &stand.newest_first {
                let Some(moved) = stand.moved(&made, leaf.wrapping_sub(made[0].leaf)) else { continue };
                // Two transactions can make the same accounts. The leaves of the other one are taken.
                let mut is_free = true;
                for made in &moved {
                    let known: Option<Account> = db.compressed_row(ACCOUNT, &made.hash)?;
                    is_free &= known.is_none_or(|known| known.by == *by);
                }
                if is_free {
                    found = Some(moved);
                    break;
                }
            }
            match found {
                Some(moved) => out.made.extend(moved),
                None if account.exact && account.slot >= by.slot => return Ok(Placed::Nowhere),
                None => return Ok(Placed::Later),
            }
        }
        Ok(Placed::AsInBlock(out))
    }

    /// What we know about the account with this hash, or about the newest one with this address.
    pub fn ask(&self, db: &StateDb, hash: Option<Key>, address: Option<Key>) -> Result<Answer> {
        let hash = match (hash, address) {
            (Some(hash), _) => hash,
            (None, Some(address)) => match db.compressed_row::<(Transaction, Key)>(ADDRESS, &address)? {
                Some((_, hash)) => hash,
                None => return Ok(Answer::Unknown),
            },
            (None, None) => return Ok(Answer::Unknown),
        };
        if let Some(by) = db.compressed_row(SPENT, &hash)? {
            return Ok(Answer::Spent(Some(by)));
        }
        let account: Option<Account> = db.compressed_row(ACCOUNT, &hash)?;
        let light = self.light.read();
        let place = match &account {
            Some(account) => Some((account.made.at(), account.made.leaf)),
            None => light.trees.iter().find_map(|(at, known)| Some((*at, *known.leaves.get(&hash)?))),
        };
        let Some((at, leaf)) = place else { return Ok(Answer::Unknown) };
        // The transaction that spent it may be one that we have not read.
        if light.trees.get(&at).is_some_and(|known| known.emptied.contains(&leaf)) {
            return Ok(Answer::Spent(None));
        }
        Ok(account.map_or(Answer::Unread { at, leaf }, |account| Answer::Here(Box::new(account))))
    }

    /// Shows that an account is in its tree, out of the tree's own account. The error is a sentence that says why it
    /// cannot be shown.
    pub fn prove(&self, db: &StateDb, hash: &Key, at: &Key, leaf: u32) -> Result<Result<Proof, String>> {
        let account = db.read_exact(&[*at])?.accounts.remove(0);
        let Some(row) = account.row else {
            return Ok(Err(format!("The account {} of its tree is not known at the moment.", encode_pubkey(at))));
        };
        let proof = |tree, how| Ok(Ok(Proof { slot: account.slot, hash: *hash, leaf, tree, how }));
        if let Some(queue) = Queue::of(&row.owner, &row.data) {
            return match queue.leaf(leaf) {
                Some((stands, place)) if stands == *hash => proof(queue.tree, How::InQueue { queue: *at, at: place }),
                Some((EMPTY, _)) => Ok(Err(SPENT_SINCE.to_string())),
                _ => Ok(Err(format!(
                    "This account has left the queue {}. The account of its tree {} has nothing but roots, so the way \
                     from a leaf to a root cannot be read from the chain.",
                    encode_pubkey(at),
                    encode_pubkey(&queue.tree),
                ))),
            };
        }
        let Some(tree) = Tree::of(&row.owner, &row.data) else {
            return Ok(Err(format!("The account {} cannot be read as a tree of Light.", encode_pubkey(at))));
        };
        if tree.changes().find(|change| change.leaf == leaf).is_some_and(|change| change.hash() == Some(EMPTY)) {
            return Ok(Err(SPENT_SINCE.to_string()));
        }
        // A broken row counts as one that is not there.
        let kept = |level: usize, place| db.compressed_row(NODE, &node_key(at, level as u8, place)).ok().flatten();
        let nodes = match tree.way(leaf, kept) {
            Ok(nodes) => nodes,
            Err(level) => {
                return Ok(Err(format!(
                    "The way from this account to the root is not whole here: the node beside it {level} levels above \
                     the leaves has not changed since our node follows the tree."
                )));
            }
        };
        if climb(hash, leaf, &nodes) != Some(tree.root) {
            return Ok(Err("The way from this account does not lead to the root that its tree has now. Either it was \
                           spent, or our node has missed a change of the tree."
                .to_string()));
        }
        proof(*at, How::Way { nodes, root: tree.root, seq: tree.seq })
    }

    /// The trees as they were when they were looked at last.
    pub(super) fn known_trees(&self) -> BTreeMap<Key, TreeRootSnapshot> {
        let light = self.light.read();
        light.trees.iter().filter_map(|(key, known)| Some((*key, known.head.clone()?))).collect()
    }

    /// What the status says about the accounts.
    pub(super) fn accounts_json(&self, db: &StateDb) -> Result<Option<Value>> {
        let Some(progress) = self.read_slots(db)? else { return Ok(None) };
        let mut newest = Vec::new();
        for (_, hash) in &progress.newest {
            if newest.len() == NAMED {
                break;
            }
            if let Answer::Here(account) = self.ask(db, Some(*hash), None)? {
                newest.push(json!({
                    "hash": encode_pubkey(hash),
                    "address": account.made.contents.address.map(|address| encode_pubkey(&address)),
                    "owner": encode_pubkey(&account.made.contents.owner),
                    "tree": encode_pubkey(&account.made.tree),
                    "leafIndex": account.made.leaf,
                    "slot": account.by.slot,
                    "signature": encode_signature(&account.by.signature),
                }));
            }
        }
        Ok(Some(json!({
            "readable": true,
            "sinceSlot": progress.from,
            "upToSlot": progress.to,
            "transactionsRead": progress.read,
            "transactionsNotRead": progress.unread,
            "made": progress.made,
            "spent": progress.spent,
            "newest": newest,
        })))
    }
}

/// Which hash stands in which leaf of a tree or a queue.
#[derive(Default)]
struct Stand {
    newest_first: Vec<u32>,
    /// With the number of the change, where a tree takes each leaf at once.
    leaves: HashMap<u32, (Key, Option<u64>)>,
}

impl Stand {
    fn of(row: &StoredAccount) -> Option<Self> {
        let all: Vec<(u32, Key, Option<u64>)> = if let Some(queue) = Queue::of(&row.owner, &row.data) {
            queue.leaves().take(LEAVES_LOOKED_AT).map(|(leaf, hash)| (leaf, hash, None)).collect()
        } else {
            // What a leaf held before it was emptied still stands in the change that made it.
            let changes = Tree::of(&row.owner, &row.data)?;
            let new = changes.changes().filter_map(|change| Some((change.leaf, change.hash()?, Some(change.seq))));
            new.filter(|(_, hash, _)| *hash != EMPTY).collect()
        };
        let newest_first = all.iter().map(|(leaf, ..)| *leaf).collect();
        Some(Self { newest_first, leaves: all.into_iter().map(|(leaf, hash, seq)| (leaf, (hash, seq))).collect() })
    }

    /// The accounts of a transaction, all of them so many places further, if their hashes stand there. A leaf of a queue
    /// can be empty again by now, but not every one.
    fn moved(&self, made: &[Made], by: u32) -> Option<Vec<Made>> {
        let mut is_seen = false;
        let mut out = Vec::with_capacity(made.len());
        for made in made {
            let leaf = made.leaf.wrapping_add(by);
            let (stands, seq) = *self.leaves.get(&leaf)?;
            let hash = Leaves::new(&made.contents, &made.tree, made.queue.is_some()).at(leaf)?;
            if stands != hash && stands != EMPTY {
                return None;
            }
            is_seen |= stands == hash;
            out.push(Made { hash, leaf, seq, ..made.clone() });
        }
        is_seen.then_some(out)
    }
}

impl Account {
    /// With the names that Light's own clients know, and the transaction that made it.
    pub fn to_json(&self) -> Value {
        let (made, contents) = (&self.made, &self.made.contents);
        json!({
            "hash": encode_pubkey(&made.hash),
            "address": contents.address.map(|address| encode_pubkey(&address)),
            "owner": encode_pubkey(&contents.owner),
            "lamports": contents.lamports,
            "data": contents.data.as_ref().map(|data| json!({
                "discriminator": u64::from_le_bytes(data.discriminator),
                // JavaScript cannot hold every number of this size.
                "discriminatorHex": encode_hex(&data.discriminator),
                "data": STANDARD.encode(&data.bytes),
                "dataHash": encode_pubkey(&data.hash),
            })),
            "tree": encode_pubkey(&made.tree),
            "queue": made.queue.map(|queue| encode_pubkey(&queue)),
            "leafIndex": made.leaf,
            "seq": made.seq,
            "slotCreated": self.by.slot,
            "signature": encode_signature(&self.by.signature),
        })
    }
}

/// The name of a tree: the one it had here from the beginning, or the first letters of its address.
fn name_of(key: &Key) -> String {
    match CANONICAL_TREES.iter().find(|(_, tree, _)| tree == key) {
        Some((name, ..)) => (*name).to_string(),
        None => encode_pubkey(key).chars().take(4).collect(),
    }
}

/// The row of a node, with the beginning of the address of its tree.
fn node_key(tree: &Key, level: u8, place: u32) -> [u8; 13] {
    let mut key = [0; 13];
    key[..8].copy_from_slice(&tree[..8]);
    key[8] = level;
    key[9..].copy_from_slice(&place.to_be_bytes());
    key
}

#[cfg(test)]
pub(crate) mod tests {
    use super::super::hash::Contents;
    use super::super::sample::{self, account, key, queue_data, transaction, Grown, Sample};
    use super::*;
    use crate::rpc::exact::tests::{block, snapshot};
    use crate::types::{StoredBlock, StoredTx};

    const TREE: Key = [0x77; 32];

    fn state(slot: u64, accounts: &[(Key, StoredAccount)]) -> (StateDb, tempfile::TempDir) {
        let dir = tempfile::tempdir().unwrap();
        let db = StateDb::open(dir.path(), 32).unwrap();
        snapshot(&db, slot, accounts);
        (db, dir)
    }

    fn by(sample: &Sample) -> Transaction {
        Transaction { slot: sample.tx.slot, place: sample.tx.tx_index, signature: sample.tx.signature }
    }

    fn again(sample: &Sample) -> Seen {
        let (changes, ran_in) = sample.changes();
        Seen::Again(changes, ran_in)
    }

    fn here(zk: &ZkWatcher, db: &StateDb, hash: Key) -> Account {
        match zk.ask(db, Some(hash), None).unwrap() {
            Answer::Here(account) => *account,
            other => panic!("{other:?}"),
        }
    }

    /// The nodes that our node had kept before the changes that the sample of the tree has.
    pub(crate) fn keep_older_nodes(db: &StateDb) {
        let (tree, mut rows) = (sample::tree().0, Rows::default());
        for ((level, place), node) in sample::older_nodes() {
            rows.put(NODE, &node_key(&tree, level as u8, place), &node).unwrap();
        }
        db.write_compressed_rows(rows).unwrap();
    }

    /// An account at this place of the tree.
    fn made(leaf: u32, amount: u64) -> Made {
        let contents = Contents { owner: [3; 32], lamports: amount, address: None, data: None };
        let hash = Leaves::new(&contents, &TREE, false).at(leaf).unwrap();
        Made { contents, hash, leaf, tree: TREE, queue: None, seq: Some(1) }
    }

    fn new(made: Made) -> Changes {
        Changes { made: vec![made], spent: Vec::new() }
    }

    fn number(slot: u64) -> Transaction {
        Transaction { slot, place: 0, signature: [slot as u8; 64] }
    }

    #[test]
    fn a_transfer_is_known_and_leads_to_the_root_on_the_chain() {
        let (transfer, (at, tree)) = (transaction("transfer"), sample::tree());
        let (db, _dir) = state(487_873_600, &[(at, tree)]);
        let (zk, by) = (ZkWatcher::new(), by(&transfer));
        assert_eq!(zk.take_in(&db, by, again(&transfer)).unwrap(), Some(true));

        // Its two accounts stand where the block has put them, not where the second run did.
        let accounts = [
            (key("3qmnvrTu6Wd4RvP22fgvG2JEg6VA9YoNYvxYmDvY1BNB"), 60_124_244, 60_405_187),
            (key("UpRCudFRAJiJ8sT8UMcoTa8Bk63gsbrxd1JEvL53qjP"), 60_124_245, 60_405_188),
        ];
        for (hash, leaf, seq) in accounts {
            let account = here(&zk, &db, hash);
            assert_eq!((account.made.leaf, account.made.seq, account.by), (leaf, Some(seq), by));
            assert_eq!(account.to_json()["slotCreated"], 487_868_620u64);
            // One node beside its way is older than all changes that this account of the tree has.
            let why = zk.prove(&db, &hash, &at, leaf).unwrap().unwrap_err();
            assert!(why.contains("the node beside it 2 levels above the leaves"), "{why}");
        }
        keep_older_nodes(&db);
        for (hash, leaf, _) in accounts {
            let proof = zk.prove(&db, &hash, &at, leaf).unwrap().unwrap();
            let How::Way { nodes, root, seq } = &proof.how else { panic!("{proof:?}") };
            assert_eq!((encode_pubkey(root).as_str(), *seq), ("HQLkbwwPRpxa4PEQPKof15awKyVEaNCssCPTnBUaGPF", 60_405_200));
            assert_eq!((climb(&hash, leaf, nodes), proof.tree, proof.slot), (Some(*root), at, 487_873_600));
            // The way of one is none for the other.
            assert!(zk.prove(&db, &hash, &at, leaf ^ 1).unwrap().is_err());
        }

        // The account that it has spent, and those of transactions that we have not read.
        let spent = key("mUm6LhH8XxPkZc5CzSygjkM722GcJYYuHjCzD6nUpg9");
        assert_eq!(zk.ask(&db, Some(spent), None).unwrap(), Answer::Spent(Some(by)));
        let tree = sample::tree().1;
        let others = Tree::of(&tree.owner, &tree.data).unwrap();
        let hash_at = |leaf| others.changes().filter(|c| c.leaf == leaf).filter_map(|c| c.hash()).last().unwrap();
        let (unread, gone) = (hash_at(60_124_247), hash_at(60_124_246));
        assert_eq!(zk.ask(&db, Some(unread), None).unwrap(), Answer::Unknown);
        zk.look_at_trees(&db).unwrap();
        assert_eq!(zk.ask(&db, Some(unread), None).unwrap(), Answer::Unread { at, leaf: 60_124_247 });
        assert_eq!(zk.ask(&db, Some(gone), None).unwrap(), Answer::Spent(None));
        assert_eq!(zk.ask(&db, Some([7; 32]), None).unwrap(), Answer::Unknown);
        assert_eq!(zk.prove(&db, &gone, &at, 60_124_246).unwrap(), Err(SPENT_SINCE.to_string()));

        // Everything is told by the rows, also after a new start. And once is enough.
        let zk = ZkWatcher::new();
        assert_eq!(zk.take_in(&db, by, Seen::Unread).unwrap(), Some(true));
        assert_eq!(here(&zk, &db, accounts[0].0).by, by);
        let progress = zk.progress(&db).unwrap().unwrap();
        assert_eq!((progress.read, progress.unread, progress.made, progress.spent), (1, 0, 2, 1));
    }

    #[test]
    fn a_second_run_waits_for_the_tree_and_has_to_fit_it() {
        let (transfer, (at, tree)) = (transaction("transfer"), sample::tree());
        let mut before = Grown::new();
        before.put(0, [5; 32]);
        let (db, _dir) = state(487_868_000, &[(at, before.account(487_868_000, 4))]);
        let (zk, by) = (ZkWatcher::new(), by(&transfer));
        // The tree is known up to a slot before the block.
        assert_eq!(zk.take_in(&db, by, again(&transfer)).unwrap(), None);
        assert!(zk.progress(&db).unwrap().is_none());
        snapshot(&db, 487_873_600, &[(at, tree)]);

        // An amount that the block did not have stands nowhere.
        let (mut changes, ran_in) = transfer.changes();
        let data = changes.made[1].contents.data.as_mut().unwrap();
        data.hash[5] ^= 1;
        let other = Transaction { signature: [1; 64], ..by };
        assert_eq!(zk.take_in(&db, other, Seen::Again(changes, ran_in)).unwrap(), Some(false));
        assert_eq!(zk.take_in(&db, by, again(&transfer)).unwrap(), Some(true));
        let progress = zk.progress(&db).unwrap().unwrap();
        assert_eq!((progress.read, progress.unread, progress.made), (1, 1, 2));
    }

    #[test]
    fn the_same_account_twice_has_two_places() {
        let mut grown = Grown::new();
        for (leaf, hash) in [(0, made(0, 7).hash), (1, [4; 32]), (2, made(2, 7).hash)] {
            grown.put(leaf, hash);
        }
        let (db, _dir) = state(100, &[(TREE, grown.account(90, 8))]);
        let zk = ZkWatcher::new();
        // Two transactions made the same, and a second run of each gets the next free place. The newer one is read
        // first and has the newer place. For a third there is none.
        for (by, is_read) in [(80, true), (70, true), (60, false)] {
            let seen = Seen::Again(new(made(3, 7)), 99);
            assert_eq!(zk.take_in(&db, number(by), seen).unwrap(), Some(is_read), "{by}");
        }
        assert_eq!(here(&zk, &db, made(2, 7).hash).by.slot, 80);
        assert_eq!(here(&zk, &db, made(0, 7).hash).by.slot, 70);
    }

    #[test]
    fn a_way_is_known_when_the_tree_has_forgotten_it() {
        let hash = made(1, 7).hash;
        let mut grown = Grown::new();
        grown.put(0, [4; 32]);
        grown.put(1, hash);
        let (db, _dir) = state(100, &[(TREE, grown.account(100, 4))]);
        let (followed, late) = (ZkWatcher::new(), ZkWatcher::new());
        assert_eq!(followed.take_in(&db, number(99), Seen::InBlock(new(made(1, 7)))).unwrap(), Some(true));
        let root_of = |zk: &ZkWatcher| match zk.prove(&db, &hash, &TREE, 1).unwrap() {
            Ok(Proof { how: How::Way { nodes, root, .. }, .. }) => {
                assert_eq!(climb(&hash, 1, &nodes), Some(root));
                Ok(root)
            }
            Ok(other) => panic!("{other:?}"),
            Err(why) => Err(why),
        };
        assert_eq!(root_of(&followed), Ok(grown.root));
        // Only four changes fit in the account. Whoever looks often enough misses none.
        for slot in 101..=120 {
            grown.put(slot - 99, [9; 32]);
            snapshot(&db, slot.into(), &[(TREE, grown.account(slot.into(), 4))]);
            followed.look_at_trees(&db).unwrap();
            assert_eq!(root_of(&followed), Ok(grown.root), "{slot}");
        }
        // Ten more that nobody sees: now a node is missing, or an old one leads elsewhere. Nobody is told a wrong way.
        for slot in 121..=130 {
            grown.put(slot - 99, [8; 32]);
        }
        grown.put(0, [6; 32]);
        (0..4).for_each(|n| grown.put(40 + n, [7; 32]));
        snapshot(&db, 130, &[(TREE, grown.account(130, 4))]);
        late.look_at_trees(&db).unwrap();
        let why = root_of(&late).unwrap_err();
        assert!(why.contains("does not lead to the root"), "{why}");

        // Spent by a transaction that we have not read.
        grown.put(1, EMPTY);
        snapshot(&db, 131, &[(TREE, grown.account(131, 4))]);
        assert!(matches!(late.ask(&db, Some(hash), None).unwrap(), Answer::Here(_)));
        late.look_at_trees(&db).unwrap();
        assert_eq!(late.ask(&db, Some(hash), None).unwrap(), Answer::Spent(None));
        assert_eq!(root_of(&late), Err(SPENT_SINCE.to_string()));
    }

    #[test]
    fn an_account_in_a_queue_is_proven_by_its_place() {
        let (creation, (at, queue)) = (transaction("creation"), sample::queue());
        let (db, _dir) = state(487_872_063, &[(at, queue.clone())]);
        let (zk, by) = (ZkWatcher::new(), by(&creation));
        assert_eq!(zk.take_in(&db, by, again(&creation)).unwrap(), Some(true));
        let address = key("14QcGm3yqXFPTd6zvEBSdWFeckxArwfwY6gBgRknxEa1");
        let Answer::Here(account) = zk.ask(&db, None, Some(address)).unwrap() else { panic!() };
        let hash = key("3qngVHVPyieAkdd6nqZJDDpuJdmw1CKogrbt4A7gUxjR");
        assert_eq!((account.made.hash, account.made.leaf, account.made.at()), (hash, 961_456, at));
        let json = account.to_json();
        assert_eq!((json["address"].as_str(), json["seq"].as_u64()), (Some(encode_pubkey(&address).as_str()), None));
        assert_eq!(json["queue"], encode_pubkey(&at));
        assert_eq!(json["data"]["discriminatorHex"], "d317f49685d12455");

        let proof = zk.prove(&db, &hash, &at, 961_456).unwrap().unwrap();
        let How::InQueue { queue: named, at: place } = proof.how else { panic!("{proof:?}") };
        assert_eq!((named, &queue.data[place..place + 32]), (at, &hash[..]));
        assert_eq!(encode_pubkey(&proof.tree), "bmt5yU97jC88YXTuSukYHa8Z5Bi2ZDUtmzfkDTA2mG2");

        // It was spent: Light empties its place in the queue.
        let mut data = queue.data.clone();
        data[place..place + 32].fill(0);
        let slot = 487_872_100;
        snapshot(&db, slot, &[(at, sample::account(ACCOUNT_COMPRESSION_PROGRAM_ID, slot, data))]);
        assert_eq!(zk.prove(&db, &hash, &at, 961_456).unwrap(), Err(SPENT_SINCE.to_string()));
        zk.look_at_trees(&db).unwrap();
        assert_eq!(zk.ask(&db, Some(hash), None).unwrap(), Answer::Spent(None));

        // Newer batches have taken its place.
        let data = queue_data(&proof.tree, 1_000_000, &[[1; 32]; 12]);
        let slot = 487_872_200;
        snapshot(&db, slot, &[(at, sample::account(ACCOUNT_COMPRESSION_PROGRAM_ID, slot, data))]);
        let why = zk.prove(&db, &hash, &at, 961_456).unwrap().unwrap_err();
        assert!(why.contains("has left the queue") && why.contains("nothing but roots"), "{why}");
    }

    #[test]
    fn the_newest_account_with_an_address_is_told() {
        let (db, _dir) = state(100, &[]);
        let zk = ZkWatcher::new();
        let with_address = |leaf| {
            let mut made = made(leaf, 7);
            made.contents.address = Some([2; 32]);
            made.hash = Leaves::new(&made.contents, &TREE, false).at(leaf).unwrap();
            made
        };
        // The older transactions are read after the newer ones.
        let hash = with_address(6).hash;
        for (slot, made, spent) in [(50, with_address(6), vec![with_address(5).hash]), (40, with_address(5), Vec::new())] {
            let seen = Seen::InBlock(Changes { made: vec![made], spent });
            assert_eq!(zk.take_in(&db, number(slot), seen).unwrap(), Some(true));
            assert!(matches!(zk.ask(&db, None, Some([2; 32])).unwrap(), Answer::Here(account) if account.made.hash == hash));
        }
        assert_eq!(zk.ask(&db, Some(with_address(5).hash), None).unwrap(), Answer::Spent(Some(number(50))));
        assert_eq!(zk.ask(&db, None, Some([1; 32])).unwrap(), Answer::Unknown);
    }

    /// Records a block with this many transactions of Light.
    fn block_of_light(db: &StateDb, slot: u64, count: u32) {
        let signature = |n: u32| {
            let mut signature = [n as u8; 64];
            signature[..8].copy_from_slice(&slot.to_le_bytes());
            signature
        };
        let tx = |n| StoredTx {
            signature: signature(n),
            slot,
            tx_index: n,
            block_time: 1_798_000_000,
            fee: 5_000,
            err: None,
            signers: vec![[1; 32]],
            writable: Vec::new(),
            programs: vec![LIGHT_SYSTEM_PROGRAM_ID],
            raw: vec![1, 2, 3],
            exec_verified: true,
        };
        let txs: Vec<StoredTx> = (0..count).map(tx).collect();
        let block = StoredBlock {
            slot,
            blockhash: encode_pubkey(&crate::proof::sha256(&slot.to_le_bytes())),
            parent_slot: slot - 1,
            block_time: 1_798_000_000,
            tx_count: count,
            signatures: txs.iter().map(|tx| encode_signature(&tx.signature)).collect(),
        };
        db.put_block_and_txs(&block, &txs).unwrap();
    }

    #[test]
    fn the_new_transactions_come_first_and_then_the_older_ones() {
        let (db, _dir) = state(0, &[]);
        let zk = ZkWatcher::new();
        assert!(zk.next(&db).unwrap().is_none(), "nothing is recorded");
        (100..110).for_each(|slot| block_of_light(&db, slot, 1));
        snapshot(&db, 109, &[]);
        assert!(zk.read_slots(&db).unwrap().is_none());
        let slots = |next: &Next| next.txs.iter().map(|tx| tx.slot).collect::<Vec<_>>();
        let read = |next: &Next, but: &[u64]| {
            for tx in next.txs.iter().filter(|tx| !but.contains(&tx.slot)) {
                assert_eq!(zk.take_in(&db, tx.into(), Seen::InBlock(Changes::default())).unwrap(), Some(true));
            }
            zk.reached(&db, next, but).unwrap();
            let progress = zk.read_slots(&db).unwrap();
            progress.map(|progress| (progress.from, progress.to))
        };

        // Four of the older ones at a time. The slot of the last one may have more.
        let next = zk.next(&db).unwrap().unwrap();
        assert_eq!(slots(&next), [109, 108, 107, 106]);
        assert!(zk.read_slots(&db).unwrap().is_none(), "nothing is read yet");
        assert_eq!(read(&next, &[]), Some((107, 109)));
        // Three new blocks, of which one has more than a page of them.
        for (slot, count) in [(110, 1), (111, 5), (112, 1)] {
            block_of_light(&db, slot, count);
        }
        snapshot(&db, 112, &[([8; 32], account([9; 32], 112, Vec::new()))]);
        let next = zk.next(&db).unwrap().unwrap();
        assert_eq!(slots(&next), [112, 111, 111, 111, 111, 111, 110, 105, 104, 103]);
        // One new and one old one have to wait: it is not said that they are read.
        assert_eq!(read(&next, &[111, 104]), Some((105, 110)));
        let next = zk.next(&db).unwrap().unwrap();
        assert_eq!(slots(&next), [111, 111, 111, 111, 111, 104, 102, 101]);
        assert_eq!(read(&next, &[]), Some((102, 112)));
        let next = zk.next(&db).unwrap().unwrap();
        assert_eq!(slots(&next), [100]);
        assert_eq!(read(&next, &[]), Some((100, 112)));
        assert!(zk.next(&db).unwrap().is_none(), "everything is read");
        assert_eq!(zk.progress(&db).unwrap().unwrap().read, 17);

        // A block whose results nobody knows yet is not read, and neither is one behind the exact slot.
        block(&db, 113, 112, &[LIGHT_SYSTEM_PROGRAM_ID]);
        assert!(zk.next(&db).unwrap().is_none());
    }

    #[test]
    fn the_status_names_the_newest_accounts_that_are_there() {
        let (db, _dir) = state(100, &[]);
        let zk = ZkWatcher::new();
        assert_eq!(zk.status_json(&db)["compressedAccounts"]["readable"], false);
        for slot in 1..=20u32 {
            let spent = if slot == 20 { vec![made(19, 7).hash] } else { Vec::new() };
            let seen = Seen::InBlock(Changes { made: vec![made(slot, 7)], spent });
            zk.take_in(&db, number(slot.into()), seen).unwrap();
        }
        zk.reached(&db, &Next { txs: Vec::new(), from: 1, to: 100 }, &[]).unwrap();
        let status = zk.status_json(&db);
        let accounts = &status["compressedAccounts"];
        assert_eq!((accounts["readable"].as_bool(), accounts["sinceSlot"].as_u64()), (Some(true), Some(1)));
        assert_eq!((accounts["made"].as_u64(), accounts["spent"].as_u64()), (Some(20), Some(1)));
        let slots: Vec<u64> = accounts["newest"].as_array().unwrap().iter().map(|a| a["slot"].as_u64().unwrap()).collect();
        assert_eq!(slots, [20, 18, 17, 16, 15, 14, 13, 12]);
        assert_eq!(accounts["newest"][0]["hash"], encode_pubkey(&made(20, 7).hash));
    }

    #[test]
    fn every_tree_and_queue_is_found_once_it_changes() {
        let mut grown = Grown::new();
        grown.put(0, [4; 32]);
        let not_a_tree = account(ACCOUNT_COMPRESSION_PROGRAM_ID, 90, vec![9; 64]);
        let mut of_somebody_else = grown.account(90, 4);
        of_somebody_else.data[8] ^= 1;
        let accounts = [(TREE, grown.account(90, 4)), ([0x55; 32], not_a_tree), ([0x66; 32], of_somebody_else)];
        let (db, _dir) = state(5_000, &accounts);
        let zk = ZkWatcher::new();
        zk.look_at_trees(&db).unwrap();
        let trees = zk.known_trees();
        assert_eq!(trees.keys().collect::<Vec<_>>(), [&TREE]);
        assert_eq!(trees[&TREE].onchain_root, Some(encode_pubkey(&grown.root)));

        let (queue_key, queue) = sample::queue();
        grown.put(1, [5; 32]);
        let queue = StoredAccount { slot: 5_003, ..queue };
        snapshot(&db, 5_004, &[(TREE, grown.account(5_002, 4)), (queue_key, queue)]);
        zk.look_at_trees(&db).unwrap();
        assert_eq!(zk.known_trees()[&TREE].onchain_root, Some(encode_pubkey(&grown.root)));
        let status = zk.status_json(&db);
        let named = status["trees"].as_array().unwrap().iter().filter(|tree| tree["tree"] == encode_pubkey(&TREE));
        assert_eq!(named.count(), 1);
        let hash = key("3qngVHVPyieAkdd6nqZJDDpuJdmw1CKogrbt4A7gUxjR");
        assert_eq!(zk.ask(&db, Some(hash), None).unwrap(), Answer::Unread { at: queue_key, leaf: 961_456 });
    }
}
