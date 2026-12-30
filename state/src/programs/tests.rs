use super::*;
use crate::exact::Broken;
use crate::exact_tests::layer;
use tempfile::{tempdir, TempDir};

const PROGRAM: Key = [9; 32];
const MINT: Key = [0x81; 32];

fn row(owner: Key, data: Vec<u8>) -> StoredAccount {
    StoredAccount {
        slot: 90,
        lamports: 1,
        owner,
        executable: false,
        rent_epoch: 0,
        sure: true,
        stale: false,
        data,
    }
}

/// A token account of [`MINT`].
fn token(amount: u64) -> StoredAccount {
    let mut data = vec![0; 165];
    data[..32].copy_from_slice(&MINT);
    data[32..64].copy_from_slice(&[7; 32]);
    data[AMOUNT].copy_from_slice(&amount.to_le_bytes());
    data[108] = 1;
    row(SPL_TOKEN_PROGRAM_ID, data)
}

/// A store with the full snapshot of slot 100. The number is the address.
fn store(rows: &[(u8, StoredAccount)]) -> (TempDir, StateDb) {
    let dir = tempdir().unwrap();
    let db = StateDb::open(dir.path(), 16).unwrap();
    let rows: Vec<_> = rows.iter().map(|(n, row)| ([*n; 32], row.clone())).collect();
    db.bulk_put_snapshot_batch(&rows).unwrap();
    db.set_full_slot(100).unwrap();
    db.set_snapshot_ready(100).unwrap();
    (dir, db)
}

fn change(db: &StateDb, slot: u64, rows: &[(u8, StoredAccount)]) {
    let rows: Vec<_> = rows.iter().map(|(n, row)| ([*n; 32], row.clone())).collect();
    db.apply_layer(layer(db.exact_slot(), slot, &rows), false).unwrap();
}

fn of_mint() -> Wanted {
    Wanted {
        program: SPL_TOKEN_PROGRAM_ID,
        memcmp: vec![(0, MINT.to_vec())],
        ..Wanted::default()
    }
}

fn of_program(memcmp: Vec<(usize, Vec<u8>)>) -> Wanted {
    Wanted {
        program: PROGRAM,
        memcmp,
        ..Wanted::default()
    }
}

fn numbers(rows: &[(Key, Arc<StoredAccount>)]) -> Vec<u8> {
    rows.iter().map(|(key, _)| key[0]).collect()
}

/// The whole list, read in pages of two.
fn list(db: &StateDb, wanted: &Wanted) -> Vec<u8> {
    let most = Most { rows: 2, ..Most::everything() };
    let (picture, mut found, mut after) = (db.picture_as_it_is(), Vec::new(), None);
    loop {
        let page = picture.page(wanted, after, &most).unwrap();
        assert!(page.rows.len() <= 2 && (page.end == End::Rows) == page.next.is_some());
        found.extend(numbers(&page.rows));
        after = page.next;
        if after.is_none() {
            return found;
        }
    }
}

fn largest(db: &StateDb) -> Vec<(u8, u64)> {
    let found = db.picture_as_it_is().largest(&MINT, 20).unwrap();
    found.into_iter().map(|(key, amount)| (key[0], amount)).collect()
}

#[test]
fn token_accounts_with_nothing_in_them_are_listed_all_or_not_at_all() {
    let (dir, db) = store(&[(1, token(5)), (2, token(0)), (3, token(7))]);
    assert!(db.picture_as_it_is().knows_empty);
    assert_eq!(list(&db, &of_mint()), [3, 1, 2]);
    assert_eq!(largest(&db), [(3, 7), (1, 5), (2, 0)]);

    // A store that was filled without them gets some of them from the layers, but never all.
    db.forget_empty_holders_for_tests();
    drop(db);
    let db = StateDb::open(dir.path(), 16).unwrap();
    change(&db, 200, &[(1, token(0)), (4, token(0))]);
    assert!(!db.picture_as_it_is().knows_empty);
    assert_eq!((list(&db, &of_mint()), largest(&db)), (vec![3], vec![(3, 7)]));

    db.backfill_program_and_mint_indexes().unwrap();
    assert_eq!(list(&db, &of_mint()), [3, 1, 2, 4]);
    drop(db);
    let db = StateDb::open(dir.path(), 16).unwrap();
    assert_eq!(largest(&db), [(3, 7), (4, 0), (2, 0), (1, 0)]);
}

