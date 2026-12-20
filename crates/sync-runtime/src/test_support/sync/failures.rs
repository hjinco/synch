use super::*;
use sync_vault_store::fixture::apply;

#[test]
fn failed_install_preserves_pending_and_blocked_edits_until_retry() {
    for (blocked, notify) in [(false, false), (true, false), (true, true)] {
        let incoming = || page(2, false, vec![at("a", "note.md", 2, 2)]);
        let v = Vault::write_files(vec![incoming(), incoming()], &[("a", "remote")]);
        v.policy.prefer_remote.set(true);
        v.disk.seed("a", "note.md", 1, Some("base"));
        v.disk.edit("a", "note.md", "local", 1);
        if blocked {
            let mut dirty = v.disk.state("a")["dirty"].clone();
            dirty["status"] = json!("blocked");
            dirty["blockedReason"] = json!("file_too_large");
            dirty["blockedEncryptedSizeBytes"] = json!(2048);
            dirty["blockedMaxFileSizeBytes"] = json!(1024);
            apply(&v.disk.tables, json!({"markDirty":{"mutation":dirty}})).unwrap();
        }
        let before = v.disk.state("a");
        v.disk.fail.write.set(Some("note.md"));
        v.disk.fail.notify.set(notify);
        let err = v.pull().err().unwrap();
        assert!(err.contains("write failed"));
        assert_eq!(err.contains("notification failed"), notify);
        assert_eq!(v.disk.state("a"), before);
        assert_eq!(v.disk.text("note.md").as_deref(), Some("local"));
        assert!(v.disk.gate.is_empty());
        assert!(v.disk.trace.invalidated.get());
        assert_eq!(v.cursor.get(), 0);

        v.disk.fail.notify.set(false);
        assert_eq!(v.pull().unwrap().cursor, 2);
        assert_eq!(v.disk.text("note.md").as_deref(), Some("remote"));
        let after = v.disk.state("a");
        assert_eq!(after["remote"]["revision"], 2);
        assert!(after["dirty"].is_null());
        assert!(v.disk.gate.is_empty());
    }
}

#[test]
fn failed_cleanup_keeps_committed_content_and_does_not_checkpoint() {
    // The host can report a stale operation after it has already changed the vault.
    for error in ["cleanup failed", "stale"] {
        let mut v = Vault::write_files(
            vec![page(1, false, vec![state("a", 1)])],
            &[("a", "remote")],
        );
        v.disk.fail.cleanup.set(Some(error));
        v.options = Options {
            atomic_writes: false,
            ..options()
        };
        assert_eq!(v.pull().err().unwrap(), error);
        assert_eq!(v.cursor.get(), 0);
        assert!(v.disk.trace.invalidated.get());
        assert_eq!(v.disk.text("a.md").as_deref(), Some("remote"));
        assert_eq!(v.disk.state("a")["remote"]["revision"], 1);
        v.source
            .script()
            .borrow_mut()
            .push_back(Ok(page(1, false, vec![state("a", 1)])));
        assert_eq!(v.pull().unwrap().cursor, 1);
        assert_eq!(*v.trace.downloads.borrow(), ["a"]);
    }
}

#[test]
fn a_later_failure_preserves_the_completed_group_and_its_conflict_copy() {
    for download in [false, true] {
        let incoming = || page(3, false, vec![at("a", "a.md", 2, 2), at("b", "b.md", 3, 2)]);
        let mut v = Vault::write_files(
            vec![incoming(), incoming()],
            &[("a", "remote"), ("b", "second")],
        );
        v.disk.seed("a", "a.md", 1, Some("base"));
        v.disk.edit("a", "a.md", "local", 1);
        v.disk.seed("b", "b.md", 1, Some("original"));
        if download {
            v.fail.content = Some("b".into());
        } else {
            v.disk.fail.write.set(Some("b.md"));
        }
        v.options.concurrency = 1;
        let result = v.pull();
        assert_eq!(
            result.err().unwrap(),
            if download { "download" } else { "write failed" }
        );
        assert_eq!(v.cursor.get(), 0);
        assert_eq!(v.disk.text("a.md").as_deref(), Some("remote"));
        assert_eq!(
            v.disk.text("a.sync-conflict-20260102-030405.md").as_deref(),
            Some("local")
        );
        assert_eq!(v.disk.state("a")["remote"]["revision"], 2);
        assert!(v.disk.state("a")["dirty"].is_null());
        assert_eq!(v.disk.state("b")["remote"]["revision"], 1);
        assert_eq!(v.disk.text("b.md").as_deref(), Some("original"));
        assert!(v.disk.gate.is_empty());
        v.fail.content = None;
        assert_eq!(v.pull().unwrap().cursor, 3);
        assert_eq!(v.disk.text("b.md").as_deref(), Some("second"));
        assert_eq!(v.disk.trace.conflicts.borrow().len(), 1);
        assert_eq!(*v.trace.downloads.borrow(), ["a", "b", "b"]);
    }
}

