//! Blocks and transactions on their way to the streams, and how they go over the wire.
//!
//! Many streams can want the same transaction. The first one that does brings it into the form of the protocol, and the
//! others take over the bytes.

use super::geyser::subscribe_update::UpdateOneof;
use super::geyser::{
    storage, SubscribeUpdate, SubscribeUpdateBlock, SubscribeUpdateBlockMeta, SubscribeUpdateTransactionInfo,
    SubscribeUpdateTransactionStatus, Timestamp,
};
use crate::rpc::transactions::{header, priority_fee};
use crate::solana::parse_transaction_with_lookup;
use crate::types::encode_pubkey;
use axum::body::Bytes;
use prost::encoding::{encode_key, encode_varint, uint64, WireType};
use prost::Message;
use std::sync::{Arc, OnceLock};
use std::time::{SystemTime, UNIX_EPOCH};

/// The numbers of the fields that are put together here by hand.
const UPDATE_TRANSACTION: u32 = 4;
const UPDATE_BLOCK: u32 = 5;
const UPDATE_CREATED_AT: u32 = 11;
const TRANSACTION_INFO: u32 = 1;
const TRANSACTION_SLOT: u32 = 2;
const BLOCK_TRANSACTION: u32 = 6;

/// A recorded block.
#[derive(Debug)]
pub struct StreamBlock {
    pub slot: u64,
    pub parent_slot: u64,
    pub blockhash: [u8; 32],
    /// If the parent is recorded.
    pub parent_blockhash: Option<[u8; 32]>,
    /// Unix seconds. 0 if the block names none.
    pub block_time: i64,
    pub block_height: Option<u64>,
    /// How many transactions it has, votes included.
    pub tx_count: u32,
    /// `None` if no stream wanted them when the block came.
    pub txs: Option<Vec<StreamTx>>,
    /// Whether what became of them is only what our own engine says so far. That is for those who want `processed`.
    pub at_once: bool,
    /// Whoever still has to hand on a part of it holds a copy.
    pub taken: Arc<()>,
}

/// A transaction out of a recorded block.
#[derive(Debug)]
pub struct StreamTx {
    pub signature: [u8; 64],
    /// Its place in the block.
    pub index: u32,
    pub is_vote: bool,
    /// Its accounts and programs. Those out of a lookup table are missing if we do not have the table.
    pub keys: Vec<[u8; 32]>,
    raw: Vec<u8>,
    /// What came of it. `None` while nobody knows.
    pub outcome: Option<Outcome>,
    /// Whether those who want `processed` have heard of it before.
    pub is_told: bool,
    info: OnceLock<Bytes>,
}

#[derive(Debug, Clone)]
pub struct Outcome {
    /// Why it failed, in Solana's bincode. `None` if it went through.
    pub err: Option<Vec<u8>>,
    /// The same as JSON.
    pub err_json: Option<String>,
    pub meta: storage::TransactionStatusMeta,
}

impl StreamTx {
    pub fn new(signature: [u8; 64], index: u32, is_vote: bool, keys: Vec<[u8; 32]>, raw: Vec<u8>) -> Self {
        Self { signature, index, is_vote, keys, raw, outcome: None, is_told: false, info: OnceLock::new() }
    }

    pub fn with(self, outcome: Outcome) -> Self {
        Self { outcome: Some(outcome), ..self }
    }

    pub(super) fn update(&self, slot: u64) -> Bytes {
        let info = self.info();
        let mut inner = Vec::with_capacity(info.len() + 16);
        put(TRANSACTION_INFO, info, &mut inner);
        uint64::encode(TRANSACTION_SLOT, &slot, &mut inner);
        finish(UPDATE_TRANSACTION, &inner)
    }

    /// Only whether it went through. `None` while nobody knows.
    pub(super) fn status(&self, slot: u64) -> Option<Bytes> {
        let err = self.outcome.as_ref()?.err.clone();
        Some(rest_of(UpdateOneof::TransactionStatus(SubscribeUpdateTransactionStatus {
            slot,
            signature: self.signature.to_vec(),
            is_vote: self.is_vote,
            index: self.index.into(),
            err: err.map(|err| storage::TransactionError { err }),
        })))
    }

    fn info(&self) -> &Bytes {
        self.info.get_or_init(|| {
            let info = SubscribeUpdateTransactionInfo {
                signature: self.signature.to_vec(),
                is_vote: self.is_vote,
                transaction: transaction(&self.raw),
                meta: self.outcome.as_ref().map(|outcome| outcome.meta.clone()),
                index: self.index.into(),
            };
            info.encode_to_vec().into()
        })
    }
}

