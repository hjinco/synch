use super::*;
use crate::push::payload::fixture::fake;

#[test]
fn slow_uploads_bound_concurrency_but_do_not_delay_ready_commits() {
    let files = [
        fake(b"first", false),
        fake(b"second", false),
        fake(b"third", false),
    ];
    let v = Vault::with_files(&files);
    for file in &files {
        file.gate.close();
    }
    v.send.close();
    let mut run = std::pin::pin!(PushService::new(0, vec![], Some(2)).push_pending(&v));
    assert!(run.as_mut().now_or_never().is_none());
    assert_eq!(v.attempts(), [1, 1, 0]);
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
    assert_eq!(
        run.now_or_never().unwrap().unwrap().result.mutations_pushed,
        3
    );
    assert_eq!(*v.persisted.borrow(), [1, 2, 0]);
    assert!(v.pending.borrow().is_empty());
    assert!(v.owned.borrow().is_empty());
}

#[test]
fn failed_push_joins_in_flight_uploads_and_retries_only_missing_content() {
    for fail_send in [false, true] {
        let files = [fake(b"note", false), fake(b"note", false)];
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
        assert_eq!(report.result.should_pull_after_push, !fail_send);
        assert_eq!(v.attempts(), if fail_send { [1, 1] } else { [1, 2] });
        assert!(v.pending.borrow().is_empty());
        assert_eq!(v.cursor.get(), if fail_send { 2 } else { 0 });
    }
}

#[test]
fn missing_blobs_are_all_forgotten_before_the_first_rejection_is_returned() {
    for count in [1, 2] {
        let files: Vec<_> = (0..count).map(|_| fake(b"note", false)).collect();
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
        assert_eq!(v.finish().result.mutations_pushed, count);
        assert_eq!(v.attempts(), vec![2; count]);
        assert!(v.pending.borrow().is_empty());
    }
}

#[test]
fn quota_commits_only_the_prefix_and_releases_later_files() {
    let files = [
        fake(b"one", false),
        fake(b"two", false),
        fake(b"three", false),
    ];
    files[1].uploaded.set(Some(payload::Uploaded::Quota));
    let v = Vault::with_files(&files);
    let done = v.finish();
    assert!(
        done.result.stop_reason == Some(StopReason::StorageQuotaExceeded) && done.result.has_more
    );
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
    let files: Vec<_> = (0..125).map(|_| fake(b"note", false)).collect();
    for file in &files {
        file.gate.close();
    }
    let v = Vault::with_files(&files);
    let mut run = std::pin::pin!(PushService::new(0, vec![], Some(12)).push_pending(&v));
    assert!(run.as_mut().now_or_never().is_none());
    assert_eq!(v.opened.borrow().len(), 12);
    v.interrupt.set(true);
    for file in &files[1..] {
        file.gate.open();
    }
    assert!(run.as_mut().now_or_never().is_none());
    files[0].gate.open();
    let report = run.now_or_never().unwrap().unwrap();
    assert!(report.result.has_more);
    assert_eq!(v.persisted.borrow().len(), 12);
    assert_eq!(v.pending.borrow().len(), 113);
    assert_eq!(v.cursor.get(), 12);
    v.interrupt.set(false);
    v.finish();
    assert_eq!(v.cursor.get(), 125);
    assert_eq!(v.attempts(), vec![1; 125]);
    assert!(v.pending.borrow().is_empty());
}
