use super::{Batch, Entry, Plan, Row, unique};
use std::collections::{HashMap, HashSet};

pub(super) struct OtherEntry {
    pub item: Entry,
    pub existing: Option<Row>,
}

#[derive(Clone, Copy, Hash, PartialEq, Eq)]
enum Resource<'a> {
    Entry(&'a str),
    Path(&'a str),
}

impl Plan {
    fn resources(&self) -> Vec<Resource<'_>> {
        use Resource::*;
        let previous = self.placement.previous_owner();
        let mut keys = vec![Entry(self.item.id())];
        if let Some(owner) = previous {
            keys.push(Entry(&owner.entry_id))
        }
        for path in [
            self.path(),
            self.existing.as_ref().and_then(|r| r.path.as_deref()),
            Some(&self.item.metadata.path),
            previous.and_then(|r| r.path.as_deref()),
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
fn components(keys: Vec<Vec<Resource<'_>>>) -> (Vec<Batch>, Vec<usize>) {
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
        let reads = &mut groups[position].dependencies;
        for key in resources {
            if !seen.insert(key) {
                continue;
            }
            match key {
                Resource::Entry(id) => reads.entries.push(id.into()),
                Resource::Path(path) => reads.paths.push(path.into()),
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
    let (mut groups, indices) = components(keys);
    let mut positions = indices.into_iter();
    let mut claimed = HashSet::new();
    for (plan, index) in plans.into_iter().zip(&mut positions) {
        let batch = &mut groups[index];
        let old = plan.old_path();
        let target = plan.path();
        if let Some(path) = target {
            claimed.insert(path.to_owned());
        }
        let adopted = plan
            .placement
            .adopted()
            .and_then(|a| a.entry.path.as_deref());
        if !read_only {
            batch.snapshot.extend(
                [target, old, adopted]
                    .into_iter()
                    .flatten()
                    .map(str::to_owned),
            )
        }
        if let Some(path) = plan.removal() {
            batch.remove.push(path.into())
        }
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
