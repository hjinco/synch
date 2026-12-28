//! Store writes. Each operation names the records it reads, then decides
//! all writes from them in one synchronous step.

use std::{
    borrow::Cow,
    collections::{HashMap, HashSet},
    sync::Arc,
};

use serde::Deserialize;

use super::{
    Invalid, Lookup, Reads, Writes,
    record::{Mutation, Progress, Record},
    rows::{EntryRow, RemoteRow},
};
use crate::Row;

mod cancellations;
mod commit_push;
pub(crate) mod moves;
mod reconcile;
pub use cancellations::upload_cancellations;
pub use commit_push::PushWrite;
pub use reconcile::{EditPolicy, Reconcile};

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
    /// Retire unsent markers atomically before handing a v2 batch to transport.
    #[serde(skip)]
    DispatchV2(Vec<(String, String)>),
    /// The upgrade lookup confirmed this explicitly deleted create never committed.
    #[serde(skip)]
    CancelV2Create(Box<super::StateRow>),
    #[serde(skip)]
    FollowV2 {
        entry: String,
        mutation: String,
        deleted: bool,
    },
    #[serde(skip)]
    ObservedMoves {
        vault: sync_content::v3::Id,
        edit: moves::MoveEdit,
    },
    #[serde(skip)]
    ConfirmUploadCancellation {
        vault: sync_content::v3::Id,
        transfer: sync_content::v3::Id,
    },
    /// A restore has no local upload. Keep its request outside the push queue.
    #[serde(skip)]
    RestoreIntent {
        observed: Box<Record>,
        request: Option<String>,
    },
    /// Restore a pull group while its coordinator locks are held.
    #[serde(skip)]
    Restore(Vec<(String, Option<Record>)>),
    /// Retract one failed conditional publication without changing its
    /// edit base, pending mutation, or any fields owned by the host.
    #[serde(skip)]
    RestoreSource {
        observed: Box<super::StateRow>,
        previous: Box<RemoteRow>,
        /// A separately queued create holding the old local name. Compare
        /// the exact row under the transaction and never modify it.
        source_draft: Option<Box<Record>>,
    },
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
    ClearMutation(String),
    MarkClean(String),
    /// A deferred move releases the remote path it no longer occupies.
    Defer(Vec<Deferred>),
}

/// Records as read, and as they will be written.
struct Draft {
    order: Vec<String>,
    before: HashMap<String, Option<Record>>,
    // Only explicit changes. A missing key still reads from before,
    // while an explicit None records a deletion.
    after: HashMap<String, Option<Record>>,
}

impl Draft {
    fn new(rows: Vec<Vec<Record>>) -> Self {
        let mut draft = Self {
            order: Vec::with_capacity(rows.len()),
            before: HashMap::with_capacity(rows.len()),
            after: HashMap::with_capacity(rows.len()),
        };
        for record in rows.into_iter().flatten() {
            if !draft.before.contains_key(&record.entry_id) {
                draft.order.push(record.entry_id.clone());
                draft.before.insert(record.entry_id.clone(), Some(record));
            }
        }
        draft
    }

    fn get(&self, id: &str) -> Option<&Record> {
        self.after
            .get(id)
            .or_else(|| self.before.get(id))
            .and_then(Option::as_ref)
    }

