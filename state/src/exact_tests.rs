//! Tests of what `StateDb` calls exact, and at which slot. The rules stand at the top of `exact.rs`.

use crate::db::lists::ListOf;
use crate::db::{Fit, Most, Picture, StateDb, Wanted, LOADER_V4_ID, VOTE_PROGRAM_ID};
use crate::exact::tests::{account, file};
use crate::exact::{Broken, ExactAccount, Key, Layer, Touches, EVERY_SLOT_SYSVARS};
use crate::solana::{AddressTableLookup, CompiledInstruction, ParsedTx};
use crate::types::{StoredAccount, StoredBlock, ALT_PROGRAM_ID, SPL_TOKEN_PROGRAM_ID, SYSTEM_PROGRAM_ID};
use rand::rngs::StdRng;
use rand::{Rng, SeedableRng};
use std::collections::{BTreeMap, HashMap};
use std::ops::RangeInclusive;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;
use tempfile::{tempdir, TempDir};

fn open() -> (TempDir, StateDb) {
    let dir = tempdir().unwrap();
    let db = StateDb::open(dir.path(), 16).unwrap();
    (dir, db)
}

/// A layer with one account file whose label says nothing about the slots of the accounts.
pub fn layer(base: u64, slot: u64, accounts: &[(Key, StoredAccount)]) -> Layer {
    let mut layer = Layer::new(base, slot);
    layer.add_file(base.saturating_sub(77), file(accounts)).unwrap();
    layer
}

pub fn record(db: &StateDb, slot: u64, parent: u64, keys: &[Key]) {
    record_block(db, slot, parent, true, keys);
}

fn record_block(db: &StateDb, slot: u64, parent: u64, complete: bool, keys: &[Key]) {
    let block = StoredBlock {
        slot,
        blockhash: format!("hash{slot}"),
        parent_slot: parent,
        block_time: 1,
        tx_count: 1,
        signatures: Vec::new(),
    };
    let touches = Touches {
        slot,
        parent,
        hash: (slot * 1_000 + parent).to_be_bytes(),
        unreadable: !complete,
        keys: keys.to_vec(),
        ..Touches::default()
    };
    db.put_block_with_touches(&block, &[], &[], Some(&touches)).unwrap();
}

fn read(db: &StateDb, key: Key) -> ExactAccount {
    db.read_exact(&[key]).unwrap().accounts.remove(0)
}

fn lamports(a: &ExactAccount) -> Option<u64> {
    a.row.as_ref().map(|row| row.lamports)
}

fn sol(lamports: u64) -> StoredAccount {
    let mut a = account(0, lamports, b"");
    a.owner = SYSTEM_PROGRAM_ID;
    a
}

fn token(mint: Key, owner: Key, amount: u64) -> StoredAccount {
    let mut data = vec![0u8; 165];
    data[0..32].copy_from_slice(&mint);
    data[32..64].copy_from_slice(&owner);
    data[64..72].copy_from_slice(&amount.to_le_bytes());
    data[108] = 1;
    let mut a = account(0, 2_039_280, &data);
    a.owner = SPL_TOKEN_PROGRAM_ID;
    a
}

const A: Key = [0xA1; 32];
const B: Key = [0xB2; 32];
const C: Key = [0xC3; 32];
const D: Key = [0xD4; 32];
const E: Key = [0xE5; 32];

#[test]
fn the_first_layer_works_on_top_of_a_half_loaded_full_snapshot() {
    let (_dir, db) = open();
    // Rows of a full snapshot of slot 100 that is not in completely.
    let old = |lamports| StoredAccount { slot: 90, ..sol(lamports) };
    db.bulk_put_snapshot_batch(&[(A, old(1)), (B, old(2))]).unwrap();
    record(&db, 205, 204, &[C]);
    assert_eq!((db.exact_slot(), db.contiguous_slot()), (0, 0));
    assert!(!read(&db, A).exact);

    let report = db.apply_layer(layer(80, 200, &[(A, sol(10)), (C, sol(30))]), false).unwrap();
    assert_eq!((report.accounts, report.changed, report.started_over), (2, 2, false));
    assert_eq!((db.exact_slot(), db.layer_base(), db.full_slot()), (200, 80, 0));

    // From the layer: exact, although its label is older than the stored row.
    let a = read(&db, A);
    assert_eq!((lamports(&a), a.known, a.exact, a.partial, a.touched), (Some(10), true, true, false, false));
    // Only from the incomplete full snapshot: a newer version may still come.
    let b = read(&db, B);
    assert_eq!((lamports(&b), b.known, b.exact, b.partial), (Some(2), true, false, true));
    // Never seen: we do not know whether there is such an account.
    let d = read(&db, D);
    assert_eq!((lamports(&d), d.known, d.exact, d.partial), (None, false, false, false));

    // The blocks do not connect to the layer, so nothing is called exact later than its slot.
    assert_eq!((a.slot, read(&db, C).slot, db.contiguous_slot()), (200, 200, 200));

    // An old version of A that comes in later does not get in front.
    db.bulk_put_snapshot_batch(&[(A, old(5)), (D, old(4))]).unwrap();
    assert_eq!((lamports(&read(&db, A)), lamports(&read(&db, D))), (Some(10), Some(4)));
    assert!(read(&db, D).partial && !db.covers_all());
}

/// A full snapshot of slot 100 with some rows.
fn with_full(rows: &[(Key, u64)]) -> (TempDir, StateDb) {
    let (dir, db) = open();
    let rows: Vec<_> = rows
        .iter()
        .map(|(key, lamports)| (*key, StoredAccount { slot: 60, ..sol(*lamports) }))
        .collect();
    db.bulk_put_snapshot_batch(&rows).unwrap();
    db.set_full_slot(100).unwrap();
    (dir, db)
}

#[test]
fn a_full_snapshot_is_exact_at_its_own_slot_and_layers_on_its_base_follow_it() {
    let (_dir, db) = with_full(&[(A, 1), (B, 2)]);
    assert_eq!((db.exact_slot(), db.full_slot(), db.covers_all()), (100, 100, true));
    for (key, value) in [(A, Some(1)), (B, Some(2)), (D, None)] {
        let a = read(&db, key);
        assert_eq!((lamports(&a), a.known, a.exact, a.slot), (value, true, true, 100));
    }
    // No recorded blocks at all, but the layer starts where the full snapshot ends.
    db.apply_layer(layer(100, 200, &[(A, sol(10)), (C, sol(3))]), false).unwrap();
    for (key, value) in [(A, Some(10)), (B, Some(2)), (C, Some(3)), (D, None)] {
        let a = read(&db, key);
        assert_eq!((lamports(&a), a.known, a.exact, a.slot), (value, true, true, 200));
    }
}

#[test]
fn a_layer_with_a_base_below_the_full_snapshot_is_refused() {
    // B was opened between 80 and 100, so it is in the full snapshot. It has been closed since, and the
    // layer of a validator with base 80 says nothing about it.
    let (_dir, db) = with_full(&[(A, 1), (B, 2)]);
    assert!(db.apply_layer(layer(80, 200, &[(A, sol(10))]), false).is_err());
    assert_eq!((db.exact_slot(), lamports(&read(&db, A))), (100, Some(1)));
    // If we go on with it nevertheless, only what it lists is exact.
    let report = db.apply_layer(layer(80, 200, &[(A, sol(10))]), true).unwrap();
    assert!(report.started_over && !db.covers_all());
    assert!(read(&db, A).exact && !read(&db, B).exact && !read(&db, D).exact);
    // Not even a layer on the base of the full snapshot makes it whole again.
    db.apply_layer(layer(100, 210, &[(A, sol(10)), (B, sol(0))]), true).unwrap();
    assert!(!db.covers_all() && !read(&db, D).exact);
    assert_eq!((lamports(&read(&db, B)), read(&db, B).exact), (None, true));
}

#[test]
fn with_the_blocks_in_between_a_base_below_the_full_snapshot_leaves_only_touched_accounts_in_doubt() {
    let (_dir, db) = with_full(&[(A, 1), (B, 2), (C, 3)]);
    record(&db, 101, 100, &[A, B]);
    let report = db.apply_layer(layer(80, 101, &[(A, sol(10))]), false).unwrap();
    assert_eq!((report.told, report.lost, db.covers_all()), (true, 1, true));
    assert!(read(&db, A).exact && read(&db, C).exact && !db.lists_exact());
    // The last slot at which we knew it.
    let b = read(&db, B);
    assert_eq!((lamports(&b), b.slot, b.exact, b.touched), (Some(2), 100, true, true));
    assert!(!db.account_known_at_exact(&B, b.row.as_deref()));
}

#[test]
fn what_the_next_layer_on_the_same_base_does_not_list_any_more_is_closed() {
    let (dir, db) = with_full(&[(A, 1)]);
    let mint = [5u8; 32];
    db.apply_layer(layer(100, 200, &[(B, token(mint, C, 7)), (D, sol(4))]), false).unwrap();
    assert_eq!(db.get_owner_tokens(&C, None, None, 10).unwrap().len(), 1);
    // B was opened after 100 and has been closed since. Nothing is said about it, and no block tells it.
    let report = db.apply_layer(layer(100, 210, &[(D, sol(4))]), false).unwrap();
    assert_eq!((report.closed, report.lost, report.told), (1, 0, false));
    let b = read(&db, B);
    assert_eq!((lamports(&b), b.known, b.exact, b.slot), (None, true, true, 210));
    assert!(db.get_owner_tokens(&C, None, None, 10).unwrap().is_empty());
    // A comes from the full snapshot and has just not been written.
    assert_eq!((lamports(&read(&db, A)), read(&db, A).exact), (Some(1), true));

    // The list of the accounts survives a restart.
    drop(db);
    let db = StateDb::open(dir.path(), 16).unwrap();
    let report = db.apply_layer(layer(100, 220, &[(A, sol(5))]), false).unwrap();
    assert_eq!((report.closed, lamports(&read(&db, D)), read(&db, D).exact), (1, None, true));
}

#[test]
fn over_the_link_to_a_new_base_nothing_is_in_doubt() {
    let (_dir, db) = with_full(&[(A, 1), (C, 3)]);
    // The last layer on the old base ends where the new full snapshot of the peer begins.
    db.apply_layer(layer(100, 200, &[(A, sol(10)), (B, sol(2))]), false).unwrap();
    let report = db.apply_layer(layer(200, 210, &[(D, sol(4))]), false).unwrap();
    assert_eq!((report.closed, report.lost, report.started_over), (0, 0, false));
    for (key, value) in [(A, Some(10)), (B, Some(2)), (C, Some(3)), (D, Some(4))] {
        let a = read(&db, key);
        assert_eq!((lamports(&a), a.exact, a.slot), (value, true, 210));
    }
    // D is closed now, A and B have not been written since 200.
    let report = db.apply_layer(layer(200, 220, &[(C, sol(5))]), false).unwrap();
    assert_eq!(report.closed, 1);
    let values = [A, B, C, D].map(|key| (lamports(&read(&db, key)), read(&db, key).exact));
    assert_eq!(values, [(Some(10), true), (Some(2), true), (Some(5), true), (None, true)]);
}

#[test]
fn a_base_that_we_have_passed_leaves_in_doubt_what_was_written_around_it() {
    let (_dir, db) = with_full(&[(A, 1)]);
    db.apply_layer(layer(100, 200, &[(B, sol(2))]), false).unwrap();
    db.apply_layer(layer(100, 300, &[(B, sol(2)), (C, sol(3)), (D, sol(4))]), false).unwrap();
    // The new base is 250. B was there before it, C came between 200 and 300: before 250 or after it?
    let report = db.apply_layer(layer(250, 310, &[(D, sol(5))]), false).unwrap();
    assert_eq!((report.closed, report.lost), (0, 1));
    assert!(read(&db, A).exact && read(&db, B).exact && read(&db, D).exact);
    let c = read(&db, C);
    assert_eq!((lamports(&c), c.slot, db.get_account(&C).unwrap().unwrap().sure), (Some(3), 300, false));
}

