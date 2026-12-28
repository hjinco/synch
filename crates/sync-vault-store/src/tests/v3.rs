use super::*;
use sync_content::v3::KeyVersion;

const ENTRY: &str = "00000000-0000-4000-8000-00000000000b";
const MUTATION: &str = "00000000-0000-4000-8000-00000000000c";
const ID: &str = "00000000-0000-4000-8000-000000000002";

fn info(kind: &str, length: u64) -> Value {
    json!({
        "metadataKeyVersion": 9, "contentKeyVersion": 7, "length": length,
        "contentRef": {"rootKind": kind, "rootId": ID}
    })
}

fn block() -> Value {
    let mut row = remote(ENTRY, "a.md", 41);
    row["blobId"] = Value::Null;
    row["hash"] = json!("ab".repeat(32));
    row["v3"] = info("block", 6);
    row
}

fn pending_edit(base: &Value) -> Value {
    let mut edit = mutation(ENTRY);
    let vectors: Value = serde_json::from_str(include_str!(
        "../../../../packages/sync-runtime/tests/fixtures/v3.json"
    ))
    .unwrap();
    edit["mutationId"] = json!(MUTATION);
    edit["baseRevision"] = base["revision"].clone();
    if let Some(info) = base.get("v3") {
        edit["baseV3"] = info.clone();
    }
    edit["baseHash"] = base["hash"].clone();
    edit["baseBlobId"] = base["blobId"].clone();
    edit["blobId"] = Value::Null;
    edit["v3"] = info("block", 7);
    edit["v3"]["contentRef"]["rootId"] = json!("00000000-0000-4000-8000-000000000003");
    edit["hash"] = json!("cd".repeat(32));
    // Storage checks the envelope header only. Opening it requires a vault key.
    edit["encryptedMetadata"] = vectors["expected"]["revision"].clone();
    edit
}

fn pending_delete() -> Value {
    let mut delete = pending_edit(&block());
    delete["op"] = json!("delete");
    delete["v3"] = json!({
        "metadataKeyVersion":9, "contentRef":null, "length":null, "contentKeyVersion":null
    });
    delete["hash"] = Value::Null;
    delete
}

#[test]
fn snapshot_matches_every_reference_field_and_preserves_host_data() {
    let store = Memory::default();
    apply(&store, json!({"ensure": ENTRY})).unwrap();
    store
        .entries
        .borrow_mut()
        .get_mut(ENTRY)
        .unwrap()
        .extra
        .insert("extension".into(), json!([2]));
    apply(&store, json!({"upsert": {"entry": block()}})).unwrap();
    let original = ask(&store, json!({"state": ENTRY}));
    let mut next = original.clone();
    let mut manifest = info("manifest", 2_u64.pow(40));
    manifest["contentRef"]["rootId"] = json!(MUTATION);
    for side in ["remote", "base", "local"] {
        next[side]["v3"] = manifest.clone();
    }
    for side in ["remote", "base"] {
        next[side]["revision"] = json!(42);
    }
    let ack = |expected: &Value| json!({"commitPush":[{"expected":expected, "next": next, "blob":false}]});
    for path in [
        "/remote/v3/contentRef/rootId",
        "/base/v3/contentRef/rootKind",
        "/local/v3/contentKeyVersion",
        "/remote/v3/metadataKeyVersion",
        "/base/v3/length",
    ] {
        let mut stale = original.clone();
        let field = stale.pointer_mut(path).unwrap();
        *field = if path.ends_with("rootId") {
            json!(MUTATION)
        } else if path.ends_with("rootKind") {
            json!("whole")
        } else {
            json!(5)
        };
        assert!(!apply(&store, ack(&stale)).unwrap(), "{path}");
        assert_eq!(ask(&store, json!({"state": ENTRY})), original);
    }
    let mut foreign = ack(&original);
    foreign["commitPush"][0]["next"]["local"]["entryId"] = json!(MUTATION);
    assert!(apply(&store, foreign).is_err());
    assert!(apply(&store, ack(&original)).unwrap());
    assert_eq!(ask(&store, json!({"state": ENTRY})), next);
    assert_eq!(store.get(ENTRY).unwrap().extra["extension"], json!([2]));
    assert!(!apply(&store, ack(&original)).unwrap());
}

#[test]
fn stale_scan_cannot_clear_a_v3_edit_on_a_legacy_base() {
    let store = Memory::default();
    let old = remote(ENTRY, "a.md", 41);
    apply(&store, json!({"upsert":{"entry":old}})).unwrap();
    let mut pending = pending_edit(&old);
    apply(&store, json!({"markDirty":{"mutation":pending}})).unwrap();
    let before = store.get(ENTRY).unwrap();
    for update in [
        json!({"entryId":ENTRY,"clearDirty":true}),
        json!({"entryId":ENTRY,"dirty":null}),
    ] {
        let batch =
            json!({"reconcile":[{"entryId":"other","local":local("other","b.md")}, update]});
        assert!(apply(&store, batch).is_err());
        assert_eq!(store.get(ENTRY).unwrap(), before);
        assert!(store.get("other").is_none());
    }

    // A replacement takes precedence over a baseline clear.
    pending["mutationId"] = json!(ID);
    apply(
        &store,
        json!({"reconcile":[{"entryId":ENTRY,"clearDirty":true,"dirty":pending}]}),
    )
    .unwrap();
    assert_eq!(ask(&store, json!({"dirty":ENTRY}))["mutationId"], ID);
    apply(&store, json!({"clearMutation":ID})).unwrap();
    assert!(!store.get(ENTRY).unwrap().is_dirty());
}

