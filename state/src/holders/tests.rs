use super::*;
use crate::exact_tests::layer;
use tempfile::{tempdir, TempDir};

const MINT: Key = [0x81; 32];
const PUMP: Key = decode_base58_32("6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P");
const CURVE: [u8; 8] = [0x17, 0xb7, 0xf8, 0x37, 0x60, 0xd8, 0xac, 0x60];
const DBC_SIGNER: Key = decode_base58_32("FhVo3mqL8PW5pH5U2CN4XE33DokiyZnUwuGpH2hmHLuM");

/// The n-th of the addresses that somebody can have a key for, or of the others.
fn address(has_key: bool, n: usize) -> Key {
    let all = (1..=u16::MAX).map(|i| *blake3::hash(&i.to_le_bytes()).as_bytes());
    all.filter(|address| is_on_curve(address) == has_key).nth(n).unwrap()
}

fn wallet(n: usize) -> Key {
    address(true, n)
}

fn row(owner: Key, lamports: u64, data: Vec<u8>) -> StoredAccount {
    StoredAccount { slot: 90, lamports, owner, executable: false, rent_epoch: 0, sure: true, stale: false, data }
}

/// A token account of [`MINT`].
fn token(owner: &Key, amount: u64) -> StoredAccount {
    let mut data = vec![0; 165];
    data[..32].copy_from_slice(&MINT);
    data[32..64].copy_from_slice(owner);
    data[64..72].copy_from_slice(&amount.to_le_bytes());
    data[108] = 1;
    row(SPL_TOKEN_PROGRAM_ID, 1, data)
}

/// Token accounts with these owners and amounts. The first has the address `[1; 32]`.
fn tokens(accounts: &[(Key, u64)]) -> Vec<(Key, StoredAccount)> {
    (1..).zip(accounts).map(|(n, (owner, amount))| ([n; 32], token(owner, *amount))).collect()
}

/// A store with the full snapshot of slot 100.
fn store(rows: &[(Key, StoredAccount)]) -> (TempDir, StateDb) {
    let dir = tempdir().unwrap();
    let db = StateDb::open(dir.path(), 16).unwrap();
    db.bulk_put_snapshot_batch(rows).unwrap();
    db.set_full_slot(100).unwrap();
    db.set_snapshot_ready(100).unwrap();
    (dir, db)
}

fn count_of(db: &StateDb, supply: u64) -> Count {
    let facts = MintFacts { program: SPL_TOKEN_PROGRAM_ID, decimals: 6, supply };
    db.picture_as_it_is().count_holders(&MINT, facts, &Most::everything()).unwrap().unwrap()
}

fn owners(count: &Count) -> Vec<(Key, u64, u32)> {
    count.owners.iter().map(|holder| (holder.owner, holder.amount, holder.accounts)).collect()
}

#[test]
fn the_accounts_of_an_owner_count_together_and_the_largest_owner_comes_first() {
    let (a, b, c, d) = (wallet(0), wallet(1), wallet(2), wallet(3));
    let (_dir, db) = store(&tokens(&[(a, 5), (b, 10), (a, 7), (c, 10), (a, 0), (d, 0), (d, 3)]));
    let count = count_of(&db, 35);
    let (first, second) = (b.min(c), b.max(c));
    assert_eq!(owners(&count), [(a, 12, 2), (first, 10, 1), (second, 10, 1), (d, 3, 1)]);
    assert_eq!((count.slot, count.complete, count.stopped_at), (100, true, None));
    assert_eq!((count.holders(), count.accounts, count.top), (4, Some(7), [35; 4]));
    assert_eq!((count.pools, count.locked, count.burned), (0, 0, 0));

    // The next layer: one sells everything, another closes an account that was empty, a third one buys.
    let mut gone = token(&a, 0);
    gone.lamports = 0;
    let rows = [([2; 32], token(&b, 0)), ([5; 32], gone), ([9; 32], token(&wallet(4), 10))];
    db.apply_layer(layer(100, 200, &rows), false).unwrap();
    let count = count_of(&db, 35);
    let mut equal = [(c, 10, 1), (wallet(4), 10, 1)];
    equal.sort();
    assert_eq!(owners(&count), [(a, 12, 2), equal[0], equal[1], (d, 3, 1)]);
    assert_eq!((count.slot, count.complete, count.accounts), (200, true, Some(7)));

    // The list of a store that was filled without the empty accounts is still right, but their number is not known.
    db.forget_empty_holders_for_tests();
    let count = count_of(&db, 35);
    assert_eq!((count.complete, count.holders(), count.accounts), (true, 4, None));
}

