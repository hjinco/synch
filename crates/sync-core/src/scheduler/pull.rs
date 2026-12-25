//! The pull owner receives authenticated listing observations in order.
//! Installation results can arrive out of order. Only a durable, gap-free
//! prefix may be interrupted to give local saves a turn.
use super::pages::PAGE;
use crate::cursor;
use alloc::{
    collections::BTreeMap,
    string::{String, ToString},
    vec::Vec,
};

pub struct Run {
    cursor: u64,
    target: Option<u64>,
    paused: bool,
    installs: BTreeMap<String, u64>,
    install_gap: Option<u64>,
    blocked: Vec<String>,
    completed: usize,
}

#[derive(Default)]
pub struct Barriers {
    pub deferred: Option<u64>,
    pub moves: bool,
    pub missing: bool,
    pub replay: bool,
}

#[derive(Debug, PartialEq, Eq)]
#[must_use]
pub enum Completion {
    Report,
    Blocked,
}

impl Run {
    pub fn new(cursor: u64, installs: BTreeMap<String, u64>) -> Self {
        Self {
            cursor,
            target: None,
            paused: false,
            installs,
            install_gap: None,
            blocked: Vec::new(),
            completed: 0,
        }
    }

    pub fn target(&self) -> Option<u64> {
        self.target
    }

    pub fn listed(&mut self, target: u64) {
        self.target = Some(target);
    }

    pub fn cursor(&self) -> u64 {
        self.cursor
    }

    pub fn paused(&self) -> bool {
        self.paused
    }

    pub fn completed(&self) -> usize {
        self.completed
    }

    pub fn blocked(&self) -> &[String] {
        &self.blocked
    }

    pub fn can_checkpoint(&self, barriers: Barriers) -> bool {
        barriers.deferred.is_none()
            && self.install_gap.is_none()
            && self.installs.is_empty()
            && !barriers.moves
            && !barriers.missing
            && !barriers.replay
    }

    /// The host must persist this prefix before acknowledging it here.
    pub fn persisted(&mut self, prefix: u64, pause: bool) {
        if prefix > self.cursor {
            self.cursor = prefix;
            self.paused = pause;
        }
    }

    /// A targeted replay has no ordering relative to the incremental
    /// listing. Keep deferred journal entries even across these lookups.
    pub fn finish(&self, deferred: Option<u64>) -> (u64, bool) {
        if !self.installs.is_empty() || self.paused {
            return (self.cursor, true);
        }
        let first = deferred.into_iter().chain(self.install_gap).min();
        (
            cursor::pull(self.cursor, None, first, self.target),
            first.is_some(),
        )
    }

    pub fn replay(&self) -> Option<Vec<String>> {
        (!self.installs.is_empty()).then(|| self.installs.keys().take(PAGE).cloned().collect())
    }

    pub fn unresolved(&self, ids: &[String]) -> bool {
        ids.iter().any(|id| self.installs.contains_key(id))
    }

    pub fn stale(&self, entry: impl ToString, revision: u64) -> bool {
        !self.installs.is_empty()
            && self
                .installs
                .get(&entry.to_string())
                .is_some_and(|&rev| revision < rev)
    }

    /// Transfer responsibility for this installation to a rename chain.
    /// Its path remains a barrier until the chain is resolved.
    pub fn moving(&mut self, id: &str) {
        self.installs.remove(id);
    }

    pub fn applied(
        &mut self,
        entry: impl ToString,
        seq: u64,
        applied: bool,
        deferred: &mut Option<u64>,
    ) -> Completion {
        if !self.installs.is_empty()
            && self.installs.remove(&entry.to_string()).is_some()
            && !applied
        {
            self.install_gap = Some(self.install_gap.map_or(seq, |first| first.min(seq)));
        }
        if !applied {
            self.blocked.push(entry.to_string());
            *deferred = Some(deferred.map_or(seq, |first| first.min(seq)));
            return Completion::Blocked;
        }
        self.completed += 1;
        Completion::Report
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Base {
    New,
    Uninstalled,
    SamePath,
    Moved,
}

/// Describe a live head only after the owner has dealt with exclusions
/// and any earlier journal. The original observation is never write proof.
pub struct Live {
    pub base: Base,
    pub pending: bool,
    pub managed: bool,
    pub capture_source: bool,
}

#[derive(Debug, PartialEq, Eq)]
pub enum Command {
    InstallConfig,
    Rename,
    Install { independent: bool },
}

impl Live {
    pub fn command(&self, width: usize) -> Command {
        if self.managed && self.base != Base::Moved {
            Command::InstallConfig
        } else if self.base == Base::Moved && self.capture_source {
            Command::Rename
        } else {
            Command::Install {
                independent: width > 1
                    && !self.pending
                    && matches!(self.base, Base::New | Base::SamePath),
            }
        }
    }

    pub fn check_delayed_owner(&self) -> bool {
        self.base == Base::Moved || (!self.managed && self.base != Base::SamePath)
    }
}

pub struct Batch {
    pub width: usize,
    rows: usize,
}

impl Batch {
    pub fn new(rows: usize, prepared: usize, group: impl FnOnce() -> usize) -> Self {
        Self {
            rows,
            width: if prepared > PAGE { prepared } else { group() },
        }
    }

    pub fn flush(&self, queued: usize, independent: bool) -> bool {
        !independent || (queued == self.width && self.rows > self.width)
    }

    pub fn can_stream(&self, queued: usize, clean: bool, can_checkpoint: bool) -> bool {
        self.rows > PAGE && queued == self.rows && clean && can_checkpoint
    }
}
