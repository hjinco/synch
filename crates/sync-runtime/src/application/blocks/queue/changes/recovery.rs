//! A newer head can make the journaled payload unavailable. Establish
//! what actually reached the vault before planning against the new head.
use super::*;

impl<H: Host, T: Tables<Error: Into<H::Error>>, S: PullStore<Error = H::Error>> Queue<'_, H, T, S> {
    pub(super) async fn recover_install(
        &self,
        state: &StateRow,
        old: &RemoteRow,
        head: &RemoteRow,
    ) -> Result<bool, H::Error> {
        let blocks = &self.blocks;
        let host = &blocks.host;
        let Some(path) = old.path.as_deref() else {
            return Ok(false);
        };
        let config_delete = old.deleted
            && state.base.path.as_deref() == Some(path)
            && host.config_path(path)? == rules::ConfigPath::Enabled;
        let plan = plan_change(state, old, path, &Incoming::Recorded, config_delete)
            .map_err(H::invalid)?;
        if matches!(plan, Plan::Finish(Action::Defer)) {
            return Ok(false);
        }
        let local = state.local.as_ref().filter(|r| !r.deleted);
        let source = local.and_then(|r| r.path.as_deref());
        let base = state.base.path.as_deref();
        let keep_name = matches!(plan, Plan::ReplaceMoved) && base == Some(path) && source != base;
        let destination = if keep_name {
            source.unwrap_or(path)
        } else {
            path
        };
        let candidate = match &plan {
            Plan::Conflict(name) => Some(name.as_str()),
            _ => None,
        };
        let mut paths: Vec<_> = [
            source,
            (!old.deleted).then_some(path),
            candidate,
            head.path.as_deref().filter(|_| !head.deleted),
        ]
        .into_iter()
        .flatten()
        .collect();
        // A durable vacancy released the source. Keep its exact lookup
        // if either destination could still refer to it on this device.
        if let Some(base) = base
            && (state.local.is_some() || state.dirty.is_some() || {
                let key = rules::path_alias_key(base);
                paths.iter().any(|p| rules::path_alias_key(p) == key)
            })
        {
            paths.push(base);
        }
        paths.sort_unstable();
        paths.dedup();
        let entry = state.entry_id.parse().map_err(H::invalid)?;
        let copy_id = candidate.map(|_| host.uuid()).transpose()?;
        let resources = Resources {
            entries: std::iter::once(state.entry_id.clone())
                .chain(copy_id.map(|id| id.to_string()))
                .collect(),
            paths: paths.iter().map(|p| p.to_string()).collect(),
        };
        let length = old.v3.as_ref().and_then(|v| v.length).unwrap_or(0);
        let previous = match (local, source) {
            (None, _) => 0,
            (Some(row), Some(name)) => match pricing::previous_length(row) {
                Some(size) => size,
                None => {
                    // Legacy installations can predate size tracking.
                    blocks.admit(name, false).await?;
                    let Some(size) = host.verification_size(name).await? else {
                        return Ok(false);
                    };
                    size
                }
            },
            _ => return Ok(false),
        };
        // The journaled block may no longer be available on the server.
        // Price a possible append before acquiring any grant or path lock.
        let append = if self.read_only {
            None
        } else {
            blocks.pending_append(state, old).await?
        };
        let required = append
            .as_ref()
            .map_or(length.max(previous), |note| note.size);
        let Some(bytes) = blocks.move_cost(required) else {
            return Ok(false);
        };
        {
            let mut attempt = blocks
                .reserved(
                    destination,
                    bytes,
                    Purpose::Other,
                    stages::OperationKind::Metadata { upload: false },
                )
                .await?;
            attempt.host.limit_verification(required);
            let _guard = blocks.coordinator.acquire(&resources, &[]).await.unwrap();
            self.check()?;
            for name in &paths {
                attempt.admit(name, false).await?;
            }
            // A local rename installs and restores only at the moved
            // name. The original path can already hold a separate draft.
            let owner = attempt.ownership(entry, &paths).await?;
            attempt.check_generation()?;
            let moved = [destination];
            let touched = if keep_name { moved.as_slice() } else { &paths };
            if !owner.permits(touched) || owner.state.as_ref() != Some(state) {
                return Ok(false);
            }
            let writer = attempt.host.writer();
            let exists = !old.deleted && writer.exists(destination).await?;
            if let Some(note) = append {
                return if exists {
                    attempt.apply_append(note, entry, bytes).await
                } else {
                    Ok(false)
                };
            }
            let mut present = match source {
                Some(name) => writer.exists(name).await?,
                None => false,
            };
            // A local rename must survive even if the old payload is gone.
            // Reconstitute its verified source, then let the ordinary planner
            // carry the name forward against the authenticated head.
            if keep_name && !present {
                let Some(hash) = local.and_then(|r| r.hash.as_deref()) else {
                    return Ok(false);
                };
                if !attempt.host.writes(destination).rename
                    || !owner.recreated_source() && writer.exists(path).await?
                {
                    return Ok(false);
                }
                let revision = Revision {
                    entry_id: entry,
                    revision: old.revision,
                    op: Operation::Upsert,
                    content_ref: old.v3.as_ref().and_then(|v| v.content_ref),
                };
                let _hold = self.events.hold([destination]);
                attempt.admit(destination, false).await?;
                if !attempt.still_owns_files(state, &paths, touched).await?
                    || !attempt
                        .stage(
                            ResourceStage::ReadAndHash,
                            attempt.host.restore_capture(destination, hash, revision),
                        )
                        .await?
                {
                    return Ok(false);
                }
                present = true;
            }
            if present && source != Some(destination) && exists {
                return Ok(false);
            }
            if present {
                let Some(name) = source else { return Ok(false) };
                return attempt
                    .recover_source(owner, old, name, exists, candidate.zip(copy_id), previous)
                    .await;
            }
            if source.is_none() {
                if exists {
                    if !attempt.matches_incoming(old, destination).await? {
                        return Ok(false);
                    }
                    attempt
                        .persist(Some(state.clone()), installed(old.clone()))
                        .await?;
                    return Ok(true);
                }
                return self.retarget_vacancy(state, head).await;
            }
            // A missing tracked file alone is never evidence of a move.
            if matches!(plan, Plan::Finish(_)) {
                return Ok(false);
            }
            if exists && matches!(plan, Plan::ReplaceMoved | Plan::Conflict(_)) {
                if !attempt.matches_incoming(old, destination).await? {
                    return Ok(false);
                }
                // Finish under the grant that covered the larger of the two
                // files. A subsequent move only reserves the source length.
                if matches!(plan, Plan::ReplaceMoved) {
                    attempt
                        .persist(Some(state.clone()), installed(old.clone()))
                        .await?;
                    return Ok(true);
                }
            }
        }
        // Reuse the exact revision, capture and deterministic conflict
        // name. The regular path takes its own grant and verifies ownership
        // again before recovering the move and committing the copy.
        let revision = Revision {
            entry_id: entry,
            revision: old.revision,
            op: if old.deleted {
                Operation::Delete
            } else {
                Operation::Upsert
            },
            content_ref: old.v3.as_ref().and_then(|v| v.content_ref),
        };
        Ok(matches!(
            Box::pin(self.plan_and_apply(
                state.clone(),
                revision,
                old.clone(),
                "",
                Incoming::Recorded,
            ))
            .await?,
            Action::Done
        ))
    }

    // Called under entry and path locks. A different live destination
    // must also be vacant before it can acquire an installation intent.
    async fn retarget_vacancy(&self, state: &StateRow, head: &RemoteRow) -> Result<bool, H::Error> {
        if !head.deleted {
            let Some(path) = &head.path else {
                return Ok(false);
            };
            if self.blocks.host.writer().exists(path).await? {
                return Ok(false);
            }
        }
        self.blocks
            .persist(Some(state.clone()), resolved(state, head, false))
            .await?;
        Ok(true)
    }
}

