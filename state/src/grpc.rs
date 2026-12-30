//! Native Yellowstone Dragon's Mouth (`geyser.Geyser`) AND Post-Jito-Sunset Drop-In
//! ShredStream (`shredstream.ShredstreamProxy`) gRPC server for `blood-state`.
//!
//! Wire-compatible with official `yellowstone-grpc-proto` (`geyser.proto`) AND
//! `jito-labs/mev-protos` (`shredstream.proto`) field tags using `tonic` + `prost` with zero
//! `protoc` build dependency. Both services share the same HTTP/2 server over the local Unix
//! domain socket (`/run/bloodclient/grpc.sock` behind Caddy h2c TLS at `grpc.bloodclient.app`
//! and `shreds.bloodclient.app`) and/or optional TCP socket (`STATE_GRPC_ADDR`).

use crate::db::StateDb;
use crate::events::{GrpcStreamEvent, SubscriptionHub, Watched, DEFAULT_SHREDSTREAM_MAX_SUBS};
use crate::rpc::{RpcEngine, ERR_INVALID_PARAMS};
use crate::solana::filter_bincode_entries_by_programs;
use crate::types::{decode_pubkey, decode_signature};
use anyhow::{Context, Result};
use futures_util::StreamExt;
use prost::Message;
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::convert::Infallible;
use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;
use std::task::{Context as TaskContext, Poll};
use tokio::sync::{mpsc, OwnedSemaphorePermit, Semaphore};
use tokio_stream::wrappers::ReceiverStream;
use tonic::body::BoxBody;
use tonic::codec::ProstCodec;
use tonic::server::{Grpc, NamedService, ServerStreamingService, StreamingService, UnaryService};
use tonic::{Request, Response, Status};
use tower::Service;
use tracing::{debug, info};

const GRPC_SERVICE_NAME: &str = "geyser.Geyser";
const SHREDSTREAM_SERVICE_NAME: &str = "shredstream.ShredstreamProxy";
const GRPC_CLIENT_BUFFER: usize = 512;
const SHREDSTREAM_CLIENT_BUFFER: usize = 256;
const MAX_SHREDSTREAM_PROGRAM_FILTERS: usize = 64;

// ---------------------------------------------------------------------------
// Wire-compatible Yellowstone `geyser.proto` Prost messages (exact tag numbers)
// ---------------------------------------------------------------------------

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
    #[prost(int32, optional, tag = "6")]
    pub commitment: Option<i32>,
    #[prost(message, optional, tag = "9")]
    pub ping: Option<SubscribeRequestPing>,
}

#[derive(Clone, PartialEq, Message)]
pub struct SubscribeRequestFilterAccounts {
    #[prost(string, repeated, tag = "2")]
    pub account: Vec<String>,
    #[prost(string, repeated, tag = "3")]
    pub owner: Vec<String>,
    #[prost(message, repeated, tag = "4")]
    pub filters: Vec<SubscribeRequestFilterAccountsFilter>,
}

#[derive(Clone, PartialEq, Message)]
pub struct SubscribeRequestFilterAccountsFilter {
    #[prost(oneof = "accounts_filter::Filter", tags = "1, 2")]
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

    #[derive(Clone, PartialEq, ::prost::Oneof)]
    pub enum Filter {
        #[prost(message, tag = "1")]
        Memcmp(Memcmp),
        #[prost(uint64, tag = "2")]
        Datasize(u64),
    }
}

#[derive(Clone, PartialEq, Message)]
pub struct SubscribeRequestFilterSlots {
    #[prost(bool, optional, tag = "1")]
    pub filter_by_commitment: Option<bool>,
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
}

#[derive(Clone, PartialEq, Message)]
pub struct SubscribeRequestFilterBlocks {
    #[prost(string, repeated, tag = "1")]
    pub account_include: Vec<String>,
    #[prost(bool, optional, tag = "2")]
    pub include_transactions: Option<bool>,
    #[prost(bool, optional, tag = "3")]
    pub include_accounts: Option<bool>,
}

#[derive(Clone, PartialEq, Message)]
pub struct SubscribeRequestFilterBlocksMeta {}

#[derive(Clone, PartialEq, Message)]
pub struct SubscribeRequestPing {
    #[prost(int32, tag = "1")]
    pub id: i32,
}

#[derive(Clone, PartialEq, Message)]
pub struct SubscribeUpdate {
    #[prost(string, repeated, tag = "1")]
    pub filters: Vec<String>,
    #[prost(oneof = "subscribe_update::UpdateOneof", tags = "2, 3, 6, 7, 9, 10")]
    pub update_oneof: Option<subscribe_update::UpdateOneof>,
}

pub mod subscribe_update {
    #[derive(Clone, PartialEq, ::prost::Oneof)]
    pub enum UpdateOneof {
        #[prost(message, tag = "2")]
        Account(super::SubscribeUpdateAccount),
        #[prost(message, tag = "3")]
        Slot(super::SubscribeUpdateSlot),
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

#[derive(Clone, PartialEq, Message)]
pub struct SubscribeUpdateSlot {
    #[prost(uint64, tag = "1")]
    pub slot: u64,
    #[prost(uint64, optional, tag = "2")]
    pub parent: Option<u64>,
    #[prost(int32, tag = "3")]
    pub status: i32,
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
}

#[derive(Clone, PartialEq, Message)]
pub struct SubscribeUpdateBlockMeta {
    #[prost(uint64, tag = "1")]
    pub slot: u64,
    #[prost(string, tag = "2")]
    pub blockhash: String,
    #[prost(uint64, tag = "6")]
    pub parent_slot: u64,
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

// ---------------------------------------------------------------------------
// Wire-compatible Jito `shredstream.proto` Prost messages (exact tag numbers)
// ---------------------------------------------------------------------------

/// `shredstream.SubscribeEntriesRequest` (empty message in `jito-labs/mev-protos`).
#[derive(Clone, PartialEq, Message)]
pub struct SubscribeEntriesRequest {}

/// `shredstream.Entry` (`uint64 slot = 1; bytes entries = 2;` — bincode `Vec<solana_entry::entry::Entry>`).
#[derive(Clone, PartialEq, Message)]
pub struct ShredstreamEntry {
    #[prost(uint64, tag = "1")]
    pub slot: u64,
    #[prost(bytes = "vec", tag = "2")]
    pub entries: Vec<u8>,
}

// ---------------------------------------------------------------------------
// Compiled subscriber filter matching engine
// ---------------------------------------------------------------------------

#[derive(Default, Clone)]
struct CompiledAccountFilter {
    accounts: HashSet<[u8; 32]>,
    owners: HashSet<[u8; 32]>,
    datasize: Option<usize>,
    memcmp: Vec<(usize, Vec<u8>)>,
}

impl CompiledAccountFilter {
    fn compile(req: &SubscribeRequestFilterAccounts) -> Self {
        let mut out = Self::default();
        for a in &req.account {
            if let Some(pk) = decode_pubkey(a) {
                out.accounts.insert(pk);
            }
        }
        for o in &req.owner {
            if let Some(pk) = decode_pubkey(o) {
                out.owners.insert(pk);
            }
        }
        for f in &req.filters {
            match &f.filter {
                Some(accounts_filter::Filter::Datasize(sz)) => out.datasize = Some(*sz as usize),
                Some(accounts_filter::Filter::Memcmp(mc)) => {
                    let bytes = match &mc.data {
                        Some(accounts_filter::memcmp::Data::Bytes(b)) => Some(b.clone()),
                        Some(accounts_filter::memcmp::Data::Base58(s)) => {
                            bs58::decode(s).into_vec().ok()
                        }
                        Some(accounts_filter::memcmp::Data::Base64(s)) => {
                            use base64::Engine as _;
                            base64::engine::general_purpose::STANDARD.decode(s).ok()
                        }
                        None => None,
                    };
                    if let Some(b) = bytes {
                        out.memcmp.push((mc.offset as usize, b));
                    }
                }
                None => {}
            }
        }
        out
    }

    fn matches(&self, pubkey: &[u8; 32], owner: &[u8; 32], data: &[u8]) -> bool {
        if !self.accounts.is_empty() && !self.accounts.contains(pubkey) {
            return false;
        }
        if !self.owners.is_empty() && !self.owners.contains(owner) {
            return false;
        }
        if let Some(sz) = self.datasize {
            if data.len() != sz {
                return false;
            }
        }
        for (off, needle) in &self.memcmp {
            if off
                .checked_add(needle.len())
                .is_none_or(|end| end > data.len())
                || &data[*off..*off + needle.len()] != needle.as_slice()
            {
                return false;
            }
        }
        true
    }
}

#[derive(Default, Clone)]
struct CompiledTxFilter {
    vote: Option<bool>,
    failed: Option<bool>,
    signature: Option<[u8; 64]>,
    include: HashSet<[u8; 32]>,
    exclude: HashSet<[u8; 32]>,
    required: Vec<[u8; 32]>,
}

impl CompiledTxFilter {
    fn compile(req: &SubscribeRequestFilterTransactions) -> Self {
        let mut out = Self {
            vote: req.vote,
            failed: req.failed,
            signature: req.signature.as_deref().and_then(decode_signature),
            ..Self::default()
        };
        for a in &req.account_include {
            if let Some(pk) = decode_pubkey(a) {
                out.include.insert(pk);
            }
        }
        for a in &req.account_exclude {
            if let Some(pk) = decode_pubkey(a) {
                out.exclude.insert(pk);
            }
        }
        for a in &req.account_required {
            if let Some(pk) = decode_pubkey(a) {
                out.required.push(pk);
            }
        }
        out
    }

