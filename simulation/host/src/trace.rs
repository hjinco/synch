//! Opt-in observations at the simulation boundary. The recorder cannot accept
//! payloads, names or identifiers. IDs are positions in this run's operation log.
use crate::{Simulation, clock::Clock, device::Peer};
use std::{rc::Weak, time::Instant};

#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Debug, serde::Serialize)]
#[serde(rename_all = "kebab-case")]
#[cfg_attr(feature = "correctness", derive(serde::Deserialize))]
pub enum Kind {
    CpuPoll,
    CpuHash,
    ApiIpc,
    Server,
    HashAdmission,
    Stat,
    Read,
    Write,
    Page,
    Upload,
    Download,
    Control,
    Commit,
    Timer,
}

impl Kind {
    pub fn host(self) -> bool {
        matches!(self, Self::CpuPoll | Self::CpuHash | Self::ApiIpc)
    }
}

#[derive(Clone, Copy, PartialEq, Eq, Debug, serde::Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Phase {
    Setup,
    Measurement,
    Verification,
}

pub struct Operation {
    pub kind: Kind,
    pub phase: Phase,
    pub queued: f64,
    pub started: Option<f64>,
    pub finished: f64,
    pub completed: bool,
    pub bytes: usize,
    pub predecessor: Option<usize>,
}

#[derive(PartialEq)]
pub struct Memory {
    pub time: f64,
    pub phase: Phase,
    pub reserved: f64,
    pub retained: f64,
    pub cached: f64,
    pub pending: usize,
}

pub struct Trace {
    pub operations: Vec<Operation>,
    pub memory: Vec<Memory>,
    phase: Phase,
    origin: Instant,
    peers: Vec<Weak<Peer>>,
    ready: Option<usize>,
}

impl Trace {
    pub(crate) fn new() -> Self {
        Self {
            operations: Vec::new(),
            memory: Vec::new(),
            phase: Phase::Setup,
            origin: Instant::now(),
            peers: Vec::new(),
            ready: None,
        }
    }

    pub(crate) fn attach(&mut self, peer: Weak<Peer>) {
        self.peers.push(peer);
    }

    pub(crate) fn phase(&mut self, phase: Phase, now: f64) {
        self.phase = phase;
        self.ready = None;
        self.sample(now);
    }

    fn sample(&mut self, time: f64) {
        let mut sample = Memory {
            time,
            phase: self.phase,
            reserved: 0.,
            retained: 0.,
            cached: 0.,
            pending: 0,
        };
        self.peers.retain(|peer| {
            let Some(peer) = peer.upgrade() else {
                return false;
            };
            let usage = peer.budget.usage();
            sample.reserved += usage.reserved;
            sample.retained += usage.retained;
            sample.cached += usage.cached;
            sample.pending += usage.pending;
            true
        });
        if self.memory.last().is_none_or(|prev| {
            prev.phase != sample.phase
                || prev.reserved != sample.reserved
                || prev.retained != sample.retained
                || prev.cached != sample.cached
                || prev.pending != sample.pending
        }) {
            self.memory.push(sample);
        }
    }

    fn timestamp(&self, kind: Kind, virtual_ms: f64) -> f64 {
        if kind.host() {
            self.origin.elapsed().as_secs_f64() * 1000.
        } else {
            virtual_ms
        }
    }

    fn queue(&mut self, kind: Kind, now: f64) -> usize {
        self.sample(now);
        let id = self.operations.len();
        let queued = self.timestamp(kind, now);
        // A new virtual operation is dispatched by the current ready turn.
        // Link to the last completed operation on that tick. Siblings from
        // the same wakeup overlap and never contribute serial service time.
        let predecessor = self
            .ready
            .filter(|&prior| !kind.host() && self.operations[prior].finished == now);
        self.operations.push(Operation {
            kind,
            phase: self.phase,
            queued,
            started: None,
            finished: queued,
            completed: false,
            bytes: 0,
            predecessor,
        });
        id
    }

    fn finish(&mut self, id: usize, now: f64, completed: bool, bytes: usize) {
        let end = self.timestamp(self.operations[id].kind, now);
        let op = &mut self.operations[id];
        op.finished = end;
        op.completed = completed;
        op.bytes = bytes;
        if completed && !op.kind.host() && op.kind != Kind::Server && end > op.queued {
            self.ready = Some(id);
        }
        self.sample(now);
    }
}

/// A dropped pending future emits a cancellation, including during restart.
pub(crate) struct Span<'a> {
    clock: &'a Clock,
    id: Option<usize>,
    #[cfg(feature = "correctness")]
    pub(crate) operation: Option<crate::replay::events::Operation>,
}

impl Span<'_> {
    pub(crate) fn start(&self) {
        #[cfg(feature = "correctness")]
        if let Some(op) = &self.operation {
            op.start();
        }
        if let Some(id) = self.id {
            self.clock.record(|trace, now| {
                let time = trace.timestamp(trace.operations[id].kind, now);
                trace.operations[id].started = Some(time);
            });
        }
    }

    /// Observe a returned error before propagating it. A live span whose
    /// future is cancelled never takes this branch. Performance spans keep
    /// their transport boundaries even on a later response decoding error.
    pub(crate) fn check<T>(&mut self, result: crate::Result<T>) -> crate::Result<T> {
        #[cfg(feature = "correctness")]
        if let Err(e) = &result
            && let Some(op) = self.operation.take()
        {
            op.finish(crate::replay::events::Status::Failed(e.into()));
        }
        result
    }

    pub(crate) fn complete(mut self, bytes: usize) {
        #[cfg(feature = "correctness")]
        if let Some(op) = self.operation.take() {
            op.finish(crate::replay::events::Status::Complete);
        }
        if let Some(id) = self.id.take() {
            self.clock
                .record(|trace, now| trace.finish(id, now, true, bytes));
        }
    }
}

impl Drop for Span<'_> {
    fn drop(&mut self) {
        if let Some(id) = self.id {
            self.clock
                .record(|trace, now| trace.finish(id, now, false, 0));
        }
    }
}

impl Clock {
    pub(crate) fn queue(&self, kind: Kind) -> Span<'_> {
        Span {
            clock: self,
            id: self.record(|trace, now| trace.queue(kind, now)),
            #[cfg(feature = "correctness")]
            operation: self.operation(crate::replay::events::Work::Operation(kind)),
        }
    }

    pub(crate) fn span(&self, kind: Kind) -> Span<'_> {
        let span = self.queue(kind);
        span.start();
        span
    }

    pub(crate) fn hash(&self, bytes: &[u8]) -> String {
        let span = self.span(Kind::CpuHash);
        let hash = crate::digest(bytes);
        span.complete(bytes.len());
        hash
    }
}

impl Simulation {
    pub fn enable_trace(&self) {
        self.clock.set_trace(Some(Trace::new()));
    }

    pub fn begin_verification(&self) {
        self.clock.finish_measurement();
        self.clock
            .record(|t, now| t.phase(Phase::Verification, now));
    }

    pub fn take_trace(&self) -> Option<Trace> {
        self.clock.set_trace(None)
    }
}
