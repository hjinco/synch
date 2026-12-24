use sync_core::EntryId;
use sync_core::scheduler::{
    turns::{Action, Completed, Settled, Turns, Work},
    window::{Capacity, Error, Next, Pending, Slot, Window},
};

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
        let first = w.admit(EntryId(1), false).unwrap();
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
    let slow = w.admit(EntryId(1), false).unwrap();
    assert_eq!(w.next(ONE, true), Next::Offer(Slot::SaveOnly));
    assert_eq!(w.admit(EntryId(2), false), Err(Error::NotForeground));
    assert_eq!(w.admit(EntryId(2), true), Err(Error::NoOffer));
    assert_eq!(w.next(ONE, true), Next::Offer(Slot::SaveOnly));
    assert_eq!(w.admit(EntryId(1), true), Err(Error::Busy));
    assert_eq!(w.next(ONE, true), Next::Offer(Slot::SaveOnly));
    let first = w.admit(EntryId(2), true).unwrap();
    assert_eq!(w.next(ONE, true), Next::Poll);
    assert!(w.complete(first));
    assert_eq!(w.next(ONE, true), Next::Offer(Slot::SaveOnly));
    let next = w.admit(EntryId(2), true).unwrap();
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
    w.admit(EntryId(1), false).unwrap();
    assert_eq!(w.next(ONE, true), Next::Offer(Slot::SaveOnly));
    w.decline();
    assert_eq!(w.next(ONE, true), Next::Poll);
    w.wake();
    assert_eq!(w.next(ONE, true), Next::Offer(Slot::SaveOnly));
    w.admit(EntryId(2), true).unwrap();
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
    let first = w.admit(EntryId(1), false).unwrap();
    assert_eq!(w.next(ONE, true), Next::Poll);
    assert_eq!(w.pending(ONE, free, false), Pending::Wait);
    assert_eq!(w.pending(ONE, free, true), Pending::Recheck);
    w.wake();
    assert_eq!(w.next(free, true), Next::Offer(Slot::Regular));
    assert_eq!(w.admit(EntryId(1), false), Err(Error::Busy));
    assert_eq!(w.next(free, true), Next::Offer(Slot::Regular));
    let second = w.admit(EntryId(2), false).unwrap();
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
    let first = w.admit(EntryId(1), false).unwrap();
    assert_eq!(w.next(fixed, true), Next::Offer(Slot::Regular));
    w.stop();
    assert_eq!(w.admit(EntryId(2), true), Err(Error::NoOffer));
    w.wake();
    assert_eq!(w.next(fixed, true), Next::Poll);
    assert!(w.complete(first));
    w.request_flush();
    assert_eq!(w.next(fixed, true), Next::Flush);
    w.flushed();
    assert_eq!(w.next(fixed, true), Next::Done);
}

#[test]
fn only_the_issued_direction_can_consume_a_turn() {
    let mut turns = Turns::<u8>::default();
    let pushed = Completed::Push {
        has_more: false,
        should_pull_after_push: false,
        stop_reason: None,
    };
    turns.request(Work::Both);
    assert_eq!(turns.begin(), Some(Action::Pull));
    let original = turns.clone();
    assert_eq!(turns.advance(pushed), None);
    assert_eq!(turns, original);
    turns.requeue(Some(vec![7]));
    assert_eq!(
        turns.begin(),
        Some(Action::Push {
            priority_entry_ids: vec![7]
        })
    );
    let retry = turns.clone();
    assert_eq!(turns.advance(Completed::Pull), None);
    assert_eq!(turns, retry);
    assert_eq!(turns.advance(pushed), Some(Action::Pull));
    assert_eq!(turns.advance(Completed::Pull), None);
    assert_eq!(turns.settle(true, false, false, false), Settled::Idle);
}

#[test]
fn replaying_a_retry_and_save_at_a_page_boundary_has_one_stable_order() {
    let mut turns = Turns::default();
    turns.request(Work::Pull);
    assert_eq!(turns.begin(), Some(Action::Pull));
    turns.request(Work::Push);
    assert_eq!(turns.begin(), None);
    assert!(turns.checkpoint(true));
    assert!(!turns.yield_push());
    let push = Completed::Push {
        has_more: false,
        should_pull_after_push: false,
        stop_reason: None,
    };
    let mut copy = turns.clone();
    for state in [&mut turns, &mut copy] {
        assert_eq!(
            state.advance(Completed::Pull),
            Some(Action::Push {
                priority_entry_ids: vec![]
            })
        );
        state.requeue(Some(vec![3, 1]));
        assert_eq!(state.settle(true, true, false, false), Settled::Done);
        assert_eq!(
            state.begin(),
            Some(Action::Push {
                priority_entry_ids: vec![3, 1]
            })
        );
        assert_eq!(state.advance(push), Some(Action::Pull));
        assert!(!state.checkpoint(true));
        assert_eq!(state.advance(Completed::Pull), None);
        assert_eq!(state.settle(true, false, false, false), Settled::Idle);
    }
    assert_eq!(turns, copy);
}
