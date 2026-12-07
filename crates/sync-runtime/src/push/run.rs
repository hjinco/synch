use crate::{checkpoint::PushCheckpoint, push::queue::Queue};
use serde::Serialize;
use std::collections::HashSet;

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Prepared {
    Ready,
    Retry,
    Deferred,
    Blocked,
    Quota,
}

pub struct Accepted {
    pub entry_id: String,
    pub cursor: u64,
    pub deleted: bool,
}

pub enum Rejected {
    Retry {
        entry_id: String,
    },
    Stale {
        entry_id: String,
        base_revision: u64,
    },
    Conflict {
        conflicts_created: u64,
    },
}

#[derive(Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Stale {
    pub entry_id: String,
    pub base_revision: u64,
}

#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PushResult {
    pub cursor: u64,
    pub mutations_pushed: usize,
    pub mutations_requeued: u64,
    pub files_created_or_updated: usize,
    pub files_deleted: usize,
    pub conflicts_created: u64,
    pub should_pull_after_push: bool,
    pub has_more: bool,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub stale_mutations: Vec<Stale>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub stop_reason: Option<StopReason>,
}

#[derive(Serialize, Debug, PartialEq)]
#[serde(rename_all = "snake_case")]
pub enum StopReason {
    StorageQuotaExceeded,
}

#[derive(Serialize)]
pub struct PushReport {
    pub blocked: bool,
    pub result: PushResult,
}

/// Uploads may acknowledge revisions beyond a gap. Report the highest
/// acknowledgement to the caller but persist only the contiguous prefix.
pub struct PushRun {
    pub queue: Queue,
    checkpoint: PushCheckpoint,
    pushed: usize,
    requeued: HashSet<String>,
    stale: Vec<Stale>,
    retries: u64,
    deleted: usize,
    conflicts: u64,
    quota: bool,
    blocked: bool,
    repeated_retry: bool,
}

impl PushRun {
    pub fn new(start: u64, priority: Vec<String>, concurrency: Option<usize>) -> Self {
        Self {
            queue: Queue::new(concurrency.unwrap_or(12), priority),
            checkpoint: PushCheckpoint::new(start),
            pushed: 0,
            requeued: HashSet::new(),
            stale: Vec::new(),
            retries: 0,
            deleted: 0,
            conflicts: 0,
            quota: false,
            blocked: false,
            repeated_retry: false,
        }
    }

    fn retry(&mut self, id: String) {
        self.retries += 1;
        if !self.requeued.insert(id) {
            // Drain started preparations but admit no more entries.
            self.repeated_retry = true;
            self.queue.yield_work();
        }
    }

    /// Only the prefix through the first quota failure participates in this batch.
    /// Already prepared uploads before it may still commit.
    pub fn prepared(&mut self, batch: &[(String, Prepared)]) -> usize {
        let count = batch.len();
        for (index, (entry_id, item)) in batch.iter().enumerate() {
            match item {
                Prepared::Ready => {}
                Prepared::Deferred => self.queue.defer(entry_id.clone()),
                Prepared::Retry => self.retry(entry_id.clone()),
                Prepared::Blocked => self.blocked = true,
                Prepared::Quota => {
                    self.quota = true;
                    self.queue.yield_work();
                    return index + 1;
                }
            }
        }
        count
    }

    pub fn accepted(&mut self, batch: Vec<Accepted>) {
        for item in batch {
            self.pushed += 1;
            self.checkpoint.acknowledge(item.cursor);
            self.deleted += usize::from(item.deleted);
            self.requeued.remove(&item.entry_id);
        }
    }

    pub fn rejected(&mut self, rejection: Rejected) {
        match rejection {
            Rejected::Retry { entry_id } => self.retry(entry_id),
            Rejected::Stale {
                entry_id,
                base_revision,
            } => {
                self.queue.yield_work();
                self.retry(entry_id.clone());
                self.stale.push(Stale {
                    entry_id,
                    base_revision,
                });
            }
            Rejected::Conflict { conflicts_created } => self.conflicts += conflicts_created,
        }
    }

    pub fn stopped(&self) -> bool {
        self.quota || !self.stale.is_empty()
    }

    pub fn checkpoint(&self) -> u64 {
        self.checkpoint.cursor()
    }
    fn needs_pull(&self) -> bool {
        !self.stale.is_empty() || self.checkpoint.needs_pull()
    }
    pub fn stalled(&self) -> bool {
        self.repeated_retry && !self.needs_pull()
    }

    pub fn finish(self, has_more: bool) -> PushReport {
        PushReport {
            blocked: self.blocked,
            result: PushResult {
                cursor: self.checkpoint.highest(),
                mutations_pushed: self.pushed,
                mutations_requeued: self.retries,
                files_created_or_updated: self.pushed - self.deleted,
                files_deleted: self.deleted,
                conflicts_created: self.conflicts,
                should_pull_after_push: self.needs_pull(),
                stale_mutations: self.stale,
                stop_reason: self.quota.then_some(StopReason::StorageQuotaExceeded),
                has_more,
            },
        }
    }
}

#[cfg(test)]
mod tests;
