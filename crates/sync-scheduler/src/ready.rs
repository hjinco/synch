//! Shared, deterministic selection across stages, operations and sessions.
//! A selection is only a proposal. The budget revalidates all dimensions
//! and advances fairness history only on a successful reservation.
mod heads;
mod queue;
mod selection;
pub use queue::{Producers, Waiting};

#[derive(Default, Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub struct Session(u64);

/// Resource policy is opaque to the scheduler except for protection and
/// drain barriers. A continuation can finish across a pending barrier.
pub trait Class: Copy {
    fn bulk(self) -> bool;
    fn exclusive(self) -> bool;
}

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

pub struct Waiter<P, T> {
    pub request: Descriptor<P>,
    pub slot: T,
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Kind {
    Standalone,
    Payload,
    /// Permit only, with a live parent reservation held through completion.
    Continuation,
}

pub struct Descriptor<P> {
    pub session: Session,
    pub bytes: f64,
    pub policy: P,
    pub work: Option<Work>,
    pub kind: Kind,
    pub arrival: u64,
}

impl<P: Class> Descriptor<P> {
    fn resource(&self) -> usize {
        self.work.map_or(0, |work| work.stage as usize + 1)
    }

    fn priority(&self) -> usize {
        self.work.map_or(Priority::Attachment, |work| work.priority) as usize
    }

    pub fn needs_bulk_bytes(&self) -> bool {
        self.bytes > 0. && self.policy.bulk() && !self.policy.exclusive()
    }

    pub fn cost(&self) -> ResourceUsage {
        ResourceUsage::for_stage(self.work.map(|w| w.stage), self.policy)
    }
}

/// Stage permits held or requested. Bulk HTTP is a subset of HTTP.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct ResourceUsage {
    pub cpu: u64,
    pub disk: u64,
    pub http: u64,
    pub bulk_http: u64,
}

impl ResourceUsage {
    pub fn for_stage(stage: Option<Stage>, policy: impl Class) -> Self {
        let http = matches!(stage, Some(Stage::Http));
        Self {
            cpu: matches!(stage, Some(Stage::Cpu | Stage::ReadAndHash)) as u64,
            disk: matches!(stage, Some(Stage::Disk | Stage::ReadAndHash)) as u64,
            http: http as u64,
            bulk_http: (http && policy.bulk()) as u64,
        }
    }

    #[inline]
    pub fn fits(self, permits: Self) -> bool {
        self.cpu <= permits.cpu
            && self.disk <= permits.disk
            && self.http <= permits.http
            && self.bulk_http <= permits.bulk_http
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
const MAX_INTERACTIVE: u8 = WEIGHTS[Priority::Interactive as usize];

#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
enum Order {
    Aged(u64, usize),
    Ready(bool, usize),
}

#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
struct Rank {
    yield_interactive: bool,
    order: Order,
    turn: Option<(bool, Session)>,
    new_work: bool,
    index: usize,
}

/// Bytes and permits still available at the time of selection. Free
/// space can be negative as an exclusive operation drains.
#[derive(Clone, Copy, Debug)]
pub struct Capacity {
    pub permits: ResourceUsage,
    pub free: f64,
    pub bulk_free: f64,
    pub protected_free: f64,
    pub idle: bool,
    pub exclusive: bool,
}

#[derive(Clone, Copy, Default)]
struct History {
    session: Option<Session>,
    served: u64,
}

pub struct Selector {
    sessions: u64,
    grants: u64,
    interactive: u8,
    credits: [u8; WEIGHTS.len()],
    // Separate the four permit combinations and byte-only work. An
    // unrelated disk grant must not change the next HTTP session's turn.
    last: [[History; WEIGHTS.len()]; 5],
}

impl Default for Selector {
    fn default() -> Self {
        Self {
            sessions: 0,
            grants: 0,
            interactive: 0,
            credits: WEIGHTS,
            last: Default::default(),
        }
    }
}

impl Selector {
    pub fn session(&mut self) -> Option<Session> {
        self.sessions = self.sessions.checked_add(1)?;
        Some(Session(self.sessions))
    }

    pub fn clock(&self) -> u64 {
        self.grants
    }

    fn aged(&self, waiter: &Descriptor<impl Class>) -> bool {
        self.grants.saturating_sub(waiter.arrival) >= ROUND
    }

    fn rank(&self, waiter: &Descriptor<impl Class>, index: usize) -> Rank {
        let class = waiter.priority();
        let aged = self.aged(waiter);
        let history = self.last[waiter.resource()][class];
        Rank {
            yield_interactive: class == Priority::Interactive as usize
                && self.interactive >= MAX_INTERACTIVE,
            // A neglected class gets a turn, then competes on weight
            // again. Every aged request in the class shares this turn.
            order: if aged && self.grants.saturating_sub(history.served) >= ROUND {
                Order::Aged(history.served, class)
            } else {
                Order::Ready(self.credits[class] == 0, class)
            },
            // Wrap to the first runnable session after the last one served.
            turn: history
                .session
                .map(|last| (waiter.session <= last, waiter.session)),
            // Drain existing payloads before new work within a session.
            // Once aged, keep strict FIFO inside that session.
            new_work: !aged && waiter.kind != Kind::Continuation,
            index,
        }
    }

    /// Skip ranking a continuation only when there is nothing to displace.
    /// Keep accounting for these turns so an arriving peer sees real history.
    pub fn handoff<P: Class, T>(
        &self,
        waiting: &Waiting<P, T>,
        producers: &Producers<P>,
        next: &Descriptor<P>,
    ) -> bool {
        next.kind == Kind::Continuation
            && next.bytes == 0.
            && waiting.is_empty()
            && producers.is_empty()
            && (next.priority() != Priority::Interactive as usize
                || self.interactive < MAX_INTERACTIVE)
    }

    pub fn admitted(&mut self, waiter: &Descriptor<impl Class>) {
        self.grants = self.grants.saturating_add(1);
        let class = waiter.priority();
        self.interactive = if class == Priority::Interactive as usize {
            self.interactive.saturating_add(1)
        } else {
            0
        };
        self.last[waiter.resource()][class] = History {
            session: Some(waiter.session),
            served: self.grants,
        };
        if self.credits[class] == 0 {
            self.credits = WEIGHTS;
        }
        self.credits[class] -= 1;
    }
}

#[cfg(test)]
mod tests;
