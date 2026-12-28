#![recursion_limit = "256"]
//! Native crypto and local execution for a vault host.
//!
//! The command owns shutdown. Keep driving it until the store and lock close.

pub use sync_platform::native_crypto::{CryptoError, MappedCrypto, NativeCrypto};

mod executor;
pub use executor::{Executor, LocalTasks};
pub use sync_runtime::command::{CommandHost, sync_once};
mod error;
pub mod store;
pub mod vault;
pub use error::{Error, Result};
pub mod access;
pub mod app_data;
pub mod credentials;
pub mod session;
pub mod socket;
pub mod trace;
