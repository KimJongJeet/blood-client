//! The sum over all accounts that every validator keeps in its bank (the accounts lattice hash).
//!
//! One account counts with 1024 numbers of 16 bits: the 2048 bytes that BLAKE3 makes of its lamports, data,
//! executable flag, owner and address. The sum of all accounts is taken number by number, modulo 2^16. So a
//! changed account is taken out with its old value and put in with its new one, in any order, and a closed one
//! counts nothing.
//!
//! A snapshot has the sum of its slot in the manifest, and the hash in the name of the file is the hash of that
//! sum. If the stored accounts add up to it, they are the accounts of the bank: none is wrong, none is missing
//! and none is too many.

use crate::exact::Key;
use crate::types::StoredAccount;

const NUMBERS: usize = 1024;
const BYTES: usize = NUMBERS * 2;
/// The sum stands so close to the end of a manifest.
const TAIL: usize = 16 << 10;
/// [`which_add_up`] needs fewer unknowns than it has equations, with some to spare.
pub const MOST_PARTS: usize = 960;

#[derive(Clone, PartialEq, Eq)]
pub struct Lattice(Box<[u16; NUMBERS]>);

impl Default for Lattice {
    fn default() -> Self {
        Self(Box::new([0; NUMBERS]))
    }
}

impl std::fmt::Debug for Lattice {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "Lattice({})", self.name())
    }
}

impl From<[u16; NUMBERS]> for Lattice {
    fn from(numbers: [u16; NUMBERS]) -> Self {
        Self(Box::new(numbers))
    }
}

/// The bytes that one account counts, `None` if there is no such account.
fn bytes_of(key: &Key, lamports: u64, owner: &Key, executable: bool, data: &[u8]) -> Option<[u8; BYTES]> {
    if lamports == 0 {
        return None;
    }
    let mut hasher = blake3::Hasher::new();
    hasher.update(&lamports.to_le_bytes());
    hasher.update(data);
    hasher.update(&[u8::from(executable)]);
    hasher.update(owner);
    hasher.update(key);
    let mut bytes = [0u8; BYTES];
    hasher.finalize_xof().fill(&mut bytes);
    Some(bytes)
}

fn numbers_of(bytes: &[u8]) -> impl Iterator<Item = u16> + '_ {
    bytes.chunks_exact(2).map(|two| u16::from_le_bytes([two[0], two[1]]))
}

impl Lattice {
    /// What one account counts.
    pub fn of(key: &Key, lamports: u64, owner: &Key, executable: bool, data: &[u8]) -> Self {
        let mut out = Self::default();
        out.add_account(key, lamports, owner, executable, data);
        out
    }

    pub fn of_row(key: &Key, row: &StoredAccount) -> Self {
        Self::of(key, row.lamports, &row.owner, row.executable, &row.data)
    }

    pub fn add_account(&mut self, key: &Key, lamports: u64, owner: &Key, executable: bool, data: &[u8]) {
        if let Some(bytes) = bytes_of(key, lamports, owner, executable, data) {
            for (sum, number) in self.0.iter_mut().zip(numbers_of(&bytes)) {
                *sum = sum.wrapping_add(number);
            }
        }
    }

    pub fn sub_account(&mut self, key: &Key, lamports: u64, owner: &Key, executable: bool, data: &[u8]) {
        if let Some(bytes) = bytes_of(key, lamports, owner, executable, data) {
            for (sum, number) in self.0.iter_mut().zip(numbers_of(&bytes)) {
                *sum = sum.wrapping_sub(number);
            }
        }
    }

    pub fn from_bytes(bytes: &[u8]) -> Option<Self> {
        if bytes.len() != BYTES {
            return None;
        }
        let mut out = Self::default();
        out.0.iter_mut().zip(numbers_of(bytes)).for_each(|(a, b)| *a = b);
        Some(out)
    }

    pub fn to_bytes(&self) -> Vec<u8> {
        self.0.iter().flat_map(|number| number.to_le_bytes()).collect()
    }

    pub fn add(&mut self, other: &Self) {
        for (a, b) in self.0.iter_mut().zip(other.0.iter()) {
            *a = a.wrapping_add(*b);
        }
    }

    pub fn sub(&mut self, other: &Self) {
        for (a, b) in self.0.iter_mut().zip(other.0.iter()) {
            *a = a.wrapping_sub(*b);
        }
    }

    /// The hash in the name of a snapshot file whose accounts add up to this.
    pub fn name(&self) -> String {
        bs58::encode(blake3::hash(&self.to_bytes()).as_bytes()).into_string()
    }

