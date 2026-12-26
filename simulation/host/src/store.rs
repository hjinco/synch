//! Indexed host for the production store plans. Avoid copying or scanning a
//! whole vault for a point lookup or a single-row transaction.
use crate::{Error, Metrics, Result};
use std::{
    cell::{Cell, RefCell},
    collections::{BTreeMap, BTreeSet, HashMap, HashSet},
    rc::Rc,
};
use sync_runtime::{
    SessionStore,
    execution::{
        coordinator,
        selection::{Marker, PullStore},
    },
};
use sync_vault_store::{
    Lookup, Plan, Record, ScanFields, Status, Tables, Writes,
    connection::{self, Connection},
};

#[derive(Clone, Default)]
struct Index {
    // Only an imported checkpoint may predate V3 content descriptors.
    #[cfg(feature = "correctness")]
    legacy: HashMap<String, sync_vault_store::EntryRow>,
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
    #[cfg(feature = "correctness")]
    fn legacy_root(
        &self,
        row: &Record,
        length: usize,
    ) -> Option<sync_content::ContentRef<sync_content::v3::Id>> {
        // Only the exact, still untouched checkpoint can lack V3 metadata.
        // A fresh V3 download of a whole must have the normal descriptor.
        let blob = row.remote_blob_id.as_ref()?;
        let saved = self.legacy.get(blob)?;
        if row.has_v3()
            || saved.entry_id != row.entry_id
            || saved.revision != row.remote_revision
            || saved.path != row.remote_path
            || saved.hash != row.remote_hash
            || row.base_blob_id != saved.blob_id
            || row.local_blob_id != saved.blob_id
            || saved.local_size != Some(length as f64)
            || row.local_size != saved.local_size
        {
            return None;
        }
        Some(sync_content::ContentRef::WholeV2(blob.parse().ok()?))
    }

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
            Lookup::Pending { limit, exclude, .. } => {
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
    local: String,
    #[cfg(feature = "correctness")]
    events: Option<(u64, crate::replay::events::Recording)>,
    remote: RefCell<Option<String>>,
    metrics: Metrics,
}

#[derive(Clone, Default)]
pub struct Store(Rc<State>);

impl Store {
    #[cfg(feature = "correctness")]
    pub(crate) fn cache_legacy(&self, entry: sync_vault_store::EntryRow) {
        if let Some(blob) = entry.blob_id.clone() {
            self.0.db.borrow_mut().legacy.insert(blob, entry);
        }
    }

    pub(crate) fn new(local: String, _clock: &crate::clock::Clock) -> Self {
        Self(Rc::new(State {
            local,
            #[cfg(feature = "correctness")]
            events: _clock.recording().map(|log| (_clock.peer_id(), log)),
            ..State::default()
        }))
    }
    #[cfg(feature = "correctness")]
    fn record(&self, event: impl FnOnce(u64) -> crate::replay::events::Event) {
        if let Some((peer, log)) = &self.0.events {
            log.push(event(*peer));
        }
    }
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
    // Use only an already published file as a history reference. A
    // pending delete, unpublished draft or stale watcher snapshot is not
    // enough to identify a new file that now occupies the same name.
    #[cfg(feature = "correctness")]
    pub fn published_id(&self, path: &str, bytes: &[u8]) -> Option<String> {
        let db = self.0.db.borrow();
        let id = db.local.get(path)?;
        let record = db.entries.get(id)?;
        (record.base_revision > 0
            && !record.is_dirty()
            && !record.has_pending()
            && record.local_path.as_deref() == Some(path)
            && record.remote_path.as_deref() == Some(path)
            && record.state().remote_matches_live_v3_base()
            && record.base_hash.as_ref() == Some(&crate::digest(bytes)))
        .then(|| id.clone())
    }

    #[cfg(feature = "correctness")]
    pub fn tracked(&self, path: &str) -> bool {
        self.0.db.borrow().local.contains_key(path)
    }

