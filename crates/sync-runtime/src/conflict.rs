//! Conflict policy and merge eligibility shared by both transfer protocols.
use serde::{Deserialize, Serialize};
use sync_content::Operation;
use sync_merge::MergeStrategy;
use sync_rules as rules;

/// Both sync protocols currently install clean merges through a text writer.
pub(crate) fn merge_for_text_writer(path: &str) -> Option<MergeStrategy> {
    rules::merge_strategy(path).filter(|_| rules::supports_text_replacement(path))
}

pub fn conflict_policy(value: &str) -> Policy {
    match value {
        "prefer-remote" => Policy::PreferRemote,
        _ => Policy::ConflictCopy,
    }
}

pub enum Policy {
    ConflictCopy,
    PreferRemote,
}

impl Policy {
    /// Consult the live policy only after verification and clean merge attempts fail.
    pub(crate) fn preserve_copy(&self, upsert: bool) -> bool {
        upsert && matches!(self, Self::ConflictCopy)
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Pending {
    pub(crate) entry_id: String,
    pub(crate) op: Operation,
    pub(crate) path: String,
    pub(crate) hash: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Incoming {
    pub(crate) entry_id: String,
    pub(crate) deleted: bool,
    pub(crate) path: String,
    pub(crate) final_path: Option<String>,
    pub(crate) hash: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct MergeSource {
    pub(crate) local_path: Option<String>,
    pub(crate) base_blob_id: Option<String>,
    pub(crate) base_hash: Option<String>,
}

#[derive(Deserialize)]
pub(crate) struct PendingConflict {
    pub(crate) pending: Pending,
    pub(crate) incoming: Incoming,
    pub(crate) source: Option<MergeSource>,
}

#[derive(Debug, PartialEq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub(crate) enum Attempt {
    AcceptDelete,
    VerifyFile,
    Merge,
}

/// Try in order. A metadata match alone cannot prove the current disk bytes.
/// Another entry at the same path must never inherit this entry's merge base.
pub(crate) fn pending_attempts(input: PendingConflict) -> Vec<Attempt> {
    let PendingConflict {
        pending,
        incoming,
        source,
    } = input;
    if pending.entry_id != incoming.entry_id {
        return vec![];
    }
    if pending.op == Operation::Delete {
        return if incoming.deleted && pending.path == incoming.path {
            vec![Attempt::AcceptDelete]
        } else {
            vec![]
        };
    }
    let Some(path) = incoming.final_path.as_deref() else {
        return vec![];
    };
    if incoming.deleted || incoming.hash.as_deref().is_none_or(str::is_empty) {
        return vec![];
    }
    let mut attempts = Vec::new();
    if path == pending.path && incoming.hash == pending.hash {
        attempts.push(Attempt::VerifyFile);
    }
    if let Some(source) = source
        && source.local_path.as_deref() == Some(path)
        && merge_for_text_writer(path).is_some()
        && source.base_blob_id.is_some_and(|id| !id.is_empty())
        && source.base_hash.is_some_and(|hash| !hash.is_empty())
    {
        attempts.push(Attempt::Merge);
    }
    attempts
}

#[cfg(test)]
mod tests;
