use crate::Operation;
use serde::{Deserialize, Serialize};

#[derive(Deserialize, Clone, Copy, Debug)]
pub struct Stat {
    pub mtime: f64,
    pub size: f64,
}

#[derive(Clone, Deserialize, Serialize, Debug)]
pub struct Metadata {
    pub path: String,
    pub hash: Option<String>,
}

#[derive(Clone, Deserialize, Serialize, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Row {
    pub entry_id: String,
    pub path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub revision: Option<u64>,
    pub deleted: bool,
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
    pub blob_id: Option<String>,
    pub hash: Option<String>,
    pub encrypted_metadata: String,
}

impl Pending {
    pub fn context(&self) -> Option<Context<'_>> {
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

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Blocked {
    pub status: Status,
    pub blocked_reason: &'static str,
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

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Context<'a> {
    pub entry_id: &'a str,
    pub revision: u64,
    pub op: Operation,
    pub blob_id: Option<&'a str>,
}

impl<'a> Context<'a> {
    /// The metadata of a pending mutation is sealed for the revision after its base.
    pub fn pending(
        entry_id: &'a str,
        op: Operation,
        blob_id: Option<&'a str>,
        base_revision: u64,
    ) -> Option<Self> {
        Some(Self {
            entry_id,
            revision: base_revision.checked_add(1)?,
            op,
            blob_id,
        })
    }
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

/// Choose the content ID before sealing revision metadata. A local edit
/// supersedes the remote base, even when its bytes have since changed back.
fn upsert_blob_id<W: Writer>(
    io: &W,
    previous: Option<&Row>,
    base: Option<&Row>,
    hash: &str,
) -> Result<String, W::Error> {
    let reusable = previous
        .or(base)
        .filter(|row| !row.deleted && row.hash.as_deref() == Some(hash))
        .and_then(|row| row.blob_id.as_ref())
        .filter(|id| !id.is_empty());
    match reusable {
        Some(id) => Ok(id.clone()),
        None => io.uuid(),
    }
}

/// The physical spelling can differ from the authenticated remote path.
pub async fn prepare<W: Writer>(
    io: &W,
    id: &str,
    path: &str,
    base: Option<&Row>,
    edit: Edit<'_>,
    require_base_blob: Option<bool>,
) -> Result<Prepared, W::Error> {
    let (op, local_path, hash, blob_id, stat) = match edit {
        Edit::Delete => (Operation::Delete, None, None, None, None),
        Edit::Upsert {
            local_path,
            hash,
            previous,
            stat,
        } => (
            Operation::Upsert,
            Some(local_path.to_owned()),
            Some(hash),
            Some(upsert_blob_id(io, previous, base, hash)?),
            stat,
        ),
    };
    let revision = base.and_then(|r| r.revision).unwrap_or(0);
    let mutation_id = io.uuid()?;
    let context = Context::pending(id, op, blob_id.as_deref(), revision)
        .ok_or_else(|| W::invalid("Invalid base revision"))?;
    let encrypted_metadata = io.encrypt(path, hash, context).await?;
    let now = io.now();
    let hash = hash.map(str::to_owned);
    let local = Row {
        entry_id: id.into(),
        path: local_path,
        revision: None,
        deleted: op == Operation::Delete,
        blob_id: blob_id.clone(),
        hash: hash.clone(),
        updated_at: now,
        local_mtime: stat.map(|s| s.mtime),
        local_size: stat.map(|s| s.size),
    };
    let pending = Pending {
        entry_id: id.into(),
        op,
        base_revision: revision,
        blob_id,
        hash,
        encrypted_metadata,
    };
    let dirty = Dirty {
        pending,
        mutation_id,
        created_at: now,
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
