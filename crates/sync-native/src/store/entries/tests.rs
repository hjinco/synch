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
        "dirty": true, "pendingMutationId": "edit-1", "pendingOp": "upsert",
        "pendingStatus": "blocked", "pendingBlockedReason": "file_too_large",
        "pendingBlockedEncryptedSizeBytes": 140, "pendingBlockedMaxFileSizeBytes": 128,
        "pendingBaseRevision": 4, "pendingBaseBlobId": "old-blob", "pendingBaseHash": "old-hash",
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
    for record in [blocked, deletion, incomplete] {
        put(&db, std::slice::from_ref(&record)).unwrap();
        let stored = lookups(&db, &[Lookup::All]).unwrap().pop().unwrap();
        assert_eq!(stored, [empty.clone(), record.clone()]);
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
            Lookup::Pending {
                limit: Some(1),
                exclude: vec!["c".into()],
            },
            Lookup::Blocked("file_too_large".into()),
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
