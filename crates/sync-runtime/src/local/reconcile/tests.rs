use super::*;
use crate::local_fixture::*;
use futures_util::FutureExt;
use std::{
    cell::{Cell, RefCell},
    future::poll_fn,
    task::Poll,
};
use sync_content::Operation;
use sync_vault_store::{Op, read};

#[derive(Default)]
struct Vault {
    log: std::rc::Rc<Log>,
    disabled: HashSet<String>,
    excluded_aliases: HashSet<String>,
    fail_lookup: bool,
    truncated: Option<FileSource>,
    deferred: HashSet<String>,
    files: Vec<(String, f64)>,
    config: Vec<(String, f64)>,
    entries: Vec<Entry>,
    transfers: Option<transfers::Reads>,
    excluded: HashSet<String>,
    hidden: HashSet<String>,
    lookup: HashMap<String, String>,
    reads: RefCell<Vec<usize>>,
    listing: std::rc::Rc<crate::test_support::Gate>,
    hash_limit: Cell<Option<usize>>,
    hash_gates: Vec<crate::test_support::Gate>,
    defer_first: Cell<bool>,
    fail_second: bool,
    fail_commit: bool,
    finish: std::rc::Rc<Cell<bool>>,
}
impl Logged for Vault {
    fn log(&self) -> &Log {
        &self.log
    }
}
impl Scan for Vault {
    async fn entries(&self) -> Result<Entries> {
        Ok(Rc::new(self.entries.clone()))
    }
    type Error = &'static str;
    type Local = Self;
    fn local(&self) -> &Self {
        self
    }
    fn stale(&self) -> &'static str {
        "stale"
    }
    fn file_count(&self, source: FileSource) -> Result<usize> {
        let count = match source {
            FileSource::Vault => self.files.len(),
            FileSource::Config => self.config.len(),
        };
        Ok(count + usize::from(self.truncated == Some(source)))
    }
    async fn files(&self, source: FileSource, offset: usize, count: usize) -> Result<Vec<Listed>> {
        self.listing.wait().await;
        let (files, base, size) = match source {
            FileSource::Vault => (&self.files, 0, 5.),
            FileSource::Config => (&self.config, self.files.len(), 2.),
        };
        Ok(files
            .iter()
            .enumerate()
            .skip(offset)
            .take(count)
            .map(|(handle, (path, mtime))| Listed {
                handle: base + handle,
                path: path.clone(),
                stat: Stat {
                    mtime: *mtime,
                    size,
                },
            })
            .collect())
    }
    async fn hidden(&self, p: &str) -> Result<bool> {
        Ok(self.hidden.contains(p))
    }
    async fn lookup(&self, p: &str) -> Result<Option<Listed>> {
        if self.fail_lookup {
            return Err("storage unavailable");
        }
        Ok(self.lookup.get(p).map(|path| Listed {
            handle: 999,
            path: path.clone(),
            stat: Stat {
                mtime: 11.,
                size: 5.,
            },
        }))
    }
    type Budget = ();
    fn budget(&self) {}
    fn hash_concurrency(&self, requested: usize) -> usize {
        self.hash_limit.get().unwrap_or(requested)
    }
    fn can_hash(&self, file: &Listed) -> bool {
        !self.deferred.contains(&file.path)
    }
    async fn hash(&self, _: &(), file: &Listed) -> Result<String> {
        let handle = file.handle;
        self.reads.borrow_mut().push(handle);
        if let Some(gate) = self.hash_gates.get(handle) {
            gate.wait().await;
        }
        if handle == 0 && self.defer_first.get() {
            poll_fn(|cx| {
                if self.finish.get() {
                    Poll::Ready(())
                } else {
                    cx.waker().wake_by_ref();
                    Poll::Pending
                }
            })
            .await;
            self.log.call("drained");
        }
        if handle == 1 && self.fail_second {
            return Err("read failed");
        }
        if file.path == "v3-renamed.md" {
            return Ok("aa".repeat(32));
        }
        let config_handles = self.files.len()..self.files.len() + self.config.len();
        Ok(if config_handles.contains(&handle) {
            "config"
        } else {
            "same"
        }
        .into())
    }
}
impl ScanRules<&'static str> for Vault {
    fn included(&self, p: &str) -> Result<bool> {
        Ok(!self.excluded.contains(p) && !self.disabled.contains(p))
    }
    fn device(&self, p: &str) -> Result<bool> {
        Ok(self.excluded.contains(p))
    }
    async fn excluded_alias(&self, path: &str) -> Result<Exclusion> {
        Ok(if self.excluded_aliases.contains(path) {
            Exclusion::Storage(true)
        } else {
            Exclusion::Rule(false)
        })
    }
}
impl crate::local::events::Events for Vault {
    async fn local_at(&self, path: &str) -> Result<Option<sync_vault_store::Row>> {
        panic!("unexpected local path lookup: {path}")
    }
    fn protect_legacy(&self) -> bool {
        self.transfers.is_some()
    }
    async fn query<Q: read::Read>(&self, query: Q) -> Result<Q::Output> {
        let transfers = self.transfers.as_ref().expect("unexpected transfer read");
        Ok(sync_vault_store::query(transfers, query).await.unwrap())
    }
    async fn commit(&self, op: Op) -> Result<()> {
        match op {
            Op::ClearLocal(id) => self.log.call(&format!("clear {id}")),
            Op::Reconcile(rows) => {
                self.log.call(&format!("commit {}", rows.len()));
                if self.fail_commit {
                    return Err("stale");
                }
                self.log.updates.borrow_mut().extend(
                    rows.into_iter()
                        .map(|row| serde_json::to_value(row).unwrap()),
                );
            }
            _ => panic!("unexpected scan write"),
        }
        Ok(())
    }
}
fn entry(id: &str, path: &str, revision: u64) -> Entry {
    Entry {
        entry_id: id.into(),
        local: Some(row(id, path, None)),
        remote: Some(row(id, path, Some(revision))),
        dirty: None,
        base_is_v3: false,
        delete_path: None,
    }
}
fn vault(files: &[&str], entries: Vec<Entry>) -> Vault {
    Vault {
        files: files.iter().map(|p| (p.to_string(), 10.25)).collect(),
        entries,
        ..Default::default()
    }
}
fn options(v: &Vault) -> Options {
    Options {
        lookup: v.fail_lookup || !v.lookup.is_empty(),
        aliases: true,
        exclusions: !v.hidden.is_empty(),
        concurrency: 2,
    }
}
fn run(v: &Vault) -> Summary {
    attempt(
        v,
        v,
        options(v),
        crate::execution::coordinator::Coordinator::default().watch(),
        || Ok(()),
        || {},
    )
    .now_or_never()
    .unwrap()
    .unwrap()
}

