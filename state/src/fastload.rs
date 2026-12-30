//! Offline load of a full snapshot from a local file: `blood-state fastload --file <tar.zst> --out <folder>`.
//!
//! The streaming loader (`snapshot.rs`) reads before every write, so it slows down as the store grows. This one
//! never reads the store. It writes finished RocksDB files that the running service takes over:
//!
//! 1. One thread decodes the archive and cuts the tar into AppendVecs. Workers parse them and spread the records
//!    by the first bits of the key over partition files.
//! 2. Every partition is read into memory and sorted. Of each key only the newest version stays: higher slot of the
//!    AppendVec, then higher write version, then the later record. The partitions are in key order, so `accounts`
//!    and `owner_by_token` are written right away. The rows of the other column families go to partitions of their
//!    own, cut where a sample of their keys says that they come out equally large.
//! 3. Those partitions are sorted and written in the same way.
//!
//! The slot in the name of an AppendVec orders the versions inside of one archive and says nothing outside of it
//! (some validators count it down from the slot of the snapshot, file by file). So the finished rows all carry the
//! slot of the snapshot: that is where their values are known to be right.
//!
//! The running service calls [`load`], which does the same and then puts the finished files in the place of its own
//! rows ([`StateDb::adopt_fastload`]).
//!
//! This is a child module of `db` because it writes the rows of `db` with the encoders and options of `db`.

use super::fields::Fields;
use super::*;
use crate::appendvec::{
    extract_snapshot_slot_from_filename, parse_appendvec_path_slot, scan_appendvec, whole_records_len,
    AppendVecHeader,
};
use crate::lattice::Lattice;
use crate::manifest::{parse_manifest_bank_header, parse_manifest_tar_path};
use rocksdb::{IngestExternalFileOptions, SstFileWriter};
use serde::{Deserialize, Serialize};
use std::fs::{self, File, OpenOptions};
use std::io::{self, BufRead, Read};
use std::sync::{mpsc, Condvar};
use std::time::{Duration, Instant};
use tracing::{info, warn};

/// Written last, so a folder that has it is complete.
const REPORT_FILE: &str = "fastload.json";
/// The bank fields of the snapshot (`snapshots/<slot>/<slot>`), kept as they are for the hand-over.
const MANIFEST_FILE: &str = "manifest.bin";

/// Alignment that `O_DIRECT` asks of memory, offsets and lengths.
const DIRECT_ALIGN: usize = 4096;
/// Size of one write to a partition file.
const WRITE_BYTES: usize = 1 << 20;
/// Size of one read from a partition file.
const READ_BYTES: usize = 4 << 20;
/// Records are packed with LZ4 in blocks of this size.
const BLOCK_BYTES: usize = 64 << 10;
/// Every so many accounts one gives its index keys to the sample. Prime, so it falls into no rhythm of the data.
const SAMPLE_EVERY: u64 = 1009;

/// Head of a record in an account partition: length of the value, number of the AppendVec, place in it
/// (in units of 8 bytes), write version, key. The value behind it is the row of `accounts` as it will be stored.
const RECORD_HEAD: usize = 4 + 4 + 4 + 8 + 32;
/// Head of a row in an index partition: length of the key, length of the value.
const ROW_HEAD: usize = 1 + 4;
/// Longest key of an index column family (`mint_holders`).
const WIDE_KEY: usize = 72;

/// Column families that a load fills completely, with the names that they have in the second set
/// ([`AccountSet`]).
const LOADED_CFS: [(&str, &str); 7] = [
    (CF_ACCOUNTS, "accounts~2"),
    (CF_OWNER_BY_TOKEN, "owner_by_token~2"),
    (CF_OWNER_TOKENS, "owner_tokens~2"),
    (CF_PROGRAM_ACCOUNTS, "program_accounts~2"),
    (CF_MINT_HOLDERS, "mint_holders~2"),
    (CF_FIELDS, "program_fields~2"),
    (CF_EPOCH_STAKES, "epoch_stakes~2"),
];

#[derive(Debug, Clone)]
pub struct FastloadConfig {
    /// Folder of the finished files.
    pub out: PathBuf,
    /// Folder of the partition files. They are gone at the end.
    pub tmp: PathBuf,
    pub threads: usize,
    /// Number of account partitions, a power of two.
    pub account_parts: usize,
    /// Number of partitions of each index column family.
    pub index_parts: usize,
    /// An AppendVec larger than this is cut into pieces.
    pub piece_bytes: usize,
    /// A finished file is closed when it is larger than this.
    pub sst_bytes: u64,
    /// Stop after this much of the compressed archive: for trial runs, or while the file is still growing.
    pub max_input: Option<u64>,
    /// Upper limit of what is written to the disk, in bytes a second.
    pub write_rate: Option<u64>,
}

impl FastloadConfig {
    pub fn new(out: PathBuf) -> Self {
        Self {
            tmp: out.join("tmp"),
            out,
            threads: std::thread::available_parallelism().map_or(8, |n| n.get()),
            account_parts: 1024,
            index_parts: 256,
            piece_bytes: 32 << 20,
            sst_bytes: 256 << 20,
            max_input: None,
            write_rate: None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct LoadedFile {
    pub name: String,
    pub rows: u64,
    pub bytes: u64,
}

/// What a load has made, as it stands in `fastload.json`.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct FastloadReport {
    pub source: String,
    pub snapshot_slot: u64,
    /// False if only the beginning of the archive was read.
    pub whole_archive: bool,
    /// Records in the AppendVecs, old versions included.
    pub records: u64,
    /// Rows of `accounts`, deleted accounts (zero lamports) included.
    pub accounts: u64,
    pub deleted: u64,
    pub token_accounts: u64,
    /// Lamports of all accounts together.
    #[serde(default)]
    pub lamports: u64,
    /// What the bank says they are, if its manifest could be read.
    #[serde(default)]
    pub capitalization: Option<u64>,
    /// The index by mint has the token accounts with nothing in them too. Older loads left them out.
    #[serde(default)]
    pub empty_holders: bool,
    /// The places for which the index by address has every account. A load can be older than some of them.
    #[serde(default)]
    pub fields: Vec<String>,
    /// Hash of the sum of all accounts, if the bank has the same sum in its manifest. It is the one in the name of
    /// the archive.
    #[serde(default)]
    pub hash: Option<String>,
    /// Finished files by column family.
    pub files: BTreeMap<String, Vec<LoadedFile>>,
    pub seconds: f64,
    pub peak_memory: u64,
    pub peak_partition_bytes: u64,
    pub finished_bytes: u64,
}

/// How far a load is.
#[derive(Debug, Clone, Copy, Default)]
pub struct LoadProgress {
    pub stage: &'static str,
    pub seconds: f64,
    pub compressed_bytes: u64,
    pub unpacked_bytes: u64,
    /// Accounts read from the archive, old versions included.
    pub accounts: u64,
    /// Token accounts that have been sorted.
    pub owner_tokens: u64,
    /// Accounts that have been sorted.
    pub sorted_accounts: u64,
    pub index_rows: u64,
    pub sorted_index_rows: u64,
    /// Room that the partition files take right now.
    pub partition_bytes: u64,
    pub finished_bytes: u64,
}

type OnProgress<'a> = &'a (dyn Fn(LoadProgress) + Sync);

/// The archive as [`run`] reads it.
pub struct Source<R> {
    pub name: String,
    /// Slot that the archive must be of, if it is known.
    pub slot: Option<u64>,
    pub read: R,
}

impl Source<ArchiveFile> {
    pub fn file(path: &Path) -> Result<Self> {
        let read =
            ArchiveFile::open(path).with_context(|| format!("failed to open {}", path.display()))?;
        let name = path
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_default();
        Ok(Self {
            slot: extract_snapshot_slot_from_filename(&name),
            name,
            read,
        })
    }
}

/// Entry of the subcommand. With `--check <folder>` a finished load is read once more ([`check_finished`]), with
/// `--sum <folder>` the accounts of a store are added up ([`sum_of_store`]).
pub fn run_cli(args: &[String]) -> Result<()> {
    raise_open_file_limit();
    let mut named: HashMap<&str, &str> = HashMap::new();
    for pair in args.chunks(2) {
        let &[ref name, ref value] = pair else {
            bail!("{} needs a value", pair[0]);
        };
        named.insert(name.as_str(), value.as_str());
    }
    let mut path = |name: &str| named.remove(name).map(PathBuf::from);
    if let Some(dir) = path("--check").or_else(|| path("--sum")) {
        let is_store = args.iter().any(|arg| arg == "--sum");
        let tmp = path("--tmp").unwrap_or_else(|| dir.join("tmp"));
        let usual = FastloadConfig::new(dir.clone()).threads;
        let threads = named.remove("--threads").map_or(Ok(usual), str::parse)?;
        let found = match is_store {
            true => serde_json::to_string(&sum_of_store(&dir, threads)?)?,
            false => check_finished(&dir, &tmp, threads)?,
        };
        println!("{found}");
        return Ok(());
    }
    let file = path("--file").ok_or_else(|| anyhow!("--file <snapshot.tar.zst> is missing"))?;
    let out = path("--out").ok_or_else(|| anyhow!("--out <folder> is missing"))?;
    let mut cfg = FastloadConfig::new(out);
    if let Some(tmp) = path("--tmp") {
        cfg.tmp = tmp;
    }
    let mut number = |name: &str| -> Result<Option<u64>> {
        named
            .remove(name)
            .map(|v| v.parse::<u64>().with_context(|| format!("{name} {v} is not a number")))
            .transpose()
    };
    cfg.threads = number("--threads")?.map_or(cfg.threads, |n| n as usize);
    cfg.account_parts = number("--account-parts")?.map_or(cfg.account_parts, |n| n as usize);
    cfg.index_parts = number("--index-parts")?.map_or(cfg.index_parts, |n| n as usize);
    cfg.sst_bytes = number("--sst-mb")?.map_or(cfg.sst_bytes, |n| n << 20);
    cfg.max_input = number("--max-input-mb")?.map(|n| n * 1_000_000);
    cfg.write_rate = number("--write-mb-s")?.map(|n| n * 1_000_000);
    if let Some(unknown) = named.keys().next() {
        bail!("unknown argument {unknown}");
    }

    let last = Mutex::new(LoadProgress::default());
    let report = run(&cfg, Source::file(&file)?, &|now| {
        let mut last = last.lock().unwrap();
        let passed = (now.seconds - last.seconds).max(0.001);
        let (gb, m) = (|bytes: u64| bytes as f64 / 1e9, |n: u64| n as f64 / 1e6);
        eprintln!(
            "[{:6.0}s] {}: read {:.1} GB, unpacked {:.1} GB ({:.2} GB/s), {:.1} M accounts ({:.2} M/s), \
             sorted {:.1} M, index rows {:.1} of {:.1} M, partitions {:.1} GB, finished {:.1} GB, memory {:.1} GB",
            now.seconds,
            now.stage,
            gb(now.compressed_bytes),
            gb(now.unpacked_bytes),
            gb(now.unpacked_bytes - last.unpacked_bytes) / passed,
            m(now.accounts),
            m(now.accounts - last.accounts) / passed,
            m(now.sorted_accounts),
            m(now.sorted_index_rows),
            m(now.index_rows),
            gb(now.partition_bytes),
            gb(now.finished_bytes),
            gb(memory_now_and_peak().0),
        );
        *last = now;
    })?;
    println!("{}", serde_json::to_string_pretty(&report)?);
    Ok(())
}

/// Loads an archive into `cfg.out` and returns what it has made. The same is in `fastload.json` there.
pub fn run<R: Read + Send>(
    cfg: &FastloadConfig,
    source: Source<R>,
    on_progress: OnProgress<'_>,
) -> Result<FastloadReport> {
    if !cfg.account_parts.is_power_of_two() || cfg.account_parts > 1 << 16 || cfg.index_parts == 0 {
        bail!("the number of account partitions must be a power of two up to 65536");
    }
    raise_open_file_limit();
    fs::create_dir_all(&cfg.out)
        .with_context(|| format!("failed to create {}", cfg.out.display()))?;
    let report_path = cfg.out.join(REPORT_FILE);
    if report_path.exists() {
        bail!("{} already holds a finished load", cfg.out.display());
    }
    if cfg.tmp.exists() {
        fs::remove_dir_all(&cfg.tmp)?;
    }
    fs::create_dir_all(&cfg.tmp)
        .with_context(|| format!("failed to create {}", cfg.tmp.display()))?;

    let load = Load::new(cfg);
    let done = AtomicBool::new(false);
    let result = std::thread::scope(|scope| {
        let watch = scope.spawn(|| {
            while !done.load(Ordering::Acquire) {
                std::thread::park_timeout(Duration::from_secs(2));
                on_progress(load.progress());
            }
        });
        let result = load.run(source);
        done.store(true, Ordering::Release);
        watch.thread().unpark();
        result
    });
    let _ = fs::remove_dir_all(&cfg.tmp);
    let report = result?;

    let unfinished = cfg.out.join("fastload.json.part");
    fs::write(&unfinished, serde_json::to_vec_pretty(&report)?)?;
    File::open(&unfinished)?.sync_all()?;
    fs::rename(&unfinished, &report_path)?;
    sync_dir(&cfg.out);
    Ok(report)
}

/// Column families whose rows follow from an account, next to `accounts`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Index {
    OwnerByToken,
    OwnerTokens,
    ProgramAccounts,
    MintHolders,
    Fields,
    Mirror,
}

/// The rows that `StateDb::write_accounts_internal` puts for a living account besides the one in `accounts`,
/// made from that row. Returns whether it is a token account.
fn index_rows<F>(key: &[u8; 32], row: &[u8], mut put: F) -> Result<bool>
where
    F: FnMut(Index, &[u8], &[u8]) -> Result<()>,
{
    let slot = u64::from_le_bytes(row[0..8].try_into().unwrap());
    let lamports = u64::from_le_bytes(row[8..16].try_into().unwrap());
    let owner: [u8; 32] = row[16..48].try_into().unwrap();
    let data = &row[STORED_ACCOUNT_HEADER_BYTES..];
    if lamports == 0 {
        return Ok(false);
    }
    if !data.is_empty() {
        if let Some(prefix) = mirror_prefix_from_raw(key, row) {
            put(Index::Mirror, &mirror_account_key(prefix, key), row)?;
        }
    }
    if owner != SYSTEM_PROGRAM_ID {
        put(
            Index::ProgramAccounts,
            &program_account_key(&owner, key),
            &program_account_meta(slot, data),
        )?;
        for row in fields::rows_of(&owner, key, data) {
            put(Index::Fields, &row, &[])?;
        }
    }
    let Some((mint, holder, amount, program)) = parse_token_account_meta(&owner, data) else {
        return Ok(false);
    };
    put(
        Index::MintHolders,
        &mint_holder_key(&mint, amount, key),
        &mint_holder_val(&holder, program),
    )?;
    let entry = OwnerTokenEntry {
        token_account: *key,
        mint,
        amount,
        program,
        slot,
    };
    let entry = bincode::serialize(&entry).context("failed to encode OwnerTokenEntry")?;
    put(Index::OwnerTokens, &owner_token_key(&holder, key), &entry)?;
    put(Index::OwnerByToken, key, &holder)?;
    Ok(true)
}

/// Fills `order` with the newest version of every key in an account partition, in the order of the keys, as
/// (first bytes of the key, place of the record).
fn newest_versions(raw: &[u8], order: &mut Vec<(u64, u64)>) {
    let mut at = 0usize;
    while at < raw.len() {
        let len = u32::from_le_bytes(raw[at..at + 4].try_into().unwrap()) as usize;
        let first = u64::from_be_bytes(raw[at + 20..at + 28].try_into().unwrap());
        order.push((first, at as u64));
        at += RECORD_HEAD + len;
    }
    let key = |at: u64| &raw[at as usize + 20..at as usize + 52];
    // Slot, write version, AppendVec, place in it.
    let version = |at: u64| -> (u64, u64, u32, u32) {
        let r = &raw[at as usize..];
        (
            u64::from_le_bytes(r[RECORD_HEAD..RECORD_HEAD + 8].try_into().unwrap()),
            u64::from_le_bytes(r[12..20].try_into().unwrap()),
            u32::from_le_bytes(r[4..8].try_into().unwrap()),
            u32::from_le_bytes(r[8..12].try_into().unwrap()),
        )
    };
    // Most comparisons end at the first number. The newest version of a key comes first and is the one that stays.
    order.sort_unstable_by(|a, b| {
        a.0.cmp(&b.0)
            .then_with(|| key(a.1).cmp(key(b.1)))
            .then_with(|| version(b.1).cmp(&version(a.1)))
    });
    order.dedup_by(|later, kept| later.0 == kept.0 && key(later.1) == key(kept.1));
}

/// Beginning of the row of `accounts`: the bincode form of `StoredAccount` up to its data.
fn account_row_head(slot: u64, meta: &AppendVecHeader) -> [u8; STORED_ACCOUNT_HEADER_BYTES] {
    let mut head = [0u8; STORED_ACCOUNT_HEADER_BYTES];
    head[0..8].copy_from_slice(&slot.to_le_bytes());
    head[8..16].copy_from_slice(&meta.lamports.to_le_bytes());
    head[16..48].copy_from_slice(&meta.owner);
    head[48] = u8::from(meta.executable);
    head[49..57].copy_from_slice(&meta.rent_epoch.to_le_bytes());
    head[57] = 1; // sure
    head[58] = 0; // stale
    head[59..67].copy_from_slice(&(meta.data_len as u64).to_le_bytes());
    head
}

// ============================================================================
// Partition files
// ============================================================================

/// Memory that `O_DIRECT` accepts.
struct DirectBuf {
    ptr: std::ptr::NonNull<u8>,
    len: usize,
}

// SAFETY: it owns its allocation like a `Box<[u8]>`.
unsafe impl Send for DirectBuf {}
unsafe impl Sync for DirectBuf {}

impl DirectBuf {
    fn new(len: usize) -> Self {
        let layout = std::alloc::Layout::from_size_align(len, DIRECT_ALIGN).unwrap();
        // SAFETY: the layout is not empty; a null pointer is handled.
        let ptr = unsafe { std::alloc::alloc_zeroed(layout) };
        let ptr = std::ptr::NonNull::new(ptr).unwrap_or_else(|| std::alloc::handle_alloc_error(layout));
        Self { ptr, len }
    }
}

impl Drop for DirectBuf {
    fn drop(&mut self) {
        let layout = std::alloc::Layout::from_size_align(self.len, DIRECT_ALIGN).unwrap();
        // SAFETY: allocated in `new` with the same layout.
        unsafe { std::alloc::dealloc(self.ptr.as_ptr(), layout) };
    }
}

impl std::ops::Deref for DirectBuf {
    type Target = [u8];
    fn deref(&self) -> &[u8] {
        // SAFETY: allocated with this length and zeroed.
        unsafe { std::slice::from_raw_parts(self.ptr.as_ptr(), self.len) }
    }
}

impl std::ops::DerefMut for DirectBuf {
    fn deref_mut(&mut self) -> &mut [u8] {
        // SAFETY: as above, and `&mut self` is the only access.
        unsafe { std::slice::from_raw_parts_mut(self.ptr.as_ptr(), self.len) }
    }
}

/// Opens a file past the page cache. There it would push out what the live services use, and on a disk that is set
/// up without read-ahead (as a database wants it) every read through it goes out in pieces of 4 KB.
/// Filesystems without `O_DIRECT` get an ordinary file.
fn open_direct(opts: &OpenOptions, path: &Path) -> io::Result<File> {
    #[cfg(target_os = "linux")]
    {
        use std::os::unix::fs::OpenOptionsExt;
        match opts.clone().custom_flags(libc::O_DIRECT).open(path) {
            Err(e) if e.raw_os_error() == Some(libc::EINVAL) => {}
            done => return done,
        }
    }
    opts.open(path)
}

#[cfg(unix)]
fn write_at(file: &File, buf: &[u8], offset: u64) -> io::Result<()> {
    std::os::unix::fs::FileExt::write_all_at(file, buf, offset)
}

#[cfg(unix)]
fn read_some_at(file: &File, buf: &mut [u8], offset: u64) -> io::Result<usize> {
    std::os::unix::fs::FileExt::read_at(file, buf, offset)
}

#[cfg(windows)]
fn write_at(file: &File, mut buf: &[u8], mut offset: u64) -> io::Result<()> {
    while !buf.is_empty() {
        let n = std::os::windows::fs::FileExt::seek_write(file, buf, offset)?;
        buf = &buf[n..];
        offset += n as u64;
    }
    Ok(())
}

#[cfg(windows)]
fn read_some_at(file: &File, buf: &mut [u8], offset: u64) -> io::Result<usize> {
    std::os::windows::fs::FileExt::seek_read(file, buf, offset)
}

fn read_at(file: &File, buf: &mut [u8], offset: u64) -> io::Result<()> {
    let mut done = 0;
    while done < buf.len() {
        match read_some_at(file, &mut buf[done..], offset + done as u64)? {
            0 => return Err(io::ErrorKind::UnexpectedEof.into()),
            n => done += n,
        }
    }
    Ok(())
}

/// Many files that all workers append to: a block at a time, packed with LZ4.
struct Partitions {
    dir: PathBuf,
    name: &'static str,
    parts: Vec<Mutex<Partition>>,
    spare: Mutex<Vec<DirectBuf>>,
}

#[derive(Default)]
struct Partition {
    file: Option<Arc<File>>,
    /// What is not on the disk yet. The end of a partition never goes there.
    open: Option<DirectBuf>,
    open_len: usize,
    on_disk: u64,
    unpacked: u64,
    records: u64,
}

impl Partitions {
    fn new(dir: &Path, name: &'static str, count: usize) -> Self {
        Self {
            dir: dir.to_path_buf(),
            name,
            parts: (0..count).map(|_| Mutex::default()).collect(),
            spare: Mutex::default(),
        }
    }

