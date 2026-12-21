//! Indexed host for the production store plans. Avoid copying or scanning a
//! whole vault for a point lookup or a single-row transaction.
use crate::{Metrics, Result};
use std::{
    cell::{Cell, RefCell},
    collections::{BTreeMap, BTreeSet, HashMap, HashSet},
    rc::Rc,
};
use sync_runtime::{SessionStore, application::pull::PullStore, coordinator, pull::Marker};
use sync_vault_store::{Lookup, Plan, Record, ScanFields, Status, Tables, Writes};

#[derive(Clone, Default)]
struct Index {
    entries: BTreeMap<String, Record>,
    // A rejected stale base must wait for a pull, including after reopening.
    markers: BTreeMap<String, Marker>,
    local: HashMap<String, String>,
    remote: HashMap<String, String>,
    mutations: HashMap<String, String>,
    pending: BTreeSet<(u64, String)>,
    installing: BTreeSet<String>,
    parts: HashMap<(String, String, String), String>,
}

fn pending(row: &Record) -> Option<(u64, String)> {
    (row.pending_status == Some(Status::Pending)).then(|| {
        let created = row.pending_created_at.expect("pending edit has no time");
        assert!(created >= 0. && created.is_finite());
        (created.to_bits(), row.entry_id.clone())
    })
}

impl Index {
    fn find(&self, lookup: &Lookup) -> Vec<Record> {
        let single = |id: Option<&String>| {
            id.and_then(|key| self.entries.get(key))
                .cloned()
                .into_iter()
                .collect()
        };
        match lookup {
            Lookup::Id(id) => single(Some(id)),
            Lookup::LocalPath(path) => single(self.local.get(path)),
            Lookup::RemotePath(path) => single(self.remote.get(path)),
            Lookup::MutationId(id) => single(self.mutations.get(id)),
            Lookup::Pending { limit, exclude } => {
                let excluded: HashSet<_> = exclude.iter().collect();
                self.pending
                    .iter()
                    .filter(|(_, id)| !excluded.contains(id))
                    .take(limit.unwrap_or(u32::MAX) as usize)
                    .map(|(_, id)| self.entries[id].clone())
                    .collect()
            }
            Lookup::Installing { after, limit } => {
                use std::ops::Bound::{Excluded, Unbounded};
                self.installing
                    .range::<String, _>((Excluded(after), Unbounded))
                    .take(*limit as usize)
                    .map(|id| self.entries[id].clone())
                    .collect()
            }
            Lookup::Blocked(reason) => self
                .entries
                .values()
                .filter(|r| {
                    r.pending_status == Some(Status::Blocked)
                        && r.pending_blocked_reason.as_ref() == Some(reason)
                })
                .cloned()
                .collect(),
            Lookup::All => self.entries.values().cloned().collect(),
        }
    }

    fn remove(&mut self, id: &str) {
        let Some(old) = self.entries.remove(id) else {
            return;
        };
        if let Some(key) = pending(&old) {
            self.pending.remove(&key);
        }
        self.installing.remove(id);
        if let Some(path) = old.local_path_key {
            self.local.remove(&path);
        }
        if let Some(path) = old.remote_path_key {
            self.remote.remove(&path);
        }
        if let Some(key) = old.pending_mutation_id {
            self.mutations.remove(&key);
        }
    }

    fn apply(&mut self, writes: Writes) -> Result<()> {
        if !writes.blobs.is_empty() {
            return Err("Unexpected legacy blob write".into());
        }
        let replaced: HashSet<_> = writes
            .remove
            .iter()
            .chain(writes.put.iter().map(|r| &r.entry_id))
            .collect();
        // Check uniqueness before changing any keys. The same transaction can
        // transfer ownership, including swapping paths.
        let mut claimed = HashSet::new();
        for row in &writes.put {
            for (idx, (key, owners)) in [
                (&row.local_path_key, &self.local),
                (&row.remote_path_key, &self.remote),
                (&row.pending_mutation_id, &self.mutations),
            ]
            .into_iter()
            .enumerate()
            {
                if let Some(key) = key
                    && (!claimed.insert((idx, key))
                        || owners.get(key).is_some_and(|id| !replaced.contains(id)))
                {
                    return Err("Duplicate store key".into());
                }
            }
        }
        for id in replaced {
            self.remove(id);
        }
        for row in writes.put {
            let id = &row.entry_id;
            if let Some(key) = pending(&row) {
                self.pending.insert(key);
            }
            if row.has_pending_install() {
                self.installing.insert(id.clone());
            }
            if let Some(p) = &row.local_path_key {
                self.local.insert(p.clone(), id.clone());
            }
            if let Some(p) = &row.remote_path_key {
                self.remote.insert(p.clone(), id.clone());
            }
            if let Some(key) = &row.pending_mutation_id {
                self.mutations.insert(key.clone(), id.clone());
            }
            self.entries.insert(id.clone(), row);
        }
        for (id, old) in writes.retire_uploads {
            self.parts
                .retain(|(entry, mutation, _), _| entry != &id || mutation != &old);
        }
        Ok(())
    }
}

