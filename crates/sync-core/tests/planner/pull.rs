use super::{EntryId, Planner, file, moved};
use std::collections::{BTreeMap, BTreeSet};
use sync_core::{
    cursor::PullPrefixes,
    incoming::Plan,
    planner::pull::{
        Checkpoint, Listed, Open,
        install::{Apply, Displaced, Download, Live, Next, Occupied, Replacement},
        merge::{Evidence, Merge, Prepare, Result as Decision},
    },
    scheduler::pull::{Barriers, Run},
};

#[test]
fn a_closed_rotation_releases_only_the_drafts_that_followed_their_file() {
    let mut rows = [moved(1, 2), moved(2, 3), moved(3, 1)];
    rows[1].1.local = Some(file(2, 9));
    let exact = BTreeMap::from([
        (EntryId(1), file(2, 1)),
        (EntryId(2), file(3, 9)),
        (EntryId(3), file(1, 3)),
    ]);
    for round in 0..6 {
        let issue = || {
            let plan = Planner::new(rows).unwrap().rotation(3, 1024).unwrap();
            if round < 3 {
                plan
            } else {
                plan.restore().unwrap()
            }
            .persisted()
        };
        assert_eq!(
            issue().verified(&exact).unwrap(),
            BTreeSet::from([EntryId(2)])
        );
        let mut partial = exact.clone();
        partial.remove(&EntryId(1));
        assert!(issue().verified(&partial).is_err());
        partial.insert(EntryId(1), file(2, 7));
        assert!(issue().verified(&partial).is_err());
        partial.insert(EntryId(1), file(1, 1));
        assert!(issue().verified(&partial).is_err());
        rows.rotate_left(1);
    }
    assert!(Planner::new(rows).unwrap().rotation(2, 1024).is_err());
    rows[0].1.same_root = false;
    assert!(Planner::new(rows).unwrap().rotation(3, 1024).is_err());
    let chain = [moved(1, 2), moved(2, 3)];
    assert!(Planner::new(chain).unwrap().rotation(2, 1024).is_err());
}

#[test]
fn authenticated_deletions_and_unknown_sizes_never_overtake_recovery() {
    let run = Run::new(12, BTreeMap::from([("a".into(), 7)]));
    for (kind, ready) in [
        (Listed::Live, Open::Authenticate),
        (Listed::UnpricedWhole, Open::InspectExclusion),
        (Listed::Deleted, Open::Delete),
    ] {
        assert_eq!(run.open("a", 6, kind, true, true), Open::Stale);
        assert_eq!(run.open("a", 7, kind, true, true), Open::Defer);
        assert_eq!(run.open("a", 8, kind, false, true), Open::ResumeClaim);
        assert_eq!(run.open("a", 8, kind, false, false), ready);
    }
}

#[test]
fn a_deferred_page_cannot_advance_a_streaming_prefix_or_a_read_only_replica() {
    let mut run = Run::new(5, BTreeMap::new());
    run.listed(20);
    let mut prefixes = PullPrefixes::<2>::new([6, 7, 9, 12]);
    assert_eq!(run.prefix(Default::default(), &mut prefixes, 1), None);
    assert_eq!(run.prefix(Default::default(), &mut prefixes, 0), Some(6));
    for barriers in [
        Barriers {
            moves: true,
            ..Default::default()
        },
        Barriers {
            missing: true,
            ..Default::default()
        },
        Barriers {
            replay: true,
            ..Default::default()
        },
        Barriers {
            deferred: Some(8),
            ..Default::default()
        },
    ] {
        assert_eq!(run.prefix(barriers, &mut prefixes, 2), None);
    }
    assert_eq!(
        run.checkpoint(
            Barriers {
                missing: true,
                ..Default::default()
            },
            false
        ),
        Checkpoint::Missing
    );
    assert_eq!(
        run.checkpoint(
            Barriers {
                deferred: Some(8),
                ..Default::default()
            },
            true
        ),
        Checkpoint::Save {
            cursor: 7,
            incomplete_replica: true
        }
    );
    assert_eq!(run.prefix(Default::default(), &mut prefixes, 3), None);
    assert_eq!(run.prefix(Default::default(), &mut prefixes, 2), Some(11));
    run.persisted(11, true);
    assert_eq!(
        run.checkpoint(Default::default(), false),
        Checkpoint::Save {
            cursor: 11,
            incomplete_replica: false
        }
    );
}

