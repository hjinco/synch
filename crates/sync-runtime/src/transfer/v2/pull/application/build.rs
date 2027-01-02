//! Turn a resolved batch into an ordered list of effects before acquiring locks.
//! Execution rechecks the original observations, even when earlier writes in
//! the batch will change what a later write should expect.
use crate::transfer::v2::pull::{
    Application, Batch, Conflict, Content, DiskExpectation, Entry, Merge, Move, Placement, Plan,
    Remote, Row, Write, pending::PendingWrites,
};
use std::collections::{HashMap, HashSet};
use sync_content::Operation;

impl Application {
    pub(in crate::transfer::v2::pull) fn build(
        batch: Batch,
        disk: Vec<(String, Option<String>)>,
        pending: PendingWrites,
        journal: bool,
    ) -> Self {
        let plans = &batch.plans;
        let files = plans.iter().map(|p| p.item.event(p.path())).collect();
        let mut projected = ProjectedDisk::new(&disk);

        // Preserve local edits before retiring owners or moving their files.
        let mut writes = pending.copies;
        retire_owners(&mut writes, plans, batch.skipped, batch.superseded);
        writes.extend(batch.retire.into_iter().map(|path| projected.remove(path)));

        // Free every changing store path first, including cycles of renames.
        release_paths(&mut writes, plans);
        writes.extend(plans.iter().filter_map(|p| projected.movement(p)));
        writes.extend(batch.remove.into_iter().map(|path| projected.remove(path)));

        // Install the whole group before recording any of its new revisions.
        writes.extend(plans.iter().filter_map(|p| p.install(&projected, journal)));
        writes.extend(plans.iter().map(Plan::commit));
        writes.extend(
            pending
                .clear
                .into_iter()
                .map(|(entry_id, mutation_id)| Write::Clear {
                    entry_id,
                    mutation_id,
                }),
        );
        let collisions = plans.iter().filter_map(Plan::collision).collect();
        Self::from_writes(batch.dependencies, disk, files, writes, collisions)
    }
}

fn retire_owners(
    writes: &mut Vec<Write>,
    plans: &[Plan],
    skipped: Vec<Entry>,
    superseded: Vec<Entry>,
) {
    for entry in skipped {
        writes.push(Write::Skip {
            row: entry.remote(Some(entry.metadata.path.clone())),
        })
    }
    let mut retired = HashSet::new();
    for entry in superseded {
        retired.insert(entry.id().to_owned());
        writes.push(Write::Supersede {
            entry_id: entry.id().into(),
            incoming: Some(entry.remote(entry.state.deleted.then(|| entry.metadata.path.clone()))),
        })
    }
    for row in plans.iter().filter_map(|p| p.placement.displaced()) {
        if retired.insert(row.entry_id.clone()) {
            writes.push(Write::Supersede {
                entry_id: row.entry_id.clone(),
                incoming: None,
            })
        }
    }
}

fn release_paths(writes: &mut Vec<Write>, plans: &[Plan]) {
    let mut adopted = HashSet::new();
    for a in plans.iter().filter_map(|p| p.placement.adopted()) {
        if adopted.insert(&a.entry.entry_id) {
            writes.push(Write::Adopt {
                entry_id: a.entry.entry_id.clone(),
                mutation_id: a.hash_matches.then(|| a.pending.mutation_id.clone()),
            })
        }
    }
    for plan in plans {
        if let Some(row) = &plan.existing
            && row.path.is_some()
            && row.path.as_deref() != plan.path()
        {
            writes.push(Write::Release {
                row: Row {
                    path: None,
                    local_mtime: None,
                    local_size: None,
                    ..row.clone()
                },
            })
        }
    }
}

/// A missing key is an untracked replica path. Only tracked paths change
/// between present and absent as the batch advances.
struct ProjectedDisk<'a> {
    hashes: HashMap<&'a str, Option<&'a str>>,
}

impl<'a> ProjectedDisk<'a> {
    fn new(disk: &'a [(String, Option<String>)]) -> Self {
        Self {
            hashes: disk
                .iter()
                .map(|(path, hash)| (path.as_str(), hash.as_deref()))
                .collect(),
        }
    }

    fn expected(&self, path: &str) -> DiskExpectation {
        match self.hashes.get(path).copied() {
            None => DiskExpectation::Replica,
            Some(None) => DiskExpectation::Absent,
            Some(Some(hash)) => DiskExpectation::Present(hash.into()),
        }
    }

