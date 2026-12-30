use super::super::effects::tests::{effect, put_effects};
use super::super::{SlotState, ALL_CFS};
use super::*;
use crate::exact_tests::layer;
use crate::types::{encode_pubkey, encode_signature, ALT_PROGRAM_ID, SYSTEM_PROGRAM_ID};
use tempfile::{tempdir, TempDir};

const A: [u8; 32] = [0xA1; 32];
const B: [u8; 32] = [0xB2; 32];

fn signature(slot: u64, n: u32) -> [u8; 64] {
    let mut out = [7; 64];
    out[..8].copy_from_slice(&(slot * 1_000 + u64::from(n)).to_le_bytes());
    out
}

/// Records a block. Each of its transactions names the addresses given for it. Votes stand between them.
fn put(db: &StateDb, slot: u64, hash: u8, txs: &[&[[u8; 32]]]) {
    let stored: Vec<StoredTx> = (0..)
        .zip(txs)
        .map(|(n, addresses)| StoredTx {
            signature: signature(slot + u64::from(hash), n),
            slot,
            tx_index: 3 * n + 1,
            block_time: slot as i64 * 10,
            fee: 5_000,
            err: None,
            signers: addresses.to_vec(),
            writable: Vec::new(),
            programs: Vec::new(),
            raw: vec![9; 40],
            exec_verified: n == 1,
        })
        .collect();
    let block = StoredBlock {
        slot,
        blockhash: encode_pubkey(&[hash; 32]),
        parent_slot: slot - 1,
        block_time: slot as i64 * 10,
        tx_count: 3 * txs.len() as u32,
        signatures: stored.iter().map(|tx| encode_signature(&tx.signature)).collect(),
    };
    db.put_block_and_txs(&block, &stored).unwrap();
}

/// A store whose volumes have ten slots each, with a block in every slot of `slots`: one transaction of A and one of both.
fn store(slots: impl IntoIterator<Item = u64>) -> (TempDir, StateDb) {
    let dir = tempdir().unwrap();
    let db = open(&dir);
    slots.into_iter().for_each(|slot| put(&db, slot, 0, &[&[A], &[A, B]]));
    (dir, db)
}

fn open(dir: &TempDir) -> StateDb {
    let db = StateDb::open(dir.path(), 8).unwrap();
    db.history.set_volume_slots(10);
    db
}

fn volumes(db: &StateDb) -> Vec<u64> {
    db.history.volumes.load().iter().map(|volume| volume.from).collect()
}

/// Slot and place of the entries, after a look at the rest of each.
fn list(db: &StateDb, address: &[u8; 32], limit: usize, before: Option<(u64, u32)>, until: Option<(u64, u32)>) -> Vec<(u64, u32)> {
    let named = |place: Option<(u64, u32)>| place.map(|(slot, n)| signature(slot, n));
    let entries = db.get_signatures_for_address(address, limit, named(before).as_ref(), named(until).as_ref()).unwrap();
    entries
        .iter()
        .map(|entry| {
            let n = (entry.tx_index - 1) / 3;
            assert_eq!(entry.signature, signature(entry.slot, n));
            assert_eq!((entry.block_time, entry.exec_verified, entry.err.as_ref()), (entry.slot as i64 * 10, n == 1, None));
            assert_eq!(db.get_tx(&entry.signature).unwrap().unwrap().slot, entry.slot);
            (entry.slot, n)
        })
        .collect()
}

fn both(slots: impl DoubleEndedIterator<Item = u64>) -> Vec<(u64, u32)> {
    slots.rev().flat_map(|slot| [(slot, 1), (slot, 0)]).collect()
}

fn counts(db: &StateDb) -> [u64; 3] {
    [&db.blocks_count, &db.txs_count, &db.sigs_count].map(|count| count.load(Ordering::Relaxed))
}

