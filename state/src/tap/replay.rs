//! Fetches the blocks that were missed: while the state server restarted, while it had no connection, or because
//! the shared memory ring went around before they were read. Each of these leaves a hole in the recorded chain,
//! and the node keeps the blocks of the last minutes: `GET /tap?from=<slot>&to=<slot>`.
//!
//! What the node does not have either, because it was away itself, comes from files. The file `wanted` in the folder
//! `missed` beside the database names these blocks. A program beside the node (`node/blood.sh dig`) reads it, asks
//! other validators for them and writes down what the tap would have said. Files `*.btap` in that folder are read as
//! soon as nobody writes to them any more, and then end in `.taken`. One that cannot be opened keeps its name.

use super::{try_decode_btap_v2_frame, write_aside, BtapBlock, BtapFrame};
use crate::db::{Hole, StateDb};
use crate::types::encode_pubkey;
use anyhow::{ensure, Context, Result};
use bytes::BytesMut;
use futures_util::StreamExt;
use std::collections::{BTreeMap, HashSet};
use std::fmt::Write;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;
use tokio::io::AsyncReadExt;
use tokio::sync::mpsc::Sender;
use tokio::time::{sleep, timeout, Instant};
use tracing::{info, warn};

/// Pause between two looks for holes.
const LOOK_EVERY: Duration = Duration::from_secs(1);

/// Holes further back than this are left alone. The node does not keep blocks for so long.
const REACH_SLOTS: u64 = 6_000;

/// So often the node is asked for the same blocks, each time after twice the pause. It may get one late itself.
const MOST_TRIES: u32 = 6;

/// A hole of more slots, which is more than an hour, is not given to others by itself.
const MOST_WANTED: u64 = 20_000;

/// If the node sends nothing for so long, the connection is given up.
const SILENCE: Duration = Duration::from_secs(10);

/// A file counts as complete when nobody has written to it for so many looks.
const QUIET_LOOKS: u32 = 10;

/// Says who makes the block of a slot.
pub(super) type LeaderOf = Box<dyn Fn(u64) -> Option<[u8; 32]> + Send + Sync>;

pub(super) struct Replay {
    db: Arc<StateDb>,
    files: PathBuf,
    url: String,
    send_key: String,
    committer: Sender<BtapBlock>,
    leader_of: LeaderOf,
    client: reqwest::Client,
    look_every: Duration,
    /// How often the node was asked for the last block of a hole, and when it may be asked again.
    asked: BTreeMap<u64, (u32, Instant)>,
    /// The node has forgotten everything before this slot.
    kept_from: u64,
    /// Files with which something is wrong. It is said once and not at every look.
    refused: HashSet<PathBuf>,
    /// What was last written to the file `wanted`.
    wanted: Option<String>,
}

impl Replay {
    /// `committer` takes the missed blocks. It gives way to the live ones.
    pub(super) fn new(
        db: Arc<StateDb>,
        node_url: &str,
        send_key: String,
        committer: Sender<BtapBlock>,
        leader_of: LeaderOf,
    ) -> Result<Self> {
        Ok(Self {
            files: db.folder().with_file_name("missed"),
            db,
            url: format!("{}/tap", node_url.trim_end_matches('/')),
            send_key,
            committer,
            leader_of,
            client: reqwest::Client::builder().connect_timeout(SILENCE).build()?,
            look_every: LOOK_EVERY,
            asked: BTreeMap::new(),
            kept_from: 0,
            refused: HashSet::new(),
            wanted: None,
        })
    }

    pub(super) async fn run(mut self) {
        loop {
            sleep(self.look_every).await;
            self.round().await;
        }
    }

    async fn round(&mut self) {
        // A database without exact accounts takes balances from its blocks, one after the other. There a late
        // block would do harm.
        if self.db.exact_slot() == 0 && self.db.is_snapshot_ready() {
            return;
        }
        // The node forgets its blocks, the files can wait.
        self.ask_the_node().await;
        if let Err(err) = self.ask_others().await {
            warn!(error = format!("{err:#}"), "cannot write down which blocks are wanted");
        }
        self.read_a_file().await;
    }

