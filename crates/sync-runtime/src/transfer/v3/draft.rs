//! Produce editable v3 mutations before the upload journal owns a request.
use super::*;
use crate::execution::mutation::{self, Draft};

impl<H: Host, T: Tables<Error: Into<H::Error>>> Blocks<'_, H, T> {
    pub(super) fn draft_writer(&self) -> impl mutation::Writer<Error = H::Error> {
        DraftWriter(self)
    }

    pub(super) async fn draft_edit(
        &self,
        next: &mut StateInput,
        entry: Id,
        path: &str,
        file: FileDigest,
    ) -> Result<(), H::Error> {
        self.stage_draft(next, entry, path, Draft::NewContent(file))
            .await
    }

    pub(super) async fn rename_draft(
        &self,
        row: RemoteRow,
        path: &str,
    ) -> Result<StateInput, H::Error> {
        let invalid = || H::invalid("Invalid rename base");
        let entry = row.entry_id.parse().map_err(H::invalid)?;
        let info = row
            .v3
            .as_deref()
            .filter(|info| info.uses_key(self.version))
            .ok_or_else(invalid)?;
        let root = info.content_ref.ok_or_else(invalid)?;
        let file = FileDigest {
            length: info.length.ok_or_else(invalid)?,
            sha256: mutation::parse_digest(row.hash.as_deref().ok_or_else(invalid)?)
                .map_err(H::invalid)?,
        };
        let mut next = installed(row);
        self.stage_draft(&mut next, entry, path, Draft::ReuseContent { file, root })
            .await?;
        Ok(next)
    }

    async fn stage_draft(
        &self,
        next: &mut StateInput,
        entry: Id,
        path: &str,
        draft: Draft,
    ) -> Result<(), H::Error> {
        let pending = draft
            .seal(
                &self.draft_writer(),
                entry,
                next.base.revision,
                path,
                self.version,
            )
            .await?;
        let dirty = store::Dirty {
            pending,
            mutation_id: self.host.uuid()?.to_string(),
            created_at: self.host.now(),
            base_v3: next.base.v3.clone(),
            base_blob_id: next.base.blob_id.clone(),
            base_hash: next.base.hash.clone(),
            blocked: None,
        };
        next.local = Some(mutation::local_row(
            &dirty.pending,
            Some(path.into()),
            dirty.created_at,
            None,
        ));
        next.dirty = Some(dirty.into());
        Ok(())
    }
}

struct DraftWriter<'a, 'b, H: Host, T>(&'a Blocks<'b, H, T>);

impl<H: Host, T: Tables<Error: Into<H::Error>>> mutation::Writer for DraftWriter<'_, '_, H, T> {
    type Error = H::Error;

    fn local_protocol(&self) -> Option<SyncProtocol> {
        Some(SyncProtocol::V3)
    }

    fn invalid(message: &str) -> Self::Error {
        H::invalid(message)
    }

    fn uuid(&self) -> Result<String, Self::Error> {
        Ok(self.0.host.uuid()?.to_string())
    }

    fn now(&self) -> f64 {
        self.0.host.now()
    }

    async fn seal_draft(
        &self,
        revision: Revision,
        metadata: &Metadata,
    ) -> Result<String, Self::Error> {
        let blocks = self.0;
        let cipher = blocks.host.cipher().v3(blocks.vault, blocks.version);
        blocks
            .crypto(cipher.seal_revision(revision, metadata))
            .await
    }

    async fn encrypt(
        &self,
        _: &str,
        _: Option<&str>,
        _: sync_content::Context<'_>,
    ) -> Result<String, Self::Error> {
        Err(H::invalid("Cannot seal a v2 edit in a block session"))
    }
}
