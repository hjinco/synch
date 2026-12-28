mod build;

use super::*;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashSet};
use sync_content::Operation;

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
impl Entry {
    pub(super) fn event(&self, destination: Option<&str>) -> FileEvent {
        FileEvent {
            operation: self.state.operation(),
            path: destination.unwrap_or(&self.metadata.path).to_owned(),
            revision: self.state.revision,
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
        /// The original stays on the host filesystem until commit.
        capture: bool,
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
pub(crate) use sync_vault_store::RemoteRow as Remote;

// A preparation can observe the same path when planning and when capturing
// conflict bytes. Conflicting observations require a fresh plan under the lock.
#[derive(Clone, Debug, PartialEq)]
pub(crate) enum Observation {
    Hash(Option<String>),
    Changed,
}
#[derive(Default, Debug)]
#[cfg_attr(test, derive(Clone))]
pub struct Application {
    pub(super) trace: sync_trace::Scope,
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
    /// Include read dependencies from grouping and preparation, then add the
    /// resources and follow-up work of each concrete effect. Conflict copies
    /// are intentionally visible to the watcher so they become local edits.
    pub(crate) fn from_writes(
        dependencies: crate::execution::coordinator::Resources,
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
        for (path, hash) in disk {
            let observed = Observation::Hash(hash);
            app.disk
                .entry(path)
                .and_modify(|previous| {
                    if *previous != observed {
                        *previous = Observation::Changed;
                    }
                })
                .or_insert(observed);
        }
        let mut written = HashSet::new();
        for write in &app.writes {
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
                Write::Journal { path, .. }
                | Write::Replace { path, .. }
                | Write::Install { path, .. } => {
                    written.insert(path.as_str());
                    app.suppress.push(path.clone());
                    if let Write::Journal { entry_id, .. } = write {
                        app.cleanup.push(entry_id.clone());
                    }
                }
                Write::Skip { row } => app.locks.entry_ids.push(row.entry_id.clone()),
                Write::Release { row } | Write::Upsert { row } => {
                    app.locks.entry_ids.push(row.entry_id.clone())
                }
                Write::Clear { entry_id, .. }
                | Write::Supersede { entry_id, .. }
                | Write::Adopt { entry_id, .. } => app.locks.entry_ids.push(entry_id.clone()),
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
