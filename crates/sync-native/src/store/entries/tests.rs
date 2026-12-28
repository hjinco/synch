use super::*;
use serde_json::{Value, json};

fn database() -> Connection {
    let db = Connection::open_in_memory().unwrap();
    db.execute_batch(crate::store::SCHEMA).unwrap();
    db
}

fn edited_file() -> Record {
    serde_json::from_value(json!({
        "entryId": "file",
        "localKnown": true, "localPath": "new.md", "localPathKey": "new.md",
        "localHash": "new-hash", "localBlobId": "new-blob", "localDeleted": false,
        "localUpdatedAt": 14.5, "localMtime": 11.25, "localSize": 77,
        "remoteKnown": true, "remotePath": "remote.md", "remotePathKey": "remote.md",
        "remoteRevision": 5, "remoteHash": "remote-hash", "remoteBlobId": "remote-blob",
        "remoteDeleted": false, "remoteUpdatedAt": 13.75,
        "basePath": "old.md", "baseRevision": 4, "baseHash": "old-hash",
        "baseBlobId": "old-blob", "baseDeleted": false,
        "pendingMutationId": "edit-1", "pendingOp": "upsert",
        "pendingStatus": "blocked", "pendingBlockedReason": "incompatible_path",
        "pendingBlobId": "new-blob", "pendingHash": "new-hash",
        "pendingEncryptedMetadata": "ciphertext", "pendingCreatedAt": 15.5,
        "extension": {"nested": [1, 2]}
    }))
    .unwrap()
}

fn scan_value(entry: Entry) -> Value {
    json!({"id": entry.entry_id, "local": entry.local, "remote": entry.remote, "dirty": entry.dirty})
}

#[test]
fn columns_round_trip_and_scan_matches_the_runtime_query() {
    let db = database();
    let empty = Record::empty("empty".into());
    put(&db, std::slice::from_ref(&empty)).unwrap();
    let blocked = edited_file();
    let deletion = Record {
        pending_op: Some(Operation::Delete),
        pending_status: Some(Status::Pending),
        local_deleted: true,
        local_path_key: None,
        ..blocked.clone()
    };
    let incomplete = Record {
        pending_mutation_id: Some(String::new()),
        extra: Default::default(),
        ..deletion.clone()
    };
    for record in [blocked, deletion] {
        put(&db, std::slice::from_ref(&record)).unwrap();
        let stored = lookups(&db, &[Lookup::All]).unwrap().pop().unwrap();
        assert_eq!(stored, [empty.clone(), record]);
        let expected: Vec<_> = stored
            .iter()
            .map(|r| {
                let wire = serde_json::to_value(r.reconcile_state()).unwrap();
                scan_value(serde_json::from_value(wire).unwrap())
            })
            .collect();
        let actual: Vec<_> = scan(&db).unwrap().into_iter().map(scan_value).collect();
        assert_eq!(actual, expected);
    }
    assert!(put(&db, &[incomplete]).is_err());
}

#[test]
fn native_edits_use_only_the_entry_base() {
    let db = database();
    let count: u32 = db.query_row(
        "SELECT count(*) FROM pragma_table_info('entries') WHERE name GLOB 'pending_base_*' OR name IN ('pending_uses_base','dirty')",
        [], |row| row.get(0),
    ).unwrap();
    assert_eq!(count, 0);
}

#[test]
fn conflicting_path_does_not_replace_its_owner() {
    let db = database();
    let owner = edited_file();
    put(&db, std::slice::from_ref(&owner)).unwrap();
    let mut other = owner.clone();
    other.entry_id = "other".into();
    assert!(put(&db, &[other]).is_err());
    let stored = lookups(&db, &[Lookup::LocalPath("new.md".into())]).unwrap();
    assert_eq!(stored, [vec![owner]]);
}

#[test]
fn scan_does_not_decode_unselected_columns() {
    let db = database();
    put(&db, &[edited_file()]).unwrap();
    db.execute("UPDATE entries SET extra='malformed extension JSON'", [])
        .unwrap();
    assert_eq!(scan(&db).unwrap().len(), 1);
    assert!(lookups(&db, &[Lookup::All]).is_err());
}

