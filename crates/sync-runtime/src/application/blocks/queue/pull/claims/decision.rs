//! Decisions over authenticated heads. The caller checks eligibility,
//! path rules and local ownership again before executing a repair.
#[derive(Debug, PartialEq, Eq)]
pub(super) enum Plan {
    Defer,
    RenameIncoming,
    RenameOccupant,
    FreeLocal,
}

pub(super) enum Occupant<'a> {
    Draft,
    Published {
        id: &'a str,
        path: &'a str,
        installed: bool,
    },
}

pub(super) fn decide(incoming: &str, path: &str, occupant: Occupant<'_>) -> Plan {
    match occupant {
        Occupant::Draft => Plan::FreeLocal,
        Occupant::Published {
            id,
            path: other,
            installed,
        } => {
            if id == incoming {
                Plan::Defer
            } else if other == path {
                // All devices must pick the same loser, regardless of listing order.
                if id > incoming {
                    Plan::RenameOccupant
                } else {
                    Plan::RenameIncoming
                }
            } else if installed {
                Plan::FreeLocal
            } else {
                // Let an uninstalled move release the path on its own.
                Plan::Defer
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_confirmed_duplicate_gets_a_conflict_name() {
        let published = |path, installed| Occupant::Published {
            id: "b",
            path,
            installed,
        };
        assert_eq!(
            decide("a", "x", published("x", false)),
            Plan::RenameOccupant
        );
        assert_eq!(decide("c", "x", published("x", true)), Plan::RenameIncoming);
        assert_eq!(decide("b", "x", published("x", true)), Plan::Defer);
        assert_eq!(decide("a", "x", published("y", false)), Plan::Defer);
        assert_eq!(decide("a", "x", published("y", true)), Plan::FreeLocal);
        assert_eq!(decide("a", "x", Occupant::Draft), Plan::FreeLocal);
    }
}
