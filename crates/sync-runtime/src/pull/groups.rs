use super::{Batch, Content, Entry, Plan, Row, unique};
use std::collections::{HashMap, HashSet};

pub(super) struct OtherEntry {
    pub item: Entry,
    pub existing: Option<Row>,
}

impl Row {
    fn live_path(&self) -> Option<&str> {
        self.path
            .as_deref()
            .filter(|path| !self.deleted && !path.is_empty())
    }
}

#[derive(Clone, Copy, Hash, PartialEq, Eq)]
enum Resource<'a> {
    Entry(&'a str),
    Path(&'a str),
}

impl Plan {
    fn resources(&self) -> Vec<Resource<'_>> {
        use Resource::*;
        let adopted = self.adopted.as_ref().map(|a| &a.entry);
        let displaced = self.displaced.as_ref();
        let mut keys = vec![Entry(self.item.id())];
        for owner in [adopted, displaced].into_iter().flatten() {
            keys.push(Entry(&owner.entry_id))
        }
        for path in [
            self.path.as_deref(),
            self.existing.as_ref().and_then(|r| r.path.as_deref()),
            Some(&self.item.metadata.path),
            adopted.and_then(|r| r.path.as_deref()),
            displaced.and_then(|r| r.path.as_deref()),
        ]
        .into_iter()
        .flatten()
        {
            keys.push(Path(path))
        }
        keys
    }
}

impl OtherEntry {
    fn resources(&self) -> Vec<Resource<'_>> {
        let mut keys = vec![
            Resource::Entry(self.item.id()),
            Resource::Path(&self.item.metadata.path),
        ];
        if let Some(path) = self.existing.as_ref().and_then(|r| r.path.as_deref()) {
            keys.push(Resource::Path(path))
        }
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

// Connect all shared paths and store identities before assigning any writes.
// The first occurrence of a component determines its application order.
fn components(keys: Vec<Vec<Resource<'_>>>, dirty_count: usize) -> (Vec<Batch>, Vec<usize>) {
    let mut parent: Vec<_> = (0..keys.len()).collect();
    let mut owners = HashMap::new();
    for (i, resources) in keys.iter().enumerate() {
        for key in resources {
            let owner = *owners.entry(*key).or_insert(i);
            let current = root(&mut parent, i);
            parent[current] = root(&mut parent, owner);
        }
    }
    let mut groups = vec![];
    let mut positions = HashMap::new();
    let mut seen = HashSet::new();
    let mut indices = vec![];
    for (i, resources) in keys.into_iter().enumerate() {
        let position = *positions.entry(root(&mut parent, i)).or_insert_with(|| {
            groups.push(Batch::default());
            groups.len() - 1
        });
        indices.push(position);
        let locks = &mut groups[position].locks;
        for key in resources {
            if !seen.insert(key) {
                continue;
            }
            match key {
                Resource::Entry(id) => {
                    locks.entry_ids.push(id.into());
                    // Skipped rows come last and never mutate dirty entries.
                    if i < dirty_count {
                        locks.dirty_entry_ids.push(id.into())
                    }
                }
                Resource::Path(path) => locks.paths.push(path.into()),
            }
        }
    }
    (groups, indices)
}

pub(super) fn group_applications(
    plans: Vec<Plan>,
    superseded: Vec<OtherEntry>,
    skipped: Vec<OtherEntry>,
    read_only: bool,
) -> Vec<Batch> {
    let keys = plans
        .iter()
        .map(Plan::resources)
        .chain(superseded.iter().chain(&skipped).map(OtherEntry::resources))
        .map(|mut keys| {
            keys.retain(|r| match r {
                Resource::Entry(s) | Resource::Path(s) => !s.is_empty(),
            });
            keys
        })
        .collect();
    let (mut groups, indices) = components(keys, plans.len() + superseded.len());
    let mut positions = indices.into_iter();
    let mut claimed = HashSet::new();
    for (mut plan, index) in plans.into_iter().zip(&mut positions) {
        let batch = &mut groups[index];
        let old = plan.existing.as_ref().and_then(Row::live_path);
        let target = plan.path.as_deref();
        if let Some(path) = target {
            claimed.insert(path.to_owned());
        }
        let adopted = plan.adopted.as_ref().and_then(|a| a.entry.path.as_deref());
        if !read_only {
            batch.snapshot.extend(
                [target, old, adopted]
                    .into_iter()
                    .flatten()
                    .map(str::to_owned),
            )
        }
        // A tombstone's historical path may already belong to another entry.
        let remove = old.filter(|path| plan.movement.is_none() && Some(*path) != target);
        if let Some(path) = remove {
            batch.remove.push(path.into())
        }
        plan.content = plan.content(read_only, remove.is_some());
        plan.cache_base = matches!(plan.content, Content::Adopt | Content::Download)
            && target.is_some_and(crate::rules::auto_merge);
        batch.plans.push(plan);
    }
    for (entry, index) in superseded.into_iter().zip(&mut positions) {
        if let Some(path) = entry.existing.as_ref().and_then(Row::live_path)
            && !claimed.contains(path)
        {
            groups[index].retire.push(path.into());
        }
        groups[index].superseded.push(entry.item);
    }
    for (entry, index) in skipped.into_iter().zip(positions) {
        groups[index].skipped.push(entry.item)
    }
    for batch in &mut groups {
        batch.remove = unique(std::mem::take(&mut batch.remove));
        batch.retire = unique(std::mem::take(&mut batch.retire));
    }
    groups
}
