use super::Planner;
use sync_core::{
    Mutation,
    incoming::{
        Plan,
        admission::{Pending, Record},
    },
    planner::recovery::{
        Recover, Snapshot,
        dispatch::{Claim, Receipt, Resume},
        exchange::{Step, successor_source},
        install::{Install, Original, Predecessor, Probe, Source, Verified},
        merge::{Preserve, Resume as Merge, Saved},
    },
    publication::{BeforeRefresh, Proof, Work, recovery::Journal},
};

#[test]
fn every_rotation_prefix_and_interrupted_capture_reconstructs_the_same_destinations() {
    for count in 2..=14 {
        let names: Vec<_> = (0..count).map(|i| i.to_string()).collect();
        let hashes: Vec<_> = names.iter().map(String::as_str).collect();
        let original: Vec<_> = names.iter().cloned().map(Some).collect();
        let mut expected = original.clone();
        expected.rotate_left(1);
        let mut disk = original.clone();
        let fresh = Planner::exchange(&hashes, &disk, false).unwrap();
        assert_eq!(fresh.len(), count + 1);
        for i in 0..count {
            disk[i] = None;
            assert!(Planner::exchange(&hashes, &disk, false).is_none());
            for staged in [false, true] {
                if staged && i + 1 == count {
                    continue;
                }
                let mut interrupted = disk.clone();
                if staged {
                    interrupted[i + 1] = None;
                }
                let remaining = Planner::exchange(&hashes, &interrupted, true).unwrap();
                let mut actual = interrupted.clone();
                for step in remaining {
                    match step {
                        Step::Capture => assert!(actual[0].is_none()),
                        Step::Move { from, to } => {
                            assert!(actual[to].is_none());
                            actual[to] = actual[from].take();
                        }
                        Step::Restore { captured, to } => {
                            assert!(captured == 0 || staged && captured == i + 1);
                            assert!(actual[to].is_none());
                            actual[to] = original[captured].clone();
                        }
                    }
                }
                assert_eq!(actual, expected);
                for index in 0..count {
                    let mut edited = interrupted.clone();
                    edited[index] = Some("later save".into());
                    assert!(Planner::exchange(&hashes, &edited, true).is_none());
                }
            }
            disk[i] = expected[i].clone();
        }
        assert!(Planner::exchange(&hashes, &disk, true).unwrap().is_empty());
    }
}

#[test]
fn no_op_or_partial_recovery_cannot_loop_past_a_new_head() {
    let mut recovery = Planner::recover(8);
    let snapshot = |base, blocked| Snapshot {
        base,
        install: Some((6, &6)),
        merge: Some(7),
        editable_delete: true,
        blocked,
    };
    assert_eq!(recovery.next(snapshot(3, true)), Recover::Defer);
    assert_eq!(recovery.next(snapshot(3, false)), Recover::Merge(7));
    assert_eq!(recovery.next(snapshot(3, false)), Recover::Install(&6));
    let mut row = Record {
        base: 3,
        remote: 6,
        local_known: true,
        remote_known: true,
        pending: Pending::Clean,
        restore_intent: false,
    };
    assert!(!recovery.advanced(6, true, row, false));
    row.local_known = false;
    assert!(recovery.advanced(6, true, row, false));
    assert!(!recovery.advanced(6, false, row, false));
    row.remote = 5;
    assert!(!recovery.advanced(6, true, row, false));
    row.base = 6;
    row.remote = 6;
    row.pending = Pending::Partial;
    assert!(!recovery.advanced(6, true, row, false));
    row.pending = Pending::Complete;
    assert!(!recovery.advanced(6, true, row, true));
    assert!(recovery.advanced(6, true, row, false));
    assert_eq!(recovery.next(snapshot(6, false)), Recover::CheckReplacement);
    assert_eq!(recovery.next(snapshot(6, false)), Recover::Apply);
}

#[test]
fn a_missing_local_file_never_proves_installation_or_rollback() {
    let moved = Plan::<()>::ReplaceMoved;
    let mut install = Install {
        source: Source::Missing,
        destination_exists: true,
        moved_conflict: false,
    };
    assert_eq!(install.probe(&moved), Probe::VerifyTarget);
    assert_eq!(install.verified(&moved, false), Verified::CheckMergeMove);
    assert_eq!(install.verified(&moved, true), Verified::Complete);
    assert_eq!(
        install.verified(&Plan::<()>::draft(false), true),
        Verified::Replay
    );
    install.source = Source::Untracked;
    assert_eq!(install.verified(&moved, false), Verified::Defer);
    install.destination_exists = false;
    assert_eq!(install.probe(&moved), Probe::Retarget);
    assert_eq!(install.verified(&moved, true), Verified::Defer);
    assert_eq!(Original::inspect(false, false, true, true), Original::Defer);
    assert_eq!(
        Original::inspect(false, true, true, true),
        Original::Retarget
    );
    assert_eq!(
        Original::inspect(false, true, true, false),
        Original::Restore
    );
}

