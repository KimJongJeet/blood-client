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
//!    count, then no other one counts that names the account from the time when it was filled.
//!
//! Of some transactions the engine says nothing. What an account has after one of them is what the next one finds there,
//! and that is held against the end. For what the account had before nobody can vouch, so nothing in front of it counts.

use crate::exact::{Key, KeyMap};
use anyhow::Result;

/// What an account has: its lamports, and what is in it if it is a token account.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub(super) struct Stand {
    pub lamports: u64,
    /// Stands for its mint, its owner and its program. 0 if it is no token account.
    pub purse: u64,
    pub amount: u64,
}

const LAMPORTS: u8 = 1;
const TOKENS: u8 = 2;

impl Stand {
    /// What of it is empty.
    fn empty(&self) -> u8 {
        match (self.lamports, self.amount) {
            (0, _) => LAMPORTS | TOKENS,
            (_, 0) => TOKENS,
            _ => 0,
        }
    }
}

struct Account {
    /// What it has right now. `None` if we do not know, because a transaction was there of which nothing is said.
    now: Option<Stand>,
    broken: bool,
}

/// One account of one transaction.
struct Step {
    account: u32,
    /// What of the account was empty before and is afterwards. `None` if nothing is said of the transaction.
    empty: Option<(u8, u8)>,
}

struct Tx {
    /// Behind its last step.
    end: usize,
    fits: bool,
}

/// Goes through the transactions of a window.
#[derive(Default)]
pub(super) struct Judge {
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
        self.accounts.push(Account { now: stand, broken: false });
    }

    /// The next transaction, with what every account had before and has afterwards. `fits` is false if something else
    /// about it is not right.
    pub(super) fn hear<'a>(&mut self, stands: impl Iterator<Item = (&'a Key, Stand, Stand)>, fits: bool) {
        for (key, before, after) in stands {
            let Some(&number) = self.numbers.get(key) else { continue };
            let account = &mut self.accounts[number as usize];
            account.broken |= account.now.is_some_and(|now| now != before);
            account.now = Some(after);
            self.steps.push(Step { account: number, empty: Some((before.empty(), after.empty())) });
        }
        self.txs.push(Tx { end: self.steps.len(), fits });
    }

    /// The next one, of which nothing is said. It may have written `keys`.
    pub(super) fn miss<'a>(&mut self, keys: impl Iterator<Item = &'a Key>) {
        for key in keys {
            let Some(&number) = self.numbers.get(key) else { continue };
            self.accounts[number as usize].now = None;
            self.steps.push(Step { account: number, empty: None });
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
        // What of each account is empty behind the transaction that is looked at, from the last one to the first.
        let mut empty = Vec::with_capacity(keys.len());
        for (account, end) in self.accounts.iter_mut().zip(ends(&keys)?) {
            let is_right = account.now.is_some() && account.now == end;
            ended_otherwise += usize::from(!account.broken && !is_right);
            account.broken |= !is_right;
            empty.push(end.unwrap_or_default().empty());
        }

        // What of it is not proven there.
        let mut open = vec![0u8; keys.len()];
        let mut counts = vec![false; self.txs.len()];
        for (number, tx) in self.txs.iter().enumerate().rev() {
            let begin = number.checked_sub(1).map_or(0, |before| self.txs[before].end);
            let steps = &self.steps[begin..tx.end];
            let mut fits = tx.fits;
            for step in steps {
                let account = step.account as usize;
                if let Some((_, after)) = step.empty {
                    open[account] &= !after;
                    empty[account] = after;
                }
                fits &= !self.accounts[account].broken && open[account] == 0;
            }
            counts[number] = fits;
            for step in steps {
                let account = step.account as usize;
                let Some((before, _)) = step.empty else {
                    open[account] = LAMPORTS | TOKENS;
                    continue;
                };
                if !fits {
                    open[account] |= empty[account];
                }
                open[account] &= !before;
                empty[account] = before;
            }
        }
        Ok(Verdict { counts, accounts: keys.len(), torn, ended_otherwise })
    }
}
