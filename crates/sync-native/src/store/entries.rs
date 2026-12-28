use crate::{Error, Result};
use rusqlite::{Connection, Row, params};
use sync_content::Operation;
use sync_runtime::local::reconcile::Entry;
use sync_vault_store::{Lookup, Record, RevisionInfo, Status};

// Both queries select this prefix in the order consumed by read_scan_fields.
macro_rules! scan_columns {
    () => {
        "id, remote_known, remote_path, remote_revision,
    remote_blob_id, remote_hash, remote_deleted, remote_updated_at,
    local_known, local_path, local_blob_id, local_hash,
    local_deleted, local_updated_at, local_mtime, local_size,
    pending_mutation_id, pending_op, pending_status,
    pending_blob_id, pending_hash, pending_encrypted_metadata, pending_created_at,
    remote_v3, local_v3, pending_v3"
    };
}

macro_rules! select_record {
    ($filter:expr) => {
        concat!(
            "SELECT ",
            scan_columns!(),
            ",
            base_path, base_revision, base_blob_id, base_hash, base_deleted,
            pending_blocked_reason, base_v3,
            remote_path_key, local_path_key, extra FROM entries ",
            $filter
        )
    };
}

// SQLite matches partial indexes by predicate. Share the exact expression
// with the read. Malformed extensions must reach the normal record decoder,
// without making the index build fail when opening an older replica.
macro_rules! pending_recovery {
    () => {
        "pending_status='pending' AND ((pending_op='delete' AND pending_v3 IS NULL) OR
         CASE WHEN json_valid(extra) THEN json_type(extra,'$.v3Displacement')
              ELSE extra END IS NOT NULL)"
    };
}

macro_rules! pending_path_delete {
    () => {
        "pending_status='pending' AND pending_op='delete' AND pending_v3 IS NOT NULL"
    };
}

pub(super) const WATCH_INDEXES: &str = concat!(
    "CREATE INDEX IF NOT EXISTS pending_fallback ON entries(pending_status,id) WHERE ",
    pending_recovery!(),
    ";
    CREATE INDEX IF NOT EXISTS pending_delete_path ON entries(base_path,id) WHERE ",
    pending_path_delete!(),
    ";
    CREATE INDEX IF NOT EXISTS pending_content ON entries(pending_hash,id)
    WHERE pending_status='pending' AND pending_hash IS NOT NULL;"
);

// Use separate equality searches for both paths. With IN (?2, ?3),
// SQLite can prefer walking pending_queue over the partial path index.
const PENDING_OWNERS: &str = select_record!(concat!(
    "WHERE id IN (SELECT id FROM entries WHERE ",
    pending_recovery!(),
    " UNION SELECT id FROM entries WHERE ",
    pending_path_delete!(),
    " AND base_path=?2 UNION SELECT id FROM entries WHERE ",
    pending_path_delete!(),
    " AND base_path=?3
      UNION SELECT id FROM entries WHERE pending_status='pending' AND pending_hash=?1)
    ORDER BY pending_created_at, id"
));

pub(super) fn scan(db: &Connection) -> Result<Vec<Entry>> {
    let mut stmt = db.prepare_cached(concat!(
        "SELECT ",
        scan_columns!(),
        ", base_v3 IS NOT NULL AS base_is_v3,
        CASE WHEN pending_status IS NOT NULL THEN base_revision END AS base_revision,
        CASE WHEN pending_status IS NOT NULL THEN base_v3 END AS base_v3,
        CASE WHEN pending_status IS NOT NULL THEN base_blob_id END AS base_blob_id,
        CASE WHEN pending_status IS NOT NULL THEN base_hash END AS base_hash,
        CASE WHEN pending_status IS NOT NULL THEN base_deleted END AS base_deleted
        FROM entries ORDER BY id"
    ))?;
    let rows = stmt.query_map([], |row| {
        let mut record = read_scan_fields(row)?;
        if record.is_dirty() {
            read_base(row, &mut record)?;
        }
        record
            .validate_v3()
            .map_err(|e| conversion_error(row, "id", e.0.into()))?;
        let mut state = record.reconcile_state();
        state.base_is_v3 = row.get("base_is_v3")?;
        Ok(state.into())
    })?;
    Ok(rows.collect::<rusqlite::Result<_>>()?)
}

