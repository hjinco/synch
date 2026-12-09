use super::{Stat, events::*};
use crate::{
    Operation,
    local_fixture::*,
    mutation::{Pending, Row, Update},
};
use futures_util::FutureExt;
use serde_json::json;

#[derive(Default)]
struct Store {
    log: Log,
    local: Option<Row>,
    remote: Option<Row>,
    pending: Option<Pending>,
}
impl Logged for Store {
    fn log(&self) -> &Log {
        &self.log
    }
}
impl Events for Store {
    async fn local_at(&self, path: &str) -> Result<Option<Row>> {
        Ok(self
            .local
            .clone()
            .filter(|r| r.path.as_deref() == Some(path)))
    }
    async fn local(&self, id: &str) -> Result<Option<Row>> {
        Ok(self.local.clone().filter(|r| r.entry_id == id))
    }
    async fn visible(&self, path: &str) -> Result<Option<String>> {
        Ok(self.local_at(path).await?.map(|r| r.entry_id))
    }
    async fn remote(&self, id: &str) -> Result<Option<Row>> {
        Ok(self.remote.clone().filter(|r| r.entry_id == id))
    }
    async fn identify(&self, _: &str) -> Result<String> {
        Ok("new".into())
    }
    async fn dirty(&self, _: &str) -> Result<Option<Pending>> {
        Ok(self.pending.clone())
    }
    async fn deletes(&self) -> Result<Vec<Pending>> {
        Ok(self
            .pending
            .clone()
            .filter(|p| p.op == Operation::Delete)
            .into_iter()
            .collect())
    }
    async fn forget(&self, id: &str) -> Result<()> {
        self.log.call(id);
        Ok(())
    }
    async fn refresh(&self, row: Row) -> Result<()> {
        self.log
            .call(&format!("refresh {}", row.local_mtime.unwrap()));
        Ok(())
    }
    async fn apply(&self, u: Update) -> Result<()> {
        self.log.save(&u);
        Ok(())
    }
}
fn synced() -> Store {
    Store {
        local: Some(row("a", "a.md", None)),
        remote: Some(row("a", "a.md", Some(2))),
        ..Default::default()
    }
}
fn write(hash: &str, mtime: f64, old: Option<&str>, during_pull: bool) -> Event {
    Event::Write {
        hash: hash.into(),
        stat: Some(Stat { mtime, size: 5. }),
        old_path: old.map(str::to_owned),
        during_pull,
    }
}
fn run(s: &Store, path: &str, event: Event) -> Result<bool> {
    record(s, path, event).now_or_never().unwrap()
}

#[test]
fn identical_edits_only_refresh_changed_stats_even_for_delayed_renames() {
    let s = synced();
    assert!(!run(&s, "a.md", write("same", 10.25, None, false)).unwrap());
    assert!(!run(&s, "a.md", write("same", 11., Some("old.md"), false)).unwrap());
    assert_eq!(*s.log.calls.borrow(), ["refresh 11"]);
    assert!(s.log.seals.borrow().is_empty());
}
#[test]
fn matching_bytes_replace_a_pending_delete_or_different_edit() {
    for op in [Operation::Delete, Operation::Upsert] {
        let mut s = synced();
        s.pending = Some(pending(op, "a.md"));
        assert!(run(&s, "a.md", write("same", 10.25, None, false)).unwrap());
        assert_eq!(s.log.updates.borrow()[0]["dirty"]["blobId"], "blob-a");
    }
}
#[test]
fn rename_recovers_a_tombstoned_owner_and_authenticates_the_next_revision() {
    let mut s = synced();
    s.local = Some(Row {
        entry_id: "a".into(),
        deleted: true,
        ..Default::default()
    });
    s.pending = Some(pending(Operation::Delete, "a.md"));
    assert!(run(&s, "new.md", write("edit", 11., Some("a.md"), false)).unwrap());
    let u = &s.log.updates.borrow()[0];
    assert_eq!(u["requireBaseBlob"], true);
    assert_eq!(u["dirty"]["baseBlobId"], "blob-a");
    assert_eq!(u["dirty"]["baseHash"], "same");
    assert_eq!(u["dirty"]["baseRevision"], 2);
    assert_eq!(u["dirty"]["encryptedMetadata"], "sealed");
    assert_eq!(u["local"]["blobId"], u["dirty"]["blobId"]);
    assert_ne!(u["local"]["blobId"], "blob-a");
    assert_eq!(
        s.log.seals.borrow()[0],
        json!(["new.md","edit",{"entryId":"a","revision":3,"op":"upsert","blobId":u["local"]["blobId"]}])
    );
}
#[test]
fn edits_preserve_the_authenticated_alias_but_explicit_renames_win() {
    for (pending_path, old, expected) in [
        (None, None, "A.md"),
        (Some("pending.md"), None, "pending.md"),
        (Some("pending.md"), Some("a.md"), "a.md"),
    ] {
        let mut s = synced();
        s.remote.as_mut().unwrap().path = Some("A.md".into());
        s.pending = pending_path.map(|path| pending(Operation::Upsert, path));
        run(&s, "a.md", write("changed", 11., old, false)).unwrap();
        assert_eq!(s.log.seals.borrow()[0][0], expected);
        assert_eq!(s.log.updates.borrow()[0]["local"]["path"], "a.md");
    }
}
#[test]
fn only_server_backed_deletes_are_queued_and_failed_encryption_writes_nothing() {
    let mut s = synced();
    let delete = || Event::Delete { local_only: true };
    s.log.fail.set(true);
    assert_eq!(run(&s, "a.md", delete()), Err("locked"));
    assert!(s.log.updates.borrow().is_empty());
    s.log.fail.set(false);
    assert!(run(&s, "a.md", delete()).unwrap());
    let u = &s.log.updates.borrow()[0];
    assert_eq!(u["local"]["deleted"], true);
    assert_eq!(u["dirty"]["op"], "delete");
    assert_eq!(
        s.log.seals.borrow()[0],
        json!(["a.md",null,{"entryId":"a","revision":3,"op":"delete","blobId":null}])
    );
    s.remote = None;
    assert!(!run(&s, "a.md", delete()).unwrap());
    assert_eq!(*s.log.calls.borrow(), ["a"]);
}
#[test]
fn pull_and_binary_renames_do_not_require_a_cached_base() {
    for (path, pull) in [("a.md", true), ("new.png", false)] {
        let s = synced();
        run(
            &s,
            path,
            write("changed", 11., (!pull).then_some("a.md"), pull),
        )
        .unwrap();
        assert_eq!(s.log.updates.borrow()[0]["requireBaseBlob"], false);
    }
}

