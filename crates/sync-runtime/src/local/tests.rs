use super::{Paths, Stat, events::*};
use crate::{
    execution::mutation::Writer,
    local_fixture::{EmptyOwners, Result},
    test_support::Memory,
};
use futures_util::FutureExt;
use serde_json::{Value, json};
use std::cell::Cell;
use sync_content::{Context, Metadata, Operation, crypto::Cipher};
use sync_native::NativeCrypto;
use sync_vault_store::{
    self as store, Op, Pending,
    fixture::{apply, ask},
    read,
};
use zeroize::Zeroizing;

struct Store {
    tables: Memory,
    cipher: Cipher<NativeCrypto>,
    next: Cell<usize>,
    locked: Cell<bool>,
    reads: Cell<usize>,
    owner_reads: Cell<usize>,
    delay_delete: bool,
    defer_read: bool,
    offline: Cell<bool>,
}
impl Default for Store {
    fn default() -> Self {
        Self {
            tables: Memory::default(),
            cipher: Cipher::new(NativeCrypto, Zeroizing::new(vec![7; 32])),
            next: Cell::default(),
            locked: Cell::default(),
            reads: Cell::default(),
            owner_reads: Cell::default(),
            delay_delete: false,
            defer_read: false,
            offline: Cell::default(),
        }
    }
}
impl Writer for Store {
    type Error = &'static str;
    fn invalid(_: &str) -> Self::Error {
        "invalid"
    }
    fn now(&self) -> f64 {
        100.
    }
    fn uuid(&self) -> Result<String> {
        self.next.set(self.next.get() + 1);
        Ok(format!("00000000-0000-4000-8000-{:012}", self.next.get()))
    }
    async fn seal_draft(
        &self,
        revision: sync_content::v3::Revision,
        metadata: &sync_content::v3::Metadata,
    ) -> Result<String> {
        let vault = "00000000-0000-4000-8000-000000000abc".parse().unwrap();
        self.cipher
            .v3(vault, crate::VAULT_KEY_VERSION)
            .seal_revision(revision, metadata)
            .await
            .map_err(|_| "encrypt")
    }
    async fn encrypt(
        &self,
        path: &str,
        hash: Option<&str>,
        context: Context<'_>,
    ) -> Result<String> {
        if self.locked.get() {
            return Err("locked");
        }
        self.cipher
            .encrypt_metadata(
                &Metadata {
                    path: path.into(),
                    hash: hash.map(Into::into),
                },
                &context,
            )
            .await
            .map_err(|_| "encrypt")
    }
}
impl Paths for Store {
    async fn same(&self, a: &str, b: &str) -> Result<bool> {
        Ok(a.eq_ignore_ascii_case(b))
    }
    async fn decrypt(&self, p: &Pending) -> Result<String> {
        Ok(self
            .cipher
            .decrypt_metadata(&p.encrypted_metadata, &p.context().unwrap())
            .await
            .map_err(|_| "decrypt")?
            .path)
    }
}
impl Events for Store {
    fn protect_legacy(&self) -> bool {
        self.offline.get()
    }
    async fn local_at(&self, path: &str) -> Result<Option<sync_vault_store::Row>> {
        self.owner_reads.update(|n| n + 1);
        Ok(store::local_at(&self.tables, path).await.unwrap())
    }
    async fn query<Q: read::Read>(&self, q: Q) -> Result<Q::Output> {
        self.owner_reads.update(|n| n + 1);
        Ok(store::query(&self.tables, q).await.unwrap())
    }
    async fn commit(&self, op: Op) -> Result<()> {
        store::run(&self.tables, op)
            .await
            .map(drop)
            .map_err(|_| "commit")
    }
}
impl Store {
    fn seed(&mut self, id: &str, path: &str) {
        let blob = format!("blob-{id}");
        self.tables
            .blobs
            .get_mut()
            .insert(blob.clone(), Some("same".into()));
        apply(
            &self.tables,
            json!({"upsert":{"entry":{
                "entryId":id,"path":path,"revision":2,"blobId":blob,"hash":"same",
                "deleted":false,"updatedAt":3,"localMtime":10.25,"localSize":5
            }}}),
        )
        .unwrap();
    }
    fn state(&self, id: &str) -> Value {
        ask(&self.tables, json!({"state":id}))
    }
    fn at(&self, path: &str) -> Value {
        ask(&self.tables, json!({"entryAt":path}))
    }
    fn pending(&self, id: &str) -> Pending {
        serde_json::from_value(self.state(id)["dirty"].clone()).unwrap()
    }
    fn check_edit(&self, id: &str, path: &str, hash: Option<&str>, base: u64) {
        let row = self.state(id);
        let pending = self.pending(id);
        assert_eq!(pending.entry_id, id);
        assert_eq!(pending.base_revision, base);
        assert_eq!(
            pending.op,
            if hash.is_some() {
                Operation::Upsert
            } else {
                Operation::Delete
            }
        );
        assert_eq!(pending.hash.as_deref(), hash);
        assert_eq!(row["local"]["hash"], json!(hash));
        assert_eq!(row["local"]["blobId"], row["dirty"]["blobId"]);
        assert_eq!(row["local"]["deleted"], hash.is_none());
        let data = self
            .cipher
            .decrypt_metadata(&pending.encrypted_metadata, &pending.context().unwrap())
            .now_or_never()
            .unwrap()
            .unwrap();
        assert_eq!(data.path, path);
        assert_eq!(data.hash.as_deref(), hash);
    }
}
fn synced() -> Store {
    let mut s = Store::default();
    s.seed("a", "a.md");
    s
}
fn delete() -> Event {
    Event::Delete { local_only: false }
}
fn write(hash: &str, mtime: f64, old: Option<&str>, during_pull: bool) -> Event {
    Event::Write {
        hash: hash.into(),
        stat: Some(Stat { mtime, size: 5. }),
        old_path: old.map(str::to_owned),
        source: if during_pull {
            Source::Pull
        } else {
            Source::Edit
        },
    }
}
fn run(s: &Store, path: &str, event: Event) -> Result<Decision> {
    record(
        s,
        path,
        event,
        &crate::execution::coordinator::Coordinator::default(),
        &|| Ok(()),
    )
    .now_or_never()
    .unwrap()
}

