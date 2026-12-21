//! After a crash a second save can precede the install journal commit.
//! Only an unambiguous append may turn that journal into a new local edit.
use super::*;

impl Target {
    // Only a clean, same-path replacement can be completed from an append.
    // Creates, moves and unrelated remote heads have no such ownership proof.
    fn interrupted_note(&self, state: &StateRow) -> Option<Block> {
        let Payload::Direct(block) = self.payload else {
            return None;
        };
        let local = state.local.as_ref()?;
        let base = &state.base;
        // A shorter revision may have removed a suffix the local editor
        // was still changing. A prefix match cannot resolve that conflict.
        if self.length() < base.v3.as_ref()?.length? {
            return None;
        }
        (state.remote.as_ref() == Some(&self.row)
            && base.revision < self.row.revision
            && state.dirty.is_none()
            && !base.deleted
            && !local.deleted
            && base.hash.is_some()
            && local.v3 == base.v3
            && local.hash == base.hash
            && base.path == self.row.path
            && local.path == self.row.path
            && block.length > 0
            && rules::is_markdown(&self.path))
        .then_some(block)
    }
}

fn verified_append(body: &[u8], block: Block) -> Option<FileDigest> {
    let split = block.length as usize;
    if body.len() <= split
        || !std::str::from_utf8(body).ok()?.is_char_boundary(split)
        || FileDigest::of(&body[..split]) != block.file()
    {
        return None;
    }
    Some(FileDigest::of(body))
}

impl<H: Host, T: Tables<Error: Into<H::Error>>> Blocks<'_, H, T> {
    pub(super) async fn recover_append(
        &self,
        journal: StateRow,
        target: Target,
        cost: pricing::DownloadCost,
    ) -> Result<Installation, H::Error> {
        let path = &target.path;
        let Some(block) = target.interrupted_note(&journal) else {
            return Ok(Installation::Deferred);
        };
        if self.host.config_path(path)? != rules::ConfigPath::Ordinary {
            return Ok(Installation::Deferred);
        }
        self.admit(path, true).await?;
        let Some(size) = self.host.verification_size(path).await? else {
            return Ok(Installation::Deferred);
        };
        // Stay within the original grant while holding the path lock. A
        // snapshot and its UTF-8 copy must both fit, even after a large save.
        if size <= target.length()
            || size > sync_content::v3::MAX_BLOCK as u64
            || self.move_cost(size).is_none_or(|bytes| bytes > cost.bytes)
        {
            return Ok(Installation::Deferred);
        }
        let file = self
            .stage(ResourceStage::ReadAndHash, async {
                let hold = self.grant()?.hold(size)?;
                let bytes = match self.host.snapshot(path, size, hold).await {
                    Ok(bytes) => bytes,
                    Err(e) if self.host.deferred_snapshot(&e) => return Ok(None),
                    Err(e) => return Err(e),
                };
                if bytes.len() as u64 != size {
                    return Ok(None);
                }
                Ok(verified_append(&bytes.to_vec(), block))
            })
            .await?;
        let Some(file) = file else {
            return Ok(Installation::Deferred);
        };
        // Advance the base and queue the save in one conditional transaction.
        // Never re-publish the download over the user's bytes.
        self.finish_ack(
            journal,
            target.row,
            target.revision.entry_id,
            (digest(&file.sha256), file.length),
            true,
        )
        .await?;
        Ok(Installation::Applied)
    }
}
