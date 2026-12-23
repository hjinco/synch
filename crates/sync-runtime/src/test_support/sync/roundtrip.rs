//! Independent vaults share only the server's encrypted protocol state.
pub(super) mod aliases;
mod config;
mod contract;
mod convergence;
mod drain;
mod history;
mod live;
mod memory;
mod merge;
mod persistence;
mod replay;
mod replication;
mod retry;
mod scan;
mod selection;
mod simulation;
mod upload;
mod watcher;
use super::*;
use crate::{
    SyncRuntime, coordinator,
    crypto::Cipher,
    operations::{self, PullMode, Runtime},
    push::{self, adapter, workspace},
    reconcile,
    test_support::TestCrypto,
};
use std::rc::Rc;
use sync_vault_store::{Op, Stat};
use zeroize::Zeroizing;

pub(super) struct Identity {
    modified: Cell<u32>,
    rules: RefCell<Rc<operations::FileSelection>>,
    pub name: &'static str,
    pub cipher: Cipher<TestCrypto>,
}
#[derive(Default)]
pub(super) struct Remote {
    blobs: Rc<RefCell<HashMap<String, Vec<u8>>>>,
    entries: RefCell<HashMap<String, State>>,
    receipts: RefCell<HashMap<String, (Value, Value)>>,
    commit_order: RefCell<Vec<String>>,
    // Check each attempted base, including rejected requests and duplicate sends.
    expected_bases: RefCell<HashMap<String, VecDeque<u64>>>,
    cursor: Cell<u64>,
    reply: Gate,
    page_limit: Cell<Option<usize>>,
    last_batch_size: Cell<usize>,
    upload_gate: Gate,
    reverse_replies: Cell<bool>,
    omit_restore_reply: Cell<bool>,
    restore_requests: Cell<usize>,
    uploads: Cell<usize>,
    reject_stale: Cell<bool>,
    unavailable: RefCell<Option<String>>,
    missing_blob: Cell<Option<&'static str>>,
}
impl Remote {
    pub fn list(&self, r: &Request) -> Result<Page> {
        let target = r.target_cursor.unwrap_or(self.cursor.get());
        if r.since_cursor > self.cursor.get() {
            return Err("cursor_ahead_of_server".into());
        }
        if target < r.since_cursor
            || target > self.cursor.get()
            || r.after
                .as_ref()
                .is_some_and(|a| a.updated_seq <= r.since_cursor || a.updated_seq > target)
        {
            return Err("invalid_cursor_range".into());
        }
        let limit = self
            .page_limit
            .get()
            .unwrap_or(r.limit)
            .min(r.limit)
            .min(500);
        let mut entries: Vec<_> = self
            .entries
            .borrow()
            .values()
            .filter(|s| {
                s.updated_seq > r.since_cursor
                    && s.updated_seq <= target
                    && r.after
                        .as_ref()
                        .is_none_or(|a| (s.updated_seq, &s.entry_id) > (a.updated_seq, &a.entry_id))
                    && r.entry_ids
                        .as_ref()
                        .is_none_or(|ids| ids.contains(&s.entry_id))
            })
            .cloned()
            .collect();
        entries.sort_by(|a, b| (a.updated_seq, &a.entry_id).cmp(&(b.updated_seq, &b.entry_id)));
        let more = entries.len() > limit;
        entries.truncate(limit);
        Ok(page(target, more, entries))
    }

