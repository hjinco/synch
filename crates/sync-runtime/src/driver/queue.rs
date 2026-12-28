use futures_util::future::Either;
use std::{
    cell::{Cell, RefCell},
    collections::VecDeque,
    future::poll_fn,
    rc::{Rc, Weak},
    task::{Poll, Waker},
};

type Slot = Rc<Entry>;

#[derive(Default)]
struct Entry {
    waiter: Cell<Option<Waker>>,
    observers: RefCell<Vec<Weak<Cell<Option<Waker>>>>>,
}

#[derive(Clone, Default)]
pub struct SerialQueue(Rc<RefCell<VecDeque<Slot>>>);

pub struct Ticket {
    queue: Rc<RefCell<VecDeque<Slot>>>,
    slot: Slot,
}

impl SerialQueue {
    // Reserve synchronously. The JS executor can start polling later.
    pub fn reserve(&self) -> Ticket {
        let slot = Slot::default();
        self.0.borrow_mut().push_back(slot.clone());
        Ticket {
            queue: self.0.clone(),
            slot,
        }
    }

    /// Start the first operation immediately, after reserving its place so
    /// synchronous callbacks cannot overtake it. Later callers wait in order.
    pub fn submit<F: Future, W: FnOnce() -> F>(
        &self,
        work: W,
    ) -> impl Future<Output = F::Output> + use<F, W> {
        let queued = self.busy();
        let ticket = self.reserve();
        if queued {
            Either::Left(async move {
                ticket.enter().await;
                let result = work().await;
                drop(ticket);
                result
            })
        } else {
            let started = work();
            Either::Right(async move {
                let result = started.await;
                drop(ticket);
                result
            })
        }
    }

    /// Observe the current operation without adding work. Concurrent idle
    /// observers must not keep one another alive by reserving queue slots.
    pub(super) async fn progress(&self) {
        let Some(front) = self.0.borrow().front().cloned() else {
            return;
        };
        let observer = Rc::new(Cell::new(None));
        {
            let mut observers = front.observers.borrow_mut();
            observers.retain(|item| item.strong_count() != 0);
            observers.push(Rc::downgrade(&observer));
        }
        poll_fn(|cx| {
            if self
                .0
                .borrow()
                .front()
                .is_some_and(|slot| Rc::ptr_eq(slot, &front))
            {
                observer.set(Some(cx.waker().clone()));
                Poll::Pending
            } else {
                Poll::Ready(())
            }
        })
        .await
    }

    pub(super) fn has_followers(&self) -> bool {
        self.0.borrow().len() > 1
    }

    pub fn busy(&self) -> bool {
        !self.0.borrow().is_empty()
    }
}

impl Ticket {
    pub(crate) async fn enter(&self) {
        poll_fn(|cx| {
            if Rc::ptr_eq(&self.queue.borrow()[0], &self.slot) {
                Poll::Ready(())
            } else {
                self.slot.waiter.set(Some(cx.waker().clone()));
                Poll::Pending
            }
        })
        .await;
    }

    pub async fn wait(self) {
        self.enter().await
    }
}

impl Drop for Ticket {
    fn drop(&mut self) {
        let next = {
            let mut queue = self.queue.borrow_mut();
            if Rc::ptr_eq(&queue[0], &self.slot) {
                queue.pop_front();
                queue.front().and_then(|s| s.waiter.take())
            } else {
                queue.retain(|s| !Rc::ptr_eq(s, &self.slot));
                None
            }
        };
        for observer in self.slot.observers.take() {
            if let Some(waker) = observer.upgrade().and_then(|slot| slot.take()) {
                waker.wake()
            }
        }
        if let Some(waker) = next {
            waker.wake()
        }
    }
}

#[cfg(test)]
mod tests {
    use super::SerialQueue;
    use futures_util::FutureExt;
    #[test]
    fn waiting_covers_only_work_already_submitted() {
        let queue = SerialQueue::default();
        let first = queue.reserve();
        let mut wait = Box::pin(queue.reserve().wait());
        let later = queue.reserve();
        assert!(wait.as_mut().now_or_never().is_none());
        drop(first);
        assert!(wait.now_or_never().is_some());
        assert!(queue.busy());
        drop(later);
        assert!(!queue.busy());
    }

    #[test]
    fn observers_wake_without_claiming_a_slot_or_blocking_the_next_ticket() {
        use futures_util::future::join3;
        let queue = SerialQueue::default();
        let first = queue.reserve();
        let next = queue.reserve();
        let cancelled = Box::pin(queue.progress());
        assert!(cancelled.now_or_never().is_none());
        crate::test_support::run_ready(join3(queue.progress(), queue.progress(), async {
            drop(first);
            next.wait().await;
        }));
        assert!(!queue.busy());
    }
}
