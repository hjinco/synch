use super::*;
use crate::scheduler::errors::{FailureHost, Kind, Stopped};
use crate::{
    scheduler::{Driver, Event, PushResult, Retry},
    test_support::Gate,
};
use futures_util::FutureExt;
use std::{
    cell::{Cell, RefCell},
    rc::Rc,
};

type Result<T = ()> = std::result::Result<T, &'static str>;

fn run<T>(work: impl Future<Output = Result<T>>) -> T {
    work.now_or_never()
        .expect("unexpected pending work")
        .unwrap()
}

#[derive(Default)]
struct Host {
    calls: RefCell<Vec<&'static str>>,
    retries: RefCell<Vec<(u32, f64)>>,
    debounce: Option<f64>,
    deferred: Cell<bool>,
    notifications: Cell<usize>,
    restart_on_notification: RefCell<Option<Rc<Scheduler>>>,
    switch_on_cancel: RefCell<Option<Rc<Scheduler>>>,
    switch_on_notification: RefCell<Option<Rc<Scheduler>>>,
    restart_on_classify: RefCell<Option<Rc<Scheduler>>>,
    restart_on_delay: RefCell<Option<Rc<Scheduler>>>,
    offline: Cell<bool>,
    fail_push: Cell<bool>,
    fail_pull: Cell<bool>,
    paused: Cell<bool>,
    connect: Gate,
    scan: Gate,
    pull: Gate,
    push: Gate,
}
impl Host {
    fn log(&self, event: &'static str) {
        self.calls.borrow_mut().push(event)
    }
}
impl Clock for Host {
    fn schedule(&self, _: crate::scheduler::Tick) -> crate::scheduler::CancelTimer {
        let switch = self.switch_on_cancel.take();
        Box::new(move || {
            if let Some(ops) = switch {
                ops.change_store();
            }
        })
    }
}
impl Host {
    async fn scan(&self) -> Result<Option<lifecycle::Changes>> {
        self.log("scan");
        self.scan.wait().await;
        Ok(Some(lifecycle::Changes {
            deferred_reads: false,
            upserts: 0,
            deletes: 1,
        }))
    }
}
impl Control for Host {
    type Error = &'static str;
    fn debounce(&self) -> Option<f64> {
        self.debounce
    }
    fn delays(&self) -> (Option<f64>, Option<f64>) {
        if let Some(ops) = self.restart_on_delay.take() {
            ops.stop_sync();
            start(&ops);
        }
        (None, None)
    }
    fn local_queued(&self) -> Result {
        self.notifications.set(self.notifications.get() + 1);
        if let Some(ops) = self.restart_on_notification.take() {
            ops.stop_sync();
            start(&ops);
        }
        if let Some(ops) = self.switch_on_notification.take() {
            ops.change_store();
        }
        Ok(())
    }
    fn defer(&self) -> bool {
        self.deferred.get()
    }
    fn scheduled(&self, deferred: bool) -> Result {
        if deferred {
            self.log("deferred")
        }
        Ok(())
    }
    fn idle(&self) -> Result {
        self.log("idle");
        Ok(())
    }
    fn polling(&self) -> bool {
        true
    }
    fn ready_to_poll(&self) -> bool {
        !self.offline.get()
    }

