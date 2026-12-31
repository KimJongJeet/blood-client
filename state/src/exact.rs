//! What the state knows to be exactly right, and at which slot.
//!
//! Account values come from Solana's snapshots only: one full snapshot (slot F) and, again and again, the
//! newest incremental one, here called a layer. A layer (B, S] has the value at S of the accounts that were
//! written after its base B. What it says about an account that it does not list is just as important:
//!
//!     Not listed in the layer (B, S]  =>  the value at S is the value at B.
//!
//! Mostly the account was not written. But a validator also leaves out what was opened after B and closed
//! again before S: there was no such account at B, and there is none at S. An account that existed at B and
//! was closed is listed with 0 lamports.
//!
//! The other way round it does not hold: a listed account was not always written after B. Some validators also list
//! accounts that are as they were at B, and the layer of the next validator is rightly silent about those. On mainnet
//! that were 760 nonce accounts, which were called closed at every second layer.
//!
//! * X, the exact slot: the slot of the newest layer. Every known value is right at X.
//! * touched: a recorded block after X could have written the account. Its value is right at X, not later.
//! * C, the contiguous slot: the recorded blocks connect parent by parent from X up to C, and of every one of
//!   them all touched accounts are known. What is not touched still has its value at C.
//!
//! The number in the name of an account file (`accounts/<label>.<id>`) is not the slot of the change: some
//! validators make it up. It only orders the versions of an account inside one archive (the highest wins).
//! Between archives the later archive is right, whatever the labels say. So a row that comes from a layer is
//! stored with the slot of the layer.
//!
//! What follows for the step from X to the next layer (B, S], for an account that is not listed in it:
//!
//! 1. B = X. We know the value at B, so it is exact at S. The peers offer such a layer for each new full
//!    snapshot: the last one on the old base ends exactly where the new base begins (the "link").
//! 2. B = base of the layer before. What that layer listed is closed now if it was opened after B, see below, and
//!    in doubt if we do not know that. Everything else has not changed since B.
//! 3. The recorded blocks connect from X up to S and all their touched accounts are known ("told"). Then
//!    only those can have changed: nobody can close an account without naming it. If B < X, such an account is
//!    closed if it was opened after B, unchanged if it was there at B already, and in doubt if we cannot tell. It
//!    was there at B if it had the same value at the end of two layers before B and still has it at X. If B > X, it
//!    is in doubt if a block up to B has touched it. The last layer with the base B can tell, even if others with
//!    other bases came after it: what it has not listed was there at B if we knew that it was there when that layer
//!    ended.
//! 4. Neither, but the base of the layer before < B < X. As in 2, only what that layer listed can be closed
//!    now, and it is judged as in 3.
//! 5. Otherwise the layer starts over: exact is what it lists, and nothing else. Only when nothing better is
//!    to be had.
//!
//! An account was opened after B if it was not there at an exact slot X1 >= B and a later layer has listed it. We
//! remember X1 for each of them (`opened`). Only those are ever closed by the silence of a layer.
//!
//! What a layer lists for the first time on its base, and just as it was at that base, is taken out of it: this
//! layer has nothing to say about it, and the silence of the next one must not mean anything.
//!
//! An account in doubt goes into `lost` with the slot at which its value was right for the last time. It
//! stays there until a layer lists it, or until rule 3 can settle it with the base of a later layer. If that
//! takes too long, the full snapshot of slot B is read for it: it has the value at B, and so the one at S.
//!
//! If the process ends while the rows of a layer (B1, S1] are written, some rows are newer than X. For those the
//! value at X is gone, but the one at S1 is known. What the next layer (B, S] does not list of them is closed if it
//! was opened after B, unchanged if no recorded block has touched it since S1, and in doubt since S1 otherwise.
//!
//! A row that comes only from the full snapshot F is exact if a layer with base F has been applied and all
//! later ones have followed without starting over. With a lower base it would not do: an account that was
//! opened between that base and F and closed since is still in the full snapshot, and the layer is silent.
//! A new full snapshot goes into empty column families: an old row that it does not have is closed.

use crate::appendvec::{rent_epoch, scan_appendvec};
use crate::db::lists::{Doubts, NewRows};
use crate::types::StoredAccount;
use anyhow::{bail, Result};
use arc_swap::ArcSwap;
use parking_lot::{Mutex, RwLock};
use rand::RngCore;
use serde::Serialize;
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet, VecDeque};
use std::hash::{BuildHasher, Hasher};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Instant;

pub type Key = [u8; 32];

const TOUCH_SHARDS: usize = 64;
/// Marks per shard. If a shard is full, every account counts as touched until a layer has come.
const TOUCH_SHARD_MAX: usize = 262_144;
/// The newest blocks may come in any order. Only behind this many slots a missing block is a hole.
pub const TIP_SLOTS: u64 = 8;
/// A fork that was dropped never gets this long.
const FORK_BLOCKS: usize = 32;
/// Mainnet has no shorter first epochs.
pub const SLOTS_PER_EPOCH: u64 = 432_000;
/// Stake rewards are paid out over the first blocks of an epoch, 4,096 accounts each.
const REWARD_SLOTS: u64 = 4_096;
/// So many applied layers are remembered.
const MAX_STEPS: usize = 4_096;
/// An account can be closed and opened again as it was, time and again. One that had the same value at the end of so many
/// layers up to a slot counts as being there all the time.
const LAYERS_TO_STAY: usize = 2;
/// First bytes of the 32 byte head of a touch row.
const TOUCH_MAGIC: &[u8; 4] = b"TCH1";
const MAX_UNREADABLE: usize = 1_000;
/// Length of the key of a touch row in `dirty_slots`: slot, start of the blockhash, b'T'.
pub const TOUCH_KEY_LEN: usize = 17;

/// Accounts that the runtime writes in every slot without a transaction. The last one is its clock in nanoseconds.
pub const EVERY_SLOT_SYSVARS: [Key; 5] = [
    crate::types::decode_base58_32("SysvarC1ock11111111111111111111111111111111"),
    crate::types::decode_base58_32("SysvarS1otHashes111111111111111111111111111"),
    crate::types::decode_base58_32("SysvarS1otHistory11111111111111111111111111"),
    crate::types::decode_base58_32("SysvarRecentB1ockHashes11111111111111111111"),
    crate::types::decode_base58_32("GaGQ2vyb3xuUwjKiq9tQQWoqhzWYh7LbiLXvqG2sUzzG"),
];

/// The runtime writes accounts of these owners at the start of an epoch without a transaction: stake
/// rewards, sysvars, new features and builtin programs.
const EPOCH_START_OWNERS: [Key; 4] = [
    crate::types::decode_base58_32("Stake11111111111111111111111111111111111111"),
    crate::types::decode_base58_32("Sysvar1111111111111111111111111111111111111"),
    crate::types::decode_base58_32("Feature111111111111111111111111111111111111"),
    crate::types::decode_base58_32("NativeLoader1111111111111111111111111111111"),
];

/// Accounts that the runtime writes without a transaction because of this vote account: the account itself,
/// the validator that is paid the fees of its blocks, and the collectors that newer vote accounts name.
pub fn runtime_written(vote_account: &Key, data: &[u8]) -> Vec<Key> {
    let mut out = vec![*vote_account];
    let version = data.get(0..4).map(|v| u32::from_le_bytes(v.try_into().unwrap()));
    // Version 4: node, withdrawer, collector of the inflation rewards, collector of the block fees.
    let fields: &[usize] = if version == Some(3) { &[4, 68, 100] } else { &[4] };
    for &at in fields {
        if let Some(key) = data.get(at..at + 32) {
            out.push(key.try_into().unwrap());
        }
    }
    out
}

/// Those of `runtime_written` who are paid in each block of the validator: he himself, and the collector of the block fees.
/// The collector of the inflation rewards, which is the vote account itself if it names no other, only gets something in the
/// first block of an epoch.
pub fn paid_for_blocks(written: &[Key]) -> impl Iterator<Item = Key> + '_ {
    written.get(1).into_iter().chain(written.get(3)).copied()
}

