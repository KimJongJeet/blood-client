use crate::types::{
    decode_base58_32, parse_token_account_meta, AddrSigEntry, OwnerTokenEntry, SnapshotProgress,
    StateStats, StoredAccount, StoredBlock, StoredTx,
};
pub use crate::types::VOTE_PROGRAM_ID;
use anyhow::{anyhow, bail, Context, Result};
use parking_lot::RwLock;
use rayon::prelude::*;
use rocksdb::{
    BlockBasedOptions, BoundColumnFamily, Cache, ColumnFamilyDescriptor, DBCompressionType,
    DataBlockIndexType, Direction, IteratorMode, Options, ReadOptions, SliceTransform, WriteBatch,
    WriteOptions, DB,
};
use std::collections::{HashMap, HashSet, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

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
const CF_DIRTY_SLOTS: &str = "dirty_slots";
const CF_META: &str = "meta";
const CF_EPOCH_STAKES: &str = "epoch_stakes";

const ALL_CFS: [&str; 9] = [
    CF_ACCOUNTS,
    CF_OWNER_TOKENS,
    CF_OWNER_BY_TOKEN,
    CF_BLOCKS,
    CF_TXS,
    CF_ADDR_SIGS,
    CF_DIRTY_SLOTS,
    CF_META,
    CF_EPOCH_STAKES,
];

const MIRROR_PREFIX_STAKE: u8 = 0x01;
const MIRROR_PREFIX_VOTE: u8 = 0x02;
const MIRROR_PREFIX_SYSVAR: u8 = 0x03;
const MIRROR_PREFIX_END: u8 = 0x04;

const EPOCH_STAKES_KEY_PREFIX: &[u8; 4] = b"estk";
const EPOCH_VOTE_STAKES_KEY_PREFIX: &[u8; 4] = b"evsk";
const EPOCH_SCHEDULE_KEY_PREFIX: &[u8; 4] = b"esch";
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

const HOT_ACCOUNT_SHARDS: usize = 256;
const HOT_ACCOUNT_SHARD_MASK: usize = HOT_ACCOUNT_SHARDS - 1;
/// Default hot account RAM budget when `STATE_HOT_CACHE_MB` is unset (production sets 6144 MiB).
const HOT_ACCOUNT_DEFAULT_MB: usize = 512;
/// Skip caching giant single accounts (e.g., multi-MB BPF program binaries) in the hot RAM tier.
const HOT_ACCOUNT_MAX_ENTRY_DATA_BYTES: usize = 256 * 1024;

const MINT_DECIMALS_SHARDS: usize = 64;
const MINT_DECIMALS_SHARD_MASK: usize = MINT_DECIMALS_SHARDS - 1;
/// 64 shards * 16,500 = 1,056,000 cached SPL/Token-2022 mints (~50 MiB total RAM).
const MINT_DECIMALS_MAX_ENTRIES_PER_SHARD: usize = 16_500;

const OWNER_TOKEN_CACHE_SHARDS: usize = 64;
const OWNER_TOKEN_CACHE_SHARD_MASK: usize = OWNER_TOKEN_CACHE_SHARDS - 1;
/// Owners with more than this many token accounts bypass full-list caching to keep shard memory predictable.
const OWNER_TOKEN_MAX_ENTRIES_PER_OWNER: usize = 4_096;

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

    /// Removes `key` and advances the shard's write epoch so in-flight reads cannot refill stale state.
    #[inline]
    fn invalidate(&self, key: &[u8; 32]) {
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
        }
    }

    /// Advances the shard's write epoch after commit to fence any reader that raced during RocksDB write.
    #[inline]
    fn bump_epoch(&self, key: &[u8; 32]) {
        let mut guard = self.shard(key).write();
        guard.write_epoch = guard.write_epoch.wrapping_add(1);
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

    #[inline]
    fn bump_epoch(&self, key: &[u8; 32]) {
        let mut guard = self.shard(key).write();
        guard.write_epoch = guard.write_epoch.wrapping_add(1);
    }
}

struct OwnerTokenIndexEntry {
    tokens: Arc<Vec<CachedOwnerToken>>,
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

/// 64-shard epoch-fenced RAM index mapping wallet owner pubkeys to their complete pre-encoded
/// `CachedOwnerToken` list. Invalidated ONLY when token membership changes (ATA create/close/reassign),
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
    fn get_cached(&self, owner: &[u8; 32]) -> Option<Arc<Vec<CachedOwnerToken>>> {
        let guard = self.shard(owner).read();
        guard.entries.get(owner).map(|e| Arc::clone(&e.tokens))
    }

