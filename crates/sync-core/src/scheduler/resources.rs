use super::*;
use crate::{File, Local};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Limits {
    pub workers: u32,
    pub transfers: u32,
    pub cpu: u32,
    pub bytes: u64,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct Cost {
    pub workers: u32,
    pub transfers: u32,
    pub cpu: u32,
    pub bytes: u64,
}

impl Cost {
    pub(super) fn fits(self, limit: Limits) -> bool {
        self.workers <= limit.workers
            && self.cpu <= limit.cpu
            && self.transfers <= limit.transfers
            && self.bytes <= limit.bytes
    }

    pub(super) fn plus(self, other: Self) -> Option<Self> {
        Some(Self {
            workers: self.workers.checked_add(other.workers)?,
            cpu: self.cpu.checked_add(other.cpu)?,
            transfers: self.transfers.checked_add(other.transfers)?,
            bytes: self.bytes.checked_add(other.bytes)?,
        })
    }

    pub(super) fn worker(action: Action) -> Self {
        use Action::*;
        Self {
            workers: 1,
            transfers: u32::from(matches!(
                action,
                Upload(_) | Commit(_) | Resolve(_) | Download(_) | Merge { .. }
            )),
            cpu: u32::from(matches!(
                action,
                Hash | Seal(_) | Verify(_) | Merge { .. } | Download(_)
            )),
            bytes: 0,
        }
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Resources {
    pub entries: BTreeSet<EntryId>,
    pub reads: BTreeSet<PathId>,
    pub writes: BTreeSet<PathId>,
}

impl Resources {
    pub fn conflicts(&self, other: &Self) -> bool {
        !self.entries.is_disjoint(&other.entries)
            || !self.writes.is_disjoint(&other.writes)
            || !self.reads.is_disjoint(&other.writes)
            || !self.writes.is_disjoint(&other.reads)
    }

    pub(super) fn include(&mut self, other: &Self) {
        self.entries.extend(&other.entries);
        self.reads.extend(&other.reads);
        self.writes.extend(&other.writes);
    }

    fn touch(&mut self, file: Option<File>, write: bool) {
        if let Some(file) = file {
            if write {
                self.writes.insert(file.path);
            } else {
                self.reads.insert(file.path);
            }
        }
    }

    pub(super) fn preparation(entry: &Entry, local: &Namespace) -> Self {
        let mut set = Self::default();
        set.entries.insert(entry.id());
        set.reads.extend(entry.checkpoint().last_path);
        set.touch(entry.base().content, false);
        set.touch(entry.remote().content, false);
        set.touch(local.file(entry.id()), false);
        if let Local::Verified(file) = entry.local() {
            set.touch(file, false);
        }
        set
    }

    pub(super) fn publication(group: &Group) -> Self {
        let mut set = Self::default();
        for change in group.members() {
            set.entries.insert(change.effect.token.entry);
            set.touch(change.source, true);
            set.touch(change.target, true);
            if let Some(capture) = change.capture {
                let (binding, write) = match capture {
                    Capture::Create(b) => (b, true),
                    Capture::Reuse(b) => (b, false),
                };
                set.entries.insert(binding.id);
                set.touch(Some(binding.file), write);
            }
            if let Action::Install(i) | Action::RecoverInstall(i) = change.effect.action
                && let Some(b) = i.retained
            {
                set.entries.insert(b.id);
                set.touch(Some(b.file), false);
            }
        }
        set
    }
}
