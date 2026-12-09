mod disk;
mod encrypted;
mod failures;
mod journal;
mod paths;
mod recovery;
mod replica;
mod roundtrip;
use crate::store::{self, Query};
use disk::Disk;

use super::*;
use crate::test_support::Gate;
use futures_util::FutureExt;
use serde_json::{Value, json};
use std::{
    cell::{Cell, RefCell},
    collections::{HashMap, VecDeque},
};

const TEST_TIME: crate::rules::LocalTime = crate::rules::LocalTime {
    year: 2026,
    month: 1,
    day: 2,
    hour: 3,
    minute: 4,
    second: 5,
};

type Result<T> = std::result::Result<T, String>;

#[derive(Default)]
struct Vault {
    remote: Option<std::rc::Rc<roundtrip::Remote>>,
    pages: RefCell<VecDeque<Result<Page>>>,
    requests: RefCell<Vec<Value>>,
    cursor: Cell<u64>,
    checkpoints: RefCell<Vec<u64>>,
    progress: RefCell<Vec<(bool, usize, usize)>>,
    decoded: RefCell<Vec<String>>,
    downloads: RefCell<Vec<String>>,
    applied: RefCell<Vec<Application>>,
    reserved: RefCell<HashSet<usize>>,
    peak: Cell<usize>,
    retry: Cell<usize>,
    fail_checkpoint: Option<u64>,
    fail_apply: bool,
    fail_decode: bool,
    encrypted: Option<payload::Payloads<encrypted::Host<encrypted::Downloads>>>,
    fail_content: Option<String>,
    first: Gate,
    next_page: Gate,
    decode_first: Gate,
    write: Gate,
    markers: RefCell<Vec<Marker>>,
    selection: RefCell<Option<SelectionCheck<(u64, u32)>>>,
    scans: Cell<usize>,
    lookups: RefCell<Vec<Vec<String>>>,
    excluded: HashSet<String>,
    remember: Cell<Option<bool>>,
    disk: Disk,
    // None captures plans only. Live tests also execute writes against the disk and store.
    execution: Option<Options>,

    prefer_remote: bool,
    denied: HashSet<String>,
    rollbacks: RefCell<Vec<Value>>,
    recoveries: Cell<usize>,
}
fn state(id: &str, seq: u64) -> State {
    State {
        entry_id: id.into(),
        revision: 1,
        updated_seq: seq,
        updated_at: 0.,
        deleted: false,
        blob_id: Some(id.into()),
        blob_size: None,
        encrypted_metadata: format!("{id}.md"),
    }
}
fn at(id: &str, path: &str, seq: u64, revision: u64) -> State {
    State {
        encrypted_metadata: path.into(),
        revision,
        ..state(id, seq)
    }
}

