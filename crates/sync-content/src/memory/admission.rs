//! Rust and Wasm callers join one FIFO before the executor polls their futures.
use super::{Budget, Policy};
use std::{
    cell::RefCell,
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
    ) -> Result<impl Future<Output = Option<Rc<Lease<K, V>>>> + use<K, V>, &'static str> {
        let bytes = budget.borrow().validate_request(bytes)?;
        let slot = Rc::new(RefCell::new(State::Waiting(None)));
        if budget.borrow_mut().admit(bytes) {
            slot.replace(State::Active {
                size: bytes,
                retained: 0.0,
            });
        } else {
            let mut budget = budget.borrow_mut();
            budget.waiting.push_back((bytes, slot.clone()));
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

    fn admit(&mut self, bytes: f64) -> bool {
        if !self.waiting.is_empty() {
            return false;
        }
        self.allocate(bytes)
    }

    fn allocate(&mut self, bytes: f64) -> bool {
        // An oversized file must run alone, even if another holder uses zero bytes.
        if !self.make_room(bytes) && (self.active != 0 || self.policy == Policy::Bounded) {
            return false;
        }
        self.active += 1;
        self.reserved += bytes;
        self.record_charge();
        if let Some(metrics) = &mut self.metrics {
            metrics.grants = metrics.grants.saturating_add(1);
        }
        true
    }

    fn drain(&mut self) -> Vec<Waker> {
        let mut wake = Vec::new();
        while let Some(&(bytes, _)) = self.waiting.front() {
            if !self.allocate(bytes) {
                break;
            }
            let (_, slot) = self.waiting.pop_front().unwrap();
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
                .filter_map(|(_, slot)| match slot.replace(State::Released) {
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
}

impl<K: PartialEq, V> Lease<K, V> {
    /// Grow to a total size without jumping the queue or disturbing caches
    /// when the other active grants leave too little room.
    pub fn try_grow_to(&self, total: u64) -> Result<bool, &'static str> {
        let mut state = self.slot.borrow_mut();
        let State::Active { size, .. } = &mut *state else {
            return Err("Content reservation was released.");
        };
        let mut budget = self.budget.borrow_mut();
        if budget.policy != Policy::Bounded {
            return Err("Explicit growth requires a bounded budget.");
        }
        let total = budget.validate_request(total as f64)?;
        if total <= *size {
            return Ok(true);
        }
        let extra = total - *size;
        if !budget.waiting.is_empty() || extra > budget.limit - budget.reserved {
            return Ok(false);
        }
        if !budget.make_room(extra) {
            return Ok(false);
        }
        budget.reserved += extra;
        budget.record_charge();
        *size = total;
        Ok(true)
    }

    pub fn retain(&self, bytes: f64) -> Result<(), &'static str> {
        let mut state = self.slot.borrow_mut();
        let State::Active { size, retained } = &mut *state else {
            return Err("Content reservation was released.");
        };
        if !(0.0..=sync_platform::MAX_SAFE_INTEGER as f64).contains(&bytes) || bytes.fract() != 0.0
        {
            return Err("Invalid retained byte count.");
        }
        let mut budget = self.budget.borrow_mut();
        if budget.policy == Policy::Bounded && bytes > *size - *retained {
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

    pub fn release(&self) {
        let state = self.slot.replace(State::Released);
        let wake = {
            let mut budget = self.budget.borrow_mut();
            match state {
                State::Active { size, retained } => {
                    budget.active -= 1;
                    budget.reserved -= size;
                    budget.retained -= retained;
                }
                State::Waiting(_) => {
                    budget
                        .waiting
                        .retain(|(_, slot)| !Rc::ptr_eq(slot, &self.slot));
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