/// Hasher for public keys and account values: folded multiplication with a random seed per process.
#[derive(Clone, Copy)]
pub struct KeyState {
    a: u64,
    b: u64,
}

impl Default for KeyState {
    fn default() -> Self {
        let mut rng = rand::rngs::OsRng;
        Self {
            a: rng.next_u64() | 1,
            b: rng.next_u64() | 1,
        }
    }
}

impl BuildHasher for KeyState {
    type Hasher = KeyHasher;
    fn build_hasher(&self) -> KeyHasher {
        KeyHasher {
            a: self.a,
            b: self.b,
            sum: self.a ^ self.b.rotate_left(32),
        }
    }
}

pub struct KeyHasher {
    a: u64,
    b: u64,
    sum: u64,
}

impl KeyHasher {
    #[inline]
    fn mix(&mut self, x: u64, y: u64) {
        let product = u128::from(x ^ self.a) * u128::from(y ^ self.b ^ self.sum);
        self.sum = (product as u64) ^ ((product >> 64) as u64);
    }
}

impl Hasher for KeyHasher {
    fn write(&mut self, bytes: &[u8]) {
        let mut parts = bytes.chunks_exact(16);
        for part in &mut parts {
            self.mix(
                u64::from_le_bytes(part[0..8].try_into().unwrap()),
                u64::from_le_bytes(part[8..16].try_into().unwrap()),
            );
        }
        let rest = parts.remainder();
        if !rest.is_empty() {
            let mut last = [0u8; 16];
            last[..rest.len()].copy_from_slice(rest);
            self.mix(
                u64::from_le_bytes(last[0..8].try_into().unwrap()),
                u64::from_le_bytes(last[8..16].try_into().unwrap()),
            );
        }
    }

    fn write_u64(&mut self, n: u64) {
        self.mix(n, 0x9e37_79b9_7f4a_7c15);
    }

    fn write_usize(&mut self, n: usize) {
        self.write_u64(n as u64);
    }

    fn finish(&self) -> u64 {
        self.sum
    }
}

pub type KeyMap<V> = HashMap<Key, V, KeyState>;

/// One account version as it lies in a layer.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct LayerAccount<'a> {
    pub lamports: u64,
    pub owner: Key,
    pub executable: bool,
    pub rent_epoch: u64,
    pub data: &'a [u8],
}

#[derive(Clone, Copy)]
struct Place {
    file: u32,
    at: u32,
}

/// Stands for an account that the layer does not list, but whose silence says that it is closed.
const CLOSED: Place = Place {
    file: u32::MAX,
    at: 0,
};

/// An unpacked incremental snapshot: each account that was written in (base, slot], with its value at `slot`.
pub struct Layer {
    pub base: u64,
    pub slot: u64,
    files: Vec<(u64, Vec<u8>)>,
    index: KeyMap<Place>,
    records: u64,
}

impl Layer {
    pub fn new(base: u64, slot: u64) -> Self {
        Self {
            base,
            slot,
            files: Vec::new(),
            index: KeyMap::default(),
            records: 0,
        }
    }

    /// Takes one account file in. Inside an archive the highest label wins, in one file the last record.
    pub fn add_file(&mut self, label: u64, body: Vec<u8>) -> Result<()> {
        if body.len() > u32::MAX as usize || self.files.len() >= u32::MAX as usize {
            bail!("account file {label} is too large ({} bytes)", body.len());
        }
        let file = self.files.len() as u32;
        let (files, index) = (&self.files, &mut self.index);
        let report = scan_appendvec(&body, |at, head, _data| {
            let place = Place {
                file,
                at: at as u32,
            };
            index
                .entry(head.pubkey)
                .and_modify(|old| {
                    if old.file == file || files[old.file as usize].0 <= label {
                        *old = place;
                    }
                })
                .or_insert(place);
        });
        if report.stopped_at_invalid_record {
            bail!(
                "account file {label} has a broken record at byte {}",
                report.bytes_consumed
            );
        }
        self.records += report.accounts_parsed;
        self.files.push((label, body));
        Ok(())
    }

    pub fn len(&self) -> usize {
        self.index.len()
    }

    /// All account versions in the archive, older ones included.
    pub fn records(&self) -> u64 {
        self.records
    }

    pub fn bytes(&self) -> u64 {
        self.files.iter().map(|(_, body)| body.len() as u64).sum()
    }

    pub fn contains(&self, key: &Key) -> bool {
        self.index.contains_key(key)
    }

    /// From now on the layer lists `key` as closed.
    pub fn close(&mut self, key: Key) {
        self.index.insert(key, CLOSED);
    }

    /// From now on the layer is silent about `key`.
    pub fn leave_out(&mut self, key: &Key) {
        self.index.remove(key);
    }

    pub fn keys(&self) -> impl Iterator<Item = &Key> {
        self.index.keys()
    }

    pub fn find(&self, key: &Key) -> Option<LayerAccount<'_>> {
        let place = self.index.get(key)?;
        Some(self.at(*place))
    }

    fn at(&self, place: Place) -> LayerAccount<'_> {
        if place.file == CLOSED.file {
            return LayerAccount {
                lamports: 0,
                owner: [0; 32],
                executable: false,
                rent_epoch: 0,
                data: &[],
            };
        }
        // `scan_appendvec` has checked that the whole record lies inside the file.
        let record = &self.files[place.file as usize].1[place.at as usize..];
        let word = |at: usize| u64::from_le_bytes(record[at..at + 8].try_into().unwrap());
        let len = word(8) as usize;
        LayerAccount {
            lamports: word(48),
            rent_epoch: rent_epoch(word(56)),
            owner: record[64..96].try_into().unwrap(),
            executable: record[96] == 1,
            data: &record[136..136 + len],
        }
    }

    /// The row of an account of this layer, with the slot of the layer. A closed account has 0 lamports.
    pub fn row(&self, key: &Key) -> Option<StoredAccount> {
        self.find(key).map(|a| StoredAccount {
            slot: self.slot,
            lamports: a.lamports,
            owner: a.owner,
            executable: a.executable,
            rent_epoch: a.rent_epoch,
            sure: true,
            stale: false,
            data: a.data.to_vec(),
        })
    }

    /// A fingerprint of each account's value, to see in the next layer what has really changed.
    pub fn prints(&self, seed: KeyState) -> KeyMap<u64> {
        use rayon::prelude::*;
        let places: Vec<(&Key, &Place)> = self.index.iter().collect();
        let prints: Vec<(Key, u64)> = places
            .into_par_iter()
            .with_min_len(4096)
            .map(|(key, place)| (*key, print_of(seed, &self.at(*place))))
            .collect();
        let mut out = KeyMap::with_capacity_and_hasher(prints.len(), KeyState::default());
        out.extend(prints);
        out
    }
}

/// The rent epoch does not count, because it depends on the validator that wrote the snapshot.
fn print_of(seed: KeyState, a: &LayerAccount<'_>) -> u64 {
    let mut h = seed.build_hasher();
    h.write_u64(a.lamports);
    h.write_u64(u64::from(a.executable) << 32 | a.data.len() as u64);
    h.write(&a.owner);
    h.write(a.data);
    h.finish().max(1)
}

/// One layer that has been applied.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Step {
    pub base: u64,
    pub slot: u64,
}

/// What has become of an account that a layer does not list.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Fate {
    Unchanged,
    Closed,
    Unclear,
}

