//! The hashes of Light: Poseidon over the numbers of BN254, and the leaf of a compressed account.

use super::{mod_add, mont_mul, mont_pow, u256_from_be, u256_ge, u256_store_be, u256_sub_raw, BN_R, U256_ZERO};
use serde::{Deserialize, Serialize};
use std::sync::OnceLock;

type Key = [u8; 32];
type Number = [u64; 4];

/// `-1 / R` modulo 2^64.
const INV: u64 = 0xc2e1f593efffffff;
/// 2^256 modulo R, the one of Montgomery's numbers.
const R1: Number = [0xac96341c4ffffffb, 0x36fc76959f60cd29, 0x666ea36f7879462e, 0x0e0a77c19a07df2f];
/// 2^512 modulo R.
const R2: Number = [0x1bb8e645ae216da7, 0x53fe3ab1e35c59e3, 0x8c49833d53bb8085, 0x0216d0b17f4e44a5];
const R_MINUS_2: Number = [0x43e1f593efffffff, 0x2833e84879b97091, 0xb85045b68181585d, 0x30644e72e131a029];

const FULL_ROUNDS: usize = 8;
/// By the number of inputs, from one on.
const PARTIAL_ROUNDS: [usize; MOST_INPUTS] = [56, 57, 56, 60, 60, 63, 64];
const MOST_INPUTS: usize = 7;
const MOST_WIDTH: usize = MOST_INPUTS + 1;

/// What an account in a tree of Light holds.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Contents {
    pub owner: Key,
    pub lamports: u64,
    pub address: Option<Key>,
    pub data: Option<Data>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Data {
    pub discriminator: [u8; 8],
    pub bytes: Vec<u8>,
    /// Made by the program that owns the account, in whichever way it likes.
    pub hash: Key,
}

/// The numbers that Poseidon adds and multiplies with for one width.
struct Constants {
    rounds: Vec<Number>,
    matrix: Vec<Number>,
}

/// The stream of bits out of which the constants are drawn, so that nobody can have chosen them. The oldest bit is
/// the lowest one.
struct Grain(u128);

impl Grain {
    fn new(width: usize, partial: usize) -> Self {
        let mut bits = (0u128, 0u32);
        let mut put = |value: u128, count: u32| {
            for n in (0..count).rev() {
                bits.0 |= (value >> n & 1) << bits.1;
                bits.1 += 1;
            }
        };
        put(1, 2);
        put(0, 4);
        put(254, 12);
        put(width as u128, 12);
        put(FULL_ROUNDS as u128, 10);
        put(partial as u128, 10);
        put((1 << 30) - 1, 30);
        let mut grain = Self(bits.0);
        for _ in 0..160 {
            grain.next();
        }
        grain
    }

    fn next(&mut self) -> bool {
        let bit = [0, 13, 23, 38, 51, 62].iter().fold(0, |sum, at| sum ^ (self.0 >> at & 1));
        self.0 = self.0 >> 1 | bit << 79;
        bit == 1
    }

    /// 254 bits, of which each came behind a one.
    fn number(&mut self) -> Number {
        let mut number = U256_ZERO;
        for n in (0..254).rev() {
            let bit = loop {
                let (counts, bit) = (self.next(), self.next());
                if counts {
                    break bit;
                }
            };
            number[n / 64] |= u64::from(bit) << (n % 64);
        }
        number
    }
}

impl Constants {
    fn of(width: usize) -> &'static Self {
        static MADE: [OnceLock<Constants>; MOST_INPUTS] = [const { OnceLock::new() }; MOST_INPUTS];
        MADE[width - 2].get_or_init(|| Self::make(width))
    }

    fn make(width: usize) -> Self {
        let partial = PARTIAL_ROUNDS[width - 2];
        let mut grain = Grain::new(width, partial);
        let mut rounds = Vec::new();
        while rounds.len() < (FULL_ROUNDS + partial) * width {
            let number = grain.number();
            if !u256_ge(number, BN_R) {
                rounds.push(inside(number));
            }
        }
        let mut side = || -> Vec<Number> {
            let number = |_| {
                let number = grain.number();
                inside(if u256_ge(number, BN_R) { u256_sub_raw(number, BN_R).0 } else { number })
            };
            (0..width).map(number).collect()
        };
        let (rows, columns) = (side(), side());
        let one_over = |sum| mont_pow(sum, R_MINUS_2, BN_R, INV, R1);
        let matrix = rows
            .iter()
            .flat_map(|row| columns.iter().map(move |column| one_over(mod_add(*row, *column, BN_R))))
            .collect();
        Self { rounds, matrix }
    }
}

