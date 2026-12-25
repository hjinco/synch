use super::*;

const ONE: Capacity = Capacity {
    preparation: Some(1),
    committing: 0,
};

#[test]
fn a_window_without_capacity_cannot_report_queued_work_as_done() {
    let empty = Capacity {
        preparation: Some(0),
        committing: 0,
    };
    for saves in [true, false] {
        let mut w = Window::new(1, saves);
        assert_eq!(w.next(empty, true), Next::NoCapacity);
        assert_eq!(w.next(ONE, true), Next::Offer(Slot::Regular));
        let first = w.reserve(EntryId(1), false, Vec::new()).unwrap();
        assert_eq!(w.next(empty, true), Next::Poll);
        assert!(w.complete(first));
        w.request_flush();
        assert_eq!(w.next(empty, true), Next::Flush);
        w.flushed();
        assert_eq!(w.next(empty, true), Next::NoCapacity);
        w.stop();
        assert_eq!(w.next(empty, true), Next::Done);
    }
}

#[test]
fn foreground_reuses_only_a_finished_slot_and_a_duplicate_cannot_free_it() {
    let mut w = Window::new(4, true);
    assert_eq!(w.next(ONE, true), Next::Offer(Slot::Regular));
    let slow = w.reserve(EntryId(1), false, Vec::new()).unwrap();
    assert_eq!(w.next(ONE, true), Next::Offer(Slot::SaveOnly));
    assert_eq!(
        w.reserve(EntryId(2), false, Vec::new()),
        Err(Error::NotForeground)
    );
    assert_eq!(w.reserve(EntryId(2), true, Vec::new()), Err(Error::NoOffer));
    assert_eq!(w.next(ONE, true), Next::Offer(Slot::SaveOnly));
    assert_eq!(w.reserve(EntryId(1), true, Vec::new()), Err(Error::Busy));
    assert_eq!(w.next(ONE, true), Next::Offer(Slot::SaveOnly));
    let first = w.reserve(EntryId(2), true, Vec::new()).unwrap();
    assert_eq!(w.next(ONE, true), Next::Poll);
    assert!(w.complete(first));
    assert_eq!(w.next(ONE, true), Next::Offer(Slot::SaveOnly));
    let next = w.reserve(EntryId(2), true, Vec::new()).unwrap();
    assert!(!w.complete(first));
    assert_eq!(w.next(ONE, true), Next::Poll);
    assert!(w.complete(slow));
    assert!(w.complete(next));
    assert_eq!(w.next(ONE, false), Next::Offer(Slot::Regular));
    w.decline();
    assert_eq!(w.next(ONE, false), Next::Done);
}

#[test]
fn late_save_wakes_a_saturated_window_without_a_completion() {
    let mut w = Window::new(2, true);
    assert_eq!(w.next(ONE, true), Next::Offer(Slot::Regular));
    w.reserve(EntryId(1), false, Vec::new()).unwrap();
    assert_eq!(w.next(ONE, true), Next::Offer(Slot::SaveOnly));
    w.decline();
    assert_eq!(w.next(ONE, true), Next::Poll);
    w.wake();
    assert_eq!(w.next(ONE, true), Next::Offer(Slot::SaveOnly));
    w.reserve(EntryId(2), true, Vec::new()).unwrap();
    assert_eq!(w.next(ONE, true), Next::Poll);
}

#[test]
fn a_commit_frees_preparation_capacity_without_releasing_the_entry() {
    let free = Capacity {
        committing: 1,
        ..ONE
    };
    let mut w = Window::new(3, false);
    assert_eq!(w.next(ONE, true), Next::Offer(Slot::Regular));
    let first = w.reserve(EntryId(1), false, Vec::new()).unwrap();
    assert_eq!(w.next(ONE, true), Next::Poll);
    assert_eq!(w.pending(ONE, free, false), Pending::Wait);
    assert_eq!(w.pending(ONE, free, true), Pending::Recheck);
    w.wake();
    assert_eq!(w.next(free, true), Next::Offer(Slot::Regular));
    assert_eq!(w.reserve(EntryId(1), false, Vec::new()), Err(Error::Busy));
    assert_eq!(w.next(free, true), Next::Offer(Slot::Regular));
    let second = w.reserve(EntryId(2), false, Vec::new()).unwrap();
    assert_eq!(w.next(ONE, true), Next::Poll);
    assert!(w.complete(second));
    w.request_flush();
    assert_eq!(w.pending(ONE, free, true), Pending::Flush);
    w.flushed();
    assert_eq!(w.next(ONE, true), Next::Poll);
    assert!(w.complete(first));
    w.request_flush();
    assert_eq!(w.next(ONE, false), Next::Flush);
    w.flushed();
    assert_eq!(w.next(ONE, false), Next::Done);
}

#[test]
fn stop_revokes_an_offer_but_joins_in_flight_work_and_flushes() {
    let fixed = Capacity {
        preparation: None,
        committing: 0,
    };
    let mut w = Window::new(2, true);
    assert_eq!(w.next(fixed, true), Next::Offer(Slot::Regular));
    let first = w.reserve(EntryId(1), false, Vec::new()).unwrap();
    assert_eq!(w.next(fixed, true), Next::Offer(Slot::Regular));
    w.stop();
    assert_eq!(w.reserve(EntryId(2), true, Vec::new()), Err(Error::NoOffer));
    w.wake();
    assert_eq!(w.next(fixed, true), Next::Poll);
    assert!(w.complete(first));
    w.request_flush();
    assert_eq!(w.next(fixed, true), Next::Flush);
    w.flushed();
    assert_eq!(w.next(fixed, true), Next::Done);
}
