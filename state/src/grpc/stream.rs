//! One stream of `geyser.Geyser/Subscribe`: a task that takes what the hub tells, keeps what the client has asked for, and
//! hands it on as fast as the client reads.
//!
//! Nothing is left out in silence. A client that does not keep up loses its stream and is told why.

use super::block::{rest_of, StreamBlock};
use super::budget::{thread_time, Budget};
use super::filters::{names, Subscription};
use super::geyser::slot_status::{CONFIRMED, DEAD, FINALIZED, FIRST_SHRED_RECEIVED, PROCESSED};
use super::geyser::subscribe_update::UpdateOneof;
use super::geyser::{
    SubscribeRequest, SubscribeUpdate, SubscribeUpdateAccount, SubscribeUpdateAccountInfo, SubscribeUpdatePing,
    SubscribeUpdatePong, SubscribeUpdateSlot,
};
use super::BloodGeyserService;
use crate::db::StateDb;
use crate::events::{
    line_of, GrpcStreamEvent, Held, LiveAccountChange, NoSocket, Outbox, StreamWatch, SubscriptionHub,
};
use crate::http::resolve_rate_limit_identity;
use crate::rpc::FINALIZED_SLOT_LAG;
use axum::body::Bytes;
use prost::bytes::BufMut;
use std::collections::{BTreeMap, VecDeque};
use std::future::Future;
use std::net::IpAddr;
use std::pin::Pin;
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::sync::broadcast::{self, error::RecvError};
use tokio::sync::mpsc;
use tokio::time::MissedTickBehavior;
use tokio_stream::wrappers::ReceiverStream;
use tonic::codec::{Codec, EncodeBuf, Encoder, ProstCodec};
use tonic::server::StreamingService;
use tonic::{Request, Response, Status, Streaming};
use tracing::debug;

/// A client hears from us at least this often, so that both sides know that the other one is still there.
const PING_EVERY: Duration = Duration::from_secs(15);
/// So many updates are on their way to the client at once. The others wait here.
const AT_ONCE: usize = 64;
/// What the name of a filter takes besides its letters.
const PER_NAME: usize = 24;
/// What an address in a filter takes, here and in the hub.
const PER_ADDRESS: usize = 128;

type Handed = Result<Outgoing, Status>;

pub(super) struct SubscribeSvc(pub(super) BloodGeyserService);

impl StreamingService<SubscribeRequest> for SubscribeSvc {
    type Response = Outgoing;
    type ResponseStream = ReceiverStream<Handed>;
    type Future = Pin<Box<dyn Future<Output = Result<Response<Self::ResponseStream>, Status>> + Send>>;

    fn call(&mut self, request: Request<Streaming<SubscribeRequest>>) -> Self::Future {
        let svc = self.0.clone();
        Box::pin(async move {
            svc.check_auth(&request)?;
            let peer = request.remote_addr();
            let headers = request.metadata().clone().into_headers();
            let from = resolve_rate_limit_identity(&headers, peer, peer.is_none());
            let from = (!from.exempt_loopback).then_some(from.client_ip);
            let (id, outbox, _) = svc.hub.register_socket(from).map_err(|why| match why {
                NoSocket::TooManyOfOne => Status::resource_exhausted("too many streams from one address"),
                NoSocket::AllTaken => Status::unavailable("all places are taken, try again later"),
            })?;
            let place = Place { hub: Arc::clone(&svc.hub), id };
            let events = svc.hub.subscribe_grpc();
            let stream = Stream::new(svc, from.map(line_of), outbox);
            let (to, handed) = mpsc::channel(AT_ONCE);
            tokio::spawn(async move {
                let _place = place;
                if let Err(why) = stream.run(request.into_inner(), events, &to).await {
                    debug!(error = %why, "a gRPC stream ends");
                    // Nothing waits for the client any more, but its place stays taken until it is gone.
                    let _ = to.send(Err(why)).await;
                    to.closed().await;
                }
            });
            Ok(Response::new(ReceiverStream::new(handed)))
        })
    }
}

/// The place of a stream among all sockets.
struct Place {
    hub: Arc<SubscriptionHub>,
    id: u64,
}

impl Drop for Place {
    fn drop(&mut self) {
        self.hub.unregister_client(self.id);
    }
}

