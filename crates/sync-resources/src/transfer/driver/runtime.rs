use crate::transfer::Host;
use futures_util::{FutureExt, future::LocalBoxFuture};
use std::collections::VecDeque;
use std::{cell::RefCell, rc::Rc};

#[derive(Clone, Default)]
pub(super) struct Runtime(Rc<RefCell<VecDeque<LocalBoxFuture<'static, ()>>>>);

impl Runtime {
    pub(super) fn scheduled(&self) -> usize {
        self.0.borrow().len()
    }
    // Finish one request and its deferred release before running other admitted jobs.
    pub(super) fn complete_one(&self) {
        self.tick();
        let release = self.0.borrow_mut().pop_back().expect("scheduled release");
        release
            .now_or_never()
            .expect("release completes in one turn");
    }
    pub(super) fn tick(&self) {
        let task = self.0.borrow_mut().pop_front().expect("scheduled task");
        task.now_or_never()
            .expect("fixture tasks complete in one turn");
    }
    pub(super) fn drain(&self) {
        while !self.0.borrow().is_empty() {
            self.tick();
        }
    }
}

#[derive(Clone, Default)]
pub(super) struct Log {
    pub(super) ends: Rc<RefCell<Vec<bool>>>,
    pub(super) fail_begin: bool,
    pub(super) fail_end: bool,
}

impl sync_platform::Executor for Runtime {
    fn now(&self) -> f64 {
        0.
    }
    fn spawn(&self, task: impl Future<Output = ()> + 'static) {
        self.0.borrow_mut().push_back(task.boxed_local());
    }
}

impl Host for Runtime {
    type Error = &'static str;
    type Log = Log;
    fn closed(&self) -> Self::Error {
        "closed"
    }
    fn congested(&self, error: &Self::Error) -> bool {
        crate::transfer::congested(error.parse().ok(), None, Some(error))
    }
    async fn begin(log: &Log, _: &str) -> Result<(), Self::Error> {
        if log.fail_begin { Err("begin") } else { Ok(()) }
    }
    fn end(log: &Log, _: &str, success: bool) -> Result<(), Self::Error> {
        log.ends.borrow_mut().push(success);
        if log.fail_end { Err("end") } else { Ok(()) }
    }
}