/// A number in the form in which it is multiplied.
fn inside(number: Number) -> Number {
    mont_mul(number, R2, BN_R, INV)
}

/// Poseidon as Light and Solana use it, over one to seven numbers of 32 bytes. `None` if one of them is too large.
pub fn poseidon(inputs: &[&Key]) -> Option<Key> {
    let width = inputs.len() + 1;
    let mut state = [U256_ZERO; MOST_WIDTH];
    for (place, input) in state[1..width].iter_mut().zip(inputs) {
        let number = u256_from_be(*input, 0);
        if u256_ge(number, BN_R) {
            return None;
        }
        *place = inside(number);
    }
    let constants = Constants::of(width);
    let last = constants.rounds.len() / width - FULL_ROUNDS / 2;
    for (round, added) in constants.rounds.chunks_exact(width).enumerate() {
        for (number, added) in state.iter_mut().zip(added) {
            *number = mod_add(*number, *added, BN_R);
        }
        let is_full = round < FULL_ROUNDS / 2 || round >= last;
        for number in &mut state[..if is_full { width } else { 1 }] {
            let square = mont_mul(*number, *number, BN_R, INV);
            *number = mont_mul(mont_mul(square, square, BN_R, INV), *number, BN_R, INV);
        }
        let mut next = [U256_ZERO; MOST_WIDTH];
        for (sum, row) in next.iter_mut().zip(constants.matrix.chunks_exact(width)) {
            for (factor, number) in row.iter().zip(&state) {
                *sum = mod_add(*sum, mont_mul(*factor, *number, BN_R, INV), BN_R);
            }
        }
        state = next;
    }
    let mut out = [0; 32];
    u256_store_be(&mut out, 0, mont_mul(state[0], [1, 0, 0, 0], BN_R, INV));
    Some(out)
}

/// The node above two others.
pub fn above(left: &Key, right: &Key) -> Option<Key> {
    poseidon(&[left, right])
}

/// The root of an empty tree of each height, from a single empty leaf on.
pub fn empty(height: usize) -> Key {
    static MADE: OnceLock<Vec<Key>> = OnceLock::new();
    MADE.get_or_init(|| {
        let next = |below: &Key| above(below, below);
        std::iter::successors(Some([0; 32]), next).take(41).collect()
    })[height]
}

/// Keccak-256, as it was before it became SHA-3, of data that is shorter than one block of 136 bytes.
fn keccak256(data: &[u8]) -> Key {
    let mut block = [0u8; 136];
    block[..data.len()].copy_from_slice(data);
    block[data.len()] = 1;
    block[135] |= 0x80;
    let mut state = [0u64; 25];
    for (lane, bytes) in state.iter_mut().zip(block.chunks_exact(8)) {
        *lane = u64::from_le_bytes(bytes.try_into().unwrap());
    }
    keccak_f(&mut state);
    let mut out = [0; 32];
    for (bytes, lane) in out.chunks_exact_mut(8).zip(state) {
        bytes.copy_from_slice(&lane.to_le_bytes());
    }
    out
}

fn keccak_f(state: &mut [u64; 25]) {
    let mut lfsr = 1u16;
    for _ in 0..24 {
        let column = |x: usize| (0..5).fold(0, |sum, y| sum ^ state[x + 5 * y]);
        let columns: [u64; 5] = std::array::from_fn(column);
        for (n, lane) in state.iter_mut().enumerate() {
            *lane ^= columns[(n + 4) % 5] ^ columns[(n + 1) % 5].rotate_left(1);
        }
        let (mut x, mut y, mut lane) = (1, 0, state[1]);
        for t in 1..25u32 {
            (x, y) = (y, (2 * x + 3 * y) % 5);
            let turned = lane.rotate_left(t * (t + 1) / 2 % 64);
            lane = std::mem::replace(&mut state[x + 5 * y], turned);
        }
        for row in state.chunks_exact_mut(5) {
            let old: [u64; 5] = std::array::from_fn(|x| row[x]);
            for x in 0..5 {
                row[x] = old[x] ^ (!old[(x + 1) % 5] & old[(x + 2) % 5]);
            }
        }
        for n in 0..7 {
            if lfsr & 1 == 1 {
                state[0] ^= 1 << ((1u32 << n) - 1);
            }
            lfsr = if lfsr & 0x80 == 0 { lfsr << 1 } else { (lfsr << 1 ^ 0x71) & 0xff };
        }
    }
}

