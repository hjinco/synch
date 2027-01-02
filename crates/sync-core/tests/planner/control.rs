use sync_core::{
    planner::{
        Planner,
        control::{
            Command, Control, Drain, Event, Link, Notice, Report, RetryPlan,
            failure::{Kind, SyncFailure},
            scan::{AfterProbe, Next, Poll, Recheck, Scan, TransferRequest as Transfer},
            snapshots::SnapshotRetries,
            time::{Delays, Gates, Timer, Timers, periodic_covers_poll},
        },
    },
    scheduler::turns::{Action, Completed, Settled, Work},
};

#[test]
fn polling_accepts_timer_jitter_in_either_order_but_never_a_future_scan() {
    let now = 1_000.;
    assert!(periodic_covers_poll(now, Some(750.), None));
    assert!(periodic_covers_poll(now, Some(1_250.), None));
    assert!(periodic_covers_poll(now, None, Some(750.)));
    assert!(periodic_covers_poll(now, Some(2_000.), Some(now)));
    assert!(!periodic_covers_poll(now, Some(749.), Some(749.)));
    assert!(!periodic_covers_poll(now, Some(1_251.), Some(1_001.)));
    assert!(!periodic_covers_poll(now, None, None));
    assert!(!periodic_covers_poll(f64::NAN, Some(now), Some(now)));
}

#[test]
fn overlapping_scans_invalidate_a_probe_but_do_not_starve_the_poll() {
    for unchanged in [false, true] {
        let mut poll = Poll::default();
        assert_eq!(poll.observed(true, unchanged), AfterProbe::Retry);
        assert_eq!(poll.observed(true, true), AfterProbe::Scan);

        let mut poll = Poll::default();
        assert_eq!(poll.observed(true, unchanged), AfterProbe::Retry);
        assert_eq!(poll.observed(false, true), AfterProbe::Unchanged);
    }
    assert_eq!(Poll::default().observed(false, false), AfterProbe::Scan);
}

fn live() -> Control {
    let mut state = Planner::control();
    assert!(state.start());
    assert_eq!(state.link(Link::Connected), Some("live"));
    state
}

const PUSH: Completed = Completed::Push {
    has_more: false,
    should_pull_after_push: false,
    stop_reason: None,
};

#[test]
fn late_success_failure_and_wrong_direction_cannot_consume_a_new_delivery() {
    for restart in [false, true] {
        let mut state = live();
        state.observe(Event::RemoteChanged);
        let old = state.begin(state.generation()).unwrap();
        if restart {
            state.stop();
            state.start();
        } else {
            state.replace_store();
        }
        state.observe(Event::RemoteChanged);
        let current = state.begin(state.generation()).unwrap();
        assert_eq!(old.action, current.action);
        assert_ne!(old.delivery, current.delivery);
        let unchanged = state.clone();
        assert_eq!(
            state.completed(old.delivery, Completed::Pull),
            Report::Stale
        );
        assert_eq!(
            state.failed(Some(old.delivery), Some(Kind::Paused), 0),
            None
        );
        assert_eq!(state.completed(current.delivery, PUSH), Report::Stale);
        assert_eq!(state, unchanged);
        assert_eq!(
            state.completed(current.delivery, Completed::Pull),
            Report::Complete
        );
        assert_eq!(
            state.completed(current.delivery, Completed::Pull),
            Report::Stale
        );
    }
}

#[test]
fn a_saved_edit_gets_one_turn_then_a_dependency_gets_retried_first() {
    let mut state = live();
    let run = state.generation();
    let gates = Gates::default();
    state.observe(Event::RemoteChanged);
    let pull = state.begin(run).unwrap();
    assert_eq!(state.observe(Event::Saved("x")).command, Command::WakeSaves);
    assert_eq!(state.observe(Event::Saved("x")).command, Command::Wait);
    assert!(state.checkpoint());
    let Report::Next(save) = state.completed(pull.delivery, Completed::Pull) else {
        panic!()
    };
    assert!(!state.yield_push(run));
    assert!(!state.observe(Event::RemoteChanged).interrupt_push);
    assert_eq!(state.take_saves(), ["x"]);
    let failed = state.failed(
        Some(save.delivery),
        Some(Kind::Dependencies(vec!["owner".into()])),
        0,
    );
    assert!(matches!(
        failed,
        Some(SyncFailure::Retry { surface: true, .. })
    ));
    let RetryPlan::Arm(retry) = state.retry(false, gates, false, Delays::default()) else {
        panic!()
    };
    let mut timers = Timers::<()>::default();
    let alarm = timers
        .replace(Timer::SyncRetry, Some(retry.delay_ms))
        .1
        .unwrap();
    assert!(!state.may_drain(run, Drain::Scheduled, timers.gates(), false));
    assert!(state.may_drain(run, Drain::Immediate, timers.gates(), false));
    let event = Event::TimerFired(timers.fire(alarm).unwrap());
    assert_eq!(state.observe(event).command, Command::Run(Notice::Retrying));
    let owner = state.begin(run).unwrap();
    assert_eq!(
        owner.action,
        Action::Push {
            priority_entry_ids: vec!["owner".into()]
        }
    );
    let Report::Next(pull) = state.completed(owner.delivery, PUSH) else {
        panic!()
    };
    assert_eq!(pull.action, Action::Pull);
    assert_eq!(
        state.completed(pull.delivery, Completed::Pull),
        Report::Complete
    );
    assert_eq!(state.settle(run, gates, false), Settled::Idle);
    assert!(state.complete(gates));
}