mod paths;
mod transfers;

#[test]
fn short_page_in_either_listing_aborts_before_reads_or_deletions() {
    for source in [FileSource::Vault, FileSource::Config] {
        let mut v = vault(&["new"], vec![entry("id", "missing", 1)]);
        v.truncated = Some(source);
        let result = attempt(
            &v,
            &v,
            options(&v),
            crate::execution::coordinator::Coordinator::default().watch(),
            || Ok(()),
            || panic!("partial listing reached write phase"),
        )
        .now_or_never()
        .unwrap();
        assert!(matches!(result, Err("stale")));
        assert!(v.reads.borrow().is_empty());
        assert!(v.log.updates.borrow().is_empty());
    }
}

#[test]
fn later_sources_replace_handles_without_reordering_paths_across_pages() {
    let mut v = vault(&["a", "b"], vec![]);
    v.files.extend((2..=500).map(|_| ("a".into(), 11.)));
    v.config.push(("b".into(), 12.));
    assert_eq!(run(&v).files_scanned, 2);
    assert_eq!(*v.reads.borrow(), [500, 501]);
    let updates = v.log.updates.borrow();
    let config = &updates[1]["local"];
    assert_eq!(config["path"], "b");
    assert_eq!(config["hash"], "config");
    assert_eq!(config["localSize"], 2.);
    assert_eq!(config["localMtime"], 12.);
}

