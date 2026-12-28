use super::*;
use crate::runtime::StopScope;
use crate::runtime::{ApplicationHost, Event};

impl ApplicationHost<Rc<replica::Server>> for Device {
    fn register_events(&self) -> Result<()> {
        self.live.events.borrow_mut().push("watch".into());
        Ok(())
    }
    async fn failure(&self, error: String, _: &'static str) -> Result<()> {
        self.live.errors.borrow_mut().push(error);
        if self.live.fail_report.take() {
            return Err("report failed".into());
        }
        Ok(())
    }
    async fn snapshot_failures(&self, files: &[(String, String)]) -> Result<()> {
        for (path, reason) in files {
            self.live
                .errors
                .borrow_mut()
                .push(format!("{path}: {reason}"));
        }
        Ok(())
    }
    fn can_sync(&self) -> bool {
        self.live.callback("can_sync");
        self.engine.store().is_some()
    }
    fn syncing(&self) -> Result<()> {
        self.live.callback("syncing");
        Ok(())
    }
    fn scan_io(&self) -> impl crate::session::ScanHost<Error = String> + '_ {
        self.live.callback("scan_io");
        self
    }
    fn report(&self, event: Event<'_>) -> Result<()> {
        let event = serde_json::to_value(event).unwrap();
        let name = event["type"].as_str().unwrap();
        self.live.events.borrow_mut().push(name.into());
        self.live.callback(name);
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
            .sync_once(&a, |_| a.engine.stop(&a, StopScope::All))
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
fn scan_status_callback_cannot_redirect_a_reserved_scan_to_a_reopened_store() {
    crate::test_support::run_ready(async {
        let (a, _) = pair();
        a.disk().put("queued.md", "preserve this edit");
        let engine = a.engine.clone();
        a.live.callback.replace(Some(Callback {
            on: "scanning",
            run: Box::new(move || {
                let store = engine.detach_store().unwrap();
                engine.set_store(store, Default::default());
            }),
        }));
        let first = session::queue_scan(&a).unwrap();
        assert_eq!(first.await.err().as_deref(), Some("store changed"));
        assert_eq!(scans(&a), 0);
        assert!(a.vault.mutations().await.unwrap().is_empty());
        let retry = session::queue_scan(&a).unwrap().await.unwrap();
        assert_eq!(retry.files_queued_for_upsert, 1);
        assert_eq!(a.vault.mutations().await.unwrap().len(), 1);
    });
}

#[test]
fn sync_report_callback_cannot_redirect_a_manual_scan_or_publish_its_stale_result() {
    crate::test_support::run_ready(async {
        for (on, expected_scans) in [
            ("sync_started", 0),
            ("syncing", 0),
            ("scan_io", 0),
            ("sync_reconciled", 1),
        ] {
            let (a, b) = pair();
            a.disk().put("first.md", "first vault edit");
            b.disk().put("second.md", "second vault edit");
            let engine = a.engine.clone();
            let replacement = b.vault.clone();
            a.live.callback.replace(Some(Callback {
                on,
                run: Box::new(move || {
                    engine.detach_store();
                    engine.set_store(replacement, Default::default());
                }),
            }));
            let result = a
                .engine
                .sync_once(&a, |_| panic!("published a stale scan"))
                .await;
            assert_eq!(
                result.err().as_deref(),
                Some(crate::driver::SESSION_STORE_CHANGED)
            );
            assert_eq!(scans(&a), expected_scans);
            assert_eq!(a.vault.mutations().await.unwrap().len(), expected_scans);
            assert!(b.vault.mutations().await.unwrap().is_empty());
            assert_eq!(a.live.opens.get(), 0);
        }
    });
}

#[test]
fn watcher_and_poll_cannot_queue_work_for_a_store_replaced_while_opening_scan_io() {
    for polling in [false, true] {
        crate::test_support::run_ready(async {
            let (a, b) = pair();
            if polling {
                a.live.polling.set(true);
                a.start_connected().await.unwrap();
                a.live.events.take();
            }
            a.disk().put("first.md", "first vault edit");
            let engine = a.engine.clone();
            let replacement = b.vault.clone();
            a.live.callback.replace(Some(Callback {
                on: "scan_io",
                run: Box::new(move || {
                    engine.detach_store();
                    engine.set_store(replacement, Default::default());
                }),
            }));

            if polling {
                let tick = a.engine.session.scheduler.timers.tick(Timer::Poll);
                a.engine.tick(&a, tick).await.unwrap();
            } else {
                a.engine.request_reconcile(&a).await.unwrap();
            }
            assert!(a.live.callback.borrow().is_none());
            assert_eq!(scans(&a), 0);
            assert!(b.vault.mutations().await.unwrap().is_empty());
            assert!(a.live.errors.borrow().is_empty());
        });
    }
}

#[test]
fn manual_requests_share_a_scan_unless_the_host_polls_files() {
    for polling in [false, true] {
        async {
            let (a, _) = pair();
            a.live.polling.set(polling);
            a.live.scanning.close();
            let mut start = Box::pin(a.engine.start_auto_sync(&a));
            assert!(start.as_mut().now_or_never().is_none());
            let mut manual = Box::pin(a.engine.sync_now(&a));
            assert!(manual.as_mut().now_or_never().is_none());
            let mut again = Box::pin(a.engine.sync_now(&a));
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
fn startup_and_manual_sync_share_both_requests_in_either_order() {
    for manual_first in [false, true] {
        crate::test_support::run_ready(async {
            let (a, b) = pair();
            b.publish(PATH, "remote").await;
            a.live.scanning.close();
            let request = async |manual| {
                if manual {
                    a.engine.sync_now(&a).await
                } else {
                    a.engine.start_auto_sync(&a).await
                }
            };
            let mut first = Box::pin(request(manual_first));
            let mut follower = Box::pin(request(!manual_first));
            assert!(first.as_mut().now_or_never().is_none());
            assert!(follower.as_mut().now_or_never().is_none());
            a.live.scanning.open();
            first.await.unwrap();
            follower.await.unwrap();
            assert_eq!(scans(&a), 1);
            assert!(a.engine.links.session().unwrap().watching_storage.get());
            assert_eq!(a.disk().text(PATH).as_deref(), Some("remote"));
        });
    }
}

#[test]
fn cancelled_scan_is_not_joinable_while_its_followers_are_still_waiting() {
    crate::test_support::run_ready(async {
        let (a, _) = pair();
        a.live.scanning.close();
        let mut owner = Box::pin(a.engine.start_auto_sync(&a));
        assert!(owner.as_mut().now_or_never().is_none());
        let mut follower = Box::pin(a.engine.sync_now(&a));
        assert!(follower.as_mut().now_or_never().is_none());
        drop(owner);

        // A follower still holds the cancelled job until the executor polls it.
        a.live.scanning.open();
        a.engine.start_auto_sync(&a).await.unwrap();
        assert_eq!(scans(&a), 2);
        assert_eq!(follower.await.unwrap_err(), "Sync request was cancelled.");
    });
}

#[test]
fn cancelling_a_queued_listing_allows_a_fresh_followup_before_followers_resume() {
    for watcher in [false, true] {
        crate::test_support::run_ready(async {
            let (a, _) = pair();
            a.live.polling.set(true);
            a.live.scanning.close();
            let request = async || {
                if watcher {
                    a.engine.request_reconcile(&a).await
                } else {
                    a.engine.sync_now(&a).await
                }
            };
            let mut running = Box::pin(request());
            let mut queued = Box::pin(request());
            let mut follower = Box::pin(request());
            assert!(running.as_mut().now_or_never().is_none());
            assert!(queued.as_mut().now_or_never().is_none());
            assert!(follower.as_mut().now_or_never().is_none());
            drop(queued);
            let mut retry = Box::pin(request());
            assert!(retry.as_mut().now_or_never().is_none());

            a.live.scanning.open();
            running.await.unwrap();
            retry.await.unwrap();
            assert_eq!(scans(&a), 2);
            assert_eq!(follower.await.unwrap_err(), "Sync request was cancelled.");
        });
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
                a.engine.stop(&a, StopScope::All).unwrap();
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
        let mut first = Box::pin(a.engine.start_auto_sync(&a));
        assert!(first.as_mut().now_or_never().is_none());
        a.engine.stop(&a, StopScope::All).unwrap();
        a.live.scanning.open();
        first.await.unwrap();
        assert_eq!(a.live.opens.get(), 0);
    }
    .now_or_never()
    .unwrap()
}

#[test]
fn snapshot_retries_coalesce_paths_and_stop_after_four_failed_passes() {
    crate::test_support::run_ready(async {
        let a = Rc::new(pair().0);
        a.engine.start_auto_sync(&*a).await.unwrap();
        let timers = &a.engine.session.scheduler.timers;
        let defer = |device: &Device, path: &str| {
            device
                .engine
                .defer_snapshot(device, path.into(), "content".into());
        };
        defer(&a, PATH);
        defer(&a, "ready.md");
        for delay in [1000., 3000., 10000., 30000.] {
            assert_eq!(timers.delay(Timer::SnapshotRetry), Some(delay));
            assert!(!timers.armed(Timer::SyncRetry));
            assert!(a.live.errors.borrow().is_empty());
            let during = a.during_callback("scan_io", async move |device| {
                defer(&device, PATH);
                defer(&device, PATH);
            });
            a.engine
                .tick(&*a, timers.tick(Timer::SnapshotRetry))
                .await
                .unwrap();
            during.await;
        }
        assert_eq!(scans(&a), 5);
        assert!(!timers.armed(Timer::SnapshotRetry));
        assert_eq!(*a.live.errors.borrow(), [format!("{PATH}: content")]);
        a.engine.sync_now(&*a).await.unwrap();
        assert!(!a.engine.snapshots_pending());
    });
}

#[test]
fn snapshot_retries_wait_for_admission_and_restore_a_cancelled_scan() {
    crate::test_support::run_ready(async {
        let (a, _) = pair();
        a.engine.start_auto_sync(&a).await.unwrap();
        let timers = &a.engine.session.scheduler.timers;
        let retry = || a.engine.tick(&a, timers.tick(Timer::SnapshotRetry));
        a.engine.defer_snapshot(&a, PATH.into(), "listing".into());
        a.live.deferred.set(true);
        retry().await.unwrap();
        assert_eq!(scans(&a), 1);
        a.live.deferred.set(false);
        a.live.scanning.close();
        assert!(retry().now_or_never().is_none());
        assert_eq!(timers.delay(Timer::SnapshotRetry), Some(1000.));
        a.live.scanning.open();
        retry().await.unwrap();
        assert!(!timers.armed(Timer::SnapshotRetry));
        assert!(!a.engine.snapshots_pending());
    });
}

#[test]
fn snapshot_retries_cannot_cross_a_stop_store_change_or_periodic_switch() {
    crate::test_support::run_ready(async {
        let (a, _) = pair();
        a.engine.start_auto_sync(&a).await.unwrap();
        let timers = &a.engine.session.scheduler.timers;
        let schedule = || {
            a.engine.defer_snapshot(&a, PATH.into(), "listing".into());
            timers.tick(Timer::SnapshotRetry)
        };
        let ignored = async |late| {
            let before = scans(&a);
            assert!(!timers.armed(Timer::SnapshotRetry));
            assert!(!a.engine.snapshots_pending());
            a.engine.tick(&a, late).await.unwrap();
            assert_eq!(scans(&a), before);
        };

        let late = schedule();
        a.engine.stop_auto_sync(&a, StopScope::All).unwrap();
        a.engine.start_auto_sync(&a).await.unwrap();
        ignored(late).await;

        let late = schedule();
        let store = a.engine.detach_store().unwrap();
        a.engine.set_store(store, Default::default());
        ignored(late).await;

        let late = schedule();
        a.live.interval.set(500.);
        a.engine.start_auto_sync(&a).await.unwrap();
        a.engine.defer_snapshot(&a, PATH.into(), "listing".into());
        assert!(!timers.armed(Timer::SnapshotRetry));
        a.live.interval.set(0.);
        a.engine.start_auto_sync(&a).await.unwrap();
        ignored(late).await;

        let late = schedule();
        a.engine.sync_now(&a).await.unwrap();
        ignored(late).await;
    });
}

#[test]
fn periodic_timer_is_rearmed_after_completion_and_ignored_after_switch() {
    async {
        let (a, _) = pair();
        a.live.interval.set(500.);
        a.engine.start_auto_sync(&a).await.unwrap();
        let tick = a.engine.session.scheduler.timers.tick(Timer::Periodic);
        a.engine.tick(&a, tick.clone()).await.unwrap();
        assert_eq!(scans(&a), 2);
        a.engine.tick(&a, tick).await.unwrap();
        assert_eq!(scans(&a), 2);
        let pending = a.engine.session.scheduler.timers.tick(Timer::Periodic);
        a.live.interval.set(0.);
        a.engine.start_auto_sync(&a).await.unwrap();
        a.engine.tick(&a, pending).await.unwrap();
        assert_eq!(scans(&a), 3);
        assert!(!a.engine.session.scheduler.timers.armed(Timer::Periodic));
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
        assert!(!a.engine.session.scheduler.timers.armed(Timer::Periodic));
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
        a.engine.stop(&a, StopScope::All).unwrap();
        let mut next = Box::pin(a.engine.sync_now(&a));
        assert!(next.as_mut().now_or_never().is_none());
        a.live.scanning.open();
        old.await.unwrap();
        assert_eq!(a.live.opens.get(), 0);
        next.await.unwrap();
        assert_eq!(scans(&a), 2);
        assert!(a.engine.session.scheduler.timers.armed(Timer::Periodic));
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
            a.engine.rules_changed();
            gate.wait().await;
            Ok(true)
        }));
        assert!(first.as_mut().now_or_never().is_none());
        assert!(driver::Schedule::deferred(
            &a.engine.session.scheduler.schedule,
            &a
        ));
        let mut second = Box::pin(a.engine.update_device_file_rules(&a, async {
            a.engine.rules_changed();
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
        assert!(!driver::Schedule::deferred(
            &a.engine.session.scheduler.schedule,
            &a
        ));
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
                    a.engine.rules_changed();
                    result
                })
                .await
                .unwrap();
            assert!(!driver::Schedule::deferred(
                &a.engine.session.scheduler.schedule,
                &a
            ));
            assert_eq!(scans(&a), 0);
        }
        assert_eq!(*a.live.errors.borrow(), ["save failed"]);
    }
    .now_or_never()
    .unwrap()
}

#[test]
fn disposal_waits_for_writes_and_releases_resources_even_if_close_fails() {
    let executor = sync_native::Executor::default();
    async {
        let (a, _) = pair();
        let engine = a.engine.clone();
        let write = engine.session.scheduler.local.reserve();
        let calls = RefCell::new(Vec::new());
        let mut disposal = Box::pin(engine.clone().dispose(
            a,
            sync_resources::transfer::Driver::new(executor.tasks(|| "closed", |_| false)),
            crate::runtime::DrainMode::Skip,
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
        assert!(a.engine.session.scheduler.timers.armed(Timer::Periodic));
        a.live.scanning.open();
        a.engine
            .tick(&a, a.engine.session.scheduler.timers.tick(Timer::Periodic))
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
            a.engine.rules_changed();
            std::future::pending().await
        }));
        assert!(save.as_mut().now_or_never().is_none());
        assert!(driver::Schedule::deferred(
            &a.engine.session.scheduler.schedule,
            &a
        ));
        drop(save);
        assert!(!driver::Schedule::deferred(
            &a.engine.session.scheduler.schedule,
            &a
        ));
    }
    .now_or_never()
    .unwrap()
}

