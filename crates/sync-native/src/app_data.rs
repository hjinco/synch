//! One native application data directory per OS user. Registration is explicit:
//! merely inspecting an unconnected directory never creates a replica.
use crate::{Error, Result, credentials::Credentials, store::Store};
use rusqlite::{Connection, OpenFlags, OptionalExtension, params};
use std::{
    env, fs, io,
    path::{Path, PathBuf},
    time::UNIX_EPOCH,
};
use uuid::Uuid;

mod deployment;

#[derive(Clone)]
pub struct AppData(PathBuf);

#[derive(Clone)]
pub struct Replica {
    pub(crate) data: AppData,
    pub(crate) root: PathBuf,
    directory_id: String,
    id: Uuid,
    dir: PathBuf,
}

impl Replica {
    pub fn id(&self) -> Uuid {
        self.id
    }
    pub fn state_dir(&self) -> &Path {
        &self.dir
    }

    // This marker is local to a single replica. No directory identity or
    // cross-replica identifier is stored in a trace or exported to support.
    pub(crate) fn trace_marker(&self) -> PathBuf {
        use sha2::{Digest, Sha256};
        let tag = Sha256::new()
            .chain_update(self.id.as_bytes())
            .chain_update(self.directory_id.as_bytes())
            .finalize();
        self.dir.join(format!("trace.scope-{tag:x}"))
    }

    pub fn open(&self, server: &str, remote: &str) -> Result<Store> {
        let store = Store::open(self, server, remote, false)?;
        // A disconnect can commit between lookup and acquiring the writer lock.
        let db = Connection::open_with_flags(
            self.data.registry_path()?,
            OpenFlags::SQLITE_OPEN_READ_ONLY,
        )?;
        check_version(&db, 1)?;
        self.require_registered(&db)?;
        Ok(store)
    }
    fn require_registered(&self, db: &Connection) -> Result<()> {
        if registered_id(db, &self.directory_id)? != Some(self.id.to_string()) {
            return Err(Error::Local(
                "Vault connection changed. Please retry.".into(),
            ));
        }
        Ok(())
    }

    /// Retain the last store for an immediate reconnect to the same remote.
    /// Once a different vault has used this folder its old baseline is unsafe.
    pub fn disconnect(&self, expected: &Credentials) -> Result<()> {
        let _credentials_lock = self.data.lock_credentials()?;
        let mut state = self.data.credentials()?;
        state.require_same_session(expected)?;
        let key = state
            .vaults
            .remove(&self.id)
            .ok_or_else(|| Error::Local("Vault already disconnected".into()))?;
        let mut db = Connection::open_with_flags(
            self.data.registry_path()?,
            OpenFlags::SQLITE_OPEN_READ_WRITE,
        )?;
        let tx = db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        check_version(&tx, 1)?;
        self.require_registered(&tx)?;
        let _writer = Store::open(self, &state.api_base_url, &key.remote_vault_id, false)?;
        ensure_detached_table(&tx)?;
        tx.execute(
            "INSERT OR REPLACE INTO detached_replicas(directory_id,id,server,remote_id) VALUES(?,?,?,?)",
            params![
                self.directory_id,
                self.id.to_string(),
                state.api_base_url,
                key.remote_vault_id
            ],
        )?;
        tx.execute(
            "DELETE FROM replicas WHERE directory_id=?",
            [&self.directory_id],
        )?;
        // Fail closed on interruption: a registered replica without a key can
        // be unlocked again, but a detached replica must never retain its key.
        self.data.save_credentials(&state)?;
        tx.commit()?;
        Ok(())
    }
    pub fn inspect(&self) -> Result<Store> {
        Store::inspect(self)
    }
    pub(crate) fn check_root(&self) -> Result<()> {
        if directory_id(&self.root, false)?.as_ref() != Some(&self.directory_id) {
            return Err(Error::Local(
                "Vault directory was replaced. Reconnect the directory.".into(),
            ));
        }
        Ok(())
    }
}

