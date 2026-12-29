use crate::db::StateDb;
use crate::events::{SubscriptionHub, WsStats};
use crate::jito::{
    BundleStatusesResult, InflightBundleStatusesResult, JitoRelay, JitoRpcError,
    JITO_TIP_ACCOUNTS,
};
use crate::rpc::{
    extract_client_ip, handle_rpc_get, handle_rpc_options, handle_rpc_post, RpcEngine, RpcGetQuery,
};
use crate::schedule::{ScheduleManager, ScheduleStatusResponse};
use crate::snapshot::{run_snapshot_bootstrap, SnapshotConfig};
use crate::types::{
    decode_pubkey, decode_signature, encode_pubkey, encode_signature, SnapshotProgress,
    StateStats, StoredAccount, SPL_TOKEN_PROGRAM_ID, SYSTEM_PROGRAM_ID, TOKEN_2022_PROGRAM_ID,
    TOKEN_PROGRAM_TAG_2022, TOKEN_PROGRAM_TAG_SPL,
};
use axum::body::Bytes;
use axum::extract::ws::WebSocketUpgrade;
use axum::extract::{DefaultBodyLimit, Path, Query, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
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
const RPC_BODY_LIMIT: usize = 262_144;
const DEFAULT_TOKENS_LIMIT: usize = 200;
const MAX_TOKENS_LIMIT: usize = 500;
const DEFAULT_SIGS_LIMIT: usize = 50;
const MAX_SIGS_LIMIT: usize = 1_000;
const BS01_MAGIC: &[u8; 4] = b"BS01";
const JITO_ERR_INVALID_PARAMS: i64 = -32602;
const JITO_ERR_RATE_LIMITED: i64 = -32097;
const JITO_ERR_SERVER: i64 = -32000;

/// Shared application state for the Level 3 Blood State HTTP server.
pub struct AppState {
    pub db: Arc<StateDb>,
    pub hub: Arc<SubscriptionHub>,
    pub jito: Arc<JitoRelay>,
    pub schedule: Arc<ScheduleManager>,
    pub rpc: Arc<RpcEngine>,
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

/// Builds the Axum HTTP router serving all Level 3 Blood State endpoints under `/state/*`, `/ws`,
/// direct single-hop Solana JSON-RPC 2.0 on `/`, `/rpc`, and `/state/rpc` (including read-only
/// `GET /rpc?m=...`), idempotent HTTP/3 0-RTT CDN-cacheable `GET /v1/*` routes, and WebSocket
/// upgrade defense-in-depth on `GET /`.
pub fn build_router(state: Arc<AppState>) -> Router {
    // Attach the shared SubscriptionHub so RpcEngine reads 0-hop FeeOracle snapshots
    // and publishes `bloodStateSubscribe` deltas on live slot/blockhash/fee advances.
    state.rpc.attach_hub(Arc::clone(&state.hub));

    let seed_route = post(handle_seed).layer(DefaultBodyLimit::max(SEED_BODY_LIMIT));
    let root_route = get(handle_root_get)
        .post(handle_rpc_post)
        .options(handle_rpc_options)
        .layer(DefaultBodyLimit::max(RPC_BODY_LIMIT));
    let rpc_route = || {
        get(handle_rpc_get)
            .post(handle_rpc_post)
            .options(handle_rpc_options)
            .layer(DefaultBodyLimit::max(RPC_BODY_LIMIT))
    };

    Router::new()
        .route("/", root_route)
        .route("/rpc", rpc_route())
        .route("/state/rpc", rpc_route())
        .route("/v1/slot", get(handle_v1_slot).options(handle_rpc_options))
        .route(
            "/v1/blockhash",
            get(handle_v1_blockhash).options(handle_rpc_options),
        )
        .route("/v1/fees", get(handle_v1_fees).options(handle_rpc_options))
        .route(
            "/v1/tip-floor",
            get(handle_v1_tip_floor).options(handle_rpc_options),
        )
        .route(
            "/v1/schedule",
            get(handle_v1_schedule).options(handle_rpc_options),
        )
        .route("/v1/live", get(handle_v1_live).options(handle_rpc_options))
        .route(
            "/v1/overview",
            get(handle_v1_overview).options(handle_rpc_options),
        )
        .route(
            "/v1/tx/:sig",
            get(handle_v1_tx).options(handle_rpc_options),
        )
        .route(
            "/v1/block/:slot",
            get(handle_v1_block).options(handle_rpc_options),
        )
        .route("/state/v1/slot", get(handle_v1_slot).options(handle_rpc_options))
        .route(
            "/state/v1/blockhash",
            get(handle_v1_blockhash).options(handle_rpc_options),
        )
        .route("/state/v1/fees", get(handle_v1_fees).options(handle_rpc_options))
        .route(
            "/state/v1/tip-floor",
            get(handle_v1_tip_floor).options(handle_rpc_options),
        )
        .route(
            "/state/v1/schedule",
            get(handle_v1_schedule).options(handle_rpc_options),
        )
        .route("/state/v1/live", get(handle_v1_live).options(handle_rpc_options))
        .route(
            "/state/v1/overview",
            get(handle_v1_overview).options(handle_rpc_options),
        )
        .route(
            "/state/v1/tx/:sig",
            get(handle_v1_tx).options(handle_rpc_options),
        )
        .route(
            "/state/v1/block/:slot",
            get(handle_v1_block).options(handle_rpc_options),
        )
        .route("/state/health", get(handle_health))
        .route("/state/schedule", get(handle_get_schedule))
        .route("/state/schedule/refresh", post(handle_schedule_refresh))
        .route("/state/ws", get(ws_endpoint))
        .route("/ws", get(ws_endpoint))
        .route("/state/account/:pubkey", get(handle_get_account))
        .route("/state/accounts", post(handle_post_accounts))
        .route("/state/tokens/:owner", get(handle_get_tokens))
        .route("/state/signatures/:address", get(handle_get_signatures))
        .route("/state/statuses", post(handle_post_statuses))
        .route("/state/tx/:sig", get(handle_get_tx))
        .route("/state/block/:slot", get(handle_get_block))
        .route("/state/seed", seed_route)
        .route("/state/snapshot/start", post(handle_snapshot_start))
        .route("/state/backfill-indexes", post(handle_backfill_indexes))
        .route("/state/jito/tips", get(handle_jito_tips))
        .route("/state/jito/bundles", post(handle_jito_bundles))
        .route("/state/jito/transactions", post(handle_jito_transactions))
        .route("/state/jito/statuses", post(handle_jito_statuses))
        .route("/state/jito/inflight", post(handle_jito_inflight))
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
    ws: WsStats,
}

impl HealthResponse {
    fn from_stats(s: StateStats, ws: WsStats) -> Self {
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
            ws,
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

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct ScheduleRefreshResponse {
    ok: bool,
    epochs_synced: usize,
    schedule: ScheduleStatusResponse,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct JitoTipsResponse {
    tip_accounts: &'static [&'static str; 8],
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct JitoBundlesRequest {
    transactions: Vec<String>,
    #[serde(default)]
    encoding: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct JitoTransactionRequest {
    transaction: String,
    #[serde(default)]
    encoding: Option<String>,
    #[serde(default)]
    bundle_only: bool,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct JitoBundleIdsRequest {
    bundle_ids: Vec<String>,
}

#[derive(Debug, Serialize)]
#[serde(untagged)]
enum JitoBundlesResponse {
    Ok {
        ok: bool,
        #[serde(rename = "bundleId")]
        bundle_id: String,
        region: String,
    },
    Err {
        ok: bool,
        code: i64,
        message: String,
    },
}

#[derive(Debug, Serialize)]
#[serde(untagged)]
enum JitoTransactionResponse {
    Ok {
        ok: bool,
        signature: String,
        #[serde(rename = "bundleId")]
        bundle_id: Option<String>,
        region: String,
    },
    Err {
        ok: bool,
        code: i64,
        message: String,
    },
}

#[derive(Debug, Serialize)]
#[serde(untagged)]
enum JitoRpcResultResponse<T: Serialize> {
    Ok {
        ok: bool,
        result: T,
        region: String,
    },
    Err {
        ok: bool,
        code: i64,
        message: String,
    },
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

#[derive(Debug, Default, Deserialize)]
struct V1FeesQuery {
    account: Option<String>,
}

#[derive(Debug, Default, Deserialize)]
struct V1TxQuery {
    encoding: Option<String>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct V1BlockQuery {
    transaction_details: Option<String>,
}

async fn handle_root_get(
    ws: Option<WebSocketUpgrade>,
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    query: Query<RpcGetQuery>,
) -> Response {
    if let Some(ws) = ws {
        let client_ip = extract_client_ip(&headers);
        return crate::ws::handle_ws_upgrade(
            ws,
            Arc::clone(&state.hub),
            Arc::clone(&state.db),
            Arc::clone(&state.rpc),
            client_ip,
        )
        .await;
    }
    handle_rpc_get(State(state), headers, query).await
}

async fn ws_endpoint(
    ws: WebSocketUpgrade,
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
) -> Response {
    let client_ip = extract_client_ip(&headers);
    crate::ws::handle_ws_upgrade(
        ws,
        Arc::clone(&state.hub),
        Arc::clone(&state.db),
        Arc::clone(&state.rpc),
        client_ip,
    )
    .await
}

async fn handle_v1_slot(State(state): State<Arc<AppState>>, headers: HeaderMap) -> Response {
    state.rpc.handle_v1_slot(&headers).await
}

async fn handle_v1_blockhash(State(state): State<Arc<AppState>>, headers: HeaderMap) -> Response {
    state.rpc.handle_v1_blockhash(&headers).await
}

async fn handle_v1_fees(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Query(q): Query<V1FeesQuery>,
) -> Response {
    state.rpc.handle_v1_fees(&headers, q.account.as_deref()).await
}

async fn handle_v1_tip_floor(State(state): State<Arc<AppState>>) -> Response {
    let val = match state.hub.tip_oracle().snapshot() {
        Some(s) => serde_json::to_value(&s).unwrap_or(serde_json::Value::Null),
        None => serde_json::json!({
            "slot": state.db.indexed_slot().max(state.db.snapshot_slot()),
            "slots": 0,
            "samples": 0,
            "landed_tips_25th_percentile": 0.0,
            "landed_tips_50th_percentile": 0.0,
            "landed_tips_75th_percentile": 0.0,
            "landed_tips_95th_percentile": 0.0,
            "landed_tips_99th_percentile": 0.0,
            "ema_landed_tips_50th_percentile": 0.0,
        }),
    };
    (
        StatusCode::OK,
        [
            (axum::http::header::CONTENT_TYPE, "application/json"),
            (
                axum::http::header::CACHE_CONTROL,
                "public, max-age=1, stale-while-revalidate=3",
            ),
            (axum::http::header::ACCESS_CONTROL_ALLOW_ORIGIN, "*"),
        ],
        val.to_string(),
    )
        .into_response()
}

async fn handle_backfill_indexes(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
) -> Response {
    if let Err(err_resp) = verify_send_key(&headers, &state.send_key) {
        return err_resp.into_response();
    }
    if state.db.is_indexes_ready() {
        return (
            StatusCode::OK,
            Json(serde_json::json!({ "ok": true, "status": "already_ready" })),
        )
            .into_response();
    }
    let db = Arc::clone(&state.db);
    tokio::task::spawn_blocking(move || match db.backfill_program_and_mint_indexes() {
        Ok((prog, holders)) => {
            info!(
                program_accounts = prog,
                mint_holders = holders,
                "completed online CF_PROGRAM_ACCOUNTS & CF_MINT_HOLDERS backfill"
            );
        }
        Err(err) => {
            warn!(error = %err, "online index backfill failed");
        }
    });
    (
        StatusCode::ACCEPTED,
        Json(serde_json::json!({ "ok": true, "status": "started" })),
    )
        .into_response()
}

async fn handle_v1_schedule(State(state): State<Arc<AppState>>, headers: HeaderMap) -> Response {
    state.rpc.handle_v1_schedule(&headers).await
}

async fn handle_v1_live(State(state): State<Arc<AppState>>, headers: HeaderMap) -> Response {
    state.rpc.handle_v1_live(&headers).await
}

async fn handle_v1_overview(State(state): State<Arc<AppState>>, headers: HeaderMap) -> Response {
    state.rpc.handle_v1_overview(&headers).await
}

async fn handle_v1_tx(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(sig): Path<String>,
    Query(q): Query<V1TxQuery>,
) -> Response {
    state
        .rpc
        .handle_v1_tx(&headers, &sig, q.encoding.as_deref())
        .await
}

async fn handle_v1_block(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(slot): Path<String>,
    Query(q): Query<V1BlockQuery>,
) -> Response {
    state
        .rpc
        .handle_v1_block(&headers, &slot, q.transaction_details.as_deref())
        .await
}

async fn handle_health(
    State(state): State<Arc<AppState>>,
) -> Result<Json<HealthResponse>, (StatusCode, Json<ErrorBody>)> {
    let progress = state.snapshot_progress.read().await.clone();
    let ws_stats = state.hub.stats();
    let db = Arc::clone(&state.db);
    let stats = tokio::task::spawn_blocking(move || db.stats(progress))
        .await
        .map_err(|e| error_response(StatusCode::INTERNAL_SERVER_ERROR, format!("task error: {e}")))?;
    Ok(Json(HealthResponse::from_stats(stats, ws_stats)))
}

async fn handle_get_schedule(State(state): State<Arc<AppState>>) -> Json<ScheduleStatusResponse> {
    Json(state.schedule.status())
}

async fn handle_schedule_refresh(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
) -> Result<Json<ScheduleRefreshResponse>, (StatusCode, Json<ErrorBody>)> {
    verify_send_key(&headers, &state.send_key)?;

    let status_slot = state.schedule.status().current_slot;
    let slot = if status_slot > 0 {
        status_slot
    } else {
        head_slot(state.db.as_ref())
    };
    let current_epoch = if slot > 0 {
        state.schedule.epoch_schedule().get_epoch(slot)
    } else {
        0
    };

    info!(
        slot,
        current_epoch,
        "P2P snapshot manifest EpochStakes refresh requested via POST /state/schedule/refresh"
    );

    let epochs_synced = crate::schedule::sync_epoch_stakes_from_manifest(
        &state.db,
        &state.schedule,
        &state.snapshot_config,
        current_epoch,
    )
    .await
    .map_err(|err| {
        let msg = format!("{err:#}");
        warn!(
            slot,
            current_epoch,
            error = %msg,
            "POST /state/schedule/refresh failed"
        );
        error_response(StatusCode::BAD_GATEWAY, msg)
    })?;

    Ok(Json(ScheduleRefreshResponse {
        ok: true,
        epochs_synced,
        schedule: state.schedule.status(),
    }))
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

fn map_jito_error(err: &anyhow::Error) -> (i64, String) {
    if let Some(rpc_err) = err.downcast_ref::<JitoRpcError>() {
        return (rpc_err.code, rpc_err.message.clone());
    }
    let msg = err.to_string();
    let lower = msg.to_ascii_lowercase();
    let code = if lower.contains("requires at least")
        || lower.contains("requires a non-empty")
        || lower.contains("accepts at most")
        || lower.contains("contains an empty")
        || lower.contains("unsupported jito transaction encoding")
    {
        JITO_ERR_INVALID_PARAMS
    } else if lower.contains("-32097")
        || lower.contains("http 429")
        || lower.contains("rate limit")
        || lower.contains("rate-limit")
        || lower.contains("too many requests")
        || lower.contains("congested")
    {
        JITO_ERR_RATE_LIMITED
    } else {
        JITO_ERR_SERVER
    };
    (code, msg)
}

async fn handle_jito_tips() -> Json<JitoTipsResponse> {
    Json(JitoTipsResponse {
        tip_accounts: &JITO_TIP_ACCOUNTS,
    })
}

async fn handle_jito_bundles(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    body: Bytes,
) -> Result<Json<JitoBundlesResponse>, (StatusCode, Json<ErrorBody>)> {
    verify_send_key(&headers, &state.send_key)?;

    let req: JitoBundlesRequest = serde_json::from_slice(&body)
        .map_err(|e| error_response(StatusCode::BAD_REQUEST, format!("invalid JSON body: {e}")))?;

    match state
        .jito
        .send_bundle(&req.transactions, req.encoding.as_deref())
        .await
    {
        Ok(res) => Ok(Json(JitoBundlesResponse::Ok {
            ok: true,
            bundle_id: res.result,
            region: res.region,
        })),
        Err(err) => {
            let (code, message) = map_jito_error(&err);
            Ok(Json(JitoBundlesResponse::Err {
                ok: false,
                code,
                message,
            }))
        }
    }
}

async fn handle_jito_transactions(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    body: Bytes,
) -> Result<Json<JitoTransactionResponse>, (StatusCode, Json<ErrorBody>)> {
    verify_send_key(&headers, &state.send_key)?;

    let req: JitoTransactionRequest = serde_json::from_slice(&body)
        .map_err(|e| error_response(StatusCode::BAD_REQUEST, format!("invalid JSON body: {e}")))?;

    match state
        .jito
        .send_transaction(&req.transaction, req.encoding.as_deref(), req.bundle_only)
        .await
    {
        Ok(res) => Ok(Json(JitoTransactionResponse::Ok {
            ok: true,
            signature: res.result,
            bundle_id: res.bundle_id,
            region: res.region,
        })),
        Err(err) => {
            let (code, message) = map_jito_error(&err);
            Ok(Json(JitoTransactionResponse::Err {
                ok: false,
                code,
                message,
            }))
        }
    }
}

async fn handle_jito_statuses(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    body: Bytes,
) -> Result<Json<JitoRpcResultResponse<BundleStatusesResult>>, (StatusCode, Json<ErrorBody>)> {
    verify_send_key(&headers, &state.send_key)?;

    let req: JitoBundleIdsRequest = serde_json::from_slice(&body)
        .map_err(|e| error_response(StatusCode::BAD_REQUEST, format!("invalid JSON body: {e}")))?;

    match state.jito.get_bundle_statuses(&req.bundle_ids).await {
        Ok(res) => Ok(Json(JitoRpcResultResponse::Ok {
            ok: true,
            result: res.result,
            region: res.region,
        })),
        Err(err) => {
            let (code, message) = map_jito_error(&err);
            Ok(Json(JitoRpcResultResponse::Err {
                ok: false,
                code,
                message,
            }))
        }
    }
}

async fn handle_jito_inflight(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    body: Bytes,
) -> Result<Json<JitoRpcResultResponse<InflightBundleStatusesResult>>, (StatusCode, Json<ErrorBody>)>
{
    verify_send_key(&headers, &state.send_key)?;

    let req: JitoBundleIdsRequest = serde_json::from_slice(&body)
        .map_err(|e| error_response(StatusCode::BAD_REQUEST, format!("invalid JSON body: {e}")))?;

    match state.jito.get_inflight_bundle_statuses(&req.bundle_ids).await {
        Ok(res) => Ok(Json(JitoRpcResultResponse::Ok {
            ok: true,
            result: res.result,
            region: res.region,
        })),
        Err(err) => {
            let (code, message) = map_jito_error(&err);
            Ok(Json(JitoRpcResultResponse::Err {
                ok: false,
                code,
                message,
            }))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::jito::{JitoConfig, JITO_BUNDLE_ID_HEADER};
    use crate::types::{StoredBlock, StoredTx};
    use axum::http::header::{HeaderName, HeaderValue};
    use tempfile::tempdir;
    use tokio::net::TcpListener;

    async fn spawn_test_server_with_jito(
        send_key: &str,
        jito: Arc<JitoRelay>,
    ) -> (String, Arc<AppState>, tempfile::TempDir) {
        let dir = tempdir().unwrap();
        let db = Arc::new(StateDb::open(dir.path(), 32).unwrap());
        let schedule = Arc::new(ScheduleManager::new());
        let rpc = Arc::new(RpcEngine::new(
            Arc::clone(&db),
            Arc::clone(&jito),
            Arc::clone(&schedule),
            "http://127.0.0.1:1".to_string(),
            send_key.to_string(),
        ));
        let state = Arc::new(AppState {
            db,
            hub: Arc::new(SubscriptionHub::new()),
            jito,
            schedule,
            rpc,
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

    async fn spawn_test_server(
        send_key: &str,
    ) -> (String, Arc<AppState>, tempfile::TempDir) {
        let jito = Arc::new(JitoRelay::new(JitoConfig::default()).unwrap());
        spawn_test_server_with_jito(send_key, jito).await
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
        assert_eq!(health["ws"]["clients"], 0);
        assert_eq!(health["ws"]["subscriptions"], 0);
        assert_eq!(health["ws"]["notificationsSent"], 0);

        // Verify both /state/ws and /ws routes are mounted (plain GET returns non-404 upgrade error).
        let ws_plain = client.get(format!("{base}/ws")).send().await.unwrap();
        assert_ne!(ws_plain.status(), StatusCode::NOT_FOUND);
        let state_ws_plain = client.get(format!("{base}/state/ws")).send().await.unwrap();
        assert_ne!(state_ws_plain.status(), StatusCode::NOT_FOUND);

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

    #[tokio::test]
    async fn jito_tips_and_send_key_auth_enforcement() {
        let (base, _state, _dir) = spawn_test_server("jito-secret-key").await;
        let client = reqwest::Client::new();

        // Read-only GET /state/jito/tips requires no X-Send-Key and returns all 8 tip accounts.
        let tips_resp = client
            .get(format!("{base}/state/jito/tips"))
            .send()
            .await
            .unwrap();
        assert_eq!(tips_resp.status(), StatusCode::OK);
        let tips_json: Value = tips_resp.json().await.unwrap();
        let tips = tips_json["tipAccounts"].as_array().unwrap();
        assert_eq!(tips.len(), 8);
        for (idx, expected) in JITO_TIP_ACCOUNTS.iter().enumerate() {
            assert_eq!(tips[idx].as_str(), Some(*expected));
        }

        // Missing or wrong X-Send-Key on POST /state/jito/bundles -> 403 Forbidden.
        let bundle_body = serde_json::json!({
            "transactions": ["AQIDBA=="],
            "encoding": "base64"
        });
        let r_missing = client
            .post(format!("{base}/state/jito/bundles"))
            .json(&bundle_body)
            .send()
            .await
            .unwrap();
        assert_eq!(r_missing.status(), StatusCode::FORBIDDEN);

        let r_empty_unauth = client
            .post(format!("{base}/state/jito/bundles"))
            .send()
            .await
            .unwrap();
        assert_eq!(r_empty_unauth.status(), StatusCode::FORBIDDEN);

        let r_wrong = client
            .post(format!("{base}/state/jito/bundles"))
            .header("X-Send-Key", "wrong-key")
            .json(&bundle_body)
            .send()
            .await
            .unwrap();
        assert_eq!(r_wrong.status(), StatusCode::FORBIDDEN);

        // Other authenticated Jito POST routes also enforce X-Send-Key -> 403 Forbidden.
        for path in [
            "/state/jito/transactions",
            "/state/jito/statuses",
            "/state/jito/inflight",
        ] {
            let r = client
                .post(format!("{base}{path}"))
                .json(&serde_json::json!({}))
                .send()
                .await
                .unwrap();
            assert_eq!(r.status(), StatusCode::FORBIDDEN, "expected 403 on {path}");
        }
    }

    #[tokio::test]
    async fn jito_endpoints_round_trip_with_mock_block_engine() {
        async fn mock_bundles(Json(body): Json<Value>) -> Json<Value> {
            let method = body.get("method").and_then(Value::as_str).unwrap_or("");
            match method {
                "sendBundle" => {
                    let first_tx = body["params"][0][0].as_str().unwrap_or("");
                    if first_tx == "trigger-rpc-error" {
                        Json(serde_json::json!({
                            "jsonrpc": "2.0",
                            "error": {
                                "code": -32602,
                                "message": "Invalid bundle tx"
                            },
                            "id": 1
                        }))
                    } else {
                        assert_eq!(body["params"][1]["encoding"], "base64");
                        Json(serde_json::json!({
                            "jsonrpc": "2.0",
                            "result": "bundle-id-999",
                            "id": 1
                        }))
                    }
                }
                "getBundleStatuses" => Json(serde_json::json!({
                    "jsonrpc": "2.0",
                    "result": {
                        "context": { "slot": 487411788 },
                        "value": [{
                            "bundle_id": "bundle-id-999",
                            "transactions": ["sig1"],
                            "slot": 487411780,
                            "confirmation_status": "confirmed",
                            "err": { "Ok": null }
                        }]
                    },
                    "id": 1
                })),
                "getInflightBundleStatuses" => Json(serde_json::json!({
                    "jsonrpc": "2.0",
                    "result": {
                        "context": { "slot": 487411783 },
                        "value": [{
                            "bundle_id": "bundle-id-999",
                            "status": "Landed",
                            "landed_slot": 487411780
                        }]
                    },
                    "id": 1
                })),
                other => panic!("unexpected mock Jito bundles method: {other}"),
            }
        }

        async fn mock_transactions(
            Query(query): Query<HashMap<String, String>>,
            Json(body): Json<Value>,
        ) -> (StatusCode, HeaderMap, Json<Value>) {
            assert_eq!(body["method"], "sendTransaction");
            let mut resp_headers = HeaderMap::new();
            if query.get("bundleOnly").map(String::as_str) == Some("true") {
                resp_headers.insert(
                    HeaderName::from_static(JITO_BUNDLE_ID_HEADER),
                    HeaderValue::from_static("hdr-bundle-42"),
                );
            }
            (
                StatusCode::OK,
                resp_headers,
                Json(serde_json::json!({
                    "jsonrpc": "2.0",
                    "result": "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp",
                    "id": 1
                })),
            )
        }

        let mock_router = Router::new()
            .route("/api/v1/bundles", post(mock_bundles))
            .route("/api/v1/transactions", post(mock_transactions));
        let mock_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let mock_addr = mock_listener.local_addr().unwrap();
        tokio::spawn(async move {
            let _ = axum::serve(mock_listener, mock_router).await;
        });
        let mock_url = format!("http://{mock_addr}");

        let relay = Arc::new(
            JitoRelay::new(JitoConfig {
                regions: vec![mock_url.clone()],
                ..JitoConfig::default()
            })
            .unwrap(),
        );
        let (base, _state, _dir) = spawn_test_server_with_jito("jito-secret-key", relay).await;
        let client = reqwest::Client::new();

        // 1. POST /state/jito/bundles -> 200 ok: true
        let r_bundle = client
            .post(format!("{base}/state/jito/bundles"))
            .header("X-Send-Key", "jito-secret-key")
            .json(&serde_json::json!({
                "transactions": ["AQIDBA=="],
                "encoding": "base64"
            }))
            .send()
            .await
            .unwrap();
        assert_eq!(r_bundle.status(), StatusCode::OK);
        let j_bundle: Value = r_bundle.json().await.unwrap();
        assert_eq!(j_bundle["ok"], true);
        assert_eq!(j_bundle["bundleId"], "bundle-id-999");
        assert_eq!(j_bundle["region"], mock_url);

        // 2. POST /state/jito/bundles RPC error -> 200 structured { ok: false, code, message }
        let r_bundle_err = client
            .post(format!("{base}/state/jito/bundles"))
            .header("X-Send-Key", "jito-secret-key")
            .json(&serde_json::json!({
                "transactions": ["trigger-rpc-error"],
                "encoding": "base58"
            }))
            .send()
            .await
            .unwrap();
        assert_eq!(r_bundle_err.status(), StatusCode::OK);
        let j_bundle_err: Value = r_bundle_err.json().await.unwrap();
        assert_eq!(j_bundle_err["ok"], false);
        assert_eq!(j_bundle_err["code"], -32602);
        assert_eq!(j_bundle_err["message"], "Invalid bundle tx");

        // 3. POST /state/jito/bundles invalid empty params -> 200 structured { ok: false, code: -32602 }
        let r_bundle_empty = client
            .post(format!("{base}/state/jito/bundles"))
            .header("X-Send-Key", "jito-secret-key")
            .json(&serde_json::json!({
                "transactions": [],
                "encoding": "base64"
            }))
            .send()
            .await
            .unwrap();
        assert_eq!(r_bundle_empty.status(), StatusCode::OK);
        let j_bundle_empty: Value = r_bundle_empty.json().await.unwrap();
        assert_eq!(j_bundle_empty["ok"], false);
        assert_eq!(j_bundle_empty["code"], -32602);

        // 4. POST /state/jito/transactions (bundleOnly: true -> returns bundleId from x-bundle-id)
        let r_tx_bo = client
            .post(format!("{base}/state/jito/transactions"))
            .header("X-Send-Key", "jito-secret-key")
            .json(&serde_json::json!({
                "transaction": "AQID",
                "encoding": "base64",
                "bundleOnly": true
            }))
            .send()
            .await
            .unwrap();
        assert_eq!(r_tx_bo.status(), StatusCode::OK);
        let j_tx_bo: Value = r_tx_bo.json().await.unwrap();
        assert_eq!(j_tx_bo["ok"], true);
        assert_eq!(j_tx_bo["signature"], "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp");
        assert_eq!(j_tx_bo["bundleId"], "hdr-bundle-42");
        assert_eq!(j_tx_bo["region"], mock_url);

        // 5. POST /state/jito/transactions (bundleOnly: false -> bundleId is null)
        let r_tx_plain = client
            .post(format!("{base}/state/jito/transactions"))
            .header("X-Send-Key", "jito-secret-key")
            .json(&serde_json::json!({
                "transaction": "AQID",
                "encoding": "base58",
                "bundleOnly": false
            }))
            .send()
            .await
            .unwrap();
        assert_eq!(r_tx_plain.status(), StatusCode::OK);
        let j_tx_plain: Value = r_tx_plain.json().await.unwrap();
        assert_eq!(j_tx_plain["ok"], true);
        assert_eq!(j_tx_plain["signature"], "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp");
        assert!(j_tx_plain["bundleId"].is_null());
        assert_eq!(j_tx_plain["region"], mock_url);

        // 6. POST /state/jito/statuses -> 200 ok: true with Jito result object
        let r_statuses = client
            .post(format!("{base}/state/jito/statuses"))
            .header("X-Send-Key", "jito-secret-key")
            .json(&serde_json::json!({
                "bundleIds": ["bundle-id-999"]
            }))
            .send()
            .await
            .unwrap();
        assert_eq!(r_statuses.status(), StatusCode::OK);
        let j_statuses: Value = r_statuses.json().await.unwrap();
        assert_eq!(j_statuses["ok"], true);
        assert_eq!(j_statuses["region"], mock_url);
        assert_eq!(j_statuses["result"]["context"]["slot"], 487411788);
        assert_eq!(j_statuses["result"]["value"][0]["bundle_id"], "bundle-id-999");
        assert_eq!(
            j_statuses["result"]["value"][0]["confirmation_status"],
            "confirmed"
        );

        // 7. POST /state/jito/inflight -> 200 ok: true with Jito inflight result object
        let r_inflight = client
            .post(format!("{base}/state/jito/inflight"))
            .header("X-Send-Key", "jito-secret-key")
            .json(&serde_json::json!({
                "bundleIds": ["bundle-id-999"]
            }))
            .send()
            .await
            .unwrap();
        assert_eq!(r_inflight.status(), StatusCode::OK);
        let j_inflight: Value = r_inflight.json().await.unwrap();
        assert_eq!(j_inflight["ok"], true);
        assert_eq!(j_inflight["region"], mock_url);
        assert_eq!(j_inflight["result"]["context"]["slot"], 487411783);
        assert_eq!(j_inflight["result"]["value"][0]["bundle_id"], "bundle-id-999");
        assert_eq!(j_inflight["result"]["value"][0]["status"], "Landed");
        assert_eq!(j_inflight["result"]["value"][0]["landed_slot"], 487411780);
    }

    #[tokio::test]
    async fn schedule_endpoint_serves_camel_case_prophet_status() {
        let (base, state, _dir) = spawn_test_server("sched-key").await;
        let client = reqwest::Client::new();

        // Warmup state before any schedule is loaded
        let initial: Value = client
            .get(format!("{base}/state/schedule"))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(initial["ready"], false);
        assert_eq!(initial["strict"], false);
        assert_eq!(initial["source"], "warming");
        assert!(initial["accuracyBps"].is_null());
        assert_eq!(initial["verifiedTurns"], 0);
        assert_eq!(initial["upcoming"].as_array().unwrap().len(), 0);

        // Install a computed ChaCha20 schedule and audit 4 matching turns
        let leader = [0x99u8; 32];
        let epoch = 900u64;
        let sched = crate::schedule::compute_epoch_leader_schedule(
            epoch,
            vec![(leader, 25_000_000_000)],
            4_000,
        )
        .unwrap();
        let first_slot = sched.first_slot;
        state
            .schedule
            .set_active_schedule(sched, "chacha20-nvme", false);
        state.schedule.audit_observed_blocks(&[
            (first_slot, leader),
            (first_slot + 4, leader),
            (first_slot + 8, leader),
            (first_slot + 12, leader),
        ]);

        let active: Value = client
            .get(format!("{base}/state/schedule"))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(active["ready"], true);
        assert_eq!(active["epoch"], epoch);
        assert_eq!(active["strict"], true);
        assert_eq!(active["source"], "chacha20-nvme");
        assert_eq!(active["accuracyBps"], 10_000);
        assert_eq!(active["verifiedTurns"], 4);
        assert_eq!(active["matchedTurns"], 4);
        assert_eq!(active["mismatchedTurns"], 0);
        assert_eq!(active["activeValidators"], 1);
        assert_eq!(active["totalStakeSol"], 25.0);
        assert!(!active["upcoming"].as_array().unwrap().is_empty());
        assert_eq!(
            active["upcoming"][0]["leader"].as_str(),
            Some(encode_pubkey(&leader).as_str())
        );
    }

    #[tokio::test]
    async fn schedule_refresh_endpoint_enforces_send_key_and_returns_502_on_fetch_error() {
        // Bind a local mock server returning 404 so the P2P fetch fails deterministically without
        // touching any external network host.
        async fn not_found() -> StatusCode {
            StatusCode::NOT_FOUND
        }
        let mock_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let mock_addr = mock_listener.local_addr().unwrap();
        let mock_srv = tokio::spawn(async move {
            let _ = axum::serve(
                mock_listener,
                Router::new().route("/full-snapshot-100-Hash.tar.zst", get(not_found)),
            )
            .await;
        });

        let dir = tempdir().unwrap();
        let db = Arc::new(StateDb::open(dir.path(), 32).unwrap());
        let jito = Arc::new(JitoRelay::new(JitoConfig::default()).unwrap());
        let schedule = Arc::new(ScheduleManager::new());
        let rpc = Arc::new(RpcEngine::new(
            Arc::clone(&db),
            Arc::clone(&jito),
            Arc::clone(&schedule),
            "http://127.0.0.1:1".to_string(),
            "refresh-secret".to_string(),
        ));
        let state = Arc::new(AppState {
            db,
            hub: Arc::new(SubscriptionHub::new()),
            jito,
            schedule,
            rpc,
            send_key: "refresh-secret".to_string(),
            snapshot_progress: Arc::new(RwLock::new(SnapshotProgress::default())),
            snapshot_active: Arc::new(AtomicBool::new(false)),
            snapshot_config: SnapshotConfig {
                node_url: String::new(),
                explicit_url: Some(format!(
                    "http://{mock_addr}/full-snapshot-100-Hash.tar.zst"
                )),
                extra_peers: Vec::new(),
                min_speed_mbps: 1.0,
            },
        });
        let router = build_router(Arc::clone(&state));
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let srv = tokio::spawn(async move {
            let _ = axum::serve(listener, router).await;
        });

        let client = reqwest::Client::new();
        let url = format!("http://{addr}/state/schedule/refresh");

        // Missing key -> 403 Forbidden
        let r_unauth = client.post(&url).send().await.unwrap();
        assert_eq!(r_unauth.status(), StatusCode::FORBIDDEN);

        // Wrong key -> 403 Forbidden
        let r_wrong = client
            .post(&url)
            .header("X-Send-Key", "wrong-key")
            .send()
            .await
            .unwrap();
        assert_eq!(r_wrong.status(), StatusCode::FORBIDDEN);

        // Valid key + failing P2P peer -> 502 Bad Gateway with structured error body
        let r_err = client
            .post(&url)
            .header("X-Send-Key", "refresh-secret")
            .send()
            .await
            .unwrap();
        assert_eq!(r_err.status(), StatusCode::BAD_GATEWAY);
        let body: Value = r_err.json().await.unwrap();
        assert_eq!(body["ok"], false);
        assert!(body["error"].as_str().map(|s| !s.is_empty()).unwrap_or(false));

        srv.abort();
        mock_srv.abort();
    }

    #[tokio::test]
    async fn direct_rpc_routes_serve_get_options_and_jsonrpc_post_with_cors() {
        let (base, state, _dir) = spawn_test_server("rpc-test-key").await;
        let client = reqwest::Client::new();

        // 1. OPTIONS / -> 204 No Content with wildcard CORS header
        let opt_resp = client
            .request(reqwest::Method::OPTIONS, format!("{base}/"))
            .send()
            .await
            .unwrap();
        assert_eq!(opt_resp.status(), StatusCode::NO_CONTENT);
        assert_eq!(
            opt_resp
                .headers()
                .get("access-control-allow-origin")
                .and_then(|v| v.to_str().ok()),
            Some("*")
        );

        // 2. GET /, GET /rpc, and GET /state/rpc -> 200 JSON with ok: true, zeroRpc: true, x-blood-rpc-calls: 0
        for path in ["/", "/rpc", "/state/rpc"] {
            let get_resp = client.get(format!("{base}{path}")).send().await.unwrap();
            assert_eq!(get_resp.status(), StatusCode::OK, "GET {path} failed");
            assert_eq!(
                get_resp
                    .headers()
                    .get("x-blood-rpc-calls")
                    .and_then(|v| v.to_str().ok()),
                Some("0"),
                "GET {path} expected x-blood-rpc-calls: 0"
            );
            assert_eq!(
                get_resp
                    .headers()
                    .get("access-control-allow-origin")
                    .and_then(|v| v.to_str().ok()),
                Some("*"),
                "GET {path} expected wildcard CORS"
            );
            let body: Value = get_resp.json().await.unwrap();
            assert_eq!(body["ok"], true, "GET {path} expected ok: true");
            assert_eq!(body["zeroRpc"], true, "GET {path} expected zeroRpc: true");
        }

        // 3. POST / with getHealth + getTipAccounts batch -> 200 JSON-RPC 2.0 array at 0 RPC
        let batch_resp = client
            .post(format!("{base}/"))
            .json(&serde_json::json!([
                { "jsonrpc": "2.0", "id": 1, "method": "getHealth" },
                { "jsonrpc": "2.0", "id": 2, "method": "getTipAccounts" }
            ]))
            .send()
            .await
            .unwrap();
        assert_eq!(batch_resp.status(), StatusCode::OK);
        assert_eq!(
            batch_resp
                .headers()
                .get("x-blood-rpc-calls")
                .and_then(|v| v.to_str().ok()),
            Some("0")
        );
        assert_eq!(
            batch_resp
                .headers()
                .get("access-control-allow-origin")
                .and_then(|v| v.to_str().ok()),
            Some("*")
        );
        let batch_json: Value = batch_resp.json().await.unwrap();
        let items = batch_json
            .as_array()
            .expect("batch response must be a JSON array");
        assert_eq!(items.len(), 2);
        assert_eq!(items[0]["jsonrpc"], "2.0");
        assert_eq!(items[0]["id"], 1);
        assert_eq!(items[0]["result"], "ok");
        assert_eq!(items[1]["jsonrpc"], "2.0");
        assert_eq!(items[1]["id"], 2);
        let tips = items[1]["result"]
            .as_array()
            .expect("getTipAccounts result must be a JSON array");
        assert_eq!(tips.len(), JITO_TIP_ACCOUNTS.len());
        assert_eq!(tips[0].as_str(), Some(JITO_TIP_ACCOUNTS[0]));

        // 4. POST /rpc with getBalance on a seeded RocksDB account -> exact lamports at 0 RPC
        let funded_key = [0x77u8; 32];
        let expected_lamports = 42_123_456_789u64;
        state
            .db
            .put_accounts_batch(&[(
                funded_key,
                StoredAccount {
                    slot: 9_876,
                    lamports: expected_lamports,
                    owner: SYSTEM_PROGRAM_ID,
                    executable: false,
                    rent_epoch: 0,
                    sure: true,
                    stale: false,
                    data: Vec::new(),
                },
            )])
            .unwrap();
        state.db.set_snapshot_ready(9_876).unwrap();

        let bal_resp = client
            .post(format!("{base}/rpc"))
            .json(&serde_json::json!({
                "jsonrpc": "2.0",
                "id": "bal-1",
                "method": "getBalance",
                "params": [encode_pubkey(&funded_key)]
            }))
            .send()
            .await
            .unwrap();
        assert_eq!(bal_resp.status(), StatusCode::OK);
        assert_eq!(
            bal_resp
                .headers()
                .get("x-blood-rpc-calls")
                .and_then(|v| v.to_str().ok()),
            Some("0")
        );
        assert_eq!(
            bal_resp
                .headers()
                .get("access-control-allow-origin")
                .and_then(|v| v.to_str().ok()),
            Some("*")
        );
        let bal_json: Value = bal_resp.json().await.unwrap();
        assert_eq!(bal_json["jsonrpc"], "2.0");
        assert_eq!(bal_json["id"], "bal-1");
        assert_eq!(bal_json["result"]["value"], expected_lamports);
        assert_eq!(bal_json["result"]["context"]["slot"], 9_876);
    }

    #[tokio::test]
    async fn root_get_upgrades_websocket_and_preserves_http_and_ws_routes() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        use tokio::net::TcpStream;

        let (base, state, _dir) = spawn_test_server("ws-root-key").await;
        let host_port = base.trim_start_matches("http://");

        // 1. Standard HTTP GET / still serves JSON-RPC capability summary (200 OK).
        let client = reqwest::Client::new();
        let http_resp = client.get(format!("{base}/")).send().await.unwrap();
        assert_eq!(http_resp.status(), StatusCode::OK);
        let http_json: Value = http_resp.json().await.unwrap();
        assert_eq!(http_json["ok"], true);
        assert_eq!(http_json["service"], "blood-rpc");

        // 2. WebSocket upgrade on GET /, GET /ws, and GET /state/ws all return 101 Switching Protocols
        //    with the canonical RFC 6455 accept digest and register in SubscriptionHub.
        for path in ["/", "/ws", "/state/ws"] {
            let mut stream = TcpStream::connect(host_port).await.unwrap();
            let req = format!(
                "GET {path} HTTP/1.1\r\n\
                 Host: {host_port}\r\n\
                 Upgrade: websocket\r\n\
                 Connection: Upgrade\r\n\
                 Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\
                 Sec-WebSocket-Version: 13\r\n\r\n"
            );
            stream.write_all(req.as_bytes()).await.unwrap();

            let mut buf = Vec::with_capacity(512);
            let mut tmp = [0u8; 256];
            loop {
                let n = tokio::time::timeout(
                    std::time::Duration::from_secs(2),
                    stream.read(&mut tmp),
                )
                .await
                .expect("WS upgrade handshake timed out")
                .unwrap();
                assert!(n > 0, "unexpected EOF waiting for 101 response on {path}");
                buf.extend_from_slice(&tmp[..n]);
                if buf.windows(4).any(|w| w == b"\r\n\r\n") {
                    break;
                }
            }
            let head = String::from_utf8_lossy(&buf);
            assert!(
                head.starts_with("HTTP/1.1 101"),
                "expected HTTP 101 upgrade on {path}, got: {head}"
            );
            let lower = head.to_ascii_lowercase();
            assert!(
                lower.contains("sec-websocket-accept: s3pplmbitaq9kygzzhzrbk+xoo=")
                    || head.contains("s3pPLMBiTxaQ9kYGzzhZRbK+xOo="),
                "expected RFC 6455 Sec-WebSocket-Accept header on {path}, got: {head}"
            );

            // Drop the socket and confirm hub unregisters cleanly.
            drop(stream);
            tokio::time::timeout(std::time::Duration::from_secs(2), async {
                loop {
                    if state.hub.stats().clients == 0 {
                        break;
                    }
                    tokio::time::sleep(std::time::Duration::from_millis(10)).await;
                }
            })
            .await
            .expect("WS client must unregister cleanly after disconnect");
        }
    }

    #[tokio::test]
    async fn v1_idempotent_routes_and_read_only_get_rpc_emit_cdn_cache_and_cors_headers() {
        // Mock local Blood Node / SVM backing `/live`, `/blockhash`, `/market/explorer/overview`.
        let mock_node_router = Router::new()
            .route(
                "/live",
                get(|| async {
                    Json(serde_json::json!({
                        "slot": 700_000_123u64,
                        "blockHeight": 650_000_123u64
                    }))
                }),
            )
            .route(
                "/blockhash",
                get(|| async {
                    Json(serde_json::json!({
                        "slot": 700_000_123u64,
                        "blockhash": encode_pubkey(&[0x33u8; 32]),
                        "left": 150u64,
                        "valid_until_slot": 700_000_273u64
                    }))
                }),
            )
            .route(
                "/market/rpc/epoch",
                get(|| async {
                    Json(serde_json::json!({
                        "slot": 700_000_123u64,
                        "blockHeight": 650_000_123u64,
                        "epoch": 810u64,
                        "slotIndex": 1000u64,
                        "slotsInEpoch": 432_000u64,
                        "anchored": true
                    }))
                }),
            )
            .route(
                "/market/explorer/overview",
                get(|| async {
                    Json(serde_json::json!({
                        "slot": 700_000_123u64,
                        "svmReady": true,
                        "svmCoins": 1234
                    }))
                }),
            );
        let mock_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let mock_addr = mock_listener.local_addr().unwrap();
        let mock_srv = tokio::spawn(async move {
            let _ = axum::serve(mock_listener, mock_node_router).await;
        });

        let dir = tempdir().unwrap();
        let db = Arc::new(StateDb::open(dir.path(), 32).unwrap());
        let hub = Arc::new(SubscriptionHub::new());
        let jito = Arc::new(JitoRelay::new(JitoConfig::default()).unwrap());
        let schedule = Arc::new(ScheduleManager::new());
        let rpc = Arc::new(RpcEngine::new(
            Arc::clone(&db),
            Arc::clone(&jito),
            Arc::clone(&schedule),
            format!("http://{mock_addr}"),
            String::new(),
        ));
        let state = Arc::new(AppState {
            db: Arc::clone(&db),
            hub: Arc::clone(&hub),
            jito,
            schedule,
            rpc,
            send_key: String::new(),
            snapshot_progress: Arc::new(RwLock::new(SnapshotProgress::default())),
            snapshot_active: Arc::new(AtomicBool::new(false)),
            snapshot_config: SnapshotConfig::default(),
        });
        let router = build_router(Arc::clone(&state));
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let srv = tokio::spawn(async move {
            let _ = axum::serve(listener, router).await;
        });
        let base = format!("http://{addr}");
        let client = reqwest::Client::new();

        // Seed 0-hop FeeOracle + 1 block & tx in RocksDB for `/v1/fees`, `/v1/tx/:sig`, `/v1/block/:slot`.
        let signer = [0x44u8; 32];
        let sig_bytes = [0x5Au8; 64];
        let sig_b58 = encode_signature(&sig_bytes);
        hub.fee_oracle()
            .record_block(700_000_123, &[(15_000, vec![signer]), (65_000, vec![signer])]);
        db.put_block_and_txs(
            &StoredBlock {
                slot: 700_000_100,
                blockhash: encode_pubkey(&[0x9Au8; 32]),
                parent_slot: 700_000_099,
                block_time: 1_760_000_100,
                tx_count: 1,
                signatures: vec![sig_b58.clone()],
            },
            &[StoredTx {
                signature: sig_bytes,
                slot: 700_000_100,
                tx_index: 0,
                block_time: 1_760_000_100,
                fee: 5_000,
                err: None,
                signers: vec![signer],
                writable: vec![signer],
                programs: vec![SYSTEM_PROGRAM_ID],
                raw: vec![],
            }],
        )
        .unwrap();

        // 1. GET /v1/slot -> Cache-Control: no-store + CORS + Vary: Accept-Encoding
        let r_slot = client.get(format!("{base}/v1/slot")).send().await.unwrap();
        assert_eq!(r_slot.status(), StatusCode::OK);
        assert_eq!(r_slot.headers().get("cache-control").unwrap(), "no-store");
        assert_eq!(
            r_slot.headers().get("access-control-allow-origin").unwrap(),
            "*"
        );
        assert_eq!(r_slot.headers().get("vary").unwrap(), "Accept-Encoding");
        let j_slot: Value = r_slot.json().await.unwrap();
        assert_eq!(j_slot["slot"], 700_000_123u64);

        // 2. GET /v1/blockhash -> CDN-Cache-Control: public, max-age=1, stale-while-revalidate=2
        let r_bh = client.get(format!("{base}/v1/blockhash")).send().await.unwrap();
        assert_eq!(r_bh.status(), StatusCode::OK);
        assert_eq!(
            r_bh.headers().get("cdn-cache-control").unwrap(),
            "public, max-age=1, stale-while-revalidate=2"
        );
        assert_eq!(r_bh.headers().get("vary").unwrap(), "Accept-Encoding");
        let j_bh: Value = r_bh.json().await.unwrap();
        assert_eq!(j_bh["value"]["blockhash"], encode_pubkey(&[0x33u8; 32]));

        // 3. GET /v1/fees -> CDN-Cache-Control: public, max-age=1, stale-while-revalidate=3 (served from 0-hop FeeOracle!)
        let r_fees = client.get(format!("{base}/v1/fees")).send().await.unwrap();
        assert_eq!(r_fees.status(), StatusCode::OK);
        assert_eq!(
            r_fees.headers().get("cdn-cache-control").unwrap(),
            "public, max-age=1, stale-while-revalidate=3"
        );
        assert_eq!(r_fees.headers().get("x-blood-source").unwrap(), "blood-state");
        let j_fees: Value = r_fees.json().await.unwrap();
        assert_eq!(j_fees["slot"], 700_000_123u64);
        assert_eq!(j_fees["samples"], 2u64);

        // 4. GET /v1/schedule -> CDN-Cache-Control: public, max-age=5, stale-while-revalidate=30
        let r_sched = client.get(format!("{base}/v1/schedule")).send().await.unwrap();
        assert_eq!(r_sched.status(), StatusCode::OK);
        assert_eq!(
            r_sched.headers().get("cdn-cache-control").unwrap(),
            "public, max-age=5, stale-while-revalidate=30"
        );
        assert_eq!(
            r_sched.headers().get("access-control-allow-origin").unwrap(),
            "*"
        );

        // 5. GET /v1/live & GET /v1/overview -> CDN-Cache-Control: public, max-age=1, stale-while-revalidate=3
        let r_live = client.get(format!("{base}/v1/live")).send().await.unwrap();
        assert_eq!(r_live.status(), StatusCode::OK);
        assert_eq!(
            r_live.headers().get("cdn-cache-control").unwrap(),
            "public, max-age=1, stale-while-revalidate=3"
        );
        let j_live: Value = r_live.json().await.unwrap();
        assert_eq!(j_live["slot"], 700_000_123u64);

        let r_ov = client.get(format!("{base}/v1/overview")).send().await.unwrap();
        assert_eq!(r_ov.status(), StatusCode::OK);
        assert_eq!(
            r_ov.headers().get("cdn-cache-control").unwrap(),
            "public, max-age=1, stale-while-revalidate=3"
        );
        let j_ov: Value = r_ov.json().await.unwrap();
        assert_eq!(j_ov["svmReady"], true);

        // 6. GET /v1/tx/:sig & GET /v1/block/:slot -> immutable cache when found, 404 + no-store when missing
        let r_tx = client
            .get(format!("{base}/v1/tx/{sig_b58}"))
            .send()
            .await
            .unwrap();
        assert_eq!(r_tx.status(), StatusCode::OK);
        assert_eq!(
            r_tx.headers().get("cache-control").unwrap(),
            "public, max-age=60, s-maxage=86400, immutable"
        );
        assert_eq!(r_tx.headers().get("vary").unwrap(), "Accept-Encoding");
        let j_tx: Value = r_tx.json().await.unwrap();
        assert_eq!(j_tx["slot"], 700_000_100u64);

        let r_tx_404 = client
            .get(format!("{base}/v1/tx/{}", encode_signature(&[0xEEu8; 64])))
            .send()
            .await
            .unwrap();
        assert_eq!(r_tx_404.status(), StatusCode::NOT_FOUND);
        assert_eq!(r_tx_404.headers().get("cache-control").unwrap(), "no-store");

        let r_blk = client
            .get(format!("{base}/v1/block/700000100?transactionDetails=signatures"))
            .send()
            .await
            .unwrap();
        assert_eq!(r_blk.status(), StatusCode::OK);
        assert_eq!(
            r_blk.headers().get("cache-control").unwrap(),
            "public, max-age=60, s-maxage=86400, immutable"
        );
        let j_blk: Value = r_blk.json().await.unwrap();
        assert_eq!(j_blk["signatures"][0], sig_b58);

        let r_blk_404 = client
            .get(format!("{base}/v1/block/999999999"))
            .send()
            .await
            .unwrap();
        assert_eq!(r_blk_404.status(), StatusCode::NOT_FOUND);
        assert_eq!(r_blk_404.headers().get("cache-control").unwrap(), "no-store");

        // 7. GET /rpc?m=getSlot executes read-only JSON-RPC; GET /rpc?m=sendTransaction returns 405!
        let r_get_rpc = client
            .get(format!("{base}/rpc?m=getSlot&id=77"))
            .send()
            .await
            .unwrap();
        assert_eq!(r_get_rpc.status(), StatusCode::OK);
        let j_get_rpc: Value = r_get_rpc.json().await.unwrap();
        assert_eq!(j_get_rpc["id"], 77);
        assert_eq!(j_get_rpc["result"], 700_000_123u64);

        let r_get_write = client
            .get(format!("{base}/rpc?m=sendTransaction"))
            .send()
            .await
            .unwrap();
        assert_eq!(r_get_write.status(), StatusCode::METHOD_NOT_ALLOWED);

        let r_get_bundle = client
            .get(format!("{base}/rpc?m=sendBundle"))
            .send()
            .await
            .unwrap();
        assert_eq!(r_get_bundle.status(), StatusCode::METHOD_NOT_ALLOWED);

        srv.abort();
        mock_srv.abort();
    }
}