#[test]
fn a_block_goes_to_the_volume_of_its_slot() {
    let (dir, db) = store((101..=135).filter(|slot| *slot != 115));
    assert_eq!(volumes(&db), [0, 111, 121, 131]);
    // It comes late, long after the next volumes have begun.
    put(&db, 115, 0, &[&[A], &[A, B]]);
    let is_in = |family| db.db.get_cf(&db.db.cf_handle(family).unwrap(), signature(115, 0)).unwrap().is_some();
    assert_eq!([CF_TXS, "txs@111", "txs@121"].map(is_in), [false, true, false]);

    let check = |db: &StateDb| {
        assert_eq!(volumes(db), [0, 111, 121, 131]);
        assert_eq!(list(db, &A, 1_000, None, None), both(101..=135));
        assert_eq!(list(db, &B, 1_000, None, None), (101..=135).rev().map(|slot| (slot, 1)).collect::<Vec<_>>());
        assert_eq!(list(db, &A, 9, Some((122, 0)), None), both(117..=121)[..9]);
        assert_eq!(list(db, &A, 1_000, Some((122, 0)), Some((109, 1))), both(110..=121));
        assert_eq!(list(db, &A, 1_000, None, Some((135, 0))), [(135, 1)]);
        let newest_first = db.signatures_for_address_up_to(112, &A, 3, None, None).unwrap();
        assert_eq!(newest_first.iter().map(|entry| entry.slot).collect::<Vec<_>>(), [112, 112, 111]);
        let asked = [signature(134, 0), signature(1, 0), signature(101, 1), signature(115, 0)];
        let known: Vec<_> = db.get_txs_status_batch_verified(&asked).unwrap();
        assert_eq!(known.iter().map(|tx| tx.as_ref().map(|tx| tx.0)).collect::<Vec<_>>(), [Some(134), None, Some(101), Some(115)]);
        assert_eq!(counts(db), [35, 70, 105]);
    };
    check(&db);
    drop(db);
    check(&open(&dir));
}

#[test]
fn a_store_without_volumes_gets_them_with_its_next_block() {
    let dir = tempdir().unwrap();
    let db = StateDb::open(dir.path(), 8).unwrap();
    (101..=125).for_each(|slot| put(&db, slot, 0, &[&[A], &[A, B]]));
    assert_eq!(volumes(&db), [0]);
    db.db.delete_cf(&db.cf(CF_META).unwrap(), META_VOLUMES).unwrap();
    drop(db);

    let db = open(&dir);
    // Another block for the newest slot is no reason yet, nor is an older one.
    put(&db, 125, 0, &[&[A], &[A, B]]);
    put(&db, 99, 0, &[&[A], &[A, B]]);
    assert_eq!(volumes(&db), [0]);
    put(&db, 126, 0, &[&[A], &[A, B]]);
    assert_eq!(volumes(&db), [0, 126]);
    assert_eq!(db.history.volumes.load()[1].before, [26, 52, 78]);
    assert_eq!(list(&db, &A, 1_000, None, None), [both(101..=126), both(99..=99)].concat());
}

#[test]
fn the_oldest_volume_goes_as_a_whole() {
    let (dir, db) = store((101..=135).filter(|slot| *slot != 105 && *slot != 115));
    put(&db, 105, 0, &[&[A], &[A, B]]);
    put(&db, 115, 0, &[&[A], &[A, B]]);
    db.flush_memtables().unwrap();
    assert_eq!(db.drop_oldest_volume().unwrap(), Some(Gone { first: 111, blocks: 10, txs: 20 }));

    let check = |db: &StateDb, blocks: u64, first: u64| {
        assert_eq!(db.first_recorded_slot(), Some(first));
        assert_eq!(counts(db), [blocks, 2 * blocks, 3 * blocks]);
        assert_eq!(list(db, &A, 1_000, None, None), both(first..=135));
        // Whoever asks for something from before hears nothing wrong.
        assert_eq!(list(db, &A, 1_000, None, Some((105, 0))), both(first..=135));
        assert!(db.get_signatures_for_address(&A, 10, Some(&signature(105, 0)), None).unwrap().is_empty());
        for slot in [101, 105, first - 1] {
            assert_eq!(db.slot_state(slot).unwrap(), SlotState::Before);
            assert!(db.get_block(slot).unwrap().is_none());
            assert!(db.get_tx(&signature(slot, 0)).unwrap().is_none());
            assert!(db.chain_block(slot).unwrap().is_none());
        }
        assert_eq!(db.slot_state(first).unwrap(), SlotState::Recorded);
        assert_eq!(db.get_block(first).unwrap().unwrap().slot, first);
        // The families of the first volume are in every store.
        assert!(ALL_CFS.iter().all(|name| db.cf(name).is_ok()));
    };
    assert_eq!(volumes(&db), [111, 121, 131]);
    check(&db, 25, 111);
    // It does not come back.
    put(&db, 105, 0, &[&[A], &[A, B]]);
    check(&db, 25, 111);
    drop(db);
    let db = open(&dir);
    check(&db, 25, 111);

    assert_eq!(db.drop_oldest_volume().unwrap(), Some(Gone { first: 121, blocks: 10, txs: 20 }));
    assert_eq!(volumes(&db), [121, 131]);
    check(&db, 15, 121);
    assert!(db.db.cf_handle("txs@111").is_none());
    // The newest one is not full yet, so the one before it stays.
    assert_eq!(db.drop_oldest_volume().unwrap(), None);
    drop(db);
    check(&open(&dir), 15, 121);
}

