//! Who gets the next place at the compiler.
//!
//! A few questions are worked on at once, the others wait in line. Nobody's questions are counted: what keeps one visitor from
//! pushing out the others is how the line moves. A visitor has one place at a time, and a free place goes to whoever had the least of the
//! compiler lately. So a script that sends a thousand programs waits behind itself and behind everybody else.
//!
//! The site asks for all of its visitors from a few addresses, so it says for whom. Anybody can make that up and be somebody new with
//! every program. But among those who had equally much the address with the fewest places is next, and one place more is there for an
//! address that has none, so no address can keep the others out.

use crate::compiler::ValidationError;
use std::collections::HashMap;
use std::net::{IpAddr, Ipv6Addr};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::Duration;
use tokio::sync::{Notify, OnceCell};
use tokio::time::Instant;

/// Questions that are worked on at the same time.
pub const PLACES: usize = 3;
/// How long somebody waits for a place. A build takes a second or two, so dozens of others can be served meanwhile.
pub const PATIENCE: Duration = Duration::from_secs(20);
/// Whoever stands behind so many from his address would not get a place in that time anyway. It keeps the memory from filling up.
const LINE_MAX: usize = 1_000;
/// A second at the compiler is forgotten after so many seconds, and everything after `MEMORY`.
const WEIGHT: u32 = 3;
const MEMORY: Duration = Duration::from_secs(300);

/// Who asks: an address, and the visitor behind it if the address is the site's.
#[derive(Clone, Copy, PartialEq, Eq, Hash)]
pub struct Visitor {
    address: IpAddr,
    behind: Option<IpAddr>,
}

impl Visitor {
    pub fn new(address: IpAddr, behind: Option<IpAddr>) -> Self {
        Self { address: network(address), behind: behind.map(network) }
    }
}

/// Whoever has one address of IPv6 has the 2^64 beside it as well.
fn network(address: IpAddr) -> IpAddr {
    match address.to_canonical() {
        IpAddr::V6(six) => IpAddr::V6(Ipv6Addr::from_bits(six.to_bits() >> 64 << 64)),
        four => four,
    }
}

struct Asker {
    id: u64,
    who: Visitor,
    call: Arc<Notify>,
    /// When he came, and as soon as he has a place when he got it.
    since: Instant,
}

#[derive(Default)]
struct Line {
    newest: u64,
    working: Vec<Asker>,
    waiting: Vec<Asker>,
    /// When it is forgotten what somebody had of the compiler.
    forgotten: HashMap<Visitor, Instant>,
}

impl Line {
    /// Whose turn it is: of those that have no place yet the one who had the least lately, then the one from the address with the fewest
    /// places, and then who has waited longest.
    fn next(&self) -> Option<usize> {
        let now = Instant::now();
        let had = |who| self.forgotten.get(who).map_or(0, |then| then.saturating_duration_since(now).as_secs());
        let places = |of: IpAddr| self.working.iter().filter(|one| one.who.address == of).count();
        let is_open = |has: usize| self.working.len() < PLACES || (self.working.len() == PLACES && has == 0);
        let waiting = self.waiting.iter().enumerate();
        waiting
            .filter(|(_, one)| self.working.iter().all(|other| other.who != one.who))
            .map(|(at, one)| (had(&one.who), places(one.who.address), at))
            .filter(|&(_, has, _)| is_open(has))
            .min()
            .map(|(.., at)| at)
    }

    fn move_up(&mut self) {
        while let Some(at) = self.next() {
            let mut one = self.waiting.remove(at);
            one.since = Instant::now();
            one.call.notify_one();
            self.working.push(one);
        }
    }

    fn leave(&mut self, id: u64) {
        let now = Instant::now();
        self.waiting.retain(|one| one.id != id);
        if let Some(at) = self.working.iter().position(|one| one.id == id) {
            let one = self.working.remove(at);
            let then = self.forgotten.get(&one.who).map_or(now, |then| now.max(*then)) + (now - one.since) * WEIGHT;
            self.forgotten.insert(one.who, then.min(now + MEMORY));
        }
        self.forgotten.retain(|_, then| *then > now);
        self.move_up();
    }
}

#[derive(Default)]
pub struct Queue(Mutex<Line>);

