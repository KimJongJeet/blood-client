use super::super::test_peer::{Archive, Peer, Trouble};
use super::*;
use std::sync::atomic::Ordering;
use tempfile::tempdir;

const NAME: &str = "snapshot-300000500-Hash.tar.zst";

fn quick() -> Patience {
    Patience {
        stall: Duration::from_millis(400),
        window: Duration::from_secs(60),
        least: 0,
        first_wait: Duration::from_millis(5),
        longest_wait: Duration::from_millis(20),
        progress: 1,
        ask_others_after: 3,
        give_up_after: 8,
        sync_every: 256 << 10,
    }
}

fn noise(len: usize, mut state: u64) -> Vec<u8> {
    let mut out = Vec::with_capacity(len + 8);
    while out.len() < len {
        state ^= state << 13;
        state ^= state >> 7;
        state ^= state << 17;
        out.extend_from_slice(&state.to_le_bytes());
    }
    out.truncate(len);
    out
}

/// Downloads the archive of `peer` while a reader follows. Returns what the download said and what the reader got.
async fn download(
    dir: &Path,
    peer: &Peer,
    others: Vec<Offer>,
    patience: Patience,
) -> (Result<()>, io::Result<Vec<u8>>) {
    let offer = peer.offer();
    let part = PartFile::open(dir, &offer).unwrap();
    let (reporter, growth) = Growth::start();
    let mut source = GrowingFile::new(part.file(), &growth).unwrap();
    let reading = spawn_blocking(move || {
        let mut got = Vec::new();
        source.read_to_end(&mut got).map(|_| got)
    });
    let download = Download {
        client: Client::new(),
        patience,
        pace: None,
    };
    let result = download
        .run(offer, part, &reporter, || {
            let others = others.clone();
            async move { others }
        })
        .await;
    if let Err(e) = &result {
        reporter.lose(format!("{e:#}"));
    }
    (result, reading.await.unwrap())
}

#[tokio::test]
async fn a_broken_download_goes_on_where_it_stopped() {
    let bytes = noise(3_000_000, 1);
    let peer = Peer::start(Archive::new(NAME, bytes.clone())).await;
    peer.archive
        .trouble([Trouble::BreakAfter(1_000_000), Trouble::BreakAfter(900_000)]);
    let dir = tempdir().unwrap();

    let (result, got) = download(dir.path(), &peer, Vec::new(), quick()).await;

    result.unwrap();
    assert!(got.unwrap() == bytes);
    assert!(fs::read(dir.path().join(NAME)).unwrap() == bytes);
    let seen = peer.archive.seen();
    assert_eq!(seen.len(), 3);
    assert_eq!((seen[0].range.as_deref(), seen[0].status), (None, 200));
    for go_on in &seen[1..] {
        assert_ne!(go_on.range.as_deref(), Some("bytes=0-"));
        assert_eq!(go_on.if_range.as_deref(), Some("\"one\""));
        assert_eq!(go_on.status, 206);
    }
    // Nothing comes twice but the seams, and what was still on its way when the connection broke.
    let sent = peer.archive.sent.load(Ordering::Relaxed);
    assert!(sent < 4_000_000, "{sent} bytes were sent for 3000000");
}

#[tokio::test]
async fn a_peer_without_ranges_sends_everything_again() {
    let bytes = noise(2_000_000, 2);
    let peer = Peer::start(Archive::new(NAME, bytes.clone())).await;
    peer.archive.knows_ranges.store(false, Ordering::Relaxed);
    *peer.archive.etag.lock().unwrap() = None;
    peer.archive.trouble([Trouble::BreakAfter(1_200_000)]);
    let dir = tempdir().unwrap();

    let (result, got) = download(dir.path(), &peer, Vec::new(), quick()).await;

    result.unwrap();
    assert!(got.unwrap() == bytes);
    let seen = peer.archive.seen();
    assert_eq!(seen.len(), 2);
    assert!(seen[1].range.is_some());
    assert_eq!(seen[1].status, 200);
}

#[tokio::test]
async fn a_file_that_has_changed_is_never_mixed_with_the_old_one() {
    let peer = Peer::start(Archive::new(NAME, noise(2_000_000, 3))).await;
    // The same name and the same length.
    *peer.archive.next.lock().unwrap() = Some((noise(2_000_000, 4), "\"two\"".to_string()));
    peer.archive.trouble([Trouble::ChangeAfter(1_000_000)]);
    let dir = tempdir().unwrap();

    let (result, got) = download(dir.path(), &peer, Vec::new(), quick()).await;

    let why = format!("{:#}", result.unwrap_err());
    assert!(why.contains("its file has changed"), "{why}");
    // The reader must not take the break for the end of the archive.
    assert!(got.unwrap_err().to_string().contains("its file has changed"));
    assert!(notes(dir.path()).is_empty());
    assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 0);
}

