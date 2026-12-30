//! Reads out of the calls of a transaction which compressed accounts it made, and which ones it spent.
//!
//! Whoever changes compressed accounts calls the system program of Light, nearly always from inside a program of his
//! own. This call has the new accounts as they are. The system program hands their hashes on to the program that
//! keeps the trees, with the place that each of them gets, and the hashes of the accounts that are spent. So every
//! account that is read here is held against the hash that Light itself made of it.

use super::hash::{Contents, Data, Leaves};
use super::{ACCOUNT_COMPRESSION_PROGRAM_ID, LIGHT_SYSTEM_PROGRAM_ID, LIGHT_TREE_TYPE_STATE_V2};
use crate::proof::sha256;
use serde::{Deserialize, Serialize};

type Key = [u8; 32];

/// The calls of the system program that have new accounts, by the first eight bytes of their data.
const INVOKE: [u8; 8] = [0x1a, 0x10, 0xa9, 0x07, 0x15, 0xca, 0xf2, 0x19];
const INVOKE_CPI: [u8; 8] = [0x31, 0xd4, 0xbf, 0x81, 0x27, 0xc2, 0x2b, 0xc4];
const WITH_READ_ONLY: [u8; 8] = [0x56, 0x2f, 0xa3, 0xa6, 0x15, 0xdf, 0x5c, 0x08];
const WITH_ACCOUNT_INFO: [u8; 8] = [0xe4, 0x22, 0x80, 0x54, 0x2f, 0x8b, 0x56, 0xf0];
/// The call that hands the hashes on.
const INSERT_INTO_QUEUES: [u8; 8] = [0xb4, 0x8f, 0x9f, 0x99, 0x23, 0x2e, 0xf8, 0xa3];
/// The type of a tree that takes each leaf at once.
const TREE_TYPE_STATE_V1: u64 = 1;

/// A call as it was made, by the transaction or from inside another call.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Call {
    pub program: Key,
    pub accounts: Vec<Key>,
    pub data: Vec<u8>,
}

/// A new account, and where it stands.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Made {
    pub contents: Contents,
    pub hash: Key,
    pub leaf: u32,
    pub tree: Key,
    /// Where it waits for its place in the tree, if the tree is filled in batches.
    pub queue: Option<Key>,
    /// The number of the change that put it into the tree, if the tree takes each leaf at once.
    pub seq: Option<u64>,
}

