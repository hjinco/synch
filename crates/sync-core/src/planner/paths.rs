//! Names reserved by an operation. Authenticated spellings are distinct from
//! the portable alias keys used to check whether workers can run together.
use crate::{incoming::Plan, namespace::claims::Reservations};
use alloc::{string::String, vec, vec::Vec};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Names<'a> {
    pub base: Option<&'a str>,
    pub local: Option<&'a str>,
    pub remote: &'a str,
    pub deleted: bool,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Paths {
    pub base: String,
    pub source: String,
    pub target: String,
    pub keep_name: bool,
}

/// One streamed entry and its complete set of proposed local names. The
/// host must discard the whole projection whenever it refreshes the row.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Placement<M> {
    pub plan: Plan<M>,
    pub paths: Paths,
    pub copy: Option<String>,
}

impl super::Planner {
    /// Indexed stores supply a single resolved entry at a time. Look up its
    /// deterministic copy name only if required. Never allow a conflict to
    /// degrade into a replacement when that name is unavailable.
    pub fn place<M>(
        names: Names<'_>,
        plan: Plan<M>,
        conflict_name: impl FnOnce() -> Option<String>,
    ) -> Option<Placement<M>> {
        let copy = if matches!(plan, Plan::Conflict { .. }) {
            Some(conflict_name()?)
        } else {
            None
        };
        let base = names.base.unwrap_or(names.remote);
        let source = names.local.unwrap_or(base);
        // A tombstone can follow an unseen rename. Its final spelling may
        // already belong to another entry. Only touch the installed source.
        let target = if names.deleted { source } else { names.remote };
        let paths = Paths {
            base: base.into(),
            source: source.into(),
            target: target.into(),
            keep_name: plan.keeps_local_name(base, source, target),
        };
        Some(Placement { plan, paths, copy })
    }
}

impl<M> Placement<M> {
    /// A previous attempt may already have moved the source. Align the
    /// journaled output before preserving the edit under a second name.
    pub fn align_before_copy(&self, replay: bool, merged: bool) -> bool {
        replay
            && self.copy.is_some()
            && self.paths.base != self.paths.target
            && (self.paths.source != self.paths.target || merged)
    }

    /// Legacy carry-edit journals could stop after moving the edit back.
    /// Require a live source check before deciding which path to resume.
    pub fn probe_carried_edit(&self, replay: bool) -> bool {
        replay && self.paths.keep_name && matches!(self.plan, Plan::CarryEdit)
    }
}

impl Paths {
    pub fn moved(&self) -> bool {
        self.base != self.source || self.base != self.target
    }

    pub fn install(&self) -> &str {
        if self.keep_name {
            &self.source
        } else {
            &self.target
        }
    }

    pub fn owned(&self) -> [&str; 3] {
        [&self.base, &self.source, &self.target]
    }

    /// Check the conflict copy independently, but lock it in the same turn.
    pub fn locks(&self, copy: Option<&str>) -> Vec<String> {
        let mut paths = vec![self.source.clone()];
        for name in [&self.base, &self.target] {
            if !paths.contains(name) {
                paths.push(name.clone());
            }
        }
        paths.extend(copy.map(String::from));
        paths
    }
}

/// Shape of one unsent change before allocating aliases or reading bytes.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Write<'a> {
    File(&'a str),
    Metadata {
        source: &'a str,
        target: Option<&'a str>,
    },
}

impl<'a> Write<'a> {
    pub fn publish(base: Option<&'a str>, local: Option<&'a str>, upsert: bool) -> Option<Self> {
        if let Some(name) = local
            && upsert
            && base.is_none_or(|old| old == name)
        {
            Some(Self::File(name))
        } else {
            base.map(|source| Self::Metadata {
                source,
                target: local,
            })
        }
    }

    /// Page grouping and live admission must reserve the same spellings.
    /// A rename touching its own alias runs alone, holding both spellings.
    pub fn aliases(self, alias: impl Fn(&str) -> String) -> (String, Option<String>) {
        match self {
            Self::File(path) => (alias(path), None),
            Self::Metadata { source, target } => (alias(source), target.map(alias)),
        }
    }

    pub fn file(&self) -> Option<&'a str> {
        match self {
            Self::File(path) => Some(*path),
            Self::Metadata { .. } => None,
        }
    }
}

/// Entry identities and portable names must both be independent. The
/// reservation covers the whole live window, including prefetched pages.
/// A failed claim cannot partially reserve a source or an ID.
pub struct Window<I> {
    entries: alloc::collections::BTreeSet<I>,
    names: Reservations,
}

impl<I> Default for Window<I> {
    fn default() -> Self {
        Self {
            entries: Default::default(),
            names: Default::default(),
        }
    }
}

impl<I: Ord> Window<I> {
    pub fn is_empty(&self) -> bool {
        self.entries.is_empty()
    }

    pub fn reserve(&mut self, id: I, source: String, target: Option<String>) -> bool {
        if self.entries.contains(&id) || !self.names.reserve(source, target) {
            return false;
        }
        self.entries.insert(id);
        true
    }
}
