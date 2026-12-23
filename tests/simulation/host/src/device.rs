use crate::session::Socket;
use crate::{
    Config, Error, Metrics, Result, clock::Clock, remote::Remote, store::Store, vault::Vault,
};
use std::{
    cell::{Cell, RefCell},
    collections::BTreeMap,
    future::poll_fn,
    ops::Deref,
    rc::Rc,
    task::Poll,
};
use sync_content::{
    Operation,
    crypto::Cipher,
    v3::{FileDigest, Id, Page, Revision, plan::MemoryIndex},
};
use sync_platform::native_crypto::MappedCrypto;
use sync_runtime::{
    application::blocks::{self, Host, manifest},
    memory::{ByteBudget, ContentReservation, Hold, ResourceLimits, ResourceProfile, StageQueue},
    push::commit::{BatchReply, ServerRejection},
    realtime::{BlockBatch, Capabilities, Deployment, NegotiatedSession, SyncProtocol, V3Mutation},
    rules,
};
use sync_runtime::{operations::FileOperation, scheduler::connection::Socket as _};
use sync_vault_io::Writer;
use zeroize::Zeroizing;

pub fn vault_id() -> Id {
    identifier(1)
}

fn identifier(n: u64) -> Id {
    format!("00000000-0000-4000-8000-{n:012x}").parse().unwrap()
}

// Only the clone serving a block drain owns this snapshot. The underlying
// peer and its runtime never retain a reference back to themselves.
struct BlockSession {
    policy: FileOperation<Device>,
    socket: Socket,
}

#[derive(Clone)]
pub struct Device {
    transfer: Option<Rc<BlockSession>>,
    inner: Rc<Peer>,
    // Concurrent attempts on the same peer can be admitted for different sizes.
    grant: Option<ContentReservation<Vec<u8>, Error>>,
    verification_limit: u64,
    pub(crate) directional: bool,
    pub(crate) lookup: bool,
    #[cfg(test)]
    pub(crate) deferred: Option<String>,
}

pub struct Peer {
    #[cfg(feature = "correctness")]
    pub(crate) peer: u64,
    pub(crate) session: crate::session::Session,
    pub store: Store,
    pub vault: Rc<Vault>,
    pub remote: Rc<RefCell<Remote>>,
    pub clock: Clock,
    pub budget: ByteBudget<Vec<u8>, Error>,
    pub cipher: Cipher<MappedCrypto<Error>>,
    pub config: Config,
    next: Rc<Cell<u64>>,
    cache: blocks::Cache<Vec<u8>, Error>,
    pub(crate) stages: Option<StageQueue<Vec<u8>, Error>>,
}

impl Deref for Device {
    type Target = Peer;
    fn deref(&self) -> &Peer {
        &self.inner
    }
}

impl Device {
    pub fn new(
        config: &Config,
        remote: Rc<RefCell<Remote>>,
        key: &[u8],
        first: u64,
    ) -> Result<Self> {
        let clock = Clock::new(&config.environment);
        Self::on_clock(config, remote, key, first, clock)
    }

    pub(crate) fn on_clock(
        config: &Config,
        remote: Rc<RefCell<Remote>>,
        key: &[u8],
        first: u64,
        clock: Clock,
    ) -> Result<Self> {
        let store = Store::new(identifier(first).to_string());
        let vault = Rc::new(Vault::new(clock.clone(), store.metrics().clone()));
        Self::open(
            config,
            remote,
            key,
            Rc::new(Cell::new(first)),
            clock,
            store,
            vault,
        )
    }

    pub fn restart(&self, key: &[u8]) -> Result<Self> {
        self.restart_with_config(key, &self.config)
    }

    pub(crate) fn restart_with_config(&self, key: &[u8], config: &Config) -> Result<Self> {
        let next = Self::open(
            config,
            self.remote.clone(),
            key,
            self.next.clone(),
            self.clock.clone(),
            self.store.clone(),
            self.vault.clone(),
        )?;
        #[cfg(feature = "correctness")]
        next.session
            .prefer_remote
            .set(self.session.prefer_remote.get());
        Ok(next)
    }