fn page(target: u64, more: bool, entries: Vec<State>) -> Page {
    Page {
        target_cursor: target,
        has_more: more,
        next_after: entries.last().map(|e| After {
            entry_id: e.entry_id.clone(),
            updated_seq: e.updated_seq,
        }),
        entries,
    }
}
fn options() -> Options {
    Options {
        read_only: false,
        atomic_writes: true,
        selection: true,
        check_exclusions: false,
        concurrency: 3,
        window_size: 1,
    }
}
impl Vault {
    fn new(pages: Vec<Page>) -> Self {
        Self {
            pages: RefCell::new(pages.into_iter().map(Ok).collect()),
            ..Self::default()
        }
    }
    fn live(pages: Vec<Page>, blobs: &[(&str, &str)]) -> Self {
        let mut v = Self::new(pages);
        v.execution = Some(Options {
            window_size: 100,
            ..options()
        });
        for (id, body) in blobs {
            v.disk
                .blobs
                .insert(id.to_string(), body.as_bytes().to_vec());
        }
        v
    }
    fn service(&self) -> PullService<'_, Self> {
        PullService::new(
            Default::default(),
            self,
            Options {
                check_exclusions: !self.disk.hidden.is_empty(),
                ..self.execution.unwrap_or_else(options)
            },
        )
    }
    fn pull(&self) -> Result<ResultSummary> {
        let result = self
            .service()
            .pull_once()
            .now_or_never()
            .expect("blocked pull");
        self.drained();
        result
    }
    fn drained(&self) {
        assert!(self.reserved.borrow().is_empty());
    }
    fn recover_ids(&self, ids: &[&str]) -> Result<()> {
        let result = self
            .service()
            .recover_entry_states(ids.iter().map(|s| s.to_string()).collect())
            .now_or_never()
            .unwrap();
        self.drained();
        result
    }
}
impl SelectionStore for Vault {
    type Error = String;
    async fn markers(&self) -> Result<Vec<Marker>> {
        self.scans.set(self.scans.get() + 1);
        Ok(self.markers.borrow().clone())
    }
    fn needs_scan(&self) -> bool {
        self.selection
            .borrow()
            .as_ref()
            .is_none_or(SelectionCheck::needs_scan)
    }
    fn remember(&self, clear: bool) {
        if let Some(check) = self.selection.borrow().as_ref() {
            check.remember(clear);
        }
        self.remember.set(Some(clear))
    }
    async fn excluded(&self, path: &str) -> Result<bool> {
        Ok(self
            .disk
            .selection(path, false)
            .is_some_and(|s| s.excluded_by_device)
            || self.excluded.contains(path))
    }
}
impl Store for Vault {
    fn invalid(message: &str) -> String {
        message.into()
    }
    async fn cursor(&self) -> Result<u64> {
        Ok(self.cursor.get())
    }
    async fn checkpoint(&self, cursor: u64) -> Result<()> {
        if Some(cursor) == self.fail_checkpoint {
            return Err("checkpoint".into());
        }
        self.checkpoints.borrow_mut().push(cursor);
        self.cursor.set(cursor);
        Ok(())
    }
    async fn entry(&self, id: &str) -> Result<Option<Row>> {
        store::query(self.disk.tables(), Query::Entry(id.into())).await
    }
    async fn owner(&self, path: &str) -> Result<Option<Row>> {
        store::query(self.disk.tables(), Query::EntryAt(path.into())).await
    }
    async fn remote(&self, id: &str) -> Result<Option<Row>> {
        store::query(self.disk.tables(), Query::Remote(id.into())).await
    }
    async fn remotes(&self) -> Result<Vec<Row>> {
        store::query(self.disk.tables(), Query::Remotes).await
    }
    async fn local(&self, id: &str) -> Result<Option<Row>> {
        store::query(self.disk.tables(), Query::Local(id.into())).await
    }
    async fn local_at(&self, path: &str) -> Result<Option<Row>> {
        store::query(self.disk.tables(), Query::LocalAt(path.into())).await
    }
    async fn stored(&self, id: &str) -> Result<Option<StoredEntry>> {
        store::query(self.disk.tables(), Query::State(id.into())).await
    }
    async fn dirty(&self, id: &str) -> Result<Option<Pending>> {
        store::query(self.disk.tables(), Query::Dirty(id.into())).await
    }
    async fn mutations(&self) -> Result<Vec<Pending>> {
        store::query(
            self.disk.tables(),
            Query::Pending {
                limit: None,
                exclude: vec![],
            },
        )
        .await
    }
    async fn lookup_markers(&self, ids: &[String]) -> Result<Vec<Option<Marker>>> {
        self.lookups.borrow_mut().push(ids.to_vec());
        Ok(ids
            .iter()
            .map(|id| {
                self.markers
                    .borrow()
                    .iter()
                    .find(|m| m.entry_id == *id)
                    .cloned()
            })
            .collect())
    }
    async fn save_markers(&self, files: &[Marker]) -> Result<()> {
        let mut markers = self.markers.borrow_mut();
        let ids: HashSet<_> = files.iter().map(|m| &m.entry_id).collect();
        markers.retain(|m| !ids.contains(&m.entry_id));
        markers.extend_from_slice(files);
        Ok(())
    }
    async fn remove_markers(&self, ids: &[String]) -> Result<()> {
        self.markers
            .borrow_mut()
            .retain(|m| !ids.contains(&m.entry_id));
        Ok(())
    }
    async fn recover(&self, state: &crate::coordinator::Coordinator) -> Result<()> {
        if self.disk.identity.is_some() {
            let journals = crate::recovery::host::Journals::new(self.disk.host(&self.disk));
            crate::recovery::recover(state, &window::Owners(self), &&journals).await?;
        }
        self.recoveries.set(self.recoveries.get() + 1);
        Ok(())
    }
}
impl Listing for Vault {
    async fn authorize(&self) -> Result<()> {
        Ok(())
    }
    async fn list(&self, r: &Request) -> Result<Page> {
        self.requests.borrow_mut().push(json!(r));
        if let Some(remote) = &self.remote {
            return Ok(remote.list(r));
        }
        if r.after.is_some() {
            self.next_page.wait().await
        }
        self.pages
            .borrow_mut()
            .pop_front()
            .expect("unexpected page")
    }
    async fn decrypt(&self, s: &State) -> Result<Metadata> {
        self.decoded.borrow_mut().push(s.entry_id.clone());
        if s.entry_id == "a" {
            self.decode_first.wait().await
        }
        if let Some(payloads) = &self.encrypted {
            return payloads
                .host
                .context
                .cipher
                .decrypt_metadata(&s.encrypted_metadata, &s.context())
                .await
                .map_err(|e| format!("metadata authentication: {e:?}"));
        }
        if self.fail_decode || s.encrypted_metadata == "invalid" {
            return Err(s.entry_id.clone());
        }
        Ok(Metadata {
            path: s.encrypted_metadata.clone(),
            hash: (!s.deleted).then(|| {
                if self.execution.is_some() {
                    s.blob_id
                        .as_ref()
                        .map(|id| disk::hash(&self.disk.blobs[id]))
                        .unwrap_or_default()
                } else {
                    "hash".into()
                }
            }),
        })
    }
    async fn progress(&self, p: &Progress) -> Result<()> {
        self.progress
            .borrow_mut()
            .push((p.total_known, p.completed_entries, p.total_entries));
        Ok(())
    }
    fn behind(&self) -> String {
        "behind".into()
    }
    fn waiting(&self, ids: &[String]) -> String {
        ids.join(",")
    }
    fn check(&self) -> Result<()> {
        Ok(())
    }
    fn changed(&self) -> Result<()> {
        Ok(())
    }
    fn rollback(&self, e: Rollback<'_>) -> Result<()> {
        self.rollbacks.borrow_mut().push(json!([
            e.entry_id,
            e.path,
            e.local_revision,
            e.remote_revision
        ]));
        Ok(())
    }
    async fn hidden(&self, path: &str) -> Result<bool> {
        Ok(self.disk.hidden.contains(path))
    }
    fn allowed(&self, path: &str, deleted: bool) -> Result<bool> {
        Ok(self.disk.selection(path, deleted).map_or_else(
            || deleted || !self.denied.contains(path),
            |s| s.accept_remote,
        ))
    }
    fn managed(&self, path: &str) -> Result<bool> {
        Ok(self
            .disk
            .selection(path, false)
            .map_or_else(|| path.starts_with(".obsidian/"), |s| s.prefer_remote))
    }
    async fn same(&self, a: &str, b: &str) -> Result<bool> {
        Ok(a == b)
    }
}
impl Workspace for Vault {
    async fn pending_metadata(&self, p: &Pending) -> Result<Metadata> {
        if let Some(payloads) = &self.encrypted {
            return payloads
                .host
                .context
                .cipher
                .decrypt_metadata(
                    &p.encrypted_metadata,
                    &p.context().ok_or("invalid revision")?,
                )
                .await
                .map_err(|e| format!("{e:?}"));
        }
        Ok(Metadata {
            path: p.encrypted_metadata.clone(),
            hash: self.disk.tables.get(&p.entry_id).unwrap().pending_hash,
        })
    }
    async fn exists(&self, path: &str) -> Result<bool> {
        Ok(self.disk.files.borrow().contains_key(path))
    }
    fn local_time(&self) -> Result<crate::rules::LocalTime> {
        Ok(TEST_TIME)
    }
    async fn record_changed(
        &self,
        state: &crate::coordinator::Coordinator,
        slot: usize,
        _: &String,
    ) -> Result<()> {
        let paths = self.disk.changed_paths.take();
        self.record(state, slot, &paths).await
    }
    fn retry(&self, e: &String) -> bool {
        e == "stale"
    }
    fn stale(&self) -> String {
        "stale".into()
    }
    async fn estimate(&self, _: &[u64], _: &[String]) -> Result<f64> {
        Ok(1.)
    }
    async fn reserve(&self, slot: usize, bytes: f64) -> Result<()> {
        if let Some(payloads) = &self.encrypted {
            payloads.reserve(slot, bytes).await?;
        }
        assert!(self.reserved.borrow_mut().insert(slot));
        self.peak
            .set(self.peak.get().max(self.reserved.borrow().len()));
        Ok(())
    }
    fn release(&self, slot: usize) {
        if let Some(payloads) = &self.encrypted {
            payloads.release(slot);
        }
        assert!(self.reserved.borrow_mut().remove(&slot))
    }
    async fn hash(&self, _: usize, path: &str) -> Result<Option<String>> {
        self.disk.hash(path).await
    }
    async fn record(
        &self,
        state: &crate::coordinator::Coordinator,
        slot: usize,
        paths: &[String],
    ) -> Result<()> {
        for path in paths {
            crate::local::events::observe_pull(
                state.clone(),
                window::Owners(self),
                &self.disk,
                path.clone(),
                self.hash(slot, path),
            )
            .await?;
        }
        Ok(())
    }
    async fn content(&self, slot: usize, r: &Download<'_>) -> Result<()> {
        assert!(self.reserved.borrow().contains(&slot));
        let id = &r.state.entry_id;
        if r.content == Content::Adopt
            && let Some(payloads) = &self.encrypted
        {
            return payloads.content(slot, r).await;
        }
        if !matches!(r.content, Content::Download) {
            return Ok(());
        }
        self.downloads.borrow_mut().push(id.clone());
        if id == "a" {
            self.first.wait().await
        }
        if self.fail_content.as_ref() == Some(id) {
            return Err("download".into());
        }
        if self.execution.is_some() {
            if let Some(payloads) = &self.encrypted {
                payloads.content(slot, r).await?;
                self.disk.encrypted(id, &payloads.slot(slot)?.blob(id)?);
            } else {
                let bytes = self.disk.blobs[r.state.blob_id.as_ref().unwrap()].clone();
                assert_eq!(disk::hash(&bytes), r.hash);
                self.disk.prepare(r, bytes);
            }
        }
        Ok(())
    }
    async fn merge(
        &self,
        slot: usize,
        id: &str,
        dirty: &Pending,
        base: &Base,
    ) -> Result<Option<Merge>> {
        match &self.encrypted {
            Some(payloads) => payloads.merge(slot, id, dirty, base).await,
            None => Ok(None),
        }
    }
    fn policy(&self) -> Result<String> {
        Ok(if self.prefer_remote {
            "prefer-remote"
        } else {
            "conflict-copy"
        }
        .into())
    }
    async fn copy(&self, _: usize, from: &str, to: &str) -> Result<()> {
        self.disk.copy(from, to);
        Ok(())
    }
    fn files_changed(&self, error: &String) -> bool {
        error == "stale" && !self.disk.changed_paths.borrow().is_empty()
    }
    fn failed(&self, _: &FileEvent, _: &str) -> Result<()> {
        Ok(())
    }
    async fn apply(&self, slot: usize, app: &Application) -> Result<AppliedFiles> {
        assert!(self.reserved.borrow().contains(&slot));
        self.write.wait().await;
        if self.fail_apply {
            return Err("apply".into());
        }
        if self.retry.get() > 0 && app.locks.entry_ids == ["b"] {
            self.retry.set(self.retry.get() - 1);
            return Err(self.stale());
        }
        self.applied.borrow_mut().push(app.clone());
        if self.execution.is_some() {
            execute(&self.disk, app).await
        } else {
            Ok(AppliedFiles::default())
        }
    }
}