#[test]
fn disconnect_during_delete_preserves_the_request_and_explicit_follow_up() {
    let s = synced();
    run(&s, "a.md", write("submitted", 20., None, false)).unwrap();
    let request = s.tables.get("a").unwrap().pending().unwrap();
    let op = Op::DispatchV2(vec![(request.entry_id, request.mutation_id)]);
    assert!(store::run(&s.tables, op).now_or_never().unwrap().unwrap());
    let before = s.tables.get("a").unwrap().pending().unwrap();
    let result = record(
        &s,
        "a.md",
        delete(),
        &crate::execution::coordinator::Coordinator::default(),
        &|| {
            s.offline.set(true);
            Ok(())
        },
    )
    .now_or_never()
    .unwrap();
    assert_eq!(result, Ok(Decision::Queued));
    let pending = s.tables.get("a").unwrap().pending().unwrap();
    assert!(pending.deleted_after_v2());
    assert_eq!(pending.mutation_id, before.mutation_id);
    assert_eq!(pending.encrypted_metadata, before.encrypted_metadata);
    run(&s, "a.md", write("recreated", 21., None, false)).unwrap();
    assert_eq!(s.tables.get("a").unwrap().pending().unwrap(), before);
}

#[test]
fn a_save_plans_from_one_locked_owner_snapshot() {
    let s = synced();
    for (hash, mtime, decision) in [
        ("same", 10.25, Decision::AlreadyRecorded),
        ("edit", 11., Decision::Queued),
        ("edit", 12., Decision::AlreadyRecorded),
        ("next", 13., Decision::Queued),
    ] {
        s.owner_reads.set(0);
        assert_eq!(
            run(&s, "a.md", write(hash, mtime, None, false)),
            Ok(decision)
        );
        assert_eq!(s.owner_reads.get(), 1);
        if hash != "same" {
            s.check_edit("a", "a.md", Some(hash), 2);
        }
        assert_eq!(s.at("a.md")["localMtime"], mtime);
    }
}