#[test]
fn skips_only_matching_live_stats_and_refreshes_fractional_changes() {
    let mut v = vault(
        &["a", "b", "c"],
        vec![entry("a", "a", 1), entry("b", "b", 1), entry("c", "c", 1)],
    );
    v.files[1].1 = 10.250000000000002;
    v.entries[2].dirty = Some(pending(Operation::Delete, "c"));
    assert_eq!(run(&v).files_queued_for_upsert, 1);
    assert_eq!(*v.reads.borrow(), [1, 2]);
    let updates = v.log.updates.borrow();
    assert!(updates[0].get("dirty").is_none());
    assert_eq!(updates[0]["local"]["localMtime"], v.files[1].1);
    assert_eq!(updates[1]["dirty"]["op"], "upsert");
}
#[test]
fn sparse_hashes_keep_their_file_handles_across_listing_batches() {
    let mut v = Vault::default();
    let changed = 10.250000000000002;
    for i in 0..=500 {
        let path = format!("Notes/{i}.md");
        v.entries.push(entry(&i.to_string(), &path, 1));
        v.files
            .push((path, if i == 1 || i == 500 { changed } else { 10.25 }));
    }
    assert_eq!(run(&v).files_queued_for_upsert, 0);
    assert_eq!(*v.reads.borrow(), [1, 500]);
    let updates = v.log.updates.borrow();
    assert_eq!(updates.len(), 2);
    for (update, id) in updates.iter().zip(["1", "500"]) {
        assert_eq!(update["entryId"], id);
        assert_eq!(update["local"]["localMtime"], changed);
    }
}

#[test]
fn a_new_file_and_an_unrelated_missing_owner_queue_separate_mutations() {
    let mut deleted = entry("old", "deleted.md", 2);
    deleted.local.as_mut().unwrap().hash = Some("different".into());
    deleted.remote.as_mut().unwrap().hash = Some("different".into());
    let v = vault(&["new.md"], vec![deleted]);
    let result = run(&v);
    assert_eq!(result.files_scanned, 1);
    assert_eq!(result.files_queued_for_upsert, 1);
    assert_eq!(result.queued_deletes, 1);
    assert!(
        v.log
            .seals
            .borrow()
            .iter()
            .any(|seal| seal[0] == "deleted.md" && seal[1].is_null())
    );
    let updates = v.log.updates.borrow();
    assert_eq!(updates.len(), 2);
    let new = &updates[0]["dirty"];
    assert_eq!(new["op"], "upsert");
    assert_eq!(new["hash"], "same");
    assert!(new["blobId"].is_string());
    let delete = &updates[1]["dirty"];
    assert_eq!(delete["entryId"], "old");
    assert_eq!(delete["op"], "delete");
    assert_eq!(delete["baseRevision"], 2);
    let seals = v.log.seals.borrow();
    assert_eq!(seals[0][0], "new.md");
    assert_eq!(seals[0][1], "same");
    assert_eq!(seals[1][0], "deleted.md");
    assert!(seals[1][1].is_null());
}

