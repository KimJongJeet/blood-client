//! The messages of Yellowstone's `geyser.proto` and `solana-storage.proto`, with the same names and numbers. A request
//! also has the parts that we do not serve, so that we notice them and can say so.

use prost::Message;
use std::collections::HashMap;

#[derive(Clone, PartialEq, Message)]
pub struct SubscribeRequest {
    #[prost(map = "string, message", tag = "1")]
    pub accounts: HashMap<String, SubscribeRequestFilterAccounts>,
    #[prost(map = "string, message", tag = "2")]
    pub slots: HashMap<String, SubscribeRequestFilterSlots>,
    #[prost(map = "string, message", tag = "3")]
    pub transactions: HashMap<String, SubscribeRequestFilterTransactions>,
    #[prost(map = "string, message", tag = "10")]
    pub transactions_status: HashMap<String, SubscribeRequestFilterTransactions>,
    #[prost(map = "string, message", tag = "4")]
    pub blocks: HashMap<String, SubscribeRequestFilterBlocks>,
    #[prost(map = "string, message", tag = "5")]
    pub blocks_meta: HashMap<String, SubscribeRequestFilterBlocksMeta>,
    #[prost(map = "string, message", tag = "8")]
    pub entry: HashMap<String, Unserved>,
    #[prost(int32, optional, tag = "6")]
    pub commitment: Option<i32>,
    #[prost(message, repeated, tag = "7")]
    pub accounts_data_slice: Vec<SubscribeRequestAccountsDataSlice>,
    #[prost(message, optional, tag = "9")]
    pub ping: Option<SubscribeRequestPing>,
    #[prost(uint64, optional, tag = "11")]
    pub from_slot: Option<u64>,
    #[prost(map = "string, message", tag = "12")]
    pub block_footer: HashMap<String, Unserved>,
}

/// Something that we do not serve, whatever is in it.
#[derive(Clone, PartialEq, Message)]
pub struct Unserved {}

#[derive(Clone, PartialEq, Message)]
pub struct SubscribeRequestFilterAccounts {
    #[prost(string, repeated, tag = "2")]
    pub account: Vec<String>,
    #[prost(string, repeated, tag = "3")]
    pub owner: Vec<String>,
    #[prost(message, repeated, tag = "4")]
    pub filters: Vec<SubscribeRequestFilterAccountsFilter>,
    #[prost(bool, optional, tag = "5")]
    pub nonempty_txn_signature: Option<bool>,
    #[prost(message, optional, tag = "6")]
    pub cuckoo_accounts_filter: Option<Unserved>,
}

#[derive(Clone, PartialEq, Message)]
pub struct SubscribeRequestFilterAccountsFilter {
    #[prost(oneof = "accounts_filter::Filter", tags = "1, 2, 3, 4")]
    pub filter: Option<accounts_filter::Filter>,
}

pub mod accounts_filter {
    use prost::Message;

    #[derive(Clone, PartialEq, Message)]
    pub struct Memcmp {
        #[prost(uint64, tag = "1")]
        pub offset: u64,
        #[prost(oneof = "memcmp::Data", tags = "2, 3, 4")]
        pub data: Option<memcmp::Data>,
    }

    pub mod memcmp {
        #[derive(Clone, PartialEq, ::prost::Oneof)]
        pub enum Data {
            #[prost(bytes, tag = "2")]
            Bytes(Vec<u8>),
            #[prost(string, tag = "3")]
            Base58(String),
            #[prost(string, tag = "4")]
            Base64(String),
        }
    }

    #[derive(Clone, PartialEq, Message)]
    pub struct Lamports {
        #[prost(oneof = "lamports::Cmp", tags = "1, 2, 3, 4")]
        pub cmp: Option<lamports::Cmp>,
    }

    pub mod lamports {
        #[derive(Clone, Copy, PartialEq, ::prost::Oneof)]
        pub enum Cmp {
            #[prost(uint64, tag = "1")]
            Eq(u64),
            #[prost(uint64, tag = "2")]
            Ne(u64),
            #[prost(uint64, tag = "3")]
            Lt(u64),
            #[prost(uint64, tag = "4")]
            Gt(u64),
        }
    }

    #[derive(Clone, PartialEq, ::prost::Oneof)]
    pub enum Filter {
        #[prost(message, tag = "1")]
        Memcmp(Memcmp),
        #[prost(uint64, tag = "2")]
        Datasize(u64),
        #[prost(bool, tag = "3")]
        TokenAccountState(bool),
        #[prost(message, tag = "4")]
        Lamports(Lamports),
    }
}

