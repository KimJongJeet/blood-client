//! Asks the engine for what it saw, block after block, and has it judged as soon as a new layer is there.
//!
//! The engine only writes that down while somebody asks, and it keeps little more than a minute. So the blocks wait here.
//! After a start the first question goes from the exact slot on, and the first window begins there.
//!
//! The chain only vouches for the balances and the results. For the rest it takes an engine that is right about itself, so
//! nothing counts that it takes back while the block waits here.

use super::frame::Head;
use super::window::{self, Report};
use super::{JustRun, TOLD_WITHIN};
use crate::db::fastload::lower_priority;
use crate::db::{Picture, StateDb};
use anyhow::{Context, Result};
use axum::body::Bytes;
use futures_util::future::join_all;
use parking_lot::Mutex;
use reqwest::{Client, StatusCode};
use std::collections::{BTreeMap, HashSet};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::SyncSender;
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::time::sleep;
use tracing::{info, warn};

/// Between two questions if there is no new block, and if there was no answer.
const NEXT_BLOCK: Duration = Duration::from_millis(200);
const NO_ANSWER: Duration = Duration::from_secs(2);
/// So far the chain may go on behind a layer while the judge waits for the last blocks up to it, and for their results.
/// Without them it could believe little of what came before, and what it does not believe is gone for good. Until the
/// verdict everybody who asks gets the word of the engine. Peers have handed out no results for some minutes.
pub(super) const JUDGED_WITHIN: u64 = 1_000;
const LOOK_EVERY: Duration = Duration::from_millis(500);

/// So many blocks we ask for at once if there is more than one. On a busy machine an answer can take seconds.
const MOST_AT_ONCE: u64 = 8;
/// So many bytes may wait. If the judge always waits as long as it may there are up to 1,800 blocks, and one takes 200 to 310
/// KB. Blocks that are older than [`TOLD_WITHIN`] do not wait in any case.
const MOST_WAITING: usize = 640 * 1024 * 1024;

/// The blocks that wait, each one packed.
pub(super) type Waiting = Mutex<BTreeMap<u64, Vec<u8>>>;

/// Runs until `stop`, or not at all with `STATE_EFFECTS=0`. Every block goes to `just_run` as soon as the engine tells it.
pub async fn keep_effects_known(
    db: Arc<StateDb>,
    node_url: String,
    just_run: SyncSender<JustRun>,
    stop: Arc<AtomicBool>,
) {
    if node_url.is_empty() || std::env::var("STATE_EFFECTS").is_ok_and(|v| matches!(v.trim(), "0" | "false")) {
        db.set_judged(u64::MAX);
        return;
    }
    let waiting = Arc::new(Waiting::default());
    let judge = {
        let (db, waiting, stop) = (Arc::clone(&db), Arc::clone(&waiting), Arc::clone(&stop));
        let judge = move || {
            lower_priority();
            keep_judging(&db, &waiting, &stop)
        };
        std::thread::Builder::new().name("effects".to_string()).spawn(judge)
    };
    if let Err(err) = judge {
        return warn!(error = %err, "nobody can judge what the transactions did");
    }
    keep_asking(&db, &node_url, &waiting, &just_run, &stop).await;
}

pub(super) async fn keep_asking(
    db: &StateDb,
    node_url: &str,
    waiting: &Waiting,
    just_run: &SyncSender<JustRun>,
    stop: &AtomicBool,
) {
    let client = Client::builder().connect_timeout(Duration::from_secs(2)).timeout(Duration::from_secs(20)).build();
    let client = client.unwrap_or_default();
    let (mut newest, mut at_once) = (0, 1);
    while !stop.load(Ordering::Acquire) {
        let exact = db.exact_slot();
        if exact == 0 {
            sleep(NO_ANSWER).await;
            continue;
        }
        newest = newest.max(exact);
        // It gives the first block behind a slot, and there is one in almost every slot.
        let answers = join_all((newest..newest + at_once).map(|slot| ask(&client, node_url, slot))).await;
        at_once = (at_once * 2).min(MOST_AT_ONCE);
        let mut pause = None;
        for answer in answers {
            match answer {
                Ok(Some((told, raw))) => {
                    let Head { slot, wrong_from } = told.head;
                    db.set_engine_wrong(wrong_from > 0);
                    if wrong_from > 0 {
                        db.take_back(wrong_from..=slot);
                    }
                    if slot > newest && (wrong_from == 0 || slot < wrong_from) {
                        // If too many wait already, nobody hears of it before it is judged.
                        let _ = just_run.try_send(JustRun::new(slot, raw));
                    }
                    newest = newest.max(slot);
                    put(&mut waiting.lock(), told, MOST_WAITING);
                }
                Ok(None) => pause = Some(NEXT_BLOCK),
                Err(err) => {
                    tracing::debug!(error = %format!("{err:#}"), "the engine does not tell what it saw");
                    pause = Some(NO_ANSWER);
                }
            }
            if pause.is_some() {
                // Those behind it are asked for once more, so that none is left out. The next block can have been done
                // between two questions, and then only the later one has found something.
                break;
            }
        }
        if let Some(pause) = pause {
            at_once = 1;
            sleep(pause).await;
        }
    }
}

/// A block that the engine has told.
pub(super) struct Told {
    pub head: Head,
    pub packed: Vec<u8>,
}