    fn matches(&self, sig: &[u8; 64], is_vote: bool, is_err: bool, keys: &[[u8; 32]]) -> bool {
        if let Some(v) = self.vote {
            if v != is_vote {
                return false;
            }
        }
        if let Some(f) = self.failed {
            if f != is_err {
                return false;
            }
        }
        if let Some(want_sig) = self.signature {
            if want_sig != *sig {
                return false;
            }
        }
        if !self.exclude.is_empty() && keys.iter().any(|k| self.exclude.contains(k)) {
            return false;
        }
        if !self.include.is_empty() && !keys.iter().any(|k| self.include.contains(k)) {
            return false;
        }
        if !self.required.is_empty() && !self.required.iter().all(|req| keys.contains(req)) {
            return false;
        }
        true
    }
}

#[derive(Default, Clone)]
struct ActiveSubscription {
    commitment: i32, // 0 = PROCESSED, 1 = CONFIRMED, 2 = FINALIZED
    accounts: Vec<(String, CompiledAccountFilter)>,
    slots: Vec<(String, bool)>,
    txs: Vec<(String, CompiledTxFilter)>,
    blocks_meta: Vec<String>,
}

impl ActiveSubscription {
    fn from_request(req: &SubscribeRequest) -> Self {
        let mut s = Self {
            commitment: req.commitment.unwrap_or(1),
            ..Self::default()
        };
        for (name, f) in &req.accounts {
            s.accounts.push((name.clone(), CompiledAccountFilter::compile(f)));
        }
        for (name, f) in &req.slots {
            s.slots
                .push((name.clone(), f.filter_by_commitment.unwrap_or(false)));
        }
        for (name, f) in req.transactions.iter().chain(req.transactions_status.iter()) {
            s.txs.push((name.clone(), CompiledTxFilter::compile(f)));
        }
        for name in req.blocks_meta.keys().chain(req.blocks.keys()) {
            s.blocks_meta.push(name.clone());
        }
        s
    }

    fn watched(&self) -> Watched {
        let mut watched = Watched::default();
        for (_, filter) in &self.accounts {
            // With both, the program would only narrow it down.
            if filter.accounts.is_empty() {
                watched.programs.extend(&filter.owners);
            } else {
                watched.accounts.extend(&filter.accounts);
            }
        }
        watched
    }

    fn emit_event(&self, ev: &GrpcStreamEvent, tx: &mpsc::Sender<Result<SubscribeUpdate, Status>>) {
        match ev {
            GrpcStreamEvent::EarlySlot { slot, parent } => {
                if self.commitment == 0 && !self.slots.is_empty() {
                    let filters: Vec<String> = self.slots.iter().map(|(n, _)| n.clone()).collect();
                    let _ = tx.try_send(Ok(SubscribeUpdate {
                        filters,
                        update_oneof: Some(subscribe_update::UpdateOneof::Slot(
                            SubscribeUpdateSlot {
                                slot: *slot,
                                parent: Some(*parent),
                                status: 0, // PROCESSED
                            },
                        )),
                    }));
                }
            }
            GrpcStreamEvent::EarlyBatch { .. } => {
                // STRICT HONESTY INVARIANT: never emit TransactionStatus for unexecuted raw
                // shred transactions (which have unknown execution outcome).
            }
            GrpcStreamEvent::SpecDelta {
                slot,
                txs,
                accounts,
                ..
            } => {
                // STRICT SAFETY INVARIANT: speculative deltas only push to PROCESSED (0) subscribers,
                // and NEVER emit Unknown or fabricated "SpecExecutionFailed" transactions.
                if self.commitment != 0 {
                    return;
                }
                if !self.accounts.is_empty() && !accounts.is_empty() {
                    self.emit_accounts(accounts, tx);
                }
                if !self.txs.is_empty() && !txs.is_empty() {
                    for (idx, t) in txs.iter().enumerate() {
                        if crate::events::is_unexecuted_or_synthetic_tx(t) {
                            continue;
                        }
                        let mut matched = Vec::new();
                        for (name, f) in &self.txs {
                            if f.matches(&t.signature, t.is_vote, t.err.is_some(), &t.mentions) {
                                matched.push(name.clone());
                            }
                        }
                        if !matched.is_empty() {
                            let _ = tx.try_send(Ok(SubscribeUpdate {
                                filters: matched,
                                update_oneof: Some(
                                    subscribe_update::UpdateOneof::TransactionStatus(
                                        SubscribeUpdateTransactionStatus {
                                            slot: *slot,
                                            signature: t.signature.to_vec(),
                                            is_vote: t.is_vote,
                                            index: idx as u64,
                                        },
                                    ),
                                ),
                            }));
                        }
                    }
                }
            }
            GrpcStreamEvent::SpecRollback {
                slot,
                parent_slot,
                ..
            } => {
                if self.commitment != 0 || self.slots.is_empty() {
                    return;
                }
                let filters: Vec<String> = self.slots.iter().map(|(n, _)| n.clone()).collect();
                let _ = tx.try_send(Ok(SubscribeUpdate {
                    filters,
                    update_oneof: Some(subscribe_update::UpdateOneof::Slot(
                        SubscribeUpdateSlot {
                            slot: *slot,
                            parent: Some(*parent_slot),
                            status: 5, // SLOT_DEAD in yellowstone geyser.proto
                        },
                    )),
                }));
            }
            GrpcStreamEvent::ConfirmedBlock { block, txs } => {
                if !self.slots.is_empty() {
                    let filters: Vec<String> = self
                        .slots
                        .iter()
                        .filter(|(_, by_c)| !*by_c || self.commitment <= 1)
                        .map(|(n, _)| n.clone())
                        .collect();
                    if !filters.is_empty() {
                        let _ = tx.try_send(Ok(SubscribeUpdate {
                            filters,
                            update_oneof: Some(subscribe_update::UpdateOneof::Slot(
                                SubscribeUpdateSlot {
                                    slot: block.slot,
                                    parent: Some(block.parent_slot),
                                    status: 1, // CONFIRMED
                                },
                            )),
                        }));
                    }
                }
                if !self.blocks_meta.is_empty() {
                    let _ = tx.try_send(Ok(SubscribeUpdate {
                        filters: self.blocks_meta.clone(),
                        update_oneof: Some(subscribe_update::UpdateOneof::BlockMeta(
                            SubscribeUpdateBlockMeta {
                                slot: block.slot,
                                blockhash: block.blockhash.clone(),
                                parent_slot: block.parent_slot,
                                executed_transaction_count: block.tx_count as u64,
                            },
                        )),
                    }));
                }
                if !self.txs.is_empty() {
                    for (idx, t) in txs.iter().enumerate() {
                        if crate::events::is_unexecuted_or_synthetic_tx(t) {
                            continue;
                        }
                        let mut matched = Vec::new();
                        for (name, f) in &self.txs {
                            if f.matches(&t.signature, t.is_vote, t.err.is_some(), &t.mentions) {
                                matched.push(name.clone());
                            }
                        }
                        if !matched.is_empty() {
                            let _ = tx.try_send(Ok(SubscribeUpdate {
                                filters: matched,
                                update_oneof: Some(
                                    subscribe_update::UpdateOneof::TransactionStatus(
                                        SubscribeUpdateTransactionStatus {
                                            slot: t.slot,
                                            signature: t.signature.to_vec(),
                                            is_vote: t.is_vote,
                                            index: idx as u64,
                                        },
                                    ),
                                ),
                            }));
                        }
                    }
                }
            }
            GrpcStreamEvent::AccountUpdates { accounts } => {
                if !self.accounts.is_empty() {
                    self.emit_accounts(accounts, tx);
                }
            }
        }
    }