#[test]
fn exact_owners_win_and_equal_hash_renames_follow_listing_order() {
    let mut v = vault(
        &["owned.md", "new.md", "new.png", "other"],
        vec![
            entry("owned", "owned.md", 1),
            entry("first", "old1", 2),
            entry("second", "old2", 3),
            entry("removed", "gone", 2),
            entry("draft", "draft", 0),
        ],
    );
    v.entries[0].local = None;
    for e in &mut v.entries[3..] {
        e.local.as_mut().unwrap().hash = None;
    }
    let result = run(&v);
    assert_eq!(result.queued_deletes, 1);
    assert!(
        v.log
            .seals
            .borrow()
            .iter()
            .any(|seal| seal[0] == "gone" && seal[1].is_null())
    );
    assert_eq!(result.files_queued_for_upsert, 4);
    let u = v.log.updates.borrow();
    assert_eq!(u[0]["entryId"], "owned");
    assert_eq!(u[1]["entryId"], "first");
    assert_eq!(u[1]["requireBaseBlob"], true);
    assert_eq!(u[2]["entryId"], "second");
    assert_eq!(u[2]["requireBaseBlob"], false);
    assert_eq!(u[2]["dirty"]["blobId"], "blob-second");
    assert_eq!(u[4]["dirty"]["op"], "delete");
    assert_eq!(u[5]["deleteEntry"], true);
}
#[test]
fn local_only_rename_retains_identity_without_a_base() {
    let mut e = entry("a", "old.md", 0);
    e.remote = None;
    let v = vault(&["new.md"], vec![e]);
    run(&v);
    let u = &v.log.updates.borrow()[0];
    assert_eq!(u["entryId"], "a");
    assert_eq!(u["requireBaseBlob"], false);
}
#[test]
fn restores_swapped_owners_in_one_atomic_batch_and_forgets_local_only_owners() {
    for revision in [0, 1] {
        let mut a = entry("a", "b.md", 1);
        a.remote.as_mut().unwrap().path = Some("a.md".into());
        a.dirty = Some(pending(Operation::Upsert, "b.md"));
        let mut b = entry("b", "a.md", revision);
        b.remote.as_mut().unwrap().path = Some("b.md".into());
        let mut v = vault(&["a.md"], vec![a, b]);
        v.excluded.insert("b.md".into());
        run(&v);
        assert_eq!(*v.log.calls.borrow(), ["commit 2"]);
        let u = v.log.updates.borrow();
        assert_eq!(u[0]["local"]["path"], "a.md");
        assert_eq!(u[0]["clearDirty"], true);
        if revision == 0 {
            assert_eq!(u[1]["deleteEntry"], true)
        } else {
            assert_eq!(u[1]["local"]["path"], "b.md")
        }
    }
}
#[test]
fn hidden_rows_never_supply_rename_candidates() {
    let mut v = vault(&["new.md"], vec![entry("a", "hidden", 1)]);
    v.hidden.insert("hidden".into());
    run(&v);
    assert_eq!(v.log.updates.borrow()[0]["clearDirty"], true);
    assert_ne!(v.log.updates.borrow()[1]["entryId"], "a");
    assert_eq!(*v.log.calls.borrow(), ["clear a", "commit 2"]);
}
#[test]
fn confirmed_alias_uses_the_lookup_handle_and_retains_the_owner() {
    let mut v = vault(&[], vec![entry("a", "A.md", 2)]);
    v.lookup.insert("A.md".into(), "a.md".into());
    run(&v);
    assert_eq!(*v.reads.borrow(), [999]);
    assert_eq!(v.log.updates.borrow()[0]["entryId"], "a");
    assert_eq!(v.log.updates.borrow()[0]["local"]["path"], "a.md");
}
#[test]
fn completed_hashes_wait_for_listing_order_before_any_write() {
    let v = vault(&["first.md", "second.md", "third.md"], vec![]);
    v.defer_first.set(true);
    let mut work = std::pin::pin!(attempt(
        &v,
        &v,
        options(&v),
        crate::execution::coordinator::Coordinator::default().watch(),
        || Ok(()),
        || {},
    ));
    assert!(work.as_mut().now_or_never().is_none());
    assert_eq!(*v.reads.borrow(), [0, 1, 2]);
    assert!(v.log.updates.borrow().is_empty());
    assert!(v.log.calls.borrow().is_empty());
    v.finish.set(true);
    let result = work.now_or_never().unwrap().unwrap();
    assert_eq!(result.files_scanned, 3);
    assert_eq!(result.files_queued_for_upsert, 3);
    assert_eq!(result.queued_deletes, 0);
    let updates = v.log.updates.borrow();
    let paths: Vec<_> = updates
        .iter()
        .map(|u| u["local"]["path"].as_str().unwrap())
        .collect();
    assert_eq!(paths, ["first.md", "second.md", "third.md"]);
    assert_eq!(*v.log.calls.borrow(), ["drained", "commit 3"]);
}

#[test]
fn binary_rename_keeps_the_remote_blob_and_authenticates_the_new_path() {
    let v = vault(&["new.png"], vec![entry("image", "old.png", 3)]);
    let summary = run(&v);
    assert_eq!(summary.files_queued_for_upsert, 1);
    assert_eq!(summary.queued_deletes, 0);
    let updates = v.log.updates.borrow();
    assert_eq!(updates.len(), 1);
    let dirty = &updates[0]["dirty"];
    assert_eq!(updates[0]["entryId"], "image");
    assert_eq!(dirty["op"], "upsert");
    assert_eq!(dirty["baseRevision"], 3);
    assert_eq!(dirty["blobId"], "blob-image");
    assert_eq!(dirty["hash"], "same");
    let seals = v.log.seals.borrow();
    assert_eq!(seals.len(), 1);
    assert_eq!(seals[0][0], "new.png");
    assert_eq!(seals[0][1], "same");
}

