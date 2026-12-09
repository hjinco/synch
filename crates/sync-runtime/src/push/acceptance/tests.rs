use super::*;
use futures_util::FutureExt;
use serde_json::{Value, from_value, json};
use std::cell::{Cell, RefCell};

fn ack() -> Acknowledgement {
    from_value(
        json!({"entryId":"note","mutationId":"sent","op":"upsert","hash":"h",
        "path":"a.md","acceptedRevision":4,"acceptedAt":12,"remoteBlobId":"b","localHash":"h"}),
    )
    .unwrap()
}

fn snapshot() -> Value {
    json!({"entryId":"note","remote":{"revision":3},
        "local":{"path":"a.md","hash":"h","localMtime":7.125,"localSize":42},
        "dirty":{"entryId":"note","mutationId":"sent","baseRevision":3,"op":"upsert",
            "blobId":"b","encryptedMetadata":"original"}})
}

#[derive(Default)]
struct Store {
    reads: Cell<usize>,
    snapshots: Vec<Value>,
    writes: RefCell<Vec<Write>>,
    conflicts: usize,
}

impl coordinator::Store for Store {
    type Error = &'static str;
    async fn owner(&self, _: &str) -> Result<Option<String>, Self::Error> {
        Ok(None)
    }
    async fn path(&self, _: &str) -> Result<Option<String>, Self::Error> {
        Ok(None)
    }
    fn stale(&self) -> Self::Error {
        "stale"
    }
    fn changed(&self, error: &Self::Error) -> bool {
        *error == "stale"
    }
}

impl AcceptanceStore for Store {
    type Error = &'static str;
    type Evidence = usize;

    async fn read(&self, ids: &[&str]) -> Result<Snapshots<usize>, Self::Error> {
        assert_eq!(ids, ["note"]);
        let attempt = self.reads.get();
        self.reads.set(attempt + 1);
        let row = &self.snapshots[attempt.min(self.snapshots.len() - 1)];
        Ok(Snapshots {
            expected: attempt,
            rows: vec![from_value(row.clone()).unwrap()],
        })
    }

    async fn commit(&self, expected: usize, writes: Vec<Write>) -> Result<bool, Self::Error> {
        assert_eq!(expected, self.writes.borrow().len());
        assert_eq!(writes.len(), 1);
        self.writes.borrow_mut().extend(writes);
        Ok(expected >= self.conflicts)
    }
}

struct Crypto;
impl MetadataCrypto for Crypto {
    type Error = &'static str;
    async fn rebind(
        &self,
        ciphertext: &str,
        from: &MetadataContext,
        to: &MetadataContext,
    ) -> Result<String, Self::Error> {
        assert_eq!(from.entry_id, "note");
        assert_eq!(from.op, Operation::Upsert);
        assert_eq!(from.revision, 4);
        assert_eq!(to.revision, 5);
        assert_eq!(to.entry_id, from.entry_id);
        assert_eq!(to.blob_id, from.blob_id);
        assert_eq!(to.op, from.op);
        match (ciphertext, from.blob_id.as_deref()) {
            ("edited", Some("new")) | ("moved", Some("b")) => (),
            _ => return Err("authentication failed"),
        }
        Ok("rebound".into())
    }
}

fn apply(store: &Store, item: Acknowledgement) -> Result<(), ApplyError<&'static str>> {
    apply_accepted(&Coordinator::default(), store, store, &Crypto, &[item])
        .now_or_never()
        .expect("fake dependencies resolve immediately")
}

#[test]
fn retries_from_fresh_evidence_and_rebinds_the_newer_edit() {
    let mut edit = snapshot();
    edit["local"]["hash"] = json!("new");
    edit["dirty"]["mutationId"] = json!("later");
    edit["dirty"]["blobId"] = json!("new");
    edit["dirty"]["encryptedMetadata"] = json!("edited");
    let store = Store {
        snapshots: vec![snapshot(), edit],
        conflicts: 1,
        ..Store::default()
    };
    apply(&store, ack()).unwrap();
    let writes = store.writes.borrow();
    let [Write::Update(first), Write::Update(second)] = writes.as_slice() else {
        panic!("expected two attempts")
    };
    let local = first.local.as_ref().unwrap();
    assert_eq!(
        (local.local_mtime, local.local_size),
        (Some(7.125), Some(42))
    );
    assert!(first.dirty.is_none());
    assert!(second.local.is_none());
    let dirty = second.dirty.as_ref().unwrap();
    assert_eq!(dirty.base_revision, 4);
    assert_eq!(dirty.base_blob_id.as_deref(), Some("b"));
    assert_eq!(dirty.encrypted_metadata, "rebound");
}