/// What readers see at one moment. A new layer becomes visible in one step, by exchanging the view.
#[derive(Clone, Default)]
pub struct View {
    /// X. 0 as long as no snapshot has been applied completely.
    pub slot: u64,
    /// Slot of the first layer since the last fresh start. A stored row with this slot or a higher one was
    /// written by a layer, a row with a lower one comes from the full snapshot.
    pub first: u64,
    /// Slot of the full snapshot that is completely in, 0 if none is.
    pub full: u64,
    /// The layers since the last fresh start, the oldest first. The full snapshot counts as one.
    pub steps: Arc<Vec<Step>>,
    /// Accounts in doubt, with the slot at which the stored value was right for the last time (0: never).
    pub lost: Arc<HashMap<Key, u64>>,
    /// What these accounts could be, for the lists.
    pub doubts: Arc<Doubts>,
    /// The newest layer while its rows are being written. It is read before the stored rows.
    pub layer: Option<Arc<Layer>>,
    /// The same for the lists, see `lists.rs`.
    pub new_rows: Option<Arc<NewRows>>,
}

impl View {
    /// The full snapshot and the layers together know every account at X, except those in `lost`.
    ///
    /// After a fresh start that is over, even if a later layer has the base of the full snapshot. There can still be
    /// rows of accounts that only the layers before the fresh start have listed, also in the lists, and no layer will
    /// ever name those that have been closed.
    pub fn covers_all(&self) -> bool {
        self.first == self.full + 1 && self.fits(self.full)
    }

    /// Whether that is so with a full snapshot of this slot.
    pub fn fits(&self, full: u64) -> bool {
        full > 0 && self.steps.iter().any(|step| step.base == full)
    }

    /// Whether the value of `row`, or the absence of the account if there is none, is right at X.
    pub fn exact(&self, key: &Key, row: Option<&StoredAccount>) -> bool {
        if self.slot == 0 || self.lost.contains_key(key) {
            return false;
        }
        match row {
            // Newer than X: the rows of a layer that was not finished when the process ended.
            Some(row) if row.slot > self.slot => false,
            Some(row) if row.slot >= self.first => true,
            // From a layer before the last fresh start.
            Some(row) if row.slot > self.full => false,
            _ => self.covers_all(),
        }
    }

    /// Whether an account in doubt since this slot could have any value by now. Mostly it is unchanged or
    /// closed, because the layers do not list it. But no layer tells what was written between the end of one
    /// and a higher base of the next.
    pub fn could_be_anything(&self, since: u64) -> bool {
        since == 0 || self.steps.windows(2).any(|two| two[1].base > two[0].slot.max(since))
    }

    /// The value comes from a full snapshot that is not in completely, so a newer version may still follow.
    pub fn partial(&self, key: &Key, row: Option<&StoredAccount>) -> bool {
        row.is_some_and(|row| {
            row.slot < self.first.max(1)
                && (self.full == 0 || row.slot <= self.full)
                && !self.lost.contains_key(key)
                && !self.exact(key, Some(row))
        })
    }

    /// Whether a layer (base, slot] can follow without starting over. `told`: the recorded blocks name
    /// everything that was written from X up to its slot.
    pub fn follows(&self, base: u64, told: bool) -> bool {
        let last = self.steps.last();
        told || base == self.slot || (base < self.slot && last.is_some_and(|step| step.base <= base))
    }

    /// A silent layer tells what has become of the rows of the full snapshot if its base is not below this
    /// slot. As long as the full snapshot is not in, it will be the one of a base that we have followed.
    fn full_since(&self) -> u64 {
        if self.covers_all() {
            self.full
        } else {
            self.steps.iter().map(|step| step.base).max().unwrap_or(0)
        }
    }

    /// Whether the full snapshot is newer than this base.
    pub fn is_below_full(&self, base: u64) -> bool {
        base < self.full_since()
    }

    /// Whether we have followed layers with this base, and it is not below the full snapshot. The full
    /// snapshot itself is such a base.
    pub fn has_followed(&self, base: u64) -> bool {
        !self.is_below_full(base) && self.steps.iter().any(|step| step.base == base)
    }

    /// What has become of an account with this stored value, which was right at some slot >= `base`, if a
    /// later layer with this base does not list it. `listed_after`: the base of the layer that ended at that slot, if
    /// it has listed the account.
    pub fn fate(&self, base: u64, row: Option<&StoredAccount>, listed_after: Option<u64>) -> Fate {
        let there = row.filter(|row| row.lamports > 0);
        let Some(from_layer) = row.filter(|row| row.slot >= self.first) else {
            // No layer has listed it, so it has been unchanged since the full snapshot.
            let gone = there.is_none() && self.covers_all();
            let is_told = gone || !self.is_below_full(base);
            return if is_told { Fate::Unchanged } else { Fate::Unclear };
        };
        if there.is_none() {
            return Fate::Unchanged;
        }
        // Whatever a layer lists was written after its base.
        let listed_by = self.steps.binary_search_by_key(&from_layer.slot, |step| step.slot);
        let written_after = listed_by.map_or(0, |i| self.steps[i].base).max(listed_after.unwrap_or(0));
        if written_after >= base {
            Fate::Closed
        } else if from_layer.slot <= base
            && (listed_after.is_none() || self.layers_between(from_layer.slot, base) >= LAYERS_TO_STAY)
        {
            // It was there at the base. If it had been closed since then, it would be listed with 0 lamports.
            Fate::Unchanged
        } else {
            Fate::Unclear
        }
    }

    /// So many layers have ended from one slot to another, both included.
    fn layers_between(&self, from: u64, to: u64) -> usize {
        let before = |slot: u64| self.steps.partition_point(|step| step.slot < slot);
        before(to + 1).saturating_sub(before(from))
    }

    /// The same for an account that is exact at X, if we remember the last layer with this base: `own`. `None` if
    /// it does not tell.
    pub fn fate_after(&self, own: &LastLayer, key: &Key, row: Option<&StoredAccount>) -> Option<Fate> {
        let Some(row) = row.filter(|row| row.lamports > 0) else {
            return Some(Fate::Unchanged);
        };
        if own.of.contains_key(key) {
            // It was written after the base, so it would be listed if it were still there.
            return Some(Fate::Closed);
        }
        let doubted = own.lost.get(key);
        if row.slot <= own.slot {
            // It had this value already, and `own` did not list it either. So it is as old as the base, and it
            // would be listed if anybody had written it since. But if `own` has left it in doubt, it was perhaps
            // closed then and has been opened again as it was.
            return doubted.is_none().then_some(Fate::Unchanged);
        }
        // A layer with another base came after `own` and has changed it, or was the first one ever to list it. Both
        // say that it was written after `own`, unless that layer goes back behind the full snapshot, or nobody knew
        // the value before.
        let changed_by = self.steps.binary_search_by_key(&row.slot, |step| step.slot).ok()?;
        let was_known = doubted.is_none_or(|since| *since >= own.base);
        (was_known && !self.is_below_full(self.steps[changed_by].base)).then_some(Fate::Closed)
    }

    /// The same view with one more layer.
    pub fn with_step(&self, step: Step) -> Self {
        let mut steps = Vec::clone(&self.steps);
        if steps.len() >= MAX_STEPS {
            // The first layer of each base is needed for `fits`, the newest ones for `fate`.
            let mut bases = HashSet::new();
            let recent = steps[steps.len() - MAX_STEPS / 2].slot;
            steps.retain(|step| step.slot >= recent || bases.insert(step.base));
        }
        steps.push(step);
        Self {
            slot: step.slot,
            steps: Arc::new(steps),
            ..self.clone()
        }
    }
}

/// The accounts that one recorded block could have written.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Touches {
    pub slot: u64,
    pub parent: u64,
    /// The start of the blockhash: a slot can have two blocks.
    pub hash: [u8; 8],
    /// A transaction of the block could not be read, so it may have written anything.
    pub unreadable: bool,
    pub keys: Vec<Key>,
    /// What the block may have appended to address tables. The next blocks can use it.
    pub tables: Vec<(Key, Vec<Key>)>,
    /// Writable accounts behind address tables that we did not know: the table and the indexes.
    pub open: Vec<(Key, Vec<u8>)>,
}