#[test]
fn matching_pending_edit_refreshes_stats_without_replacing_the_mutation() {
    let mut e = entry("a", "note.md", 7);
    let mut edit = pending(Operation::Upsert, "note.md");
    edit.base_revision = 7;
    edit.hash = Some("same".into());
    edit.blob_id = Some("blob-a".into());
    e.dirty = Some(edit);
    e.local.as_mut().unwrap().local_mtime = None;
    let v = vault(&["note.md"], vec![e]);
    let summary = run(&v);
    assert_eq!(summary.files_queued_for_upsert, 0);
    assert_eq!(summary.queued_deletes, 0);
    assert!(v.log.seals.borrow().is_empty());
    let updates = v.log.updates.borrow();
    assert_eq!(updates.len(), 1);
    assert_eq!(updates[0]["entryId"], "a");
    assert_eq!(updates[0]["local"]["localMtime"], 10.25);
    assert_eq!(updates[0]["local"]["localSize"], 5.);
    assert!(updates[0].get("dirty").is_none());
    assert_ne!(updates[0]["clearDirty"], true);
}

#[test]
fn failed_hash_drains_admitted_reads_without_starting_more_or_committing() {
    let mut v = vault(&["first", "bad", "later"], vec![]);
    v.defer_first.set(true);
    v.fail_second = true;
    let mut run = Box::pin(attempt(
        &v,
        &v,
        options(&v),
        crate::execution::coordinator::Coordinator::default().watch(),
        || Ok(()),
        || {},
    ));
    assert!(run.as_mut().now_or_never().is_none());
    assert_eq!(*v.reads.borrow(), [0, 1]);
    v.finish.set(true);
    assert_eq!(run.now_or_never().unwrap().err(), Some("read failed"));
    assert_eq!(*v.log.calls.borrow(), ["drained"]);
    assert_eq!(*v.reads.borrow(), [0, 1]);
}
#[test]
fn ordinary_updates_are_chunked_but_committed_under_one_watch() {
    let v = Vault {
        files: (0..501).map(|n| (n.to_string(), 1.)).collect(),
        ..Default::default()
    };
    assert_eq!(run(&v).files_queued_for_upsert, 501);
    assert_eq!(*v.log.calls.borrow(), ["commit 500", "commit 1"]);
}

#[test]
fn a_scan_rechecks_the_attachment_before_sending_the_next_batch() {
    let v = Vault {
        files: (0..501).map(|n| (n.to_string(), 1.)).collect(),
        ..Default::default()
    };
    let state = crate::execution::coordinator::Coordinator::default();
    let result = attempt(
        &v,
        &v,
        options(&v),
        state.watch(),
        || {
            if v.log.calls.borrow().is_empty() {
                Ok(())
            } else {
                Err("store changed")
            }
        },
        || {},
    )
    .now_or_never()
    .unwrap();
    assert_eq!(result.err(), Some("store changed"));
    assert_eq!(*v.log.calls.borrow(), ["commit 500"]);
}

#[test]
fn a_discarded_rows_original_path_still_invalidates_the_scan() {
    use crate::execution::coordinator::{Coordinator, Resources};
    let mut v = vault(&[], vec![entry("a", "hidden", 1)]);
    v.hidden.insert("hidden".into());
    let state = Coordinator::default();
    let watch = state.watch();
    let changed = Resources {
        entries: vec![],
        paths: vec!["hidden".into()],
    };
    drop(state.acquire(&changed).now_or_never().unwrap());
    let result = attempt(&v, &v, options(&v), watch, || Ok(()), || {})
        .now_or_never()
        .unwrap();
    assert_eq!(result.err(), Some("stale"));
    assert!(
        v.log.calls.borrow().is_empty(),
        "stale scan attempted a write"
    );
}