    async fn ask_the_node(&mut self) {
        let holes = self.db.holes(self.db.indexed_slot().saturating_sub(REACH_SLOTS));
        self.asked.retain(|last, _| holes.iter().any(|hole| hole.to == *last));
        for hole in holes {
            // The newest blocks may come in any order, so a hole gets a moment to close by itself.
            let now = Instant::now();
            let (tries, when) = *self.asked.entry(hole.to).or_insert((0, now + self.look_every));
            if tries >= MOST_TRIES || now < when || hole.to < self.kept_from {
                continue;
            }
            let fetched = self.fetch(hole).await;
            let mut tries = tries + 1;
            match fetched {
                Ok((blocks, kept_from)) => {
                    self.kept_from = kept_from;
                    if blocks > 0 {
                        info!(from = hole.from, to = hole.to, blocks, "fetched the blocks that were missed");
                    }
                    if hole.from < kept_from {
                        let to = hole.to.min(kept_from - 1);
                        warn!(from = hole.from, to, "the node does not have these missed blocks any more");
                    } else if blocks == 0 && tries == MOST_TRIES {
                        warn!(from = hole.from, to = hole.to, "the node does not have these missed blocks");
                    }
                }
                Err(err) if tries == MOST_TRIES => {
                    let error = format!("{err:#}");
                    warn!(from = hole.from, to = hole.to, error, "the missed blocks cannot be fetched");
                }
                Err(_) => {}
            }
            if hole.to < self.kept_from {
                tries = MOST_TRIES;
            }
            self.asked.insert(hole.to, (tries, Instant::now() + self.look_every * 2u32.pow(tries)));
        }
    }

    /// Writes down the holes that the node cannot fill: the blocks at both ends of each, and the leaders between them.
    async fn ask_others(&mut self) -> Result<()> {
        let mut wanted = String::new();
        for hole in self.db.holes(0) {
            let may_come = self.asked.get(&hole.to).is_some_and(|(tries, _)| *tries < MOST_TRIES);
            if may_come || hole.to - hole.from >= MOST_WANTED {
                continue;
            }
            let ends = (self.db.chain_block(hole.from - 1)?, self.db.chain_block_above(hole.to)?);
            let (Some(before), Some(after)) = ends else { continue };
            // Every leader makes four blocks in a row.
            let turns = hole.from / 4..=after.slot / 4;
            let leaders = turns.map(|turn| Some((turn * 4, (self.leader_of)(turn * 4)?)));
            let Some(leaders) = leaders.collect::<Option<Vec<_>>>() else { continue };
            let [last, next] = [&before, &after].map(|block| encode_pubkey(&block.blockhash));
            writeln!(wanted, "gap {} {last} {} {next}", before.slot, after.slot)?;
            for (slot, leader) in leaders {
                writeln!(wanted, "leader {slot} {}", encode_pubkey(&leader))?;
            }
        }
        if self.wanted.as_ref() != Some(&wanted) {
            let path = self.files.join("wanted");
            let part = path.with_extension("part");
            tokio::fs::create_dir_all(&self.files).await?;
            tokio::fs::write(&part, &wanted).await?;
            tokio::fs::rename(&part, &path).await?;
            self.wanted = Some(wanted);
        }
        Ok(())
    }

    /// Takes the blocks of the first file that is complete.
    async fn read_a_file(&mut self) {
        let Ok(mut entries) = tokio::fs::read_dir(&self.files).await else { return };
        let mut files = Vec::new();
        while let Ok(Some(entry)) = entries.next_entry().await {
            files.push(entry.path());
        }
        files.retain(|path| path.extension().is_some_and(|ending| ending == "btap"));
        files.sort();
        for path in files {
            let file = path.display();
            match self.take_file(&path).await {
                Ok(None) => {}
                Ok(Some(blocks)) => {
                    info!(%file, blocks, "took the missed blocks from a file");
                    return;
                }
                Err(err) => {
                    if self.refused.insert(path.clone()) {
                        warn!(%file, error = format!("{err:#}"), "cannot take the missed blocks from a file");
                    }
                }
            }
        }
    }

