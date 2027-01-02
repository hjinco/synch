//! Recovery and restart through the live scheduler and encrypted device pair.
use super::*;
use crate::runtime::StopScope;

#[test]
fn terminal_sync_errors_preserve_pending_edits_until_explicit_restart() {
    for (during_pull, error, reason) in [
        (true, "history", "sync_history_mismatch"),
        (true, "paused", "sync_paused"),
        (false, "paused", "sync_paused"),
    ] {
        async {
            let (a, b) = pair();
            a.engine.start(&a).await.unwrap();
            a.finish_connection().await.unwrap();
            a.edit(PATH, "pending").await;
            a.live.events.take();
            let id = a.entry_id(PATH).await;
            let pending = a.disk().state(&id)["dirty"].clone();
            let expected = if during_pull {
                a.live.fail_pull.set(Some(error));
                vec!["pull", reason]
            } else {
                a.live.fail_upload.set(Some(error));
                vec!["pull", "push", reason]
            };
            assert!(!a.engine.session.scheduler.sync_now(&a).await.unwrap());
            assert_eq!(a.live.errors.take(), [error]);
            assert_eq!(a.live.events.take(), expected);
            a.engine.session.scheduler.notify_local(&a).unwrap();
            a.engine.resume(&a).await.unwrap();
            assert_eq!(a.live.opens.get(), 1);
            assert!(!a.engine.session.scheduler.timers.armed(Timer::Push));
            assert!(!a.engine.session.scheduler.timers.armed(Timer::Reconnect));
            assert!(!a.engine.session.scheduler.timers.armed(Timer::SyncRetry));
            assert_eq!(a.disk().state(&id)["dirty"], pending);
            a.sync().await.unwrap();
            b.pull(PullMode::Scheduled).await.unwrap();
            assert_eq!(b.disk().text(PATH).as_deref(), Some("pending"));
        }
        .now_or_never()
        .unwrap()
    }
}

#[test]
fn missing_restore_confirmation_recovers_the_write_without_resubmitting() {
    for live in [false, true] {
        async {
            let (a, _) = pair();
            a.publish(PATH, "original").await;
            let id = a.entry_id(PATH).await;
            a.remove(PATH).await;
            a.push().await.unwrap();
            if live {
                a.start_connected().await.unwrap();
                a.live.deferred.set(true);
                a.live.events.take();
            }
            a.remote.omit_restore_reply.set(true);
            let entries = vec![crate::history::Entry {
                entry_id: id.clone(),
                revision: 2,
            }];
            let error = history::restore_deleted(&a, entries).await.err().unwrap();
            assert!(error.contains("Restore results do not match"), "{error}");
            if live {
                assert_eq!(a.disk().text(PATH), None);
                assert!(a.live.events.borrow().is_empty());
                a.live.fail_pull.set(Some("offline"));
                a.live.deferred.set(false);
                a.engine.session.scheduler.flush_and_wait(&a).await.unwrap();
                assert_eq!(a.live.errors.take(), ["offline"]);
                a.retry_after(1000.).await;
                assert_eq!(a.live.events.take(), ["pull", "pull", "idle"]);
                assert_eq!(a.live.opens.get(), 1);
                assert!(!a.engine.session.scheduler.timers.armed(Timer::SyncRetry));
            }
            assert_eq!(a.disk().text(PATH).as_deref(), Some("original"));
            assert_eq!(a.remote.restore_requests.get(), 1);
            assert_eq!(a.remote.entries.borrow()[&id].revision, 3);
            assert_eq!(a.cursor(), 3);
        }
        .now_or_never()
        .unwrap()
    }
}

#[test]
fn excluding_a_download_in_flight_retries_without_installing_or_fetching_it_again() {
    async {
        let (a, b) = pair();
        b.sync().await.unwrap();
        a.publish("paper.pdf", "remote").await;
        b.vault.gates.download.close();
        let mut pull = Box::pin(b.engine.session.scheduler.request_pull(&b));
        assert!(pull.as_mut().now_or_never().is_none());
        b.select(selection::DeviceRules::WithoutPdf);
        b.vault.gates.download.open();
        pull.await.unwrap();
        assert!(b.live.errors.borrow().is_empty());
        assert_eq!(b.cursor(), 0);
        assert_eq!(b.disk().text("paper.pdf"), None);
        b.retry_after(1000.).await;
        assert_eq!(b.cursor(), 1);
        assert_eq!(b.vault.trace.downloads.borrow().len(), 1);
        assert_eq!(b.vault.selection.markers.borrow()[0].revision, 1);
        assert_eq!(b.disk().text("paper.pdf"), None);
    }
    .now_or_never()
    .unwrap()
}

