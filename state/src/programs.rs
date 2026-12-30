//! Lists of the accounts of a program, out of the indexes by program, by mint, by token owner and by address
//! (`fields.rs`).

use super::fields::{self, Fields};
use super::lists::{Index, ListOf};
use super::*;
use crate::exact::View;
use rocksdb::SnapshotWithThreadMode;

type Key = [u8; 32];

/// So many accounts are read at a time, in parts side by side.
pub(super) const READ_AT_ONCE: usize = if cfg!(test) { 4 } else { 1_024 };
const PART: usize = 64;
/// After so many entries of an index the clock is looked at again.
pub(super) const LOOK_AT_ONCE: usize = if cfg!(test) { 8 } else { 32_768 };
/// So much data the accounts of one page have at most.
pub const MOST_BYTES: usize = if cfg!(test) { 1_000_000 } else { 64 * 1024 * 1024 };
/// So much is read ahead where whole column families are gone through.
const READ_AHEAD: usize = 4 * 1024 * 1024;
/// Of two lists that have at least so many entries any one will do.
const LONG_LIST: usize = if cfg!(test) { 3 } else { 1_000 };
/// Where a token account has its owner and its amount.
const OWNER: usize = 32;
const AMOUNT: std::ops::Range<usize> = 64..72;

/// Which accounts of a program are asked for.
#[derive(Debug, Clone, Default)]
pub struct Wanted {
    pub program: Key,
    pub data_size: Option<usize>,
    pub memcmp: Vec<(usize, Vec<u8>)>,
    /// Only token accounts that are in use.
    pub token_account: bool,
    /// Only accounts whose row is from this slot or a later one.
    pub changed_since: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Amount {
    Any,
    /// Zero, as far as the filters look at it.
    Zero,
    NotZero,
}

/// An entry of a list. The next page begins behind it. A list by mint is sorted by amounts, so there the place
/// has the amount that the account had, whatever it has now.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Place {
    pub amount: u64,
    pub key: Key,
}

/// What a page holds at most, and when the look for its accounts ends.
#[derive(Debug, Clone)]
pub struct Most {
    pub rows: usize,
    /// Entries of the index that are looked at.
    pub looks: usize,
    /// Data of all accounts together.
    pub bytes: usize,
    pub until: Option<Instant>,
    /// Set when nobody waits for the page any more.
    pub gone: Arc<AtomicBool>,
}

#[derive(Debug, Default)]
pub struct Page {
    pub rows: Vec<(Key, Arc<StoredAccount>)>,
    /// Where the list goes on. `None`: this was all, or the first account alone has too many bytes.
    pub next: Option<Place>,
    pub end: End,
    bytes: usize,
    last: Option<Place>,
}

/// Why a page has no more accounts.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub enum End {
    /// No others fit.
    #[default]
    All,
    /// Others fit, but this is as many as there may be.
    Rows,
    /// Others fit, but with them it is too much data.
    Bytes,
    /// Nobody knows whether others fit: it has looked at enough of them, or long enough.
    Looks,
}

/// The store as it was at one moment. Layers that come later do not change it.
pub struct Picture<'a> {
    db: &'a StateDb,
    /// With what the newest layer brings, as long as not all of it stands in the rows.
    view: Arc<View>,
    rows: SnapshotWithThreadMode<'a, DB>,
    /// The slot at which every row in it is right.
    pub slot: u64,
    /// Whether it lists the token accounts of a mint that have nothing in them too.
    pub knows_empty: bool,
    /// The places for which it lists every account.
    fields: Fields,
}

impl Most {
    pub fn everything() -> Self {
        Self {
            rows: usize::MAX,
            looks: usize::MAX,
            bytes: MOST_BYTES,
            until: None,
            gone: Arc::default(),
        }
    }

    pub(super) fn is_over(&self) -> bool {
        self.gone.load(Ordering::Relaxed) || self.until.is_some_and(|until| Instant::now() >= until)
    }
}

impl Wanted {
    fn is_of_tokens(&self) -> bool {
        let is_token = [SPL_TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID].contains(&self.program);
        is_token && self.data_size.is_none_or(|size| size >= 165)
    }

