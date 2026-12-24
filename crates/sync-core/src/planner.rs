//! Plan one closed set of affected identities, including the owners of
//! touched names. Indexed hosts can supply it incrementally. Independent
//! streaming operations use the same entry decisions and name reservations.
//!
//! Never build a new set over a running publication. Resume the containing
//! scheduler journal first. Only verified observations belong in this view.
pub mod control;
pub mod execution;
pub mod index;
pub mod ownership;
pub mod paths;
pub mod pull;
pub mod push;
pub mod recovery;
pub mod state;

use crate::{
    Action, Binding, Entry, EntryId, Event, Observation, PathId, Token,
    namespace::{Blocked, Capture, Namespace, Side},
    scheduler::{Batch, Error, Frame, Limits, Quote, Scheduler, Wait},
};
use alloc::{collections::BTreeMap, vec::Vec};

/// The working copy and authenticated listing are separate ownership indexes.
/// The common revision and durable work for each ID live in the scheduler.
/// A host updates the indexes only after committing the matching effects.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Planner {
    pub local: Namespace,
    pub remote: Namespace,
    pub scheduler: Scheduler,
}

impl Planner {
    /// Resolve duplicate authenticated names with namespace::claims before
    /// projection. Silently picking the last row would lose an identity.
    pub fn new(rows: impl IntoIterator<Item = (EntryId, Observation)>) -> Result<Self, Error> {
        let mut scheduler = Scheduler::default();
        let mut local = Vec::new();
        let mut remote = Vec::new();
        for (id, row) in rows {
            let next = Entry::from_observation(id, row)?;
            scheduler.register(next.persisted().0)?;
            if let Some(file) = row.local {
                local.push(Binding { id, file });
            }
            if let Some(file) = row.remote.content {
                remote.push(Binding { id, file });
            }
        }
        Ok(Self {
            local: Namespace::new(Side::Local, local)?,
            remote: Namespace::new(Side::Remote, remote)?,
            scheduler,
        })
    }

    /// Project one authenticated, closed set of changed heads atomically.
    /// A page can contain a swap. A stale head cannot reclaim its old name.
    pub fn observe_remote(
        &mut self,
        heads: impl IntoIterator<Item = (EntryId, crate::Head, bool)>,
    ) -> Result<(), Error> {
        let mut entries = BTreeMap::new();
        let mut names = BTreeMap::new();
        for (entry, head, same_root) in heads {
            let next = self.scheduler.project(
                entry,
                Event::Remote {
                    entry,
                    head,
                    same_root,
                },
            )?;
            if entries.insert(entry, next).is_some() {
                return Err(Error::DuplicateEntry);
            }
            names.insert(entry, next.remote().content);
        }
        self.remote.replace(&names)?;
        self.scheduler.projected(entries);
        Ok(())
    }

    /// Freeze the selected commands and their dependencies together. Persist
    /// the scheduler snapshot before releasing the batch. Missing quotes or
    /// conflict bindings keep just the affected operations waiting.
    pub fn plan(
        &mut self,
        now: u64,
        limits: Limits,
        quotes: &BTreeMap<Token, Quote>,
        copies: &BTreeMap<Token, Capture>,
    ) -> Result<Batch, Error> {
        self.scheduler.admit(&Frame {
            now,
            limits,
            local: &self.local,
            remote: &self.remote,
            copies,
            quotes,
        })
    }

    /// Retry a blocked install by relocating an unsent local claimant, or
    /// retaining a new file at a moved source. Never redirect a running
    /// command. Recheck both bindings and obtain fresh quotes on the next
    /// round instead of releasing a worker with stale reservations.
    pub fn reroute(&mut self, token: Token, wait: Wait, spare: PathId) -> Result<bool, Error> {
        let Wait::Path(Blocked::Occupied(other)) = wait else {
            return Ok(false);
        };
        let incoming = self
            .scheduler
            .entry(token.entry)
            .ok_or(Error::UnknownEntry)?;
        let Some(occupant) = self.scheduler.entry(other) else {
            return Ok(false);
        };
        if !incoming
            .active()
            .is_some_and(|e| e.token == token && matches!(e.action, Action::Install(_)))
            || self.scheduler.running().any(|job| {
                job.resources.entries.contains(&token.entry)
                    || job.resources.entries.contains(&other)
            })
        {
            return Ok(false);
        }
        let Some(route) = self.local.resolve(&self.remote, incoming, occupant, spare) else {
            return Ok(false);
        };
        self.scheduler
            .observe(route.token().entry, Event::Reroute(route))?;
        Ok(true)
    }
}
