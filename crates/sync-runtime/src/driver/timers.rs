//! Platform registrations may fire synchronously during cancellation or
//! registration. Host callbacks never run while the planner is borrowed.
use crate::execution::projection::Cast;
use std::{cell::RefCell, rc::Rc};
pub use sync_core::planner::control::time::Timer;
use sync_core::planner::control::time::{Alarm, Gates, Timers as Registrations, Update};
use sync_trace::{Fire, HostEvent, Observer};

/// The owner also distinguishes equal numeric registrations in two vaults.
#[derive(Clone)]
pub struct Tick {
    owner: Rc<()>,
    alarm: Alarm,
}

impl Tick {
    #[cfg(feature = "test-support")]
    pub fn kind(&self) -> Timer {
        self.alarm.timer
    }
    pub fn repeats(&self) -> bool {
        self.alarm.repeats()
    }
    pub fn delay(&self) -> f64 {
        self.alarm.delay_ms
    }
}

pub type CancelTimer = Box<dyn FnOnce()>;
pub trait Clock {
    fn schedule(&self, tick: Tick) -> CancelTimer;
}

#[derive(Default)]
pub struct Timers {
    owner: Rc<()>,
    registrations: RefCell<Registrations<CancelTimer>>,
    observer: RefCell<Observer>,
}

impl Timers {
    pub(super) fn set_observer(&self, observer: Observer) {
        self.observer.replace(observer);
    }
    pub(crate) fn accept(&self, tick: Tick) -> Option<Timer> {
        let own = Rc::ptr_eq(&self.owner, &tick.owner);
        let result = own
            .then(|| self.registrations.borrow_mut().fire(tick.alarm))
            .flatten();
        self.observer.borrow().note(|| HostEvent::Fire {
            timer: tick.alarm.timer.cast(),
            registration: tick.alarm.registration(),
            outcome: if !own {
                Fire::Foreign
            } else if result.is_some() {
                Fire::Accepted
            } else {
                Fire::Superseded
            },
        });
        result
    }
    fn canceling(&self, matches: impl Fn(Timer) -> bool) {
        let observer = self.observer.borrow();
        if observer.is_enabled() {
            for alarm in self
                .registrations
                .borrow()
                .alarms()
                .filter(|a| matches(a.timer))
            {
                observer.observe(HostEvent::Cancel {
                    timer: alarm.timer.cast(),
                    registration: alarm.registration(),
                });
            }
        }
    }
    pub(crate) fn cancel(&self, timer: Timer) {
        self.canceling(|t| t == timer);
        let pending = self.registrations.borrow_mut().cancel(timer);
        if let Some(cancel) = pending {
            cancel();
        }
    }
    pub(super) fn cancel_store_work(&self) {
        self.canceling(|t| t != Timer::Poll);
        let handles = self.registrations.borrow_mut().replace_store();
        for cancel in handles {
            cancel();
        }
    }
    pub(super) fn cancel_all(&self) {
        self.canceling(|_| true);
        let handles = self.registrations.borrow_mut().stop();
        for cancel in handles {
            cancel();
        }
    }
    pub(crate) fn gates(&self) -> Gates {
        self.registrations.borrow().gates()
    }
    #[cfg(test)]
    pub(super) fn is_empty(&self) -> bool {
        self.registrations.borrow().is_empty()
    }
    #[cfg(test)]
    pub(crate) fn delay(&self, timer: Timer) -> Option<f64> {
        self.registrations
            .borrow()
            .get(timer)
            .map(|alarm| alarm.delay_ms)
    }
    #[cfg(test)]
    pub(crate) fn tick(&self, timer: Timer) -> Tick {
        Tick {
            owner: self.owner.clone(),
            alarm: self.registrations.borrow().get(timer).unwrap(),
        }
    }
    pub fn armed(&self, timer: Timer) -> bool {
        self.registrations.borrow().get(timer).is_some()
    }

    pub(crate) fn apply(&self, clock: &impl Clock, update: Update) {
        if let Update::Set { timer, delay_ms } = update {
            self.set(clock, timer, delay_ms);
        }
    }

    pub fn set(&self, clock: &impl Clock, timer: Timer, delay: Option<f64>) {
        self.canceling(|t| t == timer);
        let (old, next) = self.registrations.borrow_mut().replace(timer, delay);
        if let Some(alarm) = next {
            self.observer.borrow().note(|| HostEvent::Arm {
                timer: timer.cast(),
                registration: alarm.registration(),
                delay_ms: alarm.delay_ms.into(),
            });
        }
        if let Some(cancel) = old {
            cancel();
        }
        let Some(alarm) = next.filter(|alarm| self.registrations.borrow().current(*alarm)) else {
            return;
        };
        let cancel = clock.schedule(Tick {
            owner: self.owner.clone(),
            alarm,
        });
        let late = self.registrations.borrow_mut().attach(alarm, cancel);
        if let Some(cancel) = late {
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
