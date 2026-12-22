//! Read-only observations of synthetic CLI fixtures, including a live writer.
//! Keep paths and digests out of the distributed CLI and its ordinary status.
use super::*;
use serde::Serialize;

#[derive(Serialize)]
pub struct Snapshot {
    cursor: u64,
    pending: bool,
    recovering: bool,
    entries: Vec<LocalEntry>,
}

#[derive(Serialize)]
struct LocalEntry {
    path: String,
    id: String,
    hash: Option<String>,
}

impl Replica {
    pub fn test_snapshot(&self) -> Result<Snapshot> {
        let store = self.inspect()?;
        let expected_id = self.id().to_string();
        store.call_sync(move |db| {
            // The watcher can commit between queries. Pin one SQLite read snapshot.
            let tx = db.unchecked_transaction()?;
            let (local, _, cursor) = read_identity(&tx)?;
            if local != expected_id {
                return Err(Error::Local("Unexpected local replica identity".into()));
            }
            let pending = read_progress(&tx)?.1;
            let recovering = tx.query_row(
                "SELECT EXISTS(SELECT 1 FROM markers) OR EXISTS(SELECT 1 FROM journal)
                 OR EXISTS(SELECT 1 FROM entries WHERE remote_known=1 AND remote_v3 IS NOT NULL
                           AND remote_revision>base_revision)",
                [],
                |row| row.get(0),
            )?;
            let entries = tx
                .prepare(
                    "SELECT local_path_key,id,local_hash FROM entries
                 WHERE local_path_key IS NOT NULL ORDER BY local_path_key",
                )?
                .query_map([], |row| {
                    Ok(LocalEntry {
                        path: row.get(0)?,
                        id: row.get(1)?,
                        hash: row.get(2)?,
                    })
                })?
                .collect::<rusqlite::Result<_>>()?;
            tx.commit()?;
            Ok(Snapshot {
                cursor,
                pending,
                recovering,
                entries,
            })
        })
    }
}

#[cfg(test)]
mod tests {
    use crate::app_data::AppData;

    #[test]
    fn observes_committed_state_while_the_writer_is_active() {
        let root = tempfile::tempdir().unwrap();
        let vault = tempfile::tempdir().unwrap();
        let data = AppData::at(root.path()).unwrap();
        let (replica, writer) = data.connect(vault.path(), "server", "remote").unwrap();
        let reader = replica.clone();
        writer.with_db(move |db| {
            let tx = db.unchecked_transaction().unwrap();
            tx.execute("UPDATE metadata SET cursor=4", []).unwrap();
            tx.execute("INSERT INTO markers VALUES('id','note.md',4)", [])
                .unwrap();
            let before = reader.test_snapshot().unwrap();
            assert_eq!(before.cursor, 0);
            assert!(!before.pending && !before.recovering && before.entries.is_empty());
            tx.commit().unwrap();
        });
        let after = replica.test_snapshot().unwrap();
        assert_eq!(after.cursor, 4);
        assert!(after.recovering);
        assert_eq!(replica.test_snapshot().unwrap().cursor, 4);
        assert!(replica.open("server", "remote").is_err());
    }
}