#[test]
fn required_whole_base_uses_the_v3_root_id_and_digest() {
    let mut whole = block();
    whole["v3"] = info("whole", 6);
    let edit = pending_edit(&whole);
    for op in [
        json!({"markDirty":{"mutation":edit,"requireBaseBlob":true}}),
        json!({"reconcile":[{"entryId":ENTRY,"dirty":edit,"requireBaseBlob":true}]}),
    ] {
        let store = Memory::default();
        apply(&store, json!({"upsert":{"entry":whole}})).unwrap();
        let before = store.get(ENTRY);
        for cached in [None, Some("cd".repeat(32))] {
            store.blobs.borrow_mut().insert(ID.into(), cached);
            assert_eq!(
                apply(&store, op.clone()),
                Err(format!(
                    "Dirty entry {ENTRY} requires cached base blob {ID}."
                ))
            );
            assert_eq!(store.get(ENTRY), before);
        }
        store
            .blobs
            .borrow_mut()
            .insert(ID.into(), Some("ab".repeat(32)));
        apply(&store, op).unwrap();
        assert!(store.get(ENTRY).unwrap().is_dirty());
    }
}

#[test]
fn only_whole_roots_with_a_digest_require_a_cached_blob() {
    let mut unknown = block();
    unknown["v3"] = info("whole", 6);
    unknown["hash"] = Value::Null;
    let mut manifest = block();
    manifest["v3"] = info("manifest", 2_000_000);
    for base in [block(), manifest, unknown] {
        let edit = pending_edit(&base);
        let op = json!({"markDirty":{"mutation":edit,"requireBaseBlob":true}});
        let plan = Plan::new(serde_json::from_value(op).unwrap());
        assert!(plan.reads().blobs.is_empty());
    }
}

#[test]
fn stale_scan_cannot_delete_a_v3_base_acquired_after_selection() {
    let store = Memory::default();
    apply(&store, json!({"applyLocal":local(ENTRY,"a.md")})).unwrap();
    let stale = json!({"reconcile":[{"entryId":ENTRY,"deleteEntry":true}]});
    apply(&store, json!({"applyRemote":block()})).unwrap();
    apply(&store, json!({"clearRemote":ENTRY})).unwrap();
    let before = store.get(ENTRY).unwrap();
    assert!(before.base_v3.is_some());
    assert!(apply(&store, stale).is_err());
    assert_eq!(store.get(ENTRY).unwrap(), before);
}

#[test]
fn requeue_after_path_release_preserves_the_v3_edit_base() {
    let store = Memory::default();
    apply(&store, json!({"applyRemote":block()})).unwrap();
    let delete = pending_delete();
    let mut local_delete = local(ENTRY, "a.md");
    local_delete["deleted"] = json!(true);
    local_delete["path"] = Value::Null;
    local_delete["hash"] = Value::Null;
    local_delete["blobId"] = Value::Null;
    local_delete["v3"] = delete["v3"].clone();
    apply(
        &store,
        json!({"reconcile":[{"entryId":ENTRY,"local":local_delete,"dirty":delete}]}),
    )
    .unwrap();

    apply(&store, json!({"applyLocal":local("new","a.md")})).unwrap();
    let expected = ask(&store, json!({"state":"new"}));
    let mut next = expected.clone();
    next["remote"] = remote("new", "a.md", 1);
    assert!(
        apply(
            &store,
            json!({"commitPush":[{"expected":expected,"next":next,"blob":false}]})
        )
        .unwrap()
    );
    let displaced = store.get(ENTRY).unwrap();
    assert!(displaced.remote_path.is_none());
    assert_eq!(displaced.base_path.as_deref(), Some("a.md"));

    apply(&store, json!({"markDirty":{"mutation":delete}})).unwrap();
    assert_eq!(store.get(ENTRY).unwrap(), displaced);
}

#[test]
fn pending_base_survives_restart_without_duplicate_fields() {
    let store = Memory::default();
    let base = block();
    apply(&store, json!({"upsert":{"entry":base}})).unwrap();
    let edit = pending_edit(&base);
    apply(&store, json!({"markDirty":{"mutation":edit}})).unwrap();
    let record = store.get(ENTRY).unwrap();
    let saved = json!(record);
    for key in [
        "pendingBaseRevision",
        "pendingBaseV3",
        "pendingBaseBlobId",
        "pendingBaseHash",
        "pendingUsesBase",
    ] {
        assert!(saved.get(key).is_none(), "{key}");
    }
    let reopened: Record = serde_json::from_value(saved).unwrap();
    reopened.validate_v3().unwrap();
    let pending = reopened.pending().unwrap();
    assert_eq!(pending.base_revision, 41);
    assert_eq!(pending.base_v3, record.base_v3);
    assert_eq!(pending.base_hash, record.base_hash);
}

