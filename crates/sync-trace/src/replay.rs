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
