use super::*;
use crate::Operation;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashMap, HashSet, btree_map::Entry as MapEntry};

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Download<'a> {
    pub state: &'a State,
    pub final_path: &'a str,
    pub hash: &'a str,
    pub existing: Option<&'a Row>,
    pub cache_base: bool,
    pub content: Content,
}
#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct FileEvent {
    pub operation: Operation,
    pub path: String,
    pub revision: u64,
}
impl Plan {
    pub(super) fn event(&self, preparing: bool) -> FileEvent {
        let path =
            if preparing { None } else { self.path.as_ref() }.unwrap_or(&self.item.metadata.path);
        FileEvent {
            operation: if self.item.state.deleted {
                Operation::Delete
            } else {
                Operation::Upsert
            },
            path: path.clone(),
            revision: self.item.state.revision,
        }
    }
}
#[derive(Clone, Copy, Deserialize, Serialize, Debug, PartialEq)]
#[serde(rename_all = "kebab-case")]
pub enum Merge {
    Local,
    RemoteText,
    KeepSource,
    AlreadyPresent,
}
#[derive(Default)]
pub(super) struct Resolution {
    pub merge: Option<Merge>,
    pub pending: Option<String>,
}
#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(Clone))]
pub struct Conflict {
    pub entry_id: String,
    pub op: Operation,
    pub reason: &'static str,
    pub original_path: String,
    pub conflict_path: Option<String>,
}
/// Pull-only replicas do not snapshot local edits. Writable vaults record
/// the expected destination after any earlier moves or removals in the group.
#[derive(Clone, Debug)]
pub enum DiskExpectation {
    Replica,
    Absent,
    Present(String),
}

impl DiskExpectation {
    fn at(hash: Option<&Option<String>>) -> Self {
        match hash {
            None => Self::Replica,
            Some(None) => Self::Absent,
            Some(Some(hash)) => Self::Present(hash.clone()),
        }
    }
}

#[derive(Debug)]
#[cfg_attr(test, derive(Clone))]
pub enum Write {
    Conflict {
        event: Conflict,
        mutation_id: String,
        /// A previous attempt already preserved these exact bytes.
        existing_copy_hash: Option<String>,
    },
    Skip {
        row: Remote,
    },
    Supersede {
        entry_id: String,
        incoming: Option<Remote>,
    },
    Remove {
        expected: DiskExpectation,
        path: String,
    },
    Adopt {
        entry_id: String,
        mutation_id: Option<String>,
    },
    Release {
        row: Row,
    },
    Move {
        entry_id: String,
        from: String,
        to: String,
        alias: bool,
    },
    Verify {
        entry_id: String,
        path: String,
    },
    Journal {
        entry_id: String,
        path: String,
        expected: Option<String>,
        pending: Option<String>,
        /// Keep the replaced text so a later conditional write can compare it.
        text: bool,
    },
    Replace {
        entry_id: String,
        path: String,
        local: bool,
    },
    Install {
        expected: DiskExpectation,
        entry_id: String,
        path: String,
    },
    Preserve {
        entry_id: String,
    },
    CommitMerge {
        entry_id: String,
    },
    Upsert {
        row: Row,
    },
    Clear {
        entry_id: String,
        mutation_id: String,
    },
}
pub use crate::store::RemoteRow as Remote;
impl Entry {
    fn remote(&self, path: Option<String>) -> Remote {
        let s = &self.state;
        Remote {
            entry_id: self.id().into(),
            path,
            revision: s.revision,
            blob_id: if s.deleted { None } else { s.blob_id.clone() },
            hash: self.metadata.hash.clone(),
            deleted: s.deleted,
            updated_at: s.updated_at,
        }
    }
}
// A preparation can observe the same path when planning and when capturing
// conflict bytes. Conflicting observations require a fresh plan under the lock.
#[derive(Clone, Debug)]
pub(crate) enum Observation {
    Hash(Option<String>),
    Changed,
}
#[derive(Default, Debug)]
#[cfg_attr(test, derive(Clone))]
pub struct Application {
    pub(crate) locks: Locks,
    pub(crate) disk: BTreeMap<String, Observation>,
    pub(crate) files: Vec<FileEvent>,
    pub(crate) suppress: Vec<String>,
    pub(crate) writes: Vec<Write>,
    pub(super) collisions: Vec<Conflict>,
    pub(crate) cleanup: Vec<String>,
    pub(super) queued: bool,
    pub(super) written: u64,
    pub(super) conflicts: u64,
}
/// Only a failure before the first mutation can re-enter preparation in
/// the same window. Later failures leave recovery to the next pull.
#[derive(Debug)]
pub enum ApplyFailure<E> {
    BeforeWrite(E),
    Interrupted(E),
    AfterCommit(E),
}

