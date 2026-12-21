//! One HTTP controller per ledger. Only completed content requests earn
//! probes. Throttling on control requests also backs off the shared target.
use super::{ByteBudget, FixedProfile, Kind, Policy, ResourceLimits};
use sync_platform::Bytes;

const WINDOW_MS: f64 = 500.;
const EXPIRY_MS: f64 = 10_000.;
const COOLDOWN_MS: f64 = 5_000.;

/// Milliseconds on the same clock across all sessions of a budget.
pub struct HttpSample {
    pub started: f64,
    pub finished: f64,
    pub bytes: u64,
    /// For notes, include time waiting for payload admission and local work.
    pub note_ms: Option<f64>,
}

#[derive(Default)]
struct Window {
    start: Option<f64>,
    bytes: f64,
    service: f64,
    notes: Vec<f64>,
    count: usize,
    busy: usize,
    queued: usize,
}

#[derive(Clone, Copy)]
struct Sample {
    rate: f64,
    service: f64,
    note_p95: Option<f64>,
    queue: f64,
    busy: bool,
}

impl Window {
    fn push(&mut self, request: HttpSample, queued: usize, saturated: bool) -> Option<Sample> {
        let elapsed = request.finished - *self.start.get_or_insert(request.started);
        self.bytes += request.bytes as f64;
        self.service += request.finished - request.started;
        self.count += 1;
        self.busy += usize::from(saturated);
        self.queued += queued;
        if let Some(ms) = request.note_ms {
            self.notes.push(ms);
        }
        if elapsed < WINDOW_MS && self.count < 256 || self.count < 8 {
            return None;
        }
        let mut window = std::mem::take(self);
        // Batches drain in waves. Require several observations of a full
        // window with demand behind it before trying another slot.
        let busy = window.busy >= 2 && window.busy * 5 >= window.count;
        window.notes.sort_unstable_by(f64::total_cmp);
        let rank = (window.notes.len() * 95).div_ceil(100);
        Some(Sample {
            busy,
            rate: window.bytes / elapsed,
            service: window.service / window.count as f64,
            note_p95: rank.checked_sub(1).map(|i| window.notes[i]),
            queue: window.queued as f64 / window.count as f64,
        })
    }
}

#[derive(Default)]
pub(super) struct Controller {
    pub seed: u64,
    window: Window,
    previous: Option<Sample>,
    probing: bool,
    last: Option<f64>,
    changed: Option<f64>,
    retry: f64,
    decrease: f64,
}

impl Controller {
    pub fn reset(&mut self) {
        *self = Self {
            seed: self.seed,
            ..Default::default()
        };
    }

    fn backoff(&mut self, now: f64, target: u64) -> u64 {
        if now < self.decrease {
            return target;
        }
        self.reset();
        self.last = Some(now);
        self.changed = Some(now);
        self.retry = now + COOLDOWN_MS;
        self.decrease = now + WINDOW_MS;
        (target / 2).max(1)
    }

    fn observe(
        &mut self,
        request: HttpSample,
        queued: usize,
        busy: bool,
        target: u64,
        cap: u64,
    ) -> u64 {
        let now = request.finished;
        if !now.is_finite()
            || !request.started.is_finite()
            || now <= request.started
            || request.bytes == 0
            || request.note_ms.is_some_and(|ms| !ms.is_finite() || ms < 0.)
        {
            return target;
        }
        if self
            .last
            .is_some_and(|last| now < last || now - last >= EXPIRY_MS)
        {
            let rollback = self.probing;
            self.reset();
            if rollback {
                return target - 1;
            }
        }
        self.last = Some(now);
        // Ignore the tail of the previous window after a target change.
        if self.changed.is_some_and(|at| request.started < at) {
            return target;
        }
        let Some(sample) = self.window.push(request, queued, busy) else {
            return target;
        };
        let next = self.decide(sample, now, target, cap);
        if next != target {
            self.changed = Some(now);
        }
        next
    }