/// An update on its way to one client.
pub(super) struct Outgoing {
    filters: Vec<String>,
    /// All of the update but the names of the filters, as it goes over the wire.
    rest: Bytes,
    /// It counts as waiting until it is written.
    _held: Held,
    _taken: Option<Arc<()>>,
}

/// Like `ProstCodec`, but nearly everything in an update is encoded already.
pub(super) struct UpdateCodec;

type Requests = ProstCodec<SubscribeUpdate, SubscribeRequest>;

impl Codec for UpdateCodec {
    type Encode = Outgoing;
    type Decode = SubscribeRequest;
    type Encoder = UpdateEncoder;
    type Decoder = <Requests as Codec>::Decoder;

    fn encoder(&mut self) -> Self::Encoder {
        UpdateEncoder
    }

    fn decoder(&mut self) -> Self::Decoder {
        Requests::default().decoder()
    }
}

pub(super) struct UpdateEncoder;

impl Encoder for UpdateEncoder {
    type Item = Outgoing;
    type Error = Status;

    fn encode(&mut self, update: Outgoing, out: &mut EncodeBuf<'_>) -> Result<(), Status> {
        prost::encoding::string::encode_repeated(1, &update.filters, out);
        out.put_slice(&update.rest);
        Ok(())
    }
}

/// What waits for the client.
struct Queue {
    outbox: Outbox,
    updates: VecDeque<Outgoing>,
}

impl Queue {
    /// `of` is the block that the update is a part of, if somebody waits until it is taken.
    fn push(&mut self, filters: Vec<String>, rest: Bytes, of: Option<&StreamBlock>) -> Result<(), Status> {
        let names: usize = filters.iter().map(|name| name.len() + PER_NAME).sum();
        let held = self.outbox.room_for(rest.len() + names).ok_or_else(too_slow)?;
        self.updates.push_back(Outgoing { filters, rest, _held: held, _taken: of.map(|block| Arc::clone(&block.taken)) });
        Ok(())
    }
}

fn too_slow() -> Status {
    Status::resource_exhausted("too much waits for this client, it does not read as fast as the chain writes")
}

struct Stream {
    db: Arc<StateDb>,
    hub: Arc<SubscriptionHub>,
    budget: Arc<Budget>,
    /// Who pays for the work. `None` for the machine itself.
    address: Option<IpAddr>,
    wanted: Subscription,
    /// Has the hub bring what is wanted, and the room that all these addresses take.
    _watch: Option<(StreamWatch, Held)>,
    queue: Queue,
    /// The newest block when the stream began. One that was missed before can still come, but it is not news here.
    since: u64,
    newest: u64,
    /// What is told, or told once more, when its slot is final.
    later: BTreeMap<u64, Vec<Arc<GrpcStreamEvent>>>,
}

impl Stream {
    fn new(svc: BloodGeyserService, address: Option<IpAddr>, outbox: Outbox) -> Self {
        let since = svc.db.indexed_slot();
        Self {
            db: svc.db,
            hub: svc.hub,
            budget: svc.budget,
            address,
            wanted: Subscription::default(),
            _watch: None,
            queue: Queue { outbox, updates: VecDeque::new() },
            since,
            newest: since,
            later: BTreeMap::new(),
        }
    }

    /// Runs until the client is gone, or until there is a reason to send it away.
    async fn run(
        mut self,
        mut requests: Streaming<SubscribeRequest>,
        mut events: broadcast::Receiver<Arc<GrpcStreamEvent>>,
        to: &mpsc::Sender<Handed>,
    ) -> Result<(), Status> {
        let mut pings = tokio::time::interval_at(tokio::time::Instant::now() + PING_EVERY, PING_EVERY);
        pings.set_missed_tick_behavior(MissedTickBehavior::Delay);
        let mut is_asking = true;
        loop {
            tokio::select! {
                // What the hub has told before a request goes through the filters of before.
                biased;
                () = to.closed() => return Ok(()),
                place = to.reserve(), if !self.queue.updates.is_empty() => {
                    let Ok(mut place) = place else { return Ok(()) };
                    while let Some(update) = self.queue.updates.pop_front() {
                        place.send(Ok(update));
                        match to.try_reserve() {
                            Ok(next) => place = next,
                            Err(_) => break,
                        }
                    }
                }
                event = events.recv() => match event {
                    Ok(event) => self.work(|stream| stream.tell(&event))?,
                    Err(RecvError::Lagged(_)) => return Err(too_slow()),
                    Err(RecvError::Closed) => return Ok(()),
                },
                request = requests.message(), if is_asking => match request? {
                    Some(request) => self.work(|stream| stream.hear(&request))?,
                    // It has no more questions, but it still listens.
                    None => is_asking = false,
                },
                _ = pings.tick() => if self.queue.updates.is_empty() {
                    self.queue.push(Vec::new(), rest_of(UpdateOneof::Ping(SubscribeUpdatePing {})), None)?;
                },
            }
        }
    }

