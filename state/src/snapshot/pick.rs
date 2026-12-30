//! Reads a full snapshot once and keeps only what it says about some accounts.
//!
//! When the peers have made a new full snapshot, and none of them has a layer that leads there from ours, some
//! accounts stay in doubt: a block between our newest layer and the new base has touched them, and the layers on that
//! base do not list them. The full snapshot itself knows what has become of them. The accounts lie in it in no order,
//! and a newer version of one may still follow, so all of it is read. One thread does that, faster than the archive
//! comes in.

use crate::appendvec::{
    align_up_8, parse_appendvec_path_slot, scan_appendvec, whole_records_len, STORE_META_OVERHEAD,
};
use crate::exact::{Key, KeyState, Layer};
use crate::manifest::{parse_manifest_bank_header, parse_manifest_tar_path, MAX_MANIFEST_BYTES};
use anyhow::{bail, ensure, Context, Result};
use std::collections::HashSet;
use std::io::{self, BufReader, Read};
use tracing::warn;

/// So much of an account file is looked at in one go.
const PIECE: usize = if cfg!(test) { 1 << 10 } else { 4 << 20 };

/// What the full snapshot of `slot` has of the `wanted` accounts, the newest version of each. One that is not there is
/// closed. An archive that is broken or cut short is an error: any of them could be in the part that is missing. So is
/// an `is_needed` that says no.
pub(super) fn pick(
    source: impl Read,
    slot: u64,
    wanted: &HashSet<Key, KeyState>,
    is_needed: &dyn Fn() -> bool,
) -> Result<Layer> {
    let source = BufReader::with_capacity(1 << 20, source);
    let mut decoder = zstd::stream::read::Decoder::with_buffer(source)?;
    // Larger windows than the usual 128 MiB are fine here.
    decoder.window_log_max(31)?;
    let mut archive = tar::Archive::new(decoder);
    let mut picker = Picker {
        wanted,
        picked: Layer::new(0, slot),
        lamports: 0,
        buf: vec![0; PIECE],
    };
    let mut manifest = None;
    for entry in archive.entries()? {
        let mut entry = entry.context("the archive is broken")?;
        ensure!(is_needed(), "nobody needs it any more");
        if !entry.header().entry_type().is_file() {
            continue;
        }
        let path = entry.path()?.to_string_lossy().into_owned();
        if let Some(of) = parse_manifest_tar_path(&path) {
            ensure!(of == slot, "the archive is of slot {of}, not of {slot}");
            ensure!(entry.size() <= MAX_MANIFEST_BYTES as u64, "{path} is too large");
            let mut body = Vec::with_capacity(entry.size() as usize);
            entry.read_to_end(&mut body).with_context(|| format!("{path} is broken"))?;
            manifest = Some(body);
        } else if let Some(label) = parse_appendvec_path_slot(&path) {
            picker
                .take_from(&mut entry, label)
                .with_context(|| format!("{path} is broken"))?;
        }
    }
    // Two empty blocks end a tar. The first one has ended the loop above. Without the second it is cut off.
    let rest = io::copy(&mut archive.into_inner(), &mut io::sink())
        .context("the archive is broken")?;
    ensure!(rest >= 512, "the archive has no end");
    let manifest = manifest.context("the archive has no bank manifest")?;
    match parse_manifest_bank_header(&manifest, Some(slot)) {
        // If they hold more, the archive has older versions of some. That changes nothing: the newest one was taken.
        Ok(bank) => ensure!(
            picker.lamports >= u128::from(bank.capitalization),
            "accounts are missing: they hold {} lamports together, and the bank counts {}",
            picker.lamports,
            bank.capitalization
        ),
        Err(e) => warn!(error = %e, "the accounts cannot be compared with the bank, its manifest is not readable"),
    }

    let mut picked = picker.picked;
    for key in wanted {
        if !picked.contains(key) {
            picked.close(*key);
        }
    }
    Ok(picked)
}

struct Picker<'a> {
    wanted: &'a HashSet<Key, KeyState>,
    picked: Layer,
    /// Of all accounts that were read, wanted or not.
    lamports: u128,
    /// Used again for every account file.
    buf: Vec<u8>,
}

