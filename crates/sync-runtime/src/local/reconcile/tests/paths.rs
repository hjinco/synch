use super::*;
use crate::{execution::coordinator::Coordinator, session::SessionState};

fn deleted(path: &str) -> Entry {
    let mut e = entry("a", path, 2);
    e.local = Some(sync_vault_store::Row {
        entry_id: "a".into(),
        deleted: true,
        ..Default::default()
    });
    e.dirty = Some(pending(Operation::Delete, path));
    e
}

#[test]
fn reattachment_while_hashing_discards_the_scan_before_any_write() {
    let ops = SessionState::default();
    let state = Coordinator::default();
    let v = vault(&["note.md"], vec![]);
    v.defer_first.set(true);
    let finish = v.finish.clone();
    let log = v.log.clone();
    let opts = options(&v);
    let next = RefCell::new(Some(v));
    let reconcile = || {
        ops.reconcile(
            &state,
            || "rules",
            || "store",
            || {
                Ok((opts, Vault::default(), async || {
                    Ok(next.borrow_mut().take().unwrap())
                }))
            },
            |_| false,
        )
    };
    let mut scan = std::pin::pin!(reconcile());
    assert!(scan.as_mut().now_or_never().is_none());
    ops.change_store();
    finish.set(true);
    assert_eq!(scan.now_or_never().unwrap().err(), Some("store"));
    assert_eq!(*log.calls.borrow(), ["drained"]);
    next.replace(Some(vault(&["note.md"], vec![])));
    assert_eq!(
        reconcile()
            .now_or_never()
            .unwrap()
            .unwrap()
            .files_queued_for_upsert,
        1
    );
}

#[test]
fn restores_a_rename_cycle_larger_than_one_batch_in_a_single_transaction() {
    let mut v = Vault::default();
    let path = |i| format!("Private/{i}.md");
    for i in 0..501 {
        let mut e = entry(&i.to_string(), &path(i), 1);
        e.remote.as_mut().unwrap().path = Some(path((i + 1) % 501));
        v.excluded.insert(path(i));
        v.entries.push(e);
    }
    v.entries[0].dirty = Some(pending(Operation::Upsert, &path(0)));
    run(&v);
    assert_eq!(*v.log.calls.borrow(), ["commit 501"]);
    let updates = v.log.updates.borrow();
    assert_eq!(updates.len(), 501);
    for (i, u) in updates.iter().enumerate() {
        assert_eq!(u["entryId"], i.to_string());
        assert_eq!(u["local"]["path"], path((i + 1) % 501));
        assert_eq!(u["clearDirty"], true);
    }
}

#[test]
fn disabling_config_cancels_a_delete_without_replacing_the_remote_baseline() {
    let path = ".obsidian/app.json";
    let mut v = vault(&[], vec![deleted(path)]);
    v.disabled.insert(path.into());
    let summary = run(&v);
    assert_eq!(summary.canceled_deletes, [("a".into(), path.into())]);
    let updates = v.log.updates.borrow();
    assert_eq!(updates.len(), 1);
    assert_eq!(updates[0]["clearDirty"], true);
    assert!(updates[0]["local"].is_null());
    assert_ne!(updates[0]["deleteEntry"], true);
}

#[test]
fn excluding_pending_files_removes_drafts_and_restores_remote_content_without_cached_stats() {
    let mut draft = entry("draft", "raw.bin", 0);
    draft.remote = None;
    draft.dirty = Some(pending(Operation::Upsert, "raw.bin"));
    let mut remote = entry("a", "remote.bin", 5);
    remote.dirty = Some(pending(Operation::Upsert, "remote.bin"));
    remote.local.as_mut().unwrap().hash = Some("edited".into());
    let mut v = vault(&[], vec![draft, remote]);
    v.excluded.extend(["raw.bin".into(), "remote.bin".into()]);
    let result = run(&v);
    assert_eq!(result.queued_deletes, 0);
    assert_eq!(result.files_queued_for_upsert, 0);
    let updates = v.log.updates.borrow();
    assert_eq!(updates[0]["deleteEntry"], true);
    assert_eq!(updates[1]["clearDirty"], true);
    let local = &updates[1]["local"];
    assert_eq!(local["path"], "remote.bin");
    assert_eq!(local["hash"], "same");
    assert_eq!(local["blobId"], "blob-a");
    assert!(local["localMtime"].is_null() && local["localSize"].is_null());
}

#[test]
fn omitted_files_still_on_disk_are_neither_deleted_nor_reused_for_identical_content() {
    let mut v = vault(&["copy.jpg"], vec![]);
    for i in 0..8 {
        let path = format!("Attachments/{i}.jpg");
        v.entries.push(entry(&i.to_string(), &path, 2));
        v.lookup.insert(path.clone(), path);
    }
    let result = run(&v);
    assert_eq!(result.queued_deletes, 0);
    assert_eq!(result.files_queued_for_upsert, 1);
    let updates = v.log.updates.borrow();
    let dirty: Vec<_> = updates.iter().filter(|u| !u["dirty"].is_null()).collect();
    assert_eq!(dirty.len(), 1);
    assert_eq!(dirty[0]["local"]["path"], "copy.jpg");
    assert_eq!(dirty[0]["dirty"]["baseRevision"], 0);
}

