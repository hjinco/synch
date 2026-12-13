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
use crate::test_support::{Gate, faults::Point};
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

#[derive(Clone, Copy, PartialEq, Eq)]
enum ApplyMode {
    RecordPlans,
    WriteFiles,
}

#[derive(Default)]
struct EntryGate {
    target: Cell<Option<&'static str>>,
    reached: Cell<bool>,
    gate: Gate,
}

impl EntryGate {
    fn pause(&self, entry: &'static str) {
        assert!(self.target.replace(Some(entry)).is_none());
        self.reached.set(false);
        self.gate.close();
    }

    async fn wait(&self, entry: &str) {
        if self.target.get() == Some(entry) {
            self.reached.set(true);
            self.gate.wait().await;
        }
    }

    fn resume(&self) {
        let target = self.target.take().expect("no entry paused");
        assert!(self.reached.get(), "entry {target} never reached the gate");
        self.gate.open();
    }
}

pub(crate) struct Vault {
    command_events: std::rc::Rc<RefCell<Vec<&'static str>>>,
    fail_close: Cell<bool>,
    queued_edits: Cell<usize>,
    remote: Option<std::rc::Rc<roundtrip::Remote>>,
    pages: RefCell<VecDeque<Result<Page>>>,
    requests: RefCell<Vec<Value>>,
    authorizing: Gate,
    targeted: Gate,
    cursor: Cell<u64>,
    checkpoints: RefCell<Vec<u64>>,
    progress: RefCell<Vec<(bool, usize, usize)>>,
    decoded: RefCell<Vec<String>>,
    downloads: RefCell<Vec<String>>,
    recorded_plans: RefCell<Vec<Application>>,
    reserved: RefCell<HashSet<usize>>,
    peak: Cell<usize>,
    retry_apply: Cell<Option<(&'static str, usize)>>,
    fail_checkpoint: Option<u64>,
    fail_apply: bool,
    fail_decode: bool,
    encrypted: Option<payload::Payloads<encrypted::Host<encrypted::Downloads>>>,
    download: Gate,
    stale_download: Cell<bool>,
    fail_content: Option<String>,
    download_entry: EntryGate,
    next_page: Gate,
    decode_entry: EntryGate,
    write: Gate,
    markers: RefCell<Vec<Marker>>,
    selection: RefCell<Option<SelectionCheck<(u64, u32)>>>,
    scans: Cell<usize>,
    lookups: RefCell<Vec<Vec<String>>>,
    excluded: HashSet<String>,
    remember: Cell<Option<bool>>,
    disk: Disk,
    mode: ApplyMode,
    options: Options,

    prefer_remote: Cell<bool>,
    wall_clock: Cell<Option<crate::rules::LocalTime>>,
    policy_reads: Cell<usize>,
    managed_reads: Cell<usize>,
    change_notices: Cell<usize>,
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
        next_after: entries.last().filter(|_| more).map(|e| After {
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
    fn new(pages: Vec<Page>, mode: ApplyMode, options: Options) -> Self {
        Self {
            command_events: Default::default(),
            fail_close: Default::default(),
            queued_edits: Default::default(),
            remote: None,
            pages: RefCell::new(pages.into_iter().map(Ok).collect()),
            requests: Default::default(),
            authorizing: Default::default(),
            targeted: Default::default(),
            cursor: Default::default(),
            checkpoints: Default::default(),
            progress: Default::default(),
            decoded: Default::default(),
            downloads: Default::default(),
            recorded_plans: Default::default(),
            reserved: Default::default(),
            peak: Default::default(),
            retry_apply: Default::default(),
            fail_checkpoint: None,
            fail_apply: false,
            fail_decode: false,
            encrypted: None,
            download: Default::default(),
            stale_download: Default::default(),
            fail_content: None,
            download_entry: Default::default(),
            next_page: Default::default(),
            decode_entry: Default::default(),
            write: Default::default(),
            markers: Default::default(),
            selection: Default::default(),
            scans: Default::default(),
            lookups: Default::default(),
            excluded: Default::default(),
            remember: Default::default(),
            disk: Default::default(),
            mode,
            options,
            prefer_remote: Default::default(),
            wall_clock: Default::default(),
            policy_reads: Default::default(),
            managed_reads: Default::default(),
            change_notices: Default::default(),
            denied: Default::default(),
            rollbacks: Default::default(),
            recoveries: Default::default(),
        }
    }

    fn record_plans(pages: Vec<Page>) -> Self {
        Self::new(pages, ApplyMode::RecordPlans, options())
    }

    fn write_files(pages: Vec<Page>, blobs: &[(&str, &str)]) -> Self {
        let mut v = Self::new(
            pages,
            ApplyMode::WriteFiles,
            Options {
                window_size: 100,
                ..options()
            },
        );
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
                ..self.options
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
impl PathFilter for Vault {
    type Error = String;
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
impl SelectionStore for Vault {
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
}
impl QueryStore for Vault {
    async fn local_at(&self, path: &str) -> Result<Option<crate::mutation::Row>> {
        store::local_at(self.disk.tables(), path).await
    }
    async fn query<T: serde::de::DeserializeOwned>(
        &self,
        query: Query,
    ) -> std::result::Result<T, Self::Error> {
        store::query(self.disk.tables(), query).await
    }
}
impl Lookup for Vault {
    fn invalid(message: &str) -> String {
        message.into()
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
}

impl Store for Vault {
    async fn cursor(&self) -> Result<u64> {
        Ok(self.cursor.get())
    }
    async fn checkpoint(&self, cursor: u64) -> Result<()> {
        self.disk.tables.faults.hit(Point::BeforeCheckpoint).await?;
        if Some(cursor) == self.fail_checkpoint {
            return Err("checkpoint".into());
        }
        self.checkpoints.borrow_mut().push(cursor);
        self.cursor.set(cursor);
        self.disk.tables.faults.hit(Point::CheckpointSaved).await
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
    async fn recover(
        &self,
        state: &crate::coordinator::Coordinator,
        check: Check<'_, String>,
    ) -> Result<()> {
        self.replay(state, check).await
    }
}

impl Listing for Vault {
    async fn authorize(&self) -> Result<()> {
        self.authorizing.wait().await;
        Ok(())
    }
    async fn list(&self, r: &Request) -> Result<Page> {
        self.requests.borrow_mut().push(json!(r));
        if r.entry_ids.is_some() {
            self.targeted.wait().await;
        }
        if let Some(remote) = &self.remote {
            return remote.list(r);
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
        self.decode_entry.wait(&s.entry_id).await;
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
                if self.mode == ApplyMode::WriteFiles {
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
    fn changed(&self) -> Result<()> {
        self.change_notices.set(self.change_notices.get() + 1);
        Ok(())
    }
}

impl Planning for Vault {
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
        self.managed_reads.set(self.managed_reads.get() + 1);
        Ok(self
            .disk
            .selection(path, false)
            .map_or_else(|| path.starts_with(".obsidian/"), |s| s.prefer_remote))
    }
    async fn same(&self, a: &str, b: &str) -> Result<bool> {
        Ok(self.disk.spellings.same(a, b))
    }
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
        Ok(self.disk.indexed_path(path).is_some())
    }
    fn local_time(&self) -> Result<crate::rules::LocalTime> {
        Ok(self.wall_clock.get().unwrap_or(TEST_TIME))
    }
}

impl PayloadIo for Vault {
    async fn estimate(&self, sizes: &[u64], paths: &[String]) -> Result<f64> {
        match &self.encrypted {
            Some(payloads) => payloads.estimate(sizes, paths).await,
            None => Ok(1.),
        }
    }
    async fn hash(&self, _: usize, path: &str) -> Result<Option<String>> {
        self.disk.hash(path).await
    }
    async fn content(&self, slot: usize, r: &Download<'_>, check: Check<'_, String>) -> Result<()> {
        assert!(self.reserved.borrow().contains(&slot));
        let id = &r.state.entry_id;
        if r.content == Content::Adopt
            && let Some(payloads) = &self.encrypted
        {
            return payloads.content(slot, r, check).await;
        }
        if !matches!(r.content, Content::Download) {
            return Ok(());
        }
        self.downloads.borrow_mut().push(id.clone());
        self.download.wait().await;
        if self.stale_download.take() {
            return Err(self.stale());
        }
        self.download_entry.wait(id).await;
        if self.fail_content.as_ref() == Some(id) {
            return Err("download".into());
        }
        if self.mode == ApplyMode::WriteFiles {
            if let Some(payloads) = &self.encrypted {
                payloads.content(slot, r, check).await?;
                self.disk.encrypted(id, &payloads.slot(slot)?);
            } else {
                let bytes = self.disk.blobs[r.state.blob_id.as_ref().unwrap()].clone();
                assert_eq!(disk::hash(&bytes), r.hash);
                self.disk.prepare(r, bytes);
            }
        }
        Ok(())
    }
    async fn copy(&self, _: usize, from: &str, to: &str) -> Result<String> {
        Ok(self.disk.copy(from, to))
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
}

impl Preparation for Vault {
    fn utc_time(_: f64) -> Result<crate::rules::LocalTime> {
        Ok(TEST_TIME)
    }

    async fn copy_kind(
        &self,
        _: usize,
        path: &str,
        _: Check<'_, String>,
    ) -> Result<Option<crate::recovery::PathKind>> {
        use crate::recovery::host::FileIo;
        self.disk.journal_host(&|_| Ok(())).kind(path).await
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
    fn stale(&self) -> String {
        "stale".into()
    }
    fn local_events(&self) -> Result<impl crate::local::events::Events<Error = String>> {
        Ok(&self.disk)
    }
    fn local_queued(&self) -> Result<()> {
        self.queued_edits.set(self.queued_edits.get() + 1);
        Ok(())
    }
    fn policy(&self) -> Result<crate::conflict::Policy> {
        use crate::conflict::Policy;
        self.policy_reads.set(self.policy_reads.get() + 1);
        Ok(if self.prefer_remote.get() {
            Policy::PreferRemote
        } else {
            Policy::ConflictCopy
        })
    }
}

impl Workspace for Vault {
    fn changed_paths(&self, _: &String) -> Result<Vec<String>> {
        Ok(self.disk.changed_paths.take())
    }
    fn failed(&self, _: &FileEvent, _: &str) -> Result<()> {
        Ok(())
    }
    async fn apply(
        &self,
        slot: usize,
        app: &Application,
        check: Check<'_, String>,
    ) -> std::result::Result<AppliedFiles, ApplyFailure<String>> {
        assert!(self.reserved.borrow().contains(&slot));
        self.write.wait().await;
        if self.fail_apply {
            return Err(ApplyFailure::BeforeWrite("apply".into()));
        }
        if let Some((entry, remaining)) = self.retry_apply.get()
            && remaining > 0
            && app.locks.entry_ids.iter().any(|id| id == entry)
        {
            self.retry_apply.set(Some((entry, remaining - 1)));
            return Err(ApplyFailure::BeforeWrite(self.stale()));
        }
        self.recorded_plans.borrow_mut().push(app.clone());
        if self.mode == ApplyMode::WriteFiles {
            execute(&self.disk, app, check).await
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
