use super::Prepared;
use serde::Deserialize;
use std::collections::HashSet;

// Includes entries waiting for a worker, preparing, ready and being committed.
const MAX_OWNED: usize = 100;
const MAX_COMMIT: usize = 100;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Candidate {
    pub entry_id: String,
    pub blocked: bool,
}

#[derive(Clone, Copy, PartialEq)]
enum Stage {
    Waiting,
    Preparing,
    Ready(Prepared),
    Committing,
}

struct Entry {
    id: String,
    stage: Stage,
}

pub struct Queue {
    concurrency: usize,
    priority: Vec<String>,
    deferred: HashSet<String>,
    // Admission order also determines commit order among completed uploads.
    entries: Vec<Entry>,
    source_empty: bool,
    yielding: bool,
}

impl Queue {
    pub fn new(concurrency: usize, mut priority: Vec<String>) -> Self {
        let mut seen = HashSet::new();
        priority.retain(|id| seen.insert(id.clone()));
        Self {
            concurrency: concurrency.clamp(1, MAX_OWNED),
            priority,
            deferred: HashSet::new(),
            entries: vec![],
            source_empty: false,
            yielding: false,
        }
    }

    pub fn defer(&mut self, id: String) {
        self.deferred.insert(id);
    }

    pub fn has_priority(&self) -> bool {
        self.priority.iter().any(|id| !self.deferred.contains(id))
    }

    pub fn priority(&self) -> Vec<String> {
        self.priority
            .iter()
            .filter(|id| !self.deferred.contains(*id))
            .cloned()
            .collect()
    }

    pub fn excluded(&self) -> Vec<String> {
        self.deferred
            .iter()
            .cloned()
            .chain(self.entries.iter().map(|e| e.id.clone()))
            .collect()
    }

    /// None allows a regular store read. An empty priority selection waits for
    /// a priority owner already in flight before admitting any regular work.
    pub fn select(
        &mut self,
        rows: &[Candidate],
        markers: Vec<String>,
        limit: usize,
        priority: bool,
    ) -> Option<Vec<usize>> {
        self.deferred.extend(markers);
        let mut eligible = rows
            .iter()
            .enumerate()
            .filter(|(_, row)| !row.blocked && !self.deferred.contains(&row.entry_id))
            .peekable();
        if priority && eligible.peek().is_none() {
            return None;
        }
        let selected: Vec<_> = eligible
            .filter(|(_, row)| !self.entries.iter().any(|e| e.id == row.entry_id))
            .take(limit)
            .map(|(i, _)| i)
            .collect();
        if !priority && selected.is_empty() {
            // Advance past a page containing only blocked or deferred entries.
            self.deferred
                .extend(rows.iter().map(|row| row.entry_id.clone()));
        }
        Some(selected)
    }

    pub fn yield_work(&mut self) {
        self.yielding = true;
    }

    pub fn capacity(&self) -> usize {
        if self.yielding || self.source_empty {
            0
        } else {
            MAX_OWNED - self.entries.len()
        }
    }

    pub fn enqueue(&mut self, ids: Vec<String>) -> Result<(), &'static str> {
        if ids.len() > self.capacity() {
            return Err("Push queue capacity exceeded");
        }
        let mut seen: HashSet<_> = self.entries.iter().map(|e| &e.id).collect();
        if ids.iter().any(|id| !seen.insert(id)) {
            return Err("Duplicate push entry");
        }
        self.source_empty = ids.is_empty();
        self.entries.extend(ids.into_iter().map(|id| Entry {
            id,
            stage: Stage::Waiting,
        }));
        Ok(())
    }

    pub fn start(&mut self) -> Vec<String> {
        if self.yielding {
            return vec![];
        }
        let active = self
            .entries
            .iter()
            .filter(|e| e.stage == Stage::Preparing)
            .count();
        self.entries
            .iter_mut()
            .filter(|e| e.stage == Stage::Waiting)
            .take(self.concurrency - active)
            .map(|e| {
                e.stage = Stage::Preparing;
                e.id.clone()
            })
            .collect()
    }

    pub fn ready(&mut self, id: &str, outcome: Prepared) -> Result<(), &'static str> {
        let entry = self
            .entries
            .iter_mut()
            .find(|e| e.id == id && e.stage == Stage::Preparing)
            .ok_or("Unexpected push completion")?;
        entry.stage = Stage::Ready(outcome);
        Ok(())
    }

    /// None finishes the drain. An empty batch waits for a worker or the timer.
    pub fn poll(
        &mut self,
        expired: bool,
        waiting_for_memory: bool,
    ) -> Option<Vec<(String, Prepared)>> {
        let finished = !self
            .entries
            .iter()
            .any(|e| e.stage == Stage::Preparing || (!self.yielding && e.stage == Stage::Waiting));
        let ready = self
            .entries
            .iter()
            .filter(|e| matches!(e.stage, Stage::Ready(_)))
            .count();
        if ready == 0 && finished && (self.source_empty || self.yielding) {
            return None;
        }
        let count = batch_size(ready, expired, finished, waiting_for_memory);
        Some(
            self.entries
                .iter_mut()
                .filter(|e| matches!(e.stage, Stage::Ready(_)))
                .take(count)
                .map(|e| {
                    let Stage::Ready(outcome) = e.stage else {
                        unreachable!("filtered to ready entries")
                    };
                    e.stage = Stage::Committing;
                    (e.id.clone(), outcome)
                })
                .collect(),
        )
    }

    pub fn committed(&mut self) {
        self.entries.retain(|e| e.stage != Stage::Committing);
        self.source_empty = false;
    }

    /// After cancellation the final has-more query must see uncommitted work.
    pub fn end_preparation(&mut self) {
        self.entries.clear();
    }
}

fn batch_size(ready: usize, expired: bool, finished: bool, waiting_for_memory: bool) -> usize {
    // Committing releases reservations that can block all remaining readers.
    if expired || finished || waiting_for_memory || ready >= MAX_COMMIT {
        ready.min(MAX_COMMIT)
    } else {
        0
    }
}

#[cfg(test)]
mod tests;
