//! A private temporary SQLite database for one scan. The page cache is
//! bounded, pages can spill to disk, and closing the connection discards it.
//! No transaction or exclusive lock is held on the replica database.
use crate::{Error, Result};
use rusqlite::{Connection, OptionalExtension, params};
use sync_content::v3::{
    Block, FileDigest, Id,
    plan::{Assignment, Index, Origin},
};

pub struct PlanIndex(Connection);

impl PlanIndex {
    /// Open on the blocking worker that drives the scan. The scratch
    /// transaction is never published, including after a cancelled scan.
    pub fn open() -> Result<Self> {
        let db = Connection::open("")?;
        db.execute_batch(
            "PRAGMA cache_size=-2048;
            CREATE TABLE objects (
                id BLOB PRIMARY KEY NOT NULL,
                size INTEGER, digest BLOB, verified INTEGER
            ) WITHOUT ROWID;
            CREATE INDEX by_digest ON objects(size,digest,id) WHERE digest IS NOT NULL;
            BEGIN;",
        )?;
        Ok(Self(db))
    }
}

impl Index for PlanIndex {
    type Error = Error;
    async fn is_empty(&mut self) -> Result<bool> {
        Ok(self
            .0
            .query_row("SELECT NOT EXISTS(SELECT 1 FROM objects)", [], |r| r.get(0))?)
    }

    async fn find(&mut self, file: FileDigest) -> Result<Option<Assignment>> {
        let mut stmt = self.0.prepare_cached(
            "SELECT id,verified FROM objects WHERE size=? AND digest=? ORDER BY id LIMIT 1",
        )?;
        let found = stmt
            .query_row(params![file.length, file.sha256], |row| {
                Ok((row.get::<_, [u8; 16]>(0)?, row.get::<_, bool>(1)?))
            })
            .optional()?;
        let Some((id, verified)) = found else {
            return Ok(None);
        };
        let id = Id::from_bytes(id).map_err(|e| Error::Local(e.into()))?;
        let length =
            u32::try_from(file.length).map_err(|_| Error::Local("Invalid block length".into()))?;
        let block = Block {
            id,
            length,
            sha256: file.sha256,
        };
        Ok(Some(Assignment {
            block,
            origin: if verified {
                Origin::Verified
            } else {
                Origin::Fresh
            },
        }))
    }

    async fn reserve(&mut self, id: Id, assignment: Option<Assignment>) -> Result<()> {
        if assignment.is_some_and(|a| a.block.id != id) {
            return Err(Error::Local("Mismatched index ID".into()));
        }
        let mut stmt = self.0.prepare_cached(
            "INSERT INTO objects(id,size,digest,verified) VALUES(?,?,?,?)
             ON CONFLICT(id) DO UPDATE SET verified=1
             WHERE objects.verified=1 AND excluded.verified=1
               AND objects.size=excluded.size AND objects.digest=excluded.digest",
        )?;
        let affected = stmt.execute(params![
            id.bytes(),
            assignment.map(|a| a.block.length),
            assignment.map(|a| a.block.sha256),
            assignment.map(|a| a.origin == Origin::Verified)
        ])?;
        if affected != 1 {
            return Err(Error::Local("Conflicting v3 object ID".into()));
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use futures_executor::block_on;

    #[test]
    fn indexes_large_plans_without_sharing_ids_or_permitting_reassignment() {
        block_on(async {
            let mut index = PlanIndex::open().unwrap();
            assert!(index.is_empty().await.unwrap());
            let make = |n: u32| {
                let mut id = [0; 16];
                id[6] = 0x40;
                id[8] = 0x80;
                id[12..].copy_from_slice(&n.to_be_bytes());
                Block {
                    id: Id::from_bytes(id).unwrap(),
                    length: 1 << 20,
                    sha256: FileDigest::of(&n.to_be_bytes()).sha256,
                }
            };
            for i in 0..10_000 {
                index.verified(&[make(i)]).await.unwrap();
            }
            let b = make(7000);
            index.verified(&[b]).await.unwrap();
            assert!(!index.is_empty().await.unwrap());
            assert_eq!(
                index.find(b.file()).await.unwrap(),
                Some(Assignment {
                    block: b,
                    origin: Origin::Verified
                })
            );
            assert!(index.verified(&[Block { length: 1, ..b }]).await.is_err());
            assert!(index.reserve(b.id, None).await.is_err());
            assert!(
                index
                    .reserve(
                        b.id,
                        Some(Assignment {
                            block: b,
                            origin: Origin::Fresh
                        })
                    )
                    .await
                    .is_err()
            );
            let other = make(10000);
            index.reserve(other.id, None).await.unwrap();
            assert!(index.verified(&[other]).await.is_err());
            assert!(
                PlanIndex::open()
                    .unwrap()
                    .find(b.file())
                    .await
                    .unwrap()
                    .is_none()
            );
        });
    }
}
