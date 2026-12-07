use crate::{Operation, rules};
use serde::{Deserialize, Serialize};

pub enum Policy {
    ConflictCopy,
    PreferRemote,
}

impl Policy {
    /// Consult the live policy only after verification and clean merge attempts fail.
    pub fn preserve_copy(&self, upsert: bool) -> bool {
        upsert && matches!(self, Self::ConflictCopy)
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Pending {
    entry_id: String,
    op: Operation,
    path: String,
    hash: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Incoming {
    entry_id: String,
    deleted: bool,
    path: String,
    final_path: Option<String>,
    hash: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct MergeSource {
    local_path: Option<String>,
    base_blob_id: Option<String>,
    base_hash: Option<String>,
}

#[derive(Deserialize)]
pub struct PendingConflict {
    pending: Pending,
    incoming: Incoming,
    source: Option<MergeSource>,
}

#[derive(Debug, PartialEq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum Attempt {
    AcceptDelete,
    VerifyFile,
    Merge,
}

/// Try in order. A metadata match alone cannot prove the current disk bytes.
/// Another entry at the same path must never inherit this entry's merge base.
pub fn pending_attempts(input: PendingConflict) -> Vec<Attempt> {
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
pub fn merge_bytes(base: &[u8], local: &[u8], remote: &[u8]) -> Option<Vec<u8>> {
    crate::merge_text3(
        std::str::from_utf8(base).ok()?,
        std::str::from_utf8(local).ok()?,
        std::str::from_utf8(remote).ok()?,
    )
    .map(String::into_bytes)
}

#[cfg(test)]
mod tests;
