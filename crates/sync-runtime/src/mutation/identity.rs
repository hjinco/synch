//! Borrowed comparisons for stored and authenticated revisions. These do not
//! authenticate metadata or authorize reuse of a server object.
use super::Row;
use serde::{Deserialize, Serialize};
use sync_content::{
    ContentIdentity, ContentRef,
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
    pub(crate) fn uses_key(&self, key: KeyVersion) -> bool {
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
pub(crate) struct ContentFields<'a> {
    pub v3: Option<&'a RevisionInfo>,
    pub blob_id: Option<&'a str>,
    pub hash: Option<&'a str>,
}

/// Compare revisions as stored, independent of timestamps and local stat data.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct RevisionSnapshot<'a> {
    pub entry_id: &'a str,
    pub revision: u64,
    pub path: Option<&'a str>,
    pub deleted: bool,
    pub content: ContentFields<'a>,
}

impl<'a> RevisionSnapshot<'a> {
    pub(crate) fn new(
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
    pub(crate) fn content_fields(&self) -> ContentFields<'_> {
        ContentFields {
            v3: self.v3.as_deref(),
            blob_id: self.blob_id.as_deref(),
            hash: self.hash.as_deref(),
        }
    }

    pub(crate) fn snapshot(&self) -> Option<RevisionSnapshot<'_>> {
        Some(RevisionSnapshot::new(
            &self.entry_id,
            self.revision?,
            self.path.as_deref(),
            self.deleted,
            self.content_fields(),
        ))
    }

    pub(crate) fn matches_hash(&self, hash: &str) -> bool {
        !self.deleted && !hash.is_empty() && self.hash.as_deref() == Some(hash)
    }

    /// Local rows have no revision and the physical spelling may differ.
    /// The caller checks the path or its alias separately.
    pub(crate) fn same_replica(&self, other: &Row) -> bool {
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

    pub(crate) fn legacy_identity(&self) -> Option<ContentIdentity<'_>> {
        if self.deleted || self.v3.is_some() {
            return None;
        }
        ContentIdentity::whole_v2(self.blob_id.as_deref(), self.hash.as_deref()).ok()
    }
}
