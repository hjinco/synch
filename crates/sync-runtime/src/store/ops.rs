//! Store writes. Each operation names the records it reads, then decides
//! all writes from them in one synchronous step.

use std::collections::HashMap;

use serde::{Deserialize, Deserializer};
use serde_json::Value;

use super::{
    Invalid, Lookup, Reads, Writes,
    record::{Mutation, Progress, Record},
    rows::{EntryRow, RemoteRow, StateInput, StateRow, same_snapshot},
};
use crate::mutation::Row;

/// Distinguishes an absent field from an explicit `null`.
fn present<'de, D: Deserializer<'de>, T: Deserialize<'de>>(
    deserializer: D,
) -> Result<Option<Option<T>>, D::Error> {
    Option::<T>::deserialize(deserializer).map(Some)
}

/// One reconciliation change. An absent `dirty` keeps the pending mutation.
/// `null` clears it.
#[derive(Default, Deserialize, Debug)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(serde::Serialize))]
pub struct Reconcile {
    pub entry_id: String,
    #[serde(default)]
    pub local: Option<Row>,
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    pub dirty: Option<Option<Mutation>>,
    #[serde(default)]
    pub clear_dirty: bool,
    #[serde(default)]
    pub delete_entry: bool,
    #[serde(default)]
    pub require_base_blob: bool,
}

/// Scans, watcher events, uploads and recovery share this mapping.
/// A missing dirty edit preserves the pending mutation unless clear_dirty is set.
impl From<&crate::mutation::Update> for Reconcile {
    fn from(update: &crate::mutation::Update) -> Self {
        Self {
            entry_id: update.entry_id.clone(),
            local: update.local.clone(),
            dirty: update.dirty.as_ref().map(|d| Some(Mutation::from(d))),
            clear_dirty: update.clear_dirty,
            delete_entry: update.delete_entry,
            require_base_blob: update.require_base_blob.unwrap_or_default(),
        }
    }
}

#[derive(Deserialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct PushWrite {
    /// The snapshot the write was prepared from, or `null` for a new entry.
    #[serde(deserialize_with = "Expected::from_host")]
    expected: Expected,
    pub next: StateInput,
    /// The host holds the bytes. The plan only selects which ones to write.
    pub blob: bool,
}

/// Host callers provide an exact JSON snapshot (including field presence). Rust
/// callers retain the typed projection of the same fields through the write.
#[derive(Debug)]
enum Expected {
    Observed(Option<Box<StateRow>>),
    Host(Value),
}

impl Expected {
    fn from_host<'de, D: Deserializer<'de>>(de: D) -> Result<Self, D::Error> {
        Value::deserialize(de).map(Self::Host)
    }

    fn matches(&self, record: Option<&Record>) -> bool {
        match self {
            Self::Host(value) => same_snapshot(record, value),
            Self::Observed(state) => record.map(Record::state).as_ref() == state.as_deref(),
        }
    }

    fn held_path(&self) -> Option<&str> {
        match self {
            Self::Observed(state) => state
                .as_ref()?
                .remote
                .as_ref()
                .filter(|r| !r.deleted)?
                .path
                .as_deref(),
            Self::Host(value) => {
                let remote = &value["remote"];
                (remote["deleted"] == false)
                    .then(|| remote["path"].as_str())
                    .flatten()
            }
        }
    }
}

impl PushWrite {
    pub(crate) fn observed(expected: Option<StateRow>, next: StateInput, blob: bool) -> Self {
        Self {
            expected: Expected::Observed(expected.map(Box::new)),
            next,
            blob,
        }
    }

    // The expected snapshot is checked inside the transaction. An unchanged
    // live path already belongs to this entry and needs no additional lookup.
    fn claimed_path(&self) -> Option<&str> {
        let remote = self.next.remote.as_ref()?;
        let path = remote
            .path
            .as_deref()
            .filter(|p| !remote.deleted && !p.is_empty())?;
        (self.expected.held_path() != Some(path)).then_some(path)
    }
}

