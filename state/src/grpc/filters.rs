//! What a stream has asked for.
//!
//! What we cannot serve is refused, and so is an address that is none. Without it the filter would fit more than was
//! asked for, and the client would never know.

use super::block::StreamTx;
use super::geyser::accounts_filter::{lamports, memcmp, Filter, Memcmp};
use super::geyser::slot_status::{FINALIZED, PROCESSED};
use super::geyser::{
    SubscribeRequest, SubscribeRequestAccountsDataSlice, SubscribeRequestFilterAccounts, SubscribeRequestFilterBlocks,
    SubscribeRequestFilterSlots, SubscribeRequestFilterTransactions,
};
use crate::db::is_token_account;
use crate::events::{LiveAccountChange, Watched};
use crate::exact::{Key, KeyState};
use crate::types::{decode_pubkey, decode_signature};
use crate::ws::MAX_MEMCMP_BYTES;
use base64::engine::general_purpose::STANDARD as BASE64;
use base64::Engine as _;
use std::collections::{HashMap, HashSet};
use std::ops::Range;
use tonic::Status;

type Keys = HashSet<Key, KeyState>;

/// So many filters one stream can have.
pub(super) const MOST_FILTERS: usize = 1_000;

/// The filters with their names. Before the first request there is none.
#[derive(Default)]
pub(super) struct Subscription {
    /// Processed, confirmed or finalized. The status of a slot has the same numbers.
    pub commitment: i32,
    pub accounts: Vec<(String, AccountFilter)>,
    /// The parts of the data that the client wants, or all of it if there are none.
    slices: Vec<Range<usize>>,
    pub slots: Vec<(String, SlotFilter)>,
    pub transactions: Vec<(String, TxFilter)>,
    pub statuses: Vec<(String, TxFilter)>,
    pub blocks: Vec<(String, BlockFilter)>,
    pub metas: Vec<String>,
}

impl Subscription {
    pub(super) fn read(request: &SubscribeRequest) -> Result<Self, Status> {
        let commitment = request.commitment.unwrap_or(PROCESSED);
        if !(PROCESSED..=FINALIZED).contains(&commitment) {
            return Err(Status::invalid_argument(format!("unknown commitment level {commitment}")));
        }
        for (is_asked, what) in [
            (request.from_slot.is_some(), "from_slot is not served: a stream begins with the newest block"),
            (!request.entry.is_empty(), "entries are not served here, shredstream.ShredstreamProxy/SubscribeEntries has them"),
            (!request.block_footer.is_empty(), "block footers are not served"),
        ] {
            if is_asked {
                return Err(Status::unimplemented(what));
            }
        }
        let filters = request.accounts.len()
            + request.slots.len()
            + request.transactions.len()
            + request.transactions_status.len()
            + request.blocks.len()
            + request.blocks_meta.len();
        if filters > MOST_FILTERS {
            return Err(Status::invalid_argument(format!("{filters} filters, but a stream can only have {MOST_FILTERS}")));
        }
        let mut metas: Vec<String> = request.blocks_meta.keys().cloned().collect();
        metas.sort_unstable();
        Ok(Self {
            commitment,
            accounts: read_all(&request.accounts, AccountFilter::read)?,
            slices: read_slices(&request.accounts_data_slice)?,
            slots: read_all(&request.slots, |filter| Ok(SlotFilter::read(filter)))?,
            transactions: read_all(&request.transactions, |filter| {
                let filter = TxFilter::read(filter)?;
                if filter.failed.is_some() { filter.without_votes() } else { Ok(filter) }
            })?,
            statuses: read_all(&request.transactions_status, |filter| TxFilter::read(filter)?.without_votes())?,
            blocks: read_all(&request.blocks, BlockFilter::read)?,
            metas,
        })
    }

