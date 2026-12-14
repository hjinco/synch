//! One push can stop waiting for capacity without cancelling the byte budget
//! shared with other operations. Only the reservation is safe to drop here.
use std::{
    cell::{Cell, RefCell},
    collections::HashMap,
    future::poll_fn,
    task::{Poll, Waker},
};

#[derive(Default)]
pub(crate) struct Admission {
    stopped: Cell<bool>,
    waiting: RefCell<HashMap<String, Waker>>,
}

impl Admission {
    pub(super) fn stopped(&self) -> bool {
        self.stopped.get()
    }

    pub(crate) fn stop(&self) {
        if !self.stopped.replace(true) {
            for waiter in self.waiting.take().into_values() {
                waiter.wake();
            }
        }
    }

    // One entry can have only one preparation in this drain. Register a
    // waker only on contention. Dropping a budget request returns its slot.
    pub(super) async fn reserve<T, E>(
        &self,
        id: &str,
        request: impl Future<Output = Result<T, E>>,
    ) -> Result<Option<T>, E> {
        let mut request = std::pin::pin!(request);
        poll_fn(|cx| {
            if self.stopped() {
                return Poll::Ready(Ok(None));
            }
            match request.as_mut().poll(cx) {
                Poll::Pending => {
                    self.waiting
                        .borrow_mut()
                        .insert(id.into(), cx.waker().clone());
                    Poll::Pending
                }
                Poll::Ready(result) => {
                    self.waiting.borrow_mut().remove(id);
                    Poll::Ready(result.map(Some))
                }
            }
        })
        .await
    }
}
