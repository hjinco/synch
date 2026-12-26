//! A command consumes its session. Always finish disposal, even if scanning,
//! reporting or transferring failed. Do not start another sync during cleanup.
use crate::{
    driver::connection::Socket,
    ports::TransferHost,
    runtime::{ApplicationHost, DrainMode, SyncResult},
    session::ScanResult,
};
use sync_resources::transfer;

#[allow(async_fn_in_trait)]
pub trait CommandHost<S: Socket>: ApplicationHost<S> + TransferHost<Socket = S> {
    type Executor: transfer::Host<Error = S::Error>;
    fn transfers(&self) -> transfer::Driver<Self::Executor>;
    async fn close_store(store: Self::Store) -> Result<(), S::Error>;
    /// Capture the resources now. Release them after the store closes.
    fn release(&self) -> impl AsyncFnOnce() -> Result<(), S::Error> + use<Self, S>;
}

/// Drive this future through completion on the session's local executor.
/// The caller must check `complete` even when all operations succeeded.
pub async fn sync_once<S: Socket, H: CommandHost<S>>(
    host: H,
    scanned: impl FnOnce(&ScanResult) -> Result<(), S::Error>,
) -> Result<SyncResult, S::Error> {
    let runtime = host.runtime().clone();
    let result = runtime.sync_once(&host, scanned).await;
    let transfers = host.transfers();
    let release = host.release();
    let closed = runtime
        .dispose(host, transfers, DrainMode::Skip, H::close_store, release)
        .await;
    let result = result?;
    closed?;
    Ok(result)
}
