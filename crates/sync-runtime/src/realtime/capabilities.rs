use super::{ApiVersion, Fault, MIN_SUPPORTED_API_VERSION, version};
use serde_json::Value;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Deployment {
    Managed,
    SelfHosted,
    Unknown,
}

impl Deployment {
    /// Hosts supply the parsed hostname of the URL used to open this socket.
    pub fn from_hostname(hostname: Option<&str>) -> Self {
        let Some(host) = hostname.filter(|name| !name.is_empty()) else {
            return Self::Unknown;
        };
        const MANAGED: &str = "api.synch.run";
        let host = host.to_ascii_lowercase();
        if host
            .strip_suffix(MANAGED)
            .is_some_and(|prefix| prefix.is_empty() || prefix.ends_with('.'))
        {
            Self::Managed
        } else {
            Self::SelfHosted
        }
    }
}

/// Fixed at hello. Quota and file limits remain live through policy_updated.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Capabilities {
    pub deployment: Deployment,
    /// Unconfirmed releases are tolerated by today's client. They cannot
    /// establish eligibility for the future self-hosted v2 grace period.
    pub api_version: Option<ApiVersion>,
    pub presence: bool,
}

impl Capabilities {
    pub(super) fn negotiate(deployment: Deployment, hello: &Value) -> Result<Self, Fault> {
        let api_version = hello["apiVersion"].as_str().and_then(ApiVersion::parse);
        if let Some(minimum) = MIN_SUPPORTED_API_VERSION {
            version::check(api_version, minimum)?;
        }
        Ok(Self {
            deployment,
            api_version,
            presence: hello["presenceSupported"] == true,
        })
    }
}

#[test]
fn deployment_uses_the_same_domain_boundary_as_plugin_settings() {
    for host in [
        "api.synch.run",
        "Preview.API.SYNCH.RUN",
        "a.b.api.synch.run",
    ] {
        assert_eq!(Deployment::from_hostname(Some(host)), Deployment::Managed);
    }
    for host in [
        "localhost",
        "[::1]",
        "synch.run",
        "notapi.synch.run",
        "api.synch.run.example",
    ] {
        assert_eq!(
            Deployment::from_hostname(Some(host)),
            Deployment::SelfHosted
        );
    }
    for host in [None, Some("")] {
        assert_eq!(Deployment::from_hostname(host), Deployment::Unknown);
    }
}
