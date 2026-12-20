//! A path change first records its authenticated remote revision. If the
//! process stops after the file operation, retry checks the same destination.
use super::*;
use crate::{application::pull::PullStore, pull::Marker};
use download::RevisionMetadata;
mod plan;
mod recovery;
use plan::{Plan, plan_change};

pub(super) enum Action {
    Install,
    Done,
    Defer,
    Rescan(Box<Rescan>),
}

impl Action {
    pub(super) fn recheck(scan: Option<Box<Rescan>>) -> Self {
        scan.map_or(Self::Defer, Self::Rescan)
    }
}

enum Incoming<'a> {
    File(&'a Remote, &'a Target),
    Deletion,
    Recorded,
    LegacyDeletion { marked: bool },
}

impl<H: Host, T: Tables<Error: Into<H::Error>>> Blocks<'_, H, T> {
    pub(super) async fn authenticate_tombstone(
        &self,
        revision: Revision,
        blob_id: Option<&str>,
        wire: &str,
        updated_at: f64,
    ) -> Result<Option<(RemoteRow, bool)>, H::Error> {
        let entry_id = revision.entry_id.to_string();
        let (path, legacy) = match self.revision_metadata(revision, wire).await? {
            RevisionMetadata::Deferred => return Ok(None),
            RevisionMetadata::Opened(meta) => (meta.path, false),
            RevisionMetadata::Legacy => {
                let path = self
                    .legacy_deletion(&entry_id, revision.revision, blob_id, wire)
                    .await?;
                (path, true)
            }
        };
        let row = RemoteRow {
            entry_id,
            path: Some(path),
            revision: revision.revision,
            v3: Some(Box::new(RevisionInfo {
                metadata_key_version: self.version,
                content_key_version: None,
                length: None,
                content_ref: None,
            })),
            blob_id: None,
            hash: None,
            deleted: true,
            updated_at,
        };
        Ok(Some((row, legacy)))
    }
}

