//! Uploads and downloads have independent FIFO queues and adaptive limits.
//! Hosts provide monotonic milliseconds and execute admitted jobs outside the queue.

mod driver;
mod queue;
pub use driver::{Driver, Host, UploadFailure};
pub use queue::Direction;
use queue::Transfers;

/// The server's answer to one blob upload.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Uploaded {
    Ready,
    Quota,
    TooLarge,
}

impl Uploaded {
    /// Other failures keep their original error for retry and session handling.
    pub fn rejection(status: u16, code: &str) -> Option<Self> {
        match (status, code) {
            (413, "quota_exceeded") => Some(Self::Quota),
            (413, _) => Some(Self::TooLarge),
            _ => None,
        }
    }
}

/// A duplicate upload needs no retry and contributes no new bytes to throughput.
pub fn rejected_upload_bytes(status: u16) -> Option<f64> {
    (status == 409).then_some(0.)
}

pub fn congested(status: Option<u16>, name: Option<&str>, code: Option<&str>) -> bool {
    matches!(status, Some(408 | 429 | 502..=504))
        || name == Some("TimeoutError")
        || matches!(code, Some("ETIMEDOUT" | "ESOCKETTIMEDOUT"))
}

const MAX_ACTIVE: usize = 12;
const PROBE_COOLDOWN_MS: f64 = 10_000.0;
const DECREASE_COOLDOWN_MS: f64 = 5_000.0;
const OBSERVATION_EXPIRY_MS: f64 = 10_000.0;

#[derive(Clone, Copy)]
struct Sample {
    rate: f64,
    latency: f64,
}

#[derive(Clone, Copy, Default)]
enum Observation {
    #[default]
    Empty,
    Steady {
        sample: Sample,
        degraded: bool,
    },
    // The current limit includes one extra slot until the next sample.
    Probing(Sample),
}

struct Policy {
    limit: usize,
    observation: Observation,
    next_probe: f64,
    next_decrease: f64,
}

impl Default for Policy {
    fn default() -> Self {
        // Short syncs often finish before the first observation.
        Self {
            limit: 8,
            observation: Observation::Empty,
            next_probe: 0.0,
            next_decrease: 0.0,
        }
    }
}

impl Policy {
    fn observe(&mut self, sample: Sample, now: f64) {
        match self.observation {
            Observation::Probing(base) => {
                let improved =
                    sample.rate >= base.rate * 1.1 && sample.latency <= base.latency * 2.0;
                if !improved {
                    self.limit -= 1;
                }
                self.observation = Observation::Empty;
                self.next_probe = if improved {
                    now
                } else {
                    now + PROBE_COOLDOWN_MS
                };
            }
            Observation::Steady {
                sample: base,
                degraded,
            } if sample.rate < base.rate * 0.7 && sample.latency > base.latency * 1.5 => {
                if degraded {
                    self.congested(now);
                } else {
                    self.observation = Observation::Steady {
                        sample: base,
                        degraded: true,
                    };
                }
            }
            _ if now >= self.next_probe && self.limit < MAX_ACTIVE => {
                self.limit += 1;
                self.observation = Observation::Probing(sample);
            }
            _ => {
                self.observation = Observation::Steady {
                    sample,
                    degraded: false,
                }
            }
        }
    }

    fn congested(&mut self, now: f64) {
        // Several requests can report the same overload.
        if now < self.next_decrease {
            return;
        }
        self.limit = (self.limit / 2).max(1);
        self.observation = Observation::Empty;
        self.next_decrease = now + DECREASE_COOLDOWN_MS;
        self.next_probe = now + PROBE_COOLDOWN_MS;
    }

    fn idle(&mut self) {
        if matches!(self.observation, Observation::Probing(_)) {
            self.limit -= 1;
        }
        self.observation = Observation::Empty;
    }
}

#[derive(Default)]
struct Window {
    elapsed: f64,
    bytes: f64,
    completed: usize,
    duration: f64,
}

#[derive(Default, Clone, Copy)]
enum Demand {
    #[default]
    Idle,
    BusySince(f64),
    PausedSince(f64),
}

#[derive(Default)]
struct Admission {
    policy: Policy,
    window: Window,
    demand: Demand,
}

impl Admission {
    /// Return the number of FIFO requests to start. A lower limit never cancels
    /// work that the host has already started.
    fn admit(&mut self, now: f64, active: usize, queued: usize) -> usize {
        match self.demand {
            Demand::BusySince(start) => self.window.elapsed += now - start,
            Demand::PausedSince(start) if now - start >= OBSERVATION_EXPIRY_MS => {
                self.policy.idle();
                self.window = Window::default();
                self.demand = Demand::Idle;
            }
            _ => {}
        }
        if self.window.elapsed >= 2_000.0 && self.window.completed >= 4 {
            let window = std::mem::take(&mut self.window);
            if window.bytes > 0.0 {
                self.policy.observe(
                    Sample {
                        rate: window.bytes / window.elapsed,
                        latency: window.duration / window.completed as f64,
                    },
                    now,
                );
            }
        }
        let count = queued.min(self.policy.limit.saturating_sub(active));
        // Short gaps between batches pause the clock without discarding samples.
        if queued > count {
            self.demand = Demand::BusySince(now);
        } else if !matches!(self.demand, Demand::PausedSince(_)) {
            self.demand = Demand::PausedSince(now);
        }
        count
    }

    fn succeeded(&mut self, bytes: f64, duration: f64) {
        if matches!(self.demand, Demand::BusySince(_)) {
            self.window.bytes += bytes;
            self.window.completed += 1;
            self.window.duration += duration;
        }
    }

    fn failed(&mut self, now: f64, congested: bool) {
        if congested {
            self.policy.congested(now);
        } else {
            self.policy.idle();
        }
        self.window = Window::default();
        // Other completions can arrive before the host pumps the queue again.
        if matches!(self.demand, Demand::BusySince(_)) {
            self.demand = Demand::Idle;
        }
    }
}

#[cfg(test)]
mod tests;