    fn path(&self, part: usize) -> PathBuf {
        self.dir.join(format!("{}-{part:05}.part", self.name))
    }

    fn spare_buf(&self) -> DirectBuf {
        let spare = self.spare.lock().unwrap().pop();
        spare.unwrap_or_else(|| DirectBuf::new(WRITE_BYTES))
    }

    fn append(&self, load: &Load, part: usize, block: &[u8], unpacked: usize, records: u64) -> Result<()> {
        let mut full: Vec<(DirectBuf, u64, Arc<File>)> = Vec::new();
        {
            let mut guard = self.parts[part].lock().unwrap();
            let p = &mut *guard;
            p.unpacked += unpacked as u64;
            p.records += records;
            let mut rest = block;
            while !rest.is_empty() {
                let buf = p.open.get_or_insert_with(|| self.spare_buf());
                let n = rest.len().min(buf.len() - p.open_len);
                buf[p.open_len..p.open_len + n].copy_from_slice(&rest[..n]);
                p.open_len += n;
                rest = &rest[n..];
                if p.open_len == buf.len() {
                    let file = match &p.file {
                        Some(f) => Arc::clone(f),
                        None => {
                            let path = self.path(part);
                            let mut opts = OpenOptions::new();
                            opts.read(true).write(true).create(true).truncate(true);
                            let f = open_direct(&opts, &path)
                                .with_context(|| format!("failed to create {}", path.display()))?;
                            Arc::clone(p.file.insert(Arc::new(f)))
                        }
                    };
                    full.push((p.open.take().unwrap(), p.on_disk, file));
                    p.on_disk += WRITE_BYTES as u64;
                    p.open_len = 0;
                }
            }
        }
        // The write itself needs no lock, its place in the file is taken.
        for (buf, offset, file) in full {
            load.throttle(buf.len() as u64);
            write_at(&file, &buf, offset)
                .with_context(|| format!("failed to write {}", self.path(part).display()))?;
            load.partition_bytes(buf.len() as i64);
            self.spare.lock().unwrap().push(buf);
        }
        Ok(())
    }

    /// Reads a whole partition into `out`, deletes its file, and returns the number of its records.
    fn take(&self, load: &Load, part: usize, out: &mut Vec<u8>, io: &mut DirectBuf) -> Result<u64> {
        let p = std::mem::take(&mut *self.parts[part].lock().unwrap());
        out.clear();
        out.reserve(p.unpacked as usize);
        let mut unpacker = Unpacker::default();
        if let Some(file) = &p.file {
            let mut offset = 0u64;
            while offset < p.on_disk {
                let n = (p.on_disk - offset).min(io.len() as u64) as usize;
                read_at(file, &mut io[..n], offset)
                    .with_context(|| format!("failed to read {}", self.path(part).display()))?;
                unpacker.feed(&io[..n], out)?;
                offset += n as u64;
            }
        }
        if let Some(open) = &p.open {
            unpacker.feed(&open[..p.open_len], out)?;
        }
        if !unpacker.carry.is_empty() || out.len() as u64 != p.unpacked {
            bail!("partition {} is damaged", self.path(part).display());
        }
        if p.file.is_some() {
            fs::remove_file(self.path(part))?;
            load.partition_bytes(-(p.on_disk as i64));
        }
        Ok(p.records)
    }
}

/// Turns the packed blocks of a partition back into records, in whatever pieces they are read.
#[derive(Default)]
struct Unpacker {
    /// Beginning of a block whose end is in the next piece.
    carry: Vec<u8>,
}

impl Unpacker {
    /// Length of the packed block at the start of `buf`, its head included.
    fn block_len(buf: &[u8]) -> Option<usize> {
        let packed = u32::from_le_bytes(buf.get(4..8)?.try_into().unwrap());
        Some(8 + packed as usize)
    }

    fn feed(&mut self, mut piece: &[u8], out: &mut Vec<u8>) -> Result<()> {
        while !self.carry.is_empty() {
            let want = Self::block_len(&self.carry).unwrap_or(8);
            if self.carry.len() == want && want > 8 {
                unpack_block(&self.carry, out)?;
                self.carry.clear();
                break;
            }
            if piece.is_empty() {
                return Ok(());
            }
            let n = (want - self.carry.len()).min(piece.len());
            self.carry.extend_from_slice(&piece[..n]);
            piece = &piece[n..];
        }
        while let Some(len) = Self::block_len(piece).filter(|&len| len <= piece.len()) {
            unpack_block(&piece[..len], out)?;
            piece = &piece[len..];
        }
        self.carry.extend_from_slice(piece);
        Ok(())
    }
}

/// Packs `raw` into `block`: length of `raw`, length of what follows, and the packed bytes. Bytes that LZ4
/// cannot make smaller are stored as they are; both lengths are the same then.
fn pack_block(raw: &[u8], block: &mut Vec<u8>) {
    // SAFETY: LZ4 writes at most the bound into memory that was reserved for it.
    unsafe {
        let bound = lz4_sys::LZ4_compressBound(raw.len() as i32) as usize;
        block.clear();
        block.reserve(8 + bound);
        let packed = lz4_sys::LZ4_compress_default(
            raw.as_ptr().cast(),
            block.as_mut_ptr().add(8).cast(),
            raw.len() as i32,
            bound as i32,
        ) as usize;
        if packed == 0 || packed >= raw.len() {
            block.extend_from_slice(&(raw.len() as u32).to_le_bytes());
            block.extend_from_slice(&(raw.len() as u32).to_le_bytes());
            block.extend_from_slice(raw);
            return;
        }
        block.set_len(8 + packed);
        block[0..4].copy_from_slice(&(raw.len() as u32).to_le_bytes());
        block[4..8].copy_from_slice(&(packed as u32).to_le_bytes());
    }
}

fn unpack_block(block: &[u8], out: &mut Vec<u8>) -> Result<()> {
    let raw = u32::from_le_bytes(block[0..4].try_into().unwrap()) as usize;
    let packed = &block[8..];
    if packed.len() == raw {
        out.extend_from_slice(packed);
        return Ok(());
    }
    out.reserve(raw);
    // SAFETY: LZ4 writes at most `raw` bytes into the reserved room, and only a full block is kept.
    unsafe {
        let n = lz4_sys::LZ4_decompress_safe(
            packed.as_ptr().cast(),
            out.as_mut_ptr().add(out.len()).cast(),
            packed.len() as i32,
            raw as i32,
        );
        if n < 0 || n as usize != raw {
            bail!("a block of a partition file is damaged");
        }
        out.set_len(out.len() + raw);
    }
    Ok(())
}

/// What one worker has for the partitions and has not handed over yet.
struct Spreader<'a> {
    load: &'a Load,
    to: &'a Partitions,
    open: Vec<(Vec<u8>, u64)>,
    block: Vec<u8>,
}

impl<'a> Spreader<'a> {
    fn new(load: &'a Load, to: &'a Partitions) -> Self {
        Self {
            load,
            to,
            open: (0..to.parts.len()).map(|_| Default::default()).collect(),
            block: Vec::new(),
        }
    }

    #[inline]
    fn push(&mut self, part: usize, pieces: &[&[u8]]) -> Result<()> {
        let len: usize = pieces.iter().map(|p| p.len()).sum();
        if !self.open[part].0.is_empty() && self.open[part].0.len() + len > BLOCK_BYTES {
            self.hand_over(part)?;
        }
        let (buf, records) = &mut self.open[part];
        if buf.capacity() == 0 {
            buf.reserve_exact(BLOCK_BYTES.max(len));
        }
        for piece in pieces {
            buf.extend_from_slice(piece);
        }
        *records += 1;
        Ok(())
    }

    fn hand_over(&mut self, part: usize) -> Result<()> {
        let (buf, records) = &mut self.open[part];
        if buf.is_empty() {
            return Ok(());
        }
        pack_block(buf, &mut self.block);
        self.to
            .append(self.load, part, &self.block, buf.len(), *records)?;
        *records = 0;
        if buf.capacity() > 2 * BLOCK_BYTES {
            *buf = Vec::new();
        } else {
            buf.clear();
        }
        Ok(())
    }

    fn finish(mut self) -> Result<()> {
        for part in 0..self.open.len() {
            self.hand_over(part)?;
        }
        Ok(())
    }
}

/// The partitions of one index column family and the keys at which they are cut.
struct IndexPartitions {
    cf: &'static str,
    cuts: Vec<[u8; WIDE_KEY]>,
    parts: Partitions,
}

impl IndexPartitions {
    fn new(dir: &Path, cf: &'static str, mut sample: Vec<[u8; WIDE_KEY]>, count: usize) -> Self {
        sample.sort_unstable();
        let mut cuts: Vec<[u8; WIDE_KEY]> = (1..count)
            .filter_map(|i| sample.get(i * sample.len() / count).copied())
            .collect();
        cuts.dedup();
        let parts = Partitions::new(dir, cf, cuts.len() + 1);
        Self { cf, cuts, parts }
    }

    /// All keys of a column family have the same length, so the zeros behind a cut change nothing.
    #[inline]
    fn part_of(&self, key: &[u8]) -> usize {
        self.cuts.partition_point(|cut| &cut[..key.len()] <= key)
    }
}

fn wide_key(key: &[u8]) -> [u8; WIDE_KEY] {
    let mut wide = [0u8; WIDE_KEY];
    wide[..key.len()].copy_from_slice(key);
    wide
}

// ============================================================================
// Finished files
// ============================================================================

/// Writes rows in key order into files that RocksDB can take over.
struct Sink<'a> {
    load: &'a Load,
    cf: &'static str,
    opts: &'a Options,
    part: usize,
    writer: Option<(SstFileWriter<'a>, String)>,
    rows: u64,
    /// Bytes put since the size of the file was looked at.
    unmetered: usize,
    metered: u64,
    files: Vec<LoadedFile>,
}

impl<'a> Sink<'a> {
    fn new(load: &'a Load, cf: &'static str, opts: &'a Options, part: usize) -> Self {
        Self {
            load,
            cf,
            opts,
            part,
            writer: None,
            rows: 0,
            unmetered: 0,
            metered: 0,
            files: Vec::new(),
        }
    }

    #[inline]
    fn put(&mut self, key: &[u8], value: &[u8]) -> Result<()> {
        if self.writer.is_none() {
            let name = format!("{}-{:05}-{:03}.sst", self.cf, self.part, self.files.len());
            let writer = SstFileWriter::create(self.opts);
            writer.open(self.load.cfg.out.join(&name))?;
            self.writer = Some((writer, name));
        }
        let (writer, name) = self.writer.as_mut().unwrap();
        writer
            .put(key, value)
            .with_context(|| format!("failed to write {name}"))?;
        self.rows += 1;
        self.unmetered += key.len() + value.len();
        if self.unmetered as u64 >= (self.load.cfg.sst_bytes / 64).min(WRITE_BYTES as u64) {
            self.unmetered = 0;
            let size = writer.file_size();
            self.load.throttle(size - self.metered);
            self.metered = size;
            if size >= self.load.cfg.sst_bytes {
                self.close()?;
            }
        }
        Ok(())
    }

    fn close(&mut self) -> Result<()> {
        let Some((mut writer, name)) = self.writer.take() else {
            return Ok(());
        };
        writer
            .finish()
            .with_context(|| format!("failed to finish {name}"))?;
        drop(writer);
        let bytes = fs::metadata(self.load.cfg.out.join(&name))?.len();
        self.load.finished_bytes.fetch_add(bytes, Ordering::Relaxed);
        self.files.push(LoadedFile {
            name,
            rows: self.rows,
            bytes,
        });
        self.rows = 0;
        self.unmetered = 0;
        self.metered = 0;
        Ok(())
    }

    fn finish(mut self) -> Result<Vec<LoadedFile>> {
        self.close()?;
        Ok(self.files)
    }
}

// ============================================================================
// The load
// ============================================================================

/// A piece of an AppendVec, whole records only.
struct Piece {
    buf: Vec<u8>,
    len: usize,
    file: u32,
    slot: u64,
    /// Place of the piece in its AppendVec.
    offset: u64,
}

/// Pieces between the decoder and the workers. The buffers go back and are used again.
struct Pieces {
    state: Mutex<PiecesState>,
    ready: Condvar,
    room: Condvar,
    limit: usize,
}

#[derive(Default)]
struct PiecesState {
    waiting: VecDeque<Piece>,
    buffers: Vec<Vec<u8>>,
    closed: bool,
    failed: bool,
}

impl Pieces {
    fn new(limit: usize) -> Self {
        Self {
            state: Mutex::default(),
            ready: Condvar::new(),
            room: Condvar::new(),
            limit,
        }
    }

    fn buffer(&self, len: usize) -> Vec<u8> {
        let mut buf = self.state.lock().unwrap().buffers.pop().unwrap_or_default();
        if buf.len() < len {
            buf.resize(len, 0);
        }
        buf
    }

