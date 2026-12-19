use crate::{Operation, rules, text_merge::MergeFailure};
pub fn conflict_policy(value: &str) -> Policy {
    match value {
        "prefer-remote" => Policy::PreferRemote,
        _ => Policy::ConflictCopy,
    }
}

use serde::{Deserialize, Serialize};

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
        && rules::auto_merge(path)
        && source.base_blob_id.is_some_and(|id| !id.is_empty())
        && source.base_hash.is_some_and(|hash| !hash.is_empty())
    {
        attempts.push(Attempt::Merge);
    }
    attempts
}

/// Invalid UTF-8 falls back to the conflict policy. Preserve BOMs as content.
pub(crate) fn merge_bytes(
    base: &[u8],
    local: &[u8],
    remote: &[u8],
) -> Result<Vec<u8>, MergeFailure> {
    let [Ok(base), Ok(local), Ok(remote)] = [base, local, remote].map(std::str::from_utf8) else {
        return Err(MergeFailure::Conflict);
    };
    crate::merge_text3(base, local, remote).map(String::into_bytes)
}

#[cfg(test)]
mod tests;
