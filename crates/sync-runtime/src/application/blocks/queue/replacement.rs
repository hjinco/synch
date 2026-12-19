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
    ) -> Result<(Replacement<H::Bytes, impl Stage<H>, impl Stage<H>>, String), H::Error> {
        let path = &target.path;
        self.admit(path, false).await?;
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
        self.admit(path, false).await?;
        let applied = self
            .stage(ResourceStage::ReadAndHash, async {
                let writer = self.host.writer();
                if writer.exists(path).await? {
                    return Ok(false);
                }
                vault::parents(writer, path).await?;
                let op = self.host.uuid()?;
                let journal = async {
                    self.admit(path, false).await?;
                    Ok(self.can_install(&row, None) && !writer.exists(path).await?)
                };
                let created = match stage {
                    Replacement::Direct(s) => {
                        s.publish(&self.host, path, None, op, journal).await?
                    }
                    Replacement::Manifest(s) => {
                        s.publish(&self.host, path, None, op, journal).await?
                    }
                    Replacement::Whole(s) => s.publish(&self.host, path, None, op, journal).await?,
                };
                Ok(created && self.verified_install(&row, path).await?)
            })
            .await?;
        if !applied {
            return Ok(Action::Defer);
        }
        self.admit(path, false).await?;
        self.persist(Some(intent), installed(row)).await?;
        Ok(Action::Done)
    }
}
