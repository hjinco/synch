//! After a crash a second save can precede the install journal commit.
//! Only an unambiguous append may turn that journal into a new local edit.
use super::*;

pub(in crate::transfer::v3) struct Append<'a> {
    journal: &'a StateRow,
    row: &'a RemoteRow,
    path: &'a str,
    installed: FileDigest,
    pub size: u64,
}

pub(in crate::transfer::v3) fn interrupted_note(
    state: &StateRow,
    row: &RemoteRow,
) -> Option<FileDigest> {
    let base = &state.base;
    let info = row.v3.as_ref()?;
    let length = info.length?;
    // A conflict copy can already have its own identity. The journal then
    // retains the installed base and a vacancy at the same path. Never
    // adopt an untracked create, a move or a shorter replacement.
    if state.remote.as_ref() != Some(row)
        || base.revision == 0
        || base.revision >= row.revision
        || base.deleted
        || row.deleted
        || base.hash.is_none()
        || base.path != row.path
        || state.dirty.is_some()
        || state.local.as_ref().is_some_and(|local| {
            local.deleted
                || local.path != base.path
                || local.v3 != base.v3
                || local.hash != base.hash
        })
        || !matches!(info.content_ref, Some(ContentRef::Block(_)))
        || length == 0
        || length < base.v3.as_ref()?.length?
    {
        return None;
    }
    Some(FileDigest {
        length,
        sha256: crate::execution::mutation::parse_digest(row.hash.as_deref()?).ok()?,
    })
}

pub(in crate::transfer::v3) fn verified_append(
    body: &[u8],
    installed: FileDigest,
) -> Option<FileDigest> {
    let split = installed.length as usize;
    if body.len() <= split
        || !std::str::from_utf8(body).ok()?.is_char_boundary(split)
        || FileDigest::of(&body[..split]) != installed
    {
        return None;
    }
    Some(FileDigest::of(body))
}

impl<H: Host, T: Tables<Error: Into<H::Error>>> Blocks<'_, H, T> {
    pub(in crate::transfer::v3) async fn pending_append<'a>(
        &self,
        journal: &'a StateRow,
        row: &'a RemoteRow,
    ) -> Result<Option<Append<'a>>, H::Error> {
        let (Some(path), Some(installed)) = (row.path.as_deref(), interrupted_note(journal, row))
        else {
            return Ok(None);
        };
        let Some(size) = self.append_size(path, installed.length).await? else {
            return Ok(None);
        };
        Ok(Some(Append {
            journal,
            row,
            path,
            installed,
            size,
        }))
    }

    pub(in crate::transfer::v3) async fn append_size(
        &self,
        path: &str,
        length: u64,
    ) -> Result<Option<u64>, H::Error> {
        if !rules::is_markdown(path) || self.host.config_path(path)? != rules::ConfigPath::Ordinary
        {
            return Ok(None);
        }
        self.admit(path, Direction::Download).await?;
        let Some(size) = self.host.verification_size(path).await? else {
            return Ok(None);
        };
        if size <= length || size > sync_content::v3::MAX_BLOCK as u64 {
            return Ok(None);
        }
        Ok(Some(size))
    }

    pub(super) async fn recover_append(
        &self,
        journal: StateRow,
        target: &Target,
        cost: pricing::DownloadCost,
    ) -> Result<Installation, H::Error> {
        let Some(note) = self.pending_append(&journal, &target.row).await? else {
            return Ok(Installation::Deferred);
        };
        if !self
            .apply_append(note, target.revision.entry_id, cost.bytes)
            .await?
        {
            return Ok(Installation::Deferred);
        }
        Ok(Installation::Applied)
    }

    // The caller has locked the entry and its paths, checked ownership and
    // priced the snapshot. The size observed before admission can be stale.
    pub(in crate::transfer::v3) async fn apply_append(
        &self,
        note: Append<'_>,
        entry: Id,
        reserved: u64,
    ) -> Result<bool, H::Error> {
        let Append {
            journal,
            row,
            path,
            installed,
            size,
        } = note;
        let file = self
            .read_append(path, size, installed, reserved, None)
            .await?;
        let Some(file) = file else {
            return Ok(false);
        };
        if self.coordinator.recovery_pending(&journal.entry_id) {
            return Ok(false);
        }
        // Advance the base and queue the save in one conditional transaction.
        // Never re-publish the download over the user's bytes.
        self.finish_ack(
            journal.clone(),
            row.clone(),
            entry,
            (digest(&file.sha256), file.length),
            Direction::Upload,
        )
        .await?;
        Ok(true)
    }

    pub(in crate::transfer::v3) async fn read_append(
        &self,
        path: &str,
        size: u64,
        installed: FileDigest,
        reserved: u64,
        incoming: Option<FileDigest>,
    ) -> Result<Option<FileDigest>, H::Error> {
        self.inspect_note(path, size, reserved, |body| {
            // The remote edit may itself extend the old note. A full
            // incoming prefix belongs to normal install acknowledgement.
            if let Some(other) = incoming
                && (size < other.length || FileDigest::of(&body[..other.length as usize]) == other)
            {
                return None;
            }
            verified_append(body, installed)
        })
        .await
    }

    pub(in crate::transfer::v3) async fn inspect_note<R>(
        &self,
        path: &str,
        size: u64,
        reserved: u64,
        inspect: impl FnOnce(&[u8]) -> Option<R>,
    ) -> Result<Option<R>, H::Error> {
        if self
            .move_cost(size)
            .is_none_or(|cost| cost.bytes > reserved)
        {
            return Ok(None);
        }
        self.admit(path, Direction::Upload).await?;
        self.stage(ResourceStage::ReadAndHash, async {
            let hold = self.grant()?.hold(size)?;
            let bytes = match self.host.snapshot(path, size, hold).await {
                Ok(bytes) => bytes,
                Err(e) if self.host.deferred_snapshot(&e) => return Ok(None),
                Err(e) => return Err(e),
            };
            if bytes.len() as u64 != size {
                return Ok(None);
            }
            Ok(inspect(&bytes.to_vec()))
        })
        .await
    }
}