#[test]
fn identical_edits_only_refresh_changed_stats_even_for_delayed_renames() {
    let s = synced();
    let before = s.state("a");
    assert_eq!(
        run(&s, "a.md", write("same", 10.25, None, false)),
        Ok(Decision::AlreadyRecorded)
    );
    assert_eq!(s.state("a"), before);
    assert_eq!(
        run(&s, "a.md", write("same", 11., Some("old.md"), false)),
        Ok(Decision::AlreadyRecorded)
    );
    assert_eq!(s.state("a")["local"]["localMtime"], 11.);
    assert!(s.state("a")["dirty"].is_null());
}

#[test]
fn matching_bytes_replace_a_pending_delete_or_different_edit() {
    for (event, old) in [
        (delete(), None),
        (delete(), Some("stale.md")),
        (write("edit", 11., None, false), None),
    ] {
        let s = synced();
        let original = s.state("a")["local"].clone();
        run(&s, "a.md", event).unwrap();
        // A scan may already have restored the visible row while the older mutation is queued.
        apply(&s.tables, json!({"applyLocal":original})).unwrap();
        assert_eq!(
            run(&s, "a.md", write("same", 11., old, false)),
            Ok(Decision::Queued)
        );
        s.check_edit("a", "a.md", Some("same"), 2);
        assert_eq!(s.state("a")["dirty"]["blobId"], "blob-a");
        assert_eq!(s.at("a.md")["localMtime"], 11.);
    }
}

#[test]
fn renaming_a_pending_edit_reuses_its_blob_but_reverting_chooses_a_fresh_one() {
    let s = synced();
    run(&s, "a.md", write("edit", 11., None, false)).unwrap();
    let edited = s.pending("a").blob_id.unwrap();
    assert_ne!(edited, "blob-a");

    run(&s, "b.md", write("edit", 12., Some("a.md"), false)).unwrap();
    s.check_edit("a", "b.md", Some("edit"), 2);
    assert_eq!(s.pending("a").blob_id.as_deref(), Some(edited.as_str()));

    run(&s, "b.md", write("same", 13., None, false)).unwrap();
    s.check_edit("a", "b.md", Some("same"), 2);
    let reverted = s.pending("a").blob_id.unwrap();
    assert_ne!(reverted, edited);
    assert_ne!(reverted, "blob-a");
    assert_eq!(s.state("a")["dirty"]["baseBlobId"], "blob-a");
}

#[test]
fn restoring_a_remote_tombstone_uses_the_pending_deletes_encrypted_path() {
    let s = synced();
    run(&s, "a.md", delete()).unwrap();
    apply(
        &s.tables,
        json!({"applyRemote":{
            "entryId":"a","path":null,"revision":3,"deleted":true,"updatedAt":4,
            "blobId":null,"hash":null
        }}),
    )
    .unwrap();
    assert_eq!(
        run(&s, "a.md", write("restored", 12., None, false)),
        Ok(Decision::Queued)
    );
    s.check_edit("a", "a.md", Some("restored"), 3);
    let entry = s.at("a.md");
    assert_eq!(entry["entryId"], "a");
    assert_eq!(entry["localSize"], 5.);
    assert_eq!(entry["localMtime"], 12.);
}

#[test]
fn rename_recovers_a_tombstoned_owner_and_authenticates_the_next_revision() {
    let s = synced();
    run(&s, "a.md", delete()).unwrap();
    assert_eq!(
        run(&s, "new.md", write("edit", 11., Some("a.md"), false)),
        Ok(Decision::Queued)
    );
    s.check_edit("a", "new.md", Some("edit"), 2);
    let u = s.state("a");
    assert_eq!(u["dirty"]["baseBlobId"], "blob-a");
    assert_eq!(u["dirty"]["baseHash"], "same");
    assert_ne!(u["local"]["blobId"], "blob-a");
}

