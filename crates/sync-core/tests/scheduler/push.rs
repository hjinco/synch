use sync_core::scheduler::{pages::PAGE, push::*};

#[test]
fn a_paused_pull_grants_only_its_snapshot_of_saves_after_priority_ids() {
    let ids: Vec<_> = (0..=PAGE).map(|n| n.to_string()).collect();
    let mut saves = Saves::default();
    for path in &ids {
        assert!(saves.record(path));
        assert!(!saves.record(path));
    }
    let mut drain = Drain::new(ids.clone(), saves.take(), true);
    assert!(saves.record("new"));
    assert_eq!(drain.read(true), Read::Yield);
    assert_eq!(drain.read(false), Read::Priority(ids[..PAGE].to_vec()));
    assert_eq!(drain.read(false), Read::Priority(ids[PAGE..].to_vec()));
    assert_eq!(
        drain.read(false),
        Read::Saves(ids[ids.len() - 32..].to_vec())
    );
    assert_eq!(drain.read(false), Read::Yield);
    assert!(drain.allows(true, true, true));
    assert!(!drain.allows(true, true, false));
    assert!(!drain.allows(true, false, true));
    assert!(!drain.allows(false, true, true));
    let mut next = Drain::new(vec![], saves.take(), false);
    assert_eq!(next.read(false), Read::Saves(vec!["new".into()]));
    assert_eq!(next.read(false), Read::Pending);
}

#[test]
fn promotion_requires_the_exact_owner_and_releases_only_one_successor() {
    let mut claims = Claims::default();
    assert!(claims.reserve("a", "note".into(), None));
    let waiting = [("b", Some("Note")), ("a", Some("Note"))];
    assert_eq!(
        claims.promote("a", "note", true, true, waiting.into_iter(), "note".into()),
        Promotion::Defer
    );
    assert_eq!(
        claims.promote("a", "Note", true, true, waiting.into_iter(), "note".into()),
        Promotion::Replace(1)
    );
    claims.published("a".into(), "Note".into());
    let mut promote = |id: &str, path: &str, installed| {
        claims.promote(
            id,
            path,
            installed,
            false,
            std::iter::empty(),
            "note".into(),
        )
    };
    assert_eq!(promote("b", "Note", true), Promotion::Defer);
    assert_eq!(promote("a", "note", true), Promotion::Defer);
    assert_eq!(promote("a", "Note", false), Promotion::Defer);
    assert_eq!(promote("a", "Note", true), Promotion::Insert);
    assert_eq!(promote("a", "Note", true), Promotion::Defer);
    assert!(!claims.reserve("c", "note/child".into(), None));
}

#[test]
fn a_soft_stop_drains_inflight_receipts_without_counting_a_cancelled_job() {
    use run::{Command, Event, Run};
    use sync_core::scheduler::turns::StopReason;
    for paused in [false, true] {
        let mut run = Run::new(10);
        for _ in 0..4 {
            run.admit();
        }
        assert_eq!(run.complete(Event::Quota), Command::Stop);
        assert_eq!(run.complete(Event::Interrupted), Command::Continue);
        for (sequence, deleted) in [(13, true), (11, false)] {
            assert_eq!(
                run.complete(Event::Published { sequence, deleted }),
                Command::ReportAndRecheck
            );
        }
        assert_eq!(run.checkpoint(), 11);
        assert_eq!(run.counts(), (3, 2));
        assert!(!run.can_rotate());
        let result = run.finish(paused);
        assert_eq!(result.cursor, 13);
        assert_eq!(result.stop_reason, Some(StopReason::StorageQuotaExceeded));
        assert_eq!(result.should_pull_after_push, !paused);
        assert!(result.has_more);
        assert_eq!(result.files_created_or_updated, 1);
        assert_eq!(result.files_deleted, 1);
    }
}

#[test]
fn recovered_creates_recheck_the_successor_and_stale_bases_force_an_immediate_pull() {
    use run::{Command, Event, Run, Stale};
    for (pending, deleted, pull, more) in [
        (None, true, true, false),
        (Some(true), true, false, true),
        (Some(false), false, false, false),
    ] {
        let mut run = Run::new(7);
        run.admit();
        assert_eq!(run.complete(Event::Recovered), Command::ReadSuccessor);
        run.successor(pending, deleted);
        assert_eq!(run.counts(), (0, 0));
        let result = run.finish(true);
        assert_eq!(result.should_pull_after_push, pull);
        assert_eq!(result.has_more, more);
    }
    let mut run = Run::new(7);
    run.rotated(8);
    run.admit();
    let stale = Stale {
        entry_id: "a".into(),
        base_revision: 3,
    };
    assert_eq!(
        run.complete(Event::Stale(stale)),
        Command::RefreshSelectionAndStop
    );
    assert_eq!(run.checkpoint(), 8);
    let result = run.finish(true);
    assert!(result.should_pull_after_push && result.has_more);
    assert_eq!(result.stale_mutations[0].entry_id, "a");
}
