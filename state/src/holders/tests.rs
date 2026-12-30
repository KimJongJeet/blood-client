use super::*;
use crate::exact_tests::layer;
use base64::engine::general_purpose::STANDARD;
use base64::Engine;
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

/// A mint without anything special.
fn plain(supply: u64) -> MintFacts {
    MintFacts::of(&row(SPL_TOKEN_PROGRAM_ID, 1, vec![0; 82]), 6, supply)
}

fn count_with(db: &StateDb, facts: MintFacts) -> Count {
    db.picture_as_it_is().count_holders(&MINT, facts, &Most::everything()).unwrap().unwrap()
}

fn count_of(db: &StateDb, supply: u64) -> Count {
    count_with(db, plain(supply))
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

/// Three contracts of locks as they are on mainnet: the program, the data without the zeros at the end, and its length.
const CONTRACTS: [(Key, &str, usize); 3] = [
    // 12HmowcNbEwnc37UfZMYB5dahjZ4aeBR3DQ7cLscAFgG: every two weeks a part, and the sender can cancel it.
    (
        STREAMFLOW,
        "BAAAAAAAAAAEB2ltagAAAAAAAAAAAAAAAAAAAAAAAAAAB0tNbAAAAAAAAAAAAAAAADsACGoV0BmbTneXRp/FzflLNeK64WWsIxnX5i5LU1qrR1\
        IS63XqL2Mx9dGQSoR/r6NA2bXmx/HUZ3XfFGVWkKBb8KbAs5wyfIPiV6r8sqnzptIFWjJGAadQ3wEViCgWkU6nMaJht1y7EkUL1jqOSHgQ+Q/C\
        B3aZ6aGYWyk7Gm2kEKqhqwFV0wUswbRfgdcd5k3i/pNneq3ViZSeOpfhrKOFJhKgFevRyJq1gebmTfp1GJmc+PyAuwssTZWWBGn+jUHl5R1mQ0\
        ba9Ai8PKVNKf8XMsMfSRvbApBNvbh6jHDCLXzX82MHtLfIGgeAL4dGCeE7SuWdeljjwAZ0DYpY1wQA4IHSzawAAAAAAAAAAAAAXI9CPjsACGoV\
        0BmbTneXRp/FzflLNeK64WWsIxnX5i5LU1qrR1IS63XqL2Mx9dGQSoR/r6NA2bXmx/HUZ3XfFGVWkKAAAAAAAAAAAAAAAAAAAAAAAAAAAAdpbW\
        oAAAAAAACKXXhFYwEAdRIAAAAAAHdiwHkOqg0AB2ltagAAAAAAAAAAAAAAAAEAAAAAAUoAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA\
        AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAdRIAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA\
        AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA\
        AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAaIkJAYCy5g4A",
        1_104,
    ),
    // 13ETWrVsQWQMKnZJA3EgMdHdwXZKGJW3LpBGhJ3bryoT: some at the start, then 24 parts. Nobody can cancel it.
    (
        JUPITER_LOCK,
        "9He3BEl0h8PHpPrqUncUeB6FP4WLbZCQ9Tx9bDz0nnWozgkfJgs/8dkRuVkyBiM307IYnJVM2t5UjdwjI5PPI+2xn1s6J1PbDX+ePX2H6+uP7w\
        wqkwDQ6kGhTlmE99CL6bRb/ph9ATSNeXLGjYFQ9emNcr98DqdJJIbqxuzBYrJH8C/viqWg+f8AAAAAAAAAALWjagAAAAAAjScAAAAAAFUVfgVR\
        HgAAcSx1wIYCAAAYAAAAAAAAAAAAAAAAAAAAABnJaAAA",
        296,
    ),
    // ADofYDfy11veDTM5YDpxsdZ2YPQHam76gwwNz8Lm5ep: three parts, a year between them.
    (
        TOKEN_VESTING,
        "ZJVCil/IgPEkKNL50ayF77Lkw+wvBVy7wGVUP8Q8/VUW7QZHr+Y3+sv3Iq5N+CyoxSFr8wfz1z8bX3ngtm63DB+CsZtcAtyFAGC3mGyIAAD3M4\
        toAAAAADNxMW4AAAAAAwAAALO4bWoAAAAAITPsTmwAAAAAITNxMW4AAAAAIgAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD/",
        324,
    ),
];

/// One of [`CONTRACTS`] with something else at some places.
fn contract(program: Key, changes: &[(usize, &[u8])]) -> StoredAccount {
    let (_, code, length) = CONTRACTS.iter().find(|(of, ..)| *of == program).unwrap();
    let mut data = STANDARD.decode(code).unwrap();
    data.resize(*length, 0);
    for (at, bytes) in changes {
        data[*at..at + bytes.len()].copy_from_slice(bytes);
    }
    row(program, 1, data)
}

#[test]
fn the_contract_of_a_lock_says_when_its_coins_become_free() {
    let says = |program: Key, changes: &[(usize, u64)], flags: &[(usize, u8)]| {
        let numbers: Vec<_> = changes.iter().map(|(at, number)| (*at, number.to_le_bytes())).collect();
        let mut changes: Vec<(usize, &[u8])> = numbers.iter().map(|(at, bytes)| (*at, &bytes[..])).collect();
        changes.extend(flags.iter().map(|(at, flag)| (*at, std::slice::from_ref(flag))));
        let terms = Terms::of(&[7; 32], &contract(program, &changes)).unwrap();
        assert_eq!(terms.contract, [7; 32]);
        (terms.from, terms.until, terms.cancelable)
    };
    let (yes, no) = (Some(true), Some(false));

    let (begin, first, end) = (1_785_555_207, Some(1_786_764_807), Some(1_817_004_807));
    let stream = |changes: &[(usize, u64)], flags: &[(usize, u8)]| says(STREAMFLOW, changes, flags);
    assert_eq!(stream(&[], &[]), (first, end, yes));
    // Something comes at the cliff already, or everything.
    assert_eq!(stream(&[(449, 5)], &[]), (Some(begin), end, yes));
    assert_eq!(stream(&[(441, 1_817_004_807), (449, 5)], &[]), (end, end, yes));
    assert_eq!(stream(&[], &[(457, 0)]), (first, end, no));
    // The recipient can cancel it, or the sender can change the rate.
    assert_eq!(stream(&[], &[(457, 0), (458, 1)]), (first, end, yes));
    assert_eq!(stream(&[], &[(457, 0), (540, 1)]), (first, end, yes));
    assert_eq!(stream(&[(25, 1_800_000_000)], &[]), (Some(1_800_000_000), Some(1_800_000_000), yes));
    // A break, and an end in half a million years: that is what those have who free the coins by the rate.
    assert_eq!(stream(&[(672, 1_800_000_000)], &[]), (None, None, yes));
    assert_eq!(stream(&[(680, 60)], &[]), (None, None, yes));
    assert_eq!(stream(&[(33, 16_501_759_493_023)], &[]), (None, None, yes));

    let (begin, end) = (1_789_113_600, Some(1_851_321_600));
    let jupiter = |changes: &[(usize, u64)], flags: &[(usize, u8)]| says(JUPITER_LOCK, changes, flags);
    assert_eq!(jupiter(&[], &[]), (Some(begin), end, no));
    assert_eq!(jupiter(&[(160, 0)], &[]), (Some(begin + 2_592_000), end, no));
    assert_eq!(jupiter(&[(168, 0)], &[]), (Some(begin), Some(begin), no));
    assert_eq!(jupiter(&[(176, u64::MAX)], &[(138, 3)]), (None, None, yes));
    assert_eq!(jupiter(&[(200, 1_800_000_000)], &[]), (Some(1_800_000_000), Some(1_800_000_000), no));

    let end = Some(1_848_734_003);
    assert_eq!(says(TOKEN_VESTING, &[], &[]), (Some(1_785_575_603), end, None));
    assert_eq!(says(TOKEN_VESTING, &[], &[(96, 0)]), (end, end, None));

    let mut short = contract(STREAMFLOW, &[]);
    short.data.truncate(600);
    assert_eq!(Terms::of(&[7; 32], &short), None);
    assert_eq!(Terms::of(&[7; 32], &row(OUR_AMM, 1, vec![1; 1_104])), None);
}

#[test]
fn a_count_has_what_the_contracts_of_its_locks_say() {
    let [stream, vault, lock, other, vesting] = [0, 1, 2, 3, 4].map(|n| address(false, n));
    let mut rows = tokens(&[(lock, 30), (other, 20), (vesting, 10), (wallet(0), 5)]);
    rows.extend([
        (vault, token(&vault, 40)),
        (stream, contract(STREAMFLOW, &[(177, &MINT), (209, &vault)])),
        (lock, contract(JUPITER_LOCK, &[(40, &MINT)])),
        // Somebody has sent the coins to a lock of another coin.
        (other, contract(JUPITER_LOCK, &[])),
        (vesting, contract(TOKEN_VESTING, &[(40, &MINT)])),
    ]);
    let (_dir, db) = store(&rows);
    let count = count_of(&db, 105);
    assert_eq!((count.locked, count.holders(), count.complete), (100, 1, true));
    let says = |owner: &Key| count.terms.get(owner).map(|terms| (terms.contract, terms.until));
    assert_eq!([vault, lock, vesting].map(|owner| says(&owner)), [
        Some((stream, Some(1_817_004_807))),
        Some((lock, Some(1_851_321_600))),
        Some((vesting, Some(1_848_734_003))),
    ]);
    assert_eq!((says(&other), says(&stream), count.terms.len()), (None, None, 3));
}

#[test]
fn of_too_many_owners_without_a_key_only_the_accounts_of_the_largest_are_read() {
    let curves: Vec<(Key, u64)> = (0..8).map(|n| (address(false, n), 80 - n as u64)).collect();
    let mut rows = tokens(&curves);
    rows.extend(curves.iter().map(|(owner, _)| (*owner, row(PUMP, 1, CURVE.to_vec()))));
    let (_dir, db) = store(&rows);
    let count = count_of(&db, 612);
    let named = count.owners.iter().take_while(|holder| holder.what.name() == Some("pump.fun")).count();
    assert_eq!((named, count.holders(), count.pools, count.complete), (MOST_ASKED, 2, 465, true));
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
        ("pump.fun fees", "BuybackVault"),
    ];
    // How Magna calls them is not known.
    let named = KNOWN.iter().filter(|(_, begin, _, name)| *begin != 0 && *name != "Magna");
    let hashed = kinds.map(|(name, kind)| {
        let hash = crate::proof::sha256(format!("account:{kind}").as_bytes());
        (name, *hash.first_chunk().unwrap())
    });
    assert_eq!(named.map(|(_, begin, _, name)| (*name, begin.to_be_bytes())).collect::<Vec<_>>(), hashed);
}