    fn push(&self, piece: Piece) -> Result<()> {
        let mut state = self.state.lock().unwrap();
        while state.waiting.len() >= self.limit && !state.failed {
            state = self.room.wait(state).unwrap();
        }
        if state.failed {
            bail!("a worker has stopped");
        }
        state.waiting.push_back(piece);
        drop(state);
        self.ready.notify_one();
        Ok(())
    }

    fn pop(&self) -> Option<Piece> {
        let mut state = self.state.lock().unwrap();
        loop {
            if state.failed {
                return None;
            }
            if let Some(piece) = state.waiting.pop_front() {
                drop(state);
                self.room.notify_one();
                return Some(piece);
            }
            if state.closed {
                return None;
            }
            state = self.ready.wait(state).unwrap();
        }
    }

    fn give_back(&self, buf: Vec<u8>) {
        self.state.lock().unwrap().buffers.push(buf);
    }

    fn close(&self, failed: bool) {
        let mut state = self.state.lock().unwrap();
        state.closed = true;
        state.failed |= failed;
        drop(state);
        self.ready.notify_all();
        self.room.notify_all();
    }
}

/// A local archive, read from its beginning past the page cache.
pub struct ArchiveFile {
    file: File,
    /// Place of the next byte that was not given out yet.
    offset: u64,
    /// Whole blocks of the file, and which part of them is still to be given out.
    block: DirectBuf,
    pos: usize,
    len: usize,
}

impl ArchiveFile {
    const BLOCK: usize = 8 << 20;

    pub fn open(path: &Path) -> io::Result<Self> {
        Ok(Self {
            file: open_direct(OpenOptions::new().read(true), path)?,
            offset: 0,
            block: DirectBuf::new(Self::BLOCK),
            pos: 0,
            len: 0,
        })
    }

    /// The same for a file that is open already, whatever became of its name.
    pub fn of(file: &File) -> io::Result<Self> {
        #[cfg(target_os = "linux")]
        {
            use std::os::fd::AsRawFd;
            Self::open(Path::new(&format!("/proc/self/fd/{}", file.as_raw_fd())))
        }
        #[cfg(not(target_os = "linux"))]
        Ok(Self {
            file: file.try_clone()?,
            offset: 0,
            block: DirectBuf::new(Self::BLOCK),
            pos: 0,
            len: 0,
        })
    }

    /// Reads on from where the last call has ended, up to `end` at most. The bytes behind it may not be written
    /// yet, so they are not looked at. Returns 0 at `end` and at the present end of the file.
    pub fn read_before(&mut self, buf: &mut [u8], end: u64) -> io::Result<usize> {
        if self.pos == self.len {
            let skip = (self.offset % DIRECT_ALIGN as u64) as usize;
            let start = self.offset - skip as u64;
            let written = end.saturating_sub(start).min(self.block.len() as u64) as usize;
            let n = read_some_at(&self.file, &mut self.block, start)?.min(written);
            self.len = n;
            self.pos = skip.min(n);
        }
        let n = buf.len().min(self.len - self.pos);
        buf[..n].copy_from_slice(&self.block[self.pos..self.pos + n]);
        self.pos += n;
        self.offset += n as u64;
        Ok(n)
    }
}

impl Read for ArchiveFile {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        self.read_before(buf, u64::MAX)
    }
}

/// Reads the compressed archive on a thread of its own, so the decoder never waits for the disk.
struct AheadReader {
    full: mpsc::Receiver<io::Result<Vec<u8>>>,
    empty: mpsc::Sender<Vec<u8>>,
    cur: Vec<u8>,
    pos: usize,
}

impl AheadReader {
    const CHUNK: usize = 8 << 20;

    fn start<'scope, R: Read + Send + 'scope>(
        scope: &'scope std::thread::Scope<'scope, '_>,
        load: &'scope Load,
        mut source: R,
    ) -> Self {
        let (full_tx, full) = mpsc::sync_channel(16);
        let (empty, empty_rx) = mpsc::channel::<Vec<u8>>();
        scope.spawn(move || {
            let mut left = load.cfg.max_input.unwrap_or(u64::MAX);
            loop {
                let mut buf = empty_rx.try_recv().unwrap_or_default();
                buf.clear();
                let read = (&mut source)
                    .take(left.min(Self::CHUNK as u64))
                    .read_to_end(&mut buf);
                let end = !matches!(read, Ok(1..));
                left -= buf.len() as u64;
                load.input_bytes.fetch_add(buf.len() as u64, Ordering::Relaxed);
                if full_tx.send(read.map(|_| buf)).is_err() || end {
                    return;
                }
            }
        });
        Self {
            full,
            empty,
            cur: Vec::new(),
            pos: 0,
        }
    }
}

impl BufRead for AheadReader {
    fn fill_buf(&mut self) -> io::Result<&[u8]> {
        if self.pos == self.cur.len() {
            let old = std::mem::take(&mut self.cur);
            self.pos = 0;
            if old.capacity() > 0 {
                let _ = self.empty.send(old);
            }
            match self.full.recv() {
                Ok(next) => self.cur = next?,
                Err(_) => return Ok(&[]),
            }
        }
        Ok(&self.cur[self.pos..])
    }

    fn consume(&mut self, n: usize) {
        self.pos += n;
    }
}

impl Read for AheadReader {
    fn read(&mut self, dst: &mut [u8]) -> io::Result<usize> {
        let src = self.fill_buf()?;
        let n = src.len().min(dst.len());
        dst[..n].copy_from_slice(&src[..n]);
        self.consume(n);
        Ok(n)
    }
}

/// Counts what goes through it.
struct Counted<'a, R> {
    inner: R,
    count: &'a AtomicU64,
}

impl<R: Read> Read for Counted<'_, R> {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        let n = self.inner.read(buf)?;
        self.count.fetch_add(n as u64, Ordering::Relaxed);
        Ok(n)
    }
}

/// Lets everything else on the machine go first. Only the calling thread is changed.
pub(crate) fn lower_priority() {
    #[cfg(target_os = "linux")]
    // SAFETY: a plain call; on Linux it takes 0 for the calling thread.
    unsafe {
        libc::setpriority(libc::PRIO_PROCESS, 0, 15);
    }
}

/// Hundreds of partition files are open at the same time, more than a login shell allows.
fn raise_open_file_limit() {
    #[cfg(target_os = "linux")]
    // SAFETY: plain calls with a struct that lives here.
    unsafe {
        let mut limit: libc::rlimit = std::mem::zeroed();
        if libc::getrlimit(libc::RLIMIT_NOFILE, &mut limit) == 0 {
            limit.rlim_cur = limit.rlim_max;
            libc::setrlimit(libc::RLIMIT_NOFILE, &limit);
        }
    }
}

fn sync_dir(dir: &Path) {
    #[cfg(unix)]
    if let Ok(d) = File::open(dir) {
        let _ = d.sync_all();
    }
    #[cfg(not(unix))]
    let _ = dir;
}

/// Memory of this process now and at its highest, in bytes.
fn memory_now_and_peak() -> (u64, u64) {
    let status = fs::read_to_string("/proc/self/status").unwrap_or_default();
    let field = |name: &str| {
        status
            .lines()
            .find_map(|l| l.strip_prefix(name))
            .and_then(|l| l.split_whitespace().next())
            .and_then(|n| n.parse::<u64>().ok())
            .unwrap_or(0)
            * 1024
    };
    (field("VmRSS:"), field("VmHWM:"))
}

/// Keys of the four large index column families that are partitioned, taken from some of the accounts.
#[derive(Default)]
struct Sample {
    owner_tokens: Vec<[u8; WIDE_KEY]>,
    program_accounts: Vec<[u8; WIDE_KEY]>,
    mint_holders: Vec<[u8; WIDE_KEY]>,
    fields: Vec<[u8; WIDE_KEY]>,
}

impl Sample {
    fn add(&mut self, key: &[u8; 32], row: &[u8]) -> Result<()> {
        index_rows(key, row, |index, key, _| {
            match index {
                Index::OwnerTokens => self.owner_tokens.push(wide_key(key)),
                Index::ProgramAccounts => self.program_accounts.push(wide_key(key)),
                Index::MintHolders => self.mint_holders.push(wide_key(key)),
                Index::Fields => self.fields.push(wide_key(key)),
                Index::OwnerByToken | Index::Mirror => {}
            }
            Ok(())
        })?;
        Ok(())
    }

    fn merge(&mut self, other: Sample) {
        self.owner_tokens.extend(other.owner_tokens);
        self.program_accounts.extend(other.program_accounts);
        self.mint_holders.extend(other.mint_holders);
        self.fields.extend(other.fields);
    }
}

struct ArchiveFacts {
    snapshot_slot: u64,
    whole: bool,
}

struct Load {
    cfg: FastloadConfig,
    started: Instant,
    stage: Mutex<&'static str>,
    /// Options of the column families, the same as in the open store.
    options: HashMap<&'static str, Options>,
    input_bytes: AtomicU64,
    unpacked_bytes: AtomicU64,
    records: AtomicU64,
    accounts: AtomicU64,
    deleted: AtomicU64,
    token_accounts: AtomicU64,
    lamports: AtomicU64,
    /// The sum of the accounts that have been sorted.
    sum: Mutex<Lattice>,
    index_rows_in: AtomicU64,
    index_rows_out: AtomicU64,
    partitions_now: AtomicU64,
    partitions_peak: AtomicU64,
    finished_bytes: AtomicU64,
    /// The moment at which the disk has worked off what was given to it, under `write_rate`.
    disk_free_at: Mutex<Instant>,
}

impl Load {
    fn new(cfg: &FastloadConfig) -> Self {
        let options = CfOptions {
            block_cache: Cache::new_lru_cache(8 << 20),
            is_prod: true,
            tuning: DbSiliconTuning::default(),
        };
        Self {
            cfg: cfg.clone(),
            started: Instant::now(),
            stage: Mutex::new("start"),
            options: LOADED_CFS
                .iter()
                .map(|&(cf, _)| (cf, options.of(cf)))
                .collect(),
            input_bytes: AtomicU64::new(0),
            unpacked_bytes: AtomicU64::new(0),
            records: AtomicU64::new(0),
            accounts: AtomicU64::new(0),
            deleted: AtomicU64::new(0),
            token_accounts: AtomicU64::new(0),
            lamports: AtomicU64::new(0),
            sum: Mutex::default(),
            index_rows_in: AtomicU64::new(0),
            index_rows_out: AtomicU64::new(0),
            partitions_now: AtomicU64::new(0),
            partitions_peak: AtomicU64::new(0),
            finished_bytes: AtomicU64::new(0),
            disk_free_at: Mutex::new(Instant::now()),
        }
    }

    fn partition_bytes(&self, delta: i64) {
        if delta >= 0 {
            let now = self.partitions_now.fetch_add(delta as u64, Ordering::Relaxed) + delta as u64;
            self.partitions_peak.fetch_max(now, Ordering::Relaxed);
        } else {
            self.partitions_now
                .fetch_sub(delta.unsigned_abs(), Ordering::Relaxed);
        }
    }

    /// Waits until `bytes` fit under the write limit.
    fn throttle(&self, bytes: u64) {
        let Some(rate) = self.cfg.write_rate else {
            return;
        };
        let turn = {
            let mut free_at = self.disk_free_at.lock().unwrap();
            let turn = (*free_at).max(Instant::now());
            *free_at = turn + Duration::from_secs_f64(bytes as f64 / rate as f64);
            turn
        };
        std::thread::sleep(turn.saturating_duration_since(Instant::now()));
    }

    fn stage(&self, name: &'static str) {
        *self.stage.lock().unwrap() = name;
        info!(seconds = self.started.elapsed().as_secs(), "fastload: {name}");
    }

    fn progress(&self) -> LoadProgress {
        let now = |a: &AtomicU64| a.load(Ordering::Relaxed);
        LoadProgress {
            stage: *self.stage.lock().unwrap(),
            seconds: self.started.elapsed().as_secs_f64(),
            compressed_bytes: now(&self.input_bytes),
            unpacked_bytes: now(&self.unpacked_bytes),
            accounts: now(&self.records),
            owner_tokens: now(&self.token_accounts),
            sorted_accounts: now(&self.accounts),
            index_rows: now(&self.index_rows_in),
            sorted_index_rows: now(&self.index_rows_out),
            partition_bytes: now(&self.partitions_now),
            finished_bytes: now(&self.finished_bytes),
        }
    }

    fn run<R: Read + Send>(&self, source: Source<R>) -> Result<FastloadReport> {
        self.stage("reading the archive");
        let accounts = Partitions::new(&self.cfg.tmp, CF_ACCOUNTS, self.cfg.account_parts);
        let name = source.name.clone();
        let (archive, sample) = self.spread_accounts(source, &accounts)?;
        if self.records.load(Ordering::Relaxed) == 0 {
            bail!("the archive has no accounts");
        }

        self.stage("sorting the accounts");
        let parts = self.cfg.index_parts;
        let index = [
            IndexPartitions::new(&self.cfg.tmp, CF_OWNER_TOKENS, sample.owner_tokens, parts),
            IndexPartitions::new(&self.cfg.tmp, CF_PROGRAM_ACCOUNTS, sample.program_accounts, parts),
            IndexPartitions::new(&self.cfg.tmp, CF_MINT_HOLDERS, sample.mint_holders, parts),
            IndexPartitions::new(&self.cfg.tmp, CF_FIELDS, sample.fields, parts),
            // Stake and vote accounts are few enough for one partition.
            IndexPartitions::new(&self.cfg.tmp, CF_EPOCH_STAKES, Vec::new(), 1),
        ];
        let mut files = self.sort_accounts(&accounts, archive.snapshot_slot, &index)?;
        drop(accounts);
        let (capitalization, hash) = self.compare_with_bank(&archive)?.unzip();

        self.stage("sorting the indexes");
        for (cf, more) in self.sort_indexes(&index)? {
            files.entry(cf).or_default().extend(more);
        }
        for list in files.values_mut() {
            list.sort_by(|a, b| a.name.cmp(&b.name));
        }
        sync_dir(&self.cfg.out);
        self.stage("done");

        Ok(FastloadReport {
            source: name,
            snapshot_slot: archive.snapshot_slot,
            whole_archive: archive.whole,
            records: self.records.load(Ordering::Relaxed),
            accounts: self.accounts.load(Ordering::Relaxed),
            deleted: self.deleted.load(Ordering::Relaxed),
            token_accounts: self.token_accounts.load(Ordering::Relaxed),
            lamports: self.lamports.load(Ordering::Relaxed),
            capitalization,
            empty_holders: true,
            fields: Fields::all().names(),
            hash,
            files,
            seconds: self.started.elapsed().as_secs_f64(),
            peak_memory: memory_now_and_peak().1,
            peak_partition_bytes: self.partitions_peak.load(Ordering::Relaxed),
            finished_bytes: self.finished_bytes.load(Ordering::Relaxed),
        })
    }

    /// All accounts together hold exactly the lamports that the bank counts in its manifest, and add up to the sum
    /// that it has there. If one is missing or too many, or stands there in an old version, that is not so.
    fn compare_with_bank(&self, archive: &ArchiveFacts) -> Result<Option<(u64, String)>> {
        if !archive.whole {
            return Ok(None);
        }
        let manifest = fs::read(self.cfg.out.join(MANIFEST_FILE))?;
        let bank = match parse_manifest_bank_header(&manifest, Some(archive.snapshot_slot)) {
            Ok(bank) => bank.capitalization,
            Err(e) => {
                warn!(error = %e, "cannot compare the accounts with the bank: its manifest is not readable");
                return Ok(None);
            }
        };
        let accounts = self.lamports.load(Ordering::Relaxed);
        if accounts != bank {
            bail!("the accounts hold {accounts} lamports together, but the bank counts {bank}");
        }
        let hash = the_same_sum(&self.sum.lock().unwrap(), &manifest)?;
        Ok(Some((bank, hash)))
    }

    /// Runs `work` on every worker thread and returns what they have made, or the first error.
    fn on_workers<T, F>(&self, count: usize, work: F) -> Result<Vec<T>>
    where
        T: Send,
        F: Fn() -> Result<T> + Sync,
    {
        std::thread::scope(|scope| {
            let handles: Vec<_> = (0..count.max(1))
                .map(|_| {
                    scope.spawn(|| {
                        lower_priority();
                        work()
                    })
                })
                .collect();
            let mut made = Vec::with_capacity(handles.len());
            let mut failed = None;
            for handle in handles {
                match handle.join() {
                    Ok(Ok(value)) => made.push(value),
                    Ok(Err(e)) => failed = failed.or(Some(e)),
                    Err(_) => failed = failed.or(Some(anyhow!("a worker has panicked"))),
                }
            }
            failed.map_or(Ok(made), Err)
        })
    }

    // ---- 1. archive -> account partitions ----------------------------------

    fn spread_accounts<R: Read + Send>(
        &self,
        source: Source<R>,
        to: &Partitions,
    ) -> Result<(ArchiveFacts, Sample)> {
        // One thread decodes, one reads the archive.
        let workers = self.cfg.threads.saturating_sub(2).max(1);
        let pieces = Pieces::new(workers * 2);
        std::thread::scope(|scope| {
            let pieces = &pieces;
            let decoder = scope.spawn(move || {
                lower_priority();
                let result = std::thread::scope(|inner| {
                    let input = AheadReader::start(inner, self, source.read);
                    self.cut_archive(input, source.slot, pieces)
                });
                pieces.close(result.is_err());
                result
            });
            let samples = self.on_workers(workers, || {
                let result = self.spread_pieces(pieces, to);
                if result.is_err() {
                    pieces.close(true);
                }
                result
            });
            let archive = decoder
                .join()
                .unwrap_or_else(|_| Err(anyhow!("the decoder has panicked")));
            // A worker that fails stops the decoder too: its error is the one that says why.
            let samples = samples?;
            let archive = archive?;
            let mut sample = Sample::default();
            samples.into_iter().for_each(|s| sample.merge(s));
            Ok((archive, sample))
        })
    }