    fn set(&mut self, id: &str, record: Option<Record>) {
        if !self.before.contains_key(id) {
            self.order.push(id.to_owned());
            self.before.insert(id.to_owned(), None);
        }
        let mut record = record.map(Record::normalized);
        if let Some(next) = &mut record {
            for key in [Record::QUEUED_V2, Record::DELETED_AFTER_V2] {
                if next.extra.get(key).is_some_and(|id| {
                    id.as_str() != next.pending_mutation_id.as_deref() || next.has_v3()
                }) {
                    next.extra.remove(key);
                }
            }
        }
        if let Some(next) = &mut record
            && next.extra.contains_key(Record::DISPLACEMENT)
            && (!next.has_pending()
                || self
                    .get(id)
                    .is_none_or(|old| old.pending_mutation_id != next.pending_mutation_id))
        {
            next.extra.remove(Record::DISPLACEMENT);
        }
        if let Some(next) = &mut record
            && next.extra.contains_key(Record::MERGE_OUTPUT)
            && next.state().merge_output().is_none()
        {
            next.extra.remove(Record::MERGE_OUTPUT);
        }
        if let Some(next) = &mut record
            && !next.has_pending()
        {
            next.extra.remove(Record::UPLOAD_ATTEMPT);
        }
        if let Some(next) = &mut record
            && self
                .get(id)
                .is_some_and(|old| next.base_revision > old.base_revision)
        {
            next.extra.remove(Record::RESTORE_INTENT);
        }
        self.after.insert(id.to_owned(), record);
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

    fn update_existing(&mut self, change: impl Fn(&mut Record)) {
        for id in self.order.clone() {
            if let Some(mut record) = self.get(&id).cloned() {
                change(&mut record);
                self.set(&id, Some(record));
            }
        }
    }

    fn apply_remote(&mut self, row: &RemoteRow) {
        self.update(&row.entry_id, |record| {
            record.set_remote(row);
            if !record.is_dirty() {
                record.copy_remote_to_base();
            }
        });
    }

    fn record_skipped(&mut self, row: &RemoteRow) {
        // Check ownership in the same transaction as the write. Only this
        // entry is locked for rollback, so leave the other entry intact.
        if let Some(path) = skipped_path(row)
            && self.before.values().flatten().any(|other| {
                other.entry_id != row.entry_id && other.remote_path_key.as_deref() == Some(path)
            })
        {
            self.apply_remote(&RemoteRow {
                path: None,
                ..row.clone()
            });
        } else {
            self.apply_remote(row);
        }
    }

    /// Releases each unique path a write claims from an earlier owner first.
    fn finish(self, blobs: Vec<usize>, restoring: bool) -> Result<Writes, Invalid> {
        let Self {
            order,
            before,
            mut after,
        } = self;
        let mut writes = Writes {
            put: Vec::with_capacity(after.len()),
            blobs,
            ..Writes::default()
        };
        // These are separate unique indexes. A first upload or install
        // commonly adds the same path on the other side of an existing row.
        let mut local_claims = HashSet::new();
        let mut remote_claims = HashSet::new();
        for id in &order {
            let (Some(Some(next)), previous) = (after.get(id), before[id].as_ref()) else {
                continue;
            };
            for (claims, key, old) in [
                (
                    &mut local_claims,
                    &next.local_path_key,
                    previous.and_then(|p| p.local_path_key.as_ref()),
                ),
                (
                    &mut remote_claims,
                    &next.remote_path_key,
                    previous.and_then(|p| p.remote_path_key.as_ref()),
                ),
            ] {
                if let Some(key) = key.as_ref().filter(|key| Some(*key) != old) {
                    claims.insert(key.clone());
                }
            }
        }
        for id in &order {
            let Some(change) = after.remove(id) else {
                continue;
            };
            let previous = before[id].as_ref();
            let next = change.as_ref();
            if previous == next {
                continue;
            }
            if let Some(next) = next {
                next.validate_v3()?;
                if !restoring && let Some(old) = previous {
                    next.validate_replacement(old)?;
                }
            }
            writes.progress.add(Progress::delta(previous, next));
            if let Some(previous) = previous {
                if let Some(mutation) = &previous.pending_mutation_id
                    && (previous.extra.contains_key(Record::UPLOAD_ATTEMPT)
                        || matches!(
                            previous.pending_v3.as_ref().and_then(|v| v.content_ref),
                            Some(sync_content::ContentRef::Manifest(_))
                        ))
                    && (next.and_then(|r| r.pending_mutation_id.as_ref()) != Some(mutation)
                        || next
                            .and_then(|r| r.extra.get(Record::QUEUED_BLOCK))
                            .and_then(serde_json::Value::as_str)
                            == Some(mutation))
                {
                    writes.retire_uploads.push((id.clone(), mutation.clone()));
                }
                let releases = previous
                    .local_path_key
                    .as_ref()
                    .is_some_and(|key| local_claims.contains(key))
                    || previous
                        .remote_path_key
                        .as_ref()
                        .is_some_and(|key| remote_claims.contains(key));
                if next.is_none() || releases {
                    writes.remove.push(id.clone());
                }
            }
            if let Some(record) = change {
                writes.put.push(record);
            }
        }
        Ok(writes)
    }
}

impl Reads {
    // During a scan hundreds of ID lookups share a transaction. Deduplicate
    // borrowed keys in the original order before building the owned plan.
    fn for_ids<'a>(op: &'static str, ids: impl Iterator<Item = &'a String>) -> Self {
        let mut unique = HashSet::with_capacity(ids.size_hint().0);
        let entries = ids
            .filter(|id| unique.insert(*id))
            .cloned()
            .map(Lookup::Id)
            .collect();
        Self {
            op,
            entries,
            ..Self::default()
        }
    }

