//! Admit one complete rename cycle under the reservation already acquired
//! for sequential capture and verification. The host stores the authenticated
//! target rows together, and releases the move command only after that CAS.
use super::Planner;
use crate::{
    Action, EntryId, Event, File, Method, Outcome,
    namespace::Side,
    scheduler::{Batch, Command, Error, Limits, Quote, Scheduler},
};
use alloc::collections::{BTreeMap, BTreeSet};

#[must_use]
pub struct Rotation {
    planner: Planner,
    batch: Batch,
}

#[must_use]
pub struct Issued {
    planner: Planner,
    command: Command,
}

impl Planner {
    pub fn rotation(self, members: usize, reservation: u64) -> Result<Rotation, Error> {
        self.admit_rotation(members, reservation, false)
    }

    fn admit_rotation(
        mut self,
        members: usize,
        reservation: u64,
        replay: bool,
    ) -> Result<Rotation, Error> {
        let mut quotes = BTreeMap::new();
        for effect in self.scheduler.ready() {
            let install = match (effect.action, replay) {
                (Action::Install(i), false) | (Action::RecoverInstall(i), true) => i,
                _ => return Err(Error::InvalidJournal),
            };
            if install.method != Method::Move || !install.same_root {
                return Err(Error::InvalidJournal);
            }
            // All members use the same buffer, one at a time.
            let bytes = if quotes.is_empty() { reservation } else { 0 };
            quotes.insert(
                effect.token,
                Quote {
                    bytes,
                    ..Quote::default()
                },
            );
        }
        if members < 2 || quotes.len() != members {
            return Err(Error::PartialCompletion);
        }
        let limits = Limits {
            workers: 1,
            transfers: 0,
            cpu: 0,
            bytes: reservation,
        };
        let batch = self.plan(0, limits, &quotes, &BTreeMap::new())?;
        {
            let mut running = self.scheduler.running();
            let command = running.next().ok_or(Error::InvalidJournal)?;
            let group = command.group.as_ref().ok_or(Error::InvalidJournal)?;
            if running.next().is_some()
                || !batch.waiting.is_empty()
                || group.side() != Side::Local
                || group.members().len() != members
                || command.resources.writes.len() != members
            {
                return Err(Error::PartialCompletion);
            }
        }
        Ok(Rotation {
            planner: self,
            batch,
        })
    }
}

impl Rotation {
    /// The vault stores the original rows and the complete set of authenticated
    /// targets atomically. Reconstruct that snapshot from the locked rows. The
    /// half-moved disk is evidence of progress, never the original namespace.
    pub fn restore(self) -> Result<Self, Error> {
        let mut planner = self.planner;
        let (members, bytes) = {
            let work = planner
                .scheduler
                .running()
                .next()
                .ok_or(Error::InvalidJournal)?;
            (work.effects.len(), work.cost.bytes)
        };
        planner.scheduler = Scheduler::restore(planner.scheduler.snapshot())?;
        planner.admit_rotation(members, bytes, true)
    }

    pub fn persisted(self) -> Issued {
        let command = self
            .batch
            .persisted()
            .pop()
            .expect("one admitted local rotation");
        Issued {
            planner: self.planner,
            command,
        }
    }
}

impl Issued {
    /// An interrupted or partially verified rotation cannot advance a base.
    /// Return just the edits that have to follow the remote name.
    pub fn verified(
        mut self,
        observed: &BTreeMap<EntryId, File>,
    ) -> Result<BTreeSet<EntryId>, Error> {
        let group = self.command.group.as_ref().ok_or(Error::InvalidJournal)?;
        if group.members().len() != observed.len() {
            return Err(Error::PartialCompletion);
        }
        let mut results = BTreeMap::new();
        for member in group.members() {
            let effect = member.effect;
            let (Action::Install(install) | Action::RecoverInstall(install)) = effect.action else {
                return Err(Error::InvalidJournal);
            };
            if observed.get(&effect.token.entry).copied() != install.output
                || install.output.is_none()
            {
                return Err(Error::PartialCompletion);
            }
            results.insert(effect.token, Outcome::Installed(install.journal));
        }
        self.planner.local.apply(group)?;
        self.planner
            .scheduler
            .complete(self.command.id(), &results)?;
        let mut follow_up = BTreeSet::new();
        for (&id, &file) in observed {
            let entry = self
                .planner
                .scheduler
                .entry(id)
                .ok_or(Error::UnknownEntry)?;
            let hash = entry.active().ok_or(Error::InvalidJournal)?;
            let next = entry.step(Event::Completed(hash.token, Outcome::Hashed(file)))?;
            match next.checkpoint().attempt {
                None => {}
                Some(Action::Seal(_)) => {
                    follow_up.insert(id);
                }
                _ => return Err(Error::InvalidJournal),
            }
        }
        Ok(follow_up)
    }
}