    /// Does something for the client and counts what it costs.
    fn work(&mut self, what: impl FnOnce(&mut Self) -> Result<(), Status>) -> Result<(), Status> {
        let began = thread_time();
        what(self)?;
        let worked = thread_time().saturating_sub(began);
        if self.budget.count(self.address, worked, Instant::now()) {
            return Ok(());
        }
        Err(Status::resource_exhausted("the filters of all streams from this address take too much work"))
    }

    /// Whether the client asks if we are still there, or for something else than so far.
    fn hear(&mut self, request: &SubscribeRequest) -> Result<(), Status> {
        if let Some(ping) = &request.ping {
            let pong = UpdateOneof::Pong(SubscribeUpdatePong { id: ping.id });
            return self.queue.push(Vec::new(), rest_of(pong), None);
        }
        let wanted = Subscription::read(request)?;
        let held = self.queue.outbox.room_for(wanted.addresses() * PER_ADDRESS);
        let held = held.ok_or_else(|| Status::resource_exhausted("there is no room for so many addresses"))?;
        self._watch = Some((self.hub.watch_for_stream(wanted.watched()), held));
        self.wanted = wanted;
        Ok(())
    }

    fn tell(&mut self, event: &Arc<GrpcStreamEvent>) -> Result<(), Status> {
        let waits_for_the_end = self.wanted.commitment == FINALIZED;
        match event.as_ref() {
            GrpcStreamEvent::EarlySlot { slot, parent } => self.slot(*slot, *parent, FIRST_SHRED_RECEIVED, None),
            GrpcStreamEvent::SpecRollback { slot, parent_slot, reason } => {
                let why = match reason {
                    1 => "skipped",
                    2 => "refused",
                    3 => "orphaned",
                    _ => "given up",
                };
                self.slot(*slot, *parent_slot, DEAD, Some(why.to_string()))
            }
            GrpcStreamEvent::SpecDelta { accounts, version } if self.wanted.commitment == PROCESSED => {
                self.accounts(accounts, *version)
            }
            GrpcStreamEvent::SpecDelta { .. } => Ok(()),
            GrpcStreamEvent::AccountUpdates { accounts, version } => {
                let slot = accounts.iter().map(|account| account.slot).max().unwrap_or(0);
                if waits_for_the_end && !self.is_final(slot) {
                    self.later.entry(slot).or_default().push(Arc::clone(event));
                    return Ok(());
                }
                self.accounts(accounts, *version)
            }
            GrpcStreamEvent::Results { block } => self.results(block),
            GrpcStreamEvent::ConfirmedBlock { block } => {
                if block.slot <= self.since {
                    return Ok(());
                }
                if !waits_for_the_end {
                    self.block(block)?;
                }
                for status in [PROCESSED, CONFIRMED] {
                    self.slot(block.slot, block.parent_slot, status, None)?;
                }
                if waits_for_the_end || !self.wanted.slots.is_empty() {
                    self.later.entry(block.slot).or_default().push(Arc::clone(event));
                }
                if block.slot > self.newest {
                    self.newest = block.slot;
                    self.tell_what_is_final()?;
                }
                Ok(())
            }
        }
    }

    fn is_final(&self, slot: u64) -> bool {
        slot + FINALIZED_SLOT_LAG <= self.newest
    }