#[test]
fn resume_reuses_the_socket_without_scanning_or_losing_the_next_remote_edit() {
    async {
        let (a, b) = pair();
        a.engine.resume_auto_sync(&a).await.unwrap();
        let socket = a.engine.links.session().unwrap();
        a.engine.resume_auto_sync(&a).await.unwrap();
        assert!(Rc::ptr_eq(&socket, &a.engine.links.session().unwrap()));
        assert_eq!(scans(&a), 0);
        b.publish(PATH, "after resume").await;
        a.engine.sync_now(&a).await.unwrap();
        assert_eq!(a.disk().text(PATH).as_deref(), Some("after resume"));
        assert_eq!(a.live.opens.get(), 1);
    }
    .now_or_never()
    .unwrap()
}

#[test]
fn reporting_a_failed_scan_does_not_poison_the_queued_manual_sync() {
    async {
        let (a, b) = pair();
        a.engine.resume_auto_sync(&a).await.unwrap();
        a.live.polling.set(true);
        a.live.fail_scan.set(true);
        a.live.fail_report.set(true);
        a.live.scanning.close();
        let mut first = Box::pin(a.engine.sync_now(&a));
        assert!(first.as_mut().now_or_never().is_none());
        let mut next = Box::pin(a.engine.sync_now(&a));
        assert!(next.as_mut().now_or_never().is_none());
        a.disk().put(PATH, "queued");
        a.live.scanning.open();
        assert_eq!(first.await.unwrap_err(), "report failed");
        next.await.unwrap();
        assert_eq!(a.live.errors.take(), ["scan failed"]);
        assert_eq!(scans(&a), 2);
        assert_eq!(a.live.opens.get(), 1);
        b.pull(PullMode::Scheduled).await.unwrap();
        assert_eq!(b.disk().text(PATH).as_deref(), Some("queued"));
    }
    .now_or_never()
    .unwrap()
}