impl Touches {
    /// All accounts that the block could have written are in `keys`.
    pub fn complete(&self) -> bool {
        !self.unreadable && self.open.is_empty()
    }

    pub fn row_key(&self) -> [u8; TOUCH_KEY_LEN] {
        let mut key = [b'T'; TOUCH_KEY_LEN];
        key[0..8].copy_from_slice(&self.slot.to_be_bytes());
        key[8..16].copy_from_slice(&self.hash);
        key
    }

    /// Everything stands in pieces of 32 bytes, as in the older rows of `dirty_slots`.
    pub fn encode(&self) -> Vec<u8> {
        let mut out = Vec::with_capacity(32 + self.keys.len() * 32);
        let word = |out: &mut Vec<u8>, n: usize| {
            out.extend_from_slice(&(n as u64).to_le_bytes());
            out.resize(out.len() + 24, 0);
        };
        out.extend_from_slice(TOUCH_MAGIC);
        out.extend_from_slice(&[u8::from(self.unreadable), 0, 0, 0]);
        out.extend_from_slice(&self.parent.to_le_bytes());
        out.extend_from_slice(&(self.keys.len() as u64).to_le_bytes());
        out.extend_from_slice(&(self.tables.len() as u64).to_le_bytes());
        out.extend(self.keys.iter().flatten());
        for (table, addresses) in &self.tables {
            out.extend_from_slice(table);
            word(&mut out, addresses.len());
            out.extend(addresses.iter().flatten());
        }
        for (table, indexes) in &self.open {
            out.extend_from_slice(table);
            word(&mut out, indexes.len());
            out.extend_from_slice(indexes);
            out.resize(out.len().next_multiple_of(32), 0);
        }
        out
    }

    pub fn decode(row_key: &[u8], value: &[u8]) -> Option<Self> {
        if row_key.len() != TOUCH_KEY_LEN || value.len() < 32 || &value[0..4] != TOUCH_MAGIC {
            return None;
        }
        let word = |part: &[u8]| u64::from_le_bytes(part[0..8].try_into().unwrap()) as usize;
        let mut parts = value.chunks_exact(32).map(|k| Key::try_from(k).unwrap());
        let head = parts.next()?;
        let keys: Vec<Key> = parts.by_ref().take(word(&head[16..])).collect();
        let mut tables = Vec::new();
        for _ in 0..word(&head[24..]) {
            let table = parts.next()?;
            let count = word(&parts.next()?);
            tables.push((table, parts.by_ref().take(count).collect()));
        }
        let mut open = Vec::new();
        while let Some(table) = parts.next() {
            let count = word(&parts.next()?);
            let mut indexes: Vec<u8> = parts.by_ref().take(count.div_ceil(32)).flatten().collect();
            indexes.truncate(count);
            open.push((table, indexes));
        }
        Some(Self {
            slot: u64::from_be_bytes(row_key[0..8].try_into().unwrap()),
            parent: word(&head[8..]) as u64,
            hash: row_key[8..16].try_into().unwrap(),
            unreadable: head[4] != 0,
            keys,
            tables,
            open,
        })
    }
}

#[derive(Default)]
struct Chain {
    /// X: the chain starts here.
    from: u64,
    /// slot -> (parent, all touched accounts known), for every recorded block after `from`
    blocks: BTreeMap<u64, Vec<(u64, bool)>>,
    children: HashMap<u64, Vec<(u64, bool)>>,
    /// Slots that connect to `from` through blocks whose touched accounts are all known.
    reached: BTreeSet<u64>,
}

impl Chain {
    fn add(&mut self, slot: u64, parent: u64, complete: bool) {
        if slot <= self.from || slot <= parent {
            return;
        }
        let same_slot = self.blocks.entry(slot).or_default();
        if same_slot.contains(&(parent, complete)) {
            return;
        }
        same_slot.push((parent, complete));
        self.children.entry(parent).or_default().push((slot, complete));
        if complete && (parent == self.from || self.reached.contains(&parent)) {
            self.reach(slot);
        }
    }

    fn reach(&mut self, slot: u64) {
        let mut todo = vec![slot];
        while let Some(slot) = todo.pop() {
            if !self.reached.insert(slot) {
                continue;
            }
            for &(child, complete) in self.children.get(&slot).into_iter().flatten() {
                if complete {
                    todo.push(child);
                }
            }
        }
    }

    fn restart(&mut self, from: u64) {
        let blocks = std::mem::take(&mut self.blocks);
        *self = Self {
            from,
            ..Self::default()
        };
        for (slot, versions) in blocks {
            for (parent, complete) in versions {
                self.add(slot, parent, complete);
            }
        }
    }

    fn connects(&self, slot: u64) -> bool {
        slot == self.from || self.reached.contains(&slot)
    }

    /// Whether the blocks from X up to `slot` are recorded, all their touched accounts known or not.
    fn recorded(&self, mut slot: u64) -> bool {
        while slot > self.from {
            match self.blocks.get(&slot).and_then(|v| v.iter().map(|(parent, _)| *parent).max()) {
                Some(parent) => slot = parent,
                None => return false,
            }
        }
        slot == self.from
    }

    /// The first block below the newest one that does not connect: its slot, and its parent if the block is
    /// recorded and connects itself, but with touched accounts that are not all known.
    fn hole(&self) -> Option<(u64, Option<u64>)> {
        let (&newest, _) = self.blocks.last_key_value()?;
        let mut slot = newest;
        while !self.connects(slot) {
            let Some(versions) = self.blocks.get(&slot) else {
                return Some((slot, None));
            };
            if let Some((parent, _)) = versions.iter().find(|(parent, _)| self.connects(*parent)) {
                return Some((slot, Some(*parent)));
            }
            slot = versions.iter().map(|(parent, _)| *parent).max()?;
        }
        None
    }

    /// C, see the top of this file.
    fn top(&self) -> u64 {
        let Some((&newest, _)) = self.blocks.last_key_value() else {
            return self.from;
        };
        match self.hole() {
            None => newest,
            Some((_, Some(parent))) => parent,
            Some((missing, None)) => {
                let mut below = self.reached.range(..missing).rev().copied();
                let tip = below.next().unwrap_or(self.from);
                if newest - tip <= TIP_SLOTS {
                    return tip;
                }
                // The last blocks before a hole may lie on a fork that was dropped, and blocks of the other
                // side may be missing without a trace. That can only be so for the last few.
                below.nth(FORK_BLOCKS).unwrap_or(self.from)
            }
        }
    }
}

/// For each account the newest recorded block that could have written it, and how the blocks connect.
pub struct TouchIndex {
    shards: Vec<RwLock<KeyMap<u64>>>,
    /// A shard was full, so some marks are missing.
    full: AtomicBool,
    /// What the blocks have appended to address tables: table -> (slot, address).
    tables: RwLock<HashMap<Key, Vec<(u64, Key)>>>,
    chain: Mutex<Chain>,
    contiguous: AtomicU64,
    /// Recorded blocks with accounts that we could not name yet.
    open: Mutex<Vec<Touches>>,
    /// The last ones with a transaction that could not be read.
    unreadable: Mutex<VecDeque<u64>>,
}

impl Default for TouchIndex {
    fn default() -> Self {
        Self {
            shards: (0..TOUCH_SHARDS).map(|_| RwLock::default()).collect(),
            full: AtomicBool::new(false),
            tables: RwLock::default(),
            chain: Mutex::default(),
            contiguous: AtomicU64::new(0),
            open: Mutex::default(),
            unreadable: Mutex::default(),
        }
    }
}

impl TouchIndex {
    fn shard(&self, key: &Key) -> &RwLock<KeyMap<u64>> {
        &self.shards[key[7] as usize % TOUCH_SHARDS]
    }

