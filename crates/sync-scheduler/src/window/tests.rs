use super::*;

impl Window {
    fn listed(&mut self, id: u128, save: bool) -> Result<Delivery, Error> {
        self.reserve(EntryId(id), save, Input::Listed, Vec::new())
            .map(|(delivery, _)| delivery)
    }
}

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
        let first = w.listed(1, false).unwrap();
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
    let slow = w.listed(1, false).unwrap();
    assert_eq!(w.next(ONE, true), Next::Offer(Slot::SaveOnly));
    assert_eq!(w.listed(2, false), Err(Error::NotForeground));
    assert_eq!(w.listed(2, true), Err(Error::NoOffer));
    assert_eq!(w.next(ONE, true), Next::Offer(Slot::SaveOnly));
    assert_eq!(w.listed(1, true), Err(Error::Claim(ClaimError::Busy)));
    assert_eq!(w.next(ONE, true), Next::Offer(Slot::SaveOnly));
    let first = w.listed(2, true).unwrap();
    assert_eq!(w.next(ONE, true), Next::Poll);
    assert!(w.complete(first));
    assert_eq!(w.next(ONE, true), Next::Offer(Slot::SaveOnly));
    let next = w.listed(2, true).unwrap();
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
    w.listed(1, false).unwrap();
    assert_eq!(w.next(ONE, true), Next::Offer(Slot::SaveOnly));
    w.decline();
    assert_eq!(w.next(ONE, true), Next::Poll);
    w.wake();
    assert_eq!(w.next(ONE, true), Next::Offer(Slot::SaveOnly));
    w.listed(2, true).unwrap();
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
    let first = w.listed(1, false).unwrap();
    assert_eq!(w.next(ONE, true), Next::Poll);
    assert_eq!(w.pending(ONE, free, false), Pending::Wait);
    assert_eq!(w.pending(ONE, free, true), Pending::Recheck);
    w.wake();
    assert_eq!(w.next(free, true), Next::Offer(Slot::Regular));
    assert_eq!(w.listed(1, false), Err(Error::Claim(ClaimError::Busy)));
    assert_eq!(w.next(free, true), Next::Offer(Slot::Regular));
    let second = w.listed(2, false).unwrap();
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
    let first = w.listed(1, false).unwrap();
    assert_eq!(w.next(fixed, true), Next::Offer(Slot::Regular));
    w.stop();
    assert_eq!(w.listed(2, true), Err(Error::NoOffer));
    w.wake();
    assert_eq!(w.next(fixed, true), Next::Poll);
    assert!(w.complete(first));
    w.request_flush();
    assert_eq!(w.next(fixed, true), Next::Flush);
    w.flushed();
    assert_eq!(w.next(fixed, true), Next::Done);
}

mod deliveries {
    use super::*;
    use sync_core::{
        Mutation,
        planner::{
            Planner,
            execution::{Command, Input},
            state::{Pending as Journal, Publication},
        },
        publication::{Phase, Proof, Work as Request},
    };

    const LISTED: Input = Input::Listed;
    const JOURNAL: Journal = Journal {
        publication: Publication::Block {
            operation: Mutation(42),
            phase: Phase::Submitted,
        },
        blocked: false,
        displaced: false,
        matches_source: true,
        proof: Proof::Transfer,
    };

    #[test]
    fn the_durable_fence_selects_the_command_before_any_worker_starts() {
        assert_eq!(
            Planner::command(Input::Pending(JOURNAL)),
            Ok(Command::Publish(Request::Resolve(
                Mutation(42),
                Proof::Transfer
            )))
        );
        let legacy = Journal {
            publication: Publication::Legacy {
                operation: "v2",
                queued: false,
                deleted_after: true,
            },
            ..JOURNAL
        };
        assert_eq!(
            Planner::command(Input::Pending(legacy)),
            Ok(Command::Upgrade)
        );
        assert_eq!(
            Planner::command(Input::Pending(Journal {
                displaced: true,
                ..JOURNAL
            })),
            Ok(Command::Defer)
        );
        assert_eq!(Planner::command(Input::RecoveryPending), Ok(Command::Defer));
        let mut s = Window::new(1, false);
        assert_eq!(s.next(ONE, true), Next::Offer(Slot::Regular));
        for invalid in [
            Journal {
                blocked: true,
                ..JOURNAL
            },
            Journal {
                matches_source: false,
                ..JOURNAL
            },
        ] {
            assert_eq!(
                s.dispatch(EntryId(1), false, Input::Pending(invalid), vec!["x".into()]),
                Err(Error::Claim(ClaimError::InvalidJournal))
            );
        }
        assert_eq!(
            s.dispatch(EntryId(1), false, LISTED, vec!["x".into()])
                .unwrap()
                .unwrap()
                .1,
            Command::Apply
        );
    }

