//! Whether somebody can have a key for an address: only if its 32 bytes are a point of the curve of Ed25519. The
//! addresses that a program signs for are chosen so that they are none.

const LOW: u64 = (1 << 51) - 1;

/// A number modulo p = 2^255 - 19, in five parts of 51 bits. Between two steps a part can have a few bits more.
#[derive(Clone, Copy)]
struct Number([u64; 5]);

const ONE: Number = Number([1, 0, 0, 0, 0]);
/// The d of the curve -x² + y² = 1 + d·x²·y².
const D: Number = Number([
    929_955_233_495_203,
    466_365_720_129_213,
    1_662_059_464_998_953,
    2_033_849_074_728_123,
    1_442_794_654_840_575,
]);

impl Number {
    /// The lower 255 bits. The highest one says which of two points is meant.
    fn of(bytes: &[u8; 32]) -> Self {
        let bits = |at: usize, skip: u32| {
            (u64::from_le_bytes(bytes[at..at + 8].try_into().unwrap()) >> skip) & LOW
        };
        Self([bits(0, 0), bits(6, 3), bits(12, 6), bits(19, 1), bits(24, 12)])
    }

    fn plus(&self, other: &Self) -> Self {
        Self(std::array::from_fn(|i| self.0[i] + other.0[i]))
    }

    /// `other` has no more than 52 bits in a part.
    fn minus(&self, other: &Self) -> Self {
        // Four times p, so that no part falls below zero.
        const ROOM: [u64; 5] = [4 * (LOW - 18), 4 * LOW, 4 * LOW, 4 * LOW, 4 * LOW];
        Self(std::array::from_fn(|i| self.0[i] + ROOM[i] - other.0[i]))
    }

    fn times(&self, other: &Self) -> Self {
        let (a, b) = (&self.0, &other.0);
        let mut wide = [0_u128; 5];
        for i in 0..5 {
            for j in 0..5 {
                // What lies above 2^255 comes back below, 19 times.
                let factor = if i + j < 5 { b[j] } else { 19 * b[j] };
                wide[(i + j) % 5] += u128::from(a[i]) * u128::from(factor);
            }
        }
        let (mut parts, mut carry) = ([0; 5], 0);
        for (part, wide) in parts.iter_mut().zip(wide) {
            let sum = wide + carry;
            *part = sum as u64 & LOW;
            carry = sum >> 51;
        }
        parts[0] += 19 * carry as u64;
        parts[1] += parts[0] >> 51;
        parts[0] &= LOW;
        Self(parts)
    }

    /// Squared so many times.
    fn squared(&self, times: u32) -> Self {
        (0..times).fold(*self, |number, _| number.times(&number))
    }

    /// Whether this is the square of some number: then its power of (p - 1) / 2 is 1, or 0 for 0, and otherwise -1.
    fn is_square(&self) -> bool {
        // The powers of 2^n - 1, for n = 5, 10, 20, 40, 50, 100, 200 and 250.
        let two = self.squared(1);
        let nine = two.squared(2).times(self);
        let n5 = nine.times(&two).squared(1).times(&nine);
        let n10 = n5.squared(5).times(&n5);
        let n20 = n10.squared(10).times(&n10);
        let n40 = n20.squared(20).times(&n20);
        let n50 = n40.squared(10).times(&n10);
        let n100 = n50.squared(50).times(&n50);
        let n200 = n100.squared(100).times(&n100);
        let n250 = n200.squared(50).times(&n50);
        // (p - 1) / 2 = 16 · (2^250 - 1) + 6.
        let power = n250.squared(2).times(self).squared(2).times(&two);
        matches!(power.reduced(), [0 | 1, 0, 0, 0, 0])
    }

    /// The parts of the same number between 0 and p - 1.
    fn reduced(&self) -> [u64; 5] {
        let mut parts = self.0;
        for _ in 0..2 {
            for i in 0..4 {
                parts[i + 1] += parts[i] >> 51;
                parts[i] &= LOW;
            }
            parts[0] += 19 * (parts[4] >> 51);
            parts[4] &= LOW;
        }
        // Now it is below 2^255. If it is not below p, adding 19 goes over 2^255.
        let over = parts.iter().fold(19, |carry, part| (part + carry) >> 51);
        parts[0] += 19 * over;
        for i in 0..4 {
            parts[i + 1] += parts[i] >> 51;
            parts[i] &= LOW;
        }
        parts[4] &= LOW;
        parts
    }
}

