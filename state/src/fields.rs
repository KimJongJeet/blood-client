//! The accounts of a program by an address that they have at a fixed place: the coins of a maker, the pools of a
//! mint, the stake of a wallet.
//!
//! By itself such a question is a look through all accounts of the program, and some programs have millions. The
//! places where people search stand in a table here, and for each there is a list by address in an index of its own.
//! It is kept like the other indexes: whoever writes an account moves its rows along, and a full load brings them
//! all. A row says nothing but that the account is in the list, and each account is looked at before it goes out, so a
//! row too many does no harm. A missing one would, so the index of a place is asked only when it is known to be whole.
//! A store that is older than a place fills it in the background, and until that is through the accounts of the
//! program are looked through as before.

use super::*;
use crate::exact::KeyState;
use crate::solana::ParsedTx;
use crate::types::encode_pubkey;
use std::ops::Range;
use tracing::{info, warn};

type Address = [u8; 32];

/// The programs, and where their accounts have addresses that somebody asks for. An older store fills them in this
/// order. A place that leaves the table leaves its rows behind, which nobody reads.
const PLACES: &[(Address, &[usize])] = &[
    // The fees of pump.fun. A split has the mint, who may change it, and the first of those who share.
    (decode_base58_32("pfeeUxB6jkeY1Hxd7CsFCAjcbHA9rWtchMGdZ6VojVZ"), &[11, 43, 80]),
    // pump.fun: the maker of a coin, and the coin that it is paired with.
    (decode_base58_32("6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P"), &[49, 83]),
    // Pools of PumpSwap: their maker, both mints, the maker of the coin.
    (decode_base58_32("pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA"), &[11, 43, 75, 211]),
    // Meteora's bonding curves: config, maker, mint.
    (decode_base58_32("dbcij3LWUppWqq96dh6gJWwBifmcGfLSB5D4DuSMaqN"), &[72, 104, 136]),
    // Meteora DAMM v2: pool and NFT of a position, both mints of a pool.
    (decode_base58_32("cpamdpZCGKUy5JxQXB4dcpGPiikHawvSWAd6mEn1sGG"), &[8, 40, 168, 200]),
    // Meteora DLMM: pool and owner of a position, both mints of a pool.
    (decode_base58_32("LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo"), &[8, 40, 88, 120]),
    // Meteora DAMM v1: both mints of a pool.
    (decode_base58_32("Eo7WjKq67rjJQSZxS6z3YkapzY3eMj6Xy8X5EQVn5UaB"), &[40, 72]),
    // Raydium's pools: both mints. Those of CLMM also have the mint and the pool of a position, those of LaunchLab
    // their maker.
    (decode_base58_32("675kPX9MHTjS2zt1qfr1NYHuzeLXfQM9H24wFSUt1Mp8"), &[400, 432]),
    (decode_base58_32("CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C"), &[168, 200]),
    (decode_base58_32("CAMMCzo5YL8w4VFF8KVHrK22GGUsp5VTaW7grrKgrWqK"), &[9, 41, 73, 105]),
    (decode_base58_32("LanMV9sAd7wArD4vJFi2qDdfnVhFxYSUg6eADduJ3uj"), &[205, 237, 333]),
    // Orca: pool and mint of a position, both mints of a pool.
    (decode_base58_32("whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc"), &[8, 40, 101, 181]),
    // Stake: who may stake, who may withdraw, for which validator.
    (STAKE_PROGRAM_ID, &[12, 44, 124]),
    // Who may extend an address table.
    (ALT_PROGRAM_ID, &[22]),
    // Names: the name above it, its owner.
    (decode_base58_32("namesLPneVptA9Z5rqUDD9tMTWEJwofgaYwp8cawRkX"), &[0, 32]),
    // Our own AMM: both mints of a pool.
    (decode_base58_32("PLafnwrJGwLXdytfQE37dTrVnjRii9gbGUkt88ioFqm"), &[16, 48]),
    // Streamflow: the mint of what is locked.
    (decode_base58_32("strmRqUCoQUgGUan5YhzUZa6KqdzwX5L6FpUxfmKg5m"), &[177]),
];

