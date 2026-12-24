//! Decisions over authenticated heads. The caller checks eligibility,
//! path rules and local ownership again before executing a repair.
use alloc::{collections::BTreeSet, format, string::String};

/// A batch may touch either a file or its ancestors. The host supplies
/// portable alias keys. The original authenticated spelling stays with it.
#[derive(Default, Debug, Clone, PartialEq, Eq)]
pub struct Reservations(BTreeSet<String>);

pub fn overlap(a: &str, b: &str) -> bool {
    let under = |path: &str, root: &str| {
        path.strip_prefix(root)
            .is_some_and(|tail| tail.is_empty() || tail.starts_with('/'))
    };
    under(a, b) || under(b, a)
}

impl Reservations {
    pub fn is_empty(&self) -> bool {
        self.0.is_empty()
    }

    fn available(&self, key: &str) -> bool {
        if self.0.contains(key)
            || key
                .match_indices('/')
                .any(|(i, _)| self.0.contains(&key[..i]))
        {
            return false;
        }
        let prefix = format!("{key}/");
        self.0
            .range(prefix..)
            .next()
            .is_none_or(|p| !overlap(p, key))
    }

    // One delivery may hold both spellings of a case-only rename. Check
    // against other deliveries as a unit, never against its own source.
    pub(crate) fn acquire(&mut self, paths: &[String]) -> bool {
        if paths.iter().any(|path| !self.available(path)) {
            return false;
        }
        self.0.extend(paths.iter().cloned());
        true
    }

    pub(crate) fn release(&mut self, paths: &[String]) {
        for path in paths {
            self.0.remove(path);
        }
    }

    /// A rejected rename must not hold either side of the move.
    pub fn reserve(&mut self, source: String, destination: Option<String>) -> bool {
        if !self.available(&source) {
            return false;
        }
        if let Some(target) = destination {
            if overlap(&source, &target) || !self.available(&target) {
                return false;
            }
            self.0.insert(target);
        }
        self.0.insert(source);
        true
    }
}

#[derive(Debug, PartialEq, Eq)]
pub enum Plan {
    Defer,
    RenameIncoming,
    RenameOccupant,
    FreeLocal,
}

pub enum Occupant<'a> {
    Draft,
    Published {
        id: &'a str,
        path: &'a str,
        installed: bool,
    },
}

pub fn decide(incoming: &str, path: &str, occupant: Occupant<'_>) -> Plan {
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
    fn a_rejected_move_releases_both_names() {
        let mut paths = Reservations::default();
        assert!(paths.reserve("folder/note".into(), None));
        for (from, to) in [
            ("free", "folder"),
            ("folder", "free"),
            ("free", "free/child"),
            ("free", "free"),
        ] {
            assert!(!paths.reserve(from.into(), Some(to.into())));
        }
        assert!(paths.reserve("free".into(), Some("target/file".into())));
        assert!(!paths.reserve("target".into(), None));
        assert!(!paths.reserve("free/child".into(), None));
        assert!(paths.reserve("target.txt".into(), None));
    }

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
