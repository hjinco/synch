//! Single producer and single waiter on the runtime thread. A socket can
//! reply inside send(), before the waiter has been polled.
use std::{
    cell::Cell,
    task::{Poll, Waker},
};

pub(crate) struct Reply<T> {
    value: Cell<Option<T>>,
    waiter: Cell<Option<Waker>>,
}
impl<T> Default for Reply<T> {
    fn default() -> Self {
        Self {
            value: Cell::new(None),
            waiter: Cell::new(None),
        }
    }
}
impl<T> Reply<T> {
    pub(crate) fn settle(&self, value: T) {
        self.value.set(Some(value));
        if let Some(w) = self.waiter.take() {
            w.wake();
        }
    }
    pub(crate) async fn wait(&self) -> T {
        std::future::poll_fn(|cx| match self.value.take() {
            Some(value) => Poll::Ready(value),
            None => {
                self.waiter.set(Some(cx.waker().clone()));
                Poll::Pending
            }
        })
        .await
    }
}
