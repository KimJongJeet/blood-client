//! For the tests: three real transactions of Light with what our engine said to a second run of them, the parts of the
//! real tree and queue in which their accounts stand, and a tree that is grown by hand.

use super::calls::{read, Changes};
use super::hash::{above, empty};
use super::reader::calls_of_run;
use super::trees::QUEUE;
use super::{ACCOUNT_COMPRESSION_PROGRAM_ID, LIGHT_TREE_AUTHORITY, LIGHT_V1_STATE_TREE_DISCRIMINATOR};
use crate::solana::{parse_transaction_with_lookup, ParsedTx};
use crate::types::{decode_base58_32, decode_pubkey, StoredAccount, StoredTx};
use base64::engine::general_purpose::STANDARD;
use base64::Engine;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::OnceLock;

type Key = [u8; 32];

const LOOKUP_TABLES: Key = decode_base58_32("AddressLookupTab1e1111111111111111111111111");

fn light() -> &'static Value {
    static READ: OnceLock<Value> = OnceLock::new();
    READ.get_or_init(|| serde_json::from_str(include_str!("fixtures/light.json")).unwrap())
}

pub(crate) fn key(text: &str) -> Key {
    decode_pubkey(text).unwrap()
}

fn key_in(value: &Value) -> Key {
    key(value.as_str().unwrap())
}

fn bytes_in(value: &Value) -> Vec<u8> {
    STANDARD.decode(value.as_str().unwrap()).unwrap()
}

pub(crate) fn account(owner: Key, slot: u64, data: Vec<u8>) -> StoredAccount {
    StoredAccount {
        slot,
        lamports: 1_000_000,
        owner,
        executable: false,
        rent_epoch: u64::MAX,
        sure: true,
        stale: false,
        data,
    }
}

/// A transaction as our node has recorded it, and what `simulateTransaction` said to a second run of it.
pub(crate) struct Sample {
    pub tx: StoredTx,
    pub parsed: ParsedTx,
    pub run: Value,
}

impl Sample {
    /// What the second run did, and its slot.
    pub fn changes(&self) -> (Changes, u64) {
        let calls = calls_of_run(&self.parsed, &self.run["value"]).unwrap();
        (read(&calls).unwrap(), self.run["context"]["slot"].as_u64().unwrap())
    }
}

/// - `transfer`: compressed tokens go to another wallet. Two new accounts, one is spent. The tree is of the first kind.
/// - `creation`: a new account with an address, in a queue. The program writes the slot into it.
/// - `look`: an account is only looked at.
pub(crate) fn transaction(name: &str) -> Sample {
    let sample = recorded(&light()["transactions"][name], &tables());
    assert!(sample.parsed.alt_resolved);
    sample
}

fn recorded(one: &Value, tables: &[(Key, StoredAccount)]) -> Sample {
    let raw = bytes_in(&one["raw"]);
    let table = |key: &Key| tables.iter().find(|(table, _)| table == key).map(|(_, account)| account.clone());
    let parsed = parse_transaction_with_lookup(&raw, table).unwrap();
    let tx = StoredTx {
        signature: parsed.signatures[0],
        slot: one["slot"].as_u64().unwrap(),
        tx_index: one["place"].as_u64().unwrap_or(0) as u32,
        block_time: 1_798_000_000,
        fee: parsed.fee,
        err: (one["failed"] == true).then(String::new),
        signers: parsed.signers.clone(),
        writable: parsed.writable.clone(),
        programs: parsed.programs.clone(),
        raw,
        exec_verified: true,
    };
    let run = &one["run"];
    let value = json!({ "err": run["err"], "innerInstructions": run["innerInstructions"] });
    Sample { tx, parsed, run: json!({ "context": { "slot": run["slot"] }, "value": value }) }
}

/// The lookup tables that the transactions name.
pub(crate) fn tables() -> Vec<(Key, StoredAccount)> {
    tables_in(&light()["tables"])
}

fn tables_in(tables: &Value) -> Vec<(Key, StoredAccount)> {
    let tables = tables.as_object().unwrap().iter();
    tables.map(|(table, data)| (key(table), account(LOOKUP_TABLES, 1, bytes_in(data)))).collect()
}

/// What our node has of Light: all its transactions in their order with a second run of each, and after that the trees
/// and queues as they stand.
pub(crate) struct OfOurNode {
    pub transactions: Vec<Sample>,
    pub tables: Vec<(Key, StoredAccount)>,
    pub trees: Vec<(Key, StoredAccount)>,
}

