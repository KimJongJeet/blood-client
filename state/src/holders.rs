//! Who holds a coin: its token accounts, put together by owner.
//!
//! The index by mint has the amount and the owner of every token account, so the accounts themselves are not read.
//! That it is right shows in the sum: what all accounts have together is the supply of the mint. Only if it is not,
//! every account is looked at.
//!
//! What lies in a pool, in a lock or at a dead address is held by nobody, so it does not count among the holders.
//! Some of these show by the program that their account belongs to, others are known by their address, and the vaults
//! of the rest are named in the accounts of their program.

use super::fields::address_in;
use super::lists::Index;
use super::programs::{look_pool, LOOK_AT_ONCE, READ_AT_ONCE};
use super::*;
use crate::curve::is_on_curve;
use crate::types::INCINERATOR_ID;
use serde::Serialize;
use std::cmp::Reverse;

/// So many token accounts with something in them are counted, the largest first, and as many empty ones.
const MOST_COUNTED: usize = if cfg!(test) { 40 } else { 1_000_000 };
/// If their sum is not the supply, up to so many are looked at one by one.
const MOST_CHECKED: usize = if cfg!(test) { 30 } else { 250_000 };
/// How much the first so many holders have together is part of a count.
pub const TOP: [usize; 4] = [10, 50, 100, 1_000];

const STREAMFLOW: Key = decode_base58_32("strmRqUCoQUgGUan5YhzUZa6KqdzwX5L6FpUxfmKg5m");
const OUR_AMM: Key = decode_base58_32("PLafnwrJGwLXdytfQE37dTrVnjRii9gbGUkt88ioFqm");

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Kind {
    Wallet,
    Pool,
    Locked,
    Burned,
    /// It belongs to a program that we do not know, or nobody can have a key for it.
    Program,
}

/// Pools, locks and dead ends. An owner is one of them if this is its address, or if its account belongs to this
/// program and begins with these eight bytes. Only the program itself can have written them, so nobody makes his own
/// address look like a pool by giving its account away.
const KNOWN: &[(Key, u64, Kind, &str)] = &[
    (decode_base58_32("6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P"), 0x17b7f83760d8ac60, Kind::Pool, "pump.fun"),
    (decode_base58_32("pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA"), 0xf19a6d0411b16dbc, Kind::Pool, "PumpSwap"),
    (decode_base58_32("CAMMCzo5YL8w4VFF8KVHrK22GGUsp5VTaW7grrKgrWqK"), 0xf7ede3f5d7c3de46, Kind::Pool, "Raydium CLMM"),
    (decode_base58_32("LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo"), 0x210b3162b565b10d, Kind::Pool, "Meteora DLMM"),
    // The coins of these pools lie in vaults that have a program of their own.
    (decode_base58_32("24Uqj9JCLxUeoC3hGfh5W3s9FM9uCHDS2SG3LYwBpyTi"), 0xd308e82b02987577, Kind::Pool, "Meteora DAMM v1"),
    (decode_base58_32("whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc"), 0x3f95d10ce1806309, Kind::Pool, "Orca Whirlpool"),
    (decode_base58_32("MoonCVVNZFSYkqNXP6bxHLPL6QQJiMagDL3qcqUQTrG"), 0x085b531c84d8f816, Kind::Pool, "Moonshot"),
    (decode_base58_32("LocpQgucEQHbqNABEYvBvwoxCPsSbG91A1QaQhQQqjn"), 0xf477b704497487c3, Kind::Locked, "Jupiter Lock"),
    (decode_base58_32("vesFcnNXtfS9JMtspbe9SkMJiRiSPwsywuWMjYwxQ2K"), 0x6495428a5fc880f1, Kind::Locked, "Token vesting"),
    // Each of these signs for all pools of its program.
    (decode_base58_32("5Q544fKrFoe6tsEbD7S8EmxGTJYAKtTVhAW5Q5pge4j1"), 0, Kind::Pool, "Raydium AMM v4"),
    (decode_base58_32("GpMZbSM2GgvTKHJirzeGfMFoaZ8UR2X7F4v8vHTvxFbL"), 0, Kind::Pool, "Raydium CPMM"),
    (decode_base58_32("WLHv2UAZm6z4KyaaELi5pjdbJh6RESMva1Rnn8pJVVh"), 0, Kind::Pool, "Raydium LaunchLab"),
    (decode_base58_32("HLnpSz9h2S4hiLQ43rnSD9XkcUThA7B8hQMKmDaiTLcC"), 0, Kind::Pool, "Meteora DAMM v2"),
    (decode_base58_32("FhVo3mqL8PW5pH5U2CN4XE33DokiyZnUwuGpH2hmHLuM"), 0, Kind::Pool, "Meteora DBC"),
    // And this one for the locked shares of the pools of CPMM.
    (decode_base58_32("3f7GcQFG397GAaEnv51zR6tsTVihYRydnydDD1cXekxH"), 0, Kind::Locked, "Raydium Lock"),
    // The owners of these are found by VAULTS.
    (OUR_AMM, 0, Kind::Pool, "Blood AMM"),
    (STREAMFLOW, 0, Kind::Locked, "Streamflow"),
    (INCINERATOR_ID, 0, Kind::Burned, "Incinerator"),
    // Nobody signs for it.
    (SYSTEM_PROGRAM_ID, 0, Kind::Burned, "System Program"),
];