#[test]
fn stopped_periodic_timer_cannot_transfer_a_later_edit() {
    async {
        let (a, b) = pair();
        a.live.interval.set(500.);
        a.engine.start_auto_sync(&a).await.unwrap();
        a.disk().put(PATH, "first");
        a.engine
            .tick(&a, a.engine.session.scheduler.timers.tick(Timer::Periodic))
            .await
            .unwrap();
        assert_eq!(a.live.opens.get(), 1);
        let late = a.engine.session.scheduler.timers.tick(Timer::Periodic);
        a.engine.stop_auto_sync(&a, StopScope::All).unwrap();
        assert!(!a.engine.session.scheduler.timers.armed(Timer::Periodic));
        a.disk().put(PATH, "second");
        a.engine.tick(&a, late).await.unwrap();
        assert_eq!(scans(&a), 2);
        assert!(!a.engine.session.scheduler.timers.armed(Timer::Periodic));
        b.pull(PullMode::Scheduled).await.unwrap();
        assert_eq!(b.disk().text(PATH).as_deref(), Some("first"));
    }
    .now_or_never()
    .unwrap()
}

#[test]
fn queued_rule_saves_upload_only_the_final_selection_even_after_a_noop() {
    use super::super::selection::DeviceRules;
    async {
        let (a, b) = pair();
        a.engine.resume_auto_sync(&a).await.unwrap();
        a.disk().put("private/note.md", "local");
        a.disk().put(PATH, "shared");
        a.engine
            .update_device_file_rules(&a, async { Ok(false) })
            .await
            .unwrap();
        assert_eq!(scans(&a), 0);
        let gate = Gate::default();
        gate.close();
        let mut first = Box::pin(a.engine.update_device_file_rules(&a, async {
            a.replace_rules(DeviceRules::RegularFiles);
            a.engine.rules_changed();
            gate.wait().await;
            Ok(true)
        }));
        assert!(first.as_mut().now_or_never().is_none());
        let mut last = Box::pin(a.engine.update_device_file_rules(&a, async {
            a.replace_rules(DeviceRules::WithoutFolder("private"));
            a.engine.rules_changed();
            Ok(true)
        }));
        assert!(last.as_mut().now_or_never().is_none());
        let mut noop = Box::pin(a.engine.update_device_file_rules(&a, async { Ok(false) }));
        assert!(noop.as_mut().now_or_never().is_none());
        gate.open();
        first.await.unwrap();
        last.await.unwrap();
        noop.await.unwrap();
        assert_eq!(scans(&a), 1);
        assert_eq!(a.live.opens.get(), 1);
        assert!(a.live.errors.borrow().is_empty());
        b.pull(PullMode::Scheduled).await.unwrap();
        assert_eq!(b.disk().text(PATH).as_deref(), Some("shared"));
        assert_eq!(b.disk().text("private/note.md"), None);
        assert_eq!(a.disk().text("private/note.md").as_deref(), Some("local"));
    }
    .now_or_never()
    .unwrap()
}

