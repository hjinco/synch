//! Authorize one indexed operation after the host has chosen a candidate.
//! No selection order, queue depth or host capacity can relax these claims.
use crate::{
    EntryId, Token,
    namespace::claims::Reservations,
    planner::{
        Planner,
        execution::{Command, Input},
    },
};
use alloc::{collections::BTreeMap, string::String, vec::Vec};

/// Scoped to one window. The adapter joins the workers before releasing
/// its path claims. No callback is delivered to a later window.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Delivery(Token);

impl Delivery {
    pub fn token(self) -> Token {
        self.0
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Error {
    Busy,
    Exhausted,
    InvalidJournal,
}

/// One stream of mutually compatible operations. A rejected request must
/// leave every identity, path and delivery number available for later work.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Deliveries {
    sequence: u64,
    active: BTreeMap<EntryId, (Delivery, Vec<String>)>,
    reservations: Reservations,
}

impl Deliveries {
    pub fn len(&self) -> usize {
        self.active.len()
    }

    pub fn is_empty(&self) -> bool {
        self.active.is_empty()
    }

    pub fn authorize(
        &mut self,
        entry: EntryId,
        input: Input<'_>,
        paths: Vec<String>,
    ) -> Result<(Delivery, Command), Error> {
        let command = Planner::command(input)?;
        let sequence = self.sequence.checked_add(1).ok_or(Error::Exhausted)?;
        if self.active.contains_key(&entry) || !self.reservations.acquire(&paths) {
            return Err(Error::Busy);
        }
        self.sequence = sequence;
        let delivery = Delivery(Token { entry, sequence });
        self.active.insert(entry, (delivery, paths));
        Ok((delivery, command))
    }

    /// A stale completion cannot release the successor's path or authorize
    /// progress. Only a successful match permits the caller to use a result.
    pub fn complete(&mut self, delivery: Delivery) -> bool {
        let entry = delivery.0.entry;
        if self.active.get(&entry).map(|(d, _)| *d) != Some(delivery) {
            return false;
        }
        let (_, paths) = self.active.remove(&entry).unwrap();
        self.reservations.release(&paths);
        true
    }
}