#[test]
fn a_replay_checks_the_incoming_bytes_before_considering_a_new_download() {
    let plan = Download {
        replay: true,
        installed_source: true,
        supported: false,
        read_only: false,
    };
    assert_eq!(plan.inspect(true, true), Next::VerifyJournal);
    assert_eq!(
        plan.observed(Live::compare(Some("new"), Some("new"), Some("old"))),
        Next::AlreadyInstalled
    );
    assert_eq!(
        plan.observed(Live::compare(Some("old"), Some("new"), Some("old"))),
        Next::CheckSource
    );
    assert_eq!(
        plan.observed(Live::compare(None, None, None)),
        Next::RecoverAppend
    );
    assert_eq!(
        Download {
            read_only: true,
            ..plan
        }
        .observed(Live::compare(Some("edit"), Some("new"), Some("old"))),
        Next::Defer
    );
    assert_eq!(plan.checked(false), Next::Recheck);
    assert_eq!(plan.checked(true), Next::Unsupported);
    let first = Download {
        replay: false,
        installed_source: false,
        supported: true,
        ..plan
    };
    assert_eq!(first.inspect(true, true), Next::Defer);
    assert_eq!(first.inspect(false, true), Next::Fetch);
}

#[test]
fn an_occupied_old_name_needs_both_authorization_and_a_vacant_destination() {
    let ack = Plan::<()>::Acknowledge { same: false }.acknowledgement();
    let occupied = || Displaced {
        versioned: true,
        authorized: true,
        deleted: false,
        moved: true,
        claimed: false,
        staged: true,
    };
    assert_eq!(occupied().resolve(ack.is_some()), Occupied::CheckVacancy);
    assert_eq!(
        Displaced {
            claimed: true,
            ..occupied()
        }
        .resolve(ack.is_some()),
        Occupied::Defer
    );
    assert_eq!(
        Displaced {
            deleted: true,
            ..occupied()
        }
        .resolve(ack.is_some()),
        Occupied::Retire
    );
    assert_eq!(
        Displaced {
            authorized: false,
            deleted: true,
            ..occupied()
        }
        .resolve(ack.is_some()),
        Occupied::Defer
    );
    assert_eq!(
        occupied().resolve(Plan::<()>::Move.acknowledgement().is_some()),
        Occupied::Defer
    );
    let state = Replacement {
        replay: true,
        recorded: false,
        replacing: true,
        source_exists: false,
    };
    assert!(!state.check_destination(true));
    assert_eq!(state.apply(ack, true), Apply::FinishPublished);
    let new = Replacement {
        replay: false,
        ..state
    };
    assert!(new.check_destination(true));
    assert_eq!(new.apply(ack, true), Apply::Accept { same: false });
    assert_eq!(
        Replacement {
            recorded: true,
            source_exists: true,
            ..state
        }
        .apply(ack, true),
        Apply::Defer
    );
}

#[test]
fn merge_follows_a_local_rename_and_only_queues_an_actual_change() {
    let plan = Merge { replay: false };
    assert_eq!(plan.prepare("A", "B", "A"), Prepare::ReadHistory("B"));
    assert_eq!(plan.prepare("A", "B", "C"), Prepare::ReadHistory("C"));
    assert_eq!(plan.observed(Evidence::Capacity), Decision::Defer);
    assert_eq!(plan.observed(Evidence::Overlap), Decision::Preserve);
    assert_eq!(plan.observed(Evidence::SourceChanged), Decision::Recheck);
    for same in [true, false] {
        assert_eq!(
            plan.observed(Evidence::Merged {
                same_as_remote: same,
                writable: true
            }),
            Decision::Write { queue_edit: !same }
        );
        assert_eq!(
            plan.observed(Evidence::Merged {
                same_as_remote: same,
                writable: false
            }),
            Decision::Defer
        );
    }
    let replay = Merge { replay: true };
    assert_eq!(replay.prepare("A", "B", "A"), Prepare::Preserve);
    assert_eq!(replay.prepare("A", "B", "B"), Prepare::CheckPublished("B"));
    assert_eq!(replay.observed(Evidence::SourceChanged), Decision::Preserve);
}