/// Lets a new block wait. Those that the engine takes back have to go, and those that are too old, and the oldest ones if
/// there is more than `most`.
pub(super) fn put(waiting: &mut BTreeMap<u64, Vec<u8>>, told: Told, most: usize) {
    let Head { slot, wrong_from } = told.head;
    waiting.insert(slot, told.packed);
    if wrong_from > 0 {
        waiting.split_off(&wrong_from);
    }
    *waiting = waiting.split_off(&slot.saturating_sub(TOLD_WITHIN));
    let mut bytes: usize = waiting.values().map(Vec::len).sum();
    while bytes > most {
        let Some((_, oldest)) = waiting.pop_first() else { break };
        bytes -= oldest.len();
    }
}

/// The first block behind `slot`, also as it came, or `None` if the engine has none yet.
async fn ask(client: &Client, node_url: &str, slot: u64) -> Result<Option<(Told, Bytes)>> {
    let answer = client.get(format!("{node_url}/market/results/{slot}")).send().await?;
    if answer.status() == StatusCode::NOT_FOUND {
        return Ok(None);
    }
    let raw = answer.error_for_status()?.bytes().await?;
    let head = Head::read(&raw)?;
    anyhow::ensure!(head.slot > slot, "asked for the block behind {slot}, got {}", head.slot);
    let packed = {
        let raw = raw.clone();
        tokio::task::spawn_blocking(move || zstd::encode_all(&raw[..], 1)).await?
    };
    Ok(Some((Told { head, packed: packed.context("failed to pack a block")? }, raw)))
}

fn keep_judging(db: &StateDb, waiting: &Waiting, stop: &AtomicBool) {
    let mut first = None;
    while !stop.load(Ordering::Acquire) {
        std::thread::sleep(LOOK_EVERY);
        first = look(db, waiting, stop, first);
    }
}

/// Judges the blocks from the exact slot of `first` up to a newer one, if there is one. Gives the picture with which the
/// next window begins.
pub(super) fn look<'a>(
    db: &'a StateDb,
    waiting: &Waiting,
    stop: &AtomicBool,
    first: Option<Picture<'a>>,
) -> Option<Picture<'a>> {
    // Another full snapshot can have taken the place of the rows.
    let first = first.filter(Picture::holds);
    let Some(last) = db.settled_picture(first.as_ref().map_or(0, |first| first.slot)) else {
        return first;
    };
    let Some(first) = first else {
        take_up_to(waiting, last.slot);
        db.set_judged(last.slot);
        return Some(last);
    };
    let mut heard = HashSet::new();
    while !stop.load(Ordering::Acquire) && has_to_wait(db, waiting, first.slot, last.slot) {
        hear_late(db, waiting, first.slot, last.slot, &mut heard);
        std::thread::sleep(LOOK_EVERY);
    }
    let began = Instant::now();
    let frames = take_up_to(waiting, last.slot);
    if !frames.is_empty() {
        match window::judge(db, &first, &last, &frames) {
            Ok(report) => {
                db.note_window(first.slot, last.slot, report.txs, report.counted);
                tell(&report, first.slot, last.slot, began.elapsed())
            }
            Err(err) => warn!(
                error = %format!("{err:#}"), after = first.slot, up_to = last.slot,
                "what the transactions did could not be judged"
            ),
        }
    }
    db.set_judged(last.slot);
    Some(last)
}

/// After a start so many blocks come at once that nobody hears of most of them before they are judged. If a peer has told of
/// one of them, the engine is the second witness all the same. Every block is `heard` once.
fn hear_late(db: &StateDb, waiting: &Waiting, first: u64, last: u64, heard: &mut HashSet<u64>) {
    for slot in db.told_without_engine(first, last) {
        let packed = waiting.lock().get(&slot).cloned();
        let Some(packed) = packed.filter(|_| heard.insert(slot)) else { continue };
        let hear = || db.hear(&JustRun::new(slot, zstd::decode_all(&packed[..])?)).map(drop);
        if let Err(err) = hear() {
            warn!(error = %format!("{err:#}"), slot, "nobody hears what the engine says of a block");
        }
    }
}

/// Whether somebody can still say more about the blocks after `first` up to `last`.
pub(super) fn has_to_wait(db: &StateDb, waiting: &Waiting, first: u64, last: u64) -> bool {
    db.indexed_slot() < last + JUDGED_WITHIN && !is_ready(db, waiting, first, last)
}

/// Whether everything is there that is said about these blocks.
pub(super) fn is_ready(db: &StateDb, waiting: &Waiting, first: u64, last: u64) -> bool {
    let is_told = waiting.lock().last_key_value().is_some_and(|(newest, _)| *newest >= last);
    is_told && db.is_all_settled(first, last).unwrap_or(false)
}

/// The blocks up to `slot`. They wait no longer.
fn take_up_to(waiting: &Waiting, slot: u64) -> BTreeMap<u64, Vec<u8>> {
    let mut waiting = waiting.lock();
    let later = waiting.split_off(&(slot + 1));
    std::mem::replace(&mut *waiting, later)
}

fn tell(report: &Report, after: u64, up_to: u64, took: Duration) {
    info!(
        after,
        up_to,
        hole = report.hole,
        blocks = report.blocks,
        told_blocks = report.told_blocks,
        transactions = report.txs,
        told = report.told,
        counted = report.counted,
        no_result = report.no_result,
        other_result = report.other_result,
        other_sum = report.other_sum,
        no_decimals = report.no_decimals,
        accounts = report.accounts,
        torn = report.torn,
        ended_otherwise = report.ended_otherwise,
        took_ms = took.as_millis() as u64,
        "what the transactions did is held against the chain"
    );
}