#[test]
fn independent_saves_after_a_merge_never_choose_between_ambiguous_prefixes() {
    let observe = |edit: bool, output: bool| {
        Planner::saved_merge(
            12,
            (5, 1),
            (9, 2),
            true,
            || panic!("neither complete length matches"),
            |prefix| if prefix == 1 { edit } else { output }.then_some(3),
        )
    };
    assert_eq!(observe(true, true), None);
    assert_eq!(observe(false, false), None);
    assert_eq!(observe(true, false), Some(Saved::ExtendedEdit(3)));
    assert_eq!(observe(false, true), Some(Saved::Merged(3)));
    assert_eq!(
        observe(true, false).unwrap().resume(true, true, false),
        Merge::Redraft {
            edit: Some(3),
            restore_base: false
        }
    );
    assert_eq!(
        observe(true, false).unwrap().resume(false, true, false),
        Merge::Defer
    );
    assert_eq!(
        Planner::preserve(Some("edit"), "merged", Some("base"), true, false),
        Preserve::Copy
    );
    assert_eq!(
        Planner::preserve(None, "merged", Some("base"), true, true),
        Preserve::Rebase
    );
}

#[test]
fn receipt_expiry_cannot_reopen_an_ambiguous_commit_or_claim() {
    let id = Mutation(9);
    let lookup = Work::Resolve(id, Proof::Transfer);
    assert_eq!(
        Planner::claim(lookup, Journal::Unmarked, || true),
        Claim::Defer
    );
    assert_eq!(
        Planner::claim(lookup, Journal::Committing, || false),
        Claim::Defer
    );
    assert_eq!(
        Planner::claim(lookup, Journal::Committing, || true),
        Claim::Lookup { cancel: true }
    );
    assert_eq!(
        Planner::claim(Work::Resume(id), Journal::Sending, || panic!()),
        Claim::Cancel
    );
    assert_eq!(
        Planner::claim(
            Work::Resolve(id, Proof::Metadata),
            Journal::Unmarked,
            || true
        ),
        Claim::Lookup { cancel: false }
    );
    for (receipt, expected) in [
        (None, Resume::Defer),
        (Some(Receipt::Deferred), Resume::Defer),
        (Some(Receipt::Rejected), Resume::Reopen),
        (Some(Receipt::Accepted), Resume::Accepted),
        (Some(Receipt::Moved), Resume::Rescan),
    ] {
        assert_eq!(BeforeRefresh::RecoverReceipt.resume(receipt), expected);
    }
}

#[test]
fn a_newer_target_does_not_invalidate_the_peer_at_the_released_source() {
    use super::{Overlap, Owner, Remote, changing, name};
    let mut first = changing("a", "b");
    let mut other = changing("b", "a");
    first.remote = Remote::Journal {
        released_source: true,
    };
    other.remote = first.remote;
    for (left, right) in [(false, false), (false, true), (true, false), (true, true)] {
        first.journal_at_local = left;
        other.journal_at_local = right;
        let expected = if right {
            Overlap::PublishedSource
        } else {
            Overlap::Other
        };
        assert_eq!(Owner::overlap(Some(&first), &other), expected);
    }
    other.local = Some(name("A"));
    assert_eq!(Owner::overlap(Some(&first), &other), Overlap::Other);
    other.local = Some(name("a"));
    other.remote = Remote::Journal {
        released_source: false,
    };
    assert_eq!(Owner::overlap(Some(&first), &other), Overlap::Other);
}

#[test]
fn a_chained_rotation_must_start_from_a_verified_predecessor() {
    let source =
        |base, previous, target, newer| successor_source(base, Some("b"), previous, target, newer);
    for name in ["a", "c"] {
        assert_eq!(source(Some("a"), Some("b"), name, true), Some("b"));
    }
    assert_eq!(source(Some("b"), Some("b"), "a", true), None);
    assert_eq!(source(Some("a"), Some("a"), "c", true), None);
    assert_eq!(source(Some("a"), Some("b"), "b", true), None);
    assert_eq!(source(Some("a"), Some("b"), "a", false), None);
    assert_eq!(source(None, Some("b"), "c", true), None);
    assert_eq!(
        Predecessor::inspect(false, false, true),
        Predecessor::RestoreEdit
    );
    assert_eq!(
        Predecessor::inspect(true, true, true),
        Predecessor::RecoverPublished
    );
    assert_eq!(
        Predecessor::inspect(true, false, false),
        Predecessor::VerifyInGroup
    );
    assert_eq!(
        Predecessor::inspect(false, false, false),
        Predecessor::Defer
    );
}
