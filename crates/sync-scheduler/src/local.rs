//! Each CPU or disk lane probes its own concurrency independently.
#[derive(Default)]
pub struct Lane {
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
    pub fn observe(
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
