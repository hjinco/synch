//! A single reader pulls complete binary frames. The producer never waits
//! for acknowledgements and wakes the reader only on a new deadline or batch.
use super::{CHUNK_BYTES, Checkpoint, Manifest, Step, checkpoint, write};
use crate::{Event, MAX_RECORDS, Record, State, VERSION};
use std::{
    cell::RefCell,
    collections::VecDeque,
    future::poll_fn,
    rc::Rc,
    task::{Poll, Waker},
};

const HEADER_SPACE: usize = 256;
const QUEUE_LIMIT: usize = 12;

// Do not schedule a periodic timer. Arm a single deadline on Dirty, disarm
// on Ready or Closed. A new partial chunk will request its own deadline.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Signal {
    Closed,
    Dirty,
    Ready,
}

#[derive(Clone)]
pub struct Stream(Rc<RefCell<Queue>>);
pub(crate) struct Producer(Stream);

struct Queue {
    frame: Checkpoint,
    state: State,
    body: Vec<u8>,
    ready: VecDeque<Vec<u8>>,
    dropped: bool,
    armed: bool,
    waiter: Option<Waker>,
}

impl Producer {
    pub(crate) fn open(manifest: Manifest, state: State, before: u64) -> (Self, Stream) {
        let stream = Stream(Rc::new(RefCell::new(Queue {
            frame: Checkpoint {
                manifest,
                initial: state,
                before,
                end: before,
                closed: false,
            },
            state,
            body: Vec::with_capacity(CHUNK_BYTES),
            ready: VecDeque::new(),
            dropped: false,
            armed: false,
            waiter: None,
        })));
        (Self(stream.clone()), stream)
    }

    pub(crate) fn append(&self, record: Record) {
        self.0.update(|q| q.push(record));
    }

    pub(crate) fn seal(&self) {
        self.0.seal();
    }
}

impl Drop for Producer {
    fn drop(&mut self) {
        self.0.update(|q| q.seal(true));
    }
}

impl Queue {
    fn push(&mut self, record: Record) {
        let Record { seq, event, after } = record;
        let step = Step {
            event,
            control: (after.control != self.state.control).then_some(after.control),
            store_epoch: (after.store_epoch != self.state.store_epoch).then_some(after.store_epoch),
        };
        // The envelope contains only fixed-size enums and scalar values.
        // If a future record cannot fit, skip it and restart independently.
        let mut scratch = [0u8; 1024];
        let bytes = postcard::to_slice(&step, &mut scratch);
        if checkpoint(self.state).is_err() || checkpoint(after).is_err() || bytes.is_err() {
            self.seal(false);
            self.dropped = true;
            self.frame.initial = after;
            self.frame.before = seq;
            self.frame.end = seq;
            self.state = after;
            return;
        }
        let Ok(bytes) = bytes else { return };
        if self.body.len() + bytes.len() + HEADER_SPACE > CHUNK_BYTES {
            self.seal(false);
        }
        self.body.extend_from_slice(bytes);
        self.frame.end = seq;
        self.state = after;
        if self.frame.end - self.frame.before == MAX_RECORDS as u64
            || matches!(event, Event::Failed { .. })
        {
            self.seal(false);
        }
    }

    fn seal(&mut self, closed: bool) {
        if self.frame.closed || self.body.is_empty() && !closed {
            return;
        }
        self.frame.closed = closed;
        self.armed = false;
        let mut bytes = Vec::with_capacity(self.body.len() + HEADER_SPACE);
        bytes.extend_from_slice(&VERSION.to_le_bytes());
        if checkpoint(self.frame.initial).is_ok()
            && write(&mut bytes, &self.frame).is_ok()
            && bytes.len() <= HEADER_SPACE
        {
            bytes.extend_from_slice(&self.body);
            if self.ready.len() == QUEUE_LIMIT {
                self.ready.pop_front();
                self.dropped = true;
            }
            self.ready.push_back(bytes);
        } else {
            self.dropped = true;
        }
        self.frame.initial = self.state;
        self.frame.before = self.frame.end;
        self.body.clear();
    }

    fn next(&self) -> Option<Signal> {
        if !self.ready.is_empty() {
            Some(Signal::Ready)
        } else if self.frame.closed {
            Some(Signal::Closed)
        } else if !self.armed && !self.body.is_empty() {
            Some(Signal::Dirty)
        } else {
            None
        }
    }
}

impl Stream {
    fn update(&self, work: impl FnOnce(&mut Queue)) {
        let wake = {
            let mut q = self.0.borrow_mut();
            work(&mut q);
            if q.next().is_some() {
                q.waiter.take()
            } else {
                None
            }
        };
        if let Some(waker) = wake {
            waker.wake();
        }
    }

    pub async fn signal(&self) -> Signal {
        poll_fn(|cx| {
            let mut q = self.0.borrow_mut();
            if let Some(next) = q.next() {
                if next == Signal::Dirty {
                    q.armed = true;
                }
                Poll::Ready(next)
            } else {
                q.waiter = Some(cx.waker().clone());
                Poll::Pending
            }
        })
        .await
    }

    pub fn seal(&self) {
        self.update(|q| q.seal(false));
    }
    pub fn take(&self) -> Option<Vec<u8>> {
        self.0.borrow_mut().ready.pop_front()
    }
    pub fn dropped(&self) -> bool {
        self.0.borrow().dropped
    }
}
