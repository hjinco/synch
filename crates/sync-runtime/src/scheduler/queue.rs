use futures_util::future::Either;
use std::{
    cell::RefCell,
    collections::VecDeque,
    future::poll_fn,
    rc::Rc,
    task::{Poll, Waker},
};

type Slot = Rc<RefCell<Option<Waker>>>;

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
                self.slot.replace(Some(cx.waker().clone()));
                Poll::Pending
            }
        })
        .await;
    }

    pub async fn wait(self) {
        self.enter().await
    }

    pub async fn run<T, E>(
        self,
        rename: bool,
        recover: impl AsyncFnOnce() -> Result<(), E>,
        work: impl AsyncFnOnce() -> Result<T, E>,
    ) -> Result<T, E> {
        self.enter().await;
        if rename {
            // Claim the original entry before recovery can rebase it.
            let result = work().await?;
            recover().await?;
            Ok(result)
        } else {
            recover().await?;
            work().await
        }
    }
}

impl Drop for Ticket {
    fn drop(&mut self) {
        let next = {
            let mut queue = self.queue.borrow_mut();
            if Rc::ptr_eq(&queue[0], &self.slot) {
                queue.pop_front();
                queue.front().and_then(|s| s.take())
            } else {
                queue.retain(|s| !Rc::ptr_eq(s, &self.slot));
                None
            }
        };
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
}
