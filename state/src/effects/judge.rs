//! Which of the engine's numbers fit the chain.
//!
//! The chain says what every account has at one exact slot and what it has at the next one, and how every transaction in
//! between has ended. What happens in between only the engine says. It counts for a transaction if:
//!
//! 1. The sums of each of its accounts follow each other through the whole window. The first one is that of the exact slot
//!    before, every other one is what the transaction before it has left there, and the last one is that of the next
//!    exact slot. An account for which that does not hold is broken. Mostly somebody else has changed it, a vote for
//!    example, and then nobody can tell whether the engine was right about the rest of it.
//! 2. It takes its fee out of its accounts and nothing else, and it has ended as two peers say.
//! 3. An account that is emptied says nothing any more about what was in it. That has gone to other accounts of the
//!    transaction that has emptied it, and if those are right, it was right as well. So if that transaction does not
//!    count, then no other one counts that names the account from the time when it was filled. The same goes for one that
//!    has just its rent left, or a single coin: programs take out all but that, however much there was.
//! 4. Coins that are burned go nowhere. If an account is emptied that way, everything that has put coins into it or taken
//!    some out since it was filled has to count, and none of those coins may be made in this window.
//!
//! Of some transactions the engine says nothing. What an account has after one of them is what the next one finds there,
//! and that is held against the end. For what the account had before nobody can vouch, so nothing in front of it counts.
//! If it is not even known which accounts were written, that goes for all of them, and a new judge begins behind it.

use crate::exact::{Key, KeyMap};
use crate::solana::Rent;
use anyhow::Result;

/// What an account has: its lamports, and what is in it if it is a token account.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub(super) struct Stand {
    pub lamports: u64,
    /// Stands for its mint, its owner and its program. 0 if it is no token account.
    pub purse: u64,
    pub amount: u64,
}

/// What a transaction has made of an account.
#[derive(Debug, Clone, Copy, Default)]
pub(super) struct Change {
    pub before: Stand,
    pub after: Stand,
    /// The coins that came or went were made or burned there, at least some of them.
    pub made: bool,
}

const LAMPORTS: u8 = 1;
const TOKENS: u8 = 2;

/// An account keeps lamports for each byte of its data and for so many more. For years that was the price of a byte, and
/// old accounts still have as much.
const MORE_BYTES: u64 = 128;
const OLD_PRICE: u64 = 6_960;

/// What of an account is empty around a transaction.
#[derive(Debug, Clone, Copy)]
struct Empty {
    before: u8,
    after: u8,
    /// What it has emptied, or so far that only that is left which has to stay.
    swept: u8,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Coins {
    Same,
    /// What is gone here has come to somebody else, or the other way round.
    Moved,
    Made,
}

struct Account {
    /// What it has right now. `None` if we do not know, because a transaction was there of which nothing is said.
    now: Option<Stand>,
    /// What it had in front of the window is known.
    is_met: bool,
    broken: bool,
}

/// One account of one transaction.
struct Step {
    account: u32,
    /// `None` if nothing is said of the transaction.
    empty: Option<Empty>,
    coins: Coins,
}

struct Tx {
    /// Behind its last step.
    end: usize,
    fits: bool,
}

/// Goes through the transactions of a window.
pub(super) struct Judge {
    price: u64,
    numbers: KeyMap<u32>,
    accounts: Vec<Account>,
    steps: Vec<Step>,
    txs: Vec<Tx>,
}

/// What came of it.
pub(super) struct Verdict {
    /// Whether each transaction counts.
    pub counts: Vec<bool>,
    pub accounts: usize,
    /// Accounts whose sums do not follow each other, and those that do not end like the chain.
    pub torn: usize,
    pub ended_otherwise: usize,
}

impl Judge {
    pub(super) fn new(rent: &Rent) -> Self {
        let price = rent.minimum(1).saturating_sub(rent.minimum(0)).max(1);
        Self { price, numbers: KeyMap::default(), accounts: Vec::new(), steps: Vec::new(), txs: Vec::new() }
    }

    fn empty(&self, before: &Stand, after: &Stand) -> Empty {
        let bits = |lamports: bool, coins: bool| u8::from(lamports) * LAMPORTS + u8::from(coins) * TOKENS;
        let empty = |stand: &Stand| bits(stand.lamports == 0, stand.amount == 0);
        let is_rent = |price: u64| after.lamports % price == 0 && after.lamports / price >= MORE_BYTES;
        let has_rent = after.lamports == 0 || is_rent(self.price) || is_rent(OLD_PRICE);
        Empty {
            before: empty(before),
            after: empty(after),
            swept: bits(
                before.lamports != after.lamports && has_rent,
                before.amount != after.amount && after.amount <= 1,
            ),
        }
    }

