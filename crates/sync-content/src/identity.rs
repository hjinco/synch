//! Domain identities borrow validated fields. Wire and storage adapters keep
//! their legacy nullable fields, including rows with incomplete metadata.

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ContentRef<Id> {
    WholeV2(Id),
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ContentIdentity<'a> {
    reference: ContentRef<&'a str>,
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
        Ok(Self {
            reference: ContentRef::WholeV2(id),
            hash,
        })
    }

    pub fn reference(self) -> ContentRef<&'a str> {
        self.reference
    }

    pub fn blob_id(self) -> &'a str {
        let ContentRef::WholeV2(id) = self.reference;
        id
    }

    pub fn hash(self) -> &'a str {
        self.hash
    }
}
