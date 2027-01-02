//! Scheduler equivalence does not depend on the spelling of saves, only
//! their order and equality. Priority IDs are opaque until the host receives
//! a push. No file or store is needed to resume scheduling.
use super::*;
use crate::scheduler::turns::{Execution, Foreground};
use alloc::string::ToString;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct TurnCheckpoint {
    pub execution: Execution,
    pub pending: Requests,
    pub running: Requests,
    pub foreground: Foreground,
    pub priority: usize,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Checkpoint {
    pub connection: Connection,
    pub generation: u64,
    pub turns: TurnCheckpoint,
    pub last_delivery: u64,
    pub issued: Option<Worker>,
    pub saves: usize,
    pub claims_pending: bool,
    pub deferred_reads: bool,
    pub rules_pending: bool,
    pub polling: bool,
    pub sync_retry: u32,
    pub reconnect: u32,
}

impl Control {
    pub fn snapshot(&self) -> Checkpoint {
        Checkpoint {
            connection: self.connection,
            generation: self.generation,
            turns: TurnCheckpoint {
                execution: self.turns.execution,
                pending: self.turns.pending,
                running: self.turns.running,
                foreground: self.turns.foreground,
                priority: self.turns.priority.len(),
            },
            last_delivery: self.last_delivery,
            issued: self.issued.map(Delivery::worker),
            saves: self.saves.0.len(),
            claims_pending: self.claims_pending,
            deferred_reads: self.deferred_reads,
            rules_pending: self.rules_pending,
            polling: self.polling,
            sync_retry: self.sync_retry.0,
            reconnect: self.reconnect.0,
        }
    }

    pub fn matching_slot(&self, path: &str) -> Option<usize> {
        self.saves.0.iter().position(|p| p == path)
    }

    pub fn save_at(&self, index: usize) -> Option<&str> {
        self.saves.0.get(index).map(String::as_str)
    }

    /// The caller supplies a bounded set of opaque priority placeholders.
    /// This copy is only for replay and must never drive live transfers.
    pub fn restore(snapshot: Checkpoint, priority: Vec<String>) -> Option<Self> {
        let s = snapshot;
        let turns = s.turns;
        let active = !matches!(
            s.connection,
            Connection::Stopped | Connection::ReadOnly | Connection::Disposed
        );
        if active && s.generation == 0
            || !active && (s.saves != 0 || turns.execution != Execution::Idle)
            || s.issued.is_some() && turns.execution != Execution::Draining
            || match s.issued {
                None => turns.running.pull || turns.running.push,
                Some(Worker::Pull) => {
                    !turns.running.pull || (turns.running.push && turns.priority > 0)
                }
                Some(Worker::Push) => {
                    !turns.running.push || (turns.running.pull && turns.priority == 0)
                }
                Some(Worker::Stop) => turns.running.push,
            }
        {
            return None;
        }

        if s.saves > 32
            || turns.priority != priority.len()
            || s.generation == u64::MAX
            || s.last_delivery == u64::MAX
            || s.issued.is_some() && s.last_delivery == 0
        {
            return None;
        }
        Some(Self {
            connection: s.connection,
            generation: s.generation,
            turns: Turns {
                execution: turns.execution,
                pending: turns.pending,
                running: turns.running,
                priority,
                foreground: turns.foreground,
            },
            last_delivery: s.last_delivery,
            issued: s
                .issued
                .map(|kind| Delivery::from_parts(s.last_delivery, kind)),
            saves: Saves((0..s.saves).map(|i| i.to_string()).collect()),
            claims_pending: s.claims_pending,
            deferred_reads: s.deferred_reads,
            rules_pending: s.rules_pending,
            polling: s.polling,
            sync_retry: Backoff(s.sync_retry),
            reconnect: Backoff(s.reconnect),
        })
    }
}
