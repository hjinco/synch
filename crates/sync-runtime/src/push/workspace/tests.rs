use super::*;
use crate::local_fixture::{Log, Logged, Result, row};
use futures_util::FutureExt;
use serde_json::{Value, json};
use std::cell::{Cell, RefCell};

fn run<T>(f: impl Future<Output = T>) -> T {
    f.now_or_never().expect("unexpected lock wait")
}
fn input(op: Operation) -> Input {
    serde_json::from_value(
        json!({"entryId":"a","mutationId":"m","baseRevision":2,"op":op,
        "path":"A.md","blobId":"blob-a","hash":"same","metadataHash":"same"}),
    )
    .unwrap()
}
fn version(size: Option<u64>) -> Version {
    Version {
        entry_id: "a".into(),
        mutation_id: "m".into(),
        base_revision: 2,
        blocked_reason: Some(Reason::FileTooLarge),
        blocked_encrypted_size_bytes: size,
    }
}

#[derive(Default)]
struct Vault {
    state: Coordinator,
    log: Log,
    current: Option<Version>,
    local: Option<Row>,
    remote: Option<Row>,
    owner: Option<Row>,
    hidden: Option<String>,
    writes: RefCell<Vec<Value>>,
    fail_copy: bool,
}
impl Vault {
    fn pending() -> Self {
        Self {
            current: Some(version(Some(50))),
            local: Some(row("a", "a.md", None)),
            ..Default::default()
        }
    }
    fn work(&self, limit: u64) -> Workspace<'_, Self, Self, Self, Self> {
        Workspace {
            writer: self,
            state: &self.state,
            owners: self,
            store: self,
            files: self,
            limit,
        }
    }
    fn assert_locked(&self) {
        assert!(!self.state.watch().current(&resources("a", None)));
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
impl Storage for Vault {
    type Error = &'static str;
    type Original = ();
    async fn dirty(&self, _: &str) -> Result<Option<(Version, ())>> {
        Ok(self.current.clone().map(|v| (v, ())))
    }
    async fn status(&self, _: (), patch: Status) -> Result<()> {
        self.assert_locked();
        self.writes.borrow_mut().push(json!(patch));
        Ok(())
    }
}
impl Entries for Vault {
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
    async fn replace(&self, _: &str, _: (), patch: Replacement, local: Option<Row>) -> Result<()> {
        self.assert_locked();
        self.writes.borrow_mut().push(json!([patch, local]));
        Ok(())
    }
}
impl Files for Vault {
    type Error = &'static str;
    fn device(&self, _: &str) -> Result<bool> {
        Ok(false)
    }
    async fn excluded(&self, _: &str) -> Result<bool> {
        Ok(false)
    }
    async fn hidden(&self, path: &str) -> Result<bool> {
        Ok(self.hidden.as_deref() == Some(path))
    }
    async fn same(&self, a: &str, b: &str) -> Result<bool> {
        Ok(a.eq_ignore_ascii_case(b))
    }
    async fn lookup(&self, _: &str) -> Result<Presence> {
        Ok(Presence {
            present: self.owner.is_some(),
            owner: self.owner.clone(),
        })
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
    fn rejected(&self, _: usize) -> Self::Error {
        "rejected"
    }
}

#[test]
fn unblock_rechecks_version_reason_and_size_under_lock() {
    for (size, limit, expected) in [
        (Some(50), 50, 1),
        (Some(51), 50, 0),
        (None, 50, 0),
        (None, 0, 1),
    ] {
        let v = Vault {
            current: Some(version(size)),
            ..Vault::default()
        };
        assert_eq!(
            run(unblock(&v.state, &v, &v, vec![version(size)], limit)),
            Ok(expected)
        );
        if expected == 1 {
            assert_eq!(
                v.writes.borrow()[0],
                json!({"status":"pending","blockedReason":null,"blockedEncryptedSizeBytes":null,"blockedMaxFileSizeBytes":null})
            );
        }
    }
    for current in [
        version(Some(150)),
        Version {
            base_revision: 3,
            ..version(Some(50))
        },
        Version {
            mutation_id: "new".into(),
            ..version(Some(50))
        },
        Version {
            blocked_reason: Some(Reason::IncompatiblePath),
            ..version(Some(50))
        },
    ] {
        let v = Vault {
            current: Some(current),
            ..Vault::default()
        };
        assert_eq!(
            run(unblock(&v.state, &v, &v, vec![version(Some(50))], 100)),
            Ok(0)
        );
        assert!(v.writes.borrow().is_empty());
    }
}

#[test]
fn blocks_only_a_current_mutation_and_keeps_unlimited_server_rejections() {
    let v = Vault::pending();
    let file = input(Operation::Upsert);
    run(v.work(0).block(file.request(), Some(99))).unwrap();
    assert_eq!(
        v.writes.borrow()[0],
        json!({"status":"blocked","blockedReason":"file_too_large","blockedEncryptedSizeBytes":99,"blockedMaxFileSizeBytes":null})
    );
    let stale = Vault::default();
    run(stale.work(1).block(file.request(), None)).unwrap();
    assert!(stale.writes.borrow().is_empty());
}

#[test]
fn oversized_shortcut_requires_matching_live_hash_path_and_stat() {
    let file = input(Operation::Upsert);
    let stat = Stat {
        mtime: 10.25,
        size: 5.,
    };
    let live = row("a", "A.md", None);
    for (local, expected) in [
        (Some(live.clone()), Some(51)),
        (None, None),
        (
            Some(Row {
                deleted: true,
                ..live.clone()
            }),
            None,
        ),
        (
            Some(Row {
                path: Some("other".into()),
                ..live.clone()
            }),
            None,
        ),
        (
            Some(Row {
                hash: Some("old".into()),
                ..live.clone()
            }),
            None,
        ),
        (
            Some(Row {
                local_mtime: Some(10.251),
                ..live.clone()
            }),
            None,
        ),
        (
            Some(Row {
                local_size: Some(4.),
                ..live
            }),
            None,
        ),
    ] {
        let v = Vault {
            local,
            ..Vault::default()
        };
        assert_eq!(run(v.work(50).oversized(&file, stat, 51)), Ok(expected));
        assert_eq!(run(v.work(51).oversized(&file, stat, 51)), Ok(None));
    }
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
        run(v.work(0).open(&file, true)),
        Ok(Open::Deferred)
    ));
    v.current.as_mut().unwrap().base_revision += 1;
    assert!(matches!(run(v.work(0).open(&file, true)), Ok(Open::Retry)));
    assert_eq!(*v.log.calls.borrow(), ["clear m", "local a"]);
}

