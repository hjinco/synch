use super::*;
use crate::local_fixture::{Log, Logged, Result, row};
use crate::test_support::run_immediate as run;
use crate::transfer::v2::push::{
    blocked::Reason,
    commit::Action,
    whole::{Staged, admission::UploadResult, prepare::Input},
};
use serde_json::{Value, json};
use std::cell::{Cell, RefCell};
use sync_content::blob::{LogicalBytes, WholeV2Sizes};

fn input(op: Operation) -> Input {
    serde_json::from_value(
        json!({"entryId":"a","mutationId":"m","baseRevision":2,"op":op,
        "path":"A.md","blobId":"blob-a","hash":"same","metadataHash":"same"}),
    )
    .unwrap()
}
fn mutation() -> Mutation {
    serde_json::from_value(json!({
        "entryId":"a","mutationId":"m","baseRevision":2,"op":"upsert",
        "createdAt":1,"encryptedMetadata":"sealed","blobId":"blob-a","hash":"same"
    }))
    .unwrap()
}

#[derive(Default)]
struct Vault {
    state: Coordinator,
    log: Log,
    current: RefCell<Vec<Mutation>>,
    local: Option<Row>,
    remote: Option<Row>,
    owner: Option<Row>,
    listings: Cell<usize>,
    hidden: Option<String>,
    writes: RefCell<Vec<Value>>,
    fail_copy: bool,
    invalidated: bool,
    on_lookup: Option<fn(&Vault, &str) -> Result<()>>,
    excluded_path: Cell<Option<&'static str>>,
}
impl Vault {
    fn pending() -> Self {
        Self {
            current: RefCell::new(vec![mutation()]),
            local: Some(row("a", "a.md", None)),
            ..Default::default()
        }
    }
    fn work(&self) -> Workspace<'_, Self, Self, Self, Self, Self> {
        Workspace {
            policy: self,
            writer: self,
            state: &self.state,
            owners: self,
            store: self,
            files: self,
        }
    }
    fn assert_locked(&self) {
        assert!(!self.state.watch().current(&resources("a", None)));
    }
}
impl FilePolicy<&'static str> for Vault {
    fn excludes_device(&self, _: &str) -> Result<bool> {
        Ok(false)
    }
    async fn excludes_alias(&self, path: &str) -> Result<bool> {
        Ok(self.excluded_path.get() == Some(path))
    }
    fn check_push(&self) -> Result<()> {
        if self.invalidated {
            Err("changed")
        } else {
            Ok(())
        }
    }
}
impl Logged for Vault {
    fn log(&self) -> &Log {
        &self.log
    }
}
impl coordinator::Store for Vault {
    type Error = &'static str;
    async fn owner(&self, _: &str) -> Result<Option<String>> {
        Ok(None)
    }
    async fn path(&self, _: &str) -> Result<Option<String>> {
        Ok(self.local.as_ref().and_then(|r| r.path.clone()))
    }
    fn stale(&self) -> Self::Error {
        "stale"
    }
    fn changed(&self, e: &Self::Error) -> bool {
        *e == "stale"
    }
}
impl Entries for Vault {
    type Error = &'static str;
    async fn dirty(&self, id: &str) -> Result<Option<Mutation>> {
        Ok(self
            .current
            .borrow()
            .iter()
            .find(|v| v.entry_id == id)
            .cloned())
    }
    async fn status(&self, _: Mutation, patch: Status) -> Result<()> {
        self.assert_locked();
        self.writes.borrow_mut().push(json!(patch));
        Ok(())
    }
    async fn local_at(&self, path: &str) -> Result<Option<Row>> {
        Ok(self
            .owner
            .clone()
            .filter(|row| row.path.as_deref() == Some(path)))
    }
    async fn locals(&self) -> Result<Vec<Row>> {
        self.listings.set(self.listings.get() + 1);
        Ok(self.owner.clone().into_iter().collect())
    }
    async fn local(&self, _: &str) -> Result<Option<Row>> {
        Ok(self.local.clone())
    }
    async fn remote(&self, _: &str) -> Result<Option<Row>> {
        Ok(self.remote.clone())
    }
    async fn entry(&self, _: &str) -> Result<Option<Row>> {
        Ok(None)
    }
    async fn clear_dirty(&self, id: &str) -> Result<()> {
        self.assert_locked();
        self.log.call(&format!("clear {id}"));
        Ok(())
    }
    async fn clear_local(&self, id: &str) -> Result<()> {
        self.assert_locked();
        self.log.call(&format!("local {id}"));
        Ok(())
    }
    async fn apply(&self, update: Update) -> Result<()> {
        self.assert_locked();
        self.log.save(&update);
        Ok(())
    }
    async fn replace(
        &self,
        _: &str,
        _: Mutation,
        patch: Replacement,
        local: Option<Row>,
    ) -> Result<()> {
        self.assert_locked();
        self.writes.borrow_mut().push(json!([patch, local]));
        Ok(())
    }
}
impl Files for Vault {
    type Error = &'static str;
    async fn hidden(&self, path: &str) -> Result<bool> {
        Ok(self.hidden.as_deref() == Some(path))
    }
    async fn same(&self, a: &str, b: &str) -> Result<bool> {
        Ok(a.eq_ignore_ascii_case(b))
    }
    async fn lookup(&self, path: &str) -> Result<Option<String>> {
        if let Some(check) = self.on_lookup {
            check(self, path)?;
        }
        Ok(self.owner.as_ref().map(|_| path.into()))
    }
    fn supports_aliases(&self) -> bool {
        true
    }
    async fn copy(&self, _: &str) -> Result<String> {
        self.assert_locked();
        self.log.call("copy");
        if self.fail_copy {
            Err("disk")
        } else {
            Ok("copy.md".into())
        }
    }
    fn conflict(&self, _: &str, _: Operation, _: &str, copy: Option<&str>) -> Result<()> {
        self.log.call(copy.unwrap_or("deleted"));
        Ok(())
    }
    fn rejected(&self, _: &ServerRejection) -> Self::Error {
        "rejected"
    }
}