impl<H: Host, T: Tables<Error: Into<H::Error>>, S: PullStore<Error = H::Error>> Queue<'_, H, T, S> {
    pub(super) async fn apply_tombstone(
        &self,
        item: Listed,
        replay: &mut selection::Replay,
        settings_only: bool,
    ) -> Result<bool, H::Error> {
        let blocks = &self.blocks;
        if !item.deleted {
            return Err(H::invalid("Expected a tombstone"));
        }
        let revision = Revision {
            entry_id: item.entry_id,
            revision: item.revision,
            op: Operation::Delete,
            content_ref: None,
        };
        let Some((row, legacy)) = blocks
            .authenticate_tombstone(
                revision,
                item.blob_id.as_deref(),
                &item.encrypted_metadata,
                item.updated_at,
            )
            .await?
        else {
            return Ok(false);
        };
        let incoming = if legacy {
            Incoming::LegacyDeletion {
                marked: replay.marked(item.entry_id),
            }
        } else {
            Incoming::Deletion
        };
        let path = row.path.as_deref().unwrap();
        let record = store::by_id(blocks.tables, &row.entry_id)
            .await
            .map_err(Into::into)?;
        if settings_only
            && (blocks.host.config_path(path)? != rules::ConfigPath::Enabled
                || record
                    .as_ref()
                    .is_some_and(|r| r.dirty || r.base_path.as_deref() != Some(path)))
        {
            return Ok(false);
        }
        if self
            .skip_excluded(replay, revision, path, record.as_ref())
            .await?
        {
            return Ok(true);
        }
        if !self.read_only
            && !settings_only
            && let Some(record) = record.as_ref().filter(|r| r.dirty)
            && !Box::pin(self.reconcile_dispatch(record, &row, &item.encrypted_metadata, replay))
                .await?
        {
            return Ok(false);
        }
        Ok(matches!(
            self.resolve(revision, row, &item.encrypted_metadata, incoming)
                .await?,
            Action::Done
        ))
    }

    pub(super) async fn apply_file(
        &self,
        remote: Remote,
        target: Target,
    ) -> Result<bool, H::Error> {
        let blocks = &self.blocks;
        let revision = target.revision;
        let path = target.path.clone();
        let applied = match self
            .resolve(
                target.revision,
                target.row.clone(),
                &remote.encrypted_metadata,
                Incoming::File(&remote, &target),
            )
            .await?
        {
            Action::Done => true,
            Action::Defer | Action::Rescan(_) => false,
            Action::Install => {
                let result = blocks
                    .install_authenticated(&remote, target, self.read_only)
                    .await?;
                self.finish_install(result, revision, self.read_only)
                    .await?
            }
        };
        if !applied {
            self.protect_uninstalled_path(revision, path).await?;
        }
        Ok(applied)
    }

    // The server cannot see encrypted paths. A pending create or rename
    // must not publish a second claim before the remote owner is installed.
    pub(super) async fn protect_uninstalled_path(
        &self,
        revision: Revision,
        path: String,
    ) -> Result<(), H::Error> {
        let blocks = &self.blocks;
        if !self.read_only && self.store.deferred() {
            let local = store::local_at(blocks.tables, &path)
                .await
                .map_err(Into::into)?;
            if local.is_none_or(|r| r.entry_id != revision.entry_id.to_string()) {
                blocks.admit(&path, false).await?;
                if blocks.host.writer().exists(&path).await? {
                    self.hold_edit(revision, path).await?;
                }
            }
        }
        Ok(())
    }

    pub(super) async fn finish_install(
        &self,
        result: Installation,
        revision: Revision,
        read_only: bool,
    ) -> Result<bool, H::Error> {
        match result {
            Installation::Applied => Ok(true),
            Installation::Deferred => Ok(false),
            Installation::Recheck(scan) => {
                self.rescan(*scan, revision, read_only).await?;
                Ok(false)
            }
        }
    }

    async fn rescan(
        &self,
        scan: Rescan,
        revision: Revision,
        read_only: bool,
    ) -> Result<(), H::Error> {
        if let Some(path) = self.blocks.rescan_source(scan, read_only).await? {
            self.hold_edit(revision, path).await?;
        }
        Ok(())
    }

    // Keep a known stale edit out of push until a later pull reconciles it.
    async fn hold_edit(&self, revision: Revision, path: String) -> Result<(), H::Error> {
        self.check()?;
        self.store
            .save_selection(&[Marker {
                entry_id: revision.entry_id.to_string(),
                path,
                revision: revision.revision,
            }])
            .await
    }

    async fn resolve(
        &self,
        revision: Revision,
        row: RemoteRow,
        envelope: &str,
        incoming: Incoming<'_>,
    ) -> Result<Action, H::Error> {
        let blocks = &self.blocks;
        let path = row
            .path
            .as_deref()
            .ok_or_else(|| H::invalid("Missing revision path"))?;
        let record = store::by_id(blocks.tables, &row.entry_id)
            .await
            .map_err(Into::into)?;
        let Some(record) = record else {
            // A tombstone for an unknown ID never authorizes removing a local file.
            return Ok(if row.deleted {
                Action::Done
            } else {
                Action::Install
            });
        };
        // A restore journal on a new replica does not mean that the file
        // was installed. Consume its original tombstone without clearing
        // the request needed for an explicit retry.
        if row.deleted
            && record.base_revision == 0
            && !record.remote_known
            && !record.local_known
            && !record.dirty
            && !record.has_pending()
            && record.extra.contains_key(store::Record::RESTORE_INTENT)
        {
            return Ok(Action::Done);
        }
        // A partial v2 pending record would lose its dirty flag in state().
        if record.dirty && !record.has_pending() {
            return Ok(Action::Defer);
        }
        let mut state = record.state();
        // An edit may have arrived after the initial pending-change check.
        // Never turn it into a merge or a conflict copy on a replica.
        if self.read_only && state.dirty.is_some() {
            return Err(H::invalid(crate::application::runtime::PENDING_CHANGES));
        }
        if !state.keys_available(blocks.version) {
            return Ok(Action::Defer);
        }
        // A move may leave a durable vacancy. Resolve that vacancy under
        // a fresh snapshot before handing the head to the ordinary planner.
        while let Some(old) = state.remote.as_ref().filter(|old| {
            old.v3.is_some() && state.base.revision < old.revision && old.revision < row.revision
        }) {
            if !Box::pin(self.recover_install(&state, old, &row)).await? {
                return Ok(Action::Defer);
            }
            let Some(current) = store::by_id(blocks.tables, &row.entry_id)
                .await
                .map_err(Into::into)?
            else {
                return Ok(Action::Defer);
            };
            if current.remote_revision == old.revision
                && current.base_revision < old.revision
                && (state.local.is_none() || current.local_known || current.dirty)
            {
                return Ok(Action::Defer);
            }
            state = current.state();
            if !state.keys_available(blocks.version)
                || current.dirty && (!current.has_pending() || self.read_only)
            {
                return Ok(Action::Defer);
            }
        }
        let pending =
            (state.dirty.is_some() && row.revision > state.base.revision).then(|| path.to_owned());
        let action = match self
            .resolve_inner(state, revision, row, envelope, incoming)
            .await
        {
            Err(e) if blocks.host.defer_install_error(&e)? => Action::Defer,
            other => other?,
        };
        match action {
            Action::Defer | Action::Rescan(_) => {
                // Protect an existing edit before another read can outgrow
                // its reservation. A clean source may instead become dirty
                // for the first time during the rescan.
                if let Some(path) = pending {
                    self.hold_edit(revision, path).await?;
                    if let Action::Rescan(scan) = action {
                        blocks.rescan_source(*scan, self.read_only).await?;
                    }
                } else if let Action::Rescan(scan) = action {
                    self.rescan(*scan, revision, self.read_only).await?;
                }
                Ok(Action::Defer)
            }
            other => Ok(other),
        }
    }

    async fn resolve_inner(
        &self,
        mut state: StateRow,
        revision: Revision,
        mut row: RemoteRow,
        envelope: &str,
        incoming: Incoming<'_>,
    ) -> Result<Action, H::Error> {
        let blocks = &self.blocks;
        let host = &blocks.host;
        let remote_path = row
            .path
            .clone()
            .ok_or_else(|| H::invalid("Missing revision path"))?;
        let path = remote_path.as_str();
        let config_delete = row.deleted
            && state.base.path.as_deref() == Some(path)
            && host.config_path(path)? == rules::ConfigPath::Enabled;
        let plan = plan_change(&state, &row, path, &incoming, config_delete).map_err(H::invalid)?;
        let recorded = matches!(incoming, Incoming::Recorded);
        let incoming = match incoming {
            Incoming::File(remote, target) => Some((remote, target)),
            Incoming::Deletion | Incoming::LegacyDeletion { .. } | Incoming::Recorded => None,
        };
        let base = state.base.path.as_deref().unwrap_or(path).to_owned();
        let source = state
            .local
            .as_ref()
            .and_then(|l| l.path.clone())
            .unwrap_or_else(|| base.clone());
        let moved = base != source || !row.deleted && base != path;
        if moved
            && (host.config_path(&source)? != rules::ConfigPath::Ordinary
                || host.config_path(&base)? != rules::ConfigPath::Ordinary
                || !row.deleted && host.config_path(path)? != rules::ConfigPath::Ordinary)
        {
            return Ok(Action::Defer);
        }
        if matches!(plan, Plan::Conflict(_))
            && let Some((remote, target)) = incoming
            && let Some(result) = Box::pin(self.try_merge(&state, remote, target)).await?
        {
            return Ok(result);
        }
        let replacing = !row.deleted
            && matches!(
                plan,
                Plan::Conflict(_) | Plan::ReplaceMoved | Plan::Acknowledge { same: false }
            );
        let candidate = match plan {
            Plan::Finish(action) => return Ok(action),
            Plan::AdvanceDeletion => {
                // Nothing remains installed for this ID. A different ID may
                // already own either path, so only compare and update the row.
                self.check()?;
                blocks.persist(Some(state), installed(row)).await?;
                return Ok(Action::Done);
            }
            Plan::Conflict(ref name) => Some((host.uuid()?, name.clone())),
            _ => None,
        };
        // A tombstone can follow an unseen rename. Its final spelling may
        // already belong to another entry. Only touch the installed source.
        let path = if row.deleted { source.as_str() } else { path };
        // The remote revision always retains its authenticated path. If
        // only this device renamed the file, install the new content at
        // the local name and queue a rename of that exact revision.
        let keep_name =
            matches!(plan, Plan::KeepName | Plan::ReplaceMoved) && base == path && source != base;
        let install_path = if keep_name { source.as_str() } else { path };
        let owned_paths = [base.as_str(), source.as_str(), path];
        let mut resources = Resources {
            entries: vec![row.entry_id.clone()],
            paths: vec![source.clone()],
        };
        for name in [base.as_str(), path] {
            if !resources.paths.iter().any(|p| p == name) {
                resources.paths.push(name.into());
            }
        }
        if let Some((id, name)) = &candidate {
            resources.entries.push(id.to_string());
            resources.paths.push(name.clone());
        }
        let length = row.v3.as_ref().and_then(|v| v.length).unwrap_or(0);
        // Verify the replacement before moving a pending edit or clearing
        // a pending delete. It stays staged until ownership is durable.
        let replacement = incoming.filter(|_| replacing);
        if replacing && !blocks.can_create_at(&row, install_path) {
            return Ok(Action::Defer);
        }
        let reservation = if matches!(plan, Plan::Acknowledge { .. }) {
            blocks.verification_cost(path, length)
        } else {
            None
        };
        let source_size = async || {
            let Some(local) = &state.local else {
                return Ok::<_, H::Error>(None);
            };
            if let Some(size) = pricing::previous_length(local) {
                return Ok(Some(size));
            }
            blocks.admit(&source, false).await?;
            host.verification_size(&source).await
        };
        let (bytes, purpose, limit, kind) = if let Some((_, target)) = replacement {
            let local = if candidate.is_some() || matches!(plan, Plan::ReplaceMoved) {
                let Some(size) = source_size().await? else {
                    return Ok(Action::Defer);
                };
                size
            } else {
                0
            };
            let check = if moved
                && state
                    .remote
                    .as_ref()
                    .is_some_and(|r| r.revision == row.revision)
            {
                local.max(target.length())
            } else {
                local
            };
            let Some(cost) = blocks.replacement_cost(target, check) else {
                return Ok(Action::Defer);
            };
            (
                cost.bytes,
                cost.purpose,
                local,
                stages::OperationKind::Download {
                    manifest: matches!(target.payload, Payload::Manifest(_)),
                    snapshot: cost.snapshot,
                },
            )
        } else {
            let (bytes, purpose, limit) = if matches!(plan, Plan::Acknowledge { .. }) {
                reservation.map_or((SLOT, Purpose::Other, 0), |cost| {
                    (cost.bytes, upload_purpose(path), cost.verification_limit)
                })
            } else {
                let Some(size) = source_size().await? else {
                    return Ok(Action::Defer);
                };
                if matches!(plan, Plan::Move) && !row.deleted && size != length {
                    // The legacy source changed on disk before its watcher ran.
                    return Ok(Action::recheck(Rescan::source(state)));
                }
                let Some(bytes) = blocks.move_cost(size) else {
                    return Ok(Action::Defer);
                };
                (bytes, Purpose::Other, size)
            };
            (
                bytes,
                purpose,
                limit,
                stages::OperationKind::Metadata { upload: false },
            )
        };
        let mut attempt = blocks.reserved(path, bytes, purpose, kind).await?;
        attempt.host.limit_verification(limit);
        let blocks = &attempt;
        let host = &blocks.host;
        let ready = if let Some((remote, target)) = replacement {
            let (ready, hash) =
                Box::pin(blocks.prepare_replacement(remote, target, install_path)).await?;
            row.hash = Some(hash);
            Some(ready)
        } else {
            None
        };
        let replay = state.remote.as_ref() == Some(&row);
        let can_replace_conflict = || !replacing || blocks.can_create_at(&row, install_path);
        if !can_replace_conflict() {
            return Ok(Action::Defer);
        }
        let _guard = blocks.coordinator.acquire(&resources, &[]).await.unwrap();
        self.check()?;
        blocks.admit(&source, false).await?;
        blocks.admit(path, false).await?;
        if base != source && base != path {
            blocks.admit(&base, false).await?;
        }
        let owner = blocks.ownership(revision.entry_id, &owned_paths).await?;
        if owner.has_other_owner {
            return Ok(Action::Defer);
        }
        if owner.state.as_ref() != Some(&state) {
            return Err(H::invalid("Remote edit snapshot changed"));
        }
        if matches!(plan, Plan::Acknowledge { .. })
            && state.dirty.as_ref().is_some_and(|p| {
                !p.queued_block
                    && p.encrypted_metadata == envelope
                    && p.base_revision.checked_add(1) == Some(row.revision)
                    && p.v3 == row.v3
                    && p.hash == row.hash
                    && (p.op == Operation::Delete) == row.deleted
            })
        {
            blocks
                .acknowledge(state, row, revision.entry_id, false)
                .await?;
            return Ok(Action::Done);
        }
        let writer = host.writer();
        let exists = writer.exists(&source).await?;
        if keep_name && writer.exists(&base).await? {
            return Ok(Action::Defer);
        }
        // An unrelated destination must remain untouched, even if it has
        // the same bytes. Only a journal can prove a previous publication.
        if replacing
            && source != install_path
            && writer.exists(install_path).await?
            && (!replay || exists)
        {
            return Ok(Action::Defer);
        }
        if moved
            && replacing
            && !recorded
            && replay
            && (!matches!(plan, Plan::Conflict(_)) || source == install_path)
            && writer.exists(install_path).await?
            && blocks.matches_incoming(&row, install_path).await?
        {
            if let Some((id, name)) = candidate {
                // A published replacement can be visible at the old local
                // name while its conflict copy still lacks an entry.
                blocks.admit(&name, false).await?;
                if writer.exists(&name).await? {
                    let Some(hash) = state.local.as_ref().and_then(|l| l.hash.as_deref()) else {
                        return Ok(Action::Defer);
                    };
                    let Some(copy) = blocks.copy_draft(id, &name, hash, limit, true).await? else {
                        return Ok(Action::Defer);
                    };
                    blocks
                        .commit_move(state, installed(row), Some(copy))
                        .await?;
                    return Ok(Action::Done);
                }
            }
            return blocks.finish_moved(state, row, install_path).await;
        }
        if recorded && exists {
            return Ok(Action::Defer);
        }
        if let Plan::Acknowledge { same } = plan {
            if !same && exists
                || same
                    && (source != path && exists
                        || !writer.exists(path).await?
                        || reservation.is_none()
                        || Some(
                            blocks
                                .stage(ResourceStage::ReadAndHash, host.upload_digest(path, length))
                                .await?
                                .0,
                        ) != row.hash)
            {
                return Ok(Action::Defer);
            }
            if moved && let Some(stage) = ready {
                let _hold = self.events.hold(resources.paths.iter().map(String::as_str));
                if !replay {
                    let old = state.clone();
                    state.remote = Some(row.clone());
                    blocks.persist(Some(old), state.clone().into()).await?;
                }
                if !blocks
                    .create_replacement(stage, &row, path, &state, &owned_paths)
                    .await?
                {
                    return Ok(Action::Defer);
                }
                return blocks.finish_moved(state, row, path).await;
            }
            let next = resolved(&state, &row, same);
            blocks.persist(Some(state), next).await?;
            return match ready {
                Some(stage) => Box::pin(blocks.publish_replacement(stage, row)).await,
                None => Ok(Action::Done),
            };
        }
        if !exists && !replay {
            return Ok(Action::Defer);
        }
        let local = state
            .local
            .as_ref()
            .ok_or_else(|| H::invalid("Missing local source"))?;
        let length = limit;
        if !host.reader().is_some_and(|r| r.verifies(length)) {
            return Ok(Action::Defer);
        }
        let hash = local
            .hash
            .clone()
            .ok_or_else(|| H::invalid("Missing local digest"))?;
        if exists
            && (!host.fits_verification(&source).await?
                || blocks
                    .stage(ResourceStage::ReadAndHash, host.local_hash(&source))
                    .await?
                    != hash)
        {
            return Ok(Action::recheck(Rescan::source(state)));
        }
        if matches!(plan, Plan::KeepName) {
            if !exists {
                return Ok(Action::Defer);
            }
            return blocks.finish_moved(state, row, &source).await;
        }
        if matches!(plan, Plan::CarryEdit) && source == path {
            return blocks
                .carry_edit(state, row, revision.entry_id, length, &hash)
                .await;
        }
        // The staged replacement and the live source have both been
        // checked. Finish an already published copy even if the device
        // setting changed during a restart. The move verifies it below.
        let copy = if let Some((id, name)) = candidate {
            let published = if !exists && replay {
                blocks.admit(&name, false).await?;
                writer.exists(&name).await?
            } else {
                false
            };
            (published || host.conflict_policy()?.preserve_copy(true)).then_some((id, name))
        } else {
            None
        };
        let destination = copy
            .as_ref()
            .map(|(_, p)| p.as_str())
            .or((!row.deleted && !replacing).then_some(path));
        let supported = || {
            let writes = host.writes(&source);
            let authorized = match destination {
                // A completed rename can be verified without writing again.
                Some(_) if !exists && replay => true,
                Some(to) => writes.rename && host.writes(to).rename,
                None => writes.remove,
            };
            authorized
                && host.reader().is_some_and(|r| r.verifies(length))
                && can_replace_conflict()
        };
        if !supported() {
            return Ok(Action::Defer);
        }
        if let Some(to) = destination {
            blocks.admit(to, false).await?;
            if exists && writer.exists(to).await? {
                return Ok(Action::Defer);
            }
        }
        let draft = if let Some((id, name)) = &copy {
            let Some(draft) = blocks.copy_draft(*id, name, &hash, length, false).await? else {
                return Ok(Action::Defer);
            };
            Some(draft)
        } else {
            None
        };
        let previous = state.remote.clone();
        if !replay {
            let old = state.clone();
            // A v2 install may have no size. Preserve the verified bound
            // so a retry can check the trash capture after the source moved.
            if let Some(local) = &mut state.local
                && local.v3.is_none()
            {
                local.local_size = Some(length as f64);
            }
            state.remote = Some(row.clone());
            blocks.persist(Some(old), state.clone().into()).await?;
        }
        self.check()?;
        blocks.admit(&source, false).await?;
        if let Some(to) = destination {
            blocks.admit(to, false).await?;
        }
        if !supported() {
            return Ok(Action::Defer);
        }
        // Suppress watcher echoes until the entry write completes, including
        // the conflict copy's new identity. Cancellation drops the hold.
        let _hold = self.events.hold(resources.paths.iter().map(String::as_str));
        let applied = match destination {
            Some(to)
                if !exists
                    && replay
                    && !matches!(host.reader(), Some(manifest::Reader::Snapshot { .. })) =>
            {
                writer.exists(to).await?
                    && blocks
                        .stage(ResourceStage::ReadAndHash, host.local_hash(to))
                        .await?
                        == hash
                    && !writer.exists(&source).await?
            }
            _ => {
                blocks
                    .stage(ResourceStage::ReadAndHash, async {
                        blocks.admit(&source, false).await?;
                        if let Some(to) = destination {
                            blocks.admit(to, false).await?;
                        }
                        if !supported() || !blocks.still_owned(&state, &owned_paths).await? {
                            return Ok(false);
                        }
                        if replacing
                            && exists
                            && install_path != source
                            && writer.exists(install_path).await?
                        {
                            return Ok(false);
                        }
                        blocks.check(&source, false)?;
                        host.move_checked(&source, destination, &hash, revision)
                            .await
                    })
                    .await?
            }
        };
        if !applied {
            return Ok(Action::recheck(
                previous.and_then(|r| Rescan::declined(state, r)),
            ));
        }
        self.check()?;
        if matches!(plan, Plan::CarryEdit) {
            return blocks
                .carry_edit(state, row, revision.entry_id, length, &hash)
                .await;
        }
        if moved && let Some(stage) = ready {
            let published = replay
                && writer.exists(install_path).await?
                && blocks.matches_incoming(&row, install_path).await?;
            if !published
                && !blocks
                    .create_replacement(stage, &row, install_path, &state, &owned_paths)
                    .await?
            {
                return Ok(Action::Defer);
            }
            if let Some(copy) = draft {
                blocks
                    .commit_move(state, installed(row.clone()), Some(copy))
                    .await?;
                return Ok(Action::Done);
            }
            return blocks.finish_moved(state, row, install_path).await;
        }
        // Moving the edit to a copy or trash only vacates the source.
        // The remote file is installed after this transaction commits.
        let next = resolved(&state, &row, !replacing);
        blocks.commit_move(state, next, draft).await?;
        match ready {
            Some(stage) => Box::pin(blocks.publish_replacement(stage, row)).await,
            None => Ok(Action::Done),
        }
    }
}

