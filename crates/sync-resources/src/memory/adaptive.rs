//! One HTTP controller per ledger. Only completed content requests earn
//! probes. Throttling on control requests also backs off the shared target.
use super::{ByteBudget, ResourceLimits, ResourceProfile};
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
    min_queued: usize,
    max_queued: usize,
}

#[derive(Clone, Copy)]
struct Sample {
    rate: f64,
    service: f64,
    note_p95: Option<f64>,
    min_queued: usize,
    max_queued: usize,
    busy: bool,
}

impl Window {
    fn push(&mut self, request: HttpSample, queued: usize, saturated: bool) -> Option<Sample> {
        let elapsed = request.finished - *self.start.get_or_insert(request.started);
        self.bytes += request.bytes as f64;
        self.service += request.finished - request.started;
        self.count += 1;
        self.busy += usize::from(saturated);
        self.min_queued = if self.count == 1 {
            queued
        } else {
            self.min_queued.min(queued)
        };
        self.max_queued = self.max_queued.max(queued);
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
        let rank = (window.notes.len() * 95).div_ceil(100);
        let note_p95 = rank
            .checked_sub(1)
            .map(|index| *window.notes.select_nth_unstable_by(index, f64::total_cmp).1);
        // Keep the bounded sample buffer for the next observation window.
        window.notes.clear();
        self.notes = window.notes;
        Some(Sample {
            busy,
            rate: window.bytes / elapsed,
            service: window.service / window.count as f64,
            note_p95,
            min_queued: window.min_queued,
            max_queued: window.max_queued,
        })
    }
}

#[derive(Default)]
pub(super) struct Controller {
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
        *self = Self::default();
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
            // Draining a page and refilling the next one can double the
            // mean queue at unchanged service time. Only a sustained rise
            // in queued work signals pressure on its own.
            let growing = base.min_queued != 0
                && sample.min_queued as f64 > base.max_queued as f64 * 1.25 + 0.5;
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
    /// HTTP starts at the adaptive profile width and can grow to the dispatch window.
    /// Apply host and caller caps after selecting the wider adaptive profile.
    pub fn adaptive(
        profile: ResourceProfile,
        total: Option<f64>,
        host: ResourceLimits,
        overrides: ResourceLimits,
        invalid: fn(&str) -> E,
    ) -> Result<Self, E> {
        let limits = profile.resolve(total, host, overrides).map_err(invalid)?;
        Self::scheduled(profile, limits, invalid)
    }

    /// Application defaults. Sequential planning read-ahead remains experimental.
    pub fn for_sync(
        profile: ResourceProfile,
        host: ResourceLimits,
        invalid: fn(&str) -> E,
    ) -> Result<Self, E> {
        let budget = Self::adaptive(profile, None, host, ResourceLimits::default(), invalid)?;
        budget.set_local_tuning(super::LocalTuning {
            cpu: true,
            disk: true,
            read_ahead: false,
        })?;
        Ok(budget)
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
            let super::Budget {
                schedule, waiting, ..
            } = &mut *ledger;
            let Some(schedule) = schedule else { return };
            let controller = &mut schedule.http;
            let mut targets = schedule.targets;
            let target = targets.http_requests;
            targets.http_requests = match feedback {
                Feedback::Congested(now) => controller.backoff(now, target),
                Feedback::Completed(request) => {
                    let used = schedule.used;
                    // Only queued HTTP stages represent wire demand. Several
                    // prepared payloads can share the next request.
                    let demand = waiting.demand();
                    let queued = demand.http as usize;
                    let bulk = demand.bulk_http > 0;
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
            if targets.http_requests == target {
                return;
            }
            if !schedule.manual_blocks {
                // Keep one request waiting while probing the live dispatch window.
                let limits = schedule.limits;
                targets.blocks = (targets.http_requests.saturating_sub(targets.lookahead) + 1)
                    .clamp(limits.initial_blocks, limits.max_blocks);
            }
            targets
        };
        self.apply_targets(targets, false);
    }
}

#[cfg(test)]
mod tests;
