use sync_runtime::scheduler::{Action, Completed, Event, Schedule, Work};

#[test]
fn interrupted_batch_prioritizes_recovery_without_losing_new_notifications() {
    let mut schedule = Schedule::default();
    schedule.dispatch(Event::Start);
    let run = schedule.status().generation;
    schedule.queue(Work::Both);
    assert_eq!(schedule.begin_batch(run), Some(Action::Pull));
    schedule.requeue(Some(vec!["owner".into()]));
    assert_eq!(
        schedule.begin_batch(run),
        Some(Action::Push {
            priority_entry_ids: vec!["owner".into()]
        })
    );
    schedule.queue(Work::Pull);
    assert!(schedule.should_yield_push(run));
    assert_eq!(
        schedule.advance_batch(
            run,
            Completed::Push {
                has_more: false,
                should_pull_after_push: false,
                stop_reason: None,
            }
        ),
        Some(Action::Pull)
    );
    assert_eq!(schedule.advance_batch(run, Completed::Pull), None);
    assert_eq!(schedule.begin_batch(run), Some(Action::Pull));
}

#[test]
fn late_completion_cannot_consume_a_restarted_batch() {
    let mut schedule = Schedule::default();
    schedule.dispatch(Event::Start);
    let old = schedule.status().generation;
    schedule.queue(Work::Pull);
    schedule.begin_batch(old);
    schedule.dispatch(Event::Stop);
    assert_eq!(schedule.dispatch(Event::Connected), None);
    schedule.dispatch(Event::Start);
    let current = schedule.status().generation;
    schedule.queue(Work::Pull);
    assert_eq!(schedule.begin_batch(current), Some(Action::Pull));
    assert_eq!(schedule.advance_batch(old, Completed::Pull), None);
    schedule.requeue(None);
    assert_eq!(schedule.begin_batch(current), Some(Action::Pull));
}

#[test]
fn connection_transitions_require_start_and_suppress_duplicates() {
    let mut s = Schedule::default();
    assert_eq!(s.local_change(false), "ignore");
    s.dispatch(Event::Start);
    let run = s.status().generation;
    s.dispatch(Event::Start);
    assert!(s.is_current(run));
    assert_eq!(s.dispatch(Event::Reconnect), Some("reconnecting"));
    assert_eq!(s.dispatch(Event::Reconnect), None);
    assert_eq!(s.dispatch(Event::Connect), Some("connecting"));
    assert_eq!(s.dispatch(Event::Connected), Some("live"));
    assert_eq!(s.settle(run, false, false, false), "idle");
    assert_eq!(s.settle(run, false, false, true), "done");
    s.dispatch(Event::Stop);
    for event in [Event::Connect, Event::Connected, Event::Reconnect] {
        assert_eq!(s.dispatch(event), None);
        assert!(!s.active());
    }
    s.dispatch(Event::Start);
    assert!(!s.is_current(run));
    assert!(!s.is_current(s.status().generation + (1 << 32)));
}

#[test]
fn retry_and_reconnect_delays_have_separate_lifetimes() {
    let mut s = Schedule::default();
    s.dispatch(Event::Start);
    assert_eq!(
        (0..4)
            .map(|_| s.next_retry(100., 350.).delay_ms)
            .collect::<Vec<_>>(),
        [100., 200., 350., 350.]
    );
    assert_eq!(s.next_reconnect(100., 350.), 100.);
    s.dispatch(Event::Stop);
    s.dispatch(Event::Start);
    assert_eq!(s.next_retry(100., 350.).attempt, 1);
    assert_eq!(s.next_reconnect(100., 350.), 200.);
    s.reset_reconnect();
    assert_eq!(s.next_reconnect(100., 350.), 100.);
}

#[test]
fn notifications_between_drain_and_idle_are_not_lost() {
    let mut s = Schedule::default();
    s.dispatch(Event::Start);
    s.dispatch(Event::Connected);
    let run = s.status().generation;
    assert_eq!(s.local_change(false), "debounce");
    assert_eq!(s.local_change(true), "queue");
    assert_eq!(s.settle(run, false, false, false), "continue");
    assert_eq!(s.settle(run, true, false, false), "done");
    assert!(!s.status().live_and_idle);
    assert!(matches!(s.begin_batch(run), Some(Action::Push { .. })));
    assert_eq!(
        s.advance_batch(
            run,
            Completed::Push {
                has_more: true,
                should_pull_after_push: true,
                stop_reason: None
            }
        ),
        Some(Action::Pull)
    );
    assert!(s.status().pending_push);
    assert_eq!(s.advance_batch(run, Completed::Pull), None);
    assert_eq!(s.settle(run, false, true, false), "done");
}

