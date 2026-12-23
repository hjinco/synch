//! Per-replica SQLite state. The core owns record normalization and decides all
//! mutations inside the same transaction that supplied their input records.
use rusqlite::{Connection, OpenFlags, OptionalExtension, Row, params};
use std::{fs, rc::Rc, thread};
use sync_runtime::SessionStore;
use sync_runtime::application::pull::PullStore;
use sync_runtime::pull::Marker;
use sync_vault_store::{self as store, Lookup, Plan, Record, RemoteBlob, RemoteBlobs, Tables};
use tokio::sync::{mpsc, oneshot};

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

type Job = Box<dyn FnOnce(&Connection) + Send + 'static>;

/// Field order guarantees SQLite closes before `writer.lock` is released.
struct WorkerState {
    db: Connection,
    _lock: fs::File,
}

/// Dedicated single-threaded SQLite worker for an open writable replica.
struct Worker {
    tx: Option<mpsc::UnboundedSender<Job>>,
    handle: Option<thread::JoinHandle<()>>,
}

impl Worker {
    fn spawn(db: Connection, lock: fs::File) -> Result<Self> {
        let (tx, mut rx) = mpsc::unbounded_channel::<Job>();
        let handle = thread::Builder::new()
            .name("synch-sqlite".into())
            .spawn(move || {
                let state = WorkerState { db, _lock: lock };
                while let Some(job) = rx.blocking_recv() {
                    job(&state.db);
                }
                drop(state);
            })?;
        Ok(Self {
            tx: Some(tx),
            handle: Some(handle),
        })
    }

    async fn call<T: Send + 'static>(
        &self,
        work: impl FnOnce(&Connection) -> Result<T> + Send + 'static,
    ) -> Result<T> {
        let (reply_tx, reply_rx) = oneshot::channel();
        self.tx
            .as_ref()
            .ok_or_else(|| Error::Local("SQLite worker stopped".into()))?
            .send(Box::new(move |db| {
                let _ = reply_tx.send(work(db));
            }))
            .map_err(|_| Error::Local("SQLite worker stopped".into()))?;
        reply_rx
            .await
            .map_err(|_| Error::Local("SQLite worker stopped".into()))?
    }

    /// Synchronous dispatch safe both outside a Tokio runtime and inside `Handle::enter()`.
    fn call_sync<T: Send + 'static>(
        &self,
        work: impl FnOnce(&Connection) -> Result<T> + Send + 'static,
    ) -> Result<T> {
        let (reply_tx, reply_rx) = std::sync::mpsc::sync_channel(1);
        self.tx
            .as_ref()
            .ok_or_else(|| Error::Local("SQLite worker stopped".into()))?
            .send(Box::new(move |db| {
                let _ = reply_tx.send(work(db));
            }))
            .map_err(|_| Error::Local("SQLite worker stopped".into()))?;
        reply_rx
            .recv()
            .map_err(|_| Error::Local("SQLite worker stopped".into()))?
    }
}

impl Drop for Worker {
    fn drop(&mut self) {
        self.tx.take();
        if let Some(handle) = self.handle.take() {
            let _ = handle.join();
        }
    }
}

enum Backend {
    Worker(Worker),
    Direct(Connection),
}

/// The OS releases the advisory lock even when the process is killed. Keep its
/// inode in place so successive openers contend for the same lock.
struct Inner {
    backend: Backend,
    replica: Replica,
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
        lock.try_lock()
            .map_err(|e| Error::Local(format!("Cannot lock vault: {e}")))?;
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
        let worker = Worker::spawn(db, lock)?;
        Ok(Self(Rc::new(Inner {
            backend: Backend::Worker(worker),
            replica: replica.clone(),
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
            backend: Backend::Direct(db),
            replica: replica.clone(),
        })))
    }
    pub(crate) fn app_data(&self) -> &crate::app_data::AppData {
        &self.0.replica.data
    }
    pub(crate) fn vault(&self) -> Result<Vault> {
        if !matches!(self.0.backend, Backend::Worker(_)) {
            return Err(Error::Local("Sync requires the replica writer lock".into()));
        }
        let replica = &self.0.replica;
        let vault = Vault::new(&replica.root, replica.state_dir())?;
        replica.check_root()?;
        Ok(vault)
    }
    async fn call<T: Send + 'static>(
        &self,
        work: impl FnOnce(&Connection) -> Result<T> + Send + 'static,
    ) -> Result<T> {
        match &self.0.backend {
            Backend::Worker(worker) => worker.call(work).await,
            Backend::Direct(db) => work(db),
        }
    }
    fn call_sync<T: Send + 'static>(
        &self,
        work: impl FnOnce(&Connection) -> Result<T> + Send + 'static,
    ) -> Result<T> {
        match &self.0.backend {
            Backend::Worker(worker) => worker.call_sync(work),
            Backend::Direct(db) => work(db),
        }
    }
    #[cfg(test)]
    pub(crate) fn with_db<T: Send + 'static>(
        &self,
        work: impl FnOnce(&Connection) -> T + Send + 'static,
    ) -> T {
        self.call_sync(move |db| Ok(work(db))).unwrap()
    }
    pub fn identity(&self) -> Result<(String, String, u64)> {
        self.call_sync(read_identity)
    }
    pub(crate) async fn identity_async(&self) -> Result<(String, String, u64)> {
        self.call(read_identity).await
    }
    pub fn progress(&self) -> Result<(store::Progress, bool)> {
        self.call_sync(read_progress)
    }
    pub(crate) async fn progress_async(&self) -> Result<(store::Progress, bool)> {
        self.call(read_progress).await
    }
    pub(crate) async fn reconcile_entries(&self) -> Result<Vec<sync_runtime::reconcile::Entry>> {
        self.call(entries::scan).await
    }
}

