use std::{
    cell::RefCell,
    collections::BTreeMap,
    future::Future,
    pin::pin,
    task::{Context, Poll, Waker},
};

use serde_json::{Value, json};

use super::*;

/// A store that enforces unique path keys the way IndexedDB does.
#[derive(Default)]
pub(crate) struct Memory {
    entries: RefCell<BTreeMap<String, Record>>,
    /// Cached blob hashes that operations requiring a base blob check.
    pub(crate) blobs: BTreeMap<String, Option<String>>,
    progress: RefCell<Progress>,
}

impl From<Invalid> for String {
    fn from(Invalid(message): Invalid) -> Self {
        message
    }
}

impl Memory {
    fn find(entries: &BTreeMap<String, Record>, lookup: &Lookup) -> Vec<Record> {
        let matches = |record: &&Record| match lookup {
            Lookup::Id(id) => &record.entry_id == id,
            Lookup::LocalPath(path) => record.local_path_key.as_ref() == Some(path),
            Lookup::RemotePath(path) => record.remote_path_key.as_ref() == Some(path),
            Lookup::MutationId(id) => record.pending_mutation_id.as_ref() == Some(id),
            Lookup::Pending { exclude, .. } => {
                record.pending_status == Some(Status::Pending)
                    && !exclude.contains(&record.entry_id)
            }
            Lookup::Blocked(reason) => {
                record.pending_status == Some(Status::Blocked)
                    && record.pending_blocked_reason.as_ref() == Some(reason)
            }
            Lookup::All => true,
        };
        let mut found: Vec<Record> = entries.values().filter(matches).cloned().collect();
        if let Lookup::Pending { limit, .. } = lookup {
            found.sort_by(|a, b| {
                a.pending_created_at
                    .partial_cmp(&b.pending_created_at)
                    .unwrap()
                    .then_with(|| a.entry_id.cmp(&b.entry_id))
            });
            found.truncate(limit.map_or(usize::MAX, |n| n as usize));
        }
        found
    }

    fn get(&self, id: &str) -> Option<Record> {
        self.entries.borrow().get(id).cloned()
    }
}

impl Tables for Memory {
    type Error = String;
    async fn read(&self, lookups: &[Lookup]) -> Result<Vec<Vec<Record>>, String> {
        let entries = self.entries.borrow();
        Ok(lookups
            .iter()
            .map(|lookup| Self::find(&entries, lookup))
            .collect())
    }
    async fn transact(&self, plan: Plan) -> Result<bool, String> {
        let reads = plan.reads();
        let mut entries = self.entries.borrow().clone();
        let rows = reads
            .entries
            .iter()
            .map(|lookup| Self::find(&entries, lookup))
            .collect();
        let blobs = reads
            .blobs
            .iter()
            .map(|id| self.blobs.get(id).cloned().flatten())
            .collect();
        let Some(writes) = plan.decide(rows, blobs)? else {
            return Ok(false);
        };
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
        self.progress.borrow_mut().add(writes.progress);
        Ok(true)
    }
}

fn block_on<F: Future>(future: F) -> F::Output {
    match pin!(future).poll(&mut Context::from_waker(Waker::noop())) {
        Poll::Ready(value) => value,
        Poll::Pending => panic!("memory store completes synchronously"),
    }
}

fn apply(store: &Memory, op: Value) -> Result<bool, String> {
    block_on(run(store, serde_json::from_value(op).unwrap()))
}

fn ask(store: &Memory, query: Value) -> Value {
    block_on(super::query::<_, Value>(
        store,
        serde_json::from_value(query).unwrap(),
    ))
    .unwrap()
}

fn local(id: &str, path: &str) -> Value {
    json!({"entryId": id, "path": path, "blobId": "b", "hash": "h", "deleted": false,
        "updatedAt": 2, "localMtime": 3.5, "localSize": 4})
}

fn remote(id: &str, path: &str, revision: u64) -> Value {
    json!({"entryId": id, "path": path, "revision": revision, "blobId": "rb", "hash": "rh",
        "deleted": false, "updatedAt": 1})
}

fn mutation(id: &str) -> Value {
    json!({"mutationId": "m-".to_owned() + id, "entryId": id, "op": "upsert", "baseRevision": 1,
        "baseBlobId": "base", "baseHash": "base-hash", "blobId": "next", "hash": "next-hash",
        "encryptedMetadata": "sealed", "createdAt": 5})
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
    assert!(!row.dirty && row.pending_mutation_id.is_none() && row.pending_base_revision.is_none());
    // The base stays where the cleared mutation left it.
    assert_eq!(row.base_revision, 1);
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
    assert!(store.get("a").unwrap().dirty);
    apply(
        &store,
        json!({"reconcile": [{"entryId": "a", "dirty": null}]}),
    )
    .unwrap();
    assert!(!store.get("a").unwrap().dirty);
}

#[test]
fn blocked_mutations_default_their_reason_and_unblock_by_reason() {
    let store = Memory::default();
    let mut blocked = mutation("a");
    blocked["status"] = json!("blocked");
    blocked["blockedEncryptedSizeBytes"] = json!(9);
    apply(&store, json!({"markDirty": {"mutation": blocked}})).unwrap();
    let row = store.get("a").unwrap();
    assert_eq!(
        row.pending_blocked_reason.as_deref(),
        Some("file_too_large")
    );
    assert_eq!(row.pending_blocked_encrypted_size_bytes, Some(9));
    let listed = ask(&store, json!({"blocked": "file_too_large"}));
    assert_eq!(listed[0]["status"], "blocked");
    assert_eq!(listed[0]["blockedMaxFileSizeBytes"], Value::Null);
    assert!(apply(&store, json!({"unblock": "incompatible_path"})).unwrap());
    assert_eq!(
        store.get("a").unwrap().pending_status,
        Some(Status::Blocked)
    );
    apply(&store, json!({"unblock": "file_too_large"})).unwrap();
    let pending = ask(&store, json!({"dirty": "a"}));
    assert!(pending.get("status").is_none() && pending.get("blockedReason").is_none());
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
    store.blobs.insert("base".into(), Some("other".into()));
    assert!(apply(&store, batch.clone()).is_err());
    store.blobs.insert("base".into(), Some("base-hash".into()));
    apply(&store, batch).unwrap();
    assert_eq!(store.entries.borrow().len(), 2);
    let dirty = json!({"markDirty": {"mutation": mutation("c"), "requireBaseBlob": true}});
    store.blobs.clear();
    assert!(apply(&store, dirty).is_err());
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
    assert_eq!(ask(&store, json!({"localAt": "x.md"}))["entryId"], "b");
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
    assert!(row.local_known && row.dirty);
    let plan = Plan::new(serde_json::from_value(json!({"ensure": "a"})).unwrap());
    let writes = plan.decide(vec![vec![row]], vec![]).unwrap().unwrap();
    assert_eq!(writes, Writes::default());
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
    assert!(!store.get("b").unwrap().dirty);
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
        .decide(vec![vec![store.get("a").unwrap()]], vec![])
        .unwrap()
        .unwrap();
    assert_eq!(writes.blobs, [0]);
    assert!(apply(&store, commit(&current)).unwrap());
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
    assert!(!row.dirty);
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
