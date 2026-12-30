//! A peer for tests: it hands out one archive over HTTP and misbehaves on demand.

use super::fetch::Offer;
use axum::body::Body;
use axum::extract::State;
use axum::http::{header, HeaderMap, HeaderValue, Method, StatusCode, Uri};
use axum::response::Response;
use axum::Router;
use bytes::Bytes;
use futures_util::stream::{self, StreamExt};
use std::collections::{HashMap, VecDeque};
use std::io;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use tokio::net::TcpListener;
use tokio::task::JoinHandle;

#[derive(Debug, Clone, Copy)]
pub(super) enum Trouble {
    /// The connection breaks after so many bytes.
    BreakAfter(u64),
    /// The same, and from then on the peer has [`Archive::next`] under the same name.
    ChangeAfter(u64),
    /// After so many bytes nothing more comes, but the connection stays.
    SilentAfter(u64),
    /// After so many bytes only one comes now and then.
    TrickleAfter(u64),
    /// This answer instead of the file.
    Status(u16),
}

/// A `GET` for the archive, as the peer saw it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct Seen {
    pub range: Option<String>,
    pub if_range: Option<String>,
    pub status: u16,
}

pub(super) struct Archive {
    pub name: Mutex<String>,
    pub bytes: Mutex<Arc<Vec<u8>>>,
    pub etag: Mutex<Option<String>>,
    /// Bytes and etag for [`Trouble::ChangeAfter`].
    pub next: Mutex<Option<(Vec<u8>, String)>>,
    pub knows_ranges: AtomicBool,
    /// What goes wrong with the next requests, in this order. After that all is well.
    pub troubles: Mutex<VecDeque<Trouble>>,
    pub seen: Mutex<Vec<Seen>>,
    /// Bytes of the archive that were handed to the connections.
    pub sent: AtomicU64,
    /// Every request, `HEAD` too.
    pub requests: AtomicU64,
    /// `/snapshot.tar.*` points here instead of to the name of the archive.
    pub points_to: Mutex<Option<String>>,
    /// `/incremental-snapshot.tar.bz2` points to this name.
    newest_layer: Mutex<Option<String>>,
    /// More files. With them all goes well, and nothing is written down.
    others: Mutex<HashMap<String, Bytes>>,
}

impl Archive {
    pub fn new(name: &str, bytes: Vec<u8>) -> Arc<Self> {
        Arc::new(Self {
            name: Mutex::new(name.to_string()),
            bytes: Mutex::new(Arc::new(bytes)),
            etag: Mutex::new(Some("\"one\"".to_string())),
            next: Mutex::default(),
            knows_ranges: AtomicBool::new(true),
            troubles: Mutex::default(),
            seen: Mutex::default(),
            sent: AtomicU64::new(0),
            requests: AtomicU64::new(0),
            points_to: Mutex::default(),
            newest_layer: Mutex::default(),
            others: Mutex::default(),
        })
    }

    pub fn has_file(&self, name: &str, bytes: &[u8]) {
        let bytes = Bytes::copy_from_slice(bytes);
        self.others.lock().unwrap().insert(name.to_string(), bytes);
    }

    pub fn has_layer(&self, name: &str, bytes: &[u8]) {
        self.has_file(name, bytes);
        *self.newest_layer.lock().unwrap() = Some(name.to_string());
    }

    pub fn trouble(&self, troubles: impl IntoIterator<Item = Trouble>) {
        self.troubles.lock().unwrap().extend(troubles);
    }

    pub fn seen(&self) -> Vec<Seen> {
        self.seen.lock().unwrap().clone()
    }
}

pub(super) struct Peer {
    /// `127.0.0.1:12345`
    pub addr: String,
    pub archive: Arc<Archive>,
    server: JoinHandle<()>,
}

impl Drop for Peer {
    fn drop(&mut self) {
        self.server.abort();
    }
}

impl Peer {
    pub async fn start(archive: Arc<Archive>) -> Self {
        Self::start_on("127.0.0.1", archive).await
    }

    pub async fn start_on(host: &str, archive: Arc<Archive>) -> Self {
        let listener = TcpListener::bind((host, 0)).await.unwrap();
        let addr = listener.local_addr().unwrap().to_string();
        let app = Router::new()
            .fallback(answer)
            .with_state(Arc::clone(&archive));
        let server = tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });
        Self {
            addr,
            archive,
            server,
        }
    }

    /// What `HEAD` tells about the archive right now.
    pub fn offer(&self) -> Offer {
        let name = self.archive.name.lock().unwrap().clone();
        Offer {
            peer: self.addr.clone(),
            url: format!("http://{}/{name}", self.addr),
            name,
            total: self.archive.bytes.lock().unwrap().len() as u64,
            etag: self.archive.etag.lock().unwrap().clone(),
        }
    }
}

fn plain(status: StatusCode) -> Response {
    let mut answer = Response::new(Body::empty());
    *answer.status_mut() = status;
    answer
}

