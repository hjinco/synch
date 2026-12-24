//! Select the writer once from the authenticated handshake. A retained
//! whole-file root on a block session is data, never a reason to downgrade.
mod v2;
mod v3;
use super::{AuxiliaryHost, activity, blocks, isolated};
use crate::{
    SessionStore,
    operations::{Attachment, FileVersion, PullMode},
    pull::{Check, Options, Workspace},
    realtime::SyncProtocol,
    scheduler::{
        PushResult, StoreWatch,
        connection::{Isolated, Socket},
    },
};
pub use v2::{Downloads, LegacyHost, LegacyTransfers, Upload, UploadContent};

pub(super) enum Work {
    Pull(PullMode),
    Push {
        generation: u64,
        priority: Vec<String>,
    },
}

impl Work {
    fn kind(&self) -> activity::Kind {
        match self {
            Self::Pull(_) => activity::Kind::Pull,
            Self::Push { .. } => activity::Kind::Push,
        }
    }
}

/// Bind the writer to the handshake and the store that admitted this batch.
/// A server upgrade takes effect on the next session. Recovery of a rejected
/// publication must still use the original protocol and attachment.
pub struct TransferSession<S, T> {
    socket: S,
    pub(super) attachment: Attachment<T>,
    protocol: SyncProtocol,
}

impl<S: Socket, T: SessionStore<Error = S::Error>> TransferSession<S, T> {
    pub(super) fn bind(socket: S, attachment: Attachment<T>) -> Result<Self, S::Error> {
        let protocol = attachment
            .watch
            .call(T::changed, || socket.negotiated())?
            .protocol;
        Ok(Self {
            socket,
            attachment,
            protocol,
        })
    }

    fn protocol(&self) -> Result<SyncProtocol, S::Error> {
        self.attachment
            .watch
            .call(T::changed, || self.socket.require_protocol(self.protocol))?;
        Ok(self.protocol)
    }

    /// Only scheduled turns notify the host. Recovery and history reads
    /// still run under the same attachment and activity checks.
    pub(super) async fn scheduled<
        H: blocks::Session<Socket = S, Store = T, Error = S::Error> + ?Sized,
    >(
        &self,
        host: &H,
        work: Work,
    ) -> Result<PushResult, S::Error> {
        self.attachment.watch.call(T::changed, || {
            host.scheduled_transfer(&self.socket, work.kind())
        })?;
        self.execute(host, work).await
    }

    pub(super) async fn execute<
        H: blocks::Session<Socket = S, Store = T, Error = S::Error> + ?Sized,
    >(
        &self,
        host: &H,
        work: Work,
    ) -> Result<PushResult, S::Error> {
        host.runtime()
            .activity(host.progress(), work.kind(), async |id| {
                match self.protocol()? {
                    SyncProtocol::V2 => {
                        v2::execute(host, &self.socket, &self.attachment, id, work).await
                    }
                    SyncProtocol::V3 => {
                        v3::execute(host, &self.socket, &self.attachment, id, work).await
                    }
                }
            })
            .await
    }
}

/// Platform operations for a one-shot replica. The runtime owns admission,
/// mutation checks, cursor validation and the lifetime of the isolated socket.
#[allow(async_fn_in_trait)]
pub trait Replica<T>: Isolated {
    type Workspace: Workspace<Error = Self::Error>;

    /// A v2-only workspace must never decode a v3 listing.
    async fn pull_v3(
        &self,
        _attachment: &Attachment<T>,
        _rules: FileVersion,
        _socket: Self::Socket,
    ) -> Result<(), Self::Error> {
        Err(Self::Socket::protocol_error())
    }

    /// Keep platform resources and progress reporting alive until the pull finishes.
    async fn with_workspace(
        &self,
        attachment: &Attachment<T>,
        rules: FileVersion,
        socket: Self::Socket,
        work: impl AsyncFnOnce(
            &Self::Workspace,
            Options,
            Check<'_, Self::Error>,
        ) -> Result<(), Self::Error>,
    ) -> Result<(), Self::Error>;
}

impl<S: Socket, H: AuxiliaryHost<S> + blocks::Session + LegacyHost> Replica<H::Store>
    for isolated::Session<S, H>
{
    type Workspace = H::Workspace;
    async fn pull_v3(
        &self,
        attachment: &Attachment<H::Store>,
        version: FileVersion,
        socket: S,
    ) -> Result<(), S::Error> {
        v3::pull_replica(&self.host, attachment, version, socket).await
    }

    async fn with_workspace(
        &self,
        attachment: &Attachment<H::Store>,
        version: FileVersion,
        socket: S,
        work: impl AsyncFnOnce(&Self::Workspace, Options, Check<'_, S::Error>) -> Result<(), S::Error>,
    ) -> Result<(), S::Error> {
        v2::with_workspace(&self.host, attachment, version, socket, work).await
    }
}

pub(super) async fn replica<T: SessionStore, I: Replica<T, Error = T::Error>>(
    io: &I,
    attachment: &Attachment<T>,
    rules: FileVersion,
    socket: I::Socket,
    watch: &StoreWatch,
) -> Result<(), T::Error> {
    match socket.negotiated()?.protocol {
        SyncProtocol::V3 => Box::pin(io.pull_v3(attachment, rules, socket)).await,
        SyncProtocol::V2 => v2::replica(io, attachment, rules, socket, watch).await,
    }
}
