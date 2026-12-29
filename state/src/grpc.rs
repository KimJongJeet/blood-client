//! Native Yellowstone Dragon's Mouth (`geyser.Geyser`) gRPC server for `blood-state`.
//!
//! Wire-compatible with official `yellowstone-grpc-proto` (`geyser.proto`) field tags using
//! `tonic` + `prost` with zero `protoc` build dependency. Serves bidirectional streaming
//! `/geyser.Geyser/Subscribe` (`PROCESSED` from BTAP v2 / BSHM v3 early slots & batches,
//! `CONFIRMED` / `FINALIZED` from RocksDB block commits) plus unary `Ping`, `GetSlot`,
//! `GetLatestBlockhash`, `GetBlockHeight`, `IsBlockhashValid`, and `GetVersion` over a
//! Unix domain socket (`/run/bloodclient/grpc.sock` behind Caddy h2c TLS at `grpc.bloodclient.app`)
//! and/or optional TCP socket (`STATE_GRPC_ADDR`).

use crate::db::StateDb;
use crate::events::{GrpcStreamEvent, SubscriptionHub};
use crate::rpc::RpcEngine;
use crate::types::{decode_pubkey, decode_signature, encode_pubkey};
use anyhow::{Context, Result};
use futures_util::StreamExt;
use prost::Message;
use std::collections::{HashMap, HashSet};
use std::convert::Infallible;
use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;
use std::task::{Context as TaskContext, Poll};
use tokio::sync::mpsc;
use tokio_stream::wrappers::ReceiverStream;
use tonic::body::BoxBody;
use tonic::codec::ProstCodec;
use tonic::server::{Grpc, NamedService, StreamingService, UnaryService};
use tonic::{Request, Response, Status};
use tower::Service;
use tracing::{debug, info};