impl<H: Host, T: Tables<Error: Into<H::Error>>> Blocks<'_, H, T> {
    // Called with the source, destination and prospective copy locked.
    async fn recover_source(
        &self,
        mut owner: ownership::Ownership,
        old: &RemoteRow,
        name: &str,
        published: bool,
        candidate: Option<(&str, Id)>,
        previous: u64,
    ) -> Result<bool, H::Error> {
        let Some(state) = owner.state.take() else {
            return Ok(false);
        };
        let local = state.local.as_ref();
        if let Some((copy, id)) = candidate
            && self.host.writer().exists(copy).await?
        {
            // Both replicas chose the same new name. The replacement
            // and its copy can both precede the entry transaction.
            if !published
                || state.base.path.as_deref() == Some(name)
                || !self.matches_incoming(old, name).await?
            {
                return Ok(false);
            }
            let Some(hash) = local.and_then(|r| r.hash.as_deref()) else {
                return Ok(false);
            };
            let Some(draft) = self.copy_draft(id, copy, hash, previous, true).await? else {
                return Ok(false);
            };
            self.commit_move(state, installed(old.clone()), Some(draft))
                .await?;
            return Ok(true);
        }
        if !self.host.fits_verification(name).await? {
            return Ok(false);
        }
        let hash = self
            .stage(ResourceStage::ReadAndHash, self.host.local_hash(name))
            .await?;
        if published && old.hash.as_ref() == Some(&hash) {
            return Ok(matches!(
                self.finish_moved(state, old.clone(), name).await?,
                Action::Done
            ));
        }
        // The operation stopped before publication. Roll back only
        // an unchanged source, never a prefix or a subsequent save.
        let base = &state.base;
        if local.and_then(|r| r.hash.as_ref()) != Some(&hash) || base.deleted || base.revision == 0
        {
            return Ok(false);
        }
        let previous = revision::from_base(base);
        self.check_generation()?;
        store::run(
            self.tables,
            Op::RestoreSource {
                observed: Box::new(state),
                previous: Box::new(previous),
                source_draft: owner.into_source_draft(),
            },
        )
        .await
        .map_err(Into::into)
    }
}