#[test]
fn the_token_accounts_of_a_wallet_are_read_from_its_own_list() {
    let of = |wallet: u8, program: Key| {
        let mut row = token(5);
        row.owner = program;
        row.data[OWNER..OWNER + 32].copy_from_slice(&[wallet; 32]);
        row
    };
    let spl = |wallet| of(wallet, SPL_TOKEN_PROGRAM_ID);
    let others: Vec<_> = (10..60).map(|n| (n, spl(8))).collect();
    let (_dir, db) = store(&[&[(1, spl(7)), (2, spl(7)), (3, of(7, TOKEN_2022_PROGRAM_ID))], &others[..]].concat());
    let wanted = Wanted {
        program: SPL_TOKEN_PROGRAM_ID,
        data_size: Some(165),
        memcmp: vec![(OWNER, vec![7; 32])],
        ..Wanted::default()
    };
    assert_eq!(list(&db, &wanted), [1, 2]);
    let few = Most { looks: 4, ..Most::everything() };
    assert_eq!(db.picture_as_it_is().page(&wanted, None, &few).unwrap().end, End::All);

    change(&db, 110, &[(1, spl(8)), (4, spl(7))]);
    assert_eq!(list(&db, &wanted), [2, 4]);
    // Beside a filter for the amount too, and with one that begins before the owner.
    let (amount, both) = ([&[7; 32][..], &5u64.to_le_bytes()].concat(), [&MINT[8..], &[7; 32]].concat());
    for memcmp in [(OWNER, amount), (8, both)] {
        assert_eq!(list(&db, &Wanted { memcmp: vec![memcmp], ..wanted.clone() }), [2, 4]);
    }
    let none = Wanted { memcmp: vec![(OWNER, vec![7; 32]), (OWNER, vec![8; 32])], ..wanted };
    assert!(list(&db, &none).is_empty());
}

#[test]
fn the_stakes_of_a_picture_are_those_of_its_slot() {
    let stake = |n: u8| row(STAKE_PROGRAM_ID, vec![n]);
    let (_dir, db) = store(&[(1, stake(1)), (2, stake(2)), (3, stake(3)), (4, row(PROGRAM, vec![4]))]);
    let stakes = |picture: &Picture<'_>| {
        let found = picture.stakes().unwrap().map(|stake| stake.map(|(key, account)| (key[0], account.data[0])));
        let mut found = found.collect::<Result<Vec<_>>>().unwrap();
        found.sort_unstable();
        found
    };
    let first = db.picture_as_it_is();
    let (before, after) = ([(1, 1), (2, 2), (3, 3)], [(1, 10), (4, 40), (5, 50)]);
    assert_eq!(stakes(&first), before);

    // One is closed, one goes to another program, and one comes from there.
    let closed = StoredAccount { lamports: 0, ..row([0; 32], vec![]) };
    let rows = [(1, stake(10)), (2, closed), (3, row(PROGRAM, vec![3])), (4, stake(40)), (5, stake(50))];
    let rows = rows.map(|(n, row)| ([n; 32], row));
    db.break_next_write_for_tests(Broken::MoreRows);
    assert!(db.apply_layer(layer(100, 200, &rows), false).is_err());
    let second = db.picture_as_it_is();
    assert_eq!((second.slot, stakes(&second)), (200, after.to_vec()));
    db.write_out_layer_for_tests();
    assert_eq!(stakes(&db.picture_as_it_is()), after);
    assert_eq!((stakes(&first), stakes(&second)), (before.to_vec(), after.to_vec()));
}