/// The layers of the others have led us past the new base, no layer ends at it, and every block names all of the accounts, in
/// transactions that fail. That was so on mainnet: 6,509 accounts of busy bots were in doubt for 40 minutes.
#[test]
fn past_a_new_base_only_what_was_new_around_it_is_in_doubt() {
    let (_dir, db) = with_full(&[(D, 4)]);
    let mut last = 100;
    let mut next = |db: &StateDb, base: u64, slot: u64, rows: &[(Key, StoredAccount)]| {
        record(db, slot, std::mem::replace(&mut last, slot), &[A, B, C, D]);
        db.apply_layer(layer(base, slot, rows), false).unwrap()
    };
    next(&db, 100, 200, &[(A, sol(1)), (B, sol(1))]);
    next(&db, 100, 220, &[(A, sol(1)), (B, sol(1))]);
    next(&db, 100, 240, &[(A, sol(1)), (B, sol(2))]);
    next(&db, 100, 260, &[(A, sol(1)), (B, sol(2)), (C, sol(3))]);
    // The new base is 250. A had its value long before it. B got another one just before it, and C came after it.
    let report = next(&db, 250, 280, &[(E, sol(5))]);
    assert_eq!((report.told, report.closed, report.lost), (true, 0, 2));
    let doubt = [Some((Some(2), 260)), Some((Some(3), 260))];
    let now = || [A, B, C, D].map(|key| right(&db, key));
    assert_eq!(now(), [Some((Some(1), 280)), doubt[0], doubt[1], Some((Some(4), 280))]);
    assert_eq!(next(&db, 250, 300, &[(E, sol(5))]).lost, 2);
    assert_eq!(now(), [Some((Some(1), 300)), doubt[0], doubt[1], Some((Some(4), 300))]);
    // What was there at the base and is closed is listed so.
    assert_eq!(next(&db, 250, 320, &[(A, sol(0)), (E, sol(5))]).lost, 2);
    assert_eq!(now(), [Some((None, 320)), doubt[0], doubt[1], Some((Some(4), 320))]);
}

#[test]
fn a_new_full_snapshot_starts_from_its_own_rows_alone() {
    let (dir, db) = with_full(&[(A, 1)]);
    db.apply_layer(layer(100, 200, &[(B, sol(2))]), false).unwrap();
    record(&db, 201, 200, &[A]);
    // While the rows are exchanged, nothing is exact and nothing of ours gets in.
    db.start_over(150, || {
        assert!(!read(&db, A).exact && !read(&db, D).exact);
        db.put_account(&A, &StoredAccount { slot: 999, ..sol(999) })?;
        assert_eq!(StateDb::saved_exact_slot_for_tests(&db), 0);
        Ok(())
    })
    .unwrap();
    assert_eq!((db.exact_slot(), db.full_slot(), db.contiguous_slot()), (150, 150, 150));
    assert_eq!((lamports(&read(&db, A)), read(&db, A).slot), (Some(1), 150));
    drop(db);
    let db = StateDb::open(dir.path(), 16).unwrap();
    assert_eq!((db.exact_slot(), db.covers_all()), (150, true));
    // If the exchange does not work, everything stays as it was.
    assert!(db.start_over(300, || anyhow::bail!("no")).is_err());
    assert_eq!((db.exact_slot(), db.covers_all()), (150, true));
}

const LIST_PROGRAMS: [Key; 3] = [SPL_TOKEN_PROGRAM_ID, [9; 32], SYSTEM_PROGRAM_ID];
const LIST_MINTS: [Key; 3] = [[0x81; 32], [0x82; 32], [0x83; 32]];
const LIST_OWNERS: [Key; 3] = [[0x91; 32], [0x92; 32], [0x93; 32]];

/// What the lists say: the accounts of each program, the holders of each mint, the largest of them, and the token
/// accounts of each owner, twice.
type Lists = [Vec<Vec<Key>>; 5];

fn lists(db: &StateDb) -> Lists {
    let [programs, holders, largest] = lists_in(&db.picture_as_it_is());
    let cached = |owner| db.get_owner_tokens_cached(owner, None, None, 99).unwrap().iter().map(|e| e.token_account).collect();
    let read = |owner| db.get_owner_tokens(owner, None, None, 99).unwrap().iter().map(|e| e.token_account).collect();
    [
        programs,
        holders,
        largest,
        LIST_OWNERS.iter().map(cached).collect(),
        LIST_OWNERS.iter().map(read).collect(),
    ]
}

/// The first three of them. Of the largest only three are asked for, and there are many with the same amount.
fn lists_in(picture: &Picture) -> [Vec<Vec<Key>>; 3] {
    let pages = |program: &Key, memcmp: Vec<(usize, Vec<u8>)>| {
        let wanted = Wanted { program: *program, memcmp, ..Wanted::default() };
        let most = Most { rows: 2, ..Most::everything() };
        let (mut out, mut after) = (Vec::new(), None);
        loop {
            let page = picture.page(&wanted, after, &most).unwrap();
            out.extend(page.rows.iter().map(|(key, _)| *key));
            after = page.next;
            if after.is_none() {
                return out;
            }
        }
    };
    let largest = |mint| picture.largest(mint, 3).unwrap().iter().map(|(key, _)| *key).collect();
    [
        LIST_PROGRAMS.iter().map(|program| pages(program, vec![])).collect(),
        LIST_MINTS.iter().map(|mint| pages(&SPL_TOKEN_PROGRAM_ID, vec![(0, mint.to_vec())])).collect(),
        LIST_MINTS.iter().map(largest).collect(),
    ]
}

/// What they should say.
fn lists_of(accounts: &BTreeMap<Key, StoredAccount>) -> Lists {
    let of_program = |program: &Key| -> Vec<Key> {
        let owned = accounts.iter().filter(|(_, a)| a.owner == *program && *program != SYSTEM_PROGRAM_ID);
        owned.map(|(key, _)| *key).collect()
    };
    let tokens = |at: usize, whose: &Key| -> Vec<(u64, Key)> {
        let of = accounts.iter().filter(|(_, a)| a.owner == SPL_TOKEN_PROGRAM_ID && a.data[at..at + 32] == whose[..]);
        of.map(|(key, a)| (u64::from_le_bytes(a.data[64..72].try_into().unwrap()), *key)).collect()
    };
    let holders = |mint: &Key| -> Vec<Key> {
        let mut found = tokens(0, mint);
        found.sort_unstable_by_key(|(amount, key)| (std::cmp::Reverse(*amount), *key));
        found.into_iter().map(|(_, key)| key).collect()
    };
    let largest = |mint: &Key| -> Vec<Key> {
        let mut found = tokens(0, mint);
        found.sort_unstable_by_key(|entry| std::cmp::Reverse(*entry));
        found.into_iter().map(|(_, key)| key).take(3).collect()
    };
    let of_owner = |owner: &Key| -> Vec<Key> { tokens(32, owner).into_iter().map(|(_, key)| key).collect() };
    [
        LIST_PROGRAMS.iter().map(of_program).collect(),
        LIST_MINTS.iter().map(holders).collect(),
        LIST_MINTS.iter().map(largest).collect(),
        LIST_OWNERS.iter().map(of_owner).collect(),
        LIST_OWNERS.iter().map(of_owner).collect(),
    ]
}

/// The accounts at each slot, and the layer from 100 to it. Each layer changes some of 24 accounts.
fn layers_for_lists(rng: &mut StdRng, slots: RangeInclusive<u64>) -> Vec<(BTreeMap<Key, StoredAccount>, Layer)> {
    let mut now: BTreeMap<Key, StoredAccount> = BTreeMap::new();
    let mut listed = now.clone();
    let mut out = Vec::new();
    for slot in slots {
        for key in (1..=24).map(|i| [i; 32]) {
            if !rng.gen_bool(0.4) {
                continue;
            }
            let new = match rng.gen_range(0..6) {
                0 => sol(0),
                1 => sol(rng.gen_range(1..99)),
                2 => account(0, rng.gen_range(1..99), b"of a program"),
                _ => token(LIST_MINTS[rng.gen_range(0..3)], LIST_OWNERS[rng.gen_range(0..3)], rng.gen_range(0..4)),
            };
            now.insert(key, new.clone());
            listed.insert(key, new);
        }
        now.retain(|_, account| account.lamports > 0);
        let rows: Vec<_> = listed.iter().map(|(key, account)| (*key, account.clone())).collect();
        // The first is the full snapshot, and only what comes after it is listed.
        if out.is_empty() {
            listed.clear();
        }
        out.push((now.clone(), layer(100, slot, &rows)));
    }
    out
}

fn with_first(accounts: &BTreeMap<Key, StoredAccount>) -> (TempDir, StateDb) {
    let (dir, db) = open();
    let rows: Vec<_> = accounts.iter().map(|(key, account)| (*key, account.clone())).collect();
    db.bulk_put_snapshot_batch(&rows).unwrap();
    db.set_full_slot(100).unwrap();
    db.set_snapshot_ready(100).unwrap();
    (dir, db)
}

#[test]
fn the_lists_are_right_while_the_rows_of_a_layer_are_written() {
    let mut rng = StdRng::seed_from_u64(7);
    for _ in 0..60 {
        let mut layers = layers_for_lists(&mut rng, 200..=203).into_iter();
        let (_dir, db) = with_first(&layers.next().unwrap().0);
        for (accounts, layer) in layers {
            // Somebody has read some of them before, so they are kept in memory.
            lists(&db);
            // The disk is full after the first rows, and later there is room again.
            let slot = layer.slot;
            db.break_next_write_for_tests(Broken::MoreRows);
            assert!(db.apply_layer(layer, false).is_err());
            assert!(db.lists_exact() && db.exact_slot() == slot);
            assert_eq!(lists(&db), lists_of(&accounts));
            db.write_out_layer_for_tests();
            assert_eq!(lists(&db), lists_of(&accounts));
        }
    }
}

/// Whoever looks through a whole program needs longer than the time between two layers.
#[test]
fn a_picture_shows_the_lists_of_its_slot_whatever_comes_later() {
    let mut rng = StdRng::seed_from_u64(9);
    for _ in 0..20 {
        let mut layers = layers_for_lists(&mut rng, 200..=204).into_iter();
        let (_dir, db) = with_first(&layers.next().unwrap().0);
        let mut pictures = Vec::new();
        for (accounts, layer) in layers {
            let slot = layer.slot;
            // One picture while the rows are written, one after that.
            db.break_next_write_for_tests(Broken::MoreRows);
            assert!(db.apply_layer(layer, false).is_err());
            let whole = ListOf::Program(SPL_TOKEN_PROGRAM_ID, None, vec![]);
            pictures.push((db.picture(&whole).unwrap(), lists_of(&accounts)));
            db.write_out_layer_for_tests();
            pictures.push((db.picture(&whole).unwrap(), lists_of(&accounts)));
            assert!(pictures.iter().rev().take(2).all(|(picture, _)| picture.slot == slot));
        }
        for (picture, expected) in &pictures {
            assert_eq!(lists_in(picture), expected[..3]);
            assert!(picture.holds());
        }
        // After a full load the old rows are gone, so nobody can go on with them.
        db.start_over(300, || Ok(())).unwrap();
        assert!(pictures.iter().all(|(picture, _)| !picture.holds()));
    }
}

#[test]
fn what_is_read_in_one_epoch_is_the_list_of_one_slot() {
    let mut layers = layers_for_lists(&mut StdRng::seed_from_u64(8), 200..=300);
    let expected: HashMap<u64, Lists> = layers.iter().map(|(now, layer)| (layer.slot, lists_of(now))).collect();
    let (_dir, db) = with_first(&layers.remove(0).0);
    let last_read = AtomicU64::new(200);
    std::thread::scope(|scope| {
        for _ in 0..4 {
            scope.spawn(|| {
                while last_read.load(Ordering::SeqCst) < 300 {
                    let (epoch, slot) = (db.exact_epoch(), db.exact_slot());
                    let found = lists(&db);
                    if slot > 200 && epoch % 2 == 0 && db.exact_epoch() == epoch {
                        // If they are wrong, the others stop too.
                        let is_right = found == expected[&slot];
                        last_read.fetch_max(if is_right { slot } else { u64::MAX }, Ordering::SeqCst);
                        assert_eq!(found, expected[&slot], "the lists at {slot}");
                    }
                }
            });
        }
        for (_, layer) in layers {
            let slot = layer.slot;
            db.apply_layer(layer, false).unwrap();
            while last_read.load(Ordering::SeqCst) < slot {
                std::thread::yield_now();
            }
        }
    });
}

