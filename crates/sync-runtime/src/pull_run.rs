use crate::checkpoint;
use serde::{Deserialize, Serialize};
use std::collections::HashSet;

#[derive(Default, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Totals {
    pub entries_applied: u64,
    pub files_written: u64,
    pub files_deleted: u64,
    pub conflicts_created: u64,
}

#[derive(Deserialize)]
pub struct Applied {
    pub window: Vec<u64>,
    pub deferred: Vec<u64>,
    pub totals: Totals,
}

#[derive(Debug, PartialEq)]
pub enum PageAction {
    Buffer,
    Apply,
    IncludeDeferred,
    Finish,
}

enum Phase {
    Reading,
    Applying { last: bool },
    Done,
}

/// One bounded listing. The host owns decrypted pages and joins its single
/// prefetch before dropping this run. A failed write aborts the entire run.
pub struct PullRun {
    window_size: usize,
    recovering: bool,
    seen: HashSet<String>,
    target: Option<u64>,
    phase: Phase,
    cursor: u64,
    first_deferred: Option<u64>,
    totals: Totals,
}

#[derive(Serialize)]
pub struct ResultSummary {
    pub cursor: u64,
    #[serde(flatten)]
    pub totals: Totals,
}

impl PullRun {
    pub fn new(cursor: u64, window_size: usize, recovering: bool) -> Self {
        Self {
            window_size,
            recovering,
            seen: HashSet::new(),
            target: None,
            phase: Phase::Reading,
            cursor,
            first_deferred: None,
            totals: Totals::default(),
        }
    }

    // Prefetch may run while the previous window is being applied. Only deduplication
    // may run ahead. A prefetched target must never affect the current checkpoint.
    pub fn receive(&mut self, keys: Vec<String>) -> Vec<u32> {
        keys.into_iter()
            .enumerate()
            .filter_map(|(i, key)| self.seen.insert(key).then_some(i as u32))
            .collect()
    }

    pub fn page(
        &mut self,
        target: u64,
        more: bool,
        buffered: usize,
    ) -> Result<PageAction, &'static str> {
        if !matches!(self.phase, Phase::Reading) {
            return Err("Unexpected pull page.");
        }
        if self.recovering && self.target.is_some_and(|previous| previous != target) {
            return Err("Entry-state pagination changed its target cursor.");
        }
        self.target = Some(target);
        if more && (self.recovering || buffered < self.window_size) {
            return Ok(PageAction::Buffer);
        }
        if !more && !self.recovering && buffered == 0 {
            self.phase = Phase::Done;
            return Ok(PageAction::Finish);
        }
        self.phase = Phase::Applying { last: !more };
        Ok(if self.recovering {
            PageAction::IncludeDeferred
        } else {
            PageAction::Apply
        })
    }

    /// Called only after vault and store application succeeded. Persist any returned
    /// cursor before consuming another page. Never acknowledge a deferred suffix.
    pub fn applied(&mut self, applied: Applied) -> Result<Option<u64>, &'static str> {
        let Phase::Applying { last } = self.phase else {
            return Err("Unexpected pull window completion.");
        };
        self.totals.entries_applied += applied.totals.entries_applied;
        self.totals.files_written += applied.totals.files_written;
        self.totals.files_deleted += applied.totals.files_deleted;
        self.totals.conflicts_created += applied.totals.conflicts_created;
        self.first_deferred = applied.deferred.into_iter().min();
        let next = checkpoint::pull(
            self.cursor,
            applied.window.into_iter().max(),
            self.first_deferred,
            if last { self.target } else { None },
        );
        self.phase = if last { Phase::Done } else { Phase::Reading };
        let write = (next > self.cursor).then_some(next);
        self.cursor = next;
        Ok(write)
    }

    pub fn needs_final_cursor(&self) -> bool {
        self.target.is_some_and(|target| target > self.cursor)
    }

    // An empty final page can advance the target. Re-read the durable cursor first
    // so a concurrent advancement cannot be undone by the final checkpoint.
    pub fn finish(&self, durable: Option<u64>) -> Result<ResultSummary, &'static str> {
        if !matches!(self.phase, Phase::Done) {
            return Err("Pull has unfinished pages.");
        }
        let cursor = if self.needs_final_cursor() {
            checkpoint::pull(
                durable.ok_or("Missing durable pull cursor.")?,
                None,
                self.first_deferred,
                self.target,
            )
        } else {
            self.cursor
        };
        Ok(ResultSummary {
            cursor,
            totals: self.totals.clone(),
        })
    }
}
