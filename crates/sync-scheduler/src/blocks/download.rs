use super::{HttpSample, MAX_DOWNLOAD, SAMPLE_COUNT, Targets, recent};

#[derive(Default)]
pub(super) struct Download {
    // Shortest recent control request, including host/server overhead.
    rtt: Option<(f64, f64)>,
    last: Option<f64>,
    batch: Batch,
    candidate: Option<f64>,
    target: Option<(usize, u64)>,
}

#[derive(Default)]
struct Batch {
    started: Option<f64>,
    count: u32,
    bytes: u64,
}

impl Download {
    pub(super) fn control(&mut self, started: f64, finished: f64) {
        let duration = finished - started;
        if !duration.is_finite() || duration < 1. {
            return;
        }
        if let Some((at, best)) = self.rtt
            && (finished < at || recent(at, finished) && best <= duration)
        {
            return;
        }
        self.rtt = Some((finished, duration));
    }

    pub(super) fn apply(&self, now: f64, targets: &mut Targets) {
        if let Some((width, bytes)) = self.target
            && self.last.is_some_and(|at| recent(at, now))
        {
            targets.download = width;
            targets.download_bytes = Some(bytes);
        }
    }

    pub(super) fn stale(&self, now: f64) -> bool {
        self.last.is_some_and(|last| now < last)
    }

    pub(super) fn observe(&mut self, request: HttpSample) {
        let now = request.finished;
        if self.last.is_some_and(|last| !recent(last, now)) {
            self.batch = Batch::default();
            self.candidate = None;
            self.target = None;
        }
        let Some((_, rtt)) = self.rtt.filter(|(at, _)| recent(*at, now)) else {
            return;
        };
        self.last = Some(now);
        let batch = &mut self.batch;
        let first = batch.started.get_or_insert(request.started);
        *first = first.min(request.started);
        batch.count += 1;
        batch.bytes = batch.bytes.saturating_add(request.bytes);
        if batch.count < SAMPLE_COUNT {
            return;
        }
        // Count parallel requests over their common span. Allow one more
        // block for ordered assembly and half an RTT for delivery jitter.
        let elapsed = now - *first;
        let bytes = std::mem::take(batch).bytes as f64;
        let mean = bytes / f64::from(SAMPLE_COUNT);
        let estimate =
            (1.5 * bytes / elapsed * rtt + mean).clamp(2. * mean, MAX_DOWNLOAD as f64 * mean);
        // Require two consistent independent samples. Ignore fluctuations
        // within a quarter of the last published byte target.
        let Some(previous) = self.candidate.replace(estimate) else {
            return;
        };
        if (estimate - previous).abs() > previous * 0.25 {
            return;
        }
        let goal = (estimate + previous) / 2.;
        if self
            .target
            .is_some_and(|(_, before)| (goal - before as f64).abs() <= before as f64 * 0.25)
        {
            return;
        }
        self.candidate = None;
        let width = (goal / mean).ceil().clamp(2., MAX_DOWNLOAD as f64) as usize;
        self.target = Some((width, goal.ceil() as u64));
    }
}
