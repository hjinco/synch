#![recursion_limit = "256"]
//! Native crypto and local execution for a vault host.
//!
//! The command owns shutdown. Keep driving it until the store and lock close.
//!
//! ```
//! use sync_native::{CommandHost, Executor, sync_once};
//! use sync_runtime::scheduler::connection::Socket;
//!
//! fn sync<S: Socket>(executor: &mut Executor, host: impl CommandHost<S>)
//!     -> Result<bool, S::Error>
//! {
//!     let result = executor.run(sync_once(host, |_| Ok(())))?;
//!     Ok(result.complete)
//! }
//! ```

pub use sync_platform::native_crypto::{CryptoError, MappedCrypto, NativeCrypto};

mod crypto;
pub use crypto::{AsyncCrypto, OFFLOAD_THRESHOLD};
mod executor;
pub use executor::{Executor, LocalTasks};
pub use sync_runtime::application::{CommandHost, sync_once};
mod error;
pub mod store;
pub mod vault;
pub use error::{Error, Result};
pub mod access;
pub mod app_data;
pub mod credentials;
pub mod session;
pub mod socket;

pub(crate) async fn run_blocking<T: Send + 'static>(
    work: impl FnOnce() -> Result<T> + Send + 'static,
) -> Result<T> {
    if let Ok(handle) = tokio::runtime::Handle::try_current() {
        handle
            .spawn_blocking(work)
            .await
            .map_err(|e| Error::Local(e.to_string()))?
    } else {
        work()
    }
}

#[cfg(test)]
mod offload_tests;