#[test]
fn edits_preserve_the_authenticated_alias_but_explicit_renames_win() {
    let s = synced();
    apply(&s.tables,json!({"applyRemote":{"entryId":"a","path":"A.md","revision":2,"blobId":"blob-a","hash":"same","deleted":false,"updatedAt":3}})).unwrap();
    for (hash, old, expected) in [
        ("first", None, "A.md"),
        ("second", Some("a.md"), "a.md"),
        ("third", None, "a.md"),
    ] {
        run(&s, "a.md", write(hash, 11., old, false)).unwrap();
        s.check_edit("a", expected, Some(hash), 2);
        assert_eq!(s.state("a")["local"]["path"], "a.md");
    }
}

#[test]
fn failed_delete_keeps_the_edit_until_the_deletion_is_sealed() {
    let s = synced();
    run(&s, "a.md", write("edited", 11., None, false)).unwrap();
    let before = s.state("a");
    s.locked.set(true);
    assert_eq!(run(&s, "a.md", delete()), Err("locked"));
    assert_eq!(s.state("a"), before);
    s.locked.set(false);
    assert_eq!(run(&s, "a.md", delete()), Ok(Decision::Queued));
    s.check_edit("a", "a.md", None, 2);
}

#[test]
fn only_local_text_edits_require_a_cached_base() {
    for (path, pull, required) in [
        ("a.md", true, false),
        ("new.png", false, false),
        ("new.md", false, true),
    ] {
        let mut s = synced();
        s.tables.blobs.get_mut().clear();
        let before = s.state("a");
        let result = run(
            &s,
            path,
            write("changed", 11., (!pull).then_some("a.md"), pull),
        );
        if required {
            assert_eq!(result, Err("commit"));
            assert_eq!(s.state("a"), before);
        } else {
            assert_eq!(result, Ok(Decision::Queued));
            s.check_edit("a", path, Some("changed"), 2);
        }
    }
}

#[test]
fn unsynced_edits_and_rename_share_one_mutation_until_delete() {
    let s = Store::default();
    run(&s, "draft.md", write("first", 1., None, false)).unwrap();
    let created = s.at("draft.md");
    assert_eq!(created["revision"], 0);
    let id = created["entryId"].as_str().unwrap();
    s.check_edit(id, "draft.md", Some("first"), 0);
    run(&s, "draft.md", write("second", 2., None, false)).unwrap();
    s.check_edit(id, "draft.md", Some("second"), 0);
    run(&s, "final.md", write("second", 3., Some("draft.md"), false)).unwrap();
    assert!(s.at("draft.md").is_null());
    assert_eq!(s.at("final.md")["entryId"], id);
    s.check_edit(id, "final.md", Some("second"), 0);
    assert_eq!(
        ask(&s.tables, json!({"pending":{"exclude":[]}}))
            .as_array()
            .unwrap()
            .len(),
        1
    );
    assert_eq!(run(&s, "final.md", delete()), Ok(Decision::DraftRemoved));
    assert!(s.state(id).is_null());
}

#[test]
fn new_file_at_the_original_path_does_not_steal_the_renamed_identity() {
    let s = synced();
    run(&s, "b.md", write("same", 11., Some("a.md"), false)).unwrap();
    run(&s, "a.md", write("new", 12., None, false)).unwrap();
    let new = s.at("a.md");
    let id = new["entryId"].as_str().unwrap();
    assert_ne!(id, "a");
    assert_eq!(new["revision"], 0);
    assert_eq!(s.at("b.md")["entryId"], "a");
    s.check_edit(id, "a.md", Some("new"), 0);
    s.check_edit("a", "b.md", Some("same"), 2);
    assert_eq!(s.state("a")["remote"]["path"], "a.md");
}