    /// Returns how many blocks were in the file, or none while somebody may still be writing it.
    async fn take_file(&self, path: &Path) -> Result<Option<usize>> {
        let mut file = tokio::fs::File::open(path).await?;
        let written = file.metadata().await?.modified()?;
        if written.elapsed().is_ok_and(|ago| ago < self.look_every * QUIET_LOOKS) {
            return Ok(None);
        }
        // It is read once, whatever comes out of it.
        tokio::fs::rename(path, path.with_extension("taken")).await?;
        let mut buffer = BytesMut::with_capacity(1 << 20);
        let mut blocks = 0;
        while file.read_buf(&mut buffer).await? > 0 {
            blocks += self.take_frames(&mut buffer).await?;
        }
        ensure!(buffer.is_empty(), "the file ends in the middle of a block, {blocks} are taken");
        Ok(Some(blocks))
    }

    /// Hands the blocks of a hole that the node still has to the committer. Returns how many these are, and the
    /// first slot that the node keeps.
    async fn fetch(&self, hole: Hole) -> Result<(usize, u64)> {
        let mut request = self.client.get(format!("{}?from={}&to={}", self.url, hole.from, hole.to));
        if !self.send_key.is_empty() {
            request = request.header("X-Send-Key", &self.send_key);
        }
        let answer = timeout(SILENCE, request.send()).await.context("the node does not answer")??;
        let answer = answer.error_for_status()?;
        // An older node takes this for somebody who wants the live blocks.
        let kept = answer.headers().get("x-tap-kept").context("the node does not keep blocks")?;
        let kept_from = kept.to_str()?.split('-').next().unwrap_or_default().parse()?;
        let mut body = answer.bytes_stream();
        let mut buffer = BytesMut::new();
        let mut blocks = 0;
        while let Some(piece) = timeout(SILENCE, body.next()).await.context("the node went silent")? {
            buffer.extend_from_slice(&piece?);
            blocks += self.take_frames(&mut buffer).await?;
        }
        Ok((blocks, kept_from))
    }

    /// Hands every whole block of the buffer to the committer and returns how many these are.
    async fn take_frames(&self, buffer: &mut BytesMut) -> Result<usize> {
        let mut blocks = 0;
        while let Some(frame) = try_decode_btap_v2_frame(buffer)? {
            match frame {
                BtapFrame::Block(block) => {
                    self.committer.send(block).await.context("the committer has stopped")?;
                    blocks += 1;
                }
                BtapFrame::BlockProof(proof) => {
                    let db = Arc::clone(&self.db);
                    write_aside(proof.slot, move || db.put_block_proof(&proof).map(drop));
                }
                _ => {}
            }
        }
        Ok(blocks)
    }
}

#[cfg(test)]
mod tests {
    use super::super::tests::{build_simple_legacy_tx, committer_deps, encode_btap_frame};
    use super::super::{spawn_ordered_block_committer, try_decode_btap_frame};
    use super::*;
    use crate::db::{result_tests::record, SlotState};
    use crate::events::{GrpcStreamEvent, SubscriptionHub};
    use crate::patience::until;
    use crate::types::SYSTEM_PROGRAM_ID;
    use axum::body::Body;
    use axum::extract::{Query, State};
    use axum::http::{HeaderMap, StatusCode};
    use axum::response::{IntoResponse, Response};
    use axum::routing::get;
    use futures_util::stream;
    use std::collections::HashMap;
    use std::sync::Mutex;
    use tempfile::tempdir;

    const KEY: &str = "word";

    /// A node for tests, and what it was asked.
    struct Node {
        /// The blocks that it keeps, with their parents. Without any it answers as an older node does.
        kept: Vec<(u64, u64)>,
        asked: Mutex<Vec<(u64, u64)>>,
    }

