use super::*;
use crate::driver::StopReason;
use crate::transfer::v2::push::whole::payload::fixture::fake;
use sync_protocol::transport::v2::Uploaded;

#[test]
fn slow_uploads_bound_concurrency_but_do_not_delay_ready_commits() {
    let files = [fake(b"first"), fake(b"second"), fake(b"third")];
    let v = Vault::with_files(&files);
    for file in &files {
        file.gate.close();
    }
    v.send.close();
    let mut run = std::pin::pin!(
        PushService::new(0, vec![], Some(2)).push_pending(&v, async || v.reconcile().await)
    );
    assert!(run.as_mut().now_or_never().is_none());
    assert_eq!(v.attempts(), [1, 1, 0]);
    assert!(v.staged.borrow()[&2].ciphertext().is_some());
    assert!(v.sent.borrow().is_empty());
    v.files[1].gate.open();
    v.timer.open();
    assert!(run.as_mut().now_or_never().is_none());
    assert_eq!(v.attempts(), [1, 1, 1]);
    assert_eq!(*v.sent.borrow(), [vec![1]]);
    v.files[2].gate.open();
    assert!(run.as_mut().now_or_never().is_none());
    assert!(v.persisted.borrow().is_empty());
    v.send.open();
    assert!(run.as_mut().now_or_never().is_none());
    assert_eq!(*v.persisted.borrow(), [1, 2]);
    v.files[0].gate.open();
    assert_eq!(run.now_or_never().unwrap().unwrap().mutations_pushed, 3);
    assert_eq!(*v.persisted.borrow(), [1, 2, 0]);
    assert!(v.pending.borrow().is_empty());
    assert!(v.owned.borrow().is_empty());
}

#[test]
fn failed_push_joins_in_flight_uploads_and_retries_only_missing_content() {
    for fail_send in [false, true] {
        let files = [fake(b"note"), fake(b"note")];
        let mut v = Vault {
            fail_send,
            ..Vault::with_files(&files)
        };
        v.files[1].gate.close();
        v.files[1].fail_upload.set(!fail_send);
        {
            let mut run = std::pin::pin!(v.run());
            assert!(run.as_mut().now_or_never().is_none());
            v.timer.open();
            assert!(run.as_mut().now_or_never().is_none());
            assert_eq!(*v.sent.borrow(), [vec![0]]);
            assert_eq!(v.completed.borrow().is_empty(), fail_send);
            v.files[1].gate.open();
            let error = run.now_or_never().unwrap().err().unwrap();
            assert_eq!(
                error,
                if fail_send {
                    "disconnected"
                } else {
                    "upload failed"
                }
            );
        }
        assert!(v.owned.borrow().is_empty());
        assert_eq!(
            *v.pending.borrow(),
            if fail_send {
                BTreeSet::from([0, 1])
            } else {
                BTreeSet::from([1])
            }
        );
        assert_eq!(v.cursor.get(), 0);
        v.fail_send = false;
        let report = v.finish();
        // If the first file was already persisted, the retry only sees cursor 2.
        // Pull must fill that gap before the durable checkpoint can advance.
        assert_eq!(report.should_pull_after_push, !fail_send);
        assert_eq!(v.attempts(), if fail_send { [1, 1] } else { [1, 2] });
        assert!(v.pending.borrow().is_empty());
        assert_eq!(v.cursor.get(), if fail_send { 2 } else { 0 });
    }
}

#[test]
fn missing_blobs_are_all_forgotten_before_the_first_rejection_is_returned() {
    for count in [1, 2] {
        let files: Vec<_> = (0..count).map(|_| fake(b"note")).collect();
        let v = Vault::with_files(&files);
        v.missing.set(true);
        assert_eq!(
            v.run().now_or_never().unwrap().err().unwrap(),
            "blob_not_staged"
        );
        assert_eq!(v.attempts(), vec![1; count]);
        assert_eq!(v.pending.borrow().len(), count);
        assert_eq!(v.cursor.get(), 0);
        v.missing.set(false);
        assert_eq!(v.finish().mutations_pushed, count);
        assert_eq!(v.attempts(), vec![2; count]);
        assert!(v.pending.borrow().is_empty());
    }
}

#[test]
fn quota_commits_only_the_prefix_and_releases_later_files() {
    let files = [fake(b"one"), fake(b"two"), fake(b"three")];
    files[1].uploaded.set(Some(Uploaded::Quota));
    let v = Vault::with_files(&files);
    let done = v.finish();
    assert!(done.stop_reason == Some(StopReason::StorageQuotaExceeded) && done.has_more);
    assert_eq!(*v.persisted.borrow(), [0]);
    assert_eq!(*v.pending.borrow(), BTreeSet::from([1, 2]));
    assert_eq!(v.released.borrow().len(), 3);
    files[1].uploaded.set(None);
    v.finish();
    assert_eq!(v.attempts(), [1, 2, 1]);
    assert_eq!(v.cursor.get(), 3);
    assert!(v.pending.borrow().is_empty());
}