    // Keep the first occurrence. Hosts return one row group per lookup in this order.
    fn for_entries(op: &'static str, lookups: impl IntoIterator<Item = Lookup>) -> Self {
        let mut reads = Self {
            op,
            ..Self::default()
        };
        for lookup in lookups {
            if !reads.entries.contains(&lookup) {
                reads.entries.push(lookup);
            }
        }
        reads
    }
}

fn skipped_path(row: &RemoteRow) -> Option<&str> {
    row.path.as_deref().filter(|_| !row.deleted)
}

pub struct Plan(Arc<Op>);

impl Plan {
    pub fn new(op: Op) -> Self {
        Self(Arc::new(op))
    }

    /// Return the original writes only when a snapshot mismatch prevented
    /// the entire batch from committing. A store error can be ambiguous.
    pub async fn try_commit_push<S: crate::Tables>(
        store: &S,
        writes: Vec<PushWrite>,
    ) -> Result<Option<Vec<PushWrite>>, S::Error> {
        let op = Arc::new(Op::CommitPush(writes));
        if store.transact(Self(op.clone())).await? {
            return Ok(None);
        }
        // A host callback can still own the plan. Only a rejected batch
        // needs a copy of its snapshots for independent retries.
        let Op::CommitPush(writes) = op.as_ref() else {
            unreachable!()
        };
        Ok(Some(writes.clone()))
    }

