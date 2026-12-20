use super::*;

async fn blocked(a: &Device) -> String {
    a.live.limit.set(Some(1));
    a.edit(PATH, "waiting").await;
    a.push().await.unwrap();
    let id = a.entry_id(PATH).await;
    assert_eq!(a.disk().state(&id)["dirty"]["status"], "blocked");
    id
}

#[test]
fn manual_sync_joins_initialization_and_waits_for_the_unblocked_upload() {
    async {
        let (a, b) = pair();
        blocked(&a).await;
        a.live.events.take();
        a.live.limit.set(None);
        a.live.deferred.set(true);
        a.live.initializing.close();
        let mut start = Box::pin(a.engine.start(&a));
        assert!(start.as_mut().now_or_never().is_none());
        let mut sync = Box::pin(a.engine.core.scheduler.sync_now(&a));
        assert!(sync.as_mut().now_or_never().is_none());
        assert_eq!(*a.live.events.borrow(), ["connecting"]);
        a.live.initializing.open();
        assert!(start.await.unwrap());
        assert!(sync.await.unwrap());
        assert_eq!(a.live.opens.get(), 1);
        assert_eq!(a.remote.uploads.get(), 1);
        assert!(a.vault.mutations().await.unwrap().is_empty());
        b.pull(PullMode::Scheduled).await.unwrap();
        assert_eq!(b.disk().text(PATH).as_deref(), Some("waiting"));
    }
    .now_or_never()
    .unwrap()
}

#[test]
fn reconnect_keeps_an_unblock_saved_by_the_previous_socket() {
    for policy in [false, true] {
        async {
            let (a, b) = pair();
            let id = blocked(&a).await;
            if policy {
                a.engine.start(&a).await.unwrap();
                a.finish_connection().await.unwrap();
                assert_eq!(a.disk().state(&id)["dirty"]["status"], "blocked");
            }
            a.live.limit.set(None);
            a.live.unblock.close();
            let mut update = Box::pin(async {
                if policy {
                    a.engine.apply_policy(&a).await.unwrap();
                } else {
                    a.engine.start(&a).await.unwrap();
                }
            });
            assert!(update.as_mut().now_or_never().is_none());
            assert_eq!(a.vault.mutations().await.unwrap().len(), 1);
            let old = a.engine.links.session().unwrap();
            a.engine
                .links
                .disconnected(&a.engine.core.scheduler, &a)
                .unwrap();
            let mut resume = Box::pin(a.engine.resume(&a));
            let pending = resume
                .as_mut()
                .now_or_never()
                .transpose()
                .unwrap()
                .is_none();
            a.live.unblock.open();
            update.await;
            if pending {
                resume.await.unwrap();
            }
            a.finish_connection().await.unwrap();
            a.engine.resume(&a).await.unwrap();
            assert_eq!(old.closed.get(), 1);
            assert_eq!(a.live.opens.get(), 2);
            assert_eq!(a.remote.uploads.get(), 1);
            assert_eq!(
                a.live
                    .events
                    .borrow()
                    .iter()
                    .filter(|e| *e == "unblocked")
                    .count(),
                1
            );
            assert!(a.vault.mutations().await.unwrap().is_empty());
            b.pull(PullMode::Scheduled).await.unwrap();
            assert_eq!(b.disk().text(PATH).as_deref(), Some("waiting"));
        }
        .now_or_never()
        .unwrap()
    }
}

#[test]
fn failed_initialization_closes_the_socket_then_retries_only_the_unblocked_push() {
    async {
        let (a, _) = pair();
        blocked(&a).await;
        a.live.limit.set(None);
        a.live.fail_unblock.set(true);
        a.engine.start(&a).await.unwrap();
        assert_eq!(a.live.errors.take(), ["unblock failed"]);
        assert_eq!(
            a.live.last_socket.borrow().as_ref().unwrap().closed.get(),
            1
        );
        assert!(a.engine.links.session().is_none());
        a.fire_reconnect().await;
        assert_eq!(a.live.opens.get(), 2);
        assert_eq!(a.remote.uploads.get(), 1);
        assert!(!a.live.events.borrow().iter().any(|e| e == "pull"));
        assert!(a.vault.mutations().await.unwrap().is_empty());
    }
    .now_or_never()
    .unwrap()
}

