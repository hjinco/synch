mod identity;
mod policy;
mod v3;

use super::{fixture::*, *};
use serde_json::{Value, json};

type Memory = fixture::Memory<()>;

#[test]
fn compact_records_reopen_legacy_nulls_and_preserve_unknown_fields() {
    let mut stored: Value = serde_json::from_str(include_str!(
        "../../../packages/sync-runtime/tests/fixtures/entry-record.json"
    ))
    .unwrap();
    let record: Record = serde_json::from_value(stored.clone()).unwrap();
    assert_eq!(record.extra["legacy"], json!([1]));
    let mut written = serde_json::to_value(&record).unwrap();
    assert_eq!(
        serde_json::from_value::<Record>(written.clone()).unwrap(),
        record
    );
    let fields = stored.as_object_mut().unwrap();
    let before = fields.len();
    fields.retain(|key, value| !key.starts_with("pending") || !value.is_null());
    assert_eq!(before - fields.len(), 8);
    // Integral floats serialize with a fraction, which JSON.parse reads as the same number.
    assert_eq!(written["localUpdatedAt"], json!(0.0));
    written["localUpdatedAt"] = json!(0);
    assert_eq!(written, stored);
}

#[test]
fn typed_local_path_lookup_matches_the_wire_query() {
    let store = Memory::default();
    let local = local("a", "renamed.md");
    apply(
        &store,
        json!({"applyRemote": remote("a", "original.md", 1)}),
    )
    .unwrap();
    apply(
        &store,
        json!({"reconcile": [{"entryId": "a", "local": local}]}),
    )
    .unwrap();

    for (path, expected) in [
        ("renamed.md", local),
        ("original.md", Value::Null),
        ("missing.md", Value::Null),
    ] {
        let wire = ask(&store, json!({"localAt": path}));
        assert_eq!(wire, expected);
        let typed = block_on(local_at(&store, path)).unwrap();
        let decoded: Option<Row> = serde_json::from_value(wire).unwrap();
        assert_eq!(
            serde_json::to_value(typed).unwrap(),
            serde_json::to_value(decoded).unwrap()
        );
    }
}

#[test]
fn applies_local_state_and_pending_mutations() {
    let store = Memory::default();
    apply(&store, json!({"applyRemote": remote("a", "a.md", 1)})).unwrap();
    apply(&store, json!({"reconcile": [{"entryId": "a", "local": local("a", "a.md"), "dirty": mutation("a")}]}))
        .unwrap();
    let row = store.get("a").unwrap();
    assert_eq!(row.local_path_key.as_deref(), Some("a.md"));
    assert_eq!(row.local_mtime, Some(3.5));
    assert_eq!(row.pending_status, Some(Status::Pending));
    assert_eq!(row.pending_blocked_reason, None);
    assert_eq!(
        (row.base_revision, row.base_blob_id.as_deref()),
        (1, Some("base"))
    );
    assert_eq!(row.base_path.as_deref(), Some("a.md"));
    assert!(!row.base_deleted);

    apply(
        &store,
        json!({"reconcile": [{"entryId": "a", "clearDirty": true}]}),
    )
    .unwrap();
    let row = store.get("a").unwrap();
    assert!(!row.is_dirty() && row.pending_mutation_id.is_none());
    // The base stays where the cleared mutation left it.
    assert_eq!(row.base_revision, 1);
}

#[test]
fn status_alone_protects_pending_and_blocked_edits_on_restart() {
    for status in ["pending", "blocked"] {
        let store = Memory::default();
        let mut edit = mutation("a");
        edit["status"] = json!(status);
        if status == "blocked" {
            edit["blockedReason"] = json!("incompatible_path");
        }
        apply(&store, json!({"markDirty":{"mutation":edit}})).unwrap();
        let saved = json!(store.get("a").unwrap());
        assert!(saved.get("dirty").is_none());
        assert_eq!(saved["pendingStatus"], status);
        let mut row: Record = serde_json::from_value(saved).unwrap();
        assert!(row.is_dirty() && row.has_pending());
        row.pending_status = None;
        assert!(!row.has_pending());
        assert!(row.validate_v3().is_err());
    }
}

