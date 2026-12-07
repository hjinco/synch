use crate::Operation;
use serde::{Deserialize, Serialize};

#[derive(Clone, Deserialize, Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct State {
    pub entry_id: String,
    pub revision: u64,
    /// Cursors derive from sequences, so they must stay exact in JavaScript.
    #[serde(deserialize_with = "crate::safe_integer")]
    pub updated_seq: u64,
    pub updated_at: f64,
    pub deleted: bool,
    pub blob_id: Option<String>,
    pub blob_size: Option<f64>,
    pub encrypted_metadata: String,
}
impl State {
    /// The context its metadata was sealed for.
    pub fn context(&self) -> crate::mutation::Context<'_> {
        crate::mutation::Context {
            entry_id: &self.entry_id,
            revision: self.revision,
            op: if self.deleted {
                crate::Operation::Delete
            } else {
                crate::Operation::Upsert
            },
            blob_id: self.blob_id.as_deref(),
        }
    }
}
#[derive(Clone, Deserialize, Serialize, Debug)]
pub struct Metadata {
    pub path: String,
    pub hash: Option<String>,
}
#[derive(Clone, Debug)]
pub(super) struct Entry {
    pub state: State,
    pub metadata: Metadata,
    pub context_only: bool,
}
impl Entry {
    pub fn id(&self) -> &str {
        &self.state.entry_id
    }
    pub fn key(&self) -> String {
        format!("{}:{}", self.id(), self.state.revision)
    }
    pub fn validate(&self) -> Result<(), String> {
        let s = &self.state;
        let reason = if s.deleted {
            if self.metadata.hash.is_none() {
                return Ok(());
            }
            return Err(format!(
                "Deleted entry state {}@{} has a hash.",
                self.id(),
                s.revision
            ));
        } else if s.blob_id.as_deref().is_none_or(str::is_empty) {
            "blob"
        } else if self.metadata.hash.as_deref().is_none_or(str::is_empty) {
            "hash"
        } else {
            return Ok(());
        };
        Err(format!(
            "Entry state {}@{} is missing a {reason}.",
            self.id(),
            s.revision
        ))
    }
}
#[derive(Clone, Deserialize, Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct After {
    pub updated_seq: u64,
    pub entry_id: String,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Request {
    pub since_cursor: u64,
    pub target_cursor: Option<u64>,
    pub after: Option<After>,
    pub limit: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub entry_ids: Option<Vec<String>>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Page {
    #[serde(deserialize_with = "crate::safe_integer")]
    pub target_cursor: u64,
    pub has_more: bool,
    pub next_after: Option<After>,
    pub entries: Vec<State>,
}
#[derive(Clone, Deserialize, Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Marker {
    pub entry_id: String,
    pub path: String,
    pub revision: u64,
}
pub use crate::mutation::Row;
#[derive(Clone, Deserialize, Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Pending {
    pub entry_id: String,
    pub mutation_id: String,
    pub op: Operation,
    pub base_revision: u64,
    pub blob_id: Option<String>,
    pub encrypted_metadata: String,
}
impl Pending {
    pub fn context(&self) -> Option<crate::mutation::Context<'_>> {
        crate::mutation::Context::pending(
            &self.entry_id,
            self.op,
            self.blob_id.as_deref(),
            self.base_revision,
        )
    }
}
#[derive(Clone, Deserialize, Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Base {
    pub blob_id: Option<String>,
    pub hash: Option<String>,
}
#[derive(Clone, Deserialize, Debug)]
pub struct StoredEntry {
    pub remote: Option<Row>,
    pub local: Option<Row>,
    pub base: Base,
    pub dirty: Option<Pending>,
}
#[derive(Clone, Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub(super) struct Adoption {
    pub entry: Row,
    pub pending: Pending,
    pub hash_matches: bool,
}
#[derive(Clone, Copy, Serialize, Debug, PartialEq)]
#[serde(rename_all = "lowercase")]
pub(super) enum Move {
    Rename,
    Alias,
}
#[derive(Clone, Debug)]
pub(super) struct Plan {
    pub item: Entry,
    pub existing: Option<Row>,
    pub adopted: Option<Adoption>,
    pub displaced: Option<Row>,
    pub movement: Option<Move>,
    pub collision: bool,
    pub path: Option<String>,
    pub stored: Option<StoredEntry>,
    pub content: super::Content,
    pub cache_base: bool,
}
#[derive(Default, Debug)]
pub(super) struct Batch {
    pub plans: Vec<Plan>,
    pub superseded: Vec<Entry>,
    pub skipped: Vec<Entry>,
    pub retire: Vec<String>,
    pub remove: Vec<String>,
    pub snapshot: Vec<String>,
    pub locks: Locks,
}
#[derive(Default, Debug)]
#[cfg_attr(test, derive(Clone))]
pub struct Locks {
    pub entry_ids: Vec<String>,
    pub dirty_entry_ids: Vec<String>,
    pub paths: Vec<String>,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Progress {
    pub total_known: bool,
    pub completed_entries: usize,
    pub total_entries: usize,
}
#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Options {
    #[serde(default)]
    pub read_only: bool,
    pub atomic_writes: bool,
    pub selection: bool,
    pub scan: bool,
    pub check_exclusions: bool,
    /// Metadata decryption and preparation workers. Hosts may omit it.
    #[serde(default = "default_concurrency", deserialize_with = "limit::<_, 1>")]
    pub concurrency: usize,
    /// Entries applied per window. Hosts may omit it.
    #[serde(default = "default_window", deserialize_with = "limit::<_, 100>")]
    pub window_size: usize,
}
fn default_concurrency() -> usize {
    10
}
fn default_window() -> usize {
    100
}
/// A positive count from a host setting. Non-finite or smaller values, which
/// JSON may carry as null, fall back to `FALLBACK`.
fn limit<'de, D: serde::Deserializer<'de>, const FALLBACK: usize>(
    value: D,
) -> Result<usize, D::Error> {
    Ok(match Option::<f64>::deserialize(value)? {
        Some(n) if n.is_finite() && n >= 1.0 => n.min(f64::from(u32::MAX)) as usize,
        _ => FALLBACK,
    })
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Rollback<'a> {
    pub entry_id: &'a str,
    pub path: &'a str,
    pub local_revision: u64,
    pub remote_revision: u64,
}
impl Entry {
    pub fn rollback(&self, local_revision: u64) -> Rollback<'_> {
        Rollback {
            entry_id: self.id(),
            path: &self.metadata.path,
            local_revision,
            remote_revision: self.state.revision,
        }
    }
}
pub(super) fn unique(values: impl IntoIterator<Item = String>) -> Vec<String> {
    let mut seen = std::collections::HashSet::new();
    values
        .into_iter()
        .filter(|s| !s.is_empty() && seen.insert(s.clone()))
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn options(extra: serde_json::Value) -> Options {
        let mut value = json!({
            "atomicWrites": false, "selection": false, "scan": false, "checkExclusions": false,
        });
        value
            .as_object_mut()
            .unwrap()
            .extend(extra.as_object().unwrap().clone());
        serde_json::from_value(value).unwrap()
    }

    #[test]
    fn host_counts_default_clamp_and_fall_back() {
        let o = options(json!({}));
        assert_eq!((o.concurrency, o.window_size), (10, 100));
        let o = options(json!({"concurrency": 2.9, "windowSize": 1e12}));
        assert_eq!((o.concurrency, o.window_size), (2, u32::MAX as usize));
        // JSON carries NaN and infinities as null.
        let o = options(json!({"concurrency": null, "windowSize": 0.5}));
        assert_eq!((o.concurrency, o.window_size), (1, 100));
    }

    #[test]
    fn cursors_must_stay_exact_in_javascript() {
        let page = |cursor: u64| {
            serde_json::from_value::<Page>(json!({
                "targetCursor": cursor, "hasMore": false, "nextAfter": null, "entries": [],
            }))
        };
        assert_eq!(
            page(crate::MAX_SAFE_INTEGER).unwrap().target_cursor,
            crate::MAX_SAFE_INTEGER
        );
        assert!(page(crate::MAX_SAFE_INTEGER + 1).is_err());
    }
}
