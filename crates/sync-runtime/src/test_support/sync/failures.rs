use super::*;
use crate::store::fixture::apply;

#[test]
fn failed_install_preserves_pending_and_blocked_edits_until_retry() {
    for (blocked, notify) in [(false, false), (true, false), (true, true)] {
        let incoming = || page(2, false, vec![at("a", "note.md", 2, 2)]);
        let v = Vault::write_files(vec![incoming(), incoming()], &[("a", "remote")]);
        v.prefer_remote.set(true);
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
        v.disk.fail_write.set(Some("note.md"));
        v.disk.fail_notify.set(notify);
        let err = v.pull().err().unwrap();
        assert!(err.contains("write failed"));
        assert_eq!(err.contains("notification failed"), notify);
        assert_eq!(v.disk.state("a"), before);
        assert_eq!(v.disk.text("note.md").as_deref(), Some("local"));
        assert!(v.disk.gate.is_empty());
        assert!(v.disk.invalidated.get());
        assert_eq!(v.cursor.get(), 0);

        v.disk.fail_notify.set(false);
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
    let mut v = Vault::write_files(
        vec![page(1, false, vec![state("a", 1)])],
        &[("a", "remote")],
    );
    v.disk.fail_cleanup.set(true);
    v.options = Options {
        atomic_writes: false,
        ..options()
    };
    assert_eq!(v.pull().err().unwrap(), "cleanup failed");
    assert_eq!(v.cursor.get(), 0);
    assert!(v.disk.invalidated.get());
    assert_eq!(v.disk.text("a.md").as_deref(), Some("remote"));
    assert_eq!(v.disk.state("a")["remote"]["revision"], 1);
    v.pages
        .borrow_mut()
        .push_back(Ok(page(1, false, vec![state("a", 1)])));
    assert_eq!(v.pull().unwrap().cursor, 1);
    assert_eq!(*v.downloads.borrow(), ["a"]);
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
            v.fail_content = Some("b".into());
        } else {
            v.disk.fail_write.set(Some("b.md"));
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
        v.fail_content = None;
        assert_eq!(v.pull().unwrap().cursor, 3);
        assert_eq!(v.disk.text("b.md").as_deref(), Some("second"));
        assert_eq!(v.disk.conflicts.borrow().len(), 1);
        assert_eq!(*v.downloads.borrow(), ["a", "b", "b"]);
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
    v.fail_content = Some("a".into());
    assert_eq!(v.pull().err().unwrap(), "download");
    assert_eq!(v.cursor.get(), 0);
    assert_eq!(v.disk.state("a"), before);
    assert_eq!(v.disk.text("a.md").as_deref(), Some("local"));
    assert!(v.disk.conflicts.borrow().is_empty());
}

#[test]
fn failure_after_install_restores_store_state_and_releases_suppression() {
    let v = Vault::write_files(
        vec![page(2, false, vec![at("a", "note.md", 2, 2)])],
        &[("a", "remote")],
    );
    v.prefer_remote.set(true);
    v.disk.seed("a", "note.md", 1, Some("base"));
    v.disk.edit("a", "note.md", "local", 1);
    let before = v.disk.state("a");
    v.disk.fail_complete.set(true);
    assert_eq!(v.pull().err().unwrap(), "completion failed");
    assert_eq!(v.disk.text("note.md").as_deref(), Some("remote"));
    assert_eq!(v.disk.state("a"), before);
    assert!(v.disk.gate.is_empty());
    assert_eq!(v.cursor.get(), 0);
}

#[test]
fn missing_pulled_revision_rolls_back_an_earlier_write() {
    let disk = Disk::default();
    disk.seed("a", "old.md", 1, Some("original"));
    let before = disk.state("a");
    let row = serde_json::from_value(store::fixture::local("b", "new.md")).unwrap();
    let mut app = Application::default();
    app.locks.entry_ids.extend(["a".into(), "b".into()]);
    app.writes = vec![
        Write::Supersede {
            entry_id: "a".into(),
            incoming: None,
        },
        Write::Upsert { row },
    ];
    let error = execute(&disk, &app, &|_| Ok(()))
        .now_or_never()
        .unwrap()
        .err()
        .unwrap();
    assert_eq!(error, "Missing pulled revision");
    assert_eq!(disk.state("a"), before);
    assert!(disk.state("b").is_null());
}
