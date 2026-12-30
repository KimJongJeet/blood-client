//! Lock-free read-only `/dev/shm` `BSPEC` v1 SPMC seqlock consumer matching `svm/line.blood`
//! (`SpecShmWriter`) and `svm/bank.blood` (`encode_bspec_v1` / `decode_bspec_v1`).
//!
//! Maps `/dev/shm/bloodclient/spec-v1.ring` (configurable via `STATE_SPEC_RING_PATH`) read-only
//! via `memmap2` and decodes `BSPEC` v1 frames (`SpecDelta` and `SpecRollback`).
//!
//! STRICT SAFETY INVARIANT:
//! This consumer NEVER takes a `StateDb` handle and NEVER writes speculative state to RocksDB.
//! All decoded speculative deltas are fanned out exclusively to `Commitment::Processed` WebSocket
//! subscriptions (`accountSubscribe`, `programSubscribe`, `logsSubscribe`, `signatureSubscribe`,
//! `bloodSpecSubscribe`) and Yellowstone gRPC (`PROCESSED`) streams.
//!
//! Shared-memory ring container (`svm/line.blood` `SpecShmWriter`):
//! - Uses the exact `BSHM` v3 64-byte cache-line aligned seqlock SPMC header (`magic = "BSHM"`,
//!   `version = 3`, `mcache_entries = 256`, `dcache_size = 16 MiB`; also accepts `magic = "BSPC"`,
//!   `version = 1` for forward compatibility).
//!
//! Exact `BSPEC` v1 payload frame inside `dcache` (bit-for-bit identical to `svm/bank.blood`):
//!   `magic("BSPC", 4B) | version(1u8) | kind(1=SpecDelta | 2=SpecRollback) |`
//!   `slot(u64 LE) | parent(u64 LE) | set_idx(u32 LE) | flags(u8) |`
//!   `fec_done_ns(u64 LE) | svm_done_ns(u64 LE) |`
//!   `tx_count(u32 LE) | txs[sig(64B), status(1B: 0=Unknown|1=Ok|2=Failed), cu(u64 LE), logs_len(u32 LE), logs] |`
//!   `acct_count(u32 LE) | accts[key(32B), owner(32B), lamports(u64 LE), exec(1B), data_len(u32 LE), data]`
//! (Minimum valid frame length is `51` bytes; on `SpecRollback`, `flags` carries the abort reason code.)

