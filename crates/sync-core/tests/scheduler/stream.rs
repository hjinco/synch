use sync_core::EntryId;
use sync_core::scheduler::{
    turns::{Action, Completed, Settled, Turns, Work},
    window::{Capacity, Error, Next, Slot, Window},
};

const ONE: Capacity = Capacity {
    preparation: Some(1),
    committing: 0,
};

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

mod deliveries {
    use super::*;
    use sync_core::{
        Mutation,
        planner::{
            Planner,
            execution::{Command, Event, Input, Update},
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
        let mut s = Planner::stream(1, false);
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
                Err(Error::InvalidJournal)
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
        let mut s = Planner::stream(3, false);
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
        let mut s = Planner::stream(2, true);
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
        let mut start = Planner::stream(4, false);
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
