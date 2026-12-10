use super::*;
use crate::application::{ApplicationHost, Event};

impl ApplicationHost<Rc<replica::Server>> for Device {
    fn register_events(&self) -> Result<()> {
        self.live.events.borrow_mut().push("watch".into());
        Ok(())
    }
    async fn failure(&self, error: String, _: &'static str) -> Result<()> {
        self.live.errors.borrow_mut().push(error);
        Ok(())
    }
    fn can_sync(&self) -> bool {
        self.engine.store().is_some()
    }
    async fn scan_files_for_sync(&self) -> Result<operations::ScanResult> {
        self.live.events.borrow_mut().push("scan".into());
        self.live.scanning.wait().await;
        if self.live.fail_scan.take() {
            return Err("scan failed".into());
        }
        operations::LocalHost::queue_scan(self)?.await
    }
    fn report(&self, event: Event<'_>) -> Result<()> {
        self.live.events.borrow_mut().push(
            serde_json::to_value(event).unwrap()["type"]
                .as_str()
                .unwrap()
                .into(),
        );
        Ok(())
    }
}

#[test]
fn one_shot_reports_before_connecting_and_closes_after_upload() {
    async {
        let (a, b) = pair();
        a.edit(PATH, "from native").await;
        let result = a
            .engine
            .sync_once(&a, |_| {
                assert_eq!(a.live.opens.get(), 0);
                Ok(())
            })
            .await
            .unwrap();
        assert!(result.complete);
        assert_eq!(a.live.opens.get(), 1);
        assert!(a.engine.links.session().is_none());
        b.pull(PullMode::Scheduled).await.unwrap();
        assert_eq!(b.disk().text(PATH).as_deref(), Some("from native"));
    }
    .now_or_never()
    .unwrap()
}

#[test]
fn one_shot_does_not_transfer_after_stop_or_report_pending_work_as_complete() {
    async {
        let (a, _) = pair();
        let result = a
            .engine
            .sync_once(&a, |_| a.engine.stop(&a, true))
            .await
            .unwrap();
        assert!(!result.complete);
        assert_eq!(a.live.opens.get(), 0);
        a.edit(PATH, "pending").await;
        a.live.fail_upload.set(Some(UPLOAD_FAILED));
        let result = a.engine.sync_once(&a, |_| Ok(())).await;
        assert!(!result.is_ok_and(|r| r.complete));
        assert!(a.engine.links.session().is_none());
        assert!(a.engine.has_pending_mutations().await.unwrap());
    }
    .now_or_never()
    .unwrap()
}

fn scans(a: &Device) -> usize {
    a.live
        .events
        .borrow()
        .iter()
        .filter(|e| *e == "scan")
        .count()
}

#[test]
fn manual_requests_share_a_scan_unless_the_host_polls_files() {
    for polling in [false, true] {
        async {
            let (a, _) = pair();
            a.live.polling.set(polling);
            a.live.scanning.close();
            let mut start = Box::pin(a.engine.realtime(&a, true, false));
            assert!(start.as_mut().now_or_never().is_none());
            let mut manual = Box::pin(a.engine.realtime(&a, false, true));
            assert!(manual.as_mut().now_or_never().is_none());
            let mut again = Box::pin(a.engine.realtime(&a, false, true));
            assert!(again.as_mut().now_or_never().is_none());
            a.live.scanning.open();
            start.await.unwrap();
            manual.await.unwrap();
            again.await.unwrap();
            assert_eq!(scans(&a), if polling { 2 } else { 1 });
            assert_eq!(a.live.opens.get(), 1);
            assert!(a.engine.links.session().unwrap().watching_storage.get());
        }
        .now_or_never()
        .unwrap()
    }
}

#[test]
fn watching_registers_before_listing_and_pulls_even_on_a_clean_device() {
    async {
        let (a, b) = pair();
        b.edit(PATH, "remote").await;
        b.engine.sync_once(&b, |_| Ok(())).await.unwrap();
        a.engine.start_watching(&a).await.unwrap();
        assert_eq!(
            &a.live.events.borrow()[..3],
            ["watch", "sync_started", "scan"]
        );
        assert_eq!(a.disk().text(PATH).as_deref(), Some("remote"));
        a.engine.stop_watching(&a).await.unwrap();
        assert!(a.engine.links.session().is_none());
    }
    .now_or_never()
    .unwrap()
}