#[test]
fn whoever_gets_the_fees_of_pump_fun_is_a_holder_with_a_name() {
    let vault = address(false, 0);
    let wallet_of_theirs = decode_base58_32("62qc2CNXwrYqQScmEdiZFFAnJR262PxWEuNQtxfafNgV");
    let fees = decode_base58_32("pfeeUxB6jkeY1Hxd7CsFCAjcbHA9rWtchMGdZ6VojVZ");
    let mut rows = tokens(&[(vault, 9), (wallet_of_theirs, 8), (wallet(0), 7)]);
    rows.push((vault, row(fees, 1, 0x99a64790b3bd89fb_u64.to_be_bytes().to_vec())));
    let (_dir, db) = store(&rows);
    let count = count_of(&db, 24);
    let names: Vec<_> = count.owners.iter().map(|holder| (holder.what.kind(), holder.what.name())).collect();
    let theirs = (Kind::Program, Some("pump.fun fees"));
    assert_eq!(names, [theirs, theirs, (Kind::Wallet, None)]);
    assert_eq!((count.holders(), count.top[0], count.rank(0)), (3, 24, Some(1)));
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

    // What is not there cannot be found that way.
    let count = count_of(&db, 16);
    assert_eq!((count.complete, count.missing, count.withheld), (false, 1, 0));
    let count = count_of(&db, 14);
    assert_eq!((count.complete, count.missing), (false, 0));
}

