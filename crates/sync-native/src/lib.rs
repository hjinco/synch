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

mod crypto;

pub use crypto::{CryptoError, NativeCrypto};

mod executor;
pub use executor::{Executor, LocalTasks};
pub use sync_runtime::application::{CommandHost, sync_once};
