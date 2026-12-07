use std::{
    cell::RefCell,
    collections::BTreeMap,
    future::Future,
    pin::pin,
    task::{Context, Poll, Waker},
};

use serde_json::json;

use super::*;

/// A store that enforces the unique path keys the way IndexedDB does.
#[derive(Default)]
struct Memory {
    entries: RefCell<BTreeMap<String, Record>>,
    blobs: BTreeMap<String, Option<String>>,
}

impl From<Invalid> for String {
    fn from(Invalid(message): Invalid) -> Self {
        message
    }
}

impl Transact for Memory {
    type Error = String;
    async fn transact(
        &self,
        reads: &Reads,
        decide: impl FnOnce(Vec<Option<Record>>, Vec<Option<String>>) -> Result<Writes, Invalid>,
    ) -> Result<(), String> {
        let mut entries = self.entries.borrow().clone();
        let rows = reads
            .entries
            .iter()
            .map(|id| entries.get(id).cloned())
            .collect();
        let blobs = reads
            .blobs
            .iter()
            .map(|id| self.blobs.get(id).cloned().flatten())
            .collect();
        let writes = decide(rows, blobs)?;
        for id in &writes.remove {
            entries.remove(id);
        }
        for row in writes.put {
            for (key, other) in &entries {
                let taken = |mine: &Option<String>, theirs: &Option<String>| {
                    mine.is_some() && mine == theirs
                };
                if key != &row.entry_id
                    && (taken(&row.local_path_key, &other.local_path_key)
                        || taken(&row.remote_path_key, &other.remote_path_key))
                {
                    return Err(format!("ConstraintError: {}", row.entry_id));
                }
            }
            entries.insert(row.entry_id.clone(), row);
        }
        *self.entries.borrow_mut() = entries;
        Ok(())
    }
}

fn block_on<F: Future>(future: F) -> F::Output {
    match pin!(future).poll(&mut Context::from_waker(Waker::noop())) {
        Poll::Ready(value) => value,
        Poll::Pending => panic!("memory store completes synchronously"),
    }
}

fn updates(value: serde_json::Value) -> Vec<Reconcile> {
    serde_json::from_value(value).unwrap()
}

fn local(id: &str, path: &str) -> serde_json::Value {
    json!({"entryId": id, "path": path, "blobId": "b", "hash": "h", "deleted": false,
        "updatedAt": 2, "localMtime": 3.5, "localSize": 4})
}

fn mutation(id: &str) -> serde_json::Value {
    json!({"mutationId": "m-".to_owned() + id, "entryId": id, "op": "upsert", "baseRevision": 1,
        "baseBlobId": "base", "baseHash": "base-hash", "blobId": "next", "hash": "next-hash",
        "encryptedMetadata": "sealed", "createdAt": 5})
}

fn apply(store: &Memory, value: serde_json::Value) -> Result<(), String> {
    block_on(apply_reconcile(store, updates(value)))
}

#[test]
fn records_keep_the_stored_layout_and_unknown_fields() {
    let stored = json!({
        "entryId": "a", "remoteKnown": true, "remotePath": "a.md", "remoteRevision": 3,
        "remoteBlobId": "b", "remoteHash": "h", "remoteDeleted": false, "remoteUpdatedAt": 1.25,
        "basePath": "a.md", "baseRevision": 3, "baseBlobId": "b", "baseHash": "h", "baseDeleted": false,
        "localKnown": false, "localPath": null, "localBlobId": null, "localHash": null,
        "localDeleted": true, "localUpdatedAt": 0, "localMtime": null, "localSize": null,
        "dirty": false, "pendingMutationId": null, "pendingOp": null, "pendingStatus": null,
        "pendingBlockedReason": null, "pendingBlockedEncryptedSizeBytes": null,
        "pendingBlockedMaxFileSizeBytes": null, "pendingBaseRevision": null, "pendingBaseBlobId": null,
        "pendingBaseHash": null, "pendingBlobId": null, "pendingHash": null,
        "pendingEncryptedMetadata": null, "pendingCreatedAt": null, "remotePathKey": "a.md",
        "legacy": [1]
    });
    let record: Record = serde_json::from_value(stored.clone()).unwrap();
    assert_eq!(record.extra["legacy"], json!([1]));
    let mut written = serde_json::to_value(&record).unwrap();
    // Integral floats serialize with a fraction, which JSON.parse reads as the same number.
    assert_eq!(written["localUpdatedAt"], json!(0.0));
    written["localUpdatedAt"] = json!(0);
    assert_eq!(written, stored);
}

#[test]
fn applies_local_state_and_pending_mutations() {
    let store = Memory::default();
    store.entries.borrow_mut().insert(
        "a".into(),
        Record {
            remote_known: true,
            remote_path: Some("a.md".into()),
            remote_deleted: false,
            ..Record::empty("a".into())
        }
        .normalized(),
    );
    apply(
        &store,
        json!([{"entryId": "a", "local": local("a", "a.md"), "dirty": mutation("a")}]),
    )
    .unwrap();
    let row = store.entries.borrow()["a"].clone();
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

    apply(&store, json!([{"entryId": "a", "clearDirty": true}])).unwrap();
    let row = store.entries.borrow()["a"].clone();
    assert!(!row.dirty && row.pending_mutation_id.is_none() && row.pending_base_revision.is_none());
    // The base stays where the cleared mutation left it.
    assert_eq!(row.base_revision, 1);
}