#[derive(Deserialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Deferred {
    pub entry_id: String,
    pub path: String,
    pub revision: u64,
}

#[derive(Deserialize, Debug)]
#[serde(rename_all = "camelCase")]
pub enum Op {
    /// Later changes to an entry see earlier ones.
    Reconcile(Vec<Reconcile>),
    /// Writes nothing unless every snapshot is unchanged.
    CommitPush(Vec<PushWrite>),
    /// Restore a pull group while its coordinator locks are held.
    #[serde(skip)]
    Restore(Vec<(String, Option<Record>)>),
    Ensure(String),
    ApplyRemote(RemoteRow),
    /// A skipped pull records the revision but cannot displace another path owner.
    #[serde(skip)]
    RecordSkipped(RemoteRow),
    ClearRemote(String),
    ApplyLocal(Row),
    ClearLocal(String),
    /// Replaces the record. The local side keeps `local_path` when given.
    #[serde(rename_all = "camelCase")]
    Upsert {
        entry: EntryRow,
        local_path: Option<String>,
        /// Include the supplied merge base in the same transaction.
        #[serde(skip)]
        with_blob: bool,
    },
    Delete(String),
    #[serde(rename_all = "camelCase")]
    MarkDirty {
        mutation: Mutation,
        #[serde(default)]
        require_base_blob: bool,
    },
    Unblock(String),
    ClearMutation(String),
    MarkClean(String),
    /// A deferred move releases the remote path it no longer occupies.
    Defer(Vec<Deferred>),
}

/// Records as read, and as they will be written.
struct Draft {
    order: Vec<String>,
    before: HashMap<String, Option<Record>>,
    after: HashMap<String, Option<Record>>,
}

impl Draft {
    fn new(rows: Vec<Vec<Record>>) -> Self {
        let mut draft = Self {
            order: Vec::new(),
            before: HashMap::new(),
            after: HashMap::new(),
        };
        for record in rows.into_iter().flatten() {
            if !draft.before.contains_key(&record.entry_id) {
                draft.order.push(record.entry_id.clone());
                draft
                    .after
                    .insert(record.entry_id.clone(), Some(record.clone()));
                draft.before.insert(record.entry_id.clone(), Some(record));
            }
        }
        draft
    }

    fn get(&self, id: &str) -> Option<&Record> {
        self.after.get(id).and_then(Option::as_ref)
    }

    fn set(&mut self, id: &str, record: Option<Record>) {
        if !self.before.contains_key(id) {
            self.order.push(id.to_owned());
            self.before.insert(id.to_owned(), None);
        }
        self.after
            .insert(id.to_owned(), record.map(Record::normalized));
    }

    /// Changes the record, creating it when absent.
    fn update(&mut self, id: &str, change: impl FnOnce(&mut Record)) {
        let mut record = self
            .get(id)
            .cloned()
            .unwrap_or_else(|| Record::empty(id.to_owned()));
        change(&mut record);
        self.set(id, Some(record));
    }

    fn apply_remote(&mut self, row: &RemoteRow) {
        self.update(&row.entry_id, |record| {
            record.set_remote(row);
            if !record.dirty {
                record.copy_remote_to_base();
            }
        });
    }

    // A rename or restore can be acknowledged before the former owner's
    // pending move or delete. Release only its remote index claim. Its base,
    // revision and queued mutation are still needed for targeted recovery.
    fn release_displaced_paths(&mut self, writes: &[PushWrite]) {
        for (id, previous) in &self.before {
            let Some(record) = previous else { continue };
            let Some(path) = record.remote_path_key.as_deref() else {
                continue;
            };
            if !record.dirty
                || !record.local_known
                || record.local_path_key.as_deref() == Some(path)
            {
                continue;
            }
            // A batch can swap paths. Never replace an accepted row with its old snapshot.
            if writes.iter().any(|w| w.next.entry_id == *id)
                || !writes.iter().any(|w| w.claimed_path() == Some(path))
            {
                continue;
            }
            let mut displaced = record.clone();
            displaced.remote_path = None;
            self.after.insert(id.clone(), Some(displaced.normalized()));
        }
    }