#[test]
fn a_shared_pending_base_requires_an_explicit_revision_even_for_a_draft() {
    let store = Memory::default();
    apply(&store, json!({"markDirty":{"mutation":mutation("a")}})).unwrap();
    let mut saved = json!(store.get("a").unwrap());
    saved.as_object_mut().unwrap().remove("baseRevision");
    assert!(serde_json::from_value::<Record>(saved.clone()).is_err());
    saved["baseRevision"] = json!(0);
    saved["baseBlobId"] = Value::Null;
    saved["baseHash"] = Value::Null;
    let draft: Record = serde_json::from_value(saved).unwrap();
    assert_eq!(draft.pending().unwrap().base_revision, 0);
    // Legacy projections omit the base entirely.
    let projected: Record = serde_json::from_value(json!({"entryId":"a"})).unwrap();
    assert_eq!(projected.base_revision, 0);
}

#[test]
fn rejects_a_snapshot_that_would_silently_rebase_an_edit() {
    let state: StateInput = serde_json::from_value(json!({
        "entryId":"a", "base":remote("a", "a.md", 3), "dirty":mutation("a")
    }))
    .unwrap();
    assert!(state.validate_v3_entry().is_err());
}

#[test]
fn typed_reconciliation_matches_the_persisted_update_format() {
    let policy = EditPolicy {
        track_v2: true,
        key_version: sync_content::v3::KeyVersion::MIN,
    };

    let check = |update: Update| {
        let wire: Reconcile = serde_json::from_value(json!(update)).unwrap();
        let Op::Reconcile(typed) = Op::reconcile([update], policy) else {
            unreachable!()
        };
        assert_eq!(json!(typed[0]), json!(wire));
    };
    let change = |clear_dirty, dirty: Option<Dirty>| Update {
        entry_id: "a".into(),
        local: Some(serde_json::from_value(local("a", "a.md")).unwrap()),
        clear_dirty,
        require_base_blob: dirty.as_ref().map(|_| true),
        dirty,
        ..Default::default()
    };
    let edit = |blocked| Dirty {
        pending: serde_json::from_value(mutation("a")).unwrap(),
        mutation_id: "edit".into(),
        base_v3: None,
        base_blob_id: Some("base".into()),
        base_hash: Some("base-hash".into()),
        created_at: 1.25,
        blocked,
    };
    for clear in [false, true] {
        check(change(clear, None));
        check(change(clear, Some(edit(None))));
    }
    let blocked = Blocked {
        status: Status::Blocked,
        blocked_reason: BlockedReason::IncompatiblePath,
    };
    check(change(false, Some(edit(Some(blocked)))));
    check(Update {
        entry_id: "a".into(),
        delete_entry: true,
        ..Default::default()
    });
}

#[test]
fn distinguishes_an_absent_mutation_from_null() {
    let store = Memory::default();
    apply(
        &store,
        json!({"reconcile": [{"entryId": "a", "dirty": mutation("a")}]}),
    )
    .unwrap();
    apply(
        &store,
        json!({"reconcile": [{"entryId": "a", "local": local("a", "a.md")}]}),
    )
    .unwrap();
    assert!(store.get("a").unwrap().is_dirty());
    apply(
        &store,
        json!({"reconcile": [{"entryId": "a", "dirty": null}]}),
    )
    .unwrap();
    assert!(!store.get("a").unwrap().is_dirty());
}

#[test]
fn reconciliation_uses_the_same_precedence_for_base_reads_and_writes() {
    // Restoring an excluded baseline can clear an edit and then queue a new
    // one in the same update. Only the replacement needs its base checked.
    let next = mutation("a");
    for (fields, expected) in [
        (json!({}), Some("old")),
        (json!({"clearDirty": true}), None),
        (json!({"dirty": null}), None),
        (json!({"dirty": null, "clearDirty": true}), None),
        (json!({"dirty": next}), Some("m-a")),
        (json!({"dirty": next, "clearDirty": true}), Some("m-a")),
    ] {
        for delete in [false, true] {
            let store = Memory::default();
            let mut old = mutation("a");
            old["mutationId"] = json!("old");
            apply(&store, json!({"markDirty": {"mutation": old}})).unwrap();
            let mut update = json!({
                "entryId": "a", "deleteEntry": delete, "requireBaseBlob": true,
                "local": local("a", "new.md")
            });
            update
                .as_object_mut()
                .unwrap()
                .extend(fields.as_object().unwrap().clone());
            let batch = json!({"reconcile": [update]});
            let plan = Plan::new(serde_json::from_value(batch.clone()).unwrap());
            if !delete && expected == Some("m-a") {
                assert_eq!(plan.reads().blobs, ["base"]);
                let before = store.get("a");
                assert!(apply(&store, batch.clone()).is_err());
                assert_eq!(store.get("a"), before);
                store
                    .blobs
                    .borrow_mut()
                    .insert("base".into(), Some("base-hash".into()));
            } else {
                assert!(plan.reads().blobs.is_empty(), "{batch}");
            }
            apply(&store, batch.clone()).unwrap();
            if delete {
                assert!(store.get("a").is_none(), "{batch}");
            } else {
                let row = store.get("a").unwrap();
                assert_eq!(row.local_path_key.as_deref(), Some("new.md"));
                assert_eq!(row.pending_mutation_id.as_deref(), expected, "{batch}");
            }
        }
    }
}

