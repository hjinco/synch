//! The row shapes hosts and the runtime read. Field presence follows the
//! earlier TypeScript mappers so that snapshots compare equal.

use std::cmp::Ordering;

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::{ContentFields, Mutation, Pending, Record, RevisionInfo, Row, Status};
use sync_content::{Operation, v3::Id};

#[derive(Clone, Deserialize, Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct RemoteRow {
    pub entry_id: String,
    pub path: Option<String>,
    pub revision: u64,
    #[serde(
        default,
        deserialize_with = "RevisionInfo::present",
        skip_serializing_if = "Option::is_none"
    )]
    pub v3: Option<Box<RevisionInfo>>,
    pub blob_id: Option<String>,
    pub hash: Option<String>,
    pub deleted: bool,
    pub updated_at: f64,
}

#[derive(Clone, Deserialize, Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct BaseRow {
    pub entry_id: String,
    pub path: Option<String>,
    pub revision: u64,
    #[serde(
        default,
        deserialize_with = "RevisionInfo::present",
        skip_serializing_if = "Option::is_none"
    )]
    pub v3: Option<Box<RevisionInfo>>,
    pub blob_id: Option<String>,
    pub hash: Option<String>,
    pub deleted: bool,
}

impl BaseRow {
    /// A v2 exclusion may have released the remote spelling while the
    /// installed base still owns its original local path.
    pub fn matches_live_source(&self, previous: &RemoteRow) -> bool {
        !self.deleted
            && !previous.deleted
            && self.revision > 0
            && previous.entry_id == self.entry_id
            && previous.revision == self.revision
            && previous.hash == self.hash
            && previous.v3 == self.v3
            && previous.blob_id == self.blob_id
            && (previous.path == self.path || previous.path.is_none() && self.v3.is_none())
    }
}

/// A remote row with the local timestamps, from the local side when known.
#[derive(Clone, Deserialize, Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct EntryRow {
    pub entry_id: String,
    pub path: Option<String>,
    pub revision: u64,
    #[serde(
        default,
        deserialize_with = "RevisionInfo::present",
        skip_serializing_if = "Option::is_none"
    )]
    pub v3: Option<Box<RevisionInfo>>,
    pub blob_id: Option<String>,
    pub hash: Option<String>,
    pub deleted: bool,
    pub updated_at: f64,
    pub local_mtime: Option<f64>,
    pub local_size: Option<f64>,
}

#[derive(Clone, Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(any(test, feature = "test-support"), derive(Deserialize))]
pub struct PendingRow {
    /// A local edit queued behind an acknowledgement, never dispatched.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub(crate) queued_block: bool,
    /// Only a matching local marker proves this v2 edit is still unsent.
    #[serde(skip)]
    pub(crate) queued_v2: bool,
    /// An explicit local deletion observed while awaiting a v2 acknowledgement.
    #[serde(skip)]
    pub(crate) deleted_after_v2: bool,
    /// Internal snapshot guard stored in the entry's extra fields.
    #[serde(skip)]
    pub(crate) upload_attempt: Option<Value>,
    /// A conditional merge that might have reached the working copy.
    #[serde(skip)]
    pub(crate) merge_output: Option<Value>,
    /// A move out of the way of a newer revision of a different file.
    #[serde(skip)]
    pub(crate) displacement: Option<Box<Value>>,
    pub mutation_id: String,
    pub entry_id: String,
    pub op: Operation,
    pub base_revision: u64,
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
    #[serde(
        default,
        deserialize_with = "RevisionInfo::present",
        skip_serializing_if = "Option::is_none"
    )]
    pub base_v3: Option<Box<RevisionInfo>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub base_blob_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub base_hash: Option<String>,
    #[serde(flatten, skip_serializing_if = "Option::is_none")]
    pub blocked: Option<BlockedRow>,
}

#[derive(Clone, Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(any(test, feature = "test-support"), derive(Deserialize))]
pub struct BlockedRow {
    pub status: Status,
    pub blocked_reason: Option<String>,
}

#[derive(Clone, Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(any(test, feature = "test-support"), derive(Deserialize))]
pub struct StateRow {
    #[serde(skip)]
    pub(crate) chained_move: Option<Box<Value>>,
    pub entry_id: String,
    pub remote: Option<RemoteRow>,
    pub base: BaseRow,
    pub local: Option<Row>,
    pub dirty: Option<PendingRow>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum UploadPhase {
    Planning,
    Sending,
    Committing,
}

impl PendingRow {
    pub fn displacing(&self) -> bool {
        self.displacement.is_some()
    }