#[test]
fn an_account_in_doubt_spoils_only_the_lists_that_it_could_be_in() {
    const E: Key = [0xE5; 32];
    let ([mint, other, _], [owner, ..]) = (LIST_MINTS, LIST_OWNERS);
    let pool = |of: &[u8]| account(0, 1, of);
    let start = || {
        let accounts = [(A, token(mint, owner, 5)), (B, token(other, C, 7)), (D, pool(b"pool one")), (E, pool(b"pool 2"))];
        let (dir, db) = with_first(&BTreeMap::from(accounts));
        db.apply_layer(layer(100, 200, &[(E, pool(b"pool 3"))]), false).unwrap();
        assert!(db.lists_exact());
        record(&db, 201, 200, &[A, D]);
        record(&db, 202, 201, &[]);
        record(&db, 203, 202, &[]);
        (dir, db)
    };
    let bytes = |at: usize, bytes: &[u8]| vec![(at, bytes.to_vec())];
    let exact = |db: &StateDb| {
        let doubtful = [
            mint.into(),
            owner.into(),
            ListOf::Program(SPL_TOKEN_PROGRAM_ID, None, vec![]),
            ListOf::Program(SPL_TOKEN_PROGRAM_ID, Some(165), bytes(0, &mint)),
            ListOf::Program([9; 32], None, bytes(5, b"one")),
        ];
        let fine = [
            other.into(),
            C.into(),
            ListOf::Program(SPL_TOKEN_PROGRAM_ID, None, bytes(0, &other)),
            ListOf::Program([9; 32], None, bytes(5, b"3")),
            ListOf::Program([9; 32], None, bytes(5, b"one and more")),
            ListOf::Program([9; 32], Some(6), vec![]),
        ];
        assert!(doubtful.iter().all(|list| !db.list_is_exact(list)));
        fine.iter().filter(|list| db.list_is_exact(list)).count()
    };

    // A and D could have been opened after the base 50 and closed in the block 201.
    let (dir, db) = start();
    db.apply_layer(layer(50, 202, &[(E, pool(b"pool 3"))]), false).unwrap();
    assert_eq!((db.lists_exact(), exact(&db)), (false, 6));
    drop(db);
    let db = StateDb::open(dir.path(), 16).unwrap();
    assert_eq!((db.lists_exact(), exact(&db)), (false, 6));
    db.apply_layer(layer(100, 203, &[(E, pool(b"pool 3"))]), false).unwrap();
    assert!(db.lists_exact());

    // What the block 201 has written is not in a layer that begins after it. It could be anything.
    let (_dir, db) = start();
    db.apply_layer(layer(202, 203, &[(E, pool(b"pool 3"))]), false).unwrap();
    assert_eq!((db.lists_exact(), exact(&db)), (false, 0));
}

/// Some validators write 0 as the rent epoch of every account, and the others `u64::MAX` or an old one.
#[test]
fn another_rent_epoch_is_no_change() {
    let (dir, db) = with_full(&[(A, 1)]);
    let with = |rent_epoch, lamports| StoredAccount { rent_epoch, ..sol(lamports) };
    db.apply_layer(layer(100, 200, &[(A, with(0, 10)), (B, with(361, 2)), (C, sol(3))]), false).unwrap();
    record(&db, 201, 200, &[C]);
    let report = db.apply_layer(layer(100, 201, &[(A, sol(10)), (B, with(0, 2)), (C, with(0, 4))]), false).unwrap();
    assert_eq!((report.told, report.changed, report.news), (true, 1, vec![C]));
    assert!(report.untold.is_empty());
    drop(db);
    // Now nobody remembers the values of the last layer, but the rows have them.
    let db = StateDb::open(dir.path(), 16).unwrap();
    db.apply_layer(layer(100, 300, &[(A, with(0, 10)), (B, sol(2)), (C, sol(4))]), false).unwrap();
    for (key, lamports, rent_epoch, slot) in [(A, 10, u64::MAX, 200), (B, 2, 361, 200), (C, 4, u64::MAX, 201)] {
        let row = db.get_account(&key).unwrap().unwrap();
        assert_eq!((row.lamports, row.rent_epoch, row.slot), (lamports, rent_epoch, slot));
    }
}

/// The rows are written after their old values have left the memory, so somebody may bring these back.
#[test]
fn what_is_read_while_rows_are_written_does_not_stay_in_memory() {
    const MINT: Key = [0x81; 32];
    const OWNER: Key = [0x91; 32];
    fn read_all(db: &StateDb) {
        db.multi_get_accounts_arc(&[A]).unwrap();
        db.get_owner_tokens_cached(&OWNER, None, None, 9).unwrap();
        db.get_mint_decimals_batch(&[MINT]).unwrap();
    }
    let (_dir, db) = with_full(&[(A, 1)]);
    db.apply_layer(layer(100, 200, &[(B, sol(2))]), false).unwrap();
    db.read_before_commit_for_tests(read_all);
    db.apply_layer(layer(100, 300, &[(A, sol(3))]), false).unwrap();
    assert_eq!(right(&db, A), Some((Some(3), 300)));

    let (_dir, db) = open();
    let mint = |decimals: u8| {
        let mut data = vec![0u8; 82];
        (data[44], data[45]) = (decimals, 1);
        StoredAccount { slot: u64::from(decimals), owner: SPL_TOKEN_PROGRAM_ID, ..account(0, 1, &data) }
    };
    db.bulk_put_snapshot_batch(&[(MINT, mint(6))]).unwrap();
    db.read_before_commit_for_tests(read_all);
    db.bulk_put_snapshot_batch(&[(MINT, mint(9)), (A, token(MINT, OWNER, 5))]).unwrap();
    assert_eq!(db.get_mint_decimals_batch(&[MINT]).unwrap()[&MINT], 9);
    assert_eq!(db.get_owner_tokens_cached(&OWNER, None, None, 9).unwrap().len(), 1);
    assert!(db.get_account(&A).unwrap().is_some());
}

#[test]
fn a_touched_account_keeps_its_value_at_the_exact_slot_and_an_untouched_one_is_exact_at_the_tip() {
    let (_dir, db) = open();
    db.apply_layer(layer(80, 200, &[(A, sol(10)), (B, sol(20)), (EVERY_SLOT_SYSVARS[0], sol(1))]), false)
        .unwrap();
    record(&db, 201, 200, &[A]);
    record(&db, 203, 201, &[C]);
    let batch = db.read_exact(&[A, B, EVERY_SLOT_SYSVARS[0]]).unwrap();
    assert_eq!((batch.tip, batch.exact_slot, batch.contiguous), (203, 200, 203));
    let [a, b, clock] = &batch.accounts[..] else { panic!() };
    assert_eq!((lamports(a), a.slot, a.exact, a.touched), (Some(10), 200, true, true));
    assert_eq!((lamports(b), b.slot, b.exact, b.touched), (Some(20), 203, true, false));
    // No transaction names the clock, but it changes in every slot.
    assert_eq!((clock.slot, clock.exact, clock.touched), (200, true, true));
    // Readers of rows see the same as marks.
    let rows = db.multi_get_accounts_arc(&[A, B]).unwrap();
    let marks: Vec<_> = rows.iter().flatten().map(|row| (row.sure, row.stale)).collect();
    assert_eq!(marks, [(false, true), (true, false)]);
    assert!(db.get_account(&A).unwrap().unwrap().stale && !db.get_account(&B).unwrap().unwrap().stale);

    // The next layer has A as it is now, and B still as it was.
    let next = [(A, sol(11)), (B, sol(20)), (C, sol(5)), (EVERY_SLOT_SYSVARS[0], sol(1))];
    let report = db.apply_layer(layer(80, 203, &next), false).unwrap();
    assert!(report.untold.is_empty() && report.told && !report.started_over);
    let a = read(&db, A);
    assert_eq!((lamports(&a), a.slot, a.exact, a.touched), (Some(11), 203, true, false));
    assert_eq!((lamports(&read(&db, B)), read(&db, B).slot), (Some(20), 203));
    assert!(!db.get_account(&A).unwrap().unwrap().stale);
}

#[test]
fn a_failed_transaction_marks_but_the_next_layer_shows_that_nothing_happened() {
    let (_dir, db) = open();
    db.apply_layer(layer(80, 200, &[(A, sol(10)), (B, sol(20))]), false).unwrap();
    record(&db, 201, 200, &[A, B]);
    assert!(read(&db, A).touched);
    db.apply_layer(layer(80, 201, &[(A, sol(10)), (B, sol(19))]), false).unwrap();
    let a = read(&db, A);
    assert_eq!((lamports(&a), a.slot, a.exact, a.touched), (Some(10), 201, true, false));
}

#[test]
fn nothing_is_exact_behind_a_hole_until_the_block_or_a_layer_above_it_comes() {
    let (_dir, db) = open();
    db.apply_layer(layer(80, 200, &[(A, sol(10)), (B, sol(20))]), false).unwrap();
    record(&db, 201, 200, &[C]);
    // 202 is missing: it may have written A.
    for slot in 203..=240 {
        record(&db, slot, slot - 1, &[C]);
    }
    let a = read(&db, A);
    assert!(a.exact && !a.touched && a.slot <= 201);
    assert_eq!((db.indexed_slot(), db.missing_block()), (240, Some(202)));

    // A layer above the hole.
    let layer_above = layer(80, 210, &[(A, sol(11)), (B, sol(20)), (C, sol(1))]);
    db.apply_layer(layer_above, false).unwrap();
    let (a, b) = (read(&db, A), read(&db, B));
    assert_eq!((lamports(&a), a.slot, a.touched), (Some(11), 240, false));
    assert_eq!((lamports(&b), b.slot, b.touched), (Some(20), 240, false));

    // A block that comes in late marks its accounts too.
    record(&db, 243, 242, &[C]);
    record(&db, 242, 240, &[B]);
    assert_eq!((read(&db, B).slot, read(&db, B).touched, read(&db, A).slot), (210, true, 243));
}

#[test]
fn a_block_with_accounts_that_we_cannot_name_ends_what_is_exact() {
    let (_dir, db) = open();
    db.apply_layer(layer(80, 200, &[(A, sol(10))]), false).unwrap();
    record(&db, 201, 200, &[]);
    record_block(&db, 202, 201, false, &[]);
    record(&db, 203, 202, &[]);
    assert_eq!((read(&db, A).slot, db.contiguous_slot()), (201, 201));
    db.apply_layer(layer(80, 202, &[(A, sol(9))]), false).unwrap();
    assert_eq!((read(&db, A).slot, db.contiguous_slot()), (203, 203));
}

#[test]
fn a_new_base_leaves_only_those_in_doubt_that_the_blocks_in_between_have_touched() {
    let (dir, db) = with_full(&[(D, 4)]);
    db.apply_layer(layer(100, 200, &[(A, sol(10)), (B, sol(20)), (C, sol(30))]), false).unwrap();
    for (slot, keys) in [(201, vec![A, B]), (202, vec![A]), (203, vec![C]), (204, vec![])] {
        record(&db, slot, slot - 1, &keys);
    }
    // The peers have made a new full snapshot of 202, and this is what has changed since then.
    let report = db.apply_layer(layer(202, 204, &[(C, sol(31))]), false).unwrap();
    assert_eq!((report.started_over, report.told, report.lost), (false, true, 2));
    assert_eq!((db.exact_slot(), db.covers_all()), (204, true));
    for key in [A, B] {
        let a = read(&db, key);
        assert_eq!((a.known, a.partial, a.slot, a.touched), (true, false, 200, true));
        assert!(!db.account_known_at_exact(&key, a.row.as_deref()));
        assert!(!db.get_account(&key).unwrap().unwrap().sure);
    }
    // C was in the layer, and D has not been touched since the full snapshot.
    assert_eq!((lamports(&read(&db, C)), read(&db, C).slot), (Some(31), 204));
    assert_eq!((lamports(&read(&db, D)), read(&db, D).slot), (Some(4), 204));

    // A later layer has A again. B stays in doubt, also after a restart.
    db.apply_layer(layer(202, 210, &[(A, sol(12)), (C, sol(31))]), false).unwrap();
    assert_eq!((read(&db, A).slot, read(&db, B).slot), (210, 200));
    drop(db);
    let db = StateDb::open(dir.path(), 16).unwrap();
    assert_eq!((read(&db, A).slot, read(&db, B).slot, read(&db, D).slot), (210, 200, 210));

    // The layer of another peer has it.
    db.apply_layer(layer(202, 211, &[(A, sol(12)), (B, sol(21)), (C, sol(31))]), false).unwrap();
    assert_eq!((lamports(&read(&db, B)), read(&db, B).slot, report.lost), (Some(21), 211, 2));
}

/// The newest layer begins at 202, none leads there from 200, and the blocks in between have touched A, B, C and D.
/// Besides, what the full snapshot of 202 has of them.
pub(crate) fn over_a_gap() -> (TempDir, StateDb, Layer) {
    let (dir, db) = with_full(&[(A, 1), (B, 2)]);
    db.set_snapshot_ready(100).unwrap();
    db.apply_layer(layer(100, 200, &[(C, token([5; 32], [6; 32], 30))]), false).unwrap();
    record(&db, 201, 200, &[A, B, C, D]);
    for slot in 202..=204 {
        record(&db, slot, slot - 1, &[]);
    }
    db.apply_layer(layer(202, 204, &[(E, sol(5))]), false).unwrap();
    assert_eq!((db.in_doubt().0, db.in_doubt().1.len()), (202, 4));
    assert!(!db.lists_exact());
    let mut full = layer(0, 202, &[(A, sol(1)), (B, sol(22)), (D, token([5; 32], [7; 32], 40))]);
    full.close(C);
    (dir, db, full)
}

