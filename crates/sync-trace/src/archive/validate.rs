use super::{Error, Result};
use crate::{
    Event, Failure, FailureAction, File, HostEvent, Input, Record, Report, Scan, State, Trace, Turn,
};

// Priority lists are materialized during replay. Ordinary counters and
// indexes are never used as allocation sizes and must be portable to wasm32.
pub const MAX_PRIORITY: usize = 4096;

// Include synthesized checkpoints, dependency retries, and priority clones
// even when the binary state delta is empty. Limit the sum across all sessions.
pub(super) fn charge(trace: &Trace, budget: &mut usize) -> Result<()> {
    let mut priority = trace.initial.control.turns.priority;
    *budget = budget.checked_sub(priority).ok_or(Error::Limit)?;
    for record in &trace.records {
        let cost = match record.event {
            Event::Begin { .. } | Event::Completed { .. } => priority,
            Event::Failed {
                kind: Failure::Dependencies(n),
                ..
            } => n.saturating_mul(2),
            Event::Requeue {
                priority: Some(n), ..
            } => n,
            _ => 0,
        };
        *budget = budget.checked_sub(cost).ok_or(Error::Limit)?;
        priority = record.after.control.turns.priority;
    }
    Ok(())
}

fn priority(n: usize) -> bool {
    n <= MAX_PRIORITY
}

fn counter(n: usize) -> bool {
    u32::try_from(n).is_ok()
}

fn scan(s: Scan) -> bool {
    counter(s.upserts) && counter(s.deletes)
}

pub(super) fn checkpoint(state: State) -> Result<()> {
    let c = state.control;
    use crate::{Connection, Execution, TurnWorker};
    let active = !matches!(
        c.connection,
        Connection::Stopped | Connection::ReadOnly | Connection::Disposed
    );
    if active && c.generation == 0
        || !active && (c.saves != 0 || c.turns.execution != Execution::Idle)
        || c.issued.is_some() && c.turns.execution != Execution::Draining
        || match c.issued {
            None => c.turns.running.pull || c.turns.running.push,
            Some(TurnWorker::Pull) => {
                !c.turns.running.pull || (c.turns.running.push && c.turns.priority > 0)
            }
            Some(TurnWorker::Push) => {
                !c.turns.running.push || (c.turns.running.pull && c.turns.priority == 0)
            }
            Some(TurnWorker::Stop) => c.turns.running.push,
        }
    {
        return Err(Error::Invalid);
    }

    if c.saves > 32
        || c.issued.is_some() && c.last_delivery == 0
        || c.generation == u64::MAX
        || state.store_epoch == u64::MAX
        || c.last_delivery == u64::MAX
        || !priority(c.turns.priority)
    {
        return Err(Error::Invalid);
    }
    Ok(())
}

/// One bit per namespace, at most one byte per decoded record. Never
/// allocate for an evicted range or from an untrusted sequence number.
#[derive(Default)]
pub(super) struct References {
    ranges: Vec<Declarations>,
    end: u64,
    epoch: Option<u64>,
    after: u64,
}

struct Declarations {
    first: u64,
    bits: Vec<u8>,
}

const FILE: u8 = 1 << 5;
const CAUSE: u8 = 1 << 4;

impl References {
    pub(super) fn check(&mut self, trace: &Trace) -> Result<()> {
        if self.epoch != Some(trace.initial.store_epoch) {
            self.reset(trace.initial, self.end);
        }
        let mut before = trace.initial;
        for record in &trace.records {
            if self
                .ranges
                .last()
                .is_none_or(|r| r.first.checked_add(r.bits.len() as u64) != Some(record.seq))
            {
                self.ranges.push(Declarations {
                    first: record.seq,
                    bits: Vec::new(),
                });
            }
            self.record(before, record)?;
            if before.store_epoch != record.after.store_epoch {
                self.reset(record.after, record.seq);
            }
            before = record.after;
            self.end = record.seq;
        }
        self.end = trace.end;
        Ok(())
    }

    fn reset(&mut self, state: State, after: u64) {
        self.epoch = Some(state.store_epoch);
        self.ranges.clear();
        self.after = after;
    }

    fn declared(&self, id: u64, seq: u64, kind: u8) -> bool {
        if id <= self.after || id >= seq {
            return false;
        }
        let index = self.ranges.partition_point(|r| r.first <= id);
        let Some(i) = index.checked_sub(1) else {
            return true; // Before retained history.
        };
        let range = &self.ranges[i];
        let offset = id - range.first;
        // Only the bytes between ranges can have unknown declarations.
        offset >= range.bits.len() as u64 || range.bits[offset as usize] & kind != 0
    }

