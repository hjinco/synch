use super::*;
mod batches;
mod capabilities;
mod dispatch;
mod manifests;
mod pricing;
use crate::test_support::Memory;
use serde_json::{Value, json};
use std::{
    cell::{Cell, RefCell},
    rc::Rc,
};
use sync_native::MappedCrypto;
use sync_protocol::realtime::{Capabilities, Deployment};
use sync_vault_io::test_support::MemoryWriter;
use sync_vault_store::fixture::block_on;
use zeroize::Zeroizing;

const SETTING: &str = "test-managed-settings.json";
const PATH: &str = "notes/private.md";
fn id(n: u32) -> Id {
    format!("00000000-0000-4000-8000-{n:012}").parse().unwrap()
}

#[derive(Default)]
struct Pause {
    armed: Cell<bool>,
    waiting: Cell<bool>,
    reply: sync_platform::reply::Reply<()>,
}

impl Pause {
    fn arm(&self) {
        self.armed.set(true);
    }
    async fn check(&self) {
        if self.armed.take() {
            self.waiting.set(true);
            self.reply.wait().await;
            self.waiting.set(false);
        }
    }
    fn resume(&self) {
        assert!(self.waiting.get());
        self.reply.settle(());
    }
}

#[derive(Default)]
struct Server {
    requests: RefCell<Vec<Value>>,
    history: RefCell<Option<Value>>,
    retained: RefCell<Option<Vec<u8>>>,
    pages: RefCell<std::collections::VecDeque<Value>>,
    manifest: manifests::Storage,
    body: RefCell<Vec<u8>>,
    status: RefCell<Value>,
    commit: RefCell<Value>,
    puts: Cell<u32>,
    gets: Cell<u32>,
    batch_put: batches::Uploads,
    batch_turns: Cell<usize>,
    deny_upload: Cell<bool>,
    batch_get: Cell<bool>,
    get_batches: RefCell<Vec<usize>>,
    get_fault: Cell<Option<&'static str>>,
    last_get: RefCell<String>,
    buffer_unavailable: Cell<bool>,
    lose_put: Cell<bool>,
    stall_put: Cell<bool>,
    pause_put: Pause,
    refresh_put: Cell<bool>,
    pause_note: Pause,
    reject_note: Cell<Option<&'static str>>,
    pause_block: Pause,
    pause_renewal: Pause,
    age_after_members: Cell<bool>,
    fail_renewal: Cell<bool>,
    retain_root: Cell<bool>,
    stall_get: Cell<bool>,
    invalidate_put: Cell<bool>,
    http_ms: Cell<u64>,
    blocks_at_note: Cell<usize>,
    commits: RefCell<Vec<Value>>,
    manifest_status: RefCell<Option<Value>>,
    late_body: RefCell<Option<(Vec<u8>, Hold)>>,
    receipt: RefCell<Option<Value>>,
    commit_ms: Cell<u64>,
    lose_ack: Cell<bool>,
    wrong_ack: Cell<bool>,
    edit_on_put: Cell<bool>,
    defer_on_get: Cell<Option<Id>>,
    save_on_get: Cell<Option<&'static [u8]>>,
    open: Cell<bool>,
    status_error: Cell<Option<&'static str>>,
    edit_on_commit: Cell<bool>,
    grow_on_commit: Cell<Option<usize>>,
    save_on_commit: Cell<Option<&'static str>>,
    cancelled: Cell<bool>,
    cancel_error: Cell<bool>,
    restore_source: Cell<Option<u64>>,
    reject_once: Cell<Option<&'static str>>,
}

impl Server {
    // Run only scheduled polls up to the host I/O boundary. The number
    // of store and transport turns depends on which peers can join.
    fn wait_for_body(&self, mut task: std::pin::Pin<&mut impl Future>) {
        use std::task::Poll;
        crate::test_support::run_ready(std::future::poll_fn(|cx| {
            assert!(task.as_mut().poll(cx).is_pending());
            if self.late_body.borrow().is_some() {
                Poll::Ready(())
            } else {
                Poll::Pending
            }
        }));
    }

    fn remote(&self) -> Remote {
        let mut value = self.commit.borrow().clone();
        value["revision"] = json!(value["baseRevision"].as_u64().unwrap() + 1);
        value["rootCipherBytes"] = if value["contentRef"]["rootKind"] == "manifest" {
            self.status.borrow()["root"]["sizeBytes"].clone()
        } else {
            json!(self.body.borrow().len())
        };
        value["updatedAt"] = json!(910);
        value["deleted"] = json!(false);
        serde_json::from_value(value).unwrap()
    }
}

struct Device {
    cursor: Cell<u64>,
    marked: Cell<bool>,
    selection: Rc<crate::execution::selection::SelectionCache<(u64, u32)>>,
    excluded: RefCell<Vec<String>>,
    markers: RefCell<Vec<crate::execution::selection::Marker>>,
    deferred: Cell<bool>,
    snapshot_reads: Cell<usize>,
    digest_limit: Cell<u64>,
    upload_limit: Cell<u64>,
    writes: Cell<manifest::Writes>,
    prefer_remote: Cell<bool>,
    fail_read: Cell<bool>,
    grow_after_stat: Cell<bool>,
    revoke_on_read: Cell<bool>,
    reader_unavailable: Cell<bool>,
    deferral: Cell<Option<InstallDeferral>>,
    server: Rc<Server>,
    writer: MemoryWriter,
    budget: ByteBudget<Vec<u8>, String>,
    stages: Option<StageQueue<Vec<u8>, String>>,
    cipher: Cipher<MappedCrypto>,
    cache: Rc<sync_resources::memory::CiphertextCache<Vec<u8>, String>>,
    next: Cell<u32>,
    v2: Cell<bool>,
    now: Cell<u64>,
    tables: Memory,
    coordinator: Coordinator,
    events: crate::local::events::EventGate,
}

