//! What waits for one client of the WebSocket until it takes it: notifications, answers, and its questions until it is
//! their turn. All of it is counted in bytes, because a block weighs as much as a hundred thousand slots.

use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::Arc;
use tokio::sync::{mpsc, Notify, OwnedSemaphorePermit};

/// A client that reads never lets this much wait. Whoever does loses the socket.
const MOST_OF_ONE: usize = 64 << 20;
/// When more than this waits for all clients together, nobody may have more than `LITTLE` of it. A whole block that is
/// just being sent must fit into that.
const MOST_OF_ALL: usize = 4 << 30;
const LITTLE: usize = 16 << 20;
/// What a message takes besides its text.
const PER_MESSAGE: usize = 128;

#[derive(Debug)]
struct Waiting {
    bytes: AtomicUsize,
    of_all: Arc<AtomicUsize>,
    is_too_much: AtomicBool,
    told: Notify,
}

/// Something that waits. It counts as long as this is there.
#[derive(Debug)]
pub struct Held {
    waiting: Arc<Waiting>,
    bytes: usize,
}

impl Drop for Held {
    fn drop(&mut self) {
        self.waiting.bytes.fetch_sub(self.bytes, Ordering::Relaxed);
        self.waiting.of_all.fetch_sub(self.bytes, Ordering::Relaxed);
    }
}

#[derive(Debug)]
struct Message {
    text: String,
    held: Held,
    /// The next question of the client is not run before the answer to this one has been taken.
    place: Option<OwnedSemaphorePermit>,
    /// What it is a part of, if somebody waits until all parts have been taken.
    of: Option<Arc<()>>,
}

/// The client has gone, or it does not read.
#[derive(Debug, PartialEq, Eq)]
pub struct NotTaken;

/// The way to one client.
#[derive(Debug, Clone)]
pub struct Outbox {
    to: mpsc::UnboundedSender<Message>,
    waiting: Arc<Waiting>,
}

impl Outbox {
    /// For a new client. What waits for it also counts in `of_all`.
    pub(super) fn new(of_all: &Arc<AtomicUsize>) -> (Self, Inbox) {
        let (to, from) = mpsc::unbounded_channel();
        let waiting = Arc::new(Waiting {
            bytes: AtomicUsize::new(0),
            of_all: Arc::clone(of_all),
            is_too_much: AtomicBool::new(false),
            told: Notify::new(),
        });
        let inbox = Inbox { from, waiting: Arc::clone(&waiting), in_hand: None };
        (Self { to, waiting }, inbox)
    }

    /// A message that the client has subscribed to. Nobody waits for the client: if it does not read, its socket goes.
    pub fn try_send(&self, text: String) -> Result<(), NotTaken> {
        self.send(text, None)
    }

    /// The same for a part of something. The message keeps its copy of `of` until the client has taken it.
    pub fn send_part(&self, text: String, of: &Arc<()>) -> Result<(), NotTaken> {
        self.send(text, Some(Arc::clone(of)))
    }

    fn send(&self, text: String, of: Option<Arc<()>>) -> Result<(), NotTaken> {
        let held = self.hold(text.len(), MOST_OF_ONE).ok_or_else(|| self.give_up())?;
        self.to.send(Message { text, held, place: None, of }).map_err(|_| NotTaken)
    }

    /// The answer to a question, which keeps its place until the client has taken the answer.
    pub fn answer(&self, text: String, place: OwnedSemaphorePermit) -> Result<(), NotTaken> {
        let held = self.hold(text.len(), usize::MAX).ok_or_else(|| self.give_up())?;
        self.to.send(Message { text, held, place: Some(place), of: None }).map_err(|_| NotTaken)
    }

    /// Room for a question of so many bytes, if not too much of this client waits already.
    pub fn room_for(&self, bytes: usize) -> Option<Held> {
        self.hold(bytes, MOST_OF_ONE)
    }

    /// Comes back when the client has gone.
    pub async fn gone(&self) {
        self.to.closed().await;
    }

    /// Whatever its size, a message is taken as long as not more than `most` has waited before it.
    fn hold(&self, bytes: usize, most: usize) -> Option<Held> {
        let bytes = bytes + PER_MESSAGE;
        let before = self.waiting.bytes.fetch_add(bytes, Ordering::Relaxed);
        let of_all = self.waiting.of_all.fetch_add(bytes, Ordering::Relaxed);
        let held = Held { waiting: Arc::clone(&self.waiting), bytes };
        (before <= if of_all > MOST_OF_ALL { LITTLE } else { most }).then_some(held)
    }

    fn give_up(&self) -> NotTaken {
        self.waiting.is_too_much.store(true, Ordering::Release);
        self.waiting.told.notify_one();
        NotTaken
    }
}

/// What the socket of a client sends.
#[derive(Debug)]
pub struct Inbox {
    from: mpsc::UnboundedReceiver<Message>,
    waiting: Arc<Waiting>,
    /// The message that is being sent. It counts until the next one is asked for.
    in_hand: Option<(Held, Option<OwnedSemaphorePermit>, Option<Arc<()>>)>,
}

impl Inbox {
    pub async fn recv(&mut self) -> Option<String> {
        self.in_hand = None;
        let message = self.from.recv().await?;
        Some(self.take(message))
    }

    #[cfg(test)]
    pub fn try_recv(&mut self) -> Result<String, mpsc::error::TryRecvError> {
        self.in_hand = None;
        let message = self.from.try_recv()?;
        Ok(self.take(message))
    }