#[test]
fn lookup_failure_never_turns_into_a_delete() {
    let mut v = vault(&[], vec![entry("a", "photo.jpg", 2)]);
    v.fail_lookup = true;
    let result = attempt(
        &v,
        &v,
        options(&v),
        Coordinator::default().watch(),
        || Ok(()),
        || {},
    )
    .now_or_never()
    .unwrap();
    assert_eq!(result.err(), Some("storage unavailable"));
    assert!(v.log.calls.borrow().is_empty() && v.log.updates.borrow().is_empty());
}

#[test]
fn restored_delete_and_case_rename_keep_the_original_identity_and_revision() {
    for (stored, deletion, edited) in [
        ("A.jpg", true, false),
        ("a.jpg", true, true),
        ("a.jpg", false, false),
        ("a.jpg", false, true),
    ] {
        let mut e = if deletion {
            deleted("A.jpg")
        } else {
            entry("a", "A.jpg", 2)
        };
        if edited {
            e.remote.as_mut().unwrap().hash = Some("old".into());
            if !deletion {
                e.local.as_mut().unwrap().hash = Some("old".into());
            }
        }
        let mut v = vault(&[stored], vec![e]);
        v.lookup.insert("A.jpg".into(), stored.into());
        let result = run(&v);
        assert_eq!(result.files_queued_for_upsert, 1);
        assert_eq!(result.queued_deletes, 0);
        let updates = v.log.updates.borrow();
        assert_eq!(updates.len(), 1);
        assert_eq!(updates[0]["entryId"], "a");
        assert_eq!(updates[0]["dirty"]["baseRevision"], 2);
        assert_eq!(updates[0]["local"]["path"], stored);
        assert_eq!(updates[0]["local"]["localSize"], 5.0);
        assert_eq!(v.log.seals.borrow()[0][0], stored);
    }
}

#[test]
fn stale_listing_uses_the_current_spelling_and_bytes() {
    for edited in [false, true] {
        let mut e = entry("a", "a.jpg", 2);
        if edited {
            e.local.as_mut().unwrap().hash = Some("old".into());
        }
        let mut v = vault(&["A.jpg"], vec![e]);
        v.lookup.insert("a.jpg".into(), "a.jpg".into());
        assert_eq!(run(&v).files_queued_for_upsert, usize::from(edited));
        assert_eq!(*v.reads.borrow(), [999]);
        assert_eq!(v.log.updates.borrow()[0]["local"]["path"], "a.jpg");
        if edited {
            assert_eq!(v.log.seals.borrow()[0][0], "a.jpg");
        }
    }
}

#[test]
fn a_pending_delete_cannot_take_an_omitted_replacements_path() {
    let mut v = vault(
        &[],
        vec![deleted("photo.jpg"), entry("other", "Photo.jpg", 1)],
    );
    for path in ["photo.jpg", "Photo.jpg"] {
        v.lookup.insert(path.into(), "Photo.jpg".into());
    }
    assert_eq!(run(&v).files_queued_for_upsert, 0);
    let updates = v.log.updates.borrow();
    assert_eq!(updates.len(), 1);
    assert_eq!(updates[0]["entryId"], "other");
    assert_eq!(updates[0]["local"]["path"], "Photo.jpg");
    assert!(updates[0]["dirty"].is_null());
}

#[test]
fn reusing_the_old_name_of_a_local_rename_allocates_a_new_entry() {
    let mut e = entry("a", "new.md", 4);
    e.remote.as_mut().unwrap().path = Some("old.md".into());
    e.dirty = Some(pending(Operation::Upsert, "new.md"));
    let v = vault(&["old.md", "new.md"], vec![e]);
    let result = run(&v);
    assert_eq!(result.files_queued_for_upsert, 1);
    let updates = v.log.updates.borrow();
    assert_eq!(updates.len(), 1);
    assert_ne!(updates[0]["entryId"], "a");
    assert_eq!(updates[0]["local"]["path"], "old.md");
    assert_eq!(updates[0]["dirty"]["baseRevision"], 0);
}

#[test]
fn excluded_aliases_block_reads_and_deletes_until_the_folder_returns() {
    let name = "private/photo.jpg";
    let actual = "Private/photo.jpg";
    for pending in [false, true] {
        for present in [false, true] {
            let e = if pending {
                deleted(name)
            } else {
                entry("a", name, 2)
            };
            let mut v = vault(&[name], vec![e]);
            v.excluded_aliases.insert(name.into());
            v.excluded.insert(actual.into());
            if present {
                v.lookup.insert(name.into(), actual.into());
            }
            let result = run(&v);
            assert!(v.reads.borrow().is_empty() && result.queued_deletes == 0);
            if pending {
                assert_eq!(v.log.updates.borrow()[0]["clearDirty"], true);
            }
            v.entries = vec![entry("a", name, 2)];
            v.files.clear();
            v.excluded.clear();
            v.excluded_aliases.clear();
            let result = run(&v);
            if present {
                assert_eq!(result.files_queued_for_upsert, 1);
                assert_eq!(v.log.seals.borrow().last().unwrap()[0], actual);
            } else {
                assert_eq!(result.queued_deletes, 1);
                assert!(
                    v.log
                        .seals
                        .borrow()
                        .iter()
                        .any(|seal| seal[0] == name && seal[1].is_null())
                );
            }
        }
    }
}