#[test]
fn manual_sync_and_resume_cancel_reconnect_backoff() {
    for manual in [false, true] {
        async {
            let (a, _) = pair();
            a.engine.start(&a).await.unwrap();
            a.finish_connection().await.unwrap();
            a.engine
                .links
                .disconnected(&a.engine.core.scheduler, &a)
                .unwrap();
            assert!(a.engine.core.scheduler.timers.armed(Timer::Reconnect));
            if manual {
                assert!(a.engine.core.scheduler.sync_now(&a).await.unwrap());
            } else {
                a.engine.resume(&a).await.unwrap();
            }
            assert_eq!(a.live.opens.get(), 2);
            assert!(!a.engine.core.scheduler.timers.armed(Timer::Reconnect));
            assert!(a.engine.links.session().is_some());
        }
        .now_or_never()
        .unwrap()
    }
}

#[test]
fn restart_waits_for_the_previous_pull_then_uses_the_new_socket() {
    async {
        let (a, b) = pair();
        b.edit(PATH, "remote").await;
        b.push().await.unwrap();
        a.engine.start(&a).await.unwrap();
        a.download().close();
        let mut old = Box::pin(a.engine.core.scheduler.sync_now(&a));
        assert!(old.as_mut().now_or_never().is_none());
        a.engine.stop(&a, false).unwrap();
        a.engine.start(&a).await.unwrap();
        let mut new = Box::pin(a.engine.core.scheduler.sync_now(&a));
        assert!(new.as_mut().now_or_never().is_none());
        a.download().open();
        assert!(!old.await.unwrap());
        assert!(new.await.unwrap());
        assert_eq!(a.live.opens.get(), 2);
        let work: Vec<_> = a
            .live
            .events
            .take()
            .into_iter()
            .filter(|e| e == "pull" || e == "push")
            .collect();
        assert_eq!(work, ["pull", "pull", "push"]);
        assert_eq!(a.disk().text(PATH).as_deref(), Some("remote"));
    }
    .now_or_never()
    .unwrap()
}

#[test]
fn manual_sync_reports_live_before_work_and_idle_after_both_directions() {
    async {
        let (a, _) = pair();
        a.live.initializing.close();
        let mut start = Box::pin(a.engine.start(&a));
        assert!(start.as_mut().now_or_never().is_none());
        let mut sync = Box::pin(a.engine.core.scheduler.sync_now(&a));
        assert!(sync.as_mut().now_or_never().is_none());
        a.live.initializing.open();
        start.await.unwrap();
        assert!(sync.await.unwrap());
        assert_eq!(
            a.live.events.take(),
            ["connecting", "live", "pull", "push", "idle"]
        );
    }
    .now_or_never()
    .unwrap()
}

#[test]
fn pull_only_excludes_auto_and_shared_sessions_until_success_or_failure() {
    for fail in [false, true] {
        async {
            let (a, b) = pair();
            b.edit(PATH, "body").await;
            b.push().await.unwrap();
            let socket = replica::Server::at_cursor(1);
            let session = || a.replica_session(&socket);
            a.download().close();
            if fail {
                a.disk().fail.write.set(Some(PATH));
            }
            let mut pull = Box::pin(a.engine.pull_only(session()).unwrap());
            assert!(pull.as_mut().now_or_never().is_none());
            assert!(a.engine.core.scheduler.sync_busy());
            assert!(a.engine.start(&a).await.unwrap_err().contains("pull-only"));
            let shared = a
                .engine
                .detach_remote(&a, async |_| panic!("detach during pull-only"))
                .await;
            assert!(shared.unwrap_err().contains("pull-only"));
            assert!(a.engine.pull_only(session()).is_err());
            assert_eq!(a.live.opens.get(), 0);
            a.download().open();
            assert_eq!(
                pull.await,
                if fail {
                    Err("write failed".into())
                } else {
                    Ok(())
                }
            );
            assert_eq!(socket.closed.get(), 1);
            assert!(!a.engine.core.scheduler.sync_busy());
            assert!(a.engine.start(&a).await.unwrap());
            a.finish_connection().await.unwrap();
            assert_eq!(a.live.opens.get(), 1);
            assert_eq!(a.disk().text(PATH).as_deref(), Some("body"));
        }
        .now_or_never()
        .unwrap()
    }
}

#[test]
fn cursor_mismatch_stops_before_any_file_work_or_retry() {
    async {
        let (a, _) = pair();
        a.edit(PATH, "pending").await;
        a.live.events.take();
        a.vault.cursor.set(10);
        a.engine.start(&a).await.unwrap();
        assert_eq!(a.live.errors.take(), ["history"]);
        assert!(a.vault.trace.requests.borrow().is_empty());
        assert_eq!(a.upload_reads.get(), 0);
        assert_eq!(a.vault.mutations().await.unwrap().len(), 1);
        assert_eq!(
            a.live.events.take(),
            ["connecting", "sync_history_mismatch"]
        );
        assert!(!a.engine.core.scheduler.active());
        assert!(!a.engine.core.scheduler.timers.armed(Timer::Reconnect));
        assert!(!a.engine.core.scheduler.timers.armed(Timer::SyncRetry));
        assert_eq!(a.live.opens.get(), 1);
    }
    .now_or_never()
    .unwrap()
}