#[derive(Clone, PartialEq, Message)]
pub struct SubscribeRequestFilterSlots {
    #[prost(bool, optional, tag = "1")]
    pub filter_by_commitment: Option<bool>,
    #[prost(bool, optional, tag = "2")]
    pub interslot_updates: Option<bool>,
}

#[derive(Clone, PartialEq, Message)]
pub struct SubscribeRequestFilterTransactions {
    #[prost(bool, optional, tag = "1")]
    pub vote: Option<bool>,
    #[prost(bool, optional, tag = "2")]
    pub failed: Option<bool>,
    #[prost(string, optional, tag = "5")]
    pub signature: Option<String>,
    #[prost(string, repeated, tag = "3")]
    pub account_include: Vec<String>,
    #[prost(string, repeated, tag = "4")]
    pub account_exclude: Vec<String>,
    #[prost(string, repeated, tag = "6")]
    pub account_required: Vec<String>,
    #[prost(message, optional, tag = "7")]
    pub cuckoo_account_include: Option<Unserved>,
    #[prost(int32, optional, tag = "30")]
    pub token_accounts: Option<i32>,
}

#[derive(Clone, PartialEq, Message)]
pub struct SubscribeRequestFilterBlocks {
    #[prost(string, repeated, tag = "1")]
    pub account_include: Vec<String>,
    #[prost(bool, optional, tag = "2")]
    pub include_transactions: Option<bool>,
    #[prost(bool, optional, tag = "3")]
    pub include_accounts: Option<bool>,
    #[prost(bool, optional, tag = "4")]
    pub include_entries: Option<bool>,
    #[prost(message, optional, tag = "5")]
    pub cuckoo_account_include: Option<Unserved>,
}

#[derive(Clone, PartialEq, Message)]
pub struct SubscribeRequestFilterBlocksMeta {}

#[derive(Clone, PartialEq, Message)]
pub struct SubscribeRequestAccountsDataSlice {
    #[prost(uint64, tag = "1")]
    pub offset: u64,
    #[prost(uint64, tag = "2")]
    pub length: u64,
}

#[derive(Clone, PartialEq, Message)]
pub struct SubscribeRequestPing {
    #[prost(int32, tag = "1")]
    pub id: i32,
}

#[derive(Clone, PartialEq, Message)]
pub struct SubscribeUpdate {
    #[prost(string, repeated, tag = "1")]
    pub filters: Vec<String>,
    #[prost(oneof = "subscribe_update::UpdateOneof", tags = "2, 3, 4, 5, 6, 7, 9, 10")]
    pub update_oneof: Option<subscribe_update::UpdateOneof>,
    #[prost(message, optional, tag = "11")]
    pub created_at: Option<Timestamp>,
}

pub mod subscribe_update {
    #[derive(Clone, PartialEq, ::prost::Oneof)]
    pub enum UpdateOneof {
        #[prost(message, tag = "2")]
        Account(super::SubscribeUpdateAccount),
        #[prost(message, tag = "3")]
        Slot(super::SubscribeUpdateSlot),
        #[prost(message, tag = "4")]
        Transaction(super::SubscribeUpdateTransaction),
        #[prost(message, tag = "5")]
        Block(super::SubscribeUpdateBlock),
        #[prost(message, tag = "6")]
        Ping(super::SubscribeUpdatePing),
        #[prost(message, tag = "7")]
        BlockMeta(super::SubscribeUpdateBlockMeta),
        #[prost(message, tag = "9")]
        Pong(super::SubscribeUpdatePong),
        #[prost(message, tag = "10")]
        TransactionStatus(super::SubscribeUpdateTransactionStatus),
    }
}

/// `google.protobuf.Timestamp`.
#[derive(Clone, PartialEq, Message)]
pub struct Timestamp {
    #[prost(int64, tag = "1")]
    pub seconds: i64,
    #[prost(int32, tag = "2")]
    pub nanos: i32,
}

#[derive(Clone, PartialEq, Message)]
pub struct SubscribeUpdateAccount {
    #[prost(message, optional, tag = "1")]
    pub account: Option<SubscribeUpdateAccountInfo>,
    #[prost(uint64, tag = "2")]
    pub slot: u64,
    #[prost(bool, tag = "3")]
    pub is_startup: bool,
}

#[derive(Clone, PartialEq, Message)]
pub struct SubscribeUpdateAccountInfo {
    #[prost(bytes = "vec", tag = "1")]
    pub pubkey: Vec<u8>,
    #[prost(uint64, tag = "2")]
    pub lamports: u64,
    #[prost(bytes = "vec", tag = "3")]
    pub owner: Vec<u8>,
    #[prost(bool, tag = "4")]
    pub executable: bool,
    #[prost(uint64, tag = "5")]
    pub rent_epoch: u64,
    #[prost(bytes = "vec", tag = "6")]
    pub data: Vec<u8>,
    #[prost(uint64, tag = "7")]
    pub write_version: u64,
}

