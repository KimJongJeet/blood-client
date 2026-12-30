//! Finds leaves, and their way up to the root, in the accounts of Light's trees.
//!
//! A tree of the first kind takes each leaf at once. Its account has the root, the upper levels as a whole, and of the
//! last 1,400 changes every node that they changed on their way up. That is enough for the way of a leaf that came with
//! one of them. A tree of the second kind is filled in batches: its account has nothing but roots, so nobody can read a
//! way out of it. But a new leaf stands in the account of its queue first, and there Light itself takes the place as
//! proof.

use super::hash::{above, empty};
use super::{
    extract_onchain_tree_root, light_v1_changelog_entry_size, read_u64_le, ParsedLightTreeHeader,
    ACCOUNT_COMPRESSION_PROGRAM_ID, LIGHT_V1_DYN_DATA_OFFSET,
};

type Key = [u8; 32];

/// Discriminator of the queue in front of a tree that is filled in batches.
pub const QUEUE: [u8; 8] = *b"queueacc";

/// A tree that takes each leaf at once.
pub struct Tree<'a> {
    pub root: Key,
    /// How many changes there were.
    pub seq: u64,
    /// The place of the next leaf.
    next: u64,
    height: usize,
    /// The nodes of the upper levels, those right under the root first.
    upper: &'a [u8],
    upper_levels: usize,
    /// The last changes, in a ring.
    ring: &'a [u8],
    entry: usize,
    newest: usize,
    count: usize,
}

/// A new leaf, or one that was emptied, with the nodes on its way up as they were then.
#[derive(Clone, Copy)]
pub struct Change<'a> {
    pub seq: u64,
    pub leaf: u32,
    nodes: &'a [u8],
}

impl Change<'_> {
    fn node(&self, level: usize) -> Option<Key> {
        let node = self.nodes.get(level * 33..level * 33 + 33)?;
        (node[0] == 1).then(|| node[1..].try_into().unwrap())
    }

    /// The hash that stands in the leaf since then, all zeros in an empty one.
    pub fn hash(&self) -> Option<Key> {
        self.node(0)
    }
}

impl<'a> Tree<'a> {
    pub fn of(owner: &Key, data: &'a [u8]) -> Option<Self> {
        // A place in a tree has 32 bits.
        let is_one = |head: &ParsedLightTreeHeader| head.kind == "state_v1" && head.height <= 32;
        let head = extract_onchain_tree_root(owner, data).ok().filter(is_one)?;
        let height = head.height as usize;
        let number = |at| usize::try_from(read_u64_le(data, at)?).ok();
        // The sizes of the lists are within the account, or there would be no head.
        let (size, count, newest) = (number(304)?, number(312)?, number(328)?);
        if newest >= size {
            return None;
        }
        let entry = light_v1_changelog_entry_size(height)?;
        let ring_at = LIGHT_V1_DYN_DATA_OFFSET + height * 32;
        let ring = data.get(ring_at..ring_at + size * entry)?;
        let upper_levels = head.canopy_depth? as usize;
        let upper_at = ring_at + ring.len() + number(336)? * 32;
        let upper = data.get(upper_at..upper_at + ((2 << upper_levels) - 2) * 32)?;
        Some(Self {
            root: head.onchain_root,
            seq: head.seq,
            next: head.leaf_count,
            height,
            upper,
            upper_levels,
            ring,
            entry,
            newest,
            count,
        })
    }

    /// The last changes, the newest first.
    pub fn changes(&self) -> impl Iterator<Item = Change<'a>> + '_ {
        let size = self.ring.len() / self.entry;
        (0..self.count).map_while(move |back| {
            let at = (self.newest + size - back) % size * self.entry;
            let (nodes, leaf) = self.ring[at..at + self.entry].split_last_chunk()?;
            let (seq, leaf) = (self.seq.checked_sub(back as u64)?, u64::from_le_bytes(*leaf));
            Some(Change { seq, leaf: leaf.try_into().ok()?, nodes })
        })
    }

