use super::run::{Completion, PushResult, PushRun};
use super::{Candidate, commit};

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Step {
    Priority,
    Regular,
    Wait,
    Commit,
    Drain,
    Reconcile,
    Checkpoint,
    Stalled,
    Done,
}

#[derive(Clone, Copy, PartialEq)]
enum Phase {
    Supply,
    Priority,
    Regular,
    Poll,
    Commit,
    Drain,
    Reconcile,
    Probe,
    Finish,
    Checkpoint,
    Done,
}

/// One drain owns the queue until every host reader has released its reservation.
/// Only then can reconciliation and the final pending-work probe see all entries.
pub struct Driver {
    run: PushRun,
    start: u64,
    phase: Phase,
    receipt: Option<commit::Receipt>,
    batch: Vec<String>,
    prefix: usize,
    restored: bool,
    has_more: bool,
}

impl Driver {
    pub fn new(start: u64, priority: Vec<String>, concurrency: Option<usize>) -> Self {
        Self {
            run: PushRun::new(start, priority, concurrency),
            start,
            phase: Phase::Supply,
            receipt: None,
            batch: vec![],
            prefix: 0,
            restored: false,
            has_more: false,
        }
    }

    pub fn limit(&self) -> usize {
        if self.phase == Phase::Probe {
            1
        } else {
            self.run.queue.capacity()
        }
    }

    pub fn ids(&self) -> Vec<String> {
        match self.phase {
            Phase::Priority => self.run.queue.priority(),
            Phase::Commit => self.batch.clone(),
            Phase::Regular | Phase::Probe => self.run.queue.excluded(),
            _ => vec![],
        }
    }

    pub fn prefix(&self) -> usize {
        self.prefix
    }
    pub fn checkpoint(&self) -> u64 {
        self.run.checkpoint()
    }
    pub fn finish(self) -> PushResult {
        self.run.finish(self.has_more)
    }

    pub fn defer(&mut self, id: String, reason: Deferral) {
        self.restored |= reason == Deferral::Restored;
        self.has_more |= reason != Deferral::Excluded;
        self.run.queue.defer(id);
    }

    pub fn workers(&mut self, interrupt: bool) -> Vec<String> {
        if interrupt {
            self.run.queue.yield_work();
        }
        self.run.queue.start()
    }

