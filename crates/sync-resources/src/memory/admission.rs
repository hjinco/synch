//! Queue before the first poll. Only scheduled budgets select work out of order.
use super::schedule::Turn;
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
        let lease = Self::enqueue(
            budget,
            bytes,
            policy,
            None,
            Kind::Standalone,
            Default::default(),
            None,
        )?
        .expect("unlimited byte requests");
        Ok(async move { lease.ready().await.then_some(lease) })
    }

    fn capacity(&self) -> sync_scheduler::ready::Capacity {
        self.schedule.as_ref().unwrap().capacity(
            self.reserved,
            self.bulk_reserved,
            self.active == 0,
            self.mode == Mode::Exclusive,
        )
    }

    // A full lookahead still allows an immediate grant. Use the same
    // eligibility and priority rules for a parked producer and an offer.
    pub(super) fn can_enqueue(&self, candidate: &Descriptor, turn: Option<&Turn>) -> bool {
        let schedule = self.schedule.as_ref().unwrap();
        let free = schedule
            .targets
            .lookahead
            .saturating_sub(schedule.flow.usage.waiting);
        if schedule
            .producers
            .allows(&schedule.selector, candidate, turn, free, |_| true)
        {
            return true;
        }
        let capacity = self.capacity();
        let immediate = schedule.selector.immediate(&self.waiting, capacity, |w| {
            schedule.flow.remaining(w, schedule.targets)
        });
        immediate(candidate)
            && schedule
                .producers
                .allows(&schedule.selector, candidate, turn, 1, |other| {
                    schedule.compete(candidate, other, capacity) && immediate(other)
                })
    }

    pub(super) fn enqueue(
        budget: &SharedBudget<K, V>,
        bytes: f64,
        policy: Policy,
        work: Option<Work>,
        kind: Kind,
        session: sync_scheduler::ready::Session,
        turn: Option<&Turn>,
    ) -> Result<Option<Rc<Lease<K, V>>>, &'static str> {
        let mut ledger = budget.borrow_mut();
        let bytes = ledger.validate_request(bytes, policy)?;
        let payload = kind == Kind::Payload;
        let slot = Rc::new(RefCell::new(State::Waiting(None)));
        let wake = if ledger.schedule.is_none()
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
            let arrival = ledger
                .schedule
                .as_ref()
                .map_or(0, |schedule| schedule.selector.clock());
            let candidate = Descriptor {
                session,
                bytes,
                policy,
                work,
                kind,
                arrival: turn.map_or(arrival, |turn| turn.arrival),
            };
            if payload {
                if !ledger.can_enqueue(&candidate, turn) {
                    return Ok(None);
                }
                ledger.schedule.as_mut().unwrap().flow.usage.waiting += 1;
            }
            ledger.waiting.push(Waiter {
                request: candidate,
                slot: slot.clone(),
            });
            if ledger.schedule.is_some() || policy == Policy::Exclusive {
                let mut wake = ledger.grant_waiters();
                // Even a grant on a different resource can rotate priority
                // among parked producers. Wake after publishing the new order.
                if let Some(schedule) = &mut ledger.schedule
                    && schedule.selector.clock() != arrival
                {
                    schedule.notify_space(&mut wake);
                }
                wake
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
        let lease = Lease::new(budget, slot, policy, payload, work.map(|w| w.stage));
        for waker in wake {
            waker.wake();
        }
        Ok(Some(lease))
    }

    /// An uncontested stage can borrow a permit from an active payload
    /// without allocating a waiting slot, a ticket or a second byte lease.
    pub(super) fn handoff(
        budget: &SharedBudget<K, V>,
        work: Work,
        policy: Policy,
        session: sync_scheduler::ready::Session,
        parent: &Hold,
    ) -> Option<Hold>
    where
        K: 'static,
        V: 'static,
    {
        let mut ledger = budget.borrow_mut();
        let schedule = ledger.schedule.as_ref()?;
        let next = Descriptor {
            session,
            policy,
            work: Some(work),
            kind: Kind::Continuation,
            bytes: work.bytes as f64,
            arrival: schedule.selector.clock(),
        };
        if !schedule
            .selector
            .handoff(&ledger.waiting, &schedule.producers, &next)
            || !schedule.permits_fit(&next)
            || !ledger.allocate(0., policy, Kind::Continuation)
        {
            return None;
        }
        ledger.schedule.as_mut().unwrap().admit(&next);
        ledger.record_schedule();
        if let Some(metrics) = &mut ledger.metrics {
            let stats = metrics.scheduling.get_or_insert_default();
            stats.handoffs = stats.handoffs.saturating_add(1);
        }
        Some(Hold::retain(Handoff {
            budget: budget.clone(),
            cost: next.cost(),
            payload: parent.clone(),
        }))
    }

    /// Speculation may use spare capacity only. Never enqueue a child behind
    /// work that might need the parent's bytes, or evict a cache on failure.
    /// The first actual stage will compete for a permit like any continuation.
    pub(super) fn try_block(
        budget: &SharedBudget<K, V>,
        bytes: u64,
        download_at: Option<f64>,
    ) -> Option<Rc<Lease<K, V>>> {
        let mut ledger = budget.borrow_mut();
        let schedule = ledger.schedule.as_ref()?;
        let size = bytes as f64;
        if bytes == 0
            || !ledger.waiting.is_empty()
            || !schedule.producers.is_empty()
            || ledger.mode != Mode::Bounded
            || schedule.flow.usage.bulk
                >= download_at.map_or(schedule.targets.blocks, |now| schedule.download_limit(now))
            || size > ledger.limit - ledger.reserved
            || !ledger.allocate(size, Policy::Bulk, Kind::Payload)
        {
            return None;
        }
        ledger.schedule.as_mut().unwrap().flow.acquire(Policy::Bulk);
        ledger.record_schedule();
        let slot = Rc::new(RefCell::new(State::Active { size, retained: 0. }));
        Some(Lease::new(budget, slot, Policy::Bulk, true, None))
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
        if let Some(schedule) = &mut self.schedule {
            schedule.notify_space(&mut wake);
        }
        wake
    }

    fn grant_waiters(&mut self) -> Vec<Waker> {
        let mut wake = Vec::new();
        while let Some(head) = self.waiting.front() {
            if head.policy == Policy::Exclusive {
                self.evict_all();
            }
            let index = if let Some(schedule) = &self.schedule {
                let capacity = self.capacity();
                let Some(index) = schedule.selector.grant(
                    &self.waiting,
                    &schedule.producers,
                    capacity,
                    |w| schedule.flow.remaining(w, schedule.targets),
                    |a, b| schedule.compete(a, b, capacity),
                ) else {
                    break;
                };
                index
            } else {
                0
            };
            let request = self.waiting.request(index);
            if self
                .schedule
                .as_ref()
                .is_some_and(|s| !s.permits_fit(request))
                || !self.allocate(request.bytes, request.policy, request.kind)
            {
                break;
            }
            let Waiter { request, slot } = self.waiting.remove(index);
            if let Some(schedule) = &mut self.schedule {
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
                .drain()
                .filter_map(|w| match w.slot.replace(State::Released) {
                    State::Waiting(waker) => waker,
                    _ => unreachable!("only waiting slots are queued"),
                })
                .collect::<Vec<_>>();
            if let Some(schedule) = &mut budget.schedule {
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

/// Like a queued permit, this can outlive its caller when a host detaches.
/// Return the permit and the last payload pin before scheduling another
/// worker. Dropping that pin can synchronously re-enter the ledger.
struct Handoff<K: PartialEq, V> {
    budget: SharedBudget<K, V>,
    cost: ResourceUsage,
    payload: Hold,
}

impl<K: PartialEq, V> Drop for Handoff<K, V> {
    fn drop(&mut self) {
        {
            let mut ledger = self.budget.borrow_mut();
            ledger.schedule.as_mut().unwrap().used.release(self.cost);
            ledger.active -= 1;
        }
        drop(std::mem::take(&mut self.payload));
        let wake = self.budget.borrow_mut().drain();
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
    fn new(
        budget: &SharedBudget<K, V>,
        slot: Slot,
        policy: Policy,
        payload: bool,
        stage: Option<Stage>,
    ) -> Rc<Self> {
        Rc::new(Self {
            budget: budget.clone(),
            slot,
            policy,
            payload,
            stage: Cell::new(stage),
            pins: Cell::default(),
            released: Cell::default(),
        })
    }

    /// A detached hold may keep the slot charged after explicit release.
    /// Only live reservations authorize additional work.
    pub(super) fn active_bytes(&self) -> Result<u64, &'static str> {
        match *self.slot.borrow() {
            State::Active { size, .. } if !self.released.get() => Ok(size as u64),
            _ => Err("Content reservation was released."),
        }
    }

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

    pub(super) fn remaining(&self) -> Option<u64> {
        match *self.slot.borrow() {
            State::Active { size, retained } if !self.released.get() => {
                (self.policy != Policy::LegacyV2).then_some((size - retained) as u64)
            }
            _ => Some(0),
        }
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
            budget.schedule.as_mut().unwrap().used.release(cost);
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

    /// The caller unlinks revoked waiters before draining or waking anyone.
    /// Invalidation can then unlink an entire session in one pass.
    pub(super) fn reclaim(&self, budget: &mut Budget<K, V>) -> Option<Waker> {
        match self.slot.replace(State::Released) {
            State::Active { size, retained } => {
                self.return_permits(budget);
                if self.payload {
                    budget.schedule.as_mut().unwrap().flow.release(self.policy);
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
                    budget.schedule.as_mut().unwrap().flow.usage.waiting -= 1;
                }
                budget.record_cancellations(1);
                waker
            }
            State::Released => None,
        }
    }

    fn finish(&self) {
        let waiting = match *self.slot.borrow() {
            State::Released => return,
            State::Waiting(_) => true,
            State::Active { .. } => false,
        };
        let wake = {
            let mut budget = self.budget.borrow_mut();
            if waiting {
                budget
                    .waiting
                    .remove_slot(|slot| Rc::ptr_eq(slot, &self.slot));
            }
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
