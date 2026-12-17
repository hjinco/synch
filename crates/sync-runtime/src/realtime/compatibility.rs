//! Select a protocol once for the lifetime of an authenticated socket.
//! Shared and isolated sessions both pass through this policy.
use super::{Capabilities, Fault, MIN_SUPPORTED_API_VERSION, version};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SyncProtocol {
    V2,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct NegotiatedSession {
    pub capabilities: Capabilities,
    pub protocol: SyncProtocol,
}

impl NegotiatedSession {
    pub(super) fn select(capabilities: Capabilities) -> Result<Self, Fault> {
        if let Some(minimum) = MIN_SUPPORTED_API_VERSION {
            version::check(capabilities.api_version, minimum)?;
        }
        // This release still speaks v2 to all deployments. An unconfirmed
        // release is not evidence of eligibility for a future grace period.
        Ok(Self {
            capabilities,
            protocol: SyncProtocol::V2,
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

impl SyncProtocol {
    /// Preserve today's HTTP-only reads while v2 is the sole protocol.
    /// Rollout must negotiate these reads before dispatch as well.
    pub(crate) fn standalone_read() -> Self {
        Self::V2
    }
}
