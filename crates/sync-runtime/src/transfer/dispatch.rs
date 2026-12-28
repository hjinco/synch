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
use crate::execution::effects;
use crate::{
    SessionStore,
    driver::{PushResult, connection::Socket},
    session::Attachment,
};
use sync_protocol::realtime::SyncProtocol;
use sync_trace::evidence::{
    Subject,
    pull::{Action, Effect, Version},
};

fn traced<T: Clone>(
    attachment: &Attachment<T>,
    scope: sync_trace::Scope,
    protocol: SyncProtocol,
    action: Action,
) -> Attachment<T> {
    let version = match protocol {
        SyncProtocol::V2 => Version::Whole,
        SyncProtocol::V3 => Version::Blocks,
    };
    let cause = effects::note(
        &scope,
        Subject::default(),
        Effect::Begin { version, action },
    );
    attachment.with_trace(scope.because(cause))
}

// Dropping a suspended transfer is distinct from a failed transfer or a
// truncated archive. The captured scope also rejects late completions.
struct Transfer<'a>(&'a sync_trace::Scope, Option<bool>);
impl Transfer<'_> {
    fn finish<T, E>(mut self, result: Result<T, E>) -> Result<T, E> {
        self.1 = Some(result.is_ok());
        result
    }
}
impl Drop for Transfer<'_> {
    fn drop(&mut self) {
        effects::note(
            self.0,
            Subject::default(),
            match self.1 {
                Some(completed) => Effect::End { completed },
                None => Effect::Cancelled,
            },
        );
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
                let protocol = self.protocol()?;
                let bound;
                let attachment = if host.runtime().recording() {
                    let scope = host.runtime().trace_observer().scope();
                    let action = match &work {
                        Work::Pull(PullMode::Scheduled) => Action::Pull,
                        Work::Pull(PullMode::Recover(_)) => Action::Recovery,
                        Work::Pull(PullMode::History) => Action::History,
                        Work::Push { .. } => Action::Push,
                    };
                    bound = traced(&self.attachment, scope, protocol, action);
                    &bound
                } else {
                    &self.attachment
                };
                let transfer = Transfer(attachment.state.trace(), None);
                let result = match protocol {
                    SyncProtocol::V2 => v2::execute(host, &self.socket, attachment, id, work).await,
                    SyncProtocol::V3 => v3::execute(host, &self.socket, attachment, id, work).await,
                };
                transfer.finish(result)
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