#[test]
fn the_full_snapshot_below_the_newest_layer_settles_what_is_in_doubt() {
    let (dir, db, full) = over_a_gap();
    assert_eq!([A, B, C, D].map(|key| right(&db, key).is_some_and(|(_, slot)| slot == 204)), [false; 4]);
    assert_eq!(db.settle_doubts(&full).unwrap(), 4);

    let settled = [(Some(1), 204), (Some(22), 204), (None, 204), (Some(2_039_280), 204)].map(Some);
    assert_eq!([A, B, C, D].map(|key| right(&db, key)), settled);
    assert_eq!((db.exact_slot(), db.exact_epoch() % 2, db.lists_exact()), (204, 0, true));
    let amounts = |owner| {
        let tokens = db.get_owner_tokens(&[owner; 32], None, None, 10).unwrap();
        tokens.iter().map(|token| (token.token_account, token.amount)).collect::<Vec<_>>()
    };
    assert_eq!((amounts(6), amounts(7)), (vec![], vec![(D, 40)]));

    // The next layer does not list them, and still tells those who watch them.
    let report = db.apply_layer(layer(202, 210, &[(E, sol(6))]), false).unwrap();
    assert!([A, B, C, D, E].iter().all(|key| report.news.contains(key)));
    assert_eq!(report.lost, 0);
    let report = db.apply_layer(layer(202, 211, &[(E, sol(7))]), false).unwrap();
    assert_eq!(report.news, [E]);
    drop(db);
    let db = StateDb::open(dir.path(), 16).unwrap();
    assert_eq!([A, B, C, D].map(|key| right(&db, key).map(|(value, _)| value)), settled.map(|a| a.map(|a| a.0)));
    assert!(db.lists_exact());
}

#[test]
fn an_account_that_is_only_half_settled_has_no_slot_at_which_its_value_is_right() {
    let (dir, db, full) = over_a_gap();
    assert_eq!(right(&db, B), Some((Some(2), 200)));
    // The disk is full after the first rows.
    db.break_next_write_for_tests(Broken::Rows);
    assert!(db.settle_doubts(&full).is_err());
    let nothing_is_right = |db: &StateDb| {
        assert_eq!(db.stored_lamports_for_tests(&B), Some(22));
        assert_eq!([A, B, C, D].map(|key| right(db, key)), [None; 4]);
        assert!(!db.lists_exact());
    };
    nothing_is_right(&db);
    drop(db);
    let db = StateDb::open(dir.path(), 16).unwrap();
    nothing_is_right(&db);
    // The next time it works.
    assert_eq!(db.settle_doubts(&full).unwrap(), 4);
    assert_eq!((right(&db, B).unwrap().0, db.lists_exact()), (Some(22), true));
}

#[test]
fn nobody_gets_a_new_value_with_an_old_slot_while_accounts_are_settled() {
    let (_dir, db, full) = over_a_gap();
    let done = std::sync::atomic::AtomicBool::new(false);
    std::thread::scope(|scope| {
        let readers: Vec<_> = (0..4)
            .map(|_| {
                scope.spawn(|| {
                    while !done.load(std::sync::atomic::Ordering::Relaxed) {
                        let b = right(&db, B);
                        assert!([None, Some((Some(2), 200)), Some((Some(22), 204))].contains(&b), "{b:?}");
                    }
                })
            })
            .collect();
        std::thread::sleep(std::time::Duration::from_millis(20));
        db.settle_doubts(&full).unwrap();
        std::thread::sleep(std::time::Duration::from_millis(20));
        done.store(true, std::sync::atomic::Ordering::Relaxed);
        readers.into_iter().for_each(|reader| reader.join().unwrap());
    });
}

#[test]
fn what_a_layer_has_listed_in_the_meantime_is_not_taken_from_an_older_full_snapshot() {
    let (_dir, db, full) = over_a_gap();
    db.apply_layer(layer(202, 210, &[(A, sol(12)), (C, sol(13)), (E, sol(5))]), false).unwrap();
    assert_eq!(db.settle_doubts(&full).unwrap(), 2);
    let now = [A, B, C, D].map(|key| right(&db, key).unwrap());
    assert_eq!(now, [(Some(12), 210), (Some(22), 210), (Some(13), 210), (Some(2_039_280), 210)]);
    // Nothing is in doubt any more, so there is nothing to take over.
    assert_eq!(db.settle_doubts(&full).unwrap(), 0);
    assert_eq!(right(&db, A), Some((Some(12), 210)));
}

#[test]
fn a_full_snapshot_that_the_newest_layer_does_not_lie_on_settles_nothing() {
    let (_dir, db, _) = over_a_gap();
    // It would be right at 201 or 203, but what came after that is not known.
    for slot in [201, 203, 205] {
        assert!(db.settle_doubts(&layer(0, slot, &[(A, sol(9))])).is_err());
    }
    assert_eq!((db.in_doubt().1.len(), db.stored_lamports_for_tests(&A)), (4, Some(1)));
    // At the exact slot itself it says all.
    assert_eq!(db.settle_doubts(&layer(0, 204, &[(A, sol(9))])).unwrap(), 1);
    assert_eq!(right(&db, A), Some((Some(9), 204)));
}

/// We are at 220 and on the old base 100, although there is a new one at 200. A was written before 200 and not since. B
/// was opened after it. C was closed before 200 and opened again after it. D is as old as the full snapshot. The blocks up
/// to 230 name them all, and F, which there never was.
fn past_a_new_base() -> (TempDir, StateDb) {
    let (dir, db) = with_full(&[(C, 3), (D, 4)]);
    db.set_snapshot_ready(100).unwrap();
    let owned = |amount| token([5; 32], [6; 32], amount);
    db.apply_layer(layer(100, 220, &[(A, owned(10)), (B, owned(20)), (C, sol(30))]), false).unwrap();
    record(&db, 221, 220, &[A, B, C, D, F]);
    for slot in 222..=230 {
        record(&db, slot, slot - 1, &[]);
    }
    (dir, db)
}

const F: Key = [0xF6; 32];

#[test]
fn a_link_tells_what_the_layer_on_a_new_base_does_not_list() {
    let (dir, db) = past_a_new_base();
    // B and C have been closed since. This peer says nothing about what was opened after its base and is gone again.
    let report = db.apply_layer(layer(200, 230, &[(E, sol(5))]), false).unwrap();
    assert_eq!((report.lost, db.lists_exact()), (3, false));
    let mut link = layer(100, 200, &[(A, token([5; 32], [6; 32], 10))]);
    link.close(C);
    assert_eq!(db.settle_by_link(&link).unwrap(), 3);

    let now = |db: &StateDb| [A, B, C, D, E, F].map(|key| right(db, key));
    let is = [(Some(2_039_280), 230), (None, 230), (None, 230), (Some(4), 230), (Some(5), 230), (None, 230)].map(Some);
    assert_eq!(now(&db), is);
    assert!(db.in_doubt().1.is_empty() && db.lists_exact());
    let amounts = |db: &StateDb| {
        let tokens = db.get_owner_tokens(&[6; 32], None, None, 10).unwrap();
        tokens.iter().map(|token| (token.token_account, token.amount)).collect::<Vec<_>>()
    };
    assert_eq!(amounts(&db), [(A, 10)]);
    // It stays like that over the next layers, also if one of them comes from a peer with the old base, and after a
    // restart. Transactions go on naming them.
    let old = layer(100, 250, &[(A, token([5; 32], [6; 32], 10)), (C, sol(0)), (E, sol(6))]);
    for (slot, next) in [(240, layer(200, 240, &[(E, sol(6))])), (250, old), (260, layer(200, 260, &[(E, sol(6))]))] {
        record(&db, slot - 9, slot - 10, &[A, B, C, D, F]);
        record(&db, slot, slot - 9, &[]);
        let report = db.apply_layer(next, false).unwrap();
        assert_eq!((report.lost, db.lists_exact()), (0, true), "at {slot}");
    }
    drop(db);
    let db = StateDb::open(dir.path(), 16).unwrap();
    assert_eq!(now(&db).map(|a| a.map(|a| a.0)), [Some(2_039_280), None, None, Some(4), Some(6), None].map(Some));
    assert_eq!(amounts(&db), [(A, 10)]);
}

#[test]
fn a_link_that_begins_after_the_base_of_our_layer_does_not_know_everything() {
    // This link begins at 150. A was written after 150, so it is in there. B is not: it was written before 150 and is
    // still the same, or it was opened after 200 and is closed again. We know only that it was written after 100.
    let (_dir, db) = past_a_new_base();
    db.apply_layer(layer(200, 230, &[(C, sol(31))]), false).unwrap();
    db.settle_by_link(&layer(150, 200, &[(A, token([5; 32], [6; 32], 11))])).unwrap();
    assert_eq!([A, C, D].map(|key| right(&db, key)), [(Some(2_039_280), 230), (Some(31), 230), (Some(4), 230)].map(Some));
    assert_eq!(read(&db, A).row.unwrap().data[64], 11);
    assert_eq!(db.in_doubt().1.keys().copied().collect::<Vec<_>>(), [B]);
    assert_eq!(right(&db, B), Some((Some(2_039_280), 220)));
}

#[test]
fn a_link_that_begins_after_the_doubt_settles_only_what_it_lists() {
    let (_dir, db) = with_full(&[(A, 1), (B, 2)]);
    // No link leads from 120 to 150, and the block in between has touched both.
    db.apply_layer(layer(100, 120, &[(C, sol(3))]), false).unwrap();
    record(&db, 121, 120, &[A, B, F]);
    for slot in 122..=210 {
        record(&db, slot, slot - 1, &[]);
    }
    db.apply_layer(layer(150, 160, &[(D, sol(4))]), false).unwrap();
    assert_eq!(db.in_doubt().1.len(), 3);
    // A was written between 150 and 200. Of B and F we do not know what they were at 150.
    db.apply_layer(layer(200, 210, &[(E, sol(5))]), false).unwrap();
    db.settle_by_link(&layer(150, 200, &[(A, sol(11)), (D, sol(4))])).unwrap();
    assert_eq!([A, C, D].map(|key| right(&db, key)), [(Some(11), 210), (Some(3), 210), (Some(4), 210)].map(Some));
    assert_eq!(db.in_doubt().1.len(), 2);
    assert_eq!([B, F].map(|key| right(&db, key)), [(Some(2), 120), (None, 120)].map(Some));
}

#[test]
fn over_a_gap_a_link_knows_who_was_not_written_in_it() {
    let start = |link_from: u64| {
        let (dir, db) = with_full(&[(A, 1), (B, 2)]);
        db.apply_layer(layer(100, 120, &[(C, sol(3)), (D, sol(4)), (F, sol(6))]), false).unwrap();
        db.apply_layer(layer(link_from, 150, &[(D, sol(4)), (E, sol(5))]), false).unwrap();
        record(&db, 151, 150, &[A, B, C, D, F]);
        record(&db, 230, 151, &[]);
        db.apply_layer(layer(200, 230, &[(E, sol(5))]), false).unwrap();
        (dir, db)
    };
    let values = |db: &StateDb| [A, B, C, D, F].map(|key| right(db, key));
    // At 150 all were what we have. Our layer from 120 has listed D as it was, but not C and F. D is not in the link, so
    // it still was the same at 200, and F was changed.
    let link = |from| layer(from, 200, &[(B, sol(22)), (F, sol(66))]);
    let (_dir, db) = start(120);
    assert_eq!(db.in_doubt().1.len(), 5);
    assert_eq!(db.settle_by_link(&link(120)).unwrap(), 5);
    let is = [(Some(1), 230), (Some(22), 230), (Some(3), 230), (Some(4), 230), (Some(66), 230)].map(Some);
    assert_eq!((values(&db), db.in_doubt().1.len()), (is, 0));

    // After a restart nobody knows any more what the layer that ended at 150 has listed. Perhaps C was closed by then
    // and opened again as it was before, and D was not written after 120. A was never listed.
    let (dir, db) = start(120);
    drop(db);
    let db = StateDb::open(dir.path(), 16).unwrap();
    assert_eq!(db.settle_by_link(&link(120)).unwrap(), 3);
    let is = [(Some(1), 230), (Some(22), 230), (Some(3), 150), (Some(4), 150), (Some(66), 230)].map(Some);
    assert_eq!((values(&db), db.in_doubt().1.len()), (is, 2));
    // But they were certainly there at 150, where this link begins.
    assert_eq!(db.settle_by_link(&layer(150, 200, &[(B, sol(22)), (F, sol(66))])).unwrap(), 2);
    let is = [(Some(1), 230), (Some(22), 230), (Some(3), 230), (Some(4), 230), (Some(66), 230)].map(Some);
    assert_eq!((values(&db), db.in_doubt().1.len()), (is, 0));
}