// Share the record mapper and the runtime's pending-mutation completeness rules
// between full lookups and the narrower reconciliation query.
fn read_scan_fields(row: &Row<'_>) -> rusqlite::Result<Record> {
    Ok(Record {
        entry_id: row.get(0)?,
        remote_known: row.get(1)?,
        remote_path: row.get(2)?,
        remote_revision: row.get(3)?,
        remote_blob_id: row.get(4)?,
        remote_hash: row.get(5)?,
        remote_deleted: row.get(6)?,
        remote_updated_at: row.get(7)?,
        local_known: row.get(8)?,
        local_path: row.get(9)?,
        local_blob_id: row.get(10)?,
        local_hash: row.get(11)?,
        local_deleted: row.get(12)?,
        local_updated_at: row.get(13)?,
        local_mtime: row.get(14)?,
        local_size: row.get(15)?,
        pending_mutation_id: row.get(16)?,
        pending_op: match row.get::<_, Option<String>>(17)?.as_deref() {
            None => None,
            Some("upsert") => Some(Operation::Upsert),
            Some("delete") => Some(Operation::Delete),
            Some(value) => {
                return Err(conversion_error(
                    row,
                    "pending_op",
                    format!("Unknown value {value}").into(),
                ));
            }
        },
        pending_status: match row.get::<_, Option<String>>(18)?.as_deref() {
            None => None,
            Some("pending") => Some(Status::Pending),
            Some("blocked") => Some(Status::Blocked),
            Some(value) => {
                return Err(conversion_error(
                    row,
                    "pending_status",
                    format!("Unknown value {value}").into(),
                ));
            }
        },
        pending_blob_id: row.get(19)?,
        pending_hash: row.get(20)?,
        pending_encrypted_metadata: row.get(21)?,
        pending_created_at: row.get(22)?,
        remote_v3: revision_info(row, 23)?,
        local_v3: revision_info(row, 24)?,
        pending_v3: revision_info(row, 25)?,
        ..Record::default()
    })
}

fn read_base(row: &Row<'_>, record: &mut Record) -> rusqlite::Result<()> {
    record.base_revision = row.get("base_revision")?;
    record.base_blob_id = row.get("base_blob_id")?;
    record.base_hash = row.get("base_hash")?;
    record.base_deleted = row.get("base_deleted")?;
    record.base_v3 = revision_info(row, row.as_ref().column_index("base_v3")?)?;
    Ok(())
}

fn revision_info(row: &Row<'_>, index: usize) -> rusqlite::Result<Option<Box<RevisionInfo>>> {
    match row.get_ref(index)? {
        rusqlite::types::ValueRef::Null => Ok(None),
        value => {
            let name = row.as_ref().column_name(index)?;
            let bytes = value
                .as_str()
                .map_err(|e| conversion_error(row, name, Box::new(e)))?;
            serde_json::from_str(bytes)
                .map(Some)
                .map_err(|e| conversion_error(row, name, Box::new(e)))
        }
    }
}

fn conversion_error(
    row: &Row<'_>,
    name: &str,
    error: Box<dyn std::error::Error + Send + Sync>,
) -> rusqlite::Error {
    rusqlite::Error::FromSqlConversionFailure(
        row.as_ref().column_index(name).expect("selected column"),
        rusqlite::types::Type::Text,
        error,
    )
}

fn read_record(row: &Row<'_>) -> rusqlite::Result<Record> {
    let mut record = read_scan_fields(row)?;
    read_base(row, &mut record)?;
    Ok(Record {
        base_path: row.get("base_path")?,
        pending_blocked_reason: row.get("pending_blocked_reason")?,
        remote_path_key: row.get("remote_path_key")?,
        local_path_key: row.get("local_path_key")?,
        extra: row
            .get::<_, Option<String>>("extra")?
            .map(|json| {
                serde_json::from_str(&json).map_err(|e| conversion_error(row, "extra", Box::new(e)))
            })
            .transpose()?
            .unwrap_or_default(),
        ..record
    })
}

