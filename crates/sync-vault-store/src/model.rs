//! Shared file state and the typed updates produced by local edits.
use crate::RevisionInfo;
use serde::{Deserialize, Serialize};
use sync_content::{Context, Operation};

#[derive(Deserialize, Clone, Copy, Debug)]
pub struct Stat {
    pub mtime: f64,
    pub size: f64,
}

#[derive(Clone, Deserialize, Serialize, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Row {
    pub entry_id: String,
    pub path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub revision: Option<u64>,
    pub deleted: bool,
    #[serde(
        default,
        deserialize_with = "RevisionInfo::present",
        skip_serializing_if = "Option::is_none"
    )]
    pub v3: Option<Box<RevisionInfo>>,
    pub blob_id: Option<String>,
    pub hash: Option<String>,
    pub updated_at: f64,
    pub local_mtime: Option<f64>,
    pub local_size: Option<f64>,
}

impl Row {
    pub fn live_path(&self) -> Option<&str> {
        self.path
            .as_deref()
            .filter(|path| !self.deleted && !path.is_empty())
    }

    pub fn matches_stat(&self, stat: Stat) -> bool {
        self.local_mtime == Some(stat.mtime) && self.local_size == Some(stat.size)
    }

    pub fn live_hash(&self, path: &str) -> Option<&str> {
        if self.deleted || self.path.as_deref() != Some(path) {
            return None;
        }
        self.hash.as_deref()
    }

    pub fn cached_hash(&self, path: &str, stat: Stat) -> Option<&str> {
        self.live_hash(path)
            .filter(|hash| !hash.is_empty() && self.matches_stat(stat))
    }
}

#[derive(Clone, Deserialize, Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Pending {
    pub entry_id: String,
    pub op: Operation,
    pub base_revision: u64,
    #[serde(
        default,
        deserialize_with = "RevisionInfo::present",
        skip_serializing_if = "Option::is_none"
    )]
    pub v3: Option<Box<RevisionInfo>>,
    pub blob_id: Option<String>,
    pub hash: Option<String>,
    pub encrypted_metadata: String,
}

impl Pending {
    pub fn context(&self) -> Option<Context<'_>> {
        if self.v3.is_some() {
            return None;
        }
        Context::pending(
            &self.entry_id,
            self.op,
            self.blob_id.as_deref(),
            self.base_revision,
        )
    }
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Dirty {
    #[serde(flatten)]
    pub pending: Pending,
    pub mutation_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub base_v3: Option<Box<RevisionInfo>>,
    pub base_blob_id: Option<String>,
    pub base_hash: Option<String>,
    pub created_at: f64,
    #[serde(flatten, skip_serializing_if = "Option::is_none")]
    pub blocked: Option<Blocked>,
}

#[derive(Clone, Copy, Deserialize, Serialize, Debug, PartialEq)]
#[serde(rename_all = "lowercase")]
pub enum Status {
    Pending,
    Blocked,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum BlockedReason {
    FileTooLarge,
    IncompatiblePath,
}

impl BlockedReason {
    /// Lookup order also determines the order of local warnings.
    pub const ALL: [Self; 2] = [Self::FileTooLarge, Self::IncompatiblePath];

    /// Older blocked mutations predate path checks and carry no reason.
    pub(crate) const LEGACY: Self = Self::FileTooLarge;

    pub const fn as_str(self) -> &'static str {
        match self {
            Self::FileTooLarge => "file_too_large",
            Self::IncompatiblePath => "incompatible_path",
        }
    }

    pub fn from_stored(value: Option<&str>) -> Result<Self, String> {
        let Some(value) = value else {
            return Ok(Self::LEGACY);
        };
        Self::ALL
            .into_iter()
            .find(|r| r.as_str() == value)
            .ok_or_else(|| format!("Unknown block reason: {value}"))
    }
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Blocked {
    pub status: Status,
    pub blocked_reason: BlockedReason,
    pub blocked_encrypted_size_bytes: u64,
    pub blocked_max_file_size_bytes: u64,
}

#[derive(Serialize, Default, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Update {
    pub entry_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub local: Option<Row>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub dirty: Option<Dirty>,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub clear_dirty: bool,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub delete_entry: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub require_base_blob: Option<bool>,
}