/// Where the accounts of a program have a mint, and the token account that holds it for them. The owner of that one
/// does not show what it is. All these places are in the table of `fields.rs`.
const VAULTS: &[(Key, usize, usize)] = &[(OUR_AMM, 16, 80), (OUR_AMM, 48, 112), (STREAMFLOW, 177, 209)];

/// What an owner is.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum What {
    Wallet,
    Program,
    /// An entry of [`KNOWN`].
    Known(u8),
}

impl What {
    fn known(address: &Key) -> Option<Self> {
        KNOWN.iter().position(|(known, ..)| known == address).map(|i| Self::Known(i as u8))
    }

    /// What an address is that nobody has a key for, by its account.
    fn of_account(account: &StoredAccount) -> Self {
        let begin = account.data.first_chunk().map_or(0, |begin| u64::from_be_bytes(*begin));
        let is_it = |(program, begins, ..): &(Key, u64, Kind, &str)| *program == account.owner && *begins == begin;
        let known = KNOWN.iter().position(is_it).filter(|_| begin != 0);
        known.map_or(Self::Program, |i| Self::Known(i as u8))
    }

    /// What an address is that holds nothing.
    fn of(address: &Key, account: Option<&StoredAccount>) -> Self {
        Self::known(address).unwrap_or_else(|| match account {
            account if is_on_curve(address) => Self::with_key(account),
            Some(account) => Self::of_account(account),
            None => Self::Program,
        })
    }

    /// What an address is that somebody can have a key for. It is never a pool, whatever its account says: who has
    /// the key can send away what it holds.
    fn with_key(account: Option<&StoredAccount>) -> Self {
        match account {
            Some(account) if account.owner != SYSTEM_PROGRAM_ID => Self::Program,
            _ => Self::Wallet,
        }
    }

    pub fn kind(self) -> Kind {
        match self {
            Self::Wallet => Kind::Wallet,
            Self::Program => Kind::Program,
            Self::Known(i) => KNOWN[usize::from(i)].2,
        }
    }

    pub fn name(self) -> Option<&'static str> {
        match self {
            Self::Known(i) => Some(KNOWN[usize::from(i)].3),
            _ => None,
        }
    }
}

/// The largest come first, and of two with the same amount the one with the lower address.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Holder {
    pub owner: Key,
    /// In all of its token accounts together.
    pub amount: u64,
    /// So many of them have something in them.
    pub accounts: u32,
    pub what: What,
}

/// What a count needs to know of the mint.
#[derive(Debug, Clone, Copy)]
pub struct MintFacts {
    pub program: Key,
    pub decimals: u8,
    pub supply: u64,
}

