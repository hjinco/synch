//! A rename can carry the authenticated base root forward. A deletion has
//! no content. Byte changes use a provisional root until the upload journal
//! replaces both that root and the draft mutation ID.
use super::*;
use crate::VAULT_KEY_VERSION;
use sync_content::{
    ContentRef,
    v3::{MAX_BLOCK, Revision},
};

impl EditIntent<'_> {
    pub(super) async fn draft<W: Writer>(
        &self,
        io: &W,
        origin: Option<&Row>,
        base_revision: u64,
    ) -> Result<Pending, W::Error> {
        let invalid = || W::invalid("Cannot queue this v3 edit");
        if (base_revision == 0) != self.base.is_none() || base_revision >= crate::MAX_SAFE_INTEGER {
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
        let (op, content_ref, metadata) = match &self.edit {
            // Even after an unsent rename the server still owns the original path.
            Edit::Delete => (
                Operation::Delete,
                None,
                sync_content::v3::Metadata {
                    path: self.base.and_then(|r| r.path.clone()).ok_or_else(invalid)?,
                    length: None,
                    content_key_version: None,
                    sha256: None,
                },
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
                let length = Some(stat.size as u64);
                let reuse = self
                    .base
                    .filter(|base| {
                        base.path.as_deref() != Some(self.remote_path)
                            && base.hash.as_deref() == Some(*hash)
                    })
                    .and_then(|base| base.v3.as_ref())
                    .filter(|info| info.length == length);
                let content_ref = if let Some(info) = reuse {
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
                        content_key_version: Some(VAULT_KEY_VERSION),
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
                metadata_key_version: VAULT_KEY_VERSION,
                content_key_version: metadata.content_key_version,
                length: metadata.length,
                content_ref: revision.content_ref,
            })),
        })
    }
}
