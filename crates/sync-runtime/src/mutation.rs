use crate::Operation;
use serde::{Deserialize, Serialize};
use sync_content::{ContentIdentity, ContentRef};
pub use sync_content::{Context, Metadata};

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

impl Row {
    pub(crate) fn identity(&self) -> Option<ContentIdentity<'_>> {
        if self.deleted {
            return None;
        }
        ContentIdentity::whole_v2(self.blob_id.as_deref(), self.hash.as_deref()).ok()
    }
}

/// A local edit supersedes the remote base, even if the bytes changed back.
/// Keeping its ID does not imply the server already has the content.
fn reusable_reference<'a>(
    previous: Option<&'a Row>,
    base: Option<&'a Row>,
    hash: &str,
) -> Option<ContentRef<&'a str>> {
    previous
        .or(base)
        .and_then(Row::identity)
        .filter(|content| content.hash() == hash)
        .map(ContentIdentity::reference)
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
            Some(match reusable_reference(previous, base, hash) {
                Some(ContentRef::WholeV2(id)) => id.to_owned(),
                None => io.uuid()?,
            }),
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_the_latest_live_identity_can_be_kept_on_edit() {
        let base = crate::local_fixture::row("base", "a.md", Some(1));
        let local = Row {
            blob_id: Some("pending".into()),
            hash: Some("edited".into()),
            ..base.clone()
        };
        assert_eq!(
            reusable_reference(None, Some(&base), "same"),
            Some(ContentRef::WholeV2("blob-base"))
        );
        assert_eq!(
            reusable_reference(Some(&local), Some(&base), "edited"),
            Some(ContentRef::WholeV2("pending"))
        );
        assert_eq!(reusable_reference(Some(&local), Some(&base), "same"), None);
        for stale in [
            Row {
                deleted: true,
                ..base.clone()
            },
            Row {
                blob_id: None,
                ..base.clone()
            },
            Row {
                blob_id: Some(String::new()),
                ..base.clone()
            },
            Row {
                hash: None,
                ..base.clone()
            },
        ] {
            assert_eq!(reusable_reference(Some(&stale), Some(&base), "same"), None);
        }
    }
}
