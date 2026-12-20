//! Replace a verified v2 intent with the same editable draft that an offline
//! v3 save would create. The base and the draft change in one transaction.
use super::*;
use crate::mutation::{self, Edit, EditIntent};

impl<H: Host, T: Tables<Error: Into<H::Error>>> Blocks<'_, H, T> {
    pub(super) async fn convert(
        &self,
        state: &StateRow,
        head: Option<&RemoteRow>,
        path: &str,
        file: Option<(&str, u64)>,
    ) -> Result<Outcome, H::Error> {
        let mut next = match head {
            Some(row) => installed(row.clone()),
            None => store::Record::empty(state.entry_id.clone()).state().into(),
        };
        let base = next.remote.clone().map(Row::from);
        let edit = match file {
            Some((hash, length)) => Edit::Upsert {
                local_path: path,
                hash,
                previous: base.as_ref(),
                stat: Some(sync_vault_store::Stat {
                    size: length as f64,
                    mtime: 0.,
                }),
            },
            None => Edit::Delete,
        };
        let mut draft = EditIntent {
            entry_id: &state.entry_id,
            remote_path: path,
            base: base.as_ref(),
            edit,
        }
        .prepare(&Draft(self), None)
        .await?;
        // The digest establishes the length, not a reusable mtime.
        draft.local.local_mtime = None;
        next.local = Some(draft.local);
        next.dirty = Some(draft.dirty.into());
        self.admit(path, true).await?;
        if let Some(name) = state.base.path.as_deref().filter(|name| *name != path) {
            self.admit(name, true).await?;
        }
        let (write, queued) = PushWrite::queued_edit(state.clone(), next);
        if !queued.editable_v3(crate::VAULT_KEY_VERSION) {
            return Err(H::invalid("Invalid converted v3 edit"));
        }
        self.write_block(write).await?;
        Ok(Outcome::Converted(Box::new(queued)))
    }
}

struct Draft<'a, 'b, H: Host, T>(&'a Blocks<'b, H, T>);

impl<H: Host, T: Tables<Error: Into<H::Error>>> mutation::Writer for Draft<'_, '_, H, T> {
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
        _: mutation::Context<'_>,
    ) -> Result<String, Self::Error> {
        Err(H::invalid("Cannot convert an edit back to v2"))
    }
}