    fn emit_accounts(
        &self,
        accounts: &[crate::events::LiveAccountChange],
        tx: &mpsc::Sender<Result<SubscribeUpdate, Status>>,
    ) {
        for acct in accounts {
            let mut matched = Vec::new();
            for (name, f) in &self.accounts {
                if f.matches(&acct.pubkey, &acct.owner, &acct.data) {
                    matched.push(name.clone());
                }
            }
            if !matched.is_empty() {
                let _ = tx.try_send(Ok(SubscribeUpdate {
                    filters: matched,
                    update_oneof: Some(subscribe_update::UpdateOneof::Account(
                        SubscribeUpdateAccount {
                            account: Some(SubscribeUpdateAccountInfo {
                                pubkey: acct.pubkey.to_vec(),
                                lamports: acct.lamports,
                                owner: acct.owner.to_vec(),
                                executable: acct.executable,
                                rent_epoch: acct.rent_epoch,
                                data: acct.data.clone(),
                                write_version: acct.slot,
                            }),
                            slot: acct.slot,
                            is_startup: false,
                        },
                    )),
                }));
            }
        }
    }
}

// ---------------------------------------------------------------------------
// Tonic `geyser.Geyser` gRPC Service implementation
// ---------------------------------------------------------------------------

#[derive(Clone)]
pub struct BloodGeyserService {
    hub: Arc<SubscriptionHub>,
    rpc: Arc<RpcEngine>,
    auth_token: String,
}

impl BloodGeyserService {
    pub fn new(
        _db: Arc<StateDb>,
        hub: Arc<SubscriptionHub>,
        rpc: Arc<RpcEngine>,
        auth_token: String,
    ) -> Self {
        Self {
            hub,
            rpc,
            auth_token,
        }
    }

    fn check_auth<T>(&self, req: &Request<T>) -> Result<(), Status> {
        if self.auth_token.is_empty() {
            return Ok(());
        }
        let provided = req
            .metadata()
            .get("x-token")
            .and_then(|v| v.to_str().ok())
            .unwrap_or("");
        if subtle::ConstantTimeEq::ct_eq(provided.as_bytes(), self.auth_token.as_bytes()).into() {
            Ok(())
        } else {
            Err(Status::unauthenticated("invalid or missing x-token"))
        }
    }

    /// Asks our own JSON-RPC, so that both ways in always say the same. What it does not know
    /// exactly is an error here too.
    async fn ask(
        &self,
        method: &str,
        mut params: Vec<Value>,
        commitment: Option<i32>,
    ) -> Result<Value, Status> {
        let level = match commitment.unwrap_or(0) {
            0 => "processed",
            1 => "confirmed",
            2 => "finalized",
            other => {
                return Err(Status::invalid_argument(format!(
                    "unknown commitment level {other}"
                )))
            }
        };
        params.push(json!({ "commitment": level }));
        self.rpc
            .call(method, Value::Array(params))
            .await
            .map_err(|(code, message)| {
                if code == ERR_INVALID_PARAMS {
                    Status::invalid_argument(message)
                } else {
                    Status::unavailable(message)
                }
            })
    }
}

fn number(value: &Value) -> Result<u64, Status> {
    value
        .as_u64()
        .ok_or_else(|| Status::unavailable("the answer has no such number"))
}

impl NamedService for BloodGeyserService {
    const NAME: &'static str = GRPC_SERVICE_NAME;
}

struct SubscribeSvc(BloodGeyserService);
impl StreamingService<SubscribeRequest> for SubscribeSvc {
    type Response = SubscribeUpdate;
    type ResponseStream = ReceiverStream<Result<SubscribeUpdate, Status>>;
    type Future = Pin<Box<dyn Future<Output = Result<Response<Self::ResponseStream>, Status>> + Send>>;

    fn call(&mut self, request: Request<tonic::Streaming<SubscribeRequest>>) -> Self::Future {
        let svc = self.0.clone();
        Box::pin(async move {
            svc.check_auth(&request)?;
            let mut inbound = request.into_inner();
            let (out_tx, out_rx) = mpsc::channel::<Result<SubscribeUpdate, Status>>(GRPC_CLIENT_BUFFER);
            let mut grpc_rx = svc.hub.subscribe_grpc();

            tokio::spawn(async move {
                let mut active = ActiveSubscription::default();
                let mut _watch = svc.hub.watch_for_stream(active.watched());
                let mut ping_interval = tokio::time::interval(std::time::Duration::from_secs(15));
                ping_interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
                ping_interval.tick().await;

                loop {
                    tokio::select! {
                        biased;
                        maybe_req = inbound.next() => {
                            match maybe_req {
                                Some(Ok(req)) => {
                                    if let Some(ping) = req.ping {
                                        let _ = out_tx.try_send(Ok(SubscribeUpdate {
                                            filters: Vec::new(),
                                            update_oneof: Some(subscribe_update::UpdateOneof::Pong(
                                                SubscribeUpdatePong { id: ping.id },
                                            )),
                                        }));
                                    } else {
                                        active = ActiveSubscription::from_request(&req);
                                        _watch = svc.hub.watch_for_stream(active.watched());
                                    }
                                }
                                Some(Err(e)) => {
                                    debug!(error = %e, "yellowstone grpc client stream error");
                                    break;
                                }
                                None => break,
                            }
                        }
                        ev = grpc_rx.recv() => {
                            match ev {
                                Ok(event) => active.emit_event(&event, &out_tx),
                                Err(tokio::sync::broadcast::error::RecvError::Lagged(n)) => {
                                    debug!(lagged = n, "yellowstone grpc subscriber lagged");
                                }
                                Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
                            }
                        }
                        _ = ping_interval.tick() => {
                            if out_tx.try_send(Ok(SubscribeUpdate {
                                filters: Vec::new(),
                                update_oneof: Some(subscribe_update::UpdateOneof::Ping(
                                    SubscribeUpdatePing {},
                                )),
                            })).is_err() {
                                break;
                            }
                        }
                    }
                }
            });

            Ok(Response::new(ReceiverStream::new(out_rx)))
        })
    }
}

struct PingSvc(BloodGeyserService);
impl UnaryService<PingRequest> for PingSvc {
    type Response = PongResponse;
    type Future = Pin<Box<dyn Future<Output = Result<Response<Self::Response>, Status>> + Send>>;

    fn call(&mut self, request: Request<PingRequest>) -> Self::Future {
        let svc = self.0.clone();
        Box::pin(async move {
            svc.check_auth(&request)?;
            Ok(Response::new(PongResponse {
                count: request.into_inner().count,
            }))
        })
    }
}

struct GetSlotSvc(BloodGeyserService);
impl UnaryService<GetSlotRequest> for GetSlotSvc {
    type Response = GetSlotResponse;
    type Future = Pin<Box<dyn Future<Output = Result<Response<Self::Response>, Status>> + Send>>;

    fn call(&mut self, request: Request<GetSlotRequest>) -> Self::Future {
        let svc = self.0.clone();
        Box::pin(async move {
            svc.check_auth(&request)?;
            let commitment = request.into_inner().commitment;
            let slot = number(&svc.ask("getSlot", Vec::new(), commitment).await?)?;
            Ok(Response::new(GetSlotResponse { slot }))
        })
    }
}

struct GetBlockHeightSvc(BloodGeyserService);
impl UnaryService<GetBlockHeightRequest> for GetBlockHeightSvc {
    type Response = GetBlockHeightResponse;
    type Future = Pin<Box<dyn Future<Output = Result<Response<Self::Response>, Status>> + Send>>;

    fn call(&mut self, request: Request<GetBlockHeightRequest>) -> Self::Future {
        let svc = self.0.clone();
        Box::pin(async move {
            svc.check_auth(&request)?;
            let commitment = request.into_inner().commitment;
            let block_height = number(&svc.ask("getBlockHeight", Vec::new(), commitment).await?)?;
            Ok(Response::new(GetBlockHeightResponse { block_height }))
        })
    }
}

struct GetLatestBlockhashSvc(BloodGeyserService);
impl UnaryService<GetLatestBlockhashRequest> for GetLatestBlockhashSvc {
    type Response = GetLatestBlockhashResponse;
    type Future = Pin<Box<dyn Future<Output = Result<Response<Self::Response>, Status>> + Send>>;

    fn call(&mut self, request: Request<GetLatestBlockhashRequest>) -> Self::Future {
        let svc = self.0.clone();
        Box::pin(async move {
            svc.check_auth(&request)?;
            let commitment = request.into_inner().commitment;
            let latest = svc.ask("getLatestBlockhash", Vec::new(), commitment).await?;
            let value = &latest["value"];
            Ok(Response::new(GetLatestBlockhashResponse {
                slot: number(&latest["context"]["slot"])?,
                blockhash: value["blockhash"]
                    .as_str()
                    .ok_or_else(|| Status::unavailable("the answer has no blockhash"))?
                    .to_string(),
                last_valid_block_height: number(&value["lastValidBlockHeight"])?,
            }))
        })
    }
}

struct IsBlockhashValidSvc(BloodGeyserService);
impl UnaryService<IsBlockhashValidRequest> for IsBlockhashValidSvc {
    type Response = IsBlockhashValidResponse;
    type Future = Pin<Box<dyn Future<Output = Result<Response<Self::Response>, Status>> + Send>>;

    fn call(&mut self, request: Request<IsBlockhashValidRequest>) -> Self::Future {
        let svc = self.0.clone();
        Box::pin(async move {
            svc.check_auth(&request)?;
            let IsBlockhashValidRequest {
                blockhash,
                commitment,
            } = request.into_inner();
            let answer = svc
                .ask("isBlockhashValid", vec![json!(blockhash)], commitment)
                .await?;
            Ok(Response::new(IsBlockhashValidResponse {
                slot: number(&answer["context"]["slot"])?,
                valid: answer["value"]
                    .as_bool()
                    .ok_or_else(|| Status::unavailable("the answer does not say"))?,
            }))
        })
    }
}

struct GetVersionSvc(BloodGeyserService);
impl UnaryService<GetVersionRequest> for GetVersionSvc {
    type Response = GetVersionResponse;
    type Future = Pin<Box<dyn Future<Output = Result<Response<Self::Response>, Status>> + Send>>;

