//! Which of the engine's numbers fit the chain.
//!
//! The chain says what every account has at one exact slot and what it has at the next one, and how every transaction in
//! between has ended. What happens in between only the engine says. It counts for a transaction if:
//!
//! 1. The sums of each of its accounts follow each other through the whole window. The first one is that of the exact slot
//!    before, every other one is what the transaction before it has left there, and the last one is that of the next
//!    exact slot. An account for which that does not hold is broken. Mostly somebody else has changed it, a vote for
//!    example or the fees of a block, and then nobody can tell whether the engine was right about the rest of it.
//! 2. It takes its fee out of its accounts and nothing else, and it has ended as the peers say. If they say that it has
//!    failed, then the first account has paid the fee, and nothing else has happened. That is so whatever the engine says
//!    of it, even if that is nothing. So it leaves nothing in doubt.
//! 3. An account that is emptied says nothing any more about what was in it. That has gone to other accounts of the
//!    transaction that has emptied it, and if all are right that it can write to, it was right as well. If one is not,
//!    then nothing counts that names the emptied account from the time when it was filled. The same goes for one that has
//!    just its rent left, or a single coin: programs take out all but that, however much there was.
//! 4. Coins that are burned go nowhere. If an account is emptied that way, everything that has put coins into it or taken
//!    some out since it was filled has to count, and none of those coins may be made in this window.
//! 5. It does not empty an account in doubt. Of some transactions the engine says nothing, or something wrong. Then it can
//!    have wrong sums in their accounts from there on, too much in one and as much too little in another one. A
//!    transaction that takes everything out of the first and gives it to the second makes both of them right, and nothing
//!    shows at the end. So the accounts of such a transaction are in doubt, and those of one that empties them as well.
//!
//! For what an account had in front of a transaction of which nothing is known nobody can vouch, so nothing counts there.
//! What it has afterwards is what the next one finds, and that is held against the end.

use crate::exact::{Key, KeyMap};
use crate::solana::Rent;
use anyhow::Result;
use std::iter::once;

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
    /// The transaction can write to it.
    pub writable: bool,
    /// It has at most paid the fee, and can neither have got nor given anything else.
    pub only_pays: bool,
    /// The transaction leaves just this in it, however much there was.
    pub is_drained: bool,
    /// The coins that came or went were made or burned there, at least some of them.
    pub made: bool,
}

const LAMPORTS: u8 = 1;
const TOKENS: u8 = 2;
const ALL: u8 = LAMPORTS | TOKENS;

/// An account keeps lamports for each byte of its data and for so many more. For years that was the price of a byte, and
/// old accounts still have as much.
const MORE_BYTES: u64 = 128;
const OLD_PRICE: u64 = 6_960;

struct Account {
    /// What it has right now. `None` if we do not know, because a transaction was there of which nothing is said.
    now: Option<Stand>,
    /// Nobody knows what it had in front of the window.
    is_new: bool,
    broken: bool,
}

/// One account of one transaction. If nothing is said of the transaction, all is empty but the first two.
#[derive(Default)]
struct Step {
    account: u32,
    writable: bool,
    only_pays: bool,
    /// The number of its coins has changed, and they were made or burned.
    moved: bool,
    made: bool,
    /// Of what there was nothing before, and of what there is nothing left.
    had_none: u8,
    has_none: u8,
    /// Of what everything was taken out, or all but what has to stay.
    swept: u8,
    /// What the engine has there in front of the transaction is in doubt.
    in_doubt: bool,
    /// Whatever comes afterwards says nothing about what it had before.
    is_cut: bool,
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

fn bits(lamports: bool, coins: bool) -> u8 {
    u8::from(lamports) * LAMPORTS + u8::from(coins) * TOKENS
}

impl Judge {
    pub(super) fn new(rent: &Rent) -> Self {
        let price = rent.minimum(1).saturating_sub(rent.minimum(0)).max(1);
        Self { price, numbers: KeyMap::default(), accounts: Vec::new(), steps: Vec::new(), txs: Vec::new() }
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
        self.accounts.push(Account { now: stand, is_new: stand.is_none(), broken: false });
    }

