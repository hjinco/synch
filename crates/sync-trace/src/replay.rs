//! Replay receives only the recorded inputs. The caller supplies the decision logic.
use crate::*;

#[derive(Debug, PartialEq, Eq)]
pub struct Summary {
    pub decisions: usize,
    pub observations: usize,
    pub dropped: u64,
}

#[derive(Debug, PartialEq)]
pub enum Divergence {
    Version(u32),
    InvalidCheckpoint,
    Sequence {
        expected: u64,
        actual: Option<u64>,
    },
    InvalidInput {
        seq: u64,
    },
    Decision {
        expected: Box<Record>,
        actual: Box<Record>,
    },
}

/// Inputs to one decision, without its expected output or resulting state.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Operation {
    Start,
    Stop,
    ReadOnly {
        enter: bool,
    },
    Dispose,
    ReplaceStore,
    Link {
        link: Link,
    },
    Observe {
        input: Input,
    },
    TakeSaves,
    Checkpoint,
    BeginPoll {
        run: u64,
    },
    EndPoll,
    MayDrain {
        run: u64,
        mode: Drain,
        gates: Gates,
        deferred: bool,
    },
    Complete {
        gates: Gates,
    },
    Transferred {
        gates: Gates,
    },
    AfterScan {
        scan: Scan,
        deferred_files: bool,
        gates: Gates,
    },
    Recheck {
        periodic: bool,
        busy: bool,
        gates: Gates,
    },
    Begin {
        run: u64,
    },
    Completed {
        delivery: Receipt,
        result: Completion,
    },
    Failed {
        delivery: Option<Receipt>,
        kind: Failure,
    },
    Requeue {
        reason: Requeue,
        priority: Option<usize>,
    },
    Settle {
        run: u64,
        gates: Gates,
        deferred: bool,
    },
    Retry {
        disconnected: bool,
        gates: Gates,
        deferred: bool,
        delays: Delays,
    },
    Reconnect {
        run: u64,
        delays: Delays,
    },
    Succeeded,
    Handshake,
}

impl Event {
    pub fn operation(self) -> Option<Operation> {
        Some(match self {
            Event::Start { .. } => Operation::Start,
            Event::Stop => Operation::Stop,
            Event::ReadOnly { enter, .. } => Operation::ReadOnly { enter },
            Event::Dispose => Operation::Dispose,
            Event::ReplaceStore => Operation::ReplaceStore,
            Event::Link { link, .. } => Operation::Link { link },
            Event::Observe { input, .. } => Operation::Observe { input },
            Event::TakeSaves { .. } => Operation::TakeSaves,
            Event::Checkpoint { .. } => Operation::Checkpoint,
            Event::BeginPoll { run, .. } => Operation::BeginPoll { run },
            Event::EndPoll => Operation::EndPoll,
            Event::MayDrain {
                run,
                mode,
                gates,
                deferred,
                ..
            } => Operation::MayDrain {
                run,
                mode,
                gates,
                deferred,
            },
            Event::Complete { gates, .. } => Operation::Complete { gates },
            Event::Transferred { gates, .. } => Operation::Transferred { gates },
            Event::AfterScan {
                scan,
                deferred_files,
                gates,
                ..
            } => Operation::AfterScan {
                scan,
                deferred_files,
                gates,
            },
            Event::Recheck {
                periodic,
                busy,
                gates,
                ..
            } => Operation::Recheck {
                periodic,
                busy,
                gates,
            },
            Event::Begin { run, .. } => Operation::Begin { run },
            Event::Completed {
                delivery, result, ..
            } => Operation::Completed { delivery, result },
            Event::Failed { delivery, kind, .. } => Operation::Failed { delivery, kind },
            Event::Requeue {
                reason, priority, ..
            } => Operation::Requeue { reason, priority },
            Event::Settle {
                run,
                gates,
                deferred,
                ..
            } => Operation::Settle {
                run,
                gates,
                deferred,
            },
            Event::Retry {
                disconnected,
                gates,
                deferred,
                delays,
                ..
            } => Operation::Retry {
                disconnected,
                gates,
                deferred,
                delays,
            },
            Event::Reconnect { run, delays, .. } => Operation::Reconnect { run, delays },
            Event::Succeeded => Operation::Succeeded,
            Event::Handshake => Operation::Handshake,
            Event::Host(_) => return None,
        })
    }
}

