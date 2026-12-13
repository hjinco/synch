use serde_json::{Value, json};
use sync_runtime::recovery::{AfterWrite, DownloadAction, MergeAction, Recovery, Snapshot, Write};

fn snapshot(intent: Value) -> Value {
    json!({
        "remoteRevision": 2,
        "local": { "path": "a.md", "hash": "source", "deleted": false },
        "pending": { "mutationId": "original", "op": "upsert", "baseRevision": 2, "hash": "source" },
        "intent": intent
    })
}

fn start(value: Value) -> Recovery {
    serde_json::from_value::<Snapshot>(value).unwrap().start()
}

fn download() -> Value {
    snapshot(json!({
        "kind": "download", "installedPath": "a.md", "revision": 3,
        "pendingMutationId": "original", "sourceHash": "source", "targetHash": "target"
    }))
}

fn merge() -> Value {
    snapshot(json!({
        "kind": "merge", "path": "a.md", "revision": 3, "baseBlobId": "base",
        "sourceMutationId": "original", "sourceHash": "source", "mergedHash": "merged",
        "installed": false, "staged": true, "keepSource": false
    }))
}

#[test]
fn obsolete_journals_need_no_disk_access() {
    for mut snapshot in [download(), merge()] {
        snapshot["remoteRevision"] = json!(4);
        assert!(matches!(start(snapshot), Recovery::Done));
    }
}

#[test]
fn only_a_recorded_move_allows_recreating_a_missing_file() {
    let Recovery::Download(d) = start(download()) else {
        panic!()
    };
    assert_eq!(d.plan(None, false, None), DownloadAction::Done);
    assert_eq!(d.plan(Some("source"), false, None), DownloadAction::Done);
    assert_eq!(d.plan(Some("edit"), false, None), DownloadAction::ReadOwner);
    assert_eq!(
        d.plan(Some("edit"), false, Some(false)),
        DownloadAction::Install {
            restore_previous: false,
            write: Write::VerifyPartial,
            after: AfterWrite::Commit,
        }
    );
    let mut moved = download();
    moved["intent"]["restorePrevious"] = json!(true);
    let Recovery::Download(d) = start(moved) else {
        panic!()
    };
    assert_eq!(
        d.plan(None, true, Some(false)),
        DownloadAction::Install {
            restore_previous: true,
            write: Write::Replace,
            after: AfterWrite::Done,
        }
    );
}

#[test]
fn renamed_source_is_repaired_at_its_new_path_and_rebased() {
    let mut snapshot = download();
    snapshot["pending"]["mutationId"] = json!("rename");
    snapshot["local"]["path"] = json!("b.md");
    let Recovery::Download(d) = start(snapshot) else {
        panic!()
    };
    assert_eq!(d.path, "b.md");
    assert_eq!(
        d.plan(Some("source"), false, Some(false)),
        DownloadAction::Install {
            restore_previous: false,
            write: Write::ReplaceRenamedSource,
            after: AfterWrite::Rebase,
        }
    );
}

#[test]
fn older_download_cannot_clear_a_newer_pending_edit() {
    let mut snapshot = download();
    snapshot["pending"]["mutationId"] = json!("edit");
    let Recovery::Download(d) = start(snapshot) else {
        panic!()
    };
    assert_eq!(
        d.plan(Some("target"), false, Some(false)),
        DownloadAction::Install {
            restore_previous: false,
            write: Write::None,
            after: AfterWrite::Done,
        }
    );
}

#[test]
fn merge_distinguishes_intact_partial_missing_and_installed_files() {
    let Recovery::Merge(m) = start(merge()) else {
        panic!()
    };
    assert_eq!(m.plan(Some("source")), MergeAction::Done);
    assert_eq!(m.plan(Some("edit")), MergeAction::CheckPartial);
    assert_eq!(m.plan(None), MergeAction::SaveMerged);
    assert_eq!(m.plan(Some("merged")), MergeAction::Commit);

    let mut snapshot = merge();
    snapshot["intent"]["keepSource"] = json!(true);
    let Recovery::Merge(m) = start(snapshot) else {
        panic!()
    };
    assert_eq!(m.plan(Some("edit")), MergeAction::Preserve);
}

#[test]
fn cleanup_preserves_the_follow_up_mutation_unless_disk_changed_again() {
    let mut snapshot = merge();
    snapshot["remoteRevision"] = json!(3);
    snapshot["remoteBlobId"] = json!("base");
    snapshot["pending"]["baseRevision"] = json!(3);
    snapshot["pending"]["baseBlobId"] = json!("base");
    snapshot["pending"]["mutationId"] = json!("follow-up");
    let Recovery::Merge(m) = start(snapshot) else {
        panic!()
    };
    assert_eq!(m.plan(Some("source")), MergeAction::Done);
    assert_eq!(m.plan(Some("edit")), MergeAction::Rebase);
}

#[test]
fn installation_requires_a_marker_or_matching_remote_revision_and_blob() {
    for (marked, revision, blob, expected) in [
        (true, 2, "old", MergeAction::Rebase),
        (false, 3, "base", MergeAction::Rebase),
        (false, 3, "other", MergeAction::CheckPartial),
        (false, 2, "base", MergeAction::CheckPartial),
    ] {
        let mut snapshot = merge();
        snapshot["intent"]["installed"] = json!(marked);
        snapshot["remoteRevision"] = json!(revision);
        snapshot["remoteBlobId"] = json!(blob);
        let Recovery::Merge(m) = start(snapshot) else {
            panic!()
        };
        assert_eq!(m.plan(Some("edit")), expected);
    }
}

#[test]
fn an_unstaged_merge_cannot_copy_or_repair_missing_ciphertext() {
    for keep in [true, false] {
        let mut snapshot = merge();
        snapshot["intent"]["staged"] = json!(false);
        snapshot["intent"]["keepSource"] = json!(keep);
        let Recovery::Merge(m) = start(snapshot) else {
            panic!()
        };
        assert_eq!(m.plan(Some("source")), MergeAction::Done);
        assert_eq!(m.plan(Some("merged")), MergeAction::Commit);
        assert_eq!(m.plan(Some("edit")), MergeAction::Rebase);
        assert_eq!(m.plan(None), MergeAction::Rebase);
    }
}