    fn tell_what_is_final(&mut self) -> Result<(), Status> {
        while let Some(first) = self.later.first_entry().filter(|first| first.key() + FINALIZED_SLOT_LAG <= self.newest) {
            for event in first.remove() {
                match event.as_ref() {
                    GrpcStreamEvent::ConfirmedBlock { block } => {
                        let of_chain = self.db.chain_block(block.slot);
                        let of_chain = of_chain.map_err(|err| Status::unavailable(format!("{err:#}")))?;
                        // The chain has left this one behind, or another one has its slot.
                        if of_chain.is_none_or(|of_chain| of_chain.blockhash != block.blockhash) {
                            continue;
                        }
                        if self.wanted.commitment == FINALIZED {
                            self.block(block)?;
                        }
                        self.slot(block.slot, block.parent_slot, FINALIZED, None)?;
                    }
                    GrpcStreamEvent::AccountUpdates { accounts, version } => self.accounts(accounts, *version)?,
                    _ => {}
                }
            }
        }
        Ok(())
    }

    fn slot(&mut self, slot: u64, parent: u64, status: i32, dead_error: Option<String>) -> Result<(), Status> {
        let names = names(&self.wanted.slots, |filter| filter.fits(status, self.wanted.commitment));
        if names.is_empty() {
            return Ok(());
        }
        let update = SubscribeUpdateSlot { slot, parent: Some(parent), status, dead_error };
        self.queue.push(names, rest_of(UpdateOneof::Slot(update)), None)
    }

    fn accounts(&mut self, accounts: &[LiveAccountChange], version: u64) -> Result<(), Status> {
        for (account, write_version) in accounts.iter().zip(version..) {
            let names = names(&self.wanted.accounts, |filter| filter.fits(account));
            if names.is_empty() {
                continue;
            }
            let info = SubscribeUpdateAccountInfo {
                pubkey: account.pubkey.to_vec(),
                lamports: account.lamports,
                owner: account.owner.to_vec(),
                executable: account.executable,
                rent_epoch: account.rent_epoch,
                data: self.wanted.slice(&account.data),
                write_version,
            };
            let update = SubscribeUpdateAccount { account: Some(info), slot: account.slot, is_startup: false };
            self.queue.push(names, rest_of(UpdateOneof::Account(update)), None)?;
        }
        Ok(())
    }

    /// A block as soon as it is here, or when it is final. Nobody knows yet what became of its transactions, so whoever
    /// asks for that gets them from `results`.
    fn block(&mut self, block: &StreamBlock) -> Result<(), Status> {
        for tx in block.txs.iter().flatten() {
            let names = names(&self.wanted.transactions, |filter| filter.failed.is_none() && filter.fits(tx));
            if !names.is_empty() {
                self.queue.push(names, tx.update(block.slot), None)?;
            }
        }
        for (name, filter) in &self.wanted.blocks {
            // Without its transactions it came before the hub knew that somebody wants them.
            if filter.with_transactions && block.txs.is_none() {
                continue;
            }
            let wanted = block.txs.iter().flatten().filter(|tx| filter.fits(tx));
            self.queue.push(vec![name.clone()], block.update(wanted), None)?;
        }
        if !self.wanted.metas.is_empty() {
            self.queue.push(self.wanted.metas.clone(), block.meta_update(), None)?;
        }
        Ok(())
    }

    /// What became of the transactions of a block. Whoever wants `processed` hears what the engine says as soon as it has
    /// run the block, and later the rest. The others hear of all when it is certain.
    fn results(&mut self, block: &StreamBlock) -> Result<(), Status> {
        let is_processed = self.wanted.commitment == PROCESSED;
        let is_for_others = if is_processed { block.slot <= self.since } else { block.at_once };
        if is_for_others {
            return Ok(());
        }
        for tx in block.txs.iter().flatten().filter(|tx| !(is_processed && tx.is_told)) {
            let of_transactions = names(&self.wanted.transactions, |filter| filter.failed.is_some() && filter.fits(tx));
            if !of_transactions.is_empty() {
                self.queue.push(of_transactions, tx.update(block.slot), Some(block))?;
            }
            let of_statuses = names(&self.wanted.statuses, |filter| filter.fits(tx));
            if let Some(status) = tx.status(block.slot).filter(|_| !of_statuses.is_empty()) {
                self.queue.push(of_statuses, status, Some(block))?;
            }
        }
        Ok(())
    }
}