#[test]
fn distinguishes_an_absent_mutation_from_null() {
    let store = Memory::default();
    apply(&store, json!([{"entryId": "a", "dirty": mutation("a")}])).unwrap();
    apply(
        &store,
        json!([{"entryId": "a", "local": local("a", "a.md")}]),
    )
    .unwrap();
    assert!(store.entries.borrow()["a"].dirty);
    apply(&store, json!([{"entryId": "a", "dirty": null}])).unwrap();
    assert!(!store.entries.borrow()["a"].dirty);
}

#[test]
fn defaults_the_blocked_reason() {
    let store = Memory::default();
    let mut blocked = mutation("a");
    blocked["status"] = json!("blocked");
    blocked["blockedEncryptedSizeBytes"] = json!(9);
    apply(&store, json!([{"entryId": "a", "dirty": blocked}])).unwrap();
    let row = store.entries.borrow()["a"].clone();
    assert_eq!(
        row.pending_blocked_reason.as_deref(),
        Some("file_too_large")
    );
    assert_eq!(row.pending_blocked_encrypted_size_bytes, Some(9.0));
    assert_eq!(row.pending_blocked_max_file_size_bytes, None);
}

#[test]
fn rejects_the_whole_batch_without_its_required_base() {
    let mut store = Memory::default();
    let batch = json!([
        {"entryId": "a", "local": local("a", "a.md")},
        {"entryId": "b", "dirty": mutation("b"), "requireBaseBlob": true},
    ]);
    assert_eq!(
        apply(&store, batch.clone()),
        Err("Dirty entry b requires cached base blob base.".into())
    );
    assert!(store.entries.borrow().is_empty());
    store.blobs.insert("base".into(), Some("other".into()));
    assert!(apply(&store, batch.clone()).is_err());
    store.blobs.insert("base".into(), Some("base-hash".into()));
    apply(&store, batch).unwrap();
    assert_eq!(store.entries.borrow().len(), 2);
}

#[test]
fn ignores_the_base_check_when_not_required() {
    let store = Memory::default();
    let plan = ReconcilePlan::new(updates(json!([
        {"entryId": "a", "dirty": mutation("a")},
        {"entryId": "b", "dirty": mutation("b"), "requireBaseBlob": true, "deleteEntry": true},
    ])));
    assert!(plan.reads().blobs.is_empty());
    block_on(store.transact(&plan.reads(), |e, b| plan.decide(e, b))).unwrap();
}

#[test]
fn swaps_unique_paths_within_one_batch() {
    let store = Memory::default();
    apply(
        &store,
        json!([
            {"entryId": "a", "local": local("a", "x.md")},
            {"entryId": "b", "local": local("b", "y.md")},
        ]),
    )
    .unwrap();
    let plan = ReconcilePlan::new(updates(json!([
        {"entryId": "a", "local": local("a", "y.md")},
        {"entryId": "b", "local": local("b", "x.md")},
    ])));
    let rows = plan
        .reads()
        .entries
        .iter()
        .map(|id| store.entries.borrow().get(id).cloned())
        .collect();
    let writes = plan.decide(rows, vec![]).unwrap();
    assert_eq!(writes.remove, ["a", "b"]);
    block_on(store.transact(&plan.reads(), |e, b| plan.decide(e, b))).unwrap();
    let entries = store.entries.borrow();
    assert_eq!(entries["a"].local_path_key.as_deref(), Some("y.md"));
    assert_eq!(entries["b"].local_path_key.as_deref(), Some("x.md"));
}

#[test]
fn later_changes_see_earlier_ones_and_deletes_are_removed() {
    let store = Memory::default();
    apply(
        &store,
        json!([
            {"entryId": "a", "local": local("a", "a.md")},
            {"entryId": "a", "dirty": mutation("a")},
            {"entryId": "gone", "local": local("gone", "gone.md")},
        ]),
    )
    .unwrap();
    let row = store.entries.borrow()["a"].clone();
    assert!(row.local_known && row.dirty);
    let plan = ReconcilePlan::new(updates(json!([{"entryId": "gone", "deleteEntry": true}])));
    let rows = vec![store.entries.borrow().get("gone").cloned()];
    assert_eq!(
        plan.decide(rows, vec![]).unwrap(),
        Writes {
            remove: vec!["gone".into()],
            put: vec![]
        }
    );
    // Deleting an entry that does not exist writes nothing.
    assert_eq!(plan.decide(vec![None], vec![]).unwrap(), Writes::default());
}

#[test]
fn rejects_rows_that_do_not_match_the_reads() {
    let plan = ReconcilePlan::new(updates(json!([{"entryId": "a", "clearDirty": true}])));
    assert!(plan.decide(vec![], vec![]).is_err());
}
