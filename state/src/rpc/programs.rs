//! getProgramAccounts, its V2 with pages, and the other lists that are looked through entry by entry.

use super::refusal::with_note;
use super::*;
use crate::db::lists::ListOf;
use crate::db::{Amount, End, Most, Page, Picture, Place, Wanted, MOST_BYTES};
use std::net::IpAddr;
use tokio::sync::{OwnedSemaphorePermit, Semaphore};

/// So many entries of an index, and so much data, are a quick look.
const QUICK_LOOKS: usize = if cfg!(test) { 10 } else { 250_000 };
const QUICK_BYTES: usize = if cfg!(test) { 100_000 } else { 16 * 1024 * 1024 };
/// So many looks run at once, for one caller and for all of them together. The others wait for their turn.
const QUICK_AT_ONCE: (usize, usize) = (8, 32);
const LONG_AT_ONCE: (usize, usize) = (1, 4);
const LOOK_TIME: Duration = Duration::from_secs(30);
const TURN_WAIT: Duration = Duration::from_secs(30);

const PAGE_ROWS: usize = 1_000;
const PAGE_MOST_ROWS: usize = 10_000;
const MOST_FILTERS: usize = 8;
const MOST_FILTER_BYTES: usize = 128;

const TOO_MANY_MSG: &str = "more than 50000 accounts or 64 MB of data fit; use getProgramAccountsV2 with cursor pagination or narrower filters";
const TOO_LONG_MSG: &str = "too many accounts to look through in 30 seconds; use getProgramAccountsV2 with cursor pagination";
const NO_TURN_MSG: &str = "too many lists of whole programs at once; ask again when your last ones are done";
const EMPTY_UNKNOWN_MSG: &str = "the token accounts of a mint with nothing in them are not all listed yet";

tokio::task_local! {
    /// Who has sent the question that this task answers.
    static CALLER: IpAddr;
}

/// Answers a question of `caller`.
pub(crate) async fn asked_by<F: std::future::Future>(caller: Option<IpAddr>, answer: F) -> F::Output {
    match caller {
        Some(caller) => CALLER.scope(caller, answer).await,
        None => answer.await,
    }
}

/// Who has sent the question that is answered here, if that is known.
pub(super) fn caller() -> Option<IpAddr> {
    CALLER.try_with(|caller| *caller).ok()
}

/// The looks through whole programs that are running now.
pub(super) struct Looks {
    quick: Turns,
    long: Turns,
}

struct Turns {
    each: usize,
    /// Callers that nobody knows count as one.
    callers: Mutex<HashMap<Option<IpAddr>, Arc<Semaphore>>>,
    together: Arc<Semaphore>,
}

/// Given back when the look has ended, even if its caller has gone.
struct Turn {
    _own: OwnedSemaphorePermit,
    _together: OwnedSemaphorePermit,
}

impl Default for Looks {
    fn default() -> Self {
        Self {
            quick: Turns::new(QUICK_AT_ONCE),
            long: Turns::new(LONG_AT_ONCE),
        }
    }
}

#[cfg(test)]
impl RpcEngine {
    pub(crate) async fn take_turn_for_tests(&self, caller: IpAddr) -> Option<impl Sized> {
        asked_by(Some(caller), self.looks.long.turn()).await
    }
}

impl Turns {
    fn new((each, together): (usize, usize)) -> Self {
        Self {
            each,
            callers: Mutex::default(),
            together: Arc::new(Semaphore::new(together)),
        }
    }

    async fn turn(&self) -> Option<Turn> {
        let own = {
            let caller = caller();
            let mut callers = self.callers.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
            callers.retain(|_, looks| Arc::strong_count(looks) > 1);
            Arc::clone(callers.entry(caller).or_insert_with(|| Arc::new(Semaphore::new(self.each))))
        };
        let both = async {
            Some(Turn {
                _own: own.acquire_owned().await.ok()?,
                _together: Arc::clone(&self.together).acquire_owned().await.ok()?,
            })
        };
        tokio::time::timeout(TURN_WAIT, both).await.ok().flatten()
    }
}

impl Most {
    fn is_quick(&self) -> bool {
        self.looks == QUICK_LOOKS
    }
}

/// Set as soon as the question is not answered any more, because its caller has gone.
#[derive(Default)]
struct Gone(Arc<AtomicBool>);

impl Drop for Gone {
    fn drop(&mut self) {
        self.0.store(true, Ordering::Relaxed);
    }
}