    fn changed(&self) {
        self.log("changed")
    }
    fn scan_error(&self, error: Self::Error) {
        self.log(error)
    }
}
impl FailureHost<&'static str> for Host {
    fn classify(&self, _: &&'static str) -> Result<Option<Kind>> {
        if let Some(ops) = self.restart_on_classify.take() {
            ops.stop_sync();
            start(&ops);
            return Ok(Some(Kind::Paused));
        }
        Ok(self.paused.get().then_some(Kind::Paused))
    }
    fn stop_active(&self) -> Result<bool> {
        unreachable!()
    }
    fn surface(&self, error: &&'static str) -> Result<()> {
        self.log(error);
        Ok(())
    }
    fn stopped(&self, _: Stopped<'_, &'static str>) -> Result<()> {
        unreachable!()
    }
    fn unavailable(&self, _: &&'static str) -> Result<()> {
        unreachable!()
    }
}
impl Driver for Host {
    type Session = ();
    async fn connect(&self) -> Result<Option<()>> {
        self.connect.wait().await;
        Ok((!self.offline.get()).then_some(()))
    }
    async fn pull(&self, _: &()) -> Result {
        self.log("pull");
        self.pull.wait().await;
        if self.fail_pull.get() {
            Err("pull failed")
        } else {
            Ok(())
        }
    }
    async fn push(&self, _: &(), _: u64, priority: Vec<String>) -> Result<PushResult> {
        assert!(priority.is_empty());
        self.log("push");
        self.push.wait().await;
        if self.fail_push.get() {
            Err("push failed")
        } else {
            Ok(PushResult::default())
        }
    }
    async fn quota(&self) -> Result {
        unreachable!()
    }
    async fn base(&self, _: &(), _: &str) -> Result<Option<u64>> {
        unreachable!()
    }
    async fn deferred(&self, _: &(), _: &str) -> Result<bool> {
        unreachable!()
    }
    async fn recover(&self, _: &(), _: Vec<String>) -> Result {
        unreachable!()
    }
    fn stale(&self) -> Self::Error {
        unreachable!()
    }
}
impl Runtime for Host {
    fn retry(&self, retry: Retry) -> Result {
        self.retries
            .borrow_mut()
            .push((retry.attempt, retry.delay_ms));
        Ok(())
    }
}
fn start(ops: &Scheduler) {
    let mut schedule = ops.schedule.borrow_mut();
    schedule.start().unwrap();
    schedule.dispatch(Event::Connected);
}
fn setup() -> (Scheduler, Host) {
    let ops = Scheduler::default();
    start(&ops);
    (ops, Host::default())
}

#[test]
fn a_note_counts_local_processing_time_toward_the_quiet_interval() {
    for (elapsed, delay) in [(0., 100.), (40., 60.), (100., 0.), (200., 0.), (-5., 100.)] {
        let (ops, io) = setup();
        ops.notify_after(&io, elapsed).unwrap();
        assert_eq!(ops.timers.delay(Timer::Push), Some(delay));
    }
}

#[test]
fn explicit_host_delay_is_preserved_even_after_a_slow_read() {
    let (ops, mut io) = setup();
    io.debounce = Some(250.);
    ops.notify_after(&io, 120.).unwrap();
    assert_eq!(ops.timers.delay(Timer::Push), Some(250.));
}

#[test]
fn a_second_watcher_restarts_the_full_quiet_interval() {
    let (ops, io) = setup();
    ops.notify_after(&io, 75.).unwrap();
    let first = ops.timers.tick(Timer::Push);
    assert_eq!(first.delay(), 25.);
    ops.notify_after(&io, 10.).unwrap();
    assert!(ops.timers.accept(first).is_none());
    assert_eq!(ops.timers.delay(Timer::Push), Some(100.));
    let tick = ops.timers.tick(Timer::Push);
    assert_eq!(ops.timers.accept(tick), Some(Timer::Push));
    run(ops.push_due(&io));
    assert_eq!(io.calls.take(), ["push", "idle"]);
}

#[test]
fn backlog_and_retry_keep_the_normal_watcher_delay() {
    let (ops, io) = setup();
    let first = ops.local.reserve();
    let next = ops.local.reserve();
    ops.notify_after(&io, 10.).unwrap();
    assert_eq!(ops.timers.delay(Timer::Push), Some(100.));
    drop((first, next));
    ops.timers.cancel(Timer::Push);
    ops.timers.set(&io, Timer::SyncRetry, Some(500.));
    ops.notify_after(&io, 250.).unwrap();
    assert_eq!(ops.timers.delay(Timer::Push), Some(100.));
    assert_eq!(ops.timers.delay(Timer::SyncRetry), Some(500.));
}