#[test]
fn blocks_only_a_current_mutation() {
    let file = input(Operation::Upsert);
    let path = Vault::pending();
    let incompatible = Reason::IncompatiblePath;
    assert!(run(path.work().block(file.request(), incompatible)).unwrap());
    assert_eq!(
        path.writes.borrow()[0],
        json!({"status":"blocked","blockedReason":"incompatible_path"})
    );
    let stale = Vault::default();
    assert!(!run(stale.work().block(file.request(), incompatible)).unwrap());
    assert!(stale.writes.borrow().is_empty());
}

#[test]
fn remote_exclusion_clears_only_the_matching_local_edit() {
    let mut v = Vault {
        remote: Some(row("a", "hidden", Some(2))),
        hidden: Some("hidden".into()),
        ..Vault::pending()
    };
    let file = input(Operation::Upsert);
    assert!(matches!(
        run(v.work().open(&file, true)),
        Ok(Open::Deferred)
    ));
    v.current.get_mut()[0].base_revision += 1;
    assert!(matches!(run(v.work().open(&file, true)), Ok(Open::Retry)));
    assert_eq!(*v.log.calls.borrow(), ["clear m", "local a"]);
}

fn changed() -> UploadResult {
    UploadResult::Changed {
        hash: "edit".into(),
        sizes: WholeV2Sizes::for_upload(LogicalBytes(9.)),
    }
}
#[test]
fn replacement_uses_current_remote_or_queued_base_and_preserves_local_spelling() {
    for (remote, revision) in [(Some(row("a", "A.md", Some(4))), 4), (None, 2)] {
        let v = Vault {
            remote,
            ..Vault::pending()
        };
        let released = Cell::new(false);
        let result = run(v.work().stage(
            &input(Operation::Upsert),
            async { Ok(changed()) },
            |_| panic!("changed upload must not publish"),
            || released.set(true),
        ))
        .unwrap();
        assert!(released.get());
        assert!(matches!(result, Staged::Retry));
        let updates = v.log.updates.borrow();
        let u = &updates[0];
        assert_eq!(u["local"]["path"], "a.md");
        assert_eq!(u["local"]["localSize"], 9.0);
        assert_eq!(u["dirty"]["baseRevision"], revision);
        assert_eq!(u["dirty"]["baseBlobId"], "blob-a");
        assert_eq!(u["dirty"]["baseHash"], "same");
        assert_eq!(v.log.seals.borrow()[0][0], "A.md");
    }
}

#[test]
fn edit_during_upload_releases_memory_without_overwriting_the_newer_file() {
    let v = Vault::pending();
    let released = Cell::new(false);
    let upload = async {
        drop(v.state.acquire(&resources("a", None), &[]).await.unwrap());
        Ok(changed())
    };
    assert!(matches!(
        run(v.work().stage(
            &input(Operation::Upsert),
            upload,
            |_| panic!("stale upload must not publish"),
            || released.set(true)
        )),
        Ok(Staged::Retry)
    ));
    assert!(released.get() && v.log.updates.borrow().is_empty());
}