/// Why a list is not answered.
pub(super) enum NoList {
    NotExact(NotExact),
    Refused(i64, &'static str),
}

impl From<NotExact> for NoList {
    fn from(why: NotExact) -> Self {
        Self::NotExact(why)
    }
}

impl NoList {
    fn outcome(self, id: Value) -> DispatchOutcome {
        match self {
            Self::NotExact(why) => why.outcome(id),
            Self::Refused(code, msg) => err_outcome(id, code, msg, "blood-state"),
        }
    }
}

fn note_of_empty(left_out: bool) -> Map<String, Value> {
    let note = left_out.then(|| ("emptyAccountsLeftOut".to_string(), json!(true)));
    note.into_iter().collect()
}

/// What the config asks for. A filter that we do not know is refused: without it the list would be wrong.
fn parse_wanted(program: [u8; 32], cfg: Option<&Map<String, Value>>) -> Result<Wanted, &'static str> {
    let mut wanted = Wanted { program, ..Wanted::default() };
    let get = |name: &str| cfg.and_then(|cfg| cfg.get(name)).filter(|value| !value.is_null());
    if let Some(since) = get("changedSinceSlot") {
        wanted.changed_since = since.as_u64().ok_or("changedSinceSlot must be a slot")?;
    }
    let Some(filters) = get("filters") else {
        return Ok(wanted);
    };
    let filters = filters.as_array().ok_or("filters must be an array")?;
    if filters.len() > MOST_FILTERS {
        return Err("at most 8 filters supported");
    }
    for filter in filters {
        if filter.as_str() == Some("tokenAccountState") {
            wanted.token_account = true;
            continue;
        }
        let filter = filter.as_object().ok_or("filter must be an object")?;
        match (filter.get("dataSize"), filter.get("memcmp"), filter.len()) {
            (Some(size), None, 1) => {
                let size = size.as_u64().ok_or("dataSize must be a number")? as usize;
                if wanted.data_size.is_some_and(|other| other != size) {
                    // No account has two sizes.
                    wanted.memcmp.push((usize::MAX, vec![0]));
                }
                wanted.data_size = Some(size);
            }
            (None, Some(memcmp), 1) => wanted.memcmp.push(parse_memcmp(memcmp)?),
            _ => return Err("unknown filter; expected dataSize, memcmp or tokenAccountState"),
        }
    }
    Ok(wanted)
}

fn parse_memcmp(memcmp: &Value) -> Result<(usize, Vec<u8>), &'static str> {
    let offset = memcmp.get("offset").and_then(Value::as_u64).ok_or("memcmp.offset required")?;
    let text = memcmp.get("bytes").and_then(Value::as_str).ok_or("memcmp.bytes string required")?;
    let bytes = match memcmp.get("encoding").filter(|encoding| !encoding.is_null()) {
        None => bs58::decode(text).into_vec().ok(),
        Some(encoding) => match encoding.as_str() {
            Some("base58") => bs58::decode(text).into_vec().ok(),
            Some("base64") => base64::engine::general_purpose::STANDARD.decode(text).ok(),
            _ => return Err("memcmp.encoding must be base58 or base64"),
        },
    };
    let bytes = bytes.ok_or("invalid memcmp.bytes encoding")?;
    if bytes.len() > MOST_FILTER_BYTES {
        return Err("memcmp.bytes max length is 128");
    }
    Ok((offset as usize, bytes))
}

/// The page after `place`, which was the last account of a page of `slot`. In the list of a mint the amounts
/// change the order, so there the key has the slot and the amount too.
fn page_key(by_mint: bool, slot: u64, place: Place) -> String {
    if !by_mint {
        return encode_pubkey(&place.key);
    }
    let parts = [&slot.to_be_bytes()[..], &place.amount.to_be_bytes(), &place.key];
    bs58::encode(parts.concat()).into_string()
}

/// The place, and the slot of the page before if the key has it.
fn parse_page_key(by_mint: bool, text: &str) -> Option<(Place, Option<u64>)> {
    if !by_mint {
        return decode_pubkey(text).map(|key| (Place { amount: 0, key }, None));
    }
    // 48 bytes never take more than 66 letters.
    let bytes = bs58::decode(text).into_vec().ok().filter(|_| text.len() <= 66)?;
    let bytes: [u8; 48] = bytes.try_into().ok()?;
    let number = |at: usize| u64::from_be_bytes(bytes[at..at + 8].try_into().unwrap());
    let key = bytes[16..].try_into().unwrap();
    Some((Place { amount: number(8), key }, Some(number(0))))
}