/// `SlotStatus`.
pub mod slot_status {
    pub const PROCESSED: i32 = 0;
    pub const CONFIRMED: i32 = 1;
    pub const FINALIZED: i32 = 2;
    pub const FIRST_SHRED_RECEIVED: i32 = 3;
    pub const DEAD: i32 = 6;
}

#[derive(Clone, PartialEq, Message)]
pub struct SubscribeUpdateSlot {
    #[prost(uint64, tag = "1")]
    pub slot: u64,
    #[prost(uint64, optional, tag = "2")]
    pub parent: Option<u64>,
    #[prost(int32, tag = "3")]
    pub status: i32,
    #[prost(string, optional, tag = "4")]
    pub dead_error: Option<String>,
}

#[derive(Clone, PartialEq, Message)]
pub struct SubscribeUpdateTransaction {
    #[prost(message, optional, tag = "1")]
    pub transaction: Option<SubscribeUpdateTransactionInfo>,
    #[prost(uint64, tag = "2")]
    pub slot: u64,
}

#[derive(Clone, PartialEq, Message)]
pub struct SubscribeUpdateTransactionInfo {
    #[prost(bytes = "vec", tag = "1")]
    pub signature: Vec<u8>,
    #[prost(bool, tag = "2")]
    pub is_vote: bool,
    #[prost(message, optional, tag = "3")]
    pub transaction: Option<storage::Transaction>,
    /// Missing while nobody knows what became of the transaction.
    #[prost(message, optional, tag = "4")]
    pub meta: Option<storage::TransactionStatusMeta>,
    #[prost(uint64, tag = "5")]
    pub index: u64,
}

#[derive(Clone, PartialEq, Message)]
pub struct SubscribeUpdateTransactionStatus {
    #[prost(uint64, tag = "1")]
    pub slot: u64,
    #[prost(bytes = "vec", tag = "2")]
    pub signature: Vec<u8>,
    #[prost(bool, tag = "3")]
    pub is_vote: bool,
    #[prost(uint64, tag = "4")]
    pub index: u64,
    #[prost(message, optional, tag = "5")]
    pub err: Option<storage::TransactionError>,
}

/// The rewards, the entries and how many accounts were written are not recorded, so they are not in here either.
#[derive(Clone, PartialEq, Message)]
pub struct SubscribeUpdateBlock {
    #[prost(uint64, tag = "1")]
    pub slot: u64,
    #[prost(string, tag = "2")]
    pub blockhash: String,
    #[prost(message, optional, tag = "4")]
    pub block_time: Option<storage::UnixTimestamp>,
    #[prost(message, optional, tag = "5")]
    pub block_height: Option<storage::BlockHeight>,
    #[prost(message, repeated, tag = "6")]
    pub transactions: Vec<SubscribeUpdateTransactionInfo>,
    #[prost(uint64, tag = "7")]
    pub parent_slot: u64,
    #[prost(string, tag = "8")]
    pub parent_blockhash: String,
    #[prost(uint64, tag = "9")]
    pub executed_transaction_count: u64,
}

#[derive(Clone, PartialEq, Message)]
pub struct SubscribeUpdateBlockMeta {
    #[prost(uint64, tag = "1")]
    pub slot: u64,
    #[prost(string, tag = "2")]
    pub blockhash: String,
    #[prost(message, optional, tag = "4")]
    pub block_time: Option<storage::UnixTimestamp>,
    #[prost(message, optional, tag = "5")]
    pub block_height: Option<storage::BlockHeight>,
    #[prost(uint64, tag = "6")]
    pub parent_slot: u64,
    #[prost(string, tag = "7")]
    pub parent_blockhash: String,
    #[prost(uint64, tag = "8")]
    pub executed_transaction_count: u64,
}

#[derive(Clone, PartialEq, Message)]
pub struct SubscribeUpdatePing {}

#[derive(Clone, PartialEq, Message)]
pub struct SubscribeUpdatePong {
    #[prost(int32, tag = "1")]
    pub id: i32,
}

#[derive(Clone, PartialEq, Message)]
pub struct SubscribeReplayInfoRequest {}

#[derive(Clone, PartialEq, Message)]
pub struct SubscribeReplayInfoResponse {
    #[prost(uint64, optional, tag = "1")]
    pub first_available: Option<u64>,
}

#[derive(Clone, PartialEq, Message)]
pub struct PingRequest {
    #[prost(int32, tag = "1")]
    pub count: i32,
}