    /// The sum in the manifest of the file with `hash` in its name. Whatever the validator has written behind it:
    /// it is the piece near the end that has this hash.
    pub fn in_manifest(manifest: &[u8], hash: &str) -> Option<Self> {
        let wanted: [u8; 32] = bs58::decode(hash).into_vec().ok()?.try_into().ok()?;
        manifest[manifest.len().saturating_sub(TAIL)..]
            .windows(BYTES)
            .rev()
            .find(|piece| *blake3::hash(piece).as_bytes() == wanted)
            .and_then(Self::from_bytes)
    }

    /// The lowest bit of each number.
    fn low_bits(&self) -> [u64; NUMBERS / 64] {
        std::array::from_fn(|i| {
            let part = &self.0[i * 64..(i + 1) * 64];
            part.iter().rev().fold(0, |bits, number| bits << 1 | u64::from(number & 1))
        })
    }
}

/// Which of `parts` add up to `sum`, if there is an answer. There can be only one: the parts look random, and the
/// lowest bits of their numbers alone are 1024 equations for a yes or no per part. That is a system of linear
/// equations modulo 2. Its solution is checked with all the bits.
pub fn which_add_up(sum: &Lattice, parts: &[Lattice]) -> Option<Vec<usize>> {
    type Row = ([u64; NUMBERS / 64], [u64; MOST_PARTS.div_ceil(64)]);
    fn xor(a: &mut Row, b: &Row) {
        a.0.iter_mut().zip(&b.0).for_each(|(a, b)| *a ^= b);
        a.1.iter_mut().zip(&b.1).for_each(|(a, b)| *a ^= b);
    }
    if parts.len() > MOST_PARTS {
        return None;
    }
    let mut solved: Vec<(usize, Row)> = Vec::with_capacity(parts.len());
    let reduce = |solved: &[(usize, Row)], row: &mut Row| {
        for (bit, other) in solved {
            if row.0[bit / 64] >> (bit % 64) & 1 == 1 {
                xor(row, other);
            }
        }
    };
    for (i, part) in parts.iter().enumerate() {
        let mut row: Row = (part.low_bits(), Default::default());
        row.1[i / 64] = 1 << (i % 64);
        reduce(&solved, &mut row);
        let word = row.0.iter().position(|word| *word != 0)?;
        solved.push((word * 64 + row.0[word].trailing_zeros() as usize, row));
    }
    let mut rest: Row = (sum.low_bits(), Default::default());
    reduce(&solved, &mut rest);
    let chosen: Vec<usize> =
        (0..parts.len()).filter(|i| rest.1[i / 64] >> (i % 64) & 1 == 1).collect();
    let mut check = Lattice::default();
    chosen.iter().for_each(|&i| check.add(&parts[i]));
    (check == *sum).then_some(chosen)
}

#[cfg(test)]
mod tests {
    use super::*;
    use base64::Engine;

    /// Accounts of mainnet at slot 487775424: address, lamports, owner, data, and the first and the last 32 of the
    /// 2048 bytes. The sum of all accounts was compared with the manifests of that slot and of a full snapshot.
    const REAL: [(&str, u64, &str, &str, &str, &str); 4] = [
        (
            "1ygRNZpaPd1xk2Cbj4GMGR8Ne2C5UaNmUhZ5zRBayCU",
            767_350,
            "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb",
            "EZFYQ7S3JkzORVRniHlue7d2QQv+tphAr4Zt/qiWaS1Aq8BzXEpd2zToC5p1dN1m+EMKfv4+KME63n+Lb3jmdCXzTAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAgcAAAA=",
            "64696cd4d14e12599fb67d45a4f9b9608f32dcbbc9386cda10aa2fdbb6f29fa0",
            "86f38cf3376b2cdc297bd904c3f4d49e9e985f1b2e22379d3093cd744a501788",
        ),
        (
            "1yhKZNEYjspYSXJEW6eLf6P2PW9vNvpxfBjDdvt6V6U",
            5_898_447,
            "11111111111111111111111111111111",
            "",
            "364bdea4e87e9b1a71b439679a7d9645fa5c0a1c6b2d7b51a27853825ca2044a",
            "e1a4e06ddc47b28d32688eb9b4b5de0adb9c6ad59dc86dbd6a71189c5dba1288",
        ),
        (
            "BBDW5FAKxrdWhBzU2zBvFC8cuiG1mYrtS5H9Gv6X4Y6b",
            329_039_495_452,
            "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA",
            "BpuIV/6rgYT7aH9jRhjANdrEOdwa6ztVmKDwAAAAAAFnT1KyQbhemRnGp3SffAi/cYCGABbI4T2gxStlqPPl1fG9PJxMAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAQEAAAArgwsAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
            "c7acb9bf5e69f388adf3221eb682375c9bdbe036ad9d8006f39019676719497b",
            "b3fc45f56edf7f19e96057d6892a0f732398e10ddb2ad4885fb3c6c1edc97e94",
        ),
        (
            "SysvarC1ock11111111111111111111111111111111",
            1_169_280,
            "Sysvar1111111111111111111111111111111111111",
            "gN8SHQAAAADwwDRrAAAAAGkEAAAAAAAAagQAAAAAAACJ6TRrAAAAAA==",
            "40cc556d4b57dd6ebae44e509d39bb79254ef44c62c1df3511580056aeb1fd46",
            "0cd82ccf70003b771e8f434b830dd5197a73577e505e8c895033835ae47daf58",
        ),
    ];