pub(super) fn lookups(db: &Connection, lookups: &[Lookup]) -> Result<Vec<Vec<Record>>> {
    let mut result = Vec::with_capacity(lookups.len());
    for lookup in lookups {
        let (query, args): (&str, Vec<rusqlite::types::Value>) = match lookup {
            Lookup::Id(id) => (select_record!("WHERE id=?"), vec![id.clone().into()]),
            Lookup::LocalPath(path) => (
                select_record!("WHERE local_path_key=?"),
                vec![path.clone().into()],
            ),
            Lookup::RemotePath(path) => (
                select_record!("WHERE remote_path_key=?"),
                vec![path.clone().into()],
            ),
            Lookup::MutationId(id) => (
                select_record!("WHERE pending_mutation_id=?"),
                vec![id.clone().into()],
            ),
            Lookup::Blocked(reason) => (
                select_record!("WHERE pending_status='blocked' AND pending_blocked_reason=?"),
                vec![reason.clone().into()],
            ),
            Lookup::Pending {
                limit: None,
                exclude,
                event: Some(event),
            } if exclude.is_empty() => (
                PENDING_OWNERS,
                vec![
                    event.hash.clone().into(),
                    event.path.clone().into(),
                    event.old_path.clone().into(),
                ],
            ),
            Lookup::Pending { limit, exclude, .. } => (
                select_record!(
                    "WHERE pending_status='pending'
                   AND id NOT IN (SELECT value FROM json_each(?))
                 ORDER BY pending_created_at, id LIMIT ?"
                ),
                vec![
                    serde_json::to_string(exclude)?.into(),
                    limit.map(i64::from).unwrap_or(-1).into(),
                ],
            ),
            Lookup::Installing { after, limit } => (
                select_record!(
                    "WHERE remote_known=1 AND remote_v3 IS NOT NULL
                    AND remote_revision>base_revision AND id>? ORDER BY id LIMIT ?"
                ),
                vec![after.clone().into(), i64::from(*limit).into()],
            ),
            Lookup::All => (select_record!("ORDER BY id"), vec![]),
        };
        let mut statement = db.prepare_cached(query)?;
        let records = statement.query_map(rusqlite::params_from_iter(args), read_record)?;
        result.push(records.collect::<rusqlite::Result<_>>()?);
    }
    Ok(result)
}

pub(super) fn put(db: &Connection, records: &[Record]) -> Result<()> {
    let mut statement = db.prepare_cached(include_str!("upsert.sql"))?;
    for r in records {
        if r.is_dirty() && !r.has_pending() {
            return Err(Error::Local("Incomplete native pending edit".into()));
        }
        let extra = (!r.extra.is_empty())
            .then(|| serde_json::to_string(&r.extra))
            .transpose()?;
        let op = r.pending_op.map(|op| match op {
            Operation::Upsert => "upsert",
            Operation::Delete => "delete",
        });
        let status = r.pending_status.map(|s| match s {
            Status::Pending => "pending",
            Status::Blocked => "blocked",
        });
        statement.execute(params![
            r.entry_id,
            r.remote_known,
            r.remote_path,
            r.remote_revision,
            r.remote_blob_id,
            r.remote_hash,
            r.remote_deleted,
            r.remote_updated_at,
            r.base_path,
            r.base_revision,
            r.base_blob_id,
            r.base_hash,
            r.base_deleted,
            r.local_known,
            r.local_path,
            r.local_blob_id,
            r.local_hash,
            r.local_deleted,
            r.local_updated_at,
            r.local_mtime,
            r.local_size,
            r.pending_mutation_id,
            op,
            status,
            r.pending_blocked_reason,
            r.pending_blob_id,
            r.pending_hash,
            r.pending_encrypted_metadata,
            r.pending_created_at,
            r.remote_path_key,
            r.local_path_key,
            extra,
            r.remote_v3
                .as_ref()
                .map(serde_json::to_string)
                .transpose()?,
            r.base_v3.as_ref().map(serde_json::to_string).transpose()?,
            r.local_v3.as_ref().map(serde_json::to_string).transpose()?,
            r.pending_v3
                .as_ref()
                .map(serde_json::to_string)
                .transpose()?,
        ])?;
    }
    Ok(())
}

#[cfg(test)]
mod tests;