/// The owners of a coin at one slot.
#[derive(Debug)]
pub struct Count {
    pub slot: u64,
    pub mint: MintFacts,
    /// Whether nobody is missing and every amount is right.
    pub complete: bool,
    /// Set if there are more token accounts than these, all of them smaller. They are not counted.
    pub stopped_at: Option<usize>,
    /// All token accounts. `None` if there are too many, or if not all of the empty ones are listed.
    pub accounts: Option<usize>,
    /// All that have something, pools and locks too.
    pub owners: Vec<Holder>,
    /// The places of those that are no holders: pools, locks and dead ends.
    aside: Vec<u32>,
    /// What the first holders have together, for each number of [`TOP`].
    pub top: [u128; 4],
    pub pools: u128,
    pub locked: u128,
    pub burned: u128,
}

impl Count {
    pub fn holders(&self) -> usize {
        self.owners.len() - self.aside.len()
    }

    /// The largest holder has rank 1. `None` if the owner at this place is no holder.
    pub fn rank(&self, place: usize) -> Option<usize> {
        let before = self.aside.binary_search(&(place as u32)).err()?;
        Some(place - before + 1)
    }

    /// The place right behind the holder with this rank, or the end if there are fewer. For rank 0 it is the first.
    pub fn place_behind_rank(&self, rank: usize) -> usize {
        let end = self.owners.len();
        // Everything that is no holder moves those behind it on by one.
        let behind = |behind: usize, aside: &u32| behind + usize::from((*aside as usize) < behind);
        self.aside.iter().fold(rank.min(end), behind).min(end)
    }

    /// The places of these owners. `None` for one that has nothing.
    pub fn places(&self, owners: &[Key]) -> Vec<Option<usize>> {
        let asked: HashSet<&Key> = owners.iter().collect();
        let places = self.owners.iter().enumerate().filter(|(_, holder)| asked.contains(&holder.owner));
        let places: HashMap<&Key, usize> = places.map(|(place, holder)| (&holder.owner, place)).collect();
        owners.iter().map(|owner| places.get(owner).copied()).collect()
    }

    /// The place behind an owner that had this amount, whatever it has now.
    pub fn place_behind(&self, amount: u64, owner: &Key) -> usize {
        let last = (Reverse(amount), *owner);
        self.owners.partition_point(|other| (Reverse(other.amount), other.owner) <= last)
    }
}

/// The token accounts of a mint, put together by owner.
#[derive(Default)]
struct Sums {
    owners: Vec<Holder>,
    places: KeyMap<u32>,
    /// Token accounts with something in them.
    filled: usize,
    /// There are more of them.
    is_cut: bool,
    empty: Option<usize>,
    amount: u128,
    /// There is a token account that owns itself.
    owns_itself: bool,
}

impl Sums {
    fn add(&mut self, account: &TokenAccount) {
        self.filled += 1;
        self.amount += u128::from(account.amount);
        self.owns_itself |= account.key == account.owner;
        let next = self.owners.len() as u32;
        let place = *self.places.entry(account.owner).or_insert(next);
        if place == next {
            let (owner, what) = (account.owner, What::Wallet);
            self.owners.push(Holder { owner, amount: 0, accounts: 0, what });
        }
        let holder = &mut self.owners[place as usize];
        holder.amount = holder.amount.saturating_add(account.amount);
        holder.accounts += 1;
    }
}

/// An entry of the index by mint.
struct TokenAccount {
    key: Key,
    owner: Key,
    amount: u64,
}

impl TokenAccount {
    fn of((key, value): &(Box<[u8]>, Box<[u8]>)) -> Result<Self> {
        let owner = value.first_chunk().context("a wrong entry in the index by mint")?;
        Ok(Self {
            key: key[40..].try_into().context("a wrong key in the index by mint")?,
            owner: *owner,
            amount: !u64::from_be_bytes(key[32..40].try_into().unwrap()),
        })
    }
}