type Step<'a> = dyn FnMut(&mut State, Operation) -> Option<Event> + 'a;

impl Trace {
    /// Check format, sequence continuity and unchanged state on observations.
    pub fn validate(&self) -> Result<Summary, Divergence> {
        self.walk(None)
    }

    /// Apply inputs from the checkpoint. Return None for unsupported inputs.
    /// Stop at the first mismatched event or state. Host events never run.
    pub fn replay(
        &self,
        mut step: impl FnMut(&mut State, Operation) -> Option<Event>,
    ) -> Result<Summary, Divergence> {
        self.walk(Some(&mut step))
    }

    fn walk(&self, mut step: Option<&mut Step<'_>>) -> Result<Summary, Divergence> {
        if self.version != VERSION {
            return Err(Divergence::Version(self.version));
        }
        if self.records.len() > MAX_RECORDS || self.dropped > self.end {
            return Err(Divergence::InvalidCheckpoint);
        }
        let mut state = self.initial;
        let mut summary = Summary {
            decisions: 0,
            observations: 0,
            dropped: self.dropped,
        };
        let mut seq = self.dropped;
        for record in &self.records {
            seq = seq.checked_add(1).ok_or(Divergence::InvalidCheckpoint)?;
            if record.seq != seq || seq > self.end {
                return Err(Divergence::Sequence {
                    expected: seq,
                    actual: Some(record.seq),
                });
            }
            let event = match record.event.operation() {
                Some(input) => {
                    summary.decisions += 1;
                    if let Some(model) = &mut step {
                        model(&mut state, input).ok_or(Divergence::InvalidInput { seq })?
                    } else {
                        state = record.after;
                        continue;
                    }
                }
                None => {
                    summary.observations += 1;
                    record.event
                }
            };
            let actual = Record {
                seq,
                event,
                after: state,
            };
            if actual != *record {
                return Err(Divergence::Decision {
                    expected: Box::new(*record),
                    actual: Box::new(actual),
                });
            }
        }
        if seq < self.end {
            return Err(Divergence::Sequence {
                expected: seq + 1,
                actual: None,
            });
        }
        Ok(summary)
    }
}

impl std::fmt::Display for Divergence {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Version(version) => write!(
                f,
                "Unsupported trace format {version} (expected {VERSION})."
            ),
            Self::InvalidCheckpoint => write!(f, "Invalid trace bounds or scheduler checkpoint."),
            Self::Sequence {
                expected,
                actual: None,
            } => write!(f, "Trace ended before record #{expected}."),
            Self::Sequence {
                expected,
                actual: Some(actual),
            } if expected == actual => {
                write!(f, "Unexpected record #{actual} after the declared end.")
            }
            Self::Sequence {
                expected,
                actual: Some(actual),
            } => write!(f, "Expected record #{expected}, found #{actual}."),
            Self::InvalidInput { seq } => {
                write!(f, "Cannot reconstruct the scheduler input at #{seq}.")
            }
            Self::Decision { expected, actual } => {
                writeln!(f, "Trace diverged at #{}.", expected.seq)?;
                if expected.event != actual.event {
                    writeln!(f, "Recorded {:?}", expected.event)?;
                    writeln!(f, "Replayed {:?}", actual.event)?;
                }
                if expected.after != actual.after {
                    writeln!(f, "Recorded state {:?}", expected.after)?;
                    writeln!(f, "Replayed state {:?}", actual.after)?;
                }
                Ok(())
            }
        }
    }
}

impl std::error::Error for Divergence {}