    /// The wallet whose token accounts are asked for.
    fn token_owner(&self) -> Option<Key> {
        let owner = |(at, bytes): &(usize, Vec<u8>)| fields::address_in(bytes, OWNER.checked_sub(*at)?).copied();
        self.memcmp.iter().find_map(owner).filter(|_| self.is_of_tokens())
    }

    /// The mint whose token accounts are asked for. `Err` if two are: no account has two mints.
    pub fn mint(&self) -> Result<Option<Key>, ()> {
        if !self.is_of_tokens() {
            return Ok(None);
        }
        let mut mints = self
            .memcmp
            .iter()
            .filter(|(at, _)| *at == 0)
            .filter_map(|(_, bytes)| Key::try_from(bytes.as_slice()).ok());
        let mint = mints.next();
        if mints.any(|other| Some(other) != mint) {
            return Err(());
        }
        Ok(mint)
    }

    /// What the filters say about the amount of a token account.
    pub fn amount(&self) -> Amount {
        let mut amount = Amount::Any;
        for (at, bytes) in &self.memcmp {
            let asked = bytes.iter().enumerate().filter(|(i, _)| AMOUNT.contains(&at.saturating_add(*i)));
            for (_, byte) in asked {
                if *byte != 0 {
                    return Amount::NotZero;
                }
                amount = Amount::Zero;
            }
        }
        amount
    }

    pub fn fits(&self, account: &StoredAccount) -> bool {
        account.lamports > 0
            && account.owner == self.program
            && account.slot >= self.changed_since
            && self.data_size.is_none_or(|size| account.data.len() == size)
            && self.memcmp.iter().all(|(at, bytes)| {
                let end = at.checked_add(bytes.len());
                end.and_then(|end| account.data.get(*at..end)) == Some(bytes)
            })
            && (!self.token_account || is_used_token_account(&account.data))
    }

    /// The same as far as an entry of the index by program tells: slot, length and the first eight bytes.
    fn may_fit(&self, entry: &[u8]) -> bool {
        if entry.len() < 20 {
            return true;
        }
        let slot = u64::from_le_bytes(entry[..8].try_into().unwrap());
        let length = u32::from_le_bytes(entry[8..12].try_into().unwrap()) as usize;
        slot >= self.changed_since
            && self.data_size.is_none_or(|size| length == size)
            && self.memcmp.iter().all(|(at, bytes)| {
                match at.checked_add(bytes.len()) {
                    Some(end) if end <= length => end > 8 || entry[12 + at..12 + end] == bytes[..],
                    _ => false,
                }
            })
    }
}

/// Whether an account belongs to a token program and is a token account that is in use.
pub(super) fn is_token_account(account: &StoredAccount) -> bool {
    match account.owner {
        SPL_TOKEN_PROGRAM_ID => account.data.len() == 165 && is_used_token_account(&account.data),
        TOKEN_2022_PROGRAM_ID => is_used_token_account(&account.data),
        _ => false,
    }
}

/// What the token programs take for a token account: the right length or the right mark, and set up.
fn is_used_token_account(data: &[u8]) -> bool {
    data.get(108).is_some_and(|state| *state != 0)
        && (data.len() == 165 || data.len() != 355 && data.get(165) == Some(&2))
}

/// Threads of its own for looks through whole programs, so that small reads never wait behind them.
pub(super) fn look_pool() -> &'static rayon::ThreadPool {
    static POOL: OnceLock<rayon::ThreadPool> = OnceLock::new();
    POOL.get_or_init(|| {
        rayon::ThreadPoolBuilder::new()
            .num_threads(16)
            .thread_name(|i| format!("look-{i}"))
            .build()
            .expect("failed to build the pool for looks")
    })
}