    /// What the hub has to bring for this stream.
    pub(super) fn watched(&self) -> Watched {
        let results = !self.statuses.is_empty() || self.transactions.iter().any(|(_, filter)| filter.failed.is_some());
        let mut watched = Watched {
            transactions: self.transactions.iter().any(|(_, filter)| filter.failed.is_none())
                || self.blocks.iter().any(|(_, filter)| filter.with_transactions),
            results,
            at_once: results && self.commitment == PROCESSED,
            ..Watched::default()
        };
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

    /// How many addresses are in all the filters.
    pub(super) fn addresses(&self) -> usize {
        let accounts = self.accounts.iter().map(|(_, filter)| filter.accounts.len() + filter.owners.len());
        let transactions = self.transactions.iter().chain(&self.statuses);
        let transactions =
            transactions.map(|(_, filter)| filter.include.len() + filter.exclude.len() + filter.required.len());
        let blocks = self.blocks.iter().map(|(_, filter)| filter.include.len());
        accounts.chain(transactions).chain(blocks).sum()
    }

    /// The data of an account as the client wants it. A part that goes beyond the end is left out.
    pub(super) fn slice(&self, data: &[u8]) -> Vec<u8> {
        if self.slices.is_empty() {
            return data.to_vec();
        }
        self.slices.iter().filter_map(|part| data.get(part.clone())).flatten().copied().collect()
    }
}

/// The names of those filters that fit.
pub(super) fn names<T>(filters: &[(String, T)], fits: impl Fn(&T) -> bool) -> Vec<String> {
    filters.iter().filter(|(_, filter)| fits(filter)).map(|(name, _)| name.clone()).collect()
}

/// Reads the filters of one kind, sorted by their names.
fn read_all<F, T>(filters: &HashMap<String, F>, read: impl Fn(&F) -> Result<T, Status>) -> Result<Vec<(String, T)>, Status> {
    let mut out = Vec::with_capacity(filters.len());
    for (name, filter) in filters {
        let filter =
            read(filter).map_err(|why| Status::new(why.code(), format!("filter {name:?}: {}", why.message())))?;
        out.push((name.clone(), filter));
    }
    out.sort_unstable_by(|(one, _), (other, _)| one.cmp(other));
    Ok(out)
}

/// The parts have to stand in their order, and none may reach into another one.
fn read_slices(slices: &[SubscribeRequestAccountsDataSlice]) -> Result<Vec<Range<usize>>, Status> {
    let mut out: Vec<Range<usize>> = Vec::with_capacity(slices.len());
    for slice in slices {
        let start = slice.offset as usize;
        let end = start.checked_add(slice.length as usize);
        let end = end.filter(|_| out.last().is_none_or(|before| before.end <= start));
        let end = end.ok_or_else(|| Status::invalid_argument("accounts_data_slice: the parts overlap or are out of order"))?;
        out.push(start..end);
    }
    Ok(out)
}

fn addresses<T: FromIterator<Key>>(texts: &[String]) -> Result<T, Status> {
    let read = |text: &String| decode_pubkey(text).ok_or_else(|| Status::invalid_argument(format!("{text:?} is no address")));
    texts.iter().map(read).collect()
}

/// Everything in it has to fit.
pub(super) struct AccountFilter {
    accounts: Keys,
    owners: Keys,
    size: Option<u64>,
    lamports: Vec<lamports::Cmp>,
    memcmp: Vec<(usize, Vec<u8>)>,
    is_token_account: bool,
}

impl AccountFilter {
    fn read(filter: &SubscribeRequestFilterAccounts) -> Result<Self, Status> {
        if filter.cuckoo_accounts_filter.is_some() {
            return Err(Status::unimplemented("cuckoo filters are not served"));
        }
        if filter.nonempty_txn_signature == Some(true) {
            return Err(Status::unimplemented("nobody tells us which transaction has written an account"));
        }
        let mut out = Self {
            accounts: addresses(&filter.account)?,
            owners: addresses(&filter.owner)?,
            size: None,
            lamports: Vec::new(),
            memcmp: Vec::new(),
            is_token_account: false,
        };
        if out.accounts.is_empty() && out.owners.is_empty() {
            return Err(Status::invalid_argument("it needs an account or an owner, all accounts at once are not served"));
        }
        for filter in &filter.filters {
            match &filter.filter {
                Some(Filter::Datasize(size)) => {
                    if out.size.replace(*size).is_some() {
                        return Err(Status::invalid_argument("no account has two sizes"));
                    }
                }
                Some(Filter::Memcmp(memcmp)) => out.memcmp.push(read_memcmp(memcmp)?),
                Some(Filter::TokenAccountState(true)) => out.is_token_account = true,
                Some(Filter::TokenAccountState(false)) => {
                    return Err(Status::invalid_argument("token_account_state can only be true"));
                }
                Some(Filter::Lamports(lamports)) => {
                    let lamports = lamports.cmp.ok_or_else(|| Status::invalid_argument("lamports without a number"))?;
                    out.lamports.push(lamports);
                }
                None => return Err(Status::invalid_argument("an unknown kind of filter, or an empty one")),
            }
        }
        Ok(out)
    }

