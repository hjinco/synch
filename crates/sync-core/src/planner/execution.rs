//! Streaming counterpart of a closed-set plan. The store already owns the
//! checkpoints, so a delivery starts from a bound request or an authenticated
//! listing. A grant permits preparation only. The next durable transition is
//! required before a worker may publish bytes or submit a mutation.
use super::{
    Planner,
    state::{Pending, Publication},
};
use crate::{publication::Work, scheduler::window::Error};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Input<'a> {
    Pending(Pending<'a>),
    Listed,
    RecoveryPending,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Command {
    Upgrade,
    Publish(Work),
    Apply,
    Defer,
}

impl Planner {
    /// A converted legacy write must come through here again with its
    /// *committed* V3 snapshot. No V2 request can acquire a V3 delivery.
    pub fn command(input: Input<'_>) -> Result<Command, Error> {
        match input {
            Input::RecoveryPending => Ok(Command::Defer),
            Input::Listed => Ok(Command::Apply),
            Input::Pending(p) if matches!(p.publication, Publication::Legacy { .. }) => {
                Ok(Command::Upgrade)
            }
            Input::Pending(p) if p.displaced => Ok(Command::Defer),
            Input::Pending(p) => p
                .outgoing()
                .map(Command::Publish)
                .map_err(|_| Error::InvalidJournal),
        }
    }
}
