//! Exact stage demand for the scheduling policy and its controllers.
//! A ticket belongs to the caller. The queue never runs or wakes it.
use super::{Class, Descriptor, ResourceUsage, Stage, Waiter};
use std::{
    collections::VecDeque,
    rc::{Rc, Weak},
};

/// Counts for the exact permit combinations. A read-and-hash needs both
/// permits and only bulk HTTP must leave a slot available for notes.
#[derive(Default)]
struct Stages {
    unstaged: u64,
    cpu: u64,
    disk: u64,
    read_and_hash: u64,
    http: u64,
    bulk_http: u64,
}

impl Stages {
    fn counter(&mut self, request: &Descriptor<impl Class>) -> &mut u64 {
        match request.work.map(|work| work.stage) {
            None => &mut self.unstaged,
            Some(Stage::Cpu) => &mut self.cpu,
            Some(Stage::Disk) => &mut self.disk,
            Some(Stage::ReadAndHash) => &mut self.read_and_hash,
            Some(Stage::Http) if request.policy.bulk() => &mut self.bulk_http,
            Some(Stage::Http) => &mut self.http,
        }
    }

    fn demand(&self) -> ResourceUsage {
        ResourceUsage {
            cpu: self.cpu + self.read_and_hash,
            disk: self.disk + self.read_and_hash,
            http: self.http + self.bulk_http,
            bulk_http: self.bulk_http,
        }
    }
}

/// Sample demand on completion without walking the queue. Keep a separate
/// count of the jobs that can still run when an aged job reserves bulk bytes.
pub struct Waiting<P, T> {
    entries: VecDeque<Waiter<P, T>>,
    heads: super::heads::Heads,
    all: Stages,
    without_bulk_bytes: Stages,
}

impl<P, T> Default for Waiting<P, T> {
    fn default() -> Self {
        Self {
            entries: VecDeque::new(),
            heads: Default::default(),
            all: Stages::default(),
            without_bulk_bytes: Stages::default(),
        }
    }
}

impl<P: Class, T> Waiting<P, T> {
    pub fn len(&self) -> usize {
        self.entries.len()
    }

    pub fn is_empty(&self) -> bool {
        self.entries.is_empty()
    }

    pub fn demand(&self) -> ResourceUsage {
        self.all.demand()
    }

    pub fn front(&self) -> Option<&Descriptor<P>> {
        self.entries.front().map(|w| &w.request)
    }

    pub fn request(&self, index: usize) -> &Descriptor<P> {
        &self.entries[index].request
    }

    pub fn push(&mut self, waiter: Waiter<P, T>) {
        let request = &waiter.request;
        *self.all.counter(request) += 1;
        if !request.needs_bulk_bytes() {
            *self.without_bulk_bytes.counter(request) += 1;
        }
        self.entries.push_back(waiter);
        self.heads.pushed(&self.entries);
    }

    pub fn remove(&mut self, index: usize) -> Waiter<P, T> {
        let waiter = self.entries.remove(index).unwrap();
        self.heads.removed(&self.entries, index, &waiter.request);
        let request = &waiter.request;
        *self.all.counter(request) -= 1;
        if !request.needs_bulk_bytes() {
            *self.without_bulk_bytes.counter(request) -= 1;
        }
        waiter
    }

    pub fn remove_slot(&mut self, matches: impl Fn(&T) -> bool) {
        let index = self
            .entries
            .iter()
            .position(|w| matches(&w.slot))
            .expect("waiting slot must still be queued");
        self.remove(index);
    }

    pub fn discard_released(&mut self, released: impl Fn(&T) -> bool) {
        self.entries.retain(|waiter| {
            if !released(&waiter.slot) {
                return true;
            }
            *self.all.counter(&waiter.request) -= 1;
            if !waiter.request.needs_bulk_bytes() {
                *self.without_bulk_bytes.counter(&waiter.request) -= 1;
            }
            false
        });
        self.heads.rebuild(&self.entries);
    }

