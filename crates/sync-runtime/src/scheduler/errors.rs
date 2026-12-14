//! Hosts identify platform exceptions. Rust interprets server codes and decides
//! whether to stop, report or ignore a failure.
use serde::Deserialize;

use crate::realtime::REPAIR_MESSAGE;
pub fn server_pause(code: Option<&str>, api_message: Option<&str>) -> bool {
    code == Some("sync_paused")
        || (code == Some("forbidden") && api_message == Some(REPAIR_MESSAGE))
}

#[derive(Clone, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct ErrorFacts {
    pub code: Option<String>,
    pub api_message: Option<String>,
    pub realtime: bool,
    pub unavailable: bool,
    pub connection: bool,
    pub rules: bool,
    pub dependencies: Option<Vec<String>>,
}

impl ErrorFacts {
    pub fn classify(self) -> Option<Kind> {
        let code = self.code.as_deref();
        if self.realtime && code == Some(crate::realtime::CURSOR_AHEAD) {
            Some(Kind::History)
        } else if self.realtime
            && matches!(code, Some("update_required" | "server_update_required"))
        {
            Some(Kind::UpdateRequired)
        } else if self.unavailable {
            Some(Kind::Unavailable)
        } else if server_pause(code, self.api_message.as_deref()) {
            Some(Kind::Paused)
        } else if self.connection {
            Some(Kind::Connection)
        } else if self.rules {
            Some(Kind::Rules)
        } else {
            self.dependencies.map(Kind::Dependencies)
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Kind {
    /// This device's sync history is ahead of the server.
    History,
    /// The remote vault was deleted or access was revoked.
    Unavailable,
    UpdateRequired,
    /// The server paused sync for repair.
    Paused,
    /// The realtime connection dropped. Reconnection handles it.
    Connection,
    /// Device file rules changed during sync. A later run picks them up.
    Rules,
    /// Local path owners that must publish their edits before recovery can proceed.
    Dependencies(Vec<String>),
}

/// Why sync stopped for good.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Stop {
    HistoryMismatch,
    UpdateRequired,
    Unavailable,
    Paused,
}

impl Stop {
    pub fn name(self) -> &'static str {
        match self {
            Self::UpdateRequired => "update_required",
            Self::HistoryMismatch => "sync_history_mismatch",
            Self::Unavailable => "remote_vault_unavailable",
            Self::Paused => "sync_paused",
        }
    }

    /// The error itself reaches the user, except for an unavailable vault,
    /// which the host presents through its own notice.
    pub fn surfaces(self) -> bool {
        self != Self::Unavailable
    }
}

/// The terminal stop an error causes, if any.
pub fn terminal(kind: Option<&Kind>) -> Option<Stop> {
    match kind? {
        Kind::UpdateRequired => Some(Stop::UpdateRequired),
        Kind::History => Some(Stop::HistoryMismatch),
        Kind::Unavailable => Some(Stop::Unavailable),
        Kind::Paused => Some(Stop::Paused),
        Kind::Connection | Kind::Rules | Kind::Dependencies(_) => None,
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
        Some(Kind::UpdateRequired) => Response::Stop(Stop::UpdateRequired),
        Some(Kind::Paused) => Response::Stop(Stop::Paused),
        Some(Kind::Connection) => Response::Ignore,
        _ => Response::Surface,
    }
}

/// Decide once, before changing the queue or notifying a possibly reentrant host.
pub(super) enum SyncFailure {
    Stop(Stop),
    Retry {
        priority: Option<Vec<String>>,
        surface: bool,
    },
}

pub(super) fn sync_failure(kind: Option<Kind>) -> SyncFailure {
    if let Some(stop) = terminal(kind.as_ref()) {
        return SyncFailure::Stop(stop);
    }
    let surface = !matches!(kind, Some(Kind::Connection | Kind::Rules));
    let priority = match kind {
        Some(Kind::Dependencies(ids)) => Some(ids),
        _ => None,
    };
    SyncFailure::Retry { priority, surface }
}

/// An error the realtime session raised. A history mismatch surfaces through
/// the pull that detects it instead.
pub fn realtime(kind: Option<Kind>) -> Response {
    match kind {
        Some(Kind::History) => Response::Ignore,
        kind => report(kind),
    }
}

/// Preserve the original platform error when notifying callers. Quota exhaustion
/// is a server result and has no exception attached.
pub enum Stopped<'a, E> {
    Error(Stop, &'a E),
    Quota,
}

pub trait FailureHost<E> {
    fn classify(&self, error: &E) -> Result<Option<Kind>, E>;
    /// Stop all sessions before invoking callbacks. Return false if already stopped.
    fn stop_active(&self) -> Result<bool, E>;
    fn surface(&self, error: &E) -> Result<(), E>;
    fn stopped(&self, reason: Stopped<'_, E>) -> Result<(), E>;
    fn unavailable(&self, error: &E) -> Result<(), E>;
}

/// A terminal error consumes the event even if a previous callback already
/// stopped the run. A subsequent socket close must not schedule a reconnect.
pub(super) fn stop_for<E>(io: &impl FailureHost<E>, error: &E, stop: Stop) -> Result<(), E> {
    if !io.stop_active()? {
        return Ok(());
    }
    if stop.surfaces() {
        io.surface(error)?;
    }
    io.stopped(Stopped::Error(stop, error))?;
    if stop == Stop::Unavailable {
        io.unavailable(error)?;
    }
    Ok(())
}

pub(super) fn respond<E>(io: &impl FailureHost<E>, error: &E, response: Response) -> Result<(), E> {
    match response {
        Response::Stop(stop) => stop_for(io, error, stop),
        Response::Ignore => Ok(()),
        Response::Surface => io.surface(error),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn server_codes_require_the_matching_exception_context() {
        let mut facts = ErrorFacts {
            code: Some("cursor_ahead_of_server".into()),
            ..Default::default()
        };
        assert_eq!(facts.clone().classify(), None);
        facts.realtime = true;
        assert_eq!(facts.clone().classify(), Some(Kind::History));
        facts.code = Some("forbidden".into());
        assert_eq!(facts.clone().classify(), None);
        facts.api_message = Some(REPAIR_MESSAGE.into());
        assert_eq!(facts.clone().classify(), Some(Kind::Paused));
        facts.api_message = None;
        facts.code = Some("sync_paused".into());
        assert_eq!(facts.clone().classify(), Some(Kind::Paused));
        facts.unavailable = true;
        assert_eq!(facts.classify(), Some(Kind::Unavailable));
    }

    #[test]
    fn dependency_ids_only_prioritize_retriable_sync_work() {
        let mut facts = ErrorFacts {
            dependencies: Some(vec!["owner".into(), "next".into()]),
            ..Default::default()
        };
        let SyncFailure::Retry { priority, surface } = sync_failure(facts.clone().classify())
        else {
            panic!("expected retry")
        };
        assert!(surface);
        assert_eq!(priority.unwrap(), ["owner", "next"]);
        facts.code = Some("sync_paused".into());
        assert!(matches!(
            sync_failure(facts.classify()),
            SyncFailure::Stop(Stop::Paused)
        ));
        for kind in [Kind::Connection, Kind::Rules] {
            assert!(matches!(
                sync_failure(Some(kind)),
                SyncFailure::Retry {
                    priority: None,
                    surface: false
                }
            ));
        }
        assert!(matches!(
            sync_failure(None),
            SyncFailure::Retry {
                priority: None,
                surface: true
            }
        ));
    }

    const ALL: [Option<Kind>; 7] = [
        None,
        Some(Kind::History),
        Some(Kind::Unavailable),
        Some(Kind::Paused),
        Some(Kind::Connection),
        Some(Kind::Rules),
        Some(Kind::UpdateRequired),
    ];

    #[test]
    fn history_access_pause_and_required_updates_stop_sync() {
        let stops: Vec<_> = ALL.iter().map(|kind| terminal(kind.as_ref())).collect();
        assert_eq!(
            stops,
            [
                None,
                Some(Stop::HistoryMismatch),
                Some(Stop::Unavailable),
                Some(Stop::Paused),
                None,
                None,
                Some(Stop::UpdateRequired),
            ]
        );
        assert_eq!(Stop::HistoryMismatch.name(), "sync_history_mismatch");
        assert_eq!(Stop::Unavailable.name(), "remote_vault_unavailable");
        assert_eq!(Stop::Paused.name(), "sync_paused");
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
                Surface,
                Stop(super::Stop::UpdateRequired),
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
                Surface,
                Stop(super::Stop::UpdateRequired),
            ]
        );
    }
}
