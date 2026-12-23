//! A path change first records its authenticated remote revision. If the
//! process stops after the file operation, retry checks the same destination.
use super::*;
use crate::{application::pull::PullStore, pull::Marker};
use download::{InstallBase, RevisionMetadata};
mod apply;
mod collision;
mod movement;
mod paths;
mod plan;
mod prepare;
mod recovery;
use apply::Apply;
use paths::Paths;
use plan::{Plan, plan_change};
use prepare::Admission;

// An interrupted rename can instead be carrying an edit or replacing
// unmodified content. Only a conflict has a draft to refresh in place.
pub(super) fn recorded_conflict(state: &StateRow, old: &RemoteRow) -> Option<String> {
    let plan = plan_change(state, old, old.path.as_deref()?, &Incoming::Recorded, false).ok()?;
    match plan {
        Plan::Conflict(name) => Some(name),
        _ => None,
    }
}

pub(super) enum Action {
    Install,
    Done,
    Defer,
    Rescan(Box<Rescan>),
}

pub(super) struct Observation {
    pub watch: crate::coordinator::Watch,
    pub state: Option<Box<StateRow>>,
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
    // A local rename can be followed by a separate create at the old
    // name. If the edits conflict, publish the remote bytes at the moved
    // name instead. Apply rechecks both claims under the path locks.
    async fn conflict_keeps_move(
        &self,
        state: &StateRow,
        row: &RemoteRow,
        plan: &Plan,
    ) -> Result<bool, H::Error> {
        if !matches!(plan, Plan::Conflict(_)) || row.deleted || row.path != state.base.path {
            return Ok(false);
        }
        let (Some(base), Some(source)) = (
            state.base.path.as_deref(),
            state.local.as_ref().and_then(|l| l.live_path()),
        ) else {
            return Ok(false);
        };
        if source == base {
            return Ok(false);
        }
        let entry = state.entry_id.parse().map_err(H::invalid)?;
        let owner = self.ownership(entry, &[base, source]).await?;
        Ok(owner.state.as_ref() == Some(state) && owner.recreated_source())
    }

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
            && let Some(record) = record
                .as_ref()
                .filter(|r| r.dirty || r.has_pending_install())
            && !Box::pin(self.reconcile_pending(
                record,
                &row,
                &item.encrypted_metadata,
                None,
                replay,
            ))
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
        observed: Option<Observation>,
    ) -> Result<bool, H::Error> {
        let blocks = &self.blocks;
        let revision = target.revision;
        let path = target.path.clone();
        // Reuse the page lookup to plan an independent install. A changed
        // key goes through resolution, and install_reserved still compares
        // the exact state under the entry and path locks before the GET.
        let (action, base) =
            if let Some(observed) = observed.filter(|o| o.watch.current(&target.resources())) {
                (Action::Install, InstallBase::Observed(observed.state))
            } else {
                let action = self
                    .resolve(
                        target.revision,
                        target.row.clone(),
                        &remote.encrypted_metadata,
                        Incoming::File(&remote, &target),
                    )
                    .await?;
                (action, InstallBase::Lookup)
            };
        let applied = match action {
            Action::Done => true,
            Action::Defer | Action::Rescan(_) => false,
            Action::Install => {
                let result = blocks
                    .install_authenticated(&remote, &target, self.read_only, base)
                    .await?;
                if let Installation::Collision(draft) = result {
                    match Box::pin(self.resolve_draft(*draft, &remote, &target)).await {
                        Err(e) if blocks.host.defer_install_error(&e)? => false,
                        result => matches!(result?, Action::Done),
                    }
                } else {
                    self.finish_install(result, revision, self.read_only)
                        .await?
                }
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
            Installation::Deferred | Installation::Collision(_) => Ok(false),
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
            && record.restore_intent().is_some()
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
        if !state.keys_available(blocks.version)
            || state.dirty.as_ref().is_some_and(|p| p.displacing())
        {
            return Ok(Action::Defer);
        }
        if let Some(output) = state.merge_output() {
            let Some(current) = Box::pin(self.recover_merge_output(&state, &row, output)).await?
            else {
                return Ok(Action::Defer);
            };
            state = current;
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
        if row.revision > state.base.revision
            && state
                .dirty
                .as_ref()
                .is_some_and(|p| p.op == Operation::Delete)
            && state.editable_v3(blocks.version)
            && let Some(edit) = self.replacement_before_pull(&state).await?
        {
            state = edit;
        }
        let pending =
            (state.dirty.is_some() && row.revision > state.base.revision).then(|| path.to_owned());
        let action = match self
            .plan_and_apply(state, revision, row, envelope, incoming)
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

    async fn plan_and_apply(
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
        // An unsubmitted create found under the path lock has a different ID
        // and no common base. Authenticate it before pricing the resolution.
        let (mut plan, draft) = if state.entry_id != row.entry_id {
            let (plan, file) = self.plan_draft(&state, &row, path).await?;
            (plan, Some(file))
        } else {
            (
                plan_change(&state, &row, path, &incoming, config_delete).map_err(H::invalid)?,
                None,
            )
        };
        let mut paths = Paths::new(&state, path, row.deleted, &plan);
        if paths.moved()
            && (host.config_path(&paths.source)? != rules::ConfigPath::Ordinary
                || host.config_path(&paths.base)? != rules::ConfigPath::Ordinary
                || !row.deleted && host.config_path(path)? != rules::ConfigPath::Ordinary)
        {
            return Ok(Action::Defer);
        }
        if let Plan::Conflict(ref copy) = plan
            && state.base.revision > 0
            && let Incoming::File(remote, target) = incoming
        {
            if let Some(result) = Box::pin(self.try_merge(&state, remote, target)).await? {
                return Ok(result);
            }
            if state.remote.as_ref() == Some(&row)
                && paths.base != path
                && (paths.source != path || state.merge_output().is_some())
            {
                if let Some(moved) =
                    Box::pin(self.align_before_conflict(&state, &row, paths.owned(), copy)).await?
                {
                    state = moved;
                    plan = plan_change(&state, &row, path, &incoming, config_delete)
                        .map_err(H::invalid)?;
                    paths = Paths::new(&state, path, row.deleted, &plan);
                } else if state.merge_output().is_some() {
                    return Ok(Action::Defer);
                }
            }
        }
        paths.keep_name |= blocks.conflict_keeps_move(&state, &row, &plan).await?;
        // An older client could stop after moving the edit back to the
        // remote name. Select that replay only for a journaled vacancy.
        // The locked apply step rechecks the vacancy and verifies the move.
        if paths.keep_name && matches!(plan, Plan::CarryEdit) && state.remote.as_ref() == Some(&row)
        {
            blocks.admit(&paths.source, false).await?;
            paths.keep_name = host.writer().exists(&paths.source).await?;
        }
        let conflict = match plan {
            Plan::Finish(action) => return Ok(action),
            Plan::AdvanceDeletion => {
                // Nothing remains installed for this ID. A different ID may
                // already own either path, so only compare and update the row.
                self.check()?;
                blocks.persist(Some(state), installed(row)).await?;
                return Ok(Action::Done);
            }
            Plan::Conflict(ref name) => Some((host.uuid()?, name.as_str())),
            _ => None,
        };
        let mut resources = paths.resources(&row.entry_id, conflict);
        if draft.is_some() {
            resources.entries.push(state.entry_id.clone());
        }
        let change = Change {
            revision,
            incoming,
            replacing: plan.replaces_content(row.deleted),
            plan: &plan,
            draft,
            resources,
            paths,
            conflict,
        };

        let (mut attempt, limit, can_verify_ack) =
            match blocks.price_change(&change, &state, &row).await? {
                Admission::Defer => return Ok(Action::Defer),
                Admission::Rescan => return Ok(Action::recheck(Rescan::source(state))),
                Admission::Reserve {
                    bytes,
                    purpose,
                    kind,
                    limit,
                    can_verify_ack,
                } => (
                    blocks
                        .reserved(&change.paths.target, bytes, purpose, kind)
                        .await?,
                    limit,
                    can_verify_ack,
                ),
            };
        attempt.host.limit_verification(limit);
        // Stage and verify before locking. Resolve replay only once a legacy
        // whole-file replacement has supplied its authenticated digest.
        let mut ready = if let Some((remote, target)) = change.replacement() {
            let (stage, hash) =
                Box::pin(attempt.prepare_replacement(remote, target, change.paths.install()))
                    .await?;
            row.hash = Some(hash);
            Some(stage)
        } else {
            None
        };
        let replay = state.remote.as_ref() == Some(&row);
        if !change.can_publish(&attempt, &row) {
            return Ok(Action::Defer);
        }
        let _guard = attempt
            .coordinator
            .acquire(&change.resources, &[])
            .await
            .unwrap();
        let apply = Apply {
            blocks: &attempt,
            change: &change,
            events: self.events,
            check: &|| self.check(),
            limit,
            can_verify_ack,
            ready: &mut ready,
            replay,
        };
        apply.run(state, row, envelope).await
    }
}

struct Change<'a> {
    revision: Revision,
    incoming: Incoming<'a>,
    plan: &'a Plan,
    draft: Option<FileDigest>,
    replacing: bool,
    paths: Paths,
    conflict: Option<(Id, &'a str)>,
    resources: Resources,
}

impl Change<'_> {
    fn may_have_published(&self, state: &StateRow) -> bool {
        self.paths.moved() || state.base.revision == 0 && self.conflict.is_some()
    }

    fn replacement(&self) -> Option<(&Remote, &Target)> {
        match self.incoming {
            Incoming::File(remote, target) if self.replacing => Some((remote, target)),
            _ => None,
        }
    }

    fn can_publish<H: Host, T: Tables<Error: Into<H::Error>>>(
        &self,
        blocks: &Blocks<'_, H, T>,
        row: &RemoteRow,
    ) -> bool {
        !self.replacing || blocks.can_create_at(row, self.paths.install())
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
