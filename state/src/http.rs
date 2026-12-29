use crate::db::StateDb;
use crate::snapshot::{run_snapshot_bootstrap, SnapshotConfig};
use crate::types::{
    decode_pubkey, decode_signature, encode_pubkey, encode_signature, SnapshotProgress,
    StateStats, StoredAccount, SPL_TOKEN_PROGRAM_ID, SYSTEM_PROGRAM_ID, TOKEN_2022_PROGRAM_ID,
    TOKEN_PROGRAM_TAG_2022, TOKEN_PROGRAM_TAG_SPL,
};
use axum::body::Bytes;
use axum::extract::{DefaultBodyLimit, Path, Query, State};
use axum::http::{HeaderMap, StatusCode};
use axum::routing::{get, post};
use axum::{Json, Router};
use base64::Engine as _;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use subtle::ConstantTimeEq;
use tokio::sync::RwLock;
use tracing::{error, info, warn};

const MAX_ACCOUNTS_BATCH: usize = 100;
const MAX_STATUSES_BATCH: usize = 256;
const MAX_SEED_BATCH: usize = 100;
const MAX_SEED_ACCOUNT_DATA: usize = 10 * 1024 * 1024;
const SEED_BODY_LIMIT: usize = 8 * 1024 * 1024;
const DEFAULT_TOKENS_LIMIT: usize = 200;
const MAX_TOKENS_LIMIT: usize = 500;
const DEFAULT_SIGS_LIMIT: usize = 50;
const MAX_SIGS_LIMIT: usize = 1_000;
const BS01_MAGIC: &[u8; 4] = b"BS01";