#[test]
fn pending_tombstone_keeps_the_edit_base_through_remote_updates_and_restart() {
    let store = Memory::default();
    apply(&store, json!({"applyRemote":block()})).unwrap();
    let delete = pending_delete();
    let mark = json!({"markDirty":{"mutation":delete}});
    apply(&store, mark.clone()).unwrap();
    let mut moved = block();
    moved["revision"] = json!(42);
    moved["path"] = json!("new.md");
    apply(&store, json!({"applyRemote":moved})).unwrap();
    apply(&store, mark).unwrap();
    let reopened = Memory::default();
    store.reopen_into(&reopened);
    let state = ask(&reopened, json!({"state":ENTRY}));
    assert_eq!(state["remote"]["path"], "new.md");
    assert_eq!(state["base"]["path"], "a.md");
    assert_eq!(state["base"]["v3"], block()["v3"]);
    assert_eq!(state["dirty"]["baseV3"], block()["v3"]);
    assert_eq!(state["dirty"]["v3"], delete["v3"]);
    let pending: Pending = reopened.get(ENTRY).unwrap().pending().unwrap().into();
    assert!(pending.context().is_none());
    apply(&reopened, json!({"clearMutation":MUTATION})).unwrap();
    let row = reopened.get(ENTRY).unwrap();
    assert!(row.pending_v3.is_none() && !row.is_dirty());
    assert_eq!(row.base_v3, row.remote_v3);
    let mut deleted = moved;
    deleted["v3"] = delete["v3"].clone();
    deleted["hash"] = Value::Null;
    deleted["revision"] = json!(43);
    deleted["deleted"] = json!(true);
    apply(&reopened, json!({"upsert":{"entry": deleted}})).unwrap();
    let row = reopened.get(ENTRY).unwrap();
    assert!(row.local_deleted && row.remote_deleted && row.base_deleted);
    assert!(row.local_v3.unwrap().content_ref.is_none());
    assert_eq!(count([&reopened.get(ENTRY).unwrap()]), Progress::default());
}

#[test]
fn malformed_or_mixed_format_updates_are_atomic() {
    let store = Memory::default();
    apply(&store, json!({"upsert":{"entry":block()}})).unwrap();
    let original = store.get(ENTRY).unwrap();
    for (path, bad) in [
        ("/blobId", json!("old")),
        ("/hash", json!("AB".repeat(32))),
        ("/hash", Value::Null),
        ("/v3/contentKeyVersion", Value::Null),
        ("/v3/length", json!(8388609)),
        ("/deleted", json!(true)),
        ("/revision", json!(0)),
        ("/v3/contentRef/rootKind", json!("manifest")),
    ] {
        let mut update = block();
        *update.pointer_mut(path).unwrap() = bad;
        assert!(
            apply(&store, json!({"applyRemote":update})).is_err(),
            "{path}"
        );
    }
    for (path, bad) in [
        ("/baseBlobId", json!("old")),
        ("/mutationId", json!("old")),
        ("/entryId", json!(MUTATION)),
        ("/baseRevision", json!(sync_platform::MAX_SAFE_INTEGER)),
        ("/op", json!("upsert")),
        ("/v3/metadataKeyVersion", json!(1)),
        ("/baseHash", Value::Null),
        ("/encryptedMetadata", json!("not encrypted")),
        ("/v3/length", json!(0)),
    ] {
        let mut update = pending_delete();
        *update.pointer_mut(path).unwrap() = bad;
        let batch = json!({"reconcile":[
            {"entryId":"b","local":local("b","other.md")},
            {"entryId":ENTRY,"dirty":update}
        ]});
        assert!(apply(&store, batch).is_err(), "{path}");
        assert!(store.get("b").is_none());
    }
    for op in [
        json!({"applyRemote":remote(ENTRY,"new.md",42)}),
        json!({"applyLocal":local(ENTRY,"new.md")}),
        json!({"markDirty":{"mutation":mutation(ENTRY)}}),
        json!({"upsert":{"entry":remote(ENTRY,"new.md",42)}}),
    ] {
        assert!(apply(&store, op).is_err());
    }
    assert_eq!(store.get(ENTRY).unwrap(), original);
    let legacy = Record::empty(ENTRY.into());
    block_on(run(
        &store,
        Op::Restore(vec![(ENTRY.into(), Some(legacy.clone()))]),
    ))
    .unwrap();
    assert_eq!(store.get(ENTRY).unwrap(), legacy);
}

#[test]
fn legacy_whole_keeps_unknown_digest_and_length_on_a_v3_rename() {
    let store = Memory::default();
    let mut whole = block();
    whole["v3"]["contentRef"]["rootKind"] = json!("whole");
    whole["v3"]["length"] = Value::Null;
    whole["hash"] = Value::Null;
    apply(&store, json!({"upsert":{"entry":whole}})).unwrap();
    let entry = ask(&store, json!({"entry":ENTRY}));
    assert_eq!(entry["v3"], whole["v3"]);
    assert!(entry["hash"].is_null() && entry["blobId"].is_null());
    let mut corrupt = store.get(ENTRY).unwrap();
    corrupt.local_blob_id = Some("legacy".into());
    store.entries.borrow_mut().insert(ENTRY.into(), corrupt);
    assert!(block_on(local_at(&store, "a.md")).is_err());
    assert!(block_on(local_rows(&store)).is_err());
    assert!(apply(&store, json!({"markClean":ENTRY})).is_err());
}

#[test]
fn queued_edits_must_match_a_known_base_before_changing_its_path() {
    let store = Memory::default();
    apply(&store, json!({"upsert":{"entry":block()}})).unwrap();
    let mark = |item: Value| apply(&store, json!({"markDirty":{"mutation":item}}));
    let previous = store.get(ENTRY).unwrap();
    let mut reset = mutation(ENTRY);
    reset["baseRevision"] = json!(0);
    assert!(mark(reset).is_err());
    for (key, changed) in [
        ("/baseV3/contentRef/rootId", json!(MUTATION)),
        ("/baseV3/contentKeyVersion", json!(6)),
        ("/baseV3/metadataKeyVersion", json!(7)),
        ("/baseHash", json!("cd".repeat(32))),
    ] {
        let mut stale = pending_delete();
        *stale.pointer_mut(key).unwrap() = changed;
        assert!(mark(stale).is_err(), "{key}");
    }
    assert_eq!(store.get(ENTRY).unwrap(), previous);
    let mut moved = block();
    moved["revision"] = json!(42);
    moved["path"] = json!("b.md");
    apply(&store, json!({"applyRemote":moved})).unwrap();
    assert!(mark(pending_delete()).is_err());
    let row = store.get(ENTRY).unwrap();
    assert_eq!(row.base_revision, 42);
    assert_eq!(row.base_path.as_deref(), Some("b.md"));
    assert!(!row.is_dirty());
}