#[test]
fn operations_rebuild_a_stale_snapshot_but_do_not_repeat_a_failed_commit() {
    use crate::{
        execution::coordinator::{Coordinator, Resources},
        session::SessionState,
    };
    let state = Coordinator::default();
    let ops = SessionState::default();
    let attempts = Cell::new(0);
    let result = ops
        .reconcile(
            &state,
            || "rules changed",
            || "store changed",
            || {
                Ok((options(&Vault::default()), Vault::default(), async || {
                    attempts.set(attempts.get() + 1);
                    if attempts.get() == 1 {
                        let keys = Resources {
                            entries: vec![],
                            paths: vec!["a.md".into()],
                        };
                        drop(state.acquire(&keys).await);
                    }
                    let mut v = vault(&["a.md"], vec![]);
                    v.fail_commit = true;
                    Ok(v)
                }))
            },
            |e| *e == "stale",
        )
        .now_or_never()
        .unwrap();
    assert_eq!(result.err(), Some("stale"));
    assert_eq!(attempts.get(), 2);
}

#[test]
fn rejects_a_snapshot_invalidated_by_rules_or_store_changes_and_accepts_a_fresh_scan() {
    for reattach in [false, true] {
        let ops = crate::session::SessionState::default();
        let state = crate::execution::coordinator::Coordinator::default();
        let gate = std::rc::Rc::new(crate::test_support::Gate::default());
        let log = std::rc::Rc::new(Log::default());
        gate.close();
        let scan = || {
            ops.reconcile(
                &state,
                || "rules changed",
                || "store changed",
                || {
                    Ok((options(&Vault::default()), Vault::default(), async || {
                        let mut v = vault(&["new.md"], vec![]);
                        v.listing = gate.clone();
                        v.log = log.clone();
                        Ok(v)
                    }))
                },
                |_| false,
            )
        };
        let mut old = std::pin::pin!(scan());
        assert!(old.as_mut().now_or_never().is_none());
        if reattach {
            ops.change_store();
        } else {
            ops.invalidate();
        }
        gate.open();
        assert_eq!(
            old.now_or_never().unwrap().err(),
            Some(if reattach {
                "store changed"
            } else {
                "rules changed"
            })
        );
        // A stale listing must not start hashing or preparing updates.
        assert!(log.updates.borrow().is_empty());
        assert!(log.calls.borrow().is_empty());
        scan().now_or_never().unwrap().unwrap();
        assert_eq!(*log.calls.borrow(), ["commit 1"]);
    }
}

#[test]
fn hash_workers_default_floor_and_fall_back_to_one() {
    let workers = |n| super::Options::new(false, false, false, n).concurrency;
    assert_eq!(workers(None), 8);
    assert_eq!(workers(Some(3.7)), 3);
    assert_eq!(workers(Some(f64::INFINITY)), 1);
    assert_eq!(workers(Some(0.0)), 1);
}

#[test]
fn invalidation_drains_the_running_hash_without_reading_the_next_file() {
    let v = vault(&["first.md", "second.md"], vec![]);
    v.defer_first.set(true);
    let current = Cell::new(true);
    let mut scan = Box::pin(attempt(
        &v,
        &v,
        Options {
            concurrency: 1,
            ..options(&v)
        },
        crate::execution::coordinator::Coordinator::default().watch(),
        || current.get().then_some(()).ok_or("rules changed"),
        || panic!("stale scan wrote entries"),
    ));
    assert!(scan.as_mut().now_or_never().is_none());
    current.set(false);
    assert!(scan.as_mut().now_or_never().is_none());
    v.finish.set(true);
    assert_eq!(scan.now_or_never().unwrap().err(), Some("rules changed"));
    assert_eq!(*v.reads.borrow(), [0]);
    assert_eq!(*v.log.calls.borrow(), ["drained"]);
    assert!(v.log.seals.borrow().is_empty());
}