#[test]
fn alarm_identity_survives_equal_delays_reentrant_cancellation_and_restarts() {
    let mut timers = Timers::default();
    let first = timers.replace(Timer::Push, Some(5.)).1.unwrap();
    let second = timers.replace(Timer::Push, Some(5.)).1.unwrap();
    assert_eq!(timers.attach(first, "old"), Some("old"));
    assert_eq!(timers.fire(first), None);
    assert_eq!(timers.attach(second, "current"), None);
    assert_eq!(timers.fire(second), Some(Timer::Push));
    assert_eq!(timers.fire(second), None);
    let poll = timers.replace(Timer::Poll, Some(60_000.)).1.unwrap();
    timers.attach(poll, "poll");
    for _ in 0..3 {
        assert_eq!(timers.fire(poll), Some(Timer::Poll));
    }
    for kind in [
        Timer::Reconnect,
        Timer::SyncRetry,
        Timer::Periodic,
        Timer::SnapshotRetry,
    ] {
        let alarm = timers.replace(kind, Some(1.)).1.unwrap();
        timers.attach(alarm, "retry");
        assert_eq!(timers.replace_store(), ["retry"]);
        assert_eq!(timers.fire(alarm), None);
    }
    assert_eq!(timers.stop(), ["poll"]);
    timers.replace(Timer::Poll, Some(60_000.));
    assert_eq!(timers.fire(poll), None);
}

#[test]
fn no_completion_with_unresolved_claims_files_or_callbacks() {
    let mut state = live();
    let clean = Scan::default();
    let gates = Gates::default();
    assert_eq!(clean.next(false, None), Next::CheckStore);
    assert_eq!(clean.next(false, Some(false)), Next::Clean);
    assert_eq!(clean.next(false, Some(true)), Next::Transfer);
    assert_eq!(clean.next(true, None), Next::Transfer);
    let deferred = Scan {
        upserts: 1,
        deferred_reads: true,
        ..clean
    };
    assert_eq!(deferred.next(false, None), Next::Transfer);
    assert!(!state.after_scan(deferred, false, gates));
    assert!(!state.after_scan(clean, true, gates));
    assert!(state.after_scan(clean, false, gates));
    for gate in [
        Gates {
            debounce: true,
            ..gates
        },
        Gates {
            retry: true,
            ..gates
        },
        Gates {
            reconnect: true,
            ..gates
        },
    ] {
        assert!(!state.complete(gate));
        assert_eq!(state.recheck(false, false, gate), Recheck::Rearm);
        assert_eq!(state.observe(Event::Ready(gate)).command, Command::Wait);
    }
    state.observe(Event::ClaimsPending(true));
    assert_eq!(
        state.settle(state.generation(), gates, false),
        Settled::Pending
    );
    assert!(!state.complete(gates));
    state.observe(Event::ClaimsPending(false));
    state.observe(Event::RulesPending(true));
    assert_eq!(state.recheck(false, false, gates), Recheck::Rearm);
    state.observe(Event::RulesPending(false));
    assert_eq!(state.recheck(false, false, gates), Recheck::Scan);
}

#[test]
fn snapshot_budget_is_per_path_and_cancelled_attempts_do_not_count() {
    let mut files = SnapshotRetries::default();
    files.defer("a".into(), "changed".into());
    for delay in [1000., 3000., 10000., 30000.] {
        assert_eq!(files.delay(), Some(delay));
        assert!(files.begin());
        assert!(files.checking("a"));
        assert!(!files.begin());
        assert!(files.cancel());
        assert_eq!(files.delay(), Some(delay));
        assert!(files.begin());
        for reason in ["changed", "latest"] {
            files.defer("a".into(), reason.into());
        }
        if delay == 30000. {
            files.defer("b".into(), "new".into());
            assert_eq!(files.finish(true, true), [("a".into(), "latest".into())]);
        } else {
            assert!(files.finish(true, true).is_empty());
        }
    }
    assert_eq!(files.delay(), Some(1000.));
    files.begin();
    assert!(files.finish(false, true).is_empty());
    assert!(!files.pending());
}

