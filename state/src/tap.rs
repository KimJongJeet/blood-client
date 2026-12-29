use crate::db::StateDb;
use crate::solana::{parse_transaction, try_compute_fast_path_with_overlay, ParsedTx};
use crate::types::{
    decode_pubkey, encode_pubkey, encode_signature, StoredAccount, StoredBlock, StoredTx,
    SYSTEM_PROGRAM_ID,
};
use anyhow::{anyhow, bail, Result};
use base64::Engine as _;
use bytes::{Buf, BytesMut};
use futures_util::StreamExt;
use rayon::prelude::*;
use serde::Deserialize;
use std::collections::{HashMap, HashSet, VecDeque};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::sync::Notify;
use tracing::{debug, info, warn};

pub const BTAP_MAGIC: &[u8; 4] = b"BTAP";
pub const BTAP_VERSION: u8 = 1;
const BTAP_HEADER_LEN: usize = 8; // 4-byte magic + 4-byte frame_len
const BTAP_MIN_PAYLOAD_LEN: usize = 1 + 8 + 8 + 8 + 32 + 4; // 61 bytes
const BTAP_MAX_FRAME_LEN: usize = 64 * 1024 * 1024; // 64 MiB safety cap
const MAX_HYDRATION_QUEUE: usize = 4_096;
const SVM_ACCOUNTS_BATCH_MAX: usize = 100;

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

/// Summary produced by `process_block` for metrics and downstream stale hydration.
#[derive(Debug, Default)]
pub struct BlockProcessReport {
    pub slot: u64,
    pub total_txs: u32,
    pub stored_txs: usize,
    pub fast_path_accounts: usize,
    pub stale_marked: u64,
    pub hot_stale_keys: Vec<[u8; 32]>,
}

/// Attempts to decode one complete `BTAP` v1 frame from the front of `buf`.
///
/// - Returns `Ok(None)` when more bytes are needed from the stream.
/// - Returns `Ok(Some(block))` and advances `buf` past the consumed frame when complete.
/// - Returns `Err(_)` on invalid magic, unsupported version, oversized frame, or truncated payload.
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

/// Processes one received `BTAP` block:
/// 1. Parses transactions in parallel via `rayon` with ALT resolution from `StateDb`.
/// 2. Persists `StoredBlock`, non-vote `StoredTx`s, and `addr_sigs` atomically.
/// 3. Records dirty writable slots during snapshot ingestion, or runs exact native/SPL fast-path
///    deltas and marks exotic writable accounts stale once live.
pub fn process_block(
    db: &Arc<StateDb>,
    block: BtapBlock,
    snapshot_active: bool,
) -> Result<BlockProcessReport> {
    let slot = block.slot;
    let block_time = block.block_time;

    // 1. Parse all raw transactions in parallel while preserving block `tx_index` order.
    let parsed_all: Vec<(u32, Option<ParsedTx>, Vec<u8>)> = block
        .raw_txs
        .into_par_iter()
        .enumerate()
        .map(|(idx, raw)| {
            let parsed = parse_transaction(&raw, db.as_ref());
            (idx as u32, parsed, raw)
        })
        .collect();

    let mut stored_txs: Vec<StoredTx> = Vec::with_capacity(parsed_all.len() / 3 + 1);
    let mut signatures: Vec<String> = Vec::with_capacity(parsed_all.len() / 3 + 1);
    let mut non_vote_parsed: Vec<ParsedTx> = Vec::new();
    let mut vote_writable: Vec<[u8; 32]> = Vec::new();

    for (tx_index, maybe_parsed, raw) in parsed_all {
        let Some(parsed) = maybe_parsed else {
            continue;
        };
        if parsed.is_vote_only() {
            vote_writable.extend_from_slice(&parsed.writable);
            continue;
        }
        let sig = parsed.signatures[0];
        signatures.push(encode_signature(&sig));
        stored_txs.push(StoredTx {
            signature: sig,
            slot,
            tx_index,
            block_time,
            fee: parsed.fee,
            err: None,
            signers: parsed.signers.clone(),
            writable: parsed.writable.clone(),
            programs: parsed.programs.clone(),
            raw,
        });
        non_vote_parsed.push(parsed);
    }

    let stored_block = StoredBlock {
        slot,
        blockhash: encode_pubkey(&block.blockhash),
        parent_slot: block.parent_slot,
        block_time,
        tx_count: block.tx_count,
        signatures,
    };

    // 2. Atomically persist block + non-vote txs + addr_sigs.
    db.put_block_and_txs(&stored_block, &stored_txs)?;

    let mut report = BlockProcessReport {
        slot,
        total_txs: block.tx_count,
        stored_txs: stored_txs.len(),
        fast_path_accounts: 0,
        stale_marked: 0,
        hot_stale_keys: Vec::new(),
    };

    // 3. Account state maintenance: dirty-slot log while snapshot loads, live fast-path + stale once ready.
    if snapshot_active {
        let mut all_writable = Vec::new();
        for tx in &non_vote_parsed {
            all_writable.extend_from_slice(&tx.writable);
        }
        all_writable.extend_from_slice(&vote_writable);
        db.record_dirty_slot(slot, &all_writable)?;
    } else if db.is_snapshot_ready() {
        let mut overlay: HashMap<[u8; 32], StoredAccount> = HashMap::new();
        let mut poisoned: HashSet<[u8; 32]> = HashSet::new();
        let mut hot_stale: Vec<[u8; 32]> = Vec::new();
        let mut hot_stale_seen: HashSet<[u8; 32]> = HashSet::new();

        for parsed in &non_vote_parsed {
            let touches_poisoned = parsed.writable.iter().any(|k| poisoned.contains(k));
            if touches_poisoned {
                for &k in &parsed.writable {
                    overlay.remove(&k);
                    poisoned.insert(k);
                    if hot_stale_seen.insert(k) {
                        hot_stale.push(k);
                    }
                }
                continue;
            }

            let fp = try_compute_fast_path_with_overlay(
                parsed,
                db.as_ref(),
                &overlay,
                &poisoned,
                slot,
            );
            if !fp.needs_stale_mark {
                for (k, acct) in fp.updates {
                    overlay.insert(k, acct);
                }
            } else {
                for &k in &parsed.writable {
                    overlay.remove(&k);
                    poisoned.insert(k);
                    if hot_stale_seen.insert(k) {
                        hot_stale.push(k);
                    }
                }
            }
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
            report.stale_marked = db.mark_stale_batch_if_older(&all_stale, slot)?;
        }
        report.hot_stale_keys = hot_stale;
    }

    Ok(report)
}