fn read_identity(db: &Connection) -> Result<(String, String, u64)> {
    Ok(
        db.query_row("SELECT local_id,remote_id,cursor FROM metadata", [], |r| {
            Ok((r.get(0)?, r.get(1)?, unsigned(r, 2)?))
        })?,
    )
}

fn read_progress(db: &Connection) -> Result<(store::Progress, bool)> {
    Ok(db.query_row(
        "SELECT completed, total, EXISTS(SELECT 1 FROM entries WHERE pending_status IS NOT NULL) FROM metadata",
        [],
        |r| {
            Ok((
                store::Progress {
                    completed_entries: r.get(0)?,
                    total_entries: r.get(1)?,
                },
                r.get(2)?,
            ))
        },
    )?)
}

fn commit_on(db: &Connection, plan: Plan, blobs: &[Option<RemoteBlob<Vec<u8>>>]) -> Result<bool> {
    let tx = db.unchecked_transaction()?;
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
        let lookups = q.to_vec();
        self.call(move |db| entries::lookups(db, &lookups)).await
    }
    async fn upload_part(&self, entry: &str, mutation: &str, part: &str) -> Result<Option<String>> {
        let entry = entry.to_owned();
        let mutation = mutation.to_owned();
        let part = part.to_owned();
        self.call(move |db| {
            Ok(db
                .query_row(
                    "SELECT value FROM upload_parts WHERE entry=? AND mutation=? AND part=?",
                    params![entry, mutation, part],
                    |r| r.get(0),
                )
                .optional()?)
        })
        .await
    }
    async fn write_upload_part(
        &self,
        entry: &str,
        mutation: &str,
        part: &str,
        expected: Option<&str>,
        value: &str,
    ) -> Result<bool> {
        let entry = entry.to_owned();
        let mutation = mutation.to_owned();
        let part = part.to_owned();
        let expected = expected.map(str::to_owned);
        let value = value.to_owned();
        self.call(move |db| {
            let changed = db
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
        })
        .await
    }
    async fn transact(&self, plan: Plan) -> Result<bool> {
        self.call(move |db| commit_on(db, plan, &[])).await
    }
}
impl store::RemoteWrites for Store {
    type Error = Error;
    type Bytes = Vec<u8>;
    async fn commit_remote(&self, op: store::Op, blobs: RemoteBlobs<Vec<u8>>) -> Result<bool> {
        let owned_blobs: Vec<Option<RemoteBlob<Vec<u8>>>> = blobs
            .iter()
            .map(|slot| {
                slot.as_ref().map(|b| RemoteBlob {
                    blob_id: b.blob_id.clone(),
                    hash: b.hash.clone(),
                    entry_id: b.entry_id.clone(),
                    bytes: b.bytes.clone(),
                    cached_at: b.cached_at,
                })
            })
            .collect();
        let plan = Plan::new(op);
        self.call(move |db| commit_on(db, plan, &owned_blobs)).await
    }
}
impl SessionStore for Store {
    async fn has_write_journals(&self) -> Result<bool> {
        Ok(!self.journal_ids().await?.is_empty())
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
        Ok(self.identity_async().await?.2)
    }
    async fn checkpoint(&self, cursor: u64) -> Result<()> {
        let cursor = integer(cursor)?;
        self.call(move |db| {
            // Flush the WAL at the durable page boundary after the ordered file writes.
            #[cfg(target_os = "macos")]
            db.pragma_update(None, "fullfsync", true)?;
            let result = db.execute("UPDATE metadata SET cursor=?", [cursor]);
            #[cfg(target_os = "macos")]
            db.pragma_update(None, "fullfsync", false)?;
            result?;
            Ok(())
        })
        .await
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
        self.call(|db| {
            Ok(db
                .prepare("SELECT id,path,revision FROM markers")?
                .query_map([], marker)?
                .collect::<rusqlite::Result<_>>()?)
        })
        .await
    }
    async fn lookup(&self, ids: &[String]) -> Result<Vec<Option<Marker>>> {
        let ids = ids.to_vec();
        self.call(move |db| {
            let mut stmt = db.prepare_cached("SELECT id,path,revision FROM markers WHERE id=?")?;
            Ok(ids
                .iter()
                .map(|id| stmt.query_row([id], marker).optional())
                .collect::<rusqlite::Result<_>>()?)
        })
        .await
    }
    async fn save(&self, files: &[Marker]) -> Result<()> {
        let files: Vec<(String, String, i64)> = files
            .iter()
            .map(|m| Ok((m.entry_id.clone(), m.path.clone(), integer(m.revision)?)))
            .collect::<Result<_>>()?;
        self.call(move |db| {
            let tx = db.unchecked_transaction()?;
            for (entry_id, path, revision) in files {
                tx.execute("INSERT INTO markers VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET path=excluded.path,revision=excluded.revision",params![entry_id,path,revision])?;
            }
            tx.commit()?;
            Ok(())
        })
        .await
    }
    async fn remove(&self, ids: &[String]) -> Result<()> {
        let encoded = serde_json::to_string(ids)?;
        self.call(move |db| {
            db.execute(
                "DELETE FROM markers WHERE id IN (SELECT value FROM json_each(?))",
                [encoded],
            )?;
            Ok(())
        })
        .await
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
        let (local_vault_id, remote_vault_id, last_pulled_cursor) = self.identity_async().await?;
        Ok(Some(store::connection::Connection {
            local_vault_id,
            remote_vault_id,
            last_pulled_cursor,
        }))
    }
    async fn local_id(&self) -> Result<String> {
        Ok(self.identity_async().await?.0)
    }
    async fn close(&self) -> Result<()> {
        Ok(())
    } // Last Store drop closes SQLite before releasing its lock.
    async fn write(&self, c: &store::connection::Connection) -> Result<()> {
        let (local, remote, _) = self.identity_async().await?;
        if c.local_vault_id != local || c.remote_vault_id != remote {
            return Err(Error::Local("Store identity changed".into()));
        }
        self.checkpoint(c.last_pulled_cursor).await
    }
}
use sync_runtime::recovery::host::Stored;
impl Store {
    pub async fn cached(&self, id: &str) -> Result<Option<(Option<String>, Vec<u8>)>> {
        let id = id.to_owned();
        self.call(move |db| {
            Ok(db
                .query_row("SELECT hash,bytes FROM blobs WHERE id=?", [id], |r| {
                    Ok((r.get(0)?, r.get(1)?))
                })
                .optional()?)
        })
        .await
    }
    pub async fn cache(
        &self,
        id: &str,
        hash: &str,
        bytes: &[u8],
        entry: &str,
        time: f64,
    ) -> Result<()> {
        let id = id.to_owned();
        let hash = hash.to_owned();
        let bytes = bytes.to_vec();
        let entry = entry.to_owned();
        self.call(move |db| {
            db.execute("INSERT INTO blobs VALUES(?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET hash=excluded.hash,bytes=excluded.bytes,entry_id=excluded.entry_id,cached_at=excluded.cached_at",params![id,hash,bytes,entry,time])?;
            Ok(())
        })
        .await
    }
    pub async fn journal_ids(&self) -> Result<Vec<String>> {
        self.call(|db| {
            Ok(db
                .prepare("SELECT id FROM journal ORDER BY id")?
                .query_map([], |r| r.get(0))?
                .collect::<rusqlite::Result<_>>()?)
        })
        .await
    }
    pub async fn journal(&self, id: &str) -> Result<Option<Stored<Vec<u8>>>> {
        let id = id.to_owned();
        self.call(move |db| {
            let row = db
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
        })
        .await
    }
    pub async fn put_journal(&self, j: &Stored<Vec<u8>>) -> Result<()> {
        let id = j.intent.entry_id().to_owned();
        let intent = serde_json::to_string(&j.intent)?;
        let source = j.source.clone();
        let target = j.target.clone();
        self.call(move |db| {
            db.execute("INSERT INTO journal VALUES(?,?,?,?) ON CONFLICT(id) DO UPDATE SET intent=excluded.intent,source=excluded.source,target=excluded.target",params![id,intent,source,target])?;
            Ok(())
        })
        .await
    }
    pub async fn remove_journal(&self, id: &str) -> Result<()> {
        let id = id.to_owned();
        self.call(move |db| {
            db.execute("DELETE FROM journal WHERE id=?", [id])?;
            Ok(())
        })
        .await
    }
}