#[test]
fn watcher_lookup_keeps_deletes_displacements_and_matching_edits_in_queue_order() {
    let db = database();
    db.execute_batch(WATCH_INDEXES).unwrap();
    let draft = Record {
        pending_status: Some(Status::Pending),
        pending_blocked_reason: None,
        local_path_key: None,
        remote_path_key: None,
        ..edited_file()
    };
    for id in ["deleted", "copy", "same", "other", "blocked"] {
        let mut row = draft.clone();
        row.entry_id = id.into();
        match id {
            "deleted" => {
                row.pending_op = Some(Operation::Delete);
                row.pending_hash = None;
            }
            "copy" => {
                row.extra
                    .insert("v3Displacement".into(), json!({"slot": 0}));
                row.pending_created_at = Some(1.);
            }
            "other" => row.pending_hash = Some("other".into()),
            "blocked" => row.pending_status = Some(Status::Blocked),
            _ => {}
        }
        put(&db, &[row]).unwrap();
    }
    let owners = |hash: Option<&str>| {
        let lookup = Lookup::Pending {
            event: Some(sync_vault_store::PendingEvent {
                path: "new.md".into(),
                old_path: Some("old.md".into()),
                hash: hash.map(str::to_owned),
            }),
            limit: None,
            exclude: vec![],
        };
        lookups(&db, &[lookup])
            .unwrap()
            .into_iter()
            .flatten()
            .map(|r| r.entry_id)
            .collect::<Vec<_>>()
    };
    assert_eq!(owners(None), ["copy", "deleted"]);
    assert_eq!(owners(Some("new-hash")), ["copy", "deleted", "same"]);
    assert_eq!(owners(Some("other")), ["copy", "deleted", "other"]);
    db.execute(
        "UPDATE entries SET extra=NULL, pending_hash='moved' WHERE id='copy'",
        [],
    )
    .unwrap();
    db.execute(
        "UPDATE entries SET pending_status='blocked' WHERE id='deleted'",
        [],
    )
    .unwrap();
    assert!(owners(None).is_empty());
    assert_eq!(owners(Some("moved")), ["copy"]);
}

#[test]
fn opening_an_existing_replica_indexes_watcher_queries_without_scanning_uploads_or_deletes() {
    use crate::app_data::AppData;
    use rusqlite::StatementStatus;

    let data = tempfile::tempdir().unwrap();
    let vault = tempfile::tempdir().unwrap();
    let (replica, store) = AppData::at(data.path())
        .unwrap()
        .connect(vault.path(), "server", "vault")
        .unwrap();
    let db = store.db();
    db.execute_batch(
        "DROP INDEX pending_fallback; DROP INDEX pending_delete_path; DROP INDEX pending_content;",
    )
    .unwrap();
    let mut draft = Record {
        pending_status: Some(Status::Pending),
        pending_blocked_reason: None,
        local_path_key: None,
        remote_path_key: None,
        ..edited_file()
    };
    for i in 0..256 {
        draft.entry_id = format!("file-{i}");
        draft.pending_hash = Some(format!("hash-{i}"));
        put(db, std::slice::from_ref(&draft)).unwrap();
    }
    draft.pending_op = Some(Operation::Delete);
    draft.pending_hash = None;
    draft.pending_v3 = Some(
        serde_json::from_value(json!({
            "metadataKeyVersion":9, "contentRef":null, "length":null, "contentKeyVersion":null
        }))
        .unwrap(),
    );
    for i in 0..256 {
        draft.entry_id = format!("delete-{i}");
        draft.base_path = Some(format!("{i}.md"));
        put(db, std::slice::from_ref(&draft)).unwrap();
    }
    drop(store);

    // Count SQLite VM instructions instead of relying on a wall-clock limit.
    let cost = |db: &Connection| {
        let mut query = db.prepare(PENDING_OWNERS).unwrap();
        let result = query
            .query_map(["hash-42", "41.md", "43.md"], read_record)
            .unwrap()
            .collect::<rusqlite::Result<Vec<_>>>()
            .unwrap();
        assert_eq!(
            result
                .iter()
                .map(|row| row.entry_id.as_str())
                .collect::<Vec<_>>(),
            ["delete-41", "delete-43", "file-42"]
        );
        query.get_status(StatementStatus::VmStep)
    };
    let before = cost(replica.inspect().unwrap().db());
    let after = cost(replica.open("server", "vault").unwrap().db());
    assert!(
        after * 10 < before,
        "lookup took {after} steps, formerly {before}"
    );
    assert_eq!(cost(replica.inspect().unwrap().db()), after);
}

#[test]
fn malformed_extensions_do_not_prevent_opening_or_hide_pending_owners() {
    let db = database();
    put(&db, &[edited_file()]).unwrap();
    db.execute(
        "UPDATE entries SET pending_status='pending', extra='invalid'",
        [],
    )
    .unwrap();
    db.execute_batch(WATCH_INDEXES).unwrap();
    let lookup = Lookup::Pending {
        limit: None,
        exclude: vec![],
        event: Some(sync_vault_store::PendingEvent {
            path: "new.md".into(),
            old_path: None,
            hash: None,
        }),
    };
    assert!(lookups(&db, &[lookup]).is_err());
}

