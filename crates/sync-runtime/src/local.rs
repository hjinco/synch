use crate::Operation;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet, VecDeque};

pub fn server_backed(revision: Option<u64>) -> bool {
    revision.is_some_and(|revision| revision != 0)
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
    pub op: Operation,
    pub hash: Option<String>,
}

#[derive(Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "lowercase",
    rename_all_fields = "camelCase"
)]
pub enum Change {
    Delete {
        base_revision: Option<u64>,
    },
    Upsert {
        source: Source,
        hash: String,
        existing_hash: Option<String>,
        same_path: bool,
        stat_changed: bool,
        pending: Option<Pending>,
        needs_merge_base: bool,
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
        Change::Delete { base_revision } => {
            if server_backed(base_revision) {
                Action::Delete
            } else {
                Action::Forget
            }
        }
        Change::Upsert {
            source,
            hash,
            existing_hash,
            same_path,
            stat_changed,
            pending,
            needs_merge_base,
        } => {
            let same_content = existing_hash.as_ref() == Some(&hash);
            let moved = matches!(source, Source::Rename) && !same_path;
            // Restoring identical content must still replace a queued deletion.
            let pending_matches = pending.is_none_or(|item| {
                item.op == Operation::Upsert && item.hash.as_ref() == Some(&hash)
            });
            if same_content && !moved && pending_matches {
                return if stat_changed {
                    Action::Refresh
                } else {
                    Action::Ignore
                };
            }
            Action::Upsert {
                require_base_blob: !matches!(source, Source::Pull) && needs_merge_base,
            }
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BaselineEntry {
    pub entry_id: String,
    pub local_path: Option<String>,
    pub remote_path: Option<String>,
    pub revision: Option<u64>,
}

#[derive(Deserialize)]
pub struct Baselines {
    pub excluded: Vec<BaselineEntry>,
    pub entries: Vec<BaselineEntry>,
}

#[derive(Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Restore {
    /// Index into excluded followed by entries. An excluded entry may be absent from entries.
    pub index: usize,
    pub delete_entry: bool,
}

/// Restoring a rename can displace another local path owner. Follow that chain
/// in scan order, visiting each identity once even when two entries swapped paths.
pub fn restore_baselines(input: &Baselines) -> Vec<Restore> {
    let offset = input.excluded.len();
    let owners: HashMap<_, _> = input
        .entries
        .iter()
        .enumerate()
        .filter_map(|(index, entry)| {
            entry
                .local_path
                .as_deref()
                .filter(|path| !path.is_empty())
                .map(|path| (path, offset + index))
        })
        .collect();
    let mut queue: VecDeque<_> = (0..offset).collect();
    let mut seen = HashSet::new();
    let mut updates = Vec::new();
    while let Some(index) = queue.pop_front() {
        let entry = if index < offset {
            &input.excluded[index]
        } else {
            &input.entries[index - offset]
        };
        if !seen.insert(&entry.entry_id) {
            continue;
        }
        let delete_entry = !server_backed(entry.revision);
        updates.push(Restore {
            index,
            delete_entry,
        });
        if !delete_entry
            && let Some(owner) = entry
                .remote_path
                .as_deref()
                .and_then(|path| owners.get(path))
        {
            queue.push_back(*owner);
        }
    }
    updates
}