    /// Releases each unique path a write claims from an earlier owner first.
    fn finish(self, blobs: Vec<usize>) -> Writes {
        let Self {
            order,
            before,
            mut after,
        } = self;
        let mut writes = Writes {
            blobs,
            ..Writes::default()
        };
        let mut claimed: Vec<String> = Vec::new();
        for id in &order {
            let (Some(Some(next)), previous) = (after.get(id), before[id].as_ref()) else {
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
                if let Some(key) = key.as_ref().filter(|key| Some(*key) != old) {
                    claimed.push(key.clone());
                }
            }
        }
        for id in &order {
            let previous = before[id].as_ref();
            let next = after.get(id).and_then(Option::as_ref);
            if previous == next {
                continue;
            }
            writes.progress.add(Progress::delta(previous, next));
            let Some(previous) = previous else { continue };
            let releases = [&previous.local_path_key, &previous.remote_path_key]
                .into_iter()
                .flatten()
                .any(|key| claimed.contains(key));
            if next.is_none() || releases {
                writes.remove.push(id.clone());
            }
        }
        for id in &order {
            let changed = after.get(id).and_then(Option::as_ref) != before[id].as_ref();
            if let Some(Some(record)) = after.remove(id).filter(|_| changed) {
                writes.put.push(record);
            }
        }
        writes
    }
}

pub struct Plan(Op);

impl Plan {
    pub fn new(op: Op) -> Self {
        Self(op)
    }

    pub fn reads(&self) -> Reads {
        let mut reads = Reads {
            op: self.name(),
            ..Reads::default()
        };
        let mut entry = |lookup: Lookup| {
            if !reads.entries.contains(&lookup) {
                reads.entries.push(lookup);
            }
        };
        let id = |id: &str| Lookup::Id(id.to_owned());
        match &self.0 {
            Op::Reconcile(updates) => updates.iter().for_each(|u| entry(id(&u.entry_id))),
            Op::Restore(rows) => rows.iter().for_each(|(key, _)| entry(id(key))),
            Op::CommitPush(writes) => {
                for write in writes {
                    entry(id(&write.next.entry_id));
                    if let Some(path) = write.claimed_path() {
                        entry(Lookup::RemotePath(path.to_owned()));
                    }
                }
            }
            Op::Defer(files) => files.iter().for_each(|f| entry(id(&f.entry_id))),
            Op::Ensure(entry_id)
            | Op::ClearRemote(entry_id)
            | Op::ClearLocal(entry_id)
            | Op::Delete(entry_id)
            | Op::MarkClean(entry_id) => entry(id(entry_id)),
            Op::ApplyRemote(row) => entry(id(&row.entry_id)),
            Op::RecordSkipped(row) => {
                entry(id(&row.entry_id));
                if !row.deleted
                    && let Some(path) = &row.path
                {
                    entry(Lookup::RemotePath(path.clone()));
                }
            }
            Op::ApplyLocal(row) => entry(id(&row.entry_id)),
            Op::Upsert { entry: row, .. } => entry(id(&row.entry_id)),
            Op::MarkDirty { mutation, .. } => entry(id(&mutation.entry_id)),
            Op::Unblock(reason) => entry(Lookup::Blocked(reason.clone())),
            Op::ClearMutation(mutation_id) => entry(Lookup::MutationId(mutation_id.clone())),
        }
        for base in self.required().into_iter().filter_map(Mutation::base_blob) {
            if !reads.blobs.iter().any(|known| known == base) {
                reads.blobs.push(base.to_owned());
            }
        }
        reads
    }