#[test]
fn failed_delete_lookup_can_retry_but_a_superseded_delete_cannot_dispatch() {
    let mut v = Vault::pending();
    let file = input(Operation::Delete);
    let verify = |v: &Vault| run(v.work().verify(&[&file])).map(|(reasons, _)| reasons);
    v.on_lookup = Some(|_, _| Err("disk"));
    assert_eq!(verify(&v), Err("disk"));
    v.on_lookup = None;
    assert_eq!(verify(&v).unwrap(), [None]);
    v.on_lookup = Some(|v, _| {
        v.current.borrow_mut().clear();
        Ok(())
    });
    assert_eq!(verify(&v).unwrap(), [Some(Deferral::Superseded)]);
}

#[test]
fn later_lookup_rechecks_selection_and_invalidates_earlier_delete_on_path_change() {
    let mut v = Vault::pending();
    let a = input(Operation::Delete);
    let mut b = input(Operation::Delete);
    b.path = "B.md".into();
    b.request.entry_id = "b".into();
    b.request.mutation_id = "delete-b".into();
    v.current.get_mut().push(Mutation {
        entry_id: b.request.entry_id.clone(),
        mutation_id: b.request.mutation_id.clone(),
        base_revision: b.request.mutation.base_revision,
        ..mutation()
    });
    v.on_lookup = Some(|v, path| {
        if path == "B.md" {
            v.excluded_path.set(Some("A.md"));
        }
        Ok(())
    });
    let (reasons, _) = run(v.work().verify(&[&a, &b])).unwrap();
    assert_eq!(reasons, [Some(Deferral::Excluded), None]);
    v.excluded_path.set(None);
    v.on_lookup = Some(|v, path| {
        if path == "B.md" {
            drop(run(v.state.acquire(&resources("a", Some("A.md")), &[])).unwrap());
        }
        Ok(())
    });
    assert_eq!(run(v.work().verify(&[&a, &b])).err(), Some("stale"));
}

#[test]
fn delete_aliases_are_loaded_only_on_an_exact_miss_and_only_for_one_batch() {
    let mut v = Vault {
        owner: Some(row("other", "a.md", None)),
        ..Vault::pending()
    };
    let file = input(Operation::Delete);
    assert_eq!(
        run(v.work().verify(&[&file, &file])).unwrap().0,
        [None, None]
    );
    assert_eq!(v.listings.get(), 1);
    v.owner = Some(row("other", "b.md", None));
    assert_eq!(
        run(v.work().verify(&[&file])).unwrap().0,
        [Some(Deferral::Restored)]
    );
    assert_eq!(v.listings.get(), 2);
    v.owner = Some(row("other", "A.md", None));
    assert_eq!(run(v.work().verify(&[&file])).unwrap().0, [None]);
    assert_eq!(v.listings.get(), 2);
}

#[test]
fn delete_verification_watches_the_other_owners_exact_spelling_until_send() {
    let v = Vault {
        owner: Some(row("other", "a.md", None)),
        ..Vault::pending()
    };
    let file = input(Operation::Delete);
    let (reasons, dispatch) = run(v.work().verify(&[&file])).unwrap();
    assert_eq!(reasons, [None]);
    assert!(dispatch.current());
    let _pending = v.state.request(resources("other", Some("a.md")), None);
    assert!(!dispatch.current());
}

#[test]
fn replacement_authenticates_new_ids_and_only_retargets_the_same_live_object() {
    for (owner, blob, deleted, same) in [
        ("a", "blob-a", false, true),
        ("a", "newer", false, false),
        ("a", "blob-a", true, false),
        ("other", "blob-a", false, false),
    ] {
        let mut v = Vault::pending();
        let local = v.local.as_mut().unwrap();
        local.entry_id = owner.into();
        local.blob_id = Some(blob.into());
        local.deleted = deleted;
        assert_eq!(
            run(v.work().repair(
                &input(Operation::Upsert),
                &ServerRejection::default(),
                Action::Replace
            )),
            Ok(false)
        );
        assert_eq!(
            v.log.seals.borrow()[0],
            json!(["A.md","same",{"entryId":"a","revision":3,"op":"upsert","blobId":"id-2"}])
        );
        let writes = v.writes.borrow();
        assert_eq!(
            writes[0][0],
            json!({"mutationId":"id-1","blobId":"id-2","encryptedMetadata":"sealed"})
        );
        assert_eq!(
            writes[0][1]["blobId"],
            if same { json!("id-2") } else { Value::Null }
        );
    }
}

