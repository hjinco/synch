//! Session-local edits overlay the last accepted revision or submitted request.
//! All readers see the same edit, including scans and conflict resolution.
//! Changes that also touch disk become visible only after the transaction succeeds.
use super::{Draft, Invalid, Lookup, Op, Plan, Progress, Record, Writes};
use crate::{Mutation, RemoteRow, Row, Status, record::UploadPhase};
use std::{
    cell::RefCell,
    collections::{HashMap, HashSet},
    rc::Rc,
};

mod budget;
use budget::{Charge, EditBudget};

#[derive(Clone, Default)]
pub struct Edits(Rc<RefCell<Queue>>);

#[derive(Default)]
struct Queue {
    budget: EditBudget,
    rows: HashMap<String, Edit>,
    paths: HashMap<String, String>,
    mutations: HashMap<String, String>,
    progress: Progress,
    config_dir: String,
}

/// Keep just the edit and its compare-and-swap baseline. A fresh create
/// has no baseline. Several saves can share the same submitted request.
struct Edit {
    _charge: Charge,
    saved: Option<Rc<Record>>,
    // Conversion can authenticate a v3 head at the saved v2 revision.
    converted: Option<Rc<RemoteRow>>,
    local: Row,
    pending: Mutation,
}

impl Edit {
    fn record(&self) -> Record {
        let mut row = self
            .saved
            .as_deref()
            .cloned()
            .unwrap_or_else(|| Record::empty(self.pending.entry_id.clone()));
        if let Some(head) = &self.converted {
            row.set_remote(head);
        }
        row.set_local(&self.local);
        row.set_pending(&self.pending);
        row.queue();
        row.normalized()
    }

    fn progress(&self) -> Progress {
        let saved = Progress::of(self.saved.as_deref());
        Progress {
            completed_entries: -saved.completed_entries,
            total_entries: 1 - saved.total_entries,
        }
    }
}

#[derive(Default)]
pub struct Changes(Vec<(String, Option<Edit>)>);

