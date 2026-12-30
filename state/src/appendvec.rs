//! Real Solana / Agave mainnet AppendVec binary parser (`accounts/<slot>.<id>`).
//!
//! Verified against `anza-xyz/agave` (`accounts-db/src/append_vec.rs` and `append_vec/meta.rs`):
//! Every stored account entry begins at an 8-byte aligned offset with a 136-byte fixed header
//! (`STORE_META_OVERHEAD`), followed by `data_len` bytes of account payload and 0..7 bytes of
//! zero padding up to the next 8-byte boundary:
//!
//! ```text
//! Offset   Size   Field (little-endian)
//! 0..8        8   StoredMeta.write_version_obsolete: u64
//! 8..16       8   StoredMeta.data_len: u64
//! 16..48     32   StoredMeta.pubkey: [u8; 32]
//! 48..56      8   AccountMeta.lamports: u64
//! 56..64      8   AccountMeta.rent_epoch: u64
//! 64..96     32   AccountMeta.owner: [u8; 32]
//! 96..97      1   AccountMeta.executable: bool (0 or 1)
//! 97..104     7   AccountMeta #[repr(C)] alignment padding
//! 104..136   32   ObsoleteAccountHash: [u8; 32] (zeroed in Agave 2.x/3.x)
//! 136..136+N  N   account data payload (N = data_len <= 10 MiB)
//! +pad     0..7   zero padding to next 8-byte boundary
//! ```

use crate::types::StoredAccount;
use std::io::{self, Read};

/// Fixed metadata header size in Solana / Agave AppendVec files (`48 + 56 + 32 = 136` bytes).
pub const STORE_META_OVERHEAD: usize = 136;

/// AppendVec records are 8-byte aligned (`APPEND_VEC_OFFSET_ALIGNMENT`).
pub const APPEND_VEC_ALIGNMENT: usize = 8;

/// Solana protocol `MAX_PERMITTED_DATA_LENGTH` (10 MiB).
pub const MAX_ACCOUNT_DATA_LEN: usize = 10 * 1024 * 1024;

const OFF_WRITE_VERSION: usize = 0;
const OFF_DATA_LEN: usize = 8;
const OFF_PUBKEY: usize = 16;
const OFF_LAMPORTS: usize = 48;
const OFF_RENT_EPOCH: usize = 56;
const OFF_OWNER: usize = 64;
const OFF_EXECUTABLE: usize = 96;

/// Parsed 136-byte fixed header of a single AppendVec record.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct AppendVecHeader {
    pub write_version_obsolete: u64,
    pub data_len: usize,
    pub pubkey: [u8; 32],
    pub lamports: u64,
    pub rent_epoch: u64,
    pub owner: [u8; 32],
    pub executable: bool,
}

/// Summary statistics from scanning one AppendVec file.
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub struct AppendVecParseReport {
    pub accounts_parsed: u64,
    pub bytes_consumed: u64,
    pub stopped_at_zero_padding: bool,
    pub stopped_at_invalid_record: bool,
}

/// Outcome of decoding a 136-byte AppendVec header block.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum HeaderDecode {
    Record(AppendVecHeader),
    ZeroPadding,
    Invalid,
}

/// Rounds `size` up to the next multiple of `APPEND_VEC_ALIGNMENT` (8 bytes).
#[inline(always)]
pub const fn align_up_8(size: usize) -> usize {
    (size + (APPEND_VEC_ALIGNMENT - 1)) & !(APPEND_VEC_ALIGNMENT - 1)
}

/// Computes the total on-disk aligned footprint of an AppendVec record with `data_len` bytes.
#[inline(always)]
pub const fn calculate_stored_size(data_len: usize) -> usize {
    align_up_8(STORE_META_OVERHEAD + data_len)
}