#[test]
fn rejects_the_whole_batch_without_its_required_base() {
    let mut store = Memory::default();
    let batch = json!({"reconcile": [
        {"entryId": "a", "local": local("a", "a.md")},
        {"entryId": "b", "dirty": mutation("b"), "requireBaseBlob": true},
    ]});
    assert_eq!(
        apply(&store, batch.clone()),
        Err("Dirty entry b requires cached base blob base.".into())
    );
    assert!(store.entries.borrow().is_empty());
    store
        .blobs
        .get_mut()
        .insert("base".into(), Some("other".into()));
    assert!(apply(&store, batch.clone()).is_err());
    store
        .blobs
        .get_mut()
        .insert("base".into(), Some("base-hash".into()));
    apply(&store, batch).unwrap();
    assert_eq!(store.entries.borrow().len(), 2);
    let dirty = json!({"markDirty": {"mutation": mutation("c"), "requireBaseBlob": true}});
    store.blobs.get_mut().clear();
    assert!(apply(&store, dirty).is_err());
}

#[test]
fn a_shared_base_is_read_once_but_checked_against_every_edit() {
    let store = Memory::default();
    store
        .blobs
        .borrow_mut()
        .insert("base".into(), Some("base-hash".into()));
    let mut other = mutation("b");
    other["baseHash"] = json!("different");
    let batch = json!({"reconcile": [
        {"entryId": "a", "dirty": mutation("a"), "requireBaseBlob": true},
        {"entryId": "b", "dirty": other, "requireBaseBlob": true},
    ]});
    let plan = Plan::new(serde_json::from_value(batch).unwrap());
    assert_eq!(plan.reads().blobs, ["base"]);
    assert_eq!(
        block_on(store.transact(plan)),
        Err("Dirty entry b requires cached base blob base.".into())
    );
    assert!(store.entries.borrow().is_empty());
}

#[test]
fn adding_the_other_side_at_the_same_path_only_updates_the_record() {
    for remote_first in [false, true] {
        let store = Memory::default();
        let local = json!({"applyLocal": local("a", "note.md")});
        let remote = json!({"applyRemote": remote("a", "note.md", 1)});
        let (first, second) = if remote_first {
            (remote, local)
        } else {
            (local, remote)
        };
        apply(&store, first).unwrap();
        let plan = Plan::new(serde_json::from_value(second).unwrap());
        let rows = block_on(store.read(&plan.reads().entries)).unwrap();
        let writes = plan.decide(rows, vec![]).unwrap().unwrap();
        assert!(writes.remove.is_empty());
        assert_eq!(writes.put.len(), 1);
        let row = &writes.put[0];
        assert_eq!(row.local_path_key.as_deref(), Some("note.md"));
        assert_eq!(row.remote_path_key, row.local_path_key);
    }
}

#[test]
fn swaps_unique_paths_within_one_batch() {
    let store = Memory::default();
    let batch = |a: &str, b: &str| {
        json!({"reconcile": [
            {"entryId": "a", "local": local("a", a)},
            {"entryId": "b", "local": local("b", b)},
        ]})
    };
    apply(&store, batch("x.md", "y.md")).unwrap();
    apply(&store, batch("y.md", "x.md")).unwrap();
    assert_eq!(
        store.get("a").unwrap().local_path_key.as_deref(),
        Some("y.md")
    );
    for (path, owner) in [("x.md", "b"), ("y.md", "a")] {
        let row = block_on(local_at(&store, path)).unwrap().unwrap();
        assert_eq!(row.entry_id, owner);
        assert_eq!(ask(&store, json!({"localAt": path}))["entryId"], owner);
    }
}

