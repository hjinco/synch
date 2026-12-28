//! Select the read-only protocol only after the isolated handshake succeeds.
use crate::{
    SessionStore,
    driver::{
        StoreWatch,
        connection::{Isolated, Socket, check_session},
    },
    session::{Attachment, FileVersion},
    transfer::{
        AuxiliaryHost, isolated,
        v2::{
            self, LegacyHost,
            pull::{Check, Options, PullService, Workspace},
        },
        v3,
    },
};
use sync_protocol::realtime::SyncProtocol;

/// Platform operations for a one-shot replica. The runtime owns admission,
/// mutation checks, cursor validation and the lifetime of the isolated socket.
#[allow(async_fn_in_trait)]
pub(crate) trait Replica<T>: Isolated {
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

impl<S: Socket, H: AuxiliaryHost<S> + v3::Session + LegacyHost> Replica<H::Store>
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

pub(in crate::transfer) async fn pull<T: SessionStore, I: Replica<T, Error = T::Error>>(
    io: &I,
    attachment: &Attachment<T>,
    rules: FileVersion,
    socket: I::Socket,
    watch: &StoreWatch,
) -> Result<(), T::Error> {
    let protocol = socket.negotiated()?.protocol;
    let scope = attachment.state.trace();
    let bound;
    let attachment = if scope.enabled() {
        bound = super::traced(attachment, scope.clone(), protocol, super::Action::Replica);
        &bound
    } else {
        attachment
    };
    let transfer = super::Transfer(attachment.state.trace(), None);
    transfer.finish(match protocol {
        SyncProtocol::V3 => Box::pin(io.pull_v3(attachment, rules, socket)).await,
        SyncProtocol::V2 => pull_whole(io, attachment, rules, socket, watch).await,
    })
}

async fn pull_whole<T: SessionStore, I: Replica<T, Error = T::Error>>(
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
