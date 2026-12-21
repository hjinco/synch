//! Local pressure is sampled while a permit is still live. Combined scans
//! keep atomic admission and report separate read and digest durations.
use super::{ByteBudget, ResourceProfile, Stage};
use std::sync::{Arc, Mutex};
use sync_platform::Bytes;

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct LocalTuning {
    pub cpu: bool,
    pub disk: bool,
    pub read_ahead: bool,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalMetrics {
    pub scan_files: u64,
    pub scan_bytes: u64,
    pub scan_read_ms: f64,
    pub scan_digest_ms: f64,
    pub cpu_changes: u64,
    pub disk_changes: u64,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PlanningMetrics {
    pub calls: u64,
    pub bytes: u64,
    pub discarded_bytes: u64,
    pub peak_read_bytes: u64,
    pub window_changes: u64,
}

/// Detached workers can report one pass without sharing the admission ledger.
#[derive(Clone, Default)]
pub struct PlanningReads {
    pub adaptive: bool,
    totals: Option<Arc<Mutex<PlanningMetrics>>>,
}

impl PlanningReads {
    pub fn finish(&self, pass: PlanningMetrics, accepted: bool) {
        let Some(totals) = &self.totals else { return };
        let mut totals = totals.lock().unwrap_or_else(|e| e.into_inner());
        totals.calls += pass.calls;
        totals.bytes += pass.bytes;
        totals.peak_read_bytes = totals.peak_read_bytes.max(pass.peak_read_bytes);
        totals.window_changes += pass.window_changes;
        if !accepted {
            totals.discarded_bytes += pass.bytes;
        }
    }
}

#[derive(Default)]
pub(super) struct Controller {
    options: LocalTuning,
    cpu: Lane,
    disk: Lane,
}

impl Controller {
    pub fn reset(&mut self, cpu: bool, disk: bool) {
        if cpu {
            self.cpu = Lane::default();
        }
        if disk {
            self.disk = Lane::default();
        }
    }
}

#[derive(Default)]
struct Lane {
    last: Option<f64>,
    samples: u32,
    slow: u32,
    since: f64,
    trial: Option<Trial>,
    retry: f64,
}

struct Trial {
    started: f64,
    baseline: f64,
}

const BATCH: u32 = 16;
const SLOW_MS: f64 = 8.;
const IDLE_MS: f64 = 5_000.;

impl Lane {
    // Probe a lower width under sustained contention. Keep it only if
    // service improves and completed jobs/s stays within 10% of baseline.
    fn observe(
        &mut self,
        started: f64,
        now: f64,
        ms: f64,
        busy: bool,
        width: u64,
        cap: u64,
    ) -> u64 {
        if cap <= 1
            || !ms.is_finite()
            || ms < 0.
            || !now.is_finite()
            || !started.is_finite()
            || started > now
        {
            return width;
        }
        if self
            .last
            .is_some_and(|last| now < last || now - last > IDLE_MS)
        {
            *self = Self::default();
            return cap;
        }
        if !busy {
            // A break in demand invalidates the rate comparison. Undo any
            // unverified reduction and let an accepted one expire on idle.
            self.samples = 0;
            self.slow = 0;
            return if self.trial.take().is_some() {
                (width + 1).min(cap)
            } else {
                width
            };
        }
        self.last = Some(now);
        if now < self.retry
            || self
                .trial
                .as_ref()
                .is_some_and(|trial| started < trial.started)
        {
            return width;
        }
        if self.samples == 0 {
            self.since = now;
        }
        self.samples += 1;
        self.slow += u32::from(ms >= SLOW_MS);
        if self.samples < BATCH {
            return width;
        }
        let elapsed = now - self.since;
        let slow = self.slow >= BATCH / 2;
        self.samples = 0;
        self.slow = 0;
        if let Some(trial) = self.trial.take() {
            if slow || elapsed <= 0. || elapsed > trial.baseline / 0.9 {
                self.retry = now + 1000.;
                return (width + 1).min(cap);
            }
            self.retry = now + 500.;
        } else if slow && width > 1 && elapsed > 0. {
            self.trial = Some(Trial {
                started: now,
                baseline: elapsed,
            });
            return width - 1;
        } else if !slow && width < cap {
            self.retry = now + 500.;
            return width + 1;
        }
        width
    }
}

impl<B: Bytes + Clone, E: Clone> ByteBudget<B, E> {
    /// Opt in independently of HTTP. Changing experiments restores only
    /// the widths previously managed by the local policy.
    pub fn set_local_tuning(&self, options: LocalTuning) -> Result<(), E> {
        self.check()?;
        let mut ledger = self.inner.borrow_mut();
        let Some(schedule) = ledger.schedule.as_mut() else {
            drop(ledger);
            return Err((self.invalid)("Budget has no scheduler."));
        };
        let mut targets = schedule.targets;
        let mut controller = schedule.local.take().unwrap_or_default();
        if controller.options.cpu && !options.cpu {
            targets.cpu_jobs = schedule.limits.cpu_jobs;
            controller.cpu = Lane::default();
        }
        if controller.options.disk && !options.disk {
            targets.disk_reads = schedule.limits.disk_reads;
            controller.disk = Lane::default();
        }
        controller.options = options;
        schedule.local = (options != LocalTuning::default()).then_some(controller);
        drop(ledger);
        self.apply_targets(targets, false);
        Ok(())
    }

    pub fn measure_scan(&self) -> bool {
        let ledger = self.inner.borrow();
        ledger.schedule.as_ref().is_some_and(|s| {
            ledger.metrics.is_some()
                || s.local
                    .as_ref()
                    .is_some_and(|local| local.options.cpu || local.options.disk)
        })
    }

    /// Worker-safe aggregates only. The admission ledger stays on the executor.
    pub fn planning_reads(&self) -> PlanningReads {
        let ledger = self.inner.borrow();
        let Some(schedule) = ledger
            .schedule
            .as_ref()
            .filter(|s| s.profile == ResourceProfile::Cli)
        else {
            return PlanningReads::default();
        };
        PlanningReads {
            adaptive: schedule
                .local
                .as_ref()
                .is_some_and(|s| s.options.read_ahead),
            totals: schedule.planning.clone(),
        }
    }

    pub fn scan_completed(&self, started: f64, now: f64, bytes: u64, read_ms: f64, digest_ms: f64) {
        if self.reason().is_some()
            || ![started, now, read_ms, digest_ms]
                .iter()
                .all(|v| v.is_finite() && *v >= 0.)
        {
            return;
        }
        if let Some(metrics) = &mut self.inner.borrow_mut().metrics {
            let local = metrics.local.get_or_insert_default();
            local.scan_files += 1;
            local.scan_bytes = local.scan_bytes.saturating_add(bytes);
            local.scan_read_ms += read_ms;
            local.scan_digest_ms += digest_ms;
        }
        self.observe_local(started, now, Some(read_ms), Some(digest_ms));
    }

    pub fn local_completed(&self, stage: Stage, started: f64, now: f64) {
        if self.reason().is_some() {
            return;
        }
        let ms = Some(now - started);
        match stage {
            Stage::Disk => self.observe_local(started, now, ms, None),
            Stage::Cpu => self.observe_local(started, now, None, ms),
            _ => {}
        }
    }

    // Observe both halves of a scan against the same queue. Applying a
    // target can wake another session and change demand synchronously.
    fn observe_local(&self, started: f64, now: f64, disk: Option<f64>, cpu: Option<f64>) {
        let mut ledger = self.inner.borrow_mut();
        let super::Budget {
            schedule, waiting, ..
        } = &mut *ledger;
        let Some(schedule) = schedule else { return };
        let Some(local) = &mut schedule.local else {
            return;
        };
        let mut targets = schedule.targets;
        let active = schedule.used;
        let cap = schedule.limits;
        if let Some(ms) = cpu.filter(|_| local.options.cpu) {
            let busy =
                active.cpu >= targets.cpu_jobs && waiting.iter().any(|w| w.request.cost().cpu > 0);
            targets.cpu_jobs =
                local
                    .cpu
                    .observe(started, now, ms, busy, targets.cpu_jobs, cap.cpu_jobs);
        }
        if let Some(ms) = disk.filter(|_| local.options.disk) {
            let busy = active.disk >= targets.disk_reads
                && waiting.iter().any(|w| w.request.cost().disk > 0);
            targets.disk_reads =
                local
                    .disk
                    .observe(started, now, ms, busy, targets.disk_reads, cap.disk_reads);
        }
        if targets == schedule.targets {
            return;
        }
        drop(ledger);
        self.apply_targets(targets, false);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_trial_ignores_stragglers_from_the_previous_width() {
        let mut lane = Lane::default();
        let mut width = 2;
        for i in 1..=16 {
            let now = 10. * i as f64;
            width = lane.observe(now - 10., now, 10., true, width, 2);
        }
        assert_eq!(width, 1);
        assert_eq!(lane.observe(151., 169., 18., true, width, 2), 1);
        for i in 1..=15 {
            let now = 170. + 10. * i as f64;
            width = lane.observe(now - 10., now, 10., true, width, 2);
        }
        assert_eq!(width, 1);
        assert_eq!(lane.observe(320., 330., 10., true, width, 2), 2);
    }

    #[test]
    fn interrupted_batches_cannot_start_or_keep_a_trial() {
        // A previously accepted reduction must survive an interrupted trial.
        let mut lane = Lane::default();
        for i in 1..=15 {
            let now = 10. + 5. * i as f64;
            assert_eq!(lane.observe(now - 10., now, 10., true, 2, 8), 2);
        }
        assert_eq!(lane.observe(80., 90., 10., false, 2, 8), 2);
        assert_eq!(lane.observe(90., 100., 10., true, 2, 8), 2);
        let mut width = 2;
        for i in 1..=15 {
            let now = 100. + 5. * i as f64;
            width = lane.observe(now - 10., now, 10., true, width, 8);
        }
        assert_eq!(width, 1);
        assert_eq!(lane.observe(198., 200., 2., false, width, 8), 2);
    }

    #[test]
    fn rejects_a_slower_trial_and_ignores_idle_or_invalid_measurements() {
        let mut lane = Lane::default();
        let mut width = 2;
        for i in 1..=16 {
            let now = 10. * i as f64;
            width = lane.observe(now - 10., now, 10., true, width, 2);
        }
        assert_eq!(width, 1);
        for i in 1..=16 {
            let now = 160. + 15. * i as f64;
            width = lane.observe(now - 2., now, 2., true, width, 2);
        }
        assert_eq!(width, 2);
        for i in 1..=16 {
            let now = 400. + 15. * i as f64;
            width = lane.observe(now - 10., now, 10., true, width, 2);
        }
        assert_eq!(width, 2);
        assert_eq!(lane.observe(700., 700., f64::NAN, true, 2, 2), 2);
        assert_eq!(lane.observe(710., 710., 50., true, 1, 1), 1);
        assert_eq!(lane.observe(20_000., 20_000., 1., true, 1, 2), 2);
    }
}
