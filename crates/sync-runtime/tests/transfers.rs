use sync_runtime::pull_run::{Applied, PageAction, PullRun, Totals};
use sync_runtime::push_run::{Accepted, Flow, Prepared, PushRun, Rejected};

fn applied(window: &[u64], deferred: &[u64]) -> Applied {
    Applied {
        window: window.to_vec(),
        deferred: deferred.to_vec(),
        totals: Totals {
            entries_applied: (window.len() - deferred.len()) as u64,
            ..Totals::default()
        },
    }
}

#[test]
fn prefetch_only_deduplicates_until_the_current_window_completes() {
    let mut run = PullRun::new(4, 2, false);
    assert_eq!(run.receive(vec!["a".into(), "a".into()]), [0]);
    assert_eq!(run.page(12, true, 1), Ok(PageAction::Buffer));
    assert_eq!(run.page(12, true, 3), Ok(PageAction::Apply));
    assert_eq!(run.receive(vec!["a".into(), "b".into()]), [1]);
    assert!(run.page(12, false, 1).is_err());
    assert!(run.finish(None).is_err());
    assert_eq!(run.applied(applied(&[5, 8, 9], &[9, 8])), Ok(Some(7)));
    assert_eq!(run.page(12, false, 3), Ok(PageAction::Apply));
    assert_eq!(run.applied(applied(&[8, 9, 10], &[])), Ok(Some(12)));
    assert!(!run.needs_final_cursor());
    let result = run.finish(None).unwrap();
    assert_eq!(result.cursor, 12);
    assert_eq!(result.totals.entries_applied, 4);
}

#[test]
fn empty_final_page_respects_concurrent_advances() {
    let mut run = PullRun::new(4, 1, false);
    run.page(12, true, 2).unwrap();
    assert_eq!(run.applied(applied(&[9, 5], &[])), Ok(Some(9)));
    assert_eq!(run.page(12, false, 0), Ok(PageAction::Finish));
    assert!(run.needs_final_cursor());
    assert!(run.finish(None).is_err());
    assert_eq!(run.finish(Some(9)).unwrap().cursor, 12);
    assert_eq!(run.finish(Some(15)).unwrap().cursor, 15);
}

#[test]
fn a_deferred_suffix_caps_the_final_checkpoint_without_rewinding() {
    let mut run = PullRun::new(10, 1, false);
    run.page(12, false, 3).unwrap();
    assert_eq!(run.applied(applied(&[5, 8, 9], &[9, 8])), Ok(None));
    assert_eq!(run.finish(Some(10)).unwrap().cursor, 10);
}

#[test]
fn re_inclusion_requires_one_snapshot_even_when_the_delta_is_empty() {
    let mut run = PullRun::new(4, 1, true);
    assert_eq!(run.page(12, true, 5), Ok(PageAction::Buffer));
    assert!(run.page(13, false, 5).is_err());
    let mut empty = PullRun::new(4, 1, true);
    assert_eq!(empty.page(12, false, 0), Ok(PageAction::IncludeDeferred));
    assert_eq!(empty.applied(applied(&[2], &[])), Ok(Some(12)));
}

fn accepted(cursor: u64) -> Accepted {
    Accepted {
        entry_id: "a".into(),
        cursor,
        deleted: false,
    }
}

#[test]
fn quota_stops_admission_but_preserves_the_ready_prefix() {
    let mut run = PushRun::new(10);
    let selection = run.prepared(vec![
        Prepared::Ready,
        Prepared::StopAfterBatch,
        Prepared::Blocked,
    ]);
    assert_eq!(selection.count, 2);
    assert_eq!(selection.flow, Flow::Stop);
    run.accepted(vec![accepted(12)]);
    let result = run.finish();
    assert!(result.quota_exceeded && !result.blocked && result.should_pull_after_push);
    assert_eq!((result.checkpoint, result.cursor), (10, 12));
}

#[test]
fn acknowledgement_closes_gaps_and_resets_only_that_entrys_retries() {
    let mut run = PushRun::new(10);
    let retry = |id: &str| Prepared::Retry {
        entry_id: id.into(),
    };
    assert_eq!(
        run.prepared(vec![retry("a"), retry("b")]).flow,
        Flow::Continue
    );
    run.accepted(vec![accepted(13), accepted(12)]);
    assert_eq!(run.prepared(vec![retry("a")]).flow, Flow::Continue);
    run.accepted(vec![Accepted {
        deleted: true,
        ..accepted(11)
    }]);
    assert_eq!(
        run.rejected(Rejected::Retry {
            entry_id: "b".into()
        }),
        Flow::Drain
    );
    let result = run.finish();
    assert_eq!((result.checkpoint, result.cursor), (13, 13));
    assert_eq!(
        (result.files_deleted, result.files_created_or_updated),
        (1, 2)
    );
    assert_eq!(result.mutations_requeued, 4);
    assert!(result.repeated_retry && !result.should_pull_after_push);
}

#[test]
fn stale_rejection_requests_a_pull_even_without_a_cursor_gap() {
    let mut run = PushRun::new(10);
    assert_eq!(
        run.rejected(Rejected::Stale {
            entry_id: "a".into(),
            base_revision: 3
        }),
        Flow::Stop
    );
    assert_eq!(
        run.rejected(Rejected::Conflict {
            conflicts_created: 1
        }),
        Flow::Stop
    );
    let result = run.finish();
    assert!(result.should_pull_after_push);
    assert_eq!(result.stale_mutations[0].base_revision, 3);
}
