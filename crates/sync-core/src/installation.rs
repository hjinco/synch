//! Admission for installation at an already resolved name. The host
//! supplies evidence from the locked snapshot, including any exact echo.
//! Only an authenticated receipt can retire a dispatched mutation.
use crate::MAX_REVISION;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Occupant {
    Clean { matches_target: bool },
    EditOfTarget,
    ExactEcho,
    OtherEdit,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Known {
    /// No recorded remote head for this identity.
    New,
    /// A different revision or a different descriptor at the same revision.
    Other(u64),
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

pub fn plan(base: u64, known: Known, revision: u64, local: Occupant) -> Result<Install, Conflict> {
    if !(1..=MAX_REVISION).contains(&revision)
        || base > revision
        || matches!(known, Known::Other(n) if n >= revision)
    {
        return Err(Conflict::Revision);
    }
    match local {
        Occupant::EditOfTarget
        | Occupant::Clean {
            matches_target: true,
        } if known == Known::Target && base == revision => Ok(Install::Installed),
        Occupant::ExactEcho if base.checked_add(1) == Some(revision) => Ok(Install::Acknowledge),
        Occupant::Clean { .. } if known == Known::Target => Ok(Install::Recover),
        Occupant::Clean { .. } => Ok(Install::Download),
        _ => Err(Conflict::Edit),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn replay_never_loses_a_newer_save_or_accepts_an_unrelated_receipt() {
        let clean = Occupant::Clean {
            matches_target: true,
        };
        assert_eq!(plan(1, Known::Target, 2, clean), Ok(Install::Recover));
        assert_eq!(plan(2, Known::Target, 2, clean), Ok(Install::Installed));
        assert_eq!(plan(1, Known::Other(2), 2, clean), Err(Conflict::Revision));
        assert_eq!(
            plan(2, Known::Target, 2, Occupant::EditOfTarget),
            Ok(Install::Installed)
        );
        assert_eq!(
            plan(1, Known::Target, 2, Occupant::EditOfTarget),
            Err(Conflict::Edit)
        );
        assert_eq!(
            plan(1, Known::Other(1), 2, Occupant::OtherEdit),
            Err(Conflict::Edit)
        );
        assert_eq!(
            plan(1, Known::Other(1), 2, Occupant::ExactEcho),
            Ok(Install::Acknowledge)
        );
        assert_eq!(
            plan(1, Known::Other(1), 3, Occupant::ExactEcho),
            Err(Conflict::Edit)
        );
    }
}
