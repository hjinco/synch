//! Choose the next probe after an interruption. Never treat a missing
//! source as evidence of a successful move without verifying the destination.
use crate::incoming::Plan;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Source {
    Untracked,
    Missing,
    Present { at_destination: bool },
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Probe {
    Defer,
    VerifySource { publication: bool },
    Retarget,
    VerifyTarget,
    Replay,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Verified {
    Defer,
    Complete,
    CheckMergeMove,
    Replay,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Install {
    pub source: Source,
    pub destination_exists: bool,
    pub moved_conflict: bool,
}

impl Install {
    pub fn probe<M>(self, plan: &Plan<M>) -> Probe {
        match self.source {
            Source::Present {
                at_destination: false,
            } if self.destination_exists => Probe::Defer,
            Source::Present { .. } => Probe::VerifySource {
                publication: self.destination_exists || self.moved_conflict,
            },
            Source::Untracked if self.destination_exists => Probe::VerifyTarget,
            Source::Untracked => Probe::Retarget,
            Source::Missing if matches!(plan, Plan::Finish(_)) => Probe::Defer,
            Source::Missing
                if self.destination_exists
                    && matches!(plan, Plan::ReplaceMoved | Plan::Conflict { .. }) =>
            {
                Probe::VerifyTarget
            }
            Source::Missing => Probe::Replay,
        }
    }

    pub fn verified<M>(self, plan: &Plan<M>, matches_target: bool) -> Verified {
        if self.probe(plan) != Probe::VerifyTarget {
            return Verified::Defer;
        }
        match (self.source, matches_target) {
            (Source::Untracked, true) => Verified::Complete,
            (Source::Missing, true) if matches!(plan, Plan::ReplaceMoved) => Verified::Complete,
            (Source::Missing, true) => Verified::Replay,
            (Source::Missing, false) => Verified::CheckMergeMove,
            _ => Verified::Defer,
        }
    }
}

/// No rollback is authorized by an unverified prefix or a subsequent edit.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Original {
    Installed,
    Retarget,
    Restore,
    Defer,
}

impl Original {
    pub fn inspect(published: bool, unchanged: bool, live_base: bool, displaced: bool) -> Self {
        match (published, unchanged && live_base, displaced) {
            (true, _, _) => Self::Installed,
            (_, false, _) => Self::Defer,
            (_, _, true) => Self::Retarget,
            _ => Self::Restore,
        }
    }
}

/// A V2 write intent retains both the original bytes and a private stage.
/// Inspecting the live file can disprove the intended replacement.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Repair {
    IndependentEdit,
    CompareText,
    Create,
    Remove,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum RepairAction {
    Preserve,
    Replace { backup: bool },
    Publish { displace: bool, create: bool },
}

impl crate::journal::Write {
    pub fn repair(&self, exists: bool, evidence: Repair) -> RepairAction {
        if *self == Self::None {
            return RepairAction::Preserve;
        }
        match evidence {
            Repair::IndependentEdit => RepairAction::Preserve,
            Repair::CompareText => RepairAction::Replace {
                backup: *self != Self::ReplaceRenamedSource,
            },
            Repair::Create | Repair::Remove => RepairAction::Publish {
                displace: exists,
                create: evidence == Repair::Create,
            },
        }
    }
}

/// A second cycle needs the preimage at its current name. A conflict
/// copy may already have vacated it, or the previous replacement may have
/// arrived before its CAS. Only the ordinary install recovery can publish
/// that previous revision and the matching copy.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Predecessor {
    RestoreEdit,
    RecoverPublished,
    VerifyInGroup,
    Defer,
}

impl Predecessor {
    pub fn inspect(present: bool, published: bool, conflict: bool) -> Self {
        match (present, published, conflict) {
            (false, false, true) => Self::RestoreEdit,
            (true, true, _) => Self::RecoverPublished,
            (true, false, _) => Self::VerifyInGroup,
            _ => Self::Defer,
        }
    }
}
