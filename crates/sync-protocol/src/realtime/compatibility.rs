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
        rollout().is_some_and(|policy| policy.self_hosted_v2_minimum.is_some())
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
        state.offline_protocol(deployment, rollout())
    }

    fn offline_protocol(
        self,
        deployment: Deployment,
        release: Option<Rollout>,
    ) -> Option<SyncProtocol> {
        if self == Self::V3 {
            return Some(SyncProtocol::V3);
        }
        let Some(policy) = release else {
            return Some(SyncProtocol::V2);
        };
        if deployment == Deployment::Managed || policy.self_hosted_v2_minimum.is_none() {
            return Some(SyncProtocol::V3);
        }
        (self == Self::V2).then_some(SyncProtocol::V2)
    }
}

/// Both bounds are inclusive. The v2 minimum applies only to self-hosted
/// deployments without a recorded cutover during the grace period.
#[derive(Clone, Copy, Debug)]
pub struct Rollout {
    pub first_v3: &'static str,
    pub self_hosted_v2_minimum: Option<&'static str>,
}

// Wait for the published release and durable per-deployment cutover tracking.
#[cfg(not(synch_fixed_e2e))]
pub const RELEASE_ROLLOUT: Option<Rollout> = None;

// Exercise the self-hosted transition on the isolated local server only.
#[cfg(synch_fixed_e2e)]
pub const RELEASE_ROLLOUT: Option<Rollout> = Some(Rollout {
    first_v3: "2026.12.15",
    self_hosted_v2_minimum: None,
});

// Only the isolated upgrade fixture runs a client in the grace period.
// Keep ordinary fixed tests on the post-cutover offline draft policy.
#[cfg(synch_fixed_e2e)]
thread_local! {
    static GRACE: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
}

#[cfg(synch_fixed_e2e)]
pub fn fixed_grace(enabled: bool) {
    GRACE.set(enabled);
}

pub(super) fn rollout() -> Option<Rollout> {
    #[cfg(synch_fixed_e2e)]
    if GRACE.get() {
        return RELEASE_ROLLOUT.map(|policy| Rollout {
            self_hosted_v2_minimum: Some("2026.12.14"),
            ..policy
        });
    }
    RELEASE_ROLLOUT
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct NegotiatedSession {
    pub capabilities: Capabilities,
    pub protocol: SyncProtocol,
}

impl NegotiatedSession {
    pub(super) fn select(
        capabilities: Capabilities,
        rollout: Option<Rollout>,
        state: DeploymentState,
    ) -> Result<Self, Fault> {
        let actual = capabilities.api_version;
        if let Some(minimum) = MIN_SUPPORTED_API_VERSION {
            version::check(actual, minimum)?;
        }
        let protocol = match rollout {
            None if state == DeploymentState::V3 => {
                return Err(Fault::invalid(
                    "Recorded v3 deployment requires a v3 release",
                ));
            }
            None => SyncProtocol::V2,
            Some(policy) => {
                let threshold = ApiVersion::parse(policy.first_v3)
                    .ok_or_else(|| Fault::invalid("Invalid v3 API release"))?;
                if actual.is_some_and(|v| v >= threshold) {
                    SyncProtocol::V3
                } else if state != DeploymentState::V3
                    && capabilities.deployment == Deployment::SelfHosted
                    && let Some(floor) = policy.self_hosted_v2_minimum
                    && version::check(actual, floor).is_ok()
                {
                    SyncProtocol::V2
                } else {
                    return Err(version::update_required(policy.first_v3));
                }
            }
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
        let grace = Rollout {
            first_v3: "2027.01.01",
            self_hosted_v2_minimum: Some("2026.12.15"),
        };
        let required = Rollout {
            self_hosted_v2_minimum: None,
            ..grace
        };
        let v2 = Some(SyncProtocol::V2);
        let v3 = Some(SyncProtocol::V3);
        assert_eq!(Unknown.offline_protocol(SelfHosted, None), v2);
        assert_eq!(Unknown.offline_protocol(SelfHosted, Some(grace)), None);
        assert_eq!(V2.offline_protocol(SelfHosted, Some(grace)), v2);
        assert_eq!(V3.offline_protocol(SelfHosted, Some(grace)), v3);
        assert_eq!(V3.for_local_edits(SelfHosted, v2), v3);
        assert_eq!(V2.for_local_edits(SelfHosted, v3), v3);
        for state in [Unknown, V2, V3] {
            assert_eq!(state.offline_protocol(Managed, Some(grace)), v3);
            assert_eq!(state.offline_protocol(SelfHosted, Some(required)), v3);
        }
    }
}
