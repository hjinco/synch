//! Fixed profiles select descriptors on the byte ledger itself. No work
//! holds one resource while waiting for the rest of its stage.
use super::{FixedProfile, Policy, ResourceLimits, admission::Slot, pipeline::Flow};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Priority {
    Interactive,
    Note,
    Attachment,
    Bulk,
    Background,
}

#[derive(Clone, Copy, Debug)]
pub enum Purpose {
    Note,
    Control,
    Other,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Stage {
    Cpu,
    Disk,
    ReadAndHash,
    Http,
}

#[derive(Clone, Copy, Debug)]
pub struct Work {
    pub priority: Priority,
    pub purpose: Purpose,
    pub stage: Stage,
    /// Incremental cost. Use zero for a stage carrying an existing grant.
    pub bytes: u64,
}

impl Work {
    pub(super) fn policy(self, limits: ResourceLimits) -> Policy {
        self.purpose.policy(self.bytes, limits)
    }
}

impl Purpose {
    pub(super) fn policy(self, bytes: u64, limits: ResourceLimits) -> Policy {
        if matches!(self, Purpose::Note | Purpose::Control) && bytes <= limits.protected_bytes {
            Policy::Protected
        } else {
            Policy::Bulk
        }
    }
}

pub(super) struct Waiter {
    pub request: Descriptor,
    pub slot: Slot,
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum Kind {
    Standalone,
    Payload,
    /// Permit only, with a live parent reservation held through completion.
    Continuation,
}

pub(super) struct Descriptor {
    pub bytes: f64,
    pub policy: Policy,
    pub work: Option<Work>,
    pub kind: Kind,
    pub arrival: u64,
}

impl Descriptor {
    fn priority(&self) -> usize {
        self.work.map_or(Priority::Attachment, |work| work.priority) as usize
    }

    fn cost(&self) -> Permits {
        Permits::for_stage(self.work.map(|w| w.stage), self.policy)
    }
}

#[derive(Clone, Copy, Default, PartialEq, Eq)]
pub(super) struct Permits {
    cpu: u64,
    disk: u64,
    http: u64,
    bulk_http: u64,
}

impl Permits {
    pub fn for_stage(stage: Option<Stage>, policy: Policy) -> Self {
        let http = matches!(stage, Some(Stage::Http));
        Self {
            cpu: matches!(stage, Some(Stage::Cpu | Stage::ReadAndHash)) as u64,
            disk: matches!(stage, Some(Stage::Disk | Stage::ReadAndHash)) as u64,
            http: http as u64,
            bulk_http: (http && policy.bulk()) as u64,
        }
    }

    fn fits(self, used: Self, limits: ResourceLimits) -> bool {
        used.cpu + self.cpu <= limits.cpu_jobs
            && used.disk + self.disk <= limits.disk_reads
            && used.http + self.http <= limits.http_requests
            && used.bulk_http + self.bulk_http <= (limits.http_requests - 1).max(1)
    }

    pub fn acquire(&mut self, cost: Self) {
        self.cpu += cost.cpu;
        self.disk += cost.disk;
        self.http += cost.http;
        self.bulk_http += cost.bulk_http;
    }

    pub fn release(&mut self, cost: Self) {
        self.cpu -= cost.cpu;
        self.disk -= cost.disk;
        self.http -= cost.http;
        self.bulk_http -= cost.bulk_http;
    }
}

const WEIGHTS: [u8; 5] = [5, 4, 3, 2, 1];
const ROUND: u64 = 15;

pub(super) struct Schedule {
    pub profile: FixedProfile,
    pub limits: ResourceLimits,
    pub used: Permits,
    pub flow: Flow,
    pub grants: u64,
    credits: [u8; 5],
}

impl Schedule {
    pub fn new(profile: FixedProfile, limits: ResourceLimits) -> Self {
        Self {
            profile,
            limits,
            used: Permits::default(),
            flow: Flow::default(),
            grants: 0,
            credits: WEIGHTS,
        }
    }