    fn key(name: &str) -> Key {
        bs58::decode(name).into_vec().unwrap().try_into().unwrap()
    }

    fn hex(bytes: &[u8]) -> String {
        bytes.iter().map(|b| format!("{b:02x}")).collect()
    }

    fn some_part(n: u16) -> Lattice {
        let key: Key = std::array::from_fn(|i| if i < 2 { n.to_le_bytes()[i] } else { 7 });
        Lattice::of(&key, 1, &[9; 32], false, b"")
    }
    #[test]
    fn real_accounts_count_what_the_bank_counts() {
        for (address, lamports, owner, data, first, last) in REAL {
            let data = base64::engine::general_purpose::STANDARD.decode(data).unwrap();
            let bytes = Lattice::of(&key(address), lamports, &key(owner), false, &data).to_bytes();
            assert_eq!((hex(&bytes[..32]).as_str(), hex(&bytes[2016..]).as_str()), (first, last), "{address}");
            // Without lamports there is no account.
            let none = Lattice::of(&key(address), 0, &key(owner), false, &data);
            assert_eq!(none, Lattice::default());
        }
    }

    #[test]
    fn a_changed_account_is_taken_out_and_put_in_again_in_any_order() {
        let [a, b, c] = [some_part(1), some_part(2), some_part(3)];
        let mut sum = Lattice::default();
        [&a, &b, &c].map(|part| sum.add(part));
        sum.sub(&a);
        let mut other = c.clone();
        other.add(&b);
        assert_eq!(sum, other);
        other.add_account(&[4; 32], 7, &[9; 32], true, b"data");
        assert_ne!(sum, other);
        other.sub_account(&[4; 32], 7, &[9; 32], true, b"data");
        assert_eq!(sum, other);
        assert_eq!(Lattice::from_bytes(&sum.to_bytes()), Some(sum));
        assert_eq!(Lattice::from_bytes(&[0; 2047]), None);
    }

    #[test]
    fn the_sum_is_found_in_a_manifest_by_the_hash_in_the_name_of_the_file() {
        let sum = some_part(5);
        for behind in [0, 1, 33, 700] {
            let mut manifest = vec![3u8; 20_000];
            manifest.extend(sum.to_bytes());
            manifest.extend(vec![1u8; behind]);
            assert_eq!(Lattice::in_manifest(&manifest, &sum.name()), Some(sum.clone()));
            assert_eq!(Lattice::in_manifest(&manifest, &some_part(6).name()), None);
        }
        assert_eq!(Lattice::in_manifest(&[1, 2, 3], &sum.name()), None);
        assert_eq!(Lattice::in_manifest(&sum.to_bytes(), "no hash"), None);
    }

    #[test]
    fn the_accounts_that_make_a_difference_are_found() {
        let parts: Vec<Lattice> = (0..700).map(some_part).collect();
        let wanted: Vec<usize> = (0..700).filter(|i| i % 3 == 1 || i % 71 == 0).collect();
        let mut sum = Lattice::default();
        wanted.iter().for_each(|&i| sum.add(&parts[i]));
        assert_eq!(which_add_up(&sum, &parts), Some(wanted));
        assert_eq!(which_add_up(&Lattice::default(), &parts), Some(vec![]));
        // Something else is wrong too.
        sum.add(&some_part(900));
        assert_eq!(which_add_up(&sum, &parts), None);
        assert_eq!(which_add_up(&Lattice::default(), &[]), Some(vec![]));
        assert_eq!(which_add_up(&some_part(1), &[]), None);
    }
}