    /// Whether the current v3 edit has not yet been dispatched.
    pub fn queued_block(&self) -> bool {
        self.queued_block
    }

    /// Keep the post-dispatch snapshot in sync with the metadata request.
    pub fn dispatch_metadata(&mut self, mutation: Id, created_at: f64) {
        self.queued_block = false;
        self.mutation_id = mutation.to_string();
        self.created_at = created_at;
    }

    pub fn queued_v2(&self) -> bool {
        self.queued_v2
    }

    pub fn deleted_after_v2(&self) -> bool {
        self.deleted_after_v2
    }

    pub fn upload_attempt(&self) -> Option<&Value> {
        self.upload_attempt.as_ref()
    }

    pub fn upload_phase(&self) -> Option<UploadPhase> {
        serde_json::from_value(self.upload_attempt.as_ref()?["phase"].clone()).ok()
    }

    /// Project an edit back into the queue after resolving its prior attempt.
    pub fn reopen(&mut self) {
        self.queued_block = true;
        self.upload_attempt = None;
    }
}

impl StateRow {
    pub fn committing(&self) -> bool {
        self.dirty.as_ref().and_then(|p| p.upload_phase()) == Some(UploadPhase::Committing)
    }

    pub fn sending(&self) -> bool {
        self.dirty.as_ref().and_then(|p| p.upload_phase()) == Some(UploadPhase::Sending)
    }

    pub fn upload_id(&self) -> Result<Id, &'static str> {
        self.dirty
            .as_ref()
            .ok_or("Missing upload attempt")?
            .mutation_id
            .parse()
    }

    // A replay and an intervening scan must agree on the same file name
    // even when the final entry transaction has not committed.
    pub fn conflict_path(&self) -> Option<String> {
        self.conflict_path_for(self.remote.as_ref()?)
    }

    pub fn conflict_path_for(&self, remote: &RemoteRow) -> Option<String> {
        self.numbered_conflict(remote, 1)
    }

    /// A displacement can find even its own previous conflict name occupied
    /// after an interrupted copy. Derive each name only from the moved file.
    pub fn displacement_path(&self, slot: u32) -> Option<String> {
        if slot == 0 {
            self.base.path.clone()
        } else {
            let path = match &self.remote {
                Some(remote) => remote.path.as_deref()?,
                None => self.local.as_ref()?.live_path()?,
            };
            self.conflict_at(path, slot)
        }
    }

    pub fn pending_displacement_path(&self) -> Option<String> {
        let marker = self.dirty.as_ref()?.displacement.as_deref()?;
        self.displacement_path(marker["slot"].as_u64()?.try_into().ok()?)
    }

    fn numbered_conflict(&self, remote: &RemoteRow, slot: u32) -> Option<String> {
        let path = if remote.deleted {
            self.local.as_ref()?.path.as_deref()?
        } else {
            remote.path.as_deref()?
        };
        self.conflict_at(path, slot)
    }

    fn conflict_at(&self, path: &str, slot: u32) -> Option<String> {
        let mutation = self
            .dirty
            .as_ref()?
            .mutation_id
            .parse::<sync_content::v3::Id>()
            .ok()?;
        Some(Self::conflict_name(path, mutation, slot))
    }

    /// Published duplicates use the stable entry ID instead of a device's mutation ID.
    pub fn conflict_name(path: &str, mutation: sync_content::v3::Id, slot: u32) -> String {
        let (stem, ext) = path
            .rsplit_once('.')
            .filter(|(_, e)| !e.contains('/'))
            .map_or((path, String::new()), |(s, e)| (s, format!(".{e}")));
        if slot == 1 {
            format!("{stem} (conflict {mutation}){ext}")
        } else {
            format!("{stem} (conflict {mutation} {slot}){ext}")
        }
    }
}

/// A snapshot written back as a whole record.
#[derive(Clone, Deserialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct StateInput {
    pub entry_id: String,
    pub remote: Option<RemoteRow>,
    pub base: BaseRow,
    pub local: Option<Row>,
    pub dirty: Option<Mutation>,
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(Deserialize, PartialEq))]
pub struct ReconcileState {
    pub entry_id: String,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub base_is_v3: bool,
    pub remote: Option<RemoteRow>,
    pub local: Option<Row>,
    pub dirty: Option<PendingRow>,
}

