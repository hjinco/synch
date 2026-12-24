//! History and read-only pulls use distinct cancellation lifetimes. Both
//! acquire credentials and open sockets through the same platform boundary.
use super::{
    LegacyHost, Replica, SessionHost, TransferHost, activity,
    blocks::{
        self,
        session::{Drain, drain},
    },
};
use crate::{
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

    // History can run on V3-only hosts. The replica entry point also
    // supports negotiated V2 pulls, which require a whole-file workspace.
    fn pull_only(
        &self,
    ) -> Result<impl Future<Output = Result<(), S::Error>> + use<Self, S>, S::Error>
    where
        Self: blocks::Session + LegacyHost,
    {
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
impl<S: Socket, H: AuxiliaryHost<S> + blocks::Session + LegacyHost> Replica<H::Store>
    for Session<S, H>
{
    type Workspace = H::Workspace;
    async fn pull_v3(
        &self,
        attachment: &crate::operations::Attachment<H::Store>,
        version: crate::operations::FileVersion,
        socket: S,
    ) -> Result<(), S::Error> {
        let host = &self.host;
        host.runtime()
            .activity(host.progress(), activity::Kind::Pull, async |activity| {
                drain(host, &socket, attachment, activity, Drain::Replica(version))
                    .await
                    .map(drop)
            })
            .await
    }

    async fn with_workspace(
        &self,
        attachment: &crate::operations::Attachment<H::Store>,
        version: crate::operations::FileVersion,
        socket: S,
        work: impl AsyncFnOnce(&Self::Workspace, Options, Check<'_, S::Error>) -> Result<(), S::Error>,
    ) -> Result<(), S::Error> {
        let host = &self.host;
        host.runtime()
            .activity(host.progress(), activity::Kind::Pull, async |activity| {
                let policy = attachment.files_at(&host.files(), version, "pull")?;
                socket.require_protocol(crate::realtime::SyncProtocol::V2)?;
                let (io, options) = host.pull_workspace(
                    attachment.store.clone(),
                    policy.clone(),
                    &socket,
                    activity,
                );
                work(io.borrow(), options, &|phase| policy.check(phase)).await
            })
            .await
    }
}
