//! Native and Wasm hosts drive synchronization through [`SyncRuntime`] and
//! implement the platform traits in the domain modules. Queue admission,
//! checkpoint advancement and recovery decisions stay inside the runtime.

pub mod application;
mod checkpoint;
pub mod conflict;
pub mod coordinator;
pub mod diagnostics;
pub mod history;
pub mod local;
pub mod memory;
pub mod mutation;
pub mod operations;
pub mod pull;
pub mod push;
pub mod realtime;
pub mod reconcile;
pub mod recovery;
pub mod rules;
pub mod scheduler;
pub mod store;
mod text_merge;
pub mod transport;
pub mod vault;

pub use application::{Replica, SessionHost, SyncRuntime};
pub use store::SessionStore;
pub use sync_content::{Operation, blob, crypto, transfer};
pub use sync_platform::reply;
use text_merge::merge_text3;

#[derive(Clone, Copy, Debug, PartialEq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Progress {
    pub total_known: bool,
    pub completed_entries: usize,
    pub total_entries: usize,
}

#[derive(serde::Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum FileStatus<'a> {
    FileSyncStarted,
    FileSyncCompleted { revision: u64 },
    FileSyncFailed { reason: &'a str },
}

fn trim_js(value: &str) -> &str {
    // Match ECMAScript trim, including BOM but excluding NEXT LINE.
    value.trim_matches(|c: char| (c.is_whitespace() && c != '\u{85}') || c == '\u{feff}')
}

pub use sync_platform::MAX_SAFE_INTEGER;

/// The only key exposed by the current CLI and Wasm vault sessions.
pub const VAULT_KEY_VERSION: sync_content::v3::KeyVersion = sync_content::v3::KeyVersion::MIN;

fn is_safe_integer(value: f64) -> bool {
    value.abs() <= MAX_SAFE_INTEGER as f64 && value.fract() == 0.0
}

fn is_safe_size(value: f64) -> bool {
    value >= 0.0 && is_safe_integer(value)
}

#[test]
fn js_integer_and_size_boundaries() {
    let max = MAX_SAFE_INTEGER as f64;
    for value in [0.0, -0.0, 1.0, max] {
        assert!(is_safe_size(value));
    }
    assert!(is_safe_integer(-max));
    assert!(!is_safe_size(-1.0));
    for value in [
        0.5,
        max + 1.0,
        -max - 1.0,
        f64::INFINITY,
        f64::NEG_INFINITY,
        f64::NAN,
    ] {
        assert!(!is_safe_integer(value));
        assert!(!is_safe_size(value));
    }
}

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
