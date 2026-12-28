//! Admission for installation at an already resolved name. The host
//! supplies evidence from the locked snapshot, including any exact echo.
//! Only an authenticated receipt can retire a dispatched mutation.
use crate::MAX_REVISION;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Occupant {
    Clean,
    MatchesTarget,
    EditOfTarget,
    ExactEcho,
    OtherEdit,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Known {
    /// No recorded remote head for this identity.
    New,
    Older,
    /// Includes a different descriptor at the same revision.
    SameOrNewer,
    /// Same revision, authenticated name, digest, key and immutable root.
    Target,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Install {
    Download,
    Recover,
    Acknowledge,
    Installed,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Conflict {
    Revision,
    Edit,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Base {
    Earlier,
    Direct,
    Same,
    Later,
}

impl Base {
    pub fn compare(base: u64, revision: u64) -> Result<Self, Conflict> {
        if !(1..=MAX_REVISION).contains(&revision) {
            return Err(Conflict::Revision);
        }
        Ok(match revision.checked_sub(base) {
            None => Self::Later,
            Some(0) => Self::Same,
            Some(1) => Self::Direct,
            Some(_) => Self::Earlier,
        })
    }

    pub fn plan(self, known: Known, local: Occupant) -> Result<Install, Conflict> {
        use Occupant::*;
        if self == Self::Later || known == Known::SameOrNewer {
            return Err(Conflict::Revision);
        }
        match local {
            EditOfTarget | MatchesTarget if known == Known::Target && self == Self::Same => {
                Ok(Install::Installed)
            }
            ExactEcho if self == Self::Direct => Ok(Install::Acknowledge),
            Clean | MatchesTarget if known == Known::Target => Ok(Install::Recover),
            Clean | MatchesTarget => Ok(Install::Download),
            _ => Err(Conflict::Edit),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn replay_never_loses_a_newer_save_or_accepts_an_unrelated_receipt() {
        use {Conflict::*, Install::*, Known::*, Occupant::*};
        let plan = |base, known, revision, local| Base::compare(base, revision)?.plan(known, local);
        assert_eq!(plan(1, Target, 2, MatchesTarget), Ok(Recover));
        assert_eq!(plan(2, Target, 2, MatchesTarget), Ok(Installed));
        assert_eq!(plan(1, SameOrNewer, 2, MatchesTarget), Err(Revision));
        assert_eq!(plan(2, Target, 2, EditOfTarget), Ok(Installed));
        assert_eq!(plan(1, Target, 2, EditOfTarget), Err(Edit));
        assert_eq!(plan(1, Older, 2, OtherEdit), Err(Edit));
        assert_eq!(plan(1, Older, 2, ExactEcho), Ok(Acknowledge));
        assert_eq!(plan(1, Older, 3, ExactEcho), Err(Edit));
        for (base, revision) in [(0, 0), (3, 2), (0, MAX_REVISION + 1)] {
            assert_eq!(plan(base, New, revision, Clean), Err(Revision));
        }
    }
}