impl OfOurNode {
    pub fn read(path: &str) -> Self {
        let all: Value = serde_json::from_slice(&std::fs::read(path).unwrap()).unwrap();
        let tables = tables_in(&all["tables"]);
        let transactions = all["transactions"].as_array().unwrap().iter().map(|one| recorded(one, &tables)).collect();
        let tree = |(tree, row): (&String, &Value)| {
            (key(tree), account(key_in(&row["owner"]), row["slot"].as_u64().unwrap(), bytes_in(&row["data"])))
        };
        Self { transactions, tables, trees: all["accounts"].as_object().unwrap().iter().map(tree).collect() }
    }
}

/// The nodes that a change writes down, from the leaf on.
type Nodes = Vec<Option<Key>>;

/// What stands in the account of a tree of the first kind.
struct Written {
    height: usize,
    upper_levels: usize,
    next: u64,
    seq: u64,
    root: Key,
    /// So many changes fit.
    ring: usize,
    /// The newest first.
    changes: Vec<(u32, Nodes)>,
    /// The nodes of the upper levels.
    upper: HashMap<(usize, u32), Key>,
}

impl Written {
    fn data(&self) -> Vec<u8> {
        const HEAD: usize = 384;
        const ROOTS: usize = 3;
        let entry = (33 * self.height).next_multiple_of(8) + 8;
        let ring_at = HEAD + 32 * self.height;
        let roots_at = ring_at + entry * self.ring;
        let upper_at = roots_at + 32 * ROOTS;
        let upper_nodes = (2 << self.upper_levels) - 2;
        let mut data = vec![0; upper_at + 32 * upper_nodes];
        let mut put = |at: usize, bytes: &[u8]| data[at..at + bytes.len()].copy_from_slice(bytes);
        put(0, &LIGHT_V1_STATE_TREE_DISCRIMINATOR);
        put(8, &LIGHT_TREE_AUTHORITY);
        let newest = self.seq as usize % self.ring;
        let count = self.changes.len().min(self.ring);
        let numbers = [
            (224, self.height),
            (232, self.upper_levels),
            (240, self.next as usize),
            (248, self.seq as usize),
            (288, self.height),
            (296, self.height),
            (304, self.ring),
            (312, count),
            (320, (newest + self.ring + 1 - count) % self.ring),
            (328, newest),
            (336, ROOTS),
            (344, ROOTS),
            (352, 2),
            (360, 1),
            (368, upper_nodes),
            (376, upper_nodes),
        ];
        for (at, number) in numbers {
            put(at, &(number as u64).to_le_bytes());
        }
        for (back, (leaf, nodes)) in self.changes.iter().take(count).enumerate() {
            let at = ring_at + (newest + self.ring - back) % self.ring * entry;
            for (level, node) in nodes.iter().enumerate().filter_map(|(level, node)| Some((level, (*node)?))) {
                put(at + 33 * level, &[1]);
                put(at + 33 * level + 1, &node);
            }
            put(at + entry - 8, &u64::from(*leaf).to_le_bytes());
        }
        for old_root in [0, 2] {
            put(roots_at + 32 * old_root, &[0x11; 32]);
        }
        put(roots_at + 32, &self.root);
        for ((level, place), node) in &self.upper {
            put(upper_at + 32 * ((1 << (self.height - level)) - 2 + *place as usize), node);
        }
        data
    }
}

/// `level:place` and the node there.
fn nodes_in(value: &Value) -> HashMap<(usize, u32), Key> {
    let node = |(at, node): (&String, &Value)| {
        let (level, place) = at.split_once(':').unwrap();
        ((level.parse().unwrap(), place.parse().unwrap()), key_in(node))
    };
    value.as_object().unwrap().iter().map(node).collect()
}

/// The first state tree of Light as it stood in slot 487873553, with its newest changes, from the transfer on.
pub(crate) fn tree() -> (Key, StoredAccount) {
    let tree = &light()["tree"];
    let change = |change: &Value| {
        let nodes = change["nodes"].as_array().unwrap().iter();
        let nodes = nodes.map(|node| (!node.is_null()).then(|| key_in(node))).collect();
        (change["leaf"].as_u64().unwrap() as u32, nodes)
    };
    let written = Written {
        height: 26,
        upper_levels: 10,
        next: tree["next"].as_u64().unwrap(),
        seq: tree["seq"].as_u64().unwrap(),
        root: key_in(&tree["root"]),
        ring: 1_400,
        changes: tree["changes"].as_array().unwrap().iter().map(change).collect(),
        upper: nodes_in(&tree["upper"]),
    };
    let slot = tree["slot"].as_u64().unwrap();
    (key_in(&tree["address"]), account(ACCOUNT_COMPRESSION_PROGRAM_ID, slot, written.data()))
}

