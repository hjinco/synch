use crate::checkpoint::PushCheckpoint;
use serde::{Deserialize, Serialize};
use std::collections::HashSet;

#[derive(Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum Prepared {
    Ready,
    Retry { entry_id: String },
    Deferred,
    Blocked,
    StopAfterBatch,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Accepted {
    pub entry_id: String,
    pub cursor: u64,
    pub deleted: bool,
}

#[derive(Deserialize)]
#[serde(
    tag = "status",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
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

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Stale {
    pub entry_id: String,
    pub base_revision: u64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Summary<'a> {
    pub checkpoint: u64,
    pub cursor: u64,
    pub mutations_pushed: usize,
    pub mutations_requeued: u64,
    pub files_created_or_updated: usize,
    pub files_deleted: usize,
    pub conflicts_created: u64,
    pub should_pull_after_push: bool,
    pub stale_mutations: &'a [Stale],
    pub quota_exceeded: bool,
    pub blocked: bool,
    pub repeated_retry: bool,
}

#[derive(Debug, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Flow {
    Continue,
    Drain,
    Stop,
}

#[derive(Serialize)]
pub struct Selection {
    pub count: usize,
    pub flow: Flow,
}

/// Uploads may acknowledge revisions beyond a gap. Report the highest
/// acknowledgement to the caller but persist only the contiguous prefix.
pub struct PushRun {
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
    pub fn new(start: u64) -> Self {
        Self {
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
        self.repeated_retry |= !self.requeued.insert(id);
    }

    /// Only the prefix through the first quota failure participates in this batch.
    /// Already prepared uploads before it may still commit.
    pub fn prepared(&mut self, batch: Vec<Prepared>) -> Selection {
        let mut count = batch.len();
        for (index, item) in batch.into_iter().enumerate() {
            match item {
                Prepared::Ready | Prepared::Deferred => {}
                Prepared::Retry { entry_id } => self.retry(entry_id),
                Prepared::Blocked => self.blocked = true,
                Prepared::StopAfterBatch => {
                    self.quota = true;
                    count = index + 1;
                    break;
                }
            }
        }
        Selection {
            count,
            flow: self.flow(),
        }
    }

    pub fn accepted(&mut self, batch: Vec<Accepted>) {
        for item in batch {
            self.pushed += 1;
            self.checkpoint.acknowledge(item.cursor);
            self.deleted += usize::from(item.deleted);
            self.requeued.remove(&item.entry_id);
        }
    }

    pub fn rejected(&mut self, rejection: Rejected) -> Flow {
        match rejection {
            Rejected::Retry { entry_id } => self.retry(entry_id),
            Rejected::Stale {
                entry_id,
                base_revision,
            } => {
                self.retry(entry_id.clone());
                self.stale.push(Stale {
                    entry_id,
                    base_revision,
                });
            }
            Rejected::Conflict { conflicts_created } => self.conflicts += conflicts_created,
        }
        self.flow()
    }

    fn flow(&self) -> Flow {
        if self.quota || !self.stale.is_empty() {
            Flow::Stop
        } else if self.repeated_retry {
            // Join already started preparations, but admit no more entries.
            Flow::Drain
        } else {
            Flow::Continue
        }
    }

    pub fn finish(&self) -> Summary<'_> {
        Summary {
            checkpoint: self.checkpoint.cursor(),
            cursor: self.checkpoint.highest(),
            mutations_pushed: self.pushed,
            mutations_requeued: self.retries,
            files_created_or_updated: self.pushed - self.deleted,
            files_deleted: self.deleted,
            conflicts_created: self.conflicts,
            should_pull_after_push: !self.stale.is_empty() || self.checkpoint.needs_pull(),
            stale_mutations: &self.stale,
            quota_exceeded: self.quota,
            blocked: self.blocked,
            repeated_retry: self.repeated_retry,
        }
    }
}
