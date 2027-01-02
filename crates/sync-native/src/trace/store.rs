//! Independent database, never the sync store or recovery transaction.
//! A clear rotates a small fence under the same writer lock as deletion.
//! Stale producers can neither restore old frames nor affect a new session.
use crate::{Error, Result, app_data::check_file};
use rusqlite::{Connection, OpenFlags, TransactionBehavior};
use std::{
    fs,
    io::{Read, Write},
    path::{Path, PathBuf},
    time::Duration,
};
use sync_trace::archive::{Archive, CHUNK_BYTES, MAX_SEGMENTS, STORAGE_BYTES};
use uuid::Uuid;

pub(super) type Fence = [u8; 16];

fn invalid() -> Error {
    Error::Local("Invalid local trace history".into())
}

fn check(directory: &Path) -> Result<()> {
    if !directory.symlink_metadata()?.is_dir()
        || !directory
            .parent()
            .ok_or_else(invalid)?
            .symlink_metadata()?
            .is_dir()
    {
        return Err(invalid());
    }
    for name in [
        "trace.sqlite",
        "trace.sqlite-journal",
        "trace.sqlite-shm",
        "trace.sqlite-wal",
        "trace.generation",
    ] {
        check_file(&directory.join(name))?;
    }
    Ok(())
}

// Only the opted-in worker creates a marker. It remains discoverable for
// explicit deletion after the user connects this directory to another remote.
pub(super) fn mark(marker: &Path) -> Result<()> {
    match fs::File::create_new(marker) {
        Ok(_) => crate::vault::sync_dir(marker.parent().ok_or_else(invalid)?),
        Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {
            if crate::app_data::trace_marker_exists(marker)? {
                Ok(())
            } else {
                Err(invalid())
            }
        }
        Err(e) => Err(e.into()),
    }
}

// The writer thread reads the fence before opening SQLite and rechecks
// under the same transaction lock as clear before accepting a frame.
pub(super) fn generation(directory: &Path) -> Result<Fence> {
    check(directory)?;
    let mut file = match fs::File::open(directory.join("trace.generation")) {
        Ok(file) => file,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok([0; 16]),
        Err(e) => return Err(e.into()),
    };
    let mut fence = [0; 16];
    if file.metadata()?.len() != 16 {
        return Err(invalid());
    }
    file.read_exact(&mut fence)?;
    Ok(fence)
}

pub(super) struct History {
    dir: PathBuf,
    db: Connection,
}