#[derive(Clone, PartialEq, Message)]
pub struct PongResponse {
    #[prost(int32, tag = "1")]
    pub count: i32,
}

#[derive(Clone, PartialEq, Message)]
pub struct GetLatestBlockhashRequest {
    #[prost(int32, optional, tag = "1")]
    pub commitment: Option<i32>,
}

#[derive(Clone, PartialEq, Message)]
pub struct GetLatestBlockhashResponse {
    #[prost(uint64, tag = "1")]
    pub slot: u64,
    #[prost(string, tag = "2")]
    pub blockhash: String,
    #[prost(uint64, tag = "3")]
    pub last_valid_block_height: u64,
}

#[derive(Clone, PartialEq, Message)]
pub struct GetBlockHeightRequest {
    #[prost(int32, optional, tag = "1")]
    pub commitment: Option<i32>,
}

#[derive(Clone, PartialEq, Message)]
pub struct GetBlockHeightResponse {
    #[prost(uint64, tag = "1")]
    pub block_height: u64,
}

#[derive(Clone, PartialEq, Message)]
pub struct GetSlotRequest {
    #[prost(int32, optional, tag = "1")]
    pub commitment: Option<i32>,
}

#[derive(Clone, PartialEq, Message)]
pub struct GetSlotResponse {
    #[prost(uint64, tag = "1")]
    pub slot: u64,
}

#[derive(Clone, PartialEq, Message)]
pub struct IsBlockhashValidRequest {
    #[prost(string, tag = "1")]
    pub blockhash: String,
    #[prost(int32, optional, tag = "2")]
    pub commitment: Option<i32>,
}

#[derive(Clone, PartialEq, Message)]
pub struct IsBlockhashValidResponse {
    #[prost(uint64, tag = "1")]
    pub slot: u64,
    #[prost(bool, tag = "2")]
    pub valid: bool,
}

#[derive(Clone, PartialEq, Message)]
pub struct GetVersionRequest {}

#[derive(Clone, PartialEq, Message)]
pub struct GetVersionResponse {
    #[prost(string, tag = "1")]
    pub version: String,
}

/// `solana.storage.ConfirmedBlock`.
pub mod storage {
    #[derive(Clone, PartialEq, ::prost::Message)]
    pub struct Transaction {
        #[prost(bytes = "vec", repeated, tag = "1")]
        pub signatures: Vec<Vec<u8>>,
        #[prost(message, optional, tag = "2")]
        pub message: Option<Message>,
    }

    #[derive(Clone, PartialEq, ::prost::Message)]
    pub struct Message {
        #[prost(message, optional, tag = "1")]
        pub header: Option<MessageHeader>,
        #[prost(bytes = "vec", repeated, tag = "2")]
        pub account_keys: Vec<Vec<u8>>,
        #[prost(bytes = "vec", tag = "3")]
        pub recent_blockhash: Vec<u8>,
        #[prost(message, repeated, tag = "4")]
        pub instructions: Vec<CompiledInstruction>,
        #[prost(bool, tag = "5")]
        pub versioned: bool,
        #[prost(message, repeated, tag = "6")]
        pub address_table_lookups: Vec<MessageAddressTableLookup>,
        /// Only a message of version 1 has it.
        #[prost(message, optional, tag = "7")]
        pub config: Option<TransactionConfig>,
    }

    #[derive(Clone, PartialEq, ::prost::Message)]
    pub struct TransactionConfig {
        #[prost(uint64, optional, tag = "1")]
        pub priority_fee: Option<u64>,
        #[prost(uint32, optional, tag = "2")]
        pub compute_unit_limit: Option<u32>,
        #[prost(uint32, optional, tag = "3")]
        pub loaded_accounts_data_size_limit: Option<u32>,
        #[prost(uint32, optional, tag = "4")]
        pub heap_size: Option<u32>,
    }

    #[derive(Clone, PartialEq, ::prost::Message)]
    pub struct MessageHeader {
        #[prost(uint32, tag = "1")]
        pub num_required_signatures: u32,
        #[prost(uint32, tag = "2")]
        pub num_readonly_signed_accounts: u32,
        #[prost(uint32, tag = "3")]
        pub num_readonly_unsigned_accounts: u32,
    }

    #[derive(Clone, PartialEq, ::prost::Message)]
    pub struct CompiledInstruction {
        #[prost(uint32, tag = "1")]
        pub program_id_index: u32,
        #[prost(bytes = "vec", tag = "2")]
        pub accounts: Vec<u8>,
        #[prost(bytes = "vec", tag = "3")]
        pub data: Vec<u8>,
    }