/// The rent epoch as Agave has it. Nobody pays rent any more, and it is not in the hash of the bank, so
/// some validators write 0 into their snapshots where the others have `u64::MAX`.
pub fn rent_epoch(stored: u64) -> u64 {
    match stored {
        0 => u64::MAX,
        epoch => epoch,
    }
}

#[inline]
fn decode_header(hdr: &[u8; STORE_META_OVERHEAD]) -> HeaderDecode {
    let write_version_obsolete =
        u64::from_le_bytes(hdr[OFF_WRITE_VERSION..OFF_WRITE_VERSION + 8].try_into().unwrap());
    let data_len_u64 =
        u64::from_le_bytes(hdr[OFF_DATA_LEN..OFF_DATA_LEN + 8].try_into().unwrap());

    let mut pubkey = [0u8; 32];
    pubkey.copy_from_slice(&hdr[OFF_PUBKEY..OFF_PUBKEY + 32]);

    let lamports =
        u64::from_le_bytes(hdr[OFF_LAMPORTS..OFF_LAMPORTS + 8].try_into().unwrap());
    let rent_epoch =
        u64::from_le_bytes(hdr[OFF_RENT_EPOCH..OFF_RENT_EPOCH + 8].try_into().unwrap());

    let mut owner = [0u8; 32];
    owner.copy_from_slice(&hdr[OFF_OWNER..OFF_OWNER + 32]);

    let executable_byte = hdr[OFF_EXECUTABLE];

    // Trailing unused AppendVec capacity is zero-filled.
    // Note: SystemProgram (`[0u8; 32]`) on mainnet has non-zero lamports (1), executable = true,
    // non-zero owner (NativeLoader), and non-zero data ("system_program"), while real closed
    // tombstones have a non-zero `pubkey`, so checking all fields together never false-positives.
    if pubkey == [0u8; 32]
        && lamports == 0
        && owner == [0u8; 32]
        && data_len_u64 == 0
        && executable_byte == 0
        && rent_epoch == 0
    {
        return HeaderDecode::ZeroPadding;
    }

    // Reject corrupt headers (oversized data_len or non-boolean executable flag).
    if data_len_u64 > MAX_ACCOUNT_DATA_LEN as u64 || executable_byte > 1 {
        return HeaderDecode::Invalid;
    }

    HeaderDecode::Record(AppendVecHeader {
        write_version_obsolete,
        data_len: data_len_u64 as usize,
        pubkey,
        lamports,
        rent_epoch: self::rent_epoch(rent_epoch),
        owner,
        executable: executable_byte == 1,
    })
}

/// Parses all valid account records from an in-memory AppendVec byte buffer belonging to `slot`.
///
/// Stops cleanly at EOF, trailing zeroed AppendVec capacity, truncated records, or corrupt headers.
pub fn parse_appendvec(buf: &[u8], slot: u64) -> Vec<([u8; 32], StoredAccount)> {
    let mut out = Vec::new();
    parse_appendvec_with(buf, slot, |pubkey, acct| {
        out.push((pubkey, acct));
    });
    out
}

/// Streaming zero-copy-header scan over an in-memory AppendVec buffer, invoking `on_account`
/// for each valid record in file order.
pub fn parse_appendvec_with<F>(
    buf: &[u8],
    slot: u64,
    mut on_account: F,
) -> AppendVecParseReport
where
    F: FnMut([u8; 32], StoredAccount),
{
    scan_appendvec(buf, |_, meta, data| {
        on_account(
            meta.pubkey,
            StoredAccount {
                slot,
                lamports: meta.lamports,
                owner: meta.owner,
                executable: meta.executable,
                rent_epoch: meta.rent_epoch,
                sure: true,
                stale: false,
                data: data.to_vec(),
            },
        );
    })
}