async fn answer(
    State(archive): State<Arc<Archive>>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
) -> Response {
    archive.requests.fetch_add(1, Ordering::Relaxed);
    let name = archive.name.lock().unwrap().clone();
    let points_to = match uri.path() {
        "/snapshot.tar.zst" | "/snapshot.tar.bz2" => {
            let to = archive.points_to.lock().unwrap().clone();
            Some(to.unwrap_or_else(|| format!("/{name}")))
        }
        "/incremental-snapshot.tar.bz2" => {
            let to = archive.newest_layer.lock().unwrap().clone();
            to.map(|name| format!("/{name}"))
        }
        _ => None,
    };
    if let Some(to) = points_to {
        let mut answer = plain(StatusCode::FOUND);
        answer
            .headers_mut()
            .insert(header::LOCATION, HeaderValue::from_str(&to).unwrap());
        return answer;
    }
    if uri.path() != format!("/{name}") {
        let other = archive.others.lock().unwrap().get(&uri.path()[1..]).cloned();
        let Some(bytes) = other else {
            return plain(StatusCode::NOT_FOUND);
        };
        let length = bytes.len().into();
        let is_head = method == Method::HEAD;
        let mut answer = Response::new(if is_head { Body::empty() } else { Body::from(bytes) });
        answer.headers_mut().insert(header::CONTENT_LENGTH, length);
        return answer;
    }

    let bytes = Arc::clone(&archive.bytes.lock().unwrap());
    let etag = archive.etag.lock().unwrap().clone();
    let total = bytes.len() as u64;
    if method == Method::HEAD {
        let mut answer = plain(StatusCode::OK);
        let headers = answer.headers_mut();
        headers.insert(header::CONTENT_LENGTH, total.into());
        if let Some(etag) = &etag {
            headers.insert(header::ETAG, HeaderValue::from_str(etag).unwrap());
        }
        return answer;
    }

    let text = |name: header::HeaderName| {
        headers
            .get(name)
            .and_then(|v| v.to_str().ok())
            .map(str::to_string)
    };
    let (range, if_range) = (text(header::RANGE), text(header::IF_RANGE));
    let trouble = archive.troubles.lock().unwrap().pop_front();
    if let Some(Trouble::ChangeAfter(_)) = trouble {
        let (bytes, etag) = archive.next.lock().unwrap().take().unwrap();
        *archive.bytes.lock().unwrap() = Arc::new(bytes);
        *archive.etag.lock().unwrap() = Some(etag);
    }
    let see = |status: StatusCode| {
        archive.seen.lock().unwrap().push(Seen {
            range: range.clone(),
            if_range: if_range.clone(),
            status: status.as_u16(),
        });
    };
    if let Some(Trouble::Status(status)) = trouble {
        let status = StatusCode::from_u16(status).unwrap();
        see(status);
        return plain(status);
    }

    // RFC 9110: a range counts if the condition holds, otherwise the whole file is sent.
    let wanted = range
        .as_deref()
        .filter(|_| archive.knows_ranges.load(Ordering::Relaxed))
        .filter(|_| if_range.is_none() || if_range == etag)
        .and_then(|range| range.strip_prefix("bytes="))
        .and_then(|range| range.split_once('-'))
        .map(|(from, to)| {
            let to = to.parse::<u64>().map_or(total, |last| (last + 1).min(total));
            (from.parse::<u64>().unwrap(), to)
        });
    let (from, to) = wanted.unwrap_or((0, total));
    let status = match wanted {
        Some(_) if from >= total => StatusCode::RANGE_NOT_SATISFIABLE,
        Some(_) => StatusCode::PARTIAL_CONTENT,
        None => StatusCode::OK,
    };
    see(status);
    if status == StatusCode::RANGE_NOT_SATISFIABLE {
        return plain(status);
    }

    let (sends, then_silent) = match trouble {
        Some(Trouble::BreakAfter(n) | Trouble::ChangeAfter(n)) => (n.min(to - from), false),
        Some(Trouble::SilentAfter(n) | Trouble::TrickleAfter(n)) => (n.min(to - from), true),
        _ => (to - from, false),
    };
    let breaks = sends < to - from;
    let rest = Bytes::copy_from_slice(&bytes[(from + sends) as usize..to as usize]);
    let pieces = (from..from + sends).step_by(16 << 10).map({
        let archive = Arc::clone(&archive);
        move |at| {
            let end = (at + (16 << 10)).min(from + sends);
            archive.sent.fetch_add(end - at, Ordering::Relaxed);
            Ok(Bytes::copy_from_slice(&bytes[at as usize..end as usize]))
        }
    });
    let body = if let Some(Trouble::TrickleAfter(_)) = trouble {
        let drops = stream::iter(0..rest.len()).then(move |i| {
            let drop = rest.slice(i..=i);
            async move {
                tokio::time::sleep(std::time::Duration::from_millis(5)).await;
                io::Result::Ok(drop)
            }
        });
        Body::from_stream(stream::iter(pieces).chain(drops))
    } else if then_silent {
        Body::from_stream(stream::iter(pieces).chain(stream::pending::<io::Result<Bytes>>()))
    } else {
        let end = breaks.then(|| Err(io::Error::other("the connection breaks")));
        Body::from_stream(stream::iter(pieces.chain(end)))
    };
    let mut answer = Response::new(body);
    *answer.status_mut() = status;
    let headers = answer.headers_mut();
    headers.insert(header::CONTENT_LENGTH, (to - from).into());
    if let Some(etag) = &etag {
        headers.insert(header::ETAG, HeaderValue::from_str(etag).unwrap());
    }
    if status == StatusCode::PARTIAL_CONTENT {
        let value = format!("bytes {from}-{}/{total}", to - 1);
        headers.insert(header::CONTENT_RANGE, HeaderValue::from_str(&value).unwrap());
    }
    answer
}