    fn open(
        config: &Config,
        remote: Rc<RefCell<Remote>>,
        key: &[u8],
        next: Rc<Cell<u64>>,
        clock: Clock,
        store: Store,
        vault: Rc<Vault>,
    ) -> Result<Self> {
        let limits = ResourceLimits {
            http_requests: config.concurrency,
            bytes: config.memory_mib * 1024 * 1024,
            disk_reads: config.readers,
            ..Default::default()
        };
        let budget = ByteBudget::for_sync(ResourceProfile::ObsidianDesktop, limits, |s| s.into())?;
        let cache = Rc::new(budget.create_cache(sync_runtime::memory::RETRY_CACHE_BYTES)?);
        let inner = Rc::new(Peer {
            #[cfg(feature = "correctness")]
            peer: next.get() >> 32,
            stages: budget.stages(),
            budget,
            cache,
            clock,
            store,
            vault,
            remote,
            next,
            config: config.clone(),
            session: crate::session::Session::new(config.file_rules.clone()),
            cipher: Cipher::new(
                MappedCrypto(|e| e.to_string().into()),
                Zeroizing::new(key.to_vec()),
            ),
        });
        let device = Self {
            inner,
            transfer: None,
            grant: None,
            verification_limit: 0,
            directional: false,
            lookup: true,
            #[cfg(test)]
            deferred: None,
        };
        device.attach()?;
        Ok(device)
    }

    pub(crate) fn on_socket(&self, socket: Socket, policy: FileOperation<Device>) -> Self {
        Self {
            transfer: Some(Rc::new(BlockSession { socket, policy })),
            ..self.clone()
        }
    }

    fn block_session(&self) -> Result<&BlockSession> {
        self.transfer
            .as_deref()
            .ok_or_else(|| "Missing block session".into())
    }

    pub(crate) fn negotiated(&self) -> NegotiatedSession {
        let batch = (self.config.batch_size > 1).then_some(BlockBatch {
            max_items: self.config.batch_size,
            max_item_cipher_bytes: BlockBatch::MAX_ITEM_CIPHER_BYTES,
        });
        NegotiatedSession {
            protocol: SyncProtocol::V3,
            capabilities: Capabilities {
                deployment: Deployment::SelfHosted,
                api_version: None,
                presence: false,
                block_put_batch: batch,
                block_get_batch: batch,
            },
        }
    }

    fn verification_hold(&self, limit: u64) -> Result<Hold> {
        self.grant
            .as_ref()
            .ok_or("Missing verification grant")?
            .hold(limit)
    }

    async fn read_bounded(&self, path: &str, limit: u64, exact: bool) -> Result<Rc<Vec<u8>>> {
        let stat = self.vault.file(path)?.stat();
        let size = stat.size as u64;
        if size > limit || (exact && size != limit) {
            return Err(Error::DeferredSnapshot);
        }
        self.vault
            .read_listed(path, stat)
            .await
            .ok_or(Error::SnapshotChanged)
    }

    pub fn next_id(&self) -> Id {
        self.next.update(|n| n + 1);
        identifier(self.next.get())
    }
    pub fn stats(&self) -> &Metrics {
        self.store.metrics()
    }
}

