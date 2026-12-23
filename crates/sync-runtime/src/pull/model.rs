use crate::Operation;
use serde::{Deserialize, Serialize};
use sync_content::{ContentIdentity, MissingContent, blob::StoredBytes};
use sync_vault_store::{ContentFields, PendingRow, RevisionSnapshot, Row, StateRow};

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
    pub(super) fn stored_bytes(&self) -> Result<Option<StoredBytes>, String> {
        self.blob_size
            .map(|size| {
                if !sync_platform::is_safe_size(size) {
                    return Err(format!(
                        "Entry state {} has an invalid blob size.",
                        self.entry_id
                    ));
                }
                Ok(StoredBytes(size as u64))
            })
            .transpose()
    }

    pub(super) fn operation(&self) -> Operation {
        if self.deleted {
            Operation::Delete
        } else {
            Operation::Upsert
        }
    }

    /// The context its metadata was sealed for.
    pub fn context(&self) -> crate::mutation::Context<'_> {
        crate::mutation::Context {
            entry_id: &self.entry_id,
            revision: self.revision,
            op: self.operation(),
            blob_id: self.blob_id.as_deref(),
        }
    }
}
pub use crate::mutation::Metadata;
#[derive(Clone, Debug)]
pub(super) struct Entry {
    pub state: State,
    pub metadata: Metadata,
    pub context_only: bool,
}
#[derive(Clone, Copy, Debug, PartialEq)]
pub(super) enum RevisionContent<'a> {
    Deleted,
    Present(ContentIdentity<'a>),
}

impl Entry {
    pub fn id(&self) -> &str {
        &self.state.entry_id
    }
    pub fn key(&self) -> String {
        format!("{}:{}", self.id(), self.state.revision)
    }
    pub(super) fn snapshot(&self) -> RevisionSnapshot<'_> {
        RevisionSnapshot::new(
            self.id(),
            self.state.revision,
            Some(&self.metadata.path),
            self.state.deleted,
            ContentFields {
                v3: None,
                blob_id: self.state.blob_id.as_deref(),
                hash: self.metadata.hash.as_deref(),
            },
        )
    }
    pub fn revision_content(&self) -> Result<RevisionContent<'_>, String> {
        let s = &self.state;
        // Preserve v2 metadata authentication even if a legacy tombstone
        // included a blob ID. A deletion never supplies reusable content.
        if s.deleted {
            if self.metadata.hash.is_some() {
                return Err(format!(
                    "Deleted entry state {}@{} has a hash.",
                    self.id(),
                    s.revision
                ));
            }
            return Ok(RevisionContent::Deleted);
        }
        ContentIdentity::whole_v2(s.blob_id.as_deref(), self.metadata.hash.as_deref())
            .map(RevisionContent::Present)
            .map_err(|missing| {
                let field = match missing {
                    MissingContent::BlobId => "blob",
                    MissingContent::Hash => "hash",
                };
                format!(
                    "Entry state {}@{} is missing a {field}.",
                    self.id(),
                    s.revision
                )
            })
    }
}
#[derive(Clone, Deserialize, Serialize, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct After {
    pub updated_seq: u64,
    pub entry_id: String,
}
#[derive(Serialize)]
#[cfg_attr(test, derive(Deserialize))]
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
pub struct Page<T = State> {
    #[serde(deserialize_with = "crate::safe_integer")]
    pub target_cursor: u64,
    pub has_more: bool,
    pub next_after: Option<After>,
    pub entries: Vec<T>,
}

impl<T> Page<T> {
    pub(crate) fn matches_target(&self, target: Option<u64>) -> bool {
        target.is_none_or(|expected| expected == self.target_cursor)
    }

    pub(crate) fn advances(&self, after: Option<&After>) -> bool {
        self.next_after.as_ref().is_some_and(|next| {
            after.is_none_or(|previous| previous.precedes(next.updated_seq, &next.entry_id))
        })
    }
}

impl After {
    // Legacy IDs use JavaScript string order. This also orders canonical v3 UUIDs.
    pub(crate) fn precedes(&self, seq: u64, id: &str) -> bool {
        self.updated_seq < seq
            || self.updated_seq == seq
                && self.entry_id.encode_utf16().cmp(id.encode_utf16()).is_lt()
    }
}

