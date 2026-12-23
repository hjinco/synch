//! FIFO admission on the single-threaded clock. The same guard removes a
//! cancelled waiter and releases a running slot, including on future drop.
use std::{
    cell::RefCell,
    collections::BTreeMap,
    future::poll_fn,
    rc::Rc,
    task::{Poll, Waker},
};

struct State {
    next: u64,
    limit: usize,
    active: usize,
    waiting: BTreeMap<u64, Waker>,
}

#[derive(Clone)]
pub(super) struct Queue(Rc<RefCell<State>>);

pub(super) struct Permit {
    queue: Queue,
    id: u64,
    active: bool,
}

impl Queue {
    pub fn new(limit: usize) -> Self {
        Self(Rc::new(RefCell::new(State {
            next: 0,
            limit,
            active: 0,
            waiting: BTreeMap::new(),
        })))
    }

    pub fn active(&self) -> usize {
        self.0.borrow().active
    }

    pub fn idle(&self) -> bool {
        let state = self.0.borrow();
        state.active == 0 && state.waiting.is_empty()
    }

    fn notify(&self) {
        let waiter = {
            let state = self.0.borrow();
            if state.active >= state.limit {
                return;
            }
            state.waiting.first_key_value().map(|(_, w)| w.clone())
        };
        if let Some(waiter) = waiter {
            waiter.wake();
        }
    }

    pub async fn enter(&self) -> Permit {
        let id = {
            let mut state = self.0.borrow_mut();
            state.next += 1;
            state.next
        };
        let mut permit = Permit {
            queue: self.clone(),
            id,
            active: false,
        };
        poll_fn(|cx| {
            let mut state = self.0.borrow_mut();
            let first = state
                .waiting
                .first_key_value()
                .is_none_or(|(&head, _)| id <= head);
            if first && state.active < state.limit {
                state.waiting.remove(&id);
                state.active += 1;
                permit.active = true;
                drop(state);
                self.notify();
                Poll::Ready(())
            } else {
                state.waiting.insert(id, cx.waker().clone());
                Poll::Pending
            }
        })
        .await;
        permit
    }
}

impl Drop for Permit {
    fn drop(&mut self) {
        let mut state = self.queue.0.borrow_mut();
        if self.active {
            state.active -= 1;
        } else {
            state.waiting.remove(&self.id);
        }
        drop(state);
        self.queue.notify();
    }
}
