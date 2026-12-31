mod replay;

use crate::db::{is_bpf_loader_program, StaleMarkPolicy, StateDb};
use crate::events::{
    EarlyTxEvent, LiveAccountChange, LiveBlockEvent, LiveTxEvent, SubscriptionHub,
};
use crate::grpc::{StreamBlock, StreamTx};
use crate::jito::is_jito_tip_account;
use crate::proof::{FecSetProof, StoredBlockProof};
use crate::schedule::ScheduleManager;
use crate::solana::{
    parse_transaction_with_lookup, try_compute_fast_path_with_lookup, ParsedTx, MAX_COMPUTE_UNITS,
};
use crate::types::{
    decode_pubkey, encode_pubkey, encode_signature, StoredAccount, StoredBlock, StoredTx,
    COMPUTE_BUDGET_PROGRAM_ID, MEMO_V1_PROGRAM_ID, MEMO_V2_PROGRAM_ID, SPL_TOKEN_PROGRAM_ID,
    SYSTEM_PROGRAM_ID, TOKEN_2022_PROGRAM_ID, VOTE_PROGRAM_ID,
};
use crate::zk::ZkWatcher;
use anyhow::{anyhow, bail, Result};
use base64::Engine as _;
use bytes::{Buf, BytesMut};
use futures_util::StreamExt;
use rayon::prelude::*;
use serde::Deserialize;
use std::collections::{HashMap, HashSet, VecDeque};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;
use tokio::sync::{Notify, Semaphore};
use tracing::{debug, info, warn};

pub const BTAP_MAGIC: &[u8; 4] = b"BTAP";
pub const BTAP_VERSION: u8 = 1;
pub const BTAP_TYPE_EARLY_SLOT: u8 = 2;
pub const BTAP_TYPE_EARLY_BATCH: u8 = 3;
pub const BTAP_TYPE_EARLY_ENTRIES: u8 = 4;
pub const BTAP_TYPE_SLOT_ABORT: u8 = 5;
pub const BTAP_TYPE_BLOCK_PROOF: u8 = 6;
pub const BTAP_TYPE_BLOCK_SHREDS: u8 = 7;
#[allow(dead_code)]
pub const EARLY_ENTRIES_FLAG_FEC_RECOVERED: u8 = 1 << 0;
#[allow(dead_code)]
pub const EARLY_ENTRIES_FLAG_CONTIGUOUS: u8 = 1 << 1;
#[allow(dead_code)]
pub const EARLY_ENTRIES_FLAG_ENDS_BLOCK: u8 = 1 << 2;
const BTAP_HEADER_LEN: usize = 8; // 4-byte magic + 4-byte frame_len
const BTAP_MIN_PAYLOAD_LEN: usize = 1 + 8 + 8 + 8 + 32 + 4; // 61 bytes (v1 block)
const BTAP_EARLY_SLOT_PAYLOAD_LEN: usize = 1 + 8 + 8; // 17 bytes
const BTAP_EARLY_BATCH_FIXED_PAYLOAD_LEN: usize = 1 + 8 + 8 + 4 + 4; // 25 bytes
// type[1] + slot[8] + parent_slot[8] + from_set[4] + to_set[4] + flags[1] + first_shred_ns[8] + fec_done_ns[8] + entries_len[4]
const BTAP_EARLY_ENTRIES_FIXED_PAYLOAD_LEN: usize = 1 + 8 + 8 + 4 + 4 + 1 + 8 + 8 + 4; // 46 bytes
// type[1] + slot[8] + parent_slot[8] + reason[1]
const BTAP_SLOT_ABORT_PAYLOAD_LEN: usize = 1 + 8 + 8 + 1; // 18 bytes
// type[1] + slot[8] + parent[8] + made_ms[8] + sig_count[8] + leader[32] + block_id[32] + bank_hash[32] + last_blockhash[32] + fec_count[4]
const BTAP_BLOCK_PROOF_FIXED_PAYLOAD_LEN: usize = 1 + 8 + 8 + 8 + 8 + 32 + 32 + 32 + 32 + 4; // 165 bytes
const BTAP_BLOCK_PROOF_FEC_RECORD_LEN: usize = 32 + 64; // 96 bytes (fec_root[32] | fec_seal[64])
const BTAP_MAX_BLOCK_PROOF_FEC_SETS: usize = 4_096;
// type[1] + slot[8] (+ variable shred-leaves body decoded by proof::parse_block_shred_leaves_payload)
const BTAP_BLOCK_SHREDS_MIN_PAYLOAD_LEN: usize = 1 + 8;
const BTAP_MAX_FRAME_LEN: usize = 64 * 1024 * 1024; // 64 MiB safety cap
const MAX_HYDRATION_QUEUE: usize = 4_096;
const SVM_ACCOUNTS_BATCH_MAX: usize = 100;
/// The engine is asked for so many accounts of one block that somebody watches.
const WATCHED_MAX: usize = 10 * SVM_ACCOUNTS_BATCH_MAX;
const MAX_CONCURRENT_WATCHED_SVM_TASKS: usize = 4;
/// Live blocks that wait while the disk is busy with a snapshot layer. The shared memory ring holds only the last
/// seconds, so what does not fit in here is lost and has to be fetched again.
const BLOCK_COMMIT_QUEUE_CAPACITY: usize = 256;
/// Missed blocks that wait for the committer. The node has them until they are asked for.
const MISSED_BLOCK_QUEUE_CAPACITY: usize = 4;
const MAX_CONCURRENT_EARLY_PREWARM_TASKS: usize = 4;
const EARLY_PREWARM_MAX_KEYS: usize = 512;

static TAP_PARSE_POOL: OnceLock<rayon::ThreadPool> = OnceLock::new();

/// Isolated 2-thread Rayon pool for BTAP transaction parsing so block ingestion never steals
/// global Rayon threads from concurrent RPC `multi_get_accounts_arc` point reads.
fn tap_parse_pool() -> &'static rayon::ThreadPool {
    TAP_PARSE_POOL.get_or_init(|| {
        rayon::ThreadPoolBuilder::new()
            .num_threads(2)
            .thread_name(|i| format!("tap-parse-{i}"))
            .build()
            .expect("failed to build dedicated 2-thread tap-parse rayon pool")
    })
}

/// One decoded `BTAP` v1 block frame received from Blood Node `/tap`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BtapBlock {
    pub slot: u64,
    pub parent_slot: u64,
    pub block_time: i64,
    pub blockhash: [u8; 32],
    pub tx_count: u32,
    pub raw_txs: Vec<Vec<u8>>,
}

/// Decoded `BTAP` v1/v2/v3 frame (confirmed block, shred-level early slot/batch/entries, or slot abort).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum BtapFrame {
    Block(BtapBlock),
    EarlySlot {
        slot: u64,
        parent_slot: u64,
    },
    EarlyBatch {
        slot: u64,
        parent_slot: u64,
        set_idx: u32,
        raw_txs: Vec<Vec<u8>>,
    },
    EarlyEntries {
        slot: u64,
        parent_slot: u64,
        from_set: u32,
        to_set: u32,
        flags: u8,
        first_shred_ns: u64,
        fec_done_ns: u64,
        entries_bytes: Vec<u8>,
    },
    SlotAbort {
        slot: u64,
        parent_slot: u64,
        reason: u8,
    },
    BlockProof(StoredBlockProof),
    BlockShreds {
        slot: u64,
        payload: Vec<u8>,
    },
}

/// Summary produced by `process_block` for metrics and downstream stale hydration.
#[derive(Debug, Default)]
pub struct BlockProcessReport {
    pub slot: u64,
    pub total_txs: u32,
    pub stored_txs: usize,
    pub fast_path_accounts: usize,
    pub stale_marked: u64,
    pub hot_stale_keys: Vec<[u8; 32]>,
    pub priority_alt_keys: Vec<[u8; 32]>,
}

/// Attempts to decode one complete `BTAP` v1 or v2 frame from the front of `buf`.
///
/// Supports frame types `1` (confirmed block), `2` (`EARLY_SLOT`), and `3` (`EARLY_BATCH`).
pub fn try_decode_btap_v2_frame(buf: &mut BytesMut) -> Result<Option<BtapFrame>> {
    if buf.len() < BTAP_HEADER_LEN {
        return Ok(None);
    }
    if &buf[0..4] != BTAP_MAGIC {
        bail!("invalid BTAP magic: {:?}", &buf[0..4]);
    }
    let frame_len = u32::from_le_bytes(buf[4..8].try_into().unwrap()) as usize;
    if frame_len < 1 || frame_len > BTAP_MAX_FRAME_LEN {
        bail!("invalid BTAP frame_len: {frame_len}");
    }
    let total_len = BTAP_HEADER_LEN + frame_len;
    if buf.len() < total_len {
        return Ok(None);
    }

    let frame = buf.split_to(total_len);
    let payload = &frame[BTAP_HEADER_LEN..];
    let decoded = decode_btap_v2_payload(payload)?;
    Ok(Some(decoded))
}

fn decode_btap_v2_payload(payload: &[u8]) -> Result<BtapFrame> {
    if payload.is_empty() {
        bail!("empty BTAP payload");
    }
    match payload[0] {
        BTAP_VERSION => Ok(BtapFrame::Block(decode_btap_payload(payload)?)),
        BTAP_TYPE_EARLY_SLOT => {
            if payload.len() < BTAP_EARLY_SLOT_PAYLOAD_LEN {
                bail!(
                    "BTAP EARLY_SLOT payload shorter than {} bytes ({} bytes)",
                    BTAP_EARLY_SLOT_PAYLOAD_LEN,
                    payload.len()
                );
            }
            let slot = u64::from_le_bytes(payload[1..9].try_into().unwrap());
            let parent_slot = u64::from_le_bytes(payload[9..17].try_into().unwrap());
            Ok(BtapFrame::EarlySlot { slot, parent_slot })
        }
        BTAP_TYPE_EARLY_BATCH => {
            if payload.len() < BTAP_EARLY_BATCH_FIXED_PAYLOAD_LEN {
                bail!(
                    "BTAP EARLY_BATCH payload shorter than {} bytes ({} bytes)",
                    BTAP_EARLY_BATCH_FIXED_PAYLOAD_LEN,
                    payload.len()
                );
            }
            let slot = u64::from_le_bytes(payload[1..9].try_into().unwrap());
            let parent_slot = u64::from_le_bytes(payload[9..17].try_into().unwrap());
            let set_idx = u32::from_le_bytes(payload[17..21].try_into().unwrap());
            let tx_count = u32::from_le_bytes(payload[21..25].try_into().unwrap());

            let mut pos = BTAP_EARLY_BATCH_FIXED_PAYLOAD_LEN;
            let mut raw_txs = Vec::with_capacity((tx_count as usize).min(4_096));
            for i in 0..tx_count {
                if pos + 4 > payload.len() {
                    bail!(
                        "BTAP EARLY_BATCH truncated reading tx_len at index {i}/{tx_count} (slot {slot})"
                    );
                }
                let tx_len =
                    u32::from_le_bytes(payload[pos..pos + 4].try_into().unwrap()) as usize;
                pos += 4;
                if pos + tx_len > payload.len() {
                    bail!(
                        "BTAP EARLY_BATCH truncated reading tx_bytes ({tx_len} bytes) at index {i}/{tx_count} (slot {slot})"
                    );
                }
                raw_txs.push(payload[pos..pos + tx_len].to_vec());
                pos += tx_len;
            }

            Ok(BtapFrame::EarlyBatch {
                slot,
                parent_slot,
                set_idx,
                raw_txs,
            })
        }
        BTAP_TYPE_EARLY_ENTRIES => {
            if payload.len() < BTAP_EARLY_ENTRIES_FIXED_PAYLOAD_LEN {
                bail!(
                    "BTAP EARLY_ENTRIES payload shorter than {} bytes ({} bytes)",
                    BTAP_EARLY_ENTRIES_FIXED_PAYLOAD_LEN,
                    payload.len()
                );
            }
            let slot = u64::from_le_bytes(payload[1..9].try_into().unwrap());
            let parent_slot = u64::from_le_bytes(payload[9..17].try_into().unwrap());
            let from_set = u32::from_le_bytes(payload[17..21].try_into().unwrap());
            let to_set = u32::from_le_bytes(payload[21..25].try_into().unwrap());
            let flags = payload[25];
            let first_shred_ns = u64::from_le_bytes(payload[26..34].try_into().unwrap());
            let fec_done_ns = u64::from_le_bytes(payload[34..42].try_into().unwrap());
            let entries_len = u32::from_le_bytes(payload[42..46].try_into().unwrap()) as usize;
            let end = BTAP_EARLY_ENTRIES_FIXED_PAYLOAD_LEN
                .checked_add(entries_len)
                .ok_or_else(|| anyhow!("BTAP EARLY_ENTRIES entries_len overflow"))?;
            if end > payload.len() {
                bail!(
                    "BTAP EARLY_ENTRIES truncated reading entries_bytes ({entries_len} bytes, payload {} bytes, slot {slot})",
                    payload.len()
                );
            }
            let entries_bytes = payload[BTAP_EARLY_ENTRIES_FIXED_PAYLOAD_LEN..end].to_vec();
            Ok(BtapFrame::EarlyEntries {
                slot,
                parent_slot,
                from_set,
                to_set,
                flags,
                first_shred_ns,
                fec_done_ns,
                entries_bytes,
            })
        }
        BTAP_TYPE_SLOT_ABORT => {
            if payload.len() < BTAP_SLOT_ABORT_PAYLOAD_LEN {
                bail!(
                    "BTAP SLOT_ABORT payload shorter than {} bytes ({} bytes)",
                    BTAP_SLOT_ABORT_PAYLOAD_LEN,
                    payload.len()
                );
            }
            let slot = u64::from_le_bytes(payload[1..9].try_into().unwrap());
            let parent_slot = u64::from_le_bytes(payload[9..17].try_into().unwrap());
            let reason = payload[17];
            Ok(BtapFrame::SlotAbort {
                slot,
                parent_slot,
                reason,
            })
        }
        BTAP_TYPE_BLOCK_PROOF => {
            if payload.len() < BTAP_BLOCK_PROOF_FIXED_PAYLOAD_LEN {
                bail!(
                    "BTAP BLOCK_PROOF payload shorter than {} bytes ({} bytes)",
                    BTAP_BLOCK_PROOF_FIXED_PAYLOAD_LEN,
                    payload.len()
                );
            }
            let slot = u64::from_le_bytes(payload[1..9].try_into().unwrap());
            let parent_slot = u64::from_le_bytes(payload[9..17].try_into().unwrap());
            let made_ms = u64::from_le_bytes(payload[17..25].try_into().unwrap());
            let sig_count = u64::from_le_bytes(payload[25..33].try_into().unwrap());
            let mut leader = [0u8; 32];
            leader.copy_from_slice(&payload[33..65]);
            let mut block_id = [0u8; 32];
            block_id.copy_from_slice(&payload[65..97]);
            let mut bank_hash = [0u8; 32];
            bank_hash.copy_from_slice(&payload[97..129]);
            let mut last_blockhash = [0u8; 32];
            last_blockhash.copy_from_slice(&payload[129..161]);
            let fec_count = u32::from_le_bytes(payload[161..165].try_into().unwrap()) as usize;
            if fec_count > BTAP_MAX_BLOCK_PROOF_FEC_SETS {
                bail!(
                    "BTAP BLOCK_PROOF fec_count {fec_count} exceeds cap {BTAP_MAX_BLOCK_PROOF_FEC_SETS} (slot {slot})"
                );
            }
            let needed = BTAP_BLOCK_PROOF_FIXED_PAYLOAD_LEN
                .checked_add(
                    fec_count
                        .checked_mul(BTAP_BLOCK_PROOF_FEC_RECORD_LEN)
                        .ok_or_else(|| anyhow!("BTAP BLOCK_PROOF fec_count overflow"))?,
                )
                .ok_or_else(|| anyhow!("BTAP BLOCK_PROOF payload length overflow"))?;
            if payload.len() < needed {
                bail!(
                    "BTAP BLOCK_PROOF truncated: need {needed} bytes for {fec_count} FEC sets, got {} bytes (slot {slot})",
                    payload.len()
                );
            }
            let mut fec_sets = Vec::with_capacity(fec_count);
            let mut pos = BTAP_BLOCK_PROOF_FIXED_PAYLOAD_LEN;
            for _ in 0..fec_count {
                let mut fec_root = [0u8; 32];
                fec_root.copy_from_slice(&payload[pos..pos + 32]);
                let mut fec_seal = [0u8; 64];
                fec_seal.copy_from_slice(&payload[pos + 32..pos + 96]);
                fec_sets.push(FecSetProof { fec_root, fec_seal });
                pos += BTAP_BLOCK_PROOF_FEC_RECORD_LEN;
            }
            Ok(BtapFrame::BlockProof(StoredBlockProof {
                slot,
                parent_slot,
                made_ms,
                sig_count,
                leader,
                block_id,
                bank_hash,
                last_blockhash,
                fec_sets,
            }))
        }
        BTAP_TYPE_BLOCK_SHREDS => {
            if payload.len() < BTAP_BLOCK_SHREDS_MIN_PAYLOAD_LEN {
                bail!(
                    "BTAP BLOCK_SHREDS payload shorter than {} bytes ({} bytes)",
                    BTAP_BLOCK_SHREDS_MIN_PAYLOAD_LEN,
                    payload.len()
                );
            }
            let slot = u64::from_le_bytes(payload[1..9].try_into().unwrap());
            Ok(BtapFrame::BlockShreds {
                slot,
                payload: payload[1..].to_vec(),
            })
        }
        other => bail!("unsupported BTAP frame type: {other}"),
    }
}

/// Parses raw Solana wire transactions from an opt-in BTAP v2 `EARLY_BATCH` purely in memory
/// (without ALT lookups) on the isolated 2-thread `tap-parse` pool.
///
/// Unexecuted wire transactions NEVER emit fabricated program logs (`logs: Vec::new()`).
#[allow(dead_code)]
pub fn parse_early_batch_events(raw_txs: Vec<Vec<u8>>) -> Vec<EarlyTxEvent> {
    if raw_txs.is_empty() {
        return Vec::new();
    }
    tap_parse_pool().install(|| {
        raw_txs
            .into_par_iter()
            .filter_map(|raw| {
                let parsed = parse_transaction_with_lookup(&raw, |_| None)?;
                let sig = parsed.signatures.first()?;
                Some(EarlyTxEvent {
                    signature: encode_signature(sig),
                    account_keys: parsed.all_keys.clone(),
                    program_ids: parsed.programs.clone(),
                    logs: Vec::new(),
                })
            })
            .collect()
    })
}