#[test]
fn unrelated_v3_deletes_do_not_require_individual_owner_reads() {
    let s = Store::default();
    let entry = |n| format!("00000000-0000-4000-8001-{n:012}");
    for n in 0..=100 {
        let path = format!("deleted-{n}.md");
        apply(
            &s.tables,
            json!({"upsert":{"entry":{
                "entryId": entry(n), "path": path, "revision": 1, "deleted": false,
                "hash": "ab".repeat(32), "blobId": null, "updatedAt": 1,
                "v3": {"metadataKeyVersion":1,"contentKeyVersion":1,"length":5,
                    "contentRef":{"rootKind":"block","rootId":entry(n + 200)}}
            }}}),
        )
        .unwrap();
        assert_eq!(run(&s, &path, delete()), Ok(Decision::Queued));
    }
    let before = s.state(&entry(0));
    for path in ["new.md", "deleted-100.md"] {
        s.owner_reads.set(0);
        let hash = "cd".repeat(32);
        assert_eq!(
            run(&s, path, write(&hash, 2., None, false)),
            Ok(Decision::Queued)
        );
        // Local path, pending owners and at most one lookup to confirm the selected owner.
        assert!(
            s.owner_reads.get() <= 3,
            "{} reads for {path}",
            s.owner_reads.get()
        );
        assert_eq!(s.at(path)["hash"], hash);
    }
    assert_eq!(s.at("deleted-100.md")["entryId"], entry(100));
    assert_eq!(s.state(&entry(100))["dirty"]["baseRevision"], 1);
    assert_eq!(s.at("new.md")["revision"], 0);
    let moved = write(&"cd".repeat(32), 3., Some("deleted-99.md"), false);
    assert_eq!(run(&s, "moved.md", moved), Ok(Decision::Queued));
    assert_eq!(s.at("moved.md")["entryId"], entry(99));
    assert_eq!(s.state(&entry(0)), before);
}

#[test]
fn restored_delete_beyond_the_first_hundred_keeps_its_identity() {
    let mut s = Store::default();
    for i in 0..=100 {
        let id = format!("entry-{i:03}");
        let path = format!("{id}.md");
        s.seed(&id, &path);
        run(&s, &path, delete()).unwrap();
    }
    let queue = ask(&s.tables, json!({"pending":{"exclude":[]}}));
    assert_eq!(queue[100]["entryId"], "entry-100");
    run(&s, "entry-100.md", write("restored", 12., None, false)).unwrap();
    s.check_edit("entry-100", "entry-100.md", Some("restored"), 2);
    s.check_edit("entry-000", "entry-000.md", None, 2);
}

impl Observer for Store {
    type Reservation = ();
    async fn reserve_delete(&self) -> Result<Option<()>> {
        if self.delay_delete {
            std::future::pending().await
        } else {
            Ok(None)
        }
    }
    async fn reserve(&self, _: f64) -> Result<()> {
        Ok(())
    }
    async fn read_file(&self, _: &()) -> Result<FileRead> {
        if self.defer_read {
            return Ok(FileRead::Deferred);
        }
        if self.reads.replace(self.reads.get() + 1) == 0 {
            return Err("stale");
        }
        Ok(FileRead::Ready(Content {
            hash: "edited".into(),
            stat: None,
        }))
    }
}

