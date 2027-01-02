//! Speculation is optional. Each manifest keeps one lane for progress and
//! still has to obtain a live byte and payload grant for every successor.
use crate::http::{COOLDOWN_MS, HttpSample, WINDOW_MS};

mod download;
mod upload;
pub use upload::{Admission, Preparation, UploadSample};

const EXPIRY_MS: f64 = 30_000.;
const SAMPLE_COUNT: u32 = 4;
const MAX_DOWNLOAD: usize = 8;
const MAX_UPLOAD: usize = 4;

#[derive(Clone, Copy)]
pub enum Window<'a> {
    Upload {
        independent_reads: bool,
        preparation: &'a Preparation,
    },
    Download,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Targets {
    pub upload: usize,
    pub download: usize,
    pub download_bytes: Option<u64>,
}

impl Default for Targets {
    fn default() -> Self {
        Self {
            upload: 2,
            download: 4,
            download_bytes: None,
        }
    }
}

impl Window<'_> {
    /// Include the ordered consumer. A large head may exceed the soft
    /// byte target. Never strand it, or revoke a previously granted lane.
    pub fn allows(self, targets: Targets, count: usize, bytes: u64, next: u64) -> bool {
        if count == 0 {
            return true;
        }
        match self {
            Self::Upload {
                independent_reads, ..
            } => independent_reads && count < targets.upload,
            Self::Download => {
                count < targets.download
                    && targets
                        .download_bytes
                        .is_none_or(|cap| bytes.saturating_add(next) <= cap)
            }
        }
    }
}

#[derive(Default)]
pub struct Controller {
    download: download::Download,
    resume: Option<f64>,
}

fn recent(last: f64, now: f64) -> bool {
    (0.0..EXPIRY_MS).contains(&(now - last))
}

impl Controller {
    pub fn targets(&self, now: f64) -> Targets {
        if self.resume.is_some_and(|until| now < until) {
            return Targets {
                upload: 1,
                download: 1,
                download_bytes: None,
            };
        }
        let mut targets = Targets::default();
        self.download.apply(now, &mut targets);
        targets
    }

    pub fn backoff(&mut self, now: f64) {
        // Coalesce the same burst as the HTTP controller. A later
        // throttle starts a fresh quiet period, even during backoff.
        let resume = now + COOLDOWN_MS;
        if now.is_finite() && self.resume.is_none_or(|until| resume - until >= WINDOW_MS) {
            *self = Self {
                resume: Some(resume),
                ..Self::default()
            };
        }
    }

    fn accepts(&self, started: f64, finished: f64) -> bool {
        started.is_finite()
            && finished.is_finite()
            && finished > started
            && self.resume.is_none_or(|until| started >= until)
    }

    pub fn control(&mut self, started: f64, finished: f64) {
        if self.accepts(started, finished) {
            self.download.control(started, finished);
        }
    }

    pub fn download(&mut self, sample: HttpSample) {
        if self.accepts(sample.started, sample.finished)
            && sample.note_ms.is_none()
            && sample.bytes >= 256 << 10
            && !self.download.stale(sample.finished)
        {
            self.download.observe(sample);
        }
    }

    pub fn upload_depth(&self, preparation: &Preparation, now: f64) -> usize {
        if self.resume.is_some_and(|until| now < until) {
            return 1;
        }
        preparation.width(now, self.resume)
    }

    /// A fresh PUT can tune only its own manifest. Never carry an
    /// unconfirmed trial through a throttle.
    pub fn uploaded(&self, preparation: &Preparation, sample: UploadSample, pressure: bool) {
        if self.accepts(sample.previous, sample.finished)
            && self.accepts(sample.admission.at, sample.finished)
            && sample.ready >= sample.admission.at
            && sample.ready <= sample.finished
            && sample.bytes >= 256 << 10
        {
            preparation.observe(sample, pressure, self.resume);
        }
    }
}

#[cfg(test)]
mod tests;