#[test]
fn fees_that_nobody_has_collected_yet_are_not_missing() {
    let extended = |mut account: StoredAccount, mark: u8, kind: u16, value: &[u8]| {
        account.owner = TOKEN_2022_PROGRAM_ID;
        account.data.resize(165, 0);
        account.data.push(mark);
        account.data.extend(kind.to_le_bytes());
        account.data.extend((value.len() as u16).to_le_bytes());
        account.data.extend(value);
        account
    };
    let mut config = [0; 108];
    config[64] = 6;
    let mint = extended(row(TOKEN_2022_PROGRAM_ID, 1, vec![0; 82]), 1, 1, &config);
    let with_fee = |owner: &Key, amount: u64, fee: u64| extended(token(owner, amount), 2, 2, &fee.to_le_bytes());
    let (a, b, c) = (wallet(0), wallet(1), wallet(2));
    let rows = [([1; 32], with_fee(&a, 10, 1)), ([2; 32], with_fee(&b, 5, 2)), ([3; 32], with_fee(&c, 0, 4))];
    let (_dir, db) = store(&rows);
    let of = |supply: u64| {
        let count = count_with(&db, MintFacts::of(&mint, 6, supply));
        assert_eq!((owners(&count), count.top[0]), (vec![(a, 10, 1), (b, 5, 1)], 15));
        (count.complete, count.withheld, count.missing)
    };
    assert_eq!(of(28), (true, 13, 0));
    assert_eq!(of(30), (false, 13, 2));
    // If the rest is in the mint, nobody looks into the accounts.
    assert_eq!(of(21), (true, 6, 0));
    // Without the time to look into them there is still a list.
    let no_time = Most { until: Some(Instant::now()), ..Most::everything() };
    let count = db.picture_as_it_is().count_holders(&MINT, MintFacts::of(&mint, 6, 28), &no_time).unwrap().unwrap();
    assert_eq!((owners(&count).len(), count.complete, count.withheld, count.missing), (2, false, 6, 7));

    // An index that does not have all empty accounts cannot say where the rest is.
    db.apply_layer(layer(100, 200, &[([3; 32], row(SYSTEM_PROGRAM_ID, 0, Vec::new()))]), false).unwrap();
    db.forget_empty_holders_for_tests();
    assert_eq!(of(28), (false, 9, 4));

    // A coin without fees has no excuse, also not one of this program.
    let of_theirs = |account: StoredAccount| StoredAccount { owner: TOKEN_2022_PROGRAM_ID, ..account };
    let (_dir, db) = store(&[([1; 32], of_theirs(token(&a, 10)))]);
    let count = count_with(&db, MintFacts::of(&row(TOKEN_2022_PROGRAM_ID, 1, vec![0; 82]), 6, 12));
    assert_eq!((count.complete, count.withheld, count.missing), (false, 0, 2));
}

#[test]
fn of_too_many_accounts_only_the_largest_are_counted() {
    let accounts: Vec<(Key, u64)> = (0..45).map(|n| (wallet(n), 100 - n as u64)).collect();
    let supply = accounts.iter().map(|(_, amount)| amount).sum();
    let (_dir, db) = store(&tokens(&accounts));
    let count = count_of(&db, supply);
    assert_eq!((count.complete, count.stopped_at, count.accounts), (false, Some(40), None));
    // The last five have 60 to 56.
    assert_eq!(count.missing, 290);
    assert_eq!((count.holders(), count.owners[39].amount, count.top[0]), (40, 61, 955));

    // A look has an end.
    let few = Most { looks: 30, ..Most::everything() };
    assert!(db.picture_as_it_is().count_holders(&MINT, plain(supply), &few).unwrap().is_none());
}

#[test]
fn the_places_of_the_vaults_are_in_the_table_of_places() {
    for (program, mint_at, _) in VAULTS {
        let name = format!("{}@{mint_at}", crate::types::encode_pubkey(program));
        assert!(fields::Fields::all().names().contains(&name), "{name}");
    }
}
