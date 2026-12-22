//! Borrowed comparisons for stored and authenticated revisions. These do not
//! authenticate metadata or authorize reuse of a server object.
use super::{BaseRow, PendingRow, Row, StateRow};
use serde::{Deserialize, Serialize};
use sync_content::{
    ContentIdentity, ContentRef, Operation,
    v3::{Id, KeyVersion, validate_content},
};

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
    /// Tombstones have no content key. A supported metadata key alone
    /// does not make a live file readable.
    pub fn uses_key(&self, key: KeyVersion) -> bool {
        self.metadata_key_version == key
            && self.content_key_version == self.content_ref.map(|_| key)
    }

    /// Metadata key rotation alone leaves the stored object unchanged.
    fn same_object(&self, other: &Self) -> bool {
        self.content_ref == other.content_ref
            && self.content_key_version == other.content_key_version
            && self.length == other.length
    }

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

/// Keep all the fields when comparing a recorded base. In particular, a
/// legacy row and a v3 revision of the same whole object are distinct.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ContentFields<'a> {
    pub v3: Option<&'a RevisionInfo>,
    pub blob_id: Option<&'a str>,
    pub hash: Option<&'a str>,
}

/// Compare revisions as stored, independent of timestamps and local stat data.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct RevisionSnapshot<'a> {
    pub entry_id: &'a str,
    pub revision: u64,
    pub path: Option<&'a str>,
    pub deleted: bool,
    pub content: ContentFields<'a>,
}

impl<'a> RevisionSnapshot<'a> {
    pub fn new(
        entry_id: &'a str,
        revision: u64,
        path: Option<&'a str>,
        deleted: bool,
        mut content: ContentFields<'a>,
    ) -> Self {
        // Historical v2 tombstones can authenticate a blob ID. The stored
        // deletion never owns the blob, including on a replay after a crash.
        if deleted && content.v3.is_none() {
            content.blob_id = None;
        }
        Self {
            entry_id,
            revision,
            path,
            deleted,
            content,
        }
    }
}

impl Row {
    pub fn content_fields(&self) -> ContentFields<'_> {
        ContentFields {
            v3: self.v3.as_deref(),
            blob_id: self.blob_id.as_deref(),
            hash: self.hash.as_deref(),
        }
    }

    pub fn snapshot(&self) -> Option<RevisionSnapshot<'_>> {
        Some(RevisionSnapshot::new(
            &self.entry_id,
            self.revision?,
            self.path.as_deref(),
            self.deleted,
            self.content_fields(),
        ))
    }

    pub fn matches_hash(&self, hash: &str) -> bool {
        !self.deleted && !hash.is_empty() && self.hash.as_deref() == Some(hash)
    }

    /// Local rows have no revision and the physical spelling may differ.
    /// The caller checks the path or its alias separately.
    pub fn same_replica(&self, other: &Row) -> bool {
        if self.entry_id != other.entry_id || self.deleted != other.deleted {
            return false;
        }
        let a = self.content_fields();
        let b = other.content_fields();
        // Legacy scans may see incomplete rows. Compare the recorded fields
        // exactly as before. A pull separately requires a complete live identity.
        match (a.v3, b.v3) {
            (Some(left), Some(right)) if !self.deleted => {
                a.blob_id == b.blob_id
                    && a.hash == b.hash
                    && left.same_object(right)
                    && left.validate(a.blob_id, a.hash, false).is_ok()
            }
            _ => a == b,
        }
    }

    pub fn legacy_identity(&self) -> Option<ContentIdentity<'_>> {
        if self.deleted || self.v3.is_some() {
            return None;
        }
        ContentIdentity::whole_v2(self.blob_id.as_deref(), self.hash.as_deref()).ok()
    }
}

impl PendingRow {
    // All three rows belong to one entry. The path may change independently
    // of the content and is verified against the sealed edit by the runtime.
    fn matches_edit_fields(&self, local: &Row, base: &BaseRow) -> bool {
        (self.op == Operation::Delete) == local.deleted
            && self.v3 == local.v3
            && self.hash == local.hash
            && self.base_revision == base.revision
            && self.base_v3 == base.v3
            && self.base_hash == base.hash
    }

    /// Local content and the original base must still match before dispatch
    /// or conversion, including legacy blob IDs on either side.
    pub fn matches_source(&self, local: &Row, base: &BaseRow) -> bool {
        self.matches_edit_fields(local, base)
            && self.blob_id == local.blob_id
            && self.base_blob_id == base.blob_id
    }

    /// Compare a v3 draft within a validated entry. Its descriptor carries
    /// the root, and a deletion must have released the local path.
    pub fn matches_v3_edit(&self, local: &Row, base: &BaseRow) -> bool {
        self.v3.is_some()
            && local.deleted == local.path.is_none()
            && self.matches_edit_fields(local, base)
    }
}

impl StateRow {
    /// A deletion may still be queued or already awaiting its receipt.
    /// Its remote name is occupied until the server releases it.
    pub fn deleting_v3_path(&self, path: &str, key: KeyVersion) -> bool {
        self.base.path.as_deref() == Some(path)
            && self.remote_matches_live_v3_base()
            && self.keys_available(key)
            && self.dirty.as_ref().is_some_and(|p| {
                p.op == Operation::Delete
                    && p.blocked.is_none()
                    && p.upload_attempt().is_none()
                    && self
                        .local
                        .as_ref()
                        .is_some_and(|l| p.matches_v3_edit(l, &self.base))
            })
    }

    /// The installed v3 base still names the live remote head, including its
    /// exact path. Local edits may already have changed the working copy.
    pub fn remote_matches_live_v3_base(&self) -> bool {
        let base = &self.base;
        base.v3.is_some()
            && !base.deleted
            && self.remote.as_ref().is_some_and(|remote| {
                !remote.deleted
                    && remote.revision == base.revision
                    && remote.path == base.path
                    && remote.hash == base.hash
                    && remote.v3 == base.v3
            })
    }
}
