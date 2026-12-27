//! Session-local edits overlay the last accepted revision or submitted request.
//! All readers see the same edit, including scans and conflict resolution.
//! Changes that also touch disk become visible only after the transaction succeeds.
use super::{Invalid, Lookup, Op, Plan, Progress, Record, Writes};
use crate::Status;
use std::{
    cell::RefCell,
    collections::{HashMap, HashSet},
    rc::Rc,
};

#[derive(Clone, Default)]
pub struct Edits(Rc<RefCell<Queue>>);

#[derive(Default)]
struct Queue {
    rows: HashMap<String, Edit>,
    paths: HashMap<String, String>,
    mutations: HashMap<String, String>,
    progress: Progress,
    config_dir: String,
}

struct Edit {
    saved: Option<Record>,
    current: Record,
}

#[derive(Default)]
pub struct Changes(Vec<(String, Option<Edit>)>);

impl Edits {
    pub fn configure(&self, config_dir: &str) {
        config_dir.clone_into(&mut self.0.borrow_mut().config_dir);
    }

    pub fn is_empty(&self) -> bool {
        self.0.borrow().rows.is_empty()
    }

    pub fn progress(&self) -> Progress {
        self.0.borrow().progress
    }

    pub fn project<T>(
        &self,
        rows: &mut Vec<T>,
        id: impl Fn(&T) -> &str,
        project: impl Fn(&Record) -> T,
    ) {
        let queue = self.0.borrow();
        if queue.rows.is_empty() {
            return;
        }
        rows.retain(|r| !queue.rows.contains_key(id(r)));
        rows.extend(queue.rows.values().map(|e| project(&e.current)));
        rows.sort_unstable_by(|a, b| id(a).cmp(id(b)));
    }

    pub fn read(&self, lookups: &[Lookup], mut groups: Vec<Vec<Record>>) -> Vec<Vec<Record>> {
        let queue = self.0.borrow();
        if !queue.rows.is_empty() {
            for (lookup, rows) in lookups.iter().zip(&mut groups) {
                queue.overlay(lookup, rows);
            }
        }
        groups
    }

    pub fn decide(
        &self,
        plan: &Plan,
        entries: Vec<Vec<Record>>,
        hashes: Vec<Option<String>>,
    ) -> Result<Option<(Writes, Changes)>, Invalid> {
        let mut changes = Changes::default();
        let queue = self.0.borrow();
        let mut stage = Stage {
            queue: &queue,
            changes: &mut changes,
            local: matches!(plan.0.as_ref(), Op::Reconcile(_)),
            replacements: match plan.0.as_ref() {
                Op::Reconcile(updates) => updates
                    .iter()
                    .filter(|u| u.replaces_move)
                    .map(|u| u.entry_id.as_str())
                    .collect(),
                _ => HashSet::new(),
            },
        };
        Ok(plan
            .decide_inner(entries, hashes, Some(&mut stage))?
            .map(|writes| (writes, changes)))
    }

    pub fn apply(&self, changes: Changes) {
        let mut queue = self.0.borrow_mut();
        for (id, change) in changes.0 {
            if let Some(old) = queue.rows.remove(&id) {
                queue
                    .progress
                    .add(Progress::delta(Some(&old.current), old.saved.as_ref()));
                if let Some(path) = old.current.local_path_key {
                    if queue.paths.get(&path) == Some(&id) {
                        queue.paths.remove(&path);
                    }
                }
                if let Some(mid) = old.current.pending_mutation_id {
                    queue.mutations.remove(&mid);
                }
            }
            if let Some(edit) = change {
                queue
                    .progress
                    .add(Progress::delta(edit.saved.as_ref(), Some(&edit.current)));
                queue
                    .paths
                    .insert(edit.current.local_path_key.clone().unwrap(), id.clone());
                queue.mutations.insert(
                    edit.current.pending_mutation_id.clone().unwrap(),
                    id.clone(),
                );
                queue.rows.insert(id, edit);
            }
        }
    }
}

