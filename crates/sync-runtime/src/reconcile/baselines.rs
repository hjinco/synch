use crate::local::{Base, Local, server_backed};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet, VecDeque};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BaselineEntry {
    entry_id: String,
    excluded: bool,
    local: Option<Local>,
    remote: Option<Base>,
}

#[derive(Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Restore {
    pub index: usize,
    pub delete_entry: bool,
}

/// Restoring a rename can displace another local path owner. Follow that chain
/// in scan order, visiting each identity once even when two entries swapped paths.
pub fn restore_baselines(entries: &[BaselineEntry]) -> Vec<Restore> {
    let mut owners = HashMap::new();
    let mut queue = VecDeque::new();
    for (index, entry) in entries.iter().enumerate() {
        if entry.excluded {
            queue.push_back(index);
        }
        if let Some(path) = entry
            .local
            .as_ref()
            .filter(|l| !l.deleted)
            .and_then(|l| l.path.as_deref())
            .filter(|p| !p.is_empty())
        {
            owners.insert(path, index);
        }
    }
    let mut seen = HashSet::new();
    let mut updates = Vec::new();
    while let Some(index) = queue.pop_front() {
        let entry = &entries[index];
        if !seen.insert(&entry.entry_id) {
            continue;
        }
        let delete_entry = !server_backed(entry.remote.as_ref());
        updates.push(Restore {
            index,
            delete_entry,
        });
        if !delete_entry
            && let Some(owner) = entry
                .remote
                .as_ref()
                .filter(|r| !r.deleted)
                .and_then(|r| r.path.as_deref())
                .and_then(|path| owners.get(path))
        {
            queue.push_back(*owner);
        }
    }
    updates
}