#[test]
fn a_single_poll_queues_the_deleted_file_and_stop_cancels_the_timer() {
    async {
        let (a, b) = pair();
        a.edit(PATH, "body").await;
        a.push().await.unwrap();
        b.pull(PullMode::Scheduled).await.unwrap();
        a.disk().writer.files.borrow_mut().remove(PATH);
        a.live.polling.set(true);
        assert!(a.engine.start(&a).await.unwrap());
        assert!(!a.engine.start(&a).await.unwrap());
        a.finish_connection().await.unwrap();
        assert_eq!(
            a.engine.core.scheduler.timers.delay(Timer::Poll),
            Some(60_000.)
        );
        a.live.events.take();
        a.live.scanning.close();
        let interval = a.engine.core.scheduler.timers.tick(Timer::Poll);
        let mut poll = Box::pin(a.engine.tick(&a, interval.clone()));
        assert!(poll.as_mut().now_or_never().is_none());
        a.engine.tick(&a, interval.clone()).await.unwrap();
        a.live.scanning.open();
        poll.await.unwrap();
        assert_eq!(a.live.events.take(), ["scan", "changed"]);
        assert_eq!(
            a.engine.core.scheduler.timers.delay(Timer::Push),
            Some(100.)
        );
        a.engine
            .tick(&a, a.engine.core.scheduler.timers.tick(Timer::Push))
            .await
            .unwrap();
        b.pull(PullMode::Scheduled).await.unwrap();
        assert!(b.disk().text(PATH).is_none());
        a.engine.stop(&a, false).unwrap();
        assert!(!a.engine.core.scheduler.timers.armed(Timer::Poll));
        a.live.events.take();
        a.engine.tick(&a, interval.clone()).await.unwrap();
        assert!(a.live.events.take().is_empty());
    }
    .now_or_never()
    .unwrap()
}

#[test]
fn transient_upload_errors_retry_only_push_and_signal_idle_after_success() {
    for error in [UPLOAD_FAILED, "closed"] {
        async {
            let (a, b) = pair();
            a.engine.start(&a).await.unwrap();
            a.finish_connection().await.unwrap();
            a.edit(PATH, "retry").await;
            a.live.events.take();
            a.live.fail_upload.set(Some(error));
            a.engine.core.scheduler.notify_local(&a).unwrap();
            assert_eq!(
                a.engine.core.scheduler.timers.delay(Timer::Push),
                Some(100.)
            );
            a.engine
                .tick(&a, a.engine.core.scheduler.timers.tick(Timer::Push))
                .await
                .unwrap();
            assert_eq!(a.live.events.take(), ["push"]);
            assert_eq!(
                a.live.errors.take(),
                if error == "closed" {
                    vec![]
                } else {
                    vec![error]
                }
            );
            a.retry_after(1000.).await;
            assert_eq!(a.live.events.take(), ["push", "idle"]);
            assert!(!a.engine.core.scheduler.timers.armed(Timer::SyncRetry));
            b.pull(PullMode::Scheduled).await.unwrap();
            assert_eq!(b.disk().text(PATH).as_deref(), Some("retry"));
        }
        .now_or_never()
        .unwrap()
    }
}

#[test]
fn failed_initial_handshake_keeps_manual_and_debounced_work_until_reconnect() {
    async {
        let (a, b) = pair();
        b.edit("other.md", "from b").await;
        b.push().await.unwrap();
        a.live.offline.set(true);
        a.engine.start(&a).await.unwrap();
        assert!(!a.engine.core.scheduler.sync_now(&a).await.unwrap());
        a.edit(PATH, "from a").await;
        a.engine.core.scheduler.notify_local(&a).unwrap();
        assert_eq!(
            a.engine.core.scheduler.timers.delay(Timer::Push),
            Some(100.)
        );
        a.engine
            .tick(&a, a.engine.core.scheduler.timers.tick(Timer::Push))
            .await
            .unwrap();
        assert!(a.vault.trace.requests.borrow().is_empty());
        assert_eq!(a.remote.uploads.get(), 1);
        assert!(!a.engine.core.scheduler.timers.armed(Timer::SyncRetry));
        a.live.offline.set(false);
        a.fire_reconnect().await;
        let work: Vec<_> = a
            .live
            .events
            .take()
            .into_iter()
            .filter(|e| e == "pull" || e == "push")
            .collect();
        assert_eq!(work, ["pull", "push"]);
        assert_eq!(a.disk().text("other.md").as_deref(), Some("from b"));
        b.pull(PullMode::Scheduled).await.unwrap();
        assert_eq!(b.disk().text(PATH).as_deref(), Some("from a"));
    }
    .now_or_never()
    .unwrap()
}