#[test]
fn nothing_is_left_of_a_volume_that_was_not_finished() {
    let (dir, db) = store(101..=135);
    // The process ended while a new volume was made, and before its first block was written.
    db.db.create_cf("txs@999", &db.history.options.of("txs@999")).unwrap();
    // Or after an old one had left the list, and before its files were deleted.
    let volumes_left = db.history.volumes.load()[2..].to_vec();
    db.db.put_cf(&db.cf(CF_META).unwrap(), META_VOLUMES, bincode::serialize(&volumes_left).unwrap()).unwrap();
    drop(db);

    let db = open(&dir);
    assert_eq!(volumes(&db), [121, 131]);
    let gone = ["txs@999", "addr_sigs@999", "txs@111", "addr_sigs@111"];
    assert!(gone.iter().all(|name| db.db.cf_handle(name).is_none()));
    let first = db.db.cf_handle(CF_ADDR_SIGS).unwrap();
    assert!(db.db.iterator_cf(&first, IteratorMode::Start).next().is_none());
    assert!(db.get_tx(&signature(105, 0)).unwrap().is_none());
}

#[test]
fn a_closed_lookup_table_stays_as_long_as_what_has_used_it() {
    const TABLE: [u8; 32] = [0xC3; 32];
    let row = |lamports: u64, owner: [u8; 32], data: Vec<u8>| StoredAccount {
        slot: 100,
        lamports,
        owner,
        executable: false,
        rent_epoch: u64::MAX,
        sure: true,
        stale: false,
        data,
    };
    let dir = tempdir().unwrap();
    let db = open(&dir);
    let table = row(1, ALT_PROGRAM_ID, [vec![0; 56], A.to_vec(), B.to_vec()].concat());
    db.bulk_put_snapshot_batch(&[(TABLE, table)]).unwrap();
    db.set_full_slot(100).unwrap();
    db.set_snapshot_ready(100).unwrap();
    (101..=115).for_each(|slot| put(&db, slot, 0, &[&[A]]));

    fn names(db: &StateDb) -> Option<Vec<[u8; 32]>> {
        db.get_alt_table_cached(&TABLE).map(|names| names.to_vec())
    }
    fn is_there(db: &StateDb) {
        assert_eq!(names(db), Some(vec![A, B]));
    }
    is_there(&db);
    // It is closed at once, and a moment later its row is written.
    db.read_before_commit_for_tests(|db| {
        assert_eq!(db.get_account(&TABLE).unwrap().map_or(0, |table| table.lamports), 0);
        is_there(db);
    });
    db.apply_layer(layer(100, 115, &[(TABLE, row(0, SYSTEM_PROGRAM_ID, Vec::new()))]), false).unwrap();
    is_there(&db);
    (116..=135).for_each(|slot| put(&db, slot, 0, &[&[A]]));
    assert_eq!(volumes(&db), [0, 111, 121, 131]);
    drop(db);

    // The last block that can have used it is in the second volume.
    let left = |expected: Option<Vec<[u8; 32]>>| {
        let db = open(&dir);
        assert_eq!(names(&db), expected);
        db.drop_oldest_volume().unwrap().unwrap();
    };
    left(Some(vec![A, B]));
    left(Some(vec![A, B]));
    assert_eq!(names(&open(&dir)), None);
}

#[test]
fn a_row_says_which_signature_of_the_block_it_is() {
    let (_dir, db) = store(101..=101);
    let family = db.db.cf_handle(CF_ADDR_SIGS).unwrap();
    for row in db.db.iterator_cf(&family, IteratorMode::Start) {
        assert_eq!(row.unwrap().1.len(), SHORT_ROW);
    }
    // Another block takes the place of the first one. It has nothing about B.
    put(&db, 101, 50, &[&[A], &[A]]);
    assert!(db.get_signatures_for_address(&B, 10, None, None).unwrap().is_empty());
    let entries = db.get_signatures_for_address(&A, 10, None, None).unwrap();
    assert_eq!(entries.iter().map(|entry| entry.signature).collect::<Vec<_>>(), [signature(151, 1), signature(151, 0)]);
}