impl Made {
    /// The account on the chain in which its hash stands first.
    pub fn at(&self) -> Key {
        self.queue.unwrap_or(self.tree)
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Changes {
    pub made: Vec<Made>,
    /// The hashes of the accounts that are gone.
    pub spent: Vec<Key>,
}

/// What the calls did. `None` if there is an account among the hashes whose contents nobody has read: then all of it
/// counts as unread.
pub fn read(calls: &[Call]) -> Option<Changes> {
    let (mut waiting, mut changes) = (Vec::new(), Changes::default());
    for call in calls {
        if call.program == LIGHT_SYSTEM_PROGRAM_ID {
            // What cannot be read here is missed below.
            waiting.extend(new_accounts(&call.data).unwrap_or_default());
        } else if hands_on(call) {
            take_over(call, &mut waiting, &mut changes)?;
        }
    }
    waiting.is_empty().then_some(changes)
}

/// Whether this is the call with which Light hands the hashes on to its trees.
pub fn hands_on(call: &Call) -> bool {
    call.program == ACCOUNT_COMPRESSION_PROGRAM_ID && call.data.starts_with(&INSERT_INTO_QUEUES)
}

/// Finds for every hash that is handed on the account that it belongs to.
fn take_over(call: &Call, waiting: &mut Vec<Contents>, changes: &mut Changes) -> Option<()> {
    // Behind the length of the data stand who calls, how many trees and queues there are, and a hash of it all.
    let mut data = Bytes(call.data.get(8 + 4 + 6 + 32..)?);
    let leaves = data.short_list(|data| Some((data.byte()?, data.key()?)))?;
    let spent = data.short_list(|data| Some((data.key()?, data.take(4 + 3)?).0))?;
    let _addresses = data.short_list(|data| data.take(32 + 2))?;
    let next = data.short_list(|data| Some((data.key()?, data.key()?, data.long()?, data.long()?)))?;
    for _ in ["spent accounts", "addresses"] {
        data.short_list(|data| data.take(32 + 32 + 8 + 8))?;
    }
    let places = data.short_list(|data| data.int())?;
    if leaves.len() != places.len() || data.0.iter().any(|byte| *byte != 0) {
        return None;
    }
    for ((account, hash), leaf) in leaves.into_iter().zip(places) {
        // The first two accounts are the caller and the program that it calls for.
        let account = *call.accounts.get(usize::from(account) + 2)?;
        let (tree, queue, kind, seq) =
            *next.iter().find(|(tree, queue, ..)| [tree, queue].contains(&&account))?;
        let is_batched = match kind {
            TREE_TYPE_STATE_V1 => false,
            LIGHT_TREE_TYPE_STATE_V2 => true,
            _ => return None,
        };
        let is_it = |contents: &Contents| Leaves::new(contents, &tree, is_batched).at(leaf) == Some(hash);
        let contents = waiting.remove(waiting.iter().position(is_it)?);
        let before = changes.made.iter().filter(|made| made.tree == tree).count() as u64;
        changes.made.push(Made {
            contents,
            hash,
            leaf,
            tree,
            queue: is_batched.then_some(queue),
            seq: (!is_batched).then_some(seq + before),
        });
    }
    changes.spent.extend(spent);
    Some(())
}

/// The new accounts in a call of the system program.
fn new_accounts(data: &[u8]) -> Option<Vec<Contents>> {
    let (kind, data) = data.split_first_chunk::<8>()?;
    let mut data = Bytes(data);
    let new = match *kind {
        INVOKE => {
            data.int()?;
            data.maybe(|data| data.take(PROOF))?;
            data.list(spent_account)?;
            let new = data.list(new_account)?;
            data.maybe(Bytes::long)?;
            data.list(new_address)?;
            data.maybe(Bytes::long)?;
            data.flag()?;
            new
        }
        INVOKE_CPI => {
            data.int()?;
            data.maybe(|data| data.take(PROOF))?;
            data.list(new_address)?;
            data.list(spent_account)?;
            let new = data.list(new_account)?;
            data.maybe(Bytes::long)?;
            data.maybe(Bytes::long)?;
            data.flag()?;
            data.maybe(|data| data.take(3))?;
            new
        }
        WITH_READ_ONLY => {
            head(&mut data)?;
            data.list(|data| {
                data.take(8 + 32 + PLACE + 2 + 8)?;
                data.maybe(Bytes::key)
            })?;
            let new = data.list(new_account)?;
            read_only(&mut data)?;
            new
        }
        WITH_ACCOUNT_INFO => {
            let owner = head(&mut data)?;
            let infos = data.list(|data| {
                let address = data.maybe(Bytes::key)?;
                data.maybe(|data| data.take(8 + 32 + PLACE + 2 + 8))?;
                let new = data.maybe(|data| {
                    let (discriminator, hash) = (data.array()?, data.key()?);
                    data.byte()?;
                    let lamports = data.long()?;
                    Some((lamports, Data { discriminator, hash, bytes: data.bytes()?.to_vec() }))
                })?;
                Some(new.map(|(lamports, data)| Contents { owner, lamports, address, data: Some(data) }))
            })?;
            read_only(&mut data)?;
            infos.into_iter().flatten().collect()
        }
        _ => return None,
    };
    data.0.is_empty().then_some(new)
}

/// Bytes of a proof that the spent accounts exist.
const PROOF: usize = 128;
/// Tree, queue, leaf, and whether it is proven by its place.
const PLACE: usize = 1 + 1 + 4 + 1;

fn contents(data: &mut Bytes) -> Option<Contents> {
    Some(Contents {
        owner: data.key()?,
        lamports: data.long()?,
        address: data.maybe(Bytes::key)?,
        data: data.maybe(|data| {
            let (discriminator, bytes) = (data.array()?, data.bytes()?.to_vec());
            Some(Data { discriminator, bytes, hash: data.key()? })
        })?,
    })
}

fn new_account(data: &mut Bytes) -> Option<Contents> {
    let contents = contents(data)?;
    data.byte()?;
    Some(contents)
}

fn spent_account(data: &mut Bytes) -> Option<()> {
    contents(data)?;
    data.take(PLACE + 2 + 1)?;
    Some(())
}

fn new_address(data: &mut Bytes) -> Option<()> {
    data.take(32 + 1 + 1 + 2).map(|_| ())
}

/// The beginning of the two newer calls, with the program that owns the accounts.
fn head(data: &mut Bytes) -> Option<Key> {
    data.take(1 + 1)?;
    let owner = data.key()?;
    data.take(8 + 1 + 1 + 1 + 3)?;
    data.maybe(|data| data.take(PROOF))?;
    data.list(|data| data.take(32 + 1 + 1 + 2 + 1 + 1))?;
    Some(owner)
}

/// Their end: the addresses and accounts that are only looked at.
fn read_only(data: &mut Bytes) -> Option<()> {
    data.list(|data| data.take(32 + 2 + 1))?;
    data.list(|data| data.take(32 + PLACE + 2))?;
    Some(())
}

/// The account as the block of `slot` made it. A second run of a transaction runs in another slot, `ran_in`, and some
/// programs write the slot into their accounts.
pub fn as_in_slot(contents: Contents, ran_in: u64, slot: u64) -> Contents {
    let mut out = contents;
    let Some(data) = &mut out.data else { return out };
    if data.hash != hash_of(&data.bytes) {
        return out;
    }
    let mut at = 0;
    while let Some(word) = data.bytes.get_mut(at..at + 8) {
        let is_slot = word == ran_in.to_le_bytes();
        if is_slot {
            word.copy_from_slice(&slot.to_le_bytes());
        }
        at += if is_slot { 8 } else { 1 };
    }
    data.hash = hash_of(&data.bytes);
    out
}

/// The hash that nearly every program makes of its data: SHA-256, cut to a number that Poseidon takes.
fn hash_of(data: &[u8]) -> Key {
    let mut hash = sha256(data);
    hash[0] = 0;
    hash
}

/// What is left of the data of a call.
struct Bytes<'a>(&'a [u8]);

impl<'a> Bytes<'a> {
    fn take(&mut self, len: usize) -> Option<&'a [u8]> {
        let (taken, rest) = self.0.split_at_checked(len)?;
        self.0 = rest;
        Some(taken)
    }

