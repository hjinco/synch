//! Associate a deferred move with the upload that still owns its source.
//! Explicit notifications survive restart. A scan without a notification
//! can only infer a unique match by content.
pub(super) mod journal;
use super::{Coordinator, Key, State, Watch};
use std::collections::{HashMap, HashSet};

pub(super) struct DeferredMove {
    // Only an explicit rename notification identifies both paths.
    from: Option<(String, String)>,
    path: String,
    hash: String,
    occupant: Option<String>,
    pub(super) waiting: bool,
}

impl DeferredMove {
    fn replaces(&self, entry: &str, path: &str) -> bool {
        self.occupant.as_deref() == Some(entry) && self.path == path
    }
}

struct OccupantPlan {
    sources: Vec<String>,
    rescan: bool,
}

// Several moves can claim the same destination. Until the occupant's
// receipt settles, none of their missing sources proves a deletion.
fn plan_occupant(
    moves: &HashMap<String, DeferredMove>,
    changed: &HashSet<Key>,
    entry: &str,
    path: &str,
) -> OccupantPlan {
    let mut sources: Vec<_> = moves
        .iter()
        .filter(|(_, m)| m.replaces(entry, path))
        .map(|(source, _)| source.clone())
        .collect();
    sources.sort_unstable();
    // The occupant may already have released its lock during this scan.
    let rescan = !sources.is_empty() && changed.contains(&Key::Entry(entry.to_owned()));
    OccupantPlan { sources, rescan }
}

pub(crate) struct MoveTarget {
    pub(crate) path: String,
    pub(crate) hash: String,
    pub(crate) observed: bool,
    pub(crate) occupant: Option<String>,
}

impl State {
    pub(super) fn released_move(&mut self, entry: &str) {
        if self.deferred_moves.is_empty() {
            return;
        }
        for (source, m) in &mut self.deferred_moves {
            if m.occupant.as_ref().unwrap_or(source) == entry && std::mem::take(&mut m.waiting) {
                // A scan that still sees the journal will wait for the next release.
                self.unclaimed
                    .entry(m.path.clone())
                    .or_default()
                    .insert(m.hash.clone());
                self.rescan = Some(std::rc::Rc::new(()));
            }
        }
    }
}

impl Coordinator {
    pub(crate) fn rescan_move(
        &self,
        entry: &str,
        from: &str,
        path: &str,
        hash: &str,
        occupant: Option<&str>,
    ) {
        let mut state = self.0.borrow_mut();
        let waiting = state.deferred_moves.get(entry).is_some_and(|m| m.waiting);
        state.deferred_moves.insert(
            entry.to_owned(),
            DeferredMove {
                from: Some((from.to_owned(), hash.to_owned())),
                occupant: occupant.map(str::to_owned),
                path: path.to_owned(),
                hash: hash.to_owned(),
                waiting,
            },
        );
        state.rescan_path(path.to_owned(), hash.to_owned());
    }

    // A move through an unclaimed name can arrive while only the
    // next destination has an index entry. A return to the original
    // upload must still go through the undo path.
    pub(crate) fn moving_other(&self, from: &str, hash: &str, owner: &str) -> bool {
        let state = self.0.borrow();
        let mut found = state
            .deferred_moves
            .iter()
            .filter(|(_, m)| m.path == from && m.hash == hash);
        matches!(found.next(),Some((id,m)) if id!=owner && m.from.is_some() && found.next().is_none())
    }

    // The first destination may still have no local row when the user
    // moves it a second time. Only extend a unique, unchanged observation.
    pub(crate) fn follow_move(&self, from: &str, path: &str, hash: &str, occupant: Option<String>) {
        let mut state = self.0.borrow_mut();
        let mut found = state
            .deferred_moves
            .values_mut()
            .filter(|m| m.path == from && m.hash == hash);
        if let Some(m) = found.next()
            && found.next().is_none()
        {
            m.path = path.to_owned();
            m.occupant = occupant;
        }
    }

    // A save after an explicit rename changes the target's digest, not
    // the digest of the upload still awaiting its receipt.
    pub(crate) fn save_moved(&self, path: &str, hash: &str) -> bool {
        let mut state = self.0.borrow_mut();
        let mut found = state
            .deferred_moves
            .values_mut()
            .filter(|m| m.path == path && m.from.is_some());
        if let Some(m) = found.next()
            && found.next().is_none()
        {
            m.hash = hash.to_owned();
            return true;
        }
        false
    }

