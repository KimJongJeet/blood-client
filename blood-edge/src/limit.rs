//! How much one client may ask of this edge. Everybody has a bucket of questions that fills up again every second.
//! A batch counts as all the questions in it, a frame on a WebSocket as one, and a big answer as several.

use crate::config::EdgeConfig;
use crate::rpc::splice_jsonrpc_error;
use crate::state::EdgeState;
use axum::body::{to_bytes, Body, Bytes, HttpBody};
use axum::extract::{ConnectInfo, Request, State};
use axum::http::{header, HeaderMap, Method, StatusCode};
use axum::middleware::Next;
use axum::response::{IntoResponse, Response};
use dashmap::DashMap;
use serde_json::value::RawValue;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
use std::sync::Arc;
use std::time::Instant;

const MAX_BODY_BYTES: usize = 2 * 1024 * 1024;
/// This much of an answer costs as much as one question.
const BYTES_PER_QUESTION: f64 = 32.0 * 1024.0;
const MAX_CLIENTS: usize = 16_384;
pub const ERR_TOO_MANY: i64 = -32005;
pub const TOO_MANY: &str = "Too many requests";

/// Whom a request is from. The middleware puts it on every request that has to be counted.
#[derive(Clone, Copy, Debug)]
pub struct Client(pub IpAddr);

struct Bucket {
    left: f64,
    at: Instant,
    sockets: usize,
}

pub struct ClientLimiter {
    per_second: f64,
    burst: f64,
    max_sockets: usize,
    clients: DashMap<IpAddr, Bucket>,
}

impl ClientLimiter {
    pub fn new(config: &EdgeConfig) -> Self {
        Self {
            per_second: config.client_rps as f64,
            burst: config.client_burst.max(1) as f64,
            max_sockets: config.client_sockets,
            clients: DashMap::new(),
        }
    }

    fn off(&self) -> bool {
        self.per_second == 0.0
    }

    fn with<T>(&self, ip: IpAddr, now: Instant, then: impl FnOnce(&mut Bucket) -> T) -> T {
        if self.clients.len() >= MAX_CLIENTS && !self.clients.contains_key(&ip) {
            let full = |b: &Bucket| b.left + now.duration_since(b.at).as_secs_f64() * self.per_second >= self.burst;
            self.clients.retain(|_, b| b.sockets > 0 || !full(b));
            if self.clients.len() >= MAX_CLIENTS {
                self.clients.retain(|_, b| b.sockets > 0);
            }
        }
        let mut bucket = self.clients.entry(ip).or_insert(Bucket { left: self.burst, at: now, sockets: 0 });
        let since = now.duration_since(bucket.at).as_secs_f64();
        bucket.left = (bucket.left + since * self.per_second).min(self.burst);
        bucket.at = now;
        then(&mut bucket)
    }

    /// Whether these questions may be asked now. A batch bigger than the whole bucket needs a full one, and is owed for.
    pub fn take(&self, ip: IpAddr, questions: usize, now: Instant) -> bool {
        let cost = questions.max(1) as f64;
        self.off()
            || self.with(ip, now, |b| {
                let may = b.left >= cost.min(self.burst);
                if may {
                    b.left -= cost;
                }
                may
            })
    }

    /// Counts an answer that went out. False if the client owes so much that its socket has to go.
    pub fn sent(&self, ip: IpAddr, bytes: usize, now: Instant) -> bool {
        self.off()
            || self.with(ip, now, |b| {
                b.left -= bytes as f64 / BYTES_PER_QUESTION;
                b.left > -self.burst
            })
    }

    /// A place for one more WebSocket, given back when it is dropped. None if the client has too many.
    pub fn open(self: &Arc<Self>, ip: IpAddr) -> Option<SocketPlace> {
        let may = self.with(ip, Instant::now(), |b| {
            let may = self.off() || b.sockets < self.max_sockets;
            b.sockets += may as usize;
            may
        });
        may.then(|| SocketPlace(Arc::clone(self), ip))
    }
}

pub struct SocketPlace(Arc<ClientLimiter>, IpAddr);

impl Drop for SocketPlace {
    fn drop(&mut self) {
        if let Some(mut bucket) = self.0.clients.get_mut(&self.1) {
            bucket.sockets = bucket.sockets.saturating_sub(1);
        }
    }
}

/// How many questions a body asks: a batch as many as it has, anything else one.
pub fn questions(body: &[u8]) -> usize {
    if body.iter().find(|b| !b.is_ascii_whitespace()) != Some(&b'[') {
        return 1;
    }
    serde_json::from_slice::<Vec<&RawValue>>(body).map_or(1, |all| all.len().max(1))
}

/// A home has a whole /64 of IPv6 addresses, so that counts as one client.
fn whole(ip: IpAddr) -> IpAddr {
    match ip.to_canonical() {
        IpAddr::V6(v6) => IpAddr::V6(Ipv6Addr::from(u128::from(v6) & !(u64::MAX as u128))),
        v4 => v4,
    }
}

/// Only our own proxy on this machine may say for whom it asks, and only its own word counts, the last one.
/// None is somebody on this machine, who is not counted.
fn client_ip(peer: Option<IpAddr>, headers: &HeaderMap) -> Option<IpAddr> {
    if let Some(peer) = peer.map(|p| p.to_canonical()).filter(|p| !p.is_loopback()) {
        return Some(whole(peer));
    }
    let told = headers.get_all("x-forwarded-for").iter().next_back()?;
    let last = told.to_str().ok().and_then(|v| v.rsplit(',').next()).and_then(|v| v.trim().parse().ok());
    Some(last.map_or(IpAddr::V4(Ipv4Addr::UNSPECIFIED), whole))
}