#[test]
fn pending_queue_filters_exclusions_before_applying_the_limit() {
    let db = database();
    let blocked = edited_file();
    let mut pending = blocked.clone();
    pending.pending_status = Some(Status::Pending);
    pending.local_path_key = None;
    pending.remote_path_key = None;
    for (id, time) in [("c", 1.5), ("b", 2.0), ("a", 2.0)] {
        pending.entry_id = id.into();
        pending.pending_mutation_id = Some(format!("edit-{id}"));
        pending.pending_created_at = Some(time);
        put(&db, std::slice::from_ref(&pending)).unwrap();
    }
    put(&db, std::slice::from_ref(&blocked)).unwrap();
    let results = lookups(
        &db,
        &[
            Lookup::pending(Some(1), vec!["c".into()]),
            Lookup::Blocked("incompatible_path".into()),
            Lookup::MutationId("edit-b".into()),
        ],
    )
    .unwrap();
    let ids: Vec<Vec<_>> = results
        .iter()
        .map(|rows| rows.iter().map(|r| r.entry_id.as_str()).collect())
        .collect();
    assert_eq!(ids, [vec!["a"], vec!["file"], vec!["b"]]);
}

#[test]
fn scan_detects_a_v3_base_without_a_remote_or_pending_edit() {
    let db = database();
    let record: Record = serde_json::from_value(json!({
        "entryId": "00000000-0000-4000-8000-00000000000b",
        "localKnown": true, "localPath": "a.md", "localPathKey": "a.md",
        "localDeleted": false, "localBlobId": "old", "localHash": "legacy",
        "basePath": "a.md", "baseRevision": 2, "baseDeleted": false, "baseHash": "ab".repeat(32),
        "baseV3": {
            "contentRef": {"rootKind": "block", "rootId": "00000000-0000-4000-8000-000000000002"},
            "metadataKeyVersion": 9, "contentKeyVersion": 7, "length": 6
        }
    }))
    .unwrap();
    record.validate_v3().unwrap();
    put(&db, &[record, edited_file()]).unwrap();
    let entries = scan(&db).unwrap();
    assert!(entries[0].base_is_v3);
    assert!(!entries[1].base_is_v3);
}

#[test]
fn v3_references_survive_lookups_scans_and_overwrites() {
    let db = database();
    let mut value = serde_json::to_value(edited_file()).unwrap();
    let id = "00000000-0000-4000-8000-00000000000b";
    value["entryId"] = json!(id);
    value["pendingMutationId"] = json!("00000000-0000-4000-8000-000000000004");
    let vectors: Value = serde_json::from_str(include_str!(
        "../../../../../packages/sync-runtime/tests/fixtures/v3.json"
    ))
    .unwrap();
    value["pendingEncryptedMetadata"] = vectors["expected"]["revision"].clone();
    for (prefix, kind, n, length) in [
        ("remote", "manifest", 1, 2000000),
        ("base", "whole", 2, 5),
        ("local", "block", 2, 6),
        ("pending", "block", 2, 6),
    ] {
        value[format!("{prefix}BlobId")] = Value::Null;
        value[format!("{prefix}Hash")] = json!("ab".repeat(32));
        value[format!("{prefix}V3")] = json!({
            "contentRef":{"rootKind":kind,"rootId":format!("00000000-0000-4000-8000-{n:012x}")},
            "metadataKeyVersion":9,"contentKeyVersion":7,"length":length,
        });
    }
    let record: Record = serde_json::from_value(value).unwrap();
    record.validate_v3().unwrap();
    put(&db, std::slice::from_ref(&record)).unwrap();
    let found = lookups(&db, &[Lookup::Id(id.into())]).unwrap();
    assert_eq!(found[0], std::slice::from_ref(&record));
    let installs = |after: &str| {
        lookups(
            &db,
            &[Lookup::Installing {
                after: after.into(),
                limit: 1,
            }],
        )
        .unwrap()
        .pop()
        .unwrap()
    };
    assert_eq!(installs(""), std::slice::from_ref(&record));
    assert!(installs(id).is_empty());
    let mut scanned = scan(&db).unwrap();
    let entry = scanned.pop().unwrap();
    assert_eq!(entry.local.unwrap().v3, record.local_v3);
    assert_eq!(entry.remote.unwrap().v3, record.remote_v3);
    let dirty = entry.dirty.unwrap();
    assert_eq!(dirty.v3, record.pending_v3);
    assert_eq!(dirty.base_revision, record.base_revision);
    assert_eq!(found[0][0].pending().unwrap().base_v3, record.base_v3);
    let legacy = Record {
        entry_id: id.into(),
        ..edited_file()
    };
    put(&db, std::slice::from_ref(&legacy)).unwrap();
    assert!(installs("").is_empty());
    assert_eq!(lookups(&db, &[Lookup::All]).unwrap()[0], [legacy]);
    for invalid in [
        "null",
        r#"[9,{"rootKind":"block","rootId":"00000000-0000-4000-8000-000000000002"},7,6]"#,
    ] {
        db.execute("UPDATE entries SET local_v3=?", [invalid])
            .unwrap();
        assert!(lookups(&db, &[Lookup::All]).is_err());
        assert!(scan(&db).is_err());
    }
}