#[test]
fn what_an_unfinished_layer_has_left_is_not_taken_for_the_value_before_the_doubt() {
    let (dir, db) = past_a_new_base();
    db.apply_layer(layer(200, 230, &[(E, sol(5))]), false).unwrap();
    // The next layer closes A and changes B, and the process ends while it is written.
    let mut next = layer(200, 240, &[(B, token([5; 32], [6; 32], 21)), (E, sol(6))]);
    next.close(A);
    let db = end_in(&dir, db, next);
    assert_eq!((db.exact_slot(), db.stored_lamports_for_tests(&A)), (230, Some(0)));
    // This link does not list them, because they were not written between 150 and 200. C was closed there.
    assert_eq!(db.settle_by_link(&layer(150, 200, &[(C, sol(0))])).unwrap(), 1);
    assert_eq!([A, B, C].map(|key| right(&db, key)), [None, None, Some((None, 230))]);
    assert_eq!(db.in_doubt().1.len(), 2);
}

#[test]
fn a_link_that_does_not_lead_to_the_newest_layer_settles_nothing() {
    let (_dir, db) = past_a_new_base();
    db.apply_layer(layer(200, 230, &[(E, sol(5))]), false).unwrap();
    for slot in [199, 201, 229] {
        assert!(db.settle_by_link(&layer(100, slot, &[(A, sol(9))])).is_err());
    }
    assert_eq!(db.in_doubt().1.len(), 3);
}

#[test]
fn a_settled_account_does_not_count_as_listed_by_a_layer_that_ends_at_the_same_slot() {
    let (dir, db) = with_full(&[(A, 1), (B, 5)]);
    db.apply_layer(layer(100, 199, &[(A, sol(2))]), false).unwrap();
    db.apply_layer(layer(100, 200, &[(A, sol(2))]), false).unwrap();
    // A layer that was not finished has overwritten B, and the next one is older.
    let db = end_in(&dir, db, layer(200, 300, &[(B, sol(7))]));
    db.apply_layer(layer(200, 250, &[(A, sol(3))]), false).unwrap();
    assert_eq!((right(&db, B), db.in_doubt().1.len()), (None, 1));
    assert_eq!(db.settle_doubts(&layer(0, 200, &[(B, sol(5))])).unwrap(), 1);
    assert_eq!(right(&db, B), Some((Some(5), 250)));

    // A transaction names it and changes nothing. So the layer of a peer with the old base does not list it either,
    // and that must not mean that it was closed.
    record(&db, 251, 250, &[B]);
    record(&db, 300, 251, &[]);
    db.apply_layer(layer(100, 300, &[(A, sol(4))]), false).unwrap();
    assert_eq!((right(&db, A), lamports(&read(&db, B))), (Some((Some(4), 300)), Some(5)));
}

#[test]
fn a_gap_without_the_blocks_in_between_leaves_only_what_newer_layers_say() {
    let (_dir, db) = with_full(&[(C, 3)]);
    db.apply_layer(layer(100, 200, &[(A, sol(10)), (B, sol(20))]), false).unwrap();
    record(&db, 201, 200, &[]);
    // Block 202 is missing.
    record(&db, 203, 202, &[]);
    let next = || layer(203, 210, &[(B, sol(20))]);
    assert!(db.apply_layer(next(), false).is_err());
    assert_eq!((db.exact_slot(), read(&db, A).exact), (200, true));
    let report = db.apply_layer(next(), true).unwrap();
    assert!(report.started_over && !db.covers_all() && !db.lists_exact());
    let a = read(&db, A);
    assert_eq!((lamports(&a), a.exact, a.known), (Some(10), false, true));
    assert_eq!((lamports(&read(&db, B)), read(&db, B).exact), (Some(20), true));
    assert!(!read(&db, C).exact && !read(&db, D).known);
}

#[test]
fn a_closed_account_is_gone_and_the_token_indexes_follow() {
    let (_dir, db) = open();
    let (mint, alice, bob) = ([5u8; 32], [6u8; 32], [7u8; 32]);
    db.apply_layer(layer(80, 200, &[(A, token(mint, alice, 50)), (B, token(mint, bob, 70)), (C, sol(9))]), false)
        .unwrap();
    assert_eq!(db.get_owner_tokens(&alice, None, None, 10).unwrap().len(), 1);
    assert_eq!(db.get_owner_tokens(&bob, None, None, 10).unwrap()[0].amount, 70);
    record(&db, 201, 200, &[A, B, C]);
    db.apply_layer(layer(80, 201, &[(A, sol(0)), (B, token(mint, alice, 20)), (C, sol(0))]), false)
        .unwrap();
    for key in [A, C] {
        let a = read(&db, key);
        assert_eq!((lamports(&a), a.known, a.exact, a.slot), (None, true, true, 201));
    }
    let tokens = db.get_owner_tokens(&alice, None, None, 10).unwrap();
    assert_eq!((tokens.len(), tokens[0].token_account, tokens[0].amount), (1, B, 20));
    assert!(db.get_owner_tokens(&bob, None, None, 10).unwrap().is_empty());

    // An older version of the closed account, still to come from the full snapshot, stays outside.
    db.bulk_put_snapshot_batch(&[(A, StoredAccount { slot: 90, ..token(mint, alice, 50) })])
        .unwrap();
    assert_eq!(lamports(&read(&db, A)), None);
    assert_eq!(db.get_owner_tokens(&alice, None, None, 10).unwrap().len(), 1);
}

#[test]
fn cached_rows_follow_the_layers_and_our_own_values_never_get_in() {
    let (_dir, db) = open();
    db.apply_layer(layer(80, 200, &[(A, sol(10))]), false).unwrap();
    assert!(db.get_account(&B).unwrap().is_none());
    for (slot, value) in [(201, 11), (202, 12), (203, 12), (204, 13)] {
        // Now the old values are in the cache.
        assert!(db.get_account(&A).unwrap().is_some() && db.multi_get_accounts_arc(&[B]).is_ok());
        db.apply_layer(layer(80, slot, &[(A, sol(value)), (B, sol(slot - 200))]), false).unwrap();
        assert_eq!(db.get_account(&A).unwrap().unwrap().lamports, value);
        assert_eq!(db.get_account_hot_arc(&A).unwrap().unwrap().lamports, value);
        assert_eq!(db.multi_get_accounts_arc(&[B]).unwrap()[0].as_ref().unwrap().lamports, slot - 200);
        // A value that the engine has computed is not one that a snapshot has confirmed.
        db.put_account(&A, &StoredAccount { slot: slot + 1, ..sol(999) }).unwrap();
        assert_eq!(db.get_account(&A).unwrap().unwrap().lamports, value);
        db.put_account(&B, &StoredAccount { slot: 1, ..sol(999) }).unwrap();
    }
}

#[test]
fn only_what_has_changed_is_written_and_silent_changes_are_reported() {
    let (_dir, db) = open();
    db.apply_layer(layer(80, 200, &[(A, sol(10)), (B, sol(20)), (C, sol(30))]), false).unwrap();
    record(&db, 201, 200, &[A]);
    record(&db, 202, 201, &[]);
    let next = [(A, sol(11)), (B, sol(21)), (C, sol(30)), (D, sol(1))];
    let report = db.apply_layer(layer(80, 202, &next), false).unwrap();
    assert_eq!((report.accounts, report.changed), (4, 3));
    let mut untold = report.untold;
    untold.sort();
    assert_eq!(untold, [B, D]);
    // The row of C was not written again, and still counts as confirmed.
    assert!(read(&db, C).exact);
    // With an older base an account can be new in the layer without having changed since the last one.
    record(&db, 203, 202, &[]);
    let mut older = next.to_vec();
    older.push(([8; 32], sol(1)));
    let report = db.apply_layer(layer(70, 203, &older), false).unwrap();
    assert_eq!((report.changed, report.untold), (1, vec![]));
    // An account that is closed without a word of the blocks is a silent change too.
    record(&db, 204, 203, &[]);
    older[0].1 = sol(0);
    let report = db.apply_layer(layer(70, 204, &older), false).unwrap();
    assert_eq!((report.closed, report.untold), (0, vec![A]));
    assert_eq!(right(&db, A), Some((None, 204)));
}

/// One validator lists accounts that nobody has written since the base, and the next one rightly does not. On mainnet
/// 760 nonce accounts were closed by that at every second layer, and our engine let a trade fail that went through.
#[test]
fn what_one_validator_lists_as_it_was_is_not_closed_by_the_silence_of_the_next_one() {
    for (blocks, listed_at_once) in [(false, false), (false, true), (true, false), (true, true)] {
        let (dir, db) = with_full(&[(A, 1), (B, 2)]);
        let last = AtomicU64::new(100);
        let next = |db: &StateDb, slot: u64, rows: &[(Key, StoredAccount)]| {
            // Transactions that fail name them as well.
            if blocks {
                record(db, slot, last.swap(slot, Ordering::Relaxed), &[A, D]);
            }
            let report = db.apply_layer(layer(100, slot, rows), false).unwrap();
            assert_eq!((report.told, report.closed, report.lost), (blocks, 0, 0), "at {slot}");
            assert!(report.untold.is_empty() || !blocks);
            ([A, B].map(|key| right(db, key)), report.as_before)
        };
        let same = |slot: u64| [Some((Some(1), slot)), Some((Some(2), slot))];
        let (without, with) = ([(D, sol(4))], [(A, sol(1)), (B, sol(2)), (D, sol(4))]);
        if !listed_at_once {
            assert_eq!(next(&db, 200, &without), (same(200), 0));
        }
        assert_eq!(next(&db, 210, &with), (same(210), 2));
        assert_eq!(next(&db, 220, &without), (same(220), 0));
        assert_eq!(next(&db, 230, &with), (same(230), 2));
        // The same after a restart.
        drop(db);
        let db = StateDb::open(dir.path(), 16).unwrap();
        assert_eq!(next(&db, 240, &without), (same(240), 0));
        assert_eq!(next(&db, 250, &with), (same(250), 2));
        assert_eq!(next(&db, 260, &without), (same(260), 0));
        // When one of them is written or closed, all of them list it.
        assert_eq!(next(&db, 270, &[(A, sol(7)), (D, sol(4))]).0, [Some((Some(7), 270)), Some((Some(2), 270))]);
        assert_eq!(next(&db, 280, &[(A, sol(0)), (D, sol(4))]).0, [Some((None, 280)), Some((Some(2), 280))]);
    }
}

#[test]
fn over_a_gap_the_blocks_tell_what_was_there_at_the_new_base() {
    let (_dir, db) = with_full(&[(A, 1), (B, 2)]);
    db.apply_layer(layer(100, 200, &[(E, sol(5))]), false).unwrap();
    // No layer leads from 200 to 300. A, C and D are named after that, B before it.
    record(&db, 300, 200, &[B]);
    record(&db, 310, 300, &[A, C, D]);
    let first = [(A, sol(1)), (B, sol(2)), (C, sol(3)), (D, sol(4)), (E, sol(5))];
    let report = db.apply_layer(layer(300, 310, &first), false).unwrap();
    assert_eq!((report.told, report.as_before, report.lost), (true, 2, 0));
    // The next one is silent about all of them. C was not there at 300, and B may have had another value then.
    record(&db, 320, 310, &[A, B, C, E]);
    let report = db.apply_layer(layer(300, 320, &[(D, sol(4))]), false).unwrap();
    assert_eq!((report.closed, report.silent, report.lost), (1, 1, 1));
    let now = [A, B, C, D, E].map(|key| right(&db, key));
    let is = [(Some(1), 320), (Some(2), 310), (None, 320), (Some(4), 320), (Some(5), 320)].map(Some);
    assert_eq!(now, is);
}

#[test]
fn a_link_closes_only_what_was_opened_after_its_base() {
    let (_dir, db) = with_full(&[(A, 1), (B, 2)]);
    db.apply_layer(layer(100, 120, &[(D, sol(4))]), false).unwrap();
    // This one begins before 120, so nobody knows whether A was the same at 110 already. C was not there at 120.
    db.apply_layer(layer(110, 150, &[(A, sol(1)), (C, sol(3)), (D, sol(4))]), false).unwrap();
    record(&db, 151, 150, &[A, C]);
    record(&db, 230, 151, &[]);
    db.apply_layer(layer(200, 230, &[(E, sol(5))]), false).unwrap();
    assert_eq!(db.in_doubt().1.len(), 2);
    // The link lists neither of them. So C is closed. But A may be as it was at 110, and then many leave it out.
    assert_eq!(db.settle_by_link(&layer(110, 200, &[(D, sol(4))])).unwrap(), 1);
    assert_eq!([A, C].map(|key| right(&db, key)), [Some((Some(1), 150)), Some((None, 230))]);
}