    /// Marks the accounts first and only then counts the block, so that whoever reads the contiguous slot
    /// before the marks never takes an account for untouched that a block up to that slot has written.
    pub fn record(&self, touches: &Touches) {
        let mut chain = self.chain.lock();
        self.mark(&touches.keys, touches.slot);
        if !touches.tables.is_empty() {
            let mut tables = self.tables.write();
            for (table, addresses) in &touches.tables {
                let known = tables.entry(*table).or_default();
                known.extend(addresses.iter().map(|address| (touches.slot, *address)));
            }
        }
        if touches.unreadable {
            let mut slots = self.unreadable.lock();
            slots.truncate(MAX_UNREADABLE - 1);
            slots.push_front(touches.slot);
        }
        chain.add(touches.slot, touches.parent, touches.complete());
        self.contiguous.store(chain.top(), Ordering::Release);
        if !touches.open.is_empty() {
            self.open.lock().push(Touches {
                keys: Vec::new(),
                tables: Vec::new(),
                ..touches.clone()
            });
        }
    }

    /// Whether a transaction of the block that was recorded for this slot is missing, because nobody could read it.
    pub fn is_unreadable(&self, slot: u64) -> bool {
        self.unreadable.lock().contains(&slot)
    }

    /// Blocks after X with accounts that we could not name yet. They have to be recorded again.
    pub fn take_open(&self) -> Vec<Touches> {
        std::mem::take(&mut *self.open.lock())
    }

    pub fn mark(&self, keys: &[Key], slot: u64) {
        for key in keys {
            let mut shard = self.shard(key).write();
            if shard.len() >= TOUCH_SHARD_MAX && !shard.contains_key(key) {
                self.full.store(true, Ordering::Release);
                continue;
            }
            let last = shard.entry(*key).or_insert(slot);
            *last = slot.max(*last);
        }
    }

    pub fn last(&self, key: &Key) -> Option<u64> {
        if self.full.load(Ordering::Acquire) {
            return Some(u64::MAX);
        }
        self.shard(key).read().get(key).copied()
    }

    /// Addresses that blocks after `slot` may have appended to an address table.
    pub fn appended(&self, table: &Key, slot: u64) -> Vec<Key> {
        let tables = self.tables.read();
        let known = tables.get(table).into_iter().flatten();
        known.filter(|(at, _)| *at > slot).map(|(_, address)| *address).collect()
    }

    pub fn contiguous(&self) -> u64 {
        self.contiguous.load(Ordering::Acquire)
    }

    pub fn restart(&self, from: u64) {
        let mut chain = self.chain.lock();
        chain.restart(from);
        self.contiguous.store(chain.top(), Ordering::Release);
    }

    /// Whether the recorded blocks connect from X to `slot`, all their touched accounts known.
    pub fn connects(&self, slot: u64) -> bool {
        self.chain.lock().connects(slot)
    }

    /// The same, but some touched accounts may still have to be named.
    pub fn recorded(&self, slot: u64) -> bool {
        self.chain.lock().recorded(slot)
    }

    /// The slot that a layer must have at least to close the hole in front of the newest block. A block with
    /// unknown touched accounts is no hole: only a layer above it helps, and the next one comes anyway.
    pub fn missing(&self) -> Option<u64> {
        match self.chain.lock().hole() {
            Some((slot, None)) => Some(slot),
            _ => None,
        }
    }

    /// Forgets the accounts that no block after `slot` has touched. If marks are missing because a shard was
    /// full, `stored` must give the touches of all blocks after `slot` once more.
    pub fn forget(&self, slot: u64, stored: impl FnOnce() -> Result<Vec<Touches>>) -> Result<()> {
        let _chain = self.chain.lock();
        for shard in &self.shards {
            let mut shard = shard.write();
            shard.retain(|_, last| *last > slot);
            if shard.capacity() > 4 * shard.len() + 4096 {
                shard.shrink_to_fit();
            }
        }
        self.open.lock().retain(|touches| touches.slot > slot);
        self.tables.write().retain(|_, known| {
            known.retain(|(at, _)| *at > slot);
            !known.is_empty()
        });
        if self.full.load(Ordering::Acquire) {
            let stored = stored()?;
            for touches in &stored {
                self.mark(&touches.keys, touches.slot);
            }
            if self.shards.iter().all(|shard| shard.read().len() < TOUCH_SHARD_MAX) {
                self.full.store(false, Ordering::Release);
            }
        }
        Ok(())
    }

    pub fn len(&self) -> usize {
        self.shards.iter().map(|s| s.read().len()).sum()
    }
}

/// How the heal loop is doing, for `/state/health`.
#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HealStatus {
    pub exact_slot: u64,
    pub contiguous_slot: u64,
    /// Slots between the newest recorded block and the exact slot.
    pub lag_slots: u64,
    pub base_slot: u64,
    /// Slot of the full snapshot that is completely in, 0 if none is.
    pub full_slot: u64,
    /// Every account is known at the exact slot, except the `lost` ones.
    pub covers_all: bool,
    /// All lists are complete at the exact slot. If not, those are that no `lost` account can belong to.
    pub lists_exact: bool,
    /// A block that was not recorded, so nothing is exact behind it until a layer above it comes.
    pub missing_block: Option<u64>,
    /// Blocks with a transaction that we could not read or an address table that we do not know.
    pub unclear_blocks: u64,
    pub rounds: u64,
    pub last_peer: Option<String>,
    pub last_error: Option<String>,
    #[serde(skip)]
    pub last_at: Option<Instant>,
    /// Since readers see the newest layer, `null` if none has come in since the process started.
    pub age_seconds: Option<f64>,
    /// From the first question to a peer until readers see the new exact slot.
    pub last_seconds: f64,
    /// Until all its rows were written.
    pub last_write_seconds: f64,
    pub last_bytes: u64,
    pub accounts: u64,
    pub changed: u64,
    /// Accounts that a layer has closed by not listing them any more, since the process started.
    pub closed: u64,
    /// Accounts that were in doubt because a block has named them and a layer did not list them any more, since the
    /// process started, and how many the newest layer has left in doubt.
    pub silent: u64,
    pub silent_now: u64,
    /// Accounts that the newest layer has listed although they are as they were at its base.
    pub as_before: u64,
    /// Accounts older than the newest layer that a batched read has not found and a plain one has, since the process
    /// started. There should be none.
    pub absent_corrected: u64,
    /// Accounts that changed although no recorded block named them, since the process started.
    pub untold: u64,
    pub untold_example: Option<String>,
    pub lost: u64,
    pub touched: u64,
}

/// What layers that were not finished when the process ended have left in the stored rows.
#[derive(Debug, Default)]
pub struct Unfinished {
    /// A stored row with the slot of one of them came from it.
    pub layers: Vec<Step>,
    /// All accounts that they could have written.
    pub keys: Vec<Key>,
}

impl Unfinished {
    /// The base of the layer that a row with this slot came from.
    pub fn base_of(&self, slot: u64) -> u64 {
        let layers = self.layers.iter().filter(|layer| layer.slot == slot);
        layers.map(|layer| layer.base).min().unwrap_or(0)
    }

    /// Up to `slot` a layer has settled everything.
    pub fn settle(&mut self, slot: u64) {
        self.layers.retain(|layer| layer.slot > slot);
        if self.layers.is_empty() {
            *self = Self::default();
        }
    }
}

/// Where the disk fails in a test: while a layer is judged and not visible yet, when its keys, its rows or the
/// view are written, when a full snapshot is handed over, or when it is marked as ready.
#[cfg(test)]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Broken {
    Judge,
    Keys,
    Rows,
    /// After the first ones.
    MoreRows,
    View,
    HandOver,
    Mark,
}