    /// The next transaction, with what it has made of every account. `fits` is false if something else about it is not
    /// right.
    pub(super) fn hear<'a>(&mut self, changes: impl Iterator<Item = (&'a Key, Change)>, fits: bool) {
        for (key, mut change) in changes {
            let Some(&number) = self.numbers.get(key) else { continue };
            change.is_drained &= fits;
            let account = &mut self.accounts[number as usize];
            account.broken |= account.now.is_some_and(|now| now != change.before);
            account.now = Some(change.after);
            let step = self.step(number, &change);
            self.steps.push(step);
            if change.is_drained {
                // What it had is settled, and what it has now is certain. From here on it is like another account.
                self.meet(*key, Some(change.after));
            }
        }
        self.txs.push(Tx { end: self.steps.len(), fits });
    }

    fn step(&self, account: u32, change: &Change) -> Step {
        let Change { before, after, .. } = change;
        let moved = bits(before.lamports != after.lamports, before.amount != after.amount);
        let is_rent = |price: u64| after.lamports % price == 0 && after.lamports / price >= MORE_BYTES;
        let has_rent = after.lamports == 0 || is_rent(self.price) || is_rent(OLD_PRICE);
        let swept = moved & bits(has_rent, after.amount <= 1);
        Step {
            account,
            writable: change.writable,
            only_pays: change.only_pays,
            moved: moved & TOKENS != 0,
            made: change.made && moved & TOKENS != 0,
            had_none: bits(before.lamports == 0, before.amount == 0),
            has_none: bits(after.lamports == 0, after.amount == 0),
            swept: if change.is_drained { swept | LAMPORTS } else { swept },
            ..Step::default()
        }
    }

    /// The next one, of which nothing is said. It may have written `keys`.
    pub(super) fn miss<'a>(&mut self, keys: impl Iterator<Item = &'a Key>) {
        for key in keys {
            let Some(&account) = self.numbers.get(key) else { continue };
            self.accounts[account as usize].now = None;
            self.steps.push(Step { account, writable: true, ..Step::default() });
        }
        self.txs.push(Tx { end: self.steps.len(), fits: false });
    }

    /// The next one has failed, and the engine says nothing of it, or something wrong. It has paid `fee`, and nothing else.
    pub(super) fn pay(&mut self, payer: &Key, fee: u64) {
        let now = self.numbers.get(payer).and_then(|number| self.accounts[*number as usize].now);
        let paid = now.and_then(|now| Some((now, Stand { lamports: now.lamports.checked_sub(fee)?, ..now })));
        let Some((before, after)) = paid else { return self.miss(once(payer)) };
        self.hear(once((payer, Change { before, after, writable: true, only_pays: true, ..Change::default() })), true);
    }

    /// The window is over. `ends` gives what the accounts have at the exact slot behind it.
    pub(super) fn verdict(mut self, ends: impl FnOnce(&[Key]) -> Result<Vec<Option<Stand>>>) -> Result<Verdict> {
        let mut last: Vec<(u32, Key)> = self.numbers.iter().map(|(key, number)| (*number, *key)).collect();
        last.sort_unstable();
        let keys: Vec<Key> = last.iter().map(|(_, key)| *key).collect();
        let torn = self.accounts.iter().filter(|account| account.broken).count();
        let mut ended_otherwise = 0;
        for ((number, _), end) in last.iter().zip(ends(&keys)?) {
            let account = &mut self.accounts[*number as usize];
            let is_right = account.now.is_some() && account.now == end;
            ended_otherwise += usize::from(!account.broken && !is_right);
            account.broken |= !is_right;
        }
        self.look_ahead();
        let mut counts = self.look_back();
        while self.put_out_burns(&counts) {
            counts = self.look_back();
        }
        Ok(Verdict { counts, accounts: keys.len(), torn, ended_otherwise })
    }

    /// Goes from the first transaction to the last one and finds those that empty an account in doubt.
    fn look_ahead(&mut self) {
        let mut in_doubt: Vec<bool> = self.accounts.iter().map(|account| account.is_new).collect();
        let mut begin = 0;
        for tx in &mut self.txs {
            let steps = &mut self.steps[begin..tx.end];
            let mut empties = false;
            for step in steps.iter_mut() {
                step.in_doubt = in_doubt[step.account as usize];
                // One that is gone could have had something, even if the engine says that it was not there before.
                empties |= step.in_doubt && step.writable && (step.swept | step.has_none & LAMPORTS) != 0;
            }
            if !tx.fits || empties {
                for step in steps.iter_mut().filter(|step| step.writable) {
                    // The mistakes of two accounts can only make up for each other if both were in doubt before.
                    step.is_cut = !tx.fits || step.in_doubt;
                    in_doubt[step.account as usize] = true;
                }
                tx.fits = false;
            }
            begin = tx.end;
        }
    }

    /// Goes from the last transaction to the first one and says which of them count.
    fn look_back(&self) -> Vec<bool> {
        // What of each account is not proven behind the transaction that is looked at.
        let mut open = vec![0u8; self.accounts.len()];
        let mut counts = vec![false; self.txs.len()];
        for (number, tx) in self.txs.iter().enumerate().rev() {
            let begin = number.checked_sub(1).map_or(0, |before| self.txs[before].end);
            let steps = &self.steps[begin..tx.end];
            // Whether it counts, and what could have gone to a wrong account.
            let (mut fits, mut lost) = (tx.fits, if tx.fits { 0 } else { ALL });
            for step in steps {
                let open = &mut open[step.account as usize];
                if !step.in_doubt {
                    *open &= !step.has_none;
                }
                let unproven = if self.accounts[step.account as usize].broken { ALL } else { *open };
                fits &= unproven == 0;
                if step.writable && !step.only_pays {
                    lost |= unproven;
                }
                lost |= u8::from(step.made) * TOKENS;
            }
            counts[number] = fits;
            for step in steps {
                let open = &mut open[step.account as usize];
                if step.is_cut {
                    *open = ALL;
                } else if !fits {
                    *open |= step.swept & lost;
                }
                if !step.in_doubt {
                    *open &= !step.had_none;
                }
            }
        }
        counts
    }

    /// Goes from the first transaction to the last one and looks where all coins of an account are burned. Those that
    /// do not count for the fourth reason fit no longer. Says whether there were any.
    fn put_out_burns(&mut self, counts: &[bool]) -> bool {
        // Whether nobody can vouch for the number of coins in each account.
        let mut open = vec![false; self.accounts.len()];
        let (mut begin, mut found) = (0, false);
        for (tx, counts) in self.txs.iter_mut().zip(counts) {
            for step in &self.steps[begin..tx.end] {
                let open = &mut open[step.account as usize];
                *open &= step.had_none & TOKENS == 0;
                if step.made && step.swept & TOKENS != 0 && (*open || step.in_doubt) && *counts {
                    (tx.fits, found) = (false, true);
                }
                *open |= step.made || (step.moved && !counts);
            }
            begin = tx.end;
        }
        found
    }
}
