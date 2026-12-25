use sync_core::scheduler::{pages::*, push::*, window::Slot};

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
fn only_a_full_homogeneous_tail_can_refill_on_regular_slots() {
    let page = Page::new(true, true);
    let limit = listing_window(Some(u64::MAX));
    assert_eq!(limit, 500);
    assert_eq!(listing_window(None), PAGE);
    assert!(page.extend(PAGE, limit));
    assert!(!page.extend(PAGE - 1, limit));
    assert!(!page.extend(limit, limit));
    assert!(!Page::new(true, false).extend(PAGE, limit));
    let count = |mut refill: Refills| {
        let mut count = 0;
        assert!(!refill.request(&page, Slot::SaveOnly, false, 0));
        assert!(!refill.request(&page, Slot::Regular, true, 0));
        assert!(!refill.request(&page, Slot::Regular, false, PAGE));
        while refill.request(&page, Slot::Regular, false, PAGE - 1) {
            count += 1;
        }
        count
    };
    for (kind, wide, expected) in [
        (Kind::Direct, true, 115),
        (Kind::Direct, false, 35),
        (Kind::Metadata, true, 5),
        (Kind::Metadata, false, 0),
        (Kind::Mixed, true, 0),
    ] {
        let jobs = std::iter::repeat_n(kind, limit);
        assert_eq!(
            count(page.refills(jobs.clone(), limit, true, wide)),
            expected
        );
        assert_eq!(count(page.refills(jobs.clone(), limit, false, wide)), 0);
        assert_eq!(count(page.refills(jobs.clone(), limit + 1, true, wide)), 0);
        assert_eq!(
            count(Page::new(false, true).refills(jobs, limit, true, wide)),
            0
        );
    }
    let mut jobs = vec![Kind::Direct; limit];
    jobs[limit - 1] = Kind::Metadata;
    assert_eq!(count(page.refills(jobs.into_iter(), limit, true, true)), 0);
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
fn stop_precedes_saves_and_promotion_budget_is_shared_across_windows() {
    let mut page = Page::new(true, true);
    assert_eq!(page.admission(true, true, true), Admission::Quota);
    assert_eq!(page.admission(false, true, true), Admission::Yield);
    assert_eq!(page.admission(false, false, true), Admission::Promote);
    page.promoted(PAGE);
    assert_eq!(page.admission(false, false, true), Admission::Continue);
    let mut refill = page.refills([Kind::Direct; PAGE].into_iter(), PAGE, true, true);
    assert!(!refill.request(&page, Slot::Regular, false, 0));
    assert!(!recheck(0, true, true));
    assert!(!recheck(1, false, false));
    assert!(recheck(1, false, true));
    assert!(recheck(1, true, false));
    assert!(recheck(PAGE, false, false));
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
