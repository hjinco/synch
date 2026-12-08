//! What the scheduler does with an error. Hosts classify their own error
//! types into a [`Kind`]. Rust decides whether the error stops sync, reaches
//! the user or is expected.

use serde::Deserialize;

/// The host's classification of an error. Unclassified errors are `None`.
#[derive(Deserialize, Clone, Copy, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub enum Kind {
    /// This device's sync history is ahead of the server.
    History,
    /// The remote vault was deleted or access was revoked.
    Unavailable,
    /// The server paused sync for repair.
    Paused,
    /// The realtime connection dropped. Reconnection handles it.
    Connection,
    /// Device file rules changed during sync. A later run picks them up.
    Rules,
}

/// Why sync stopped for good.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Stop {
    HistoryMismatch,
    Unavailable,
    Paused,
}

impl Stop {
    pub fn name(self) -> &'static str {
        match self {
            Self::HistoryMismatch => "sync_history_mismatch",
            Self::Unavailable => "remote_vault_unavailable",
            Self::Paused => "sync_paused",
        }
    }

    pub fn parse(name: &str) -> Option<Self> {
        [Self::HistoryMismatch, Self::Unavailable, Self::Paused]
            .into_iter()
            .find(|stop| stop.name() == name)
    }

    /// The error itself reaches the user, except for an unavailable vault,
    /// which the host presents through its own notice.
    pub fn surfaces(self) -> bool {
        self != Self::Unavailable
    }
}

/// The terminal stop an error causes, if any.
pub fn terminal(kind: Option<Kind>) -> Option<Stop> {
    match kind? {
        Kind::History => Some(Stop::HistoryMismatch),
        Kind::Unavailable => Some(Stop::Unavailable),
        Kind::Paused => Some(Stop::Paused),
        Kind::Connection | Kind::Rules => None,
    }
}

#[derive(Debug, PartialEq)]
pub enum Response {
    Stop(Stop),
    /// Expected, and handled elsewhere.
    Ignore,
    /// Show the error to the user.
    Surface,
}

/// A connection or session error outside a sync run.
pub fn report(kind: Option<Kind>) -> Response {
    match kind {
        Some(Kind::Paused) => Response::Stop(Stop::Paused),
        Some(Kind::Connection) => Response::Ignore,
        _ => Response::Surface,
    }
}

/// An error that ended a sync run.
pub fn report_sync(kind: Option<Kind>) -> Response {
    match kind {
        Some(Kind::Rules) => Response::Ignore,
        kind => report(kind),
    }
}

/// An error the realtime session raised. A history mismatch surfaces through
/// the pull that detects it instead.
pub fn realtime(kind: Option<Kind>) -> Response {
    match kind {
        Some(Kind::History) => Response::Ignore,
        kind => report(kind),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const ALL: [Option<Kind>; 6] = [
        None,
        Some(Kind::History),
        Some(Kind::Unavailable),
        Some(Kind::Paused),
        Some(Kind::Connection),
        Some(Kind::Rules),
    ];

    #[test]
    fn only_history_access_and_pause_errors_stop_sync() {
        let stops: Vec<_> = ALL.into_iter().map(terminal).collect();
        assert_eq!(
            stops,
            [
                None,
                Some(Stop::HistoryMismatch),
                Some(Stop::Unavailable),
                Some(Stop::Paused),
                None,
                None
            ]
        );
        for stop in [Stop::HistoryMismatch, Stop::Unavailable, Stop::Paused] {
            assert_eq!(Stop::parse(stop.name()), Some(stop));
        }
        assert_eq!(Stop::parse("storage_quota_exceeded"), None);
        assert!(!Stop::Unavailable.surfaces());
        assert!(Stop::Paused.surfaces());
    }

    #[test]
    fn reports_pause_as_a_stop_and_hides_expected_errors() {
        use Response::*;
        let responses =
            |f: fn(Option<Kind>) -> Response| ALL.into_iter().map(f).collect::<Vec<_>>();
        assert_eq!(
            responses(report),
            [
                Surface,
                Surface,
                Surface,
                Stop(super::Stop::Paused),
                Ignore,
                Surface
            ]
        );
        assert_eq!(
            responses(report_sync),
            [
                Surface,
                Surface,
                Surface,
                Stop(super::Stop::Paused),
                Ignore,
                Ignore
            ]
        );
        assert_eq!(
            responses(realtime),
            [
                Surface,
                Ignore,
                Surface,
                Stop(super::Stop::Paused),
                Ignore,
                Surface
            ]
        );
    }
}
