//! For the tests: whether one passes must not depend on how busy the machine is.

use std::sync::Arc;
use std::time::Duration;
use tokio::sync::{RwLock, RwLockWriteGuard};
use tokio::time::{sleep, Instant};

/// More than any machine needs. Only a test that fails waits this long.
pub const LONG: Duration = Duration::from_secs(30);

/// Waits until it is so. A pause of a fixed length would be too short on a busy machine.
pub async fn until(what: &str, mut is_so: impl FnMut() -> bool) {
    let limit = Instant::now() + LONG;
    while !is_so() {
        assert!(Instant::now() < limit, "waited in vain: {what}");
        sleep(Duration::from_millis(2)).await;
    }
}

/// Stands before an answer that has to come late. The test opens it, and not the clock.
#[derive(Clone, Default)]
pub struct Door(Arc<RwLock<()>>);

impl Door {
    /// It is closed until the returned value is dropped.
    pub async fn close(&self) -> RwLockWriteGuard<'_, ()> {
        self.0.write().await
    }

    pub async fn pass(&self) {
        drop(self.0.read().await);
    }
}