#[test]
fn repeated_local_changes_schedule_one_push_without_a_pull() {
    let (ops, io) = setup();
    assert!(!ops.sync_busy());
    for _ in 0..2 {
        ops.notify_local(&io).unwrap();
        assert_eq!(ops.timers.delay(Timer::Push), Some(100.));
        assert!(io.calls.borrow().is_empty());
    }
    ops.timers.set(&io, Timer::Push, None);
    run(ops.push_due(&io));
    assert_eq!(io.calls.take(), ["push", "idle"]);
    assert!(!ops.sync_busy());
    assert!(!ops.timers.armed(Timer::Push));
}

#[test]
fn a_pull_waits_to_report_idle_until_the_debounced_push_finishes() {
    let (ops, io) = setup();
    ops.notify_local(&io).unwrap();
    assert_eq!(ops.timers.delay(Timer::Push), Some(100.));
    run(ops.request_pull(&io));
    assert_eq!(io.calls.take(), ["pull"]);
    ops.timers.set(&io, Timer::Push, None);
    run(ops.push_due(&io));
    assert_eq!(io.calls.take(), ["push", "idle"]);
}

#[test]
fn manual_sync_consumes_the_debounce_and_waits_for_both_directions() {
    let (ops, io) = setup();
    ops.notify_local(&io).unwrap();
    io.push.close();
    let mut sync = std::pin::pin!(ops.sync_now(&io));
    assert!(sync.as_mut().now_or_never().is_none());
    assert!(!ops.timers.armed(Timer::Push));
    assert_eq!(io.calls.take(), ["pull", "push"]);
    assert!(ops.sync_busy());
    io.push.open();
    assert!(run(sync));
    assert_eq!(io.calls.take(), ["idle"]);
    assert!(!ops.sync_busy());
}

#[test]
fn flush_waits_for_the_event_that_arms_the_timer() {
    let (ops, io) = setup();
    let event = ops.local.reserve();
    let mut flush = std::pin::pin!(ops.flush_and_wait(&io));
    assert!(flush.as_mut().now_or_never().is_none());
    ops.notify_local(&io).unwrap();
    drop(event);
    run(flush);
    run(ops.wait_sync(&io));
    assert_eq!(io.calls.take(), ["push", "idle"]);
    assert!(!ops.timers.armed(Timer::Push));
}

#[test]
fn periodic_work_waits_for_manual_sync_and_waiters_join_without_repeating_it() {
    let (ops, io) = setup();
    io.deferred.set(true);
    ops.notify_local(&io).unwrap();
    run(ops.flush_and_wait(&io));
    assert_eq!(io.calls.take(), ["deferred"]);
    assert!(!ops.sync_busy());
    assert!(!ops.timers.armed(Timer::Push));
    run(ops.request_pull(&io));
    assert_eq!(io.calls.take(), ["deferred"]);
    assert!(!ops.sync_busy());
    io.push.close();
    let mut sync = std::pin::pin!(ops.sync_now(&io));
    assert!(sync.as_mut().now_or_never().is_none());
    let mut wait = std::pin::pin!(ops.wait_sync(&io));
    assert!(wait.as_mut().now_or_never().is_none());
    io.push.open();
    assert!(run(sync));
    run(wait);
    assert_eq!(io.calls.take(), ["pull", "push", "idle"]);
}

#[test]
fn failed_periodic_work_stays_pending_without_a_retry_timer() {
    let (ops, io) = setup();
    io.deferred.set(true);
    io.fail_push.set(true);
    assert!(!run(ops.sync_now(&io)));
    run(ops.wait_sync(&io));
    assert_eq!(io.calls.take(), ["pull", "push", "push failed", "deferred"]);
    assert!(!ops.timers.armed(Timer::SyncRetry));
    assert!(ops.schedule.borrow().status().pending_push);
    io.fail_push.set(false);
    assert!(run(ops.sync_now(&io)));
    assert_eq!(io.calls.take(), ["pull", "push", "idle"]);
}

