//! A rename can carry the authenticated base root forward. A deletion has
//! no content. Byte changes use a provisional root until the upload journal
//! replaces both that root and the draft mutation ID.
use super::{Edit, EditIntent, Operation, Pending, RevisionInfo, Row, Writer, parse_digest};
use crate::VAULT_KEY_VERSION;
use sync_content::{
    ContentRef,
    v3::{FileDigest, Id, KeyVersion, MAX_BLOCK, Metadata, Revision},
};

pub(crate) enum Draft {
    NewContent(FileDigest),
    ReuseContent {
        file: FileDigest,
        root: ContentRef<Id>,
    },
    Delete,
}

impl Draft {
    /// Resolve the revision and seal exactly the metadata stored with the draft.
    /// Allocate a provisional root only when the bytes need publishing.
    pub(crate) async fn seal<W: Writer>(
        self,
        io: &W,
        entry_id: Id,
        base_revision: u64,
        path: &str,
        version: KeyVersion,
    ) -> Result<Pending, W::Error> {
        if base_revision >= sync_platform::MAX_SAFE_INTEGER {
            return Err(W::invalid("Invalid draft revision"));
        }
        let (file, content_ref) = match self {
            Self::NewContent(file) => {
                let root = io.uuid()?.parse().map_err(W::invalid)?;
                let reference = if file.length > MAX_BLOCK as u64 {
                    ContentRef::Manifest(root)
                } else {
                    ContentRef::Block(root)
                };
                (Some(file), Some(reference))
            }
            Self::ReuseContent { file, root } => (Some(file), Some(root)),
            Self::Delete => (None, None),
        };
        let revision = Revision {
            entry_id,
            revision: base_revision + 1,
            op: if file.is_some() {
                Operation::Upsert
            } else {
                Operation::Delete
            },
            content_ref,
        };
        let metadata = Metadata {
            path: path.into(),
            content_key_version: file.map(|_| version),
            length: file.map(|f| f.length),
            sha256: file.map(|f| f.sha256),
        };
        let encrypted_metadata = io.seal_draft(revision, &metadata).await?;
        Ok(Pending {
            entry_id: entry_id.to_string(),
            base_revision,
            op: revision.op,
            blob_id: None,
            hash: metadata.sha256.as_ref().map(super::digest),
            encrypted_metadata,
            v3: Some(Box::new(RevisionInfo {
                metadata_key_version: version,
                content_key_version: metadata.content_key_version,
                length: metadata.length,
                content_ref,
            })),
        })
    }
}

impl EditIntent<'_> {
    pub(super) async fn draft<W: Writer>(
        &self,
        io: &W,
        origin: Option<&Row>,
        base_revision: u64,
    ) -> Result<Pending, W::Error> {
        let invalid = || W::invalid("Cannot queue this v3 edit");
        if (base_revision == 0) != self.base.is_none() {
            return Err(invalid());
        }
        if let Some(row) = origin {
            let info = row.v3.as_ref().ok_or_else(invalid)?;
            if row.entry_id != self.entry_id
                || row.deleted
                || row.path.is_none()
                || self.base.is_none() && row.revision.is_some()
                || !info.uses_key(VAULT_KEY_VERSION)
                || info.content_ref.is_none()
            {
                return Err(invalid());
            }
        }
        let (path, draft) = match &self.edit {
            // Even after an unsent rename the server still owns the original path.
            Edit::Delete => (
                self.base
                    .and_then(|r| r.path.as_deref())
                    .ok_or_else(invalid)?,
                Draft::Delete,
            ),
            Edit::Upsert {
                local_path,
                hash,
                previous,
                stat: Some(stat),
            } if previous.is_some() == origin.is_some()
                && previous.is_none_or(|r| r.entry_id == self.entry_id)
                && *local_path == self.remote_path
                && sync_platform::is_safe_size(stat.size) =>
            {
                // Stored v3 digests must be lowercase. Reject noncanonical input
                // before converting it to bytes and losing the original spelling.
                if hash.bytes().any(|b| b.is_ascii_uppercase()) {
                    return Err(W::invalid("Invalid v3 file digest"));
                }
                let file = FileDigest {
                    length: stat.size as u64,
                    sha256: parse_digest(hash).map_err(W::invalid)?,
                };
                let reuse = self
                    .base
                    .filter(|base| {
                        base.path.as_deref() != Some(self.remote_path)
                            && base.hash.as_deref() == Some(*hash)
                    })
                    .and_then(|base| base.v3.as_ref())
                    .filter(|info| info.length == Some(file.length))
                    .and_then(|info| info.content_ref);
                let draft = match reuse {
                    Some(root) => Draft::ReuseContent { file, root },
                    None => Draft::NewContent(file),
                };
                (self.remote_path, draft)
            }
            _ => return Err(invalid()),
        };
        let entry = self.entry_id.parse().map_err(W::invalid)?;
        draft
            .seal(io, entry, base_revision, path, VAULT_KEY_VERSION)
            .await
    }
}
