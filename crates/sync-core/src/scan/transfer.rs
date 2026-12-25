//! Transfer journals take precedence over ordinary missing-file and rename
//! handling. A compact listing cannot prove that a legacy edit was unsent.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Side {
    Missing,
    Deleted,
    Live,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Pending {
    None,
    Legacy,
    Block,
}

pub struct Entry {
    pub pending: Pending,
    pub local: Side,
    pub remote: Side,
    pub has_blocks: bool,
    pub block_base: bool,
}

#[derive(Debug, PartialEq, Eq)]
pub enum Protection {
    Scan,
    HideLegacy,
    ReleaseTombstone,
    Inspect,
    InvalidLocal,
}

impl Entry {
    pub fn needs_state(&self, protect_legacy: bool, recovering: bool) -> bool {
        self.pending != Pending::None
            && if protect_legacy {
                !recovering
            } else {
                self.has_blocks
            }
    }

    pub fn protection(
        &self,
        protect_legacy: bool,
        recovering: bool,
        queued_legacy: bool,
        same_verified_file: bool,
    ) -> Protection {
        if protect_legacy && (recovering || (self.pending == Pending::Legacy && !queued_legacy)) {
            return Protection::HideLegacy;
        }
        if !self.has_blocks {
            return Protection::Scan;
        }
        if self.pending == Pending::None {
            if self.block_base {
                match (self.local, self.remote) {
                    (Side::Missing, Side::Deleted) => return Protection::ReleaseTombstone,
                    (Side::Live, Side::Live) if same_verified_file => return Protection::Scan,
                    _ => {}
                }
            }
            if self.local != Side::Missing && self.remote == Side::Missing {
                return Protection::InvalidLocal;
            }
        }
        Protection::Inspect
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Setting {
    Ordinary,
    ExcludedDelete,
    CancelledDelete,
}

#[derive(Debug, PartialEq, Eq)]
pub enum Action {
    Hold,
    CancelConfigDelete,
    RestoreConfig,
    KeepDelete,
    Reappeared,
    ScanDraft,
}

pub fn inspect(editable: bool, setting: Setting, deleted: bool, present: bool) -> Action {
    if !editable {
        return Action::Hold;
    }
    match setting {
        Setting::ExcludedDelete => Action::CancelConfigDelete,
        Setting::CancelledDelete if !present => Action::RestoreConfig,
        _ if deleted && !present => Action::KeepDelete,
        _ if deleted => Action::Reappeared,
        _ => Action::ScanDraft,
    }
}

/// An in-flight send can still be cancelled and reopened after expiry.
/// Displacement holds a path even when its draft was never dispatched.
pub fn track_move(
    queued: bool,
    displacing: bool,
    missing_or_moved: bool,
    sending: bool,
    valid_receipt: impl FnOnce() -> bool,
) -> bool {
    missing_or_moved && (displacing || !queued && (sending || valid_receipt()))
}
