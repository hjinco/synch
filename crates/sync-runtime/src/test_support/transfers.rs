use crate::transfer::Host;
use futures_util::{FutureExt, future::LocalBoxFuture};
use std::collections::VecDeque;
use std::{cell::RefCell, rc::Rc};

#[derive(Clone, Default)]
pub(crate) struct Runtime(Rc<RefCell<VecDeque<LocalBoxFuture<'static, ()>>>>);

impl Runtime {
    pub(crate) fn tick(&self) {
        let task = self.0.borrow_mut().pop_front().expect("scheduled task");
        task.now_or_never()
            .expect("fixture tasks complete in one turn");
    }
    pub(crate) fn drain(&self) {
        while !self.0.borrow().is_empty() {
            self.tick();
        }
    }
}

#[derive(Clone, Default)]
pub(crate) struct Log {
    pub(crate) ends: Rc<RefCell<Vec<bool>>>,
    pub(crate) fail_begin: bool,
    pub(crate) fail_end: bool,
}

impl Host for Runtime {
    type Error = &'static str;
    type Log = Log;
    fn now(&self) -> f64 {
        0.
    }
    fn spawn(&self, task: impl Future<Output = ()> + 'static) {
        self.0.borrow_mut().push_back(task.boxed_local());
    }
    fn closed() -> Self::Error {
        "closed"
    }
    fn congested(_: &Self::Error) -> bool {
        false
    }
    async fn begin(log: &Log, _: &str) -> Result<(), Self::Error> {
        if log.fail_begin { Err("begin") } else { Ok(()) }
    }
    fn end(log: &Log, _: &str, success: bool) -> Result<(), Self::Error> {
        log.ends.borrow_mut().push(success);
        if log.fail_end { Err("end") } else { Ok(()) }
    }
}
