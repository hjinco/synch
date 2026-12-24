//! An interrupted conditional merge may have written the output or just
//! moved the source. Retain edits to either version. A shared prefix alone
//! cannot identify which version was edited.
use super::Planner;

#[derive(Debug, PartialEq, Eq)]
pub enum Saved<T> {
    Original,
    ExtendedEdit(T),
    Merged(T),
}

#[derive(Debug, PartialEq, Eq)]
pub enum Resume<T> {
    Defer,
    KeepJournal,
    Redraft { edit: Option<T>, restore_base: bool },
    Complete(T),
}

impl<T> Saved<T> {
    pub fn exact(current: T, output: bool, source: bool) -> Option<Self> {
        if output {
            Some(Self::Merged(current))
        } else if source {
            Some(Self::Original)
        } else {
            None
        }
    }

    /// Once the original edit has been verified at its current name,
    /// requeue it without rolling the remote index back to another owner.
    pub fn before_exchange(self) -> Resume<T> {
        match self {
            Self::Merged(file) => Resume::Complete(file),
            Self::Original => Resume::Redraft {
                edit: None,
                restore_base: false,
            },
            Self::ExtendedEdit(file) => Resume::Redraft {
                edit: Some(file),
                restore_base: false,
            },
        }
    }

    pub fn resume(self, displaced: bool, moved: bool, can_protect: bool) -> Resume<T> {
        match self {
            Self::Merged(file) => Resume::Complete(file),
            Self::Original if displaced || moved => Resume::KeepJournal,
            _ if !displaced && !can_protect => Resume::Defer,
            original => Resume::Redraft {
                edit: if let Self::ExtendedEdit(file) = original {
                    Some(file)
                } else {
                    None
                },
                restore_base: !displaced,
            },
        }
    }
}

impl Planner {
    /// The host reads the file once under its original reservation and
    /// computes the exact and prefix evidence only when requested.
    pub fn saved_merge<T: Copy + Eq>(
        size: u64,
        source: (u64, T),
        output: (u64, T),
        different_prefix: bool,
        digest: impl FnOnce() -> T,
        mut appended: impl FnMut(T) -> Option<T>,
    ) -> Option<Saved<T>> {
        if size == source.0 || size == output.0 {
            let file = digest();
            if let Some(saved) = Saved::exact(file, (size, file) == output, (size, file) == source)
            {
                return Some(saved);
            }
        }
        if (size < output.0 && !different_prefix) || output.0 == 0 {
            return None;
        }
        let merged = appended(output.1);
        let edit = if source.0 == 0 || source == output {
            None
        } else {
            appended(source.1)
        };
        match (merged, edit) {
            (Some(file), None) => Some(Saved::Merged(file)),
            (None, Some(file)) => Some(Saved::ExtendedEdit(file)),
            _ => None,
        }
    }
}

/// Copy once, then reread the live file before deciding what to queue.
/// A concurrent deletion is a local edit too.
#[derive(Debug, PartialEq, Eq)]
pub enum Preserve {
    Copy,
    Installed,
    Rebase,
}

impl Planner {
    pub fn preserve(
        latest: Option<&str>,
        merged: &str,
        base: Option<&str>,
        same_path: bool,
        inspected_copy: bool,
    ) -> Preserve {
        if !inspected_copy && latest != Some(merged) {
            Preserve::Copy
        } else if same_path && latest.is_some() && latest == base {
            Preserve::Installed
        } else {
            Preserve::Rebase
        }
    }
}
