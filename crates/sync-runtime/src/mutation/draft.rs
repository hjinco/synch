//! A same-path local edit can be recorded before partitioning. The provisional
//! root is authenticated but never uploaded. The transfer replaces it and its
//! mutation ID together, under the same snapshot check as an initial upload.
use super::*;
use sync_content::{
    ContentRef,
    v3::{KeyVersion, MAX_BLOCK, Revision},
};

impl EditIntent<'_> {
    pub(super) async fn draft<W: Writer>(
        &self,
        io: &W,
        base_revision: u64,
    ) -> Result<Pending, W::Error> {
        let invalid = || W::invalid("Cannot queue this v3 edit");
        let Edit::Upsert {
            local_path,
            hash,
            previous: Some(previous),
            stat: Some(stat),
        } = &self.edit
        else {
            return Err(invalid());
        };
        let base = self.base.ok_or_else(invalid)?;
        if previous.entry_id != self.entry_id
            || base.entry_id != self.entry_id
            || previous.path.as_deref() != Some(*local_path)
            || *local_path != self.remote_path
            || base.path.as_deref() != Some(*local_path)
            || base.deleted
            || previous.deleted
            || !crate::is_safe_size(stat.size)
            || base_revision == 0
            || base_revision >= crate::MAX_SAFE_INTEGER
            || base.v3.as_ref().is_none_or(|info| {
                info.metadata_key_version != KeyVersion::MIN
                    || info.content_key_version != Some(KeyVersion::MIN)
            })
        {
            return Err(invalid());
        }
        let metadata = sync_content::v3::Metadata {
            path: self.remote_path.into(),
            length: Some(stat.size as u64),
            content_key_version: Some(KeyVersion::MIN),
            sha256: Some(parse_digest(hash).map_err(W::invalid)?),
        };
        let root = io.uuid()?.parse().map_err(W::invalid)?;
        let revision = Revision {
            entry_id: self.entry_id.parse().map_err(W::invalid)?,
            revision: base_revision + 1,
            op: Operation::Upsert,
            content_ref: Some(if stat.size > MAX_BLOCK as f64 {
                ContentRef::Manifest(root)
            } else {
                ContentRef::Block(root)
            }),
        };
        let encrypted_metadata = io.seal_draft(revision, &metadata).await?;
        Ok(Pending {
            entry_id: self.entry_id.into(),
            base_revision,
            op: revision.op,
            blob_id: None,
            hash: Some((*hash).into()),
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