#[test]
fn one_shot_pull_commits_each_page_and_resumes_after_a_failed_write() {
    async {
        let (a, b) = pair();
        a.remote.page_limit.set(Some(1));
        a.publish("first.md", "one").await;
        a.publish("second.md", "two").await;
        b.disk().fail.write.set(Some("second.md"));
        let first = b.engine.sync_once(&b, |_| Ok(())).await;
        assert!(!first.is_ok_and(|result| result.complete));
        assert_eq!(b.cursor(), 1);
        assert_eq!(b.disk().text("first.md").as_deref(), Some("one"));
        assert!(b.disk().text("second.md").is_none());
        assert!(b.engine.links.session().is_none());
        let restart = b.vault.trace.requests.borrow().len();
        assert!(b.engine.sync_once(&b, |_| Ok(())).await.unwrap().complete);
        assert_eq!(b.vault.trace.requests.borrow()[restart]["sinceCursor"], 1);
        assert_eq!(b.cursor(), 2);
        assert_eq!(b.disk().text("second.md").as_deref(), Some("two"));
        assert_eq!(b.entry_id("second.md").await, a.entry_id("second.md").await);
    }
    .now_or_never()
    .unwrap()
}

impl crate::command::CommandHost<Rc<replica::Server>> for Device {
    type Executor = sync_native::LocalTasks<String>;