#[test]
fn metadata_drains_all_workers_and_reports_first_manifest_error() {
    let mut v = Vault::new(vec![page(
        3,
        false,
        vec![state("a", 1), state("b", 2), state("c", 3)],
    )]);
    v.fail_decode = true;
    v.decode_first.close();
    let service = PullService::new(
        Default::default(),
        &v,
        Options {
            concurrency: 2,
            ..options()
        },
    );
    let mut run = std::pin::pin!(service.pull_once());
    assert!(run.as_mut().now_or_never().is_none());
    assert_eq!(*v.decoded.borrow(), ["a", "b", "c"]);
    v.decode_first.open();
    assert_eq!(run.now_or_never().unwrap().err().unwrap(), "a");
    v.drained();
}
#[test]
fn conflicting_revisions_abort_before_applying_the_window() {
    let first = state("a", 1);
    let second = State {
        revision: 2,
        encrypted_metadata: "renamed.md".into(),
        ..state("a", 2)
    };
    for pages in [
        vec![page(2, false, vec![first.clone(), second.clone()])],
        vec![page(2, true, vec![first]), page(2, false, vec![second])],
    ] {
        let v = Vault::new(pages);
        let service = PullService::new(
            Default::default(),
            &v,
            Options {
                window_size: 2,
                ..options()
            },
        );
        let error = service.pull_once().now_or_never().unwrap().err().unwrap();
        assert!(error.contains("conflicting revisions"), "{error}");
        assert!(v.downloads.borrow().is_empty());
        assert!(v.applied.borrow().is_empty());
        assert!(v.checkpoints.borrow().is_empty());
        v.drained();
    }
}