fn directory_id(path: &Path, register: bool) -> Result<Option<String>> {
    let meta = path.symlink_metadata()?;
    if !meta.is_dir() {
        return Err(Error::Local("Expected a vault directory".into()));
    }
    #[cfg(unix)]
    let (volume, file) = {
        use std::os::unix::fs::MetadataExt;
        (meta.dev(), meta.ino())
    };
    #[cfg(windows)]
    let (volume, file) = {
        let handle = winapi_util::Handle::from_path_any(path)?;
        let info = winapi_util::file::information(&handle)?;
        (info.volume_serial_number(), info.file_index())
    };
    // A filesystem can recycle an inode after a folder is deleted.
    let birth = match meta.created() {
        Ok(t) => t.duration_since(UNIX_EPOCH).ok(),
        Err(e) if e.kind() == io::ErrorKind::Unsupported => None,
        Err(e) => return Err(e.into()),
    };
    if let Some(time) = birth.filter(|time| !time.is_zero() && file != 0) {
        return Ok(Some(format!("{volume}:{file}:{}", time.as_nanos())));
    }
    let Some(marker) = directory_marker(path, register)? else {
        return Ok(None);
    };
    if file == 0 {
        // A copied marker alone cannot distinguish two directories on this volume.
        use sha2::{Digest, Sha256};
        return Ok(Some(format!(
            "{volume}:path:{:x}:{marker}",
            Sha256::digest(path_key(path))
        )));
    }
    Ok(Some(format!("{volume}:{file}:{marker}")))
}

// On filesystems without birth times an inode alone could attach a new folder
// to an old deletion baseline. Only those filesystems need a local nonce.
fn directory_marker(root: &Path, register: bool) -> Result<Option<Uuid>> {
    use std::io::{Read, Write};
    let dir = root.join(".synch");
    match dir.symlink_metadata() {
        Ok(m) if m.is_dir() => (),
        Ok(_) => return Err(Error::Local("Invalid vault staging directory".into())),
        Err(e) if e.kind() == io::ErrorKind::NotFound && register => private_dir(&dir)?,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(e.into()),
    }
    let path = dir.join("directory-id");
    check_file(&path)?;
    if register && !path.try_exists()? {
        let mut staged = tempfile::NamedTempFile::new_in(&dir)?;
        staged.write_all(Uuid::new_v4().as_bytes())?;
        staged.as_file().sync_all()?;
        match staged.persist_noclobber(&path) {
            Ok(_) => (),
            Err(e) if e.error.kind() == io::ErrorKind::AlreadyExists => (),
            Err(e) => return Err(e.error.into()),
        }
        crate::vault::sync_dir(&dir)?;
        crate::vault::sync_dir(root)?;
    }
    let file = match fs::File::open(&path) {
        Ok(file) => file,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(e.into()),
    };
    let mut bytes = Vec::new();
    file.take(17).read_to_end(&mut bytes)?;
    Ok(Some(Uuid::from_slice(&bytes).map_err(|_| {
        Error::Local("Invalid vault directory ID".into())
    })?))
}

pub(crate) fn private_dir(path: &Path) -> Result<()> {
    let mut builder = fs::DirBuilder::new();
    builder.recursive(true);
    #[cfg(unix)]
    std::os::unix::fs::DirBuilderExt::mode(&mut builder, 0o700);
    builder.create(path)?;
    if !path.symlink_metadata()?.is_dir() {
        return Err(Error::Local(format!(
            "Invalid Synch directory: {}",
            path.display()
        )));
    }
    Ok(())
}

pub(crate) fn trace_marker_exists(path: &Path) -> Result<bool> {
    match path.symlink_metadata() {
        Ok(m) if m.is_file() && m.len() == 0 => Ok(true),
        Ok(_) => Err(Error::Local("Invalid trace scope marker".into())),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(false),
        Err(e) => Err(e.into()),
    }
}

