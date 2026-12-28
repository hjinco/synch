//! Runs the decisions made by [`sync_core`] against a live vault.
//!
//! Long-lived clients use [`SyncRuntime`]. A single-use client can pass its
//! session to [`command::sync_once`] for cleanup on both success and failure.
//!
//! * [`runtime`] combines scan requests and handles startup, stop and disposal.
//! * [`session`] binds file rules, journal replay and queued work to a store
//!   attachment. Reopening the same store invalidates outstanding operations.
//! * [`driver`] runs timers, connections and queued transfers. [`transfer`]
//!   selects a whole-file or block writer from the authenticated handshake.
//! * [`execution`] shares admission, locks and conditional writes across
//!   [`local`] changes, [`recovery`] and both transfer protocols.
//!
//! Native, Wasm and simulation hosts implement [`ports`] and protocol-specific
//! I/O. Import wire types from `sync_protocol`, encrypted content types from
//! `sync_content` and resource budgets from `sync_resources`.

pub mod analysis;
pub mod command;
pub mod conflict;
pub mod driver;
pub mod execution;
pub mod history;
pub mod local;
pub mod ports;
pub mod recovery;
pub mod runtime;
pub mod session;
pub mod transfer;

pub use runtime::SyncRuntime;

/// Persistent state of one vault. A [`session::Attachment`] pairs this
/// store with its coordinator and guards work across host calls.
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
    /// One flag per requested ID, in order, including duplicates and missing IDs.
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
    if n > sync_platform::MAX_SAFE_INTEGER {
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