/// What an owner is, and what its account says.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct OwnerAccount {
    pub what: What,
    /// `None` if there is no such account.
    pub program: Option<Key>,
    /// `None` if it is in doubt at this moment.
    pub lamports: Option<u64>,
}

impl Picture<'_> {
    /// Counts who holds the coins of a mint. `None` if that takes more looks or more time than there is.
    pub fn count_holders(&self, mint: &Key, facts: MintFacts, most: &Most) -> Result<Option<Count>> {
        let Some(mut sums) = self.sum_up(mint, false, most)? else {
            return Ok(None);
        };
        let supply = u128::from(facts.supply);
        // Wrapped SOL has no supply.
        let adds_up = |sums: &Sums| sums.amount == supply || *mint == WRAPPED_SOL_MINT;
        let mut complete = !sums.is_cut && adds_up(&sums);
        if !complete && !sums.is_cut && sums.filled <= MOST_CHECKED {
            let Some(checked) = self.sum_up(mint, true, most)? else {
                return Ok(None);
            };
            sums = checked;
            // Token-2022 can keep back a part of what is sent, or hide an amount. Then there is less to be seen.
            let may_be_less = facts.program == TOKEN_2022_PROGRAM_ID && sums.amount < supply;
            complete = adds_up(&sums) || may_be_less;
        }
        self.tell_apart(mint, &mut sums)?;

        let Sums { mut owners, filled, is_cut, empty, .. } = sums;
        let order = |a: &Holder, b: &Holder| (Reverse(a.amount), a.owner).cmp(&(Reverse(b.amount), b.owner));
        look_pool().install(|| owners.par_sort_unstable_by(order));
        let mut count = Count {
            slot: self.slot,
            mint: facts,
            complete,
            stopped_at: is_cut.then_some(filled),
            accounts: empty.filter(|_| !is_cut).map(|empty| filled + empty),
            owners,
            aside: Vec::new(),
            top: [0; 4],
            pools: 0,
            locked: 0,
            burned: 0,
        };
        for (place, owner) in count.owners.iter().enumerate() {
            let amount = u128::from(owner.amount);
            let sum = match owner.what.kind() {
                Kind::Pool => &mut count.pools,
                Kind::Locked => &mut count.locked,
                Kind::Burned => &mut count.burned,
                Kind::Wallet | Kind::Program => {
                    let before = place - count.aside.len();
                    let tops = count.top.iter_mut().zip(TOP).filter(|(_, most)| before < *most);
                    tops.for_each(|(sum, _)| *sum += amount);
                    continue;
                }
            };
            *sum += amount;
            count.aside.push(place as u32);
        }
        Ok(Some(count))
    }

    /// Goes through the index by mint. If the accounts are to be `checked`, an entry that an older version of an
    /// account has left behind counts for nothing.
    fn sum_up(&self, mint: &Key, checked: bool, most: &Most) -> Result<Option<Sums>> {
        let mut sums = Sums::default();
        let mut entries = self.entries(Index::Mints, mint, mint, Direction::Forward)?;
        let mut looks = 0;
        let mut enough = || {
            looks += 1;
            looks > most.looks || looks % LOOK_AT_ONCE == 0 && most.is_over()
        };
        let mut some_are_empty = false;
        while !some_are_empty && !sums.is_cut {
            let mut part = Vec::with_capacity(READ_AT_ONCE);
            for entry in entries.by_ref() {
                let account = TokenAccount::of(&entry?)?;
                if enough() {
                    return Ok(None);
                }
                some_are_empty = account.amount == 0;
                sums.is_cut = !some_are_empty && sums.filled + part.len() == MOST_COUNTED;
                if some_are_empty || sums.is_cut {
                    break;
                }
                part.push(account);
                if part.len() == READ_AT_ONCE {
                    break;
                }
            }
            if part.is_empty() {
                break;
            }
            if checked {
                let keys: Vec<Key> = part.iter().map(|account| account.key).collect();
                let rows = self.accounts(&keys, |row| row.lamports > 0)?;
                let mut rows = rows.iter();
                part.retain(|account| {
                    let row = rows.next().and_then(Option::as_ref);
                    let now = row.and_then(|row| parse_token_account_meta(&row.owner, &row.data));
                    now.is_some_and(|now| (now.0, now.1, now.2) == (*mint, account.owner, account.amount))
                });
            }
            part.iter().for_each(|account| sums.add(account));
        }
        if self.knows_empty && !sums.is_cut {
            let mut empty = usize::from(some_are_empty);
            for entry in entries {
                entry?;
                if enough() {
                    return Ok(None);
                }
                empty += 1;
                if empty > MOST_COUNTED {
                    break;
                }
            }
            sums.empty = Some(empty).filter(|empty| *empty <= MOST_COUNTED);
        }
        Ok(Some(sums))
    }

    /// Finds out what every owner is.
    fn tell_apart(&self, mint: &Key, sums: &mut Sums) -> Result<()> {
        for (program, mint_at, vault_at) in VAULTS {
            // The token accounts of Streamflow own themselves. Where nobody does that, there is no lock.
            if *program == STREAMFLOW && !sums.owns_itself {
                continue;
            }
            let of_mint = (*mint_at, mint.to_vec());
            let wanted = Wanted { program: *program, memcmp: vec![of_mint], ..Wanted::default() };
            let found = self.page(&wanted, None, &Most::everything())?;
            let vaults = found.rows.iter().filter_map(|(_, row)| address_in(&row.data, *vault_at).copied());
            let vaults: Vec<Key> = vaults.collect();
            let rows = self.accounts(&vaults, |row| row.data.get(..32) == Some(&mint[..]))?;
            for row in rows.iter().flatten() {
                let owner = address_in(&row.data, 32).and_then(|owner| sums.places.get(owner));
                if let (Some(place), Some(what)) = (owner, What::known(program)) {
                    sums.owners[*place as usize].what = what;
                }
            }
        }
        let by_address = |owner: &mut Holder| {
            if owner.what == What::Wallet {
                let by_key = || if is_on_curve(&owner.owner) { What::Wallet } else { What::Program };
                owner.what = What::known(&owner.owner).unwrap_or_else(by_key);
            }
        };
        look_pool().install(|| sums.owners.par_iter_mut().with_min_len(64).for_each(by_address));

        // The account of an address that nobody has a key for can say more.
        let open: Vec<usize> = (0..sums.owners.len()).filter(|i| sums.owners[*i].what == What::Program).collect();
        for part in open.chunks(READ_AT_ONCE) {
            let keys: Vec<Key> = part.iter().map(|i| sums.owners[*i].owner).collect();
            for (i, row) in part.iter().zip(self.accounts(&keys, |row| row.lamports > 0)?) {
                sums.owners[*i].what = row.as_ref().map_or(What::Program, What::of_account);
            }
        }
        Ok(())
    }

    /// What the accounts of these owners say, and what the owners are. `None` with one that is in no count.
    pub fn owner_accounts(&self, owners: &[(Key, Option<What>)]) -> Result<Vec<OwnerAccount>> {
        let keys: Vec<Key> = owners.iter().map(|(owner, _)| *owner).collect();
        let rows = owners.iter().zip(self.accounts(&keys, |_| true)?);
        let account = |((key, what), row): (&(Key, Option<What>), Option<StoredAccount>)| {
            let is_right = self.is_right(key, row.as_ref());
            let row = row.filter(|row| row.lamports > 0);
            OwnerAccount {
                what: match what {
                    // A count does not look at the accounts of all wallets, there are too many.
                    Some(What::Wallet) => What::with_key(row.as_ref()),
                    Some(what) => *what,
                    None => What::of(key, row.as_ref()),
                },
                program: row.as_ref().map(|row| row.owner),
                lamports: is_right.then_some(row.map_or(0, |row| row.lamports)),
            }
        };
        Ok(rows.map(account).collect())
    }
}

#[cfg(test)]
#[path = "holders/tests.rs"]
mod tests;
