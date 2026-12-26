//! Distinguish a move of the original edit from a completed merge
//! when a restart loses the conditional write's acknowledgement.
use super::*;
use crate::execution::selection::PathFilter;

use sync_core::planner::{
    Planner,
    recovery::merge::{Resume, Saved},
};

impl<H: Host, T: Tables<Error: Into<H::Error>>> Blocks<'_, H, T> {
    // Under the original, current and incoming path locks, journal a
    // new destination only when it cannot displace the unrelated file.
    pub(in super::super) async fn can_retarget_published(
        &self,
        base: Option<&str>,
        name: &str,
        head: &RemoteRow,
    ) -> Result<bool, H::Error> {
        if head.deleted {
            return Ok(true);
        }
        let (Some(original), Some(target)) = (base, head.path.as_deref()) else {
            return Ok(false);
        };
        Ok(
            rules::path_alias_key(target) != rules::path_alias_key(original)
                && (target == name || !self.host.writer().exists(target).await?),
        )
    }

    pub(in super::super) async fn recover_merge_move(
        &self,
        state: &StateRow,
        entry: Id,
        path: &str,
        length: u64,
        paths: &[&str],
        published_head: Option<&RemoteRow>,
    ) -> Result<Option<StateRow>, H::Error> {
        let (Some(local), Some(base)) = (state.local.as_ref(), state.base.path.as_deref()) else {
            return Ok(None);
        };
        let (Some(from), Some(hash), Some(strategy)) = (
            local.live_path(),
            local.hash.as_ref(),
            crate::conflict::merge_for_text_writer(path),
        ) else {
            return Ok(None);
        };
        // A merge aimed at the base keeps the local name. Neither the
        // original name nor an alias of the source can prove a move.
        let target = rules::path_alias_key(path);
        if rules::path_alias_key(base) == target
            || rules::path_alias_key(from) == target
                && (from != path || state.merge_output().is_none())
            || [from, base]
                .into_iter()
                .any(|p| rules::merge_strategy(p) != Some(strategy))
            || !state.dirty.as_ref().is_some_and(|p| p.queued_block())
            || !self.host.fits_verification(path).await?
            || self
                .stage(ResourceStage::ReadAndHash, self.host.local_digest(path))
                .await?
                != (hash.clone(), length)
        {
            return Ok(None);
        }
        if from == path {
            // No path changes. Keep the mutation and its conflict name:
            // the current policy may not use that name, or may exclude it.
            self.admit(path, Direction::Upload).await?;
            if !self.still_owns_files(state, paths, &[path]).await? {
                return Ok(None);
            }
            return self
                .advance(PushWrite::queued_edit(state.clone(), state.clone().into()))
                .await
                .map(Some);
        }
        let file = FileDigest {
            length,
            sha256: crate::execution::mutation::parse_digest(hash).map_err(H::invalid)?,
        };
        let mut aligned = installed(revision::from_base(&state.base));
        if let Some(head) = published_head {
            if !self.can_retarget_published(Some(base), path, head).await? {
                return Ok(None);
            }
            aligned.remote = Some(head.clone());
        }
        self.draft_edit(&mut aligned, entry, path, file).await?;
        self.admit(path, Direction::Upload).await?;
        if !self.still_owns_files(state, paths, &[from, path]).await?
            || self.host.writer().exists(from).await?
        {
            return Ok(None);
        }
        self.advance(PushWrite::queued_edit(state.clone(), aligned))
            .await
            .map(Some)
    }
}