impl StateDb {
    /// The store as it is now, or `None` if this list is not complete at one slot at this moment.
    pub fn picture(&self, list: &ListOf) -> Option<Picture<'_>> {
        let epoch = self.exact_epoch();
        let picture = self.picture_as_it_is();
        let is_one = epoch % 2 == 0 && self.list_is_exact(list) && self.exact_epoch() == epoch;
        is_one.then_some(picture)
    }

    /// As in a store that was filled when the index by mint had no empty accounts.
    #[cfg(test)]
    pub fn forget_empty_holders_for_tests(&self) {
        self.db.delete_cf(&self.cf(CF_META).unwrap(), META_EMPTY_HOLDERS).unwrap();
        self.empty_holders.store(false, Ordering::Release);
    }

    /// The same whether its rows belong to one slot or not.
    pub fn picture_as_it_is(&self) -> Picture<'_> {
        // The view first: a later one may not say any more which rows are old. And a place that is whole now has its
        // rows in the snapshot.
        let (view, fields) = (self.exact.view.load_full(), self.whole_fields());
        Picture {
            db: self,
            slot: view.slot,
            view,
            fields,
            knows_empty: self.empty_holders.load(Ordering::Acquire),
            rows: self.db.snapshot(),
        }
    }
}

impl Picture<'_> {
    pub fn db(&self) -> &StateDb {
        self.db
    }

    /// Whether all rows of its slot stood in the store already.
    pub(super) fn is_written(&self) -> bool {
        self.view.layer.is_none()
    }

    /// False as soon as a full load has replaced the rows. What was read from them can be incomplete then.
    pub fn holds(&self) -> bool {
        self.db.full_slot() == self.view.full
    }

    fn options(&self) -> ReadOptions {
        let mut options = ReadOptions::default();
        options.set_snapshot(&self.rows);
        options.set_async_io(true);
        options
    }

    /// The entries of the list that begins with `prefix`, from `start` on or back from there.
    pub(super) fn entries(
        &self,
        index: Index,
        prefix: &Key,
        start: &[u8],
        direction: Direction,
    ) -> Result<impl Iterator<Item = Result<(Box<[u8]>, Box<[u8]>)>> + '_> {
        let mut options = self.options();
        options.set_total_order_seek(true);
        options.set_iterate_lower_bound(prefix.to_vec());
        if let Some(end) = next_prefix_32(prefix) {
            options.set_iterate_upper_bound(end);
        }
        let prefix = *prefix;
        let rows = self.db.index_rows_towards(&self.view, index, start, options, direction)?;
        // The rows of a layer that are not written yet know no bounds.
        Ok(rows
            .take_while(move |row| row.as_ref().map_or(true, |(key, _)| key[..32] == prefix))
            .map(|row| Ok(row?)))
    }

    /// The shortest list by an address at a fixed place that has every account asked for.
    fn field_list(&self, wanted: &Wanted) -> Result<Option<Key>> {
        let mut lists = fields::lists_of(wanted, self.fields);
        if lists.len() < 2 {
            return Ok(lists.pop());
        }
        let mut shortest: Option<(usize, Key)> = None;
        for list in lists {
            let most = shortest.map_or(LONG_LIST, |(entries, _)| entries);
            let entries = self.entries(Index::Fields, &list, &list, Direction::Forward)?.take(most).count();
            if shortest.is_none_or(|(least, _)| entries < least) {
                shortest = Some((entries, list));
            }
        }
        Ok(shortest.map(|(_, list)| list))
    }

    /// The accounts that fit, from behind `after` on. The list of a program is sorted by addresses, the list of a
    /// mint begins with the highest amounts.
    pub fn page(&self, wanted: &Wanted, after: Option<Place>, most: &Most) -> Result<Page> {
        let mut page = Page::default();
        let Ok(mint) = wanted.mint() else {
            return Ok(page);
        };
        let (index, prefix) = match (mint, wanted.token_owner()) {
            (Some(mint), _) => (Index::Mints, mint),
            (None, Some(owner)) => (Index::Owners, owner),
            (None, None) => match self.field_list(wanted)? {
                Some(list) => (Index::Fields, list),
                None => (Index::Programs, wanted.program),
            },
        };
        let start = match (after, mint) {
            (None, _) => prefix.to_vec(),
            (Some(place), Some(mint)) => mint_holder_key(&mint, place.amount, &place.key).to_vec(),
            (Some(place), None) => program_account_key(&prefix, &place.key).to_vec(),
        };
        let tag = match wanted.program {
            SPL_TOKEN_PROGRAM_ID => TOKEN_PROGRAM_TAG_SPL,
            _ => TOKEN_PROGRAM_TAG_2022,
        };

        let mut entries = self.entries(index, &prefix, &start, Direction::Forward)?;
        let (mut looks, mut last) = (0, after);
        loop {
            let mut maybe: Vec<Place> = Vec::with_capacity(READ_AT_ONCE);
            let (mut goes_on, mut bytes) = (false, page.bytes);
            let most_looks = LOOK_AT_ONCE.min(most.looks - looks);
            for looked in 0.. {
                if maybe.len() == READ_AT_ONCE || looked >= most_looks || bytes > most.bytes {
                    goes_on = true;
                    break;
                }
                let Some(entry) = entries.next() else { break };
                let (key, value) = entry?;
                if after.is_some() && key[..] == start[..] {
                    continue;
                }
                let place = Place {
                    amount: mint.map_or(0, |_| !u64::from_be_bytes(key[32..40].try_into().unwrap())),
                    key: key[key.len() - 32..].try_into().unwrap(),
                };
                if mint.is_some() && place.amount == 0 && !self.knows_empty {
                    break;
                }
                looks += 1;
                last = Some(place);
                let may_fit = match index {
                    Index::Mints => value.get(32).is_none_or(|of| *of == tag),
                    Index::Programs => wanted.may_fit(&value),
                    // These lists are short, and what their entries say about the account does not matter.
                    Index::Owners | Index::Fields => true,
                };
                if may_fit {
                    maybe.push(place);
                    if index == Index::Programs && value.len() >= 12 {
                        bytes += u32::from_le_bytes(value[8..12].try_into().unwrap()) as usize;
                    }
                }
            }
            self.fill(&mut page, wanted, mint.is_some(), &maybe, most)?;
            if page.end != End::All || !goes_on {
                return Ok(page);
            }
            if looks >= most.looks || most.is_over() {
                (page.end, page.next) = (End::Looks, last);
                return Ok(page);
            }
        }
    }

    /// Puts the accounts at `places` that fit on the page, until it is full.
    fn fill(
        &self,
        page: &mut Page,
        wanted: &Wanted,
        by_mint: bool,
        places: &[Place],
        most: &Most,
    ) -> Result<()> {
        let keys: Vec<Key> = places.iter().map(|place| place.key).collect();
        let rows = self.accounts(&keys, |row| wanted.fits(row))?;
        for (place, row) in places.iter().zip(rows) {
            let Some(row) = row else { continue };
            // An entry that was left behind by an older version of the account counts for nothing.
            if by_mint && row.data.get(AMOUNT) != Some(&place.amount.to_le_bytes()[..]) {
                continue;
            }
            if page.rows.len() >= most.rows || page.bytes + row.data.len() > most.bytes {
                page.end = if page.rows.len() >= most.rows { End::Rows } else { End::Bytes };
                page.next = page.last;
                return Ok(());
            }
            page.bytes += row.data.len();
            page.last = Some(*place);
            page.rows.push((place.key, Arc::new(row)));
        }
        Ok(())
    }

    /// Reads many accounts side by side and keeps those that `fit`.
    pub(super) fn accounts(
        &self,
        keys: &[Key],
        fits: impl Fn(&StoredAccount) -> bool + Sync,
    ) -> Result<Vec<Option<StoredAccount>>> {
        self.each(keys, |_, row| row.filter(|row| fits(row)))
    }

    /// What `of` makes of every account, or of its absence. `None` for one that is in doubt at the slot of the picture.
    pub fn known<T: Send>(
        &self,
        keys: &[Key],
        of: impl Fn(Option<&StoredAccount>) -> T + Sync,
    ) -> Result<Vec<Option<T>>> {
        self.each(keys, |key, row| self.view.exact(key, row.as_ref()).then(|| of(row.as_ref())))
    }

    /// Reads many accounts side by side, and gives what `of` makes of each row.
    fn each<T: Send>(
        &self,
        keys: &[Key],
        of: impl Fn(&Key, Option<StoredAccount>) -> T + Sync,
    ) -> Result<Vec<T>> {
        let read = |part: &[Key]| -> Result<Vec<T>> {
            let family = self.db.cf(CF_ACCOUNTS)?;
            let options = self.options();
            let rows = self.db.db.batched_multi_get_cf_opt(&family, part, false, &options);
            part.iter()
                .zip(rows)
                .map(|(key, row)| {
                    let newer = self.view.layer.as_ref().and_then(|layer| layer.row(key));
                    let row = match (newer, row?) {
                        (Some(newer), _) => Some(newer),
                        (None, None) => None,
                        (None, Some(row)) => {
                            Some(bincode::deserialize(&row).context("failed to decode StoredAccount")?)
                        }
                    };
                    Ok(of(key, row))
                })
                .collect()
        };
        if keys.len() <= PART {
            return read(keys);
        }
        let parts: Vec<_> = look_pool().install(|| keys.par_chunks(PART).map(read).collect());
        let mut rows = Vec::with_capacity(keys.len());
        for part in parts {
            rows.extend(part?);
        }
        Ok(rows)
    }

    /// All accounts of the Stake program that have data, in no order. That is one walk along the disk.
    pub fn stakes(&self) -> Result<impl Iterator<Item = Result<(Key, StoredAccount)>> + '_> {
        let mut options = self.options();
        options.set_total_order_seek(true);
        options.set_readahead_size(READ_AHEAD);
        options.fill_cache(false);
        self.db.stakes(&self.view, options)
    }

    /// One account that exists.
    pub fn account(&self, key: &Key) -> Result<Option<StoredAccount>> {
        let row = self.accounts(std::slice::from_ref(key), |row| row.lamports > 0)?;
        Ok(row.into_iter().next().flatten())
    }

    /// The same, but only if it is right at the slot of the picture. Outside of the lists an account can be in
    /// doubt.
    pub fn exact_account(&self, key: &Key) -> Result<Option<StoredAccount>> {
        Ok(self.account(key)?.filter(|row| self.view.exact(key, Some(row))))
    }

    /// Whether this row, or the absence of the account, is right at the slot of the picture.
    pub(super) fn is_right(&self, key: &Key, row: Option<&StoredAccount>) -> bool {
        self.view.exact(key, row)
    }

    /// The `most` token accounts of a mint with the highest amounts. Of two with the same amount the one with the
    /// higher address comes first, as at a validator.
    pub fn largest(&self, mint: &Key, most: usize) -> Result<Vec<(Key, u64)>> {
        let list = |from: &[u8], direction| {
            let entries = self.entries(Index::Mints, mint, from, direction)?.map(|entry| {
                let (key, _) = entry?;
                let amount = !u64::from_be_bytes(key[32..40].try_into().unwrap());
                Ok((Key::try_from(&key[40..72]).unwrap(), amount))
            });
            anyhow::Ok(entries.take_while(|entry: &Result<(Key, u64)>| {
                self.knows_empty || entry.as_ref().map_or(true, |(_, amount)| *amount > 0)
            }))
        };
        let mut found = list(mint, Direction::Forward)?.take(most).collect::<Result<Vec<_>>>()?;
        if found.len() == most {
            // The index begins with the lower address, so the last amount can have others behind it.
            let lowest = found.last().map_or(0, |(_, amount)| *amount);
            found.retain(|(_, amount)| *amount > lowest);
            let end = mint_holder_key(mint, lowest, &[0xff; 32]);
            let rest = most - found.len();
            for entry in list(&end, Direction::Reverse)?.take(rest) {
                let entry = entry?;
                if entry.1 != lowest {
                    break;
                }
                found.push(entry);
            }
        }
        let keys: Vec<Key> = found.iter().map(|(key, _)| *key).collect();
        let rows = self.accounts(&keys, |row| {
            row.lamports > 0 && row.data.get(..32) == Some(&mint[..])
        })?;
        let mut found: Vec<(Key, u64)> = found
            .into_iter()
            .zip(rows)
            .filter(|((_, amount), row)| {
                let row = row.as_ref().and_then(|row| row.data.get(AMOUNT));
                row == Some(&amount.to_le_bytes()[..])
            })
            .map(|(entry, _)| entry)
            .collect();
        found.sort_unstable_by_key(|(key, amount)| std::cmp::Reverse((*amount, *key)));
        Ok(found)
    }
}

#[cfg(test)]
#[path = "programs/tests.rs"]
mod tests;