#[test]
fn abandoning_a_flush_wait_does_not_stop_the_upload_or_close_the_socket() {
    async {
        let (a, b) = pair();
        a.engine.start(&a).await.unwrap();
        a.finish_connection().await.unwrap();
        let socket = a.engine.links.session().unwrap();
        a.edit(PATH, "pending").await;
        a.commit_reply().close();
        let mut push = Box::pin(a.engine.core.scheduler.push_due(&a));
        assert!(push.as_mut().now_or_never().is_none());
        // The caller times out while the commit is still in flight.
        assert!(
            a.engine
                .core
                .scheduler
                .flush_and_wait(&a)
                .now_or_never()
                .is_none()
        );
        let mut wait = Box::pin(a.engine.core.scheduler.flush_and_wait(&a));
        assert!(wait.as_mut().now_or_never().is_none());
        assert!(a.engine.core.scheduler.sync_busy());
        assert_eq!(socket.closed.get(), 0);
        a.commit_reply().open();
        push.await.unwrap();
        wait.await.unwrap();
        assert!(!a.engine.core.scheduler.sync_busy());
        assert_eq!(socket.closed.get(), 0);
        a.engine.stop(&a, false).unwrap();
        assert_eq!(socket.closed.get(), 1);
        b.pull(PullMode::Scheduled).await.unwrap();
        assert_eq!(b.disk().text(PATH).as_deref(), Some("pending"));
    }
    .now_or_never()
    .unwrap()
}

#[test]
fn live_rules_are_rechecked_before_upload_and_before_commit() {
    use selection::DeviceRules;
    const PDF: &str = "report.pdf";
    for during_read in [true, false] {
        async {
            let (a, _) = pair();
            a.sync().await.unwrap();
            a.edit(PDF, "local").await;
            let gate = if during_read {
                &a.reading
            } else {
                &a.remote.upload_gate
            };
            gate.close();
            let mut push = Box::pin(a.engine.core.scheduler.push_due(&a));
            assert!(push.as_mut().now_or_never().is_none());
            // Settings can change without an explicit invalidation from the host.
            a.replace_rules(DeviceRules::WithoutPdf);
            gate.open();
            push.await.unwrap();
            assert!(a.engine.core.scheduler.timers.armed(Timer::SyncRetry));
            assert!(a.live.errors.borrow().is_empty());
            assert_eq!(a.remote.uploads.get(), usize::from(!during_read));
            assert_eq!(a.remote.cursor.get(), 0);
            assert_eq!(a.vault.mutations().await.unwrap().len(), 1);
            operations::queue_scan(&a).unwrap().await.unwrap();
            a.retry_after(1000.).await;
            assert!(!a.engine.core.scheduler.timers.armed(Timer::SyncRetry));
            assert!(a.vault.mutations().await.unwrap().is_empty());
            assert_eq!(a.disk().text(PDF).as_deref(), Some("local"));
        }
        .now_or_never()
        .unwrap()
    }
}

#[test]
fn replaced_debounce_and_flushed_callbacks_cannot_publish_a_later_edit() {
    crate::test_support::run_ready(async {
        let (a, b) = pair();
        a.start_connected().await.unwrap();
        a.edit(PATH, "one").await;
        a.engine.core.scheduler.notify_local(&a).unwrap();
        let old = a.engine.core.scheduler.timers.tick(Timer::Push);
        a.engine.core.scheduler.notify_local(&a).unwrap();
        let flushed = a.engine.core.scheduler.timers.tick(Timer::Push);
        a.engine.tick(&a, old).await.unwrap();
        assert!(a.engine.core.scheduler.timers.armed(Timer::Push));
        assert_eq!(a.remote.uploads.get(), 0);
        a.live.events.take();
        a.engine.drain(&a).await.unwrap();
        assert_eq!(a.live.events.take(), ["push", "idle"]);
        assert!(!a.engine.has_in_flight_sync());
        assert_eq!(a.remote.uploads.get(), 1);
        a.edit(PATH, "two").await;
        a.engine.core.scheduler.notify_local(&a).unwrap();
        a.engine.tick(&a, flushed).await.unwrap();
        assert_eq!(a.remote.uploads.get(), 1);
        let current = a.engine.core.scheduler.timers.tick(Timer::Push);
        a.engine.tick(&a, current.clone()).await.unwrap();
        a.engine.tick(&a, current).await.unwrap();
        assert_eq!(a.remote.uploads.get(), 2);
        b.pull(PullMode::Scheduled).await.unwrap();
        assert_eq!(b.disk().text(PATH).as_deref(), Some("two"));
    });
}

