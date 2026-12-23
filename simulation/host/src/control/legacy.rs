//! Static snapshots of a pre-upgrade vault. Only the encrypted server rows
//! cross the worker boundary. Unsent edits exist solely on the local disk.
use crate::{Device, Result, digest};
use base64::{Engine, engine::general_purpose::STANDARD};
use serde_json::json;
use sync_runtime::{
    Operation, SessionStore,
    mutation::{Context, Metadata},
};
use sync_vault_store::{self as store, EntryRow, Op, Record, Status};

#[derive(Clone, Copy)]
pub enum LegacyFile<'a> {
    Stored(&'a str, &'a [u8]),
    Deleted(&'a str, &'a [u8]),
    UnsentCreate(&'a str, &'a [u8]),
    UnsentSave(&'a str, &'a [u8], &'a [u8]),
    UnsentRename(&'a str, &'a str, &'a [u8]),
    UnsentDelete(&'a str, &'a [u8]),
}

impl Device {
    async fn legacy_metadata(
        &self,
        id: &str,
        revision: u64,
        path: &str,
        blob: Option<&str>,
        hash: Option<&str>,
    ) -> Result<String> {
        let op = if blob.is_some() {
            Operation::Upsert
        } else {
            Operation::Delete
        };
        self.cipher
            .encrypt_metadata(
                &Metadata {
                    path: path.into(),
                    hash: hash.map(str::to_owned),
                },
                &Context {
                    entry_id: id,
                    revision,
                    op,
                    blob_id: blob,
                },
            )
            .await
            .map_err(|e| e.into_host(|m| m.into()))
    }

    // Construct the authenticated server history and its matching local base.
    async fn legacy_base(
        &self,
        row: &mut Record,
        path: &str,
        bytes: &[u8],
        deleted: bool,
    ) -> Result<serde_json::Value> {
        let blob = self.next_id().to_string();
        let hash = digest(bytes);
        let encrypted = self
            .cipher
            .encrypt_blob(&bytes.to_vec(), &blob)
            .await
            .map_err(|e| e.into_host(|m| m.into()))?;
        let metadata = self
            .legacy_metadata(&row.entry_id, 1, path, Some(&blob), Some(&hash))
            .await?;
        let deletion = if deleted {
            Some(
                self.legacy_metadata(&row.entry_id, 2, path, None, None)
                    .await?,
            )
        } else {
            None
        };
        let revision = if deleted { 2 } else { 1 };
        row.remote_known = true;
        row.remote_path = Some(path.into());
        row.remote_deleted = deleted;
        row.remote_revision = revision;
        row.remote_updated_at = 1.;
        row.remote_blob_id = (!deleted).then(|| blob.clone());
        row.remote_hash = (!deleted).then_some(hash);
        row.base_path.clone_from(&row.remote_path);
        row.base_deleted = deleted;
        row.base_revision = revision;
        row.base_blob_id.clone_from(&row.remote_blob_id);
        row.base_hash.clone_from(&row.remote_hash);
        Ok(json!({
            "entryId": row.entry_id, "blobId": blob, "body": STANDARD.encode(encrypted),
            "encryptedMetadata": metadata, "deletion": deletion,
        }))
    }

    // Only the local checkpoint contains this queued mutation.
    async fn legacy_pending(&self, row: &mut Record) -> Result<()> {
        let path = row
            .local_path
            .as_deref()
            .or(row.base_path.as_deref())
            .ok_or("Missing legacy name")?;
        let mutation = self.next_id().to_string();
        row.dirty = true;
        row.pending_mutation_id = Some(mutation.clone());
        row.extra
            .insert("queuedV2MutationId".into(), mutation.into());
        row.pending_status = Some(Status::Pending);
        row.pending_created_at = Some(1.);
        row.pending_op = Some(if row.local_path.is_some() {
            Operation::Upsert
        } else {
            Operation::Delete
        });
        row.pending_base_revision = Some(row.base_revision);
        row.pending_base_blob_id.clone_from(&row.base_blob_id);
        row.pending_base_hash.clone_from(&row.base_hash);
        row.pending_blob_id.clone_from(&row.local_blob_id);
        row.pending_hash.clone_from(&row.local_hash);
        row.pending_encrypted_metadata = Some(
            self.legacy_metadata(
                &row.entry_id,
                row.base_revision + 1,
                path,
                row.local_blob_id.as_deref(),
                row.local_hash.as_deref(),
            )
            .await?,
        );
        Ok(())
    }

    /// Restore the persisted fields that a V3 client would see on first open.
    /// The fixture never negotiates V2 or executes a V2 write or dispatch.
    pub async fn load_legacy(&self, files: &[LegacyFile<'_>]) -> Result<Vec<String>> {
        use LegacyFile::*;
        if self.remote_cursor() != 0
            || !self.store.checked_records()?.is_empty()
            || !self.vault.files.borrow().is_empty()
        {
            return Err("Expected a fresh vault".into());
        }
        let mut snapshot = Vec::new();
        let mut rows = Vec::new();
        let mut cursor = 0;
        for &file in files {
            let (base, local) = match file {
                Stored(p, b) => (Some((p, b)), Some((p, b))),
                Deleted(p, b) | UnsentDelete(p, b) => (Some((p, b)), None),
                UnsentCreate(p, b) => (None, Some((p, b))),
                UnsentSave(p, old, new) => (Some((p, old)), Some((p, new))),
                UnsentRename(from, to, b) => (Some((from, b)), Some((to, b))),
            };
            let mut row = Record::empty(self.next_id().to_string());
            if let Some((path, bytes)) = base {
                let deleted = matches!(file, Deleted(..));
                snapshot.push(self.legacy_base(&mut row, path, bytes, deleted).await?);
                cursor += row.base_revision;
            }
            row.local_known = true;
            row.local_updated_at = 1.;
            if let Some((path, bytes)) = local {
                row.local_deleted = false;
                row.local_path = Some(path.into());
                row.local_hash = Some(digest(bytes));
                row.local_blob_id = if row.local_hash == row.base_hash {
                    row.base_blob_id.clone()
                } else {
                    Some(self.next_id().to_string())
                };
            }
            if !matches!(file, Stored(..) | Deleted(..)) {
                self.legacy_pending(&mut row).await?;
            }
            rows.push((row, base, local));
        }
        {
            let mut remote = self.remote.borrow_mut();
            remote
                .engine
                .as_ref()
                .ok_or("missing simulation server")?
                .load_snapshot(snapshot)?;
            remote.cursor = cursor;
        }
        let mut records = Vec::new();
        let mut ids = Vec::new();
        for (mut row, base, local) in rows {
            if let Some((path, bytes)) = local {
                self.vault.put(path, bytes.to_vec());
                let stat = self.vault.file(path)?.stat();
                row.local_mtime = Some(stat.mtime);
                row.local_size = Some(stat.size);
            }
            if let Some((_, bytes)) = base
                && !row.base_deleted
            {
                let mut entry = EntryRow::from(row.remote().ok_or("Missing legacy base")?);
                entry.local_size = Some(bytes.len() as f64);
                self.store.cache_legacy(entry);
            }
            ids.push(row.entry_id.clone());
            records.push((row.entry_id.clone(), Some(row)));
        }
        if !store::run(&self.store, Op::Restore(records)).await? {
            return Err("Invalid legacy checkpoint".into());
        }
        if cursor > 0 {
            self.store.checkpoint(cursor).await?;
        }
        Ok(ids)
    }
}