/// The part of `StateDb` that knows what is exact.
pub struct ExactState {
    pub view: ArcSwap<View>,
    pub epoch: AtomicU64,
    /// The exact slot that no layer of any peer follows any more, 0 if there is none.
    pub stranded: AtomicU64,
    /// Rows come from snapshots only, also while there is no exact slot yet.
    pub snapshots_only: AtomicBool,
    pub touch: TouchIndex,
    /// Accounts that the runtime writes without a transaction, see `runtime_written`, and all that a layer has ever
    /// reported as changed without a word of the blocks.
    pub runtime: ArcSwap<HashSet<Key>>,
    /// Those of them whom the chain can pay in any block, see `paid_for_blocks`.
    pub payees: ArcSwap<HashSet<Key>>,
    pub last: Mutex<Arc<LastLayer>>,
    /// The last layers of the two bases before, if we come back to them.
    pub left: Mutex<Vec<Arc<LastLayer>>>,
    pub unfinished: Mutex<Unfinished>,
    /// Accounts that were not there at this exact slot and are listed by a layer that came after it. If a layer with a
    /// base up to that slot is silent about one of them, it is closed again.
    pub opened: Mutex<KeyMap<u64>>,
    /// Accounts that are not in doubt any more and have new rows. Subscribers hear of them with the next layer.
    pub settled: Mutex<Vec<Key>>,
    #[cfg(test)]
    pub broken: Mutex<Option<Broken>>,
    #[cfg(test)]
    pub overlooked: Mutex<Option<Key>>,
    #[cfg(test)]
    pub before_commit: Mutex<Option<fn(&crate::db::StateDb)>>,
    pub status: RwLock<HealStatus>,
}

/// The accounts that the newest layer has listed, with fingerprints of their values. A fingerprint is 0 if only the
/// account is known, as after a restart that nobody has prepared.
#[derive(Default)]
pub struct LastLayer {
    pub base: u64,
    pub slot: u64,
    pub of: KeyMap<u64>,
    /// The accounts that were in doubt after it.
    pub lost: Arc<HashMap<Key, u64>>,
    /// What the fingerprints were made with.
    pub seed: KeyState,
}

const PRINTS_MAGIC: &[u8; 8] = b"PRINTS1\0";
const PRINTS_HEAD: usize = 48;

impl LastLayer {
    /// The fingerprints for the next process.
    pub fn pack_prints(&self) -> Vec<u8> {
        let mut out = Vec::with_capacity(PRINTS_HEAD + self.of.len() * 40 + 8);
        out.extend_from_slice(PRINTS_MAGIC);
        for n in [self.seed.a, self.seed.b, self.base, self.slot, self.of.len() as u64] {
            out.extend_from_slice(&n.to_le_bytes());
        }
        for (key, print) in &self.of {
            out.extend_from_slice(key);
            out.extend_from_slice(&print.to_le_bytes());
        }
        let sum = self.seed.hash_one(&out[..]);
        out.extend_from_slice(&sum.to_le_bytes());
        out
    }

    /// Takes over what `pack_prints` has written, if it belongs to this layer and is whole. `self` knows the accounts
    /// already. Returns whether it was taken.
    pub fn unpack_prints(&mut self, packed: &[u8]) -> bool {
        let word = |at: usize| u64::from_le_bytes(packed[at..at + 8].try_into().unwrap());
        if packed.len() < PRINTS_HEAD + 8 || &packed[..8] != PRINTS_MAGIC {
            return false;
        }
        let (body, sum) = packed.split_at(packed.len() - 8);
        let seed = KeyState { a: word(8), b: word(16) };
        let is_whole = word(40).checked_mul(40) == Some((body.len() - PRINTS_HEAD) as u64)
            && seed.hash_one(body).to_le_bytes() == *sum;
        if !is_whole || (word(24), word(32)) != (self.base, self.slot) {
            return false;
        }
        for pair in body[PRINTS_HEAD..].chunks_exact(40) {
            if let Some(print) = self.of.get_mut(&pair[..32]) {
                *print = u64::from_le_bytes(pair[32..].try_into().unwrap());
            }
        }
        self.seed = seed;
        true
    }
}

impl ExactState {
    pub fn new(view: View) -> Self {
        let touch = TouchIndex::default();
        touch.restart(view.slot);
        Self {
            view: ArcSwap::from_pointee(view),
            epoch: AtomicU64::new(0),
            stranded: AtomicU64::new(0),
            snapshots_only: AtomicBool::new(false),
            touch,
            runtime: ArcSwap::from_pointee(HashSet::new()),
            payees: ArcSwap::from_pointee(HashSet::new()),
            last: Mutex::default(),
            left: Mutex::default(),
            unfinished: Mutex::default(),
            opened: Mutex::default(),
            settled: Mutex::default(),
            #[cfg(test)]
            broken: Mutex::default(),
            #[cfg(test)]
            overlooked: Mutex::default(),
            #[cfg(test)]
            before_commit: Mutex::default(),
            status: RwLock::default(),
        }
    }

    /// Whether anything could have written the account after X, up to the newest recorded block `tip`.
    pub fn touched(&self, view: &View, tip: u64, key: &Key, row: Option<&StoredAccount>) -> bool {
        self.written(view, key).is_some() || self.is_of_runtime(view, tip, key, row)
    }

    /// The newest recorded block after X with a transaction that could have written the account.
    pub fn written(&self, view: &View, key: &Key) -> Option<u64> {
        self.touch.last(key).filter(|slot| *slot > view.slot)
    }

    /// Whether the runtime could have written the account after X without a transaction.
    pub fn is_of_runtime(&self, view: &View, tip: u64, key: &Key, row: Option<&StoredAccount>) -> bool {
        tip > view.slot
            && (EVERY_SLOT_SYSVARS.contains(key)
                || self.runtime.load().contains(key)
                || (epoch_began(view.slot, tip)
                    && row.is_some_and(|row| EPOCH_START_OWNERS.contains(&row.owner))))
    }
}

/// Whether the rewards of an epoch may have been paid out, or some of them, between two slots.
pub fn epoch_began(from: u64, to: u64) -> bool {
    let start = to - to % SLOTS_PER_EPOCH;
    from < start + REWARD_SLOTS && to >= start && from < to
}

/// One account of [`ExactBatch`].
#[derive(Debug, Clone, PartialEq)]
pub struct ExactAccount {
    /// `None` if there is no such account, or if we do not know it (`known` says which).
    pub row: Option<Arc<StoredAccount>>,
    /// The slot at which the value is right: C if no recorded block has touched it since X, else X. For an
    /// account in doubt it is an older slot, the last one at which we know the value.
    pub slot: u64,
    pub known: bool,
    /// The slot of the stored row, also of a closed account. The value has been the same since then.
    pub changed_slot: Option<u64>,
    /// The value is right at `slot`.
    pub exact: bool,
    pub partial: bool,
    pub touched: bool,
    /// The newest recorded block after X with a transaction that could have written it, if nothing but
    /// transactions could: whoever has executed the blocks up to a slot knows how it was then.
    pub written: Option<u64>,
}

/// Accounts read at one moment, all from the same view.
#[derive(Debug, Clone, PartialEq)]
pub struct ExactBatch {
    pub tip: u64,
    pub exact_slot: u64,
    pub contiguous: u64,
    pub accounts: Vec<ExactAccount>,
}

#[cfg(test)]
pub mod tests {
    use super::*;
    use crate::appendvec::encode_appendvec_record;

    pub fn account(slot: u64, lamports: u64, data: &[u8]) -> StoredAccount {
        StoredAccount {
            slot,
            lamports,
            owner: [9; 32],
            executable: false,
            rent_epoch: u64::MAX,
            sure: true,
            stale: false,
            data: data.to_vec(),
        }
    }

    pub fn file(accounts: &[(Key, StoredAccount)]) -> Vec<u8> {
        let mut out = Vec::new();
        for (key, a) in accounts {
            out.extend_from_slice(&encode_appendvec_record(
                0, key, a.lamports, a.rent_epoch, &a.owner, a.executable, &[0; 32], &a.data,
            ));
        }
        out
    }