impl Host for Device {
    type Error = Error;
    type Bytes = Vec<u8>;
    type Crypto = MappedCrypto<Error>;
    type Http = Self;
    type Writer = Vault;
    fn invalid(message: &str) -> Error {
        message.into()
    }
    fn invalidated(change: blocks::TransferChange) -> Error {
        Error::Invalidated(change)
    }
    fn server_code(error: &Error) -> Option<String> {
        error.code().map(str::to_owned)
    }
    fn transfer_missing(error: &Error) -> bool {
        error.code() == Some("upload_not_found")
    }
    fn transfer_closed(error: &Error) -> bool {
        matches!(error.code(), Some("upload_closed" | "upload_expired"))
    }
    fn rejected(&self, error: ServerRejection) -> Error {
        Error::Rejected(error.code)
    }
    fn batch_error(code: String) -> Error {
        Error::Http(code)
    }
    fn uuid(&self) -> Result<Id> {
        Ok(self.next_id())
    }
    fn now(&self) -> f64 {
        self.clock.now() + 1.
    }
    fn http(&self) -> &Self {
        self
    }
    fn writer(&self) -> &Vault {
        &self.vault
    }
    fn budget(&self) -> &ByteBudget<Vec<u8>, Error> {
        &self.budget
    }
    fn for_grant(&self, grant: &ContentReservation<Vec<u8>, Error>) -> Self {
        Self {
            grant: Some(grant.clone()),
            ..self.clone()
        }
    }
    fn stages(&self) -> Option<&StageQueue<Vec<u8>, Error>> {
        self.stages.as_ref()
    }
    fn cipher(&self) -> &Cipher<MappedCrypto<Error>> {
        &self.cipher
    }
    fn cache(&self) -> Result<blocks::Cache<Vec<u8>, Error>> {
        Ok(self.cache.clone())
    }
    fn session(&self, path: &str, upload: bool) -> Result<NegotiatedSession> {
        let transfer = self.block_session()?;
        transfer.policy.check_block(path, upload)?;
        transfer.socket.negotiated()
    }
    fn cancellation_session(&self) -> Result<NegotiatedSession> {
        let transfer = self.block_session()?;
        transfer.policy.check("push")?;
        transfer.socket.negotiated()
    }
    fn config_path(&self, path: &str) -> Result<rules::ConfigPath> {
        self.block_session()?.policy.config_path(path)
    }
    #[cfg(feature = "correctness")]
    fn conflict_policy(&self) -> Result<sync_runtime::conflict::Policy> {
        use sync_runtime::conflict::Policy;
        Ok(if self.session.prefer_remote.get() {
            Policy::PreferRemote
        } else {
            Policy::ConflictCopy
        })
    }
    async fn list(&self, request: &sync_runtime::pull::Request) -> Result<blocks::Page> {
        self.list_page(request).await
    }
    #[cfg(feature = "correctness")]
    async fn versions(
        &self,
        request: &serde_json::Value,
    ) -> Result<Option<sync_runtime::history::Page>> {
        self.clock
            .boundary(crate::harness::Fault::NetworkError)
            .await?;
        self.remote
            .borrow()
            .engine
            .as_ref()
            .ok_or("missing simulation server")?
            .versions(self.peer, request)
    }
    async fn commit_batch(&self, items: &[V3Mutation<'_>]) -> Result<BatchReply> {
        self.commit_items(items).await
    }
    fn file_completed(&self, _: bool, path: &str, _: Operation, _: u64) {
        let mut stats = self.stats().borrow_mut();
        if !stats.track_creates {
            stats.complete(path, self.clock.elapsed());
        }
    }
    async fn batch_turn(&self) -> Result<()> {
        let mut yielded = false;
        poll_fn(|cx| {
            if yielded {
                Poll::Ready(())
            } else {
                yielded = true;
                cx.waker().wake_by_ref();
                Poll::Pending
            }
        })
        .await;
        self.budget.check()
    }
    async fn exclusion(&self, path: &str) -> Result<rules::Exclusion> {
        let decision = self.block_session()?.policy.excluded(path).await?;
        if !decision.excluded() && self.vault.protected(path)? {
            return Ok(rules::Exclusion::Storage(true));
        }
        Ok(decision)
    }
    fn reader(&self) -> Option<manifest::Reader> {
        Some(manifest::Reader::Snapshot {
            limit: u32::MAX.into(),
        })
    }
    fn writes(&self, _: &str) -> manifest::Writes {
        manifest::Writes {
            create: true,
            replace_text: true,
            replace_binary: false,
            manifest: Some(manifest::Sink::Buffered),
            rename: true,
            remove: true,
        }
    }
    async fn has_displacement_capture(&self, mutation: sync_content::v3::Id) -> Result<bool> {
        Ok(self.vault.has_displacement_capture(mutation))
    }
    async fn move_checked(
        &self,
        from: &str,
        to: Option<&str>,
        hash: &str,
        revision: Revision,
    ) -> Result<bool> {
        self.budget.check()?;
        let _hold = self.verification_hold(self.verification_limit)?;
        self.vault
            .move_verified(from, to, hash, revision, self.verification_limit, || {
                self.budget.check()
            })
            .await
    }
    fn limit_verification(&mut self, bytes: u64) {
        self.verification_limit = bytes;
    }
    async fn verification_size(&self, path: &str) -> Result<Option<u64>> {
        Ok(self.vault.stat(path).await.map(|s| s.size as u64))
    }
    async fn fits_verification(&self, path: &str) -> Result<bool> {
        Ok(self
            .verification_size(path)
            .await?
            .is_some_and(|n| n <= self.verification_limit))
    }
    fn deferred_snapshot(&self, error: &Error) -> bool {
        matches!(error, Error::DeferredSnapshot)
    }
    async fn snapshot(&self, path: &str, limit: u64, _hold: Hold) -> Result<Vec<u8>> {
        let bytes = self.read_bounded(path, limit, true).await?;
        Ok(bytes.as_ref().clone())
    }
    async fn source(&self, path: &str) -> Result<Vec<u8>> {
        let limit = self.verification_limit;
        let _hold = self.verification_hold(limit)?;
        let bytes = self.read_bounded(path, limit, false).await?;
        Ok(bytes.as_ref().clone())
    }
    async fn local_digest(&self, path: &str) -> Result<(String, u64)> {
        self.upload_digest(path, self.verification_limit).await
    }
    async fn upload_digest(&self, path: &str, limit: u64) -> Result<(String, u64)> {
        let _hold = self.verification_hold(limit)?;
        let bytes = self.read_bounded(path, limit, false).await?;
        Ok((crate::digest(&bytes), bytes.len() as u64))
    }
    async fn begin_download(
        &self,
        grant: &ContentReservation<Vec<u8>, Error>,
        _: &str,
        file: FileDigest,
        _: bool,
    ) -> Result<impl manifest::Stage<Self>> {
        manifest::BufferedDownload::new::<Self>(grant, file)
    }
    async fn upload_source(
        &self,
        grant: &ContentReservation<Vec<u8>, Error>,
        path: &str,
        expected: FileDigest,
    ) -> Result<impl manifest::Source<Error = Error, Bytes = Vec<u8>>> {
        manifest::Buffered::open(self.clone(), grant, path, expected).await
    }
    fn cleanup(&self, task: impl Future<Output = ()> + 'static) {
        self.clock.defer(task)
    }
}

#[derive(Default)]
pub struct Scratch(RefCell<BTreeMap<Id, Page>>);
impl manifest::SnapshotHost for Device {
    type Scratch = Scratch;
    async fn open_scratch(&self) -> Result<Option<Scratch>> {
        Ok(Some(Scratch::default()))
    }
}
impl manifest::Scratch for Scratch {
    type Error = Error;
    type Index = MemoryIndex;
    fn index(&self) -> MemoryIndex {
        MemoryIndex::default()
    }
    fn full(_: &Error) -> bool {
        false
    }
    async fn remember(&self, id: Id, page: Page) -> Result<()> {
        self.0.borrow_mut().insert(id, page);
        Ok(())
    }
    async fn load(&self, id: Id) -> Result<Page> {
        self.0
            .borrow()
            .get(&id)
            .cloned()
            .ok_or("Missing manifest page".into())
    }
    async fn close(self) -> Result<()> {
        Ok(())
    }
}