    fn leader_of(slot: u64) -> Option<[u8; 32]> {
        (slot < 2_000).then_some([(slot / 4) as u8; 32])
    }

    fn frame(slot: u64, parent: u64) -> Vec<u8> {
        let tx = build_simple_legacy_tx(slot as u8, [1; 32], [2; 32], SYSTEM_PROGRAM_ID, &[2, 0, 0, 0]);
        encode_btap_frame(slot, parent, 1_767_000_000 + slot as i64, [slot as u8; 32], &[tx])
    }

    async fn tap(
        State(node): State<Arc<Node>>,
        Query(query): Query<HashMap<String, u64>>,
        headers: HeaderMap,
    ) -> Response {
        if headers.get("x-send-key").is_none_or(|key| key != KEY) {
            return StatusCode::FORBIDDEN.into_response();
        }
        let (from, to) = (query["from"], query["to"]);
        node.asked.lock().unwrap().push((from, to));
        let Some(((first, _), (last, _))) = node.kept.first().zip(node.kept.last()) else {
            let live = stream::iter([Ok::<_, std::io::Error>(frame(1_005, 1_004))]);
            return Body::from_stream(live.chain(stream::pending())).into_response();
        };
        let wanted = node.kept.iter().filter(|(slot, _)| (from..=to).contains(slot));
        let body: Vec<u8> = wanted.flat_map(|(slot, parent)| frame(*slot, *parent)).collect();
        ([("x-tap-kept", format!("{first}-{last}"))], body).into_response()
    }

    /// Records the blocks 1,001 and 1,002 and then 1,010, looks for the hole `rounds` times, and says what the
    /// node was asked and which slots are recorded after that.
    async fn replayed(kept: Vec<(u64, u64)>, rounds: usize) -> (Arc<StateDb>, Vec<(u64, u64)>, Vec<u64>) {
        replayed_with(kept, rounds, &[]).await
    }

    /// The same with a file beside the database.
    async fn replayed_with(
        kept: Vec<(u64, u64)>,
        rounds: usize,
        file: &[u8],
    ) -> (Arc<StateDb>, Vec<(u64, u64)>, Vec<u64>) {
        let node = Arc::new(Node { kept, asked: Mutex::default() });
        let app = axum::Router::new().route("/tap", get(tap)).with_state(Arc::clone(&node));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/", listener.local_addr().unwrap());
        let server = tokio::spawn(async move { axum::serve(listener, app).await });

        let dir = tempdir().unwrap();
        let db = Arc::new(StateDb::open(&dir.path().join("db"), 8).unwrap());
        let files = dir.path().join("missed");
        if !file.is_empty() {
            std::fs::create_dir(&files).unwrap();
            std::fs::write(files.join("1002-1010.btap"), file).unwrap();
        }
        let hub = Arc::new(SubscriptionHub::new());
        let mut events = hub.subscribe_grpc();
        let (client, mut inbox) = hub.register_client().unwrap();
        hub.subscribe_slot(client).unwrap();
        let (live, missed, committer) =
            spawn_ordered_block_committer(committer_deps(Arc::clone(&db), Arc::clone(&hub)));
        for (slot, parent) in [(1_001, 1_000), (1_002, 1_001), (1_010, 1_009)] {
            let mut frame = BytesMut::from(&frame(slot, parent)[..]);
            live.send(try_decode_btap_frame(&mut frame).unwrap().unwrap()).await.unwrap();
        }
        while db.indexed_slot() < 1_010 {
            sleep(Duration::from_millis(5)).await;
        }

        let (found, mut blocks) = tokio::sync::mpsc::channel(64);
        let mut replay =
            Replay::new(Arc::clone(&db), &url, KEY.to_string(), found, Box::new(leader_of)).unwrap();
        replay.look_every = Duration::ZERO;
        for _ in 0..rounds {
            replay.round().await;
            // The next round begins when everything that this one has found is recorded.
            while let Ok(block) = blocks.try_recv() {
                let slot = block.slot;
                missed.send(block).await.unwrap();
                until("the block is recorded", || db.chain_block(slot).unwrap().is_some()).await;
            }
        }
        drop((live, missed, replay));
        committer.await.unwrap();
        server.abort();
        if !file.is_empty() {
            // It is read once.
            assert!(files.join("1002-1010.taken").exists() && !files.join("1002-1010.btap").exists());
        }

        // The gRPC streams have heard of all of them once, other subscribers of the live ones only.
        let mut heard = Vec::new();
        while let Ok(event) = events.try_recv() {
            if let GrpcStreamEvent::ConfirmedBlock { block } = event.as_ref() {
                heard.push(block.slot);
            }
        }
        assert_eq!(heard[..3], [1_001, 1_002, 1_010]);
        assert_eq!(std::iter::from_fn(|| inbox.try_recv().ok()).count(), 3);
        assert_eq!(db.indexed_slot(), 1_010);
        let asked = node.asked.lock().unwrap().clone();
        let recorded: Vec<u64> = db.chain_blocks(0, u64::MAX, 100).unwrap().iter().map(|block| block.slot).collect();
        heard.sort_unstable();
        assert_eq!(heard, recorded);
        (db, asked, recorded)
    }

