//! Zero-copy `/dev/shm` `BSHM` v3 SPMC seqlock reader matching `node/shm_ring.blood`.
//!
//! Maps `/dev/shm/bloodclient/btap-v3.ring` read-only via `memmap2` and decodes `BTAP` v1/v2/v3
//! frames (`Block`, `EARLY_SLOT`, `EARLY_BATCH`, `EARLY_ENTRIES`, `SLOT_ABORT`, `BLOCK_PROOF`)
//! directly out of shared RAM with sub-50us latency and zero kernel socket copies. Falls back
//! cleanly to TCP `/tap` if unset or absent.

use crate::tap::{try_decode_btap_v2_frame, BtapFrame};
use anyhow::{anyhow, bail, Context, Result};
use bytes::BytesMut;
use memmap2::{Mmap, MmapOptions};
use std::fs::File;
use std::path::{Path, PathBuf};
use std::sync::atomic::{fence, AtomicU64, Ordering};
use std::time::{Duration, Instant};

pub const SHM_MAGIC: u32 = 0x4d48_5342; // "BSHM" little-endian
pub const SHM_VERSION: u32 = 3;
pub const SHM_HEADER_BYTES: usize = 64;
pub const SHM_MCACHE_ENTRIES: usize = 256;
pub const SHM_MCACHE_MASK: u64 = 255;
pub const SHM_MCACHE_ENTRY_BYTES: usize = 64;
pub const SHM_MCACHE_OFFSET: usize = 64;
pub const SHM_DCACHE_OFFSET: usize =
    SHM_HEADER_BYTES + SHM_MCACHE_ENTRIES * SHM_MCACHE_ENTRY_BYTES;

/// One decoded frame popped from the shared-memory `BSHM` v3 ring.
#[derive(Debug)]
pub struct ShmPoppedFrame {
    pub seq: u64,
    #[allow(dead_code)]
    pub frame_type: u32,
    #[allow(dead_code)]
    pub slot: u64,
    #[allow(dead_code)]
    pub written_ns: u64,
    pub frame: BtapFrame,
}

/// Lock-free read-only consumer for Blood Node's `/dev/shm` `BSHM` v3 SPMC ring.
pub struct ShmTapReader {
    path: PathBuf,
    mmap: Mmap,
    dcache_size: usize,
    writer_epoch: u64,
    next_seq: u64,
    overruns: u64,
    #[cfg(unix)]
    file_ino: u64,
    last_stat_check: Instant,
}

