mod append;
mod displaced;
use super::dispatch::{BeforeRefresh, Decision};
use super::*;
use crate::execution::projection::Cast;
use crate::execution::selection::{Marker, PullStore};
use sync_core::planner::recovery::dispatch::Resume;

impl<H: Host, T: Tables<Error: Into<H::Error>>, S: PullStore<Error = H::Error>> Queue<'_, H, T, S> {
    async fn protect_dispatch(
        &self,
        replay: &mut selection::Replay,
        entry: Id,
        local_path: &str,
        head: &RemoteRow,
    ) -> Result<(), H::Error> {
        self.check()?;
        // A live rename claims its destination even if recovery stops
        // before the local file moves. A deletion has no new name to claim.
        let path = if head.deleted {
            local_path
        } else {
            head.path
                .as_deref()
                .ok_or_else(|| H::invalid("Missing pending path"))?
        };
        let revision = head.revision;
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
    // outstanding dispatch or interrupted install before choosing which
    // bytes to merge or preserve.
    pub(super) async fn reconcile_pending(
        &self,
        record: &store::Record,
        row: &RemoteRow,
        envelope: &str,
        download: Option<(&Remote, &Target)>,
        replay: &mut selection::Replay,
    ) -> Result<bool, H::Error> {
        let mut state = record.state();
        if state.has_chained_move() || state.dirty.as_ref().is_some_and(|p| p.displacing()) {
            return Ok(false);
        }
        if row.v3.is_some()
            && row.revision > state.base.revision
            && let Some(path) = state.base.path.as_deref()
            && state.deleting_v3_path(path, self.blocks.version)
            && !Box::pin(self.restore_displaced_move(&state, path, row, replay)).await?
        {
            return Ok(false);
        }
        // A single echo cannot take the remote path of another
        // dispatched rename. Replay their receipts together on push.
        if state
            .dirty
            .as_ref()
            .is_some_and(|p| dispatch::matches_echo(p, row, envelope))
            && self.blocks.waits_for_destination(&state).await?
        {
            return Ok(false);
        }
        let decision =
            dispatch::decide(&state, row, envelope, |id| replay.marked(id)).map_err(H::invalid)?;
        #[cfg(feature = "test-support")]
        self.blocks.planned_row(&row.entry_id, &decision);
        let (entry, path, before) = match decision {
            Decision::Continue => {
                if record.has_pending_install() && record.is_dirty() == state.dirty.is_some() {
                    return self.refresh_source(&state, row, download, replay).await;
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
                self.protect_dispatch(replay, entry, path, row).await?;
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
        // A rejection can mark the old name before the winning revision
        // is known. Update that claim before any receipt or draft write.
        self.protect_dispatch(replay, entry, &path, row).await?;
        let receipt = if before == BeforeRefresh::RecoverReceipt {
            Some(
                self.blocks
                    .recover_receipt(&state, &path, &resources, Some(row))
                    .await?,
            )
        } else {
            None
        };
        self.check()?;
        if self.blocks.coordinator.recovery_pending(&state.entry_id) {
            return Ok(false);
        }
        let resume = before.resume(receipt);
        self.blocks
            .observe_edit(&state, || sync_trace::evidence::push::Push::Resume {
                before: before.cast(),
                receipt: receipt.cast(),
                result: resume.cast(),
            });
        #[cfg(feature = "test-support")]
        self.blocks.planned_row(&row.entry_id, resume);
        match resume {
            Resume::Defer => return Ok(false),
            Resume::Accepted => return Ok(true),
            Resume::Rescan => {
                // Revisit the protected head after the scan assigns live
                // names to their owners.
                if let Some(schedule) = self.schedule {
                    schedule.borrow_mut().queue(crate::driver::Work::Pull);
                }
                return Ok(false);
            }
            Resume::Reopen => {
                self.blocks.reopen_dispatch(&state).await?;
                state.dirty.as_mut().unwrap().reopen();
            }
            Resume::Refresh => {}
        }
        self.blocks.admit(&path, Direction::Download).await?;
        self.blocks.refresh_edit(state, &path, resources).await?;
        Ok(true)
    }
}
