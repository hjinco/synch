//! Read-only consumers share the transfer decoders. No installation or cursor
//! write is permitted, even when the caller requests an older path.
use super::*;
use crate::history::{self, Version};

impl<H: Host, T: Tables<Error: Into<H::Error>>> Blocks<'_, H, T> {
    pub(super) async fn find_version(
        &self,
        entry: Id,
        matches: impl Fn(&Version) -> bool,
        check: impl Fn() -> Result<(), H::Error>,
    ) -> Result<Option<Version>, H::Error> {
        let id = entry.to_string();
        history::find_version(matches, async |before, limit| {
            check()?;
            let request = history::Page::request(&id, before, limit);
            let page = self
                .stage(ResourceStage::Http, self.host.versions(&request))
                .await?;
            if let Some(page) = &page
                && (page.validate(&id, before).is_err()
                    || page.versions.len() > limit as usize
                    || page.has_more != page.next_before.is_some())
            {
                return Err(H::invalid("Invalid version history"));
            }
            Ok(page)
        })
        .await
    }

    pub(super) async fn preview<R>(
        &self,
        remote: Remote,
        consume: impl FnOnce(String, Vec<u8>) -> Result<R, H::Error>,
    ) -> Result<R, H::Error> {
        let target = self.authenticate(&remote).await?;
        let path = &target.path;
        self.admit(path, Direction::Download).await?;
        // Materialization, host copy and UTF-16 decoding must all fit. A
        // preview is optional and must not force an exclusive overage.
        let peak = target
            .buffered_peak(None)
            .map(|cost| (cost + target.length()).max(4 * target.length()))
            .filter(|cost| self.host.budget().fits_bulk(*cost))
            .ok_or_else(|| H::invalid("Version preview exceeds the memory budget"))?;
        let attempt = self
            .reserved(
                path,
                peak,
                Purpose::Other,
                stages::OperationKind::Download {
                    manifest: matches!(target.payload, Payload::Manifest(_)),
                    snapshot: false,
                },
            )
            .await?;
        let bytes = Box::pin(attempt.verified_bytes(&remote, &target)).await?;
        attempt.admit(path, Direction::Download).await?;
        consume(target.path, bytes)
    }

    /// The caller prices a complete retained copy in addition to transfer
    /// scratch. Never expose a partially authenticated page or legacy stage.
    pub(super) async fn verified_bytes(
        &self,
        remote: &Remote,
        target: &Target,
    ) -> Result<Vec<u8>, H::Error> {
        let path = &target.path;
        self.admit(path, Direction::Download).await?;
        let length = usize::try_from(target.length()).map_err(|_| H::buffer_unavailable())?;
        let mut bytes = Vec::new();
        bytes
            .try_reserve_exact(length)
            .map_err(|_| H::buffer_unavailable())?;
        let mut append = |part: &[u8]| {
            if part.len() > length - bytes.len() {
                return Err(H::invalid("Oversized verified content"));
            }
            bytes.extend_from_slice(part);
            Ok(())
        };
        match target.payload {
            Payload::Direct(block) => {
                let content = self.fetch(remote, path, block).await?;
                bytes.resize(length, 0);
                content.bytes().read(0, &mut bytes);
            }
            Payload::Whole(object) => {
                let (stage, _) = self.fetch_whole(object, path, WholeUse::History).await?;
                self.stage(ResourceStage::Disk, stage.visit(&mut append))
                    .await?;
            }
            Payload::Manifest(file) => {
                let buffer = manifest::BufferedDownload::new::<H>(self.grant()?, file)?;
                let verified = self.download_manifest(remote, path, file, buffer).await?;
                <manifest::BufferedDownload<H::Bytes> as WholeStage<H>>::visit(
                    verified,
                    &mut append,
                )
                .await?;
            }
        }
        self.check(path, Direction::Download)?;
        if bytes.len() != length {
            return Err(H::invalid("Incomplete verified content"));
        }
        Ok(bytes)
    }
}