    fn decide(&mut self, sample: Sample, now: f64, target: u64, cap: u64) -> u64 {
        if !sample.busy {
            self.previous = None;
            if std::mem::take(&mut self.probing) {
                self.retry = now + COOLDOWN_MS;
                return target - 1;
            }
            return target;
        }
        if let Some(base) = self.previous {
            let growing = sample.queue > base.queue * 1.25 + 0.5;
            let slower = sample.service > base.service * 1.5;
            if growing || slower && sample.rate < base.rate * 0.8 {
                return self.backoff(now, target);
            }
            if self.probing {
                self.probing = false;
                self.previous = None;
                let notes_ok = match (base.note_p95, sample.note_p95) {
                    (Some(before), Some(after)) => after <= before,
                    (None, None) => true,
                    _ => false,
                };
                if !notes_ok || slower || sample.rate < base.rate * 1.05 {
                    self.retry = now + COOLDOWN_MS;
                    return target - 1;
                }
                return target;
            }
        }
        self.previous = Some(sample);
        if now >= self.retry && target < cap {
            self.probing = true;
            return target + 1;
        }
        target
    }
}

enum Feedback {
    Completed(HttpSample),
    Congested(f64),
}

impl<B: Bytes + Clone, E: Clone> ByteBudget<B, E> {
    /// Same byte and stage limits as fixed. HTTP can use the full dispatch
    /// window, subject to both explicit caps. Start at the fixed width.
    pub fn adaptive(
        profile: FixedProfile,
        total: Option<f64>,
        host: ResourceLimits,
        overrides: ResourceLimits,
        invalid: fn(&str) -> E,
    ) -> Result<Self, E> {
        let budget = Self::fixed(profile, total, host, overrides, invalid)?;
        {
            let mut ledger = budget.inner.borrow_mut();
            let schedule = ledger.fixed.as_mut().unwrap();
            let limits = &mut schedule.limits;
            let seed = limits.http_requests;
            limits.http_requests = (limits.max_blocks + limits.lookahead)
                .max(seed)
                .min(host.http_requests)
                .min(overrides.http_requests);
            schedule.adaptive = Some(Controller {
                seed,
                ..Default::default()
            });
        }
        Ok(budget)
    }

    pub fn adaptive_http(&self) -> bool {
        self.inner
            .borrow()
            .fixed
            .as_ref()
            .is_some_and(|s| s.adaptive.is_some())
    }

    /// Sample before releasing the HTTP permit so demand includes this request.
    pub fn http_completed(&self, request: HttpSample) {
        self.update_http(Feedback::Completed(request));
    }

    pub fn http_congested(&self, now: f64) {
        if now.is_finite() {
            self.update_http(Feedback::Congested(now));
        }
    }

    fn update_http(&self, feedback: Feedback) {
        if self.reason().is_some() {
            return;
        }
        let targets = {
            let mut ledger = self.inner.borrow_mut();
            let super::Budget { fixed, waiting, .. } = &mut *ledger;
            let Some(schedule) = fixed else { return };
            let Some(controller) = &mut schedule.adaptive else {
                return;
            };
            let mut targets = schedule.targets;
            let target = targets.http_requests;
            targets.http_requests = match feedback {
                Feedback::Congested(now) => controller.backoff(now, target),
                Feedback::Completed(request) => {
                    let used = schedule.used;
                    // A protected payload can be waiting on the HTTP window
                    // before it reaches its first HTTP stage.
                    let mut queued = 0;
                    let mut bulk = false;
                    for w in waiting {
                        let cost = w.request.cost();
                        bulk |= cost.bulk_http > 0;
                        if cost.http > 0
                            || w.request.kind == Kind::Payload
                                && w.request.policy == Policy::Protected
                                && schedule.flow.usage.protected >= target
                        {
                            queued += 1;
                        }
                    }
                    let saturated =
                        used.http >= target || bulk && used.bulk_http >= (target - 1).max(1);
                    controller.observe(
                        request,
                        queued,
                        saturated && queued > 0,
                        target,
                        schedule.limits.http_requests,
                    )
                }
            };
            targets
        };
        self.apply_targets(targets, false);
    }
}

#[cfg(test)]
mod tests;
