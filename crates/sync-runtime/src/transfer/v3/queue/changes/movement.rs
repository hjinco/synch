//! Resolve the local side of a move, removal or conflict. Replays use the
//! journal to verify an existing destination before trusting the vacancy.
use super::{
    Action, Apply, FileDigest, Host, Plan, Rescan, ResourceStage, Writer, installed, manifest,
    resolved,
};
use sync_resources::transfer::Direction;
use sync_trace::evidence::pull::{Method, Pull, SourceCheck};
use sync_vault_store::{PushWrite, RemoteRow, StateRow, Tables};

impl<H: Host, T: Tables<Error: Into<H::Error>>, M: manifest::Stage<H>, W: manifest::Stage<H>>
    Apply<'_, H, T, M, W>
{
    pub(super) async fn move_local(
        self,
        mut state: StateRow,
        row: RemoteRow,
        exists: bool,
    ) -> Result<Action, H::Error> {
        if !exists && !self.replay {
            return Ok(Action::Defer);
        }
        let blocks = self.blocks;
        let host = &blocks.host;
        let change = self.change;
        let paths = &change.paths;
        let local = state
            .local
            .as_ref()
            .ok_or_else(|| H::invalid("Missing local source"))?;
        if !host.reader().is_some_and(|r| r.verifies(self.limit)) {
            return Ok(Action::Defer);
        }
        let hash = local
            .hash
            .clone()
            .ok_or_else(|| H::invalid("Missing local digest"))?;
        if exists
            && (!host.fits_verification(&paths.source).await?
                || blocks
                    .stage(ResourceStage::ReadAndHash, host.local_hash(&paths.source))
                    .await?
                    != hash)
        {
            blocks.pull_state(&state, || Pull::Source(SourceCheck::Changed));
            if change.draft.is_some() {
                blocks.coordinator.request_rescan();
            }
            return Ok(Action::recheck(Rescan::source(state)));
        }
        if matches!(change.plan, Plan::KeepName) {
            if !exists {
                return Ok(Action::Defer);
            }
            return blocks.finish_moved(state, row, &paths.source, None).await;
        }
        if matches!(change.plan, Plan::CarryEdit) {
            if paths.source == paths.install() {
                if !exists {
                    return Ok(Action::Defer);
                }
                return self.carry_edit(state, row, &hash).await;
            }
            if paths.base == paths.target && exists {
                // The local name was recreated after planning a legacy replay.
                return Ok(Action::Defer);
            }
        }

        let copy = if let Some((id, name)) = change.conflict {
            let preserve = host.conflict_policy()?.preserve_copy(true);
            if (!exists || preserve) && host.exclusion(name).await?.excluded() {
                return Ok(Action::Defer);
            }
            // A previous policy may already have published the copy.
            // Never discard it if the setting changed during a restart.
            let published = if !exists && self.replay {
                blocks.admit(name, Direction::Download).await?;
                host.writer().exists(name).await?
            } else {
                false
            };
            if published || preserve {
                blocks.pull_state(&state, || Pull::Preserve {
                    already_saved: published,
                });
            }
            (published || preserve).then_some((id, name))
        } else {
            None
        };
        let destination = copy
            .map(|(_, name)| name)
            .or((!row.deleted && !change.replacing).then_some(paths.target.as_str()));
        if self.blocked(&state, &row) || !self.supported(&row, exists, destination) {
            return Ok(Action::Defer);
        }
        if let Some(to) = destination {
            blocks.admit(to, Direction::Download).await?;
            if exists && host.writer().exists(to).await? {
                return Ok(Action::Defer);
            }
        }
        let draft = if let Some((id, name)) = copy {
            let Some(draft) = blocks
                .copy_draft(id, name, &hash, self.limit, false)
                .await?
            else {
                return Ok(Action::Defer);
            };
            Some(draft)
        } else {
            None
        };
        if self.blocked(&state, &row) {
            return Ok(Action::Defer);
        }
        let previous = state.remote.clone();
        self.record_head(&mut state, &row, Some(self.limit)).await?;
        (self.check)()?;
        blocks.admit(&paths.source, Direction::Download).await?;
        if let Some(to) = destination {
            blocks.admit(to, Direction::Download).await?;
        }
        if self.blocked(&state, &row) || !self.supported(&row, exists, destination) {
            return Ok(Action::Defer);
        }
        // Suppress watcher echoes until the entry write completes, including
        // the conflict copy's new identity. Cancellation drops the hold.
        let _hold = self.events.hold(
            [paths.source.as_str(), paths.install()].into_iter().chain(
                change
                    .conflict
                    .filter(|_| draft.is_some())
                    .map(|(_, name)| name),
            ),
        );
        let moved = self
            .move_checked(&state, &row, exists, destination, &hash)
            .await?;
        // A recovery fence leaves the journal authoritative even if the
        // writer did not start. Do not roll it back as a declined move.
        if self.blocked(&state, &row) {
            return Ok(Action::Defer);
        }
        if !moved {
            return Ok(Action::recheck(
                previous.and_then(|r| Rescan::declined(state, r)),
            ));
        }
        if copy.is_some() {
            blocks.pull_state(&state, || Pull::Preserved);
        }
        (self.check)()?;
        if matches!(change.plan, Plan::CarryEdit) {
            return self.carry_edit(state, row, &hash).await;
        }
        self.finish_move(state, row, draft).await
    }

    async fn carry_edit(
        &self,
        state: StateRow,
        row: RemoteRow,
        hash: &str,
    ) -> Result<Action, H::Error> {
        // A metadata-only round trip can leave the authenticated base
        // at its old name while the verified edit lives at a new one.
        let path = self.change.paths.install();
        let mut next = installed(row);
        let file = FileDigest {
            length: self.limit,
            sha256: crate::execution::mutation::parse_digest(hash).map_err(H::invalid)?,
        };
        self.blocks
            .draft_edit(&mut next, self.change.revision.entry_id, path, file)
            .await?;
        self.blocks.admit(path, Direction::Upload).await?;
        self.blocks
            .write_block(PushWrite::observed(Some(state), next, false).queue_block())
            .await?;
        Ok(Action::Done)
    }

    fn supported(&self, row: &RemoteRow, exists: bool, destination: Option<&str>) -> bool {
        let host = &self.blocks.host;
        let writes = host.writes(&self.change.paths.source);
        let authorized = match destination {
            // A completed rename can be verified without writing again.
            Some(_) if !exists && self.replay => true,
            Some(to) => writes.rename && host.writes(to).rename,
            None => writes.remove,
        };
        authorized
            && host.reader().is_some_and(|r| r.verifies(self.limit))
            && self.change.can_publish(self.blocks, row)
    }

    async fn move_checked(
        &self,
        state: &StateRow,
        row: &RemoteRow,
        exists: bool,
        destination: Option<&str>,
        hash: &str,
    ) -> Result<bool, H::Error> {
        let blocks = self.blocks;
        let host = &blocks.host;
        let writer = host.writer();
        let paths = &self.change.paths;
        if let Some(to) = destination
            && !exists
            && self.replay
            && !matches!(host.reader(), Some(manifest::Reader::Snapshot { .. }))
        {
            return Ok(writer.exists(to).await?
                && blocks
                    .stage(ResourceStage::ReadAndHash, host.local_hash(to))
                    .await?
                    == hash
                && !writer.exists(&paths.source).await?);
        }
        blocks
            .stage(ResourceStage::ReadAndHash, async {
                blocks.admit(&paths.source, Direction::Download).await?;
                if let Some(to) = destination {
                    blocks.admit(to, Direction::Download).await?;
                }
                if !self.supported(row, exists, destination)
                    || !blocks
                        .still_owns_files(
                            state,
                            &paths.owned(),
                            &[
                                &paths.source,
                                paths.install(),
                                destination.unwrap_or(&paths.source),
                            ],
                        )
                        .await?
                {
                    return Ok(false);
                }
                if self.change.replacing
                    && exists
                    && paths.install() != paths.source
                    && writer.exists(paths.install()).await?
                {
                    return Ok(false);
                }
                if self.blocked(state, row) {
                    return Ok(false);
                }
                blocks.check(&paths.source, Direction::Download)?;
                let method = if destination.is_none() {
                    Method::Remove
                } else if self.change.conflict.is_some() {
                    Method::MoveToCopy
                } else {
                    Method::Move
                };
                let write = blocks.writing(state, &paths.source, method, destination);
                write.verified(
                    if matches!(self.change.plan, Plan::Conflict { .. })
                        && paths.base != paths.source
                        && paths.source == paths.target
                    {
                        host.move_aligned_conflict(
                            &paths.source,
                            destination,
                            hash,
                            self.change.revision,
                        )
                        .await
                    } else {
                        host.move_checked(&paths.source, destination, hash, self.change.revision)
                            .await
                    },
                )
            })
            .await
    }

    async fn finish_move(
        self,
        state: StateRow,
        row: RemoteRow,
        draft: Option<PushWrite>,
    ) -> Result<Action, H::Error> {
        let paths = &self.change.paths;
        let blocks = self.blocks;
        // Keep the first-pull journal across publication under either
        // policy. A restart needs the source digest and possible copy name.
        if self.change.may_have_published(&state)
            && let Some(stage) = self.ready.take()
        {
            let install = paths.install();
            let published = self.replay
                && blocks.host.writer().exists(install).await?
                && blocks.matches_incoming(&row, install).await?;
            if !published
                && !blocks
                    .create_replacement(stage, &row, install, &state, &paths.owned())
                    .await?
            {
                return Ok(Action::Defer);
            }
            return blocks.finish_moved(state, row, install, draft).await;
        }
        // Moving the edit to a copy or trash only vacates the source.
        // The remote file is installed after this transaction commits.
        let next = resolved(&state, &row, !self.change.replacing);
        blocks
            .commit_move(PushWrite::observed(Some(state), next, false), draft)
            .await?;
        self.publish(row).await
    }
}