#[test]
fn what_lies_in_a_pool_a_lock_or_at_a_dead_address_is_held_by_nobody() {
    let [curve, unknown, contract, amm_pool, amm_signer, locked, other] =
        [0, 1, 2, 3, 4, 5, 6].map(|n| address(false, n));
    let (a, b) = (wallet(0), wallet(1));
    let mut rows = tokens(&[
        (DBC_SIGNER, 500),
        (curve, 300),
        (amm_signer, 100),
        (INCINERATOR_ID, 50),
        (SYSTEM_PROGRAM_ID, 25),
        (a, 20),
        (unknown, 10),
        (b, 5),
    ]);
    // The locked coins of Streamflow are in a token account that owns itself, and so are those of others.
    rows.extend([(locked, token(&locked, 200)), (other, token(&other, 7))]);
    let named = |mint_at: usize, vault_at: usize, vault: &Key| {
        let mut data = vec![0; 300];
        data[mint_at..mint_at + 32].copy_from_slice(&MINT);
        data[vault_at..vault_at + 32].copy_from_slice(vault);
        data
    };
    rows.extend([
        (contract, row(STREAMFLOW, 1, named(177, 209, &locked))),
        (amm_pool, row(OUR_AMM, 1, named(48, 112, &[3; 32]))),
        (curve, row(PUMP, 1, CURVE.to_vec())),
        (unknown, row([0x77; 32], 1, vec![1])),
        // That somebody has sent something to the address of a wallet or to one without a key changes nothing.
        (a, row(SYSTEM_PROGRAM_ID, 8, Vec::new())),
        (DBC_SIGNER, row(SYSTEM_PROGRAM_ID, 9, Vec::new())),
    ]);
    let (_dir, db) = store(&rows);
    let count = count_of(&db, 1_217);
    let found: Vec<_> = count.owners.iter().map(|h| (h.owner, h.amount, h.what.kind(), h.what.name())).collect();
    assert_eq!(found, [
        (DBC_SIGNER, 500, Kind::Pool, Some("Meteora DBC")),
        (curve, 300, Kind::Pool, Some("pump.fun")),
        (locked, 200, Kind::Locked, Some("Streamflow")),
        (amm_signer, 100, Kind::Pool, Some("Blood AMM")),
        (INCINERATOR_ID, 50, Kind::Burned, Some("Incinerator")),
        (SYSTEM_PROGRAM_ID, 25, Kind::Burned, Some("System Program")),
        (a, 20, Kind::Wallet, None),
        (unknown, 10, Kind::Program, None),
        (other, 7, Kind::Program, None),
        (b, 5, Kind::Wallet, None),
    ]);
    assert_eq!((count.pools, count.locked, count.burned, count.complete), (900, 200, 75, true));
    assert_eq!((count.holders(), count.top), (4, [42; 4]));

    let ranks: Vec<_> = (0..10).map(|place| count.rank(place)).collect();
    assert_eq!(ranks, [None, None, None, None, None, None, Some(1), Some(2), Some(3), Some(4)]);
    assert_eq!([0, 1, 2, 4, 5, usize::MAX].map(|rank| count.place_behind_rank(rank)), [0, 7, 8, 10, 10, 10]);
    assert_eq!(count.places(&[b, wallet(7), curve, b]), [Some(9), None, Some(1), Some(9)]);
    // Behind an owner that has sold since then the list goes on where it was.
    assert_eq!((count.place_behind(200, &locked), count.place_behind(6, &a), count.place_behind(0, &a)), (3, 9, 10));

}

#[test]
fn nobody_makes_a_wallet_look_like_a_pool() {
    let [curve, empty, other, nothing] = [0, 1, 2, 3].map(|n| address(false, n));
    let (person, given_away) = (wallet(0), wallet(1));
    let owners = [curve, empty, other, nothing, person, given_away];
    let mut rows = tokens(&owners.map(|owner| (owner, 10)));
    rows.extend([
        (curve, row(PUMP, 1, [&CURVE[..], &[0; 41]].concat())),
        // An address can be given to the program without its doing, but then nothing stands in its account.
        (empty, row(PUMP, 1, vec![0; 49])),
        // An account of the program that is no curve.
        (other, row(PUMP, 1, vec![9; 49])),
        (person, row(SYSTEM_PROGRAM_ID, 5, Vec::new())),
        // Whoever has the key can still send away what lies here.
        (given_away, row(PUMP, 1, [&CURVE[..], &[0; 41]].concat())),
    ]);
    let (_dir, db) = store(&rows);
    let count = count_of(&db, 60);
    assert_eq!((count.pools, count.holders(), count.top[0]), (10, 5, 50));

    let kinds = [What::of_account(&rows[6].1), What::Program, What::Program, What::Program, What::Wallet, What::Program];
    assert_eq!(kinds[0].name(), Some("pump.fun"));
    let picture = db.picture_as_it_is();
    let counted: Vec<_> = owners.iter().zip(count.places(&owners)).map(|(owner, place)| (*owner, place)).collect();
    let counted: Vec<_> = counted.iter().map(|(owner, place)| (*owner, place.map(|p| count.owners[p].what))).collect();
    let says = picture.owner_accounts(&counted).unwrap();
    assert_eq!(says.iter().map(|says| says.what).collect::<Vec<_>>(), kinds);
    // The same for those who hold nothing of it.
    let says = picture.owner_accounts(&owners.map(|owner| (owner, None))).unwrap();
    assert_eq!(says.iter().map(|says| says.what).collect::<Vec<_>>(), kinds);
    let accounts: Vec<_> = says.iter().map(|says| (says.program, says.lamports)).collect();
    let pump = (Some(PUMP), Some(1));
    assert_eq!(accounts, [pump, pump, pump, (None, Some(0)), (Some(SYSTEM_PROGRAM_ID), Some(5)), pump]);
    assert_eq!(picture.owner_accounts(&[(DBC_SIGNER, None)]).unwrap()[0].what.name(), Some("Meteora DBC"));
}

