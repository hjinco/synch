pub mod application;
pub mod blob;
pub mod checkpoint;
pub mod conflict;
pub mod coordinator;
pub mod crypto;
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
pub mod reply;
pub mod rules;
pub use application::{Replica, SessionHost, SyncRuntime};
pub use store::SessionStore;
pub mod scheduler;
pub mod store;
mod text_merge;
pub mod transfer;
pub mod transport;
pub mod vault;

pub use text_merge::merge_text3;
#[derive(Clone, Copy, Debug, PartialEq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Progress {
    pub total_known: bool,
    pub completed_entries: usize,
    pub total_entries: usize,
}

#[derive(serde::Deserialize, serde::Serialize, Clone, Copy, Debug, PartialEq)]
#[serde(rename_all = "lowercase")]
pub enum Operation {
    Upsert,
    Delete,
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

/// The largest integer a JavaScript number holds exactly.
pub const MAX_SAFE_INTEGER: u64 = (1 << 53) - 1;

/// Deserializes a `u64` that JavaScript can hold exactly, such as a cursor
/// the host stores as a number.
pub fn safe_integer<'de, D: serde::Deserializer<'de>>(value: D) -> Result<u64, D::Error> {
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
