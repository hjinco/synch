use crate::{Dirty, RevisionInfo, Row, Status};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::borrow::Cow;
use sync_content::{ContentRef, Operation};

use super::rows::{BaseRow, EntryRow, RemoteRow, StateInput};

/// One entry: the remote state, the base for local edits, the local state
/// and at most one pending mutation. Unknown fields are kept as stored.
#[derive(Clone, Deserialize, Serialize, Debug, PartialEq)]
#[serde(remote = "Self", rename_all = "camelCase", default)]
pub struct Record {
    pub entry_id: String,

    pub remote_known: bool,
    pub remote_path: Option<String>,
    pub remote_revision: u64,
    #[serde(
        default,
        deserialize_with = "RevisionInfo::present",
        skip_serializing_if = "Option::is_none"
    )]
    pub remote_v3: Option<Box<RevisionInfo>>,
    pub remote_blob_id: Option<String>,
    pub remote_hash: Option<String>,
    pub remote_deleted: bool,
    pub remote_updated_at: f64,

    pub base_path: Option<String>,
    #[serde(default = "missing_revision", deserialize_with = "stored_revision")]
    pub base_revision: u64,
    #[serde(
        default,
        deserialize_with = "RevisionInfo::present",
        skip_serializing_if = "Option::is_none"
    )]
    pub base_v3: Option<Box<RevisionInfo>>,
    pub base_blob_id: Option<String>,
    pub base_hash: Option<String>,
    pub base_deleted: bool,

    pub local_known: bool,
    pub local_path: Option<String>,
    #[serde(
        default,
        deserialize_with = "RevisionInfo::present",
        skip_serializing_if = "Option::is_none"
    )]
    pub local_v3: Option<Box<RevisionInfo>>,
    pub local_blob_id: Option<String>,
    pub local_hash: Option<String>,
    pub local_deleted: bool,
    pub local_updated_at: f64,
    pub local_mtime: Option<f64>,
    pub local_size: Option<f64>,

    // Older records store explicit nulls. Both forms decode to None.
    // Keep the nullable fields of the mutation itself unchanged.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pending_mutation_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pending_op: Option<Operation>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pending_status: Option<Status>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pending_blocked_reason: Option<String>,
    #[serde(
        default,
        deserialize_with = "RevisionInfo::present",
        skip_serializing_if = "Option::is_none"
    )]
    pub pending_v3: Option<Box<RevisionInfo>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pending_blob_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pending_hash: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pending_encrypted_metadata: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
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

// Clean scan projections can omit the revision. Reserve an
// out-of-range value only during decoding to distinguish absence from zero.
fn missing_revision() -> u64 {
    u64::MAX
}

fn stored_revision<'de, D: serde::Deserializer<'de>>(d: D) -> Result<u64, D::Error> {
    let revision = u64::deserialize(d)?;
    if revision == missing_revision() {
        return Err(serde::de::Error::custom("Invalid base revision"));
    }
    Ok(revision)
}

impl<'de> Deserialize<'de> for Record {
    fn deserialize<D: serde::Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        let mut row = Record::deserialize(d)?;
        if row.base_revision == missing_revision() {
            if row.is_dirty() {
                return Err(serde::de::Error::missing_field("baseRevision"));
            }
            row.base_revision = 0;
        }
        Ok(row)
    }
}

impl Serialize for Record {
    fn serialize<S: serde::Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        Record::serialize(self, s)
    }
}

impl Default for Record {
    fn default() -> Self {
        Self::empty(String::new())
    }
}

