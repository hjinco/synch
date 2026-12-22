//! The scheduler chooses the connection, pull mode and generation. Hosts open
//! the platform I/O for the attachment captured by the runtime.
use super::{
    SyncRuntime, activity,
    blocks::{
        self,
        session::{Drain, drain},
    },
};
use crate::realtime::SyncProtocol;
use crate::{
    SessionStore,
    operations::{Attachment, FileOperation, PullMode, ScanHost},
    pull,
    push::adapter,
    scheduler::{
        self, Control, PushResult,
        connection::{Host, Socket},
    },
};
use std::{borrow::Borrow, rc::Rc};
use sync_vault_store as store;

pub struct Upload<T, H> {
    pub store: T,
    pub policy: FileOperation<H>,
    pub vault: String,
}

#[allow(async_fn_in_trait)]
pub trait TransferHost: Host {
    type Store: SessionStore<Error = Self::Error>;
    type Files<'a>: ScanHost<Error = Self::Error, FileStore = Self::Store>
    where
        Self: 'a;
    fn runtime(&self) -> &Rc<SyncRuntime<Self::Socket, Self::Store>>;
    fn files(&self) -> Self::Files<'_>;
    fn progress(&self) -> &impl activity::Host<Self::Store, Error = Self::Error>;
    fn scheduled_transfer(
        &self,
        _socket: &Self::Socket,
        _kind: activity::Kind,
    ) -> Result<(), Self::Error> {
        Ok(())
    }
    async fn quota_exceeded(&self) -> Result<(), Self::Error>;
    fn stale_revision(&self) -> Self::Error;

    async fn pull_session(&self, socket: &Self::Socket, mode: PullMode) -> Result<(), Self::Error>
    where
        Self: blocks::Session,
    {
        pull_attached(self, socket, self.runtime().attachment()?, mode).await
    }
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
            .pull::<_, H::Workspace, _>(&self.files(), attachment, mode, |store, policy| {
                self.pull_workspace(store, policy, socket, id)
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
        let engine = self.runtime();
        let workers = self.upload_workers();
        engine
            .push(
                &self.files(),
                attachment,
                adapter::Batch {
                    protocol,
                    report: &|snapshot| engine.report_progress(self.progress(), id, snapshot),
                    priority,
                    workers,
                    generation: Some(run),
                },
                async || {
                    // Scan and replay can suspend after selecting the batch.
                    socket.negotiated()?;
                    self.upload_vault().await
                },
                |store, policy, vault| {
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

async fn pull_attached<H: blocks::Session + ?Sized>(
    host: &H,
    socket: &H::Socket,
    attachment: Attachment<H::Store>,
    mode: PullMode,
) -> Result<(), H::Error> {
    let engine = host.runtime();
    engine
        .activity(host.progress(), activity::Kind::Pull, async |id| {
            if socket.negotiated()?.protocol == SyncProtocol::V3 {
                return Box::pin(drain(host, socket, &attachment, id, Drain::Pull(mode)))
                    .await
                    .map(drop);
            }
            host.pull_legacy(socket, attachment, id, mode).await
        })
        .await
}

/// The socket and local attachment that admitted a scheduled batch.
/// Stale-revision checks and recovery use the same store as the submitted push.
pub struct TransferSession<S, T> {
    socket: S,
    attachment: Attachment<T>,
}

impl<H: blocks::Session + Control<Error = <H as Host>::Error>> scheduler::Driver for H {
    type Session = TransferSession<H::Socket, H::Store>;
    fn observe_realtime_errors(&self) -> impl Fn(&<H as Host>::Error) -> bool {
        self.runtime().links.observe_errors()
    }
    async fn connect(&self) -> Result<Option<Self::Session>, Self::Error> {
        let engine = self.runtime();
        let watch = engine.core.scheduler.watch_store();
        engine.links.ensure(&engine.core.scheduler, self).await?;
        let Some(socket) = engine.links.session() else {
            return Ok(None);
        };
        watch.check(H::Store::changed)?;
        Ok(Some(TransferSession {
            socket,
            attachment: engine.attachment()?,
        }))
    }
    async fn pull(&self, session: &Self::Session) -> Result<(), Self::Error> {
        session.attachment.watch.call(H::Store::changed, || {
            self.scheduled_transfer(&session.socket, activity::Kind::Pull)
        })?;
        pull_attached(
            self,
            &session.socket,
            session.attachment.clone(),
            PullMode::Scheduled,
        )
        .await
    }
    async fn recover(&self, session: &Self::Session, ids: Vec<String>) -> Result<(), Self::Error> {
        pull_attached(
            self,
            &session.socket,
            session.attachment.clone(),
            PullMode::Recover(ids),
        )
        .await
    }
    async fn push(
        &self,
        session: &Self::Session,
        run: u64,
        priority: Vec<String>,
    ) -> Result<PushResult, Self::Error> {
        let socket = &session.socket;
        session.attachment.watch.call(H::Store::changed, || {
            self.scheduled_transfer(socket, activity::Kind::Push)
        })?;
        let engine = self.runtime();
        engine
            .activity(self.progress(), activity::Kind::Push, async |id| {
                let protocol = socket.negotiated()?.protocol;
                if protocol == SyncProtocol::V3 {
                    return Box::pin(drain(
                        self,
                        socket,
                        &session.attachment,
                        id,
                        Drain::Push {
                            generation: run,
                            priority,
                        },
                    ))
                    .await;
                }
                self.push_legacy(
                    socket,
                    session.attachment.clone(),
                    id,
                    protocol,
                    priority,
                    run,
                )
                .await
            })
            .await
    }
    async fn base(&self, session: &Self::Session, id: &str) -> Result<Option<u64>, Self::Error> {
        let bound = &session.attachment;
        bound
            .watch
            .during(H::Store::changed, async || {
                pending_base(&bound.store, id).await
            })
            .await
    }
    async fn deferred(&self, session: &Self::Session, id: &str) -> Result<bool, Self::Error> {
        let bound = &session.attachment;
        bound
            .watch
            .during(H::Store::changed, async || {
                deferred(&bound.store, id, <H as Host>::invalid).await
            })
            .await
    }
    async fn quota(&self) -> Result<(), Self::Error> {
        self.quota_exceeded().await
    }
    fn stale(&self) -> Self::Error {
        self.stale_revision()
    }
}

pub(super) async fn pending_base<S: SessionStore>(
    store: &S,
    id: &str,
) -> Result<Option<u64>, S::Error> {
    let record = store::by_id(store.tables(), id).await.map_err(Into::into)?;
    Ok(record
        .and_then(|row| row.pending())
        .map(|pending| pending.base_revision))
}

pub(super) async fn deferred<S: SessionStore>(
    store: &S,
    id: &str,
    invalid: impl FnOnce(&'static str) -> S::Error,
) -> Result<bool, S::Error> {
    let flags = store.marked(&[id.into()]).await?;
    match flags.as_slice() {
        [marked] => Ok(*marked),
        _ => Err(invalid(
            "Deferred file lookup returned the wrong number of entries",
        )),
    }
}