#[test]
fn conflicting_prefetch_preserves_only_the_committed_checkpoint() {
    let v = Vault::new(vec![
        page(2, true, vec![state("a", 1)]),
        page(
            2,
            false,
            vec![State {
                revision: 2,
                ..state("a", 2)
            }],
        ),
    ]);
    assert!(v.pull().err().unwrap().contains("conflicting revisions"));
    assert_eq!(*v.checkpoints.borrow(), [1]);
    assert_eq!(v.applied.borrow().len(), 1);
}

#[test]
fn recovery_rejects_conflicting_revisions_for_a_requested_entry() {
    let v = Vault::new(vec![page(
        2,
        false,
        vec![
            state("a", 1),
            State {
                revision: 2,
                ..state("a", 2)
            },
        ],
    )]);
    assert!(
        v.recover_ids(&["a"])
            .unwrap_err()
            .contains("conflicting revisions")
    );
    assert!(v.applied.borrow().is_empty());
    assert!(v.downloads.borrow().is_empty());
}

#[test]
fn prefetch_stays_one_page_ahead_and_deduplicates_before_decrypt() {
    let v = Vault::new(vec![
        page(3, true, vec![state("a", 1)]),
        page(3, true, vec![state("a", 1), state("b", 2)]),
        page(3, false, vec![state("c", 3)]),
    ]);
    v.first.close();
    let service = v.service();
    let mut run = std::pin::pin!(service.pull_once());
    assert!(run.as_mut().now_or_never().is_none());
    assert_eq!(v.requests.borrow().len(), 2);
    assert_eq!(
        v.requests.borrow()[1]["after"],
        json!({"entryId":"a","updatedSeq":1})
    );
    assert_eq!(v.requests.borrow()[1]["targetCursor"], 3);
    assert_eq!(v.cursor.get(), 0);
    v.first.open();
    let result = run.now_or_never().unwrap().unwrap();
    assert_eq!(result.totals.entries_applied, 3);
    assert_eq!(*v.decoded.borrow(), ["a", "b", "c"]);
    assert_eq!(*v.checkpoints.borrow(), [1, 2, 3]);
    assert_eq!(v.progress.borrow().last(), Some(&(true, 3, 3)));
    v.drained();
}
#[test]
fn progress_counts_received_revisions_even_when_the_last_page_shrinks() {
    for removed in [false, true] {
        let end = if removed { vec![] } else { vec![state("e", 5)] };
        let v = Vault::new(vec![
            page(5, true, vec![state("a", 1), state("b", 2)]),
            page(5, true, vec![state("c", 3), state("d", 4)]),
            page(5, false, end),
        ]);
        let count = if removed { 4 } else { 5 };
        let result = v.pull().unwrap();
        assert_eq!(result.cursor, 5);
        assert_eq!(result.totals.entries_applied, count as u64);
        assert!(v.progress.borrow().contains(&(false, 2, 2)));
        assert_eq!(v.progress.borrow().last(), Some(&(true, count, count)));
        assert!(
            v.progress
                .borrow()
                .iter()
                .all(|&(sealed, done, total)| done <= total && (!sealed || total == count))
        );
    }
}
#[test]
fn progress_never_acknowledges_a_failed_checkpoint() {
    let mut v = Vault::new(vec![
        page(4, true, vec![state("a", 1), state("b", 2)]),
        page(4, false, vec![state("c", 3), state("d", 4)]),
    ]);
    v.fail_checkpoint = Some(4);
    assert_eq!(v.pull().err().unwrap(), "checkpoint");
    assert_eq!(v.cursor.get(), 2);
    assert_eq!(v.progress.borrow().last(), Some(&(true, 2, 4)));
}
#[test]
fn failed_prefetch_waits_for_the_current_checkpoint() {
    for metadata in [false, true] {
        let v = Vault::new(vec![page(2, true, vec![state("a", 1)])]);
        let next = if metadata {
            let mut bad = state("b", 2);
            bad.encrypted_metadata = "invalid".into();
            Ok(page(2, false, vec![bad]))
        } else {
            Err("prefetch".into())
        };
        v.pages.borrow_mut().push_back(next);
        v.first.close();
        let service = v.service();
        let mut run = std::pin::pin!(service.pull_once());
        assert!(run.as_mut().now_or_never().is_none());
        assert!(v.pages.borrow().is_empty());
        assert_eq!(v.cursor.get(), 0);
        assert!(v.applied.borrow().is_empty());
        v.first.open();
        let error = run.now_or_never().unwrap().err().unwrap();
        assert_eq!(error, if metadata { "b" } else { "prefetch" });
        assert_eq!(*v.checkpoints.borrow(), [1]);
        assert_eq!(*v.downloads.borrow(), ["a"]);
        assert_eq!(v.applied.borrow().len(), 1);
        v.drained();
    }
}
#[test]
fn apply_error_wins_but_waits_for_outstanding_prefetch() {
    let mut v = Vault::new(vec![page(2, true, vec![state("a", 1)])]);
    v.pages.borrow_mut().push_back(Err("prefetch".into()));
    v.fail_apply = true;
    v.next_page.close();
    let service = v.service();
    let mut run = std::pin::pin!(service.pull_once());
    assert!(run.as_mut().now_or_never().is_none());
    v.next_page.open();
    assert_eq!(run.now_or_never().unwrap().err().unwrap(), "apply");
    assert_eq!(v.cursor.get(), 0);
    v.drained()
}
#[test]
fn workers_are_bounded_and_ready_groups_wait_for_manifest_order() {
    let v = Vault::new(vec![page(
        12,
        false,
        (0..12)
            .map(|i| state(&char::from(b'a' + i).to_string(), u64::from(i) + 1))
            .collect(),
    )]);
    v.first.close();
    v.write.close();
    let service = v.service();
    let mut run = std::pin::pin!(service.pull_once());
    assert!(run.as_mut().now_or_never().is_none());
    assert_eq!(*v.downloads.borrow(), ["a", "b", "c"]);
    assert!(v.applied.borrow().is_empty());
    v.first.open();
    assert!(run.as_mut().now_or_never().is_none());
    assert_eq!(v.reserved.borrow().len(), 3);
    v.write.open();
    assert_eq!(
        run.now_or_never().unwrap().unwrap().totals.files_written,
        12
    );
    assert_eq!(v.peak.get(), 3);
    for (i, app) in v.applied.borrow().iter().enumerate() {
        assert_eq!(
            app.files[0].path,
            format!("{}.md", char::from(b'a' + i as u8))
        )
    }
    v.drained()
}
#[test]
fn failed_later_worker_drains_earlier_download_without_writing() {
    let mut v = Vault::new(vec![page(
        3,
        false,
        vec![state("a", 1), state("b", 2), state("c", 3)],
    )]);
    v.fail_content = Some("b".into());
    v.first.close();
    let service = v.service();
    let mut run = std::pin::pin!(service.pull_once());
    assert!(run.as_mut().now_or_never().is_none());
    v.first.open();
    assert_eq!(run.now_or_never().unwrap().err().unwrap(), "download");
    assert!(v.applied.borrow().is_empty());
    v.drained()
}
#[test]
fn stale_retry_preserves_completed_groups_and_totals() {
    for retries in [1, 3] {
        let v = Vault::new(vec![page(2, false, vec![state("a", 1), state("b", 2)])]);
        v.retry.set(retries);
        let result = v.pull();
        if retries == 1 {
            assert_eq!(result.unwrap().totals.entries_applied, 2);
            assert_eq!(*v.downloads.borrow(), ["a", "b", "b"])
        } else {
            assert_eq!(result.err().unwrap(), "stale");
            assert_eq!(v.cursor.get(), 0);
            assert_eq!(v.applied.borrow().len(), 1)
        }
    }
}
#[test]
fn read_only_bypasses_journals_and_local_snapshots() {
    let v = Vault::new(vec![page(1, false, vec![state("a", 1)])]);
    PullService::new(
        Default::default(),
        &v,
        Options {
            read_only: true,
            atomic_writes: false,
            ..options()
        },
    )
    .pull_once()
    .now_or_never()
    .unwrap()
    .unwrap();
    assert_eq!(v.recoveries.get(), 0);
    let app = &v.applied.borrow()[0];
    assert!(app.disk.is_empty());
    assert!(
        !app.writes
            .iter()
            .any(|w| matches!(w, Write::Journal { .. }))
    );
    assert!(matches!(app.writes[0], Write::Install { .. }));
}
#[test]
fn journal_precedes_store_commit_and_is_cleaned_afterwards() {
    let v = Vault::new(vec![page(1, false, vec![state("a", 1)])]);
    PullService::new(
        Default::default(),
        &v,
        Options {
            atomic_writes: false,
            ..options()
        },
    )
    .pull_once()
    .now_or_never()
    .unwrap()
    .unwrap();
    let app = &v.applied.borrow()[0];
    // Markdown keeps the replaced text so the install can compare it.
    assert!(matches!(app.writes[0], Write::Journal { text: true, .. }));
    assert!(matches!(app.writes[1], Write::Upsert { .. }));
    assert_eq!(app.cleanup, ["a"]);
}

