use super::Admission;
use std::collections::VecDeque;

#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Direction {
    Upload,
    Download,
}

impl Direction {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Upload => "upload",
            Self::Download => "download",
        }
    }
}

struct Lane<J> {
    policy: Admission,
    waiting: VecDeque<J>,
    active: usize,
}

impl<J> Default for Lane<J> {
    fn default() -> Self {
        Self {
            policy: Admission::default(),
            waiting: VecDeque::new(),
            active: 0,
        }
    }
}

impl<J> Lane<J> {
    fn admit(&mut self, now: f64) -> Vec<J> {
        let count = self.policy.admit(now, self.active, self.waiting.len());
        self.active += count;
        self.waiting.drain(..count).collect()
    }
}

/// A job is active as soon as it is admitted, even if its host has yet to poll it.
/// Report the outcome before notifying the caller, then release the slot. This
/// lets a caller close the queue from its completion handler before more work starts.
pub struct Transfers<J> {
    upload: Lane<J>,
    download: Lane<J>,
    closed: bool,
}

impl<J> Default for Transfers<J> {
    fn default() -> Self {
        Self {
            upload: Lane::default(),
            download: Lane::default(),
            closed: false,
        }
    }
}

impl<J> Transfers<J> {
    fn lane(&mut self, direction: Direction) -> &mut Lane<J> {
        match direction {
            Direction::Upload => &mut self.upload,
            Direction::Download => &mut self.download,
        }
    }

    pub fn submit(&mut self, direction: Direction, job: J, now: f64) -> Result<Vec<J>, J> {
        if self.closed {
            return Err(job);
        }
        let lane = self.lane(direction);
        lane.waiting.push_back(job);
        Ok(lane.admit(now))
    }

    pub fn succeeded(&mut self, direction: Direction, bytes: f64, duration: f64) {
        self.lane(direction).policy.succeeded(bytes, duration);
    }

    pub fn failed(&mut self, direction: Direction, now: f64, congested: bool) {
        self.lane(direction).policy.failed(now, congested);
    }

    pub fn release(&mut self, direction: Direction, now: f64) -> Vec<J> {
        let lane = self.lane(direction);
        lane.active -= 1;
        lane.admit(now)
    }

    /// Return queued jobs for rejection. Admitted jobs retain their slots until release.
    pub fn close(&mut self) -> Vec<J> {
        self.closed = true;
        self.upload
            .waiting
            .drain(..)
            .chain(self.download.waiting.drain(..))
            .collect()
    }

    pub fn drained(&self) -> bool {
        self.closed && self.upload.active == 0 && self.download.active == 0
    }
}