#[test]
fn that_there_is_no_such_account_is_said_only_after_a_second_look() {
    let (_dir, db) = with_full(&[(A, 1), (B, 2)]);
    db.apply_layer(layer(100, 200, &[(C, sol(3))]), false).unwrap();
    db.overlook_for_tests(A);
    let batch = db.read_exact(&[A, B, D]).unwrap();
    assert_eq!(batch.accounts.iter().map(lamports).collect::<Vec<_>>(), [Some(1), Some(2), None]);
    assert!(batch.accounts.iter().all(|account| account.exact));
    assert_eq!(db.heal_status().absent_corrected, 1);
    // Nor is it kept in memory.
    assert_eq!(right(&db, A), Some((Some(1), 200)));
    // A row of the newest layer may have been written between the two reads. Nobody was wrong then.
    assert_eq!(db.overlook_for_tests(C), None);
    assert_eq!(right(&db, C), Some((Some(3), 200)));
    assert_eq!((db.overlook_for_tests(D), db.heal_status().absent_corrected), (None, 1));
}

#[test]
fn what_an_older_version_has_closed_by_silence_is_in_doubt_until_somebody_knows_it() {
    let (dir, db) = with_full(&[(A, 1), (B, 2), (C, 3)]);
    db.set_snapshot_ready(100).unwrap();
    record(&db, 200, 100, &[]);
    let mut silent = layer(100, 200, &[(D, sol(4))]);
    [A, B, E].into_iter().for_each(|key| silent.close(key));
    db.apply_layer(silent, false).unwrap();
    assert_eq!([A, B, C, E].map(|key| right(&db, key)), [None, None, Some(3), None].map(|sum| Some((sum, 200))));
    db.make_older_for_tests();
    drop(db);
    let db = StateDb::open(dir.path(), 16).unwrap();
    let now = |db: &StateDb| [A, B, C, D].map(|key| right(db, key).map(|(sum, _)| sum));
    assert_eq!(now(&db), [None, None, Some(Some(3)), Some(Some(4))]);
    // Nobody waits for the lists, they did without these accounts all the time.
    assert!(db.lists_exact());
    // One validator lists A. Of the others only the full snapshot knows something.
    db.apply_layer(layer(100, 210, &[(A, sol(1)), (D, sol(4))]), false).unwrap();
    assert_eq!(now(&db), [Some(Some(1)), None, Some(Some(3)), Some(Some(4))]);
    assert!(db.lists_exact());
    let mut full = layer(0, 100, &[(A, sol(1)), (B, sol(2))]);
    full.close(E);
    db.settle_doubts(&full).unwrap();
    assert_eq!((now(&db), db.in_doubt().1.len()), ([1, 2, 3, 4].map(|sum| Some(Some(sum))), 0));
    // That is done once. What is closed without a word of the blocks later on is closed.
    record(&db, 220, 200, &[]);
    db.apply_layer(layer(100, 220, &[(C, sol(0)), (D, sol(4))]), false).unwrap();
    drop(db);
    let db = StateDb::open(dir.path(), 16).unwrap();
    assert_eq!(now(&db), [Some(Some(1)), Some(Some(2)), Some(None), Some(Some(4))]);
}

#[test]
fn an_account_of_which_we_do_not_know_what_it_was_at_the_base_is_never_closed_by_silence() {
    let next = |named: Option<&[Key]>| {
        let (dir, db) = open();
        db.apply_layer(layer(80, 200, &[(A, sol(10)), (B, sol(20))]), false).unwrap();
        if let Some(named) = named {
            record(&db, 210, 200, named);
        }
        let report = db.apply_layer(layer(80, 210, &[(B, sol(21))]), false).unwrap();
        let found = (report.closed, report.silent, report.lost, right(&db, A));
        // As soon as a layer lists it again, all is well.
        db.apply_layer(layer(80, 220, &[(A, sol(10)), (B, sol(21))]), false).unwrap();
        assert_eq!((right(&db, A), db.in_doubt().1.len()), (Some((Some(10), 220)), 0));
        drop((db, dir));
        found
    };
    let in_doubt = (0, 1, 1, Some((Some(10), 200)));
    assert_eq!(next(None), in_doubt);
    assert_eq!(next(Some(&[A, B])), in_doubt);
    // Nobody can close an account without naming it.
    assert_eq!(next(Some(&[B])), (0, 0, 0, Some((Some(10), 210))));
}

#[test]
fn what_the_chain_writes_by_itself_is_never_shown_as_right_at_the_tip() {
    let (dir, db) = open();
    let clock = crate::types::decode_base58_32("GaGQ2vyb3xuUwjKiq9tQQWoqhzWYh7LbiLXvqG2sUzzG");
    let at = |db: &StateDb, key: Key| (read(db, key).slot, read(db, key).touched);
    db.apply_layer(layer(80, 200, &[(A, sol(10)), (B, sol(20)), (clock, sol(1))]), false).unwrap();
    record(&db, 201, 200, &[]);
    record(&db, 202, 201, &[]);
    assert_eq!([A, B, clock].map(|key| at(&db, key)), [(202, false), (202, false), (200, true)]);

    // No block has told that B would change. It can happen again at any time, so from now on B is only right at X.
    let report = db.apply_layer(layer(80, 202, &[(A, sol(10)), (B, sol(21)), (clock, sol(2))]), false).unwrap();
    assert_eq!(report.untold, [B]);
    record(&db, 203, 202, &[]);
    let expected = [(203, false), (202, true), (202, true)];
    assert_eq!([A, B, clock].map(|key| at(&db, key)), expected);
    drop(db);
    let db = StateDb::open(dir.path(), 16).unwrap();
    assert_eq!([A, B, clock].map(|key| at(&db, key)), expected);
}

#[test]
fn what_a_validator_lists_without_a_change_is_not_a_silent_change() {
    let (_dir, db) = open();
    db.apply_layer(layer(80, 200, &[(A, sol(10)), (B, sol(20))]), false).unwrap();
    record(&db, 201, 200, &[A]);
    record(&db, 202, 201, &[]);
    // The next validator starts from a newer base. It still has the traces of accounts that were closed long ago, and
    // it has written B anew as it was.
    let next = [(A, sol(11)), (B, sol(20)), (C, sol(0)), (D, sol(0))];
    let report = db.apply_layer(layer(150, 202, &next), false).unwrap();
    assert!(report.untold.is_empty());
    record(&db, 203, 202, &[]);
    assert_eq!([A, B].map(|key| read(&db, key).slot), [203, 203]);
}

#[test]
fn everything_survives_a_restart_and_the_time_in_between_is_a_hole() {
    let (dir, db) = open();
    db.apply_layer(layer(80, 200, &[(A, sol(10)), (B, sol(20))]), false).unwrap();
    record(&db, 201, 200, &[A]);
    drop(db);
    let db = StateDb::open(dir.path(), 16).unwrap();
    assert_eq!((db.exact_slot(), db.contiguous_slot(), db.layer_base()), (200, 201, 80));
    assert!(read(&db, A).touched && !read(&db, B).touched);
    for slot in 211..=230 {
        record(&db, slot, slot - 1, &[]);
    }
    assert!(read(&db, B).slot <= 201);
    assert_eq!(db.missing_block(), Some(210));
    db.apply_layer(layer(80, 215, &[(A, sol(11)), (B, sol(20))]), false).unwrap();
    assert_eq!((read(&db, A).slot, read(&db, B).slot), (230, 230));
}

#[test]
fn a_layer_that_was_not_written_completely_does_not_count_after_a_restart() {
    let (dir, db) = open();
    db.apply_layer(layer(80, 200, &[(A, sol(10)), (B, sol(20))]), false).unwrap();
    db.write_half_a_layer_for_tests(layer(80, 210, &[(A, sol(11))]));
    drop(db);
    let db = StateDb::open(dir.path(), 16).unwrap();
    assert_eq!(db.exact_slot(), 200);
    // The row is newer than the exact slot, so its value is not the one at the exact slot.
    assert!(!read(&db, A).exact && read(&db, B).exact);
    db.apply_layer(layer(80, 220, &[(A, sol(11))]), false).unwrap();
    assert_eq!((lamports(&read(&db, A)), read(&db, A).exact), (Some(11), true));
}

/// The process ends while it writes `layer`, and starts again.
fn end_in(dir: &TempDir, db: StateDb, layer: Layer) -> StateDb {
    db.write_half_a_layer_for_tests(layer);
    drop(db);
    StateDb::open(dir.path(), 16).unwrap()
}

#[test]
fn after_a_stop_the_next_layer_is_held_against_the_last_one_and_not_against_all_its_rows() {
    let (dir, db) = open();
    db.apply_layer(layer(80, 200, &[(A, sol(1)), (B, sol(2)), (C, sol(3))]), false).unwrap();
    assert!(db.leave_prints(Duration::ZERO).unwrap());
    // No other layer comes in after that, or the fingerprints would not be those of the rows.
    assert!(!db.leave_prints(Duration::ZERO).unwrap());
    drop(db);
    let db = StateDb::open(dir.path(), 16).unwrap();
    let next = |slot| layer(80, slot, &[(A, sol(1)), (B, sol(22)), (C, sol(3)), (D, sol(4))]);
    let report = db.apply_layer(next(300), false).unwrap();
    assert_eq!((report.changed, report.untold), (2, vec![]));
    assert_eq!([A, B, C, D].map(|key| right(&db, key)), [1, 22, 3, 4].map(|sum| Some((Some(sum), 300))));
    assert_eq!([A, B, C, D].map(|key| db.stored_lamports_for_tests(&key)), [1, 22, 3, 4].map(Some));
    // They count for one start. If the process has ended without a word, only the accounts are known.
    drop(db);
    let db = StateDb::open(dir.path(), 16).unwrap();
    assert_eq!(db.apply_layer(next(400), false).unwrap().changed, 4);
}

#[test]
fn fingerprints_that_are_not_those_of_the_rows_are_not_believed() {
    let first = [(A, sol(1)), (B, sol(2))];
    let start = |change: &dyn Fn(&TempDir, StateDb)| {
        let (dir, db) = open();
        db.apply_layer(layer(80, 200, &first), false).unwrap();
        assert!(db.leave_prints(Duration::ZERO).unwrap());
        let (prints, kept) = (dir.path().join("last-layer"), dir.path().join("kept"));
        std::fs::rename(&prints, &kept).unwrap();
        // It does not matter which version of the state runs in between, or for how long.
        drop(db);
        change(&dir, StateDb::open(dir.path(), 16).unwrap());
        if kept.exists() {
            std::fs::rename(&kept, &prints).unwrap();
        }
        let db = StateDb::open(dir.path(), 16).unwrap();
        let report = db.apply_layer(layer(80, 400, &first), false).unwrap();
        assert_eq!(report.changed, 2);
        assert_eq!([A, B].map(|key| right(&db, key)), [1, 2].map(|sum| Some((Some(sum), 400))));
        assert_eq!([A, B].map(|key| db.stored_lamports_for_tests(&key)), [1, 2].map(Some));
    };
    // Another layer has come in.
    start(&|_, db| _ = db.apply_layer(layer(80, 300, &[(A, sol(7)), (B, sol(2))]), false).unwrap());
    // One that was not finished has left rows, and the exact slot is still the same.
    start(&|_, db| db.write_half_a_layer_for_tests(layer(80, 300, &[(A, sol(7))])));
    // The file is not whole, or not ours.
    let spoil = |spoil: fn(&mut Vec<u8>)| {
        start(&|dir, _| {
            let kept = dir.path().join("kept");
            let mut bytes = std::fs::read(&kept).unwrap();
            spoil(&mut bytes);
            std::fs::write(&kept, bytes).unwrap();
        })
    };
    spoil(|bytes| bytes.truncate(100));
    spoil(|bytes| bytes.clear());
    spoil(|bytes| bytes[90] ^= 1);
    spoil(|bytes| bytes[40..48].fill(255));
}

/// As the engine asks: for many accounts at once, through every layer, and as soon as a new process answers.
#[test]
fn nobody_ever_gets_a_value_that_is_older_than_the_slot_that_is_told_with_it() {
    const ACCOUNTS: u64 = 300;
    let key = |n: u64| -> Key {
        let mut key = [9; 32];
        key[..8].copy_from_slice(&n.to_be_bytes());
        key
    };
    // Some change with every layer, some with every second one, and so on. The value says which layer that was.
    let sum = |n: u64, slot: u64| 1_000 + slot - slot % (n % 5 + 1);
    let rows = |slot| (0..ACCOUNTS).map(|n| (key(n), sol(sum(n, slot)))).collect::<Vec<_>>();
    let dir = tempdir().unwrap();
    for (start, prepared) in [(100, true), (110, false), (120, true), (130, true)] {
        let db = StateDb::open(dir.path(), 16).unwrap();
        // The newest slot that was told, or the end.
        let told = AtomicU64::new(0);
        std::thread::scope(|scope| {
            for reader in 0..4 {
                let (db, told) = (&db, &told);
                scope.spawn(move || {
                    for turn in 0.. {
                        if told.load(Ordering::SeqCst) == u64::MAX {
                            break;
                        }
                        let numbers: Vec<u64> = (0..100).map(|n| (n * 3 + turn + reader) % ACCOUNTS).collect();
                        let keys: Vec<Key> = numbers.iter().map(|n| key(*n)).collect();
                        let batch = db.read_exact(&keys).unwrap();
                        if batch.exact_slot == 0 {
                            continue;
                        }
                        let is_right = numbers.iter().zip(&batch.accounts).all(|(n, account)| {
                            let value = Some(sum(*n, batch.exact_slot));
                            account.exact && account.slot >= batch.exact_slot && lamports(account) == value
                        });
                        // If one is wrong, the others stop too.
                        told.fetch_max(if is_right { batch.exact_slot } else { u64::MAX }, Ordering::SeqCst);
                        assert!(is_right, "at {}: {:?}", batch.exact_slot, batch.accounts);
                    }
                });
            }
            for slot in start + 1..=start + 6 {
                db.apply_layer(layer(80, slot, &rows(slot)), false).unwrap();
                while told.load(Ordering::SeqCst) < slot {
                    std::thread::yield_now();
                }
            }
            told.store(u64::MAX, Ordering::SeqCst);
        });
        assert!(db.leave_prints(Duration::ZERO).unwrap());
        if !prepared {
            std::fs::remove_file(dir.path().join("last-layer")).unwrap();
        }
    }
}