impl Picker<'_> {
    /// Reads one account file. The records of the wanted accounts are kept as a smaller file of the same kind.
    fn take_from(&mut self, file: &mut impl Read, label: u64) -> Result<()> {
        let mut found = Vec::new();
        // The beginning of a record that goes on in the next piece.
        let mut rest = 0;
        loop {
            let len = rest + read_full(file, &mut self.buf[rest..])?;
            let (whole, stops) = whole_records_len(&self.buf[..len]);
            let is_last = len < self.buf.len() || stops;
            if !is_last && whole == 0 {
                // One record is larger than the piece.
                rest = len;
                self.buf.resize(2 * len, 0);
                continue;
            }
            let piece = &self.buf[..if is_last { len } else { whole }];
            let report = scan_appendvec(piece, |at, head, data| {
                self.lamports += u128::from(head.lamports);
                if self.wanted.contains(&head.pubkey) {
                    found.extend_from_slice(&piece[at..at + STORE_META_OVERHEAD + data.len()]);
                    found.resize(align_up_8(found.len()), 0);
                }
            });
            let behind = &piece[report.bytes_consumed as usize..];
            if !report.stopped_at_zero_padding && behind.iter().any(|byte| *byte != 0) {
                bail!("a record behind {} others cannot be read", report.accounts_parsed);
            }
            if is_last {
                break;
            }
            self.buf.copy_within(whole..len, 0);
            rest = len - whole;
        }
        if !found.is_empty() {
            self.picked.add_file(label, found)?;
        }
        Ok(())
    }
}

/// Reads until `buf` is full or the source has ended.
fn read_full(source: &mut impl Read, buf: &mut [u8]) -> io::Result<usize> {
    let mut len = 0;
    while len < buf.len() {
        match source.read(&mut buf[len..]) {
            Ok(0) => break,
            Ok(n) => len += n,
            Err(e) if e.kind() == io::ErrorKind::Interrupted => {}
            Err(e) => return Err(e),
        }
    }
    Ok(len)
}

#[cfg(test)]
mod tests {
    use super::super::tests::{bank_header, build_synthetic_snapshot_tar, build_tar_with_manifest};
    use super::*;
    use crate::exact::tests::{account, file};

    const SLOT: u64 = 500;

    fn key(n: u8) -> Key {
        [n; 32]
    }

    fn pack(tar: &[u8]) -> Vec<u8> {
        zstd::stream::encode_all(tar, 1).unwrap()
    }

    fn pick_all(archive: &[u8], wanted: impl IntoIterator<Item = u8>) -> Result<Layer> {
        pick(archive, SLOT, &wanted.into_iter().map(key).collect(), &|| true)
    }

    #[test]
    fn the_newest_version_of_every_wanted_account_is_found() {
        // Three pieces and more for one record, and several records in one piece.
        let (small, large) = (vec![1; 100], vec![2; 3 * PIECE + 5]);
        let many: Vec<_> = (100..200).map(|n| (key(n), account(0, u64::from(n), &small))).collect();
        let files = [
            ("accounts/470.1", file(&[(key(1), account(0, 47, b"old")), (key(2), account(0, 2, &large))])),
            ("accounts/490.2", file(&[(key(1), account(0, 49, b"new")), (key(3), account(0, 0, b""))])),
            ("accounts/480.3", file(&[(key(1), account(0, 48, b"between")), (key(9), account(0, 9, b"not wanted"))])),
            ("accounts/480.4", file(&many)),
        ];
        for order in [[0usize, 1, 2, 3], [3, 1, 2, 0], [2, 3, 0, 1]] {
            let files = order.map(|i| files[i].clone());
            let found = pick_all(&pack(&build_synthetic_snapshot_tar(SLOT, &files)), [1, 2, 3, 4, 150, 199]).unwrap();
            assert_eq!((found.slot, found.len()), (SLOT, 6));
            let now = |n: u8| found.find(&key(n)).map(|a| (a.lamports, a.data.to_vec()));
            assert_eq!(now(1), Some((49, b"new".to_vec())));
            assert_eq!(now(2), Some((2, large.clone())));
            // Closed by the snapshot itself, and not there at all.
            assert_eq!((now(3), now(4)), (Some((0, vec![])), Some((0, vec![]))));
            assert_eq!((now(150), now(199)), (Some((150, small.clone())), Some((199, small.clone()))));
            assert_eq!(now(9), None);
        }
    }

