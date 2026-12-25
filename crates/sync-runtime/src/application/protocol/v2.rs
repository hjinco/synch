//! Whole-file adapter for negotiated legacy sessions. Revalidate the
//! socket after scans, before opening a workspace and on every HTTP retry.
mod download;
mod upload;
use super::{Replica, Work};
use crate::{
    SessionStore,
    application::{SyncRuntime, TransferHost},
    operations::{Attachment, FileOperation, FileVersion, PullMode, ScanHost, queue_scan},
    pull::{self, Options, PullService},
    push::adapter,
    realtime::SyncProtocol,
    scheduler::{
        PushResult, StoreWatch,
        connection::{Socket, check_session},
    },
};
pub use download::Downloads;
use std::borrow::Borrow;
pub use upload::UploadContent;

type Check<E> = Box<dyn Fn() -> Result<(), E>>;

pub struct Upload<T, H> {
    pub store: T,
    pub policy: FileOperation<H>,
    pub vault: String,
}

/// Platforms that negotiate v2 supply the whole-file workspace and upload I/O.
#[allow(async_fn_in_trait)]
pub trait LegacyHost: TransferHost {
    type Workspace: pull::Workspace<Error = Self::Error>;
    fn pull_workspace(
        &self,
        store: Self::Store,
        policy: FileOperation<Self::Files<'_>>,
        socket: &Self::Socket,
        activity: u64,
    ) -> (impl Borrow<Self::Workspace>, pull::Options);
    fn upload_workers(&self) -> Option<usize>;
    async fn upload_vault(&self) -> Result<String, Self::Error>;
    fn open_upload<'a>(
        &'a self,
        socket: &'a Self::Socket,
        upload: Upload<Self::Store, Self::Files<'a>>,
    ) -> Result<impl adapter::Host<Error = Self::Error> + 'a, Self::Error>;
}

/// V3-only hosts reject a protocol mismatch before opening any whole-file I/O.
#[allow(async_fn_in_trait)]
pub trait LegacyTransfers: TransferHost {
    async fn pull_legacy(
        &self,
        _socket: &Self::Socket,
        _attachment: Attachment<Self::Store>,
        _id: u64,
        _mode: PullMode,
    ) -> Result<(), Self::Error> {
        Err(Self::Socket::protocol_error())
    }
    async fn push_legacy(
        &self,
        _socket: &Self::Socket,
        _attachment: Attachment<Self::Store>,
        _id: u64,
        _protocol: SyncProtocol,
        _priority: Vec<String>,
        _run: u64,
    ) -> Result<PushResult, Self::Error> {
        Err(Self::Socket::protocol_error())
    }
}

impl<H: LegacyHost + ?Sized> LegacyTransfers for H {
    async fn pull_legacy(
        &self,
        socket: &Self::Socket,
        attachment: Attachment<Self::Store>,
        id: u64,
        mode: PullMode,
    ) -> Result<(), Self::Error> {
        self.runtime()
            .core
            .pull::<_, H::Workspace, _>(&self.files(), attachment, mode, |store, policy| {
                // A scan may have suspended after choosing this session.
                socket.require_protocol(SyncProtocol::V2)?;
                Ok(self.pull_workspace(store, policy, socket, id))
            })
            .await
    }
    async fn push_legacy(
        &self,
        socket: &Self::Socket,
        attachment: Attachment<Self::Store>,
        id: u64,
        protocol: SyncProtocol,
        priority: Vec<String>,
        run: u64,
    ) -> Result<PushResult, Self::Error> {
        if protocol != SyncProtocol::V2 {
            return Err(Self::Socket::protocol_error());
        }
        let engine = self.runtime();
        let workers = self.upload_workers();
        engine
            .push_v2(
                &self.files(),
                attachment,
                adapter::Batch {
                    report: &|snapshot| engine.report_progress(self.progress(), id, snapshot),
                    priority,
                    workers,
                    generation: Some(run),
                },
                async || {
                    // Scan and replay can suspend after selecting the batch.
                    socket.require_protocol(SyncProtocol::V2)?;
                    self.upload_vault().await
                },
                |store, policy, vault| {
                    socket.require_protocol(SyncProtocol::V2)?;
                    self.open_upload(
                        socket,
                        Upload {
                            store,
                            policy,
                            vault,
                        },
                    )
                },
            )
            .await
    }
}

