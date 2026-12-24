//! Bounded streaming admissions. The indexed store supplies work in order
//! and retains the durable journals. Only the current deliveries live here.
//! All callbacks, including wakes without a completion, enter one owner.
use crate::{EntryId, Token};
use alloc::collections::BTreeMap;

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
pub enum Slot {
    Regular,
    /// One extra foreground offer can reach protected capacity even when
    /// bulk work fills the window. Byte and transfer limits still apply.
    SaveOnly,
}

impl Slot {
    pub fn accepts(self, save: bool) -> bool {
        self == Self::Regular || save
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

/// Scoped to one window. The adapter joins the workers before releasing
/// its path claims. No callback is delivered to a later window.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Delivery(Token);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Error {
    NoOffer,
    Busy,
    NotForeground,
    Exhausted,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Window {
    initial: usize,
    saves: bool,
    sequence: u64,
    active: BTreeMap<EntryId, Delivery>,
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
            sequence: 0,
            active: BTreeMap::new(),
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
            && (queued || !self.active.is_empty() || self.saves)
        {
            if self.active.len() < width {
                self.offer = Some(Slot::Regular);
            } else if self.saves && capacity.preparation.is_some() && self.foreground.is_none() {
                self.offer = Some(Slot::SaveOnly);
            }
            if let Some(slot) = self.offer {
                return Next::Offer(slot);
            }
        }
        if !self.active.is_empty() {
            Next::Poll
        } else if self.flush {
            Next::Flush
        } else if queued && !self.stopped && width == 0 {
            Next::NoCapacity
        } else {
            Next::Done
        }
    }

    /// Issue at most one worker per identity, even across page refills.
    pub fn admit(&mut self, entry: EntryId, save: bool) -> Result<Delivery, Error> {
        let slot = self.offer.take().ok_or(Error::NoOffer)?;
        if !slot.accepts(save) {
            return Err(Error::NotForeground);
        }
        if self.active.contains_key(&entry) {
            return Err(Error::Busy);
        }
        self.sequence = self.sequence.checked_add(1).ok_or(Error::Exhausted)?;
        let delivery = Delivery(Token {
            entry,
            sequence: self.sequence,
        });
        self.active.insert(entry, delivery);
        if slot == Slot::SaveOnly {
            self.foreground = Some(delivery);
        }
        Ok(delivery)
    }

    pub fn decline(&mut self) {
        self.offer = None;
        self.probing = false;
    }

    pub fn stop(&mut self) {
        self.stopped = true;
        self.decline();
    }

    pub fn wake(&mut self) {
        self.probing = true;
    }

    /// Return false for an obsolete or duplicate delivery. It cannot release
    /// a successor's slot, publish progress, or advance the durable cursor.
    pub fn complete(&mut self, delivery: Delivery) -> bool {
        let entry = delivery.0.entry;
        if self.active.get(&entry) != Some(&delivery) {
            return false;
        }
        self.active.remove(&entry);
        if self.foreground == Some(delivery) {
            self.foreground = None;
        }
        self.wake();
        true
    }

    pub fn request_flush(&mut self) {
        self.flush = true;
    }

    pub fn flushed(&mut self) {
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