/// The nodes beside the ways of the transfer's accounts that only older changes of the tree have.
pub(crate) fn older_nodes() -> HashMap<(usize, u32), Key> {
    nodes_in(&light()["tree"]["kept"])
}

/// The queue of the creation, with its newest leaves, as it stood right after that.
pub(crate) fn queue() -> (Key, StoredAccount) {
    let queue = &light()["queue"];
    let leaves: Vec<Key> = queue["leaves"].as_array().unwrap().iter().map(key_in).collect();
    let data = queue_data(&key_in(&queue["tree"]), queue["first"].as_u64().unwrap() as u32, &leaves);
    (key_in(&queue["address"]), account(ACCOUNT_COMPRESSION_PROGRAM_ID, 487_872_063, data))
}

/// The account of a queue whose second batch has these leaves, and the first one as many older ones.
pub(crate) fn queue_data(tree: &Key, first: u32, leaves: &[Key]) -> Vec<u8> {
    const LISTS: usize = 552;
    let fits = leaves.len() + 4;
    let mut data = vec![0; LISTS + 2 * (16 + 32 * fits)];
    let mut put = |at: usize, bytes: &[u8]| data[at..at + bytes.len()].copy_from_slice(bytes);
    put(0, &QUEUE);
    put(8, &LIGHT_TREE_AUTHORITY);
    put(160, tree);
    let older: Vec<Key> = (0..leaves.len()).map(|n| [n as u8 + 1; 32]).collect();
    for (head, list, first, leaves) in [
        (304, LISTS, first - fits as u32, &older[..]),
        (400, LISTS + 16 + 32 * fits, first, leaves),
    ] {
        put(head + 56, &u64::from(first).to_le_bytes());
        put(list, &(leaves.len() as u64).to_le_bytes());
        put(list + 8, &(fits as u64).to_le_bytes());
        put(list + 16, &leaves.concat());
    }
    data
}

/// A tree of the first kind that grows change by change.
pub(crate) struct Grown {
    nodes: HashMap<(usize, u32), Key>,
    changes: Vec<(u32, Nodes)>,
    next: u32,
    pub root: Key,
}

impl Grown {
    pub const HEIGHT: usize = 8;
    const UPPER_LEVELS: usize = 3;

    pub fn new() -> Self {
        Self { nodes: HashMap::new(), changes: Vec::new(), next: 0, root: empty(Self::HEIGHT) }
    }

    /// Writes a hash into a leaf, all zeros to empty it.
    pub fn put(&mut self, leaf: u32, hash: Key) {
        let (mut node, mut nodes) = (hash, Vec::new());
        for level in 0..Self::HEIGHT {
            let place = leaf >> level;
            self.nodes.insert((level, place), node);
            nodes.push(Some(node));
            let beside = self.nodes.get(&(level, place ^ 1)).copied().unwrap_or(empty(level));
            node = if place & 1 == 0 { above(&node, &beside) } else { above(&beside, &node) }.unwrap();
        }
        self.root = node;
        self.next = self.next.max(leaf + 1);
        self.changes.insert(0, (leaf, nodes));
    }

    /// Its account if `ring` changes fit in it.
    pub fn account(&self, slot: u64, ring: usize) -> StoredAccount {
        let lowest = Self::HEIGHT - Self::UPPER_LEVELS;
        let mut upper: HashMap<(usize, u32), Key> = HashMap::new();
        for level in lowest..Self::HEIGHT {
            for place in 0..1 << (Self::HEIGHT - level) {
                upper.insert((level, place), self.nodes.get(&(level, place)).copied().unwrap_or(empty(level)));
            }
        }
        let written = Written {
            height: Self::HEIGHT,
            upper_levels: Self::UPPER_LEVELS,
            next: self.next.into(),
            seq: self.changes.len() as u64,
            root: self.root,
            ring,
            changes: self.changes.clone(),
            upper,
        };
        account(ACCOUNT_COMPRESSION_PROGRAM_ID, slot, written.data())
    }
}
