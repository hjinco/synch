//! Rust and Wasm callers join one FIFO before the executor polls their futures.
use super::{Budget, Policy};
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
        let bytes = budget.borrow().validate_request(bytes, policy)?;
        let slot = Rc::new(RefCell::new(State::Waiting(None)));
        if budget.borrow_mut().admit(bytes, policy) {
            slot.replace(State::Active {
                size: bytes,
                retained: 0.0,
            });
        } else {
            let mut budget = budget.borrow_mut();
            budget.waiting.push_back((bytes, policy, slot.clone()));
            let pending = budget.pending();
            if let Some(metrics) = &mut budget.metrics {
                metrics.waits = metrics.waits.saturating_add(1);
                metrics.peak_pending = metrics.peak_pending.max(pending);
            }
        }
        // Own the slot before the first poll so dropping an unpolled future
        // also returns its allocation or removes it from the queue.
        let lease = Rc::new(Lease {
            budget: budget.clone(),
            slot,
            policy,
            pins: Cell::default(),
            released: Cell::default(),
        });
        Ok(async move {
            let granted = poll_fn(|cx| match &mut *lease.slot.borrow_mut() {
                State::Waiting(waker) => {
                    *waker = Some(cx.waker().clone());
                    Poll::Pending
                }
                State::Active { .. } => Poll::Ready(true),
                State::Released => Poll::Ready(false),
            })
            .await;
            granted.then_some(lease)
        })
    }

    fn admit(&mut self, bytes: f64, policy: Policy) -> bool {
        if !self.waiting.is_empty() {
            return false;
        }
        self.allocate(bytes, policy)
    }

    fn allocate(&mut self, bytes: f64, policy: Policy) -> bool {
        // A legacy holder may still charge unexpected growth. Drain the old
        // mode before switching, even when its remaining grants hold zero bytes.
        let legacy = policy == Policy::LegacyV2;
        if self.active != 0 && self.legacy_active != legacy {
            return false;
        }
        if !self.charge(bytes, policy) {
            return false;
        }
        self.active += 1;
        self.legacy_active = legacy;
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

    fn drain(&mut self) -> Vec<Waker> {
        let mut wake = Vec::new();
        while let Some(&(bytes, policy, _)) = self.waiting.front() {
            if !self.allocate(bytes, policy) {
                break;
            }
            let (_, _, slot) = self.waiting.pop_front().unwrap();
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
            budget
                .waiting
                .drain(..)
                .filter_map(|(_, _, slot)| match slot.replace(State::Released) {
                    State::Waiting(waker) => waker,
                    _ => unreachable!("only waiting slots are queued"),
                })
                .collect::<Vec<_>>()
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
    pins: Cell<usize>,
    released: Cell<bool>,
}

impl<K: PartialEq, V> Lease<K, V> {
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

    fn finish(&self) {
        let state = self.slot.replace(State::Released);
        let wake = {
            let mut budget = self.budget.borrow_mut();
            match state {
                State::Active { size, retained } => {
                    budget.active -= 1;
                    budget.reserved -= size;
                    if self.policy == Policy::Bulk {
                        budget.bulk_reserved -= size;
                    }
                    budget.retained -= retained;
                    if budget.active == 0 {
                        // Legacy growth can exceed the safe integer range. Never carry rounding
                        // residue into the next group of bounded grants.
                        budget.reserved = 0.;
                        budget.retained = 0.;
                        budget.legacy_active = false;
                    }
                }
                State::Waiting(_) => {
                    budget
                        .waiting
                        .retain(|(_, _, slot)| !Rc::ptr_eq(slot, &self.slot));
                    budget.record_cancellations(1);
                }
                State::Released => return,
            }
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