#[test]
fn watcher_merges_followups_and_stop_discards_the_queue() {
    for stop in [false, true] {
        async {
            let (a, _) = pair();
            a.live.scanning.close();
            let mut first = Box::pin(a.engine.request_reconcile(&a));
            assert!(first.as_mut().now_or_never().is_none());
            let mut next = Box::pin(a.engine.request_reconcile(&a));
            assert!(next.as_mut().now_or_never().is_none());
            let mut last = Box::pin(a.engine.request_reconcile(&a));
            assert!(last.as_mut().now_or_never().is_none());
            if stop {
                a.engine.stop(&a, true).unwrap();
            }
            let mut drained = Box::pin(a.engine.wait_rescans());
            assert!(drained.as_mut().now_or_never().is_none());
            a.live.scanning.open();
            first.await.unwrap();
            next.await.unwrap();
            last.await.unwrap();
            drained.await;
            assert_eq!(scans(&a), if stop { 1 } else { 2 });
        }
        .now_or_never()
        .unwrap()
    }
}

#[test]
fn watcher_retries_queued_changes_after_a_failed_scan() {
    async {
        let (a, _) = pair();
        a.live.fail_scan.set(true);
        a.live.scanning.close();
        let mut first = Box::pin(a.engine.request_reconcile(&a));
        assert!(first.as_mut().now_or_never().is_none());
        let mut next = Box::pin(a.engine.request_reconcile(&a));
        assert!(next.as_mut().now_or_never().is_none());
        a.live.scanning.open();
        first.await.unwrap();
        next.await.unwrap();
        assert_eq!(scans(&a), 2);
        assert_eq!(*a.live.errors.borrow(), ["scan failed"]);
    }
    .now_or_never()
    .unwrap()
}

#[test]
fn stopped_startup_cannot_open_a_connection() {
    async {
        let (a, _) = pair();
        a.live.scanning.close();
        let mut first = Box::pin(a.engine.realtime(&a, true, true));
        assert!(first.as_mut().now_or_never().is_none());
        a.engine.stop(&a, true).unwrap();
        a.live.scanning.open();
        first.await.unwrap();
        assert_eq!(a.live.opens.get(), 0);
    }
    .now_or_never()
    .unwrap()
}

#[test]
fn periodic_timer_is_rearmed_after_completion_and_ignored_after_switch() {
    async {
        let (a, _) = pair();
        a.live.interval.set(500.);
        a.engine.start_auto_sync(&a).await.unwrap();
        let tick = a.timers().tick(Timer::Periodic);
        a.engine.tick(&a, tick.clone()).await.unwrap();
        assert_eq!(scans(&a), 2);
        a.engine.tick(&a, tick).await.unwrap();
        assert_eq!(scans(&a), 2);
        let pending = a.timers().tick(Timer::Periodic);
        a.live.interval.set(0.);
        a.engine.start_auto_sync(&a).await.unwrap();
        a.engine.tick(&a, pending).await.unwrap();
        assert_eq!(scans(&a), 3);
        assert!(!a.armed(Timer::Periodic));
        assert_eq!(a.live.opens.get(), 1);
    }
    .now_or_never()
    .unwrap()
}

#[test]
fn switching_to_realtime_waits_for_the_running_periodic_scan() {
    async {
        let (a, _) = pair();
        a.live.interval.set(500.);
        a.live.scanning.close();
        let mut periodic = Box::pin(a.engine.start_auto_sync(&a));
        assert!(periodic.as_mut().now_or_never().is_none());
        a.live.interval.set(0.);
        let mut realtime = Box::pin(a.engine.start_auto_sync(&a));
        assert!(realtime.as_mut().now_or_never().is_none());
        assert_eq!(scans(&a), 1);
        a.live.scanning.open();
        periodic.await.unwrap();
        realtime.await.unwrap();
        assert_eq!(scans(&a), 2);
        assert!(!a.armed(Timer::Periodic));
    }
    .now_or_never()
    .unwrap()
}

#[test]
fn replacement_periodic_session_waits_without_reusing_the_old_scan() {
    async {
        let (a, _) = pair();
        a.live.interval.set(500.);
        a.live.scanning.close();
        let mut old = Box::pin(a.engine.sync_now(&a));
        assert!(old.as_mut().now_or_never().is_none());
        a.engine.stop(&a, true).unwrap();
        let mut next = Box::pin(a.engine.sync_now(&a));
        assert!(next.as_mut().now_or_never().is_none());
        a.live.scanning.open();
        old.await.unwrap();
        assert_eq!(a.live.opens.get(), 0);
        next.await.unwrap();
        assert_eq!(scans(&a), 2);
        assert!(a.armed(Timer::Periodic));
    }
    .now_or_never()
    .unwrap()
}

