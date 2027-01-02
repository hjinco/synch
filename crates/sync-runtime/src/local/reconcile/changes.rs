//! Compute all scan writes without touching the host. Acquire the complete
//! lock set against the original scan watch before committing any of them.
use super::{BATCH, Entry, Scan, server_backed};
use crate::{
    execution::coordinator::{Resources, ScannedMove, Watch},
    local::events::Events,
};
use std::collections::{HashMap, HashSet};
use sync_vault_store::{MoveEdit, Op, PushWrite, Row, StateRow, Update};

#[derive(Default)]
pub(super) struct Changes {
    updates: Vec<Update>,
    canceled_settings: Vec<PushWrite>,
    clear_local: Vec<String>,
    canceled: Vec<(String, String)>,
    baselines: Vec<Update>,
    positions: HashMap<String, usize>,
    displaced_paths: Vec<String>,
}

impl Entry {
    fn paths(&self) -> impl Iterator<Item = &String> {
        self.local
            .iter()
            .chain(&self.remote)
            .filter_map(|row| row.path.as_ref())
    }
}

impl Changes {
    pub(super) fn push(&mut self, update: Update) {
        self.updates.push(update);
    }

    pub(super) fn cancel_config_delete(&mut self, state: &StateRow) {
        let mut next = state.clone();
        next.dirty = None;
        self.canceled_settings
            .push(PushWrite::observed(Some(state.clone()), next.into(), false));
    }

    pub(super) fn cancel_delete(&mut self, entry: &Entry) {
        if let Some(path) = entry
            .remote
            .as_ref()
            .filter(|r| !r.deleted)
            .and_then(|r| r.path.as_ref())
            .filter(|p| !p.is_empty())
        {
            self.canceled.push((entry.entry_id.clone(), path.clone()));
        }
    }

    pub(super) fn clear_pending(&mut self, entry: &Entry) {
        self.displaced_paths.extend(entry.paths().cloned());
        self.push(Update {
            entry_id: entry.entry_id.clone(),
            clear_dirty: true,
            delete_entry: !server_backed(entry.remote.as_ref()),
            ..Default::default()
        });
    }

    pub(super) fn forget_local(&mut self, entry: &Entry) {
        self.positions.remove(&entry.entry_id);
        self.clear_local.push(entry.entry_id.clone());
        self.clear_pending(entry);
    }

    /// Keep the original paths in the lock set even if selection discards
    /// the row. Later edits to this entry belong in the same transaction.
    pub(super) fn restore(&mut self, entry: &mut Entry, local: Option<Row>) {
        self.displaced_paths.extend(entry.paths().cloned());
        entry.local = local.clone();
        entry.dirty = None;
        entry.delete_path = None;
        self.positions
            .insert(entry.entry_id.clone(), self.baselines.len());
        self.baselines.push(Update {
            entry_id: entry.entry_id.clone(),
            delete_entry: local.is_none(),
            clear_dirty: local.is_some(),
            local,
            ..Default::default()
        });
    }

    pub(super) fn removes_entry(&self, id: &str) -> bool {
        self.positions
            .get(id)
            .is_some_and(|&i| self.baselines[i].delete_entry)
    }

    // A new draft at the old name must not hit the unique local path
    // index before the move vacates it. Include both in the same write,
    // even when the listing separates them by several pages.
    fn group_replacements(&mut self, entries: &[Entry]) {
        if entries.is_empty() || (self.baselines.is_empty() && self.updates.len() <= BATCH) {
            return;
        }
        let claims: HashMap<_, _> = self
            .baselines
            .iter()
            .chain(&self.updates)
            .filter_map(|u| Some((u.local.as_ref()?.live_path()?, &u.entry_id)))
            .collect();
        let mut linked = HashSet::new();
        for entry in entries {
            if let Some(local) = &entry.local
                && (entry.base_is_v3 || local.v3.is_some())
                && let Some(id) = local.live_path().and_then(|p| claims.get(p))
                && *id != &entry.entry_id
            {
                linked.insert(entry.entry_id.clone());
                linked.insert((*id).clone());
            }
        }
        if !linked.is_empty() {
            self.updates.retain_mut(|u| {
                if !linked.contains(&u.entry_id) {
                    return true;
                }
                self.baselines.push(std::mem::take(u));
                false
            });
        }
    }