#[derive(Clone)]
pub(crate) struct Client(Rc<Device>);
impl Client {
    fn new(server: &Rc<Server>) -> Self {
        Self::with_budget(
            server,
            ByteBudget::bounded(64 << 20, str::to_owned).unwrap(),
        )
    }
    fn with_budget(server: &Rc<Server>, budget: ByteBudget<Vec<u8>, String>) -> Self {
        let writer = MemoryWriter::default();
        writer.conditional.set(true);
        Self(Rc::new(Device {
            server: server.clone(),
            cursor: Cell::default(),
            marked: Cell::default(),
            selection: Rc::default(),
            excluded: RefCell::default(),
            markers: RefCell::default(),
            deferred: Cell::new(true),
            snapshot_reads: Cell::default(),
            digest_limit: Cell::default(),
            upload_limit: Cell::new(u64::MAX),
            prefer_remote: Cell::default(),
            fail_read: Cell::default(),
            grow_after_stat: Cell::default(),
            revoke_on_read: Cell::default(),
            reader_unavailable: Cell::default(),
            deferral: Cell::default(),
            writes: Cell::new(manifest::Writes {
                create: true,
                replace_text: true,
                replace_binary: false,
                manifest: Some(manifest::Sink::Buffered),
                rename: true,
                remove: true,
            }),
            writer,
            stages: budget.stages(),
            cache: Rc::new(budget.create_cache(1024).unwrap()),
            budget,
            cipher: Cipher::new(MappedCrypto::default(), Zeroizing::new(vec![1; 32])),
            next: Cell::new(10),
            v2: Cell::default(),
            now: Cell::new(100),
            tables: Memory::default(),
            coordinator: Coordinator::default(),
            events: Default::default(),
        }))
    }
    fn blocks(&self) -> Blocks<'_, Self, Memory> {
        Blocks {
            batches: None,
            grant: None,
            note_queued: None,
            generation: self.stages().and_then(StageQueue::generation),
            pipeline: None,
            host: self.clone(),
            tables: &self.0.tables,
            rejections: self,
            coordinator: &self.0.coordinator,
            vault: id(1),
            version: KeyVersion::MIN,
        }
    }
    fn write(&self, bytes: &[u8]) {
        self.write_at(PATH, bytes);
    }
    fn write_at(&self, path: &str, bytes: &[u8]) {
        self.0
            .writer
            .files
            .borrow_mut()
            .insert(path.into(), bytes.to_vec());
    }
    fn push(&self, base: u64, bytes: &[u8]) -> Result<u64, String> {
        self.write(bytes);
        crate::test_support::run_ready(self.blocks().push(id(2), PATH, base, FileDigest::of(bytes)))
    }
    fn state(&self) -> StateRow {
        self.0.tables.get(&id(2).to_string()).unwrap().state()
    }
}

impl Platform for Client {
    type Error = String;
    type Bytes = Vec<u8>;
    type Crypto = MappedCrypto;
    fn invalid(message: &str) -> String {
        message.into()
    }
    fn uuid(&self) -> Result<Id, String> {
        Ok(id(self.0.next.replace(self.0.next.get() + 1)))
    }
    fn now(&self) -> f64 {
        self.0.now.get() as f64
    }
    fn cipher(&self) -> &Cipher<MappedCrypto> {
        &self.0.cipher
    }
    fn cancellation_session(&self) -> Result<NegotiatedSession, String> {
        Ok(NegotiatedSession {
            capabilities: Capabilities {
                block_put_batch: self.0.server.batch_put.enabled.get().then_some(
                    sync_protocol::realtime::BlockBatch {
                        max_items: self.0.server.batch_put.max_items(),
                        max_item_cipher_bytes: 128 * 1024,
                    },
                ),
                block_get_batch: self.0.server.batch_get.get().then_some(
                    sync_protocol::realtime::BlockBatch {
                        max_items: 3,
                        max_item_cipher_bytes: 128 * 1024,
                    },
                ),
                deployment: Deployment::SelfHosted,
                api_version: None,
                presence: false,
            },
            protocol: if self.0.v2.get() {
                SyncProtocol::V2
            } else {
                SyncProtocol::V3
            },
        })
    }
    fn session(&self, _: &str, direction: Direction) -> Result<NegotiatedSession, String> {
        if direction == Direction::Upload && self.0.server.deny_upload.get() {
            return Err("Upload disabled".into());
        }
        self.cancellation_session()
    }
}

impl Worker for Client {
    fn cache(
        &self,
    ) -> Result<Rc<sync_resources::memory::CiphertextCache<Vec<u8>, String>>, String> {
        Ok(self.0.cache.clone())
    }
    fn budget(&self) -> &ByteBudget<Vec<u8>, String> {
        &self.0.budget
    }
    fn stages(&self) -> Option<&sync_resources::memory::StageQueue<Self::Bytes, Self::Error>> {
        self.0.stages.as_ref()
    }
    fn cleanup(&self, task: impl Future<Output = ()> + 'static) {
        block_on(task)
    }
    async fn yield_upload(&self) -> Result<(), String> {
        self.0
            .tables
            .faults
            .hit(crate::test_support::faults::Point::UploadScan)
            .await?;
        self.budget().check()
    }
    async fn batch_turn(&self) -> Result<(), String> {
        self.0.server.batch_turns.update(|n| n + 1);
        self.budget().check()
    }
}

