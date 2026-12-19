//! The session decides which progress state to publish. Hosts render it.
use super::Retry;
use serde::Serialize;

/// An install can wait for a host capability or local capacity without
/// aborting independent transfers or starting a network retry timer.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum InstallDeferral {
    UnsupportedWrite,
    DiskFull,
    BufferUnavailable,
}

#[derive(Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum Notice<'a> {
    ConnectionStateChanged { state: &'a str },
    WorkScheduled { mode: Mode },
    RetryScheduled(Retry),
    StorageQuotaExceeded,
    InstallationDeferred { reason: InstallDeferral },
}

#[derive(Serialize, Clone, Copy)]
#[serde(rename_all = "lowercase")]
pub enum Mode {
    Immediate,
    Deferred,
}

impl Notice<'_> {
    pub fn status(&self, offline: impl FnOnce() -> bool) -> Option<&'static str> {
        let online = match self {
            Self::ConnectionStateChanged {
                state: "connecting",
            }
            | Self::WorkScheduled {
                mode: Mode::Immediate,
            } => "syncing",
            Self::ConnectionStateChanged {
                state: "reconnecting",
            } => "reconnecting",
            Self::WorkScheduled {
                mode: Mode::Deferred,
            } => return Some("pending"),
            _ => return None,
        };
        Some(if offline() { "offline" } else { online })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn status_only_checks_connectivity_for_network_work() {
        let deferred = Notice::WorkScheduled {
            mode: Mode::Deferred,
        };
        assert_eq!(deferred.status(|| panic!()), Some("pending"));
        let live = Notice::ConnectionStateChanged { state: "live" };
        assert_eq!(live.status(|| panic!()), None);
        let reconnect = Notice::ConnectionStateChanged {
            state: "reconnecting",
        };
        assert_eq!(reconnect.status(|| true), Some("offline"));
        assert_eq!(reconnect.status(|| false), Some("reconnecting"));
        let immediate = Notice::WorkScheduled {
            mode: Mode::Immediate,
        };
        assert_eq!(immediate.status(|| false), Some("syncing"));
    }
}
