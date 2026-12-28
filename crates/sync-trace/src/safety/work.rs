//! Only an acknowledged local batch or committed transaction changes the
//! known queue. A selector can exempt one generation, not a future edit.
use super::*;
use crate::evidence::{Write, push::Selection};

#[derive(Default)]
pub(super) struct Work {
    batches: BTreeMap<u64, Vec<(u64, Option<u64>)>>,
    pending: BTreeMap<u64, (Option<u64>, Option<u64>)>,
    members: usize,
}

impl Work {
    pub(super) fn len(&self) -> usize {
        self.batches.len() + self.pending.len() + self.members
    }
    pub(super) fn outstanding(&self) -> bool {
        !self.pending.is_empty() || !self.batches.is_empty()
    }
    pub(super) fn stored(&mut self, file: u64, e: &Evidence) {
        if e.edit.is_some() || e.submission.is_some() {
            self.pending.insert(file, (e.edit, e.submission));
        } else {
            self.pending.remove(&file);
        }
    }
    pub(super) fn observe(&mut self, seq: u64, e: Evidence, report: &mut Report) {
        match e.detail {
            Detail::Local(Local::Batch { .. }) => {
                self.batches.insert(seq, Vec::new());
            }
            Detail::Local(Local::Write { change, .. }) => {
                let Some(file) = e.file else {
                    return;
                };
                let Some(batch) = e.cause.and_then(|cause| self.batches.get_mut(&cause)) else {
                    report.missing(Completion, "Missing local write batch");
                    return;
                };
                let edit = match change {
                    Write::QueueDelete | Write::QueueUpsert | Write::FollowLegacy
                        if e.edit.is_some() =>
                    {
                        e.edit
                    }
                    Write::Clear | Write::Remove => None,
                    Write::Refresh | Write::Other => return,
                    _ => {
                        report.missing(Completion, "Missing edit generation");
                        return;
                    }
                };
                batch.push((file, edit));
                self.members += 1;
            }
            Detail::Local(result @ (Local::Committed | Local::CommitFailed)) => {
                let Some(batch) = e.cause.and_then(|cause| self.batches.remove(&cause)) else {
                    report.missing(Completion, "Missing local batch for a commit");
                    return;
                };
                self.members -= batch.len();
                if result == Local::Committed {
                    for (file, edit) in batch {
                        if edit.is_some() {
                            self.pending.insert(file, (edit, None));
                        } else {
                            self.pending.remove(&file);
                        }
                    }
                }
            }
            Detail::Push(Push::Selection { result, .. }) => {
                let Some(file) = e.file else {
                    return;
                };
                match result {
                    Selection::Excluded | Selection::Missing => {
                        if self.pending.get(&file) == Some(&(e.edit, e.submission)) {
                            self.pending.remove(&file);
                        }
                    }
                    Selection::Skipped => {}
                    _ => {
                        self.pending.insert(file, (e.edit, e.submission));
                    }
                }
            }
            _ => {}
        }
    }
}
