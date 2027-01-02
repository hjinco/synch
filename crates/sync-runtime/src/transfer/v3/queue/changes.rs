//! A path change first records its authenticated remote revision. If the
//! process stops after the file operation, retry checks the same destination.
use super::*;
use crate::execution::selection::{Marker, PullStore};
use download::InstallBase;
mod apply;
mod collision;
mod movement;
mod paths;
mod plan;
mod prepare;
mod recovery;
use apply::Apply;
use paths::Paths;
use plan::{Plan, conflict_path, plan_change};
use prepare::Admission;
use sync_core::incoming::{
    Finish,
    admission::{self, Admission as Lookup},
};
use sync_core::planner::{
    Planner,
    pull::{Context as PullContext, Deferred, Prepare},
    recovery::{Recover, Recovery, Snapshot, pending_install},
};

// An interrupted rename can instead be carrying an edit or replacing
// unmodified content. Only a conflict has a draft to refresh in place.
pub(super) fn recorded_conflict(state: &StateRow, old: &RemoteRow) -> Option<String> {
    let plan = plan_change(
        state,
        old,
        old.path.as_deref()?,
        &Incoming::Recorded,
        false,
        None,
    )
    .ok()?;
    conflict_path(&plan, state, old).ok()?
}

pub(super) enum Action {
    Install,
    Done,
    Defer,
    Rescan(Box<Rescan>),
}

pub(super) struct Observation {
    pub watch: crate::execution::coordinator::Watch,
    pub state: Option<Box<StateRow>>,
}