impl From<PendingRow> for Pending {
    fn from(p: PendingRow) -> Self {
        Self {
            entry_id: p.entry_id,
            op: p.op,
            base_revision: p.base_revision,
            v3: p.v3,
            blob_id: p.blob_id,
            hash: p.hash,
            encrypted_metadata: p.encrypted_metadata,
        }
    }
}
impl From<RemoteRow> for EntryRow {
    fn from(r: RemoteRow) -> Self {
        Self {
            entry_id: r.entry_id,
            path: r.path,
            revision: r.revision,
            v3: r.v3,
            blob_id: r.blob_id,
            hash: r.hash,
            deleted: r.deleted,
            updated_at: r.updated_at,
            local_mtime: None,
            local_size: None,
        }
    }
}
impl From<PendingRow> for Mutation {
    fn from(row: PendingRow) -> Self {
        let blocked = row.blocked;
        Self {
            mutation_id: row.mutation_id,
            entry_id: row.entry_id,
            op: row.op,
            base_revision: row.base_revision,
            base_v3: row.base_v3,
            base_blob_id: row.base_blob_id,
            base_hash: row.base_hash,
            v3: row.v3,
            blob_id: row.blob_id,
            hash: row.hash,
            encrypted_metadata: row.encrypted_metadata,
            created_at: row.created_at,
            status: blocked.as_ref().map(|b| b.status),
            blocked_reason: blocked.and_then(|b| b.blocked_reason),
        }
    }
}

impl From<StateRow> for StateInput {
    fn from(row: StateRow) -> Self {
        Self {
            entry_id: row.entry_id,
            remote: row.remote,
            base: row.base,
            local: row.local,
            dirty: row.dirty.map(Into::into),
        }
    }
}

impl EntryRow {
    pub fn content_fields(&self) -> ContentFields<'_> {
        ContentFields {
            v3: self.v3.as_deref(),
            blob_id: self.blob_id.as_deref(),
            hash: self.hash.as_deref(),
        }
    }
}

impl From<EntryRow> for Row {
    fn from(row: EntryRow) -> Self {
        Self {
            entry_id: row.entry_id,
            path: row.path,
            revision: Some(row.revision),
            v3: row.v3,
            blob_id: row.blob_id,
            hash: row.hash,
            deleted: row.deleted,
            updated_at: row.updated_at,
            local_mtime: row.local_mtime,
            local_size: row.local_size,
        }
    }
}

impl From<RemoteRow> for Row {
    fn from(row: RemoteRow) -> Self {
        EntryRow::from(row).into()
    }
}

impl Record {
    pub fn remote(&self) -> Option<RemoteRow> {
        self.remote_known.then(|| RemoteRow {
            entry_id: self.entry_id.clone(),
            path: self.remote_path.clone(),
            revision: self.remote_revision,
            v3: self.remote_v3.clone(),
            blob_id: self.remote_blob_id.clone(),
            hash: self.remote_hash.clone(),
            deleted: self.remote_deleted,
            updated_at: self.remote_updated_at,
        })
    }

    pub fn local(&self) -> Option<Row> {
        self.local_known.then(|| Row {
            entry_id: self.entry_id.clone(),
            path: self.local_path.clone(),
            revision: None,
            deleted: self.local_deleted,
            v3: self.local_v3.clone(),
            blob_id: self.local_blob_id.clone(),
            hash: self.local_hash.clone(),
            updated_at: self.local_updated_at,
            local_mtime: self.local_mtime,
            local_size: self.local_size,
        })
    }

    pub fn base(&self) -> BaseRow {
        BaseRow {
            entry_id: self.entry_id.clone(),
            path: self.base_path.clone(),
            revision: self.base_revision,
            v3: self.base_v3.clone(),
            blob_id: self.base_blob_id.clone(),
            hash: self.base_hash.clone(),
            deleted: self.base_deleted,
        }
    }

