//! Associate a deferred move with the upload that still owns its source.
//! Explicit rename events identify both names. A scanner after restart
//! can only infer a unique match by content.
use super::{Coordinator, Key, State, Watch};

pub(super) struct DeferredMove {
    // Only an explicit rename notification identifies both paths.
    from: Option<(String, String)>,
    path: String,
    hash: String,
    pub(super) waiting: bool,
}

pub(crate) struct MoveTarget {
    pub(crate) path: String,
    pub(crate) hash: String,
    pub(crate) observed: bool,
}

impl State {
    pub(super) fn released_move(&mut self, entry: &str) {
        if let Some(m) = self.deferred_moves.get_mut(entry)
            && std::mem::take(&mut m.waiting)
        {
            // Recheck even when the old name reappeared and the
            // receipt verified its bytes. A scan that still sees
            // the journal will wait for the next release.
            let (path, hash) = (m.path.clone(), m.hash.clone());
            self.rescan_path(path, hash);
        }
    }
}

impl Coordinator {
    pub(crate) fn rescan_move(&self, entry: &str, from: &str, path: &str, hash: &str) {
        let mut state = self.0.borrow_mut();
        let waiting = state.deferred_moves.get(entry).is_some_and(|m| m.waiting);
        state.deferred_moves.insert(
            entry.to_owned(),
            DeferredMove {
                from: Some((from.to_owned(), hash.to_owned())),
                path: path.to_owned(),
                hash: hash.to_owned(),
                waiting,
            },
        );
        state.rescan_path(path.to_owned(), hash.to_owned());
    }

    // The first destination may still have no local row when the user
    // moves it a second time. Only extend a unique, unchanged observation.
    pub(crate) fn follow_move(&self, from: &str, path: &str, hash: &str) {
        let mut state = self.0.borrow_mut();
        let mut found = state
            .deferred_moves
            .values_mut()
            .filter(|m| m.path == from && m.hash == hash);
        if let Some(m) = found.next()
            && found.next().is_none()
        {
            m.path = path.to_owned();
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
        !state.deferred_moves.is_empty()
            && state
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
    pub(crate) fn has_moves(&self) -> bool {
        !self.coordinator.0.borrow().deferred_moves.is_empty()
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
        })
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