impl History {
    pub(super) fn open(directory: &Path) -> Result<Self> {
        check(directory)?;
        let path = directory.canonicalize()?.join("trace.sqlite");
        if !path.try_exists()? {
            let mut options = fs::OpenOptions::new();
            options.write(true).create_new(true);
            #[cfg(unix)]
            std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
            if let Err(e) = options.open(&path)
                && e.kind() != std::io::ErrorKind::AlreadyExists
            {
                return Err(e.into());
            }
        }
        let db = Connection::open_with_flags(
            path,
            OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NOFOLLOW,
        )?;
        db.busy_timeout(Duration::from_millis(500))?;
        db.execute_batch("PRAGMA trusted_schema = OFF;
            PRAGMA secure_delete = ON;
            CREATE TABLE IF NOT EXISTS chunks (
              id INTEGER PRIMARY KEY, data BLOB NOT NULL, bytes INTEGER NOT NULL CHECK(bytes = length(data))
            );
            CREATE INDEX IF NOT EXISTS sizes ON chunks(bytes);")?;
        Ok(Self {
            dir: directory.into(),
            db,
        })
    }

    pub(super) fn append(&mut self, fence: Fence, data: &[u8]) -> Result<()> {
        if data.len() > CHUNK_BYTES {
            return Err(invalid());
        }
        let tx = self
            .db
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        if generation(&self.dir)? != fence {
            return Err(Error::Local("Recording was cleared".into()));
        }
        tx.execute(
            "INSERT INTO chunks(data,bytes) VALUES(?1,length(?1))",
            [data],
        )?;
        let (mut size, mut count): (usize, usize) =
            tx.query_row("SELECT sum(bytes), count(*) FROM chunks", [], |r| {
                Ok((r.get(0)?, r.get(1)?))
            })?;
        while size > STORAGE_BYTES || count > MAX_SEGMENTS {
            let removed: usize = tx.query_row(
                "DELETE FROM chunks WHERE id=(SELECT min(id) FROM chunks) RETURNING bytes",
                [],
                |r| r.get(0),
            )?;
            size = size.checked_sub(removed).ok_or_else(invalid)?;
            count -= 1;
        }
        tx.commit()?;
        Ok(())
    }

    pub(super) fn export(&self) -> Result<Vec<u8>> {
        let mut archive = Archive::default();
        let mut statement = self.db.prepare("SELECT data FROM chunks ORDER BY id")?;
        let mut rows = statement.query([])?;
        while let Some(row) = rows.next()? {
            let data = row.get_ref(0)?.as_blob().map_err(|_| invalid())?;
            archive.append(data, true).map_err(|_| invalid())?;
        }
        archive.finish().map_err(|_| invalid())
    }

    pub(super) fn clear(&mut self) -> Result<()> {
        let tx = self
            .db
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let mut fence = tempfile::NamedTempFile::new_in(&self.dir)?;
        fence.write_all(Uuid::new_v4().as_bytes())?;
        fence.as_file().sync_all()?;
        fence
            .persist(self.dir.join("trace.generation"))
            .map_err(|e| e.error)?;
        crate::vault::sync_dir(&self.dir)?;
        tx.execute("DELETE FROM chunks", [])?;
        tx.commit()?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use sync_trace::{
        HostEvent, Recorder, State,
        archive::{self, Manifest, Platform, Protocol, Segment},
    };

    fn chunk(id: u8) -> Vec<u8> {
        let recorder = Recorder::new(State::default());
        recorder
            .observer()
            .observe(HostEvent::Recover { count: 42 });
        Segment {
            manifest: Manifest {
                session: [id; 16],
                engine: sync_runtime::driver::ENGINE_ID,
                client: [0, 1, 0],
                platform: Platform::Cli,
                protocol: Protocol::Unknown,
                features: sync_runtime::driver::SCHEDULER,
            },
            trace: recorder.finish(),
            closed: false,
        }
        .encode()
        .unwrap()
    }

    #[test]
    fn generation_prevents_resurrection_and_rejects_corruption() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path();
        let fence = generation(path).unwrap();
        let mut first = History::open(path).unwrap();
        first.append(fence, &chunk(1)).unwrap();
        let mut second = History::open(path).unwrap();
        second.clear().unwrap();
        assert!(first.append(fence, &chunk(2)).is_err());
        second.append(generation(path).unwrap(), &chunk(3)).unwrap();
        let mut ids = vec![];
        archive::visit(&first.export().unwrap(), |s, durable| {
            assert!(durable);
            ids.push(s.manifest.session);
        })
        .unwrap();
        assert_eq!(ids, [[3; 16]]);
        second
            .db
            .execute("UPDATE chunks SET data=x'00', bytes=1", [])
            .unwrap();
        assert!(first.export().is_err());
        first.clear().unwrap();
        assert_eq!(
            second.export().unwrap(),
            Archive::default().finish().unwrap()
        );
    }

    #[test]
    fn abrupt_exit_keeps_only_the_last_committed_range() {
        use std::{
            io::{BufRead, BufReader},
            process::{Command, Stdio},
        };
        const CHILD: &str = "SYNCH_TRACE_TRANSACTION_FIXTURE";
        if let Some(dir) = std::env::var_os(CHILD) {
            let mut history = History::open(Path::new(&dir)).unwrap();
            history.append([0; 16], &chunk(4)).unwrap();
            let tx = history.db.transaction().unwrap();
            tx.execute(
                "INSERT INTO chunks(data,bytes) VALUES(?1,length(?1))",
                [chunk(5)],
            )
            .unwrap();
            println!("transaction-open");
            std::io::stdout().flush().unwrap();
            std::thread::park_timeout(Duration::from_secs(10));
            panic!("child should have been killed")
        }
        let dir = tempfile::tempdir().unwrap();
        let mut child = Command::new(std::env::current_exe().unwrap())
            .args([
                "--nocapture",
                "--exact",
                "trace::store::tests::abrupt_exit_keeps_only_the_last_committed_range",
            ])
            .env(CHILD, dir.path())
            .stdout(Stdio::piped())
            .spawn()
            .unwrap();
        let ready = BufReader::new(child.stdout.take().unwrap())
            .lines()
            .any(|line| line.unwrap().contains("transaction-open"));
        let _ = child.kill();
        let status = child.wait().unwrap();
        assert!(ready && !status.success());
        let reopened = History::open(dir.path()).unwrap();
        let mut ids = vec![];
        archive::visit(&reopened.export().unwrap(), |s, durable| {
            assert!(durable && !s.closed);
            ids.push(s.manifest.session);
        })
        .unwrap();
        assert_eq!(ids, [[4; 16]]);
    }

    #[test]
    fn evicts_oldest_whole_frames_on_append() {
        let dir = tempfile::tempdir().unwrap();
        let mut history = History::open(dir.path()).unwrap();
        history
            .db
            .execute(
                "WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<?1)
            INSERT INTO chunks(data,bytes) SELECT x'00',1 FROM n",
                [MAX_SEGMENTS],
            )
            .unwrap();
        history.append([0; 16], &chunk(6)).unwrap();
        let limits: (usize, usize) = history
            .db
            .query_row("SELECT min(id),count(*) FROM chunks", [], |r| {
                Ok((r.get(0)?, r.get(1)?))
            })
            .unwrap();
        assert_eq!(limits, (2, MAX_SEGMENTS));
    }

    #[cfg(unix)]
    #[test]
    fn rejects_trace_database_symlinks() {
        let dir = tempfile::tempdir().unwrap();
        let target = dir.path().join("important");
        fs::write(&target, b"private").unwrap();
        std::os::unix::fs::symlink(&target, dir.path().join("trace.sqlite")).unwrap();
        assert!(History::open(dir.path()).is_err());
        assert_eq!(fs::read(&target).unwrap(), b"private");
    }
}