/// Parses raw Solana wire transactions from an opt-in BTAP v2 `EARLY_BATCH` on the isolated
/// 2-thread `tap-parse` pool using `StateDb`'s in-RAM `AltTableCache` so v0 Pump.fun / Raydium /
/// Meteora / Jupiter swaps include ALL resolved pool & token keys in `processed` notifications
/// (with `logs: Vec::new()` — never fabricating logs for unexecuted wire transactions) AND
/// returns unique non-vote writable account keys for mid-slot `HotAccountCache` pre-warming.
pub fn parse_early_batch_with_db(
    raw_txs: Vec<Vec<u8>>,
    db: &StateDb,
    collect_events: bool,
    collect_writable: bool,
) -> (Vec<EarlyTxEvent>, Vec<[u8; 32]>) {
    if raw_txs.is_empty() || (!collect_events && !collect_writable) {
        return (Vec::new(), Vec::new());
    }

    let parsed_items: Vec<(Option<EarlyTxEvent>, Vec<[u8; 32]>)> = tap_parse_pool().install(|| {
        raw_txs
            .into_par_iter()
            .filter_map(|raw| {
                let parsed = parse_transaction_with_lookup(&raw, |k| {
                    db.get_alt_stored_account_cached(k)
                })?;
                let event = if collect_events {
                    let sig = parsed.signatures.first()?;
                    Some(EarlyTxEvent {
                        signature: encode_signature(sig),
                        account_keys: parsed.all_keys.clone(),
                        program_ids: parsed.programs.clone(),
                        logs: Vec::new(),
                    })
                } else {
                    None
                };
                let writable = if collect_writable && !parsed.is_vote_only() {
                    parsed.writable
                } else {
                    Vec::new()
                };
                Some((event, writable))
            })
            .collect()
    });

    let mut events = if collect_events {
        Vec::with_capacity(parsed_items.len())
    } else {
        Vec::new()
    };
    let mut writable_keys = Vec::new();
    let mut seen_writable: HashSet<[u8; 32]> = if collect_writable {
        HashSet::with_capacity(parsed_items.len().saturating_mul(4).min(EARLY_PREWARM_MAX_KEYS))
    } else {
        HashSet::new()
    };

    for (ev, wkeys) in parsed_items {
        if let Some(e) = ev {
            events.push(e);
        }
        if collect_writable && writable_keys.len() < EARLY_PREWARM_MAX_KEYS {
            for k in wkeys {
                if seen_writable.insert(k) {
                    writable_keys.push(k);
                    if writable_keys.len() >= EARLY_PREWARM_MAX_KEYS {
                        break;
                    }
                }
            }
        }
    }

    (events, writable_keys)
}

/// Pre-warms `HotAccountCache` mid-slot with cold writable accounts discovered in `EARLY_BATCH`
/// (skipping keys already resident in `HotAccountCache`), returning the count of cold keys warmed.
fn prewarm_hot_accounts_batch(db: &StateDb, writable_keys: &[[u8; 32]]) -> usize {
    if writable_keys.is_empty() {
        return 0;
    }
    let cold_keys: Vec<[u8; 32]> = writable_keys
        .iter()
        .copied()
        .filter(|k| db.get_account_hot_arc(k).is_none())
        .collect();
    if cold_keys.is_empty() {
        return 0;
    }
    let count = cold_keys.len();
    let _ = db.multi_get_accounts_arc(&cold_keys);
    count
}

#[inline]
fn is_fast_path_candidate_tx(parsed: &ParsedTx) -> bool {
    parsed.alt_resolved
        && !parsed.instructions.is_empty()
        && !parsed.programs.is_empty()
        && parsed.programs.iter().all(|p| {
            *p == SYSTEM_PROGRAM_ID
                || *p == COMPUTE_BUDGET_PROGRAM_ID
                || *p == MEMO_V1_PROGRAM_ID
                || *p == MEMO_V2_PROGRAM_ID
                || *p == SPL_TOKEN_PROGRAM_ID
                || *p == TOKEN_2022_PROGRAM_ID
        })
}

/// Extracts the effective `ComputeBudget::SetComputeUnitPrice` (micro-lamports per CU) from `parsed`.
///
/// The newest kind of transaction (v1) says instead how many lamports it pays for all of its compute units.
#[inline]
fn extract_cu_price(parsed: &ParsedTx) -> u64 {
    if parsed.tx_version == Some(1) {
        let units = u128::from(parsed.compute_unit_limit.unwrap_or(0)).min(MAX_COMPUTE_UNITS.into());
        let price = (u128::from(parsed.priority_fee_lamports) * 1_000_000).checked_div(units);
        return price.unwrap_or(0).try_into().unwrap_or(u64::MAX);
    }
    let mut cu_price: u64 = 0;
    for ix in &parsed.instructions {
        let pidx = ix.program_id_index as usize;
        if pidx >= parsed.static_key_count {
            continue;
        }
        if parsed.all_keys[pidx] == COMPUTE_BUDGET_PROGRAM_ID
            && ix.data.len() >= 9
            && ix.data[0] == 3
        {
            cu_price = u64::from_le_bytes(ix.data[1..9].try_into().unwrap());
        }
    }
    cu_price
}

/// Attempts to decode one complete `BTAP` v1 frame from the front of `buf`.
///
/// - Returns `Ok(None)` when more bytes are needed from the stream.
/// - Returns `Ok(Some(block))` and advances `buf` past the consumed frame when complete.
/// - Returns `Err(_)` on invalid magic, unsupported version, oversized frame, or truncated payload.
#[allow(dead_code)]
pub fn try_decode_btap_frame(buf: &mut BytesMut) -> Result<Option<BtapBlock>> {
    if buf.len() < BTAP_HEADER_LEN {
        return Ok(None);
    }
    if &buf[0..4] != BTAP_MAGIC {
        bail!("invalid BTAP magic: {:?}", &buf[0..4]);
    }
    let frame_len = u32::from_le_bytes(buf[4..8].try_into().unwrap()) as usize;
    if frame_len < BTAP_MIN_PAYLOAD_LEN || frame_len > BTAP_MAX_FRAME_LEN {
        bail!("invalid BTAP frame_len: {frame_len}");
    }
    let total_len = BTAP_HEADER_LEN + frame_len;
    if buf.len() < total_len {
        return Ok(None);
    }

    let frame = buf.split_to(total_len);
    let payload = &frame[BTAP_HEADER_LEN..];
    let block = decode_btap_payload(payload)?;
    Ok(Some(block))
}

fn decode_btap_payload(payload: &[u8]) -> Result<BtapBlock> {
    if payload.len() < BTAP_MIN_PAYLOAD_LEN {
        bail!("BTAP payload shorter than header ({} bytes)", payload.len());
    }
    let version = payload[0];
    if version != BTAP_VERSION {
        bail!("unsupported BTAP version: {version}");
    }
    let slot = u64::from_le_bytes(payload[1..9].try_into().unwrap());
    let parent_slot = u64::from_le_bytes(payload[9..17].try_into().unwrap());
    let block_time = i64::from_le_bytes(payload[17..25].try_into().unwrap());
    let mut blockhash = [0u8; 32];
    blockhash.copy_from_slice(&payload[25..57]);
    let tx_count = u32::from_le_bytes(payload[57..61].try_into().unwrap());

    let mut pos = 61usize;
    let mut raw_txs = Vec::with_capacity((tx_count as usize).min(16_384));
    for i in 0..tx_count {
        if pos + 4 > payload.len() {
            bail!(
                "BTAP payload truncated reading tx_len at index {i}/{tx_count} (slot {slot})"
            );
        }
        let tx_len = u32::from_le_bytes(payload[pos..pos + 4].try_into().unwrap()) as usize;
        pos += 4;
        if pos + tx_len > payload.len() {
            bail!(
                "BTAP payload truncated reading tx_bytes ({tx_len} bytes) at index {i}/{tx_count} (slot {slot})"
            );
        }
        raw_txs.push(payload[pos..pos + tx_len].to_vec());
        pos += tx_len;
    }

    Ok(BtapBlock {
        slot,
        parent_slot,
        block_time,
        blockhash,
        tx_count,
        raw_txs,
    })
}

struct PreparedBlockPublish {
    report: BlockProcessReport,
    /// Accounts that the block could have written and that somebody watches.
    watched: Vec<[u8; 32]>,
}

/// Those of `written` that somebody watches, by address or by the program that owned them so far. A new account can
/// belong to any program, so all of these are in it as well if somebody watches programs.
fn watched_among<'a>(
    db: &StateDb,
    hub: &SubscriptionHub,
    written: impl Iterator<Item = &'a [u8; 32]>,
) -> Result<Vec<[u8; 32]>> {
    let mut seen: HashSet<[u8; 32]> = HashSet::new();
    let (mut found, others): (Vec<[u8; 32]>, Vec<[u8; 32]>) =
        written.copied().filter(|key| seen.insert(*key)).partition(|key| hub.watches_account(key));
    if hub.watches_programs() {
        let (mut new, rows) = (Vec::new(), db.multi_get_accounts_arc(&others)?);
        for (key, row) in others.into_iter().zip(rows) {
            match row.filter(|row| row.lamports > 0) {
                Some(row) if hub.watches_program(&row.owner) => found.push(key),
                Some(_) => {}
                None => new.push(key),
            }
        }
        found.append(&mut new);
    }
    // What is too much comes with the next layer.
    found.truncate(WATCHED_MAX);
    Ok(found)
}

/// Builds the deduplicated union of `signers`, `writable`, `all_keys` (static + ALT), and `programs`.
fn build_tx_mentions(parsed: &ParsedTx) -> Vec<[u8; 32]> {
    let cap = parsed.all_keys.len() + parsed.programs.len();
    let mut seen: HashSet<[u8; 32]> = HashSet::with_capacity(cap);
    let mut out: Vec<[u8; 32]> = Vec::with_capacity(cap);
    for key in parsed
        .signers
        .iter()
        .chain(parsed.writable.iter())
        .chain(parsed.all_keys.iter())
        .chain(parsed.programs.iter())
    {
        if seen.insert(*key) {
            out.push(*key);
        }
    }
    out
}

/// `hub` hears of a block that is new. `streams` is the hub too, but only its gRPC streams hear of the block.
fn prepare_and_persist_block(
    db: &Arc<StateDb>,
    block: BtapBlock,
    snapshot_active: bool,
    hub: Option<&SubscriptionHub>,
    streams: Option<&SubscriptionHub>,
    zk: Option<&ZkWatcher>,
) -> Result<PreparedBlockPublish> {
    let slot = block.slot;
    let block_time = block.block_time;
    let has_subs = hub.map_or(false, |h| h.has_live_consumers());
    let streams = streams.filter(|hub| hub.has_streams());
    let mut stream_txs = streams.filter(|hub| hub.wants_transactions()).map(|_| Vec::new());

    // 1. Parse all raw transactions on the isolated 2-thread tap-parse Rayon pool using `StateDb`'s
    // in-RAM 64-shard `AltTableCache` (zero repeated RocksDB ALT lookups across 400+ block txs),
    // preserving exact block `tx_index` order and resolving ALL static + v0 ALT keys.
    let parsed_all: Vec<(
        u32,
        Option<ParsedTx>,
        Vec<u8>,
        Vec<[u8; 32]>,
        Vec<[u8; 32]>,
        Vec<[u8; 32]>,
    )> = tap_parse_pool().install(|| {
        block
            .raw_txs
            .into_par_iter()
            .enumerate()
            .map(|(idx, raw)| {
                let parsed = parse_transaction_with_lookup(&raw, |k| {
                    db.get_alt_stored_account_cached(k)
                });
                let (indexed_keys, all_writable, unresolved_alts) = match &parsed {
                    Some(p) if !p.is_vote_only() => db.collect_all_indexed_keys_for_parsed_tx(p),
                    _ => (Vec::new(), Vec::new(), Vec::new()),
                };
                (
                    idx as u32,
                    parsed,
                    raw,
                    indexed_keys,
                    all_writable,
                    unresolved_alts,
                )
            })
            .collect()
    });

    // Every account that this block could have written, votes included. They are marked before the block
    // counts as recorded, see `exact.rs`.
    let touches = db.touches_of(
        slot,
        block.parent_slot,
        &block.blockhash,
        parsed_all.iter().map(|(_, parsed, ..)| parsed.as_ref()),
    );

    let mut stored_txs: Vec<StoredTx> = Vec::with_capacity(parsed_all.len() / 3 + 1);
    let mut indexed_keys_per_tx: Vec<Vec<[u8; 32]>> = Vec::with_capacity(parsed_all.len() / 3 + 1);
    let mut non_vote_writable_per_tx: Vec<Vec<[u8; 32]>> =
        Vec::with_capacity(parsed_all.len() / 3 + 1);
    let mut unresolved_alt_keys: Vec<[u8; 32]> = Vec::new();
    let mut unresolved_alt_seen: HashSet<[u8; 32]> = HashSet::new();
    let mut signatures: Vec<String> = Vec::with_capacity(parsed_all.len() / 3 + 1);
    let mut non_vote_parsed: Vec<ParsedTx> = Vec::new();
    let mut vote_writable: Vec<[u8; 32]> = Vec::new();
    let has_vote_subs = hub.map_or(false, |h| h.has_vote_subs());
    let mut vote_raw_txs: Vec<Vec<u8>> = Vec::new();
    let mut live_txs: Vec<LiveTxEvent> = if has_subs {
        Vec::with_capacity(parsed_all.len())
    } else {
        Vec::new()
    };

    for (tx_index, maybe_parsed, raw, indexed_keys, all_writable, unresolved_alts) in parsed_all {
        let Some(parsed) = maybe_parsed else {
            continue;
        };
        if parsed.is_vote_only() {
            vote_writable.extend_from_slice(&parsed.writable);
            if let Some(&fee_payer) = parsed.signers.first() {
                vote_writable.push(fee_payer);
            }
            if let Some(txs) = &mut stream_txs {
                let keys = build_tx_mentions(&parsed);
                txs.push(StreamTx::new(parsed.signatures[0], tx_index, true, keys, raw.clone()));
            }
            if has_vote_subs {
                vote_raw_txs.push(raw);
            }
            if has_subs {
                live_txs.push(LiveTxEvent {
                    signature: parsed.signatures[0],
                    slot,
                    err: None,
                    mentions: build_tx_mentions(&parsed),
                    logs: Vec::new(),
                    is_vote: true,
                });
            }
            continue;
        }
        let sig = parsed.signatures[0];
        for alt_pk in unresolved_alts {
            db.record_pending_alt_reindex(alt_pk, sig);
            if unresolved_alt_seen.insert(alt_pk) {
                unresolved_alt_keys.push(alt_pk);
            }
        }
        if let Some(txs) = &mut stream_txs {
            txs.push(StreamTx::new(sig, tx_index, false, indexed_keys.clone(), raw.clone()));
        }
        signatures.push(encode_signature(&sig));
        stored_txs.push(StoredTx {
            signature: sig,
            slot,
            tx_index,
            block_time,
            fee: parsed.fee,
            err: None,
            signers: parsed.signers.clone(),
            writable: all_writable.clone(),
            programs: parsed.programs.clone(),
            raw,
            exec_verified: false,
        });
        if has_subs {
            live_txs.push(LiveTxEvent {
                signature: sig,
                slot,
                err: None,
                mentions: indexed_keys.clone(),
                logs: Vec::new(),
                is_vote: false,
            });
        }
        indexed_keys_per_tx.push(indexed_keys);
        non_vote_writable_per_tx.push(all_writable);
        non_vote_parsed.push(parsed);
    }

    let blockhash_b58 = encode_pubkey(&block.blockhash);

    // 1a. Publish lightweight block/slot/signature WebSocket notifications IMMEDIATELY after RAM-only
    // transaction parsing — strictly BEFORE synchronous RocksDB `put_block_and_txs_with_keys`,
    // `put_accounts_batch`, and `mark_accounts_stale` disk writes! (Eliminates ~90ms WS regression.)
    if has_subs {
        if let Some(hub_ref) = hub {
            let live_block = LiveBlockEvent {
                slot,
                parent_slot: block.parent_slot,
                blockhash: blockhash_b58.clone(),
                block_time,
                tx_count: block.tx_count,
                signatures: signatures.clone(),
            };
            hub_ref.publish_block(&live_block, &live_txs);
            if !vote_raw_txs.is_empty() {
                hub_ref.publish_votes_from_raw_txs(&vote_raw_txs);
            }
        }
    }

    if let Some(hub) = streams {
        let parent = db.chain_block(block.parent_slot).ok().flatten();
        hub.publish_stream_block(StreamBlock {
            slot,
            parent_slot: block.parent_slot,
            blockhash: block.blockhash,
            parent_blockhash: parent.map(|parent| parent.blockhash),
            block_time,
            block_height: db.block_height_at(block.parent_slot).map(|height| height + 1),
            tx_count: block.tx_count,
            txs: stream_txs,
            at_once: false,
            taken: Arc::default(),
        });
    }

    // 1b. Tell the watcher of Light which transactions came by.
    if let Some(zk_ref) = zk {
        zk_ref.observe_block(slot, &non_vote_parsed);
    }

    // 1c. Feed zero-hop in-process FeeOracle AND TipFloorOracle from every indexed block,
    // even when zero WebSocket/gRPC clients are subscribed.
    if let Some(hub_ref) = hub {
        let mut fee_samples: Vec<(u64, Vec<[u8; 32]>)> = Vec::with_capacity(non_vote_parsed.len());
        let mut tip_samples: Vec<u64> = Vec::new();
        for parsed in &non_vote_parsed {
            fee_samples.push((extract_cu_price(parsed), parsed.writable.clone()));
            // Extract on-chain Jito/BAM System Transfer tips (opcode 2u32 LE + lamports u64 LE).
            for ix in &parsed.instructions {
                let pidx = ix.program_id_index as usize;
                if parsed.all_keys.get(pidx) == Some(&SYSTEM_PROGRAM_ID)
                    && ix.data.len() >= 12
                    && u32::from_le_bytes(ix.data[0..4].try_into().unwrap()) == 2
                    && ix.accounts.len() >= 2
                {
                    let to_idx = ix.accounts[1] as usize;
                    if let Some(to_key) = parsed.all_keys.get(to_idx) {
                        if is_jito_tip_account(to_key) {
                            let lamports = u64::from_le_bytes(ix.data[4..12].try_into().unwrap());
                            if lamports > 0 {
                                tip_samples.push(lamports);
                            }
                        }
                    }
                }
            }
        }
        hub_ref.fee_oracle().record_block(slot, &fee_samples);
        if !tip_samples.is_empty() {
            hub_ref.tip_oracle().record_slot_tips(slot, &tip_samples);
        }
    }

    let stored_block = StoredBlock {
        slot,
        blockhash: blockhash_b58,
        parent_slot: block.parent_slot,
        block_time,
        tx_count: block.tx_count,
        signatures,
    };

    // What programs have made in this block is in no list yet, see `rpc/newer.rs`.
    db.note_calls(slot, &non_vote_parsed);

    // 2. Atomically persist block + non-vote txs + full static/ALT addr_sigs.
    db.put_block_with_touches(
        &stored_block,
        &stored_txs,
        &indexed_keys_per_tx,
        Some(&touches),
    )?;

    let mut report = BlockProcessReport {
        slot,
        total_txs: block.tx_count,
        stored_txs: stored_txs.len(),
        fast_path_accounts: 0,
        stale_marked: 0,
        hot_stale_keys: Vec::new(),
        priority_alt_keys: unresolved_alt_keys.clone(),
    };

    // 3. Account state maintenance: dirty-slot log while snapshot loads, live fast-path + stale once ready.
    if db.takes_snapshots_only() {
        // The marks of this block are already set.
    } else if snapshot_active {
        let mut all_writable = Vec::new();
        for wkeys in &non_vote_writable_per_tx {
            all_writable.extend_from_slice(wkeys);
        }
        all_writable.extend_from_slice(&vote_writable);
        db.record_dirty_slot(slot, &all_writable)?;
    } else if db.is_snapshot_ready() {
        // Prefetch all writable accounts (plus TransferChecked readonly mints) for fast-path
        // candidate transactions in ONE parallel QD=32 `multi_get_accounts_arc` wave instead of
        // issuing sequential per-key `db.get_account` lookups inside the transaction loop.
        let mut prefetch_seen: HashSet<[u8; 32]> = HashSet::new();
        let mut prefetch_keys: Vec<[u8; 32]> = Vec::new();
        for (parsed, wkeys) in non_vote_parsed.iter().zip(non_vote_writable_per_tx.iter()) {
            if !is_fast_path_candidate_tx(parsed) {
                continue;
            }
            for &k in wkeys {
                if prefetch_seen.insert(k) {
                    prefetch_keys.push(k);
                }
            }
            for ix in &parsed.instructions {
                let pidx = ix.program_id_index as usize;
                if pidx < parsed.static_key_count && pidx < parsed.all_keys.len() {
                    let prog = parsed.all_keys[pidx];
                    if (prog == SPL_TOKEN_PROGRAM_ID || prog == TOKEN_2022_PROGRAM_ID)
                        && ix.data.first().copied() == Some(12)
                        && ix.accounts.len() >= 4
                    {
                        let mint_i = ix.accounts[1] as usize;
                        if let Some(&mint_key) = parsed.all_keys.get(mint_i) {
                            if prefetch_seen.insert(mint_key) {
                                prefetch_keys.push(mint_key);
                            }
                        }
                    }
                }
            }
        }

        let mut prefetched: HashMap<[u8; 32], Option<Arc<StoredAccount>>> =
            HashMap::with_capacity(prefetch_keys.len());
        if !prefetch_keys.is_empty() {
            let fetched = db.multi_get_accounts_arc(&prefetch_keys)?;
            for (k, v) in prefetch_keys.into_iter().zip(fetched.into_iter()) {
                prefetched.insert(k, v);
            }
        }

        let mut overlay: HashMap<[u8; 32], StoredAccount> = HashMap::new();
        let mut poisoned: HashSet<[u8; 32]> = HashSet::new();
        let mut hot_stale: Vec<[u8; 32]> = Vec::new();
        let mut hot_stale_seen: HashSet<[u8; 32]> = HashSet::new();
        let mut allow_bpf_loader_data: HashSet<[u8; 32]> = HashSet::new();
        let mut token_mint_owner_invoked: HashSet<[u8; 32]> = HashSet::new();

        for ((parsed, wkeys), tx_all_keys) in non_vote_parsed
            .iter()
            .zip(non_vote_writable_per_tx.iter())
            .zip(indexed_keys_per_tx.iter())
        {
            let touches_poisoned = wkeys.iter().any(|k| poisoned.contains(k));
            let record_stale_policy_for_tx = |wkeys: &[[u8; 32]],
                                              allow_loader: &mut HashSet<[u8; 32]>,
                                              allow_mint: &mut HashSet<[u8; 32]>| {
                let invokes_loader = parsed.programs.iter().any(is_bpf_loader_program);
                let has_token_prog = tx_all_keys
                    .iter()
                    .any(|k| *k == SPL_TOKEN_PROGRAM_ID || *k == TOKEN_2022_PROGRAM_ID);
                if invokes_loader {
                    for &k in wkeys {
                        allow_loader.insert(k);
                    }
                }
                if has_token_prog {
                    for &k in wkeys {
                        allow_mint.insert(k);
                    }
                }
            };

            if touches_poisoned || !is_fast_path_candidate_tx(parsed) {
                record_stale_policy_for_tx(
                    wkeys,
                    &mut allow_bpf_loader_data,
                    &mut token_mint_owner_invoked,
                );
                for &k in wkeys {
                    overlay.remove(&k);
                    poisoned.insert(k);
                    if hot_stale_seen.insert(k) {
                        hot_stale.push(k);
                    }
                }
                continue;
            }

            let fp = try_compute_fast_path_with_lookup(parsed, slot, |key| {
                if poisoned.contains(key) {
                    return None;
                }
                if let Some(acct) = overlay.get(key) {
                    return Some(acct.clone());
                }
                if let Some(entry) = prefetched.get(key) {
                    return entry.as_deref().cloned();
                }
                db.get_account(key).ok().flatten()
            });
            if !fp.needs_stale_mark {
                for (k, acct) in fp.updates {
                    overlay.insert(k, acct);
                }
            } else {
                record_stale_policy_for_tx(
                    wkeys,
                    &mut allow_bpf_loader_data,
                    &mut token_mint_owner_invoked,
                );
                for &k in wkeys {
                    overlay.remove(&k);
                    poisoned.insert(k);
                    if hot_stale_seen.insert(k) {
                        hot_stale.push(k);
                    }
                }
            }
        }

        // Prevent any vote-touched account from staying in fast-path overlay without stale marking.
        for &vk in &vote_writable {
            overlay.remove(&vk);
        }

        if !overlay.is_empty() {
            let updates: Vec<([u8; 32], StoredAccount)> = overlay.into_iter().collect();
            report.fast_path_accounts = updates.len();
            db.put_accounts_batch(&updates)?;
        }

        let mut all_stale = Vec::with_capacity(hot_stale.len() + vote_writable.len());
        all_stale.extend_from_slice(&hot_stale);
        all_stale.extend_from_slice(&vote_writable);
        if !all_stale.is_empty() {
            let policy = StaleMarkPolicy {
                allow_bpf_loader_data: &allow_bpf_loader_data,
                token_mint_owner_invoked: Some(&token_mint_owner_invoked),
            };
            report.stale_marked = db.mark_accounts_stale_with_policy(&all_stale, slot, &policy)?;
        }
        // Queue any missing/unextended ALT accounts for Blood SVM hydration so future v0 txs
        // resolve all lookup entries without marking read-only ALTs stale in `CF_ACCOUNTS`.
        for alt_pk in unresolved_alt_keys {
            if hot_stale_seen.insert(alt_pk) {
                hot_stale.push(alt_pk);
            }
        }
        report.hot_stale_keys = hot_stale;
    }

    // 4. The block itself does not say which values it has written. That is asked for, or a layer brings it.
    let watched = match hub {
        Some(hub) if has_subs => {
            let written = non_vote_writable_per_tx.iter().flatten().chain(&vote_writable);
            watched_among(db, hub, written)?
        }
        _ => Vec::new(),
    };

    Ok(PreparedBlockPublish { report, watched })
}

