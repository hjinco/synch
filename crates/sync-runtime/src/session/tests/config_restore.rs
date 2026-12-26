use super::*;
use crate::{
    execution::coordinator::{Resources, Store},
    test_support::Memory,
};
use serde_json::json;
use std::collections::HashMap;
use sync_content::blob::Verified;
use sync_vault_store::{
    self as store, EntryRow,
    fixture::{apply, ask},
    read,
};

#[derive(Default)]
struct Vault {
    gate: crate::local::events::EventGate,
    state: Coordinator,
    disabled: Cell<bool>,
    tables: Memory,
    files: RefCell<HashMap<String, String>>,
    cached: RefCell<Vec<String>>,
    downloads: Cell<usize>,
    writes: Cell<usize>,
    during_download: Cell<Option<fn(&Vault)>>,
    no_capacity: Cell<bool>,
    fail_write: Cell<bool>,
    reject_commit: Cell<bool>,
    create_collision: Cell<bool>,
}

impl Store for Vault {
    type Error = &'static str;
    async fn owner(&self, path: &str) -> Result<Option<String>> {
        Ok(store::entry_id_for_path(&self.tables, path.into())
            .await
            .unwrap())
    }
    async fn path(&self, _: &str) -> Result<Option<String>> {
        Ok(None)
    }
    fn stale(&self) -> Self::Error {
        "stale"
    }
    fn changed(&self, error: &&'static str) -> bool {
        *error == "stale"
    }
}