#[test]
fn later_changes_see_earlier_ones_and_unchanged_records_are_not_written() {
    let store = Memory::default();
    apply(
        &store,
        json!({"reconcile": [
            {"entryId": "a", "local": local("a", "a.md")},
            {"entryId": "a", "dirty": mutation("a")},
        ]}),
    )
    .unwrap();
    let row = store.get("a").unwrap();
    assert!(row.local_known && row.is_dirty());
    let plan = Plan::new(serde_json::from_value(json!({"ensure": "a"})).unwrap());
    let writes = plan.decide(vec![vec![row]], vec![]).unwrap().unwrap();
    assert_eq!(writes, Writes::default());
}

#[test]
fn repeated_scan_ids_keep_first_read_order_and_respect_intermediate_deletions() {
    let store = Memory::default();
    apply(&store, json!({"applyRemote": remote("z", "old.md", 3)})).unwrap();
    apply(&store, json!({"applyLocal": local("a", "keep.md")})).unwrap();
    let plan = Plan::new(
        serde_json::from_value(json!({"reconcile": [
            {"entryId": "z", "deleteEntry": true},
            {"entryId": "a", "local": local("a", "keep.md")},
            {"entryId": "z", "local": local("z", "new.md")},
            {"entryId": "b", "local": local("b", "other.md")},
            {"entryId": "b", "deleteEntry": true},
        ]}))
        .unwrap(),
    );
    assert_eq!(
        plan.reads().entries,
        ["z", "a", "b"].map(|id| Lookup::Id(id.to_owned()))
    );
    let rows = block_on(store.read(&plan.reads().entries)).unwrap();
    let writes = plan.decide(rows, vec![]).unwrap().unwrap();
    assert_eq!(writes.put.len(), 1);
    let recreated = &writes.put[0];
    assert_eq!(recreated.entry_id, "z");
    assert_eq!(recreated.local_path.as_deref(), Some("new.md"));
    assert!(!recreated.remote_known);
    assert_eq!(recreated.base_revision, 0);
    assert!(writes.remove.is_empty());
}

#[test]
fn clears_one_side_and_deletes_records_without_the_other() {
    let store = Memory::default();
    apply(&store, json!({"applyRemote": remote("a", "a.md", 2)})).unwrap();
    apply(&store, json!({"applyLocal": local("a", "a.md")})).unwrap();
    apply(&store, json!({"clearLocal": "a"})).unwrap();
    let row = store.get("a").unwrap();
    assert!(!row.local_known && row.local_path_key.is_none() && row.remote_known);
    apply(&store, json!({"clearRemote": "a"})).unwrap();
    assert!(store.get("a").is_none());
    // A pending mutation keeps the record.
    apply(&store, json!({"markDirty": {"mutation": mutation("b")}})).unwrap();
    apply(&store, json!({"clearLocal": "b"})).unwrap();
    assert!(store.get("b").is_some());
    apply(&store, json!({"clearMutation": "m-b"})).unwrap();
    assert!(!store.get("b").unwrap().is_dirty());
}

#[test]
fn remote_updates_move_the_base_only_without_a_pending_edit() {
    let store = Memory::default();
    apply(&store, json!({"applyRemote": remote("a", "a.md", 2)})).unwrap();
    assert_eq!(store.get("a").unwrap().base_revision, 2);
    apply(&store, json!({"markDirty": {"mutation": mutation("a")}})).unwrap();
    apply(&store, json!({"applyRemote": remote("a", "a.md", 3)})).unwrap();
    assert_eq!(store.get("a").unwrap().base_revision, 1);
}

#[test]
fn commits_push_writes_only_when_every_snapshot_is_unchanged() {
    let store = Memory::default();
    apply(&store, json!({"applyLocal": local("a", "a.md")})).unwrap();
    let expected = ask(&store, json!({"states": ["a", "new"]}));
    assert_eq!(expected[1], Value::Null);
    let mut next = expected[0].clone();
    next["remote"] = remote("a", "a.md", 1);
    let commit = |expected: &Value| {
        json!({"commitPush": [
            {"expected": expected, "next": next, "blob": true},
        ]})
    };
    // A changed local edit rejects the batch.
    apply(
        &store,
        json!({"applyLocal": {"entryId": "a", "path": "a.md", "blobId": "b", "hash": "h",
        "deleted": false, "updatedAt": 2, "localMtime": 9, "localSize": 4}}),
    )
    .unwrap();
    assert!(!apply(&store, commit(&expected[0])).unwrap());
    assert!(!store.get("a").unwrap().remote_known);
    let current = ask(&store, json!({"state": "a"}));
    let plan = Plan::new(serde_json::from_value(commit(&current)).unwrap());
    let writes = plan
        .decide(vec![vec![store.get("a").unwrap()], vec![]], vec![])
        .unwrap()
        .unwrap();
    assert_eq!(writes.blobs, [0]);
    assert_eq!(
        apply(&store, commit(&current)).unwrap_err(),
        "Missing transaction blob"
    );
    let mut without_blob = commit(&current);
    without_blob["commitPush"][0]["blob"] = json!(false);
    assert!(apply(&store, without_blob).unwrap());
    assert_eq!(store.get("a").unwrap().remote_revision, 1);
}