impl Queue {
    fn line(&self) -> MutexGuard<'_, Line> {
        self.0.lock().unwrap_or_else(PoisonError::into_inner)
    }

    async fn enter(self: &Arc<Self>, who: Visitor) -> Result<Place, ValidationError> {
        let busy = || ValidationError {
            code: "studio_busy".into(),
            message: "The compiler is busy with other programs. Try again in a few seconds.".into(),
        };
        let call = Arc::new(Notify::new());
        let place = {
            let mut line = self.line();
            if line.waiting.iter().filter(|one| one.who.address == who.address).count() >= LINE_MAX {
                return Err(busy());
            }
            line.newest += 1;
            let id = line.newest;
            line.waiting.push(Asker { id, who, call: call.clone(), since: Instant::now() });
            line.move_up();
            Place { queue: self.clone(), id }
        };
        let _ = tokio::time::timeout(PATIENCE, call.notified()).await;
        let has_it = self.line().working.iter().any(|one| one.id == place.id);
        if has_it { Ok(place) } else { Err(busy()) }
    }
}

/// A place at the compiler, or in the line for one. Whoever drops it has left, and the next one moves up.
pub struct Place {
    queue: Arc<Queue>,
    id: u64,
}

impl Drop for Place {
    fn drop(&mut self) {
        self.queue.line().leave(self.id);
    }
}

/// One question. It takes its place when there is work to do for it, and has it until it is answered.
pub struct Turn {
    queue: Arc<Queue>,
    who: Visitor,
    place: OnceCell<Place>,
}

impl Turn {
    pub fn new(queue: &Arc<Queue>, who: Visitor) -> Self {
        Self { queue: queue.clone(), who, place: OnceCell::new() }
    }

    pub async fn begin(&self) -> Result<&Place, ValidationError> {
        self.place.get_or_try_init(|| self.queue.enter(self.who)).await
    }

