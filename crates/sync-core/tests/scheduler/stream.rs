use sync_core::scheduler::turns::{Action, Completed, Settled, Turns, Work};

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

#[test]
fn scheduling_order_cannot_release_another_workers_paths() {
    use sync_core::{
        EntryId,
        planner::execution::{Command, Input},
        scheduler::window::{Deliveries, Error},
    };
    for (first, second) in [(1, 2), (2, 1)] {
        let mut claims = Deliveries::default();
        let (old, command) = claims
            .authorize(EntryId(first), Input::Listed, vec!["folder".into()])
            .unwrap();
        assert_eq!(command, Command::Apply);
        let before = claims.clone();
        assert_eq!(
            claims.authorize(
                EntryId(second),
                Input::RecoveryPending,
                vec!["unrelated".into(), "folder/note".into()]
            ),
            Err(Error::Busy)
        );
        assert_eq!(
            claims.authorize(EntryId(first), Input::Listed, vec!["elsewhere".into()]),
            Err(Error::Busy)
        );
        assert_eq!(claims, before);
        let (parallel, command) = claims
            .authorize(EntryId(3), Input::RecoveryPending, vec!["unrelated".into()])
            .unwrap();
        assert_eq!(command, Command::Defer);
        assert_eq!(parallel.token().sequence, old.token().sequence + 1);
        assert!(claims.complete(old));
        let (new, _) = claims
            .authorize(EntryId(first), Input::Listed, vec!["folder/note".into()])
            .unwrap();
        assert!(!claims.complete(old));
        assert_eq!(
            claims.authorize(EntryId(second), Input::Listed, vec!["folder".into()]),
            Err(Error::Busy)
        );
        assert!(claims.complete(parallel));
        assert!(claims.complete(new));
        assert!(claims.is_empty());
    }
}