#[tokio::test]
async fn another_peer_goes_on_only_with_the_very_same_file() {
    let bytes = noise(2_000_000, 5);
    let peer = Peer::start(Archive::new(NAME, bytes.clone())).await;
    peer.archive
        .trouble([Trouble::BreakAfter(1_000_000), Trouble::Status(404)]);
    let other_bytes = Peer::start(Archive::new(NAME, noise(2_000_000, 6))).await;
    let other_length = Peer::start(Archive::new(NAME, noise(1_999_999, 5))).await;
    let same = Peer::start(Archive::new(NAME, bytes.clone())).await;
    *same.archive.etag.lock().unwrap() = Some("\"of another machine\"".to_string());
    let dir = tempdir().unwrap();

    let offers = vec![other_bytes.offer(), other_length.offer(), same.offer()];
    let (result, got) = download(dir.path(), &peer, offers, quick()).await;

    result.unwrap();
    assert!(got.unwrap() == bytes);
    assert!(other_length.archive.seen().is_empty());
    // Compared at one place, and that was enough.
    assert_eq!(other_bytes.archive.seen().len(), 1);
    let last = same.archive.seen().pop().unwrap();
    assert_eq!(last.if_range.as_deref(), Some("\"of another machine\""));
    assert_eq!(last.status, 206);
}

#[tokio::test]
async fn a_peer_that_only_trickles_is_left_for_another_one() {
    let bytes = noise(2_000_000, 8);
    let peer = Peer::start(Archive::new(NAME, bytes.clone())).await;
    // Every connection brings something, so none of them would count as a break.
    peer.archive.trouble([Trouble::TrickleAfter(300_000); 3]);
    let same = Peer::start(Archive::new(NAME, bytes.clone())).await;
    let dir = tempdir().unwrap();
    let patience = Patience {
        window: Duration::from_millis(50),
        least: 500_000,
        ..quick()
    };

    let (result, got) = download(dir.path(), &peer, vec![same.offer()], patience).await;

    result.unwrap();
    assert!(got.unwrap() == bytes);
    assert_eq!(peer.archive.seen().len(), 3);
    assert_eq!(same.archive.seen().pop().unwrap().status, 206);
}

#[tokio::test]
async fn a_silent_connection_counts_as_broken() {
    let bytes = noise(1_000_000, 7);
    let peer = Peer::start(Archive::new(NAME, bytes.clone())).await;
    peer.archive.trouble([Trouble::SilentAfter(500_000)]);
    let dir = tempdir().unwrap();

    let (result, got) = download(dir.path(), &peer, Vec::new(), quick()).await;

    result.unwrap();
    assert!(got.unwrap() == bytes);
    assert_eq!(peer.archive.seen().len(), 2);
}

#[tokio::test]
async fn a_restart_goes_on_with_what_is_safely_on_the_disk() {
    let bytes = noise(3_000_000, 8);
    let peer = Peer::start(Archive::new(NAME, bytes.clone())).await;
    // The peer breaks off after 2 MB and is then away until the download gives up.
    peer.archive.trouble([Trouble::BreakAfter(2_000_000)]);
    peer.archive.trouble([Trouble::Status(503); 7]);
    let dir = tempdir().unwrap();
    let patience = Patience {
        progress: u64::MAX,
        ..quick()
    };

    let (result, got) = download(dir.path(), &peer, Vec::new(), patience.clone()).await;
    assert!(result.is_err() && got.is_err());
    let mut note = notes(dir.path()).pop().unwrap();
    assert!(!note.is_whole(dir.path()));
    // Small pieces are only written at the end of a connection, so nothing was noted yet.
    note.safe = 1_500_000;
    note.write(dir.path()).unwrap();

    let before = peer.archive.seen().len();
    let (result, got) = download(dir.path(), &peer, Vec::new(), patience).await;
    result.unwrap();
    assert!(got.unwrap() == bytes);
    let go_on = &peer.archive.seen()[before];
    let from = format!("bytes={}-", 1_500_000 - SEAM);
    assert_eq!((go_on.range.as_ref(), go_on.status), (Some(&from), 206));
    assert!(notes(dir.path())[0].is_whole(dir.path()));

    remove(dir.path(), NAME);
    assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 0);
}

#[tokio::test]
async fn a_quiet_download_leaves_room_on_the_line() {
    let peer = Peer::start(Archive::new(NAME, noise(3_000_000, 1))).await;
    let dir = tempdir().unwrap();
    let offer = peer.offer();
    let part = PartFile::open(dir.path(), &offer).unwrap();
    let (reporter, growth) = Growth::start();
    let download = Download {
        client: Client::new(),
        patience: quick(),
        pace: Some(10_000_000),
    };
    let begun = Instant::now();
    download.run(offer, part, &reporter, || async { Vec::new() }).await.unwrap();
    assert!(growth.is_whole());
    assert!(begun.elapsed() >= Duration::from_millis(290), "{:?}", begun.elapsed());
}

