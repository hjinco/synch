//! A moved conflict publishes the replacement and the copy before
//! committing their identities. A save can extend that replacement first.
use super::*;

impl<H: Host, T: Tables<Error: Into<H::Error>>, S: PullStore<Error = H::Error>> Queue<'_, H, T, S> {
    // Keep ordinary replay for an unchanged replacement, an ambiguous
    // save or a copy that can no longer be verified.
    pub(super) async fn recover_copy_append(
        &self,
        state: &StateRow,
        entry: Id,
        paths: &[&str],
        copy: &str,
        previous: FileDigest,
    ) -> Result<(), H::Error> {
        let blocks = &self.blocks;
        let (Some(old), Some(source)) = (
            &state.remote,
            state.local.as_ref().and_then(|r| r.live_path()),
        ) else {
            return Ok(());
        };
        let (Some(target), Some(hash), Some(length)) = (
            old.path.as_deref(),
            old.hash.as_deref(),
            old.v3.as_ref().and_then(|v| v.length),
        ) else {
            return Ok(());
        };
        if length == 0 || length >= sync_content::v3::MAX_BLOCK as u64 {
            return Ok(());
        }
        let incoming = FileDigest {
            length,
            sha256: crate::execution::mutation::parse_digest(hash).map_err(H::invalid)?,
        };
        // A new draft may occupy the remote name. Only inspect that name
        // on behalf of this entry after checking both indexes.
        let owner = blocks.ownership(entry, paths).await?;
        if owner.state.as_ref() != Some(state) || !owner.permits(&[source, copy]) {
            return Ok(());
        }
        blocks.admit(source, Direction::Download).await?;
        let path = if old.path == state.base.path && blocks.host.writer().exists(source).await? {
            source
        } else {
            target
        };
        if !owner.permits(&[path]) {
            return Ok(());
        }
        let Some(size) = blocks.append_size(path, length).await? else {
            return Ok(());
        };
        let limit = size.max(previous.length);
        let Some(bytes) = blocks.move_cost(limit) else {
            return Ok(());
        };
        let mut attempt = blocks
            .reserved(
                path,
                bytes,
                Purpose::Other,
                stages::OperationKind::Metadata(Direction::Download),
            )
            .await?;
        attempt.host.limit_verification(limit);
        let id = attempt.host.uuid()?;
        let resources = Resources {
            entries: vec![state.entry_id.clone(), id.to_string()],
            paths: paths.iter().map(|p| p.to_string()).collect(),
        };
        let _guard = blocks.coordinator.acquire(&resources, &[]).await.unwrap();
        self.check()?;
        for name in paths {
            attempt.admit(name, Direction::Download).await?;
        }
        let owner = attempt.ownership(entry, paths).await?;
        let writer = attempt.host.writer();
        if owner.state.as_ref() != Some(state)
            || !owner.permits(&[source, path, copy])
            || !writer.exists(path).await?
            || !writer.exists(copy).await?
            || path != source && writer.exists(source).await?
            || path != target && !owner.recreated_source() && writer.exists(target).await?
        {
            return Ok(());
        }
        let Some(file) = attempt
            .read_append(path, size, incoming, bytes, None)
            .await?
        else {
            return Ok(());
        };
        let mut next = installed(old.clone());
        attempt.draft_edit(&mut next, entry, path, file).await?;
        let Some(draft) = attempt
            .copy_draft(id, copy, &digest(&previous.sha256), previous.length, true)
            .await?
        else {
            return Ok(());
        };
        attempt.admit(path, Direction::Upload).await?;
        self.check()?;
        attempt
            .commit_move(
                PushWrite::observed(Some(state.clone()), next, false).queue_block(),
                Some(draft),
            )
            .await
    }
}
