//! Local to a single drain. Only prepared files join. The oldest ready file
//! sends the request using its own stage and dispatches replies to its peers.
//! No task, timer, or additional resource grant is needed to flush a tail.
use std::{
    cell::{Cell, RefCell},
    collections::VecDeque,
    future::poll_fn,
    rc::Rc,
    task::{Poll, Waker},
};

struct Slot<J, T, E> {
    cost: usize,
    flush: Cell<bool>,
    input: Cell<Option<J>>,
    output: Cell<Option<Result<T, E>>>,
    waiter: Cell<Option<Waker>>,
}

type Ticket<J, T, E> = Rc<Slot<J, T, E>>;

pub(super) struct Collector<J, T, E> {
    ready: RefCell<VecDeque<Ticket<J, T, E>>>,
    active: Cell<usize>,
    waiting: Cell<usize>,
}

impl<J, T, E> Default for Collector<J, T, E> {
    fn default() -> Self {
        Self {
            ready: RefCell::default(),
            active: Cell::new(0),
            waiting: Cell::new(0),
        }
    }
}

#[derive(Clone, Copy)]
pub(super) struct Limit {
    pub items: usize,
    pub max_active: usize,
    pub bytes: usize,
    // Flush immediately below two in-flight requests. Zero disables
    // coalescing regardless of the number of requests in flight.
    pub coalesce_at: usize,
}

struct Waiting<'a, J, T, E> {
    pool: &'a Collector<J, T, E>,
    slot: Ticket<J, T, E>,
}

impl<J, T, E> Drop for Waiting<'_, J, T, E> {
    fn drop(&mut self) {
        self.pool.waiting.set(self.pool.waiting.get() - 1);
        // Remove a cancelled offer before another leader can take it.
        if self.slot.input.take().is_some() {
            self.pool
                .ready
                .borrow_mut()
                .retain(|p| !Rc::ptr_eq(p, &self.slot));
            self.pool.notify();
        }
        self.slot.waiter.take();
    }
}

struct Flight<'a, J, T, E> {
    pool: &'a Collector<J, T, E>,
    members: Vec<Ticket<J, T, E>>,
    invalid: fn(&str) -> E,
}

impl<J, T, E> Drop for Flight<'_, J, T, E> {
    fn drop(&mut self) {
        // A cancelled leader cannot leave a follower waiting forever. Any
        // durable dispatch remains uncertain until its usual reconciliation.
        for member in &self.members {
            member
                .output
                .set(Some(Err((self.invalid)("Batch interrupted"))));
            if let Some(waker) = member.waiter.take() {
                waker.wake();
            }
        }
        self.pool.active.set(self.pool.active.get() - 1);
        self.pool.notify();
    }
}

enum Turn<J, T, E> {
    Lead(Vec<Ticket<J, T, E>>),
    Done(Result<T, E>),
}

impl<J, T, E> Collector<J, T, E> {
    // Include every caller until it consumes a reply or is cancelled,
    // even after the leader has removed the group from the ready list.
    pub(super) fn waiting(&self) -> usize {
        self.waiting.get()
    }

    pub(super) fn flush_tail(&self) {
        let waker = self.ready.borrow().front().and_then(|slot| {
            if slot.flush.replace(true) {
                return None;
            }
            slot.waiter.take()
        });
        if let Some(waker) = waker {
            waker.wake();
        }
    }

    fn notify(&self) {
        let waker = self.ready.borrow().front().and_then(|p| p.waiter.take());
        if let Some(waker) = waker {
            waker.wake();
        }
    }

    pub(super) async fn run(
        &self,
        input: J,
        cost: usize,
        limit: Limit,
        invalid: fn(&str) -> E,
        host_turn: impl Future<Output = Result<(), E>>,
        send: impl AsyncFnOnce(Vec<J>) -> Result<Vec<Result<T, E>>, E>,
    ) -> Result<T, E>
    where
        E: Clone,
    {
        if cost > limit.bytes || limit.items == 0 || limit.max_active == 0 {
            return Err(invalid("Invalid batch item"));
        }
        self.waiting.set(self.waiting.get() + 1);
        let waiting = Waiting {
            pool: self,
            slot: Rc::new(Slot {
                cost,
                flush: Cell::new(false),
                input: Cell::new(Some(input)),
                output: Cell::default(),
                waiter: Cell::default(),
            }),
        };
        let slot = &waiting.slot;
        self.ready.borrow_mut().push_back(slot.clone());
        self.notify();
        if self.ready.borrow().len() == 1 {
            host_turn.await?;
        }
        // Give runnable siblings a turn, without waiting for a new file to
        // finish preparing. With two requests already in flight, coalesce a
        // short tail until either finishes or a useful group is ready.
        let mut yielded = false;
        let turn = poll_fn(|cx| {
            if let Some(result) = slot.output.take() {
                return Poll::Ready(Turn::Done(result));
            }
            let mut ready = self.ready.borrow_mut();
            if !ready.front().is_some_and(|head| Rc::ptr_eq(head, slot)) {
                slot.waiter.set(Some(cx.waker().clone()));
                return Poll::Pending;
            }
            if !yielded {
                yielded = true;
                cx.waker().wake_by_ref();
                return Poll::Pending;
            }
            if self.active.get() >= limit.max_active {
                slot.waiter.set(Some(cx.waker().clone()));
                return Poll::Pending;
            }
            let mut left = limit.bytes;
            let mut count = 0;
            for item in ready.iter().take(limit.items) {
                if item.cost > left {
                    break;
                }
                left -= item.cost;
                count += 1;
            }
            if self.active.get() >= 2
                && !slot.flush.get()
                && count == ready.len()
                && count < limit.items.min(limit.coalesce_at)
            {
                slot.waiter.set(Some(cx.waker().clone()));
                return Poll::Pending;
            }
            Poll::Ready(Turn::Lead(ready.drain(..count).collect()))
        })
        .await;
        let members = match turn {
            Turn::Done(result) => return result,
            Turn::Lead(members) => members,
        };
        self.active.set(self.active.get() + 1);
        let mut flight = Flight {
            pool: self,
            members,
            invalid,
        };
        self.notify();
        let inputs = flight
            .members
            .iter()
            .map(|p| p.input.take().unwrap())
            .collect();
        let results = match send(inputs).await {
            Ok(results) if results.len() == flight.members.len() => results,
            other => {
                let error = other
                    .err()
                    .unwrap_or_else(|| invalid("Incomplete batch reply"));
                (0..flight.members.len())
                    .map(|_| Err(error.clone()))
                    .collect()
            }
        };
        for (member, result) in flight.members.drain(..).zip(results) {
            member.output.set(Some(result));
            if let Some(waker) = member.waiter.take() {
                waker.wake();
            }
        }
        slot.output.take().unwrap()
    }
}

#[cfg(test)]
mod tests;
