use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet, VecDeque};

#[derive(Deserialize)]
pub struct Scan {
    pub files: Vec<File>,
    pub missing: Vec<Missing>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct File {
    pub hash: String,
    pub matching_path_hash: Option<String>,
    pub has_owner: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Missing {
    pub entry_id: String,
    pub hash: Option<String>,
    pub has_path: bool,
    pub base_revision: Option<u64>,
}

/// Indices refer to the original scan. The host retains the full entry records.
#[derive(Debug, PartialEq, Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum Action {
    Refresh { file: usize },
    Upsert { file: usize, rename: Option<usize> },
    Delete { missing: usize },
    Forget { missing: usize },
}

pub fn plan_reconcile(scan: &Scan) -> Vec<Action> {
    let mut candidates: HashMap<&str, VecDeque<usize>> = HashMap::new();
    for (index, entry) in scan.missing.iter().enumerate() {
        if let Some(hash) = entry.hash.as_deref().filter(|s| !s.is_empty()) {
            candidates.entry(hash).or_default().push_back(index);
        }
    }

    let mut reused = HashSet::new();
    let mut actions = Vec::with_capacity(scan.files.len());
    for (file, item) in scan.files.iter().enumerate() {
        if item.matching_path_hash.as_ref() == Some(&item.hash) {
            actions.push(Action::Refresh { file });
            continue;
        }
        // A known path owner takes precedence over an identical missing file.
        let rename = if item.has_owner {
            None
        } else {
            candidates
                .get_mut(item.hash.as_str())
                .and_then(VecDeque::pop_front)
        };
        if let Some(index) = rename {
            reused.insert(&scan.missing[index].entry_id);
        }
        actions.push(Action::Upsert { file, rename });
    }
    for (missing, entry) in scan.missing.iter().enumerate() {
        if entry.has_path && !reused.contains(&entry.entry_id) {
            actions.push(if crate::local::server_backed(entry.base_revision) {
                Action::Delete { missing }
            } else {
                Action::Forget { missing }
            });
        }
    }
    actions
}