    fn array<const N: usize>(&mut self) -> Option<[u8; N]> {
        self.take(N)?.try_into().ok()
    }

    fn key(&mut self) -> Option<Key> {
        self.array()
    }

    fn byte(&mut self) -> Option<u8> {
        self.array().map(|[byte]| byte)
    }

    fn int(&mut self) -> Option<u32> {
        self.array().map(u32::from_le_bytes)
    }

    fn long(&mut self) -> Option<u64> {
        self.array().map(u64::from_le_bytes)
    }

    fn flag(&mut self) -> Option<bool> {
        match self.byte()? {
            0 => Some(false),
            1 => Some(true),
            _ => None,
        }
    }

    fn bytes(&mut self) -> Option<&'a [u8]> {
        let len = self.int()?;
        self.take(len as usize)
    }

    fn maybe<T>(&mut self, read: impl FnOnce(&mut Self) -> Option<T>) -> Option<Option<T>> {
        if self.flag()? {
            read(self).map(Some)
        } else {
            Some(None)
        }
    }

    fn list<T>(&mut self, read: impl FnMut(&mut Self) -> Option<T>) -> Option<Vec<T>> {
        let count = self.int()?;
        self.count(count, read)
    }

    fn short_list<T>(&mut self, read: impl FnMut(&mut Self) -> Option<T>) -> Option<Vec<T>> {
        let count = self.byte()?;
        self.count(count.into(), read)
    }

    fn count<T>(&mut self, count: u32, mut read: impl FnMut(&mut Self) -> Option<T>) -> Option<Vec<T>> {
        // Not the capacity that somebody else names.
        let mut out = Vec::new();
        for _ in 0..count {
            out.push(read(self)?);
        }
        Some(out)
    }
}

#[cfg(test)]
mod tests {
    use super::super::sample::{key, transaction};
    use super::*;
    use crate::types::encode_pubkey;

    fn at(calls: &[Call], program: Key) -> usize {
        calls.iter().position(|call| call.program == program).unwrap()
    }

    #[test]
    fn reads_the_accounts_of_a_transfer() {
        let transfer = transaction("transfer");
        let (Changes { made, spent }, _) = transfer.changes();
        // The places and the number of the change are those of the second run.
        let places: Vec<_> = made.iter().map(|made| (made.leaf, made.seq, made.queue)).collect();
        assert_eq!(places, [(60_124_246, Some(60_405_192), None), (60_124_247, Some(60_405_193), None)]);
        let hashes: Vec<String> = made.iter().map(|made| encode_pubkey(&made.hash)).collect();
        assert_eq!(
            hashes,
            ["rCriLt2oDhoQi6b9HxTkz1s646M6Ygat1DEQQ5QuHvt", "eDRGYntymdkq7ZCvmuCsZhq3qLz26TWM9kiiAnic4e7"]
        );
        assert_eq!(spent, [key("mUm6LhH8XxPkZc5CzSygjkM722GcJYYuHjCzD6nUpg9")]);
        let tree = key("smt1NamzXdq4AMqS2fS2F1i5KTYPZRhoHgWx38d8WsT");
        for made in &made {
            assert_eq!((made.tree, made.at()), (tree, tree));
            let Contents { owner, lamports, address, data } = &made.contents;
            assert_eq!(*owner, key("cTokenmWW8bLPjZEBAUgYy3zKxQZW6VKi7bqNFEVv3m"));
            assert_eq!((*lamports, *address), (0, None));
            // The mint, the wallet and the amount of compressed tokens.
            let data = data.as_ref().unwrap();
            assert_eq!((data.discriminator, data.bytes.len()), ([2, 0, 0, 0, 0, 0, 0, 0], 75));
        }
        let amounts = made.iter().map(|made| &made.contents.data.as_ref().unwrap().bytes[64..72]);
        let amounts: Vec<u64> = amounts.map(|bytes| u64::from_le_bytes(bytes.try_into().unwrap())).collect();
        assert_eq!(amounts, [5_000_000, 41_000_000]);
    }