/// The same scan without a copy: `on_record` gets the offset of each valid record, its header and its
/// data as they lie in `buf`.
pub fn scan_appendvec<F>(buf: &[u8], mut on_record: F) -> AppendVecParseReport
where
    F: FnMut(usize, &AppendVecHeader, &[u8]),
{
    let mut report = AppendVecParseReport::default();
    let mut offset: usize = 0;

    while let Some(header_end) = offset.checked_add(STORE_META_OVERHEAD) {
        if header_end > buf.len() {
            break;
        }
        let hdr: &[u8; STORE_META_OVERHEAD] = buf[offset..header_end].try_into().unwrap();
        let meta = match decode_header(hdr) {
            HeaderDecode::Record(m) => m,
            HeaderDecode::ZeroPadding => {
                report.stopped_at_zero_padding = true;
                break;
            }
            HeaderDecode::Invalid => {
                report.stopped_at_invalid_record = true;
                break;
            }
        };

        let Some(data_end) = header_end.checked_add(meta.data_len) else {
            report.stopped_at_invalid_record = true;
            break;
        };
        if data_end > buf.len() {
            report.stopped_at_invalid_record = true;
            break;
        }

        on_record(offset, &meta, &buf[header_end..data_end]);
        report.accounts_parsed += 1;

        let stored_size = calculate_stored_size(meta.data_len);
        match offset.checked_add(stored_size) {
            Some(next) if next <= buf.len() => {
                offset = next;
                report.bytes_consumed = offset as u64;
            }
            _ => {
                // Record data fit right up to EOF without trailing 8-byte alignment padding.
                report.bytes_consumed = data_end as u64;
                break;
            }
        }
    }

    report
}

/// How much of the beginning of `buf` is whole records, and whether the scan of this AppendVec ends there
/// for good (unused capacity or a broken header) instead of only for want of more bytes. A large AppendVec
/// is cut with this into pieces that can be scanned on their own.
pub fn whole_records_len(buf: &[u8]) -> (usize, bool) {
    let mut offset = 0usize;
    while offset + STORE_META_OVERHEAD <= buf.len() {
        let hdr: &[u8; STORE_META_OVERHEAD] =
            buf[offset..offset + STORE_META_OVERHEAD].try_into().unwrap();
        let HeaderDecode::Record(meta) = decode_header(hdr) else {
            return (offset, true);
        };
        let next = offset + calculate_stored_size(meta.data_len);
        if next > buf.len() {
            break;
        }
        offset = next;
    }
    (offset, false)
}

/// Streams an AppendVec directly from any `std::io::Read` (such as a `tar::Entry`) without
/// buffering the entire file in RAM — keeping peak per-file memory under `MAX_ACCOUNT_DATA_LEN`
/// (10 MiB) even for multi-gigabyte compacted AppendVecs.
///
/// Underlying I/O errors are returned as `Err(...)` (so broken network streams are never masked);
/// clean EOF, trailing zero padding, or corrupt record bounds terminate scanning gracefully.
pub fn parse_appendvec_reader<R, F>(
    reader: &mut R,
    slot: u64,
    mut on_account: F,
) -> io::Result<AppendVecParseReport>
where
    R: Read,
    F: FnMut([u8; 32], StoredAccount) -> anyhow::Result<()>,
{
    let mut report = AppendVecParseReport::default();
    let mut hdr = [0u8; STORE_META_OVERHEAD];
    let mut pad_buf = [0u8; APPEND_VEC_ALIGNMENT];

    loop {
        let read_hdr = read_exact_or_eof(reader, &mut hdr)?;
        if read_hdr < STORE_META_OVERHEAD {
            break;
        }

        let meta = match decode_header(&hdr) {
            HeaderDecode::Record(m) => m,
            HeaderDecode::ZeroPadding => {
                report.stopped_at_zero_padding = true;
                break;
            }
            HeaderDecode::Invalid => {
                report.stopped_at_invalid_record = true;
                break;
            }
        };

        let mut data = if meta.data_len == 0 {
            Vec::new()
        } else {
            vec![0u8; meta.data_len]
        };
        if !data.is_empty() {
            let read_data = read_exact_or_eof(reader, &mut data)?;
            if read_data < meta.data_len {
                report.stopped_at_invalid_record = true;
                break;
            }
        }

        let stored = StoredAccount {
            slot,
            lamports: meta.lamports,
            owner: meta.owner,
            executable: meta.executable,
            rent_epoch: meta.rent_epoch,
            sure: true,
            stale: false,
            data,
        };

        on_account(meta.pubkey, stored).map_err(|e| io::Error::other(e.to_string()))?;
        report.accounts_parsed += 1;

        let unaligned = STORE_META_OVERHEAD + meta.data_len;
        let stored_size = calculate_stored_size(meta.data_len);
        let pad_len = stored_size - unaligned;
        if pad_len > 0 {
            let read_pad = read_exact_or_eof(reader, &mut pad_buf[..pad_len])?;
            report.bytes_consumed += (unaligned + read_pad) as u64;
            if read_pad < pad_len {
                break;
            }
        } else {
            report.bytes_consumed += unaligned as u64;
        }
    }

    Ok(report)
}