impl Network for Client {
    type Http = Self;
    async fn list(&self, request: &crate::execution::listing::Request) -> Result<Page, String> {
        self.0
            .server
            .requests
            .borrow_mut()
            .push(serde_json::to_value(request).unwrap());
        let value = self
            .0
            .server
            .pages
            .borrow_mut()
            .pop_front()
            .expect("missing v3 page");
        serde_json::from_value(value).map_err(|e| e.to_string())
    }
    async fn versions(&self, _: &Value) -> Result<Option<crate::history::Page>, String> {
        self.0
            .server
            .history
            .borrow()
            .clone()
            .map(serde_json::from_value)
            .transpose()
            .map_err(|e| e.to_string())
    }
    fn server_code(error: &String) -> Option<String> {
        Some(error.clone())
    }
    fn http_congested(error: &String) -> bool {
        error == "throttled"
    }
    fn transfer_missing(error: &String) -> bool {
        error == "upload_not_found"
    }
    fn transfer_closed(error: &String) -> bool {
        error == "upload_closed" || error == "upload_expired"
    }
    fn rejected(&self, e: ServerRejection) -> String {
        e.code
    }
    fn batch_error(code: String) -> String {
        code
    }
    fn http(&self) -> &Self {
        self
    }
    async fn commit_batch(&self, items: &[V3Mutation<'_>]) -> Result<BatchReply, String> {
        if self.0.server.batch_put.enabled.get() {
            return self.0.server.batch_put.commit(self, items).await;
        }
        let mut results = Vec::new();
        for item in items {
            match self.commit(*item).await {
                Ok(batch) => results.extend(batch.results),
                Err(error) => {
                    // A lost response can still be resolved by a fresh listing.
                    if self.0.server.pages.borrow().is_empty() {
                        self.0.server.page(35, true);
                    }
                    return Err(error);
                }
            }
        }
        Ok(BatchReply { results })
    }
    async fn commit(&self, item: V3Mutation<'_>) -> Result<BatchReply, String> {
        let s = &self.0.server;
        self.0.now.update(|now| now + s.commit_ms.take());
        let m = serde_json::to_value(item).unwrap();
        s.commits.borrow_mut().push(m["entryId"].clone());
        assert!(!m.to_string().contains(PATH));
        if let Some(accepted) = s.receipt.take() {
            assert_eq!(m, accepted);
            let ack = json!({"status":"accepted", "entryId":m["entryId"], "mutationId":m["mutationId"],
                "revision":m["baseRevision"].as_u64().unwrap()+1, "cursor":34});
            return Ok(serde_json::from_value(json!({"results":[ack]})).unwrap());
        }
        if m.get("transferId").is_some() {
            assert_eq!(m["mutationId"], m["transferId"]);
            let status = s
                .batch_put
                .status(m["transferId"].as_str().unwrap())
                .unwrap_or_else(|| s.status.borrow().clone());
            assert_eq!(m["contentRef"]["rootId"], status["root"]["blobId"]);
        } else {
            assert_eq!(
                m.get("versionId").is_some(),
                s.restore_source.get().is_some()
            );
        }
        let revision = m["baseRevision"].as_u64().unwrap() + 1;
        if let Some(code) = s.reject_once.take() {
            if let Some(status) = s.manifest_status.take() {
                s.status.replace(status);
            }
            if s.edit_on_commit.get() {
                self.write(b"late edit");
            }
            let reply = json!({"status":"rejected","entryId":m["entryId"],"mutationId":m["mutationId"],
                "code":code,"receivedBaseRevision":m["baseRevision"]});
            return Ok(serde_json::from_value(json!({"results":[reply]})).unwrap());
        }
        let mut ack = json!({"status":"accepted","entryId":m["entryId"],"mutationId":m["mutationId"],
        "revision":if s.wrong_ack.get(){revision+1}else{revision},"cursor":33});
        if let Some(revision) = s.restore_source.get() {
            ack["restoredFromRevision"] = json!(revision);
            ack["restoredFromVersionId"] = m["versionId"].clone();
        }
        s.commit.replace(m);
        self.0
            .tables
            .faults
            .hit(crate::test_support::faults::Point::ServerCommitted)
            .await?;
        if let Some(status) = s.manifest_status.take() {
            s.status.replace(status);
        }
        if let Some(path) = s.save_on_commit.take() {
            self.writer()
                .files
                .borrow_mut()
                .insert(path.into(), b"saved".to_vec());
        }
        if let Some(size) = s.grow_on_commit.take() {
            self.write(&vec![7; size]);
        }
        if s.edit_on_commit.get() {
            self.write(b"late edit");
        }
        if s.lose_ack.take() {
            return Err("lost acknowledgement".into());
        }
        Ok(serde_json::from_value(json!({"results":[ack]})).unwrap())
    }
}

impl FileSource for Client {
    async fn verification_size(&self, path: &str) -> Result<Option<u64>, String> {
        let size = self
            .writer()
            .files
            .borrow()
            .get(path)
            .map(|bytes| bytes.len() as u64);
        if self.0.grow_after_stat.take() {
            self.write_at(path, b"an even longer save");
        }
        Ok(size)
    }
    fn conflict_policy(&self) -> Result<crate::conflict::Policy, String> {
        Ok(if self.0.prefer_remote.get() {
            crate::conflict::Policy::PreferRemote
        } else {
            crate::conflict::Policy::ConflictCopy
        })
    }
    fn config_path(&self, path: &str) -> Result<rules::ConfigPath, String> {
        Ok(if path == SETTING {
            rules::ConfigPath::Enabled
        } else if rules::forbidden(path, ".obsidian") {
            rules::ConfigPath::Private
        } else {
            rules::ConfigPath::Ordinary
        })
    }
    async fn exclusion(&self, path: &str) -> Result<rules::Exclusion, String> {
        Ok(rules::Exclusion::Rule(
            self.0
                .excluded
                .borrow()
                .iter()
                .any(|prefix| path.starts_with(prefix)),
        ))
    }
    fn reader(&self) -> Option<manifest::Reader> {
        if self.0.reader_unavailable.get() {
            return None;
        }
        Some(match self.0.upload_limit.get() {
            u64::MAX => manifest::Reader::Ranges,
            limit => manifest::Reader::Snapshot { limit },
        })
    }
    async fn source(&self, path: &str) -> Result<Vec<u8>, String> {
        if self.0.fail_read.take() {
            return Err("Read failed".into());
        }
        let bytes = self.writer().read(path).await?;
        if self.0.revoke_on_read.take() {
            self.0.writes.set(manifest::Writes::default());
        }
        if bytes.len() as u64 > self.0.upload_limit.get() {
            return Err("Snapshot grew".into());
        }
        Ok(bytes)
    }
    async fn snapshot(
        &self,
        path: &str,
        limit: u64,
        _hold: sync_resources::memory::Hold,
    ) -> Result<Vec<u8>, String> {
        self.0.snapshot_reads.set(self.0.snapshot_reads.get() + 1);
        let files = self.writer().files.borrow();
        let bytes = files.get(path).ok_or("Missing snapshot")?;
        if bytes.len() as u64 > limit {
            return Err("Snapshot grew".into());
        }
        Ok(bytes.clone())
    }
    fn deferred_snapshot(&self, error: &String) -> bool {
        error == "Snapshot grew"
    }
    async fn upload_digest(&self, path: &str, limit: u64) -> Result<(String, u64), String> {
        self.0.server.batch_put.before_check(path).await;
        self.0.digest_limit.set(limit);
        let file = FileDigest::from_buffer(&self.snapshot(path, limit, Default::default()).await?);
        Ok((digest(&file.sha256), file.length))
    }
}

impl FileTarget for Client {
    type Writer = MemoryWriter;
    fn writer(&self) -> &MemoryWriter {
        &self.0.writer
    }
    fn writes(&self, _: &str) -> manifest::Writes {
        let mut writes = self.0.writes.get();
        if self.0.server.manifest.counting.get() {
            writes.manifest = Some(manifest::Sink::Private {
                create: true,
                replace: false,
            });
        }
        writes
    }
    fn journal_full(error: &String) -> bool {
        error == "Upload journal full"
    }
    async fn restore_capture(
        &self,
        path: &str,
        hash: &str,
        revision: Revision,
    ) -> Result<bool, String> {
        let capture = format!(".trash/synch-{}-{}", revision.entry_id, revision.revision);
        let files = self.writer().files.borrow();
        let Some(bytes) = files.get(&capture) else {
            return Ok(false);
        };
        if files.contains_key(path) || digest(&FileDigest::of(bytes).sha256) != hash {
            return Ok(false);
        }
        let bytes = bytes.clone();
        drop(files);
        self.write_at(path, &bytes);
        Ok(true)
    }
    fn staging_deferral(error: &String) -> Option<InstallDeferral> {
        (*error == Self::buffer_unavailable()).then_some(InstallDeferral::BufferUnavailable)
    }
    fn installation_deferred(&self, reason: InstallDeferral) -> Result<(), String> {
        self.0.deferral.set(Some(reason));
        Ok(())
    }
}

impl Host for Client {
    async fn begin_download(
        &self,
        grant: &sync_resources::memory::ContentReservation<Self::Bytes, Self::Error>,
        _path: &str,
        file: FileDigest,
        _replacing: bool,
    ) -> Result<impl manifest::Stage<Self>, String> {
        if self.0.server.buffer_unavailable.take() {
            return Err(Self::buffer_unavailable());
        }
        manifests::Sink::open(self, grant, file)
    }
    async fn upload_source(
        &self,
        grant: &sync_resources::memory::ContentReservation<Self::Bytes, Self::Error>,
        path: &str,
        expected: sync_content::v3::FileDigest,
    ) -> std::result::Result<impl manifest::Source<Error = String, Bytes = Self::Bytes>, String>
    {
        manifests::Snapshot::open(self.clone(), grant, path, expected).await
    }
}
impl http::Host for Client {
    type Error = String;
    type Bytes = Vec<u8>;
    fn invalid(message: &'static str) -> String {
        message.into()
    }
    async fn execute(
        &self,
        r: &http::Request,
        body: Option<&Vec<u8>>,
        hold: Hold,
        check: Box<dyn Fn() -> Result<(), String>>,
    ) -> Result<(u16, Reply<Vec<u8>>), String> {
        check()?;
        let s = &self.0.server;
        assert!(!serde_json::to_string(r).unwrap().contains(PATH));
        self.0.now.update(|now| now + s.http_ms.get());
        if r.path() == "/v1/sync/transfers/batch" {
            return s.batch_put.execute(self, body.unwrap(), hold).await;
        }
        if r.path() == "/v1/sync/roots/batch" {
            assert_eq!(r.method(), "POST");
            let items: Value = serde_json::from_str(r.json_body().unwrap()).unwrap();
            let count = items["items"].as_array().unwrap().len();
            assert!((2..=3).contains(&count));
            s.get_batches.borrow_mut().push(count);
            if s.get_fault.get() == Some("stall") {
                s.late_body.replace(Some((vec![], hold)));
                return std::future::pending().await;
            }
            let fault = s.get_fault.take();
            let mut frame = b"SGB1".to_vec();
            frame.extend_from_slice(&(count as u16).to_be_bytes());
            for index in (0..count).rev() {
                let mut bytes = s.body.borrow().clone();
                let mut code = "";
                if index == 0
                    && let Some(fault) = fault
                {
                    match fault {
                        "tamper" => bytes[0] ^= 1,
                        "trailing" => {}
                        error => {
                            code = error;
                            bytes.clear();
                        }
                    }
                }
                frame.extend_from_slice(&(index as u16).to_be_bytes());
                frame.extend_from_slice(&(code.len() as u16).to_be_bytes());
                frame.extend_from_slice(&(bytes.len() as u32).to_be_bytes());
                frame.extend_from_slice(code.as_bytes());
                frame.extend_from_slice(&bytes);
            }
            if fault == Some("trailing") {
                frame.push(0);
            }
            return Ok((200, Reply::Ciphertext(frame)));
        }
        if r.method() == "GET"
            && let Some(limit) = r.download_limit()
            && s.stall_get.take()
        {
            s.late_body.replace(Some((vec![0; limit], hold)));
            return std::future::pending().await;
        }
        if r.method() == "GET"
            && r.download_limit().is_some()
            && let Some(entry) = s.defer_on_get.take()
        {
            self.0
                .coordinator
                .deferred_recovery([entry.to_string()].into());
        }
        // A listing may mix leased manifest requests with direct blocks.
        if r.path().contains("/reads/")
            || r.path().contains("?readId=")
            || r.headers()
                .get("x-synch-root-kind")
                .is_some_and(|k| k == "manifest")
            || s.status.borrow()["root"]["kind"] == "manifest"
                && !r.headers().contains_key("x-synch-root-kind")
        {
            if r.path().contains("/objects/") && body.is_some() {
                s.pause_put.check().await;
                if s.refresh_put.take() {
                    check()?;
                }
            }
            if r.method() == "GET"
                && r.download_limit().is_some()
                && s.manifest.requests.borrow().len() == 1
            {
                s.pause_block.check().await;
            }
            if r.method() == "GET" && r.path().contains("/members") && s.age_after_members.take() {
                self.0.now.update(|now| now + 500_000);
            }
            if r.method() == "PUT"
                && r.path().contains("/reads/")
                && s.manifest.lease.borrow().is_some()
            {
                s.pause_renewal.check().await;
                if s.fail_renewal.take() {
                    return Err("lost lease renewal".into());
                }
            }
            if r.path().contains("/objects/")
                && let Some(bytes) = body
                && s.stall_put.take()
            {
                s.late_body.replace(Some((bytes.clone(), hold)));
                return std::future::pending().await;
            }
            if let Some(bytes) = body
                && r.headers()
                    .get("x-synch-object-kind")
                    .is_some_and(|k| k == "manifest")
                && s.retain_root.take()
            {
                s.late_body.replace(Some((bytes.clone(), hold)));
            }
            return s.manifest.execute(self, r, body);
        }
        match r.method() {
            "PUT" => {
                let h = r.headers();
                let transfer = &h["x-synch-mutation-id"];
                let state = self.0.tables.get(&h["x-synch-entry-id"]).unwrap().state();
                assert_eq!(state.dirty.unwrap().mutation_id, *transfer);
                assert_eq!(r.path(), format!("/v1/sync/transfers/{transfer}"));
                if let Some(bytes) = body {
                    s.pause_note.check().await;
                    if let Some(code) = s.reject_note.take() {
                        return Err(code.into());
                    }
                    if s.invalidate_put.take() {
                        self.stages().unwrap().invalidate();
                    }
                    if s.status.borrow()["root"]["kind"] == "manifest"
                        && s.status.borrow()["phase"] == "open"
                    {
                        s.blocks_at_note.set(s.manifest.writes.borrow().len());
                        s.manifest_status.replace(Some(s.status.take()));
                    }
                    assert_eq!(h["x-synch-reuse-root"], "false");
                    assert_eq!(
                        h["x-synch-cipher-sha256"],
                        digest(&FileDigest::from_buffer(bytes).sha256)
                    );
                    if s.stall_put.take() {
                        s.late_body.replace(Some((bytes.clone(), hold)));
                        return std::future::pending().await;
                    }
                    s.puts.set(s.puts.get() + 1);
                    s.body.replace(bytes.clone());
                } else {
                    assert_eq!(h["x-synch-reuse-root"], "true");
                    assert!(!h.contains_key("x-synch-cipher-sha256"));
                    if let Some(bytes) = s.manifest.object(&h["x-synch-root-id"]) {
                        s.body.replace(bytes);
                    }
                }
                s.status.replace(json!({"transferId":transfer,"phase":"sealed",
                    "root":{"kind":"block","blobId":h["x-synch-root-id"],"sizeBytes":s.body.borrow().len(),"state":"live"}}));
                if s.lose_put.get() {
                    return Err("lost".into());
                }
                if s.edit_on_put.get() {
                    self.write(b"edited")
                }
                if s.open.get() {
                    s.status.borrow_mut()["phase"] = json!("open");
                    s.status.borrow_mut()["root"]["state"] = json!("missing");
                    return Ok((202, Reply::Json(s.status.borrow().clone())));
                }
            }
            "GET" if r.download_limit().is_some() => {
                s.blocks_at_note.set(s.manifest.requests.borrow().len());
                s.last_get.replace(r.path().to_owned());
                s.gets.set(s.gets.get() + 1);
                if let Some(save) = s.save_on_get.take() {
                    self.write(save);
                }
                if let Some(bytes) = s.retained.take() {
                    return Ok((200, Reply::Ciphertext(bytes)));
                }
                return Ok((200, Reply::Ciphertext(s.body.borrow().clone())));
            }
            "GET" => {
                assert!(r.path().contains("/transfers/"));
                if let Some(error) = s.status_error.get() {
                    return Err(error.into());
                }
                if let Some(status) = s.batch_put.status(r.path().rsplit('/').next().unwrap()) {
                    s.batch_put.queries.set(s.batch_put.queries.get() + 1);
                    return Ok((200, Reply::Json(status)));
                }
            }
            "DELETE" => {
                if s.cancel_error.get() {
                    return Err("lost cancellation".into());
                }
                s.cancelled.set(true);
                return Ok((204, Reply::Empty));
            }
            _ => panic!(),
        }
        Ok((200, Reply::Json(s.status.borrow().clone())))
    }
}

#[test]
fn authenticated_round_trip_and_idempotent_echo() {
    for bytes in [b"".as_slice(), b"hello\r\n", &[0xff, 0, 2]] {
        let server = Rc::default();
        let a = Client::new(&server);
        let b = Client::new(&server);
        assert_eq!(a.push(0, bytes), Ok(33));
        assert_eq!(server.body.borrow().len(), bytes.len() + 32);
        let remote = server.remote();
        block_on(a.blocks().install(&remote)).unwrap();
        block_on(b.blocks().install(&remote)).unwrap();
        block_on(b.blocks().install(&remote)).unwrap();
        assert_eq!(server.gets.get(), 1);
        assert_eq!(b.writer().files.borrow()[PATH], bytes);
        assert_eq!(a.state().base, b.state().base);
        assert!(a.state().dirty.is_none());
        assert_eq!(b.budget().usage().reserved, 0.);
    }
}

#[test]
fn lost_upload_response_resumes_from_sealed_status_after_restart() {
    let server = Rc::<Server>::default();
    server.lose_put.set(true);
    let a = Client::new(&server);
    assert!(a.push(0, b"note").is_err());
    let pending = a.state().dirty.unwrap();
    let b = Client::new(&server);
    a.0.tables.reopen_into(&b.0.tables);
    assert!(b.push(0, b"another").is_err());
    assert_eq!(b.push(0, b"note"), Ok(33));
    assert_eq!(server.puts.get(), 1);
    assert_eq!(
        server.commit.borrow()["encryptedMetadata"],
        pending.encrypted_metadata
    );
}

#[test]
fn changed_source_and_unsealed_transfer_never_commit() {
    for edit in [true, false] {
        let server = Rc::<Server>::default();
        server.edit_on_put.set(edit);
        server.open.set(!edit);
        let a = Client::new(&server);
        assert!(a.push(0, b"note").is_err());
        assert!(server.commit.borrow().is_null());
        assert_eq!(server.cancelled.get(), edit);
        assert_eq!(a.state().editable_v3(crate::VAULT_KEY_VERSION), edit);
        if edit {
            server.edit_on_put.set(false);
            assert_eq!(a.push(0, b"edited"), Ok(33));
            assert_eq!(
                a.state().base.hash,
                Some(digest(&FileDigest::of(b"edited").sha256))
            );
        }
        assert_eq!(a.budget().usage().reserved, 0.);
    }
}

#[test]
fn wrong_ack_requires_an_authenticated_matching_revision() {
    let server = Rc::<Server>::default();
    server.wrong_ack.set(true);
    let a = Client::new(&server);
    assert!(a.push(0, b"note").is_err());
    assert!(a.state().dirty.is_some());
    let mut remote = server.remote();
    remote.revision += 1;
    assert!(block_on(a.blocks().install(&remote)).is_err());
    assert!(a.state().dirty.is_some());
    block_on(a.blocks().install(&server.remote())).unwrap();
    assert!(a.state().dirty.is_none());
    assert_eq!(server.gets.get(), 0);
}

#[test]
fn tampering_and_conditional_collisions_do_not_publish() {
    let s = Rc::default();
    Client::new(&s).push(0, b"remote").unwrap();
    let b = Client::new(&s);
    let mut remote = s.remote();
    remote.content_ref = ContentRef::Block(id(999));
    assert!(block_on(b.blocks().install(&remote)).is_err());
    remote = s.remote();
    remote.root_cipher_bytes += 1;
    assert!(block_on(b.blocks().install(&remote)).is_err());
    assert_eq!(s.gets.get(), 0);
    s.body.borrow_mut()[20] ^= 1;
    assert!(block_on(b.blocks().install(&s.remote())).is_err());
    assert!(b.writer().files.borrow().is_empty());
    assert!(b.0.tables.get(&id(2).to_string()).is_none());
    s.body.borrow_mut()[20] ^= 1;
    b.writer().race.set(true);
    assert!(block_on(b.blocks().install(&s.remote())).is_err());
    assert!(block_on(b.blocks().install(&s.remote())).is_err());
    assert_eq!(b.writer().files.borrow()[PATH], b"editor");
    assert_eq!(b.state().base.revision, 0);
}

#[test]
fn rejects_legacy_session_and_stale_base_before_put() {
    let s = Rc::default();
    let a = Client::new(&s);
    a.0.v2.set(true);
    assert!(a.push(0, b"note").is_err());
    a.0.v2.set(false);
    assert!(a.push(1, b"note").is_err());
    assert_eq!(s.puts.get(), 0);
}

#[test]
fn missing_block_reuses_only_the_original_ciphertext() {
    let s = Rc::<Server>::default();
    s.open.set(true);
    let a = Client::new(&s);
    assert!(a.push(0, b"note").is_err());
    let bytes = s.body.borrow().clone();
    assert_eq!(s.puts.get(), 1);
    s.open.set(false);
    assert_eq!(a.push(0, b"note"), Ok(33));
    assert_eq!(s.puts.get(), 2);
    assert_eq!(*s.body.borrow(), bytes);
}

#[test]
fn an_open_block_without_retry_bytes_requires_confirmed_cancellation_and_fresh_ids() {
    let s = Rc::<Server>::default();
    s.open.set(true);
    let a = Client::new(&s);
    assert!(a.push(0, b"note").is_err());
    let old = a.state();
    let bytes = s.body.borrow().clone();
    let b = Client::new(&s);
    a.0.tables.reopen_into(&b.0.tables);
    b.0.next.set(500);
    s.open.set(false);
    s.cancel_error.set(true);
    assert_eq!(b.push(0, b"note"), Err("lost cancellation".into()));
    assert_eq!(b.state(), old);
    assert_eq!(s.puts.get(), 1);
    s.cancel_error.set(false);
    assert_eq!(b.push(0, b"note"), Ok(33));
    assert!(s.cancelled.get());
    assert_eq!(s.puts.get(), 2);
    assert_ne!(
        s.commit.borrow()["mutationId"],
        old.upload_id().unwrap().to_string()
    );
    assert_ne!(b.state().base.v3, old.dirty.unwrap().v3);
    assert_ne!(*s.body.borrow(), bytes);
}

#[test]
fn failed_cancellation_keeps_the_journal() {
    let s = Rc::<Server>::default();
    s.edit_on_put.set(true);
    s.cancel_error.set(true);
    let a = Client::new(&s);
    assert_eq!(a.push(0, b"note"), Err("lost cancellation".into()));
    assert!(a.state().dirty.is_some());
    assert!(s.commit.borrow().is_null());
}

#[test]
fn accepted_and_reconciled_edits_queue_the_new_bytes_across_restart() {
    for lost in [false, true] {
        let s = Rc::<Server>::default();
        let a = Client::new(&s);
        s.edit_on_commit.set(true);
        s.wrong_ack.set(lost);
        assert_eq!(a.push(0, b"note").is_err(), lost);
        assert_eq!(a.writer().files.borrow()[PATH], b"late edit");
        block_on(a.blocks().install(&s.remote())).unwrap();
        let state = a.state();
        assert_eq!(state.base.revision, 1);
        assert_eq!(
            state.base.hash,
            Some(digest(&FileDigest::of(b"note").sha256))
        );
        let dirty = state.dirty.unwrap();
        assert!(dirty.queued_block());
        assert_eq!(dirty.base_revision, 1);
        assert_eq!(
            dirty.hash,
            Some(digest(&FileDigest::of(b"late edit").sha256))
        );
        assert_eq!(s.gets.get(), 0);
        let b = Client::new(&s);
        a.0.tables.reopen_into(&b.0.tables);
        b.0.next.set(100);
        s.edit_on_commit.set(false);
        s.wrong_ack.set(false);
        let latest = if lost {
            b"newer save".as_slice()
        } else {
            b"late edit"
        };
        assert_eq!(b.push(1, latest), Ok(33));
        assert_eq!(b.state().base.revision, 2);
        assert_eq!(
            b.state().base.hash,
            Some(digest(&FileDigest::of(latest).sha256))
        );
        assert!(b.state().dirty.is_none());
    }
}

#[test]
fn missing_transfer_needs_a_definitive_rejection_before_changing_ids() {
    for restart in [false, true] {
        let s = Rc::<Server>::default();
        let a = Client::new(&s);
        let bytes = vec![0; if restart { 4 } else { 1024 }];
        s.lose_put.set(true);
        assert!(a.push(0, &bytes).is_err());
        let mut old = a.state().dirty.unwrap();
        let b = if restart {
            let b = Client::new(&s);
            a.0.tables.reopen_into(&b.0.tables);
            b.0.next.set(100);
            b
        } else {
            a
        };
        s.lose_put.set(false);
        s.status_error.set(Some("upload_not_found"));
        s.reject_once.set(Some("mutation_conflict"));
        assert_eq!(b.push(0, &bytes), Err("mutation_conflict".into()));
        let replay = b.state();
        assert!(replay.committing());
        assert!(replay.matches_upload(b.blocks().vault));
        // Compare all pending fields, including the markers omitted from JSON.
        // Reopening both snapshots removes the phase guard and resets the queue flag.
        let mut lookup = replay.dirty.unwrap();
        assert_eq!(lookup.queued_block(), old.queued_block());
        lookup.reopen();
        old.reopen();
        assert_eq!(lookup, old);
        assert_eq!(s.puts.get(), 1);
        s.reject_once.set(Some("invalid_upload"));
        assert_eq!(b.push(0, &bytes), Ok(33));
        assert_ne!(s.commit.borrow()["mutationId"], old.mutation_id);
        assert_ne!(b.state().base.v3, old.v3);
        assert_eq!(s.puts.get(), 2);
        assert!(b.state().dirty.is_none());
    }
}

#[test]
fn exact_receipt_replay_requires_typed_absence() {
    let s = Rc::<Server>::default();
    let a = Client::new(&s);
    s.wrong_ack.set(true);
    assert!(a.push(0, b"note").is_err());
    s.wrong_ack.set(false);
    let original = s.commit.take();
    s.edit_on_commit.set(false);
    s.status_error.set(Some("http_404"));
    assert!(a.push(0, b"note").is_err());
    assert!(s.commit.borrow().is_null());
    s.status_error.set(Some("upload_not_found"));
    assert_eq!(a.push(0, b"note"), Ok(33));
    assert_eq!(original, *s.commit.borrow());
    assert_eq!(s.puts.get(), 1);
}

#[test]
fn note_update_compares_previous_bytes_and_never_overwrites_an_editor_save() {
    let s = Rc::default();
    let a = Client::new(&s);
    let b = Client::new(&s);
    b.writer().compare_bytes.set(true);
    a.push(0, b"first").unwrap();
    block_on(b.blocks().install(&s.remote())).unwrap();
    a.push(1, b"second").unwrap();
    block_on(b.blocks().install(&s.remote())).unwrap();
    assert_eq!(b.writer().files.borrow()[PATH], b"second");
    b.write(b"local");
    a.push(2, b"third").unwrap();
    assert!(block_on(b.blocks().install(&s.remote())).is_err());
    assert_eq!(b.writer().files.borrow()[PATH], b"local");
    assert_eq!(b.state().base.revision, 2);
}

#[test]
fn interrupted_install_reopens_with_verified_bytes_and_no_second_write() {
    use crate::test_support::faults::Point;
    let s = Rc::default();
    Client::new(&s).push(0, b"note").unwrap();
    let b = Client::new(&s);
    b.0.tables.faults.fail(Point::BeforeEntryCommit, 2);
    assert!(block_on(b.blocks().install(&s.remote())).is_err());
    assert_eq!(b.state().base.revision, 0);
    assert_eq!(b.writer().files.borrow()[PATH], b"note");
    let restarted = Client::new(&s);
    b.0.tables.reopen_into(&restarted.0.tables);
    restarted.write(&b.writer().files.borrow()[PATH]);
    restarted.writer().conditional.set(false);
    restarted.0.writes.set(manifest::Writes::default());
    block_on(restarted.blocks().install(&s.remote())).unwrap();
    assert_eq!(restarted.state().base.revision, 1);
}

#[test]
fn retry_after_lost_put_requires_authorized_absence_and_preserves_ciphertext() {
    let s = Rc::<Server>::default();
    let a = Client::new(&s);
    s.lose_put.set(true);
    assert!(a.push(0, b"note").is_err());
    let original = s.body.borrow().clone();
    s.lose_put.set(false);
    s.status_error.set(Some("http_404"));
    assert!(a.push(0, b"note").is_err());
    assert_eq!(s.puts.get(), 1);
    s.status_error.set(Some("upload_not_found"));
    assert_eq!(a.push(0, b"note"), Ok(33));
    assert_eq!(s.puts.get(), 2);
    assert_eq!(*s.body.borrow(), original);
}

#[test]
fn expired_receipts_and_unsupported_creation_remain_pending() {
    let s = Rc::<Server>::default();
    let a = Client::new(&s);
    s.wrong_ack.set(true);
    assert!(a.push(0, b"note").is_err());
    s.wrong_ack.set(false);
    a.0.now.set(86_400_100);
    assert!(a.push(0, b"note").is_err());
    assert!(a.state().dirty.is_some());
    let b = Client::new(&s);
    b.writer().conditional.set(false);
    assert!(block_on(b.blocks().install(&s.remote())).is_err());
    assert!(b.writer().files.borrow().is_empty());
    assert_eq!(b.state().base.revision, 0);
    assert!(b.state().remote.is_some());
}

mod scheduled;

#[test]
fn buffered_admission_counts_both_live_copies_against_one_budget() {
    let a = Client::new(&Rc::default());
    a.0.upload_limit.set(u32::MAX as u64);
    assert_eq!(a.blocks().upload_cost(PATH, 0).map(|c| c.bytes), Some(SLOT));
    let max = (64 * 1024 * 1024 - SLOT) / 2;
    assert_eq!(
        a.blocks().upload_cost(PATH, max).map(|c| c.bytes),
        Some(64 << 20)
    );
    assert_eq!(a.blocks().upload_cost(PATH, max + 1), None);
    assert!(!snapshot_fits(a.budget(), Purpose::Note, u64::MAX));
}

#[test]
fn streams_and_snapshots_respect_the_bulk_limit_before_reading() {
    use futures_util::FutureExt;
    use sync_resources::memory::{ResourceLimits, ResourceProfile};

    for (read_limit, reader) in [
        (u64::MAX, manifest::Reader::Ranges),
        (4, manifest::Reader::Snapshot { limit: 4 }),
    ] {
        let required = reader.reservation(4, true).unwrap();
        for available in [required - 1, required] {
            let server = Rc::<Server>::default();
            let caps = ResourceLimits {
                bytes: available + 1,
                protected_bytes: 1,
                ..Default::default()
            };
            let budget = ByteBudget::adaptive(
                ResourceProfile::Cli,
                None,
                caps,
                Default::default(),
                str::to_owned,
            )
            .unwrap();
            budget.enable_metrics();
            let client = Client::with_budget(&server, budget.clone());
            client.0.upload_limit.set(read_limit);
            if available < required {
                assert_eq!(
                    client.push(0, b"note"),
                    Err("Upload exceeds the device memory budget".into())
                );
                assert_eq!(budget.metrics().unwrap().grants, 0);
                assert_eq!(client.0.snapshot_reads.get(), 0);
                assert!(server.requests.borrow().is_empty());
                continue;
            }

            // Only the protected byte is free beyond the cost of this upload.
            let peer = block_on(budget.request_bulk(1)).unwrap();
            client.write(b"note");
            let blocks = client.blocks();
            let mut push = Box::pin(blocks.push(id(2), PATH, 0, FileDigest::of(b"note")));
            assert!(push.as_mut().now_or_never().is_none());
            assert_eq!(budget.pending(), 1);
            assert_eq!(client.0.snapshot_reads.get(), 0);
            drop(peer);
            assert_eq!(block_on(push), Ok(33));
            assert_eq!(client.0.digest_limit.get(), read_limit.min(4096));
            assert_eq!(budget.metrics().unwrap().peak_charged, required as f64);
            assert_eq!(budget.usage().reserved, 0.);
        }
    }
}

#[test]
fn cancelled_put_keeps_the_transport_copy_and_returns_the_original_to_cache() {
    use futures_util::FutureExt;
    let server = Rc::<Server>::default();
    let client = Client::new(&server);
    let budget = client.budget();
    client.write(b"note");
    server.stall_put.set(true);
    let blocks = client.blocks();
    let mut push = Box::pin(blocks.push(id(2), PATH, 0, FileDigest::of(b"note")));
    assert!(push.as_mut().now_or_never().is_none());
    let size = server.late_body.borrow().as_ref().unwrap().0.len() as f64;
    assert_eq!(budget.usage().retained, 2. * size);
    assert_eq!(budget.usage().cached, 0.);
    drop(push);
    assert_eq!(budget.usage().retained, size);
    assert_eq!(budget.usage().cached, size);
    assert_eq!(budget.usage().reserved, SLOT as f64);
    let next = budget.request_bulk(SLOT);
    assert_eq!(budget.pending(), 1);
    drop(server.late_body.take());
    drop(next.now_or_never().unwrap().unwrap());
    assert_eq!(budget.usage().reserved, 0.);
    assert_eq!(budget.usage().retained, 0.);
    assert!(client.state().dirty.is_some());
    assert_eq!(client.state().base.revision, 0);
}
