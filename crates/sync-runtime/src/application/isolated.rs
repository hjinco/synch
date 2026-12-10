//! History and read-only pulls use distinct cancellation lifetimes. Both
//! acquire credentials and open sockets through the same platform boundary.
use super::{Replica, SessionHost, TransferHost, activity};
use crate::{
    SessionStore,
    operations::FileOperation,
    pull::{Check, Options},
    scheduler::connection::*,
};
use std::{borrow::Borrow, rc::Rc};

#[allow(async_fn_in_trait)]
pub trait AuxiliaryHost<S: Socket>: SessionHost<S> + TransferHost<Socket = S> + Clone {
    type Token;
    async fn token(&self) -> Result<Self::Token, S::Error>;
    async fn open_isolated(
        &self,
        token: Self::Token,
        cursor: u64,
        signal: <Self::Abort as Abort>::Signal,
        events: Rc<Events<S>>,
    ) -> Result<S, S::Error>;

    fn pull_only(
        &self,
    ) -> Result<impl Future<Output = Result<(), S::Error>> + use<Self, S>, S::Error> {
        self.runtime().pull_only(Session {
            host: self.clone(),
            lifetime: self.lifetimes().replica(),
        })
    }
    async fn with_history<T>(
        &self,
        work: impl AsyncFnOnce(S) -> Result<T, S::Error>,
    ) -> Result<T, S::Error> {
        self.runtime()
            .with_history(
                self,
                |lifetime| Session {
                    host: self.clone(),
                    lifetime,
                },
                work,
            )
            .await
    }
}

struct Session<S: Socket, H: AuxiliaryHost<S>> {
    host: H,
    lifetime: Rc<Lifetime<S, H::Abort>>,
}
impl<S: Socket, H: AuxiliaryHost<S>> Isolated for Session<S, H> {
    type Error = S::Error;
    type Socket = S;
    type Token = H::Token;
    fn sessions(&self) -> &IsolatedSessions<S> {
        self.lifetime.sessions()
    }
    fn invalid(message: &'static str) -> S::Error {
        H::invalid(message)
    }
    fn mismatch(&self, message: &str) -> S::Error {
        self.host.mismatch(message)
    }
    async fn token(&self) -> Result<H::Token, S::Error> {
        self.host.token().await
    }
    async fn cursor(&self) -> Result<u64, S::Error> {
        self.host
            .runtime()
            .store()
            .ok_or_else(H::Store::missing)?
            .cursor()
            .await
    }
    async fn open(
        &self,
        token: H::Token,
        cursor: u64,
        events: Rc<Events<S>>,
    ) -> Result<S, S::Error> {
        self.host
            .open_isolated(token, cursor, self.lifetime.signal(), events)
            .await
    }
}
impl<S: Socket, H: AuxiliaryHost<S>> Replica<H::Store> for Session<S, H> {
    type Workspace = H::Workspace;
    async fn with_workspace(
        &self,
        store: H::Store,
        socket: S,
        work: impl AsyncFnOnce(&Self::Workspace, Options, Check<'_, S::Error>) -> Result<(), S::Error>,
    ) -> Result<(), S::Error> {
        let host = &self.host;
        host.runtime()
            .activity(host.progress(), activity::Kind::Pull, async |activity| {
                let policy = FileOperation::new(&host.files(), store.deferred());
                let (io, options) = host.pull_workspace(store, policy.clone(), &socket, activity);
                work(io.borrow(), options, &|phase| policy.check(phase)).await
            })
            .await
    }
}