    // A scan can still follow a missed move when its bytes identify the
    // file. The timeline gives each private save distinct contents.
    #[cfg(feature = "correctness")]
    pub fn matching_source(&self, id: &str, bytes: &[u8]) -> Option<String> {
        let db = self.0.db.borrow();
        let record = db.entries.get(id)?;
        if record.local_hash.as_ref() != Some(&crate::digest(bytes)) {
            return None;
        }
        record.local_path.clone()
    }

    #[cfg(feature = "correctness")]
    pub(crate) fn local_owner(&self, path: &str) -> Option<String> {
        self.0.db.borrow().local.get(path).cloned()
    }

    #[cfg(feature = "correctness")]
    pub(crate) fn has_pending_edit(&self, id: &str, operation: sync_content::Operation) -> bool {
        let db = self.0.db.borrow();
        db.entries.get(id).is_some_and(|row| {
            row.local_deleted == (operation == sync_content::Operation::Delete)
                && row.pending_op == Some(operation)
                && pending(row).is_some_and(|key| db.pending.contains(&key))
        })
    }

    #[cfg(feature = "correctness")]
    pub(crate) fn contains_entry(&self, id: &str) -> bool {
        self.0.db.borrow().entries.contains_key(id)
    }

    #[cfg(feature = "correctness")]
    pub fn local_state(&self, path: &str) -> Option<sync_vault_store::StateRow> {
        let db = self.0.db.borrow();
        db.entries.get(db.local.get(path)?).map(|r| r.state())
    }

    /// Include pending deletions and unindexed rows. Reading through the
    /// path index alone could hide a broken ownership transfer.
    #[cfg(feature = "correctness")]
    pub fn checked_records(&self) -> Result<Vec<Record>> {
        let db = self.0.db.borrow();
        let mut paths = 0;
        let mut drafts = 0;
        let mut queued = 0;
        for (id, row) in &db.entries {
            if let Some(path) = &row.local_path_key {
                paths += 1;
                if db.local.get(path) != Some(id) {
                    return Err(format!("wrong local ownership at {path}").into());
                }
            }
            if let Some(mutation) = &row.pending_mutation_id {
                drafts += 1;
                if db.mutations.get(mutation) != Some(id) {
                    return Err(format!("wrong mutation owner for {id}").into());
                }
            }
            if let Some(key) = pending(row) {
                queued += 1;
                if !db.pending.contains(&key) {
                    return Err(format!("missing pending queue entry for {id}").into());
                }
            }
        }
        if db.local.len() != paths || db.mutations.len() != drafts || db.pending.len() != queued {
            return Err("orphaned local index key".into());
        }
        Ok(db.entries.values().cloned().collect())
    }

    #[cfg(feature = "correctness")]
    fn tracked_upload(record: &Record) -> Option<sync_vault_store::PendingRow> {
        let state = record.state();
        if !state.matches_upload(crate::device::vault_id()) {
            return None;
        }
        state.dirty.filter(|edit| {
            edit.op == sync_content::Operation::Upsert
                && edit.v3.is_some()
                && edit.blocked.is_none()
        })
    }

    #[cfg(feature = "correctness")]
    pub fn unconfirmed_upload(&self, path: &str) -> Option<(String, String)> {
        use sync_vault_store::UploadPhase::{Committing, Sending};
        let db = self.0.db.borrow();
        let id = db.local.get(path)?;
        let edit = Self::tracked_upload(db.entries.get(id)?)?;
        matches!(edit.upload_phase(), Some(Sending | Committing))
            .then_some((id.clone(), edit.mutation_id))
    }

    // A move can interrupt sending or a commit awaiting its receipt.
    // Only the runtime reopening that exact mutation authorizes one retry.
    #[cfg(feature = "correctness")]
    pub fn take_reopened(&self, moved: &mut BTreeMap<String, String>) -> bool {
        use sync_vault_store::UploadPhase::{Committing, Sending};
        let db = self.0.db.borrow();
        let mut reopened = false;
        moved.retain(|id, mutation| {
            let Some(edit) = db.entries.get(id).and_then(Self::tracked_upload) else {
                return false;
            };
            if edit.mutation_id != *mutation {
                return false;
            }
            reopened |= edit.queued_block() && edit.upload_attempt().is_none();
            matches!(edit.upload_phase(), Some(Sending | Committing))
        });
        reopened
    }

