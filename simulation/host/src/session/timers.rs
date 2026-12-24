//! Host registrations carry absolute deadlines. Only SyncRuntime can decide
//! whether a delivered tick still belongs to the active session.
use super::{Device, Result, Tick, Timer, scheduler};
use std::{
    cell::{Cell, RefCell},
    collections::BTreeMap,
    rc::Rc,
};

struct Registration {
    deadline: Cell<f64>,
    tick: Tick,
    #[cfg(feature = "correctness")]
    trace: Option<crate::replay::events::Registration>,
}

#[derive(Clone, Default)]
pub(crate) struct Timers(Rc<RefCell<BTreeMap<Timer, Rc<Registration>>>>);

impl Timers {
    fn schedule(&self, clock: &crate::clock::Clock, tick: Tick) -> scheduler::CancelTimer {
        let kind = tick.kind();
        let registration = Rc::new(Registration {
            deadline: Cell::new(clock.now() + tick.delay()),
            #[cfg(feature = "correctness")]
            trace: clock.register(kind, tick.delay()),
            tick,
        });
        self.0.borrow_mut().insert(kind, registration.clone());
        let timers = self.clone();
        Box::new(move || {
            #[cfg(feature = "correctness")]
            if let Some(trace) = &registration.trace {
                trace.cancel();
            }
            timers.remove(&registration);
        })
    }

    fn remove(&self, registration: &Rc<Registration>) {
        self.0
            .borrow_mut()
            .retain(|_, current| !Rc::ptr_eq(current, registration));
    }

    pub(super) fn armed(&self, kind: Timer) -> bool {
        self.0.borrow().contains_key(&kind)
    }

    #[cfg(feature = "correctness")]
    pub(crate) fn next(&self) -> Option<(Timer, f64)> {
        self.0
            .borrow()
            .iter()
            .map(|(&kind, job)| (kind, job.deadline.get()))
            .min_by(|a, b| a.1.total_cmp(&b.1))
    }
}

impl scheduler::Clock for Device {
    fn schedule(&self, tick: Tick) -> scheduler::CancelTimer {
        self.session.timers.schedule(&self.clock, tick)
    }
}

impl Device {
    pub async fn fire_timer(&self, kind: Timer) -> Result<()> {
        let timers = &self.session.timers;
        let Some(job) = timers.0.borrow().get(&kind).cloned() else {
            return Ok(());
        };
        self.clock.wait_until(job.deadline.get()).await;
        #[cfg(feature = "correctness")]
        if let Some(trace) = &job.trace {
            trace.fire();
        }
        // A second edit may already have replaced this timer.
        if job.tick.repeats() {
            job.deadline.set(self.clock.now() + job.tick.delay());
        } else {
            timers.remove(&job);
        }
        if kind == Timer::SyncRetry {
            self.stats().borrow_mut().retry_count += 1;
        }
        self.session.engine.tick(self, job.tick.clone()).await
    }
}