    #[tokio::test]
    async fn the_blocks_of_a_hole_come_from_the_node() {
        // There was no block at 1,006.
        let kept = [(1_002, 1_001), (1_003, 1_002), (1_004, 1_003), (1_005, 1_004), (1_007, 1_005)];
        let kept = kept.into_iter().chain([(1_008, 1_007), (1_009, 1_008), (1_010, 1_009)]).collect();
        let (db, asked, recorded) = replayed(kept, 3).await;
        assert_eq!(asked, [(1_003, 1_009)]);
        assert_eq!(recorded, [1_001, 1_002, 1_003, 1_004, 1_005, 1_007, 1_008, 1_009, 1_010]);
        assert!(db.holes(0).is_empty());
        assert_eq!(db.slot_state(1_006).unwrap(), SlotState::Skipped);
        // The transactions are there too.
        let tx = db.get_tx(&[1_005u64 as u8; 64]).unwrap().unwrap();
        assert_eq!((tx.slot, tx.exec_verified), (1_005, false));
    }

    #[tokio::test]
    async fn the_blocks_of_a_hole_come_from_a_file_too() {
        let blocks = [(1_003, 1_002), (1_004, 1_003), (1_006, 1_004), (1_007, 1_006), (1_009, 1_007)];
        let file: Vec<u8> = blocks.into_iter().flat_map(|(slot, parent)| frame(slot, parent)).collect();
        let node = vec![(1_010, 1_009)];
        let (db, asked, recorded) = replayed_with(node.clone(), 3, &file).await;
        // The node was asked first, and has forgotten them.
        assert_eq!(asked, [(1_003, 1_009)]);
        assert_eq!(recorded, [1_001, 1_002, 1_003, 1_004, 1_006, 1_007, 1_009, 1_010]);
        assert!(db.holes(0).is_empty());

        // Half a file gives the blocks that are whole.
        let (db, _, recorded) = replayed_with(node, 3, &file[..file.len() - 1]).await;
        assert_eq!(recorded, [1_001, 1_002, 1_003, 1_004, 1_006, 1_007, 1_010]);
        assert_eq!(db.holes(0), [Hole { from: 1_008, to: 1_009 }]);
    }

    #[tokio::test]
    async fn a_file_waits_until_it_can_be_read_and_is_complete() {
        let dir = tempdir().unwrap();
        let db = Arc::new(StateDb::open(&dir.path().join("db"), 8).unwrap());
        let (committer, mut blocks) = tokio::sync::mpsc::channel(8);
        let mut replay = Replay::new(db, "", String::new(), committer, Box::new(leader_of)).unwrap();
        let (file, content) = (replay.files.join("1003-1003.btap"), dir.path().join("content"));
        std::fs::create_dir(&replay.files).unwrap();
        std::os::unix::fs::symlink(&content, &file).unwrap();
        // There is nothing behind the name yet.
        replay.read_a_file().await;
        assert!(replay.refused.contains(&file) && file.is_symlink());
        // It was written a moment ago.
        std::fs::write(&content, frame(1_003, 1_002)).unwrap();
        assert_eq!(replay.take_file(&file).await.unwrap(), None);
        assert!(file.exists() && blocks.try_recv().is_err());
        replay.look_every = Duration::ZERO;
        replay.read_a_file().await;
        assert_eq!(blocks.try_recv().unwrap().slot, 1_003);
        assert!(!file.is_symlink() && file.with_extension("taken").exists());
    }

