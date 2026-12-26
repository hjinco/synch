use super::{IsolatedSessions, Socket};
use std::{cell::RefCell, rc::Rc};

pub trait Abort: Default {
    type Signal;
    fn signal(&self) -> Self::Signal;
    fn abort(&self);
}

pub(crate) struct Lifetime<S: Socket, A: Abort> {
    controller: A,
    sessions: IsolatedSessions<S>,
}
impl<S: Socket, A: Abort> Default for Lifetime<S, A> {
    fn default() -> Self {
        Self {
            controller: A::default(),
            sessions: IsolatedSessions::default(),
        }
    }
}
impl<S: Socket, A: Abort> Lifetime<S, A> {
    pub fn sessions(&self) -> &IsolatedSessions<S> {
        &self.sessions
    }
    pub fn signal(&self) -> A::Signal {
        self.controller.signal()
    }
    fn cancel(&self) {
        self.sessions.cancel();
        self.controller.abort();
    }
}

/// Automatic connections and history can restart. Replica shutdown is permanent.
pub struct Lifetimes<S: Socket, A: Abort> {
    auto: RefCell<A>,
    history: RefCell<Rc<Lifetime<S, A>>>,
    replica: Rc<Lifetime<S, A>>,
}
impl<S: Socket, A: Abort> Default for Lifetimes<S, A> {
    fn default() -> Self {
        Self {
            auto: RefCell::default(),
            history: RefCell::default(),
            replica: Rc::default(),
        }
    }
}
impl<S: Socket, A: Abort> Lifetimes<S, A> {
    pub fn signal(&self) -> A::Signal {
        self.auto.borrow().signal()
    }
    pub(crate) fn history(&self) -> Rc<Lifetime<S, A>> {
        self.history.borrow().clone()
    }
    pub(crate) fn replica(&self) -> Rc<Lifetime<S, A>> {
        self.replica.clone()
    }

    // Publish replacements before abort dispatches synchronous callbacks.
    pub fn cancel_auto(&self) {
        self.auto.take().abort();
    }
    pub(crate) fn cancel_history(&self) {
        self.history.take().cancel();
    }
    pub(crate) fn cancel_replica(&self) {
        self.replica.cancel();
    }
}