    // A watcher may request a rescan without replacing the live upload
    // journal. A later drain must first cancel that exact upload.
    #[cfg(feature = "correctness")]
    pub fn dispatched_move_from(&self, path: &str) -> bool {
        let db = self.0.db.borrow();
        let Some(record) = db.remote.get(path).and_then(|id| db.entries.get(id)) else {
            return false;
        };
        let state = record.state();
        state.base.path.as_deref() == Some(path)
            && state
                .local
                .as_ref()
                .and_then(|l| l.live_path())
                .is_some_and(|name| name != path)
            && (state.sending() || state.committing())
    }

    pub fn identities(&self) -> BTreeMap<String, String> {
        self.0
            .db
            .borrow()
            .entries
            .values()
            .filter(|r| !r.remote_deleted)
            .map(|r| (r.local_path.clone().unwrap(), r.entry_id.clone()))
            .collect()
    }

    pub fn verify_heads<'a>(
        &self,
        heads: impl IntoIterator<Item = &'a serde_json::Value>,
        files: &BTreeMap<String, crate::vault::File>,
    ) -> Result<()> {
        let db = self.0.db.borrow();
        let mut live = 0;
        let mut seen = HashSet::new();
        for head in heads {
            let id = head["entryId"].as_str().ok_or("Invalid entry ID")?;
            if !seen.insert(id) {
                return Err("Duplicate server entry".into());
            }
            let deleted = head["deleted"].as_bool().ok_or("Missing deletion flag")?;
            if deleted
                && (head.get("contentRef") != Some(&serde_json::Value::Null)
                    || head.get("rootCipherBytes") != Some(&serde_json::Value::Null))
            {
                return Err("Invalid server tombstone".into());
            }
            live += usize::from(!deleted);
            // An offline peer can first learn of a private file after it is
            // already deleted. Unknown tombstones intentionally have no row.
            let Some(row) = db.entries.get(id) else {
                if deleted {
                    continue;
                }
                return Err("Missing live server entry".into());
            };
            if !row.remote_known
                || row.remote_revision != row.base_revision
                || head["revision"] != row.remote_revision
                || deleted != row.remote_deleted
                || row.base_deleted != row.remote_deleted
            {
                return Err("Server revision mismatch".into());
            }
            if !deleted {
                Self::verify_content(&db, row, head, files)?;
            }
        }
        if live != db.entries.values().filter(|r| !r.remote_deleted).count() {
            return Err("Unexpected local entry without a server head".into());
        }
        Ok(())
    }