pub(crate) fn check_file(path: &Path) -> Result<()> {
    match path.symlink_metadata() {
        Ok(m) if m.is_file() => Ok(()),
        Ok(_) => Err(Error::Local(format!(
            "Invalid Synch file: {}",
            path.display()
        ))),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(e.into()),
    }
}

impl AppData {
    pub fn locate() -> Result<Self> {
        let path = match env::var_os("SYNCH_DATA_DIR") {
            Some(dir) => PathBuf::from(dir),
            None => dirs::data_local_dir()
                .ok_or_else(|| Error::Local("Cannot locate the user data directory".into()))?
                .join(if cfg!(target_os = "linux") {
                    "synch"
                } else {
                    "Synch"
                }),
        };
        Self::at(&path)
    }
    pub fn at(path: &Path) -> Result<Self> {
        if !path.is_absolute()
            || path
                .components()
                .any(|c| c == std::path::Component::ParentDir)
        {
            return Err(Error::Local(
                "Expected an absolute Synch data directory without '..'".into(),
            ));
        }
        // Resolve existing symlinks even when first-run directories don't exist yet.
        let mut ancestor = path;
        while !ancestor.try_exists()? {
            ancestor = ancestor
                .parent()
                .ok_or_else(|| Error::Local("Missing data root".into()))?;
        }
        Ok(Self(ancestor.canonicalize()?.join(
            path.strip_prefix(ancestor).expect("ancestor of path"),
        )))
    }
    pub fn path(&self) -> &Path {
        &self.0
    }

    fn vault_root(&self, path: &Path) -> Result<PathBuf> {
        let root = path.canonicalize()?;
        if root.starts_with(&self.0) || self.0.starts_with(&root) {
            return Err(Error::Local(
                "Vault and Synch data directories must be separate".into(),
            ));
        }
        Ok(root)
    }

    fn registry_path(&self) -> Result<PathBuf> {
        for name in [
            "vaults.sqlite",
            "vaults.sqlite-journal",
            "vaults.sqlite-shm",
            "vaults.sqlite-wal",
        ] {
            check_file(&self.0.join(name))?;
        }
        Ok(self.0.join("vaults.sqlite"))
    }
    fn replica(&self, root: PathBuf, directory_id: String, id: String) -> Result<Replica> {
        let id = id
            .parse::<Uuid>()
            .map_err(|_| Error::Local("Invalid registered replica ID".into()))?;
        Ok(Replica {
            data: self.clone(),
            root,
            directory_id,
            id,
            dir: self.0.join("vaults").join(id.to_string()),
        })
    }
    pub fn lookup(&self, path: &Path) -> Result<Option<Replica>> {
        let root = self.vault_root(path)?;
        let Some(dir_id) = directory_id(&root, false)? else {
            return Ok(None);
        };
        self.lookup_id(&dir_id)?
            .map(|id| self.replica(root, dir_id, id))
            .transpose()
    }

    fn lookup_id(&self, dir_id: &str) -> Result<Option<String>> {
        let path = self.registry_path()?;
        if !path.try_exists()? {
            return Ok(None);
        }
        let db = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
        check_version(&db, 1)?;
        registered_id(&db, dir_id)
    }