#[test]
fn a_failed_download_cannot_change_a_pending_edit_or_its_base() {
    let mut v = Vault::write_files(
        vec![page(2, false, vec![at("a", "a.md", 2, 2)])],
        &[("a", "remote")],
    );
    v.disk.seed("a", "a.md", 1, Some("base"));
    v.disk.edit("a", "a.md", "local", 1);
    let before = v.disk.state("a");
    v.fail.content = Some("a".into());
    assert_eq!(v.pull().err().unwrap(), "download");
    assert_eq!(v.cursor.get(), 0);
    assert_eq!(v.disk.state("a"), before);
    assert_eq!(v.disk.text("a.md").as_deref(), Some("local"));
    assert!(v.disk.trace.conflicts.borrow().is_empty());
}

#[test]
fn failure_after_install_restores_store_state_and_releases_suppression() {
    // The host can report a stale operation after it has already changed the vault.
    for error in ["completion failed", "stale"] {
        let v = Vault::write_files(
            vec![page(2, false, vec![at("a", "note.md", 2, 2)])],
            &[("a", "remote")],
        );
        v.policy.prefer_remote.set(true);
        v.disk.seed("a", "note.md", 1, Some("base"));
        v.disk.edit("a", "note.md", "local", 1);
        let before = v.disk.state("a");
        v.disk.fail.complete.set(Some(error));
        assert_eq!(v.pull().err().unwrap(), error);
        assert_eq!(v.disk.text("note.md").as_deref(), Some("remote"));
        assert_eq!(v.disk.state("a"), before);
        assert!(v.disk.gate.is_empty());
        assert_eq!(v.cursor.get(), 0);
    }
}

#[test]
fn a_rejected_install_can_replan_but_a_torn_write_requires_recovery() {
    for torn in [false, true] {
        let disk = Disk::default();
        let path = "a.md";
        disk.staging.prepare(
            &Download {
                state: &state("a", 1),
                final_path: path,
                hash: &hash(b"remote"),
                existing: None,
                cache_base: true,
                content: Content::Download,
            },
            b"remote".to_vec(),
        );
        if torn {
            disk.fail.truncate_write.set(Some(3));
        } else {
            disk.put(path, "concurrent edit");
        }
        let app = Application::from_writes(
            Default::default(),
            vec![],
            vec![],
            vec![Write::Install {
                entry_id: "a".into(),
                path: path.into(),
                expected: DiskExpectation::Absent,
            }],
            vec![],
        );
        let result = execute(&disk, &app, &|_| Ok(())).now_or_never().unwrap();
        if torn {
            assert!(matches!(result, Err(ApplyFailure::Interrupted(_))));
            assert_eq!(disk.text(path).as_deref(), Some("rem"));
        } else {
            assert!(matches!(result, Err(ApplyFailure::BeforeWrite(_))));
            assert_eq!(disk.text(path).as_deref(), Some("concurrent edit"));
        }
        assert!(disk.gate.is_empty());
    }
}

#[test]
fn rejected_remove_can_only_replan_before_the_first_mutation() {
    for started in [false, true] {
        let disk = Disk::default();
        disk.seed("a", "a.md", 1, Some("original"));
        let before = disk.state("a");
        disk.put("b.md", "concurrent edit");
        let mut writes = Vec::new();
        if started {
            writes.push(Write::Supersede {
                entry_id: "a".into(),
                incoming: None,
            });
        }
        writes.push(Write::Remove {
            path: "b.md".into(),
            expected: DiskExpectation::Absent,
        });
        let app = Application::from_writes(Default::default(), vec![], vec![], writes, vec![]);
        let result = execute(&disk, &app, &|_| Ok(())).now_or_never().unwrap();
        if started {
            assert!(matches!(result, Err(ApplyFailure::Interrupted(_))));
        } else {
            assert!(matches!(result, Err(ApplyFailure::BeforeWrite(_))));
        }
        assert_eq!(disk.state("a"), before);
        assert_eq!(disk.text("b.md").as_deref(), Some("concurrent edit"));
        assert!(disk.trace.removals.borrow().is_empty());
        assert!(disk.gate.is_empty());
    }
}

#[test]
fn missing_pulled_revision_rolls_back_an_earlier_write() {
    let disk = Disk::default();
    disk.seed("a", "old.md", 1, Some("original"));
    disk.edit("a", "old.md", "edited", 1);
    // A remote rename can advance independently of the base of a pending edit.
    let mut remote = disk.state("a")["remote"].clone();
    remote["path"] = json!("renamed.md");
    apply(&disk.tables, json!({"applyRemote": remote})).unwrap();
    let before = disk.state("a");
    let row = serde_json::from_value(store::fixture::local("b", "new.md")).unwrap();
    let app = Application::from_writes(
        Default::default(),
        vec![],
        vec![],
        vec![
            Write::Supersede {
                entry_id: "a".into(),
                incoming: None,
            },
            Write::Upsert { row },
        ],
        vec![],
    );
    let error = execute(&disk, &app, &|_| Ok(()))
        .now_or_never()
        .unwrap()
        .err()
        .unwrap();
    assert!(
        matches!(error, ApplyFailure::Interrupted(message) if message == "Missing pulled revision")
    );
    assert_eq!(disk.state("a"), before);
    assert!(disk.state("b").is_null());
}