/// Processes one received `BTAP` block:
/// 1. Parses transactions in parallel via `rayon` with ALT resolution from `StateDb`.
/// 2. Persists `StoredBlock`, non-vote `StoredTx`s, and `addr_sigs` atomically.
/// 3. Records dirty writable slots during snapshot ingestion, or runs exact native/SPL fast-path
///    deltas and marks exotic writable accounts stale once live.
/// 4. Fans out live block, transaction, and account events to `hub` (when present and subscribed).
#[allow(dead_code)]
pub fn process_block(
    db: &Arc<StateDb>,
    block: BtapBlock,
    snapshot_active: bool,
    hub: Option<Arc<SubscriptionHub>>,
) -> Result<BlockProcessReport> {
    process_block_with_zk(db, block, snapshot_active, hub, None)
}

#[allow(dead_code)]
pub fn process_block_with_zk(
    db: &Arc<StateDb>,
    block: BtapBlock,
    snapshot_active: bool,
    hub: Option<Arc<SubscriptionHub>>,
    zk: Option<Arc<ZkWatcher>>,
) -> Result<BlockProcessReport> {
    let prepared = prepare_and_persist_block(
        db,
        block,
        snapshot_active,
        hub.as_deref(),
        hub.as_deref(),
        zk.as_deref(),
    )?;

    Ok(prepared.report)
}

#[derive(Default)]
struct StaleHydrationQueue {
    queue: VecDeque<[u8; 32]>,
    queued: HashSet<[u8; 32]>,
}

impl StaleHydrationQueue {
    /// Pushes high-priority keys (unresolved v0 Address Lookup Tables) to the very front of the
    /// hydration queue so missing/extended ALTs hydrate ahead of ordinary writable accounts.
    fn push_front_priority(&mut self, keys: &[[u8; 32]]) {
        for &k in keys.iter().rev() {
            if self.queued.contains(&k) {
                continue;
            }
            if self.queue.len() >= MAX_HYDRATION_QUEUE {
                if let Some(evicted) = self.queue.pop_back() {
                    self.queued.remove(&evicted);
                }
            }
            self.queued.insert(k);
            self.queue.push_front(k);
        }
    }

    fn push_many(&mut self, keys: &[[u8; 32]]) {
        for &k in keys {
            if self.queued.contains(&k) {
                continue;
            }
            if self.queue.len() >= MAX_HYDRATION_QUEUE {
                if let Some(evicted) = self.queue.pop_front() {
                    self.queued.remove(&evicted);
                }
            }
            self.queued.insert(k);
            self.queue.push_back(k);
        }
    }

    fn pop_batch(&mut self, max_items: usize) -> Vec<[u8; 32]> {
        let n = self.queue.len().min(max_items);
        let mut out = Vec::with_capacity(n);
        for _ in 0..n {
            if let Some(k) = self.queue.pop_front() {
                self.queued.remove(&k);
                out.push(k);
            }
        }
        out
    }

    fn is_empty(&self) -> bool {
        self.queue.is_empty()
    }
}

#[derive(Debug, Deserialize)]
struct SvmAccountsResponse {
    slot: u64,
    accounts: Vec<SvmAccountItem>,
}

#[derive(Debug, Deserialize)]
struct SvmAccountItem {
    slot: u64,
    known: bool,
    sure: bool,
    stale: bool,
    #[serde(default, rename = "changedSlot")]
    changed_slot: u64,
    #[serde(default)]
    truncated: bool,
    account: Option<SvmAccountBody>,
}

#[derive(Debug, Deserialize)]
struct SvmAccountBody {
    lamports: u64,
    owner: String,
    executable: bool,
    #[serde(rename = "dataBase64")]
    data_base64: String,
}

/// Decodes a Blood SVM `/market/rpc/accounts` JSON response, applies all fresh
/// (`known && sure && !stale && !truncated`) accounts into `StateDb` without overwriting newer
/// non-stale state, and returns the applied `(pubkey, StoredAccount)` pairs.
fn apply_svm_accounts_response_with_updates(
    db: &StateDb,
    requested_keys: &[[u8; 32]],
    body: &[u8],
) -> Result<Vec<([u8; 32], StoredAccount)>> {
    let resp: SvmAccountsResponse =
        serde_json::from_slice(body).map_err(|e| anyhow!("invalid SVM accounts JSON: {e}"))?;

    let count = requested_keys.len().min(resp.accounts.len());
    if count == 0 {
        return Ok(Vec::new());
    }

    let existing = db.get_accounts_batch(&requested_keys[..count])?;
    let mut updates: Vec<([u8; 32], StoredAccount)> = Vec::new();

    for i in 0..count {
        let key = requested_keys[i];
        let item = &resp.accounts[i];
        if !item.known || !item.sure || item.stale || item.truncated {
            continue;
        }
        let eff_slot = item.slot.max(item.changed_slot).max(resp.slot);

        // Skip if DB already has a strictly newer non-stale record.
        if let Some(ref cur) = existing[i] {
            if !cur.stale && cur.slot > eff_slot {
                continue;
            }
        }

        let acct = match &item.account {
            Some(acc) => {
                let Some(owner) = decode_pubkey(&acc.owner) else {
                    continue;
                };
                let Ok(data) = base64::engine::general_purpose::STANDARD.decode(&acc.data_base64)
                else {
                    continue;
                };
                StoredAccount {
                    slot: eff_slot,
                    lamports: acc.lamports,
                    owner,
                    executable: acc.executable,
                    rent_epoch: 0,
                    sure: true,
                    stale: false,
                    data,
                }
            }
            None => StoredAccount {
                slot: eff_slot,
                lamports: 0,
                owner: SYSTEM_PROGRAM_ID,
                executable: false,
                rent_epoch: 0,
                sure: true,
                stale: false,
                data: Vec::new(),
            },
        };
        updates.push((key, acct));
    }

    if !updates.is_empty() {
        db.put_accounts_batch(&updates)?;
    }
    Ok(updates)
}

/// Decodes a Blood SVM `/market/rpc/accounts` JSON response and applies all fresh (`known && sure && !stale && !truncated`)
/// accounts into `StateDb` without overwriting newer non-stale state.
pub fn apply_svm_accounts_response(
    db: &StateDb,
    requested_keys: &[[u8; 32]],
    body: &[u8],
) -> Result<usize> {
    Ok(apply_svm_accounts_response_with_updates(db, requested_keys, body)?.len())
}

/// What the engine says about accounts that the block of `slot` could have written, as soon as it has that
/// block too, and whether its bank hash was checked, see `sure_accounts_of_engine`.
async fn written_by(
    client: &reqwest::Client,
    accounts_url: &str,
    send_key: &str,
    slot: u64,
    keys: &[[u8; 32]],
) -> (Vec<([u8; 32], u64, Option<StoredAccount>)>, bool) {
    let question = keys.iter().map(encode_pubkey).collect::<Vec<_>>().join("\n");
    for wait_ms in [0, 200, 400, 800] {
        tokio::time::sleep(Duration::from_millis(wait_ms)).await;
        let mut request = client
            .post(accounts_url)
            .header("Content-Type", "text/plain")
            .body(question.clone());
        if !send_key.is_empty() {
            request = request.header("X-Send-Key", send_key);
        }
        let answer = match request.send().await.and_then(|resp| resp.error_for_status()) {
            Ok(resp) => resp.json::<serde_json::Value>().await,
            Err(err) => Err(err),
        };
        let (known, is_checked) = match answer {
            Ok(answer) => crate::rpc::sure_accounts_of_engine(&answer, keys.len()).unwrap_or_default(),
            Err(err) => {
                debug!("the engine does not answer about watched accounts: {err}");
                return Default::default();
            }
        };
        let is_behind = known.iter().flatten().any(|(at, _)| *at < slot);
        if !is_behind {
            let known = keys
                .iter()
                .zip(known)
                .filter_map(|(key, known)| known.map(|(at, row)| (*key, at, row)))
                .collect();
            return (known, is_checked);
        }
    }
    Default::default()
}

/// Tells the subscribers what the engine has said about accounts of a block that is recorded already.
fn tell_watched(
    db: &StateDb,
    hub: &SubscriptionHub,
    known: &[([u8; 32], u64, Option<StoredAccount>)],
    is_checked: bool,
) {
    // Without the bank hash nobody knows whether the engine has seen what the runtime writes by itself.
    let by_transaction = |key: &[u8; 32]| {
        db.read_exact(&[*key]).is_ok_and(|read| read.accounts.iter().all(|account| account.written.is_some()))
    };
    let accounts: Vec<LiveAccountChange> = known
        .iter()
        .filter(|(key, ..)| is_checked || by_transaction(key))
        .filter_map(|(key, at, row)| LiveAccountChange::of_engine(db, *key, *at, row.as_ref()))
        .collect();
    if is_checked {
        hub.publish_accounts(&accounts);
    } else {
        hub.publish_sure_accounts(&accounts);
    }
}

async fn run_svm_hydration_loop(
    db: Arc<StateDb>,
    accounts_url: String,
    send_key: String,
    queue: Arc<Mutex<StaleHydrationQueue>>,
    notify: Arc<Notify>,
) {
    let client = match reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(3))
        .timeout(Duration::from_secs(5))
        .build()
    {
        Ok(c) => c,
        Err(e) => {
            warn!("failed to construct Blood SVM hydration HTTP client: {e}");
            return;
        }
    };

    let mut interval = tokio::time::interval(Duration::from_millis(200));
    interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);

    loop {
        tokio::select! {
            _ = interval.tick() => {}
            _ = notify.notified() => {}
        }

        loop {
            let batch: Vec<[u8; 32]> = {
                let Ok(mut q) = queue.lock() else { break };
                if q.is_empty() {
                    break;
                }
                q.pop_batch(SVM_ACCOUNTS_BATCH_MAX)
            };
            if batch.is_empty() {
                break;
            }

            let mut body_text = String::with_capacity(batch.len() * 45);
            for (i, k) in batch.iter().enumerate() {
                if i > 0 {
                    body_text.push('\n');
                }
                body_text.push_str(&encode_pubkey(k));
            }

            let mut req = client
                .post(&accounts_url)
                .header("Content-Type", "text/plain")
                .body(body_text);
            if !send_key.is_empty() {
                req = req.header("X-Send-Key", &send_key);
            }

            match req.send().await {
                Ok(resp) if resp.status().is_success() => match resp.bytes().await {
                    Ok(bytes) => {
                        let db_clone = Arc::clone(&db);
                        let req_keys = batch;
                        match tokio::task::spawn_blocking(move || {
                            apply_svm_accounts_response(db_clone.as_ref(), &req_keys, &bytes)
                        })
                        .await
                        {
                            Ok(Ok(n)) if n > 0 => {
                                debug!("hydrated {n} hot stale accounts from local Blood SVM");
                            }
                            Ok(Err(e)) => {
                                debug!("failed to apply SVM accounts hydration response: {e}");
                            }
                            Err(e) => {
                                warn!("hydration worker panicked: {e}");
                            }
                            _ => {}
                        }
                    }
                    Err(e) => debug!("failed reading SVM accounts response body: {e}"),
                },
                Ok(resp) => {
                    debug!("local Blood SVM /market/rpc/accounts returned {}", resp.status());
                    break;
                }
                Err(e) => {
                    debug!("local Blood SVM hydration request failed: {e}");
                    break;
                }
            }
        }
    }
}

struct BlockCommitterDeps {
    db: Arc<StateDb>,
    snapshot_active: Arc<AtomicBool>,
    hub: Arc<SubscriptionHub>,
    zk: Arc<ZkWatcher>,
    hydration_queue: Arc<Mutex<StaleHydrationQueue>>,
    hydration_notify: Arc<Notify>,
    watched_svm_sem: Arc<Semaphore>,
    watched_svm_client: reqwest::Client,
    accounts_url: String,
    send_key: String,
}

/// So many proofs and shred leaves may wait to be written. That is a minute of blocks, and half a gigabyte.
const MOST_WRITES_ASIDE: usize = 512;
static WRITES_ASIDE: Semaphore = Semaphore::const_new(MOST_WRITES_ASIDE);
static WRITE_ASIDE: Semaphore = Semaphore::const_new(1);

/// Writes the proof or the shred leaves of a block, one after the other. They wait for the same lock anyway, and who
/// waits for a lock in `spawn_blocking` holds one of the threads that all others need too: the store once stood still
/// because all of them did.
fn write_aside(slot: u64, write: impl FnOnce() -> Result<()> + Send + 'static) {
    let Ok(place) = WRITES_ASIDE.try_acquire() else {
        return warn!(slot, "a proof is not kept, too many wait to be written");
    };
    tokio::spawn(async move {
        let _place = place;
        let _turn = WRITE_ASIDE.acquire().await;
        match tokio::task::spawn_blocking(write).await {
            Ok(Ok(())) => {}
            Ok(Err(err)) => warn!(slot, error = %err, "failed to persist a proof into CF_PROOFS"),
            Err(err) => warn!(slot, error = %err, "writing a proof panicked"),
        }
    });
}

