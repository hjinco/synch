//! One HTTP controller per ledger. Only completed content requests earn
//! probes. Throttling on control requests also backs off the shared target.
use super::{BlockSlot, ByteBudget, ResourceLimits, ResourceProfile, Schedule};
use sync_platform::Bytes;
use sync_scheduler::blocks::{Preparation, Targets, UploadSample, Window};

pub use sync_scheduler::http::HttpSample;

enum Feedback {
    Completed(HttpSample),
    Download(HttpSample),
    Congested(f64),
}

impl Schedule {
    /// A GET probe may borrow idle bulk slots. It never expands the
    /// shared file window or overrides an explicitly pinned target.
    pub(super) fn download_limit(&self, now: f64) -> u64 {
        let demand = self.blocks.targets(now);
        if self.manual_blocks || demand.download_bytes.is_none() {
            return self.targets.blocks;
        }
        self.targets.blocks.max(
            (demand.download as u64)
                .min(self.limits.max_blocks)
                .min(self.targets.http_requests),
        )
    }

    fn block_targets(&self, now: f64, preparation: Option<&Preparation>) -> Targets {
        let mut targets = self.blocks.targets(now);
        if let Some(stream) = preparation {
            targets.upload = self.blocks.upload_depth(stream, now);
        }
        targets.upload = targets.upload.min(self.targets.blocks as usize);
        targets.download = targets.download.min(
            self.download_limit(now)
                .min(self.targets.http_requests.max(2)) as usize,
        );
        if let Some(ref mut bytes) = targets.download_bytes {
            *bytes = (*bytes).min(self.limits.bytes - self.limits.protected_bytes);
        }
        targets
    }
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

    pub fn download_completed(&self, request: HttpSample) {
        self.update_http(Feedback::Download(request));
    }

    pub fn control_completed(&self, started: f64, finished: f64) {
        if self.reason().is_none()
            && let Some(schedule) = &mut self.inner.borrow_mut().schedule
        {
            schedule.blocks.control(started, finished);
        }
    }

    pub fn block_uploaded(&self, preparation: &Preparation, sample: UploadSample) {
        if self.reason().is_some() {
            return;
        }
        let mut ledger = self.inner.borrow_mut();
        let super::Budget {
            schedule: Some(schedule),
            waiting,
            ..
        } = &mut *ledger
        else {
            return;
        };
        let demand = waiting.demand();
        let pressure = demand.cpu > 0
            || demand.disk > 0
            || demand.http > 0
            || schedule.flow.transport.usage().queued > sample.bytes;
        schedule.blocks.uploaded(preparation, sample, pressure);
    }

    pub fn block_targets(&self, now: f64) -> Option<Targets> {
        self.inner
            .borrow()
            .schedule
            .as_ref()
            .map(|s| s.block_targets(now, None))
    }

    /// All sessions share one soft download window. At least the head
    /// of each admitted file can run, even when the target shrinks.
    pub fn try_block_slot(
        &self,
        window: Window<'_>,
        count: usize,
        bytes: u64,
        now: f64,
    ) -> Option<BlockSlot> {
        if self.reason().is_some() {
            return None;
        }
        let ledger = self.inner.borrow();
        let Some(schedule) = &ledger.schedule else {
            return (count == 0).then(BlockSlot::default);
        };
        let transport = &schedule.flow.transport;
        let usage = transport.usage();
        // A live GET is in both sets. Never add them together.
        let active = usage
            .download_window
            .max(usage.queued.saturating_add(usage.in_flight));
        let preparation = match window {
            Window::Upload { preparation, .. } => Some(preparation),
            Window::Download => None,
        };
        if !window.allows(
            schedule.block_targets(now, preparation),
            count,
            active,
            bytes,
        ) {
            return None;
        }
        match window {
            Window::Upload { .. } => Some(BlockSlot::default()),
            Window::Download => transport.download_slot(bytes),
        }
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
            match feedback {
                Feedback::Congested(now) => schedule.blocks.backoff(now),
                Feedback::Download(request) => schedule.blocks.download(request),
                Feedback::Completed(_) => {}
            }
            let controller = &mut schedule.http;
            let mut targets = schedule.targets;
            let target = targets.http_requests;
            targets.http_requests = match feedback {
                Feedback::Congested(now) => controller.backoff(now, target),
                Feedback::Completed(request) | Feedback::Download(request) => {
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
