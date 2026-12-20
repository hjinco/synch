//! Queue before the first poll. Only fixed profiles select work out of order.
use super::{
    Budget, Hold, Kind, Mode, Policy, Stage, Waiter, Work,
    schedule::{Descriptor, ResourceUsage},
};
use std::{
    cell::{Cell, RefCell},
    future::poll_fn,
    rc::Rc,
    task::{Poll, Waker},
};

pub type SharedBudget<K, V> = Rc<RefCell<Budget<K, V>>>;
pub(super) type Slot = Rc<RefCell<State>>;

pub(super) enum State {
    Waiting(Option<Waker>),
    Active { size: f64, retained: f64 },
    Released,
}

impl<K: PartialEq, V> Budget<K, V> {
    pub fn request(
        budget: &SharedBudget<K, V>,
        bytes: f64,
        policy: Policy,
    ) -> Result<impl Future<Output = Option<Rc<Lease<K, V>>>> + use<K, V>, &'static str> {
        let lease = Self::enqueue(budget, bytes, policy, None, Kind::Standalone)?
            .expect("unlimited byte requests");
        Ok(async move { lease.ready().await.then_some(lease) })
    }

    /// Non-blocking incremental bulk reservation for speculative/pipelined slots.
    /// Never waits, never jumps ahead of byte or exclusive waiters, and returns
    /// `Ok(None)` when the budget cannot immediately grant the extra bytes.
    pub(super) fn try_allocate_bulk(
        budget: &SharedBudget<K, V>,
        bytes: u64,
    ) -> Option<Rc<Lease<K, V>>> {
        let mut ledger = budget.borrow_mut();
        let bytes = ledger.validate_request(bytes as f64, Policy::Bulk).ok()?;
        if ledger.mode == Mode::Exclusive
            || ledger
                .waiting
                .iter()
                .any(|w| w.request.bytes > 0. || w.request.policy == Policy::Exclusive)
        {
            return None;
        }
        if !ledger.allocate(bytes, Policy::Bulk, Kind::Standalone) {
            return None;
        }
        let slot = Rc::new(RefCell::new(State::Active {
            size: bytes,
            retained: 0.,
        }));
        drop(ledger);
        Some(Rc::new(Lease {
            budget: budget.clone(),
            slot,
            policy: Policy::Bulk,
            payload: false,
            stage: Cell::new(None),
            pins: Cell::default(),
            released: Cell::default(),
        }))
    }

    fn select(&self, candidate: Option<&Descriptor>) -> Option<usize> {
        self.fixed.as_ref().unwrap().select(
            self.waiting.iter().map(|w| &w.request).chain(candidate),
            self.reserved,
            self.bulk_reserved,
            self.active == 0,
            self.mode == Mode::Exclusive,
        )
    }

    // A full lookahead still allows an immediate grant. Use the same
    // eligibility and priority rules for a parked producer and an offer.
    pub(super) fn can_enqueue(&self, candidate: &Descriptor) -> bool {
        let schedule = self.fixed.as_ref().unwrap();
        schedule.flow.room(schedule.targets)
            || self.select(Some(candidate)) == Some(self.waiting.len())
    }

    pub(super) fn enqueue(
        budget: &SharedBudget<K, V>,
        bytes: f64,
        policy: Policy,
        work: Option<Work>,
        kind: Kind,
    ) -> Result<Option<Rc<Lease<K, V>>>, &'static str> {
        let mut ledger = budget.borrow_mut();
        let bytes = ledger.validate_request(bytes, policy)?;
        let payload = kind == Kind::Payload;
        let slot = Rc::new(RefCell::new(State::Waiting(None)));
        let wake = if ledger.fixed.is_none()
            && ledger.waiting.is_empty()
            && policy != Policy::Exclusive
            && ledger.allocate(bytes, policy, kind)
        {
            // Keep the uncontended production path out of the descriptor queue.
            slot.replace(State::Active {
                size: bytes,
                retained: 0.,
            });
            Vec::new()
        } else {
            let arrival = ledger.fixed.as_ref().map_or(0, |schedule| schedule.grants);
            let candidate = Descriptor {
                bytes,
                policy,
                work,
                kind,
                arrival,
            };
            if payload {
                if !ledger.can_enqueue(&candidate) {
                    return Ok(None);
                }
                ledger.fixed.as_mut().unwrap().flow.usage.waiting += 1;
            }
            ledger.waiting.push_back(Waiter {
                request: candidate,
                slot: slot.clone(),
            });
            if ledger.fixed.is_some() || policy == Policy::Exclusive {
                ledger.grant_waiters()
            } else {
                Vec::new()
            }
        };
        if matches!(*slot.borrow(), State::Waiting(_)) {
            let pending = ledger.pending();
            if let Some(metrics) = &mut ledger.metrics {
                metrics.waits = metrics.waits.saturating_add(1);
                metrics.peak_pending = metrics.peak_pending.max(pending);
            }
            if payload {
                ledger.record_schedule();
            }
        }
        drop(ledger);
        let lease = Rc::new(Lease {
            budget: budget.clone(),
            slot,
            policy,
            payload,
            stage: Cell::new(work.map(|w| w.stage)),
            pins: Cell::default(),
            released: Cell::default(),
        });
        for waker in wake {
            waker.wake();
        }
        Ok(Some(lease))
    }

    fn allocate(&mut self, bytes: f64, policy: Policy, kind: Kind) -> bool {
        // Even a zero-byte holder can own a worker or grow a legacy grant.
        // A continuation borrows a permit under its existing payload.
        if kind == Kind::Continuation {
            debug_assert!(self.active > 0 && bytes == 0.);
        } else if policy == Policy::Exclusive {
            if self.active != 0 {
                return false;
            }
            self.mode = Mode::Exclusive;
            self.reserved = bytes;
        } else {
            let mode = if policy == Policy::LegacyV2 {
                Mode::Legacy
            } else {
                Mode::Bounded
            };
            if (self.active != 0 && self.mode != mode) || !self.charge(bytes, policy) {
                return false;
            }
            self.mode = mode;
        }
        self.active += 1;
        self.record_charge();
        if let Some(metrics) = &mut self.metrics {
            metrics.grants = metrics.grants.saturating_add(1);
        }
        true
    }

    fn charge(&mut self, bytes: f64, policy: Policy) -> bool {
        if policy == Policy::Bulk && bytes > self.bulk_limit() - self.bulk_reserved {
            return false;
        }
        if !self.make_room(bytes) && (self.active != 0 || policy != Policy::LegacyV2) {
            return false;
        }
        self.reserved += bytes;
        if policy == Policy::Bulk {
            self.bulk_reserved += bytes;
        }
        true
    }

    pub(super) fn drain(&mut self) -> Vec<Waker> {
        let mut wake = self.grant_waiters();
        if let Some(schedule) = &mut self.fixed {
            schedule.flow.notify_space(&mut wake);
        }
        wake
    }

    fn grant_waiters(&mut self) -> Vec<Waker> {
        let mut wake = Vec::new();
        while let Some(head) = self.waiting.front() {
            if head.request.policy == Policy::Exclusive {
                self.evict_all();
            }
            let index = if self.fixed.is_some() {
                let Some(index) = self.select(None) else {
                    break;
                };
                index
            } else {
                0
            };
            let request = &self.waiting[index].request;
            if !self.allocate(request.bytes, request.policy, request.kind) {
                break;
            }
            let Waiter { request, slot } = self.waiting.remove(index).unwrap();
            if let Some(schedule) = &mut self.fixed {
                schedule.admit(&request);
                self.record_schedule();
            }
            let bytes = request.bytes;
            if let State::Waiting(Some(waker)) = slot.replace(State::Active {
                size: bytes,
                retained: 0.0,
            }) {
                wake.push(waker);
            }
        }
        wake
    }

    pub fn cancel_pending(budget: &SharedBudget<K, V>) {
        let wake = {
            let mut budget = budget.borrow_mut();
            budget.caches.clear();
            let pending = budget.pending();
            budget.record_cancellations(pending);
            let mut wake = budget
                .waiting
                .drain(..)
                .filter_map(|w| match w.slot.replace(State::Released) {
                    State::Waiting(waker) => waker,
                    _ => unreachable!("only waiting slots are queued"),
                })
                .collect::<Vec<_>>();
            if let Some(schedule) = &mut budget.fixed {
                schedule.flow.usage.waiting = 0;
                schedule.flow.notify_all(&mut wake);
            }
            wake
        };
        for waker in wake {
            waker.wake();
        }
    }
}

