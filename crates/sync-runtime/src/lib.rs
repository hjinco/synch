//! Native and Wasm hosts drive synchronization through [`SyncRuntime`] and
//! implement the platform traits in the domain modules. Queue admission,
//! checkpoint advancement and recovery decisions stay inside the runtime.

pub mod application;
mod checkpoint;
pub mod conflict;
pub mod coordinator;
pub mod history;
pub mod local;
pub mod memory;
pub mod mutation;
pub mod operations;
pub mod pull;
pub mod push;
pub mod reconcile;
pub mod recovery;
pub mod scheduler;

pub use application::{Replica, SessionHost, SyncRuntime};
pub use sync_content::{Operation, blob, crypto, transfer};
pub use sync_diagnostics::{self as diagnostics, files::FileStatus};
use sync_platform::trim_js;
pub use sync_platform::{MAX_SAFE_INTEGER, reply};
pub use sync_protocol::{realtime, transport};
pub use sync_rules as rules;

/// Capture the store and its coordinator together before any host call can
/// replace the attachment. The operation epoch guards subsequent awaits.
#[allow(async_fn_in_trait)]
pub trait SessionStore: Clone {
    type Error;
    fn missing() -> Self::Error;
    fn changed() -> Self::Error;
    fn tables(&self) -> &impl sync_vault_store::Tables<Error: Into<Self::Error>>;
    /// Whether this attachment supports persistent deferred-file markers,
    /// including when the marker table is empty.
    fn deferred(&self) -> bool;
    /// Isolated v3 readers cannot run the normal pre-scan recovery pass.
    async fn has_write_journals(&self) -> Result<bool, Self::Error>;
    async fn cursor(&self) -> Result<u64, Self::Error>;
    async fn checkpoint(&self, cursor: u64) -> Result<(), Self::Error>;
    async fn marked(&self, ids: &[String]) -> Result<Vec<bool>, Self::Error>;
}

#[derive(Clone, Copy, Debug, PartialEq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Progress {
    pub total_known: bool,
    pub completed_entries: usize,
    pub total_entries: usize,
}

/// The only key exposed by the current CLI and Wasm vault sessions.
pub const VAULT_KEY_VERSION: sync_content::v3::KeyVersion = sync_content::v3::KeyVersion::MIN;

/// Deserializes a `u64` that JavaScript can hold exactly, such as a cursor
/// the host stores as a number.
pub(crate) fn safe_integer<'de, D: serde::Deserializer<'de>>(value: D) -> Result<u64, D::Error> {
    let n = <u64 as serde::Deserialize>::deserialize(value)?;
    if n > MAX_SAFE_INTEGER {
        return Err(serde::de::Error::custom(
            "integer exceeds JavaScript precision",
        ));
    }
    Ok(n)
}

/// Preserve omitted defaults separately from invalid explicit settings.
fn host_count(value: Option<f64>, default: usize, invalid: usize) -> usize {
    match value {
        None => default,
        Some(n) if n.is_finite() && n >= 1.0 => n.min(f64::from(u32::MAX)) as usize,
        Some(_) => invalid,
    }
}

#[cfg(test)]
mod concurrent_edits;
#[cfg(test)]
mod local_fixture;
#[cfg(test)]
mod test_support;
