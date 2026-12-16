//! Domain identities borrow validated fields. Wire and storage adapters keep
//! their legacy nullable fields, including rows with incomplete metadata.

use serde::{
    Deserialize, Deserializer, Serialize,
    de::{self, value::MapAccessDeserializer},
};
use std::{fmt, marker::PhantomData};

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(
    tag = "rootKind",
    content = "rootId",
    rename_all = "lowercase",
    deny_unknown_fields
)]
pub enum ContentRef<Id> {
    #[serde(rename = "whole")]
    WholeV2(Id),
    Block(Id),
    Manifest(Id),
}

// Adjacently tagged enums also accept positional arrays by default.
// The wire protocol requires a map, including for nested stored references.
impl<'de, Id: Deserialize<'de>> Deserialize<'de> for ContentRef<Id> {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct Reference<Id>(PhantomData<Id>);

        impl<'de, Id: Deserialize<'de>> de::Visitor<'de> for Reference<Id> {
            type Value = ContentRef<Id>;

            fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str("a content reference object")
            }

            fn visit_map<M: de::MapAccess<'de>>(self, map: M) -> Result<Self::Value, M::Error> {
                #[derive(Deserialize)]
                #[serde(rename_all = "camelCase", deny_unknown_fields)]
                struct Fields<T> {
                    root_kind: String,
                    root_id: T,
                }
                let Fields { root_kind, root_id } =
                    Fields::deserialize(MapAccessDeserializer::new(map))?;
                match root_kind.as_str() {
                    "whole" => Ok(ContentRef::WholeV2(root_id)),
                    "block" => Ok(ContentRef::Block(root_id)),
                    "manifest" => Ok(ContentRef::Manifest(root_id)),
                    _ => Err(de::Error::custom("unknown content root kind")),
                }
            }
        }
        deserializer.deserialize_map(Reference(PhantomData))
    }
}

impl<Id> ContentRef<Id> {
    pub fn root_id(&self) -> &Id {
        match self {
            Self::WholeV2(id) | Self::Block(id) | Self::Manifest(id) => id,
        }
    }

    pub fn root_kind(&self) -> &'static str {
        match self {
            Self::WholeV2(_) => "whole",
            Self::Block(_) => "block",
            Self::Manifest(_) => "manifest",
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ContentIdentity<'a> {
    blob_id: &'a str,
    hash: &'a str,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum MissingContent {
    BlobId,
    Hash,
}

impl<'a> ContentIdentity<'a> {
    /// Checks presence only. Callers authenticate the metadata and verify
    /// the bytes separately before publishing or installing a file.
    pub fn whole_v2(
        blob_id: Option<&'a str>,
        hash: Option<&'a str>,
    ) -> Result<Self, MissingContent> {
        let id = blob_id
            .filter(|s| !s.is_empty())
            .ok_or(MissingContent::BlobId)?;
        let hash = hash.filter(|s| !s.is_empty()).ok_or(MissingContent::Hash)?;
        Ok(Self { blob_id: id, hash })
    }

    pub fn reference(self) -> ContentRef<&'a str> {
        ContentRef::WholeV2(self.blob_id)
    }

    pub fn blob_id(self) -> &'a str {
        self.blob_id
    }

    pub fn hash(self) -> &'a str {
        self.hash
    }
}
