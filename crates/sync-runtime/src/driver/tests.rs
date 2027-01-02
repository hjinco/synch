use crate::driver::{Action, Completed, Event, Schedule, Settled, Work};
use sync_core::planner::control::{
    Report, RetryPlan,
    time::{Delays, Gates},
};

// Component tests execute a single command synchronously. The real drain
// carries the dispatch token through host I/O instead.
impl Schedule {
    pub(crate) fn begin_batch(&mut self, run: u64) -> Option<Action> {
        self.engine.begin(run).map(|issued| issued.action)
    }

    pub(crate) fn advance_batch(&mut self, run: u64, completed: Completed) -> Option<Action> {
        if !self.is_current(run) {
            return None;
        }
        match self.engine.completed(self.engine.issued()?, completed) {
            Report::Next(next) => Some(next.action),
            Report::Complete => None,
            Report::Stale => panic!("wrong completion in synchronous turn"),
        }
    }

    fn settle(&mut self, run: u64, retry: bool, blocked: bool, debounce: bool) -> Settled {
        self.engine.settle(
            run,
            Gates {
                retry,
                debounce,
                reconnect: false,
                local: false,
            },
            blocked,
        )
    }
}

#[test]
fn interrupted_batch_prioritizes_recovery_without_losing_new_notifications() {
    let mut schedule = Schedule::default();
    schedule.start().unwrap();
    let run = schedule.status().generation;
    schedule.queue(Work::Both);
    assert_eq!(schedule.begin_batch(run), Some(Action::Pull));
    schedule
        .engine
        .requeue(sync_trace::Requeue::Explicit, Some(vec!["owner".into()]));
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
    schedule.start().unwrap();
    let old = schedule.status().generation;
    schedule.queue(Work::Pull);
    schedule.begin_batch(old);
    schedule.stop();
    assert_eq!(schedule.dispatch(Event::Connected), None);
    schedule.start().unwrap();
    let current = schedule.status().generation;
    schedule.queue(Work::Pull);
    assert_eq!(schedule.begin_batch(current), Some(Action::Pull));
    assert_eq!(schedule.advance_batch(old, Completed::Pull), None);
    schedule.engine.requeue(sync_trace::Requeue::Explicit, None);
    assert_eq!(schedule.begin_batch(current), Some(Action::Pull));
}

#[test]
fn connection_transitions_require_start_and_suppress_duplicates() {
    let mut s = Schedule::default();
    s.start().unwrap();
    let run = s.status().generation;
    s.start().unwrap();
    assert!(s.is_current(run));
    assert_eq!(s.dispatch(Event::Reconnect), Some("reconnecting"));
    assert_eq!(s.dispatch(Event::Reconnect), None);
    assert_eq!(s.dispatch(Event::Connect), Some("connecting"));
    assert_eq!(s.dispatch(Event::Connected), Some("live"));
    assert_eq!(s.settle(run, false, false, false), Settled::Idle);
    assert_eq!(s.settle(run, false, false, true), Settled::Done);
    s.stop();
    for event in [Event::Connect, Event::Connected, Event::Reconnect] {
        assert_eq!(s.dispatch(event), None);
        assert!(!s.active());
    }
    s.start().unwrap();
    assert!(!s.is_current(run));
    assert!(!s.is_current(s.status().generation + (1 << 32)));
}

#[test]
fn retry_and_reconnect_delays_have_separate_lifetimes() {
    let mut s = Schedule::default();
    s.start().unwrap();
    let delays = Delays {
        base: Some(100.),
        max: Some(350.),
    };
    let retry = |s: &mut Schedule| {
        let RetryPlan::Arm(r) = s.engine.retry(false, Gates::default(), false, delays) else {
            panic!()
        };
        r
    };
    let reconnect = |s: &mut Schedule| {
        s.engine
            .reconnect(s.status().generation, delays)
            .unwrap()
            .0
            .delay_ms
    };
    assert_eq!(
        (0..4).map(|_| retry(&mut s).delay_ms).collect::<Vec<_>>(),
        [100., 200., 350., 350.]
    );
    assert_eq!(reconnect(&mut s), 100.);
    s.stop();
    s.start().unwrap();
    assert_eq!(retry(&mut s).attempt, 1);
    assert_eq!(reconnect(&mut s), 200.);
    s.engine.handshake();
    assert_eq!(reconnect(&mut s), 100.);
}

