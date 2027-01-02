//! A newer head can make the journaled payload unavailable. Establish
//! what actually reached the vault before planning against the new head.
use super::*;
use crate::execution::selection::PathFilter;
use sync_core::planner::recovery::install::{
    Install as RecoveryInstall, Original, Predecessor, Probe, Source, Verified,
};

impl<H: Host, T: Tables<Error: Into<H::Error>>, S: PullStore<Error = H::Error>> Queue<'_, H, T, S> {
    pub(in super::super) async fn recover_install(
        &self,
        state: &StateRow,
        old: &RemoteRow,
        head: &RemoteRow,
    ) -> Result<bool, H::Error> {
        self.inspect_install(state, old, Some(head)).await
    }

    pub(in super::super) async fn before_exchange(
        &self,
        record: &store::Record,
        head: &RemoteRow,
    ) -> Result<bool, H::Error> {
        let state = record.state();
        let Some(old) = &state.remote else {
            return Ok(false);
        };
        if !ownership::journal_at_local(&state) || !state.keys_available(self.blocks.version) {
            return Ok(false);
        }
        if let Some(output) = state.merge_output() {
            return Ok(self
                .recover_merge_output(&state, head, output, true)
                .await?
                .is_some());
        }
        // Only the previous publication is being checked. The next
        // destination belongs to the full group and is locked there.
        self.inspect_install(&state, old, None).await
    }

    async fn inspect_install(
        &self,
        state: &StateRow,
        old: &RemoteRow,
        successor: Option<&RemoteRow>,
    ) -> Result<bool, H::Error> {
        let head = successor.unwrap_or(old);
        let blocks = &self.blocks;
        let host = &blocks.host;
        let Some(path) = old.path.as_deref() else {
            return Ok(false);
        };
        let config_delete = old.deleted
            && state.base.path.as_deref() == Some(path)
            && host.config_path(path)? == rules::ConfigPath::Enabled;
        let plan = plan_change(
            state,
            old,
            path,
            &Incoming::Recorded,
            config_delete,
            Some(blocks.coordinator.trace()),
        )
        .map_err(H::invalid)?;
        if matches!(plan, Plan::Finish(Finish::Defer)) {
            return Ok(false);
        }
        let local = state.local.as_ref().filter(|r| !r.deleted);
        let source = local.and_then(|r| r.path.as_deref());
        let base = state.base.path.as_deref();
        let keep_name = matches!(plan, Plan::ReplaceMoved) && base == Some(path) && source != base
            || blocks.conflict_keeps_move(state, old, &plan).await?;
        let destination = if keep_name || old.deleted {
            source.unwrap_or(path)
        } else {
            path
        };
        let copy = conflict_path(&plan, state, old).map_err(H::invalid)?;
        let candidate = copy.as_deref();
        // A newer head cannot bypass a copy made by an older policy.
        // Keep just this entry pending if we cannot inspect the copy.
        if let Some(copy) = candidate
            && self.excluded(copy).await?
        {
            return Ok(false);
        }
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
            && (installed_file(state).is_some() || state.dirty.is_some() || {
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
                    blocks.admit(name, Direction::Download).await?;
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
        let mut required = append
            .as_ref()
            .map_or(length.max(previous), |note| note.size);
        // A save can grow the uninstalled draft after the journal commit.
        if state.base.revision == 0 && candidate.is_some() {
            blocks.admit(path, Direction::Download).await?;
            if let Some(size) = host.verification_size(path).await? {
                required = required.max(size);
            }
        }
        let Some(cost) = blocks.move_cost(required) else {
            return Ok(false);
        };
        {
            let attempt = blocks
                .reserve_move(destination, Direction::Download, cost)
                .await?;
            let _guard = blocks.coordinator.acquire(&resources).await;
            self.check()?;
            for name in &paths {
                attempt.admit(name, Direction::Download).await?;
            }
            // Lock the base and the next head too, but only the source,
            // destination and possible copy participate in this replay.
            // Two independent moves can leave a new draft at the old name.
            let owner = attempt.ownership(entry, &paths).await?;
            attempt.check_generation()?;
            let touched = [
                source.unwrap_or(destination),
                destination,
                candidate.unwrap_or(destination),
            ];
            if attempt.coordinator.recovery_pending(&state.entry_id)
                || !owner.permits(&touched)
                || owner.state.as_ref() != Some(state)
            {
                return Ok(false);
            }
            let writer = attempt.host.writer();
            let exists = !old.deleted && writer.exists(destination).await?;
            if let Some(note) = append {
                return if exists {
                    attempt.apply_append(note, entry, cost.bytes).await
                } else {
                    Ok(false)
                };
            }
            let mut present = match source {
                Some(name) => writer.exists(name).await?,
                None => false,
            };
            if successor.is_none() {
                let published = present && attempt.matches_incoming(old, path).await?;
                match Predecessor::inspect(present, published, candidate.is_some()) {
                    Predecessor::Defer => return Ok(false),
                    Predecessor::VerifyInGroup => return Ok(true),
                    Predecessor::RecoverPublished => {}
                    Predecessor::RestoreEdit => {
                        let copy = match candidate {
                            Some(copy) if writer.exists(copy).await? => Some(copy),
                            _ => None,
                        };
                        let revision = Revision {
                            entry_id: entry,
                            revision: old.revision,
                            op: Operation::Upsert,
                            content_ref: old.v3.as_ref().and_then(|v| v.content_ref),
                        };
                        return attempt
                            .restore_moved_edit(self.events, state, revision, path, copy, &paths)
                            .await;
                    }
                }
            }
            if state.base.revision == 0
                && let Some((copy, id)) = candidate.zip(copy_id)
            {
                if present && !writer.exists(copy).await? {
                    return attempt
                        .recover_draft(state, head, path, id, cost.bytes)
                        .await;
                }
                // A move already in progress needs the original capture
                // and copy name. The ordinary replay handles the same head.
                if old == head {
                    return Ok(true);
                }
            }
            let moved_conflict =
                candidate.is_some() && !old.deleted && base == Some(path) && source != base;
            // The separate draft may have disappeared during a rollback.
            // If all three names are vacant, check the retained capture
            // without moving any visible file at the old name.
            if !present
                && let Some(name) = source
                && (keep_name || moved_conflict && !exists)
            {
                let copy = if let Some(copy) = candidate
                    && writer.exists(copy).await?
                {
                    Some(copy)
                } else {
                    None
                };
                if keep_name && !owner.recreated_source() && writer.exists(path).await? {
                    return Ok(false);
                }
                if keep_name || copy.is_none() {
                    let revision = Revision {
                        entry_id: entry,
                        revision: old.revision,
                        op: Operation::Upsert,
                        content_ref: old.v3.as_ref().and_then(|v| v.content_ref),
                    };
                    present = attempt
                        .restore_moved_edit(self.events, state, revision, name, copy, &paths)
                        .await?;
                    if !present && keep_name {
                        return Ok(false);
                    }
                }
            }
            let install = RecoveryInstall {
                source: match (source, present) {
                    (None, _) => Source::Untracked,
                    (Some(_), false) => Source::Missing,
                    (Some(name), true) => Source::Present {
                        at_destination: name == destination,
                    },
                },
                destination_exists: exists,
                moved_conflict,
            };
            match install.probe(&plan) {
                Probe::Defer => return Ok(false),
                Probe::Retarget => return self.retarget_vacancy(state, head).await,
                Probe::VerifySource { publication } => {
                    let Some(name) = source else { return Ok(false) };
                    return attempt
                        .recover_source(
                            owner,
                            (old, head),
                            name,
                            publication,
                            candidate.zip(copy_id),
                            previous,
                        )
                        .await;
                }
                Probe::VerifyTarget => {
                    let verified = attempt.matches_incoming(old, destination).await?;
                    if attempt.coordinator.recovery_pending(&state.entry_id) {
                        return Ok(false);
                    }
                    match install.verified(&plan, verified) {
                        Verified::Defer => return Ok(false),
                        Verified::Complete => {
                            attempt
                                .persist(Some(state.clone()), installed(old.clone()))
                                .await?;
                            return Ok(true);
                        }
                        Verified::CheckMergeMove => {
                            // A clean merge moves the local bytes before the
                            // conditional replacement. Never consume a live copy.
                            if let (Some(from), Some(copy)) = (source, candidate)
                                && from != destination
                                && !writer.exists(copy).await?
                            {
                                return Ok(attempt
                                    .recover_merge_move(
                                        state,
                                        entry,
                                        destination,
                                        previous,
                                        &paths,
                                        owner.published_source().then_some(head),
                                    )
                                    .await?
                                    .is_some());
                            }
                            return Ok(false);
                        }
                        Verified::Replay => {}
                    }
                }
                Probe::Replay => {}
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
    // A superseding head can arrive after the local edit moved to a
    // conflict copy or trash, while the destination is still vacant.
    async fn restore_moved_edit(
        &self,
        events: &crate::local::events::EventGate,
        state: &StateRow,
        revision: Revision,
        destination: &str,
        candidate: Option<&str>,
        paths: &[&str],
    ) -> Result<bool, H::Error> {
        let Some(hash) = state.local.as_ref().and_then(|l| l.hash.as_deref()) else {
            return Ok(false);
        };
        if !self.host.writes(destination).rename {
            return Ok(false);
        }
        if let Some(name) = candidate {
            self.admit(name, Direction::Download).await?;
            if !self.host.writes(name).rename || !self.host.fits_verification(name).await? {
                return Ok(false);
            }
        }
        let _hold = events.hold([destination].into_iter().chain(candidate));
        self.admit(destination, Direction::Download).await?;
        let touched = [destination, candidate.unwrap_or(destination)];
        if !self.still_owns_files(state, paths, &touched).await? {
            return Ok(false);
        }
        self.stage(ResourceStage::ReadAndHash, async {
            use sync_trace::evidence::pull::Method;
            if let Some(copy) = candidate {
                self.writing(state, copy, Method::Move, Some(destination))
                    .verified(
                        self.host
                            .undo_conflict_move(copy, destination, hash, revision)
                            .await,
                    )
            } else {
                let aligned = state.base.path.as_deref() != Some(destination)
                    && state.remote.as_ref().and_then(|r| r.path.as_deref()) == Some(destination);
                self.writing(state, destination, Method::Restore, None)
                    .verified(
                        self.host
                            .restore_conflict_capture(destination, hash, revision, aligned)
                            .await,
                    )
            }
        })
        .await
    }

    // Called with the source, destination and prospective copy locked.
    async fn recover_source(
        &self,
        mut owner: ownership::Ownership,
        revisions: (&RemoteRow, &RemoteRow),
        name: &str,
        check_publication: bool,
        candidate: Option<(&str, Id)>,
        previous: u64,
    ) -> Result<bool, H::Error> {
        let (old, head) = revisions;
        let Some(state) = owner.state.take() else {
            return Ok(false);
        };
        let local = state.local.as_ref();
        if let Some((copy, id)) = candidate
            && self.host.writer().exists(copy).await?
        {
            // The replacement and its copy can both precede the
            // transaction recording their identities and any local rename.
            if !check_publication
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
            return Ok(matches!(
                self.finish_moved(state, old.clone(), name, Some(draft))
                    .await?,
                Action::Done
            ));
        }
        if !self.host.fits_verification(name).await? {
            return Ok(false);
        }
        let hash = self
            .stage(ResourceStage::ReadAndHash, self.host.local_hash(name))
            .await?;
        if self.coordinator.recovery_pending(&state.entry_id) {
            return Ok(false);
        }
        let base = &state.base;
        match Original::inspect(
            check_publication && old.hash.as_ref() == Some(&hash),
            local.and_then(|r| r.hash.as_ref()) == Some(&hash),
            !base.deleted && base.revision != 0,
            owner.published_source() || ownership::rotated_payload(&state),
        ) {
            Original::Defer => return Ok(false),
            Original::Installed => {
                return Ok(matches!(
                    self.finish_moved(state, old.clone(), name, None).await?,
                    Action::Done
                ));
            }
            Original::Restore => {}
            Original::Retarget => {
                // Restoring the old remote index would collide with the new
                // file. The unchanged local edit can instead stay journaled
                // against the authenticated head, without changing its base.
                if !self
                    .can_retarget_published(base.path.as_deref(), name, head)
                    .await?
                {
                    return Ok(false);
                }
                self.check_generation()?;
                let mut next: StateInput = state.clone().into();
                next.remote = Some(head.clone());
                self.persist(Some(state), next).await?;
                return Ok(true);
            }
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