    /// Decodes the archive and gives its AppendVecs to the workers.
    fn cut_archive(
        &self,
        input: AheadReader,
        expected_slot: Option<u64>,
        pieces: &Pieces,
    ) -> Result<ArchiveFacts> {
        let mut decoder = zstd::stream::read::Decoder::with_buffer(input)
            .context("failed to start the zstd decoder")?;
        // Larger windows than the usual 128 MiB are fine here.
        let _ = decoder.window_log_max(31);
        let mut tar = tar::Archive::new(Counted {
            inner: decoder,
            count: &self.unpacked_bytes,
        });
        let mut manifest_slot = None;
        let mut newest_slot = 0u64;
        let mut files = 0u32;
        let mut end_of_entries = 0u64;

        let walked = (|| -> Result<()> {
            for entry in tar.entries().context("failed to read the tar")? {
                let mut entry = entry.context("failed to read a tar header")?;
                end_of_entries = entry.raw_file_position() + entry.size().next_multiple_of(512);
                if !entry.header().entry_type().is_file() {
                    continue;
                }
                let path = entry.path().context("invalid path in the tar")?;
                let path = path.to_string_lossy().into_owned();
                if let Some(slot) = parse_manifest_tar_path(&path) {
                    if expected_slot.is_some_and(|expected| expected != slot) {
                        bail!("the archive is of slot {slot}, not of {}", expected_slot.unwrap());
                    }
                    let mut out = File::create(self.cfg.out.join(MANIFEST_FILE))?;
                    io::copy(&mut entry, &mut out).context("failed to keep the manifest")?;
                    out.sync_all()?;
                    manifest_slot = Some(slot);
                } else if let Some(slot) = parse_appendvec_path_slot(&path) {
                    newest_slot = newest_slot.max(slot);
                    self.cut_appendvec(&mut entry, slot, files, pieces)
                        .with_context(|| format!("failed to read {path}"))?;
                    files += 1;
                }
            }
            Ok(())
        })();
        // The rest of the last frame, so its checksum is looked at too.
        let walked = walked.and_then(|()| {
            io::copy(&mut tar.into_inner(), &mut io::sink())
                .context("the archive is damaged at its end")?;
            if self.unpacked_bytes.load(Ordering::Relaxed) < end_of_entries + 1024 {
                bail!("the archive ends without its end marker");
            }
            Ok(())
        });

        let given = self.input_bytes.load(Ordering::Relaxed);
        if self.cfg.max_input.is_some_and(|max| given >= max) {
            // A trial run ends somewhere in the archive, so an error at its end says nothing.
            return Ok(ArchiveFacts {
                snapshot_slot: manifest_slot.or(expected_slot).unwrap_or(newest_slot),
                whole: false,
            });
        }
        walked?;
        Ok(ArchiveFacts {
            snapshot_slot: manifest_slot.context("the archive has no manifest")?,
            whole: true,
        })
    }

    /// Gives one AppendVec to the workers, in pieces if it is large.
    fn cut_appendvec<R: Read>(
        &self,
        entry: &mut tar::Entry<'_, R>,
        slot: u64,
        file: u32,
        pieces: &Pieces,
    ) -> Result<()> {
        let mut left = entry.size();
        let mut offset = 0u64;
        let mut room = self.cfg.piece_bytes;
        let mut buf = pieces.buffer(left.min(room as u64) as usize);
        let mut filled = 0usize;
        loop {
            let want = left.min((room - filled) as u64) as usize;
            if buf.len() < filled + want {
                buf.resize(filled + want, 0);
            }
            entry.read_exact(&mut buf[filled..filled + want])?;
            filled += want;
            left -= want as u64;
            let (whole, ended) = match left {
                0 => (filled, true),
                _ => whole_records_len(&buf[..filled]),
            };
            if !ended && whole == 0 {
                room *= 2; // one record is larger than a piece
                continue;
            }
            // Behind unused room or a broken record nothing counts any more; the tar reader skips it.
            let next = (!ended).then(|| {
                let rest = filled - whole;
                let mut next = pieces.buffer(room.min(rest + left as usize));
                next[..rest].copy_from_slice(&buf[whole..filled]);
                (next, rest)
            });
            pieces.push(Piece {
                buf,
                len: whole,
                file,
                slot,
                offset,
            })?;
            let Some((next, rest)) = next else {
                return Ok(());
            };
            offset += whole as u64;
            (buf, filled) = (next, rest);
        }
    }

    fn spread_pieces(&self, pieces: &Pieces, to: &Partitions) -> Result<Sample> {
        let mut out = Spreader::new(self, to);
        let mut sample = Sample::default();
        let shift = 16 - self.cfg.account_parts.trailing_zeros();
        let mut seen = 0u64;
        let mut row = Vec::new();
        while let Some(piece) = pieces.pop() {
            let mut result = Ok(());
            let report = scan_appendvec(&piece.buf[..piece.len], |place, meta, data| {
                if result.is_err() {
                    return;
                }
                let head = account_row_head(piece.slot, meta);
                let mut record = [0u8; RECORD_HEAD];
                record[0..4].copy_from_slice(&((head.len() + data.len()) as u32).to_le_bytes());
                record[4..8].copy_from_slice(&piece.file.to_le_bytes());
                record[8..12].copy_from_slice(&(((piece.offset + place as u64) / 8) as u32).to_le_bytes());
                record[12..20].copy_from_slice(&meta.write_version_obsolete.to_le_bytes());
                record[20..52].copy_from_slice(&meta.pubkey);
                let part = u16::from_be_bytes([meta.pubkey[0], meta.pubkey[1]]) as usize;
                result = out.push(part.checked_shr(shift).unwrap_or(0), &[&record, &head, data]);
                seen += 1;
                if seen % SAMPLE_EVERY == 0 && result.is_ok() {
                    row.clear();
                    row.extend_from_slice(&head);
                    row.extend_from_slice(data);
                    result = sample.add(&meta.pubkey, &row);
                }
            });
            result?;
            self.records.fetch_add(report.accounts_parsed, Ordering::Relaxed);
            pieces.give_back(piece.buf);
        }
        out.finish()?;
        Ok(sample)
    }

    // ---- 2. account partitions -> accounts, owner_by_token, index partitions

    fn sort_accounts(
        &self,
        from: &Partitions,
        snapshot_slot: u64,
        index: &[IndexPartitions; 5],
    ) -> Result<BTreeMap<String, Vec<LoadedFile>>> {
        let next = AtomicU64::new(0);
        let failed = AtomicBool::new(false);
        let made = self.on_workers(self.cfg.threads, || {
            let result = (|| {
                let mut spread: Vec<Spreader<'_>> =
                    index.iter().map(|i| Spreader::new(self, &i.parts)).collect();
                let mut files: Vec<(&'static str, Vec<LoadedFile>)> = Vec::new();
                let mut io = DirectBuf::new(READ_BYTES);
                let (mut raw, mut order) = (Vec::new(), Vec::new());
                loop {
                    let part = next.fetch_add(1, Ordering::Relaxed) as usize;
                    if part >= from.parts.len() || failed.load(Ordering::Acquire) {
                        break;
                    }
                    let records = from.take(self, part, &mut raw, &mut io)?;
                    order.clear();
                    order.reserve(records as usize);
                    newest_versions(&raw, &mut order);
                    files.extend(self.write_account_partition(
                        part,
                        snapshot_slot,
                        &mut raw,
                        &order,
                        index,
                        &mut spread,
                    )?);
                }
                for s in spread {
                    s.finish()?;
                }
                Ok(files)
            })();
            if result.is_err() {
                failed.store(true, Ordering::Release);
            }
            result
        })?;
        let mut files: BTreeMap<String, Vec<LoadedFile>> = BTreeMap::new();
        for (cf, more) in made.into_iter().flatten() {
            files.entry(cf.to_string()).or_default().extend(more);
        }
        Ok(files)
    }

    fn write_account_partition(
        &self,
        part: usize,
        snapshot_slot: u64,
        raw: &mut [u8],
        order: &[(u64, u64)],
        index: &[IndexPartitions; 5],
        spread: &mut [Spreader<'_>],
    ) -> Result<[(&'static str, Vec<LoadedFile>); 2]> {
        let mut accounts = Sink::new(self, CF_ACCOUNTS, &self.options[CF_ACCOUNTS], part);
        let mut owners = Sink::new(self, CF_OWNER_BY_TOKEN, &self.options[CF_OWNER_BY_TOKEN], part);
        let (mut kept, mut deleted, mut tokens, mut rows) = (0u64, 0u64, 0u64, 0u64);
        let mut lamports = 0u64;
        let mut sum = Lattice::default();
        for &(_, at) in order {
            let at = at as usize;
            let (head, value) = raw[at..].split_at_mut(RECORD_HEAD);
            let len = u32::from_le_bytes(head[0..4].try_into().unwrap()) as usize;
            let k: &[u8; 32] = head[20..52].try_into().unwrap();
            let row = &mut value[..len];
            row[0..8].copy_from_slice(&snapshot_slot.to_le_bytes());
            let row = &*row;
            accounts.put(k, row)?;
            add_row(&mut sum, k, row)?;
            kept += 1;
            match u64::from_le_bytes(row[8..16].try_into().unwrap()) {
                0 => deleted += 1,
                n => lamports = lamports.wrapping_add(n),
            }
            let is_token = index_rows(k, row, |which, key, value| {
                let to = match which {
                    Index::OwnerByToken => return owners.put(key, value),
                    Index::OwnerTokens => 0,
                    Index::ProgramAccounts => 1,
                    Index::MintHolders => 2,
                    Index::Fields => 3,
                    Index::Mirror => 4,
                };
                rows += 1;
                let mut head = [0u8; ROW_HEAD];
                head[0] = key.len() as u8;
                head[1..5].copy_from_slice(&(value.len() as u32).to_le_bytes());
                spread[to].push(index[to].part_of(key), &[&head, key, value])
            })?;
            tokens += u64::from(is_token);
        }
        self.accounts.fetch_add(kept, Ordering::Relaxed);
        self.deleted.fetch_add(deleted, Ordering::Relaxed);
        self.token_accounts.fetch_add(tokens, Ordering::Relaxed);
        self.lamports.fetch_add(lamports, Ordering::Relaxed);
        self.sum.lock().unwrap().add(&sum);
        self.index_rows_in.fetch_add(rows, Ordering::Relaxed);
        Ok([
            (CF_ACCOUNTS, accounts.finish()?),
            (CF_OWNER_BY_TOKEN, owners.finish()?),
        ])
    }

    // ---- 3. index partitions -> index column families ----------------------

    fn sort_indexes(&self, index: &[IndexPartitions; 5]) -> Result<Vec<(String, Vec<LoadedFile>)>> {
        let jobs: Vec<(&IndexPartitions, usize)> = index
            .iter()
            .flat_map(|i| (0..i.parts.parts.len()).map(move |part| (i, part)))
            .collect();
        let next = AtomicU64::new(0);
        let failed = AtomicBool::new(false);
        let made = self.on_workers(self.cfg.threads, || {
            let result = (|| {
                let mut files = Vec::new();
                let mut io = DirectBuf::new(READ_BYTES);
                let (mut raw, mut order) = (Vec::new(), Vec::new());
                while let Some(&(i, part)) = jobs.get(next.fetch_add(1, Ordering::Relaxed) as usize) {
                    if failed.load(Ordering::Acquire) {
                        break;
                    }
                    let rows = i.parts.take(self, part, &mut raw, &mut io)?;
                    let made = self.sort_index_partition(i.cf, part, &raw, rows, &mut order)?;
                    files.push((i.cf.to_string(), made));
                    self.index_rows_out.fetch_add(rows, Ordering::Relaxed);
                }
                Ok(files)
            })();
            if result.is_err() {
                failed.store(true, Ordering::Release);
            }
            result
        })?;
        Ok(made.into_iter().flatten().collect())
    }

    fn sort_index_partition(
        &self,
        cf: &'static str,
        part: usize,
        raw: &[u8],
        rows: u64,
        order: &mut Vec<(u128, u64)>,
    ) -> Result<Vec<LoadedFile>> {
        let head = |at: usize| {
            let key = raw[at] as usize;
            let value = u32::from_le_bytes(raw[at + 1..at + 5].try_into().unwrap()) as usize;
            (key, value)
        };
        let key = |at: u64| {
            let at = at as usize;
            &raw[at + ROW_HEAD..at + ROW_HEAD + raw[at] as usize]
        };
        // The keys of a partition begin alike (all accounts of one program), so the number that decides most
        // comparisons is taken from behind what they all share.
        let mut places = Vec::with_capacity(rows as usize);
        let mut at = 0usize;
        let mut shared = usize::MAX;
        while at < raw.len() {
            let (key_len, value_len) = head(at);
            places.push(at as u64);
            let (first, this) = (key(0), key(at as u64));
            shared = shared.min(key_len);
            if first[..shared] != this[..shared] {
                shared = first.iter().zip(this).take_while(|(a, b)| a == b).count();
            }
            at += ROW_HEAD + key_len + value_len;
        }
        order.clear();
        order.extend(places.into_iter().map(|at| {
            let rest = &key(at)[shared..];
            let mut bytes = [0u8; 16];
            let n = rest.len().min(16);
            bytes[..n].copy_from_slice(&rest[..n]);
            (u128::from_be_bytes(bytes), at)
        }));
        order.sort_unstable_by(|a, b| a.0.cmp(&b.0).then_with(|| key(a.1).cmp(key(b.1))));

        let mut sink = Sink::new(self, cf, &self.options[cf], part);
        for &(_, at) in order.iter() {
            let at = at as usize;
            let (key_len, value_len) = head(at);
            let value = at + ROW_HEAD + key_len;
            sink.put(&raw[at + ROW_HEAD..value], &raw[value..value + value_len])?;
        }
        sink.finish()
    }
}

// ============================================================================
// The sum of all accounts
// ============================================================================

/// Adds a row of `accounts` as it is stored.
fn add_row(sum: &mut Lattice, key: &[u8; 32], row: &[u8]) -> Result<()> {
    let head = row.first_chunk::<STORED_ACCOUNT_HEADER_BYTES>().ok_or_else(|| anyhow!("a row is too short"))?;
    let lamports = u64::from_le_bytes(head[8..16].try_into().unwrap());
    let owner = head[16..48].try_into().unwrap();
    sum.add_account(key, lamports, owner, head[48] != 0, &row[STORED_ACCOUNT_HEADER_BYTES..]);
    Ok(())
}

/// The hash of `sum`, if the bank has the same one in its manifest.
fn the_same_sum(sum: &Lattice, manifest: &[u8]) -> Result<String> {
    let hash = sum.name();
    if Lattice::in_manifest(manifest, &hash).is_none() {
        bail!("the accounts add up to {hash}, which is not the sum that the bank has in its manifest");
    }
    Ok(hash)
}

/// Reads all rows of the column family `accounts` and returns their sum and their number.
fn sum_of_accounts(db: &DB, accounts: &str, threads: usize) -> Result<(Lattice, u64)> {
    /// The first bits of the key tell to which part an account belongs.
    const PARTS: u32 = 4096;
    let next = AtomicU64::new(0);
    let read = || -> Result<(Lattice, u64)> {
        lower_priority();
        let cf = db.cf_handle(accounts).ok_or_else(|| anyhow!("missing column family: {accounts}"))?;
        let (mut sum, mut rows) = (Lattice::default(), 0);
        loop {
            let part = next.fetch_add(1, Ordering::Relaxed) as u32;
            if part >= PARTS {
                return Ok((sum, rows));
            }
            let begin = |part: u32| (part * (u32::MAX / PARTS + 1)).to_be_bytes();
            let mut ropts = ReadOptions::default();
            ropts.fill_cache(false);
            ropts.set_total_order_seek(true);
            ropts.set_readahead_size(READ_BYTES);
            if part + 1 < PARTS {
                ropts.set_iterate_upper_bound(begin(part + 1));
            }
            for row in db.iterator_cf_opt(&cf, ropts, IteratorMode::From(&begin(part), Direction::Forward)) {
                let (key, row) = row?;
                add_row(&mut sum, key.as_ref().try_into()?, &row)?;
                rows += 1;
            }
        }
    };
    let (mut sum, mut rows) = (Lattice::default(), 0);
    std::thread::scope(|scope| -> Result<()> {
        let readers: Vec<_> = (0..threads.max(1)).map(|_| scope.spawn(read)).collect();
        for reader in readers {
            let (some, more) = reader.join().map_err(|_| anyhow!("a reader has panicked"))??;
            sum.add(&some);
            rows += more;
        }
        Ok(())
    })?;
    Ok((sum, rows))
}

/// Reads the accounts of a finished load once more, from the files that the store takes over, and returns the hash of
/// their sum. It is an error if the bank has another one, or if the number of rows is not the one in the report.
fn check_finished(dir: &Path, tmp: &Path, threads: usize) -> Result<String> {
    let report = read_report(dir)?;
    let options = CfOptions {
        block_cache: Cache::new_lru_cache(256 << 20),
        is_prod: true,
        tuning: DbSiliconTuning::default(),
    };
    let mut db_opts = Options::default();
    db_opts.create_if_missing(true);
    db_opts.create_missing_column_families(true);
    db_opts.set_use_direct_reads(cfg!(target_os = "linux"));
    let links = tmp.join("links");
    fs::create_dir_all(&links)?;
    let families = [("default", Options::default()), (CF_ACCOUNTS, options.of(CF_ACCOUNTS))];
    let db = DB::open_cf_with_opts(&db_opts, tmp.join("db"), families)?;
    {
        let cf = db.cf_handle(CF_ACCOUNTS).ok_or_else(|| anyhow!("missing column family: {CF_ACCOUNTS}"))?;
        ingest_files(&db, &cf, dir, &links, report.files.get(CF_ACCOUNTS).map_or(&[], Vec::as_slice))?;
    }
    let (sum, rows) = sum_of_accounts(&db, CF_ACCOUNTS, threads)?;
    if rows != report.accounts {
        bail!("the files hold {rows} accounts, not {}", report.accounts);
    }
    the_same_sum(&sum, &fs::read(dir.join(MANIFEST_FILE))?)
}

/// What the accounts of a store add up to, one that nobody else has open. A snapshot of the same slot has the same
/// hash in its name if every account is right.
#[derive(Debug, PartialEq, Eq, Serialize)]
struct StoreSum {
    slot: u64,
    hash: String,
    accounts: u64,
    /// Accounts whose value is not certain at `slot`.
    in_doubt: u64,
}

fn sum_of_store(path: &Path, threads: usize) -> Result<StoreSum> {
    if !path.join("CURRENT").exists() {
        bail!("there is no store in {}", path.display());
    }
    let db = StateDb::open(path, 256)?;
    let (sum, accounts) = sum_of_accounts(&db.db, db.account_set.name_of(CF_ACCOUNTS), threads)?;
    let in_doubt = db.exact.view.load().lost.len() as u64;
    Ok(StoreSum { slot: db.exact_slot(), hash: sum.name(), accounts, in_doubt })
}

// ============================================================================
// Hand-over to the store
// ============================================================================

/// Says which of the two sets of column families is in use, see [`AccountSet`].
const META_ACCOUNT_SET: &[u8] = b"account_set";
/// RocksDB lets no write through while it takes files over, so it gets them in groups.
const FILES_PER_INGEST: usize = 64;
/// How long requests that have begun before the swap may go on reading the old rows.
const GRACE: Duration = Duration::from_secs(if cfg!(test) { 0 } else { 5 });

/// What the options of a column family are made of, for the ones that are created later.
#[derive(Clone)]
pub(super) struct CfOptions {
    pub(super) block_cache: Cache,
    pub(super) is_prod: bool,
    pub(super) tuning: DbSiliconTuning,
}

impl CfOptions {
    /// Options of the column family `name`, whichever set or volume it belongs to.
    pub(super) fn of(&self, name: &str) -> Options {
        let name = name.strip_suffix("~2").unwrap_or(name);
        let volume = name.split_once('@').filter(|_| history::is_of_volume(name));
        let name = volume.map_or(name, |(kind, _)| kind);
        column_family_options(name, &self.block_cache, self.is_prod, self.tuning)
    }
}

/// The column families of accounts exist in two sets of names. One is in use. A finished load is put into the
/// other, and then the two change places in one step.
pub(super) struct AccountSet {
    second: AtomicBool,
    options: CfOptions,
}

/// The names of the second set. Only a store that has taken over a finished load has these families.
pub(super) fn second_names() -> impl Iterator<Item = &'static str> {
    LOADED_CFS.iter().map(|&(_, second)| second)
}

/// Names of the column families to open: what the store has, or all of them if it is new.
pub(super) fn families_to_open(db_opts: &Options, path: &Path) -> Vec<String> {
    let all = DB::list_cf(db_opts, path).unwrap_or_default();
    let there = |name: &str| all.iter().any(|t| t == name);
    let second_only = |name: &str| {
        LOADED_CFS
            .iter()
            .any(|&(first, second)| first == name && !there(first) && there(second))
    };
    ALL_CFS
        .into_iter()
        .filter(|name| !second_only(name))
        .chain(LOADED_CFS.iter().map(|&(_, second)| second).filter(|name| there(name)))
        .chain(all.iter().map(String::as_str).filter(|name| history::is_of_volume(name)))
        .map(String::from)
        .collect()
}

impl AccountSet {
    /// Finds out which set is in use and removes what a hand-over has left of the other one.
    pub(super) fn open(db: &DB, options: CfOptions) -> Result<Self> {
        let meta = db
            .cf_handle(CF_META)
            .ok_or_else(|| anyhow!("missing meta column family"))?;
        let second = db.get_cf(&meta, META_ACCOUNT_SET)?.as_deref() == Some(&[1]);
        let set = Self {
            second: AtomicBool::new(second),
            options,
        };
        for (first, _) in LOADED_CFS {
            let name = set.name_of(first);
            if db.cf_handle(name).is_some() {
                continue;
            }
            if first != CF_FIELDS {
                bail!("missing column family: {name}");
            }
            // The store is older than this one. It is filled in the background, see `fill_fields`.
            db.create_cf(name, &set.options.of(name))?;
        }
        set.drop_other(db)?;
        Ok(set)
    }

    /// The name under which the column family `name` is stored right now.
    #[inline]
    pub(super) fn name_of<'n>(&self, name: &'n str) -> &'n str {
        if !self.second.load(Ordering::Acquire) {
            return name;
        }
        LOADED_CFS
            .iter()
            .find(|(first, _)| *first == name)
            .map_or(name, |&(_, second)| second)
    }

