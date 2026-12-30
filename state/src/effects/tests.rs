//! Tests of what counts of the engine's numbers, from its bytes to the store.

use super::super::judge::Judge;
use super::super::listen::{is_ready, keep_asking, look, Waiting};
use super::super::Effects;
use super::*;
use crate::exact_tests::layer;
use crate::types::{encode_pubkey, encode_signature, StoredBlock, ALT_PROGRAM_ID, SYSTEM_PROGRAM_ID};
use axum::extract::Path;
use axum::http::StatusCode;
use parking_lot::Mutex as Lock;
use std::sync::atomic::{AtomicBool, Ordering};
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
    let raw = frame(1, [105, 103], [9; 32], &txs);

    assert_eq!(super::super::frame::slots(&raw).unwrap(), (105, 103));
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

fn sol(lamports: u64) -> Stand {
    Stand { lamports, ..Stand::default() }
}

fn coins(amount: u64) -> Stand {
    Stand { lamports: 2, purse: 1, amount }
}

enum Said<'a> {
    /// The accounts with what they have before and afterwards.
    Told(&'a [(Key, Stand, Stand)]),
    /// The same, but something else is wrong about it.
    Unfit(&'a [(Key, Stand, Stand)]),
    /// Nothing is said of a transaction that writes these.
    Missed(&'a [Key]),
}
use Said::*;

/// Which transactions count, how many accounts are torn, and how many end otherwise.
fn judged(begin: &[(Key, Stand)], txs: &[Said<'_>], end: &[(Key, Stand)]) -> (Vec<bool>, usize, usize) {
    let mut judge = Judge::default();
    begin.iter().for_each(|(key, stand)| judge.meet(*key, Some(*stand)));
    for tx in txs {
        match tx {
            Told(stands) => judge.hear(stands.iter().map(|(key, before, after)| (key, *before, *after)), true),
            Unfit(stands) => judge.hear(stands.iter().map(|(key, before, after)| (key, *before, *after)), false),
            Missed(keys) => judge.miss(keys.iter()),
        }
    }
    let end: HashMap<Key, Stand> = end.iter().copied().collect();
    let verdict = judge.verdict(|keys| Ok(keys.iter().map(|key| end.get(key).copied()).collect())).unwrap();
    assert_eq!(verdict.accounts, begin.len());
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
fn what_does_not_fit_puts_out_only_itself() {
    let txs = [
        Told(&[(A, sol(10), sol(9)), (B, sol(1), sol(2))]),
        Unfit(&[(A, sol(9), sol(8))]),
        Told(&[(A, sol(8), sol(7))]),
    ];
    let (begin, end) = ([(A, sol(10)), (B, sol(1))], [(A, sol(7)), (B, sol(2))]);
    assert_eq!(judged(&begin, &txs, &end), (vec![true, false, true], 0, 0));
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
    let dir = tempdir().unwrap();
    let db = StateDb::open(dir.path(), 16).unwrap();
    let mut mint = vec![0; 82];
    (mint[44], mint[45]) = (6, 1);
    let rows = [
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
    db.set_full_slot(X1).unwrap();
    db.set_snapshot_ready(X1).unwrap();
    (dir, db)
}

/// A transaction with one signature that calls the last one of its own keys. So many of them from the end are only read.
fn raw(signature: [u8; 64], keys: &[Key], read_only: u8, tables: &[(Key, &[u8], &[u8])]) -> Vec<u8> {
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
        signatures: stored.iter().map(|tx| encode_signature(&tx.signature)).collect(),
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
    watch: Option<&dyn Watch>,
) -> (Report, [Vec<u32>; 3], TempDir, StateDb) {
    let (dir, db) = store();
    let report = {
        let first = db.settled_picture(0).unwrap();
        blocks.iter().for_each(|(slot, txs)| put_block(&db, *slot, txs));
        db.apply_layer(layer(X1, X2, changes), false).unwrap();
        assert!(db.settled_picture(X2).is_none());
        judge(&db, &first, &db.settled_picture(X1).unwrap(), frames, watch).unwrap()
    };
    let places = |effects: Effects| {
        assert_eq!(effects.window, (X1, X2));
        effects.read().unwrap().iter().map(|effect| effect.place).collect()
    };
    let counting = [101, 102, 103].map(|slot| db.effects(slot).unwrap().map_or_else(Vec::new, places));
    (report, counting, dir, db)
}

#[test]
fn everything_that_fits_is_kept_in_the_order_of_solana() {
    let blocks = blocks();
    let (report, counting, dir, db) = went(&blocks, &frames(&blocks), &changes(), None);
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
    let (report, counting, ..) = went(&blocks, &frames(&blocks), &changes, None);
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
    assert_eq!((report.other_result, counting), (1, [vec![0], vec![1], vec![0]]));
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
    let (report, counting, ..) = went(&blocks, &frames, &changes(), None);
    assert_eq!((report.told_blocks, report.told, report.txs), (3, 2, 4));
    assert_eq!(counting, [vec![], vec![], vec![0]]);
    // Nothing at all is told.
    let (report, counting, ..) = went(&blocks, &BTreeMap::new(), &changes(), None);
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
        let (report, counting) = with(|blocks, _| change(blocks.get_mut(&102).unwrap()[1].said.as_mut().unwrap()));
        assert_eq!((report.told, counting), (3, [vec![], vec![], vec![0]]), "{n}");
    }
}

/// Writes down everything that it hears of the transactions that name an account.
struct Notes(Key, Lock<Vec<(u64, u64, Vec<([u8; 64], usize, Option<u64>, bool)>)>>);

impl Watch for Notes {
    fn wants(&self, keys: &[Key]) -> bool {
        keys.contains(&self.0)
    }

    fn hear(&self, slot: u64, parent: u64, txs: &[Seen<'_>]) {
        let note = |tx: &Seen<'_>| {
            let first = tx.effect.as_ref().map(|effect| effect.before[0]);
            (tx.signature, tx.keys.len(), first, tx.counts)
        };
        self.1.lock().push((slot, parent, txs.iter().map(note).collect()));
    }
}

#[test]
fn a_watch_hears_of_every_block_and_of_its_own_transactions() {
    let mut blocks = blocks();
    blocks.get_mut(&101).unwrap()[0].said = None;
    let notes = Notes(FRIEND, Lock::default());
    let (_, counting, ..) = went(&blocks, &frames(&blocks), &changes(), Some(&notes));
    assert_eq!(counting, [vec![], vec![0, 1], vec![0]]);
    let heard = [
        (101, 100, vec![(signature(101, 0), 3, None, false)]),
        (102, 101, vec![(signature(102, 0), 6, Some(994_990), true), (signature(102, 1), 3, Some(989_990), true)]),
        (103, 102, vec![]),
        (104, 103, vec![]),
    ];
    assert_eq!(*notes.1.lock(), heard);
}

#[test]
fn a_window_is_judged_when_its_last_exact_slot_is_there() {
    let blocks = blocks();
    let (_dir, db) = store();
    let (waiting, stop) = (Waiting::new(frames(&blocks)), AtomicBool::new(false));
    waiting.lock().insert(99, Vec::new());
    waiting.lock().insert(X2 + 1, vec![7]);
    let look = |first| look(&db, &waiting, None, &stop, first);
    let first = look(None).unwrap();
    // What lies before the first exact slot that it sees is of no use.
    assert_eq!((first.slot, waiting.lock().keys().copied().collect::<Vec<_>>()), (X1, vec![101, 102, 103, 104, 105]));

    blocks.iter().for_each(|(slot, txs)| put_block(&db, *slot, txs));
    let first = look(Some(first)).unwrap();
    assert_eq!((first.slot, waiting.lock().len(), db.effects(101).unwrap().is_some()), (X1, 5, false));

    db.apply_layer(layer(X1, X2, &changes()), false).unwrap();
    assert!(is_ready(&db, &waiting, X2) && !is_ready(&db, &waiting, X2 + 1));
    let next = look(Some(first)).unwrap();
    assert_eq!((next.slot, waiting.lock().keys().copied().collect::<Vec<_>>()), (X2, vec![105]));
    assert!([101, 102, 103].iter().all(|slot| db.effects(*slot).unwrap().is_some()));
}

/// Answers like the engine's side of the node, out of `blocks`, and writes down what it is asked.
async fn node(blocks: Arc<Lock<BTreeMap<u64, Vec<u8>>>>, asked: Arc<Lock<Vec<u64>>>) -> String {
    let answer = move |Path(after): Path<u64>| async move {
        asked.lock().push(after);
        let next = blocks.lock().range(after + 1..).next().map(|(_, raw)| raw.clone());
        next.ok_or(StatusCode::NOT_FOUND)
    };
    let router = axum::Router::new().route("/market/results/:after", axum::routing::get(answer));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    tokio::spawn(async move { axum::serve(listener, router).await });
    url
}

#[tokio::test]
async fn the_engine_is_asked_for_one_block_after_the_other() {
    let raw = |slot: u64| frame(1, [slot, slot - 1], blockhash(slot), &[]);
    let told = Arc::new(Lock::new(BTreeMap::from([99, 101, 102, 104].map(|slot| (slot, raw(slot))))));
    let asked = Arc::new(Lock::default());
    let url = node(Arc::clone(&told), Arc::clone(&asked)).await;
    let (_dir, db) = store();
    let (db, waiting, stop) = (Arc::new(db), Arc::new(Waiting::default()), Arc::new(AtomicBool::new(false)));
    let asking = {
        let (db, waiting, stop) = (Arc::clone(&db), Arc::clone(&waiting), Arc::clone(&stop));
        tokio::spawn(async move { keep_asking(&db, &url, &waiting, &stop).await })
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
    assert_eq!(asked.lock()[..4], [100, 101, 102, 104]);
    assert_eq!(waiting.lock().keys().copied().collect::<Vec<_>>(), [101, 102, 104]);
    assert_eq!(zstd::decode_all(&waiting.lock()[&102][..]).unwrap(), raw(102));

    // An answer that is not what was asked for is not taken, and the next question is the same again.
    told.lock().insert(105, raw(98));
    tokio::time::sleep(Duration::from_millis(600)).await;
    told.lock().insert(105, raw(105));
    wait_for(105).await;
    assert_eq!(waiting.lock().keys().copied().collect::<Vec<_>>(), [101, 102, 104, 105]);
    // After a long pause the old ones are of no use any more.
    told.lock().insert(2_103, raw(2_103));
    wait_for(2_103).await;
    assert_eq!(waiting.lock().keys().copied().collect::<Vec<_>>(), [104, 105, 2_103]);
    stop.store(true, Ordering::Release);
    asking.await.unwrap();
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