#[test]
fn reconnect_from_a_previous_run_cannot_consume_the_new_backoff() {
    crate::test_support::run_ready(async {
        let (a, _) = pair();
        a.live.offline.set(true);
        a.start_connected().await.unwrap();
        let old = a.engine.core.scheduler.timers.tick(Timer::Reconnect);
        a.engine.stop(&a, false).unwrap();
        a.start_connected().await.unwrap();
        a.live.offline.set(false);
        a.engine.tick(&a, old).await.unwrap();
        assert_eq!(a.live.opens.get(), 2);
        assert!(a.engine.links.session().is_none());
        let next = a.engine.core.scheduler.timers.tick(Timer::Reconnect);
        assert_eq!(next.delay(), 1000.);
        a.engine.tick(&a, next).await.unwrap();
        a.finish_connection().await.unwrap();
        assert_eq!(a.live.opens.get(), 3);
        assert!(a.engine.links.session().is_some());
    });
}

#[test]
fn targeted_stale_retry_keeps_backoff_and_publishes_the_latest_edit() {
    crate::test_support::run_ready(async {
        let (a, b) = pair();
        a.start_connected().await.unwrap();
        a.edit(PATH, "first").await;
        let id = a.entry_id(PATH).await;
        let first = a.disk().state(&id)["dirty"].clone();
        a.remote.reject_stale.set(true);
        a.engine.core.scheduler.notify_local(&a).unwrap();
        a.engine.core.scheduler.flush_and_wait(&a).await.unwrap();
        assert_eq!(a.vault.trace.requests.borrow().len(), 2);
        assert!(a.vault.trace.requests.borrow()[0].get("entryIds").is_none());
        assert_eq!(a.vault.trace.requests.borrow()[1]["entryIds"], json!([id]));
        let old = a.engine.core.scheduler.timers.tick(Timer::SyncRetry);
        assert_eq!(a.disk().state(&id)["dirty"], first);
        a.edit(PATH, "newer").await;
        let newer = a.disk().state(&id)["dirty"].clone();
        assert_ne!(first["mutationId"], newer["mutationId"]);
        assert_eq!(first["baseRevision"], newer["baseRevision"]);
        a.retry_after(1000.).await;
        assert_eq!(a.disk().state(&id)["dirty"], newer);
        a.remote.reject_stale.set(false);
        a.engine.tick(&a, old).await.unwrap();
        assert_eq!(a.cursor(), 0);
        a.retry_after(2000.).await;
        assert!(!a.engine.core.scheduler.timers.armed(Timer::SyncRetry));
        assert_eq!(a.cursor(), 1);
        b.pull(PullMode::Scheduled).await.unwrap();
        assert_eq!(b.disk().text(PATH).as_deref(), Some("newer"));
    });
}