    pub fn reads(&self) -> Reads {
        let id = |id: &str| Lookup::Id(id.to_owned());
        let single = |op, key: &str| Reads::for_entries(op, [id(key)]);
        let mut reads = match self.0.as_ref() {
            Op::Reconcile(updates) => {
                Reads::for_ids("reconcile", updates.iter().map(|u| &u.entry_id))
            }
            Op::ObservedMoves { vault, edit } => Reads::for_entries(
                "observedMoves",
                std::iter::once(id(&moves::key(*vault)))
                    .chain(edit.entries().iter().map(|k| id(k))),
            ),
            Op::ConfirmUploadCancellation { vault, .. } => {
                single("cancelUpload", &cancellations::key(*vault))
            }
            Op::RestoreIntent { observed, .. } => single("restore", &observed.entry_id),
            Op::Restore(rows) => Reads::for_ids("restore", rows.iter().map(|(key, _)| key)),
            Op::RestoreSource { observed, .. } => {
                let mut keys = vec![id(&observed.entry_id)];
                if let Some(path) = &observed.base.path {
                    keys.extend([
                        Lookup::RemotePath(path.clone()),
                        Lookup::LocalPath(path.clone()),
                    ]);
                }
                if let Some(path) = observed.local.as_ref().and_then(|l| l.path.as_ref())
                    && Some(path) != observed.base.path.as_ref()
                {
                    keys.extend([
                        Lookup::RemotePath(path.clone()),
                        Lookup::LocalPath(path.clone()),
                    ]);
                }
                Reads::for_entries("restore", keys)
            }
            Op::CancelV2Create(state) => single("cancelV2Create", &state.entry_id),
            Op::FollowV2 { entry, .. } => single("followV2", entry),
            Op::DispatchV2(batch) => {
                Reads::for_ids("dispatchV2", batch.iter().map(|(entry, _)| entry))
            }
            Op::CommitPush(writes) => commit_push::reads(writes),
            Op::Defer(files) => Reads::for_ids("defer", files.iter().map(|f| &f.entry_id)),
            Op::Ensure(key) => single("ensure", key),
            Op::ClearRemote(key) => single("clearRemote", key),
            Op::ClearLocal(key) => single("clearLocal", key),
            Op::Delete(key) => single("delete", key),
            Op::MarkClean(key) => single("markClean", key),
            Op::ApplyRemote(row) => single("applyRemote", &row.entry_id),
            Op::RecordSkipped(row) => {
                let mut reads = single("applyRemote", &row.entry_id);
                if let Some(path) = skipped_path(row) {
                    reads.entries.push(Lookup::RemotePath(path.to_owned()));
                }
                reads
            }
            Op::ApplyLocal(row) => single("applyLocal", &row.entry_id),
            Op::Upsert { entry, .. } => single("upsert", &entry.entry_id),
            Op::MarkDirty { mutation, .. } => single("markDirty", &mutation.entry_id),
            Op::ClearMutation(key) => {
                Reads::for_entries("clearMutation", [Lookup::MutationId(key.clone())])
            }
        };
        for (base, _) in self.required_bases() {
            if !reads.blobs.iter().any(|known| known == base.as_ref()) {
                reads.blobs.push(base.into_owned());
            }
        }
        reads
    }

    /// Only an edit with both a base ID and a hash can require a cached blob.
    fn required_bases(&self) -> impl Iterator<Item = (Cow<'_, str>, &Mutation)> {
        let (updates, single): (&[Reconcile], _) = match self.0.as_ref() {
            Op::Reconcile(updates) => (updates, None),
            Op::MarkDirty {
                mutation,
                require_base_blob: true,
            } => (&[], Some(mutation)),
            _ => (&[], None),
        };
        updates
            .iter()
            .filter_map(Reconcile::required_base)
            .chain(single)
            .filter_map(|m| Some((m.base_blob()?, m)))
    }

