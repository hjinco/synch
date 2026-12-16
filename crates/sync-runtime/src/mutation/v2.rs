//! Resolve the reference before binding it to authenticated metadata.
//! A reference selected here carries no proof of server publication.
use super::{Context, Edit, Operation, Pending, Prepared, Row, Writer};
use sync_content::{ContentIdentity, ContentRef};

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
    Ok(Prepared::from_pending(
        edit,
        base,
        mutation_id,
        pending,
        io.now(),
        require_base_blob,
    ))
}

/// A local edit supersedes the remote base, even if the bytes changed back.
/// Keeping its ID does not imply the server already has the content.
pub(super) fn reusable_reference<'a>(
    previous: Option<&'a Row>,
    base: Option<&'a Row>,
    hash: &str,
) -> Option<ContentRef<&'a str>> {
    previous
        .or(base)
        .and_then(Row::legacy_identity)
        .filter(|content| content.hash() == hash)
        .map(ContentIdentity::reference)
}

fn pending_context<'a>(
    entry_id: &'a str,
    blob_id: Option<&'a str>,
    base_revision: u64,
) -> Option<Context<'a>> {
    let op = if blob_id.is_some() {
        Operation::Upsert
    } else {
        Operation::Delete
    };
    Context::pending(entry_id, op, blob_id, base_revision)
        .filter(|ctx| ctx.revision <= crate::MAX_SAFE_INTEGER)
}

/// Merges and repairs always need fresh content. Only an ordinary edit may
/// carry forward a matching reference.
pub(crate) struct ContentPlan<'a> {
    hash: &'a str,
    blob_id: String,
}

pub(crate) struct SealedContent<'a> {
    pub blob_id: String,
    pub hash: &'a str,
    pub encrypted_metadata: String,
}

impl<'a> ContentPlan<'a> {
    pub(crate) fn fresh<E>(
        hash: &'a str,
        allocate: impl FnOnce() -> Result<String, E>,
    ) -> Result<Self, E> {
        Ok(Self {
            hash,
            blob_id: allocate()?,
        })
    }

    /// Recovery must encrypt the merged bytes under the very same reference.
    pub(crate) fn blob_id(&self) -> &str {
        &self.blob_id
    }

    pub(crate) async fn seal<W: Writer>(
        self,
        io: &W,
        entry_id: &str,
        path: &str,
        base_revision: u64,
    ) -> Result<SealedContent<'a>, W::Error> {
        self.seal_with(
            entry_id,
            base_revision,
            W::invalid,
            async |hash, context| io.encrypt(path, Some(hash), context).await,
        )
        .await
    }

    /// The local writer and pull's journal cipher use the same upsert context.
    pub(crate) async fn seal_with<E>(
        self,
        entry_id: &str,
        base_revision: u64,
        invalid: impl FnOnce(&str) -> E,
        encrypt: impl AsyncFnOnce(&str, Context<'_>) -> Result<String, E>,
    ) -> Result<SealedContent<'a>, E> {
        let context = pending_context(entry_id, Some(self.blob_id()), base_revision)
            .ok_or_else(|| invalid("Invalid base revision"))?;
        let encrypted_metadata = encrypt(self.hash, context).await?;
        Ok(SealedContent {
            blob_id: self.blob_id,
            hash: self.hash,
            encrypted_metadata,
        })
    }
}

pub(super) enum Content<'a> {
    Delete,
    Upsert(ContentPlan<'a>),
}

impl<'a> Edit<'a> {
    pub(super) fn resolve_content<E>(
        &self,
        base: Option<&Row>,
        allocate: impl FnOnce() -> Result<String, E>,
    ) -> Result<Content<'a>, E> {
        let Edit::Upsert { hash, previous, .. } = self else {
            return Ok(Content::Delete);
        };
        let plan = match reusable_reference(*previous, base, hash) {
            Some(ContentRef::WholeV2(id)) => ContentPlan {
                hash,
                blob_id: id.to_owned(),
            },
            _ => ContentPlan::fresh(hash, allocate)?,
        };
        Ok(Content::Upsert(plan))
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
        let (op, blob_id, hash, encrypted_metadata) = match self {
            Self::Delete => {
                let context = pending_context(entry_id, None, base_revision)
                    .ok_or_else(|| W::invalid("Invalid base revision"))?;
                (
                    Operation::Delete,
                    None,
                    None,
                    io.encrypt(path, None, context).await?,
                )
            }
            Self::Upsert(plan) => {
                let sealed = plan.seal(io, entry_id, path, base_revision).await?;
                (
                    Operation::Upsert,
                    Some(sealed.blob_id),
                    Some(sealed.hash.to_owned()),
                    sealed.encrypted_metadata,
                )
            }
        };
        Ok(Pending {
            v3: None,
            entry_id: entry_id.into(),
            op,
            base_revision,
            blob_id,
            hash,
            encrypted_metadata,
        })
    }
}