#[test]
fn live_upload_yields_to_pull_or_stop_and_resumes_without_losing_files() {
    const FILES: usize = 125;
    for stop in [false, true] {
        crate::test_support::run_ready(async {
            let (a, b) = pair();
            a.start_connected().await.unwrap();
            if !stop {
                b.edit("incoming.md", "remote").await;
                b.push().await.unwrap();
            }
            for i in 0..FILES {
                a.disk().put(&format!("{i}.md"), &i.to_string());
            }
            a.scan().await.unwrap();
            a.remote.upload_gate.close();
            a.engine.core.scheduler.notify_local(&a).unwrap();
            let mut push = Box::pin(a.engine.core.scheduler.flush_and_wait(&a));
            assert!(push.as_mut().now_or_never().is_none());
            // A single file can finish encryption while the first PUTs are held.
            // A pull drains only those already sent.
            let started = a.remote.uploads.get() - usize::from(!stop);
            assert_eq!(started, 12);
            assert_eq!(a.upload_reads.get(), started + 1);
            if stop {
                a.engine.stop(&a, false).unwrap();
                a.remote.upload_gate.open();
                push.await.unwrap();
                assert_eq!(a.cursor(), 0);
                assert_eq!(a.vault.mutations().await.unwrap().len(), FILES);
                assert!(a.completed_uploads.borrow().is_empty());
                assert_eq!(a.remote.cursor.get(), 0);
                a.sync().await.unwrap();
            } else {
                a.vault.gates.write.close();
                let mut pull = Box::pin(a.engine.core.scheduler.request_pull(&a));
                assert!(pull.as_mut().now_or_never().is_none());
                a.remote.upload_gate.open();
                let mut jobs = Box::pin(futures_util::future::join(push, pull));
                assert!(jobs.as_mut().now_or_never().is_none());
                assert_eq!(a.vault.mutations().await.unwrap().len(), FILES - started);
                assert_eq!(a.remote.uploads.get(), started + 1);
                assert_eq!(a.completed_uploads.borrow().len(), started);
                // The incoming revision precedes our acknowledgements.
                assert_eq!(a.cursor(), 0);
                a.vault.gates.write.open();
                let (p, q) = jobs.await;
                p.unwrap();
                q.unwrap();
                assert_eq!(a.disk().text("incoming.md").as_deref(), Some("remote"));
            }
            assert!(a.vault.mutations().await.unwrap().is_empty());
            assert_eq!(a.cursor(), FILES as u64 + u64::from(!stop));
            let mut completed = a.completed_uploads.take();
            completed.sort();
            let mut expected: Vec<_> = (0..FILES).map(|i| format!("{i}.md")).collect();
            expected.sort();
            assert_eq!(completed, expected);
            b.pull(PullMode::Scheduled).await.unwrap();
            for i in 0..FILES {
                assert_eq!(b.disk().text(&format!("{i}.md")), Some(i.to_string()));
            }
        });
    }
}

#[test]
fn older_targeted_snapshot_stops_the_session_without_losing_the_rejected_edit() {
    crate::test_support::run_ready(async {
        let (a, b) = pair();
        a.publish(PATH, "base").await;
        a.start_connected().await.unwrap();
        a.edit(PATH, "local").await;
        let id = a.entry_id(PATH).await;
        let before = a.disk().state(&id);
        a.remote.reject_stale.set(true);
        // Let the ordinary pull finish at the current cursor. Roll the server
        // back only once the targeted recovery request has arrived.
        a.vault.gates.targeted.close();
        let mut push = Box::pin(a.engine.core.scheduler.push_due(&a));
        assert!(push.as_mut().now_or_never().is_none());
        a.remote.cursor.set(0);
        a.vault.gates.targeted.open();
        push.await.unwrap();
        assert_eq!(
            a.vault.trace.requests.borrow().last().unwrap()["entryIds"],
            json!([id])
        );
        assert_eq!(a.live.errors.take(), ["behind"]);
        assert!(
            a.live
                .events
                .borrow()
                .iter()
                .any(|e| e == "sync_history_mismatch")
        );
        assert!(!a.engine.core.scheduler.active());
        assert!(!a.engine.core.scheduler.timers.armed(Timer::SyncRetry));
        assert_eq!(a.cursor(), 1);
        assert_eq!(a.disk().state(&id), before);
        assert_eq!(a.disk().text(PATH).as_deref(), Some("local"));

        a.remote.cursor.set(1);
        a.remote.reject_stale.set(false);
        a.sync().await.unwrap();
        b.pull(PullMode::Scheduled).await.unwrap();
        assert_eq!(b.disk().text(PATH).as_deref(), Some("local"));
    });
}

// Recreate a pending restore against the tombstone, retaining its entry ID.
async fn queue_restore(device: &Device, owner: &str, path: &str) {
    use crate::{local::events::Events, mutation};
    let base: sync_vault_store::Row =
        serde_json::from_value(device.disk().state(owner)["remote"].clone()).unwrap();
    assert!(base.deleted);
    device.disk().put(path, "owner");
    let edit = mutation::EditIntent {
        entry_id: owner,
        remote_path: path,
        base: Some(&base),
        edit: mutation::Edit::Upsert {
            local_path: path,
            hash: &disk::hash(b"owner"),
            previous: None,
            stat: None,
        },
    }
    .prepare(&device.disk(), None)
    .await
    .unwrap();
    let update = sync_vault_store::Update::from(edit);
    device
        .disk()
        .commit(crate::mutation::reconcile([update]))
        .await
        .unwrap();
}

