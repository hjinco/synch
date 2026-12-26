//! File admission for the indexed push and pull drivers.
//! An offer only decides when to probe. The core rechecks the actual job
//! and owns all entry and namespace claims until completion.
use super::push::Slot;
use sync_core::{
    EntryId,
    planner::execution::{Command, Input},
    scheduler::window::{Deliveries, Delivery, Error as ClaimError},
};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Error {
    NoOffer,
    NotForeground,
    Claim(ClaimError),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Capacity {
    /// A static host uses the initial group size.
    pub preparation: Option<usize>,
    /// Metadata waiting on a shared commit no longer holds a payload slot.
    pub committing: usize,
}

impl Capacity {
    fn width(self, initial: usize) -> usize {
        self.preparation
            .unwrap_or(initial)
            .saturating_add(self.committing)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Next {
    Offer(Slot),
    Poll,
    Flush,
    /// There is work but no admitted worker can wake this window.
    NoCapacity,
    Done,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Pending {
    Wait,
    Recheck,
    Flush,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Window {
    initial: usize,
    saves: bool,
    deliveries: Deliveries,
    blocked: bool,
    foreground: Option<Delivery>,
    offer: Option<Slot>,
    probing: bool,
    stopped: bool,
    flush: bool,
}

impl Window {
    pub fn new(initial: usize, saves: bool) -> Self {
        Self {
            initial,
            saves,
            deliveries: Deliveries::default(),
            blocked: false,
            foreground: None,
            offer: None,
            probing: true,
            stopped: false,
            flush: false,
        }
    }

    /// Allow one final probe after the last receipt. The corresponding
    /// conditional write may have exposed a save on that same entry.
    pub fn next(&mut self, capacity: Capacity, queued: bool) -> Next {
        self.offer = None;
        let width = capacity.width(self.initial);
        if self.probing
            && !self.stopped
            && width > 0
            && (queued || !self.deliveries.is_empty() || self.saves)
        {
            if self.deliveries.len() < width {
                self.offer = Some(Slot::Regular);
            } else if self.saves && capacity.preparation.is_some() && self.foreground.is_none() {
                self.offer = Some(Slot::SaveOnly);
            }
            if let Some(slot) = self.offer {
                return Next::Offer(slot);
            }
        }
        if !self.deliveries.is_empty() {
            Next::Poll
        } else if self.flush {
            Next::Flush
        } else if queued && !self.stopped && width == 0 {
            Next::NoCapacity
        } else {
            Next::Done
        }
    }

    fn reserve(
        &mut self,
        entry: EntryId,
        save: bool,
        input: Input<'_>,
        paths: Vec<String>,
    ) -> Result<(Delivery, Command), Error> {
        let slot = self.offer.ok_or(Error::NoOffer)?;
        if !slot.accepts(save) {
            self.offer = None;
            return Err(Error::NotForeground);
        }
        let result = self.deliveries.authorize(entry, input, paths);
        // An invalid projection issues no delivery and consumes no offer.
        if !matches!(result, Err(ClaimError::InvalidJournal)) {
            self.offer = None;
        }
        let (delivery, command) = result.map_err(Error::Claim)?;
        if slot == Slot::SaveOnly {
            self.foreground = Some(delivery);
        }
        Ok((delivery, command))
    }

    fn decline(&mut self) {
        self.offer = None;
        self.probing = false;
    }

    fn blocked(&mut self) {
        self.decline();
        self.blocked = true;
    }

    /// A queued peer waiting for a claimed path cannot fill a batch.
    /// Drain the active tail to let it release the claim.
    pub fn flush_tail(&self, queued: bool) -> bool {
        self.blocked || self.stopped || !queued
    }

    /// A lone worker with no eligible successor cannot share a request.
    /// Skip the collector for this poll, then reconsider after any wake.
    pub fn solitary(&self, queued: bool) -> bool {
        self.deliveries.len() == 1 && self.flush_tail(queued)
    }

    fn stop(&mut self) {
        self.stopped = true;
        self.decline();
    }

    fn wake(&mut self) {
        self.probing = true;
    }

    /// Return false for an obsolete or duplicate delivery. It cannot release
    /// a successor's slot, publish progress, or advance the durable cursor.
    fn complete(&mut self, delivery: Delivery) -> bool {
        if !self.deliveries.complete(delivery) {
            return false;
        }
        self.blocked = false;
        if self.foreground == Some(delivery) {
            self.foreground = None;
        }
        self.wake();
        true
    }

    fn request_flush(&mut self) {
        self.flush = true;
    }

    fn flushed(&mut self) {
        self.flush = false;
        self.wake();
    }

    /// Recheck completed publications once no immediately ready worker
    /// remains. A peer joining a batch can also release a slot without
    /// completing, so a capacity increase must wake a queued job.
    pub fn pending(&self, before: Capacity, after: Capacity, queued: bool) -> Pending {
        if self.flush {
            Pending::Flush
        } else if !self.stopped && queued && after.width(self.initial) > before.width(self.initial)
        {
            Pending::Recheck
        } else {
            Pending::Wait
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Event {
    Wake,
    Flushed,
    Finished(Delivery),
    Stop,
    RequestFlush,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Update {
    Continue,
    /// Only this event authorizes progress, cursor updates or a refill
    /// based on the completed result.
    Accept,
}

/// The host polls workers and delivers their results one at a time. Slots
/// can change while a metadata batch is waiting for the server.
impl Window {
    pub fn observe(&mut self, event: Event) -> Update {
        match event {
            Event::Wake => self.wake(),
            Event::Stop => self.stop(),
            Event::Flushed => self.flushed(),
            Event::RequestFlush => self.request_flush(),
            Event::Finished(delivery) => {
                if self.complete(delivery) {
                    return Update::Accept;
                }
            }
        }
        Update::Continue
    }

    /// The offered job can change during save promotion. Validate the final
    /// snapshot before reserving an entry. A failed projection consumes no
    /// slot and cannot deliver a command.
    pub fn dispatch(
        &mut self,
        entry: EntryId,
        save: bool,
        input: Input<'_>,
        paths: Vec<String>,
    ) -> Result<Option<(Delivery, Command)>, Error> {
        match self.reserve(entry, save, input, paths) {
            Ok(grant) => Ok(Some(grant)),
            Err(Error::Claim(ClaimError::Busy)) => {
                self.blocked();
                Ok(None)
            }
            Err(error) => Err(error),
        }
    }

    pub fn offered(&mut self, slot: Slot, save: Option<bool>, stopped: bool) -> bool {
        if stopped || !save.is_some_and(|interactive| slot.accepts(interactive)) {
            self.decline();
            return false;
        }
        true
    }
}

#[cfg(test)]
mod tests;