    fn hash(&self, path: &str) -> Option<String> {
        self.hashes.get(path).copied().flatten().map(str::to_owned)
    }

    fn remove(&mut self, path: String) -> Write {
        let expected = self.expected(&path);
        if let Some(hash) = self.hashes.get_mut(path.as_str()) {
            *hash = None;
        }
        Write::Remove { path, expected }
    }

    fn movement(&mut self, plan: &Plan) -> Option<Write> {
        let movement = plan.placement.movement()?;
        let from = plan.existing.as_ref()?.path.as_deref()?;
        let to = plan.path()?;
        let hash = self.hashes.get_mut(from).and_then(Option::take);
        if let Some(target) = self.hashes.get_mut(to) {
            *target = hash;
        }
        Some(Write::Move {
            entry_id: plan.item.id().into(),
            from: from.into(),
            to: to.into(),
            alias: movement == Move::Alias,
        })
    }
}

impl Plan {
    fn install(&self, disk: &ProjectedDisk<'_>, journal: bool) -> Option<Write> {
        if self.content != Content::Download {
            return None;
        }
        let path = self.path().expect("download destination").to_owned();
        let entry_id = self.item.id().to_owned();
        let capture =
            self.resolution.capture && disk.hashes.get(path.as_str()).is_some_and(Option::is_some);
        Some(match self.resolution.merge {
            Some(Merge::KeepSource) => return None,
            Some(Merge::AlreadyPresent) => Write::Verify { entry_id, path },
            Some(Merge::Local) => Write::Replace {
                entry_id,
                path,
                local: true,
            },
            Some(Merge::RemoteText) | None if journal || capture => Write::Journal {
                expected: disk.hash(&path),
                pending: self.resolution.pending.clone(),
                text: sync_rules::supports_text_replacement(&path),
                capture,
                path,
                entry_id,
            },
            Some(Merge::RemoteText) => Write::Replace {
                entry_id,
                path,
                local: false,
            },
            None => Write::Install {
                expected: disk.expected(&path),
                entry_id,
                path,
            },
        })
    }

    fn commit(&self) -> Write {
        match self.resolution.merge {
            Some(Merge::Local) => Write::CommitMerge {
                entry_id: self.item.id().into(),
            },
            Some(Merge::KeepSource) => Write::Preserve {
                entry_id: self.item.id().into(),
            },
            Some(Merge::AlreadyPresent | Merge::RemoteText) | None => Write::Upsert {
                row: self.installed_row(),
            },
        }
    }

    fn installed_row(&self) -> Row {
        let adopted = self
            .placement
            .adopted()
            .filter(|_| self.content == Content::Adopt)
            .map(|a| &a.entry);
        let old = self
            .existing
            .as_ref()
            .filter(|_| matches!(self.content, Content::Reuse | Content::Adopt));
        let remote = self.item.remote(if self.item.state.deleted {
            Some(self.item.metadata.path.clone())
        } else {
            self.path().map(str::to_owned)
        });
        Row {
            local_mtime: adopted
                .and_then(|a| a.local_mtime)
                .or_else(|| old.and_then(|r| r.local_mtime)),
            local_size: adopted
                .and_then(|a| a.local_size)
                .or_else(|| old.and_then(|r| r.local_size)),
            ..remote.into()
        }
    }

    fn collision(&self) -> Option<Conflict> {
        let Placement::Conflict { path } = &self.placement else {
            return None;
        };
        Some(Conflict {
            entry_id: self.item.id().into(),
            op: Operation::Upsert,
            reason: "remote_path_collision",
            original_path: self.item.metadata.path.clone(),
            conflict_path: Some(path.clone()),
        })
    }
}

impl Entry {
    fn remote(&self, path: Option<String>) -> Remote {
        let snapshot = self.snapshot();
        Remote {
            v3: snapshot.content.v3.cloned().map(Box::new),
            entry_id: snapshot.entry_id.into(),
            path,
            revision: snapshot.revision,
            blob_id: snapshot.content.blob_id.map(str::to_owned),
            hash: snapshot.content.hash.map(str::to_owned),
            deleted: snapshot.deleted,
            updated_at: self.state.updated_at,
        }
    }
}