/// Reads until `buf` is completely filled or clean EOF is reached, returning the number of bytes read.
/// Propagates non-`Interrupted` I/O errors immediately.
fn read_exact_or_eof<R: Read>(reader: &mut R, mut buf: &mut [u8]) -> io::Result<usize> {
    let mut total = 0usize;
    while !buf.is_empty() {
        match reader.read(buf) {
            Ok(0) => break,
            Ok(n) => {
                total += n;
                let tmp = buf;
                buf = &mut tmp[n..];
            }
            Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
            Err(e) => return Err(e),
        }
    }
    Ok(total)
}

/// Extracts `<slot>` from a snapshot tar entry path matching `accounts/<slot>.<id>`
/// (also accepting optional leading `./` or `/` and Windows `\` separators).
pub fn parse_appendvec_path_slot(path: &str) -> Option<u64> {
    let normalized = path.replace('\\', "/");
    let trimmed = normalized
        .trim_start_matches("./")
        .trim_start_matches('/');
    let rest = trimmed.strip_prefix("accounts/")?;
    if rest.is_empty() || rest.contains('/') {
        return None;
    }
    let (slot_str, id_str) = rest.split_once('.')?;
    if slot_str.is_empty() || id_str.is_empty() {
        return None;
    }
    let slot = slot_str.parse::<u64>().ok()?;
    let _id = id_str.parse::<u64>().ok()?;
    Some(slot)
}

/// Extracts the snapshot slot from a Solana snapshot filename or URL such as:
/// - `full-snapshot-312345678-AbCdEf123.tar.zst` -> `Some(312345678)`
/// - `snapshot-312345678-AbCdEf123.tar.bz2` -> `Some(312345678)`
/// - `incremental-snapshot-312300000-312345678-AbCdEf123.tar.zst` -> `Some(312345678)`
pub fn extract_snapshot_slot_from_filename(input: &str) -> Option<u64> {
    let no_query = input.split('?').next().unwrap_or(input);
    let filename = no_query.rsplit('/').next().unwrap_or(no_query);

    if let Some(rest) = filename.strip_prefix("full-snapshot-") {
        let slot_str = rest.split('-').next()?;
        return slot_str.parse::<u64>().ok();
    }
    if let Some(rest) = filename.strip_prefix("incremental-snapshot-") {
        let mut parts = rest.split('-');
        let _base_slot = parts.next()?.parse::<u64>().ok()?;
        let slot_str = parts.next()?;
        return slot_str.parse::<u64>().ok();
    }
    if let Some(rest) = filename.strip_prefix("snapshot-") {
        let slot_str = rest.split('-').next()?;
        return slot_str.parse::<u64>().ok();
    }
    None
}