pub(super) async fn execute<H: LegacyTransfers + ?Sized>(
    host: &H,
    socket: &H::Socket,
    attachment: &Attachment<H::Store>,
    id: u64,
    work: Work,
) -> Result<PushResult, H::Error> {
    match work {
        Work::Pull(mode) => {
            host.pull_legacy(socket, attachment.clone(), id, mode)
                .await?;
            Ok(PushResult::default())
        }
        Work::Push {
            generation,
            priority,
        } => {
            host.push_legacy(
                socket,
                attachment.clone(),
                id,
                SyncProtocol::V2,
                priority,
                generation,
            )
            .await
        }
    }
}

pub(super) async fn replica<T: SessionStore, I: Replica<T, Error = T::Error>>(
    io: &I,
    attachment: &Attachment<T>,
    rules: FileVersion,
    socket: I::Socket,
    watch: &StoreWatch,
) -> Result<(), T::Error> {
    io.with_workspace(
        attachment,
        rules,
        socket,
        async |workspace, mut options, check| {
            check_session::<I>(watch)?;
            options.read_only = true;
            PullService::guarded(attachment.state.clone(), workspace, options, check)
                .pull_once()
                .await?;
            check_session::<I>(watch)
        },
    )
    .await
}

impl<S: Socket, T: SessionStore<Error = S::Error>> SyncRuntime<S, T> {
    pub(crate) async fn push_v2<
        R: ScanHost<FileStore = T, Error = S::Error>,
        H: adapter::Host<Error = S::Error>,
    >(
        &self,
        host: &R,
        attachment: Attachment<T>,
        batch: adapter::Batch<'_, S::Error>,
        authorize: impl AsyncFnOnce() -> Result<String, S::Error>,
        open: impl FnOnce(T, FileOperation<R>, String) -> Result<H, S::Error>,
    ) -> Result<PushResult, S::Error> {
        let changed = || host.store_changed("push");
        let watch = &attachment.watch;
        self.core.ensure_transfer_scan(host, watch, "push").await?;
        watch
            .during(changed, async || host.replay_files(&attachment).await)
            .await?;
        let policy = attachment.file_operation(host, "push")?;
        if !self.core.scanned() {
            return Err(host.changed());
        }
        (batch.report)(crate::push::progress::Progress::default().snapshot())?;
        let (vault, cursor) = policy
            .prepare_push(authorize, async || attachment.store.cursor().await)
            .await?;
        let io = watch.call(changed, || {
            open(attachment.store.clone(), policy.clone(), vault.clone())
        })?;
        self.legacy_uploads
            .drain(
                io,
                cursor,
                batch,
                adapter::Session {
                    state: attachment.state,
                    store: attachment.store,
                    vault,
                },
                policy,
                async || queue_scan(host.clone())?.await.map(drop),
            )
            .await
    }
}

pub(super) async fn with_workspace<H: LegacyHost>(
    host: &H,
    attachment: &Attachment<H::Store>,
    version: FileVersion,
    socket: H::Socket,
    work: impl AsyncFnOnce(&H::Workspace, Options, pull::Check<'_, H::Error>) -> Result<(), H::Error>,
) -> Result<(), H::Error> {
    use crate::application::activity;

    host.runtime()
        .activity(host.progress(), activity::Kind::Pull, async |activity| {
            let policy = attachment.files_at(&host.files(), version, "pull")?;
            socket.require_protocol(SyncProtocol::V2)?;
            let (io, options) =
                host.pull_workspace(attachment.store.clone(), policy.clone(), &socket, activity);
            work(io.borrow(), options, &|phase| policy.check(phase)).await
        })
        .await
}
