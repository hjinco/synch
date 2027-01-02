//! Keep an authenticated socket paired with the file policy that admitted the work.
use super::{Host, Id, SyncProtocol};
use crate::{
    driver::connection::Socket,
    execution::selection::PullStore,
    ports::TransferHost,
    session::{Attachment, FileOperation},
};
use sync_resources::transfer::Direction;

/// Platforms provide block I/O. Drains, settings and history use the same scope.
#[allow(async_fn_in_trait)]
pub trait Session: TransferHost<Store: PullStore> {
    async fn open_block<'a>(
        &'a self,
        socket: Self::Socket,
        policy: FileOperation<Self::Files<'a>>,
        direction: Direction,
    ) -> Result<(Id, impl Host<Error = Self::Error>), Self::Error>;
}

pub(super) struct Scope<'a, R: Session + ?Sized> {
    run: &'a R,
    socket: &'a R::Socket,
    pub(super) policy: FileOperation<R::Files<'a>>,
    phase: &'static str,
}

impl<'a, R: Session + ?Sized> Scope<'a, R> {
    /// Scheduled work already owns an attachment. A scan may have updated its rules.
    pub(super) fn new(
        run: &'a R,
        socket: &'a R::Socket,
        policy: FileOperation<R::Files<'a>>,
        phase: &'static str,
    ) -> Self {
        Self {
            run,
            socket,
            policy,
            phase,
        }
    }

    /// Standalone commands capture the current attachment exactly once.
    pub(super) fn attach(
        run: &'a R,
        socket: &'a R::Socket,
        phase: &'static str,
    ) -> Result<(Self, Attachment<R::Store>), R::Error> {
        let bound = run.runtime().attachment()?;
        let policy = bound.file_operation(&run.files(), phase)?;
        let scope = Self::new(run, socket, policy, phase);
        scope.check()?;
        Ok((scope, bound))
    }

    pub(super) fn check_files(&self) -> Result<(), R::Error> {
        self.policy.check(self.phase)
    }

    pub(super) fn check(&self) -> Result<(), R::Error> {
        self.check_files()?;
        self.socket.require_protocol(SyncProtocol::V3)?;
        // Socket validation may call back into the host.
        self.check_files()
    }

    pub(super) async fn open(
        &self,
        direction: Direction,
    ) -> Result<(Id, impl Host<Error = R::Error>), R::Error> {
        self.check()?;
        let opened = self
            .run
            .open_block(self.socket.clone(), self.policy.clone(), direction)
            .await?;
        self.check()?;
        Ok(opened)
    }
}
