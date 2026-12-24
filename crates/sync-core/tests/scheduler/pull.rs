use std::collections::BTreeMap;
use sync_core::scheduler::{pages::PAGE, pull::*};

#[test]
fn targeted_replay_keeps_the_earliest_install_gap_even_after_its_page_is_gone() {
    let mut run = Run::new(10, BTreeMap::from([("x".into(), 4), ("y".into(), 1)]));
    run.listed(30);
    assert_eq!(run.finish(None), (10, true));
    assert!(run.stale("x", 3));
    assert!(!run.stale("x", 4));
    assert_eq!(run.replay().unwrap(), ["x", "y"]);
    assert_eq!(run.applied("x", 20, false, &mut None), Completion::Blocked);
    let mut gap = None;
    assert_eq!(run.applied("z", 26, true, &mut gap), Completion::Report);
    assert_eq!(run.applied("y", 19, false, &mut gap), Completion::Blocked);
    assert_eq!(run.applied("w", 18, false, &mut gap), Completion::Blocked);
    assert!(run.replay().is_none());
    assert!(!run.can_checkpoint(Barriers::default()));
    assert_eq!(run.finish(None), (18, true));
    assert_eq!(run.finish(gap), (17, true));
    assert_eq!(run.finish(Some(2)), (10, true));
    assert_eq!(run.completed(), 1);
    assert_eq!(run.blocked(), ["x", "y", "w"]);
}

#[test]
fn a_rename_holds_the_prefix_until_the_owner_finishes_the_chain() {
    let mut run = Run::new(7, BTreeMap::from([("x".into(), 3)]));
    run.listed(22);
    assert!(!run.can_checkpoint(Barriers::default()));
    run.moving("x");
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
            deferred: Some(11),
            ..Default::default()
        },
        Barriers {
            replay: true,
            ..Default::default()
        },
    ] {
        assert!(!run.can_checkpoint(barriers));
    }
    assert!(run.can_checkpoint(Barriers::default()));
    run.persisted(7, true);
    assert!(!run.paused());
    assert_eq!(run.finish(None), (22, false));
    run.persisted(11, true);
    assert!(run.paused());
    assert_eq!(run.finish(None), (11, true));
}

#[test]
fn only_clean_independent_installs_can_join_a_large_window() {
    let batch = Batch::new(PAGE + 1, PAGE + 1, || panic!("already prepared"));
    assert_eq!(batch.width, PAGE + 1);
    assert!(!batch.can_stream(PAGE, true, true));
    assert!(!batch.can_stream(PAGE + 1, false, true));
    assert!(!batch.can_stream(PAGE + 1, true, false));
    assert!(batch.can_stream(PAGE + 1, true, true));
    let mut live = Live {
        base: Base::New,
        pending: false,
        managed: false,
        capture_source: false,
    };
    for base in [Base::New, Base::SamePath, Base::Uninstalled, Base::Moved] {
        live.base = base;
        let independent = matches!(base, Base::New | Base::SamePath);
        assert_eq!(live.command(2), Command::Install { independent });
        assert_eq!(live.command(1), Command::Install { independent: false });
        live.pending = true;
        assert_eq!(live.command(2), Command::Install { independent: false });
        live.pending = false;
        live.managed = true;
        live.capture_source = true;
        assert_eq!(live.check_delayed_owner(), base == Base::Moved);
        assert_eq!(
            live.command(2),
            if base == Base::Moved {
                Command::Rename
            } else {
                Command::InstallConfig
            }
        );
        live.managed = false;
        live.capture_source = false;
    }
}
