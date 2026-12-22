//! Select a protocol once for the lifetime of an authenticated socket.
//! Shared and isolated sessions both pass through this policy.
use super::{ApiVersion, Capabilities, Deployment, Fault, MIN_SUPPORTED_API_VERSION, version};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SyncProtocol {
    V2,
    V3,
}

/// Selecting v2 for offline admission does not resolve outstanding requests.
/// Only a live v2 session can resume normal legacy reconciliation.
#[derive(Clone, Copy, Debug)]
pub struct LocalEdits {
    pub protocol: Option<SyncProtocol>,
    protect_legacy: bool,
}

impl LocalEdits {
    pub fn new(active: Option<SyncProtocol>) -> Self {
        let protocol = SyncProtocol::for_local_edits(active);
        Self {
            protocol,
            protect_legacy: protocol != Some(SyncProtocol::V2),
        }
    }

    /// Registry and file reads may outlive the socket that started the operation.
    pub fn protect_legacy(self, live: Option<SyncProtocol>) -> bool {
        self.protect_legacy || SyncProtocol::in_grace() && live != Some(SyncProtocol::V2)
    }
}

impl SyncProtocol {
    pub fn in_grace() -> bool {
        server_upgrade_deadline().is_some()
    }

    /// Only a grace-period build needs the deployment registry to choose
    /// between protocols. Capture one decision per scan or watcher event.
    pub async fn resolve_local<E>(
        active: Option<Self>,
        load: impl AsyncFnOnce() -> Result<(Deployment, DeploymentState), E>,
    ) -> Result<LocalEdits, E> {
        if active == Some(Self::V3) || !Self::in_grace() {
            return Ok(LocalEdits::new(active));
        }
        let (deployment, stored) = load().await?;
        let protocol = stored.for_local_edits(deployment, active);
        Ok(LocalEdits {
            protocol,
            protect_legacy: active != Some(Self::V2) || protocol != Some(Self::V2),
        })
    }

    pub fn for_local_edits(active: Option<Self>) -> Option<Self> {
        DeploymentState::Unknown.for_local_edits(Deployment::Unknown, active)
    }
}

/// Last confirmed protocol for one deployment, independent of socket lifetime.
/// Only a missing record defaults to Unknown. Invalid records must fail closed.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum DeploymentState {
    #[default]
    Unknown,
    V2,
    V3,
}

impl DeploymentState {
    /// Merge with the stored value in the same transaction as the write.
    /// A delayed result from another socket must never undo a cutover.
    pub fn merge(self, other: Self) -> Self {
        match (self, other) {
            (Self::V3, _) | (_, Self::V3) => Self::V3,
            (Self::V2, _) | (_, Self::V2) => Self::V2,
            _ => Self::Unknown,
        }
    }

    pub(super) fn observe(self, protocol: SyncProtocol) -> Self {
        self.merge(match protocol {
            SyncProtocol::V2 => Self::V2,
            SyncProtocol::V3 => Self::V3,
        })
    }

    /// None keeps a new offline edit compatible with either protocol until
    /// the deployment has been identified.
    pub fn for_local_edits(
        self,
        deployment: Deployment,
        active: Option<SyncProtocol>,
    ) -> Option<SyncProtocol> {
        let state = active.map_or(self, |protocol| self.observe(protocol));
        if state == Self::V3 || deployment == Deployment::Managed || !SyncProtocol::in_grace() {
            return Some(SyncProtocol::V3);
        }
        (state == Self::V2).then_some(SyncProtocol::V2)
    }
}

// Only isolated E2E tests simulate a future release without legacy support.
#[cfg(synch_adaptive_e2e)]
thread_local! {
    static GRACE: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
}

#[cfg(synch_adaptive_e2e)]
pub fn test_grace(enabled: bool) {
    GRACE.set(enabled);
}

/// The deadline is informational. Installed builds never switch behavior based on the device clock.
pub fn server_upgrade_deadline() -> Option<&'static str> {
    #[cfg(synch_adaptive_e2e)]
    if !GRACE.get() {
        return None;
    }
    Some("2027-01-15")
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct NegotiatedSession {
    pub capabilities: Capabilities,
    pub protocol: SyncProtocol,
}

impl NegotiatedSession {
    pub(super) fn select(
        deployment: Deployment,
        hello: &serde_json::Value,
        state: DeploymentState,
    ) -> Result<Self, Fault> {
        let capabilities = Capabilities::from_hello(deployment, hello);
        let actual = capabilities.api_version;
        if let Some(minimum) = MIN_SUPPORTED_API_VERSION {
            version::check(actual, minimum)?;
        }
        let protocol = if actual.is_some_and(|v| v >= ApiVersion::FIRST_V3) {
            SyncProtocol::V3
        } else if deployment == Deployment::SelfHosted
            && state != DeploymentState::V3
            && SyncProtocol::in_grace()
            // Earlier self-hosted releases omitted the field. Reject malformed values.
            && (actual.is_some() || hello.get("apiVersion").is_none())
        {
            SyncProtocol::V2
        } else {
            return Err(version::update_required());
        };
        Ok(Self {
            capabilities,
            protocol,
        })
    }
}

/// Reads of an already listed version or vault configuration can start
/// without a WebSocket. A version obtained in this operation carries the
/// protocol of the session that listed it, even after that session closes.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ReadSource {
    Standalone,
    Session(SyncProtocol),
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn deadline_is_fixed_for_this_release() {
        assert_eq!(server_upgrade_deadline(), Some("2027-01-15"));
    }

    #[test]
    fn stored_state_is_monotonic_and_rejects_unknown_encodings() {
        use DeploymentState::*;
        for (state, encoded) in [(Unknown, "unknown"), (V2, "v2"), (V3, "v3")] {
            assert_eq!(serde_json::to_value(state).unwrap(), encoded);
            assert_eq!(state.merge(Unknown), state);
            assert_eq!(Unknown.merge(state), state);
            assert_eq!(state.merge(state), state);
            assert_eq!(state.merge(V3), V3);
            assert_eq!(V3.merge(state), V3);
        }
        for invalid in ["null", "3", r#""v4""#] {
            assert!(serde_json::from_str::<DeploymentState>(invalid).is_err());
        }
    }

    #[test]
    fn offline_edits_follow_cutover_even_with_a_stale_v2_socket() {
        use Deployment::{Managed, SelfHosted};
        use DeploymentState::{Unknown, V2, V3};
        let v2 = Some(SyncProtocol::V2);
        let v3 = Some(SyncProtocol::V3);
        assert_eq!(Unknown.for_local_edits(SelfHosted, None), None);
        assert_eq!(V2.for_local_edits(SelfHosted, None), v2);
        assert_eq!(V3.for_local_edits(SelfHosted, None), v3);
        assert_eq!(V3.for_local_edits(SelfHosted, v2), v3);
        assert_eq!(V2.for_local_edits(SelfHosted, v3), v3);
        for state in [Unknown, V2, V3] {
            assert_eq!(state.for_local_edits(Managed, None), v3);
        }
    }
}