#[test]
fn legacy_selection_preserves_a_v3_local_only_entry_on_a_missing_path() {
    let mut stored = entry("a", "a.md", 0);
    stored.remote = None;
    let local = stored.local.as_mut().unwrap();
    local.blob_id = None;
    local.v3 = Some(
        serde_json::from_value(serde_json::json!({
            "metadataKeyVersion":1,"contentKeyVersion":1,"length":5,
            "contentRef":{"rootKind":"block","rootId":"00000000-0000-4000-8000-00000000000c"}
        }))
        .unwrap(),
    );
    let v = vault(&[], vec![stored]);
    let result = attempt(
        &v,
        &v,
        options(&v),
        crate::execution::coordinator::Coordinator::default().watch(),
        || Ok(()),
        || panic!("unexpected write"),
    )
    .now_or_never()
    .unwrap();
    assert!(result.is_err());
    assert!(v.log.updates.borrow().is_empty());
}

fn installed_v3(id: &str, path: &str, hash: &str) -> Entry {
    let mut installed = entry(id, path, 1);
    installed.base_is_v3 = true;
    for row in installed.local.iter_mut().chain(&mut installed.remote) {
        row.blob_id = None;
        row.hash = Some(hash.to_owned());
        row.v3 = Some(
            serde_json::from_value(serde_json::json!({
                "metadataKeyVersion":1,"contentKeyVersion":1,"length":5,
                "contentRef":{"rootKind":"block","rootId":"00000000-0000-4000-8000-00000000000c"}
            }))
            .unwrap(),
        );
    }
    installed
}

#[test]
fn missing_or_renamed_v3_files_preserve_identity_and_allow_other_edits() {
    for renamed in [false, true] {
        let installed = installed_v3(
            "00000000-0000-4000-8000-00000000000a",
            "installed.md",
            &"aa".repeat(32),
        );
        let mut files = vec!["new.md"];
        if renamed {
            files.push("v3-renamed.md");
        }
        let v = vault(&files, vec![installed]);
        let summary = run(&v);
        assert_eq!(summary.queued_deletes, usize::from(!renamed));
        assert_eq!(summary.files_queued_for_upsert, 1 + usize::from(renamed));
        let updates = v.log.updates.borrow();
        assert_eq!(updates.len(), 2);
        assert!(updates.iter().any(|u| u["local"]["path"] == "new.md"));
        assert!(updates.iter().any(|u| u["local"]["entryId"]
            == "00000000-0000-4000-8000-00000000000a"
            && u["local"]["deleted"] == !renamed));
    }
}

#[test]
fn an_unconfirmed_occupant_protects_every_move_source_from_deletion() {
    let coordinator = crate::execution::coordinator::Coordinator::default();
    let mut occupant = installed_v3("c", "pending.md", &"cc".repeat(32));
    occupant.local = None;
    occupant.base_is_v3 = false;
    let mut entries = vec![];
    for (suffix, path) in [("a", "a.md"), ("b", "b.md")] {
        let id = format!("00000000-0000-4000-8000-00000000000{suffix}");
        let hash = suffix.repeat(64);
        coordinator.rescan_move(&id, path, "pending.md", &hash, Some(&occupant.entry_id));
        entries.push(installed_v3(&id, path, &hash));
    }
    entries.push(occupant);
    entries.push(entry("other", "unrelated.md", 1));
    let v = vault(&["pending.md"], entries);
    let summary = attempt(&v, &v, options(&v), coordinator.watch(), || Ok(()), || {})
        .now_or_never()
        .unwrap()
        .unwrap();
    assert_eq!(summary.queued_deletes, 1);
    assert!(
        v.log
            .seals
            .borrow()
            .iter()
            .any(|seal| seal[0] == "unrelated.md" && seal[1].is_null())
    );
    assert_eq!(v.log.updates.borrow().len(), 1);
}

#[test]
fn unsupported_installed_key_preserves_edits_and_missing_files_during_scan() {
    for missing in [false, true] {
        let mut installed = installed_v3("a", "installed.md", "same");
        for row in installed.local.iter_mut().chain(&mut installed.remote) {
            row.v3.as_mut().unwrap().content_key_version = std::num::NonZeroU32::new(2);
        }
        let mut files = vec!["new.md"];
        if !missing {
            files.push("installed.md");
        }
        let v = vault(&files, vec![installed]);
        let summary = run(&v);
        assert_eq!(summary.queued_deletes, 0);
        assert_eq!(summary.files_queued_for_upsert, 1);
        assert_eq!(*v.reads.borrow(), [0]);
        assert_eq!(v.log.updates.borrow()[0]["local"]["path"], "new.md");
    }
}