fn changed() -> UploadResult {
    UploadResult::Changed {
        hash: "edit".into(),
        sizes: Sizes {
            stored_bytes: 42,
            plaintext_bytes: 23.,
        },
    }
}
#[test]
fn replacement_uses_current_remote_or_queued_base_and_preserves_local_spelling() {
    for (remote, limit, revision) in [
        (Some(row("a", "A.md", Some(4))), 41, 4),
        (None, 42, 2),
        (None, 0, 2),
    ] {
        let v = Vault {
            remote,
            ..Vault::pending()
        };
        let released = Cell::new(false);
        let result =
            run(v
                .work(limit)
                .stage(&input(Operation::Upsert), async { Ok(changed()) }, || {
                    released.set(true)
                }))
            .unwrap();
        assert!(released.get());
        assert_eq!(matches!(result, Staged::Blocked), limit == 41);
        let updates = v.log.updates.borrow();
        let u = &updates[0];
        assert_eq!(u["local"]["path"], "a.md");
        assert_eq!(u["local"]["localSize"], 23.0);
        assert_eq!(u["dirty"]["baseRevision"], revision);
        assert_eq!(u["dirty"]["baseBlobId"], "blob-a");
        assert_eq!(u["dirty"]["baseHash"], "same");
        assert_eq!(
            u["dirty"]["blockedEncryptedSizeBytes"],
            if limit == 41 { json!(42) } else { Value::Null }
        );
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
        run(v
            .work(0)
            .stage(&input(Operation::Upsert), upload, || released.set(true))),
        Ok(Staged::Retry)
    ));
    assert!(released.get() && v.log.updates.borrow().is_empty());
}

#[test]
fn delete_verification_watches_the_other_owners_exact_spelling_until_send() {
    let v = Vault {
        owner: Some(row("other", "a.md", None)),
        ..Vault::pending()
    };
    let file = input(Operation::Delete);
    let (reasons, dispatch) = run(v.work(0).verify(&[&file])).unwrap();
    assert_eq!(reasons, [None]);
    assert!(dispatch.current());
    let _pending = v.state.request(resources("other", Some("a.md")), None);
    assert!(!dispatch.current());
}

#[test]
fn replacement_authenticates_new_ids_and_does_not_retarget_a_newer_local_blob() {
    for same in [true, false] {
        let mut v = Vault::pending();
        if !same {
            v.local.as_mut().unwrap().blob_id = Some("newer".into());
        }
        assert_eq!(
            run(v
                .work(0)
                .repair(&input(Operation::Upsert), 0, Action::Replace)),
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
fn conflict_copy_must_succeed_before_clearing_the_edit_or_notifying() {
    let mut v = Vault {
        fail_copy: true,
        ..Vault::pending()
    };
    let file = input(Operation::Upsert);
    assert_eq!(run(v.work(0).repair(&file, 0, Action::Copy)), Err("disk"));
    v.fail_copy = false;
    assert_eq!(run(v.work(0).repair(&file, 0, Action::Copy)), Ok(true));
    v.current = None;
    assert_eq!(
        run(v.work(0).repair(&file, 0, Action::Copy)),
        Err("rejected")
    );
    assert_eq!(
        *v.log.calls.borrow(),
        ["copy", "copy", "clear m", "copy.md"]
    );
}
