//! In-memory implementation for exercising the same plans as the hosts.
use serde_json::{Value, json};
use std::{
    cell::RefCell,
    collections::BTreeMap,
    pin::pin,
    task::{Context, Poll, Waker},
};

use super::*;
use sync_content::Operation;

/// Require a synchronous fixture to complete without suspension.
#[track_caller]
pub fn block_on<T>(work: impl Future<Output = T>) -> T {
    match pin!(work)
        .as_mut()
        .poll(&mut Context::from_waker(Waker::noop()))
    {
        Poll::Ready(value) => value,
        Poll::Pending => panic!("fixture unexpectedly suspended"),
    }
}

/// Runtime tests can suspend or interrupt a commit on either side of the
/// atomic write without teaching the store about runtime failure points.
#[allow(async_fn_in_trait)]
pub trait CommitHooks {
    async fn before_commit(&self) -> Result<(), String>;
    async fn after_commit(&self) -> Result<(), String>;
}

impl CommitHooks for () {
    async fn before_commit(&self) -> Result<(), String> {
        Ok(())
    }
    async fn after_commit(&self) -> Result<(), String> {
        Ok(())
    }
}

/// A store that enforces unique path keys the way IndexedDB does.
#[derive(Default)]
pub struct Memory<F> {
    pub faults: F,
    /// Simulate loss of the store between writes, including any attempted rollback.
    pub offline: std::cell::Cell<bool>,
    pub pending_writes: RefCell<Option<Vec<Operation>>>,
    pub uploads: RefCell<BTreeMap<(String, String, String), String>>,
    pub fail_part: std::cell::Cell<Option<&'static str>>,
    pub(super) entries: RefCell<BTreeMap<String, Record>>,
    /// Cached blob hashes that operations requiring a base blob check.
    pub blobs: RefCell<BTreeMap<String, Option<String>>>,
    pub(super) progress: RefCell<Progress>,
}

impl From<Invalid> for String {
    fn from(Invalid(message): Invalid) -> Self {
        message
    }
}

impl<F> Memory<F> {
    pub fn reopen_into(&self, fresh: &Self) {
        let bytes = serde_json::to_vec(&*self.entries.borrow()).unwrap();
        fresh
            .entries
            .replace(serde_json::from_slice(&bytes).unwrap());
        fresh.uploads.replace(self.uploads.borrow().clone());
        fresh.blobs.replace(self.blobs.borrow().clone());
        fresh.progress.replace(*self.progress.borrow());
    }

    fn find(entries: &BTreeMap<String, Record>, lookup: &Lookup) -> Vec<Record> {
        let matches = |record: &&Record| match lookup {
            Lookup::Id(id) => &record.entry_id == id,
            Lookup::LocalPath(path) => record.local_path_key.as_ref() == Some(path),
            Lookup::RemotePath(path) => record.remote_path_key.as_ref() == Some(path),
            Lookup::MutationId(id) => record.pending_mutation_id.as_ref() == Some(id),
            Lookup::Pending { exclude, .. } => {
                record.pending_status == Some(Status::Pending)
                    && !exclude.contains(&record.entry_id)
            }
            Lookup::SizeBlocked { exclude, .. } => {
                record.pending_status == Some(Status::Blocked)
                    && record
                        .pending_blocked_reason
                        .as_deref()
                        .is_none_or(|r| r == "file_too_large")
                    && !exclude.contains(&record.entry_id)
            }
            Lookup::Blocked(reason) => {
                record.pending_status == Some(Status::Blocked)
                    && record.pending_blocked_reason.as_ref() == Some(reason)
            }
            Lookup::Installing { after, .. } => {
                record.entry_id > *after
                    && record.remote_known
                    && record.remote_v3.is_some()
                    && record.remote_revision > record.base_revision
            }
            Lookup::All => true,
        };
        let mut found: Vec<Record> = entries.values().filter(matches).cloned().collect();
        let limit = match lookup {
            Lookup::Installing { limit, .. } => {
                found.truncate(*limit as usize);
                return found;
            }
            Lookup::Pending { limit, .. } => *limit,
            Lookup::SizeBlocked { limit, .. } => Some(*limit),
            _ => return found,
        };
        found.sort_by(|a, b| {
            a.pending_created_at
                .partial_cmp(&b.pending_created_at)
                .unwrap()
                .then_with(|| a.entry_id.cmp(&b.entry_id))
        });
        found.truncate(limit.map_or(usize::MAX, |n| n as usize));
        found
    }

    pub fn get(&self, id: &str) -> Option<Record> {
        self.entries.borrow().get(id).cloned()
    }
}