    pub(super) fn fits(&self, account: &LiveAccountChange) -> bool {
        let has = account.lamports;
        (self.accounts.is_empty() || self.accounts.contains(&account.pubkey))
            && (self.owners.is_empty() || self.owners.contains(&account.owner))
            && self.size.is_none_or(|size| account.data.len() as u64 == size)
            && self.lamports.iter().all(|lamports| match lamports {
                lamports::Cmp::Eq(lamports) => has == *lamports,
                lamports::Cmp::Ne(lamports) => has != *lamports,
                lamports::Cmp::Lt(lamports) => has < *lamports,
                lamports::Cmp::Gt(lamports) => has > *lamports,
            })
            && self.memcmp.iter().all(|(at, bytes)| account.data.get(*at..).is_some_and(|data| data.starts_with(bytes)))
            && (!self.is_token_account || is_token_account(&account.owner, &account.data))
    }
}

/// No longer than Solana allows it. To read a very long text in base58 would take forever.
fn read_memcmp(memcmp: &Memcmp) -> Result<(usize, Vec<u8>), Status> {
    let too_long = || Status::invalid_argument(format!("memcmp with more than {MAX_MEMCMP_BYTES} bytes"));
    let no_bytes = || Status::invalid_argument("memcmp without bytes that can be read");
    let bytes = match memcmp.data.as_ref().ok_or_else(no_bytes)? {
        memcmp::Data::Bytes(bytes) => Some(bytes.clone()),
        memcmp::Data::Base58(text) | memcmp::Data::Base64(text) if text.len() > 2 * MAX_MEMCMP_BYTES => {
            return Err(too_long());
        }
        memcmp::Data::Base58(text) => bs58::decode(text).into_vec().ok(),
        memcmp::Data::Base64(text) => BASE64.decode(text).ok(),
    };
    let bytes = bytes.ok_or_else(no_bytes)?;
    if bytes.len() > MAX_MEMCMP_BYTES {
        return Err(too_long());
    }
    Ok((memcmp.offset as usize, bytes))
}

pub(super) struct SlotFilter {
    /// Only the status that the client has named as its commitment.
    by_commitment: bool,
    /// Also what becomes of a slot before its block is recorded.
    with_all: bool,
}

impl SlotFilter {
    fn read(filter: &SubscribeRequestFilterSlots) -> Self {
        Self {
            by_commitment: filter.filter_by_commitment.unwrap_or(false),
            with_all: filter.interslot_updates.unwrap_or(false),
        }
    }

    pub(super) fn fits(&self, status: i32, commitment: i32) -> bool {
        (!self.by_commitment || status == commitment) && (self.with_all || status <= FINALIZED)
    }
}

/// Everything in it has to fit.
pub(super) struct TxFilter {
    vote: Option<bool>,
    /// With it a transaction has to wait until its result is known.
    pub failed: Option<bool>,
    signature: Option<[u8; 64]>,
    include: Keys,
    exclude: Keys,
    required: Keys,
}

impl TxFilter {
    fn read(filter: &SubscribeRequestFilterTransactions) -> Result<Self, Status> {
        if filter.cuckoo_account_include.is_some() {
            return Err(Status::unimplemented("cuckoo filters are not served"));
        }
        if filter.token_accounts.is_some() {
            return Err(Status::unimplemented("token_accounts is not served"));
        }
        let read = |text: &String| {
            decode_signature(text).ok_or_else(|| Status::invalid_argument(format!("{text:?} is no signature")))
        };
        Ok(Self {
            vote: filter.vote,
            failed: filter.failed,
            signature: filter.signature.as_ref().map(read).transpose()?,
            include: addresses(&filter.account_include)?,
            exclude: addresses(&filter.account_exclude)?,
            required: addresses(&filter.account_required)?,
        })
    }

    /// For results: those of the votes are not recorded.
    fn without_votes(self) -> Result<Self, Status> {
        if self.vote == Some(true) {
            return Err(Status::unimplemented("whether a vote went through is not recorded, so only `transactions` without `failed` has votes"));
        }
        Ok(self)
    }

    pub(super) fn fits(&self, tx: &StreamTx) -> bool {
        let is_failed = tx.outcome.as_ref().map(|outcome| outcome.err.is_some());
        self.vote.is_none_or(|vote| vote == tx.is_vote)
            && self.failed.is_none_or(|failed| is_failed == Some(failed))
            && self.signature.is_none_or(|signature| signature == tx.signature)
            && (self.include.is_empty() || has_one_of(tx, &self.include))
            && (self.exclude.is_empty() || !has_one_of(tx, &self.exclude))
            && self.required.iter().all(|key| tx.keys.contains(key))
    }
}

fn has_one_of(tx: &StreamTx, keys: &Keys) -> bool {
    tx.keys.iter().any(|key| keys.contains(key))
}

pub(super) struct BlockFilter {
    include: Keys,
    pub with_transactions: bool,
}

impl BlockFilter {
    fn read(filter: &SubscribeRequestFilterBlocks) -> Result<Self, Status> {
        for (is_asked, what) in [
            (filter.include_accounts == Some(true), "blocks with accounts are not served, ask for the accounts themselves"),
            (filter.include_entries == Some(true), "blocks with entries are not served"),
            (filter.cuckoo_account_include.is_some(), "cuckoo filters are not served"),
        ] {
            if is_asked {
                return Err(Status::unimplemented(what));
            }
        }
        Ok(Self {
            include: addresses(&filter.account_include)?,
            with_transactions: filter.include_transactions.unwrap_or(true),
        })
    }

    /// Whether the client wants this one of the transactions.
    pub(super) fn fits(&self, tx: &StreamTx) -> bool {
        self.with_transactions && (self.include.is_empty() || has_one_of(tx, &self.include))
    }
}
