mod gate;
use crate::Operation;
pub use gate::ReplayGate;
use serde::{Deserialize, Serialize};

/// Only metadata crosses the boundary. The host verifies journal ciphertext
/// and compares file bytes under the original memory reservation and locks.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Snapshot {
    #[serde(flatten)]
    entries: EntryState,
    intent: Intent,
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct EntryState {
    pub remote_revision: Option<u64>,
    pub remote_blob_id: Option<String>,
    pub local: Option<Local>,
    pub pending: Option<Pending>,
}

#[derive(Deserialize)]
pub struct Local {
    pub path: Option<String>,
    pub hash: Option<String>,
    pub deleted: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Pending {
    pub mutation_id: String,
    pub op: Operation,
    pub base_revision: u64,
    pub base_blob_id: Option<String>,
    pub hash: Option<String>,
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
enum Intent {
    Download(DownloadMetadata),
    Merge(MergeMetadata),
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct DownloadMetadata {
    installed_path: String,
    revision: u64,
    pending_mutation_id: Option<String>,
    source_hash: Option<String>,
    target_hash: String,
    restore_previous: Option<bool>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct MergeMetadata {
    path: String,
    revision: u64,
    base_blob_id: String,
    source_mutation_id: String,
    source_hash: String,
    merged_hash: String,
    installed: bool,
    keep_source: bool,
    staged: bool,
}

pub enum Recovery {
    Done,
    Download(Download),
    Merge(Merge),
}

impl Snapshot {
    pub fn start(self) -> Recovery {
        match self.intent {
            Intent::Download(intent) => self
                .entries
                .download(intent)
                .map_or(Recovery::Done, Recovery::Download),
            Intent::Merge(intent) => self
                .entries
                .merge(intent)
                .map_or(Recovery::Done, Recovery::Merge),
        }
    }
}

impl EntryState {
    fn download(self, intent: DownloadMetadata) -> Option<Download> {
        let local_path = self.local.as_ref().and_then(|local| local.path.as_ref());
        let DownloadMetadata {
            installed_path,
            revision,
            pending_mutation_id,
            source_hash,
            target_hash,
            restore_previous,
        } = intent;
        if self.remote_revision.is_some_and(|r| r > revision)
            || (self.remote_revision == Some(revision)
                && self.pending.is_none()
                && local_path == Some(&installed_path)
                && self.local.as_ref().and_then(|local| local.hash.as_ref()) == Some(&target_hash))
        {
            return None;
        }
        let newer = self
            .pending
            .filter(|p| Some(&p.mutation_id) != pending_mutation_id.as_ref());
        let path = match newer.as_ref() {
            Some(p) if p.op == Operation::Upsert => local_path.unwrap_or(&installed_path),
            _ => &installed_path,
        };
        Some(Download {
            path: path.clone(),
            renamed: path != &installed_path,
            source_hash,
            target_hash,
            restore_previous,
            newer,
        })
    }
    fn merge(self, intent: MergeMetadata) -> Option<Merge> {
        let local_path = self.local.as_ref().and_then(|local| local.path.as_ref());
        let MergeMetadata {
            path,
            revision,
            base_blob_id,
            source_mutation_id,
            source_hash,
            merged_hash,
            installed,
            keep_source,
            staged,
        } = intent;
        let pending = self.pending?;
        if pending.base_revision > revision || self.remote_revision.is_some_and(|r| r > revision) {
            return None;
        }
        let local_path = if pending.op == Operation::Upsert {
            local_path.unwrap_or(&path)
        } else {
            &path
        };
        let renamed = local_path != &path;
        let path = local_path.clone();
        // A crash may leave the marker behind the store. A matching remote
        // revision and blob also prove that installation has taken place.
        let same_revision = self.remote_revision == Some(revision);
        let installed =
            installed || (same_revision && self.remote_blob_id.as_ref() == Some(&base_blob_id));
        let phase = if !installed {
            MergePhase::Prepared {
                original_pending: pending.mutation_id == source_mutation_id,
            }
        } else if same_revision
            && pending.base_revision == revision
            && pending.base_blob_id == Some(base_blob_id)
        {
            MergePhase::Rebased {
                pending_hash: pending.hash,
                local: self.local,
            }
        } else {
            MergePhase::Installed
        };
        let staging = match (staged, keep_source) {
            (false, _) => MergeStaging::Unavailable,
            (true, false) => MergeStaging::Replace,
            (true, true) => MergeStaging::KeepSource,
        };
        Some(Merge {
            path,
            renamed,
            phase,
            staging,
            source_hash,
            merged_hash,
        })
    }
}

pub struct Download {
    pub path: String,
    renamed: bool,
    source_hash: Option<String>,
    target_hash: String,
    restore_previous: Option<bool>,
    newer: Option<Pending>,
}

#[derive(Serialize, Debug, PartialEq)]
#[serde(rename_all = "kebab-case")]
pub enum Write {
    None,
    VerifyPartial,
    Replace,
    ReplaceRenamedSource,
}

#[derive(Serialize, Debug, PartialEq)]
#[serde(rename_all = "lowercase")]
pub enum AfterWrite {
    Done,
    Rebase,
    Commit,
}

#[derive(Serialize, Debug, PartialEq)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum DownloadAction {
    Done,
    ReadOwner,
    Install {
        restore_previous: bool,
        write: Write,
        after: AfterWrite,
    },
}

impl Download {
    pub fn plan(
        &self,
        disk: Option<&str>,
        displaced: bool,
        other_owner: Option<bool>,
    ) -> DownloadAction {
        let intact = disk.is_some() && disk == self.source_hash.as_deref();
        // Only a recorded move authorizes filling an empty path.
        if !displaced && (disk.is_none() || (intact && !self.renamed)) {
            return DownloadAction::Done;
        }
        let Some(restore_previous) = self.restore_previous.or(other_owner) else {
            return DownloadAction::ReadOwner;
        };
        let desired = if restore_previous {
            self.source_hash.as_deref()
        } else {
            Some(self.target_hash.as_str())
        };
        let write = if disk == desired {
            Write::None
        } else if self.renamed && intact {
            Write::ReplaceRenamedSource
        } else if disk.is_some() && disk != Some(self.target_hash.as_str()) {
            Write::VerifyPartial
        } else {
            Write::Replace
        };
        // A rename cycle is committed by group replay, which releases all path claims.
        // A newer watcher mutation must not be cleared by this older journal.
        let after = if restore_previous {
            AfterWrite::Done
        } else if self.renamed {
            AfterWrite::Rebase
        } else if self
            .newer
            .as_ref()
            .is_some_and(|p| disk.is_none() || p.hash.as_deref() != disk)
        {
            AfterWrite::Done
        } else {
            AfterWrite::Commit
        };
        DownloadAction::Install {
            restore_previous,
            write,
            after,
        }
    }
}

/// Inferred from the journal and entry store. Only a rebased mutation
/// has a follow-up edit that cleanup must preserve.
enum MergePhase {
    Prepared {
        original_pending: bool,
    },
    Installed,
    Rebased {
        pending_hash: Option<String>,
        local: Option<Local>,
    },
}

#[derive(PartialEq)]
enum MergeStaging {
    Unavailable,
    Replace,
    KeepSource,
}

pub struct Merge {
    pub path: String,
    renamed: bool,
    phase: MergePhase,
    staging: MergeStaging,
    source_hash: String,
    merged_hash: String,
}

#[derive(Serialize, Debug, PartialEq)]
#[serde(rename_all = "kebab-case")]
pub enum MergeAction {
    Done,
    Preserve,
    Commit,
    Rebase,
    CheckPartial,
    SaveMerged,
}

impl Merge {
    pub fn plan(&self, disk: Option<&str>) -> MergeAction {
        // If only cleanup failed, preserve the already queued follow-up mutation.
        if let MergePhase::Rebased {
            pending_hash,
            local: Some(local),
        } = &self.phase
            && pending_hash.as_deref() == disk
            && local.hash.as_deref() == disk
            && local.deleted == disk.is_none()
            && local.path.as_deref() == disk.map(|_| self.path.as_str())
        {
            return MergeAction::Done;
        }
        if self.staging == MergeStaging::KeepSource {
            return MergeAction::Preserve;
        }
        let merged = disk == Some(self.merged_hash.as_str());
        if !self.renamed && merged {
            return MergeAction::Commit;
        }
        let MergePhase::Prepared { original_pending } = self.phase else {
            return MergeAction::Rebase;
        };
        let original = disk == Some(self.source_hash.as_str());
        if !self.renamed && original_pending && original {
            return MergeAction::Done;
        }
        if self.staging == MergeStaging::Unavailable || merged {
            return MergeAction::Rebase;
        }
        if !self.renamed && !original && disk.is_some() {
            MergeAction::CheckPartial
        } else {
            MergeAction::SaveMerged
        }
    }
}

mod copy;
pub use copy::*;
mod write;
pub use write::*;
mod journal;
pub(crate) use journal::recover;
mod replay;
use replay::*;
pub mod host;
#[cfg(test)]
mod tests;
