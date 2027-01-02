use super::*;
use serde_json::{from_value, json};

fn rows(ids: &[&str]) -> Vec<Candidate> {
    ids.iter()
        .map(|id| Candidate {
            entry_id: id.to_string(),
            blocked: false,
        })
        .collect()
}

fn next(d: &mut Driver) -> Step {
    d.advance(false, false, false).unwrap()
}

#[test]
fn priority_owner_blocks_regular_work_until_local_apply_and_checkpoint_follows_probe() {
    let end = (1_u64 << 53) - 1;
    let mut d = Driver::new(end - 1, vec!["a".into(), "b".into(), "a".into()], None);
    assert_eq!(next(&mut d), Step::Priority);
    assert_eq!(d.ids(), ["a", "b"]);
    assert_eq!(d.loaded(rows(&["a", "b"]), vec![], false).unwrap(), [0, 1]);
    assert_eq!(d.workers(false), ["a", "b"]);
    assert_eq!(next(&mut d), Step::Wait);
    d.ready("a".into(), Completion::Ready).unwrap();
    assert_eq!(next(&mut d), Step::Priority);
    assert!(
        d.loaded(rows(&["a", "b"]), vec![], false)
            .unwrap()
            .is_empty()
    );
    assert_eq!(d.advance(false, true, false).unwrap(), Step::Commit);
    assert_eq!(d.ids(), ["a"]);
    d.match_results(
        &[&crate::transfer::v2::push::whole::tests::publication(
            json!({
                "mutationId":"m","entryId":"a","op":"delete","baseRevision":4
            }),
        )],
        from_value(
            json!([{"mutationId":"m","entryId":"a","status":"accepted","revision":5,"cursor":end}]),
        )
        .unwrap(),
    )
    .unwrap();
    assert_eq!(d.checkpoint(), end - 1);
    assert!(d.advance(false, false, false).is_err());
    d.applied().unwrap();
    d.ready("b".into(), Completion::Blocked).unwrap();
    assert_eq!(next(&mut d), Step::Priority);
    assert!(d.loaded(rows(&["b"]), vec![], false).unwrap().is_empty());
    assert_eq!(next(&mut d), Step::Commit);
    assert_eq!(d.ids(), ["b"]);
    assert_eq!(next(&mut d), Step::Priority);
    d.loaded(vec![], vec![], false).unwrap();
    assert_eq!(next(&mut d), Step::Regular);
    d.loaded(vec![], vec![], false).unwrap();
    assert_eq!(next(&mut d), Step::Drain);
    assert_eq!(next(&mut d), Step::Regular);
    assert_eq!(d.limit(), 1);
    d.loaded(vec![], vec![], false).unwrap();
    assert_eq!(next(&mut d), Step::Checkpoint);
    assert_eq!(d.checkpoint(), end);
    assert_eq!(next(&mut d), Step::Done);
    assert!(!d.has_more);
    assert_eq!(d.finish().cursor, end);
}

#[test]
fn interrupt_during_read_discards_candidates_but_probes_past_deferred_pages() {
    let mut d = Driver::new(0, vec![], None);
    assert_eq!(next(&mut d), Step::Regular);
    assert!(d.loaded(rows(&["a"]), vec![], true).unwrap().is_empty());
    assert!(d.workers(false).is_empty());
    assert_eq!(next(&mut d), Step::Drain);
    assert_eq!(next(&mut d), Step::Regular);
    d.loaded(rows(&["hidden"]), vec!["hidden".into()], true)
        .unwrap();
    assert_eq!(next(&mut d), Step::Regular);
    assert_eq!(d.ids(), ["hidden"]);
    d.loaded(rows(&["a"]), vec![], true).unwrap();
    assert_eq!(next(&mut d), Step::Done);
    assert!(d.has_more);
}

#[test]
fn quota_releases_the_whole_batch_and_reconciles_restored_deletes_after_drain() {
    let mut d = Driver::new(0, vec![], None);
    assert_eq!(next(&mut d), Step::Regular);
    d.loaded(rows(&["delete", "quota", "later"]), vec![], false)
        .unwrap();
    d.workers(false);
    d.ready("later".into(), Completion::Blocked).unwrap();
    d.ready("delete".into(), Completion::Ready).unwrap();
    d.ready("quota".into(), Completion::Quota).unwrap();
    assert_eq!(next(&mut d), Step::Commit);
    assert_eq!(d.ids(), ["delete", "quota", "later"]);
    assert_eq!(d.prefix(), 2);
    d.defer("delete".into(), Deferral::Restored);
    assert_eq!(next(&mut d), Step::Drain);
    assert_eq!(next(&mut d), Step::Reconcile);
    assert_eq!(next(&mut d), Step::Done);
    let report = d.finish();
    assert!(report.has_more && report.stop_reason.is_some());
}

#[test]
fn repeated_requeue_stalls_only_if_no_pull_or_interrupt_can_make_progress() {
    for interrupt in [false, true] {
        let mut d = Driver::new(0, vec![], None);
        for _ in 0..2 {
            assert_eq!(next(&mut d), Step::Regular);
            d.loaded(rows(&["a"]), vec![], false).unwrap();
            d.workers(false);
            d.ready("a".into(), Completion::Retry).unwrap();
            assert_eq!(next(&mut d), Step::Commit);
        }
        assert_eq!(next(&mut d), Step::Drain);
        assert_eq!(next(&mut d), Step::Regular);
        d.loaded(rows(&["a"]), vec![], false).unwrap();
        assert_eq!(
            d.advance(interrupt, false, false).unwrap(),
            if interrupt { Step::Done } else { Step::Stalled }
        );
    }
}
