use super::{COOLDOWN_MS, MAX_UPLOAD, SAMPLE_COUNT, Targets, recent};
use std::cell::RefCell;

/// One slot in the ordered preparation queue, after a successful grant.
#[derive(Clone, Copy, Debug)]
pub struct Admission {
    pub at: f64,
    pub depth: usize,
}

pub struct UploadSample {
    pub admission: Admission,
    pub previous: f64,
    pub ready: f64,
    pub finished: f64,
    pub bytes: u64,
}

/// Private to one ordered stream. Concurrent manifests cannot validate
/// or roll back another stream's probe.
#[derive(Default)]
pub struct Preparation(RefCell<Upload>);

#[derive(Default)]
struct Upload {
    last: Option<f64>,
    batch: Batch,
    extra: usize,
    // A wider trial must improve end-to-end bytes per millisecond.
    trial: Option<(f64, f64)>,
    retry: Option<f64>,
    baseline: Option<f64>,
}

#[derive(Default)]
struct Batch {
    count: u32,
    waiting: u32,
    ahead: u32,
    bytes: u64,
    elapsed: f64,
    pressure: bool,
}

impl Preparation {
    pub(super) fn width(&self, now: f64, resume: Option<f64>) -> usize {
        let state = self.0.borrow();
        let initial = Targets::default().upload;
        if state.current(now, resume) {
            initial + state.extra
        } else {
            initial
        }
    }

    pub(super) fn observe(&self, sample: UploadSample, pressure: bool, resume: Option<f64>) {
        let mut state = self.0.borrow_mut();
        if state.last.is_some_and(|last| sample.finished < last) {
            return;
        }
        if !state.current(sample.finished, resume) {
            *state = Upload::default();
        }
        state.observe(sample, pressure);
    }
}

impl Upload {
    fn current(&self, now: f64, resume: Option<f64>) -> bool {
        self.last
            .is_some_and(|last| recent(last, now) && resume.is_none_or(|until| last >= until))
    }

    fn observe(&mut self, sample: UploadSample, pressure: bool) {
        let UploadSample {
            admission,
            previous,
            ready,
            finished: now,
            bytes,
        } = sample;
        // A trial must use the additional slot. Ignore the tail of the
        // earlier window, including blocks already prepared at probe time.
        if let Some((at, _)) = self.trial
            && (admission.at < at
                || previous < at
                || admission.depth < Targets::default().upload + self.extra)
        {
            return;
        }
        self.last = Some(now);
        let batch = &mut self.batch;
        let elapsed = now - previous;
        let gap = ready - previous;
        batch.waiting += u32::from(gap > elapsed * 0.15);
        batch.ahead += u32::from(-gap > elapsed * 0.5);
        batch.pressure |= pressure;
        batch.count += 1;
        batch.bytes = batch.bytes.saturating_add(bytes);
        batch.elapsed += elapsed;
        if batch.count < SAMPLE_COUNT {
            return;
        }
        let sample = std::mem::take(batch);
        let rate = sample.bytes as f64 / sample.elapsed;
        let improved = |before: f64| rate >= before * 1.05;
        let starved = sample.waiting >= 3 && !sample.pressure;
        let backlog = sample.ahead >= 3 || sample.pressure;
        if let Some((_, before)) = self.trial.take() {
            if !improved(before) || sample.pressure {
                self.extra -= 1;
                self.retry = Some(now + COOLDOWN_MS);
            }
        } else if self.extra > 0 && backlog && !self.baseline.is_some_and(improved) {
            self.extra -= 1;
            self.retry = Some(now + COOLDOWN_MS);
        } else if starved
            && self.extra + Targets::default().upload < MAX_UPLOAD
            && self.retry.is_none_or(|time| now >= time)
        {
            self.extra += 1;
            self.trial = Some((now, rate));
        }
        self.baseline = Some(rate);
    }
}