impl RpcEngine {
    /// Runs `read` as a quick look. If that was not enough (`None`), it runs once more as a long one.
    pub(super) async fn look_through<T, F>(&self, list: ListOf, at: ReadAt, read: F) -> Result<(u64, T), NoList>
    where
        T: Send + 'static,
        F: Fn(&Picture, Most) -> anyhow::Result<Option<T>> + Send + Sync + 'static,
    {
        let gone = Gone::default();
        let read = Arc::new(read);
        for (turns, looks, bytes) in [
            (&self.looks.quick, QUICK_LOOKS, QUICK_BYTES),
            (&self.looks.long, usize::MAX, MOST_BYTES),
        ] {
            let turn = turns.turn().await;
            let turn = turn.ok_or(NoList::Refused(ERR_RATE_LIMITED, NO_TURN_MSG))?;
            let (read, gone) = (Arc::clone(&read), Arc::clone(&gone.0));
            let found = exact::read_picture(&self.db, list.clone(), at, move |picture| {
                let _turn = &turn;
                let most = Most {
                    rows: MAX_LIST_ACCOUNTS,
                    looks,
                    bytes,
                    until: Some(Instant::now() + LOOK_TIME),
                    gone: Arc::clone(&gone),
                };
                read(picture, most)
            });
            if let (slot, Some(value)) = found.await? {
                return Ok((slot, value));
            }
        }
        Err(NoList::Refused(ERR_RATE_LIMITED, TOO_LONG_MSG))
    }

    /// One long look at the rows as they are now, for a list that is in doubt.
    pub(super) async fn look_in_doubt<T, F>(&self, read: F) -> Result<T, NoList>
    where
        T: Send + 'static,
        F: FnOnce(&Picture, Most) -> anyhow::Result<Option<T>> + Send + 'static,
    {
        let turn = self.looks.long.turn().await;
        let turn = turn.ok_or(NoList::Refused(ERR_RATE_LIMITED, NO_TURN_MSG))?;
        let gone = Gone::default();
        let most = Most {
            until: Some(Instant::now() + LOOK_TIME),
            gone: Arc::clone(&gone.0),
            ..Most::everything()
        };
        let db = Arc::clone(&self.db);
        let look = move || {
            let _turn = turn;
            read(&db.picture_as_it_is(), most)
        };
        match tokio::task::spawn_blocking(look).await {
            Ok(Ok(found)) => found.ok_or(NoList::Refused(ERR_RATE_LIMITED, TOO_LONG_MSG)),
            Ok(Err(err)) => Err(NotExact::Failed(format!("state db error: {err}")).into()),
            Err(err) => Err(NotExact::Failed(format!("blocking task error: {err}")).into()),
        }
    }

