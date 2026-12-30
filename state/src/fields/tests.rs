use super::*;
use crate::exact_tests::{call, layer};
use rand::rngs::StdRng;
use rand::{Rng, SeedableRng};
use tempfile::{tempdir, TempDir};

const FEES: Address = PLACES[0].0;
const PUMP: Address = PLACES[1].0;
const US: Address = [0xA1; 32];
const THEM: Address = [0xB2; 32];

fn row(owner: Address, data: Vec<u8>) -> StoredAccount {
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

/// How the fees of a coin are shared: whether that is locked stands at 75, who gets the first part at 80.
fn split(locked: bool, first: &Address) -> StoredAccount {
    let mut data = vec![7; 120];
    data[75] = locked as u8;
    data[80..112].copy_from_slice(first);
    row(FEES, data)
}

fn gone() -> StoredAccount {
    StoredAccount { lamports: 0, ..row([0; 32], Vec::new()) }
}

/// A store with the full snapshot of slot 100. The number is the address.
fn store(rows: &[(u8, StoredAccount)]) -> (TempDir, StateDb) {
    let dir = tempdir().unwrap();
    let db = StateDb::open(dir.path(), 16).unwrap();
    db.bulk_put_snapshot_batch(&named(rows)).unwrap();
    db.set_full_slot(100).unwrap();
    db.set_snapshot_ready(100).unwrap();
    (dir, db)
}

fn named(rows: &[(u8, StoredAccount)]) -> Vec<(Key, StoredAccount)> {
    rows.iter().map(|(n, row)| ([*n; 32], row.clone())).collect()
}

fn change(db: &StateDb, slot: u64, rows: &[(u8, StoredAccount)]) {
    db.apply_layer(layer(db.exact_slot(), slot, &named(rows)), false).unwrap();
}

/// Takes the lists away, as in a store that is older than they are.
fn forget_lists(db: &StateDb) {
    let family = db.cf(CF_FIELDS).unwrap();
    for entry in db.db.iterator_cf(&family, IteratorMode::Start) {
        db.db.delete_cf(&family, entry.unwrap().0).unwrap();
    }
    db.db.delete_cf(&db.cf(CF_META).unwrap(), META_FIELDS).unwrap();
    db.fields.store(0, Ordering::Release);
}

fn asked(program: Address, memcmp: &[(usize, &[u8])]) -> Wanted {
    Wanted {
        program,
        memcmp: memcmp.iter().map(|(at, bytes)| (*at, bytes.to_vec())).collect(),
        ..Wanted::default()
    }
}

/// The accounts that fit, and how many entries the list has that was read for them.
fn found(db: &StateDb, wanted: &Wanted) -> (Vec<u8>, usize) {
    let picture = db.picture_as_it_is();
    let page = |looks| picture.page(wanted, None, &Most { looks, ..Most::everything() }).unwrap();
    // One look more than there are entries sees that it was the last one.
    let entries = (0..).find(|entries| page(entries + 1).end == End::All).unwrap();
    let page = page(entries + 1);
    (page.rows.iter().map(|(key, _)| key[0]).collect(), entries)
}

#[test]
fn every_place_has_a_bit_a_mark_and_a_name_of_its_own() {
    let fields = &table().fields;
    let tags: HashSet<_> = fields.iter().map(|field| field.tag).collect();
    let programs: HashSet<_> = PLACES.iter().map(|(program, _)| *program).collect();
    assert_eq!((tags.len(), programs.len()), (fields.len(), PLACES.len()));
    for (program, places) in PLACES {
        let (first, of_program) = fields_of(program);
        assert_eq!(of_program.iter().map(|field| field.at).collect::<Vec<_>>(), *places);
        assert!(of_program.iter().all(|field| field.program == *program));
        assert_eq!(fields[first], of_program[0]);
    }
    assert_eq!(fields_of(&SPL_TOKEN_PROGRAM_ID), (0, &[][..]));

    let all = Fields::all();
    assert_eq!(all.0.count_ones() as usize, fields.len());
    assert_eq!((Fields::named(&all.names()), Fields::named(&[])), (all, Fields(0)));
    assert_eq!(all.names()[2], "pfeeUxB6jkeY1Hxd7CsFCAjcbHA9rWtchMGdZ6VojVZ@80");
    assert_eq!(Fields::named(&all.names()[2..3]), Fields(0b100));
}

#[test]
fn a_question_for_an_address_reads_the_accounts_that_have_it_and_no_others() {
    let mut rows: Vec<_> = (1..=60).map(|n| (n, split(true, &THEM))).collect();
    rows[19].1 = split(true, &US);
    rows[39].1 = split(false, &US);
    // Too short for the address, and one of another program.
    rows.push((61, row(FEES, vec![0xA1; 100])));
    rows.push((62, StoredAccount { owner: [9; 32], ..split(true, &US) }));
    let (_dir, db) = store(&rows);
    let ours = asked(FEES, &[(80, &US)]);
    let locked = asked(FEES, &[(75, &[1]), (80, &US)]);
    assert_eq!(found(&db, &ours), (vec![20, 40], 2));
    assert_eq!(found(&db, &locked), (vec![20], 2));
    assert_eq!(found(&db, &asked(FEES, &[(80, &[5; 32])])), (vec![], 0));
    // The same address in a longer or in a shorter piece, and a place without a list.
    let longer = [&[7, 7][..], &US, &[7; 3]].concat();
    assert_eq!(found(&db, &asked(FEES, &[(78, &longer)])), (vec![20, 40], 2));
    assert_eq!(found(&db, &asked(FEES, &[(80, &US[..31])])), (vec![20, 40], 61));
    assert_eq!(found(&db, &asked(FEES, &[(81, &US)])), (vec![], 61));

    // An address that differs only at its end has the same list, but not the same accounts.
    let mut almost = US;
    almost[31] ^= 1;
    change(&db, 200, &[(70, split(true, &almost))]);
    assert_eq!(found(&db, &asked(FEES, &[(80, &almost)])), (vec![70], 3));
    assert_eq!(found(&db, &ours), (vec![20, 40], 3));
}

#[test]
fn a_list_goes_along_with_its_accounts() {
    let (dir, db) = store(&[(1, split(true, &US)), (2, split(true, &THEM)), (3, split(true, &US)), (4, split(true, &US))]);
    let [ours, theirs] = [US, THEM].map(|of| asked(FEES, &[(80, &of)]));
    let grown = |first| StoredAccount { data: [split(true, first).data, vec![1; 9]].concat(), ..split(true, first) };
    let moved = StoredAccount { owner: [9; 32], ..split(true, &US) };
    let rows = [(1, split(true, &THEM)), (2, grown(&THEM)), (3, gone()), (4, moved), (5, grown(&US))];
    // While the rows of the layer are written, after that, and after a start.
    db.break_next_write_for_tests(Broken::MoreRows);
    assert!(db.apply_layer(layer(100, 200, &named(&rows)), false).is_err());
    assert_eq!((found(&db, &ours).0, found(&db, &theirs).0), (vec![5], vec![1, 2]));
    db.write_out_layer_for_tests();
    assert_eq!((found(&db, &ours), found(&db, &theirs)), ((vec![5], 1), (vec![1, 2], 2)));
    drop(db);
    let db = StateDb::open(dir.path(), 16).unwrap();
    assert!(db.knows_all_fields());
    assert_eq!((found(&db, &ours), found(&db, &theirs)), ((vec![5], 1), (vec![1, 2], 2)));
    change(&db, 300, &[(5, gone()), (1, split(false, &US)), (4, split(true, &US))]);
    assert_eq!((found(&db, &ours), found(&db, &theirs)), ((vec![1, 4], 2), (vec![2], 1)));
}

#[test]
fn of_two_lists_the_shorter_one_is_read() {
    let coin = |maker: &Address, pair: &Address| {
        let mut data = vec![0; 120];
        data[49..81].copy_from_slice(maker);
        data[83..115].copy_from_slice(pair);
        row(PUMP, data)
    };
    let mut rows: Vec<_> = (1..=30).map(|n| (n, coin(&[n; 32], &THEM))).collect();
    rows.push((31, coin(&US, &[0; 32])));
    rows.push((32, coin(&US, &THEM)));
    let (_dir, db) = store(&rows);
    for both in [[(49, &US[..]), (83, &THEM[..])], [(83, &THEM[..]), (49, &US[..])]] {
        assert_eq!(found(&db, &asked(PUMP, &both)), (vec![32], 2));
    }
    // Nothing stands there, and that has no list.
    assert_eq!(found(&db, &asked(PUMP, &[(83, &[0; 32])])), (vec![31], 32));
    assert_eq!(found(&db, &asked(PUMP, &[(83, &[0; 32]), (49, &US)])), (vec![31], 2));
}

#[test]
fn an_older_store_looks_through_the_program_until_it_has_the_lists() {
    let mut rows: Vec<_> = (1..=20).map(|n| (n, split(true, &THEM))).collect();
    rows[4].1 = split(true, &US);
    let (dir, db) = store(&rows);
    let ours = asked(FEES, &[(80, &US)]);
    forget_lists(&db);
    drop(db);
    let db = StateDb::open(dir.path(), 16).unwrap();
    assert!(!db.knows_all_fields());
    // The rows of a layer come into the lists, but the lists are not whole.
    change(&db, 200, &[(30, split(true, &US)), (31, split(true, &THEM))]);
    assert_eq!(found(&db, &ours), (vec![5, 30], 22));

    let stop = AtomicBool::new(true);
    assert_eq!(db.fill_fields(&stop).unwrap(), 0);
    assert_eq!(found(&db, &ours), (vec![5, 30], 22));
    stop.store(false, Ordering::Release);
    // Three places of each account.
    assert_eq!(db.fill_fields(&stop).unwrap(), 22 * 3);
    assert_eq!((found(&db, &ours), db.knows_all_fields()), ((vec![5, 30], 2), true));
    assert_eq!(db.fill_fields(&stop).unwrap(), 0);
    drop(db);
    let db = StateDb::open(dir.path(), 16).unwrap();
    assert_eq!((found(&db, &ours), db.knows_all_fields()), ((vec![5, 30], 2), true));
}

#[test]
fn a_place_that_is_new_in_the_table_is_filled_by_itself() {
    let (dir, db) = store(&[(1, split(true, &US)), (2, split(true, &THEM))]);
    let ours = asked(FEES, &[(80, &US)]);
    let others = Fields(Fields::all().0 & !0b100);
    let mut batch = WriteBatch::default();
    others.put(&mut batch, &db.cf(CF_META).unwrap());
    db.db.write(batch).unwrap();
    drop(db);
    let db = Arc::new(StateDb::open(dir.path(), 16).unwrap());
    assert_eq!(db.whole_fields(), others);
    assert_eq!(found(&db, &ours), (vec![1], 2));

    let runtime = tokio::runtime::Builder::new_current_thread().enable_time().build().unwrap();
    db.indexes_ready.store(false, Ordering::Release);
    let stop = Arc::new(AtomicBool::new(false));
    runtime.block_on(async {
        let filling = tokio::spawn(keep_fields_filled(Arc::clone(&db), Arc::clone(&stop)));
        // Whatever the index by program does not have would be missing.
        tokio::time::sleep(FILL_LOOK * 5).await;
        assert!(!db.knows_all_fields());
        db.indexes_ready.store(true, Ordering::Release);
        while !db.knows_all_fields() {
            tokio::time::sleep(FILL_LOOK).await;
        }
        stop.store(true, Ordering::Release);
        filling.await.unwrap();
    });
    assert_eq!(found(&db, &ours), (vec![1], 1));
}

#[test]
fn it_is_known_with_which_accounts_the_blocks_after_the_exact_slot_call_a_program() {
    let (_dir, db) = store(&[(1, split(true, &US))]);
    let key = |n: u8| [n; 32];
    let called = |program: &Address| db.called_since_exact(program);
    db.note_calls(100, &[call(FEES, &[key(9)], &[])]);
    db.note_calls(101, &[call(FEES, &[key(2), key(1)], &[key(3)]), call([9; 32], &[key(4)], &[]), call(PUMP, &[key(5)], &[])]);
    db.note_calls(103, &[call(FEES, &[key(1)], &[key(2)])]);
    assert_eq!(called(&FEES), [(key(1), 103), (key(2), 101)]);
    assert_eq!((called(&PUMP), called(&[9; 32])), (vec![(key(5), 101)], vec![]));

    // Of two blocks with one slot each can be the one that counts. And as long as its address table is not known, a
    // transaction names only the accounts that stand in it.
    let half = ParsedTx { alt_resolved: false, static_key_count: 1, ..call(PUMP, &[key(6), key(7)], &[]) };
    db.note_calls(103, &[half]);
    assert_eq!((called(&FEES).len(), called(&PUMP)), (2, vec![(key(6), 103), (key(5), 101)]));

    // The lists of the next layer have the accounts up to there.
    change(&db, 102, &[(2, split(true, &US))]);
    assert_eq!((called(&FEES), called(&PUMP)), (vec![(key(1), 103)], vec![(key(6), 103)]));
    for slot in 104..104 + 2 * MOST_CALLS as u64 {
        db.note_calls(slot, &[call(FEES, &[key(slot as u8)], &[])]);
    }
    assert_eq!(db.calls.lock().unwrap().len(), MOST_CALLS);
}

/// Whoever writes accounts does not wait for the one who fills the lists, and the other way round.
#[test]
fn what_changes_while_the_lists_are_filled_is_in_them() {
    let mut rng = StdRng::seed_from_u64(11);
    let anything = |rng: &mut StdRng| match rng.gen_range(0..8) {
        0 => gone(),
        1 => StoredAccount { owner: [9; 32], ..split(true, &US) },
        2 => row(FEES, vec![1; rng.gen_range(30..100)]),
        _ => split(true, &[US, THEM, [0; 32]][rng.gen_range(0..3)]),
    };
    let rows: Vec<_> = (1..=200).map(|n| (n, anything(&mut rng))).collect();
    let (_dir, db) = store(&rows);
    let questions = [US, THEM].map(|of| asked(FEES, &[(80, &of)]));
    for round in 0..6 {
        forget_lists(&db);
        std::thread::scope(|scope| {
            let filled = scope.spawn(|| db.fill_fields(&AtomicBool::new(false)).unwrap());
            for i in 0.. {
                if filled.is_finished() && i > 3 {
                    break;
                }
                let rows: Vec<_> = (0..12).map(|_| (rng.gen_range(1..=200), anything(&mut rng))).collect();
                let last: BTreeMap<u8, StoredAccount> = rows.into_iter().collect();
                change(&db, db.exact_slot() + 1, &last.into_iter().collect::<Vec<_>>());
            }
        });
        assert!(db.knows_all_fields());
        for wanted in &questions {
            let (with, looks) = found(&db, wanted);
            db.fields.store(0, Ordering::Release);
            let without = found(&db, wanted);
            db.fields.store(Fields::all().0, Ordering::Release);
            assert_eq!(with, without.0, "round {round}");
            assert!(looks < without.1);
        }
    }
}
