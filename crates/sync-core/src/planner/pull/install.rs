//! The target is authenticated, but an earlier publication or a new save
//! can already occupy the destination. Check disk before requesting bytes.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Live {
    Unverified,
    Target,
    Prior,
    Different,
}

impl Live {
    /// An absent hash never proves equality. Prefer the target if both match.
    pub fn compare(hash: Option<&str>, target: Option<&str>, prior: Option<&str>) -> Self {
        match hash {
            None => Self::Unverified,
            _ if hash == target => Self::Target,
            _ if hash == prior => Self::Prior,
            _ => Self::Different,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Download {
    pub replay: bool,
    pub installed_source: bool,
    pub supported: bool,
    pub read_only: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Next {
    VerifyJournal,
    CheckSource,
    RecoverAppend,
    AlreadyInstalled,
    Recheck,
    Defer,
    Unsupported,
    Fetch,
}

impl Download {
    fn fetch(self) -> Next {
        if self.supported {
            Next::Fetch
        } else {
            Next::Unsupported
        }
    }

    pub fn inspect(self, exists: bool, can_verify: bool) -> Next {
        if !exists || (!self.supported && !self.replay) {
            self.fetch()
        } else if self.replay && can_verify {
            Next::VerifyJournal
        } else if self.installed_source {
            Next::CheckSource
        } else {
            Next::Defer
        }
    }

    /// Missing hashes are never equality. A replacement interrupted after
    /// the copy must be verified before retiring the journal.
    pub fn observed(self, live: Live) -> Next {
        if !self.replay {
            return Next::Defer;
        }
        if live == Live::Target {
            Next::AlreadyInstalled
        } else if self.installed_source && live == Live::Prior {
            Next::CheckSource
        } else if self.read_only {
            Next::Defer
        } else {
            Next::RecoverAppend
        }
    }

    pub fn checked(self, source_fits: bool) -> Next {
        if source_fits {
            self.fetch()
        } else {
            Next::Recheck
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Occupied {
    Defer,
    Retire,
    CheckVacancy,
}

/// A different published entry has already taken the old local path.
/// Never consume that file as the source of this operation.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Displaced {
    pub versioned: bool,
    pub authorized: bool,
    pub deleted: bool,
    pub moved: bool,
    pub claimed: bool,
    pub staged: bool,
}

impl Displaced {
    pub fn resolve(self, acknowledged: bool) -> Occupied {
        if !self.versioned || !self.authorized || !acknowledged {
            Occupied::Defer
        } else if self.deleted {
            Occupied::Retire
        } else if self.moved && !self.claimed && self.staged {
            Occupied::CheckVacancy
        } else {
            Occupied::Defer
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Replacement {
    pub replay: bool,
    pub recorded: bool,
    pub replacing: bool,
    pub source_exists: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Apply {
    Defer,
    FinishPublished,
    Accept { same: bool },
    Move,
}

impl Replacement {
    pub fn check_destination(self, different_path: bool) -> bool {
        self.replacing && different_path && (!self.replay || self.source_exists)
    }

    pub fn check_publication(self) -> bool {
        self.replay && self.replacing && !self.recorded
    }

    pub fn apply(self, ack: Option<bool>, published: bool) -> Apply {
        if self.check_publication() && published {
            Apply::FinishPublished
        } else if self.recorded && self.source_exists {
            Apply::Defer
        } else if let Some(same) = ack {
            Apply::Accept { same }
        } else {
            Apply::Move
        }
    }
}
