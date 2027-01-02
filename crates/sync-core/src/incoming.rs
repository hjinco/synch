//! Plan an authenticated successor before staging bytes or acquiring path locks.
//! The store retains the exact snapshot. A plan is never permission to write.
use crate::Resolution;
pub mod admission;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Finish {
    Done,
    Install,
    Defer,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Plan<M> {
    Finish(Finish),
    AdvanceDeletion,
    Acknowledge {
        same: bool,
    },
    Move,
    CarryEdit,
    KeepName,
    ReplaceMoved,
    /// Preserve the local edit if the optional merge cannot be performed.
    Conflict {
        merge: Option<M>,
    },
}

impl<M> Plan<M> {
    pub fn draft(same: bool) -> Self {
        if same {
            Self::Acknowledge { same }
        } else {
            Self::Conflict { merge: None }
        }
    }

    pub fn acknowledgement(&self) -> Option<bool> {
        match self {
            Self::Acknowledge { same } => Some(*same),
            _ => None,
        }
    }

    pub fn keeps_local_name(&self, base: &str, source: &str, target: &str) -> bool {
        matches!(self, Self::KeepName | Self::ReplaceMoved | Self::CarryEdit)
            && base == target
            && source != base
    }

    pub fn replaces_content(&self, deleted: bool) -> bool {
        !deleted
            && matches!(
                self,
                Self::Conflict { .. } | Self::ReplaceMoved | Self::Acknowledge { same: false }
            )
    }
}

/// The stored remote descriptor relative to the base and the incoming head.
/// Only an exact match, including the recorded timestamp, proves replay.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Journal {
    Missing,
    Base,
    ReleasedBase,
    Replay,
    Other,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Head {
    Versioned,
    Whole,
    Deletion,
    /// A legacy tombstone with a matching marker.
    MarkedLegacy,
    /// A legacy tombstone without a matching marker.
    Legacy,
    RecordedDeletion,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Edit {
    pub matches_source: bool,
    pub possible_echo: bool,
    pub queued: bool,
    pub displacing: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Source {
    pub deleted: bool,
    pub has_digest: bool,
    pub same_content_as_base: bool,
    pub same_path_as_base: bool,
    pub legacy_identity_matches: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Snapshot {
    pub has_base: bool,
    pub base_deleted: bool,
    pub base_named: bool,
    pub legacy_base: bool,
    pub journal: Journal,
    pub source: Option<Source>,
    pub edit: Option<Edit>,
    pub head: Head,
    pub direct_successor: bool,
    pub renamed: bool,
    pub rotated_payload: bool,
    pub config_delete: bool,
    pub editable: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Next<M> {
    Planned(Plan<M>),
    Compare(Comparison),
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Comparison {
    deleted: bool,
    clean: bool,
    config_delete: bool,
    renamed: bool,
    moved: bool,
}

impl Snapshot {
    /// Only inspect a newer revision. Retained V2 roots may lack plaintext
    /// digests, so resolve journal and vacancy cases before parsing any hashes.
    pub fn inspect<M>(&self) -> Next<M> {
        use Next::Planned;
        let defer = Planned(Plan::Finish(Finish::Defer));
        let install = Planned(Plan::Finish(Finish::Install));
        let clean = self.edit.is_none();
        let live = matches!(self.head, Head::Whole | Head::Versioned);
        match self.journal {
            Journal::Replay => {
                if self.rotated_payload {
                    return install;
                }
                if matches!(self.head, Head::Versioned) && clean && self.source.is_none() {
                    return install;
                }
                // A first-pull collision or a lost create reply can journal
                // a conflict before moving the draft. A peer may already
                // have moved or deleted the accepted file.
                if matches!(
                    self.head,
                    Head::Versioned | Head::Deletion | Head::RecordedDeletion
                ) && !self.has_base
                    && self.source.is_some_and(|s| !s.deleted && s.has_digest)
                    && self
                        .edit
                        .is_some_and(|e| e.queued && e.matches_source && !e.displacing)
                {
                    return Planned(Plan::Conflict { merge: None });
                }
            }
            Journal::Other => return defer,
            Journal::ReleasedBase
                if !(self.legacy_base && clean && matches!(self.head, Head::MarkedLegacy)) =>
            {
                return defer;
            }
            _ => {}
        }
        if self.base_deleted && self.has_base && clean && self.source.is_none_or(|s| s.deleted) {
            return if live {
                install
            } else {
                Planned(Plan::AdvanceDeletion)
            };
        }
        // Possible echoes go through full envelope verification at install.
        if live && !self.renamed && self.edit.is_none_or(|p| p.possible_echo) {
            return install;
        }
        // V3 seals the installed name on a direct deletion. A V2 deletion
        // may already use the spelling of an unsent rename.
        if self.base_deleted
            || self.journal == Journal::Missing
            || self.head == Head::Deletion && self.renamed && self.direct_successor
        {
            return defer;
        }
        let Some(source) = self.source else {
            return defer;
        };
        if !source.deleted && !source.has_digest {
            return defer;
        }
        if self.legacy_base
            && (!self.has_base || !self.base_named || !clean || !source.legacy_identity_matches)
        {
            return defer;
        }
        if let Some(edit) = self.edit {
            if !edit.matches_source {
                return defer;
            }
        } else if self.config_delete && source.deleted && self.editable {
            return Planned(Plan::Acknowledge { same: false });
        } else if source.deleted || !source.same_path_as_base || !source.same_content_as_base {
            return defer;
        }
        Next::Compare(Comparison {
            deleted: source.deleted,
            clean,
            config_delete: self.config_delete,
            renamed: self.renamed,
            moved: self.renamed || !source.same_path_as_base,
        })
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct InconsistentLength;

impl Comparison {
    /// A rename must retain both the authenticated digest and known length.
    /// A still-journaled edit at the same name must pass the conflict checks
    /// even if the cached digest appears to have reverted.
    pub fn resolve<M>(
        self,
        resolution: Resolution,
        same_digest: bool,
        previous_length: Option<u64>,
        incoming_length: Option<u64>,
        merge: Option<M>,
    ) -> Result<Plan<M>, InconsistentLength> {
        Ok(match resolution {
            Resolution::Align => Plan::Acknowledge {
                same: !self.deleted,
            },
            Resolution::Download if self.deleted => Plan::Acknowledge { same: false },
            Resolution::Remove if self.config_delete || self.clean => Plan::Move,
            Resolution::Conflict if self.config_delete => Plan::Move,
            Resolution::Download if self.moved => Plan::ReplaceMoved,
            Resolution::Publish | Resolution::Move(_) if self.moved && same_digest => {
                if previous_length.is_some_and(|size| Some(size) != incoming_length) {
                    return Err(InconsistentLength);
                }
                if self.renamed {
                    Plan::Move
                } else {
                    Plan::KeepName
                }
            }
            Resolution::Publish | Resolution::Move(_) if self.moved => Plan::CarryEdit,
            Resolution::Recreate(_) => Plan::Finish(Finish::Defer),
            Resolution::Conflict | Resolution::Remove => Plan::Conflict { merge: None },
            Resolution::Merge
            | Resolution::Publish
            | Resolution::Move(_)
            | Resolution::Download => Plan::Conflict { merge },
        })
    }
}