/// The value of an account and the slot at which it is right, if it is.
fn right(db: &StateDb, key: Key) -> Option<(Option<u64>, u64)> {
    let a = read(db, key);
    a.exact.then(|| (lamports(&a), a.slot))
}

#[test]
fn the_next_layer_settles_what_an_unfinished_one_has_left_behind() {
    // As after a link: the exact slot is the base of the layer that is not finished.
    let start = || {
        let (dir, db) = with_full(&[(A, 1), (B, 5)]);
        db.set_snapshot_ready(100).unwrap();
        db.apply_layer(layer(100, 200, &[(A, sol(2))]), false).unwrap();
        let db = end_in(&dir, db, layer(200, 300, &[(B, sol(7)), (C, sol(8)), (D, sol(9))]));
        // Their values at 200 are gone.
        assert_eq!((db.exact_slot(), right(&db, A)), (200, Some((Some(2), 200))));
        assert_eq!([B, C, D].map(|key| right(&db, key)), [None; 3]);
        assert!(!db.lists_exact());
        (dir, db)
    };

    // C was opened after 200 and closed again, and not every validator says a word about that.
    let (_dir, db) = start();
    db.apply_layer(layer(200, 400, &[(B, sol(7)), (D, sol(10))]), false).unwrap();
    let now = [B, C, D].map(|key| right(&db, key).unwrap());
    assert_eq!(now, [(Some(7), 400), (None, 400), (Some(10), 400)]);
    assert!(db.lists_exact());

    // A layer with a higher base does not know about C, but the blocks do.
    let (_dir, db) = start();
    record(&db, 300, 200, &[B, C, D]);
    record(&db, 340, 300, &[C]);
    record(&db, 400, 340, &[]);
    db.apply_layer(layer(350, 400, &[(A, sol(3))]), false).unwrap();
    let now = [B, C, D].map(|key| right(&db, key).unwrap());
    assert_eq!(now, [(Some(7), 400), (Some(8), 300), (Some(9), 400)]);
    assert!(!db.lists_exact());

    // Another validator may be behind the unfinished layer. Then nothing is known until one is not.
    let (dir, mut db) = start();
    db.apply_layer(layer(150, 250, &[(A, sol(3))]), false).unwrap();
    for _ in 0..2 {
        assert_eq!([B, C, D].map(|key| right(&db, key)), [None; 3]);
        assert!(!db.lists_exact());
        drop(db);
        db = StateDb::open(dir.path(), 16).unwrap();
    }
    db.apply_layer(layer(150, 350, &[(A, sol(3)), (B, sol(7))]), false).unwrap();
    let now = [B, C, D].map(|key| right(&db, key).unwrap());
    assert_eq!(now, [(Some(7), 350), (None, 350), (None, 350)]);
    assert!(db.lists_exact());
}

#[test]
fn an_unfinished_layer_does_not_change_the_old_value_of_an_account_in_doubt() {
    let (dir, db) = with_full(&[(A, 1), (B, 5)]);
    record(&db, 101, 100, &[B]);
    record(&db, 102, 101, &[]);
    db.apply_layer(layer(101, 102, &[(A, sol(2))]), false).unwrap();
    assert_eq!(right(&db, B), Some((Some(5), 100)));
    let db = end_in(&dir, db, layer(101, 200, &[(B, sol(9))]));
    assert_eq!(right(&db, B), None);
    // Nor later, when the exact slot is above the one of its row.
    db.apply_layer(layer(102, 300, &[(A, sol(3))]), false).unwrap();
    assert_eq!(right(&db, B), Some((Some(9), 200)));
}

#[test]
fn a_layer_that_could_not_be_written_out_does_not_cost_the_complete_state() {
    for broken in [Broken::Judge, Broken::Keys, Broken::Rows] {
        let (_dir, db) = with_full(&[(A, 1), (B, 5)]);
        db.apply_layer(layer(100, 200, &[(A, sol(10))]), false).unwrap();
        // The disk is full for a moment. Block 202 never comes, so the blocks connect to no later layer.
        db.break_next_write_for_tests(broken);
        assert!(db.apply_layer(layer(100, 210, &[(A, sol(11)), (C, sol(3))]), false).is_err());
        record(&db, 203, 202, &[B]);
        assert_eq!(db.layer_fit(100, 300), Fit::Clean, "{broken:?}");
        let report = db.apply_layer(layer(100, 300, &[(A, sol(12)), (C, sol(3))]), false).unwrap();
        assert!(!report.started_over && db.covers_all());
        for (key, value) in [(A, 12), (B, 5), (C, 3)] {
            assert_eq!(right(&db, key), Some((Some(value), 300)), "{broken:?}");
        }
    }
}

#[test]
fn an_account_of_a_layer_that_was_written_out_late_is_still_known_as_listed_after_a_restart() {
    let (dir, db) = with_full(&[(A, 1)]);
    db.apply_layer(layer(100, 200, &[(A, sol(10))]), false).unwrap();
    // C is listed for the first time, and its key does not get on the disk with it.
    db.break_next_write_for_tests(Broken::Keys);
    assert!(db.apply_layer(layer(100, 210, &[(A, sol(10)), (C, sol(3))]), false).is_err());
    db.apply_layer(layer(100, 220, &[(A, sol(10)), (C, sol(3))]), false).unwrap();
    drop(db);
    let db = StateDb::open(dir.path(), 16).unwrap();
    // C has been closed since, and no recorded block tells us.
    db.apply_layer(layer(100, 300, &[(A, sol(10))]), false).unwrap();
    assert_eq!((right(&db, C), right(&db, A)), (Some((None, 300)), Some((Some(10), 300))));
}

#[test]
fn if_a_full_snapshot_cannot_come_in_the_old_state_is_in_use_again() {
    let (_dir, db) = with_full(&[(A, 1), (B, 5)]);
    db.set_snapshot_ready(100).unwrap();
    db.apply_layer(layer(100, 200, &[(A, sol(10))]), false).unwrap();
    // The disk is full, also for what is written after that.
    let refused = db.start_over(900, || {
        db.break_next_write_for_tests(Broken::View);
        anyhow::bail!("the disk is full")
    });
    assert!(format!("{:#}", refused.unwrap_err()).contains("the disk is full"));
    assert!(db.covers_all() && db.lists_exact());
    assert_eq!((db.exact_slot(), db.full_slot()), (200, 100));
    assert_eq!((right(&db, A), right(&db, B)), (Some((Some(10), 200)), Some((Some(5), 200))));
    db.apply_layer(layer(100, 210, &[(A, sol(11))]), false).unwrap();
    assert_eq!((db.saved_exact_slot_for_tests(), right(&db, B)), (210, Some((Some(5), 210))));
}

#[test]
fn after_a_fresh_start_the_lists_wait_for_a_new_full_snapshot() {
    let (_dir, db) = with_full(&[(D, 1)]);
    db.set_snapshot_ready(100).unwrap();
    let (mint, alice) = ([5u8; 32], [6u8; 32]);
    // A was opened after the full snapshot, and is closed before 300.
    db.apply_layer(layer(100, 200, &[(A, token(mint, alice, 50))]), false).unwrap();
    assert!(db.lists_exact());
    // The link is missing, so we start over. Later another peer has a layer on the base of our full snapshot.
    assert!(db.apply_layer(layer(250, 300, &[(B, sol(5))]), true).unwrap().started_over);
    record(&db, 301, 300, &[B]);
    db.apply_layer(layer(100, 301, &[(B, sol(6))]), false).unwrap();
    // Nothing has told us that A is gone.
    assert_eq!(db.get_owner_tokens(&alice, None, None, 10).unwrap().len(), 1);
    assert!(!db.lists_exact() && !read(&db, A).exact);
}

#[test]
fn an_older_layer_or_an_empty_one_is_refused() {
    let (_dir, db) = open();
    db.apply_layer(layer(80, 200, &[(A, sol(10))]), false).unwrap();
    assert!(db.apply_layer(layer(80, 200, &[(A, sol(9))]), false).is_err());
    assert!(db.apply_layer(layer(80, 150, &[(A, sol(9))]), false).is_err());
    assert!(db.apply_layer(Layer::new(80, 300), false).is_err());
    assert_eq!((db.exact_slot(), lamports(&read(&db, A))), (200, Some(10)));
}

#[test]
fn validators_and_vote_accounts_count_as_touched_all_the_time() {
    let (dir, db) = open();
    let (vote, node) = ([0x40u8; 32], [0x41u8; 32]);
    let mut data = vec![0u8; 100];
    data[0] = 2;
    data[4..36].copy_from_slice(&node);
    let mut row = account(0, 5, &data);
    row.owner = VOTE_PROGRAM_ID;
    db.apply_layer(layer(80, 200, &[(vote, row), (node, sol(1)), (A, sol(1))]), false).unwrap();
    record(&db, 201, 200, &[]);
    let touched = |db: &StateDb| [vote, node, A].map(|key| (read(db, key).touched, read(db, key).slot));
    assert_eq!(touched(&db), [(true, 200), (true, 200), (false, 201)]);
    drop(db);
    let db = StateDb::open(dir.path(), 16).unwrap();
    assert_eq!(touched(&db), [(true, 200), (true, 200), (false, 201)]);
}

pub fn tx(writable: &[Key], lookups: Vec<AddressTableLookup>, instructions: Vec<CompiledInstruction>) -> ParsedTx {
    let mut all_keys = writable.to_vec();
    all_keys.push(ALT_PROGRAM_ID);
    ParsedTx {
        versioned: true,
        tx_version: Some(0),
        signatures: vec![[1; 64]],
        num_required_signatures: 1,
        static_key_count: all_keys.len(),
        effective_writable: Vec::new(),
        signers: vec![writable[0]],
        writable: writable.to_vec(),
        programs: Vec::new(),
        recent_blockhash: [0; 32],
        instructions,
        lookups,
        alt_resolved: true,
        fee: 5000,
        priority_fee_lamports: 0,
        compute_unit_limit: None,
        loaded_accounts_data_size_limit: None,
        heap_size: None,
        all_keys,
    }
}

/// A transaction that calls `program` with some accounts to write and others only to read.
pub fn call(program: Key, write: &[Key], read: &[Key]) -> ParsedTx {
    let mut all_keys = [write, read].concat();
    let accounts: Vec<u8> = (0..all_keys.len() as u8).collect();
    let call = CompiledInstruction { program_id_index: accounts.len() as u8, accounts, data: Vec::new() };
    all_keys.push(program);
    ParsedTx {
        static_key_count: all_keys.len(),
        effective_writable: (0..all_keys.len()).map(|i| i < write.len()).collect(),
        all_keys,
        ..tx(write, Vec::new(), vec![call])
    }
}

pub fn table(addresses: &[Key]) -> StoredAccount {
    let mut data = vec![0u8; 56];
    data[0] = 1;
    data.extend(addresses.iter().flatten());
    let mut a = account(0, 1, &data);
    a.owner = ALT_PROGRAM_ID;
    a
}

