//! Push work is read in bounded pages. The owner retains the store rows,
//! byte reservations and immutable snapshots until all workers have joined.
pub mod run;
use super::pages::PAGE;
use crate::planner::paths::Window;
use alloc::{collections::BTreeMap, string::String, vec::Vec};

#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct Saves(pub(crate) Vec<String>);

impl Saves {
    pub fn record(&mut self, path: &str) -> bool {
        const MAX_SAVES: usize = 32;
        if self.0.iter().any(|p| p == path) {
            return false;
        }
        if self.0.len() == MAX_SAVES {
            self.0.remove(0);
        }
        self.0.push(path.into());
        true
    }

    pub fn is_empty(&self) -> bool {
        self.0.is_empty()
    }

    pub fn take(&mut self) -> Vec<String> {
        core::mem::take(&mut self.0)
    }
}

#[derive(Debug, PartialEq, Eq)]
pub enum Read {
    Priority(Vec<String>),
    Saves(Vec<String>),
    Pending,
    Yield,
}

/// Snapshot saves once. Later arrivals must not starve a paused listing.
pub struct Drain {
    priority: alloc::vec::IntoIter<String>,
    saves: Vec<String>,
    paused: bool,
}

impl Drain {
    pub fn new(priority: Vec<String>, saves: Vec<String>, paused: bool) -> Self {
        Self {
            priority: priority.into_iter(),
            saves,
            paused,
        }
    }

    pub fn read(&mut self, interrupted: bool) -> Read {
        if interrupted {
            Read::Yield
        } else if self.priority.len() > 0 {
            Read::Priority(self.priority.by_ref().take(PAGE).collect())
        } else if !self.saves.is_empty() {
            Read::Saves(core::mem::take(&mut self.saves))
        } else if self.paused {
            Read::Yield
        } else {
            Read::Pending
        }
    }

    /// An unseen listing page can own a new path. Only update an installed
    /// owner in place before the listing resumes.
    pub fn allows(&self, queued_update: bool, live_base: bool, same_path: bool) -> bool {
        !self.paused || (queued_update && live_base && same_path)
    }
}

#[derive(Debug, PartialEq, Eq)]
pub enum Promotion {
    Insert,
    Replace(usize),
    Defer,
}

/// Reservations use canonical aliases. A successor may reuse one only
/// with the exact spelling and owner observed after a successful write.
#[derive(Default)]
pub struct Claims {
    names: Window<String>,
    published: BTreeMap<String, String>,
}

impl Claims {
    pub fn has_claims(&self) -> bool {
        !self.names.is_empty()
    }

    pub fn reserve(&mut self, id: &str, source: String, target: Option<String>) -> bool {
        self.names.reserve(id.into(), source, target)
    }

    pub fn published(&mut self, id: String, path: String) {
        self.published.insert(id, path);
    }

    pub fn promote<'a>(
        &mut self,
        id: &str,
        path: &str,
        installed_edit: bool,
        skipped: bool,
        mut waiting: impl Iterator<Item = (&'a str, Option<&'a str>)>,
        alias: String,
    ) -> Promotion {
        if let Some(previous) = self.published.get(id) {
            if previous != path || !installed_edit {
                return Promotion::Defer;
            }
            self.published.remove(id);
        } else if skipped {
            // A waiting snapshot may predate the new save. Never replace
            // a running worker or a different name for the same ID.
            return waiting
                .position(|item| item == (id, Some(path)))
                .map_or(Promotion::Defer, Promotion::Replace);
        } else if !self.reserve(id, alias, None) {
            return Promotion::Defer;
        }
        Promotion::Insert
    }
}