    pub(super) fn plan(mut self, entries: &[Entry]) -> WritePlan {
        if !self.canceled.is_empty() {
            let queued: HashSet<_> = self
                .updates
                .iter()
                .filter(|u| u.dirty.is_some())
                .map(|u| &u.entry_id)
                .collect();
            self.canceled.retain(|(id, _)| !queued.contains(id));
        }
        // Merge before compacting baselines: positions refer to the original indices.
        if !self.positions.is_empty() {
            self.updates.retain_mut(|update| {
                if let Some(&index) = self.positions.get(&update.entry_id) {
                    merge_edit(&mut self.baselines[index], std::mem::take(update));
                    return false;
                }
                true
            });
        }
        self.baselines
            .retain(|u| self.positions.contains_key(&u.entry_id));
        self.group_replacements(entries);
        // A replacement at a pending move's old name prevents recovery from
        // mistaking it for an undo if the destination is temporarily absent.
        let moved: HashSet<_> = entries
            .iter()
            .filter_map(|e| {
                let path = e.remote.as_ref()?.live_path()?;
                (e.local.as_ref()?.live_path() != Some(path)).then_some(path)
            })
            .collect();
        for update in self.baselines.iter_mut().chain(&mut self.updates) {
            update.replaces_move = update
                .local
                .as_ref()
                .and_then(Row::live_path)
                .is_some_and(|path| moved.contains(path));
        }
        let updates = self.baselines.iter().chain(&self.updates);
        let candidate = possible_move(updates.clone(), entries);
        let mut ids: HashSet<_> = updates.clone().map(|u| u.entry_id.clone()).collect();
        let mut paths = self.displaced_paths;
        for write in &self.canceled_settings {
            ids.insert(write.next.entry_id.clone());
            paths.extend(write.next.base.path.iter().cloned());
        }
        if !ids.is_empty() {
            for entry in entries.iter().filter(|e| ids.contains(&e.entry_id)) {
                paths.extend(entry.paths().cloned());
            }
            paths.extend(updates.filter_map(|u| u.local.as_ref()?.path.clone()));
        }
        // Move rows into the write plan only after collecting the full lock set.
        // Displaced owners must stay together even across a batch boundary.
        let mut batches = Vec::with_capacity(self.updates.len().div_ceil(BATCH) + 1);
        if !self.baselines.is_empty() {
            batches.push(crate::execution::mutation::reconcile(self.baselines));
        }
        let mut updates = self.updates.into_iter();
        while updates.len() > 0 {
            batches.push(crate::execution::mutation::reconcile(
                updates.by_ref().take(BATCH),
            ));
        }
        if !self.canceled_settings.is_empty() {
            batches.push(Op::CommitPush(self.canceled_settings));
        }
        WritePlan {
            candidate,
            resources: Resources {
                entries: ids.into_iter().collect(),
                paths,
            },
            clear_local: self.clear_local,
            batches,
            canceled: self.canceled,
        }
    }
}