    fn aged(&self, waiter: &Descriptor) -> bool {
        self.grants - waiter.arrival >= ROUND
    }

    /// Age by actual admissions, never by polls or wall time. Once an old
    /// job needs more bytes, let existing buffers drain and continue taking
    /// small interactive jobs strictly within their protected allowance.
    pub fn select<'a>(
        &self,
        queue: impl Iterator<Item = &'a Descriptor>,
        reserved: f64,
        bulk: f64,
        idle: bool,
        exclusive: bool,
    ) -> Option<usize> {
        let free = self.limits.bytes as f64 - reserved;
        let bulk_free = (self.limits.bytes - self.limits.protected_bytes) as f64 - bulk;
        let fits =
            |w: &Descriptor| w.bytes <= free && (w.policy != Policy::Bulk || w.bytes <= bulk_free);
        let mut available = f64::INFINITY;
        let mut protected_only = false;
        let mut preserve_pair = false;
        let mut keep_bulk = false;
        let mut keep_protected = false;
        let mut best = None;
        let mut draining = exclusive;
        for (index, waiter) in queue.enumerate() {
            // Preserve the queue prefix. Only permit requests for a live
            // operation may pass the barrier, even for zero-byte work.
            if waiter.policy == Policy::Exclusive {
                if index == 0 && idle {
                    return Some(index);
                }
                draining = true;
                continue;
            }
            if draining && waiter.kind != Kind::Continuation {
                continue;
            }
            if waiter.bytes > 0.
                && ((protected_only && waiter.policy == Policy::Bulk) || waiter.bytes > available)
            {
                continue;
            }
            // Saturation is independent of stage permits. An older reader
            // must never block a continuation that can free a payload.
            let preserve = if waiter.policy == Policy::Bulk {
                &mut keep_bulk
            } else {
                &mut keep_protected
            };
            let slots = self.flow.remaining(waiter.policy, self.limits);
            if waiter.kind == Kind::Payload && slots <= u64::from(*preserve) {
                continue;
            }
            let cost = waiter.cost();
            if preserve_pair && (cost.cpu != 0 || cost.disk != 0) {
                continue;
            }
            let bytes_fit = waiter.kind == Kind::Continuation || fits(waiter);
            if !bytes_fit || !cost.fits(self.used, self.limits) {
                if self.aged(waiter) {
                    // Preserve one payload slot against alternating stage
                    // and payload pressure, without blocking continuations.
                    *preserve |= waiter.kind == Kind::Payload;
                    // Protect the allowance even if only the stage is busy.
                    // Otherwise competing jobs can alternate taking the
                    // bytes and the permit forever.
                    if waiter.bytes > 0. {
                        if waiter.policy == Policy::Bulk {
                            protected_only = true;
                            available = available
                                .min(self.limits.protected_bytes as f64 - (reserved - bulk));
                        } else {
                            available = available.min(free - waiter.bytes);
                        }
                    }
                    // Once its bytes fit, let both resources drain together.
                    preserve_pair |= bytes_fit && cost.cpu != 0 && cost.disk != 0;
                }
                continue;
            }
            if self.aged(waiter) {
                return Some(index);
            }
            let class = waiter.priority();
            let rank = (self.credits[class] == 0, class, index);
            best = Some(best.map_or(rank, |old| rank.min(old)));
        }
        best.map(|(_, _, index)| index)
    }

    pub fn admit(&mut self, waiter: &Descriptor) {
        if waiter.kind == Kind::Payload {
            self.flow.acquire(waiter.policy);
        }
        self.used.acquire(waiter.cost());
        self.grants = self.grants.saturating_add(1);
        let class = waiter.priority();
        if self.credits[class] == 0 {
            self.credits = WEIGHTS;
        }
        self.credits[class] -= 1;
    }
}
