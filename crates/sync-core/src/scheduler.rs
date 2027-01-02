//! A single owner serializes observations and admissions. Workers run in
//! parallel. Only a committed admission may grant work to a worker.
mod admission;
pub mod pages;
pub mod pull;
pub mod push;
mod recovery;
mod resources;
pub mod turns;
pub mod window;

use crate::namespace::{Blocked, Capture, Error as PathError, Group, Namespace};
use crate::{
    Action, Binding, Effect, Entry, EntryId, Error as CoreError, Event, Head, Outcome, PathId,
    Token,
};
pub use admission::Bid;
use alloc::{
    collections::{BTreeMap, BTreeSet},
    vec::Vec,
};
pub use recovery::{Journal, Snapshot};
pub use resources::{Cost, Limits, Resources};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Error {
    Entry(CoreError),
    Path(PathError),
    UnknownEntry,
    DuplicateEntry,
    WrongEvent,
    InvalidJournal,
    TimeReversed,
    PartialCompletion,
}

impl From<CoreError> for Error {
    fn from(e: CoreError) -> Self {
        Self::Entry(e)
    }
}
impl From<PathError> for Error {
    fn from(e: PathError) -> Self {
        Self::Path(e)
    }
}

/// A host estimate for one delivery. Higher priorities gain that many
/// logical ticks. An old waiter eventually outranks new arrivals.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Quote {
    pub bytes: u64,
    pub priority: u8,
    pub not_before: u64,
    /// Additional paths consulted by the adapter, e.g. an unindexed source.
    pub reads: BTreeSet<PathId>,
}

pub struct Frame<'a> {
    pub now: u64,
    pub limits: Limits,
    pub local: &'a Namespace,
    pub remote: &'a Namespace,
    pub copies: &'a BTreeMap<Token, Capture>,
    /// Missing estimates defer work. Never treat an unknown cost as zero.
    pub quotes: &'a BTreeMap<Token, Quote>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Wait {
    Path(Blocked),
    Dependency(Token),
    Until(u64),
    Estimate,
    Capacity,
    Reserved,
    OverBudget,
}

/// Atomic unit of admission. For a rotation deliver all the outcomes together.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Command {
    pub effects: Vec<Effect>,
    pub group: Option<Group>,
    pub resources: Resources,
    pub cost: Cost,
}

impl Command {
    pub fn id(&self) -> Token {
        self.effects[0].token
    }
}

/// Commit the scheduler snapshot before releasing any commands. Discard the
/// proposed scheduler on write failure. An ambiguous write requires restore.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
#[must_use]
pub struct Batch {
    commands: Vec<Command>,
    pub waiting: BTreeMap<Token, Wait>,
}