#[test]
fn pull_claims_the_path_before_polling_but_reads_only_after_the_previous_writer() {
    use crate::execution::coordinator::{Coordinator, Resources};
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
    let work = observe_pull(
        state.clone(),
        EmptyOwners,
        synced(),
        "a.md".into(),
        async {
            read.set(true);
            Ok(Some("same".into()))
        },
        || Ok(()),
    );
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
fn a_queued_event_invalidates_only_its_upload_paths_before_read_admission() {
    let state = crate::execution::coordinator::Coordinator::default();
    let first = "00000000-0000-4000-8000-000000000001".parse().unwrap();
    let second = "00000000-0000-4000-8000-000000000002".parse().unwrap();
    let mut old = state.watch_upload("a.md", first);
    let mut successor = state.watch_upload("a.md", second);
    successor.observed(Some(2.0));
    old.observed(Some(1.0));
    assert_eq!(old.mtime("a.md"), None);
    drop(old);
    assert_eq!(successor.mtime("a.md"), Some(2.0));
    assert_eq!(successor.mtime("b.md"), None);
    let mut other = state.watch_upload("b.md", first);
    other.observed(Some(3.0));
    let gate = EventGate::default();
    let submit = |path: &str, change| {
        observe(
            state.clone(),
            EmptyOwners,
            synced(),
            path.into(),
            change,
            Observation {
                local_only: false,
                gate: &gate,
                check: &|| Ok(()),
            },
        )
    };
    drop(submit("a.md", Change::Modify));
    assert_eq!(successor.mtime("a.md"), None);
    assert_eq!(other.mtime("b.md"), Some(3.0));
    let target = state.watch_upload("c.md", second);
    drop(submit(
        "c.md",
        Change::Rename {
            old_path: "b.md".into(),
            from_included: true,
            has_file: true,
        },
    ));
    assert!(!other.current());
    assert!(!target.current());
}

#[test]
fn queued_delete_is_visible_to_push_before_polling_and_cancel_releases_it() {
    use crate::execution::coordinator::{Coordinator, Resources};
    let state = Coordinator::default();
    let watch = state.watch();
    let keys = Resources {
        entries: vec![],
        paths: vec!["a.md".into()],
    };
    let gate = EventGate::default();
    let mut io = synced();
    io.delay_delete = true;
    let mut work = Box::pin(observe(
        state.clone(),
        EmptyOwners,
        io,
        "a.md".into(),
        Change::Delete,
        Observation {
            local_only: false,
            gate: &gate,
            check: &|| Ok(()),
        },
    ));
    assert!(!watch.can_dispatch(&keys));
    assert!(work.as_mut().now_or_never().is_none());
    assert!(!watch.can_dispatch(&keys));
    // An admitted transfer must still be able to acquire the path and finish.
    let owner = state.acquire(&keys).now_or_never().unwrap();
    drop(owner);
    drop(work);
    assert!(state.watch().can_dispatch(&keys));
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
        Observation {
            local_only: false,
            gate: &EventGate::default(),
            check: &|| Ok(()),
        },
    )
    .now_or_never()
    .unwrap()
    .unwrap();
    assert_eq!(
        outcome,
        Outcome {
            decision: Decision::Queued,
            operation: "rename",
            path: "b.md".into(),
            old_path: Some("a.md".into())
        }
    );
}

#[test]
fn suppressed_deferred_and_untracked_events_have_distinct_results() {
    let gate = EventGate::default();
    let _held = gate.hold(["suppressed"]);
    let run = |change| {
        observe(
            Default::default(),
            EmptyOwners,
            Store {
                defer_read: true,
                ..Default::default()
            },
            "new".into(),
            change,
            Observation {
                local_only: false,
                gate: &gate,
                check: &|| Ok(()),
            },
        )
        .now_or_never()
        .unwrap()
        .unwrap()
        .decision
    };
    assert_eq!(
        run(Change::Rename {
            old_path: "suppressed".into(),
            from_included: true,
            has_file: true
        }),
        Decision::Suppressed
    );
    assert_eq!(run(Change::Delete), Decision::UntrackedDelete);
    assert_eq!(run(Change::Modify), Decision::Deferred);
}

#[test]
fn legacy_events_preserve_local_only_v3_files_before_the_first_upload() {
    let store = Store::default();
    let id = "00000000-0000-4000-8000-00000000000b";
    apply(
        &store.tables,
        json!({"applyLocal":{
            "entryId": id, "path":"a.md", "deleted":false,"blobId":null,
            "hash":"ab".repeat(32), "updatedAt": 1,
            "v3":{"metadataKeyVersion":1,"contentKeyVersion":1,"length":1,
                "contentRef":{"rootKind":"block","rootId":"00000000-0000-4000-8000-00000000000c"}}
        }}),
    )
    .unwrap();
    let previous = store.state(id);
    for event in [
        delete(),
        Event::Delete { local_only: true },
        write("new", 2., None, false),
    ] {
        assert_eq!(run(&store, "a.md", event), Err("invalid"));
        assert_eq!(store.state(id), previous);
    }
}
