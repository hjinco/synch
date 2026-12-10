//! Scripted pages exercise individual pulls. A device pair shares an encrypted remote
//! and runs the same store, journal and file operations across pushes and pulls.
pub(crate) use disk::hash;
pub(crate) use roundtrip::{Device, pair};
mod disk;
mod encrypted;
mod failures;
mod journal;
mod listing;
mod paths;
mod recovery;
mod replica;
mod roundtrip;
use crate::store::{self, Query};
use disk::Disk;

use crate::pull::*;
use crate::test_support::Gate;
use futures_util::FutureExt;
use serde_json::{Value, json};
use std::{
    cell::{Cell, RefCell},
    collections::{HashMap, HashSet, VecDeque},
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

#[derive(serde::Serialize, serde::Deserialize)]
struct Waiting {
    dependencies: Vec<String>,
}

#[derive(Default)]
struct Vault {
    queued_edits: Cell<usize>,
    remote: Option<std::rc::Rc<roundtrip::Remote>>,
    pages: RefCell<VecDeque<Result<Page>>>,
    requests: RefCell<Vec<Value>>,
    targeted: Gate,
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
    download: Gate,
    stale_download: Cell<bool>,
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

    prefer_remote: Cell<bool>,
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
        if self.excluded.contains(path)
            || self
                .disk
                .selection(path, false)
                .is_some_and(|s| s.excluded_by_device)
        {
            return Ok(true);
        }
        let decision = self.disk.alias(path).await?;
        Ok(match self.selection.borrow().as_ref() {
            Some(check) => check.excluded(decision),
            None => decision.excluded(),
        })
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
            crate::recovery::recover(state, &Owners(self), &&journals).await?;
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
        if r.entry_ids.is_some() {
            self.targeted.wait().await;
        }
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
        // The in-memory host uses String errors. Preserve the exact dependency
        // list, including IDs that contain commas, for the scheduler.
        serde_json::to_string(&Waiting {
            dependencies: ids.to_vec(),
        })
        .unwrap()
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
        Ok(self.disk.spellings.same(a, b))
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
        Ok(self.disk.writer.files.borrow().contains_key(path))
    }
    fn local_time(&self) -> Result<crate::rules::LocalTime> {
        Ok(TEST_TIME)
    }
    fn local_failure(&self, error: &String) -> LocalFailure {
        if error != "stale" {
            LocalFailure::Other
        } else if self.disk.changed_paths.borrow().is_empty() {
            LocalFailure::Stale
        } else {
            LocalFailure::FilesChanged
        }
    }
    fn changed_paths(&self, _: &String) -> Result<Vec<String>> {
        Ok(self.disk.changed_paths.take())
    }
    fn stale(&self) -> String {
        "stale".into()
    }
    async fn estimate(&self, sizes: &[u64], paths: &[String]) -> Result<f64> {
        match &self.encrypted {
            Some(payloads) => payloads.estimate(sizes, paths).await,
            None => Ok(1.),
        }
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
    fn local_events(&self) -> Result<impl crate::local::events::Events<Error = String>> {
        Ok(&self.disk)
    }
    fn local_queued(&self) -> Result<()> {
        self.queued_edits.set(self.queued_edits.get() + 1);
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
        self.download.wait().await;
        if self.stale_download.take() {
            return Err(self.stale());
        }
        if id == "a" {
            self.first.wait().await
        }
        if self.fail_content.as_ref() == Some(id) {
            return Err("download".into());
        }
        if self.execution.is_some() {
            if let Some(payloads) = &self.encrypted {
                payloads.content(slot, r).await?;
                self.disk.encrypted(id, &payloads.slot(slot)?);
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
        Ok(if self.prefer_remote.get() {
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

fn deleted(id: &str, path: &str, seq: u64, revision: u64) -> State {
    State {
        deleted: true,
        blob_id: None,
        ..at(id, path, seq, revision)
    }
}