#[test]
fn a_page_goes_on_where_the_last_one_ended_whatever_has_become_of_its_last_account() {
    let amounts = [60, 50, 40, 30, 20, 10];
    let rows: Vec<_> = (1..).zip(amounts.map(token)).collect();
    for (then, expected) in [(token(5), vec![3, 5, 6, 2]), (row([0; 32], vec![]), vec![3, 5, 6])] {
        let (_dir, db) = store(&rows);
        let most = Most { rows: 2, ..Most::everything() };
        let first = db.picture_as_it_is().page(&of_mint(), None, &most).unwrap();
        assert_eq!(numbers(&first.rows), [1, 2]);
        assert_eq!(first.next, Some(Place { amount: 50, key: [2; 32] }));
        let gone = StoredAccount { lamports: 0, ..token(0) };
        change(&db, 200, &[(2, then), (4, gone)]);
        let rest = db.picture_as_it_is().page(&of_mint(), first.next, &Most::everything()).unwrap();
        assert_eq!((numbers(&rest.rows), rest.next), (expected, None));
    }
}

#[test]
fn an_entry_that_an_older_version_of_the_account_has_left_behind_counts_for_nothing() {
    let (_dir, db) = store(&[(1, token(5)), (2, token(6))]);
    let holders = db.cf(CF_MINT_HOLDERS).unwrap();
    for (amount, n) in [(9, 1), (4, 1), (8, 3)] {
        let value = mint_holder_val(&[7; 32], TOKEN_PROGRAM_TAG_SPL);
        db.db.put_cf(&holders, mint_holder_key(&MINT, amount, &[n; 32]), value).unwrap();
    }
    assert_eq!(list(&db, &of_mint()), [2, 1]);
    assert_eq!(largest(&db), [(2, 6), (1, 5)]);
}

#[test]
fn a_page_ends_with_its_rows_its_looks_its_bytes_or_its_time() {
    let rows: Vec<_> = (1..=40).map(|n| (n, row(PROGRAM, vec![n; 9]))).collect();
    let (_dir, db) = store(&rows);
    let picture = db.picture_as_it_is();
    let page = |most: Most, memcmp| {
        let page = picture.page(&of_program(memcmp), None, &most).unwrap();
        (numbers(&page.rows), page.next.map(|place| place.key[0]), page.end)
    };
    let all: Vec<u8> = (1..=40).collect();
    assert_eq!(page(Most::everything(), vec![]), (all.clone(), None, End::All));
    assert_eq!(page(Most { rows: 40, ..Most::everything() }, vec![]), (all.clone(), None, End::All));
    assert_eq!(page(Most { rows: 39, ..Most::everything() }, vec![]), (all[..39].to_vec(), Some(39), End::Rows));
    assert_eq!(page(Most { looks: 10, ..Most::everything() }, vec![]), (all[..10].to_vec(), Some(10), End::Looks));
    // One that does not fit is looked at too.
    let last = vec![(8, vec![40])];
    assert_eq!(page(Most { looks: 39, ..Most::everything() }, last.clone()), (vec![], Some(39), End::Looks));
    assert_eq!(page(Most::everything(), last), (vec![40], None, End::All));

    let over = Most { until: Some(Instant::now()), ..Most::everything() };
    assert_eq!(page(over, vec![]), (all[..4].to_vec(), Some(4), End::Looks));
    let nobody_waits = Most::everything();
    nobody_waits.gone.store(true, Ordering::Relaxed);
    assert_eq!(page(nobody_waits, vec![]), (all[..4].to_vec(), Some(4), End::Looks));
    assert_eq!(page(Most { bytes: 90, ..Most::everything() }, vec![]), (all[..10].to_vec(), Some(10), End::Bytes));
    assert_eq!(page(Most { bytes: 8, ..Most::everything() }, vec![]), (vec![], None, End::Bytes));

    let rows: Vec<_> = (1..=5).map(|n| (n, row(PROGRAM, vec![n; 400_000]))).collect();
    let (_dir, db) = store(&rows);
    let picture = db.picture_as_it_is();
    let mut after = None;
    for expected in [vec![1, 2], vec![3, 4], vec![5]] {
        let page = picture.page(&of_program(vec![]), after, &Most::everything()).unwrap();
        assert_eq!((numbers(&page.rows), page.end == End::Bytes), (expected, page.next.is_some()));
        after = page.next;
    }
    assert_eq!(after, None);
}