    fn record(&mut self, before: State, r: &Record) -> Result<()> {
        checkpoint(r.after)?;
        let delivery = |seq| seq > 0 && seq <= before.control.last_delivery;
        let mut declarations = 0;
        let valid = match r.event {
            Event::TakeSaves { count } => count <= 32,
            Event::Observe {
                input: Input::Saved { matching_slot },
                ..
            } => matching_slot.is_none_or(|i| i < before.control.saves),
            Event::Observe {
                input: Input::ScanCompleted(s),
                ..
            }
            | Event::AfterScan { scan: s, .. } => scan(s),
            Event::Begin {
                issued: Some(Turn::Push { priority: n }),
                ..
            } => priority(n),
            Event::Completed {
                delivery: d,
                report,
                ..
            } => {
                delivery(d.sequence)
                    && match report {
                        Report::Next(Turn::Push { priority: n }) => priority(n),
                        _ => true,
                    }
            }
            Event::Failed {
                delivery: d,
                kind,
                action,
            } => {
                d.is_none_or(|d| delivery(d.sequence))
                    && !matches!(kind, Failure::Dependencies(n) if !priority(n))
                    && !matches!(action, FailureAction::Retry { priority: Some(n), .. } if !priority(n))
            }
            Event::Requeue { priority: p, .. } => p.is_none_or(priority),
            Event::Host(event) => match event {
                HostEvent::File {
                    file,
                    window,
                    command,
                    ..
                } => {
                    if file == r.seq {
                        declarations |= FILE;
                    }
                    window != Some(0)
                        && (file == r.seq || self.declared(file, r.seq, FILE))
                        && match command {
                            File::Admit { delivery, .. }
                            | File::Complete { delivery }
                            | File::Ignored { delivery } => delivery > 0 && window.is_some(),
                            File::Exchange { from, to } | File::Restore { captured: from, to } => {
                                counter(from) && counter(to)
                            }
                            _ => true,
                        }
                }
                HostEvent::Startup(_) => true,
                HostEvent::Evidence(e) => {
                    use crate::evidence::{Detail, pull::Pull, push::Window};
                    if let Detail::Pull(
                        Pull::Plan(command)
                        | Pull::Change {
                            result: command, ..
                        }
                        | Pull::Draft {
                            result: command, ..
                        }
                        | Pull::Install {
                            result: command, ..
                        }
                        | Pull::Download {
                            result: command, ..
                        }
                        | Pull::Exchange {
                            result: Some(command),
                            ..
                        }
                        | Pull::Recover {
                            result: Some(command),
                            ..
                        },
                    ) = e.detail
                        && let File::Exchange { from, to } | File::Restore { captured: from, to } =
                            command
                        && (!counter(from) || !counter(to))
                    {
                        return Err(Error::Invalid);
                    }
                    if let Detail::Window(event) = e.detail {
                        match event {
                            Window::Start { .. } => {}
                            Window::End(_) => {
                                if e.cause.is_none() {
                                    return Err(Error::Invalid);
                                }
                            }
                            Window::Admit { delivery, .. }
                            | Window::Complete { delivery }
                            | Window::Ignored { delivery } => {
                                if delivery == 0 || e.cause.is_none() {
                                    return Err(Error::Invalid);
                                }
                            }
                        }
                    }
                    for (kind, id) in [e.file, e.path, e.edit, e.submission, e.cause]
                        .into_iter()
                        .enumerate()
                    {
                        let Some(id) = id else { continue };
                        let bit = 1 << kind;
                        if bit != CAUSE && id == r.seq {
                            declarations |= bit;
                        } else if !self.declared(id, r.seq, bit) {
                            return Err(Error::Invalid);
                        }
                    }
                    declarations |= CAUSE;
                    true
                }
                HostEvent::Recover { count } => counter(count),
                HostEvent::Dispatch { delivery: d } | HostEvent::Discarded { delivery: d } => {
                    delivery(d)
                }
                HostEvent::Arm { registration, .. }
                | HostEvent::Cancel { registration, .. }
                | HostEvent::Fire { registration, .. } => registration != 0,
            },
            _ => true,
        };
        self.ranges.last_mut().unwrap().bits.push(declarations);
        valid.then_some(()).ok_or(Error::Invalid)
    }
}
