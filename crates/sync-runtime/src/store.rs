//! The persisted entry record and the transactions that change it. Hosts
//! store records as given and supply one atomic primitive, [`Transact`].
//! The layout matches the existing IndexedDB and SQLite rows.

use std::collections::HashMap;

use serde::{Deserialize, Deserializer, Serialize};
use serde_json::{Map, Value};

use crate::{Operation, mutation::Row};

#[derive(Clone, Copy, Deserialize, Serialize, Debug, PartialEq)]
#[serde(rename_all = "lowercase")]
pub enum Status {
    Pending,
    Blocked,
}

/// One entry: the remote state, the base for local edits, the local state
/// and at most one pending mutation. Unknown fields are kept as stored.
#[derive(Clone, Deserialize, Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct Record {
    pub entry_id: String,

    pub remote_known: bool,
    pub remote_path: Option<String>,
    pub remote_revision: u64,
    pub remote_blob_id: Option<String>,
    pub remote_hash: Option<String>,
    pub remote_deleted: bool,
    pub remote_updated_at: f64,

    pub base_path: Option<String>,
    pub base_revision: u64,
    pub base_blob_id: Option<String>,
    pub base_hash: Option<String>,
    pub base_deleted: bool,

    pub local_known: bool,
    pub local_path: Option<String>,
    pub local_blob_id: Option<String>,
    pub local_hash: Option<String>,
    pub local_deleted: bool,
    pub local_updated_at: f64,
    pub local_mtime: Option<f64>,
    pub local_size: Option<f64>,

    pub dirty: bool,
    pub pending_mutation_id: Option<String>,
    pub pending_op: Option<Operation>,
    pub pending_status: Option<Status>,
    pub pending_blocked_reason: Option<String>,
    pub pending_blocked_encrypted_size_bytes: Option<f64>,
    pub pending_blocked_max_file_size_bytes: Option<f64>,
    pub pending_base_revision: Option<u64>,
    pub pending_base_blob_id: Option<String>,
    pub pending_base_hash: Option<String>,
    pub pending_blob_id: Option<String>,
    pub pending_hash: Option<String>,
    pub pending_encrypted_metadata: Option<String>,
    pub pending_created_at: Option<f64>,

    /// Unique lookup keys for visible paths. Absent keys are omitted so that
    /// IndexedDB unique indexes skip the record.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub remote_path_key: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub local_path_key: Option<String>,

    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

impl Default for Record {
    fn default() -> Self {
        Self::empty(String::new())
    }
}

impl Record {
    pub fn empty(entry_id: String) -> Self {
        Self {
            entry_id,
            remote_known: false,
            remote_path: None,
            remote_revision: 0,
            remote_blob_id: None,
            remote_hash: None,
            remote_deleted: true,
            remote_updated_at: 0.0,
            base_path: None,
            base_revision: 0,
            base_blob_id: None,
            base_hash: None,
            base_deleted: true,
            local_known: false,
            local_path: None,
            local_blob_id: None,
            local_hash: None,
            local_deleted: true,
            local_updated_at: 0.0,
            local_mtime: None,
            local_size: None,
            dirty: false,
            pending_mutation_id: None,
            pending_op: None,
            pending_status: None,
            pending_blocked_reason: None,
            pending_blocked_encrypted_size_bytes: None,
            pending_blocked_max_file_size_bytes: None,
            pending_base_revision: None,
            pending_base_blob_id: None,
            pending_base_hash: None,
            pending_blob_id: None,
            pending_hash: None,
            pending_encrypted_metadata: None,
            pending_created_at: None,
            remote_path_key: None,
            local_path_key: None,
            extra: Map::new(),
        }
    }

    fn normalized(mut self) -> Self {
        let visible = |known: bool, path: &Option<String>, deleted: bool| {
            path.clone()
                .filter(|path| known && !path.is_empty() && !deleted)
        };
        self.remote_path_key = visible(self.remote_known, &self.remote_path, self.remote_deleted);
        self.local_path_key = visible(self.local_known, &self.local_path, self.local_deleted);
        self
    }

    fn clear_pending(&mut self) {
        self.dirty = false;
        self.pending_mutation_id = None;
        self.pending_op = None;
        self.pending_status = None;
        self.pending_blocked_reason = None;
        self.pending_blocked_encrypted_size_bytes = None;
        self.pending_blocked_max_file_size_bytes = None;
        self.pending_base_revision = None;
        self.pending_base_blob_id = None;
        self.pending_base_hash = None;
        self.pending_blob_id = None;
        self.pending_hash = None;
        self.pending_encrypted_metadata = None;
        self.pending_created_at = None;
    }