impl<F: CommitHooks> Tables for Memory<F> {
    type Error = String;
    async fn read(&self, lookups: &[Lookup]) -> Result<Vec<Vec<Record>>, String> {
        let entries = self.entries.borrow();
        Ok(lookups
            .iter()
            .map(|lookup| Self::find(&entries, lookup))
            .collect())
    }
    async fn upload_part(
        &self,
        entry: &str,
        mutation: &str,
        part: &str,
    ) -> Result<Option<String>, String> {
        Ok(self
            .uploads
            .borrow()
            .get(&(entry.into(), mutation.into(), part.into()))
            .cloned())
    }
    async fn write_upload_part(
        &self,
        entry: &str,
        mutation: &str,
        part: &str,
        expected: Option<&str>,
        value: &str,
    ) -> Result<bool, String> {
        if self.fail_part.get() == Some("quota") {
            return Err("Upload journal full".into());
        }
        if self.offline.get() || self.fail_part.get() == Some(part) {
            return Err("Upload journal offline".into());
        }
        let mut parts = self.uploads.borrow_mut();
        let key = (entry.into(), mutation.into(), part.into());
        if self
            .entries
            .borrow()
            .get(entry)
            .and_then(|r| r.pending_mutation_id.as_deref())
            != Some(mutation)
            || parts.get(&key).map(String::as_str) != expected
        {
            return Ok(false);
        }
        parts.insert(key, value.into());
        Ok(true)
    }
    async fn transact(&self, plan: Plan) -> Result<bool, String> {
        // Keep the plan out of every enclosing scan, replay and transfer future
        // while a test suspends the transaction.
        Box::pin(async move {
            self.faults.before_commit().await?;
            let committed = self.transact_remote::<()>(plan, &[], |_| {})?;
            if committed {
                self.faults.after_commit().await?;
            }
            Ok(committed)
        })
        .await
    }
}
impl<F> Memory<F> {
    pub fn transact_remote<'a, B>(
        &self,
        plan: Plan,
        blobs: &'a [Option<RemoteBlob<B>>],
        cache: impl FnOnce(Vec<&'a RemoteBlob<B>>),
    ) -> Result<bool, String> {
        if self.offline.get() {
            return Err("store offline".into());
        }
        let reads = plan.reads();
        let mut entries = self.entries.borrow().clone();
        let rows = reads
            .entries
            .iter()
            .map(|lookup| Self::find(&entries, lookup))
            .collect();
        let hashes = reads
            .blobs
            .iter()
            .map(|id| self.blobs.borrow().get(id).cloned().flatten())
            .collect();
        let Some(writes) = plan.decide(rows, hashes)? else {
            return Ok(false);
        };
        let selected = writes.resolve_blobs(|i| remote_blob(blobs, i))?;
        for id in &writes.remove {
            entries.remove(id);
        }
        if let Some(trace) = self.pending_writes.borrow_mut().as_mut() {
            trace.extend(writes.put.iter().filter_map(|row| row.pending_op));
        }
        for row in writes.put {
            for (key, other) in &entries {
                let taken = |mine: &Option<String>, theirs: &Option<String>| {
                    mine.is_some() && mine == theirs
                };
                if key != &row.entry_id
                    && (taken(&row.local_path_key, &other.local_path_key)
                        || taken(&row.remote_path_key, &other.remote_path_key))
                {
                    return Err(format!("ConstraintError: {}", row.entry_id));
                }
            }
            entries.insert(row.entry_id.clone(), row);
        }
        cache(selected);
        for (id, old) in writes.retire_uploads {
            self.uploads
                .borrow_mut()
                .retain(|(entry, mutation, _), _| entry != &id || mutation != &old);
        }
        *self.entries.borrow_mut() = entries;
        self.progress.borrow_mut().add(writes.progress);
        Ok(true)
    }
}

pub fn apply(store: &Memory<impl CommitHooks>, op: Value) -> Result<bool, String> {
    block_on(run(store, serde_json::from_value(op).unwrap()))
}

pub fn ask(store: &Memory<impl CommitHooks>, query: Value) -> Value {
    let query: Query = serde_json::from_value(query).unwrap();
    query
        .answer(block_on(store.read(&query.lookups())).unwrap())
        .unwrap()
}

pub fn local(id: &str, path: &str) -> Value {
    json!({"entryId": id, "path": path, "blobId": "b", "hash": "h", "deleted": false,
        "updatedAt": 2, "localMtime": 3.5, "localSize": 4})
}

pub fn remote(id: &str, path: &str, revision: u64) -> Value {
    json!({"entryId": id, "path": path, "revision": revision, "blobId": "rb", "hash": "rh",
        "deleted": false, "updatedAt": 1})
}

pub fn mutation(id: &str) -> Value {
    json!({"mutationId": "m-".to_owned() + id, "entryId": id, "op": "upsert", "baseRevision": 1,
        "baseBlobId": "base", "baseHash": "base-hash", "blobId": "next", "hash": "next-hash",
        "encryptedMetadata": "sealed", "createdAt": 5})
}
