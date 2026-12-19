use crate::Operation;
use serde::{Deserialize, Serialize};
pub use sync_content::{Context, Metadata};

pub(crate) fn parse_digest(hash: &str) -> Result<[u8; 32], &'static str> {
    const INVALID: &str = "Invalid SHA-256 digest";
    if hash.len() != 64 || !hash.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(INVALID);
    }
    let mut sha256 = [0; 32];
    for (i, b) in sha256.iter_mut().enumerate() {
        *b = u8::from_str_radix(&hash[2 * i..2 * i + 2], 16).map_err(|_| INVALID)?;
    }
    Ok(sha256)
}

mod identity;
pub use identity::RevisionInfo;
pub(crate) use identity::{ContentFields, RevisionSnapshot};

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

    pub(crate) fn from_stored(value: Option<&str>) -> Result<Self, String> {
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

#[allow(async_fn_in_trait)]
pub trait Writer {
    /// A new identity has no installed base to indicate its protocol.
    /// Before negotiation keep it portable if v2 is still supported.
    fn local_protocol(&self) -> Option<crate::realtime::SyncProtocol> {
        Some(crate::realtime::SyncProtocol::V2)
    }
    type Error;
    fn invalid(message: &str) -> Self::Error;
    fn uuid(&self) -> Result<String, Self::Error>;
    fn now(&self) -> f64;
    async fn seal_draft(
        &self,
        _revision: sync_content::v3::Revision,
        _metadata: &sync_content::v3::Metadata,
    ) -> Result<String, Self::Error> {
        Err(Self::invalid("V3 local drafts unavailable"))
    }
    async fn encrypt(
        &self,
        path: &str,
        hash: Option<&str>,
        context: Context<'_>,
    ) -> Result<String, Self::Error>;
}

pub enum Edit<'a> {
    Delete,
    Upsert {
        local_path: &'a str,
        hash: &'a str,
        previous: Option<&'a Row>,
        stat: Option<Stat>,
    },
}

pub struct Prepared {
    pub local: Row,
    pub dirty: Dirty,
    require_base_blob: Option<bool>,
}

impl From<Prepared> for Update {
    fn from(edit: Prepared) -> Self {
        Self {
            entry_id: edit.local.entry_id.clone(),
            local: Some(edit.local),
            dirty: Some(edit.dirty),
            require_base_blob: edit.require_base_blob,
            ..Default::default()
        }
    }
}

mod draft;
mod v2;
pub(crate) use v2::ContentPlan;

/// The edit observed under the entry lock. Its physical spelling may differ
/// from the path authenticated for the remote revision. No network session
/// or server-side publication is needed to record an offline edit.
pub struct EditIntent<'a> {
    pub entry_id: &'a str,
    pub remote_path: &'a str,
    pub base: Option<&'a Row>,
    pub edit: Edit<'a>,
}

impl EditIntent<'_> {
    pub async fn prepare<W: Writer>(
        self,
        io: &W,
        require_base_blob: Option<bool>,
    ) -> Result<Prepared, W::Error> {
        let base = self.base;
        let revision = base.and_then(|r| r.revision).unwrap_or(0);
        // An unsent create has a v3 local row but no remote base.
        let previous = match &self.edit {
            Edit::Upsert { previous, .. } => *previous,
            Edit::Delete => None,
        };
        let origin = base.or(previous);
        let (mutation_id, pending) = if origin.is_some_and(|r| r.v3.is_some())
            || origin.is_none() && io.local_protocol() == Some(crate::realtime::SyncProtocol::V3)
        {
            let pending = self.draft(io, origin, revision).await?;
            (io.uuid()?, pending)
        } else {
            let content = v2::plan(io, &self)?;
            (
                io.uuid()?,
                content
                    .seal(io, self.entry_id, self.remote_path, revision)
                    .await?,
            )
        };
        let now = io.now();
        let (local_path, stat) = match self.edit {
            Edit::Delete => (None, None),
            Edit::Upsert {
                local_path, stat, ..
            } => (Some(local_path.to_owned()), stat),
        };
        let local = Row {
            entry_id: pending.entry_id.clone(),
            path: local_path,
            revision: None,
            deleted: pending.op == Operation::Delete,
            v3: pending.v3.clone(),
            blob_id: pending.blob_id.clone(),
            hash: pending.hash.clone(),
            updated_at: now,
            local_mtime: stat.map(|s| s.mtime),
            local_size: stat.map(|s| s.size),
        };
        let dirty = Dirty {
            pending,
            mutation_id,
            created_at: now,
            base_v3: base.and_then(|r| r.v3.clone()),
            base_blob_id: base.and_then(|r| r.blob_id.clone()),
            base_hash: base.and_then(|r| r.hash.clone()),
            blocked: None,
        };
        Ok(Prepared {
            local,
            dirty,
            require_base_blob,
        })
    }
}

#[cfg(test)]
mod tests;
