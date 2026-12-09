mod crypto;
pub(crate) use crypto::TestCrypto;

use std::{
    cell::RefCell,
    future::poll_fn,
    task::{Poll, Waker},
};

/// Suspend a host operation until the test explicitly lets its waiters proceed.
#[derive(Default)]
pub(crate) struct Gate(RefCell<Option<Vec<Waker>>>);
impl Gate {
    pub(crate) fn close(&self) {
        self.0.replace(Some(vec![]));
    }
    pub(crate) fn open(&self) {
        if let Some(waiters) = self.0.take() {
            for w in waiters {
                w.wake()
            }
        }
    }
    pub(crate) async fn wait(&self) {
        poll_fn(|cx| match self.0.borrow_mut().as_mut() {
            Some(waiters) => {
                if !waiters.iter().any(|w| w.will_wake(cx.waker())) {
                    waiters.push(cx.waker().clone());
                }
                Poll::Pending
            }
            None => Poll::Ready(()),
        })
        .await
    }
}