#[test]
fn a_legacy_upsert_cannot_erase_a_v3_edit_on_a_legacy_base() {
    let store = Memory::default();
    let old = remote(ENTRY, "a.md", 41);
    apply(&store, json!({"upsert":{"entry":old}})).unwrap();
    let mut pending = pending_delete();
    pending.as_object_mut().unwrap().remove("baseV3");
    pending["baseBlobId"] = old["blobId"].clone();
    pending["baseHash"] = old["hash"].clone();
    apply(&store, json!({"markDirty":{"mutation":pending}})).unwrap();
    let before = store.get(ENTRY).unwrap();
    assert!(apply(&store, json!({"upsert":{"entry":old}})).is_err());
    assert_eq!(store.get(ENTRY).unwrap(), before);
    let snapshot = ask(&store, json!({"state":ENTRY}));
    let mut next = snapshot.clone();
    next["dirty"] = Value::Null;
    assert!(
        apply(
            &store,
            json!({"commitPush":[{"expected":snapshot, "next":next, "blob":false}]})
        )
        .is_err()
    );
    assert_eq!(store.get(ENTRY).unwrap(), before);
    apply(&store, json!({"clearMutation":MUTATION})).unwrap();
    assert!(!store.get(ENTRY).unwrap().is_dirty());
}

#[test]
fn an_explicit_null_is_not_a_missing_legacy_field() {
    for field in ["localV3", "remoteV3", "baseV3", "pendingV3"] {
        let mut row = json!({"entryId":ENTRY});
        row[field] = Value::Null;
        assert!(serde_json::from_value::<Record>(row).is_err(), "{field}");
    }
}

#[test]
fn conditional_writes_compare_pending_content_to_the_next_base() {
    let store = Memory::default();
    apply(&store, json!({"upsert":{"entry":block()}})).unwrap();
    let current = ask(&store, json!({"state":ENTRY}));
    let mut next = current.clone();
    next["dirty"] = pending_delete();
    let commit = |next: &Value| {
        apply(
            &store,
            json!({"commitPush":[{"expected":current,"next":next,"blob":false}]}),
        )
    };
    for (field, changed) in [
        ("/dirty/baseRevision", json!(42)),
        ("/dirty/baseV3/contentRef/rootId", json!(MUTATION)),
        ("/dirty/baseV3/metadataKeyVersion", json!(2)),
        ("/dirty/baseHash", json!("ef".repeat(32))),
    ] {
        let mut wrong = next.clone();
        *wrong.pointer_mut(field).unwrap() = changed;
        assert!(commit(&wrong).is_err(), "{field}");
        assert_eq!(ask(&store, json!({"state":ENTRY})), current);
    }
    assert!(commit(&next).unwrap());
}

#[test]
fn stored_revisions_require_named_nullable_fields() {
    let reference = block()["v3"]["contentRef"].clone();
    for invalid in [
        json!([9, reference, 7, 6]),
        json!({"metadataKeyVersion":9}),
        json!({"contentRef":null,"metadataKeyVersion":9,"contentKeyVersion":null}),
    ] {
        assert!(serde_json::from_value::<RevisionInfo>(invalid.clone()).is_err());
        assert!(
            serde_json::from_value::<Record>(json!({"entryId":ENTRY, "localV3":invalid})).is_err()
        );
    }
}

const POLICY: EditPolicy = EditPolicy {
    track_v2: true,
    key_version: KeyVersion::new(9).unwrap(),
};
const WRONG_KEY: EditPolicy = EditPolicy {
    key_version: KeyVersion::MIN,
    ..POLICY
};

fn local_create(mutation: &str) -> Update {
    let mut draft = pending_edit(&json!({"revision": 0}));
    draft["v3"]["contentKeyVersion"] = json!(POLICY.key_version);
    let pending: Pending = serde_json::from_value(draft).unwrap();
    let local = Row {
        entry_id: ENTRY.into(),
        path: Some("new.md".into()),
        hash: pending.hash.clone(),
        v3: pending.v3.clone(),
        ..Default::default()
    };
    Update {
        entry_id: ENTRY.into(),
        local: Some(local),
        dirty: Some(Dirty {
            pending,
            mutation_id: mutation.into(),
            base_v3: None,
            base_blob_id: None,
            base_hash: None,
            created_at: 5.0,
            blocked: None,
        }),
        ..Default::default()
    }
}

