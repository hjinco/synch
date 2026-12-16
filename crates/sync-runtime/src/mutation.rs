use crate::Operation;
use serde::{Deserialize, Serialize};
pub use sync_content::{Context, Metadata};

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
    type Error;
    fn invalid(message: &str) -> Self::Error;
    fn uuid(&self) -> Result<String, Self::Error>;
    fn now(&self) -> f64;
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

mod content;
pub(crate) use content::ContentPlan;

/// The physical spelling can differ from the authenticated remote path.
pub async fn prepare<W: Writer>(
    io: &W,
    id: &str,
    path: &str,
    base: Option<&Row>,
    edit: Edit<'_>,
    require_base_blob: Option<bool>,
) -> Result<Prepared, W::Error> {
    if base.is_some_and(|r| r.v3.is_some())
        || matches!(&edit, Edit::Upsert { previous: Some(row), .. } if row.v3.is_some())
    {
        return Err(W::invalid(
            "Cannot prepare a legacy edit over a v3 revision",
        ));
    }
    let content = edit.resolve_content(base, || io.uuid())?;
    let mutation_id = io.uuid()?;
    let revision = base.and_then(|row| row.revision).unwrap_or(0);
    let pending = content.seal(io, id, path, revision).await?;
    let now = io.now();
    let (local_path, stat) = match edit {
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

#[cfg(test)]
mod tests;