    #[cfg(test)]
    pub fn alone() -> Self {
        Self::new(&Arc::default(), Visitor::new(std::net::Ipv4Addr::LOCALHOST.into(), None))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::Ipv4Addr;
    use tokio::time::sleep;

    fn visitor(address: u8, behind: u16) -> Visitor {
        let [a, b] = behind.to_be_bytes();
        Visitor::new(Ipv4Addr::new(10, 0, 0, address).into(), Some(Ipv4Addr::new(192, 0, a, b).into()))
    }

    /// Sends a question that takes `work`. What comes back is how long it waited, or nothing if it was refused.
    fn ask(queue: &Arc<Queue>, who: Visitor, work: Duration) -> tokio::task::JoinHandle<Option<Duration>> {
        let turn = Turn::new(queue, who);
        tokio::spawn(async move {
            let began = Instant::now();
            turn.begin().await.ok()?;
            let waited = began.elapsed();
            sleep(work).await;
            Some(waited)
        })
    }

    const SECOND: Duration = Duration::from_secs(1);

    #[tokio::test(start_paused = true)]
    async fn a_visitor_has_one_place_at_a_time_and_the_others_do_not_wait_for_him() {
        let queue = Arc::default();
        let his: Vec<_> = (0..30).map(|_| ask(&queue, visitor(1, 1), SECOND)).collect();
        let hers = ask(&queue, visitor(1, 2), SECOND);
        assert_eq!(hers.await.unwrap(), Some(Duration::ZERO));
        let mut waited = Vec::new();
        for one in his {
            waited.push(one.await.unwrap().map(|waited| waited.as_secs()));
        }
        // Behind himself, until his patience ends.
        assert_eq!(waited, (0..30).map(|n| (n < 20).then_some(n)).collect::<Vec<_>>());
    }

    #[tokio::test(start_paused = true)]
    async fn an_address_that_makes_up_visitors_only_divides_what_it_gets() {
        let queue = Arc::default();
        for made_up in 0..900 {
            ask(&queue, visitor(1, made_up), SECOND * 7 / 2);
        }
        sleep(SECOND).await;
        // A place is there for somebody else at any time: his four go one after the other, as if the 900 were not there.
        let others: Vec<_> = (0..4).map(|n| ask(&queue, visitor(2, n), SECOND)).collect();
        let mut waited = Vec::new();
        for one in others {
            waited.push(one.await.unwrap().unwrap().as_secs());
        }
        assert_eq!(waited, [0, 1, 2, 3]);
    }

    /// A hundred visitors of the site in a minute, who all run a program of their own: checked, compiled and run in `work`. What comes
    /// back is how long each of them waited in all, or nothing if he was refused.
    async fn a_minute(queue: &Arc<Queue>, work: Duration) -> Vec<Option<Duration>> {
        let mut asked = Vec::new();
        for n in 0..100 {
            let queue = queue.clone();
            asked.push(tokio::spawn(async move {
                let mut waited = Duration::ZERO;
                for part in [16, 66, 18] {
                    waited += ask(&queue, visitor((n % 4) as u8, n), work * part / 100).await.unwrap()?;
                }
                Some(waited)
            }));
            sleep(Duration::from_millis(600)).await;
        }
        let mut all = Vec::new();
        for one in asked {
            all.push(one.await.unwrap());
        }
        all
    }

    #[tokio::test(start_paused = true)]
    async fn a_hundred_visitors_with_a_program_of_their_own_are_all_served() {
        for waited in a_minute(&Arc::default(), Duration::from_millis(1_500)).await {
            assert!(waited.expect("nobody is refused") < SECOND * 2);
        }
    }

    #[tokio::test(start_paused = true)]
    async fn two_scripts_beside_them_push_nobody_out() {
        let queue: Arc<Queue> = Arc::default();
        let script = |who: fn(u16) -> Visitor, n: u16| {
            let queue = queue.clone();
            tokio::spawn(async move {
                for k in 0.. {
                    let _ = ask(&queue, who(n * 200 + k), SECOND).await;
                }
            })
        };
        // One is a visitor of the site, the other makes up a new visitor for every program.
        let mut scripts: Vec<_> = (0..30).map(|n| script(|_| visitor(0, 60_000), n)).collect();
        scripts.extend((0..60).map(|n| script(|name| visitor(9, name), n)));
        for waited in a_minute(&queue, Duration::from_millis(1_800)).await {
            assert!(waited.is_some(), "a script has pushed out a visitor");
        }
        scripts.iter().for_each(|one| one.abort());
    }

    #[tokio::test(start_paused = true)]
    async fn whoever_had_much_goes_behind_the_others_until_it_is_forgotten() {
        let queue: Arc<Queue> = Arc::default();
        let [him, her] = [1, 2].map(|n| visitor(1, n));
        ask(&queue, him, SECOND * 3_600).await.unwrap();
        for (behind, words) in [([2, 1], "he had an hour of it"), ([1, 2], "he is before her in the line")] {
            // Three others from their address have the places, and leave one after the other.
            for n in 1..=3 {
                ask(&queue, visitor(1, 10 + n), SECOND * n.into());
            }
            let [his, hers] = [him, her].map(|who| ask(&queue, who, SECOND));
            let waited = [his.await.unwrap(), hers.await.unwrap()].map(|waited| waited.unwrap().as_secs());
            assert_eq!(waited, behind, "{words}");
            sleep(MEMORY).await;
        }
        ask(&queue, her, SECOND).await.unwrap();
        assert_eq!(queue.line().forgotten.len(), 1, "nobody is remembered for longer than that");
    }

    #[tokio::test(start_paused = true)]
    async fn whoever_goes_away_leaves_no_gap_in_the_line() {
        let queue: Arc<Queue> = Arc::default();
        let working: Vec<_> = (0..3).map(|n| ask(&queue, visitor(1, n), SECOND * 60)).collect();
        let waiting: Vec<_> = (3..6).map(|n| ask(&queue, visitor(1, n), SECOND)).collect();
        sleep(SECOND).await;
        waiting[0].abort();
        working[1].abort();
        sleep(SECOND / 2).await;
        let line = queue.line();
        assert_eq!((line.working.len(), line.waiting.len()), (3, 1));
        assert!(line.working.iter().any(|one| one.who == visitor(1, 4)), "the one behind him moved up");
    }

    #[tokio::test(start_paused = true)]
    async fn a_line_that_nobody_could_wait_for_takes_nobody_more() {
        let queue = Arc::default();
        for n in 0..(LINE_MAX + PLACES) as u16 {
            ask(&queue, visitor(1, n), SECOND * 60);
        }
        sleep(SECOND).await;
        let refused = ask(&queue, visitor(1, 9_999), SECOND);
        sleep(SECOND).await;
        assert!(refused.is_finished() && refused.await.unwrap().is_none(), "he hears it at once");
        assert_eq!(ask(&queue, visitor(2, 1), SECOND).await.unwrap(), Some(Duration::ZERO));
    }

    #[test]
    fn a_network_of_ipv6_is_one_address() {
        let at = |text: &str| Visitor::new(text.parse().unwrap(), None);
        assert!(at("2001:db8:1:2::1") == at("2001:db8:1:2:ffff::9"));
        assert!(at("2001:db8:1:2::1") != at("2001:db8:1:3::1"));
        assert!(at("::ffff:10.0.0.1") == at("10.0.0.1"));
        assert!(at("10.0.0.1") != at("10.0.0.2"));
    }
}
