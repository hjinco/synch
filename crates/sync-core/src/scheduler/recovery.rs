use super::*;
use crate::{
    Checkpoint,
    namespace::{Change, Side},
};

/// Store all members of a rotation together. A missing member cannot be
/// recovered as an independent file operation.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Journal {
    pub members: BTreeMap<EntryId, Change>,
    pub reads: BTreeSet<PathId>,
}

impl Journal {
    pub(super) fn created_ids(&self) -> impl Iterator<Item = EntryId> + '_ {
        self.members.values().filter_map(|c| match c.capture {
            Some(Capture::Create(binding)) => Some(binding.id),
            _ => None,
        })
    }

    pub(super) fn record(group: &Group, resources: &Resources) -> Self {
        Self {
            members: group
                .members()
                .iter()
                .map(|c| (c.effect.token.entry, *c))
                .collect(),
            reads: resources.reads.clone(),
        }
    }

    // Reconstruct the original closed group from its before-image, not
    // from a disk potentially halfway through a rotation.
    pub(super) fn original(&self) -> Result<Group, Error> {
        let invalid = Error::InvalidJournal;
        let (_, first) = self.members.first_key_value().ok_or(invalid)?;
        let side = match first.effect.action {
            Action::Commit(_) => Side::Remote,
            Action::Install(_) => Side::Local,
            _ => return Err(invalid),
        };
        let mut bindings = Vec::new();
        let mut copies = BTreeMap::new();
        for (&id, change) in &self.members {
            if id != change.effect.token.entry || change.effect.token.sequence == 0 {
                return Err(invalid);
            }
            if let Some(file) = change.source {
                bindings.push(Binding { id, file });
            }
            if let Some(capture) = change.capture {
                copies.insert(change.effect.token, capture);
                if let Capture::Reuse(b) = capture {
                    bindings.push(b);
                }
            }
            if let Action::Install(i) = change.effect.action
                && let Some(b) = i.retained
            {
                bindings.push(b);
            }
        }
        let ns = Namespace::new(side, bindings).map_err(|_| invalid)?;
        let mut plan = ns
            .plan(self.members.values().map(|c| c.effect), &copies)
            .map_err(|_| invalid)?;
        if plan.groups.len() != 1 || !plan.blocked.is_empty() {
            return Err(invalid);
        }
        let group = plan.groups.pop().ok_or(invalid)?;
        if group
            .members()
            .iter()
            .any(|c| self.members.get(&c.effect.token.entry) != Some(c))
        {
            return Err(invalid);
        }
        Ok(group)
    }

    pub(super) fn reservations(&self, original: &Group) -> Resources {
        let mut resources = Resources::publication(original);
        resources.reads.extend(&self.reads);
        resources
    }
}

/// Authenticated host record. An issueable publication must have either
/// positive proof it stayed queued or a complete dispatch journal.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Snapshot {
    pub now: u64,
    pub entries: BTreeMap<EntryId, Checkpoint>,
    pub unissued: BTreeSet<Token>,
    pub journals: BTreeMap<EntryId, Journal>,
}

impl Scheduler {
    pub fn snapshot(&self) -> Snapshot {
        let mut unissued = BTreeSet::new();
        for entry in self.entries.values() {
            if !self.owners.contains_key(&entry.id())
                && let Some(effect) = entry.active()
                && effect.action.recovery().is_some()
            {
                unissued.insert(effect.token);
            }
        }
        Snapshot {
            now: self.now,
            entries: self
                .entries
                .iter()
                .map(|(&id, e)| (id, e.checkpoint()))
                .collect(),
            unissued,
            journals: self.journals.clone(),
        }
    }

    /// The host fences pre-crash workers before calling this function.
    /// Never resurrect in-memory grants, including old callback tokens.
    pub fn restore(mut snapshot: Snapshot) -> Result<Self, Error> {
        let mut state = Self {
            now: snapshot.now,
            journals: snapshot.journals,
            ..Self::default()
        };
        let invalid = Error::InvalidJournal;
        let mut locks = Resources::default();
        for (&leader, journal) in &state.journals {
            let original = journal.original()?;
            let set = journal.reservations(&original);
            if original.id().entry != leader
                || locks.conflicts(&set)
                || journal
                    .created_ids()
                    .any(|id| snapshot.entries.contains_key(&id))
            {
                return Err(invalid);
            }
            locks.include(&set);
            for (&id, change) in &journal.members {
                let stored = snapshot.entries.get(&id).ok_or(invalid)?;
                let action = stored.attempt.ok_or(invalid)?;
                if change.effect.action.recovery() != action.recovery()
                    || change.effect.token.sequence > stored.sequence
                    || state.owners.insert(id, leader).is_some()
                {
                    return Err(invalid);
                }
            }
        }
        for (id, saved) in snapshot.entries {
            if id != saved.id {
                return Err(invalid);
            }
            let entry = if state.owners.contains_key(&id) {
                Entry::restore(id, saved)?.persisted().0
            } else {
                let token = Token {
                    entry: id,
                    sequence: saved.sequence,
                };
                if saved.attempt.and_then(Action::recovery).is_some()
                    != snapshot.unissued.remove(&token)
                {
                    return Err(invalid);
                }
                Entry::unissued(saved)?
            };
            state.entries.insert(id, entry);
        }
        if !snapshot.unissued.is_empty() {
            return Err(invalid);
        }
        Ok(state)
    }
}

impl Scheduler {
    /// Independent of the selection algorithm. Check physical grants as well
    /// as logical fences held after a worker failed or a process restarted.
    pub fn check(&self) -> Result<(), Error> {
        let invalid = Error::InvalidJournal;
        for entry in self.entries.values() {
            entry.check()?;
        }
        let mut owners = BTreeMap::new();
        let mut locks = Resources::default();
        for (&id, journal) in &self.journals {
            let original = journal.original()?;
            let set = journal.reservations(&original);
            if locks.conflicts(&set)
                || journal
                    .created_ids()
                    .any(|id| self.entries.contains_key(&id))
                || original.id().entry != id
                || original.recovering(&self.entries).is_none()
            {
                return Err(invalid);
            }
            locks.include(&set);
            for member in journal.members.keys() {
                owners.insert(*member, id);
            }
        }
        if owners != self.owners {
            return Err(invalid);
        }
        let mut busy = Resources::default();
        for (&id, command) in &self.running {
            if command.effects.is_empty()
                || command.id() != id
                || command.resources.conflicts(&busy)
            {
                return Err(invalid);
            }
            busy.include(&command.resources);
            if command.group.is_some() {
                if !self.journals.contains_key(&id.entry)
                    || command.effects.iter().any(|effect| {
                        self.entries
                            .get(&effect.token.entry)
                            .and_then(Entry::active)
                            != Some(*effect)
                    })
                {
                    return Err(invalid);
                }
            } else if command.resources.conflicts(&locks) {
                return Err(invalid);
            }
        }
        Ok(())
    }
}