fn marker() -> Marker {
    Marker {
        entry_id: "a".into(),
        path: "a.md".into(),
        revision: 1,
    }
}
fn deleted(id: &str, path: &str, seq: u64, revision: u64) -> State {
    State {
        deleted: true,
        blob_id: None,
        ..at(id, path, seq, revision)
    }
}
#[test]
fn cached_exclusions_lookup_only_changed_ids_until_rules_change() {
    let cache = std::rc::Rc::new(SelectionCache::default());
    let mut v = Vault::new(vec![page(1, false, vec![state("note", 1)])]);
    for i in 0..10_000 {
        let path = format!("Archive/{i}.md");
        v.excluded.insert(path.clone());
        v.markers.borrow_mut().push(Marker {
            entry_id: i.to_string(),
            path,
            revision: 1,
        });
    }
    v.selection.replace(Some(cache.begin(Some((0, 1)))));
    assert!(
        !has_newly_included_files(&v)
            .now_or_never()
            .unwrap()
            .unwrap()
    );
    v.selection.replace(Some(cache.begin(Some((0, 1)))));
    assert_eq!(v.pull().unwrap().totals.entries_applied, 1);
    assert_eq!(v.scans.get(), 1);
    assert_eq!(*v.lookups.borrow(), [vec!["note"]]);
    v.excluded.remove("Archive/1.md");
    v.selection.replace(Some(cache.begin(Some((0, 2)))));
    assert!(
        has_newly_included_files(&v)
            .now_or_never()
            .unwrap()
            .unwrap()
    );
    assert_eq!(v.scans.get(), 2);
}

