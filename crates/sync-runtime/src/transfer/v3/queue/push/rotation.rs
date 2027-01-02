//! No member of a closed rename chain can release its remote path first.
//! Verify every owner, persist the dispatch set together, and only rotate
//! the index once all replies have been checked.
use super::*;
use std::collections::BTreeMap;
use sync_core::namespace::rotation::cycles;
pub(super) type Waiting = BTreeMap<String, StateRow>;

struct Dispatch {
    resources: Resources,
    journals: Vec<StateRow>,
    edits: Vec<Option<FileDigest>>,
    replay: bool,
}

impl<H: Host, T: Tables<Error: Into<H::Error>>, S: PullStore<Error = H::Error>> Queue<'_, H, T, S> {
    pub(super) fn publish_cycles(
        &self,
        waiting: &Waiting,
        run: &mut Run,
    ) -> impl Future<Output = Result<(), H::Error>> {
        Box::pin(async move {
            let edges = waiting.iter().filter_map(|(source, state)| {
                Some((source.as_str(), state.local.as_ref()?.live_path()?))
            });
            for order in cycles(edges) {
                let states: Vec<_> = order.iter().map(|path| &waiting[*path]).collect();
                self.publish_rotation(&states, run).await?;
            }
            Ok(())
        })
    }

    async fn prepare_rotation(&self, states: &[&StateRow]) -> Result<Dispatch, H::Error> {
        let blocks = &self.blocks;
        let mut paths = Paths::default();
        let mut resources = Resources {
            entries: vec![],
            paths: vec![],
        };
        let mut limit = 0;
        let invalid = || H::invalid("Invalid queued rotation");
        let mut replay = false;
        for state in states {
            let p = state.dirty.as_ref().ok_or_else(invalid)?;
            let local = state.local.as_ref().ok_or_else(invalid)?;
            let path = local.live_path().ok_or_else(invalid)?;
            let source = state.base.path.as_ref().ok_or_else(invalid)?;
            let fresh = p.queued_block();
            replay |= !fresh;
            if !paths.add(source)
                || !state.remote_matches_live_v3_base()
                || blocks.host.config_path(source)? != rules::ConfigPath::Ordinary
                || state.base.revision >= sync_platform::MAX_SAFE_INTEGER
                || p.displacing()
                || !p.matches_source(local, &state.base)
                || !state.keys_available(blocks.version)
                || p.blocked.is_some()
                || state.merge_output().is_some()
                || !fresh && (p.v3 != state.base.v3 || p.hash != state.base.hash)
                || !fresh && !blocks.receipt_at(p, sync_trace::evidence::push::CheckAt::Rotation)
            {
                return Err(invalid());
            }
            let length = p.v3.as_ref().and_then(|v| v.length).ok_or_else(invalid)?;
            limit = limit.max(length);
            resources.entries.push(state.entry_id.clone());
            resources.paths.push(path.to_owned());
        }
        let cost = blocks.move_cost(limit).ok_or_else(invalid)?;
        let attempt = blocks
            .reserve_move(&resources.paths[0], Direction::Upload, cost)
            .await?;
        let _guard = blocks.coordinator.acquire(&resources).await;
        if !blocks.owns_group(states.iter().copied()).await? {
            return Err(H::invalidated(TransferChange::PathOwner));
        }
        let mut journals = Vec::new();
        let mut edits = Vec::new();
        let mut writes = Vec::new();
        for (i, &state) in states.iter().enumerate() {
            let path = &resources.paths[i];
            self.check()?;
            attempt.admit(path, Direction::Upload).await?;
            if blocks.coordinator.recovery_pending(&state.entry_id) {
                return Err(H::invalidated(TransferChange::PathOwner));
            }
            let mut journal = state.clone();
            let mut edit = None;
            let p = state.dirty.as_ref().ok_or_else(invalid)?;
            if p.queued_block() {
                let digest = self
                    .pending_digest(state.entry_id.parse().map_err(H::invalid)?, path, p)
                    .await?;
                if !attempt.host.writer().exists(path).await?
                    || attempt
                        .stage(
                            ResourceStage::ReadAndHash,
                            attempt.host.upload_digest(path, digest.length),
                        )
                        .await?
                        != (super::digest(&digest.sha256), digest.length)
                {
                    return Err(H::invalidated(TransferChange::LocalMetadata));
                }
                // Publish only the name in the cycle. A queued save follows
                // on the acknowledged base. Replay rescans the untouched file.
                if p.v3 != state.base.v3 || p.hash != state.base.hash {
                    let next = blocks
                        .rename_draft(state.remote.clone().ok_or_else(invalid)?, path)
                        .await?;
                    (_, journal) = PushWrite::queued_edit(None, next);
                    edit = Some(digest);
                }
                journal
                    .dirty
                    .as_mut()
                    .ok_or_else(invalid)?
                    .dispatch(blocks.host.uuid()?, blocks.host.now());
                writes.push(PushWrite::observed(
                    Some(state.clone()),
                    journal.clone().into(),
                    false,
                ));
            }
            journals.push(journal);
            edits.push(edit);
        }
        if !writes.is_empty() {
            let result = blocks.commit_moves(writes).await;
            if blocks.coordinator.trace().enabled() {
                for (old, journal) in states.iter().zip(&journals) {
                    if old.dirty.as_ref().is_some_and(|p| p.queued_block()) {
                        blocks.journal_result(old, journal, result.is_ok());
                    }
                }
            }
            result?;
        }
        Ok(Dispatch {
            resources,
            journals,
            edits,
            replay,
        })
    }

    async fn publish_rotation(&self, states: &[&StateRow], run: &mut Run) -> Result<(), H::Error> {
        let blocks = &self.blocks;
        let invalid = || H::invalid("Invalid rotation dispatch");
        let Dispatch {
            resources,
            journals,
            edits,
            replay,
        } = self.prepare_rotation(states).await?;
        let replies = blocks.commit_rotation(&journals).await?;
        let _guard = blocks.coordinator.acquire(&resources).await;
        self.check()?;
        let _rescan = blocks.rescan_after_dispatch();
        // A batch can contain a mix of receipts and stale bases. Only
        // reopen proven rejections. Keep the remaining mutation IDs for
        // receipt replay until every member can advance together.
        let mut stale = false;
        for (journal, reply) in journals.iter().zip(&replies) {
            if matches!(reply, Err(e) if e.code == "stale_revision") {
                blocks.record_rejection(journal, reply).await?;
                run.stale(Stale {
                    entry_id: journal.entry_id.clone(),
                    base_revision: journal.base.revision,
                });
                stale = true;
            }
        }
        if stale {
            self.selection.remember(true);
            return Ok(());
        }
        let mut updates = Vec::new();
        let mut sequences = Vec::new();
        let mut acknowledgements = Vec::new();
        for ((journal, reply), edit) in journals.into_iter().zip(replies).zip(edits) {
            let seq = reply.map_err(|e| blocks.host.rejected(e))?;
            if blocks.coordinator.trace().enabled() {
                use sync_trace::evidence::push::{Preserved, Push};
                let cause = blocks.observe_edit(&journal, || Push::Acknowledging);
                acknowledgements.push((
                    cause,
                    if edit.is_some() {
                        Preserved::Edited
                    } else {
                        Preserved::NoDraft
                    },
                ));
            }
            let mut head = journal.remote.clone().ok_or_else(invalid)?;
            head.path.clone_from(&journal.local.as_ref().unwrap().path);
            head.revision += 1;
            head.updated_at = blocks.host.now();
            if let Some(file) = edit {
                let entry = head.entry_id.parse().map_err(H::invalid)?;
                let path = head.path.clone().ok_or_else(invalid)?;
                let mut next = installed(head);
                blocks.draft_edit(&mut next, entry, &path, file).await?;
                updates.push(PushWrite::observed(Some(journal), next, false).queue_block());
                run.resume();
            } else {
                updates.push(PushWrite::observed(Some(journal), installed(head), false));
            }
            sequences.push(seq);
        }
        for (write, (cause, _)) in updates.iter().zip(&acknowledgements) {
            blocks.next_edit(*cause, write.next.dirty.as_ref());
        }
        let result = blocks.commit_moves(updates).await;
        for (cause, what) in acknowledgements {
            blocks.ack_result(cause, what, result.is_ok());
        }
        result?;
        for ((seq, state), path) in sequences.into_iter().zip(states).zip(&resources.paths) {
            run.rotated(seq);
            blocks.host.file_completed(
                Direction::Upload,
                path,
                Operation::Upsert,
                state.base.revision + 1,
            );
        }
        (self.report)(progress(run))?;
        if replay {
            run.resume();
        }
        Ok(())
    }
}