/// Whether there is a point with this y: then x² = (y² - 1) / (d·y² + 1) has a solution. The lower part is never
/// zero, and with it instead of its inverse the answer is the same.
pub fn is_on_curve(address: &[u8; 32]) -> bool {
    let y = Number::of(address);
    let square = y.squared(1);
    square.minus(&ONE).times(&square.times(&D).plus(&ONE)).is_square()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::proof::sha256;
    use crate::types::decode_base58_32;

    #[test]
    fn a_key_is_on_the_curve_and_what_a_program_signs_for_is_not() {
        for wallet in [
            "11111111111111111111111111111111",
            "83astBRguLMdt2h5U1Tpdq5tjFoJ6noeGwaY3mDLVcri",
            "PLaT9j1G4fh8iKeeevYCtmSy6yt1ZTdRCmDgjd9QAeE",
            "SNKYX2Lf3g146FMDXri48Cqi9cWi3SStbno74Ndpump",
            "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA",
        ] {
            assert!(is_on_curve(&decode_base58_32(wallet)), "{wallet}");
        }
        for signer in [
            "FhVo3mqL8PW5pH5U2CN4XE33DokiyZnUwuGpH2hmHLuM",
            "HLnpSz9h2S4hiLQ43rnSD9XkcUThA7B8hQMKmDaiTLcC",
            "WLHv2UAZm6z4KyaaELi5pjdbJh6RESMva1Rnn8pJVVh",
            "5Q544fKrFoe6tsEbD7S8EmxGTJYAKtTVhAW5Q5pge4j1",
            "GpMZbSM2GgvTKHJirzeGfMFoaZ8UR2X7F4v8vHTvxFbL",
            "8Powm9KNp8mpiY1mRWXLyu4pNPGL45VcuPLr6kT3gKxA",
        ] {
            assert!(!is_on_curve(&decode_base58_32(signer)), "{signer}");
        }
    }

    #[test]
    fn the_numbers_are_those_of_the_curve() {
        // d = -121665 / 121666.
        let small = |n: u64| Number([n, 0, 0, 0, 0]);
        let sum = D.times(&small(121_666)).plus(&small(121_665));
        assert_eq!(sum.reduced(), [0; 5]);
        assert_eq!(small(0).minus(&ONE).reduced(), [LOW - 19, LOW, LOW, LOW, LOW]);
        assert_eq!(Number([LOW - 18, LOW, LOW, LOW, LOW]).reduced(), [0; 5]);
        assert_eq!(Number([LOW, LOW, LOW, LOW, LOW]).reduced(), [18, 0, 0, 0, 0]);
        // -1 is a square and 2 is none. That is so whenever p leaves 5 when it is divided by 8.
        assert!(small(0).minus(&ONE).is_square() && small(0).is_square() && small(4).is_square());
        assert!(!small(2).is_square());
    }

    #[test]
    fn a_y_of_p_or_more_counts_like_the_rest_of_it() {
        // p + 1 is 1, and with the highest bit it is the same y.
        let mut one = [0xff; 32];
        one[0] = 0xee;
        assert!(is_on_curve(&one));
        one[31] = 0x7f;
        assert!(is_on_curve(&one));
        // 2 is the y of no point, and so is p + 2.
        let mut two = [0; 32];
        two[0] = 2;
        assert!(!is_on_curve(&two));
        one[0] = 0xef;
        assert!(!is_on_curve(&one));
    }

    /// The hashes of hashes. Which of them are points was computed out of the definition with big whole numbers.
    #[test]
    fn thousands_of_addresses_are_told_apart_as_by_the_definition() {
        let (mut address, mut points) = ([0; 32], String::new());
        for _ in 0..4_000 {
            address = sha256(&address);
            points.push(if is_on_curve(&address) { '1' } else { '0' });
        }
        assert_eq!(points[..40], *"0100111000010000010111110000000000100011");
        assert_eq!(sha256(points.as_bytes())[..8], [0xae, 0x5e, 0xc8, 0xae, 0x6a, 0x22, 0x08, 0xc3]);
    }
}