    fn call(&mut self, request: Request<GetVersionRequest>) -> Self::Future {
        let svc = self.0.clone();
        Box::pin(async move {
            svc.check_auth(&request)?;
            Ok(Response::new(GetVersionResponse {
                version: r#"{"version":{"package":"blood-state-yellowstone-grpc","version":"1.0.0","proto":"yellowstone-grpc-v1","solana":"2.3.0-blood"}}"#.to_string(),
            }))
        })
    }
}

impl Service<http::Request<BoxBody>> for BloodGeyserService {
    type Response = http::Response<BoxBody>;
    type Error = Infallible;
    type Future = Pin<Box<dyn Future<Output = Result<Self::Response, Self::Error>> + Send>>;

    fn poll_ready(&mut self, _cx: &mut TaskContext<'_>) -> Poll<Result<(), Self::Error>> {
        Poll::Ready(Ok(()))
    }

    fn call(&mut self, req: http::Request<BoxBody>) -> Self::Future {
        let svc = self.clone();
        match req.uri().path() {
            "/geyser.Geyser/Subscribe" => Box::pin(async move {
                let mut grpc = Grpc::new(ProstCodec::default());
                Ok(grpc.streaming(SubscribeSvc(svc), req).await)
            }),
            "/geyser.Geyser/Ping" => Box::pin(async move {
                let mut grpc = Grpc::new(ProstCodec::default());
                Ok(grpc.unary(PingSvc(svc), req).await)
            }),
            "/geyser.Geyser/GetSlot" => Box::pin(async move {
                let mut grpc = Grpc::new(ProstCodec::default());
                Ok(grpc.unary(GetSlotSvc(svc), req).await)
            }),
            "/geyser.Geyser/GetBlockHeight" => Box::pin(async move {
                let mut grpc = Grpc::new(ProstCodec::default());
                Ok(grpc.unary(GetBlockHeightSvc(svc), req).await)
            }),
            "/geyser.Geyser/GetLatestBlockhash" => Box::pin(async move {
                let mut grpc = Grpc::new(ProstCodec::default());
                Ok(grpc.unary(GetLatestBlockhashSvc(svc), req).await)
            }),
            "/geyser.Geyser/IsBlockhashValid" => Box::pin(async move {
                let mut grpc = Grpc::new(ProstCodec::default());
                Ok(grpc.unary(IsBlockhashValidSvc(svc), req).await)
            }),
            "/geyser.Geyser/GetVersion" => Box::pin(async move {
                let mut grpc = Grpc::new(ProstCodec::default());
                Ok(grpc.unary(GetVersionSvc(svc), req).await)
            }),
            _ => Box::pin(async move {
                Ok(Status::unimplemented("unknown geyser.Geyser method").into_http())
            }),
        }
    }
}

/// Drop-in Jito ShredStream (`shredstream.ShredstreamProxy`) gRPC service mounted alongside
/// `geyser.Geyser` on the same HTTP/2 listener (`/run/bloodclient/grpc.sock`).
#[derive(Clone)]
pub struct BloodShredstreamService {
    db: Arc<StateDb>,
    hub: Arc<SubscriptionHub>,
    auth_token: String,
    sub_sem: Arc<Semaphore>,
}

impl BloodShredstreamService {
    pub fn new(
        db: Arc<StateDb>,
        hub: Arc<SubscriptionHub>,
        auth_token: String,
        max_subs: usize,
    ) -> Self {
        let cap = max_subs.max(1);
        hub.set_shredstream_max_subs(cap);
        Self {
            db,
            hub,
            auth_token,
            sub_sem: Arc::new(Semaphore::new(cap)),
        }
    }

    pub fn max_subs_from_env() -> usize {
        std::env::var("STATE_SHREDSTREAM_MAX_SUBS")
            .ok()
            .and_then(|v| v.trim().parse::<usize>().ok())
            .filter(|&n| n > 0)
            .unwrap_or(DEFAULT_SHREDSTREAM_MAX_SUBS)
    }

    fn check_auth<T>(&self, req: &Request<T>) -> Result<(), Status> {
        if self.auth_token.is_empty() {
            return Ok(());
        }
        let provided = req
            .metadata()
            .get("x-token")
            .and_then(|v| v.to_str().ok())
            .unwrap_or("");
        if subtle::ConstantTimeEq::ct_eq(provided.as_bytes(), self.auth_token.as_bytes()).into() {
            Ok(())
        } else {
            Err(Status::unauthenticated("invalid or missing x-token"))
        }
    }

    fn parse_program_filter<T>(req: &Request<T>) -> Result<Option<HashSet<[u8; 32]>>, Status> {
        let Some(raw_val) = req.metadata().get("x-blood-program-filter") else {
            return Ok(None);
        };
        let text = raw_val.to_str().map_err(|_| {
            Status::invalid_argument("x-blood-program-filter header must be valid ASCII")
        })?;
        let mut set = HashSet::new();
        for tok in text.split(',').map(str::trim).filter(|s| !s.is_empty()) {
            if set.len() >= MAX_SHREDSTREAM_PROGRAM_FILTERS {
                return Err(Status::invalid_argument(format!(
                    "x-blood-program-filter exceeds max {MAX_SHREDSTREAM_PROGRAM_FILTERS} programs"
                )));
            }
            let pk = decode_pubkey(tok).ok_or_else(|| {
                Status::invalid_argument(format!(
                    "invalid base58 pubkey in x-blood-program-filter: {tok}"
                ))
            })?;
            set.insert(pk);
        }
        if set.is_empty() {
            Ok(None)
        } else {
            Ok(Some(set))
        }
    }
}

struct ShredSubscriberGuard {
    hub: Arc<SubscriptionHub>,
    _permit: OwnedSemaphorePermit,
}

impl Drop for ShredSubscriberGuard {
    fn drop(&mut self) {
        self.hub.dec_shred_subs();
    }
}

impl NamedService for BloodShredstreamService {
    const NAME: &'static str = SHREDSTREAM_SERVICE_NAME;
}

struct SubscribeEntriesSvc(BloodShredstreamService);
impl ServerStreamingService<SubscribeEntriesRequest> for SubscribeEntriesSvc {
    type Response = ShredstreamEntry;
    type ResponseStream = ReceiverStream<Result<ShredstreamEntry, Status>>;
    type Future =
        Pin<Box<dyn Future<Output = Result<Response<Self::ResponseStream>, Status>> + Send>>;

    fn call(&mut self, request: Request<SubscribeEntriesRequest>) -> Self::Future {
        let svc = self.0.clone();
        Box::pin(async move {
            svc.check_auth(&request)?;
            let program_filter = BloodShredstreamService::parse_program_filter(&request)?;
            let permit = Arc::clone(&svc.sub_sem)
                .try_acquire_owned()
                .map_err(|_| {
                    Status::resource_exhausted(
                        "max concurrent ShredStream subscribers reached; try again later",
                    )
                })?;

            svc.hub.inc_shred_subs();
            let guard = ShredSubscriberGuard {
                hub: Arc::clone(&svc.hub),
                _permit: permit,
            };

            let (out_tx, out_rx) =
                mpsc::channel::<Result<ShredstreamEntry, Status>>(SHREDSTREAM_CLIENT_BUFFER);
            let mut shred_rx = svc.hub.subscribe_shreds();
            let db = Arc::clone(&svc.db);
            let hub = Arc::clone(&svc.hub);

            tokio::spawn(async move {
                let _guard = guard;
                loop {
                    tokio::select! {
                        biased;
                        _ = out_tx.closed() => break,
                        ev = shred_rx.recv() => {
                            match ev {
                                Ok(batch) => {
                                    let payload_bytes = match program_filter {
                                        None => batch.entries_bytes.clone(),
                                        Some(ref filter) => {
                                            match filter_bincode_entries_by_programs(
                                                &batch.entries_bytes,
                                                filter,
                                                Some(db.as_ref()),
                                            ) {
                                                Some(filtered) => filtered,
                                                None => continue,
                                            }
                                        }
                                    };
                                    let msg = ShredstreamEntry {
                                        slot: batch.slot,
                                        entries: payload_bytes,
                                    };
                                    // Strict non-blocking drop-on-lag so slow egress never saturates NIC.
                                    match out_tx.try_send(Ok(msg)) {
                                        Ok(()) => {}
                                        Err(mpsc::error::TrySendError::Full(_)) => {
                                            hub.inc_shred_dropped(1);
                                        }
                                        Err(mpsc::error::TrySendError::Closed(_)) => break,
                                    }
                                }
                                Err(tokio::sync::broadcast::error::RecvError::Lagged(n)) => {
                                    hub.inc_shred_dropped(n);
                                    debug!(lagged = n, "shredstream subscriber lagged; dropped batches");
                                }
                                Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
                            }
                        }
                    }
                }
            });

            Ok(Response::new(ReceiverStream::new(out_rx)))
        })
    }
}

impl Service<http::Request<BoxBody>> for BloodShredstreamService {
    type Response = http::Response<BoxBody>;
    type Error = Infallible;
    type Future = Pin<Box<dyn Future<Output = Result<Self::Response, Self::Error>> + Send>>;

