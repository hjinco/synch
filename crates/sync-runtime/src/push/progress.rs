//! Push progress: mutations opened in one run and mutations it finished.

use std::{cell::RefCell, collections::HashSet};

use crate::pull::Progress as Snapshot;

#[derive(Default)]
pub struct Progress {
    registered: RefCell<HashSet<String>>,
    completed: RefCell<HashSet<String>>,
    sealed: std::cell::Cell<bool>,
}

impl Progress {
    /// Retries register the same mutation once.
    pub fn register(&self, id: String) -> Result<(), &'static str> {
        if self.sealed.get() {
            return Err("Sync work is already sealed.");
        }
        self.registered.borrow_mut().insert(id);
        Ok(())
    }

    /// Only accepted and resolved mutations complete. Blocked or requeued
    /// ones stay counted in the total.
    pub fn complete(&self, id: String) -> Result<(), &'static str> {
        if !self.registered.borrow().contains(&id) {
            return Err("Unregistered sync work.");
        }
        self.completed.borrow_mut().insert(id);
        Ok(())
    }

    /// The total is known once the run finishes.
    pub fn seal(&self) {
        self.sealed.set(true);
    }

    pub fn snapshot(&self) -> Snapshot {
        Snapshot {
            total_known: self.sealed.get(),
            completed_entries: self.completed.borrow().len(),
            total_entries: self.registered.borrow().len(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn counts(p: &Progress) -> (bool, usize, usize) {
        let s = p.snapshot();
        (s.total_known, s.completed_entries, s.total_entries)
    }

    #[test]
    fn counts_each_mutation_once_across_retries_and_seals_the_total() {
        let p = Progress::default();
        p.register("a".into()).unwrap();
        p.register("b".into()).unwrap();
        p.complete("a".into()).unwrap();
        p.complete("a".into()).unwrap();
        assert_eq!(counts(&p), (false, 1, 2));
        p.register("a".into()).unwrap();
        p.register("c".into()).unwrap();
        p.seal();
        assert_eq!(counts(&p), (true, 1, 3));
        assert!(p.register("d".into()).is_err());
        assert!(p.complete("d".into()).is_err());
        p.complete("b".into()).unwrap();
        assert_eq!(counts(&p), (true, 2, 3));
    }
}
