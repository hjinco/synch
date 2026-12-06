use serde::{Deserialize, Serialize};
use std::collections::HashMap;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ManifestEntry {
    pub path: String,
    pub entry_id: String,
    pub updated_seq: u64,
    pub managed_live: bool,
    pub applied: bool,
    pub context_only: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "lowercase")]
pub enum ManifestDecision {
    Inspect,
    Supersede,
    Ignore,
}

pub fn select_manifest(entries: &[ManifestEntry]) -> Vec<ManifestDecision> {
    // Applied and recovery-only entries still participate in path ownership.
    let mut latest: HashMap<&str, &ManifestEntry> = HashMap::new();
    for item in entries.iter().filter(|item| item.managed_live) {
        let owner = latest.entry(&item.path).or_insert(item);
        // Preserve JavaScript's UTF-16 ordering when two updates have the same sequence.
        if item.updated_seq > owner.updated_seq
            || (item.updated_seq == owner.updated_seq
                && item
                    .entry_id
                    .encode_utf16()
                    .cmp(owner.entry_id.encode_utf16())
                    .is_gt())
        {
            *owner = item;
        }
    }
    entries
        .iter()
        .map(|item| {
            if item.applied {
                ManifestDecision::Ignore
            } else if latest
                .get(item.path.as_str())
                .is_some_and(|owner| owner.entry_id != item.entry_id)
            {
                ManifestDecision::Supersede
            } else if item.context_only {
                ManifestDecision::Ignore
            } else {
                ManifestDecision::Inspect
            }
        })
        .collect()
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PullInput {
    pub entries: Vec<Candidate>,
    pub final_window: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Candidate {
    pub entry_id: String,
    pub updated_seq: u64,
    pub owner_id: Option<String>,
    pub moved: bool,
    pub prefer_latest: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Collision {
    Supersede,
    Conflict,
}

#[derive(Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Decision {
    Apply,
    Defer,
    Supersede,
    Conflict,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PullAction {
    pub decision: Decision,
    pub if_reserved: Collision,
}

// Hold the suffix starting at the first blocked change. If it contains a path
// owner, move the boundary back far enough to hold its dependents too.
fn first_deferred(entries: &[Candidate], sequences: &HashMap<&str, u64>) -> Option<u64> {
    let mut earliest_dependent: HashMap<&str, u64> = HashMap::new();
    let mut blocked = None;
    for item in entries {
        let Some(owner) = item.owner_id.as_deref() else {
            continue;
        };
        if owner.is_empty() || item.moved || item.prefer_latest {
            continue;
        }
        if sequences.contains_key(owner) {
            let first = earliest_dependent.entry(owner).or_insert(item.updated_seq);
            *first = (*first).min(item.updated_seq);
        } else {
            blocked = Some(item.updated_seq.min(blocked.unwrap_or(item.updated_seq)));
        }
    }
    let mut boundary = blocked?;
    let mut ordered: Vec<_> = entries.iter().collect();
    ordered.sort_by_key(|item| std::cmp::Reverse(item.updated_seq));
    for item in ordered {
        if item.updated_seq < boundary {
            break;
        }
        if let Some(first) = earliest_dependent.get(item.entry_id.as_str()) {
            boundary = boundary.min(*first);
        }
    }
    Some(boundary)
}

pub fn plan_pull(input: &PullInput) -> Vec<PullAction> {
    let sequences = input
        .entries
        .iter()
        .map(|item| (item.entry_id.as_str(), item.updated_seq))
        .collect();
    let boundary = if input.final_window {
        None
    } else {
        first_deferred(&input.entries, &sequences)
    };
    let deferred = |seq| boundary.is_some_and(|first| seq >= first);
    input
        .entries
        .iter()
        .map(|item| {
            let external = item
                .owner_id
                .as_deref()
                .is_some_and(|owner| sequences.get(owner).is_none_or(|seq| deferred(*seq)));
            let decision = if deferred(item.updated_seq) {
                Decision::Defer
            } else if !external {
                Decision::Apply
            } else if item.moved || item.prefer_latest {
                Decision::Supersede
            } else {
                Decision::Conflict
            };
            PullAction {
                decision,
                if_reserved: if item.prefer_latest {
                    Collision::Supersede
                } else {
                    Collision::Conflict
                },
            }
        })
        .collect()
}

fn root(parent: &mut [usize], mut index: usize) -> usize {
    while parent[index] != index {
        parent[index] = parent[parent[index]];
        index = parent[index];
    }
    index
}

/// Return indices in input order so the host can keep prepared file handles locally.
pub fn group_by_resources(keys: &[Vec<String>]) -> Vec<Vec<usize>> {
    let mut parent: Vec<_> = (0..keys.len()).collect();
    let mut owners = HashMap::new();
    for (index, resources) in keys.iter().enumerate() {
        for key in resources {
            let owner = *owners.entry(key).or_insert(index);
            let current = root(&mut parent, index);
            parent[current] = root(&mut parent, owner);
        }
    }
    let mut groups: Vec<Vec<usize>> = Vec::new();
    let mut positions = HashMap::new();
    for index in 0..keys.len() {
        let position = *positions
            .entry(root(&mut parent, index))
            .or_insert_with(|| {
                groups.push(Vec::new());
                groups.len() - 1
            });
        groups[position].push(index);
    }
    groups
}