    fn commit_batch(&self, rows: Vec<Value>) -> Vec<Value> {
        let mut seen = HashSet::new();
        rows.into_iter()
            .map(|row| {
                let mutation = row["mutationId"].as_str().unwrap();
                if !seen.insert(mutation.to_owned()) {
                    return json!({
                        "entryId": row["entryId"],
                        "mutationId": mutation,
                        "status": "rejected",
                        "code": "mutation_conflict",
                        "message": "mutation ID already used for a different request"
                    });
                }
                self.commit(row)
            })
            .collect()
    }
    fn commit(&self, row: Value) -> Value {
        let id = row["entryId"].as_str().unwrap();
        self.commit_order.borrow_mut().push(id.into());
        let mutation = row["mutationId"].as_str().unwrap();
        let received = row["baseRevision"].as_u64().unwrap();
        if let Some(expected) = self.expected_bases.borrow_mut().get_mut(id) {
            assert_eq!(
                expected.pop_front(),
                Some(received),
                "unexpected commit for {id}"
            );
        }
        let expected = self.entries.borrow().get(id).map_or(0, |s| s.revision);
        // A successful v3 retry survives subsequent edits on the same entry.
        if let Some((original, reply)) = self.receipts.borrow().get(mutation) {
            if original == &row {
                return reply.clone();
            }
            return json!({
                "entryId": id,
                "mutationId": mutation,
                "status": "rejected",
                "code": "mutation_conflict",
                "message": "mutation ID already used for a different request"
            });
        }
        // Simulate a rejection whose newer revision is not yet visible to listing.
        let expected = if self.reject_stale.get() {
            received + 1
        } else {
            expected
        };
        if expected != received {
            return json!({"entryId":id,"mutationId":mutation,"status":"rejected","code":"stale_revision","expectedBaseRevision":expected,"receivedBaseRevision":received});
        }
        if self.unavailable.borrow().as_deref() == Some(id) {
            return json!({"entryId":id,"mutationId":mutation,"status":"rejected","code":"unavailable","message":"service unavailable"});
        }
        if let Some(code) = self.missing_blob.take() {
            return json!({"entryId":id,"mutationId":mutation,"status":"rejected","code":code});
        }
        let cursor = self.cursor.get() + 1;
        let revision = expected + 1;
        let blob = row["blobId"].as_str();
        self.entries.borrow_mut().insert(
            id.into(),
            State {
                entry_id: id.into(),
                revision,
                updated_seq: cursor,
                updated_at: cursor as f64,
                deleted: row["op"] == "delete",
                blob_id: blob.map(str::to_owned),
                blob_size: blob.map(|b| self.blobs.borrow()[b].len() as f64),
                encrypted_metadata: row["encryptedMetadata"].as_str().unwrap().into(),
            },
        );
        self.cursor.set(cursor);
        let reply = json!({"entryId":id,"mutationId":mutation,"status":"accepted","revision":revision,"cursor":cursor});
        self.receipts
            .borrow_mut()
            .insert(mutation.into(), (row, reply.clone()));
        reply
    }
}

impl crate::application::pull::PullStore for Rc<Vault> {
    async fn markers(&self) -> Result<Vec<Marker>> {
        self.as_ref().markers().await
    }
    async fn lookup(&self, ids: &[String]) -> Result<Vec<Option<Marker>>> {
        self.as_ref().lookup_markers(ids).await
    }
    async fn save(&self, files: &[Marker]) -> Result<()> {
        self.as_ref().save_markers(files).await
    }
    async fn remove(&self, ids: &[String]) -> Result<()> {
        self.as_ref().remove_markers(ids).await
    }
}

impl crate::SessionStore for Rc<Vault> {
    async fn has_write_journals(&self) -> Result<bool> {
        Ok(!self.disk.journals.borrow().is_empty())
    }
    async fn checkpoint(&self, cursor: u64) -> Result<()> {
        self.as_ref().checkpoint(cursor).await
    }
    async fn marked(&self, ids: &[String]) -> Result<Vec<bool>> {
        Ok(self
            .lookup_markers(ids)
            .await?
            .into_iter()
            .map(|m| m.is_some())
            .collect())
    }
    type Error = String;
    fn changed() -> String {
        crate::scheduler::SESSION_STORE_CHANGED.into()
    }
    fn tables(&self) -> &impl sync_vault_store::Tables<Error: Into<String>> {
        self.disk.tables()
    }
    fn missing() -> String {
        "missing store".into()
    }
    fn deferred(&self) -> bool {
        true
    }
    async fn cursor(&self) -> Result<u64> {
        self.as_ref().cursor().await
    }
}
const VAULT_ID: &str = "vault";

type Live = crate::application::LiveSession<
    Rc<replica::Server>,
    replica::NoAbort,
    sync_native::LocalTasks<String>,
    Vec<u8>,
>;

pub(crate) struct Device {
    executor: sync_native::Executor,
    session: Rc<Live>,
    key: Zeroizing<[u8; 32]>,
    limit: Option<f64>,
    retry_cache: Rc<crate::memory::RetryCache<Vec<u8>, String>>,
    live: live::Network,
    interrupted: Cell<bool>,
    upload_reads: Cell<usize>,
    completed_uploads: RefCell<Vec<String>>,
    reading: Gate,
    upload_stat: Cell<upload::StatSource>,
    upload_log: Option<upload::Log>,
    pub(super) engine: Rc<SyncRuntime<Rc<replica::Server>, Rc<Vault>>>,
    vault: Rc<Vault>,
    remote: Rc<Remote>,
}
fn invalidate(device: &Device, reattach: bool) -> &'static str {
    if reattach {
        let store = device.engine.detach_store().unwrap();
        device.engine.set_store(store, Default::default());
        "store changed"
    } else {
        device.engine.core.invalidate();
        "rules changed"
    }
}

