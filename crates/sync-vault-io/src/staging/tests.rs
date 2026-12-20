use super::*;
use crate::test_support::{encrypted::verified, run};
use futures_util::FutureExt;
use std::cell::RefCell;

const WINDOW: NonZeroUsize = NonZeroUsize::new(3).unwrap();

#[derive(Debug, PartialEq)]
enum Event {
    Append(Range<usize>),
    Finish,
    Published,
    Dropped,
}

#[derive(Clone, Copy)]
enum Interrupt {
    Fail,
    Wait,
}

struct Stage<'a> {
    original: &'a Vec<u8>,
    events: &'a RefCell<Vec<Event>>,
    interrupt: Option<(&'a Event, Interrupt)>,
}

impl Stage<'_> {
    async fn record(self, event: Event) -> Result<Self, &'static str> {
        let action = self.interrupt.filter(|(at, _)| **at == event);
        self.events.borrow_mut().push(event);
        match action {
            Some((_, Interrupt::Wait)) => std::future::pending().await,
            Some((_, Interrupt::Fail)) => Err("write failed"),
            None => Ok(self),
        }
    }
}

impl Staging for Stage<'_> {
    type Bytes = Vec<u8>;
    type Error = &'static str;
    type Ready = Self;

    async fn append(self, chunk: VerifiedChunk<'_, Vec<u8>>) -> Result<Self, Self::Error> {
        let (buffer, range) = chunk.into_parts();
        assert!(std::ptr::eq(buffer, self.original));
        self.record(Event::Append(range)).await
    }

    async fn finish(self) -> Result<Self, Self::Error> {
        self.record(Event::Finish).await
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
        (b"ab", vec![Append(0..2), Finish]),
        (b"abcdef", vec![Append(0..3), Append(3..6), Finish]),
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
            interrupt: None,
        };
        let ready = run(stage_verified_chunks(stage, &content, WINDOW)).unwrap();
        assert_eq!(*events.borrow(), expected);
        assert_eq!(run(ready.publish(Publish::Create("op"))), Ok(true));
        expected.extend([Published, Dropped]);
        assert_eq!(*events.borrow(), expected);
    }
}

#[test]
fn failure_or_cancellation_during_append_or_finish_discards_the_stage() {
    use Event::*;
    let content = verified(b"abcdefg");
    for (at, expected) in [
        (Append(3..6), vec![Append(0..3), Append(3..6), Dropped]),
        (
            Finish,
            vec![Append(0..3), Append(3..6), Append(6..7), Finish, Dropped],
        ),
    ] {
        for interrupt in [Interrupt::Wait, Interrupt::Fail] {
            let events = RefCell::default();
            let stage = Stage {
                original: content.bytes(),
                events: &events,
                interrupt: Some((&at, interrupt)),
            };
            let outcome = stage_verified_chunks(stage, &content, WINDOW).now_or_never();
            match interrupt {
                Interrupt::Wait => assert!(outcome.is_none()),
                Interrupt::Fail => assert!(matches!(outcome, Some(Err("write failed")))),
            }
            assert_eq!(*events.borrow(), expected);
        }
    }
}