#[test]
fn retry_caps_the_delay_keeps_new_work_and_resets_after_success() {
    let (ops, io) = setup();
    io.fail_push.set(true);
    run(ops.push_due(&io));
    run(ops.request_pull(&io));
    assert_eq!(io.calls.take(), ["push", "push failed"]);
    let delays = [1000., 2000., 4000., 8000., 16000., 30000., 30000.];
    for (index, delay) in delays.into_iter().enumerate() {
        assert_eq!(ops.timers.delay(Timer::SyncRetry), Some(delay));
        ops.timers.set(&io, Timer::SyncRetry, None);
        assert_eq!(io.retries.borrow()[index], (index as u32 + 1, delay));
        io.fail_push.set(index + 1 < delays.len());
        run(ops.retry_due(&io));
    }
    let calls = io.calls.take();
    assert_eq!(calls.first(), Some(&"pull"));
    assert_eq!(calls.iter().filter(|c| **c == "pull").count(), 1);
    assert_eq!(calls.last(), Some(&"idle"));
    assert!(!ops.timers.armed(Timer::SyncRetry));
    io.fail_push.set(true);
    run(ops.push_due(&io));
    assert_eq!(io.retries.borrow().last(), Some(&(1, 1000.)));
}

#[test]
fn a_pull_queued_while_opening_the_replacement_socket_runs_after_the_current_drain() {
    let (ops, io) = setup();
    io.connect.close();
    let mut syncing = std::pin::pin!(ops.sync_now(&io));
    assert!(syncing.as_mut().now_or_never().is_none());
    let mut pull = std::pin::pin!(ops.request_pull(&io));
    assert!(pull.as_mut().now_or_never().is_none());
    io.connect.open();
    assert!(run(syncing));
    run(pull);
    assert_eq!(io.calls.take(), ["pull", "push", "pull", "idle"]);
    assert!(ops.timers.is_empty());
}

#[test]
fn reconnect_owns_the_retry_and_resumes_both_directions() {
    let (ops, io) = setup();
    io.offline.set(true);
    ops.timers.set(&io, Timer::Reconnect, Some(500.));
    run(ops.request_pull(&io));
    run(ops.push_due(&io));
    let status = ops.schedule.borrow().status();
    assert!(status.pending_pull && status.pending_push);
    assert!(!ops.timers.armed(Timer::SyncRetry));
    assert!(io.calls.borrow().is_empty());
    io.offline.set(false);
    ops.timers.set(&io, Timer::Reconnect, None);
    run(ops.connected(&io));
    assert_eq!(io.calls.take(), ["pull", "push", "idle"]);
}

#[test]
fn stopping_during_pull_cancels_push_and_a_restart_waits_for_the_old_drain() {
    for (restart, failed) in [(false, false), (true, false), (true, true)] {
        let (ops, io) = setup();
        io.pull.close();
        let mut old = std::pin::pin!(ops.sync_now(&io));
        assert!(old.as_mut().now_or_never().is_none());
        ops.notify_local(&io).unwrap();
        ops.stop_sync();
        assert!(ops.timers.is_empty());
        if restart {
            start(&ops);
        }
        let mut next = std::pin::pin!(ops.sync_now(&io));
        assert_eq!(
            next.as_mut().now_or_never(),
            if restart { None } else { Some(Ok(false)) }
        );
        assert_eq!(io.calls.take(), ["pull"]);
        io.fail_pull.set(failed);
        io.pull.open();
        assert!(!run(old));
        io.fail_pull.set(false);
        if restart {
            assert!(run(next));
            assert_eq!(io.calls.take(), ["pull", "push", "idle"]);
        } else {
            assert!(io.calls.borrow().is_empty());
        }
        assert!(io.retries.borrow().is_empty());
    }
}

