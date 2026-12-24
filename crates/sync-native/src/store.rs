//! Per-replica SQLite state. The core owns record normalization and decides all
//! mutations inside the same transaction that supplied their input records.
use rusqlite::{Connection, OpenFlags, OptionalExtension, Row, params};
use std::{fs, rc::Rc};
use sync_runtime::SessionStore;
use sync_runtime::application::pull::PullStore;
use sync_runtime::pull::Marker;
use sync_vault_store::{self as store, Lookup, Plan, Record, RemoteBlob, RemoteBlobs, Tables};

use crate::{
    Error, Result,
    app_data::{Replica, check_file, check_version},
    vault::Vault,
};

mod entries;
#[cfg(any(test, synch_adaptive_e2e))]
mod inspection;
mod plan_index;
pub use plan_index::PlanIndex;

const SCHEMA: &str = include_str!("store/schema.sql");
const SCHEMA_VERSION: u32 = 1;

/// The OS releases the advisory lock even when the process is killed. Keep its
/// inode in place so successive openers contend for the same lock.
struct Inner {
    db: Connection,
    replica: Replica,
    _lock: Option<fs::File>,
}
#[derive(Clone)]
pub struct Store(Rc<Inner>);
impl Store {
    fn check_paths(replica: &Replica) -> Result<()> {
        replica.check_root()?;
        let dir = replica.state_dir();
        if !dir.parent().unwrap().symlink_metadata()?.is_dir() || !dir.symlink_metadata()?.is_dir()
        {
            return Err(Error::Local("Invalid replica directory".into()));
        }
        for name in [
            "sync.sqlite",
            "sync.sqlite-wal",
            "sync.sqlite-shm",
            "sync.sqlite-journal",
            "writer.lock",
        ] {
            check_file(&dir.join(name))?;
        }
        Ok(())
    }
    pub(crate) fn open(
        replica: &Replica,
        server: &str,
        remote: &str,
        create: bool,
    ) -> Result<Self> {
        Self::check_paths(replica)?;
        let dir = replica.state_dir();
        let lock = fs::File::options()
            .create(true)
            .write(true)
            .truncate(false)
            .open(dir.join("writer.lock"))?;
        lock.try_lock().map_err(|e| match e {
            std::fs::TryLockError::WouldBlock => Error::Local(
                "Cannot lock vault: stop the running sync or watch process and retry.".into(),
            ),
            std::fs::TryLockError::Error(err) => err.into(),
        })?;
        let mut flags = OpenFlags::SQLITE_OPEN_READ_WRITE;
        if create {
            flags |= OpenFlags::SQLITE_OPEN_CREATE;
        }
        let mut db = Connection::open_with_flags(dir.join("sync.sqlite"), flags)?;
        db.pragma_update(None, "journal_mode", "WAL")?;
        db.pragma_update(None, "synchronous", "FULL")?;
        let tx = db.transaction()?;
        if create {
            tx.execute_batch(SCHEMA)?;
            tx.execute(
                "INSERT INTO metadata(singleton,local_id,server,remote_id) VALUES(1,?,?,?)",
                params![replica.id().to_string(), server, remote],
            )?;
        }
        check_version(&tx, SCHEMA_VERSION)?;
        let matches: bool = tx.query_row(
            "SELECT local_id=? AND server=? AND remote_id=? FROM metadata WHERE singleton=1",
            params![replica.id().to_string(), server, remote],
            |r| r.get(0),
        )?;
        if !matches {
            return Err(Error::Local(
                "Replica belongs to another server or vault".into(),
            ));
        }
        // Additive indexes also stay current when an older writer opens a
        // v1 replica. Read-only inspection never needs to install them.
        tx.execute_batch(entries::WATCH_INDEXES)?;
        tx.commit()?;
        Ok(Self(Rc::new(Inner {
            db,
            replica: replica.clone(),
            _lock: Some(lock),
        })))
    }
    pub(crate) fn inspect(replica: &Replica) -> Result<Self> {
        Self::check_paths(replica)?;
        let db = Connection::open_with_flags(
            replica.state_dir().join("sync.sqlite"),
            OpenFlags::SQLITE_OPEN_READ_ONLY,
        )?;
        check_version(&db, SCHEMA_VERSION)?;
        Ok(Self(Rc::new(Inner {
            db,
            replica: replica.clone(),
            _lock: None,
        })))
    }
    pub(crate) fn app_data(&self) -> &crate::app_data::AppData {
        &self.0.replica.data
    }
    pub(crate) fn vault(&self) -> Result<Vault> {
        if self.0._lock.is_none() {
            return Err(Error::Local("Sync requires the replica writer lock".into()));
        }
        let replica = &self.0.replica;
        let vault = Vault::new(&replica.root, replica.state_dir())?;
        replica.check_root()?;
        Ok(vault)
    }
    fn db(&self) -> &Connection {
        &self.0.db
    }
    pub fn identity(&self) -> Result<(String, String, u64)> {
        Ok(self
            .db()
            .query_row("SELECT local_id,remote_id,cursor FROM metadata", [], |r| {
                Ok((r.get(0)?, r.get(1)?, unsigned(r, 2)?))
            })?)
    }
    pub fn progress(&self) -> Result<(store::Progress, bool)> {
        Ok(self.db().query_row(
            "SELECT completed, total, EXISTS(SELECT 1 FROM entries WHERE pending_status IS NOT NULL) FROM metadata",
            [], |r| Ok((store::Progress {completed_entries:r.get(0)?,total_entries:r.get(1)?},r.get(2)?)),
        )?)
    }
    pub(crate) fn reconcile_entries(&self) -> Result<Vec<sync_runtime::reconcile::Entry>> {
        entries::scan(self.db())
    }
    fn commit(&self, plan: Plan, blobs: &[Option<RemoteBlob<Vec<u8>>>]) -> Result<bool> {
        let tx = self.db().unchecked_transaction()?;
        let reads = plan.reads();
        let records = entries::lookups(&tx, &reads.entries)?;
        let hashes = reads
            .blobs
            .iter()
            .map(|id| {
                tx.query_row("SELECT hash FROM blobs WHERE id=?", [id], |r| r.get(0))
                    .optional()
            })
            .collect::<rusqlite::Result<_>>()?;
        let Some(writes) = plan.decide(records, hashes)? else {
            return Ok(false);
        };
        tx.execute(
            "UPDATE metadata SET completed=completed+?, total=total+?",
            params![
                writes.progress.completed_entries,
                writes.progress.total_entries
            ],
        )?;
        for (entry, mutation) in writes.retire_uploads {
            tx.execute(
                "DELETE FROM upload_parts WHERE entry=? AND mutation=?",
                params![entry, mutation],
            )?;
        }
        for id in writes.remove {
            tx.execute("DELETE FROM entries WHERE id=?", [id])?;
        }
        entries::put(&tx, &writes.put)?;
        for index in writes.blobs {
            let b = store::remote_blob(blobs, index)?;
            tx.execute("INSERT INTO blobs VALUES(?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET hash=excluded.hash,bytes=excluded.bytes,entry_id=excluded.entry_id,cached_at=excluded.cached_at",params![b.blob_id,b.hash,b.bytes,b.entry_id,b.cached_at])?;
        }
        tx.commit()?;
        Ok(true)
    }
}
fn integer(n: u64) -> Result<i64> {
    i64::try_from(n).map_err(|_| Error::Local("Revision exceeds SQLite range".into()))
}
fn unsigned(row: &Row<'_>, i: usize) -> rusqlite::Result<u64> {
    let n: i64 = row.get(i)?;
    u64::try_from(n).map_err(|_| rusqlite::Error::IntegralValueOutOfRange(i, n))
}
impl Tables for Store {
    type Error = Error;
    async fn read(&self, q: &[Lookup]) -> Result<Vec<Vec<Record>>> {
        entries::lookups(self.db(), q)
    }
    async fn upload_part(&self, entry: &str, mutation: &str, part: &str) -> Result<Option<String>> {
        Ok(self
            .db()
            .query_row(
                "SELECT value FROM upload_parts WHERE entry=? AND mutation=? AND part=?",
                params![entry, mutation, part],
                |r| r.get(0),
            )
            .optional()?)
    }
    async fn write_upload_part(
        &self,
        entry: &str,
        mutation: &str,
        part: &str,
        expected: Option<&str>,
        value: &str,
    ) -> Result<bool> {
        let changed = self
            .db()
            .execute(
                "INSERT INTO upload_parts(entry,mutation,part,value)
             SELECT ?1,?2,?3,?4 FROM entries WHERE id=?1 AND pending_mutation_id=?2
             AND (SELECT value FROM upload_parts WHERE entry=?1 AND mutation=?2 AND part=?3) IS ?5
             ON CONFLICT(entry,mutation,part) DO UPDATE SET value=excluded.value",
                params![entry, mutation, part, value, expected],
            )
            .map_err(|error| {
                if error.sqlite_error_code() == Some(rusqlite::ErrorCode::DiskFull) {
                    Error::JournalFull
                } else {
                    error.into()
                }
            })?;
        Ok(changed == 1)
    }
    async fn transact(&self, plan: Plan) -> Result<bool> {
        self.commit(plan, &[])
    }
}
impl store::RemoteWrites for Store {
    type Error = Error;
    type Bytes = Vec<u8>;
    async fn commit_remote(&self, op: store::Op, blobs: RemoteBlobs<Vec<u8>>) -> Result<bool> {
        self.commit(Plan::new(op), &blobs)
    }
}
impl SessionStore for Store {
    async fn has_write_journals(&self) -> Result<bool> {
        Ok(!self.journal_ids()?.is_empty())
    }
    type Error = Error;
    fn missing() -> Error {
        Error::Local("Vault store is not attached".into())
    }
    fn changed() -> Error {
        Error::Local("Vault store changed".into())
    }
    fn tables(&self) -> &impl Tables<Error: Into<Error>> {
        self
    }
    fn deferred(&self) -> bool {
        true
    }
    async fn cursor(&self) -> Result<u64> {
        Ok(self.identity()?.2)
    }
    async fn checkpoint(&self, cursor: u64) -> Result<()> {
        let cursor = integer(cursor)?;
        // Flush the WAL at the durable page boundary after the ordered file writes.
        #[cfg(target_os = "macos")]
        self.db().pragma_update(None, "fullfsync", true)?;
        let result = self.db().execute("UPDATE metadata SET cursor=?", [cursor]);
        #[cfg(target_os = "macos")]
        self.db().pragma_update(None, "fullfsync", false)?;
        result?;
        Ok(())
    }
    async fn marked(&self, ids: &[String]) -> Result<Vec<bool>> {
        Ok(self
            .lookup(ids)
            .await?
            .iter()
            .map(Option::is_some)
            .collect())
    }
}
fn marker(row: &Row<'_>) -> rusqlite::Result<Marker> {
    Ok(Marker {
        entry_id: row.get(0)?,
        path: row.get(1)?,
        revision: unsigned(row, 2)?,
    })
}
impl PullStore for Store {
    async fn markers(&self) -> Result<Vec<Marker>> {
        Ok(self
            .db()
            .prepare("SELECT id,path,revision FROM markers")?
            .query_map([], marker)?
            .collect::<rusqlite::Result<_>>()?)
    }
    async fn lookup(&self, ids: &[String]) -> Result<Vec<Option<Marker>>> {
        let mut stmt = self
            .db()
            .prepare_cached("SELECT id,path,revision FROM markers WHERE id=?")?;
        Ok(ids
            .iter()
            .map(|id| stmt.query_row([id], marker).optional())
            .collect::<rusqlite::Result<_>>()?)
    }
    async fn save(&self, files: &[Marker]) -> Result<()> {
        let tx = self.db().unchecked_transaction()?;
        for m in files {
            tx.execute("INSERT INTO markers VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET path=excluded.path,revision=excluded.revision",params![m.entry_id,m.path,integer(m.revision)?])?;
        }
        tx.commit()?;
        Ok(())
    }
    async fn remove(&self, ids: &[String]) -> Result<()> {
        self.db().execute(
            "DELETE FROM markers WHERE id IN (SELECT value FROM json_each(?))",
            [serde_json::to_string(ids)?],
        )?;
        Ok(())
    }
}