#[test]
fn defers_a_moved_remote_path() {
    let store = Memory::default();
    apply(&store, json!({"applyRemote": remote("a", "a.md", 1)})).unwrap();
    apply(
        &store,
        json!({"defer": [{"entryId": "a", "path": "a.md", "revision": 2}]}),
    )
    .unwrap();
    assert!(store.get("a").unwrap().remote_path.is_some());
    apply(
        &store,
        json!({"defer": [{"entryId": "a", "path": "b.md", "revision": 1}]}),
    )
    .unwrap();
    assert!(store.get("a").unwrap().remote_path.is_some());
    apply(
        &store,
        json!({"defer": [{"entryId": "a", "path": "b.md", "revision": 2}]}),
    )
    .unwrap();
    let row = store.get("a").unwrap();
    assert!(row.remote_path.is_none() && row.remote_path_key.is_none());
}

#[test]
fn upsert_replaces_the_record_and_keeps_a_local_spelling() {
    let store = Memory::default();
    apply(&store, json!({"markDirty": {"mutation": mutation("a")}})).unwrap();
    let entry = json!({"entryId": "a", "path": "A.md", "revision": 4, "blobId": "b", "hash": "h",
        "deleted": false, "updatedAt": 1, "localMtime": null, "localSize": null});
    apply(
        &store,
        json!({"upsert": {"entry": entry, "localPath": "a.md"}}),
    )
    .unwrap();
    let row = store.get("a").unwrap();
    assert!(!row.is_dirty());
    assert_eq!(
        (row.remote_path.as_deref(), row.local_path.as_deref()),
        (Some("A.md"), Some("a.md"))
    );
    assert_eq!(row.base_revision, 4);
    apply(&store, json!({"delete": "a"})).unwrap();
    assert!(store.get("a").is_none());
}

#[test]
fn entry_lookup_by_path_prefers_the_local_file() {
    let store = Memory::default();
    apply(&store, json!({"applyRemote": remote("a", "a.md", 1)})).unwrap();
    assert_eq!(ask(&store, json!({"entryAt": "a.md"}))["entryId"], "a");
    // A local rename displaces the remote path.
    apply(&store, json!({"applyLocal": local("a", "moved.md")})).unwrap();
    assert_eq!(
        block_on(entry_id_for_path(&store, "a.md".into())).unwrap(),
        None
    );
    assert_eq!(
        block_on(entry_id_for_path(&store, "moved.md".into()))
            .unwrap()
            .as_deref(),
        Some("a")
    );
    assert_eq!(
        block_on(path_for_entry(&store, "a".into()))
            .unwrap()
            .as_deref(),
        Some("moved.md")
    );
    let paths = ["missing.md", "moved.md", "a.md", "moved.md"].map(str::to_owned);
    assert_eq!(
        block_on(entry_ids_for_paths(&store, &paths)).unwrap(),
        [None, Some("a".into()), None, Some("a".into())]
    );
    assert_eq!(ask(&store, json!({"entryAt": "a.md"})), Value::Null);
    assert_eq!(
        ask(&store, json!({"entryAt": "moved.md"}))["path"],
        "moved.md"
    );
    assert_eq!(ask(&store, json!({"entry": "a"}))["revision"], 1);
    assert_eq!(ask(&store, json!({"entry": "missing"})), Value::Null);
}