/// Encodes a single account record in exact Agave AppendVec binary format (136-byte header +
/// data + 8-byte alignment zero padding). Useful for tests and fixture generation.
pub fn encode_appendvec_record(
    write_version_obsolete: u64,
    pubkey: &[u8; 32],
    lamports: u64,
    rent_epoch: u64,
    owner: &[u8; 32],
    executable: bool,
    hash: &[u8; 32],
    data: &[u8],
) -> Vec<u8> {
    let stored_size = calculate_stored_size(data.len());
    let mut out = vec![0u8; stored_size];
    out[OFF_WRITE_VERSION..OFF_WRITE_VERSION + 8]
        .copy_from_slice(&write_version_obsolete.to_le_bytes());
    out[OFF_DATA_LEN..OFF_DATA_LEN + 8].copy_from_slice(&(data.len() as u64).to_le_bytes());
    out[OFF_PUBKEY..OFF_PUBKEY + 32].copy_from_slice(pubkey);
    out[OFF_LAMPORTS..OFF_LAMPORTS + 8].copy_from_slice(&lamports.to_le_bytes());
    out[OFF_RENT_EPOCH..OFF_RENT_EPOCH + 8].copy_from_slice(&rent_epoch.to_le_bytes());
    out[OFF_OWNER..OFF_OWNER + 32].copy_from_slice(owner);
    out[OFF_EXECUTABLE] = u8::from(executable);
    out[104..136].copy_from_slice(hash);
    out[STORE_META_OVERHEAD..STORE_META_OVERHEAD + data.len()].copy_from_slice(data);
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::types::{
        parse_token_account_meta, SPL_TOKEN_PROGRAM_ID, SYSTEM_PROGRAM_ID, TOKEN_2022_PROGRAM_ID,
    };
    use std::io::Cursor;

    #[test]
    fn layout_constants_match_agave_spec() {
        assert_eq!(STORE_META_OVERHEAD, 136);
        assert_eq!(calculate_stored_size(0), 136);
        assert_eq!(calculate_stored_size(1), 144);
        assert_eq!(calculate_stored_size(7), 144);
        assert_eq!(calculate_stored_size(8), 144);
        assert_eq!(calculate_stored_size(9), 152);
        assert_eq!(calculate_stored_size(165), 304); // 136 + 165 = 301 -> aligned to 304
    }

    #[test]
    fn parse_single_record_exact_fields() {
        let pk = [0xABu8; 32];
        let owner = [0xCDu8; 32];
        let hash = [0xEFu8; 32];
        let payload = vec![1, 2, 3, 4, 5];

        let raw = encode_appendvec_record(
            42,
            &pk,
            9_876_543_210,
            612,
            &owner,
            true,
            &hash,
            &payload,
        );
        assert_eq!(raw.len(), 144); // 136 + 5 = 141 -> padded to 144

        let parsed = parse_appendvec(&raw, 315_000_000);
        assert_eq!(parsed.len(), 1);
        let (got_pk, got) = &parsed[0];
        assert_eq!(got_pk, &pk);
        assert_eq!(got.slot, 315_000_000);
        assert_eq!(got.lamports, 9_876_543_210);
        assert_eq!(got.rent_epoch, 612);
        assert_eq!(got.owner, owner);
        assert!(got.executable);
        assert!(got.sure);
        assert!(!got.stale);
        assert_eq!(got.data, payload);

        // Verify reader path produces identical results.
        let mut cursor = Cursor::new(&raw);
        let mut via_reader = Vec::new();
        let report = parse_appendvec_reader(&mut cursor, 315_000_000, |k, a| {
            via_reader.push((k, a));
            Ok(())
        })
        .unwrap();
        assert_eq!(report.accounts_parsed, 1);
        assert_eq!(report.bytes_consumed, 144);
        assert!(!report.stopped_at_zero_padding);
        assert!(!report.stopped_at_invalid_record);
        assert_eq!(via_reader, parsed);
    }

    #[test]
    fn parse_multi_record_with_odd_data_lengths_alignment() {
        let mut buf = Vec::new();
        let lengths = [0usize, 1, 3, 7, 8, 13, 165, 255];
        for (idx, &len) in lengths.iter().enumerate() {
            let mut pk = [0u8; 32];
            pk[0] = (idx + 1) as u8;
            let data: Vec<u8> = (0..len).map(|i| ((i + idx) & 0xff) as u8).collect();
            let rec = encode_appendvec_record(
                idx as u64,
                &pk,
                1_000 + idx as u64,
                100 + idx as u64,
                &SYSTEM_PROGRAM_ID,
                false,
                &[0u8; 32],
                &data,
            );
            assert_eq!(rec.len() % 8, 0);
            buf.extend_from_slice(&rec);
        }

        let parsed = parse_appendvec(&buf, 400_000_123);
        assert_eq!(parsed.len(), lengths.len());
        for (idx, &len) in lengths.iter().enumerate() {
            assert_eq!(parsed[idx].0[0], (idx + 1) as u8);
            assert_eq!(parsed[idx].1.lamports, 1_000 + idx as u64);
            assert_eq!(parsed[idx].1.rent_epoch, 100 + idx as u64);
            assert_eq!(parsed[idx].1.data.len(), len);
        }

        // Streaming reader must match slice parser identically.
        let mut cursor = Cursor::new(&buf);
        let mut streamed = Vec::new();
        let rep = parse_appendvec_reader(&mut cursor, 400_000_123, |k, a| {
            streamed.push((k, a));
            Ok(())
        })
        .unwrap();
        assert_eq!(rep.accounts_parsed, lengths.len() as u64);
        assert_eq!(streamed, parsed);
    }

    #[test]
    fn parse_stops_cleanly_at_trailing_zero_padding_but_keeps_tombstones_and_system_program() {
        let mut buf = Vec::new();

        // 1. SystemProgram itself has pubkey == [0u8; 32], non-zero lamports/owner/executable/data.
        let native_loader = [0x99u8; 32];
        buf.extend_from_slice(&encode_appendvec_record(
            0,
            &SYSTEM_PROGRAM_ID,
            1,
            0,
            &native_loader,
            true,
            &[0u8; 32],
            b"system_program",
        ));

        // 2. Closed account tombstone: non-zero pubkey, lamports == 0, owner == [0; 32], data_len == 0.
        let closed_pk = [0x77u8; 32];
        buf.extend_from_slice(&encode_appendvec_record(
            0,
            &closed_pk,
            0,
            0,
            &SYSTEM_PROGRAM_ID,
            false,
            &[0u8; 32],
            &[],
        ));

        // 3. Normal funded account after tombstone.
        let live_pk = [0x88u8; 32];
        buf.extend_from_slice(&encode_appendvec_record(
            0,
            &live_pk,
            5_000_000,
            0,
            &SYSTEM_PROGRAM_ID,
            false,
            &[0u8; 32],
            &[42u8; 11],
        ));

        // 4. 4096 bytes of trailing zero-filled unused AppendVec capacity.
        buf.extend_from_slice(&vec![0u8; 4096]);

        let mut parsed = Vec::new();
        let rep = parse_appendvec_with(&buf, 487_370_000, |k, a| parsed.push((k, a)));
        assert_eq!(rep.accounts_parsed, 3);
        assert!(rep.stopped_at_zero_padding);
        assert!(!rep.stopped_at_invalid_record);
        assert_eq!(parsed[0].0, SYSTEM_PROGRAM_ID);
        assert_eq!(parsed[0].1.data, b"system_program");
        assert_eq!(parsed[1].0, closed_pk);
        assert_eq!(parsed[1].1.lamports, 0);
        assert_eq!(parsed[2].0, live_pk);
        assert_eq!(parsed[2].1.lamports, 5_000_000);

        let mut cursor = Cursor::new(&buf);
        let mut streamed = Vec::new();
        let rep2 = parse_appendvec_reader(&mut cursor, 487_370_000, |k, a| {
            streamed.push((k, a));
            Ok(())
        })
        .unwrap();
        assert!(rep2.stopped_at_zero_padding);
        assert_eq!(streamed, parsed);
    }

    #[test]
    fn parse_spl_165_byte_and_token_2022_accounts() {
        let mint = [0x11u8; 32];
        let wallet = [0x22u8; 32];
        let spl_ata = [0x33u8; 32];
        let t22_ata = [0x44u8; 32];

        let mut spl_data = vec![0u8; 165];
        spl_data[0..32].copy_from_slice(&mint);
        spl_data[32..64].copy_from_slice(&wallet);
        spl_data[64..72].copy_from_slice(&555_000_000u64.to_le_bytes());
        spl_data[108] = 1; // Initialized

        let mut t22_data = vec![0u8; 170];
        t22_data[0..32].copy_from_slice(&mint);
        t22_data[32..64].copy_from_slice(&wallet);
        t22_data[64..72].copy_from_slice(&999_000u64.to_le_bytes());
        t22_data[108] = 1;
        t22_data[165] = 2; // AccountType::Account

        let mut buf = Vec::new();
        buf.extend_from_slice(&encode_appendvec_record(
            0,
            &spl_ata,
            2_039_280,
            u64::MAX,
            &SPL_TOKEN_PROGRAM_ID,
            false,
            &[0u8; 32],
            &spl_data,
        ));
        buf.extend_from_slice(&encode_appendvec_record(
            0,
            &t22_ata,
            2_157_600,
            u64::MAX,
            &TOKEN_2022_PROGRAM_ID,
            false,
            &[0u8; 32],
            &t22_data,
        ));

        let parsed = parse_appendvec(&buf, 487_370_555);
        assert_eq!(parsed.len(), 2);

        let meta_spl = parse_token_account_meta(&parsed[0].1.owner, &parsed[0].1.data);
        assert_eq!(meta_spl, Some((mint, wallet, 555_000_000, 0)));

        let meta_t22 = parse_token_account_meta(&parsed[1].1.owner, &parsed[1].1.data);
        assert_eq!(meta_t22, Some((mint, wallet, 999_000, 1)));
    }

    #[test]
    fn guards_against_truncated_oversized_and_corrupt_executable() {
        let valid = encode_appendvec_record(
            0,
            &[0x12u8; 32],
            500,
            0,
            &SYSTEM_PROGRAM_ID,
            false,
            &[0u8; 32],
            &[7u8; 10],
        );

        // Case 1: Truncated header (only 100 bytes after valid record).
        let mut trunc_hdr = valid.clone();
        trunc_hdr.extend_from_slice(&[1u8; 100]);
        let parsed = parse_appendvec(&trunc_hdr, 10);
        assert_eq!(parsed.len(), 1);

        // Case 2: Truncated payload (header declares data_len = 500, only 20 bytes follow).
        let mut trunc_body = valid.clone();
        let mut bad_hdr = [0u8; STORE_META_OVERHEAD];
        bad_hdr[OFF_DATA_LEN..OFF_DATA_LEN + 8].copy_from_slice(&500u64.to_le_bytes());
        bad_hdr[OFF_PUBKEY] = 0xAA;
        trunc_body.extend_from_slice(&bad_hdr);
        trunc_body.extend_from_slice(&[0u8; 20]);
        let mut out = Vec::new();
        let rep = parse_appendvec_with(&trunc_body, 10, |k, a| out.push((k, a)));
        assert_eq!(out.len(), 1);
        assert!(rep.stopped_at_invalid_record);

        // Case 3: Oversized data_len > MAX_ACCOUNT_DATA_LEN (10 MiB + 1).
        let mut oversized = valid.clone();
        let mut ov_hdr = [0u8; STORE_META_OVERHEAD];
        ov_hdr[OFF_DATA_LEN..OFF_DATA_LEN + 8]
            .copy_from_slice(&((MAX_ACCOUNT_DATA_LEN as u64) + 1).to_le_bytes());
        ov_hdr[OFF_PUBKEY] = 0xBB;
        oversized.extend_from_slice(&ov_hdr);
        let mut out2 = Vec::new();
        let rep2 = parse_appendvec_with(&oversized, 10, |k, a| out2.push((k, a)));
        assert_eq!(out2.len(), 1);
        assert!(rep2.stopped_at_invalid_record);

        // Case 4: Corrupt executable byte (> 1).
        let mut bad_exec = valid.clone();
        let mut ex_hdr = [0u8; STORE_META_OVERHEAD];
        ex_hdr[OFF_PUBKEY] = 0xCC;
        ex_hdr[OFF_EXECUTABLE] = 2;
        bad_exec.extend_from_slice(&ex_hdr);
        let mut out3 = Vec::new();
        let rep3 = parse_appendvec_with(&bad_exec, 10, |k, a| out3.push((k, a)));
        assert_eq!(out3.len(), 1);
        assert!(rep3.stopped_at_invalid_record);

        // Case 5: Exact payload at EOF without trailing alignment padding still parses cleanly.
        let unpadded = &valid[..STORE_META_OVERHEAD + 10];
        let parsed_unpadded = parse_appendvec(unpadded, 10);
        assert_eq!(parsed_unpadded.len(), 1);
        assert_eq!(parsed_unpadded[0].1.data, vec![7u8; 10]);

        let mut cursor = Cursor::new(unpadded);
        let mut streamed_unpadded = Vec::new();
        parse_appendvec_reader(&mut cursor, 10, |k, a| {
            streamed_unpadded.push((k, a));
            Ok(())
        })
        .unwrap();
        assert_eq!(streamed_unpadded, parsed_unpadded);
    }

    #[test]
    fn path_and_filename_slot_extractors() {
        assert_eq!(
            parse_appendvec_path_slot("accounts/487370000.1234"),
            Some(487_370_000)
        );
        assert_eq!(
            parse_appendvec_path_slot("./accounts/487370000.0"),
            Some(487_370_000)
        );
        assert_eq!(
            parse_appendvec_path_slot("/accounts/196493007.99"),
            Some(196_493_007)
        );
        assert_eq!(parse_appendvec_path_slot("accounts/"), None);
        assert_eq!(parse_appendvec_path_slot("snapshots/487370000/487370000"), None);
        assert_eq!(parse_appendvec_path_slot("version"), None);
        assert_eq!(parse_appendvec_path_slot("accounts/487370000"), None);
        assert_eq!(parse_appendvec_path_slot("accounts/abc.123"), None);
        assert_eq!(parse_appendvec_path_slot("accounts/123.abc"), None);
        assert_eq!(parse_appendvec_path_slot("accounts/sub/123.4"), None);

        assert_eq!(
            extract_snapshot_slot_from_filename("full-snapshot-312345678-AbCdEf.tar.zst"),
            Some(312_345_678)
        );
        assert_eq!(
            extract_snapshot_slot_from_filename(
                "http://example.invalid:8899/full-snapshot-312345678-AbCdEf.tar.zst?dl=1"
            ),
            Some(312_345_678)
        );
        assert_eq!(
            extract_snapshot_slot_from_filename("snapshot-312345678-AbCdEf.tar.bz2"),
            Some(312_345_678)
        );
        assert_eq!(
            extract_snapshot_slot_from_filename(
                "incremental-snapshot-312300000-312345678-AbCdEf.tar.zst"
            ),
            Some(312_345_678)
        );
        assert_eq!(extract_snapshot_slot_from_filename("snapshot.tar.zst"), None);
    }
}
