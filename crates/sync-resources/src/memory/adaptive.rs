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
    shortest: f64,
    longest: f64,
    notes: Vec<f64>,
    count: usize,
    busy: usize,
    peak: u64,
    min_queued: usize,
    max_queued: usize,
}

#[derive(Clone, Copy)]
struct Sample {
    rate: f64,
    service: f64,
    note_p95: Option<f64>,
    peak: u64,
    min_queued: usize,
    max_queued: usize,
    busy: bool,
    stable: bool,
}

impl Window {
    fn push(
        &mut self,
        request: HttpSample,
        queued: usize,
        saturated: bool,
        active: u64,
    ) -> Option<Sample> {
        let start = self.start.get_or_insert(request.started);
        *start = start.min(request.started);
        let elapsed = request.finished - *start;
        self.bytes += request.bytes as f64;
        let service = request.finished - request.started;
        self.service += service;
        self.shortest = if self.count == 0 {
            service
        } else {
            self.shortest.min(service)
        };
        self.longest = self.longest.max(service);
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
        self.peak = self.peak.max(active);
        // The finishing request still holds its permit. Include siblings
        // draining alongside it, then close the window before the next burst.
        let duration = match (queued, active) {
            (0, 1) if self.peak > 1 => WINDOW_MS / 4.,
            (0, 2..) => WINDOW_MS * 2.,
            _ => WINDOW_MS,
        };
        if self.count < 8 || self.count < 256 && elapsed < duration {
            return None;
        }
        let mut window = std::mem::take(self);
        // Service times overlap. Ignore short local calls and require
        // repeatable latency and real saturation before a wider probe.
        let parallel = window.service / elapsed;
        let stable =
            parallel >= 2. && window.shortest >= 10. && window.longest <= window.shortest * 1.25;
        let busy = window.busy >= 2 && (stable || window.busy * 5 >= window.count);
        let rank = (window.notes.len() * 95).div_ceil(100);
        let note_p95 = rank
            .checked_sub(1)
            .map(|index| *window.notes.select_nth_unstable_by(index, f64::total_cmp).1);
        // Keep the bounded sample buffer for the next observation window.
        window.notes.clear();
        self.notes = window.notes;
        Some(Sample {
            busy,
            peak: window.peak,
            stable,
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
    probe_from: Option<u64>,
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
        // A wide trial must not inflate the limit after throttling.
        let reduced = self
            .probe_from
            .map_or(target / 2, |before| before.div_ceil(2));
        self.reset();
        self.last = Some(now);
        self.changed = Some(now);
        self.retry = now + COOLDOWN_MS;
        self.decrease = now + WINDOW_MS;
        reduced.max(1)
    }

    fn observe(
        &mut self,
        request: HttpSample,
        queued: usize,
        busy: bool,
        active: u64,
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
            let rollback = self.probe_from;
            self.reset();
            if let Some(before) = rollback {
                return before;
            }
        }
        self.last = Some(now);
        // Ignore the tail of the previous window after a target change.
        if self.changed.is_some_and(|at| request.started < at) {
            return target;
        }
        let Some(sample) = self.window.push(request, queued, busy, active) else {
            return target;
        };
        let next = self.decide(sample, now, target, cap);
        if next != target {
            self.changed = Some(now);
        }
        next
    }

    fn decide(&mut self, sample: Sample, now: f64, target: u64, cap: u64) -> u64 {
        if !sample.busy && self.probe_from.is_none() {
            self.previous = None;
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
            if let Some(before) = self.probe_from.take() {
                self.previous = None;
                let notes_ok = match (base.note_p95, sample.note_p95) {
                    (Some(before), Some(after)) => after <= before,
                    (None, None) => true,
                    _ => false,
                };
                // Finishing a whole burst in one turn can empty the queue.
                // Only accept that result if the extra capacity was used.
                let used_probe = sample.busy || sample.peak > before;
                if !used_probe || !notes_ok || slower || sample.rate < base.rate * 1.05 {
                    self.retry = now + COOLDOWN_MS;
                    return before;
                }
                return target;
            }
        }
        self.previous = Some(sample);
        if now >= self.retry && target < cap {
            self.probe_from = Some(target);
            // Try a larger step when the queue empties between bursts.
            // A sustained backlog grows more conservatively.
            let step = if !sample.stable {
                1
            } else if sample.min_queued > 0 {
                target.div_ceil(2)
            } else {
                target
            };
            return (target + step).min(cap);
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
                        used.http,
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
