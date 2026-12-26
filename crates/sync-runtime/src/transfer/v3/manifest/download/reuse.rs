//! Same-offset candidates for a conditional replacement. Only an
//! authenticated target descriptor can authorize skipping an object GET.
use super::*;

pub(super) enum LocalBlocks<B> {
    None,
    Snapshot(Charged<B>),
    Ranges(u64),
}

impl<H: Host, T: Tables<Error: Into<H::Error>>> Blocks<'_, H, T> {
    pub(super) async fn download_base(
        &self,
        target: &Target,
        previous: Option<u64>,
    ) -> Result<(String, LocalBlocks<H::Bytes>), H::Error> {
        let path = &target.path;
        let mut base = LocalBlocks::None;
        if matches!(target.payload, Payload::Manifest(_))
            && let Some(old) = previous
        {
            match self.host.reader() {
                Some(Reader::Ranges) => base = LocalBlocks::Ranges(old),
                // Only retain a snapshot when it fits beside the assembly
                // and all block copies in the existing replacement grant.
                Some(Reader::Snapshot { .. })
                    if target
                        .buffered_peak(None)
                        .zip(target.buffered_peak(previous))
                        .is_some_and(|(transfer, peak)| transfer.saturating_add(old) <= peak) =>
                {
                    let (hash, bytes) = self.host.hashed_snapshot(path).await?;
                    if bytes.capacity_bytes() <= old {
                        base = LocalBlocks::Snapshot(self.grant()?.track(bytes)?);
                    }
                    return Ok((hash, base));
                }
                _ => {}
            }
        }
        Ok((self.host.local_hash(path).await?, base))
    }
}

impl<B: Bytes + 'static> LocalBlocks<B> {
    pub(super) async fn read<H: Host<Bytes = B>, T: Tables<Error: Into<H::Error>>>(
        &self,
        lane: &Blocks<'_, H, T>,
        path: &str,
        offset: u64,
        block: Block,
    ) -> Result<Option<Charged<B>>, H::Error> {
        let len = u64::from(block.length);
        let end = offset + len;
        let candidate = match self {
            Self::Snapshot(bytes) if end <= bytes.len() as u64 => lane
                .grant()?
                .allocate(len, || Ok(bytes.copy_range(offset as usize, len as usize)))?,
            Self::Ranges(length) if end <= *length => {
                lane.admit(path, Direction::Download).await?;
                let Some(bytes) = lane
                    .stage(
                        ResourceStage::Disk,
                        lane.host.local_range(path, offset, block.length),
                    )
                    .await?
                else {
                    return Ok(None);
                };
                lane.grant()?.track(bytes)?
            }
            _ => return Ok(None),
        };
        // Hash the independent copy, never a mutable view into a host buffer.
        lane.stage(ResourceStage::Cpu, async {
            Ok((FileDigest::from_buffer(&*candidate) == block.file()).then_some(candidate))
        })
        .await
    }
}
