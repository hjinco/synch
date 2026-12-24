//! Resolve a text merge at the name selected by the two independent
//! spelling changes. A failed verification on replay can be a completed
//! conflict copy, so the original must never be treated as a new edit.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Prepare<'a> {
    Preserve,
    CheckPublished(&'a str),
    ReadHistory(&'a str),
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Result {
    Recheck,
    Preserve,
    Defer,
    Write { queue_edit: bool },
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Evidence {
    SourceChanged,
    Overlap,
    Capacity,
    Merged {
        same_as_remote: bool,
        writable: bool,
    },
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Merge {
    pub replay: bool,
}

impl Merge {
    pub fn prepare<'a>(self, base: &str, source: &'a str, target: &'a str) -> Prepare<'a> {
        let destination = if base == target { source } else { target };
        if !self.replay || source != destination {
            Prepare::ReadHistory(destination)
        } else if base != target {
            Prepare::CheckPublished(destination)
        } else {
            Prepare::Preserve
        }
    }

    pub fn observed(self, event: Evidence) -> Result {
        match event {
            Evidence::SourceChanged if !self.replay => Result::Recheck,
            Evidence::SourceChanged | Evidence::Overlap => Result::Preserve,
            Evidence::Capacity
            | Evidence::Merged {
                writable: false, ..
            } => Result::Defer,
            Evidence::Merged {
                same_as_remote,
                writable: true,
            } => Result::Write {
                queue_edit: !same_as_remote,
            },
        }
    }
}