    fn name(&self) -> &'static str {
        match &self.0 {
            Op::Reconcile(_) => "reconcile",
            Op::CommitPush(_) => "commitPush",
            Op::Restore(_) => "restore",
            Op::Ensure(_) => "ensure",
            Op::ApplyRemote(_) | Op::RecordSkipped(_) => "applyRemote",
            Op::ClearRemote(_) => "clearRemote",
            Op::ApplyLocal(_) => "applyLocal",
            Op::ClearLocal(_) => "clearLocal",
            Op::Upsert { .. } => "upsert",
            Op::Delete(_) => "delete",
            Op::MarkDirty { .. } => "markDirty",
            Op::Unblock(_) => "unblock",
            Op::ClearMutation(_) => "clearMutation",
            Op::MarkClean(_) => "markClean",
            Op::Defer(_) => "defer",
        }
    }

    /// Mutations whose cached base must exist with the expected hash.
    fn required(&self) -> Vec<&Mutation> {
        let mutations: Vec<&Mutation> = match &self.0 {
            Op::Reconcile(updates) => updates
                .iter()
                .filter(|u| u.require_base_blob && !u.delete_entry)
                .filter_map(|u| u.dirty.as_ref().and_then(Option::as_ref))
                .collect(),
            Op::MarkDirty {
                mutation,
                require_base_blob: true,
            } => vec![mutation],
            _ => vec![],
        };
        mutations
            .into_iter()
            .filter(|m| m.base_blob().is_some())
            .collect()
    }

    fn check_bases(&self, reads: &Reads, hashes: Vec<Option<String>>) -> Result<(), Invalid> {
        let hashes: HashMap<&str, Option<String>> =
            reads.blobs.iter().map(String::as_str).zip(hashes).collect();
        for mutation in self.required() {
            let Some(id) = mutation.base_blob() else {
                continue;
            };
            if hashes.get(id).cloned().flatten() != mutation.base_hash {
                return Err(Invalid(format!(
                    "Dirty entry {} requires cached base blob {id}.",
                    mutation.entry_id
                )));
            }
        }
        Ok(())
    }

    /// `entries` and `blob_hashes` follow [`Self::reads`]. A missing blob and
    /// a blob without a hash are both `None`. `None` means write nothing.
    pub fn decide(
        &self,
        entries: Vec<Vec<Record>>,
        blob_hashes: Vec<Option<String>>,
    ) -> Result<Option<Writes>, Invalid> {
        let reads = self.reads();
        if entries.len() != reads.entries.len() || blob_hashes.len() != reads.blobs.len() {
            return Err(Invalid("Store returned the wrong number of rows.".into()));
        }
        self.check_bases(&reads, blob_hashes)?;
        let mut draft = Draft::new(entries);
        let mut blobs = Vec::new();
        match &self.0 {
            Op::Reconcile(updates) => {
                for update in updates {
                    if update.delete_entry {
                        draft.set(&update.entry_id, None);
                        continue;
                    }
                    draft.update(&update.entry_id, |record| {
                        match &update.dirty {
                            Some(Some(mutation)) => record.set_pending(mutation),
                            Some(None) => record.clear_pending(),
                            None if update.clear_dirty => record.clear_pending(),
                            None => {}
                        }
                        if let Some(local) = &update.local {
                            record.set_local(local);
                        }
                    });
                }
            }
            Op::CommitPush(writes) => {
                for (index, write) in writes.iter().enumerate() {
                    let current = draft.get(&write.next.entry_id);
                    if !write.expected.matches(current) {
                        return Ok(None);
                    }
                    let mut record = Record::from_state(&write.next);
                    // A push acknowledges sync state. Other host fields can
                    // change independently after the snapshot was read.
                    if let Some(current) = current {
                        record.extra.clone_from(&current.extra);
                    }
                    draft.set(&write.next.entry_id, Some(record));
                    if write.blob {
                        blobs.push(index);
                    }
                }
                draft.release_displaced_paths(writes);
            }
            Op::Restore(rows) => {
                for (id, record) in rows {
                    draft.set(id, record.clone());
                }
            }
            Op::Ensure(id) => {
                if draft.get(id).is_none() {
                    draft.set(id, Some(Record::empty(id.clone())));
                }
            }
            Op::ApplyRemote(row) => draft.apply_remote(row),
            Op::RecordSkipped(row) => {
                // Check ownership in the same transaction as the write. Only this
                // entry is locked for rollback, so leave the other entry intact.
                if !row.deleted
                    && row.path.is_some()
                    && draft.before.values().flatten().any(|other| {
                        other.entry_id != row.entry_id && other.remote_path_key == row.path
                    })
                {
                    draft.apply_remote(&RemoteRow {
                        path: None,
                        ..row.clone()
                    });
                } else {
                    draft.apply_remote(row);
                }
            }
            Op::ClearRemote(id) => {
                if let Some(mut record) = draft.get(id).cloned() {
                    let keep = record.local_known || record.dirty;
                    record.clear_remote();
                    draft.set(id, keep.then_some(record));
                }
            }
            Op::ApplyLocal(row) => draft.update(&row.entry_id, |record| record.set_local(row)),
            Op::ClearLocal(id) => {
                if let Some(mut record) = draft.get(id).cloned() {
                    let keep = record.remote_known || record.dirty;
                    record.clear_local();
                    draft.set(id, keep.then_some(record));
                }
            }
            Op::Upsert {
                entry,
                local_path,
                with_blob,
            } => {
                if *with_blob {
                    blobs.push(0);
                }
                let mut record = Record::empty(entry.entry_id.clone());
                let remote = RemoteRow {
                    entry_id: entry.entry_id.clone(),
                    path: entry.path.clone(),
                    revision: entry.revision,
                    blob_id: entry.blob_id.clone(),
                    hash: entry.hash.clone(),
                    deleted: entry.deleted,
                    updated_at: entry.updated_at,
                };
                record.set_remote(&remote);
                record.copy_remote_to_base();
                record.set_local(&Row {
                    entry_id: entry.entry_id.clone(),
                    path: local_path.clone().or_else(|| entry.path.clone()),
                    revision: None,
                    deleted: entry.deleted,
                    blob_id: entry.blob_id.clone(),
                    hash: entry.hash.clone(),
                    updated_at: entry.updated_at,
                    local_mtime: entry.local_mtime,
                    local_size: entry.local_size,
                });
                draft.set(&entry.entry_id, Some(record));
            }
            Op::Delete(id) => draft.set(id, None),
            Op::MarkDirty { mutation, .. } => {
                draft.update(&mutation.entry_id, |record| record.set_pending(mutation))
            }
            Op::Unblock(_) => {
                for id in draft.order.clone() {
                    if let Some(mut record) = draft.get(&id).cloned() {
                        record.unblock();
                        draft.set(&id, Some(record));
                    }
                }
            }
            Op::ClearMutation(_) | Op::MarkClean(_) => {
                for id in draft.order.clone() {
                    if let Some(mut record) = draft.get(&id).cloned() {
                        record.clear_pending();
                        draft.set(&id, Some(record));
                    }
                }
            }
            Op::Defer(files) => {
                for file in files {
                    let Some(record) = draft.get(&file.entry_id) else {
                        continue;
                    };
                    let moved = record
                        .remote_path_key
                        .as_deref()
                        .is_some_and(|key| key != file.path)
                        && record.remote_revision < file.revision;
                    if moved {
                        let mut record = record.clone();
                        record.remote_path = None;
                        draft.set(&file.entry_id, Some(record));
                    }
                }
            }
        }
        Ok(Some(draft.finish(blobs)))
    }
}