    pub fn prepared(&mut self, id: &str) -> Result<(), &'static str> {
        self.run.queue.prepared(id)
    }

    pub fn dispatch(&mut self, interrupt: bool) -> Vec<super::queue::Dispatch> {
        if interrupt {
            self.run.queue.yield_work();
        }
        self.run.queue.dispatch()
    }

    pub fn begin_upload(&mut self, id: &str, interrupt: bool) -> Result<bool, &'static str> {
        self.run.queue.begin_upload(id, interrupt)
    }

    pub fn admission(&self) -> std::rc::Rc<super::admission::Admission> {
        self.run.queue.admission.clone()
    }

    pub fn cancelled(&mut self, id: &str) -> Result<(), &'static str> {
        self.run.queue.cancelled(id)
    }

    pub fn ready(&mut self, id: String, outcome: Completion) -> Result<(), &'static str> {
        self.run.queue.ready(&id, outcome)
    }

    pub fn match_results(
        &mut self,
        requests: &[&impl commit::Published],
        replies: Vec<crate::execution::publication::Reply>,
    ) -> Result<commit::Effects, String> {
        if self.phase != Phase::Commit || self.receipt.is_some() {
            return Err("Unexpected push reply".into());
        }
        let receipt = self
            .receipt
            .insert(commit::match_results(requests, replies)?);
        let effects = receipt.take_effects();
        // An accepted sibling can wait on crypto or storage. Stop admitting
        // work as soon as the validated reply establishes a stale base.
        if effects
            .repairs
            .iter()
            .any(|r| matches!(r.action, commit::Action::Stale))
        {
            self.run.queue.yield_work();
        }
        Ok(effects)
    }

    pub fn applied(&mut self) -> Result<(), &'static str> {
        self.receipt
            .as_mut()
            .ok_or("Missing push receipt")?
            .applied(&mut self.run);
        Ok(())
    }

    pub fn repaired(&mut self, copied: bool) -> Result<&'static str, &'static str> {
        self.receipt
            .as_mut()
            .ok_or("Missing push receipt")?
            .repaired(&mut self.run, copied)
    }

    /// The host returns only candidate headers. Payloads stay in the host, keyed
    /// by the selected entry IDs. A pull can interrupt an outstanding store read.
    pub fn loaded(
        &mut self,
        rows: Vec<Candidate>,
        markers: Vec<String>,
        interrupt: bool,
    ) -> Result<Vec<usize>, &'static str> {
        if !matches!(self.phase, Phase::Priority | Phase::Regular | Phase::Probe) {
            return Err("Unexpected push store response");
        }
        let probe = self.phase == Phase::Probe;
        if !probe && (interrupt || self.limit() == 0) {
            self.run.queue.yield_work();
            self.phase = Phase::Poll;
            return Ok(vec![]);
        }
        let priority = self.phase == Phase::Priority;
        let empty = rows.is_empty();
        let Some(indices) = self
            .run
            .queue
            .select(&rows, markers, self.limit(), priority)
        else {
            self.phase = Phase::Regular;
            return Ok(vec![]);
        };
        if !priority && !empty && indices.is_empty() {
            // The page contained only deferred or blocked entries. Read past it.
            return Ok(vec![]);
        }
        if probe {
            self.has_more = !indices.is_empty();
            self.phase = Phase::Finish;
            return Ok(vec![]);
        }
        self.run
            .queue
            .enqueue(indices.iter().map(|&i| rows[i].entry_id.clone()).collect())?;
        self.phase = Phase::Poll;
        Ok(indices)
    }

    /// Calling advance acknowledges the previous effect. Worker completions
    /// may arrive during a read or a commit without advancing that effect.
    pub fn advance(
        &mut self,
        interrupt: bool,
        expired: bool,
        memory_waiting: bool,
    ) -> Result<Step, &'static str> {
        if self.receipt.as_ref().is_some_and(commit::Receipt::pending) {
            return Err("Push commit has unapplied results");
        }
        if interrupt {
            self.run.queue.yield_work();
        }
        loop {
            match self.phase {
                Phase::Supply => {
                    self.phase = if self.run.stopped() {
                        Phase::Drain
                    } else if self.limit() == 0 {
                        Phase::Poll
                    } else if !self.run.queue.has_priority() {
                        Phase::Regular
                    } else {
                        Phase::Priority
                    };
                }
                Phase::Priority | Phase::Regular if self.limit() == 0 => self.phase = Phase::Poll,
                Phase::Priority => return Ok(Step::Priority),
                Phase::Regular | Phase::Probe => return Ok(Step::Regular),
                Phase::Poll => match self.run.queue.poll(expired, memory_waiting) {
                    None => self.phase = Phase::Drain,
                    Some(ids) if ids.is_empty() => {
                        self.phase = Phase::Supply;
                        return Ok(Step::Wait);
                    }
                    Some(batch) => {
                        self.prefix = self.run.commit_prefix(&batch);
                        self.batch = batch.into_iter().map(|(id, _)| id).collect();
                        self.phase = Phase::Commit;
                        return Ok(Step::Commit);
                    }
                },
                Phase::Commit => {
                    self.receipt = None;
                    self.batch.clear();
                    self.run.queue.committed();
                    self.phase = Phase::Supply;
                }
                Phase::Drain => {
                    self.phase = Phase::Reconcile;
                    return Ok(Step::Drain);
                }
                Phase::Reconcile => {
                    self.run.queue.end_preparation();
                    self.phase = if self.has_more {
                        Phase::Finish
                    } else {
                        Phase::Probe
                    };
                    if self.restored {
                        return Ok(Step::Reconcile);
                    }
                }
                Phase::Finish => {
                    self.phase = Phase::Checkpoint;
                    if self.checkpoint() > self.start {
                        return Ok(Step::Checkpoint);
                    }
                }
                Phase::Checkpoint => {
                    self.phase = Phase::Done;
                    if !interrupt && self.run.stalled() {
                        return Ok(Step::Stalled);
                    }
                }
                Phase::Done => return Ok(Step::Done),
            }
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, serde::Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Deferral {
    Restored,
    Superseded,
    Excluded,
}

#[cfg(test)]
mod tests;