#[test]
fn interruption_drains_started_workers_and_resumes_from_the_checkpoint() {
    let files: Vec<_> = (0..125).map(|_| fake(b"note")).collect();
    for file in &files {
        file.gate.close();
    }
    let v = Vault::with_files(&files);
    let mut run = std::pin::pin!(
        PushService::new(0, vec![], Some(12)).push_pending(&v, async || v.reconcile().await)
    );
    assert!(run.as_mut().now_or_never().is_none());
    assert_eq!(v.opened.borrow().len(), 13);
    assert_eq!(v.staged.borrow().len(), 13);
    assert_eq!(v.attempts().iter().sum::<usize>(), 12);
    v.interrupt.set(true);
    for file in &files[1..] {
        file.gate.open();
    }
    assert!(run.as_mut().now_or_never().is_none());
    files[0].gate.open();
    let report = run.now_or_never().unwrap().unwrap();
    assert!(report.has_more);
    assert_eq!(v.persisted.borrow().len(), 12);
    assert_eq!(v.released.borrow().len(), 13);
    assert!(v.staged.borrow().is_empty());
    assert_eq!(v.attempts().iter().sum::<usize>(), 12);
    assert_eq!(v.pending.borrow().len(), 113);
    assert_eq!(v.cursor.get(), 12);
    v.interrupt.set(false);
    v.finish();
    assert_eq!(v.cursor.get(), 125);
    assert_eq!(v.attempts(), vec![1; 125]);
    assert!(v.pending.borrow().is_empty());
}

#[test]
fn quota_or_failure_releases_queued_ciphertext_without_sending_or_recording_it() {
    for quota in [true, false] {
        let files = [fake(b"one"), fake(b"two"), fake(b"three")];
        files[0].gate.close();
        files[0].fail_upload.set(!quota);
        if quota {
            files[0].uploaded.set(Some(Uploaded::Quota));
        }
        let v = Vault::with_files(&files);
        let mut run = std::pin::pin!(
            PushService::new(0, vec![], Some(1)).push_pending(&v, async || v.reconcile().await)
        );
        assert!(run.as_mut().now_or_never().is_none());
        assert_eq!(*v.opened.borrow(), [0, 1]);
        assert!(v.staged.borrow()[&1].ciphertext().is_some());
        v.timer.open();
        assert!(run.as_mut().now_or_never().is_none());
        assert!(v.sent.borrow().is_empty());
        files[0].gate.open();
        let result = run.now_or_never().unwrap();
        if quota {
            assert_eq!(
                result.unwrap().stop_reason,
                Some(StopReason::StorageQuotaExceeded)
            );
        } else {
            assert_eq!(result.err().unwrap(), "upload failed");
        }
        assert_eq!(v.attempts(), [1, 0, 0]);
        assert!(v.owned.borrow().is_empty() && v.staged.borrow().is_empty());
        assert!(v.sent.borrow().is_empty());
        assert_eq!(v.pending.borrow().len(), 3);
        files[0].uploaded.set(None);
        assert_eq!(v.finish().mutations_pushed, 3);
        assert_eq!(v.attempts(), [2, 1, 1]);
    }
}

#[test]
fn draining_after_a_sibling_failure_or_quota_never_starts_a_scheduled_put() {
    for quota in [false, true] {
        let files = [fake(b"one"), fake(b"two"), fake(b"three"), fake(b"four")];
        for file in &files {
            file.gate.close();
        }
        files[1].fail_upload.set(!quota);
        if quota {
            files[1].uploaded.set(Some(Uploaded::Quota));
        }
        let v = Vault::with_files(&files);
        let mut run = std::pin::pin!(
            PushService::new(0, vec![], Some(2)).push_pending(&v, async || v.reconcile().await)
        );
        assert!(run.as_mut().now_or_never().is_none());
        assert_eq!(v.attempts(), [1, 1, 0, 0]);
        // The first completion schedules a replacement. The second ends
        // the run before that replacement receives its first poll.
        files[0].gate.open();
        files[1].gate.open();
        let result = run.as_mut().now_or_never();
        assert_eq!(v.attempts(), [1, 1, 0, 0]);
        let result = result.expect("cleanup must not wait for an unstarted PUT");
        if quota {
            assert_eq!(
                result.unwrap().stop_reason,
                Some(StopReason::StorageQuotaExceeded)
            );
            assert_eq!(*v.persisted.borrow(), [0]);
        } else {
            assert_eq!(result.err().unwrap(), "upload failed");
        }
        assert!(v.owned.borrow().is_empty() && v.staged.borrow().is_empty());
    }
}

#[test]
fn a_commit_that_stops_push_prevents_first_poll_of_the_next_put() {
    for fail_send in [false, true] {
        let files = [fake(b"one"), fake(b"two"), fake(b"three")];
        for file in &files {
            file.gate.close();
        }
        let v = Vault {
            pressure: true,
            reject: (!fail_send).then_some(0),
            fail_send,
            ..Vault::with_files(&files)
        };
        v.later.close();
        let mut run = std::pin::pin!(
            PushService::new(0, vec![], Some(1)).push_pending(&v, async || v.reconcile().await)
        );
        assert!(run.as_mut().now_or_never().is_none());
        files[0].gate.open();
        let result = run.as_mut().now_or_never();
        assert_eq!(v.attempts(), [1, 0, 0]);
        assert_eq!(*v.opened.borrow(), [0, 1]);
        let result = result.expect("stopped push must not start PUT 1 while draining");
        if fail_send {
            assert_eq!(result.err().unwrap(), "disconnected");
        } else {
            assert!(result.unwrap().should_pull_after_push);
        }
        assert!(v.owned.borrow().is_empty() && v.staged.borrow().is_empty());
        assert_eq!(v.pending.borrow().len(), 3);
    }
}