#[test]
fn a_newer_pull_wins_and_delete_clears_only_the_acknowledged_base() {
    let mut newer = snapshot();
    newer["remote"]["revision"] = json!(5);
    let store = Store {
        snapshots: vec![newer, snapshot()],
        conflicts: 1,
        ..Store::default()
    };
    let mut item = ack();
    item.op = Operation::Delete;
    apply(&store, item).unwrap();
    let writes = store.writes.borrow();
    let [Write::Keep, Write::Update(delete)] = writes.as_slice() else {
        panic!("expected keep then delete")
    };
    assert!(delete.base.deleted && delete.base.blob_id.is_none() && delete.base.hash.is_none());
    assert!(delete.local.is_none() && delete.dirty.is_none());
}

#[test]
fn three_snapshot_conflicts_exhaust_the_budget() {
    let store = Store {
        snapshots: vec![Value::Null],
        conflicts: 3,
        ..Store::default()
    };
    assert!(matches!(
        apply(&store, ack()),
        Err(ApplyError::SnapshotConflict)
    ));
    assert_eq!(store.reads.get(), 3);
    assert_eq!(store.writes.borrow().len(), 3);
}

#[test]
fn invalid_identity_and_crypto_failure_never_write_or_retry() {
    let mut edit = snapshot();
    edit["dirty"]["mutationId"] = json!("later");
    edit["dirty"]["blobId"] = json!("new");
    let mut wrong = edit.clone();
    wrong["entryId"] = json!("other");
    let store = Store {
        snapshots: vec![wrong, edit],
        ..Store::default()
    };
    assert!(matches!(apply(&store, ack()), Err(ApplyError::Invalid(_))));
    assert!(matches!(
        apply(&store, ack()),
        Err(ApplyError::Dependency("authentication failed"))
    ));
    assert_eq!(store.reads.get(), 2);
    assert!(store.writes.borrow().is_empty());
}

#[test]
fn a_move_during_commit_keeps_the_local_path_and_reuses_the_acknowledged_blob() {
    use crate::push::prepare::{Action, inspect};

    for (original, path, retain_ciphertext) in
        [("a.md", "moved.md", true), ("a.mp4", "moved.mp4", false)]
    {
        let mut moved = snapshot();
        moved["local"]["path"] = json!(path);
        moved["dirty"]["mutationId"] = json!("rename");
        moved["dirty"]["encryptedMetadata"] = json!("moved");
        let store = Store {
            snapshots: vec![moved.clone()],
            ..Default::default()
        };
        apply(
            &store,
            Acknowledgement {
                path: original.into(),
                ..ack()
            },
        )
        .unwrap();
        let writes = store.writes.borrow();
        let Write::Update(update) = &writes[0] else {
            panic!("expected rebase")
        };
        assert!(update.local.is_none());
        let base = update.dirty.as_ref().unwrap();
        assert_eq!(base.encrypted_metadata, "rebound");
        moved["remote"] = json!(update.remote);
        let pending = &mut moved["dirty"];
        pending["baseRevision"] = json!(base.base_revision);
        pending["baseBlobId"] = json!(base.base_blob_id);
        pending["baseHash"] = json!(base.base_hash);
        pending["encryptedMetadata"] = json!(base.encrypted_metadata);
        pending["hash"] = json!("h");
        let mut input = pending.clone();
        input["path"] = json!(path);
        input["metadataHash"] = json!("h");
        let rename = from_value(input).unwrap();
        assert_eq!(
            inspect(&rename).unwrap(),
            Action::Upload {
                reuse_base: true,
                retain_ciphertext
            }
        );
        let accepted = Acknowledgement::new(&rename, 5, 13);
        let store = Store {
            snapshots: vec![moved],
            ..Default::default()
        };
        apply(&store, accepted).unwrap();
        let writes = store.writes.borrow();
        let Write::Update(update) = &writes[0] else {
            panic!("expected rename")
        };
        assert_eq!(update.remote.base.path, path);
        assert_eq!(update.remote.base.blob_id.as_deref(), Some("b"));
        assert_eq!(update.local.as_ref().unwrap().path, path);
        assert!(update.dirty.is_none());
    }
}