#[test]
fn editing_a_draft_requires_its_local_content_and_original_base() {
    let memory = Memory::default();
    block_on(run(
        &memory,
        Op::reconcile([local_create(MUTATION)], POLICY),
    ))
    .unwrap();
    let state = memory.get(ENTRY).unwrap().state();
    assert!(state.editable_v3(POLICY.key_version));
    let changes: &[fn(&mut StateRow)] = &[
        |s| s.local.as_mut().unwrap().path = None,
        |s| s.local.as_mut().unwrap().hash = None,
        |s| s.local.as_mut().unwrap().v3 = None,
        |s| s.dirty.as_mut().unwrap().op = sync_content::Operation::Delete,
        |s| s.dirty.as_mut().unwrap().base_revision = 1,
        |s| s.dirty.as_mut().unwrap().base_hash = Some("changed".into()),
        |s| s.dirty.as_mut().unwrap().base_v3 = s.local.as_ref().unwrap().v3.clone(),
        |s| s.dirty.as_mut().unwrap().base_blob_id = Some(ID.into()),
    ];
    for (index, change) in changes.iter().enumerate() {
        let mut changed = state.clone();
        change(&mut changed);
        assert!(!changed.editable_v3(POLICY.key_version), "case {index}");
    }
}

#[test]
fn installing_index_tracks_only_known_v3_heads_ahead_of_the_base() {
    let memory = Memory::default();
    let lookup = Lookup::Installing {
        after: String::new(),
        limit: 10,
    };
    let live = info("block", 6);
    let deleted = pending_delete()["v3"].clone();
    for (known, descriptor, base, expected) in [
        (true, &live, 40, true),
        (true, &deleted, 40, true),
        (true, &live, 41, false),
        (true, &live, 42, false),
        (true, &Value::Null, 40, false),
        (false, &live, 40, false),
    ] {
        let mut record = Record::empty(ENTRY.into());
        record.remote_known = known;
        record.remote_revision = 41;
        record.remote_deleted = descriptor == &deleted;
        record.remote_v3 = serde_json::from_value(descriptor.clone()).unwrap();
        record.remote_hash = (!record.remote_deleted).then(|| "ab".repeat(32));
        record.base_revision = base;
        memory.entries.borrow_mut().insert(ENTRY.into(), record);
        let page = block_on(memory.read(std::slice::from_ref(&lookup))).unwrap();
        assert_eq!(!page[0].is_empty(), expected);
    }
}

#[test]
fn a_live_v3_base_requires_the_same_path_revision_and_descriptor() {
    let memory = Memory::default();
    apply(&memory, json!({"upsert": {"entry": block()}})).unwrap();
    let mut state = memory.get(ENTRY).unwrap().state();
    state.local.as_mut().unwrap().path = Some("renamed.md".into());
    assert!(state.remote_matches_live_v3_base());
    let changes: &[fn(&mut RemoteRow)] = &[
        |r| r.path = None,
        |r| r.revision += 1,
        |r| r.hash = Some("bc".repeat(32)),
        |r| r.v3.as_mut().unwrap().length = Some(7),
        |r| r.deleted = true,
    ];
    for (index, change) in changes.iter().enumerate() {
        let mut changed = state.clone();
        change(changed.remote.as_mut().unwrap());
        assert!(!changed.remote_matches_live_v3_base(), "case {index}");
    }
}

#[test]
fn local_edits_require_the_session_key_for_new_and_replacement_revisions() {
    let memory = Memory::default();
    let create = local_create(MUTATION);
    let mut wire = json!(create);
    wire["localV3Key"] = json!(WRONG_KEY.key_version);
    assert!(block_on(run(&memory, Op::reconcile([create], WRONG_KEY))).is_err());
    assert!(memory.get(ENTRY).is_none());

    // A host can still store and read revisions from a newer client.
    let host = Memory::default();
    apply(&host, json!({"reconcile":[wire]})).unwrap();
    let stored = block_on(by_id(&host, ENTRY)).unwrap().unwrap().state();
    assert!(!stored.keys_available(WRONG_KEY.key_version));
    assert!(!stored.dirty.unwrap().queued_block());

    block_on(run(
        &memory,
        Op::reconcile([local_create(MUTATION)], POLICY),
    ))
    .unwrap();
    let before = memory.get(ENTRY).unwrap();
    let mut wrong_local = local_create(ID);
    let row = wrong_local.local.as_mut().unwrap();
    row.v3.as_mut().unwrap().metadata_key_version = KeyVersion::MIN;
    let mut wrong_pending = local_create(ID);
    let pending = &mut wrong_pending.dirty.as_mut().unwrap().pending;
    pending.v3.as_mut().unwrap().content_key_version = Some(KeyVersion::MIN);
    for replacement in [wrong_local, wrong_pending] {
        let first = Update {
            entry_id: "other".into(),
            local: Some(serde_json::from_value(local("other", "other.md")).unwrap()),
            ..Default::default()
        };
        assert!(block_on(run(&memory, Op::reconcile([first, replacement], POLICY))).is_err());
        assert!(memory.get("other").is_none());
        assert_eq!(memory.get(ENTRY).unwrap(), before);
    }
}

#[test]
fn canceling_a_local_v3_create_rechecks_the_key_and_snapshot_in_the_transaction() {
    let memory = Memory::default();
    let create = local_create(MUTATION);
    let local = create.local.clone().unwrap();
    block_on(run(&memory, Op::reconcile([create], POLICY))).unwrap();
    let stored = memory.get(ENTRY).unwrap();
    assert!(stored.pending().unwrap().queued_block());
    assert!(!stored.pending().unwrap().queued_v2());
    assert!(stored.state().editable_v3(POLICY.key_version));
    let cancel = |row: Row| Update {
        entry_id: ENTRY.into(),
        local: Some(row),
        delete_entry: true,
        ..Default::default()
    };
    // Host input cannot turn an ordinary scan into a trusted cancellation.
    let mut wire = json!(cancel(local.clone()));
    wire["localV3Key"] = json!(9);
    wire["queueBlock"] = json!(true);
    assert!(apply(&memory, json!({"reconcile":[wire]})).is_err());
    assert!(!stored.state().editable_v3(WRONG_KEY.key_version));
    assert!(
        block_on(run(
            &memory,
            Op::reconcile([cancel(local.clone())], WRONG_KEY)
        ))
        .is_err()
    );
    let stale = Row {
        path: Some("old.md".into()),
        ..local.clone()
    };
    assert!(block_on(run(&memory, Op::reconcile([cancel(stale)], POLICY))).is_err());
    assert_eq!(memory.get(ENTRY).unwrap(), stored);
    assert!(block_on(run(&memory, Op::reconcile([cancel(local)], POLICY))).unwrap());
    assert!(memory.get(ENTRY).is_none());
}

