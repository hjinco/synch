use super::{Publish, StagedWrite, run, verified};
use crate::vault::staging::{Staging, VerifiedChunk, stage_verified_chunks};
use futures_util::FutureExt;
use std::{cell::RefCell, num::NonZeroUsize, ops::Range};

const WINDOW: NonZeroUsize = NonZeroUsize::new(3).unwrap();

#[derive(Debug, PartialEq)]
enum Event {
    Append(Range<usize>),
    Finish,
    Published,
    Dropped,
}

#[derive(Clone, Copy)]
enum OnSecond {
    Continue,
    Fail,
    Wait,
}

struct Stage<'a> {
    original: &'a Vec<u8>,
    events: &'a RefCell<Vec<Event>>,
    second: OnSecond,
}

impl Staging for Stage<'_> {
    type Bytes = Vec<u8>;
    type Error = &'static str;
    type Ready = Self;

    async fn append(self, chunk: VerifiedChunk<'_, Vec<u8>>) -> Result<Self, Self::Error> {
        let (buffer, range) = chunk.into_parts();
        assert!(std::ptr::eq(buffer, self.original));
        let start = range.start;
        self.events.borrow_mut().push(Event::Append(range));
        if start > 0 {
            match self.second {
                OnSecond::Continue => {}
                OnSecond::Wait => return std::future::pending().await,
                OnSecond::Fail => return Err("write failed"),
            }
        }
        Ok(self)
    }

    async fn finish(self) -> Result<Self, Self::Error> {
        self.events.borrow_mut().push(Event::Finish);
        Ok(self)
    }
}
impl StagedWrite for Stage<'_> {
    type Error = &'static str;
    async fn publish(self, _: Publish<'_>) -> Result<bool, Self::Error> {
        self.events.borrow_mut().push(Event::Published);
        Ok(true)
    }
}
impl Drop for Stage<'_> {
    fn drop(&mut self) {
        self.events.borrow_mut().push(Event::Dropped);
    }
}

#[test]
fn stages_ordered_windows_before_publication_including_an_empty_file() {
    use Event::*;
    for (body, mut expected) in [
        (&b""[..], vec![Finish]),
        (
            b"abcdefg",
            vec![Append(0..3), Append(3..6), Append(6..7), Finish],
        ),
    ] {
        let content = verified(body);
        let events = RefCell::default();
        let stage = Stage {
            original: content.bytes(),
            events: &events,
            second: OnSecond::Continue,
        };
        let ready = run(stage_verified_chunks(stage, &content, WINDOW)).unwrap();
        assert_eq!(*events.borrow(), expected);
        assert_eq!(run(ready.publish(Publish::Create("op"))), Ok(true));
        expected.extend([Published, Dropped]);
        assert_eq!(*events.borrow(), expected);
    }
}

#[test]
fn failure_or_cancellation_drops_a_partial_stage_without_finishing() {
    use Event::*;
    let content = verified(b"abcdefg");
    for second in [OnSecond::Wait, OnSecond::Fail] {
        let events = RefCell::default();
        let stage = Stage {
            original: content.bytes(),
            events: &events,
            second,
        };
        let outcome = stage_verified_chunks(stage, &content, WINDOW).now_or_never();
        if matches!(second, OnSecond::Wait) {
            assert!(outcome.is_none());
        } else {
            assert!(matches!(outcome, Some(Err("write failed"))));
        }
        assert_eq!(*events.borrow(), [Append(0..3), Append(3..6), Dropped]);
    }
}
