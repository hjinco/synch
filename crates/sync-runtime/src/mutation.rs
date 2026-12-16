use crate::Operation;
use serde::{Deserialize, Serialize};
use sync_content::{
    ContentIdentity, ContentRef,
    v3::{Id, KeyVersion, validate_content},
};
pub use sync_content::{Context, Metadata};

/// Additional fields for a v3 revision. Keep the digest in the existing
/// hash column. Absence means a legacy row, including old incomplete rows.
/// A v3 tombstone still carries its metadata key version.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RevisionInfo {
    pub metadata_key_version: KeyVersion,
    pub content_ref: Option<ContentRef<Id>>,
    pub content_key_version: Option<KeyVersion>,
    pub length: Option<u64>,
}

// SQLite and Dexie use the same named fields. Serde's default struct
// decoder also accepts positional arrays and missing nullable fields.
impl<'de> Deserialize<'de> for RevisionInfo {
    fn deserialize<D: serde::Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        struct Object;

        impl<'de> serde::de::Visitor<'de> for Object {
            type Value = RevisionInfo;

            fn expecting(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                f.write_str("a v3 revision object")
            }

            fn visit_map<M: serde::de::MapAccess<'de>>(
                self,
                map: M,
            ) -> Result<Self::Value, M::Error> {
                #[derive(Deserialize)]
                #[serde(remote = "RevisionInfo", rename_all = "camelCase", deny_unknown_fields)]
                struct Fields {
                    metadata_key_version: KeyVersion,
                    #[serde(deserialize_with = "Deserialize::deserialize")]
                    content_ref: Option<ContentRef<Id>>,
                    #[serde(deserialize_with = "Deserialize::deserialize")]
                    content_key_version: Option<KeyVersion>,
                    #[serde(deserialize_with = "Deserialize::deserialize")]
                    length: Option<u64>,
                }
                Fields::deserialize(serde::de::value::MapAccessDeserializer::new(map))
            }
        }

        d.deserialize_map(Object)
    }
}

impl RevisionInfo {
    // A missing column is legacy. An explicitly present field must hold
    // a real object, including for tombstones.
    pub(crate) fn present<'de, D: serde::Deserializer<'de>>(
        d: D,
    ) -> Result<Option<Box<Self>>, D::Error> {
        Box::<Self>::deserialize(d).map(Some)
    }

    pub(crate) fn validate(
        &self,
        blob_id: Option<&str>,
        hash: Option<&str>,
        deleted: bool,
    ) -> Result<(), &'static str> {
        if blob_id.is_some() || deleted != self.content_ref.is_none() {
            return Err("Ambiguous v3 content reference");
        }
        if hash.is_some_and(|h| {
            h.len() != 64
                || !h
                    .bytes()
                    .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
        }) {
            return Err("Invalid v3 file digest");
        }
        validate_content(
            self.content_ref,
            self.content_key_version,
            self.length,
            hash.is_some(),
        )
    }
}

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

impl Row {
    pub(crate) fn identity(&self) -> Option<ContentIdentity<'_>> {
        if self.deleted || self.v3.is_some() {
            return None;
        }
        ContentIdentity::whole_v2(self.blob_id.as_deref(), self.hash.as_deref()).ok()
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