#[test]
fn invalidated_work_cannot_block_replace_or_discard_an_edit() {
    let v = Vault {
        invalidated: true,
        ..Vault::pending()
    };
    let file = input(Operation::Upsert);
    assert_eq!(
        run(v.work().block(&file.request, Reason::IncompatiblePath)),
        Err("changed")
    );
    for action in [Action::Replace, Action::Copy] {
        assert_eq!(
            run(v.work().repair(&file, &ServerRejection::default(), action)),
            Err("changed")
        );
    }
    assert!(v.writes.borrow().is_empty());
    assert!(v.log.calls.borrow().is_empty());
}

#[test]
fn conflict_copy_must_succeed_before_clearing_the_edit_or_notifying() {
    let mut v = Vault {
        fail_copy: true,
        ..Vault::pending()
    };
    let file = input(Operation::Upsert);
    assert_eq!(
        run(v
            .work()
            .repair(&file, &ServerRejection::default(), Action::Copy)),
        Err("disk")
    );
    v.fail_copy = false;
    assert_eq!(
        run(v
            .work()
            .repair(&file, &ServerRejection::default(), Action::Copy)),
        Ok(true)
    );
    v.current.get_mut().clear();
    assert_eq!(
        run(v
            .work()
            .repair(&file, &ServerRejection::default(), Action::Copy)),
        Err("rejected")
    );
    assert_eq!(
        *v.log.calls.borrow(),
        ["copy", "copy", "clear m", "copy.md"]
    );
}

#[test]
fn changed_content_is_requeued_with_its_actual_size() {
    use crate::transfer::v2::push::whole::{
        payload::{
            self,
            fixture::{fake, sha},
        },
        uploads::Uploads,
    };
    for body in [b"other".as_slice(), b"longer replacement"] {
        let v = Vault::pending();
        let file = input(Operation::Upsert);
        let host = fake(body);
        let request = payload::Request {
            path: file.path(),
            identity: file.request().mutation.identity().unwrap(),
            metadata: "sealed",
            source: payload::SourceInfo {
                bytes: Some(LogicalBytes(5.)),
                mtime: None,
            },
        };
        let upload = run(payload::Upload::reserve(&host, request, ())).unwrap();
        let uploads = Uploads::default();
        let stage = async {
            uploads
                .stage(&upload, "vault", "blob-a", false, true)
                .await
                .map_err(|_| "upload failed")
        };
        assert!(matches!(
            run(v.work().stage(
                &file,
                stage,
                |_| panic!("changed upload must not publish"),
                || upload.release()
            )),
            Ok(Staged::Retry)
        ));
        assert_eq!(host.attempts.get(), 0);
        let updates = v.log.updates.borrow();
        assert_eq!(updates.len(), 1);
        let local = &updates[0]["local"];
        let dirty = &updates[0]["dirty"];
        assert_eq!(local["hash"], sha(body));
        assert_eq!(local["localSize"], body.len() as f64);
        assert!(local["localMtime"].is_null());
        assert_eq!(dirty["hash"], sha(body));
        assert!(dirty.get("blockedReason").is_none());
        assert_eq!(v.log.seals.borrow()[0][1], sha(body));
    }
}

#[test]
fn a_path_writer_after_delete_verification_invalidates_dispatch_even_if_it_already_finished() {
    let v = Vault::pending();
    let file = input(Operation::Delete);
    let (reasons, dispatch) = run(v.work().verify(&[&file])).unwrap();
    assert_eq!(reasons, [None]);
    assert!(dispatch.current());
    let keys = Resources {
        entries: vec![],
        paths: vec![file.path],
    };
    drop(run(v.state.acquire(&keys, &[])).unwrap());
    let result: Result<()> =
        run(dispatch.send(&v, async || panic!("stale delete reached the server")));
    assert_eq!(result, Err("stale"));
}

#[test]
fn failed_replacement_seal_leaves_the_pending_edit_and_local_reference_alone() {
    let v = Vault::pending();
    v.log.fail.set(true);
    assert_eq!(
        run(v.work().repair(
            &input(Operation::Upsert),
            &ServerRejection::default(),
            Action::Replace
        )),
        Err("locked")
    );
    assert!(v.writes.borrow().is_empty());
    assert!(v.log.seals.borrow().is_empty());
}