/// The places for which every account has its rows, a tag for each.
const META_FIELDS: &[u8] = b"whole_fields";
/// Every row begins with so many bytes that say which place it is of.
const TAG: usize = 4;
/// So many accounts are read at a time while a place is filled, in parts side by side.
const FILL_BATCH: usize = if cfg!(test) { 3 } else { 8_192 };
const FILL_PART: usize = 64;
/// Few enough that the service next to it does not feel them.
const FILL_THREADS: usize = 6;
/// So often the store is asked whether there is something to fill, and so long after an error.
const FILL_LOOK: Duration = Duration::from_millis(if cfg!(test) { 5 } else { 2_000 });
const FILL_AGAIN: Duration = Duration::from_secs(60);

/// A place where the accounts of a program have an address.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct Field {
    program: Address,
    at: usize,
    tag: [u8; TAG],
}

struct Table {
    fields: Vec<Field>,
    /// The programs in the order of their addresses, with the places of each.
    programs: Vec<(Address, Range<usize>)>,
}

/// Some places of the table, a bit for each.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub(super) struct Fields(pub(super) u64);

fn table() -> &'static Table {
    static TABLE: OnceLock<Table> = OnceLock::new();
    TABLE.get_or_init(|| {
        let (mut fields, mut programs) = (Vec::new(), Vec::new());
        for (program, places) in PLACES {
            let first = fields.len();
            fields.extend(places.iter().map(|at| Field::new(*program, *at)));
            programs.push((*program, first..fields.len()));
        }
        programs.sort_unstable_by_key(|(program, _)| *program);
        assert!(fields.len() <= u64::BITS as usize, "more places than bits");
        Table { fields, programs }
    })
}

/// The places of a program, and the number of the first one.
fn fields_of(program: &Address) -> (usize, &'static [Field]) {
    let table = table();
    match table.programs.binary_search_by_key(program, |(other, _)| *other) {
        Ok(i) => {
            let range = table.programs[i].1.clone();
            (range.start, &table.fields[range])
        }
        Err(_) => (0, &[]),
    }
}

/// The address that stands at `at`. Zeros are none: they stand wherever nobody has filled in anything.
pub(super) fn address_in(data: &[u8], at: usize) -> Option<&Address> {
    let address: &Address = data.get(at..)?.first_chunk()?;
    (*address != [0; 32]).then_some(address)
}

impl Field {
    fn new(program: Address, at: usize) -> Self {
        let name = [&program[..], &(at as u64).to_le_bytes()].concat();
        let tag = *blake3::hash(&name).as_bytes().first_chunk().unwrap();
        Self { program, at, tag }
    }

    /// The first half of the keys of all rows for `address`. Addresses that differ only in their last bytes share a
    /// list.
    fn list(&self, address: &Address) -> Key {
        let mut list = [0; 32];
        list[..TAG].copy_from_slice(&self.tag);
        list[TAG..].copy_from_slice(&address[..32 - TAG]);
        list
    }

    fn name(&self) -> String {
        format!("{}@{}", encode_pubkey(&self.program), self.at)
    }
}

impl Fields {
    fn of(is_in: impl Fn(&Field) -> bool) -> Self {
        let fields = table().fields.iter().enumerate();
        Self(fields.filter(|(_, field)| is_in(field)).fold(0, |bits, (i, _)| bits | 1 << i))
    }

    pub(super) fn all() -> Self {
        Self::of(|_| true)
    }

    fn has(self, number: usize) -> bool {
        self.0 >> number & 1 == 1
    }

