//! Resolve the reference before binding it to authenticated metadata.
//! A reference selected here carries no proof of server publication.
use super::{Context, Edit, Operation, Pending, Row, Writer};
use sync_content::{ContentIdentity, ContentRef};

/// A local edit supersedes the remote base, even if the bytes changed back.
/// Keeping its ID does not imply the server already has the content.
pub(super) fn reusable_reference<'a>(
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

/// Only upserts can own content. The hash stays paired with its reference
/// from selection until both are encoded into the v2 pending row.
pub(super) enum Content<'a> {
    Delete,
    Upsert {
        hash: &'a str,
        reference: ContentRef<String>,
    },
}

impl<'a> Edit<'a> {
    /// Only a fresh reference consumes an ID. Resolving an edit requires no
    /// cipher, metadata path, mutation ID, or access to the pending store.
    pub(super) fn resolve_content<E>(
        &self,
        base: Option<&Row>,
        allocate: impl FnOnce() -> Result<String, E>,
    ) -> Result<Content<'a>, E> {
        let Edit::Upsert { hash, previous, .. } = self else {
            return Ok(Content::Delete);
        };
        let reference = match reusable_reference(*previous, base, hash) {
            Some(ContentRef::WholeV2(id)) => ContentRef::WholeV2(id.to_owned()),
            None => ContentRef::WholeV2(allocate()?),
        };
        Ok(Content::Upsert { hash, reference })
    }
}

impl Content<'_> {
    /// Convert to the legacy nullable columns only at the metadata boundary.
    pub(super) async fn seal<W: Writer>(
        self,
        io: &W,
        entry_id: &str,
        path: &str,
        base_revision: u64,
    ) -> Result<Pending, W::Error> {
        let (op, blob_id, hash) = match self {
            Self::Delete => (Operation::Delete, None, None),
            Self::Upsert {
                hash,
                reference: ContentRef::WholeV2(id),
            } => (Operation::Upsert, Some(id), Some(hash)),
        };
        let context = Context::pending(entry_id, op, blob_id.as_deref(), base_revision)
            .ok_or_else(|| W::invalid("Invalid base revision"))?;
        let encrypted_metadata = io.encrypt(path, hash, context).await?;
        Ok(Pending {
            entry_id: entry_id.into(),
            op,
            base_revision,
            blob_id,
            hash: hash.map(str::to_owned),
            encrypted_metadata,
        })
    }
}