#[derive(Default)]
struct State {
    db: RefCell<Index>,
    cursor: Cell<u64>,
    metrics: Metrics,
}

#[derive(Clone, Default)]
pub struct Store(Rc<State>);

impl Store {
    pub fn copy_from(&self, other: &Self) {
        *self.0.db.borrow_mut() = other.0.db.borrow().clone();
        self.0.cursor.set(other.cursor_value());
    }
    pub fn metrics(&self) -> &Metrics {
        &self.0.metrics
    }
    pub fn cursor_value(&self) -> u64 {
        self.0.cursor.get()
    }
    pub fn note(&self, id: &str) -> bool {
        self.0
            .db
            .borrow()
            .entries
            .get(id)
            .and_then(|r| r.local_path.as_ref())
            .is_some_and(|s| s.ends_with(".md"))
    }
    pub fn verify_scan(&self, files: &BTreeMap<String, String>) -> Result<()> {
        let db = self.0.db.borrow();
        if db.pending.len() != files.len()
            || db.entries.len() != files.len()
            || db.entries.values().any(|row| {
                row.pending_encrypted_metadata.is_none()
                    || row.pending_hash != row.local_hash
                    || row.local_hash.is_none()
                    || row.local_path.as_ref().and_then(|p| files.get(p)) != row.local_hash.as_ref()
            })
        {
            return Err("Missing or incorrect queued edit".into());
        }
        Ok(())
    }
    #[cfg(feature = "correctness")]
    pub(crate) fn identities(&self) -> BTreeMap<String, String> {
        self.0
            .db
            .borrow()
            .entries
            .values()
            .filter(|r| !r.remote_deleted)
            .map(|r| (r.local_path.clone().unwrap(), r.entry_id.clone()))
            .collect()
    }

    #[cfg(feature = "correctness")]
    pub(crate) fn verify_heads(&self, heads: &[serde_json::Value]) -> Result<()> {
        let db = self.0.db.borrow();
        let mut live = 0;
        for head in heads {
            live += usize::from(head["deleted"] == false);
            let id = head["entryId"].as_str().ok_or("Invalid entry ID")?;
            // An offline peer can first learn of a private file after it is
            // already deleted. Unknown tombstones intentionally have no row.
            let Some(row) = db.entries.get(id) else {
                if head["deleted"] == true {
                    continue;
                }
                return Err("Missing live server entry".into());
            };
            if !row.remote_known
                || row.remote_revision != row.base_revision
                || head["revision"] != row.remote_revision
                || head["deleted"] != row.remote_deleted
                || row.base_deleted != row.remote_deleted
            {
                return Err("Server revision mismatch".into());
            }
        }
        if live != db.entries.values().filter(|r| !r.remote_deleted).count() {
            return Err("Unexpected local entry without a server head".into());
        }
        Ok(())
    }

    pub fn verify(&self, files: &BTreeMap<String, String>, cursor: u64) -> Result<()> {
        let db = self.0.db.borrow();
        if self.cursor_value() != cursor
            || !db.pending.is_empty()
            || !db.markers.is_empty()
            || !db.installing.is_empty()
            || !db.mutations.is_empty()
            || !db.parts.is_empty()
            || db.entries.values().filter(|r| !r.remote_deleted).count() != files.len()
        {
            return Err(format!(
                "Incomplete store (cursor {}/{cursor}, pending {}, markers {}, installing {}, parts {}, rows {}/{})",
                self.cursor_value(),
                db.pending.len(),
                db.markers.len(),
                db.installing.len(),
                db.parts.len(),
                db.entries.len(),
                files.len()
            ));
        }
        for row in db.entries.values() {
            if row.remote_deleted
                && row.base_deleted
                && !row.dirty
                && !row.has_pending()
                && row.local_path_key.is_none()
            {
                continue;
            }
            if row.dirty
                || row.has_pending()
                || row.local_path != row.remote_path
                || row.local_hash != row.remote_hash
                || row.base_hash != row.remote_hash
                || row.local_hash.is_none()
                || row.local_path.as_ref().and_then(|p| files.get(p)) != row.local_hash.as_ref()
            {
                return Err("File and store diverged".into());
            }
        }
        Ok(())
    }
}