impl ShmTapReader {
    /// Opens and validates an existing `BSHM` v3 ring file read-only, positioning `next_seq`
    /// at the current live tail (`write_seq`) unless `from_zero` is true (used in tests).
    pub fn open(path: impl AsRef<Path>, from_zero: bool) -> Result<Self> {
        let path = path.as_ref().to_path_buf();
        let file = File::open(&path)
            .with_context(|| format!("failed to open BSHM v3 ring {}", path.display()))?;
        #[cfg(unix)]
        let file_ino = {
            use std::os::unix::fs::MetadataExt;
            file.metadata()?.ino()
        };
        let mmap = unsafe { MmapOptions::new().map(&file) }
            .with_context(|| format!("failed to mmap BSHM v3 ring {}", path.display()))?;

        if mmap.len() < SHM_DCACHE_OFFSET {
            bail!(
                "BSHM ring too small: {} bytes (need >= {})",
                mmap.len(),
                SHM_DCACHE_OFFSET
            );
        }

        let magic = read_u32_le(&mmap, 0);
        let version = read_u32_le(&mmap, 4);
        let mcache_entries = read_u32_le(&mmap, 8) as usize;
        let dcache_size = read_u32_le(&mmap, 12) as usize;
        if magic != SHM_MAGIC || version != SHM_VERSION {
            bail!("invalid BSHM header magic=0x{magic:08x} version={version}");
        }
        if mcache_entries != SHM_MCACHE_ENTRIES {
            bail!("unexpected BSHM mcache_entries={mcache_entries} (want {SHM_MCACHE_ENTRIES})");
        }
        if dcache_size == 0 || SHM_DCACHE_OFFSET + dcache_size > mmap.len() {
            bail!(
                "invalid BSHM dcache_size={dcache_size} for mmap len={}",
                mmap.len()
            );
        }

        let write_seq = load_atomic_u64(&mmap, 16);
        let writer_epoch = load_atomic_u64(&mmap, 32);
        let next_seq = if from_zero { 0 } else { write_seq };

        Ok(Self {
            path,
            mmap,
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

    /// Periodically checks whether the underlying file inode was replaced (e.g., node restart).
    pub fn check_replaced(&mut self) -> Result<bool> {
        if self.last_stat_check.elapsed() < Duration::from_millis(500) {
            return Ok(false);
        }
        self.last_stat_check = Instant::now();
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt;
            let meta = std::fs::metadata(&self.path)
                .with_context(|| format!("BSHM ring vanished at {}", self.path.display()))?;
            if meta.ino() != self.file_ino {
                return Ok(true);
            }
        }
        Ok(false)
    }

    /// Non-blocking seqlock pop of the next published `BtapFrame`.
    /// Returns `Ok(None)` when caught up or if the current slot is mid-write (odd seqlock).
    pub fn try_pop(&mut self) -> Result<Option<ShmPoppedFrame>> {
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

        // If writer lapped more than one full mcache ring, jump safely to oldest live entry.
        if write_seq - self.next_seq > SHM_MCACHE_ENTRIES as u64 {
            let skipped = (write_seq - self.next_seq) - SHM_MCACHE_ENTRIES as u64;
            self.overruns += skipped;
            self.next_seq = write_seq - SHM_MCACHE_ENTRIES as u64;
        }

        let seq = self.next_seq;
        let idx = (seq & SHM_MCACHE_MASK) as usize;
        let moff = SHM_MCACHE_OFFSET + idx * SHM_MCACHE_ENTRY_BYTES;
        let want_lock = seq * 2 + 2;

        let s1 = load_atomic_u64(&self.mmap, moff);
        if s1 != want_lock {
            if s1 > want_lock {
                // Slot already overwritten by a newer lap.
                self.overruns += 1;
                self.next_seq = load_atomic_u64(&self.mmap, 16);
            }
            return Ok(None);
        }

        let frame_type = read_u32_le(&self.mmap, moff + 8);
        let frame_len = read_u32_le(&self.mmap, moff + 12) as usize;
        let dcache_off = read_u64_le(&self.mmap, moff + 16) as usize;
        let slot = read_u64_le(&self.mmap, moff + 24);
        let written_ns = read_u64_le(&self.mmap, moff + 32);

        if frame_len == 0 || dcache_off.checked_add(frame_len).is_none_or(|e| e > self.dcache_size) {
            self.overruns += 1;
            self.next_seq = seq + 1;
            return Ok(None);
        }

        let start = SHM_DCACHE_OFFSET + dcache_off;
        let mut buf = BytesMut::with_capacity(frame_len);
        buf.extend_from_slice(&self.mmap[start..start + frame_len]);

        // Acquire barrier before re-reading seqlock to guarantee payload copy wasn't torn.
        fence(Ordering::Acquire);
        let s2 = load_atomic_u64(&self.mmap, moff);
        if s2 != want_lock {
            self.overruns += 1;
            self.next_seq = load_atomic_u64(&self.mmap, 16);
            return Ok(None);
        }

        self.next_seq = seq + 1;
        let frame = try_decode_btap_v2_frame(&mut buf)?
            .ok_or_else(|| anyhow!("incomplete BTAP frame in BSHM ring at seq {seq}"))?;
        Ok(Some(ShmPoppedFrame {
            seq,
            frame_type,
            slot,
            written_ns,
            frame,
        }))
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
    use crate::tap::{
        BTAP_MAGIC, BTAP_TYPE_BLOCK_PROOF, BTAP_TYPE_EARLY_BATCH, BTAP_TYPE_EARLY_ENTRIES,
        BTAP_TYPE_EARLY_SLOT, BTAP_TYPE_SLOT_ABORT, BTAP_VERSION,
    };
    use std::io::Write;
    use tempfile::NamedTempFile;

    struct TestShmWriter {
        buf: Vec<u8>,
        dcache_size: usize,
        write_seq: u64,
        dcache_head: usize,
    }

    impl TestShmWriter {
        fn new(dcache_size: usize, epoch: u64) -> Self {
            let mut buf = vec![0u8; SHM_DCACHE_OFFSET + dcache_size];
            buf[0..4].copy_from_slice(&SHM_MAGIC.to_le_bytes());
            buf[4..8].copy_from_slice(&SHM_VERSION.to_le_bytes());
            buf[8..12].copy_from_slice(&(SHM_MCACHE_ENTRIES as u32).to_le_bytes());
            buf[12..16].copy_from_slice(&(dcache_size as u32).to_le_bytes());
            buf[32..40].copy_from_slice(&epoch.to_le_bytes());
            Self {
                buf,
                dcache_size,
                write_seq: 0,
                dcache_head: 0,
            }
        }

        fn publish(&mut self, frame_type: u32, slot: u64, frame: &[u8]) {
            let aligned = (frame.len() + 7) & !7;
            if self.dcache_head + aligned > self.dcache_size {
                self.dcache_head = 0;
            }
            let off = self.dcache_head;
            self.buf[SHM_DCACHE_OFFSET + off..SHM_DCACHE_OFFSET + off + frame.len()]
                .copy_from_slice(frame);

            let seq = self.write_seq;
            let moff = SHM_MCACHE_OFFSET + ((seq & SHM_MCACHE_MASK) as usize) * SHM_MCACHE_ENTRY_BYTES;
            self.buf[moff..moff + 8].copy_from_slice(&(seq * 2 + 2).to_le_bytes());
            self.buf[moff + 8..moff + 12].copy_from_slice(&frame_type.to_le_bytes());
            self.buf[moff + 12..moff + 16].copy_from_slice(&(frame.len() as u32).to_le_bytes());
            self.buf[moff + 16..moff + 24].copy_from_slice(&(off as u64).to_le_bytes());
            self.buf[moff + 24..moff + 32].copy_from_slice(&slot.to_le_bytes());
            self.buf[moff + 32..moff + 40].copy_from_slice(&123_456u64.to_le_bytes());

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

    use std::io::Seek;

    fn make_early_slot(slot: u64, parent: u64) -> Vec<u8> {
        let mut out = Vec::with_capacity(25);
        out.extend_from_slice(BTAP_MAGIC);
        out.extend_from_slice(&17u32.to_le_bytes());
        out.push(BTAP_TYPE_EARLY_SLOT);
        out.extend_from_slice(&slot.to_le_bytes());
        out.extend_from_slice(&parent.to_le_bytes());
        out
    }

    fn make_early_batch(slot: u64, parent: u64, set_idx: u32, tx: &[u8]) -> Vec<u8> {
        let payload_len = (25 + 4 + tx.len()) as u32;
        let mut out = Vec::with_capacity(8 + payload_len as usize);
        out.extend_from_slice(BTAP_MAGIC);
        out.extend_from_slice(&payload_len.to_le_bytes());
        out.push(BTAP_TYPE_EARLY_BATCH);
        out.extend_from_slice(&slot.to_le_bytes());
        out.extend_from_slice(&parent.to_le_bytes());
        out.extend_from_slice(&set_idx.to_le_bytes());
        out.extend_from_slice(&1u32.to_le_bytes());
        out.extend_from_slice(&(tx.len() as u32).to_le_bytes());
        out.extend_from_slice(tx);
        out
    }

    fn make_block(slot: u64, parent: u64, bh: [u8; 32]) -> Vec<u8> {
        let mut out = Vec::with_capacity(69);
        out.extend_from_slice(BTAP_MAGIC);
        out.extend_from_slice(&61u32.to_le_bytes());
        out.push(BTAP_VERSION);
        out.extend_from_slice(&slot.to_le_bytes());
        out.extend_from_slice(&parent.to_le_bytes());
        out.extend_from_slice(&1_798_585_000i64.to_le_bytes());
        out.extend_from_slice(&bh);
        out.extend_from_slice(&0u32.to_le_bytes());
        out
    }

    #[test]
    fn shm_tap_reader_decodes_early_slot_early_batch_block_and_wraparound() {
        let mut tmp = NamedTempFile::new().unwrap();
        let mut w = TestShmWriter::new(256, 0xabcd_1234_5678_9999);
        w.publish(BTAP_TYPE_EARLY_SLOT as u32, 500, &make_early_slot(500, 499));
        let tx_payload = vec![0x77u8; 140];
        w.publish(
            BTAP_TYPE_EARLY_BATCH as u32,
            500,
            &make_early_batch(500, 499, 2, &tx_payload),
        );
        w.write_to(&mut tmp);

        let mut r = ShmTapReader::open(tmp.path(), true).unwrap();
        assert_eq!(r.writer_epoch(), 0xabcd_1234_5678_9999);

        let f0 = r.try_pop().unwrap().unwrap();
        assert_eq!(f0.seq, 0);
        assert_eq!(
            f0.frame,
            BtapFrame::EarlySlot {
                slot: 500,
                parent_slot: 499
            }
        );

        let f1 = r.try_pop().unwrap().unwrap();
        assert_eq!(f1.seq, 1);
        match f1.frame {
            BtapFrame::EarlyBatch {
                slot,
                set_idx,
                raw_txs,
                ..
            } => {
                assert_eq!(slot, 500);
                assert_eq!(set_idx, 2);
                assert_eq!(raw_txs, vec![tx_payload]);
            }
            other => panic!("unexpected frame: {other:?}"),
        }

        // Now publish seq 2 which forces dcache wrap-around back to offset 0 in the 256B ring.
        w.publish(BTAP_VERSION as u32, 500, &make_block(500, 499, [0xAA; 32]));
        w.write_to(&mut tmp);

        let f2 = r.try_pop().unwrap().unwrap();
        assert_eq!(f2.seq, 2);
        match f2.frame {
            BtapFrame::Block(b) => {
                assert_eq!(b.slot, 500);
                assert_eq!(b.parent_slot, 499);
                assert_eq!(b.blockhash, [0xAA; 32]);
            }
            other => panic!("unexpected frame: {other:?}"),
        }

        assert!(r.try_pop().unwrap().is_none());
        assert_eq!(r.overruns(), 0);
    }

    #[test]
    fn shm_tap_reader_ignores_odd_seqlock_and_resets_on_epoch_change() {
        let mut tmp = NamedTempFile::new().unwrap();
        let mut w = TestShmWriter::new(512, 1);
        w.publish(BTAP_TYPE_EARLY_SLOT as u32, 10, &make_early_slot(10, 9));
        // Corrupt entry 0 seqlock to odd (1 = write-in-progress).
        w.buf[SHM_MCACHE_OFFSET..SHM_MCACHE_OFFSET + 8].copy_from_slice(&1u64.to_le_bytes());
        w.write_to(&mut tmp);

        let mut r = ShmTapReader::open(tmp.path(), true).unwrap();
        assert!(r.try_pop().unwrap().is_none());
        assert_eq!(r.next_seq(), 0);

        // Simulate writer restart with new epoch = 2 and write_seq = 5.
        w.buf[32..40].copy_from_slice(&2u64.to_le_bytes());
        w.buf[16..24].copy_from_slice(&5u64.to_le_bytes());
        w.write_to(&mut tmp);
        let mut r2 = ShmTapReader::open(tmp.path(), true).unwrap();
        // Force epoch mismatch on existing reader instance.
        r2.writer_epoch = 1;
        assert!(r2.try_pop().unwrap().is_none());
        assert_eq!(r2.writer_epoch(), 2);
        assert_eq!(r2.next_seq(), 5);
    }

    #[test]
    fn shm_tap_reader_decodes_bshm_v3_early_entries_and_slot_abort() {
        let mut tmp = NamedTempFile::new().unwrap();
        let mut w = TestShmWriter::new(1024, 0xfeed_face);

        let entries = vec![0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00];
        let mut ee_frame = Vec::new();
        let payload_len = (46 + entries.len()) as u32;
        ee_frame.extend_from_slice(BTAP_MAGIC);
        ee_frame.extend_from_slice(&payload_len.to_le_bytes());
        ee_frame.push(BTAP_TYPE_EARLY_ENTRIES);
        ee_frame.extend_from_slice(&700u64.to_le_bytes());
        ee_frame.extend_from_slice(&699u64.to_le_bytes());
        ee_frame.extend_from_slice(&0u32.to_le_bytes());
        ee_frame.extend_from_slice(&1u32.to_le_bytes());
        ee_frame.push(0b101);
        ee_frame.extend_from_slice(&100_000u64.to_le_bytes());
        ee_frame.extend_from_slice(&250_000u64.to_le_bytes());
        ee_frame.extend_from_slice(&(entries.len() as u32).to_le_bytes());
        ee_frame.extend_from_slice(&entries);

        let mut abort_frame = Vec::new();
        abort_frame.extend_from_slice(BTAP_MAGIC);
        abort_frame.extend_from_slice(&18u32.to_le_bytes());
        abort_frame.push(BTAP_TYPE_SLOT_ABORT);
        abort_frame.extend_from_slice(&701u64.to_le_bytes());
        abort_frame.extend_from_slice(&700u64.to_le_bytes());
        abort_frame.push(2u8);

        w.publish(BTAP_TYPE_EARLY_ENTRIES as u32, 700, &ee_frame);
        w.publish(BTAP_TYPE_SLOT_ABORT as u32, 701, &abort_frame);
        w.write_to(&mut tmp);

        let mut r = ShmTapReader::open(tmp.path(), true).unwrap();
        let p0 = r.try_pop().unwrap().unwrap();
        assert_eq!(p0.frame_type, BTAP_TYPE_EARLY_ENTRIES as u32);
        assert_eq!(
            p0.frame,
            BtapFrame::EarlyEntries {
                slot: 700,
                parent_slot: 699,
                from_set: 0,
                to_set: 1,
                flags: 0b101,
                first_shred_ns: 100_000,
                fec_done_ns: 250_000,
                entries_bytes: entries,
            }
        );

        let p1 = r.try_pop().unwrap().unwrap();
        assert_eq!(p1.frame_type, BTAP_TYPE_SLOT_ABORT as u32);
        assert_eq!(
            p1.frame,
            BtapFrame::SlotAbort {
                slot: 701,
                parent_slot: 700,
                reason: 2,
            }
        );
        assert_eq!(r.overruns(), 0);
    }

    #[test]
    fn shm_tap_reader_decodes_bshm_v3_block_proof_frame() {
        let mut tmp = NamedTempFile::new().unwrap();
        let mut w = TestShmWriter::new(1024, 0xbeef_cafe);

        let mut payload = Vec::new();
        payload.push(BTAP_TYPE_BLOCK_PROOF);
        payload.extend_from_slice(&888_001u64.to_le_bytes());
        payload.extend_from_slice(&888_000u64.to_le_bytes());
        payload.extend_from_slice(&1_770_000_000_000u64.to_le_bytes());
        payload.extend_from_slice(&99u64.to_le_bytes());
        payload.extend_from_slice(&[0x11u8; 32]); // leader
        payload.extend_from_slice(&[0x22u8; 32]); // block_id
        payload.extend_from_slice(&[0x33u8; 32]); // bank_hash
        payload.extend_from_slice(&[0x44u8; 32]); // last_blockhash
        payload.extend_from_slice(&1u32.to_le_bytes()); // fec_count
        payload.extend_from_slice(&[0x55u8; 32]); // fec_root
        payload.extend_from_slice(&[0x66u8; 64]); // fec_seal

        let mut frame = Vec::with_capacity(8 + payload.len());
        frame.extend_from_slice(BTAP_MAGIC);
        frame.extend_from_slice(&(payload.len() as u32).to_le_bytes());
        frame.extend_from_slice(&payload);

        w.publish(BTAP_TYPE_BLOCK_PROOF as u32, 888_001, &frame);
        w.write_to(&mut tmp);

        let mut r = ShmTapReader::open(tmp.path(), true).unwrap();
        let popped = r.try_pop().unwrap().unwrap();
        assert_eq!(popped.frame_type, BTAP_TYPE_BLOCK_PROOF as u32);
        match popped.frame {
            BtapFrame::BlockProof(proof) => {
                assert_eq!(proof.slot, 888_001);
                assert_eq!(proof.parent_slot, 888_000);
                assert_eq!(proof.sig_count, 99);
                assert_eq!(proof.block_id, [0x22u8; 32]);
                assert_eq!(proof.bank_hash, [0x33u8; 32]);
                assert_eq!(proof.fec_sets.len(), 1);
                assert_eq!(proof.fec_sets[0].fec_root, [0x55u8; 32]);
                assert_eq!(proof.fec_sets[0].fec_seal, [0x66u8; 64]);
            }
            other => panic!("expected BlockProof, got {other:?}"),
        }
        assert_eq!(r.overruns(), 0);
    }
}