    pub(super) async fn rpc_get_program_accounts(
        &self,
        id: Value,
        params: &Value,
        v2: bool,
    ) -> DispatchOutcome {
        let refuse = |id, msg| err_outcome(id, ERR_INVALID_PARAMS, msg, "blood-state");
        let Some(arr) = params.as_array() else {
            return refuse(id, "getProgramAccounts expects [programId, optional config]");
        };
        let Some(program) = arr.first().and_then(Value::as_str) else {
            return refuse(id, "first param must be a Base58 program pubkey");
        };
        let Some(program) = decode_pubkey(program) else {
            return refuse(id, "invalid Base58 programId");
        };
        if program == SYSTEM_PROGRAM_ID {
            return refuse(id, "getProgramAccounts on SystemProgram is disabled for safety");
        }
        let cfg = arr.get(1).and_then(Value::as_object);
        let (encoding, data_slice) = match parse_account_config(arr.get(1)) {
            Ok(form) => form,
            Err(msg) => return refuse(id, msg),
        };
        let wanted = match parse_wanted(program, cfg) {
            Ok(wanted) => wanted,
            Err(msg) => return refuse(id, msg),
        };
        let get = |name: &str| cfg.and_then(|cfg| cfg.get(name));
        let with_context = get("withContext").and_then(Value::as_bool).unwrap_or(false);
        let by_mint = matches!(wanted.mint(), Ok(Some(_)));
        let (after, page_before) = match get("paginationKey").and_then(Value::as_str) {
            Some(text) if !text.is_empty() => match parse_page_key(by_mint, text) {
                Some((place, slot)) => (Some(place), slot),
                None => return refuse(id, "invalid paginationKey for these filters"),
            },
            _ => (None, None),
        };
        let rows = match get("limit").and_then(Value::as_u64) {
            Some(limit) => (limit as usize).clamp(1, if v2 { PAGE_MOST_ROWS } else { MAX_LIST_ACCOUNTS }),
            None if v2 => PAGE_ROWS,
            None => MAX_LIST_ACCOUNTS,
        };
        let at = match self.read_at(params, 1).await {
            Ok(at) => at,
            Err(msg) => return refuse(id, msg),
        };

        let newer = match parse_commitment_from_value(arr.get(1)) {
            Ok(CommitmentLevel::Processed) => self.newer_accounts(program).await,
            _ => HashMap::new(),
        };

        // By program every account is listed. By mint the empty ones can be missing, see `Picture::knows_empty`.
        let amount = if by_mint { wanted.amount() } else { Amount::NotZero };
        let list = ListOf::Program(program, wanted.data_size, wanted.memcmp.clone());
        let found = self
            .look_through(list, at, move |picture, most| {
                if amount == Amount::Zero && !picture.knows_empty {
                    return Ok(Some(Err(EMPTY_UNKNOWN_MSG)));
                }
                let is_quick = most.is_quick();
                let mut page = picture.page(&wanted, after, &Most { rows, ..most })?;
                let newer = newer::renew(&mut page, &newer, picture.slot, after, &wanted, rows);
                let Page { mut rows, next, end, .. } = page;
                match end {
                    End::Bytes if is_quick => return Ok(None),
                    End::Rows | End::Bytes if !v2 => return Ok(Some(Err(TOO_MANY_MSG))),
                    // Some clients take a page without accounts for the end, so a page looks on until it has one.
                    End::Looks if !v2 || rows.is_empty() && is_quick => return Ok(None),
                    _ => {}
                }
                if !v2 {
                    rows.sort_unstable_by_key(|(key, _)| *key);
                }
                let accounts = encode_account_list(picture, &rows, encoding, data_slice)?;
                let next = next.map(|place| page_key(by_mint, picture.slot, place));
                Ok(Some(Ok((accounts, next, amount == Amount::Any && !picture.knows_empty, newer))))
            })
            .await;

        let (slot, accounts, next, left_out, newer) = match found {
            Ok((slot, Ok((Ok(accounts), next, left_out, newer)))) => (slot, accounts, next, left_out, newer),
            Ok((_, Ok((Err(msg), ..)))) => return refuse(id, msg),
            Ok((slot, Err(EMPTY_UNKNOWN_MSG))) => {
                let data = json!({ "exactSlot": slot, "tip": self.db.indexed_slot().max(slot) });
                return err_outcome_with_data(id, ERR_ACCOUNT_STALE, EMPTY_UNKNOWN_MSG, data, "blood-state");
            }
            Ok((_, Err(msg))) => return err_outcome(id, ERR_RATE_LIMITED, msg, "blood-state"),
            Err(why) => return why.outcome(id),
        };
        let value = if v2 {
            json!({ "accounts": accounts, "paginationKey": next })
        } else {
            json!(accounts)
        };
        let result = if with_context {
            json!({ "context": { "apiVersion": RPC_API_VERSION, "slot": slot }, "value": value })
        } else {
            value
        };
        let mut note = note_of_empty(left_out);
        if let Some(before) = page_before.filter(|before| *before != slot) {
            // What had another amount then can be on both pages or on none.
            note.insert("pageBeforeSlot".to_string(), json!(before));
        }
        if !newer.is_empty() {
            // The list shows these as they were at a slot after its own, or no longer has them because of that.
            let slots: Map<_, _> = newer.iter().map(|(key, slot)| (encode_pubkey(key), json!(slot))).collect();
            note.insert("newerAccounts".to_string(), Value::Object(slots));
        }
        with_note(ok_outcome(id, result, "blood-state"), note)
    }