    /// Those of `keys` that no transaction has named yet, each of them once.
    pub(super) fn unknown<'a>(&self, keys: impl Iterator<Item = &'a Key>) -> Vec<Key> {
        let mut new: Vec<Key> = keys.filter(|key| !self.numbers.contains_key(*key)).copied().collect();
        new.sort_unstable();
        new.dedup();
        new
    }

    /// An account with what it has at the exact slot in front of the window. `None` if that is not known.
    pub(super) fn meet(&mut self, key: Key, stand: Option<Stand>) {
        self.numbers.insert(key, self.accounts.len() as u32);
        self.accounts.push(Account { now: stand, is_met: stand.is_some(), broken: false });
    }

    /// The next transaction, with what it has made of every account. `fits` is false if something else about it is not
    /// right.
    pub(super) fn hear<'a>(&mut self, changes: impl Iterator<Item = (&'a Key, Change)>, fits: bool) {
        for (key, Change { before, after, made }) in changes {
            let Some(&number) = self.numbers.get(key) else { continue };
            let empty = Some(self.empty(&before, &after));
            let account = &mut self.accounts[number as usize];
            account.broken |= account.now.is_some_and(|now| now != before);
            account.now = Some(after);
            let coins = match before.amount == after.amount {
                true => Coins::Same,
                false if made => Coins::Made,
                false => Coins::Moved,
            };
            self.steps.push(Step { account: number, empty, coins });
        }
        self.txs.push(Tx { end: self.steps.len(), fits });
    }

    /// The next one, of which nothing is said. It may have written `keys`.
    pub(super) fn miss<'a>(&mut self, keys: impl Iterator<Item = &'a Key>) {
        for key in keys {
            let Some(&number) = self.numbers.get(key) else { continue };
            self.accounts[number as usize].now = None;
            self.steps.push(Step { account: number, empty: None, coins: Coins::Same });
        }
        self.txs.push(Tx { end: self.steps.len(), fits: false });
    }

    /// The window is over. `ends` gives what the accounts have at the exact slot behind it.
    pub(super) fn verdict(mut self, ends: impl FnOnce(&[Key]) -> Result<Vec<Option<Stand>>>) -> Result<Verdict> {
        let mut keys = vec![[0; 32]; self.accounts.len()];
        for (key, number) in &self.numbers {
            keys[*number as usize] = *key;
        }
        let torn = self.accounts.iter().filter(|account| account.broken).count();
        let mut ended_otherwise = 0;
        for (account, end) in self.accounts.iter_mut().zip(ends(&keys)?) {
            let is_right = account.now.is_some() && account.now == end;
            ended_otherwise += usize::from(!account.broken && !is_right);
            account.broken |= !is_right;
        }
        let mut counts = self.look_back();
        while self.put_out_burns(&counts) {
            counts = self.look_back();
        }
        Ok(Verdict { counts, accounts: keys.len(), torn, ended_otherwise })
    }

    /// Goes from the last transaction to the first one and says which of them count.
    fn look_back(&self) -> Vec<bool> {
        // What of each account is not proven behind the transaction that is looked at.
        let mut open = vec![0u8; self.accounts.len()];
        let mut counts = vec![false; self.txs.len()];
        for (number, tx) in self.txs.iter().enumerate().rev() {
            let begin = number.checked_sub(1).map_or(0, |before| self.txs[before].end);
            let steps = &self.steps[begin..tx.end];
            let mut fits = tx.fits;
            for step in steps {
                let account = step.account as usize;
                open[account] &= !step.empty.map_or(0, |empty| empty.after);
                fits &= !self.accounts[account].broken && open[account] == 0;
            }
            counts[number] = fits;
            for step in steps {
                let open = &mut open[step.account as usize];
                let Some(empty) = step.empty else {
                    *open = LAMPORTS | TOKENS;
                    continue;
                };
                if !fits {
                    *open |= empty.swept;
                }
                *open &= !empty.before;
            }
        }
        counts
    }

    /// Goes from the first transaction to the last one and looks where all coins of an account are burned. Those that
    /// do not count for the fourth reason fit no longer. Says whether there were any.
    fn put_out_burns(&mut self, counts: &[bool]) -> bool {
        // Whether nobody can vouch for the number of coins in each account.
        let mut open: Vec<bool> = self.accounts.iter().map(|account| !account.is_met).collect();
        let (mut begin, mut found) = (0, false);
        for (tx, counts) in self.txs.iter_mut().zip(counts) {
            for step in &self.steps[begin..tx.end] {
                let open = &mut open[step.account as usize];
                let Some(empty) = step.empty else {
                    *open = true;
                    continue;
                };
                *open &= empty.before & TOKENS == 0;
                if step.coins == Coins::Made && empty.swept & TOKENS != 0 && *open && *counts {
                    (tx.fits, found) = (false, true);
                }
                *open |= step.coins == Coins::Made || (step.coins == Coins::Moved && !counts);
            }
            begin = tx.end;
        }
        found
    }
}
