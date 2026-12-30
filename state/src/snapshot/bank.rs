//! Keeps the block height of the newest block known.
//!
//! At the first start, and after every hole in the recorded blocks, nobody can tell the height of what comes
//! next until a snapshot manifest from there or above was read (`height.rs`). The header of its bank is all
//! that it takes, and it stands at the very beginning of every archive that the peers hand out: the first
//! megabyte of one answers it.

use super::{
    detect_compression_magic, discover_manifest_candidates, parse_manifest_path_slot,
    CompressionKind, ManifestPeerCandidate, SnapshotConfig, HEAD_PROBE_TIMEOUT,
};
use crate::db::StateDb;
use crate::manifest::{parse_manifest_bank_header, ManifestBankHeader};
use anyhow::{anyhow, bail, Context, Result};
use bzip2::bufread::MultiBzDecoder;
use futures_util::StreamExt;
use reqwest::header::RANGE;
use reqwest::{redirect::Policy, Client};
use std::io::Read;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;
use tar::Archive;
use tokio::time::{sleep, timeout};
use tracing::{debug, info};

/// Pause between two looks at the newest block. Peers make a new archive about once a minute.
const LOOK_EVERY: Duration = Duration::from_secs(10);

/// So much of an archive is asked for.
const ARCHIVE_HEAD_BYTES: usize = 1 << 20;

/// So much of the manifest is unpacked. Only the recent blockhashes and the ancestors stand before the header.
const MANIFEST_HEAD_BYTES: u64 = 256 << 10;

/// Longest wait for the beginning of one archive.
const FETCH_TIMEOUT: Duration = Duration::from_secs(10);

/// So many peers are asked in one round.
const PEERS_PER_ROUND: usize = 4;

/// So far may a peer be ahead of the newest recorded block. One that names a slot beyond that has made it up, and
/// would be asked before all others.
const AHEAD_SLOTS: u64 = 300;

/// Reads the header of a new bank from the peers whenever the height of the newest block is not known.
pub async fn keep_height_known(db: Arc<StateDb>, cfg: SnapshotConfig, stop: Arc<AtomicBool>) {
    while !stop.load(Ordering::Acquire) {
        if let Some(from) = db.height_wanted_from() {
            match learn_height(&db, &cfg, from).await {
                Ok(header) => info!(
                    slot = header.slot,
                    block_height = header.block_height,
                    transaction_count = header.transaction_count,
                    "read the block height from the bank of a peer's snapshot"
                ),
                Err(err) => debug!(wanted_from = from, error = %err, "block height still unknown"),
            }
        }
        sleep(LOOK_EVERY).await;
    }
}

/// Reads one bank from slot `from` or above it, and tells the store its height.
async fn learn_height(db: &StateDb, cfg: &SnapshotConfig, from: u64) -> Result<ManifestBankHeader> {
    let probe = Client::builder()
        .redirect(Policy::none())
        .connect_timeout(HEAD_PROBE_TIMEOUT)
        .timeout(HEAD_PROBE_TIMEOUT)
        .user_agent("blood-state/0.1")
        .build()?;
    let client = Client::builder()
        .redirect(Policy::limited(5))
        .connect_timeout(HEAD_PROBE_TIMEOUT)
        .user_agent("blood-state/0.1")
        .build()?;
    let mut offers = discover_manifest_candidates(&probe, &client, cfg).await?;
    let known = from..=db.indexed_slot() + AHEAD_SLOTS;
    offers.retain(|offer| known.contains(&offer.snapshot_slot));
    offers.sort_by_key(|offer| std::cmp::Reverse(offer.snapshot_slot));

    let mut why = anyhow!("no peer has a snapshot from slot {from} or above it yet");
    for offer in offers.iter().take(PEERS_PER_ROUND) {
        let header = match timeout(FETCH_TIMEOUT, read_header(&client, offer)).await {
            Ok(Ok(header)) => header,
            Ok(Err(err)) => {
                why = err.context(format!("peer {}", offer.peer_label));
                continue;
            }
            Err(_) => {
                why = anyhow!("peer {} took too long", offer.peer_label);
                continue;
            }
        };
        if !db.can_have_height(header.slot, header.block_height) {
            why = anyhow!(
                "peer {} tells the height {} for slot {}, which cannot be",
                offer.peer_label,
                header.block_height,
                header.slot
            );
            continue;
        }
        db.note_bank_anchor(header.slot, header.block_height, header.transaction_count)?;
        return Ok(header);
    }
    Err(why)
}

