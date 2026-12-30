//! What the streams of one address may cost together.
//!
//! One address can have 200 streams, and each of them a thousand filters that every transaction goes through. Nobody else
//! shall have to wait for that.

use parking_lot::Mutex;
use std::collections::HashMap;
use std::net::IpAddr;
use std::time::{Duration, Instant};

/// So long the streams of one address may work at once. After that they may take half of a thread.
const MOST: Duration = Duration::from_secs(4);
/// While it is fewer addresses, nobody looks which of them owe nothing any more.
const FEW: usize = 1_000;

pub(super) struct Budget {
    most: Duration,
    debts: Mutex<Debts>,
}

struct Debts {
    /// What an address owed, and when that was.
    of: HashMap<Option<IpAddr>, (Duration, Instant)>,
    /// From so many addresses on it is time to look.
    many: usize,
}

impl Default for Budget {
    fn default() -> Self {
        Self::new(MOST)
    }
}

impl Budget {
    pub(super) fn new(most: Duration) -> Self {
        Self { most, debts: Mutex::new(Debts { of: HashMap::new(), many: FEW }) }
    }

    /// Counts what has been worked for an address until `now`. False if that is too much.
    pub(super) fn count(&self, address: Option<IpAddr>, worked: Duration, now: Instant) -> bool {
        // Half of the time that goes by is paid back.
        let left = |(owed, at): (Duration, Instant)| owed.saturating_sub(now.saturating_duration_since(at) / 2);
        let mut debts = self.debts.lock();
        if debts.of.len() >= debts.many {
            debts.of.retain(|_, debt| !left(*debt).is_zero());
            debts.many = FEW.max(2 * debts.of.len());
        }
        let debt = debts.of.entry(address).or_insert((Duration::ZERO, now));
        *debt = (left(*debt) + worked, now);
        debt.0 <= self.most
    }
}

/// How long this thread has worked by now. What it has waited for others does not count.
#[cfg(target_os = "linux")]
pub(super) fn thread_time() -> Duration {
    let mut time = libc::timespec { tv_sec: 0, tv_nsec: 0 };
    // SAFETY: the call only writes to `time`.
    unsafe { libc::clock_gettime(libc::CLOCK_THREAD_CPUTIME_ID, &mut time) };
    Duration::new(time.tv_sec as u64, time.tv_nsec as u32)
}

#[cfg(not(target_os = "linux"))]
pub(super) fn thread_time() -> Duration {
    static START: std::sync::OnceLock<Instant> = std::sync::OnceLock::new();
    START.get_or_init(Instant::now).elapsed()
}

#[cfg(test)]
mod tests {
    use super::*;

    const SECOND: Duration = Duration::from_secs(1);

    fn address(n: u32) -> Option<IpAddr> {
        Some(IpAddr::V4(n.into()))
    }

    #[test]
    fn an_address_may_work_for_a_while_and_then_half_of_the_time() {
        let (budget, start) = (Budget::default(), Instant::now());
        assert!(budget.count(address(1), 4 * SECOND, start));
        assert!(!budget.count(address(1), Duration::from_millis(1), start));
        // Another one has nothing to do with that.
        assert!(budget.count(address(2), 4 * SECOND, start) && budget.count(None, SECOND, start));
        // Whoever comes back later still owes something.
        assert!(!budget.count(address(1), 2 * SECOND, start + 2 * SECOND));
        for n in 0..100 {
            assert!(budget.count(address(1), SECOND / 2, start + (20 + n) * SECOND), "{n}");
        }
        let busy = |n: u32| budget.count(address(2), SECOND, start + (20 + n) * SECOND);
        assert_eq!((0..100).position(|n| !busy(n)), Some(7));
    }

    #[test]
    fn addresses_that_owe_nothing_are_forgotten() {
        let (budget, start) = (Budget::default(), Instant::now());
        for n in 0..FEW as u32 {
            budget.count(address(n), if n < 10 { 2 * SECOND } else { SECOND / 2 }, start);
        }
        budget.count(None, SECOND, start + 2 * SECOND);
        assert_eq!(budget.debts.lock().of.len(), 11);
    }
}