    #[test]
    fn the_highest_label_wins_inside_an_archive_in_any_order_of_the_files() {
        let k = [1u8; 32];
        for order in [[0usize, 1, 2], [2, 1, 0], [1, 2, 0]] {
            let files = [
                (90u64, file(&[(k, account(0, 1, b"old"))])),
                (95, file(&[(k, account(0, 2, b"older in the same file")), (k, account(0, 3, b"new"))])),
                (91, file(&[(k, account(0, 4, b"between"))])),
            ];
            let mut layer = Layer::new(50, 100);
            for i in order {
                layer.add_file(files[i].0, files[i].1.clone()).unwrap();
            }
            assert_eq!(layer.len(), 1);
            assert_eq!(layer.records(), 4);
            let row = layer.row(&k).unwrap();
            assert_eq!((row.slot, row.lamports, row.data.as_slice()), (100, 3, b"new".as_slice()));
        }
    }

    #[test]
    fn a_broken_record_refuses_the_whole_layer() {
        let mut body = file(&[([1u8; 32], account(0, 5, b"fine"))]);
        let mut bad = file(&[([2u8; 32], account(0, 5, b"bad"))]);
        bad[8..16].copy_from_slice(&u64::MAX.to_le_bytes());
        body.extend_from_slice(&bad);
        assert!(Layer::new(1, 2).add_file(2, body).is_err());
    }

    #[test]
    fn prints_tell_what_has_changed() {
        let seed = KeyState::default();
        let mut one = Layer::new(1, 10);
        one.add_file(9, file(&[([1; 32], account(0, 5, b"abc")), ([2; 32], account(0, 5, b"abc"))]))
            .unwrap();
        let mut two = Layer::new(1, 20);
        two.add_file(3, file(&[([1; 32], account(0, 5, b"abc")), ([2; 32], account(0, 5, b"abd"))]))
            .unwrap();
        let (a, b) = (one.prints(seed), two.prints(seed));
        assert_eq!(a[&[1u8; 32]], b[&[1u8; 32]]);
        assert_ne!(a[&[2u8; 32]], b[&[2u8; 32]]);
    }

    #[test]
    fn touch_rows_survive_the_way_to_disk() {
        let t = Touches {
            slot: 7,
            parent: 5,
            hash: [8; 8],
            unreadable: false,
            keys: vec![[1; 32], [2; 32]],
            tables: vec![([3; 32], vec![[4; 32], [5; 32]]), ([6; 32], vec![[7; 32]])],
            open: vec![([10; 32], vec![1; 40]), ([11; 32], vec![0])],
        };
        let key = t.row_key();
        assert_eq!(Touches::decode(&key, &t.encode()), Some(t.clone()));
        assert_eq!(t.encode().len() % 32, 0);
        assert!(!t.complete());
        let other = Touches {
            hash: [9; 8],
            open: Vec::new(),
            ..t.clone()
        };
        assert!(other.complete() && other.row_key() != key);
        assert_eq!(Touches::decode(&key[..16], &t.encode()), None);
    }

    fn block(slot: u64, parent: u64, complete: bool) -> Touches {
        Touches {
            slot,
            parent,
            unreadable: !complete,
            keys: vec![[slot as u8; 32]],
            ..Touches::default()
        }
    }

    #[test]
    fn the_contiguous_slot_stops_at_a_hole_until_the_block_or_a_layer_above_it_comes() {
        let touch = TouchIndex::default();
        touch.restart(100);
        assert_eq!(touch.contiguous(), 100);
        for t in [block(101, 100, true), block(103, 101, true), block(105, 104, true), block(106, 105, true)] {
            touch.record(&t);
        }
        assert_eq!(touch.contiguous(), 103);
        assert_eq!(touch.missing(), Some(104));

        // The missing block comes late: its accounts count as touched, and the chain is whole.
        touch.record(&block(104, 103, true));
        assert_eq!((touch.contiguous(), touch.missing()), (106, None));
        assert_eq!(touch.last(&[104; 32]), Some(104));

        // Without it, a layer at 104 or above closes the hole.
        let touch = TouchIndex::default();
        touch.restart(100);
        for t in [block(101, 100, true), block(105, 104, true), block(106, 105, true)] {
            touch.record(&t);
        }
        touch.restart(103);
        assert_eq!((touch.contiguous(), touch.missing()), (103, Some(104)));
        touch.restart(104);
        assert_eq!((touch.contiguous(), touch.missing()), (106, None));
        touch.forget(104, || Ok(Vec::new())).unwrap();
        assert_eq!(touch.last(&[101; 32]), None);
        assert_eq!(touch.last(&[105; 32]), Some(105));
    }

    #[test]
    fn an_old_hole_moves_the_contiguous_slot_below_every_possible_fork() {
        let touch = TouchIndex::default();
        touch.restart(100);
        for slot in 101..=200 {
            touch.record(&block(slot, slot - 1, true));
        }
        // 201 is missing. While the newest blocks are arriving that is no news.
        for slot in 202..=208 {
            touch.record(&block(slot, slot - 1, true));
            assert_eq!(touch.contiguous(), 200);
        }
        for slot in 209..=230 {
            touch.record(&block(slot, slot - 1, true));
            assert_eq!(touch.contiguous(), 167);
        }
        touch.record(&block(201, 200, true));
        assert_eq!(touch.contiguous(), 230);
    }

    #[test]
    fn blocks_of_a_fork_that_left_before_the_exact_slot_never_connect() {
        let touch = TouchIndex::default();
        touch.restart(100);
        touch.record(&block(101, 99, true));
        assert_eq!(touch.contiguous(), 100);
        touch.record(&block(102, 100, true));
        assert_eq!(touch.contiguous(), 102);
        assert_eq!(touch.last(&[101; 32]), Some(101));
    }

    #[test]
    fn appended_table_addresses_are_kept_until_a_layer_has_them() {
        let touch = TouchIndex::default();
        touch.restart(100);
        let mut t = block(101, 100, true);
        t.tables = vec![([1; 32], vec![[2; 32], [3; 32]])];
        touch.record(&t);
        assert_eq!(touch.appended(&[1; 32], 100), vec![[2u8; 32], [3; 32]]);
        assert!(touch.appended(&[1; 32], 101).is_empty() && touch.appended(&[9; 32], 0).is_empty());
        touch.forget(101, || Ok(Vec::new())).unwrap();
        assert!(touch.appended(&[1; 32], 100).is_empty());
    }

    #[test]
    fn the_runtime_writes_vote_accounts_validators_and_the_start_of_an_epoch_unasked() {
        let exact = ExactState::new(View {
            slot: 432_000 * 3 - 10,
            ..View::default()
        });
        let view = exact.view.load_full();
        let mut data = vec![0u8; 200];
        data[0] = 3;
        for (at, byte) in [(4usize, 1u8), (36, 2), (68, 3), (100, 4)] {
            data[at..at + 32].fill(byte);
        }
        let written = runtime_written(&[9; 32], &data);
        assert_eq!(written, vec![[9u8; 32], [1; 32], [3; 32], [4; 32]]);
        assert_eq!(paid_for_blocks(&written).collect::<Vec<_>>(), [[1; 32], [4; 32]]);
        data[0] = 2;
        assert_eq!(runtime_written(&[9; 32], &data), vec![[9u8; 32], [1; 32]]);
        assert_eq!(runtime_written(&[9; 32], &[]), vec![[9u8; 32]]);
        assert_eq!(paid_for_blocks(&[[9; 32]]).count(), 0);

        exact.runtime.store(Arc::new(HashSet::from([[1u8; 32]])));
        let tip = view.slot + 5;
        assert!(exact.touched(&view, tip, &[1; 32], None));
        assert!(exact.touched(&view, tip, &EVERY_SLOT_SYSVARS[0], None));
        assert!(!exact.touched(&view, tip, &[2; 32], None));

        let mut stake = account(5, 1, b"");
        stake.owner = EPOCH_START_OWNERS[0];
        assert!(!exact.touched(&view, tip, &[2; 32], Some(&stake)));
        assert!(exact.touched(&view, 432_000 * 3, &[2; 32], Some(&stake)));
        assert!(!exact.touched(&view, 432_000 * 3, &[2; 32], Some(&account(5, 1, b""))));
        assert!(epoch_began(432_000 * 3 + 4_000, 432_000 * 3 + 4_200));
        assert!(!epoch_began(432_000 * 3 + 5_000, 432_000 * 3 + 9_000));
    }

