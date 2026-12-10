//! The scheduler chooses the connection, pull mode and generation. Hosts open
//! the platform I/O for the attachment captured by the runtime.
use super::{SyncRuntime, activity};
use crate::{
    SessionStore,
    mutation::Pending,
    operations::{FileHost, FileOperation, PullMode},
    pull,
    push::{adapter, progress::Progress},
    scheduler::{self, Control, PushResult, connection::Host},
    store::{self, Query},
};
use std::{borrow::Borrow, rc::Rc};

pub struct Upload<T, H> {
    pub activity: u64,
    pub limit: u64,
    pub store: T,
    pub policy: FileOperation<H>,
    pub vault: String,
}

#[allow(async_fn_in_trait)]
pub trait TransferHost: Host {
    type Store: SessionStore<Error = Self::Error>;
    type Files<'a>: FileHost<Error = Self::Error>
    where
        Self: 'a;
    type Workspace: pull::Workspace<Error = Self::Error>;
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
    fn pull_workspace(
        &self,
        store: Self::Store,
        policy: FileOperation<Self::Files<'_>>,
        socket: &Self::Socket,
        activity: u64,
    ) -> (impl Borrow<Self::Workspace>, pull::Options);
    fn upload_limits(&self, socket: &Self::Socket) -> (u64, Option<usize>);
    async fn upload_vault(&self) -> Result<String, Self::Error>;
    fn open_upload<'a>(
        &'a self,
        socket: &'a Self::Socket,
        upload: Upload<Self::Store, Self::Files<'a>>,
    ) -> Result<impl adapter::Host<Error = Self::Error> + 'a, Self::Error>;
    async fn quota_exceeded(&self) -> Result<(), Self::Error>;
    async fn is_deferred(&self, id: &str) -> Result<bool, Self::Error>;
    fn stale_revision(&self) -> Self::Error;

    async fn pull_session(&self, socket: &Self::Socket, mode: PullMode) -> Result<(), Self::Error> {
        let engine = self.runtime();
        engine
            .activity(self.progress(), activity::Kind::Pull, async |id| {
                engine
                    .pull::<_, Self::Workspace, _>(&self.files(), mode, |store, policy| {
                        self.pull_workspace(store, policy, socket, id)
                    })
                    .await
            })
            .await
    }
}

impl<H: TransferHost + Control<Error = <H as Host>::Error>> scheduler::Driver for H {
    type Session = H::Socket;
    async fn connect(&self) -> Result<Option<Self::Session>, Self::Error> {
        let engine = self.runtime();
        engine.links.ensure(&engine.core.scheduler, self).await?;
        Ok(engine.links.session())
    }
    async fn pull(&self, socket: &Self::Session) -> Result<(), Self::Error> {
        self.scheduled_transfer(socket, activity::Kind::Pull)?;
        self.pull_session(socket, PullMode::Scheduled).await
    }
    async fn recover(&self, socket: &Self::Session, ids: Vec<String>) -> Result<(), Self::Error> {
        self.pull_session(socket, PullMode::Recover(ids)).await
    }
    async fn push(
        &self,
        socket: &Self::Session,
        run: u64,
        priority: Vec<String>,
    ) -> Result<PushResult, Self::Error> {
        self.scheduled_transfer(socket, activity::Kind::Push)?;
        let engine = self.runtime();
        engine
            .activity(self.progress(), activity::Kind::Push, async |id| {
                let (limit, workers) = self.upload_limits(socket);
                engine
                    .push(
                        &self.files(),
                        adapter::Batch {
                            priority,
                            workers,
                            generation: Some(run),
                        },
                        || {
                            engine.report_progress(
                                self.progress(),
                                id,
                                Progress::default().snapshot(),
                            )
                        },
                        async || self.upload_vault().await,
                        |store, policy, vault| {
                            self.open_upload(
                                socket,
                                Upload {
                                    activity: id,
                                    limit,
                                    store,
                                    policy,
                                    vault,
                                },
                            )
                        },
                    )
                    .await
            })
            .await
    }
    async fn base(&self, id: &str) -> Result<Option<u64>, Self::Error> {
        let store = self.runtime().store().ok_or_else(H::Store::missing)?;
        let pending: Option<Pending> = store::query(store.tables(), Query::Dirty(id.into()))
            .await
            .map_err(Into::into)?;
        Ok(pending.map(|p| p.base_revision))
    }
    async fn deferred(&self, id: &str) -> Result<bool, Self::Error> {
        self.is_deferred(id).await
    }
    async fn quota(&self) -> Result<(), Self::Error> {
        self.quota_exceeded().await
    }
    fn stale(&self) -> Self::Error {
        self.stale_revision()
    }
}