#[test]
fn lists_rows_in_update_order_and_pending_mutations_in_queue_order() {
    let store = Memory::default();
    apply(
        &store,
        json!({"applyRemote": {"entryId": "b", "path": "b.md", "revision": 1, "blobId": null,
        "hash": null, "deleted": false, "updatedAt": 1}}),
    )
    .unwrap();
    apply(
        &store,
        json!({"applyRemote": {"entryId": "a", "path": "a.md", "revision": 1, "blobId": null,
        "hash": null, "deleted": false, "updatedAt": 2}}),
    )
    .unwrap();
    apply(
        &store,
        json!({"applyRemote": {"entryId": "c", "path": "c.md", "revision": 1, "blobId": null,
        "hash": null, "deleted": false, "updatedAt": 1}}),
    )
    .unwrap();
    let ids = |rows: Value| {
        rows.as_array()
            .unwrap()
            .iter()
            .map(|r| r["entryId"].clone())
            .collect::<Vec<_>>()
    };
    assert_eq!(ids(ask(&store, json!("remotes"))), ["b", "c", "a"]);
    let remotes: Vec<Row> = serde_json::from_value(ask(&store, json!("remotes"))).unwrap();
    assert_eq!(block_on(query(&store, read::Remotes)).unwrap(), remotes);
    for (id, at) in [("a", 3), ("b", 1), ("c", 2)] {
        let mut m = mutation(id);
        m["createdAt"] = json!(at);
        apply(&store, json!({"markDirty": {"mutation": m}})).unwrap();
    }
    let pending = ask(&store, json!({"pending": {"limit": 2, "exclude": ["b"]}}));
    assert_eq!(ids(pending), ["c", "a"]);
    assert_eq!(
        ask(&store, json!("reconcileStates"))
            .as_array()
            .unwrap()
            .len(),
        3
    );
}

#[test]
fn progress_counts_visible_files_and_confirmed_ones() {
    let store = Memory::default();
    apply(&store, json!({"applyRemote": remote("a", "a.md", 1)})).unwrap();
    apply(
        &store,
        json!({"applyRemote": {"entryId": "gone", "path": null, "revision": 2, "blobId": null,
        "hash": null, "deleted": true, "updatedAt": 1}}),
    )
    .unwrap();
    apply(&store, json!({"markDirty": {"mutation": mutation("b")}})).unwrap();
    let counts = json!({"completedEntries": 1, "totalEntries": 2});
    assert_eq!(ask(&store, json!("progress")), counts);
    assert_eq!(
        serde_json::to_value(*store.progress.borrow()).unwrap(),
        counts
    );
    apply(&store, json!({"markClean": "b"})).unwrap();
    assert_eq!(store.progress.borrow().total_entries, 1);
}

#[test]
fn rejects_rows_that_do_not_match_the_reads() {
    let plan = Plan::new(serde_json::from_value(json!({"markClean": "a"})).unwrap());
    assert!(plan.decide(vec![], vec![]).is_err());
    let query: Query = serde_json::from_value(json!("remotes")).unwrap();
    assert!(query.answer(vec![]).is_err());
}

#[test]
fn unchanged_remote_paths_need_no_owner_lookup_but_restores_do() {
    let store = Memory::default();
    apply(&store, json!({"applyRemote": remote("a", "note.md", 1)})).unwrap();
    let mut expected = ask(&store, json!({"state": "a"}));
    let mut next = expected.clone();
    next["remote"] = remote("a", "note.md", 2);
    let reads = |expected: &Value| {
        let op = json!({"commitPush": [{"expected": expected, "next": next, "blob": false}]});
        Plan::new(serde_json::from_value(op).unwrap())
            .reads()
            .entries
    };
    assert_eq!(reads(&expected), [Lookup::Id("a".into())]);
    expected["remote"]["deleted"] = json!(true);
    assert_eq!(
        reads(&expected),
        [Lookup::Id("a".into()), Lookup::RemotePath("note.md".into())]
    );
}

#[test]
fn acknowledgement_cannot_evict_an_unrelated_live_path_owner() {
    let store = Memory::default();
    apply(&store, json!({"applyRemote": remote("a", "note.md", 1)})).unwrap();
    apply(&store, json!({"applyLocal": local("a", "note.md")})).unwrap();
    apply(&store, json!({"markDirty": {"mutation": mutation("a")}})).unwrap();
    apply(&store, json!({"applyLocal": local("b", "other.md")})).unwrap();
    let before = ask(&store, json!({"states":["a","b"]}));
    let mut next = before[1].clone();
    next["remote"] = remote("b", "note.md", 1);
    let op = json!({"commitPush":[{"expected":before[1],"next":next,"blob":false}]});
    assert!(apply(&store, op).unwrap_err().contains("ConstraintError"));
    assert_eq!(ask(&store, json!({"states":["a","b"]})), before);
}