/// A pending mutation as written by the runtime. Optional fields default.
#[derive(Clone, Deserialize, Debug)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(any(test, feature = "test-support"), derive(Serialize))]
pub struct Mutation {
    pub mutation_id: String,
    pub entry_id: String,
    pub op: Operation,
    #[serde(default)]
    pub status: Option<Status>,
    #[serde(default)]
    pub blocked_reason: Option<String>,
    pub base_revision: u64,
    #[serde(
        default,
        deserialize_with = "RevisionInfo::present",
        skip_serializing_if = "Option::is_none"
    )]
    pub base_v3: Option<Box<RevisionInfo>>,
    #[serde(default)]
    pub base_blob_id: Option<String>,
    #[serde(default)]
    pub base_hash: Option<String>,
    #[serde(
        default,
        deserialize_with = "RevisionInfo::present",
        skip_serializing_if = "Option::is_none"
    )]
    pub v3: Option<Box<RevisionInfo>>,
    pub blob_id: Option<String>,
    pub hash: Option<String>,
    pub encrypted_metadata: String,
    pub created_at: f64,
}

impl From<Dirty> for Mutation {
    fn from(dirty: Dirty) -> Self {
        let pending = dirty.pending;
        let blocked = dirty.blocked.as_ref();
        Self {
            mutation_id: dirty.mutation_id,
            entry_id: pending.entry_id,
            op: pending.op,
            status: blocked.map(|b| b.status),
            blocked_reason: blocked.map(|b| b.blocked_reason.as_str().into()),
            base_revision: pending.base_revision,
            base_v3: dirty.base_v3,
            base_blob_id: dirty.base_blob_id,
            base_hash: dirty.base_hash,
            v3: pending.v3,
            blob_id: pending.blob_id,
            hash: pending.hash,
            encrypted_metadata: pending.encrypted_metadata,
            created_at: dirty.created_at,
        }
    }
}

impl Mutation {
    /// Only whole-file roots with a known digest use the legacy merge cache.
    pub(super) fn base_blob(&self) -> Option<Cow<'_, str>> {
        self.base_hash.as_deref().filter(|hash| !hash.is_empty())?;
        match &self.base_v3 {
            Some(base) => match base.content_ref {
                Some(ContentRef::WholeV2(id)) => Some(Cow::Owned(id.to_string())),
                _ => None,
            },
            None => self
                .base_blob_id
                .as_deref()
                .filter(|id| !id.is_empty())
                .map(Cow::Borrowed),
        }
    }
}

#[derive(Clone, Copy, Deserialize, Serialize, Debug, PartialEq, Default)]
#[serde(rename_all = "camelCase")]
pub struct Progress {
    pub completed_entries: i64,
    pub total_entries: i64,
}

impl Progress {
    /// Visible files and pending edits count. Those the server confirmed are complete.
    pub fn of(record: Option<&Record>) -> Self {
        let Some(record) = record else {
            return Self::default();
        };
        let pending = record.has_pending();
        let deleted = if record.local_known {
            record.local_deleted
        } else if record.remote_known {
            record.remote_deleted
        } else {
            true
        };
        if !pending && deleted {
            return Self::default();
        }
        Self {
            completed_entries: (record.remote_known && record.remote_revision > 0 && !pending)
                .into(),
            total_entries: 1,
        }
    }
    pub fn delta(before: Option<&Record>, after: Option<&Record>) -> Self {
        let (from, to) = (Self::of(before), Self::of(after));
        Self {
            completed_entries: to.completed_entries - from.completed_entries,
            total_entries: to.total_entries - from.total_entries,
        }
    }
    pub fn add(&mut self, other: Self) {
        self.completed_entries += other.completed_entries;
        self.total_entries += other.total_entries;
    }
}

pub fn count<'a>(records: impl IntoIterator<Item = &'a Record>) -> Progress {
    let mut total = Progress::default();
    for record in records {
        total.add(Progress::of(Some(record)));
    }
    total
}

/// A matching mutation ID is the only evidence that a draft is still queued.
/// An ordinary v3 upload additionally carries proof of its submitted envelope.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(crate) enum UploadPhase {
    QueuedV2,
    QueuedBlock,
    #[default]
    Submitted,
    UploadCommit,
}