    /// The nodes beside the way from a leaf to the root. If one is unknown, its level is the error: `kept` is asked for
    /// the nodes that no change in the account went through.
    pub fn way(&self, leaf: u32, kept: impl Fn(usize, u32) -> Option<Key>) -> Result<Vec<Key>, usize> {
        let mut beside = vec![None; self.height];
        for change in self.changes().filter(|change| change.leaf != leaf) {
            // Two ways meet at the highest bit in which the places differ, and right below that one is beside the other.
            let level = (change.leaf ^ leaf).ilog2() as usize;
            if beside.get(level) == Some(&None) {
                beside[level] = change.node(level);
            }
        }
        let last = self.next.saturating_sub(1);
        let node = |(level, node): (usize, Option<Key>)| {
            let place = leaf >> level ^ 1;
            // Right of the last leaf everything is empty.
            let is_empty = u64::from(place) > last >> level;
            let node = node.or_else(|| is_empty.then(|| empty(level)));
            node.or_else(|| self.upper(level, place)).or_else(|| kept(level, place)).ok_or(level)
        };
        beside.into_iter().enumerate().map(node).collect()
    }

    fn upper(&self, level: usize, place: u32) -> Option<Key> {
        let below_root = self.height - level;
        if below_root > self.upper_levels {
            return None;
        }
        let at = ((1 << below_root) - 2 + place as usize) * 32;
        self.upper.get(at..at + 32)?.try_into().ok()
    }

    /// The nodes that the changes after `seq` left behind below the upper levels: level, place, and the newest hash.
    pub fn nodes_since(&self, seq: u64) -> std::collections::BTreeMap<(u8, u32), Key> {
        let mut nodes = std::collections::BTreeMap::new();
        for change in self.changes().take_while(|change| change.seq > seq) {
            for level in 0..self.height - self.upper_levels {
                if let Some(hash) = change.node(level) {
                    nodes.entry((level as u8, change.leaf >> level)).or_insert(hash);
                }
            }
        }
        nodes
    }
}

/// The root that a leaf leads to.
pub fn climb(hash: &Key, leaf: u32, way: &[Key]) -> Option<Key> {
    way.iter().enumerate().try_fold(*hash, |node, (level, beside)| match leaf >> level & 1 {
        0 => above(&node, beside),
        _ => above(beside, &node),
    })
}

/// The queue in front of a tree that is filled in batches. A leaf stands in it until its batch is written over, long
/// after the tree has taken it in.
pub struct Queue<'a> {
    pub tree: Key,
    batches: [Batch<'a>; 2],
}

struct Batch<'a> {
    /// The place of its first leaf in the tree.
    first: u32,
    leaves: &'a [u8],
    /// Where they begin in the account.
    at: usize,
}

impl<'a> Queue<'a> {
    const TREE: usize = 160;
    /// What is said about each batch.
    const HEADS: [usize; 2] = [304, 400];
    const FIRST: usize = 56;
    /// The lists of leaves, one behind the other: how many there are, how many fit, and they themselves.
    const LISTS: usize = 552;

    pub fn of(owner: &Key, data: &'a [u8]) -> Option<Self> {
        if *owner != ACCOUNT_COMPRESSION_PROGRAM_ID || !data.starts_with(&QUEUE) {
            return None;
        }
        let number = |at| usize::try_from(read_u64_le(data, at)?).ok();
        let batch = |head: usize, list: usize| {
            let (count, fits, at) = (number(list)?, number(list + 8)?, list + 16);
            let leaves = data.get(at..)?.get(..fits.checked_mul(32)?)?.get(..count.checked_mul(32)?)?;
            let first = u32::try_from(number(head + Self::FIRST)?).ok()?;
            Some((Batch { first, leaves, at }, at + fits * 32))
        };
        let (one, end) = batch(Self::HEADS[0], Self::LISTS)?;
        let (other, _) = batch(Self::HEADS[1], end)?;
        Some(Self { tree: data[Self::TREE..Self::TREE + 32].try_into().unwrap(), batches: [one, other] })
    }

