//! Select the writer once from the authenticated handshake. A retained
//! whole-file root on a block session is data, never a reason to downgrade.
mod replica;
pub(crate) use replica::Replica;
pub(super) use replica::pull as pull_replica;

use super::{
    PullMode, Work,
    v2::{self, LegacyTransfers},
    v3,
};
use crate::{
    SessionStore,
    driver::{PushResult, connection::Socket},
    session::Attachment,
};
use sync_protocol::realtime::SyncProtocol;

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
        H: v3::Session<Socket = S, Store = T, Error = S::Error> + LegacyTransfers + ?Sized,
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
        H: v3::Session<Socket = S, Store = T, Error = S::Error> + LegacyTransfers + ?Sized,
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

/// History reads may run on an isolated socket and must not schedule a live turn.
pub async fn pull_session<H: v3::Session + LegacyTransfers + ?Sized>(
    host: &H,
    socket: &H::Socket,
    mode: PullMode,
) -> Result<(), H::Error> {
    let session = TransferSession::bind(socket.clone(), host.runtime().attachment()?)?;
    session.execute(host, Work::Pull(mode)).await.map(drop)
}