/// An address as a number that Poseidon takes.
fn cut(address: &Key) -> Key {
    let mut hash = keccak256(&[&address[..], &[255]].concat());
    hash[0] = 0;
    hash
}

/// Makes the leaves that an account has at different places of a tree.
pub struct Leaves {
    owner: Key,
    tree: Key,
    rest: Vec<Key>,
    is_batched: bool,
}

impl Leaves {
    /// The trees that are filled in batches write numbers the other way round.
    pub fn new(contents: &Contents, tree: &Key, is_batched: bool) -> Self {
        let mut rest = Vec::with_capacity(4);
        if contents.lamports > 0 {
            let lamports = contents.lamports;
            rest.push(marked(1, if is_batched { lamports.to_be_bytes() } else { lamports.to_le_bytes() }));
        }
        rest.extend(contents.address);
        if let Some(data) = &contents.data {
            rest.push(marked(2, data.discriminator));
            rest.push(data.hash);
        }
        Self { owner: cut(&contents.owner), tree: cut(tree), rest, is_batched }
    }

    pub fn at(&self, index: u32) -> Option<Key> {
        let mut place = [0; 32];
        place[28..].copy_from_slice(&if self.is_batched { index.to_be_bytes() } else { index.to_le_bytes() });
        let mut inputs = vec![&self.owner, &place, &self.tree];
        inputs.extend(&self.rest);
        poseidon(&inputs)
    }
}

/// Eight bytes behind a mark that says what they are.
fn marked(mark: u8, bytes: [u8; 8]) -> Key {
    let mut out = [0; 32];
    out[23] = mark;
    out[24..].copy_from_slice(&bytes);
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::proof::encode_hex;

    #[test]
    fn poseidon_gives_the_known_answers() {
        // Seven ones, from the first alone to all of them: the vectors of light-poseidon.
        let one = marked(0, 1u64.to_be_bytes());
        let known = [
            "29176100eaa962bdc1fe6c654d6a3c130e96a4d1168b33848b897dc502820133",
            "007af346e2d304279e79e0a9f3023f771294a78acb70e73f90afe27cad401e81",
            "02c0066e10a72abd2b33c3b214cb3e81bcb1b6e30961cd23c202b18673bf2543",
            "082c9c370a0d24f4416fbc414a37681f78442d27d86385991c17d6fc0c4b7d71",
            "10389605ae688d4f14db853122c47d66a803c72b41589cb1bf868741b206b9bb",
            "2a73f679328c3eab724aa3e5bdbf50b39035d7729f135b9709890f85c5dc5e76",
            "2276310aa7f3343a284214139d9da959be2a31b2c708a5f81954b265e53a30b8",
        ];
        for (n, known) in known.iter().enumerate() {
            assert_eq!(encode_hex(&poseidon(&vec![&one; n + 1]).unwrap()), *known, "{} inputs", n + 1);
        }
        // The example of Solana's own `poseidon` call.
        let known = "0d54e1938f8a8c1c7deb5e0355f26319207b84fe9ca2ce1b26e735c829821990";
        assert_eq!(encode_hex(&above(&[1; 32], &[2; 32]).unwrap()), known);
        // The empty tree of height 26 has a root that every tree of Light began with.
        assert_eq!(empty(0), [0; 32]);
        assert_eq!(empty(2), above(&empty(1), &empty(1)).unwrap());

        // The modulus itself is no number of the field, one less is.
        let mut modulus = [0; 32];
        u256_store_be(&mut modulus, 0, BN_R);
        assert_eq!(poseidon(&[&modulus]), None);
        modulus[31] -= 1;
        assert!(poseidon(&[&modulus]).is_some());
    }

    #[test]
    fn keccak_gives_the_known_answers() {
        let known = "c5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470";
        assert_eq!(encode_hex(&keccak256(b"")), known);
        let known = "4e03657aea45a94fc7d47ba826c8d667c0d1e6e33a64a036ec44f58fa12d6c45";
        assert_eq!(encode_hex(&keccak256(b"abc")), known);
    }
}