#[test]
fn replaying_an_authenticated_legacy_tombstone_preserves_a_pending_config_restore() {
    use crate::mutation::Writer;
    crate::test_support::run_ready(async {
        let (a, b) = pair();
        let path = ".obsidian/app.json";
        for device in [&a, &b] {
            device.select(selection::DeviceRules::WithConfig);
        }
        a.publish(path, "previous").await;
        b.pull(PullMode::Scheduled).await.unwrap();
        let id = b.entry_id(path).await;
        let old_blob = a.remote.entries.borrow()[&id].blob_id.clone().unwrap();
        a.remove(path).await;
        a.push().await.unwrap();

        // Old senders authenticated a blob ID even for deletions. The local
        // tombstone does not retain it as a reusable content reference.
        let mut deletion = a.remote.entries.borrow()[&id].clone();
        deletion.blob_id = Some(old_blob);
        deletion.encrypted_metadata = a
            .disk()
            .encrypt(path, None, deletion.context())
            .await
            .unwrap();
        a.remote.entries.borrow_mut().insert(id.clone(), deletion);
        b.pull(PullMode::Scheduled).await.unwrap();
        assert!(b.disk().state(&id)["remote"]["blobId"].is_null());
        queue_restore(&b, &id, path).await;
        let pending = b.disk().state(&id)["dirty"].clone();
        assert!(!pending.is_null());
        b.vault.cursor.set(1);
        b.pull(PullMode::Scheduled).await.unwrap();
        assert_eq!(b.cursor(), 2);
        assert_eq!(b.disk().state(&id)["dirty"], pending);
        assert_eq!(b.disk().text(path).as_deref(), Some("owner"));
        assert_eq!(b.push().await.unwrap().mutations_pushed, 1);
    });
}

#[test]
fn stale_delete_waits_for_the_new_path_owner_to_publish() {
    for restore in [false, true] {
        crate::test_support::run_ready(async {
            let (a, b) = pair();
            let path = ".obsidian/app.json";
            let previous = ".obsidian/snippets/owner.css";
            for device in [&a, &b] {
                device.select(selection::DeviceRules::WithConfig);
            }
            let original = if restore { path } else { previous };
            a.publish(original, "owner").await;
            b.pull(PullMode::Scheduled).await.unwrap();
            let owner = b.entry_id(original).await;
            if restore {
                a.remove(path).await;
                a.push().await.unwrap();
                b.pull(PullMode::Scheduled).await.unwrap();
            }
            a.publish(path, "base").await;
            b.pull(PullMode::Scheduled).await.unwrap();
            let old = b.entry_id(path).await;
            assert_ne!(old, owner);
            b.remove(path).await;
            a.publish(path, "remote").await;
            // The ordinary pull is caught up but the delete still has an older base.
            b.vault.cursor.set(a.cursor());
            b.start_connected().await.unwrap();
            b.remote.commit_order.borrow_mut().clear();
            b.vault.gates.targeted.close();
            let mut push = Box::pin(b.engine.core.scheduler.push_due(&b));
            assert!(push.as_mut().now_or_never().is_none());
            if restore {
                queue_restore(&b, &owner, path).await;
            } else {
                b.disk().writer.files.borrow_mut().remove(previous);
                b.disk().put(path, "owner");
                b.notify(
                    path,
                    crate::local::events::Change::Rename {
                        old_path: previous.into(),
                        from_included: true,
                        has_file: true,
                    },
                )
                .await;
            }
            assert_eq!(b.entry_id(path).await, owner);
            let deletion = b.disk().state(&old)["dirty"].clone();
            let pending_owner = b.disk().state(&owner)["dirty"].clone();
            let cursor = b.cursor();
            let writes = b.disk().trace.writes.borrow().len();
            b.vault.gates.targeted.open();
            push.await.unwrap();
            assert_eq!(
                b.live.errors.take(),
                [b.vault.waiting(std::slice::from_ref(&owner))]
            );
            assert_eq!(b.disk().state(&old)["dirty"], deletion);
            assert_eq!(b.disk().state(&owner)["dirty"], pending_owner);
            assert_eq!(b.cursor(), cursor);
            b.retry_after(1000.).await;
            assert_eq!(
                *b.remote.commit_order.borrow(),
                [&old, &owner, &old].map(String::as_str)
            );
            assert!(b.vault.mutations().await.unwrap().is_empty());
            assert_eq!(b.disk().trace.writes.borrow().len(), writes);
            assert_eq!(b.disk().text(path).as_deref(), Some("owner"));
            assert_eq!(b.entry_id(path).await, owner);
            assert_eq!(
                b.disk().state(&owner)["remote"]["revision"],
                if restore { 3 } else { 2 }
            );
            a.pull(PullMode::Scheduled).await.unwrap();
            assert_eq!(a.entry_id(path).await, owner);
            assert_eq!(a.disk().text(path).as_deref(), Some("owner"));
            assert!(a.disk().text(previous).is_none());
        });
    }
}