#[test]
fn a_block_that_does_not_name_a_transaction_does_not_hide_it() {
    let (_dir, db) = store(101..=101);
    let tx = |n: u32| StoredTx { slot: 102, ..db.get_tx(&signature(101, n)).unwrap().unwrap() };
    let txs = [0, 1].map(|n| StoredTx { signature: signature(102, n), block_time: 1_020, ..tx(n) });
    let signatures = vec![encode_signature(&signature(102, 1))];
    let block = StoredBlock { slot: 102, parent_slot: 101, block_time: 1_020, signatures, ..db.get_block(101).unwrap().unwrap() };
    db.put_block_and_txs(&block, &txs).unwrap();
    assert_eq!(list(&db, &A, 10, None, None), both(101..=102));
}

#[test]
fn rows_of_older_versions_are_read_too() {
    let (_dir, db) = store(101..=112);
    for (slot, family) in [(103, CF_ADDR_SIGS), (112, "addr_sigs@111")] {
        for n in [0, 1] {
            let tx = db.get_tx(&signature(slot, n)).unwrap().unwrap();
            let entry = AddrSigEntry {
                signature: tx.signature,
                slot,
                tx_index: tx.tx_index,
                block_time: tx.block_time,
                err: None,
                exec_verified: false,
            };
            let row = bincode::serialize(&entry).unwrap();
            assert!(row.len() > SHORT_ROW);
            db.db.put_cf(&db.db.cf_handle(family).unwrap(), addr_sig_key(&A, slot, tx.tx_index), row).unwrap();
        }
    }
    assert_eq!(list(&db, &A, 1_000, None, None), both(101..=112));
}

#[test]
fn a_long_list_is_read_by_several_threads_in_its_order() {
    let (_dir, db) = store(1_001..=1_400);
    assert_eq!(list(&db, &A, 1_000, None, None), both(1_001..=1_400));
    assert_eq!(list(&db, &A, 333, Some((1_390, 0)), None), both(1_001..=1_389)[..333]);
}

#[test]
fn the_transactions_of_many_signatures_come_in_the_order_of_the_question() {
    let (_dir, db) = store(101..=135);
    let slot = |row: Option<Vec<u8>>| row.map(|raw| crate::types::decode_stored_tx(&raw).unwrap().slot);
    // They are in several volumes, and one of them in none.
    for many in [0, 1, 2, 3, 5, 16, 17, 34] {
        let asked: Vec<u64> = (0..many).map(|n| 101 + n * 13 % 36).collect();
        let signatures: Vec<[u8; 64]> = asked.iter().map(|slot| signature(*slot, 1)).collect();
        let found: Vec<_> = db.tx_rows(&signatures).unwrap().into_iter().map(slot).collect();
        assert_eq!(found, asked.iter().map(|slot| Some(*slot).filter(|slot| *slot <= 135)).collect::<Vec<_>>());
    }
}

#[test]
fn what_the_transactions_did_goes_before_any_of_them() {
    // Ten volumes.
    let (dir, db) = store(101..=195);
    (101..=195).for_each(|slot| put_effects(&db, slot, &[effect(&[slot], &[])], &[true]));
    let check = |db: &StateDb, first: u64, told: u64| {
        let is_told = |slot: &u64| {
            let effects = db.effects(*slot).unwrap();
            effects.is_some_and(|effects| effects.read().unwrap()[0].before == [*slot])
        };
        assert_eq!((101..=195).filter(is_told).collect::<Vec<_>>(), (told..=195).collect::<Vec<_>>());
        assert_eq!(list(db, &A, 1_000, None, None), both(first..=195));
    };
    check(&db, 101, 101);
    db.flush_memtables().unwrap();
    assert_eq!(db.drop_oldest_effects().unwrap(), Some(0));
    check(&db, 101, 111);
    drop(db);

    let db = open(&dir);
    check(&db, 101, 111);
    assert_eq!(db.drop_oldest_effects().unwrap(), Some(111));
    // That of the last eight volumes stays.
    assert_eq!(db.drop_oldest_effects().unwrap(), None);
    check(&db, 101, 121);
    for first in [111, 121, 131] {
        assert_eq!(db.drop_oldest_volume().unwrap().unwrap().first, first);
    }
    check(&db, 131, 131);
    assert!(["effects@0", "effects@111", "effects@121"].iter().all(|name| db.db.cf_handle(name).is_none()));
    // A block that comes again, and one that comes late.
    put_effects(&db, 140, &[effect(&[140], &[])], &[true]);
    drop(db);
    check(&open(&dir), 131, 131);
}

