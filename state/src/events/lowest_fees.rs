//! What a transaction had to pay at least to get into the last blocks.

use std::collections::{HashMap, VecDeque};

/// Solana tells about so many blocks.
const BLOCKS: usize = 150;

type Key = [u8; 32];

#[derive(Debug)]
struct Block {
    slot: u64,
    /// The lowest price per compute unit among all transactions of the block, in micro-lamports.
    lowest: u64,
    /// The lowest one among those that write an account, if that is more.
    of_accounts: HashMap<Key, u64>,
}

#[derive(Debug, Default)]
pub struct LowestFees(parking_lot::RwLock<VecDeque<Block>>);

impl LowestFees {
    /// Takes the price and the written accounts of every transaction of a block, also of those that paid nothing.
    pub(super) fn record_block(&self, slot: u64, fees: &[(u64, Vec<Key>)]) {
        let Some(lowest) = fees.iter().map(|(price, _)| *price).min() else {
            return;
        };
        let mut of_accounts = HashMap::new();
        for (price, accounts) in fees {
            for account in accounts {
                let least = of_accounts.entry(*account).or_insert(*price);
                *least = (*least).min(*price);
            }
        }
        of_accounts.retain(|_, price| *price > lowest);

        let mut blocks = self.0.write();
        if blocks.back().is_some_and(|newest| newest.slot >= slot) {
            return;
        }
        blocks.push_back(Block { slot, lowest, of_accounts });
        if blocks.len() > BLOCKS {
            blocks.pop_front();
        }
    }

    /// The last blocks, the oldest first, each with the lowest price for a transaction that writes all of these
    /// accounts.
    pub fn for_accounts(&self, accounts: &[Key]) -> Vec<(u64, u64)> {
        let blocks = self.0.read();
        let price = |block: &Block| {
            let of_accounts = accounts.iter().filter_map(|account| block.of_accounts.get(account));
            of_accounts.copied().fold(block.lowest, u64::max)
        };
        blocks.iter().map(|block| (block.slot, price(block))).collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_lowest_price_of_a_block_and_of_what_it_writes() {
        let fees = LowestFees::default();
        let (busy, quiet, other) = ([1; 32], [2; 32], [3; 32]);
        fees.record_block(100, &[(900, vec![busy]), (500, vec![busy, quiet]), (0, vec![other])]);
        fees.record_block(102, &[(70, vec![quiet]), (80, vec![busy])]);
        // A block without transactions says nothing, and an older one comes too late.
        fees.record_block(103, &[]);
        fees.record_block(101, &[(1, vec![busy])]);

        assert_eq!(fees.for_accounts(&[]), [(100, 0), (102, 70)]);
        assert_eq!(fees.for_accounts(&[busy]), [(100, 500), (102, 80)]);
        assert_eq!(fees.for_accounts(&[quiet, other]), [(100, 500), (102, 70)]);
        assert_eq!(fees.for_accounts(&[[4; 32]]), [(100, 0), (102, 70)]);
    }

    #[test]
    fn only_the_last_blocks_are_kept() {
        let fees = LowestFees::default();
        for slot in 0..400 {
            fees.record_block(slot, &[(slot, Vec::new())]);
        }
        let told = fees.for_accounts(&[]);
        assert_eq!((told.len(), told[0], told[BLOCKS - 1]), (BLOCKS, (250, 250), (399, 399)));
    }
}
