//! Who holds a coin: its token accounts, put together by owner.
//!
//! The index by mint has the amount and the owner of every token account, so the accounts themselves are not read.
//! That it is right shows in the sum: what all accounts have together is the supply of the mint. Only if it is not,
//! every account is looked at. Then also the fees come to light that a mint of Token-2022 can take: they stay in the
//! accounts that got the coins, and nobody holds them.
//!
//! What lies in a pool, in a lock or at a dead address is held by nobody, so it does not count among the holders.
//! Some of these show by the program that their account belongs to, others are known by their address, and the vaults
//! of the rest are named in the accounts of their program.

use super::fields::address_in;
use super::lists::Index;
use super::programs::{look_pool, LOOK_AT_ONCE, READ_AT_ONCE};
use super::*;
use crate::curve::is_on_curve;
use crate::rpc::units::entries;
use crate::types::INCINERATOR_ID;
use serde::Serialize;
use std::cmp::Reverse;

/// So many token accounts with something in them are counted, the largest first, and as many empty ones.
const MOST_COUNTED: usize = if cfg!(test) { 40 } else { 1_000_000 };
/// If their sum is not the supply, up to so many are looked at one by one.
const MOST_CHECKED: usize = if cfg!(test) { 30 } else { 100_000 };
/// Of so many owners that nobody has a key for the accounts are read, the largest first. Some coins have hundreds of
/// thousands. That would take half a minute, and those behind hold next to nothing.
const MOST_ASKED: usize = if cfg!(test) { 6 } else { 20_000 };
/// How much the first so many holders have together is part of a count.
pub const TOP: [usize; 4] = [10, 50, 100, 1_000];
/// The year 10000. A lock that ends later has no end.
const NEVER: u64 = 253_402_300_800;

const STREAMFLOW: Key = decode_base58_32("strmRqUCoQUgGUan5YhzUZa6KqdzwX5L6FpUxfmKg5m");
const JUPITER_LOCK: Key = decode_base58_32("LocpQgucEQHbqNABEYvBvwoxCPsSbG91A1QaQhQQqjn");
const TOKEN_VESTING: Key = decode_base58_32("vesFcnNXtfS9JMtspbe9SkMJiRiSPwsywuWMjYwxQ2K");
const OUR_AMM: Key = decode_base58_32("PLafnwrJGwLXdytfQE37dTrVnjRii9gbGUkt88ioFqm");

const PUMP_FEES: &str = "pump.fun fees";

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