#[test]
fn persisted_upload_phase_guards_the_entry_and_its_parts_after_restart() {
    let memory = Memory::default();
    let vault = ID.parse().unwrap();
    let create = local_create(MUTATION);
    let next = StateInput {
        entry_id: ENTRY.into(),
        remote: None,
        base: Record::empty(ENTRY.into()).base(),
        local: create.local,
        dirty: create.dirty.map(Into::into),
    };
    let (start, sending) = PushWrite::upload(None, next, UploadPhase::Sending, vault);
    assert!(block_on(run(&memory, Op::CommitPush(vec![start]))).unwrap());
    // Existing journals bind the precise serialized order of the base and pending fields.
    assert_eq!(
        memory.get(ENTRY).unwrap().extra["v3UploadAttempt"],
        json!({
            "phase":"sending", "partition":1, "operation":MUTATION,
            "snapshot":"2GP9B5YJaC57D9yQ2/zP+vePfEbgUbdP/x6qaE0VIYI="
        })
    );
    assert!(block_on(memory.write_upload_part(ENTRY, MUTATION, "part", None, "saved")).unwrap());
    let (stale, _) = PushWrite::queued_edit(sending.clone(), sending.clone().into());
    let (advance, committing) = PushWrite::upload(
        Some(sending.clone()),
        sending.clone().into(),
        UploadPhase::Committing,
        vault,
    );
    assert!(block_on(run(&memory, Op::CommitPush(vec![advance]))).unwrap());
    let reopened = Memory::default();
    memory.reopen_into(&reopened);
    let current = reopened.get(ENTRY).unwrap().state();
    assert_eq!(current, committing);
    assert!(current.matches_upload(vault));
    assert_eq!(json!(sending), json!(current));
    assert!(!block_on(run(&reopened, Op::CommitPush(vec![stale]))).unwrap());
    assert_eq!(reopened.get(ENTRY).unwrap().state(), current);
    let part = || block_on(reopened.upload_part(ENTRY, MUTATION, "part")).unwrap();
    assert_eq!(part().as_deref(), Some("saved"));

    let (retry, projected) = PushWrite::queued_edit(current.clone(), current.into());
    assert!(block_on(run(&reopened, Op::CommitPush(vec![retry]))).unwrap());
    assert_eq!(reopened.get(ENTRY).unwrap().state(), projected);
    assert!(part().is_none());
}

#[test]
fn a_merge_output_is_bound_to_the_queued_move_and_exact_remote_head() {
    let store = Memory::default();
    apply(&store, json!({"upsert":{"entry":block()}})).unwrap();
    let prior = store.get(ENTRY).unwrap().state();
    let mut next = json!(prior);
    next["remote"]["revision"] = json!(42);
    next["remote"]["path"] = json!("their.md");
    next["dirty"] = pending_edit(&block());
    next["local"]["path"] = json!("mine.md");
    next["local"]["hash"] = next["dirty"]["hash"].clone();
    next["local"]["v3"] = next["dirty"]["v3"].clone();
    let (start, queued) = PushWrite::queued_edit(prior, serde_json::from_value(next).unwrap());
    let commit = |w| block_on(run(&store, Op::CommitPush(vec![w]))).unwrap();
    assert!(commit(start));
    let hash = "ef".repeat(32);
    let (_, legacy) = PushWrite::prepare_merge(queued.clone(), &hash, 11, false).unwrap();
    assert_eq!(legacy.merge_output(), Some((hash.as_str(), 11, false)));
    let (prepare, expected) = PushWrite::prepare_merge(queued.clone(), &hash, 11, true).unwrap();
    assert!(commit(prepare));
    let reopened = Memory::default();
    store.reopen_into(&reopened);
    let state = reopened.get(ENTRY).unwrap().state();
    assert_eq!(state, expected);
    assert_eq!(state.merge_output(), Some((hash.as_str(), 11, true)));
    assert_eq!(json!(state), json!(queued));
    let changes: &[fn(&mut StateRow)] = &[
        |s| s.dirty.as_mut().unwrap().mutation_id = ID.into(),
        |s| s.local.as_mut().unwrap().path = Some("another.md".into()),
        |s| s.remote.as_mut().unwrap().revision += 1,
        |s| s.remote.as_mut().unwrap().path = Some("another.md".into()),
        |s| s.remote.as_mut().unwrap().hash = Some("00".repeat(32)),
        |s| s.base.path = Some("another.md".into()),
        |s| s.dirty.as_mut().unwrap().merge_output.as_mut().unwrap()["length"] = json!(12),
        |s| {
            s.dirty
                .as_mut()
                .unwrap()
                .merge_output
                .as_mut()
                .unwrap()
                .as_object_mut()
                .unwrap()
                .remove("differentPrefix");
        },
    ];
    for change in changes {
        let mut changed = state.clone();
        change(&mut changed);
        assert!(changed.merge_output().is_none());
    }
    let mut changed: StateInput = state.clone().into();
    changed.remote.as_mut().unwrap().revision += 1;
    assert!(!commit(PushWrite::observed(
        Some(queued),
        changed.clone(),
        false
    )));
    assert!(commit(PushWrite::observed(Some(state), changed, false)));
    assert!(
        !store
            .get(ENTRY)
            .unwrap()
            .extra
            .contains_key("v3MergeOutput")
    );
}