impl Tables for Store {
    type Error = String;
    async fn read(&self, lookups: &[Lookup]) -> Result<Vec<Vec<Record>>> {
        let db = self.0.db.borrow();
        let rows: Vec<_> = lookups.iter().map(|q| db.find(q)).collect();
        let mut stats = self.metrics().borrow_mut();
        stats.store_reads += 1;
        if !lookups.is_empty() && lookups.iter().all(|q| matches!(q, Lookup::Id(_))) {
            stats.id_read_calls += 1;
        }
        stats.store_rows_read += rows.iter().map(Vec::len).sum::<usize>();
        Ok(rows)
    }
    async fn scan<T: 'static>(
        &self,
        _: ScanFields,
        project: fn(&Record) -> Option<T>,
    ) -> Result<Vec<T>> {
        let db = self.0.db.borrow();
        let mut stats = self.metrics().borrow_mut();
        stats.store_reads += 1;
        stats.store_rows_read += db.entries.len();
        Ok(db.entries.values().filter_map(project).collect())
    }
    async fn transact(&self, plan: Plan) -> Result<bool> {
        let reads = plan.reads();
        let rows = self.read(&reads.entries).await?;
        self.metrics().borrow_mut().store_transactions += 1;
        let Some(writes) = plan.decide(rows, vec![None; reads.blobs.len()])? else {
            return Ok(false);
        };
        let count = writes.put.len() + writes.remove.len();
        self.0.db.borrow_mut().apply(writes)?;
        self.metrics().borrow_mut().store_rows_written += count;
        Ok(true)
    }
    async fn upload_part(&self, entry: &str, mutation: &str, part: &str) -> Result<Option<String>> {
        Ok(self
            .0
            .db
            .borrow()
            .parts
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
    ) -> Result<bool> {
        let mut db = self.0.db.borrow_mut();
        let key = (entry.into(), mutation.into(), part.into());
        if db.mutations.get(mutation).map(String::as_str) != Some(entry)
            || db.parts.get(&key).map(String::as_str) != expected
        {
            return Ok(false);
        }
        db.parts.insert(key, value.into());
        Ok(true)
    }
}

impl SessionStore for Store {
    type Error = String;
    fn missing() -> String {
        "Missing store".into()
    }
    fn changed() -> String {
        "Store changed".into()
    }
    fn tables(&self) -> &impl Tables<Error: Into<String>> {
        self
    }
    fn deferred(&self) -> bool {
        true
    }
    async fn has_write_journals(&self) -> Result<bool> {
        Ok(!self.0.db.borrow().installing.is_empty())
    }
    async fn cursor(&self) -> Result<u64> {
        Ok(self.cursor_value())
    }
    async fn checkpoint(&self, cursor: u64) -> Result<()> {
        if cursor <= self.cursor_value() {
            return Err("Cursor did not advance".into());
        }
        self.0.cursor.set(cursor);
        Ok(())
    }
    async fn marked(&self, ids: &[String]) -> Result<Vec<bool>> {
        let db = self.0.db.borrow();
        Ok(ids.iter().map(|id| db.markers.contains_key(id)).collect())
    }
}

impl PullStore for Store {
    async fn markers(&self) -> Result<Vec<Marker>> {
        Ok(self.0.db.borrow().markers.values().cloned().collect())
    }
    async fn lookup(&self, ids: &[String]) -> Result<Vec<Option<Marker>>> {
        let db = self.0.db.borrow();
        Ok(ids.iter().map(|id| db.markers.get(id).cloned()).collect())
    }
    async fn save(&self, files: &[Marker]) -> Result<()> {
        let mut db = self.0.db.borrow_mut();
        for file in files {
            db.markers.insert(file.entry_id.clone(), file.clone());
        }
        Ok(())
    }
    async fn remove(&self, ids: &[String]) -> Result<()> {
        let mut db = self.0.db.borrow_mut();
        for id in ids {
            db.markers.remove(id);
        }
        Ok(())
    }
}

impl coordinator::Store for Store {
    type Error = String;
    async fn owner(&self, path: &str) -> Result<Option<String>> {
        Ok(self.0.db.borrow().local.get(path).cloned())
    }
    async fn path(&self, entry: &str) -> Result<Option<String>> {
        Ok(self
            .0
            .db
            .borrow()
            .entries
            .get(entry)
            .and_then(|r| r.local_path.clone()))
    }
    fn stale(&self) -> String {
        "Stale file".into()
    }
    fn changed(&self, error: &String) -> bool {
        error == "Stale file"
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn deferred_storage_is_available_before_the_first_marker_and_after_the_last() -> Result<()> {
        use futures_util::FutureExt;
        async {
            let store = Store::default();
            assert!(store.deferred());
            let marker = Marker {
                entry_id: "00000000-0000-4000-8000-000000000002".into(),
                path: "note.md".into(),
                revision: 2,
            };
            let ids = [marker.entry_id.clone()];
            store.save_selection(&[marker]).await?;
            let reopened = Store::default();
            reopened.copy_from(&store);
            assert_eq!(reopened.marked(&ids).await?, [true]);
            reopened.remove(&ids).await?;
            assert!(reopened.deferred());
            assert_eq!(reopened.marked(&ids).await?, [false]);
            Ok(())
        }
        .now_or_never()
        .expect("in-memory store is synchronous")
    }
}