const GRPC_SERVICE_NAME: &str = "geyser.Geyser";
const GRPC_CLIENT_BUFFER: usize = 512;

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
            GrpcStreamEvent::EarlyBatch { slot, txs } => {
                if self.commitment != 0 || self.txs.is_empty() {
                    return;
                }
                for (idx, t) in txs.iter().enumerate() {
                    let Some(sig) = decode_signature(&t.signature) else {
                        continue;
                    };
                    let mut matched = Vec::new();
                    for (name, f) in &self.txs {
                        if f.matches(&sig, false, false, &t.account_keys) {
                            matched.push(name.clone());
                        }
                    }
                    if !matched.is_empty() {
                        let _ = tx.try_send(Ok(SubscribeUpdate {
                            filters: matched,
                            update_oneof: Some(subscribe_update::UpdateOneof::TransactionStatus(
                                SubscribeUpdateTransactionStatus {
                                    slot: *slot,
                                    signature: sig.to_vec(),
                                    is_vote: false,
                                    index: idx as u64,
                                },
                            )),
                        }));
                    }
                }
            }
            GrpcStreamEvent::ConfirmedBlock {
                block,
                txs,
                accounts,
            } => {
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
                if !self.accounts.is_empty() {
                    self.emit_accounts(accounts, tx);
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
    db: Arc<StateDb>,
    hub: Arc<SubscriptionHub>,
    rpc: Arc<RpcEngine>,
    auth_token: String,
}

impl BloodGeyserService {
    pub fn new(
        db: Arc<StateDb>,
        hub: Arc<SubscriptionHub>,
        rpc: Arc<RpcEngine>,
        auth_token: String,
    ) -> Self {
        Self {
            db,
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

    fn current_slot(&self) -> u64 {
        let s = self.db.indexed_slot();
        if s > 0 {
            s
        } else {
            self.db.snapshot_slot()
        }
    }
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
            Ok(Response::new(GetSlotResponse {
                slot: svc.current_slot(),
            }))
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
            Ok(Response::new(GetBlockHeightResponse {
                block_height: svc.current_slot(),
            }))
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
            let slot = svc.current_slot();
            let blockhash = svc
                .db
                .get_block(slot)
                .ok()
                .flatten()
                .map(|b| b.blockhash)
                .unwrap_or_else(|| encode_pubkey(&[0u8; 32]));
            let _ = &svc.rpc;
            Ok(Response::new(GetLatestBlockhashResponse {
                slot,
                blockhash,
                last_valid_block_height: slot.saturating_add(150),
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
            let want = request.into_inner().blockhash;
            let slot = svc.current_slot();
            let mut valid = false;
            let min_slot = slot.saturating_sub(150);
            let mut s = slot;
            while s >= min_slot && s > 0 {
                if let Ok(Some(b)) = svc.db.get_block(s) {
                    if b.blockhash == want {
                        valid = true;
                        break;
                    }
                }
                if s == 0 {
                    break;
                }
                s -= 1;
            }
            Ok(Response::new(IsBlockhashValidResponse { slot, valid }))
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

/// Serves the Yellowstone Dragon's Mouth gRPC service over a Unix domain socket (`0666`)
/// behind Caddy h2c TLS termination (`grpc.bloodclient.app:443`).
#[cfg(unix)]
pub async fn serve_grpc_unix(
    socket_path: &std::path::Path,
    service: BloodGeyserService,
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

    info!(socket = %socket_path.display(), "Yellowstone Dragon's Mouth gRPC listening on Unix socket");

    let incoming = UnixListenerStream::new(uds);
    tonic::transport::Server::builder()
        .add_service(service)
        .serve_with_incoming_shutdown(incoming, async move {
            let _ = shutdown_rx.wait_for(|&v| v).await;
        })
        .await
        .context("Yellowstone gRPC Unix server exited with error")?;

    let _ = std::fs::remove_file(socket_path);
    Ok(())
}

/// Serves the Yellowstone Dragon's Mouth gRPC service over TCP (`STATE_GRPC_ADDR`, e.g. `127.0.0.1:10000`).
pub async fn serve_grpc_tcp(
    addr: std::net::SocketAddr,
    service: BloodGeyserService,
    mut shutdown_rx: tokio::sync::watch::Receiver<bool>,
) -> Result<()> {
    info!(addr = %addr, "Yellowstone Dragon's Mouth gRPC listening on TCP");
    tonic::transport::Server::builder()
        .tcp_nodelay(true)
        .add_service(service)
        .serve_with_shutdown(addr, async move {
            let _ = shutdown_rx.wait_for(|&v| v).await;
        })
        .await
        .context("Yellowstone gRPC TCP server exited with error")
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::events::{EarlyTxEvent, LiveAccountChange, LiveBlockEvent};
    use crate::jito::{JitoConfig, JitoRelay};
    use crate::schedule::ScheduleManager;
    use crate::types::StoredBlock;
    use tempfile::tempdir;
    use tokio::net::TcpListener;
    use tokio_stream::wrappers::TcpListenerStream;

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
        let svc = BloodGeyserService::new(Arc::clone(&db), Arc::clone(&hub), rpc, String::new());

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
        let bh_res: GetLatestBlockhashResponse = client
            .unary(
                Request::new(GetLatestBlockhashRequest { commitment: Some(1) }),
                http::uri::PathAndQuery::from_static("/geyser.Geyser/GetLatestBlockhash"),
                ProstCodec::default(),
            )
            .await
            .unwrap()
            .into_inner();
        assert_eq!(bh_res.blockhash, encode_pubkey(&[0x55u8; 32]));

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

        // Give subscriber task 20 ms to apply subscription filters, then emit live events.
        tokio::time::sleep(std::time::Duration::from_millis(30)).await;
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
            &[LiveAccountChange {
                pubkey: [0xCDu8; 32],
                slot: 487_800_002,
                lamports: 9_999,
                owner: watched_owner,
                executable: false,
                rent_epoch: 0,
                data: vec![1, 2, 3, 4],
            }],
        );
        let _ = EarlyTxEvent {
            signature: String::new(),
            account_keys: Vec::new(),
            program_ids: Vec::new(),
            logs: Vec::new(),
        };

        let u1 = tokio::time::timeout(std::time::Duration::from_secs(2), stream.next())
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
                tokio::time::timeout(std::time::Duration::from_secs(2), stream.next()).await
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
        drop(client);
        drop(channel);
        let _ = tx_stop.send(true);
        let _ = tokio::time::timeout(std::time::Duration::from_secs(2), srv).await;
    }
}
