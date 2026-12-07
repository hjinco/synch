use crate::{Operation, rules};
use serde::{Deserialize, Serialize};

#[derive(Deserialize, Clone, Copy)]
pub struct Stat {
    mtime: f64,
    size: f64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Local {
    pub path: Option<String>,
    pub deleted: bool,
    pub hash: Option<String>,
    local_mtime: Option<f64>,
    local_size: Option<f64>,
}

impl Local {
    fn matches_stat(&self, stat: Stat) -> bool {
        self.local_mtime == Some(stat.mtime) && self.local_size == Some(stat.size)
    }

    pub fn live_hash(&self, path: &str) -> Option<&str> {
        if self.deleted || self.path.as_deref() != Some(path) {
            return None;
        }
        self.hash.as_deref()
    }

    pub fn cached_hash(&self, path: &str, stat: Stat) -> Option<&str> {
        self.live_hash(path)
            .filter(|hash| !hash.is_empty() && self.matches_stat(stat))
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Base {
    revision: u64,
    pub path: Option<String>,
    pub deleted: bool,
    blob_id: Option<String>,
}

pub fn server_backed(base: Option<&Base>) -> bool {
    base.is_some_and(|entry| entry.revision != 0)
}

pub fn requires_base(path: &str, base: Option<&Base>) -> bool {
    base.is_some_and(|entry| {
        rules::requires_base(
            path,
            entry.deleted,
            entry.blob_id.as_ref().is_some_and(|id| !id.is_empty()),
        )
    })
}

#[derive(Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Source {
    Edit,
    Pull,
    Rename,
}

#[derive(Deserialize)]
pub struct Pending {
    op: Operation,
    hash: Option<String>,
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum Change {
    Delete {
        base: Option<Base>,
    },
    Upsert {
        source: Source,
        path: String,
        hash: String,
        stat: Option<Stat>,
        existing: Option<Local>,
        base: Option<Base>,
        pending: Option<Pending>,
    },
}

#[derive(Serialize, Debug, PartialEq)]
#[serde(
    tag = "kind",
    rename_all = "lowercase",
    rename_all_fields = "camelCase"
)]
pub enum Action {
    Ignore,
    Refresh,
    Upsert { require_base_blob: bool },
    Forget,
    Delete,
}

pub fn plan_change(change: Change) -> Action {
    match change {
        Change::Delete { base } => {
            if server_backed(base.as_ref()) {
                Action::Delete
            } else {
                Action::Forget
            }
        }
        Change::Upsert {
            source,
            path,
            hash,
            stat,
            existing,
            base,
            pending,
        } => {
            // Restoring identical content must still replace a queued deletion.
            let pending_matches = pending.is_none_or(|item| {
                item.op == Operation::Upsert && item.hash.as_ref() == Some(&hash)
            });
            if let Some(local) = existing
                && !local.deleted
                && local.hash.as_ref() == Some(&hash)
                && (!matches!(source, Source::Rename) || local.path.as_ref() == Some(&path))
                && pending_matches
            {
                return if stat.is_some_and(|s| !local.matches_stat(s)) {
                    Action::Refresh
                } else {
                    Action::Ignore
                };
            }
            Action::Upsert {
                require_base_blob: !matches!(source, Source::Pull)
                    && requires_base(&path, base.as_ref()),
            }
        }
    }
}

#[cfg(test)]
mod tests;