    fn iter(self) -> impl Iterator<Item = &'static Field> {
        let fields = table().fields.iter().enumerate();
        fields.filter(move |(i, _)| self.has(*i)).map(|(_, field)| field)
    }

    /// As they stand in the report of a full load.
    pub(super) fn names(self) -> Vec<String> {
        self.iter().map(Field::name).collect()
    }

    pub(super) fn named(names: &[String]) -> Self {
        Self::of(|field| names.contains(&field.name()))
    }

    /// Says in the store that these are whole.
    pub(super) fn put(self, batch: &mut WriteBatch, meta: &Arc<BoundColumnFamily<'_>>) {
        let tags: Vec<u8> = self.iter().flat_map(|field| field.tag).collect();
        batch.put_cf(meta, META_FIELDS, tags);
    }

    /// Those that are whole in a store. Whatever comes into a new one is listed from the beginning.
    pub(super) fn load(db: &DB, meta: &Arc<BoundColumnFamily<'_>>, is_new: bool) -> Result<Self> {
        let tags = db.get_cf(meta, META_FIELDS)?.unwrap_or_default();
        let whole = match is_new {
            true => Self::all(),
            false => Self::of(|field| tags.chunks_exact(TAG).any(|tag| tag == field.tag)),
        };
        // A place that is not in the table is not kept any more. If it comes back, it has to be filled again.
        let mut batch = WriteBatch::default();
        whole.put(&mut batch, meta);
        db.write(batch)?;
        Ok(whole)
    }
}

/// The rows of an account that exists: the list, then the account. Nothing stands in them.
pub(super) fn rows_of(program: &Address, key: &Key, data: &[u8]) -> Vec<[u8; 64]> {
    let (_, fields) = fields_of(program);
    let row = |field: &Field| {
        let list = field.list(address_in(data, field.at)?);
        Some(program_account_key(&list, key))
    };
    fields.iter().filter_map(row).collect()
}

/// The same, out of its row in `accounts`.
pub(super) fn rows_of_stored(key: &Key, row: &[u8]) -> Vec<[u8; 64]> {
    if row.len() < STORED_ACCOUNT_HEADER_BYTES || row[8..16] == [0; 8] {
        return Vec::new();
    }
    let (head, data) = row.split_at(STORED_ACCOUNT_HEADER_BYTES);
    rows_of(head[16..48].try_into().unwrap(), key, data)
}

/// Puts the rows that an account has in the place of those that it had. Most changes leave them as they are, and
/// then nothing is written, except `again`: what is written without a log is not sure to be there.
pub(super) fn move_rows(
    batch: &mut WriteBatch,
    family: &Arc<BoundColumnFamily<'_>>,
    had: &[[u8; 64]],
    has: &[[u8; 64]],
    again: bool,
) {
    for row in had.iter().filter(|row| !has.contains(row)) {
        batch.delete_cf(family, row);
    }
    for row in has.iter().filter(|row| again || !had.contains(row)) {
        batch.put_cf(family, row, []);
    }
}

/// The lists that have every account asked for, by places that are `whole`.
pub(super) fn lists_of(wanted: &Wanted, whole: Fields) -> Vec<Key> {
    let (first, fields) = fields_of(&wanted.program);
    let asked = |field: &Field| {
        wanted.memcmp.iter().find_map(|(at, bytes)| address_in(bytes, field.at.checked_sub(*at)?))
    };
    let fields = fields.iter().enumerate().filter(|(i, _)| whole.has(first + i));
    fields.filter_map(|(_, field)| Some(field.list(asked(field)?))).collect()
}

/// The accounts with which the blocks after X have called the programs of the table, by slot and program. Among them
/// are all that these programs have made since then, and those are in no list before the next layer.
pub(super) type Calls = BTreeMap<u64, Arc<HashMap<Address, Vec<Key>>>>;

/// Behind so many blocks no list is answered any more.
const MOST_CALLS: usize = 1_500;

/// Threads of their own, so that nobody waits behind them.
fn fill_pool() -> &'static rayon::ThreadPool {
    static POOL: OnceLock<rayon::ThreadPool> = OnceLock::new();
    POOL.get_or_init(|| {
        rayon::ThreadPoolBuilder::new()
            .num_threads(FILL_THREADS)
            .thread_name(|i| format!("fill-{i}"))
            .start_handler(|_| fastload::lower_priority())
            .build()
            .expect("failed to build the pool that fills indexes")
    })
}