impl StreamBlock {
    /// The block with those of its transactions that are wanted.
    pub(super) fn update<'a>(&self, wanted: impl Iterator<Item = &'a StreamTx>) -> Bytes {
        let block = SubscribeUpdateBlock {
            slot: self.slot,
            blockhash: encode_pubkey(&self.blockhash),
            block_time: self.time(),
            block_height: self.height(),
            transactions: Vec::new(),
            parent_slot: self.parent_slot,
            parent_blockhash: self.parent_hash(),
            executed_transaction_count: self.tx_count.into(),
        };
        let mut block = block.encode_to_vec();
        for tx in wanted {
            put(BLOCK_TRANSACTION, tx.info(), &mut block);
        }
        finish(UPDATE_BLOCK, &block)
    }

    pub(super) fn meta_update(&self) -> Bytes {
        rest_of(UpdateOneof::BlockMeta(SubscribeUpdateBlockMeta {
            slot: self.slot,
            blockhash: encode_pubkey(&self.blockhash),
            block_time: self.time(),
            block_height: self.height(),
            parent_slot: self.parent_slot,
            parent_blockhash: self.parent_hash(),
            executed_transaction_count: self.tx_count.into(),
        }))
    }

    fn time(&self) -> Option<storage::UnixTimestamp> {
        (self.block_time > 0).then_some(storage::UnixTimestamp { timestamp: self.block_time })
    }

    fn height(&self) -> Option<storage::BlockHeight> {
        self.block_height.map(|block_height| storage::BlockHeight { block_height })
    }

    /// Empty if it is not known.
    fn parent_hash(&self) -> String {
        self.parent_blockhash.as_ref().map(encode_pubkey).unwrap_or_default()
    }
}

/// The bytes of a transaction in the form of the protocol. `None` if this program cannot read them.
fn transaction(raw: &[u8]) -> Option<storage::Transaction> {
    let parsed = parse_transaction_with_lookup(raw, |_| None)?;
    let [signers, readonly_signed, readonly_unsigned] = header(raw, &parsed)?;
    let instructions = parsed.instructions.iter().map(|ix| storage::CompiledInstruction {
        program_id_index: ix.program_id_index.into(),
        accounts: ix.accounts.clone(),
        data: ix.data.clone(),
    });
    let lookups = parsed.lookups.iter().map(|lookup| storage::MessageAddressTableLookup {
        account_key: lookup.account_key.to_vec(),
        writable_indexes: lookup.writable_indexes.clone(),
        readonly_indexes: lookup.readonly_indexes.clone(),
    });
    let config = (parsed.tx_version == Some(1)).then(|| storage::TransactionConfig {
        priority_fee: priority_fee(raw, &parsed),
        compute_unit_limit: parsed.compute_unit_limit,
        loaded_accounts_data_size_limit: parsed.loaded_accounts_data_size_limit,
        heap_size: parsed.heap_size,
    });
    let message = storage::Message {
        header: Some(storage::MessageHeader {
            num_required_signatures: signers.into(),
            num_readonly_signed_accounts: readonly_signed.into(),
            num_readonly_unsigned_accounts: readonly_unsigned.into(),
        }),
        account_keys: parsed.all_keys[..parsed.static_key_count].iter().map(|key| key.to_vec()).collect(),
        recent_blockhash: parsed.recent_blockhash.to_vec(),
        instructions: instructions.collect(),
        versioned: parsed.tx_version.is_some(),
        address_table_lookups: lookups.collect(),
        config,
    };
    let signatures = parsed.signatures.iter().map(|signature| signature.to_vec()).collect();
    Some(storage::Transaction { signatures, message: Some(message) })
}

/// An update as it goes over the wire, but without the names of the filters: every stream has its own.
pub(super) fn rest_of(update: UpdateOneof) -> Bytes {
    let created_at = Some(now());
    SubscribeUpdate { filters: Vec::new(), update_oneof: Some(update), created_at }.encode_to_vec().into()
}

/// The same for an update that is encoded already.
fn finish(field: u32, update: &[u8]) -> Bytes {
    let mut out = Vec::with_capacity(update.len() + 32);
    put(field, update, &mut out);
    put(UPDATE_CREATED_AT, &now().encode_to_vec(), &mut out);
    out.into()
}

/// Appends a message that is encoded already as a field of the one around it.
fn put(field: u32, message: &[u8], out: &mut Vec<u8>) {
    encode_key(field, WireType::LengthDelimited, out);
    encode_varint(message.len() as u64, out);
    out.extend_from_slice(message);
}

fn now() -> Timestamp {
    let since_1970 = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default();
    Timestamp { seconds: since_1970.as_secs() as i64, nanos: since_1970.subsec_nanos() as i32 }
}
