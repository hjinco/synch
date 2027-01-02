//! Limit how far to prepare a push and when to admit foreground updates.
//! The core checks identity and ownership before any save can replace a job.
use super::pages::*;
use sync_core::scheduler::push::Claims;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Slot {
    Regular,
    /// One extra foreground offer can reach protected capacity even when
    /// bulk work fills the window. Byte and transfer limits still apply.
    SaveOnly,
}

impl Slot {
    pub fn accepts(self, save: bool) -> bool {
        self == Self::Regular || save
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
        self.regular && parallel && claims.has_claims()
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

#[cfg(test)]
mod tests;