    #[derive(Clone, PartialEq, ::prost::Message)]
    pub struct MessageAddressTableLookup {
        #[prost(bytes = "vec", tag = "1")]
        pub account_key: Vec<u8>,
        #[prost(bytes = "vec", tag = "2")]
        pub writable_indexes: Vec<u8>,
        #[prost(bytes = "vec", tag = "3")]
        pub readonly_indexes: Vec<u8>,
    }

    /// Where a list can be unknown, `.._none` says so. The balances are empty then.
    #[derive(Clone, PartialEq, ::prost::Message)]
    pub struct TransactionStatusMeta {
        #[prost(message, optional, tag = "1")]
        pub err: Option<TransactionError>,
        #[prost(uint64, tag = "2")]
        pub fee: u64,
        #[prost(uint64, repeated, tag = "3")]
        pub pre_balances: Vec<u64>,
        #[prost(uint64, repeated, tag = "4")]
        pub post_balances: Vec<u64>,
        #[prost(message, repeated, tag = "5")]
        pub inner_instructions: Vec<InnerInstructions>,
        #[prost(bool, tag = "10")]
        pub inner_instructions_none: bool,
        #[prost(string, repeated, tag = "6")]
        pub log_messages: Vec<String>,
        #[prost(bool, tag = "11")]
        pub log_messages_none: bool,
        #[prost(message, repeated, tag = "7")]
        pub pre_token_balances: Vec<TokenBalance>,
        #[prost(message, repeated, tag = "8")]
        pub post_token_balances: Vec<TokenBalance>,
        #[prost(bytes = "vec", repeated, tag = "12")]
        pub loaded_writable_addresses: Vec<Vec<u8>>,
        #[prost(bytes = "vec", repeated, tag = "13")]
        pub loaded_readonly_addresses: Vec<Vec<u8>>,
        #[prost(message, optional, tag = "14")]
        pub return_data: Option<ReturnData>,
        #[prost(bool, tag = "15")]
        pub return_data_none: bool,
        #[prost(uint64, optional, tag = "16")]
        pub compute_units_consumed: Option<u64>,
    }

    /// Solana's `TransactionError` in bincode.
    #[derive(Clone, PartialEq, ::prost::Message)]
    pub struct TransactionError {
        #[prost(bytes = "vec", tag = "1")]
        pub err: Vec<u8>,
    }

    #[derive(Clone, PartialEq, ::prost::Message)]
    pub struct InnerInstructions {
        #[prost(uint32, tag = "1")]
        pub index: u32,
        #[prost(message, repeated, tag = "2")]
        pub instructions: Vec<InnerInstruction>,
    }

    #[derive(Clone, PartialEq, ::prost::Message)]
    pub struct InnerInstruction {
        #[prost(uint32, tag = "1")]
        pub program_id_index: u32,
        #[prost(bytes = "vec", tag = "2")]
        pub accounts: Vec<u8>,
        #[prost(bytes = "vec", tag = "3")]
        pub data: Vec<u8>,
        #[prost(uint32, optional, tag = "4")]
        pub stack_height: Option<u32>,
    }

    #[derive(Clone, PartialEq, ::prost::Message)]
    pub struct TokenBalance {
        #[prost(uint32, tag = "1")]
        pub account_index: u32,
        #[prost(string, tag = "2")]
        pub mint: String,
        #[prost(message, optional, tag = "3")]
        pub ui_token_amount: Option<UiTokenAmount>,
        #[prost(string, tag = "4")]
        pub owner: String,
        #[prost(string, tag = "5")]
        pub program_id: String,
    }

    #[derive(Clone, PartialEq, ::prost::Message)]
    pub struct UiTokenAmount {
        #[prost(double, tag = "1")]
        pub ui_amount: f64,
        #[prost(uint32, tag = "2")]
        pub decimals: u32,
        #[prost(string, tag = "3")]
        pub amount: String,
        #[prost(string, tag = "4")]
        pub ui_amount_string: String,
    }

    #[derive(Clone, PartialEq, ::prost::Message)]
    pub struct ReturnData {
        #[prost(bytes = "vec", tag = "1")]
        pub program_id: Vec<u8>,
        #[prost(bytes = "vec", tag = "2")]
        pub data: Vec<u8>,
    }

    #[derive(Clone, PartialEq, ::prost::Message)]
    pub struct UnixTimestamp {
        #[prost(int64, tag = "1")]
        pub timestamp: i64,
    }

    #[derive(Clone, PartialEq, ::prost::Message)]
    pub struct BlockHeight {
        #[prost(uint64, tag = "1")]
        pub block_height: u64,
    }
}