#[test]
fn quota_stops_the_batch_before_a_follow_up_pull() {
    use sync_runtime::scheduler::StopReason;
    let mut s = Schedule::default();
    s.dispatch(Event::Start);
    let run = s.status().generation;
    s.queue(Work::Push);
    s.begin_batch(run);
    assert_eq!(
        s.advance_batch(
            run,
            Completed::Push {
                has_more: true,
                should_pull_after_push: true,
                stop_reason: Some(StopReason::StorageQuotaExceeded)
            }
        ),
        Some(Action::Stop {
            reason: StopReason::StorageQuotaExceeded
        })
    );
}

mod driver {
    use super::*;
    use futures_util::FutureExt;
    use std::{
        cell::{Cell, RefCell},
        rc::Rc,
    };
    use sync_runtime::{
        push::service::Stale,
        scheduler::{Driver, Pushed, Retry, RetryState, Runtime, drain},
    };
    type Result<T> = std::result::Result<T, &'static str>;

    #[derive(Default)]
    struct Host {
        schedule: Rc<RefCell<Schedule>>,
        calls: RefCell<Vec<&'static str>>,
        restart: Cell<bool>,
        resolved: Cell<bool>,
        can_resolve: Cell<bool>,
    }
    impl Driver for &Host {
        type Error = &'static str;
        async fn connect(&self) -> Result<bool> {
            self.calls.borrow_mut().push("connect");
            Ok(true)
        }
        async fn pull(&self) -> Result<()> {
            self.calls.borrow_mut().push("pull");
            Ok(())
        }
        async fn push(&self, _: Vec<String>) -> Result<Pushed> {
            self.calls.borrow_mut().push("push");
            if self.restart.get() {
                let mut s = self.schedule.borrow_mut();
                s.dispatch(Event::Stop);
                s.dispatch(Event::Start);
                s.queue(Work::Pull);
            }
            Ok(Pushed {
                has_more: false,
                should_pull_after_push: false,
                stop_reason: None,
                stale_mutations: vec![Stale {
                    entry_id: "note".into(),
                    base_revision: 3,
                }],
            })
        }
        async fn quota(&self) -> Result<()> {
            panic!("unexpected quota")
        }
        async fn base(&self, _: &str) -> Result<Option<u64>> {
            Ok(Some(if self.resolved.get() { 4 } else { 3 }))
        }
        async fn deferred(&self, _: &str) -> Result<bool> {
            Ok(false)
        }
        async fn recover(&self, ids: Vec<String>) -> Result<bool> {
            assert_eq!(ids, ["note"]);
            self.calls.borrow_mut().push("recover");
            self.resolved.set(self.can_resolve.get());
            Ok(true)
        }
        fn stale(&self) -> Self::Error {
            "stale"
        }
        fn reset(&self) -> Result<()> {
            self.calls.borrow_mut().push("reset");
            Ok(())
        }
    }
    impl Runtime for &Host {
        fn terminal(&self, _: &&'static str) -> Result<bool> {
            Ok(false)
        }
        fn priority(&self, _: &&'static str) -> Result<Option<Vec<String>>> {
            Ok(None)
        }
        fn report(&self, error: &&'static str) -> Result<()> {
            self.calls.borrow_mut().push(error);
            Ok(())
        }
        fn retry_state(&self) -> Result<RetryState> {
            Ok(RetryState {
                reconnecting: false,
                retrying: false,
                deferred: false,
                base_ms: 100.,
                max_ms: 500.,
            })
        }
        fn retry(&self, retry: Option<Retry>) -> Result<()> {
            assert_eq!(retry.unwrap().delay_ms, 100.);
            self.calls.borrow_mut().push("retry");
            Ok(())
        }
    }
    impl Host {
        fn start(&self) -> u64 {
            let mut s = self.schedule.borrow_mut();
            s.dispatch(Event::Start);
            s.queue(Work::Push);
            s.status().generation
        }
    }

    #[test]
    fn work_is_claimed_before_poll_and_stale_recovery_is_checked() {
        let host = Host::default();
        host.can_resolve.set(true);
        let run = host.start();
        let work = drain(host.schedule.clone(), run, &host);
        host.schedule.borrow_mut().queue(Work::Pull);
        assert!(host.schedule.borrow().should_yield_push(run));
        assert_eq!(work.now_or_never(), Some(Ok(())));
        assert_eq!(
            *host.calls.borrow(),
            [
                "connect", "push", "recover", "reset", "connect", "pull", "reset"
            ]
        );
    }
    #[test]
    fn unresolved_revision_requires_backoff() {
        let host = Host::default();
        assert_eq!(
            drain(host.schedule.clone(), host.start(), &host).now_or_never(),
            Some(Ok(()))
        );
        assert_eq!(
            *host.calls.borrow(),
            ["connect", "push", "recover", "stale", "retry"]
        );
    }
    #[test]
    fn old_socket_cannot_recover_or_reset_a_restarted_run() {
        let host = Host::default();
        host.restart.set(true);
        assert_eq!(
            drain(host.schedule.clone(), host.start(), &host).now_or_never(),
            Some(Ok(()))
        );
        assert_eq!(*host.calls.borrow(), ["connect", "push"]);
        assert!(host.schedule.borrow().status().pending_pull);
    }
}