    #[tokio::test]
    async fn what_the_node_cannot_give_is_written_down_for_others() {
        let dir = tempdir().unwrap();
        let db = Arc::new(StateDb::open(&dir.path().join("db"), 8).unwrap());
        // Nobody knows the leaders of the last hole.
        for slot in [1_001, 1_002, 1_010, 1_011, 2_005] {
            record(&db, slot, 1);
        }
        let holes = [Hole { from: 1_003, to: 1_009 }, Hole { from: 1_012, to: 2_004 }];
        assert_eq!(db.holes(0), holes);
        let (committer, _blocks) = tokio::sync::mpsc::channel(8);
        let mut replay = Replay::new(db, "", String::new(), committer, Box::new(leader_of)).unwrap();
        replay.look_every = Duration::ZERO;
        for _ in 0..MOST_TRIES {
            // As long as the node may still have them, nobody else is asked.
            assert_eq!(replay.wanted.as_deref().unwrap_or_default(), "");
            replay.round().await;
        }
        let key = |byte: u8| encode_pubkey(&[byte; 32]);
        let wanted = format!(
            "gap 1002 {} 1010 {}\nleader 1000 {}\nleader 1004 {}\nleader 1008 {}\n",
            key(1_002u64 as u8),
            key(1_010u64 as u8),
            key(250),
            key(251),
            key(252),
        );
        assert_eq!(std::fs::read_to_string(replay.files.join("wanted")).unwrap(), wanted);
        // As soon as the blocks are here, nobody has to look for them any more.
        for slot in 1_003..1_010 {
            record(&replay.db, slot, 1);
        }
        replay.round().await;
        assert_eq!(std::fs::read_to_string(replay.files.join("wanted")).unwrap(), "");
    }

    #[tokio::test]
    async fn what_the_node_has_forgotten_is_not_asked_for_again() {
        let kept = vec![(1_008, 1_007), (1_009, 1_008), (1_010, 1_009)];
        let (db, asked, recorded) = replayed(kept, 4).await;
        assert_eq!(asked, [(1_003, 1_009)]);
        assert_eq!(recorded, [1_001, 1_002, 1_008, 1_009, 1_010]);
        assert_eq!(db.holes(0), [Hole { from: 1_003, to: 1_007 }]);
    }

    #[tokio::test]
    async fn a_block_that_the_node_does_not_have_is_asked_for_a_few_times() {
        // The node has missed 1,005.
        let kept = [(1_002, 1_001), (1_003, 1_002), (1_004, 1_003), (1_006, 1_005), (1_007, 1_006)];
        let kept = kept.into_iter().chain([(1_008, 1_007), (1_009, 1_008), (1_010, 1_009)]).collect();
        let (db, asked, _) = replayed(kept, 10).await;
        assert_eq!(asked[0], (1_003, 1_009));
        assert_eq!(asked[1..], [(1_005, 1_005); MOST_TRIES as usize]);
        assert_eq!(db.holes(0), [Hole { from: 1_005, to: 1_005 }]);
    }

    #[tokio::test]
    async fn an_older_node_is_left_before_it_sends_its_live_blocks() {
        let (db, asked, recorded) = replayed(Vec::new(), 8).await;
        assert_eq!(asked, [(1_003, 1_009); MOST_TRIES as usize]);
        assert_eq!(recorded, [1_001, 1_002, 1_010]);
        assert_eq!(db.holes(0), [Hole { from: 1_003, to: 1_009 }]);
    }
}
