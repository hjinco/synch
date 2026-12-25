//! Only the source of a failure may mark it as an expected race or fault.
//! In particular, host diagnostics and server replies can have identical text.
use std::fmt;
use sync_runtime::{application::blocks::TransferChange, local::events::Unresolved};

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Error {
    Invalidated(TransferChange),
    Unresolved(Unresolved),
    IgnoredEdit(sync_runtime::local::events::Decision),
    MissingFile(String),
    StaleFile,
    StaleListing,
    SnapshotChanged,
    DeferredSnapshot,
    Allocation,
    Injected(crate::Fault),
    Http(String),
    Rejected(String),
    Worker(String),
    Other(String),
}

impl Error {
    // A rejected commit must never be mistaken for a retired download.
    #[cfg(feature = "correctness")]
    pub fn retired_reference(&self) -> bool {
        matches!(self, Self::Http(code) if code == "invalid_reference")
    }

    pub(crate) fn code(&self) -> Option<&str> {
        match self {
            Self::Http(code) | Self::Rejected(code) => Some(code),
            Self::Injected(crate::Fault::Throttle) => Some("rate_limited"),
            _ => None,
        }
    }
}

impl fmt::Display for Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(match self {
            Self::Invalidated(change) => change.message(),
            Self::Unresolved(edit) => edit.message(),
            Self::IgnoredEdit(reason) => return write!(f, "Local edit was ignored ({reason:?})"),
            Self::MissingFile(_) => "Missing file",
            Self::StaleFile => "Stale file",
            Self::StaleListing => "Stale listing",
            Self::SnapshotChanged => "File changed during read",
            Self::Allocation => "Simulated host buffer allocation failed",
            Self::DeferredSnapshot => "File no longer fits snapshot",
            Self::Injected(fault) => return write!(f, "simulated I/O failure: {fault:?}"),
            Self::Http(code) => return write!(f, "HTTP error: {code}"),
            Self::Rejected(code) => return write!(f, "commit rejected: {code}"),
            Self::Worker(message) => return write!(f, "Bun IPC: {message}"),
            Self::Other(message) => message,
        })
    }
}

impl std::error::Error for Error {}

impl From<String> for Error {
    fn from(message: String) -> Self {
        Self::Other(message)
    }
}

impl From<&str> for Error {
    fn from(message: &str) -> Self {
        Self::Other(message.into())
    }
}

impl From<sync_vault_store::Invalid> for Error {
    fn from(invalid: sync_vault_store::Invalid) -> Self {
        Self::Other(invalid.0)
    }
}

#[cfg(all(test, feature = "correctness"))]
mod tests {
    use super::*;
    use crate::Device;
    use sync_runtime::application::blocks::Host;

    #[test]
    fn only_a_remote_response_carries_a_server_code() {
        for code in [
            "upload_not_found",
            "upload_closed",
            "stale_revision",
            "sync_paused",
        ] {
            let local = Error::from(code);
            assert_eq!(Device::server_code(&local), None);
            assert!(!Device::transfer_missing(&local));
            assert!(!Device::transfer_closed(&local));
            assert_eq!(
                Device::server_code(&Error::Http(code.into())).as_deref(),
                Some(code)
            );
        }
        let code = "invalid_reference";
        assert!(Error::Http(code.into()).retired_reference());
        assert!(!Error::Rejected(code.into()).retired_reference());
        assert!(!Error::from(code).retired_reference());
    }
}
