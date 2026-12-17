//! A rename can carry the authenticated base root forward. A deletion has
//! no content. Byte changes use a provisional root until the upload journal
//! replaces both that root and the draft mutation ID.
use super::*;
use sync_content::{
    ContentRef,
    v3::{KeyVersion, MAX_BLOCK, Revision},
};

impl EditIntent<'_> {
    pub(super) async fn draft<W: Writer>(
        &self,
        io: &W,
        origin: &Row,
        base_revision: u64,
    ) -> Result<Pending, W::Error> {
        let invalid = || W::invalid("Cannot queue this v3 edit");
        let path = origin.path.as_deref().ok_or_else(invalid)?;
        let info = origin.v3.as_ref().ok_or_else(invalid)?;
        if origin.entry_id != self.entry_id
            || origin.deleted
            || (base_revision == 0) != self.base.is_none()
            || self.base.is_none() && origin.revision.is_some()
            || base_revision >= crate::MAX_SAFE_INTEGER
            || info.metadata_key_version != KeyVersion::MIN
            || info.content_key_version != Some(KeyVersion::MIN)
            || info.content_ref.is_none()
        {
            return Err(invalid());
        }
        let (op, content_ref, metadata) = match &self.edit {
            // Even after an unsent rename the server still owns the original path.
            Edit::Delete => (
                Operation::Delete,
                None,
                sync_content::v3::Metadata {
                    path: path.into(),
                    length: None,
                    content_key_version: None,
                    sha256: None,
                },
            ),
            Edit::Upsert {
                local_path,
                hash,
                previous: Some(previous),
                stat: Some(stat),
            } if previous.entry_id == self.entry_id
                && *local_path == self.remote_path
                && crate::is_safe_size(stat.size) =>
            {
                let length = Some(stat.size as u64);
                let unchanged = self.base.is_some()
                    && path != self.remote_path
                    && info.length == length
                    && origin.hash.as_deref() == Some(*hash);
                let content_ref = if unchanged {
                    info.content_ref
                } else {
                    let root = io.uuid()?.parse().map_err(W::invalid)?;
                    Some(if stat.size > MAX_BLOCK as f64 {
                        ContentRef::Manifest(root)
                    } else {
                        ContentRef::Block(root)
                    })
                };
                (
                    Operation::Upsert,
                    content_ref,
                    sync_content::v3::Metadata {
                        path: self.remote_path.into(),
                        length,
                        content_key_version: Some(KeyVersion::MIN),
                        sha256: Some(parse_digest(hash).map_err(W::invalid)?),
                    },
                )
            }
            _ => return Err(invalid()),
        };
        let revision = Revision {
            entry_id: self.entry_id.parse().map_err(W::invalid)?,
            revision: base_revision + 1,
            op,
            content_ref,
        };
        let encrypted_metadata = io.seal_draft(revision, &metadata).await?;
        Ok(Pending {
            entry_id: self.entry_id.into(),
            base_revision,
            op: revision.op,
            blob_id: None,
            hash: match &self.edit {
                Edit::Delete => None,
                Edit::Upsert { hash, .. } => Some((*hash).into()),
            },
            encrypted_metadata,
            v3: Some(Box::new(RevisionInfo {
                metadata_key_version: KeyVersion::MIN,
                content_key_version: metadata.content_key_version,
                length: metadata.length,
                content_ref: revision.content_ref,
            })),
        })
    }
}
