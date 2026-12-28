//! A conflict is a single attempt. Stage and verify first, recheck ownership
//! under locks, then create only in the vacancy left by the pending edit.
use super::changes::Action;
use super::*;
use manifest::Stage;

pub(super) enum Replacement<B, M, W> {
    Direct(manifest::BufferedDownload<B>),
    Manifest(M),
    Whole(W),
}

impl<H: Host, T: Tables<Error: Into<H::Error>>> Blocks<'_, H, T> {
    pub(super) async fn prepare_replacement(
        &self,
        remote: &Remote,
        target: &Target,
        path: &str,
    ) -> Result<(Replacement<H::Bytes, impl Stage<H>, impl Stage<H>>, String), H::Error> {
        self.admit(&target.path, Direction::Download).await?;
        if path != target.path {
            self.admit(path, Direction::Download).await?;
        }
        let stage = match target.payload {
            Payload::Direct(block) => {
                let plain = self.fetch(remote, path, block).await?.into_bytes();
                let hold = self.grant()?.hold(plain.capacity_bytes())?;
                Replacement::Direct(manifest::BufferedDownload::complete(plain, hold))
            }
            Payload::Manifest(file) => {
                let stage = self
                    .stage(
                        ResourceStage::Disk,
                        self.host.begin_download(self.grant()?, path, file, false),
                    )
                    .await?;
                Replacement::Manifest(self.download_manifest(remote, path, file, stage).await?)
            }
            Payload::Whole(object) => {
                let (stage, file) = self
                    .fetch_whole(object, path, WholeUse::Install { replacing: false })
                    .await?;
                return Ok((Replacement::Whole(stage), digest(&file.sha256)));
            }
        };
        Ok((
            stage,
            target
                .row
                .hash
                .clone()
                .ok_or_else(|| H::invalid("Missing replacement digest"))?,
        ))
    }

    pub(super) async fn publish_replacement(
        &self,
        stage: Replacement<H::Bytes, impl Stage<H>, impl Stage<H>>,
        row: RemoteRow,
    ) -> Result<Action, H::Error> {
        let path = row
            .path
            .as_deref()
            .ok_or_else(|| H::invalid("Missing replacement path"))?;
        let entry = row.entry_id.parse().map_err(H::invalid)?;
        let Some(intent) = self.snapshot(entry, path).await? else {
            return Ok(Action::Defer);
        };
        if intent.remote.as_ref() != Some(&row) || intent.local.is_some() || intent.dirty.is_some()
        {
            return Ok(Action::Defer);
        }
        if !self
            .create_replacement(stage, &row, path, &intent, &[path])
            .await?
        {
            return Ok(Action::Defer);
        }
        self.admit(path, Direction::Download).await?;
        if self.coordinator.recovery_pending(&row.entry_id) {
            return Ok(Action::Defer);
        }
        self.persist(Some(intent), installed(row)).await?;
        Ok(Action::Done)
    }

    pub(super) fn can_create_at(&self, row: &RemoteRow, path: &str) -> bool {
        let Some(info) = row.v3.as_ref() else {
            return false;
        };
        info.length.is_some_and(|length| {
            self.host.writes(path).installs(
                path,
                info.content_ref,
                length,
                None,
                self.host.reader(),
            )
        })
    }

    pub(super) async fn create_replacement(
        &self,
        stage: Replacement<H::Bytes, impl Stage<H>, impl Stage<H>>,
        row: &RemoteRow,
        path: &str,
        intent: &StateRow,
        paths: &[&str],
    ) -> Result<bool, H::Error> {
        self.admit(path, Direction::Download).await?;
        self.stage(ResourceStage::ReadAndHash, async {
            let writer = self.host.writer();
            if writer.exists(path).await? {
                return Ok(false);
            }
            sync_vault_io::parents(writer, path).await?;
            let op = self.host.uuid()?;
            let journal = async {
                self.admit(path, Direction::Download).await?;
                Ok(self.can_create_at(row, path)
                    && self.still_owns_files(intent, paths, &[path]).await?
                    && !writer.exists(path).await?
                    && !self.coordinator.recovery_pending(&row.entry_id))
            };
            let write = self.writing(
                intent,
                path,
                sync_trace::evidence::pull::Method::Create,
                None,
            );
            let created = write.conditional(match stage {
                Replacement::Direct(s) => s.publish(&self.host, path, None, op, journal).await,
                Replacement::Manifest(s) => s.publish(&self.host, path, None, op, journal).await,
                Replacement::Whole(s) => s.publish(&self.host, path, None, op, journal).await,
            })?;
            Ok(created && self.verified_install(row, path).await?)
        })
        .await
    }
}