    fn check_bases(&self, reads: &Reads, hashes: Vec<Option<String>>) -> Result<(), Invalid> {
        let hashes: HashMap<&str, Option<String>> =
            reads.blobs.iter().map(String::as_str).zip(hashes).collect();
        for (id, mutation) in self.required_bases() {
            if hashes.get(id.as_ref()).and_then(Option::as_deref) != mutation.base_hash.as_deref() {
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
        for record in entries.iter().flatten() {
            record.validate_v3()?;
        }
        let mut draft = Draft::new(entries);
        let mut blobs = Vec::new();
        match self.0.as_ref() {
            Op::Reconcile(updates) => {
                for update in updates {
                    update.validate_v3_entry(draft.get(&update.entry_id))?;
                    update.apply(&mut draft);
                }
            }
            Op::CancelV2Create(state) => {
                let id = &state.entry_id;
                if state.has_v3()
                    || state.remote.is_some()
                    || state.base.revision != 0
                    || !state.dirty.as_ref().is_some_and(|p| {
                        p.deleted_after_v2 && p.op == sync_content::Operation::Upsert
                    })
                    || draft.get(id).map(Record::state).as_ref() != Some(state.as_ref())
                {
                    return Ok(None);
                }
                draft.set(id, None);
            }
            Op::FollowV2 {
                entry,
                mutation,
                deleted,
            } => {
                let Some(record) = draft.get(entry) else {
                    return Ok(None);
                };
                if record.has_v3() || record.pending_mutation_id.as_ref() != Some(mutation) {
                    return Ok(None);
                }
                draft.update(entry, |row| {
                    if *deleted {
                        row.extra
                            .insert(Record::DELETED_AFTER_V2.into(), mutation.clone().into());
                    } else {
                        row.extra.remove(Record::DELETED_AFTER_V2);
                    }
                });
            }
            Op::DispatchV2(batch) => {
                for (entry, mutation) in batch {
                    let Some(record) = draft.get(entry) else {
                        return Ok(None);
                    };
                    if record.has_v3() || record.pending_mutation_id.as_ref() != Some(mutation) {
                        return Ok(None);
                    }
                    if record.extra.contains_key(Record::QUEUED_V2) {
                        draft.update(entry, |row| {
                            row.extra.remove(Record::QUEUED_V2);
                        });
                    }
                }
            }
            Op::CommitPush(writes) => {
                if !commit_push::apply(writes, &mut draft, &mut blobs)? {
                    return Ok(None);
                }
            }
            Op::ObservedMoves { vault, edit } => {
                if !moves::apply(&mut draft, *vault, edit)? {
                    return Ok(None);
                }
            }
            Op::ConfirmUploadCancellation { vault, transfer } => {
                cancellations::update(&mut draft, *vault, *transfer, true)?;
            }
            Op::RestoreIntent { observed, request } => {
                let key = &observed.entry_id;
                // A deletion can predate this replica. An empty row only
                // carries its journal and never claims a live path.
                let current = draft.get(key);
                if current != Some(observed.as_ref())
                    && !(current.is_none() && **observed == Record::empty(key.clone()))
                {
                    return Ok(None);
                }
                let mut next = observed.as_ref().clone();
                if let Some(request) = request {
                    next.set_restore_intent(request.clone());
                    draft.set(key, Some(next));
                } else {
                    next.extra.remove(Record::RESTORE_INTENT);
                    draft.set(key, (next != Record::empty(key.clone())).then_some(next));
                }
            }
            Op::RestoreSource {
                observed,
                previous,
                source_draft,
            } => {
                let key = &observed.entry_id;
                let Some(record) = draft.get(key) else {
                    return Ok(None);
                };
                let mut others = draft
                    .before
                    .values()
                    .flatten()
                    .filter(|r| &r.entry_id != key);
                if record.state() != **observed
                    || others.next() != source_draft.as_deref()
                    || others.next().is_some()
                {
                    return Ok(None);
                }
                if !observed.base.matches_live_source(previous) {
                    return Err(Invalid("Invalid source restoration".into()));
                }
                draft.update(key, |r| {
                    r.set_remote(previous);
                    r.local_mtime = None;
                });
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
            Op::RecordSkipped(row) => draft.record_skipped(row),
            Op::ClearRemote(id) => {
                if let Some(mut record) = draft.get(id).cloned() {
                    let keep = record.local_known || record.is_dirty();
                    record.clear_remote();
                    draft.set(id, keep.then_some(record));
                }
            }
            Op::ApplyLocal(row) => draft.update(&row.entry_id, |record| record.set_local(row)),
            Op::ClearLocal(id) => {
                if let Some(mut record) = draft.get(id).cloned() {
                    let keep = record.remote_known || record.is_dirty();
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
                let mut record = Record::from_entry(entry, local_path.as_deref());
                if let Some(current) = draft.get(&entry.entry_id) {
                    if entry.v3.is_none() && current.has_v3() {
                        return Err(Invalid("Cannot upsert a legacy row over v3 state".into()));
                    }
                    record.extra.clone_from(&current.extra);
                }
                draft.set(&entry.entry_id, Some(record));
            }
            Op::Delete(id) => draft.set(id, None),
            Op::MarkDirty { mutation, .. } => {
                mutation.validate_target(draft.get(&mutation.entry_id))?;
                draft.update(&mutation.entry_id, |record| record.set_pending(mutation))
            }
            Op::ClearMutation(_) | Op::MarkClean(_) => draft.update_existing(Record::clear_pending),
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
        draft
            .finish(
                blobs,
                matches!(self.0.as_ref(), Op::Restore(_) | Op::RestoreSource { .. }),
            )
            .map(Some)
    }
}