/// Pools, locks and dead ends, and who else has a name. An owner is one of them if this is its address, or if its
/// account belongs to this program and begins with these eight bytes. Only the program itself can have written them,
/// so nobody makes his own address look like a pool by giving its account away.
const KNOWN: &[(Key, u64, Kind, &str)] = &[
    (decode_base58_32("6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P"), 0x17b7f83760d8ac60, Kind::Pool, "pump.fun"),
    (decode_base58_32("pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA"), 0xf19a6d0411b16dbc, Kind::Pool, "PumpSwap"),
    (decode_base58_32("CAMMCzo5YL8w4VFF8KVHrK22GGUsp5VTaW7grrKgrWqK"), 0xf7ede3f5d7c3de46, Kind::Pool, "Raydium CLMM"),
    (decode_base58_32("LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo"), 0x210b3162b565b10d, Kind::Pool, "Meteora DLMM"),
    // The coins of these pools lie in vaults that have a program of their own.
    (decode_base58_32("24Uqj9JCLxUeoC3hGfh5W3s9FM9uCHDS2SG3LYwBpyTi"), 0xd308e82b02987577, Kind::Pool, "Meteora DAMM v1"),
    (decode_base58_32("whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc"), 0x3f95d10ce1806309, Kind::Pool, "Orca Whirlpool"),
    (decode_base58_32("MoonCVVNZFSYkqNXP6bxHLPL6QQJiMagDL3qcqUQTrG"), 0x085b531c84d8f816, Kind::Pool, "Moonshot"),
    (JUPITER_LOCK, 0xf477b704497487c3, Kind::Locked, "Jupiter Lock"),
    (TOKEN_VESTING, 0x6495428a5fc880f1, Kind::Locked, "Token vesting"),
    (decode_base58_32("magnaSHyv8zzKJJmr8NSz5JXmtdGDTTFPEADmvNAwbj"), 0xada3caff2008dbf1, Kind::Locked, "Magna"),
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
    // pump.fun gets its fees in the coin that others are paired with. These can be sold, so they count as holders.
    (decode_base58_32("pfeeUxB6jkeY1Hxd7CsFCAjcbHA9rWtchMGdZ6VojVZ"), 0x99a64790b3bd89fb, Kind::Program, PUMP_FEES),
    (decode_base58_32("CebN5WGQ4jvEPvsVU4EoHEpgzq1VV7AbicfhtW4xC9iM"), 0, Kind::Program, PUMP_FEES),
    (decode_base58_32("62qc2CNXwrYqQScmEdiZFFAnJR262PxWEuNQtxfafNgV"), 0, Kind::Program, PUMP_FEES),
    (decode_base58_32("7VtfL8fvgNfhz17qKRMjzQEXgbdpnHHHQRh54R9jP2RJ"), 0, Kind::Program, PUMP_FEES),
    (decode_base58_32("7hTckgnGnLQR6sdH7YkqFTAA7VwTfYFaZ6EhEsU3saCX"), 0, Kind::Program, PUMP_FEES),
    (decode_base58_32("9rPYyANsfQZw3DnDmKE3YCQF5E8oD89UXoHn9JFEhJUz"), 0, Kind::Program, PUMP_FEES),
    (decode_base58_32("AVmoTthdrX6tKt4nDjco2D775W2YK3sDhxPcMmzUAmTY"), 0, Kind::Program, PUMP_FEES),
    (decode_base58_32("FWsW1xNtWscwNmKv6wVsU1iTzRN6wmmk3MjxRP5tT7hz"), 0, Kind::Program, PUMP_FEES),
    (decode_base58_32("G5UZAVbAf46s7cKWoyKu8kYTip9DGTpbLZ2qa9Aq69dP"), 0, Kind::Program, PUMP_FEES),
    (decode_base58_32("JCRGumoE9Qi5BBgULTgdgTLjSgkCMSbF62ZZfGs84JeU"), 0, Kind::Program, PUMP_FEES),
    (decode_base58_32("2aSWZ3QXsNLVVBr1UB1HxSw7sqMRR2pv2qa5ohsTi5Gp"), 0, Kind::Program, PUMP_FEES),
    (decode_base58_32("3Mqk6qHEj7r3TFNFYjCP85a5venbp2mefYQTSKVVchBC"), 0, Kind::Program, PUMP_FEES),
    (decode_base58_32("A3cm36KqisUXVTSRCK6VQ7kvXLene4gsbQedhcd5MujQ"), 0, Kind::Program, PUMP_FEES),
    (decode_base58_32("BWNNnhN6id5j71h5wfkzmXjnV2fgF9zA61FqGJJjnakw"), 0, Kind::Program, PUMP_FEES),
    (decode_base58_32("DrcDxWxLi3i7Yd7cTyCyd44DE7pwS9BvFxSsPx1c7XTv"), 0, Kind::Program, PUMP_FEES),
    (decode_base58_32("EAN7utdjyxhKVaqA69DRyxW5ffBhnidRZfifmfhwUgPm"), 0, Kind::Program, PUMP_FEES),
    (decode_base58_32("Eh7hTLi6iMbT55jAEYVgtN5QaSb6z9Ytzwxs2LGG5qg4"), 0, Kind::Program, PUMP_FEES),
    (decode_base58_32("Fso3Ggq2Um1pQT6Uzq8wDicgRh62vANYZUT8uqJd2fXh"), 0, Kind::Program, PUMP_FEES),
];

/// Where the accounts of a program have a mint, and the token account that holds it for them. The owner of that one
/// does not show what it is. All these places are in the table of `fields.rs`.
const VAULTS: &[(Key, usize, usize)] = &[(OUR_AMM, 16, 80), (OUR_AMM, 48, 112), (STREAMFLOW, 177, 209)];