#[test]
fn restarting_inside_a_failure_callback_cancels_obsolete_timers() {
    for (handshake, on) in [
        (true, "error"),
        (true, "reconnecting"),
        (false, "error"),
        (false, "retry"),
    ] {
        async {
            let (device, _) = pair();
            let a = Rc::new(device);
            if handshake {
                a.live.offline.set(true);
            } else {
                a.start_connected().await.unwrap();
                a.live.fail_pull.set(Some("offline"));
            }
            let restarted = a.during_callback(on, async |a| {
                a.engine.stop(&*a, StopScope::AutoSync).unwrap();
                a.live.offline.set(false);
                a.engine.start(&*a).await.unwrap()
            });
            if handshake {
                a.engine.start(&*a).await.unwrap();
            } else {
                a.engine.session.scheduler.request_pull(&*a).await.unwrap();
            }
            assert!(restarted.await);
            a.finish_connection().await.unwrap();
            assert_eq!(a.live.opens.get(), 2);
            assert!(!a.engine.session.scheduler.timers.armed(Timer::Reconnect));
            assert!(!a.engine.session.scheduler.timers.armed(Timer::SyncRetry));
            assert_eq!(a.live.errors.take(), ["offline"]);
            a.live.events.take();
            a.engine.session.scheduler.request_pull(&*a).await.unwrap();
            assert_eq!(a.live.events.take(), ["pull", "idle"]);
            assert!(a.live.errors.borrow().is_empty());
        }
        .now_or_never()
        .expect("restart stalled")
    }
}

#[test]
fn quota_stops_once_and_leaves_the_whole_batch_ready_for_restart() {
    async {
        let (a, b) = pair();
        a.sync().await.unwrap();
        a.edit("one.md", "one").await;
        a.edit("two.md", "two").await;
        a.live.events.take();
        let ids = [a.entry_id("one.md").await, a.entry_id("two.md").await];
        let pending = || ids.each_ref().map(|id| a.disk().state(id)["dirty"].clone());
        let before = pending();
        a.live.quota_exceeded.set(true);
        // Both requests must have entered transport before either reports quota.
        a.remote.upload_gate.close();
        let mut push = Box::pin(a.engine.session.scheduler.sync_now(&a));
        assert!(push.as_mut().now_or_never().is_none());
        assert_eq!(a.remote.uploads.get(), 2);
        a.remote.upload_gate.open();
        assert!(!push.await.unwrap());
        assert_eq!(
            a.live.events.take(),
            ["pull", "push", "quota", "storage_quota_exceeded"]
        );
        assert_eq!(a.remote.uploads.get(), 2);
        a.engine.session.scheduler.notify_local(&a).unwrap();
        assert!(!a.engine.session.scheduler.timers.armed(Timer::Push));
        assert!(!a.engine.session.scheduler.timers.armed(Timer::SyncRetry));
        assert_eq!(pending(), before);
        a.live.quota_exceeded.set(false);
        a.sync().await.unwrap();
        b.pull(PullMode::Scheduled).await.unwrap();
        assert_eq!(b.disk().text("one.md").as_deref(), Some("one"));
        assert_eq!(b.disk().text("two.md").as_deref(), Some("two"));
    }
    .now_or_never()
    .unwrap()
}

#[test]
fn paused_upload_from_a_retired_session_cannot_stop_the_restarted_sync() {
    crate::test_support::run_ready(async {
        let (a, b) = pair();
        a.start_connected().await.unwrap();
        a.edit(PATH, "pending").await;
        a.remote.upload_gate.close();
        let mut old = Box::pin(a.engine.session.scheduler.sync_now(&a));
        assert!(old.as_mut().now_or_never().is_none());
        assert_eq!(a.remote.uploads.get(), 1);
        a.engine.stop(&a, StopScope::AutoSync).unwrap();
        a.engine.start(&a).await.unwrap();
        a.live.fail_upload.set(Some("paused"));
        a.remote.upload_gate.open();
        assert!(!old.await.unwrap());
        assert!(a.live.fail_upload.get().is_none());
        assert!(a.live.errors.borrow().is_empty());
        assert!(!a.live.events.borrow().iter().any(|e| e == "sync_paused"));
        assert!(a.engine.session.scheduler.sync_now(&a).await.unwrap());
        b.pull(PullMode::Scheduled).await.unwrap();
        assert_eq!(b.disk().text(PATH).as_deref(), Some("pending"));
    });
}

#[test]
fn paused_credentials_stop_retries_and_leave_edits_for_explicit_restart() {
    async {
        let (a, b) = pair();
        a.edit(PATH, "pending").await;
        a.live.events.take();
        a.live.fail_credentials.set(Some("paused"));
        a.engine.start(&a).await.unwrap();
        a.engine.session.scheduler.notify_local(&a).unwrap();
        a.engine.resume(&a).await.unwrap();
        assert_eq!(a.live.errors.take(), ["paused"]);
        assert_eq!(a.live.events.take(), ["connecting", "sync_paused"]);
        assert_eq!(a.live.opens.get(), 0);
        assert!(!a.engine.session.scheduler.timers.armed(Timer::Reconnect));
        assert!(!a.engine.session.scheduler.timers.armed(Timer::SyncRetry));
        assert!(!a.engine.session.scheduler.timers.armed(Timer::Push));
        assert!(a.engine.has_pending_mutations().await.unwrap());

        a.engine.start_auto_sync(&a).await.unwrap();
        assert_eq!(a.live.opens.get(), 1);
        b.pull(PullMode::Scheduled).await.unwrap();
        assert_eq!(b.disk().text(PATH).as_deref(), Some("pending"));
    }
    .now_or_never()
    .unwrap()
}
