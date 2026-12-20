//! Translate persisted journals and entry rows into the metadata consumed by
//! recovery decisions. This boundary never opens files or reads ciphertext.
use super::{DownloadIntent, MergeIntent, Row};
use crate::recovery::{DownloadMetadata, EntryState, Local, MergeMetadata, Pending};
use sync_vault_store::StateRow;

impl From<StateRow> for EntryState {
    fn from(state: StateRow) -> Self {
        Self {
            remote_revision: state.remote.as_ref().map(|r| r.revision),
            remote_blob_id: state.remote.and_then(|r| r.blob_id),
            local: state.local.map(|r| Local {
                path: r.path,
                hash: r.hash,
                deleted: r.deleted,
            }),
            pending: state.dirty.map(|p| Pending {
                mutation_id: p.mutation_id,
                op: p.op,
                base_revision: p.base_revision,
                base_blob_id: p.base_blob_id,
                hash: p.hash,
            }),
        }
    }
}

impl DownloadIntent {
    pub(super) fn metadata(&self) -> DownloadMetadata {
        DownloadMetadata {
            installed_path: self.local_path.as_ref().unwrap_or(&self.path).clone(),
            revision: self.revision,
            pending_mutation_id: self.pending_mutation_id.clone(),
            source_hash: self
                .captured_hash
                .clone()
                .or_else(|| self.source.as_ref().map(|blob| blob.hash.clone())),
            target_hash: self.target.hash.clone(),
            restore_previous: self.displaced.as_ref().map(|d| d.restore_previous),
        }
    }

    /// The remote baseline always uses the authenticated path, even when the
    /// file was installed with a different local spelling.
    pub(super) fn base(&self) -> Row {
        Row {
            entry_id: self.entry_id.clone(),
            path: Some(self.path.clone()),
            revision: Some(self.revision),
            blob_id: Some(self.target.blob_id.clone()),
            hash: Some(self.target.hash.clone()),
            updated_at: self.remote_updated_at,
            ..Default::default()
        }
    }
}

impl MergeIntent {
    pub(super) fn metadata(&self) -> MergeMetadata {
        MergeMetadata {
            path: self.path.clone(),
            revision: self.mutation.base_revision,
            base_blob_id: self.mutation.base_blob_id.clone(),
            source_mutation_id: self.source_mutation_id.clone(),
            source_hash: self.source_hash.clone(),
            merged_hash: self.mutation.hash.clone(),
            installed: self.installed.unwrap_or(false),
            keep_source: self.keep_source.unwrap_or(false),
            staged: self.staged.is_some(),
        }
    }

    /// The remote state the merge applies on top of.
    pub(super) fn base(&self) -> Row {
        Row {
            entry_id: self.entry_id.clone(),
            path: Some(self.path.clone()),
            revision: Some(self.mutation.base_revision),
            blob_id: Some(self.mutation.base_blob_id.clone()),
            hash: Some(self.mutation.base_hash.clone()),
            updated_at: self.remote_updated_at,
            ..Default::default()
        }
    }
}
