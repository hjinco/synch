//! Relative delays are inputs. The adapter owns the wall clock. A fired
//! registration is the only evidence that its requested delay elapsed.
use alloc::{collections::BTreeMap, vec::Vec};

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub enum Timer {
    Poll,
    Periodic,
    Push,
    SyncRetry,
    SnapshotRetry,
    Reconnect,
}

/// Repeating polls and one-shot sync timers can fire in either order.
/// Only an armed deadline or a completed, still-current scan may cover a poll.
/// This hint never fires a timer or changes either deadline.
pub fn periodic_covers_poll(now: f64, due: Option<f64>, last_scan: Option<f64>) -> bool {
    const JITTER_MS: f64 = 250.;
    due.is_some_and(|due| (due - now).abs() <= JITTER_MS)
        || last_scan.is_some_and(|started| (0.0..=JITTER_MS).contains(&(now - started)))
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Alarm {
    id: u64,
    pub timer: Timer,
    pub delay_ms: f64,
}

impl Alarm {
    pub fn registration(self) -> u64 {
        self.id
    }
    pub fn repeats(self) -> bool {
        self.timer == Timer::Poll
    }
}

/// H is opaque to the planner. Detach registrations before returning any
/// handles to the adapter. Cancel and registration callbacks may reenter.
pub struct Timers<H> {
    next: u64,
    armed: BTreeMap<Timer, (Alarm, Option<H>)>,
}

impl<H> Default for Timers<H> {
    fn default() -> Self {
        Self {
            next: 0,
            armed: BTreeMap::new(),
        }
    }
}

impl<H> Timers<H> {
    pub fn alarms(&self) -> impl Iterator<Item = Alarm> + '_ {
        self.armed.values().map(|(alarm, _)| *alarm)
    }

    pub fn get(&self, timer: Timer) -> Option<Alarm> {
        self.armed.get(&timer).map(|(alarm, _)| *alarm)
    }

    pub fn is_empty(&self) -> bool {
        self.armed.is_empty()
    }

    pub fn current(&self, alarm: Alarm) -> bool {
        self.get(alarm.timer)
            .is_some_and(|active| active.id == alarm.id)
    }

    pub fn replace(&mut self, timer: Timer, delay_ms: Option<f64>) -> (Option<H>, Option<Alarm>) {
        let old = self.cancel(timer);
        let next = delay_ms.map(|delay_ms| {
            self.next = self.next.checked_add(1).expect("timer id overflow");
            let alarm = Alarm {
                timer,
                id: self.next,
                delay_ms,
            };
            self.armed.insert(timer, (alarm, None));
            alarm
        });
        (old, next)
    }

    /// Returning the late handle asks the host to cancel it immediately.
    pub fn attach(&mut self, alarm: Alarm, handle: H) -> Option<H> {
        match self.armed.get_mut(&alarm.timer) {
            Some((current, slot)) if current.id == alarm.id && slot.is_none() => {
                *slot = Some(handle);
                None
            }
            _ => Some(handle),
        }
    }

    pub fn fire(&mut self, alarm: Alarm) -> Option<Timer> {
        if !self.current(alarm) {
            return None;
        }
        if !alarm.repeats() {
            self.armed.remove(&alarm.timer);
        }
        Some(alarm.timer)
    }

    pub fn cancel(&mut self, timer: Timer) -> Option<H> {
        self.armed.remove(&timer)?.1
    }

    pub fn replace_store(&mut self) -> Vec<H> {
        [
            Timer::Push,
            Timer::Reconnect,
            Timer::SyncRetry,
            Timer::SnapshotRetry,
            Timer::Periodic,
        ]
        .into_iter()
        .filter_map(|timer| self.cancel(timer))
        .collect()
    }

    pub fn stop(&mut self) -> Vec<H> {
        core::mem::take(&mut self.armed)
            .into_values()
            .filter_map(|(_, handle)| handle)
            .collect()
    }

    pub fn gates(&self) -> Gates {
        Gates {
            local: false,
            debounce: self.get(Timer::Push).is_some(),
            retry: self.get(Timer::SyncRetry).is_some(),
            reconnect: self.get(Timer::Reconnect).is_some(),
        }
    }
}

#[derive(Clone, Copy, Default, Debug, PartialEq, Eq)]
pub struct Gates {
    pub debounce: bool,
    pub local: bool,
    pub retry: bool,
    pub reconnect: bool,
}

#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct Delays {
    pub base: Option<f64>,
    pub max: Option<f64>,
}

impl From<(Option<f64>, Option<f64>)> for Delays {
    fn from((base, max): (Option<f64>, Option<f64>)) -> Self {
        Self { base, max }
    }
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Retry {
    pub attempt: u32,
    pub delay_ms: f64,
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub(super) struct Backoff(pub(super) u32);

impl Backoff {
    pub(super) fn next(&mut self, delays: Delays, default_ms: f64) -> Retry {
        let base = delays.base.unwrap_or(default_ms);
        let ceiling = delays.max.unwrap_or(30_000.);
        // Multiplication by a power of two is exact. Saturate at the
        // caller's ceiling without libm or a loop per missed attempt.
        let factor = f64::from_bits((1023 + u64::from(self.0.min(1024))) << 52);
        let delay_ms = if base == 0. {
            0.
        } else {
            (base * factor).min(ceiling)
        };
        self.0 = self.0.saturating_add(1);
        Retry {
            attempt: self.0,
            delay_ms,
        }
    }
}

impl Gates {
    pub fn can_retry(self, disconnected: bool) -> bool {
        !self.retry && !(disconnected && self.reconnect)
    }
}

/// Repeating host clocks must not be rearmed by ordinary notifications.
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Update {
    Keep,
    Set { timer: Timer, delay_ms: Option<f64> },
}

impl Update {
    pub fn polling(enabled: bool, armed: bool) -> Self {
        if enabled == armed {
            return Self::Keep;
        }
        Self::Set {
            timer: Timer::Poll,
            delay_ms: enabled.then_some(60_000.),
        }
    }

    pub fn periodic(interval_ms: f64, enabled: bool, rules_pending: bool, armed: bool) -> Self {
        if enabled && !rules_pending && !armed && interval_ms > 0. {
            Self::Set {
                timer: Timer::Periodic,
                delay_ms: Some(interval_ms),
            }
        } else {
            Self::Keep
        }
    }

    pub const DEBOUNCE_MS: f64 = 100.;

    pub fn debounce(delay: Option<f64>) -> Self {
        Self::Set {
            timer: Timer::Push,
            delay_ms: Some(delay.unwrap_or(Self::DEBOUNCE_MS)),
        }
    }
}