    pub(super) async fn rpc_get_token_largest_accounts(
        &self,
        id: Value,
        params: &Value,
    ) -> DispatchOutcome {
        const MOST: usize = 20;
        let Some(mint) = param_arr_get(params, 0)
            .and_then(Value::as_str)
            .and_then(decode_pubkey)
        else {
            return err_outcome(
                id,
                ERR_INVALID_PARAMS,
                "getTokenLargestAccounts expects [mintPubkey]",
                "blood-state",
            );
        };
        let at = match self.read_at(params, 1).await {
            Ok(at) => at,
            Err(msg) => return err_outcome(id, ERR_INVALID_PARAMS, msg, "blood-state"),
        };

        let found = exact::read_picture(&self.db, mint, at, move |picture| {
            if picture.account(&mint)?.is_none() {
                return Ok(Err("Invalid param: could not find mint"));
            }
            let units = units::units_in(picture, &[mint])?;
            let Some(units) = units.get(&mint) else {
                return Ok(Err("Invalid param: not a Token mint"));
            };
            let largest = picture.largest(&mint, MOST)?;
            let left_out = largest.len() < MOST && !picture.knows_empty;
            let entries = largest.into_iter().map(|(key, amount)| {
                let mut entry = units.json(amount);
                entry["address"] = json!(encode_pubkey(&key));
                entry
            });
            Ok(Ok((entries.collect::<Vec<_>>(), left_out)))
        });

        match found.await {
            Ok((slot, Ok((largest, left_out)))) => with_note(
                ok_outcome(
                    id,
                    json!({
                        "context": { "apiVersion": RPC_API_VERSION, "slot": slot },
                        "value": largest,
                    }),
                    "blood-state",
                ),
                note_of_empty(left_out),
            ),
            Ok((_, Err(msg))) => err_outcome(id, ERR_INVALID_PARAMS, msg, "blood-state"),
            Err(why) => why.outcome(id),
        }
    }

    pub(super) async fn rpc_get_token_accounts_by_delegate(
        &self,
        id: Value,
        params: &Value,
    ) -> DispatchOutcome {
        let filter = match parse_token_list_filter(params, "delegate") {
            Ok(filter) => filter,
            Err(msg) => return err_outcome(id, ERR_INVALID_PARAMS, &msg, "blood-state"),
        };
        let (encoding, data_slice) = match parse_account_config(param_arr_get(params, 2)) {
            Ok(cfg) => cfg,
            Err(msg) => return err_outcome(id, ERR_INVALID_PARAMS, msg, "blood-state"),
        };
        let at = match self.read_at(params, 2).await {
            Ok(at) => at,
            Err(msg) => return err_outcome(id, ERR_INVALID_PARAMS, msg, "blood-state"),
        };

        // In a token account the delegate stands at 72: whether there is one (4 bytes), then its address.
        let mut memcmp = vec![(72, [&1u32.to_le_bytes()[..], &filter.subject].concat())];
        memcmp.extend(filter.mint.map(|mint| (0, mint.to_vec())));
        let programs = match filter.program {
            Some(program) => vec![program],
            None => vec![SPL_TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID],
        };
        let wanted: Vec<Wanted> = programs
            .into_iter()
            .map(|program| Wanted {
                program,
                data_size: (program == SPL_TOKEN_PROGRAM_ID).then_some(SPL_TOKEN_ACCOUNT_SPACE),
                memcmp: memcmp.clone(),
                token_account: true,
                ..Wanted::default()
            })
            .collect();
        let by_mint = filter.mint.is_some();

        let found = self
            .look_through(filter.subject.into(), at, move |picture, most| {
                let mut rows = Vec::new();
                for wanted in &wanted {
                    let most = Most { rows: most.rows - rows.len(), ..most.clone() };
                    let page = picture.page(wanted, None, &most)?;
                    match page.end {
                        End::All => rows.extend(page.rows),
                        End::Bytes if most.is_quick() => return Ok(None),
                        End::Rows | End::Bytes => return Ok(Some(Err(LIST_TOO_LONG_ERROR_MSG))),
                        End::Looks => return Ok(None),
                    }
                }
                rows.sort_unstable_by_key(|(key, _)| *key);
                let accounts = encode_account_list(picture, &rows, encoding, data_slice)?;
                Ok(Some(Ok((accounts, by_mint && !picture.knows_empty))))
            })
            .await;

        match found {
            Ok((slot, Ok((Ok(accounts), left_out)))) => with_note(
                ok_outcome(
                    id,
                    json!({
                        "context": { "apiVersion": RPC_API_VERSION, "slot": slot },
                        "value": accounts,
                    }),
                    "blood-state",
                ),
                note_of_empty(left_out),
            ),
            Ok((_, Ok((Err(msg), _)))) => err_outcome(id, ERR_INVALID_PARAMS, msg, "blood-state"),
            Ok((_, Err(msg))) => err_outcome(id, ERR_RATE_LIMITED, msg, "blood-state"),
            Err(why) => why.outcome(id),
        }
    }
}

#[cfg(test)]
mod tests;