    #[test]
    fn half_an_archive_says_nothing() {
        let some = [("accounts/470.1", file(&[(key(1), account(0, 47, &[7; 5_000]))]))];
        let tar = build_synthetic_snapshot_tar(SLOT, &some);
        assert_eq!(pick_all(&pack(&tar), [1]).unwrap().find(&key(1)).unwrap().lamports, 47);

        // Cut off at the end of the last file, in the middle of it, or in the middle of the stream.
        let end = tar.len() - 1024;
        assert_eq!(&tar[end..], &[0; 1024]);
        let whole = pack(&tar);
        for cut in [pack(&tar[..end]), pack(&tar[..end + 512]), pack(&tar[..3_000]), whole[..whole.len() - 9].to_vec()] {
            assert!(pick_all(&cut, [1, 2]).is_err());
        }
        // A record that goes on behind the end of its file, or that is none.
        let mut broken = some[0].1.clone();
        broken.truncate(4_000);
        let of = |body: Vec<u8>| pack(&build_synthetic_snapshot_tar(SLOT, &[("accounts/470.1", body)]));
        assert!(pick_all(&of(broken), [2]).is_err());
        let mut broken = some[0].1.clone();
        broken.extend_from_slice(&[0xff; 200]);
        assert!(pick_all(&of(broken), [2]).is_err());
        // What a validator has left empty at the end of a file is fine.
        let mut padded = some[0].1.clone();
        padded.resize(padded.len() + 4 * PIECE, 0);
        assert_eq!(pick_all(&of(padded), [1]).unwrap().find(&key(1)).unwrap().lamports, 47);

        assert!(pick_all(&pack(&build_synthetic_snapshot_tar(SLOT + 1, &some)), [1]).is_err());
        let not_any_more = pick(&whole[..], SLOT, &[key(1)].into_iter().collect(), &|| false);
        assert!(not_any_more.is_err());
    }

    #[test]
    fn an_archive_without_some_of_its_accounts_is_noticed() {
        let files = [("accounts/470.1", file(&[(key(1), account(0, 40, b"")), (key(2), account(0, 60, b""))]))];
        let with = |capitalization| {
            let bank = bank_header(SLOT, capitalization, 78_892_314.984);
            pack(&build_tar_with_manifest(SLOT, &bank, &files))
        };
        assert!(pick_all(&with(100), [3]).is_ok() && pick_all(&with(99), [3]).is_ok());
        let e = pick_all(&with(101), [3]).err().unwrap();
        assert!(e.to_string().starts_with("accounts are missing"), "{e:#}");
    }

    /// Picks accounts out of a real archive and compares them with the finished load of the same archive.
    /// `PICK_ARCHIVE`: the archive. `PICK_ROWS`: one of the `accounts-*.sst` of the load.
    #[test]
    #[ignore = "needs a real archive"]
    fn picks_from_a_real_archive() {
        use crate::types::StoredAccount;
        let path = std::env::var("PICK_ARCHIVE").unwrap();
        let slot = crate::appendvec::extract_snapshot_slot_from_filename(&path).unwrap();
        let dir = tempfile::tempdir().unwrap();
        let db = rocksdb::DB::open_default(dir.path()).unwrap();
        let rows = dir.path().join("rows.sst");
        std::fs::copy(std::env::var("PICK_ROWS").unwrap(), &rows).unwrap();
        db.ingest_external_file(vec![rows]).unwrap();
        let mut known: Vec<(Key, StoredAccount)> = Vec::new();
        for (i, row) in db.iterator(rocksdb::IteratorMode::Start).enumerate() {
            let (key, value) = row.unwrap();
            if i % 12 == 0 {
                known.push(((*key).try_into().unwrap(), bincode::deserialize(&value).unwrap()));
            }
        }
        let mut wanted: HashSet<Key, KeyState> = known.iter().map(|(key, _)| *key).collect();
        let missing: Vec<Key> = known.iter().map(|(key, _)| key.map(|byte| byte ^ 0x55)).collect();
        wanted.extend(&missing);
        println!("{} accounts are wanted, half of them do not exist", wanted.len());

        let started = std::time::Instant::now();
        let file = crate::db::fastload::ArchiveFile::open(path.as_ref()).unwrap();
        let found = pick(file, slot, &wanted, &|| true).unwrap();
        println!("read in {:?}", started.elapsed());
        assert_eq!(found.len(), wanted.len());
        for (key, was) in &known {
            let now = found.row(key).unwrap();
            assert_eq!(
                (now.lamports, now.owner, now.executable, &now.data),
                (was.lamports, was.owner, was.executable, &was.data)
            );
        }
        assert!(missing.iter().all(|key| found.find(key).unwrap().lamports == 0));
    }
}