    fn take(&mut self, message: Message) -> String {
        self.in_hand = Some((message.held, message.place, message.of));
        message.text
    }

    pub fn has_too_much(&self) -> bool {
        self.waiting.is_too_much.load(Ordering::Acquire)
    }

    /// Comes back when so much waits that the client cannot be reading.
    pub async fn too_much(&self) {
        while !self.has_too_much() {
            self.waiting.told.notified().await;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;
    use tokio::sync::Semaphore;

    fn all() -> Arc<AtomicUsize> {
        Arc::default()
    }

    fn is_closed(inbox: &Inbox) -> bool {
        let runtime = tokio::runtime::Builder::new_current_thread().enable_time().build().unwrap();
        let told = runtime.block_on(async { tokio::time::timeout(Duration::from_millis(20), inbox.too_much()).await });
        assert_eq!(told.is_ok(), inbox.has_too_much());
        told.is_ok()
    }

    #[test]
    fn the_bytes_that_wait_count_and_not_the_messages() {
        let of_all = all();
        let (outbox, mut inbox) = Outbox::new(&of_all);
        // Hours of slots are not too much for a client that comes back.
        for slot in 0..50_000 {
            outbox.try_send(slot.to_string()).unwrap();
        }
        for slot in 0..50_000 {
            assert_eq!(inbox.try_recv().unwrap(), slot.to_string());
        }
        assert!(inbox.try_recv().is_err());
        assert_eq!(of_all.load(Ordering::Relaxed), 0);

        // Blocks are.
        let block = "b".repeat(8 << 20);
        let taken = (0..100).take_while(|_| outbox.try_send(block.clone()).is_ok()).count();
        assert_eq!(taken, 8);
        assert!(is_closed(&inbox));
        assert_eq!(of_all.load(Ordering::Relaxed), 8 * ((8 << 20) + PER_MESSAGE));
        drop(inbox);
        assert_eq!(of_all.load(Ordering::Relaxed), 0);
        assert_eq!(outbox.try_send(String::new()), Err(NotTaken));
        assert_eq!(of_all.load(Ordering::Relaxed), 0);
    }

    #[test]
    fn a_part_counts_until_it_has_been_taken() {
        let (outbox, mut inbox) = Outbox::new(&all());
        let whole = Arc::new(());
        outbox.send_part("one".into(), &whole).unwrap();
        outbox.send_part("two".into(), &whole).unwrap();
        for (text, waiting) in [("one", 2), ("two", 1)] {
            assert_eq!(inbox.try_recv().unwrap(), text);
            assert_eq!(Arc::strong_count(&whole), 1 + waiting);
        }
        assert!(inbox.try_recv().is_err());
        assert_eq!(Arc::strong_count(&whole), 1);
    }

    #[test]
    fn one_message_may_be_larger_than_everything_that_may_wait() {
        let (outbox, mut inbox) = Outbox::new(&all());
        for _ in 0..3 {
            outbox.try_send("b".repeat(MOST_OF_ONE + 1)).unwrap();
            assert_eq!(inbox.try_recv().unwrap().len(), MOST_OF_ONE + 1);
            assert!(inbox.try_recv().is_err());
        }
        assert!(!is_closed(&inbox));
    }

    #[test]
    fn when_too_much_waits_for_all_those_go_who_do_not_read() {
        let of_all = all();
        let (idle, idle_inbox) = Outbox::new(&of_all);
        let (reader, mut reader_inbox) = Outbox::new(&of_all);
        for _ in 0..3 {
            idle.try_send("b".repeat(LITTLE / 2)).unwrap();
        }
        of_all.fetch_add(MOST_OF_ALL, Ordering::Relaxed);
        for _ in 0..3 {
            reader.try_send("b".repeat(LITTLE / 2)).unwrap();
            reader_inbox.try_recv().unwrap();
        }
        assert_eq!(idle.try_send("one more".into()), Err(NotTaken));
        assert_eq!([&idle_inbox, &reader_inbox].map(is_closed), [true, false]);
    }

    #[tokio::test]
    async fn an_answer_keeps_the_place_of_its_question_until_it_is_taken() {
        let (outbox, mut inbox) = Outbox::new(&all());
        let places = Arc::new(Semaphore::new(1));
        let place = Arc::clone(&places).acquire_owned().await.unwrap();
        outbox.answer("first".into(), place).unwrap();
        assert_eq!(inbox.recv().await.unwrap(), "first");
        assert_eq!(places.available_permits(), 0, "the socket is still sending it");
        let next = tokio::time::timeout(Duration::from_millis(20), inbox.recv()).await;
        assert!(next.is_err());
        assert_eq!(places.available_permits(), 1);

        // Large answers wait and close nothing. Only no more questions are taken.
        for _ in 0..3 {
            let place = Arc::clone(&places).acquire_owned().await.unwrap();
            outbox.answer("a".repeat(MOST_OF_ONE / 2 + 1), place).unwrap();
            places.add_permits(1);
        }
        assert!(!inbox.has_too_much() && outbox.room_for(1).is_none());
        inbox.recv().await.unwrap();
        inbox.recv().await.unwrap();
        assert!(outbox.room_for(1).is_none());
        inbox.recv().await.unwrap();
        assert!(outbox.room_for(1).is_some());
        drop(inbox);
        outbox.gone().await;
    }
}
