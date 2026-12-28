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
pub struct Snapshot<R, M> {
    pub below_head: bool,
    pub install: Option<R>,
    pub merge: Option<M>,
    pub editable_delete: bool,
    pub blocked: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Recover<R, M> {
    Defer,
    Merge(M),
    Install(R),
    CheckReplacement,
    Apply,
}

#[derive(Default)]
pub struct Recovery {
    pub checked_merge: bool,
    pub checked_replacement: bool,
}

/// Only an intervening remote revision can still need installation.
pub fn pending_install(base: u64, revision: u64, head: u64) -> bool {
    base < revision && revision < head
}

impl Recovery {
    /// A matching original after a merge crash may deliberately retain its
    /// journal. Inspect it once before resolving any intervening install.
    pub fn next<R, M>(&mut self, saved: Snapshot<R, M>) -> Recover<R, M> {
        if saved.blocked {
            return Recover::Defer;
        }
        if !self.checked_merge
            && let Some(output) = saved.merge
        {
            self.checked_merge = true;
            return Recover::Merge(output);
        }
        if saved.below_head
            && let Some(old) = saved.install
        {
            return Recover::Install(old);
        }
        if !self.checked_replacement && saved.editable_delete && saved.below_head {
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