    pub fn drain(&mut self) -> impl Iterator<Item = Waiter<P, T>> + '_ {
        self.heads = Default::default();
        self.all = Stages::default();
        self.without_bulk_bytes = Stages::default();
        self.entries.drain(..)
    }

    pub(super) fn indices(&self, filtered: bool) -> impl Iterator<Item = usize> + '_ {
        self.heads.indices(self.len(), filtered)
    }

    #[cfg(test)]
    pub(super) fn disable_index(&mut self) {
        self.heads = Default::default();
    }

    /// A negative result proves every remaining job is blocked. The full
    /// selector still checks byte limits, fairness and whole-file barriers.
    pub(super) fn can_start(
        &self,
        permits: ResourceUsage,
        protected_only: bool,
        preserve_pair: bool,
    ) -> bool {
        let cpu = !preserve_pair && permits.cpu > 0;
        let disk = !preserve_pair && permits.disk > 0;
        let q = if protected_only {
            &self.without_bulk_bytes
        } else {
            &self.all
        };
        q.unstaged > 0
            || (cpu && q.cpu > 0)
            || (disk && q.disk > 0)
            || (cpu && disk && q.read_and_hash > 0)
            || (permits.http > 0 && (q.http > 0 || q.bulk_http > 0 && permits.bulk_http > 0))
    }
}

/// The payload-free descriptor stays at the producer when lookahead is
/// full. Rank these offers by the same policy as admitted descriptors.
/// No lease, stage permit, host call or buffer is created while parked.
pub struct Producers<P>(VecDeque<Weak<Descriptor<P>>>);

impl<P> Default for Producers<P> {
    fn default() -> Self {
        Self(VecDeque::new())
    }
}

impl<P: Class> Producers<P> {
    pub fn is_empty(&self) -> bool {
        self.0.is_empty()
    }

    pub(super) fn offers(&self) -> impl Iterator<Item = Rc<Descriptor<P>>> + '_ {
        self.0.iter().filter_map(Weak::upgrade)
    }

    pub fn park(&mut self, request: Descriptor<P>) -> Rc<Descriptor<P>> {
        let turn = Rc::new(request);
        self.0.push_back(Rc::downgrade(&turn));
        turn
    }

    pub fn allows(
        &self,
        selector: &super::Selector,
        candidate: &Descriptor<P>,
        turn: Option<&Rc<Descriptor<P>>>,
        free: u64,
        competing: impl Fn(&Descriptor<P>) -> bool,
    ) -> bool {
        if free == 0 {
            return false;
        }
        if (self.0.len() as u64) < free {
            return true;
        }
        // The index only breaks exact ties. Equal ranks beat a new
        // candidate until we reach its own turn, never afterwards.
        let mut rank = selector.rank(candidate, self.0.len());
        let mut available = free;
        for (i, weak) in self.0.iter().enumerate() {
            if turn.is_some_and(|t| weak.as_ptr() == Rc::as_ptr(t)) {
                rank.index = i;
                continue;
            }
            if let Some(other) = weak.upgrade()
                && selector.rank(&other, i) < rank
                && competing(&other)
            {
                available -= 1;
                if available == 0 {
                    return false;
                }
            }
        }
        true
    }

    fn position(&self, turn: &Rc<Descriptor<P>>) -> Option<usize> {
        self.0
            .iter()
            .position(|weak| weak.as_ptr() == Rc::as_ptr(turn))
    }

    pub fn depart(&mut self, turn: &Rc<Descriptor<P>>) -> bool {
        let Some(index) = self.position(turn) else {
            return false;
        };
        self.0.remove(index);
        true
    }

    pub fn cancel(&mut self, session: super::Session) {
        self.0
            .retain(|weak| weak.upgrade().is_some_and(|offer| offer.session != session));
    }
}
