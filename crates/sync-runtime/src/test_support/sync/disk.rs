//! Exercise the real pull executor and store transactions with in-memory files.
use super::*;
use crate::recovery::host;
use crate::test_support::Memory;
use sha2::{Digest, Sha256};
use std::rc::Rc;
use sync_vault_store::fixture::{apply, ask};

pub(crate) fn hash(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

pub(super) type Files = Rc<RefCell<HashMap<String, Vec<u8>>>>;

pub(super) type Cache = Rc<RefCell<HashMap<String, (String, Vec<u8>)>>>;

mod staging;
use staging::{Slot, Staging};

#[derive(Default)]
pub(crate) struct DiskGates {
    pub installed: Gate,
    pub cleaned: Gate,
    pub journal_saved: Gate,
    pub journal_read: Gate,
    pub copy_started: Gate,
    pub scan_read: Gate,
    pub event_read: Gate,
    pub event_encrypt: Gate,
    pub event_commit: Gate,
    pub acceptance_read: Gate,
}

#[derive(Default)]
pub(crate) struct DiskFailures {
    pub interrupt_commit: Cell<bool>,
    pub rebase: Cell<bool>,
    pub interrupt_restore: Cell<bool>,
    pub interrupt_copy: Cell<bool>,
    pub reconcile: Cell<bool>,
    pub truncate_write: Cell<Option<usize>>,
    pub write: Cell<Option<&'static str>>,
    pub complete: Cell<Option<&'static str>>,
    pub notify: Cell<bool>,
    pub cleanup: Cell<Option<&'static str>>,
}

#[derive(Default)]
pub(crate) struct DiskTrace {
    pub journal_reads: Cell<usize>,
    pub restore_attempts: Cell<usize>,
    pub writes: RefCell<Vec<(String, Vec<u8>)>>,
    pub removals: RefCell<Vec<String>>,
    pub push_copies: RefCell<Vec<(String, Option<String>)>>,
    pub conflicts: RefCell<Vec<Conflict>>,
    pub invalidated: Cell<bool>,
    pub moves: RefCell<Vec<(String, String)>>,
}

#[derive(Default)]
pub(crate) struct ConcurrentEdits {
    pub competing_copy: RefCell<Option<Vec<u8>>>,
    pub save_on_conflict: RefCell<Option<String>>,
    pub save_on_start: RefCell<Option<String>>,
}

#[derive(Default)]
pub(crate) struct Disk {
    pub gates: DiskGates,
    pub fail: DiskFailures,
    pub trace: DiskTrace,
    pub edits: ConcurrentEdits,

    budget: std::cell::OnceCell<encrypted::Budget>,
    pub tables: Rc<Memory>,
    pub(super) identity: Option<roundtrip::Identity>,
    pub schedule: Option<Rc<RefCell<crate::driver::Schedule>>>,
    pub next: Rc<Cell<usize>>,
    pub atomic_create: Cell<bool>,
    // A staged conflict file survives restart. In-memory pull staging does not.
    pub staged_copy: RefCell<Option<String>>,
    pub cannot_compare: Rc<Cell<bool>>,
    pub writer: sync_vault_io::test_support::MemoryWriter,
    pub changed_paths: RefCell<Vec<String>>,
    pub hidden: HashSet<String>,
    pub spellings: Rc<roundtrip::aliases::Spellings>,
    pub blobs: HashMap<String, Vec<u8>>,
    pub cached: Cache,
    pub journals: RefCell<std::collections::BTreeMap<String, host::Stored<Vec<u8>>>>,
    pub(super) staging: Staging,
    pub gate: crate::local::events::EventGate,
}

impl Disk {
    pub fn seed(&self, id: &str, path: &str, revision: u64, body: Option<&str>) {
        let hash = body.map(|s| hash(s.as_bytes()));
        if let Some(body) = body {
            self.put(path, body);
        }
        apply(
            self.tables(),
            json!({"upsert":{"entry":{
                "entryId":id, "path":path, "revision":revision, "blobId":id,
                "hash":hash, "deleted":false, "updatedAt":1,
                "localMtime":body.map(|_|123), "localSize":body.map(str::len)
            }}}),
        )
        .unwrap();
    }
    pub fn put(&self, path: &str, body: &str) {
        self.writer
            .files
            .borrow_mut()
            .insert(path.into(), body.as_bytes().to_vec());
    }
    pub fn text(&self, path: &str) -> Option<String> {
        self.writer
            .files
            .borrow()
            .get(path)
            .map(|b| String::from_utf8(b.clone()).unwrap())
    }
    pub fn state(&self, id: &str) -> Value {
        ask(self.tables(), json!({"state":id}))
    }
    pub fn edit(&self, id: &str, path: &str, body: &str, revision: u64) {
        self.put(path, body);
        let hash = hash(body.as_bytes());
        let blob = format!("local-{id}");
        apply(
            self.tables(),
            json!({"reconcile":[{
                "entryId":id,
                "local":{
                    "entryId":id, "path":path, "blobId":blob, "hash":hash,
                    "deleted":false, "updatedAt":2
                },
                "dirty":{
                    "entryId":id, "mutationId":format!("edit-{id}"), "op":"upsert",
                    "baseRevision":revision, "blobId":blob, "hash":hash,
                    "encryptedMetadata":path, "createdAt":2
                }
            }]}),
        )
        .unwrap();
    }
    pub(super) fn budget(&self) -> &encrypted::Budget {
        self.budget
            .get_or_init(|| encrypted::Budget::new(None, str::to_owned).unwrap())
    }
    pub(super) fn limit(&self, bytes: f64) {
        assert!(
            self.budget
                .set(encrypted::Budget::new(Some(bytes), str::to_owned).unwrap())
                .is_ok()
        );
    }
    pub fn copy(&self, from: &str, to: &str) -> String {
        let bytes = self.writer.files.borrow()[from].clone();
        self.staging.stage_copy(to, bytes)
    }
    pub(super) fn write(&self, path: String, bytes: Vec<u8>) -> Result<()> {
        let path = self.indexed_path(&path).unwrap_or(path);
        if let Some(len) = self.fail.truncate_write.take() {
            self.writer
                .files
                .borrow_mut()
                .insert(path, bytes[..len].to_vec());
            return Err("interrupted write".into());
        }
        if self.fail.write.get() == Some(path.as_str()) {
            self.fail.write.set(None);
            return Err("write failed".into());
        }
        self.trace
            .writes
            .borrow_mut()
            .push((path.clone(), bytes.clone()));
        self.writer.files.borrow_mut().insert(path, bytes);
        Ok(())
    }
}

impl Apply for Disk {
    type Error = String;
    type Tables = Memory;
    fn tables(&self) -> &Memory {
        &self.tables
    }
    async fn hidden(&self, path: &str) -> Result<bool> {
        Ok(self.hidden.contains(path))
    }
    async fn hash(&self, path: &str) -> Result<Option<String>> {
        Ok(self
            .indexed_path(path)
            .map(|name| hash(&self.writer.files.borrow()[&name])))
    }
    async fn remove(&self, path: &str) -> Result<bool> {
        self.trace.removals.borrow_mut().push(path.into());
        let removed = self.writer.files.borrow_mut().remove(path).is_some();
        if removed {
            self.tables.faults.hit(Point::FileRemoved).await?;
        }
        Ok(removed)
    }
    async fn move_file(&self, from: &str, to: &str) -> Result<()> {
        assert!(self.gate.contains(from) && self.gate.contains(to));
        {
            let mut files = self.writer.files.borrow_mut();
            assert!(!files.contains_key(to), "would overwrite {to}");
            let body = files.remove(from).expect("move source");
            files.insert(to.into(), body);
        }
        self.trace.moves.borrow_mut().push((from.into(), to.into()));
        self.tables.faults.hit(Point::FileMoved).await
    }
    fn writable(&self, _: &str) -> Result<()> {
        Ok(())
    }
    async fn only_child(&self, path: &str) -> Result<bool> {
        let prefix = path.rfind('/').map_or("", |i| &path[..=i]);
        let subtree = format!("{path}/");
        Ok(self.writer.files.borrow().keys().all(|other| {
            !other.starts_with(prefix) || other == path || other.starts_with(&subtree)
        }))
    }
    async fn respell(&self, from: &str, to: &str) -> Result<()> {
        assert!(self.spellings.same(from, to));
        // A directory is represented by its descendants on the in-memory disk.
        let prefix = format!("{from}/");
        let mut files = self.writer.files.borrow_mut();
        let names: Vec<_> = files
            .keys()
            .filter(|p| *p == from || p.starts_with(&prefix))
            .cloned()
            .collect();
        assert!(!names.is_empty());
        for name in names {
            let target = format!("{to}{}", &name[from.len()..]);
            let bytes = files.remove(&name).unwrap();
            assert!(files.insert(target, bytes).is_none());
        }
        Ok(())
    }
    async fn install(&self, id: &str, expected: &DiskExpectation) -> Result<bool> {
        let path = self.destination(id)?.path;
        match expected {
            DiskExpectation::Absent if self.hash(&path).await?.is_some() => return Ok(false),
            DiskExpectation::Present(hash) if self.hash(&path).await?.as_ref() != Some(hash) => {
                return Ok(false);
            }
            _ => (),
        }
        self.staging.read(id, |path, bytes| {
            assert!(self.gate.contains(path), "unsuppressed download to {path}");
            self.write(path.into(), bytes.to_vec())
        })?;
        Ok(true)
    }
    type Content = encrypted::Host<encrypted::Downloads>;
    type Recovery<'a> = encrypted::Host<journal::JournalContext<'a>>;
    fn payload(&self, id: &str) -> Result<Rc<Slot>> {
        Ok(self.staging.slot(id))
    }
    fn recovery_host<'a>(&'a self, check: Check<'a, String>) -> Result<Self::Recovery<'a>> {
        Ok(self.journal_host(check))
    }
    async fn journal(&self, plan: JournalPlan<'_>, check: Check<'_, String>) -> Result<bool> {
        let id = plan.entry_id;
        if self.identity.is_some() {
            assert!(self.gate.contains(&self.staging.loaded(id).path));
            let installed = self
                .payload(id)?
                .journal(&self.recovery_host(check)?, plan)
                .await?;
            self.gates.installed.wait().await;
            return Ok(installed);
        }
        let path = self.staging.read(id, |path, _| path.to_owned());
        if self.hash(&path).await?.as_deref() != plan.expected_hash {
            return Ok(false);
        }
        self.install(id, &DiskExpectation::Replica).await
    }
    async fn conflict_copy(&self, path: &str) -> Result<bool> {
        // Local conflict copies must reach the watcher so they can be uploaded.
        assert!(!self.gate.contains(path));
        let bytes = self.staging.take_copy(path);
        if let Some(other) = self.edits.competing_copy.take() {
            self.write(path.into(), other)?;
        }
        if self.writer.files.borrow().contains_key(path) {
            return Ok(false);
        }
        self.write(path.into(), bytes)?;
        Ok(true)
    }
    fn destination(&self, id: &str) -> Result<ExpectedFile> {
        Ok(self.staging.read(id, |path, bytes| ExpectedFile {
            path: path.into(),
            hash: Some(hash(bytes)),
        }))
    }
    fn event_gate(&self) -> &crate::local::events::EventGate {
        &self.gate
    }
    fn event(
        &self,
        file: &FileEvent,
        status: sync_diagnostics::files::FileStatus<'_>,
    ) -> Result<()> {
        use sync_diagnostics::files::FileStatus::*;
        match status {
            FileSyncStarted => {
                if let Some(body) = self.edits.save_on_start.take() {
                    self.put(&file.path, &body);
                }
            }
            FileSyncCompleted { .. } => {
                if let Some(error) = self.fail.complete.take() {
                    return Err(error.into());
                }
            }
            FileSyncFailed { .. } if self.fail.notify.get() => {
                return Err("notification failed".into());
            }
            _ => {}
        }
        Ok(())
    }
    fn conflict(&self, e: &Conflict) -> Result<()> {
        if let Some(body) = self.edits.save_on_conflict.take() {
            self.put(&e.original_path, &body);
        }
        self.trace.conflicts.borrow_mut().push(e.clone());
        Ok(())
    }
    fn changed(&self, paths: Vec<String>) -> String {
        self.changed_paths.replace(paths);
        "stale".into()
    }
    fn notification_error(&self, error: String, notification: String) -> String {
        format!("{error}: {notification}")
    }
    fn invalidate(&self) {
        self.trace.invalidated.set(true)
    }
    async fn cleanup(&self, id: &str) -> Result<()> {
        if let Some(error) = self.fail.cleanup.take() {
            Err(error.into())
        } else {
            self.remove_journal(id).await?;
            self.gates.cleaned.wait().await;
            Ok(())
        }
    }
    fn queued(&self) -> Result<()> {
        if let Some(schedule) = &self.schedule {
            let mut schedule = schedule.borrow_mut();
            if schedule.active() {
                schedule.queue(crate::driver::Work::Push);
            }
        }
        Ok(())
    }
}

// Scripted listings use paths as metadata. Paired devices seal actual metadata.
impl crate::execution::mutation::Writer for &Disk {
    type Error = String;
    fn invalid(message: &str) -> String {
        message.into()
    }
    fn uuid(&self) -> Result<String> {
        self.next.set(self.next.get() + 1);
        let prefix = self.identity.as_ref().map_or("observed", |i| i.name);
        Ok(format!("{prefix}-{}", self.next.get()))
    }
    fn now(&self) -> f64 {
        3.
    }
    async fn encrypt(
        &self,
        path: &str,
        hash: Option<&str>,
        context: sync_content::Context<'_>,
    ) -> Result<String> {
        if let Some(i) = &self.identity {
            return i
                .cipher
                .encrypt_metadata(
                    &Metadata {
                        path: path.into(),
                        hash: hash.map(str::to_owned),
                    },
                    &context,
                )
                .await
                .map_err(|e| format!("{e:?}"));
        }
        Ok(path.into())
    }
}
impl crate::local::Paths for &Disk {
    async fn same(&self, a: &str, b: &str) -> Result<bool> {
        Ok(self.spellings.same(a, b))
    }
    async fn decrypt(&self, p: &sync_vault_store::Pending) -> Result<String> {
        if let Some(i) = &self.identity {
            return i
                .cipher
                .decrypt_metadata(
                    &p.encrypted_metadata,
                    &p.context().ok_or("invalid revision")?,
                )
                .await
                .map(|m| m.path)
                .map_err(|e| format!("{e:?}"));
        }
        Ok(p.encrypted_metadata.clone())
    }
}
impl crate::local::events::Events for &Disk {
    async fn local_at(&self, path: &str) -> Result<Option<sync_vault_store::Row>> {
        store::local_at(self.tables(), path).await
    }
    async fn query<Q: read::Read>(&self, q: Q) -> Result<Q::Output> {
        store::query(self.tables(), q).await
    }
    async fn commit(&self, op: store::Op) -> Result<()> {
        store::run(self.tables(), op).await.map(drop)
    }
}

impl store::RemoteWrites for Disk {
    type Error = String;
    type Bytes = Vec<u8>;
    async fn commit_remote(
        &self,
        op: store::Op,
        blobs: store::RemoteBlobs<Vec<u8>>,
    ) -> Result<bool> {
        let committed = self
            .tables
            .transact_remote(store::Plan::new(op), &blobs, |selected| {
                for base in selected {
                    self.host(())
                        .cache_blob(&base.blob_id, &base.hash, &base.bytes);
                }
            })?;
        if committed {
            self.tables.faults.hit(Point::PushStored).await?;
        }
        Ok(committed)
    }
}