    fn transfers(&self) -> sync_resources::transfer::Driver<Self::Executor> {
        self.session.transfers.clone()
    }

    async fn close_store(store: Rc<Vault>) -> Result<()> {
        store.trace.command_events.borrow_mut().push("close");
        if store.fail.close.get() {
            return Err("close failed".into());
        }
        Ok(())
    }

    fn release(&self) -> impl AsyncFnOnce() -> Result<()> + use<> {
        let events = self.vault.trace.command_events.clone();
        async move || {
            events.borrow_mut().push("release");
            Ok(())
        }
    }
}

fn command(mut device: Device) -> Result<crate::runtime::SyncResult> {
    let mut executor = std::mem::take(&mut device.executor);
    let engine = device.engine.clone();
    let events = device.vault.trace.command_events.clone();
    let transfers = device.session.transfers.clone();
    let result = executor.run(crate::command::sync_once(device, |_| Ok(())));
    assert_eq!(*events.borrow(), ["close", "release"]);
    assert!(engine.store().is_none());
    assert!(engine.links.session().is_none());
    assert!(
        executor
            .run(transfers.download((), async { Ok(vec![1u8]) }))
            .is_err()
    );
    result
}

#[test]
fn native_commands_exchange_encrypted_files_and_release_both_sessions() {
    let (a, b) = pair();
    a.disk().put("from-a.md", "private sender content");
    b.disk().put("from-b.md", "private receiver content");
    let remote = a.remote.clone();
    let receiver = b.vault.clone();
    assert!(command(a).unwrap().complete);
    let blobs = remote.blobs.borrow();
    assert_eq!(blobs.len(), 1);
    let plaintext = b"private sender content";
    assert!(
        !blobs
            .values()
            .next()
            .unwrap()
            .windows(plaintext.len())
            .any(|bytes| bytes == plaintext)
    );
    drop(blobs);
    assert!(command(b).unwrap().complete);
    assert_eq!(
        receiver.disk.text("from-a.md").as_deref(),
        Some("private sender content")
    );
    let c = Device::new("fresh", &remote);
    let fresh = c.vault.clone();
    assert!(command(c).unwrap().complete);
    assert_eq!(
        fresh.disk.text("from-b.md").as_deref(),
        Some("private receiver content")
    );
}

