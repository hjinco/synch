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
        checkpoint: &mut PushCheckpoint,
        progress: &mut Progress,
        result: &mut PushResult,
    ) -> impl Future<Output = Result<(), H::Error>> {
        Box::pin(async move {
            let edges = waiting.iter().filter_map(|(source, state)| {
                Some((source.as_str(), state.local.as_ref()?.live_path()?))
            });
            for order in cycles(edges) {
                let states: Vec<_> = order.iter().map(|path| &waiting[*path]).collect();
                self.publish_rotation(&states, checkpoint, progress, result)
                    .await?;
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
        let mut reads = Vec::new();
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
                || state.base.revision >= crate::MAX_SAFE_INTEGER
                || p.upload_attempt().is_some()
                || p.displacing()
                || !p.matches_source(local, &state.base)
                || !state.keys_available(blocks.version)
                || p.blocked.is_some()
                || state.merge_output().is_some()
                || !fresh && (p.v3 != state.base.v3 || p.hash != state.base.hash)
                || !fresh && !blocks.receipt_valid(p.created_at)
            {
                return Err(invalid());
            }
            let length = p.v3.as_ref().and_then(|v| v.length).ok_or_else(invalid)?;
            limit = limit.max(length);
            resources.entries.push(state.entry_id.clone());
            resources.paths.push(path.to_owned());
            reads.extend([
                Lookup::RemotePath(source.clone()),
                Lookup::LocalPath(path.to_owned()),
            ]);
        }
        let cost = blocks.move_cost(limit).ok_or_else(invalid)?;
        let mut attempt = blocks
            .reserved(
                &resources.paths[0],
                cost,
                Purpose::Other,
                stages::OperationKind::Metadata { upload: true },
            )
            .await?;
        attempt.host.limit_verification(limit);
        let _guard = blocks.coordinator.acquire(&resources, &[]).await.unwrap();
        let owners = blocks.read_owners(reads).await?;
        let mut journals = Vec::new();
        let mut edits = Vec::new();
        let mut writes = Vec::new();
        for (i, &state) in states.iter().enumerate() {
            let path = &resources.paths[i];
            self.check()?;
            attempt.admit(path, true).await?;
            if !owners[2 * i..2 * i + 2]
                .iter()
                .all(|rows| matches!(rows.as_slice(),[r] if r.state()==*state))
                || blocks.coordinator.recovery_pending(&state.entry_id)
            {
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
                    .dispatch_metadata(blocks.host.uuid()?, blocks.host.now());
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
            blocks.commit_moves(writes).await?;
        }
        Ok(Dispatch {
            resources,
            journals,
            edits,
            replay,
        })
    }

    async fn publish_rotation(
        &self,
        states: &[&StateRow],
        checkpoint: &mut PushCheckpoint,
        progress: &mut Progress,
        result: &mut PushResult,
    ) -> Result<(), H::Error> {
        let blocks = &self.blocks;
        let invalid = || H::invalid("Invalid rotation dispatch");
        let Dispatch {
            resources,
            journals,
            edits,
            replay,
        } = self.prepare_rotation(states).await?;
        let replies = blocks.commit_rotation(&journals).await?;
        let _guard = blocks.coordinator.acquire(&resources, &[]).await.unwrap();
        self.check()?;
        let _rescan = blocks.rescan_after_dispatch();
        // A batch can contain a mix of receipts and stale bases. Only
        // reopen proven rejections. Keep the remaining mutation IDs for
        // receipt replay until every member can advance together.
        let mut stale = false;
        for (journal, reply) in journals.iter().zip(&replies) {
            if matches!(reply, Err(e) if e.code == "stale_revision") {
                blocks.record_rejection(journal, reply).await?;
                result.stale_mutations.push(Stale {
                    entry_id: journal.entry_id.clone(),
                    base_revision: journal.base.revision,
                });
                stale = true;
            }
        }
        if stale {
            self.selection.remember(true);
            result.should_pull_after_push = true;
            result.has_more = true;
            return Ok(());
        }
        let mut updates = Vec::new();
        let mut sequences = Vec::new();
        for ((journal, reply), edit) in journals.into_iter().zip(replies).zip(edits) {
            let seq = reply.map_err(|e| blocks.host.rejected(e))?;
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
                result.has_more = true;
            } else {
                updates.push(PushWrite::observed(Some(journal), installed(head), false));
            }
            sequences.push(seq);
        }
        blocks.commit_moves(updates).await?;
        for ((seq, state), path) in sequences.into_iter().zip(states).zip(&resources.paths) {
            checkpoint.acknowledge(seq);
            blocks
                .host
                .file_completed(true, path, Operation::Upsert, state.base.revision + 1);
        }
        progress.total_entries += states.len();
        progress.completed_entries += states.len();
        (self.report)(*progress)?;
        result.has_more |= replay;
        Ok(())
    }
}