/// Explicit release invalidates all references. Dropping the last one also
/// releases the bytes, including when an admitted future is cancelled.
pub struct Lease<K: PartialEq, V> {
    budget: SharedBudget<K, V>,
    slot: Slot,
    pub(super) policy: Policy,
    pub(super) payload: bool,
    stage: Cell<Option<Stage>>,
    pins: Cell<usize>,
    released: Cell<bool>,
}

impl<K: PartialEq, V> Lease<K, V> {
    pub(super) async fn ready(&self) -> bool {
        poll_fn(|cx| match &mut *self.slot.borrow_mut() {
            State::Waiting(waker) => {
                *waker = Some(cx.waker().clone());
                Poll::Pending
            }
            State::Active { .. } => Poll::Ready(true),
            State::Released => Poll::Ready(false),
        })
        .await
    }

    /// Grow to a total size without jumping the queue or disturbing caches
    /// when the other active grants leave too little room.
    pub fn try_grow_to(&self, total: u64) -> Result<bool, &'static str> {
        if self.released.get() {
            return Err("Content reservation was released.");
        }
        let mut state = self.slot.borrow_mut();
        let State::Active { size, .. } = &mut *state else {
            return Err("Content reservation was released.");
        };
        let mut budget = self.budget.borrow_mut();
        if self.policy == Policy::LegacyV2 {
            return Err("Explicit growth requires a bounded reservation.");
        }
        let total = budget.validate_request(total as f64, self.policy)?;
        if total <= *size {
            return Ok(true);
        }
        if self.policy == Policy::Exclusive {
            return Err("Release and reprice the whole file before growing.");
        }
        let extra = total - *size;
        if !budget.waiting.is_empty() || extra > budget.limit - budget.reserved {
            return Ok(false);
        }
        if !budget.charge(extra, self.policy) {
            return Ok(false);
        }
        budget.record_charge();
        *size = total;
        Ok(true)
    }

    pub fn retain(&self, bytes: f64) -> Result<(), &'static str> {
        if self.released.get() {
            return Err("Content reservation was released.");
        }
        let mut state = self.slot.borrow_mut();
        let State::Active { size, retained } = &mut *state else {
            return Err("Content reservation was released.");
        };
        if !(0.0..=sync_platform::MAX_SAFE_INTEGER as f64).contains(&bytes) || bytes.fract() != 0.0
        {
            return Err("Invalid retained byte count.");
        }
        let mut budget = self.budget.borrow_mut();
        if self.policy != Policy::LegacyV2 && bytes > *size - *retained {
            return Err("Retained bytes exceed the bounded reservation.");
        }
        *retained += bytes;
        budget.retained += bytes;
        let total = budget.retained;
        if let Some(metrics) = &mut budget.metrics {
            metrics.peak_retained = metrics.peak_retained.max(total);
        }
        if *retained > *size {
            // A running operation must never wait for its own buffers.
            budget.reserved += *retained - *size;
            *size = *retained;
            budget.make_room(0.0);
            budget.record_charge();
        }
        Ok(())
    }

    pub(super) fn pin(&self, bytes: u64) -> Result<(), &'static str> {
        self.retain(bytes as f64)?;
        self.pins.set(self.pins.get() + 1);
        Ok(())
    }

    pub(super) fn unpin(&self, bytes: u64) {
        if let State::Active { retained, .. } = &mut *self.slot.borrow_mut() {
            *retained -= bytes as f64;
            self.budget.borrow_mut().retained -= bytes as f64;
        }
        self.pins.set(self.pins.get() - 1);
        if self.released.get() && self.pins.get() == 0 {
            self.finish();
        }
    }

    pub fn release(&self) {
        self.released.set(true);
        if self.pins.get() == 0 {
            self.finish();
        }
    }

    fn return_permits(&self, budget: &mut Budget<K, V>) {
        if let Some(stage) = self.stage.take() {
            let cost = ResourceUsage::for_stage(Some(stage), self.policy);
            budget.fixed.as_mut().unwrap().used.release(cost);
        }
    }

    pub(super) fn end_stage(self: &Rc<Self>, payload: Hold) {
        // The payload may be a different lease. Return the permit before
        // dropping its last pin, but let that drop run the first drain.
        self.return_permits(&mut self.budget.borrow_mut());
        drop(payload);
        // If this is also the last buffer owner, release bytes and slots
        // together. Choosing work between the two would see a false shortage.
        if Rc::strong_count(self) == 1 || (self.released.get() && self.pins.get() == 1) {
            return;
        }
        let wake = {
            let mut budget = self.budget.borrow_mut();
            budget.drain()
        };
        for waker in wake {
            waker.wake();
        }
    }

    /// Revoke an unclaimed grant or remove a waiter. The caller drains
    /// once after revoking the entire session generation.
    pub(super) fn reclaim(&self, budget: &mut Budget<K, V>) -> Option<Waker> {
        match self.slot.replace(State::Released) {
            State::Active { size, retained } => {
                self.return_permits(budget);
                if self.payload {
                    budget.fixed.as_mut().unwrap().flow.release(self.policy);
                }
                budget.active -= 1;
                budget.reserved -= size;
                if self.policy == Policy::Bulk {
                    budget.bulk_reserved -= size;
                }
                budget.retained -= retained;
                if budget.active == 0 {
                    // Legacy overages may have accumulated rounding residue.
                    budget.reserved = 0.;
                    budget.retained = 0.;
                    budget.mode = Mode::Bounded;
                }
                None
            }
            State::Waiting(waker) => {
                if self.payload {
                    budget.fixed.as_mut().unwrap().flow.usage.waiting -= 1;
                }
                budget.waiting.retain(|w| !Rc::ptr_eq(&w.slot, &self.slot));
                budget.record_cancellations(1);
                waker
            }
            State::Released => None,
        }
    }

    fn finish(&self) {
        if matches!(*self.slot.borrow(), State::Released) {
            return;
        }
        let wake = {
            let mut budget = self.budget.borrow_mut();
            self.reclaim(&mut budget);
            budget.drain()
        };
        // Publish every grant and end the borrow before waking a reentrant executor.
        for waker in wake {
            waker.wake();
        }
    }
}

impl<K: PartialEq, V> Drop for Lease<K, V> {
    fn drop(&mut self) {
        self.release();
    }
}