/// Spawns a single dedicated ordered block-committer task consuming `BtapBlock`s from a bounded
/// FIFO `mpsc::channel(BLOCK_COMMIT_QUEUE_CAPACITY)` so `run_tap_loop` never freezes reading
/// `EARLY_SLOT` / `EARLY_BATCH` frames during RocksDB block persistence while strictly preserving
/// sequential slot commit order.
///
/// The second channel takes blocks that were missed. They are recorded between the live ones, and only the gRPC
/// streams are told about them: for other subscribers and for the fee oracles they are too old.
fn spawn_ordered_block_committer(
    deps: BlockCommitterDeps,
) -> (
    tokio::sync::mpsc::Sender<BtapBlock>,
    tokio::sync::mpsc::Sender<BtapBlock>,
    tokio::task::JoinHandle<()>,
) {
    let (tx, mut rx) = tokio::sync::mpsc::channel::<BtapBlock>(BLOCK_COMMIT_QUEUE_CAPACITY);
    let (missed_tx, mut missed_rx) =
        tokio::sync::mpsc::channel::<BtapBlock>(MISSED_BLOCK_QUEUE_CAPACITY);
    let handle = tokio::spawn(async move {
        let BlockCommitterDeps {
            db,
            snapshot_active,
            hub,
            zk,
            hydration_queue,
            hydration_notify,
            watched_svm_sem,
            watched_svm_client,
            accounts_url,
            send_key,
        } = deps;

        loop {
            let (block, live) = tokio::select! {
                biased;
                Some(block) = rx.recv() => (block, true),
                Some(block) = missed_rx.recv() => (block, false),
                else => break,
            };
            let snap_busy = snapshot_active.load(Ordering::Acquire);
            let db_clone = Arc::clone(&db);
            let hub_clone = Arc::clone(&hub);
            let zk_clone = Arc::clone(&zk);
            match tokio::task::spawn_blocking(move || {
                prepare_and_persist_block(
                    &db_clone,
                    block,
                    snap_busy,
                    live.then_some(hub_clone.as_ref()),
                    Some(hub_clone.as_ref()),
                    live.then_some(zk_clone.as_ref()),
                )
            })
            .await
            {
                Ok(Ok(prepared)) => {
                    let report = prepared.report;

                    // The slot, the block and its signatures are out already. What the block has written
                    // the engine may know. If it has too much to do, or is wrong, that comes with the next layer.
                    if !prepared.watched.is_empty() && !db.is_engine_wrong() {
                        if let Ok(permit) = Arc::clone(&watched_svm_sem).try_acquire_owned() {
                            let client = watched_svm_client.clone();
                            let (url, key) = (accounts_url.clone(), send_key.clone());
                            let (db, hub) = (Arc::clone(&db), Arc::clone(&hub));
                            tokio::spawn(async move {
                                let _permit = permit;
                                for part in prepared.watched.chunks(SVM_ACCOUNTS_BATCH_MAX) {
                                    let (known, is_checked) =
                                        written_by(&client, &url, &key, report.slot, part).await;
                                    let (db, hub) = (Arc::clone(&db), Arc::clone(&hub));
                                    let tell = move || tell_watched(&db, &hub, &known, is_checked);
                                    let _ = tokio::task::spawn_blocking(tell).await;
                                }
                            });
                        }
                    }

                    // Wake hydration worker immediately on any unresolved ALT (front priority) or dirty account.
                    if !report.priority_alt_keys.is_empty() || !report.hot_stale_keys.is_empty() {
                        if let Ok(mut q) = hydration_queue.lock() {
                            if !report.priority_alt_keys.is_empty() {
                                q.push_front_priority(&report.priority_alt_keys);
                            }
                            if !report.hot_stale_keys.is_empty() {
                                q.push_many(&report.hot_stale_keys);
                            }
                        }
                        hydration_notify.notify_one();
                    }
                    debug!(
                        slot = report.slot,
                        txs = report.total_txs,
                        stored = report.stored_txs,
                        fast_path = report.fast_path_accounts,
                        stale = report.stale_marked,
                        "indexed BTAP block"
                    );
                }
                Ok(Err(e)) => {
                    warn!("failed to process BTAP block: {e}");
                }
                Err(e) => {
                    warn!("block processor task panicked: {e}");
                }
            }
        }
    });
    (tx, missed_tx, handle)
}