    /// The leaves, the newest first.
    pub fn leaves(&self) -> impl Iterator<Item = (u32, Key)> + '_ {
        let mut batches: Vec<&Batch> = self.batches.iter().collect();
        batches.sort_by_key(|batch| std::cmp::Reverse(batch.first));
        batches.into_iter().flat_map(|batch| {
            let leaves = batch.leaves.chunks_exact(32).enumerate().rev();
            leaves.map(|(n, hash)| (batch.first + n as u32, hash.try_into().unwrap()))
        })
    }

    /// What stands in a leaf, and the byte of the account at which it does.
    pub fn leaf(&self, leaf: u32) -> Option<(Key, usize)> {
        self.batches.iter().find_map(|batch| {
            let at = leaf.checked_sub(batch.first)? as usize * 32;
            Some((batch.leaves.get(at..at + 32)?.try_into().ok()?, batch.at + at))
        })
    }
}

#[cfg(test)]
mod tests {
    use super::super::sample::{self, Grown};
    use super::*;
    use crate::types::encode_pubkey;

    /// Any number that Poseidon takes.
    fn hash(n: u32) -> Key {
        above(&[1; 32], &{
            let mut number = [0; 32];
            number[28..].copy_from_slice(&n.to_be_bytes());
            number
        })
        .unwrap()
    }

    #[test]
    fn finds_the_ways_to_the_root_of_a_real_tree() {
        let ((_, account), older) = (sample::tree(), sample::older_nodes());
        let tree = Tree::of(&account.owner, &account.data).unwrap();
        assert_eq!(encode_pubkey(&tree.root), "HQLkbwwPRpxa4PEQPKof15awKyVEaNCssCPTnBUaGPF");
        let changes: Vec<Change> = tree.changes().collect();
        assert_eq!(changes.len(), 14);
        assert_eq!((changes[0].seq, changes[0].leaf, changes[0].hash()), (60_405_200, 60_124_246, Some([0; 32])));
        let transfer = &changes[12..];
        assert_eq!([transfer[1].leaf, transfer[0].leaf], [60_124_244, 60_124_245]);
        assert_eq!([transfer[1].seq, transfer[0].seq], [60_405_187, 60_405_188]);
        for change in transfer {
            let kept = |level, place| older.get(&(level, place)).copied();
            let way = tree.way(change.leaf, kept).unwrap();
            assert_eq!(way.len(), 26);
            assert_eq!(climb(&change.hash().unwrap(), change.leaf, &way), Some(tree.root));
            // Not for another account, not for another place, and not with another node.
            assert_ne!(climb(&hash(1), change.leaf, &way), Some(tree.root));
            assert_ne!(climb(&change.hash().unwrap(), change.leaf ^ 4, &way), Some(tree.root));
            for level in 0..way.len() {
                let mut other = way.clone();
                other[level] = hash(2);
                assert_ne!(climb(&change.hash().unwrap(), change.leaf, &other), Some(tree.root), "{level}");
            }
            // The lowest node that only older changes have is missed.
            assert_eq!(tree.way(change.leaf, |_, _| None), Err(2));
        }
    }