impl config::Vault for Vault {
    type Owners = Self;
    type Bytes = String;
    fn owners(&self) -> &Self {
        self
    }
    fn rules(&self) -> Result<Rc<PathRules>> {
        Ok(Rc::new(rules(!self.disabled.get())))
    }
    async fn query<Q: read::Read>(&self, q: Q) -> Result<Q::Output> {
        Ok(store::query(&self.tables, q).await.unwrap())
    }
    async fn reserve_config(&self) -> Result<sync_resources::memory::Hold> {
        if self.no_capacity.get() {
            return Err("capacity");
        }
        Ok(Default::default())
    }
    async fn download(&self, row: &EntryRow, blob: &str) -> Result<Verified<String>> {
        assert_eq!(row.blob_id.as_deref(), Some(blob));
        self.downloads.set(self.downloads.get() + 1);
        if let Some(change) = self.during_download.take() {
            change(self)
        }
        Ok(Verified {
            bytes: "remote".into(),
            hash: "new".into(),
            ciphertext: Some("encrypted".into()),
        })
    }
    fn event_gate(&self) -> Result<&crate::local::events::EventGate> {
        Ok(&self.gate)
    }
    async fn remove(&self, path: &str) -> Result<()> {
        self.files.borrow_mut().remove(path);
        Ok(())
    }
    async fn create(&self, path: &str, bytes: &String) -> Result<bool> {
        assert!(self.gate.contains(path));
        if self.create_collision.get() {
            self.files
                .borrow_mut()
                .insert(path.into(), "concurrent".into());
        }
        if self.files.borrow().contains_key(path) {
            return Ok(false);
        }
        self.write(path, bytes).await?;
        Ok(true)
    }
    async fn write(&self, path: &str, bytes: &String) -> Result<()> {
        assert!(self.gate.contains(path));
        self.files.borrow_mut().insert(path.into(), bytes.clone());
        Ok(())
    }
    type Tables = Self;
    fn tables(&self) -> &Self {
        self
    }
    fn now(&self) -> f64 {
        123.
    }
    fn invalid(message: &'static str) -> &'static str {
        message
    }
}
impl store::RemoteWrites for Vault {
    type Error = &'static str;
    type Bytes = String;
    async fn commit_remote(
        &self,
        op: store::Op,
        blobs: store::RemoteBlobs<String>,
    ) -> Result<bool> {
        let ciphertext = blobs.first().and_then(Option::as_ref);
        let store::Op::Upsert {
            entry: ref row,
            local_path: None,
            with_blob,
        } = op
        else {
            panic!("expected config upsert")
        };
        assert_eq!(with_blob, ciphertext.is_some());
        assert!(self.gate.contains(row.path.as_deref().unwrap()));
        assert_eq!(ciphertext.is_none(), row.deleted);
        assert_eq!(row.blob_id.is_none(), row.deleted);
        assert_eq!((row.local_mtime, row.local_size), (None, None));
        self.writes.set(self.writes.get() + 1);
        if self.fail_write.get() {
            return Err("stale");
        }
        if self.reject_commit.take() {
            return Ok(false);
        }
        self.tables
            .transact_remote(store::Plan::new(op), &blobs, |selected| {
                for blob in selected {
                    assert_eq!(blob.cached_at, 123.);
                    assert_eq!(
                        (&*blob.blob_id, &*blob.hash, &*blob.entry_id),
                        ("new-blob", "new", "a")
                    );
                    self.cached.borrow_mut().push(blob.bytes.clone());
                }
            })
            .map_err(|_| "commit failed")
    }
}
impl Vault {
    fn setup(present: bool) -> Self {
        let v = Self::default();
        if present {
            v.files.borrow_mut().insert(PATH.into(), "old".into());
        }
        apply(&v.tables,json!({"upsert":{"entry":{
            "entryId":"a","path":PATH,"revision":1,"deleted":!present,
            "hash":present.then_some("old"),"blobId":present.then_some("old-blob"),"updatedAt":1,
            "localMtime":null,"localSize":null
        }}})).unwrap();
        apply(
            &v.tables,
            json!({"applyRemote":{
                "entryId":"a","path":PATH,"revision":2,"deleted":false,
                "hash":"new","blobId":"new-blob","updatedAt":2
            }}),
        )
        .unwrap();
        v
    }
    fn queue_edit(&self) {
        self.files.borrow_mut().insert(PATH.into(), "local".into());
        apply(&self.tables,json!({"reconcile":[{
            "entryId":"a",
            "local":{"entryId":"a","path":PATH,"blobId":"draft","hash":"local","deleted":false,"updatedAt":3},
            "dirty":{"entryId":"a","mutationId":"edit","op":"upsert","baseRevision":1,"blobId":"draft","hash":"local","encryptedMetadata":"sealed","createdAt":3}
        }]})).unwrap();
    }
    fn apply(&self, automatic: bool) -> Result<usize> {
        config::apply(
            &self.state,
            self,
            automatic.then(|| vec!["a".into()]),
            || Ok(()),
        )
        .now_or_never()
        .unwrap()
    }
}

#[test]
fn config_retry_after_reopen_preserves_local_edits_and_does_not_acknowledge_on_failure() {
    let first = Vault::setup(true);
    first.no_capacity.set(true);
    assert_eq!(first.apply(false), Err("capacity"));
    assert_eq!(first.downloads.get(), 0);
    assert_eq!(first.files.borrow()[PATH], "old");
    let next = Vault::default();
    first.tables.reopen_into(&next.tables);
    next.files.replace(first.files.take());
    next.during_download.set(Some(Vault::queue_edit));
    assert_eq!(next.apply(false), Ok(0));
    assert_eq!(next.files.borrow()[PATH], "local");
    assert!(next.cached.borrow().is_empty());
}

#[test]
fn automatic_only_fills_missing_files_while_manual_updates_stale_settings() {
    for present in [false, true] {
        let v = Vault::setup(present);
        assert_eq!(v.apply(true), Ok(usize::from(!present)));
        if present {
            assert_eq!(v.files.borrow()[PATH], "old");
        }
        assert_eq!(v.apply(false), Ok(usize::from(present)));
        assert_eq!(v.apply(false), Ok(0));
        assert_eq!(v.files.borrow()[PATH], "remote");
        assert_eq!(*v.cached.borrow(), ["encrypted"]);
        let row = ask(&v.tables, json!({"entry":"a"}));
        assert_eq!(row["revision"], 2);
        assert_eq!(row["blobId"], "new-blob");
        assert_eq!(row["hash"], "new");
        assert_eq!(v.downloads.get(), 1);
    }
}

#[test]
fn legacy_config_restore_leaves_v3_tombstones_and_local_revisions_alone() {
    let id = "00000000-0000-4000-8000-000000000001";
    for side in ["applyRemote", "applyLocal"] {
        let v = Vault::default();
        v.files.borrow_mut().insert(PATH.into(), "local".into());
        apply(
            &v.tables,
            json!({"applyRemote": {
                "entryId": id, "path": PATH, "revision": 1, "deleted": false,
                "hash": "new", "blobId": "new-blob", "updatedAt": 1
            }}),
        )
        .unwrap();
        apply(&v.tables, json!({(side): {
            "entryId": id, "path": PATH, "revision": 2, "deleted": true,
            "hash": null, "blobId": null, "updatedAt": 2,
            "v3": {"metadataKeyVersion": 1, "contentRef": null, "contentKeyVersion": null, "length": null}
        }})).unwrap();
        assert_eq!(v.apply(false), Ok(0));
        assert_eq!(v.files.borrow()[PATH], "local");
        assert_eq!(v.downloads.get(), 0);
        assert_eq!(v.writes.get(), 0);
    }
}

#[test]
fn legacy_config_restore_skips_an_entry_with_only_a_v3_base() {
    let id = "00000000-0000-4000-8000-000000000001";
    let v = Vault::default();
    v.files.borrow_mut().insert(PATH.into(), "local".into());
    apply(
        &v.tables,
        json!({"applyRemote":{
            "entryId":id,"path":PATH,"revision":2,"deleted":true,"updatedAt":2
        }}),
    )
    .unwrap();
    let mut snapshot = v.tables.get(id).unwrap();
    snapshot.base_revision = 1;
    snapshot.base_v3 = Some(
        serde_json::from_value(json!({
            "metadataKeyVersion":1,"contentRef":null,"contentKeyVersion":null,"length":null
        }))
        .unwrap(),
    );
    let op = store::Op::Restore(vec![(id.into(), Some(snapshot.clone()))]);
    v.tables
        .transact_remote::<()>(store::Plan::new(op), &[], |_| {})
        .unwrap();
    assert_eq!(v.apply(false), Ok(0));
    assert_eq!(v.files.borrow()[PATH], "local");
    assert_eq!(v.tables.get(id), Some(snapshot));
    assert_eq!(v.writes.get(), 0);
}

#[test]
fn legacy_config_restore_cannot_delete_or_overwrite_a_different_local_owner() {
    for deleted in [true, false] {
        let v = Vault::default();
        v.files.borrow_mut().insert(PATH.into(), "local".into());
        apply(&v.tables, json!({"applyRemote":{
            "entryId":"a","path":PATH,"revision":2,"deleted":deleted,
            "hash":(!deleted).then_some("new"),"blobId":(!deleted).then_some("new-blob"),"updatedAt":2
        }})).unwrap();
        apply(
            &v.tables,
            json!({"applyLocal":{
                "entryId":"b","path":PATH,"deleted":false,"hash":"local","updatedAt":3
            }}),
        )
        .unwrap();
        let previous = v.tables.get("b");
        assert_eq!(v.apply(false), Ok(0));
        assert_eq!(v.files.borrow()[PATH], "local");
        assert_eq!(v.tables.get("b"), previous);
        assert_eq!(v.writes.get(), 0);
    }
}

#[test]
fn manual_restore_skips_reserved_theme_files_and_removes_deleted_snippets() {
    let v = Vault::default();
    let reserved = ".obsidian/themes/example/.git/config";
    let snippet = ".obsidian/snippets/old.css";
    for (id, path) in [("reserved", reserved), ("a", snippet)] {
        v.files.borrow_mut().insert(path.into(), "original".into());
        apply(&v.tables,json!({"applyRemote":{
            "entryId":id,"path":path,"revision":2,"deleted":true,"blobId":null,"hash":null,"updatedAt":2
        }})).unwrap();
    }
    assert_eq!(v.apply(true), Ok(0));
    assert_eq!(v.apply(false), Ok(1));
    assert_eq!(v.files.borrow()[reserved], "original");
    assert!(!v.files.borrow().contains_key(snippet));
    assert!(v.cached.borrow().is_empty());
}

#[test]
fn pending_settings_keep_their_bytes_and_mutation() {
    let v = Vault::setup(true);
    v.queue_edit();
    let before = ask(&v.tables, json!({"state":"a"}));
    assert_eq!(v.apply(false), Ok(0));
    assert_eq!(v.files.borrow()[PATH], "local");
    assert_eq!(ask(&v.tables, json!({"state":"a"})), before);
    assert_eq!(v.downloads.get(), 0);
}

#[test]
fn a_file_created_during_restore_keeps_its_entry_and_merge_base() {
    let v = Vault::setup(false);
    v.create_collision.set(true);
    assert_eq!(v.apply(true), Ok(0));
    assert_eq!(v.files.borrow()[PATH], "concurrent");
    assert!(v.cached.borrow().is_empty());
    assert_eq!(v.writes.get(), 0);
}

#[test]
fn a_store_change_during_download_prevents_config_writes() {
    let v = Vault::setup(false);
    let result = config::apply(&v.state, &v, None, || {
        if v.downloads.get() == 0 {
            Ok(())
        } else {
            Err("store changed")
        }
    })
    .now_or_never()
    .unwrap();
    assert_eq!(result, Err("store changed"));
    assert_eq!(v.downloads.get(), 1);
    assert!(v.files.borrow().is_empty());
    assert_eq!(v.writes.get(), 0);
    assert!(!v.gate.contains(PATH));
}

#[test]
fn rechecks_rules_after_download() {
    let v = Vault::setup(false);
    v.during_download.set(Some(|v| v.disabled.set(true)));
    assert_eq!(v.apply(false), Ok(0));
    assert_eq!(v.downloads.get(), 1);
    assert_eq!(v.writes.get(), 0);
    assert!(v.files.borrow().is_empty());
    assert!(v.cached.borrow().is_empty());
}

#[test]
fn concurrent_edit_invalidates_download_and_retry_observes_dirty_entry() {
    let v = Vault::setup(false);
    v.during_download.set(Some(|v| {
        let keys = Resources {
            entries: vec!["a".into()],
            paths: vec![PATH.into()],
        };
        let _guard = v.state.acquire(&keys, &[]).now_or_never().unwrap().unwrap();
        v.queue_edit();
    }));
    assert_eq!(v.apply(true), Ok(0));
    assert_eq!(v.downloads.get(), 1);
    assert_eq!(v.writes.get(), 0);
    assert_eq!(v.files.borrow()[PATH], "local");
    assert_eq!(ask(&v.tables, json!({"dirty":"a"}))["mutationId"], "edit");
}

#[test]
fn never_replays_a_partial_install() {
    let v = Vault::setup(false);
    v.fail_write.set(true);
    assert_eq!(v.apply(false), Err("stale"));
    assert!(v.gate.is_empty());
    assert_eq!(v.writes.get(), 1);
}

#[test]
fn rejected_config_transaction_keeps_the_previous_local_hash_until_retry() {
    let v = Vault::setup(true);
    v.reject_commit.set(true);
    assert_eq!(v.apply(false), Err("Could not save restored vault config"));
    assert!(v.gate.is_empty());
    assert!(v.cached.borrow().is_empty());
    assert_eq!(ask(&v.tables, json!({"local":"a"}))["hash"], "old");
    assert_eq!(v.apply(false), Ok(1));
    assert_eq!(*v.cached.borrow(), ["encrypted"]);
    assert_eq!(ask(&v.tables, json!({"local":"a"}))["hash"], "new");
}
