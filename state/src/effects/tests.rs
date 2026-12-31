//! Tests of what counts of the engine's numbers, from its bytes to the store.

use super::super::frame::Head;
use super::super::judge::Judge;
use super::super::just_run::is_other_epoch;
use super::super::listen::{has_to_wait, is_ready, keep_asking, look, put, Told, Waiting, JUDGED_WITHIN};
use super::super::{Effects, JustRun, Ran, TOLD_WITHIN};
use crate::db::result_tests::{status_cache_of, CUSTOM_1};
use crate::db::ChainBlock;
use super::*;
use crate::exact::{Touches, EVERY_SLOT_SYSVARS};
use crate::exact_tests::layer;
use crate::solana::rent_sysvar;
use crate::types::{encode_pubkey, encode_signature, StoredBlock, ALT_PROGRAM_ID, SYSTEM_PROGRAM_ID};
use axum::extract::Path;
use axum::http::StatusCode;
use parking_lot::Mutex as Lock;
use std::collections::HashSet;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::sync_channel;
use std::sync::Arc;
use std::time::Duration;
use tempfile::{tempdir, TempDir};

/// Writes a block as the engine does.
pub(crate) fn frame(
    version: u8,
    [slot, parent]: [u64; 2],
    blockhash: Key,
    txs: &[([u8; 64], Effect<'_>)],
) -> Vec<u8> {
    fn text(out: &mut Vec<u8>, bytes: &[u8]) {
        out.extend((bytes.len() as u16).to_le_bytes());
        out.extend(bytes);
    }
    let mut out = [0u64.to_le_bytes(); 2].concat();
    out.extend(b"BRES");
    out.push(version);
    out.extend(slot.to_le_bytes());
    out.extend(parent.to_le_bytes());
    out.extend(blockhash);
    out.extend(1_800_000_000_000u64.to_le_bytes());
    out.extend((txs.len() as u32).to_le_bytes());
    for (signature, effect) in txs {
        out.extend(signature);
        out.push(1 + u8::from(effect.err.is_some()));
        out.push(u8::from(effect.log.is_some()) + 2 * u8::from(effect.calls.is_some()));
        text(&mut out, effect.err.unwrap_or_default().as_bytes());
        out.extend(effect.units.to_le_bytes());
        out.extend(effect.fee.to_le_bytes());
        out.push(effect.before.len() as u8);
        effect.before.iter().for_each(|sum| out.extend(sum.to_le_bytes()));
        out.push(effect.after.len() as u8);
        for (account, sum) in &effect.after {
            out.push(*account);
            out.extend(sum.to_le_bytes());
        }
        out.push(effect.purses.len() as u8);
        for purse in &effect.purses {
            out.extend([purse.account, purse.flags, purse.decimals]);
            out.extend(purse.mint);
            out.extend(purse.owner);
            out.extend(purse.before.to_le_bytes());
            out.extend(purse.after.to_le_bytes());
        }
        let calls = effect.calls.as_deref().unwrap_or_default();
        out.extend((calls.len() as u16).to_le_bytes());
        for call in calls {
            out.extend([call.outer, call.height, call.program, call.accounts.len() as u8]);
            out.extend(call.accounts);
            text(&mut out, call.data);
        }
        let (program, data) = effect.returned.unwrap_or_default();
        out.extend((data.len() as u16).to_le_bytes());
        if !data.is_empty() {
            out.extend(program);
            out.extend(data);
        }
        let log = effect.log.as_deref().unwrap_or_default();
        out.extend((log.len() as u16).to_le_bytes());
        log.iter().for_each(|line| text(&mut out, line));
    }
    out
}

pub(crate) fn purse(account: u8, mint: Key, owner: Key, amounts: [Option<u64>; 2]) -> Purse {
    let [before, after] = amounts;
    let flags = u8::from(before.is_some()) * Purse::HAD + u8::from(after.is_some()) * Purse::HAS;
    Purse {
        account,
        flags,
        decimals: 6,
        mint,
        owner,
        before: before.unwrap_or_default(),
        after: after.unwrap_or_default(),
    }
}

/// Something that takes its fee and does nothing else.
pub(crate) fn effect(before: &[u64], after: &[(u8, u64)]) -> Effect<'static> {
    Effect {
        place: 0,
        err: None,
        units: 150,
        fee: 5_000,
        before: before.to_vec(),
        after: after.to_vec(),
        purses: Vec::new(),
        calls: Some(Vec::new()),
        returned: None,
        log: Some(Vec::new()),
    }
}

/// Puts what the transactions of a recorded block did into the store, as if it had been judged.
pub(crate) fn put_effects(db: &StateDb, slot: u64, effects: &[Effect<'_>], counts: &[bool]) {
    let body = zstd::encode_all(bincode::serialize(effects).unwrap().as_slice(), PACKING).unwrap();
    let blockhash = db.chain_block(slot).unwrap().unwrap().blockhash;
    let judged = Judged { slot, blockhash, counts: counts.to_vec(), body };
    db.put_effects((slot - 1, slot), &[judged]).unwrap();
    db.set_judged(slot);
}

#[test]
fn a_block_is_read_as_the_engine_has_written_it() {
    let mut first = effect(&[9, 8, 7], &[(0, 4), (2, 12)]);
    first.purses = vec![purse(1, [3; 32], [4; 32], [Some(5), None]), purse(1, [3; 32], [5; 32], [None, Some(6)])];
    first.purses[1].flags |= Purse::NEWER;
    first.calls = Some(vec![Call { outer: 1, height: 3, program: 2, accounts: &[0, 1, 0], data: &[7; 300] }]);
    first.returned = Some(([6; 32], b"back"));
    first.log = Some(vec![b"Program log: one", b""]);
    let mut second = effect(&[1], &[]);
    (second.err, second.calls, second.log) = (Some("\"AccountNotFound\""), None, None);
    let txs = [([1; 64], first.clone()), ([2; 64], second.clone())];
    let mut raw = frame(1, [105, 103], [9; 32], &txs);
    (raw[0], raw[8]) = (90, 101);

    let head = Head::read(&raw).unwrap();
    assert_eq!((head.slot, head.wrong_from), (105, 101));
    let read = Frame::read(&raw).unwrap();
    assert_eq!((read.slot, read.blockhash, read.order), (105, [9; 32], Order::Tables));
    assert_eq!(read.txs, txs);
    assert_eq!([first.purses[0].had(), first.purses[0].has()], [Some(5), None]);
    assert_eq!([first.purses[1].had(), first.purses[1].has()], [None, Some(6)]);
    assert_eq!([0, 1].map(|n| first.purses[n].program()), [SPL_TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID]);

    assert_eq!(Frame::read(&frame(2, [105, 103], [9; 32], &txs)).unwrap().order, Order::Solana);
    assert!(Frame::read(&frame(3, [105, 103], [9; 32], &txs)).is_err());
    for length in 0..raw.len() {
        assert!(Frame::read(&raw[..length]).is_err(), "{length}");
    }
    assert!(Frame::read(&[&raw[..], &[0]].concat()).is_err());
}

const A: Key = [0xA1; 32];
const B: Key = [0xB2; 32];
const C: Key = [0xC3; 32];
/// Can only be read, by every transaction.
const D: Key = [0xD4; 32];
const E: Key = [0xE5; 32];
const LEFT: u64 = 136 * 2_575;

fn sol(lamports: u64) -> Stand {
    Stand { lamports, ..Stand::default() }
}

fn coins(amount: u64) -> Stand {
    Stand { lamports: 2, purse: 1, amount }
}

#[derive(Clone, Copy)]
enum Said<'a> {
    /// The accounts with what they have before and afterwards.
    Told(&'a [(Key, Stand, Stand)]),
    /// The same, but something else is wrong about it.
    Unfit(&'a [(Key, Stand, Stand)]),
    /// The same, and all coins that came or went were made or burned.
    Made(&'a [(Key, Stand, Stand)]),
    /// The same, but the first account has only paid the fee, and all but `LEFT` is always taken out of an account.
    Tips(&'a [(Key, Stand, Stand)]),
    /// Nothing is said of a transaction that writes these.
    Missed(&'a [Key]),
    /// It has failed, and this one has paid so much for it.
    Paid(Key, u64),
}
use Said::*;

/// Which transactions count, how many accounts are torn, and how many end otherwise.
fn judged(begin: &[(Key, Stand)], txs: &[Said<'_>], end: &[(Key, Stand)]) -> (Vec<bool>, usize, usize) {
    let mut judge = Judge::new(&Rent::read(&rent_sysvar(2_575).data).unwrap());
    begin.iter().for_each(|(key, stand)| judge.meet(*key, Some(*stand)));
    // Of the others nobody knows what they had.
    let others: Vec<Key> = judge.unknown(end.iter().map(|(key, _)| key));
    others.iter().for_each(|key| judge.meet(*key, None));
    for tx in txs {
        let stands = match tx {
            Told(stands) | Unfit(stands) | Made(stands) | Tips(stands) => stands,
            Missed(keys) => {
                judge.miss(keys.iter());
                continue;
            }
            Paid(key, fee) => {
                judge.pay(key, *fee);
                continue;
            }
        };
        let fits = !matches!(tx, Unfit(_));
        let changes = stands.iter().enumerate().map(|(n, (key, before, after))| {
            let (made, is_tips) = (matches!(tx, Made(_)), matches!(tx, Tips(_)));
            let (only_pays, is_drained) = (is_tips && n == 0, is_tips && after.lamports == LEFT);
            (key, Change { before: *before, after: *after, writable: *key != D, only_pays, is_drained, made })
        });
        judge.hear(changes, fits);
    }
    let end: HashMap<Key, Stand> = end.iter().copied().collect();
    let verdict = judge.verdict(|keys| Ok(keys.iter().map(|key| end.get(key).copied()).collect())).unwrap();
    assert_eq!(verdict.accounts, begin.len() + others.len());
    (verdict.counts, verdict.torn, verdict.ended_otherwise)
}

#[test]
fn sums_count_if_they_lead_from_one_exact_slot_to_the_next() {
    let begin = [(A, sol(10)), (B, sol(1)), (C, sol(5))];
    let txs = [
        Told(&[(A, sol(10), sol(7)), (B, sol(1), sol(4))]),
        Told(&[(C, sol(5), sol(5))]),
        Told(&[(A, sol(7), sol(7)), (B, sol(4), sol(2))]),
    ];
    assert_eq!(judged(&begin, &txs, &[(A, sol(7)), (B, sol(2)), (C, sol(5))]), (vec![true; 3], 0, 0));
    // B has another sum at the end, so nobody knows which of its transactions is wrong. C has nothing to do with it.
    let (counts, torn, ended_otherwise) = judged(&begin, &txs, &[(A, sol(7)), (B, sol(3)), (C, sol(5))]);
    assert_eq!((counts, torn, ended_otherwise), (vec![false, true, false], 0, 1));
    // And if nobody can say what it has at the end.
    assert_eq!(judged(&begin, &txs, &[(A, sol(7)), (C, sol(5))]).0, [false, true, false]);
    // The same if the first sum is not that of the exact slot before.
    let other = [(A, sol(10)), (B, sol(1)), (C, sol(6))];
    assert_eq!(judged(&other, &txs, &[(A, sol(7)), (B, sol(2)), (C, sol(5))]), (vec![true, false, true], 1, 0));
}

#[test]
fn an_account_that_is_torn_somewhere_counts_nowhere() {
    // Somebody else has put two into B in between. It ends as the chain says, but that proves nothing any more.
    let txs = [
        Told(&[(A, sol(10), sol(9)), (B, sol(1), sol(2))]),
        Told(&[(A, sol(9), sol(8))]),
        Told(&[(B, sol(4), sol(5))]),
    ];
    let (begin, end) = ([(A, sol(10)), (B, sol(1))], [(A, sol(8)), (B, sol(5))]);
    assert_eq!(judged(&begin, &txs, &end), (vec![false, true, false], 1, 0));
}

#[test]
fn nothing_counts_in_front_of_what_does_not_fit() {
    let txs = [
        Told(&[(A, sol(10), sol(9)), (B, sol(1), sol(2))]),
        Told(&[(B, sol(2), sol(1)), (D, sol(5), sol(5))]),
        Unfit(&[(A, sol(9), sol(8)), (D, sol(5), sol(5))]),
        Told(&[(A, sol(8), sol(7))]),
    ];
    let (begin, end) = ([(A, sol(10)), (B, sol(1)), (D, sol(5))], [(A, sol(7)), (B, sol(1)), (D, sol(5))]);
    assert_eq!(judged(&begin, &txs, &end), (vec![false, true, false, true], 0, 0));
}

#[test]
fn whoever_empties_an_account_in_doubt_does_not_count() {
    // The first transaction moves 10 from B to A, and the engine goes on as if there had been none. Then its mistakes in
    // both accounts are gone when one of them is closed into the other.
    let goes_on = |first: Said<'_>| {
        let txs = [
            first,
            Told(&[(B, sol(205), sol(200))]),
            Told(&[(A, sol(100), sol(0)), (B, sol(200), sol(300))]),
            Told(&[(B, sol(300), sol(290)), (C, sol(1), sol(11))]),
        ];
        judged(&[(A, sol(100)), (B, sol(205)), (C, sol(1))], &txs, &[(A, sol(0)), (B, sol(290)), (C, sol(11))]).0
    };
    assert_eq!(goes_on(Missed(&[A, B])), [false, false, false, true]);
    assert_eq!(goes_on(Unfit(&[(A, sol(100), sol(100)), (B, sol(205), sol(205))])), [false, false, false, true]);
    assert_eq!(goes_on(Told(&[(A, sol(100), sol(100)), (B, sol(205), sol(205))])), [true; 4]);
    // Nobody knows what they had in front of the window, or only of B, and then its mistakes have nothing to do with A.
    let txs = [Told(&[(B, sol(205), sol(200))]), Told(&[(A, sol(100), sol(0)), (B, sol(200), sol(300))])];
    let end = [(A, sol(0)), (B, sol(300))];
    assert_eq!([judged(&[], &txs, &end).0, judged(&[(B, sol(205))], &txs, &end).0], [[false; 2], [true, false]]);

    // The engine says that A was not there before. It was, if the first one has made it.
    let txs = [Missed(&[A, B]), Told(&[(B, sol(9), sol(8))]), Told(&[(A, sol(0), sol(0)), (B, sol(8), sol(7))])];
    assert_eq!(judged(&[(A, sol(0)), (B, sol(9))], &txs, &[(A, sol(0)), (B, sol(7))]).0, [false; 3]);
    // Whoever takes only a part of it moves no mistake.
    let txs = [Missed(&[A, B]), Told(&[(A, sol(9), sol(5)), (B, sol(5), sol(9))])];
    assert_eq!(judged(&[(A, sol(9)), (B, sol(5))], &txs, &[(A, sol(5)), (B, sol(9))]).0, [false, true]);
}

#[test]
fn tips_are_proven_by_whoever_gets_them() {
    // C pays for it, and has the fees of a block that nobody tells. B gets the tips, and E could have got some.
    let begin = [(A, sol(LEFT + 9)), (B, sol(1)), (C, sol(5)), (E, sol(3))];
    let tip = [(A, sol(LEFT + 9), sol(LEFT + 10))];
    let sweep = [(C, sol(5), sol(4)), (A, sol(LEFT + 10), sol(LEFT)), (B, sol(1), sol(11)), (E, sol(3), sol(3))];
    let next = [(A, sol(LEFT), sol(LEFT + 2))];
    let counts = |sweep: Said<'_>, b: u64, e: u64| {
        let end = [(A, sol(LEFT + 2)), (B, sol(b)), (C, sol(40)), (E, sol(e))];
        judged(&begin, &[Told(&tip), sweep, Told(&next)], &end).0
    };
    assert_eq!(counts(Tips(&sweep), 11, 3), [true, false, true]);
    // Another program could have given some to C, and that he ends otherwise would be the only thing that shows it.
    assert_eq!(counts(Told(&sweep), 11, 3), [false, false, true]);
    // The same if somebody else ends otherwise, whether he has got something or not.
    assert_eq!([counts(Tips(&sweep), 12, 3), counts(Tips(&sweep), 11, 4)], [[false, false, true]; 2]);

    // A tip of which nothing is said. What was there before the last sweep is proven, and what comes after the next one.
    let missed = |between: &[Said<'_>], after: u64| {
        let mut txs = [&[Told(&tip), Tips(&sweep)], between].concat();
        let sweep = [(C, sol(4), sol(3)), (A, sol(after), sol(LEFT)), (B, sol(11), sol(11 + after - LEFT)), (E, sol(3), sol(3))];
        txs.push(Tips(&sweep));
        txs.push(Told(&next));
        let end = [(A, sol(LEFT + 2)), (B, sol(11 + after - LEFT)), (C, sol(40)), (E, sol(3))];
        judged(&begin, &txs, &end).0
    };
    assert_eq!(missed(&[Told(&next)], LEFT + 2), [true, false, true, false, true]);
    assert_eq!(missed(&[Told(&next), Missed(&[A, C])], LEFT + 2), [true, false, false, false, false, true]);
    assert_eq!(missed(&[Missed(&[A, C]), Told(&next)], LEFT + 2), [true, false, false, false, false, true]);
    // Even if the engine says that there were none.
    assert_eq!(missed(&[Missed(&[A, C])], LEFT), [true, false, false, false, true]);
}

#[test]
fn what_was_in_an_emptied_account_is_proven_by_where_it_went() {
    let begin = [(A, coins(9)), (B, coins(0)), (C, coins(1))];
    let txs = [
        Told(&[(B, coins(0), coins(0))]),
        Told(&[(A, coins(9), coins(4)), (B, coins(0), coins(5))]),
        Told(&[(B, coins(5), coins(5))]),
        Told(&[(B, coins(5), coins(0)), (C, coins(1), coins(6))]),
        Told(&[(B, coins(0), coins(0))]),
    ];
    let end = [(A, coins(4)), (B, coins(0)), (C, coins(6))];
    assert_eq!(judged(&begin, &txs, &end).0, [true; 5]);
    // C has other coins than the engine says. So it is open how many B had, from when it was filled until it was emptied.
    let end = [(A, coins(4)), (B, coins(0)), (C, coins(7))];
    assert_eq!(judged(&begin, &txs, &end).0, [true, false, false, false, true]);

    // The same for the lamports of an account that is closed.
    let begin = [(A, sol(9)), (B, sol(0)), (C, sol(1))];
    let txs = [
        Told(&[(A, sol(9), sol(4)), (B, sol(0), sol(5))]),
        Told(&[(B, sol(5), sol(0)), (C, sol(1), sol(6))]),
    ];
    assert_eq!(judged(&begin, &txs, &[(A, sol(4)), (B, sol(0)), (C, sol(6))]).0, [true; 2]);
    assert_eq!(judged(&begin, &txs, &[(A, sol(4)), (B, sol(0)), (C, sol(7))]).0, [false; 2]);
}

#[test]
fn an_account_with_just_its_rent_left_is_like_an_emptied_one() {
    let swept = |left: u64, went: u64| {
        let begin = [(A, sol(9)), (B, sol(left + 5)), (C, sol(1))];
        let txs = [
            Told(&[(A, sol(9), sol(8)), (B, sol(left + 5), sol(left + 6))]),
            Told(&[(B, sol(left + 6), sol(left)), (C, sol(1), sol(7))]),
        ];
        judged(&begin, &txs, &[(A, sol(8)), (B, sol(left)), (C, sol(1 + went))]).0
    };
    for left in [0, 128 * 2_575, (128 + 40) * 2_575, 128 * 6_960] {
        assert_eq!(swept(left, 6), [true; 2]);
        // More has come out of it than the engine says, so there was more in it, and it does not show there.
        assert_eq!(swept(left, 7), [false; 2], "{left}");
    }
    // Any other sum depends on what was there before.
    assert_eq!(swept(128 * 2_575 + 1, 7), [true, false]);

    // If more is left than nothing, it could be too much, and the end does not show it.
    let missed = |left: u64| {
        let txs = [
            Told(&[(A, sol(left + 5), sol(left)), (B, sol(1), sol(6))]),
            Missed(&[A]),
            Told(&[(A, sol(3), sol(2))]),
        ];
        judged(&[(A, sol(left + 5)), (B, sol(1))], &txs, &[(A, sol(2)), (B, sol(6))]).0
    };
    assert_eq!([missed(0), missed(128 * 2_575)], [[true, false, true], [false, false, true]]);

    // Most token accounts always have just that. Whoever does not touch it has not taken anything out.
    let rent = 293 * 6_960;
    let txs = [Told(&[(A, sol(rent), sol(rent))]), Told(&[(A, sol(rent), sol(rent)), (B, sol(1), sol(2))])];
    assert_eq!(judged(&[(A, sol(rent)), (B, sol(1))], &txs, &[(A, sol(rent)), (B, sol(3))]).0, [true, false]);
}

#[test]
fn an_account_with_a_single_coin_left_is_like_an_emptied_one() {
    let sold = |left: u64, went: u64| {
        let begin = [(A, coins(9)), (B, coins(left + 5)), (C, coins(1))];
        let txs = [
            Told(&[(A, coins(9), coins(8)), (B, coins(left + 5), coins(left + 6))]),
            Told(&[(B, coins(left + 6), coins(left)), (C, coins(1), coins(7))]),
        ];
        judged(&begin, &txs, &[(A, coins(8)), (B, coins(left)), (C, coins(1 + went))]).0
    };
    assert_eq!([sold(1, 6), sold(1, 7), sold(2, 7)], [vec![true; 2], vec![false; 2], vec![true, false]]);
}

#[test]
fn burned_coins_count_only_if_all_is_proven_that_made_their_number() {
    let begin = [(A, coins(0)), (B, coins(10))];
    let txs = [
        Told(&[(B, coins(10), coins(4)), (A, coins(0), coins(6))]),
        Told(&[(A, coins(6), coins(6))]),
        Made(&[(A, coins(6), coins(0))]),
    ];
    assert_eq!(judged(&begin, &txs, &[(A, coins(0)), (B, coins(4))]).0, [true; 3]);
    // B has given more than the engine says, so there were more of them to burn.
    assert_eq!(judged(&begin, &txs, &[(A, coins(0)), (B, coins(3))]).0, [false; 3]);

    let of_one = |had: u64, txs: &[Said<'_>]| judged(&[(A, coins(had))], txs, &[(A, coins(0))]).0;
    assert_eq!(of_one(6, &[Made(&[(A, coins(6), coins(0))])]), [true]);
    // Nothing shows how many were burned first, how many were made, or how many came.
    assert_eq!(of_one(6, &[Made(&[(A, coins(6), coins(2))]), Made(&[(A, coins(2), coins(0))])]), [false; 2]);
    assert_eq!(judged(&[(A, coins(6))], &[Missed(&[A]), Made(&[(A, coins(9), coins(1))])], &[(A, coins(1))]).0, [false; 2]);
    assert_eq!(judged(&[], &[Made(&[(A, coins(6), coins(0))])], &[(A, coins(0))]).0, [false]);
    assert_eq!(of_one(0, &[Made(&[(A, coins(0), coins(6))]), Made(&[(A, coins(6), coins(0))])]), [false; 2]);
    assert_eq!(of_one(0, &[Missed(&[A]), Made(&[(A, coins(6), coins(0))])]), [false; 2]);
}

#[test]
fn nothing_counts_in_front_of_a_transaction_of_which_nothing_is_said() {
    let begin = [(A, sol(10)), (B, sol(1))];
    let txs = [
        Told(&[(A, sol(10), sol(9))]),
        Told(&[(B, sol(1), sol(2))]),
        Missed(&[A]),
        Told(&[(A, sol(20), sol(19))]),
    ];
    assert_eq!(judged(&begin, &txs, &[(A, sol(19)), (B, sol(2))]), (vec![false, true, false, true], 0, 0));
    // What it has left behind is not held against anything if it was the last one.
    assert_eq!(judged(&begin, &txs[..3], &[(A, sol(9)), (B, sol(2))]).0, [false, true, false]);
    // An account that was empty before is proven up to there.
    let txs = [Told(&[(A, sol(10), sol(0)), (B, sol(1), sol(11))]), Missed(&[A]), Told(&[(A, sol(3), sol(3))])];
    assert_eq!(judged(&begin, &txs, &[(A, sol(3)), (B, sol(11))]).0, [true, false, true]);
}

#[test]
fn a_failed_transaction_costs_its_fee_and_leaves_nothing_in_doubt() {
    let (begin, end) = ([(A, sol(10)), (B, sol(1))], [(A, sol(0)), (B, sol(8))]);
    let costs = |fee: u64| {
        let txs = [
            Told(&[(A, sol(10), sol(9)), (B, sol(1), sol(2))]),
            Paid(A, fee),
            Told(&[(A, sol(6), sol(0)), (B, sol(2), sol(8))]),
        ];
        judged(&begin, &txs, &end)
    };
    assert_eq!(costs(3), (vec![true; 3], 0, 0));
    // The engine goes on as if it had cost something else.
    assert_eq!(costs(2), (vec![false; 3], 1, 0));

    // Nobody could have paid so much, or nobody knows what he had. That says nothing about any other account.
    let txs = [Told(&[(A, sol(10), sol(9))]), Told(&[(B, sol(1), sol(2))]), Paid(A, 10), Told(&[(B, sol(2), sol(3))])];
    let end = [(A, sol(9)), (B, sol(3))];
    assert_eq!(judged(&begin, &txs, &end).0, [false, true, false, true]);
    assert_eq!(judged(&begin[1..], &txs[1..], &end[1..]).0, [true, false, true]);
    assert_eq!(judged(&begin[1..], &[Paid(A, 1), txs[1]], &[(A, sol(9)), (B, sol(2))]).0, [false, true]);
}

const X1: u64 = 100;
const X2: u64 = 104;
const PAYER: Key = [1; 32];
const FRIEND: Key = [2; 32];
const MINT: Key = [3; 32];
/// Two token accounts, the first one of the payer.
const FROM: Key = [4; 32];
const TO: Key = [5; 32];
const TABLES: [Key; 2] = [[6; 32], [7; 32]];
/// Has a token account, but names no token program.
const LOOKER: Key = [8; 32];

const FAILED: &str = r#"{"InstructionError":[0,{"Custom":1}]}"#;
const PURSE_RENT: u64 = 2_039_280;

fn row(owner: Key, lamports: u64, data: Vec<u8>) -> StoredAccount {
    StoredAccount {
        slot: X1 - 1,
        lamports,
        owner,
        executable: false,
        rent_epoch: u64::MAX,
        sure: true,
        stale: false,
        data,
    }
}

fn token(owner: Key, amount: u64) -> StoredAccount {
    let mut data = vec![0; 165];
    data[..32].copy_from_slice(&MINT);
    data[32..64].copy_from_slice(&owner);
    data[64..72].copy_from_slice(&amount.to_le_bytes());
    data[108] = 1;
    row(SPL_TOKEN_PROGRAM_ID, PURSE_RENT, data)
}

fn table(keys: &[Key]) -> StoredAccount {
    row(ALT_PROGRAM_ID, 1, [vec![0; 56], keys.concat()].concat())
}

/// The full snapshot of the first exact slot.
fn store() -> (TempDir, StateDb) {
    store_with(&[])
}

/// The same with more accounts in it. Behind that only a layer can bring some.
fn store_with(more: &[(Key, StoredAccount)]) -> (TempDir, StateDb) {
    let dir = tempdir().unwrap();
    let db = StateDb::open(dir.path(), 16).unwrap();
    let mut mint = vec![0; 82];
    (mint[44], mint[45]) = (6, 1);
    let rows = [
        (SYSVAR_RENT_ID, rent_sysvar(2_575)),
        (PAYER, row(SYSTEM_PROGRAM_ID, 1_000_000, Vec::new())),
        (FRIEND, row(SYSTEM_PROGRAM_ID, 50, Vec::new())),
        (LOOKER, row(SYSTEM_PROGRAM_ID, 90_000, Vec::new())),
        (SYSTEM_PROGRAM_ID, row([9; 32], 1, Vec::new())),
        (SPL_TOKEN_PROGRAM_ID, row([9; 32], 1, Vec::new())),
        (MINT, row(SPL_TOKEN_PROGRAM_ID, 1_461_600, mint)),
        (FROM, token(PAYER, 100)),
        (TO, token(FRIEND, 0)),
        (TABLES[0], table(&[MINT, FROM])),
        (TABLES[1], table(&[TO, FRIEND])),
    ];
    db.bulk_put_snapshot_batch(&rows).unwrap();
    db.bulk_put_snapshot_batch(more).unwrap();
    db.set_full_slot(X1).unwrap();
    db.set_snapshot_ready(X1).unwrap();
    (dir, db)
}

/// A transaction with one signature that calls the last one of its own keys. So many of them from the end are only read.
pub(crate) fn raw(signature: [u8; 64], keys: &[Key], read_only: u8, tables: &[(Key, &[u8], &[u8])]) -> Vec<u8> {
    let mut out = [&[1], &signature[..]].concat();
    if !tables.is_empty() {
        out.push(0x80);
    }
    out.extend([1, 0, read_only, keys.len() as u8]);
    keys.iter().for_each(|key| out.extend(key));
    out.extend([0xAA; 32]);
    out.extend([1, keys.len() as u8 - 1, 0, 0]);
    if !tables.is_empty() {
        out.push(tables.len() as u8);
        for (table, written, read) in tables {
            out.extend(table);
            for indexes in [written, read] {
                out.push(indexes.len() as u8);
                out.extend(*indexes);
            }
        }
    }
    out
}

/// A recorded transaction, and what the engine says of it.
struct Tx {
    /// Empty if the block names it, but its row is not there.
    raw: Vec<u8>,
    /// How it has ended, if the peers have told that.
    ending: Option<Option<&'static str>>,
    said: Option<Effect<'static>>,
}

fn signature(slot: u64, place: usize) -> [u8; 64] {
    [(slot * 10) as u8 + place as u8; 64]
}

fn blockhash(slot: u64) -> Key {
    [slot as u8; 32]
}

fn put_block(db: &StateDb, slot: u64, txs: &[Tx]) {
    let stored: Vec<StoredTx> = txs
        .iter()
        .enumerate()
        .filter(|(_, tx)| !tx.raw.is_empty())
        .map(|(place, tx)| StoredTx {
            signature: signature(slot, place),
            slot,
            tx_index: place as u32,
            block_time: 1_800_000_000,
            fee: 5_000,
            err: tx.ending.flatten().map(String::from),
            signers: Vec::new(),
            writable: Vec::new(),
            programs: Vec::new(),
            raw: tx.raw.clone(),
            exec_verified: tx.ending.is_some(),
        })
        .collect();
    let block = StoredBlock {
        slot,
        blockhash: encode_pubkey(&blockhash(slot)),
        parent_slot: slot - 1,
        block_time: 1_800_000_000,
        tx_count: txs.len() as u32,
        signatures: (0..txs.len()).map(|place| encode_signature(&signature(slot, place))).collect(),
    };
    db.put_block_and_txs(&block, &stored).unwrap();
}

/// The blocks between the two exact slots: the payer sends 10 lamports, and 30 of his coins with accounts from two
/// lookup tables, and fails once in the same block. Somebody else looks at the coins. The last block is empty.
fn blocks() -> BTreeMap<u64, Vec<Tx>> {
    let sends = effect(&[1_000_000, 50, 1], &[(0, 994_990), (1, 60)]);
    // As the engine puts them: the keys of its own, then what is written and read out of each table.
    let mut pays = effect(&[994_990, 1, PURSE_RENT, 1_461_600, PURSE_RENT, 60], &[(0, 989_990)]);
    pays.purses = vec![
        purse(2, MINT, PAYER, [Some(100), Some(70)]),
        purse(4, MINT, FRIEND, [Some(0), Some(30)]),
    ];
    pays.purses[1].decimals = NO_DECIMALS;
    pays.calls = Some(vec![Call { outer: 0, height: 2, program: 1, accounts: &[2, 3, 0], data: &[3, 30] }]);
    pays.log = Some(vec![b"Program log: paid"]);
    let mut fails = effect(&[989_990, 60, 1], &[(0, 984_990)]);
    fails.err = Some(r#"{"InstructionError": [0, {"Custom": 1}]}"#);
    let mut looks = effect(&[90_000, PURSE_RENT, NO_SUM, 1], &[(0, 85_000)]);
    looks.purses = vec![purse(1, MINT, FRIEND, [Some(30), Some(30)])];

    let tables: [(Key, &[u8], &[u8]); 2] = [(TABLES[0], &[1], &[0]), (TABLES[1], &[0], &[1])];
    let own = |slot, place, keys: &[Key], read_only| raw(signature(slot, place), keys, read_only, &[]);
    BTreeMap::from([
        (
            101,
            vec![Tx {
                raw: own(101, 0, &[PAYER, FRIEND, SYSTEM_PROGRAM_ID], 1),
                ending: Some(None),
                said: Some(sends),
            }],
        ),
        (
            102,
            vec![
                Tx {
                    raw: raw(signature(102, 0), &[PAYER, SPL_TOKEN_PROGRAM_ID], 1, &tables),
                    ending: Some(None),
                    said: Some(pays),
                },
                Tx {
                    raw: own(102, 1, &[PAYER, FRIEND, SYSTEM_PROGRAM_ID], 1),
                    ending: Some(Some(FAILED)),
                    said: Some(fails),
                },
            ],
        ),
        (
            103,
            vec![Tx {
                raw: own(103, 0, &[LOOKER, TO, INSTRUCTIONS_SYSVAR, SYSTEM_PROGRAM_ID], 3),
                ending: Some(None),
                said: Some(looks),
            }],
        ),
        (104, Vec::new()),
    ])
}

/// What has another value at the second exact slot.
fn changes() -> Vec<(Key, StoredAccount)> {
    vec![
        (PAYER, row(SYSTEM_PROGRAM_ID, 984_990, Vec::new())),
        (FRIEND, row(SYSTEM_PROGRAM_ID, 60, Vec::new())),
        (LOOKER, row(SYSTEM_PROGRAM_ID, 85_000, Vec::new())),
        (FROM, token(PAYER, 70)),
        (TO, token(FRIEND, 30)),
    ]
}

fn frames(blocks: &BTreeMap<u64, Vec<Tx>>) -> BTreeMap<u64, Vec<u8>> {
    let told = |slot: u64, txs: &[Tx]| {
        let txs: Vec<_> = (0..)
            .zip(txs)
            .filter_map(|(place, tx)| Some((signature(slot, place), tx.said.clone()?)))
            .collect();
        zstd::encode_all(&frame(1, [slot, slot - 1], blockhash(slot), &txs)[..], 1).unwrap()
    };
    blocks.iter().map(|(slot, txs)| (*slot, told(*slot, txs))).collect()
}

/// Judges the window. Gives what came of it, and which transactions of the three blocks count.
fn went(
    blocks: &BTreeMap<u64, Vec<Tx>>,
    frames: &BTreeMap<u64, Vec<u8>>,
    changes: &[(Key, StoredAccount)],
) -> (Report, [Vec<u32>; 3], TempDir, StateDb) {
    let (dir, db) = store();
    let report = {
        let first = db.settled_picture(0).unwrap();
        blocks.iter().for_each(|(slot, txs)| put_block(&db, *slot, txs));
        db.apply_layer(layer(X1, X2, changes), false).unwrap();
        assert!(db.settled_picture(X2).is_none());
        judge(&db, &first, &db.settled_picture(X1).unwrap(), frames).unwrap()
    };
    let places = |effects: Effects| {
        assert_eq!(effects.window, Some((X1, X2)));
        effects.read().unwrap().iter().map(|effect| effect.place).collect()
    };
    let counting = [101, 102, 103].map(|slot| db.effects(slot).unwrap().map_or_else(Vec::new, places));
    (report, counting, dir, db)
}

#[test]
fn everything_that_fits_is_kept_in_the_order_of_solana() {
    let blocks = blocks();
    let (report, counting, dir, db) = went(&blocks, &frames(&blocks), &changes());
    let whole = Report {
        blocks: 4,
        told_blocks: 4,
        txs: 4,
        told: 4,
        counted: 4,
        accounts: 8,
        ..Report::default()
    };
    assert_eq!(report, whole);
    assert_eq!(counting, [vec![0], vec![0, 1], vec![0]]);

    let check = |db: &StateDb| {
        let block = db.effects(102).unwrap().unwrap();
        let [pays, fails] = block.read().unwrap().try_into().unwrap();
        assert_eq!(pays.before, [994_990, 1, PURSE_RENT, PURSE_RENT, 1_461_600, 60]);
        assert_eq!(pays.after, [(0, 989_990)]);
        let coins = |purse: &Purse| (purse.account, purse.owner, purse.had(), purse.has(), purse.decimals);
        let coins: Vec<_> = pays.purses.iter().map(coins).collect();
        assert_eq!(coins, [(2, PAYER, Some(100), Some(70), 6), (3, FRIEND, Some(0), Some(30), 6)]);
        assert_eq!(pays.calls.unwrap()[0].accounts, [2, 3, 0]);
        assert_eq!(pays.log.unwrap(), [b"Program log: paid"]);
        assert_eq!((fails.place, is_same(fails.err, Some(FAILED))), (1, true));
        // Solana names no token accounts of a transaction without a token program, and nobody ever sees that sysvar.
        let looked = db.effects(103).unwrap().unwrap();
        let looks = &looked.read().unwrap()[0];
        assert_eq!((looks.before[2], looks.purses.len()), (0, 0));
        assert!([100, 104, 105].iter().all(|slot| db.effects(*slot).unwrap().is_none()));
    };
    check(&db);
    db.flush_memtables().unwrap();
    drop(db);
    check(&StateDb::open(dir.path(), 16).unwrap());
}

/// Changes the blocks, the end of the window or both, and gives which transactions count then.
fn with(change: impl FnOnce(&mut BTreeMap<u64, Vec<Tx>>, &mut Vec<(Key, StoredAccount)>)) -> (Report, [Vec<u32>; 3]) {
    let (mut blocks, mut changes) = (blocks(), changes());
    change(&mut blocks, &mut changes);
    let (report, counting, ..) = went(&blocks, &frames(&blocks), &changes);
    (report, counting)
}

#[test]
fn a_transaction_counts_only_with_the_result_that_the_peers_tell() {
    // The engine says that it has failed.
    let (report, counting) = with(|blocks, _| blocks.get_mut(&101).unwrap()[0].said.as_mut().unwrap().err = Some(FAILED));
    assert_eq!((report.other_result, counting), (1, [vec![], vec![0, 1], vec![0]]));
    // Or with another error, or that it has not failed at all.
    for said in [Some("\"AccountNotFound\""), None] {
        let (report, counting) = with(|blocks, _| blocks.get_mut(&102).unwrap()[1].said.as_mut().unwrap().err = said);
        assert_eq!((report.other_result, counting), (1, [vec![0], vec![0], vec![0]]));
    }
    // Nobody has told it yet.
    let (report, counting) = with(|blocks, _| blocks.get_mut(&102).unwrap()[0].ending = None);
    assert_eq!((report.no_result, report.other_result, counting), (1, 0, [vec![], vec![1], vec![0]]));
}

#[test]
fn a_failed_transaction_has_taken_its_fee_and_nothing_else_whatever_the_engine_says() {
    let all_but_it = [vec![0], vec![0], vec![0]];
    let silent = |ending| {
        let (report, counting) = with(|blocks, _| {
            let tx = &mut blocks.get_mut(&102).unwrap()[1];
            (tx.said, tx.ending) = (None, ending);
        });
        assert_eq!((report.told, report.counted), (3, counting.concat().len()));
        counting
    };
    assert_eq!(silent(Some(Some(FAILED))), all_but_it);
    // It has not failed, or nobody knows it. Then it can have changed everything that it can write to.
    assert_eq!([Some(None), None].map(silent), [[vec![], vec![], vec![0]], [vec![], vec![], vec![0]]]);

    // The engine says that it has sent something to the friend.
    for err in [None, Some(FAILED)] {
        let (_, counting) = with(|blocks, _| {
            let said = blocks.get_mut(&102).unwrap()[1].said.as_mut().unwrap();
            (said.err, said.after) = (err, vec![(0, 984_980), (1, 70)]);
        });
        assert_eq!(counting, all_but_it);
    }
}

#[test]
fn a_transaction_that_could_not_pay_has_changed_nothing() {
    const NO_FEE: &str = r#""InsufficientFundsForFee""#;
    let went = |said: Option<Effect<'static>>, end: u64| {
        let tx = |slot, from: Key, to: Key, ending, said| Tx {
            raw: raw(signature(slot, 0), &[from, to, SYSTEM_PROGRAM_ID], 1, &[]),
            ending: Some(ending),
            said,
        };
        // The payer keeps less than a fee, and the friend sends him something later.
        let sends = effect(&[1_000_000, 50, 1], &[(0, 2_000), (1, 993_050)]);
        let gives = effect(&[993_050, 2_000, 1], &[(0, 987_050), (1, 3_000)]);
        let blocks = BTreeMap::from([
            (101, vec![tx(101, PAYER, FRIEND, None, Some(sends))]),
            (102, vec![tx(102, PAYER, FRIEND, Some(NO_FEE), said)]),
            (103, vec![tx(103, FRIEND, PAYER, None, Some(gives))]),
            (104, Vec::new()),
        ]);
        let ends = [(PAYER, end), (FRIEND, 987_050)];
        let changes = ends.map(|(key, sum)| (key, row(SYSTEM_PROGRAM_ID, sum, Vec::new())));
        let (report, counting, ..) = went(&blocks, &frames(&blocks), &changes);
        (report.other_sum, counting)
    };
    assert_eq!(went(None, 3_000), (0, [vec![0], vec![], vec![0]]));
    // The engine says the same, or that he has lost what he had.
    let mut said = effect(&[2_000, 993_050, 1], &[]);
    (said.err, said.fee) = (Some(NO_FEE), 0);
    assert_eq!(went(Some(said.clone()), 3_000), (0, [vec![0], vec![0], vec![0]]));
    (said.fee, said.after) = (2_000, vec![(0, 0)]);
    assert_eq!(went(Some(said), 3_000), (1, [vec![0], vec![], vec![0]]));
    // The chain says that something has changed after all.
    assert_eq!(went(None, 1_000), (0, <[Vec<u32>; 3]>::default()));
}

#[test]
fn a_failed_transaction_empties_nothing() {
    // Nothing is said of what the looker has done with an account that is not there. Then the payer fails with it.
    let ends = |engine: u64, chain: u64| {
        const NEW: Key = [10; 32];
        let mut fails = effect(&[1_000_000, engine, 1], &[(0, 995_000)]);
        fails.err = Some(FAILED);
        let tx = |slot, payer: Key, ending, said| Tx {
            raw: raw(signature(slot, 0), &[payer, NEW, SYSTEM_PROGRAM_ID], 1, &[]),
            ending: Some(ending),
            said,
        };
        let blocks = BTreeMap::from([
            (101, vec![tx(101, LOOKER, None, None)]),
            (102, vec![tx(102, PAYER, Some(FAILED), Some(fails))]),
            (103, Vec::new()),
            (104, Vec::new()),
        ]);
        let ends = [(LOOKER, 85_000), (PAYER, 995_000), (NEW, chain)];
        let changes = ends.map(|(key, sum)| (key, row(SYSTEM_PROGRAM_ID, sum, Vec::new())));
        went(&blocks, &frames(&blocks), &changes).1
    };
    assert_eq!([ends(0, 0), ends(7, 7)], [[vec![], vec![0], vec![]], [vec![], vec![0], vec![]]]);
    assert_eq!([ends(0, 7), ends(7, 0)], <[[Vec<u32>; 3]; 2]>::default());
}

#[test]
fn a_transaction_counts_only_if_its_accounts_end_like_the_chain() {
    // Another sum of lamports, and of coins.
    let (report, counting) = with(|_, changes| changes[1].1.lamports = 61);
    assert_eq!((report.ended_otherwise, counting), (1, [vec![], vec![], vec![0]]));
    let (report, counting) = with(|_, changes| changes[3].1 = token(PAYER, 71));
    assert_eq!((report.ended_otherwise, counting), (1, [vec![0], vec![1], vec![0]]));
    // The coins belong to somebody else.
    let (report, counting) = with(|_, changes| changes[4].1 = token(PAYER, 30));
    assert_eq!((report.ended_otherwise, counting), (1, [vec![0], vec![1], vec![]]));
    // A token account that the engine does not tell of.
    let (report, counting) = with(|blocks, _| blocks.get_mut(&103).unwrap()[0].said.as_mut().unwrap().purses.clear());
    assert_eq!((report.torn, counting), (1, [vec![0], vec![1], vec![]]));
}

#[test]
fn a_tip_counts_even_if_the_leader_who_takes_it_out_ends_otherwise() {
    const WINNER: Key = [10; 32];
    const NEXT: Key = [13; 32];
    let left = 136 * 2_575;
    // At the end the chain has `got` for the winner, `later` more in the account for the tips, and `next` for somebody
    // who gets nothing here.
    let ending = |err, [program, beside]: [Key; 2], into, named: &[u8], tip: u64, [got, later, next]: [u64; 3]| {
        let tips = Tx {
            raw: raw(signature(101, 0), &[PAYER, into, SYSTEM_PROGRAM_ID], 1, &[]),
            ending: Some(None),
            said: Some(effect(&[1_000_000, 0, 1], &[(0, 995_000 - left - tip), (1, left + tip)])),
        };
        // One program is called behind the other.
        let mut sweeps = raw(signature(102, 0), &[LOOKER, into, WINNER, NEXT, beside, program], 2, &[]);
        let calls = sweeps.len() - 4;
        sweeps.splice(calls.., [&[2, 5, named.len() as u8], named, &[0, 4, 0, 0]].concat());
        let after: &[_] = if err == None { &[(0, 85_000), (1, left), (2, tip)] } else { &[(0, 85_000)] };
        let mut said = effect(&[90_000, left + tip, 0, 0, 0, 0], after);
        said.err = err;
        let sweeps = Tx { raw: sweeps, ending: Some(err), said: Some(said) };
        let blocks = BTreeMap::from([(101, vec![tips]), (102, vec![sweeps]), (103, Vec::new()), (104, Vec::new())]);
        // The looker has got the fees of his blocks as well.
        let ends = [(PAYER, 995_000 - left - tip), (into, left + later), (WINNER, got), (NEXT, next), (LOOKER, 92_000)];
        let changes = ends.map(|(key, sum)| (key, row(SYSTEM_PROGRAM_ID, sum, Vec::new())));
        let (report, counting, ..) = went(&blocks, &frames(&blocks), &changes);
        let otherwise = [got != tip, later > 0, next > 0].into_iter().filter(|other| *other).count();
        assert_eq!((report.told, report.ended_otherwise), (2, 1 + otherwise));
        counting
    };
    let counting = |programs, into, named: &[u8], tip, chain| ending(None, programs, into, named, tip, chain);
    let nothing = <[Vec<u32>; 3]>::default();
    let the_tip = [vec![0], vec![], vec![]];
    let alone = [TIP_PAYMENT, COMPUTE_BUDGET_PROGRAM_ID];
    for into in TIP_ACCOUNTS {
        assert_eq!(counting(alone, into, &[1, 2, 0], 10, [10, 0, 0]), the_tip);
        // Nobody has told of the next tip, but there was none in it any more.
        assert_eq!(counting(alone, into, &[1, 2, 0], 10, [10, 7, 0]), the_tip);
    }
    assert_eq!(counting(alone, [12; 32], &[1, 2, 0], 10, [10, 7, 0]), nothing);
    let tips = TIP_ACCOUNTS[0];
    // Whoever fails takes nothing out, even if there is nothing in it.
    assert_eq!(counting(alone, tips, &[1, 2, 0], 0, [0, 7, 0]), the_tip);
    assert_eq!(ending(Some(FAILED), alone, tips, &[1, 2, 0], 0, [0, 7, 0]), nothing);
    for beside in [MEMO_V1_PROGRAM_ID, MEMO_V2_PROGRAM_ID] {
        assert_eq!(counting([TIP_PAYMENT, beside], tips, &[1, 2, 0], 10, [10, 7, 0]), the_tip);
    }
    // Nobody knows to whom another program gives something.
    for programs in [[TIP_PAYMENT, [11; 32]], [COMPUTE_BUDGET_PROGRAM_ID, [11; 32]]] {
        assert_eq!(counting(programs, tips, &[1, 2, 0], 100, [100, 0, 0]), nothing);
    }
    // He who pays, or somebody else who ends otherwise, can be one of those who get the tips. Of so few he would not have
    // got anything.
    for (named, next) in [(&[1, 0, 2, 0][..], 0), (&[1, 3, 2, 0], 5)] {
        assert_eq!(counting(alone, tips, named, 99, [99, 0, next]), nothing);
        assert_eq!(counting(alone, tips, named, 100, [100, 0, next]), the_tip);
        // Whoever gets them has got more than the engine says.
        assert_eq!(counting(alone, tips, named, 100, [101, 0, next]), nothing);
    }
    assert_eq!(counting(alone, tips, &[1, 2, 0], 10, [11, 0, 0]), nothing);
}

#[test]
fn a_transaction_takes_its_fee_and_nothing_else() {
    // One lamport too much is gone, and the chain says the same: then it is not the engine that is right.
    let (report, counting) = with(|blocks, changes| {
        blocks.get_mut(&103).unwrap()[0].said.as_mut().unwrap().after = vec![(0, 84_999)];
        changes[2].1.lamports = 84_999;
    });
    assert_eq!((report.other_sum, counting), (1, [vec![0], vec![0, 1], vec![]]));
    let (report, counting) = with(|blocks, _| blocks.get_mut(&103).unwrap()[0].said.as_mut().unwrap().fee = 5_001);
    assert_eq!((report.other_sum, counting), (1, [vec![0], vec![0, 1], vec![]]));
}

#[test]
fn a_block_that_the_engine_does_not_tell_is_no_reason_to_believe_what_was_before_it() {
    let blocks = blocks();
    let mut frames = frames(&blocks);
    // The engine has run another block for this slot.
    frames.insert(102, zstd::encode_all(&frame(1, [102, 101], [0xEE; 32], &[])[..], 1).unwrap());
    let (report, counting, ..) = went(&blocks, &frames, &changes());
    assert_eq!((report.told_blocks, report.told, report.txs), (3, 2, 4));
    assert_eq!(counting, [vec![], vec![], vec![0]]);
    // Nothing at all is told.
    let (report, counting, ..) = went(&blocks, &BTreeMap::new(), &changes());
    assert_eq!((report.told_blocks, report.counted, counting), (0, 0, [vec![], vec![], vec![]]));

    // It does not know what one of the accounts has, or names one that is not there.
    let wrong: [fn(&mut Effect<'static>); 5] = [
        |effect| effect.before[1] = NO_SUM,
        |effect| effect.after.push((1, NO_SUM)),
        |effect| effect.after.push((3, 1)),
        |effect| effect.before.push(1),
        |effect| effect.calls = Some(vec![Call { outer: 0, height: 2, program: 3, accounts: &[], data: &[] }]),
    ];
    for (n, change) in wrong.into_iter().enumerate() {
        let (report, counting) = with(|blocks, _| {
            let tx = &mut blocks.get_mut(&102).unwrap()[1];
            tx.ending = Some(None);
            change(tx.said.as_mut().unwrap());
        });
        assert_eq!((report.told, counting), (3, [vec![], vec![], vec![0]]), "{n}");
    }
}

#[test]
fn nothing_counts_between_two_exact_slots_if_something_there_is_unknown() {
    let hole = |change: &dyn Fn(&mut BTreeMap<u64, Vec<Tx>>)| {
        let mut there = blocks();
        change(&mut there);
        let (report, counting, ..) = went(&there, &frames(&blocks()), &changes());
        assert_eq!((report.counted, counting.concat().len()), if report.hole.is_some() { (0, 0) } else { (4, 4) });
        report.hole
    };
    assert_eq!(hole(&|_| ()), None);
    // No block is there for one of the slots, and the next one names it.
    let missing = |slot: u64| hole(&|blocks| drop(blocks.remove(&slot)));
    assert_eq!([101, 102, 103, 104].map(missing), [102, 103, 104, 104].map(Some));
    // A transaction of a block has no row, or one that nobody can read.
    for raw in [Vec::new(), vec![7]] {
        let without = |slot: u64| hole(&|blocks| blocks.get_mut(&slot).unwrap()[0].raw = raw.clone());
        assert_eq!([101, 102, 103].map(without), [101, 102, 103].map(Some));
    }
}

#[test]
fn nothing_counts_with_a_block_of_which_a_transaction_could_not_be_read() {
    let blocks = blocks();
    let (_dir, db) = store();
    let first = db.settled_picture(0).unwrap();
    blocks.iter().for_each(|(slot, txs)| put_block(&db, *slot, txs));
    for (slot, unreadable) in [(101, true), (102, false)] {
        db.exact.touch.record(&Touches { slot, parent: slot - 1, unreadable, ..Touches::default() });
    }
    db.apply_layer(layer(X1, X2, &changes()), false).unwrap();
    let report = judge(&db, &first, &db.settled_picture(X1).unwrap(), &frames(&blocks)).unwrap();
    assert_eq!((report.hole, report.counted), (Some(101), 0));
}

#[test]
fn a_mint_that_is_gone_before_the_next_exact_slot_has_its_decimals() {
    const NFT: Key = [0x0B; 32];
    const HOLDER: Key = [0x0C; 32];
    let keys = [LOOKER, NFT, HOLDER, SPL_TOKEN_PROGRAM_ID];
    let went = |decimals: [u8; 2]| {
        let mut makes = effect(&[90_000, 0, 0, 1], &[(0, 65_000), (1, 10_000), (2, 10_000)]);
        let mut burns = effect(&[65_000, 10_000, 10_000, 1], &[(0, 80_000), (1, 0), (2, 0)]);
        makes.purses = vec![purse(2, NFT, LOOKER, [None, Some(1)])];
        burns.purses = vec![purse(2, NFT, LOOKER, [Some(1), None])];
        [&mut makes, &mut burns].into_iter().zip(decimals).for_each(|(said, known)| said.purses[0].decimals = known);
        let (mut blocks, mut changes) = (blocks(), changes());
        let txs = [makes, burns].into_iter().enumerate().map(|(place, said)| Tx {
            raw: raw(signature(103, place), &keys, 1, &[]),
            ending: Some(None),
            said: Some(said),
        });
        blocks.insert(103, txs.collect());
        changes[2].1.lamports = 80_000;
        let (report, counting, _dir, db) = went(&blocks, &frames(&blocks), &changes);
        let decimals = db.effects(103).unwrap().map_or_else(Vec::new, |effects| {
            effects.read().unwrap().iter().flat_map(|effect| &effect.purses).map(|purse| purse.decimals).collect()
        });
        (report.no_decimals, counting[2].clone(), decimals)
    };
    // The engine reads the mint behind the transaction, and the second one has closed it.
    assert_eq!(went([3, NO_DECIMALS]), (0, vec![0, 1], vec![3, 3]));
    // If nobody has them, nothing is told, rather than all but that.
    assert_eq!(went([NO_DECIMALS; 2]), (2, vec![], vec![]));
}

/// Which transactions of block 102 are told as soon as the engine has run it.
fn told_at_once(paid_without: &[Key], change: impl FnOnce(&mut Vec<Tx>)) -> Vec<u32> {
    let mut blocks = blocks();
    change(blocks.get_mut(&102).unwrap());
    let (_dir, db) = store();
    db.exact.runtime.store(Arc::new(paid_without.iter().copied().collect::<HashSet<_>>()));
    blocks.iter().for_each(|(slot, txs)| put_block(&db, *slot, txs));
    let told = JustRun::new(102, zstd::decode_all(&frames(&blocks)[&102][..]).unwrap());
    let (block, ran) = told.read(&db).unwrap().unwrap();
    assert_eq!((block.slot, block.blockhash), (102, blockhash(102)));
    ran.iter().map(|ran| ran.effect.place).collect()
}

#[test]
fn what_the_engine_says_at_once_counts_if_it_is_sure_and_if_it_can_be_true() {
    // It does not matter that nobody else has told a result yet.
    assert_eq!(told_at_once(&[], |txs| txs.iter_mut().for_each(|tx| tx.ending = None)), [0, 1]);
    let without = |place: usize, change: &dyn Fn(&mut Effect<'static>)| {
        assert_eq!(told_at_once(&[], |txs| change(txs[place].said.as_mut().unwrap())), [1 - place as u32]);
    };
    assert_eq!(told_at_once(&[], |txs| txs[0].said = None), [1]);
    without(1, &|fails| fails.before[1] = NO_SUM);
    without(1, &|fails| fails.after[0].1 += 1);
    without(1, &|fails| (fails.fee, fails.after[0].1) = (5_001, 984_989));
    // Whoever fails sends nothing.
    without(1, &|fails| fails.after = vec![(0, 984_980), (1, 70)]);
    without(0, &|pays| pays.err = Some(FAILED));
    let sends = |txs: &mut Vec<Tx>| {
        let sends = txs[1].said.as_mut().unwrap();
        (sends.err, sends.after) = (None, vec![(0, 984_980), (1, 70)]);
    };
    assert_eq!(told_at_once(&[], sends), [0, 1]);

    // The chain pays somebody without a transaction, like a validator for his blocks.
    assert_eq!(told_at_once(&[LOOKER, MINT], |_| ()), [1]);
    assert_eq!(told_at_once(&[LOOKER, FRIEND], |_| ()), [0; 0]);
    // But never the system program, though a vote account that is not set up yet names it as its validator.
    assert_eq!(told_at_once(&[SYSTEM_PROGRAM_ID], |_| ()), [0, 1]);
    // It writes the clock as well, but there is nothing to gain for it.
    let clock = EVERY_SLOT_SYSVARS[0];
    let reads_the_clock = |txs: &mut Vec<Tx>| {
        txs[1].raw = raw(signature(102, 1), &[PAYER, FRIEND, clock, SYSTEM_PROGRAM_ID], 2, &[]);
        txs[1].said.as_mut().unwrap().before.push(1);
    };
    assert_eq!(told_at_once(&[clock], reads_the_clock), [0, 1]);
}

#[test]
fn whoever_only_names_a_vote_account_is_told_at_once() {
    // Jito's, which the traders name to read it. Two of a hundred transactions had no result for minutes because of it.
    let jito = crate::types::decode_base58_32("J1to1yufRnoWn81KYg1XkTWzmKjnYSnmE2VY8DGUJ9Qv");
    let shares = crate::types::decode_base58_32("BSJU9mabq6RAZb9cYsunqts1LfZ4Fp9GDAZxFWwevumX");
    const HAS: u64 = 353_169_414_251;
    let vote = || (jito, row(crate::db::VOTE_PROGRAM_ID, HAS, vec![3]));
    let told_with = |sum: u64, rows: &[(Key, StoredAccount)], change: &dyn Fn(&StateDb)| {
        let mut blocks = blocks();
        let names = &mut blocks.get_mut(&102).unwrap()[1];
        names.raw = raw(signature(102, 1), &[PAYER, FRIEND, jito, SYSTEM_PROGRAM_ID], 2, &[]);
        names.said.as_mut().unwrap().before.insert(2, sum);
        let (_dir, db) = store_with(rows);
        // As it stands on the chain: the rewards of the epoch go to itself, the fees of the blocks to the validator.
        let mut votes = [&[3, 0, 0, 0][..], &[0xA1; 32], &[0xA2; 32], &jito, &[0xA1; 32]].concat();
        votes.resize(3_762, 0);
        let written = crate::exact::runtime_written(&jito, &votes);
        db.exact.payees.store(Arc::new(crate::exact::paid_for_blocks(&written).collect()));
        db.exact.runtime.store(Arc::new(written.into_iter().collect()));
        change(&db);
        blocks.iter().for_each(|(slot, txs)| put_block(&db, *slot, txs));
        let block = JustRun::new(102, zstd::decode_all(&frames(&blocks)[&102][..]).unwrap());
        let (_, ran) = block.read(&db).unwrap().unwrap();
        ran.iter().map(|ran| ran.effect.place).collect::<Vec<_>>()
    };
    let told = |sum: u64, rows: &[(Key, StoredAccount)]| told_with(sum, rows, &|_| ());
    assert_eq!(told(HAS, &[vote()]), [0, 1]);
    // Not if the engine has not heard yet what it has paid for its place.
    assert_eq!(told(HAS + 800_000_000, &[vote()]), [0]);
    // Not if it gets the fees of its validator itself, or a share of them.
    let collects = |db: &StateDb| db.exact.payees.store(Arc::new(HashSet::from([jito])));
    assert_eq!(told_with(HAS, &[vote()], &collects), [0]);
    let feature = |on: u8| row(crate::types::decode_base58_32("Feature111111111111111111111111111111111111"), 1, vec![on; 9]);
    assert_eq!(told(HAS, &[vote(), (shares, feature(0))]), [0, 1]);
    assert_eq!(told(HAS, &[vote(), (shares, feature(1))]), [0]);
    // Not over the first block of an epoch, which takes the ticket and pays the rewards.
    assert!(is_other_epoch(488_159_999, 488_160_000) && !is_other_epoch(488_160_000, 488_591_999));
    // And nobody else whom the chain writes without a transaction.
    assert_eq!(told(HAS, &[(jito, row(SYSTEM_PROGRAM_ID, HAS, Vec::new()))]), [0]);
}

#[test]
fn what_the_engine_says_at_once_comes_in_the_order_of_solana_and_with_its_decimals() {
    let blocks = blocks();
    let (_dir, db) = store();
    blocks.iter().for_each(|(slot, txs)| put_block(&db, *slot, txs));
    let packed = frames(&blocks);
    let read = |slot: u64| JustRun::new(slot, zstd::decode_all(&packed[&slot][..]).unwrap());
    let told = read(102);
    let (_, ran) = told.read(&db).unwrap().unwrap();
    let pays = &ran[0];
    assert_eq!((pays.tx.signature, pays.parsed.all_keys.len()), (signature(102, 0), 6));
    assert_eq!(pays.effect.before, [994_990, 1, PURSE_RENT, PURSE_RENT, 1_461_600, 60]);
    let coins = |purse: &Purse| (purse.account, purse.had(), purse.has(), purse.decimals);
    assert_eq!(
        pays.effect.purses.iter().map(coins).collect::<Vec<_>>(),
        [(2, Some(100), Some(70), 6), (3, Some(0), Some(30), 6)]
    );
    assert!(is_same(ran[1].effect.err, Some(FAILED)));
    // Solana names no token accounts of a transaction without a token program.
    assert!(read(103).read(&db).unwrap().unwrap().1[0].effect.purses.is_empty());
    // How it ended is known even if nobody knows the decimals of the coin.
    let mut blocks = blocks;
    blocks.get_mut(&102).unwrap()[0].said.as_mut().unwrap().purses[1].mint = [99; 32];
    let told = JustRun::new(102, zstd::decode_all(&frames(&blocks)[&102][..]).unwrap());
    let (_, ran) = told.read(&db).unwrap().unwrap();
    assert_eq!(ran.iter().map(Ran::knows_decimals).collect::<Vec<_>>(), [false, true]);

    // The engine has run another block than the chain has, or it is not here yet.
    for (slot, blockhash) in [(102, [0xEE; 32]), (105, blockhash(105))] {
        assert!(JustRun::new(slot, frame(2, [slot, slot - 1], blockhash, &[])).read(&db).unwrap().is_none());
    }
}

/// The first transaction of a block, in which nobody but its payer has something to lose.
fn raw_tx(slot: u64) -> Vec<u8> {
    raw(signature(slot, 0), &[PAYER, FRIEND, SYSTEM_PROGRAM_ID], 1, &[])
}

/// The engine has run a block with only that transaction, and it went well.
fn hear_one(db: &StateDb, slot: u64) {
    put_block(db, slot, &[Tx { raw: raw_tx(slot), ending: None, said: None }]);
    let told = [(signature(slot, 0), effect(&[1_000_000, 50, 1], &[(0, 995_000)]))];
    db.hear(&JustRun::new(slot, frame(2, [slot, slot - 1], blockhash(slot), &told))).unwrap();
}

#[test]
fn the_first_word_of_the_engine_is_kept_until_it_takes_it_back() {
    let blocks = blocks();
    let (_dir, db) = store();
    blocks.iter().for_each(|(slot, txs)| put_block(&db, *slot, txs));
    let packed = frames(&blocks);
    let hear = |slot: u64| {
        let block = JustRun::new(slot, zstd::decode_all(&packed[&slot][..]).unwrap());
        let heard = db.hear(&block).unwrap().map(|(_, ran)| ran.len());
        heard
    };
    let chain = |slot: u64| db.chain_block(slot).unwrap().unwrap();
    let said = |slot: u64| [0, 1].map(|place| db.first_word(&chain(slot), place));
    assert_eq!(said(102), [None, None]);
    assert_eq!([101, 102].map(hear), [Some(1), Some(2)]);
    let well = Some(None);
    assert_eq!(said(101), [well.clone(), None]);
    let [first, second] = said(102);
    assert!(first == well && is_same(second.unwrap().as_deref(), Some(FAILED)));
    // It was another block that the engine has run for this slot.
    assert_eq!(db.first_word(&ChainBlock { blockhash: [0xEE; 32], ..chain(101) }, 0), None);

    db.take_back(102..=103);
    // One of them was still on its way.
    assert_eq!(hear(103), Some(1));
    assert_eq!([101, 102, 103].map(said), [[well, None], [None, None], [None, None]]);
}

#[test]
fn only_the_first_words_of_the_newest_blocks_are_kept() {
    let (_dir, db) = store();
    let slots = [101, 102, 101 + TOLD_WITHIN, 102 + TOLD_WITHIN];
    let mut kept = Vec::new();
    for slot in slots {
        hear_one(&db, slot);
        let is_kept = |slot: &u64| {
            let block = db.chain_block(*slot).unwrap();
            block.is_some_and(|block| db.first_word(&block, 0).is_some())
        };
        kept.push(slots.iter().filter(|slot| is_kept(slot)).count());
    }
    assert_eq!(kept, [1, 2, 3, 3]);
}

#[test]
fn only_so_many_blocks_and_so_many_bytes_wait() {
    let mut waiting = BTreeMap::new();
    let mut slots_with = |slot, wrong_from| {
        put(&mut waiting, Told { head: Head { slot, wrong_from }, packed: vec![7; 10] }, 30);
        waiting.keys().copied().collect::<Vec<u64>>()
    };
    assert_eq!([1, 2, 3].map(|slot| slots_with(slot, 0))[2], [1, 2, 3]);
    assert_eq!(slots_with(4, 0), [2, 3, 4]);
    // The engine takes back what it has told from the third one on. What it tells later is right again.
    assert_eq!(slots_with(5, 3), [2]);
    assert_eq!(slots_with(6, 7), [2, 6]);
    assert_eq!(slots_with(7, 0), [2, 6, 7]);
    assert_eq!(slots_with(TOLD_WITHIN + 6, 0), [6, 7, TOLD_WITHIN + 6]);
}

#[test]
fn a_window_is_judged_when_its_last_exact_slot_is_there() {
    let blocks = blocks();
    let (_dir, db) = store();
    let (waiting, stop) = (Waiting::new(frames(&blocks)), AtomicBool::new(false));
    waiting.lock().insert(99, Vec::new());
    waiting.lock().insert(X2 + 1, vec![7]);
    let look = |first| look(&db, &waiting, &stop, first);
    let first = look(None).unwrap();
    // What lies before the first exact slot that it sees is of no use.
    assert_eq!((first.slot, waiting.lock().keys().copied().collect::<Vec<_>>()), (X1, vec![101, 102, 103, 104, 105]));

    blocks.iter().for_each(|(slot, txs)| put_block(&db, *slot, txs));
    let first = look(Some(first)).unwrap();
    assert_eq!((first.slot, waiting.lock().len(), db.effects(101).unwrap().is_some()), (X1, 5, false));
    let last_window = || {
        let last = db.last_window();
        (last.from, last.to, last.transactions, last.told)
    };
    assert_eq!(last_window(), (0, 0, 0, 0));

    db.apply_layer(layer(X1, X2, &changes()), false).unwrap();
    assert!(is_ready(&db, &waiting, X1, X2) && !is_ready(&db, &waiting, X1, X2 + 1));
    let next = look(Some(first)).unwrap();
    assert_eq!((next.slot, waiting.lock().keys().copied().collect::<Vec<_>>()), (X2, vec![105]));
    assert!([101, 102, 103].iter().all(|slot| db.effects(*slot).unwrap().is_some()));
    assert_eq!(last_window(), (X1, X2, 4, 4));
}

/// The window with a store in which no peer has told yet how the transactions ended. The engine has told all of them, and
/// the chain can have paid these accounts without a transaction.
fn window_without_results(paid_without: &[Key]) -> (TempDir, StateDb, Waiting) {
    let mut blocks = blocks();
    blocks.values_mut().flatten().for_each(|tx| tx.ending = None);
    let (dir, db) = store();
    db.exact.runtime.store(Arc::new(paid_without.iter().copied().collect::<HashSet<_>>()));
    blocks.iter().for_each(|(slot, txs)| put_block(&db, *slot, txs));
    let frames = frames(&blocks);
    for (slot, frame) in &frames {
        db.hear(&JustRun::new(*slot, zstd::decode_all(&frame[..]).unwrap())).unwrap();
    }
    (dir, db, Waiting::new(frames))
}

/// What a peer tells about the three blocks.
fn hear_peer(db: &StateDb, peer: &str, blocks: &[(u64, &[(u8, Option<&[u8]>)])]) {
    db.hear_results(peer, &status_cache_of(blocks, 0, |slot, place| signature(slot, place.into()))).unwrap();
}

const ENDINGS: [(u64, &[(u8, Option<&[u8]>)]); 3] =
    [(101, &[(0, None)]), (102, &[(0, None), (1, Some(CUSTOM_1))]), (103, &[(0, None)])];

#[test]
fn with_one_peer_and_the_engine_everything_counts() {
    let (_dir, db, waiting) = window_without_results(&[LOOKER]);
    let first = db.settled_picture(0).unwrap();
    db.apply_layer(layer(X1, X2, &changes()), false).unwrap();
    assert!(has_to_wait(&db, &waiting, X1, X2));
    // The engine is not sure what this one had, so nobody hears its word at once. As a second witness it counts.
    assert_eq!(db.first_word(&db.chain_block(103).unwrap().unwrap(), 0), None);
    hear_peer(&db, "10.0.0.1", &ENDINGS);
    assert!(is_ready(&db, &waiting, X1, X2) && !has_to_wait(&db, &waiting, X1, X2));
    assert_eq!(look(&db, &waiting, &AtomicBool::new(false), Some(first)).unwrap().slot, X2);
    let last = db.last_window();
    assert_eq!((last.from, last.to, last.transactions, last.told, db.judged_slot()), (X1, X2, 4, 4, X2));
}

#[test]
fn the_engine_is_a_witness_of_blocks_too_that_nobody_has_heard_of_at_once() {
    let mut blocks = blocks();
    blocks.values_mut().flatten().for_each(|tx| tx.ending = None);
    let (_dir, db) = store();
    blocks.iter().for_each(|(slot, txs)| put_block(&db, *slot, txs));
    let waiting = Waiting::new(frames(&blocks));
    let first = db.settled_picture(0).unwrap();
    db.apply_layer(layer(X1, X2, &changes()), false).unwrap();
    hear_peer(&db, "10.0.0.1", &ENDINGS);
    assert_eq!(db.told_without_engine(X1, X2), [101, 102, 103]);
    assert!(has_to_wait(&db, &waiting, X1, X2));
    look(&db, &waiting, &AtomicBool::new(false), Some(first)).unwrap();
    assert_eq!((db.last_window().told, db.told_without_engine(X1, X2), db.judged_slot()), (4, Vec::new(), X2));
    assert!([101, 102, 103].iter().all(|slot| db.effects(*slot).unwrap().is_some()));
}

#[test]
fn the_verdict_waits_until_somebody_tells_the_results() {
    let (_dir, db, waiting) = window_without_results(&[]);
    let first = db.settled_picture(0).unwrap();
    db.apply_layer(layer(X1, X2, &changes()), false).unwrap();
    let block = db.chain_block(102).unwrap().unwrap();
    let said = |db: &StateDb| db.first_effects(&block).unwrap().map(|effects| effects.read().unwrap().len());
    // The peer says something else about the payment than the engine.
    hear_peer(&db, "10.0.0.1", &[ENDINGS[0], (102, &[(0, Some(CUSTOM_1)), (1, Some(CUSTOM_1))]), ENDINGS[2]]);
    // It goes on being told by the word of the engine as long as the chain is not too far ahead.
    let stop = AtomicBool::new(false);
    std::thread::scope(|scope| {
        let judge = scope.spawn(|| look(&db, &waiting, &stop, Some(first)).unwrap().slot);
        std::thread::sleep(Duration::from_millis(700));
        assert!(!judge.is_finished() && has_to_wait(&db, &waiting, X1, X2));
        assert_eq!((said(&db), db.effects(102).unwrap().is_some(), db.judged_slot()), (Some(2), false, 0));
        hear_peer(&db, "10.0.0.2", &ENDINGS);
        assert_eq!(judge.join().unwrap(), X2);
    });
    assert_eq!((db.last_window().told, db.judged_slot()), (4, X2));
    assert_eq!(db.effects(102).unwrap().unwrap().read().unwrap().len(), 2);
}

#[test]
fn the_verdict_does_not_wait_for_ever() {
    let (_dir, db, waiting) = window_without_results(&[]);
    let first = db.settled_picture(0).unwrap();
    db.apply_layer(layer(X1, X2, &changes()), false).unwrap();
    put_block(&db, X2 + JUDGED_WITHIN - 1, &[]);
    assert!(has_to_wait(&db, &waiting, X1, X2));
    put_block(&db, X2 + JUDGED_WITHIN, &[]);
    assert!(!has_to_wait(&db, &waiting, X1, X2));
    look(&db, &waiting, &AtomicBool::new(false), Some(first)).unwrap();
    // The word of the engine alone settles nothing.
    assert_eq!((db.last_window().transactions, db.last_window().told, db.judged_slot()), (4, 0, X2));
    assert!([101, 102, 103].iter().all(|slot| db.effects(*slot).unwrap().is_none()));
}

/// Answers like the engine's side of the node, out of `blocks`, and writes down what it is asked. The first question for
/// what comes behind `early` comes too early.
async fn node(blocks: Arc<Lock<BTreeMap<u64, Vec<u8>>>>, asked: Arc<Lock<Vec<u64>>>, early: u64) -> String {
    let answer = move |Path(after): Path<u64>| async move {
        let is_early = after == early && !asked.lock().contains(&after);
        asked.lock().push(after);
        let next = blocks.lock().range(after + 1..).next().map(|(_, raw)| raw.clone());
        next.filter(|_| !is_early).ok_or(StatusCode::NOT_FOUND)
    };
    let router = axum::Router::new().route("/market/results/:after", axum::routing::get(answer));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    tokio::spawn(async move { axum::serve(listener, router).await });
    url
}

#[tokio::test]
async fn the_engine_is_asked_for_every_block() {
    let raw = |slot: u64| frame(1, [slot, slot - 1], blockhash(slot), &[]);
    let told = Arc::new(Lock::new(BTreeMap::from([99, 101, 102, 104].map(|slot| (slot, raw(slot))))));
    let asked = Arc::new(Lock::default());
    let url = node(Arc::clone(&told), Arc::clone(&asked), 0).await;
    let (_dir, db) = store();
    let (db, waiting, stop) = (Arc::new(db), Arc::new(Waiting::default()), Arc::new(AtomicBool::new(false)));
    let (to, just_run) = sync_channel(16);
    let asking = {
        let (db, waiting, stop) = (Arc::clone(&db), Arc::clone(&waiting), Arc::clone(&stop));
        tokio::spawn(async move { keep_asking(&db, &url, &waiting, &to, &stop).await })
    };
    let wait_for = |slot: u64| {
        let waiting = Arc::clone(&waiting);
        async move {
            for _ in 0..1_000 {
                if waiting.lock().contains_key(&slot) {
                    return;
                }
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
            panic!("block {slot} has not come");
        }
    };
    wait_for(104).await;
    // There was one, so it asks for the next two at once.
    let mut first = asked.lock()[..3].to_vec();
    first.sort_unstable();
    assert_eq!(first, [100, 101, 102]);
    assert_eq!(waiting.lock().keys().copied().collect::<Vec<_>>(), [101, 102, 104]);
    assert_eq!(zstd::decode_all(&waiting.lock()[&102][..]).unwrap(), raw(102));

    // An answer that is not what was asked for is not taken, and the next question is the same again.
    told.lock().insert(105, raw(98));
    tokio::time::sleep(Duration::from_millis(600)).await;
    told.lock().insert(105, raw(105));
    wait_for(105).await;
    assert_eq!(waiting.lock().keys().copied().collect::<Vec<_>>(), [101, 102, 104, 105]);
    // With this one the engine says that it was wrong before.
    hear_one(&db, 105);
    let block = db.chain_block(105).unwrap().unwrap();
    assert_eq!(db.first_word(&block, 0), Some(None));
    let mut takes_back = raw(106);
    takes_back[8..16].copy_from_slice(&105u64.to_le_bytes());
    told.lock().insert(106, takes_back);
    // Until it says so no more, nobody believes it what is in an account.
    while !db.is_engine_wrong() {
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    told.lock().insert(107, raw(107));
    wait_for(107).await;
    assert!(!db.is_engine_wrong());
    assert_eq!(waiting.lock().keys().copied().collect::<Vec<_>>(), [101, 102, 104, 107]);
    assert_eq!(db.first_word(&block, 0), None);
    // After a long pause the old ones are of no use any more.
    told.lock().insert(2_103, raw(2_103));
    wait_for(2_103).await;
    assert_eq!(waiting.lock().keys().copied().collect::<Vec<_>>(), [104, 107, 2_103]);
    stop.store(true, Ordering::Release);
    asking.await.unwrap();
    // Each one has gone on at once, but not the one that was taken back with its own word.
    assert_eq!(just_run.iter().map(|block| block.slot).collect::<Vec<_>>(), [101, 102, 104, 105, 107, 2_103]);
}

#[tokio::test]
async fn a_block_that_is_done_between_two_questions_is_not_left_out() {
    let raw = |slot: u64| frame(1, [slot, slot - 1], blockhash(slot), &[]);
    let told = Arc::new(Lock::new(BTreeMap::from([101, 102, 103].map(|slot| (slot, raw(slot))))));
    let url = node(told, Arc::default(), 101).await;
    let (_dir, db) = store();
    let (db, waiting, stop) = (Arc::new(db), Arc::new(Waiting::default()), Arc::new(AtomicBool::new(false)));
    let asking = {
        let (waiting, stop) = (Arc::clone(&waiting), Arc::clone(&stop));
        // Nobody takes what is just run, and that holds up nothing.
        let (to, _) = sync_channel(1);
        tokio::spawn(async move { keep_asking(&db, &url, &waiting, &to, &stop).await })
    };
    // Behind 101 it asks for two at once. For the first one nothing is there yet, and the second one finds 103.
    for _ in 0..1_000 {
        if waiting.lock().contains_key(&103) {
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    stop.store(true, Ordering::Release);
    asking.await.unwrap();
    assert_eq!(waiting.lock().keys().copied().collect::<Vec<_>>(), [101, 102, 103]);
}

/// `TOLD_BLOCKS` is a file with blocks of the real engine: each one without the two slots ahead, behind its length.
#[test]
#[ignore = "needs blocks of the engine"]
fn blocks_of_the_real_engine_are_read_and_get_small() {
    let all = std::fs::read(std::env::var("TOLD_BLOCKS").unwrap()).unwrap();
    let (mut rest, mut blocks, mut txs, mut sizes) = (&all[..], 0, 0, [0; 3]);
    let mut took = [Duration::ZERO; 3];
    while let Some((length, behind)) = rest.split_first_chunk::<4>() {
        let (raw, behind) = behind.split_at(u32::from_le_bytes(*length) as usize);
        rest = behind;
        let raw = [&[0; 16], raw].concat();
        let mut time = |n: usize, began: std::time::Instant| took[n] += began.elapsed();
        let began = std::time::Instant::now();
        let read = Frame::read(&raw).unwrap();
        time(0, began);
        let effects: Vec<Effect<'_>> = read.txs.into_iter().map(|(_, effect)| effect).collect();
        let encoded = bincode::serialize(&effects).unwrap();
        let began = std::time::Instant::now();
        let packed = zstd::encode_all(&encoded[..], PACKING).unwrap();
        time(1, began);
        let began = std::time::Instant::now();
        let unpacked = zstd::decode_all(&packed[..]).unwrap();
        assert_eq!(bincode::deserialize::<Vec<Effect<'_>>>(&unpacked).unwrap(), effects);
        time(2, began);
        (blocks, txs) = (blocks + 1, txs + effects.len());
        sizes.iter_mut().zip([raw.len(), encoded.len(), packed.len()]).for_each(|(sum, size)| *sum += size);
    }
    let [raw, encoded, packed] = sizes.map(|size| size / blocks);
    println!("{blocks} blocks, {txs} transactions; bytes a block: {raw} told, {encoded} encoded, {packed} packed");
    let [read, pack, unpack] = took.map(|took| took / blocks as u32);
    println!("a block takes {read:?} to read, {pack:?} to pack and {unpack:?} to unpack and check");
}
