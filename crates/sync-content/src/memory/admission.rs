//! Rust and Wasm callers join one FIFO before the executor polls their futures.
use super::{Budget, count};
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
        let bytes = count(bytes)?;
        let slot = Rc::new(RefCell::new(State::Waiting(None)));
        if budget.borrow_mut().admit(bytes) {
            slot.replace(State::Active {
                size: bytes,
                retained: 0.0,
            });
        } else {
            budget.borrow_mut().waiting.push_back((bytes, slot.clone()));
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
        if !self.make_room(bytes) && self.active != 0 {
            return false;
        }
        self.active += 1;
        self.reserved += bytes;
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
    pub fn retain(&self, bytes: f64) -> Result<(), &'static str> {
        let mut state = self.slot.borrow_mut();
        let State::Active { size, retained } = &mut *state else {
            return Err("Content reservation was released.");
        };
        if !(0.0..=sync_platform::MAX_SAFE_INTEGER as f64).contains(&bytes) || bytes.fract() != 0.0
        {
            return Err("Invalid retained byte count.");
        }
        *retained += bytes;
        if *retained > *size {
            // A running operation must never wait for its own buffers.
            let mut budget = self.budget.borrow_mut();
            budget.reserved += *retained - *size;
            *size = *retained;
            budget.make_room(0.0);
        }
        Ok(())
    }

    pub fn release(&self) {
        let state = self.slot.replace(State::Released);
        let wake = {
            let mut budget = self.budget.borrow_mut();
            match state {
                State::Active { size, .. } => {
                    budget.active -= 1;
                    budget.reserved -= size;
                }
                State::Waiting(_) => budget
                    .waiting
                    .retain(|(_, slot)| !Rc::ptr_eq(slot, &self.slot)),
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