    /// The same for the set that is not in use.
    fn other_name_of(&self, name: &str) -> Result<&'static str> {
        let second_in_use = self.second.load(Ordering::Acquire);
        LOADED_CFS
            .iter()
            .find(|(first, _)| *first == name)
            .map(|&(first, second)| if second_in_use { first } else { second })
            .ok_or_else(|| anyhow!("a load does not fill the column family {name}"))
    }

    fn drop_other(&self, db: &DB) -> Result<()> {
        for (first, _) in LOADED_CFS {
            let name = self.other_name_of(first)?;
            if db.cf_handle(name).is_some() {
                db.drop_cf(name)?;
            }
        }
        Ok(())
    }
}

/// What the service gets back from [`load`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct LoadSummary {
    pub snapshot_slot: u64,
    pub bytes: u64,
    pub accounts: u64,
    pub owner_tokens: u64,
}

/// Loads a full snapshot from `source` and puts it in the place of the rows of accounts in `db`. Nothing of it
/// is visible before the end. It blocks for as long as the archive takes, and some minutes more.
///
/// If a finished load of this slot lies in the folder of the store ([`finished_slot`]), that one is taken and
/// `source` is not read. One that cannot be handed over is put aside, so it does not stand in the way again. It
/// stays where it is if only the disk is full, or something like that: then the next call takes it.
///
/// `is_needed` is asked right before the hand-over. If the store has found something better meanwhile, it stays.
pub fn load<R: Read + Send>(
    source: R,
    db: &StateDb,
    url_slot: u64,
    is_needed: &(dyn Fn() -> bool + Sync),
    on_progress: &(dyn Fn(LoadProgress) + Sync),
) -> Result<LoadSummary> {
    let dir = folder_of(db);
    let mut refused = String::new();
    if finished_slot(db) == Some(url_slot) {
        match hand_over(db) {
            Ok(report) => return Ok(LoadSummary::of(&report, 0)),
            Err(e) if finished_slot(db) == Some(url_slot) => return Err(e),
            Err(e) => {
                warn!("{e:#}");
                refused = format!("; {e:#}");
            }
        }
    }
    if dir.exists() {
        fs::remove_dir_all(&dir)?;
    }
    let mut cfg = FastloadConfig::new(dir.clone());
    // The service goes on answering in the meantime.
    cfg.threads = (cfg.threads / 2).max(2);
    cfg.account_parts = 2048;
    let bytes = AtomicU64::new(0);
    let source = Source {
        name: format!("snapshot-{url_slot}"),
        slot: Some(url_slot),
        read: source,
    };
    run(&cfg, source, &|now| {
        bytes.store(now.compressed_bytes, Ordering::Relaxed);
        on_progress(now);
    })
    .with_context(|| format!("failed to load the snapshot of slot {url_slot}{refused}"))?;
    if !is_needed() {
        fs::remove_dir_all(&dir)?;
        bail!("the full snapshot of slot {url_slot} is not needed any more");
    }
    let report = hand_over(db)?;
    Ok(LoadSummary::of(&report, bytes.into_inner()))
}

/// Hands over the finished load in the folder of the store, and puts it aside if it cannot be used.
fn hand_over(db: &StateDb) -> Result<FastloadReport> {
    let (dir, aside) = (folder_of(db), folder_of_refused(db));
    let error = match db.adopt_fastload(&dir) {
        Ok(report) => {
            let _ = fs::remove_dir_all(&aside);
            return Ok(report);
        }
        Err(e) => e,
    };
    if passes(&error) {
        return Err(error.context(format!("the finished load in {} has to wait", dir.display())));
    }
    if aside.exists() {
        fs::remove_dir_all(&aside)?;
    }
    fs::rename(&dir, &aside)?;
    Err(error.context(format!("the finished load in {} is not usable", dir.display())))
}

/// Whether an error has nothing to do with the files of a load and may be over at the next try. RocksDB tells the
/// reason only in words, and they are the same as those of the system.
fn passes(error: &anyhow::Error) -> bool {
    let why = format!("{error:#}");
    ["No space left on device", "Disk quota exceeded", "Too many open files", "Cannot allocate memory"]
        .iter()
        .any(|reason| why.contains(reason))
}

impl LoadSummary {
    fn of(report: &FastloadReport, bytes: u64) -> Self {
        Self {
            snapshot_slot: report.snapshot_slot,
            bytes,
            accounts: report.accounts,
            owner_tokens: report.token_accounts,
        }
    }
}

/// The slot of a finished load that waits in the folder of the store: one from before a restart, or one that was
/// made elsewhere and put there. [`load`] with this slot hands it over without reading its source.
pub fn finished_slot(db: &StateDb) -> Option<u64> {
    finished_in(&folder_of(db))
}

fn finished_in(dir: &Path) -> Option<u64> {
    let report = read_report(dir).ok()?;
    report.whole_archive.then_some(report.snapshot_slot)
}

/// Gives a load that was put aside another chance. Its fault may be over, for example if it belonged to somebody
/// else.
pub fn bring_back_refused(db: &StateDb) -> Result<()> {
    let (dir, aside) = (folder_of(db), folder_of_refused(db));
    if aside.exists() && !dir.exists() {
        fs::rename(&aside, &dir)?;
    }
    Ok(())
}

/// Deletes the load that was put aside. `false` if there is none.
pub fn delete_refused(db: &StateDb) -> Result<bool> {
    let aside = folder_of_refused(db);
    Ok(aside.exists() && delete(&aside).map(|()| true)?)
}

/// Deletes what loads have left in the folder of the store, but not a finished one that is newer than `slot`.
pub fn delete_leftovers(db: &StateDb, slot: u64) -> Result<()> {
    for dir in [folder_of(db), folder_of_refused(db)] {
        if dir.exists() && finished_in(&dir).is_none_or(|finished| finished <= slot) {
            delete(&dir)?;
        }
    }
    Ok(())
}

fn delete(dir: &Path) -> Result<()> {
    info!("deleting {}, nobody needs it any more", dir.display());
    fs::remove_dir_all(dir).with_context(|| format!("failed to delete {}", dir.display()))
}

fn folder_of(db: &StateDb) -> PathBuf {
    db.path.join("fastload")
}

fn folder_of_refused(db: &StateDb) -> PathBuf {
    db.path.join("fastload.refused")
}

fn read_report(dir: &Path) -> Result<FastloadReport> {
    let path = dir.join(REPORT_FILE);
    let json = fs::read(&path).with_context(|| format!("no finished load: {}", path.display()))?;
    serde_json::from_slice(&json).with_context(|| format!("failed to read {}", path.display()))
}

/// Lets RocksDB take `files` of `dir` over into `cf`. It gets hard links, which it moves away from `links`.
fn ingest_files(
    db: &DB,
    cf: &Arc<BoundColumnFamily<'_>>,
    dir: &Path,
    links: &Path,
    files: &[LoadedFile],
) -> Result<()> {
    let mut opts = IngestExternalFileOptions::default();
    opts.set_move_files(true);
    for files in files.chunks(FILES_PER_INGEST) {
        let mut paths = Vec::with_capacity(files.len());
        for file in files {
            let from = dir.join(&file.name);
            let size = fs::metadata(&from)
                .with_context(|| format!("missing file {}", from.display()))?
                .len();
            if size != file.bytes {
                bail!("{} has {size} bytes, not {}", from.display(), file.bytes);
            }
            let link = links.join(&file.name);
            fs::hard_link(&from, &link)?;
            paths.push(link);
        }
        db.ingest_external_file_cf_opts(cf, &opts, paths)
            .context("RocksDB did not take the finished files")?;
    }
    Ok(())
}

impl StateDb {
    /// Puts a finished load in the place of all rows of accounts and deletes its folder.
    ///
    /// None of the rows that the store had is kept, whatever its slot. A row of a layer that belongs to another
    /// full snapshot cannot be combined with this one: a validator leaves an account that was opened and closed
    /// again after its base out of the next layer without a word, so it would stay alive here for ever. After the
    /// hand-over the store holds the accounts of the snapshot and nothing else, and newer layers go on top.
    ///
    /// Blocks, transactions, signatures, dirty slots, proofs and the records of epochs are not touched. The store
    /// answers from the old rows until everything is in place, and from the new ones after that. A crash on the
    /// way leaves the folder, so it can simply be done again.
    pub fn adopt_fastload(&self, dir: &Path) -> Result<FastloadReport> {
        let report = read_report(dir)?;
        if !report.whole_archive {
            bail!("{} holds only the beginning of an archive", dir.display());
        }
        self.check_is_ours(&report)?;
        self.adopt(dir, &report)?;
        // The report goes first: without it the rest is not taken for a finished load.
        if let Err(e) = fs::remove_file(dir.join(REPORT_FILE)).and_then(|()| fs::remove_dir_all(dir)) {
            warn!(error = %e, "failed to remove {}", dir.display());
        }
        Ok(report)
    }

    /// Refuses a load that cannot be of our chain, however sound it is in itself: from a slot that the chain has not
    /// reached, or with far fewer accounts than those whose place it would take. Hosts that hand out such snapshots
    /// were seen in the gossip of mainnet.
    fn check_is_ours(&self, report: &FastloadReport) -> Result<()> {
        let (slot, newest) = (report.snapshot_slot, self.indexed_slot());
        if newest > 0 && slot > newest {
            bail!("it is of slot {slot}, and our own chain has only come to slot {newest}");
        }
        let known = self.accounts_count.load(Ordering::Acquire);
        if self.covers_all() && report.accounts < known / 2 {
            bail!("it has only {} accounts, and we know {known}", report.accounts);
        }
        Ok(())
    }

    fn adopt(&self, dir: &Path, report: &FastloadReport) -> Result<()> {
        let started = Instant::now();
        let slot = report.snapshot_slot;
        let set = &self.account_set;
        info!(slot, accounts = report.accounts, "hand-over of a full load begins");
        #[cfg(test)]
        self.break_here(crate::exact::Broken::HandOver)?;

        self.fill_other_set(dir, report)?;
        // The records of epochs go to the set that is in use; the swap takes them along.
        crate::snapshot::persist_manifest(self, slot, &fs::read(dir.join(MANIFEST_FILE))?)?;
        info!(seconds = started.elapsed().as_secs(), "the finished files are in the store");

        let former_accounts = self.accounts_count.load(Ordering::Acquire);
        self.start_over(slot, || self.swap_accounts(report))?;
        info!(
            seconds = started.elapsed().as_secs(),
            slot,
            accounts = report.accounts,
            former_accounts,
            "the store answers from the full load; none of its former account and index rows were kept"
        );

        // Whoever has begun before the swap still reads the old rows and may put one into a cache.
        std::thread::sleep(GRACE);
        self.forget_cached_rows();
        // The old set is not dropped while the service runs: a write that is late would then count as a failure of
        // the whole store. Its files go now, the rest at the next start.
        for (cf, _) in LOADED_CFS {
            if let Some(cf) = self.db.cf_handle(set.other_name_of(cf)?) {
                let deleted = self.db.delete_file_in_range_cf(&cf, [0u8; WIDE_KEY], [0xffu8; WIDE_KEY]);
                if let Err(e) = deleted {
                    warn!(error = %e, "the former rows take room until the next start");
                }
            }
        }
        info!(seconds = started.elapsed().as_secs(), "hand-over of a full load is done");
        Ok(())
    }