#[test]
fn accounts_behind_address_tables_are_touched_and_unknown_tables_leave_the_block_open() {
    let (_dir, db) = open();
    let (payer, known, unknown) = ([1u8; 32], [2u8; 32], [3u8; 32]);
    let lookup = |key: Key, writable: &[u8], readonly: &[u8]| AddressTableLookup {
        account_key: key,
        writable_indexes: writable.to_vec(),
        readonly_indexes: readonly.to_vec(),
    };
    db.apply_layer(layer(80, 200, &[(known, table(&[A, B]))]), false).unwrap();
    let touches =
        |slot: u64, txs: &[ParsedTx]| db.touches_of(slot, slot - 1, &[3; 32], txs.iter().map(Some));

    let t = touches(201, &[tx(&[payer], vec![lookup(known, &[1], &[0, 9])], Vec::new())]);
    assert!(t.complete() && t.keys.contains(&payer) && t.keys.contains(&B) && !t.keys.contains(&A));
    // Read only accounts are not touched, so their table does not matter.
    assert!(touches(201, &[tx(&[payer], vec![lookup(unknown, &[], &[0])], Vec::new())]).complete());
    assert!(!touches(201, &[tx(&[payer], vec![lookup(unknown, &[0], &[])], Vec::new())]).complete());
    assert!(!touches(201, &[tx(&[payer], vec![lookup(known, &[2], &[])], Vec::new())]).complete());
    assert!(!db.touches_of(201, 200, &[3; 32], std::iter::once(None)).complete());

    // Block 201 appends C and D to the known table, and later blocks use them.
    let mut data = 2u32.to_le_bytes().to_vec();
    data.extend(2u64.to_le_bytes());
    data.extend([C, D].iter().flatten());
    let append = CompiledInstruction {
        program_id_index: 2,
        accounts: vec![1, 0],
        data,
    };
    let t = touches(201, &[tx(&[payer, known], Vec::new(), vec![append])]);
    assert_eq!(t.tables, vec![(known, vec![C, D])]);
    let block = StoredBlock {
        slot: 201,
        blockhash: "x".into(),
        parent_slot: 200,
        block_time: 1,
        tx_count: 1,
        signatures: Vec::new(),
    };
    db.put_block_with_touches(&block, &[], &[], Some(&t)).unwrap();
    let t = touches(202, &[tx(&[payer], vec![lookup(known, &[3], &[])], Vec::new())]);
    // Which one it is depends on whether each transaction went through: both count.
    assert!(t.complete() && t.keys.contains(&C) && t.keys.contains(&D) && !t.keys.contains(&A));
    assert!(!touches(202, &[tx(&[payer], vec![lookup(known, &[4], &[])], Vec::new())]).complete());
}

#[test]
fn a_builtin_program_is_not_touched_by_a_transaction_that_names_it_as_writable() {
    let (_dir, db) = with_full(&[(SYSTEM_PROGRAM_ID, 1), (A, 1)]);
    let (table_key, unknown) = ([2u8; 32], [3u8; 32]);
    db.apply_layer(layer(100, 200, &[(table_key, table(&[SYSTEM_PROGRAM_ID, B]))]), false).unwrap();
    let lookup = |account_key: Key| AddressTableLookup {
        account_key,
        writable_indexes: vec![0, 1],
        readonly_indexes: Vec::new(),
    };
    let touches = |slot: u64, tx: ParsedTx| db.touches_of(slot, slot - 1, &[3; 32], [Some(&tx)].into_iter());
    let mut t = touches(201, tx(&[A, SYSTEM_PROGRAM_ID, LOADER_V4_ID], vec![lookup(table_key)], Vec::new()));
    t.keys.sort_unstable();
    // Loader v4 is not a program yet, so it can be paid like any other address.
    let mut expected = [A, B, LOADER_V4_ID];
    expected.sort_unstable();
    assert_eq!(t.keys, expected);
    // The same for a table that is only known later.
    let t = touches(201, tx(&[A], vec![lookup(unknown)], Vec::new()));
    assert!(!t.complete());
    let block = StoredBlock {
        slot: 201,
        blockhash: "x".into(),
        parent_slot: 200,
        block_time: 1,
        tx_count: 1,
        signatures: Vec::new(),
    };
    db.put_block_with_touches(&block, &[], &[], Some(&t)).unwrap();
    let next = layer(100, 300, &[(unknown, table(&[SYSTEM_PROGRAM_ID, C]))]);
    db.name_open_accounts(Some(&next)).unwrap();
    assert!(read(&db, C).touched && !read(&db, SYSTEM_PROGRAM_ID).touched);
}

#[test]
fn without_an_exact_slot_the_old_marks_still_count() {
    let (_dir, db) = open();
    db.put_account(&A, &StoredAccount { slot: 5, ..sol(1) }).unwrap();
    db.mark_accounts_stale(&[A], 6).unwrap();
    let row = db.get_account(&A).unwrap().unwrap();
    assert!(row.stale && !row.sure);
    let a = read(&db, A);
    assert_eq!((lamports(&a), a.known, a.exact, a.slot), (Some(1), true, false, 0));
}

#[test]
fn a_layer_of_an_older_base_in_between_leaves_nothing_in_doubt() {
    const E: Key = [0xE; 32];
    let (dir, db) = with_full(&[(A, 1), (B, 1)]);
    db.set_snapshot_ready(100).unwrap();
    // The state stands on the base 200. A was written before it, B never.
    db.apply_layer(layer(100, 200, &[(A, sol(2))]), false).unwrap();
    let last = AtomicU64::new(200);
    // Every block names all of them, but not every transaction goes through.
    let next = |db: &StateDb, base: u64, rows: &[(Key, StoredAccount)]| {
        let slot = last.fetch_add(10, Ordering::Relaxed) + 10;
        record(db, slot, slot - 10, &[A, B, C, D, E]);
        let report = db.apply_layer(layer(base, slot, rows), false).unwrap();
        assert!(report.told);
        assert_eq!((report.lost, db.lists_exact()), (0, true), "{base}..{slot}");
        [A, B, C, D, E].map(|key| right(db, key).map(|(lamports, at)| (lamports, slot - at)))
    };
    let now = |lamports: [Option<u64>; 5]| lamports.map(|lamports| Some((lamports, 0)));
    assert_eq!(next(&db, 200, &[(C, sol(3))]), now([Some(2), Some(1), Some(3), None, None]));
    // Somebody whose base is the older one, where everything counts that was written since then.
    let rows = [(A, sol(2)), (C, sol(3)), (D, sol(4))];
    assert_eq!(next(&db, 100, &rows), now([Some(2), Some(1), Some(3), Some(4), None]));
    // C and D are closed, and the next validators do not list them any more.
    assert_eq!(next(&db, 200, &[(E, sol(5))]), now([Some(2), Some(1), None, None, Some(5)]));
    assert_eq!(next(&db, 200, &[(E, sol(5))]), now([Some(2), Some(1), None, None, Some(5)]));
    assert_eq!(next(&db, 100, &[(A, sol(2)), (E, sol(5))]), now([Some(2), Some(1), None, None, Some(5)]));
    assert_eq!(next(&db, 200, &[(E, sol(6)), (B, sol(7))]), now([Some(2), Some(7), None, None, Some(6)]));
    drop((db, dir));
}

#[test]
fn what_two_layers_with_the_same_base_leave_out_was_not_written() {
    let (dir, db) = with_full(&[(A, 1)]);
    db.apply_layer(layer(100, 220, &[(A, sol(2)), (B, sol(3))]), false).unwrap();
    // The next one has a newer base, and nobody knows whether A was written before or after it.
    record(&db, 230, 220, &[A]);
    let report = db.apply_layer(layer(200, 230, &[(C, sol(1))]), false).unwrap();
    assert_eq!((report.told, report.lost, right(&db, A)), (true, 1, Some((Some(2), 220))));
    // But B was there at 230 and not listed, so it is as old as the base. A failed transaction does not change that.
    record(&db, 240, 230, &[A, B]);
    let report = db.apply_layer(layer(200, 240, &[(C, sol(2))]), false).unwrap();
    assert_eq!((report.lost, right(&db, B)), (1, Some((Some(3), 240))));
    // The same after a restart.
    record(&db, 250, 240, &[A, B]);
    drop(db);
    let db = StateDb::open(dir.path(), 16).unwrap();
    let report = db.apply_layer(layer(200, 250, &[(C, sol(2))]), false).unwrap();
    assert_eq!((report.told, report.lost, right(&db, B)), (true, 1, Some((Some(3), 250))));
}

/// What the peers with the new base do not list has not been written since, or it was opened after the base and is
/// closed again. An account that the last layer on the old base has can be such a one, even if its value is old.
#[test]
fn what_was_closed_and_opened_again_with_the_same_content_stays_in_doubt() {
    let (_dir, db) = with_full(&[(B, 1)]);
    db.apply_layer(layer(100, 200, &[(A, sol(10))]), false).unwrap();
    // A is closed, the new full snapshot of 202 does not have it, and it is opened again as it was.
    for (slot, keys) in [(201, vec![A]), (202, vec![]), (203, vec![A])] {
        record(&db, slot, slot - 1, &keys);
    }
    db.apply_layer(layer(100, 203, &[(A, sol(10))]), false).unwrap();
    assert_eq!((lamports(&read(&db, A)), read(&db, A).slot), (Some(10), 203));
    // It is closed once more. A validator can leave out what it neither has now nor had at the new base.
    for (slot, keys) in [(204, vec![A, C]), (205, vec![C]), (206, vec![C])] {
        record(&db, slot, slot - 1, &keys);
        db.apply_layer(layer(202, slot, &[(C, sol(slot))]), false).unwrap();
        assert_eq!((db.exact_slot(), read(&db, A).slot, db.in_doubt().1.len()), (slot, 203, 1));
    }
}

/// The same with a layer on the old base in between, which lists the account just as it was before.
#[test]
fn what_was_in_doubt_and_comes_back_as_it_was_can_be_in_doubt_again() {
    let (_dir, db) = with_full(&[(B, 1)]);
    db.apply_layer(layer(100, 200, &[(A, sol(10))]), false).unwrap();
    let last = AtomicU64::new(200);
    let block = |slot: u64| record(&db, slot, last.swap(slot, Ordering::Relaxed), &[A, C]);
    let next = |slot: u64, base: u64, rows: &[(Key, StoredAccount)]| {
        block(slot);
        db.apply_layer(layer(base, slot, rows), false).unwrap();
        (db.in_doubt().1.len(), right(&db, A))
    };
    // A is closed before the new full snapshot of 202. The next layer does not tell that.
    block(201);
    assert_eq!(next(204, 202, &[(C, sol(1))]), (1, Some((Some(10), 200))));
    // Opened again, closed again.
    assert_eq!(next(206, 100, &[(A, sol(10)), (C, sol(1))]), (0, Some((Some(10), 206))));
    assert_eq!(next(208, 202, &[(C, sol(2))]), (1, Some((Some(10), 206))));
    assert_eq!(next(210, 202, &[(C, sol(3))]), (1, Some((Some(10), 206))));
    assert_eq!(next(212, 100, &[(C, sol(3))]), (0, Some((None, 212))));
}

#[test]
fn a_layer_from_behind_the_full_snapshot_does_not_make_an_account_look_new() {
    // B was written at 90. The first layer that lists it has the base 80, and gives its row a new slot.
    let (_dir, db) = with_full(&[(A, 1), (B, 1)]);
    record(&db, 110, 100, &[]);
    db.apply_layer(layer(100, 110, &[(A, sol(2))]), false).unwrap();
    record(&db, 120, 110, &[]);
    db.apply_layer(layer(80, 120, &[(A, sol(2)), (B, sol(1))]), false).unwrap();
    record(&db, 130, 120, &[B]);
    db.apply_layer(layer(100, 130, &[(A, sol(2))]), false).unwrap();
    // It is not closed. Whether that is known is another question.
    assert_ne!(right(&db, B).map(|(lamports, _)| lamports), Some(None));
}

#[test]
fn a_block_with_an_unknown_address_table_is_completed_when_a_layer_brings_the_table() {
    let (dir, db) = with_full(&[(A, 1), (B, 2)]);
    let (payer, unknown) = ([1u8; 32], [3u8; 32]);
    let lookup = AddressTableLookup {
        account_key: unknown,
        writable_indexes: vec![1],
        readonly_indexes: Vec::new(),
    };
    let t = db.touches_of(101, 100, &[7; 32], [Some(&tx(&[payer], vec![lookup], Vec::new()))].into_iter());
    assert_eq!(t.open, vec![(unknown, vec![1])]);
    let block = |slot: u64| StoredBlock {
        slot,
        blockhash: format!("x{slot}"),
        parent_slot: slot - 1,
        block_time: 1,
        tx_count: 1,
        signatures: Vec::new(),
    };
    db.put_block_with_touches(&block(101), &[], &[], Some(&t)).unwrap();
    record(&db, 102, 101, &[]);
    assert_eq!((db.contiguous_slot(), read(&db, B).touched), (100, false));
    drop(db);

    // The next layer has the table. It is of a peer with an older base, so the blocks have to tell.
    let db = StateDb::open(dir.path(), 16).unwrap();
    let report = db
        .apply_layer(layer(80, 101, &[(unknown, table(&[A, B])), (A, sol(5))]), false)
        .unwrap();
    assert!(report.told);
    assert_eq!((report.lost, read(&db, B).slot, read(&db, A).slot), (1, 100, 102));
}
