use sync_core::{
    Resolution,
    incoming::{
        Edit, Finish, Head, InconsistentLength, Journal, Next, Plan, Snapshot, Source,
        admission::{Admission, Pending, Record, admit, can_merge},
    },
};

fn installed() -> Snapshot {
    Snapshot {
        base_revision: 7,
        base_named: true,
        base_deleted: false,
        legacy_base: false,
        journal: Journal::Base,
        source: Some(Source {
            deleted: false,
            has_digest: true,
            same_path_as_base: true,
            same_content_as_base: true,
            at_target: true,
            legacy_identity_matches: false,
        }),
        edit: None,
        head: Head::File { versioned: true },
        direct_successor: true,
        renamed: false,
        rotated_payload: false,
        config_delete: false,
        editable: false,
    }
}

const QUEUED: Edit = Edit {
    matches_source: true,
    possible_echo: false,
    queued: true,
    displacing: false,
    attempted: false,
};
const DEFER: Next<()> = Next::Planned(Plan::Finish(Finish::Defer));
const INSTALL: Next<()> = Next::Planned(Plan::Finish(Finish::Install));

#[test]
fn partial_legacy_work_is_held_even_on_a_replica() {
    let mut record = Record {
        base: 0,
        remote: 0,
        remote_known: false,
        local_known: false,
        pending: Pending::Clean,
        restore_intent: true,
    };
    assert_eq!(admit(None, true, false), Admission::Finish(Finish::Done));
    assert_eq!(admit(None, false, true), Admission::Finish(Finish::Install));
    assert_eq!(
        admit(Some(record), true, false),
        Admission::Finish(Finish::Done)
    );
    record.pending = Pending::Partial;
    for read_only in [false, true] {
        assert_eq!(
            admit(Some(record), true, read_only),
            Admission::Finish(Finish::Defer)
        );
        assert!(!record.recovered(1, true, read_only));
    }
    record.pending = Pending::Complete;
    assert_eq!(admit(Some(record), true, true), Admission::PendingOnReplica);
    assert_eq!(admit(Some(record), false, false), Admission::Inspect);
    assert!(!record.recovered(1, true, true));
}

#[test]
fn only_a_new_vacancy_allows_a_second_pass_over_an_unadvanced_journal() {
    let mut r = Record {
        base: 5,
        remote: 6,
        remote_known: true,
        local_known: true,
        pending: Pending::Clean,
        restore_intent: false,
    };
    assert!(!r.recovered(6, true, false));
    r.local_known = false;
    assert!(r.recovered(6, true, false));
    assert!(!r.recovered(6, false, false));
    r.pending = Pending::Complete;
    assert!(!r.recovered(6, true, false));
    r.base = 6;
    assert!(r.recovered(6, true, false));
}

#[test]
fn a_released_legacy_source_requires_the_marked_deletion_and_original_identity() {
    let mut s = installed();
    s.legacy_base = true;
    s.journal = Journal::ReleasedBase;
    s.source.as_mut().unwrap().legacy_identity_matches = true;
    for head in [
        Head::File { versioned: true },
        Head::LegacyDeletion { marked: false },
        Head::Deletion,
        Head::RecordedDeletion,
    ] {
        s.head = head;
        assert_eq!(s.inspect(), DEFER);
    }
    s.head = Head::LegacyDeletion { marked: true };
    assert!(matches!(s.inspect::<()>(), Next::Compare(_)));
    s.edit = Some(QUEUED);
    assert_eq!(s.inspect(), DEFER);
    s.edit = None;
    s.source.as_mut().unwrap().legacy_identity_matches = false;
    assert_eq!(s.inspect(), DEFER);
}

#[test]
fn first_pull_replays_only_the_exact_unsubmitted_create() {
    let mut s = installed();
    s.journal = Journal::Replay;
    s.base_revision = 0;
    s.base_named = false;
    s.legacy_base = true;
    s.edit = Some(QUEUED);
    assert_eq!(
        s.inspect::<()>(),
        Next::Planned(Plan::Conflict { merge: None })
    );
    for edit in [
        Edit {
            attempted: true,
            ..QUEUED
        },
        Edit {
            displacing: true,
            ..QUEUED
        },
        Edit {
            queued: false,
            ..QUEUED
        },
        Edit {
            matches_source: false,
            ..QUEUED
        },
    ] {
        s.edit = Some(edit);
        assert_eq!(s.inspect(), DEFER);
    }
    s.journal = Journal::Other;
    s.edit = Some(QUEUED);
    assert_eq!(s.inspect(), DEFER);
    s.edit = None;
    s.source = None;
    assert_eq!(s.inspect(), DEFER);
    s.journal = Journal::Replay;
    assert_eq!(s.inspect(), INSTALL);
}

#[test]
fn a_tombstone_never_moves_bytes_from_a_reused_name() {
    let mut s = installed();
    s.base_deleted = true;
    s.source = None;
    s.renamed = true;
    assert_eq!(s.inspect(), INSTALL);
    s.head = Head::Deletion;
    assert_eq!(s.inspect::<()>(), Next::Planned(Plan::AdvanceDeletion));
    s.edit = Some(QUEUED);
    assert_eq!(s.inspect(), DEFER);
}

#[test]
fn moves_preserve_the_local_edit_and_check_length_before_reusing_content() {
    let mut s = installed();
    s.renamed = true;
    s.edit = Some(QUEUED);
    let Next::Compare(compare) = s.inspect::<()>() else {
        panic!()
    };
    let decide =
        |same, length| compare.resolve(Resolution::Publish, same, Some(3), length, None::<()>);
    assert_eq!(decide(false, Some(4)), Ok(Plan::CarryEdit));
    assert_eq!(decide(true, None), Err(InconsistentLength));
    assert_eq!(decide(true, Some(4)), Err(InconsistentLength));
    assert_eq!(decide(true, Some(3)), Ok(Plan::Move));
    s.renamed = false;
    s.source.as_mut().unwrap().same_path_as_base = false;
    let Next::Compare(compare) = s.inspect::<()>() else {
        panic!()
    };
    assert_eq!(
        compare.resolve(Resolution::Publish, true, None, None, None::<()>),
        Ok(Plan::KeepName)
    );
    assert_eq!(
        compare.resolve(Resolution::Download, false, None, None, None::<()>),
        Ok(Plan::ReplaceMoved)
    );
}

#[test]
fn a_later_head_does_not_rule_out_an_earlier_dispatch() {
    for direct in [true, false] {
        for same in [true, false] {
            assert!(can_merge(true, direct, same));
            assert_eq!(can_merge(false, direct, same), direct && !same);
        }
    }
    let mut s = installed();
    s.edit = Some(QUEUED);
    let Next::Compare(compare) = s.inspect::<()>() else {
        panic!()
    };
    for resolution in [Resolution::Conflict, Resolution::Remove] {
        assert_eq!(
            compare.resolve(resolution, false, None, None, Some("text")),
            Ok(Plan::Conflict { merge: None })
        );
    }
    s.edit.as_mut().unwrap().possible_echo = true;
    assert_eq!(s.inspect(), INSTALL);
}
