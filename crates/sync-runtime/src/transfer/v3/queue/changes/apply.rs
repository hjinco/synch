//! Apply one prepared change while the caller holds every affected path.
//! A successful journal write is followed by another ownership check before
//! moving bytes. Watcher suppression lasts through the final entry write.
use super::{
    Action, Blocks, Change, Host, Incoming, Plan, ResourceStage, dispatch, manifest, replacement,
    resolved,
};
use crate::{
    local::events::EventGate,
    transfer::v3::{Confirmation, TransferChange, evidence::pull as log},
};
use replacement::Replacement;
use sync_content::Operation;
use sync_core::planner::pull::install::{
    Apply as Command, Displaced, Occupied, Replacement as Check,
};
use sync_resources::transfer::Direction;
use sync_vault_io::Writer;
use sync_vault_store::{RemoteRow, StateRow, Tables};

pub(super) struct Apply<'a, H: Host, T, M, W> {
    pub blocks: &'a Blocks<'a, H, T>,
    pub change: &'a Change<'a>,
    pub events: &'a EventGate,
    pub check: &'a dyn Fn() -> Result<(), H::Error>,
    pub limit: u64,
    pub can_verify_ack: bool,
    pub replay: bool,
    pub ready: &'a mut Option<Replacement<H::Bytes, M, W>>,
}

