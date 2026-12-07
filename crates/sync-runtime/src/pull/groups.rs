use super::content::{Content, PlannedContent, Stored};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Owner {
    entry_id: String,
    path: Option<String>,
    deleted: bool,
}

impl Owner {
    fn live_path(&self) -> Option<&str> {
        self.path
            .as_deref()
            .filter(|path| !self.deleted && !path.is_empty())
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Plan {
    entry_id: String,
    path: String,
    final_path: Option<String>,
    revision: u64,
    blob_id: Option<String>,
    hash: Option<String>,
    stored: Option<Stored>,
    existing: Option<Owner>,
    adopted: Option<Owner>,
    adopted_matches: bool,
    superseded_owner: Option<Owner>,
    moved: bool,
}

impl Plan {
    fn content(&self, read_only: bool, remove: bool) -> Content {
        let Some(path) = self.final_path.as_deref() else {
            return Content::None;
        };
        if read_only {
            return Content::Download;
        }
        if let Some(adopted) = &self.adopted {
            return if !remove && self.adopted_matches && adopted.path == self.final_path {
                Content::Adopt
            } else {
                Content::Download
            };
        }
        if path == self.path
            && self.stored.as_ref().is_some_and(|stored| {
                stored.matches(
                    path,
                    self.revision,
                    self.blob_id.as_deref(),
                    self.hash.as_deref(),
                )
            })
        {
            Content::Reuse
        } else {
            Content::Download
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Other {
    entry_id: String,
    path: String,
    existing: Option<Owner>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Applications {
    read_only: bool,
    plans: Vec<Plan>,
    superseded: Vec<Other>,
    skipped: Vec<Other>,
}

#[derive(Default, Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Group {
    pub plans: Vec<PlannedContent>,
    pub superseded: Vec<usize>,
    pub skipped: Vec<usize>,
    pub entry_ids: Vec<String>,
    pub dirty_entry_ids: Vec<String>,
    pub paths: Vec<String>,
    pub snapshot_paths: Vec<String>,
    // Destructive operations refer back to host records in the original snapshot.
    pub remove: Vec<usize>,
    pub retire: Vec<usize>,
}

#[derive(Clone, Copy, Hash, PartialEq, Eq)]
enum Resource<'a> {
    Entry(&'a str),
    Path(&'a str),
}

#[derive(Clone, Copy)]
enum Node<'a> {
    Plan(usize, &'a Plan),
    Superseded(usize, &'a Other),
    Skipped(usize, &'a Other),
}

impl<'a> Node<'a> {
    fn resources(self) -> Vec<Resource<'a>> {
        use Resource::*;
        let mut keys = Vec::new();
        match self {
            Self::Plan(_, p) => {
                keys.push(Entry(&p.entry_id));
                for owner in [p.adopted.as_ref(), p.superseded_owner.as_ref()]
                    .into_iter()
                    .flatten()
                {
                    keys.push(Entry(&owner.entry_id));
                }
                // A vault move always goes from the existing path to the final path.
                keys.extend(
                    [
                        p.final_path.as_deref(),
                        p.existing.as_ref().and_then(|e| e.path.as_deref()),
                        Some(&p.path),
                        p.adopted.as_ref().and_then(|e| e.path.as_deref()),
                        p.superseded_owner.as_ref().and_then(|e| e.path.as_deref()),
                    ]
                    .into_iter()
                    .flatten()
                    .map(Path),
                );
            }
            Self::Superseded(_, item) | Self::Skipped(_, item) => {
                keys.extend([Entry(&item.entry_id), Path(&item.path)]);
                if let Some(path) = item.existing.as_ref().and_then(|e| e.path.as_deref()) {
                    keys.push(Path(path));
                }
            }
        }
        keys.retain(|key| match key {
            Entry(s) | Path(s) => !s.is_empty(),
        });
        keys
    }
}

fn root(parent: &mut [usize], mut index: usize) -> usize {
    while parent[index] != index {
        parent[index] = parent[parent[index]];
        index = parent[index];
    }
    index
}

/// Join all shared store identities and paths before assigning groups in manifest order.
pub fn group_applications(input: &Applications) -> Vec<Group> {
    let nodes: Vec<_> = input
        .plans
        .iter()
        .enumerate()
        .map(|(i, p)| Node::Plan(i, p))
        .chain(
            input
                .superseded
                .iter()
                .enumerate()
                .map(|(i, p)| Node::Superseded(i, p)),
        )
        .chain(
            input
                .skipped
                .iter()
                .enumerate()
                .map(|(i, p)| Node::Skipped(i, p)),
        )
        .map(|node| (node, node.resources()))
        .collect();
    let claimed: HashSet<_> = input
        .plans
        .iter()
        .filter_map(|p| p.final_path.as_deref())
        .collect();
    let mut parent: Vec<_> = (0..nodes.len()).collect();
    let mut owners = HashMap::new();
    for (i, (_, keys)) in nodes.iter().enumerate() {
        for key in keys {
            let owner = *owners.entry(*key).or_insert(i);
            let current = root(&mut parent, i);
            parent[current] = root(&mut parent, owner);
        }
    }
    let mut groups = Vec::new();
    let mut positions = HashMap::new();
    // Each resource belongs to exactly one connected component.
    let mut seen = HashSet::new();
    let mut dirty = HashSet::new();
    let mut snapshots = HashSet::new();
    for (i, (node, keys)) in nodes.into_iter().enumerate() {
        let position = *positions.entry(root(&mut parent, i)).or_insert_with(|| {
            groups.push(Group::default());
            groups.len() - 1
        });
        let group = &mut groups[position];
        for key in keys {
            if seen.insert(key) {
                match key {
                    Resource::Entry(id) => group.entry_ids.push(id.into()),
                    Resource::Path(path) => group.paths.push(path.into()),
                }
            }
            if let Resource::Entry(id) = key
                && !matches!(node, Node::Skipped(..))
                && dirty.insert(id)
            {
                group.dirty_entry_ids.push(id.into());
            }
        }
        match node {
            Node::Skipped(i, _) => group.skipped.push(i),
            Node::Superseded(i, item) => {
                group.superseded.push(i);
                if let Some(path) = item.existing.as_ref().and_then(Owner::live_path)
                    && !claimed.contains(path)
                {
                    group.retire.push(i);
                }
            }
            Node::Plan(i, plan) => {
                let old = plan.existing.as_ref().and_then(Owner::live_path);
                let adopted = plan.adopted.as_ref().and_then(|e| e.path.as_deref());
                let target = plan.final_path.as_deref();
                for path in [target, old, adopted].into_iter().flatten() {
                    if !path.is_empty() && snapshots.insert(path) {
                        group.snapshot_paths.push(path.into());
                    }
                }
                // A tombstone's historical metadata path may already belong to another entry.
                // Unlinking an old spelling can also remove an aliased adopted destination.
                let remove = !plan.moved && old.is_some() && old != target;
                if remove {
                    group.remove.push(i);
                }
                let content = plan.content(input.read_only, remove);
                let cache_base = matches!(content, Content::Adopt | Content::Download)
                    && target.is_some_and(crate::rules::auto_merge);
                group.plans.push(PlannedContent {
                    index: i,
                    content,
                    cache_base,
                });
            }
        }
    }
    groups
}