impl<H: Host, T: Tables<Error: Into<H::Error>>, S: SessionStore<Error = H::Error>>
    Queue<'_, H, T, S>
{
    // A clean merge can lose its retained base after the move and before
    // the conditional replacement. Preserve the verified preimage at the
    // live name before choosing a conflict copy, clearing any abandoned
    // output marker in the same transaction.
    pub(in super::super) async fn align_before_conflict(
        &self,
        state: &StateRow,
        head: &RemoteRow,
        names: [&str; 3],
        copy: &str,
    ) -> Result<Option<StateRow>, H::Error> {
        let [base, source, path] = names;
        if source != path && self.excluded(copy).await? {
            return Ok(None);
        }
        let blocks = &self.blocks;
        let Some(length) = state.local.as_ref().and_then(pricing::previous_length) else {
            return Ok(None);
        };
        let Some(bytes) = blocks.move_cost(length) else {
            return Ok(None);
        };
        let mut attempt = blocks
            .reserved(
                path,
                bytes,
                Purpose::Other,
                stages::OperationKind::Metadata(Direction::Download),
            )
            .await?;
        attempt.host.limit_verification(length);
        let all = [base, source, path, copy];
        let paths = if source == path { &all[..3] } else { &all[..] };
        let resources = Resources {
            entries: vec![state.entry_id.clone()],
            paths: paths.iter().map(|p| p.to_string()).collect(),
        };
        let _guard = blocks.coordinator.acquire(&resources, &[]).await.unwrap();
        self.check()?;
        for name in paths {
            attempt.admit(name, Direction::Download).await?;
        }
        let entry = state.entry_id.parse().map_err(H::invalid)?;
        let owner = attempt.ownership(entry, paths).await?;
        let writer = attempt.host.writer();
        if owner.state.as_ref() != Some(state)
            || !owner.permits(&paths[1..])
            || !writer.exists(path).await?
            || source != path && (writer.exists(source).await? || writer.exists(copy).await?)
        {
            return Ok(None);
        }
        attempt
            .recover_merge_move(
                state,
                entry,
                path,
                length,
                paths,
                owner.published_source().then_some(head),
            )
            .await
    }

    pub(in super::super) async fn recover_merge_output(
        &self,
        state: &StateRow,
        head: &RemoteRow,
        (hash, length, different_prefix): (&str, u64, bool),
        before_exchange: bool,
    ) -> Result<Option<StateRow>, H::Error> {
        let blocks = &self.blocks;
        let (Some(old), Some(local), Some(base)) =
            (&state.remote, &state.local, state.base.path.as_deref())
        else {
            return Ok(None);
        };
        let (Some(path), Some(source), Some(previous)) = (
            old.path.as_deref(),
            local.live_path(),
            pricing::previous_length(local),
        ) else {
            return Ok(None);
        };
        if old.revision > head.revision || old.revision == head.revision && old != head {
            return Ok(None);
        }
        let append = blocks.append_size(path, length.min(previous)).await?;
        let limit = length.max(previous).max(append.unwrap_or_default());
        let Some(bytes) = blocks.move_cost(limit) else {
            return Ok(None);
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
        let paths = [base, source, path];
        let resources = Resources {
            entries: vec![state.entry_id.clone()],
            paths: paths.iter().map(|p| p.to_string()).collect(),
        };
        let _guard = blocks.coordinator.acquire(&resources, &[]).await.unwrap();
        self.check()?;
        for name in paths {
            attempt.admit(name, Direction::Download).await?;
        }
        let host = &attempt.host;
        let entry = state.entry_id.parse().map_err(H::invalid)?;
        let owner = attempt.ownership(entry, &paths).await?;
        attempt.check_generation()?;
        if owner.state.as_ref() != Some(state)
            || !owner.permits(&[source, path])
            || source != path && host.writer().exists(source).await?
            || !host.writer().exists(path).await?
            || !host.fits_verification(path).await?
        {
            return Ok(None);
        }
        let output = FileDigest {
            length,
            sha256: crate::execution::mutation::parse_digest(hash).map_err(H::invalid)?,
        };
        let saved = if let Some(size) = append {
            let Some(hash) = local.hash.as_deref() else {
                return Ok(None);
            };
            let edit = FileDigest {
                length: previous,
                sha256: crate::execution::mutation::parse_digest(hash).map_err(H::invalid)?,
            };
            attempt
                .inspect_note(path, size, bytes, |body| {
                    Planner::saved_merge(
                        body.len() as u64,
                        (previous, edit),
                        (length, output),
                        different_prefix,
                        || FileDigest::of(body),
                        |prefix| download::verified_append(body, prefix),
                    )
                })
                .await?
        } else {
            let (actual, size) = attempt
                .stage(ResourceStage::ReadAndHash, host.local_digest(path))
                .await?;
            Saved::exact(
                output,
                size == length && actual == hash,
                size == previous && Some(&actual) == local.hash.as_ref(),
            )
        };
        if blocks.coordinator.recovery_pending(&state.entry_id) {
            return Ok(None);
        }
        let Some(saved) = saved else { return Ok(None) };
        let resume = if before_exchange {
            saved.before_exchange()
        } else {
            saved.resume(
                owner.published_source(),
                source != path,
                self.store.deferred(),
            )
        };
        let file = match resume {
            Resume::Defer => return Ok(None),
            Resume::KeepJournal => return Ok(Some(state.clone())),
            Resume::Redraft { edit, restore_base } => {
                let mut next: StateInput = state.clone().into();
                if restore_base {
                    next.remote = Some(revision::from_base(&state.base));
                }
                if let Some(file) = edit {
                    attempt.draft_edit(&mut next, entry, path, file).await?;
                }
                attempt.admit(path, Direction::Upload).await?;
                self.check()?;
                return attempt
                    .advance(PushWrite::queued_edit(state.clone(), next))
                    .await
                    .map(Some);
            }
            Resume::Complete(file) => file,
        };
        let mut next = installed(old.clone());
        let dirty = old.hash.as_ref() != Some(&digest(&file.sha256));
        if dirty {
            attempt.draft_edit(&mut next, entry, path, file).await?;
        }
        attempt.admit(path, Direction::Upload).await?;
        self.check()?;
        let write = PushWrite::observed(Some(state.clone()), next, false);
        attempt
            .write_block(if dirty { write.queue_block() } else { write })
            .await?;
        Ok(store::by_id(blocks.tables, &state.entry_id)
            .await
            .map_err(Into::into)?
            .map(|r| r.state())
            .filter(|s| {
                s.base.revision == old.revision
                    && s.remote_matches_live_v3_base()
                    && s.keys_available(blocks.version)
            }))
    }
}
