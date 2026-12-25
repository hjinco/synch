//! The scheduler chooses a session, work and generation. The protocol
//! router owns the negotiated adapter for the lifetime of that session.
use super::{
    SyncRuntime, activity, blocks,
    protocol::{TransferSession, Work},
};
use crate::{
    SessionStore,
    operations::{PullMode, ScanHost},
    scheduler::{self, Control, PushResult, connection::Host},
};
use std::rc::Rc;
use sync_vault_store as store;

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
        let session = TransferSession::bind(socket.clone(), self.runtime().attachment()?)?;
        session.execute(self, Work::Pull(mode)).await.map(drop)
    }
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
        TransferSession::bind(socket, engine.attachment()?).map(Some)
    }
    async fn pull(&self, session: &Self::Session) -> Result<(), Self::Error> {
        session
            .scheduled(self, Work::Pull(PullMode::Scheduled))
            .await
            .map(drop)
    }
    async fn recover(&self, session: &Self::Session, ids: Vec<String>) -> Result<(), Self::Error> {
        session
            .execute(self, Work::Pull(PullMode::Recover(ids)))
            .await
            .map(drop)
    }
    async fn push(
        &self,
        session: &Self::Session,
        run: u64,
        priority: Vec<String>,
    ) -> Result<PushResult, Self::Error> {
        session
            .scheduled(
                self,
                Work::Push {
                    generation: run,
                    priority,
                },
            )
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