#[test]
fn reopening_and_inspecting_preserve_pending_work_and_recovery_data() {
    use crate::{app_data::AppData, store::Store};
    let data = tempfile::tempdir().unwrap();
    let vault = tempfile::tempdir().unwrap();
    let (replica, store) = AppData::at(data.path())
        .unwrap()
        .connect(vault.path(), "server", "vault")
        .unwrap();
    let db = store.db();
    let record = edited_file();
    put(db, std::slice::from_ref(&record)).unwrap();
    db.execute_batch(
        "UPDATE metadata SET cursor=17,completed=2,total=3;
        INSERT INTO blobs VALUES ('old-blob','old-hash',x'0102','file',0);
        INSERT INTO journal VALUES ('file','intent',x'03',x'04');",
    )
    .unwrap();
    drop(store);

    let verify = |store: &Store| {
        let db = store.db();
        assert_eq!(store.identity().unwrap().2, 17);
        let scanned = scan(db).unwrap().pop().unwrap();
        assert_eq!(scan_value(scanned)["dirty"]["baseRevision"], 4);
        let (counts, dirty) = store.progress().unwrap();
        assert_eq!(
            (counts.completed_entries, counts.total_entries, dirty),
            (2, 3, true)
        );
        assert_eq!(
            lookups(db, &[Lookup::All]).unwrap()[0],
            std::slice::from_ref(&record)
        );
        assert!(
            db.query_row(
                "SELECT bytes=x'0102' FROM blobs WHERE id='old-blob'",
                [],
                |r| r.get::<_, bool>(0)
            )
            .unwrap()
        );
        assert!(db.query_row("SELECT intent='intent' AND source=x'03' AND target=x'04' FROM journal WHERE id='file'", [], |r|r.get::<_,bool>(0)).unwrap());
    };
    verify(&replica.inspect().unwrap());
    assert!(replica.open("server", "other").is_err());
    verify(&replica.open("server", "vault").unwrap());
    verify(&replica.inspect().unwrap());
}

#[tokio::test]
async fn upload_parts_survive_reopen_and_compare_the_pending_owner_and_cursor() {
    use crate::app_data::AppData;
    use sync_vault_store::Tables;

    let data = tempfile::tempdir().unwrap();
    let vault = tempfile::tempdir().unwrap();
    let (replica, store) = AppData::at(data.path())
        .unwrap()
        .connect(vault.path(), "server", "vault")
        .unwrap();
    put(store.db(), &[edited_file()]).unwrap();
    assert!(
        !store
            .write_upload_part("file", "wrong", "cursor", None, "initial")
            .await
            .unwrap()
    );
    assert!(
        store
            .write_upload_part("file", "edit-1", "cursor", None, "initial")
            .await
            .unwrap()
    );
    assert!(
        !store
            .write_upload_part("file", "edit-1", "cursor", None, "stale")
            .await
            .unwrap()
    );
    drop(store);
    let store = replica.open("server", "vault").unwrap();
    assert_eq!(
        store
            .upload_part("file", "edit-1", "cursor")
            .await
            .unwrap()
            .as_deref(),
        Some("initial")
    );
    assert!(
        store
            .write_upload_part("file", "edit-1", "cursor", Some("initial"), "sent")
            .await
            .unwrap()
    );
    assert!(
        !store
            .write_upload_part("file", "edit-1", "cursor", Some("initial"), "other")
            .await
            .unwrap()
    );
    assert_eq!(
        store
            .upload_part("file", "edit-1", "cursor")
            .await
            .unwrap()
            .as_deref(),
        Some("sent")
    );
}