    // A correct digest alone cannot reveal a stale byte count or an
    // incorrect root that would break the next edit or download.
    fn verify_content(
        _db: &Index,
        row: &Record,
        head: &serde_json::Value,
        files: &BTreeMap<String, crate::vault::File>,
    ) -> Result<()> {
        use sync_content::{
            ContentRef,
            v3::{MAX_INDEX_CIPHER, OVERHEAD},
        };

        let file = row
            .local_path
            .as_ref()
            .and_then(|path| files.get(path))
            .ok_or("Missing installed file")?;
        let length = file.bytes.len();
        let size = head["rootCipherBytes"]
            .as_u64()
            .ok_or("Missing root size")?;
        let root = match row.remote_v3.as_ref() {
            Some(info)
                if info.uses_key(sync_runtime::VAULT_KEY_VERSION)
                    && info.length == Some(length as u64) =>
            {
                info.content_ref
            }
            #[cfg(feature = "correctness")]
            None => _db.legacy_root(row, length),
            _ => None,
        }
        .ok_or("Missing or invalid installed content descriptor")?;
        let valid_size = match root {
            ContentRef::WholeV2(_) => {
                size == sync_content::crypto::encrypted_blob_size(length) as u64
            }
            ContentRef::Block(_) => size == (length + OVERHEAD) as u64,
            ContentRef::Manifest(_) => {
                (OVERHEAD as u64 + 1..=MAX_INDEX_CIPHER as u64).contains(&size)
            }
        };
        if !row.local_known
            || row.local_deleted
            || row.base_path != row.remote_path
            || row.local_v3 != row.remote_v3
            || row.base_v3 != row.remote_v3
            || !valid_size
            || head["contentRef"] != serde_json::json!(root)
            || row.local_size.is_some_and(|size| size != length as f64)
        {
            return Err(format!("Installed content mismatch for {}", row.entry_id).into());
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
            ).into());
        }
        for row in db.entries.values() {
            if row.remote_deleted
                && row.base_deleted
                && !row.is_dirty()
                && !row.has_pending()
                && row.local_path_key.is_none()
            {
                continue;
            }
            if row.is_dirty()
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
    type Error = Error;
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
        // A first offline scan can still reference the cached whole file
        // before the V3 session has authenticated and converted its base.
        #[cfg(feature = "correctness")]
        let hashes = {
            let db = self.0.db.borrow();
            reads
                .blobs
                .iter()
                .map(|id| db.legacy.get(id).and_then(|r| r.hash.clone()))
                .collect()
        };
        #[cfg(not(feature = "correctness"))]
        let hashes = vec![None; reads.blobs.len()];
        let Some(writes) = plan.decide(rows, hashes)? else {
            #[cfg(feature = "correctness")]
            self.record(|peer| crate::replay::events::Event::Transaction { peer, rows: None });
            return Ok(false);
        };
        let count = writes.put.len() + writes.remove.len();
        self.0.db.borrow_mut().apply(writes)?;
        self.metrics().borrow_mut().store_rows_written += count;
        #[cfg(feature = "correctness")]
        self.record(|peer| crate::replay::events::Event::Transaction {
            peer,
            rows: Some(count),
        });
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

impl connection::Store for Store {
    type Error = Error;
    fn invalid(message: &str) -> Error {
        message.into()
    }
    async fn read(&self) -> Result<Option<Connection>> {
        Ok(self.0.remote.borrow().as_ref().map(|remote| Connection {
            local_vault_id: self.0.local.clone(),
            remote_vault_id: remote.clone(),
            last_pulled_cursor: self.cursor_value(),
        }))
    }
    async fn local_id(&self) -> Result<String> {
        Ok(self.0.local.clone())
    }
    async fn close(&self) -> Result<()> {
        Ok(())
    }
    async fn write(&self, value: &Connection) -> Result<()> {
        if value.local_vault_id != self.0.local || value.last_pulled_cursor != self.cursor_value() {
            return Err("Invalid simulated vault binding".into());
        }
        self.0.remote.replace(Some(value.remote_vault_id.clone()));
        Ok(())
    }
}

impl SessionStore for Store {
    type Error = Error;
    fn missing() -> Error {
        "Missing store".into()
    }
    fn changed() -> Error {
        "Store changed".into()
    }
    fn tables(&self) -> &impl Tables<Error: Into<Error>> {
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
        #[cfg(feature = "correctness")]
        self.record(|peer| crate::replay::events::Event::Checkpoint { peer, cursor });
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
    type Error = Error;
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
    fn stale(&self) -> Error {
        Error::StaleFile
    }
    fn changed(&self, error: &Error) -> bool {
        matches!(error, Error::StaleFile)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(feature = "correctness")]
    #[test]
    fn a_mutation_index_cannot_substitute_for_the_upload_queue() {
        let store = Store::default();
        let row = Record {
            entry_id: "a".into(),
            pending_mutation_id: Some("edit".into()),
            pending_status: Some(Status::Pending),
            pending_created_at: Some(1.),
            ..Default::default()
        };
        let key = pending(&row).unwrap();
        {
            let mut db = store.0.db.borrow_mut();
            db.mutations.insert("edit".into(), "a".into());
            db.entries.insert("a".into(), row);
        }
        assert!(store.checked_records().is_err());
        store.0.db.borrow_mut().pending.insert(key);
        assert!(store.checked_records().is_ok());
        store.0.db.borrow_mut().pending.insert((0, "orphan".into()));
        assert!(store.checked_records().is_err());
    }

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