#[test]
fn native_command_closes_after_scan_failure_and_surfaces_close_failure() {
    let (a, b) = pair();
    a.live.fail_scan.set(true);
    assert_eq!(command(a).err().as_deref(), Some("scan failed"));
    b.vault.fail.close.set(true);
    assert_eq!(command(b).err().as_deref(), Some("close failed"));
}

#[test]
fn checking_sync_permission_cannot_start_a_session_for_a_replacement_store() {
    crate::test_support::run_ready(async {
        let (a, _) = pair();
        let engine = a.engine.clone();
        a.live.callback.replace(Some(Callback {
            on: "can_sync",
            run: Box::new(move || {
                let store = engine.detach_store().unwrap();
                engine.set_store(store, Default::default());
            }),
        }));
        let result = a.engine.sync_once(&a, |_| Ok(())).await.unwrap();
        assert!(!result.complete);
        assert_eq!(a.live.opens.get(), 0);
        assert!(a.engine.links.session().is_none());
    })
}

#[test]
fn a_second_clean_start_cannot_report_completion_before_the_first_handshake() {
    crate::test_support::run_ready(async {
        let (a, _) = pair();
        a.live.initializing.close();
        let mut first = Box::pin(a.engine.start_auto_sync(&a));
        assert!(first.as_mut().now_or_never().is_none());
        let mut second = Box::pin(a.engine.start_auto_sync(&a));
        let done = second.as_mut().now_or_never();
        let completions = || {
            a.live
                .events
                .borrow()
                .iter()
                .filter(|event| *event == "sync_completed")
                .count()
        };
        assert_eq!(scans(&a), 2);
        assert_eq!(completions(), 0);
        a.live.initializing.open();
        first.await.unwrap();
        if let Some(done) = done {
            done.unwrap();
        } else {
            second.await.unwrap();
        }
        assert_eq!(completions(), 1);
    });
}

#[test]
fn a_failed_listing_retains_the_snapshot_budget_even_if_the_error_reporter_fails() {
    crate::test_support::run_ready(async {
        for fail_report in [false, true] {
            let (a, _) = pair();
            a.engine.start_auto_sync(&a).await.unwrap();
            let timers = &a.engine.session.scheduler.timers;
            a.engine.defer_snapshot(&a, PATH.into(), "listing".into());
            a.live.fail_scan.set(true);
            a.live.fail_report.set(fail_report);
            let retry = || a.engine.tick(&a, timers.tick(Timer::SnapshotRetry));
            assert_eq!(retry().await.is_err(), fail_report);
            assert!(a.engine.snapshots_pending());
            assert_eq!(timers.delay(Timer::SnapshotRetry), Some(3000.));
            retry().await.unwrap();
            assert!(!a.engine.snapshots_pending());
            assert!(!timers.armed(Timer::SnapshotRetry));
        }
    });
}

