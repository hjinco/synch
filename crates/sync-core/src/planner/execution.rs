//! Streaming counterpart of a closed-set plan. The store already owns the
//! checkpoints, so a delivery starts from a bound request or an authenticated
//! listing. A grant permits preparation only. The next durable transition is
//! required before a worker may publish bytes or submit a mutation.
use super::{
    Planner,
    state::{Pending, Publication},
};
use crate::{
    EntryId,
    publication::Work,
    scheduler::window::{Delivery, Error, Slot, Window},
};
use alloc::{string::String, vec::Vec};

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

    pub fn stream(initial: usize, saves: bool) -> Window {
        Window::new(initial, saves)
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Event {
    Wake,
    Flushed,
    Finished(Delivery),
    Stop,
    RequestFlush,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Update {
    Continue,
    /// Only this event authorizes progress, cursor updates or a refill
    /// based on the completed result.
    Accept,
}

/// The host polls workers and delivers their results one at a time. Slots
/// can change while a metadata batch is waiting for the server.
impl Window {
    pub fn observe(&mut self, event: Event) -> Update {
        match event {
            Event::Wake => self.wake(),
            Event::Stop => self.stop(),
            Event::Flushed => self.flushed(),
            Event::RequestFlush => self.request_flush(),
            Event::Finished(delivery) => {
                if self.complete(delivery) {
                    return Update::Accept;
                }
            }
        }
        Update::Continue
    }

    /// The offered job can change during save promotion. Validate the final
    /// snapshot before reserving an entry. A failed projection consumes no
    /// slot and cannot deliver a command.
    pub fn dispatch(
        &mut self,
        entry: EntryId,
        save: bool,
        input: Input<'_>,
        paths: Vec<String>,
    ) -> Result<Option<(Delivery, Command)>, Error> {
        let command = Planner::command(input)?;
        match self.reserve(entry, save, paths) {
            Ok(delivery) => Ok(Some((delivery, command))),
            Err(Error::Busy) => {
                self.blocked();
                Ok(None)
            }
            Err(error) => Err(error),
        }
    }

    pub fn offered(&mut self, slot: Slot, save: Option<bool>, stopped: bool) -> bool {
        if stopped || !save.is_some_and(|interactive| slot.accepts(interactive)) {
            self.decline();
            return false;
        }
        true
    }
}
