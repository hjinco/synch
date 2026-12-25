//! Two identities can temporarily share a spelling while a move, deletion
//! or restore is pending. Work from the same locked lookup of both owners.
//! The exact name selects a binding. An alias can only rule out a move.

use alloc::string::String;

#[derive(Debug)]
pub struct Name<'a> {
    pub path: &'a str,
    pub alias: String,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Remote {
    #[default]
    Unknown,
    LegacyBase,
    Installed,
    Journal {
        released_source: bool,
    },
    Other,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Edit {
    #[default]
    None,
    Delete {
        verified: bool,
    },
    Upsert {
        versioned: bool,
        queued: bool,
        unsent_legacy: bool,
    },
}

/// An adapter validates keys, upload bindings and displacement proofs against
/// the other identity before projecting them. None of these can be inferred
/// just from matching file contents.
#[derive(Debug, Default)]
pub struct Owner<'a> {
    pub base: Option<Name<'a>>,
    pub local: Option<Name<'a>>,
    pub live: bool,
    pub new: bool,
    pub legacy: bool,
    pub deleted: bool,
    pub remote: Remote,
    /// A verified local file and the authenticated install journal occupy
    /// the same exact name after the old source has been released.
    pub journal_at_local: bool,
    pub edit: Edit,
    pub editable: bool,
    pub displaced_by_peer: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Overlap {
    LocalDraft,
    RecreatedSource,
    PublishedSource,
    ReplacedByMove,
    WaitingForRename,
    QueuedReplacement,
    Other,
}

impl Owner<'_> {
    fn live_path(&self) -> Option<&str> {
        self.local.as_ref().filter(|_| self.live).map(|n| n.path)
    }

    fn queued_create(&self, path: &str) -> bool {
        self.new
            && self.base.is_none()
            && self.local.as_ref().is_some_and(|n| n.path == path)
            && matches!(self.edit, Edit::Upsert { queued: true, .. })
            && self.editable
    }

    fn create(&self, path: &str) -> bool {
        self.queued_create(path)
            || self.new
                && self.base.is_none()
                && self.remote == Remote::Unknown
                && self.live_path() == Some(path)
                && matches!(
                    self.edit,
                    Edit::Upsert {
                        unsent_legacy: true,
                        ..
                    }
                )
    }

    fn shares_source(&self, next: &Self) -> bool {
        let (Some(base), Some(local)) = (&self.base, &self.local) else {
            return false;
        };
        if self.deleted || local.alias == base.alias {
            return false;
        }
        if self.legacy {
            return self.remote == Remote::LegacyBase
                && matches!(
                    self.edit,
                    Edit::Upsert {
                        unsent_legacy: true,
                        ..
                    }
                )
                && next.create(base.path);
        }
        // A third file may be moving into the old name. Require its source
        // to be distinct from both ends, so a swap stays a closed group.
        let follows =
            next.base.as_ref().is_some_and(|old| {
                self.live && old.alias != base.alias && old.alias != local.alias
            }) && next.live_path() == Some(base.path)
                && matches!(next.edit, Edit::Upsert { queued: true, .. })
                && next.remote == Remote::Installed
                && next.editable;
        (next.create(base.path) || follows)
            && matches!(self.remote, Remote::Installed | Remote::Journal { .. })
            && matches!(
                self.edit,
                Edit::Upsert {
                    versioned: true,
                    ..
                }
            )
    }

    fn source_was_published(&self, peer: &Self) -> bool {
        let Some(base) = &self.base else { return false };
        !self.legacy
            && !self.deleted
            && self.live
            && self.local.as_ref().is_some_and(|n| n.alias != base.alias)
            && self.remote
                == Remote::Journal {
                    released_source: true,
                }
            && peer.live_path() == Some(base.path)
            && ((peer.remote == Remote::Installed
                && peer.base.as_ref().is_some_and(|n| n.path == base.path))
                // The current journal can already target a *later* name.
                // Only the peer must still occupy this exact former source.
                || (peer.journal_at_local
                    && peer.remote
                        == Remote::Journal {
                            released_source: true,
                        }))
    }

    fn replaces_delete(&self, deletion: &Self) -> bool {
        matches!(deletion.edit, Edit::Delete { .. })
            && deletion.editable
            && deletion
                .base
                .as_ref()
                .is_some_and(|base| self.queued_create(base.path))
    }

    fn moves_onto_delete(&self, deletion: &Self) -> bool {
        let Some(path) = self.live_path() else {
            return false;
        };
        self.base.as_ref().is_some_and(|n| n.path != path)
            && self.remote == Remote::Installed
            && matches!(self.edit, Edit::Upsert { .. })
            && (self.editable || self.displaced_by_peer)
            && deletion.base.as_ref().is_some_and(|n| n.path == path)
            && deletion.edit == Edit::Delete { verified: true }
    }

    /// Save priority cannot bypass a move or deletion that still owns the
    /// target. A reciprocal move waits for a joint rotation.
    pub fn waits_for(&self, previous: &Self, same_entry: bool) -> bool {
        let Some(path) = self.live_path() else {
            return false;
        };
        if self.base.as_ref().is_none_or(|n| n.path == path) {
            return false;
        }
        let moving = !same_entry
            && previous.remote == Remote::Installed
            && previous.base.as_ref().is_some_and(|n| n.path == path)
            && matches!(previous.edit, Edit::Upsert { .. })
            && previous.live_path().is_some_and(|p| p != path);
        moving || self.moves_onto_delete(previous) || previous.shares_source(self)
    }

    pub fn overlap(current: Option<&Self>, other: &Self) -> Overlap {
        let Some(current) = current else {
            return if other.live_path().is_some_and(|p| other.create(p)) {
                Overlap::LocalDraft
            } else {
                Overlap::Other
            };
        };
        if current.shares_source(other) {
            Overlap::RecreatedSource
        } else if current.source_was_published(other) {
            Overlap::PublishedSource
        } else if other.moves_onto_delete(current) {
            Overlap::ReplacedByMove
        } else if other.shares_source(current) {
            Overlap::WaitingForRename
        } else if current.replaces_delete(other) || other.replaces_delete(current) {
            Overlap::QueuedReplacement
        } else {
            Overlap::Other
        }
    }
}