#[test]
fn polling_skips_offline_and_overlapping_scans_and_discards_a_late_result() {
    let (ops, io) = setup();
    ops.refresh_polling(&io);
    assert_eq!(ops.timers.delay(Timer::Poll), Some(60_000.));
    io.offline.set(true);
    ops.poll_sources(&io, async || io.scan().await)
        .now_or_never()
        .unwrap();
    assert!(io.calls.borrow().is_empty());
    io.offline.set(false);
    io.scan.close();
    let mut scan = std::pin::pin!(ops.poll_sources(&io, async || io.scan().await));
    assert!(scan.as_mut().now_or_never().is_none());
    ops.poll_sources(&io, async || io.scan().await)
        .now_or_never()
        .unwrap();
    assert_eq!(io.calls.take(), ["scan"]);
    ops.stop_sync();
    assert!(!ops.timers.armed(Timer::Poll));
    start(&ops);
    io.scan.open();
    scan.now_or_never().unwrap();
    assert!(io.calls.borrow().is_empty());
    ops.poll_sources(&io, async || io.scan().await)
        .now_or_never()
        .unwrap();
    assert_eq!(io.calls.take(), ["scan", "changed"]);
}

#[test]
fn manual_sync_bypasses_an_armed_retry_and_cancels_it_after_success() {
    let (ops, io) = setup();
    io.fail_push.set(true);
    run(ops.push_due(&io));
    assert!(ops.timers.armed(Timer::SyncRetry));
    assert_eq!(io.calls.take(), ["push", "push failed"]);
    io.fail_push.set(false);
    assert!(run(ops.sync_now(&io)));
    assert!(!ops.timers.armed(Timer::SyncRetry));
    run(ops.retry_due(&io));
    assert_eq!(io.calls.take(), ["pull", "push", "idle"]);
}

#[test]
fn flushing_twice_joins_one_push_and_releases_all_waiters_after_completion() {
    let (ops, io) = setup();
    ops.notify_local(&io).unwrap();
    ops.notify_local(&io).unwrap();
    io.push.close();
    let mut first = std::pin::pin!(ops.flush_and_wait(&io));
    assert!(first.as_mut().now_or_never().is_none());
    assert!(!ops.timers.armed(Timer::Push));
    let mut second = std::pin::pin!(ops.flush_and_wait(&io));
    let mut waiter = std::pin::pin!(ops.wait_sync(&io));
    assert!(second.as_mut().now_or_never().is_none());
    assert!(waiter.as_mut().now_or_never().is_none());
    assert!(ops.sync_busy());
    assert_eq!(io.calls.take(), ["push"]);
    io.push.open();
    // Each caller finishes its drain, then waits behind the other queued drains.
    assert!(first.as_mut().now_or_never().is_none());
    assert!(second.as_mut().now_or_never().is_none());
    assert!(waiter.as_mut().now_or_never().is_none());
    run(first);
    run(second);
    run(waiter);
    assert!(!ops.sync_busy());
    assert_eq!(io.calls.take(), ["idle"]);
}

#[test]
fn late_push_results_cannot_report_errors_or_arm_retries_in_a_new_run() {
    for failed in [false, true] {
        let (ops, io) = setup();
        io.push.close();
        let mut old = std::pin::pin!(ops.sync_now(&io));
        assert!(old.as_mut().now_or_never().is_none());
        assert_eq!(io.calls.take(), ["pull", "push"]);
        ops.stop_sync();
        start(&ops);
        let mut next = std::pin::pin!(ops.sync_now(&io));
        assert!(next.as_mut().now_or_never().is_none());
        io.fail_push.set(failed);
        io.push.open();
        assert!(!run(old));
        io.fail_push.set(false);
        assert!(run(next));
        assert_eq!(io.calls.take(), ["pull", "push", "idle"]);
        assert!(io.retries.borrow().is_empty());
        assert!(!ops.timers.armed(Timer::SyncRetry));
    }
}