/// Where the contracts that hold the locked coins themselves have the mint.
const LOCKED_MINT: usize = 40;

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

/// What the contract of a lock says. Times are in seconds.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Terms {
    pub contract: Key,
    /// When the first coins become free, and when the last ones do. `None` if that has no end or nobody knows it.
    pub from: Option<u64>,
    pub until: Option<u64>,
    /// Whether the sender or the recipient can end it before. `None` if we do not know where that stands.
    pub cancelable: Option<bool>,
}

impl Terms {
    /// `None` if we cannot read the contracts of this program. The places are right: by them nobody has taken more than
    /// was free, in a thousand contracts of each program.
    fn of(contract: &Key, account: &StoredAccount) -> Option<Self> {
        let number = |at: usize| Some(u64::from_le_bytes(*account.data.get(at..)?.first_chunk()?));
        let flag = |at: usize| account.data.get(at).map(|flag| *flag != 0);
        let (canceled, from, until, cancelable) = match account.owner {
            STREAMFLOW => {
                let (canceled, end, start, period) = (number(25)?, number(33)?, number(409)?, number(425)?);
                let (cliff, at_cliff) = (number(441)?, number(449)?);
                let (by_sender, by_recipient, with_new_rate) = (flag(457)?, flag(458)?, flag(540)?);
                let (paused_at, paused_for) = (number(672)?, number(680)?);
                let begin = start.max(cliff);
                let from = if at_cliff > 0 { begin } else { begin.saturating_add(period) };
                // Nobody knows how long a break takes.
                let until = if paused_at > 0 || paused_for > 0 { NEVER } else { end };
                // Whoever can change the rate can free everything at once.
                (canceled, from, until, Some(by_sender || by_recipient || with_new_rate))
            }
            JUPITER_LOCK => {
                let (by_whom, canceled) = (flag(138)?, number(200)?);
                let (cliff, period, at_cliff) = (number(144)?, number(152)?, number(160)?);
                let (per_period, periods) = (number(168)?, number(176)?);
                let from = if at_cliff > 0 { cliff } else { cliff.saturating_add(period) };
                let periods = if per_period > 0 { periods } else { 0 };
                (canceled, from, cliff.saturating_add(period.saturating_mul(periods)), Some(by_whom))
            }
            TOKEN_VESTING => {
                // If the coins become free in parts, the time of the first one stands behind the number of parts.
                let (end, is_in_parts) = (number(88)?, account.data.get(96..100)? != [0; 4]);
                (0, if is_in_parts { number(100)? } else { end }, end, None)
            }
            _ => return None,
        };
        let (from, until) = if canceled > 0 { (canceled, canceled) } else { (from.min(until), until) };
        let time = |at: u64| (until < NEVER).then_some(at);
        Some(Self { contract: *contract, from: time(from), until: time(until), cancelable })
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

/// The extensions of Token-2022 for a fee that stays in the account that gets the coins. From there anybody can move
/// it into the mint, and who may take it out does so in either place.
const FEE_CONFIG: u16 = 1;
const FEE_AMOUNT: u16 = 2;

/// The fees that lie in an account, or `None` if its mint takes none. An amount begins at `at` in the extension.
fn fees_in(account: &StoredAccount, kind: u16, at: usize) -> Option<u64> {
    let (_, fees) = entries(account).find(|(of, _)| *of == kind)?;
    Some(u64::from_le_bytes(*fees.get(at..)?.first_chunk()?))
}

/// What a count needs to know of the mint.
#[derive(Debug, Clone, Copy)]
pub struct MintFacts {
    pub decimals: u8,
    pub supply: u64,
    /// The fees that lie in the mint, or `None` if it takes none.
    fees: Option<u64>,
}

impl MintFacts {
    pub fn of(mint: &StoredAccount, decimals: u8, supply: u64) -> Self {
        Self { decimals, supply, fees: fees_in(mint, FEE_CONFIG, 64) }
    }
}

/// The owners of a coin at one slot.
#[derive(Debug)]
pub struct Count {
    pub slot: u64,
    pub mint: MintFacts,
    /// Whether nobody is missing and every amount is right: together they are the supply.
    pub complete: bool,
    /// Set if there are more token accounts than these, all of them smaller. They are not counted.
    pub stopped_at: Option<usize>,
    /// All token accounts. `None` if there are too many, or if not all of the empty ones are listed.
    pub accounts: Option<usize>,
    /// All that have something, pools and locks too.
    pub owners: Vec<Holder>,
    /// The places of those that are no holders: pools, locks and dead ends.
    aside: Vec<u32>,
    /// What the contracts of the locks say, by the owner of the locked coins.
    pub terms: KeyMap<Terms>,
    /// What the first holders have together, for each number of [`TOP`].
    pub top: [u128; 4],
    pub pools: u128,
    pub locked: u128,
    pub burned: u128,
    /// Fees of the coin itself that nobody has collected yet.
    pub withheld: u128,
    /// So much of the supply is in none of the accounts that were counted.
    pub missing: u128,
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
    /// `None` if there are too many.
    empty: Option<usize>,
    amount: u128,
    /// The fees in the accounts that were looked at.
    fees: u128,
    /// There is a token account that owns itself.
    owns_itself: bool,
    terms: KeyMap<Terms>,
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

/// A look at every account, for the case that the entries do not add up.
#[derive(Clone, Copy)]
struct Check {
    /// Those that have nothing too.
    with_empty: bool,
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
        let Some(mut sums) = self.sum_up(mint, None, most)? else {
            return Ok(None);
        };
        let in_mint = u128::from(facts.fees.unwrap_or(0));
        // Less than 0 if there is more than the supply. Wrapped SOL has none.
        let missing = |sums: &Sums| match *mint {
            WRAPPED_SOL_MINT => 0,
            _ => i128::from(facts.supply) - (sums.amount + sums.fees + in_mint) as i128,
        };
        // A fee can also lie in an account that has nothing else.
        let with_empty = facts.fees.is_some();
        let empty = if with_empty { sums.empty.unwrap_or(MOST_COUNTED) } else { 0 };
        if !sums.is_cut && missing(&sums) != 0 && sums.filled + empty <= MOST_CHECKED {
            // If there is no time for it, the answer says that something is missing.
            if let Some(checked) = self.sum_up(mint, Some(Check { with_empty }), most)? {
                sums = checked;
            }
        }
        let (withheld, missing) = (sums.fees + in_mint, missing(&sums));
        self.tell_apart(mint, &mut sums)?;

        let Sums { mut owners, filled, is_cut, empty, terms, .. } = sums;
        let order = |a: &Holder, b: &Holder| (Reverse(a.amount), a.owner).cmp(&(Reverse(b.amount), b.owner));
        look_pool().install(|| owners.par_sort_unstable_by(order));
        let mut count = Count {
            slot: self.slot,
            mint: facts,
            complete: !is_cut && missing == 0,
            stopped_at: is_cut.then_some(filled),
            accounts: empty.filter(|_| !is_cut && self.knows_empty).map(|empty| filled + empty),
            owners,
            aside: Vec::new(),
            terms,
            top: [0; 4],
            pools: 0,
            locked: 0,
            burned: 0,
            withheld,
            missing: missing.max(0) as u128,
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

    /// Goes through the index by mint.
    fn sum_up(&self, mint: &Key, check: Option<Check>, most: &Most) -> Result<Option<Sums>> {
        let mut sums = Sums { empty: Some(0), ..Sums::default() };
        let mut entries = self.entries(Index::Mints, mint, mint, Direction::Forward)?;
        let (mut looks, mut is_over) = (0, false);
        while !is_over {
            let mut part = Vec::with_capacity(READ_AT_ONCE);
            for entry in entries.by_ref().take(READ_AT_ONCE) {
                looks += 1;
                if looks > most.looks || looks % LOOK_AT_ONCE == 0 && most.is_over() {
                    return Ok(None);
                }
                part.push(TokenAccount::of(&entry?)?);
            }
            is_over = part.len() < READ_AT_ONCE;
            if let Some(Check { with_empty }) = check {
                if most.is_over() {
                    return Ok(None);
                }
                let filled = part.partition_point(|account| account.amount > 0);
                let empty = if with_empty { Vec::new() } else { part.split_off(filled) };
                sums.fees += self.check(mint, &mut part)?;
                part.extend(empty);
            }
            for account in &part {
                match (account.amount, sums.empty) {
                    (0, Some(empty)) if empty < MOST_COUNTED => sums.empty = Some(empty + 1),
                    (1.., _) if sums.filled < MOST_COUNTED => sums.add(account),
                    (amount, _) => {
                        sums.is_cut = amount > 0;
                        sums.empty = None;
                        is_over = true;
                        break;
                    }
                }
            }
        }
        Ok(Some(sums))
    }

    /// Looks at the accounts of these entries, and says how much lies in them as fees. An entry that an older version
    /// of an account has left behind is taken out.
    fn check(&self, mint: &Key, part: &mut Vec<TokenAccount>) -> Result<u128> {
        let keys: Vec<Key> = part.iter().map(|account| account.key).collect();
        let rows = self.accounts(&keys, |row| row.lamports > 0)?;
        let (mut rows, mut fees) = (rows.iter(), 0);
        part.retain(|account| {
            let row = rows.next().and_then(Option::as_ref);
            let now = row.and_then(|row| parse_token_account_meta(&row.owner, &row.data));
            let is_right = now.is_some_and(|now| (now.0, now.1, now.2) == (*mint, account.owner, account.amount));
            let of_it = row.filter(|_| is_right).and_then(|row| fees_in(row, FEE_AMOUNT, 0));
            fees += u128::from(of_it.unwrap_or(0));
            is_right
        });
        Ok(fees)
    }

    /// Finds out what every owner is, and what the contracts of the locks say.
    fn tell_apart(&self, mint: &Key, sums: &mut Sums) -> Result<()> {
        for (program, mint_at, vault_at) in VAULTS {
            // The token accounts of Streamflow own themselves. Where nobody does that, there is no lock.
            if *program == STREAMFLOW && !sums.owns_itself {
                continue;
            }
            let of_mint = (*mint_at, mint.to_vec());
            let wanted = Wanted { program: *program, memcmp: vec![of_mint], ..Wanted::default() };
            let found = self.page(&wanted, None, &Most::everything())?;
            let vaults = found.rows.iter().filter_map(|(contract, row)| {
                Some((*address_in(&row.data, *vault_at)?, Terms::of(contract, row)))
            });
            let (vaults, terms): (Vec<Key>, Vec<_>) = vaults.unzip();
            let rows = self.accounts(&vaults, |row| row.data.get(..32) == Some(&mint[..]))?;
            for (row, terms) in rows.iter().zip(terms) {
                let Some(owner) = row.as_ref().and_then(|row| address_in(&row.data, 32)) else {
                    continue;
                };
                if let (Some(place), Some(what)) = (sums.places.get(owner), What::known(program)) {
                    sums.owners[*place as usize].what = what;
                    sums.terms.extend(terms.map(|terms| (*owner, terms)));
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

        // The account of an address that nobody has a key for can say more. The owners still stand in the order of
        // their largest accounts.
        let open = (0..sums.owners.len()).filter(|i| sums.owners[*i].what == What::Program);
        let open: Vec<usize> = open.take(MOST_ASKED).collect();
        for part in open.chunks(READ_AT_ONCE) {
            let keys: Vec<Key> = part.iter().map(|i| sums.owners[*i].owner).collect();
            for (i, row) in part.iter().zip(self.accounts(&keys, |row| row.lamports > 0)?) {
                let Some(row) = row else { continue };
                let Holder { owner, what, .. } = &mut sums.owners[*i];
                *what = What::of_account(&row);
                // Whoever sends another coin to a lock does not lock it by that.
                if what.kind() == Kind::Locked && address_in(&row.data, LOCKED_MINT) == Some(mint) {
                    sums.terms.extend(Terms::of(owner, &row).map(|terms| (*owner, terms)));
                }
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