/// Persistently consumes the live `BTAP` v1/v2 block stream from `{node_url}/tap` with auto-reconnect/backoff,
/// indexing blocks/txs/addr_sigs into `StateDb` on a dedicated ordered committer task (0 ms read-loop freeze),
/// resolving ALTs & pre-warming `HotAccountCache` mid-slot from `EARLY_BATCH`, hydrating hot stale accounts
/// from local Blood SVM, and fanning out real-time Yellowstone/Geyser-style WebSocket notifications via `SubscriptionHub`.
pub async fn run_tap_loop(
    db: Arc<StateDb>,
    node_url: String,
    send_key: String,
    snapshot_active: Arc<AtomicBool>,
    hub: Arc<SubscriptionHub>,
    zk: Arc<ZkWatcher>,
    schedule: Arc<ScheduleManager>,
) {
    let base = node_url.trim_end_matches('/');
    let tap_early = std::env::var("STATE_TAP_EARLY")
        .ok()
        .map(|v| matches!(v.trim().to_ascii_lowercase().as_str(), "1" | "true" | "yes"))
        .unwrap_or(false);
    let tap_url = if tap_early {
        format!("{base}/tap?early=1&entries=1")
    } else {
        format!("{base}/tap?entries=1")
    };
    let accounts_url = format!("{base}/market/rpc/accounts");

    let hydration_queue = Arc::new(Mutex::new(StaleHydrationQueue::default()));
    let hydration_notify = Arc::new(Notify::new());
    let watched_svm_sem = Arc::new(Semaphore::new(MAX_CONCURRENT_WATCHED_SVM_TASKS));
    let early_prewarm_sem = Arc::new(Semaphore::new(MAX_CONCURRENT_EARLY_PREWARM_TASKS));

    // Background task draining hot stale accounts from local Blood SVM at 0 external RPC.
    tokio::spawn(run_svm_hydration_loop(
        Arc::clone(&db),
        accounts_url.clone(),
        send_key.clone(),
        Arc::clone(&hydration_queue),
        Arc::clone(&hydration_notify),
    ));

    let watched_svm_client = match reqwest::Client::builder()
        .connect_timeout(Duration::from_millis(500))
        .timeout(Duration::from_millis(1_500))
        .build()
    {
        Ok(c) => c,
        Err(e) => {
            warn!("failed to construct watched SVM HTTP client: {e}");
            return;
        }
    };

    // Dedicated ordered block-committer task decoupled from the BTAP TCP read loop.
    let (block_tx, missed_tx, _committer_handle) = spawn_ordered_block_committer(BlockCommitterDeps {
        db: Arc::clone(&db),
        snapshot_active: Arc::clone(&snapshot_active),
        hub: Arc::clone(&hub),
        zk: Arc::clone(&zk),
        hydration_queue: Arc::clone(&hydration_queue),
        hydration_notify: Arc::clone(&hydration_notify),
        watched_svm_sem: Arc::clone(&watched_svm_sem),
        watched_svm_client: watched_svm_client.clone(),
        accounts_url: accounts_url.clone(),
        send_key: send_key.clone(),
    });
    let leader_of = Box::new(move |slot| schedule.leader_for_slot(slot).map(|(leader, _)| leader));
    match replay::Replay::new(Arc::clone(&db), base, send_key.clone(), missed_tx, leader_of) {
        Ok(replay) => drop(tokio::spawn(replay.run())),
        Err(e) => warn!("missed blocks will not be fetched: {e}"),
    }

    let stream_client = match reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(10))
        .tcp_keepalive(Duration::from_secs(15))
        .build()
    {
        Ok(c) => c,
        Err(e) => {
            warn!("failed to construct BTAP stream HTTP client: {e}");
            return;
        }
    };

    let mut backoff_ms: u64 = 500;
    let shm_path = std::env::var("BTAP_SHM_PATH")
        .ok()
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty());

    loop {
        // Preferred zero-copy `/dev/shm` `BSHM` v3 SPMC ring transport when configured and live.
        if let Some(ref path) = shm_path {
            match crate::shm_tap::ShmTapReader::open(path, false) {
                Ok(mut reader) => {
                    info!(
                        path = %path,
                        epoch = reader.writer_epoch(),
                        start_seq = reader.next_seq(),
                        "connected to zero-copy BSHM v3 shared-memory ring"
                    );
                    backoff_ms = 500;
                    let mut idle_spins: u32 = 0;
                    loop {
                        match reader.check_replaced() {
                            Ok(true) => {
                                warn!(path = %path, "BSHM v3 ring file replaced; reopening");
                                break;
                            }
                            Err(e) => {
                                warn!(path = %path, error = %e, "BSHM v3 ring stat failed; falling back");
                                break;
                            }
                            Ok(false) => {}
                        }
                        match reader.try_pop() {
                            Ok(Some(popped)) => {
                                idle_spins = 0;
                                match popped.frame {
                                    BtapFrame::EarlySlot { slot, parent_slot } => {
                                        if tap_early {
                                            hub.publish_early_slot(slot, parent_slot);
                                        }
                                    }
                                    BtapFrame::EarlyBatch { slot, raw_txs, .. } => {
                                        if tap_early && !raw_txs.is_empty() {
                                            let want_events = hub.wants_early_batches();
                                            let want_prewarm = db.is_snapshot_ready()
                                                && !snapshot_active.load(Ordering::Acquire);
                                            if want_events || want_prewarm {
                                                let hub_early = Arc::clone(&hub);
                                                let db_early = Arc::clone(&db);
                                                let prewarm_sem = Arc::clone(&early_prewarm_sem);
                                                tokio::spawn(async move {
                                                    let db_parse = Arc::clone(&db_early);
                                                    if let Ok((events, writable_keys)) =
                                                        tokio::task::spawn_blocking(move || {
                                                            parse_early_batch_with_db(
                                                                raw_txs,
                                                                db_parse.as_ref(),
                                                                want_events,
                                                                want_prewarm,
                                                            )
                                                        })
                                                        .await
                                                    {
                                                        if want_events && !events.is_empty() {
                                                            hub_early
                                                                .publish_early_batch(slot, &events);
                                                        }
                                                        if want_prewarm && !writable_keys.is_empty()
                                                        {
                                                            if let Ok(permit) =
                                                                prewarm_sem.try_acquire_owned()
                                                            {
                                                                tokio::task::spawn_blocking(
                                                                    move || {
                                                                        let _permit = permit;
                                                                        prewarm_hot_accounts_batch(
                                                                            db_early.as_ref(),
                                                                            &writable_keys,
                                                                        );
                                                                    },
                                                                );
                                                            }
                                                        }
                                                    }
                                                });
                                            }
                                        }
                                    }
                                    BtapFrame::EarlyEntries {
                                        slot,
                                        parent_slot,
                                        from_set,
                                        to_set,
                                        flags,
                                        first_shred_ns,
                                        fec_done_ns,
                                        entries_bytes,
                                    } => {
                                        hub.publish_shred_entries(
                                            slot,
                                            parent_slot,
                                            from_set,
                                            to_set,
                                            flags,
                                            first_shred_ns,
                                            fec_done_ns,
                                            entries_bytes,
                                        );
                                    }
                                    BtapFrame::SlotAbort {
                                        slot,
                                        parent_slot,
                                        reason,
                                    } => {
                                        hub.publish_slot_abort(slot, parent_slot, reason);
                                    }
                                    BtapFrame::BlockProof(proof) => {
                                        let db = Arc::clone(&db);
                                        write_aside(proof.slot, move || db.put_block_proof(&proof).map(drop));
                                    }
                                    BtapFrame::BlockShreds { slot, payload } => {
                                        let db = Arc::clone(&db);
                                        write_aside(slot, move || db.put_block_shred_leaves(slot, &payload));
                                    }
                                    BtapFrame::Block(block) => {
                                        if !tap_early && hub.has_processed_subs() {
                                            hub.publish_early_slot(block.slot, block.parent_slot);
                                        }
                                        if block_tx.send(block).await.is_err() {
                                            warn!("ordered BTAP block committer stopped unexpectedly");
                                            return;
                                        }
                                    }
                                }
                            }
                            Ok(None) => {
                                idle_spins = idle_spins.saturating_add(1);
                                if idle_spins < 8 {
                                    tokio::task::yield_now().await;
                                } else {
                                    tokio::time::sleep(Duration::from_micros(50)).await;
                                }
                            }
                            Err(e) => {
                                warn!(path = %path, error = %e, "BSHM v3 ring read error; reconnecting");
                                break;
                            }
                        }
                    }
                    tokio::time::sleep(Duration::from_millis(200)).await;
                    continue;
                }
                Err(e) => {
                    warn!(
                        path = %path,
                        error = %e,
                        "BSHM v3 ring unavailable; falling back to HTTP TCP BTAP stream"
                    );
                }
            }
        }

        info!("connecting to BTAP stream at {tap_url}");
        let mut req = stream_client.get(&tap_url);
        if !send_key.is_empty() {
            req = req.header("X-Send-Key", &send_key);
        }

        match req.send().await {
            Ok(resp) if resp.status().is_success() => {
                info!("connected to BTAP stream ({})", resp.status());
                let mut stream = resp.bytes_stream();
                let mut buf = BytesMut::with_capacity(2 * 1024 * 1024);

                'read_stream: while let Some(chunk_res) = stream.next().await {
                    match chunk_res {
                        Ok(chunk) => {
                            if chunk.is_empty() {
                                continue;
                            }
                            buf.extend_from_slice(&chunk);

                            loop {
                                match try_decode_btap_v2_frame(&mut buf) {
                                    Ok(Some(BtapFrame::EarlySlot { slot, parent_slot })) => {
                                        backoff_ms = 500;
                                        if tap_early {
                                            hub.publish_early_slot(slot, parent_slot);
                                        }
                                    }
                                    Ok(Some(BtapFrame::EarlyBatch {
                                        slot,
                                        raw_txs,
                                        ..
                                    })) => {
                                        backoff_ms = 500;
                                        if tap_early && !raw_txs.is_empty() {
                                            let want_events = hub.wants_early_batches();
                                            let want_prewarm = db.is_snapshot_ready()
                                                && !snapshot_active.load(Ordering::Acquire);
                                            if want_events || want_prewarm {
                                                let hub_early = Arc::clone(&hub);
                                                let db_early = Arc::clone(&db);
                                                let prewarm_sem = Arc::clone(&early_prewarm_sem);
                                                tokio::spawn(async move {
                                                    let db_parse = Arc::clone(&db_early);
                                                    if let Ok((events, writable_keys)) =
                                                        tokio::task::spawn_blocking(move || {
                                                            parse_early_batch_with_db(
                                                                raw_txs,
                                                                db_parse.as_ref(),
                                                                want_events,
                                                                want_prewarm,
                                                            )
                                                        })
                                                        .await
                                                    {
                                                        if want_events && !events.is_empty() {
                                                            hub_early
                                                                .publish_early_batch(slot, &events);
                                                        }
                                                        if want_prewarm && !writable_keys.is_empty()
                                                        {
                                                            if let Ok(permit) =
                                                                prewarm_sem.try_acquire_owned()
                                                            {
                                                                tokio::task::spawn_blocking(
                                                                    move || {
                                                                        let _permit = permit;
                                                                        prewarm_hot_accounts_batch(
                                                                            db_early.as_ref(),
                                                                            &writable_keys,
                                                                        );
                                                                    },
                                                                );
                                                            }
                                                        }
                                                    }
                                                });
                                            }
                                        }
                                    }
                                    Ok(Some(BtapFrame::EarlyEntries {
                                        slot,
                                        parent_slot,
                                        from_set,
                                        to_set,
                                        flags,
                                        first_shred_ns,
                                        fec_done_ns,
                                        entries_bytes,
                                    })) => {
                                        backoff_ms = 500;
                                        hub.publish_shred_entries(
                                            slot,
                                            parent_slot,
                                            from_set,
                                            to_set,
                                            flags,
                                            first_shred_ns,
                                            fec_done_ns,
                                            entries_bytes,
                                        );
                                    }
                                    Ok(Some(BtapFrame::SlotAbort {
                                        slot,
                                        parent_slot,
                                        reason,
                                    })) => {
                                        backoff_ms = 500;
                                        hub.publish_slot_abort(slot, parent_slot, reason);
                                    }
                                    Ok(Some(BtapFrame::BlockProof(proof))) => {
                                        backoff_ms = 500;
                                        let db = Arc::clone(&db);
                                        write_aside(proof.slot, move || db.put_block_proof(&proof).map(drop));
                                    }
                                    Ok(Some(BtapFrame::BlockShreds { slot, payload })) => {
                                        backoff_ms = 500;
                                        let db = Arc::clone(&db);
                                        write_aside(slot, move || db.put_block_shred_leaves(slot, &payload));
                                    }
                                    Ok(Some(BtapFrame::Block(block))) => {
                                        backoff_ms = 500;
                                        if !tap_early && hub.has_processed_subs() {
                                            hub.publish_early_slot(block.slot, block.parent_slot);
                                        }
                                        // Hand off immediately to the dedicated ordered committer task so
                                        // `run_tap_loop` keeps reading `EARLY_SLOT` / `EARLY_BATCH` for slot S+1
                                        // with 0 ms freeze.
                                        if block_tx.send(block).await.is_err() {
                                            warn!("ordered BTAP block committer stopped unexpectedly");
                                            break 'read_stream;
                                        }
                                    }
                                    Ok(None) => break,
                                    Err(e) => {
                                        warn!("BTAP stream decode error (reconnecting): {e}");
                                        buf.advance(buf.len());
                                        break 'read_stream;
                                    }
                                }
                            }
                        }
                        Err(e) => {
                            warn!("BTAP stream read error (reconnecting): {e}");
                            break;
                        }
                    }
                }
            }
            Ok(resp) => {
                warn!(
                    "BTAP endpoint returned HTTP {} (retrying in {} ms)",
                    resp.status(),
                    backoff_ms
                );
            }
            Err(e) => {
                warn!("BTAP connection failed: {e} (retrying in {backoff_ms} ms)");
            }
        }

        tokio::time::sleep(Duration::from_millis(backoff_ms)).await;
        backoff_ms = (backoff_ms * 2).min(10_000);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    pub(super) fn encode_btap_frame(
        slot: u64,
        parent_slot: u64,
        block_time: i64,
        blockhash: [u8; 32],
        txs: &[Vec<u8>],
    ) -> Vec<u8> {
        let mut payload = Vec::new();
        payload.push(BTAP_VERSION);
        payload.extend_from_slice(&slot.to_le_bytes());
        payload.extend_from_slice(&parent_slot.to_le_bytes());
        payload.extend_from_slice(&block_time.to_le_bytes());
        payload.extend_from_slice(&blockhash);
        payload.extend_from_slice(&(txs.len() as u32).to_le_bytes());
        for tx in txs {
            payload.extend_from_slice(&(tx.len() as u32).to_le_bytes());
            payload.extend_from_slice(tx);
        }

        let mut frame = Vec::with_capacity(8 + payload.len());
        frame.extend_from_slice(BTAP_MAGIC);
        frame.extend_from_slice(&(payload.len() as u32).to_le_bytes());
        frame.extend_from_slice(&payload);
        frame
    }

    pub(super) fn build_simple_legacy_tx(
        sig_byte: u8,
        payer: [u8; 32],
        dest: [u8; 32],
        program: [u8; 32],
        ix_data: &[u8],
    ) -> Vec<u8> {
        let mut raw = Vec::new();
        raw.push(1); // 1 signature
        raw.extend_from_slice(&[sig_byte; 64]);
        raw.push(1); // num_required_signatures
        raw.push(0); // num_readonly_signed
        raw.push(1); // num_readonly_unsigned (program)
        raw.push(3); // 3 static keys
        raw.extend_from_slice(&payer);
        raw.extend_from_slice(&dest);
        raw.extend_from_slice(&program);
        raw.extend_from_slice(&[0xEEu8; 32]); // blockhash
        raw.push(1); // 1 instruction
        raw.push(2); // program index
        raw.push(2); // 2 accounts
        raw.push(0);
        raw.push(1);
        raw.push(ix_data.len() as u8);
        raw.extend_from_slice(ix_data);
        raw
    }

    pub(super) fn committer_deps(db: Arc<StateDb>, hub: Arc<SubscriptionHub>) -> BlockCommitterDeps {
        BlockCommitterDeps {
            db,
            snapshot_active: Arc::new(AtomicBool::new(false)),
            hub,
            zk: Arc::new(ZkWatcher::new()),
            hydration_queue: Arc::new(Mutex::new(StaleHydrationQueue::default())),
            hydration_notify: Arc::new(Notify::new()),
            watched_svm_sem: Arc::new(Semaphore::new(2)),
            watched_svm_client: reqwest::Client::new(),
            accounts_url: String::new(),
            send_key: String::new(),
        }
    }

    #[test]
    fn proofs_that_wait_leave_the_threads_to_others() {
        let runtime = tokio::runtime::Builder::new_multi_thread().max_blocking_threads(2).enable_all().build().unwrap();
        let (go, wait) = std::sync::mpsc::channel::<()>();
        let wait = Arc::new(Mutex::new(wait));
        let written = Arc::new(Mutex::new(Vec::new()));
        runtime.block_on(async {
            for slot in 0..6 {
                let (wait, written) = (Arc::clone(&wait), Arc::clone(&written));
                write_aside(slot, move || {
                    wait.lock().unwrap().recv()?;
                    written.lock().unwrap().push(slot);
                    Ok(())
                });
            }
            // The first one is stuck. Everything else that needs a thread goes on.
            for _ in 0..20 {
                let other = tokio::task::spawn_blocking(|| 1);
                tokio::time::timeout(Duration::from_secs(10), other).await.expect("no thread is free").unwrap();
            }
            (0..6).for_each(|_| go.send(()).unwrap());
            while written.lock().unwrap().len() < 6 {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        });
        let mut written = written.lock().unwrap().clone();
        written.sort_unstable();
        assert_eq!(written, [0, 1, 2, 3, 4, 5]);
    }

    #[test]
    fn btap_stream_framing_handles_partial_and_multi_frame_buffers() {
        let tx1 = vec![1, 2, 3, 4];
        let tx2 = vec![5, 6, 7];
        let f1 = encode_btap_frame(100, 99, 1_750_000_001, [0x11; 32], &[tx1.clone()]);
        let f2 = encode_btap_frame(101, 100, 1_750_000_002, [0x22; 32], &[tx2.clone()]);

        let mut buf = BytesMut::new();
        // Feed partial first frame
        buf.extend_from_slice(&f1[..12]);
        assert!(try_decode_btap_frame(&mut buf).unwrap().is_none());

        // Feed rest of f1 + full f2
        buf.extend_from_slice(&f1[12..]);
        buf.extend_from_slice(&f2);

        let b1 = try_decode_btap_frame(&mut buf).unwrap().unwrap();
        assert_eq!(b1.slot, 100);
        assert_eq!(b1.parent_slot, 99);
        assert_eq!(b1.tx_count, 1);
        assert_eq!(b1.raw_txs, vec![tx1]);

        let b2 = try_decode_btap_frame(&mut buf).unwrap().unwrap();
        assert_eq!(b2.slot, 101);
        assert_eq!(b2.raw_txs, vec![tx2]);
        assert!(buf.is_empty());

        // Bad magic rejected
        let mut bad = BytesMut::from(&b"NOPE\x3d\x00\x00\x00"[..]);
        assert!(try_decode_btap_frame(&mut bad).is_err());
    }

    #[test]
    fn a_block_tells_with_which_accounts_it_has_called_the_programs_that_are_listed_by_address() {
        let dir = tempdir().unwrap();
        let db = Arc::new(StateDb::open(dir.path(), 64).unwrap());
        let fees = decode_pubkey("pfeeUxB6jkeY1Hxd7CsFCAjcbHA9rWtchMGdZ6VojVZ").unwrap();
        let [maker, split, other] = [[0x21; 32], [0x22; 32], [0x23; 32]];
        let block = BtapBlock {
            slot: 501,
            parent_slot: 500,
            block_time: 1_750_000_501,
            blockhash: [0xCC; 32],
            tx_count: 2,
            raw_txs: vec![
                build_simple_legacy_tx(0xA1, maker, split, fees, &[1]),
                build_simple_legacy_tx(0xA2, maker, other, [0x99; 32], &[1]),
            ],
        };
        process_block(&db, block, false, None).unwrap();
        assert_eq!(db.called_since_exact(&fees), [(maker, 501), (split, 501)]);
        assert_eq!(db.called_since_exact(&[0x99; 32]), []);
    }

    #[test]
    fn process_block_skips_votes_applies_chained_fast_path_and_hydrates_from_svm() {
        let dir = tempdir().unwrap();
        let db = Arc::new(StateDb::open(dir.path(), 64).unwrap());

        let alice = [0x01u8; 32];
        let bob = [0x02u8; 32];
        let charlie = [0x03u8; 32];
        let dex_prog = [0x99u8; 32];

        let mk_sol = |lamports: u64, slot: u64| StoredAccount {
            slot,
            lamports,
            owner: SYSTEM_PROGRAM_ID,
            executable: false,
            rent_epoch: 0,
            sure: true,
            stale: false,
            data: Vec::new(),
        };

        db.bulk_put_snapshot_batch(&[
            (alice, mk_sol(10_000_000, 500)),
            (bob, mk_sol(5_000_000, 500)),
            (charlie, mk_sol(3_000_000, 500)),
            (crate::solana::SYSVAR_RENT_ID, crate::solana::rent_sysvar(2_575)),
        ])
        .unwrap();
        db.set_snapshot_ready(500).unwrap();

        let mut xfer1 = Vec::new();
        xfer1.extend_from_slice(&2u32.to_le_bytes());
        xfer1.extend_from_slice(&1_000_000u64.to_le_bytes());

        let mut xfer2 = Vec::new();
        xfer2.extend_from_slice(&2u32.to_le_bytes());
        xfer2.extend_from_slice(&500_000u64.to_le_bytes());

        // Block 501 contains:
        // 0: vote tx (skipped from txs/addr_sigs, counted in tx_count)
        // 1: alice -> bob 1_000_000 lamports (fast-path!)
        // 2: bob -> alice 500_000 lamports (chained fast-path on same block!)
        // 3: charlie invokes exotic DEX program (marks charlie stale & queues hydration)
        let tx_vote = build_simple_legacy_tx(0xA0, [0xF1; 32], [0xF2; 32], VOTE_PROGRAM_ID, &[14, 0, 0, 0]);
        let tx_ab = build_simple_legacy_tx(0xA1, alice, bob, SYSTEM_PROGRAM_ID, &xfer1);
        let tx_ba = build_simple_legacy_tx(0xA2, bob, alice, SYSTEM_PROGRAM_ID, &xfer2);
        let tx_dex = build_simple_legacy_tx(0xA3, charlie, [0x04; 32], dex_prog, &[42, 43]);

        let block = BtapBlock {
            slot: 501,
            parent_slot: 500,
            block_time: 1_750_000_501,
            blockhash: [0xCC; 32],
            tx_count: 4,
            raw_txs: vec![tx_vote, tx_ab, tx_ba, tx_dex],
        };

        let report = process_block(&db, block, false, None).unwrap();
        assert_eq!(report.total_txs, 4);
        assert_eq!(report.stored_txs, 3); // vote skipped
        assert_eq!(report.fast_path_accounts, 2); // alice & bob updated live
        assert!(report.hot_stale_keys.contains(&charlie));

        // Block metadata keeps accurate tx_count=4 while storing only 3 non-vote txs.
        let blk = db.get_block(501).unwrap().unwrap();
        assert_eq!(blk.tx_count, 4);
        assert_eq!(blk.signatures.len(), 3);

        // Chained balances:
        // alice: 10_000_000 - 5_000 (fee) - 1_000_000 + 500_000 = 9_495_000
        // bob:    5_000_000 + 1_000_000 - 5_000 (fee) - 500_000 = 5_495_000
        assert_eq!(db.get_account(&alice).unwrap().unwrap().lamports, 9_495_000);
        assert_eq!(db.get_account(&bob).unwrap().unwrap().lamports, 5_495_000);
        assert!(!db.get_account(&alice).unwrap().unwrap().stale);
        assert!(db.get_account(&charlie).unwrap().unwrap().stale);

        // Now hydrate charlie from simulated local Blood SVM /market/rpc/accounts response.
        let svm_json = format!(
            r#"{{"slot":501,"accounts":[{{"slot":501,"known":true,"sure":true,"stale":false,"changedSlot":501,"account":{{"lamports":2750000,"owner":"{}","executable":false,"space":0,"dataBase64":""}}}}]}}"#,
            encode_pubkey(&SYSTEM_PROGRAM_ID)
        );
        let hydrated = apply_svm_accounts_response(&db, &[charlie], svm_json.as_bytes()).unwrap();
        assert_eq!(hydrated, 1);

        let charlie_after = db.get_account(&charlie).unwrap().unwrap();
        assert_eq!(charlie_after.lamports, 2_750_000);
        assert_eq!(charlie_after.slot, 501);
        assert!(charlie_after.sure);
        assert!(!charlie_after.stale);

        // Confirmed closed (null) account from Blood SVM updates lamports to 0 and clears stale.
        let close_json = r#"{"slot":502,"accounts":[{"slot":502,"known":true,"sure":true,"stale":false,"changedSlot":502,"account":null}]}"#;
        assert_eq!(
            apply_svm_accounts_response(&db, &[charlie], close_json.as_bytes()).unwrap(),
            1
        );
        let charlie_closed = db.get_account(&charlie).unwrap().unwrap();
        assert_eq!(charlie_closed.lamports, 0);
        assert!(!charlie_closed.stale);
    }

    #[test]
    fn process_block_records_dirty_slots_while_snapshot_active_and_reconciles() {
        let dir = tempdir().unwrap();
        let db = Arc::new(StateDb::open(dir.path(), 64).unwrap());

        let alice = [0x11u8; 32];
        let bob = [0x22u8; 32];
        let untouched = [0x33u8; 32];

        let mut xfer = Vec::new();
        xfer.extend_from_slice(&2u32.to_le_bytes());
        xfer.extend_from_slice(&100_000u64.to_le_bytes());
        let tx = build_simple_legacy_tx(0xB1, alice, bob, SYSTEM_PROGRAM_ID, &xfer);

        // Live block 605 arrives WHILE snapshot for slot 600 is still downloading/ingesting.
        let blk = BtapBlock {
            slot: 605,
            parent_slot: 604,
            block_time: 1_750_000_605,
            blockhash: [0xDD; 32],
            tx_count: 1,
            raw_txs: vec![tx],
        };
        process_block(&db, blk, true, None).unwrap();

        // Snapshot at slot 600 finishes loading accounts.
        let mk_sol = |lamports: u64| StoredAccount {
            slot: 600,
            lamports,
            owner: SYSTEM_PROGRAM_ID,
            executable: false,
            rent_epoch: 0,
            sure: true,
            stale: false,
            data: Vec::new(),
        };
        db.bulk_put_snapshot_batch(&[
            (alice, mk_sol(5_000_000)),
            (bob, mk_sol(2_000_000)),
            (untouched, mk_sol(9_000_000)),
        ])
        .unwrap();

        // Reconcile marks alice & bob stale (touched at 605 > 600), leaves untouched fresh!
        let reconciled = db.reconcile_dirty_since(600).unwrap();
        assert_eq!(reconciled, 2);
        assert!(db.get_account(&alice).unwrap().unwrap().stale);
        assert!(db.get_account(&bob).unwrap().unwrap().stale);
        assert!(!db.get_account(&untouched).unwrap().unwrap().stale);
    }

    #[test]
    fn process_block_publishes_live_block_tx_and_account_events_to_hub() {
        use crate::events::{AccountEncoding, LogsFilter, ProgramSubFilter};

        let dir = tempdir().unwrap();
        let db = Arc::new(StateDb::open(dir.path(), 64).unwrap());
        let hub = Arc::new(SubscriptionHub::new());

        let alice = [0x11u8; 32];
        let bob = [0x22u8; 32];
        let charlie = [0x33u8; 32];
        let dex_pool = [0x44u8; 32];
        let dex_prog = [0x99u8; 32];

        let mk_sol = |lamports: u64| StoredAccount {
            slot: 700,
            lamports,
            owner: SYSTEM_PROGRAM_ID,
            executable: false,
            rent_epoch: 0,
            sure: true,
            stale: false,
            data: Vec::new(),
        };
        let dex_pool_acct = StoredAccount {
            slot: 700,
            lamports: 2_500_000,
            owner: dex_prog,
            executable: false,
            rent_epoch: 0,
            sure: true,
            stale: false,
            data: vec![0xAA, 0xBB, 0xCC, 0xDD],
        };

        db.bulk_put_snapshot_batch(&[
            (alice, mk_sol(10_000_000)),
            (bob, mk_sol(5_000_000)),
            (charlie, mk_sol(3_000_000)),
            (dex_pool, dex_pool_acct),
        ])
        .unwrap();
        db.set_snapshot_ready(700).unwrap();

        // Register a client and subscribe across every stream category.
        let (client_id, mut rx) = hub.register_client().unwrap();
        let slot_sub = hub.subscribe_slot(client_id).unwrap();
        let block_sub = hub.subscribe_block(client_id, None).unwrap();
        let logs_alice_sub = hub
            .subscribe_logs(client_id, LogsFilter::Mentions(alice))
            .unwrap();
        let logs_votes_sub = hub
            .subscribe_logs(client_id, LogsFilter::AllWithVotes)
            .unwrap();
        let sig_ab = [0xA1u8; 64];
        let sig_sub = hub.subscribe_signature(client_id, sig_ab).unwrap();
        for key in [alice, charlie] {
            hub.subscribe_account(client_id, key, AccountEncoding::Base64)
                .unwrap();
        }
        let filter = ProgramSubFilter {
            form: AccountEncoding::Base64.into(),
            data_size: Some(4),
            memcmp: Vec::new(),
        };
        hub.subscribe_program(client_id, dex_prog, filter).unwrap();

        let mut xfer = Vec::new();
        xfer.extend_from_slice(&2u32.to_le_bytes());
        xfer.extend_from_slice(&1_000_000u64.to_le_bytes());

        let tx_vote = build_simple_legacy_tx(
            0xA0,
            [0xF1; 32],
            [0xF2; 32],
            VOTE_PROGRAM_ID,
            &[14, 0, 0, 0],
        );
        let tx_ab = build_simple_legacy_tx(0xA1, alice, bob, SYSTEM_PROGRAM_ID, &xfer);
        let tx_dex = build_simple_legacy_tx(0xA2, charlie, dex_pool, dex_prog, &[7, 8, 9]);

        let block = BtapBlock {
            slot: 701,
            parent_slot: 700,
            block_time: 1_750_000_701,
            blockhash: [0xEE; 32],
            tx_count: 3,
            raw_txs: vec![tx_vote, tx_ab, tx_dex],
        };

        let prepared = prepare_and_persist_block(&db, block, false, Some(&hub), None, None).unwrap();
        assert_eq!(prepared.report.slot, 701);
        assert_eq!(prepared.report.stored_txs, 2);

        let mut messages: Vec<serde_json::Value> = Vec::new();
        while let Ok(raw) = rx.try_recv() {
            messages.push(serde_json::from_str(&raw).unwrap());
        }

        // 1. slotNotification
        let slot_msg = messages
            .iter()
            .find(|m| m["method"] == "slotNotification" && m["params"]["subscription"] == slot_sub)
            .expect("missing slotNotification");
        assert_eq!(slot_msg["params"]["result"]["slot"], 701);
        assert_eq!(slot_msg["params"]["result"]["parent"], 700);

        // 2. blockNotification
        let block_msg = messages
            .iter()
            .find(|m| {
                m["method"] == "blockNotification" && m["params"]["subscription"] == block_sub
            })
            .expect("missing blockNotification");
        assert_eq!(block_msg["params"]["result"]["value"]["slot"], 701);
        assert_eq!(
            block_msg["params"]["result"]["value"]["block"]["blockhash"],
            encode_pubkey(&[0xEE; 32])
        );

        // 3 & 4. Unexecuted wire transactions NEVER emit fabricated logsNotification messages
        //        (real execution logs arrive exclusively from SVM execution via publish_spec_delta).
        let alice_log = messages.iter().find(|m| {
            m["method"] == "logsNotification" && m["params"]["subscription"] == logs_alice_sub
        });
        assert!(
            alice_log.is_none(),
            "unexecuted wire block must not emit fabricated alice logsNotification"
        );
        let all_votes_logs: Vec<_> = messages
            .iter()
            .filter(|m| {
                m["method"] == "logsNotification" && m["params"]["subscription"] == logs_votes_sub
            })
            .collect();
        assert!(
            all_votes_logs.is_empty(),
            "unexecuted wire block must not emit fabricated AllWithVotes logsNotification"
        );

        // 5. Unexecuted wire transactions MUST NOT fire unverified `err: null` signatureNotification
        //    (genuine verdicts fire via publish_spec_delta once Blood SVM executes the tx).
        let sig_msg = messages.iter().find(|m| {
            m["method"] == "signatureNotification" && m["params"]["subscription"] == sig_sub
        });
        assert!(
            sig_msg.is_none(),
            "unexecuted wire block must not emit unverified err:null signatureNotification"
        );

        // 6. The block does not say what it has written, so nobody hears a value. The engine is asked about
        //    what is watched: alice and charlie by address, dex_pool by its program, and not bob.
        let is_about_accounts = |m: &&serde_json::Value| {
            m["method"] == "accountNotification" || m["method"] == "programNotification"
        };
        assert_eq!(messages.iter().find(is_about_accounts), None);
        //    The voter and its account are new here, so they could belong to the program.
        let new = [[0xF1; 32], [0xF2; 32]];
        assert_eq!(HashSet::from_iter(prepared.watched), HashSet::from([alice, charlie, dex_pool, new[0], new[1]]));

        assert!(hub.stats().notifications_sent >= 2);
    }

    /// The engine answers with a value of its own slot. It can be behind the block, and it can be wrong as long
    /// as its bank hash is not checked.
    #[tokio::test]
    async fn the_engine_is_asked_until_it_has_the_block_and_believed_only_where_it_is_sure() {
        use axum::{extract::State, routing::post, Json, Router};
        use std::collections::VecDeque;

        type Answers = Arc<Mutex<VecDeque<(u64, bool)>>>;
        async fn answer(State(answers): State<Answers>, body: String) -> Json<serde_json::Value> {
            let (slot, checked) = answers.lock().unwrap().pop_front().unwrap();
            let accounts: Vec<serde_json::Value> = body
                .lines()
                .enumerate()
                .map(|(i, _)| {
                    let account = serde_json::json!({
                        "lamports": slot * 10 + i as u64,
                        "owner": encode_pubkey(&SYSTEM_PROGRAM_ID),
                        "executable": false,
                        "dataBase64": "",
                    });
                    // It is not sure of the second one.
                    serde_json::json!({ "slot": slot, "known": true, "sure": i != 1, "account": account })
                })
                .collect();
            Json(serde_json::json!({ "slot": slot, "bankHashVerified": checked, "accounts": accounts }))
        }

        let answers = Answers::default();
        let app = Router::new().route("/", post(answer)).with_state(Arc::clone(&answers));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/", listener.local_addr().unwrap());
        tokio::spawn(async move { axum::serve(listener, app).await });
        let (client, keys) = (reqwest::Client::new(), [[1u8; 32], [2; 32], [3; 32]]);
        let ask = |next: Vec<(u64, bool)>| {
            answers.lock().unwrap().extend(next);
            async {
                let (values, is_checked) = written_by(&client, &url, "", 701, &keys).await;
                let left = std::mem::take(&mut *answers.lock().unwrap()).len();
                let values: Vec<_> = values
                    .into_iter()
                    .map(|(key, slot, row)| (key[0], slot, row.unwrap().lamports))
                    .collect();
                (values, is_checked, left)
            }
        };

        assert_eq!(ask(vec![(702, true)]).await, (vec![(1, 702, 7_020), (3, 702, 7_022)], true, 0));
        let of_701 = vec![(1, 701, 7_010), (3, 701, 7_012)];
        assert_eq!(ask(vec![(700, true), (701, true)]).await, (of_701.clone(), true, 0));
        assert_eq!(ask(vec![(701, false)]).await, (of_701, false, 0));
        // It does not get any further.
        assert_eq!(ask(vec![(700, true); 5]).await, (vec![], false, 1));
    }

    fn build_tx_with_cu_price(
        sig_byte: u8,
        payer: [u8; 32],
        dest: [u8; 32],
        cu_price: u64,
    ) -> Vec<u8> {
        let mut xfer = Vec::new();
        xfer.extend_from_slice(&2u32.to_le_bytes());
        xfer.extend_from_slice(&100_000u64.to_le_bytes());

        let mut price_ix = Vec::with_capacity(10);
        price_ix.push(3u8); // SetComputeUnitPrice
        price_ix.extend_from_slice(&cu_price.to_le_bytes());
        price_ix.push(0); // Solana does not mind a byte behind the price

        let mut raw = Vec::new();
        raw.push(1); // 1 signature
        raw.extend_from_slice(&[sig_byte; 64]);
        raw.push(1); // num_required_signatures
        raw.push(0); // num_readonly_signed
        raw.push(2); // num_readonly_unsigned (System + ComputeBudget)
        raw.push(4); // 4 static keys
        raw.extend_from_slice(&payer);
        raw.extend_from_slice(&dest);
        raw.extend_from_slice(&SYSTEM_PROGRAM_ID);
        raw.extend_from_slice(&COMPUTE_BUDGET_PROGRAM_ID);
        raw.extend_from_slice(&[0xEEu8; 32]); // blockhash
        raw.push(2); // 2 instructions
        // ix 0: ComputeBudget::SetComputeUnitPrice
        raw.push(3); // ComputeBudget program index
        raw.push(0); // 0 accounts
        raw.push(price_ix.len() as u8);
        raw.extend_from_slice(&price_ix);
        // ix 1: System::Transfer
        raw.push(2); // System program index
        raw.push(2); // 2 accounts
        raw.push(0);
        raw.push(1);
        raw.push(xfer.len() as u8);
        raw.extend_from_slice(&xfer);
        raw
    }

    #[test]
    fn process_block_feeds_fee_oracle_even_with_zero_ws_subscribers() {
        let dir = tempdir().unwrap();
        let db = Arc::new(StateDb::open(dir.path(), 64).unwrap());
        let hub = Arc::new(SubscriptionHub::new());
        assert_eq!(hub.stats().subscriptions, 0);

        let alice = [0x11u8; 32];
        let bob = [0x22u8; 32];
        let charlie = [0x33u8; 32];

        let tx1 = build_tx_with_cu_price(0x01, alice, bob, 25_000);
        let tx2 = build_tx_with_cu_price(0x02, bob, charlie, 75_000);
        let tx3 = build_tx_with_cu_price(0x03, charlie, alice, 150_000);

        let block = BtapBlock {
            slot: 888,
            parent_slot: 887,
            block_time: 1_750_000_888,
            blockhash: [0xAB; 32],
            tx_count: 3,
            raw_txs: vec![tx1, tx2, tx3],
        };

        process_block(&db, block, false, Some(Arc::clone(&hub))).unwrap();

        let snap = hub.fee_oracle().snapshot(None).expect("global fee oracle populated");
        assert_eq!(snap.slot, 888);
        assert_eq!(snap.samples, 3);
        assert_eq!(snap.p25, 25_000);
        assert_eq!(snap.p50, 75_000);
        assert_eq!(snap.p99, 150_000);

        let alice_snap = hub.fee_oracle().snapshot(Some(&alice)).expect("per-account fee oracle");
        assert_eq!(alice_snap.samples, 2);
        assert_eq!(alice_snap.p50, 25_000);
        assert_eq!(alice_snap.p99, 150_000);
    }

    /// A transaction of the newest kind (v1): `payer` sends lamports to `dest`, and pays `tip` lamports for up to
    /// `units` compute units.
    fn build_v1_tx(sig_byte: u8, payer: [u8; 32], dest: [u8; 32], tip: u64, units: u32) -> Vec<u8> {
        let mut raw = vec![0x81, 1, 0, 1, 0b111, 0, 0, 0];
        raw.extend([0xEE; 32]);
        raw.extend([1, 3]);
        [payer, dest, SYSTEM_PROGRAM_ID].iter().for_each(|key| raw.extend(key));
        raw.extend(tip.to_le_bytes());
        raw.extend(units.to_le_bytes());
        raw.extend([2, 2, 12, 0, 0, 1]);
        raw.extend(2u32.to_le_bytes());
        raw.extend(100_000u64.to_le_bytes());
        raw.extend([sig_byte; 64]);
        raw
    }

    #[test]
    fn the_newest_kind_of_transaction_counts_for_the_fee_oracle() {
        let dir = tempdir().unwrap();
        let db = Arc::new(StateDb::open(dir.path(), 8).unwrap());
        let hub = Arc::new(SubscriptionHub::new());
        let (alice, bob) = ([0x11; 32], [0x22; 32]);
        let raw_txs = vec![
            build_v1_tx(1, alice, bob, 10_000, 200_000),
            build_tx_with_cu_price(2, bob, alice, 90_000),
            // More units than a transaction may use, and none at all.
            build_v1_tx(3, alice, bob, 1_400, 5_000_000),
            build_v1_tx(4, alice, bob, 5_000, 0),
        ];
        let block = BtapBlock {
            slot: 888,
            parent_slot: 887,
            block_time: 1_750_000_888,
            blockhash: [0xAB; 32],
            tx_count: raw_txs.len() as u32,
            raw_txs,
        };
        process_block(&db, block, false, Some(Arc::clone(&hub))).unwrap();
        let snap = hub.fee_oracle().snapshot(None).unwrap();
        assert_eq!((snap.samples, snap.p25, snap.p50, snap.p99), (3, 1_000, 50_000, 90_000));
        assert_eq!(hub.fee_oracle().lowest.for_accounts(&[]), [(888, 0)]);
    }

    #[test]
    fn btap_v2_decodes_early_slot_early_batch_and_block_frames_without_touching_db() {
        let mut early_slot_frame = Vec::new();
        early_slot_frame.extend_from_slice(BTAP_MAGIC);
        early_slot_frame.extend_from_slice(&(BTAP_EARLY_SLOT_PAYLOAD_LEN as u32).to_le_bytes());
        early_slot_frame.push(BTAP_TYPE_EARLY_SLOT);
        early_slot_frame.extend_from_slice(&950u64.to_le_bytes());
        early_slot_frame.extend_from_slice(&949u64.to_le_bytes());

        let alice = [0x11u8; 32];
        let bob = [0x22u8; 32];
        let tx = build_tx_with_cu_price(0x91, alice, bob, 42_000);

        let mut early_batch_payload = Vec::new();
        early_batch_payload.push(BTAP_TYPE_EARLY_BATCH);
        early_batch_payload.extend_from_slice(&950u64.to_le_bytes());
        early_batch_payload.extend_from_slice(&949u64.to_le_bytes());
        early_batch_payload.extend_from_slice(&7u32.to_le_bytes()); // set_idx
        early_batch_payload.extend_from_slice(&1u32.to_le_bytes()); // tx_count
        early_batch_payload.extend_from_slice(&(tx.len() as u32).to_le_bytes());
        early_batch_payload.extend_from_slice(&tx);

        let mut early_batch_frame = Vec::new();
        early_batch_frame.extend_from_slice(BTAP_MAGIC);
        early_batch_frame.extend_from_slice(&(early_batch_payload.len() as u32).to_le_bytes());
        early_batch_frame.extend_from_slice(&early_batch_payload);

        let block_frame = encode_btap_frame(950, 949, 1_750_000_950, [0x44; 32], &[tx.clone()]);

        let mut buf = BytesMut::new();
        buf.extend_from_slice(&early_slot_frame);
        buf.extend_from_slice(&early_batch_frame);
        buf.extend_from_slice(&block_frame);

        assert_eq!(
            try_decode_btap_v2_frame(&mut buf).unwrap(),
            Some(BtapFrame::EarlySlot {
                slot: 950,
                parent_slot: 949
            })
        );

        let batch = try_decode_btap_v2_frame(&mut buf).unwrap().unwrap();
        match batch {
            BtapFrame::EarlyBatch {
                slot,
                parent_slot,
                set_idx,
                raw_txs,
            } => {
                assert_eq!(slot, 950);
                assert_eq!(parent_slot, 949);
                assert_eq!(set_idx, 7);
                let events = parse_early_batch_events(raw_txs);
                assert_eq!(events.len(), 1);
                assert_eq!(events[0].signature, encode_signature(&[0x91u8; 64]));
                assert!(events[0].account_keys.contains(&alice));
                assert!(events[0].program_ids.contains(&SYSTEM_PROGRAM_ID));
                assert!(
                    events[0].logs.is_empty(),
                    "early batch must never fabricate logs from wire instruction bytes"
                );
            }
            other => panic!("expected EarlyBatch, got {other:?}"),
        }

        let blk = try_decode_btap_v2_frame(&mut buf).unwrap().unwrap();
        assert!(matches!(blk, BtapFrame::Block(BtapBlock { slot: 950, .. })));
        assert!(buf.is_empty());

        // Verify isolated tap-parse pool uses dedicated 2 threads.
        assert_eq!(tap_parse_pool().current_num_threads(), 2);
    }

    #[test]
    fn early_batch_resolves_v0_alt_keys_and_prewarms_hot_account_cache() {
        use crate::types::ALT_PROGRAM_ID;

        let dir = tempdir().unwrap();
        let db = Arc::new(StateDb::open(dir.path(), 64).unwrap());

        let payer = [0x11u8; 32];
        let alt_key = [0x77u8; 32];
        let pool_writable = [0x88u8; 32];
        let mint_readonly = [0x99u8; 32];
        let dex_prog = [0xAAu8; 32];

        // Build a valid Address Lookup Table account (56-byte header + 2 * 32-byte addresses).
        let mut alt_data = vec![0u8; 56 + 64];
        alt_data[56..88].copy_from_slice(&pool_writable);
        alt_data[88..120].copy_from_slice(&mint_readonly);

        db.bulk_put_snapshot_batch(&[
            (
                alt_key,
                StoredAccount {
                    slot: 900,
                    lamports: 1_500_000,
                    owner: ALT_PROGRAM_ID,
                    executable: false,
                    rent_epoch: 0,
                    sure: true,
                    stale: false,
                    data: alt_data,
                },
            ),
            (
                pool_writable,
                StoredAccount {
                    slot: 900,
                    lamports: 2_500_000,
                    owner: dex_prog,
                    executable: false,
                    rent_epoch: 0,
                    sure: true,
                    stale: false,
                    data: vec![1, 2, 3, 4],
                },
            ),
            (
                payer,
                StoredAccount {
                    slot: 900,
                    lamports: 9_000_000,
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
        db.set_snapshot_ready(900).unwrap();

        // Confirm payer and pool_writable are COLD in HotAccountCache before EARLY_BATCH pre-warm.
        assert!(db.get_account_hot_arc(&payer).is_none());
        assert!(db.get_account_hot_arc(&pool_writable).is_none());

        // Construct a versioned v0 transaction invoking dex_prog using ALT index 0 (writable) and index 1 (readonly).
        let mut v0_tx = Vec::new();
        v0_tx.push(1); // 1 signature
        v0_tx.extend_from_slice(&[0x5Bu8; 64]);
        v0_tx.push(0x80); // v0 prefix
        v0_tx.push(1); // num_required_signatures
        v0_tx.push(0); // num_readonly_signed
        v0_tx.push(1); // num_readonly_unsigned (dex_prog)
        v0_tx.push(2); // 2 static keys: payer, dex_prog
        v0_tx.extend_from_slice(&payer);
        v0_tx.extend_from_slice(&dex_prog);
        v0_tx.extend_from_slice(&[0xEEu8; 32]); // recent blockhash
        v0_tx.push(1); // 1 instruction
        v0_tx.push(1); // program_id_index = dex_prog
        v0_tx.push(3); // 3 accounts: payer (0), pool_writable (2), mint_readonly (3)
        v0_tx.push(0);
        v0_tx.push(2);
        v0_tx.push(3);
        v0_tx.push(2); // ix data len
        v0_tx.extend_from_slice(&[0xDE, 0xAD]);
        v0_tx.push(1); // 1 address table lookup
        v0_tx.extend_from_slice(&alt_key);
        v0_tx.push(1); // 1 writable index
        v0_tx.push(0); // idx 0 -> pool_writable
        v0_tx.push(1); // 1 readonly index
        v0_tx.push(1); // idx 1 -> mint_readonly

        let (events, writable_keys) = parse_early_batch_with_db(vec![v0_tx], db.as_ref(), true, true);
        assert_eq!(events.len(), 1);
        assert!(events[0].account_keys.contains(&payer));
        assert!(events[0].account_keys.contains(&dex_prog));
        assert!(
            events[0].account_keys.contains(&pool_writable),
            "v0 EARLY_BATCH must include ALT-resolved writable pool key"
        );
        assert!(
            events[0].account_keys.contains(&mint_readonly),
            "v0 EARLY_BATCH must include ALT-resolved readonly mint key"
        );
        assert!(writable_keys.contains(&payer));
        assert!(writable_keys.contains(&pool_writable));
        assert!(!writable_keys.contains(&mint_readonly));

        // Mid-slot HotAccountCache pre-warm loads cold writable accounts into RAM before block completion!
        let warmed = prewarm_hot_accounts_batch(db.as_ref(), &writable_keys);
        assert_eq!(warmed, 2);
        assert!(db.get_account_hot_arc(&payer).is_some());
        assert!(db.get_account_hot_arc(&pool_writable).is_some());

        // Second pre-warm call skips already-hot accounts (0 cold misses).
        assert_eq!(prewarm_hot_accounts_batch(db.as_ref(), &writable_keys), 0);
    }

    #[tokio::test]
    async fn ordered_block_committer_preserves_strict_slot_order_without_blocking_early_batch() {
        use crate::events::{Commitment, GrpcStreamEvent};

        let dir = tempdir().unwrap();
        let db = Arc::new(StateDb::open(dir.path(), 64).unwrap());
        let hub = Arc::new(SubscriptionHub::new());

        let alice = [0x21u8; 32];
        let bob = [0x22u8; 32];
        let mk_sol = |lamports: u64| StoredAccount {
            slot: 1_000,
            lamports,
            owner: SYSTEM_PROGRAM_ID,
            executable: false,
            rent_epoch: 0,
            sure: true,
            stale: false,
            data: Vec::new(),
        };
        let rent = (crate::solana::SYSVAR_RENT_ID, crate::solana::rent_sysvar(2_575));
        db.bulk_put_snapshot_batch(&[(alice, mk_sol(10_000_000)), (bob, mk_sol(5_000_000)), rent])
            .unwrap();
        db.set_snapshot_ready(1_000).unwrap();

        let (client_id, mut ws_rx) = hub.register_client().unwrap();
        let _processed_slot_sub = hub
            .subscribe_slot_with_commitment(client_id, Commitment::Processed)
            .unwrap();
        let mut grpc_rx = hub.subscribe_grpc();

        let (block_tx, missed_tx, committer_handle) =
            spawn_ordered_block_committer(committer_deps(Arc::clone(&db), Arc::clone(&hub)));

        let make_xfer = |sig: u8, from: [u8; 32], to: [u8; 32], lamports: u64| {
            let mut ix = Vec::with_capacity(12);
            ix.extend_from_slice(&2u32.to_le_bytes());
            ix.extend_from_slice(&lamports.to_le_bytes());
            build_simple_legacy_tx(sig, from, to, SYSTEM_PROGRAM_ID, &ix)
        };

        // 3 sequential blocks with chained transfers depending on strict slot order 1001 -> 1002 -> 1003.
        let b1 = BtapBlock {
            slot: 1_001,
            parent_slot: 1_000,
            block_time: 1_750_001_001,
            blockhash: [0x11; 32],
            tx_count: 1,
            raw_txs: vec![make_xfer(0xC1, alice, bob, 1_000_000)],
        };
        let b2 = BtapBlock {
            slot: 1_002,
            parent_slot: 1_001,
            block_time: 1_750_001_002,
            blockhash: [0x12; 32],
            tx_count: 1,
            raw_txs: vec![make_xfer(0xC2, bob, alice, 250_000)],
        };
        let b3 = BtapBlock {
            slot: 1_003,
            parent_slot: 1_002,
            block_time: 1_750_001_003,
            blockhash: [0x13; 32],
            tx_count: 1,
            raw_txs: vec![make_xfer(0xC3, alice, bob, 500_000)],
        };

        // Enqueue all 3 blocks immediately via the bounded channel without blocking the caller,
        // and simultaneously publish EARLY_SLOT + EARLY_BATCH for slot 1004 before commits finish.
        block_tx.send(b1).await.unwrap();
        block_tx.send(b2).await.unwrap();
        block_tx.send(b3).await.unwrap();

        let early_tx = make_xfer(0xC4, alice, bob, 100_000);
        let (early_events, _) = parse_early_batch_with_db(vec![early_tx], db.as_ref(), true, false);
        assert_eq!(early_events.len(), 1);
        assert!(
            early_events[0].logs.is_empty(),
            "early shred batch must not emit synthetic logs"
        );
        hub.publish_early_slot(1_004, 1_003);
        hub.publish_early_batch(1_004, &early_events);

        // Processed EARLY_SLOT WS notification and EARLY_SLOT gRPC event for slot 1004 arrive immediately!
        let mut saw_early_slot = false;
        for _ in 0..8 {
            let raw = tokio::time::timeout(crate::patience::LONG, ws_rx.recv())
                .await
                .expect("EARLY_SLOT notification should arrive immediately")
                .expect("ws msg");
            let j: serde_json::Value = serde_json::from_str(&raw).unwrap();
            if j["method"] == "slotNotification" && j["params"]["result"]["slot"] == 1_004u64 {
                saw_early_slot = true;
                break;
            }
        }
        assert!(saw_early_slot, "expected immediate EARLY_SLOT notification for slot 1004");

        let mut saw_early_slot_grpc = false;
        for _ in 0..8 {
            let ev = tokio::time::timeout(crate::patience::LONG, grpc_rx.recv())
                .await
                .expect("EARLY_SLOT gRPC event should arrive immediately")
                .expect("grpc msg");
            if let GrpcStreamEvent::EarlySlot { slot, parent } = ev.as_ref() {
                if *slot == 1_004 && *parent == 1_003 {
                    saw_early_slot_grpc = true;
                    break;
                }
            }
        }
        assert!(saw_early_slot_grpc, "expected immediate EARLY_SLOT gRPC event for slot 1004");

        // Drop sender and await committer drain to verify strict sequential commits.
        drop((block_tx, missed_tx));
        committer_handle.await.unwrap();

        assert_eq!(db.indexed_slot(), 1_003);
        // Exact chained balances across 1001 -> 1002 -> 1003:
        // alice: 10_000_000 - 5_000 - 1_000_000 + 250_000 - 5_000 - 500_000 = 8_740_000
        // bob:    5_000_000 + 1_000_000 - 5_000 - 250_000 + 500_000         = 6_245_000
        let alice_acct = db.get_account(&alice).unwrap().unwrap();
        let bob_acct = db.get_account(&bob).unwrap().unwrap();
        assert_eq!(alice_acct.slot, 1_003);
        assert_eq!(alice_acct.lamports, 8_740_000);
        assert!(!alice_acct.stale);
        assert_eq!(bob_acct.slot, 1_003);
        assert_eq!(bob_acct.lamports, 6_245_000);
        assert!(!bob_acct.stale);
    }

    #[test]
    fn btap_v3_decodes_early_entries_and_slot_abort_frames() {
        let entries_payload = vec![0xDE, 0xAD, 0xBE, 0xEF, 0x01, 0x02, 0x03];
        let mut ee_payload = Vec::new();
        ee_payload.push(BTAP_TYPE_EARLY_ENTRIES);
        ee_payload.extend_from_slice(&487_800_123u64.to_le_bytes());
        ee_payload.extend_from_slice(&487_800_122u64.to_le_bytes());
        ee_payload.extend_from_slice(&2u32.to_le_bytes());
        ee_payload.extend_from_slice(&4u32.to_le_bytes());
        ee_payload.push(
            EARLY_ENTRIES_FLAG_FEC_RECOVERED
                | EARLY_ENTRIES_FLAG_CONTIGUOUS
                | EARLY_ENTRIES_FLAG_ENDS_BLOCK,
        );
        ee_payload.extend_from_slice(&1_000_000_000u64.to_le_bytes());
        ee_payload.extend_from_slice(&1_001_500_000u64.to_le_bytes());
        ee_payload.extend_from_slice(&(entries_payload.len() as u32).to_le_bytes());
        ee_payload.extend_from_slice(&entries_payload);

        let mut abort_payload = Vec::new();
        abort_payload.push(BTAP_TYPE_SLOT_ABORT);
        abort_payload.extend_from_slice(&487_800_124u64.to_le_bytes());
        abort_payload.extend_from_slice(&487_800_123u64.to_le_bytes());
        abort_payload.push(3u8);

        let mut buf = BytesMut::new();
        buf.extend_from_slice(BTAP_MAGIC);
        buf.extend_from_slice(&(ee_payload.len() as u32).to_le_bytes());
        buf.extend_from_slice(&ee_payload);
        buf.extend_from_slice(BTAP_MAGIC);
        buf.extend_from_slice(&(abort_payload.len() as u32).to_le_bytes());
        buf.extend_from_slice(&abort_payload);

        let f1 = try_decode_btap_v2_frame(&mut buf).unwrap().unwrap();
        assert_eq!(
            f1,
            BtapFrame::EarlyEntries {
                slot: 487_800_123,
                parent_slot: 487_800_122,
                from_set: 2,
                to_set: 4,
                flags: 0b111,
                first_shred_ns: 1_000_000_000,
                fec_done_ns: 1_001_500_000,
                entries_bytes: entries_payload,
            }
        );

        let f2 = try_decode_btap_v2_frame(&mut buf).unwrap().unwrap();
        assert_eq!(
            f2,
            BtapFrame::SlotAbort {
                slot: 487_800_124,
                parent_slot: 487_800_123,
                reason: 3,
            }
        );
        assert!(buf.is_empty());

        // Truncated entries_bytes must return an error.
        let mut bad = BytesMut::new();
        bad.extend_from_slice(BTAP_MAGIC);
        let mut trunc = ee_payload.clone();
        trunc.pop();
        bad.extend_from_slice(&(trunc.len() as u32).to_le_bytes());
        bad.extend_from_slice(&trunc);
        assert!(try_decode_btap_v2_frame(&mut bad).is_err());
    }

    #[test]
    fn btap_v3_decodes_block_proof_type_6_and_persists_into_cf_proofs() {
        let dir = tempdir().unwrap();
        let db = Arc::new(StateDb::open(dir.path(), 32).unwrap());

        let leader = [0x21u8; 32];
        let block_id = [0x32u8; 32];
        let bank_hash = [0x43u8; 32];
        let last_blockhash = [0x54u8; 32];
        let fec0_root = [0x65u8; 32];
        let fec0_seal = [0x76u8; 64];
        let fec1_root = [0x87u8; 32];
        let fec1_seal = [0x98u8; 64];

        let mut payload = Vec::new();
        payload.push(BTAP_TYPE_BLOCK_PROOF);
        payload.extend_from_slice(&500_001u64.to_le_bytes());
        payload.extend_from_slice(&500_000u64.to_le_bytes());
        payload.extend_from_slice(&1_760_000_500_123u64.to_le_bytes());
        payload.extend_from_slice(&412u64.to_le_bytes());
        payload.extend_from_slice(&leader);
        payload.extend_from_slice(&block_id);
        payload.extend_from_slice(&bank_hash);
        payload.extend_from_slice(&last_blockhash);
        payload.extend_from_slice(&2u32.to_le_bytes());
        payload.extend_from_slice(&fec0_root);
        payload.extend_from_slice(&fec0_seal);
        payload.extend_from_slice(&fec1_root);
        payload.extend_from_slice(&fec1_seal);

        let mut buf = BytesMut::new();
        buf.extend_from_slice(BTAP_MAGIC);
        buf.extend_from_slice(&(payload.len() as u32).to_le_bytes());
        buf.extend_from_slice(&payload);

        let decoded = try_decode_btap_v2_frame(&mut buf).unwrap().unwrap();
        match decoded {
            BtapFrame::BlockProof(proof) => {
                assert_eq!(proof.slot, 500_001);
                assert_eq!(proof.parent_slot, 500_000);
                assert_eq!(proof.made_ms, 1_760_000_500_123);
                assert_eq!(proof.sig_count, 412);
                assert_eq!(proof.leader, leader);
                assert_eq!(proof.block_id, block_id);
                assert_eq!(proof.bank_hash, bank_hash);
                assert_eq!(proof.last_blockhash, last_blockhash);
                assert_eq!(proof.fec_sets.len(), 2);
                assert_eq!(proof.fec_sets[0].fec_root, fec0_root);
                assert_eq!(proof.fec_sets[0].fec_seal, fec0_seal);
                assert_eq!(proof.fec_sets[1].fec_root, fec1_root);
                assert_eq!(proof.fec_sets[1].fec_seal, fec1_seal);

                db.put_block_proof(&proof).unwrap();
                let loaded = db.get_block_proof(500_001).unwrap().unwrap();
                assert_eq!(loaded, proof);
            }
            other => panic!("expected BlockProof, got {other:?}"),
        }
        assert!(buf.is_empty());

        // Truncated FEC records must fail cleanly.
        let mut trunc = payload;
        trunc.pop();
        let mut bad = BytesMut::new();
        bad.extend_from_slice(BTAP_MAGIC);
        bad.extend_from_slice(&(trunc.len() as u32).to_le_bytes());
        bad.extend_from_slice(&trunc);
        assert!(try_decode_btap_v2_frame(&mut bad).is_err());
    }

    #[test]
    fn process_block_with_zk_observes_light_protocol_transactions() {
        use crate::zk::{CANONICAL_V2_STATE_TREE_1, LIGHT_SYSTEM_PROGRAM_ID};

        let dir = tempdir().unwrap();
        let db = Arc::new(StateDb::open(dir.path(), 32).unwrap());
        let zk = Arc::new(ZkWatcher::new());

        let payer = [0x11u8; 32];
        let light_tx = build_simple_legacy_tx(
            0xE1,
            payer,
            CANONICAL_V2_STATE_TREE_1,
            LIGHT_SYSTEM_PROGRAM_ID,
            b"compress",
        );
        let block = BtapBlock {
            slot: 600_001,
            parent_slot: 600_000,
            block_time: 1_760_000_601,
            blockhash: [0xAB; 32],
            tx_count: 1,
            raw_txs: vec![light_tx],
        };

        process_block_with_zk(&db, block, false, None, Some(Arc::clone(&zk))).unwrap();
        let status = zk.status_json(&db);
        assert_eq!(status["seen"]["transactions"], 1u64);
        assert_eq!(status["seen"]["newestSlot"], 600_001u64);
    }

    #[test]
    fn process_block_marks_unverified_indexes_v0_alt_mints_and_marks_post_snapshot_wallets_stale() {
        use crate::types::ALT_PROGRAM_ID;

        let dir = tempdir().unwrap();
        let db = Arc::new(StateDb::open(dir.path(), 64).unwrap());

        let payer = [0x11u8; 32];
        let existing_sender = [0x12u8; 32];
        let brand_new_wallet = [0x13u8; 32]; // ABSENT from snapshot!
        let static_ro_pool = [0x14u8; 32];
        let dex_prog = [0x15u8; 32];
        let alt_present = [0x71u8; 32];
        let alt_missing = [0x72u8; 32]; // Missing post-snapshot ALT
        let alt_writable_vault = [0x81u8; 32];
        let blood_mint = [0x82u8; 32]; // Readonly mint inside v0 ALT!

        // Build valid ALT account containing [alt_writable_vault, blood_mint].
        let mut alt_data = vec![0u8; 56 + 64];
        alt_data[56..88].copy_from_slice(&alt_writable_vault);
        alt_data[88..120].copy_from_slice(&blood_mint);

        let mk_sol = |lamports: u64| StoredAccount {
            slot: 1_000,
            lamports,
            owner: SYSTEM_PROGRAM_ID,
            executable: false,
            rent_epoch: 0,
            sure: true,
            stale: false,
            data: Vec::new(),
        };

        db.bulk_put_snapshot_batch(&[
            (payer, mk_sol(50_000_000)),
            (existing_sender, mk_sol(20_000_000)),
            (alt_writable_vault, mk_sol(99_000_000)),
            (
                alt_present,
                StoredAccount {
                    slot: 1_000,
                    lamports: 1_500_000,
                    owner: ALT_PROGRAM_ID,
                    executable: false,
                    rent_epoch: 0,
                    sure: true,
                    stale: false,
                    data: alt_data,
                },
            ),
        ])
        .unwrap();
        db.set_snapshot_ready(1_000).unwrap();

        // Tx 0: v0 DEX swap using BOTH `alt_present` (vault writable + blood_mint readonly) AND
        // `alt_missing` (simulating partial ALT resolution where solana.rs drops alt_readonly).
        let swap_sig = [0xD1u8; 64];
        let mut v0_swap = Vec::new();
        v0_swap.push(1); // 1 signature
        v0_swap.extend_from_slice(&swap_sig);
        v0_swap.push(0x80); // v0 prefix
        v0_swap.push(1); // num_required_signatures
        v0_swap.push(0); // num_readonly_signed
        v0_swap.push(2); // num_readonly_unsigned (static_ro_pool, dex_prog)
        v0_swap.push(3); // 3 static keys
        v0_swap.extend_from_slice(&payer);
        v0_swap.extend_from_slice(&static_ro_pool);
        v0_swap.extend_from_slice(&dex_prog);
        v0_swap.extend_from_slice(&[0xAAu8; 32]); // recent blockhash
        v0_swap.push(1); // 1 instruction
        v0_swap.push(2); // program_id_index = dex_prog
        v0_swap.push(4); // 4 accounts
        v0_swap.push(0);
        v0_swap.push(1);
        v0_swap.push(3);
        v0_swap.push(4);
        v0_swap.push(2); // ix data len
        v0_swap.extend_from_slice(&[0xCA, 0xFE]);
        v0_swap.push(2); // 2 address table lookups
        // Lookup 0: alt_present -> writable=[0: alt_writable_vault], readonly=[1: blood_mint]
        v0_swap.extend_from_slice(&alt_present);
        v0_swap.push(1);
        v0_swap.push(0);
        v0_swap.push(1);
        v0_swap.push(1);
        // Lookup 1: alt_missing -> writable=[], readonly=[0]
        v0_swap.extend_from_slice(&alt_missing);
        v0_swap.push(0);
        v0_swap.push(1);
        v0_swap.push(0);

        // Tx 1: Legacy SOL transfer funding a brand-new post-snapshot wallet (`brand_new_wallet`).
        let mut xfer = Vec::new();
        xfer.extend_from_slice(&2u32.to_le_bytes());
        xfer.extend_from_slice(&2_000_000u64.to_le_bytes());
        let fund_new_sig = [0xD2u8; 64];
        let tx_fund_new = build_simple_legacy_tx(
            0xD2,
            existing_sender,
            brand_new_wallet,
            SYSTEM_PROGRAM_ID,
            &xfer,
        );

        let block = BtapBlock {
            slot: 1_001,
            parent_slot: 1_000,
            block_time: 1_760_001_001,
            blockhash: [0xBC; 32],
            tx_count: 2,
            raw_txs: vec![v0_swap, tx_fund_new],
        };

        let report = process_block(&db, block, false, None).unwrap();
        assert_eq!(report.stored_txs, 2);

        // 1. Unexecuted block txs MUST be stored with `exec_verified = false`.
        let stored_swap = db.get_tx(&swap_sig).unwrap().unwrap();
        assert!(!stored_swap.exec_verified);
        let stored_fund = db.get_tx(&fund_new_sig).unwrap().unwrap();
        assert!(!stored_fund.exec_verified);

        // 2. ALL static + ALT-resolved keys (including readonly `$BLOOD` mint, static readonly pool,
        //    ALT writable vault, signer, and program) MUST be indexed in `CF_ADDR_SIGS`!
        for addr in [
            payer,
            static_ro_pool,
            dex_prog,
            alt_writable_vault,
            blood_mint,
        ] {
            let sigs = db.get_signatures_for_address(&addr, 10, None, None).unwrap();
            assert_eq!(
                sigs.len(),
                1,
                "expected swap signature indexed for {:?}",
                encode_pubkey(&addr)
            );
            assert_eq!(sigs[0].signature, swap_sig);
        }

        // Missing ALT table is queued in `hot_stale_keys` for background Blood SVM hydration.
        assert!(report.hot_stale_keys.contains(&alt_missing));

        // 3. Brand-new post-snapshot wallet MUST have a `stale = true, sure = false` marker row
        //    so `rpc.rs` never falsely returns `0 SOL`, and existing writable accounts keep lamports
        //    with `stale = true, sure = false`!
        let new_wallet_acct = db
            .get_account(&brand_new_wallet)
            .unwrap()
            .expect("brand-new post-snapshot wallet must get a stale marker row");
        assert!(new_wallet_acct.stale);
        assert!(!new_wallet_acct.sure);
        assert_eq!(new_wallet_acct.slot, 1_001);

        let vault_acct = db.get_account(&alt_writable_vault).unwrap().unwrap();
        assert!(vault_acct.stale);
        assert!(!vault_acct.sure);
        assert_eq!(vault_acct.slot, 1_001);
        assert_eq!(vault_acct.lamports, 99_000_000);

        let payer_acct = db.get_account(&payer).unwrap().unwrap();
        assert!(payer_acct.stale);
        assert!(!payer_acct.sure);
        assert_eq!(payer_acct.lamports, 50_000_000);
    }

    #[test]
    fn tdd_4b_unexecuted_block_and_early_batch_emit_zero_fabricated_logs() {
        use crate::events::LogsFilter;

        let dir = tempdir().unwrap();
        let db = Arc::new(StateDb::open(dir.path(), 64).unwrap());
        let hub = Arc::new(SubscriptionHub::new());

        let alice = [0x41u8; 32];
        let bob = [0x42u8; 32];
        let mut xfer = Vec::new();
        xfer.extend_from_slice(&2u32.to_le_bytes());
        xfer.extend_from_slice(&1_000_000u64.to_le_bytes());
        let tx = build_simple_legacy_tx(0xE7, alice, bob, SYSTEM_PROGRAM_ID, &xfer);

        // Early batch must NEVER fabricate logs from wire instruction bytes.
        let early_events = parse_early_batch_events(vec![tx.clone()]);
        assert_eq!(early_events.len(), 1);
        assert!(
            early_events[0].logs.is_empty(),
            "parse_early_batch_events must not fabricate logs"
        );
        let (early_db_events, _) =
            parse_early_batch_with_db(vec![tx.clone()], db.as_ref(), true, false);
        assert_eq!(early_db_events.len(), 1);
        assert!(
            early_db_events[0].logs.is_empty(),
            "parse_early_batch_with_db must not fabricate logs"
        );

        let (cid, mut rx) = hub.register_client().unwrap();
        let _sub_all = hub.subscribe_logs(cid, LogsFilter::AllWithVotes).unwrap();
        let _sub_alice = hub.subscribe_logs(cid, LogsFilter::Mentions(alice)).unwrap();

        let blk = BtapBlock {
            slot: 2_001,
            parent_slot: 2_000,
            block_time: 1_760_002_001,
            blockhash: [0x12; 32],
            tx_count: 1,
            raw_txs: vec![tx],
        };
        process_block(&db, blk, false, Some(Arc::clone(&hub))).unwrap();

        let mut logs_msgs = Vec::new();
        while let Ok(raw) = rx.try_recv() {
            let v: serde_json::Value = serde_json::from_str(&raw).unwrap();
            if v["method"] == "logsNotification" {
                logs_msgs.push(v);
            }
        }
        assert!(
            logs_msgs.is_empty(),
            "unexecuted wire block must NEVER emit fabricated logsNotification, got: {logs_msgs:?}"
        );
    }

    #[test]
    fn tdd_4f_post_snapshot_and_extended_alt_hydration_backfills_missing_addr_sigs() {
        use crate::types::ALT_PROGRAM_ID;

        let dir = tempdir().unwrap();
        let db = Arc::new(StateDb::open(dir.path(), 64).unwrap());

        let payer = [0x31u8; 32];
        let dex_prog = [0x32u8; 32];
        let target_mint = [0x33u8; 32];
        let new_alt = [0x71u8; 32]; // absent when block arrives!
        let ext_alt = [0x72u8; 32]; // only 1 entry when block arrives, extended to 2 later!
        let existing_entry = [0x81u8; 32];

        let mut old_ext_alt_data = vec![0u8; 56 + 32];
        old_ext_alt_data[56..88].copy_from_slice(&existing_entry);

        db.bulk_put_snapshot_batch(&[(
            ext_alt,
            StoredAccount {
                slot: 3_000,
                lamports: 1_500_000,
                owner: ALT_PROGRAM_ID,
                executable: false,
                rent_epoch: 0,
                sure: true,
                stale: false,
                data: old_ext_alt_data,
            },
        )])
        .unwrap();
        db.set_snapshot_ready(3_000).unwrap();

        let mk_v0 = |sig_byte: u8, alt_pk: [u8; 32], ro_idx: u8| {
            let mut raw = Vec::new();
            raw.push(1);
            raw.extend_from_slice(&[sig_byte; 64]);
            raw.push(0x80);
            raw.push(1);
            raw.push(0);
            raw.push(1);
            raw.push(2);
            raw.extend_from_slice(&payer);
            raw.extend_from_slice(&dex_prog);
            raw.extend_from_slice(&[0xEE; 32]);
            raw.push(1);
            raw.push(1);
            raw.push(2);
            raw.push(0);
            raw.push(2);
            raw.push(1);
            raw.push(0xAA);
            raw.push(1);
            raw.extend_from_slice(&alt_pk);
            raw.push(0);
            raw.push(1);
            raw.push(ro_idx);
            raw
        };

        let tx_new_alt = mk_v0(0xA1, new_alt, 0);
        let tx_ext_alt = mk_v0(0xA2, ext_alt, 1);

        let blk = BtapBlock {
            slot: 3_001,
            parent_slot: 3_000,
            block_time: 1_760_003_001,
            blockhash: [0x55; 32],
            tx_count: 2,
            raw_txs: vec![tx_new_alt, tx_ext_alt],
        };
        process_block(&db, blk, false, None).unwrap();

        // Both txs are in CF_TXS and indexed for static key `payer`.
        assert_eq!(
            db.get_signatures_for_address(&payer, 10, None, None)
                .unwrap()
                .len(),
            2
        );

        // Now Blood SVM hydrates `new_alt` (with target_mint at index 0) and `ext_alt` (extended with target_mint at index 1).
        let mut new_alt_data = vec![0u8; 56 + 32];
        new_alt_data[56..88].copy_from_slice(&target_mint);
        let mut full_ext_alt_data = vec![0u8; 56 + 64];
        full_ext_alt_data[56..88].copy_from_slice(&existing_entry);
        full_ext_alt_data[88..120].copy_from_slice(&target_mint);

        let svm_json = format!(
            r#"{{"slot":3001,"accounts":[{{"slot":3001,"known":true,"sure":true,"stale":false,"changedSlot":3001,"account":{{"lamports":1500000,"owner":"{}","executable":false,"dataBase64":"{}"}}}},{{"slot":3001,"known":true,"sure":true,"stale":false,"changedSlot":3001,"account":{{"lamports":1500000,"owner":"{}","executable":false,"dataBase64":"{}"}}}}]}}"#,
            encode_pubkey(&ALT_PROGRAM_ID),
            base64::engine::general_purpose::STANDARD.encode(&new_alt_data),
            encode_pubkey(&ALT_PROGRAM_ID),
            base64::engine::general_purpose::STANDARD.encode(&full_ext_alt_data),
        );
        apply_svm_accounts_response(&db, &[new_alt, ext_alt], svm_json.as_bytes()).unwrap();

        // After ALT hydration, BOTH previously-unresolved txs MUST appear for `target_mint`!
        let sigs = db
            .get_signatures_for_address(&target_mint, 10, None, None)
            .unwrap();
        assert_eq!(
            sigs.len(),
            2,
            "missing transactions whose v0 ALTs hydrated after block arrival"
        );
    }

    #[test]
    fn tdd_4g_tap_block_never_marks_cpi_executable_programs_wsol_or_readonly_usdc_stale() {
        use crate::solana::BPF_LOADER_UPGRADEABLE;
        use crate::types::{decode_base58_32, WRAPPED_SOL_MINT};

        let dir = tempdir().unwrap();
        let db = Arc::new(StateDb::open(dir.path(), 64).unwrap());

        let payer = [0x11u8; 32];
        let user_ata = [0x12u8; 32];
        let router_prog = [0x91u8; 32];
        let pump_fun_prog = decode_base58_32("6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P");
        let pump_programdata = [0x92u8; 32];
        let usdc_mint = decode_base58_32("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v");
        let bpf_loader_2 = decode_base58_32("BPFLoader2111111111111111111111111111111111");

        let mut mint_data = vec![0u8; 82];
        mint_data[44] = 6;
        mint_data[45] = 1;

        db.bulk_put_snapshot_batch(&[
            (
                payer,
                StoredAccount {
                    slot: 4_000,
                    lamports: 10_000_000,
                    owner: SYSTEM_PROGRAM_ID,
                    executable: false,
                    rent_epoch: 0,
                    sure: true,
                    stale: false,
                    data: Vec::new(),
                },
            ),
            (
                user_ata,
                StoredAccount {
                    slot: 4_000,
                    lamports: 2_039_280,
                    owner: SPL_TOKEN_PROGRAM_ID,
                    executable: false,
                    rent_epoch: 0,
                    sure: true,
                    stale: false,
                    data: vec![1u8; 165],
                },
            ),
            (
                SPL_TOKEN_PROGRAM_ID,
                StoredAccount {
                    slot: 4_000,
                    lamports: 1_141_440,
                    owner: bpf_loader_2,
                    executable: true,
                    rent_epoch: 0,
                    sure: true,
                    stale: false,
                    data: vec![0xAA; 64],
                },
            ),
            (
                TOKEN_2022_PROGRAM_ID,
                StoredAccount {
                    slot: 4_000,
                    lamports: 1_141_440,
                    owner: BPF_LOADER_UPGRADEABLE,
                    executable: true,
                    rent_epoch: 0,
                    sure: true,
                    stale: false,
                    data: vec![2, 0, 0, 0],
                },
            ),
            (
                pump_fun_prog,
                StoredAccount {
                    slot: 4_000,
                    lamports: 1_141_440,
                    owner: BPF_LOADER_UPGRADEABLE,
                    executable: true,
                    rent_epoch: 0,
                    sure: true,
                    stale: false,
                    data: vec![2, 0, 0, 0],
                },
            ),
            (
                pump_programdata,
                StoredAccount {
                    slot: 4_000,
                    lamports: 9_000_000,
                    owner: BPF_LOADER_UPGRADEABLE,
                    executable: false,
                    rent_epoch: 0,
                    sure: true,
                    stale: false,
                    data: vec![3, 0, 0, 0, 9, 9],
                },
            ),
            (
                WRAPPED_SOL_MINT,
                StoredAccount {
                    slot: 4_000,
                    lamports: 1_461_600,
                    owner: SPL_TOKEN_PROGRAM_ID,
                    executable: false,
                    rent_epoch: 0,
                    sure: true,
                    stale: false,
                    data: mint_data.clone(),
                },
            ),
            (
                usdc_mint,
                StoredAccount {
                    slot: 4_000,
                    lamports: 1_461_600,
                    owner: SPL_TOKEN_PROGRAM_ID,
                    executable: false,
                    rent_epoch: 0,
                    sure: true,
                    stale: false,
                    data: mint_data,
                },
            ),
        ])
        .unwrap();
        db.set_snapshot_ready(4_000).unwrap();

        // Tx 1: Sloppy DEX CPI tx marking Tokenkeg, Token-2022, pump.fun, pump_programdata, wSOL
        // as writable, and `usdc_mint` as readonly!
        let mut sloppy_cpi_tx = Vec::new();
        sloppy_cpi_tx.push(1); // 1 sig
        sloppy_cpi_tx.extend_from_slice(&[0xB1u8; 64]);
        sloppy_cpi_tx.push(1); // num_req_sigs
        sloppy_cpi_tx.push(0); // num_ro_signed
        sloppy_cpi_tx.push(2); // num_ro_unsigned (usdc_mint, router_prog)
        sloppy_cpi_tx.push(9); // 9 static keys (0..7 writable, 7..9 readonly)
        sloppy_cpi_tx.extend_from_slice(&payer); // 0 writable
        sloppy_cpi_tx.extend_from_slice(&user_ata); // 1 writable
        sloppy_cpi_tx.extend_from_slice(&SPL_TOKEN_PROGRAM_ID); // 2 writable CPI program!
        sloppy_cpi_tx.extend_from_slice(&TOKEN_2022_PROGRAM_ID); // 3 writable CPI program!
        sloppy_cpi_tx.extend_from_slice(&pump_fun_prog); // 4 writable CPI program!
        sloppy_cpi_tx.extend_from_slice(&pump_programdata); // 5 writable ProgramData without BPF Loader!
        sloppy_cpi_tx.extend_from_slice(&WRAPPED_SOL_MINT); // 6 writable wSOL mint!
        sloppy_cpi_tx.extend_from_slice(&usdc_mint); // 7 readonly USDC mint
        sloppy_cpi_tx.extend_from_slice(&router_prog); // 8 readonly invoked router
        sloppy_cpi_tx.extend_from_slice(&[0xCCu8; 32]); // blockhash
        sloppy_cpi_tx.push(1); // 1 ix
        sloppy_cpi_tx.push(8); // router_prog
        sloppy_cpi_tx.push(8);
        sloppy_cpi_tx.extend_from_slice(&[0, 1, 2, 3, 4, 5, 6, 7]);
        sloppy_cpi_tx.push(2);
        sloppy_cpi_tx.extend_from_slice(&[0x01, 0x02]);

        // Tx 2: Sloppy tx passing `usdc_mint` as writable WITHOUT `SPL_TOKEN_PROGRAM_ID` in tx keys!
        let mut sloppy_usdc_tx = Vec::new();
        sloppy_usdc_tx.push(1);
        sloppy_usdc_tx.extend_from_slice(&[0xB2u8; 64]);
        sloppy_usdc_tx.push(1);
        sloppy_usdc_tx.push(0);
        sloppy_usdc_tx.push(1); // router_prog readonly
        sloppy_usdc_tx.push(3);
        sloppy_usdc_tx.extend_from_slice(&payer);
        sloppy_usdc_tx.extend_from_slice(&usdc_mint); // marked writable, but Tokenkeg NOT in tx!
        sloppy_usdc_tx.extend_from_slice(&router_prog);
        sloppy_usdc_tx.extend_from_slice(&[0xCDu8; 32]);
        sloppy_usdc_tx.push(1);
        sloppy_usdc_tx.push(2);
        sloppy_usdc_tx.push(2);
        sloppy_usdc_tx.extend_from_slice(&[0, 1]);
        sloppy_usdc_tx.push(1);
        sloppy_usdc_tx.push(0x99);

        let block = BtapBlock {
            slot: 4_001,
            parent_slot: 4_000,
            block_time: 1_760_004_001,
            blockhash: [0xEE; 32],
            tx_count: 2,
            raw_txs: vec![sloppy_cpi_tx, sloppy_usdc_tx],
        };
        process_block(&db, block, false, None).unwrap();

        // Real writable user accounts ARE marked stale.
        assert!(db.get_account(&payer).unwrap().unwrap().stale);
        assert!(db.get_account(&user_ata).unwrap().unwrap().stale);

        // Programs, ProgramData, wSOL, and USDC mint MUST ALL remain fresh (`stale == false, sure == true`)!
        for must_stay_fresh in [
            SPL_TOKEN_PROGRAM_ID,
            TOKEN_2022_PROGRAM_ID,
            pump_fun_prog,
            pump_programdata,
            WRAPPED_SOL_MINT,
            usdc_mint,
        ] {
            let acct = db.get_account(&must_stay_fresh).unwrap().unwrap();
            assert!(
                !acct.stale && acct.sure,
                "account {} must stay fresh, got stale={} sure={}",
                encode_pubkey(&must_stay_fresh),
                acct.stale,
                acct.sure
            );
        }
    }

    #[test]
    fn tdd_7_btap_v3_decodes_block_shreds_type_7_and_roundtrips_with_proof_parser() {
        use crate::proof::{
            encode_block_shred_leaves_payload, parse_block_shred_leaves_payload,
            BlockIdBranchStep, BlockShredLeavesRecord, StoredDataShredLeaf,
        };

        let dir = tempdir().unwrap();
        let db = Arc::new(StateDb::open(dir.path(), 32).unwrap());

        let record = BlockShredLeavesRecord {
            slot: 555_001,
            tick_fec_set_index: 3,
            tick_shred_index_in_set: 31,
            blockhash_offset: 96,
            tick_shred_bytes: vec![0x90; 128],
            tick_branch: vec![BlockIdBranchStep {
                sibling: [0x11; 20],
                is_right: true,
            }],
            data_shreds: vec![StoredDataShredLeaf {
                fec_set_index: 0,
                shred_index_in_set: 4,
                fec_root: [0x22; 32],
                fec_seal: [0x33; 64],
                branch: vec![BlockIdBranchStep {
                    sibling: [0x44; 20],
                    is_right: false,
                }],
                shred_bytes: vec![0x90; 160],
            }],
        };

        let body = encode_block_shred_leaves_payload(&record);
        let mut frame_payload = Vec::with_capacity(1 + body.len());
        frame_payload.push(BTAP_TYPE_BLOCK_SHREDS);
        frame_payload.extend_from_slice(&body);

        let mut buf = BytesMut::new();
        buf.extend_from_slice(BTAP_MAGIC);
        buf.extend_from_slice(&(frame_payload.len() as u32).to_le_bytes());
        buf.extend_from_slice(&frame_payload);

        let decoded = try_decode_btap_v2_frame(&mut buf).unwrap().unwrap();
        match decoded {
            BtapFrame::BlockShreds { slot, payload } => {
                assert_eq!(slot, 555_001);
                db.put_block_shred_leaves(slot, &payload).unwrap();
                let loaded = db.get_block_shred_leaves(555_001).unwrap().unwrap();
                let parsed = parse_block_shred_leaves_payload(&loaded)
                    .expect("stored BTAP_TYPE_BLOCK_SHREDS payload must decode via proof.rs");
                assert_eq!(parsed, record);
            }
            other => panic!("expected BlockShreds, got {other:?}"),
        }
        assert!(buf.is_empty());

        // Truncated payload (< 9 bytes) must fail cleanly.
        let mut bad = BytesMut::new();
        bad.extend_from_slice(BTAP_MAGIC);
        bad.extend_from_slice(&5u32.to_le_bytes());
        bad.extend_from_slice(&[BTAP_TYPE_BLOCK_SHREDS]);
        bad.extend_from_slice(&[0u8; 4]);
        assert!(try_decode_btap_v2_frame(&mut bad).is_err());
    }

    #[test]
    fn tdd_4f_fifty_txs_across_blocks_with_missing_alts_all_indexed_and_paginated() {
        use crate::types::ALT_PROGRAM_ID;

        let dir = tempdir().unwrap();
        let db = Arc::new(StateDb::open(dir.path(), 64).unwrap());

        let payer = [0x61u8; 32];
        let target_mint = [0x62u8; 32];
        let dex_prog = [0x63u8; 32];
        let alt_late = [0x64u8; 32]; // absent until after all blocks commit!

        let mk_v0 = |sig_byte: u8, alt_pk: [u8; 32]| {
            let mut raw = Vec::new();
            raw.push(1);
            raw.extend_from_slice(&[sig_byte; 64]);
            raw.push(0x80);
            raw.push(1);
            raw.push(0);
            raw.push(1);
            raw.push(2);
            raw.extend_from_slice(&payer);
            raw.extend_from_slice(&dex_prog);
            raw.extend_from_slice(&[0xEE; 32]);
            raw.push(1);
            raw.push(1);
            raw.push(2);
            raw.push(0);
            raw.push(2);
            raw.push(1);
            raw.push(0x77);
            raw.push(1);
            raw.extend_from_slice(&alt_pk);
            raw.push(0);
            raw.push(1);
            raw.push(0);
            raw
        };

        // 50 txs across 10 blocks: 48 legacy txs touching target_mint + 2 v0 txs referencing `alt_late`.
        let mut expected_sigs: Vec<[u8; 64]> = Vec::new();
        for b in 0u64..10u64 {
            let slot = 6_000 + b;
            let mut raw_txs = Vec::new();
            for j in 0u8..5u8 {
                let id = (b as u8) * 5 + j + 1;
                expected_sigs.push([id; 64]);
                if id == 17 || id == 43 {
                    raw_txs.push(mk_v0(id, alt_late));
                } else {
                    raw_txs.push(build_simple_legacy_tx(id, payer, target_mint, dex_prog, &[id]));
                }
            }
            let blk = BtapBlock {
                slot,
                parent_slot: slot - 1,
                block_time: 1_760_006_000 + b as i64,
                blockhash: [b as u8; 32],
                tx_count: 5,
                raw_txs,
            };
            process_block(&db, blk, false, None).unwrap();
        }

        // Before ALT hydration: 48/50 indexed for `target_mint`, 50/50 for `payer`.
        assert_eq!(
            db.get_signatures_for_address(&payer, 100, None, None)
                .unwrap()
                .len(),
            50
        );
        assert_eq!(
            db.get_signatures_for_address(&target_mint, 100, None, None)
                .unwrap()
                .len(),
            48
        );

        // Hydrate `alt_late` containing `target_mint` at index 0 -> automatic backfill!
        let mut alt_data = vec![0u8; 56 + 32];
        alt_data[56..88].copy_from_slice(&target_mint);
        db.put_account(
            &alt_late,
            &StoredAccount {
                slot: 6_010,
                lamports: 1_500_000,
                owner: ALT_PROGRAM_ID,
                executable: false,
                rent_epoch: 0,
                sure: true,
                stale: false,
                data: alt_data,
            },
        )
        .unwrap();

        // Now ALL 50/50 transactions appear newest-first and paginate cleanly with `before`!
        let all_50 = db
            .get_signatures_for_address(&target_mint, 100, None, None)
            .unwrap();
        assert_eq!(all_50.len(), 50);
        expected_sigs.reverse();
        let got_sigs: Vec<[u8; 64]> = all_50.iter().map(|e| e.signature).collect();
        assert_eq!(got_sigs, expected_sigs);

        // Verify `before` cursor pagination walks all 50 in pages of 10 with zero drops/dups.
        let mut walked = Vec::new();
        let mut before: Option<[u8; 64]> = None;
        for _ in 0..6 {
            let page = db
                .get_signatures_for_address(&target_mint, 10, before.as_ref(), None)
                .unwrap();
            if page.is_empty() {
                break;
            }
            before = Some(page.last().unwrap().signature);
            for e in page {
                walked.push(e.signature);
            }
        }
        assert_eq!(walked, expected_sigs);
    }
}