    #[test]
    fn reads_an_account_with_an_address_in_a_queue() {
        let (Changes { made, spent }, ran_in) = transaction("creation").changes();
        let [made] = &made[..] else { panic!("{made:?}") };
        assert_eq!((made.leaf, made.seq, ran_in), (961_457, None, 487_872_305));
        assert_eq!(made.queue, Some(key("oq5oh5ZR3yGomuQgFduNDzjtGvVWfDRGLuDVjv9a96P")));
        assert_eq!(made.tree, key("bmt5yU97jC88YXTuSukYHa8Z5Bi2ZDUtmzfkDTA2mG2"));
        assert_eq!(made.contents.address, Some(key("14QcGm3yqXFPTd6zvEBSdWFeckxArwfwY6gBgRknxEa1")));
        assert_eq!(made.contents.data.as_ref().unwrap().bytes.len(), 200);
        assert!(spent.is_empty());

        // Its hash in the block, where it had another place and the program wrote another slot into it.
        let contents = as_in_slot(made.contents.clone(), ran_in, 487_872_063);
        assert_ne!(contents, made.contents);
        assert_eq!(as_in_slot(contents.clone(), 487_872_063, ran_in), made.contents);
        let hash = Leaves::new(&contents, &made.tree, true).at(961_456).unwrap();
        assert_eq!(encode_pubkey(&hash), "3qngVHVPyieAkdd6nqZJDDpuJdmw1CKogrbt4A7gUxjR");
        // Another slot is not in it.
        assert_eq!(as_in_slot(contents.clone(), ran_in + 1, 5), contents);

        // Whoever only looks at an account changes nothing.
        assert_eq!(transaction("look").changes().0, Changes::default());
    }

    #[test]
    fn what_does_not_fit_counts_as_unread() {
        let calls = |name| {
            let sample = transaction(name);
            super::super::reader::calls_of_run(&sample.parsed, &sample.run["value"]).unwrap()
        };
        for name in ["transfer", "creation"] {
            let whole = calls(name);
            let (system, trees) = (at(&whole, LIGHT_SYSTEM_PROGRAM_ID), at(&whole, ACCOUNT_COMPRESSION_PROGRAM_ID));
            assert!(read(&whole).is_some());

            // Without one of the two calls, or with them the wrong way round.
            for left_out in [system, trees] {
                let mut part = whole.clone();
                part.remove(left_out);
                assert_eq!(read(&part), None, "{name}");
            }
            let mut turned = whole.clone();
            turned.swap(system, trees);
            assert_eq!(read(&turned), None, "{name}");

            // A single other bit in the owner of an account, in its hash or in its place.
            let len = whole[trees].data.iter().rposition(|byte| *byte != 0).unwrap() + 1;
            let hash = whole[trees].data.windows(32).position(|part| part == read(&whole).unwrap().made[0].hash);
            let owner = read(&whole).unwrap().made[0].contents.owner;
            let owner = whole[system].data.windows(32).rposition(|part| part == owner);
            for (call, at) in [(system, owner.unwrap()), (trees, hash.unwrap()), (trees, len - 1)] {
                let mut other = whole.clone();
                other[call].data[at] ^= 1;
                assert_eq!(read(&other), None, "{name}, byte {at} of call {call}");
            }
            // Data that is cut off anywhere. The second call has nothing but zeros behind the places.
            for (call, end) in [(system, whole[system].data.len()), (trees, len)] {
                for len in 0..end {
                    let mut short = whole.clone();
                    short[call].data.truncate(len);
                    assert_eq!(read(&short), None, "{name}, {len} of {end} bytes of call {call}");
                }
            }
        }
    }
}