pub fn too_many() -> Response {
    let body = splice_jsonrpc_error("null", ERR_TOO_MANY, TOO_MANY);
    let headers = [(header::CONTENT_TYPE, "application/json"), (header::RETRY_AFTER, "1"), (header::CACHE_CONTROL, "no-store")];
    (StatusCode::TOO_MANY_REQUESTS, headers, body).into_response()
}

pub async fn limit_clients(State(state): State<Arc<EdgeState>>, req: Request, next: Next) -> Response {
    let peer = req.extensions().get::<ConnectInfo<SocketAddr>>().map(|c| c.0.ip());
    let Some(ip) = client_ip(peer, req.headers()).filter(|_| req.method() != Method::OPTIONS) else {
        return next.run(req).await;
    };
    let (mut parts, body) = req.into_parts();
    let Ok(body): Result<Bytes, _> = to_bytes(body, MAX_BODY_BYTES).await else {
        return StatusCode::PAYLOAD_TOO_LARGE.into_response();
    };
    if !state.clients.take(ip, questions(&body), Instant::now()) {
        return too_many();
    }
    parts.extensions.insert(Client(ip));
    let res = next.run(Request::from_parts(parts, Body::from(body))).await;
    state.clients.sent(ip, res.body().size_hint().lower() as usize, Instant::now());
    res
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    const A: IpAddr = IpAddr::V4(Ipv4Addr::new(203, 0, 113, 1));
    const B: IpAddr = IpAddr::V4(Ipv4Addr::new(203, 0, 113, 2));

    fn limiter(client_rps: u64, client_burst: u64, client_sockets: usize) -> Arc<ClientLimiter> {
        Arc::new(ClientLimiter::new(&EdgeConfig { client_rps, client_burst, client_sockets, ..EdgeConfig::default() }))
    }

    #[test]
    fn a_bucket_runs_out_for_one_client_only_and_fills_up_again() {
        let (l, t) = (limiter(10, 20, 1), Instant::now());
        assert_eq!((0..30).filter(|_| l.take(A, 1, t)).count(), 20);
        assert!(l.take(B, 1, t));
        assert_eq!((0..30).filter(|_| l.take(A, 1, t + Duration::from_millis(500))).count(), 5);
        assert_eq!((0..30).filter(|_| l.take(A, 1, t + Duration::from_secs(60))).count(), 20);
    }

    #[test]
    fn a_batch_counts_as_all_its_questions_and_a_huge_one_is_owed_for() {
        let (l, t) = (limiter(10, 20, 1), Instant::now());
        assert!(l.take(A, 15, t));
        assert!(!l.take(A, 6, t));
        assert!(l.take(B, 40, t), "a full bucket lets it through");
        assert!(!l.take(B, 1, t + Duration::from_secs(2)));
        assert!(l.take(B, 1, t + Duration::from_millis(2_200)));
        assert_eq!(questions(br#" [{"id":1},{"id":2},{"id":3}]"#), 3);
        for one in [&br#"{"method":"[,,]"}"#[..], b"[]", b"[broken", b""] {
            assert_eq!(questions(one), 1);
        }
    }

    #[test]
    fn big_answers_are_paid_for_and_whoever_owes_too_much_has_to_go() {
        let (l, t) = (limiter(10, 20, 1), Instant::now());
        assert!(l.sent(A, 30 * 32 * 1024, t));
        assert!(!l.take(A, 1, t));
        assert!(!l.sent(A, 10 * 32 * 1024, t));
    }

    #[test]
    fn a_socket_gives_its_place_back() {
        let l = limiter(10, 20, 2);
        let (one, _two) = (l.open(A).expect("first"), l.open(A).expect("second"));
        assert!(l.open(A).is_none());
        assert!(l.open(B).is_some());
        drop(one);
        assert!(l.open(A).is_some());
    }

    #[test]
    fn nothing_is_counted_when_it_is_off() {
        let (l, t) = (limiter(0, 1, 0), Instant::now());
        assert!((0..1_000).all(|_| l.take(A, 100, t) && l.sent(A, 1 << 30, t)));
        assert!(l.open(A).is_some());
    }

    #[test]
    fn a_client_cannot_say_that_it_is_somebody_else() {
        let mut told = HeaderMap::new();
        told.append("x-forwarded-for", "198.51.100.9, 203.0.113.1".parse().unwrap());
        let local = Some(IpAddr::V4(Ipv4Addr::LOCALHOST));
        assert_eq!(client_ip(local, &told), Some(A), "the proxy's own word is the last");
        assert_eq!(client_ip(Some(B), &told), Some(B), "not our proxy");
        assert_eq!(client_ip(local, &HeaderMap::new()), None);
        let home = |s: &str| whole(s.parse().unwrap());
        assert_eq!(home("2001:db8:1:2:3::4"), home("2001:db8:1:2:ffff::1"));
        assert_ne!(home("2001:db8:1:2::1"), home("2001:db8:1:3::1"));
        assert_eq!(home("::ffff:203.0.113.1"), A);
    }
}