    /// The pending mutation also becomes the base for the next local edit.
    fn set_pending(&mut self, mutation: &Mutation) {
        let blocked = mutation.status == Some(Status::Blocked);
        self.dirty = true;
        self.pending_mutation_id = Some(mutation.mutation_id.clone());
        self.pending_op = Some(mutation.op);
        self.pending_status = Some(if blocked {
            Status::Blocked
        } else {
            Status::Pending
        });
        self.pending_blocked_reason = blocked.then(|| {
            mutation
                .blocked_reason
                .clone()
                .unwrap_or_else(|| "file_too_large".into())
        });
        self.pending_blocked_encrypted_size_bytes =
            mutation.blocked_encrypted_size_bytes.filter(|_| blocked);
        self.pending_blocked_max_file_size_bytes =
            mutation.blocked_max_file_size_bytes.filter(|_| blocked);
        self.pending_base_revision = Some(mutation.base_revision);
        self.pending_base_blob_id = mutation.base_blob_id.clone();
        self.pending_base_hash = mutation.base_hash.clone();
        self.pending_blob_id = mutation.blob_id.clone();
        self.pending_hash = mutation.hash.clone();
        self.pending_encrypted_metadata = Some(mutation.encrypted_metadata.clone());
        self.pending_created_at = Some(mutation.created_at);
        self.base_revision = mutation.base_revision;
        self.base_blob_id = mutation.base_blob_id.clone();
        self.base_hash = mutation.base_hash.clone();
        if self.remote_known {
            self.base_path = self.remote_path.clone();
            self.base_deleted = self.remote_deleted;
        }
    }

    fn set_local(&mut self, local: &Row) {
        self.local_known = true;
        self.local_path = local.path.clone();
        self.local_blob_id = local.blob_id.clone();
        self.local_hash = local.hash.clone();
        self.local_deleted = local.deleted;
        self.local_updated_at = local.updated_at;
        self.local_mtime = local.local_mtime;
        self.local_size = local.local_size;
    }
}

/// A pending mutation as stored by hosts and written by the runtime.
#[derive(Clone, Deserialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Mutation {
    pub mutation_id: String,
    pub entry_id: String,
    pub op: Operation,
    #[serde(default)]
    pub status: Option<Status>,
    #[serde(default)]
    pub blocked_reason: Option<String>,
    #[serde(default)]
    pub blocked_encrypted_size_bytes: Option<f64>,
    #[serde(default)]
    pub blocked_max_file_size_bytes: Option<f64>,
    pub base_revision: u64,
    #[serde(default)]
    pub base_blob_id: Option<String>,
    #[serde(default)]
    pub base_hash: Option<String>,
    pub blob_id: Option<String>,
    pub hash: Option<String>,
    pub encrypted_metadata: String,
    pub created_at: f64,
}

/// Distinguishes an absent field from an explicit `null`.
fn present<'de, D: Deserializer<'de>, T: Deserialize<'de>>(
    deserializer: D,
) -> Result<Option<Option<T>>, D::Error> {
    Option::<T>::deserialize(deserializer).map(Some)
}

/// One reconciliation change. An absent `dirty` keeps the pending mutation.
/// `null` clears it.
#[derive(Deserialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Reconcile {
    pub entry_id: String,
    #[serde(default)]
    pub local: Option<Row>,
    #[serde(default, deserialize_with = "present")]
    pub dirty: Option<Option<Mutation>>,
    #[serde(default)]
    pub clear_dirty: bool,
    #[serde(default)]
    pub delete_entry: bool,
    #[serde(default)]
    pub require_base_blob: bool,
}

impl Reconcile {
    fn required_base(&self) -> Option<&Mutation> {
        match &self.dirty {
            Some(Some(mutation)) if self.require_base_blob && !self.delete_entry => {
                let present =
                    |value: &Option<String>| value.as_deref().is_some_and(|v| !v.is_empty());
                (present(&mutation.base_blob_id) && present(&mutation.base_hash))
                    .then_some(mutation)
            }
            _ => None,
        }
    }
}

#[derive(Serialize, Debug, PartialEq, Default)]
pub struct Reads {
    pub entries: Vec<String>,
    /// Blobs whose hash must be checked in the same transaction.
    pub blobs: Vec<String>,
}

/// Hosts delete `remove` and then put `put`, in one transaction. A removed
/// record may reappear in `put` when it releases a unique path to another.
#[derive(Serialize, Debug, PartialEq, Default)]
pub struct Writes {
    pub remove: Vec<String>,
    pub put: Vec<Record>,
}

#[derive(Debug, PartialEq)]
pub struct Invalid(pub String);