#[test]
fn installed_and_interrupted_v3_rows_do_not_block_unrelated_scan_work() {
    let installed = installed_v3("a", "installed.md", "same");
    let mut interrupted = installed_v3("b", "pending.md", "same");
    interrupted.local = None;
    interrupted.base_is_v3 = false;
    let v = vault(
        &["installed.md", "pending.md", "new.md"],
        vec![installed, interrupted],
    );
    let summary = run(&v);
    assert_eq!(summary.files_queued_for_upsert, 1);
    assert_eq!(summary.queued_deletes, 0);
    assert_eq!(*v.reads.borrow(), [2]);
    assert_eq!(v.log.updates.borrow()[0]["local"]["path"], "new.md");
}

#[test]
fn over_budget_files_remain_present_and_do_not_block_other_changes() {
    let mut tracked = entry("large", "large.bin", 2);
    tracked.local.as_mut().unwrap().hash = Some("old".into());
    let mut missing = entry("other", "original.bin", 3);
    let old = missing.local.as_mut().unwrap();
    old.hash = Some("different".into());
    // A rename may include an edit that changes the file length.
    old.local_size = Some(4.);
    let mut v = vault(
        &["large.bin", "renamed.bin", "note.md"],
        vec![tracked, missing],
    );
    v.deferred
        .extend(["large.bin".into(), "renamed.bin".into()]);
    let result = run(&v);
    assert_eq!(result.files_scanned, 3);
    assert_eq!(result.files_queued_for_upsert, 1);
    assert_eq!(result.queued_deletes, 0);
    assert_eq!(*v.reads.borrow(), [2]);
    assert_eq!(v.log.updates.borrow()[0]["local"]["path"], "note.md");
}

#[test]
fn typed_scan_matches_the_host_projection() {
    use crate::test_support::Memory;
    use serde_json::json;
    use sync_vault_store::{
        fixture::{apply, ask, block_on, local, mutation, remote},
        query,
    };
    let store = Memory::default();
    apply(&store, json!({"applyRemote":remote("a","old.md",1)})).unwrap();
    apply(
        &store,
        json!({"reconcile":[{"entryId":"a","local":local("a","new.md"),"dirty":mutation("a")}]}),
    )
    .unwrap();
    let mut blocked = mutation("b");
    blocked["status"] = json!("blocked");
    blocked["blockedReason"] = json!("incompatible_path");
    apply(&store, json!({"markDirty":{"mutation":blocked}})).unwrap();
    // The scanner consumes a narrower projection than the stored snapshot.
    let expected: Vec<Entry> =
        serde_json::from_value(ask(&store, json!("reconcileStates"))).unwrap();
    let entries: Vec<_> = block_on(query(&store, read::ReconcileStates))
        .unwrap()
        .into_iter()
        .map(Entry::from)
        .collect();
    assert_eq!(json!(entries), json!(expected));
}

#[test]
fn hash_refills_follow_live_targets_and_keep_the_host_cap() {
    let mut v = vault(&["a", "b", "c", "d", "e", "f", "g", "h"], vec![]);
    v.hash_gates.resize_with(v.files.len(), Default::default);
    for gate in &v.hash_gates {
        gate.close();
    }
    let mut scan = Box::pin(attempt(
        &v,
        &v,
        Options {
            concurrency: 3,
            ..options(&v)
        },
        crate::execution::coordinator::Coordinator::default().watch(),
        || Ok(()),
        || {},
    ));
    let mut pending = |started| {
        assert!(scan.as_mut().now_or_never().is_none());
        assert_eq!(v.reads.borrow().len(), started);
    };
    pending(3);
    v.hash_limit.set(Some(1));
    v.hash_gates[0].open();
    pending(3);
    v.hash_gates[1].open();
    v.hash_gates[2].open();
    pending(4);
    v.hash_limit.set(Some(10));
    v.hash_gates[3].open();
    pending(7);
    for gate in &v.hash_gates[4..] {
        gate.open();
    }
    assert_eq!(scan.now_or_never().unwrap().unwrap().files_scanned, 8);
}