impl From<Finish> for Action {
    fn from(value: Finish) -> Self {
        match value {
            Finish::Defer => Self::Defer,
            Finish::Install => Self::Install,
            Finish::Done => Self::Done,
        }
    }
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
        if !matches!(plan, Plan::Conflict { .. }) || row.deleted || row.path != state.base.path {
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
        let Some(opened) = self.open_metadata(revision, blob_id, wire).await? else {
            return Ok(None);
        };
        let row = RemoteRow {
            entry_id,
            path: Some(opened.meta.path),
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
        Ok(Some((row, opened.legacy)))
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
        let revision = item.revision();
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
        if !settings_only && record.is_none() && !replay.marked(item.entry_id) {
            let violations = rules::violations(path);
            // A historical spelling with trailing spaces or dots cannot be
            // installed. With no local state to reconcile, consume only the
            // authenticated tombstone; never resolve or rewrite its path.
            if !violations.is_empty()
                && violations
                    .iter()
                    .all(|v| v.code == rules::Code::WindowsTrailingSpaceOrDot)
                && rules::normalize(path) == path
            {
                self.check()?;
                return Ok(true);
            }
        }
        if settings_only
            && (blocks.host.config_path(path)? != rules::ConfigPath::Enabled
                || record
                    .as_ref()
                    .is_some_and(|r| r.is_dirty() || r.base_path.as_deref() != Some(path)))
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
                .filter(|r| r.is_dirty() || r.has_pending_install())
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
                        Err(e) if blocks.defer_install_error(Some(revision.entry_id), &e)? => false,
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
                blocks.admit(&path, Direction::Download).await?;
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
        let observed = record
            .as_ref()
            .map(|r| crate::execution::observation::record(r).input());
        let lookup = admission::admit(observed, row.deleted, self.read_only);
        blocks.pull_row(&row, || {
            evidence::pull::admission(observed, row.deleted, self.read_only, lookup)
        });
        let mut state = match lookup {
            Lookup::Finish(action) => {
                #[cfg(feature = "test-support")]
                blocks.host.planned_file(
                    crate::execution::observation::entry_id(revision.entry_id),
                    crate::driver::trace::Project::project(action),
                );
                return Ok(action.into());
            }
            Lookup::PendingOnReplica => {
                return Err(H::invalid(crate::session::PENDING_CHANGES));
            }
            Lookup::Inspect => record
                .ok_or_else(|| H::invalid("Missing entry observation"))?
                .state(),
        };
        let mut recovery = Recovery::default();
        loop {
            let base = state.base.revision;
            let snapshot = Snapshot {
                below_head: base < row.revision,
                install: state
                    .remote
                    .as_ref()
                    .filter(|r| r.v3.is_some() && pending_install(base, r.revision, row.revision)),
                merge: state.merge_output(),
                editable_delete: state
                    .dirty
                    .as_ref()
                    .is_some_and(|p| p.op == Operation::Delete)
                    && state.editable_v3(blocks.version),
                blocked: state.has_chained_move()
                    || !state.keys_available(blocks.version)
                    || state.dirty.as_ref().is_some_and(|p| p.displacing())
                    || blocks.coordinator.recovery_pending(&state.entry_id),
            };
            let log = blocks
                .coordinator
                .trace()
                .enabled()
                .then(|| evidence::pull::recovery_input(&recovery, &snapshot));
            let command = recovery.next(snapshot);
            if let Some(input) = log {
                blocks.pull_state(&state, || sync_trace::evidence::pull::Pull::Recover {
                    input,
                    result: crate::driver::trace::recovery(&command),
                });
            }
            #[cfg(feature = "test-support")]
            if let Some(step) = crate::driver::trace::recovery(&command) {
                blocks.host.planned_file(
                    crate::execution::observation::entry_id(revision.entry_id),
                    step,
                );
            }
            match command {
                Recover::Defer => return Ok(Action::Defer),
                Recover::Merge(output) => {
                    let Some(current) =
                        Box::pin(self.recover_merge_output(&state, &row, output, false)).await?
                    else {
                        return Ok(Action::Defer);
                    };
                    state = current;
                }
                Recover::Install(old) => {
                    if !Box::pin(self.recover_install(&state, old, &row)).await? {
                        return Ok(Action::Defer);
                    }
                    let Some(current) = store::by_id(blocks.tables, &row.entry_id)
                        .await
                        .map_err(Into::into)?
                    else {
                        return Ok(Action::Defer);
                    };
                    if !recovery.advanced(
                        old.revision,
                        state.local.is_some(),
                        crate::execution::observation::record(&current),
                        self.read_only,
                    ) {
                        return Ok(Action::Defer);
                    }
                    state = current.state();
                }
                Recover::CheckReplacement => {
                    if let Some(edit) = self.replacement_before_pull(&state).await? {
                        state = edit;
                    }
                }
                Recover::Apply => break,
            }
        }
        let pending =
            (state.dirty.is_some() && row.revision > state.base.revision).then(|| path.to_owned());
        let action = match self
            .plan_and_apply(state, revision, row, envelope, incoming)
            .await
        {
            Err(e) if blocks.defer_install_error(Some(revision.entry_id), &e)? => Action::Defer,
            other => other?,
        };
        let scan = match action {
            Action::Rescan(scan) => Some(scan),
            Action::Defer => None,
            other => return Ok(other),
        };
        match Planner::deferred(pending, scan) {
            Deferred::Protect { name, then_scan } => {
                self.hold_edit(revision, name).await?;
                if let Some(scan) = then_scan {
                    blocks.rescan_source(*scan, self.read_only).await?;
                }
            }
            Deferred::Scan(scan) => self.rescan(*scan, revision, self.read_only).await?,
            Deferred::Wait => {}
        }
        Ok(Action::Defer)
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
        let (plan, draft) = self
            .plan_incoming(&state, &row, path, &incoming, config_delete)
            .await?;
        let place = |state: &StateRow, plan: Plan| {
            blocks.pull_state(state, || {
                sync_trace::evidence::pull::Pull::Plan(crate::driver::trace::Project::project(
                    &plan,
                ))
            });
            #[cfg(feature = "test-support")]
            host.planned_file(
                crate::execution::observation::entry_id(revision.entry_id),
                crate::driver::trace::Project::project(&plan),
            );
            paths::place(state, path, row.deleted, plan, || {
                state.conflict_path_for(&row)
            })
            .map_err(H::invalid)
        };
        let mut placement = place(&state, plan)?;
        let paths = &placement.paths;
        let managed_move = paths.moved()
            && (host.config_path(&paths.source)? != rules::ConfigPath::Ordinary
                || host.config_path(&paths.base)? != rules::ConfigPath::Ordinary
                || !row.deleted && host.config_path(path)? != rules::ConfigPath::Ordinary);
        match placement.prepare(PullContext {
            has_base: state.base.revision > 0,
            live_payload: matches!(incoming, Incoming::File(..)),
            managed_move,
            replay: state.remote.as_ref() == Some(&row),
            merge_output: state.merge_output().is_some(),
        }) {
            Prepare::Defer => return Ok(Action::Defer),
            Prepare::Ready => {}
            Prepare::Conflict { merge, align } => {
                let Incoming::File(remote, target) = incoming else {
                    return Err(H::invalid("Missing conflict payload"));
                };
                let name = placement
                    .copy
                    .as_deref()
                    .ok_or_else(|| H::invalid("Missing conflict path"))?;
                if let Some(strategy) = merge
                    && let Some(result) =
                        Box::pin(self.try_merge(&state, remote, target, strategy)).await?
                {
                    return Ok(result);
                }
                if align {
                    if let Some(moved) =
                        Box::pin(self.align_before_conflict(&state, &row, paths.owned(), name))
                            .await?
                    {
                        state = moved;
                        let updated = plan_change(
                            &state,
                            &row,
                            path,
                            &incoming,
                            config_delete,
                            Some(blocks.coordinator.trace()),
                        )
                        .map_err(H::invalid)?;
                        placement = place(&state, updated)?;
                    } else if state.merge_output().is_some() {
                        return Ok(Action::Defer);
                    }
                }
            }
        }
        placement.paths.keep_name |= blocks
            .conflict_keeps_move(&state, &row, &placement.plan)
            .await?;
        if placement.probe_carried_edit(state.remote.as_ref() == Some(&row)) {
            blocks
                .admit(&placement.paths.source, Direction::Download)
                .await?;
            placement.paths.keep_name = host.writer().exists(&placement.paths.source).await?;
        }
        let sync_core::planner::paths::Placement { plan, paths, copy } = placement;
        match plan {
            Plan::Finish(action) => return Ok(action.into()),
            Plan::AdvanceDeletion => {
                // Nothing remains installed for this ID. A different ID may
                // already own either path, so only compare and update the row.
                self.check()?;
                blocks.persist(Some(state), installed(row)).await?;
                return Ok(Action::Done);
            }
            _ => {}
        }
        let conflict = match copy.as_deref() {
            Some(name) => Some((host.uuid()?, name)),
            None => None,
        };
        let mut resources = paths::resources(&paths, &row.entry_id, conflict);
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
        let _guard = attempt.coordinator.acquire(&change.resources).await;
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
