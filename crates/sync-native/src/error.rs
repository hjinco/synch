use std::fmt;
use sync_protocol::realtime::Fault;
use sync_runtime::driver::errors::{ErrorFacts, Kind};
use sync_runtime::transfer::v3::TransferChange;
use sync_vault_store::Invalid;

pub(crate) const SERVER_GUIDE: &str =
    "https://github.com/hjinco/synch/blob/main/docs/server-upgrade.md";

#[derive(Clone, Debug, PartialEq)]
pub enum Error {
    Local(String),
    TransferChanged(TransferChange),
    Connection(String),
    SelfHostedUpdateRequired,
    Remote {
        code: String,
        message: String,
        status: Option<u16>,
        realtime: bool,
    },
    Dependencies(Vec<String>),
    History,
    Unavailable(String),
    FilesChanged(Vec<String>),
    StaleLocal,
    StorageFull,
    StagingFull,
}
pub type Result<T> = std::result::Result<T, Error>;
impl Error {
    pub fn kind(&self) -> Option<Kind> {
        match self {
            Self::TransferChanged(_) => Some(Kind::TransferChanged),
            Self::Connection(_) => Some(Kind::Connection),
            Self::SelfHostedUpdateRequired => Some(Kind::UpdateRequired),
            Self::Unavailable(_) => Some(Kind::Unavailable),
            Self::History => Some(Kind::History),
            Self::Dependencies(ids) => Some(Kind::Dependencies(ids.clone())),
            Self::Remote {
                code,
                message,
                realtime,
                ..
            } => ErrorFacts {
                code: Some(code.clone()),
                api_message: Some(message.clone()),
                realtime: *realtime,
                unavailable: matches!(code.as_str(), "vault_not_found" | "vault_access_revoked"),
                ..Default::default()
            }
            .classify(),
            _ => None,
        }
    }
    pub fn closed() -> Self {
        Self::Connection("Sync connection closed".into())
    }
    pub fn congested(&self) -> bool {
        matches!(self,Self::Remote{status,..} if sync_resources::transfer::congested(*status,None,None))
    }
}
impl fmt::Display for Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Connection(s) | Self::Local(s) | Self::Unavailable(s) => f.write_str(s),
            Self::SelfHostedUpdateRequired => write!(
                f,
                "server_update_required: Update the Synch server to the latest version to resume sync. Local edits are preserved. {SERVER_GUIDE}"
            ),
            Self::Remote { code, .. } if code == "server_update_required" => {
                f.write_str("Sync is unavailable. Try again later. Local edits are preserved.")
            }
            Self::Remote { message, code, .. } => write!(f, "{code}: {message}"),
            Self::TransferChanged(change) => f.write_str(change.message()),
            Self::Dependencies(_) => f.write_str("Waiting for pending path owners"),
            Self::History => f.write_str("Local sync history is ahead of the remote vault"),
            Self::FilesChanged(_) => f.write_str("File changed during sync"),
            Self::StorageFull | Self::StagingFull => f.write_str("Insufficient disk space"),
            Self::StaleLocal => f.write_str("Vault changed during a local read"),
        }
    }
}
impl std::error::Error for Error {}
impl From<Fault> for Error {
    fn from(e: Fault) -> Self {
        match e {
            Fault::Invalid(s) => Self::Local(s),
            Fault::Server { code, message } => Self::Remote {
                code,
                message,
                status: None,
                realtime: true,
            },
        }
    }
}
impl From<&'static str> for Error {
    fn from(message: &'static str) -> Self {
        Self::Local(message.into())
    }
}
impl From<Invalid> for Error {
    fn from(e: Invalid) -> Self {
        Self::Local(e.0)
    }
}
impl From<std::io::Error> for Error {
    fn from(e: std::io::Error) -> Self {
        if matches!(
            e.kind(),
            std::io::ErrorKind::StorageFull | std::io::ErrorKind::QuotaExceeded
        ) {
            return Self::StorageFull;
        }
        Self::Local(e.to_string())
    }
}
impl From<rusqlite::Error> for Error {
    fn from(e: rusqlite::Error) -> Self {
        if e.sqlite_error_code() == Some(rusqlite::ErrorCode::DiskFull) {
            return Self::StorageFull;
        }
        Self::Local(e.to_string())
    }
}
impl From<serde_json::Error> for Error {
    fn from(e: serde_json::Error) -> Self {
        Self::Local(e.to_string())
    }
}
impl From<sync_content::crypto::Error<crate::CryptoError>> for Error {
    fn from(e: sync_content::crypto::Error<crate::CryptoError>) -> Self {
        match e {
            sync_content::crypto::Error::Host(e) => Self::Local(e.to_string()),
            sync_content::crypto::Error::Format(s) => Self::Local(s),
            sync_content::crypto::Error::UploadSourceChanged => {
                Self::TransferChanged(TransferChange::UploadSource)
            }
        }
    }
}
