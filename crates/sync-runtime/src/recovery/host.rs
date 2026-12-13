//! Durable write journals on host primitives. The recovery decisions above
//! choose what to do. This module reads and writes the journal, the vault and
//! the store to carry them out. File bytes stay in host buffers.

use crate::vault::VaultContent;
use std::cell::RefCell;
use sync_content::{memory::Reservation, ports::Hash};

use base64::{Engine, engine::general_purpose::STANDARD};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use sync_platform::{Bytes, Crypto};

use super::{
    CopyIo, Destination, DownloadIo, Install, JournalWrite, MergeIo, PathKind, Repair, install,
    interrupted, replay_download, replay_merge, save_copy,
};
use crate::{
    Operation, blob, crypto,
    mutation::Metadata,
    mutation::{Context, Row, Update, Writer},
    rules::{self, LocalTime},
    store::{EntryRow, Mutation, Op, Query, Reconcile, RemoteRow},
};

mod copy;
mod install;
mod merge;
mod ports;
mod replay;

pub(crate) use install::{Download, DownloadRevision, InstallPlan, install_download};
pub(crate) use merge::{commit_merge, replace_text};
pub use ports::*;
pub(crate) use replay::preserve_merge;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Conflict<'a> {
    pub entry_id: &'a str,
    pub op: Operation,
    pub reason: &'static str,
    pub original_path: &'a str,
    pub conflict_path: &'a str,
}

/// A journal as stored. Download ciphertext stays in host buffers because
/// stores may hold it as binary.
pub struct Stored<B> {
    pub intent: Intent,
    pub source: Option<B>,
    pub target: Option<B>,
}

#[derive(Serialize, Deserialize, Clone)]
#[serde(untagged)]
pub enum Intent {
    Download(DownloadIntent),
    Merge(MergeIntent),
}

impl Intent {
    pub fn entry_id(&self) -> &str {
        match self {
            Self::Download(intent) => &intent.entry_id,
            Self::Merge(intent) => &intent.entry_id,
        }
    }
}

#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct Blob {
    pub blob_id: String,
    pub hash: String,
}

#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct Displaced {
    pub path: String,
    pub restore_previous: bool,
}

#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct DownloadIntent {
    /// Always "download". Tells the untagged journal kinds apart.
    pub kind: DownloadKind,
    pub entry_id: String,
    pub path: String,
    /// Physical spelling when a shared directory keeps its local name.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub local_path: Option<String>,
    pub revision: u64,
    pub remote_updated_at: f64,
    pub journal_id: String,
    pub created_at: f64,
    pub source: Option<Blob>,
    pub target: Blob,
    pub pending_mutation_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub displaced: Option<Displaced>,
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

#[derive(Serialize, Deserialize, Clone, Copy)]
#[serde(rename_all = "lowercase")]
pub enum DownloadKind {
    Download,
}

#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct Staged {
    pub source_blob_id: String,
    pub source_ciphertext: String,
    pub merged_ciphertext: String,
}

#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct MergeMutation {
    pub entry_id: String,
    pub mutation_id: String,
    pub base_revision: u64,
    pub base_blob_id: String,
    pub base_hash: String,
    pub blob_id: String,
    pub hash: String,
    pub created_at: f64,
    pub encrypted_metadata: String,
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

/// Durable until the merged file and its rebased upload are both committed.
#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct MergeIntent {
    pub entry_id: String,
    pub path: String,
    pub source_hash: String,
    pub source_mutation_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub installed: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub keep_source: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub staged: Option<Staged>,
    pub remote_updated_at: f64,
    pub mutation: MergeMutation,
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

impl MergeIntent {
    /// The remote state the merge applies on top of.
    fn base(&self) -> Row {
        Row {
            entry_id: self.entry_id.clone(),
            path: Some(self.path.clone()),
            revision: Some(self.mutation.base_revision),
            deleted: false,
            blob_id: Some(self.mutation.base_blob_id.clone()),
            hash: Some(self.mutation.base_hash.clone()),
            updated_at: self.remote_updated_at,
            local_mtime: None,
            local_size: None,
        }
    }
}

fn remote(row: &Row) -> RemoteRow {
    RemoteRow {
        entry_id: row.entry_id.clone(),
        path: row.path.clone(),
        revision: row.revision.unwrap_or_default(),
        blob_id: row.blob_id.clone(),
        hash: row.hash.clone(),
        deleted: row.deleted,
        updated_at: row.updated_at,
    }
}

/// File access shared by installs and replays.
pub(super) struct Files<'a, H: VaultContent> {
    pub(super) host: &'a H,
    pub(super) reservation: H::Reservation,
}

impl<H: FileIo> Files<'_, H> {
    async fn read_existing<T>(
        &self,
        path: &str,
        read: impl AsyncFnOnce(f64) -> Result<T, H::Error>,
    ) -> Result<Option<T>, H::Error> {
        if self.host.kind(path).await? != Some(PathKind::File) {
            return Ok(None);
        }
        let result = async { read(self.host.size(path).await?).await }.await;
        match result {
            Ok(value) => Ok(Some(value)),
            Err(_) if self.host.kind(path).await? != Some(PathKind::File) => Ok(None),
            Err(error) => Err(error),
        }
    }

    /// The bytes and hash of a regular file, charging its working memory.
    async fn read_file(&self, path: &str) -> Result<Option<(String, H::Bytes)>, H::Error> {
        self.read_existing(path, async |size| {
            self.host.verified_read(path, size, &self.reservation).await
        })
        .await
    }

    async fn read_hash(&self, path: &str) -> Result<Option<String>, H::Error> {
        self.read_existing(path, async |size| {
            crate::local::read::hash_file(self.host, path, size, &self.reservation).await
        })
        .await
    }
}

/// Revalidate after reading the comparison bytes, immediately before the host
/// can change the file. A declined comparison leaves the live bytes intact.
async fn replace<H: FileIo>(
    host: &H,
    path: &str,
    source: &H::Bytes,
    replacement: &H::Bytes,
) -> Result<bool, H::Error> {
    host.for_write()?
        .replace_if_unchanged(path, source, replacement)
        .await
}

#[cfg(test)]
mod tests;