#[test]
fn changed_recovery_target_preserves_the_marker_and_checkpoint() {
    let v = Vault::new(vec![
        page(1, false, vec![]),
        page(2, false, vec![at("a", "a.md", 2, 2)]),
    ]);
    v.cursor.set(1);
    v.markers.borrow_mut().push(marker());
    assert!(
        v.pull()
            .err()
            .unwrap()
            .contains("changed its target cursor")
    );
    assert_eq!(v.cursor.get(), 1);
    assert!(v.applied.borrow().is_empty());
    let markers = v.markers.borrow();
    assert_eq!(markers.len(), 1);
    assert_eq!(markers[0].entry_id, "a");
    assert_eq!(markers[0].revision, 1);
}

#[test]
fn newly_included_files_use_the_same_snapshot_then_clear_the_cached_marker() {
    let v = Vault::new(vec![
        page(8, false, vec![]),
        page(8, false, vec![state("a", 1)]),
    ]);
    v.cursor.set(7);
    v.markers.borrow_mut().push(marker());
    assert!(
        has_newly_included_files(&v)
            .now_or_never()
            .unwrap()
            .unwrap()
    );
    assert_eq!(v.remember.get(), Some(true));
    assert_eq!(v.pull().unwrap().cursor, 8);
    assert_eq!(v.requests.borrow()[0]["sinceCursor"], 7);
    assert_eq!(v.requests.borrow()[1]["sinceCursor"], 0);
    assert_eq!(v.requests.borrow()[1]["entryIds"], json!(["a"]));
    assert_eq!(v.requests.borrow()[1]["targetCursor"], 8);
    assert!(v.markers.borrow().is_empty());
    assert_eq!(v.remember.get(), Some(false));
}
#[test]
fn excluded_files_advance_without_downloading_and_failed_replays_keep_the_marker() {
    let mut v = Vault::new(vec![page(1, false, vec![state("a", 1)])]);
    v.excluded.insert("a.md".into());
    assert_eq!(v.pull().unwrap().cursor, 1);
    assert!(v.downloads.borrow().is_empty());
    assert_eq!(v.markers.borrow().len(), 1);
    assert_eq!(v.progress.borrow().last(), Some(&(true, 1, 1)));
    v.excluded.clear();
    v.pages.borrow_mut().extend([
        Ok(page(2, false, vec![])),
        Ok(page(3, false, vec![state("a", 1)])),
    ]);
    assert!(v.pull().err().unwrap().contains("changed its target"));
    assert_eq!(v.cursor.get(), 1);
    assert_eq!(v.markers.borrow().len(), 1);
}
#[test]
fn inclusion_replays_only_returning_paths_from_persisted_markers() {
    let pdf = at("pdf", "report.PDF", 1, 1);
    let archived = at("archive", "Archive/readme.md", 2, 1);
    let mut v = Vault::new(vec![page(
        3,
        false,
        vec![pdf.clone(), archived.clone(), state("note", 3)],
    )]);
    v.excluded.extend([
        pdf.encrypted_metadata.clone(),
        archived.encrypted_metadata.clone(),
    ]);
    assert_eq!(v.pull().unwrap().cursor, 3);
    assert_eq!(*v.downloads.borrow(), ["note"]);
    let mut restarted = Vault::new(vec![
        page(3, false, vec![]),
        page(3, false, vec![pdf]),
        page(3, false, vec![]),
        page(3, false, vec![archived.clone()]),
        page(3, false, vec![]),
    ]);
    restarted.cursor.set(v.cursor.get());
    restarted.markers = v.markers;
    restarted.excluded.insert(archived.encrypted_metadata);
    restarted.pull().unwrap();
    assert_eq!(restarted.requests.borrow()[0]["sinceCursor"], 3);
    assert_eq!(restarted.requests.borrow()[1]["entryIds"], json!(["pdf"]));
    assert_eq!(*restarted.downloads.borrow(), ["pdf"]);
    assert_eq!(restarted.markers.borrow().len(), 1);
    assert_eq!(restarted.markers.borrow()[0].entry_id, "archive");
    restarted.excluded.clear();
    restarted.pull().unwrap();
    restarted.pull().unwrap();
    assert_eq!(*restarted.downloads.borrow(), ["pdf", "archive"]);
    assert!(restarted.markers.borrow().is_empty());
}

#[test]
fn failed_inclusion_keeps_its_revision_floor_until_a_valid_retry() {
    let newer = at("a", "a.md", 3, 3);
    let mut v = Vault::new(vec![
        page(3, false, vec![newer.clone()]),
        page(3, false, vec![]),
        page(3, false, vec![newer.clone()]),
        page(3, false, vec![]),
        page(3, false, vec![at("a", "a.md", 2, 2)]),
        page(3, false, vec![]),
        page(3, false, vec![newer]),
    ]);
    v.excluded.insert("a.md".into());
    v.pull().unwrap();
    v.excluded.clear();
    v.fail_content = Some("a".into());
    assert_eq!(v.pull().err().unwrap(), "download");
    v.fail_content = None;
    v.pull().unwrap();
    assert!(v.applied.borrow().is_empty());
    assert_eq!(*v.downloads.borrow(), ["a"]);
    assert_eq!(v.markers.borrow()[0].revision, 3);
    v.pull().unwrap();
    assert!(v.markers.borrow().is_empty());
    assert_eq!(v.applied.borrow().len(), 1);
}