#[derive(Clone, Deserialize, Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Marker {
    pub entry_id: String,
    pub path: String,
    pub revision: u64,
}

#[derive(Clone, Deserialize, Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Pending {
    pub created_at: Option<f64>,
    pub entry_id: String,
    pub mutation_id: String,
    pub op: Operation,
    pub base_revision: u64,
    pub blob_id: Option<String>,
    pub encrypted_metadata: String,
}
impl From<PendingRow> for Pending {
    fn from(p: PendingRow) -> Self {
        Self {
            created_at: Some(p.created_at),
            entry_id: p.entry_id,
            mutation_id: p.mutation_id,
            op: p.op,
            base_revision: p.base_revision,
            blob_id: p.blob_id,
            encrypted_metadata: p.encrypted_metadata,
        }
    }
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
impl From<StateRow> for StoredEntry {
    fn from(s: StateRow) -> Self {
        Self {
            remote: s.remote.map(Into::into),
            local: s.local,
            base: Base {
                blob_id: s.base.blob_id,
                hash: s.base.hash,
            },
            dirty: s.dirty.map(Into::into),
        }
    }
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
/// Resolve the pending mutation and the installation policy for one entry.
#[derive(Clone, Debug, Default)]
pub(super) struct Resolution {
    pub pending: Option<String>,
    pub merge: Option<super::Merge>,
    pub capture: bool,
}
#[derive(Clone, Debug)]
pub(super) struct Plan {
    pub item: Entry,
    pub existing: Option<Row>,
    pub placement: super::Placement,
    pub stored: Option<StoredEntry>,
    pub content: super::Content,
    pub resolution: Resolution,
}
#[derive(Default)]
pub(super) struct Batch {
    pub plans: Vec<Plan>,
    pub superseded: Vec<Entry>,
    pub skipped: Vec<Entry>,
    pub retire: Vec<String>,
    pub remove: Vec<String>,
    pub snapshot: Vec<String>,
    pub dependencies: crate::coordinator::Resources,
}
#[derive(Default, Debug)]
#[cfg_attr(test, derive(Clone))]
pub struct Locks {
    pub entry_ids: Vec<String>,
    pub paths: Vec<String>,
}
impl Locks {
    pub(super) fn resources(&self) -> crate::coordinator::Resources {
        crate::coordinator::Resources {
            entries: self.entry_ids.clone(),
            paths: self.paths.clone(),
        }
    }
}
pub use crate::Progress;
#[derive(Clone, Copy)]
pub struct Options {
    pub read_only: bool,
    pub atomic_writes: bool,
    /// The host can capture an existing attachment before publishing without clobbering.
    pub capture_replacements: bool,
    pub selection: bool,
    pub check_exclusions: bool,
    pub concurrency: usize,
    pub window_size: usize,
}

impl Options {
    pub fn new(
        atomic_writes: bool,
        check_exclusions: bool,
        concurrency: Option<f64>,
        window: Option<f64>,
    ) -> Self {
        Self {
            read_only: false,
            selection: false,
            atomic_writes,
            capture_replacements: false,
            check_exclusions,
            concurrency: crate::host_count(concurrency, 10, 1),
            window_size: crate::host_count(window, 100, 100),
        }
    }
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

    #[test]
    fn host_counts_default_clamp_and_fall_back() {
        let o = Options::new(false, false, None, None);
        assert_eq!((o.concurrency, o.window_size), (10, 100));
        let o = Options::new(false, false, Some(2.9), Some(1e12));
        assert_eq!((o.concurrency, o.window_size), (2, u32::MAX as usize));
        let o = Options::new(false, false, Some(f64::NAN), Some(0.5));
        assert_eq!((o.concurrency, o.window_size), (1, 100));
    }

    #[test]
    fn cursor_ties_follow_javascript_order_for_legacy_ids() {
        let previous = After {
            updated_seq: 5,
            entry_id: "\u{10000}".into(),
        };
        assert!(previous.precedes(5, "\u{e000}"));
        assert!(!previous.precedes(5, &previous.entry_id));
        assert!(!previous.precedes(4, "\u{e000}"));
        assert!(previous.precedes(6, "a"));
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
