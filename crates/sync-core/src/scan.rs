//! Reconcile a bounded local listing against indexed owners. The caller
//! observes aliases and bytes, and supplies rows in stable scan order.
//! Indices refer to that snapshot only. All writes still need a live watch.
pub mod transfer;

use alloc::collections::{BTreeMap, BTreeSet, VecDeque};

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Source {
    Unowned,
    Owned,
    Deleting,
    Moving,
}

impl Source {
    pub fn can_reuse_hash(self) -> bool {
        matches!(self, Self::Owned)
    }

    pub fn could_hide_move(self) -> bool {
        matches!(self, Self::Unowned | Self::Moving)
    }
}

#[derive(PartialEq, Eq, Debug)]
pub enum Change {
    Ignore,
    Refresh,
    Upsert(Option<usize>),
    /// Check explicit watcher evidence before consuming a hash match.
    CheckDispatch {
        missing: bool,
    },
}

pub struct Observed {
    pub deferred: bool,
    pub unchanged: bool,
    pub different_spelling: bool,
    pub reserved: Option<usize>,
    pub owned: bool,
}

#[derive(PartialEq, Eq, Debug)]
pub enum Absence {
    Keep,
    Delete,
    CancelCreate,
    ClearPending,
}

/// The first missing owner with matching bytes wins after exact owner,
/// watcher, and reserved destination checks. Never consume a candidate for
/// a path that still belongs to an in-flight dispatch.
pub struct Matches<'a> {
    candidates: BTreeMap<&'a str, VecDeque<usize>>,
    reused: BTreeSet<usize>,
    possible_rename: bool,
}

impl<'a> Matches<'a> {
    pub fn new(reserved: impl IntoIterator<Item = usize>, possible_rename: bool) -> Self {
        Self {
            candidates: BTreeMap::new(),
            reused: reserved.into_iter().collect(),
            possible_rename,
        }
    }

    pub fn missing(&mut self, index: usize, hash: Option<&'a str>, deleted_move: bool, held: bool) {
        if !deleted_move
            && !held
            && !self.reused.contains(&index)
            && let Some(hash) = hash.filter(|h| !h.is_empty())
        {
            self.candidates.entry(hash).or_default().push_back(index);
        }
    }

    pub fn observe(&self, hash: &str, file: Observed) -> Change {
        if file.deferred {
            Change::Ignore
        } else if file.unchanged {
            Change::Refresh
        } else if file.different_spelling {
            Change::Ignore
        } else if file.reserved.is_some() || file.owned {
            Change::Upsert(file.reserved)
        } else {
            Change::CheckDispatch {
                missing: self.candidates.get(hash).is_some_and(|ids| !ids.is_empty()),
            }
        }
    }

    pub fn claim(&mut self, hash: &str) -> Option<usize> {
        let index = self.candidates.get_mut(hash)?.pop_front()?;
        self.reused.insert(index);
        Some(index)
    }

    pub fn absent(
        &self,
        index: usize,
        deleted_move: bool,
        published: bool,
        draft: bool,
    ) -> Absence {
        if self.reused.contains(&index) || (self.possible_rename && !deleted_move) {
            Absence::Keep
        } else if published {
            Absence::Delete
        } else if draft {
            Absence::CancelCreate
        } else {
            Absence::ClearPending
        }
    }
}

/// Only explicit evidence or a unique unowned match with a changed
/// original can displace the fallback owner of a published name.
pub fn reserve_move(observed: bool, changed_original: bool, unique: bool) -> bool {
    observed || (changed_original && unique)
}

/// The visible remote owner and the local occupant must agree before an
/// observed move can free an occupied destination.
pub struct Occupant {
    pub index: usize,
    pub expected: bool,
    pub installed_here: bool,
    pub conflicting_owner: bool,
}

#[derive(PartialEq, Eq, Debug)]
pub enum Destination {
    Wait(usize),
    Ignore,
    Vacant,
    Displace(usize),
}

pub fn destination(
    possible_rename: bool,
    matches: bool,
    owned: bool,
    occupant: Option<Occupant>,
) -> Destination {
    if possible_rename
        && let Some(owner) = &occupant
        && owner.expected
    {
        return Destination::Wait(owner.index);
    }
    if !matches {
        return Destination::Ignore;
    }
    if !owned {
        return Destination::Vacant;
    }
    match occupant {
        Some(owner) if owner.expected && owner.installed_here && !owner.conflicting_owner => {
            Destination::Displace(owner.index)
        }
        _ => Destination::Ignore,
    }
}
