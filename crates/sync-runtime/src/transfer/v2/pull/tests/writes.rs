use super::*;
use crate::transfer::v2::pull::{application::Observation, model::Resolution};

fn download(id: &str, path: &str) -> Plan {
    Plan {
        content: Content::Download,
        ..plan(id, path)
    }
}

#[test]
fn a_move_changes_install_preconditions_without_changing_the_locked_snapshot() {
    let moved = Plan {
        existing: Some(owner("a", "old.md")),
        placement: Placement::Move(Move::Rename),
        ..download("a", "new.md")
    };
    let batch = Batch {
        plans: vec![moved, download("b", "old.md")],
        ..Batch::default()
    };
    let app = Application::build(
        batch,
        vec![
            ("old.md".into(), Some("before".into())),
            ("new.md".into(), None),
        ],
        Default::default(),
        false,
    );
    assert!(matches!(&app.disk["old.md"], Observation::Hash(Some(h)) if h == "before"));
    assert!(matches!(&app.disk["new.md"], Observation::Hash(None)));
    assert!(matches!(
        app.writes.as_slice(),
        [
            Write::Release { .. },
            Write::Move { .. },
            Write::Install { path: new, expected: DiskExpectation::Present(h), .. },
            Write::Install { path: old, expected: DiskExpectation::Absent, .. },
            Write::Upsert { .. },
            Write::Upsert { .. },
        ] if new == "new.md" && h == "before" && old == "old.md"
    ));
}

#[test]
fn replacing_a_removed_file_requires_absence_only_on_a_writable_vault() {
    for replica in [false, true] {
        let batch = Batch {
            plans: vec![download("replacement", "note.md")],
            remove: vec!["note.md".into()],
            ..Batch::default()
        };
        let disk = if replica {
            vec![]
        } else {
            vec![("note.md".into(), Some("old".into()))]
        };
        let app = Application::build(batch, disk, Default::default(), false);
        let [
            Write::Remove {
                expected: before, ..
            },
            Write::Install {
                expected: after, ..
            },
            Write::Upsert { .. },
        ] = app.writes.as_slice()
        else {
            panic!("unexpected writes: {:?}", app.writes)
        };
        if replica {
            assert!(matches!(before, DiskExpectation::Replica));
            assert!(matches!(after, DiskExpectation::Replica));
        } else {
            assert!(matches!(before, DiskExpectation::Present(hash) if hash == "old"));
            assert!(matches!(after, DiskExpectation::Absent));
        }
    }
}

#[test]
fn each_merge_keeps_its_own_install_and_commit_in_a_shared_batch() {
    for journal in [true, false] {
        let entries = [
            ("local", Merge::Local),
            ("copy", Merge::KeepSource),
            ("same", Merge::AlreadyPresent),
            ("remote", Merge::RemoteText),
        ];
        let batch = Batch {
            plans: entries
                .iter()
                .map(|(id, merge)| Plan {
                    resolution: Resolution {
                        merge: Some(*merge),
                        capture: false,
                        pending: Some(format!("edit-{id}")),
                    },
                    ..download(id, &format!("{id}.md"))
                })
                .collect(),
            ..Batch::default()
        };
        let app = Application::build(
            batch,
            vec![("remote.md".into(), Some("before".into()))],
            Default::default(),
            journal,
        );
        let [
            Write::Replace {
                entry_id: local,
                local: true,
                ..
            },
            Write::Verify { entry_id: same, .. },
            remote,
            Write::CommitMerge { entry_id: commit },
            Write::Preserve { entry_id: copy },
            Write::Upsert { row: verified },
            Write::Upsert { row: installed },
        ] = app.writes.as_slice()
        else {
            panic!("unexpected writes: {:?}", app.writes)
        };
        assert_eq!(local, "local");
        assert_eq!(commit, local);
        assert_eq!(copy, "copy");
        assert_eq!(same, "same");
        assert_eq!(&verified.entry_id, same);
        assert_eq!(installed.entry_id, "remote");
        assert_eq!(app.written, 2);
        assert_eq!(app.suppress, ["local.md", "remote.md"]);
        assert!(app.queued);
        if journal {
            assert!(matches!(
                remote,
                Write::Journal { entry_id, expected: Some(hash), pending: Some(mutation), text: true, .. }
                if entry_id == "remote" && hash == "before" && mutation == "edit-remote"
            ));
            assert_eq!(app.cleanup, ["remote", "local", "copy"]);
        } else {
            assert!(
                matches!(remote, Write::Replace { entry_id, local: false, .. } if entry_id == "remote")
            );
            assert_eq!(app.cleanup, ["local", "copy"]);
        }
    }
}

#[test]
fn a_changed_source_stays_invalid_even_if_the_original_bytes_return() {
    let app = Application::from_writes(
        Default::default(),
        vec![
            ("note.md".into(), Some("initial".into())),
            ("note.md".into(), None),
            ("note.md".into(), Some("initial".into())),
        ],
        vec![],
        vec![],
        vec![],
    );
    assert!(matches!(app.disk["note.md"], Observation::Changed));
    assert_eq!(app.locks.paths, ["note.md"]);
}