/// Fills the places that the store does not know yet: after an update that has new ones, or after a load that was
/// made by an older version.
pub async fn keep_fields_filled(db: Arc<StateDb>, stop: Arc<AtomicBool>) {
    while !stop.load(Ordering::Acquire) {
        tokio::time::sleep(FILL_LOOK).await;
        // The accounts of a program are found by the index by program.
        if db.knows_all_fields() || !db.is_snapshot_ready() || !db.is_indexes_ready() {
            continue;
        }
        let (filled, stopped) = (Arc::clone(&db), Arc::clone(&stop));
        let filled = tokio::task::spawn_blocking(move || filled.fill_fields(&stopped)).await;
        if let Ok(Err(err)) = filled {
            warn!(error = format!("{err:#}"), "the lists by address are not filled, and the programs are looked through");
            tokio::time::sleep(FILL_AGAIN).await;
        }
    }
}

impl StateDb {
    /// Takes down with which accounts a block calls the programs of the table to write them. It has to come before
    /// the block counts as recorded.
    pub fn note_calls(&self, slot: u64, txs: &[ParsedTx]) {
        let mut calls: HashMap<Address, Vec<Key>> = HashMap::new();
        for tx in txs {
            // If an address table is not known, the numbers behind the keys of the transaction itself are not right.
            let known = if tx.alt_resolved { tx.all_keys.len() } else { tx.static_key_count };
            let written = |i: &u8| {
                let i = usize::from(*i);
                (i < known && tx.effective_writable.get(i) == Some(&true)).then(|| tx.all_keys.get(i)).flatten()
            };
            for call in &tx.instructions {
                let program = tx.all_keys.get(usize::from(call.program_id_index));
                if let Some(program) = program.filter(|program| !fields_of(program).1.is_empty()) {
                    calls.entry(*program).or_default().extend(call.accounts.iter().filter_map(written));
                }
            }
        }
        let exact_slot = self.exact_slot();
        let mut blocks = self.calls.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        *blocks = blocks.split_off(&(exact_slot + 1));
        if slot > exact_slot {
            // Of two blocks with the same slot either can be the one that counts.
            for (program, keys) in blocks.get(&slot).into_iter().flat_map(|before| before.iter()) {
                calls.entry(*program).or_default().extend(keys);
            }
            for keys in calls.values_mut() {
                keys.sort_unstable();
                keys.dedup();
            }
            blocks.insert(slot, Arc::new(calls));
        }
        while blocks.len() > MOST_CALLS {
            blocks.pop_first();
        }
    }

    /// The accounts with which blocks after X have called this program to write them, each with the newest of these
    /// blocks. The newest come first.
    pub fn called_since_exact(&self, program: &Key) -> Vec<(Key, u64)> {
        if fields_of(program).1.is_empty() {
            return Vec::new();
        }
        let blocks: Vec<_> = {
            let blocks = self.calls.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
            blocks.range(self.exact_slot() + 1..).rev().map(|(slot, calls)| (*slot, Arc::clone(calls))).collect()
        };
        let mut seen: HashSet<Key, KeyState> = HashSet::default();
        let mut called = Vec::new();
        for (slot, calls) in &blocks {
            let keys = calls.get(program).into_iter().flatten().filter(|key| seen.insert(**key));
            called.extend(keys.map(|key| (*key, *slot)));
        }
        called
    }

    /// The places for which the index can be asked. It has to be known before the rows are read.
    pub(super) fn whole_fields(&self) -> Fields {
        Fields(self.fields.load(Ordering::Acquire))
    }

    /// Whether every place of the table has its rows.
    pub fn knows_all_fields(&self) -> bool {
        self.whole_fields() == Fields::all()
    }

