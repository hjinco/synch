//! Exact stage demand for the scheduler and its adaptive controllers.
//! No callback may observe the queue between removal and counter updates.
use super::{
    ResourceUsage, Stage, Waiter,
    admission::{Slot, State},
    schedule::Descriptor,
};
use std::{collections::VecDeque, rc::Rc};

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
    fn counter(&mut self, request: &Descriptor) -> &mut u64 {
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
#[derive(Default)]
pub(super) struct Waiting {
    entries: VecDeque<Waiter>,
    all: Stages,
    without_bulk_bytes: Stages,
}

impl Waiting {
    pub(super) fn len(&self) -> usize {
        self.entries.len()
    }

    pub(super) fn is_empty(&self) -> bool {
        self.entries.is_empty()
    }

    pub(super) fn demand(&self) -> ResourceUsage {
        self.all.demand()
    }

    pub(super) fn front(&self) -> Option<&Descriptor> {
        self.entries.front().map(|w| &w.request)
    }

    pub(super) fn request(&self, index: usize) -> &Descriptor {
        &self.entries[index].request
    }

    pub(super) fn push(&mut self, waiter: Waiter) {
        let request = &waiter.request;
        *self.all.counter(request) += 1;
        if !request.needs_bulk_bytes() {
            *self.without_bulk_bytes.counter(request) += 1;
        }
        self.entries.push_back(waiter);
    }

    pub(super) fn remove(&mut self, index: usize) -> Waiter {
        let waiter = self.entries.remove(index).unwrap();
        let request = &waiter.request;
        *self.all.counter(request) -= 1;
        if !request.needs_bulk_bytes() {
            *self.without_bulk_bytes.counter(request) -= 1;
        }
        waiter
    }

    pub(super) fn remove_slot(&mut self, slot: &Slot) {
        let index = self
            .entries
            .iter()
            .position(|w| Rc::ptr_eq(&w.slot, slot))
            .expect("waiting slot must still be queued");
        self.remove(index);
    }

    pub(super) fn discard_released(&mut self) {
        self.entries.retain(|waiter| {
            if !matches!(*waiter.slot.borrow(), State::Released) {
                return true;
            }
            *self.all.counter(&waiter.request) -= 1;
            if !waiter.request.needs_bulk_bytes() {
                *self.without_bulk_bytes.counter(&waiter.request) -= 1;
            }
            false
        });
    }

    pub(super) fn drain(&mut self) -> impl Iterator<Item = Waiter> + '_ {
        self.all = Stages::default();
        self.without_bulk_bytes = Stages::default();
        self.entries.drain(..)
    }

    pub(super) fn requests(&self) -> impl Iterator<Item = &Descriptor> {
        self.entries.iter().map(|w| &w.request)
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