#[test]
fn retries_are_capped_even_after_extended_offline_periods() {
    let mut c = live();
    let run = c.generation();
    let gates = Gates::default();
    for attempt in 1..=2048 {
        let RetryPlan::Arm(retry) = c.retry(false, gates, false, Delays::default()) else {
            panic!()
        };
        assert_eq!(retry.attempt, attempt);
        assert_eq!(
            retry.delay_ms,
            (1000. * 2f64.powi((attempt - 1).min(6) as i32)).min(30_000.)
        );
        assert_eq!(
            c.reconnect(run, (Some(0.), None).into())
                .unwrap()
                .0
                .delay_ms,
            0.
        );
        assert_eq!(
            c.retry(
                true,
                Gates {
                    reconnect: true,
                    ..gates
                },
                false,
                Delays::default()
            ),
            RetryPlan::Wait
        );
    }
}

#[test]
fn replayed_inputs_choose_the_same_turns_and_foreground_yields() {
    let mut state = live();
    for round in 0..256 {
        let mut replay = state.clone();
        let apply = |state: &mut Control| {
            let run = state.generation();
            let mut commands = Vec::new();
            match round % 4 {
                0 => state.observe(Event::RemoteChanged),
                1 => state.observe(Event::TimerFired(Timer::Push)),
                2 => state.observe(Event::Request(Work::Both)),
                _ => state.observe(Event::LocalChanged { deferred: true }),
            };
            let mut issued = state.begin(run);
            while let Some(work) = issued {
                commands.push(work.action.clone());
                let completion = match work.action {
                    Action::Pull => {
                        if round % 3 == 0 {
                            state.observe(Event::Saved("notes/latest.md"));
                            state.checkpoint();
                        }
                        Completed::Pull
                    }
                    Action::Push { .. } => {
                        state.take_saves();
                        if round % 5 == 0 {
                            state.observe(Event::RemoteChanged);
                        }
                        PUSH
                    }
                    Action::Stop { .. } => unreachable!(),
                };
                issued = match state.completed(work.delivery, completion) {
                    Report::Next(work) => Some(work),
                    Report::Complete => None,
                    Report::Stale => unreachable!(),
                };
            }
            (commands, state.settle(run, Gates::default(), false))
        };
        assert_eq!(apply(&mut state), apply(&mut replay));
        assert_eq!(state, replay);
    }
}

#[test]
fn an_aborted_listing_cannot_clear_unvisited_paths_or_loop_forever() {
    let mut retries = SnapshotRetries::default();
    retries.defer("old.md".into(), "unstable".into());
    for delay in [1000., 3000., 10_000., 30_000.] {
        assert_eq!(retries.delay(), Some(delay));
        assert!(retries.begin());
        assert!(retries.finish(false, false).is_empty());
        assert_eq!(retries.delay(), Some(delay));
        assert!(retries.begin());
        let failures = retries.finish(true, false);
        assert_eq!(failures.len(), usize::from(delay == 30_000.));
    }
    assert!(retries.pending());
    assert_eq!(retries.delay(), None);
    assert!(retries.begin());
    retries.finish(false, true);
    assert!(!retries.pending());
}

#[test]
fn shared_listings_preserve_manual_priority_independent_of_admission_order() {
    let mut control = live();
    control.observe(Event::RemoteChanged);
    let gates = Gates {
        reconnect: true,
        ..Gates::default()
    };
    let run = control.generation();
    for auto in [
        Transfer::START,
        Transfer::START_AND_SYNC,
        Transfer::AUTOMATIC,
    ] {
        assert!(!control.may_drain(run, auto.mode(), gates, false));
        let joined = auto.merge(Transfer::SYNC_NOW);
        assert_eq!(joined, Transfer::SYNC_NOW.merge(auto));
        assert_eq!(joined.merge(auto), joined);
        assert_eq!(joined.start_session, auto.start_session);
        assert!(joined.sync_even_if_clean());
        assert!(control.may_drain(run, joined.mode(), gates, false));
    }
    assert_eq!(
        Transfer::START.merge(Transfer::AUTOMATIC),
        Transfer::START_AND_SYNC
    );
    assert!(!control.may_drain(run, Drain::Scheduled, gates, false));
}