    /// Writes the rows of the places that this store does not know yet, one program after the other, and returns how
    /// many it were. The store answers and takes layers meanwhile. When `stop` is set it ends early, and what it has
    /// not brought to an end begins anew the next time.
    pub fn fill_fields(&self, stop: &AtomicBool) -> Result<u64> {
        let mut rows = 0;
        for (program, _) in PLACES {
            let (first, fields) = fields_of(program);
            let of_program = (0..fields.len()).fold(0, |bits, i| bits | 1 << (first + i));
            if self.whole_fields().0 & of_program == of_program {
                continue;
            }
            let (started, set) = (Instant::now(), self.account_set.name_of(CF_FIELDS));
            let Some(found) = self.fill_program(program, stop)? else {
                return Ok(rows);
            };
            // The rows went past the log.
            self.db.flush_cf(&self.cf(CF_FIELDS)?)?;

            let _guard = self
                .account_write_lock
                .lock()
                .map_err(|_| anyhow!("state db account write lock poisoned"))?;
            if self.account_set.name_of(CF_FIELDS) != set {
                // A full load has taken the place of what was read. It has brought its own rows.
                return Ok(rows);
            }
            let whole = Fields(self.whole_fields().0 | of_program);
            let mut batch = WriteBatch::default();
            whole.put(&mut batch, &self.cf(CF_META)?);
            self.db.write(batch)?;
            self.fields.store(whole.0, Ordering::Release);
            rows += found;
            info!(
                program = encode_pubkey(program),
                places = fields.len(),
                rows = found,
                seconds = started.elapsed().as_secs(),
                "the accounts of a program are listed by address"
            );
        }
        Ok(rows)
    }

    /// Accounts that change meanwhile get their rows from whoever writes them, and the new ones do too.
    fn fill_program(&self, program: &Address, stop: &AtomicBool) -> Result<Option<u64>> {
        let (_, fields) = fields_of(program);
        let least = fields.iter().map(|field| field.at + 32).min().unwrap_or(0);
        let (mut from, mut rows) = (program.to_vec(), 0);
        let mut aside = WriteOptions::default();
        aside.disable_wal(true);
        // Everybody else goes first when RocksDB has to slow writers down.
        aside.set_low_pri(true);
        loop {
            if stop.load(Ordering::Acquire) {
                return Ok(None);
            }
            // Each time a new look: one that lasts for minutes would keep every file that is given up meanwhile.
            let mut options = ReadOptions::default();
            options.fill_cache(false);
            options.set_total_order_seek(true);
            if let Some(end) = next_prefix_32(program) {
                options.set_iterate_upper_bound(end);
            }
            let family = self.cf(CF_PROGRAM_ACCOUNTS)?;
            let entries = self.db.iterator_cf_opt(&family, options, IteratorMode::From(&from, Direction::Forward));
            let mut keys: Vec<Key> = Vec::with_capacity(FILL_BATCH);
            let mut last = None;
            for entry in entries.take(FILL_BATCH) {
                let (key, value) = entry?;
                let length = value.get(8..12).map(|length| u32::from_le_bytes(length.try_into().unwrap()));
                if length.is_none_or(|length| length as usize >= least) {
                    keys.push(key[32..].try_into().context("a wrong key in the index by program")?);
                }
                last = Some(key);
            }
            let Some(last) = last else {
                return Ok(Some(rows));
            };
            // The next look begins right behind it.
            from = [&last[..], &[0]].concat();

            let read = |part: &[Key]| -> Result<Vec<[u8; 64]>> {
                let mut options = ReadOptions::default();
                options.fill_cache(false);
                options.set_async_io(true);
                let stored = self.db.batched_multi_get_cf_opt(&self.cf(CF_ACCOUNTS)?, part, true, &options);
                let mut rows = Vec::with_capacity(part.len());
                for (key, row) in part.iter().zip(stored) {
                    rows.extend(row?.iter().flat_map(|row| rows_of_stored(key, row)));
                }
                Ok(rows)
            };
            let found: Vec<_> = fill_pool().install(|| keys.par_chunks(FILL_PART).map(read).collect());
            let found = found.into_iter().collect::<Result<Vec<_>>>()?.concat();
            rows += found.len() as u64;
            let family = self.cf(CF_FIELDS)?;
            for part in found.chunks(LAYER_WRITE_BATCH) {
                let mut batch = WriteBatch::default();
                part.iter().for_each(|row| batch.put_cf(&family, row, []));
                self.db.write_opt(batch, &aside)?;
            }
        }
    }
}

#[cfg(test)]
#[path = "fields/tests.rs"]
mod tests;