    #[test]
    fn a_way_is_right_after_every_change() {
        let mut grown = Grown::new();
        let mut leaves: Vec<Key> = Vec::new();
        // New leaves, and now and then an older one that is emptied. More changes than the account remembers.
        for n in 0..24 {
            let leaf = if n % 4 == 3 { n / 2 } else { leaves.len() as u32 };
            let new = if n % 4 == 3 { [0; 32] } else { hash(n) };
            grown.put(leaf, new);
            leaves.resize(leaves.len().max(leaf as usize + 1), [0; 32]);
            leaves[leaf as usize] = new;
        }
        let (whole, short) = (grown.account(9, 64), grown.account(9, 5));
        let tree = Tree::of(&whole.owner, &whole.data).unwrap();
        assert_eq!((tree.root, tree.changes().count()), (grown.root, 24));
        for (leaf, hash) in leaves.iter().enumerate() {
            let way = tree.way(leaf as u32, |_, _| None).unwrap();
            assert_eq!(climb(hash, leaf as u32, &way), Some(grown.root), "leaf {leaf}");
        }

        // Of the short memory the last five changes are left. With the nodes of the changes before them the ways are
        // whole again.
        let forgets = Tree::of(&short.owner, &short.data).unwrap();
        assert_eq!(forgets.changes().map(|change| change.seq).collect::<Vec<_>>(), [24, 23, 22, 21, 20]);
        let nodes = tree.nodes_since(0);
        let kept = |level: usize, place| nodes.get(&(level as u8, place)).copied();
        for (leaf, hash) in leaves.iter().enumerate() {
            let way = forgets.way(leaf as u32, kept).unwrap();
            assert_eq!(climb(hash, leaf as u32, &way), Some(grown.root), "leaf {leaf}");
        }
        assert!((0..leaves.len()).any(|leaf| forgets.way(leaf as u32, |_, _| None).is_err()));
        // Only what changed since, with the newest value of each node.
        let (few, last) = (tree.nodes_since(23), tree.changes().next().unwrap());
        assert_eq!(few.len(), 5);
        assert!(few.iter().all(|((level, place), node)| {
            *place == last.leaf >> level && nodes[&(*level, *place)] == *node
        }));
        assert!(tree.nodes_since(24).is_empty());
    }

    #[test]
    fn finds_leaves_in_a_queue() {
        let (_, account) = sample::queue();
        let queue = Queue::of(&account.owner, &account.data).unwrap();
        assert_eq!(encode_pubkey(&queue.tree), "bmt5yU97jC88YXTuSukYHa8Z5Bi2ZDUtmzfkDTA2mG2");
        let leaves: Vec<(u32, Key)> = queue.leaves().collect();
        assert_eq!(leaves.iter().map(|(leaf, _)| *leaf).take(12).collect::<Vec<_>>(), (961_448..961_460).rev().collect::<Vec<_>>());
        assert_eq!((leaves.len(), leaves[12].0), (24, 961_443));
        for (leaf, hash) in &leaves {
            let (stands, at) = queue.leaf(*leaf).unwrap();
            assert_eq!((stands, &account.data[at..at + 32]), (*hash, &hash[..]));
        }
        // Behind the last leaf there is room, but no leaf.
        for leaf in [961_460, 961_463, 961_444, 961_431, 0, u32::MAX] {
            assert_eq!(queue.leaf(leaf), None, "{leaf}");
        }
        let mut other = account.owner;
        other[0] ^= 1;
        assert!(Queue::of(&other, &account.data).is_none());
        for len in 0..account.data.len() {
            assert!(Queue::of(&account.owner, &account.data[..len]).is_none(), "{len}");
        }
    }

    #[test]
    fn a_broken_tree_is_no_tree() {
        let mut grown = Grown::new();
        (0..6).for_each(|leaf| grown.put(leaf, hash(leaf)));
        let account = grown.account(9, 4);
        assert!(Tree::of(&account.owner, &account.data).is_some());
        for len in 0..account.data.len() {
            assert!(Tree::of(&account.owner, &account.data[..len]).is_none(), "{len}");
        }
        // Numbers of the head that no tree has.
        for at in (224..384).step_by(8).filter(|at| ![240, 248].contains(at)) {
            let mut data = account.data.clone();
            data[at..at + 8].copy_from_slice(&u64::MAX.to_le_bytes());
            if let Some(tree) = Tree::of(&account.owner, &data) {
                assert!(tree.changes().count() <= 4);
                let _ = tree.way(3, |_, _| None);
            }
        }
    }
}
