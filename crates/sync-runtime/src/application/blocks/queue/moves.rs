//! Combine a name change on one replica with an edit on the other.
//! The authenticated remote path stays on the base until the queued
//! rename is acknowledged. A byte change always gets a fresh draft.
use super::{changes::Action, *};

impl<H: Host, T: Tables<Error: Into<H::Error>>> Blocks<'_, H, T> {
    pub(super) async fn copy_draft(
        &self,
        id: Id,
        name: &str,
        hash: &str,
        length: u64,
        published: bool,
    ) -> Result<Option<PushWrite>, H::Error> {
        self.admit(name, true).await?;
        let owner = self.ownership(id, &[name]).await?;
        if !owner.exclusive() || owner.state.is_some() {
            return Ok(None);
        }
        if published
            && (!self.host.fits_verification(name).await?
                || self
                    .stage(ResourceStage::ReadAndHash, self.host.local_hash(name))
                    .await?
                    != hash)
        {
            return Ok(None);
        }
        let file = FileDigest {
            length,
            sha256: crate::mutation::parse_digest(hash).map_err(H::invalid)?,
        };
        self.new_draft(id, name, file).await.map(Some)
    }

    pub(super) async fn matches_incoming(
        &self,
        row: &RemoteRow,
        path: &str,
    ) -> Result<bool, H::Error> {
        let Some(length) = row.v3.as_ref().and_then(|info| info.length) else {
            return Ok(false);
        };
        let mut reader = self.host.clone();
        reader.limit_verification(length);
        self.admit(path, false).await?;
        Ok(reader.fits_verification(path).await?
            && row.hash.as_ref()
                == Some(
                    &self
                        .stage(ResourceStage::ReadAndHash, reader.local_hash(path))
                        .await?,
                ))
    }

    pub(super) async fn carry_edit(
        &self,
        state: StateRow,
        row: RemoteRow,
        entry: Id,
        length: u64,
        hash: &str,
    ) -> Result<Action, H::Error> {
        let path = row
            .path
            .clone()
            .ok_or_else(|| H::invalid("Missing move path"))?;
        let mut next = installed(row);
        let file = FileDigest {
            length,
            sha256: crate::mutation::parse_digest(hash).map_err(H::invalid)?,
        };
        self.draft_edit(&mut next, entry, &path, file).await?;
        self.admit(&path, true).await?;
        self.write_block(PushWrite::observed(Some(state), next, false).queue_block())
            .await?;
        Ok(Action::Done)
    }

    pub(super) async fn finish_moved(
        &self,
        state: StateRow,
        row: RemoteRow,
        path: &str,
        copy: Option<PushWrite>,
    ) -> Result<Action, H::Error> {
        self.admit(path, false).await?;
        if row.path.as_deref() == Some(path) {
            self.commit_move(
                PushWrite::observed(Some(state), installed(row), false),
                copy,
            )
            .await?;
            return Ok(Action::Done);
        }
        let invalid = || H::invalid("Invalid rename base");
        let info = row.v3.as_deref().ok_or_else(invalid)?;
        let target = File {
            revision: Revision {
                entry_id: row.entry_id.parse().map_err(H::invalid)?,
                revision: row.revision.checked_add(1).ok_or_else(invalid)?,
                op: Operation::Upsert,
                content_ref: info.content_ref,
            },
            file: FileDigest {
                length: info.length.ok_or_else(invalid)?,
                sha256: crate::mutation::parse_digest(row.hash.as_deref().ok_or_else(invalid)?)
                    .map_err(H::invalid)?,
            },
            version: info.content_key_version.ok_or_else(invalid)?,
            path: path.to_owned(),
        };
        let sealed = self
            .crypto(
                self.host
                    .cipher()
                    .v3(self.vault, self.version)
                    .seal_for_commit(target.revision, &target.metadata()),
            )
            .await?;
        let mut next = installed(row);
        self.set_edit(&mut next, &target, self.host.uuid()?, &sealed);
        self.admit(path, true).await?;
        self.commit_move(
            PushWrite::observed(Some(state), next, false).queue_block(),
            copy,
        )
        .await?;
        Ok(Action::Done)
    }

    pub(super) async fn commit_move(
        &self,
        write: PushWrite,
        copy: Option<PushWrite>,
    ) -> Result<(), H::Error> {
        let Some(copy) = copy else {
            return self.write_block(write).await;
        };
        // The captured edit and the rename must become eligible for
        // upload together, even when recovery finishes the publication.
        let writes = vec![write, copy];
        self.check_generation()?;
        if !store::run(self.tables, Op::CommitPush(writes))
            .await
            .map_err(Into::into)?
        {
            return Err(H::invalid("Remote change journal changed"));
        }
        Ok(())
    }
}