#[test]
fn deferred_tombstone_and_replacement_share_the_same_snapshot() {
    let deleted = deleted("a", "paper.pdf", 2, 2);
    let mut v = Vault::live(
        vec![
            page(2, false, vec![deleted.clone()]),
            page(3, false, vec![at("b", "paper.pdf", 3, 1)]),
            page(3, false, vec![deleted]),
        ],
        &[("b", "replacement")],
    );
    v.disk.seed("a", "paper.pdf", 1, Some("old"));
    v.cursor.set(1);
    v.excluded.insert("paper.pdf".into());
    v.pull().unwrap();
    assert_eq!(v.markers.borrow()[0].revision, 2);
    assert_eq!(v.disk.text("paper.pdf").as_deref(), Some("old"));
    v.excluded.clear();
    assert_eq!(v.pull().unwrap().cursor, 3);
    assert_eq!(v.requests.borrow()[2]["entryIds"], json!(["a"]));
    assert_eq!(v.requests.borrow()[2]["targetCursor"], 3);
    assert!(v.markers.borrow().is_empty());
    assert_eq!(*v.downloads.borrow(), ["b"]);
    assert_eq!(v.disk.text("paper.pdf").as_deref(), Some("replacement"));
    let old = v.disk.state("a");
    assert_eq!(old["remote"]["deleted"], true);
    assert_eq!(old["remote"]["revision"], 2);
    assert_eq!(v.disk.state("b")["local"]["path"], "paper.pdf");
}

#[test]
fn crash_after_entry_commit_clears_the_marker_without_replaying_the_write() {
    let v = Vault::new(vec![page(1, false, vec![state("a", 1)])]);
    v.markers.borrow_mut().push(marker());
    v.disk.seed("a", "a.md", 1, None);
    v.pull().unwrap();
    assert!(v.applied.borrow().is_empty());
    assert!(v.markers.borrow().is_empty());
    assert_eq!(v.progress.borrow().last(), Some(&(true, 1, 1)));
}
#[test]
fn recovery_ignores_unrequested_ciphertext_and_never_moves_the_global_cursor() {
    let mut other = state("other", 1);
    other.encrypted_metadata = "invalid".into();
    let v = Vault::new(vec![
        page(100, true, vec![other]),
        page(100, false, vec![state("a", 2)]),
    ]);
    v.cursor.set(90);
    v.recover_ids(&["a", "a"]).unwrap();
    assert_eq!(*v.decoded.borrow(), ["a"]);
    assert_eq!(v.requests.borrow()[0]["sinceCursor"], 0);
    assert_eq!(
        v.requests.borrow()[1]["after"],
        json!({"entryId":"other","updatedSeq":1})
    );
    assert_eq!(v.requests.borrow()[1]["entryIds"], json!(["a"]));
    assert_eq!(v.requests.borrow()[1]["targetCursor"], 100);
    assert_eq!(v.cursor.get(), 90);
    assert!(v.checkpoints.borrow().is_empty());
}
#[test]
fn recovery_rejects_stuck_pagination_and_older_snapshots_before_writes() {
    let v = Vault::new(vec![
        page(9, false, vec![]),
        page(10, true, vec![state("other", 1)]),
        page(10, true, vec![state("other", 1)]),
    ]);
    v.cursor.set(10);
    assert_eq!(v.recover_ids(&["a"]).unwrap_err(), "behind");
    assert!(
        v.recover_ids(&["a"])
            .unwrap_err()
            .contains("did not advance")
    );
    assert!(v.applied.borrow().is_empty());
    assert_eq!(v.cursor.get(), 10)
}
#[test]
fn recovery_requires_the_current_owner_even_across_batches() {
    let v = Vault::new(vec![
        page(120, false, vec![state("a", 1)]),
        page(120, false, vec![]),
    ]);
    v.disk.seed("owner", "a.md", 2, None);
    let mut ids: Vec<_> = (0..100).map(|i| i.to_string()).collect();
    ids.push("a".into());
    ids.rotate_right(1);
    let error = v
        .service()
        .recover_entry_states(ids)
        .now_or_never()
        .unwrap()
        .unwrap_err();
    assert!(error.contains("current path owner owner"));
    assert!(v.applied.borrow().is_empty());
    assert_eq!(
        v.requests.borrow()[0]["entryIds"].as_array().unwrap().len(),
        100
    );
    assert_eq!(v.requests.borrow()[1]["entryIds"], json!(["99", "owner"]));
}
#[test]
fn pending_owner_is_requeued_before_any_writes() {
    let v = Vault::new(vec![
        page(3, false, vec![state("a", 2)]),
        page(3, false, vec![state("owner", 1)]),
    ]);
    v.disk.seed("owner", "a.md", 1, None);
    v.disk.edit("owner", "a.md", "local", 1);
    assert_eq!(v.recover_ids(&["a"]).unwrap_err(), "owner");
    assert!(v.applied.borrow().is_empty());
    assert!(v.downloads.borrow().is_empty());
}
#[test]
fn older_authenticated_revision_is_rejected_in_both_modes() {
    for recovery in [false, true] {
        let v = Vault::live(vec![page(7, false, vec![state("a", 1)])], &[("a", "old")]);
        v.disk.seed("a", "a.md", 5, Some("current"));
        let before = v.disk.state("a");
        if recovery {
            v.recover_ids(&["a"]).unwrap()
        } else {
            v.pull().unwrap();
        }
        assert_eq!(v.disk.state("a"), before);
        assert_eq!(v.disk.text("a.md").as_deref(), Some("current"));
        assert_eq!(*v.rollbacks.borrow(), [json!(["a", "a.md", 5, 1])]);
        assert!(v.applied.borrow().is_empty());
        assert!(v.downloads.borrow().is_empty());
    }
}