#[test]
fn manual_completion_waits_for_an_admitted_watcher_before_the_debounce_is_armed() {
    use crate::local::events::Change;
    crate::test_support::run_ready(async {
        let (a, b) = pair();
        a.start_connected().await.unwrap();
        a.edit(PATH, "first").await;
        a.live.events.take();
        a.commit_reply().close();
        let mut sync = Box::pin(a.engine.sync_now(&a));
        assert!(sync.as_mut().now_or_never().is_none());
        a.disk().put("later.md", "latest");
        a.disk().gates.event_read.close();
        let mut edit = Box::pin(a.queue_event("later.md", Change::Create));
        assert!(edit.as_mut().now_or_never().is_none());
        let scheduler = &a.engine.session.scheduler;
        assert!(!scheduler.timers.armed(Timer::Push));
        a.commit_reply().open();
        assert!(sync.as_mut().now_or_never().is_none());
        assert!(!scheduler.sync_busy());
        a.disk().gates.event_read.open();
        assert_eq!(edit.await.unwrap(), "queued");
        sync.await.unwrap();
        assert!(scheduler.timers.armed(Timer::Push));
        assert!(
            !a.live
                .events
                .borrow()
                .iter()
                .any(|e| e == "idle" || e == "sync_completed")
        );
        a.engine
            .tick(&a, scheduler.timers.tick(Timer::Push))
            .await
            .unwrap();
        b.pull(PullMode::Scheduled).await.unwrap();
        assert_eq!(b.disk().text("later.md").as_deref(), Some("latest"));
    });
}

#[test]
fn scan_callbacks_cannot_publish_into_a_restarted_session_on_the_same_store() {
    crate::test_support::run_ready(async {
        for (on, expected) in [
            ("sync_started", 0),
            ("syncing", 0),
            ("scan_io", 0),
            ("sync_reconciled", 1),
        ] {
            let (device, _) = pair();
            let a = Rc::new(device);
            let restart = a.during_callback(on, async |a| {
                a.engine.stop(&*a, StopScope::All).unwrap();
                a.engine.start(&*a).await.unwrap()
            });
            let result = a
                .engine
                .sync_once(&*a, |_| panic!("published a stale scan"))
                .await;
            assert_eq!(
                result.err().as_deref(),
                Some(crate::driver::SESSION_STORE_CHANGED)
            );
            assert!(restart.await);
            assert!(a.engine.links.session().is_some());
            assert_eq!(scans(&a), expected);
        }
    });
}

#[test]
fn a_clean_replacement_store_requires_its_own_handshake_before_completion() {
    crate::test_support::run_ready(async {
        let (a, _) = pair();
        a.engine.start_auto_sync(&a).await.unwrap();
        let store = a.engine.detach_store().unwrap();
        a.engine.set_store(store, Default::default());
        assert!(a.engine.links.session().is_none());
        a.live.events.take();
        a.live.initializing.close();
        let mut next = Box::pin(a.engine.start_auto_sync(&a));
        assert!(next.as_mut().now_or_never().is_none());
        assert!(
            !a.live
                .events
                .borrow()
                .iter()
                .any(|event| event == "sync_completed")
        );
        a.live.initializing.open();
        next.await.unwrap();
        assert_eq!(a.live.opens.get(), 2);
        assert!(a.engine.links.session().is_some());
        assert!(
            a.live
                .events
                .borrow()
                .iter()
                .any(|event| event == "sync_completed")
        );
    })
}

#[test]
fn resuming_a_replaced_store_does_not_consume_the_first_reconnect_delay() {
    crate::test_support::run_ready(async {
        let (a, _) = pair();
        a.engine.start_auto_sync(&a).await.unwrap();
        let store = a.engine.detach_store().unwrap();
        a.engine.set_store(store, Default::default());
        a.live.offline.set(true);
        a.engine.resume_auto_sync(&a).await.unwrap();
        assert_eq!(a.live.opens.get(), 2);
        assert_eq!(a.live.errors.take(), ["offline"]);
        let timers = &a.engine.session.scheduler.timers;
        assert_eq!(timers.delay(Timer::Reconnect), Some(500.));
        a.live.offline.set(false);
        a.engine.resume_auto_sync(&a).await.unwrap();
        assert_eq!(a.live.opens.get(), 3);
        assert!(a.engine.links.session().is_some());
        assert!(!timers.armed(Timer::Reconnect));
    });
}