#[test]
fn stopping_during_backoff_cancels_old_work_and_resets_the_next_delay() {
    let (ops, io) = setup();
    io.fail_push.set(true);
    run(ops.push_due(&io));
    assert_eq!(ops.timers.delay(Timer::SyncRetry), Some(1000.));
    ops.timers.set(&io, Timer::SyncRetry, None);
    run(ops.retry_due(&io));
    assert_eq!(ops.timers.delay(Timer::SyncRetry), Some(2000.));
    ops.stop_sync();
    assert!(!ops.timers.armed(Timer::SyncRetry));
    start(&ops);
    io.calls.take();
    run(ops.retry_due(&io));
    assert!(io.calls.borrow().is_empty());
    run(ops.push_due(&io));
    assert_eq!(ops.timers.delay(Timer::SyncRetry), Some(1000.));
    assert_eq!(io.retries.borrow().last(), Some(&(1, 1000.)));
}

#[test]
fn local_callbacks_run_while_stopped_but_cannot_schedule_for_a_replacement_store() {
    let ops = Rc::new(Scheduler::default());
    let io = Host::default();
    ops.notify_local(&io).unwrap();
    assert_eq!(io.notifications.get(), 1);
    assert!(!ops.timers.armed(Timer::Push));
    start(&ops);
    io.switch_on_notification.replace(Some(ops.clone()));
    ops.notify_local(&io).unwrap();
    assert_eq!(io.notifications.get(), 2);
    assert!(!ops.timers.armed(Timer::Push));
    ops.schedule.borrow_mut().dispose();
    ops.notify_local(&io).unwrap();
    assert_eq!(io.notifications.get(), 2);
}

#[test]
fn host_callbacks_cannot_stop_or_schedule_retries_for_a_restarted_run() {
    for classify in [true, false] {
        let (ops, io) = setup();
        let ops = Rc::new(ops);
        let hook = if classify {
            &io.restart_on_classify
        } else {
            &io.restart_on_delay
        };
        hook.replace(Some(ops.clone()));
        io.fail_push.set(true);
        run(ops.push_due(&io));
        assert!(hook.borrow().is_none());
        assert!(ops.schedule.borrow().active());
        assert!(!ops.timers.armed(Timer::SyncRetry));
        assert!(io.retries.borrow().is_empty());
        io.fail_push.set(false);
        assert!(run(ops.sync_now(&io)));
    }
}

#[test]
fn replacing_a_vault_retires_its_batch_before_handling_a_late_result() {
    for failed in [false, true] {
        let (ops, io) = setup();
        io.pull.close();
        let mut old = std::pin::pin!(ops.sync_now(&io));
        assert!(old.as_mut().now_or_never().is_none());

        ops.notify_local(&io).unwrap();
        ops.timers.set(&io, Timer::SyncRetry, Some(500.));
        ops.change_store();
        assert!(ops.schedule.borrow().needs_handshake());
        ops.schedule.borrow_mut().dispatch(Event::Connected);
        assert!(!ops.timers.armed(Timer::Push));
        assert!(!ops.timers.armed(Timer::SyncRetry));
        let mut next = std::pin::pin!(ops.push_due(&io));
        assert!(next.as_mut().now_or_never().is_none());
        io.fail_pull.set(failed);
        io.paused.set(true);
        io.pull.open();
        assert!(!run(old));
        assert_eq!(io.calls.take(), ["pull"]);
        run(next);
        assert_eq!(io.calls.take(), ["push", "idle"]);
        assert!(ops.active());
        assert!(io.retries.borrow().is_empty());
    }
}

#[test]
fn local_notification_and_debounce_cancellation_cannot_enqueue_stale_work() {
    let (ops, io) = setup();
    let ops = Rc::new(ops);
    io.restart_on_notification.replace(Some(ops.clone()));
    ops.notify_local(&io).unwrap();
    assert!(!ops.timers.armed(Timer::Push));
    io.switch_on_cancel.replace(Some(ops.clone()));
    ops.notify_local(&io).unwrap();
    assert!(ops.timers.armed(Timer::Push));
    ops.flush_push(&io).unwrap();
    assert!(!ops.pending_work());
}