    fn poll_ready(&mut self, _cx: &mut TaskContext<'_>) -> Poll<Result<(), Self::Error>> {
        Poll::Ready(Ok(()))
    }

    fn call(&mut self, req: http::Request<BoxBody>) -> Self::Future {
        let svc = self.clone();
        match req.uri().path() {
            "/shredstream.ShredstreamProxy/SubscribeEntries" => Box::pin(async move {
                let mut grpc = Grpc::new(ProstCodec::default());
                Ok(grpc.server_streaming(SubscribeEntriesSvc(svc), req).await)
            }),
            _ => Box::pin(async move {
                Ok(Status::unimplemented("unknown shredstream.ShredstreamProxy method").into_http())
            }),
        }
    }
}

/// Serves both Yellowstone Dragon's Mouth (`geyser.Geyser`) and drop-in ShredStream
/// (`shredstream.ShredstreamProxy`) over a single Unix domain socket (`0666`) behind Caddy h2c TLS.
#[cfg(unix)]
pub async fn serve_grpc_unix(
    socket_path: &std::path::Path,
    geyser_service: BloodGeyserService,
    shredstream_service: BloodShredstreamService,
    mut shutdown_rx: tokio::sync::watch::Receiver<bool>,
) -> Result<()> {
    use std::os::unix::fs::PermissionsExt;
    use tokio_stream::wrappers::UnixListenerStream;

    if let Some(parent) = socket_path.parent() {
        if !parent.as_os_str().is_empty() {
            std::fs::create_dir_all(parent)?;
        }
    }
    match std::fs::remove_file(socket_path) {
        Ok(()) => {}
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(e) => return Err(e.into()),
    }
    let uds = tokio::net::UnixListener::bind(socket_path)
        .with_context(|| format!("failed to bind gRPC unix socket {}", socket_path.display()))?;
    std::fs::set_permissions(socket_path, std::fs::Permissions::from_mode(0o666))?;

    info!(
        socket = %socket_path.display(),
        "Yellowstone gRPC + ShredStream Proxy listening on Unix socket"
    );

    let incoming = UnixListenerStream::new(uds);
    tonic::transport::Server::builder()
        .add_service(geyser_service)
        .add_service(shredstream_service)
        .serve_with_incoming_shutdown(incoming, async move {
            let _ = shutdown_rx.wait_for(|&v| v).await;
        })
        .await
        .context("gRPC Unix server exited with error")?;

    let _ = std::fs::remove_file(socket_path);
    Ok(())
}

/// Serves both Yellowstone Dragon's Mouth (`geyser.Geyser`) and drop-in ShredStream
/// (`shredstream.ShredstreamProxy`) over TCP (`STATE_GRPC_ADDR`, e.g. `127.0.0.1:10000`).
pub async fn serve_grpc_tcp(
    addr: std::net::SocketAddr,
    geyser_service: BloodGeyserService,
    shredstream_service: BloodShredstreamService,
    mut shutdown_rx: tokio::sync::watch::Receiver<bool>,
) -> Result<()> {
    info!(
        addr = %addr,
        "Yellowstone gRPC + ShredStream Proxy listening on TCP"
    );
    tonic::transport::Server::builder()
        .tcp_nodelay(true)
        .add_service(geyser_service)
        .add_service(shredstream_service)
        .serve_with_shutdown(addr, async move {
            let _ = shutdown_rx.wait_for(|&v| v).await;
        })
        .await
        .context("gRPC TCP server exited with error")
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::events::{EarlyTxEvent, LiveAccountChange, LiveBlockEvent};
    use crate::jito::{JitoConfig, JitoRelay};
    use crate::patience::LONG;
    use crate::schedule::ScheduleManager;
    use crate::types::{encode_pubkey, StoredBlock};
    use tempfile::tempdir;
    use tokio::net::TcpListener;
    use tokio_stream::wrappers::TcpListenerStream;

    /// A ping is answered after everything that was asked before it. So the filters of the stream are in place then.
    async fn has_its_filters(
        asks: &mpsc::Sender<SubscribeRequest>,
        stream: &mut tonic::Streaming<SubscribeUpdate>,
    ) {
        let ping = Some(SubscribeRequestPing { id: 7 });
        asks.send(SubscribeRequest { ping, ..SubscribeRequest::default() }).await.unwrap();
        let answer = tokio::time::timeout(LONG, stream.next()).await.unwrap().unwrap().unwrap();
        let pong = subscribe_update::UpdateOneof::Pong(SubscribeUpdatePong { id: 7 });
        assert_eq!(answer.update_oneof, Some(pong));
    }

    /// What the JSON-RPC does not know is an error here too: no slot in the place of a height, and
    /// no blockhash that there never was.
    #[tokio::test]
    async fn unary_answers_are_the_ones_of_the_json_rpc() {
        let hash = encode_pubkey(&[0x57; 32]);
        let node = {
            let (live, latest, valid) = (hash.clone(), hash.clone(), hash.clone());
            axum::Router::new()
                .route(
                    "/live",
                    axum::routing::get(move || async move {
                        axum::Json(json!({
                            "slot": 487_800_009u64, "blockHeight": 465_100_009u64, "blockhash": live,
                        }))
                    }),
                )
                .route(
                    "/blockhash",
                    axum::routing::get(move || async move {
                        axum::Json(json!({
                            "slot": 487_800_009u64, "blockhash": latest,
                            "blockHeight": 465_100_009u64, "lastValidBlockHeight": 465_100_159u64,
                        }))
                    }),
                )
                .route(
                    "/blockhash/:hash",
                    axum::routing::get(move |asked: axum::extract::Path<String>| async move {
                        axum::Json(json!({ "slot": 487_800_009u64, "valid": asked.0 == valid }))
                    }),
                )
        };
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let node_url = format!("http://{}", listener.local_addr().unwrap());
        tokio::spawn(async move { axum::serve(listener, node).await });

        let mut answered = 0;
        for url in [node_url, String::new()] {
            let dir = tempdir().unwrap();
            let db = Arc::new(StateDb::open(dir.path(), 16).unwrap());
            let rpc = Arc::new(RpcEngine::new(
                Arc::clone(&db),
                Arc::new(JitoRelay::new(JitoConfig::default()).unwrap()),
                Arc::new(ScheduleManager::new()),
                url,
                String::new(),
            ));
            let hub = Arc::new(SubscriptionHub::new());
            let svc = BloodGeyserService::new(db, hub, Arc::clone(&rpc), String::new());
            for commitment in [None, Some(1), Some(2)] {
                let level = ["processed", "confirmed", "finalized"][commitment.unwrap_or(0) as usize];
                let config = json!({ "commitment": level });

                let ours = GetSlotSvc(svc.clone())
                    .call(Request::new(GetSlotRequest { commitment }))
                    .await
                    .map(|r| json!(r.into_inner().slot));
                let json = rpc.call("getSlot", json!([config])).await;
                assert_eq!(ours.ok(), json.ok());

                let ours = GetBlockHeightSvc(svc.clone())
                    .call(Request::new(GetBlockHeightRequest { commitment }))
                    .await
                    .map(|r| json!(r.into_inner().block_height));
                let json = rpc.call("getBlockHeight", json!([config])).await;
                assert_eq!(ours.ok(), json.ok());

                let ours = GetLatestBlockhashSvc(svc.clone())
                    .call(Request::new(GetLatestBlockhashRequest { commitment }))
                    .await
                    .map(|r| r.into_inner())
                    .map(|r| (json!(r.slot), json!(r.blockhash), json!(r.last_valid_block_height)));
                let json = rpc.call("getLatestBlockhash", json!([config])).await.map(|r| {
                    let value = &r["value"];
                    let height = &value["lastValidBlockHeight"];
                    (r["context"]["slot"].clone(), value["blockhash"].clone(), height.clone())
                });
                answered += usize::from(json.is_ok());
                assert_eq!(ours.ok(), json.ok());

                for (blockhash, valid) in [(&hash, true), (&encode_pubkey(&[0x58; 32]), false)] {
                    let ours = IsBlockhashValidSvc(svc.clone())
                        .call(Request::new(IsBlockhashValidRequest {
                            blockhash: blockhash.clone(),
                            commitment,
                        }))
                        .await
                        .map(|r| r.into_inner())
                        .map(|r| (json!(r.slot), json!(r.valid)));
                    let json = rpc.call("isBlockhashValid", json!([blockhash, config])).await;
                    let json = json.map(|r| (r["context"]["slot"].clone(), r["value"].clone()));
                    if let Ok((_, said)) = &json {
                        assert_eq!(said, &json!(valid));
                    }
                    assert_eq!(ours.ok(), json.ok());
                }
            }

            let odd = GetSlotRequest { commitment: Some(7) };
            let status = GetSlotSvc(svc.clone()).call(Request::new(odd)).await.unwrap_err();
            assert_eq!(status.code(), tonic::Code::InvalidArgument);
        }
        assert!(answered > 0, "the test must have seen a blockhash");
    }

    #[tokio::test]
    async fn yellowstone_grpc_unary_and_live_subscribe_stream_roundtrip() {
        let dir = tempdir().unwrap();
        let db = Arc::new(StateDb::open(dir.path(), 64).unwrap());
        db.put_block_and_txs(
            &StoredBlock {
                slot: 487_800_001,
                parent_slot: 487_800_000,
                blockhash: encode_pubkey(&[0x55u8; 32]),
                block_time: 1_798_586_000,
                tx_count: 12,
                signatures: Vec::new(),
            },
            &[],
        )
        .unwrap();

        let hub = Arc::new(SubscriptionHub::new());
        let jito = Arc::new(JitoRelay::new(JitoConfig::default()).unwrap());
        let schedule = Arc::new(ScheduleManager::new());
        let rpc = Arc::new(RpcEngine::new(
            Arc::clone(&db),
            jito,
            schedule,
            String::new(),
            String::new(),
        ));
        let svc = BloodGeyserService::new(
            Arc::clone(&db),
            Arc::clone(&hub),
            Arc::clone(&rpc),
            String::new(),
        );

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let (tx_stop, mut rx_stop) = tokio::sync::watch::channel(false);

        let srv = tokio::spawn(async move {
            tonic::transport::Server::builder()
                .add_service(svc)
                .serve_with_incoming_shutdown(TcpListenerStream::new(listener), async move {
                    let _ = rx_stop.wait_for(|&v| v).await;
                })
                .await
                .unwrap();
        });

        let channel = tonic::transport::Endpoint::from_shared(format!("http://{addr}"))
            .unwrap()
            .connect()
            .await
            .unwrap();

        // 1. Unary Ping + GetSlot + GetLatestBlockhash + GetVersion
        let mut client = tonic::client::Grpc::new(channel.clone());
        client.ready().await.unwrap();
        let pong: PongResponse = client
            .unary(
                Request::new(PingRequest { count: 7 }),
                http::uri::PathAndQuery::from_static("/geyser.Geyser/Ping"),
                ProstCodec::default(),
            )
            .await
            .unwrap()
            .into_inner();
        assert_eq!(pong.count, 7);

        client.ready().await.unwrap();
        let slot_res: GetSlotResponse = client
            .unary(
                Request::new(GetSlotRequest { commitment: Some(1) }),
                http::uri::PathAndQuery::from_static("/geyser.Geyser/GetSlot"),
                ProstCodec::default(),
            )
            .await
            .unwrap()
            .into_inner();
        assert_eq!(slot_res.slot, 487_800_001);

        client.ready().await.unwrap();
        let bh_res: Result<Response<GetLatestBlockhashResponse>, Status> = client
            .unary(
                Request::new(GetLatestBlockhashRequest { commitment: Some(1) }),
                http::uri::PathAndQuery::from_static("/geyser.Geyser/GetLatestBlockhash"),
                ProstCodec::default(),
            )
            .await;
        let json = rpc
            .call("getLatestBlockhash", json!([{ "commitment": "confirmed" }]))
            .await;
        assert_eq!(
            bh_res.ok().map(|r| json!(r.into_inner().blockhash)),
            json.ok().map(|r| r["value"]["blockhash"].clone())
        );

        // 2. Bidirectional Subscribe streaming PROCESSED early slot + CONFIRMED account update
        let (sub_tx, sub_rx) = mpsc::channel::<SubscribeRequest>(8);
        let watched_owner = [0xABu8; 32];
        let mut slots_map = HashMap::new();
        slots_map.insert(
            "s".to_string(),
            SubscribeRequestFilterSlots {
                filter_by_commitment: Some(false),
            },
        );
        let mut accts_map = HashMap::new();
        accts_map.insert(
            "a".to_string(),
            SubscribeRequestFilterAccounts {
                account: Vec::new(),
                owner: vec![encode_pubkey(&watched_owner)],
                filters: Vec::new(),
            },
        );
        sub_tx
            .send(SubscribeRequest {
                accounts: accts_map,
                slots: slots_map,
                transactions: HashMap::new(),
                transactions_status: HashMap::new(),
                blocks: HashMap::new(),
                blocks_meta: HashMap::new(),
                commitment: Some(0), // PROCESSED
                ping: None,
            })
            .await
            .unwrap();

        client.ready().await.unwrap();
        let mut stream = client
            .streaming::<_, SubscribeRequest, SubscribeUpdate, _>(
                Request::new(ReceiverStream::new(sub_rx)),
                http::uri::PathAndQuery::from_static("/geyser.Geyser/Subscribe"),
                ProstCodec::default(),
            )
            .await
            .unwrap()
            .into_inner();

        has_its_filters(&sub_tx, &mut stream).await;
        assert_eq!(hub.watched().programs, HashSet::from([watched_owner]));
        hub.publish_early_slot(487_800_002, 487_800_001);
        hub.publish_block(
            &LiveBlockEvent {
                slot: 487_800_002,
                parent_slot: 487_800_001,
                blockhash: encode_pubkey(&[0x66u8; 32]),
                block_time: 1_798_586_001,
                tx_count: 1,
                signatures: Vec::new(),
            },
            &[],
        );
        hub.publish_accounts(&[LiveAccountChange {
            pubkey: [0xCDu8; 32],
            slot: 487_800_002,
            lamports: 9_999,
            owner: watched_owner,
            executable: false,
            rent_epoch: 0,
            data: vec![1, 2, 3, 4],
        }]);
        let _ = EarlyTxEvent {
            signature: String::new(),
            account_keys: Vec::new(),
            program_ids: Vec::new(),
            logs: Vec::new(),
        };

        let u1 = tokio::time::timeout(LONG, stream.next())
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        match u1.update_oneof {
            Some(subscribe_update::UpdateOneof::Slot(s)) => {
                assert_eq!(s.slot, 487_800_002);
                assert_eq!(s.status, 0); // PROCESSED
            }
            other => panic!("expected PROCESSED slot update, got {other:?}"),
        }

        // Next two updates: CONFIRMED slot + matching Account update.
        let mut saw_acct = false;
        for _ in 0..3 {
            if let Ok(Some(Ok(u))) =
                tokio::time::timeout(LONG, stream.next()).await
            {
                if let Some(subscribe_update::UpdateOneof::Account(a)) = u.update_oneof {
                    assert_eq!(a.slot, 487_800_002);
                    assert_eq!(a.account.unwrap().lamports, 9_999);
                    saw_acct = true;
                    break;
                }
            }
        }
        assert!(saw_acct, "expected matching Yellowstone gRPC account update");

        drop(sub_tx);
        drop(stream);
        // Nobody watches any more when the stream is gone.
        for _ in 0..200 {
            if hub.watched().programs.is_empty() {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
        assert!(hub.watched().programs.is_empty());
        drop(client);
        drop(channel);
        let _ = tx_stop.send(true);
        let _ = tokio::time::timeout(std::time::Duration::from_secs(2), srv).await;
    }

    fn build_test_legacy_tx(sig_byte: u8, payer: [u8; 32], dest: [u8; 32], prog: [u8; 32]) -> Vec<u8> {
        let mut raw = Vec::new();
        raw.push(1); // 1 signature
        raw.extend_from_slice(&[sig_byte; 64]);
        raw.push(1); // num_required_signatures
        raw.push(0); // num_readonly_signed
        raw.push(1); // num_readonly_unsigned
        raw.push(3); // 3 static keys
        raw.extend_from_slice(&payer);
        raw.extend_from_slice(&dest);
        raw.extend_from_slice(&prog);
        raw.extend_from_slice(&[0xEEu8; 32]); // blockhash
        raw.push(1); // 1 instruction
        raw.push(2); // program_id_index
        raw.push(2); // 2 accounts
        raw.push(0);
        raw.push(1);
        raw.push(4); // 4B data
        raw.extend_from_slice(&[1, 2, 3, 4]);
        raw
    }

    fn encode_bincode_entries(entries: &[(u64, [u8; 32], Vec<Vec<u8>>)]) -> Vec<u8> {
        let mut out = Vec::new();
        out.extend_from_slice(&(entries.len() as u64).to_le_bytes());
        for (num_hashes, hash, txs) in entries {
            out.extend_from_slice(&num_hashes.to_le_bytes());
            out.extend_from_slice(hash);
            out.extend_from_slice(&(txs.len() as u64).to_le_bytes());
            for tx in txs {
                out.extend_from_slice(tx);
            }
        }
        out
    }

    #[test]
    fn bincode_vec_entry_parsing_and_program_filter_saves_bandwidth() {
        use crate::solana::{count_bincode_entries_and_txs, parse_bincode_entries};

        let payer = [0x01; 32];
        let dest = [0x02; 32];
        let target_prog = [0xAA; 32];
        let noise_prog = [0xBB; 32];

        let target_tx = build_test_legacy_tx(0x11, payer, dest, target_prog);
        let mut noise_txs = Vec::new();
        for i in 0..9u8 {
            noise_txs.push(build_test_legacy_tx(0x20 + i, payer, dest, noise_prog));
        }

        // Entry 0: pure tick (0 txs); Entry 1: 9 noise txs + 1 target tx; Entry 2: 2 noise txs.
        let mut entry1_txs = noise_txs.clone();
        entry1_txs.push(target_tx.clone());
        let raw_entries = encode_bincode_entries(&[
            (64, [0x01; 32], Vec::new()),
            (12, [0x02; 32], entry1_txs),
            (8, [0x03; 32], vec![noise_txs[0].clone(), noise_txs[1].clone()]),
        ]);

        assert_eq!(count_bincode_entries_and_txs(&raw_entries), (3, 12));
        let parsed = parse_bincode_entries(&raw_entries).expect("valid bincode Vec<Entry>");
        assert_eq!(parsed.len(), 3);
        assert_eq!(parsed[0].txs.len(), 0);
        assert_eq!(parsed[1].txs.len(), 10);
        assert_eq!(parsed[2].txs.len(), 2);

        let mut filter = HashSet::new();
        filter.insert(target_prog);
        let filtered = filter_bincode_entries_by_programs(&raw_entries, &filter, None)
            .expect("matching entry present");
        let reparsed = parse_bincode_entries(&filtered).expect("valid filtered bincode Vec<Entry>");
        assert_eq!(reparsed.len(), 1);
        assert_eq!(reparsed[0].num_hashes, 12);
        assert_eq!(reparsed[0].hash, [0x02; 32]);
        assert_eq!(reparsed[0].txs, vec![target_tx.as_slice()]);
        // Bandwidth reduction > 85% (1 kept tx out of 12 + tick & empty entries dropped).
        assert!(
            filtered.len() * 100 < raw_entries.len() * 20,
            "expected >80% bandwidth reduction: filtered={} raw={}",
            filtered.len(),
            raw_entries.len()
        );

        // Non-matching program returns None (entire frame skipped).
        let mut miss = HashSet::new();
        miss.insert([0xFF; 32]);
        assert!(filter_bincode_entries_by_programs(&raw_entries, &miss, None).is_none());
    }

    #[tokio::test]
    async fn shredstream_grpc_http2_roundtrip_filter_and_max_subs_cap() {
        let dir = tempdir().unwrap();
        let db = Arc::new(StateDb::open(dir.path(), 64).unwrap());
        let hub = Arc::new(SubscriptionHub::new());
        let jito = Arc::new(JitoRelay::new(JitoConfig::default()).unwrap());
        let schedule = Arc::new(ScheduleManager::new());
        let rpc = Arc::new(RpcEngine::new(
            Arc::clone(&db),
            jito,
            schedule,
            String::new(),
            String::new(),
        ));
        let geyser_svc =
            BloodGeyserService::new(Arc::clone(&db), Arc::clone(&hub), rpc, String::new());
        // Cap max concurrent ShredStream subscribers at 2 so we verify 3rd is rejected cleanly.
        let shred_svc =
            BloodShredstreamService::new(Arc::clone(&db), Arc::clone(&hub), String::new(), 2);

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let (tx_stop, mut rx_stop) = tokio::sync::watch::channel(false);

        let srv = tokio::spawn(async move {
            tonic::transport::Server::builder()
                .add_service(geyser_svc)
                .add_service(shred_svc)
                .serve_with_incoming_shutdown(TcpListenerStream::new(listener), async move {
                    let _ = rx_stop.wait_for(|&v| v).await;
                })
                .await
                .unwrap();
        });

        let channel = tonic::transport::Endpoint::from_shared(format!("http://{addr}"))
            .unwrap()
            .connect()
            .await
            .unwrap();

        let payer = [0x01; 32];
        let dest = [0x02; 32];
        let target_prog = [0xDD; 32];
        let other_prog = [0xEE; 32];

        // Subscriber 1: unfiltered drop-in Jito ShredStream client.
        let mut c1 = tonic::client::Grpc::new(channel.clone());
        c1.ready().await.unwrap();
        let mut stream1 = c1
            .server_streaming::<SubscribeEntriesRequest, ShredstreamEntry, _>(
                Request::new(SubscribeEntriesRequest {}),
                http::uri::PathAndQuery::from_static(
                    "/shredstream.ShredstreamProxy/SubscribeEntries",
                ),
                ProstCodec::default(),
            )
            .await
            .unwrap()
            .into_inner();

        // Subscriber 2: server-side `x-blood-program-filter` client watching `target_prog`.
        let mut c2 = tonic::client::Grpc::new(channel.clone());
        c2.ready().await.unwrap();
        let mut req2 = Request::new(SubscribeEntriesRequest {});
        req2.metadata_mut().insert(
            "x-blood-program-filter",
            tonic::metadata::MetadataValue::try_from(encode_pubkey(&target_prog)).unwrap(),
        );
        let mut stream2 = c2
            .server_streaming::<SubscribeEntriesRequest, ShredstreamEntry, _>(
                req2,
                http::uri::PathAndQuery::from_static(
                    "/shredstream.ShredstreamProxy/SubscribeEntries",
                ),
                ProstCodec::default(),
            )
            .await
            .unwrap()
            .into_inner();

        // Subscriber 3: exceeds max_subs=2 -> immediate RESOURCE_EXHAUSTED!
        let mut c3 = tonic::client::Grpc::new(channel.clone());
        c3.ready().await.unwrap();
        let err3 = c3
            .server_streaming::<SubscribeEntriesRequest, ShredstreamEntry, _>(
                Request::new(SubscribeEntriesRequest {}),
                http::uri::PathAndQuery::from_static(
                    "/shredstream.ShredstreamProxy/SubscribeEntries",
                ),
                ProstCodec::default(),
            )
            .await
            .unwrap_err();
        assert_eq!(err3.code(), tonic::Code::ResourceExhausted);

        let tx_other = build_test_legacy_tx(0x01, payer, dest, other_prog);
        let tx_target = build_test_legacy_tx(0x02, payer, dest, target_prog);

        // Batch 1 (slot 9001): ONLY other_prog -> stream1 gets it, stream2 skips it completely!
        let batch1 = encode_bincode_entries(&[(5, [0x11; 32], vec![tx_other.clone()])]);
        hub.publish_shred_entries(9001, 9000, 0, 0, 0b010, 1_000, 2_000, batch1.clone());

        // Batch 2 (slot 9002): other_prog + target_prog -> stream1 gets both, stream2 gets ONLY target_prog!
        let batch2 = encode_bincode_entries(&[(9, [0x22; 32], vec![tx_other, tx_target.clone()])]);
        hub.publish_shred_entries(9002, 9001, 1, 1, 0b111, 3_000, 4_000, batch2.clone());

        let m1_a = tokio::time::timeout(LONG, stream1.next())
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        assert_eq!(m1_a.slot, 9001);
        assert_eq!(m1_a.entries, batch1);

        let m1_b = tokio::time::timeout(LONG, stream1.next())
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        assert_eq!(m1_b.slot, 9002);
        assert_eq!(m1_b.entries, batch2);

        // stream2 MUST skip slot 9001 and receive only the filtered slot 9002 entry with tx_target!
        let m2 = tokio::time::timeout(LONG, stream2.next())
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        assert_eq!(m2.slot, 9002);
        let parsed2 = crate::solana::parse_bincode_entries(&m2.entries).unwrap();
        assert_eq!(parsed2.len(), 1);
        assert_eq!(parsed2[0].txs, vec![tx_target.as_slice()]);

        // Also verify Yellowstone gRPC PROCESSED receives SpecDelta account updates on the same server,
        // while a CONFIRMED subscriber strictly ignores speculative deltas!
        let mut c_geyser = tonic::client::Grpc::new(channel.clone());
        let (sub_tx, sub_rx) = mpsc::channel::<SubscribeRequest>(4);
        let spec_owner = [0x77u8; 32];
        let mut accts = HashMap::new();
        accts.insert(
            "spec".to_string(),
            SubscribeRequestFilterAccounts {
                account: Vec::new(),
                owner: vec![encode_pubkey(&spec_owner)],
                filters: Vec::new(),
            },
        );
        sub_tx
            .send(SubscribeRequest {
                accounts: accts.clone(),
                slots: HashMap::new(),
                transactions: HashMap::new(),
                transactions_status: HashMap::new(),
                blocks: HashMap::new(),
                blocks_meta: HashMap::new(),
                commitment: Some(0), // PROCESSED
                ping: None,
            })
            .await
            .unwrap();
        c_geyser.ready().await.unwrap();
        let mut g_stream = c_geyser
            .streaming::<_, SubscribeRequest, SubscribeUpdate, _>(
                Request::new(ReceiverStream::new(sub_rx)),
                http::uri::PathAndQuery::from_static("/geyser.Geyser/Subscribe"),
                ProstCodec::default(),
            )
            .await
            .unwrap()
            .into_inner();

        let mut c_geyser_conf = tonic::client::Grpc::new(channel.clone());
        let (conf_tx, conf_rx) = mpsc::channel::<SubscribeRequest>(4);
        conf_tx
            .send(SubscribeRequest {
                accounts: accts,
                slots: HashMap::new(),
                transactions: HashMap::new(),
                transactions_status: HashMap::new(),
                blocks: HashMap::new(),
                blocks_meta: HashMap::new(),
                commitment: Some(1), // CONFIRMED — must NOT receive SpecDelta!
                ping: None,
            })
            .await
            .unwrap();
        c_geyser_conf.ready().await.unwrap();
        let mut g_conf_stream = c_geyser_conf
            .streaming::<_, SubscribeRequest, SubscribeUpdate, _>(
                Request::new(ReceiverStream::new(conf_rx)),
                http::uri::PathAndQuery::from_static("/geyser.Geyser/Subscribe"),
                ProstCodec::default(),
            )
            .await
            .unwrap()
            .into_inner();
        has_its_filters(&sub_tx, &mut g_stream).await;
        has_its_filters(&conf_tx, &mut g_conf_stream).await;

        // The account is new, and the engine was checked at the block before.
        crate::rpc::exact::tests::complete_snapshot(&db, 9000);
        hub.attach_db(Arc::clone(&db));
        hub.publish_accounts(&[LiveAccountChange::at([0xAB; 32], 9002, None)]);
        hub.publish_spec_delta(&crate::spec_shm::SpecDeltaFrame {
            slot: 9003,
            parent_slot: 9002,
            set_idx: 0,
            flags: 0b010,
            fec_done_ns: 1_000,
            svm_done_ns: 2_000,
            txs: Vec::new(),
            accounts: vec![crate::spec_shm::SpecAccountDelta {
                pubkey: [0x88; 32],
                owner: spec_owner,
                lamports: 123_456_789,
                executable: false,
                data: vec![9, 8, 7],
            }],
        });
        let gu = tokio::time::timeout(LONG, g_stream.next())
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        match gu.update_oneof {
            Some(subscribe_update::UpdateOneof::Account(a)) => {
                assert_eq!(a.slot, 9003);
                assert_eq!(a.account.unwrap().lamports, 123_456_789);
            }
            other => panic!("expected speculative PROCESSED Account update, got {other:?}"),
        }
        // CONFIRMED gRPC stream must receive NOTHING for SpecDelta.
        assert!(
            tokio::time::timeout(std::time::Duration::from_millis(60), g_conf_stream.next())
                .await
                .is_err(),
            "CONFIRMED Yellowstone subscriber must never receive speculative SpecDelta"
        );

        drop(conf_tx);
        drop(g_conf_stream);
        drop(c_geyser_conf);
        drop(sub_tx);
        drop(g_stream);
        drop(stream1);
        drop(stream2);
        drop(c1);
        drop(c2);
        drop(c3);
        drop(c_geyser);
        drop(channel);
        let _ = tx_stop.send(true);
        let _ = tokio::time::timeout(std::time::Duration::from_secs(2), srv).await;
    }

    #[tokio::test]
    async fn tdd_4b_4c_grpc_never_emits_unexecuted_early_batch_transactions() {
        let dir = tempdir().unwrap();
        let db = Arc::new(StateDb::open(dir.path(), 32).unwrap());
        let hub = Arc::new(SubscriptionHub::new());
        let jito = Arc::new(JitoRelay::new(JitoConfig::default()).unwrap());
        let schedule = Arc::new(ScheduleManager::new());
        let rpc = Arc::new(RpcEngine::new(
            Arc::clone(&db),
            jito,
            schedule,
            String::new(),
            String::new(),
        ));
        let geyser_svc =
            BloodGeyserService::new(Arc::clone(&db), Arc::clone(&hub), rpc, String::new());

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let (tx_stop, mut rx_stop) = tokio::sync::watch::channel(false);
        let srv = tokio::spawn(async move {
            tonic::transport::Server::builder()
                .add_service(geyser_svc)
                .serve_with_incoming_shutdown(TcpListenerStream::new(listener), async move {
                    let _ = rx_stop.wait_for(|&v| v).await;
                })
                .await
                .unwrap();
        });

        let channel = tonic::transport::Endpoint::from_shared(format!("http://{addr}"))
            .unwrap()
            .connect()
            .await
            .unwrap();
        let mut client = tonic::client::Grpc::new(channel.clone());
        let (sub_tx, sub_rx) = mpsc::channel::<SubscribeRequest>(4);
        let watched = [0x41u8; 32];
        let mut txs_map = HashMap::new();
        txs_map.insert(
            "t".to_string(),
            SubscribeRequestFilterTransactions {
                vote: Some(false),
                failed: Some(false),
                signature: None,
                account_include: vec![encode_pubkey(&watched)],
                account_exclude: Vec::new(),
                account_required: Vec::new(),
            },
        );
        sub_tx
            .send(SubscribeRequest {
                accounts: HashMap::new(),
                slots: HashMap::new(),
                transactions: txs_map,
                transactions_status: HashMap::new(),
                blocks: HashMap::new(),
                blocks_meta: HashMap::new(),
                commitment: Some(0), // PROCESSED
                ping: None,
            })
            .await
            .unwrap();
        client.ready().await.unwrap();
        let mut stream = client
            .streaming::<_, SubscribeRequest, SubscribeUpdate, _>(
                Request::new(ReceiverStream::new(sub_rx)),
                http::uri::PathAndQuery::from_static("/geyser.Geyser/Subscribe"),
                ProstCodec::default(),
            )
            .await
            .unwrap()
            .into_inner();
        has_its_filters(&sub_tx, &mut stream).await;

        let unexec_sig = [0x99u8; 64];
        hub.publish_early_batch(
            999_001,
            &[EarlyTxEvent {
                signature: crate::types::encode_signature(&unexec_sig),
                account_keys: vec![watched],
                program_ids: vec![crate::types::SYSTEM_PROGRAM_ID],
                logs: Vec::new(),
            }],
        );

        let received =
            tokio::time::timeout(std::time::Duration::from_millis(80), stream.next()).await;
        assert!(
            received.is_err(),
            "Yellowstone gRPC MUST NEVER emit TransactionStatus for unexecuted EarlyBatch txs, got: {received:?}"
        );

        // SpecDelta with Unknown + Ok + Failed(Some(real_err)):
        // Subscriber asked for failed=Some(false), so ONLY the genuinely executed Ok tx arrives!
        let sig_unk = [0xA1u8; 64];
        let sig_ok = [0xA2u8; 64];
        let sig_fail = [0xA3u8; 64];
        hub.publish_accounts(&[LiveAccountChange::at([0xAB; 32], 999_001, None)]);
        hub.publish_spec_delta(&crate::spec_shm::SpecDeltaFrame {
            slot: 999_002,
            parent_slot: 999_001,
            set_idx: 0,
            flags: 0,
            fec_done_ns: 1_000,
            svm_done_ns: 2_000,
            txs: vec![
                crate::spec_shm::SpecTxDelta {
                    signature: sig_unk,
                    outcome: crate::spec_shm::SpecTxOutcome::Unknown,
                    compute_units: 0,
                    logs: Vec::new(),
                    mentions: vec![watched],
                },
                crate::spec_shm::SpecTxDelta {
                    signature: sig_fail,
                    outcome: crate::spec_shm::SpecTxOutcome::Failed(Some(
                        "custom program error: 0x5".to_string(),
                    )),
                    compute_units: 500,
                    logs: vec!["Program 11111111111111111111111111111111 failed: custom program error: 0x5".to_string()],
                    mentions: vec![watched],
                },
                crate::spec_shm::SpecTxDelta {
                    signature: sig_ok,
                    outcome: crate::spec_shm::SpecTxOutcome::Ok,
                    compute_units: 200,
                    logs: vec!["Program log: ok".to_string()],
                    mentions: vec![watched],
                },
            ],
            accounts: Vec::new(),
        });

        let ok_upd = tokio::time::timeout(LONG, stream.next())
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        match ok_upd.update_oneof {
            Some(subscribe_update::UpdateOneof::TransactionStatus(ts)) => {
                assert_eq!(ts.slot, 999_002);
                assert_eq!(ts.signature, sig_ok.to_vec());
            }
            other => panic!("expected verified Ok TransactionStatus, got {other:?}"),
        }
        // Zero further updates (Unknown and Failed were both excluded).
        assert!(
            tokio::time::timeout(std::time::Duration::from_millis(60), stream.next())
                .await
                .is_err()
        );

        drop(sub_tx);
        drop(stream);
        drop(client);
        drop(channel);
        let _ = tx_stop.send(true);
        let _ = tokio::time::timeout(std::time::Duration::from_secs(2), srv).await;
    }
}