impl<E> ApplyFailure<E> {
    pub(super) fn into_error(self) -> E {
        match self {
            Self::BeforeWrite(e) | Self::Interrupted(e) | Self::AfterCommit(e) => e,
        }
    }
}

#[derive(Default)]
pub struct AppliedFiles {
    pub deleted: u64,
    pub copies: u64,
}

impl Application {
    // Resolve write ordering before acquiring the store locks. Execution
    // rechecks the disk snapshot under those locks and rolls back the store on error.
    pub(super) fn build(
        batch: Batch,
        disk: Vec<(String, Option<String>)>,
        copies: Vec<Write>,
        resolutions: Vec<Resolution>,
        clear: Vec<(String, String)>,
        journal: bool,
    ) -> Self {
        let files = batch.plans.iter().map(|p| p.event(false)).collect();
        let mut writes = copies;
        let mut collisions = Vec::new();
        let mut hashes: HashMap<_, _> = disk.iter().cloned().collect();
        for e in batch.skipped {
            writes.push(Write::Skip {
                row: e.remote(Some(e.metadata.path.clone())),
            })
        }
        let mut retired = HashSet::new();
        for e in batch.superseded {
            retired.insert(e.id().to_owned());
            writes.push(Write::Supersede {
                entry_id: e.id().into(),
                incoming: Some(e.remote(e.state.deleted.then(|| e.metadata.path.clone()))),
            })
        }
        for r in batch.plans.iter().filter_map(|p| p.displaced.as_ref()) {
            if retired.insert(r.entry_id.clone()) {
                writes.push(Write::Supersede {
                    entry_id: r.entry_id.clone(),
                    incoming: None,
                })
            }
        }
        for path in batch.retire {
            let expected = DiskExpectation::at(hashes.get(&path));
            if let Some(hash) = hashes.get_mut(&path) {
                *hash = None;
            }
            writes.push(Write::Remove { path, expected })
        }
        let mut adopted = HashSet::new();
        for a in batch.plans.iter().filter_map(|p| p.adopted.as_ref()) {
            if adopted.insert(&a.entry.entry_id) {
                writes.push(Write::Adopt {
                    entry_id: a.entry.entry_id.clone(),
                    mutation_id: a.hash_matches.then(|| a.pending.mutation_id.clone()),
                })
            }
        }
        // Release every changing store path before claiming any destination (cycles).
        for p in &batch.plans {
            if let Some(r) = &p.existing
                && r.path.is_some()
                && r.path != p.path
            {
                writes.push(Write::Release {
                    row: Row {
                        path: None,
                        local_mtime: None,
                        local_size: None,
                        ..r.clone()
                    },
                })
            }
        }
        for p in &batch.plans {
            if let (Some(movement), Some(from), Some(to)) = (
                p.movement,
                p.existing.as_ref().and_then(|r| r.path.clone()),
                p.path.clone(),
            ) {
                let hash = hashes.get_mut(&from).and_then(Option::take);
                if let Some(target) = hashes.get_mut(&to) {
                    *target = hash;
                }
                writes.push(Write::Move {
                    entry_id: p.item.id().into(),
                    from,
                    to,
                    alias: movement == Move::Alias,
                })
            }
        }
        for path in batch.remove {
            let expected = DiskExpectation::at(hashes.get(&path));
            if let Some(hash) = hashes.get_mut(&path) {
                *hash = None;
            }
            writes.push(Write::Remove { path, expected })
        }
        for (p, r) in batch.plans.iter().zip(&resolutions) {
            if p.content != Content::Download || r.merge == Some(Merge::KeepSource) {
                continue;
            }
            let path = p.path.as_ref().expect("download destination");
            let entry_id = p.item.id().to_owned();
            writes.push(match r.merge {
                Some(Merge::AlreadyPresent) => Write::Verify {
                    entry_id,
                    path: path.clone(),
                },
                Some(Merge::Local) => Write::Replace {
                    entry_id,
                    path: path.clone(),
                    local: true,
                },
                _ if journal => Write::Journal {
                    path: path.clone(),
                    entry_id,
                    expected: hashes.get(path).cloned().flatten(),
                    pending: r.pending.clone(),
                    text: crate::rules::auto_merge(path),
                },
                Some(Merge::RemoteText) => Write::Replace {
                    entry_id,
                    path: path.clone(),
                    local: false,
                },
                _ => Write::Install {
                    expected: DiskExpectation::at(hashes.get(path)),
                    entry_id,
                    path: path.clone(),
                },
            })
        }
        for (p, r) in batch.plans.iter().zip(resolutions) {
            let entry_id = p.item.id().to_owned();
            if p.collision {
                collisions.push(Conflict {
                    entry_id: entry_id.clone(),
                    op: Operation::Upsert,
                    reason: "remote_path_collision",
                    original_path: p.item.metadata.path.clone(),
                    conflict_path: p.path.clone(),
                })
            }
            if matches!(r.merge, Some(Merge::Local | Merge::KeepSource)) {
                writes.push(if r.merge == Some(Merge::Local) {
                    Write::CommitMerge { entry_id }
                } else {
                    Write::Preserve { entry_id }
                });
                continue;
            }
            let adopted = p
                .adopted
                .as_ref()
                .filter(|_| p.content == Content::Adopt)
                .map(|a| &a.entry);
            let old = p
                .existing
                .as_ref()
                .filter(|_| matches!(p.content, Content::Reuse | Content::Adopt));
            let remote = p.item.remote(if p.item.state.deleted {
                Some(p.item.metadata.path.clone())
            } else {
                p.path.clone()
            });
            writes.push(Write::Upsert {
                row: Row {
                    entry_id,
                    path: remote.path,
                    revision: Some(remote.revision),
                    blob_id: remote.blob_id,
                    hash: remote.hash,
                    deleted: remote.deleted,
                    updated_at: remote.updated_at,
                    local_mtime: adopted
                        .and_then(|a| a.local_mtime)
                        .or_else(|| old.and_then(|r| r.local_mtime)),
                    local_size: adopted
                        .and_then(|a| a.local_size)
                        .or_else(|| old.and_then(|r| r.local_size)),
                },
            })
        }
        writes.extend(
            clear
                .into_iter()
                .map(|(entry_id, mutation_id)| Write::Clear {
                    entry_id,
                    mutation_id,
                }),
        );
        Self::from_writes(batch.dependencies, disk, files, writes, collisions)
    }

