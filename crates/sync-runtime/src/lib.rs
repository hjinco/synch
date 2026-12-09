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
pub mod rules;
mod runtime;
pub use runtime::{SessionHost, SyncRuntime};
pub mod scheduler;
pub mod store;
mod text_merge;
pub mod transfer;

pub use text_merge::merge_text3;

#[derive(serde::Deserialize, serde::Serialize, Clone, Copy, Debug, PartialEq)]
#[serde(rename_all = "lowercase")]
pub enum Operation {
    Upsert,
    Delete,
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

/// A positive count from a host setting. Non-finite or smaller values, which
/// JSON may carry as null, fall back to `FALLBACK`.
pub fn host_count<'de, D: serde::Deserializer<'de>, const FALLBACK: usize>(
    value: D,
) -> Result<usize, D::Error> {
    Ok(
        match <Option<f64> as serde::Deserialize>::deserialize(value)? {
            Some(n) if n.is_finite() && n >= 1.0 => n.min(f64::from(u32::MAX)) as usize,
            _ => FALLBACK,
        },
    )
}

#[cfg(test)]
mod local_fixture;
#[cfg(test)]
mod test_support;