impl Batch {
    pub fn persisted(self) -> Vec<Command> {
        self.commands
    }
    pub fn wake_at(&self) -> Option<u64> {
        self.waiting
            .values()
            .filter_map(|r| match r {
                Wait::Until(t) => Some(*t),
                _ => None,
            })
            .min()
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Scheduler {
    now: u64,
    entries: BTreeMap<EntryId, Entry>,
    since: BTreeMap<Token, u64>,
    running: BTreeMap<Token, Command>,
    /// Joint publication fences survive worker failure and restart.
    journals: BTreeMap<EntryId, Journal>,
    owners: BTreeMap<EntryId, EntryId>,
}

impl Scheduler {
    fn reserved_copy(&self, id: EntryId) -> bool {
        self.journals
            .values()
            .any(|j| j.created_ids().any(|reserved| reserved == id))
    }

    pub fn track(&mut self, id: EntryId, base: Head) -> Result<(), Error> {
        self.register(Entry::synced(id, base)?)
    }

    pub(crate) fn register(&mut self, entry: Entry) -> Result<(), Error> {
        if self.entries.contains_key(&entry.id()) || self.reserved_copy(entry.id()) {
            return Err(Error::DuplicateEntry);
        }
        self.entries.insert(entry.id(), entry);
        Ok(())
    }

    pub fn entry(&self, id: EntryId) -> Option<&Entry> {
        self.entries.get(&id)
    }

    pub fn settled(&self) -> bool {
        self.running.is_empty()
            && self.journals.is_empty()
            && self.entries.values().all(Entry::settled)
    }

    pub fn running(&self) -> impl Iterator<Item = &Command> {
        self.running.values()
    }

    /// Only active, unissued work needs a new quote. A superseded worker
    /// retains its physical reservations until it actually finishes.
    pub fn ready(&self) -> impl Iterator<Item = Effect> + '_ {
        let busy: BTreeSet<_> = self
            .running
            .values()
            .flat_map(|c| c.effects.iter().map(|e| e.token))
            .collect();
        self.entries
            .values()
            .filter_map(Entry::active)
            .filter(move |e| !busy.contains(&e.token))
    }

    /// Feed external observations. Finish workers through complete so late
    /// callbacks cannot accidentally release a newer job's reservations.
    pub fn observe(&mut self, id: EntryId, event: Event) -> Result<(), Error> {
        let next = self.project(id, event)?;
        self.entries.insert(id, next);
        Ok(())
    }

    pub(crate) fn project(&self, id: EntryId, event: Event) -> Result<Entry, Error> {
        let entry = self.entries.get(&id).ok_or(Error::UnknownEntry)?;
        let submitted = self.owners.contains_key(&id);
        if matches!(event, Event::Completed(..) | Event::Reopen)
            || submitted && matches!(event, Event::Reroute(_))
        {
            return Err(Error::WrongEvent);
        }
        let before = entry.checkpoint();
        let next = entry.step(event)?.persisted().0;
        let stale = next.remote() != before.remote
            || next.checkpoint().policy != before.policy
            || event == Event::LocalChanged;
        let next = if stale
            && !submitted
            && matches!(before.attempt, Some(Action::Commit(_) | Action::Install(_)))
        {
            Entry::unissued(next.checkpoint())?
        } else {
            next
        };
        Ok(next)
    }

    pub(crate) fn projected(&mut self, updates: BTreeMap<EntryId, Entry>) {
        self.entries.extend(updates);
    }

    /// Validate every member before applying any. Returns the bindings the
    /// host must register atomically alongside this scheduler checkpoint.
    pub fn complete(
        &mut self,
        key: Token,
        results: &BTreeMap<Token, Outcome>,
    ) -> Result<Vec<Binding>, Error> {
        let Some(command) = self.running.get(&key) else {
            return Ok(Vec::new()); // stale or duplicate delivery
        };
        let failed = results.values().all(|out| *out == Outcome::Failed);
        if results.len() != command.effects.len()
            || command.effects.len() > 1
                && !failed
                && !results.values().all(|o| matches!(o, Outcome::Installed(_)))
                && !results
                    .values()
                    .all(|o| matches!(o, Outcome::NotApplied | Outcome::PreservedOnly(_)))
        {
            return Err(Error::PartialCompletion);
        }
        let mut updates = BTreeMap::new();
        let mut created = Vec::new();
        for effect in &command.effects {
            let token = effect.token;
            let outcome = *results.get(&token).ok_or(Error::PartialCompletion)?;
            let entry = self.entries[&token.entry];
            let transition = entry.step(Event::Completed(token, outcome))?;
            if let Some(binding) = transition.created() {
                if self.reserved_copy(binding.id) {
                    return Err(Error::DuplicateEntry);
                }
                created.push(binding);
            }
            updates.insert(token.entry, transition.persisted().0);
        }
        if let Some(group) = &command.group {
            for change in group.members() {
                if let Some(Capture::Create(binding)) = change.capture
                    && matches!(
                        results[&change.effect.token],
                        Outcome::Installed(_) | Outcome::PreservedOnly(_)
                    )
                {
                    created.push(binding);
                }
            }
        }
        for binding in &created {
            if self.entries.contains_key(&binding.id) || updates.contains_key(&binding.id) {
                return Err(Error::DuplicateEntry);
            }
            let fresh = Entry::synced(binding.id, Head::NEW)?.step(Event::LocalChanged)?;
            updates.insert(binding.id, fresh.persisted().0);
        }
        if command.group.is_some() && !failed {
            let journal = self
                .journals
                .remove(&key.entry)
                .ok_or(Error::InvalidJournal)?;
            for id in journal.members.keys() {
                self.owners.remove(id);
            }
        }
        self.entries.extend(updates);
        self.running.remove(&key);
        Ok(created)
    }
}
