use crate::exact::{
    paid_for_blocks, runtime_written, ExactAccount, ExactBatch, ExactState, Fate, HealStatus, Key, KeyMap, LastLayer,
    Layer, Step, Touches, Unfinished, View, TOUCH_KEY_LEN,
};
use crate::types::{
    decode_base58_32, decode_stored_tx, INCINERATOR_ID,
    parse_token_account_meta, AddrSigEntry, OwnerTokenEntry, SnapshotProgress, StateStats,
    StoredAccount, StoredBlock, StoredTx, ALT_PROGRAM_ID, COMPUTE_BUDGET_PROGRAM_ID,
    SPL_TOKEN_PROGRAM_ID, SYSTEM_PROGRAM_ID, TOKEN_2022_PROGRAM_ID, TOKEN_PROGRAM_TAG_2022,
    TOKEN_PROGRAM_TAG_SPL, WRAPPED_SOL_MINT,
};
pub use crate::types::{AccountRow, VOTE_PROGRAM_ID};
#[cfg(test)]
use crate::exact::Broken;
use anyhow::{anyhow, bail, Context, Result};
use parking_lot::RwLock;
use rand::rngs::OsRng;
use rand::RngCore;
use rayon::prelude::*;
use rocksdb::properties::{NUM_ENTRIES_ACTIVE_MEM_TABLE, NUM_IMMUTABLE_MEM_TABLE};
use rocksdb::{
    BlockBasedOptions, BoundColumnFamily, Cache, ColumnFamilyDescriptor, DBCompactionStyle, DBCompressionType,
    DataBlockIndexType, Direction, FifoCompactOptions, IteratorMode, Options, ReadOptions, SliceTransform, WriteBatch,
    WriteOptions, DB,
};
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet, VecDeque};
use std::fs::File;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock, TryLockError};
use std::time::{Duration, Instant};

#[path = "fastload.rs"]
pub(crate) mod fastload;
#[path = "fields.rs"]
mod fields;
pub use fields::keep_fields_filled;
#[path = "lists.rs"]
pub mod lists;
use lists::{Index, NewRows};
#[path = "effects.rs"]
pub(crate) mod effects;
pub use effects::{keep_effects_known, JustRun, LastWindow};
#[path = "height.rs"]
mod height;
pub use height::{BlockhashAge, ChainBlock, Hole, SlotState};
#[path = "history.rs"]
mod history;
pub use history::keep_disk_free;
#[path = "holders.rs"]
mod holders;
pub use holders::{Count, Kind as HolderKind, MintFacts, OwnerAccount, Terms, TOP};
#[path = "programs.rs"]
mod programs;
pub(crate) use programs::is_token_account;
pub use programs::{Amount, End, Most, Page, Picture, Place, Wanted, MOST_BYTES};
#[path = "results.rs"]
mod results;
pub use results::{error_in_bincode, Heard, OpenBlock};
#[path = "zk/rows.rs"]
mod compressed;
pub use compressed::{Kind, Rows};
#[cfg(test)]
pub(crate) use results::tests as result_tests;

pub const STAKE_PROGRAM_ID: [u8; 32] =
    decode_base58_32("Stake11111111111111111111111111111111111111");
pub const SYSVAR_CLOCK_ID: [u8; 32] =
    decode_base58_32("SysvarC1ock11111111111111111111111111111111");
pub const SYSVAR_EPOCH_SCHEDULE_ID: [u8; 32] =
    decode_base58_32("SysvarEpochSchedu1e111111111111111111111111");
pub const SYSVAR_STAKE_HISTORY_ID: [u8; 32] =
    decode_base58_32("SysvarStakeHistory1111111111111111111111111");

const CF_ACCOUNTS: &str = "accounts";
const CF_OWNER_TOKENS: &str = "owner_tokens";
const CF_OWNER_BY_TOKEN: &str = "owner_by_token";
const CF_BLOCKS: &str = "blocks";
const CF_TXS: &str = "txs";
const CF_ADDR_SIGS: &str = "addr_sigs";
/// Only in the volumes of the history, see `effects.rs`.
const CF_EFFECTS: &str = "effects";
const CF_DIRTY_SLOTS: &str = "dirty_slots";
const CF_META: &str = "meta";
const CF_EPOCH_STAKES: &str = "epoch_stakes";
const CF_PROGRAM_ACCOUNTS: &str = "program_accounts";
const CF_MINT_HOLDERS: &str = "mint_holders";
/// See `fields.rs`.
const CF_FIELDS: &str = "program_fields";
const CF_PROOFS: &str = "proofs";
/// The data shreds of the last blocks, which the proofs of transactions are made of. With an '@', because a version
/// that does not know such a family deletes it and starts.
const CF_LEAVES: &str = "leaves@blocks";

/// Bounded rolling retention window for `CF_PROOFS` (last 20,000 slots, auto-pruned).
pub const MAX_STORED_PROOF_SLOTS: u64 = 20_000;
/// So many bytes of the newest shred leaves are kept. A block has 0.3 MB of them, 0.6 MB at most: these are always more
/// blocks than there are proofs.
const LEAVES_BYTES: u64 = if cfg!(test) { 1 << 20 } else { 16 << 30 };

const ALL_CFS: [&str; 14] = [
    CF_ACCOUNTS,
    CF_OWNER_TOKENS,
    CF_OWNER_BY_TOKEN,
    CF_BLOCKS,
    CF_TXS,
    CF_ADDR_SIGS,
    CF_DIRTY_SLOTS,
    CF_META,
    CF_EPOCH_STAKES,
    CF_PROGRAM_ACCOUNTS,
    CF_MINT_HOLDERS,
    CF_FIELDS,
    CF_PROOFS,
    CF_LEAVES,
];

const MIRROR_PREFIX_STAKE: u8 = 0x01;
const MIRROR_PREFIX_VOTE: u8 = 0x02;
const MIRROR_PREFIX_SYSVAR: u8 = 0x03;
const MIRROR_PREFIX_END: u8 = 0x04;

const EPOCH_STAKES_KEY_PREFIX: &[u8; 4] = b"estk";
const EPOCH_VOTE_STAKES_KEY_PREFIX: &[u8; 4] = b"evsk";
const EPOCH_SCHEDULE_KEY_PREFIX: &[u8; 4] = b"esch";
const EPOCH_BLS_KEY_PREFIX: &[u8; 4] = b"ebls";
/// The root of the stored BLS set of an epoch, if a snapshot manifest brought it.
const EPOCH_FROZEN_BLS_KEY_PREFIX: &[u8; 4] = b"eblf";
const EPOCH_STORAGE_VERSION: u8 = 1;

const META_SNAPSHOT_READY: &[u8] = b"snapshot_ready";
const META_SNAPSHOT_SLOT: &[u8] = b"snapshot_slot";
const META_INDEXED_SLOT: &[u8] = b"indexed_slot";
const META_ACCOUNTS_COUNT: &[u8] = b"accounts_count";
const META_OWNER_TOKENS_COUNT: &[u8] = b"owner_tokens_count";
const META_BLOCKS_COUNT: &[u8] = b"blocks_count";
const META_TXS_COUNT: &[u8] = b"txs_count";
const META_SIGS_COUNT: &[u8] = b"sigs_count";
const META_STAKE_VOTE_MIRRORED: &[u8] = b"stake_vote_mirrored";
const META_INDEXES_READY: &[u8] = b"indexes_ready";
/// The index by mint has every token account, those with nothing in them too. Stores that were filled before
/// 2026-12-30 have only the others, until the next full load.
const META_EMPTY_HOLDERS: &[u8] = b"empty_holders";
const META_PROOF_SIGNER_SEED: &[u8] = b"proof_signer_seed";
const META_PROOF_SIGNER_SEED_V2: &[u8] = b"proof_signer_seed_v2";
const META_BANK_SUPPLY: &[u8] = b"bank_supply";
/// So many banks are remembered with the lamports that they counted. The newest one is mostly ahead of the accounts.
const KNOWN_BANK_SUPPLIES: usize = 8;
const META_BANK_INFLATION: &[u8] = b"bank_inflation";
/// Exact slot, slot of the first layer, full slot, then base and slot of each applied layer, all `u64` LE.
const META_EXACT: &[u8] = b"exact_state";
/// Accounts in doubt with the slot at which the value was right for the last time, 40 bytes each.
const META_EXACT_LOST: &[u8] = b"exact_lost";
/// Accounts that have changed without a word of the blocks, one after the other.
const META_UNTOLD: &[u8] = b"untold_accounts";
/// Accounts that an older version has closed because a layer was silent about them, one after the other. If the row is
/// there, they have been looked for.
const META_SILENCED: &[u8] = b"closed_by_silence";
/// Rows in `dirty_slots` with the accounts that the newest layer has listed: this byte, base, slot, part.
const LAYER_KEYS: u8 = 0xff;
/// In the part number of such a row: the accounts were not there at the slot of the row, see `ExactState::opened`.
const OPENED: u32 = 1 << 31;
/// Beside the files of the store between a stop and the next start: fingerprints of what those accounts have.
const PRINTS_FILE: &str = "last-layer";
const PRINTS_FILE_NEW: &str = "last-layer.new";
/// Rows of a layer per write batch. Other writers wait for one batch at most.
const LAYER_WRITE_BATCH: usize = if cfg!(test) { 2 } else { 4_096 };
/// A peer is asked for the links from so many slots at most.
const MOST_LINK_STARTS: usize = 8;
/// So many recorded slots are looked at after a start without an exact slot.
const TOUCH_RELOAD_SLOTS: u64 = 5_000;
/// In front of the slot of the shred leaves that older versions have put among the proofs.
const OLD_LEAVES_PREFIX: u8 = b'S';
const DEFAULT_PROOF_SIGNER_KEY_FILE: &str = "/etc/bloodclient/proof-signer.key";
const ALT_ACCOUNT_HEADER_LEN: usize = 56;
const ALT_CACHE_SHARDS: usize = 64;
const ALT_CACHE_SHARD_MASK: usize = ALT_CACHE_SHARDS - 1;
/// 64 shards * 1,024 = 65,536 active v0 Address Lookup Tables resident in RAM (never evicted by HotAccountCache churn).
const ALT_CACHE_MAX_ENTRIES_PER_SHARD: usize = 1_024;
/// Bounded in-memory queue of recent transaction signatures waiting on missing/extended v0 ALTs to hydrate.
const PENDING_ALT_REINDEX_MAX_ENTRIES: usize = 8_192;
const PRESTATE_RING_MAX_SLOTS: usize = 256;
const PRESTATE_RING_MAX_BYTES: usize = 64 * 1024 * 1024;
const PRESTATE_MAX_SINGLE_ACCOUNT_BYTES: usize = 2 * 1024 * 1024;

const NATIVE_LOADER_ID: [u8; 32] =
    decode_base58_32("NativeLoader1111111111111111111111111111111");
const BPF_LOADER_1_ID: [u8; 32] =
    decode_base58_32("BPFLoader1111111111111111111111111111111111");
const BPF_LOADER_2_ID: [u8; 32] =
    decode_base58_32("BPFLoader2111111111111111111111111111111111");
const BPF_LOADER_UPGRADEABLE_ID: [u8; 32] =
    decode_base58_32("BPFLoaderUpgradeab1e11111111111111111111111");
pub(crate) const LOADER_V4_ID: [u8; 32] =
    decode_base58_32("LoaderV411111111111111111111111111111111111");

/// Builtin programs and sysvars that Solana runtime always demotes to read-only (never stale).
const NON_MUTABLE_RESERVED_KEYS: [[u8; 32]; 31] = [
    SYSTEM_PROGRAM_ID,
    COMPUTE_BUDGET_PROGRAM_ID,
    BPF_LOADER_UPGRADEABLE_ID,
    BPF_LOADER_2_ID,
    BPF_LOADER_1_ID,
    LOADER_V4_ID,
    NATIVE_LOADER_ID,
    ALT_PROGRAM_ID,
    VOTE_PROGRAM_ID,
    decode_base58_32("KeccakSecp256k11111111111111111111111111111"),
    decode_base58_32("Ed25519SigVerify111111111111111111111111111"),
    decode_base58_32("Secp256r1SigVerify1111111111111111111111111"),
    decode_base58_32("Sysvar1111111111111111111111111111111111111"),
    SYSVAR_CLOCK_ID,
    decode_base58_32("SysvarRent111111111111111111111111111111111"),
    SYSVAR_EPOCH_SCHEDULE_ID,
    decode_base58_32("SysvarEpochRewards1111111111111111111111111"),
    decode_base58_32("SysvarRecentB1ockHashes11111111111111111111"),
    decode_base58_32("SysvarS1otHashes111111111111111111111111111"),
    SYSVAR_STAKE_HISTORY_ID,
    decode_base58_32("SysvarLastRestartS1ot1111111111111111111111"),
    decode_base58_32("Sysvar1nstructions1111111111111111111111111"),
    decode_base58_32("SysvarFees111111111111111111111111111111111"),
    decode_base58_32("SysvarRewards111111111111111111111111111111"),
    decode_base58_32("SysvarS1otHistory11111111111111111111111111"),
    decode_base58_32("Config1111111111111111111111111111111111111"),
    decode_base58_32("Feature111111111111111111111111111111111111"),
    STAKE_PROGRAM_ID,
    decode_base58_32("StakeConfig11111111111111111111111111111111"),
    decode_base58_32("ZkE1Gama1Proof11111111111111111111111111111"),
    decode_base58_32("ZkTokenProof1111111111111111111111111111111"),
];

#[inline]
pub(crate) fn is_bpf_loader_program(key: &[u8; 32]) -> bool {
    *key == BPF_LOADER_1_ID
        || *key == BPF_LOADER_2_ID
        || *key == BPF_LOADER_UPGRADEABLE_ID
        || *key == LOADER_V4_ID
}

#[inline]
pub(crate) fn is_bpf_loader_or_native_owner(owner: &[u8; 32]) -> bool {
    *owner == NATIVE_LOADER_ID || is_bpf_loader_program(owner)
}

#[inline]
pub(crate) fn is_non_mutable_reserved_key(key: &[u8; 32]) -> bool {
    NON_MUTABLE_RESERVED_KEYS.iter().any(|k| k == key)
}

/// Takes out the accounts that the runtime makes read only, even if a transaction names them as writable. That
/// is not so for loader v4 yet. What the runtime writes into sysvars by itself is known without the blocks.
fn drop_read_only(keys: &mut HashSet<[u8; 32]>) {
    for key in NON_MUTABLE_RESERVED_KEYS.iter().filter(|key| **key != LOADER_V4_ID) {
        keys.remove(key);
    }
}

#[inline]
pub(crate) fn is_token_mint_account(owner: &[u8; 32], data: &[u8]) -> bool {
    if *owner == SPL_TOKEN_PROGRAM_ID {
        data.len() == 82
    } else if *owner == TOKEN_2022_PROGRAM_ID {
        data.len() == 82 || (data.len() > 165 && data[165] == 1)
    } else {
        false
    }
}

/// Policy context supplied by `tap.rs` when marking writable block accounts stale so executable
/// programs, BPF Loader ProgramData accounts (without a loader invocation), reserved builtins,
/// native wSOL mint, and SPL/Token-2022 mints without their token program present are NEVER marked stale.
pub(crate) struct StaleMarkPolicy<'a> {
    pub allow_bpf_loader_data: &'a HashSet<[u8; 32]>,
    pub token_mint_owner_invoked: Option<&'a HashSet<[u8; 32]>>,
}

const HOT_ACCOUNT_SHARDS: usize = 256;
const HOT_ACCOUNT_SHARD_MASK: usize = HOT_ACCOUNT_SHARDS - 1;
/// Default hot account RAM budget when `STATE_HOT_CACHE_MB` is unset (production sets 6144 MiB).
const HOT_ACCOUNT_DEFAULT_MB: usize = 512;
/// Skip caching giant single accounts (e.g., multi-MB BPF program binaries) in the hot RAM tier.
const HOT_ACCOUNT_MAX_ENTRY_DATA_BYTES: usize = 256 * 1024;
/// Maximum batch size for unconditional write-through into `HotAccountCache` on live block commits
/// so bulk snapshot/migration batches never evict the hot working set.
const HOT_ACCOUNT_WRITE_THROUGH_MAX_BATCH: usize = 8_192;

/// Fixed bincode 1.x header size of `StoredAccount` before `data` payload bytes:
/// `slot(8) + lamports(8) + owner(32) + executable(1) + rent_epoch(8) + sure(1) + stale(1) + data_len(8) = 67`.
const STORED_ACCOUNT_HEADER_BYTES: usize = 67;

/// Whether two rows of `accounts` have the same value, at whatever slot. The rent epoch does not count.
fn is_same_value(a: &[u8], b: &[u8]) -> bool {
    a.get(8..49) == b.get(8..49) && a.get(57..) == b.get(57..)
}

/// Whether a row of `accounts` is a lookup table.
fn is_table_row(raw: &[u8]) -> bool {
    raw.get(16..48) == Some(&ALT_PROGRAM_ID[..]) && raw.len() >= STORED_ACCOUNT_HEADER_BYTES + ALT_ACCOUNT_HEADER_LEN
}

const MINT_DECIMALS_SHARDS: usize = 64;
const MINT_DECIMALS_SHARD_MASK: usize = MINT_DECIMALS_SHARDS - 1;
/// 64 shards * 16,500 = 1,056,000 cached SPL/Token-2022 mints (~50 MiB total RAM).
const MINT_DECIMALS_MAX_ENTRIES_PER_SHARD: usize = 16_500;

const OWNER_TOKEN_CACHE_SHARDS: usize = 64;
const OWNER_TOKEN_CACHE_SHARD_MASK: usize = OWNER_TOKEN_CACHE_SHARDS - 1;
/// Owners with up to this many token accounts are cached completely (`complete = true`).
/// Mega-whales above this threshold cache a bounded prefix per program (`complete = false`)
/// so hot `getTokenAccountsByOwner` queries still hit RAM instead of thrashing RocksDB.
const OWNER_TOKEN_MAX_ENTRIES_PER_OWNER: usize = 4_096;
/// Minimum per-program and unbroken prefix capacity retained for `complete = false` mega-whale cache entries.
const OWNER_TOKEN_PARTIAL_CAP_MIN: usize = 512;
/// 2 MiB transparent/explicit hugepage size requested for RocksDB memtable arenas (falls back to 4 KiB pages if unavailable).
const ROCKSDB_MEMTABLE_HUGE_PAGE_BYTES: usize = 2 * 1024 * 1024;

/// Minimum number of unique RocksDB misses before dispatching parallel NVMe chunks across Rayon.
const PARALLEL_MULTI_GET_THRESHOLD: usize = 16;
const PARALLEL_MULTI_GET_TARGET_QD: usize = 32;

/// Compact RAM-cached token account index entry with pre-encoded ASCII Base58 strings
/// so hot `getTokenAccountsByOwner` responses avoid repeated Base58 encoding and RocksDB prefix scans.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CachedOwnerToken {
    pub token_account: [u8; 32],
    pub mint: [u8; 32],
    pub program: u8,
    pub token_b58: [u8; 44],
    pub token_b58_len: u8,
    pub mint_b58: [u8; 44],
    pub mint_b58_len: u8,
}

impl CachedOwnerToken {
    /// Builds a `CachedOwnerToken` with pre-encoded Base58 strings for both `token_account` and `mint`.
    pub fn from_parts(token_account: [u8; 32], mint: [u8; 32], program: u8) -> Self {
        let mut token_b58 = [0u8; 44];
        let token_b58_len = bs58::encode(&token_account)
            .onto(&mut token_b58[..])
            .expect("32-byte pubkey base58 fits in 44 bytes") as u8;
        let mut mint_b58 = [0u8; 44];
        let mint_b58_len = bs58::encode(&mint)
            .onto(&mut mint_b58[..])
            .expect("32-byte pubkey base58 fits in 44 bytes") as u8;
        Self {
            token_account,
            mint,
            program,
            token_b58,
            token_b58_len,
            mint_b58,
            mint_b58_len,
        }
    }

    #[inline]
    pub fn token_str(&self) -> &str {
        let len = (self.token_b58_len as usize).min(self.token_b58.len());
        std::str::from_utf8(&self.token_b58[..len]).unwrap_or("")
    }

    #[inline]
    pub fn mint_str(&self) -> &str {
        let len = (self.mint_b58_len as usize).min(self.mint_b58.len());
        std::str::from_utf8(&self.mint_b58[..len]).unwrap_or("")
    }
}

#[inline]
fn cache_shard_index(key: &[u8; 32], mask: usize) -> usize {
    let mixed = (key[0] as usize)
        ^ ((key[7] as usize).wrapping_mul(31))
        ^ ((key[15] as usize).wrapping_mul(131))
        ^ ((key[23] as usize).wrapping_mul(197))
        ^ ((key[31] as usize).wrapping_mul(257));
    mixed & mask
}

#[inline]
fn approx_hot_account_bytes(val: &Option<Arc<StoredAccount>>) -> usize {
    const BASE_OVERHEAD: usize = 160;
    match val {
        Some(acct) => BASE_OVERHEAD.saturating_add(acct.data.len()),
        None => 80,
    }
}

#[inline]
fn approx_owner_tokens_bytes(entries: &[CachedOwnerToken]) -> usize {
    const OWNER_OVERHEAD: usize = 128;
    OWNER_OVERHEAD.saturating_add(entries.len().saturating_mul(std::mem::size_of::<CachedOwnerToken>()))
}

enum CacheLookup<T> {
    Hit(T),
    Miss(u64),
}

struct HotAccountEntry {
    value: Option<Arc<StoredAccount>>,
    gen: u64,
}

struct HotAccountShard {
    entries: HashMap<[u8; 32], HotAccountEntry>,
    fifo: VecDeque<([u8; 32], u64)>,
    next_gen: u64,
    approx_bytes: usize,
    write_epoch: u64,
}

impl HotAccountShard {
    fn new() -> Self {
        Self {
            entries: HashMap::new(),
            fifo: VecDeque::new(),
            next_gen: 1,
            approx_bytes: 0,
            write_epoch: 0,
        }
    }

    #[inline]
    fn prune_front_tombstones(&mut self, max_steps: usize) {
        for _ in 0..max_steps {
            let Some(&(k, g)) = self.fifo.front() else {
                break;
            };
            let is_live = self.entries.get(&k).is_some_and(|e| e.gen == g);
            if is_live {
                break;
            }
            self.fifo.pop_front();
        }
    }
}

/// 256-shard bounded in-process cache of hot account lookups (`Some(Arc<StoredAccount>)` or cached absence `None`).
///
/// Uses per-shard monotonic write epochs so concurrent read-fills cannot resurrect pre-write values,
/// and O(1) incremental FIFO eviction to avoid bulk `retain` latency stalls.
struct HotAccountCache {
    shards: Box<[RwLock<HotAccountShard>; HOT_ACCOUNT_SHARDS]>,
    max_entries_per_shard: usize,
    max_bytes_per_shard: usize,
}

impl HotAccountCache {
    fn new_with_budget_mb(budget_mb: usize) -> Self {
        let total_bytes = budget_mb.max(1).saturating_mul(1024 * 1024);
        let max_bytes_per_shard = (total_bytes / HOT_ACCOUNT_SHARDS).max(64 * 1024);
        // Scale entry limit proportionally to RAM budget (~256B average entry => ~25M accounts at 6 GiB).
        let max_entries_per_shard = (max_bytes_per_shard / 256).max(1_024);
        Self::with_limits(max_entries_per_shard, max_bytes_per_shard)
    }

    fn with_limits(max_entries_per_shard: usize, max_bytes_per_shard: usize) -> Self {
        let vec: Vec<RwLock<HotAccountShard>> = (0..HOT_ACCOUNT_SHARDS)
            .map(|_| RwLock::new(HotAccountShard::new()))
            .collect();
        let shards: Box<[RwLock<HotAccountShard>; HOT_ACCOUNT_SHARDS]> = vec
            .into_boxed_slice()
            .try_into()
            .unwrap_or_else(|_| unreachable!("exact HotAccountCache shard count"));
        Self {
            shards,
            max_entries_per_shard: max_entries_per_shard.max(1),
            max_bytes_per_shard: max_bytes_per_shard.max(256),
        }
    }

    #[inline]
    fn shard(&self, key: &[u8; 32]) -> &RwLock<HotAccountShard> {
        &self.shards[cache_shard_index(key, HOT_ACCOUNT_SHARD_MASK)]
    }

    #[inline]
    fn get_cached(&self, key: &[u8; 32]) -> Option<Option<Arc<StoredAccount>>> {
        let guard = self.shard(key).read();
        guard.entries.get(key).map(|e| e.value.clone())
    }

    #[inline]
    fn get_or_epoch(&self, key: &[u8; 32]) -> CacheLookup<Option<Arc<StoredAccount>>> {
        let guard = self.shard(key).read();
        if let Some(entry) = guard.entries.get(key) {
            CacheLookup::Hit(entry.value.clone())
        } else {
            CacheLookup::Miss(guard.write_epoch)
        }
    }

    fn insert_if_epoch_matches(
        &self,
        key: [u8; 32],
        value: Option<Arc<StoredAccount>>,
        expected_epoch: u64,
    ) {
        if let Some(ref acct) = value {
            if acct.data.len() > HOT_ACCOUNT_MAX_ENTRY_DATA_BYTES {
                return;
            }
        }
        let entry_bytes = approx_hot_account_bytes(&value);
        if entry_bytes > self.max_bytes_per_shard {
            return;
        }

        let mut guard = self.shard(&key).write();
        if guard.write_epoch != expected_epoch {
            return;
        }

        if let Some(prev) = guard.entries.remove(&key) {
            guard.approx_bytes = guard
                .approx_bytes
                .saturating_sub(approx_hot_account_bytes(&prev.value));
        }

        // O(1) amortized incremental eviction from FIFO head (zero bulk `retain` stall).
        while guard.entries.len() >= self.max_entries_per_shard
            || guard.approx_bytes.saturating_add(entry_bytes) > self.max_bytes_per_shard
        {
            let Some((old_key, old_gen)) = guard.fifo.pop_front() else {
                guard.entries.clear();
                guard.approx_bytes = 0;
                break;
            };
            let is_live = guard
                .entries
                .get(&old_key)
                .is_some_and(|e| e.gen == old_gen);
            if is_live {
                if let Some(evicted) = guard.entries.remove(&old_key) {
                    guard.approx_bytes = guard
                        .approx_bytes
                        .saturating_sub(approx_hot_account_bytes(&evicted.value));
                }
            }
        }

        // Keep FIFO tombstone slack strictly bounded under high invalidation churn.
        guard.prune_front_tombstones(4);

        let gen = guard.next_gen;
        guard.next_gen = guard.next_gen.wrapping_add(1);
        guard.approx_bytes = guard.approx_bytes.saturating_add(entry_bytes);
        guard.entries.insert(key, HotAccountEntry { value, gen });
        guard.fifo.push_back((key, gen));
    }

    /// Removes `key`, advances the shard's write epoch so in-flight reads cannot refill stale state,
    /// and returns `true` if `key` was present in the shard before removal.
    #[inline]
    fn invalidate(&self, key: &[u8; 32]) -> bool {
        let mut guard = self.shard(key).write();
        guard.write_epoch = guard.write_epoch.wrapping_add(1);
        if let Some(prev) = guard.entries.remove(key) {
            guard.approx_bytes = guard
                .approx_bytes
                .saturating_sub(approx_hot_account_bytes(&prev.value));
            if guard.entries.is_empty() {
                guard.fifo.clear();
            } else {
                guard.prune_front_tombstones(2);
            }
            true
        } else {
            false
        }
    }

    /// Post-commit write-through update: advances the shard's write epoch (fencing any concurrent
    /// reader that raced with the RocksDB write) and caches `value` in-place unless it exceeds the
    /// per-entry or per-shard RAM budget.
    fn put_write_through(&self, key: [u8; 32], value: Option<Arc<StoredAccount>>) {
        let entry_bytes = approx_hot_account_bytes(&value);
        let cacheable = match value {
            Some(ref acct) => {
                acct.data.len() <= HOT_ACCOUNT_MAX_ENTRY_DATA_BYTES
                    && entry_bytes <= self.max_bytes_per_shard
            }
            None => entry_bytes <= self.max_bytes_per_shard,
        };

        let mut guard = self.shard(&key).write();
        guard.write_epoch = guard.write_epoch.wrapping_add(1);

        if let Some(prev) = guard.entries.remove(&key) {
            guard.approx_bytes = guard
                .approx_bytes
                .saturating_sub(approx_hot_account_bytes(&prev.value));
        }

        if !cacheable {
            if guard.entries.is_empty() {
                guard.fifo.clear();
            } else {
                guard.prune_front_tombstones(2);
            }
            return;
        }

        // O(1) amortized incremental eviction from FIFO head (zero bulk `retain` stall).
        while guard.entries.len() >= self.max_entries_per_shard
            || guard.approx_bytes.saturating_add(entry_bytes) > self.max_bytes_per_shard
        {
            let Some((old_key, old_gen)) = guard.fifo.pop_front() else {
                guard.entries.clear();
                guard.approx_bytes = 0;
                break;
            };
            let is_live = guard
                .entries
                .get(&old_key)
                .is_some_and(|e| e.gen == old_gen);
            if is_live {
                if let Some(evicted) = guard.entries.remove(&old_key) {
                    guard.approx_bytes = guard
                        .approx_bytes
                        .saturating_sub(approx_hot_account_bytes(&evicted.value));
                }
            }
        }

        guard.prune_front_tombstones(4);

        let gen = guard.next_gen;
        guard.next_gen = guard.next_gen.wrapping_add(1);
        guard.approx_bytes = guard.approx_bytes.saturating_add(entry_bytes);
        guard.entries.insert(key, HotAccountEntry { value, gen });
        guard.fifo.push_back((key, gen));
    }
}

struct MintDecimalsEntry {
    decimals: u8,
    gen: u64,
}

struct MintDecimalsShard {
    entries: HashMap<[u8; 32], MintDecimalsEntry>,
    fifo: VecDeque<([u8; 32], u64)>,
    next_gen: u64,
    write_epoch: u64,
}

impl MintDecimalsShard {
    fn new() -> Self {
        Self {
            entries: HashMap::new(),
            fifo: VecDeque::new(),
            next_gen: 1,
            write_epoch: 0,
        }
    }

    #[inline]
    fn prune_front_tombstones(&mut self, max_steps: usize) {
        for _ in 0..max_steps {
            let Some(&(k, g)) = self.fifo.front() else {
                break;
            };
            if self.entries.get(&k).is_some_and(|e| e.gen == g) {
                break;
            }
            self.fifo.pop_front();
        }
    }
}

/// 64-shard bounded in-process cache of SPL Token / Token-2022 mint decimals (`data[44]`),
/// sized for ~1.05M mints with O(1) incremental FIFO eviction.
struct MintDecimalsCache {
    shards: Box<[RwLock<MintDecimalsShard>; MINT_DECIMALS_SHARDS]>,
}

impl MintDecimalsCache {
    fn new() -> Self {
        let vec: Vec<RwLock<MintDecimalsShard>> = (0..MINT_DECIMALS_SHARDS)
            .map(|_| RwLock::new(MintDecimalsShard::new()))
            .collect();
        let shards: Box<[RwLock<MintDecimalsShard>; MINT_DECIMALS_SHARDS]> = vec
            .into_boxed_slice()
            .try_into()
            .unwrap_or_else(|_| unreachable!("exact MintDecimalsCache shard count"));
        Self { shards }
    }

    #[inline]
    fn shard(&self, key: &[u8; 32]) -> &RwLock<MintDecimalsShard> {
        &self.shards[cache_shard_index(key, MINT_DECIMALS_SHARD_MASK)]
    }

    #[inline]
    fn get_or_epoch(&self, key: &[u8; 32]) -> CacheLookup<u8> {
        let guard = self.shard(key).read();
        if let Some(entry) = guard.entries.get(key) {
            CacheLookup::Hit(entry.decimals)
        } else {
            CacheLookup::Miss(guard.write_epoch)
        }
    }

    #[inline]
    fn get_cached(&self, key: &[u8; 32]) -> Option<u8> {
        self.shard(key).read().entries.get(key).map(|e| e.decimals)
    }

    fn insert_if_epoch_matches(&self, key: [u8; 32], decimals: u8, expected_epoch: u64) {
        let mut guard = self.shard(&key).write();
        if guard.write_epoch != expected_epoch {
            return;
        }
        guard.entries.remove(&key);
        while guard.entries.len() >= MINT_DECIMALS_MAX_ENTRIES_PER_SHARD {
            let Some((old_key, old_gen)) = guard.fifo.pop_front() else {
                guard.entries.clear();
                break;
            };
            if guard.entries.get(&old_key).is_some_and(|e| e.gen == old_gen) {
                guard.entries.remove(&old_key);
            }
        }
        guard.prune_front_tombstones(4);
        let gen = guard.next_gen;
        guard.next_gen = guard.next_gen.wrapping_add(1);
        guard.entries.insert(key, MintDecimalsEntry { decimals, gen });
        guard.fifo.push_back((key, gen));
    }

    #[inline]
    fn invalidate(&self, key: &[u8; 32]) {
        let mut guard = self.shard(key).write();
        guard.write_epoch = guard.write_epoch.wrapping_add(1);
        if guard.entries.remove(key).is_some() {
            if guard.entries.is_empty() {
                guard.fifo.clear();
            } else {
                guard.prune_front_tombstones(2);
            }
        }
    }
}

/// Cached per-owner token account list stored inside `OwnerTokenIndexCache`.
///
/// When `complete == true`, `entries` contains 100% of the owner's token accounts in exact
/// `CF_OWNER_TOKENS` prefix order and serves every query (including `mint_filter`).
/// When `complete == false` (mega-whales with `> OWNER_TOKEN_MAX_ENTRIES_PER_OWNER` accounts),
/// `entries` retains a capped unbroken prefix per program so `mint_filter == None` queries within
/// the cached bounds hit RAM in ~0.15 ms while `mint_filter.is_some()` or larger limits fall back
/// accurately to RocksDB.
#[derive(Clone, Debug)]
struct CachedOwnerTokenList {
    entries: Arc<Vec<CachedOwnerToken>>,
    complete: bool,
    /// Number of leading items in `entries` forming an unbroken prefix across ALL programs.
    all_prefix_len: usize,
    /// Number of SPL Token (`program == 0`) entries retained in unbroken prefix order.
    spl_count: usize,
    /// True iff all SPL Token accounts of this owner were exhausted during scan.
    spl_complete: bool,
    /// Number of Token-2022 (`program == 1`) entries retained in unbroken prefix order.
    t22_count: usize,
    /// True iff all Token-2022 accounts of this owner were exhausted during scan.
    t22_complete: bool,
}

impl CachedOwnerTokenList {
    #[inline]
    fn can_serve(
        &self,
        program_filter: Option<u8>,
        mint_filter: Option<&[u8; 32]>,
        limit: usize,
    ) -> bool {
        if self.complete {
            return true;
        }
        if mint_filter.is_some() {
            return false;
        }
        match program_filter {
            None => limit <= self.all_prefix_len,
            Some(TOKEN_PROGRAM_TAG_SPL) => self.spl_complete || limit <= self.spl_count,
            Some(TOKEN_PROGRAM_TAG_2022) => self.t22_complete || limit <= self.t22_count,
            Some(_) => false,
        }
    }

    /// Joins a newly scanned `CachedOwnerTokenList` with an existing cached entry from the exact
    /// same `write_epoch`, returning `Some(merged)` iff the join strictly improves coverage.
    ///
    /// Because both entries observed the same immutable owner token set at `write_epoch`, their
    /// leading unbroken prefix (`0..all_prefix_len`) and per-program prefixes are identical on
    /// their overlap, so taking the max coverage along each axis preserves zero-duplicate order.
    fn merge_with_prev(self, prev: &CachedOwnerTokenList) -> Option<CachedOwnerTokenList> {
        if prev.complete {
            return None;
        }
        if self.complete {
            return Some(self);
        }

        let pick_spl_new = (self.spl_complete && !prev.spl_complete)
            || (self.spl_complete == prev.spl_complete && self.spl_count > prev.spl_count);
        let pick_t22_new = (self.t22_complete && !prev.t22_complete)
            || (self.t22_complete == prev.t22_complete && self.t22_count > prev.t22_count);
        let pick_all_new = self.all_prefix_len > prev.all_prefix_len;

        if !pick_all_new && !pick_spl_new && !pick_t22_new {
            return None;
        }

        // Fast path: if `self` already dominates `prev` on every axis, use `self` with zero copies.
        let new_dominates_all = self.all_prefix_len >= prev.all_prefix_len
            && (self.spl_complete || (!prev.spl_complete && self.spl_count >= prev.spl_count))
            && (self.t22_complete || (!prev.t22_complete && self.t22_count >= prev.t22_count));
        if new_dominates_all {
            return Some(self);
        }

        let all_src = if pick_all_new { &self } else { prev };
        let spl_src = if pick_spl_new { &self } else { prev };
        let t22_src = if pick_t22_new { &self } else { prev };

        let all_prefix_len = all_src.all_prefix_len;
        let base_slice = &all_src.entries[..all_prefix_len.min(all_src.entries.len())];

        let mut base_spl = 0usize;
        let mut base_t22 = 0usize;
        for e in base_slice {
            if e.program == TOKEN_PROGRAM_TAG_SPL {
                base_spl += 1;
            } else if e.program == TOKEN_PROGRAM_TAG_2022 {
                base_t22 += 1;
            }
        }

        let target_spl_count = spl_src.spl_count.max(base_spl);
        let target_t22_count = t22_src.t22_count.max(base_t22);
        let extra_spl_needed = target_spl_count.saturating_sub(base_spl);
        let extra_t22_needed = target_t22_count.saturating_sub(base_t22);

        let mut merged =
            Vec::with_capacity(base_slice.len() + extra_spl_needed + extra_t22_needed);
        merged.extend_from_slice(base_slice);

        if extra_spl_needed > 0 {
            merged.extend(
                spl_src
                    .entries
                    .iter()
                    .filter(|e| e.program == TOKEN_PROGRAM_TAG_SPL)
                    .skip(base_spl)
                    .take(extra_spl_needed)
                    .cloned(),
            );
        }
        if extra_t22_needed > 0 {
            merged.extend(
                t22_src
                    .entries
                    .iter()
                    .filter(|e| e.program == TOKEN_PROGRAM_TAG_2022)
                    .skip(base_t22)
                    .take(extra_t22_needed)
                    .cloned(),
            );
        }

        Some(CachedOwnerTokenList {
            entries: Arc::new(merged),
            complete: false,
            all_prefix_len,
            spl_count: target_spl_count,
            spl_complete: self.spl_complete || prev.spl_complete,
            t22_count: target_t22_count,
            t22_complete: self.t22_complete || prev.t22_complete,
        })
    }
}

struct OwnerTokenIndexEntry {
    list: CachedOwnerTokenList,
    bytes: usize,
    gen: u64,
}

struct OwnerTokenIndexShard {
    entries: HashMap<[u8; 32], OwnerTokenIndexEntry>,
    fifo: VecDeque<([u8; 32], u64)>,
    next_gen: u64,
    approx_bytes: usize,
    write_epoch: u64,
}

impl OwnerTokenIndexShard {
    fn new() -> Self {
        Self {
            entries: HashMap::new(),
            fifo: VecDeque::new(),
            next_gen: 1,
            approx_bytes: 0,
            write_epoch: 0,
        }
    }

    #[inline]
    fn prune_front_tombstones(&mut self, max_steps: usize) {
        for _ in 0..max_steps {
            let Some(&(k, g)) = self.fifo.front() else {
                break;
            };
            if self.entries.get(&k).is_some_and(|e| e.gen == g) {
                break;
            }
            self.fifo.pop_front();
        }
    }
}

/// 64-shard epoch-fenced RAM index mapping wallet owner pubkeys to their pre-encoded
/// `CachedOwnerTokenList` (complete for `<= 4,096` accounts, capped per-program prefix for
/// mega-whales `> 4,096`). Invalidated ONLY when token membership changes (ATA create/close/reassign),
/// never on ordinary balance transfers.
struct OwnerTokenIndexCache {
    shards: Box<[RwLock<OwnerTokenIndexShard>; OWNER_TOKEN_CACHE_SHARDS]>,
    max_entries_per_shard: usize,
    max_bytes_per_shard: usize,
}

impl OwnerTokenIndexCache {
    fn new_with_budget_mb(budget_mb: usize) -> Self {
        let total_bytes = budget_mb.max(1).saturating_mul(1024 * 1024);
        let max_bytes_per_shard = (total_bytes / OWNER_TOKEN_CACHE_SHARDS).max(64 * 1024);
        let max_entries_per_shard = (max_bytes_per_shard / 512).max(1_024);
        let vec: Vec<RwLock<OwnerTokenIndexShard>> = (0..OWNER_TOKEN_CACHE_SHARDS)
            .map(|_| RwLock::new(OwnerTokenIndexShard::new()))
            .collect();
        let shards: Box<[RwLock<OwnerTokenIndexShard>; OWNER_TOKEN_CACHE_SHARDS]> = vec
            .into_boxed_slice()
            .try_into()
            .unwrap_or_else(|_| unreachable!("exact OwnerTokenIndexCache shard count"));
        Self {
            shards,
            max_entries_per_shard,
            max_bytes_per_shard,
        }
    }

    #[inline]
    fn shard(&self, owner: &[u8; 32]) -> &RwLock<OwnerTokenIndexShard> {
        &self.shards[cache_shard_index(owner, OWNER_TOKEN_CACHE_SHARD_MASK)]
    }

    #[inline]
    fn get_cached(&self, owner: &[u8; 32]) -> Option<CachedOwnerTokenList> {
        let guard = self.shard(owner).read();
        guard.entries.get(owner).map(|e| e.list.clone())
    }

    #[inline]
    fn get_with_epoch(&self, owner: &[u8; 32]) -> (Option<CachedOwnerTokenList>, u64) {
        let guard = self.shard(owner).read();
        (
            guard.entries.get(owner).map(|e| e.list.clone()),
            guard.write_epoch,
        )
    }

    fn insert_if_epoch_matches(
        &self,
        owner: [u8; 32],
        list: CachedOwnerTokenList,
        expected_epoch: u64,
    ) {
        let mut guard = self.shard(&owner).write();
        if guard.write_epoch != expected_epoch {
            return;
        }
        let list = if let Some(prev) = guard.entries.get(&owner) {
            match list.merge_with_prev(&prev.list) {
                Some(merged) => merged,
                None => return,
            }
        } else {
            list
        };
        let entry_bytes = approx_owner_tokens_bytes(&list.entries);
        if entry_bytes > self.max_bytes_per_shard {
            return;
        }
        if let Some(prev) = guard.entries.remove(&owner) {
            guard.approx_bytes = guard.approx_bytes.saturating_sub(prev.bytes);
        }

        while guard.entries.len() >= self.max_entries_per_shard
            || guard.approx_bytes.saturating_add(entry_bytes) > self.max_bytes_per_shard
        {
            let Some((old_owner, old_gen)) = guard.fifo.pop_front() else {
                guard.entries.clear();
                guard.approx_bytes = 0;
                break;
            };
            if guard
                .entries
                .get(&old_owner)
                .is_some_and(|e| e.gen == old_gen)
            {
                if let Some(evicted) = guard.entries.remove(&old_owner) {
                    guard.approx_bytes = guard.approx_bytes.saturating_sub(evicted.bytes);
                }
            }
        }
        guard.prune_front_tombstones(4);

        let gen = guard.next_gen;
        guard.next_gen = guard.next_gen.wrapping_add(1);
        guard.approx_bytes = guard.approx_bytes.saturating_add(entry_bytes);
        guard.entries.insert(
            owner,
            OwnerTokenIndexEntry {
                list,
                bytes: entry_bytes,
                gen,
            },
        );
        guard.fifo.push_back((owner, gen));
    }

    #[inline]
    fn invalidate(&self, owner: &[u8; 32]) {
        let mut guard = self.shard(owner).write();
        guard.write_epoch = guard.write_epoch.wrapping_add(1);
        if let Some(prev) = guard.entries.remove(owner) {
            guard.approx_bytes = guard.approx_bytes.saturating_sub(prev.bytes);
            if guard.entries.is_empty() {
                guard.fifo.clear();
            } else {
                guard.prune_front_tombstones(2);
            }
        }
    }
}

fn filter_cached_owner_tokens(
    cached: &CachedOwnerTokenList,
    program_filter: Option<u8>,
    mint_filter: Option<&[u8; 32]>,
    limit: usize,
) -> Vec<CachedOwnerToken> {
    if limit == 0 || cached.entries.is_empty() {
        return Vec::new();
    }
    // For partial (`!complete`) lists with `program_filter == None`, only read the unbroken
    // leading prefix so out-of-order entries retained for another program never leak into results.
    let slice: &[CachedOwnerToken] = if !cached.complete && program_filter.is_none() {
        &cached.entries[..cached.all_prefix_len.min(cached.entries.len())]
    } else {
        &cached.entries[..]
    };
    let mut out = Vec::with_capacity(slice.len().min(limit));
    for entry in slice {
        if let Some(prog) = program_filter {
            if entry.program != prog {
                continue;
            }
        }
        if let Some(mint) = mint_filter {
            if entry.mint != *mint {
                continue;
            }
        }
        out.push(entry.clone());
        if out.len() >= limit {
            break;
        }
    }
    out
}

fn env_usize_opt(key: &str) -> Option<usize> {
    std::env::var(key)
        .ok()
        .and_then(|v| v.trim().parse::<usize>().ok())
        .filter(|&n| n > 0)
}

fn env_bool_opt(key: &str) -> Option<bool> {
    std::env::var(key).ok().and_then(|val| {
        match val.trim().to_ascii_lowercase().as_str() {
            "1" | "true" | "yes" => Some(true),
            "0" | "false" | "no" => Some(false),
            _ => None,
        }
    })
}

/// Env-gated bare-metal silicon knobs for RocksDB storage tuning.
#[derive(Debug, Clone, Copy, Default)]
struct DbSiliconTuning {
    /// Pin 100% of SST index + filter blocks in RAM for `accounts`, `owner_tokens`, and `owner_by_token`.
    pin_index_filter: bool,
    /// Enable `O_DIRECT` reads (`use_direct_reads = true`) to eliminate OS page-cache double-buffering.
    direct_reads: bool,
}

impl DbSiliconTuning {
    fn from_env() -> Self {
        Self {
            pin_index_filter: env_bool_opt("STATE_PIN_INDEX_FILTER").unwrap_or(false),
            direct_reads: env_bool_opt("STATE_DIRECT_READS").unwrap_or(false),
        }
    }
}

/// Options of a column family. The open store and the files that `fastload` writes outside of it use the same.
fn column_family_options(
    name: &str,
    block_cache: &Cache,
    is_prod: bool,
    tuning: DbSiliconTuning,
) -> Options {
    let primary_wb = if is_prod {
        256 * 1024 * 1024
    } else {
        16 * 1024 * 1024
    };
    let secondary_wb = if is_prod {
        64 * 1024 * 1024
    } else {
        8 * 1024 * 1024
    };
    let small_wb = if is_prod {
        16 * 1024 * 1024
    } else {
        4 * 1024 * 1024
    };

    // Their rows are large, or alike and many: they compress better in larger blocks, and need a smaller index.
    let is_history = [CF_TXS, CF_ADDR_SIGS].contains(&name);

    let make_cf_opts = |wb_size: usize,
                        bloom: bool,
                        prefix32: bool,
                        hash_data_block: bool,
                        hot_point_cf: bool,
                        bottommost_compression: DBCompressionType|
     -> Options {
        let mut opts = Options::default();
        opts.set_write_buffer_size(wb_size);
        opts.set_max_write_buffer_number(if is_prod { 4 } else { 2 });
        opts.set_memtable_huge_page_size(ROCKSDB_MEMTABLE_HUGE_PAGE_BYTES);
        opts.set_compression_type(DBCompressionType::Lz4);
        // Existing Zstd SST files remain transparently readable while newly compacted
        // hot point-lookup/index SSTs decompress ~5x faster with LZ4.
        opts.set_bottommost_compression_type(bottommost_compression);

        let mut block_opts = BlockBasedOptions::default();
        block_opts.set_block_cache(block_cache);
        if is_history {
            block_opts.set_block_size(16 * 1024);
        }
        if hot_point_cf && tuning.pin_index_filter {
            // Pin 100% of SST index + filter blocks permanently in TableReader RAM
            // (`max_open_files = -1`, `max_file_opening_threads = 16`), eliminating
            // index/filter cache misses on cold point lookups and prefix probes.
            block_opts.set_cache_index_and_filter_blocks(false);
        } else {
            // RocksDB 8.10 (librocksdb-sys 0.16) enables cache_index_and_filter_blocks_with_high_priority = true by default.
            block_opts.set_cache_index_and_filter_blocks(true);
            block_opts.set_pin_l0_filter_and_index_blocks_in_cache(true);
            block_opts.set_pin_top_level_index_and_filter(true);
        }
        if bloom {
            if hot_point_cf {
                // Hybrid Ribbon filter: fast Bloom for L0/L1, ~30% smaller Ribbon for L2+,
                // 100% backwards-compatible with existing Bloom SSTs via BuiltinFilterPolicy.
                block_opts.set_hybrid_ribbon_filter(10.0, 2);
            } else {
                block_opts.set_bloom_filter(10.0, false);
            }
        }
        if hash_data_block {
            block_opts.set_data_block_index_type(DataBlockIndexType::BinaryAndHash);
            block_opts.set_data_block_hash_ratio(0.75);
        }
        if prefix32 {
            opts.set_prefix_extractor(SliceTransform::create_fixed_prefix(32));
            opts.set_memtable_prefix_bloom_ratio(0.1);
            block_opts.set_whole_key_filtering(false);
        }
        opts.set_block_based_table_factory(&block_opts);
        opts
    };

    match name {
        CF_ACCOUNTS => make_cf_opts(primary_wb, true, false, true, true, DBCompressionType::Lz4),
        CF_OWNER_TOKENS => make_cf_opts(secondary_wb, true, true, false, true, DBCompressionType::Lz4),
        CF_OWNER_BY_TOKEN => make_cf_opts(secondary_wb, true, false, true, true, DBCompressionType::Lz4),
        CF_BLOCKS => make_cf_opts(secondary_wb, false, false, false, false, DBCompressionType::Zstd),
        CF_TXS => make_cf_opts(primary_wb, true, false, false, false, DBCompressionType::Zstd),
        CF_ADDR_SIGS => make_cf_opts(secondary_wb, true, true, false, false, DBCompressionType::Zstd),
        CF_EFFECTS => {
            let mut opts = make_cf_opts(secondary_wb, false, false, false, false, DBCompressionType::None);
            // Its rows are packed already.
            opts.set_compression_type(DBCompressionType::None);
            opts
        }
        CF_EPOCH_STAKES | CF_PROOFS => {
            make_cf_opts(small_wb, true, false, false, false, DBCompressionType::Lz4)
        }
        CF_LEAVES => {
            let mut opts = make_cf_opts(secondary_wb, true, false, false, false, DBCompressionType::Zstd);
            opts.set_compression_type(DBCompressionType::Zstd);
            // No file is ever written again. The oldest ones go as they are, once all of them together are too large.
            let mut ring = FifoCompactOptions::default();
            ring.set_max_table_files_size(LEAVES_BYTES);
            opts.set_compaction_style(DBCompactionStyle::Fifo);
            opts.set_fifo_compaction_options(&ring);
            // Hundreds of files are how it should be. RocksDB would take them for a merge that is behind, from the eighth
            // on and for ever.
            opts.set_level_zero_file_num_compaction_trigger(i32::MAX / 2);
            opts
        }
        CF_PROGRAM_ACCOUNTS | CF_MINT_HOLDERS | CF_FIELDS => {
            make_cf_opts(secondary_wb, true, true, false, true, DBCompressionType::Lz4)
        }
        // CF_DIRTY_SLOTS, CF_META
        _ => make_cf_opts(small_wb, false, false, false, false, DBCompressionType::Lz4),
    }
}

/// Decodes `(lamports, slot, sure, stale)` directly from the fixed 67-byte bincode 1.x header of
/// `StoredAccount` without heap-allocating `data: Vec<u8>`.
#[inline]
fn decode_account_balance_header(raw: &[u8]) -> Result<(u64, u64, bool, bool)> {
    if raw.len() < STORED_ACCOUNT_HEADER_BYTES {
        bail!(
            "failed to decode StoredAccount header: truncated ({} < {STORED_ACCOUNT_HEADER_BYTES} bytes)",
            raw.len()
        );
    }
    let exec_byte = raw[48];
    let sure_byte = raw[57];
    let stale_byte = raw[58];
    if exec_byte > 1 || sure_byte > 1 || stale_byte > 1 {
        bail!("failed to decode StoredAccount header: invalid bool tag");
    }
    let data_len = u64::from_le_bytes(raw[59..67].try_into().unwrap());
    let expected_len = (STORED_ACCOUNT_HEADER_BYTES as u64)
        .checked_add(data_len)
        .ok_or_else(|| anyhow!("failed to decode StoredAccount header: data_len overflow"))?;
    if raw.len() as u64 != expected_len {
        bail!(
            "failed to decode StoredAccount header: length mismatch ({} != {expected_len})",
            raw.len()
        );
    }
    let slot = u64::from_le_bytes(raw[0..8].try_into().unwrap());
    let lamports = u64::from_le_bytes(raw[8..16].try_into().unwrap());
    Ok((lamports, slot, sure_byte != 0, stale_byte != 0))
}

/// Determines whether RocksDB flush/compaction should use `O_DIRECT`.
///
/// Honors `STATE_DIRECT_IO_COMPACTION=1|true` or `0|false` explicitly; otherwise enables it only
/// on Linux production stores backed by direct-IO-capable filesystems (skipping tmpfs/WSL/unit tests).
fn should_use_direct_io_for_compaction(path: &Path, is_prod: bool) -> bool {
    if let Ok(val) = std::env::var("STATE_DIRECT_IO_COMPACTION") {
        let norm = val.trim().to_ascii_lowercase();
        if matches!(norm.as_str(), "1" | "true" | "yes") {
            return true;
        }
        if matches!(norm.as_str(), "0" | "false" | "no") {
            return false;
        }
    }
    if !is_prod || cfg!(test) {
        return false;
    }
    #[cfg(target_os = "linux")]
    {
        !is_non_direct_io_linux_fs(path)
    }
    #[cfg(not(target_os = "linux"))]
    {
        let _ = path;
        false
    }
}

#[cfg(target_os = "linux")]
fn is_non_direct_io_linux_fs(path: &Path) -> bool {
    let canonical = std::fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
    let target = canonical.to_string_lossy();
    let Ok(mounts) = std::fs::read_to_string("/proc/mounts") else {
        return true;
    };
    let mut best_len = 0usize;
    let mut best_fstype = "";
    for line in mounts.lines() {
        let mut parts = line.split_whitespace();
        let _dev = parts.next();
        let Some(mount_point) = parts.next() else {
            continue;
        };
        let Some(fstype) = parts.next() else {
            continue;
        };
        let matches_mount = if mount_point == "/" {
            target.starts_with('/')
        } else {
            target.as_ref() == mount_point
                || (target.starts_with(mount_point)
                    && target.as_bytes().get(mount_point.len()) == Some(&b'/'))
        };
        if matches_mount && mount_point.len() >= best_len {
            best_len = mount_point.len();
            best_fstype = fstype;
        }
    }
    matches!(
        best_fstype,
        "" | "tmpfs" | "ramfs" | "9p" | "drvfs" | "wslfs" | "overlay" | "fuse" | "fuseblk"
    )
}

#[inline]
fn approx_prestate_entry_bytes(prev: &Option<AccountRow>) -> usize {
    match prev {
        Some(acct) => 160usize.saturating_add(acct.data.len()),
        None => 64,
    }
}

/// Bounded rolling in-memory undo ring capturing the pre-mutation `AccountRow` for each modified
/// account across the most recent 256 slots (capped at 64 MiB) to enable exact pre-state replay
/// for `/v1/trace/:sig`.
struct PrestateUndoRing {
    /// `slot -> (pubkey -> Option<AccountRow>)` storing the FIRST pre-state observed in `slot`.
    by_slot: BTreeMap<u64, HashMap<[u8; 32], Option<AccountRow>>>,
    /// Secondary index mapping `pubkey -> sorted slots` for O(log k) pre-state queries.
    pubkey_slots: HashMap<[u8; 32], BTreeSet<u64>>,
    /// Highest slot evicted due to the 256-slot or 64 MiB cap.
    evicted_through_slot: u64,
    approx_bytes: usize,
    max_slots: usize,
    max_bytes: usize,
}

impl PrestateUndoRing {
    fn new(max_slots: usize, max_bytes: usize) -> Self {
        Self {
            by_slot: BTreeMap::new(),
            pubkey_slots: HashMap::new(),
            evicted_through_slot: 0,
            approx_bytes: 0,
            max_slots: max_slots.max(1),
            max_bytes: max_bytes.max(1024),
        }
    }

    fn record(&mut self, slot: u64, pubkey: [u8; 32], prev: Option<AccountRow>) {
        if slot == 0 || slot <= self.evicted_through_slot {
            return;
        }
        if let Some(ref acct) = prev {
            if acct.data.len() > PRESTATE_MAX_SINGLE_ACCOUNT_BYTES {
                return;
            }
        }
        let entry_bytes = approx_prestate_entry_bytes(&prev);
        if entry_bytes > self.max_bytes {
            return;
        }

        // Preserve the earliest pre-state captured before any overwrite in `slot`.
        if self
            .by_slot
            .get(&slot)
            .is_some_and(|m| m.contains_key(&pubkey))
        {
            return;
        }

        // If this single slot alone would exceed `max_bytes`, skip further growth for this slot.
        if self.by_slot.len() == 1
            && self.by_slot.contains_key(&slot)
            && self.approx_bytes.saturating_add(entry_bytes) > self.max_bytes
        {
            return;
        }

        self.by_slot.entry(slot).or_default().insert(pubkey, prev);
        self.pubkey_slots.entry(pubkey).or_default().insert(slot);
        self.approx_bytes = self.approx_bytes.saturating_add(entry_bytes);
        self.evict_to_bounds();
    }

    fn evict_to_bounds(&mut self) {
        loop {
            let Some(&newest_slot) = self.by_slot.keys().next_back() else {
                break;
            };
            let Some(&oldest_slot) = self.by_slot.keys().next() else {
                break;
            };
            let exceeds_count = self.by_slot.len() > self.max_slots;
            let exceeds_span = self.by_slot.len() > 1
                && newest_slot.saturating_sub(oldest_slot) >= self.max_slots as u64;
            let exceeds_bytes = self.by_slot.len() > 1 && self.approx_bytes > self.max_bytes;
            if !exceeds_count && !exceeds_span && !exceeds_bytes {
                break;
            }
            if let Some((evicted_slot, evicted_map)) = self.by_slot.pop_first() {
                self.evicted_through_slot = self.evicted_through_slot.max(evicted_slot);
                for (pk, val) in evicted_map {
                    self.approx_bytes = self
                        .approx_bytes
                        .saturating_sub(approx_prestate_entry_bytes(&val));
                    if let Some(slots) = self.pubkey_slots.get_mut(&pk) {
                        slots.remove(&evicted_slot);
                        if slots.is_empty() {
                            self.pubkey_slots.remove(&pk);
                        }
                    }
                }
            } else {
                break;
            }
        }
    }

    /// Returns `Some(prev_opt)` for the earliest recorded overwrite of `pubkey` at or after `slot`
    /// (which is the exact pre-state of `pubkey` entering `slot`), or `None` if `slot` was evicted
    /// or `pubkey` was untouched at or after `slot`.
    fn get_at_slot(&self, pubkey: &[u8; 32], slot: u64) -> Option<Option<AccountRow>> {
        if slot == 0 || slot <= self.evicted_through_slot {
            return None;
        }
        let slots = self.pubkey_slots.get(pubkey)?;
        let &first_slot = slots.range(slot..).next()?;
        self.by_slot.get(&first_slot)?.get(pubkey).cloned()
    }
}

#[derive(Clone)]
struct CachedAltTable {
    account: Arc<StoredAccount>,
    addresses: Arc<Vec<[u8; 32]>>,
}

#[inline]
fn parse_alt_addresses(acct: &StoredAccount) -> Option<Vec<[u8; 32]>> {
    if acct.owner != ALT_PROGRAM_ID
        || acct.data.len() < ALT_ACCOUNT_HEADER_LEN
        || (acct.data.len() - ALT_ACCOUNT_HEADER_LEN) % 32 != 0
    {
        return None;
    }
    let num_entries = (acct.data.len() - ALT_ACCOUNT_HEADER_LEN) / 32;
    let mut addrs = Vec::with_capacity(num_entries);
    for i in 0..num_entries {
        let off = ALT_ACCOUNT_HEADER_LEN + i * 32;
        let mut pk = [0u8; 32];
        pk.copy_from_slice(&acct.data[off..off + 32]);
        addrs.push(pk);
    }
    Some(addrs)
}

struct AltTableCacheEntry {
    value: Option<CachedAltTable>,
    gen: u64,
}

struct AltTableShard {
    entries: HashMap<[u8; 32], AltTableCacheEntry>,
    fifo: VecDeque<([u8; 32], u64)>,
    next_gen: u64,
    write_epoch: u64,
}

impl AltTableShard {
    fn new() -> Self {
        Self {
            entries: HashMap::new(),
            fifo: VecDeque::new(),
            next_gen: 1,
            write_epoch: 0,
        }
    }

    #[inline]
    fn prune_front_tombstones(&mut self, max_steps: usize) {
        for _ in 0..max_steps {
            let Some(&(k, g)) = self.fifo.front() else {
                break;
            };
            if self.entries.get(&k).is_some_and(|e| e.gen == g) {
                break;
            }
            self.fifo.pop_front();
        }
    }
}

/// Dedicated 64-shard epoch-fenced in-RAM cache for v0 Address Lookup Table (`CF_ACCOUNTS` ALT)
/// lookups so repeated ALT reads across 400+ transactions in the same block hit RAM in nanoseconds
/// and are never evicted by ordinary account churn in `HotAccountCache`.
struct AltTableCache {
    shards: Box<[RwLock<AltTableShard>; ALT_CACHE_SHARDS]>,
}

impl AltTableCache {
    fn new() -> Self {
        let vec: Vec<RwLock<AltTableShard>> = (0..ALT_CACHE_SHARDS)
            .map(|_| RwLock::new(AltTableShard::new()))
            .collect();
        let shards: Box<[RwLock<AltTableShard>; ALT_CACHE_SHARDS]> = vec
            .into_boxed_slice()
            .try_into()
            .unwrap_or_else(|_| unreachable!("exact AltTableCache shard count"));
        Self { shards }
    }

    #[inline]
    fn shard(&self, key: &[u8; 32]) -> &RwLock<AltTableShard> {
        &self.shards[cache_shard_index(key, ALT_CACHE_SHARD_MASK)]
    }

    #[inline]
    fn get_or_epoch(&self, key: &[u8; 32]) -> CacheLookup<Option<CachedAltTable>> {
        let guard = self.shard(key).read();
        if let Some(entry) = guard.entries.get(key) {
            CacheLookup::Hit(entry.value.clone())
        } else {
            CacheLookup::Miss(guard.write_epoch)
        }
    }

    fn insert_if_epoch_matches(
        &self,
        key: [u8; 32],
        value: Option<CachedAltTable>,
        expected_epoch: u64,
    ) {
        let mut guard = self.shard(&key).write();
        if guard.write_epoch != expected_epoch {
            return;
        }
        guard.entries.remove(&key);
        while guard.entries.len() >= ALT_CACHE_MAX_ENTRIES_PER_SHARD {
            let Some((old_key, old_gen)) = guard.fifo.pop_front() else {
                guard.entries.clear();
                break;
            };
            if guard.entries.get(&old_key).is_some_and(|e| e.gen == old_gen) {
                guard.entries.remove(&old_key);
            }
        }
        guard.prune_front_tombstones(4);
        let gen = guard.next_gen;
        guard.next_gen = guard.next_gen.wrapping_add(1);
        guard.entries.insert(key, AltTableCacheEntry { value, gen });
        guard.fifo.push_back((key, gen));
    }

    #[inline]
    fn invalidate(&self, key: &[u8; 32]) {
        let mut guard = self.shard(key).write();
        guard.write_epoch = guard.write_epoch.wrapping_add(1);
        if guard.entries.remove(key).is_some() {
            if guard.entries.is_empty() {
                guard.fifo.clear();
            } else {
                guard.prune_front_tombstones(2);
            }
        }
    }

    fn put_write_through(&self, key: [u8; 32], value: Option<CachedAltTable>) {
        let mut guard = self.shard(&key).write();
        guard.write_epoch = guard.write_epoch.wrapping_add(1);
        guard.entries.remove(&key);
        while guard.entries.len() >= ALT_CACHE_MAX_ENTRIES_PER_SHARD {
            let Some((old_key, old_gen)) = guard.fifo.pop_front() else {
                guard.entries.clear();
                break;
            };
            if guard.entries.get(&old_key).is_some_and(|e| e.gen == old_gen) {
                guard.entries.remove(&old_key);
            }
        }
        guard.prune_front_tombstones(4);
        let gen = guard.next_gen;
        guard.next_gen = guard.next_gen.wrapping_add(1);
        guard.entries.insert(key, AltTableCacheEntry { value, gen });
        guard.fifo.push_back((key, gen));
    }
}

#[derive(Default)]
struct PendingAltReindex {
    by_alt: HashMap<[u8; 32], Vec<[u8; 64]>>,
    fifo: VecDeque<([u8; 32], [u8; 64])>,
}

impl PendingAltReindex {
    fn record(&mut self, alt_pubkey: [u8; 32], sig: [u8; 64]) {
        let bucket = self.by_alt.entry(alt_pubkey).or_default();
        if bucket.contains(&sig) {
            return;
        }
        while self.fifo.len() >= PENDING_ALT_REINDEX_MAX_ENTRIES {
            let Some((old_alt, old_sig)) = self.fifo.pop_front() else {
                break;
            };
            if let Some(old_bucket) = self.by_alt.get_mut(&old_alt) {
                if let Some(pos) = old_bucket.iter().position(|s| *s == old_sig) {
                    old_bucket.swap_remove(pos);
                }
                if old_bucket.is_empty() {
                    self.by_alt.remove(&old_alt);
                }
            }
        }
        self.by_alt.entry(alt_pubkey).or_default().push(sig);
        self.fifo.push_back((alt_pubkey, sig));
    }

    fn take_for_alts(&mut self, alt_pubkeys: &[[u8; 32]]) -> Vec<[u8; 64]> {
        let mut out = Vec::new();
        let mut seen = HashSet::new();
        for alt in alt_pubkeys {
            if let Some(sigs) = self.by_alt.remove(alt) {
                for sig in sigs {
                    if seen.insert(sig) {
                        out.push(sig);
                    }
                }
            }
        }
        if !out.is_empty() {
            while let Some((head_alt, _)) = self.fifo.front() {
                if self.by_alt.contains_key(head_alt) {
                    break;
                }
                self.fifo.pop_front();
            }
        }
        out
    }
}

/// Where account rows come from decides which one wins.
#[derive(Clone, Copy, PartialEq, Eq)]
enum RowSource {
    /// Single rows, as given.
    Live,
    /// The full snapshot in any order: the row with the higher slot stays. Without WAL.
    FullSnapshot,
    /// A layer with this slot: it wins over every row that is not newer than the layer itself, whatever
    /// slot that row has. `first` is the slot from which on rows are known to come from a layer.
    Layer { slot: u64, first: u64 },
}

/// How a layer follows the exact slot X, the best one last.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum Fit {
    /// Not at all: only what it lists would be exact after it.
    StartsOver,
    /// Its base is above X. Only the recorded blocks tell what was written in between, and not the values.
    Above,
    /// Its base is below the full snapshot. An account that only the full one has could have been opened
    /// after this base, and then the layer does not say that it was closed. Thousands would be in doubt.
    Below,
    /// Its base is between the full snapshot and X, but not one of ours. Fewer would be in doubt.
    Beside,
    /// Its base is X, or one that we have followed, the full snapshot itself included.
    Clean,
}

/// What [`StateDb::apply_layer`] did.
#[derive(Debug, Clone, Default)]
pub struct LayerReport {
    pub accounts: usize,
    /// Accounts whose value was new.
    pub changed: usize,
    /// All accounts whose rows were written, so everything that has changed is in it.
    pub news: Vec<Key>,
    /// Accounts that are closed because the layer does not list them any more.
    pub closed: usize,
    /// Accounts in doubt because the layer does not list them any more, and we do not know that they were opened after
    /// its base.
    pub silent: usize,
    /// Accounts that the layer lists although they are as they were at its base.
    pub as_before: usize,
    /// Changed accounts that no recorded block between the two layers had named, if that could be told.
    pub untold: Vec<Key>,
    /// Accounts in doubt after the layer.
    pub lost: usize,
    /// The recorded blocks name everything that was written between the two layers.
    pub told: bool,
    /// Only what the layer lists is exact, because it does not follow the one before.
    pub started_over: bool,
    /// From the start until readers saw the new exact slot.
    pub visible: Duration,
    /// From then until all rows were written.
    pub written: Duration,
}

/// Reads the exact slot and what belongs to it.
fn load_view(db: &DB) -> Result<View> {
    let cf_meta = db
        .cf_handle(CF_META)
        .ok_or_else(|| anyhow!("missing meta column family"))?;
    let state = db.get_cf(&cf_meta, META_EXACT)?.unwrap_or_default();
    let numbers: Vec<u64> = state
        .chunks_exact(8)
        .map(|n| u64::from_le_bytes(n.try_into().unwrap()))
        .collect();
    let [slot, first, full, steps @ ..] = &numbers[..] else {
        return Ok(View::default());
    };
    let steps = steps.chunks_exact(2).map(|step| Step {
        base: step[0],
        slot: step[1],
    });
    let lost = db.get_cf(&cf_meta, META_EXACT_LOST)?.unwrap_or_default();
    let lost = lost.chunks_exact(40).map(|row| {
        let since = u64::from_le_bytes(row[32..].try_into().unwrap());
        (Key::try_from(&row[..32]).unwrap(), since)
    });
    Ok(View {
        slot: *slot,
        first: *first,
        full: *full,
        steps: Arc::new(steps.collect()),
        lost: Arc::new(lost.collect()),
        ..View::default()
    })
}

fn layer_keys_row(base: u64, slot: u64, part: u32) -> [u8; 21] {
    let mut row = [LAYER_KEYS; 21];
    row[1..9].copy_from_slice(&base.to_be_bytes());
    row[9..17].copy_from_slice(&slot.to_be_bytes());
    row[17..21].copy_from_slice(&part.to_be_bytes());
    row
}

/// The addresses that an instruction of the address table program appends, if it does.
fn appended_addresses(data: &[u8]) -> Option<Vec<Key>> {
    if data.get(0..4)? != 2u32.to_le_bytes() {
        return None;
    }
    let count = u64::from_le_bytes(data.get(4..12)?.try_into().unwrap()) as usize;
    let addresses = data[12..].chunks_exact(32).take(count);
    Some(addresses.map(|k| k.try_into().unwrap()).collect())
}

/// Threads of its own for the rows of a layer, so that reads of the RPC never wait behind them.
fn layer_pool() -> &'static rayon::ThreadPool {
    static POOL: OnceLock<rayon::ThreadPool> = OnceLock::new();
    POOL.get_or_init(|| {
        rayon::ThreadPoolBuilder::new()
            .num_threads(8)
            .thread_name(|i| format!("layer-{i}"))
            .build()
            .expect("failed to build the layer pool")
    })
}

/// Where a recorded transaction is, and how it ended.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TxStatus {
    pub slot: u64,
    /// Its place in the block.
    pub place: u32,
    /// Whether two others have told how it ended.
    pub verified: bool,
    pub err: Option<String>,
}

/// Thread-safe RocksDB NVMe state and archive engine backing Level 3 Blood RPC.
pub struct StateDb {
    /// What is exactly right, and at which slot.
    exact: ExactState,
    layer_lock: Mutex<()>,
    db: Arc<DB>,
    path: PathBuf,
    account_set: fastload::AccountSet,
    /// Transactions and signature lists, see `history.rs`.
    history: history::History,
    account_write_lock: Mutex<()>,
    block_write_lock: Mutex<()>,
    proof_write_lock: Mutex<()>,
    /// Block heights along the recorded blocks, see `height.rs`.
    chain: height::Chain,
    /// How the recorded transactions ended, see `results.rs`.
    told: results::Told,
    /// Up to this slot it is settled what the transactions did, see `effects.rs`.
    judged: AtomicU64,
    /// Whether the accounts of the engine count for nothing at the moment, see `effects.rs`.
    engine_wrong: AtomicBool,
    /// What the engine says of the newest blocks before that, see `effects/first_word.rs`.
    first_words: effects::FirstWords,
    hot_accounts: HotAccountCache,
    alt_cache: AltTableCache,
    pending_alt_reindex: RwLock<PendingAltReindex>,
    mint_decimals: MintDecimalsCache,
    owner_tokens_cache: OwnerTokenIndexCache,
    prestate_ring: RwLock<PrestateUndoRing>,
    dirty_seq: AtomicU64,
    snapshot_ready: AtomicBool,
    stake_vote_mirrored: AtomicBool,
    indexes_ready: AtomicBool,
    empty_holders: AtomicBool,
    /// The places of `fields.rs` that are listed, a bit for each.
    fields: AtomicU64,
    calls: Mutex<fields::Calls>,
    last_window: Mutex<LastWindow>,
    snapshot_slot: AtomicU64,
    indexed_slot: AtomicU64,
    latest_proof_slot: AtomicU64,
    proofs_count: AtomicU64,
    /// No proof and no shred leaves are left below this slot. Changed only under `proof_write_lock`.
    proofs_from: AtomicU64,
    accounts_count: AtomicU64,
    owner_tokens_count: AtomicU64,
    blocks_count: AtomicU64,
    txs_count: AtomicU64,
    sigs_count: AtomicU64,
    #[cfg(test)]
    owner_token_rocksdb_scans: AtomicU64,
    #[cfg(test)]
    alt_cache_rocksdb_misses: AtomicU64,
}

impl StateDb {
    /// Opens or creates the RocksDB state store at `path` with a lock-free HyperClockCache sized to `cache_mb` MiB.
    pub fn open(path: &Path, cache_mb: usize) -> Result<Self> {
        Self::open_with_tuning(path, cache_mb, DbSiliconTuning::from_env())
    }

    fn open_with_tuning(path: &Path, cache_mb: usize, tuning: DbSiliconTuning) -> Result<Self> {
        std::fs::create_dir_all(path)
            .with_context(|| format!("failed to create state db dir {}", path.display()))?;

        let is_prod = cache_mb >= 256;
        let cache_bytes = cache_mb.max(8) * 1024 * 1024;
        // AutoHyperClockCache (estimated_entry_charge = 0) eliminates LRU mutex contention under concurrent NVMe point reads.
        let block_cache = Cache::new_hyper_clock_cache(cache_bytes, 0);

        let cpus = std::thread::available_parallelism()
            .map(|n| n.get() as i32)
            .unwrap_or(8);

        let mut db_opts = Options::default();
        db_opts.create_if_missing(true);
        db_opts.create_missing_column_families(true);
        db_opts.increase_parallelism(cpus);
        // Isolate background compaction from live RPC P99 tail latency.
        db_opts.set_max_background_jobs(4);
        db_opts.set_ratelimiter(256 * 1024 * 1024, 100_000, 10);
        db_opts.set_bytes_per_sync(1024 * 1024);
        db_opts.set_wal_bytes_per_sync(1024 * 1024);
        if should_use_direct_io_for_compaction(path, is_prod) {
            db_opts.set_use_direct_io_for_flush_and_compaction(true);
        }
        if tuning.direct_reads {
            // Eliminate OS page-cache double-buffering so bare-metal DDR5 goes 100% to HyperClockCache + HotAccountCache.
            db_opts.set_use_direct_reads(true);
        }
        // Keep all SST table readers open to eliminate TableCache eviction thrashing on NVMe,
        // and parallelize startup SST opening (crucial when pinning index+filter blocks in RAM).
        db_opts.set_max_open_files(-1);
        db_opts.set_max_file_opening_threads(16);
        db_opts.set_memtable_huge_page_size(ROCKSDB_MEMTABLE_HUGE_PAGE_BYTES);
        db_opts.set_allow_concurrent_memtable_write(true);
        db_opts.set_enable_write_thread_adaptive_yield(true);
        // Cap total WAL footprint so low-volume column families flush cleanly
        // and never accumulate unbounded WAL files across multi-week uptimes.
        let max_wal_bytes: u64 = if cache_mb >= 512 {
            2 * 1024 * 1024 * 1024
        } else {
            64 * 1024 * 1024
        };
        db_opts.set_max_total_wal_size(max_wal_bytes);
        // The rows go into the log as they are, and that was a fifth of all that is written to the disk. Packed it is a
        // sixth of its size, for 8 ms of one core a block. Every version can read it, whether it packs its own or not.
        db_opts.set_wal_compression_type(DBCompressionType::Zstd);

        let cf_options = fastload::CfOptions {
            block_cache,
            is_prod,
            tuning,
        };
        let families = fastload::families_to_open(&db_opts, path);
        let cf_descriptors = families
            .iter()
            .map(|name| ColumnFamilyDescriptor::new(name, cf_options.of(name)));

        let db = DB::open_cf_descriptors(&db_opts, path, cf_descriptors)
            .with_context(|| format!("failed to open rocksdb at {}", path.display()))?;
        let history = history::History::open(&db, cf_options.clone(), &families)?;
        let account_set = fastload::AccountSet::open(&db, cf_options)?;

        let (first_proof_slot, latest_proof_slot, proofs_count) = count_block_proofs(&db)?;
        delete_old_leaves(&db, latest_proof_slot)?;

        let (
            snapshot_ready,
            stake_vote_mirrored,
            indexes_ready,
            snapshot_slot,
            indexed_slot,
            accounts_count,
            owner_tokens_count,
            blocks_count,
            txs_count,
            sigs_count,
        ) = {
            let cf_meta = db
                .cf_handle(CF_META)
                .ok_or_else(|| anyhow!("missing meta column family"))?;

            let read_u64 = |key: &[u8]| -> Result<u64> {
                match db.get_cf(&cf_meta, key)? {
                    Some(v) if v.len() == 8 => {
                        Ok(u64::from_le_bytes(v.as_slice().try_into().unwrap()))
                    }
                    _ => Ok(0),
                }
            };
            let read_bool = |key: &[u8]| -> Result<bool> {
                match db.get_cf(&cf_meta, key)? {
                    Some(v) if !v.is_empty() => Ok(v[0] != 0),
                    _ => Ok(false),
                }
            };

            (
                read_bool(META_SNAPSHOT_READY)?,
                read_bool(META_STAKE_VOTE_MIRRORED)?,
                read_bool(META_INDEXES_READY)?,
                read_u64(META_SNAPSHOT_SLOT)?,
                read_u64(META_INDEXED_SLOT)?,
                read_u64(META_ACCOUNTS_COUNT)?,
                read_u64(META_OWNER_TOKENS_COUNT)?,
                read_u64(META_BLOCKS_COUNT)?,
                read_u64(META_TXS_COUNT)?,
                read_u64(META_SIGS_COUNT)?,
            )
        };

        let (empty_holders, fields) = {
            let meta = db.cf_handle(CF_META).ok_or_else(|| anyhow!("missing meta column family"))?;
            let accounts = db
                .cf_handle(account_set.name_of(CF_ACCOUNTS))
                .ok_or_else(|| anyhow!("missing accounts column family"))?;
            // Whatever comes into a new store is listed from the beginning.
            let is_new = db.iterator_cf(&accounts, IteratorMode::Start).next().is_none();
            if is_new {
                db.put_cf(&meta, META_EMPTY_HOLDERS, [1u8])?;
            }
            let empty_holders = db.get_cf(&meta, META_EMPTY_HOLDERS)?.as_deref() == Some(&[1]);
            (empty_holders, fields::Fields::load(&db, &meta, is_new)?)
        };

        let chain = height::Chain::load(&db)?;
        let told = results::Told::default();
        let exact = ExactState::new(load_view(&db)?);

        let hot_cache_mb = env_usize_opt("STATE_HOT_CACHE_MB").unwrap_or(HOT_ACCOUNT_DEFAULT_MB);
        let owner_token_cache_mb = env_usize_opt("STATE_OWNER_TOKEN_CACHE_MB").unwrap_or_else(|| {
            if hot_cache_mb >= 2048 {
                512
            } else {
                128
            }
        });

        let opened = Self {
            exact,
            layer_lock: Mutex::new(()),
            db: Arc::new(db),
            path: path.to_path_buf(),
            account_set,
            history,
            account_write_lock: Mutex::new(()),
            block_write_lock: Mutex::new(()),
            proof_write_lock: Mutex::new(()),
            chain,
            told,
            judged: AtomicU64::new(0),
            engine_wrong: AtomicBool::new(false),
            first_words: Default::default(),
            hot_accounts: HotAccountCache::new_with_budget_mb(hot_cache_mb),
            alt_cache: AltTableCache::new(),
            pending_alt_reindex: RwLock::new(PendingAltReindex::default()),
            mint_decimals: MintDecimalsCache::new(),
            owner_tokens_cache: OwnerTokenIndexCache::new_with_budget_mb(owner_token_cache_mb),
            prestate_ring: RwLock::new(PrestateUndoRing::new(
                PRESTATE_RING_MAX_SLOTS,
                PRESTATE_RING_MAX_BYTES,
            )),
            dirty_seq: AtomicU64::new(0),
            snapshot_ready: AtomicBool::new(snapshot_ready),
            stake_vote_mirrored: AtomicBool::new(stake_vote_mirrored),
            indexes_ready: AtomicBool::new(indexes_ready),
            empty_holders: AtomicBool::new(empty_holders),
            fields: AtomicU64::new(fields.0),
            calls: Mutex::default(),
            last_window: Mutex::default(),
            snapshot_slot: AtomicU64::new(snapshot_slot),
            indexed_slot: AtomicU64::new(indexed_slot),
            latest_proof_slot: AtomicU64::new(latest_proof_slot),
            proofs_count: AtomicU64::new(proofs_count),
            proofs_from: AtomicU64::new(first_proof_slot),
            accounts_count: AtomicU64::new(accounts_count),
            owner_tokens_count: AtomicU64::new(owner_tokens_count),
            blocks_count: AtomicU64::new(blocks_count),
            txs_count: AtomicU64::new(txs_count),
            sigs_count: AtomicU64::new(sigs_count),
            #[cfg(test)]
            owner_token_rocksdb_scans: AtomicU64::new(0),
            #[cfg(test)]
            alt_cache_rocksdb_misses: AtomicU64::new(0),
        };
        opened.load_marks()?;
        Ok(opened)
    }

    #[inline]
    fn cf(&self, name: &str) -> Result<Arc<BoundColumnFamily<'_>>> {
        self.db
            .cf_handle(self.account_set.name_of(name))
            .ok_or_else(|| anyhow!("missing column family: {name}"))
    }

    /// Records the pre-mutation state (`prev`) of `pubkey` before its first write in `slot`
    /// inside the bounded rolling Pre-State Undo Ring (last 256 slots / 64 MiB).
    pub fn record_account_prestate(
        &self,
        slot: u64,
        pubkey: [u8; 32],
        prev: Option<AccountRow>,
    ) {
        if slot == 0 {
            return;
        }
        self.prestate_ring.write().record(slot, pubkey, prev);
    }

    /// Queries the bounded rolling Pre-State Undo Ring for `pubkey` entering `slot`.
    ///
    /// Returns `Some(prev_opt)` if we recorded the pre-state of `pubkey` at or right before `slot`,
    /// or `None` if `slot` has been evicted from the 256-slot window or `pubkey` was untouched.
    pub fn get_account_prestate_at_slot(
        &self,
        pubkey: &[u8; 32],
        slot: u64,
    ) -> Option<Option<AccountRow>> {
        self.prestate_ring.read().get_at_slot(pubkey, slot)
    }

    /// A lookup table. Once it is closed, with the last that it had: no other one can ever have the same address.
    fn load_alt_table_cached(&self, key: &[u8; 32]) -> Option<CachedAltTable> {
        let read = |account: Arc<StoredAccount>| {
            let addresses = Arc::new(parse_alt_addresses(&account)?);
            Some(CachedAltTable { account, addresses })
        };
        // If the layer has closed it, the stored row still has it.
        let newest = self.exact.view.load().layer.as_ref().and_then(|layer| layer.row(key));
        if let Some(table) = newest.and_then(|row| read(Arc::new(row))) {
            return Some(table);
        }
        let epoch_before = match self.alt_cache.get_or_epoch(key) {
            CacheLookup::Hit(entry) => return entry,
            CacheLookup::Miss(epoch) => epoch,
        };

        let acct_opt = match self.hot_accounts.get_cached(key) {
            Some(cached) => cached,
            None => {
                #[cfg(test)]
                self.alt_cache_rocksdb_misses.fetch_add(1, Ordering::Relaxed);
                let cf = self.cf(CF_ACCOUNTS).ok()?;
                match self.db.get_pinned_cf(&cf, key).ok()? {
                    Some(raw) => bincode::deserialize::<StoredAccount>(raw.as_ref())
                        .ok()
                        .map(Arc::new),
                    None => None,
                }
            }
        };

        let cached = acct_opt.and_then(&read).or_else(|| read(Arc::new(self.closed_table(key)?)));
        self.alt_cache
            .insert_if_epoch_matches(*key, cached.clone(), epoch_before);
        cached
    }

    /// Nanosecond in-RAM lookup of parsed v0 Address Lookup Table entries (`Arc<Vec<[u8; 32]>>`).
    #[inline]
    pub(crate) fn get_alt_table_cached(&self, key: &[u8; 32]) -> Option<Arc<Vec<[u8; 32]>>> {
        self.load_alt_table_cached(key).map(|entry| entry.addresses)
    }

    /// Fast in-RAM lookup of a v0 Address Lookup Table `StoredAccount` backed by the dedicated
    /// 64-shard `AltTableCache` so repeated ALT reads across 400+ block txs never hit RocksDB.
    #[inline]
    pub(crate) fn get_alt_stored_account_cached(&self, key: &[u8; 32]) -> Option<StoredAccount> {
        self.load_alt_table_cached(key)
            .map(|entry| (*entry.account).clone())
    }

    /// Records a transaction signature whose v0 ALT table was absent or unextended at block arrival
    /// so its missing `CF_ADDR_SIGS` keys are automatically backfilled once the ALT hydrates.
    #[inline]
    pub(crate) fn record_pending_alt_reindex(&self, alt_pubkey: [u8; 32], sig: [u8; 64]) {
        self.pending_alt_reindex.write().record(alt_pubkey, sig);
    }

    /// Re-indexes `CF_ADDR_SIGS` for all pending transactions that referenced any newly hydrated
    /// or extended Address Lookup Table in `alt_pubkeys`.
    pub fn reindex_txs_for_hydrated_alts(&self, alt_pubkeys: &[[u8; 32]]) -> Result<usize> {
        if alt_pubkeys.is_empty() {
            return Ok(0);
        }
        let pending_sigs = self.pending_alt_reindex.write().take_for_alts(alt_pubkeys);
        if pending_sigs.is_empty() {
            return Ok(0);
        }

        let _guard = self
            .block_write_lock
            .lock()
            .map_err(|_| anyhow!("state db block write lock poisoned"))?;

        let raw_txs = self.tx_rows(&pending_sigs)?;

        let mut batch = WriteBatch::default();
        let mut reindexed_txs = 0usize;
        let mut still_pending: Vec<([u8; 32], [u8; 64])> = Vec::new();

        for (sig, res) in pending_sigs.into_iter().zip(raw_txs.into_iter()) {
            let Some(raw) = res else {
                continue;
            };
            let Ok(tx) = decode_stored_tx(&raw) else {
                continue;
            };
            if tx.raw.is_empty() {
                continue;
            }
            let Some(parsed) = crate::solana::parse_transaction_with_lookup(&tx.raw, |k| {
                self.get_alt_stored_account_cached(k)
            }) else {
                continue;
            };
            let (indexed_keys, _, unresolved_alts) =
                self.collect_all_indexed_keys_for_parsed_tx(&parsed);
            for alt_pk in unresolved_alts {
                still_pending.push((alt_pk, sig));
            }
            if indexed_keys.is_empty() {
                continue;
            }
            let Some(shelf) = self.shelf_for(tx.slot)? else {
                continue;
            };
            let [_, cf_addr_sigs] = self.families_of(&shelf)?;
            let sig_entry = AddrSigEntry {
                signature: tx.signature,
                slot: tx.slot,
                tx_index: tx.tx_index,
                block_time: tx.block_time,
                err: tx.err.clone(),
                exec_verified: tx.exec_verified,
            };
            let encoded_addr_sig =
                bincode::serialize(&sig_entry).context("failed to encode AddrSigEntry")?;
            for addr in indexed_keys {
                batch.put_cf(
                    &cf_addr_sigs,
                    addr_sig_key(&addr, tx.slot, tx.tx_index),
                    &encoded_addr_sig,
                );
            }
            reindexed_txs += 1;
        }

        if reindexed_txs > 0 {
            self.db.write(batch)?;
        }
        if !still_pending.is_empty() {
            let mut pending = self.pending_alt_reindex.write();
            for (alt_pk, sig) in still_pending {
                pending.record(alt_pk, sig);
            }
        }
        Ok(reindexed_txs)
    }

    fn maybe_reindex_hydrated_alts(&self, items: &[([u8; 32], &StoredAccount)]) {
        let mut hydrated_alts: Vec<[u8; 32]> = Vec::new();
        for (key, acct) in items {
            if acct.lamports > 0
                && acct.owner == ALT_PROGRAM_ID
                && acct.data.len() >= ALT_ACCOUNT_HEADER_LEN
            {
                hydrated_alts.push(*key);
            }
        }
        if !hydrated_alts.is_empty() {
            let _ = self.reindex_txs_for_hydrated_alts(&hydrated_alts);
        }
    }

    /// Synchronously probes the in-process sharded `HotAccountCache` without touching RocksDB.
    ///
    /// Returns `Some(Some(acct))` on cached account hit, `Some(None)` on cached absence,
    /// and `None` on cache miss.
    #[inline]
    #[allow(dead_code)]
    pub fn get_account_hot_cached(&self, pubkey: &[u8; 32]) -> Option<Option<StoredAccount>> {
        self.get_account_hot_arc(pubkey)
            .map(|opt| opt.map(|arc| (*arc).clone()))
    }

    /// Zero-copy synchronous probe of the 256-shard `HotAccountCache` returning `Arc<StoredAccount>`.
    ///
    /// Returns `Some(Some(arc))` on cached hit, `Some(None)` on cached absence, and `None` on miss.
    #[inline]
    pub fn get_account_hot_arc(&self, pubkey: &[u8; 32]) -> Option<Option<Arc<StoredAccount>>> {
        self.in_one_view(|view| {
            let row = match view.layer.as_ref().and_then(|layer| layer.row(pubkey)) {
                Some(row) => Some(Arc::new(row)),
                None => self.hot_accounts.get_cached(pubkey)?,
            };
            Some(self.with_marks(view, pubkey, row))
        })
    }

    /// Synchronously probes `HotAccountCache` for every key in `keys`, returning `Some(vec)` ONLY if
    /// 100% of requested keys hit RAM (zero `spawn_blocking`, zero `Vec<u8>` data clones).
    #[inline]
    pub fn get_accounts_hot_all(&self, keys: &[[u8; 32]]) -> Option<Vec<Option<Arc<StoredAccount>>>> {
        if keys.is_empty() {
            return Some(Vec::new());
        }
        let mut out = Vec::with_capacity(keys.len());
        for key in keys {
            out.push(self.get_account_hot_arc(key)?);
        }
        Some(out)
    }

    /// Fast balance lookup returning `(lamports, slot, sure, stale)` from `HotAccountCache` first,
    /// falling back to a zero-allocation `get_pinned_cf` read of the fixed 67-byte `StoredAccount`
    /// bincode header (never heap-allocating `data: Vec<u8>`).
    pub fn get_account_balance_fast(
        &self,
        key: &[u8; 32],
    ) -> Result<Option<(u64, u64, bool, bool)>> {
        if self.exact_slot() > 0 {
            return Ok(self
                .get_account_arc(key)?
                .map(|a| (a.lamports, a.slot, a.sure, a.stale)));
        }
        let epoch_before = match self.hot_accounts.get_or_epoch(key) {
            CacheLookup::Hit(acct) => {
                return Ok(acct.map(|arc| (arc.lamports, arc.slot, arc.sure, arc.stale)));
            }
            CacheLookup::Miss(epoch) => epoch,
        };

        let cf = self.cf(CF_ACCOUNTS)?;
        match self.db.get_pinned_cf(&cf, key)? {
            Some(raw) => Ok(Some(decode_account_balance_header(raw.as_ref())?)),
            None => {
                self.hot_accounts
                    .insert_if_epoch_matches(*key, None, epoch_before);
                Ok(None)
            }
        }
    }

    /// Reads a single account by 32-byte pubkey, serving from `HotAccountCache` on hit
    /// and populating it on RocksDB miss.
    pub fn get_account(&self, key: &[u8; 32]) -> Result<Option<StoredAccount>> {
        Ok(self.get_account_arc(key)?.map(|arc| (*arc).clone()))
    }

    fn get_account_arc(&self, key: &[u8; 32]) -> Result<Option<Arc<StoredAccount>>> {
        self.in_one_view(|view| {
            let row = match view.layer.as_ref().and_then(|layer| layer.row(key)) {
                Some(row) => Some(Arc::new(row)),
                None => self.stored_account(key)?,
            };
            Ok(self.with_marks(view, key, row))
        })
    }

    fn stored_account(&self, key: &[u8; 32]) -> Result<Option<Arc<StoredAccount>>> {
        let epoch_before = match self.hot_accounts.get_or_epoch(key) {
            CacheLookup::Hit(acct) => return Ok(acct),
            CacheLookup::Miss(epoch) => epoch,
        };

        let cf = self.cf(CF_ACCOUNTS)?;
        let loaded = match self.db.get_pinned_cf(&cf, key)? {
            Some(raw) => {
                let acct: StoredAccount =
                    bincode::deserialize(raw.as_ref()).context("failed to decode StoredAccount")?;
                Some(Arc::new(acct))
            }
            None => None,
        };

        self.hot_accounts
            .insert_if_epoch_matches(*key, loaded.clone(), epoch_before);
        Ok(loaded)
    }

    /// Batch-reads accounts as zero-copy `Arc<StoredAccount>` from `HotAccountCache` first,
    /// fetching remaining misses from RocksDB in parallel across Rayon chunks (`QD=32`) using sorted
    /// `batched_multi_get_cf_opt` with `async_io = true`, populating `HotAccountCache`, and returning
    /// results in exact caller key order.
    pub fn multi_get_accounts_arc(
        &self,
        keys: &[[u8; 32]],
    ) -> Result<Vec<Option<Arc<StoredAccount>>>> {
        self.in_one_view(|view| {
            let rows = self.rows_in_view(view, keys)?;
            Ok(keys
                .iter()
                .zip(rows)
                .map(|(key, row)| self.with_marks(view, key, row))
                .collect())
        })
    }

    /// The rows as `view` has them, without marks.
    fn rows_in_view(
        &self,
        view: &View,
        keys: &[[u8; 32]],
    ) -> Result<Vec<Option<Arc<StoredAccount>>>> {
        let mut rows = self.stored_accounts(keys)?;
        if let Some(layer) = &view.layer {
            for (key, row) in keys.iter().zip(&mut rows) {
                if let Some(newer) = layer.row(key) {
                    *row = Some(Arc::new(newer));
                }
            }
        }
        Ok(rows)
    }

    /// That there is no such account is passed on as exact and stays in memory. So it takes a second, plain read of each
    /// row that a batch has not found. If the account is not there, the filters of RocksDB know that in microseconds.
    fn look_again(&self, keys: &[(Key, u64)], found: &mut [Option<Arc<StoredAccount>>]) -> Result<()> {
        let absent: Vec<usize> = (0..keys.len()).filter(|i| found[*i].is_none()).collect();
        let look = |i: &usize| -> Result<Option<(usize, StoredAccount)>> {
            let row = self.db.get_pinned_cf(&self.cf(CF_ACCOUNTS)?, keys[*i].0)?;
            let row = row.map(|raw| bincode::deserialize(&raw).context("failed to decode StoredAccount"));
            Ok(row.transpose()?.map(|row| (*i, row)))
        };
        let rows: Vec<_> = if absent.len() < PARALLEL_MULTI_GET_THRESHOLD {
            absent.iter().map(look).collect::<Result<_>>()?
        } else {
            absent.par_iter().map(look).collect::<Result<_>>()?
        };
        // The newest layer may be on its way into the store: its rows can come between the two reads.
        let newest = self.exact.view.load().slot;
        for (i, row) in rows.into_iter().flatten() {
            if row.slot < newest {
                let mut status = self.exact.status.write();
                status.absent_corrected += 1;
                if status.absent_corrected <= 10 {
                    let key = bs58::encode(keys[i].0).into_string();
                    tracing::warn!(%key, slot = row.slot, "a batched read has not found an account that is there");
                }
            }
            found[i] = Some(Arc::new(row));
        }
        Ok(())
    }

    fn stored_accounts(&self, keys: &[[u8; 32]]) -> Result<Vec<Option<Arc<StoredAccount>>>> {
        if keys.is_empty() {
            return Ok(Vec::new());
        }

        let mut results: Vec<Option<Arc<StoredAccount>>> = vec![None; keys.len()];
        let mut unique_misses: Vec<([u8; 32], u64)> = Vec::new();
        let mut miss_index_by_key: HashMap<[u8; 32], usize> = HashMap::new();
        let mut miss_positions: Vec<(usize, usize)> = Vec::new();

        for (orig_idx, key) in keys.iter().enumerate() {
            match self.hot_accounts.get_or_epoch(key) {
                CacheLookup::Hit(acct) => {
                    results[orig_idx] = acct;
                }
                CacheLookup::Miss(epoch_before) => {
                    let miss_id = match miss_index_by_key.get(key) {
                        Some(&existing_id) => existing_id,
                        None => {
                            let new_id = unique_misses.len();
                            unique_misses.push((*key, epoch_before));
                            miss_index_by_key.insert(*key, new_id);
                            new_id
                        }
                    };
                    miss_positions.push((orig_idx, miss_id));
                }
            }
        }

        if unique_misses.is_empty() {
            return Ok(results);
        }

        // Sort unique missed keys lexicographically so each RocksDB BatchedMultiGet call
        // scans SST blocks sequentially with `sorted_input = true`.
        let mut sorted_misses: Vec<([u8; 32], usize)> = unique_misses
            .iter()
            .enumerate()
            .map(|(miss_id, (key, _))| (*key, miss_id))
            .collect();
        sorted_misses.sort_unstable_by(|a, b| a.0.cmp(&b.0));

        let mut fetched: Vec<Option<Arc<StoredAccount>>> = vec![None; unique_misses.len()];

        if sorted_misses.len() >= PARALLEL_MULTI_GET_THRESHOLD {
            let chunk_size = ((sorted_misses.len() + PARALLEL_MULTI_GET_TARGET_QD - 1)
                / PARALLEL_MULTI_GET_TARGET_QD)
                .clamp(4, 32);

            let chunk_results: Vec<Result<Vec<(usize, Option<Arc<StoredAccount>>)>>> =
                sorted_misses
                    .par_chunks(chunk_size)
                    .map(|chunk| {
                        let cf = self.cf(CF_ACCOUNTS)?;
                        let mut ropts = ReadOptions::default();
                        ropts.set_async_io(true);
                        let raw_res = self.db.batched_multi_get_cf_opt(
                            &cf,
                            chunk.iter().map(|(k, _)| k),
                            true,
                            &ropts,
                        );
                        let mut out = Vec::with_capacity(chunk.len());
                        for ((_, miss_id), res) in chunk.iter().zip(raw_res.into_iter()) {
                            let acct = match res? {
                                Some(pinned) => Some(Arc::new(
                                    bincode::deserialize::<StoredAccount>(pinned.as_ref())
                                        .context("failed to decode StoredAccount")?,
                                )),
                                None => None,
                            };
                            out.push((*miss_id, acct));
                        }
                        Ok(out)
                    })
                    .collect();

            for chunk_res in chunk_results {
                for (miss_id, acct) in chunk_res? {
                    fetched[miss_id] = acct;
                }
            }
        } else {
            let cf = self.cf(CF_ACCOUNTS)?;
            let mut ropts = ReadOptions::default();
            ropts.set_async_io(true);
            let raw_res = self.db.batched_multi_get_cf_opt(
                &cf,
                sorted_misses.iter().map(|(k, _)| k),
                true,
                &ropts,
            );
            for ((_, miss_id), res) in sorted_misses.iter().zip(raw_res.into_iter()) {
                fetched[*miss_id] = match res? {
                    Some(pinned) => Some(Arc::new(
                        bincode::deserialize::<StoredAccount>(pinned.as_ref())
                            .context("failed to decode StoredAccount")?,
                    )),
                    None => None,
                };
            }
        }

        #[cfg(test)]
        if let Some(id) = self.exact.overlooked.lock().take().and_then(|key| miss_index_by_key.get(&key)) {
            fetched[*id] = None;
        }
        self.look_again(&unique_misses, &mut fetched)?;

        for ((key, epoch_before), acct) in unique_misses.iter().zip(fetched.iter()) {
            self.hot_accounts
                .insert_if_epoch_matches(*key, acct.clone(), *epoch_before);
        }

        for (orig_idx, miss_id) in miss_positions {
            results[orig_idx] = fetched[miss_id].clone();
        }

        Ok(results)
    }

    /// Batch-reads accounts from `HotAccountCache` first, fetching remaining misses from RocksDB
    /// in parallel across Rayon chunks (`QD=32`) using sorted `batched_multi_get_cf_opt`,
    /// populating `HotAccountCache`, and returning results in exact caller key order.
    pub fn multi_get_accounts(&self, keys: &[[u8; 32]]) -> Result<Vec<Option<StoredAccount>>> {
        let arcs = self.multi_get_accounts_arc(keys)?;
        Ok(arcs
            .into_iter()
            .map(|opt| opt.map(|arc| (*arc).clone()))
            .collect())
    }

    /// Batch-reads accounts using `HotAccountCache` + parallel NVMe `multi_get_accounts`.
    #[inline]
    pub fn get_accounts_batch(&self, keys: &[[u8; 32]]) -> Result<Vec<Option<StoredAccount>>> {
        self.multi_get_accounts(keys)
    }

    /// Synchronously probes the 64-shard `MintDecimalsCache` in RAM without touching RocksDB.
    #[inline]
    pub fn get_mint_decimals_hot(&self, mint: &[u8; 32]) -> Option<u8> {
        self.mint_decimals.get_cached(mint)
    }

    /// Batch-resolves SPL Token / Token-2022 mint decimals (`data[44]`) using the 64-shard
    /// `MintDecimalsCache`, falling back to parallel NVMe `multi_get_accounts_arc` for misses.
    pub fn get_mint_decimals_batch(&self, mints: &[[u8; 32]]) -> Result<HashMap<[u8; 32], u8>> {
        if mints.is_empty() {
            return Ok(HashMap::new());
        }

        let mut out: HashMap<[u8; 32], u8> = HashMap::with_capacity(mints.len());
        let mut missing_keys: Vec<[u8; 32]> = Vec::new();
        let mut missing_epochs: Vec<u64> = Vec::new();
        let mut seen_missing: HashSet<[u8; 32]> = HashSet::new();

        for &mint in mints {
            if out.contains_key(&mint) || seen_missing.contains(&mint) {
                continue;
            }
            match self.mint_decimals.get_or_epoch(&mint) {
                CacheLookup::Hit(decimals) => {
                    out.insert(mint, decimals);
                }
                CacheLookup::Miss(epoch_before) => {
                    seen_missing.insert(mint);
                    missing_keys.push(mint);
                    missing_epochs.push(epoch_before);
                }
            }
        }

        if missing_keys.is_empty() {
            return Ok(out);
        }

        let fetched = self.multi_get_accounts_arc(&missing_keys)?;
        for ((mint, epoch_before), opt_acct) in missing_keys
            .into_iter()
            .zip(missing_epochs.into_iter())
            .zip(fetched.into_iter())
        {
            if let Some(acct) = opt_acct {
                if acct.lamports > 0 && acct.data.len() >= 45 {
                    let decimals = acct.data[44];
                    self.mint_decimals
                        .insert_if_epoch_matches(mint, decimals, epoch_before);
                    out.insert(mint, decimals);
                }
            }
        }

        Ok(out)
    }

    /// Writes a single account and updates its `owner_tokens` secondary index atomically.
    #[allow(dead_code)]
    pub fn put_account(&self, key: &[u8; 32], acct: &StoredAccount) -> Result<()> {
        let refs = [(*key, acct)];
        self.write_accounts_internal(&refs, RowSource::Live)?;
        self.maybe_reindex_hydrated_alts(&refs);
        Ok(())
    }

    /// Writes a batch of accounts atomically with WAL enabled, maintaining ghost-free `owner_tokens`
    /// and `owner_by_token` secondary indexes.
    pub fn put_accounts_batch(&self, items: &[([u8; 32], StoredAccount)]) -> Result<()> {
        if items.is_empty() {
            return Ok(());
        }
        let refs: Vec<([u8; 32], &StoredAccount)> =
            items.iter().map(|(k, a)| (*k, a)).collect();
        self.write_accounts_internal(&refs, RowSource::Live)?;
        self.maybe_reindex_hydrated_alts(&refs);
        Ok(())
    }

    /// High-throughput snapshot ingestion batch write with `disable_wal = true`.
    ///
    /// Enforces slot monotonicity against existing stored accounts so out-of-order AppendVecs
    /// never overwrite newer state, maintains ghost-free `owner_tokens` / `owner_by_token`
    /// indexes, and returns `(accounts_written, owner_tokens_written)`.
    pub fn bulk_put_snapshot_batch(
        &self,
        items: &[([u8; 32], StoredAccount)],
    ) -> Result<(u64, u64)> {
        if items.is_empty() {
            return Ok((0, 0));
        }
        let refs: Vec<([u8; 32], &StoredAccount)> =
            items.iter().map(|(k, a)| (*k, a)).collect();
        self.write_accounts_internal(&refs, RowSource::FullSnapshot)
    }

    /// Stored rows of `keys` in the order of `keys`. Many are read in parallel, on the pool of the caller.
    fn stored_rows(&self, cf_name: &str, keys: &[[u8; 32]]) -> Result<Vec<Option<Vec<u8>>>> {
        if keys.len() < PARALLEL_MULTI_GET_THRESHOLD {
            let cf = self.cf(cf_name)?;
            return self
                .db
                .multi_get_cf(keys.iter().map(|k| (&cf, k.as_slice())))
                .into_iter()
                .map(|row| Ok(row?))
                .collect();
        }
        let mut order: Vec<usize> = (0..keys.len()).collect();
        order.sort_unstable_by_key(|&i| keys[i]);
        let parts: Vec<Result<Vec<(usize, Option<Vec<u8>>)>>> = order
            .par_chunks(64)
            .map(|part| {
                let cf = self.cf(cf_name)?;
                let mut options = ReadOptions::default();
                options.set_async_io(true);
                self.db
                    .batched_multi_get_cf_opt(&cf, part.iter().map(|&i| &keys[i]), true, &options)
                    .into_iter()
                    .zip(part)
                    .map(|(row, &i)| Ok((i, row?.map(|v| v.to_vec()))))
                    .collect()
            })
            .collect();
        let mut out = vec![None; keys.len()];
        for part in parts {
            for (i, row) in part? {
                out[i] = row;
            }
        }
        Ok(out)
    }

    fn write_accounts_internal(
        &self,
        items: &[([u8; 32], &StoredAccount)],
        source: RowSource,
    ) -> Result<(u64, u64)> {
        let is_refused = || source == RowSource::Live && self.takes_snapshots_only();
        if is_refused() {
            return Ok((0, 0));
        }
        let disable_wal = source == RowSource::FullSnapshot;
        // Deduplicate within the incoming batch (keeping the newest slot if monotonic, or last write otherwise).
        let mut dedup_idx: HashMap<[u8; 32], usize> = HashMap::with_capacity(items.len());
        let mut ordered_indices: Vec<usize> = Vec::with_capacity(items.len());
        for (i, (key, acct)) in items.iter().enumerate() {
            if let Some(&prev_pos) = dedup_idx.get(key) {
                let prev_i = ordered_indices[prev_pos];
                if source != RowSource::FullSnapshot || acct.slot >= items[prev_i].1.slot {
                    ordered_indices[prev_pos] = i;
                }
            } else {
                let pos = ordered_indices.len();
                dedup_idx.insert(*key, pos);
                ordered_indices.push(i);
            }
        }

        // Pre-serialize accounts and parse token metadata OUTSIDE the write lock so parallel callers scale across cores.
        struct Prepared<'a> {
            key: [u8; 32],
            acct: &'a StoredAccount,
            encoded_acct: Vec<u8>,
            token_meta: Option<([u8; 32], [u8; 32], u64, u8)>,
            encoded_token: Option<Vec<u8>>,
        }

        let mut prepared = Vec::with_capacity(ordered_indices.len());
        for idx in ordered_indices {
            let (key, acct) = items[idx];
            let encoded_acct =
                bincode::serialize(acct).context("failed to encode StoredAccount")?;
            let token_meta = if acct.lamports > 0 {
                parse_token_account_meta(&acct.owner, &acct.data)
            } else {
                None
            };
            let encoded_token = match token_meta {
                Some((mint, _tok_owner, amount, program)) => {
                    let entry = OwnerTokenEntry {
                        token_account: key,
                        mint,
                        amount,
                        program,
                        slot: acct.slot,
                    };
                    Some(
                        bincode::serialize(&entry)
                            .context("failed to encode OwnerTokenEntry")?,
                    )
                }
                None => None,
            };
            prepared.push(Prepared {
                key,
                acct,
                encoded_acct,
                token_meta,
                encoded_token,
            });
        }

        let _guard = self
            .account_write_lock
            .lock()
            .map_err(|_| anyhow!("state db account write lock poisoned"))?;
        // Once more, because the rows of a snapshot may have come in while we waited for the lock.
        if is_refused() {
            return Ok((0, 0));
        }

        // Under the lock, because a finished full load swaps these column families (`fastload.rs`).
        let cf_accounts = self.cf(CF_ACCOUNTS)?;
        let cf_owner_tokens = self.cf(CF_OWNER_TOKENS)?;
        let cf_owner_by_token = self.cf(CF_OWNER_BY_TOKEN)?;
        let cf_epoch_stakes = self.cf(CF_EPOCH_STAKES)?;
        let cf_program_accounts = self.cf(CF_PROGRAM_ACCOUNTS)?;
        let cf_mint_holders = self.cf(CF_MINT_HOLDERS)?;
        let cf_fields = self.cf(CF_FIELDS)?;
        let cf_meta = self.cf(CF_META)?;

        let keys: Vec<[u8; 32]> = prepared.iter().map(|p| p.key).collect();
        let existing_accounts = self.stored_rows(CF_ACCOUNTS, &keys)?;
        let existing_owners = self.stored_rows(CF_OWNER_BY_TOKEN, &keys)?;

        let mut batch = WriteBatch::default();
        let mut written_indices: Vec<usize> = Vec::with_capacity(prepared.len());
        let capture_prestate = source == RowSource::Live;
        let mut prestate_captures: Vec<(u64, [u8; 32], Option<AccountRow>)> = if capture_prestate {
            Vec::with_capacity(prepared.len())
        } else {
            Vec::new()
        };
        let mut membership_changed_owners: HashSet<[u8; 32]> = HashSet::new();
        let mut accounts_written: u64 = 0;
        let mut owner_tokens_written: u64 = 0;
        let mut new_accounts_delta: u64 = 0;
        let mut owner_tokens_delta: i64 = 0;

        for ((prep_idx, item), (existing_acc_bytes, existing_owner)) in prepared
            .iter()
            .enumerate()
            .zip(existing_accounts.into_iter().zip(existing_owners.into_iter()))
        {
            if let Some(ref raw) = existing_acc_bytes {
                if raw.len() >= 8 {
                    let stored_slot = u64::from_le_bytes(raw[0..8].try_into().unwrap());
                    let keep = match source {
                        RowSource::Live => false,
                        RowSource::FullSnapshot => stored_slot > item.acct.slot,
                        // The same value, already confirmed by a layer, keeps its older slot. A row with a
                        // higher slot is what an unfinished layer has left.
                        RowSource::Layer { slot, first } => {
                            (first..=slot).contains(&stored_slot)
                                && is_same_value(raw, &item.encoded_acct)
                        }
                    };
                    if keep {
                        continue;
                    }
                }
            } else {
                new_accounts_delta += 1;
            }

            // Capture existing pre-state right before overwriting during live writes (never during
            // bulk initial snapshot ingestion where `disable_wal == true`, and skipping oversized
            // >2 MiB accounts before deserialization for zero hot-path overhead).
            if capture_prestate && item.acct.slot > 0 {
                let prev = match existing_acc_bytes.as_deref() {
                    Some(raw)
                        if raw.len()
                            <= STORED_ACCOUNT_HEADER_BYTES + PRESTATE_MAX_SINGLE_ACCOUNT_BYTES =>
                    {
                        bincode::deserialize::<StoredAccount>(raw).ok()
                    }
                    _ => None,
                };
                if existing_acc_bytes.as_deref().is_none_or(|raw| {
                    raw.len() <= STORED_ACCOUNT_HEADER_BYTES + PRESTATE_MAX_SINGLE_ACCOUNT_BYTES
                }) {
                    prestate_captures.push((item.acct.slot, item.key, prev));
                }
            }

            if let Some(raw) = existing_acc_bytes.as_deref().filter(|raw| is_table_row(raw)) {
                if !is_table_row(&item.encoded_acct) {
                    self.keep_closed_table(&mut batch, &item.key, raw)?;
                }
            }
            batch.put_cf(&cf_accounts, item.key, &item.encoded_acct);
            written_indices.push(prep_idx);
            accounts_written += 1;

            // Mirror Stake, Vote, and Epoch/Stake Sysvar accounts into `CF_EPOCH_STAKES` so
            // epoch leader schedule recomputation scans ~0.1% of accounts in < 80 ms.
            let prev_mirror_prefix = existing_acc_bytes
                .as_deref()
                .and_then(|raw| mirror_prefix_from_raw(&item.key, raw));
            let next_mirror_prefix = mirror_prefix_for_account(&item.key, item.acct);
            let alive = item.acct.lamports > 0 && !item.acct.data.is_empty();

            if let Some(old_prefix) = prev_mirror_prefix {
                if Some(old_prefix) != next_mirror_prefix || !alive {
                    batch.delete_cf(&cf_epoch_stakes, mirror_account_key(old_prefix, &item.key));
                }
            }
            if let Some(prefix) = next_mirror_prefix {
                let mkey = mirror_account_key(prefix, &item.key);
                if alive {
                    batch.put_cf(&cf_epoch_stakes, mkey, &item.encoded_acct);
                } else {
                    batch.delete_cf(&cf_epoch_stakes, mkey);
                }
            }

            // Maintain `CF_PROGRAM_ACCOUNTS` (`owner(32)||pubkey(32) -> slot(8)|len(4)|disc8(8)`)
            // and `CF_MINT_HOLDERS` (`mint(32)||(!amount_be)(8)||ata(32) -> owner(32)|tag(1)`)
            // atomically using the already-loaded `existing_acc_bytes` (0 extra RocksDB reads).
            let prev_idx_meta = existing_acc_bytes
                .as_deref()
                .and_then(extract_prev_index_meta);
            let next_prog_owner = if item.acct.lamports > 0 && item.acct.owner != SYSTEM_PROGRAM_ID
            {
                Some(item.acct.owner)
            } else {
                None
            };
            if let Some((prev_lamports, prev_prog_owner, prev_tok_holder)) = prev_idx_meta {
                if prev_lamports > 0
                    && prev_prog_owner != SYSTEM_PROGRAM_ID
                    && Some(prev_prog_owner) != next_prog_owner
                {
                    batch.delete_cf(
                        &cf_program_accounts,
                        program_account_key(&prev_prog_owner, &item.key),
                    );
                }
                if let Some((prev_mint, prev_amt)) = prev_tok_holder {
                    let unchanged = matches!(
                        item.token_meta,
                        Some((m, _, a, _)) if m == prev_mint && a == prev_amt
                    );
                    if !unchanged {
                        batch.delete_cf(
                            &cf_mint_holders,
                            mint_holder_key(&prev_mint, prev_amt, &item.key),
                        );
                    }
                }
            }
            if let Some(owner) = next_prog_owner {
                batch.put_cf(
                    &cf_program_accounts,
                    program_account_key(&owner, &item.key),
                    program_account_meta(item.acct.slot, &item.acct.data),
                );
            }
            let had_fields = existing_acc_bytes
                .as_deref()
                .map_or_else(Vec::new, |raw| fields::rows_of_stored(&item.key, raw));
            let has_fields = next_prog_owner.map_or_else(Vec::new, |owner| {
                fields::rows_of(&owner, &item.key, &item.acct.data)
            });
            fields::move_rows(&mut batch, &cf_fields, &had_fields, &has_fields, disable_wal);
            if let Some((mint, new_owner, amount, program)) = item.token_meta {
                batch.put_cf(
                    &cf_mint_holders,
                    mint_holder_key(&mint, amount, &item.key),
                    mint_holder_val(&new_owner, program),
                );
            }

            let prev_owner: Option<[u8; 32]> = match existing_owner {
                Some(raw) if raw.len() == 32 => {
                    let mut arr = [0u8; 32];
                    arr.copy_from_slice(&raw);
                    Some(arr)
                }
                _ => None,
            };

            match (item.token_meta, item.encoded_token.as_ref()) {
                (Some((_mint, new_owner, _amount, _program)), Some(enc_tok)) => {
                    // Only invalidate OwnerTokenIndexCache when membership changes (create/reassign),
                    // keeping the RAM index hot across ordinary token balance transfers.
                    if prev_owner != Some(new_owner) {
                        if let Some(old_owner) = prev_owner {
                            batch.delete_cf(
                                &cf_owner_tokens,
                                owner_token_key(&old_owner, &item.key),
                            );
                            membership_changed_owners.insert(old_owner);
                        } else {
                            owner_tokens_delta += 1;
                        }
                        membership_changed_owners.insert(new_owner);
                    }
                    batch.put_cf(
                        &cf_owner_tokens,
                        owner_token_key(&new_owner, &item.key),
                        enc_tok,
                    );
                    batch.put_cf(&cf_owner_by_token, item.key, new_owner);
                    owner_tokens_written += 1;
                }
                _ => {
                    if let Some(old_owner) = prev_owner {
                        batch.delete_cf(&cf_owner_tokens, owner_token_key(&old_owner, &item.key));
                        batch.delete_cf(&cf_owner_by_token, item.key);
                        owner_tokens_delta -= 1;
                        membership_changed_owners.insert(old_owner);
                    }
                }
            }
        }

        if accounts_written == 0 {
            return Ok((0, 0));
        }

        let new_accts = self
            .accounts_count
            .load(Ordering::Relaxed)
            .saturating_add(new_accounts_delta);
        let cur_ot = self.owner_tokens_count.load(Ordering::Relaxed);
        let new_ot = if owner_tokens_delta >= 0 {
            cur_ot.saturating_add(owner_tokens_delta as u64)
        } else {
            cur_ot.saturating_sub(owner_tokens_delta.unsigned_abs())
        };

        batch.put_cf(&cf_meta, META_ACCOUNTS_COUNT, new_accts.to_le_bytes());
        batch.put_cf(&cf_meta, META_OWNER_TOKENS_COUNT, new_ot.to_le_bytes());

        // Phase 1 (before commit): synchronously invalidate affected keys and advance shard epochs,
        // recording which keys were already hot so bulk/snapshot commits update hot entries in-place
        // without polluting RAM with cold snapshot accounts.
        let mut was_cached_flags: Vec<bool> = Vec::with_capacity(written_indices.len());
        for &prep_idx in &written_indices {
            let key = &prepared[prep_idx].key;
            was_cached_flags.push(self.hot_accounts.invalidate(key));
            self.alt_cache.invalidate(key);
            self.mint_decimals.invalidate(key);
        }
        for owner in &membership_changed_owners {
            self.owner_tokens_cache.invalidate(owner);
        }
        #[cfg(test)]
        if let Some(read) = self.exact.before_commit.lock().take() {
            read(self);
        }

        if disable_wal {
            let mut wopts = WriteOptions::default();
            wopts.disable_wal(true);
            wopts.set_sync(false);
            self.db.write_opt(batch, &wopts)?;
        } else {
            // Not even a layer has a low priority: that is one megabyte a second as soon as any family is behind with its
            // merges, and then the exact slot falls behind the chain for minutes.
            self.db.write(batch)?;
            if !prestate_captures.is_empty() {
                let mut ring = self.prestate_ring.write();
                for (slot, pk, prev) in prestate_captures {
                    ring.record(slot, pk, prev);
                }
            }
        }

        // Phase 2 (after commit): write-through into `HotAccountCache` for live block commits
        // (`!disable_wal && batch <= 8192`) or already-cached keys so active accounts stay 100%
        // RAM-hot across 400 ms block commits while advancing shard epochs to fence racing readers.
        // Everything else is invalidated once more: a reader that came between phase 1 and the commit has
        // put the old value back.
        let write_through_all = source == RowSource::Live
            && written_indices.len() <= HOT_ACCOUNT_WRITE_THROUGH_MAX_BATCH;
        for (&prep_idx, was_cached) in written_indices.iter().zip(was_cached_flags.into_iter()) {
            let item = &prepared[prep_idx];
            let acct_arc = if write_through_all || was_cached || item.acct.owner == ALT_PROGRAM_ID {
                Some(Arc::new(item.acct.clone()))
            } else {
                None
            };
            if write_through_all || was_cached {
                if item.acct.data.len() <= HOT_ACCOUNT_MAX_ENTRY_DATA_BYTES {
                    self.hot_accounts
                        .put_write_through(item.key, acct_arc.clone());
                } else {
                    self.hot_accounts.invalidate(&item.key);
                }
            } else {
                self.hot_accounts.invalidate(&item.key);
            }
            if !disable_wal && item.acct.owner == ALT_PROGRAM_ID {
                let alt_entry = acct_arc.and_then(|arc| {
                    let addresses = parse_alt_addresses(&arc)?;
                    Some(CachedAltTable {
                        account: arc,
                        addresses: Arc::new(addresses),
                    })
                });
                self.alt_cache.put_write_through(item.key, alt_entry);
            } else {
                self.alt_cache.invalidate(&item.key);
            }
            self.mint_decimals.invalidate(&item.key);
        }
        for owner in &membership_changed_owners {
            self.owner_tokens_cache.invalidate(owner);
        }

        self.accounts_count.store(new_accts, Ordering::Release);
        self.owner_tokens_count.store(new_ot, Ordering::Release);

        Ok((accounts_written, owner_tokens_written))
    }

    /// Marks an existing or newly-created post-snapshot account as `stale = true, sure = false`
    /// if absent or strictly older than `slot`.
    #[allow(dead_code)]
    pub fn mark_stale_if_older(&self, key: &[u8; 32], slot: u64) -> Result<()> {
        self.mark_accounts_stale(&[*key], slot)?;
        Ok(())
    }

    /// Marks every mutable account in `keys` as `stale = true, sure = false` at `slot` in one WriteBatch.
    ///
    /// - NEVER marks executable program accounts (`executable == true`), BPF Loader / NativeLoader
    ///   ProgramData/Buffer accounts (unless explicitly allowed via [`Self::mark_accounts_stale_with_policy`]),
    ///   Solana reserved sysvars/builtins, or `WRAPPED_SOL_MINT` stale.
    /// - Existing fresh rows with `acct.slot < slot` preserve `lamports`, `owner`, `executable`,
    ///   `rent_epoch`, and `data`, flipping `stale = true, sure = false` and advancing `slot`
    ///   (skipping redundant writes on already-`stale && !sure` accounts).
    /// - Missing keys (e.g. newly-created post-snapshot wallets/ATAs) receive an explicit
    ///   `stale = true, sure = false` marker row so RPC never falsely reports `0` SOL or `null`.
    /// - Captures untouched pre-state into the rolling Pre-State Undo Ring when `slot > 0`.
    pub fn mark_accounts_stale(&self, keys: &[[u8; 32]], slot: u64) -> Result<u64> {
        let empty_loaders = HashSet::new();
        let policy = StaleMarkPolicy {
            allow_bpf_loader_data: &empty_loaders,
            token_mint_owner_invoked: None,
        };
        self.mark_accounts_stale_with_policy(keys, slot, &policy)
    }

    pub(crate) fn mark_accounts_stale_with_policy(
        &self,
        keys: &[[u8; 32]],
        slot: u64,
        policy: &StaleMarkPolicy<'_>,
    ) -> Result<u64> {
        if keys.is_empty() {
            return Ok(0);
        }
        // Then a row keeps its value, and the mark stands beside it.
        if self.takes_snapshots_only() {
            self.exact.touch.mark(keys, slot);
            return Ok(keys.len() as u64);
        }
        let _guard = self
            .account_write_lock
            .lock()
            .map_err(|_| anyhow!("state db account write lock poisoned"))?;
        let cf_accounts = self.cf(CF_ACCOUNTS)?;
        let cf_meta = self.cf(CF_META)?;

        let mut unique = Vec::with_capacity(keys.len());
        let mut seen = HashSet::with_capacity(keys.len());
        for k in keys {
            if is_non_mutable_reserved_key(k) || *k == WRAPPED_SOL_MINT {
                continue;
            }
            if seen.insert(*k) {
                unique.push(*k);
            }
        }
        if unique.is_empty() {
            return Ok(0);
        }

        let mut batch = WriteBatch::default();
        let mut marked_updates: Vec<([u8; 32], Arc<StoredAccount>, bool)> = Vec::new();
        let mut prestate_captures: Vec<(u64, [u8; 32], Option<AccountRow>)> = Vec::new();
        let mut new_accounts_delta: u64 = 0;
        let mut cold_keys: Vec<[u8; 32]> = Vec::new();

        let make_missing_marker = |s: u64| StoredAccount {
            slot: s,
            lamports: 0,
            owner: SYSTEM_PROGRAM_ID,
            executable: false,
            rent_epoch: 0,
            sure: false,
            stale: true,
            data: Vec::new(),
        };

        let should_skip_existing = |key: &[u8; 32], acct: &StoredAccount| -> bool {
            if acct.executable {
                return true;
            }
            if is_bpf_loader_or_native_owner(&acct.owner)
                && !policy.allow_bpf_loader_data.contains(key)
            {
                return true;
            }
            if is_token_mint_account(&acct.owner, &acct.data) {
                if let Some(allowed_mints) = policy.token_mint_owner_invoked {
                    if !allowed_mints.contains(key) {
                        return true;
                    }
                }
            }
            false
        };

        for key in unique {
            match self.hot_accounts.get_cached(&key) {
                Some(Some(acct)) => {
                    if should_skip_existing(&key, &acct) {
                        continue;
                    }
                    if acct.slot < slot && (!acct.stale || acct.sure) {
                        if slot > 0
                            && !acct.stale
                            && acct.data.len() <= PRESTATE_MAX_SINGLE_ACCOUNT_BYTES
                        {
                            prestate_captures.push((slot, key, Some((*acct).clone())));
                        }
                        let mut updated = (*acct).clone();
                        updated.stale = true;
                        updated.sure = false;
                        updated.slot = slot;
                        let enc = bincode::serialize(&updated)?;
                        batch.put_cf(&cf_accounts, key, enc);
                        marked_updates.push((key, Arc::new(updated), true));
                    } else if acct.stale && acct.sure {
                        let mut updated = (*acct).clone();
                        updated.sure = false;
                        let enc = bincode::serialize(&updated)?;
                        batch.put_cf(&cf_accounts, key, enc);
                        marked_updates.push((key, Arc::new(updated), true));
                    }
                }
                Some(None) => {
                    if slot > 0 {
                        prestate_captures.push((slot, key, None));
                    }
                    let marker = make_missing_marker(slot);
                    let enc = bincode::serialize(&marker)?;
                    batch.put_cf(&cf_accounts, key, enc);
                    marked_updates.push((key, Arc::new(marker), true));
                    new_accounts_delta += 1;
                }
                None => {
                    cold_keys.push(key);
                }
            }
        }

        if !cold_keys.is_empty() {
            let fetched = self.stored_accounts(&cold_keys)?;
            for (key, opt_acct) in cold_keys.into_iter().zip(fetched.into_iter()) {
                match opt_acct {
                    Some(acct) => {
                        if should_skip_existing(&key, &acct) {
                            continue;
                        }
                        if acct.slot < slot && (!acct.stale || acct.sure) {
                            if slot > 0
                                && !acct.stale
                                && acct.data.len() <= PRESTATE_MAX_SINGLE_ACCOUNT_BYTES
                            {
                                prestate_captures.push((slot, key, Some((*acct).clone())));
                            }
                            let mut updated = (*acct).clone();
                            updated.stale = true;
                            updated.sure = false;
                            updated.slot = slot;
                            let enc = bincode::serialize(&updated)?;
                            batch.put_cf(&cf_accounts, key, enc);
                            marked_updates.push((key, Arc::new(updated), false));
                        } else if acct.stale && acct.sure {
                            let mut updated = (*acct).clone();
                            updated.sure = false;
                            let enc = bincode::serialize(&updated)?;
                            batch.put_cf(&cf_accounts, key, enc);
                            marked_updates.push((key, Arc::new(updated), false));
                        }
                    }
                    None => {
                        if slot > 0 {
                            prestate_captures.push((slot, key, None));
                        }
                        let marker = make_missing_marker(slot);
                        let enc = bincode::serialize(&marker)?;
                        batch.put_cf(&cf_accounts, key, enc);
                        marked_updates.push((key, Arc::new(marker), false));
                        new_accounts_delta += 1;
                    }
                }
            }
        }

        let marked = marked_updates.len() as u64;
        if marked > 0 {
            let new_accts = self
                .accounts_count
                .load(Ordering::Relaxed)
                .saturating_add(new_accounts_delta);
            if new_accounts_delta > 0 {
                batch.put_cf(&cf_meta, META_ACCOUNTS_COUNT, new_accts.to_le_bytes());
            }

            let write_through_all = marked_updates.len() <= HOT_ACCOUNT_WRITE_THROUGH_MAX_BATCH;
            for (key, _, was_cached) in &mut marked_updates {
                let removed = self.hot_accounts.invalidate(key);
                *was_cached = *was_cached || removed;
                self.alt_cache.invalidate(key);
                self.mint_decimals.invalidate(key);
            }
            self.db.write(batch)?;
            if !prestate_captures.is_empty() {
                let mut ring = self.prestate_ring.write();
                for (s, pk, prev) in prestate_captures {
                    ring.record(s, pk, prev);
                }
            }
            for (key, updated_arc, was_cached) in marked_updates {
                if write_through_all || was_cached {
                    self.hot_accounts.put_write_through(key, Some(updated_arc));
                } else {
                    self.hot_accounts.invalidate(&key);
                }
                self.alt_cache.invalidate(&key);
                self.mint_decimals.invalidate(&key);
            }
            if new_accounts_delta > 0 {
                self.accounts_count.store(new_accts, Ordering::Release);
            }
        }
        Ok(marked)
    }

    /// Backwards-compatible alias for [`Self::mark_accounts_stale`].
    #[inline]
    pub fn mark_stale_batch_if_older(&self, keys: &[[u8; 32]], slot: u64) -> Result<u64> {
        self.mark_accounts_stale(keys, slot)
    }

    /// Synchronously probes the 64-shard `OwnerTokenIndexCache` in RAM without touching RocksDB.
    ///
    /// Returns `Some(vec)` on RAM hit (when the cached entry is complete OR is a mega-whale partial
    /// prefix covering `(program_filter, limit)` with `mint_filter.is_none()`), or `None` on miss.
    pub fn get_owner_tokens_hot(
        &self,
        owner: &[u8; 32],
        program_filter: Option<u8>,
        mint_filter: Option<&[u8; 32]>,
        limit: usize,
    ) -> Option<Vec<CachedOwnerToken>> {
        if limit == 0 {
            return Some(Vec::new());
        }
        let new_rows = self.exact.view.load().new_rows.clone();
        let cached = self.owner_tokens_cache.get_cached(owner)?;
        let is_old = new_rows.is_some_and(|new| new.changes_list(owner, &cached));
        if is_old || !cached.can_serve(program_filter, mint_filter, limit) {
            return None;
        }
        Some(filter_cached_owner_tokens(
            &cached,
            program_filter,
            mint_filter,
            limit,
        ))
    }

    /// Returns token accounts owned by `owner` using the 64-shard epoch-fenced `OwnerTokenIndexCache`,
    /// falling back to a RocksDB `CF_OWNER_TOKENS` prefix scan on miss and populating either the
    /// complete list (`<= 4,096` accounts, `complete = true`) or a bounded per-program prefix
    /// (`> 4,096` mega-whales, `complete = false`) with pre-encoded Base58 strings into RAM.
    pub fn get_owner_tokens_cached(
        &self,
        owner: &[u8; 32],
        program_filter: Option<u8>,
        mint_filter: Option<&[u8; 32]>,
        limit: usize,
    ) -> Result<Vec<CachedOwnerToken>> {
        if limit == 0 {
            return Ok(Vec::new());
        }
        let view = self.exact.view.load_full();
        let new_rows = view.new_rows.as_deref();
        let (existing, epoch_before) = self.owner_tokens_cache.get_with_epoch(owner);
        let mut prev_cap = 0usize;
        if let Some(ref cached) = existing {
            let is_old = new_rows.is_some_and(|new| new.changes_list(owner, cached));
            if !is_old && cached.can_serve(program_filter, mint_filter, limit) {
                return Ok(filter_cached_owner_tokens(
                    cached,
                    program_filter,
                    mint_filter,
                    limit,
                ));
            }
            prev_cap = cached
                .all_prefix_len
                .max(cached.spl_count)
                .max(cached.t22_count);
        }

        #[cfg(test)]
        self.owner_token_rocksdb_scans
            .fetch_add(1, Ordering::Relaxed);

        let mut ropts = ReadOptions::default();
        ropts.set_prefix_same_as_start(true);
        ropts.set_iterate_lower_bound(owner.to_vec());
        if let Some(upper) = next_prefix_32(owner) {
            ropts.set_iterate_upper_bound(upper.to_vec());
        }

        let iter = self.index_rows(&view, Index::Owners, owner, ropts)?;

        let cap_per_prog = limit
            .max(OWNER_TOKEN_PARTIAL_CAP_MIN)
            .max(prev_cap)
            .min(OWNER_TOKEN_MAX_ENTRIES_PER_OWNER);

        // Defer Base58 encoding until we know whether the owner fits completely (`<= 4,096`)
        // or exceeds the cap (mega-whale -> Base58-encode only the retained partial prefix).
        let mut raw_all: Vec<([u8; 32], [u8; 32], u8)> = Vec::with_capacity(limit.min(64));
        let mut filtered_raw: Vec<([u8; 32], [u8; 32], u8)> = Vec::with_capacity(limit.min(64));
        let mut partial_raw: Vec<([u8; 32], [u8; 32], u8)> = Vec::new();
        let mut all_prefix_len: usize = 0;
        let mut any_skipped = false;
        let mut spl_count: usize = 0;
        let mut spl_skipped = false;
        let mut t22_count: usize = 0;
        let mut t22_skipped = false;
        let mut exceeds_cache_cap = false;
        let mut exhausted = true;

        let feed_partial = |tok: [u8; 32],
                            mint: [u8; 32],
                            prog: u8,
                            partial_raw: &mut Vec<([u8; 32], [u8; 32], u8)>,
                            all_prefix_len: &mut usize,
                            any_skipped: &mut bool,
                            spl_count: &mut usize,
                            spl_skipped: &mut bool,
                            t22_count: &mut usize,
                            t22_skipped: &mut bool| {
            match prog {
                TOKEN_PROGRAM_TAG_SPL => {
                    if *spl_count < cap_per_prog {
                        partial_raw.push((tok, mint, prog));
                        *spl_count += 1;
                        if !*any_skipped {
                            *all_prefix_len += 1;
                        }
                    } else {
                        *spl_skipped = true;
                        *any_skipped = true;
                    }
                }
                TOKEN_PROGRAM_TAG_2022 => {
                    if *t22_count < cap_per_prog {
                        partial_raw.push((tok, mint, prog));
                        *t22_count += 1;
                        if !*any_skipped {
                            *all_prefix_len += 1;
                        }
                    } else {
                        *t22_skipped = true;
                        *any_skipped = true;
                    }
                }
                _ => {
                    if !*any_skipped && partial_raw.len() < cap_per_prog {
                        partial_raw.push((tok, mint, prog));
                        *all_prefix_len += 1;
                    } else {
                        *any_skipped = true;
                    }
                }
            }
        };

        for item in iter {
            let (k, v) = item?;
            if k.len() != 64 || &k[0..32] != owner {
                break;
            }
            let entry: OwnerTokenEntry =
                bincode::deserialize(&v).context("failed to decode OwnerTokenEntry")?;
            let matches_filter = program_filter.map_or(true, |p| entry.program == p)
                && mint_filter.map_or(true, |m| entry.mint == *m);

            if matches_filter && filtered_raw.len() < limit {
                filtered_raw.push((entry.token_account, entry.mint, entry.program));
            }

            if !exceeds_cache_cap {
                if raw_all.len() < OWNER_TOKEN_MAX_ENTRIES_PER_OWNER {
                    raw_all.push((entry.token_account, entry.mint, entry.program));
                } else {
                    exceeds_cache_cap = true;
                    partial_raw.reserve(cap_per_prog.saturating_mul(2).min(OWNER_TOKEN_MAX_ENTRIES_PER_OWNER));
                    for (tok, mint, prog) in raw_all.drain(..) {
                        feed_partial(
                            tok,
                            mint,
                            prog,
                            &mut partial_raw,
                            &mut all_prefix_len,
                            &mut any_skipped,
                            &mut spl_count,
                            &mut spl_skipped,
                            &mut t22_count,
                            &mut t22_skipped,
                        );
                    }
                    raw_all.shrink_to_fit();
                    feed_partial(
                        entry.token_account,
                        entry.mint,
                        entry.program,
                        &mut partial_raw,
                        &mut all_prefix_len,
                        &mut any_skipped,
                        &mut spl_count,
                        &mut spl_skipped,
                        &mut t22_count,
                        &mut t22_skipped,
                    );
                    if filtered_raw.len() >= limit {
                        exhausted = false;
                        break;
                    }
                }
            } else {
                feed_partial(
                    entry.token_account,
                    entry.mint,
                    entry.program,
                    &mut partial_raw,
                    &mut all_prefix_len,
                    &mut any_skipped,
                    &mut spl_count,
                    &mut spl_skipped,
                    &mut t22_count,
                    &mut t22_skipped,
                );
                if filtered_raw.len() >= limit {
                    exhausted = false;
                    break;
                }
            }
        }

        if !exceeds_cache_cap {
            let mut total_spl = 0usize;
            let mut total_t22 = 0usize;
            let encoded: Vec<CachedOwnerToken> = raw_all
                .into_iter()
                .map(|(tok, mint, prog)| {
                    if prog == TOKEN_PROGRAM_TAG_SPL {
                        total_spl += 1;
                    } else if prog == TOKEN_PROGRAM_TAG_2022 {
                        total_t22 += 1;
                    }
                    CachedOwnerToken::from_parts(tok, mint, prog)
                })
                .collect();
            let total_len = encoded.len();
            let list = CachedOwnerTokenList {
                entries: Arc::new(encoded),
                complete: true,
                all_prefix_len: total_len,
                spl_count: total_spl,
                spl_complete: true,
                t22_count: total_t22,
                t22_complete: true,
            };
            let out = filter_cached_owner_tokens(&list, program_filter, mint_filter, limit);
            // What a layer brings that is not written out yet, nobody would take back.
            if new_rows.is_none() {
                self.owner_tokens_cache
                    .insert_if_epoch_matches(*owner, list, epoch_before);
            }
            return Ok(out);
        }

        let partial_encoded: Vec<CachedOwnerToken> = partial_raw
            .into_iter()
            .map(|(tok, mint, prog)| CachedOwnerToken::from_parts(tok, mint, prog))
            .collect();
        let partial_list = CachedOwnerTokenList {
            entries: Arc::new(partial_encoded),
            complete: false,
            all_prefix_len,
            spl_count,
            spl_complete: exhausted && !spl_skipped,
            t22_count,
            t22_complete: exhausted && !t22_skipped,
        };

        let out = if mint_filter.is_none() && partial_list.can_serve(program_filter, None, limit) {
            filter_cached_owner_tokens(&partial_list, program_filter, None, limit)
        } else {
            filtered_raw
                .into_iter()
                .map(|(tok, mint, prog)| CachedOwnerToken::from_parts(tok, mint, prog))
                .collect()
        };

        if new_rows.is_none() {
            self.owner_tokens_cache
                .insert_if_epoch_matches(*owner, partial_list, epoch_before);
        }

        Ok(out)
    }

    /// Returns token accounts owned by `owner`, optionally filtered by `mint` and/or `program` (`0` = SPL, `1` = Token-2022).
    pub fn get_owner_tokens(
        &self,
        owner: &[u8; 32],
        mint_filter: Option<&[u8; 32]>,
        program_filter: Option<u8>,
        limit: usize,
    ) -> Result<Vec<OwnerTokenEntry>> {
        if limit == 0 {
            return Ok(Vec::new());
        }
        let mut ropts = ReadOptions::default();
        ropts.set_prefix_same_as_start(true);
        ropts.set_iterate_lower_bound(owner.to_vec());
        if let Some(upper) = next_prefix_32(owner) {
            ropts.set_iterate_upper_bound(upper.to_vec());
        }

        let view = self.exact.view.load_full();
        let iter = self.index_rows(&view, Index::Owners, owner, ropts)?;

        let mut out = Vec::with_capacity(limit.min(64));
        for item in iter {
            let (k, v) = item?;
            if k.len() != 64 || &k[0..32] != owner {
                break;
            }
            let entry: OwnerTokenEntry =
                bincode::deserialize(&v).context("failed to decode OwnerTokenEntry")?;
            if let Some(mint) = mint_filter {
                if entry.mint != *mint {
                    continue;
                }
            }
            if let Some(prog) = program_filter {
                if entry.program != prog {
                    continue;
                }
            }
            out.push(entry);
            if out.len() >= limit {
                break;
            }
        }
        Ok(out)
    }

    /// Collects all unique account keys touched by a parsed transaction for `CF_ADDR_SIGS` indexing
    /// and stale tracking, including best-effort per-table resolution of v0 `address_table_lookups`
    /// (writable AND readonly) even when another lookup table in the same transaction is missing.
    ///
    /// Returns `(all_indexed_keys, all_writable_keys, unresolved_alt_tables)`.
    pub(crate) fn collect_all_indexed_keys_for_parsed_tx(
        &self,
        parsed: &crate::solana::ParsedTx,
    ) -> (Vec<[u8; 32]>, Vec<[u8; 32]>, Vec<[u8; 32]>) {
        let cap = parsed.all_keys.len() + parsed.programs.len() + 8;
        let mut seen_all: HashSet<[u8; 32]> = HashSet::with_capacity(cap);
        let mut all_indexed: Vec<[u8; 32]> = Vec::with_capacity(cap);
        let mut seen_writable: HashSet<[u8; 32]> = HashSet::with_capacity(parsed.writable.len() + 4);
        let mut all_writable: Vec<[u8; 32]> = Vec::with_capacity(parsed.writable.len() + 4);
        let mut unresolved_alts: Vec<[u8; 32]> = Vec::new();
        let mut seen_unresolved: HashSet<[u8; 32]> = HashSet::new();

        let invokes_bpf_loader = parsed.programs.iter().any(is_bpf_loader_program);
        let is_eligible_writable = |key: &[u8; 32]| -> bool {
            !is_non_mutable_reserved_key(key)
                && *key != WRAPPED_SOL_MINT
                && (invokes_bpf_loader || !parsed.programs.contains(key))
        };

        for &key in parsed
            .signers
            .iter()
            .chain(parsed.writable.iter())
            .chain(parsed.all_keys.iter())
            .chain(parsed.programs.iter())
        {
            if seen_all.insert(key) {
                all_indexed.push(key);
            }
        }

        // Always include fee payer (`signers[0]`) plus all static & resolved writable keys
        // (strictly excluding reserved builtins/sysvars, native wSOL mint, and invoked programs).
        if let Some(&fee_payer) = parsed.signers.first() {
            if is_eligible_writable(&fee_payer) && seen_writable.insert(fee_payer) {
                all_writable.push(fee_payer);
            }
        }
        for &key in &parsed.writable {
            if is_eligible_writable(&key) && seen_writable.insert(key) {
                all_writable.push(key);
            }
        }

        // When `solana::parse_transaction` experienced a partial ALT miss (`!alt_resolved`), it
        // drops `alt_readonly` keys across all tables. Resolve every in-bounds writable & readonly
        // index from the in-RAM `AltTableCache` so mints/pools/programs are never missed while
        // NEVER adding readonly ALT keys or reserved/program keys to `all_writable`.
        if !parsed.lookups.is_empty() && !parsed.alt_resolved {
            for lk in &parsed.lookups {
                match self.get_alt_table_cached(&lk.account_key) {
                    Some(addrs) => {
                        let num_entries = addrs.len();
                        let mut any_missing = false;
                        for &idx in &lk.writable_indexes {
                            if let Some(&k) = addrs.get(idx as usize) {
                                if seen_all.insert(k) {
                                    all_indexed.push(k);
                                }
                                if is_eligible_writable(&k) && seen_writable.insert(k) {
                                    all_writable.push(k);
                                }
                            } else {
                                any_missing = true;
                            }
                        }
                        for &idx in &lk.readonly_indexes {
                            if (idx as usize) < num_entries {
                                let k = addrs[idx as usize];
                                if seen_all.insert(k) {
                                    all_indexed.push(k);
                                }
                            } else {
                                any_missing = true;
                            }
                        }
                        if any_missing && seen_unresolved.insert(lk.account_key) {
                            unresolved_alts.push(lk.account_key);
                        }
                    }
                    None => {
                        if seen_unresolved.insert(lk.account_key) {
                            unresolved_alts.push(lk.account_key);
                        }
                    }
                }
            }
        }

        (all_indexed, all_writable, unresolved_alts)
    }

    /// Collects all unique account keys associated with a `StoredTx` (static signers, writable,
    /// programs, plus all static & v0 ALT-resolved readonly/writable keys parsed from `tx.raw`).
    fn collect_all_indexed_keys_for_stored_tx(&self, tx: &StoredTx) -> Vec<[u8; 32]> {
        let mut seen: HashSet<[u8; 32]> =
            HashSet::with_capacity(tx.signers.len() + tx.writable.len() + tx.programs.len() + 8);
        let mut out: Vec<[u8; 32]> =
            Vec::with_capacity(tx.signers.len() + tx.writable.len() + tx.programs.len() + 8);

        for &addr in tx
            .signers
            .iter()
            .chain(tx.writable.iter())
            .chain(tx.programs.iter())
        {
            if seen.insert(addr) {
                out.push(addr);
            }
        }

        if !tx.raw.is_empty() {
            if let Some(parsed) = crate::solana::parse_transaction_with_lookup(&tx.raw, |k| {
                self.get_alt_stored_account_cached(k)
            }) {
                let (parsed_keys, _, _) = self.collect_all_indexed_keys_for_parsed_tx(&parsed);
                for key in parsed_keys {
                    if seen.insert(key) {
                        out.push(key);
                    }
                }
            }
        }

        out
    }

    /// Atomically persists a block, all its non-vote transactions, and newest-first `addr_sigs`
    /// index entries for EVERY unique static + v0 ALT-resolved account key (signers, writable,
    /// readonly, mints, pools, and programs) in each transaction.
    pub fn put_block_and_txs(&self, block: &StoredBlock, txs: &[StoredTx]) -> Result<()> {
        let keys_per_tx: Vec<Vec<[u8; 32]>> = txs
            .iter()
            .map(|tx| self.collect_all_indexed_keys_for_stored_tx(tx))
            .collect();
        self.put_block_and_txs_with_keys(block, txs, &keys_per_tx)
    }

    /// Fast-path variant of [`Self::put_block_and_txs`] accepting pre-resolved account keys per
    /// transaction (from `tap.rs`'s parallel parse pool) to avoid redundant re-parsing on live blocks.
    pub fn put_block_and_txs_with_keys(
        &self,
        block: &StoredBlock,
        txs: &[StoredTx],
        indexed_keys_per_tx: &[Vec<[u8; 32]>],
    ) -> Result<()> {
        self.put_block_with_touches(block, txs, indexed_keys_per_tx, None)
    }

    /// The same with the accounts that the block could have written. They are stored in the same batch and
    /// marked before the block counts, so that no reader takes one of them for untouched.
    pub fn put_block_with_touches(
        &self,
        block: &StoredBlock,
        txs: &[StoredTx],
        indexed_keys_per_tx: &[Vec<[u8; 32]>],
        touches: Option<&Touches>,
    ) -> Result<()> {
        let encoded_block = bincode::serialize(block).context("failed to encode StoredBlock")?;

        struct PreparedTx {
            sig: [u8; 64],
            encoded_tx: Vec<u8>,
            encoded_addr_sig: Vec<u8>,
            addr_keys: Vec<[u8; 44]>,
        }

        let mut prepared = Vec::with_capacity(txs.len());
        let mut total_sigs: u64 = 0;

        for (idx, tx) in txs.iter().enumerate() {
            let encoded_tx = bincode::serialize(tx).context("failed to encode StoredTx")?;
            let encoded_addr_sig = history::list_row(block, idx, tx)?;

            let extra = indexed_keys_per_tx
                .get(idx)
                .map(|v| v.as_slice())
                .unwrap_or(&[]);
            let cap = tx.signers.len() + tx.writable.len() + tx.programs.len() + extra.len();
            let mut unique_addrs: HashSet<[u8; 32]> = HashSet::with_capacity(cap);
            let mut addr_keys = Vec::with_capacity(cap);
            for addr in tx
                .signers
                .iter()
                .chain(tx.writable.iter())
                .chain(tx.programs.iter())
                .chain(extra.iter())
            {
                if unique_addrs.insert(*addr) {
                    addr_keys.push(addr_sig_key(addr, tx.slot, tx.tx_index));
                }
            }
            total_sigs += addr_keys.len() as u64;
            prepared.push(PreparedTx {
                sig: tx.signature,
                encoded_tx,
                encoded_addr_sig,
                addr_keys,
            });
        }

        let cf_blocks = self.cf(CF_BLOCKS)?;
        let cf_meta = self.cf(CF_META)?;

        let slot_key = block.slot.to_be_bytes();

        let _guard = self
            .block_write_lock
            .lock()
            .map_err(|_| anyhow!("state db block write lock poisoned"))?;

        let Some(mut shelf) = self.shelf_for(block.slot)? else {
            return Ok(());
        };
        let [cf_txs, cf_addr_sigs] = self.families_of(&shelf)?;
        let block_existed = self.db.get_cf(&cf_blocks, slot_key)?.is_some();

        let mut batch = WriteBatch::default();
        batch.put_cf(&cf_blocks, slot_key, &encoded_block);

        for p in &prepared {
            batch.put_cf(&cf_txs, p.sig, &p.encoded_tx);
            for key in &p.addr_keys {
                batch.put_cf(&cf_addr_sigs, key, &p.encoded_addr_sig);
            }
        }

        let prev_indexed = self.indexed_slot.load(Ordering::Relaxed);
        let new_indexed = prev_indexed.max(block.slot);
        let new_blocks = if block_existed {
            self.blocks_count.load(Ordering::Relaxed)
        } else {
            self.blocks_count.load(Ordering::Relaxed).saturating_add(1)
        };
        let new_txs = if block_existed {
            self.txs_count.load(Ordering::Relaxed)
        } else {
            self.txs_count
                .load(Ordering::Relaxed)
                .saturating_add(prepared.len() as u64)
        };
        let new_sigs = if block_existed {
            self.sigs_count.load(Ordering::Relaxed)
        } else {
            self.sigs_count
                .load(Ordering::Relaxed)
                .saturating_add(total_sigs)
        };

        batch.put_cf(&cf_meta, META_INDEXED_SLOT, new_indexed.to_le_bytes());
        batch.put_cf(&cf_meta, META_BLOCKS_COUNT, new_blocks.to_le_bytes());
        batch.put_cf(&cf_meta, META_TXS_COUNT, new_txs.to_le_bytes());
        batch.put_cf(&cf_meta, META_SIGS_COUNT, new_sigs.to_le_bytes());
        self.add_to_chain(&mut batch, block)?;
        self.add_known_results(&mut batch, block, txs)?;
        let added = if block_existed { [0; 3] } else { [1, prepared.len() as u64, total_sigs] };
        self.add_to_volumes(&mut batch, &mut shelf, added)?;
        if let Some(touches) = touches {
            batch.put_cf(
                &self.cf(CF_DIRTY_SLOTS)?,
                touches.row_key(),
                touches.encode(),
            );
        }

        self.db.write(batch)?;

        self.shelve(shelf);
        if let Some(touches) = touches {
            self.exact.touch.record(touches);
        }
        self.indexed_slot.store(new_indexed, Ordering::Release);
        self.blocks_count.store(new_blocks, Ordering::Release);
        self.txs_count.store(new_txs, Ordering::Release);
        self.sigs_count.store(new_sigs, Ordering::Release);

        Ok(())
    }

    /// Reads a stored block by slot.
    pub fn get_block(&self, slot: u64) -> Result<Option<StoredBlock>> {
        let cf = self.cf(CF_BLOCKS)?;
        match self.db.get_cf(&cf, slot.to_be_bytes())? {
            Some(raw) => {
                let blk: StoredBlock =
                    bincode::deserialize(&raw).context("failed to decode StoredBlock")?;
                Ok(Some(blk))
            }
            None => Ok(None),
        }
    }

    /// Reads a stored transaction by 64-byte signature, with its result if that is known.
    pub fn get_tx(&self, sig: &[u8; 64]) -> Result<Option<StoredTx>> {
        match self.tx_row(sig)? {
            Some(raw) => {
                let mut tx = decode_stored_tx(&raw).context("failed to decode StoredTx")?;
                self.results().complete(&mut tx)?;
                Ok(Some(tx))
            }
            None => Ok(None),
        }
    }

    /// Batch-reads transaction statuses including the `exec_verified` flag (`(slot, err, exec_verified)`).
    pub fn get_txs_status_batch_verified(
        &self,
        sigs: &[[u8; 64]],
    ) -> Result<Vec<Option<(u64, Option<String>, bool)>>> {
        let statuses = self.statuses(sigs)?.into_iter();
        Ok(statuses.map(|tx| tx.map(|tx| (tx.slot, tx.err, tx.verified))).collect())
    }

    /// Where these transactions are recorded, and how they ended.
    pub fn statuses(&self, signatures: &[[u8; 64]]) -> Result<Vec<Option<TxStatus>>> {
        let mut results = self.results();
        let status = |row: Option<Vec<u8>>| {
            let Some(raw) = row else { return Ok(None) };
            let StoredTx { slot, tx_index: place, .. } = decode_stored_tx(&raw).context("failed to decode StoredTx")?;
            let (verified, err) = results.of(slot, place)?;
            Ok(Some(TxStatus { slot, place, verified, err }))
        };
        self.tx_rows(signatures)?.into_iter().map(status).collect()
    }

    /// Returns newest-first transaction signatures touching `addr`, supporting Solana `before` and `until` cursors.
    pub fn get_signatures_for_address(
        &self,
        addr: &[u8; 32],
        limit: usize,
        before: Option<&[u8; 64]>,
        until: Option<&[u8; 64]>,
    ) -> Result<Vec<AddrSigEntry>> {
        self.signatures_for_address_up_to(u64::MAX, addr, limit, before, until)
    }

    /// Records all writable keys modified in `slot` while a snapshot is loading so they can be reconciled later.
    pub fn record_dirty_slot(&self, slot: u64, writable_keys: &[[u8; 32]]) -> Result<()> {
        if writable_keys.is_empty() {
            return Ok(());
        }
        let cf = self.cf(CF_DIRTY_SLOTS)?;

        let mut unique = HashSet::with_capacity(writable_keys.len());
        let mut payload = Vec::with_capacity(writable_keys.len() * 32);
        for k in writable_keys {
            if unique.insert(*k) {
                payload.extend_from_slice(k);
            }
        }

        let seq = self.dirty_seq.fetch_add(1, Ordering::Relaxed);
        let mut key = [0u8; 16];
        key[0..8].copy_from_slice(&slot.to_be_bytes());
        key[8..16].copy_from_slice(&seq.to_be_bytes());

        self.db.put_cf(&cf, key, payload)?;
        Ok(())
    }

    /// Scans `dirty_slots` for every `slot > snap_slot`, marks any account whose stored `slot <= snap_slot`
    /// as `stale = true, sure = false` (and writes a `stale = true, sure = false` marker row for
    /// newly-created post-snapshot accounts not present in `CF_ACCOUNTS`), deletes processed
    /// `dirty_slots` entries `<= snap_slot`, and returns the number of accounts reconciled.
    pub fn reconcile_dirty_since(&self, snap_slot: u64) -> Result<u64> {
        // With an exact slot the marks stand beside the rows, see `touched_since_exact`.
        if self.exact_slot() > 0 {
            return Ok(0);
        }
        let _guard = self
            .account_write_lock
            .lock()
            .map_err(|_| anyhow!("state db account write lock poisoned"))?;
        let cf_dirty = self.cf(CF_DIRTY_SLOTS)?;
        let cf_accounts = self.cf(CF_ACCOUNTS)?;
        let cf_meta = self.cf(CF_META)?;

        let cf_dirty = self.cf(CF_DIRTY_SLOTS)?;
        let cf_accounts = self.cf(CF_ACCOUNTS)?;
        let cf_meta = self.cf(CF_META)?;

        let mut old_dirty_keys: Vec<Vec<u8>> = Vec::new();
        let mut dirty_pubkeys: HashMap<[u8; 32], u64> = HashMap::new();

        for item in self.db.iterator_cf(&cf_dirty, IteratorMode::Start) {
            let (k, v) = item?;
            if k.len() < 8 {
                old_dirty_keys.push(k.to_vec());
                continue;
            }
            let slot = u64::from_be_bytes(k[0..8].try_into().unwrap());
            if k.len() == TOUCH_KEY_LEN {
                // A touch row belongs to the exact slot, which forgets it by itself.
                continue;
            }
            if slot <= snap_slot {
                old_dirty_keys.push(k.to_vec());
            } else {
                for chunk in v.chunks_exact(32) {
                    let mut pk = [0u8; 32];
                    pk.copy_from_slice(chunk);
                    dirty_pubkeys
                        .entry(pk)
                        .and_modify(|s| {
                            if slot > *s {
                                *s = slot;
                            }
                        })
                        .or_insert(slot);
                }
            }
        }

        let all_dirty: Vec<([u8; 32], u64)> = dirty_pubkeys.into_iter().collect();
        let mut reconciled: u64 = 0;

        for chunk in all_dirty.chunks(4096) {
            let results = self
                .db
                .multi_get_cf(chunk.iter().map(|(pk, _)| (&cf_accounts, pk.as_slice())));
            let mut batch = WriteBatch::default();
            let mut updated_keys: Vec<[u8; 32]> = Vec::new();
            let mut batch_updates = 0usize;
            let mut new_accounts_delta: u64 = 0;

            for (&(pk, dirty_slot), res) in chunk.iter().zip(results.into_iter()) {
                if is_non_mutable_reserved_key(&pk) || pk == WRAPPED_SOL_MINT {
                    continue;
                }
                match res? {
                    Some(raw) => {
                        if raw.len() >= 8 {
                            let stored_slot = u64::from_le_bytes(raw[0..8].try_into().unwrap());
                            if stored_slot > snap_slot {
                                continue;
                            }
                        }
                        let mut acct: StoredAccount = bincode::deserialize(&raw)
                            .context("failed to decode StoredAccount")?;
                        if acct.executable || is_bpf_loader_or_native_owner(&acct.owner) {
                            continue;
                        }
                        if acct.slot <= snap_slot && (!acct.stale || acct.sure) {
                            acct.stale = true;
                            acct.sure = false;
                            acct.slot = dirty_slot;
                            let enc = bincode::serialize(&acct)?;
                            batch.put_cf(&cf_accounts, pk, enc);
                            updated_keys.push(pk);
                            reconciled += 1;
                            batch_updates += 1;
                        }
                    }
                    None => {
                        let marker = StoredAccount {
                            slot: dirty_slot,
                            lamports: 0,
                            owner: SYSTEM_PROGRAM_ID,
                            executable: false,
                            rent_epoch: 0,
                            sure: false,
                            stale: true,
                            data: Vec::new(),
                        };
                        let enc = bincode::serialize(&marker)?;
                        batch.put_cf(&cf_accounts, pk, enc);
                        updated_keys.push(pk);
                        reconciled += 1;
                        batch_updates += 1;
                        new_accounts_delta += 1;
                    }
                }
            }

            if batch_updates > 0 {
                let new_accts = self
                    .accounts_count
                    .load(Ordering::Relaxed)
                    .saturating_add(new_accounts_delta);
                if new_accounts_delta > 0 {
                    batch.put_cf(&cf_meta, META_ACCOUNTS_COUNT, new_accts.to_le_bytes());
                }
                for key in &updated_keys {
                    self.hot_accounts.invalidate(key);
                    self.alt_cache.invalidate(key);
                    self.mint_decimals.invalidate(key);
                }
                self.db.write(batch)?;
                for key in &updated_keys {
                    self.hot_accounts.invalidate(key);
                    self.alt_cache.invalidate(key);
                    self.mint_decimals.invalidate(key);
                }
                if new_accounts_delta > 0 {
                    self.accounts_count.store(new_accts, Ordering::Release);
                }
            }
        }

        if !old_dirty_keys.is_empty() {
            let mut del_batch = WriteBatch::default();
            for dk in &old_dirty_keys {
                del_batch.delete_cf(&cf_dirty, dk);
            }
            self.db.write(del_batch)?;
        }

        Ok(reconciled)
    }

    /// Marks the full snapshot as ready at `snap_slot`, flushing bulk-loaded memtables to disk
    /// and persisting durable metadata counters in `meta`.
    pub fn set_snapshot_ready(&self, snap_slot: u64) -> Result<()> {
        #[cfg(test)]
        self.break_here(Broken::Mark)?;
        // Canonical lock acquisition order: account_write_lock -> block_write_lock (deadlock-free).
        let _acct_guard = self
            .account_write_lock
            .lock()
            .map_err(|_| anyhow!("state db account write lock poisoned"))?;
        let _block_guard = self
            .block_write_lock
            .lock()
            .map_err(|_| anyhow!("state db block write lock poisoned"))?;

        // Flush bulk-ingested column families (written with disable_wal = true) to durable SSTs.
        for cf_name in [
            CF_ACCOUNTS,
            CF_OWNER_TOKENS,
            CF_OWNER_BY_TOKEN,
            CF_EPOCH_STAKES,
            CF_META,
        ] {
            let cf = self.cf(cf_name)?;
            self.db.flush_cf(&cf)?;
        }

        let cf_meta = self.cf(CF_META)?;
        let mut batch = WriteBatch::default();
        batch.put_cf(&cf_meta, META_SNAPSHOT_READY, [1u8]);
        batch.put_cf(&cf_meta, META_STAKE_VOTE_MIRRORED, [1u8]);
        batch.put_cf(&cf_meta, META_SNAPSHOT_SLOT, snap_slot.to_le_bytes());
        batch.put_cf(
            &cf_meta,
            META_INDEXED_SLOT,
            self.indexed_slot.load(Ordering::Acquire).to_le_bytes(),
        );
        batch.put_cf(
            &cf_meta,
            META_ACCOUNTS_COUNT,
            self.accounts_count.load(Ordering::Acquire).to_le_bytes(),
        );
        batch.put_cf(
            &cf_meta,
            META_OWNER_TOKENS_COUNT,
            self.owner_tokens_count
                .load(Ordering::Acquire)
                .to_le_bytes(),
        );
        batch.put_cf(
            &cf_meta,
            META_BLOCKS_COUNT,
            self.blocks_count.load(Ordering::Acquire).to_le_bytes(),
        );
        batch.put_cf(
            &cf_meta,
            META_TXS_COUNT,
            self.txs_count.load(Ordering::Acquire).to_le_bytes(),
        );
        batch.put_cf(
            &cf_meta,
            META_SIGS_COUNT,
            self.sigs_count.load(Ordering::Acquire).to_le_bytes(),
        );

        let mut wopts = WriteOptions::default();
        wopts.set_sync(true);
        self.db.write_opt(batch, &wopts)?;

        self.snapshot_slot.store(snap_slot, Ordering::Release);
        self.snapshot_ready.store(true, Ordering::Release);
        self.stake_vote_mirrored.store(true, Ordering::Release);

        Ok(())
    }

    /// Persists frozen validator identity stakes `(node_pubkey, active_stake_lamports)` for `epoch`.
    pub fn put_epoch_stakes(&self, epoch: u64, stakes: &[([u8; 32], u64)]) -> Result<()> {
        let cf = self.cf(CF_EPOCH_STAKES)?;
        let key = epoch_tagged_key(EPOCH_STAKES_KEY_PREFIX, epoch);
        let mut buf = Vec::with_capacity(5 + stakes.len() * 40);
        buf.push(EPOCH_STORAGE_VERSION);
        buf.extend_from_slice(&(stakes.len() as u32).to_le_bytes());
        for (pk, stake) in stakes {
            buf.extend_from_slice(pk);
            buf.extend_from_slice(&stake.to_le_bytes());
        }
        self.db.put_cf(&cf, key, buf)?;
        Ok(())
    }

    /// Reads frozen validator identity stakes for `epoch`, if present.
    pub fn get_epoch_stakes(&self, epoch: u64) -> Result<Option<Vec<([u8; 32], u64)>>> {
        let cf = self.cf(CF_EPOCH_STAKES)?;
        let key = epoch_tagged_key(EPOCH_STAKES_KEY_PREFIX, epoch);
        let Some(raw) = self.db.get_cf(&cf, key)? else {
            return Ok(None);
        };
        if raw.len() < 5 || raw[0] != EPOCH_STORAGE_VERSION {
            bail!("invalid epoch stakes record header for epoch {epoch}");
        }
        let count = u32::from_le_bytes(raw[1..5].try_into().unwrap()) as usize;
        let expected_len = 5usize
            .checked_add(count.checked_mul(40).ok_or_else(|| anyhow!("epoch stakes count overflow"))?)
            .ok_or_else(|| anyhow!("epoch stakes length overflow"))?;
        if raw.len() != expected_len {
            bail!(
                "corrupted epoch stakes record for epoch {epoch}: expected {expected_len} bytes, got {}",
                raw.len()
            );
        }
        let mut out = Vec::with_capacity(count);
        let mut pos = 5usize;
        for _ in 0..count {
            let mut pk = [0u8; 32];
            pk.copy_from_slice(&raw[pos..pos + 32]);
            let stake = u64::from_le_bytes(raw[pos + 32..pos + 40].try_into().unwrap());
            pos += 40;
            out.push((pk, stake));
        }
        Ok(Some(out))
    }

    /// Persists frozen SIMD-0180 vote-keyed stakes `(vote_pubkey, node_pubkey, active_stake_lamports)` for `epoch`.
    pub fn put_epoch_vote_stakes(
        &self,
        epoch: u64,
        stakes: &[([u8; 32], [u8; 32], u64)],
    ) -> Result<()> {
        let cf = self.cf(CF_EPOCH_STAKES)?;
        let key = epoch_tagged_key(EPOCH_VOTE_STAKES_KEY_PREFIX, epoch);
        let mut buf = Vec::with_capacity(5 + stakes.len() * 72);
        buf.push(EPOCH_STORAGE_VERSION);
        buf.extend_from_slice(&(stakes.len() as u32).to_le_bytes());
        for (vote_pk, node_pk, stake) in stakes {
            buf.extend_from_slice(vote_pk);
            buf.extend_from_slice(node_pk);
            buf.extend_from_slice(&stake.to_le_bytes());
        }
        self.db.put_cf(&cf, key, buf)?;
        Ok(())
    }

    /// Reads frozen SIMD-0180 vote-keyed stakes for `epoch`, if present.
    pub fn get_epoch_vote_stakes(
        &self,
        epoch: u64,
    ) -> Result<Option<Vec<([u8; 32], [u8; 32], u64)>>> {
        let cf = self.cf(CF_EPOCH_STAKES)?;
        let key = epoch_tagged_key(EPOCH_VOTE_STAKES_KEY_PREFIX, epoch);
        let Some(raw) = self.db.get_cf(&cf, key)? else {
            return Ok(None);
        };
        if raw.len() < 5 || raw[0] != EPOCH_STORAGE_VERSION {
            bail!("invalid epoch vote stakes record header for epoch {epoch}");
        }
        let count = u32::from_le_bytes(raw[1..5].try_into().unwrap()) as usize;
        let expected_len = 5usize
            .checked_add(count.checked_mul(72).ok_or_else(|| anyhow!("epoch vote stakes count overflow"))?)
            .ok_or_else(|| anyhow!("epoch vote stakes length overflow"))?;
        if raw.len() != expected_len {
            bail!(
                "corrupted epoch vote stakes record for epoch {epoch}: expected {expected_len} bytes, got {}",
                raw.len()
            );
        }
        let mut out = Vec::with_capacity(count);
        let mut pos = 5usize;
        for _ in 0..count {
            let mut vote_pk = [0u8; 32];
            vote_pk.copy_from_slice(&raw[pos..pos + 32]);
            let mut node_pk = [0u8; 32];
            node_pk.copy_from_slice(&raw[pos + 32..pos + 64]);
            let stake = u64::from_le_bytes(raw[pos + 64..pos + 72].try_into().unwrap());
            pos += 72;
            out.push((vote_pk, node_pk, stake));
        }
        Ok(Some(out))
    }

    /// Persists the computed 4-slot leader turns for `epoch` using compact dictionary encoding.
    ///
    /// Layout: `version(1B) | source_len(u16 LE) | source_utf8 | dict_len(u32 LE) |
    ///          dict_len * (key[32] + stake u64 LE) | turns_len(u32 LE) | turns_len * idx(u32 LE)`.
    pub fn put_epoch_schedule(
        &self,
        epoch: u64,
        source: &str,
        turns: &[([u8; 32], u64)],
    ) -> Result<()> {
        let source_bytes = source.as_bytes();
        if source_bytes.len() > u16::MAX as usize {
            bail!("epoch schedule source string too long");
        }

        let mut dict: Vec<([u8; 32], u64)> = Vec::new();
        let mut dict_idx: HashMap<([u8; 32], u64), u32> = HashMap::new();
        let mut turn_indices: Vec<u32> = Vec::with_capacity(turns.len());

        for &entry in turns {
            let idx = if let Some(&existing) = dict_idx.get(&entry) {
                existing
            } else {
                let next = dict.len() as u32;
                dict.push(entry);
                dict_idx.insert(entry, next);
                next
            };
            turn_indices.push(idx);
        }

        let total_size = 1 + 2 + source_bytes.len() + 4 + dict.len() * 40 + 4 + turn_indices.len() * 4;
        let mut buf = Vec::with_capacity(total_size);
        buf.push(EPOCH_STORAGE_VERSION);
        buf.extend_from_slice(&(source_bytes.len() as u16).to_le_bytes());
        buf.extend_from_slice(source_bytes);
        buf.extend_from_slice(&(dict.len() as u32).to_le_bytes());
        for (pk, stake) in &dict {
            buf.extend_from_slice(pk);
            buf.extend_from_slice(&stake.to_le_bytes());
        }
        buf.extend_from_slice(&(turn_indices.len() as u32).to_le_bytes());
        for idx in &turn_indices {
            buf.extend_from_slice(&idx.to_le_bytes());
        }

        let cf = self.cf(CF_EPOCH_STAKES)?;
        let key = epoch_tagged_key(EPOCH_SCHEDULE_KEY_PREFIX, epoch);
        self.db.put_cf(&cf, key, buf)?;
        Ok(())
    }

    /// Reads the cached epoch leader schedule `(source, turns)` for `epoch`, if present.
    pub fn get_epoch_schedule(
        &self,
        epoch: u64,
    ) -> Result<Option<(String, Vec<([u8; 32], u64)>)>> {
        let cf = self.cf(CF_EPOCH_STAKES)?;
        let key = epoch_tagged_key(EPOCH_SCHEDULE_KEY_PREFIX, epoch);
        let Some(raw) = self.db.get_cf(&cf, key)? else {
            return Ok(None);
        };
        if raw.len() < 3 || raw[0] != EPOCH_STORAGE_VERSION {
            bail!("invalid epoch schedule record header for epoch {epoch}");
        }
        let source_len = u16::from_le_bytes(raw[1..3].try_into().unwrap()) as usize;
        let mut pos = 3usize;
        if pos + source_len + 4 > raw.len() {
            bail!("truncated epoch schedule source for epoch {epoch}");
        }
        let source = std::str::from_utf8(&raw[pos..pos + source_len])
            .context("invalid UTF-8 in epoch schedule source")?
            .to_string();
        pos += source_len;

        let dict_len = u32::from_le_bytes(raw[pos..pos + 4].try_into().unwrap()) as usize;
        pos += 4;
        let dict_bytes = dict_len
            .checked_mul(40)
            .ok_or_else(|| anyhow!("epoch schedule dict length overflow"))?;
        if pos + dict_bytes + 4 > raw.len() {
            bail!("truncated epoch schedule dictionary for epoch {epoch}");
        }

        let mut dict = Vec::with_capacity(dict_len);
        for _ in 0..dict_len {
            let mut pk = [0u8; 32];
            pk.copy_from_slice(&raw[pos..pos + 32]);
            let stake = u64::from_le_bytes(raw[pos + 32..pos + 40].try_into().unwrap());
            pos += 40;
            dict.push((pk, stake));
        }

        let turns_len = u32::from_le_bytes(raw[pos..pos + 4].try_into().unwrap()) as usize;
        pos += 4;
        let turns_bytes = turns_len
            .checked_mul(4)
            .ok_or_else(|| anyhow!("epoch schedule turns length overflow"))?;
        if pos + turns_bytes != raw.len() {
            bail!(
                "corrupted epoch schedule turns payload for epoch {epoch}: expected {} bytes, got {}",
                pos + turns_bytes,
                raw.len()
            );
        }

        let mut turns = Vec::with_capacity(turns_len);
        for _ in 0..turns_len {
            let idx = u32::from_le_bytes(raw[pos..pos + 4].try_into().unwrap()) as usize;
            pos += 4;
            let entry = *dict
                .get(idx)
                .ok_or_else(|| anyhow!("epoch schedule dict index {idx} out of bounds"))?;
            turns.push(entry);
        }

        Ok(Some((source, turns)))
    }

    /// Scans mirrored Stake (`0x01`), Vote (`0x02`), and Sysvar (`0x03`) accounts from `CF_EPOCH_STAKES`.
    pub fn scan_mirrored_stake_vote(
        &self,
    ) -> Result<(
        Vec<([u8; 32], StoredAccount)>,
        Vec<([u8; 32], StoredAccount)>,
        HashMap<[u8; 32], StoredAccount>,
    )> {
        let cf = self.cf(CF_EPOCH_STAKES)?;
        let mut ropts = ReadOptions::default();
        ropts.set_iterate_lower_bound(vec![MIRROR_PREFIX_STAKE]);
        ropts.set_iterate_upper_bound(vec![MIRROR_PREFIX_END]);

        let iter = self.db.iterator_cf_opt(
            &cf,
            ropts,
            IteratorMode::From(&[MIRROR_PREFIX_STAKE], Direction::Forward),
        );

        let mut stakes = Vec::new();
        let mut votes = Vec::new();
        let mut sysvars = HashMap::new();

        for item in iter {
            let (k, v) = item?;
            if k.len() != 33 {
                continue;
            }
            let prefix = k[0];
            if prefix >= MIRROR_PREFIX_END {
                break;
            }
            let mut pubkey = [0u8; 32];
            pubkey.copy_from_slice(&k[1..33]);
            let acct: StoredAccount =
                bincode::deserialize(&v).context("failed to decode mirrored StoredAccount")?;
            if acct.lamports == 0 || acct.data.is_empty() {
                continue;
            }
            match prefix {
                MIRROR_PREFIX_STAKE => stakes.push((pubkey, acct)),
                MIRROR_PREFIX_VOTE => votes.push((pubkey, acct)),
                MIRROR_PREFIX_SYSVAR => {
                    sysvars.insert(pubkey, acct);
                }
                _ => {}
            }
        }

        Ok((stakes, votes, sysvars))
    }

    /// One-time parallel streaming background scan of `CF_ACCOUNTS` across 16 key-prefix shards
    /// that populates `0x01`/`0x02`/`0x03` mirror entries in `CF_EPOCH_STAKES` on already-bootstrapped
    /// NVMe databases without blocking live HTTP/WS/tap traffic. Sets `meta["stake_vote_mirrored"] = 1`
    /// upon full completion and returns `(stake_accounts_mirrored, vote_accounts_mirrored)`.
    pub fn backfill_stake_vote_mirror_from_accounts(
        &self,
        cancel: &AtomicBool,
    ) -> Result<(u64, u64)> {
        let cf_meta = self.cf(CF_META)?;
        const CHUNK_SIZE: usize = 2_048;

        let total_stakes = AtomicU64::new(0);
        let total_votes = AtomicU64::new(0);

        let shard_results: Vec<Result<()>> = (0u8..16u8)
            .into_par_iter()
            .map(|shard| {
                let cf_accounts = self.cf(CF_ACCOUNTS)?;
                let cf_epoch_stakes = self.cf(CF_EPOCH_STAKES)?;

                let start_byte = shard << 4;
                let mut lower = [0u8; 32];
                lower[0] = start_byte;

                let mut ropts = ReadOptions::default();
                ropts.fill_cache(false);
                ropts.set_readahead_size(2 * 1024 * 1024);
                ropts.set_iterate_lower_bound(lower.to_vec());
                if shard < 15 {
                    let mut upper = [0u8; 32];
                    upper[0] = (shard + 1) << 4;
                    ropts.set_iterate_upper_bound(upper.to_vec());
                }

                let iter = self.db.iterator_cf_opt(
                    &cf_accounts,
                    ropts,
                    IteratorMode::From(&lower, Direction::Forward),
                );

                let mut pending: Vec<([u8; 33], u64, Vec<u8>)> = Vec::with_capacity(CHUNK_SIZE);
                let mut scanned: u64 = 0;

                let flush_chunk = |pending: &mut Vec<([u8; 33], u64, Vec<u8>)>| -> Result<()> {
                    if pending.is_empty() {
                        return Ok(());
                    }
                    let _guard = self
                        .account_write_lock
                        .lock()
                        .map_err(|_| anyhow!("state db account write lock poisoned"))?;

                    let existing = self.db.multi_get_cf(
                        pending
                            .iter()
                            .map(|(k, _, _)| (&cf_epoch_stakes, k.as_slice())),
                    );

                    let mut batch = WriteBatch::default();
                    let mut writes = 0usize;
                    for ((mkey, slot, raw), cur) in pending.drain(..).zip(existing.into_iter()) {
                        if let Some(prev) = cur? {
                            if prev.len() >= 8 {
                                let prev_slot =
                                    u64::from_le_bytes(prev[0..8].try_into().unwrap());
                                if prev_slot >= slot {
                                    continue;
                                }
                            }
                        }
                        batch.put_cf(&cf_epoch_stakes, mkey, raw);
                        writes += 1;
                    }
                    if writes > 0 {
                        self.db.write(batch)?;
                    }
                    Ok(())
                };

                for item in iter {
                    scanned += 1;
                    if scanned & 0x3fff == 0 && cancel.load(Ordering::Acquire) {
                        flush_chunk(&mut pending)?;
                        return Ok(());
                    }

                    let (k, v) = item?;
                    if k.len() != 32 || v.len() < 67 {
                        continue;
                    }
                    let mut pubkey = [0u8; 32];
                    pubkey.copy_from_slice(&k);

                    let Some(prefix) = mirror_prefix_from_raw(&pubkey, &v) else {
                        continue;
                    };
                    let lamports = u64::from_le_bytes(v[8..16].try_into().unwrap());
                    let data_len = u64::from_le_bytes(v[59..67].try_into().unwrap());
                    if lamports == 0 || data_len == 0 {
                        continue;
                    }
                    let slot = u64::from_le_bytes(v[0..8].try_into().unwrap());

                    match prefix {
                        MIRROR_PREFIX_STAKE => {
                            total_stakes.fetch_add(1, Ordering::Relaxed);
                        }
                        MIRROR_PREFIX_VOTE => {
                            total_votes.fetch_add(1, Ordering::Relaxed);
                        }
                        _ => {}
                    }

                    pending.push((mirror_account_key(prefix, &pubkey), slot, v.to_vec()));
                    if pending.len() >= CHUNK_SIZE {
                        flush_chunk(&mut pending)?;
                    }
                }

                flush_chunk(&mut pending)?;
                Ok(())
            })
            .collect();

        for res in shard_results {
            res?;
        }

        let stake_count = total_stakes.load(Ordering::Relaxed);
        let vote_count = total_votes.load(Ordering::Relaxed);

        if !cancel.load(Ordering::Acquire) {
            let _guard = self
                .account_write_lock
                .lock()
                .map_err(|_| anyhow!("state db account write lock poisoned"))?;
            self.db.put_cf(&cf_meta, META_STAKE_VOTE_MIRRORED, [1u8])?;
            self.stake_vote_mirrored.store(true, Ordering::Release);
        }

        Ok((stake_count, vote_count))
    }

    pub fn is_stake_vote_mirrored(&self) -> bool {
        self.stake_vote_mirrored.load(Ordering::Acquire)
    }

    /// Persists the SIMD-0357 stake-ranked `EpochBlsSet` for `epoch` into `CF_EPOCH_STAKES`, unless the chain's own one is there.
    pub fn put_epoch_bls_validators(
        &self,
        epoch: u64,
        set: &crate::manifest::EpochBlsSet,
    ) -> Result<()> {
        if self.get_frozen_epoch_bls_set(epoch)?.is_some() {
            return Ok(());
        }
        let cf = self.cf(CF_EPOCH_STAKES)?;
        let key = epoch_tagged_key(EPOCH_BLS_KEY_PREFIX, epoch);
        self.db.put_cf(&cf, key, Self::epoch_bls_record(set))?;
        Ok(())
    }

    /// Persists the set that the chain froze for `epoch`, out of the `epoch_stakes` of a snapshot manifest. The chain counts the
    /// votes of an epoch with the BLS keys that the vote accounts had one epoch earlier, so this one stands above any set that is
    /// made of the vote accounts of today.
    pub fn put_frozen_epoch_bls_set(
        &self,
        epoch: u64,
        set: &crate::manifest::EpochBlsSet,
    ) -> Result<()> {
        let cf = self.cf(CF_EPOCH_STAKES)?;
        let mut batch = WriteBatch::default();
        batch.put_cf(&cf, epoch_tagged_key(EPOCH_BLS_KEY_PREFIX, epoch), Self::epoch_bls_record(set));
        batch.put_cf(&cf, epoch_tagged_key(EPOCH_FROZEN_BLS_KEY_PREFIX, epoch), set.epoch_validator_set_root);
        self.db.write(batch)?;
        Ok(())
    }

    /// The set that the chain froze for `epoch`, if a snapshot manifest has brought it and it still stands there.
    pub fn get_frozen_epoch_bls_set(&self, epoch: u64) -> Result<Option<crate::manifest::EpochBlsSet>> {
        let cf = self.cf(CF_EPOCH_STAKES)?;
        let Some(root) = self.db.get_cf(&cf, epoch_tagged_key(EPOCH_FROZEN_BLS_KEY_PREFIX, epoch))? else {
            return Ok(None);
        };
        // An older version knows nothing of the root and writes over the set alone.
        let set = self.get_epoch_bls_validators(epoch)?;
        Ok(set.filter(|set| !set.validators.is_empty() && set.epoch_validator_set_root[..] == root[..]))
    }

    fn epoch_bls_record(set: &crate::manifest::EpochBlsSet) -> Vec<u8> {
        let mut buf = Vec::with_capacity(
            1 + 8 + 8 + 4 + 32 + 4 + set.validators.len() * crate::manifest::BBLS_RECORD_LEN,
        );
        buf.push(EPOCH_STORAGE_VERSION);
        buf.extend_from_slice(&set.total_stake.to_le_bytes());
        buf.extend_from_slice(&set.bls_stake.to_le_bytes());
        buf.extend_from_slice(&(set.total_validators as u32).to_le_bytes());
        buf.extend_from_slice(&set.epoch_validator_set_root);
        buf.extend_from_slice(&(set.validators.len() as u32).to_le_bytes());
        for v in &set.validators {
            buf.extend_from_slice(&v.vote_pubkey);
            buf.extend_from_slice(&v.node_pubkey);
            buf.extend_from_slice(&v.stake.to_le_bytes());
            buf.extend_from_slice(&v.bls_pubkey);
        }
        buf
    }

    /// Reads the cached `EpochBlsSet` for `epoch` from `CF_EPOCH_STAKES`, if present.
    pub fn get_epoch_bls_validators(
        &self,
        epoch: u64,
    ) -> Result<Option<crate::manifest::EpochBlsSet>> {
        let cf = self.cf(CF_EPOCH_STAKES)?;
        let key = epoch_tagged_key(EPOCH_BLS_KEY_PREFIX, epoch);
        let Some(raw) = self.db.get_cf(&cf, key)? else {
            return Ok(None);
        };
        const HEADER: usize = 1 + 8 + 8 + 4 + 32 + 4;
        if raw.len() < HEADER || raw[0] != EPOCH_STORAGE_VERSION {
            bail!("invalid epoch BLS record header for epoch {epoch}");
        }
        let total_stake = u64::from_le_bytes(raw[1..9].try_into().unwrap());
        let total_validators = u32::from_le_bytes(raw[17..21].try_into().unwrap()) as usize;
        let count = u32::from_le_bytes(raw[53..57].try_into().unwrap()) as usize;
        let expected_len = HEADER
            .checked_add(
                count
                    .checked_mul(crate::manifest::BBLS_RECORD_LEN)
                    .ok_or_else(|| anyhow!("epoch BLS count overflow"))?,
            )
            .ok_or_else(|| anyhow!("epoch BLS length overflow"))?;
        if raw.len() != expected_len {
            bail!(
                "corrupted epoch BLS record for epoch {epoch}: expected {expected_len}, got {}",
                raw.len()
            );
        }
        let mut validators = Vec::with_capacity(count);
        let mut pos = HEADER;
        for _ in 0..count {
            let mut vote_pubkey = [0u8; 32];
            let mut node_pubkey = [0u8; 32];
            let mut bls_pubkey = [0u8; 48];
            vote_pubkey.copy_from_slice(&raw[pos..pos + 32]);
            node_pubkey.copy_from_slice(&raw[pos + 32..pos + 64]);
            let stake = u64::from_le_bytes(raw[pos + 64..pos + 72].try_into().unwrap());
            bls_pubkey.copy_from_slice(&raw[pos + 72..pos + 120]);
            pos += crate::manifest::BBLS_RECORD_LEN;
            validators.push(crate::manifest::EpochBlsValidator {
                vote_pubkey,
                node_pubkey,
                stake,
                bls_pubkey,
            });
        }
        // Older versions have ranked validators with the same stake otherwise. So the order, the stake and the root of
        // the record do not count.
        let set = crate::manifest::EpochBlsSet::new(epoch, total_stake, total_validators, validators);
        Ok(Some(set))
    }

    /// Persists the SIMD-0357 stake-ranked `EpochBlsSet` for `epoch` into `CF_EPOCH_STAKES`.
    #[inline]
    pub fn put_epoch_bls_set(
        &self,
        epoch: u64,
        set: &crate::manifest::EpochBlsSet,
    ) -> Result<()> {
        self.put_epoch_bls_validators(epoch, set)
    }

    /// Reads the cached `EpochBlsSet` for `epoch` from `CF_EPOCH_STAKES`, if present.
    #[inline]
    pub fn get_epoch_bls_set(&self, epoch: u64) -> Result<Option<crate::manifest::EpochBlsSet>> {
        self.get_epoch_bls_validators(epoch)
    }

    /// Scans Vote program (`Vote111111111111111111111111111111111111111`) accounts from
    /// `CF_PROGRAM_ACCOUNTS` (falling back safely to mirrored Vote accounts in `CF_EPOCH_STAKES`
    /// if empty), extracts `VoteStateV4` compressed 48-byte BLS pubkeys and stakes, builds the
    /// SIMD-0357 stake-ranked `EpochBlsSet` with `epoch_validator_set_root`, and persists it via
    /// [`Self::put_epoch_bls_set`].
    ///
    /// Only for an epoch of which no snapshot manifest has told the keys yet. A validator may change its key at any time, but the
    /// chain goes on counting its votes under the frozen one: with one wrong key out of 642, most proofs of finality fail.
    pub fn scan_vote_accounts_for_bls(&self, epoch: u64) -> Result<crate::manifest::EpochBlsSet> {
        if let Some(frozen) = self.get_frozen_epoch_bls_set(epoch)? {
            return Ok(frozen);
        }
        // A set from before the frozen ones were marked. If it is made of the frozen stakes, a manifest has most likely written it.
        if let Some(kept) = self.get_epoch_bls_set(epoch)?.filter(|set| !set.validators.is_empty()) {
            let stakes: HashSet<_> = self.get_epoch_vote_stakes(epoch)?.unwrap_or_default().into_iter().collect();
            if kept.validators.iter().all(|v| stakes.contains(&(v.vote_pubkey, v.node_pubkey, v.stake))) {
                return Ok(kept);
            }
        }

        let mut vote_accounts: Vec<([u8; 32], StoredAccount)> = Vec::new();

        // 1. Primary scan: Vote program accounts indexed in `CF_PROGRAM_ACCOUNTS`.
        let wanted = Wanted {
            program: VOTE_PROGRAM_ID,
            ..Wanted::default()
        };
        let most = Most { rows: 10_000, ..Most::everything() };
        let picture = self.picture_as_it_is();
        let mut after = None;
        loop {
            let page = picture.page(&wanted, after, &most)?;
            let voters = page.rows.into_iter().filter(|(_, account)| !account.data.is_empty());
            vote_accounts.extend(voters.map(|(key, account)| (key, Arc::unwrap_or_clone(account))));
            after = page.next;
            if after.is_none() || vote_accounts.len() >= 20_000 {
                break;
            }
        }

        // 2. Safe fallback if `CF_PROGRAM_ACCOUNTS` is empty (e.g. before index backfill):
        //    scan mirrored Vote accounts from `CF_EPOCH_STAKES`.
        let mut mirrored_stakes: Option<Vec<([u8; 32], StoredAccount)>> = None;
        let mut mirrored_sysvars: Option<HashMap<[u8; 32], StoredAccount>> = None;
        if vote_accounts.is_empty() {
            let (stakes, votes, sysvars) = self.scan_mirrored_stake_vote()?;
            vote_accounts = votes;
            mirrored_stakes = Some(stakes);
            mirrored_sysvars = Some(sysvars);
        }

        if vote_accounts.is_empty() {
            if let Some(existing) = self.get_epoch_bls_set(epoch)? {
                return Ok(existing);
            }
            return Ok(crate::manifest::collect_epoch_bls_validators(epoch, &[]));
        }

        // 3. Join Vote accounts with active stakes: prefer frozen SIMD-0180 epoch vote stakes,
        //    then live mirrored stake delegations, falling back safely to vote account lamports.
        let frozen_vote_stakes = match self.get_epoch_vote_stakes(epoch)? {
            Some(vs) if !vs.is_empty() => Some(vs),
            _ if epoch > 0 => self
                .get_epoch_vote_stakes(epoch.saturating_sub(1))?
                .filter(|vs| !vs.is_empty()),
            _ => None,
        };

        let set = if let Some(vote_stakes) = frozen_vote_stakes {
            crate::manifest::collect_epoch_bls_from_vote_accounts(
                epoch,
                &vote_stakes,
                &vote_accounts,
            )
        } else {
            let (stakes, sysvars) = match (mirrored_stakes, mirrored_sysvars) {
                (Some(s), Some(sv)) => (s, sv),
                _ => {
                    let (s, _, sv) = self.scan_mirrored_stake_vote()?;
                    (s, sv)
                }
            };

            let derived_vote_stakes = if !stakes.is_empty() {
                let history = sysvars
                    .get(&SYSVAR_STAKE_HISTORY_ID)
                    .map(|a| crate::schedule::parse_stake_history(&a.data))
                    .or_else(|| {
                        self.get_account(&SYSVAR_STAKE_HISTORY_ID)
                            .ok()
                            .flatten()
                            .map(|a| crate::schedule::parse_stake_history(&a.data))
                    })
                    .unwrap_or_default();
                crate::schedule::aggregate_vote_stakes(
                    epoch.saturating_sub(1),
                    &stakes,
                    &vote_accounts,
                    &history,
                )
            } else {
                Vec::new()
            };

            if !derived_vote_stakes.is_empty() {
                crate::manifest::collect_epoch_bls_from_vote_accounts(
                    epoch,
                    &derived_vote_stakes,
                    &vote_accounts,
                )
            } else {
                // Safe lamport-weight fallback when stake accounts have not been mirrored yet.
                let mut entries = Vec::with_capacity(vote_accounts.len());
                for (vote_pubkey, acct) in &vote_accounts {
                    if acct.lamports == 0 || acct.data.len() < 36 {
                        continue;
                    }
                    let tag = u32::from_le_bytes(acct.data[0..4].try_into().unwrap());
                    if tag > 4 {
                        continue;
                    }
                    let mut node_pubkey = [0u8; 32];
                    node_pubkey.copy_from_slice(&acct.data[4..36]);
                    if node_pubkey == [0u8; 32] {
                        continue;
                    }
                    let bls_pubkey = crate::manifest::extract_vote_state_v4_bls_pubkey(&acct.data);
                    entries.push(crate::manifest::VoteAccountStake {
                        vote_pubkey: *vote_pubkey,
                        node_pubkey,
                        stake: acct.lamports,
                        bls_pubkey,
                    });
                }
                crate::manifest::collect_epoch_bls_validators(epoch, &entries)
            }
        };

        if set.total_validators > 0 || self.get_epoch_bls_set(epoch)?.is_none() {
            self.put_epoch_bls_set(epoch, &set)?;
        }
        Ok(set)
    }

    /// Loads or creates a cryptographically random 32-byte Ed25519 attestation signing seed:
    /// 1. `BLOOD_PROOF_SIGNER_KEY_FILE` env var (32 raw bytes or 64 hex chars), if set.
    /// 2. `/etc/bloodclient/proof-signer.key` (32 raw bytes or 64 hex chars), if readable.
    /// 3. Persisted CSPRNG seed in `CF_META["proof_signer_seed_v2"]` generated via `OsRng`.
    ///
    /// Permanently purges any legacy deterministic `CF_META["proof_signer_seed"]` key on first load.
    pub fn get_or_create_proof_signer_seed(&self) -> Result<[u8; 32]> {
        let env_path = std::env::var("BLOOD_PROOF_SIGNER_KEY_FILE")
            .ok()
            .map(|v| v.trim().to_string())
            .filter(|v| !v.is_empty())
            .map(PathBuf::from);
        let default_path = Path::new(DEFAULT_PROOF_SIGNER_KEY_FILE);
        self.get_or_create_proof_signer_seed_with_key_file(env_path.as_deref(), Some(default_path))
    }

    fn get_or_create_proof_signer_seed_with_key_file(
        &self,
        explicit_key_file: Option<&Path>,
        default_key_file: Option<&Path>,
    ) -> Result<[u8; 32]> {
        let cf_meta = self.cf(CF_META)?;

        let purge_legacy_seed = || -> Result<()> {
            if self.db.get_cf(&cf_meta, META_PROOF_SIGNER_SEED)?.is_some() {
                let _guard = self
                    .proof_write_lock
                    .lock()
                    .map_err(|_| anyhow!("state db proof write lock poisoned"))?;
                if self.db.get_cf(&cf_meta, META_PROOF_SIGNER_SEED)?.is_some() {
                    self.db.delete_cf(&cf_meta, META_PROOF_SIGNER_SEED)?;
                }
            }
            Ok(())
        };

        if let Some(path) = explicit_key_file {
            let raw = std::fs::read(path).with_context(|| {
                format!(
                    "failed to read BLOOD_PROOF_SIGNER_KEY_FILE at {}",
                    path.display()
                )
            })?;
            let seed = parse_proof_signer_key_bytes(&raw).ok_or_else(|| {
                anyhow!(
                    "invalid proof signer key file {}: expected 32 raw bytes or 64 hex chars",
                    path.display()
                )
            })?;
            purge_legacy_seed()?;
            return Ok(seed);
        }

        if let Some(path) = default_key_file {
            if let Ok(raw) = std::fs::read(path) {
                if let Some(seed) = parse_proof_signer_key_bytes(&raw) {
                    purge_legacy_seed()?;
                    return Ok(seed);
                }
            }
        }

        if let Some(raw) = self.db.get_cf(&cf_meta, META_PROOF_SIGNER_SEED_V2)? {
            if raw.len() == 32 {
                let mut seed = [0u8; 32];
                seed.copy_from_slice(&raw);
                purge_legacy_seed()?;
                return Ok(seed);
            }
        }

        let _guard = self
            .proof_write_lock
            .lock()
            .map_err(|_| anyhow!("state db proof write lock poisoned"))?;

        if let Some(raw) = self.db.get_cf(&cf_meta, META_PROOF_SIGNER_SEED_V2)? {
            if raw.len() == 32 {
                let mut existing = [0u8; 32];
                existing.copy_from_slice(&raw);
                if self.db.get_cf(&cf_meta, META_PROOF_SIGNER_SEED)?.is_some() {
                    self.db.delete_cf(&cf_meta, META_PROOF_SIGNER_SEED)?;
                }
                return Ok(existing);
            }
        }

        let mut seed = [0u8; 32];
        OsRng.fill_bytes(&mut seed);

        let mut batch = WriteBatch::default();
        batch.put_cf(&cf_meta, META_PROOF_SIGNER_SEED_V2, seed);
        batch.delete_cf(&cf_meta, META_PROOF_SIGNER_SEED);
        let mut wopts = WriteOptions::default();
        wopts.set_sync(true);
        self.db.write_opt(batch, &wopts)?;
        Ok(seed)
    }

    /// Persists a `BTAP_TYPE_BLOCK_PROOF` record into rolling `CF_PROOFS` and auto-prunes entries
    /// older than the bounded `MAX_STORED_PROOF_SLOTS` (20,000-slot) window. Returns number of pruned slots.
    pub fn put_block_proof(&self, proof: &crate::proof::StoredBlockProof) -> Result<u64> {
        self.put_block_proof_with_cap(proof, MAX_STORED_PROOF_SLOTS)
    }

    /// Internal rolling `CF_PROOFS` writer with configurable retention window for fast unit testing.
    ///
    /// Nothing below `proofs_from` is looked at. What is deleted lies in the files until a compaction comes by, and an
    /// iterator would step over all of it.
    pub(crate) fn put_block_proof_with_cap(
        &self,
        proof: &crate::proof::StoredBlockProof,
        max_slots: u64,
    ) -> Result<u64> {
        let encoded = bincode::serialize(proof).context("failed to encode StoredBlockProof")?;
        let key = proof.slot.to_be_bytes();

        let _guard = self
            .proof_write_lock
            .lock()
            .map_err(|_| anyhow!("state db proof write lock poisoned"))?;

        let cf = self.cf(CF_PROOFS)?;
        let is_new = self.db.get_cf(&cf, key)?.is_none();
        let newest = self.latest_proof_slot.load(Ordering::Relaxed).max(proof.slot);
        let from = self.proofs_from.load(Ordering::Relaxed);
        let to = (newest + 1).saturating_sub(max_slots.max(1));
        let mut batch = WriteBatch::default();
        let mut pruned = 0;
        if from < to {
            let mut ropts = ReadOptions::default();
            ropts.set_iterate_upper_bound(to.to_be_bytes());
            let start = from.to_be_bytes();
            for row in self.db.iterator_cf_opt(&cf, ropts, IteratorMode::From(&start, Direction::Forward)) {
                let (old, _) = row?;
                if *old != key {
                    batch.delete_cf(&cf, &old);
                    pruned += 1;
                }
            }
        }
        // Behind the deletes, so that a row that comes too late is there until the next one.
        batch.put_cf(&cf, key, encoded);
        self.db.write(batch)?;
        self.proofs_from.store(from.max(to).min(proof.slot), Ordering::Relaxed);
        let count = self.proofs_count.load(Ordering::Relaxed) + u64::from(is_new);
        self.latest_proof_slot.store(newest, Ordering::Release);
        self.proofs_count.store(count.saturating_sub(pruned), Ordering::Release);
        Ok(pruned)
    }

    /// Reads a stored `BTAP_TYPE_BLOCK_PROOF` record for `slot` from `CF_PROOFS`.
    pub fn get_block_proof(&self, slot: u64) -> Result<Option<crate::proof::StoredBlockProof>> {
        let cf = self.cf(CF_PROOFS)?;
        match self.db.get_cf(&cf, slot.to_be_bytes())? {
            Some(raw) => {
                let rec: crate::proof::StoredBlockProof = bincode::deserialize(&raw)
                    .context("failed to decode StoredBlockProof")?;
                Ok(Some(rec))
            }
            None => Ok(None),
        }
    }

    /// Reads the newest `StoredBlockProof` record in `CF_PROOFS` in O(1).
    pub fn get_latest_block_proof(&self) -> Result<Option<crate::proof::StoredBlockProof>> {
        let latest = self.latest_proof_slot.load(Ordering::Acquire);
        if latest > 0 {
            if let Some(rec) = self.get_block_proof(latest)? {
                return Ok(Some(rec));
            }
        }
        let cf = self.cf(CF_PROOFS)?;
        let mut ropts = ReadOptions::default();
        ropts.set_iterate_upper_bound(vec![OLD_LEAVES_PREFIX]);
        for item in self.db.iterator_cf_opt(&cf, ropts, IteratorMode::End) {
            let (k, raw) = item?;
            if k.len() != 8 {
                continue;
            }
            let rec: crate::proof::StoredBlockProof = bincode::deserialize(&raw)
                .context("failed to decode latest StoredBlockProof")?;
            return Ok(Some(rec));
        }
        Ok(None)
    }

    /// Keeps how many lamports the bank of `slot` counted, beside the last ones that are known.
    pub fn put_bank_supply(&self, slot: u64, lamports: u64) -> Result<()> {
        let mut known = self.bank_supplies()?;
        known.retain(|(of, _)| *of != slot);
        known.push((slot, lamports));
        known.sort_unstable_by_key(|(of, _)| std::cmp::Reverse(*of));
        known.truncate(KNOWN_BANK_SUPPLIES);
        let row: Vec<u8> = known.iter().flat_map(|(of, lamports)| [*of, *lamports]).flat_map(u64::to_le_bytes).collect();
        self.db.put_cf(&self.cf(CF_META)?, META_BANK_SUPPLY, row)?;
        Ok(())
    }

    /// The lamports that the bank of `slot` counted.
    pub fn bank_supply_at(&self, slot: u64) -> Result<Option<u64>> {
        let known = self.bank_supplies()?;
        Ok(known.iter().find(|(of, _)| *of == slot).map(|(_, lamports)| *lamports))
    }

    /// The slots of the last banks and the lamports that they counted, the newest first. Rows of older versions had no
    /// slot, so they do not count.
    fn bank_supplies(&self) -> Result<Vec<(u64, u64)>> {
        let row = self.db.get_cf(&self.cf(CF_META)?, META_BANK_SUPPLY)?.unwrap_or_default();
        if row.len() % 16 != 0 {
            return Ok(Vec::new());
        }
        let number = |bytes: &[u8]| u64::from_le_bytes(bytes.try_into().unwrap());
        Ok(row.chunks_exact(16).map(|pair| (number(&pair[..8]), number(&pair[8..]))).collect())
    }

    /// The newest bank whose lamports are known.
    pub fn get_bank_supply(&self) -> Result<Option<(u64, u64)>> {
        Ok(self.bank_supplies()?.first().copied())
    }

    /// Persists the serialized snapshot/bank inflation schedule JSON bytes in `CF_META`.
    pub fn put_bank_inflation(&self, json_bytes: &[u8]) -> Result<()> {
        let cf = self.cf(CF_META)?;
        self.db.put_cf(&cf, META_BANK_INFLATION, json_bytes)?;
        Ok(())
    }

    /// Reads the persisted snapshot/bank inflation schedule JSON bytes from `CF_META`.
    pub fn get_bank_inflation(&self) -> Result<Option<Vec<u8>>> {
        let cf = self.cf(CF_META)?;
        Ok(self.db.get_cf(&cf, META_BANK_INFLATION)?)
    }

    /// Keeps the `BTAP_TYPE_BLOCK_SHREDS = 7` payload of `slot`. Without the log for a crash: these rows are as large as
    /// the blocks, and a proof is only given when all of it is there.
    pub fn put_block_shred_leaves(&self, slot: u64, raw: &[u8]) -> Result<()> {
        let mut options = WriteOptions::default();
        options.disable_wal(true);
        Ok(self.db.put_cf_opt(&self.cf(CF_LEAVES)?, slot.to_be_bytes(), raw, &options)?)
    }

    /// Reads the stored `BTAP_TYPE_BLOCK_SHREDS = 7` payload of `slot`.
    pub fn get_block_shred_leaves(&self, slot: u64) -> Result<Option<Vec<u8>>> {
        if let Some(row) = self.db.get_cf(&self.cf(CF_LEAVES)?, slot.to_be_bytes())? {
            return Ok(Some(row));
        }
        Ok(self.db.get_cf(&self.cf(CF_PROOFS)?, old_leaves_key(slot))?)
    }

    pub fn latest_proof_slot(&self) -> u64 {
        self.latest_proof_slot.load(Ordering::Acquire)
    }

    pub fn proofs_count(&self) -> u64 {
        self.proofs_count.load(Ordering::Acquire)
    }

    pub fn is_snapshot_ready(&self) -> bool {
        self.snapshot_ready.load(Ordering::Acquire)
    }

    /// X: the slot at which every known account value is right. 0 as long as there is none. The rules for
    /// all functions from here to `apply_layer` stand at the top of `exact.rs`.
    pub fn exact_slot(&self) -> u64 {
        self.exact.view.load().slot
    }

    /// C: what no recorded block has touched since the exact slot still has its value here. Read it before
    /// the accounts. It is never below the exact slot, but it can go back when a hole shows up.
    pub fn contiguous_slot(&self) -> u64 {
        let contiguous = self.exact.touch.contiguous();
        contiguous.max(self.exact_slot())
    }

    /// The base of the newest layer.
    pub fn layer_base(&self) -> u64 {
        self.exact.view.load().steps.last().map_or(0, |step| step.base)
    }

    /// How a layer (base, slot] would follow the exact slot.
    pub fn layer_fit(&self, base: u64, slot: u64) -> Fit {
        let view = self.exact.view.load();
        let last_is_known = self.exact.last.lock().slot == view.slot;
        let told = self.exact.touch.connects(slot);
        if view.slot == 0 || base == view.slot {
            Fit::Clean
        } else if !view.follows(base, told) || !(told || last_is_known) {
            Fit::StartsOver
        } else if view.has_followed(base) {
            Fit::Clean
        } else if base > view.slot {
            Fit::Above
        } else if view.is_below_full(base) {
            Fit::Below
        } else {
            Fit::Beside
        }
    }

    /// Whether layers with this base are among those that we follow, see [`Fit::Clean`].
    pub fn has_followed(&self, base: u64) -> bool {
        self.exact.view.load().has_followed(base)
    }

    /// The slots at which a link to a new full snapshot can begin: X and the bases that we have followed, the
    /// newest first. The full snapshot is always among them, as the last one.
    pub fn link_starts(&self) -> Vec<u64> {
        let view = self.exact.view.load();
        let followed = view.steps.iter().map(|step| step.base).filter(|base| view.has_followed(*base));
        let mut starts: Vec<u64> = followed.chain([view.slot]).filter(|slot| *slot > 0).collect();
        starts.sort_unstable_by(|a, b| b.cmp(a));
        starts.dedup();
        while starts.len() > MOST_LINK_STARTS {
            starts.remove(MOST_LINK_STARTS - 1);
        }
        starts
    }

    /// The oldest slot at which an account in doubt was right for the last time.
    pub fn oldest_doubt(&self) -> Option<u64> {
        self.exact.view.load().lost.values().min().copied()
    }

    /// Whether every account is known at the exact slot, up to a few in doubt.
    pub fn covers_all(&self) -> bool {
        self.exact.view.load().covers_all()
    }

    /// Whether that would be so with a full snapshot of this slot.
    pub fn full_would_fit(&self, full: u64) -> bool {
        self.exact.view.load().fits(full)
    }

    /// From now on rows come from snapshots only, also as long as there is no exact slot yet.
    pub fn take_snapshots_only(&self) {
        self.exact.snapshots_only.store(true, Ordering::Release);
    }

    /// Whether that is so. What we have computed ourselves could be wrong, and once some layers have followed nobody
    /// could tell such a row from the row of a layer any more.
    pub fn takes_snapshots_only(&self) -> bool {
        self.exact_slot() > 0 || self.exact.snapshots_only.load(Ordering::Acquire)
    }

    /// We know every account at the exact slot `slot`, but no layer of any peer follows it any more. What we know
    /// stays, and `snapshot.rs` brings in a new full snapshot beside it.
    pub fn note_stranded(&self, slot: u64) {
        self.exact.stranded.store(slot, Ordering::Release);
    }

    /// Whether that is so. It is over as soon as the exact slot moves.
    pub fn is_stranded(&self) -> bool {
        let slot = self.exact.stranded.load(Ordering::Acquire);
        slot > 0 && slot == self.exact_slot()
    }

    /// Slot of the full snapshot that is completely in, 0 if none is.
    pub fn full_slot(&self) -> u64 {
        self.exact.view.load().full
    }

    /// Odd while a new layer becomes visible. If it is even and the same before and after, everything that
    /// was read in between belongs to one exact slot.
    pub fn exact_epoch(&self) -> u64 {
        self.exact.epoch.load(Ordering::SeqCst)
    }

    /// Whether the account could have been written after the exact slot.
    pub fn touched_since_exact(&self, key: &[u8; 32]) -> bool {
        self.in_one_view(|view| self.exact.touched(view, self.indexed_slot(), key, None))
    }

    /// Whether the value of `row`, or the absence of the account if there is no row, is right at the exact
    /// slot.
    pub fn account_known_at_exact(&self, key: &[u8; 32], row: Option<&StoredAccount>) -> bool {
        self.exact.view.load().exact(key, row)
    }

    /// Accounts with the slot at which each value is right, all read at one moment.
    pub fn read_exact(&self, keys: &[[u8; 32]]) -> Result<ExactBatch> {
        self.in_one_view(|view| {
            // The contiguous slot first: a block that comes in later marks its accounts before it counts.
            let contiguous = self.exact.touch.contiguous().max(view.slot);
            let tip = self.indexed_slot();
            let accounts = keys
                .iter()
                .zip(self.rows_in_view(view, keys)?)
                .map(|(key, row)| {
                    let since = view.lost.get(key).copied();
                    // A layer that was not finished may have put a newer value in place of the one at `since`.
                    let was_right = since.is_some_and(|since| {
                        since > 0 && row.as_deref().is_none_or(|row| row.slot <= since)
                    });
                    let exact = was_right || view.exact(key, row.as_deref());
                    let partial = view.partial(key, row.as_deref());
                    let written = self.exact.written(view, key);
                    let is_of_runtime = self.exact.is_of_runtime(view, tip, key, row.as_deref());
                    let touched = since.is_some() || written.is_some() || is_of_runtime;
                    // The runtime burns what the incinerator has at the end of each block.
                    let written = written.filter(|_| !is_of_runtime && *key != INCINERATOR_ID);
                    let changed_slot = row.as_deref().map(|row| row.slot);
                    let row = row.filter(|row| row.lamports > 0);
                    ExactAccount {
                        known: exact || row.is_some(),
                        slot: match since {
                            Some(since) => since,
                            None if touched || !exact => view.slot,
                            None => contiguous,
                        },
                        row,
                        changed_slot,
                        exact,
                        partial,
                        touched,
                        written,
                    }
                })
                .collect();
            Ok(ExactBatch {
                tip,
                exact_slot: view.slot,
                contiguous,
                accounts,
            })
        })
    }

    /// Runs `read` until no new layer became visible meanwhile. Then rows and marks belong together: marks
    /// up to the new exact slot are thrown away, and rows of the new layer come in, only after that.
    fn in_one_view<T>(&self, read: impl Fn(&View) -> T) -> T {
        loop {
            let view = self.exact.view.load_full();
            let out = read(&view);
            // The same view, not only the same slot: `settle_doubts` writes rows and stays at the slot.
            if Arc::ptr_eq(&view, &self.exact.view.load()) {
                return out;
            }
        }
    }

    /// The row with `sure` and `stale` as they are now. Without an exact slot the stored marks count.
    fn with_marks(
        &self,
        view: &View,
        key: &[u8; 32],
        row: Option<Arc<StoredAccount>>,
    ) -> Option<Arc<StoredAccount>> {
        let row = row?;
        if view.slot == 0 {
            return Some(row);
        }
        // The contiguous slot first, as in `read_exact`.
        let contiguous = self.exact.touch.contiguous().max(view.slot);
        let tip = self.indexed_slot();
        let stale =
            view.lost.contains_key(key) || self.exact.touched(view, tip, key, Some(&row));
        // Nobody knows what a missing block has written.
        let sure = !stale && contiguous >= tip && view.exact(key, Some(&row));
        if (row.stale, row.sure) == (stale, sure) {
            return Some(row);
        }
        let mut row = (*row).clone();
        (row.stale, row.sure) = (stale, sure);
        Some(Arc::new(row))
    }

    /// Accounts that a block may have written, from its transactions. `None` stands for a transaction that
    /// could not be read.
    pub fn touches_of<'a>(
        &self,
        slot: u64,
        parent: u64,
        blockhash: &[u8; 32],
        txs: impl Iterator<Item = Option<&'a crate::solana::ParsedTx>>,
    ) -> Touches {
        let view = self.exact.view.load_full();
        let mut keys: HashSet<Key> = HashSet::new();
        let mut out = Touches {
            slot,
            parent,
            hash: blockhash[..8].try_into().unwrap(),
            ..Touches::default()
        };
        for tx in txs {
            let Some(tx) = tx else {
                out.unreadable = true;
                continue;
            };
            keys.extend(&tx.writable);
            keys.extend(tx.signers.first());
            for lookup in tx.lookups.iter().filter(|l| !l.writable_indexes.is_empty()) {
                let (table, indexes) = (&lookup.account_key, &lookup.writable_indexes);
                if !self.touched_through_table(&view, None, table, indexes, &mut keys) {
                    out.open.push((*table, indexes.clone()));
                }
            }
            for ix in &tx.instructions {
                let program = tx.all_keys.get(ix.program_id_index as usize);
                let table = ix.accounts.first().and_then(|&i| tx.all_keys.get(i as usize));
                if program == Some(&ALT_PROGRAM_ID) {
                    if let (Some(table), Some(new)) = (table, appended_addresses(&ix.data)) {
                        out.tables.push((*table, new));
                    }
                }
            }
        }
        drop_read_only(&mut keys);
        out.keys = keys.into_iter().collect();
        out
    }

    /// Adds the writable accounts that a transaction names through an address table. If an index lies behind
    /// the end of the table as we know it, all addresses that blocks have tried to append since then are
    /// added, because we do not know which of these transactions failed. False if that does not explain it.
    /// `newer` is a layer that may have the table as it is now.
    fn touched_through_table(
        &self,
        view: &View,
        newer: Option<&Layer>,
        key: &Key,
        indexes: &[u8],
        keys: &mut HashSet<Key>,
    ) -> bool {
        let newer = newer
            .and_then(|layer| layer.row(key))
            .and_then(|row| parse_alt_addresses(&row));
        if let Some(addresses) = newer {
            let named: Vec<_> = indexes.iter().map(|&i| addresses.get(i as usize)).collect();
            keys.extend(named.iter().flatten().copied());
            if named.iter().all(Option::is_some) {
                return true;
            }
        }
        let table = self.load_alt_table_cached(key);
        let known = table.as_ref().map_or(&[][..], |t| t.addresses.as_slice());
        let mut behind = 0;
        for &index in indexes {
            match known.get(index as usize) {
                Some(address) => _ = keys.insert(*address),
                None => behind = behind.max(index as usize + 1 - known.len()),
            }
        }
        if behind == 0 {
            return true;
        }
        let row = match &table {
            Some(table) => Some(Arc::clone(&table.account)),
            None => self.get_account_arc(key).ok().flatten(),
        };
        let appended = self.exact.touch.appended(key, view.slot);
        let explained = view.exact(key, row.as_deref()) && appended.len() >= behind;
        keys.extend(appended);
        explained
    }

    /// Tries once more to name the accounts of recorded blocks that stood behind unknown address tables.
    pub fn name_open_accounts(&self, newer: Option<&Layer>) -> Result<()> {
        let view = self.exact.view.load_full();
        let cf = self.cf(CF_DIRTY_SLOTS)?;
        for mut touches in self.exact.touch.take_open() {
            let mut keys = HashSet::new();
            let before = touches.open.len();
            touches.open.retain(|(table, indexes)| {
                !self.touched_through_table(&view, newer, table, indexes, &mut keys)
            });
            drop_read_only(&mut keys);
            touches.keys = keys.into_iter().collect();
            self.exact.touch.record(&touches);
            if touches.open.len() < before {
                let row_key = touches.row_key();
                let stored = self.db.get_cf(&cf, row_key)?;
                if let Some(mut stored) = stored.and_then(|raw| Touches::decode(&row_key, &raw)) {
                    stored.keys.append(&mut touches.keys);
                    stored.open = touches.open;
                    self.db.put_cf(&cf, row_key, stored.encode())?;
                }
            }
        }
        Ok(())
    }

    /// Writes the rows that are only in memory and in the log to tables. The next start replays the log, up to two
    /// gigabytes of it on one thread, and answers nobody before that is done. Returns how many families had some.
    pub fn flush_memtables(&self) -> Result<usize> {
        let mut flushed = 0;
        let names = ALL_CFS.into_iter().chain(fastload::second_names()).map(String::from);
        for cf in names.chain(self.history.families()).filter_map(|name| self.db.cf_handle(&name)) {
            let number = |property| self.db.property_int_value_cf(&cf, property);
            if number(NUM_ENTRIES_ACTIVE_MEM_TABLE)? > Some(0) || number(NUM_IMMUTABLE_MEM_TABLE)? > Some(0) {
                self.db.flush_cf(&cf)?;
                flushed += 1;
            }
        }
        Ok(flushed)
    }

    /// The account rows are those of the full snapshot of `slot`, all of them and nothing else.
    pub fn set_full_slot(&self, slot: u64) -> Result<()> {
        // A loader may have written them without the write-ahead log.
        for name in ALL_CFS {
            self.db.flush_cf(&self.cf(name)?)?;
        }
        self.start_over(slot, || Ok(()))
    }

    /// Replaces all rows of accounts by those of the full snapshot of `slot`: `swap` does it. Its slot is the
    /// exact slot then, until the next layer comes. If the process ends in between, the store knows nothing.
    pub(crate) fn start_over(&self, slot: u64, swap: impl FnOnce() -> Result<()>) -> Result<()> {
        let _one = self
            .layer_lock
            .lock()
            .map_err(|_| anyhow!("state db layer lock poisoned"))?;
        let old = View::clone(&self.exact.view.load());
        self.save_view(&View::default())?;
        // Nothing is exact, but rows still come from snapshots only.
        self.show_view(View {
            slot,
            first: slot + 1,
            ..View::default()
        });
        if let Err(err) = swap() {
            // The old rows are in use again. If the disk does not take that now, the next layer brings it there.
            let is_written = old.layer.is_none();
            self.show_view(old.clone());
            if is_written {
                if let Err(e) = self.save_view(&old) {
                    tracing::warn!(error = %format!("{e:#}"), "the exact slot is not on the disk until the next layer comes");
                }
            }
            return Err(err);
        }
        let view = View {
            first: slot + 1,
            full: slot,
            ..View::default()
        }
        .with_step(Step { base: slot, slot });
        *self.exact.last.lock() = Arc::new(LastLayer {
            base: slot,
            slot,
            ..LastLayer::default()
        });
        self.exact.left.lock().clear();
        self.exact.opened.lock().clear();
        *self.exact.unfinished.lock() = Unfinished::default();
        self.forget_layer_keys(&[])?;
        self.keep_layer_keys(slot, slot, &[])?;
        self.save_view(&view)?;
        self.load_runtime_written()?;
        self.show_view(view);
        self.name_open_accounts(None)
    }

    /// Makes `layer` the newest one. All its accounts become visible at once, its rows are written after
    /// that. If a row cannot be written, the layer stays in front of the stored rows until the next call.
    /// A layer that does not follow the one before is refused, or with `start_over` everything that it does
    /// not list is not exact any more. The rules stand at the top of `exact.rs`.
    pub fn apply_layer(&self, layer: Layer, start_over: bool) -> Result<LayerReport> {
        let from = start_over.then(|| self.exact_slot());
        self.apply_layer_from(layer, from)
    }

    /// The same, where `start_over_from` is the exact slot for which it was decided to start over. A full
    /// snapshot may have come in since then, and that must not be thrown away.
    pub fn apply_layer_from(&self, mut layer: Layer, start_over_from: Option<u64>) -> Result<LayerReport> {
        let _one = self
            .layer_lock
            .lock()
            .map_err(|_| anyhow!("state db layer lock poisoned"))?;
        self.write_out_left_layer()?;
        let started = Instant::now();
        let old = self.exact.view.load_full();
        if layer.slot <= old.slot || layer.base >= layer.slot || layer.len() == 0 {
            bail!(
                "layer {}..{} with {} accounts does not come after the exact slot {}",
                layer.base,
                layer.slot,
                layer.len(),
                old.slot
            );
        }
        let mut report = LayerReport {
            accounts: layer.len(),
            ..LayerReport::default()
        };
        let mut runtime = HashSet::clone(&self.exact.runtime.load());
        let mut payees = HashSet::clone(&self.exact.payees.load());
        for key in layer.keys() {
            let account = layer.find(key).expect("the layer has its own keys");
            if account.owner == VOTE_PROGRAM_ID {
                let written = runtime_written(key, account.data);
                payees.extend(paid_for_blocks(&written));
                runtime.extend(written);
            }
        }
        // The layer has the address tables as they are now, so most open accounts can be named.
        self.name_open_accounts(Some(&layer))?;
        report.told = old.slot > 0 && self.exact.touch.connects(layer.slot);

        let step = Step {
            base: layer.base,
            slot: layer.slot,
        };
        let last = Arc::clone(&self.exact.last.lock());
        let last_is_known = last.slot == old.slot;
        let mut view = old.with_step(step);
        let follows = old.follows(layer.base, report.told)
            && (report.told || layer.base == old.slot || last_is_known);
        if old.slot > 0 && follows {
            let (closed, lost, silent) = self.judge_unlisted(&old, &layer, &last, &runtime, report.told)?;
            report.closed = closed.len();
            report.silent = silent;
            report.as_before = self.leave_out_as_before(&old, &mut layer, &last, &runtime)?;
            closed.into_iter().for_each(|key| layer.close(key));
            view.lost = Arc::new(lost);
        } else if old.slot == 0 || start_over_from == Some(old.slot) {
            report.started_over = old.slot > 0;
            view.first = layer.slot;
            view.steps = Arc::new(vec![step]);
            view.lost = Arc::default();
        } else {
            bail!(
                "layer {}..{} does not follow the exact slot {}, and the blocks in between are not all known",
                layer.base,
                layer.slot,
                old.slot
            );
        }
        report.lost = view.lost.len();
        view.doubts = Arc::new(self.doubts_of(&view)?);

        let seed = last.seed;
        let of = layer_pool().install(|| layer.prints(seed));
        let mut changed: Option<Vec<Key>> = None;
        if old.slot > 0 && last_is_known && !report.started_over {
            let new = of.iter().filter(|(key, print)| last.of.get(*key) != Some(*print));
            let new: Vec<Key> = new.map(|(key, _)| *key).collect();
            let mut untold = Vec::new();
            for key in new.iter().filter(|key| report.told && !old.lost.contains_key(*key)) {
                // Without a fingerprint, or if it was not listed before and the base was higher, the
                // account may have changed before the exact slot.
                let sure = match last.of.get(key) {
                    Some(print) => *print != 0,
                    None => layer.base >= last.base,
                };
                if sure {
                    let row = layer.row(key);
                    if !self.exact.touched(&old, layer.slot, key, row.as_ref()) {
                        untold.push(*key);
                    }
                }
            }
            report.untold = self.with_other_values(&layer, untold)?;
            changed = Some(new);
        }
        report.changed = changed.as_ref().map_or(of.len(), Vec::len);
        // The chain writes these by itself, and it will do so again.
        if !report.untold.is_empty() {
            self.keep_untold(&report.untold)?;
            runtime.extend(&report.untold);
        }

        let layer = Arc::new(layer);
        view.layer = Some(Arc::clone(&layer));
        let new_rows = layer_pool().install(|| NewRows::of(&layer, changed.as_deref()));
        view.new_rows = Some(Arc::new(new_rows));
        let lost = Arc::clone(&view.lost);
        if report.started_over {
            self.exact.left.lock().clear();
        } else if last.base != layer.base && last_is_known {
            let mut left = self.exact.left.lock();
            left.retain(|own| own.base != last.base && own.base != layer.base);
            left.insert(0, Arc::clone(&last));
            left.truncate(2);
        }
        self.exact.payees.store(Arc::new(payees));
        self.exact.runtime.store(Arc::new(runtime));
        let unfinished: Vec<u64> = {
            let mut unfinished = self.exact.unfinished.lock();
            unfinished.settle(layer.slot);
            unfinished.layers.iter().map(|step| step.base).collect()
        };
        self.show_view(view);
        // Blocks that were read before that moment and recorded since.
        self.name_open_accounts(Some(&layer))?;
        report.visible = started.elapsed();

        let seen = Instant::now();
        let new_keys: Vec<Key> = if layer.base == last.base {
            of.keys().filter(|key| !last.of.contains_key(*key)).copied().collect()
        } else {
            of.keys().copied().collect()
        };
        drop(last);
        // Everybody sees this layer already. So it is the last one, even if it cannot be written out now.
        *self.exact.last.lock() = Arc::new(LastLayer {
            base: layer.base,
            slot: layer.slot,
            of,
            lost,
            seed,
        });
        // Before the rows: whoever finds one of them after a crash must know that a layer has listed it.
        self.keep_layer_keys(layer.base, layer.slot, &new_keys)?;
        report.news = self.write_out_layer(changed)?;
        report.news.append(&mut self.exact.settled.lock());
        self.forget_layer_keys(&[&unfinished[..], &[layer.base]].concat())?;
        report.written = seen.elapsed();
        Ok(report)
    }

    /// Looks at the accounts that no layer on this base has listed before. Takes those out of `layer` that are as they
    /// were at its base, and returns how many. Notes those that were not there at the exact slot. If the base is higher
    /// than that, the recorded blocks have to be known, as for every layer that follows.
    fn leave_out_as_before(
        &self,
        old: &View,
        layer: &mut Layer,
        last: &LastLayer,
        runtime: &HashSet<Key>,
    ) -> Result<usize> {
        let before_base = match layer.base > old.slot {
            true => self.touched_between(old.slot, layer.base, runtime)?,
            false => HashMap::new(),
        };
        let left = self.exact.left.lock().clone();
        let on_its_base = |own: &&LastLayer| own.base == layer.base && own.slot > 0;
        let known = std::iter::once(last).chain(left.iter().map(Arc::as_ref));
        let own = known.filter(|own| own.slot <= old.slot).find(on_its_base);
        // Whether an account had this value at the base of the layer. It has it at the exact slot.
        let is_from_base = |key: &Key, row: &StoredAccount| match layer.base >= old.slot {
            true => !before_base.contains_key(key),
            false => own.is_some_and(|own| {
                row.slot <= own.slot && !own.of.contains_key(key) && !own.lost.contains_key(key)
            }),
        };
        // Half of them are the traces of accounts that were closed long ago. These say nothing new.
        let is_new = |key: &&Key| {
            (last.base != layer.base || !last.of.contains_key(*key)) && layer.find(key).is_some_and(|a| a.lamports > 0)
        };
        let keys: Vec<Key> = layer.keys().filter(is_new).copied().collect();
        let mut as_before: Vec<Key> = Vec::new();
        let mut opened: Vec<(Key, u64)> = Vec::new();
        for part in keys.chunks(LAYER_WRITE_BATCH) {
            let rows = layer_pool().install(|| self.stored_rows(CF_ACCOUNTS, part))?;
            for (key, raw) in part.iter().zip(rows) {
                let row = raw.as_deref().map(bincode::deserialize::<StoredAccount>).transpose()?;
                if !old.exact(key, row.as_ref()) {
                    continue;
                }
                match row.filter(|row| row.lamports > 0) {
                    None if before_base.contains_key(key) => opened.push((*key, old.slot)),
                    None => opened.push((*key, old.slot.max(layer.base))),
                    Some(row) if is_from_base(key, &row) => {
                        let now = layer.find(key).expect("the layer has its own keys");
                        let is_same = (row.lamports, row.owner, row.executable) == (now.lamports, now.owner, now.executable)
                            && row.data == now.data;
                        as_before.extend(is_same.then_some(*key));
                    }
                    Some(_) => {}
                }
            }
        }
        as_before.iter().for_each(|key| layer.leave_out(key));
        // For no other base will anybody ask, and what is closed stays so if a layer is silent about it.
        let bases = left.iter().map(|own| own.base).chain([last.base, layer.base]);
        let oldest = bases.min().unwrap_or(0);
        let mut noted = self.exact.opened.lock();
        noted.retain(|key, before| *before >= oldest && layer.find(key).is_none_or(|a| a.lamports > 0));
        noted.extend(opened);
        Ok(as_before.len())
    }

    /// Those of `keys` that `layer` gives another value than the stored one. Validators also list accounts that were
    /// closed long ago, or that were written again as they were.
    fn with_other_values(&self, layer: &Layer, mut keys: Vec<Key>) -> Result<Vec<Key>> {
        let mut other = HashSet::new();
        for part in keys.chunks(LAYER_WRITE_BATCH) {
            for (key, row) in part.iter().zip(self.stored_accounts(part)?) {
                let old = row.as_deref().filter(|row| row.lamports > 0);
                let new = layer.find(key).filter(|account| account.lamports > 0);
                let is_same = match (old, new) {
                    (None, None) => true,
                    (Some(old), Some(new)) => {
                        (old.lamports, old.owner, old.executable) == (new.lamports, new.owner, new.executable)
                            && old.data == new.data
                    }
                    _ => false,
                };
                if !is_same {
                    other.insert(*key);
                }
            }
        }
        keys.retain(|key| other.contains(key));
        Ok(keys)
    }

    /// Remembers accounts that have changed without a word of the blocks, also after a restart.
    fn keep_untold(&self, new: &[Key]) -> Result<()> {
        let mut keys = self.untold()?;
        let known = keys.len();
        keys.extend(new);
        if keys.len() > known {
            let row: Vec<u8> = keys.into_iter().flatten().collect();
            self.db.put_cf(&self.cf(CF_META)?, META_UNTOLD, row)?;
        }
        Ok(())
    }

    fn untold(&self) -> Result<HashSet<Key>> {
        self.noted_keys(META_UNTOLD)
    }

    fn noted_keys(&self, name: &[u8]) -> Result<HashSet<Key>> {
        let row = self.db.get_cf(&self.cf(CF_META)?, name)?.unwrap_or_default();
        Ok(row.chunks_exact(32).map(|key| Key::try_from(key).unwrap()).collect())
    }

    /// Accounts that an older version has closed by the silence of a layer, and of which we do not know yet what they are.
    /// The lists did without them all the time, so they must not wait for them.
    pub(super) fn silenced(&self) -> Result<HashSet<Key>> {
        self.noted_keys(META_SILENCED)
    }

    /// Once: whatever has become closed without a word of the blocks is in doubt, until a layer or the full snapshot
    /// below it says what it is. The older versions took the silence of a layer for that, and nobody would ever tell
    /// them that such an account is still there.
    fn doubt_what_silence_has_closed(&self) -> Result<()> {
        let cf_meta = self.cf(CF_META)?;
        if self.db.get_cf(&cf_meta, META_SILENCED)?.is_some() {
            return Ok(());
        }
        let mut view = View::clone(&self.exact.view.load());
        let mut lost = HashMap::clone(&view.lost);
        let mut keys: Vec<Key> = Vec::new();
        if view.covers_all() {
            keys.extend(self.untold()?);
            let rows = layer_pool().install(|| self.stored_rows(CF_ACCOUNTS, &keys))?;
            let mut rows = rows.into_iter();
            keys.retain(|key| {
                let lamports = rows.next().flatten().and_then(|row| Some(u64::from_le_bytes(*row.get(8..)?.first_chunk()?)));
                lamports == Some(0) && lost.get(key).is_none_or(|since| *since == 0)
            });
        }
        if !keys.is_empty() {
            tracing::warn!(accounts = keys.len(), "accounts that were closed by the silence of a layer are in doubt");
            lost.extend(keys.iter().map(|key| (*key, 0)));
            view.lost = Arc::new(lost);
            self.save_view(&view)?;
            self.exact.view.store(Arc::new(view));
        }
        self.db.put_cf(&cf_meta, META_SILENCED, keys.concat())?;
        Ok(())
    }

    /// The store looks as if an older version had written it.
    #[cfg(test)]
    pub fn make_older_for_tests(&self) {
        self.db.delete_cf(&self.cf(CF_META).unwrap(), META_SILENCED).unwrap();
    }

    /// Which accounts that `layer` does not list are closed, and which are in doubt after it. Besides, how many of these
    /// would be closed if everything that a layer lists was written after its base.
    fn judge_unlisted(
        &self,
        old: &View,
        layer: &Layer,
        last: &LastLayer,
        runtime: &HashSet<Key>,
        told: bool,
    ) -> Result<(Vec<Key>, HashMap<Key, u64>, usize)> {
        #[cfg(test)]
        self.break_here(Broken::Judge)?;
        let left = self.judge_left_behind(old, layer, runtime, told)?;
        let opened = self.exact.opened.lock().clone();
        let is_opened = |key: &Key| opened.get(key).is_some_and(|before| *before >= layer.base);
        let mut silent = 0;
        let behind = self.exact.left.lock().clone();
        let known = || std::iter::once(last).chain(behind.iter().map(Arc::as_ref));
        let own = known().find(|own| own.base == layer.base && own.slot > 0);
        let mut closed: Vec<Key> = Vec::new();
        let mut lost: HashMap<Key, u64> = HashMap::new();
        let is_open = |key: &Key| !layer.contains(key) && !left.contains_key(key);
        // The accounts to look at, with the slot at which the stored value was right for the last time.
        let mut doubts: Vec<(Key, u64)> = Vec::new();
        for (key, since) in old.lost.iter().filter(|(key, _)| is_open(key)) {
            if layer.base <= *since {
                doubts.push((*key, *since));
            } else {
                lost.insert(*key, *since);
            }
        }
        let is_new = |key: &Key| is_open(key) && !old.lost.contains_key(key);
        if told && layer.base < old.slot {
            // What the chain writes by itself is still there, so the layer would list it.
            let named = self.touched_between(old.slot, layer.slot, &HashSet::new())?;
            doubts.extend(named.into_keys().filter(|key| is_new(key)).map(|key| (key, old.slot)));
        } else if told && layer.base > old.slot {
            let written = self.touched_between(old.slot, layer.slot, runtime)?;
            let before = written.into_iter().filter(|(key, slot)| *slot <= layer.base && is_new(key));
            lost.extend(before.map(|(key, _)| (key, old.slot)));
        } else if layer.base < old.slot {
            let unlisted = last.of.keys().filter(|key| is_new(key));
            doubts.extend(unlisted.map(|key| (*key, old.slot)));
        }
        doubts.sort_unstable();
        doubts.dedup_by_key(|(key, _)| *key);
        for part in doubts.chunks(LAYER_WRITE_BATCH) {
            let keys: Vec<Key> = part.iter().map(|(key, _)| *key).collect();
            for ((key, since), row) in part.iter().zip(self.stored_accounts(&keys)?) {
                let row = row.as_deref();
                let own = own.filter(|_| *since == old.slot && old.exact(key, row));
                let fate = own.and_then(|own| old.fate_after(own, key, row)).unwrap_or_else(|| {
                    let ended_there = known().find(|layer| layer.slot == *since && layer.of.contains_key(key));
                    let counts = told || layer.base <= last.base || *since < old.slot;
                    old.fate(layer.base, row, ended_there.filter(|_| counts).map(|layer| layer.base))
                });
                match fate {
                    Fate::Unchanged => {}
                    Fate::Closed if is_opened(key) => closed.push(*key),
                    _ => {
                        silent += usize::from(fate == Fate::Closed);
                        lost.insert(*key, *since);
                    }
                }
            }
        }
        // An account whose value was not exact before has no slot at which it was right.
        for (key, since) in lost.iter_mut().filter(|(key, _)| !old.lost.contains_key(*key)) {
            let row = self.stored_account(key)?;
            if !old.exact(key, row.as_deref()) {
                *since = 0;
            }
        }
        for (key, (fate, since)) in left {
            match fate {
                Fate::Unchanged => {}
                Fate::Closed if is_opened(&key) => closed.push(key),
                _ => {
                    silent += usize::from(fate == Fate::Closed);
                    lost.insert(key, since);
                }
            }
        }
        Ok((closed, lost, silent))
    }

    /// The accounts whose rows an unfinished layer has left behind and which `layer` does not list, each with
    /// the slot at which that row is right.
    fn judge_left_behind(
        &self,
        old: &View,
        layer: &Layer,
        runtime: &HashSet<Key>,
        told: bool,
    ) -> Result<HashMap<Key, (Fate, u64)>> {
        let unfinished = self.exact.unfinished.lock();
        let mut later: HashMap<u64, HashMap<Key, u64>> = HashMap::new();
        for step in unfinished.layers.iter().filter(|step| told && step.slot <= layer.slot) {
            later.insert(step.slot, self.touched_between(step.slot, layer.slot, runtime)?);
        }
        let mut keys = unfinished.keys.clone();
        keys.retain(|key| !layer.contains(key));
        keys.sort_unstable();
        keys.dedup();
        let mut left = HashMap::new();
        for part in keys.chunks(LAYER_WRITE_BATCH) {
            let rows = layer_pool().install(|| self.stored_rows(CF_ACCOUNTS, part))?;
            for (key, row) in part.iter().zip(rows) {
                let Some(slot) = row.and_then(|row| Some(u64::from_le_bytes(*row.first_chunk()?)))
                else {
                    continue;
                };
                if slot <= old.slot {
                    continue; // still the value at the exact slot
                }
                let found = if slot > layer.slot {
                    (Fate::Unclear, 0)
                } else if layer.base <= unfinished.base_of(slot) {
                    (Fate::Closed, slot)
                } else if later.get(&slot).is_some_and(|touched| !touched.contains_key(key)) {
                    (Fate::Unchanged, slot)
                } else {
                    (Fate::Unclear, slot)
                };
                left.insert(*key, found);
            }
        }
        Ok(left)
    }

    /// The base of the newest layer, and the accounts in doubt. The full snapshot of that slot knows them.
    pub fn in_doubt(&self) -> (u64, Arc<HashMap<Key, u64>>) {
        let view = self.exact.view.load();
        (view.steps.last().map_or(0, |step| step.base), Arc::clone(&view.lost))
    }

    /// Takes over what a full snapshot has of the accounts in doubt. `full` must list all that were in doubt when
    /// the reading began, also those that the snapshot does not have, as closed. The newest layer begins at its slot
    /// and does not list them, so they have been the same since. What a layer has listed in the meantime is not in
    /// doubt any more and keeps its newer value. Returns how many accounts were settled.
    pub fn settle_doubts(&self, full: &Layer) -> Result<usize> {
        self.settle(full.slot, |_, key, _, _| full.row(key))
    }

    /// The same with a link, which ends where the newest layer begins. It has everything that was written between its
    /// base and there, and is hundreds of times smaller than the full snapshot. An account that neither of them lists
    /// is the same at both ends of both, so it is enough if our value was right at the first one or later. The others
    /// stay in doubt.
    pub fn settle_by_link(&self, link: &Layer) -> Result<usize> {
        let left = self.exact.left.lock().clone();
        let opened = self.exact.opened.lock().clone();
        let mut gone = Layer::new(link.base, link.slot);
        self.in_doubt().1.keys().for_each(|key| gone.close(*key));
        self.settle(link.slot, |view, key, since, row| {
            // A layer that was not finished may have put a newer value in place of the one at `since`.
            let is_newer = row.is_some_and(|row| row.slot > since);
            if link.contains(key) || since < link.base || is_newer {
                return link.row(key);
            }
            let Some(row) = row.filter(|row| row.lamports > 0) else {
                // If it had been there at first, one of them would list that it was closed.
                return gone.row(key);
            };
            // Whether the layer that ended at `since` has listed it, and the base of that layer.
            let ended_there = left.iter().find(|layer| layer.slot == since);
            let is_closed = match ended_there.map(|layer| (layer.base, layer.of.contains_key(key))) {
                _ if since == link.base => false,
                // It was written after the base of the link, so one of them would list it if it were still there.
                Some((base, true)) if base >= link.base => true,
                Some((base, false)) if base <= link.base => false,
                _ => match view.fate(link.base, Some(row), None) {
                    Fate::Closed => true,
                    // If a layer has listed it before that, it was perhaps closed and opened again as it was.
                    Fate::Unchanged if row.slot < view.first => false,
                    _ => return None,
                },
            };
            match is_closed {
                false => Some(row.clone()),
                true => gone.row(key).filter(|_| opened.get(key).is_some_and(|before| *before >= link.base)),
            }
        })
    }

    /// Gives accounts in doubt the value that they had at `full`, where the newest layer begins. `at` knows it, or
    /// `None`, from the slot at which our value was right for the last time, and from that value.
    fn settle(
        &self,
        full: u64,
        at: impl Fn(&View, &Key, u64, Option<&StoredAccount>) -> Option<StoredAccount>,
    ) -> Result<usize> {
        let _one = self
            .layer_lock
            .lock()
            .map_err(|_| anyhow!("state db layer lock poisoned"))?;
        self.write_out_left_layer()?;
        let mut view = View::clone(&self.exact.view.load());
        let base = view.steps.last().map_or(0, |step| step.base);
        if !view.covers_all() || ![base, view.slot].contains(&full) {
            bail!("the newest layer {base}..{} does not begin at slot {full}", view.slot);
        }
        // Not a slot at which one of our layers ends: that would say that the layer has listed the account, so that it
        // was written after the base of that layer.
        let slot = (view.first..=full)
            .rev()
            .find(|slot| view.steps.iter().all(|step| step.slot != *slot))
            .unwrap_or(full);
        let mut lost = HashMap::clone(&view.lost);
        let mut doubts: Vec<(Key, u64)> = lost.iter().map(|(key, since)| (*key, *since)).collect();
        doubts.sort_unstable();
        let mut keys: Vec<Key> = Vec::new();
        let mut rows: Vec<(Key, StoredAccount)> = Vec::new();
        for part in doubts.chunks(LAYER_WRITE_BATCH) {
            let stored: Vec<Key> = part.iter().map(|(key, _)| *key).collect();
            for ((key, since), stored) in part.iter().zip(self.stored_accounts(&stored)?) {
                let Some(row) = at(&view, key, *since, stored.as_deref()) else {
                    continue;
                };
                keys.push(*key);
                // Many were opened and closed again before we ever saw them.
                if row.lamports > 0 || stored.is_some() {
                    rows.push((*key, StoredAccount { slot, ..row }));
                }
            }
        }
        if keys.is_empty() {
            return Ok(0);
        }
        // The stored values were right at some slot before. That ends with the first new row, and must be known before
        // it, also after a crash.
        for key in &keys {
            lost.insert(*key, 0);
        }
        view.lost = Arc::new(lost.clone());
        view.doubts = Arc::new(self.doubts_of(&view)?);
        self.save_view(&view)?;
        self.show_view(view.clone());

        let source = RowSource::Layer {
            slot,
            first: view.first,
        };
        for part in rows.chunks(LAYER_WRITE_BATCH) {
            let part: Vec<(Key, &StoredAccount)> = part.iter().map(|(k, a)| (*k, a)).collect();
            self.write_accounts_internal(&part, source)?;
            #[cfg(test)]
            self.break_here(Broken::Rows)?;
        }
        let new = rows.iter().filter(|(_, account)| account.owner == ALT_PROGRAM_ID);
        let tables: Vec<Key> = new.map(|(key, _)| *key).collect();
        for part in tables.chunks(64) {
            self.reindex_txs_for_hydrated_alts(part)?;
        }
        for key in &keys {
            lost.remove(key);
        }
        view.lost = Arc::new(lost);
        view.doubts = Arc::new(self.doubts_of(&view)?);
        self.save_view(&view)?;
        // The next layer on this base must not doubt them again.
        if let Some(last) = Arc::get_mut(&mut self.exact.last.lock()).filter(|last| last.slot == view.slot) {
            last.lost = Arc::clone(&view.lost);
        }
        self.show_view(view);
        let settled = keys.len();
        self.exact.settled.lock().append(&mut keys);
        Ok(settled)
    }

    /// If the disk has failed the newest layer, its rows are written now.
    fn write_out_left_layer(&self) -> Result<()> {
        if let Some(layer) = &self.exact.view.load_full().layer {
            // Maybe it has failed before its keys were written. They come before its rows.
            let keys: Vec<Key> = layer.keys().copied().collect();
            self.keep_layer_keys(layer.base, layer.slot, &keys)?;
        }
        self.write_out_layer(None)?;
        Ok(())
    }

    /// Writes the rows of the layer that is in front of the stored ones, and then takes it away. `changed`
    /// are the accounts whose stored rows are not up to date, `None` if that is not known. Returns those that
    /// were written.
    fn write_out_layer(&self, changed: Option<Vec<Key>>) -> Result<Vec<Key>> {
        let mut view = View::clone(&self.exact.view.load());
        let Some(layer) = view.layer.take() else {
            return Ok(Vec::new());
        };
        view.new_rows = None;
        #[cfg(test)]
        self.break_here(Broken::Rows)?;
        let source = RowSource::Layer {
            slot: layer.slot,
            first: view.first,
        };
        let mut tables: Vec<Key> = Vec::new();
        let written = layer_pool().install(|| -> Result<Vec<Key>> {
            let mut keys = changed.unwrap_or_else(|| layer.keys().copied().collect());
            // Neighbours lie in the same blocks of the database.
            keys.par_sort_unstable();
            for part in keys.chunks(LAYER_WRITE_BATCH) {
                let rows: Vec<(Key, StoredAccount)> = part
                    .par_iter()
                    .filter_map(|key| layer.row(key).map(|row| (*key, row)))
                    .collect();
                let rows: Vec<(Key, &StoredAccount)> = rows.iter().map(|(k, a)| (*k, a)).collect();
                self.write_accounts_internal(&rows, source)?;
                #[cfg(test)]
                self.break_here(Broken::MoreRows)?;
                let new = rows.iter().filter(|(_, account)| account.owner == ALT_PROGRAM_ID);
                tables.extend(new.map(|(key, _)| *key));
            }
            Ok(keys)
        })?;
        // Transactions that waited for one of these address tables get their accounts indexed.
        for part in tables.chunks(64) {
            self.reindex_txs_for_hydrated_alts(part)?;
        }
        self.save_view(&view)?;
        self.exact.view.store(Arc::new(view));
        self.exact.touch.forget(layer.slot, || self.stored_touches(layer.slot + 1))?;
        Ok(written)
    }

    fn show_view(&self, view: View) {
        let slot = view.slot;
        self.exact.epoch.fetch_add(1, Ordering::SeqCst);
        self.exact.view.store(Arc::new(view));
        self.exact.touch.restart(slot);
        self.exact.epoch.fetch_add(1, Ordering::SeqCst);
    }

    /// Every account that could have been written in (from, to], with the first slot that touched it. The
    /// recorded blocks must connect. What the runtime writes by itself counts for all of them.
    fn touched_between(
        &self,
        from: u64,
        to: u64,
        runtime: &HashSet<Key>,
    ) -> Result<HashMap<Key, u64>> {
        let mut out: HashMap<Key, u64> = runtime.iter().map(|key| (*key, from + 1)).collect();
        for touches in self.stored_touches(from + 1)? {
            if touches.slot <= to {
                for key in touches.keys {
                    out.entry(key).or_insert(touches.slot);
                }
            }
        }
        if crate::exact::epoch_began(from, to) {
            let (stakes, _, _) = self.scan_mirrored_stake_vote()?;
            out.extend(stakes.into_iter().map(|(key, _)| (key, from + 1)));
        }
        Ok(out)
    }

    /// Adds accounts to the list of those that the layers with this base have listed.
    fn keep_layer_keys(&self, base: u64, slot: u64, keys: &[Key]) -> Result<()> {
        #[cfg(test)]
        self.break_here(Broken::Keys)?;
        let mut batch = WriteBatch::default();
        let parts = keys.chunks(LAYER_WRITE_BATCH).chain([&[][..]]);
        for (part, keys) in parts.enumerate() {
            let cf = self.cf(CF_DIRTY_SLOTS)?;
            batch.put_cf(&cf, layer_keys_row(base, slot, part as u32), keys.concat());
            if batch.size_in_bytes() > 4 << 20 {
                self.db.write(std::mem::take(&mut batch))?;
            }
        }
        // Those of them that were not there before, by the exact slot at which that was so. All that belong to such a slot
        // are written together, so it does not matter if they are there already.
        let opened = self.exact.opened.lock().clone();
        let slots: HashSet<u64> = keys.iter().filter_map(|key| opened.get(key)).copied().collect();
        let mut parts: HashMap<u64, Vec<Key>> = HashMap::new();
        for (key, before) in opened.iter().filter(|(_, before)| **before >= base && slots.contains(*before)) {
            parts.entry(*before).or_default().push(*key);
        }
        for (before, keys) in parts {
            for (part, keys) in keys.chunks(LAYER_WRITE_BATCH).enumerate() {
                let row = layer_keys_row(base, before, OPENED | part as u32);
                batch.put_cf(&self.cf(CF_DIRTY_SLOTS)?, row, keys.concat());
            }
        }
        self.db.write(batch)?;
        Ok(())
    }

    /// Deletes the lists of layers with other bases than these.
    fn forget_layer_keys(&self, keep: &[u64]) -> Result<()> {
        let mut keep = keep.to_vec();
        keep.sort_unstable();
        keep.dedup();
        let cf = self.cf(CF_DIRTY_SLOTS)?;
        let mut batch = WriteBatch::default();
        let mut from = 0;
        for base in keep {
            batch.delete_range_cf(&cf, layer_keys_row(from, 0, 0), layer_keys_row(base, 0, 0));
            from = base + 1;
        }
        batch.delete_range_cf(&cf, layer_keys_row(from, 0, 0), layer_keys_row(u64::MAX, 0, 0));
        self.db.write(batch)?;
        Ok(())
    }

    /// The touches of all recorded blocks from `slot` on.
    fn stored_touches(&self, slot: u64) -> Result<Vec<Touches>> {
        let cf = self.cf(CF_DIRTY_SLOTS)?;
        let from = slot.to_be_bytes();
        let mut options = ReadOptions::default();
        options.set_iterate_upper_bound(vec![LAYER_KEYS]);
        let rows = self.db.iterator_cf_opt(
            &cf,
            options,
            IteratorMode::From(&from, Direction::Forward),
        );
        let mut out = Vec::new();
        for item in rows {
            let (key, value) = item?;
            out.extend(Touches::decode(&key, &value));
        }
        Ok(out)
    }

    fn save_view(&self, view: &View) -> Result<()> {
        #[cfg(test)]
        self.break_here(Broken::View)?;
        let mut state = Vec::with_capacity(24 + view.steps.len() * 16);
        for n in [view.slot, view.first, view.full] {
            state.extend_from_slice(&n.to_le_bytes());
        }
        for step in view.steps.iter() {
            state.extend_from_slice(&step.base.to_le_bytes());
            state.extend_from_slice(&step.slot.to_le_bytes());
        }
        let mut lost = Vec::with_capacity(view.lost.len() * 40);
        for (key, since) in view.lost.iter() {
            lost.extend_from_slice(key);
            lost.extend_from_slice(&since.to_le_bytes());
        }
        let cf_meta = self.cf(CF_META)?;
        let mut batch = WriteBatch::default();
        batch.put_cf(&cf_meta, META_EXACT, state);
        batch.put_cf(&cf_meta, META_EXACT_LOST, lost);
        // The marks up to the exact slot are of no use any more.
        if view.slot > 0 {
            batch.delete_range_cf(
                &self.cf(CF_DIRTY_SLOTS)?,
                0u64.to_be_bytes(),
                (view.slot + 1).to_be_bytes(),
            );
        }
        let mut options = WriteOptions::default();
        options.set_sync(true);
        self.db.write_opt(batch, &options)?;
        Ok(())
    }

    /// Reads back which accounts have been touched since the exact slot, which ones the runtime writes, and
    /// which ones the newest layer has listed.
    fn load_marks(&self) -> Result<()> {
        let from = match self.exact_slot() {
            0 => self.indexed_slot().saturating_sub(TOUCH_RELOAD_SLOTS),
            slot => slot + 1,
        };
        for touches in self.stored_touches(from)? {
            self.exact.touch.record(&touches);
        }
        self.load_runtime_written()?;
        self.doubt_what_silence_has_closed()?;

        let cf = self.cf(CF_DIRTY_SLOTS)?;
        let mut lists: Vec<(Step, Vec<Key>)> = Vec::new();
        let rows = self
            .db
            .iterator_cf(&cf, IteratorMode::From(&[LAYER_KEYS], Direction::Forward));
        for item in rows {
            let (row, keys) = item?;
            if row.len() == 21 {
                let step = Step {
                    base: u64::from_be_bytes(row[1..9].try_into().unwrap()),
                    slot: u64::from_be_bytes(row[9..17].try_into().unwrap()),
                };
                let keys = keys.chunks_exact(32).map(|key| Key::try_from(key).unwrap());
                if row[17] & 0x80 != 0 {
                    let mut opened = self.exact.opened.lock();
                    for key in keys {
                        let before = opened.entry(key).or_default();
                        *before = step.slot.max(*before);
                    }
                    continue;
                }
                lists.push((step, keys.collect()));
            }
        }
        let view = self.exact.view.load();
        let mut unfinished = Unfinished::default();
        for (step, _) in lists.iter().filter(|(step, _)| step.slot > view.slot) {
            if !unfinished.layers.contains(step) {
                unfinished.layers.push(*step);
            }
        }
        let mut last: Option<LastLayer> = None;
        for (step, keys) in lists {
            // Accounts that the layers with this base had listed before were written again too.
            if unfinished.layers.iter().any(|layer| layer.base == step.base) {
                unfinished.keys.extend(&keys);
            }
            if step.slot <= view.slot && view.steps.last().is_some_and(|newest| newest.base == step.base) {
                let last = last.get_or_insert_with(|| LastLayer {
                    base: step.base,
                    slot: view.slot,
                    lost: Arc::clone(&view.lost),
                    ..LastLayer::default()
                });
                last.of.extend(keys.into_iter().map(|key| (key, 0)));
            }
        }
        let prints = self.take_prints();
        if let Some(mut last) = last {
            // The rows of an unfinished layer may have other values by now.
            if unfinished.layers.is_empty() {
                last.unpack_prints(&prints);
            }
            *self.exact.last.lock() = Arc::new(last);
        }
        *self.exact.unfinished.lock() = unfinished;
        let mut view = View::clone(&view);
        view.doubts = Arc::new(self.doubts_of(&view)?);
        self.exact.view.store(Arc::new(view));
        Ok(())
    }

    /// The last thing before the process ends: puts the fingerprints of the newest layer beside the store, and lets no
    /// other layer in after that. Without them the next process has to read the stored row of every account that its first
    /// layer lists, two million when the full snapshot below it is old. A layer that is being written may take up to
    /// `most` to end. Returns whether the fingerprints are there.
    pub fn leave_prints(&self, most: Duration) -> Result<bool> {
        let began = Instant::now();
        let one = loop {
            match self.layer_lock.try_lock() {
                Ok(one) => break one,
                Err(TryLockError::Poisoned(_)) => bail!("state db layer lock poisoned"),
                Err(TryLockError::WouldBlock) if began.elapsed() > most => return Ok(false),
                Err(TryLockError::WouldBlock) => std::thread::sleep(Duration::from_millis(20)),
            }
        };
        let last = Arc::clone(&self.exact.last.lock());
        let view = self.exact.view.load_full();
        // Only rows that are written have the values of the fingerprints.
        if view.layer.is_some() || last.slot != view.slot || last.of.is_empty() {
            return Ok(false);
        }
        let (path, new) = (self.path.join(PRINTS_FILE), self.path.join(PRINTS_FILE_NEW));
        let mut file = File::create(&new)?;
        file.write_all(&last.pack_prints())?;
        file.sync_all()?;
        std::fs::rename(&new, &path)?;
        std::mem::forget(one);
        Ok(true)
    }

    /// What `leave_prints` has left, for one start only: nobody knows what comes after it.
    fn take_prints(&self) -> Vec<u8> {
        let path = self.path.join(PRINTS_FILE);
        let prints = std::fs::read(&path).unwrap_or_default();
        match std::fs::remove_file(&path) {
            Ok(()) => prints,
            Err(_) => Vec::new(),
        }
    }

    fn load_runtime_written(&self) -> Result<()> {
        let mut runtime = self.untold()?;
        let mut payees = HashSet::new();
        let cf = self.cf(CF_EPOCH_STAKES)?;
        let first = [MIRROR_PREFIX_VOTE];
        for item in self
            .db
            .iterator_cf(&cf, IteratorMode::From(&first, Direction::Forward))
        {
            let (key, value) = item?;
            if key.first() != Some(&MIRROR_PREFIX_VOTE) {
                break;
            }
            if let (Ok(vote), Ok(row)) = (
                Key::try_from(&key[1..]),
                bincode::deserialize::<StoredAccount>(&value),
            ) {
                let written = runtime_written(&vote, &row.data);
                payees.extend(paid_for_blocks(&written));
                runtime.extend(written);
            }
        }
        // Validators that lead in this epoch by the stakes of an earlier one.
        let epoch = self.indexed_slot() / 432_000;
        for epoch in epoch.saturating_sub(1)..=epoch + 1 {
            for (vote, node, _) in self.get_epoch_vote_stakes(epoch)?.into_iter().flatten() {
                runtime.extend([vote, node]);
                payees.insert(node);
            }
        }
        self.exact.payees.store(Arc::new(payees));
        self.exact.runtime.store(Arc::new(runtime));
        Ok(())
    }

    /// The next write of this kind fails, as if the disk was full.
    #[cfg(test)]
    pub fn break_next_write_for_tests(&self, broken: Broken) {
        *self.exact.broken.lock() = Some(broken);
    }

    /// The next batched read does not find this account.
    #[cfg(test)]
    pub fn overlook_for_tests(&self, key: Key) -> Option<Key> {
        self.exact.overlooked.lock().replace(key)
    }

    #[cfg(test)]
    fn break_here(&self, here: Broken) -> Result<()> {
        let mut broken = self.exact.broken.lock();
        if *broken != Some(here) {
            return Ok(());
        }
        *broken = None;
        // An error that comes out of RocksDB itself, with the words of a full disk.
        let there_already = self.db.create_cf(CF_META, &Options::default());
        Err(there_already.unwrap_err()).context("No space left on device")
    }

    /// What is on disk if the process ends after some rows of a layer: the rows, but not the new exact slot.
    #[cfg(test)]
    pub fn write_half_a_layer_for_tests(&self, mut layer: Layer) {
        let last = Arc::clone(&self.exact.last.lock());
        self.leave_out_as_before(&self.exact.view.load(), &mut layer, &last, &HashSet::new()).unwrap();
        let listed = |key: &&Key| layer.base == last.base && last.of.contains_key(*key);
        let new: Vec<Key> = layer.keys().filter(|key| !listed(key)).copied().collect();
        self.keep_layer_keys(layer.base, layer.slot, &new).unwrap();
        let source = RowSource::Layer {
            slot: layer.slot,
            first: self.exact.view.load().first,
        };
        let rows: Vec<_> = layer.keys().map(|key| (*key, layer.row(key).unwrap())).collect();
        let rows: Vec<_> = rows.iter().map(|(key, row)| (*key, row)).collect();
        self.write_accounts_internal(&rows, source).unwrap();
    }

    /// `read` runs once, when the next rows are about to be written.
    #[cfg(test)]
    pub fn read_before_commit_for_tests(&self, read: fn(&StateDb)) {
        *self.exact.before_commit.lock() = Some(read);
    }

    #[cfg(test)]
    pub fn write_out_layer_for_tests(&self) {
        self.write_out_layer(None).unwrap();
    }

    #[cfg(test)]
    pub fn saved_exact_slot_for_tests(&self) -> u64 {
        load_view(&self.db).unwrap().slot
    }

    #[cfg(test)]
    pub fn stored_lamports_for_tests(&self, key: &[u8; 32]) -> Option<u64> {
        self.stored_account(key).unwrap().map(|row| row.lamports)
    }

    /// How the heal loop is doing, with the numbers of this moment.
    pub fn heal_status(&self) -> HealStatus {
        let view = self.exact.view.load();
        let status = self.exact.status.read().clone();
        HealStatus {
            exact_slot: view.slot,
            age_seconds: status.last_at.map(|at| at.elapsed().as_secs_f64()),
            contiguous_slot: self.contiguous_slot(),
            lag_slots: self.indexed_slot().saturating_sub(view.slot),
            base_slot: self.layer_base(),
            full_slot: view.full,
            covers_all: view.covers_all(),
            lists_exact: self.lists_exact(),
            lost: view.lost.len() as u64,
            touched: self.exact.touch.len() as u64,
            missing_block: self.exact.touch.missing(),
            ..status
        }
    }

    pub fn update_heal_status(&self, update: impl FnOnce(&mut HealStatus)) {
        update(&mut self.exact.status.write());
    }

    /// The slot of the block that is missing in front of the newest one, see `TouchIndex::missing`.
    pub fn missing_block(&self) -> Option<u64> {
        self.exact.touch.missing()
    }

    pub fn snapshot_slot(&self) -> u64 {
        self.snapshot_slot.load(Ordering::Acquire)
    }

    pub fn indexed_slot(&self) -> u64 {
        self.indexed_slot.load(Ordering::Acquire)
    }

    /// Computes live storage and indexing telemetry combined with current `SnapshotProgress`.
    pub fn stats(&self, progress: SnapshotProgress) -> StateStats {
        let snapshot_ready = self.is_snapshot_ready();
        let snapshot_slot = self.snapshot_slot();
        let indexed_slot = self.indexed_slot();
        StateStats {
            ready: snapshot_ready || indexed_slot > 0,
            snapshot_ready,
            snapshot_slot,
            indexed_slot,
            accounts_count: self.accounts_count.load(Ordering::Relaxed),
            owner_tokens_count: self.owner_tokens_count.load(Ordering::Relaxed),
            blocks_count: self.blocks_count.load(Ordering::Relaxed),
            txs_count: self.txs_count.load(Ordering::Relaxed),
            sigs_count: self.sigs_count.load(Ordering::Relaxed),
            disk_bytes: dir_size_bytes(&self.path),
            snapshot: progress,
        }
    }
    /// Returns whether `CF_PROGRAM_ACCOUNTS` and `CF_MINT_HOLDERS` have completed historical backfill.
    #[allow(dead_code)]
    pub fn is_indexes_ready(&self) -> bool {
        self.indexes_ready.load(Ordering::Acquire)
    }

    /// Online non-blocking backfill populating `CF_PROGRAM_ACCOUNTS` and `CF_MINT_HOLDERS` from
    /// existing `CF_ACCOUNTS` records in 10,000-entry `disable_wal` batches without halting live RPC.
    pub fn backfill_program_and_mint_indexes(&self) -> Result<(u64, u64)> {
        let cf_accounts = self.cf(CF_ACCOUNTS)?;
        let cf_prog = self.cf(CF_PROGRAM_ACCOUNTS)?;
        let cf_holders = self.cf(CF_MINT_HOLDERS)?;
        let cf_meta = self.cf(CF_META)?;

        let mut ropts = ReadOptions::default();
        ropts.fill_cache(false);
        let iter = self
            .db
            .iterator_cf_opt(&cf_accounts, ropts, IteratorMode::Start);

        let mut wopts = WriteOptions::default();
        wopts.disable_wal(true);
        wopts.set_sync(false);

        let mut batch = WriteBatch::default();
        let mut batch_ops: usize = 0;
        let mut prog_indexed: u64 = 0;
        let mut holders_indexed: u64 = 0;

        for item in iter {
            let (k, v) = item?;
            if k.len() != 32 || v.len() < STORED_ACCOUNT_HEADER_BYTES {
                continue;
            }
            let mut pk = [0u8; 32];
            pk.copy_from_slice(&k);

            let slot = u64::from_le_bytes(v[0..8].try_into().unwrap());
            let lamports = u64::from_le_bytes(v[8..16].try_into().unwrap());
            if lamports == 0 {
                continue;
            }
            let mut owner = [0u8; 32];
            owner.copy_from_slice(&v[16..48]);
            let data_len = u64::from_le_bytes(v[59..67].try_into().unwrap()) as usize;
            let data = if 67 + data_len <= v.len() {
                &v[67..67 + data_len]
            } else {
                &v[67..]
            };

            if owner != SYSTEM_PROGRAM_ID {
                batch.put_cf(
                    &cf_prog,
                    program_account_key(&owner, &pk),
                    program_account_meta(slot, data),
                );
                prog_indexed += 1;
                batch_ops += 1;
            }

            if let Some((mint, tok_owner, amount, prog_tag)) =
                parse_token_account_meta(&owner, data)
            {
                batch.put_cf(
                    &cf_holders,
                    mint_holder_key(&mint, amount, &pk),
                    mint_holder_val(&tok_owner, prog_tag),
                );
                holders_indexed += 1;
                batch_ops += 1;
            }

            if batch_ops >= 10_000 {
                self.db.write_opt(batch, &wopts)?;
                batch = WriteBatch::default();
                batch_ops = 0;
            }
        }

        if batch_ops > 0 {
            self.db.write_opt(batch, &wopts)?;
        }

        self.db.put_cf(&cf_meta, META_INDEXES_READY, [1u8])?;
        self.db.put_cf(&cf_meta, META_EMPTY_HOLDERS, [1u8])?;
        self.indexes_ready.store(true, Ordering::Release);
        self.empty_holders.store(true, Ordering::Release);
        Ok((prog_indexed, holders_indexed))
    }
}

impl StateDb {
    pub fn folder(&self) -> &Path {
        &self.path
    }

    /// Makes sure that the log is on disk, and with it everything that was written.
    pub fn sync_log(&self) -> Result<()> {
        self.db.flush_wal(true).context("failed to write the log to disk")
    }

    /// Takes the ready mark back: the full snapshot no longer carries what lies on top of it.
    pub fn clear_snapshot_ready(&self) -> Result<()> {
        let cf_meta = self.cf(CF_META)?;
        let mut wopts = WriteOptions::default();
        wopts.set_sync(true);
        self.db
            .put_cf_opt(&cf_meta, META_SNAPSHOT_READY, [0u8], &wopts)?;
        self.snapshot_ready.store(false, Ordering::Release);
        Ok(())
    }
}

/// Parses a proof signer key file accepting either 32 raw bytes or 64 hex chars (optional `0x` + whitespace).
fn parse_proof_signer_key_bytes(raw: &[u8]) -> Option<[u8; 32]> {
    if raw.len() == 32 {
        let mut out = [0u8; 32];
        out.copy_from_slice(raw);
        return Some(out);
    }
    let text = std::str::from_utf8(raw).ok()?.trim();
    let hex_str = text
        .strip_prefix("0x")
        .or_else(|| text.strip_prefix("0X"))
        .unwrap_or(text);
    if hex_str.len() != 64 {
        return None;
    }
    let decoded = crate::proof::decode_hex(hex_str)?;
    if decoded.len() != 32 {
        return None;
    }
    let mut out = [0u8; 32];
    out.copy_from_slice(&decoded);
    Some(out)
}

/// The oldest and the newest slot with a block proof, and how many slots have one. The iterator ends before the
/// shred leaves of older versions: they lie behind the proofs, are 300 times as large, and a start has no use for them.
fn count_block_proofs(db: &DB) -> Result<(u64, u64, u64)> {
    let cf = db
        .cf_handle(CF_PROOFS)
        .ok_or_else(|| anyhow!("missing proofs column family"))?;
    let mut ropts = ReadOptions::default();
    ropts.set_iterate_upper_bound(vec![OLD_LEAVES_PREFIX]);
    let (mut first, mut latest, mut count) = (0, 0, 0);
    for item in db.iterator_cf_opt(&cf, ropts, IteratorMode::Start) {
        let (k, _) = item?;
        if let Ok(slot) = <[u8; 8]>::try_from(k.as_ref()) {
            latest = u64::from_be_bytes(slot);
            if count == 0 {
                first = latest;
            }
            count += 1;
        }
    }
    Ok((first, latest, count))
}

#[inline]
fn old_leaves_key(slot: u64) -> [u8; 9] {
    let mut key = [0u8; 9];
    key[0] = OLD_LEAVES_PREFIX;
    key[1..9].copy_from_slice(&slot.to_be_bytes());
    key
}

/// Older versions have put the shred leaves among the proofs. They are read there as long as their blocks have a proof,
/// and go with the first start after that.
fn delete_old_leaves(db: &DB, latest_proof_slot: u64) -> Result<()> {
    let cf = db
        .cf_handle(CF_PROOFS)
        .ok_or_else(|| anyhow!("missing proofs column family"))?;
    let (from, to) = ([OLD_LEAVES_PREFIX], [OLD_LEAVES_PREFIX + 1]);
    let mut ropts = ReadOptions::default();
    ropts.set_iterate_lower_bound(from);
    ropts.set_iterate_upper_bound(to);
    let Some(newest) = db.iterator_cf_opt(&cf, ropts, IteratorMode::End).next().transpose()? else {
        return Ok(());
    };
    if *newest.0 > old_leaves_key(latest_proof_slot.saturating_sub(MAX_STORED_PROOF_SLOTS))[..] {
        return Ok(());
    }
    // Whole files first, that costs nothing. The rest goes with a compaction.
    db.delete_file_in_range_cf(&cf, from, to)?;
    let mut batch = WriteBatch::default();
    batch.delete_range_cf(&cf, from, to);
    Ok(db.write(batch)?)
}

#[inline]
fn program_account_key(owner: &[u8; 32], pubkey: &[u8; 32]) -> [u8; 64] {
    let mut key = [0u8; 64];
    key[0..32].copy_from_slice(owner);
    key[32..64].copy_from_slice(pubkey);
    key
}

#[inline]
fn program_account_meta(slot: u64, data: &[u8]) -> [u8; 20] {
    let mut val = [0u8; 20];
    val[0..8].copy_from_slice(&slot.to_le_bytes());
    val[8..12].copy_from_slice(&(data.len().min(u32::MAX as usize) as u32).to_le_bytes());
    let copy_len = data.len().min(8);
    val[12..12 + copy_len].copy_from_slice(&data[..copy_len]);
    val
}

#[inline]
fn mint_holder_key(mint: &[u8; 32], amount: u64, token_account: &[u8; 32]) -> [u8; 72] {
    let mut key = [0u8; 72];
    key[0..32].copy_from_slice(mint);
    key[32..40].copy_from_slice(&(!amount).to_be_bytes());
    key[40..72].copy_from_slice(token_account);
    key
}

#[inline]
fn mint_holder_val(owner: &[u8; 32], program: u8) -> [u8; 33] {
    let mut val = [0u8; 33];
    val[0..32].copy_from_slice(owner);
    val[32] = program;
    val
}

/// Zero-allocation header parser on bincode-encoded `StoredAccount` bytes extracting
/// `(lamports, owner, Option<(mint, token_amount)>)` for atomic index cleanup on update/close.
#[inline]
fn extract_prev_index_meta(raw: &[u8]) -> Option<(u64, [u8; 32], Option<([u8; 32], u64)>)> {
    if raw.len() < STORED_ACCOUNT_HEADER_BYTES {
        return None;
    }
    let lamports = u64::from_le_bytes(raw[8..16].try_into().unwrap());
    let mut owner = [0u8; 32];
    owner.copy_from_slice(&raw[16..48]);
    let data_len = u64::from_le_bytes(raw[59..67].try_into().unwrap()) as usize;
    let tok = if lamports > 0
        && (owner == SPL_TOKEN_PROGRAM_ID || owner == TOKEN_2022_PROGRAM_ID)
        && data_len >= 165
        && 67 + 72 <= raw.len()
    {
        let mut mint = [0u8; 32];
        mint.copy_from_slice(&raw[67..99]);
        let amount = u64::from_le_bytes(raw[67 + 64..67 + 72].try_into().unwrap());
        Some((mint, amount))
    } else {
        None
    };
    Some((lamports, owner, tok))
}

#[inline]
fn is_tracked_sysvar(key: &[u8; 32]) -> bool {
    *key == SYSVAR_CLOCK_ID
        || *key == SYSVAR_EPOCH_SCHEDULE_ID
        || *key == SYSVAR_STAKE_HISTORY_ID
}

#[inline]
fn mirror_prefix_for_account(key: &[u8; 32], acct: &StoredAccount) -> Option<u8> {
    if is_tracked_sysvar(key) {
        Some(MIRROR_PREFIX_SYSVAR)
    } else if acct.owner == STAKE_PROGRAM_ID {
        Some(MIRROR_PREFIX_STAKE)
    } else if acct.owner == VOTE_PROGRAM_ID {
        Some(MIRROR_PREFIX_VOTE)
    } else {
        None
    }
}

/// Inspects raw bincode-encoded `StoredAccount` bytes (`slot: 0..8, lamports: 8..16, owner: 16..48`)
/// to determine the `CF_EPOCH_STAKES` mirror prefix without deserializing.
#[inline]
fn mirror_prefix_from_raw(key: &[u8; 32], raw: &[u8]) -> Option<u8> {
    if is_tracked_sysvar(key) {
        return Some(MIRROR_PREFIX_SYSVAR);
    }
    if raw.len() < 48 {
        return None;
    }
    let owner = &raw[16..48];
    if owner == STAKE_PROGRAM_ID.as_slice() {
        Some(MIRROR_PREFIX_STAKE)
    } else if owner == VOTE_PROGRAM_ID.as_slice() {
        Some(MIRROR_PREFIX_VOTE)
    } else {
        None
    }
}

#[inline]
fn mirror_account_key(prefix: u8, pubkey: &[u8; 32]) -> [u8; 33] {
    let mut key = [0u8; 33];
    key[0] = prefix;
    key[1..33].copy_from_slice(pubkey);
    key
}

#[inline]
fn epoch_tagged_key(prefix: &[u8; 4], epoch: u64) -> [u8; 12] {
    let mut key = [0u8; 12];
    key[0..4].copy_from_slice(prefix);
    key[4..12].copy_from_slice(&epoch.to_be_bytes());
    key
}

#[inline]
fn owner_token_key(owner: &[u8; 32], token_account: &[u8; 32]) -> [u8; 64] {
    let mut key = [0u8; 64];
    key[0..32].copy_from_slice(owner);
    key[32..64].copy_from_slice(token_account);
    key
}

#[inline]
fn addr_sig_key(addr: &[u8; 32], slot: u64, tx_index: u32) -> [u8; 44] {
    let mut key = [0u8; 44];
    key[0..32].copy_from_slice(addr);
    key[32..40].copy_from_slice(&(!slot).to_be_bytes());
    key[40..44].copy_from_slice(&(!tx_index).to_be_bytes());
    key
}

/// Computes the lexicographically smallest 32-byte key strictly greater than `prefix`,
/// or `None` if `prefix` is all `0xff`.
fn next_prefix_32(prefix: &[u8; 32]) -> Option<[u8; 32]> {
    let mut upper = *prefix;
    for b in upper.iter_mut().rev() {
        if *b < 0xff {
            *b += 1;
            return Some(upper);
        }
        *b = 0;
    }
    None
}

fn dir_size_bytes(path: &Path) -> u64 {
    let Ok(entries) = std::fs::read_dir(path) else {
        return 0;
    };
    let mut total: u64 = 0;
    for entry in entries.flatten() {
        let p = entry.path();
        if let Ok(meta) = entry.metadata() {
            if meta.is_file() {
                total = total.saturating_add(meta.len());
            } else if meta.is_dir() {
                total = total.saturating_add(dir_size_bytes(&p));
            }
        }
    }
    total
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::types::{SPL_TOKEN_PROGRAM_ID, SYSTEM_PROGRAM_ID, TOKEN_2022_PROGRAM_ID};
    use tempfile::tempdir;

    fn make_token_account(
        program: [u8; 32],
        mint: [u8; 32],
        owner: [u8; 32],
        amount: u64,
        slot: u64,
    ) -> StoredAccount {
        let mut data = vec![0u8; 165];
        data[0..32].copy_from_slice(&mint);
        data[32..64].copy_from_slice(&owner);
        data[64..72].copy_from_slice(&amount.to_le_bytes());
        data[108] = 1; // Initialized
        StoredAccount {
            slot,
            lamports: 2_039_280,
            owner: program,
            executable: false,
            rent_epoch: 0,
            sure: true,
            stale: false,
            data,
        }
    }

    #[test]
    fn who_reads_begins_again_when_rows_have_come_in_at_the_same_exact_slot() {
        let (_dir, db, full) = crate::exact_tests::over_a_gap();
        let rounds = std::cell::Cell::new(0);
        let in_doubt = db.in_one_view(|view| {
            rounds.set(rounds.get() + 1);
            if rounds.get() == 1 {
                db.settle_doubts(&full).unwrap();
            }
            view.lost.len()
        });
        assert_eq!((in_doubt, rounds.get()), (0, 2));
    }

    #[test]
    fn accounts_and_owner_tokens_prevent_ghosts_on_reassign_and_close() {
        let dir = tempdir().unwrap();
        let db = StateDb::open(dir.path(), 64).unwrap();

        let owner_a = [0x0Au8; 32];
        let owner_b = [0x0Bu8; 32];
        let mint_1 = [0x11u8; 32];
        let mint_2 = [0x22u8; 32];
        let tok_1 = [0xA1u8; 32];
        let tok_2 = [0xA2u8; 32];

        let acct1 = make_token_account(SPL_TOKEN_PROGRAM_ID, mint_1, owner_a, 500, 100);
        let acct2 = make_token_account(TOKEN_2022_PROGRAM_ID, mint_2, owner_a, 900, 100);
        db.put_accounts_batch(&[(tok_1, acct1.clone()), (tok_2, acct2.clone())])
            .unwrap();

        let batch = db.get_accounts_batch(&[tok_1, tok_2, [0x99; 32]]).unwrap();
        assert_eq!(batch[0].as_ref(), Some(&acct1));
        assert_eq!(batch[1].as_ref(), Some(&acct2));
        assert!(batch[2].is_none());

        // Filter tests for owner_a
        assert_eq!(db.get_owner_tokens(&owner_a, None, None, 10).unwrap().len(), 2);
        assert_eq!(
            db.get_owner_tokens(&owner_a, Some(&mint_1), None, 10).unwrap().len(),
            1
        );
        assert_eq!(
            db.get_owner_tokens(&owner_a, None, Some(1), 10).unwrap().len(),
            1
        );
        assert_eq!(db.get_owner_tokens(&owner_a, None, None, 1).unwrap().len(), 1);

        // Reassign tok_1 from owner_a -> owner_b: owner_a must NOT keep a ghost entry!
        let acct1_reassigned = make_token_account(SPL_TOKEN_PROGRAM_ID, mint_1, owner_b, 500, 101);
        db.put_account(&tok_1, &acct1_reassigned).unwrap();

        let a_tokens = db.get_owner_tokens(&owner_a, None, None, 10).unwrap();
        assert_eq!(a_tokens.len(), 1);
        assert_eq!(a_tokens[0].token_account, tok_2);

        let b_tokens = db.get_owner_tokens(&owner_b, None, None, 10).unwrap();
        assert_eq!(b_tokens.len(), 1);
        assert_eq!(b_tokens[0].token_account, tok_1);

        // Close tok_1 (lamports = 0): must vanish from owner_b!
        let closed = StoredAccount {
            slot: 102,
            lamports: 0,
            owner: SYSTEM_PROGRAM_ID,
            executable: false,
            rent_epoch: 0,
            sure: true,
            stale: false,
            data: Vec::new(),
        };
        db.put_account(&tok_1, &closed).unwrap();
        assert!(db.get_owner_tokens(&owner_b, None, None, 10).unwrap().is_empty());

        let stats = db.stats(SnapshotProgress::default());
        assert_eq!(stats.accounts_count, 2);
        assert_eq!(stats.owner_tokens_count, 1);
    }

    #[test]
    fn bulk_snapshot_enforces_monotonic_slot_and_persists_across_reopen() {
        let dir = tempdir().unwrap();
        let wallet = [0x33u8; 32];
        let mint = [0x44u8; 32];
        let tok = [0x55u8; 32];

        {
            let db = StateDb::open(dir.path(), 64).unwrap();
            let newer = make_token_account(SPL_TOKEN_PROGRAM_ID, mint, wallet, 1_000, 200);
            let (a1, t1) = db.bulk_put_snapshot_batch(&[(tok, newer)]).unwrap();
            assert_eq!((a1, t1), (1, 1));

            // Older slot in another AppendVec must NOT overwrite slot 200!
            let older = make_token_account(SPL_TOKEN_PROGRAM_ID, mint, wallet, 50, 150);
            let (a2, t2) = db.bulk_put_snapshot_batch(&[(tok, older)]).unwrap();
            assert_eq!((a2, t2), (0, 0));

            let loaded = db.get_account(&tok).unwrap().unwrap();
            assert_eq!(loaded.slot, 200);
            assert_eq!(u64::from_le_bytes(loaded.data[64..72].try_into().unwrap()), 1_000);

            db.set_snapshot_ready(200).unwrap();
            assert!(db.is_snapshot_ready());
            assert_eq!(db.snapshot_slot(), 200);
        }

        // Reopen from disk and verify counters and snapshot metadata hydrated accurately.
        let db2 = StateDb::open(dir.path(), 64).unwrap();
        assert!(db2.is_snapshot_ready());
        assert_eq!(db2.snapshot_slot(), 200);
        let stats = db2.stats(SnapshotProgress::default());
        assert!(stats.ready);
        assert_eq!(stats.accounts_count, 1);
        assert_eq!(stats.owner_tokens_count, 1);
        assert!(stats.disk_bytes > 0);
    }

    #[test]
    fn dirty_slots_reconciliation_and_mark_stale() {
        let dir = tempdir().unwrap();
        let db = StateDb::open(dir.path(), 64).unwrap();

        let k_old = [1u8; 32];
        let k_fresh = [2u8; 32];
        let k_untouched = [3u8; 32];

        let mk = |slot: u64| StoredAccount {
            slot,
            lamports: 1_000_000,
            owner: SYSTEM_PROGRAM_ID,
            executable: false,
            rent_epoch: 0,
            sure: true,
            stale: false,
            data: Vec::new(),
        };

        db.put_accounts_batch(&[
            (k_old, mk(100)),
            (k_fresh, mk(105)),
            (k_untouched, mk(100)),
        ])
        .unwrap();

        // Dirty at <= snap_slot (should be purged without marking stale)
        db.record_dirty_slot(99, &[k_untouched]).unwrap();
        db.record_dirty_slot(100, &[k_untouched]).unwrap();
        // Dirty at > snap_slot
        db.record_dirty_slot(102, &[k_old, k_fresh]).unwrap();

        let reconciled = db.reconcile_dirty_since(100).unwrap();
        assert_eq!(reconciled, 1);
        assert!(db.get_account(&k_old).unwrap().unwrap().stale);
        assert!(!db.get_account(&k_fresh).unwrap().unwrap().stale);
        assert!(!db.get_account(&k_untouched).unwrap().unwrap().stale);

        // mark_stale_if_older must only mark strictly older slots
        db.mark_stale_if_older(&k_fresh, 105).unwrap();
        assert!(!db.get_account(&k_fresh).unwrap().unwrap().stale);
        db.mark_stale_if_older(&k_fresh, 106).unwrap();
        assert!(db.get_account(&k_fresh).unwrap().unwrap().stale);
    }

    #[test]
    fn blocks_txs_and_addr_sigs_ordering_and_pagination() {
        let dir = tempdir().unwrap();
        let db = StateDb::open(dir.path(), 64).unwrap();

        let addr = [0x77u8; 32];
        let other = [0x88u8; 32];

        let mk_sig = |n: u8| -> [u8; 64] {
            let mut s = [0u8; 64];
            s[0] = n;
            s[63] = n;
            s
        };

        for (slot, idxs) in [(10u64, vec![(0u32, 1u8), (2u32, 2u8)]), (11u64, vec![(1u32, 3u8)])] {
            let txs: Vec<StoredTx> = idxs
                .iter()
                .map(|&(tx_index, tag)| StoredTx {
                    signature: mk_sig(tag),
                    slot,
                    tx_index,
                    block_time: 1_700_000_000 + slot as i64,
                    fee: 5_000,
                    err: if tag == 2 {
                        Some("InsufficientFunds".to_string())
                    } else {
                        None
                    },
                    signers: vec![addr],
                    writable: vec![addr, other],
                    programs: vec![SYSTEM_PROGRAM_ID],
                    raw: vec![tag],
                    exec_verified: true,
                })
                .collect();

            let blk = StoredBlock {
                slot,
                blockhash: format!("hash-{slot}"),
                parent_slot: slot - 1,
                block_time: 1_700_000_000 + slot as i64,
                tx_count: 5,
                signatures: txs
                    .iter()
                    .map(|t| crate::types::encode_signature(&t.signature))
                    .collect(),
            };
            db.put_block_and_txs(&blk, &txs).unwrap();
        }

        assert_eq!(db.indexed_slot(), 11);
        assert_eq!(db.get_block(10).unwrap().unwrap().tx_count, 5);
        assert!(db.get_tx(&mk_sig(2)).unwrap().unwrap().err.is_some());

        let statuses = db
            .get_txs_status_batch_verified(&[mk_sig(1), mk_sig(2), mk_sig(99)])
            .unwrap();
        assert_eq!(statuses[0], Some((10, None, true)));
        assert_eq!(statuses[1], Some((10, Some("InsufficientFunds".to_string()), true)));
        assert_eq!(statuses[2], None);

        // Full newest-first order: (slot 11, idx 1) -> (slot 10, idx 2) -> (slot 10, idx 0)
        let all = db.get_signatures_for_address(&addr, 10, None, None).unwrap();
        assert_eq!(all.len(), 3);
        assert_eq!(all[0].signature, mk_sig(3));
        assert_eq!(all[1].signature, mk_sig(2));
        assert_eq!(all[2].signature, mk_sig(1));

        // Pagination with `before` and `until`
        let page_before = db
            .get_signatures_for_address(&addr, 10, Some(&mk_sig(3)), None)
            .unwrap();
        assert_eq!(page_before.len(), 2);
        assert_eq!(page_before[0].signature, mk_sig(2));
        assert_eq!(page_before[1].signature, mk_sig(1));

        let page_between = db
            .get_signatures_for_address(&addr, 10, Some(&mk_sig(3)), Some(&mk_sig(1)))
            .unwrap();
        assert_eq!(page_between.len(), 1);
        assert_eq!(page_between[0].signature, mk_sig(2));

        // Edge cases: limit == 0, unknown `before` cursor, and 0xff..ff prefix upper bound
        assert!(db
            .get_signatures_for_address(&addr, 0, None, None)
            .unwrap()
            .is_empty());
        assert!(db
            .get_signatures_for_address(&addr, 10, Some(&mk_sig(200)), None)
            .unwrap()
            .is_empty());
        assert_eq!(next_prefix_32(&[0xffu8; 32]), None);

        let max_addr = [0xffu8; 32];
        let max_tx = StoredTx {
            signature: mk_sig(77),
            slot: 12,
            tx_index: 0,
            block_time: 1_700_000_012,
            fee: 5_000,
            err: None,
            signers: vec![max_addr],
            writable: vec![max_addr],
            programs: vec![SYSTEM_PROGRAM_ID],
            raw: vec![77],
            exec_verified: false,
        };
        let max_blk = StoredBlock {
            slot: 12,
            blockhash: "hash-12".to_string(),
            parent_slot: 11,
            block_time: 1_700_000_012,
            tx_count: 1,
            signatures: vec![crate::types::encode_signature(&max_tx.signature)],
        };
        db.put_block_and_txs(&max_blk, &[max_tx]).unwrap();
        let max_sigs = db
            .get_signatures_for_address(&max_addr, 10, None, None)
            .unwrap();
        assert_eq!(max_sigs.len(), 1);
        assert_eq!(max_sigs[0].signature, mk_sig(77));
    }

    #[test]
    fn duplicate_keys_in_single_batch_dedup_cleanly() {
        let dir = tempdir().unwrap();
        let db = StateDb::open(dir.path(), 64).unwrap();

        let owner_a = [0x11u8; 32];
        let owner_b = [0x22u8; 32];
        let mint = [0x33u8; 32];
        let tok = [0x44u8; 32];

        // Single bulk batch containing an older slot AFTER a newer slot for the same pubkey:
        // monotonic dedup must preserve slot 250 (owner_a) over slot 120 (owner_b).
        let (a, t) = db
            .bulk_put_snapshot_batch(&[
                (tok, make_token_account(SPL_TOKEN_PROGRAM_ID, mint, owner_a, 777, 250)),
                (tok, make_token_account(SPL_TOKEN_PROGRAM_ID, mint, owner_b, 111, 120)),
            ])
            .unwrap();
        assert_eq!((a, t), (1, 1));
        assert_eq!(db.get_account(&tok).unwrap().unwrap().slot, 250);
        assert_eq!(db.get_owner_tokens(&owner_a, None, None, 10).unwrap().len(), 1);
        assert!(db.get_owner_tokens(&owner_b, None, None, 10).unwrap().is_empty());

        let stats = db.stats(SnapshotProgress::default());
        assert_eq!(stats.accounts_count, 1);
        assert_eq!(stats.owner_tokens_count, 1);
    }

    fn make_mint_account(
        program: [u8; 32],
        decimals: u8,
        data_len: usize,
        lamports: u64,
        slot: u64,
    ) -> StoredAccount {
        let mut data = vec![0u8; data_len];
        if data_len >= 45 {
            data[44] = decimals;
        }
        if data_len >= 46 {
            data[45] = 1; // is_initialized
        }
        StoredAccount {
            slot,
            lamports,
            owner: program,
            executable: false,
            rent_epoch: 0,
            sure: true,
            stale: false,
            data,
        }
    }

    #[test]
    fn hot_account_cache_miss_populate_hit_and_write_through() {
        let dir = tempdir().unwrap();
        let db = StateDb::open(dir.path(), 64).unwrap();

        let key = [0x42u8; 32];
        let missing_key = [0x99u8; 32];

        // 1. Cold cache miss for both existing and absent keys.
        assert_eq!(db.get_account_hot_cached(&key), None);
        assert_eq!(db.get_account_hot_cached(&missing_key), None);

        // 2. Reading a missing key populates cached absence (`Some(None)`).
        assert_eq!(db.get_account(&missing_key).unwrap(), None);
        assert_eq!(db.get_account_hot_cached(&missing_key), Some(None));

        // 3. Creating that key via live write-through immediately updates HotAccountCache in-place.
        let v1 = StoredAccount {
            slot: 100,
            lamports: 5_000_000,
            owner: SYSTEM_PROGRAM_ID,
            executable: false,
            rent_epoch: 0,
            sure: true,
            stale: false,
            data: vec![1, 2, 3],
        };
        db.put_account(&missing_key, &v1).unwrap();
        assert_eq!(db.get_account_hot_cached(&missing_key), Some(Some(v1.clone())));
        assert_eq!(db.get_account(&missing_key).unwrap(), Some(v1.clone()));

        // 4. Write, hit, then update via put_account -> write-through keeps account hot with v2.
        db.put_account(&key, &v1).unwrap();
        assert_eq!(db.get_account_hot_cached(&key), Some(Some(v1.clone())));
        assert_eq!(db.get_account(&key).unwrap(), Some(v1.clone()));

        let mut v2 = v1.clone();
        v2.slot = 105;
        v2.lamports = 9_000_000;
        db.put_account(&key, &v2).unwrap();
        assert_eq!(db.get_account_hot_cached(&key), Some(Some(v2.clone())));
        assert_eq!(db.get_account(&key).unwrap(), Some(v2.clone()));

        // 5. Monotonic bulk_put with older slot skips write and must NOT clobber cached newer entry.
        let mut stale_old = v1.clone();
        stale_old.slot = 50;
        let (written, _) = db.bulk_put_snapshot_batch(&[(key, stale_old)]).unwrap();
        assert_eq!(written, 0);
        assert_eq!(db.get_account_hot_cached(&key), Some(Some(v2.clone())));

        // 6. Account close / delete (lamports = 0) writes through closed state immediately.
        let closed = StoredAccount {
            slot: 110,
            lamports: 0,
            owner: SYSTEM_PROGRAM_ID,
            executable: false,
            rent_epoch: 0,
            sure: true,
            stale: false,
            data: Vec::new(),
        };
        db.put_account(&key, &closed).unwrap();
        assert_eq!(db.get_account_hot_cached(&key), Some(Some(closed.clone())));
        assert_eq!(db.get_account(&key).unwrap(), Some(closed));

        // 7. mark_stale_if_older updates cached entry in-place so stale=true is immediately hot.
        db.mark_stale_if_older(&missing_key, 101).unwrap();
        let hot_after_stale = db.get_account_hot_cached(&missing_key).unwrap().unwrap();
        assert!(hot_after_stale.stale);
        let refreshed = db.get_account(&missing_key).unwrap().unwrap();
        assert_eq!(hot_after_stale, refreshed);

        // 8. reconcile_dirty_since synchronously invalidates reconciled accounts.
        let dirty_key = [0x7Au8; 32];
        db.put_account(&dirty_key, &v1).unwrap();
        assert_eq!(db.get_account_hot_cached(&dirty_key), Some(Some(v1)));
        db.record_dirty_slot(120, &[dirty_key]).unwrap();
        assert_eq!(db.reconcile_dirty_since(100).unwrap(), 1);
        assert_eq!(db.get_account_hot_cached(&dirty_key), None);
        assert!(db.get_account(&dirty_key).unwrap().unwrap().stale);
    }

    #[test]
    fn mint_decimals_cache_hit_miss_byte44_and_invalidation() {
        let dir = tempdir().unwrap();
        let db = StateDb::open(dir.path(), 64).unwrap();

        assert!(db.get_mint_decimals_batch(&[]).unwrap().is_empty());

        let mint_usdc = [0x10u8; 32];
        let mint_t22 = [0x20u8; 32];
        let mint_min45 = [0x30u8; 32];
        let mint_short = [0x40u8; 32];
        let mint_closed = [0x50u8; 32];
        let mint_absent = [0x60u8; 32];

        db.put_accounts_batch(&[
            (mint_usdc, make_mint_account(SPL_TOKEN_PROGRAM_ID, 6, 82, 1_461_600, 100)),
            (mint_t22, make_mint_account(TOKEN_2022_PROGRAM_ID, 9, 170, 2_000_000, 100)),
            (mint_min45, make_mint_account(SPL_TOKEN_PROGRAM_ID, 2, 45, 1_000_000, 100)),
            (mint_short, make_mint_account(SPL_TOKEN_PROGRAM_ID, 8, 44, 1_000_000, 100)),
            (mint_closed, make_mint_account(SPL_TOKEN_PROGRAM_ID, 6, 82, 0, 100)),
        ])
        .unwrap();

        // Cold MintDecimalsCache before first query.
        assert_eq!(db.mint_decimals.get_cached(&mint_usdc), None);
        assert_eq!(db.mint_decimals.get_cached(&mint_t22), None);

        // First fetch: miss -> parallel multi_get_accounts -> byte-44 extraction -> populate cache.
        let query = [
            mint_usdc,
            mint_t22,
            mint_min45,
            mint_usdc, // duplicate
            mint_short,
            mint_closed,
            mint_absent,
        ];
        let map = db.get_mint_decimals_batch(&query).unwrap();
        assert_eq!(map.len(), 3);
        assert_eq!(map.get(&mint_usdc), Some(&6));
        assert_eq!(map.get(&mint_t22), Some(&9));
        assert_eq!(map.get(&mint_min45), Some(&2));
        assert!(!map.contains_key(&mint_short));
        assert!(!map.contains_key(&mint_closed));
        assert!(!map.contains_key(&mint_absent));

        // Cache is now warm for valid mints.
        assert_eq!(db.mint_decimals.get_cached(&mint_usdc), Some(6));
        assert_eq!(db.mint_decimals.get_cached(&mint_t22), Some(9));
        assert_eq!(db.mint_decimals.get_cached(&mint_min45), Some(2));
        assert_eq!(db.mint_decimals.get_cached(&mint_short), None);

        // Second fetch serves hits from MintDecimalsCache cleanly.
        let hit_map = db.get_mint_decimals_batch(&[mint_usdc, mint_t22]).unwrap();
        assert_eq!(hit_map.get(&mint_usdc), Some(&6));
        assert_eq!(hit_map.get(&mint_t22), Some(&9));

        // Updating a mint synchronously invalidates MintDecimalsCache and writes through HotAccountCache.
        let updated_usdc = make_mint_account(SPL_TOKEN_PROGRAM_ID, 8, 82, 1_461_600, 105);
        db.put_account(&mint_usdc, &updated_usdc).unwrap();
        assert_eq!(db.mint_decimals.get_cached(&mint_usdc), None);
        assert_eq!(
            db.get_account_hot_cached(&mint_usdc),
            Some(Some(updated_usdc))
        );
        // Unrelated mint remains cached.
        assert_eq!(db.mint_decimals.get_cached(&mint_t22), Some(9));

        let refreshed = db.get_mint_decimals_batch(&[mint_usdc, mint_t22]).unwrap();
        assert_eq!(refreshed.get(&mint_usdc), Some(&8));
        assert_eq!(refreshed.get(&mint_t22), Some(&9));
        assert_eq!(db.mint_decimals.get_cached(&mint_usdc), Some(8));

        // Closing a mint invalidates MintDecimalsCache and stops returning decimals.
        db.put_account(
            &mint_usdc,
            &make_mint_account(SPL_TOKEN_PROGRAM_ID, 8, 0, 0, 110),
        )
        .unwrap();
        assert_eq!(db.mint_decimals.get_cached(&mint_usdc), None);
        assert!(!db
            .get_mint_decimals_batch(&[mint_usdc])
            .unwrap()
            .contains_key(&mint_usdc));
    }

    #[test]
    fn multi_get_accounts_parallel_ordering_hits_misses_duplicates_and_absent() {
        let dir = tempdir().unwrap();
        let db = StateDb::open(dir.path(), 64).unwrap();

        const PRESENT_COUNT: usize = 80;
        let mk_key = |idx: usize| -> [u8; 32] {
            let mut k = [0u8; 32];
            // Spread keys across shards and non-trivial byte patterns.
            k[0] = ((idx * 37 + 11) & 0xff) as u8;
            k[7] = ((idx * 73 + 5) & 0xff) as u8;
            k[15] = (idx & 0xff) as u8;
            k[31] = ((idx >> 8) ^ (idx * 13)) as u8;
            k
        };
        let mk_acct = |idx: usize| -> StoredAccount {
            StoredAccount {
                slot: 1_000 + idx as u64,
                lamports: 10_000 + (idx as u64) * 100,
                owner: SYSTEM_PROGRAM_ID,
                executable: false,
                rent_epoch: 0,
                sure: true,
                stale: false,
                data: vec![(idx & 0xff) as u8; (idx % 19) + 1],
            }
        };

        let mut expected_by_key: HashMap<[u8; 32], StoredAccount> =
            HashMap::with_capacity(PRESENT_COUNT);
        let mut batch_items = Vec::with_capacity(PRESENT_COUNT);
        for i in 0..PRESENT_COUNT {
            let k = mk_key(i);
            let a = mk_acct(i);
            expected_by_key.insert(k, a.clone());
            batch_items.push((k, a));
        }
        db.put_accounts_batch(&batch_items).unwrap();

        // Warm 12 present keys and 3 absent keys into HotAccountCache before parallel multi_get.
        for i in 0..12 {
            let k = mk_key(i);
            assert_eq!(db.get_account(&k).unwrap(), expected_by_key.get(&k).cloned());
        }
        let absent_keys: Vec<[u8; 32]> = (0..12).map(|j| mk_key(500 + j)).collect();
        for k in &absent_keys[0..3] {
            assert_eq!(db.get_account(k).unwrap(), None);
            assert_eq!(db.get_account_hot_cached(k), Some(None));
        }

        // Assemble >100-key scrambled query with hits, misses (>64 unique misses -> parallel Rayon path),
        // duplicate hits, duplicate misses, cached absences, and uncached absences.
        let mut query: Vec<[u8; 32]> = Vec::new();
        for i in (0..PRESENT_COUNT).rev() {
            query.push(mk_key(i));
        }
        // Interleave absent keys and duplicate hits/misses.
        query.push(absent_keys[0]); // cached absent
        query.push(mk_key(5));      // duplicate cached hit
        query.push(mk_key(42));     // duplicate uncached miss
        query.push(absent_keys[7]); // uncached absent
        query.push(absent_keys[7]); // duplicate uncached absent
        for k in &absent_keys {
            query.push(*k);
        }
        query.push(mk_key(79)); // duplicate miss
        query.push(mk_key(0));  // duplicate hit

        let got = db.multi_get_accounts(&query).unwrap();
        assert_eq!(got.len(), query.len());
        for (pos, (k, acct)) in query.iter().zip(got.iter()).enumerate() {
            assert_eq!(
                acct.as_ref(),
                expected_by_key.get(k),
                "ordering/value mismatch at position {pos}"
            );
        }

        // Every queried key (present and absent) should now be populated in HotAccountCache.
        for k in &query {
            assert_eq!(
                db.get_account_hot_cached(k),
                Some(expected_by_key.get(k).cloned())
            );
        }

        // get_accounts_batch delegates to multi_get_accounts and returns identical results from cache.
        let got_alias = db.get_accounts_batch(&query).unwrap();
        assert_eq!(got_alias, got);
    }

    #[test]
    fn hot_account_cache_arc_hot_all_and_incremental_fifo_eviction() {
        let dir = tempdir().unwrap();
        let db = StateDb::open(dir.path(), 64).unwrap();

        let k1 = [0x11u8; 32];
        let k2 = [0x22u8; 32];
        let k3 = [0x33u8; 32];
        let mk_sol = |lamports: u64, slot: u64| StoredAccount {
            slot,
            lamports,
            owner: SYSTEM_PROGRAM_ID,
            executable: false,
            rent_epoch: 0,
            sure: true,
            stale: false,
            data: vec![7u8; 32],
        };

        // Seed via bulk_put_snapshot_batch so keys start cold in HotAccountCache (bulk imports never evict/pollute RAM).
        db.bulk_put_snapshot_batch(&[(k1, mk_sol(100, 10)), (k2, mk_sol(200, 10))])
            .unwrap();

        // Cold: get_accounts_hot_all returns None when any key misses.
        assert!(db.get_account_hot_arc(&k1).is_none());
        assert!(db.get_accounts_hot_all(&[k1, k2]).is_none());

        // Populate k1 only -> partial hit still returns None for [k1, k2].
        let _ = db.get_account(&k1).unwrap();
        assert!(db.get_account_hot_arc(&k1).is_some());
        assert!(db.get_accounts_hot_all(&[k1, k2]).is_none());

        // multi_get_accounts_arc fills k2 and cached absence k3, sharing Arc for duplicate keys.
        let arcs = db.multi_get_accounts_arc(&[k1, k2, k3, k2]).unwrap();
        assert_eq!(arcs.len(), 4);
        assert_eq!(arcs[0].as_ref().unwrap().lamports, 100);
        assert_eq!(arcs[1].as_ref().unwrap().lamports, 200);
        assert!(arcs[2].is_none());
        assert!(Arc::ptr_eq(arcs[1].as_ref().unwrap(), arcs[3].as_ref().unwrap()));

        // Now 100% of [k1, k2, k3] hit HotAccountCache RAM via get_accounts_hot_all!
        let all_hot = db.get_accounts_hot_all(&[k1, k2, k3]).unwrap();
        assert_eq!(all_hot.len(), 3);
        assert!(Arc::ptr_eq(
            all_hot[1].as_ref().unwrap(),
            arcs[1].as_ref().unwrap()
        ));
        assert!(all_hot[2].is_none());
        assert!(db.get_accounts_hot_all(&[]).unwrap().is_empty());

        // Verify O(1) incremental FIFO eviction drops only oldest entries instead of bulk 50% retain.
        let small_cache = HotAccountCache::with_limits(4, 1024 * 1024);
        // Generate 6 keys guaranteed to land on the exact same shard (shard 0).
        let mut same_shard_keys: Vec<[u8; 32]> = Vec::new();
        for n in 0u32..50_000 {
            let mut k = [0u8; 32];
            k[0..4].copy_from_slice(&n.to_le_bytes());
            if cache_shard_index(&k, HOT_ACCOUNT_SHARD_MASK) == 0 {
                same_shard_keys.push(k);
                if same_shard_keys.len() == 6 {
                    break;
                }
            }
        }
        assert_eq!(same_shard_keys.len(), 6);

        for (i, &k) in same_shard_keys.iter().enumerate() {
            small_cache.insert_if_epoch_matches(k, Some(Arc::new(mk_sol(i as u64, 1))), 0);
        }
        // Capacity is 4 -> keys 0 & 1 evicted FIFO; keys 2, 3, 4, 5 MUST ALL remain hot!
        assert!(small_cache.get_cached(&same_shard_keys[0]).is_none());
        assert!(small_cache.get_cached(&same_shard_keys[1]).is_none());
        for k in &same_shard_keys[2..6] {
            assert!(small_cache.get_cached(k).is_some());
        }
    }

    #[test]
    fn get_mint_decimals_hot_serves_ram_hits_and_invalidates_cleanly() {
        let dir = tempdir().unwrap();
        let db = StateDb::open(dir.path(), 64).unwrap();

        let mint = [0x5Au8; 32];
        db.put_account(
            &mint,
            &make_mint_account(SPL_TOKEN_PROGRAM_ID, 6, 82, 1_500_000, 10),
        )
        .unwrap();

        assert_eq!(db.get_mint_decimals_hot(&mint), None);
        let map = db.get_mint_decimals_batch(&[mint]).unwrap();
        assert_eq!(map.get(&mint), Some(&6));
        assert_eq!(db.get_mint_decimals_hot(&mint), Some(6));

        db.put_account(
            &mint,
            &make_mint_account(SPL_TOKEN_PROGRAM_ID, 9, 82, 1_500_000, 11),
        )
        .unwrap();
        assert_eq!(db.get_mint_decimals_hot(&mint), None);
    }

    #[test]
    fn owner_token_index_cache_coherency_and_preencoded_base58() {
        let dir = tempdir().unwrap();
        let db = StateDb::open(dir.path(), 64).unwrap();

        let owner_a = [0xA1u8; 32];
        let owner_b = [0xB2u8; 32];
        let mint_1 = [0x11u8; 32];
        let mint_2 = [0x22u8; 32];
        let tok_1 = [0x31u8; 32];
        let tok_2 = [0x32u8; 32];
        let tok_3 = [0x33u8; 32];

        db.put_accounts_batch(&[
            (tok_1, make_token_account(SPL_TOKEN_PROGRAM_ID, mint_1, owner_a, 100, 10)),
            (tok_2, make_token_account(TOKEN_2022_PROGRAM_ID, mint_2, owner_a, 200, 10)),
        ])
        .unwrap();

        // Cold RAM miss before first cached lookup.
        assert!(db.get_owner_tokens_hot(&owner_a, None, None, 10).is_none());

        // Populate via get_owner_tokens_cached with a filter; FULL owner list is cached in RAM!
        let spl_only = db
            .get_owner_tokens_cached(&owner_a, Some(0), None, 10)
            .unwrap();
        assert_eq!(spl_only.len(), 1);
        assert_eq!(spl_only[0].token_account, tok_1);
        assert_eq!(spl_only[0].token_str(), crate::types::encode_pubkey(&tok_1));
        assert_eq!(spl_only[0].mint_str(), crate::types::encode_pubkey(&mint_1));

        // Subsequent RAM-only hot lookups with different filters/limits hit immediately!
        let all_hot = db.get_owner_tokens_hot(&owner_a, None, None, 10).unwrap();
        assert_eq!(all_hot.len(), 2);
        let t22_hot = db.get_owner_tokens_hot(&owner_a, Some(1), None, 10).unwrap();
        assert_eq!(t22_hot.len(), 1);
        assert_eq!(t22_hot[0].token_account, tok_2);
        let mint2_hot = db
            .get_owner_tokens_hot(&owner_a, None, Some(&mint_2), 10)
            .unwrap();
        assert_eq!(mint2_hot.len(), 1);
        assert_eq!(mint2_hot[0].token_account, tok_2);
        let limited = db.get_owner_tokens_hot(&owner_a, None, None, 1).unwrap();
        assert_eq!(limited.len(), 1);

        // CRITICAL COHERENCY #1: Ordinary balance transfer (owner unchanged) must NOT invalidate cache!
        db.put_account(
            &tok_1,
            &make_token_account(SPL_TOKEN_PROGRAM_ID, mint_1, owner_a, 999_999, 11),
        )
        .unwrap();
        assert!(
            db.get_owner_tokens_hot(&owner_a, None, None, 10).is_some(),
            "ordinary balance transfer must keep OwnerTokenIndexCache warm"
        );

        // CRITICAL COHERENCY #2: ATA creation (prev_owner == None -> Some(owner_a)) MUST invalidate!
        db.put_account(
            &tok_3,
            &make_token_account(SPL_TOKEN_PROGRAM_ID, mint_1, owner_a, 50, 12),
        )
        .unwrap();
        assert!(db.get_owner_tokens_hot(&owner_a, None, None, 10).is_none());
        let after_create = db.get_owner_tokens_cached(&owner_a, None, None, 10).unwrap();
        assert_eq!(after_create.len(), 3);

        // Warm owner_b (currently empty -> cached as empty vec).
        assert!(db.get_owner_tokens_cached(&owner_b, None, None, 10).unwrap().is_empty());
        assert!(db.get_owner_tokens_hot(&owner_b, None, None, 10).unwrap().is_empty());

        // CRITICAL COHERENCY #3: ATA reassignment (owner_a -> owner_b) MUST invalidate BOTH owners!
        db.put_account(
            &tok_3,
            &make_token_account(SPL_TOKEN_PROGRAM_ID, mint_1, owner_b, 50, 13),
        )
        .unwrap();
        assert!(db.get_owner_tokens_hot(&owner_a, None, None, 10).is_none());
        assert!(db.get_owner_tokens_hot(&owner_b, None, None, 10).is_none());
        assert_eq!(db.get_owner_tokens_cached(&owner_a, None, None, 10).unwrap().len(), 2);
        let b_tokens = db.get_owner_tokens_cached(&owner_b, None, None, 10).unwrap();
        assert_eq!(b_tokens.len(), 1);
        assert_eq!(b_tokens[0].token_account, tok_3);

        // CRITICAL COHERENCY #4: ATA close (lamports == 0) MUST invalidate old owner!
        let closed = StoredAccount {
            slot: 14,
            lamports: 0,
            owner: SYSTEM_PROGRAM_ID,
            executable: false,
            rent_epoch: 0,
            sure: true,
            stale: false,
            data: Vec::new(),
        };
        db.put_account(&tok_3, &closed).unwrap();
        assert!(db.get_owner_tokens_hot(&owner_b, None, None, 10).is_none());
        assert!(db.get_owner_tokens_cached(&owner_b, None, None, 10).unwrap().is_empty());
        // owner_a was unaffected by tok_3 close and stays warm!
        assert!(db.get_owner_tokens_hot(&owner_a, None, None, 10).is_some());
    }

    #[test]
    fn split_block_and_account_write_locks_allow_concurrent_writes() {
        let dir = tempdir().unwrap();
        let db = Arc::new(StateDb::open(dir.path(), 64).unwrap());

        let db_a = Arc::clone(&db);
        let db_b = Arc::clone(&db);

        let t_accts = std::thread::spawn(move || {
            for i in 0u64..40 {
                let mut k = [0u8; 32];
                k[0..8].copy_from_slice(&i.to_le_bytes());
                db_a.put_account(
                    &k,
                    &StoredAccount {
                        slot: 100 + i,
                        lamports: 1_000 + i,
                        owner: SYSTEM_PROGRAM_ID,
                        executable: false,
                        rent_epoch: 0,
                        sure: true,
                        stale: false,
                        data: Vec::new(),
                    },
                )
                .unwrap();
            }
        });

        let t_blocks = std::thread::spawn(move || {
            for slot in 100u64..140 {
                let blk = StoredBlock {
                    slot,
                    blockhash: format!("bh-{slot}"),
                    parent_slot: slot - 1,
                    block_time: 1_750_000_000 + slot as i64,
                    tx_count: 0,
                    signatures: Vec::new(),
                };
                db_b.put_block_and_txs(&blk, &[]).unwrap();
            }
        });

        t_accts.join().unwrap();
        t_blocks.join().unwrap();

        assert_eq!(db.indexed_slot(), 139);
        assert_eq!(db.stats(SnapshotProgress::default()).accounts_count, 40);
        assert_eq!(db.stats(SnapshotProgress::default()).blocks_count, 40);
    }

    #[test]
    fn mega_whale_owner_tokens_partial_cache_warm_hits_mint_fallback_and_invalidation() {
        let dir = tempdir().unwrap();
        let db = StateDb::open(dir.path(), 64).unwrap();

        let whale = [0xEEu8; 32];
        let common_mint = [0x11u8; 32];
        let rare_mint = [0x99u8; 32];

        // Create 4,250 token accounts (> OWNER_TOKEN_MAX_ENTRIES_PER_OWNER = 4,096):
        // - Indices 0..4,150: SPL Token (program = 0)
        // - Indices 4,150..4,250: Token-2022 (program = 1)
        // - Index 4,200 (strictly past 4,096!) holds `rare_mint`.
        const TOTAL_ACCOUNTS: usize = 4_250;
        let mut batch = Vec::with_capacity(TOTAL_ACCOUNTS);
        let mut rare_tok_key = [0u8; 32];
        let mut first_tok_key = [0u8; 32];

        for i in 0..TOTAL_ACCOUNTS {
            // Big-endian index in bytes 0..4 guarantees deterministic lexicographical order in RocksDB.
            let mut tok = [0u8; 32];
            tok[0..4].copy_from_slice(&(i as u32).to_be_bytes());
            tok[31] = 0x5A;
            if i == 0 {
                first_tok_key = tok;
            }
            let program = if i < 4_150 {
                SPL_TOKEN_PROGRAM_ID
            } else {
                TOKEN_2022_PROGRAM_ID
            };
            let mint = if i == 4_200 {
                rare_tok_key = tok;
                rare_mint
            } else {
                common_mint
            };
            batch.push((tok, make_token_account(program, mint, whale, 100 + i as u64, 500)));
        }
        let (accts_w, toks_w) = db.bulk_put_snapshot_batch(&batch).unwrap();
        assert_eq!(accts_w, TOTAL_ACCOUNTS as u64);
        assert_eq!(toks_w, TOTAL_ACCOUNTS as u64);

        // Cold before first lookup.
        assert_eq!(db.owner_token_rocksdb_scans.load(Ordering::Relaxed), 0);
        assert!(db.get_owner_tokens_hot(&whale, None, None, 500).is_none());

        // 1. Cold call (no mint filter, limit = 500) scans RocksDB once and caches `complete = false` partial list.
        let cold_500 = db.get_owner_tokens_cached(&whale, None, None, 500).unwrap();
        assert_eq!(cold_500.len(), 500);
        assert_eq!(db.owner_token_rocksdb_scans.load(Ordering::Relaxed), 1);

        let cached_meta = db.owner_tokens_cache.get_cached(&whale).expect("mega-whale must be cached");
        assert!(!cached_meta.complete, "mega-whale > 4,096 must be marked complete = false");
        assert_eq!(cached_meta.all_prefix_len, 512);
        assert_eq!(cached_meta.spl_count, 512);
        assert!(!cached_meta.spl_complete);

        // Verify byte-for-byte order & Base58 fidelity against direct RocksDB scan.
        let direct_500 = db.get_owner_tokens(&whale, None, None, 500).unwrap();
        assert_eq!(cold_500.len(), direct_500.len());
        for (c, d) in cold_500.iter().zip(direct_500.iter()) {
            assert_eq!(c.token_account, d.token_account);
            assert_eq!(c.mint, d.mint);
            assert_eq!(c.program, d.program);
            assert_eq!(c.token_str(), crate::types::encode_pubkey(&d.token_account));
            assert_eq!(c.mint_str(), crate::types::encode_pubkey(&d.mint));
        }

        // 2. Warm hits (both `get_owner_tokens_hot` and `get_owner_tokens_cached`) execute ZERO extra RocksDB scans!
        let warm_hot_all = db
            .get_owner_tokens_hot(&whale, None, None, 500)
            .expect("warm mega-whale must hit synchronous RAM path");
        assert_eq!(warm_hot_all, cold_500);

        let warm_cached_all = db.get_owner_tokens_cached(&whale, None, None, 500).unwrap();
        assert_eq!(warm_cached_all, cold_500);

        let warm_hot_spl = db
            .get_owner_tokens_hot(&whale, Some(TOKEN_PROGRAM_TAG_SPL), None, 500)
            .expect("warm mega-whale SPL filter must hit RAM");
        assert_eq!(warm_hot_spl, cold_500);
        assert_eq!(
            db.owner_token_rocksdb_scans.load(Ordering::Relaxed),
            1,
            "warm mega-whale lookups must incur 0 extra RocksDB scans"
        );

        // 3. `mint_filter` on `complete = false` MUST bypass partial cache and fall back accurately to RocksDB!
        //    Using `limit = 1` stops right at index 4,200 (after 51 Token-2022 accounts, before EOF),
        //    verifying both accurate mint fallback and partial T22 retention (`t22_count = 51, t22_complete = false`).
        assert!(db
            .get_owner_tokens_hot(&whale, None, Some(&rare_mint), 1)
            .is_none());
        let rare_res = db
            .get_owner_tokens_cached(&whale, None, Some(&rare_mint), 1)
            .unwrap();
        assert_eq!(rare_res.len(), 1);
        assert_eq!(rare_res[0].token_account, rare_tok_key);
        assert_eq!(rare_res[0].mint, rare_mint);
        assert_eq!(rare_res[0].program, TOKEN_PROGRAM_TAG_2022);
        assert_eq!(db.owner_token_rocksdb_scans.load(Ordering::Relaxed), 2);

        // Subsequent non-mint-filtered query STILL hits RAM with 0 extra scans!
        assert_eq!(
            db.get_owner_tokens_cached(&whale, None, None, 500).unwrap(),
            cold_500
        );
        assert_eq!(db.owner_token_rocksdb_scans.load(Ordering::Relaxed), 2);

        // 4. Requesting `limit = 600` (> cached 512) falls back once, returns exact 600 entries, and
        //    joins with the existing partial entry (upgrading all/SPL to 600 while preserving the 51 T22 entries!).
        assert!(db.get_owner_tokens_hot(&whale, None, None, 600).is_none());
        let res_600 = db.get_owner_tokens_cached(&whale, None, None, 600).unwrap();
        assert_eq!(res_600.len(), 600);
        assert_eq!(db.owner_token_rocksdb_scans.load(Ordering::Relaxed), 3);
        let direct_600 = db.get_owner_tokens(&whale, None, None, 600).unwrap();
        assert_eq!(res_600[599].token_account, direct_600[599].token_account);

        // Second `limit = 600` call AND `T22 limit = 50` both hit the merged RAM cache with 0 extra scans!
        assert_eq!(
            db.get_owner_tokens_hot(&whale, None, None, 600).unwrap(),
            res_600
        );
        assert_eq!(
            db.get_owner_tokens_hot(&whale, Some(TOKEN_PROGRAM_TAG_2022), None, 50)
                .unwrap()
                .len(),
            50
        );
        assert_eq!(db.owner_token_rocksdb_scans.load(Ordering::Relaxed), 3);

        // 5. Requesting Token-2022 `limit = 500` (> cached 51, incomplete) falls back once, exhausts all 100 T22
        //    accounts (`t22_complete = true`), merges without losing the 600 SPL prefix, and serves future T22 from RAM!
        assert!(db
            .get_owner_tokens_hot(&whale, Some(TOKEN_PROGRAM_TAG_2022), None, 500)
            .is_none());
        let t22_res = db
            .get_owner_tokens_cached(&whale, Some(TOKEN_PROGRAM_TAG_2022), None, 500)
            .unwrap();
        assert_eq!(t22_res.len(), 100);
        assert_eq!(db.owner_token_rocksdb_scans.load(Ordering::Relaxed), 4);

        // Now BOTH Token-2022 AND All-program (limit 600) AND SPL (limit 600) hit RAM with 0 scans!
        assert_eq!(
            db.get_owner_tokens_hot(&whale, Some(TOKEN_PROGRAM_TAG_2022), None, 500)
                .unwrap(),
            t22_res
        );
        assert_eq!(
            db.get_owner_tokens_hot(&whale, None, None, 600).unwrap(),
            res_600
        );
        assert_eq!(
            db.get_owner_tokens_hot(&whale, Some(TOKEN_PROGRAM_TAG_SPL), None, 600)
                .unwrap(),
            res_600
        );
        assert_eq!(db.owner_token_rocksdb_scans.load(Ordering::Relaxed), 4);

        // 6. Ordinary balance transfer keeps mega-whale cache warm; closing a token account invalidates it!
        db.put_account(
            &first_tok_key,
            &make_token_account(SPL_TOKEN_PROGRAM_ID, common_mint, whale, 999_999, 501),
        )
        .unwrap();
        assert!(db.get_owner_tokens_hot(&whale, None, None, 500).is_some());

        let closed = StoredAccount {
            slot: 502,
            lamports: 0,
            owner: SYSTEM_PROGRAM_ID,
            executable: false,
            rent_epoch: 0,
            sure: true,
            stale: false,
            data: Vec::new(),
        };
        db.put_account(&first_tok_key, &closed).unwrap();
        assert!(
            db.get_owner_tokens_hot(&whale, None, None, 500).is_none(),
            "closing a token account must invalidate mega-whale cache entry"
        );
    }

    #[test]
    fn write_through_hot_account_cache_live_vs_bulk_and_mark_stale() {
        let dir = tempdir().unwrap();
        let db = StateDb::open(dir.path(), 64).unwrap();

        let mk_acct = |slot: u64, lamports: u64, data_len: usize| StoredAccount {
            slot,
            lamports,
            owner: SYSTEM_PROGRAM_ID,
            executable: false,
            rent_epoch: 0,
            sure: true,
            stale: false,
            data: vec![0xAB; data_len],
        };

        let live_k1 = [0x01u8; 32];
        let live_k2 = [0x02u8; 32];
        let bulk_cold = [0x03u8; 32];
        let bulk_hot = [0x04u8; 32];
        let giant_key = [0x05u8; 32];
        let absent_key = [0x06u8; 32];

        // 1. Live block commit (`put_accounts_batch`) writes through to HotAccountCache immediately.
        let a1 = mk_acct(100, 1_000_000, 32);
        let a2 = mk_acct(100, 2_000_000, 64);
        db.put_accounts_batch(&[(live_k1, a1.clone()), (live_k2, a2.clone())])
            .unwrap();
        assert_eq!(db.get_account_hot_cached(&live_k1), Some(Some(a1)));
        assert_eq!(db.get_account_hot_cached(&live_k2), Some(Some(a2.clone())));

        // Subsequent 400ms block update keeps mutated accounts RAM-hot with new lamports/slot.
        let a1_v2 = mk_acct(101, 1_500_000, 32);
        db.put_accounts_batch(&[(live_k1, a1_v2.clone())]).unwrap();
        assert_eq!(db.get_account_hot_cached(&live_k1), Some(Some(a1_v2.clone())));

        // 2. Bulk snapshot batch does NOT pollute HotAccountCache with cold keys,
        //    but DOES update already-hot keys in-place when overwritten by a newer slot.
        let hot_v1 = mk_acct(90, 500, 16);
        db.put_account(&bulk_hot, &hot_v1).unwrap();
        assert_eq!(db.get_account_hot_cached(&bulk_hot), Some(Some(hot_v1)));

        let cold_v1 = mk_acct(95, 777, 16);
        let hot_v2 = mk_acct(95, 888, 16);
        db.bulk_put_snapshot_batch(&[(bulk_cold, cold_v1.clone()), (bulk_hot, hot_v2.clone())])
            .unwrap();
        assert_eq!(
            db.get_account_hot_cached(&bulk_cold),
            None,
            "bulk snapshot import must not evict/pollute HotAccountCache with cold keys"
        );
        assert_eq!(
            db.get_account_hot_cached(&bulk_hot),
            Some(Some(hot_v2)),
            "already-hot key updated by bulk batch must stay hot with latest state"
        );

        // 3. Giant account (> HOT_ACCOUNT_MAX_ENTRY_DATA_BYTES = 256 KiB) skips HotAccountCache
        //    and evicts any smaller prior cached entry so stale data is never served.
        let small_prev = mk_acct(100, 100, 16);
        db.put_account(&giant_key, &small_prev).unwrap();
        assert_eq!(db.get_account_hot_cached(&giant_key), Some(Some(small_prev)));
        let giant = mk_acct(101, 999, HOT_ACCOUNT_MAX_ENTRY_DATA_BYTES + 1024);
        db.put_account(&giant_key, &giant).unwrap();
        assert_eq!(db.get_account_hot_cached(&giant_key), None);
        assert_eq!(db.get_account(&giant_key).unwrap().unwrap().lamports, 999);

        // 4. `mark_stale_batch_if_older` probes HotAccountCache first (live_k1, live_k2),
        //    falls back to `multi_get_accounts_arc` for cold keys (bulk_cold, absent_key), ignores newer
        //    keys (live_k1), writes a `stale=true, sure=false` marker row for absent_key, and writes
        //    through `stale = true, sure = false` in-place into HotAccountCache!
        // live_k1 is slot 101 (NOT older than 101); live_k2 is slot 100 (< 101); bulk_cold is slot 95 (< 101); absent_key is missing.
        let marked = db
            .mark_stale_batch_if_older(&[live_k1, live_k2, bulk_cold, absent_key, live_k2], 101)
            .unwrap();
        assert_eq!(marked, 3);

        // live_k1 stays fresh & hot.
        assert!(!db.get_account_hot_cached(&live_k1).unwrap().unwrap().stale);
        // live_k2 & bulk_cold are both immediately RAM-hot with `stale = true, sure = false` and preserved lamports!
        let k2_hot = db.get_account_hot_cached(&live_k2).unwrap().unwrap();
        assert!(k2_hot.stale);
        assert!(!k2_hot.sure);
        assert_eq!(k2_hot.slot, 101);
        assert_eq!(k2_hot.lamports, a2.lamports);
        let cold_hot = db.get_account_hot_cached(&bulk_cold).unwrap().unwrap();
        assert!(cold_hot.stale);
        assert!(!cold_hot.sure);
        assert_eq!(cold_hot.slot, 101);
        assert_eq!(cold_hot.lamports, cold_v1.lamports);
        // absent_key received a `stale = true, sure = false` marker row so RPC never falsely returns 0 SOL!
        let absent_hot = db.get_account_hot_cached(&absent_key).unwrap().unwrap();
        assert!(absent_hot.stale);
        assert!(!absent_hot.sure);
        assert_eq!(absent_hot.slot, 101);
        assert_eq!(absent_hot.lamports, 0);
        // Calling again at the same slot marks 0 (already stale & sure=false at slot 101).
        assert_eq!(
            db.mark_stale_batch_if_older(&[live_k1, live_k2, bulk_cold, absent_key], 101)
                .unwrap(),
            0
        );
    }

    #[test]
    fn get_account_balance_fast_matches_get_account_and_bincode_layout() {
        let dir = tempdir().unwrap();

        let cases: Vec<([u8; 32], StoredAccount)> = vec![
            (
                [0x11u8; 32],
                StoredAccount {
                    slot: 0,
                    lamports: 0,
                    owner: SYSTEM_PROGRAM_ID,
                    executable: false,
                    rent_epoch: 0,
                    sure: false,
                    stale: false,
                    data: Vec::new(),
                },
            ),
            (
                [0x22u8; 32],
                StoredAccount {
                    slot: 315_999_123,
                    lamports: 42_000_000_000,
                    owner: SPL_TOKEN_PROGRAM_ID,
                    executable: false,
                    rent_epoch: 612,
                    sure: true,
                    stale: false,
                    data: vec![0x7E; 165],
                },
            ),
            (
                [0x33u8; 32],
                StoredAccount {
                    slot: u64::MAX - 7,
                    lamports: u64::MAX - 1,
                    owner: TOKEN_2022_PROGRAM_ID,
                    executable: true,
                    rent_epoch: u64::MAX,
                    sure: false,
                    stale: true,
                    data: vec![0xCD; 512],
                },
            ),
            (
                // Oversized account (> 256 KiB) always exercises zero-allocation RocksDB `get_pinned_cf` header slice!
                [0x44u8; 32],
                StoredAccount {
                    slot: 400_123_456,
                    lamports: 9_876_543_210,
                    owner: VOTE_PROGRAM_ID,
                    executable: true,
                    rent_epoch: 999,
                    sure: true,
                    stale: true,
                    data: vec![0xEF; HOT_ACCOUNT_MAX_ENTRY_DATA_BYTES + 4096],
                },
            ),
        ];

        // Prove exact bincode header layout matches `decode_account_balance_header` for every case.
        for (_, acct) in &cases {
            let encoded = bincode::serialize(acct).unwrap();
            assert_eq!(encoded.len(), STORED_ACCOUNT_HEADER_BYTES + acct.data.len());
            let fast = decode_account_balance_header(&encoded).unwrap();
            assert_eq!(fast, (acct.lamports, acct.slot, acct.sure, acct.stale));
        }

        // Reject malformed/truncated/corrupted buffers cleanly.
        assert!(decode_account_balance_header(&[0u8; 66]).is_err());
        let mut bad_bool = bincode::serialize(&cases[0].1).unwrap();
        bad_bool[57] = 2; // invalid bool tag for `sure`
        assert!(decode_account_balance_header(&bad_bool).is_err());
        let mut bad_len = bincode::serialize(&cases[0].1).unwrap();
        bad_len.push(0xAA); // trailing extra byte violating `data_len`
        assert!(decode_account_balance_header(&bad_len).is_err());

        {
            let db = StateDb::open(dir.path(), 64).unwrap();
            db.put_accounts_batch(&cases).unwrap();
        }

        // Reopen with completely cold `HotAccountCache` to verify BOTH cold `get_pinned_cf` and warm paths.
        let db = StateDb::open(dir.path(), 64).unwrap();
        let absent = [0xFFu8; 32];
        assert_eq!(db.get_account_balance_fast(&absent).unwrap(), None);
        // Absence is now cached in HotAccountCache.
        assert_eq!(db.get_account_hot_cached(&absent), Some(None));
        assert_eq!(db.get_account_balance_fast(&absent).unwrap(), None);

        for (key, expected) in &cases {
            assert_eq!(db.get_account_hot_cached(key), None);
            // Cold path: zero-allocation `get_pinned_cf` header slice.
            let cold_fast = db.get_account_balance_fast(key).unwrap();
            let full = db.get_account(key).unwrap();
            assert_eq!(
                cold_fast,
                full.as_ref()
                    .map(|a| (a.lamports, a.slot, a.sure, a.stale))
            );
            assert_eq!(
                cold_fast,
                Some((expected.lamports, expected.slot, expected.sure, expected.stale))
            );

            // Warm path: serves directly from `HotAccountCache` (or `get_pinned_cf` for oversized account).
            let warm_fast = db.get_account_balance_fast(key).unwrap();
            assert_eq!(warm_fast, cold_fast);
        }

        // Creating the previously absent account via write-through updates `get_account_balance_fast` immediately.
        let created = StoredAccount {
            slot: 777,
            lamports: 123_456,
            owner: SYSTEM_PROGRAM_ID,
            executable: false,
            rent_epoch: 0,
            sure: true,
            stale: false,
            data: Vec::new(),
        };
        db.put_account(&absent, &created).unwrap();
        assert_eq!(
            db.get_account_balance_fast(&absent).unwrap(),
            Some((123_456, 777, true, false))
        );
    }

    #[test]
    fn silicon_tuning_pin_index_filter_and_hybrid_ribbon_roundtrip() {
        let dir = tempdir().unwrap();
        let tuning = DbSiliconTuning {
            pin_index_filter: true,
            direct_reads: false,
        };

        let owner = [0xAAu8; 32];
        let empty_owner = [0xBBu8; 32];
        let mint = [0xCCu8; 32];
        let tok = [0xDDu8; 32];

        {
            let db = StateDb::open_with_tuning(dir.path(), 64, tuning).unwrap();
            let acct = make_token_account(SPL_TOKEN_PROGRAM_ID, mint, owner, 555_000, 900);
            db.put_account(&tok, &acct).unwrap();
            db.set_snapshot_ready(900).unwrap();
        }

        // Reopen with pinned SST index+filter blocks and Ribbon filters across flushed SSTs.
        let db2 = StateDb::open_with_tuning(dir.path(), 64, tuning).unwrap();
        assert_eq!(
            db2.get_account_balance_fast(&tok).unwrap(),
            Some((2_039_280, 900, true, false))
        );
        let tokens = db2.get_owner_tokens_cached(&owner, None, None, 10).unwrap();
        assert_eq!(tokens.len(), 1);
        assert_eq!(tokens[0].token_account, tok);
        assert!(db2
            .get_owner_tokens_cached(&empty_owner, None, None, 10)
            .unwrap()
            .is_empty());
    }

    /// The accounts that fit, and where the list goes on.
    fn page_of(
        db: &StateDb,
        program: [u8; 32],
        data_size: Option<usize>,
        memcmp: &[(usize, Vec<u8>)],
        after: Option<Place>,
        rows: usize,
        looks: usize,
    ) -> (Vec<([u8; 32], Arc<StoredAccount>)>, Option<Place>) {
        let wanted = Wanted {
            program,
            data_size,
            memcmp: memcmp.to_vec(),
            ..Wanted::default()
        };
        let most = Most { rows, looks, ..Most::everything() };
        let page = db.picture_as_it_is().page(&wanted, after, &most).unwrap();
        (page.rows, page.next)
    }

    #[test]
    fn program_accounts_gpav2_and_mint_holders_index_maintain_and_backfill_cleanly() {
        let dir = tempdir().unwrap();
        let db = StateDb::open(dir.path(), 64).unwrap();
        let prog_a = [0x11u8; 32];
        let prog_b = [0x22u8; 32];
        let disc_pool: [u8; 8] = *b"PLASMAMM";
        let disc_other: [u8; 8] = *b"OTHERACT";

        let mut pool_data = vec![0u8; 216];
        pool_data[0..8].copy_from_slice(&disc_pool);
        pool_data[16..20].copy_from_slice(b"GOLD");
        let mut other_data = vec![0u8; 64];
        other_data[0..8].copy_from_slice(&disc_other);

        for i in 1u8..=4u8 {
            let mut pk = [0u8; 32];
            pk[0] = i;
            let acct = StoredAccount {
                slot: 100,
                lamports: 5_000_000,
                owner: prog_a,
                executable: false,
                rent_epoch: 0,
                sure: true,
                stale: false,
                data: if i == 4 {
                    other_data.clone()
                } else {
                    pool_data.clone()
                },
            };
            db.put_account(&pk, &acct).unwrap();
        }

        // Inline dataSize + disc8 + deep offset memcmp filtering + GPAv2 pagination (limit = 2).
        let filters = vec![(0usize, disc_pool.to_vec()), (16usize, b"GOLD".to_vec())];
        let (page1, cursor1) = page_of(&db, prog_a, Some(216), &filters, None, 2, usize::MAX);
        assert_eq!(page1.len(), 2);
        assert_eq!(page1[0].0[0], 1);
        assert_eq!(page1[1].0[0], 2);
        assert!(cursor1.is_some());

        let (page2, cursor2) = page_of(&db, prog_a, Some(216), &filters, cursor1, 2, usize::MAX);
        assert_eq!(page2.len(), 1);
        assert_eq!(page2[0].0[0], 3);
        assert!(cursor2.is_none());

        // Reassign account #2 to prog_b -> removed from prog_a index immediately.
        let mut pk2 = [0u8; 32];
        pk2[0] = 2;
        db.put_account(
            &pk2,
            &StoredAccount {
                slot: 101,
                lamports: 5_000_000,
                owner: prog_b,
                executable: false,
                rent_epoch: 0,
                sure: true,
                stale: false,
                data: pool_data.clone(),
            },
        )
        .unwrap();
        let (after_move, _) = page_of(&db, prog_a, Some(216), &filters, None, 10, usize::MAX);
        assert_eq!(after_move.len(), 2);
        assert_eq!(after_move[0].0[0], 1);
        assert_eq!(after_move[1].0[0], 3);

        // Mint top-holders descending sort + ghost cleanup on balance update.
        let mint = [0x99u8; 32];
        let owner = [0x88u8; 32];
        let ata1 = [0xA1u8; 32];
        let ata2 = [0xA2u8; 32];
        let ata3 = [0xA3u8; 32];
        db.put_account(&ata1, &make_token_account(SPL_TOKEN_PROGRAM_ID, mint, owner, 100, 100))
            .unwrap();
        db.put_account(&ata2, &make_token_account(SPL_TOKEN_PROGRAM_ID, mint, owner, 9_000, 100))
            .unwrap();
        db.put_account(&ata3, &make_token_account(SPL_TOKEN_PROGRAM_ID, mint, owner, 500, 100))
            .unwrap();

        let largest = || db.picture_as_it_is().largest(&mint, 20).unwrap();
        let top = largest();
        assert_eq!(top, vec![(ata2, 9_000), (ata3, 500), (ata1, 100)]);

        // Update ata2 balance down to 50 -> old 9_000 row removed, no ghost duplicate!
        db.put_account(&ata2, &make_token_account(SPL_TOKEN_PROGRAM_ID, mint, owner, 50, 102))
            .unwrap();
        let top2 = largest();
        assert_eq!(top2, vec![(ata3, 500), (ata1, 100), (ata2, 50)]);

        // Backfill scans cleanly and flips indexes_ready.
        let (p_cnt, h_cnt) = db.backfill_program_and_mint_indexes().unwrap();
        assert!(p_cnt >= 7);
        assert_eq!(h_cnt, 3);
        assert!(db.is_indexes_ready());
    }

    #[test]
    fn cf_proofs_rolling_window_prunes_and_persists_across_reopen() {
        use crate::proof::{FecSetProof, StoredBlockProof};

        assert_eq!(MAX_STORED_PROOF_SLOTS, 20_000);
        let dir = tempdir().unwrap();

        {
            let db = StateDb::open(dir.path(), 32).unwrap();
            for s in 1u64..=15u64 {
                let rec = StoredBlockProof {
                    slot: s,
                    parent_slot: s.saturating_sub(1),
                    made_ms: 1_750_000_000_000 + s * 400,
                    sig_count: s * 10,
                    leader: [0x11; 32],
                    block_id: [s as u8; 32],
                    bank_hash: [(s as u8).wrapping_add(1); 32],
                    last_blockhash: [(s as u8).wrapping_add(2); 32],
                    fec_sets: vec![FecSetProof {
                        fec_root: [s as u8; 32],
                        fec_seal: [0xAA; 64],
                    }],
                };
                db.put_block_proof_with_cap(&rec, 5).unwrap();
            }

            assert_eq!(db.latest_proof_slot(), 15);
            assert_eq!(db.proofs_count(), 5);
            // Slots 1..=10 must be auto-pruned; slots 11..=15 retained!
            for old in 1u64..=10u64 {
                assert!(db.get_block_proof(old).unwrap().is_none(), "slot {old} must be pruned");
            }
            for kept in 11u64..=15u64 {
                let rec = db.get_block_proof(kept).unwrap().expect("recent slot retained");
                assert_eq!(rec.slot, kept);
            }
            let latest = db.get_latest_block_proof().unwrap().unwrap();
            assert_eq!(latest.slot, 15);

            // Seed persists deterministically across calls.
            let seed1 = db.get_or_create_proof_signer_seed().unwrap();
            let seed2 = db.get_or_create_proof_signer_seed().unwrap();
            assert_eq!(seed1, seed2);
        }

        // Reopen from disk and verify counts + latest slot hydrate cleanly.
        let db2 = StateDb::open(dir.path(), 32).unwrap();
        assert_eq!(db2.latest_proof_slot(), 15);
        assert_eq!(db2.proofs_count(), 5);
        assert_eq!(db2.get_latest_block_proof().unwrap().unwrap().slot, 15);
    }

    #[test]
    fn proof_signer_seed_uses_csprng_v2_purges_legacy_and_supports_key_file() {
        // 1. Two fresh StateDbs at different paths produce DIFFERENT random seeds and NEVER match old path hash.
        let dir_a = tempdir().unwrap();
        let dir_b = tempdir().unwrap();

        let legacy_path_hash = |p: &Path| {
            crate::proof::sha256_multi(&[
                b"BLOOD_PROOF_ATTESTATION_KEY_V1",
                p.to_string_lossy().as_bytes(),
            ])
        };

        let seed_a = {
            let db_a = StateDb::open(dir_a.path(), 32).unwrap();
            let s1 = db_a
                .get_or_create_proof_signer_seed_with_key_file(None, None)
                .unwrap();
            let s2 = db_a
                .get_or_create_proof_signer_seed_with_key_file(None, None)
                .unwrap();
            assert_eq!(s1, s2, "V2 seed must remain stable within the same DB");
            assert_ne!(
                s1,
                legacy_path_hash(dir_a.path()),
                "V2 seed must NEVER equal legacy deterministic path-hash seed"
            );
            s1
        };

        // Reopen same DB -> V2 seed persists cleanly across restarts.
        {
            let db_a_reopen = StateDb::open(dir_a.path(), 32).unwrap();
            assert_eq!(
                db_a_reopen
                    .get_or_create_proof_signer_seed_with_key_file(None, None)
                    .unwrap(),
                seed_a
            );
        }

        let seed_b = {
            let db_b = StateDb::open(dir_b.path(), 32).unwrap();
            let s = db_b
                .get_or_create_proof_signer_seed_with_key_file(None, None)
                .unwrap();
            assert_ne!(s, legacy_path_hash(dir_b.path()));
            s
        };
        assert_ne!(seed_a, seed_b, "two fresh StateDbs must produce distinct CSPRNG seeds");

        // 2. Two fresh StateDbs created at the EXACT SAME path produce DIFFERENT random seeds!
        let same_path_root = tempdir().unwrap();
        let same_db_path = same_path_root.path().join("state-db");
        let seed_same_1 = {
            let db1 = StateDb::open(&same_db_path, 32).unwrap();
            db1.get_or_create_proof_signer_seed_with_key_file(None, None)
                .unwrap()
        };
        std::fs::remove_dir_all(&same_db_path).unwrap();
        let seed_same_2 = {
            let db2 = StateDb::open(&same_db_path, 32).unwrap();
            db2.get_or_create_proof_signer_seed_with_key_file(None, None)
                .unwrap()
        };
        assert_ne!(
            seed_same_1, seed_same_2,
            "two fresh StateDbs at the same path must produce different CSPRNG seeds"
        );
        assert_ne!(seed_same_1, legacy_path_hash(&same_db_path));
        assert_ne!(seed_same_2, legacy_path_hash(&same_db_path));

        // 3. First load of V2 permanently purges legacy `META_PROOF_SIGNER_SEED` from `CF_META`.
        let dir_legacy = tempdir().unwrap();
        let db_legacy = StateDb::open(dir_legacy.path(), 32).unwrap();
        let old_compromised = legacy_path_hash(dir_legacy.path());
        {
            let cf_meta = db_legacy.cf(CF_META).unwrap();
            db_legacy
                .db
                .put_cf(&cf_meta, META_PROOF_SIGNER_SEED, old_compromised)
                .unwrap();
            assert!(db_legacy
                .db
                .get_cf(&cf_meta, META_PROOF_SIGNER_SEED)
                .unwrap()
                .is_some());
        }
        let upgraded = db_legacy
            .get_or_create_proof_signer_seed_with_key_file(None, None)
            .unwrap();
        assert_ne!(upgraded, old_compromised);
        {
            let cf_meta = db_legacy.cf(CF_META).unwrap();
            assert!(
                db_legacy
                    .db
                    .get_cf(&cf_meta, META_PROOF_SIGNER_SEED)
                    .unwrap()
                    .is_none(),
                "legacy proof_signer_seed must be permanently deleted on V2 load"
            );
            assert_eq!(
                db_legacy
                    .db
                    .get_cf(&cf_meta, META_PROOF_SIGNER_SEED_V2)
                    .unwrap()
                    .as_deref(),
                Some(upgraded.as_slice())
            );
        }

        // 4. Key file loading supports 32 raw bytes and 64 hex chars (+ optional 0x/whitespace).
        let raw_key_path = dir_legacy.path().join("signer_raw.key");
        let expected_raw = [0x5Au8; 32];
        std::fs::write(&raw_key_path, expected_raw).unwrap();
        assert_eq!(
            db_legacy
                .get_or_create_proof_signer_seed_with_key_file(Some(&raw_key_path), None)
                .unwrap(),
            expected_raw
        );

        let hex_key_path = dir_legacy.path().join("signer_hex.key");
        let expected_hex: [u8; 32] = std::array::from_fn(|i| (i as u8).wrapping_mul(7).wrapping_add(3));
        std::fs::write(
            &hex_key_path,
            format!("  0x{}\n", crate::proof::encode_hex(&expected_hex)),
        )
        .unwrap();
        assert_eq!(
            db_legacy
                .get_or_create_proof_signer_seed_with_key_file(None, Some(&hex_key_path))
                .unwrap(),
            expected_hex
        );

        // Invalid explicit key file fails loudly instead of silently falling back.
        let bad_key_path = dir_legacy.path().join("bad.key");
        std::fs::write(&bad_key_path, b"not-a-valid-key").unwrap();
        assert!(db_legacy
            .get_or_create_proof_signer_seed_with_key_file(Some(&bad_key_path), None)
            .is_err());
    }

    #[test]
    fn stored_tx_legacy_v1_compat_and_update_tx_verified_status() {
        let dir = tempdir().unwrap();
        let db = StateDb::open(dir.path(), 32).unwrap();

        let signer = [0x11u8; 32];
        let dest = [0x22u8; 32];
        let sig = [0xABu8; 64];

        let tx = StoredTx {
            signature: sig,
            slot: 900,
            tx_index: 3,
            block_time: 1_760_000_900,
            fee: 5_000,
            err: None,
            signers: vec![signer],
            writable: vec![signer, dest],
            programs: vec![SYSTEM_PROGRAM_ID],
            raw: vec![9, 8, 7],
            exec_verified: false,
        };
        let blk = StoredBlock {
            slot: 900,
            blockhash: "bh-900".to_string(),
            parent_slot: 899,
            block_time: 1_760_000_900,
            tx_count: 1,
            signatures: vec![crate::types::encode_signature(&sig)],
        };
        db.put_block_and_txs(&blk, &[tx.clone()]).unwrap();

        // Overwrite `CF_TXS` with legacy V1 bytes (without trailing `exec_verified` byte) to prove
        // backwards-compatible RocksDB decoding on pre-upgrade databases.
        let full_bytes = bincode::serialize(&tx).unwrap();
        let legacy_v1_bytes = &full_bytes[..full_bytes.len() - 1];
        {
            let cf_txs = db.cf(CF_TXS).unwrap();
            db.db.put_cf(&cf_txs, sig, legacy_v1_bytes).unwrap();
        }

        let loaded_legacy = db.get_tx(&sig).unwrap().expect("legacy row must decode");
        assert!(!loaded_legacy.exec_verified);
        assert_eq!(loaded_legacy.err, None);
        assert_eq!(loaded_legacy.slot, 900);

        let batch_st = db.get_txs_status_batch_verified(&[sig]).unwrap();
        assert_eq!(batch_st, vec![Some((900, None, false))]);

        // Persist verified failure verdict back to `CF_TXS` and `CF_ADDR_SIGS`.
        let err_str = Some("{\"InstructionError\":[0,{\"Custom\":42}]}".to_string());
        db.update_tx_verified_status(&sig, err_str.clone()).unwrap();

        let verified = db.get_tx(&sig).unwrap().unwrap();
        assert!(verified.exec_verified);
        assert_eq!(verified.err, err_str);

        let batch_st2 = db.get_txs_status_batch_verified(&[sig]).unwrap();
        assert_eq!(batch_st2, vec![Some((900, err_str.clone(), true))]);

        // Both `dest` and `SYSTEM_PROGRAM_ID` in `CF_ADDR_SIGS` must reflect the verified error!
        let dest_sigs = db.get_signatures_for_address(&dest, 10, None, None).unwrap();
        assert_eq!(dest_sigs.len(), 1);
        assert_eq!(dest_sigs[0].err, err_str);
        let prog_sigs = db
            .get_signatures_for_address(&SYSTEM_PROGRAM_ID, 10, None, None)
            .unwrap();
        assert_eq!(prog_sigs.len(), 1);
        assert_eq!(prog_sigs[0].err, err_str);

        // Missing signature is a clean no-op.
        db.update_tx_verified_status(&[0xFFu8; 64], None).unwrap();
    }

    #[test]
    fn mark_accounts_stale_and_reconcile_dirty_cover_absent_post_snapshot_accounts() {
        let dir = tempdir().unwrap();
        let db = StateDb::open(dir.path(), 64).unwrap();

        let existing_pk = [0x11u8; 32];
        let cached_absent_pk = [0x22u8; 32];
        let cold_absent_pk = [0x33u8; 32];
        let post_snap_dirty_pk = [0x44u8; 32];

        let orig = StoredAccount {
            slot: 100,
            lamports: 7_500_000,
            owner: SYSTEM_PROGRAM_ID,
            executable: false,
            rent_epoch: 5,
            sure: true,
            stale: false,
            data: vec![1, 2, 3, 4],
        };
        db.bulk_put_snapshot_batch(&[(existing_pk, orig.clone())])
            .unwrap();

        // Populate cached absence `Some(None)` in HotAccountCache for `cached_absent_pk`.
        assert_eq!(db.get_account(&cached_absent_pk).unwrap(), None);
        assert_eq!(db.get_account_hot_cached(&cached_absent_pk), Some(None));

        // Mark all three stale at slot 105.
        let marked = db
            .mark_accounts_stale(&[existing_pk, cached_absent_pk, cold_absent_pk], 105)
            .unwrap();
        assert_eq!(marked, 3);

        // Existing account keeps lamports/owner/data, flips stale=true, sure=false, slot=105.
        let ex_after = db.get_account(&existing_pk).unwrap().unwrap();
        assert!(ex_after.stale);
        assert!(!ex_after.sure);
        assert_eq!(ex_after.slot, 105);
        assert_eq!(ex_after.lamports, orig.lamports);
        assert_eq!(ex_after.data, orig.data);

        // Both previously-absent accounts now have explicit `stale=true, sure=false` marker rows!
        for pk in [cached_absent_pk, cold_absent_pk] {
            let hot = db
                .get_account_hot_cached(&pk)
                .expect("marker must be hot")
                .expect("marker must be Some(StoredAccount)");
            assert!(hot.stale);
            assert!(!hot.sure);
            assert_eq!(hot.slot, 105);
            assert_eq!(hot.lamports, 0);
            assert_eq!(db.get_account(&pk).unwrap(), Some(hot));
        }

        // Post-snapshot dirty account absent from snapshot gets a stale marker during reconciliation!
        db.record_dirty_slot(110, &[post_snap_dirty_pk]).unwrap();
        let rec = db.reconcile_dirty_since(100).unwrap();
        assert_eq!(rec, 1);
        let dirty_after = db.get_account(&post_snap_dirty_pk).unwrap().unwrap();
        assert!(dirty_after.stale);
        assert!(!dirty_after.sure);
        assert_eq!(dirty_after.slot, 110);
    }

    #[test]
    fn prestate_undo_ring_captures_live_writes_skips_bulk_and_enforces_bounds() {
        let dir = tempdir().unwrap();
        let db = StateDb::open(dir.path(), 64).unwrap();

        let pk = [0x61u8; 32];
        let new_pk = [0x62u8; 32];
        let mk = |slot: u64, lamports: u64| StoredAccount {
            slot,
            lamports,
            owner: SYSTEM_PROGRAM_ID,
            executable: false,
            rent_epoch: 0,
            sure: true,
            stale: false,
            data: vec![slot as u8; 16],
        };

        // 1. Bulk snapshot load must NOT populate the rolling pre-state undo ring.
        let s0 = mk(100, 1_000);
        db.bulk_put_snapshot_batch(&[(pk, s0.clone())]).unwrap();
        assert_eq!(db.get_account_prestate_at_slot(&pk, 100), None);

        // 2. First live write at slot 105 captures `Some(s0)`.
        let s1 = mk(105, 2_000);
        db.put_accounts_batch(&[(pk, s1.clone())]).unwrap();
        assert_eq!(
            db.get_account_prestate_at_slot(&pk, 105),
            Some(Some(s0.clone()))
        );

        // Second live write in the SAME slot 105 keeps the earliest pre-state (`Some(s0)`).
        let s1b = mk(105, 2_500);
        db.put_accounts_batch(&[(pk, s1b.clone())]).unwrap();
        assert_eq!(
            db.get_account_prestate_at_slot(&pk, 105),
            Some(Some(s0.clone()))
        );

        // 3. Live write at slot 108 captures `Some(s1b)`.
        let s2 = mk(108, 3_000);
        db.put_accounts_batch(&[(pk, s2.clone())]).unwrap();
        assert_eq!(db.get_account_prestate_at_slot(&pk, 105), Some(Some(s0)));
        assert_eq!(
            db.get_account_prestate_at_slot(&pk, 106),
            Some(Some(s1b.clone()))
        );
        assert_eq!(db.get_account_prestate_at_slot(&pk, 108), Some(Some(s1b)));
        assert_eq!(db.get_account_prestate_at_slot(&pk, 109), None);

        // 4. Newly-created live account records `Some(None)` as its pre-state.
        db.put_accounts_batch(&[(new_pk, mk(110, 500))]).unwrap();
        assert_eq!(db.get_account_prestate_at_slot(&new_pk, 110), Some(None));

        // 5. `mark_accounts_stale` captures untouched pre-state BEFORE SVM hydration overwrites it.
        db.mark_accounts_stale(&[pk], 112).unwrap();
        db.put_accounts_batch(&[(pk, mk(112, 4_000))]).unwrap();
        assert_eq!(db.get_account_prestate_at_slot(&pk, 112), Some(Some(s2)));

        // 6. Rolling 256-slot cap evicts old slots cleanly.
        let ring_pk = [0x63u8; 32];
        for s in 1_000u64..1_300u64 {
            db.record_account_prestate(s, ring_pk, Some(mk(s - 1, s)));
        }
        assert_eq!(db.get_account_prestate_at_slot(&ring_pk, 1_010), None);
        assert_eq!(db.get_account_prestate_at_slot(&ring_pk, 1_043), None);
        assert_eq!(
            db.get_account_prestate_at_slot(&ring_pk, 1_044)
                .unwrap()
                .unwrap()
                .lamports,
            1_044
        );
        assert_eq!(
            db.get_account_prestate_at_slot(&ring_pk, 1_299)
                .unwrap()
                .unwrap()
                .lamports,
            1_299
        );

        // 7. Byte-cap bound enforces strict memory ceiling.
        let mut bounded = PrestateUndoRing::new(256, 2_048);
        for s in 1u64..=20u64 {
            let big = StoredAccount {
                slot: s - 1,
                lamports: s,
                owner: SYSTEM_PROGRAM_ID,
                executable: false,
                rent_epoch: 0,
                sure: true,
                stale: false,
                data: vec![0xAA; 512],
            };
            bounded.record(s, [s as u8; 32], Some(big));
            assert!(bounded.approx_bytes <= 2_048);
        }
        assert!(bounded.evicted_through_slot > 0);
    }

    #[test]
    fn scan_vote_accounts_for_bls_reads_program_accounts_and_persists_epoch_root() {
        let dir = tempdir().unwrap();
        let db = StateDb::open(dir.path(), 64).unwrap();

        let vote_1 = [0xA1u8; 32];
        let node_1 = [0xB1u8; 32];
        let bls_1: [u8; 48] = std::array::from_fn(|i| 0x10u8.wrapping_add(i as u8));

        let vote_2 = [0xA2u8; 32];
        let node_2 = [0xB2u8; 32];
        let bls_2: [u8; 48] = std::array::from_fn(|i| 0x50u8.wrapping_add(i as u8));

        let vote_legacy = [0xA3u8; 32];
        let node_legacy = [0xB3u8; 32];

        let mk_vote_v4 = |node: [u8; 32], bls: [u8; 48], lamports: u64| {
            let mut data = vec![0u8; 256];
            data[0..4].copy_from_slice(&3u32.to_le_bytes()); // VoteStateV4 tag
            data[4..36].copy_from_slice(&node);
            data[144] = 1; // Option::Some(bls_pubkey_compressed)
            data[145..193].copy_from_slice(&bls);
            StoredAccount {
                slot: 500,
                lamports,
                owner: VOTE_PROGRAM_ID,
                executable: false,
                rent_epoch: 0,
                sure: true,
                stale: false,
                data,
            }
        };
        let mk_vote_v3 = |node: [u8; 32], lamports: u64| {
            let mut data = vec![0u8; 256];
            data[0..4].copy_from_slice(&2u32.to_le_bytes()); // Legacy VoteStateV3 tag
            data[4..36].copy_from_slice(&node);
            StoredAccount {
                slot: 500,
                lamports,
                owner: VOTE_PROGRAM_ID,
                executable: false,
                rent_epoch: 0,
                sure: true,
                stale: false,
                data,
            }
        };

        db.put_accounts_batch(&[
            (vote_1, mk_vote_v4(node_1, bls_1, 30_000_000)),
            (vote_2, mk_vote_v4(node_2, bls_2, 80_000_000)),
            (vote_legacy, mk_vote_v3(node_legacy, 10_000_000)),
        ])
        .unwrap();

        // 1. Without frozen epoch vote stakes, falls back safely to vote account lamports.
        let set_lamports = db.scan_vote_accounts_for_bls(950).unwrap();
        assert_eq!(set_lamports.epoch, 950);
        assert_eq!(set_lamports.total_validators, 3);
        assert_eq!(set_lamports.validators.len(), 2);
        assert_eq!(set_lamports.validators[0].vote_pubkey, vote_2);
        assert_eq!(set_lamports.validators[0].bls_pubkey, bls_2);
        assert_eq!(set_lamports.validators[1].vote_pubkey, vote_1);
        assert_eq!(set_lamports.validators[1].bls_pubkey, bls_1);
        assert_ne!(set_lamports.epoch_validator_set_root, [0u8; 32]);
        assert_eq!(
            db.get_epoch_bls_validators(950).unwrap(),
            Some(set_lamports)
        );

        // 2. When frozen SIMD-0180 epoch vote stakes exist, joins real stakes with V4 BLS keys!
        db.put_epoch_vote_stakes(
            951,
            &[
                (vote_1, node_1, 900_000_000_000),
                (vote_2, node_2, 100_000_000_000),
                (vote_legacy, node_legacy, 50_000_000_000),
            ],
        )
        .unwrap();
        let set_staked = db.scan_vote_accounts_for_bls(951).unwrap();
        assert_eq!(set_staked.total_stake, 1_050_000_000_000);
        assert_eq!(set_staked.bls_stake, 1_000_000_000_000);
        assert_eq!(set_staked.validators[0].vote_pubkey, vote_1);
        assert_eq!(set_staked.validators[0].stake, 900_000_000_000);
        assert_eq!(set_staked.validators[1].vote_pubkey, vote_2);
        assert_eq!(db.get_epoch_bls_set(951).unwrap(), Some(set_staked));
    }

    #[test]
    fn tdd_4e_mint_offset0_queries_cf_mint_holders_directly_and_preserves_stale_flags() {
        let dir = tempdir().unwrap();
        let db = StateDb::open(dir.path(), 64).unwrap();

        let mint = [0xABu8; 32];
        let owner1 = [0x11u8; 32];
        let owner2 = [0x22u8; 32];
        let ata1 = [0xC1u8; 32];
        let ata2 = [0xC2u8; 32];
        let mut stale_acct = make_token_account(SPL_TOKEN_PROGRAM_ID, mint, owner2, 5_000, 200);
        stale_acct.stale = true;
        stale_acct.sure = false;

        db.put_accounts_batch(&[
            (ata1, make_token_account(SPL_TOKEN_PROGRAM_ID, mint, owner1, 9_000, 200)),
            (ata2, stale_acct),
        ])
        .unwrap();

        // Remove the rows from CF_PROGRAM_ACCOUNTS to prove offset-0 mint memcmp queries CF_MINT_HOLDERS directly!
        {
            let cf_prog = db.cf(CF_PROGRAM_ACCOUNTS).unwrap();
            db.db
                .delete_cf(&cf_prog, program_account_key(&SPL_TOKEN_PROGRAM_ID, &ata1))
                .unwrap();
            db.db
                .delete_cf(&cf_prog, program_account_key(&SPL_TOKEN_PROGRAM_ID, &ata2))
                .unwrap();
        }

        let filters = vec![(0usize, mint.to_vec())];
        let (rows, cursor) =
            page_of(&db, SPL_TOKEN_PROGRAM_ID, Some(165), &filters, None, 10, usize::MAX);
        assert_eq!(rows.len(), 2, "must find all holders via CF_MINT_HOLDERS");
        assert!(cursor.is_none());
        let by_pk: HashMap<[u8; 32], Arc<StoredAccount>> = rows.into_iter().collect();
        assert!(!by_pk[&ata1].stale && by_pk[&ata1].sure);
        assert!(
            by_pk[&ata2].stale && !by_pk[&ata2].sure,
            "must preserve stale/sure flags on holder rows"
        );
    }

    #[test]
    fn tdd_4g_executable_programs_loader_data_and_wsol_never_marked_stale() {
        use crate::solana::BPF_LOADER_UPGRADEABLE;
        use crate::types::WRAPPED_SOL_MINT;

        let dir = tempdir().unwrap();
        let db = StateDb::open(dir.path(), 64).unwrap();

        let bpf_loader_2 = decode_base58_32("BPFLoader2111111111111111111111111111111111");
        let pump_fun_prog = decode_base58_32("6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P");
        let pump_programdata = [0x6Eu8; 32];
        let normal_wallet = [0x77u8; 32];

        let mut wsol_mint_data = vec![0u8; 82];
        wsol_mint_data[44] = 9;
        wsol_mint_data[45] = 1;

        db.bulk_put_snapshot_batch(&[
            (
                SPL_TOKEN_PROGRAM_ID,
                StoredAccount {
                    slot: 100,
                    lamports: 1_141_440,
                    owner: bpf_loader_2,
                    executable: true,
                    rent_epoch: 0,
                    sure: true,
                    stale: false,
                    data: vec![0xEE; 64],
                },
            ),
            (
                TOKEN_2022_PROGRAM_ID,
                StoredAccount {
                    slot: 100,
                    lamports: 1_141_440,
                    owner: BPF_LOADER_UPGRADEABLE,
                    executable: true,
                    rent_epoch: 0,
                    sure: true,
                    stale: false,
                    data: vec![2, 0, 0, 0],
                },
            ),
            (
                pump_fun_prog,
                StoredAccount {
                    slot: 100,
                    lamports: 1_141_440,
                    owner: BPF_LOADER_UPGRADEABLE,
                    executable: true,
                    rent_epoch: 0,
                    sure: true,
                    stale: false,
                    data: vec![2, 0, 0, 0],
                },
            ),
            (
                pump_programdata,
                StoredAccount {
                    slot: 100,
                    lamports: 9_999_999,
                    owner: BPF_LOADER_UPGRADEABLE,
                    executable: false,
                    rent_epoch: 0,
                    sure: true,
                    stale: false,
                    data: vec![3, 0, 0, 0, 1, 2, 3, 4],
                },
            ),
            (
                WRAPPED_SOL_MINT,
                StoredAccount {
                    slot: 100,
                    lamports: 1_461_600,
                    owner: SPL_TOKEN_PROGRAM_ID,
                    executable: false,
                    rent_epoch: 0,
                    sure: true,
                    stale: false,
                    data: wsol_mint_data,
                },
            ),
            (
                normal_wallet,
                StoredAccount {
                    slot: 100,
                    lamports: 5_000_000,
                    owner: SYSTEM_PROGRAM_ID,
                    executable: false,
                    rent_epoch: 0,
                    sure: true,
                    stale: false,
                    data: Vec::new(),
                },
            ),
        ])
        .unwrap();

        let marked = db
            .mark_accounts_stale(
                &[
                    SPL_TOKEN_PROGRAM_ID,
                    TOKEN_2022_PROGRAM_ID,
                    pump_fun_prog,
                    pump_programdata,
                    WRAPPED_SOL_MINT,
                    normal_wallet,
                ],
                105,
            )
            .unwrap();
        assert_eq!(marked, 1, "only normal_wallet should be marked stale");

        for immutable in [
            SPL_TOKEN_PROGRAM_ID,
            TOKEN_2022_PROGRAM_ID,
            pump_fun_prog,
            pump_programdata,
            WRAPPED_SOL_MINT,
        ] {
            let acct = db.get_account(&immutable).unwrap().unwrap();
            assert!(!acct.stale, "immutable/program account must NEVER be marked stale");
            assert!(acct.sure, "immutable/program account must stay sure=true");
        }
        assert!(db.get_account(&normal_wallet).unwrap().unwrap().stale);

        // Policy-aware marking: when BPF Loader IS invoked for `pump_programdata`, ProgramData
        // CAN be marked stale, while executable `pump_fun_prog` STILL stays non-stale!
        let mut allow_loaders = HashSet::new();
        allow_loaders.insert(pump_programdata);
        allow_loaders.insert(pump_fun_prog);
        let policy = StaleMarkPolicy {
            allow_bpf_loader_data: &allow_loaders,
            token_mint_owner_invoked: None,
        };
        let marked_loader = db
            .mark_accounts_stale_with_policy(&[pump_fun_prog, pump_programdata], 106, &policy)
            .unwrap();
        assert_eq!(marked_loader, 1);
        assert!(!db.get_account(&pump_fun_prog).unwrap().unwrap().stale);
        assert!(db.get_account(&pump_programdata).unwrap().unwrap().stale);

        // `reconcile_dirty_since` must ALSO never mark executable programs or wSOL mint stale!
        db.record_dirty_slot(110, &[SPL_TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID, WRAPPED_SOL_MINT])
            .unwrap();
        assert_eq!(db.reconcile_dirty_since(100).unwrap(), 0);
        assert!(!db.get_account(&SPL_TOKEN_PROGRAM_ID).unwrap().unwrap().stale);
        assert!(!db.get_account(&WRAPPED_SOL_MINT).unwrap().unwrap().stale);
    }

    #[test]
    fn tdd_2b_addr_sig_entry_exec_verified_update_and_legacy_v1_crosscheck() {
        let dir = tempdir().unwrap();
        let db = StateDb::open(dir.path(), 64).unwrap();

        let signer = [0x11u8; 32];
        let dest = [0x22u8; 32];
        let sig_v2 = [0xA1u8; 64];
        let sig_legacy = [0xA2u8; 64];

        let tx_v2 = StoredTx {
            signature: sig_v2,
            slot: 1_000,
            tx_index: 0,
            block_time: 1_760_001_000,
            fee: 5_000,
            err: None,
            signers: vec![signer],
            writable: vec![signer, dest],
            programs: vec![SYSTEM_PROGRAM_ID],
            raw: Vec::new(),
            exec_verified: false,
        };
        let tx_legacy = StoredTx {
            signature: sig_legacy,
            slot: 1_000,
            tx_index: 1,
            block_time: 1_760_001_000,
            fee: 5_000,
            err: None,
            signers: vec![signer],
            writable: vec![signer, dest],
            programs: vec![SYSTEM_PROGRAM_ID],
            raw: Vec::new(),
            exec_verified: true,
        };
        let blk = StoredBlock {
            slot: 1_000,
            blockhash: "bh-1000".to_string(),
            parent_slot: 999,
            block_time: 1_760_001_000,
            tx_count: 2,
            signatures: vec![
                crate::types::encode_signature(&sig_v2),
                crate::types::encode_signature(&sig_legacy),
            ],
        };
        db.put_block_and_txs(&blk, &[tx_v2, tx_legacy]).unwrap();

        // Overwrite `sig_legacy`'s `CF_ADDR_SIGS` row with legacy V1 bytes (without trailing bool byte).
        {
            let cf_addr = db.cf(CF_ADDR_SIGS).unwrap();
            let k = addr_sig_key(&dest, 1_000, 1);
            let entry = AddrSigEntry {
                signature: sig_legacy,
                slot: 1_000,
                tx_index: 1,
                block_time: 1_760_001_000,
                err: None,
                exec_verified: true,
            };
            let v2_bytes = bincode::serialize(&entry).unwrap();
            let v1_bytes = &v2_bytes[..v2_bytes.len() - 1];
            db.db.put_cf(&cf_addr, k, v1_bytes).unwrap();
        }

        // Before verification: `sig_v2` has `exec_verified = false`; `sig_legacy` cross-checks `CF_TXS` -> `true`!
        let sigs_before = db.get_signatures_for_address(&dest, 10, None, None).unwrap();
        assert_eq!(sigs_before.len(), 2);
        assert_eq!(sigs_before[0].signature, sig_legacy);
        assert!(sigs_before[0].exec_verified);
        assert_eq!(sigs_before[1].signature, sig_v2);
        assert!(!sigs_before[1].exec_verified);

        // `update_tx_verified_status` must set `exec_verified = true` in BOTH `CF_TXS` and `CF_ADDR_SIGS`!
        db.update_tx_verified_status(&sig_v2, Some("Custom(7)".to_string()))
            .unwrap();
        assert!(db.get_tx(&sig_v2).unwrap().unwrap().exec_verified);
        let sigs_after = db.get_signatures_for_address(&dest, 10, None, None).unwrap();
        assert_eq!(sigs_after[1].signature, sig_v2);
        assert!(sigs_after[1].exec_verified);
        assert_eq!(sigs_after[1].err.as_deref(), Some("Custom(7)"));
    }

    #[test]
    fn tdd_4e_program_accounts_cursor_advances_across_zero_match_windows_and_mint_pagination() {
        let dir = tempdir().unwrap();
        let db = StateDb::open(dir.path(), 64).unwrap();

        let prog = [0x44u8; 32];
        let want_tag = *b"MATCHME!";
        let skip_tag = *b"SKIPME!!";

        // 30 accounts in lexicographic order:
        // #0..#19 do NOT match; #20..#24 DO match; #25..#29 do NOT match.
        for i in 0u8..30u8 {
            let mut pk = [0u8; 32];
            pk[0] = i;
            let mut data = vec![0u8; 64];
            if (20..25).contains(&i) {
                data[0..8].copy_from_slice(&want_tag);
            } else {
                data[0..8].copy_from_slice(&skip_tag);
            }
            db.put_account(
                &pk,
                &StoredAccount {
                    slot: 100,
                    lamports: 1_000_000,
                    owner: prog,
                    executable: false,
                    rent_epoch: 0,
                    sure: true,
                    stale: false,
                    data,
                },
            )
            .unwrap();
        }

        // Paginate with `max_index_scan = 10` (simulating 250k windows with 0 matches!).
        let filters = vec![(0usize, want_tag.to_vec())];
        let mut cursor: Option<Place> = None;
        let mut collected: Vec<u8> = Vec::new();
        let mut pages = 0usize;
        loop {
            pages += 1;
            let (rows, next) = page_of(&db, prog, Some(64), &filters, cursor, 100, 10);
            for (pk, _) in rows {
                collected.push(pk[0]);
            }
            if pages <= 2 {
                assert!(
                    next.is_some(),
                    "page {pages} had 0 matches before EOF and MUST still return last scanned cursor!"
                );
            }
            match next {
                Some(c) => cursor = Some(c),
                None => break,
            }
            assert!(pages < 10, "pagination loop must terminate cleanly");
        }
        assert_eq!(collected, vec![20, 21, 22, 23, 24]);

        // Also test multi-page pagination over `CF_MINT_HOLDERS` for Token-2022 mint (5 holders, limit=2).
        let t22_mint = [0x9Au8; 32];
        let owner = [0x55u8; 32];
        let mut expected_atas = Vec::new();
        for i in 1u8..=5u8 {
            let mut ata = [0u8; 32];
            ata[0] = i;
            expected_atas.push(ata);
            let mut acct = make_token_account(
                TOKEN_2022_PROGRAM_ID,
                t22_mint,
                owner,
                (i as u64) * 1_000,
                300,
            );
            if i == 3 {
                acct.stale = true;
                acct.sure = false;
            }
            db.put_account(&ata, &acct).unwrap();
        }
        let mint_filters = vec![(0usize, t22_mint.to_vec())];
        let mut m_cursor: Option<Place> = None;
        let mut m_found: HashMap<[u8; 32], (bool, bool)> = HashMap::new();
        for _ in 0..5 {
            let (rows, next) =
                page_of(&db, TOKEN_2022_PROGRAM_ID, None, &mint_filters, m_cursor, 2, usize::MAX);
            for (pk, acct) in rows {
                m_found.insert(pk, (acct.stale, acct.sure));
            }
            match next {
                Some(c) => m_cursor = Some(c),
                None => break,
            }
        }
        assert_eq!(m_found.len(), 5, "all 5 Token-2022 holders must be paginated");
        let mut ata3 = [0u8; 32];
        ata3[0] = 3;
        assert_eq!(m_found.get(&ata3), Some(&(true, false)));
    }

    #[test]
    fn tdd_8_alt_table_cache_hits_ram_across_400_lookups_and_invalidates_on_update() {
        let dir = tempdir().unwrap();
        let db = StateDb::open(dir.path(), 64).unwrap();

        let alt_key = [0x88u8; 32];
        let entry0 = [0x10u8; 32];
        let entry1 = [0x20u8; 32];

        let mut alt_v1 = vec![0u8; 56 + 32];
        alt_v1[56..88].copy_from_slice(&entry0);

        // Bulk load keeps `HotAccountCache` cold so first ALT lookup hits RocksDB once.
        db.bulk_put_snapshot_batch(&[(
            alt_key,
            StoredAccount {
                slot: 100,
                lamports: 1_500_000,
                owner: ALT_PROGRAM_ID,
                executable: false,
                rent_epoch: 0,
                sure: true,
                stale: false,
                data: alt_v1,
            },
        )])
        .unwrap();

        assert_eq!(db.alt_cache_rocksdb_misses.load(Ordering::Relaxed), 0);
        for _ in 0..400 {
            let addrs = db.get_alt_table_cached(&alt_key).expect("ALT present");
            assert_eq!(addrs.as_slice(), &[entry0]);
        }
        assert_eq!(
            db.alt_cache_rocksdb_misses.load(Ordering::Relaxed),
            1,
            "400 repeated ALT lookups must incur only 1 cold RocksDB read"
        );

        // Extending the ALT via `put_account` immediately refreshes `AltTableCache` in RAM!
        let mut alt_v2 = vec![0u8; 56 + 64];
        alt_v2[56..88].copy_from_slice(&entry0);
        alt_v2[88..120].copy_from_slice(&entry1);
        db.put_account(
            &alt_key,
            &StoredAccount {
                slot: 101,
                lamports: 1_500_000,
                owner: ALT_PROGRAM_ID,
                executable: false,
                rent_epoch: 0,
                sure: true,
                stale: false,
                data: alt_v2,
            },
        )
        .unwrap();

        let addrs2 = db.get_alt_table_cached(&alt_key).expect("extended ALT");
        assert_eq!(addrs2.as_slice(), &[entry0, entry1]);
        assert_eq!(
            db.alt_cache_rocksdb_misses.load(Ordering::Relaxed),
            1,
            "write-through ALT update must incur 0 extra RocksDB misses"
        );
    }

    #[test]
    fn the_shred_leaves_of_an_older_version_are_read_as_long_as_their_blocks_have_a_proof() {
        let dir = tempfile::tempdir().unwrap();
        let db = StateDb::open(dir.path(), 8).unwrap();
        let cf = db.cf(CF_PROOFS).unwrap();
        for slot in 100..140u64 {
            db.db.put_cf(&cf, slot.to_be_bytes(), [1; 100]).unwrap();
            db.db.put_cf(&cf, old_leaves_key(slot), [2; 1_000]).unwrap();
        }
        // It lies among the leaves and looks like a slot. Who counts it has read them all, and they are gigabytes.
        db.db.put_cf(&cf, [OLD_LEAVES_PREFIX, 0, 0, 0, 0, 0, 0, 0], [3]).unwrap();
        drop(cf);
        drop(db);
        let db = StateDb::open(dir.path(), 8).unwrap();
        assert_eq!((db.latest_proof_slot(), db.proofs_count()), (139, 40));
        let old_leaves = |db: &StateDb| {
            let from = IteratorMode::From(&[OLD_LEAVES_PREFIX], Direction::Forward);
            db.db.iterator_cf(&db.cf(CF_PROOFS).unwrap(), from).count()
        };
        let mut db = db;
        for (newest, left) in [(138, 41), (139, 0)] {
            assert_eq!(db.get_block_shred_leaves(139).unwrap(), Some(vec![2; 1_000]));
            db.put_block_proof(&proof_of(newest + MAX_STORED_PROOF_SLOTS)).unwrap();
            drop(db);
            db = StateDb::open(dir.path(), 8).unwrap();
            assert_eq!(old_leaves(&db), left);
        }
        assert_eq!(db.get_block_shred_leaves(139).unwrap(), None);
        assert!(db.get_block_proof(139 + MAX_STORED_PROOF_SLOTS).unwrap().is_some());
    }

    #[test]
    fn the_newest_shred_leaves_are_kept_and_no_file_of_them_is_written_twice() {
        use rand::SeedableRng;

        let dir = tempfile::tempdir().unwrap();
        let db = StateDb::open(dir.path(), 8).unwrap();
        let leaves = |slot: u64| {
            let mut row = vec![0; LEAVES_BYTES as usize * 3 / 10];
            rand::rngs::StdRng::seed_from_u64(slot).fill_bytes(&mut row);
            row
        };
        let files = |db: &StateDb| -> BTreeSet<String> {
            let all = db.db.live_files().unwrap().into_iter();
            all.filter(|file| file.column_family_name == CF_LEAVES).map(|file| file.name).collect()
        };
        let mut written = BTreeSet::new();
        for slot in 100..110 {
            db.put_block_shred_leaves(slot, &leaves(slot)).unwrap();
            db.db.flush_cf(&db.cf(CF_LEAVES).unwrap()).unwrap();
            written.append(&mut files(&db));
        }
        for _ in 0..500 {
            if files(&db).len() == 3 {
                break;
            }
            std::thread::sleep(Duration::from_millis(10));
        }
        assert_eq!((written.len(), files(&db).len()), (10, 3));
        assert!(files(&db).is_subset(&written));
        for slot in 100..110 {
            let kept = (slot >= 107).then(|| leaves(slot));
            assert!(db.get_block_shred_leaves(slot).unwrap() == kept, "{slot}");
        }

        // What is not in a file yet gets into one when the process stops.
        db.put_block_shred_leaves(110, &[7; 1_000]).unwrap();
        db.flush_memtables().unwrap();
        drop(db);
        let db = StateDb::open(dir.path(), 8).unwrap();
        assert_eq!(db.get_block_shred_leaves(110).unwrap(), Some(vec![7; 1_000]));
        assert_eq!(files(&db).len(), 4);
        drop(db);

        // A version that does not know the family opens it like any other and deletes it.
        let options = Options::default();
        let names = DB::list_cf(&options, dir.path()).unwrap();
        let older = DB::open_cf(&options, dir.path(), &names).unwrap();
        older.drop_cf(CF_LEAVES).unwrap();
        drop(older);
        let db = StateDb::open(dir.path(), 8).unwrap();
        assert_eq!((files(&db).len(), db.get_block_shred_leaves(110).unwrap()), (0, None));
    }

    #[test]
    fn many_files_of_shred_leaves_do_not_look_like_a_merge_that_is_behind() {
        let dir = tempfile::tempdir().unwrap();
        let db = StateDb::open(dir.path(), 8).unwrap();
        for slot in 100..140 {
            db.put_block_shred_leaves(slot, &[7; 100]).unwrap();
            db.db.flush_cf(&db.cf(CF_LEAVES).unwrap()).unwrap();
        }
        let files = db.db.live_files().unwrap();
        assert_eq!(files.iter().filter(|file| file.column_family_name == CF_LEAVES).count(), 40);
        drop(db);
        let said = std::fs::read_to_string(dir.path().join("LOG")).unwrap();
        assert!(said.contains(CF_LEAVES) && !said.contains("Increasing compaction threads"));
    }

    #[test]
    fn a_layer_does_not_wait_until_the_files_of_something_else_are_merged() {
        use rand::SeedableRng;

        let dir = tempfile::tempdir().unwrap();
        let db = StateDb::open(dir.path(), 8).unwrap();
        // A family that never gets its files merged.
        let mut options = Options::default();
        options.set_level_zero_file_num_compaction_trigger(2);
        options.set_disable_auto_compactions(true);
        db.db.create_cf("behind", &options).unwrap();
        for n in 0..10u8 {
            let cf = db.db.cf_handle("behind").unwrap();
            db.db.put_cf(&cf, [n], [n]).unwrap();
            db.db.flush_cf(&cf).unwrap();
        }
        let mut random = rand::rngs::StdRng::seed_from_u64(1);
        let accounts: Vec<([u8; 32], StoredAccount)> = (0..100u8)
            .map(|n| {
                let mut data = vec![0; 100_000];
                random.fill_bytes(&mut data);
                ([n; 32], crate::exact::tests::account(0, 1, &data))
            })
            .collect();
        let report = db.apply_layer(crate::exact_tests::layer(80, 200, &accounts), false).unwrap();
        // Ten megabytes, which would be ten seconds.
        assert!(report.written < Duration::from_secs(5), "{:?}", report.written);
        assert_eq!(db.exact_slot(), 200);
    }

    #[test]
    fn the_log_is_packed_and_keeps_everything_if_nobody_closes_the_store() {
        let (dir, copy) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
        let db = StateDb::open(dir.path(), 8).unwrap();
        let (key, row) = (|n: u64| [&b"log:"[..], &n.to_be_bytes()].concat(), |n: u64| vec![n as u8; 1_000]);
        for n in 0..1_000 {
            db.db.put_cf(&db.cf(CF_META).unwrap(), key(n), row(n)).unwrap();
        }
        // The folder as a process leaves it behind that is killed right now.
        let mut log = 0;
        for file in std::fs::read_dir(dir.path()).unwrap() {
            let file = file.unwrap();
            log += file.path().extension().map_or(0, |end| u64::from(end == "log") * file.metadata().unwrap().len());
            std::fs::copy(file.path(), copy.path().join(file.file_name())).unwrap();
        }
        assert!((1_000..250_000).contains(&log), "{log} bytes for a million");
        drop(db);
        let holds_all = |db: &DB| {
            let cf = db.cf_handle(CF_META).unwrap();
            (0..1_000).all(|n| db.get_cf(&cf, key(n)).unwrap() == Some(row(n)))
        };
        // A version that does not pack its log.
        let options = Options::default();
        let names = DB::list_cf(&options, copy.path()).unwrap();
        let older = DB::open_cf(&options, copy.path(), &names).unwrap();
        assert!(holds_all(&older));
        drop(older);
        assert!(holds_all(&StateDb::open(copy.path(), 8).unwrap().db));
    }

    fn proof_of(slot: u64) -> crate::proof::StoredBlockProof {
        crate::proof::StoredBlockProof {
            slot,
            parent_slot: slot - 1,
            made_ms: 0,
            sig_count: 1,
            leader: [1; 32],
            block_id: [2; 32],
            bank_hash: [3; 32],
            last_blockhash: [4; 32],
            fec_sets: Vec::new(),
        }
    }

    /// The slots with a proof.
    fn proofs_in(db: &StateDb) -> Vec<u64> {
        let rows = db.db.iterator_cf(&db.cf(CF_PROOFS).unwrap(), IteratorMode::Start);
        rows.map(|row| u64::from_be_bytes(row.unwrap().0.as_ref().try_into().unwrap())).collect()
    }

    #[test]
    fn proofs_that_were_deleted_are_not_looked_at_again() {
        let dir = tempfile::tempdir().unwrap();
        let db = StateDb::open(dir.path(), 8).unwrap();
        let put = |slot| db.put_block_proof_with_cap(&proof_of(slot), 5).unwrap();
        for slot in 100..120 {
            put(slot);
        }
        // It lies where everything is deleted already. Who finds it has walked over all that, for every block.
        db.db.put_cf(&db.cf(CF_PROOFS).unwrap(), 101u64.to_be_bytes(), [1]).unwrap();
        for slot in 120..125 {
            put(slot);
        }
        assert_eq!(proofs_in(&db), [101, 120, 121, 122, 123, 124]);
        assert_eq!((db.latest_proof_slot(), db.proofs_count()), (124, 5));
    }

    #[test]
    fn only_the_window_of_proofs_is_kept_whatever_comes_in_which_order() {
        let dir = tempfile::tempdir().unwrap();
        let db = StateDb::open(dir.path(), 8).unwrap();
        let proof = |db: &StateDb, slot| db.put_block_proof_with_cap(&proof_of(slot), 5).unwrap();
        for slot in [100, 101, 103, 104, 106] {
            proof(&db, slot);
        }
        assert_eq!(proofs_in(&db), [103, 104, 106]);
        // The same block once more.
        assert_eq!(proof(&db, 106), 0);
        assert_eq!((db.latest_proof_slot(), db.proofs_count()), (106, 3));
        // One that comes far too late is gone with the next one.
        proof(&db, 50);
        assert_eq!(proof(&db, 109), 3);
        assert_eq!(proofs_in(&db), [106, 109]);
        assert_eq!(db.proofs_count(), 2);
        // After a hole, and after a start.
        assert_eq!(proof(&db, 4_000), 2);
        drop(db);
        let db = StateDb::open(dir.path(), 8).unwrap();
        assert_eq!((db.latest_proof_slot(), db.proofs_count()), (4_000, 1));
        proof(&db, 4_006);
        assert_eq!(proofs_in(&db), [4_006]);
        assert_eq!(db.proofs_count(), 1);
    }

    #[test]
    fn tdd_7_bank_supply_inflation_and_rolling_block_shred_leaves_roundtrip_and_prune() {
        use crate::proof::{FecSetProof, StoredBlockProof};

        let dir = tempdir().unwrap();
        {
            let db = StateDb::open(dir.path(), 32).unwrap();
            assert_eq!(db.get_bank_supply().unwrap(), None);
            assert_eq!(db.get_bank_inflation().unwrap(), None);

            db.put_bank_supply(467_000_000, 589_123_456_789_000_000).unwrap();
            let infl_json = br#"{"initial":0.08,"terminal":0.015,"taper":0.15,"foundation":0.0,"foundationTerm":0.0}"#;
            db.put_bank_inflation(infl_json).unwrap();
            let supply = Some((467_000_000, 589_123_456_789_000_000));
            assert_eq!(db.get_bank_supply().unwrap(), supply);
            assert_eq!(
                db.get_bank_inflation().unwrap().as_deref(),
                Some(infl_json.as_slice())
            );

            // Persist both block proofs and shred leaves across slots 1..=12, the proofs with retention cap 4.
            for s in 1u64..=12u64 {
                let raw_shreds = format!("shreds-slot-{s}").into_bytes();
                db.put_block_shred_leaves(s, &raw_shreds).unwrap();
                let proof = StoredBlockProof {
                    slot: s,
                    parent_slot: s.saturating_sub(1),
                    made_ms: 1_760_000_000_000 + s * 400,
                    sig_count: 10,
                    leader: [0x11; 32],
                    block_id: [s as u8; 32],
                    bank_hash: [s as u8; 32],
                    last_blockhash: [s as u8; 32],
                    fec_sets: vec![FecSetProof {
                        fec_root: [s as u8; 32],
                        fec_seal: [0xAA; 64],
                    }],
                };
                db.put_block_proof_with_cap(&proof, 4).unwrap();
            }

            for kept in 1u64..=12u64 {
                assert_eq!(
                    db.get_block_shred_leaves(kept).unwrap(),
                    Some(format!("shreds-slot-{kept}").into_bytes())
                );
            }
            assert_eq!(db.proofs_count(), 4);
            assert_eq!(db.get_latest_block_proof().unwrap().unwrap().slot, 12);
        }

        // Reopen from disk and verify bank_supply, bank_inflation, proofs, and shred leaves persist cleanly.
        let db2 = StateDb::open(dir.path(), 32).unwrap();
        assert_eq!(db2.get_bank_supply().unwrap(), Some((467_000_000, 589_123_456_789_000_000)));
        assert!(db2.get_bank_inflation().unwrap().is_some());
        assert_eq!(db2.proofs_count(), 4);
        assert_eq!(db2.get_latest_block_proof().unwrap().unwrap().slot, 12);
        assert_eq!(
            db2.get_block_shred_leaves(12).unwrap(),
            Some(b"shreds-slot-12".to_vec())
        );
    }
}