async fn read_header(client: &Client, offer: &ManifestPeerCandidate) -> Result<ManifestBankHeader> {
    let response = client
        .get(&offer.final_url)
        .header(RANGE, format!("bytes=0-{}", ARCHIVE_HEAD_BYTES - 1))
        .send()
        .await?
        .error_for_status()?;
    // A peer that does not know `Range` sends everything, and is left after the first megabyte.
    let mut body = response.bytes_stream();
    let mut head = Vec::with_capacity(ARCHIVE_HEAD_BYTES);
    while head.len() < ARCHIVE_HEAD_BYTES {
        let Some(piece) = body.next().await else {
            break;
        };
        head.extend_from_slice(&piece?);
    }
    drop(body);
    let hint = offer.compression_hint;
    tokio::task::spawn_blocking(move || {
        let kind = detect_compression_magic(&mut head.as_slice(), hint)?;
        let packed = head.as_slice();
        match kind {
            CompressionKind::Zstd => header_in(zstd::stream::read::Decoder::with_buffer(packed)?),
            CompressionKind::Bzip2 => header_in(MultiBzDecoder::new(packed)),
            CompressionKind::UncompressedTar => header_in(packed),
        }
    })
    .await
    .context("reading the bank header panicked")?
}

/// Finds the header in the beginning of an unpacked archive, which may end anywhere.
fn header_in(archive: impl Read) -> Result<ManifestBankHeader> {
    let mut archive = Archive::new(archive);
    for entry in archive.entries()? {
        let entry = entry?;
        let Some(slot) = parse_manifest_path_slot(&entry.path()?.to_string_lossy()) else {
            continue;
        };
        let mut head = Vec::new();
        // The end of the piece shows as an error. What came before it is good.
        let _ = entry.take(MANIFEST_HEAD_BYTES).read_to_end(&mut head);
        return parse_manifest_bank_header(&head, Some(slot));
    }
    bail!("the archive does not begin with its manifest")
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::types::{encode_pubkey, StoredBlock};
    use axum::http::HeaderMap;
    use axum::response::Redirect;
    use axum::routing::get;
    use axum::Router;
    use std::sync::atomic::AtomicUsize;
    use tempfile::tempdir;

    const HOLE: u64 = 487_780_000;

    fn words(out: &mut Vec<u8>, words: &[u64]) {
        for word in words {
            out.extend_from_slice(&word.to_le_bytes());
        }
    }

    fn epoch_schedule(out: &mut Vec<u8>) {
        words(out, &[432_000, 432_000]);
        out.push(0);
        words(out, &[0, 0]);
    }

    /// The beginning of a manifest as Agave writes it, and then bytes that do not compress.
    fn manifest(slot: u64, height: u64, transactions: u64) -> Vec<u8> {
        let mut out = Vec::new();
        words(&mut out, &[300]);
        out.push(0);
        words(&mut out, &[0, 300, 0]); // no recent blockhashes, their greatest age, no ancestors
        out.extend_from_slice(&[0x11; 64]);
        words(&mut out, &[slot - 1, 0, transactions, slot * 64, 10, 640_000_000_000_000_000]);
        words(&mut out, &[(slot + 1) * 64]);
        out.push(1);
        words(&mut out, &[12_500, 64]);
        out.extend_from_slice(&400_000_000u128.to_le_bytes());
        words(&mut out, &[1_584_368_940]);
        let slots_per_year = 78_892_314.984f64;
        out.extend_from_slice(&slots_per_year.to_le_bytes());
        words(&mut out, &[100_000_000, slot, slot / 432_000, height]);
        out.extend_from_slice(&[0x33; 32]);
        words(&mut out, &[5_000, 5_000, 5_000, 10_000, 20_000, 5_000, 100_000]);
        out.push(50);
        words(&mut out, &[0, slot / 432_000]);
        epoch_schedule(&mut out);
        out.extend_from_slice(&slots_per_year.to_le_bytes());
        words(&mut out, &[3_480]);
        out.extend_from_slice(&2.0f64.to_le_bytes());
        out.push(50);
        epoch_schedule(&mut out);
        for rate in [0.08f64, 0.015, 0.15, 0.0, 0.0, 0.0] {
            out.extend_from_slice(&rate.to_le_bytes());
        }
        let mut noise = 0x9e37_79b9_7f4a_7c15u64;
        while out.len() < 3 << 20 {
            noise ^= noise << 13;
            noise ^= noise >> 7;
            noise ^= noise << 17;
            out.extend_from_slice(&noise.to_le_bytes());
        }
        out
    }

    #[tokio::test]
    async fn a_peer_that_names_a_slot_far_ahead_is_not_asked() {
        let dir = tempdir().unwrap();
        let db = StateDb::open(dir.path(), 8).unwrap();
        db.note_bank_anchor(HOLE - 10, 465_778_870, 573_000_000).unwrap();
        record(&db, HOLE - 9..=HOLE);
        record(&db, HOLE + 51..=HOLE + 80);
        // More of them than are asked in one round, with a height that could be.
        let mut peers = Vec::new();
        for ahead in 0..=PEERS_PER_ROUND as u64 {
            peers.push(peer(HOLE + 400 + ahead, 465_779_200 + ahead, 573_002_000).await);
        }
        peers.push(peer(HOLE + 60, 465_778_937, 573_001_100).await);
        let names: Vec<&str> = peers.iter().map(|(name, _)| name.as_str()).collect();
        let header = learn_height(&db, &config(&names), HOLE + 50).await.unwrap();
        assert_eq!(header.slot, HOLE + 60);
        let asked = peers.iter().map(|(_, asked)| asked.load(Ordering::Relaxed));
        assert_eq!(asked.collect::<Vec<_>>(), [0, 0, 0, 0, 0, 1]);
        assert_eq!(db.block_height_at(HOLE + 80), Some(465_778_957));
    }

    fn archive(slot: u64, height: u64, transactions: u64) -> Vec<u8> {
        let mut tar = tar::Builder::new(Vec::new());
        let manifest = manifest(slot, height, transactions);
        for (path, data) in [
            ("version".to_string(), b"1.2.0".to_vec()),
            (format!("snapshots/{slot}/{slot}"), manifest),
        ] {
            let mut header = tar::Header::new_gnu();
            header.set_size(data.len() as u64);
            header.set_cksum();
            tar.append_data(&mut header, path, data.as_slice()).unwrap();
        }
        zstd::stream::encode_all(tar.into_inner().unwrap().as_slice(), 1).unwrap()
    }

    /// A peer whose newest incremental snapshot is from `slot`. Counts how often it is asked for the archive.
    async fn peer(slot: u64, height: u64, transactions: u64) -> (String, Arc<AtomicUsize>) {
        let name = format!("/incremental-snapshot-487700000-{slot}-{}.tar.zst", encode_pubkey(&[9; 32]));
        let asked = Arc::new(AtomicUsize::new(0));
        let body = archive(slot, height, transactions);
        let (count, target) = (Arc::clone(&asked), name.clone());
        let serve = move |headers: HeaderMap| {
            if headers.contains_key(RANGE) {
                count.fetch_add(1, Ordering::Relaxed);
            }
            let body = body.clone();
            async move { body }
        };
        let router = Router::new()
            .route("/incremental-snapshot.tar.bz2", get(move || async move { Redirect::to(&target) }))
            .route(&name, get(serve));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        tokio::spawn(async move {
            let _ = axum::serve(listener, router).await;
        });
        (format!("http://{address}"), asked)
    }

    fn config(peers: &[&str]) -> SnapshotConfig {
        SnapshotConfig {
            node_url: String::new(),
            explicit_url: None,
            extra_peers: peers.iter().map(|peer| peer.to_string()).collect(),
            min_speed_mbps: 0.0,
        }
    }

    fn record(db: &StateDb, slots: std::ops::RangeInclusive<u64>) {
        for slot in slots {
            let block = StoredBlock {
                slot,
                blockhash: encode_pubkey(&[slot as u8; 32]),
                parent_slot: slot - 1,
                block_time: 1_800_000_000,
                tx_count: 10,
                signatures: Vec::new(),
            };
            db.put_block_and_txs(&block, &[]).unwrap();
        }
    }

    #[tokio::test]
    async fn a_bank_from_above_the_hole_makes_the_height_known_again() {
        let dir = tempdir().unwrap();
        let db = StateDb::open(dir.path(), 8).unwrap();
        db.note_bank_anchor(HOLE - 10, 465_778_870, 573_000_000).unwrap();
        record(&db, HOLE - 9..=HOLE);
        assert_eq!(db.height_wanted_from(), None);
        // Fifty slots are missing, and the chain skipped three of them.
        record(&db, HOLE + 51..=HOLE + 80);
        assert_eq!(db.block_height_at(HOLE + 80), None);
        assert_eq!(db.height_wanted_from(), Some(HOLE + 50));

        let (old, old_asked) = peer(HOLE + 40, 465_778_917, 573_000_900).await;
        let (liar, liar_asked) = peer(HOLE + 70, HOLE + 70, 573_001_300).await;
        let (good, _) = peer(HOLE + 60, 465_778_937, 573_001_100).await;

        let none = learn_height(&db, &config(&[&old]), HOLE + 50).await;
        assert!(none.unwrap_err().to_string().contains("no peer has a snapshot"));
        assert_eq!(old_asked.load(Ordering::Relaxed), 0);
        let wrong = learn_height(&db, &config(&[&liar]), HOLE + 50).await;
        assert!(wrong.unwrap_err().to_string().contains("cannot be"));
        assert_eq!(db.block_height_at(HOLE + 80), None);

        let header = learn_height(&db, &config(&[&old, &liar, &good]), HOLE + 50).await.unwrap();
        assert_eq!((header.slot, header.block_height), (HOLE + 60, 465_778_937));
        assert_eq!(liar_asked.load(Ordering::Relaxed), 2);
        assert_eq!(db.height_wanted_from(), None);
        assert_eq!(db.block_height_at(HOLE + 80), Some(465_778_957));
        assert_eq!(db.transaction_count_at(HOLE + 80), Some(573_001_300));
        assert_eq!(db.block_height_at(HOLE + 51), Some(465_778_928));
        assert_eq!(db.block_height_at(HOLE), Some(465_778_880));
    }
}
