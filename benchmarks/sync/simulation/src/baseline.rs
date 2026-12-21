//! Build a clean starting revision for each single-block note. The measured
//! client never has to replay a whole initial sync before one local edit.
//! Multi-block files still use the normal upload and manifest pipeline.
use crate::{Device, Result, device::vault_id, digest};
use sync_content::{
    ContentRef, Operation,
    v3::{Block, FileDigest, Metadata, Revision},
};
use sync_runtime::{SessionStore, VAULT_KEY_VERSION};
use sync_vault_store::{EntryRow, Op, RevisionInfo};

impl Device {
    pub async fn seed_note(&self, path: &str, bytes: Vec<u8>, install: bool) -> Result<()> {
        let entry_id = self.next_id();
        let sha256 = FileDigest::of(&bytes).sha256;
        let block = Block {
            id: self.next_id(),
            length: bytes.len() as u32,
            sha256,
        };
        let content_ref = Some(ContentRef::Block(block.id));
        let revision = Revision {
            entry_id,
            revision: 1,
            op: Operation::Upsert,
            content_ref,
        };
        let metadata = Metadata {
            path: path.to_owned(),
            content_key_version: Some(VAULT_KEY_VERSION),
            length: Some(bytes.len() as u64),
            sha256: Some(sha256),
        };
        let cipher = self.cipher.v3(vault_id(), VAULT_KEY_VERSION);
        let encrypted = cipher
            .seal_revision(revision, &metadata)
            .await
            .map_err(|e| e.into_host(str::to_owned))?;
        let body = cipher
            .seal_block(block, &bytes)
            .await
            .map_err(|e| e.into_host(str::to_owned))?;
        let seq = self
            .remote
            .borrow_mut()
            .insert_seed(entry_id, block.id, encrypted, body);
        if install {
            let hash = digest(&bytes);
            self.vault.put(path, bytes);
            let stat = self.vault.file(path)?.stat();
            sync_vault_store::run(
                &self.store,
                Op::Upsert {
                    entry: EntryRow {
                        entry_id: entry_id.to_string(),
                        path: Some(metadata.path),
                        revision: 1,
                        deleted: false,
                        v3: Some(Box::new(RevisionInfo {
                            metadata_key_version: VAULT_KEY_VERSION,
                            content_ref,
                            content_key_version: metadata.content_key_version,
                            length: metadata.length,
                        })),
                        blob_id: None,
                        hash: Some(hash),
                        updated_at: seq as f64,
                        local_mtime: Some(stat.mtime),
                        local_size: Some(stat.size),
                    },
                    local_path: None,
                    with_blob: false,
                },
            )
            .await?;
        }
        Ok(())
    }

    pub async fn checkpoint(&self) -> Result<()> {
        let seq = self.remote.borrow().cursor;
        self.store.checkpoint(seq).await
    }

    /// An independent replica from the same clean checkpoint. Only immutable
    /// file buffers are shared. All indexes, sessions and budgets are private.
    pub fn replica(&self, key: &[u8]) -> Result<Self> {
        let replica = Self::new(&self.config, self.remote.clone(), key, 1 << 36)?;
        replica.vault.copy_from(&self.vault);
        replica.store.copy_from(&self.store);
        Ok(replica)
    }
}