    /// The set that was filled from `report` comes into use, in one step and safe on disk.
    fn swap_accounts(&self, report: &FastloadReport) -> Result<()> {
        let _guard = self
            .account_write_lock
            .lock()
            .map_err(|_| anyhow!("state db account write lock poisoned"))?;
        let set = &self.account_set;
        let mut batch = WriteBatch::default();
        // `epoch_stakes` holds more than mirrored accounts: the records of epochs, which have other sources too.
        let (from, to) = (self.cf(CF_EPOCH_STAKES)?, self.other_cf(CF_EPOCH_STAKES)?);
        let records = IteratorMode::From(&[MIRROR_PREFIX_END], Direction::Forward);
        for row in self.db.iterator_cf(&from, records) {
            let (key, value) = row?;
            batch.put_cf(&to, key, value);
        }
        let second = !set.second.load(Ordering::Acquire);
        let meta = self.cf(CF_META)?;
        batch.put_cf(&meta, META_ACCOUNT_SET, [second as u8]);
        // A store that was ready before is hours behind now, until the layers lie on the new load.
        batch.put_cf(&meta, META_SNAPSHOT_READY, [0u8]);
        batch.put_cf(&meta, META_ACCOUNTS_COUNT, report.accounts.to_le_bytes());
        batch.put_cf(&meta, META_OWNER_TOKENS_COUNT, report.token_accounts.to_le_bytes());
        batch.put_cf(&meta, META_STAKE_VOTE_MIRRORED, [1u8]);
        batch.put_cf(&meta, META_INDEXES_READY, [1u8]);
        batch.put_cf(&meta, META_EMPTY_HOLDERS, [report.empty_holders as u8]);
        let fields = Fields::named(&report.fields);
        fields.put(&mut batch, &meta);
        let mut wopts = WriteOptions::default();
        wopts.set_sync(true);
        self.db.write_opt(batch, &wopts)?;

        self.snapshot_ready.store(false, Ordering::Release);
        set.second.store(second, Ordering::Release);
        self.accounts_count.store(report.accounts, Ordering::Release);
        self.owner_tokens_count
            .store(report.token_accounts, Ordering::Release);
        self.stake_vote_mirrored.store(true, Ordering::Release);
        self.indexes_ready.store(true, Ordering::Release);
        self.empty_holders.store(report.empty_holders, Ordering::Release);
        self.fields.store(fields.0, Ordering::Release);
        self.forget_cached_rows();
        // What accounts were before a block was read from the old rows.
        let mut ring = self.prestate_ring.write();
        let last = ring.by_slot.keys().next_back().copied().unwrap_or(0);
        let evicted_through_slot = ring.evicted_through_slot.max(last);
        let empty = PrestateUndoRing::new(ring.max_slots, ring.max_bytes);
        *ring = PrestateUndoRing { evicted_through_slot, ..empty };
        Ok(())
    }