#[test]
fn resolves_sparse_blobs_before_publishing_any_part_of_a_batch() {
    let store = Memory::default();
    let mut batch = vec![];
    for id in ["a", "b", "c"] {
        let path = format!("{id}.md");
        apply(&store, json!({"applyLocal":local(id,&path)})).unwrap();
        let expected = ask(&store, json!({"state":id}));
        let mut next = expected.clone();
        next["remote"] = remote(id, &path, 1);
        batch.push(json!({"expected":expected,"next":next,"blob":id!="b"}));
    }
    let plan = || Plan::new(serde_json::from_value(json!({"commitPush":batch})).unwrap());
    let blob = |id: &str| {
        Some(RemoteBlob {
            entry_id: id.into(),
            blob_id: "rb".into(),
            hash: "rh".into(),
            bytes: vec![1],
            cached_at: 0.,
        })
    };
    let blobs = [blob("a"), None, blob("c")];
    let before = store.entries.borrow().clone();
    let progress = *store.progress.borrow();
    assert_eq!(
        store
            .transact_remote(plan(), &blobs[..2], |_| panic!("partial cache write"))
            .unwrap_err(),
        "Missing transaction blob"
    );
    assert_eq!(*store.entries.borrow(), before);
    assert_eq!(*store.progress.borrow(), progress);
    assert!(
        store
            .transact_remote(plan(), &blobs, |selected| {
                assert_eq!(selected.len(), 2);
                assert!(std::ptr::eq(selected[0], blobs[0].as_ref().unwrap()));
                assert!(std::ptr::eq(selected[1], blobs[2].as_ref().unwrap()));
            })
            .unwrap()
    );
    assert!(
        !store
            .transact_remote::<()>(plan(), &[], |_| panic!("stale batch"))
            .unwrap()
    );
}

#[test]
fn stored_and_host_push_evidence_make_the_same_conditional_write() {
    let store = Memory::default();
    apply(&store, json!({"applyRemote": remote("a", "a.md", 3)})).unwrap();
    apply(&store, json!({"applyLocal": local("a", "a.md")})).unwrap();
    let mut pending = mutation("a");
    pending["status"] = json!("blocked");
    pending["blockedReason"] = json!("incompatible_path");
    pending.as_object_mut().unwrap().remove("baseHash");
    apply(&store, json!({"markDirty": {"mutation": pending}})).unwrap();
    let state = store.get("a").unwrap().state();
    let host_state = ask(&store, json!({"state": "a"}));
    assert!(host_state["dirty"].get("baseHash").is_none());
    let mut next = state.clone();
    next.remote.as_mut().unwrap().revision = 4;
    let mut host_next = host_state.clone();
    host_next["remote"]["revision"] = json!(4);
    let host: Op = serde_json::from_value(json!({"commitPush": [{
        "expected": host_state, "next": host_next, "blob": true
    }]}))
    .unwrap();
    let typed = Plan::new(Op::CommitPush(vec![PushWrite::observed(
        Some(state),
        next.into(),
        true,
    )]));
    let host = Plan::new(host);
    assert_eq!(typed.reads(), host.reads());

    // A legacy field changed independently after the read. The write
    // updates the accepted revision while preserving the new host value.
    store
        .entries
        .borrow_mut()
        .get_mut("a")
        .unwrap()
        .extra
        .insert("legacy".into(), json!([7]));
    for still_current in [true, false] {
        if !still_current {
            pending["status"] = json!("pending");
            apply(&store, json!({"markDirty": {"mutation": pending}})).unwrap();
        }
        let rows = vec![vec![store.get("a").unwrap()]];
        let typed = typed.decide(rows.clone(), vec![]).unwrap();
        let external = host.decide(rows, vec![]).unwrap();
        assert_eq!(typed, external);
        assert_eq!(typed.is_some(), still_current);
        if let Some(writes) = typed {
            assert_eq!(writes.put[0].remote_revision, 4);
            assert_eq!(writes.put[0].extra["legacy"], json!([7]));
        }
    }
}

