//! A path change first records its authenticated remote revision. If the
//! process stops after the file operation, retry checks the same destination.
use super::*;
use crate::{application::pull::PullStore, pull::Marker};
use download::RevisionMetadata;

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
    LegacyDeletion { marked: bool },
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
        let entry_id = item.entry_id.to_string();
        let (path, incoming) = match blocks
            .revision_metadata(revision, &item.encrypted_metadata)
            .await?
        {
            RevisionMetadata::Deferred => return Ok(false),
            RevisionMetadata::Opened(meta) => (meta.path, Incoming::Deletion),
            RevisionMetadata::Legacy => {
                let path = blocks
                    .legacy_deletion(
                        &entry_id,
                        item.revision,
                        item.blob_id.as_deref(),
                        &item.encrypted_metadata,
                    )
                    .await?;
                (
                    path,
                    Incoming::LegacyDeletion {
                        marked: replay.marked(item.entry_id),
                    },
                )
            }
        };
        let record = store::by_id(blocks.tables, entry_id.clone())
            .await
            .map_err(Into::into)?;
        if settings_only
            && (blocks.host.config_path(&path)? != rules::ConfigPath::Enabled
                || record
                    .as_ref()
                    .is_some_and(|r| r.dirty || r.base_path.as_deref() != Some(&path)))
        {
            return Ok(false);
        }
        if self
            .skip_excluded(replay, revision, &path, record.as_ref())
            .await?
        {
            return Ok(true);
        }
        let row = RemoteRow {
            entry_id,
            path: Some(path),
            revision: item.revision,
            v3: Some(Box::new(RevisionInfo {
                metadata_key_version: blocks.version,
                content_key_version: None,
                length: None,
                content_ref: None,
            })),
            blob_id: None,
            hash: None,
            deleted: true,
            updated_at: item.updated_at,
        };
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
        match self
            .resolve(
                target.revision,
                target.row.clone(),
                &remote.encrypted_metadata,
                Incoming::File(&remote, &target),
            )
            .await?
        {
            Action::Done => Ok(true),
            Action::Defer | Action::Rescan(_) => Ok(false),
            Action::Install => {
                let revision = target.revision;
                let result = blocks
                    .install_authenticated(&remote, target, self.read_only)
                    .await?;
                self.finish_install(result, revision, self.read_only).await
            }
        }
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
        // A partial v2 pending record would lose its dirty flag in state().
        if record.dirty && !record.has_pending() {
            return Ok(Action::Defer);
        }
        let state = record.state();
        // An edit may have arrived after the initial pending-change check.
        // Never turn it into a merge or a conflict copy on a replica.
        if self.read_only && state.dirty.is_some() {
            return Err(H::invalid(crate::application::runtime::PENDING_CHANGES));
        }
        let pending =
            (state.dirty.is_some() && row.revision > state.base.revision).then(|| path.to_owned());
        let action = match self
            .resolve_inner(state, revision, row, envelope, incoming)
            .await
        {
            Err(e) if blocks.host.deferred_snapshot(&e) || H::staging_full(&e) => Action::Defer,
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
        let path = row
            .path
            .as_deref()
            .ok_or_else(|| H::invalid("Missing revision path"))?;
        let config_delete = row.deleted
            && state.base.path.as_deref() == Some(path)
            && host.config_path(path)? == rules::ConfigPath::Enabled;
        let plan = plan_change(&state, &row, path, &incoming, config_delete).map_err(H::invalid)?;
        let incoming = match incoming {
            Incoming::File(remote, target) => Some((remote, target)),
            Incoming::Deletion | Incoming::LegacyDeletion { .. } => None,
        };
        if matches!(plan, Plan::Conflict(_))
            && let Some((remote, target)) = incoming
            && let Some(result) = Box::pin(self.try_merge(&state, remote, target)).await?
        {
            return Ok(result);
        }
        let replacing =
            !row.deleted && matches!(plan, Plan::Conflict(_) | Plan::Acknowledge { same: false });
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
        let source = state.base.path.as_deref().unwrap_or(path).to_owned();
        // A tombstone can follow an unseen rename. Its final spelling may
        // already belong to another entry. Only touch the installed source.
        let path = if row.deleted { source.as_str() } else { path };
        let replay = state.remote.as_ref() == Some(&row);
        let mut resources = Resources {
            entries: vec![row.entry_id.clone()],
            paths: vec![source.clone()],
        };
        if path != source {
            resources.paths.push(path.into());
        }
        if let Some((id, name)) = &candidate {
            resources.entries.push(id.to_string());
            resources.paths.push(name.clone());
        }
        let length = row.v3.as_ref().and_then(|v| v.length).unwrap_or(0);
        // Verify the replacement before moving a pending edit or clearing
        // a pending delete. It stays staged until ownership is durable.
        let replacement = incoming.filter(|_| replacing);
        if replacing && !blocks.can_install(&row, None) {
            return Ok(Action::Defer);
        }
        let reservation = if matches!(plan, Plan::Acknowledge { .. }) {
            blocks.verification_cost(path, length)
        } else {
            None
        };
        let (bytes, purpose, limit, kind) = if let Some((_, target)) = replacement {
            let local = if candidate.is_some() {
                let Some(size) = state.local.as_ref().and_then(|r| r.v3.as_ref()?.length) else {
                    return Ok(Action::Defer);
                };
                size
            } else {
                0
            };
            let Some(cost) = blocks.replacement_cost(target, local) else {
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
                let Some(local) = &state.local else {
                    return Ok(Action::Defer);
                };
                let size = match pricing::previous_length(local) {
                    Some(size) => size,
                    None => {
                        blocks.admit(&source, false).await?;
                        let Some(size) = host.verification_size(&source).await? else {
                            return Ok(Action::Defer);
                        };
                        size
                    }
                };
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
            let (ready, hash) = Box::pin(blocks.prepare_replacement(remote, target)).await?;
            row.hash = Some(hash);
            Some(ready)
        } else {
            None
        };
        let can_replace_conflict = || !replacing || blocks.can_install(&row, None);
        if !can_replace_conflict() {
            return Ok(Action::Defer);
        }
        let _guard = blocks.coordinator.acquire(&resources, &[]).await.unwrap();
        self.check()?;
        blocks.admit(&source, false).await?;
        blocks.admit(path, false).await?;
        let owner = blocks
            .ownership(revision.entry_id, &[path, &source])
            .await?;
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
            blocks.admit(name, true).await?;
            let copy_owner = blocks.ownership(*id, &[name]).await?;
            if copy_owner.has_other_owner || copy_owner.state.is_some() {
                return Ok(Action::Defer);
            }
            Some(
                blocks
                    .new_draft(
                        *id,
                        name,
                        FileDigest {
                            length,
                            sha256: crate::mutation::parse_digest(&hash).map_err(H::invalid)?,
                        },
                    )
                    .await?,
            )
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
                        if !supported() || !blocks.still_owned(&state, &[&source, path]).await? {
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
        // Moving the edit to a copy or trash only vacates the source.
        // The remote file is installed after this transaction commits.
        let next = resolved(&state, &row, !replacing);
        let mut writes = vec![PushWrite::observed(Some(state), next, false)];
        if let Some(copy) = draft {
            writes.push(copy);
        }
        if !store::run(blocks.tables, Op::CommitPush(writes))
            .await
            .map_err(Into::into)?
        {
            return Err(H::invalid("Remote change journal changed"));
        }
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

enum Plan {
    Finish(Action),
    AdvanceDeletion,
    Acknowledge { same: bool },
    Move,
    Conflict(String),
}

// Resolve identities before acquiring path locks. The exact snapshot is
// checked again under those locks before any filesystem changes.
fn plan_change(
    state: &StateRow,
    row: &RemoteRow,
    path: &str,
    incoming: &Incoming<'_>,
    config_delete: bool,
) -> Result<Plan, &'static str> {
    let base = &state.base;
    if row.revision <= base.revision {
        same_revision(base, row)?;
        return Ok(Plan::Finish(Action::Done));
    }
    let source = base.path.as_deref().unwrap_or(path);
    let replay = state.remote.as_ref() == Some(row);
    // Publication may have stopped after the local edit was safely
    // detached. A newer revision can fill the same vacancy. The install
    // path rechecks ownership and never overwrites an occupied path.
    if source == path
        && state.local.is_none()
        && state.dirty.is_none()
        && state.remote.as_ref().is_some_and(|r| {
            !r.deleted
                && r.path == row.path
                && r.v3.is_some()
                && base.revision < r.revision
                && r.revision < row.revision
        })
    {
        return Ok(if row.deleted {
            Plan::Acknowledge { same: false }
        } else {
            Plan::Finish(Action::Install)
        });
    }
    // V2 released the remote path when recording an excluded move.
    // Only a marked legacy deletion can use the still-installed source.
    // The clean v2 identity and source bytes must still match below.
    let released = matches!(incoming, Incoming::LegacyDeletion { marked: true })
        && base.v3.is_none()
        && state.dirty.is_none();
    if !replay
        && state.remote.as_ref().is_some_and(|r| {
            r.revision != base.revision
                || r.path != base.path && !(released && r.path.is_none())
                || r.v3 != base.v3
                || r.blob_id != base.blob_id
                || r.hash != base.hash
                || r.deleted != base.deleted
        })
    {
        return Ok(Plan::Finish(Action::Defer));
    }
    // A restore and a second deletion can both happen between pulls.
    if row.deleted
        && base.deleted
        && base.revision > 0
        && state.dirty.is_none()
        && state.local.as_ref().is_none_or(|local| local.deleted)
    {
        return Ok(Plan::AdvanceDeletion);
    }
    if !row.deleted
        && source == path
        && (state.dirty.is_none()
            || state.dirty.as_ref().is_some_and(|p| {
                !p.queued_block
                    && p.op == Operation::Upsert
                    && p.v3 == row.v3
                    && p.hash == row.hash
                    && p.base_revision.checked_add(1) == Some(row.revision)
            }))
    {
        return Ok(Plan::Finish(Action::Install));
    }
    if base.deleted
        || state.remote.is_none()
        // v2 can seal the new name after an unsent local rename. v3
        // always seals the installed name for a direct successor.
        || matches!(incoming, Incoming::Deletion) && source != path && row.revision == base.revision + 1
    {
        return Ok(Plan::Finish(Action::Defer));
    }
    let Some(local) = &state.local else {
        return Ok(Plan::Finish(Action::Defer));
    };
    // A pre-upgrade base has no v3 descriptor. Only a clean, fully
    // identified v2 installation can authorize a deletion.
    if base.v3.is_none()
        && (!row.deleted
            || base.revision == 0
            || base.path.is_none()
            || state.dirty.is_some()
            || local.legacy_identity().is_none()
            || local.blob_id != base.blob_id)
    {
        return Ok(Plan::Finish(Action::Defer));
    }
    let same = local.path == row.path && local.hash == row.hash && !row.deleted;
    let conflict = state.dirty.is_some() && !local.deleted && !same;
    if let Some(p) = &state.dirty {
        if p.blocked.is_some()
            || p.v3.is_none()
            || p.v3 != local.v3
            || p.hash != local.hash
            || p.base_revision != base.revision
            || p.base_v3 != base.v3
            || p.base_hash != base.hash
            || (p.op == Operation::Delete) != local.deleted
            || !same && !local.deleted && local.path.as_deref() != Some(source)
        {
            return Ok(Plan::Finish(Action::Defer));
        }
    } else if config_delete && local.deleted && state.editable_v3() {
        // An unsent deletion was canceled while this category was disabled.
        // Verify the path is still absent before accepting the remote deletion.
        return Ok(Plan::Acknowledge { same: false });
    } else if local.deleted
        || local.path != base.path
        || local.hash != base.hash
        || local.v3 != base.v3
    {
        return Ok(Plan::Finish(Action::Defer));
    }
    if !row.deleted
        && source != path
        && !same
        && (conflict || local.deleted || row.v3 != base.v3 || row.hash != base.hash)
    {
        return Ok(Plan::Finish(Action::Defer));
    }

    if local.deleted || same {
        return Ok(Plan::Acknowledge { same });
    }
    // Settings prefer the remote revision. Keep the verified edit in
    // trash instead of publishing a conflict file under a plugin directory.
    if conflict && !config_delete {
        return Ok(Plan::Conflict(
            state.conflict_path().ok_or("Missing conflict path")?,
        ));
    }
    Ok(Plan::Move)
}

pub(super) fn same_revision(base: &BaseRow, row: &RemoteRow) -> Result<bool, &'static str> {
    if row.revision <= base.revision {
        // A replica upgraded in place may still identify this exact
        // revision by its v2 blob ID.
        let same_root = match (&base.v3, &row.v3) {
            (None, Some(_)) if base.deleted && row.deleted => true,
            (None, Some(info)) => matches!(info.content_ref, Some(ContentRef::WholeV2(root))
                if base.blob_id.as_ref() == Some(&root.to_string())),
            _ => row.v3 == base.v3,
        };
        if row.revision == base.revision
            && same_root
            && row.hash == base.hash
            && row.path == base.path
            && row.deleted == base.deleted
        {
            return Ok(true);
        }
        return Err("Stale or conflicting remote revision");
    }
    Ok(false)
}