impl UploadPhase {
    pub(crate) fn queued(self) -> bool {
        matches!(self, Self::QueuedV2 | Self::QueuedBlock)
    }
}

impl Record {
    pub(crate) const RESTORE_INTENT: &'static str = "v3RestoreIntent";
    pub(super) const DISPLACEMENT: &'static str = "v3Displacement";
    pub(super) const CHAINED_MOVE: &'static str = "v3ChainedMove";
    pub(super) const MERGE_OUTPUT: &'static str = "v3MergeOutput";
    pub(super) const DELETED_AFTER_V2: &'static str = "deletedAfterV2MutationId";
    pub(super) const QUEUED_V2: &'static str = "queuedV2MutationId";
    pub(super) const UPLOAD_COMMIT: &'static str = "uploadCommitMutationId";
    pub(super) const QUEUED_BLOCK: &'static str = "queuedBlockMutationId";

    /// Keep malformed values distinguishable from an absent restore journal.
    pub fn restore_intent(&self) -> Option<&Value> {
        self.extra.get(Self::RESTORE_INTENT)
    }

    /// Update the projected snapshot with the same payload as the atomic write.
    pub fn set_restore_intent(&mut self, request: String) {
        self.extra
            .insert(Self::RESTORE_INTENT.into(), request.into());
    }

    pub fn empty(entry_id: String) -> Self {
        Self {
            entry_id,
            remote_known: false,
            remote_path: None,
            remote_revision: 0,
            remote_v3: None,
            remote_blob_id: None,
            remote_hash: None,
            remote_deleted: true,
            remote_updated_at: 0.0,
            base_path: None,
            base_revision: 0,
            base_v3: None,
            base_blob_id: None,
            base_hash: None,
            base_deleted: true,
            local_known: false,
            local_path: None,
            local_v3: None,
            local_blob_id: None,
            local_hash: None,
            local_deleted: true,
            local_updated_at: 0.0,
            local_mtime: None,
            local_size: None,
            pending_mutation_id: None,
            pending_op: None,
            pending_status: None,
            pending_blocked_reason: None,
            pending_v3: None,
            pending_blob_id: None,
            pending_hash: None,
            pending_encrypted_metadata: None,
            pending_created_at: None,
            remote_path_key: None,
            local_path_key: None,
            extra: Map::new(),
        }
    }

    pub fn has_chained_move(&self) -> bool {
        self.extra.contains_key(Self::CHAINED_MOVE)
    }

    /// Membership in the unfinished v3 installation index, including deletions.
    pub fn has_pending_install(&self) -> bool {
        self.remote_known && self.remote_v3.is_some() && self.remote_revision > self.base_revision
    }

    /// Both queued and blocked edits protect the local base.
    pub fn is_dirty(&self) -> bool {
        self.pending_status.is_some()
    }

    pub(super) fn phase(&self) -> UploadPhase {
        if self.pending_v3.is_none() {
            if self.marked(Self::QUEUED_V2) {
                return UploadPhase::QueuedV2;
            }
        } else if self.marked(Self::QUEUED_BLOCK) {
            return UploadPhase::QueuedBlock;
        } else if self.pending_op == Some(Operation::Upsert) && self.marked(Self::UPLOAD_COMMIT) {
            return UploadPhase::UploadCommit;
        }
        UploadPhase::Submitted
    }

    pub(super) fn queue(&mut self) {
        self.extra.remove(Self::DELETED_AFTER_V2);
        self.set_phase(if self.pending_v3.is_some() {
            UploadPhase::QueuedBlock
        } else {
            UploadPhase::QueuedV2
        });
    }

    pub(super) fn set_phase(&mut self, phase: UploadPhase) {
        self.extra.remove(Self::QUEUED_V2);
        self.extra.remove(Self::QUEUED_BLOCK);
        self.extra.remove(Self::UPLOAD_COMMIT);
        let key = match phase {
            UploadPhase::QueuedV2 => Self::QUEUED_V2,
            UploadPhase::QueuedBlock => Self::QUEUED_BLOCK,
            UploadPhase::UploadCommit => Self::UPLOAD_COMMIT,
            UploadPhase::Submitted => return,
        };
        if let Some(id) = &self.pending_mutation_id {
            self.extra.insert(key.into(), id.clone().into());
        }
    }