impl Queue {
    fn overlay(&self, lookup: &Lookup, rows: &mut Vec<Record>) {
        let one = match lookup {
            Lookup::Id(id) => Some(id),
            Lookup::LocalPath(path) => self.paths.get(path),
            Lookup::RemotePath(_) => rows.first().map(|r| &r.entry_id),
            Lookup::MutationId(id) => {
                rows.retain(|r| !self.rows.contains_key(&r.entry_id));
                self.mutations.get(id)
            }
            Lookup::All => {
                rows.retain(|r| !self.rows.contains_key(&r.entry_id));
                rows.extend(self.rows.values().map(|e| e.current.clone()));
                rows.sort_unstable_by(|a, b| a.entry_id.cmp(&b.entry_id));
                return;
            }
            Lookup::Pending {
                limit,
                exclude,
                event,
            } => {
                // A save during commit shadows a submitted mutation for the same entry.
                rows.retain(|r| !self.rows.contains_key(&r.entry_id));
                if event.as_ref().is_some_and(|e| e.hash.is_none()) {
                    return;
                }
                let skip: HashSet<_> = exclude.iter().collect();
                let mut pending: Vec<_> = self
                    .rows
                    .values()
                    .map(|e| &e.current)
                    .filter(|r| {
                        !skip.contains(&r.entry_id)
                            && event.as_ref().is_none_or(|e| r.pending_hash == e.hash)
                    })
                    .collect();
                let order = |a: &Record, b: &Record| {
                    a.pending_created_at
                        .unwrap_or_default()
                        .total_cmp(&b.pending_created_at.unwrap_or_default())
                        .then_with(|| a.entry_id.cmp(&b.entry_id))
                };
                // Only clone the requested page, even for a large initial scan.
                if let Some(n) = limit.map(|n| n as usize).filter(|&n| n < pending.len()) {
                    pending.select_nth_unstable_by(n, |a, b| order(a, b));
                    pending.truncate(n);
                }
                rows.extend(pending.into_iter().cloned());
                rows.sort_unstable_by(order);
                if let Some(n) = limit {
                    rows.truncate(*n as usize);
                }
                return;
            }
            Lookup::Blocked(_) | Lookup::Installing { .. } => return,
        };
        if let Some(edit) = one.and_then(|key| self.rows.get(key)) {
            *rows = vec![edit.current.clone()];
        }
    }

    fn ordinary(&self, row: &Record) -> bool {
        let Some(path) = row.local_path_key.as_deref() else {
            return false;
        };
        let config = if self.config_dir.is_empty() {
            ".obsidian"
        } else {
            &self.config_dir
        };
        row.pending_status == Some(Status::Pending)
            && row.pending_op == Some(sync_content::Operation::Upsert)
            && row.has_pending()
            && !path.split('/').next().is_some_and(|dir| dir == config)
            && !row.has_chained_move()
            && row.restore_intent().is_none()
            && ![Record::MERGE_OUTPUT, Record::DISPLACEMENT]
                .iter()
                .any(|key| row.extra.contains_key(*key))
            && ((!row.remote_known && row.base_revision == 0)
                || (row.remote_known
                    && row.remote_revision > 0
                    && row.remote_path_key == row.local_path_key
                    && row.base_path == row.local_path
                    && row.base_revision == row.remote_revision
                    && !row.base_deleted))
    }
}

pub(super) struct Stage<'a> {
    queue: &'a Queue,
    changes: &'a mut Changes,
    local: bool,
    replacements: HashSet<&'a str>,
}

impl<'a> Stage<'a> {
    pub(super) fn load(&self, lookups: &[Lookup], groups: &mut [Vec<Record>]) -> bool {
        if self.queue.rows.is_empty() {
            return true;
        }
        for (lookup, rows) in lookups.iter().zip(groups) {
            // Don't overwrite a durable revision changed by another writer.
            if let Lookup::Id(id) = lookup
                && let Some(edit) = self.queue.rows.get(id)
                && rows.first() != edit.saved.as_ref()
            {
                return false;
            }
            self.queue.overlay(lookup, rows);
        }
        true
    }

    // Translate an already validated change back to the two durable states.
    pub(super) fn split<'b>(
        &'b mut self,
        id: &str,
        previous: Option<&'b Record>,
        change: &mut Option<Record>,
    ) -> Option<&'b Record> {
        let edit = self.queue.rows.get(id);
        let saved = edit.map_or(previous, |e| e.saved.as_ref());
        let upload_commit = previous.is_some_and(|p| p.extra.contains_key(Record::UPLOAD_COMMIT));
        let local_save = self.local
            && previous.is_none_or(|p| {
                !p.is_dirty()
                    || (!p.has_v3() && !p.marked(Record::QUEUED_V2) && self.queue.ordinary(p))
            });
        if (edit.is_some() || upload_commit || local_save)
            && let Some(next) = change.as_ref()
            && !self.replacements.contains(id)
            && next.marked(next.queue_marker())
            && self.queue.ordinary(next)
        {
            // Keep the submitted request until its reply rebases the later save.
            let baseline = if upload_commit && next.base_revision == 0 {
                None
            } else if upload_commit || next.base_revision > saved.map_or(0, |r| r.base_revision) {
                let mut accepted = next.clone();
                accepted.clear_pending();
                accepted.set_local(&next.remote().unwrap().into());
                Some(accepted.normalized())
            } else {
                saved.cloned()
            };
            let current = std::mem::replace(change, baseline.clone()).unwrap();
            self.changes.0.push((
                id.into(),
                Some(Edit {
                    saved: baseline,
                    current,
                }),
            ));
        } else if edit.is_some() {
            self.changes.0.push((id.into(), None));
        }
        saved
    }
}

impl Plan {
    pub fn local_edits(&self) -> bool {
        matches!(self.0.as_ref(), Op::Reconcile(updates) if !updates.is_empty() && updates.iter().all(super::Reconcile::local_edit))
    }
}