impl Observer for Store {
    fn suppressed(&self, path: &str) -> Result<bool> {
        Ok(path == "suppressed")
    }
    type FileRead = ();
    async fn reserve(&self) -> Result<()> {
        self.log.call("reserve");
        Ok(())
    }
    async fn read_file(&self, _: &()) -> Result<Content> {
        if self.log.calls.borrow().len() == 1 {
            self.log.call("retry");
            return Err("stale");
        }
        Ok(Content {
            hash: "edited".into(),
            stat: None,
        })
    }
}

#[test]
fn pull_claims_the_path_before_polling_but_reads_only_after_the_previous_writer() {
    use crate::coordinator::{Coordinator, Resources};
    use std::cell::Cell;

    let state = Coordinator::default();
    let keys = Resources {
        entries: vec![],
        paths: vec!["a.md".into()],
    };
    let writer = state
        .request(keys.clone(), None)
        .resolve(&EmptyOwners)
        .now_or_never()
        .unwrap()
        .unwrap();
    let read = Cell::new(false);
    let work = observe_pull(state.clone(), EmptyOwners, synced(), "a.md".into(), async {
        read.set(true);
        Ok(Some("same".into()))
    })
    .unwrap();
    let mut work = std::pin::pin!(work);
    assert!(work.as_mut().now_or_never().is_none());
    assert!(!read.get());
    drop(writer);
    assert!(!state.watch().can_dispatch(&keys));
    work.now_or_never().unwrap().unwrap();
    assert!(read.get());
    assert!(state.watch().can_dispatch(&keys));
}

#[test]
fn queued_delete_is_visible_to_push_before_polling_and_cancel_releases_it() {
    use crate::coordinator::{Coordinator, Resources};
    let state = Coordinator::default();
    let watch = state.watch();
    let keys = Resources {
        entries: vec![],
        paths: vec!["a.md".into()],
    };
    let work = observe(
        state,
        EmptyOwners,
        synced(),
        "a.md".into(),
        Change::Delete,
        false,
    )
    .unwrap();
    assert!(!watch.can_dispatch(&keys));
    drop(work);
    assert!(watch.can_dispatch(&keys));
}

#[test]
fn file_read_retries_while_rename_keeps_its_original_identity() {
    let change = Change::Rename {
        old_path: "a.md".into(),
        from_included: true,
        has_file: true,
    };
    let outcome = observe(
        Default::default(),
        EmptyOwners,
        synced(),
        "b.md".into(),
        change,
        false,
    )
    .unwrap()
    .now_or_never()
    .unwrap()
    .unwrap();
    assert_eq!(
        outcome,
        Outcome::Queued {
            operation: "rename",
            path: "b.md".into(),
            old_path: Some("a.md".into())
        }
    );
}

#[test]
fn suppressed_rename_and_untracked_delete_have_distinct_results() {
    let run = |change| {
        observe(
            Default::default(),
            EmptyOwners,
            Store::default(),
            "new".into(),
            change,
            false,
        )
        .unwrap()
        .now_or_never()
        .unwrap()
        .unwrap()
    };
    assert_eq!(
        run(Change::Rename {
            old_path: "suppressed".into(),
            from_included: true,
            has_file: true
        }),
        Outcome::Skipped("ignored")
    );
    assert_eq!(run(Change::Delete), Outcome::Skipped("untracked-delete"));
}