#[test]
fn later_saves_coalesce_and_manual_sync_waits_for_the_final_selection() {
    async {
        let (a, _) = pair();
        let gate = Gate::default();
        gate.close();
        let mut first = Box::pin(a.engine.update_device_file_rules(&a, async {
            a.engine.rules_changed(&a);
            gate.wait().await;
            Ok(true)
        }));
        assert!(first.as_mut().now_or_never().is_none());
        assert!(scheduler::Schedule::deferred(&a.engine.core.schedule, &a));
        let mut second = Box::pin(a.engine.update_device_file_rules(&a, async {
            a.engine.rules_changed(&a);
            Ok(true)
        }));
        assert!(second.as_mut().now_or_never().is_none());
        let mut noop = Box::pin(a.engine.update_device_file_rules(&a, async { Ok(false) }));
        assert!(noop.as_mut().now_or_never().is_none());
        let mut manual = Box::pin(a.engine.sync_now(&a));
        assert!(manual.as_mut().now_or_never().is_none());
        gate.open();
        first.await.unwrap();
        second.await.unwrap();
        noop.await.unwrap();
        assert_eq!(scans(&a), 1);
        assert!(!scheduler::Schedule::deferred(&a.engine.core.schedule, &a));
        manual.await.unwrap();
        assert_eq!(scans(&a), 2);
    }
    .now_or_never()
    .unwrap()
}

#[test]
fn disabled_or_failed_rule_save_releases_deferral_without_transfer() {
    async {
        let (a, _) = pair();
        for result in [Ok(false), Err("save failed".to_string())] {
            a.engine
                .update_device_file_rules(&a, async {
                    a.engine.rules_changed(&a);
                    result
                })
                .await
                .unwrap();
            assert!(!scheduler::Schedule::deferred(&a.engine.core.schedule, &a));
            assert_eq!(scans(&a), 0);
        }
        assert_eq!(*a.live.errors.borrow(), ["save failed"]);
    }
    .now_or_never()
    .unwrap()
}

#[test]
fn disposal_waits_for_writes_and_releases_resources_even_if_close_fails() {
    use crate::{test_support::transfers::Runtime, transfer::Driver};
    async {
        let (a, _) = pair();
        let engine = a.engine.clone();
        let write = engine.core.local.reserve();
        let calls = RefCell::new(Vec::new());
        let mut disposal = Box::pin(engine.clone().dispose(
            a,
            Driver::new(Runtime::default()),
            false,
            async |_| {
                assert!(engine.store().is_none());
                calls.borrow_mut().push("close");
                Err("close failed".into())
            },
            async || {
                calls.borrow_mut().push("release");
                Ok(())
            },
        ));
        assert!(disposal.as_mut().now_or_never().is_none());
        assert!(engine.store().is_some());
        assert!(calls.borrow().is_empty());
        drop(write);
        assert_eq!(disposal.await.unwrap_err(), "close failed");
        assert_eq!(*calls.borrow(), ["close", "release"]);
    }
    .now_or_never()
    .unwrap()
}

#[test]
fn cancelled_periodic_work_rejects_joiners_and_restores_the_timer() {
    async {
        let (a, _) = pair();
        a.live.interval.set(500.);
        a.live.scanning.close();
        let mut owner = Box::pin(a.engine.sync_now(&a));
        assert!(owner.as_mut().now_or_never().is_none());
        let mut joined = Box::pin(a.engine.sync_now(&a));
        assert!(joined.as_mut().now_or_never().is_none());
        drop(owner);
        assert_eq!(joined.await.unwrap_err(), "Sync request was cancelled.");
        assert!(a.armed(Timer::Periodic));
        a.live.scanning.open();
        a.engine
            .tick(&a, a.timers().tick(Timer::Periodic))
            .await
            .unwrap();
        assert_eq!(scans(&a), 2);
    }
    .now_or_never()
    .unwrap()
}

#[test]
fn dropping_a_rule_save_does_not_leave_realtime_transfers_deferred() {
    async {
        let (a, _) = pair();
        let mut save = Box::pin(a.engine.update_device_file_rules(&a, async {
            a.engine.rules_changed(&a);
            std::future::pending().await
        }));
        assert!(save.as_mut().now_or_never().is_none());
        assert!(scheduler::Schedule::deferred(&a.engine.core.schedule, &a));
        drop(save);
        assert!(!scheduler::Schedule::deferred(&a.engine.core.schedule, &a));
    }
    .now_or_never()
    .unwrap()
}