/// Shared application state for the Level 3 Blood State HTTP server.
pub struct AppState {
    pub db: Arc<StateDb>,
    pub send_key: String,
    pub snapshot_progress: Arc<RwLock<SnapshotProgress>>,
    pub snapshot_active: Arc<AtomicBool>,
    pub snapshot_config: SnapshotConfig,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct ErrorBody {
    ok: bool,
    error: String,
}

fn error_response(status: StatusCode, msg: impl Into<String>) -> (StatusCode, Json<ErrorBody>) {
    (
        status,
        Json(ErrorBody {
            ok: false,
            error: msg.into(),
        }),
    )
}

/// Constant-time `X-Send-Key` authentication check.
/// Returns `403 Forbidden` whenever `SEND_KEY` is configured and the request header is missing or mismatched.
fn verify_send_key(
    headers: &HeaderMap,
    expected: &str,
) -> Result<(), (StatusCode, Json<ErrorBody>)> {
    if expected.is_empty() {
        return Ok(());
    }
    let Some(provided) = headers.get("x-send-key").and_then(|v| v.to_str().ok()) else {
        return Err(error_response(
            StatusCode::FORBIDDEN,
            "missing X-Send-Key header",
        ));
    };
    if bool::from(provided.as_bytes().ct_eq(expected.as_bytes())) {
        Ok(())
    } else {
        Err(error_response(
            StatusCode::FORBIDDEN,
            "invalid X-Send-Key header",
        ))
    }
}

/// RAII guard ensuring `snapshot_active` is always cleared if the background bootstrap task exits or panics.
struct SnapshotActiveGuard(Arc<AtomicBool>);

impl Drop for SnapshotActiveGuard {
    fn drop(&mut self) {
        self.0.store(false, Ordering::Release);
    }
}

/// Spawns `run_snapshot_bootstrap` in the background if one is not already active.
/// Returns `true` if a new bootstrap task was launched, or `false` if one is already running.
pub fn spawn_snapshot_if_idle(state: &Arc<AppState>) -> bool {
    if state
        .snapshot_active
        .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
        .is_err()
    {
        return false;
    }

    let db = Arc::clone(&state.db);
    let cfg = state.snapshot_config.clone();
    let progress = Arc::clone(&state.snapshot_progress);
    let active = Arc::clone(&state.snapshot_active);

    tokio::spawn(async move {
        let _guard = SnapshotActiveGuard(Arc::clone(&active));
        if let Err(err) = run_snapshot_bootstrap(db, cfg, Arc::clone(&progress), active).await {
            error!(error = %format!("{err:#}"), "snapshot bootstrap failed");
            let mut p = progress.write().await;
            p.status = "error".to_string();
            p.last_error = Some(format!("{err:#}"));
        }
    });

    true
}

/// Builds the Axum HTTP router serving all Level 3 Blood State endpoints under `/state/*`.
pub fn build_router(state: Arc<AppState>) -> Router {
    let seed_route = post(handle_seed).layer(DefaultBodyLimit::max(SEED_BODY_LIMIT));

    Router::new()
        .route("/state/health", get(handle_health))
        .route("/state/account/:pubkey", get(handle_get_account))
        .route("/state/accounts", post(handle_post_accounts))
        .route("/state/tokens/:owner", get(handle_get_tokens))
        .route("/state/signatures/:address", get(handle_get_signatures))
        .route("/state/statuses", post(handle_post_statuses))
        .route("/state/tx/:sig", get(handle_get_tx))
        .route("/state/block/:slot", get(handle_get_block))
        .route("/state/seed", seed_route)
        .route("/state/snapshot/start", post(handle_snapshot_start))
        .with_state(state)
}

// ---------------------------------------------------------------------------
// Response & Request DTOs (camelCase JSON)
// ---------------------------------------------------------------------------

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct SnapshotProgressResponse {
    status: String,
    peer: Option<String>,
    snapshot_slot: u64,
    bytes_downloaded: u64,
    total_bytes: u64,
    accounts_loaded: u64,
    owner_tokens_loaded: u64,
    last_error: Option<String>,
}

impl From<SnapshotProgress> for SnapshotProgressResponse {
    fn from(p: SnapshotProgress) -> Self {
        Self {
            status: p.status,
            peer: p.peer,
            snapshot_slot: p.snapshot_slot,
            bytes_downloaded: p.bytes_downloaded,
            total_bytes: p.total_bytes,
            accounts_loaded: p.accounts_loaded,
            owner_tokens_loaded: p.owner_tokens_loaded,
            last_error: p.last_error,
        }
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct HealthResponse {
    ready: bool,
    snapshot_ready: bool,
    snapshot_slot: u64,
    indexed_slot: u64,
    accounts_count: u64,
    owner_tokens_count: u64,
    blocks_count: u64,
    txs_count: u64,
    sigs_count: u64,
    disk_bytes: u64,
    snapshot: SnapshotProgressResponse,
}

impl From<StateStats> for HealthResponse {
    fn from(s: StateStats) -> Self {
        Self {
            ready: s.ready,
            snapshot_ready: s.snapshot_ready,
            snapshot_slot: s.snapshot_slot,
            indexed_slot: s.indexed_slot,
            accounts_count: s.accounts_count,
            owner_tokens_count: s.owner_tokens_count,
            blocks_count: s.blocks_count,
            txs_count: s.txs_count,
            sigs_count: s.sigs_count,
            disk_bytes: s.disk_bytes,
            snapshot: SnapshotProgressResponse::from(s.snapshot),
        }
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct AccountDataResponse {
    lamports: u64,
    owner: String,
    executable: bool,
    space: usize,
    data_base64: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct AccountLookupResponse {
    slot: u64,
    known: bool,
    sure: bool,
    stale: bool,
    changed_slot: Option<u64>,
    account: Option<AccountDataResponse>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct AccountsBatchResponse {
    slot: u64,
    accounts: Vec<AccountLookupResponse>,
}

#[derive(Debug, Deserialize)]
struct TokensQuery {
    mint: Option<String>,
    program: Option<String>,
    limit: Option<usize>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct TokenAccountItemResponse {
    pubkey: String,
    mint: String,
    owner: String,
    amount: String,
    program: String,
    slot: u64,
    lamports: u64,
    data_base64: String,
    decimals: Option<u8>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct TokensResponse {
    slot: u64,
    complete: bool,
    tokens: Vec<TokenAccountItemResponse>,
}

#[derive(Debug, Deserialize)]
struct SignaturesQuery {
    limit: Option<usize>,
    before: Option<String>,
    until: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct SignatureItemResponse {
    signature: String,
    slot: u64,
    err: Value,
    memo: Option<String>,
    block_time: i64,
    confirmation_status: &'static str,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct SignaturesResponse {
    slot: u64,
    complete: bool,
    indexed_since: Option<u64>,
    signatures: Vec<SignatureItemResponse>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct StatusItemResponse {
    signature: String,
    found: bool,
    slot: u64,
    err: Value,
    confirmation_status: &'static str,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct StatusesBatchResponse {
    slot: u64,
    statuses: Vec<StatusItemResponse>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct TxResponse {
    found: bool,
    slot: u64,
    block_time: i64,
    fee: u64,
    err: Value,
    raw_base64: String,
    signers: Vec<String>,
    programs: Vec<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct BlockResponse {
    found: bool,
    slot: u64,
    blockhash: String,
    parent_slot: u64,
    block_time: i64,
    tx_count: u32,
    signatures: Vec<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SeedJsonRequest {
    slot: u64,
    accounts: Vec<SeedJsonAccount>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SeedJsonAccount {
    pubkey: String,
    #[serde(default)]
    lamports: u64,
    #[serde(default)]
    owner: Option<String>,
    #[serde(default)]
    executable: bool,
    #[serde(default)]
    data_base64: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct SeedResponse {
    ok: bool,
    seeded: usize,
    slot: u64,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct SnapshotStartResponse {
    ok: bool,
    started: bool,
    status: &'static str,
}

// ---------------------------------------------------------------------------
// Pure Mapping & Binary Seed Decoders
// ---------------------------------------------------------------------------

#[inline]
fn head_slot(db: &StateDb) -> u64 {
    db.indexed_slot().max(db.snapshot_slot())
}

fn err_option_to_json(err: Option<String>) -> Value {
    match err {
        None => Value::Null,
        Some(s) => serde_json::from_str::<Value>(&s).unwrap_or(Value::String(s)),
    }
}

fn build_account_lookup(
    head: u64,
    snapshot_ready: bool,
    stored: Option<StoredAccount>,
) -> AccountLookupResponse {
    match stored {
        Some(acct) => {
            let eff_slot = head.max(acct.slot);
            let account = if acct.lamports == 0 {
                None
            } else {
                let space = acct.data.len();
                let data_base64 = base64::engine::general_purpose::STANDARD.encode(&acct.data);
                Some(AccountDataResponse {
                    lamports: acct.lamports,
                    owner: encode_pubkey(&acct.owner),
                    executable: acct.executable,
                    space,
                    data_base64,
                })
            };
            AccountLookupResponse {
                slot: eff_slot,
                known: true,
                sure: acct.sure,
                stale: acct.stale,
                changed_slot: Some(acct.slot),
                account,
            }
        }
        None => {
            if snapshot_ready {
                // Full mainnet snapshot is loaded on NVMe: an absent key is provably empty (0 lamports).
                AccountLookupResponse {
                    slot: head,
                    known: true,
                    sure: true,
                    stale: false,
                    changed_slot: None,
                    account: None,
                }
            } else {
                AccountLookupResponse {
                    slot: head,
                    known: false,
                    sure: false,
                    stale: false,
                    changed_slot: None,
                    account: None,
                }
            }
        }
    }
}

fn unknown_account_lookup(head: u64) -> AccountLookupResponse {
    AccountLookupResponse {
        slot: head,
        known: false,
        sure: false,
        stale: false,
        changed_slot: None,
        account: None,
    }
}

fn split_tokens(body: &[u8]) -> Result<Vec<&str>, &'static str> {
    let text = std::str::from_utf8(body).map_err(|_| "request body must be valid UTF-8")?;
    let tokens: Vec<&str> = text
        .split(|c: char| c == '\n' || c == '\r' || c == ',' || c == ' ' || c == '\t')
        .filter(|s| !s.is_empty())
        .collect();
    Ok(tokens)
}

fn parse_spl_mint_decimals(acct: &StoredAccount) -> Option<u8> {
    if acct.lamports == 0 || acct.data.len() < 82 {
        return None;
    }
    if acct.owner != SPL_TOKEN_PROGRAM_ID && acct.owner != TOKEN_2022_PROGRAM_ID {
        return None;
    }
    // Offset 45 is `is_initialized` (1); offset 44 is `decimals`.
    if acct.data[45] != 1 {
        return None;
    }
    Some(acct.data[44])
}

/// Decodes the exact binary wire layout produced by `web/src/lib/blood-rpc.ts` (`encodeSeedBatch`)
/// and consumed by `svm/state_rpc.blood` (`apply_rpc_seed`):
/// `slot(u64 LE) + count(u16 LE) + count * (key(32B) + present(1B) + [owner(32B) + lamports(u64 LE) + exec(1B) + data_len(u32 LE) + data])`.
/// Also supports an optional leading 4-byte `BS01` magic prefix if raw offset-0 parsing fails.
pub fn decode_binary_seed_batch(body: &[u8]) -> Result<(u64, Vec<([u8; 32], StoredAccount)>), String> {
    match decode_binary_seed_raw(body) {
        Ok(parsed) => Ok(parsed),
        Err(raw_err) => {
            if body.len() >= 14 && &body[0..4] == BS01_MAGIC {
                decode_binary_seed_raw(&body[4..])
            } else {
                Err(raw_err)
            }
        }
    }
}

fn decode_binary_seed_raw(buf: &[u8]) -> Result<(u64, Vec<([u8; 32], StoredAccount)>), String> {
    if buf.len() < 10 {
        return Err("binary seed batch shorter than 10-byte header".to_string());
    }
    let slot = u64::from_le_bytes(buf[0..8].try_into().unwrap());
    let count = u16::from_le_bytes(buf[8..10].try_into().unwrap()) as usize;
    if count > MAX_SEED_BATCH {
        return Err(format!(
            "seed batch count {count} exceeds maximum {MAX_SEED_BATCH}"
        ));
    }

    let mut pos = 10usize;
    let mut records = Vec::with_capacity(count);

    for idx in 0..count {
        if pos + 33 > buf.len() {
            return Err(format!("truncated record header at index {idx}"));
        }
        let mut key = [0u8; 32];
        key.copy_from_slice(&buf[pos..pos + 32]);
        pos += 32;

        let present = buf[pos];
        pos += 1;

        match present {
            0 => {
                records.push((
                    key,
                    StoredAccount {
                        slot,
                        lamports: 0,
                        owner: SYSTEM_PROGRAM_ID,
                        executable: false,
                        rent_epoch: 0,
                        sure: true,
                        stale: false,
                        data: Vec::new(),
                    },
                ));
            }
            1 => {
                if pos + 45 > buf.len() {
                    return Err(format!("truncated account metadata at index {idx}"));
                }
                let mut owner = [0u8; 32];
                owner.copy_from_slice(&buf[pos..pos + 32]);
                pos += 32;

                let lamports = u64::from_le_bytes(buf[pos..pos + 8].try_into().unwrap());
                pos += 8;

                let exec_byte = buf[pos];
                if exec_byte > 1 {
                    return Err(format!("invalid executable byte {exec_byte} at index {idx}"));
                }
                pos += 1;

                let data_len = u32::from_le_bytes(buf[pos..pos + 4].try_into().unwrap()) as usize;
                pos += 4;
                if data_len > MAX_SEED_ACCOUNT_DATA {
                    return Err(format!("account data_len {data_len} exceeds max at index {idx}"));
                }
                if pos + data_len > buf.len() {
                    return Err(format!("truncated account data at index {idx}"));
                }
                let data = buf[pos..pos + data_len].to_vec();
                pos += data_len;

                let acct = if lamports == 0 {
                    StoredAccount {
                        slot,
                        lamports: 0,
                        owner: SYSTEM_PROGRAM_ID,
                        executable: false,
                        rent_epoch: 0,
                        sure: true,
                        stale: false,
                        data: Vec::new(),
                    }
                } else {
                    StoredAccount {
                        slot,
                        lamports,
                        owner,
                        executable: exec_byte == 1,
                        rent_epoch: 0,
                        sure: true,
                        stale: false,
                        data,
                    }
                };
                records.push((key, acct));
            }
            other => {
                return Err(format!("invalid present flag {other} at index {idx}"));
            }
        }
    }

    if pos != buf.len() {
        return Err(format!(
            "unexpected trailing bytes in binary seed payload ({} unread)",
            buf.len() - pos
        ));
    }

    Ok((slot, records))
}

fn decode_json_seed_batch(body: &[u8]) -> Result<(u64, Vec<([u8; 32], StoredAccount)>), String> {
    let req: SeedJsonRequest =
        serde_json::from_slice(body).map_err(|e| format!("invalid seed JSON: {e}"))?;
    if req.accounts.len() > MAX_SEED_BATCH {
        return Err(format!(
            "seed batch count {} exceeds maximum {MAX_SEED_BATCH}",
            req.accounts.len()
        ));
    }

    let mut records = Vec::with_capacity(req.accounts.len());
    for (idx, item) in req.accounts.into_iter().enumerate() {
        let key = decode_pubkey(&item.pubkey)
            .ok_or_else(|| format!("invalid pubkey at index {idx}"))?;
        if item.lamports == 0 {
            records.push((
                key,
                StoredAccount {
                    slot: req.slot,
                    lamports: 0,
                    owner: SYSTEM_PROGRAM_ID,
                    executable: false,
                    rent_epoch: 0,
                    sure: true,
                    stale: false,
                    data: Vec::new(),
                },
            ));
            continue;
        }

        let owner_str = item
            .owner
            .as_deref()
            .ok_or_else(|| format!("missing owner for funded account at index {idx}"))?;
        let owner = decode_pubkey(owner_str)
            .ok_or_else(|| format!("invalid owner pubkey at index {idx}"))?;
        let data = match item.data_base64.as_deref() {
            Some(b64) if !b64.is_empty() => base64::engine::general_purpose::STANDARD
                .decode(b64)
                .map_err(|e| format!("invalid dataBase64 at index {idx}: {e}"))?,
            _ => Vec::new(),
        };
        if data.len() > MAX_SEED_ACCOUNT_DATA {
            return Err(format!(
                "account data length {} exceeds max at index {idx}",
                data.len()
            ));
        }

        records.push((
            key,
            StoredAccount {
                slot: req.slot,
                lamports: item.lamports,
                owner,
                executable: item.executable,
                rent_epoch: 0,
                sure: true,
                stale: false,
                data,
            },
        ));
    }

    Ok((req.slot, records))
}

// ---------------------------------------------------------------------------
// HTTP Route Handlers
// ---------------------------------------------------------------------------

async fn handle_health(
    State(state): State<Arc<AppState>>,
) -> Result<Json<HealthResponse>, (StatusCode, Json<ErrorBody>)> {
    let progress = state.snapshot_progress.read().await.clone();
    let db = Arc::clone(&state.db);
    let stats = tokio::task::spawn_blocking(move || db.stats(progress))
        .await
        .map_err(|e| error_response(StatusCode::INTERNAL_SERVER_ERROR, format!("task error: {e}")))?;
    Ok(Json(HealthResponse::from(stats)))
}

async fn handle_get_account(
    State(state): State<Arc<AppState>>,
    Path(pubkey_str): Path<String>,
) -> Result<Json<AccountLookupResponse>, (StatusCode, Json<ErrorBody>)> {
    let key = decode_pubkey(&pubkey_str)
        .ok_or_else(|| error_response(StatusCode::BAD_REQUEST, "invalid base58 pubkey"))?;
    let db = Arc::clone(&state.db);
    let resp = tokio::task::spawn_blocking(move || -> anyhow::Result<AccountLookupResponse> {
        let head = head_slot(db.as_ref());
        let snap_ready = db.is_snapshot_ready();
        let stored = db.get_account(&key)?;
        Ok(build_account_lookup(head, snap_ready, stored))
    })
    .await
    .map_err(|e| error_response(StatusCode::INTERNAL_SERVER_ERROR, format!("task error: {e}")))?
    .map_err(|e| error_response(StatusCode::INTERNAL_SERVER_ERROR, format!("db error: {e}")))?;

    Ok(Json(resp))
}

async fn handle_post_accounts(
    State(state): State<Arc<AppState>>,
    body: Bytes,
) -> Result<Json<AccountsBatchResponse>, (StatusCode, Json<ErrorBody>)> {
    let tokens: Vec<String> = split_tokens(&body)
        .map_err(|e| error_response(StatusCode::BAD_REQUEST, e))?
        .into_iter()
        .map(ToString::to_string)
        .collect();

    if tokens.len() > MAX_ACCOUNTS_BATCH {
        return Err(error_response(
            StatusCode::BAD_REQUEST,
            format!("too many pubkeys (max {MAX_ACCOUNTS_BATCH})"),
        ));
    }

    let db = Arc::clone(&state.db);
    let resp = tokio::task::spawn_blocking(move || -> anyhow::Result<AccountsBatchResponse> {
        let head = head_slot(db.as_ref());
        let snap_ready = db.is_snapshot_ready();

        let mut valid_keys = Vec::with_capacity(tokens.len());
        let mut valid_positions = Vec::with_capacity(tokens.len());
        for (idx, tok) in tokens.iter().enumerate() {
            if let Some(pk) = decode_pubkey(tok) {
                valid_keys.push(pk);
                valid_positions.push(idx);
            }
        }

        let fetched = db.get_accounts_batch(&valid_keys)?;
        let mut out: Vec<AccountLookupResponse> = (0..tokens.len())
            .map(|_| unknown_account_lookup(head))
            .collect();

        let mut max_slot = head;
        for (pos, stored) in valid_positions.into_iter().zip(fetched.into_iter()) {
            let item = build_account_lookup(head, snap_ready, stored);
            if item.slot > max_slot {
                max_slot = item.slot;
            }
            out[pos] = item;
        }

        Ok(AccountsBatchResponse {
            slot: max_slot,
            accounts: out,
        })
    })
    .await
    .map_err(|e| error_response(StatusCode::INTERNAL_SERVER_ERROR, format!("task error: {e}")))?
    .map_err(|e| error_response(StatusCode::INTERNAL_SERVER_ERROR, format!("db error: {e}")))?;

    Ok(Json(resp))
}

async fn handle_get_tokens(
    State(state): State<Arc<AppState>>,
    Path(owner_str): Path<String>,
    Query(query): Query<TokensQuery>,
) -> Result<Json<TokensResponse>, (StatusCode, Json<ErrorBody>)> {
    let owner_key = decode_pubkey(&owner_str)
        .ok_or_else(|| error_response(StatusCode::BAD_REQUEST, "invalid owner pubkey"))?;

    let mint_filter = match query.mint.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        Some(m) => Some(
            decode_pubkey(m)
                .ok_or_else(|| error_response(StatusCode::BAD_REQUEST, "invalid mint filter"))?,
        ),
        None => None,
    };

    let mut unsupported_program = false;
    let program_filter: Option<u8> = match query
        .program
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        None => None,
        Some(p) if p.eq_ignore_ascii_case("spl") => Some(TOKEN_PROGRAM_TAG_SPL),
        Some(p) if p.eq_ignore_ascii_case("token2022") || p.eq_ignore_ascii_case("token-2022") => {
            Some(TOKEN_PROGRAM_TAG_2022)
        }
        Some(p) => {
            let pk = decode_pubkey(p)
                .ok_or_else(|| error_response(StatusCode::BAD_REQUEST, "invalid program filter"))?;
            if pk == SPL_TOKEN_PROGRAM_ID {
                Some(TOKEN_PROGRAM_TAG_SPL)
            } else if pk == TOKEN_2022_PROGRAM_ID {
                Some(TOKEN_PROGRAM_TAG_2022)
            } else {
                unsupported_program = true;
                None
            }
        }
    };

    let limit = query
        .limit
        .unwrap_or(DEFAULT_TOKENS_LIMIT)
        .min(MAX_TOKENS_LIMIT);

    let db = Arc::clone(&state.db);
    let resp = tokio::task::spawn_blocking(move || -> anyhow::Result<TokensResponse> {
        let head = head_slot(db.as_ref());
        let complete = db.is_snapshot_ready();

        if unsupported_program || limit == 0 {
            return Ok(TokensResponse {
                slot: head,
                complete,
                tokens: Vec::new(),
            });
        }

        let entries = db.get_owner_tokens(&owner_key, mint_filter.as_ref(), program_filter, limit)?;
        if entries.is_empty() {
            return Ok(TokensResponse {
                slot: head,
                complete,
                tokens: Vec::new(),
            });
        }

        let token_keys: Vec<[u8; 32]> = entries.iter().map(|e| e.token_account).collect();
        let token_accounts = db.get_accounts_batch(&token_keys)?;

        // Batch-read unique mint accounts from NVMe to provide accurate SPL/T22 decimals at 0 RPC.
        let mut unique_mints: Vec<[u8; 32]> = Vec::new();
        let mut seen_mints: HashSet<[u8; 32]> = HashSet::new();
        for e in &entries {
            if seen_mints.insert(e.mint) {
                unique_mints.push(e.mint);
            }
        }
        let mint_accounts = db.get_accounts_batch(&unique_mints)?;
        let mut mint_decimals: HashMap<[u8; 32], u8> = HashMap::with_capacity(unique_mints.len());
        for (mint_pk, maybe_acct) in unique_mints.into_iter().zip(mint_accounts.into_iter()) {
            if let Some(acct) = maybe_acct {
                if let Some(dec) = parse_spl_mint_decimals(&acct) {
                    mint_decimals.insert(mint_pk, dec);
                }
            }
        }

        let owner_b58 = encode_pubkey(&owner_key);
        let spl_b58 = encode_pubkey(&SPL_TOKEN_PROGRAM_ID);
        let t22_b58 = encode_pubkey(&TOKEN_2022_PROGRAM_ID);

        let mut tokens = Vec::with_capacity(entries.len());
        let mut max_slot = head;

        for (entry, maybe_acct) in entries.into_iter().zip(token_accounts.into_iter()) {
            let Some(acct) = maybe_acct else {
                continue;
            };
            if acct.lamports == 0 {
                continue;
            }
            let item_slot = acct.slot.max(entry.slot);
            if item_slot > max_slot {
                max_slot = item_slot;
            }
            let program = if entry.program == TOKEN_PROGRAM_TAG_2022 {
                t22_b58.clone()
            } else {
                spl_b58.clone()
            };
            let data_base64 = base64::engine::general_purpose::STANDARD.encode(&acct.data);
            tokens.push(TokenAccountItemResponse {
                pubkey: encode_pubkey(&entry.token_account),
                mint: encode_pubkey(&entry.mint),
                owner: owner_b58.clone(),
                amount: entry.amount.to_string(),
                program,
                slot: item_slot,
                lamports: acct.lamports,
                data_base64,
                decimals: mint_decimals.get(&entry.mint).copied(),
            });
        }

        Ok(TokensResponse {
            slot: max_slot,
            complete,
            tokens,
        })
    })
    .await
    .map_err(|e| error_response(StatusCode::INTERNAL_SERVER_ERROR, format!("task error: {e}")))?
    .map_err(|e| error_response(StatusCode::INTERNAL_SERVER_ERROR, format!("db error: {e}")))?;

    Ok(Json(resp))
}

async fn handle_get_signatures(
    State(state): State<Arc<AppState>>,
    Path(addr_str): Path<String>,
    Query(query): Query<SignaturesQuery>,
) -> Result<Json<SignaturesResponse>, (StatusCode, Json<ErrorBody>)> {
    let addr = decode_pubkey(&addr_str)
        .ok_or_else(|| error_response(StatusCode::BAD_REQUEST, "invalid Solana address"))?;

    let before = match query
        .before
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        Some(s) => Some(
            decode_signature(s)
                .ok_or_else(|| error_response(StatusCode::BAD_REQUEST, "invalid before signature"))?,
        ),
        None => None,
    };

    let until = match query
        .until
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        Some(s) => Some(
            decode_signature(s)
                .ok_or_else(|| error_response(StatusCode::BAD_REQUEST, "invalid until signature"))?,
        ),
        None => None,
    };

    let limit = query
        .limit
        .unwrap_or(DEFAULT_SIGS_LIMIT)
        .min(MAX_SIGS_LIMIT);

    let db = Arc::clone(&state.db);
    let resp = tokio::task::spawn_blocking(move || -> anyhow::Result<SignaturesResponse> {
        let head = head_slot(db.as_ref());
        let snap = db.snapshot_slot();
        let indexed_since = if snap > 0 { Some(snap) } else { None };
        let rows = db.get_signatures_for_address(&addr, limit, before.as_ref(), until.as_ref())?;
        let signatures = rows
            .into_iter()
            .map(|r| SignatureItemResponse {
                signature: encode_signature(&r.signature),
                slot: r.slot,
                err: err_option_to_json(r.err),
                memo: None,
                block_time: r.block_time,
                confirmation_status: "confirmed",
            })
            .collect();

        Ok(SignaturesResponse {
            slot: head,
            complete: false,
            indexed_since,
            signatures,
        })
    })
    .await
    .map_err(|e| error_response(StatusCode::INTERNAL_SERVER_ERROR, format!("task error: {e}")))?
    .map_err(|e| error_response(StatusCode::INTERNAL_SERVER_ERROR, format!("db error: {e}")))?;

    Ok(Json(resp))
}

async fn handle_post_statuses(
    State(state): State<Arc<AppState>>,
    body: Bytes,
) -> Result<Json<StatusesBatchResponse>, (StatusCode, Json<ErrorBody>)> {
    let tokens: Vec<String> = split_tokens(&body)
        .map_err(|e| error_response(StatusCode::BAD_REQUEST, e))?
        .into_iter()
        .map(ToString::to_string)
        .collect();

    if tokens.len() > MAX_STATUSES_BATCH {
        return Err(error_response(
            StatusCode::BAD_REQUEST,
            format!("too many signatures (max {MAX_STATUSES_BATCH})"),
        ));
    }

    let db = Arc::clone(&state.db);
    let resp = tokio::task::spawn_blocking(move || -> anyhow::Result<StatusesBatchResponse> {
        let head = head_slot(db.as_ref());

        let mut valid_sigs = Vec::with_capacity(tokens.len());
        let mut valid_positions = Vec::with_capacity(tokens.len());
        for (idx, tok) in tokens.iter().enumerate() {
            if let Some(sig) = decode_signature(tok) {
                valid_sigs.push(sig);
                valid_positions.push(idx);
            }
        }

        let fetched = db.get_txs_status_batch(&valid_sigs)?;
        let mut out: Vec<StatusItemResponse> = tokens
            .iter()
            .map(|sig_str| StatusItemResponse {
                signature: sig_str.clone(),
                found: false,
                slot: 0,
                err: Value::Null,
                confirmation_status: "confirmed",
            })
            .collect();

        let mut max_slot = head;
        for (pos, maybe_status) in valid_positions.into_iter().zip(fetched.into_iter()) {
            if let Some((tx_slot, err_opt)) = maybe_status {
                if tx_slot > max_slot {
                    max_slot = tx_slot;
                }
                out[pos].found = true;
                out[pos].slot = tx_slot;
                out[pos].err = err_option_to_json(err_opt);
            }
        }

        Ok(StatusesBatchResponse {
            slot: max_slot,
            statuses: out,
        })
    })
    .await
    .map_err(|e| error_response(StatusCode::INTERNAL_SERVER_ERROR, format!("task error: {e}")))?
    .map_err(|e| error_response(StatusCode::INTERNAL_SERVER_ERROR, format!("db error: {e}")))?;

    Ok(Json(resp))
}

async fn handle_get_tx(
    State(state): State<Arc<AppState>>,
    Path(sig_str): Path<String>,
) -> Result<Json<TxResponse>, (StatusCode, Json<ErrorBody>)> {
    let sig = decode_signature(&sig_str)
        .ok_or_else(|| error_response(StatusCode::BAD_REQUEST, "invalid transaction signature"))?;

    let db = Arc::clone(&state.db);
    let found = tokio::task::spawn_blocking(move || db.get_tx(&sig))
        .await
        .map_err(|e| error_response(StatusCode::INTERNAL_SERVER_ERROR, format!("task error: {e}")))?
        .map_err(|e| error_response(StatusCode::INTERNAL_SERVER_ERROR, format!("db error: {e}")))?;

    let Some(tx) = found else {
        return Err(error_response(
            StatusCode::NOT_FOUND,
            "transaction not found",
        ));
    };

    Ok(Json(TxResponse {
        found: true,
        slot: tx.slot,
        block_time: tx.block_time,
        fee: tx.fee,
        err: err_option_to_json(tx.err),
        raw_base64: base64::engine::general_purpose::STANDARD.encode(&tx.raw),
        signers: tx.signers.iter().map(encode_pubkey).collect(),
        programs: tx.programs.iter().map(encode_pubkey).collect(),
    }))
}

async fn handle_get_block(
    State(state): State<Arc<AppState>>,
    Path(slot_str): Path<String>,
) -> Result<Json<BlockResponse>, (StatusCode, Json<ErrorBody>)> {
    let slot: u64 = slot_str
        .parse()
        .map_err(|_| error_response(StatusCode::BAD_REQUEST, "invalid slot number"))?;

    let db = Arc::clone(&state.db);
    let found = tokio::task::spawn_blocking(move || db.get_block(slot))
        .await
        .map_err(|e| error_response(StatusCode::INTERNAL_SERVER_ERROR, format!("task error: {e}")))?
        .map_err(|e| error_response(StatusCode::INTERNAL_SERVER_ERROR, format!("db error: {e}")))?;

    let Some(blk) = found else {
        return Err(error_response(StatusCode::NOT_FOUND, "block not found"));
    };

    Ok(Json(BlockResponse {
        found: true,
        slot: blk.slot,
        blockhash: blk.blockhash,
        parent_slot: blk.parent_slot,
        block_time: blk.block_time,
        tx_count: blk.tx_count,
        signatures: blk.signatures,
    }))
}

async fn handle_seed(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    body: Bytes,
) -> Result<Json<SeedResponse>, (StatusCode, Json<ErrorBody>)> {
    verify_send_key(&headers, &state.send_key)?;

    if body.is_empty() {
        return Err(error_response(StatusCode::BAD_REQUEST, "empty seed body"));
    }

    let first_non_ws = body.iter().copied().find(|b| !b.is_ascii_whitespace());
    let content_type = headers
        .get("content-type")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    let looks_json = first_non_ws == Some(b'{')
        || content_type.to_ascii_lowercase().contains("application/json");

    let (slot, records) = if looks_json {
        decode_json_seed_batch(&body)
            .map_err(|e| error_response(StatusCode::BAD_REQUEST, e))?
    } else {
        decode_binary_seed_batch(&body)
            .map_err(|e| error_response(StatusCode::BAD_REQUEST, e))?
    };

    if records.is_empty() {
        return Ok(Json(SeedResponse {
            ok: true,
            seeded: 0,
            slot,
        }));
    }

    let db = Arc::clone(&state.db);
    let seeded = tokio::task::spawn_blocking(move || -> anyhow::Result<usize> {
        let keys: Vec<[u8; 32]> = records.iter().map(|(k, _)| *k).collect();
        let existing = db.get_accounts_batch(&keys)?;

        let mut to_write = Vec::with_capacity(records.len());
        for ((key, acct), cur) in records.into_iter().zip(existing.into_iter()) {
            // Preserve freshness: never overwrite a strictly newer non-stale record.
            if let Some(prev) = cur {
                if !prev.stale && prev.slot > acct.slot {
                    continue;
                }
            }
            to_write.push((key, acct));
        }

        let count = to_write.len();
        if count > 0 {
            db.put_accounts_batch(&to_write)?;
        }
        Ok(count)
    })
    .await
    .map_err(|e| error_response(StatusCode::INTERNAL_SERVER_ERROR, format!("task error: {e}")))?
    .map_err(|e| error_response(StatusCode::INTERNAL_SERVER_ERROR, format!("db error: {e}")))?;

    Ok(Json(SeedResponse {
        ok: true,
        seeded,
        slot,
    }))
}

async fn handle_snapshot_start(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
) -> Result<(StatusCode, Json<SnapshotStartResponse>), (StatusCode, Json<ErrorBody>)> {
    verify_send_key(&headers, &state.send_key)?;

    if spawn_snapshot_if_idle(&state) {
        info!("snapshot bootstrap triggered on demand via POST /state/snapshot/start");
        Ok((
            StatusCode::ACCEPTED,
            Json(SnapshotStartResponse {
                ok: true,
                started: true,
                status: "started",
            }),
        ))
    } else {
        warn!("POST /state/snapshot/start ignored because snapshot bootstrap is already running");
        Ok((
            StatusCode::ACCEPTED,
            Json(SnapshotStartResponse {
                ok: true,
                started: false,
                status: "already_running",
            }),
        ))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::types::{StoredBlock, StoredTx};
    use tempfile::tempdir;
    use tokio::net::TcpListener;

    async fn spawn_test_server(
        send_key: &str,
    ) -> (String, Arc<AppState>, tempfile::TempDir) {
        let dir = tempdir().unwrap();
        let db = Arc::new(StateDb::open(dir.path(), 32).unwrap());
        let state = Arc::new(AppState {
            db,
            send_key: send_key.to_string(),
            snapshot_progress: Arc::new(RwLock::new(SnapshotProgress::default())),
            snapshot_active: Arc::new(AtomicBool::new(false)),
            snapshot_config: SnapshotConfig::default(),
        });
        let router = build_router(Arc::clone(&state));
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            let _ = axum::serve(listener, router).await;
        });
        (format!("http://{addr}"), state, dir)
    }

    fn encode_web_seed_batch(
        slot: u64,
        records: &[([u8; 32], Option<([u8; 32], u64, bool, &[u8])>)],
    ) -> Vec<u8> {
        let mut out = Vec::new();
        out.extend_from_slice(&slot.to_le_bytes());
        out.extend_from_slice(&(records.len() as u16).to_le_bytes());
        for (key, maybe_acc) in records {
            out.extend_from_slice(key);
            match maybe_acc {
                None => out.push(0),
                Some((owner, lamports, exec, data)) => {
                    out.push(1);
                    out.extend_from_slice(owner);
                    out.extend_from_slice(&lamports.to_le_bytes());
                    out.push(u8::from(*exec));
                    out.extend_from_slice(&(data.len() as u32).to_le_bytes());
                    out.extend_from_slice(data);
                }
            }
        }
        out
    }

    #[tokio::test]
    async fn health_accounts_tokens_sigs_tx_block_endpoints_work_end_to_end() {
        let (base, state, _dir) = spawn_test_server("super-secret-key").await;
        let client = reqwest::Client::new();

        let owner = [0x11u8; 32];
        let mint_a = [0x22u8; 32];
        let mint_b = [0x23u8; 32];
        let tok_a = [0x31u8; 32];
        let tok_b = [0x32u8; 32];
        let closed_acct = [0x33u8; 32];
        let absent_acct = [0x34u8; 32];

        // Mint A (SPL, decimals=6) and Mint B (Token-2022, decimals=9)
        let mut mint_a_data = vec![0u8; 82];
        mint_a_data[44] = 6;
        mint_a_data[45] = 1;
        let mut mint_b_data = vec![0u8; 82];
        mint_b_data[44] = 9;
        mint_b_data[45] = 1;

        let mut tok_a_data = vec![0u8; 165];
        tok_a_data[0..32].copy_from_slice(&mint_a);
        tok_a_data[32..64].copy_from_slice(&owner);
        tok_a_data[64..72].copy_from_slice(&500_000_000u64.to_le_bytes());
        tok_a_data[108] = 1;

        let mut tok_b_data = vec![0u8; 170];
        tok_b_data[0..32].copy_from_slice(&mint_b);
        tok_b_data[32..64].copy_from_slice(&owner);
        tok_b_data[64..72].copy_from_slice(&9_000_000_000u64.to_le_bytes());
        tok_b_data[108] = 1;
        tok_b_data[165] = 2;

        state
            .db
            .put_accounts_batch(&[
                (
                    mint_a,
                    StoredAccount {
                        slot: 1_000,
                        lamports: 1_461_600,
                        owner: SPL_TOKEN_PROGRAM_ID,
                        executable: false,
                        rent_epoch: 0,
                        sure: true,
                        stale: false,
                        data: mint_a_data,
                    },
                ),
                (
                    mint_b,
                    StoredAccount {
                        slot: 1_000,
                        lamports: 1_461_600,
                        owner: TOKEN_2022_PROGRAM_ID,
                        executable: false,
                        rent_epoch: 0,
                        sure: true,
                        stale: false,
                        data: mint_b_data,
                    },
                ),
                (
                    tok_a,
                    StoredAccount {
                        slot: 1_000,
                        lamports: 2_039_280,
                        owner: SPL_TOKEN_PROGRAM_ID,
                        executable: false,
                        rent_epoch: 0,
                        sure: true,
                        stale: false,
                        data: tok_a_data.clone(),
                    },
                ),
                (
                    tok_b,
                    StoredAccount {
                        slot: 1_001,
                        lamports: 2_157_600,
                        owner: TOKEN_2022_PROGRAM_ID,
                        executable: false,
                        rent_epoch: 0,
                        sure: true,
                        stale: false,
                        data: tok_b_data.clone(),
                    },
                ),
                (
                    closed_acct,
                    StoredAccount {
                        slot: 1_002,
                        lamports: 0,
                        owner: SYSTEM_PROGRAM_ID,
                        executable: false,
                        rent_epoch: 0,
                        sure: true,
                        stale: false,
                        data: Vec::new(),
                    },
                ),
            ])
            .unwrap();

        let mut sig1 = [0u8; 64];
        sig1[0] = 7;
        let mut sig2 = [0u8; 64];
        sig2[0] = 8;
        let sig1_b58 = encode_signature(&sig1);
        let sig2_b58 = encode_signature(&sig2);

        state
            .db
            .put_block_and_txs(
                &StoredBlock {
                    slot: 1_005,
                    blockhash: encode_pubkey(&[0xAA; 32]),
                    parent_slot: 1_004,
                    block_time: 1_750_000_005,
                    tx_count: 2,
                    signatures: vec![sig1_b58.clone(), sig2_b58.clone()],
                },
                &[
                    StoredTx {
                        signature: sig1,
                        slot: 1_005,
                        tx_index: 0,
                        block_time: 1_750_000_005,
                        fee: 5_000,
                        err: None,
                        signers: vec![owner],
                        writable: vec![owner, tok_a],
                        programs: vec![SPL_TOKEN_PROGRAM_ID],
                        raw: vec![1, 2, 3],
                    },
                    StoredTx {
                        signature: sig2,
                        slot: 1_005,
                        tx_index: 1,
                        block_time: 1_750_000_005,
                        fee: 10_000,
                        err: Some("{\"Custom\":9}".to_string()),
                        signers: vec![owner],
                        writable: vec![owner],
                        programs: vec![SYSTEM_PROGRAM_ID],
                        raw: vec![4, 5, 6],
                    },
                ],
            )
            .unwrap();

        // 1. Health endpoint emits camelCase keys
        let health: Value = client
            .get(format!("{base}/state/health"))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(health["ready"], true);
        assert_eq!(health["snapshotReady"], false);
        assert_eq!(health["indexedSlot"], 1_005);
        assert_eq!(health["blocksCount"], 1);
        assert_eq!(health["txsCount"], 2);
        assert!(health["snapshot"]["snapshotSlot"].is_u64());

        // 2. Absent account before snapshot ready -> known: false
        let absent_before: Value = client
            .get(format!("{base}/state/account/{}", encode_pubkey(&absent_acct)))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(absent_before["known"], false);
        assert_eq!(absent_before["sure"], false);

        // Mark snapshot ready and re-check absent + closed + present accounts!
        state.db.set_snapshot_ready(1_005).unwrap();
        let absent_after: Value = client
            .get(format!("{base}/state/account/{}", encode_pubkey(&absent_acct)))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(absent_after["known"], true);
        assert_eq!(absent_after["sure"], true);
        assert!(absent_after["account"].is_null());

        let closed_res: Value = client
            .get(format!("{base}/state/account/{}", encode_pubkey(&closed_acct)))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(closed_res["known"], true);
        assert_eq!(closed_res["sure"], true);
        assert_eq!(closed_res["changedSlot"], 1_002);
        assert!(closed_res["account"].is_null());

        // 3. Batch POST /state/accounts
        let batch_res: Value = client
            .post(format!("{base}/state/accounts"))
            .body(format!("{}\n{}", encode_pubkey(&tok_a), encode_pubkey(&closed_acct)))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(batch_res["accounts"].as_array().unwrap().len(), 2);
        assert_eq!(batch_res["accounts"][0]["account"]["lamports"], 2_039_280);
        assert_eq!(batch_res["accounts"][0]["account"]["space"], 165);
        assert!(batch_res["accounts"][1]["account"].is_null());

        // 4. GET /state/tokens/:owner (all, program=token2022, mint filter)
        let toks_all: Value = client
            .get(format!("{base}/state/tokens/{}", encode_pubkey(&owner)))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(toks_all["complete"], true);
        assert_eq!(toks_all["tokens"].as_array().unwrap().len(), 2);

        let toks_t22: Value = client
            .get(format!(
                "{base}/state/tokens/{}?program=token2022",
                encode_pubkey(&owner)
            ))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(toks_t22["tokens"].as_array().unwrap().len(), 1);
        assert_eq!(toks_t22["tokens"][0]["amount"], "9000000000");
        assert_eq!(toks_t22["tokens"][0]["decimals"], 9);
        assert_eq!(
            toks_t22["tokens"][0]["dataBase64"],
            base64::engine::general_purpose::STANDARD.encode(&tok_b_data)
        );

        // 5. GET /state/signatures/:address
        let sigs: Value = client
            .get(format!(
                "{base}/state/signatures/{}?limit=10",
                encode_pubkey(&owner)
            ))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(sigs["complete"], false);
        assert_eq!(sigs["signatures"].as_array().unwrap().len(), 2);
        assert_eq!(sigs["signatures"][0]["signature"], sig2_b58);
        assert_eq!(sigs["signatures"][0]["err"]["Custom"], 9);
        assert_eq!(sigs["signatures"][1]["signature"], sig1_b58);
        assert!(sigs["signatures"][1]["err"].is_null());

        // 6. POST /state/statuses
        let unknown_sig = encode_signature(&[0x55u8; 64]);
        let statuses: Value = client
            .post(format!("{base}/state/statuses"))
            .body(format!("{sig1_b58},{sig2_b58},{unknown_sig}"))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(statuses["statuses"][0]["found"], true);
        assert_eq!(statuses["statuses"][0]["slot"], 1_005);
        assert_eq!(statuses["statuses"][1]["found"], true);
        assert_eq!(statuses["statuses"][1]["err"]["Custom"], 9);
        assert_eq!(statuses["statuses"][2]["found"], false);

        // 7. GET /state/tx/:sig (200 & 404)
        let tx_ok: Value = client
            .get(format!("{base}/state/tx/{sig1_b58}"))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(tx_ok["found"], true);
        assert_eq!(tx_ok["fee"], 5_000);
        assert_eq!(
            tx_ok["rawBase64"],
            base64::engine::general_purpose::STANDARD.encode([1u8, 2, 3])
        );
        let tx_404 = client
            .get(format!("{base}/state/tx/{unknown_sig}"))
            .send()
            .await
            .unwrap();
        assert_eq!(tx_404.status(), StatusCode::NOT_FOUND);

        // 8. GET /state/block/:slot (200 & 404)
        let blk_ok: Value = client
            .get(format!("{base}/state/block/1005"))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(blk_ok["found"], true);
        assert_eq!(blk_ok["txCount"], 2);
        let blk_404 = client
            .get(format!("{base}/state/block/999999"))
            .send()
            .await
            .unwrap();
        assert_eq!(blk_404.status(), StatusCode::NOT_FOUND);
    }

    #[tokio::test]
    async fn seed_and_snapshot_start_enforce_auth_and_decode_json_and_binary_formats() {
        let (base, state, _dir) = spawn_test_server("top-secret-42").await;
        let client = reqwest::Client::new();

        let key_a = [0x41u8; 32];
        let key_b = [0x42u8; 32];
        let key_c = [0x43u8; 32];
        let bin_payload = encode_web_seed_batch(
            5_000,
            &[
                (key_a, Some((SPL_TOKEN_PROGRAM_ID, 9_999, true, &[0xDE, 0xAD, 0xBE, 0xEF]))),
                (key_b, None),
            ],
        );

        // Missing key -> 403
        let r_missing = client
            .post(format!("{base}/state/seed"))
            .body(bin_payload.clone())
            .send()
            .await
            .unwrap();
        assert_eq!(r_missing.status(), StatusCode::FORBIDDEN);

        // Wrong key -> 403
        let r_wrong = client
            .post(format!("{base}/state/seed"))
            .header("X-Send-Key", "wrong-key")
            .body(bin_payload.clone())
            .send()
            .await
            .unwrap();
        assert_eq!(r_wrong.status(), StatusCode::FORBIDDEN);

        // Correct key + exact binary encodeSeedBatch payload -> 200
        let r_bin = client
            .post(format!("{base}/state/seed"))
            .header("X-Send-Key", "top-secret-42")
            .body(bin_payload)
            .send()
            .await
            .unwrap();
        assert_eq!(r_bin.status(), StatusCode::OK);
        let j_bin: Value = r_bin.json().await.unwrap();
        assert_eq!(j_bin["ok"], true);
        assert_eq!(j_bin["seeded"], 2);
        assert_eq!(j_bin["slot"], 5_000);

        let stored_a = state.db.get_account(&key_a).unwrap().unwrap();
        assert_eq!(stored_a.slot, 5_000);
        assert_eq!(stored_a.lamports, 9_999);
        assert!(stored_a.executable);
        assert_eq!(stored_a.data, vec![0xDE, 0xAD, 0xBE, 0xEF]);

        let stored_b = state.db.get_account(&key_b).unwrap().unwrap();
        assert_eq!(stored_b.lamports, 0);

        // Stale binary seed (slot 4999 < 5000) must NOT overwrite key_a!
        let mut bs01_prefixed = BS01_MAGIC.to_vec();
        bs01_prefixed.extend_from_slice(&encode_web_seed_batch(
            4_999,
            &[(key_a, Some((SYSTEM_PROGRAM_ID, 1, false, &[])))],
        ));
        let r_stale: Value = client
            .post(format!("{base}/state/seed"))
            .header("X-Send-Key", "top-secret-42")
            .body(bs01_prefixed)
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(r_stale["seeded"], 0);
        assert_eq!(state.db.get_account(&key_a).unwrap().unwrap().lamports, 9_999);

        // JSON seed payload -> 200
        let json_body = serde_json::json!({
            "slot": 5_010,
            "accounts": [{
                "pubkey": encode_pubkey(&key_c),
                "lamports": 123_456,
                "owner": encode_pubkey(&SYSTEM_PROGRAM_ID),
                "executable": false,
                "dataBase64": base64::engine::general_purpose::STANDARD.encode([1u8, 2, 3, 4])
            }]
        });
        let r_json: Value = client
            .post(format!("{base}/state/seed"))
            .header("X-Send-Key", "top-secret-42")
            .json(&json_body)
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(r_json["ok"], true);
        assert_eq!(r_json["seeded"], 1);
        assert_eq!(state.db.get_account(&key_c).unwrap().unwrap().lamports, 123_456);

        // POST /state/snapshot/start auth + idempotency when already active
        let snap_unauth = client
            .post(format!("{base}/state/snapshot/start"))
            .send()
            .await
            .unwrap();
        assert_eq!(snap_unauth.status(), StatusCode::FORBIDDEN);

        state.snapshot_active.store(true, Ordering::Release);
        let snap_busy = client
            .post(format!("{base}/state/snapshot/start"))
            .header("X-Send-Key", "top-secret-42")
            .send()
            .await
            .unwrap();
        assert_eq!(snap_busy.status(), StatusCode::ACCEPTED);
        let snap_body: Value = snap_busy.json().await.unwrap();
        assert_eq!(snap_body["started"], false);
        assert_eq!(snap_body["status"], "already_running");
    }
}