/// The atomic store primitive. `decide` runs synchronously between the reads
/// and the writes because IndexedDB commits a transaction at the next await
/// that is not one of its own requests.
#[allow(async_fn_in_trait)]
pub trait Transact {
    type Error: From<Invalid>;
    async fn transact(
        &self,
        reads: &Reads,
        decide: impl FnOnce(Vec<Option<Record>>, Vec<Option<String>>) -> Result<Writes, Invalid>,
    ) -> Result<(), Self::Error>;
}

/// A reconciliation batch. Later changes to an entry see earlier ones.
pub struct ReconcilePlan(Vec<Reconcile>);

impl ReconcilePlan {
    pub fn new(updates: Vec<Reconcile>) -> Self {
        Self(updates)
    }

    pub fn reads(&self) -> Reads {
        let mut reads = Reads::default();
        let add = |ids: &mut Vec<String>, id: &str| {
            if !ids.iter().any(|known| known == id) {
                ids.push(id.to_owned());
            }
        };
        for update in &self.0 {
            add(&mut reads.entries, &update.entry_id);
            if let Some(base) = update
                .required_base()
                .and_then(|m| m.base_blob_id.as_deref())
            {
                add(&mut reads.blobs, base);
            }
        }
        reads
    }

    /// `entries` and `blob_hashes` follow the order of [`Self::reads`]. A
    /// missing blob and a blob without a hash are both `None`.
    pub fn decide(
        &self,
        entries: Vec<Option<Record>>,
        blob_hashes: Vec<Option<String>>,
    ) -> Result<Writes, Invalid> {
        let reads = self.reads();
        if entries.len() != reads.entries.len() || blob_hashes.len() != reads.blobs.len() {
            return Err(Invalid("Store returned the wrong number of rows.".into()));
        }
        let hashes: HashMap<String, Option<String>> =
            reads.blobs.iter().cloned().zip(blob_hashes).collect();
        for mutation in self.0.iter().filter_map(Reconcile::required_base) {
            let id = mutation.base_blob_id.as_deref().unwrap_or_default();
            if hashes.get(id).cloned().flatten() != mutation.base_hash {
                return Err(Invalid(format!(
                    "Dirty entry {} requires cached base blob {id}.",
                    mutation.entry_id
                )));
            }
        }

        let before: HashMap<String, Option<Record>> =
            reads.entries.iter().cloned().zip(entries).collect();
        let mut after = before.clone();
        for update in &self.0 {
            let slot = after.entry(update.entry_id.clone()).or_default();
            if update.delete_entry {
                *slot = None;
                continue;
            }
            let mut row = slot
                .take()
                .unwrap_or_else(|| Record::empty(update.entry_id.clone()));
            match &update.dirty {
                Some(Some(mutation)) => row.set_pending(mutation),
                Some(None) => row.clear_pending(),
                None if update.clear_dirty => row.clear_pending(),
                None => {}
            }
            if let Some(local) = &update.local {
                row.set_local(local);
            }
            *slot = Some(row.normalized());
        }
        Ok(writes(&reads.entries, &before, after))
    }
}

/// Release each unique path a write claims from an earlier owner first.
fn writes(
    order: &[String],
    before: &HashMap<String, Option<Record>>,
    mut after: HashMap<String, Option<Record>>,
) -> Writes {
    let mut out = Writes::default();
    let mut claimed: Vec<&str> = Vec::new();
    for id in order {
        let (Some(next), previous) = (after.get(id).and_then(Option::as_ref), before[id].as_ref())
        else {
            continue;
        };
        for (key, old) in [
            (
                &next.local_path_key,
                previous.and_then(|p| p.local_path_key.as_ref()),
            ),
            (
                &next.remote_path_key,
                previous.and_then(|p| p.remote_path_key.as_ref()),
            ),
        ] {
            if let Some(key) = key
                .as_deref()
                .filter(|key| Some(*key) != old.map(String::as_str))
            {
                claimed.push(key);
            }
        }
    }
    for id in order {
        let Some(previous) = &before[id] else {
            continue;
        };
        let deleted = after.get(id).is_none_or(Option::is_none);
        let releases = [&previous.local_path_key, &previous.remote_path_key]
            .into_iter()
            .flatten()
            .any(|key| claimed.contains(&key.as_str()));
        if deleted || releases {
            out.remove.push(id.clone());
        }
    }
    for id in order {
        if let Some(Some(row)) = after.remove(id) {
            out.put.push(row);
        }
    }
    out
}

pub async fn apply_reconcile<S: Transact>(
    store: &S,
    updates: Vec<Reconcile>,
) -> Result<(), S::Error> {
    if updates.is_empty() {
        return Ok(());
    }
    let plan = ReconcilePlan::new(updates);
    store
        .transact(&plan.reads(), |entries, blobs| plan.decide(entries, blobs))
        .await
}

#[cfg(test)]
mod tests;