    pub(crate) fn is_replaced(&self, entry: &str, path: &str) -> bool {
        self.0
            .borrow()
            .deferred_moves
            .values()
            .any(|m| m.replaces(entry, path))
    }

    pub(crate) fn is_move_source(&self, entry: &str, path: &str) -> bool {
        self.0
            .borrow()
            .deferred_moves
            .get(entry)
            .and_then(|m| m.from.as_ref())
            .is_some_and(|(p, _)| p == path)
    }

    pub(crate) fn moved_from(&self, entry: &str, path: &str, hash: &str) -> bool {
        let state = self.0.borrow();
        state
            .journal
            .saved
            .get(entry)
            .is_some_and(|m| m.target.is_none() && m.source == path && m.hash == hash)
            || state
                .deferred_moves
                .get(entry)
                .and_then(|m| m.from.as_ref())
                .is_some_and(|(p, h)| p == path && h == hash)
    }

    pub(crate) fn undo_move(&self, entry: &str, from: &str, path: &str, hash: &str) {
        let mut state = self.0.borrow_mut();
        if state.deferred_moves.get(entry).is_some_and(|m| {
            m.path == from && m.hash == hash && m.from.as_ref().is_some_and(|(p, _)| p == path)
        }) {
            state.deferred_moves.remove(entry);
            state.unclaimed.remove(from);
        }
    }

    pub(crate) fn forget_destination(&self, path: &str) -> bool {
        let mut state = self.0.borrow_mut();
        let before = state.deferred_moves.len();
        state.deferred_moves.retain(|_, m| m.path != path);
        if before == state.deferred_moves.len() {
            return false;
        }
        state.unclaimed.remove(path);
        true
    }

    pub(crate) fn awaiting_scan(&self, path: &str, hash: &str) -> bool {
        let state = self.0.borrow();
        state
            .unclaimed
            .get(path)
            .is_some_and(|digests| digests.contains(hash))
            || state
                .deferred_moves
                .values()
                .any(|m| m.path == path && m.hash == hash)
    }
}

impl Watch {
    pub(crate) fn is_replaced(&self, entry: &str, path: &str) -> bool {
        self.coordinator.is_replaced(entry, path)
    }

    pub(crate) fn has_moves(&self) -> bool {
        let state = self.coordinator.0.borrow();
        !state.deferred_moves.is_empty() || !state.journal.saved.is_empty()
    }

    pub(crate) fn move_target(&self, entry: &str, from: &str, hash: &str) -> Option<MoveTarget> {
        let state = self.coordinator.0.borrow();
        if state.deferred_moves.is_empty() {
            return None;
        }
        let m = state.deferred_moves.get(entry)?;
        let matches = match &m.from {
            Some((path, original)) => path == from && original == hash,
            None => m.hash == hash,
        };
        matches.then(|| MoveTarget {
            path: m.path.clone(),
            hash: m.hash.clone(),
            observed: m.from.is_some(),
            occupant: m.occupant.clone(),
        })
    }

    pub(crate) fn wait_for_occupant(&self, entry: &str, path: &str) -> Vec<String> {
        let mut state = self.coordinator.0.borrow_mut();
        let plan = plan_occupant(&state.deferred_moves, &self.changed.borrow(), entry, path);
        for source in &plan.sources {
            state.deferred_moves.get_mut(source).unwrap().waiting = !plan.rescan;
        }
        if plan.rescan {
            state.rescan = Some(std::rc::Rc::new(()));
        }
        plan.sources
    }

    pub(crate) fn defer_move(&self, entry: &str, path: &str, hash: &str) {
        let key = Key::Entry(entry.to_owned());
        let mut state = self.coordinator.0.borrow_mut();
        // The receipt could have arrived while the scan was hashing.
        let changed = self.changed.borrow();
        let waiting = !changed.contains(&key) || state.active.contains(&key);
        let observed = state.deferred_moves.get_mut(entry).filter(|m| {
            m.from.is_some()
                && ((m.path == path && m.hash == hash)
                    || changed.contains(&Key::Path(m.path.clone())))
        });
        if let Some(m) = observed {
            m.waiting = waiting;
        } else {
            // The scan can infer a later move only after the observed
            // target disappeared. Never override a concurrent watcher.
            state.deferred_moves.insert(
                entry.to_owned(),
                DeferredMove {
                    from: None,
                    occupant: None,
                    path: path.to_owned(),
                    hash: hash.to_owned(),
                    waiting,
                },
            );
        }
        if !waiting {
            state.rescan_path(path.to_owned(), hash.to_owned());
        }
    }
}