impl sync_runtime::coordinator::Store for Store {
    type Error = Error;
    async fn owner(&self, path: &str) -> Result<Option<String>> {
        store::entry_id_for_path(self, path.into()).await
    }
    async fn path(&self, id: &str) -> Result<Option<String>> {
        store::path_for_entry(self, id.into()).await
    }
    fn stale(&self) -> Error {
        Error::StaleLocal
    }
    fn changed(&self, e: &Error) -> bool {
        matches!(e, Error::StaleLocal)
    }
}
impl sync_runtime::push::storage::Backend for Store {
    fn invalid(s: &str) -> Error {
        Error::Local(s.into())
    }
    fn entries(&self) -> &impl Tables<Error: Into<Error>> {
        self
    }
}
impl store::connection::Store for Store {
    type Error = Error;
    fn invalid(s: &str) -> Error {
        Error::Local(s.into())
    }
    async fn read(&self) -> Result<Option<store::connection::Connection>> {
        let (local_vault_id, remote_vault_id, last_pulled_cursor) = self.identity()?;
        Ok(Some(store::connection::Connection {
            local_vault_id,
            remote_vault_id,
            last_pulled_cursor,
        }))
    }
    async fn local_id(&self) -> Result<String> {
        Ok(self.identity()?.0)
    }
    async fn close(&self) -> Result<()> {
        Ok(())
    } // Last Store drop closes SQLite before releasing its lock.
    async fn write(&self, c: &store::connection::Connection) -> Result<()> {
        let (local, remote, _) = self.identity()?;
        if c.local_vault_id != local || c.remote_vault_id != remote {
            return Err(Error::Local("Store identity changed".into()));
        }
        self.checkpoint(c.last_pulled_cursor).await
    }
}
use sync_runtime::recovery::host::Stored;
impl Store {
    pub fn cached(&self, id: &str) -> Result<Option<(Option<String>, Vec<u8>)>> {
        Ok(self
            .db()
            .query_row("SELECT hash,bytes FROM blobs WHERE id=?", [id], |r| {
                Ok((r.get(0)?, r.get(1)?))
            })
            .optional()?)
    }
    pub fn cache(&self, id: &str, hash: &str, bytes: &[u8], entry: &str, time: f64) -> Result<()> {
        self.db().execute("INSERT INTO blobs VALUES(?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET hash=excluded.hash,bytes=excluded.bytes,entry_id=excluded.entry_id,cached_at=excluded.cached_at",params![id,hash,bytes,entry,time])?;
        Ok(())
    }
    pub fn journal_ids(&self) -> Result<Vec<String>> {
        Ok(self
            .db()
            .prepare("SELECT id FROM journal ORDER BY id")?
            .query_map([], |r| r.get(0))?
            .collect::<rusqlite::Result<_>>()?)
    }
    pub fn journal(&self, id: &str) -> Result<Option<Stored<Vec<u8>>>> {
        let row = self
            .db()
            .query_row(
                "SELECT intent,source,target FROM journal WHERE id=?",
                [id],
                |r| Ok((r.get::<_, String>(0)?, r.get(1)?, r.get(2)?)),
            )
            .optional()?;
        row.map(|(text, source, target)| {
            Ok(Stored {
                intent: serde_json::from_str(&text)?,
                source,
                target,
            })
        })
        .transpose()
    }
    pub fn put_journal(&self, j: &Stored<Vec<u8>>) -> Result<()> {
        self.db().execute("INSERT INTO journal VALUES(?,?,?,?) ON CONFLICT(id) DO UPDATE SET intent=excluded.intent,source=excluded.source,target=excluded.target",params![j.intent.entry_id(),serde_json::to_string(&j.intent)?,j.source,j.target])?;
        Ok(())
    }
    pub fn remove_journal(&self, id: &str) -> Result<()> {
        self.db().execute("DELETE FROM journal WHERE id=?", [id])?;
        Ok(())
    }
}