impl<H: Host, T: Tables<Error: Into<H::Error>>, M: manifest::Stage<H>, W: manifest::Stage<H>>
    Apply<'_, H, T, M, W>
{
    pub(super) fn blocked(&self, state: &StateRow, row: &RemoteRow) -> bool {
        let coordinator = &self.blocks.coordinator;
        coordinator.recovery_pending(&row.entry_id)
            || (row.entry_id != state.entry_id && coordinator.recovery_pending(&state.entry_id))
    }

    pub(super) async fn run(
        self,
        state: StateRow,
        row: RemoteRow,
        envelope: &str,
    ) -> Result<Action, H::Error> {
        (self.check)()?;
        let paths = &self.change.paths;
        self.blocks
            .admit(&paths.source, Direction::Download)
            .await?;
        self.blocks
            .admit(&paths.target, Direction::Download)
            .await?;
        if paths.base != paths.source && paths.base != paths.target {
            self.blocks.admit(&paths.base, Direction::Download).await?;
        }
        let owner = self
            .blocks
            .ownership(self.change.revision.entry_id, &paths.owned())
            .await?;
        if self.blocked(&state, &row) {
            return Ok(Action::Defer);
        }
        if let Some(file) = self.change.draft {
            if owner.local_draft() != Some(&state)
                || !self.blocks.host.writer().exists(&paths.source).await?
            {
                return Ok(Action::Defer);
            }
            // Whole-file payloads may only supply a digest after staging.
            if row.hash.as_ref() == Some(&super::digest(&file.sha256)) {
                return self.accept_draft(state, row, file.length).await;
            }
            return self.move_local(state, row, true).await;
        }
        if owner.state.as_ref() != Some(&state) {
            return Err(H::invalidated(TransferChange::RemoteEdit));
        }
        if let Some(moved) = owner.replacing_move() {
            let displaced = Displaced {
                versioned: row.v3.is_some(),
                authorized: state
                    .dirty
                    .as_ref()
                    .is_some_and(|p| p.queued_block() || dispatch::matches_echo(p, &row, envelope)),
                deleted: row.deleted,
                moved: paths.moved(),
                claimed: moved.base.path == row.path,
                staged: self.ready.is_some(),
            };
            let ack = self.change.plan.acknowledgement().is_some();
            let result = displaced.resolve(ack);
            self.blocks
                .pull_state(&state, || log::displaced(displaced, ack, result));
            match result {
                Occupied::Defer => return Ok(Action::Defer),
                Occupied::CheckVacancy
                    if self.blocks.host.writer().exists(&paths.target).await? =>
                {
                    return Ok(Action::Defer);
                }
                Occupied::CheckVacancy | Occupied::Retire => {}
            }
            let next = resolved(&state, &row, false);
            self.blocks.persist(Some(state), next).await?;
            return self.publish(row).await;
        }
        if !owner.permits(&[&paths.source, paths.install()])
            || paths.keep_name
                && !owner.recreated_source()
                && self.blocks.host.writer().exists(&paths.base).await?
        {
            return Ok(Action::Defer);
        }
        let change = self.change;
        if matches!(change.plan, Plan::Acknowledge { .. })
            && state
                .dirty
                .as_ref()
                .is_some_and(|p| dispatch::matches_echo(p, &row, envelope))
        {
            self.blocks
                .observe_edit(&state, || sync_trace::evidence::push::Push::ExactEcho);
            self.blocks
                .acknowledge(
                    state,
                    row,
                    change.revision.entry_id,
                    Confirmation::Pull(None),
                )
                .await?;
            return Ok(Action::Done);
        }
        let writer = self.blocks.host.writer();
        let paths = &change.paths;
        let exists = writer.exists(&paths.source).await?;
        let install = paths.install();
        // An unrelated destination must remain untouched, even if it has
        // the same bytes. Only a journal can prove a previous publication.
        let check = Check {
            replay: self.replay,
            recorded: matches!(change.incoming, Incoming::Recorded),
            replacing: change.replacing,
            source_exists: exists,
        };
        if check.check_destination(paths.source != install) && writer.exists(install).await? {
            return Ok(Action::Defer);
        }
        // The separate draft at the old name may have been moved or
        // deleted since the remote bytes were published. Probe the local
        // destination under the journal even if planning now chose the base.
        let published = if change.conflict.is_some() && paths.base == paths.target {
            paths.source.as_str()
        } else {
            install
        };
        let confirmed = check.check_publication()
            && change.may_have_published(&state)
            && (change.conflict.is_none() || paths.source == published)
            && writer.exists(published).await?
            && self.blocks.matches_incoming(&row, published).await?;
        let ack = change.plan.acknowledgement();
        let result = check.apply(ack, confirmed);
        self.blocks
            .pull_state(&state, || log::replacement(check, ack, confirmed, result));
        match result {
            Command::FinishPublished => self.finish_published(state, row, published).await,
            Command::Defer => Ok(Action::Defer),
            Command::Accept { same } => self.accept(state, row, exists, same).await,
            Command::Move => self.move_local(state, row, exists).await,
        }
    }

    async fn finish_published(
        &self,
        state: StateRow,
        row: RemoteRow,
        path: &str,
    ) -> Result<Action, H::Error> {
        if let Some((id, name)) = self.change.conflict {
            // A published replacement can be visible at the old local
            // name while its conflict copy still lacks an entry. If the
            // policy changed after the move, wait for permission to check.
            if self.blocks.host.exclusion(name).await?.excluded() {
                return Ok(Action::Defer);
            }
            self.blocks.admit(name, Direction::Download).await?;
            if self.blocks.host.writer().exists(name).await? {
                let Some(hash) = state.local.as_ref().and_then(|l| l.hash.as_deref()) else {
                    return Ok(Action::Defer);
                };
                let Some(copy) = self
                    .blocks
                    .copy_draft(id, name, hash, self.limit, true)
                    .await?
                else {
                    return Ok(Action::Defer);
                };
                return self.blocks.finish_moved(state, row, path, Some(copy)).await;
            }
        }
        self.blocks.finish_moved(state, row, path, None).await
    }

    async fn accept(
        self,
        mut state: StateRow,
        row: RemoteRow,
        exists: bool,
        same: bool,
    ) -> Result<Action, H::Error> {
        let blocks = self.blocks;
        let paths = &self.change.paths;
        let path = paths.target.as_str();
        let length = row.v3.as_ref().and_then(|v| v.length).unwrap_or(0);
        if same {
            if paths.source != path && exists
                || !blocks.host.writer().exists(path).await?
                || !self.can_verify_ack
            {
                return Ok(Action::Defer);
            }
            let (hash, _) = blocks
                .stage(
                    ResourceStage::ReadAndHash,
                    blocks.host.upload_digest(path, length),
                )
                .await?;
            if Some(hash) != row.hash {
                return Ok(Action::Defer);
            }
        } else if exists {
            return Ok(Action::Defer);
        }
        if paths.moved()
            && let Some(stage) = self.ready.take()
        {
            let _hold = self.events.hold([path]);
            self.record_head(&mut state, &row, None).await?;
            if !blocks
                .create_replacement(stage, &row, path, &state, &paths.owned())
                .await?
            {
                return Ok(Action::Defer);
            }
            return blocks.finish_moved(state, row, path, None).await;
        }
        let completed = same && state.dirty.as_ref().is_some_and(|edit| edit.queued_block());
        let next = resolved(&state, &row, same);
        blocks.persist(Some(state), next).await?;
        if completed {
            blocks
                .host
                .file_completed(Direction::Download, path, Operation::Upsert, row.revision);
        }
        self.publish(row).await
    }

    /// Keep the installed base until the filesystem operation is durable.
    pub(super) async fn record_head(
        &self,
        state: &mut StateRow,
        row: &RemoteRow,
        verified_size: Option<u64>,
    ) -> Result<(), H::Error> {
        if self.replay {
            return Ok(());
        }
        if let Some(file) = self.change.draft {
            *state = self.journal_draft(state, row, file).await?;
            return Ok(());
        }
        let old = state.clone();
        // A legacy source can lack a size. Keep its verified bound so replay
        // can check the trash capture even after the file moved.
        if let (Some(size), Some(local)) = (verified_size, &mut state.local)
            && local.v3.is_none()
        {
            local.local_size = Some(size as f64);
        }
        state.remote = Some(row.clone());
        self.blocks.persist(Some(old), state.clone().into()).await
    }

    pub(super) async fn publish(self, row: RemoteRow) -> Result<Action, H::Error> {
        match self.ready.take() {
            Some(stage) => Box::pin(self.blocks.publish_replacement(stage, row)).await,
            None => Ok(Action::Done),
        }
    }
}