    pub(super) fn marked(&self, key: &str) -> bool {
        self.pending_mutation_id
            .as_deref()
            .is_some_and(|id| self.extra.get(key).and_then(Value::as_str) == Some(id))
    }

    pub(super) fn queued_upsert(&self) -> bool {
        self.pending_op == Some(Operation::Upsert) && self.has_pending() && self.phase().queued()
    }

    /// A complete pending mutation. Partial pending fields are ignored.
    pub fn has_pending(&self) -> bool {
        self.is_dirty()
            && self
                .pending_mutation_id
                .as_deref()
                .is_some_and(|id| !id.is_empty())
            && self.pending_op.is_some()
            && self.pending_encrypted_metadata.is_some()
            && self.pending_created_at.is_some()
    }

    pub(super) fn normalized(mut self) -> Self {
        let visible = |known: bool, path: &Option<String>, deleted: bool| {
            path.clone()
                .filter(|path| known && !path.is_empty() && !deleted)
        };
        self.remote_path_key = visible(self.remote_known, &self.remote_path, self.remote_deleted);
        self.local_path_key = visible(self.local_known, &self.local_path, self.local_deleted);
        self
    }

    pub(super) fn clear_pending(&mut self) {
        self.set_phase(UploadPhase::Submitted);
        self.extra.remove(Self::DELETED_AFTER_V2);
        self.pending_mutation_id = None;
        self.pending_op = None;
        self.pending_status = None;
        self.pending_blocked_reason = None;
        self.pending_v3 = None;
        self.pending_blob_id = None;
        self.pending_hash = None;
        self.pending_encrypted_metadata = None;
        self.pending_created_at = None;
    }

    fn set_pending_fields(&mut self, mutation: &Mutation) {
        self.extra.remove(Self::UPLOAD_COMMIT);
        let blocked = mutation.status == Some(Status::Blocked);
        self.pending_mutation_id = Some(mutation.mutation_id.clone());
        self.pending_op = Some(mutation.op);
        self.pending_status = Some(if blocked {
            Status::Blocked
        } else {
            Status::Pending
        });
        self.pending_blocked_reason = mutation.blocked_reason.clone().filter(|_| blocked);
        self.pending_v3 = mutation.v3.clone();
        self.pending_blob_id = mutation.blob_id.clone();
        self.pending_hash = mutation.hash.clone();
        self.pending_encrypted_metadata = Some(mutation.encrypted_metadata.clone());
        self.pending_created_at = Some(mutation.created_at);
    }

    /// The pending mutation also becomes the base for the next local edit.
    pub(super) fn set_pending(&mut self, mutation: &Mutation) {
        // A displaced owner releases its remote path without changing revision.
        // Only reuse its saved path when re-queuing against that same base.
        let released_path =
            self.remote_path.is_none() && self.base_revision == mutation.base_revision;
        let use_remote = mutation.v3.is_none()
            || (self.remote_revision == mutation.base_revision && !released_path);
        if self.remote_known && use_remote {
            self.base_path.clone_from(&self.remote_path);
            self.base_deleted = self.remote_deleted;
        }
        self.base_revision = mutation.base_revision;
        self.base_v3 = mutation.base_v3.clone();
        self.base_blob_id = mutation.base_blob_id.clone();
        self.base_hash = mutation.base_hash.clone();
        if mutation.v3.is_some() && mutation.base_revision == 0 {
            self.base_path = None;
            self.base_deleted = true;
        }
        if let Some(base) = &self.base_v3 {
            self.base_deleted = base.content_ref.is_none();
        }
        self.set_pending_fields(mutation);
    }

