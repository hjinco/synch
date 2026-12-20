//! Recover the revision edited by the old client and, when necessary, the
//! outcome at base + 1. Missing history is never evidence of rejection.
use super::*;

pub(super) enum Retained {
    Missing,
    Unavailable,
    Opened(RemoteRow, String),
}

pub(super) fn matches_base(base: &BaseRow, row: &RemoteRow) -> Result<bool, &'static str> {
    // 0.7.0 sometimes installed a collision copy under a device-local name
    // and stored that name as the base path. Neither name can authorize a write.
    if base.revision == row.revision && base.path != row.path && changes::same_content(base, row) {
        return Ok(false);
    }
    changes::same_revision(base, row)
}

impl<H: Host, T: Tables<Error: Into<H::Error>>, S: SessionStore<Error = H::Error>>
    Queue<'_, H, T, S>
{
    pub(super) async fn retained_revision(
        &self,
        state: &StateRow,
        revision: u64,
    ) -> Result<Retained, H::Error> {
        let entry = state.entry_id.parse().map_err(H::invalid)?;
        let Some(version) = self
            .blocks
            .find_version(entry, |v| v.source_revision == revision, || self.check())
            .await?
        else {
            return Ok(Retained::Missing);
        };
        let row = if version.op == Operation::Delete {
            if version.content_ref.is_some()
                || version.root_cipher_bytes.is_some()
                || !sync_platform::is_safe_size(version.captured_at)
            {
                return Err(H::invalid("Invalid retained deletion"));
            }
            let revision = Revision {
                entry_id: entry,
                revision,
                op: Operation::Delete,
                content_ref: None,
            };
            let Some((row, _)) = self
                .blocks
                .authenticate_tombstone(
                    revision,
                    version.blob_id.as_deref(),
                    &version.encrypted_metadata,
                    version.captured_at,
                )
                .await?
            else {
                return Ok(Retained::Unavailable);
            };
            row
        } else {
            if version.root_cipher_bytes.is_none() {
                return Ok(Retained::Unavailable);
            }
            let retained = version.retained(entry).map_err(H::invalid)?;
            let Some(target) = self.blocks.try_authenticate(&retained).await? else {
                return Ok(Retained::Unavailable);
            };
            target.row
        };
        Ok(Retained::Opened(row, version.encrypted_metadata))
    }

    pub(super) async fn legacy_base(
        &self,
        state: &StateRow,
        successor: &RemoteRow,
    ) -> Result<Option<RemoteRow>, H::Error> {
        let base = &state.base;
        let original = match self.retained_revision(state, base.revision).await? {
            Retained::Opened(row, _) => row,
            Retained::Unavailable => return Ok(None),
            // A metadata-only rename need not retain the previous name.
            // Only use the installed copy if there is no history to verify.
            Retained::Missing => {
                let Some(installed) = &state.remote else {
                    return Ok(None);
                };
                if base.hash.is_none() || !changes::same_content(base, successor) {
                    return Ok(None);
                }
                RemoteRow {
                    blob_id: None,
                    v3: successor.v3.clone(),
                    ..installed.clone()
                }
            }
        };
        Ok(matches_base(base, &original)
            .map_err(H::invalid)?
            .then_some(original))
    }
}