#[test]
fn a_quiet_download_does_not_make_up_for_a_slow_time() {
    let from = Instant::now();
    let at = |seconds| from + Duration::from_secs(seconds);
    let mut pace = Pace { per_second: 100, from, at: 5_000 };
    assert_eq!(pace.ahead(at(1), 5_300), Duration::from_secs(2));
    assert_eq!(pace.ahead(at(4), 5_300), Duration::ZERO);
    // Then it comes fast again.
    assert_eq!(pace.ahead(at(4), 5_900), Duration::from_secs(5));
    assert_eq!(pace.ahead(at(20), 5_950), Duration::ZERO);
    assert_eq!(pace.ahead(at(20), 6_150), Duration::from_secs(2));
}

#[tokio::test]
async fn progress_is_noted_while_the_download_runs() {
    let peer = Peer::start(Archive::new(NAME, noise(30 << 20, 9))).await;
    peer.archive.trouble([Trouble::SilentAfter(29 << 20)]);
    let dir = tempdir().unwrap();
    let offer = peer.offer();
    let part = PartFile::open(dir.path(), &offer).unwrap();
    let (reporter, growth) = Growth::start();
    let running = tokio::spawn(async move {
        let download = Download {
            client: Client::new(),
            patience: Patience {
                stall: Duration::from_secs(60),
                ..quick()
            },
            pace: None,
        };
        download
            .run(offer, part, &reporter, || async { Vec::new() })
            .await
    });
    while growth.written() < 20 << 20 {
        sleep(Duration::from_millis(5)).await;
    }
    // As if the process ended here.
    running.abort();
    assert!(running.await.unwrap_err().is_cancelled());
    assert_eq!(growth.lost().unwrap(), "nobody writes the file any more");
    let note = notes(dir.path()).pop().unwrap();
    assert!(note.safe >= 4 << 20, "only {} bytes were noted", note.safe);
}

#[tokio::test]
async fn a_file_of_somebody_else_is_never_touched() {
    let peer = Peer::start(Archive::new(NAME, noise(1000, 10))).await;
    let dir = tempdir().unwrap();
    fs::write(dir.path().join(NAME), b"not ours").unwrap();
    assert!(PartFile::open(dir.path(), &peer.offer()).is_err());
    remove(dir.path(), NAME);
    assert_eq!(fs::read(dir.path().join(NAME)).unwrap(), b"not ours");
}

fn quick_watch() -> Watch {
    Watch {
        tick: Duration::from_millis(5),
        appear: Duration::from_secs(5),
        settle: Duration::from_millis(50),
        silence: Duration::from_millis(500),
    }
}

/// Reads the archive at `path` to its end while it is being written.
fn read_given(path: PathBuf) -> JoinHandle<io::Result<Vec<u8>>> {
    tokio::spawn(async move {
        let watch = quick_watch();
        let file = open_given(&path, watch.appear, &watch).await.unwrap();
        let (reporter, growth) = Growth::start();
        let mut source = GrowingFile::new(&file, &growth).unwrap();
        tokio::spawn(follow(file, path, reporter, watch));
        spawn_blocking(move || {
            let mut got = Vec::new();
            source.read_to_end(&mut got).map(|_| got)
        })
        .await
        .unwrap()
    })
}

#[tokio::test]
async fn a_growing_file_is_read_to_its_end() {
    use std::io::Write;
    let dir = tempdir().unwrap();
    let path = dir.path().join(NAME);
    let bytes = noise(1_000_000, 11);
    // It is not even there when the reader begins.
    let reading = read_given(path.clone());
    sleep(Duration::from_millis(30)).await;
    let mut out = File::create(part_path(&path)).unwrap();
    for piece in bytes.chunks(150_000) {
        out.write_all(piece).unwrap();
        // Longer than a finished file has to rest, but it does not have its final name yet.
        sleep(Duration::from_millis(80)).await;
    }
    assert!(!reading.is_finished());
    fs::rename(part_path(&path), &path).unwrap();
    assert!(reading.await.unwrap().unwrap() == bytes);
}

#[tokio::test]
async fn a_file_that_stops_growing_is_an_error_and_not_the_end() {
    let dir = tempdir().unwrap();
    let path = dir.path().join(NAME);
    fs::write(part_path(&path), noise(100_000, 12)).unwrap();
    let why = read_given(path).await.unwrap().unwrap_err().to_string();
    assert!(why.contains("has not grown"), "{why}");
}

#[test]
fn waits_grow_up_to_a_limit() {
    let patience = Patience::default();
    let waits: Vec<f64> = [1, 2, 3, 4, 8, 9, 20]
        .map(|breaks| patience.wait(breaks).as_secs_f64())
        .to_vec();
    assert_eq!(waits, [0.5, 1.0, 2.0, 4.0, 60.0, 60.0, 60.0]);
}