    pub(super) fn set_local(&mut self, local: &Row) {
        self.local_known = true;
        self.local_path = local.path.clone();
        self.local_v3 = local.v3.clone();
        self.local_blob_id = local.blob_id.clone();
        self.local_hash = local.hash.clone();
        self.local_deleted = local.deleted;
        self.local_updated_at = local.updated_at;
        self.local_mtime = local.local_mtime;
        self.local_size = local.local_size;
    }

    pub(super) fn clear_local(&mut self) {
        let empty = Self::empty(String::new());
        self.local_known = false;
        self.local_path = None;
        self.local_v3 = None;
        self.local_blob_id = None;
        self.local_hash = None;
        self.local_deleted = true;
        self.local_updated_at = empty.local_updated_at;
        self.local_mtime = None;
        self.local_size = None;
    }

    pub(super) fn set_remote(&mut self, remote: &RemoteRow) {
        self.remote_known = true;
        self.remote_path = remote.path.clone();
        self.remote_revision = remote.revision;
        self.remote_v3 = remote.v3.clone();
        self.remote_blob_id = remote.blob_id.clone();
        self.remote_hash = remote.hash.clone();
        self.remote_deleted = remote.deleted;
        self.remote_updated_at = remote.updated_at;
    }

    pub(super) fn clear_remote(&mut self) {
        self.remote_known = false;
        self.remote_path = None;
        self.remote_revision = 0;
        self.remote_v3 = None;
        self.remote_blob_id = None;
        self.remote_hash = None;
        self.remote_deleted = true;
        self.remote_updated_at = 0.0;
    }

    pub(super) fn set_base(&mut self, base: &BaseRow) {
        self.base_path = base.path.clone();
        self.base_revision = base.revision;
        self.base_v3 = base.v3.clone();
        self.base_blob_id = base.blob_id.clone();
        self.base_hash = base.hash.clone();
        self.base_deleted = base.deleted;
    }

    pub(super) fn copy_remote_to_base(&mut self) {
        self.base_path = self.remote_path.clone();
        self.base_revision = self.remote_revision;
        self.base_v3 = self.remote_v3.clone();
        self.base_blob_id = self.remote_blob_id.clone();
        self.base_hash = self.remote_hash.clone();
        self.base_deleted = self.remote_deleted;
    }

    /// Install both sides of an upsert, keeping any local spelling of the path.
    pub(super) fn from_entry(entry: &EntryRow, local_path: Option<&str>) -> Self {
        let mut record = Self::empty(entry.entry_id.clone());
        let remote = RemoteRow {
            entry_id: entry.entry_id.clone(),
            path: entry.path.clone(),
            revision: entry.revision,
            v3: entry.v3.clone(),
            blob_id: entry.blob_id.clone(),
            hash: entry.hash.clone(),
            deleted: entry.deleted,
            updated_at: entry.updated_at,
        };
        record.set_remote(&remote);
        record.copy_remote_to_base();
        record.set_local(&Row {
            entry_id: entry.entry_id.clone(),
            path: local_path.map(str::to_owned).or_else(|| entry.path.clone()),
            revision: None,
            deleted: entry.deleted,
            v3: entry.v3.clone(),
            blob_id: entry.blob_id.clone(),
            hash: entry.hash.clone(),
            updated_at: entry.updated_at,
            local_mtime: entry.local_mtime,
            local_size: entry.local_size,
        });
        record
    }

    /// The record that a state snapshot describes. The base stays as given.
    pub(super) fn from_state(state: &StateInput) -> Self {
        let mut record = Self::empty(state.entry_id.clone());
        if let Some(remote) = &state.remote {
            record.set_remote(remote);
        }
        record.set_base(&state.base);
        if let Some(local) = &state.local {
            record.set_local(local);
        }
        if let Some(dirty) = &state.dirty {
            record.set_pending_fields(dirty);
        }
        record
    }
}
