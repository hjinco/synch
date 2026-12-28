use sync_core::cursor as checkpoint;

#[derive(Default, Clone)]
pub struct Totals {
    pub entries_applied: u64,
    pub files_written: u64,
    pub files_deleted: u64,
    pub conflicts_created: u64,
}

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

/// Checkpoints for one bounded listing. A failed write aborts the entire run.
pub struct PullRun {
    window_size: usize,
    recovering: bool,

    target: Option<u64>,
    phase: Phase,
    cursor: u64,
    first_deferred: Option<u64>,
    totals: Totals,
}

pub(crate) struct ResultSummary {
    pub cursor: u64,
    #[cfg(test)]
    pub totals: Totals,
}

impl PullRun {
    pub fn new(cursor: u64, window_size: usize, recovering: bool) -> Self {
        Self {
            window_size,
            recovering,

            target: None,
            phase: Phase::Reading,
            cursor,
            first_deferred: None,
            totals: Totals::default(),
        }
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
            #[cfg(test)]
            totals: self.totals.clone(),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn applied(window: &[u64], deferred: &[u64]) -> Applied {
        Applied {
            window: window.to_vec(),
            deferred: deferred.to_vec(),
            totals: Totals {
                entries_applied: (window.len() - deferred.len()) as u64,
                ..Totals::default()
            },
        }
    }

    #[test]
    fn pages_wait_for_the_current_window_to_complete() {
        let mut run = PullRun::new(4, 2, false);
        assert_eq!(run.page(12, true, 1), Ok(PageAction::Buffer));
        assert_eq!(run.page(12, true, 3), Ok(PageAction::Apply));
        assert!(run.page(12, false, 1).is_err());
        assert!(run.finish(None).is_err());
        assert_eq!(run.applied(applied(&[5, 8, 9], &[9, 8])), Ok(Some(7)));
        assert_eq!(run.page(12, false, 3), Ok(PageAction::Apply));
        assert_eq!(run.applied(applied(&[8, 9, 10], &[])), Ok(Some(12)));
        assert!(!run.needs_final_cursor());
        let result = run.finish(None).unwrap();
        assert_eq!(result.cursor, 12);
        assert_eq!(result.totals.entries_applied, 4);
    }

    #[test]
    fn counts_file_effects_once_when_a_deferred_entry_returns() {
        let mut run = PullRun::new(0, 2, false);
        run.page(3, true, 2).unwrap();
        let mut first = applied(&[1, 2], &[2]);
        first.totals.files_written = 1;
        first.totals.conflicts_created = 1;
        assert_eq!(run.applied(first), Ok(Some(1)));

        run.page(3, false, 2).unwrap();
        let mut last = applied(&[2, 3], &[]);
        last.totals.files_written = 1;
        last.totals.files_deleted = 1;
        assert_eq!(run.applied(last), Ok(Some(3)));

        let totals = run.finish(None).unwrap().totals;
        assert_eq!(totals.entries_applied, 3);
        assert_eq!(totals.files_written, 2);
        assert_eq!(totals.files_deleted, 1);
        assert_eq!(totals.conflicts_created, 1);
    }

    #[test]
    fn empty_final_page_respects_concurrent_advances() {
        let mut run = PullRun::new(4, 1, false);
        run.page(12, true, 2).unwrap();
        assert_eq!(run.applied(applied(&[9, 5], &[])), Ok(Some(9)));
        assert_eq!(run.page(12, false, 0), Ok(PageAction::Finish));
        assert!(run.needs_final_cursor());
        assert!(run.finish(None).is_err());
        assert_eq!(run.finish(Some(9)).unwrap().cursor, 12);
        assert_eq!(run.finish(Some(15)).unwrap().cursor, 15);
    }

    #[test]
    fn a_deferred_suffix_caps_the_final_checkpoint_without_rewinding() {
        let mut run = PullRun::new(10, 1, false);
        run.page(12, false, 3).unwrap();
        assert_eq!(run.applied(applied(&[5, 8, 9], &[9, 8])), Ok(None));
        assert_eq!(run.finish(Some(10)).unwrap().cursor, 10);
    }

    #[test]
    fn re_inclusion_requires_one_snapshot_even_when_the_delta_is_empty() {
        let mut run = PullRun::new(4, 1, true);
        assert_eq!(run.page(12, true, 5), Ok(PageAction::Buffer));
        assert!(run.page(13, false, 5).is_err());
        let mut empty = PullRun::new(4, 1, true);
        assert_eq!(empty.page(12, false, 0), Ok(PageAction::IncludeDeferred));
        assert_eq!(empty.applied(applied(&[2], &[])), Ok(Some(12)));
    }

    #[test]
    fn deferred_and_concurrently_advanced_cursors_preserve_js_safe_integer_precision() {
        let end = (1_u64 << 53) - 1;
        let mut run = PullRun::new(end - 3, 1, false);
        assert_eq!(run.page(end, false, 1), Ok(PageAction::Apply));
        assert_eq!(run.applied(applied(&[end], &[end])), Ok(Some(end - 1)));
        assert!(run.needs_final_cursor());
        assert_eq!(run.finish(Some(end)).unwrap().cursor, end);
    }
}