#[test]
fn a_save_from_the_start_notification_survives_an_atomic_pull_or_delete() {
    for remove in [false, true] {
        let path = "note.md";
        let incoming = if remove {
            deleted("a", path, 2, 2)
        } else {
            at("a", path, 2, 2)
        };
        let v = Vault::write_files(vec![page(2, false, vec![incoming])], &[("a", "remote")]);
        v.disk.seed("a", path, 1, Some("base"));
        v.disk.edits.save_on_start.replace(Some("last edit".into()));
        assert_eq!(v.pull().unwrap().cursor, 2);
        assert_eq!(v.disk.text(path).as_deref(), (!remove).then_some("remote"));
        assert_eq!(
            v.disk
                .text("note.sync-conflict-20260102-030405.md")
                .as_deref(),
            Some("last edit")
        );
    }
}

#[test]
fn an_edit_after_the_conflict_copy_survives_atomic_install_and_removal() {
    for remove in [false, true] {
        let path = "note.md";
        let incoming = || {
            page(
                2,
                false,
                vec![if remove {
                    deleted("a", path, 2, 2)
                } else {
                    at("a", path, 2, 2)
                }],
            )
        };
        let v = Vault::write_files(vec![incoming(), incoming()], &[("a", "remote")]);
        v.disk.seed("a", path, 1, Some("base"));
        v.disk.edit("a", path, "first edit", 1);
        let before = v.disk.state("a");
        v.disk
            .edits
            .save_on_conflict
            .replace(Some("second edit".into()));
        assert_eq!(v.pull().err().as_deref(), Some("stale"));
        assert_eq!(v.cursor.get(), 0);
        assert_eq!(v.disk.state("a"), before);
        assert_eq!(v.disk.text(path).as_deref(), Some("second edit"));
        assert_eq!(v.pull().unwrap().cursor, 2);
        assert_eq!(v.disk.text(path).as_deref(), (!remove).then_some("remote"));
        assert_eq!(
            v.disk
                .text("note.sync-conflict-20260102-030405.md")
                .as_deref(),
            Some("first edit")
        );
        assert_eq!(
            v.disk
                .text("note.sync-conflict-20260102-030405-2.md")
                .as_deref(),
            Some("second edit")
        );
    }
}

#[test]
fn legacy_pull_does_not_touch_a_v3_file_and_push_keeps_legacy_pending_work() {
    use crate::push::storage::Backend;
    const ID: &str = "00000000-0000-4000-8000-00000000000b";
    let disk = Disk::default();
    let path = "a.md";
    disk.seed(ID, path, 1, Some("base"));
    disk.edit(ID, path, "local", 1);
    let before = disk.state(ID);
    let mut remote = before["remote"].clone();
    remote["revision"] = json!(2);
    remote["blobId"] = Value::Null;
    remote["v3"] = json!({
        "metadataKeyVersion": 2, "contentKeyVersion": 1, "length": 4,
        "contentRef": {"rootKind":"block","rootId":"00000000-0000-4000-8000-00000000000c"}
    });
    apply(&disk.tables, json!({"applyRemote":remote})).unwrap();
    let mixed = disk.state(ID);
    assert_eq!(mixed["dirty"], before["dirty"]);
    assert!(disk.pending_mutation(ID).now_or_never().unwrap().is_err());
    assert!(
        disk.pending_page(10, vec![])
            .now_or_never()
            .unwrap()
            .is_err()
    );
    disk.staging.prepare(
        &Download {
            state: &state(ID, 3),
            final_path: path,
            hash: &hash(b"remote"),
            existing: None,
            cache_base: true,
            content: Content::Download,
        },
        b"remote".to_vec(),
    );
    let app = Application::from_writes(
        crate::coordinator::Resources {
            entries: vec![ID.into()],
            paths: vec![path.into()],
        },
        vec![],
        vec![],
        vec![Write::Install {
            entry_id: ID.into(),
            path: path.into(),
            expected: DiskExpectation::Present(hash(b"local")),
        }],
        vec![],
    );
    let result = execute(&disk, &app, &|_| Ok(())).now_or_never().unwrap();
    assert!(matches!(result, Err(ApplyFailure::BeforeWrite(ref e)) if e.contains("v3")));
    assert_eq!(disk.text(path).as_deref(), Some("local"));
    assert_eq!(disk.state(ID), mixed);
    assert!(disk.gate.is_empty());
}
