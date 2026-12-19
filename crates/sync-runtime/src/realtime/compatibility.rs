//! Select a protocol once for the lifetime of an authenticated socket.
//! Shared and isolated sessions both pass through this policy.
use super::{ApiVersion, Capabilities, Deployment, Fault, MIN_SUPPORTED_API_VERSION, version};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SyncProtocol {
    V2,
    V3,
}

impl SyncProtocol {
    /// Offline work can use v3 for a fresh identity only if the release
    /// cannot negotiate v2 with a supported deployment.
    pub fn for_local_edits(active: Option<Self>) -> Option<Self> {
        active.or(match rollout() {
            None => Some(Self::V2),
            Some(policy) if policy.self_hosted_v2_minimum.is_none() => Some(Self::V3),
            Some(_) => None,
        })
    }
}

/// Both bounds are inclusive. The host supplies the v2 minimum only during
/// the grace period and only for deployments without a recorded cutover.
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
    ) -> Result<Self, Fault> {
        let actual = capabilities.api_version;
        if let Some(minimum) = MIN_SUPPORTED_API_VERSION {
            version::check(actual, minimum)?;
        }
        let protocol = match rollout {
            None => SyncProtocol::V2,
            Some(policy) => {
                let threshold = ApiVersion::parse(policy.first_v3)
                    .ok_or_else(|| Fault::invalid("Invalid v3 API release"))?;
                if actual.is_some_and(|v| v >= threshold) {
                    SyncProtocol::V3
                } else if capabilities.deployment == Deployment::SelfHosted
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