    #[test]
    fn a_blocked_alias_drains_the_batch_and_only_the_owner_can_release_it() {
        let two = Capacity {
            preparation: Some(2),
            ..ONE
        };
        let mut s = Window::new(3, false);
        let admit = |s: &mut Window, n, names: &[&str]| {
            assert_eq!(s.next(two, true), Next::Offer(Slot::Regular));
            s.dispatch(
                EntryId(n),
                false,
                LISTED,
                names.iter().map(|p| (*p).into()).collect(),
            )
            .unwrap()
        };
        let first = admit(&mut s, 1, &["dir/note", "dir/note"]).unwrap().0;
        assert!(!s.flush_tail(true));
        assert_eq!(admit(&mut s, 2, &["unclaimed", "dir"]), None);
        assert_eq!(s.next(two, true), Next::Poll);
        assert!(s.flush_tail(true));
        assert_eq!(s.observe(Event::Finished(first)), Update::Accept);
        let second = admit(&mut s, 1, &["dir", "unclaimed"]).unwrap().0;
        assert_eq!(s.observe(Event::Finished(first)), Update::Continue);
        assert_eq!(admit(&mut s, 3, &["dir/note"]), None);
        assert_eq!(s.observe(Event::Finished(second)), Update::Accept);
        let third = admit(&mut s, 3, &["dir/note"]).unwrap().0;
        s.observe(Event::Stop);
        assert!(s.flush_tail(true));
        assert_eq!(s.observe(Event::Finished(third)), Update::Accept);
        assert_eq!(s.next(two, true), Next::Done);
    }

    #[test]
    fn a_refused_background_delivery_never_reserves_a_save_path() {
        let mut s = Window::new(2, true);
        assert_eq!(s.next(ONE, true), Next::Offer(Slot::Regular));
        s.dispatch(EntryId(1), false, LISTED, vec!["one".into()])
            .unwrap()
            .unwrap();
        assert_eq!(s.next(ONE, true), Next::Offer(Slot::SaveOnly));
        assert_eq!(
            s.dispatch(EntryId(2), false, LISTED, vec!["two".into()]),
            Err(Error::NotForeground)
        );
        assert_eq!(s.next(ONE, true), Next::Offer(Slot::SaveOnly));
        assert!(
            s.dispatch(EntryId(2), true, LISTED, vec!["two".into()])
                .unwrap()
                .is_some()
        );
    }

    #[test]
    fn independent_completions_and_duplicate_reports_leave_an_identical_next_window() {
        let capacity = Capacity {
            preparation: Some(4),
            ..ONE
        };
        let mut start = Window::new(4, false);
        let jobs = [
            LISTED,
            Input::Pending(JOURNAL),
            Input::RecoveryPending,
            LISTED,
        ];
        let mut deliveries = vec![];
        for (i, input) in jobs.into_iter().enumerate() {
            assert_eq!(start.next(capacity, true), Next::Offer(Slot::Regular));
            let pair = start
                .dispatch(EntryId(i as u128), false, input, vec![format!("area/{i}")])
                .unwrap()
                .unwrap();
            assert_eq!(pair.1, Planner::command(input).unwrap());
            deliveries.push(pair.0);
        }
        let mut expected = None;
        let mut count = 0;
        for a in 0..4 {
            for b in 0..4 {
                for c in 0..4 {
                    if a == b || a == c || b == c {
                        continue;
                    }
                    let mut window = start.clone();
                    let d = 6 - a - b - c;
                    for i in [a, b, c, d] {
                        let done = Event::Finished(deliveries[i]);
                        assert_eq!(window.observe(done), Update::Accept);
                        assert_eq!(window.observe(done), Update::Continue);
                    }
                    assert_eq!(window.next(capacity, true), Next::Offer(Slot::Regular));
                    let successor = window
                        .dispatch(EntryId(0), false, LISTED, vec!["area".into()])
                        .unwrap()
                        .unwrap();
                    assert_eq!(
                        window.observe(Event::Finished(deliveries[0])),
                        Update::Continue
                    );
                    let state = (window, successor);
                    assert_eq!(expected.get_or_insert_with(|| state.clone()), &state);
                    count += 1;
                }
            }
        }
        assert_eq!(count, 24);
    }
}