impl Edits {
    #[cfg(test)]
    pub(crate) fn with_limit(limit: u64) -> Self {
        let edits = Self::default();
        edits.0.borrow_mut().budget.limit = limit;
        edits
    }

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
        rows.extend(queue.rows.values().map(|e| project(&e.record())));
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
        };
        Ok(plan
            .decide_inner(entries, hashes, Some(&mut stage))?
            .map(|writes| (writes, changes)))
    }

    pub fn apply(&self, changes: Changes) {
        let mut queue = self.0.borrow_mut();
        for (id, change) in changes.0 {
            if let Some(old) = queue.rows.remove(&id) {
                let delta = old.progress();
                queue.progress.completed_entries -= delta.completed_entries;
                queue.progress.total_entries -= delta.total_entries;
                let path = old.local.live_path().unwrap();
                if queue.paths.get(path) == Some(&id) {
                    queue.paths.remove(path);
                }
                queue.mutations.remove(&old.pending.mutation_id);
            }
            if let Some(edit) = change {
                queue.progress.add(edit.progress());
                queue
                    .paths
                    .insert(edit.local.live_path().unwrap().into(), id.clone());
                queue
                    .mutations
                    .insert(edit.pending.mutation_id.clone(), id.clone());
                queue.rows.insert(id, edit);
            }
        }
        if queue.rows.is_empty()
            || (queue.rows.capacity() > 256 && queue.rows.len() * 4 < queue.rows.capacity())
        {
            queue.rows.shrink_to_fit();
            queue.paths.shrink_to_fit();
            queue.mutations.shrink_to_fit();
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
                rows.extend(self.rows.values().map(Edit::record));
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
                    .filter(|r| {
                        !skip.contains(&r.pending.entry_id)
                            && event.as_ref().is_none_or(|e| r.pending.hash == e.hash)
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
                    pending.select_nth_unstable_by(n, |a, b| {
                        a.pending
                            .created_at
                            .total_cmp(&b.pending.created_at)
                            .then_with(|| a.pending.entry_id.cmp(&b.pending.entry_id))
                    });
                    pending.truncate(n);
                }
                rows.extend(pending.into_iter().map(Edit::record));
                rows.sort_unstable_by(order);
                if let Some(n) = limit {
                    rows.truncate(*n as usize);
                }
                return;
            }
            Lookup::Blocked(_) | Lookup::Installing { .. } => return,
        };
        if let Some(edit) = one.and_then(|key| self.rows.get(key)) {
            *rows = vec![edit.record()];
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
}

impl Stage<'_> {
    pub(super) fn load(&self, lookups: &[Lookup], groups: &mut [Vec<Record>]) -> bool {
        if self.queue.rows.is_empty() {
            return true;
        }
        for (lookup, rows) in lookups.iter().zip(groups) {
            // Don't overwrite a durable revision changed by another writer.
            if let Lookup::Id(id) = lookup
                && let Some(edit) = self.queue.rows.get(id)
                && rows.first() != edit.saved.as_deref()
            {
                return false;
            }
            self.queue.overlay(lookup, rows);
        }
        true
    }

    /// Route the final change per entry before computing durable path claims.
    /// A mixed transaction publishes its queued edits only after disk succeeds.
    pub(super) fn prepare(&mut self, op: &Op, draft: &mut Draft) -> bool {
        let mut retry = false;
        let reconcile = matches!(op, Op::Reconcile(_));
        let replacements: HashSet<_> = match op {
            Op::Reconcile(updates) => updates
                .iter()
                .filter(|u| u.replaces_move)
                .map(|u| &u.entry_id)
                .collect(),
            _ => HashSet::new(),
        };
        draft.after.retain(|id, change| {
            let before = draft.before.get_mut(id).unwrap();
            if before == change {
                return false;
            }
            let edit = self.queue.rows.get(id);
            let submitted = before
                .as_ref()
                .is_some_and(|r| r.phase() == UploadPhase::UploadCommit);
            let save = reconcile
                && before.as_ref().is_none_or(|r| {
                    !r.is_dirty() || (!r.has_v3() && !r.phase().queued() && self.queue.ordinary(r))
                });
            let baseline = edit.map_or(before.as_ref(), |e| e.saved.as_deref());
            let candidate = change.as_ref().filter(|row| {
                (save || submitted || edit.is_some())
                    && !replacements.contains(id)
                    && row.phase().queued()
                    && self.queue.ordinary(row)
            });
            let staged = candidate.and_then(|row| {
                let advanced = row.base_revision > baseline.map_or(0, |r| r.base_revision);
                let submitted_v2 = !advanced
                    && baseline
                        .is_some_and(|r| !r.has_v3() && r.has_pending() && !r.phase().queued());
                let charge = self.queue.budget.reserve(row, baseline, submitted_v2);
                // A lost reply requires the exact dispatched request on disk.
                // Invalidate the entire batch so the host retries the save.
                if charge.is_none() && submitted_v2 {
                    retry = true;
                }
                Some((row, advanced, charge?))
            });
            // Otherwise overflow leaves the complete queued row in the write.
            // Only retire the old overlay once that transaction succeeds.
            if let Some((row, advanced, charge)) = staged {
                let mut next = Edit {
                    _charge: charge,
                    saved: None,
                    converted: None,
                    local: row.local().unwrap(),
                    pending: row.pending().unwrap().into(),
                };
                if !submitted && !advanced {
                    // Repeated saves share the accepted row or in-flight v2 request.
                    next.converted = if reconcile {
                        edit.and_then(|e| e.converted.clone())
                    } else {
                        row.remote()
                            .filter(|head| baseline.and_then(Record::remote).as_ref() != Some(head))
                            .map(Rc::new)
                    };
                    next.saved = match edit {
                        Some(e) => e.saved.clone(),
                        None => before.take().map(Rc::new),
                    };
                    self.changes.0.push((id.clone(), Some(next)));
                    return false;
                }
                // Only the accepted base is durable when a newer save remains queued.
                *change = change.take().and_then(accepted_base);
                next.saved = change.clone().map(Rc::new);
                self.changes.0.push((id.clone(), Some(next)));
            } else if edit.is_some() {
                self.changes.0.push((id.clone(), None));
            }
            if let Some(edit) = edit {
                *before = edit.saved.as_deref().cloned();
            }
            true
        });
        !retry
    }
}

fn accepted_base(mut row: Record) -> Option<Record> {
    let head = row.remote()?;
    row.clear_pending();
    row.set_local(&head.into());
    Some(row.normalized())
}

impl Plan {
    pub fn local_edits(&self) -> bool {
        matches!(self.0.as_ref(), Op::Reconcile(updates) if !updates.is_empty() && updates.iter().all(super::Reconcile::local_edit))
    }
}