#[test]
fn automatic_scans_queue_edits_without_repeating_a_failed_handshake() {
    for (periodic, resume) in [(false, false), (true, true), (true, false)] {
        crate::test_support::run_ready(async {
            let (a, b) = pair();
            a.engine.start_auto_sync(&a).await.unwrap();
            let store = a.engine.detach_store().unwrap();
            a.engine.set_store(store, Default::default());
            a.disk().put(PATH, "waiting for connection");
            if periodic {
                a.live.interval.set(60_000.);
            }
            a.live.offline.set(true);
            a.live.events.take();
            if resume {
                a.engine.resume_auto_sync(&a).await.unwrap();
            } else {
                a.engine.start_auto_sync(&a).await.unwrap();
            }
            assert_eq!(scans(&a), 1);
            assert!(a.engine.has_pending_mutations().await.unwrap());
            assert_eq!(a.live.opens.get(), 2, "periodic={periodic} resume={resume}");
            assert_eq!(a.live.errors.take(), ["offline"]);
            assert!(
                !a.live
                    .events
                    .borrow()
                    .iter()
                    .any(|event| event == "sync_completed")
            );
            let timers = &a.engine.session.scheduler.timers;
            assert_eq!(timers.delay(Timer::Reconnect), Some(500.));
            assert_eq!(timers.armed(Timer::Periodic), periodic);
            a.live.offline.set(false);
            if periodic {
                // Explicit sync can still bypass a pending reconnect.
                a.engine.sync_now(&a).await.unwrap();
            } else {
                a.fire_reconnect().await;
            }
            assert_eq!(a.live.opens.get(), 3);
            assert!(!timers.armed(Timer::Reconnect));
            b.pull(PullMode::Scheduled).await.unwrap();
            assert_eq!(
                b.disk().text(PATH).as_deref(),
                Some("waiting for connection")
            );
        });
    }
}

#[test]
fn a_manual_request_joining_an_automatic_scan_can_reconnect_immediately() {
    for periodic in [false, true] {
        crate::test_support::run_ready(async {
            let (a, _) = pair();
            if periodic {
                a.live.interval.set(60_000.);
            }
            a.live.offline.set(true);
            a.engine.start_auto_sync(&a).await.unwrap();
            let timers = &a.engine.session.scheduler.timers;
            assert_eq!(a.live.opens.get(), 1);
            assert!(timers.armed(Timer::Reconnect));
            a.live.offline.set(false);
            a.live.scanning.close();
            let mut automatic = Box::pin(async {
                if periodic {
                    a.engine.tick(&a, timers.tick(Timer::Periodic)).await
                } else {
                    a.engine.start_auto_sync(&a).await
                }
            });
            assert!(automatic.as_mut().now_or_never().is_none());
            let mut manual = Box::pin(a.engine.sync_now(&a));
            assert!(manual.as_mut().now_or_never().is_none());
            a.live.scanning.open();
            automatic.await.unwrap();
            manual.await.unwrap();
            assert_eq!(scans(&a), 2);
            assert_eq!(a.live.opens.get(), 2);
            assert!(!timers.armed(Timer::Reconnect));
            assert!(a.engine.links.session().is_some());
        });
    }
}

#[test]
fn an_automatic_snapshot_retry_keeps_a_reconnect_armed_during_the_scan() {
    crate::test_support::run_ready(async {
        let (a, _) = pair();
        a.engine.start_auto_sync(&a).await.unwrap();
        let scheduler = &a.engine.session.scheduler;
        a.engine.defer_snapshot(&a, PATH.into(), "listing".into());
        a.live.scanning.close();
        let mut retry = Box::pin(
            a.engine
                .tick(&a, scheduler.timers.tick(Timer::SnapshotRetry)),
        );
        assert!(retry.as_mut().now_or_never().is_none());
        a.engine.links.disconnected(scheduler, &a).unwrap();
        a.live.scanning.open();
        retry.await.unwrap();
        assert_eq!(a.live.opens.get(), 1);
        assert!(scheduler.timers.armed(Timer::Reconnect));
        assert!(a.engine.links.session().is_none());
        a.fire_reconnect().await;
        assert_eq!(a.live.opens.get(), 2);
        assert!(a.engine.links.session().is_some());
    });
}