    /// Include read dependencies from grouping and preparation, then add the
    /// resources and follow-up work of each concrete effect. Conflict copies
    /// are intentionally visible to the watcher so they become local edits.
    pub(crate) fn from_writes(
        dependencies: crate::coordinator::Resources,
        disk: Vec<(String, Option<String>)>,
        files: Vec<FileEvent>,
        writes: Vec<Write>,
        collisions: Vec<Conflict>,
    ) -> Self {
        let mut app = Self {
            locks: Locks {
                entry_ids: dependencies.entries,
                paths: dependencies.paths,
            },
            conflicts: collisions.len() as u64,
            files,
            writes,
            collisions,
            ..Self::default()
        };
        let mut written = HashSet::new();
        for (path, hash) in disk {
            match app.disk.entry(path) {
                MapEntry::Vacant(slot) => {
                    slot.insert(Observation::Hash(hash));
                }
                MapEntry::Occupied(mut slot) if !matches!(slot.get(), Observation::Hash(old) if old == &hash) =>
                {
                    slot.insert(Observation::Changed);
                }
                _ => (),
            }
        }
        for write in &app.writes {
            if let Write::Journal { path, .. }
            | Write::Replace { path, .. }
            | Write::Install { path, .. } = write
            {
                written.insert(path.as_str());
                app.suppress.push(path.clone());
            }
            match write {
                Write::Conflict {
                    event,
                    existing_copy_hash,
                    ..
                } => {
                    app.locks.entry_ids.push(event.entry_id.clone());
                    app.locks.paths.push(event.original_path.clone());
                    if let Some(path) = &event.conflict_path {
                        app.conflicts += u64::from(existing_copy_hash.is_none());
                        app.locks.paths.push(path.clone());
                        app.disk
                            .entry(path.clone())
                            .or_insert_with(|| Observation::Hash(existing_copy_hash.clone()));
                    }
                }
                Write::Remove { path, .. } => app.suppress.push(path.clone()),
                Write::Move { from, to, .. } => app.suppress.extend([from.clone(), to.clone()]),
                Write::Verify { path, .. } => app.locks.paths.push(path.clone()),
                Write::Journal { entry_id, .. } => app.cleanup.push(entry_id.clone()),
                Write::Install { .. } | Write::Replace { .. } => {}
                Write::Clear { entry_id, .. } => app.locks.entry_ids.push(entry_id.clone()),
                Write::Skip { row } => app.locks.entry_ids.push(row.entry_id.clone()),
                Write::Release { row } | Write::Upsert { row } => {
                    app.locks.entry_ids.push(row.entry_id.clone())
                }
                Write::Supersede { entry_id, .. } | Write::Adopt { entry_id, .. } => {
                    app.locks.entry_ids.push(entry_id.clone())
                }
                Write::CommitMerge { entry_id } | Write::Preserve { entry_id } => {
                    app.locks.entry_ids.push(entry_id.clone());
                    app.cleanup.push(entry_id.clone());
                    app.queued = true;
                }
            }
        }
        app.written = written.len() as u64;
        app.suppress = unique(app.suppress);
        app.locks.paths.extend(app.suppress.iter().cloned());
        app.locks.paths.extend(app.disk.keys().cloned());
        app.locks.entry_ids = unique(app.locks.entry_ids);
        app.locks.paths = unique(app.locks.paths);
        app
    }
}