    #[test]
    fn a_block_with_unknown_accounts_ends_the_chain_but_is_no_hole() {
        let touch = TouchIndex::default();
        touch.restart(100);
        touch.record(&block(101, 100, true));
        touch.record(&block(102, 101, false));
        touch.record(&block(103, 102, true));
        assert_eq!((touch.contiguous(), touch.missing()), (101, None));
        touch.restart(102);
        assert_eq!(touch.contiguous(), 103);
    }

    fn step(base: u64, slot: u64) -> Step {
        Step { base, slot }
    }

    #[test]
    fn a_view_calls_only_exact_what_a_layer_or_a_complete_full_snapshot_has_said() {
        let k = [1u8; 32];
        let from_full = account(90, 5, b"");
        let from_layer = account(200, 5, b"");
        let torn = account(301, 5, b"");
        assert!(!View::default().exact(&k, Some(&from_full)));

        let mut view = View {
            slot: 300,
            first: 200,
            steps: Arc::new(vec![step(80, 200), step(100, 300)]),
            ..View::default()
        };
        assert!(view.exact(&k, Some(&from_layer)));
        assert!(!view.exact(&k, Some(&from_full)) && view.partial(&k, Some(&from_full)));
        assert!(!view.exact(&k, None) && !view.partial(&k, None));
        assert!(!view.exact(&k, Some(&torn)));

        (view.full, view.first) = (100, 101);
        assert!(view.exact(&k, Some(&from_full)) && view.exact(&k, None));
        // No layer starts at this full snapshot: what was closed since then is still in it.
        (view.full, view.first) = (101, 102);
        assert!(view.exact(&k, Some(&from_layer)));
        assert!(!view.exact(&k, Some(&from_full)) && !view.exact(&k, None));
        // After a fresh start only the layers since then count, whatever their base is.
        (view.full, view.first) = (100, 200);
        assert!(view.exact(&k, Some(&from_layer)));
        let before = account(150, 5, b"");
        assert!([None, Some(&from_full), Some(&before)].iter().all(|row| !view.exact(&k, *row)));

        view.lost = Arc::new(HashMap::from([(k, 250)]));
        assert!(!view.exact(&k, Some(&from_layer)) && !view.exact(&k, None));
        assert!(view.exact(&[2; 32], Some(&from_layer)));
    }

    #[test]
    fn what_a_layer_does_not_list_is_unchanged_or_closed_or_in_doubt() {
        // Full snapshot 100, then layers with base 100 up to 300, then one with base 250 up to 400.
        let view = View {
            slot: 400,
            first: 101,
            full: 100,
            steps: Arc::new(vec![step(100, 100), step(100, 200), step(100, 300), step(250, 400)]),
            ..View::default()
        };
        let row = |slot| account(slot, 5, b"");
        let fate = |base, row: Option<StoredAccount>, in_last: bool| {
            view.fate(base, row.as_ref(), in_last.then_some(250))
        };
        // The same base: what the last layer listed is closed, everything else unchanged.
        assert_eq!(fate(250, Some(row(400)), true), Fate::Closed);
        assert_eq!(fate(250, Some(row(200)), true), Fate::Closed);
        assert_eq!(fate(250, Some(row(200)), false), Fate::Unchanged);
        assert_eq!(fate(250, Some(row(90)), false), Fate::Unchanged);
        // Written somewhere between 100 and 300: before 250 or after it?
        assert_eq!(fate(250, Some(row(300)), false), Fate::Unclear);
        // A higher base.
        assert_eq!(fate(350, Some(row(400)), true), Fate::Unclear);
        assert_eq!(fate(350, Some(row(300)), false), Fate::Unchanged);
        // The last layer has listed it, but two layers before the base have ended with the same value.
        assert_eq!(fate(350, Some(row(200)), true), Fate::Unchanged);
        assert_eq!(fate(350, Some(row(300)), true), Fate::Unclear);
        // A lower one, but not below the full snapshot.
        assert_eq!(fate(100, Some(row(300)), false), Fate::Closed);
        assert_eq!(fate(100, Some(row(90)), false), Fate::Unchanged);
        // Below it: opened between 80 and 100 and closed now, or not written at all?
        assert_eq!(fate(80, Some(row(90)), false), Fate::Unclear);
        // What is gone stays gone.
        assert_eq!(fate(80, None, false), Fate::Unchanged);
        assert_eq!(fate(80, Some(account(300, 0, b"")), true), Fate::Unchanged);
        // As long as the full snapshot is not in, it may have an account that we have not seen.
        let half = View { full: 0, ..view.clone() };
        assert_eq!(half.fate(80, None, None), Fate::Unclear);
        assert_eq!(half.fate(250, None, None), Fate::Unchanged);

        assert!(view.follows(400, false) && view.follows(300, false) && view.follows(250, false));
        assert!(!view.follows(100, false) && !view.follows(401, false));
        assert!(view.follows(100, true) && view.follows(401, true));
    }

    #[test]
    fn the_last_layer_with_the_same_base_tells_what_has_become_of_an_account() {
        // Full snapshot 100. The state stood on the base 250, and since then came the bases 100 and 80.
        let steps = [step(100, 100), step(100, 250), step(250, 300), step(100, 400), step(80, 500)];
        let view = View { slot: 500, first: 101, full: 100, steps: Arc::new(steps.to_vec()), ..View::default() };
        let [listed, other, known, unknown] = [1u8, 2, 3, 4].map(|n| [n; 32]);
        let own = LastLayer {
            base: 250,
            slot: 300,
            of: [(listed, 0)].into_iter().collect(),
            lost: Arc::new(HashMap::from([(known, 260), (unknown, 240)])),
            ..LastLayer::default()
        };
        let fate = |key: Key, slot: u64| view.fate_after(&own, &key, Some(&account(slot, 5, b"")));
        assert_eq!([90, 250, 300, 400].map(|slot| fate(listed, slot)), [Some(Fate::Closed); 4]);
        assert_eq!([90, 250, 300].map(|slot| fate(other, slot)), [Some(Fate::Unchanged); 3]);
        assert_eq!([90, 250, 300].map(|slot| fate(known, slot)), [None; 3]);
        // It has another value since then, so it was opened after the base.
        assert_eq!((fate(other, 400), fate(known, 400)), (Some(Fate::Closed), Some(Fate::Closed)));
        // Or it was written before the base, and only that layer has told us.
        assert_eq!((fate(other, 500), fate(unknown, 400)), (None, None));
        // Nobody knows where this row comes from.
        assert_eq!(fate(other, 350), None);
        assert_eq!(view.fate_after(&own, &listed, None), Some(Fate::Unchanged));
        assert_eq!(view.fate_after(&own, &listed, Some(&account(400, 0, b""))), Some(Fate::Unchanged));
    }

    #[test]
    fn many_steps_are_thinned_out_without_losing_a_base() {
        let mut view = View::default();
        for n in 0..10_000u64 {
            view = view.with_step(step(n / 5_000 + 1, n + 10));
        }
        assert!(view.steps.len() <= MAX_STEPS);
        assert!(view.fits(1) && view.fits(2) && !view.fits(3));
        assert_eq!(view.steps.last(), Some(&step(2, 10_009)));
        assert!(view.steps.windows(2).all(|w| w[0].slot < w[1].slot));
    }
}