    pub fn pending(&self) -> Option<PendingRow> {
        if !self.has_pending() {
            return None;
        }
        let status = self.pending_status?;
        Some(PendingRow {
            upload_attempt: self.extra.get(Record::UPLOAD_ATTEMPT).cloned(),
            displacement: self.extra.get(Record::DISPLACEMENT).cloned().map(Box::new),
            merge_output: self.extra.get(Record::MERGE_OUTPUT).cloned(),
            deleted_after_v2: self
                .extra
                .get(Record::DELETED_AFTER_V2)
                .and_then(Value::as_str)
                == self.pending_mutation_id.as_deref(),
            queued_v2: self.extra.get(Record::QUEUED_V2).and_then(Value::as_str)
                == self.pending_mutation_id.as_deref(),
            queued_block: self.extra.get(Record::QUEUED_BLOCK).and_then(Value::as_str)
                == self.pending_mutation_id.as_deref(),
            mutation_id: self.pending_mutation_id.clone()?,
            entry_id: self.entry_id.clone(),
            op: self.pending_op?,
            base_revision: self.pending_base_revision?,
            v3: self.pending_v3.clone(),
            blob_id: self.pending_blob_id.clone(),
            hash: self.pending_hash.clone(),
            encrypted_metadata: self.pending_encrypted_metadata.clone()?,
            created_at: self.pending_created_at?,
            base_v3: self.pending_base_v3.clone(),
            base_blob_id: self.pending_base_blob_id.clone(),
            base_hash: self.pending_base_hash.clone(),
            blocked: (status == Status::Blocked).then(|| BlockedRow {
                status,
                blocked_reason: self.pending_blocked_reason.clone(),
            }),
        })
    }

    /// The local side wins when known. Absent when neither side is known.
    pub fn entry(&self) -> Option<EntryRow> {
        let local = self.local_known;
        if !local && !self.remote_known {
            return None;
        }
        let pick = |local_value: &Option<String>, remote_value: &Option<String>| {
            if local { local_value } else { remote_value }.clone()
        };
        Some(EntryRow {
            entry_id: self.entry_id.clone(),
            path: pick(&self.local_path, &self.remote_path),
            revision: if self.remote_known {
                self.remote_revision
            } else {
                0
            },
            v3: if local {
                &self.local_v3
            } else {
                &self.remote_v3
            }
            .clone(),
            blob_id: pick(&self.local_blob_id, &self.remote_blob_id),
            hash: pick(&self.local_hash, &self.remote_hash),
            deleted: if local {
                self.local_deleted
            } else {
                self.remote_deleted
            },
            updated_at: if local {
                self.local_updated_at
            } else {
                self.remote_updated_at
            },
            local_mtime: self.local_mtime.filter(|_| local),
            local_size: self.local_size.filter(|_| local),
        })
    }

    pub fn state(&self) -> StateRow {
        StateRow {
            chained_move: self.extra.get(Record::CHAINED_MOVE).cloned().map(Box::new),
            entry_id: self.entry_id.clone(),
            remote: self.remote(),
            base: self.base(),
            local: self.local(),
            dirty: self.pending(),
        }
    }

    pub fn reconcile_state(&self) -> ReconcileState {
        ReconcileState {
            entry_id: self.entry_id.clone(),
            base_is_v3: self.base_v3.is_some(),
            remote: self.remote(),
            local: self.local(),
            dirty: self.pending(),
        }
    }
}

/// Oldest first, then by entry ID in code unit order.
pub fn sort_by_update<T>(rows: &mut [T], key: impl Fn(&T) -> (f64, &str)) {
    rows.sort_by(|a, b| {
        let ((at, a), (bt, b)) = (key(a), key(b));
        at.partial_cmp(&bt)
            .unwrap_or(Ordering::Equal)
            .then_with(|| a.cmp(b))
    });
}

/// Compares a stored snapshot with the one a write was prepared from.
/// Numbers compare by value because JSON may change their representation.
pub fn same_snapshot(current: Option<&Record>, expected: &Value) -> bool {
    match current {
        None => expected.is_null(),
        Some(record) => {
            serde_json::to_value(record.state()).is_ok_and(|state| same(&state, expected))
        }
    }
}

fn same(a: &Value, b: &Value) -> bool {
    match (a, b) {
        (Value::Number(a), Value::Number(b)) => a.as_f64() == b.as_f64(),
        (Value::Object(a), Value::Object(b)) => {
            a.len() == b.len()
                && a.iter()
                    .all(|(key, value)| b.get(key).is_some_and(|other| same(value, other)))
        }
        (Value::Array(a), Value::Array(b)) => {
            a.len() == b.len() && a.iter().zip(b).all(|(a, b)| same(a, b))
        }
        _ => a == b,
    }
}
