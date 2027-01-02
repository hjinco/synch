//! Restore watcher evidence before the first scan or notification. Keep
//! it through a lost receipt, including the interval between storing that
//! receipt and reconciling the working copy.
use super::{Coordinator, DeferredMove, Watch};
use std::collections::BTreeMap;
use sync_content::v3::Id;
use sync_vault_store::{MoveDestination, ObservedMove};

#[derive(Default)]
pub(in crate::execution::coordinator) struct Journal {
    vault: Option<Id>,
    pub(super) saved: BTreeMap<String, ObservedMove>,
}

impl Coordinator {
    pub(crate) fn move_vault(&self) -> Option<Id> {
        self.0.scans.borrow().journal.vault
    }

    pub(crate) fn restore_moves(&self, vault: Id, observations: Vec<ObservedMove>) {
        let mut state = self.0.scans.borrow_mut();
        // Two unrelated paths can be admitted while the store read waits.
        if state.journal.vault.is_some() {
            return;
        }
        state.journal.vault = Some(vault);
        for observation in observations {
            let entry = observation.entry.clone();
            if let Some(target) = &observation.target {
                state.deferred_moves.insert(
                    entry.clone(),
                    DeferredMove {
                        from: Some((observation.source.clone(), observation.hash.clone())),
                        path: target.path.clone(),
                        hash: target.hash.clone(),
                        occupant: target.occupant.clone(),
                        waiting: false,
                    },
                );
                state
                    .rescan
                    .record(target.path.clone(), target.hash.clone());
            } else {
                state.rescan.request();
            }
            state.journal.saved.insert(entry, observation);
        }
    }

    pub(crate) fn observed_at(&self, path: &str) -> Option<ObservedMove> {
        let state = self.0.scans.borrow();
        state.journal.vault?;
        let mut matching = state
            .deferred_moves
            .iter()
            .filter(|(_, m)| m.path == path && m.from.is_some());
        let (id, m) = matching.next()?;
        if matching.next().is_some() {
            return None;
        }
        let (source, hash) = m.from.as_ref()?;
        Some(ObservedMove {
            entry: id.clone(),
            source: source.clone(),
            hash: hash.clone(),
            target: Some(MoveDestination {
                path: m.path.clone(),
                hash: m.hash.clone(),
                occupant: m.occupant.clone(),
            }),
        })
    }

    pub(crate) fn saved_move(&self, entry: &str) -> Option<ObservedMove> {
        self.0.scans.borrow().journal.saved.get(entry).cloned()
    }

    pub(crate) fn set_saved_move(&self, id: String, after: Option<ObservedMove>) {
        let mut state = self.0.scans.borrow_mut();
        if let Some(observation) = after {
            state.journal.saved.insert(id, observation);
        } else {
            state.journal.saved.remove(&id);
        }
    }
}

impl Watch {
    pub(crate) fn coordinator(&self) -> &Coordinator {
        &self.coordinator
    }

    pub(crate) fn deleted_move(&self, entry: &str, path: &str, hash: &str) -> bool {
        self.coordinator
            .0
            .scans
            .borrow()
            .journal
            .saved
            .get(entry)
            .is_some_and(|m| m.target.is_none() && m.source == path && m.hash == hash)
    }

    pub(crate) fn moves_to_prune(&self, updated: &[String]) -> Option<(Id, Vec<String>)> {
        let state = self.coordinator.0.scans.borrow();
        let vault = state.journal.vault?;
        if state.journal.saved.is_empty() {
            return None;
        }
        let mut entries = updated
            .iter()
            .filter(|id| state.journal.saved.contains_key(*id))
            .cloned()
            .collect::<Vec<_>>();
        entries.sort_unstable();
        (!entries.is_empty()).then_some((vault, entries))
    }

    pub(crate) fn forget_moves(&self, entries: Vec<String>) {
        let mut state = self.coordinator.0.scans.borrow_mut();
        for entry in entries {
            state.journal.saved.remove(&entry);
        }
    }
}
