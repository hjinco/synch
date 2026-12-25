//! Journaled and fresh cycles share the exact capture order. The adapter
//! binds each index to a locked entry, revision and original digest.
use crate::{
    namespace::rotation::{self, Position},
    planner::Planner,
};
use alloc::{string::String, vec::Vec};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Step {
    Capture,
    Move { from: usize, to: usize },
    Restore { captured: usize, to: usize },
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Finish {
    /// Only the original bytes moved. Keep the remote head ahead of the base.
    AwaitPayload,
    /// Reseal the draft at the new name on the original base. The two
    /// independently changed payloads still need three-way resolution.
    ReconcileEdit,
    CarryEdit,
    Installed,
}

impl Finish {
    pub fn verified(same_content: bool, draft: bool, local_edit: bool) -> Self {
        if !same_content {
            if draft {
                Self::ReconcileEdit
            } else {
                Self::AwaitPayload
            }
        } else if local_edit {
            Self::CarryEdit
        } else {
            Self::Installed
        }
    }
}

impl Planner {
    /// Issue no disk commands if any observed path cannot be explained
    /// by a single interrupted prefix of this journal.
    pub fn exchange(
        original: &[&str],
        disk: &[Option<String>],
        journaled: bool,
    ) -> Option<Vec<Step>> {
        let (gap, staged) = match rotation::position(original, disk, journaled)? {
            Position::Installed => return Some(Vec::new()),
            Position::Original => (0, false),
            Position::Vacant { gap, staged } => (gap, staged),
        };
        let mut steps = Vec::with_capacity(original.len() - gap + 1);
        if gap == 0 {
            // A missing first file must have a protected capture with
            // the original revision before any remaining file can move.
            steps.push(Step::Capture);
        }
        for to in gap..original.len() {
            let from = (to + 1) % original.len();
            steps.push(if from == 0 || (to == gap && staged) {
                Step::Restore { captured: from, to }
            } else {
                Step::Move { from, to }
            });
        }
        Some(steps)
    }
}

/// A later rotation can start before the preceding payload is installed.
/// Use the name that was actually installed by the first exchange as the
/// next source. The old base still describes the ancestor of both edits.
pub fn successor_source<'a>(
    base: Option<&str>,
    local: Option<&'a str>,
    previous: Option<&str>,
    target: &str,
    newer: bool,
) -> Option<&'a str> {
    local.filter(|&name| {
        newer && base.is_some_and(|base| base != name) && name != target && previous == Some(name)
    })
}