#[test]
fn a_displaced_create_can_skip_occupied_names_but_never_restore_a_missing_base() {
    let memory = Memory::default();
    block_on(run(
        &memory,
        Op::reconcile([local_create(MUTATION)], POLICY),
    ))
    .unwrap();
    let draft = memory.get(ENTRY).unwrap().state();
    let vault = MUTATION.parse().unwrap();
    let owner = ID.parse().unwrap();
    assert!(PushWrite::prepare_displacement(draft.clone(), vault, owner, 0).is_none());
    let (write, journal) = PushWrite::prepare_displacement(draft, vault, owner, 3).unwrap();
    assert!(block_on(run(&memory, Op::CommitPush(vec![write]))).unwrap());
    let reopened = Memory::default();
    memory.reopen_into(&reopened);
    let state = reopened.get(ENTRY).unwrap().state();
    assert_eq!(state, journal);
    assert_eq!(state.displacement(vault, owner), Some(3));
    let owners = block_on(query(
        &reopened,
        read::PendingOwners {
            path: "other.md",
            old_path: None,
            hash: None,
        },
    ))
    .unwrap();
    assert_eq!(owners.len(), 1);
    assert_eq!(
        owners[0].displacement_path,
        state.pending_displacement_path()
    );
    assert_eq!(
        state.pending_displacement_path(),
        Some(format!("new (conflict {MUTATION} 3).md"))
    );
    assert!(PushWrite::prepare_displacement(state.clone(), vault, owner, 5).is_none());
    assert!(PushWrite::prepare_displacement(state.clone(), owner, vault, 4).is_none());
    assert!(PushWrite::prepare_displacement(state, vault, owner, 4).is_some());
}

#[test]
fn a_displacement_reopens_only_for_its_vault_owner_and_queued_move() {
    let store = Memory::default();
    apply(&store, json!({"upsert":{"entry":block()}})).unwrap();
    let prior = store.get(ENTRY).unwrap().state();
    let mut next = json!(prior);
    next["dirty"] = pending_edit(&block());
    next["local"]["path"] = json!("mine.md");
    next["local"]["hash"] = next["dirty"]["hash"].clone();
    next["local"]["v3"] = next["dirty"]["v3"].clone();
    let (start, queued) = PushWrite::queued_edit(prior, serde_json::from_value(next).unwrap());
    let commit = |w| block_on(run(&store, Op::CommitPush(vec![w]))).unwrap();
    assert!(commit(start));
    let vault = MUTATION.parse().unwrap();
    let owner = ID.parse().unwrap();
    let (prepare, journal) =
        PushWrite::prepare_displacement(queued.clone(), vault, owner, 1).unwrap();
    assert!(commit(prepare));
    let reopened = Memory::default();
    store.reopen_into(&reopened);
    let state = reopened.get(ENTRY).unwrap().state();
    assert_eq!(state, journal);
    assert_eq!(state.displacement(vault, owner), Some(1));
    assert_eq!(state.displacement(owner, vault), None);
    assert_eq!(state.displacement(vault, ENTRY.parse().unwrap()), None);
    assert_eq!(json!(state), json!(queued));
    assert!(PushWrite::prepare_displacement(state.clone(), vault, owner, 0).is_none());
    let changes: &[fn(&mut StateRow)] = &[
        |s| s.dirty.as_mut().unwrap().mutation_id = ID.into(),
        |s| s.local.as_mut().unwrap().path = Some("changed.md".into()),
        |s| s.local.as_mut().unwrap().hash = Some("ff".repeat(32)),
        |s| s.remote.as_mut().unwrap().revision += 1,
        |s| s.dirty.as_mut().unwrap().displacement.as_mut().unwrap()["slot"] = json!(0),
    ];
    for change in changes {
        let mut wrong = state.clone();
        change(&mut wrong);
        assert_eq!(wrong.displacement(vault, owner), None);
    }
    let clear =
        |expected| PushWrite::observed(Some(expected), queued.clone().into(), false).queue_block();
    assert!(!commit(clear(queued.clone())));
    assert!(commit(clear(journal)));
    assert_eq!(store.get(ENTRY).unwrap().state(), queued);
}