#[test]
fn every_filter_is_kept() {
    let data = |text: &[u8]| row(PROGRAM, text.to_vec());
    let (_dir, db) = store(&[(1, data(b"pool of A")), (2, data(b"pool of B")), (3, data(b"poo"))]);
    change(&db, 200, &[(4, data(b"pool of C and D"))]);
    let found = |at: usize, bytes: &[u8]| list(&db, &of_program(vec![(at, bytes.to_vec())]));
    assert_eq!(found(0, b"poo"), [1, 2, 3, 4]);
    assert_eq!(found(0, b"pool"), [1, 2, 4]);
    assert_eq!(found(5, b"of B"), [2]);
    assert_eq!(found(8, b"C"), [4]);
    assert_eq!(found(3, b""), [1, 2, 3, 4]);
    assert_eq!(found(9, b"x"), [0; 0]);
    assert_eq!(found(usize::MAX, b"x"), [0; 0]);
    let both = of_program(vec![(0, b"pool".to_vec()), (8, b"A".to_vec())]);
    assert_eq!(list(&db, &both), [1]);
    assert_eq!(list(&db, &Wanted { data_size: Some(9), ..of_program(vec![]) }), [1, 2]);
    assert_eq!(list(&db, &Wanted { changed_since: 101, ..of_program(vec![]) }), [4]);

    let long = |length: usize, state: u8, mark: u8| {
        let mut data = vec![0; length];
        data[108] = state;
        data[165..].fill(mark);
        row(TOKEN_2022_PROGRAM_ID, data)
    };
    let set_up = |state: u8| {
        let mut data = vec![0; 165];
        data[108] = state;
        row(TOKEN_2022_PROGRAM_ID, data)
    };
    let (_dir, db) = store(&[
        (1, set_up(1)),
        (2, set_up(0)),
        (3, set_up(2)),
        (4, long(170, 1, 2)),
        (5, long(170, 1, 1)),
        (6, long(170, 0, 2)),
        (7, long(355, 1, 2)),
        (8, row(TOKEN_2022_PROGRAM_ID, vec![1; 82])),
    ]);
    let wanted = Wanted {
        program: TOKEN_2022_PROGRAM_ID,
        token_account: true,
        ..Wanted::default()
    };
    assert_eq!(list(&db, &wanted), [1, 3, 4]);
}

#[test]
fn a_list_by_mint_has_only_accounts_of_this_mint_and_program() {
    let other = StoredAccount { owner: TOKEN_2022_PROGRAM_ID, ..token(3) };
    let (_dir, db) = store(&[(1, token(5)), (2, other), (3, token(4))]);
    assert_eq!(list(&db, &of_mint()), [1, 3]);
    assert_eq!(list(&db, &Wanted { program: TOKEN_2022_PROGRAM_ID, ..of_mint() }), [2]);
    // No account has two mints.
    let mut two = of_mint();
    two.memcmp.push((0, vec![5; 32]));
    assert_eq!((two.mint(), list(&db, &two)), (Err(()), vec![]));
    // The first 32 bytes of a mint are no mint.
    let of_mints = Wanted { data_size: Some(82), ..of_mint() };
    assert_eq!((of_mints.mint(), of_mint().mint()), (Ok(None), Ok(Some(MINT))));

    let with = |at: usize, bytes: &[u8]| {
        let mut wanted = of_mint();
        wanted.memcmp.push((at, bytes.to_vec()));
        wanted.amount()
    };
    assert_eq!(of_mint().amount(), Amount::Any);
    assert_eq!(with(32, &[7; 32]), Amount::Any);
    assert_eq!(with(72, &[0; 4]), Amount::Any);
    assert_eq!(with(64, &[0; 8]), Amount::Zero);
    assert_eq!(with(71, &[0]), Amount::Zero);
    assert_eq!(with(60, &[7, 7, 7, 7, 0]), Amount::Zero);
    assert_eq!(with(64, &5u64.to_le_bytes()), Amount::NotZero);
}