#[test]
fn current_and_newer_revisions_are_allowed_in_both_modes() {
    for revision in [5, 6] {
        for recovery in [false, true] {
            let incoming = State {
                revision,
                ..state("a", 7)
            };
            let v = Vault::new(vec![page(7, false, vec![incoming])]);
            v.disk.seed("a", "a.md", 5, None);
            if recovery {
                v.recover_ids(&["a"]).unwrap()
            } else {
                v.pull().unwrap();
            }
            assert!(v.rollbacks.borrow().is_empty());
            assert!(
                v.applied
                    .borrow()
                    .iter()
                    .flat_map(|a| &a.writes)
                    .any(|w| matches!(w, Write::Upsert { row } if row.revision == Some(revision)))
            );
        }
    }
}

#[test]
fn two_remote_entries_sharing_a_path_create_one_conflict() {
    let v = Vault::new(vec![page(
        2,
        false,
        vec![at("a", "shared.md", 1, 1), at("b", "shared.md", 2, 1)],
    )]);
    let result = v.pull().unwrap();
    assert_eq!(v.cursor.get(), 2);
    assert_eq!(result.totals.entries_applied, 2);
    assert_eq!(result.totals.files_written, 2);
    assert_eq!(result.totals.files_deleted, 0);
    assert_eq!(result.totals.conflicts_created, 1);
}

#[test]
fn moving_owners_wait_for_the_whole_chain_before_reassigning_paths() {
    for cycle in [false, true] {
        let second = if cycle {
            state("filler", 2)
        } else {
            at("c", "a.md", 2, 2)
        };
        let last_path = if cycle { "a.md" } else { "d.md" };
        let v = Vault::live(
            vec![
                page(3, true, vec![at("a", "b.md", 1, 2), second]),
                page(3, false, vec![at("b", last_path, 3, 2)]),
            ],
            &[
                ("a", "new a"),
                ("b", "new b"),
                ("c", "new c"),
                ("filler", "filler"),
            ],
        );
        for id in ["a", "b", "c"] {
            v.disk.seed(id, &format!("{id}.md"), 1, Some(id));
        }
        v.next_page.close();
        let service = PullService::new(
            Default::default(),
            &v,
            Options {
                window_size: 2,
                ..options()
            },
        );
        let mut run = std::pin::pin!(service.pull_once());
        assert!(run.as_mut().now_or_never().is_none());
        assert_eq!(v.cursor.get(), 0);
        assert!(
            v.applied
                .borrow()
                .iter()
                .all(|app| app.locks.entry_ids == ["filler"])
        );
        v.next_page.open();
        let result = run.now_or_never().unwrap().unwrap();
        assert_eq!(result.cursor, 3);
        assert_eq!(v.cursor.get(), 3);
        assert_eq!(result.totals.entries_applied, 3);
        assert_eq!(result.totals.files_written, 3);
        assert_eq!(result.totals.conflicts_created, 0);
        assert_eq!(v.disk.text("b.md").as_deref(), Some("new a"));
        assert_eq!(v.disk.text(last_path).as_deref(), Some("new b"));
        assert_eq!(v.disk.state("a")["local"]["path"], "b.md");
        assert_eq!(v.disk.state("b")["local"]["path"], last_path);
        if cycle {
            assert_eq!(v.disk.text("filler.md").as_deref(), Some("filler"));
        } else {
            assert_eq!(v.disk.text("a.md").as_deref(), Some("new c"));
            assert!(v.disk.text("c.md").is_none());
        }
        let applied = v.applied.borrow();
        let group = applied
            .iter()
            .find(|app| app.locks.entry_ids.iter().any(|id| id == "a"))
            .unwrap();
        let mut paths = group
            .writes
            .iter()
            .filter_map(|write| match write {
                Write::Upsert { row } => {
                    Some((row.entry_id.as_str(), row.path.as_deref().unwrap()))
                }
                _ => None,
            })
            .collect::<Vec<_>>();
        paths.sort();
        let mut expected = vec![("a", "b.md"), ("b", last_path)];
        if !cycle {
            expected.push(("c", "a.md"));
        }
        assert_eq!(paths, expected);
        v.drained();
    }
}

#[test]
fn failed_download_preserves_only_complete_windows_before_the_first_deferred_move() {
    for swap in [false, true] {
        let (first, last) = if swap {
            (at("a", "b.md", 1, 2), at("b", "a.md", 3, 2))
        } else {
            (state("a", 1), state("b", 3))
        };
        let mut v = Vault::new(vec![
            page(3, true, vec![first, state("filler", 2)]),
            page(3, false, vec![last]),
        ]);
        if swap {
            v.disk.seed("a", "a.md", 1, None);
            v.disk.seed("b", "b.md", 1, None);
        }
        v.fail_content = Some("b".into());
        let service = PullService::new(
            Default::default(),
            &v,
            Options {
                window_size: 2,
                ..options()
            },
        );
        assert_eq!(
            service.pull_once().now_or_never().unwrap().err().unwrap(),
            "download"
        );
        let applied = v.applied.borrow();
        if swap {
            assert!(applied.is_empty());
            assert_eq!(v.cursor.get(), 0);
        } else {
            let ids: Vec<_> = applied
                .iter()
                .flat_map(|app| app.locks.entry_ids.iter().map(String::as_str))
                .collect();
            assert_eq!(ids, ["a", "filler"]);
            assert_eq!(v.cursor.get(), 2);
        }
        v.drained();
    }
}
