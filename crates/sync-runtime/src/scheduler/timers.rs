//! Hosts schedule callbacks. Rust decides which callbacks may still run.
use std::{cell::RefCell, collections::BTreeMap, rc::Rc};

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub enum Timer {
    Poll,
    Periodic,
    Push,
    SyncRetry,
    SnapshotRetry,
    Reconnect,
}

struct Registration {
    timer: Timer,
    delay: f64,
}

/// One registration. Even identical delays must distinguish old callbacks
/// that the host already queued before cancellation.
#[derive(Clone)]
pub struct Tick(Rc<Registration>);
impl Tick {
    /// Let a virtual clock select a specific registered callback for fault
    /// injection. The runtime still validates the registration on delivery.
    #[cfg(feature = "test-support")]
    pub fn kind(&self) -> Timer {
        self.0.timer
    }

    pub fn repeats(&self) -> bool {
        self.0.timer == Timer::Poll
    }
    pub fn delay(&self) -> f64 {
        self.0.delay
    }
}

pub type CancelTimer = Box<dyn FnOnce()>;
struct Pending {
    tick: Tick,
    cancel: Option<CancelTimer>,
}

#[derive(Default)]
pub struct Timers(RefCell<BTreeMap<Timer, Pending>>);
impl Timers {
    fn current(&self, tick: &Tick) -> bool {
        self.0
            .borrow()
            .get(&tick.0.timer)
            .is_some_and(|p| Rc::ptr_eq(&p.tick.0, &tick.0))
    }
    pub(crate) fn accept(&self, tick: Tick) -> Option<Timer> {
        if !self.current(&tick) {
            return None;
        }
        // Disarm before the handler can schedule its successor.
        if !tick.repeats() {
            self.0.borrow_mut().remove(&tick.0.timer);
        }
        Some(tick.0.timer)
    }
    pub(crate) fn cancel(&self, timer: Timer) {
        let pending = self.0.borrow_mut().remove(&timer);
        if let Some(cancel) = pending.and_then(|p| p.cancel) {
            cancel();
        }
    }
    pub(super) fn cancel_store_work(&self) {
        let mut pending = self.0.borrow_mut();
        let old = [
            Timer::Push,
            Timer::SyncRetry,
            Timer::SnapshotRetry,
            Timer::Periodic,
        ]
        .map(|timer| pending.remove(&timer));
        drop(pending);
        for cancel in old.into_iter().flatten().filter_map(|p| p.cancel) {
            cancel();
        }
    }
    pub(super) fn cancel_all(&self) {
        // Detach the whole set before any cancellation callback can reenter.
        let pending = self.0.take();
        for cancel in pending.into_values().filter_map(|p| p.cancel) {
            cancel();
        }
    }
    #[cfg(test)]
    pub(super) fn is_empty(&self) -> bool {
        self.0.borrow().is_empty()
    }
    #[cfg(test)]
    pub(crate) fn delay(&self, t: Timer) -> Option<f64> {
        self.0.borrow().get(&t).map(|p| p.tick.delay())
    }
    #[cfg(test)]
    pub(crate) fn tick(&self, t: Timer) -> Tick {
        self.0.borrow()[&t].tick.clone()
    }
}

pub trait Clock {
    fn schedule(&self, tick: Tick) -> CancelTimer;
}
impl Timers {
    pub fn armed(&self, t: Timer) -> bool {
        self.0.borrow().contains_key(&t)
    }
    pub fn set(&self, clock: &impl Clock, t: Timer, delay: Option<f64>) {
        let next = delay.map(|delay| Tick(Rc::new(Registration { timer: t, delay })));
        let old = match &next {
            Some(tick) => self.0.borrow_mut().insert(
                t,
                Pending {
                    tick: tick.clone(),
                    cancel: None,
                },
            ),
            None => self.0.borrow_mut().remove(&t),
        };
        // Neither host call runs under a borrow. Either may replace this timer.
        if let Some(cancel) = old.and_then(|p| p.cancel) {
            cancel();
        }
        let Some(tick) = next.filter(|tick| self.current(tick)) else {
            return;
        };
        let cancel = clock.schedule(tick.clone());
        if self.current(&tick) {
            self.0.borrow_mut().get_mut(&t).unwrap().cancel = Some(cancel);
        } else {
            cancel();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::Cell;

    #[derive(Default)]
    struct Host {
        timers: Timers,
        canceled: RefCell<Vec<f64>>,
        replace_on_schedule: Cell<bool>,
        replace_on_cancel: Cell<bool>,
    }
    impl Clock for Rc<Host> {
        fn schedule(&self, tick: Tick) -> CancelTimer {
            if self.replace_on_schedule.take() {
                self.timers.set(self, Timer::Push, Some(2.));
            }
            let weak = Rc::downgrade(self);
            Box::new(move || {
                let host = weak.upgrade().unwrap();
                assert_eq!(host.timers.accept(tick.clone()), None);
                host.canceled.borrow_mut().push(tick.delay());
                if host.replace_on_cancel.take() {
                    host.timers.set(&host, Timer::Push, Some(3.));
                }
            })
        }
    }

    #[test]
    fn reentrant_registration_cancels_only_the_superseded_handle() {
        let host = Rc::new(Host::default());
        host.replace_on_schedule.set(true);
        host.timers.set(&host, Timer::Push, Some(1.));
        assert_eq!(host.timers.delay(Timer::Push), Some(2.));
        host.replace_on_cancel.set(true);
        host.timers.set(&host, Timer::Push, Some(4.));
        assert_eq!(host.timers.delay(Timer::Push), Some(3.));
        host.timers.cancel_all();
        assert_eq!(*host.canceled.borrow(), [1., 2., 3.]);
    }

    #[test]
    fn stopping_invalidates_all_callbacks_before_canceling_and_preserves_new_work() {
        let host = Rc::new(Host::default());
        host.timers.set(&host, Timer::Poll, Some(60_000.));
        host.timers.set(&host, Timer::Push, Some(1.));
        let old = host.timers.tick(Timer::Push);
        host.replace_on_cancel.set(true);
        host.timers.cancel_all();
        assert_eq!(host.timers.accept(old), None);
        assert_eq!(host.timers.delay(Timer::Push), Some(3.));
        assert!(!host.timers.armed(Timer::Poll));
        let current = host.timers.tick(Timer::Push);
        assert_eq!(host.timers.accept(current.clone()), Some(Timer::Push));
        assert_eq!(host.timers.accept(current), None);
        assert!(!host.timers.armed(Timer::Push));
    }
}