#[test]
fn observed_move_survives_its_receipt_but_not_a_later_revision_with_the_same_bytes() {
    let memory = Memory::default();
    let vault = ID.parse().unwrap();
    let create = local_create(MUTATION);
    let local = create.local.unwrap();
    let observation = ObservedMove {
        entry: ENTRY.into(),
        source: local.path.clone().unwrap(),
        hash: local.hash.clone().unwrap(),
        target: Some(MoveDestination {
            path: "moved.md".into(),
            hash: "ef".repeat(32),
            occupant: None,
        }),
    };
    let next = StateInput {
        entry_id: ENTRY.into(),
        remote: None,
        base: Record::empty(ENTRY.into()).base(),
        local: Some(local.clone()),
        dirty: create.dirty.map(Into::into),
    };
    let (start, _) = PushWrite::upload(None, next, UploadPhase::Committing, vault);
    assert!(block_on(run(&memory, Op::CommitPush(vec![start]))).unwrap());
    let save = |vault| Op::ObservedMoves {
        vault,
        edit: MoveEdit::observe(None, Some(observation.clone())),
    };
    let other = MUTATION.parse().unwrap();
    assert!(!block_on(run(&memory, save(other))).unwrap());
    assert!(block_on(run(&memory, save(vault))).unwrap());
    let reopened = Memory::default();
    memory.reopen_into(&reopened);
    let load = |vault| block_on(query(&reopened, read::ObservedMoves(vault))).unwrap();
    assert!(load(other).active.is_empty());
    let prune = || Op::ObservedMoves {
        vault,
        edit: MoveEdit::Prune(vec![ENTRY.into()]),
    };
    let mut accepted = block();
    accepted["path"] = json!(local.path);
    accepted["hash"] = json!(local.hash);
    accepted["v3"] = json!(local.v3);
    accepted["revision"] = json!(1);
    apply(&reopened, json!({"upsert": {"entry": accepted}})).unwrap();
    assert!(block_on(run(&reopened, prune())).unwrap());
    assert_eq!(load(vault).active, [observation]);
    accepted["revision"] = json!(2);
    apply(&reopened, json!({"upsert": {"entry": accepted}})).unwrap();
    let history = load(vault);
    assert!(history.active.is_empty());
    assert_eq!(history.stale, [ENTRY]);
    assert!(block_on(run(&reopened, prune())).unwrap());
    assert_eq!(reopened.entries.borrow().len(), 1);
}

#[test]
fn a_delayed_watcher_cannot_replace_a_newer_move_or_infer_a_delete_from_a_missing_field() {
    let memory = Memory::default();
    apply(&memory, json!({"upsert":{"entry":block()}})).unwrap();
    let vault = ID.parse().unwrap();
    let observed = ObservedMove {
        entry: ENTRY.into(),
        source: "a.md".into(),
        hash: "ab".repeat(32),
        target: Some(MoveDestination {
            path: "b.md".into(),
            hash: "ab".repeat(32),
            occupant: None,
        }),
    };
    let save = |before, after| {
        block_on(run(
            &memory,
            Op::ObservedMoves {
                vault,
                edit: MoveEdit::observe(before, after),
            },
        ))
        .unwrap()
    };
    assert!(save(None, Some(observed.clone())));
    let mut gone = observed.clone();
    gone.target = None;
    assert!(save(Some(observed.clone()), Some(gone.clone())));
    assert!(!save(Some(observed.clone()), None));
    assert!(!save(None, Some(observed)));
    let load = || block_on(query(&memory, read::ObservedMoves(vault)));
    assert_eq!(load().unwrap().active, [gone]);
    let mut entries = memory.entries.borrow_mut();
    let row = entries.values_mut().find(|r| r.entry_id != ENTRY).unwrap();
    assert!(!row.has_pending() && row.entry().is_none());
    row.extra["v3ObservedMoves"][ENTRY]["observed"]
        .as_object_mut()
        .unwrap()
        .remove("target");
    drop(entries);
    assert!(load().is_err());
}

#[test]
fn chained_rotation_binds_the_verified_source_and_cannot_be_cleared_by_a_stale_write() {
    let store = Memory::default();
    let vault = ID.parse().unwrap();
    apply(&store, json!({"upsert":{"entry":block()}})).unwrap();
    let first = store.get(ENTRY).unwrap().state();
    let mut before = first.clone();
    before.remote.as_mut().unwrap().revision += 1;
    before.remote.as_mut().unwrap().path = Some("b.md".into());
    before.local.as_mut().unwrap().path = Some("b.md".into());
    let mut head = first.remote.clone().unwrap();
    head.revision += 2;
    assert!(PushWrite::prepare_chained_move(first.clone(), head.clone(), vault).is_none());
    let commit = |w| block_on(run(&store, Op::CommitPush(vec![w]))).unwrap();
    assert!(commit(PushWrite::observed(
        Some(first),
        before.clone().into(),
        false
    )));
    let (write, expected) = PushWrite::prepare_chained_move(before, head, vault).unwrap();
    assert!(commit(write));
    let reopened = Memory::default();
    store.reopen_into(&reopened);
    let record = reopened.get(ENTRY).unwrap();
    let state = record.state();
    assert_eq!(state, expected);
    assert!(record.has_chained_move() && state.resuming_move(vault));
    assert!(!state.resuming_move(MUTATION.parse().unwrap()));
    let changes: &[fn(&mut StateRow)] = &[
        |s| s.local.as_mut().unwrap().path = Some("another.md".into()),
        |s| s.local.as_mut().unwrap().hash = Some("00".repeat(32)),
        |s| s.remote.as_mut().unwrap().revision += 1,
        |s| s.base.revision -= 1,
        |s| s.chained_move = None,
    ];
    let mut next = state.clone();
    next.local.as_mut().unwrap().path = state.remote.as_ref().unwrap().path.clone();
    let commit = |w| block_on(run(&reopened, Op::CommitPush(vec![w]))).unwrap();
    for change in changes {
        let mut changed = state.clone();
        change(&mut changed);
        assert!(!changed.resuming_move(vault));
        assert!(!commit(PushWrite::observed(
            Some(changed),
            next.clone().into(),
            false
        )));
    }
    let host = json!({"expected":state, "next":next, "blob":false});
    assert!(!commit(serde_json::from_value(host).unwrap()));
    assert!(commit(PushWrite::observed(Some(state), next.into(), false)));
    assert!(!reopened.get(ENTRY).unwrap().has_chained_move());
}
