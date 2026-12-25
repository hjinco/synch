//! Resolve ownership over a complete set of affected paths. Never infer an
//! identity from matching digests. Plan local installs and remote commits in
//! separate namespaces, each relative to its own observed owners.
pub mod claims;
pub mod rotation;

use crate::{Action, Binding, ConflictPolicy, Effect, EntryId, File, Method, PathId, Token};
use alloc::{
    collections::{BTreeMap, BTreeSet},
    vec,
    vec::Vec,
};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Side {
    Local,
    Remote,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Error {
    DuplicateEntry,
    DuplicatePath,
    WrongSide,
    InvalidCopy,
    Stale,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Blocked {
    ChangedSource,
    Occupied(EntryId),
    Contested(PathId),
    AwaitingCopy,
    /// The client cannot assume the server supports an atomic rename cycle.
    RemoteCycle,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Namespace {
    side: Side,
    files: BTreeMap<EntryId, File>,
    owners: BTreeMap<PathId, EntryId>,
}

/// Reserve a fresh conflict name or supply a previously persisted capture.
/// A reused capture must be bound to this exact preservation by the host.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Capture {
    Create(Binding),
    Reuse(Binding),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Change {
    pub effect: Effect,
    pub source: Option<File>,
    pub target: Option<File>,
    pub capture: Option<Capture>,
}

impl Change {
    fn retained(&self) -> Option<Binding> {
        match self.effect.action {
            Action::Install(i) | Action::RecoverInstall(i) => i.retained,
            _ => None,
        }
    }

    fn id(&self) -> EntryId {
        self.effect.token.entry
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Group {
    side: Side,
    members: Vec<Change>,
    after: Option<Token>,
}

impl Group {
    /// A group of two or more entries is a rotation. Journal and stage all
    /// sources before releasing any name. A single member never needs staging
    /// for a cycle.
    pub fn members(&self) -> &[Change] {
        &self.members
    }
    pub fn side(&self) -> Side {
        self.side
    }
    pub fn after(&self) -> Option<Token> {
        self.after
    }
    pub fn id(&self) -> Token {
        self.members[0].effect.token
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Plan {
    /// Stable topological order. Independent groups may run concurrently.
    pub groups: Vec<Group>,
    pub blocked: BTreeMap<EntryId, Blocked>,
}

impl Namespace {
    pub fn new(side: Side, bindings: impl IntoIterator<Item = Binding>) -> Result<Self, Error> {
        let mut state = Self {
            side,
            files: BTreeMap::new(),
            owners: BTreeMap::new(),
        };
        for Binding { id, file } in bindings {
            if state.files.contains_key(&id) {
                return Err(Error::DuplicateEntry);
            }
            if state.owners.contains_key(&file.path) {
                return Err(Error::DuplicatePath);
            }
            state.bind(id, file);
        }
        Ok(state)
    }

    fn bind(&mut self, id: EntryId, file: File) {
        self.files.insert(id, file);
        self.owners.insert(file.path, id);
    }

    /// Update an observed set in two passes so a swap never presents two
    /// owners of the same name. A failed projection leaves both indexes intact.
    pub(crate) fn replace(
        &mut self,
        updates: &BTreeMap<EntryId, Option<File>>,
    ) -> Result<(), Error> {
        let mut seen = BTreeSet::new();
        for file in updates.values().flatten() {
            if !seen.insert(file.path)
                || self
                    .owner(file.path)
                    .is_some_and(|id| !updates.contains_key(&id))
            {
                return Err(Error::DuplicatePath);
            }
        }
        for id in updates.keys() {
            if let Some(previous) = self.files.remove(id) {
                self.owners.remove(&previous.path);
            }
        }
        for (&id, &file) in updates {
            if let Some(file) = file {
                self.bind(id, file);
            }
        }
        Ok(())
    }

    pub fn side(&self) -> Side {
        self.side
    }

    pub fn bindings(&self) -> impl Iterator<Item = Binding> + '_ {
        self.files.iter().map(|(&id, &file)| Binding { id, file })
    }

    pub fn owner(&self, path: PathId) -> Option<EntryId> {
        self.owners.get(&path).copied()
    }
    pub fn file(&self, id: EntryId) -> Option<File> {
        self.files.get(&id).copied()
    }

    /// Only include fresh Commit or Install effects. Resolve previous
    /// publications and reservations before admitting dependent changes.
    pub fn plan(
        &self,
        effects: impl IntoIterator<Item = Effect>,
        copies: &BTreeMap<Token, Capture>,
    ) -> Result<Plan, Error> {
        let mut changes = BTreeMap::new();
        let mut plan = Plan::default();
        let mut targets = BTreeMap::<PathId, Vec<EntryId>>::new();
        let mut captures = BTreeSet::new();
        for effect in effects {
            let id = effect.token.entry;
            let capture = copies.get(&effect.token).copied().filter(|c| {
                // Retained owners are independent files, never conflict copies.
                !matches!((effect.action,c), (Action::Install(i),Capture::Reuse(b)) if i.retained.is_some_and(|r|r.id==b.id))
            });
            let (source, target, copy) = match (self.side, effect.action) {
                (Side::Local, Action::Install(i)) => (
                    i.pull.expected,
                    i.output,
                    i.method == Method::Conflict(ConflictPolicy::Copy),
                ),
                (Side::Remote, Action::Commit(p)) => (p.edit.base.content, p.edit.content, false),
                _ => return Err(Error::WrongSide),
            };
            let change = Change {
                effect,
                source,
                target,
                capture,
            };
            if changes.insert(id, change).is_some() {
                return Err(Error::DuplicateEntry);
            }
            if let Some(capture) = capture {
                let binding = match capture {
                    Capture::Create(b) | Capture::Reuse(b) => b,
                };
                if !copy
                    || !captures.insert(binding.id)
                    || source.map(|f| f.digest) != Some(binding.file.digest)
                {
                    return Err(Error::InvalidCopy);
                }
                match capture {
                    Capture::Create(b)
                        if self.file(b.id).is_none() && self.owner(b.file.path).is_none() =>
                    {
                        targets.entry(b.file.path).or_default().push(id)
                    }
                    Capture::Reuse(b) if self.file(b.id) == Some(b.file) => (),
                    _ => return Err(Error::InvalidCopy),
                }
            } else if copy {
                plan.blocked.insert(id, Blocked::AwaitingCopy);
            }
            if self.file(id) != source
                || change
                    .retained()
                    .is_some_and(|b| self.file(b.id) != Some(b.file))
            {
                plan.blocked.insert(id, Blocked::ChangedSource);
            }
            if let Some(file) = target {
                targets.entry(file.path).or_default().push(id);
            }
        }
        if captures.iter().any(|id| changes.contains_key(id)) {
            return Err(Error::InvalidCopy);
        }
        for (path, ids) in targets {
            if ids.len() > 1 {
                for id in ids {
                    if self.owner(path) != Some(id) {
                        plan.blocked.entry(id).or_insert(Blocked::Contested(path));
                    }
                }
            }
        }
        self.order(&changes, &mut plan);
        Ok(plan)
    }

    // Each entry can wait for at most one current owner. Walk chains
    // iteratively so even very long offline renames use bounded stack space.
    fn order(&self, changes: &BTreeMap<EntryId, Change>, plan: &mut Plan) {
        use rotation::{End, Link, walk};
        let mut ordered = BTreeMap::new();
        for start in changes.keys().copied() {
            if ordered.contains_key(&start) || plan.blocked.contains_key(&start) {
                continue;
            }
            let (chain, end) = walk(start, |current| {
                let Some(change) = changes.get(&current) else {
                    return Link::Boundary;
                };
                if ordered.contains_key(&current) || plan.blocked.contains_key(&current) {
                    return Link::Boundary;
                }
                match change.target.and_then(|f| self.owner(f.path)) {
                    Some(owner) if owner != current => Link::Owner(owner),
                    _ => Link::Vacant,
                }
            });
            let mut after = None;
            let mut blocked = None;
            match end {
                End::Vacant => {}
                End::Boundary(owner) => {
                    after = ordered.get(&owner).copied();
                    if after.is_none() {
                        blocked = Some(owner);
                    }
                }
                End::Cycle(cycle) if self.side == Side::Remote => {
                    blocked = Some(cycle[0]);
                    for id in cycle {
                        plan.blocked.insert(id, Blocked::RemoteCycle);
                    }
                }
                End::Cycle(cycle) => {
                    let group = Group {
                        side: self.side,
                        members: cycle.iter().map(|id| changes[id]).collect(),
                        after: None,
                    };
                    for id in cycle {
                        ordered.insert(id, group.id());
                    }
                    after = Some(group.id());
                    plan.groups.push(group);
                }
            }
            for id in chain.into_iter().rev() {
                if let Some(owner) = blocked {
                    plan.blocked.insert(id, Blocked::Occupied(owner));
                    blocked = Some(id);
                } else {
                    let group = Group {
                        side: self.side,
                        members: vec![changes[&id]],
                        after,
                    };
                    ordered.insert(id, group.id());
                    after = Some(group.id());
                    plan.groups.push(group);
                }
            }
        }
    }

    /// Advance an observed namespace only after durable publication. Recheck
    /// every precondition before mutating either index, including for swaps.
    pub fn apply(&mut self, group: &Group) -> Result<(), Error> {
        if self.side != group.side {
            return Err(Error::WrongSide);
        }
        let ids: BTreeSet<_> = group.members.iter().map(Change::id).collect();
        for c in &group.members {
            if self.file(c.id()) != c.source
                || c.retained()
                    .is_some_and(|b| self.file(b.id) != Some(b.file))
                || c.target
                    .and_then(|f| self.owner(f.path))
                    .is_some_and(|id| !ids.contains(&id))
            {
                return Err(Error::Stale);
            }
            match c.capture {
                Some(Capture::Create(b))
                    if self.file(b.id).is_some() || self.owner(b.file.path).is_some() =>
                {
                    return Err(Error::Stale);
                }
                Some(Capture::Reuse(b)) if self.file(b.id) != Some(b.file) => {
                    return Err(Error::Stale);
                }
                _ => (),
            }
        }
        for c in &group.members {
            if let Some(old) = self.files.remove(&c.id()) {
                self.owners.remove(&old.path);
            }
        }
        for c in &group.members {
            if let Some(file) = c.target {
                self.bind(c.id(), file);
            }
            if let Some(Capture::Create(b)) = c.capture {
                self.bind(b.id, b.file);
            }
        }
        Ok(())
    }
}

/// Derived from both observed indexes. The host must still compare both
/// entries in the transaction that accepts this route.
#[derive(Debug, Copy, Clone, PartialEq, Eq)]
pub struct Route {
    token: Token,
    destination: PathId,
    retained: Option<Binding>,
}

impl Route {
    pub fn token(self) -> Token {
        self.token
    }

    pub(crate) fn redirect(self, entry: &crate::Entry) -> Option<crate::Install> {
        let crate::Local::Verified(Some(source)) = entry.local() else {
            return None;
        };
        if let Some(kept) = self.retained {
            let Action::Install(mut i) = entry.attempt()? else {
                return None;
            };
            if entry.remote() != i.pull.target || source != i.pull.expected? {
                return None;
            }
            i.retained = Some(kept);
            i.journal = self.token;
            i.output = Some(File {
                path: self.destination,
                ..i.output?
            });
            return Some(i);
        }
        if entry.remote() != entry.base() {
            return None;
        }
        Some(crate::Install {
            journal: self.token,
            base_revision: entry.base().revision,
            same_root: true,
            pull: crate::Pull {
                expected: Some(source),
                target: entry.base(),
            },
            output: Some(File {
                path: self.destination,
                ..source
            }),
            method: Method::Relocate,
            retained: None,
        })
    }
}

impl Namespace {
    /// Break an ownership stalemate before dispatch. Do not redirect a
    /// published occupant or either half of a reciprocal rename.
    pub fn resolve(
        &self,
        remote: &Self,
        incoming: &crate::Entry,
        occupant: &crate::Entry,
        spare: PathId,
    ) -> Option<Route> {
        use crate::{Action::*, Head, Local};
        let incoming_effect = incoming.active()?;
        let Install(install) = incoming_effect.action else {
            return None;
        };
        let target = install.output?;
        let other = occupant.active()?;
        let Local::Verified(Some(source)) = occupant.local() else {
            return None;
        };
        if self.side != Side::Local
            || remote.side != Side::Remote
            || incoming.id() == occupant.id()
            || incoming.remote() != install.pull.target
            || incoming.local() != Local::Verified(install.pull.expected)
            || self.file(incoming.id()) != install.pull.expected
            || self.file(occupant.id()) != Some(source)
            || source.path != target.path
            || remote.owner(target.path) != Some(incoming.id())
            || remote.file(incoming.id()) != install.pull.target.content
            || remote.file(occupant.id()) != occupant.base().content
            || occupant.remote() != occupant.base()
            || !matches!(other.action, Seal(_) | Verify(_) | Upload(_) | Commit(_))
        {
            return None;
        }
        if matches!(install.method, Method::Conflict(_))
            && incoming
                .base()
                .content
                .is_some_and(|f| f.path == target.path)
            && let Some(moved) = install.pull.expected
            && moved.path != target.path
            && occupant.base() == Head::NEW
        {
            // The first entry moved locally. Publish the incoming bytes at
            // its chosen name and let the independent create keep the source.
            return Some(Route {
                token: incoming_effect.token,
                retained: Some(Binding {
                    id: occupant.id(),
                    file: source,
                }),
                destination: moved.path,
            });
        }
        // A local-only create moves to a free conflict name. Undo an unsent
        // rename to the original name when it is still available.
        let destination = match occupant.base().content {
            Some(old) if old.path != target.path && self.owner(old.path).is_none() => old.path,
            Some(old) if self.owner(old.path) == Some(incoming.id()) => return None,
            _ if self.owner(spare).is_none() && remote.owner(spare).is_none() => spare,
            _ => return None,
        };
        Some(Route {
            token: other.token,
            destination,
            retained: None,
        })
    }
}

impl Group {
    /// Retain the original name and capture preconditions, but deliver
    /// recovery requests under their fresh tokens.
    pub(crate) fn recovering(&self, entries: &BTreeMap<EntryId, crate::Entry>) -> Option<Self> {
        let mut replay = self.clone();
        for member in &mut replay.members {
            let entry = entries.get(&member.id())?;
            let checkpoint = entry.checkpoint();
            let action = checkpoint.attempt?;
            if member.effect.action.recovery()? != action.recovery()?
                || member.effect.token.sequence > checkpoint.sequence
            {
                return None;
            }
            member.effect = Effect {
                token: Token {
                    entry: entry.id(),
                    sequence: checkpoint.sequence,
                },
                action,
            };
        }
        Some(replay)
    }
}