    /// Forget recordings for this physical directory, including previously
    /// disconnected replicas. A marker grants only deletion, never access
    /// to a key, a sync store, or another replica's exported history.
    pub fn clear_traces(&self, path: &Path) -> Result<()> {
        let root = self.vault_root(path)?;
        let Some(dir_id) = directory_id(&root, false)? else {
            return Err(Error::Local("No local replica".into()));
        };
        let active = self.lookup_id(&dir_id)?;
        let vaults = self.0.join("vaults");
        if !vaults.symlink_metadata()?.is_dir() {
            return Err(Error::Local("Invalid replica directory".into()));
        }
        let mut found = false;
        for entry in fs::read_dir(vaults)? {
            let entry = entry?;
            if !entry.file_type()?.is_dir() {
                continue;
            }
            let name = entry.file_name();
            let Some(name) = name.to_str() else { continue };
            let Ok(replica) = self.replica(root.clone(), dir_id.clone(), name.to_owned()) else {
                continue;
            };
            if name != replica.id.to_string() {
                continue;
            }
            if active.as_deref() == Some(name) || trace_marker_exists(&replica.trace_marker())? {
                replica.clear_trace()?;
                found = true;
            }
        }
        if !found {
            return Err(Error::Local("No local replica or recording".into()));
        }
        Ok(())
    }

    /// Initialize a store before publishing its registration. Contending clients
    /// serialize the short registration transaction and reuse the committed ID.
    pub fn connect(&self, path: &Path, server: &str, remote: &str) -> Result<(Replica, Store)> {
        let root = self.vault_root(path)?;
        let dir_id = directory_id(&root, true)?
            .ok_or_else(|| Error::Local("Directory ID disappeared during registration".into()))?;
        private_dir(&self.0)?;
        let mut db = Connection::open(self.registry_path()?)?;
        let tx = db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        if schema_version(&tx)? == 0 {
            tx.execute_batch(
                "CREATE TABLE replicas(
                path BLOB NOT NULL, directory_id TEXT PRIMARY KEY NOT NULL, id TEXT NOT NULL UNIQUE);
                PRAGMA user_version=1;",
            )?;
        }
        check_version(&tx, 1)?;
        let path = path_key(&root);
        let existing = match registered_id(&tx, &dir_id)? {
            Some(id) => Some(id),
            None => take_detached(&tx, &dir_id, server, remote)?,
        };
        let created = existing.is_none();
        let id = existing.unwrap_or_else(|| Uuid::new_v4().to_string());
        let replica = self.replica(root, dir_id, id)?;
        tx.execute(
            "INSERT INTO replicas(path,directory_id,id) VALUES(?,?,?)
             ON CONFLICT(directory_id) DO UPDATE SET path=excluded.path",
            params![path, replica.directory_id, replica.id.to_string()],
        )?;
        if created {
            private_dir(&self.0.join("vaults"))?;
            private_dir(replica.state_dir())?;
        }
        let store = Store::open(&replica, server, remote, created)?;
        if created {
            crate::vault::sync_dir(replica.state_dir())?;
            crate::vault::sync_dir(&self.0.join("vaults"))?;
            crate::vault::sync_dir(&self.0)?;
        }
        tx.commit()?;
        Ok((replica, store))
    }
}