fn resolved(state: &StateRow, row: &RemoteRow, installed_live: bool) -> StateInput {
    if row.deleted || installed_live {
        return installed(row.clone());
    }
    StateInput {
        entry_id: row.entry_id.clone(),
        base: state.base.clone(),
        local: None,
        remote: Some(row.clone()),
        dirty: None,
    }
}

pub(super) fn same_content(base: &BaseRow, row: &RemoteRow) -> bool {
    // A replica upgraded in place may still identify this exact
    // revision by its v2 blob ID.
    let same_root = match (&base.v3, &row.v3) {
        (None, Some(_)) if base.deleted && row.deleted => true,
        (None, Some(info)) => matches!(info.content_ref, Some(ContentRef::WholeV2(root))
            if base.blob_id.as_ref() == Some(&root.to_string())),
        _ => row.v3 == base.v3,
    };
    same_root && row.hash == base.hash && row.deleted == base.deleted
}

pub(in crate::application::blocks) fn same_revision(
    base: &BaseRow,
    row: &RemoteRow,
) -> Result<bool, &'static str> {
    if row.revision <= base.revision {
        if row.revision == base.revision && row.path == base.path && same_content(base, row) {
            return Ok(true);
        }
        return Err("Stale or conflicting remote revision");
    }
    Ok(false)
}
