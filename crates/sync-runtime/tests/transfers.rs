use sync_runtime::pull_run::{Applied, PageAction, PullRun, Totals};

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