// Persist OS-defined path bytes. Rust's internal OsStr encoding is unspecified.
#[cfg(unix)]
fn path_key(path: &Path) -> Vec<u8> {
    use std::os::unix::ffi::OsStrExt;
    path.as_os_str().as_bytes().to_vec()
}
#[cfg(windows)]
fn path_key(path: &Path) -> Vec<u8> {
    use std::os::windows::ffi::OsStrExt;
    path.as_os_str()
        .encode_wide()
        .flat_map(u16::to_le_bytes)
        .collect()
}
fn ensure_detached_table(db: &Connection) -> Result<()> {
    db.execute_batch(
        "CREATE TABLE IF NOT EXISTS detached_replicas(
        directory_id TEXT PRIMARY KEY NOT NULL, id TEXT NOT NULL UNIQUE,
        server TEXT NOT NULL, remote_id TEXT NOT NULL);",
    )?;
    Ok(())
}
// Consume the previous association only if the new registration commits.
// A switch leaves the old store on disk but retires its deletion baseline.
fn take_detached(
    db: &Connection,
    directory_id: &str,
    server: &str,
    remote: &str,
) -> Result<Option<String>> {
    ensure_detached_table(db)?;
    let prior: Option<Option<String>> = db
        .query_row(
            "DELETE FROM detached_replicas WHERE directory_id=?
             RETURNING CASE WHEN server=? AND remote_id=? THEN id END",
            params![directory_id, server, remote],
            |row| row.get(0),
        )
        .optional()?;
    Ok(prior.flatten())
}
fn registered_id(db: &Connection, directory_id: &str) -> Result<Option<String>> {
    Ok(db
        .query_row(
            "SELECT id FROM replicas WHERE directory_id=?",
            [directory_id],
            |r| r.get(0),
        )
        .optional()?)
}
fn schema_version(db: &Connection) -> Result<u32> {
    Ok(db.pragma_query_value(None, "user_version", |r| r.get(0))?)
}
pub(crate) fn check_version(db: &Connection, expected: u32) -> Result<()> {
    let version = schema_version(db)?;
    if version != expected {
        return Err(Error::Local(format!(
            "Unsupported Synch database version {version}"
        )));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use sync_runtime::SessionStore;

    fn save_key(replica: &Replica, server: &str, remote: &str) -> Credentials {
        replica
            .data
            .update_credentials(|state| {
                state.api_base_url = server.into();
                state.session_token = String::from("session").into();
                state.vaults.insert(
                    replica.id(),
                    crate::credentials::VaultKey {
                        remote_vault_id: remote.into(),
                        user_id: "user".into(),
                        key: String::from("test").into(),
                    },
                );
                Ok(())
            })
            .unwrap();
        replica.data.credentials().unwrap()
    }

    #[test]
    fn clear_includes_retired_recordings_only_for_this_directory() {
        use crate::trace::Recording;
        use sync_trace::archive::Archive;
        let root = tempfile::tempdir().unwrap();
        let other = tempfile::tempdir().unwrap();
        let dir = tempfile::tempdir().unwrap();
        let data = AppData::at(dir.path()).unwrap();
        let empty = Archive::default().finish().unwrap();
        let record = |replica: &Replica| {
            let log = Recording::open(replica, [1, 2, 3]).unwrap();
            log.startup(sync_trace::Startup::StoreFailed);
            assert!(log.finish());
            assert_ne!(replica.export_trace().unwrap(), empty);
        };
        let (unrelated, _) = data.connect(other.path(), "server", "a").unwrap();
        record(&unrelated);
        let (first, _) = data.connect(root.path(), "server", "a").unwrap();
        assert!(!first.trace_marker().exists());
        record(&first);
        first.disconnect(&save_key(&first, "server", "a")).unwrap();
        assert!(data.lookup(root.path()).unwrap().is_none());
        data.clear_traces(root.path()).unwrap();
        assert_eq!(first.export_trace().unwrap(), empty);
        let (same, _) = data.connect(root.path(), "server", "a").unwrap();
        record(&same);
        same.disconnect(&save_key(&same, "server", "a")).unwrap();
        let (fresh, _) = data.connect(root.path(), "server", "b").unwrap();
        assert_ne!(first.id(), fresh.id());
        assert_eq!(fresh.export_trace().unwrap(), empty);
        record(&fresh);
        data.clear_traces(root.path()).unwrap();
        assert_eq!(first.export_trace().unwrap(), empty);
        assert_eq!(fresh.export_trace().unwrap(), empty);
        assert_ne!(unrelated.export_trace().unwrap(), empty);
        let expected = unrelated.export_trace().unwrap();
        let forged = data
            .replica(
                root.path().into(),
                first.directory_id.clone(),
                unrelated.id().to_string(),
            )
            .unwrap();
        fs::create_dir(forged.trace_marker()).unwrap();
        assert!(data.clear_traces(root.path()).is_err());
        assert_eq!(unrelated.export_trace().unwrap(), expected);
        assert_eq!(data.lookup(root.path()).unwrap().unwrap().id(), fresh.id());
    }

    #[test]
    fn disconnect_preserves_recovery_and_reuses_only_the_last_matching_store() {
        let temp = tempfile::tempdir().unwrap();
        let data = AppData::at(&temp.path().join("data")).unwrap();
        let root = temp.path().join("notes");
        fs::create_dir(&root).unwrap();
        fs::write(root.join("note.md"), "local changes").unwrap();
        let (original, writer) = data.connect(&root, "server", "a").unwrap();
        futures_executor::block_on(writer.checkpoint(42)).unwrap();
        drop(writer);
        let path = original.state_dir().join("sync.sqlite");
        Connection::open(&path)
            .unwrap()
            .execute(
                "INSERT INTO journal(id,intent) VALUES('pending','test')",
                [],
            )
            .unwrap();
        original
            .disconnect(&save_key(&original, "server", "a"))
            .unwrap();
        assert!(data.lookup(&root).unwrap().is_none());

        // Failed registration must not consume the saved association.
        let backup = path.with_extension("backup");
        fs::rename(&path, &backup).unwrap();
        assert!(data.connect(&root, "server", "a").is_err());
        assert!(data.lookup(&root).unwrap().is_none());
        fs::rename(&backup, &path).unwrap();
        let (resumed, writer) = data.connect(&root, "server", "a").unwrap();
        assert_eq!(resumed.id(), original.id());
        assert_eq!(writer.identity().unwrap().2, 42);
        drop(writer);
        resumed
            .disconnect(&save_key(&resumed, "server", "a"))
            .unwrap();
        let (other, writer) = data.connect(&root, "other-server", "a").unwrap();
        assert_ne!(other.id(), original.id());
        assert_eq!(writer.identity().unwrap().2, 0);
        drop(writer);
        other
            .disconnect(&save_key(&other, "other-server", "a"))
            .unwrap();
        let (fresh, writer) = data.connect(&root, "server", "a").unwrap();
        assert_ne!(fresh.id(), original.id());
        assert_eq!(writer.identity().unwrap().2, 0);
        assert_eq!(
            fs::read_to_string(root.join("note.md")).unwrap(),
            "local changes"
        );
        assert_eq!(original.inspect().unwrap().identity().unwrap().2, 42);
        let intent: String = Connection::open(path)
            .unwrap()
            .query_row("SELECT intent FROM journal WHERE id='pending'", [], |row| {
                row.get(0)
            })
            .unwrap();
        assert_eq!(intent, "test");
    }

    #[test]
    fn disconnect_rejects_a_changed_session_and_only_forgets_the_selected_key() {
        let temp = tempfile::tempdir().unwrap();
        let data = AppData::at(&temp.path().join("data")).unwrap();
        let first = tempfile::tempdir().unwrap();
        let second = tempfile::tempdir().unwrap();
        let (a, _) = data.connect(first.path(), "server", "a").unwrap();
        let (b, _) = data.connect(second.path(), "server", "b").unwrap();
        save_key(&a, "server", "a");
        let stale = save_key(&b, "server", "b");
        data.update_credentials(|state| {
            state.session_token = String::from("new-session").into();
            Ok(())
        })
        .unwrap();
        assert!(a.disconnect(&stale).is_err());
        let current = data.credentials().unwrap();
        assert_eq!(current.vaults.len(), 2);
        a.disconnect(&current).unwrap();
        let remaining = data.credentials().unwrap();
        assert_eq!(remaining.vaults.len(), 1);
        assert!(remaining.vaults.contains_key(&b.id()));
        assert_eq!(remaining.token("server"), Some("new-session"));
        assert!(b.open("server", "b").is_ok());
    }

    #[test]
    fn native_clients_share_the_cursor_and_lock_but_each_copy_has_its_own_replica() {
        let temp = tempfile::tempdir().unwrap();
        let home = temp.path().join("data");
        let cli = AppData::at(&home).unwrap();
        let desktop = AppData::at(&home).unwrap();
        let notes = temp.path().join("notes");
        let copy = temp.path().join("copy");
        fs::create_dir(&notes).unwrap();
        fs::create_dir(&copy).unwrap();
        assert!(desktop.lookup(&notes).unwrap().is_none());
        assert!(!home.exists());
        let (first, writer) = cli.connect(&notes, "https://server", "remote").unwrap();
        futures_executor::block_on(writer.checkpoint(12)).unwrap();
        let second = desktop.lookup(&notes).unwrap().unwrap();
        assert_eq!(first.id(), second.id());
        assert_eq!(second.inspect().unwrap().identity().unwrap().2, 12);
        assert!(second.open("https://server", "remote").is_err());
        drop(writer);
        assert!(second.open("https://different", "remote").is_err());
        assert!(second.open("https://server", "other-vault").is_err());
        assert_eq!(
            second
                .open("https://server", "remote")
                .unwrap()
                .identity()
                .unwrap()
                .2,
            12
        );
        let (other, store) = desktop.connect(&copy, "https://server", "remote").unwrap();
        assert_ne!(first.id(), other.id());
        assert_eq!(store.identity().unwrap().2, 0);
        assert!(cli.lookup(temp.path()).is_err());
        assert!(desktop.lookup(other.state_dir()).is_err());
    }

    #[test]
    fn a_replacement_directory_cannot_replay_the_previous_cursor() {
        let temp = tempfile::tempdir().unwrap();
        let notes = temp.path().join("notes");
        let data = AppData::at(&temp.path().join("data")).unwrap();
        fs::create_dir(&notes).unwrap();
        let (first, store) = data.connect(&notes, "server", "remote").unwrap();
        drop(store);
        let moved = temp.path().join("original");
        fs::rename(&notes, &moved).unwrap();
        // A path-only filesystem needs a new registration after a move.
        if !first.directory_id.contains(":path:") {
            let moved_replica = data.lookup(&moved).unwrap().unwrap();
            assert_eq!(moved_replica.id(), first.id());
        }
        fs::create_dir(&notes).unwrap();
        assert!(first.open("server", "remote").is_err());
        assert!(data.lookup(&notes).unwrap().is_none());
        let (replacement, _) = data.connect(&notes, "server", "remote").unwrap();
        assert_ne!(first.id(), replacement.id());
    }

    #[test]
    fn missing_stores_and_unsupported_schemas_are_never_silently_reinitialized() {
        let temp = tempfile::tempdir().unwrap();
        let vault = tempfile::tempdir().unwrap();
        let data = AppData::at(temp.path()).unwrap();
        let (replica, store) = data.connect(vault.path(), "server", "remote").unwrap();
        drop(store);
        let path = replica.state_dir().join("sync.sqlite");
        assert_eq!(
            schema_version(&Connection::open(&path).unwrap()).unwrap(),
            1
        );
        for unsupported in [0, 2, 3] {
            Connection::open(&path)
                .unwrap()
                .pragma_update(None, "user_version", unsupported)
                .unwrap();
            assert!(replica.inspect().is_err());
            assert!(replica.open("server", "remote").is_err());
            assert_eq!(
                schema_version(&Connection::open(&path).unwrap()).unwrap(),
                unsupported
            );
        }
        fs::remove_file(&path).unwrap();
        assert!(data.connect(vault.path(), "server", "remote").is_err());
        assert!(!path.exists());
    }

    #[test]
    fn filesystems_without_a_birth_time_use_an_atomic_directory_nonce() {
        let temp = tempfile::tempdir().unwrap();
        assert_eq!(directory_marker(temp.path(), false).unwrap(), None);
        let id = directory_marker(temp.path(), true).unwrap().unwrap();
        assert_eq!(directory_marker(temp.path(), true).unwrap(), Some(id));
        assert_eq!(directory_marker(temp.path(), false).unwrap(), Some(id));
    }
}