#[test]
fn failed_unblock_notification_still_uploads_released_files_once() {
    for live in [false, true] {
        crate::test_support::run_ready(async {
            let (a, b) = pair();
            blocked(&a).await;
            assert_eq!(a.live.notices.get(), 1);
            if live {
                a.start_connected().await.unwrap();
            }
            assert_eq!(a.live.notices.get(), 1);
            a.live.limit.set(None);
            a.live.fail_notice.set(true);
            if live {
                a.engine.apply_policy(&a).await.unwrap();
            } else {
                a.engine.start(&a).await.unwrap();
                a.fire_reconnect().await;
            }
            assert_eq!(a.live.errors.take(), ["notification failed"]);
            assert_eq!(a.remote.uploads.get(), 1);
            assert!(a.vault.mutations().await.unwrap().is_empty());
            a.engine.apply_policy(&a).await.unwrap();
            assert_eq!(a.live.notices.get(), 2);
            b.pull(PullMode::Scheduled).await.unwrap();
            assert_eq!(b.disk().text(PATH).as_deref(), Some("waiting"));
        });
    }
}

#[test]
fn resume_from_connecting_joins_the_pending_handshake() {
    async {
        let a = Rc::new(pair().0);
        let joined = a.during_callback("connecting", async |a| a.engine.resume(&*a).await);
        a.start_connected().await.unwrap();
        joined.await.unwrap();
        assert_eq!(a.live.opens.get(), 1);
        assert!(a.engine.links.session().is_some());
    }
    .now_or_never()
    .expect("joined handshake stalled")
}

#[test]
fn live_limit_change_releases_the_same_mutation_before_deferred_upload() {
    async {
        let (a, _) = pair();
        let id = blocked(&a).await;
        let original = a.disk().state(&id)["dirty"]["mutationId"].clone();
        a.live.deferred.set(true);
        a.start_connected().await.unwrap();
        a.live.notices.set(0);
        a.live.limit.set(Some(1_000_000));
        a.engine.apply_policy(&a).await.unwrap();
        assert_eq!(a.live.notices.get(), 1);
        assert_eq!(a.remote.uploads.get(), 0);
        let pending = a.vault.mutations().await.unwrap();
        assert_eq!(pending.len(), 1);
        assert_eq!(pending[0].mutation_id, original);
        assert_ne!(a.disk().state(&id)["dirty"]["status"], "blocked");
    }
    .now_or_never()
    .unwrap()
}

#[test]
fn scheduler_wakes_a_push_when_all_readers_wait_for_an_unrelated_lease() {
    use futures_util::{StreamExt, stream::FuturesUnordered};
    use sync_resources::memory::Reservation as _;

    for stop in [false, true] {
        crate::test_support::run_ready(async {
            let (a, _) = pair();
            a.start_connected().await.unwrap();
            a.edit(PATH, "pending").await;
            let budget = a.disk().budget();
            let other = budget.exclusive().await.unwrap();
            a.live.events.take();
            let scheduler = &a.engine.core.scheduler;
            scheduler.notify_local(&a).unwrap();
            // Only poll the drain when it has actually been woken.
            let mut pushes = FuturesUnordered::new();
            pushes.push(scheduler.flush_and_wait(&a));
            assert!(pushes.next().now_or_never().is_none());
            // Consume the self-wake from inserting the preparation future.
            assert!(pushes.next().now_or_never().is_none());
            assert_eq!(budget.pending(), 1);
            assert_eq!(a.live.events.take(), ["push"]);
            if stop {
                a.engine.stop(&a, false).unwrap();
                pushes.next().await.unwrap().unwrap();
                assert_eq!(budget.pending(), 0);
                assert_eq!(a.upload_reads.get(), 0);
                other.release();
                a.sync().await.unwrap();
            } else {
                let mut pull = Box::pin(scheduler.request_pull(&a));
                assert!(pull.as_mut().now_or_never().is_none());
                assert!(pushes.next().now_or_never().is_none());
                assert!(a.live.events.borrow().iter().any(|event| event == "pull"));
                assert_eq!(a.upload_reads.get(), 0);
                other.release();
                futures_util::future::try_join(async { pushes.next().await.unwrap() }, pull)
                    .await
                    .unwrap();
            }
            assert_eq!(a.remote.uploads.get(), 1);
            assert!(a.vault.mutations().await.unwrap().is_empty());
        });
    }
}
