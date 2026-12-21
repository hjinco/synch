use super::dispatch::{BeforeRefresh, Decision};
use super::receipt::Receipt;
use super::*;
use crate::{
    application::pull::PullStore,
    pull::{Marker, PathFilter},
};

impl<H: Host, T: Tables<Error: Into<H::Error>>, S: PullStore<Error = H::Error>> Queue<'_, H, T, S> {
    async fn protect_dispatch(
        &self,
        replay: &mut selection::Replay,
        entry: Id,
        path: &str,
        revision: u64,
    ) -> Result<(), H::Error> {
        self.check()?;
        if !replay.protected(entry, path, revision) {
            let marker = Marker {
                entry_id: entry.to_string(),
                path: path.to_owned(),
                revision,
            };
            self.store
                .save_selection(std::slice::from_ref(&marker))
                .await?;
            replay.protect(entry, marker);
        }
        self.selection.remember(true);
        Ok(())
    }

    // The incoming revision has already been authenticated. Resolve an
    // outstanding dispatch before choosing which bytes to merge or preserve.
    pub(super) async fn reconcile_dispatch(
        &self,
        record: &store::Record,
        row: &RemoteRow,
        envelope: &str,
        replay: &mut selection::Replay,
    ) -> Result<bool, H::Error> {
        let mut state = record.state();
        let decision = dispatch::decide(&state, self.blocks.vault, row, envelope, |id| {
            replay.marked(id)
        })
        .map_err(H::invalid)?;
        let (entry, path, before) = match decision {
            Decision::Continue => {
                if record.has_pending_install()
                    && let Some((path, copy, source)) = interrupted_conflict(&state, row)
                {
                    let entry = state.entry_id.parse().map_err(H::invalid)?;
                    // A later rename also reserves its destination against new creates,
                    // including across a restart before the refreshed draft is applied.
                    let claimed = if row.deleted {
                        path
                    } else {
                        row.path
                            .as_deref()
                            .ok_or_else(|| H::invalid("Missing pending path"))?
                    };
                    self.protect_dispatch(replay, entry, claimed, row.revision)
                        .await?;
                    if !state.keys_available(self.blocks.version) || self.excluded(&copy).await? {
                        return Ok(false);
                    }
                    self.refresh_conflict(&state, entry, path, &copy, source)
                        .await?;
                }
                return Ok(true);
            }
            Decision::Defer => return Ok(false),
            Decision::Upgrade { entry } => {
                // Either a retained reply or the converted draft can be persisted
                // before installation. Protect the head even behind the cursor.
                let path = row
                    .path
                    .as_deref()
                    .ok_or_else(|| H::invalid("Missing pending path"))?;
                self.protect_dispatch(replay, entry, path, row.revision)
                    .await?;
                return Ok(matches!(
                    self.legacy_outcome(&state, Some((row, envelope))).await?,
                    upgrade::Outcome::Accepted | upgrade::Outcome::Converted(_)
                ));
            }
            Decision::Refresh {
                entry,
                path,
                before,
            } => (entry, path, before),
        };
        let mut resources = Resources {
            entries: vec![state.entry_id.clone()],
            paths: vec![path.clone()],
        };
        if let Some(base) = state.base.path.as_ref().filter(|base| **base != path) {
            resources.paths.push(base.clone());
        }
        if before != BeforeRefresh::Queued {
            // Remember the authenticated head before retrying the receipt or
            // releasing the old journal. Successful application clears it.
            self.protect_dispatch(replay, entry, &path, row.revision)
                .await?;
            if before == BeforeRefresh::RecoverReceipt {
                match self
                    .blocks
                    .recover_receipt(&state, &path, &resources)
                    .await?
                {
                    Receipt::Accepted => return Ok(true),
                    Receipt::Deferred => return Ok(false),
                    Receipt::Rejected => {}
                }
            }
            self.check()?;
            self.blocks.reopen_dispatch(&state).await?;
            state.dirty.as_mut().unwrap().reopen();
        }
        self.blocks.admit(&path, false).await?;
        self.blocks.refresh_edit(state, &path, resources).await?;
        Ok(true)
    }

    // A same-path conflict records the head before moving the queued
    // source. The replacement cannot be published until the copy and the
    // vacancy are committed together. Keep that head while refreshing
    // a verified append, so a restart cannot publish against a stale base.
    async fn refresh_conflict(
        &self,
        state: &StateRow,
        entry: Id,
        path: &str,
        copy: &str,
        source: FileDigest,
    ) -> Result<(), H::Error> {
        let blocks = &self.blocks;
        let Some(size) = blocks.append_size(path, source.length).await? else {
            return Ok(());
        };
        let Some(bytes) = blocks.move_cost(size) else {
            return Ok(());
        };
        let mut attempt = blocks
            .reserved(
                path,
                bytes,
                Purpose::Other,
                stages::OperationKind::Metadata { upload: false },
            )
            .await?;
        attempt.host.limit_verification(size);
        let resources = Resources {
            entries: vec![state.entry_id.clone()],
            paths: vec![path.into(), copy.into()],
        };
        let _guard = blocks.coordinator.acquire(&resources, &[]).await.unwrap();
        self.check()?;
        attempt.admit(path, false).await?;
        attempt.admit(copy, false).await?;
        if !attempt.still_owned(state, &[path, copy]).await?
            || !attempt.host.writer().exists(path).await?
            || attempt.host.writer().exists(copy).await?
        {
            return Ok(());
        }
        let Some(file) = attempt.read_append(path, size, source, bytes).await? else {
            return Ok(());
        };
        let mut next = state.clone().into();
        attempt.draft_edit(&mut next, entry, path, file).await?;
        attempt.admit(path, true).await?;
        attempt
            .write_block(PushWrite::observed(Some(state.clone()), next, false).queue_block())
            .await
    }
}

fn interrupted_conflict<'a>(
    state: &'a StateRow,
    head: &RemoteRow,
) -> Option<(&'a str, String, FileDigest)> {
    let pending = state.dirty.as_ref()?;
    let old = state.remote.as_ref()?;
    let local = state.local.as_ref()?;
    let path = local.live_path()?;
    let info = local.v3.as_ref()?;
    let length = info.length?;
    if state.base.deleted
        || state.base.revision == 0
        || state.base.v3.is_none()
        || old.deleted
        || old.v3.is_none()
        || old.revision <= state.base.revision
        || old.revision > head.revision
        || old.revision == head.revision && old != head
        || old.path != local.path
        || state.base.path != local.path
        || old.hash == local.hash
        || !pending.queued_block()
        || pending.blocked.is_some()
        || !pending.matches_v3_edit(local, &state.base)
        || !matches!(info.content_ref, Some(ContentRef::Block(_)))
        || length == 0
    {
        return None;
    }
    let source = FileDigest {
        length,
        sha256: crate::mutation::parse_digest(local.hash.as_deref()?).ok()?,
    };
    Some((path, state.conflict_path_for(old)?, source))
}
