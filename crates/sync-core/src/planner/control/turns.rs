//! Issue each turn once. Results must identify the exact admitted
//! operation, even if another worker of the same kind is now running.
use super::{
    Control,
    failure::{Kind, SyncFailure, sync_failure},
};
use crate::scheduler::{
    push::run::Stale,
    turns::{Action, Completed},
};
use alloc::{string::String, vec::Vec};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Worker {
    Pull,
    Push,
    Stop,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Delivery {
    id: u64,
    kind: Worker,
}

impl Delivery {
    pub fn from_parts(id: u64, kind: Worker) -> Self {
        Self { id, kind }
    }
    pub fn sequence(self) -> u64 {
        self.id
    }
    pub fn worker(self) -> Worker {
        self.kind
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Issued {
    pub delivery: Delivery,
    pub action: Action<String>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Report {
    Stale,
    Next(Issued),
    Complete,
}

impl Control {
    fn issue(&mut self, action: Action<String>) -> Issued {
        self.last_delivery = self
            .last_delivery
            .checked_add(1)
            .expect("delivery overflow");
        let delivery = Delivery {
            id: self.last_delivery,
            kind: match &action {
                Action::Pull => Worker::Pull,
                Action::Push { .. } => Worker::Push,
                Action::Stop { .. } => Worker::Stop,
            },
        };
        self.issued = Some(delivery);
        Issued { delivery, action }
    }

    pub fn issued(&self) -> Option<Delivery> {
        self.issued
    }

    pub fn begin(&mut self, run: u64) -> Option<Issued> {
        if !self.current(run) || self.issued.is_some() {
            return None;
        }
        let action = self.turns.begin()?;
        Some(self.issue(action))
    }

    pub fn completed(&mut self, delivery: Delivery, result: Completed) -> Report {
        if self.issued != Some(delivery)
            || !matches!(
                (delivery.kind, result),
                (Worker::Pull, Completed::Pull) | (Worker::Push, Completed::Push { .. })
            )
        {
            return Report::Stale;
        }
        self.issued = None;
        match self.turns.advance(result) {
            Some(action) => Report::Next(self.issue(action)),
            None => Report::Complete,
        }
    }

    pub fn requeue(&mut self, priority: Option<Vec<String>>) {
        self.issued = None;
        self.turns.requeue(priority);
    }

    /// Loss of a socket, a worker error or an error during final recovery
    /// can all interrupt a turn. Restore its uncompleted requests before
    /// the adapter reports the error or arms a timer.
    pub fn failed(
        &mut self,
        delivery: Option<Delivery>,
        kind: Option<Kind>,
        previous_changes: u8,
    ) -> Option<SyncFailure> {
        if !self.active() || self.issued != delivery {
            return None;
        }
        let decision = sync_failure(kind, previous_changes);
        if let SyncFailure::Retry { priority, .. } = &decision {
            self.requeue(priority.clone());
        }
        Some(decision)
    }
}

/// Check only requests whose base did not advance after the follow-up
/// pull. Never fetch entries deferred by an explicit selection marker.
pub struct Recovery<'a> {
    stale: &'a [Stale],
    ids: Vec<String>,
}

impl<'a> Recovery<'a> {
    pub fn new(stale: &'a [Stale]) -> Self {
        Self {
            stale,
            ids: Vec::new(),
        }
    }

    pub fn next(&self) -> Option<&'a str> {
        self.stale.first().map(|row| row.entry_id.as_str())
    }

    /// A changed base does not need a second store read.
    pub fn needs_marker(&self, base: Option<u64>) -> bool {
        self.stale
            .first()
            .is_some_and(|item| base.is_some_and(|base| base <= item.base_revision))
    }

    pub fn observed(&mut self, base: Option<u64>, deferred: bool) {
        if self.needs_marker(base) && !deferred {
            self.ids.push(self.stale[0].entry_id.clone());
        }
        if let Some((_, rest)) = self.stale.split_first() {
            self.stale = rest;
        }
    }

    pub fn finish(self) -> Vec<String> {
        assert!(self.stale.is_empty());
        self.ids
    }
}