impl Device {
    fn new(name: &'static str, remote: &Rc<Remote>) -> Self {
        Self::with_budget(name, remote, None)
    }
    fn with_budget(name: &'static str, remote: &Rc<Remote>, limit: Option<f64>) -> Self {
        Self::with_key(name, remote, limit, [7; 32])
    }
    fn with_key(
        name: &'static str,
        remote: &Rc<Remote>,
        limit: Option<f64>,
        key: [u8; 32],
    ) -> Self {
        let cipher = || Cipher::new(TestCrypto::default(), Zeroizing::new(key.to_vec()));
        let engine = Rc::new(SyncRuntime::default());
        let mut vault = Vault::new(PageSource::Shared(remote.clone()), ApplyMode::WriteFiles);
        if let Some(bytes) = limit {
            vault.disk.limit(bytes);
        }
        vault.disk.schedule = Some(engine.core.scheduler.schedule.clone());
        vault.disk.identity = Some(Identity {
            modified: Cell::new(123),
            rules: RefCell::new(selection::DeviceRules::RegularFiles.build()),
            name,
            cipher: cipher(),
        });
        vault.encrypted = Some(payload::Payloads::new(vault.disk.host(
            encrypted::Downloads {
                cipher: cipher(),
                blobs: remote.blobs.clone(),
            },
        )));
        let vault = Rc::new(vault);
        engine.set_store(vault.clone(), Default::default());
        let executor = sync_native::Executor::default();
        let session = Live::open(
            vault.disk.budget().clone(),
            executor.tasks(|| "closed".into(), |_| false),
        )
        .unwrap();
        Self {
            key: Zeroizing::new(key),
            limit,
            retry_cache: session.retry_cache().unwrap(),
            executor,
            session,
            live: live::Network::default(),
            interrupted: Cell::new(false),
            upload_reads: Cell::default(),
            completed_uploads: RefCell::default(),
            reading: Gate::default(),
            upload_stat: Cell::default(),
            upload_log: None,
            engine,
            vault,
            remote: remote.clone(),
        }
    }
    pub(crate) fn disk(&self) -> &Disk {
        &self.vault.disk
    }
    pub(crate) async fn entry_id(&self, path: &str) -> String {
        self.vault.owner(path).await.unwrap().unwrap().entry_id
    }
    pub(crate) fn restart(&mut self) {
        self.session = Live::open(
            self.disk().budget().clone(),
            self.executor.tasks(|| "closed".into(), |_| false),
        )
        .unwrap();
        self.retry_cache = self.session.retry_cache().unwrap();
        self.engine = Rc::new(SyncRuntime::default());
        Rc::get_mut(&mut self.vault)
            .expect("no active operations")
            .disk
            .schedule = Some(self.engine.core.scheduler.schedule.clone());
        self.engine
            .set_store(self.vault.clone(), Default::default());
    }
    pub(crate) fn touch(&self) {
        let time = &self.disk().identity.as_ref().unwrap().modified;
        time.set(time.get() + 1);
    }
    pub(crate) fn commit_reply(&self) -> &Gate {
        &self.remote.reply
    }
    pub(crate) fn download(&self) -> &Gate {
        &self.vault.gates.download
    }
    pub(crate) fn cursor(&self) -> u64 {
        self.vault.cursor.get()
    }
    pub(crate) async fn edit(&self, path: &str, body: &str) {
        self.touch();
        self.disk().put(path, body);
        self.scan().await.unwrap()
    }
    pub(crate) async fn push(&self) -> Result<push::service::PushResult> {
        self.engine
            .push(
                &self,
                self.engine.attachment()?,
                adapter::Batch {
                    protocol: crate::realtime::SyncProtocol::V2,
                    report: &|progress| {
                        if let Some(log) = &self.upload_log {
                            log.progress.borrow_mut().push(progress);
                        }
                        Ok(())
                    },
                    priority: vec![],
                    workers: None,
                    generation: None,
                },
                async || {
                    self.vault.gates.authorizing.wait().await;
                    Ok(VAULT_ID.into())
                },
                |_, _, _| {
                    Ok(upload::Session {
                        device: self,
                        live: None,
                        writer: self.disk(),
                    })
                },
            )
            .await
    }
    fn refresh_selection(&self, store: &Vault) {
        store.selection.check.replace(Some(
            operations::FileOperation::new(&self, true).selection(),
        ));
    }
    pub(crate) async fn pull(&self, mode: PullMode) -> Result<()> {
        self.pull_with(mode, options()).await
    }
    async fn pull_with(&self, mode: PullMode, options: Options) -> Result<()> {
        self.engine
            .pull::<_, Vault, _>(&self, self.engine.attachment()?, mode, |store, policy| {
                store.selection.check.replace(Some(policy.selection()));
                (
                    store,
                    Options {
                        atomic_writes: false,
                        check_exclusions: !self.disk().hidden.is_empty(),
                        ..options
                    },
                )
            })
            .await
    }
}
const PATH: &str = "private-note.bin";
pub(crate) fn pair() -> (Device, Device) {
    let remote = Rc::new(Remote::default());
    (Device::new("a", &remote), Device::new("b", &remote))
}
impl Disk {
    pub(super) fn selection(&self, path: &str, deleted: bool) -> Option<crate::rules::Selection> {
        self.identity
            .as_ref()
            .map(|i| i.rules.borrow().rules.select(path, deleted))
    }
}