#[test]
fn typed_reads_match_wire_queries_for_renames_and_pending_edits() {
    fn check<Q: read::Read>(store: &Memory, request: Q, wire: Value)
    where
        Q::Output: serde::de::DeserializeOwned + std::fmt::Debug + PartialEq,
    {
        let expected: Q::Output = serde_json::from_value(ask(store, wire)).unwrap();
        assert_eq!(block_on(query(store, request)).unwrap(), expected);
    }
    let store = Memory::default();
    apply(&store, json!({"applyRemote":remote("a","old.md",1)})).unwrap();
    apply(
        &store,
        json!({"reconcile":[{"entryId":"a","local":local("a","new.md"),"dirty":mutation("a")}]}),
    )
    .unwrap();
    for id in ["a", "missing"] {
        check(&store, read::entry(id.into()), json!({"entry":id}));
        check(&store, read::remote(id.into()), json!({"remote":id}));
        check(&store, read::local(id.into()), json!({"local":id}));
        check(&store, read::dirty(id.into()), json!({"dirty":id}));
        check(&store, read::state(id.into()), json!({"state":id}));
    }
    let ids = ["a", "missing", "a"];
    check(&store, read::States(&ids), json!({"states":ids}));
    for path in ["old.md", "new.md"] {
        check(&store, read::EntryAt(path.into()), json!({"entryAt":path}));
    }
    for path in ["old.md", "new.md", "free.md"] {
        let claims = block_on(query(&store, read::OwnersAt(path))).unwrap();
        assert_eq!(claims.visible.as_deref(), (path == "new.md").then_some("a"));
        assert_eq!(
            claims.remote.as_ref().map(|r| r.entry_id.as_str()),
            (path == "old.md").then_some("a")
        );
        assert!(!claims.claimed_by_other("a"));
        assert_eq!(claims.claimed_by_other("b"), path != "free.md");
    }
    check(&store, read::pending(), json!({"pending":{"exclude":[]}}));
    let mut blocked = mutation("b");
    blocked["status"] = json!("blocked");
    blocked["blockedReason"] = json!("incompatible_path");
    apply(&store, json!({"markDirty":{"mutation":blocked}})).unwrap();
    check(&store, read::ReconcileStates, json!("reconcileStates"));
}

#[test]
fn skipped_remote_changes_check_only_live_paths_and_keep_other_owners() {
    let store = Memory::default();
    apply(
        &store,
        json!({"applyRemote": remote("owner", "taken.md", 1)}),
    )
    .unwrap();
    let owner = store.get("owner").unwrap();
    let mut row: RemoteRow = serde_json::from_value(remote("skipped", "taken.md", 2)).unwrap();
    let skipped = Plan::new(Op::RecordSkipped(row.clone()));
    assert_eq!(skipped.reads().op, "applyRemote");
    assert_eq!(
        skipped.reads().entries,
        [
            Lookup::Id("skipped".into()),
            Lookup::RemotePath("taken.md".into()),
        ]
    );
    assert!(block_on(store.transact(skipped)).unwrap());
    assert_eq!(store.get("owner"), Some(owner));
    let saved = store.get("skipped").unwrap();
    assert_eq!(saved.remote_revision, 2);
    assert_eq!(saved.remote_path, None);

    row.deleted = true;
    let deleted = Plan::new(Op::RecordSkipped(row));
    assert_eq!(deleted.reads().entries, [Lookup::Id("skipped".into())]);
}

#[test]
fn stale_push_tail_preserves_displaced_owners_until_the_whole_batch_matches() {
    let store = Memory::default();
    apply(
        &store,
        json!({"applyRemote":remote("owner", "former.md", 1)}),
    )
    .unwrap();
    apply(&store, json!({"applyLocal":local("owner", "moved.md")})).unwrap();
    apply(&store, json!({"markDirty":{"mutation":mutation("owner")}})).unwrap();
    let owner = store.get("owner").unwrap();
    let mut batch = vec![];
    for (id, path) in [("new", "former.md"), ("last", "last.md")] {
        apply(&store, json!({"applyLocal":local(id,path)})).unwrap();
        let expected = ask(&store, json!({"state":id}));
        let mut next = expected.clone();
        next["remote"] = remote(id, path, 1);
        batch.push(json!({"expected": expected, "next": next, "blob": false}));
    }
    let before = store.entries.borrow().clone();
    let mut stale = batch.clone();
    stale[1]["expected"] = Value::Null;
    assert!(!apply(&store, json!({"commitPush":stale})).unwrap());
    assert_eq!(*store.entries.borrow(), before);

    assert!(apply(&store, json!({"commitPush":batch})).unwrap());
    let mut displaced = owner;
    displaced.remote_path = None;
    displaced.remote_path_key = None;
    assert_eq!(store.get("owner"), Some(displaced));
    assert_eq!(
        store.get("new").unwrap().remote_path.as_deref(),
        Some("former.md")
    );
}
