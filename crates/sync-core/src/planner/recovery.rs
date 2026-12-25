//! Reconstruct work from the same durable records used at admission.
//! Progress on disk is evidence, never permission to invent a new owner.
pub mod dispatch;
pub mod exchange;
pub mod install;
pub mod merge;

use super::Planner;
use crate::incoming::admission::Record;

/// The host retains the complete encrypted rows. Only V3 install intents
/// enter this loop. Legacy writer journals have their own evidence format.
pub struct Snapshot<'a, R, M> {
    pub base: u64,
    pub install: Option<(u64, &'a R)>,
    pub merge: Option<M>,
    pub editable_delete: bool,
    pub blocked: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Recover<'a, R, M> {
    Defer,
    Merge(M),
    Install(&'a R),
    CheckReplacement,
    Apply,
}

pub struct Recovery {
    head: u64,
    checked_merge: bool,
    checked_replacement: bool,
}

impl Planner {
    pub fn recover(head: u64) -> Recovery {
        Recovery {
            head,
            checked_merge: false,
            checked_replacement: false,
        }
    }
}

impl Recovery {
    /// A matching original after a merge crash may deliberately retain its
    /// journal. Inspect it once before resolving any intervening install.
    pub fn next<'a, R, M>(&mut self, saved: Snapshot<'a, R, M>) -> Recover<'a, R, M> {
        if saved.blocked {
            return Recover::Defer;
        }
        if !self.checked_merge
            && let Some(output) = saved.merge
        {
            self.checked_merge = true;
            return Recover::Merge(output);
        }
        if let Some((revision, old)) = saved.install
            && saved.base < revision
            && revision < self.head
        {
            return Recover::Install(old);
        }
        if !self.checked_replacement && saved.editable_delete && saved.base < self.head {
            self.checked_replacement = true;
            return Recover::CheckReplacement;
        }
        Recover::Apply
    }

    /// A vacancy is progress even when the target stays journaled. A rollback
    /// must land on its base, not a different, older in-flight publication.
    pub fn advanced(
        &mut self,
        old: u64,
        had_source: bool,
        current: Record,
        read_only: bool,
    ) -> bool {
        if !current.recovered(old, had_source, read_only)
            || (current.base < current.remote && current.remote < old)
        {
            return false;
        }
        if current.remote != old {
            self.checked_merge = false;
        }
        true
    }
}