#[cfg(target_os = "linux")]
#[test]
fn room_is_made_only_if_the_disk_gets_it() {
    let (dir, db) = store(101..=135);
    db.flush_memtables().unwrap();
    assert_eq!(db.make_room(1).unwrap(), None);

    // A copy of the store, as every switch to a new version makes one.
    let copy = dir.path().join("before");
    std::fs::create_dir(&copy).unwrap();
    let tables = || std::fs::read_dir(dir.path()).unwrap().map(|file| file.unwrap());
    for table in tables().filter(|file| file.file_name().to_string_lossy().ends_with(".sst")) {
        std::fs::hard_link(table.path(), copy.join(table.file_name())).unwrap();
    }
    let err = db.make_room(u64::MAX).unwrap_err().to_string();
    assert!(err.contains("a copy of the store holds the files"), "{err}");
    assert_eq!(volumes(&db), [0, 111, 121, 131]);

    std::fs::remove_dir_all(copy).unwrap();
    for first in [111, 121] {
        let made = db.make_room(u64::MAX).unwrap();
        assert!(matches!(made, Some(Made::Volume(gone)) if gone.first == first), "{made:?}");
    }
    let err = db.make_room(u64::MAX).unwrap_err().to_string();
    assert!(err.contains("as short as it can be"), "{err}");
}

/// `HISTORY_STORE` is a copy of a real store, made of hard links. Its oldest volume is deleted.
#[test]
#[ignore = "needs a copy of a real store"]
fn the_oldest_volume_of_a_real_store_goes() {
    let path = std::path::PathBuf::from(std::env::var("HISTORY_STORE").unwrap());
    let db = StateDb::open(&path, 2_048).unwrap();
    let (first, tip) = (db.first_recorded_slot().unwrap(), db.indexed_slot());
    println!("blocks {first} to {tip}, volumes {:?}, counts {:?}", volumes(&db), counts(&db));
    // Two more volumes, so that the first one may go.
    db.history.set_volume_slots(1);
    put(&db, tip + 1, 0, &[&[A], &[A, B]]);
    put(&db, tip + 2, 0, &[&[A], &[A, B]]);
    let (before, old) = (counts(&db), db.get_block(first).unwrap().unwrap());
    let old_tx = decode_signature(&old.signatures[0]).unwrap();
    assert_eq!(db.get_tx(&old_tx).unwrap().unwrap().slot, first);

    println!("volumes {:?}, the oldest has {:?} bytes (all, not linked)", volumes(&db), db.oldest_volume_bytes().unwrap());
    let began = std::time::Instant::now();
    let gone = db.drop_oldest_volume().unwrap().unwrap();
    println!("{gone:?} in {:?}", began.elapsed());

    let after = counts(&db);
    assert_eq!([before[0] - after[0], before[1] - after[1]], [gone.blocks, gone.txs]);
    // What the counts say is what is really there.
    let blocks = db.db.iterator_cf(&db.cf(CF_BLOCKS).unwrap(), IteratorMode::Start).count() as u64;
    let txs: u64 = db.volumes_of(Volume::txs).map(|(_, cf)| db.db.iterator_cf(&cf, IteratorMode::Start).count() as u64).sum();
    println!("counted {blocks} blocks and {txs} transactions, the counts say {after:?}");
    assert_eq!([blocks, txs], [after[0], after[1]]);
    assert!(db.first_recorded_slot().unwrap() >= gone.first);
    assert_eq!(db.slot_state(first).unwrap(), SlotState::Before);
    assert!(db.get_block(first).unwrap().is_none() && db.get_tx(&old_tx).unwrap().is_none());
    assert_eq!(list(&db, &A, 10, None, None), both(tip + 1..=tip + 2));
    drop(db);
    let began = std::time::Instant::now();
    let db = StateDb::open(&path, 2_048).unwrap();
    println!("opened again in {:?}, volumes {:?}, counts {:?}", began.elapsed(), volumes(&db), counts(&db));
    assert_eq!(counts(&db), after);
}