#[test]
fn a_save_while_manual_sync_is_finishing_prevents_premature_completion() {
    let (ops, io) = setup();
    io.push.close();
    let mut sync = std::pin::pin!(ops.sync_now(&io));
    assert!(sync.as_mut().now_or_never().is_none());
    let mut ticks = Vec::new();
    for _ in 0..2 {
        ops.notify_local(&io).unwrap();
        ticks.push(ops.timers.tick(Timer::Push));
    }
    io.push.open();
    assert!(!run(sync));
    assert_eq!(io.calls.take(), ["pull", "push"]);
    assert!(ops.timers.accept(ticks[0].clone()).is_none());
    let timer = ops.timers.accept(ticks[1].clone()).unwrap();
    run(ops.respond(&io, ops.timer_fired(timer)));
    assert_eq!(io.calls.take(), ["push", "idle"]);
    assert!(ops.timers.accept(ticks[1].clone()).is_none());
}

#[test]
fn independent_vaults_never_share_an_equal_timer_registration() {
    let (left, a) = setup();
    let (right, b) = setup();
    left.notify_local(&a).unwrap();
    right.notify_local(&b).unwrap();
    let tick = left.timers.tick(Timer::Push);
    assert!(right.timers.accept(tick.clone()).is_none());
    assert_eq!(left.timers.accept(tick), Some(Timer::Push));
    assert!(right.timers.armed(Timer::Push));
}

#[test]
fn a_watcher_already_hashing_blocks_completion_without_holding_the_drain() {
    for changed in [true, false] {
        let (ops, io) = setup();
        io.push.close();
        let mut sync = Box::pin(ops.sync_now(&io));
        assert!(sync.as_mut().now_or_never().is_none());
        let hashing = ops.local.reserve();
        io.push.open();
        assert!(sync.as_mut().now_or_never().is_none());
        assert_eq!(io.calls.take(), ["pull", "push"]);
        assert!(!ops.sync_busy());
        if changed {
            ops.notify_local(&io).unwrap();
        }
        drop(hashing);
        assert_eq!(run(sync), !changed);
        if changed {
            assert!(io.calls.take().is_empty());
            assert!(ops.timers.armed(Timer::Push));
        } else {
            assert_eq!(io.calls.take(), ["idle"]);
        }
    }
}

#[test]
fn a_deferred_scan_keeps_ready_and_transfer_status_pending_until_a_clean_scan() {
    let (ops, io) = setup();
    ops.scanned(lifecycle::Changes {
        upserts: 1,
        deletes: 0,
        deferred_reads: true,
    });
    run(ops.connected(&io));
    assert!(!run(ops.sync_now(&io)));
    assert_eq!(io.calls.take(), ["deferred", "pull", "push", "deferred"]);
    ops.scanned(lifecycle::Changes::default());
    assert!(run(ops.sync_now(&io)));
    assert_eq!(io.calls.take(), ["pull", "push", "idle"]);
}

#[test]
fn ignored_watchers_admitted_during_idle_wait_are_rechecked_after_drain_or_connect() {
    for draining in [true, false] {
        let (ops, io) = setup();
        let mut settled = Box::pin(async {
            if draining {
                assert!(ops.sync_now(&io).await?);
            } else {
                ops.connected(&io).await?;
            }
            Ok(())
        });
        if draining {
            io.push.close();
            assert!(settled.as_mut().now_or_never().is_none());
            assert_eq!(io.calls.take(), ["pull", "push"]);
        }
        let first = ops.local.reserve();
        io.push.open();
        assert!(settled.as_mut().now_or_never().is_none());
        assert!(!ops.sync_busy());
        let second = ops.local.reserve();
        drop(first);
        assert!(settled.as_mut().now_or_never().is_none());
        assert!(io.calls.borrow().is_empty());
        drop(second);
        run(settled);
        assert_eq!(io.calls.take(), ["idle"]);
    }
}