#[derive(Default)]
struct StaleHydrationQueue {
    queue: VecDeque<[u8; 32]>,
    queued: HashSet<[u8; 32]>,
}

impl StaleHydrationQueue {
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

/// Decodes a Blood SVM `/market/rpc/accounts` JSON response and applies all fresh (`known && sure && !stale && !truncated`)
/// accounts into `StateDb` without overwriting newer non-stale state.
pub fn apply_svm_accounts_response(
    db: &StateDb,
    requested_keys: &[[u8; 32]],
    body: &[u8],
) -> Result<usize> {
    let resp: SvmAccountsResponse =
        serde_json::from_slice(body).map_err(|e| anyhow!("invalid SVM accounts JSON: {e}"))?;

    let count = requested_keys.len().min(resp.accounts.len());
    if count == 0 {
        return Ok(0);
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

    let updated = updates.len();
    if updated > 0 {
        db.put_accounts_batch(&updates)?;
    }
    Ok(updated)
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

/// Persistently consumes the live `BTAP` v1 block stream from `{node_url}/tap` with auto-reconnect/backoff,
/// indexing blocks/txs/addr_sigs into `StateDb` and hydrating hot stale accounts from local Blood SVM.
pub async fn run_tap_loop(
    db: Arc<StateDb>,
    node_url: String,
    send_key: String,
    snapshot_active: Arc<AtomicBool>,
) {
    let base = node_url.trim_end_matches('/');
    let tap_url = format!("{base}/tap");
    let accounts_url = format!("{base}/market/rpc/accounts");

    let hydration_queue = Arc::new(Mutex::new(StaleHydrationQueue::default()));
    let hydration_notify = Arc::new(Notify::new());

    // Background task draining hot stale accounts from local Blood SVM at 0 external RPC.
    tokio::spawn(run_svm_hydration_loop(
        Arc::clone(&db),
        accounts_url,
        send_key.clone(),
        Arc::clone(&hydration_queue),
        Arc::clone(&hydration_notify),
    ));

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

    loop {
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
                                match try_decode_btap_frame(&mut buf) {
                                    Ok(Some(block)) => {
                                        backoff_ms = 500;
                                        let snap_busy = snapshot_active.load(Ordering::Acquire);
                                        let db_clone = Arc::clone(&db);
                                        match tokio::task::spawn_blocking(move || {
                                            process_block(&db_clone, block, snap_busy)
                                        })
                                        .await
                                        {
                                            Ok(Ok(report)) => {
                                                if !report.hot_stale_keys.is_empty() {
                                                    if let Ok(mut q) = hydration_queue.lock() {
                                                        q.push_many(&report.hot_stale_keys);
                                                        if q.queue.len() >= SVM_ACCOUNTS_BATCH_MAX {
                                                            hydration_notify.notify_one();
                                                        }
                                                    }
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
    use crate::types::{SYSTEM_PROGRAM_ID, VOTE_PROGRAM_ID};
    use tempfile::tempdir;

    fn encode_btap_frame(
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

    fn build_simple_legacy_tx(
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
        let tx_vote = build_simple_legacy_tx(0xA0, [0xF1; 32], [0xF2; 32], VOTE_PROGRAM_ID, &[0, 0, 0, 0]);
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

        let report = process_block(&db, block, false).unwrap();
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
        process_block(&db, blk, true).unwrap();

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
}
