use super::*;

fn accepted(cursor: u64) -> Accepted {
    Accepted {
        entry_id: "a".into(),
        cursor,
        deleted: false,
    }
}

#[test]
fn quota_stops_admission_but_preserves_the_ready_prefix() {
    let mut run = PushRun::new(10, vec![], None);
    let count = run.prepared(&[
        ("a".into(), Prepared::Ready),
        ("b".into(), Prepared::Quota),
        ("c".into(), Prepared::Blocked),
    ]);
    assert_eq!(count, 2);
    assert!(run.stopped());
    assert_eq!(run.queue.capacity(), 0);
    run.accepted(vec![accepted(12)]);
    assert_eq!(run.checkpoint(), 10);
    let report = run.finish(false);
    let result = report.result;
    assert!(result.stop_reason.is_some() && !report.blocked && result.should_pull_after_push);
    assert_eq!(result.cursor, 12);
}

#[test]
fn acknowledgement_closes_gaps_and_resets_only_that_entrys_retries() {
    let mut run = PushRun::new(10, vec![], None);
    let retry = |id: &str| (id.to_owned(), Prepared::Retry);
    assert_eq!(run.prepared(&[retry("a"), retry("b")]), 2);
    assert!(run.queue.capacity() > 0);
    run.accepted(vec![accepted(13), accepted(12)]);
    run.prepared(&[retry("a")]);
    assert!(run.queue.capacity() > 0);
    run.accepted(vec![Accepted {
        deleted: true,
        ..accepted(11)
    }]);
    run.rejected(Rejected::Retry {
        entry_id: "b".into(),
    });
    assert!(!run.stopped());
    assert_eq!(run.queue.capacity(), 0);
    assert_eq!(run.checkpoint(), 13);
    assert!(run.stalled());
    let result = run.finish(false).result;
    assert_eq!(result.cursor, 13);
    assert_eq!(
        (result.files_deleted, result.files_created_or_updated),
        (1, 2)
    );
    assert_eq!(result.mutations_requeued, 4);
    assert!(!result.should_pull_after_push);
}

#[test]
fn stale_rejection_requests_a_pull_even_without_a_cursor_gap() {
    let mut run = PushRun::new(10, vec![], None);
    run.rejected(Rejected::Stale {
        entry_id: "a".into(),
        base_revision: 3,
    });
    assert!(run.stopped());
    assert_eq!(run.queue.capacity(), 0);
    run.rejected(Rejected::Conflict {
        conflicts_created: 1,
    });
    assert!(run.stopped());
    let report = run.finish(false);
    let result = report.result;
    assert!(result.should_pull_after_push);
    assert_eq!(result.stale_mutations[0].base_revision, 3);
}