#[test]
fn notifications_between_drain_and_idle_are_not_lost() {
    let mut s = Schedule::default();
    s.start().unwrap();
    s.dispatch(Event::Connected);
    let run = s.status().generation;
    s.queue(Work::Push);
    assert_eq!(s.settle(run, false, false, false), Settled::Continue);
    assert_eq!(s.settle(run, true, false, false), Settled::Done);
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
    assert_eq!(s.settle(run, false, true, false), Settled::Done);
}

#[test]
fn quota_stops_the_batch_before_a_follow_up_pull() {
    use crate::driver::StopReason;
    let mut s = Schedule::default();
    s.start().unwrap();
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
    use crate::driver::errors::{FailureHost, Kind, Stopped};
    use crate::driver::{
        CancelTimer, Clock, Control, Driver, PushResult, Retry, Scheduler, Stale, StopReason, Tick,
        Timer, drain, lifecycle::Changes,
    };
    use futures_util::FutureExt;
    use std::cell::{Cell, RefCell};
    type Result<T> = std::result::Result<T, &'static str>;

    #[derive(Default)]
    struct Host {
        ops: Scheduler,
        timers: std::rc::Rc<RefCell<Vec<f64>>>,
        defer: Cell<bool>,
        polling: Cell<bool>,
        pause: Cell<bool>,
        calls: RefCell<Vec<&'static str>>,
        restart: Cell<bool>,
        restart_in_quota: Cell<bool>,
        fail_quota: Cell<bool>,
        resolved: Cell<bool>,
        can_resolve: Cell<bool>,
        resolve_on_pull: Cell<bool>,
        pull_error: Cell<Option<&'static str>>,
        recovery_error: Cell<Option<&'static str>>,
        results: RefCell<std::collections::VecDeque<PushResult>>,
        priorities: RefCell<Vec<Vec<String>>>,
        retries: RefCell<Vec<(u32, f64)>>,
        pause_push_at: Cell<usize>,
    }
    impl Clock for Host {
        fn schedule(&self, tick: Tick) -> CancelTimer {
            let timers = self.timers.clone();
            let delay = tick.delay();
            timers.borrow_mut().push(delay);
            Box::new(move || {
                let mut timers = timers.borrow_mut();
                let index = timers.iter().position(|ms| *ms == delay).unwrap();
                timers.remove(index);
            })
        }
    }
    impl Host {
        async fn scan(&self) -> Result<Option<Changes>> {
            Ok(Some(Changes {
                deferred_reads: false,
                upserts: 1,
                deletes: 0,
            }))
        }
    }
    impl Control for Host {
        type Error = &'static str;
        fn delays(&self) -> (Option<f64>, Option<f64>) {
            (Some(100.), Some(500.))
        }
        fn defer(&self) -> bool {
            self.defer.get()
        }
        fn scheduled(&self, deferred: bool) -> Result<()> {
            self.calls
                .borrow_mut()
                .push(if deferred { "deferred" } else { "scheduled" });
            Ok(())
        }
        fn idle(&self) -> Result<()> {
            self.calls.borrow_mut().push("idle");
            Ok(())
        }
        fn polling(&self) -> bool {
            self.polling.get()
        }
        fn ready_to_poll(&self) -> bool {
            true
        }

        fn changed(&self) {
            self.calls.borrow_mut().push("changed")
        }
        fn scan_error(&self, _: &'static str) {
            panic!("unexpected scan error")
        }
        fn retry(&self, retry: Retry) -> Result<()> {
            self.retries
                .borrow_mut()
                .push((retry.attempt, retry.delay_ms));
            self.calls.borrow_mut().push("retry");
            Ok(())
        }
    }
    impl FailureHost<&'static str> for Host {
        fn classify(&self, error: &&'static str) -> Result<Option<Kind>> {
            Ok(match *error {
                "dependency" => Some(Kind::Dependencies(vec!["owner".into()])),
                "changed transfer" => Some(Kind::TransferChanged),
                _ => None,
            })
        }
        fn stop_active(&self) -> Result<bool> {
            self.ops.stop_sync();
            Ok(true)
        }
        fn surface(&self, error: &&'static str) -> Result<()> {
            self.calls.borrow_mut().push(error);
            Ok(())
        }
        fn stopped(&self, reason: Stopped<'_, &'static str>) -> Result<()> {
            assert!(matches!(reason, Stopped::Quota));
            self.calls.borrow_mut().push("stopped");
            Ok(())
        }
        fn unavailable(&self, _: &&'static str) -> Result<()> {
            unreachable!()
        }
    }
    impl Driver for Host {
        type Session = ();
        async fn connect(&self) -> Result<Option<()>> {
            self.calls.borrow_mut().push("connect");
            Ok(Some(()))
        }
        async fn pull(&self, _: &()) -> Result<()> {
            self.calls.borrow_mut().push("pull");
            if let Some(error) = self.pull_error.take() {
                return Err(error);
            }
            if self.resolve_on_pull.get() {
                self.resolved.set(true);
            }
            std::future::poll_fn(|_| {
                if self.pause.get() {
                    std::task::Poll::Pending
                } else {
                    std::task::Poll::Ready(())
                }
            })
            .await;
            Ok(())
        }
        async fn push(&self, _: &(), _: u64, priority: Vec<String>) -> Result<PushResult> {
            self.calls.borrow_mut().push("push");
            self.priorities.borrow_mut().push(priority);
            std::future::poll_fn(|_| {
                if self.pause_push_at.get() == self.priorities.borrow().len() {
                    std::task::Poll::Pending
                } else {
                    std::task::Poll::Ready(())
                }
            })
            .await;
            if self.restart.get() {
                let mut s = self.ops.schedule.borrow_mut();
                s.stop();
                s.start().unwrap();
                s.queue(Work::Pull);
            }
            Ok(self.results.borrow_mut().pop_front().unwrap_or_else(stale))
        }
        async fn quota(&self) -> Result<()> {
            self.calls.borrow_mut().push("quota");
            if self.restart_in_quota.get() {
                self.ops.stop_sync();
                self.live();
            }
            if self.fail_quota.get() {
                return Err("quota callback failed");
            }
            Ok(())
        }
        async fn base(&self, _: &(), _: &str) -> Result<Option<u64>> {
            Ok(Some(if self.resolved.get() { 4 } else { 3 }))
        }
        async fn deferred(&self, _: &(), _: &str) -> Result<bool> {
            Ok(false)
        }
        async fn recover(&self, _: &(), ids: Vec<String>) -> Result<()> {
            assert_eq!(ids, ["note"]);
            self.calls.borrow_mut().push("recover");
            if let Some(error) = self.recovery_error.get() {
                return Err(error);
            }
            self.resolved.set(self.can_resolve.get());
            Ok(())
        }
        fn stale(&self) -> Self::Error {
            "stale"
        }
    }
    fn stale() -> PushResult {
        PushResult {
            stale_mutations: vec![Stale {
                entry_id: "note".into(),
                base_revision: 3,
            }],
            ..Default::default()
        }
    }
    fn stale_batch() -> PushResult {
        PushResult {
            has_more: true,
            should_pull_after_push: true,
            ..stale()
        }
    }
    impl Host {
        fn live(&self) {
            self.start();
            self.ops.schedule.borrow_mut().dispatch(Event::Connected);
        }
        fn run(&self) {
            assert_eq!(self.ops.wait_sync(self).now_or_never(), Some(Ok(())));
        }
        fn retry_now(&self) {
            assert!(self.ops.timers.armed(Timer::SyncRetry));
            self.ops.timers.set(self, Timer::SyncRetry, None);
            assert_eq!(self.ops.retry_due(self).now_or_never(), Some(Ok(())));
        }

        fn start(&self) -> u64 {
            let mut s = self.ops.schedule.borrow_mut();
            s.start().unwrap();
            s.queue(Work::Push);
            s.status().generation
        }
    }

    #[test]
    fn cursor_notifications_during_a_pull_share_one_follow_up() {
        let h = Host::default();
        h.ops.schedule.borrow_mut().start().unwrap();
        h.ops.schedule.borrow_mut().dispatch(Event::Connected);
        h.pause.set(true);
        let requests = futures_util::future::join3(
            h.ops.request_pull(&h),
            h.ops.request_pull(&h),
            h.ops.request_pull(&h),
        );
        let mut requests = std::pin::pin!(requests);
        assert!(requests.as_mut().now_or_never().is_none());
        h.pause.set(false);
        assert_eq!(requests.now_or_never(), Some((Ok(()), Ok(()), Ok(()))));
        let calls = h.calls.borrow();
        assert_eq!(calls.iter().filter(|c| **c == "pull").count(), 2);
        assert!(!calls.contains(&"push"));
    }

    #[test]
    fn cancelling_an_unpolled_or_running_drain_preserves_the_unfinished_turn() {
        for poll in [false, true] {
            let host = Host::default();
            let run = host.start();
            host.pause_push_at.set(1);
            let mut work = Box::pin(drain(&host.ops, run, &host));
            if poll {
                assert!(work.as_mut().now_or_never().is_none());
            }
            host.ops.schedule.borrow_mut().queue(Work::Pull);
            drop(work);
            let mut schedule = host.ops.schedule.borrow_mut();
            assert!(schedule.status().pending_push);
            assert_eq!(schedule.begin_batch(run), Some(Action::Pull));
            assert!(matches!(
                schedule.advance_batch(run, Completed::Pull),
                Some(Action::Push { .. })
            ));
        }
    }

    #[test]
    fn cancelling_an_old_drain_leaves_the_replacement_store_alone() {
        let host = Host::default();
        let run = host.start();
        let old = drain(&host.ops, run, &host);
        host.ops.change_store();
        host.ops.schedule.borrow_mut().queue(Work::Pull);
        let work = drain(&host.ops, run, &host);
        drop(old);
        let status = host.ops.schedule.borrow().status();
        assert!(!status.pending_pull && !status.pending_push);
        assert_eq!(work.now_or_never(), Some(Ok(())));
        assert_eq!(*host.calls.borrow(), ["connect", "pull"]);
    }

    #[test]
    fn work_is_claimed_before_poll_and_stale_recovery_is_checked() {
        let host = Host::default();
        host.can_resolve.set(true);
        let run = host.start();
        let work = drain(&host.ops, run, &host);
        host.ops.schedule.borrow_mut().queue(Work::Pull);
        assert!(host.ops.schedule.borrow().should_yield_push(run));
        assert_eq!(work.now_or_never(), Some(Ok(())));
        assert_eq!(
            *host.calls.borrow(),
            ["connect", "push", "recover", "connect", "pull"]
        );
    }
    #[test]
    fn unresolved_revision_requires_backoff() {
        let host = Host::default();
        assert_eq!(
            drain(&host.ops, host.start(), &host).now_or_never(),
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
            drain(&host.ops, host.start(), &host).now_or_never(),
            Some(Ok(()))
        );
        assert_eq!(*host.calls.borrow(), ["connect", "push"]);
        assert!(host.ops.schedule.borrow().status().pending_pull);
    }

    #[test]
    fn flush_includes_a_push_armed_by_an_in_flight_local_edit() {
        let h = Host::default();
        h.ops.schedule.borrow_mut().start().unwrap();
        h.results.borrow_mut().push_back(PushResult::default());
        let edit = h.ops.local.reserve();
        let mut flush = Box::pin(h.ops.flush_and_wait(&h));
        assert!(flush.as_mut().now_or_never().is_none());
        h.ops.notify_local(&h).unwrap();
        assert!(h.ops.timers.armed(Timer::Push));
        drop(edit);
        assert_eq!(flush.now_or_never(), Some(Ok(())));
        assert!(!h.ops.timers.armed(Timer::Push));
        assert_eq!(
            h.calls
                .borrow()
                .iter()
                .filter(|call| **call == "push")
                .count(),
            1
        );
    }

    #[test]
    fn debounce_flush_and_deferral_share_one_pending_push() {
        let h = Host::default();
        h.ops.notify_local(&h).unwrap();
        assert!(h.calls.borrow().is_empty());
        h.ops.schedule.borrow_mut().start().unwrap();
        h.can_resolve.set(true);
        h.ops.notify_local(&h).unwrap();
        h.ops.notify_local(&h).unwrap();
        assert!(h.ops.timers.armed(Timer::Push));
        assert_eq!(*h.timers.borrow(), [100.]);
        h.ops.flush_push(&h).unwrap();
        assert!(!h.ops.timers.armed(Timer::Push));
        h.defer.set(true);
        h.ops.notify_local(&h).unwrap();
        assert_eq!(h.ops.wait_sync(&h).now_or_never(), Some(Ok(())));
        assert_eq!(
            *h.calls.borrow(),
            ["scheduled", "scheduled", "scheduled", "deferred"]
        );
        h.defer.set(false);
        assert_eq!(h.ops.wait_sync(&h).now_or_never(), Some(Ok(())));
        assert_eq!(&h.calls.borrow()[4..], ["connect", "push", "recover"]);
    }

    #[test]
    fn manual_sync_bypasses_backoff_and_clears_retry_after_success() {
        let h = Host::default();
        h.start();
        assert_eq!(h.ops.wait_sync(&h).now_or_never(), Some(Ok(())));
        assert!(h.ops.timers.armed(Timer::SyncRetry));
        assert_eq!(*h.timers.borrow(), [100.]);
        h.calls.borrow_mut().clear();
        assert_eq!(h.ops.wait_sync(&h).now_or_never(), Some(Ok(())));
        assert!(h.calls.borrow().is_empty());
        h.can_resolve.set(true);
        h.defer.set(true);
        assert_eq!(h.ops.sync_now(&h).now_or_never(), Some(Ok(true)));
        assert!(!h.ops.timers.armed(Timer::SyncRetry));
        assert_eq!(
            *h.calls.borrow(),
            ["scheduled", "connect", "pull", "push", "recover"]
        );
    }

    #[test]
    fn restart_and_shutdown_wait_for_the_previous_write() {
        let h = Host::default();
        h.ops.schedule.borrow_mut().start().unwrap();
        h.pause.set(true);
        let mut old = Box::pin(h.ops.request_pull(&h));
        assert!(old.as_mut().now_or_never().is_none());
        h.ops.stop_sync();
        h.ops.schedule.borrow_mut().start().unwrap();
        let mut next = Box::pin(h.ops.request_pull(&h));
        assert!(next.as_mut().now_or_never().is_none());
        assert_eq!(
            *h.calls.borrow(),
            ["scheduled", "connect", "pull", "scheduled"]
        );
        let mut shutdown = Box::pin(
            h.ops
                .shutdown(|| async { Ok::<_, ()>(()) }, async || Ok(())),
        );
        assert!(shutdown.as_mut().now_or_never().is_none());
        h.pause.set(false);
        assert_eq!(old.now_or_never(), Some(Ok(())));
        assert_eq!(next.now_or_never(), Some(Ok(())));
        assert_eq!(shutdown.now_or_never(), Some(Ok(())));
        assert!(!h.ops.sync_busy());
        assert_eq!(h.calls.borrow().len(), 4);
    }

    #[test]
    fn polling_tracks_enabled_sources_and_stop_cancels_all_timers() {
        let h = Host::default();
        h.polling.set(true);
        h.ops.refresh_polling(&h);
        assert!(!h.ops.timers.armed(Timer::Poll));
        h.ops.schedule.borrow_mut().start().unwrap();
        h.ops.refresh_polling(&h);
        assert!(h.ops.timers.armed(Timer::Poll));
        assert_eq!(*h.timers.borrow(), [60000.]);
        assert_eq!(
            h.ops
                .poll_sources(&h, async || h.scan().await)
                .now_or_never(),
            Some(())
        );
        h.polling.set(false);
        h.ops.refresh_polling(&h);
        assert!(!h.ops.timers.armed(Timer::Poll));
        h.ops.notify_local(&h).unwrap();
        h.ops.timers.set(&h, Timer::Reconnect, Some(20.));
        h.ops.stop_sync();
        assert!(h.timers.borrow().is_empty());
        assert_eq!(
            h.ops
                .poll_sources(&h, async || h.scan().await)
                .now_or_never(),
            Some(())
        );
        assert_eq!(*h.calls.borrow(), ["changed", "scheduled"]);
    }

    #[test]
    fn follow_up_push_keeps_waiters_until_the_last_batch() {
        let h = Host::default();
        h.live();
        h.results.borrow_mut().extend([
            PushResult {
                has_more: true,
                ..Default::default()
            },
            PushResult::default(),
        ]);
        h.pause_push_at.set(2);
        let mut first = Box::pin(h.ops.wait_sync(&h));
        let mut joined = Box::pin(h.ops.wait_sync(&h));
        assert!(first.as_mut().now_or_never().is_none());
        assert!(joined.as_mut().now_or_never().is_none());
        assert_eq!(*h.calls.borrow(), ["connect", "push", "connect", "push"]);
        h.pause_push_at.set(0);
        assert!(first.as_mut().now_or_never().is_none());
        assert!(joined.as_mut().now_or_never().is_none());
        assert_eq!(first.now_or_never(), Some(Ok(())));
        assert_eq!(joined.now_or_never(), Some(Ok(())));
        assert_eq!(h.calls.borrow().last(), Some(&"idle"));
        assert!(!h.ops.sync_busy());
    }

    #[test]
    fn failed_quota_callback_only_stops_the_original_run() {
        for restart in [false, true] {
            let h = Host::default();
            h.live();
            h.restart_in_quota.set(restart);
            h.fail_quota.set(true);
            h.results.borrow_mut().push_back(PushResult {
                stop_reason: Some(StopReason::StorageQuotaExceeded),
                ..Default::default()
            });
            h.run();
            assert!(h.calls.borrow().contains(&"quota"));
            assert_eq!(h.calls.borrow().contains(&"stopped"), !restart);
            assert_eq!(h.ops.schedule.borrow().active(), restart);
            assert!(!h.ops.timers.armed(Timer::SyncRetry));
        }
    }

    #[test]
    fn quota_stops_once_and_an_obsolete_quota_cannot_stop_a_restart() {
        for restart in [false, true] {
            let h = Host::default();
            h.live();
            h.restart.set(restart);
            h.results.borrow_mut().push_back(PushResult {
                has_more: true,
                should_pull_after_push: true,
                stop_reason: Some(StopReason::StorageQuotaExceeded),
                ..Default::default()
            });
            h.run();
            assert_eq!(h.ops.schedule.borrow().active(), restart);
            assert_eq!(h.calls.borrow().contains(&"quota"), !restart);
            assert_eq!(h.priorities.borrow().len(), 1);
            assert!(h.timers.borrow().is_empty());
        }
    }

    #[test]
    fn trace_replays_a_real_retry_after_eviction_and_a_late_timer() {
        use sync_trace::{Divergence, Event as E, Fire, HostEvent};
        let mut expected = None;
        for enabled in [false, true] {
            let h = Host::default();
            h.live();
            h.ops.set_recording(enabled);
            let observer = h.ops.observer();
            if enabled {
                for _ in 0..sync_trace::MAX_RECORDS {
                    observer.observe(HostEvent::Recover { count: 1 });
                }
            }
            h.pull_error.set(Some("offline"));
            h.results.borrow_mut().push_back(PushResult {
                should_pull_after_push: true,
                ..Default::default()
            });
            h.run();
            let late = h.ops.timers.tick(Timer::SyncRetry);
            h.retry_now();
            assert!(h.ops.timers.accept(late).is_none());
            h.ops.change_store();
            let result = (h.calls.take(), h.retries.take(), h.priorities.take());
            if !enabled {
                assert!(h.ops.snapshot_trace().is_none());
                expected = Some(result);
                continue;
            }
            assert_eq!(expected.take(), Some(result));
            let trace = h.ops.snapshot_trace().unwrap();
            assert!(trace.dropped > 0);
            assert!(trace.records.iter().any(|r| matches!(
                r.event,
                E::Host(HostEvent::Fire {
                    outcome: Fire::Superseded,
                    ..
                })
            )));
            assert_eq!(trace.records.back().unwrap().event, E::ReplaceStore);
            assert!(crate::driver::replay(&trace).unwrap().decisions > 10);
            for change_output in [false, true] {
                let mut damaged = trace.clone();
                let record = damaged
                    .records
                    .iter_mut()
                    .find(|r| matches!(r.event, E::Retry { .. }))
                    .unwrap();
                let seq = record.seq;
                if change_output {
                    let E::Retry { plan, .. } = &mut record.event else {
                        unreachable!()
                    };
                    *plan = sync_trace::RetryPlan::Wait;
                } else {
                    record.after.control.reconnect += 1;
                }
                assert!(
                    matches!(crate::driver::replay(&damaged), Err(Divergence::Decision { expected, .. }) if expected.seq == seq)
                );
            }
            h.ops.set_recording(false);
            h.ops.set_recording(true);
            observer.observe(HostEvent::Recover { count: 42 });
            assert_eq!(h.ops.snapshot_trace().unwrap().end, 0);
        }
    }

    #[test]
    fn trace_rotates_between_a_pull_and_its_follow_up_push() {
        let h = Host::default();
        let run = h.start();
        h.ops.schedule.borrow_mut().queue(Work::Pull);
        h.pause.set(true);
        h.results.borrow_mut().push_back(PushResult::default());
        let mut work = Box::pin(drain(&h.ops, run, &h));
        assert!(work.as_mut().now_or_never().is_none());
        h.ops.set_recording(true);
        h.pause.set(false);
        assert_eq!(work.now_or_never(), Some(Ok(())));
        let trace = h.ops.snapshot_trace().unwrap();
        assert_eq!(
            trace.initial.control.issued,
            Some(sync_trace::TurnWorker::Pull)
        );
        let dispatches: Vec<_> = trace
            .records
            .iter()
            .filter_map(|r| match r.event {
                sync_trace::Event::Host(sync_trace::HostEvent::Dispatch { delivery }) => {
                    Some(delivery)
                }
                _ => None,
            })
            .collect();
        assert_eq!(dispatches, [2]);
        crate::driver::replay(&trace).unwrap();
    }

    #[test]
    fn trace_preserves_save_equality_and_priority_without_names() {
        use sync_trace::{Event as E, Input, Requeue};
        let host = Host::default();
        host.live();
        let mut s = host.ops.schedule.borrow_mut();
        let run = s.status().generation;
        s.queue(Work::Pull);
        assert_eq!(s.begin_batch(run), Some(Action::Pull));
        for i in 0..33 {
            s.saved(&format!("private-{i}"));
        }
        drop(s);
        host.ops.set_recording(true);
        let mut s = host.ops.schedule.borrow_mut();
        s.saved("private-1");
        s.saved("private-0");
        s.saved("private-0");
        assert!(s.pause_for_saves());
        assert_eq!(s.take_saves().len(), 32);
        s.engine
            .requeue(Requeue::Explicit, Some(vec!["secret-owner".into()]));
        assert!(matches!(s.begin_batch(run), Some(Action::Push { .. })));
        let delivery = s.engine.issued();
        s.engine.failed(delivery, Some(Kind::CommitRejected), 0);
        s.engine.handshake();
        s.engine
            .reconnect(run, (Some(0.5), Some(f64::INFINITY)).into());
        drop(s);
        let trace = host.ops.snapshot_trace().unwrap();
        let slots: Vec<_> = trace
            .records
            .iter()
            .filter_map(|r| match r.event {
                E::Observe {
                    input: Input::Saved { matching_slot },
                    ..
                } => Some(matching_slot),
                _ => None,
            })
            .collect();
        assert_eq!(slots, [Some(0), None, Some(31)]);
        let encoded = serde_json::to_string(&trace).unwrap();
        assert!(!encoded.contains("private") && !encoded.contains("secret-owner"));
        crate::driver::replay(&trace).unwrap();
    }

    #[test]
    fn periodic_transfer_changes_escalate_without_a_retry_timer() {
        let h = Host::default();
        h.live();
        h.defer.set(true);
        for attempt in 0..4 {
            if attempt == 2 {
                // Replay must also work when recording starts partway through a streak.
                h.ops.set_recording(true);
            }
            h.pull_error.set(Some("changed transfer"));
            assert_eq!(h.ops.sync_now(&h).now_or_never(), Some(Ok(false)));
            assert_eq!(h.calls.take().contains(&"changed transfer"), attempt == 3);
            assert!(!h.ops.timers.armed(Timer::SyncRetry));
        }
        crate::driver::replay(&h.ops.snapshot_trace().unwrap()).unwrap();
    }

    #[test]
    fn unrelated_retries_do_not_escalate_a_new_transfer_change() {
        let h = Host::default();
        h.live();
        for error in [
            "changed transfer",
            "changed transfer",
            "offline",
            "changed transfer",
        ] {
            h.pull_error.set(Some(error));
            assert_eq!(h.ops.sync_now(&h).now_or_never(), Some(Ok(false)));
            assert_eq!(h.calls.take().contains(&error), error == "offline");
            h.ops.timers.set(&h, Timer::SyncRetry, None);
        }
        assert_eq!(h.retries.borrow().last(), Some(&(4, 500.)));
    }

    #[test]
    fn changed_transfers_retry_quietly_until_stalled_and_reset_after_success() {
        let h = Host::default();
        h.live();
        h.ops.set_recording(true);
        h.results.borrow_mut().push_back(PushResult {
            should_pull_after_push: true,
            ..Default::default()
        });
        for attempt in 0..4 {
            h.pull_error.set(Some("changed transfer"));
            if attempt == 0 {
                h.run();
            } else {
                h.retry_now();
            }
            assert_eq!(h.calls.take().contains(&"changed transfer"), attempt == 3);
        }
        assert_eq!(
            *h.retries.borrow(),
            [(1, 100.), (2, 200.), (3, 400.), (4, 500.)]
        );
        h.retry_now();
        assert_eq!(h.calls.take().last(), Some(&"idle"));
        assert_eq!(h.priorities.borrow().len(), 1);
        h.pull_error.set(Some("changed transfer"));
        assert_eq!(h.ops.request_pull(&h).now_or_never(), Some(Ok(())));
        assert!(!h.calls.borrow().contains(&"changed transfer"));
        assert_eq!(h.retries.borrow().last(), Some(&(1, 100.)));
        crate::driver::replay(&h.ops.snapshot_trace().unwrap()).unwrap();
    }

    #[test]
    fn failed_follow_up_pull_retries_only_the_pull() {
        let h = Host::default();
        h.live();
        h.pull_error.set(Some("offline"));
        h.results.borrow_mut().push_back(PushResult {
            should_pull_after_push: true,
            ..Default::default()
        });
        h.run();
        h.retry_now();
        assert_eq!(
            *h.calls.borrow(),
            [
                "connect",
                "push",
                "pull",
                "offline",
                "retry",
                "scheduled",
                "connect",
                "pull",
                "idle"
            ]
        );
    }

    #[test]
    fn stale_push_pulls_then_recovers_only_if_the_old_base_is_still_pending() {
        for resolved in [false, true] {
            let h = Host::default();
            h.live();
            h.resolve_on_pull.set(resolved);
            h.can_resolve.set(true);
            h.results
                .borrow_mut()
                .extend([stale_batch(), PushResult::default()]);
            h.run();
            let mut expected = vec!["connect", "push", "pull"];
            if !resolved {
                expected.push("recover");
            }
            expected.extend(["connect", "push", "idle"]);
            assert_eq!(*h.calls.borrow(), expected);
            assert!(h.retries.borrow().is_empty());
        }
    }

    #[test]
    fn unresolved_or_failed_recovery_preserves_backoff_across_notifications_and_other_commits() {
        for error in [None, Some("offline")] {
            let h = Host::default();
            h.live();
            h.recovery_error.set(error);
            for cursor in 100..104 {
                h.results.borrow_mut().push_back(PushResult {
                    cursor,
                    mutations_pushed: 1,
                    ..stale_batch()
                });
            }
            h.run();
            assert_eq!(h.ops.request_pull(&h).now_or_never(), Some(Ok(())));
            assert_eq!(h.ops.push_due(&h).now_or_never(), Some(Ok(())));
            assert_eq!(h.priorities.borrow().len(), 1);
            for _ in 0..3 {
                h.retry_now();
            }
            assert_eq!(
                *h.retries.borrow(),
                [(1, 100.), (2, 200.), (3, 400.), (4, 500.)]
            );
            assert!(!h.calls.borrow().contains(&"idle"));
            assert!(h.ops.schedule.borrow().status().pending_push);
            h.recovery_error.set(None);
            h.can_resolve.set(true);
            h.results
                .borrow_mut()
                .extend([stale_batch(), PushResult::default()]);
            h.retry_now();
            assert_eq!(h.calls.borrow().last(), Some(&"idle"));
            assert!(h.timers.borrow().is_empty());
        }
    }

    #[test]
    fn recovery_dependency_stays_first_until_resolved() {
        let h = Host::default();
        h.live();
        h.results.borrow_mut().extend([
            stale_batch(),
            stale_batch(),
            stale_batch(),
            stale_batch(),
            PushResult::default(),
        ]);
        h.run();
        h.recovery_error.set(Some("dependency"));
        h.retry_now();
        h.retry_now();
        assert_eq!(*h.retries.borrow(), [(1, 100.), (2, 200.), (3, 400.)]);
        h.recovery_error.set(None);
        h.can_resolve.set(true);
        h.retry_now();
        let priorities = h.priorities.borrow();
        assert_eq!(priorities[2], ["owner"]);
        assert_eq!(priorities[3], ["owner"]);
        assert_eq!(h.calls.borrow().last(), Some(&"idle"));
        assert!(h.timers.borrow().is_empty());
    }
}

#[test]
fn a_paused_pull_resumes_after_one_foreground_push_or_a_failed_attempt() {
    for retry in [false, true] {
        let mut s = Schedule::default();
        s.start().unwrap();
        let run = s.status().generation;
        s.queue(Work::Pull);
        assert_eq!(s.begin_batch(run), Some(Action::Pull));
        assert!(!s.pause_for_saves());
        s.saved("saved.md");
        s.saved("saved.md");
        assert!(s.pause_for_saves());
        assert_eq!(
            s.advance_batch(run, Completed::Pull),
            Some(Action::Push {
                priority_entry_ids: vec![]
            })
        );
        assert!(!s.should_yield_push(run));
        assert_eq!(s.take_saves(), ["saved.md"]);
        if retry {
            s.engine.requeue(sync_trace::Requeue::Explicit, None);
        } else {
            assert_eq!(
                s.advance_batch(
                    run,
                    Completed::Push {
                        has_more: true,
                        should_pull_after_push: false,
                        stop_reason: None,
                    }
                ),
                None
            );
        }
        assert!(!s.pull_paused());
        assert_eq!(s.begin_batch(run), Some(Action::Pull));
        s.saved("old.md");
        s.stop();
        assert!(!s.has_saves());
    }
}
