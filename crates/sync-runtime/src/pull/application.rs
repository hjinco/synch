use super::*;
use crate::Operation;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};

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
#[derive(Debug)]
#[cfg_attr(test, derive(Clone))]
pub enum Write {
    Conflict {
        event: Conflict,
        mutation_id: String,
    },
    Skip {
        row: Remote,
    },
    Supersede {
        entry_id: String,
        incoming: Option<Remote>,
    },
    Remove {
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
    },
    Journal {
        entry_id: String,
        expected: Option<String>,
        pending: Option<String>,
        /// Keep the replaced text so a later conditional write can compare it.
        text: bool,
    },
    Replace {
        entry_id: String,
        local: bool,
    },
    Install {
        entry_id: String,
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
        mutation_id: String,
    },
}
#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(Clone))]
pub struct Remote {
    pub entry_id: String,
    pub path: Option<String>,
    pub revision: u64,
    pub blob_id: Option<String>,
    pub hash: Option<String>,
    pub deleted: bool,
    pub updated_at: f64,
}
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
#[derive(Default, Debug)]
#[cfg_attr(test, derive(Clone))]
pub struct Application {
    pub locks: Locks,
    pub disk: Vec<(String, Option<String>)>,
    pub files: Vec<FileEvent>,
    pub suppress: Vec<String>,
    pub writes: Vec<Write>,
    pub collisions: Vec<Conflict>,
    pub cleanup: Vec<String>,
    pub queued: bool,
    pub(super) written: u64,
    pub(super) conflicts: u64,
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
        mut disk: Vec<(String, Option<String>)>,
        copies: Vec<(Conflict, String)>,
        resolutions: Vec<Resolution>,
        clear: Vec<String>,
        journal: bool,
    ) -> Self {
        let mut app = Self {
            locks: batch.locks,
            files: batch.plans.iter().map(|p| p.event(false)).collect(),
            ..Self::default()
        };
        let mut hashes: HashMap<_, _> = disk.iter().cloned().collect();
        let mut suppressed = batch.retire.clone();
        suppressed.extend(batch.remove.iter().cloned());
        for (event, mutation_id) in copies {
            app.locks.paths.push(event.original_path.clone());
            if let Some(path) = &event.conflict_path {
                app.conflicts += 1;
                app.locks.paths.push(path.clone());
                if !hashes.contains_key(path) {
                    disk.push((path.clone(), None))
                }
            }
            app.writes.push(Write::Conflict { event, mutation_id })
        }
        app.disk = disk;
        for e in batch.skipped {
            app.writes.push(Write::Skip {
                row: e.remote(Some(e.metadata.path.clone())),
            })
        }
        let mut retired = HashSet::new();
        for e in batch.superseded {
            retired.insert(e.id().to_owned());
            app.writes.push(Write::Supersede {
                entry_id: e.id().into(),
                incoming: Some(e.remote(e.state.deleted.then(|| e.metadata.path.clone()))),
            })
        }
        for r in batch.plans.iter().filter_map(|p| p.displaced.as_ref()) {
            if retired.insert(r.entry_id.clone()) {
                app.writes.push(Write::Supersede {
                    entry_id: r.entry_id.clone(),
                    incoming: None,
                })
            }
        }
        for path in batch.retire {
            hashes.remove(&path);
            app.writes.push(Write::Remove { path })
        }
        let mut adopted = HashSet::new();
        for a in batch.plans.iter().filter_map(|p| p.adopted.as_ref()) {
            if adopted.insert(&a.entry.entry_id) {
                app.writes.push(Write::Adopt {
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
                app.writes.push(Write::Release {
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
                suppressed.extend([from.clone(), to.clone()]);
                let hash = hashes.remove(&from).flatten();
                hashes.insert(to.clone(), hash);
                app.writes.push(Write::Move {
                    entry_id: p.item.id().into(),
                    from,
                    to,
                    alias: movement == Move::Alias,
                })
            }
        }
        for path in batch.remove {
            hashes.remove(&path);
            app.writes.push(Write::Remove { path })
        }
        let mut written = HashSet::new();
        for (p, r) in batch.plans.iter().zip(&resolutions) {
            if p.content != Content::Download || r.merge == Some(Merge::KeepSource) {
                continue;
            }
            let path = p.path.as_ref().expect("download destination");
            let entry_id = p.item.id().to_owned();
            if r.merge != Some(Merge::AlreadyPresent) {
                written.insert(path);
                suppressed.push(path.clone())
            }
            app.writes.push(match r.merge {
                Some(Merge::AlreadyPresent) => Write::Verify { entry_id },
                Some(Merge::Local) => Write::Replace {
                    entry_id,
                    local: true,
                },
                _ if journal => {
                    app.cleanup.push(entry_id.clone());
                    Write::Journal {
                        entry_id,
                        expected: hashes.get(path).cloned().flatten(),
                        pending: r.pending.clone(),
                        text: crate::rules::auto_merge(path),
                    }
                }
                Some(Merge::RemoteText) => Write::Replace {
                    entry_id,
                    local: false,
                },
                _ => Write::Install { entry_id },
            })
        }
        app.written = written.len() as u64;
        app.suppress = unique(suppressed);
        for (p, r) in batch.plans.iter().zip(resolutions) {
            let entry_id = p.item.id().to_owned();
            if p.collision {
                app.conflicts += 1;
                app.collisions.push(Conflict {
                    entry_id: entry_id.clone(),
                    op: Operation::Upsert,
                    reason: "remote_path_collision",
                    original_path: p.item.metadata.path.clone(),
                    conflict_path: p.path.clone(),
                })
            }
            if matches!(r.merge, Some(Merge::Local | Merge::KeepSource)) {
                app.queued = true;
                app.cleanup.push(entry_id.clone());
                app.writes.push(if r.merge == Some(Merge::Local) {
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
            app.writes.push(Write::Upsert {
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
        app.writes.extend(
            clear
                .into_iter()
                .map(|mutation_id| Write::Clear { mutation_id }),
        );
        app
    }
}