    /// A column family of the set that is not in use.
    fn other_cf(&self, name: &str) -> Result<Arc<BoundColumnFamily<'_>>> {
        let name = self.account_set.other_name_of(name)?;
        self.db
            .cf_handle(name)
            .ok_or_else(|| anyhow!("missing column family: {name}"))
    }

    /// Puts the finished files into the set that is not in use. They stay in `dir` as well (as hard links), in case
    /// this has to be repeated.
    fn fill_other_set(&self, dir: &Path, report: &FastloadReport) -> Result<()> {
        let set = &self.account_set;
        set.drop_other(&self.db)?;
        for (cf, _) in LOADED_CFS {
            let name = set.other_name_of(cf)?;
            self.db.create_cf(name, &set.options.of(name))?;
        }
        let links = dir.join("links");
        if links.exists() {
            fs::remove_dir_all(&links)?;
        }
        fs::create_dir(&links)?;
        // RocksDB would copy hundreds of gigabytes if it could not move the files.
        let probe = self.path.join("fastload.probe");
        let _ = fs::remove_file(&probe);
        fs::hard_link(dir.join(REPORT_FILE), &probe).with_context(|| {
            format!(
                "{} must be on the same file system and in the same mount as {}",
                dir.display(),
                self.path.display()
            )
        })?;
        fs::remove_file(&probe)?;

        for (cf, files) in &report.files {
            ingest_files(&self.db, &self.other_cf(cf)?, dir, &links, files)?;
        }
        fs::remove_dir(&links)?;
        Ok(())
    }

    /// Empties the caches that hold rows of accounts and turns away readers that are still on their way to them
    /// with a row from before.
    fn forget_cached_rows(&self) {
        for shard in self.hot_accounts.shards.iter() {
            let mut shard = shard.write();
            let write_epoch = shard.write_epoch.wrapping_add(1);
            *shard = HotAccountShard { write_epoch, ..HotAccountShard::new() };
        }
        for shard in self.alt_cache.shards.iter() {
            let mut shard = shard.write();
            let write_epoch = shard.write_epoch.wrapping_add(1);
            *shard = AltTableShard { write_epoch, ..AltTableShard::new() };
        }
        for shard in self.mint_decimals.shards.iter() {
            let mut shard = shard.write();
            let write_epoch = shard.write_epoch.wrapping_add(1);
            *shard = MintDecimalsShard { write_epoch, ..MintDecimalsShard::new() };
        }
        for shard in self.owner_tokens_cache.shards.iter() {
            let mut shard = shard.write();
            let write_epoch = shard.write_epoch.wrapping_add(1);
            *shard = OwnerTokenIndexShard { write_epoch, ..OwnerTokenIndexShard::new() };
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::appendvec::{encode_appendvec_record, parse_appendvec_with};
    use crate::exact_tests::layer;
    use tempfile::tempdir;

    const SLOT: u64 = 5_000;

    /// Repeatable numbers (splitmix64).
    struct Rng(u64);

    impl Rng {
        fn next(&mut self) -> u64 {
            self.0 = self.0.wrapping_add(0x9e37_79b9_7f4a_7c15);
            let mut z = self.0;
            z = (z ^ (z >> 30)).wrapping_mul(0xbf58_476d_1ce4_e5b9);
            z = (z ^ (z >> 27)).wrapping_mul(0x94d0_49bb_1331_11eb);
            z ^ (z >> 31)
        }

        fn below(&mut self, n: u64) -> u64 {
            self.next() % n
        }

        fn bytes(&mut self, len: usize) -> Vec<u8> {
            (0..len).map(|_| self.next() as u8).collect()
        }

        fn key(&mut self) -> [u8; 32] {
            self.bytes(32).try_into().unwrap()
        }
    }

    fn token_data(mint: [u8; 32], owner: [u8; 32], amount: u64) -> Vec<u8> {
        let mut data = vec![0u8; 165];
        data[0..32].copy_from_slice(&mint);
        data[32..64].copy_from_slice(&owner);
        data[64..72].copy_from_slice(&amount.to_le_bytes());
        data[108] = 1;
        data
    }

    /// Whether an account is executable follows from its key, as that never changes back on the chain either.
    fn account(rng: &mut Rng, key: &[u8; 32], kind: u64, names: &[[u8; 32]]) -> StoredAccount {
        let any = |rng: &mut Rng| names[rng.below(names.len() as u64) as usize];
        let (owner, data) = match kind {
            0 => (SYSTEM_PROGRAM_ID, Vec::new()),
            1 | 2 => {
                let (mint, owner, amount) = (any(rng), any(rng), rng.below(4) * rng.below(1 << 40));
                (SPL_TOKEN_PROGRAM_ID, token_data(mint, owner, amount))
            }
            3 => {
                let (mint, owner, amount) = (any(rng), any(rng), rng.below(1 << 40));
                let mut data = token_data(mint, owner, amount);
                data.extend_from_slice(&[2, 7, 0, 0, 0]); // a token account with an extension
                (TOKEN_2022_PROGRAM_ID, data)
            }
            4 => (STAKE_PROGRAM_ID, rng.bytes(200)),
            5 => (VOTE_PROGRAM_ID, rng.bytes(300)),
            6 => (SPL_TOKEN_PROGRAM_ID, rng.bytes(82)),
            _ => {
                let len = rng.below(3000) as usize;
                (any(rng), rng.bytes(len))
            }
        };
        StoredAccount {
            slot: 0,
            lamports: if rng.below(7) == 0 { 0 } else { 1 + rng.below(1 << 50) },
            owner,
            executable: key[0] < 12,
            rent_epoch: u64::MAX,
            sure: true,
            stale: false,
            data,
        }
    }

    type AppendVec = (u64, Vec<([u8; 32], StoredAccount)>);

    /// AppendVecs of an archive: many versions of the same accounts, deleted ones, both token programs, accounts
    /// that change their kind, keys that begin alike, large accounts, and an AppendVec with unused room.
    fn some_appendvecs(seed: u64) -> Vec<AppendVec> {
        let mut rng = Rng(seed);
        let names: Vec<[u8; 32]> = (0..12).map(|_| rng.key()).collect();
        let mut keys: Vec<[u8; 32]> = (0..1500).map(|_| rng.key()).collect();
        for i in 0..200 {
            let mut twin = keys[i];
            twin[8 + i % 24] ^= 1; // the first eight bytes are the same
            keys.push(twin);
        }
        keys.extend([SYSVAR_CLOCK_ID, SYSVAR_EPOCH_SCHEDULE_ID, SYSVAR_STAKE_HISTORY_ID]);
        let mut vecs: Vec<AppendVec> = (0..14)
            .map(|i| {
                let records = (0..500)
                    .map(|_| {
                        let at = rng.below(keys.len() as u64);
                        let kind = if rng.below(10) < 8 { at % 9 } else { rng.below(9) };
                        let key = keys[at as usize];
                        (key, account(&mut rng, &key, kind, &names))
                    })
                    .collect();
                (SLOT - 3 * i, records)
            })
            .collect();
        let key = rng.key();
        let mut large = account(&mut rng, &key, 8, &names);
        (large.lamports, large.data) = (77, rng.bytes(3 << 20));
        vecs[5].1.insert(250, (key, large));
        // The order in the archive says nothing about the age.
        vecs.swap(2, 9);
        vecs
    }

    fn appendvec_bytes(records: &[([u8; 32], StoredAccount)]) -> Vec<u8> {
        let mut bytes = Vec::new();
        for (i, (key, a)) in records.iter().enumerate() {
            let hash = [0u8; 32];
            bytes.extend(encode_appendvec_record(
                i as u64, key, a.lamports, a.rent_epoch, &a.owner, a.executable, &hash, &a.data,
            ));
        }
        bytes.resize(bytes.len() + 4096, 0);
        bytes
    }

    fn tar_of(slot: Option<u64>, vecs: &[AppendVec]) -> Vec<u8> {
        tar_with(slot.map(|slot| (slot, b"not a real manifest".to_vec())), vecs)
    }

    fn tar_with(manifest: Option<(u64, Vec<u8>)>, vecs: &[AppendVec]) -> Vec<u8> {
        let mut tar = tar::Builder::new(Vec::new());
        let mut add = |path: String, data: &[u8]| {
            let mut header = tar::Header::new_gnu();
            header.set_size(data.len() as u64);
            header.set_mode(0o644);
            tar.append_data(&mut header, path, data).unwrap();
        };
        add("version".into(), b"1.2.0");
        if let Some((slot, manifest)) = manifest {
            add(format!("snapshots/{slot}/{slot}"), &manifest);
        }
        for (i, (label, records)) in vecs.iter().enumerate() {
            add(format!("accounts/{label}.{i}"), &appendvec_bytes(records));
        }
        tar.into_inner().unwrap()
    }

    /// The beginning of a bank manifest, as far as `parse_manifest_bank_header` reads it.
    fn bank_manifest(slot: u64, capitalization: u64) -> Vec<u8> {
        let (epoch, slots_per_year) = (slot / 432_000, 78_892_314.984f64.to_bits());
        let schedule = [&432_000u64.to_le_bytes()[..], &432_000u64.to_le_bytes(), &[0; 17]].concat();
        let words = |words: &[u64]| -> Vec<u8> { words.iter().flat_map(|w| w.to_le_bytes()).collect() };
        [
            // Recent blockhashes: the last index, no last hash, none in the list, the highest age.
            words(&[300]),
            vec![0],
            words(&[0, 300]),
            // No ancestors, the hash of the bank and of its parent, the slot of the parent, no hard forks.
            words(&[0]),
            vec![0; 64],
            words(&[slot - 1, 0]),
            // Transactions, ticks, signatures, capitalization, highest tick.
            words(&[1, slot * 64, 1, capitalization, (slot + 1) * 64]),
            // No hashes per tick, ticks per slot, nanoseconds per slot (16 bytes), genesis, slots per year.
            vec![0],
            words(&[64, 400_000_000, 0, 1_584_368_940, slots_per_year]),
            // Size of all data, slot, epoch, block height, collector, its fees.
            words(&[1, slot, epoch, slot]),
            vec![0; 32],
            words(&[0]),
            // Fee rates, share that is burned, collected rent.
            words(&[5_000, 10_000, 20_000, 5_000, 100_000]),
            vec![50],
            words(&[0]),
            // Rent: epoch, schedule, slots per year, price, threshold, share that is burned.
            words(&[epoch]),
            schedule.clone(),
            words(&[slots_per_year, 3_480, 2f64.to_bits()]),
            vec![50],
            schedule,
            // Inflation.
            words(&[0.08, 0.015, 0.15, 0.05, 7.0, 0.0].map(f64::to_bits)),
            vec![0; 64],
        ]
        .concat()
    }

    /// As validators write it: many frames one behind the other.
    fn zstd_of(raw: &[u8]) -> Vec<u8> {
        raw.chunks(300_000)
            .flat_map(|part| zstd::stream::encode_all(part, 1).unwrap())
            .collect()
    }

    fn archive(vecs: &[AppendVec]) -> Vec<u8> {
        zstd_of(&tar_of(Some(SLOT), vecs))
    }

    /// What the streaming loader makes of the same AppendVecs, with the slot that rows of a load carry.
    fn put_with_the_other_loader(db: &StateDb, vecs: &[AppendVec]) {
        let dir = tempdir().unwrap();
        let by_label = StateDb::open(dir.path(), 64).unwrap();
        for (label, records) in vecs {
            let mut rows = Vec::new();
            parse_appendvec_with(&appendvec_bytes(records), *label, |key, acct| rows.push((key, acct)));
            by_label.bulk_put_snapshot_batch(&rows).unwrap();
        }
        let rows: Vec<([u8; 32], StoredAccount)> = rows_of(&by_label, CF_ACCOUNTS)
            .into_iter()
            .map(|(key, row)| {
                let mut acct: StoredAccount = bincode::deserialize(&row).unwrap();
                acct.slot = SLOT;
                (key.try_into().unwrap(), acct)
            })
            .collect();
        db.bulk_put_snapshot_batch(&rows).unwrap();
    }

    fn rows_of(db: &StateDb, cf: &str) -> BTreeMap<Vec<u8>, Vec<u8>> {
        db.db
            .iterator_cf(&db.cf(cf).unwrap(), IteratorMode::Start)
            .map(|row| row.unwrap())
            .map(|(k, v)| (k.to_vec(), v.to_vec()))
            .collect()
    }

    fn assert_same_accounts(a: &StateDb, b: &StateDb) {
        for (cf, _) in LOADED_CFS {
            let (a, b) = (rows_of(a, cf), rows_of(b, cf));
            assert_eq!(a.len(), b.len(), "number of rows in {cf}");
            assert!(!a.is_empty(), "{cf} is empty");
            for ((ka, va), (kb, vb)) in a.iter().zip(&b) {
                assert_eq!(ka, kb, "key in {cf}");
                assert_eq!(va, vb, "row of {ka:?} in {cf}");
            }
        }
        for db in [a, b] {
            let count = |counter: &AtomicU64| counter.load(Ordering::Acquire) as usize;
            assert_eq!(count(&db.accounts_count), rows_of(db, CF_ACCOUNTS).len());
            assert_eq!(count(&db.owner_tokens_count), rows_of(db, CF_OWNER_TOKENS).len());
        }
    }

    fn small(out: PathBuf) -> FastloadConfig {
        FastloadConfig {
            threads: 4,
            account_parts: 4,
            index_parts: 3,
            piece_bytes: 200_000,
            sst_bytes: 400_000,
            ..FastloadConfig::new(out)
        }
    }

    fn source(archive: &[u8]) -> Source<&[u8]> {
        Source {
            name: "test".into(),
            slot: Some(SLOT),
            read: archive,
        }
    }

    fn accounts_of(db: &StateDb) -> Vec<([u8; 32], StoredAccount)> {
        rows_of(db, CF_ACCOUNTS)
            .into_iter()
            .map(|(key, row)| (key.try_into().unwrap(), bincode::deserialize(&row).unwrap()))
            .collect()
    }

    /// The indexes and counters of `db` are what follows from its accounts, no more and no less.
    fn assert_indexes_fit(db: &StateDb) {
        let dir = tempdir().unwrap();
        let again = StateDb::open(dir.path(), 64).unwrap();
        again.bulk_put_snapshot_batch(&accounts_of(db)).unwrap();
        for row in rows_of(db, CF_EPOCH_STAKES).iter().filter(|(key, _)| key[0] >= MIRROR_PREFIX_END) {
            again.db.put_cf(&again.cf(CF_EPOCH_STAKES).unwrap(), row.0, row.1).unwrap();
        }
        assert_same_accounts(db, &again);
    }

    /// Loads `archive` in small pieces and hands it over.
    fn load_small(db: &StateDb, archive: &[u8]) -> Result<FastloadReport> {
        let out = tempdir().unwrap().path().join("out");
        run(&small(out.clone()), source(archive), &|_| {})?;
        db.adopt_fastload(&out)
    }

    /// Column families that have nothing to do with accounts. `dirty_slots` does: it holds what belongs to the
    /// exact slot.
    const OTHER_CFS: [&str; 4] = [CF_BLOCKS, CF_TXS, CF_ADDR_SIGS, CF_PROOFS];

    #[test]
    fn the_newest_version_of_an_account_stays() {
        let key = |n: u8| [n; 32];
        let record = |key, lamports, write_version| {
            let hash = [0u8; 32];
            encode_appendvec_record(write_version, &key, lamports, 0, &[9; 32], false, &hash, b"data")
        };
        let vecs = [
            // Higher slot of the AppendVec, whatever the write version says.
            (100, [record(key(1), 10, 9), record(key(2), 20, 7)].concat()),
            (102, record(key(1), 11, 1)),
            // Higher write version, if the slots are equal.
            (100, [record(key(2), 21, 3), record(key(3), 30, 5), record(key(3), 31, 5)].concat()),
            (99, record(key(1), 12, 99)),
        ];
        let mut tar = tar::Builder::new(Vec::new());
        for (path, data) in vecs
            .iter()
            .enumerate()
            .map(|(i, (label, data))| (format!("accounts/{label}.{i}"), data.as_slice()))
            .chain([(format!("snapshots/{SLOT}/{SLOT}"), &b"no manifest"[..])])
        {
            let mut header = tar::Header::new_gnu();
            header.set_size(data.len() as u64);
            tar.append_data(&mut header, path, data).unwrap();
        }
        let dir = tempdir().unwrap();
        let db = StateDb::open(dir.path(), 64).unwrap();
        load_small(&db, &zstd_of(&tar.into_inner().unwrap())).unwrap();
        let lamports = |n| db.get_account(&key(n)).unwrap().unwrap().lamports;
        assert_eq!((lamports(1), lamports(2), lamports(3)), (11, 20, 31));
        assert_eq!(db.get_account(&key(1)).unwrap().unwrap().slot, SLOT);
    }

    #[test]
    fn the_accounts_must_be_those_of_the_bank() {
        let vecs = some_appendvecs(14);
        let dir = tempdir().unwrap();
        let expected = StateDb::open(&dir.path().join("expected"), 64).unwrap();
        put_with_the_other_loader(&expected, &vecs);
        let accounts = accounts_of(&expected);
        let lamports: u64 = accounts.iter().map(|(_, acct)| acct.lamports).sum();
        let mut sum = Lattice::default();
        accounts.iter().for_each(|(key, acct)| sum.add(&Lattice::of_row(key, acct)));
        let load = |name: &str, lamports, sum: &Lattice| {
            let manifest = [bank_manifest(SLOT, lamports), sum.to_bytes(), vec![0; 100]].concat();
            let archive = zstd_of(&tar_with(Some((SLOT, manifest)), &vecs));
            run(&small(dir.path().join(name)), source(&archive), &|_| {})
        };

        let report = load("right", lamports, &sum).unwrap();
        assert_eq!((report.lamports, report.capitalization), (lamports, Some(lamports)));
        assert_eq!(report.hash, Some(sum.name()));

        let error = load("lamports", lamports + 1, &sum).unwrap_err();
        assert!(error.to_string().contains("lamports"), "{error:#}");
        // The same lamports, but not the same accounts.
        let (key, acct) = accounts.iter().find(|(_, acct)| acct.lamports > 0).unwrap();
        sum.sub(&Lattice::of_row(key, acct));
        sum.add(&Lattice::of(key, acct.lamports, &acct.owner, !acct.executable, &acct.data));
        let error = load("sum", lamports, &sum).unwrap_err();
        assert!(error.to_string().contains("not the sum"), "{error:#}");
        for wrong in ["lamports", "sum"] {
            assert!(!dir.path().join(wrong).join(REPORT_FILE).exists(), "{wrong}");
        }

        // A store that has taken it over says the same.
        let store = dir.path().join("store");
        let db = StateDb::open(&store, 64).unwrap();
        put_with_the_other_loader(&db, &vecs);
        drop(db);
        assert_eq!(Some(sum_of_store(&store, 3).unwrap().hash), report.hash);

        // The files themselves say the same, and one that is not right is found.
        let (right, tmp) = (dir.path().join("right"), dir.path().join("tmp"));
        assert_eq!(Some(check_finished(&right, &tmp, 3).unwrap()), report.hash);
        fs::write(right.join(MANIFEST_FILE), sum.to_bytes()).unwrap();
        fs::remove_dir_all(&tmp).unwrap();
        let error = check_finished(&right, &tmp, 3).unwrap_err();
        assert!(error.to_string().contains("not the sum"), "{error:#}");
    }

    #[test]
    fn only_the_accounts_of_the_snapshot_are_left() {
        let vecs = some_appendvecs(2);
        let dir = tempdir().unwrap();
        let db = StateDb::open(&dir.path().join("db"), 64).unwrap();
        let expected = StateDb::open(&dir.path().join("expected"), 64).unwrap();
        put_with_the_other_loader(&expected, &vecs);

        // The store has rows of an older snapshot, some of this one, and newer ones: from a layer that changed,
        // deleted and opened accounts, and from blocks that touched accounts. All of it is in the caches.
        let mut rng = Rng(3);
        let known: Vec<[u8; 32]> = accounts_of(&expected).into_iter().map(|(key, _)| key).collect();
        let names: Vec<[u8; 32]> = (0..5).map(|_| rng.key()).collect();
        let mut rows: Vec<([u8; 32], StoredAccount)> = accounts_of(&expected);
        rows.truncate(400);
        for slot in [SLOT - 900, SLOT + 50] {
            rows.extend((0..400).map(|i| {
                let key = if i % 5 == 0 { rng.key() } else { known[i * 3] };
                let kind = rng.below(9);
                (key, StoredAccount { slot, ..account(&mut rng, &key, kind, &names) })
            }));
        }
        db.bulk_put_snapshot_batch(&rows).unwrap();
        let touched: Vec<[u8; 32]> = (0..200)
            .map(|i| if i % 5 == 0 { rng.key() } else { known[i * 3 + 1] })
            .collect();
        db.mark_accounts_stale(&touched, SLOT + 60).unwrap();
        let unknown = known.iter().find(|key| {
            touched.contains(key) && rows.iter().all(|(k, _)| k != *key)
        });
        let unknown = unknown.unwrap();
        assert_eq!(db.get_account_prestate_at_slot(unknown, SLOT + 60), Some(None));
        for key in known.iter().chain(&touched) {
            db.get_account(key).unwrap();
            for owner in &names {
                db.get_owner_tokens(owner, None, None, 1000).unwrap();
            }
        }
        // What is not made of accounts.
        for db in [&db, &expected] {
            db.put_epoch_stakes(7, &[([1; 32], 5), ([2; 32], 6)]).unwrap();
        }
        for cf in OTHER_CFS {
            for _ in 0..40 {
                let (key, value) = (rng.bytes(16), rng.bytes(100));
                db.db.put_cf(&db.cf(cf).unwrap(), key, value).unwrap();
            }
        }
        let others = OTHER_CFS.map(|cf| rows_of(&db, cf));

        load_small(&db, &archive(&vecs)).unwrap();

        assert_same_accounts(&db, &expected);
        for (key, _) in rows.iter().chain(&accounts_of(&expected)) {
            assert_eq!(db.get_account(key).unwrap(), expected.get_account(key).unwrap());
        }
        for owner in &names {
            assert!(db.get_owner_tokens(owner, None, None, 1000).unwrap().is_empty());
        }
        assert_eq!(db.get_account_prestate_at_slot(unknown, SLOT + 60), None);
        assert_eq!(OTHER_CFS.map(|cf| rows_of(&db, cf)), others);
        assert_eq!(db.full_slot(), SLOT);
        assert!(!db.is_snapshot_ready());
    }

    #[test]
    fn a_batch_that_is_written_during_the_hand_over_is_never_torn() {
        let vecs = some_appendvecs(4);
        let dir = tempdir().unwrap();
        let db = StateDb::open(&dir.path().join("db"), 64).unwrap();
        let out = dir.path().join("out");
        run(&small(out.clone()), source(&archive(&vecs)), &|_| {}).unwrap();
        let keys: Vec<[u8; 32]> = vecs[0].1.iter().map(|(key, _)| *key).collect();

        let done = AtomicBool::new(false);
        let during = std::thread::scope(|scope| {
            let writer = scope.spawn(|| {
                let mut rng = Rng(5);
                let names: Vec<[u8; 32]> = (0..5).map(|_| rng.key()).collect();
                let mut batches = [0, 0];
                for slot in SLOT + 1.. {
                    let is_done = done.load(Ordering::Acquire);
                    let rows: Vec<([u8; 32], StoredAccount)> = (0..20)
                        .map(|_| {
                            let known = keys[rng.below(keys.len() as u64) as usize];
                            let key = if rng.below(10) == 0 { rng.key() } else { known };
                            let kind = rng.below(9);
                            (key, StoredAccount { slot, ..account(&mut rng, &key, kind, &names) })
                        })
                        .collect();
                    db.put_accounts_batch(&rows).unwrap();
                    batches[is_done as usize] += 1;
                    if batches[1] > 20 {
                        break;
                    }
                }
                batches[0]
            });
            std::thread::sleep(Duration::from_millis(50));
            db.adopt_fastload(&out).unwrap();
            done.store(true, Ordering::Release);
            writer.join().unwrap()
        });

        assert!(during > 20, "only {during} batches");
        // From the swap on, only snapshots write accounts. A batch that waited for the lock is dropped as well.
        let expected_dir = tempdir().unwrap();
        let expected = StateDb::open(expected_dir.path(), 64).unwrap();
        put_with_the_other_loader(&expected, &vecs);
        assert!(accounts_of(&db) == accounts_of(&expected));
        assert_indexes_fit(&db);
    }

    #[test]
    fn a_hand_over_that_was_cut_short_leaves_the_old_rows() {
        let vecs = some_appendvecs(6);
        let dir = tempdir().unwrap();
        let (path, out) = (dir.path().join("db"), dir.path().join("out"));
        let db = StateDb::open(&path, 64).unwrap();
        put_with_the_other_loader(&db, &vecs[..3]);
        let before = accounts_of(&db);
        let report = run(&small(out.clone()), source(&archive(&vecs)), &|_| {}).unwrap();
        db.fill_other_set(&out, &report).unwrap();
        let filled = db.other_cf(CF_ACCOUNTS).unwrap();
        assert_eq!(db.db.iterator_cf(&filled, IteratorMode::Start).count() as u64, report.accounts);
        drop(filled);
        assert!(before == accounts_of(&db));
        drop(db);

        let db = StateDb::open(&path, 64).unwrap();
        assert!(before == accounts_of(&db));
        assert!(LOADED_CFS.iter().all(|(_, second)| db.db.cf_handle(second).is_none()));

        // Done again it goes through, and so does the next one, which puts the first set back in use.
        db.adopt_fastload(&out).unwrap();
        assert!(before != accounts_of(&db));
        assert_indexes_fit(&db);
        let (other_vecs, expected) = (some_appendvecs(7), tempdir().unwrap());
        load_small(&db, &archive(&other_vecs)).unwrap();
        let expected = StateDb::open(expected.path(), 64).unwrap();
        put_with_the_other_loader(&expected, &other_vecs);
        assert_same_accounts(&db, &expected);
        drop(db);
        assert_same_accounts(&StateDb::open(&path, 64).unwrap(), &expected);
    }

    #[test]
    fn a_damaged_archive_changes_nothing() {
        let vecs = &some_appendvecs(8)[..3];
        let dir = tempdir().unwrap();
        let db = StateDb::open(dir.path(), 64).unwrap();
        let whole = archive(vecs);
        let mut flipped = whole.clone();
        flipped[whole.len() / 2] ^= 0x10;
        let raw = tar_of(Some(SLOT), vecs);
        for (what, bytes) in [
            ("cut in a frame", whole[..whole.len() - 1000].to_vec()),
            ("no end marker", zstd_of(&raw[..raw.len() - 1024])),
            ("half an end marker", zstd_of(&raw[..raw.len() - 512])),
            ("no manifest", zstd_of(&tar_of(None, vecs))),
            ("another slot", zstd_of(&tar_of(Some(SLOT + 1), vecs))),
            ("empty", Vec::new()),
            ("no archive", vec![7; 5000]),
        ] {
            assert!(load(&bytes[..], &db, SLOT, &|| true, &|_| {}).is_err(), "{what}");
            assert!(rows_of(&db, CF_ACCOUNTS).is_empty(), "{what}");
            assert_eq!(db.full_slot(), 0, "{what}");
        }
        let summary = load(&whole[..], &db, SLOT, &|| true, &|_| {}).unwrap();
        assert_eq!(summary.snapshot_slot, SLOT);
        assert_eq!(summary.bytes, whole.len() as u64);
        assert_eq!(summary.accounts, rows_of(&db, CF_ACCOUNTS).len() as u64);
        assert_eq!(summary.owner_tokens, rows_of(&db, CF_OWNER_TOKENS).len() as u64);
        assert_indexes_fit(&db);
    }

    #[test]
    fn a_load_that_cannot_be_of_our_chain_leaves_the_good_accounts() {
        let vecs = some_appendvecs(12);
        let dir = tempdir().unwrap();
        let db = StateDb::open(dir.path(), 64).unwrap();
        let load = |vecs: &[AppendVec]| load(&archive(vecs)[..], &db, SLOT, &|| true, &|_| {});
        let refused = |vecs: &[AppendVec], why: &str| {
            let before = accounts_of(&db);
            let error = format!("{:#}", load(vecs).unwrap_err());
            assert!(error.contains(why), "{error}");
            assert!(before == accounts_of(&db));
            // It does not stand in the way of the next one.
            assert_eq!(finished_slot(&db), None);
        };
        crate::exact_tests::record(&db, SLOT - 1, SLOT - 2, &[]);
        refused(&vecs, "our own chain has only come to slot 4999");
        crate::exact_tests::record(&db, SLOT, SLOT - 1, &[]);
        load(&vecs).unwrap();
        assert!(!accounts_of(&db).is_empty());
        let touched = ([0x55; 32], crate::exact::tests::account(SLOT + 1, 1, b""));
        db.apply_layer(layer(SLOT, SLOT + 100, &[touched]), false).unwrap();
        assert!(db.covers_all());
        refused(&vecs[..1], "accounts, and we know");
        load(&vecs).unwrap();
    }

    #[test]
    fn a_finished_load_is_used_after_a_restart() {
        let vecs = &some_appendvecs(10)[..4];
        let dir = tempdir().unwrap();
        let db = StateDb::open(dir.path(), 64).unwrap();
        let out = dir.path().join("fastload");
        assert_eq!(finished_slot(&db), None);
        run(&small(out.clone()), source(&archive(vecs)), &|_| {}).unwrap();
        assert_eq!(finished_slot(&db), Some(SLOT));
        // The archive is not read a second time.
        load(io::empty(), &db, SLOT, &|| true, &|_| {}).unwrap();
        assert_indexes_fit(&db);
        assert!(!out.exists());
        assert!(db.picture_as_it_is().knows_empty && db.knows_all_fields());
    }

    #[test]
    fn a_load_of_an_older_version_does_not_list_the_empty_token_accounts() {
        let dir = tempdir().unwrap();
        let db = StateDb::open(dir.path(), 64).unwrap();
        let out = dir.path().join("fastload");
        run(&small(out.clone()), source(&archive(&some_appendvecs(10)[..4])), &|_| {}).unwrap();
        let mut report: serde_json::Value =
            serde_json::from_slice(&fs::read(out.join(REPORT_FILE)).unwrap()).unwrap();
        assert_eq!(report.as_object_mut().unwrap().remove("empty_holders"), Some(true.into()));
        fs::write(out.join(REPORT_FILE), report.to_string()).unwrap();
        load(io::empty(), &db, SLOT, &|| true, &|_| {}).unwrap();
        assert!(!db.picture_as_it_is().knows_empty);
        drop(db);
        assert!(!StateDb::open(dir.path(), 64).unwrap().picture_as_it_is().knows_empty);
    }

    #[test]
    fn a_store_that_is_older_than_the_lists_by_address_gets_them_afterwards() {
        let archive = archive(&some_appendvecs(10)[..4]);
        let dir = tempdir().unwrap();
        let (path, out) = (dir.path().join("db"), dir.path().join("out"));
        // Each hand-over puts the other set in use.
        for name in ["program_fields~2", "program_fields"] {
            run(&small(out.clone()), source(&archive), &|_| {}).unwrap();
            let mut report: serde_json::Value =
                serde_json::from_slice(&fs::read(out.join(REPORT_FILE)).unwrap()).unwrap();
            assert_eq!(report["fields"].as_array_mut().map(std::mem::take).unwrap().len(), Fields::all().names().len());
            assert!(report["files"].as_object_mut().unwrap().remove(CF_FIELDS).is_some());
            fs::write(out.join(REPORT_FILE), report.to_string()).unwrap();
            let db = StateDb::open(&path, 64).unwrap();
            db.adopt_fastload(&out).unwrap();
            assert!(!db.knows_all_fields());
            db.db.drop_cf(name).unwrap();
            drop(db);

            let db = StateDb::open(&path, 64).unwrap();
            assert!(!db.knows_all_fields() && rows_of(&db, CF_FIELDS).is_empty());
            assert_eq!(db.account_set.name_of(CF_FIELDS), name);
            db.fill_fields(&AtomicBool::new(false)).unwrap();
            assert!(db.knows_all_fields());
            assert_indexes_fit(&db);
        }
    }

    #[test]
    fn a_store_that_was_ready_waits_for_the_layers_after_another_hand_over() {
        let archive = archive(&some_appendvecs(10)[..4]);
        let dir = tempdir().unwrap();
        let db = StateDb::open(dir.path(), 64).unwrap();
        load_small(&db, &archive).unwrap();
        db.set_snapshot_ready(SLOT).unwrap();
        load_small(&db, &archive).unwrap();
        assert!(!db.is_snapshot_ready());
        assert_indexes_fit(&db);
        drop(db);
        assert!(!StateDb::open(dir.path(), 64).unwrap().is_snapshot_ready());
    }

    #[test]
    fn nothing_is_only_in_the_log_after_the_flush_before_a_stop() {
        let dir = tempdir().unwrap();
        let db = StateDb::open(dir.path(), 64).unwrap();
        // Now the rows of accounts are in the families of the second set.
        load_small(&db, &archive(&some_appendvecs(10)[..4])).unwrap();
        let mut changed = accounts_of(&db);
        changed.iter_mut().for_each(|(_, account)| account.lamports += 1);
        db.write_half_a_layer_for_tests(layer(SLOT, SLOT + 9, &changed));
        let rows = accounts_of(&db);
        assert!(rows.iter().zip(&changed).all(|((_, row), (_, new))| row.lamports == new.lamports));

        assert!(db.flush_memtables().unwrap() > 0);
        assert_eq!(db.flush_memtables().unwrap(), 0);
        drop(db);
        for file in fs::read_dir(dir.path()).unwrap().map(|file| file.unwrap().path()) {
            if file.extension().is_some_and(|extension| extension == "log") {
                fs::remove_file(file).unwrap();
            }
        }
        let db = StateDb::open(dir.path(), 64).unwrap();
        assert!(accounts_of(&db) == rows);
        assert_eq!(db.full_slot(), SLOT);
    }

    #[test]
    fn a_load_that_is_not_needed_any_more_changes_nothing() {
        let vecs = &some_appendvecs(12)[..4];
        let dir = tempdir().unwrap();
        let db = StateDb::open(dir.path(), 64).unwrap();
        let error = load(&archive(vecs)[..], &db, SLOT, &|| false, &|_| {}).unwrap_err();
        assert!(format!("{error:#}").contains("not needed any more"), "{error:#}");
        assert!(rows_of(&db, CF_ACCOUNTS).is_empty());
        assert_eq!(db.full_slot(), 0);
        assert!(!dir.path().join("fastload").exists());
    }

    #[test]
    fn a_finished_load_with_a_missing_file_does_not_stand_in_the_way() {
        let vecs = &some_appendvecs(16)[..4];
        let dir = tempdir().unwrap();
        let db = StateDb::open(dir.path(), 64).unwrap();
        let out = dir.path().join("fastload");
        let report = run(&small(out.clone()), source(&archive(vecs)), &|_| {}).unwrap();
        fs::remove_file(out.join(&report.files[CF_MINT_HOLDERS][0].name)).unwrap();

        let error = load(io::empty(), &db, SLOT, &|| true, &|_| {}).unwrap_err();
        assert!(format!("{error:#}").contains("missing file"), "{error:#}");
        assert_eq!((finished_slot(&db), db.full_slot()), (None, 0));
        assert!(rows_of(&db, CF_ACCOUNTS).is_empty());

        load(&archive(vecs)[..], &db, SLOT, &|| true, &|_| {}).unwrap();
        assert_indexes_fit(&db);
        assert!(!dir.path().join("fastload.refused").exists());
    }

    #[test]
    fn a_finished_load_is_not_put_aside_for_a_full_disk() {
        let vecs = &some_appendvecs(17)[..4];
        let dir = tempdir().unwrap();
        let db = StateDb::open(dir.path(), 64).unwrap();
        db.break_next_write_for_tests(crate::exact::Broken::HandOver);
        let error = load(&archive(vecs)[..], &db, SLOT, &|| true, &|_| {}).unwrap_err();
        assert!(format!("{error:#}").contains("has to wait"), "{error:#}");
        assert_eq!((finished_slot(&db), db.full_slot()), (Some(SLOT), 0));
        db.break_next_write_for_tests(crate::exact::Broken::HandOver);
        assert!(load(io::empty(), &db, SLOT, &|| true, &|_| {}).is_err());
        load(io::empty(), &db, SLOT, &|| true, &|_| {}).unwrap();
        assert_indexes_fit(&db);
    }

    #[test]
    fn only_a_newer_finished_load_is_not_deleted() {
        let vecs = &some_appendvecs(18)[..4];
        let dir = tempdir().unwrap();
        let db = StateDb::open(dir.path(), 64).unwrap();
        let folders = [dir.path().join("fastload"), dir.path().join("fastload.refused")];
        for folder in &folders {
            fs::create_dir_all(folder.join("parts")).unwrap();
        }
        delete_leftovers(&db, 0).unwrap();
        assert!(!folders.iter().any(|folder| folder.exists()));
        for folder in &folders {
            run(&small(folder.clone()), source(&archive(vecs)), &|_| {}).unwrap();
        }
        delete_leftovers(&db, SLOT - 1).unwrap();
        assert!(folders.iter().all(|folder| finished_in(folder) == Some(SLOT)));
        delete_leftovers(&db, SLOT).unwrap();
        assert!(!folders.iter().any(|folder| folder.exists()));
    }

    #[test]
    fn a_trial_run_ends_in_the_middle_and_is_not_taken_over() {
        let archive = archive(&some_appendvecs(11));
        let dir = tempdir().unwrap();
        let mut cfg = small(dir.path().join("out"));
        cfg.max_input = Some(archive.len() as u64 / 2);
        let report = run(&cfg, source(&archive), &|_| {}).unwrap();
        assert!(!report.whole_archive && report.accounts > 0);
        let db = StateDb::open(&dir.path().join("db"), 64).unwrap();
        assert!(db.adopt_fastload(&cfg.out).is_err());
    }

    /// How the hand-over of a real snapshot goes while the store is in use. `FASTLOAD_FOLDER` is the finished
    /// folder, which stays as it is; the store is made at `FASTLOAD_STORE`, on the same file system.
    #[test]
    #[ignore = "needs the finished load of a real snapshot"]
    fn hands_over_a_real_snapshot() {
        let var = |name| PathBuf::from(std::env::var_os(name).unwrap());
        let (folder, path) = (var("FASTLOAD_FOLDER"), var("FASTLOAD_STORE"));
        let cache_mb = std::env::var("FASTLOAD_CACHE_MB").map_or(1024, |mb| mb.parse().unwrap());
        let report = read_report(&folder).unwrap();
        let slot = report.snapshot_slot;
        let link_folder = || {
            let to = path.join("fastload");
            fs::create_dir(&to).unwrap();
            for file in fs::read_dir(&folder).unwrap() {
                let file = file.unwrap();
                fs::hard_link(file.path(), to.join(file.file_name())).unwrap();
            }
        };
        let began = Instant::now();
        let say = |what: &str| eprintln!("[{:7.1}s] {what}", began.elapsed().as_secs_f64());
        let memory = |db: &StateDb, what: &str| {
            let sum = |property: &str| -> u64 {
                let of = |cf| db.db.property_int_value_cf(&db.cf(cf).unwrap(), property).unwrap();
                LOADED_CFS.iter().filter_map(|(cf, _)| of(cf)).sum()
            };
            let readers = sum("rocksdb.estimate-table-readers-mem") >> 20;
            say(&format!("{what}: table readers {readers} MB, process {} MB", memory_now_and_peak().0 >> 20));
        };
        let times = |mut times: Vec<f64>, what: &str| {
            times.sort_by(f64::total_cmp);
            let at = |share: f64| times[((times.len() - 1) as f64 * share) as usize];
            say(&format!(
                "{} {what}: median {:.2} ms, 99% {:.2} ms, 99.9% {:.2} ms, slowest {:.2} ms",
                times.len(), at(0.5), at(0.99), at(0.999), at(1.0)
            ));
        };

        let db = StateDb::open(&path, cache_mb).unwrap();
        link_folder();
        say("first hand-over, to an empty store");
        let summary = load(io::empty(), &db, slot, &|| true, &|_| {}).unwrap();
        assert_eq!(summary.accounts, report.accounts);
        memory(&db, "first hand-over done");
        let (rows, lamports) = {
            let next = AtomicU64::new(0);
            let count = || {
                let (mut rows, mut lamports) = (0u64, 0u64);
                let cf = db.cf(CF_ACCOUNTS).unwrap();
                loop {
                    let first = next.fetch_add(1, Ordering::Relaxed);
                    if first > 0xff {
                        return (rows, lamports);
                    }
                    let mut ropts = ReadOptions::default();
                    ropts.fill_cache(false);
                    ropts.set_readahead_size(4 << 20);
                    ropts.set_iterate_lower_bound([first as u8]);
                    if first < 0xff {
                        ropts.set_iterate_upper_bound([first as u8 + 1]);
                    }
                    let mut iter = db.db.raw_iterator_cf_opt(&cf, ropts);
                    iter.seek_to_first();
                    while let Some((_, row)) = iter.item() {
                        assert_eq!(row[0..8], slot.to_le_bytes());
                        rows += 1;
                        lamports += u64::from_le_bytes(row[8..16].try_into().unwrap());
                        iter.next();
                    }
                    iter.status().unwrap();
                }
            };
            std::thread::scope(|scope| {
                let workers: Vec<_> = (0..18).map(|_| scope.spawn(count)).collect();
                workers
                    .into_iter()
                    .map(|w| w.join().unwrap())
                    .fold((0, 0), |a, b| (a.0 + b.0, a.1 + b.1))
            })
        };
        let bank = db.get_bank_supply().unwrap();
        say(&format!("{rows} rows hold {lamports} lamports together, the bank counts {bank:?}"));
        assert_eq!(rows, report.accounts);
        let rows: Vec<([u8; 32], StoredAccount)> = {
            let cf = db.cf(CF_ACCOUNTS).unwrap();
            let from = |first: u8| db.db.iterator_cf(&cf, IteratorMode::From(&[first], Direction::Forward));
            (0..=255u8)
                .flat_map(|first| from(first).take(4000).map(Result::unwrap))
                .map(|(key, row)| (key.as_ref().try_into().unwrap(), bincode::deserialize(&row).unwrap()))
                .collect()
        };

        // The second one happens under load: writes in the rhythm of blocks, and reads all the time.
        link_folder();
        let stop = AtomicBool::new(false);
        std::thread::scope(|scope| {
            scope.spawn(|| {
                let (mut took, mut rng) = (Vec::new(), Rng(1));
                for n in 0.. {
                    if stop.load(Ordering::Acquire) {
                        break;
                    }
                    let batch: Vec<([u8; 32], StoredAccount)> = (0..2000)
                        .map(|_| {
                            let (key, acct) = &rows[rng.below(rows.len() as u64) as usize];
                            let lamports = rng.below(1 << 40);
                            (*key, StoredAccount { slot: slot + 100 + n, lamports, ..acct.clone() })
                        })
                        .collect();
                    let start = Instant::now();
                    db.put_accounts_batch(&batch).unwrap();
                    took.push(start.elapsed().as_secs_f64() * 1e3);
                    std::thread::sleep(Duration::from_millis(400).saturating_sub(start.elapsed()));
                }
                times(took, "writes of 2000 accounts");
            });
            scope.spawn(|| {
                let (mut took, mut rng) = (Vec::new(), Rng(2));
                while !stop.load(Ordering::Acquire) {
                    let key = rows[rng.below(rows.len() as u64) as usize].0;
                    let start = Instant::now();
                    assert!(db.get_account(&key).unwrap().is_some());
                    took.push(start.elapsed().as_secs_f64() * 1e3);
                    std::thread::sleep(Duration::from_micros(200));
                }
                times(took, "reads of one account");
            });
            std::thread::sleep(Duration::from_secs(5));
            say("second hand-over, while the store is in use");
            let result = load(io::empty(), &db, slot, &|| true, &|_| {});
            say("second hand-over done");
            std::thread::sleep(Duration::from_secs(5));
            stop.store(true, Ordering::Release);
            result.unwrap();
        });
        memory(&db, "after the second hand-over");
        drop(db);
        say("closed");
        let db = StateDb::open(&path, cache_mb).unwrap();
        memory(&db, "opened again");
        drop(db);
        fs::remove_dir_all(&path).unwrap();
    }

    #[test]
    fn partitions_give_back_what_was_put_in() {
        let dir = tempdir().unwrap();
        let load = Load::new(&small(dir.path().join("out")));
        let parts = Partitions::new(dir.path(), "test", 2);
        let mut rng = Rng(12);
        // Much that LZ4 can make smaller, some that it cannot, and one record that is larger than a write.
        let records: Vec<Vec<u8>> = (0..3000)
            .map(|i| match i {
                1500 => rng.bytes(WRITE_BYTES + 77),
                i if i % 3 == 0 => rng.bytes(i),
                i => vec![i as u8; i],
            })
            .collect();
        let mut spreader = Spreader::new(&load, &parts);
        for record in &records {
            spreader.push(1, &[&record[..record.len() / 2], &record[record.len() / 2..]]).unwrap();
        }
        spreader.finish().unwrap();
        for block in [4096, 3 * 4096, READ_BYTES] {
            let (mut io, mut out) = (DirectBuf::new(block), Vec::new());
            let kept = parts.parts[1].lock().unwrap().unpacked;
            assert_eq!(kept as usize, records.iter().map(Vec::len).sum::<usize>());
            if block < READ_BYTES {
                // Only look, in blocks that end anywhere.
                let part = parts.parts[1].lock().unwrap();
                let mut unpacker = Unpacker::default();
                for offset in (0..part.on_disk).step_by(block) {
                    let n = block.min((part.on_disk - offset) as usize);
                    read_at(part.file.as_ref().unwrap(), &mut io[..n], offset).unwrap();
                    unpacker.feed(&io[..n], &mut out).unwrap();
                }
                unpacker.feed(&part.open.as_ref().unwrap()[..part.open_len], &mut out).unwrap();
            } else {
                assert_eq!(parts.take(&load, 1, &mut out, &mut io).unwrap(), 3000);
                assert!(!parts.path(1).exists());
            }
            assert!(out == records.concat());
        }
        assert_eq!(parts.take(&load, 0, &mut Vec::new(), &mut DirectBuf::new(4096)).unwrap(), 0);
    }

    #[test]
    fn what_is_not_written_yet_is_not_read() {
        let dir = tempdir().unwrap();
        let path = dir.path().join("archive");
        let bytes = Rng(15).bytes(50_000);
        // The file has its full length from the start, and is filled from the front.
        fs::write(&path, vec![0; bytes.len()]).unwrap();
        let open = OpenOptions::new().read(true).write(true).open(&path).unwrap();
        let mut file = ArchiveFile::of(&open).unwrap();
        let (mut got, mut buf) = (Vec::new(), [0; 3000]);
        for end in [1, 4096, 4097, 20_000, 20_000, 50_000] {
            write_at(&open, &bytes[got.len()..end], got.len() as u64).unwrap();
            loop {
                let n = file.read_before(&mut buf, end as u64).unwrap();
                if n == 0 {
                    break;
                }
                got.extend_from_slice(&buf[..n]);
            }
            assert!(got == bytes[..end], "up to {end}");
        }
        assert_eq!(file.read(&mut buf).unwrap(), 0);
    }

    #[test]
    fn reading_a_file_goes_on_when_it_has_grown() {
        let dir = tempdir().unwrap();
        let path = dir.path().join("archive");
        let bytes = Rng(13).bytes(40_000);
        let mut got = Vec::new();
        fs::write(&path, &bytes[..10_001]).unwrap();
        let mut file = ArchiveFile::open(&path).unwrap();
        for end in [10_001, 10_002, 20_480, 40_000] {
            fs::write(&path, &bytes[..end]).unwrap();
            file.read_to_end(&mut got).unwrap();
            assert!(got == bytes[..end]);
        }
    }

    #[test]
    fn makes_the_same_rows_as_the_streaming_loader() {
        let vecs = some_appendvecs(1);
        let dir = tempdir().unwrap();
        let expected = StateDb::open(&dir.path().join("expected"), 64).unwrap();
        put_with_the_other_loader(&expected, &vecs);

        let db = StateDb::open(&dir.path().join("db"), 64).unwrap();
        let out = dir.path().join("out");
        let report = run(&small(out.clone()), source(&archive(&vecs)), &|_| {}).unwrap();
        assert!(report.files[CF_ACCOUNTS].len() > 4, "several files in a partition");
        assert_eq!(report.records, 14 * 500 + 1);
        assert!(!out.join("tmp").exists());
        db.adopt_fastload(&out).unwrap();

        assert_same_accounts(&db, &expected);
        assert!(db.is_stake_vote_mirrored());
        assert!(!out.exists());
        // What the service reads is the same too.
        for (key, _) in rows_of(&expected, CF_ACCOUNTS).iter().take(300) {
            let key: [u8; 32] = key.as_slice().try_into().unwrap();
            assert_eq!(db.get_account(&key).unwrap(), expected.get_account(&key).unwrap());
        }
        // And after a restart.
        drop(db);
        let db = StateDb::open(&dir.path().join("db"), 64).unwrap();
        assert_same_accounts(&db, &expected);
    }
}