#[test]
fn the_accounts_that_own_vaults_begin_with_the_names_of_their_kinds() {
    let kinds = [
        ("pump.fun", "BondingCurve"),
        ("PumpSwap", "Pool"),
        ("Raydium CLMM", "PoolState"),
        ("Meteora DLMM", "LbPair"),
        ("Meteora DAMM v1", "Vault"),
        ("Orca Whirlpool", "Whirlpool"),
        ("Moonshot", "CurveAccount"),
        ("Jupiter Lock", "VestingEscrow"),
        ("Token vesting", "Vesting"),
    ];
    let begins = KNOWN.iter().filter(|known| known.1 != 0).map(|(_, begin, _, name)| (*name, begin.to_be_bytes()));
    let hashed = kinds.map(|(name, kind)| {
        let hash = crate::proof::sha256(format!("account:{kind}").as_bytes());
        (name, *hash.first_chunk().unwrap())
    });
    assert_eq!(begins.collect::<Vec<_>>(), hashed);
}

#[test]
fn pools_and_locks_stand_between_the_ranks_too() {
    let mut accounts: Vec<(Key, u64)> = (0..12).map(|n| (wallet(n), 100 - n as u64)).collect();
    accounts.extend([(DBC_SIGNER, 1_000), (INCINERATOR_ID, 98)]);
    let (_dir, db) = store(&tokens(&accounts));
    let count = count_of(&db, 1_000 + 98 + 1_134);
    assert_eq!((count.complete, count.holders()), (true, 12));
    // 100 to 91, and all.
    assert_eq!(count.top, [955, 1_134, 1_134, 1_134]);
    let ranks: Vec<_> = (0..5).map(|place| count.rank(place)).collect();
    // The incinerator has as much as the third wallet, so the addresses say who comes first.
    let third = if INCINERATOR_ID < wallet(2) { [None, Some(3)] } else { [Some(3), None] };
    assert_eq!(ranks, [None, Some(1), Some(2), third[0], third[1]]);
    for rank in 1..=12 {
        assert_eq!(count.rank(count.place_behind_rank(rank) - 1), Some(rank));
    }
    assert_eq!(count.place_behind_rank(0), 0);
}

#[test]
fn an_entry_that_an_older_version_has_left_behind_counts_for_nothing() {
    let (a, b) = (wallet(0), wallet(1));
    let (_dir, db) = store(&tokens(&[(a, 5), (b, 10)]));
    let left = mint_holder_key(&MINT, 900, &[2; 32]);
    let index = db.cf(CF_MINT_HOLDERS).unwrap();
    db.db.put_cf(&index, left, mint_holder_val(&b, TOKEN_PROGRAM_TAG_SPL)).unwrap();
    let count = count_of(&db, 15);
    assert_eq!((owners(&count), count.complete), (vec![(b, 10, 1), (a, 5, 1)], true));

    // What is missing cannot be found that way. The program that lets accounts have less says so itself.
    assert!(!count_of(&db, 16).complete);
    let facts = |program| MintFacts { program, decimals: 6, supply: 16 };
    let of = |facts| db.picture_as_it_is().count_holders(&MINT, facts, &Most::everything()).unwrap().unwrap();
    assert!(of(facts(TOKEN_2022_PROGRAM_ID)).complete);
    assert!(!of(MintFacts { supply: 14, ..facts(TOKEN_2022_PROGRAM_ID) }).complete);
}

#[test]
fn of_too_many_accounts_only_the_largest_are_counted() {
    let accounts: Vec<(Key, u64)> = (0..45).map(|n| (wallet(n), 100 - n as u64)).collect();
    let supply = accounts.iter().map(|(_, amount)| amount).sum();
    let (_dir, db) = store(&tokens(&accounts));
    let count = count_of(&db, supply);
    assert_eq!((count.complete, count.stopped_at, count.accounts), (false, Some(40), None));
    assert_eq!((count.holders(), count.owners[39].amount, count.top[0]), (40, 61, 955));

    // A look has an end.
    let few = Most { looks: 30, ..Most::everything() };
    let facts = MintFacts { program: SPL_TOKEN_PROGRAM_ID, decimals: 6, supply };
    assert!(db.picture_as_it_is().count_holders(&MINT, facts, &few).unwrap().is_none());
}

#[test]
fn the_places_of_the_vaults_are_in_the_table_of_places() {
    for (program, mint_at, _) in VAULTS {
        let name = format!("{}@{mint_at}", crate::types::encode_pubkey(program));
        assert!(fields::Fields::all().names().contains(&name), "{name}");
    }
}
