//! Push work is read in bounded pages. The owner retains the store rows,
//! byte reservations and immutable snapshots until all workers have joined.
pub mod run;
use super::{pages::*, window::Slot};
use crate::planner::paths::Window;
use alloc::{collections::BTreeMap, string::String, vec::Vec};

#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct Saves(Vec<String>);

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

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Admission {
    Quota,
    Yield,
    Promote,
    Continue,
}

/// A page may split into several windows at path dependencies. Save
/// promotions share one budget across all of them.
pub struct Page {
    regular: bool,
    metadata: bool,
    urgent: usize,
}

impl Page {
    pub fn new(regular: bool, metadata: bool) -> Self {
        Self {
            regular,
            metadata,
            urgent: 0,
        }
    }

    pub fn extend(&self, rows: usize, limit: usize) -> bool {
        self.regular && self.metadata && rows != 0 && rows < limit && rows.is_multiple_of(PAGE)
    }

    pub fn width(&self, group: usize, rows: usize) -> usize {
        if self.metadata {
            group.max(rows)
        } else {
            group
        }
    }

    pub fn watch_saves(&self, parallel: bool, claims: &Claims) -> bool {
        self.regular && parallel && !claims.names.is_empty()
    }

    pub fn admission(&self, quota: bool, interrupted: bool, saves: bool) -> Admission {
        if quota {
            Admission::Quota
        } else if interrupted {
            Admission::Yield
        } else if saves && self.urgent < PAGE {
            Admission::Promote
        } else {
            Admission::Continue
        }
    }

    pub fn promoted(&mut self, count: usize) {
        self.urgent = self.urgent.saturating_add(count);
    }

    pub fn refills(
        &self,
        mut jobs: impl ExactSizeIterator<Item = Kind>,
        limit: usize,
        last: bool,
        wide: bool,
    ) -> Refills {
        let rows = jobs.len();
        if !self.regular || !self.metadata || rows != limit || !last {
            return Refills::default();
        }
        // Only homogeneous, independent windows can retain their claims
        // while admitting another page. Inspect candidates lazily.
        let Some(kind) = jobs.next() else {
            return Refills::default();
        };
        if kind == Kind::Mixed || !jobs.all(|k| k == kind) {
            return Refills::default();
        }
        let pages = match kind {
            // Payload slots are released before receipts. Bound live
            // journals independently of the worker count.
            Kind::Metadata if wide => LARGE_LIST.saturating_sub(rows) / PAGE,
            Kind::Direct => (if wide { 23 } else { MAX_REFILLS }) * (rows / PAGE),
            _ => 0,
        };
        Refills {
            pages,
            bulk_metadata: pages > 0 && kind == Kind::Metadata,
        }
    }
}

pub fn recheck(published: usize, flush: bool, saves: bool) -> bool {
    published != 0 && (flush || published >= PAGE || saves)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Kind {
    Metadata,
    Direct,
    Mixed,
}

#[derive(Default)]
pub struct Refills {
    pages: usize,
    pub bulk_metadata: bool,
}

impl Refills {
    pub fn request(&mut self, page: &Page, slot: Slot, interactive: bool, waiting: usize) -> bool {
        if slot == Slot::Regular
            && !interactive
            && waiting < PAGE
            && self.pages > 0
            && page.urgent < PAGE
        {
            self.pages -= 1;
            true
        } else {
            false
        }
    }

    pub fn stop(&mut self) {
        self.pages = 0;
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