// Only an explicit rename can confirm the pairing. With multiple
// possible destinations a delayed watcher could be reading a new file
// at an intermediate name, so leave independent identities alone.
fn possible_move<'a>(
    updates: impl Iterator<Item = &'a Update> + Clone,
    entries: &[Entry],
) -> Option<ScannedMove> {
    let mut create = None;
    let mut deletion = None;
    for update in updates.clone() {
        let Some(edit) = update.dirty.as_ref().filter(|d| d.pending.v3.is_some()) else {
            continue;
        };
        match edit.pending.op {
            sync_content::Operation::Upsert if edit.pending.base_revision != 0 => continue,
            sync_content::Operation::Upsert if create.is_none() => {
                create = Some(update.local.as_ref()?)
            }
            sync_content::Operation::Delete if deletion.is_none() => {
                deletion = Some((&update.entry_id, &edit.mutation_id))
            }
            _ => return None,
        }
    }
    let (source, mutation) = deletion?;
    let draft = if let Some(row) = create {
        if entries.iter().any(|e| e.entry_id == row.entry_id) {
            return None;
        }
        row
    } else {
        refreshed_draft(updates, entries, source)?
    };
    Some(ScannedMove {
        deletion: mutation.parse().ok()?,
        draft: draft.entry_id.clone(),
        path: draft.live_path()?.to_owned(),
        hash: draft.hash.clone()?,
    })
}

// A missed move can leave a draft at the old name. Moving the published
// file back refreshes that draft instead of creating one. Only remember
// a unique stat refresh with the published bytes. The rename watcher
// must still verify both live states before retiring the draft.
fn refreshed_draft<'a>(
    updates: impl Iterator<Item = &'a Update>,
    entries: &[Entry],
    source: &str,
) -> Option<&'a Row> {
    let published = entries
        .iter()
        .find(|e| e.entry_id == source)?
        .remote
        .as_ref()?;
    let hash = published.hash.as_ref()?;
    let mut refreshed = updates
        .filter(|u| u.dirty.is_none() && !u.delete_entry)
        .filter_map(|u| u.local.as_ref())
        .filter(|row| row.hash.as_ref() == Some(hash) && row.v3.is_some());
    let row = refreshed.next()?;
    if refreshed.next().is_some() {
        return None;
    }
    let prior = entries.iter().find(|e| e.entry_id == row.entry_id)?;
    let old = prior.local.as_ref()?;
    (prior.remote.is_none()
        && old.live_hash(row.live_path()?) == Some(hash)
        && (old.local_mtime != row.local_mtime || old.local_size != row.local_size))
        .then_some(row)
}

fn merge_edit(base: &mut Update, update: Update) {
    if update.local.is_some() {
        base.local = update.local;
    }
    if update.dirty.is_some() {
        base.dirty = update.dirty;
        base.require_base_blob = update.require_base_blob;
    }
    base.clear_dirty |= update.clear_dirty;
    base.delete_entry |= update.delete_entry;
}

pub(super) struct WritePlan {
    candidate: Option<ScannedMove>,
    resources: Resources,
    clear_local: Vec<String>,
    batches: Vec<Op>,
    canceled: Vec<(String, String)>,
}

impl WritePlan {
    pub(super) async fn commit<S: Scan>(
        self,
        io: &S,
        watch: &Watch,
        before_write: impl Fn() -> Result<(), S::Error>,
    ) -> Result<Vec<(String, String)>, S::Error> {
        if self.batches.is_empty() {
            return Ok(self.canceled);
        }
        let _guard = watch
            .acquire(&self.resources)
            .await
            .ok_or_else(|| io.stale())?;
        let clears = self.clear_local.into_iter().map(Op::ClearLocal);
        for (index, op) in clears.chain(self.batches).enumerate() {
            // Each host transaction has ended. Retain the scan lock and recheck
            // the attachment before issuing another write.
            if index != 0 {
                io.yield_if_needed().await?;
            }
            before_write()?;
            crate::local::evidence::commit(io.local(), watch.coordinator().trace(), op, true)
                .await?;
        }
        if let Some((vault, entries)) = watch.moves_to_prune(&self.resources.entries) {
            before_write()?;
            io.local()
                .commit(Op::ObservedMoves {
                    vault,
                    edit: MoveEdit::Prune(entries.clone()),
                })
                .await?;
            watch.forget_moves(entries);
        }
        if let Some(candidate) = self.candidate {
            watch.remember_move(candidate);
        }
        Ok(self.canceled)
    }
}

#[cfg(test)]
mod tests;
