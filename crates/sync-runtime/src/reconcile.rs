mod baselines;
pub use baselines::{BaselineEntry, Restore, restore_baselines};

use crate::local::{Base, Local, Stat, requires_base, server_backed};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet, VecDeque};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct File {
    path: String,
    stat: Stat,
    existing: Option<Local>,
    pending_delete: bool,
    base: Option<Base>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct MissingLocal {
    entry_id: String,
    hash: Option<String>,
    path: Option<String>,
}

#[derive(Deserialize)]
pub struct Missing {
    local: MissingLocal,
    base: Option<Base>,
}

/// Keep only changed files across batches. Rename matching still spans the whole vault.
pub struct Reconcile {
    files: Vec<File>,
    missing: Vec<Missing>,
}

/// File indices address the ordered hash results. Missing indices address the original snapshot.
#[derive(Debug, PartialEq, Serialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum Action {
    Refresh {
        file: usize,
    },
    Upsert {
        file: usize,
        rename: Option<usize>,
        require_base_blob: bool,
    },
    Delete {
        missing: usize,
    },
    Forget {
        missing: usize,
    },
}

impl Reconcile {
    pub fn new(missing: Vec<Missing>) -> Self {
        Self {
            files: Vec::new(),
            missing,
        }
    }

    /// Return indices within this batch, in the order expected by plan.
    pub fn add_files(&mut self, files: Vec<File>) -> Vec<usize> {
        let mut requested = Vec::new();
        for (index, file) in files.into_iter().enumerate() {
            if !file.pending_delete
                && file
                    .existing
                    .as_ref()
                    .and_then(|local| local.cached_hash(&file.path, file.stat))
                    .is_some()
            {
                continue;
            }
            requested.push(index);
            self.files.push(file);
        }
        requested
    }

    pub fn plan(&self, hashes: &[String]) -> Result<Vec<Action>, &'static str> {
        if hashes.len() != self.files.len() {
            return Err("Expected one hash per requested file");
        }
        let mut candidates: HashMap<&str, VecDeque<usize>> = HashMap::new();
        for (index, entry) in self.missing.iter().enumerate() {
            if let Some(hash) = entry.local.hash.as_deref().filter(|s| !s.is_empty()) {
                candidates.entry(hash).or_default().push_back(index);
            }
        }
        let mut reused = HashSet::new();
        let mut actions = Vec::with_capacity(self.files.len());
        for (file, (item, hash)) in self.files.iter().zip(hashes).enumerate() {
            if !item.pending_delete
                && let Some(local) = &item.existing
                && local.live_hash(&item.path) == Some(hash.as_str())
            {
                actions.push(Action::Refresh { file });
                continue;
            }
            // A known path owner takes precedence over an identical missing file.
            let rename = if item.existing.is_some() || item.base.is_some() {
                None
            } else {
                candidates
                    .get_mut(hash.as_str())
                    .and_then(VecDeque::pop_front)
            };
            let base = if let Some(index) = rename {
                reused.insert(&self.missing[index].local.entry_id);
                self.missing[index].base.as_ref()
            } else {
                item.base.as_ref()
            };
            actions.push(Action::Upsert {
                file,
                rename,
                require_base_blob: requires_base(&item.path, base),
            });
        }
        for (missing, entry) in self.missing.iter().enumerate() {
            if entry.local.path.as_ref().is_some_and(|p| !p.is_empty())
                && !reused.contains(&entry.local.entry_id)
            {
                actions.push(if server_backed(entry.base.as_ref()) {
                    Action::Delete { missing }
                } else {
                    Action::Forget { missing }
                });
            }
        }
        Ok(actions)
    }
}

#[cfg(test)]
mod tests;