use crate::events::SubscriptionHub;
use crate::shm_tap::{SHM_MAGIC, SHM_VERSION};
use crate::types::decode_pubkey;
use anyhow::{bail, Context, Result};
use memmap2::{Mmap, MmapOptions};
use std::collections::HashSet;
use std::fs::File;
use std::path::{Path, PathBuf};
use std::sync::atomic::{fence, AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tracing::{debug, info, warn};

pub const DEFAULT_SPEC_RING_PATH: &str = "/dev/shm/bloodclient/spec-v1.ring";
pub const BSPEC_MAGIC_BYTES: &[u8; 4] = b"BSPC";
pub const BSPEC_MAGIC: u32 = 0x4350_5342; // "BSPC" little-endian
pub const BSPEC_VERSION: u8 = 1;
pub const BSPEC_KIND_DELTA: u8 = 1;
pub const BSPEC_KIND_ROLLBACK: u8 = 2;
pub const BSPEC_TX_STATUS_UNKNOWN: u8 = 0;
pub const BSPEC_TX_STATUS_OK: u8 = 1;
pub const BSPEC_TX_STATUS_FAILED: u8 = 2;
#[allow(dead_code)]
pub const BSPEC_FLAG_BUDGET_HIT: u8 = 0x80;

pub const BSPEC_RING_HEADER_BYTES: usize = 64;
pub const BSPEC_MCACHE_ENTRY_BYTES: usize = 64;
pub const BSPEC_MCACHE_OFFSET: usize = 64;
#[allow(dead_code)]
pub const BSPEC_DEFAULT_MCACHE_ENTRIES: usize = 256;

/// Minimum byte length of any valid `BSPEC` v1 frame (`4+1+1+8+8+4+1+8+8+4+4 = 51`).
pub const BSPEC_MIN_FRAME_BYTES: usize = 51;
const BSPEC_MAX_FRAME_BYTES: usize = 32 * 1024 * 1024;
const BSPEC_MAX_ENTRIES: usize = 65_536;
const BSPEC_MAX_ACCOUNT_DATA_BYTES: usize = 10 * 1024 * 1024;

/// 3-state speculative transaction execution outcome matching `svm/bank.blood` `BSPEC` v1.
///
/// - `0` => `Unknown` (not executed / incomplete account state; NEVER reported as ok or failed)
/// - `1` => `Ok` (genuinely executed & succeeded)
/// - `2` => `Failed(Option<String>)` (genuinely executed & failed with real SVM error if logged)
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SpecTxOutcome {
    Unknown,
    Ok,
    Failed(Option<String>),
}

impl SpecTxOutcome {
    #[inline]
    pub const fn status_byte(&self) -> u8 {
        match self {
            Self::Unknown => BSPEC_TX_STATUS_UNKNOWN,
            Self::Ok => BSPEC_TX_STATUS_OK,
            Self::Failed(_) => BSPEC_TX_STATUS_FAILED,
        }
    }

    #[inline]
    pub const fn as_str(&self) -> &'static str {
        match self {
            Self::Unknown => "unknown",
            Self::Ok => "ok",
            Self::Failed(_) => "failed",
        }
    }

    #[inline]
    pub const fn is_verified(&self) -> bool {
        !matches!(self, Self::Unknown)
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SpecTxDelta {
    pub signature: [u8; 64],
    pub outcome: SpecTxOutcome,
    pub compute_units: u64,
    pub logs: Vec<String>,
    /// Program / account mentions extracted from transaction logs (plus batch account keys).
    pub mentions: Vec<[u8; 32]>,
}

/// Extracts a real SVM runtime failure reason from genuine execution logs.
/// Returns `None` when no real failure message is present (NEVER synthesizes a fake error string).
pub fn extract_real_error_from_logs(logs: &[String]) -> Option<String> {
    for line in logs.iter().rev() {
        let trimmed = line.trim();
        if let Some(rest) = trimmed.strip_prefix("Program ") {
            if let Some((_, reason)) = rest.split_once(" failed: ") {
                let reason = reason.trim();
                if !reason.is_empty() {
                    return Some(reason.to_string());
                }
            }
        }
        for prefix in [
            "Program failed to complete: ",
            "TransactionError: ",
            "Transaction error: ",
            "Error: ",
        ] {
            if let Some(reason) = trimmed.strip_prefix(prefix) {
                let reason = reason.trim();
                if !reason.is_empty() {
                    return Some(reason.to_string());
                }
            }
        }
    }
    None
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SpecAccountDelta {
    pub pubkey: [u8; 32],
    pub owner: [u8; 32],
    pub lamports: u64,
    pub executable: bool,
    pub data: Vec<u8>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SpecDeltaFrame {
    pub slot: u64,
    pub parent_slot: u64,
    pub set_idx: u32,
    pub flags: u8,
    pub fec_done_ns: u64,
    pub svm_done_ns: u64,
    pub txs: Vec<SpecTxDelta>,
    pub accounts: Vec<SpecAccountDelta>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SpecRollbackFrame {
    pub slot: u64,
    pub parent_slot: u64,
    pub set_idx: u32,
    pub flags: u8,
    pub fec_done_ns: u64,
    pub svm_done_ns: u64,
    pub reason: u8,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SpecFrame {
    Delta(SpecDeltaFrame),
    Rollback(SpecRollbackFrame),
}

#[derive(Debug)]
pub struct SpecPoppedFrame {
    #[allow(dead_code)]
    pub seq: u64,
    #[allow(dead_code)]
    pub slot: u64,
    #[allow(dead_code)]
    pub written_ns: u64,
    pub frame: SpecFrame,
}

/// Extracts Solana program IDs mentioned in standard `"Program <pubkey> invoke [...]"`,
/// `"Program <pubkey> success"`, or `"Program <pubkey> failed: ..."` log lines.
fn extract_mentions_from_logs(logs: &[String]) -> Vec<[u8; 32]> {
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for line in logs {
        if let Some(rest) = line.strip_prefix("Program ") {
            if let Some(tok) = rest.split_whitespace().next() {
                if let Some(pk) = decode_pubkey(tok) {
                    if seen.insert(pk) {
                        out.push(pk);
                    }
                }
            }
        }
    }
    out
}

/// Decodes one `BSPEC` v1 payload frame bit-for-bit matching `svm/bank.blood::encode_bspec_v1`.
pub fn decode_spec_frame(bytes: &[u8]) -> Result<SpecFrame> {
    if bytes.len() < BSPEC_MIN_FRAME_BYTES {
        bail!(
            "BSPEC frame shorter than {} bytes ({} bytes)",
            BSPEC_MIN_FRAME_BYTES,
            bytes.len()
        );
    }
    if bytes.len() > BSPEC_MAX_FRAME_BYTES {
        bail!("BSPEC frame exceeds max size ({} bytes)", bytes.len());
    }
    if &bytes[0..4] != BSPEC_MAGIC_BYTES {
        bail!("invalid BSPEC frame magic: {:?}", &bytes[0..4]);
    }
    let version = bytes[4];
    if version != BSPEC_VERSION {
        bail!("unsupported BSPEC frame version: {version}");
    }
    let kind = bytes[5];
    if kind != BSPEC_KIND_DELTA && kind != BSPEC_KIND_ROLLBACK {
        bail!("unsupported BSPEC frame kind: {kind}");
    }

    let slot = read_u64_le(bytes, 6);
    let parent_slot = read_u64_le(bytes, 14);
    let set_idx = read_u32_le(bytes, 22);
    let flags = bytes[26];
    let fec_done_ns = read_u64_le(bytes, 27);
    let svm_done_ns = read_u64_le(bytes, 35);
    let tx_count = read_u32_le(bytes, 43) as usize;
    if tx_count > BSPEC_MAX_ENTRIES {
        bail!("BSPEC tx_count {tx_count} exceeds cap");
    }

    let mut pos = 47usize;
    let mut txs = Vec::with_capacity(tx_count.min(1_024));
    for tx_i in 0..tx_count {
        // sig(64) + ok(1) + cu(8) + logs_len(4) = 77 bytes
        if pos + 77 > bytes.len() {
            bail!("BSPEC truncated at tx {tx_i}/{tx_count}");
        }
        let mut signature = [0u8; 64];
        signature.copy_from_slice(&bytes[pos..pos + 64]);
        pos += 64;
        let status_b = bytes[pos];
        if status_b > BSPEC_TX_STATUS_FAILED {
            bail!("invalid BSPEC tx status byte {status_b} at tx {tx_i}");
        }
        pos += 1;
        let compute_units = read_u64_le(bytes, pos);
        pos += 8;
        let logs_len = read_u32_le(bytes, pos) as usize;
        pos += 4;
        if pos + logs_len > bytes.len() {
            bail!("BSPEC truncated reading logs ({logs_len} bytes) at tx {tx_i}");
        }
        let logs: Vec<String> = if logs_len == 0 {
            Vec::new()
        } else {
            String::from_utf8_lossy(&bytes[pos..pos + logs_len])
                .split('\n')
                .map(ToString::to_string)
                .collect()
        };
        pos += logs_len;
        let mentions = extract_mentions_from_logs(&logs);
        let outcome = match status_b {
            BSPEC_TX_STATUS_UNKNOWN => SpecTxOutcome::Unknown,
            BSPEC_TX_STATUS_OK => SpecTxOutcome::Ok,
            BSPEC_TX_STATUS_FAILED => SpecTxOutcome::Failed(extract_real_error_from_logs(&logs)),
            _ => unreachable!(),
        };
        txs.push(SpecTxDelta {
            signature,
            outcome,
            compute_units,
            logs,
            mentions,
        });
    }

    if pos + 4 > bytes.len() {
        bail!("BSPEC truncated reading acct_count");
    }
    let acct_count = read_u32_le(bytes, pos) as usize;
    pos += 4;
    if acct_count > BSPEC_MAX_ENTRIES {
        bail!("BSPEC acct_count {acct_count} exceeds cap");
    }

    let mut accounts = Vec::with_capacity(acct_count.min(1_024));
    for acct_i in 0..acct_count {
        // key(32) + owner(32) + lamports(8) + exec(1) + data_len(4) = 77 bytes
        if pos + 77 > bytes.len() {
            bail!("BSPEC truncated at account {acct_i}/{acct_count}");
        }
        let mut pubkey = [0u8; 32];
        pubkey.copy_from_slice(&bytes[pos..pos + 32]);
        pos += 32;
        let mut owner = [0u8; 32];
        owner.copy_from_slice(&bytes[pos..pos + 32]);
        pos += 32;
        let lamports = read_u64_le(bytes, pos);
        pos += 8;
        let exec_b = bytes[pos];
        if exec_b > 1 {
            bail!("invalid BSPEC account executable byte {exec_b} at account {acct_i}");
        }
        pos += 1;
        let data_len = read_u32_le(bytes, pos) as usize;
        pos += 4;
        if data_len > BSPEC_MAX_ACCOUNT_DATA_BYTES {
            bail!("BSPEC account data_len {data_len} exceeds cap");
        }
        if pos + data_len > bytes.len() {
            bail!("BSPEC truncated reading account data at {acct_i}");
        }
        let data = bytes[pos..pos + data_len].to_vec();
        pos += data_len;

        accounts.push(SpecAccountDelta {
            pubkey,
            owner,
            lamports,
            executable: exec_b == 1,
            data,
        });
    }

    if pos != bytes.len() {
        bail!(
            "unexpected trailing bytes in BSPEC v1 frame ({} unread)",
            bytes.len() - pos
        );
    }

    if kind == BSPEC_KIND_ROLLBACK {
        Ok(SpecFrame::Rollback(SpecRollbackFrame {
            slot,
            parent_slot,
            set_idx,
            flags,
            fec_done_ns,
            svm_done_ns,
            reason: flags,
        }))
    } else {
        Ok(SpecFrame::Delta(SpecDeltaFrame {
            slot,
            parent_slot,
            set_idx,
            flags,
            fec_done_ns,
            svm_done_ns,
            txs,
            accounts,
        }))
    }
}

/// Encodes a [`SpecFrame`] into exact `svm/bank.blood::encode_bspec_v1` wire bytes (tests & tools).
#[cfg(test)]
pub fn encode_spec_frame(frame: &SpecFrame) -> Vec<u8> {
    let mut out = Vec::with_capacity(128);
    match frame {
        SpecFrame::Delta(d) => {
            out.extend_from_slice(BSPEC_MAGIC_BYTES);
            out.push(BSPEC_VERSION);
            out.push(BSPEC_KIND_DELTA);
            out.extend_from_slice(&d.slot.to_le_bytes());
            out.extend_from_slice(&d.parent_slot.to_le_bytes());
            out.extend_from_slice(&d.set_idx.to_le_bytes());
            out.push(d.flags);
            out.extend_from_slice(&d.fec_done_ns.to_le_bytes());
            out.extend_from_slice(&d.svm_done_ns.to_le_bytes());
            out.extend_from_slice(&(d.txs.len() as u32).to_le_bytes());
            for tx in &d.txs {
                out.extend_from_slice(&tx.signature);
                out.push(tx.outcome.status_byte());
                out.extend_from_slice(&tx.compute_units.to_le_bytes());
                let joined = tx.logs.join("\n");
                let lb = joined.as_bytes();
                out.extend_from_slice(&(lb.len() as u32).to_le_bytes());
                out.extend_from_slice(lb);
            }
            out.extend_from_slice(&(d.accounts.len() as u32).to_le_bytes());
            for acct in &d.accounts {
                out.extend_from_slice(&acct.pubkey);
                out.extend_from_slice(&acct.owner);
                out.extend_from_slice(&acct.lamports.to_le_bytes());
                out.push(u8::from(acct.executable));
                out.extend_from_slice(&(acct.data.len() as u32).to_le_bytes());
                out.extend_from_slice(&acct.data);
            }
        }
        SpecFrame::Rollback(r) => {
            out.extend_from_slice(BSPEC_MAGIC_BYTES);
            out.push(BSPEC_VERSION);
            out.push(BSPEC_KIND_ROLLBACK);
            out.extend_from_slice(&r.slot.to_le_bytes());
            out.extend_from_slice(&r.parent_slot.to_le_bytes());
            out.extend_from_slice(&r.set_idx.to_le_bytes());
            out.push(if r.reason != 0 { r.reason } else { r.flags });
            out.extend_from_slice(&r.fec_done_ns.to_le_bytes());
            out.extend_from_slice(&r.svm_done_ns.to_le_bytes());
            out.extend_from_slice(&0u32.to_le_bytes()); // tx_count = 0
            out.extend_from_slice(&0u32.to_le_bytes()); // acct_count = 0
        }
    }
    out
}

/// Lock-free read-only seqlock consumer for Blood SVM's `/dev/shm/bloodclient/spec-v1.ring`.
pub struct SpecShmReader {
    path: PathBuf,
    mmap: Mmap,
    mcache_entries: usize,
    mcache_mask: u64,
    dcache_offset: usize,
    dcache_size: usize,
    writer_epoch: u64,
    next_seq: u64,
    overruns: u64,
    #[cfg(unix)]
    file_ino: u64,
    last_stat_check: Instant,
}

impl SpecShmReader {
    /// Opens and validates an existing speculative SHM ring (`BSHM` v3 container written by
    /// `svm/line.blood::SpecShmWriter` or `BSPC` v1 header) read-only.
    pub fn open(path: impl AsRef<Path>, from_zero: bool) -> Result<Self> {
        let path = path.as_ref().to_path_buf();
        let file = File::open(&path)
            .with_context(|| format!("failed to open BSPEC v1 ring {}", path.display()))?;
        #[cfg(unix)]
        let file_ino = {
            use std::os::unix::fs::MetadataExt;
            file.metadata()?.ino()
        };
        let mmap = unsafe { MmapOptions::new().map(&file) }
            .with_context(|| format!("failed to mmap BSPEC v1 ring {}", path.display()))?;

        if mmap.len() < BSPEC_RING_HEADER_BYTES {
            bail!(
                "BSPEC ring too small: {} bytes (need >= {})",
                mmap.len(),
                BSPEC_RING_HEADER_BYTES
            );
        }

        let magic = read_u32_le(&mmap, 0);
        let version = read_u32_le(&mmap, 4);
        let valid_bshm = magic == SHM_MAGIC && version == SHM_VERSION;
        let valid_bspc = magic == BSPEC_MAGIC && version == BSPEC_VERSION as u32;
        if !valid_bshm && !valid_bspc {
            bail!("invalid BSPEC ring header magic=0x{magic:08x} version={version}");
        }

        let mcache_entries = read_u32_le(&mmap, 8) as usize;
        let dcache_size = read_u32_le(&mmap, 12) as usize;
        if !mcache_entries.is_power_of_two() || !(16..=65_536).contains(&mcache_entries) {
            bail!(
                "invalid BSPEC mcache_entries={mcache_entries} (must be power of 2 in 16..=65536)"
            );
        }
        let dcache_offset = BSPEC_RING_HEADER_BYTES + mcache_entries * BSPEC_MCACHE_ENTRY_BYTES;
        if dcache_size == 0 || dcache_offset.checked_add(dcache_size).is_none_or(|e| e > mmap.len()) {
            bail!(
                "invalid BSPEC dcache_size={dcache_size} for mmap len={}",
                mmap.len()
            );
        }

        let write_seq = load_atomic_u64(&mmap, 16);
        let writer_epoch = load_atomic_u64(&mmap, 32);
        let next_seq = if from_zero { 0 } else { write_seq };

        Ok(Self {
            path,
            mmap,
            mcache_entries,
            mcache_mask: (mcache_entries - 1) as u64,
            dcache_offset,
            dcache_size,
            writer_epoch,
            next_seq,
            overruns: 0,
            #[cfg(unix)]
            file_ino,
            last_stat_check: Instant::now(),
        })
    }

    pub fn overruns(&self) -> u64 {
        self.overruns
    }

    pub fn next_seq(&self) -> u64 {
        self.next_seq
    }

    pub fn writer_epoch(&self) -> u64 {
        self.writer_epoch
    }

    /// Periodically checks whether the underlying file inode was replaced (e.g. SVM restart).
    pub fn check_replaced(&mut self) -> Result<bool> {
        if self.last_stat_check.elapsed() < Duration::from_millis(500) {
            return Ok(false);
        }
        self.last_stat_check = Instant::now();
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt;
            let meta = std::fs::metadata(&self.path)
                .with_context(|| format!("BSPEC ring vanished at {}", self.path.display()))?;
            if meta.ino() != self.file_ino {
                return Ok(true);
            }
        }
        Ok(false)
    }

    /// Non-blocking seqlock pop of the next published `BSPEC` v1 frame.
    pub fn try_pop(&mut self) -> Result<Option<SpecPoppedFrame>> {
        let write_seq = load_atomic_u64(&self.mmap, 16);
        let epoch = load_atomic_u64(&self.mmap, 32);
        if epoch != self.writer_epoch {
            self.writer_epoch = epoch;
            self.next_seq = write_seq;
            return Ok(None);
        }
        if self.next_seq >= write_seq {
            return Ok(None);
        }

        if write_seq - self.next_seq > self.mcache_entries as u64 {
            let skipped = (write_seq - self.next_seq) - self.mcache_entries as u64;
            self.overruns += skipped;
            self.next_seq = write_seq - self.mcache_entries as u64;
        }

        let seq = self.next_seq;
        let idx = (seq & self.mcache_mask) as usize;
        let moff = BSPEC_MCACHE_OFFSET + idx * BSPEC_MCACHE_ENTRY_BYTES;
        let want_lock = seq * 2 + 2;

        let s1 = load_atomic_u64(&self.mmap, moff);
        if s1 != want_lock {
            if s1 > want_lock {
                self.overruns += 1;
                self.next_seq = load_atomic_u64(&self.mmap, 16);
            }
            return Ok(None);
        }

        let _kind = read_u32_le(&self.mmap, moff + 8);
        let frame_len = read_u32_le(&self.mmap, moff + 12) as usize;
        let dcache_off = read_u64_le(&self.mmap, moff + 16) as usize;
        let slot = read_u64_le(&self.mmap, moff + 24);
        let written_ns = read_u64_le(&self.mmap, moff + 32);

        if frame_len == 0
            || frame_len > BSPEC_MAX_FRAME_BYTES
            || dcache_off
                .checked_add(frame_len)
                .is_none_or(|e| e > self.dcache_size)
        {
            self.overruns += 1;
            self.next_seq = seq + 1;
            return Ok(None);
        }

        let start = self.dcache_offset + dcache_off;
        let payload = self.mmap[start..start + frame_len].to_vec();

        fence(Ordering::Acquire);
        let s2 = load_atomic_u64(&self.mmap, moff);
        if s2 != want_lock {
            self.overruns += 1;
            self.next_seq = load_atomic_u64(&self.mmap, 16);
            return Ok(None);
        }

        self.next_seq = seq + 1;
        let frame = decode_spec_frame(&payload)?;
        Ok(Some(SpecPoppedFrame {
            seq,
            slot,
            written_ns,
            frame,
        }))
    }
}

/// Optional background consumer loop for `/dev/shm/bloodclient/spec-v1.ring`.
///
/// Gracefully no-ops when the ring file does not exist yet (zero error spam) and polls lightly
/// until the ring appears. NEVER touches `StateDb` or RocksDB; fans out exclusively to
/// `Commitment::Processed` WS/gRPC subscribers and `bloodSpecSubscribe`.
pub async fn run_spec_shm_loop(
    hub: Arc<SubscriptionHub>,
    ring_path: PathBuf,
    shutdown_flag: Arc<AtomicBool>,
) {
    let path_str = ring_path.display().to_string();
    hub.update_spec_ring_status(path_str.clone(), false, 0);
    let mut logged_waiting = false;

    while !shutdown_flag.load(Ordering::Acquire) {
        if !ring_path.exists() {
            if !logged_waiting {
                debug!(
                    path = %path_str,
                    "BSPEC v1 speculative ring not present yet; standing by quietly"
                );
                logged_waiting = true;
            }
            hub.update_spec_ring_status(path_str.clone(), false, 0);
            tokio::time::sleep(Duration::from_secs(2)).await;
            continue;
        }

        match SpecShmReader::open(&ring_path, false) {
            Ok(mut reader) => {
                logged_waiting = false;
                info!(
                    path = %path_str,
                    epoch = reader.writer_epoch(),
                    start_seq = reader.next_seq(),
                    "connected to read-only BSPEC v1 speculative shared-memory ring (0 RocksDB writes)"
                );
                hub.update_spec_ring_status(path_str.clone(), true, reader.overruns());
                let mut idle_spins: u32 = 0;

                while !shutdown_flag.load(Ordering::Acquire) {
                    match reader.check_replaced() {
                        Ok(true) => {
                            info!(path = %path_str, "BSPEC v1 ring file replaced; reopening");
                            break;
                        }
                        Err(e) => {
                            debug!(path = %path_str, error = %e, "BSPEC v1 ring vanished; standing by");
                            break;
                        }
                        Ok(false) => {}
                    }

                    match reader.try_pop() {
                        Ok(Some(popped)) => {
                            idle_spins = 0;
                            match popped.frame {
                                SpecFrame::Delta(delta) => {
                                    hub.publish_spec_delta(&delta);
                                }
                                SpecFrame::Rollback(rb) => {
                                    hub.publish_spec_rollback(&rb);
                                }
                            }
                            hub.update_spec_ring_status(path_str.clone(), true, reader.overruns());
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
                            warn!(path = %path_str, error = %e, "BSPEC v1 frame decode error; reopening");
                            break;
                        }
                    }
                }
                hub.update_spec_ring_status(path_str.clone(), false, reader.overruns());
                tokio::time::sleep(Duration::from_millis(250)).await;
            }
            Err(e) => {
                debug!(path = %path_str, error = %e, "BSPEC v1 ring not ready yet; retrying");
                hub.update_spec_ring_status(path_str.clone(), false, 0);
                tokio::time::sleep(Duration::from_secs(2)).await;
            }
        }
    }
}

#[inline]
fn read_u32_le(slice: &[u8], off: usize) -> u32 {
    u32::from_le_bytes(slice[off..off + 4].try_into().unwrap())
}

#[inline]
fn read_u64_le(slice: &[u8], off: usize) -> u64 {
    u64::from_le_bytes(slice[off..off + 8].try_into().unwrap())
}

#[inline]
fn load_atomic_u64(slice: &[u8], off: usize) -> u64 {
    debug_assert!(off % 8 == 0 && off + 8 <= slice.len());
    // SAFETY: `off` is 8-byte aligned and bounds-checked within the page-aligned mmap region.
    let ptr = unsafe { slice.as_ptr().add(off) as *const AtomicU64 };
    unsafe { (*ptr).load(Ordering::Acquire) }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::types::SYSTEM_PROGRAM_ID;
    use std::io::{Seek, Write};
    use tempfile::NamedTempFile;

    struct TestSpecRingWriter {
        buf: Vec<u8>,
        mcache_entries: usize,
        dcache_offset: usize,
        dcache_size: usize,
        write_seq: u64,
        dcache_head: usize,
    }

    impl TestSpecRingWriter {
        fn new(magic: u32, version: u32, mcache_entries: usize, dcache_size: usize, epoch: u64) -> Self {
            let dcache_offset = BSPEC_RING_HEADER_BYTES + mcache_entries * BSPEC_MCACHE_ENTRY_BYTES;
            let mut buf = vec![0u8; dcache_offset + dcache_size];
            buf[0..4].copy_from_slice(&magic.to_le_bytes());
            buf[4..8].copy_from_slice(&version.to_le_bytes());
            buf[8..12].copy_from_slice(&(mcache_entries as u32).to_le_bytes());
            buf[12..16].copy_from_slice(&(dcache_size as u32).to_le_bytes());
            buf[32..40].copy_from_slice(&epoch.to_le_bytes());
            Self {
                buf,
                mcache_entries,
                dcache_offset,
                dcache_size,
                write_seq: 0,
                dcache_head: 0,
            }
        }

        fn publish(&mut self, frame: &SpecFrame) {
            let encoded = encode_spec_frame(frame);
            let aligned = (encoded.len() + 7) & !7;
            if self.dcache_head + aligned > self.dcache_size {
                self.dcache_head = 0;
            }
            let off = self.dcache_head;
            self.buf[self.dcache_offset + off..self.dcache_offset + off + encoded.len()]
                .copy_from_slice(&encoded);

            let (kind, slot) = match frame {
                SpecFrame::Delta(d) => (BSPEC_KIND_DELTA as u32, d.slot),
                SpecFrame::Rollback(r) => (BSPEC_KIND_ROLLBACK as u32, r.slot),
            };
            let seq = self.write_seq;
            let mask = (self.mcache_entries - 1) as u64;
            let moff = BSPEC_MCACHE_OFFSET + ((seq & mask) as usize) * BSPEC_MCACHE_ENTRY_BYTES;
            self.buf[moff..moff + 8].copy_from_slice(&(seq * 2 + 2).to_le_bytes());
            self.buf[moff + 8..moff + 12].copy_from_slice(&kind.to_le_bytes());
            self.buf[moff + 12..moff + 16].copy_from_slice(&(encoded.len() as u32).to_le_bytes());
            self.buf[moff + 16..moff + 24].copy_from_slice(&(off as u64).to_le_bytes());
            self.buf[moff + 24..moff + 32].copy_from_slice(&slot.to_le_bytes());
            self.buf[moff + 32..moff + 40].copy_from_slice(&999_000u64.to_le_bytes());

            self.dcache_head = off + aligned;
            self.write_seq += 1;
            self.buf[16..24].copy_from_slice(&self.write_seq.to_le_bytes());
            self.buf[24..32].copy_from_slice(&(self.dcache_head as u64).to_le_bytes());
        }

        fn write_to(&self, f: &mut NamedTempFile) {
            f.as_file().set_len(0).unwrap();
            f.rewind().unwrap();
            f.write_all(&self.buf).unwrap();
            f.flush().unwrap();
        }
    }

    #[test]
    fn bspec_v1_ring_matches_svm_bank_blood_wire_layout_51_byte_rollback_and_bshm_v3_header() {
        let mut tmp = NamedTempFile::new().unwrap();
        // Exact BSHM v3 header written by `svm/line.blood::SpecShmWriter`!
        let mut w = TestSpecRingWriter::new(SHM_MAGIC, SHM_VERSION, 256, 4096, 0x1122_3344_5566_7788);

        let delta = SpecFrame::Delta(SpecDeltaFrame {
            slot: 487_900_100,
            parent_slot: 487_900_099,
            set_idx: 3,
            flags: 0x05,
            fec_done_ns: 1_000_000,
            svm_done_ns: 1_450_000,
            txs: vec![SpecTxDelta {
                signature: [0xAB; 64],
                outcome: SpecTxOutcome::Ok,
                compute_units: 42_500,
                logs: vec![
                    "Program 11111111111111111111111111111111 invoke [1]".to_string(),
                    "Program 11111111111111111111111111111111 success".to_string(),
                ],
                mentions: vec![SYSTEM_PROGRAM_ID],
            }],
            accounts: vec![SpecAccountDelta {
                pubkey: [0x33; 32],
                owner: [0x44; 32],
                lamports: 987_654_321,
                executable: false,
                data: vec![1, 2, 3, 4, 5, 6, 7, 8],
            }],
        });
        let rollback = SpecFrame::Rollback(SpecRollbackFrame {
            slot: 487_900_100,
            parent_slot: 487_900_099,
            set_idx: 3,
            flags: 7,
            fec_done_ns: 1_000_000,
            svm_done_ns: 1_600_000,
            reason: 7,
        });

        // Verify exact 51-byte SpecRollback frame length matching `svm/spec_tests.blood`!
        let rb_bytes = encode_spec_frame(&rollback);
        assert_eq!(rb_bytes.len(), 51);
        assert_eq!(&rb_bytes[0..4], b"BSPC");
        assert_eq!(rb_bytes[4], 1);
        assert_eq!(rb_bytes[5], 2);

        w.publish(&delta);
        w.publish(&rollback);
        w.write_to(&mut tmp);

        let mut reader = SpecShmReader::open(tmp.path(), true).unwrap();
        assert_eq!(reader.writer_epoch(), 0x1122_3344_5566_7788);

        let f0 = reader.try_pop().unwrap().unwrap();
        assert_eq!(f0.seq, 0);
        assert_eq!(f0.frame, delta);

        let f1 = reader.try_pop().unwrap().unwrap();
        assert_eq!(f1.seq, 1);
        assert_eq!(f1.frame, rollback);

        assert!(reader.try_pop().unwrap().is_none());
        assert_eq!(reader.overruns(), 0);

        // Odd seqlock (write-in-progress) is ignored without advancing seq.
        w.publish(&rollback);
        let moff2 = BSPEC_MCACHE_OFFSET + 2 * BSPEC_MCACHE_ENTRY_BYTES;
        w.buf[moff2..moff2 + 8].copy_from_slice(&5u64.to_le_bytes()); // odd
        w.write_to(&mut tmp);
        assert!(reader.try_pop().unwrap().is_none());
        assert_eq!(reader.next_seq(), 2);

        // Epoch change resets reader cleanly to new write_seq.
        w.buf[32..40].copy_from_slice(&0x9999u64.to_le_bytes());
        w.buf[16..24].copy_from_slice(&10u64.to_le_bytes());
        w.write_to(&mut tmp);
        assert!(reader.try_pop().unwrap().is_none());
        assert_eq!(reader.writer_epoch(), 0x9999);
        assert_eq!(reader.next_seq(), 10);
    }

    #[tokio::test]
    async fn run_spec_shm_loop_noops_gracefully_when_ring_absent() {
        let hub = Arc::new(SubscriptionHub::new());
        let shutdown = Arc::new(AtomicBool::new(false));
        let missing = PathBuf::from("/tmp/definitely-does-not-exist-blood-spec-v1.ring");

        let hub_c = Arc::clone(&hub);
        let sd_c = Arc::clone(&shutdown);
        let handle = tokio::spawn(run_spec_shm_loop(hub_c, missing, sd_c));
        tokio::time::sleep(Duration::from_millis(50)).await;
        let status = hub.spec_status_snapshot();
        assert!(!status.connected);
        assert_eq!(status.rocksdb_writes, 0);
        assert_eq!(status.deltas_received, 0);

        shutdown.store(true, Ordering::Release);
        handle.abort();
        let _ = handle.await;
    }

    #[test]
    fn tdd_4c_bspec_v1_decodes_three_state_status_byte_0_unknown_1_ok_2_failed() {
        let mut wire = Vec::new();
        wire.extend_from_slice(BSPEC_MAGIC_BYTES);
        wire.push(BSPEC_VERSION);
        wire.push(BSPEC_KIND_DELTA);
        wire.extend_from_slice(&500_000u64.to_le_bytes()); // slot
        wire.extend_from_slice(&499_999u64.to_le_bytes()); // parent
        wire.extend_from_slice(&0u32.to_le_bytes()); // set_idx
        wire.push(0); // flags
        wire.extend_from_slice(&1_000u64.to_le_bytes()); // fec_done_ns
        wire.extend_from_slice(&2_000u64.to_le_bytes()); // svm_done_ns
        wire.extend_from_slice(&3u32.to_le_bytes()); // 3 txs

        // tx 0: status = 0 (Unknown — not executed / unsure)
        wire.extend_from_slice(&[0x10u8; 64]);
        wire.push(0);
        wire.extend_from_slice(&0u64.to_le_bytes());
        wire.extend_from_slice(&0u32.to_le_bytes());

        // tx 1: status = 1 (Ok — executed & succeeded)
        let ok_log = b"Program 11111111111111111111111111111111 consumed 150 of 200000 compute units";
        wire.extend_from_slice(&[0x20u8; 64]);
        wire.push(1);
        wire.extend_from_slice(&150u64.to_le_bytes());
        wire.extend_from_slice(&(ok_log.len() as u32).to_le_bytes());
        wire.extend_from_slice(ok_log);

        // tx 2: status = 2 (Failed — executed & failed with real SVM error)
        let fail_log = b"Program 11111111111111111111111111111111 failed: custom program error: 0x1";
        wire.extend_from_slice(&[0x30u8; 64]);
        wire.push(2);
        wire.extend_from_slice(&900u64.to_le_bytes());
        wire.extend_from_slice(&(fail_log.len() as u32).to_le_bytes());
        wire.extend_from_slice(fail_log);

        wire.extend_from_slice(&0u32.to_le_bytes()); // 0 accounts

        let frame = decode_spec_frame(&wire)
            .expect("BSPEC v1 MUST decode 3-state status bytes 0=Unknown, 1=Ok, 2=Failed");
        let SpecFrame::Delta(delta) = frame else {
            panic!("expected SpecFrame::Delta");
        };
        assert_eq!(delta.txs.len(), 3);
        assert_eq!(delta.txs[0].outcome, SpecTxOutcome::Unknown);
        assert!(!delta.txs[0].outcome.is_verified());
        assert_eq!(delta.txs[0].outcome.as_str(), "unknown");

        assert_eq!(delta.txs[1].outcome, SpecTxOutcome::Ok);
        assert!(delta.txs[1].outcome.is_verified());
        assert_eq!(delta.txs[1].outcome.as_str(), "ok");

        assert_eq!(
            delta.txs[2].outcome,
            SpecTxOutcome::Failed(Some("custom program error: 0x1".to_string()))
        );
        assert!(delta.txs[2].outcome.is_verified());
        assert_eq!(delta.txs[2].outcome.as_str(), "failed");

        // Roundtrip encode -> decode preserves all 3 states cleanly.
        let reencoded = encode_spec_frame(&SpecFrame::Delta(delta.clone()));
        assert_eq!(decode_spec_frame(&reencoded).unwrap(), SpecFrame::Delta(delta));

        // Status byte > 2 MUST be rejected cleanly.
        let mut bad = wire.clone();
        bad[47 + 64] = 3;
        assert!(decode_spec_frame(&bad).is_err());
    }
}