    #[inline]
    fn get_or_epoch(&self, owner: &[u8; 32]) -> CacheLookup<Arc<Vec<CachedOwnerToken>>> {
        let guard = self.shard(owner).read();
        if let Some(entry) = guard.entries.get(owner) {
            CacheLookup::Hit(Arc::clone(&entry.tokens))
        } else {
            CacheLookup::Miss(guard.write_epoch)
        }
    }

    fn insert_if_epoch_matches(
        &self,
        owner: [u8; 32],
        tokens: Arc<Vec<CachedOwnerToken>>,
        expected_epoch: u64,
    ) {
        let entry_bytes = approx_owner_tokens_bytes(&tokens);
        if entry_bytes > self.max_bytes_per_shard {
            return;
        }
        let mut guard = self.shard(&owner).write();
        if guard.write_epoch != expected_epoch {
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
                tokens,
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

    #[inline]
    fn bump_epoch(&self, owner: &[u8; 32]) {
        let mut guard = self.shard(owner).write();
        guard.write_epoch = guard.write_epoch.wrapping_add(1);
    }
}

fn filter_cached_owner_tokens(
    entries: &[CachedOwnerToken],
    program_filter: Option<u8>,
    mint_filter: Option<&[u8; 32]>,
    limit: usize,
) -> Vec<CachedOwnerToken> {
    if limit == 0 || entries.is_empty() {
        return Vec::new();
    }
    let mut out = Vec::with_capacity(entries.len().min(limit));
    for entry in entries {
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

/// Thread-safe RocksDB NVMe state and archive engine backing Level 3 Blood RPC.
pub struct StateDb {
    db: Arc<DB>,
    path: PathBuf,
    account_write_lock: Mutex<()>,
    block_write_lock: Mutex<()>,
    hot_accounts: HotAccountCache,
    mint_decimals: MintDecimalsCache,
    owner_tokens_cache: OwnerTokenIndexCache,
    dirty_seq: AtomicU64,
    snapshot_ready: AtomicBool,
    stake_vote_mirrored: AtomicBool,
    snapshot_slot: AtomicU64,
    indexed_slot: AtomicU64,
    accounts_count: AtomicU64,
    owner_tokens_count: AtomicU64,
    blocks_count: AtomicU64,
    txs_count: AtomicU64,
    sigs_count: AtomicU64,
}

impl StateDb {
    /// Opens or creates the RocksDB state store at `path` with a lock-free HyperClockCache sized to `cache_mb` MiB.
    pub fn open(path: &Path, cache_mb: usize) -> Result<Self> {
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
        // Keep all SST table readers open to eliminate TableCache eviction thrashing on NVMe.
        db_opts.set_max_open_files(-1);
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

        let make_cf_opts = |wb_size: usize,
                            bloom: bool,
                            prefix32: bool,
                            hash_data_block: bool,
                            bottommost_compression: DBCompressionType|
         -> Options {
            let mut opts = Options::default();
            opts.set_write_buffer_size(wb_size);
            opts.set_max_write_buffer_number(if is_prod { 4 } else { 2 });
            opts.set_compression_type(DBCompressionType::Lz4);
            // Existing Zstd SST files remain transparently readable while newly compacted
            // hot point-lookup/index SSTs decompress ~5x faster with LZ4.
            opts.set_bottommost_compression_type(bottommost_compression);

            let mut block_opts = BlockBasedOptions::default();
            block_opts.set_block_cache(&block_cache);
            // RocksDB 8.10 (librocksdb-sys 0.16) enables cache_index_and_filter_blocks_with_high_priority = true by default.
            block_opts.set_cache_index_and_filter_blocks(true);
            block_opts.set_pin_l0_filter_and_index_blocks_in_cache(true);
            block_opts.set_pin_top_level_index_and_filter(true);
            if bloom {
                block_opts.set_bloom_filter(10.0, false);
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

        let cf_descriptors = vec![
            ColumnFamilyDescriptor::new(
                CF_ACCOUNTS,
                make_cf_opts(primary_wb, true, false, true, DBCompressionType::Lz4),
            ),
            ColumnFamilyDescriptor::new(
                CF_OWNER_TOKENS,
                make_cf_opts(secondary_wb, true, true, false, DBCompressionType::Lz4),
            ),
            ColumnFamilyDescriptor::new(
                CF_OWNER_BY_TOKEN,
                make_cf_opts(secondary_wb, true, false, true, DBCompressionType::Lz4),
            ),
            ColumnFamilyDescriptor::new(
                CF_BLOCKS,
                make_cf_opts(secondary_wb, false, false, false, DBCompressionType::Zstd),
            ),
            ColumnFamilyDescriptor::new(
                CF_TXS,
                make_cf_opts(primary_wb, true, false, false, DBCompressionType::Zstd),
            ),
            ColumnFamilyDescriptor::new(
                CF_ADDR_SIGS,
                make_cf_opts(secondary_wb, true, true, false, DBCompressionType::Lz4),
            ),
            ColumnFamilyDescriptor::new(
                CF_DIRTY_SLOTS,
                make_cf_opts(small_wb, false, false, false, DBCompressionType::Lz4),
            ),
            ColumnFamilyDescriptor::new(
                CF_META,
                make_cf_opts(small_wb, false, false, false, DBCompressionType::Lz4),
            ),
            ColumnFamilyDescriptor::new(
                CF_EPOCH_STAKES,
                make_cf_opts(small_wb, true, false, false, DBCompressionType::Lz4),
            ),
        ];

        let db = DB::open_cf_descriptors(&db_opts, path, cf_descriptors)
            .with_context(|| format!("failed to open rocksdb at {}", path.display()))?;

        let (
            snapshot_ready,
            stake_vote_mirrored,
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
                read_u64(META_SNAPSHOT_SLOT)?,
                read_u64(META_INDEXED_SLOT)?,
                read_u64(META_ACCOUNTS_COUNT)?,
                read_u64(META_OWNER_TOKENS_COUNT)?,
                read_u64(META_BLOCKS_COUNT)?,
                read_u64(META_TXS_COUNT)?,
                read_u64(META_SIGS_COUNT)?,
            )
        };

        let hot_cache_mb = env_usize_opt("STATE_HOT_CACHE_MB").unwrap_or(HOT_ACCOUNT_DEFAULT_MB);
        let owner_token_cache_mb = env_usize_opt("STATE_OWNER_TOKEN_CACHE_MB").unwrap_or_else(|| {
            if hot_cache_mb >= 2048 {
                512
            } else {
                128
            }
        });

        Ok(Self {
            db: Arc::new(db),
            path: path.to_path_buf(),
            account_write_lock: Mutex::new(()),
            block_write_lock: Mutex::new(()),
            hot_accounts: HotAccountCache::new_with_budget_mb(hot_cache_mb),
            mint_decimals: MintDecimalsCache::new(),
            owner_tokens_cache: OwnerTokenIndexCache::new_with_budget_mb(owner_token_cache_mb),
            dirty_seq: AtomicU64::new(0),
            snapshot_ready: AtomicBool::new(snapshot_ready),
            stake_vote_mirrored: AtomicBool::new(stake_vote_mirrored),
            snapshot_slot: AtomicU64::new(snapshot_slot),
            indexed_slot: AtomicU64::new(indexed_slot),
            accounts_count: AtomicU64::new(accounts_count),
            owner_tokens_count: AtomicU64::new(owner_tokens_count),
            blocks_count: AtomicU64::new(blocks_count),
            txs_count: AtomicU64::new(txs_count),
            sigs_count: AtomicU64::new(sigs_count),
        })
    }

    #[inline]
    fn cf(&self, name: &str) -> Result<Arc<BoundColumnFamily<'_>>> {
        self.db
            .cf_handle(name)
            .ok_or_else(|| anyhow!("missing column family: {name}"))
    }

    /// Synchronously probes the in-process sharded `HotAccountCache` without touching RocksDB.
    ///
    /// Returns `Some(Some(acct))` on cached account hit, `Some(None)` on cached absence,
    /// and `None` on cache miss.
    #[inline]
    #[allow(dead_code)]
    pub fn get_account_hot_cached(&self, pubkey: &[u8; 32]) -> Option<Option<StoredAccount>> {
        self.hot_accounts
            .get_cached(pubkey)
            .map(|opt| opt.map(|arc| (*arc).clone()))
    }

    /// Zero-copy synchronous probe of the 256-shard `HotAccountCache` returning `Arc<StoredAccount>`.
    ///
    /// Returns `Some(Some(arc))` on cached hit, `Some(None)` on cached absence, and `None` on miss.
    #[inline]
    pub fn get_account_hot_arc(&self, pubkey: &[u8; 32]) -> Option<Option<Arc<StoredAccount>>> {
        self.hot_accounts.get_cached(pubkey)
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
            let cached = self.hot_accounts.get_cached(key)?;
            out.push(cached);
        }
        Some(out)
    }

    /// Reads a single account by 32-byte pubkey, serving from `HotAccountCache` on hit
    /// and populating it on RocksDB miss.
    pub fn get_account(&self, key: &[u8; 32]) -> Result<Option<StoredAccount>> {
        let epoch_before = match self.hot_accounts.get_or_epoch(key) {
            CacheLookup::Hit(acct) => return Ok(acct.map(|arc| (*arc).clone())),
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
        Ok(loaded.map(|arc| (*arc).clone()))
    }

    /// Batch-reads accounts as zero-copy `Arc<StoredAccount>` from `HotAccountCache` first,
    /// fetching remaining misses from RocksDB in parallel across Rayon chunks (`QD=32`) using sorted
    /// `batched_multi_get_cf_opt` with `async_io = true`, populating `HotAccountCache`, and returning
    /// results in exact caller key order.
    pub fn multi_get_accounts_arc(
        &self,
        keys: &[[u8; 32]],
    ) -> Result<Vec<Option<Arc<StoredAccount>>>> {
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
        self.write_accounts_internal(&[(*key, acct)], false, false)?;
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
        self.write_accounts_internal(&refs, false, false)?;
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
        self.write_accounts_internal(&refs, true, true)
    }

    fn write_accounts_internal(
        &self,
        items: &[([u8; 32], &StoredAccount)],
        disable_wal: bool,
        enforce_slot_monotonic: bool,
    ) -> Result<(u64, u64)> {
        // Deduplicate within the incoming batch (keeping the newest slot if monotonic, or last write otherwise).
        let mut dedup_idx: HashMap<[u8; 32], usize> = HashMap::with_capacity(items.len());
        let mut ordered_indices: Vec<usize> = Vec::with_capacity(items.len());
        for (i, (key, acct)) in items.iter().enumerate() {
            if let Some(&prev_pos) = dedup_idx.get(key) {
                let prev_i = ordered_indices[prev_pos];
                if !enforce_slot_monotonic || acct.slot >= items[prev_i].1.slot {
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

        let cf_accounts = self.cf(CF_ACCOUNTS)?;
        let cf_owner_tokens = self.cf(CF_OWNER_TOKENS)?;
        let cf_owner_by_token = self.cf(CF_OWNER_BY_TOKEN)?;
        let cf_epoch_stakes = self.cf(CF_EPOCH_STAKES)?;
        let cf_meta = self.cf(CF_META)?;

        let _guard = self
            .account_write_lock
            .lock()
            .map_err(|_| anyhow!("state db account write lock poisoned"))?;

        let existing_accounts = self
            .db
            .multi_get_cf(prepared.iter().map(|p| (&cf_accounts, p.key.as_slice())));
        let existing_owners = self
            .db
            .multi_get_cf(prepared.iter().map(|p| (&cf_owner_by_token, p.key.as_slice())));

        let mut batch = WriteBatch::default();
        let mut written_keys: Vec<[u8; 32]> = Vec::with_capacity(prepared.len());
        let mut membership_changed_owners: HashSet<[u8; 32]> = HashSet::new();
        let mut accounts_written: u64 = 0;
        let mut owner_tokens_written: u64 = 0;
        let mut new_accounts_delta: u64 = 0;
        let mut owner_tokens_delta: i64 = 0;

        for ((item, existing_acc_res), existing_owner_res) in prepared
            .iter()
            .zip(existing_accounts.into_iter())
            .zip(existing_owners.into_iter())
        {
            let existing_acc_bytes = existing_acc_res?;
            if let Some(ref raw) = existing_acc_bytes {
                if enforce_slot_monotonic && raw.len() >= 8 {
                    let stored_slot = u64::from_le_bytes(raw[0..8].try_into().unwrap());
                    if stored_slot > item.acct.slot {
                        continue;
                    }
                }
            } else {
                new_accounts_delta += 1;
            }

            batch.put_cf(&cf_accounts, item.key, &item.encoded_acct);
            written_keys.push(item.key);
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

            let prev_owner: Option<[u8; 32]> = match existing_owner_res? {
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

        // Phase 1 (before commit): synchronously invalidate affected keys and advance shard epochs.
        for key in &written_keys {
            self.hot_accounts.invalidate(key);
            self.mint_decimals.invalidate(key);
        }
        for owner in &membership_changed_owners {
            self.owner_tokens_cache.invalidate(owner);
        }

        if disable_wal {
            let mut wopts = WriteOptions::default();
            wopts.disable_wal(true);
            wopts.set_sync(false);
            self.db.write_opt(batch, &wopts)?;
        } else {
            self.db.write(batch)?;
        }

        // Phase 2 (after commit): advance shard epochs again so no concurrent reader that read
        // pre-commit RocksDB state during write_opt/write can repopulate stale entries.
        for key in &written_keys {
            self.hot_accounts.bump_epoch(key);
            self.mint_decimals.bump_epoch(key);
        }
        for owner in &membership_changed_owners {
            self.owner_tokens_cache.bump_epoch(owner);
        }

        self.accounts_count.store(new_accts, Ordering::Release);
        self.owner_tokens_count.store(new_ot, Ordering::Release);

        Ok((accounts_written, owner_tokens_written))
    }

    /// Marks an existing account as `stale = true` if its stored `slot` is strictly older than `slot`.
    #[allow(dead_code)]
    pub fn mark_stale_if_older(&self, key: &[u8; 32], slot: u64) -> Result<()> {
        self.mark_stale_batch_if_older(&[*key], slot)?;
        Ok(())
    }

    /// Batch version of `mark_stale_if_older` for marking all exotic writable accounts of a block in one WriteBatch.
    pub fn mark_stale_batch_if_older(&self, keys: &[[u8; 32]], slot: u64) -> Result<u64> {
        if keys.is_empty() {
            return Ok(0);
        }
        let cf_accounts = self.cf(CF_ACCOUNTS)?;
        let _guard = self
            .account_write_lock
            .lock()
            .map_err(|_| anyhow!("state db account write lock poisoned"))?;

        let mut unique = Vec::with_capacity(keys.len());
        let mut seen = HashSet::with_capacity(keys.len());
        for k in keys {
            if seen.insert(*k) {
                unique.push(*k);
            }
        }

        let results = self
            .db
            .multi_get_cf(unique.iter().map(|k| (&cf_accounts, k.as_slice())));

        let mut batch = WriteBatch::default();
        let mut marked_keys: Vec<[u8; 32]> = Vec::new();
        let mut marked: u64 = 0;

        for (key, res) in unique.iter().zip(results.into_iter()) {
            if let Some(raw) = res? {
                if raw.len() >= 8 {
                    let stored_slot = u64::from_le_bytes(raw[0..8].try_into().unwrap());
                    if stored_slot >= slot {
                        continue;
                    }
                }
                let mut acct: StoredAccount =
                    bincode::deserialize(&raw).context("failed to decode StoredAccount")?;
                if acct.slot < slot && !acct.stale {
                    acct.stale = true;
                    let enc = bincode::serialize(&acct)?;
                    batch.put_cf(&cf_accounts, key, enc);
                    marked_keys.push(*key);
                    marked += 1;
                }
            }
        }

        if marked > 0 {
            for key in &marked_keys {
                self.hot_accounts.invalidate(key);
                self.mint_decimals.invalidate(key);
            }
            self.db.write(batch)?;
            for key in &marked_keys {
                self.hot_accounts.bump_epoch(key);
                self.mint_decimals.bump_epoch(key);
            }
        }
        Ok(marked)
    }

    /// Synchronously probes the 64-shard `OwnerTokenIndexCache` in RAM without touching RocksDB.
    ///
    /// Returns `Some(vec)` on RAM hit (already filtered by `program_filter`, `mint_filter`, and `limit`),
    /// or `None` on cache miss.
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
        let cached = self.owner_tokens_cache.get_cached(owner)?;
        Some(filter_cached_owner_tokens(
            &cached,
            program_filter,
            mint_filter,
            limit,
        ))
    }

    /// Returns token accounts owned by `owner` using the 64-shard epoch-fenced `OwnerTokenIndexCache`,
    /// falling back to a RocksDB `CF_OWNER_TOKENS` prefix scan on miss and populating the complete
    /// owner token list with pre-encoded Base58 strings into RAM.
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
        let epoch_before = match self.owner_tokens_cache.get_or_epoch(owner) {
            CacheLookup::Hit(entries) => {
                return Ok(filter_cached_owner_tokens(
                    &entries,
                    program_filter,
                    mint_filter,
                    limit,
                ));
            }
            CacheLookup::Miss(epoch) => epoch,
        };

        let cf = self.cf(CF_OWNER_TOKENS)?;
        let mut ropts = ReadOptions::default();
        ropts.set_prefix_same_as_start(true);
        ropts.set_iterate_lower_bound(owner.to_vec());
        if let Some(upper) = next_prefix_32(owner) {
            ropts.set_iterate_upper_bound(upper.to_vec());
        }

        let iter = self
            .db
            .iterator_cf_opt(&cf, ropts, IteratorMode::From(owner, Direction::Forward));

        let mut all_entries: Vec<CachedOwnerToken> = Vec::with_capacity(limit.min(64));
        let mut filtered: Vec<CachedOwnerToken> = Vec::with_capacity(limit.min(64));
        let mut exceeds_cache_cap = false;

        for item in iter {
            let (k, v) = item?;
            if k.len() != 64 || &k[0..32] != owner {
                break;
            }
            let entry: OwnerTokenEntry =
                bincode::deserialize(&v).context("failed to decode OwnerTokenEntry")?;
            let matches_filter = program_filter.map_or(true, |p| entry.program == p)
                && mint_filter.map_or(true, |m| entry.mint == *m);

            if !exceeds_cache_cap {
                if all_entries.len() < OWNER_TOKEN_MAX_ENTRIES_PER_OWNER {
                    let cached = CachedOwnerToken::from_parts(
                        entry.token_account,
                        entry.mint,
                        entry.program,
                    );
                    if matches_filter && filtered.len() < limit {
                        filtered.push(cached.clone());
                    }
                    all_entries.push(cached);
                } else {
                    exceeds_cache_cap = true;
                    all_entries.clear();
                    all_entries.shrink_to_fit();
                    if matches_filter && filtered.len() < limit {
                        filtered.push(CachedOwnerToken::from_parts(
                            entry.token_account,
                            entry.mint,
                            entry.program,
                        ));
                    }
                    if filtered.len() >= limit {
                        break;
                    }
                }
            } else {
                if matches_filter {
                    filtered.push(CachedOwnerToken::from_parts(
                        entry.token_account,
                        entry.mint,
                        entry.program,
                    ));
                    if filtered.len() >= limit {
                        break;
                    }
                }
            }
        }

        if !exceeds_cache_cap {
            self.owner_tokens_cache.insert_if_epoch_matches(
                *owner,
                Arc::new(all_entries),
                epoch_before,
            );
        }

        Ok(filtered)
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
        let cf = self.cf(CF_OWNER_TOKENS)?;
        let mut ropts = ReadOptions::default();
        ropts.set_prefix_same_as_start(true);
        ropts.set_iterate_lower_bound(owner.to_vec());
        if let Some(upper) = next_prefix_32(owner) {
            ropts.set_iterate_upper_bound(upper.to_vec());
        }

        let iter = self
            .db
            .iterator_cf_opt(&cf, ropts, IteratorMode::From(owner, Direction::Forward));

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

    /// Atomically persists a block, all its non-vote transactions, and newest-first `addr_sigs` index entries
    /// for every unique signer and writable account in each transaction.
    pub fn put_block_and_txs(&self, block: &StoredBlock, txs: &[StoredTx]) -> Result<()> {
        let encoded_block = bincode::serialize(block).context("failed to encode StoredBlock")?;

        struct PreparedTx {
            sig: [u8; 64],
            encoded_tx: Vec<u8>,
            encoded_addr_sig: Vec<u8>,
            addr_keys: Vec<[u8; 44]>,
        }

        let mut prepared = Vec::with_capacity(txs.len());
        let mut total_sigs: u64 = 0;

        for tx in txs {
            let encoded_tx = bincode::serialize(tx).context("failed to encode StoredTx")?;
            let sig_entry = AddrSigEntry {
                signature: tx.signature,
                slot: tx.slot,
                tx_index: tx.tx_index,
                block_time: tx.block_time,
                err: tx.err.clone(),
            };
            let encoded_addr_sig =
                bincode::serialize(&sig_entry).context("failed to encode AddrSigEntry")?;

            let mut unique_addrs: HashSet<[u8; 32]> =
                HashSet::with_capacity(tx.signers.len() + tx.writable.len());
            let mut addr_keys = Vec::with_capacity(tx.signers.len() + tx.writable.len());
            for addr in tx.signers.iter().chain(tx.writable.iter()) {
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
        let cf_txs = self.cf(CF_TXS)?;
        let cf_addr_sigs = self.cf(CF_ADDR_SIGS)?;
        let cf_meta = self.cf(CF_META)?;

        let slot_key = block.slot.to_be_bytes();

        let _guard = self
            .block_write_lock
            .lock()
            .map_err(|_| anyhow!("state db block write lock poisoned"))?;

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

        self.db.write(batch)?;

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

    /// Reads a stored transaction by 64-byte signature.
    pub fn get_tx(&self, sig: &[u8; 64]) -> Result<Option<StoredTx>> {
        let cf = self.cf(CF_TXS)?;
        match self.db.get_cf(&cf, sig)? {
            Some(raw) => {
                let tx: StoredTx =
                    bincode::deserialize(&raw).context("failed to decode StoredTx")?;
                Ok(Some(tx))
            }
            None => Ok(None),
        }
    }

    /// Batch-reads transaction statuses (`(slot, err)`) using RocksDB `multi_get_cf`.
    pub fn get_txs_status_batch(
        &self,
        sigs: &[[u8; 64]],
    ) -> Result<Vec<Option<(u64, Option<String>)>>> {
        if sigs.is_empty() {
            return Ok(Vec::new());
        }
        let cf = self.cf(CF_TXS)?;
        let results = self
            .db
            .multi_get_cf(sigs.iter().map(|s| (&cf, s.as_slice())));
        let mut out = Vec::with_capacity(sigs.len());
        for res in results {
            match res? {
                Some(raw) => {
                    let tx: StoredTx =
                        bincode::deserialize(&raw).context("failed to decode StoredTx")?;
                    out.push(Some((tx.slot, tx.err)));
                }
                None => out.push(None),
            }
        }
        Ok(out)
    }

    /// Returns newest-first transaction signatures touching `addr`, supporting Solana `before` and `until` cursors.
    pub fn get_signatures_for_address(
        &self,
        addr: &[u8; 32],
        limit: usize,
        before: Option<&[u8; 64]>,
        until: Option<&[u8; 64]>,
    ) -> Result<Vec<AddrSigEntry>> {
        if limit == 0 {
            return Ok(Vec::new());
        }

        let cf = self.cf(CF_ADDR_SIGS)?;

        // If `before` is known in `txs`, jump directly to its inverted (slot, tx_index) key in O(log N).
        let (seek_key, need_scan_before): (Vec<u8>, bool) = if let Some(before_sig) = before {
            if let Some(before_tx) = self.get_tx(before_sig)? {
                (
                    addr_sig_key(addr, before_tx.slot, before_tx.tx_index).to_vec(),
                    false,
                )
            } else {
                (addr.to_vec(), true)
            }
        } else {
            (addr.to_vec(), false)
        };

        // Optional slot/tx_index stop bound when `until` exists in `txs`.
        let until_pos: Option<(u64, u32)> = match until {
            Some(until_sig) => self.get_tx(until_sig)?.map(|tx| (tx.slot, tx.tx_index)),
            None => None,
        };

        let mut ropts = ReadOptions::default();
        ropts.set_prefix_same_as_start(true);
        ropts.set_iterate_lower_bound(addr.to_vec());
        if let Some(upper) = next_prefix_32(addr) {
            ropts.set_iterate_upper_bound(upper.to_vec());
        }

        let iter = self.db.iterator_cf_opt(
            &cf,
            ropts,
            IteratorMode::From(&seek_key, Direction::Forward),
        );

        let mut out = Vec::with_capacity(limit.min(128));
        let mut passed_before = !need_scan_before;

        for item in iter {
            let (k, v) = item?;
            if k.len() != 44 || &k[0..32] != addr {
                break;
            }
            let entry: AddrSigEntry =
                bincode::deserialize(&v).context("failed to decode AddrSigEntry")?;

            if let Some(before_sig) = before {
                if !passed_before {
                    if entry.signature == *before_sig {
                        passed_before = true;
                    }
                    continue;
                }
                // Skip the exact cursor key itself when we jumped directly via `txs`.
                if entry.signature == *before_sig || k.as_ref() == seek_key.as_slice() {
                    continue;
                }
            }

            if let Some(until_sig) = until {
                if entry.signature == *until_sig {
                    break;
                }
                if let Some((u_slot, u_idx)) = until_pos {
                    if (entry.slot, entry.tx_index) <= (u_slot, u_idx) {
                        break;
                    }
                }
            }

            out.push(entry);
            if out.len() >= limit {
                break;
            }
        }

        Ok(out)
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
    /// as `stale = true`, deletes processed `dirty_slots` entries `<= snap_slot`, and returns the number
    /// of accounts reconciled.
    pub fn reconcile_dirty_since(&self, snap_slot: u64) -> Result<u64> {
        let cf_dirty = self.cf(CF_DIRTY_SLOTS)?;
        let cf_accounts = self.cf(CF_ACCOUNTS)?;

        let _guard = self
            .account_write_lock
            .lock()
            .map_err(|_| anyhow!("state db account write lock poisoned"))?;

        let mut old_dirty_keys: Vec<Vec<u8>> = Vec::new();
        let mut dirty_pubkeys: HashSet<[u8; 32]> = HashSet::new();

        for item in self.db.iterator_cf(&cf_dirty, IteratorMode::Start) {
            let (k, v) = item?;
            if k.len() < 8 {
                old_dirty_keys.push(k.to_vec());
                continue;
            }
            let slot = u64::from_be_bytes(k[0..8].try_into().unwrap());
            if slot <= snap_slot {
                old_dirty_keys.push(k.to_vec());
            } else {
                for chunk in v.chunks_exact(32) {
                    let mut pk = [0u8; 32];
                    pk.copy_from_slice(chunk);
                    dirty_pubkeys.insert(pk);
                }
            }
        }

        let all_dirty: Vec<[u8; 32]> = dirty_pubkeys.into_iter().collect();
        let mut reconciled: u64 = 0;

        for chunk in all_dirty.chunks(4096) {
            let results = self
                .db
                .multi_get_cf(chunk.iter().map(|pk| (&cf_accounts, pk.as_slice())));
            let mut batch = WriteBatch::default();
            let mut updated_keys: Vec<[u8; 32]> = Vec::new();
            let mut batch_updates = 0usize;

            for (pk, res) in chunk.iter().zip(results.into_iter()) {
                if let Some(raw) = res? {
                    if raw.len() >= 8 {
                        let stored_slot = u64::from_le_bytes(raw[0..8].try_into().unwrap());
                        if stored_slot > snap_slot {
                            continue;
                        }
                    }
                    let mut acct: StoredAccount =
                        bincode::deserialize(&raw).context("failed to decode StoredAccount")?;
                    if acct.slot <= snap_slot && !acct.stale {
                        acct.stale = true;
                        let enc = bincode::serialize(&acct)?;
                        batch.put_cf(&cf_accounts, pk, enc);
                        updated_keys.push(*pk);
                        reconciled += 1;
                        batch_updates += 1;
                    }
                }
            }

            if batch_updates > 0 {
                for key in &updated_keys {
                    self.hot_accounts.invalidate(key);
                    self.mint_decimals.invalidate(key);
                }
                self.db.write(batch)?;
                for key in &updated_keys {
                    self.hot_accounts.bump_epoch(key);
                    self.mint_decimals.bump_epoch(key);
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

        let _ = ALL_CFS; // keep constant referenced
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

    pub fn is_snapshot_ready(&self) -> bool {
        self.snapshot_ready.load(Ordering::Acquire)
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
            .get_txs_status_batch(&[mk_sig(1), mk_sig(2), mk_sig(99)])
            .unwrap();
        assert_eq!(statuses[0], Some((10, None)));
        assert_eq!(statuses[1], Some((10, Some("InsufficientFunds".to_string()))));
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
    fn hot_account_cache_miss_populate_hit_and_sync_invalidation() {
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

        // 3. Creating that key synchronously invalidates cached absence.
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
        assert_eq!(db.get_account_hot_cached(&missing_key), None);
        assert_eq!(db.get_account(&missing_key).unwrap(), Some(v1.clone()));
        assert_eq!(db.get_account_hot_cached(&missing_key), Some(Some(v1.clone())));

        // 4. Write, populate, hit, then update via put_account -> synchronous invalidation.
        db.put_account(&key, &v1).unwrap();
        assert_eq!(db.get_account_hot_cached(&key), None);
        assert_eq!(db.get_account(&key).unwrap(), Some(v1.clone()));
        assert_eq!(db.get_account_hot_cached(&key), Some(Some(v1.clone())));

        let mut v2 = v1.clone();
        v2.slot = 105;
        v2.lamports = 9_000_000;
        db.put_account(&key, &v2).unwrap();
        assert_eq!(db.get_account_hot_cached(&key), None);
        assert_eq!(db.get_account(&key).unwrap(), Some(v2.clone()));
        assert_eq!(db.get_account_hot_cached(&key), Some(Some(v2.clone())));

        // 5. Monotonic bulk_put with older slot skips write and must NOT clobber cached newer entry.
        let mut stale_old = v1.clone();
        stale_old.slot = 50;
        let (written, _) = db.bulk_put_snapshot_batch(&[(key, stale_old)]).unwrap();
        assert_eq!(written, 0);
        assert_eq!(db.get_account_hot_cached(&key), Some(Some(v2.clone())));

        // 6. Account close / delete (lamports = 0) synchronously invalidates hot cache.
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
        assert_eq!(db.get_account_hot_cached(&key), None);
        assert_eq!(db.get_account(&key).unwrap(), Some(closed.clone()));
        assert_eq!(db.get_account_hot_cached(&key), Some(Some(closed)));

        // 7. mark_stale_if_older synchronously invalidates cached entry so stale=true is visible.
        db.mark_stale_if_older(&missing_key, 101).unwrap();
        assert_eq!(db.get_account_hot_cached(&missing_key), None);
        let refreshed = db.get_account(&missing_key).unwrap().unwrap();
        assert!(refreshed.stale);
        assert_eq!(db.get_account_hot_cached(&missing_key), Some(Some(refreshed)));

        // 8. reconcile_dirty_since synchronously invalidates reconciled accounts.
        let dirty_key = [0x7Au8; 32];
        db.put_account(&dirty_key, &v1).unwrap();
        assert_eq!(db.get_account(&dirty_key).unwrap(), Some(v1.clone()));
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

        // Updating a mint synchronously invalidates MintDecimalsCache and HotAccountCache.
        db.put_account(
            &mint_usdc,
            &make_mint_account(SPL_TOKEN_PROGRAM_ID, 8, 82, 1_461_600, 105),
        )
        .unwrap();
        assert_eq!(db.mint_decimals.get_cached(&mint_usdc), None);
        assert_eq!(db.get_account_hot_cached(&mint_usdc), None);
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

        db.put_accounts_batch(&[(k1, mk_sol(100, 10)), (k2, mk_sol(200, 10))])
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
}
