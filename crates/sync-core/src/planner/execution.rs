//! Streaming counterpart of a closed-set plan. The store already owns the
//! checkpoints, so a delivery starts from a bound request or an authenticated
//! listing. A grant permits preparation only. The next durable transition is
//! required before a worker may publish bytes or submit a mutation.
use super::{
    Planner,
    state::{Pending, Publication},
};
use crate::{
    Mutation,
    publication::{Phase, Proof, Work},
    scheduler::window::Error,
};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Input<M = Mutation> {
    RecoveryPending,
    Listed,
    Legacy,
    Block {
        operation: M,
        phase: Phase,
        blocked: bool,
        displaced: bool,
        matches_source: bool,
        proof: Proof,
    },
}

impl From<Pending<'_>> for Input {
    fn from(p: Pending<'_>) -> Self {
        match p.publication {
            Publication::Legacy { .. } => Self::Legacy,
            Publication::Block { operation, phase } => Self::Block {
                operation,
                phase,
                blocked: p.blocked,
                displaced: p.displaced,
                matches_source: p.matches_source,
                proof: p.proof,
            },
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Command<M = Mutation> {
    Upgrade,
    Publish(Work<M>),
    Apply,
    Defer,
}

impl Planner {
    /// A converted legacy write must come through here again with its
    /// *committed* V3 snapshot. No V2 request can acquire a V3 delivery.
    pub fn command<M>(input: Input<M>) -> Result<Command<M>, Error> {
        match input {
            Input::RecoveryPending => Ok(Command::Defer),
            Input::Listed => Ok(Command::Apply),
            Input::Legacy => Ok(Command::Upgrade),
            Input::Block {
                operation,
                phase,
                blocked,
                displaced,
                matches_source,
                proof,
            } => {
                if displaced {
                    Ok(Command::Defer)
                } else if blocked || !matches_source {
                    Err(Error::InvalidJournal)
                } else {
                    Ok(Command::Publish(phase.plan(operation, proof)))
                }
            }
        }
    }
}
