//! Merge only against the exact, authenticated revision the user edited.
//! Missing history or overlapping edits use the device policy. A failed
//! read, a changed source or insufficient capacity leaves the edit pending.
use super::{changes::Action, *};
use sync_core::planner::pull::merge::{Evidence, Merge, Prepare, Result as Decision};
use sync_merge::{MergeFailure, MergeStrategy};
use sync_resources::transfer::Direction;

mod recovery;

impl<H: Host, T: Tables<Error: Into<H::Error>>, S: SessionStore<Error = H::Error>>
    Queue<'_, H, T, S>
{
    pub(super) async fn try_merge(
        &self,
        state: &StateRow,
        remote: &Remote,
        target: &Target,
        strategy: MergeStrategy,
    ) -> Result<Option<Action>, H::Error> {
        let blocks = &self.blocks;
        let base_path = state.base.path.as_deref().unwrap_or(&target.path);
        let source = state
            .local
            .as_ref()
            .and_then(|l| l.path.as_deref())
            .unwrap_or(base_path);
        let replay = state.remote.as_ref() == Some(&target.row);
        let plan = Merge { replay };
        let path = match plan.prepare(base_path, source, &target.path) {
            Prepare::Preserve => return Ok(None),
            Prepare::CheckPublished(path) => {
                if !blocks
                    .ownership(remote.entry_id, &[base_path, source])
                    .await?
                    .published_source()
                {
                    return Ok(None);
                }
                path
            }
            Prepare::ReadHistory(path) => path,
        };
        blocks.admit(source, Direction::Download).await?;
        blocks.admit(path, Direction::Download).await?;
        let Some(base) = blocks
            .find_version(
                remote.entry_id,
                |v| v.source_revision == state.base.revision,
                || self.check(),
            )
            .await?
        else {
            return Ok(None);
        };
        if !sync_platform::is_safe_size(base.captured_at) {
            return Err(H::invalid("Invalid merge history timestamp"));
        }
        if base.op == Operation::Upsert
            && base.root_cipher_bytes.is_none()
            && let Some(ContentRef::WholeV2(_)) = base.content_ref
        {
            blocks
                .open_metadata(
                    base.revision(remote.entry_id),
                    None,
                    &base.encrypted_metadata,
                )
                .await?;
            return Ok(Some(Action::Defer));
        }
        let base = base.retained(remote.entry_id).map_err(H::invalid)?;
        let Some(original) = blocks.try_authenticate(&base).await? else {
            return Ok(Some(Action::Defer));
        };
        if original.row.v3 != state.base.v3 || original.row.path != state.base.path {
            return Err(H::invalid("Retained edit base changed"));
        }
        if [&original, target].iter().any(|file| {
            matches!(file.payload, Payload::Whole(object) if !blocks.host.can_read_whole(object))
        }) {
            return Ok(Some(Action::Defer));
        }
        let Some(length) = state.local.as_ref().and_then(|r| r.v3.as_ref()?.length) else {
            return Ok(Some(Action::Defer));
        };
        let Some(bytes) = merge_cost(strategy, &original, target, length)
            .filter(|n| blocks.host.budget().fits_bulk(*n))
        else {
            return Ok(Some(Action::Defer));
        };
        if !blocks.host.reader().is_some_and(|r| r.verifies(length))
            || length > sync_content::v3::MAX_BLOCK as u64
                && !matches!(
                    blocks.host.reader(),
                    Some(manifest::Reader::Snapshot { .. })
                )
        {
            return Ok(Some(Action::Defer));
        }
        let mut attempt = blocks
            .reserved(
                path,
                bytes,
                Purpose::Other,
                stages::OperationKind::Download {
                    manifest: matches!(target.payload, Payload::Manifest(_))
                        || matches!(original.payload, Payload::Manifest(_)),
                    snapshot: false,
                },
            )
            .await?;
        attempt.host.limit_verification(length);
        let base = Box::pin(attempt.verified_bytes(&base, &original)).await?;
        if state.base.hash.as_ref() != Some(&digest(&FileDigest::of(&base).sha256)) {
            return Err(H::invalid("Retained edit base digest mismatch"));
        }
        let incoming = Box::pin(attempt.verified_bytes(remote, target)).await?;
        let host = &attempt.host;
        let paths = [base_path, source, path];
        let mut resources = target.resources();
        for name in paths {
            if !resources.paths.iter().any(|p| p == name) {
                resources.paths.push(name.to_owned());
            }
        }
        let _guard = attempt.coordinator.acquire(&resources).await;
        self.check()?;
        for name in paths {
            attempt.admit(name, Direction::Download).await?;
        }
        let owner = attempt.ownership(remote.entry_id, &paths).await?;
        if attempt.coordinator.recovery_pending(&state.entry_id)
            || !owner.permits(&[source, path])
            || owner.state.as_ref() != Some(state)
        {
            return Ok(Some(Action::Defer));
        }
        let source_exists = host.writer().exists(source).await?;
        if !source_exists && !replay {
            return Ok(Some(Action::Defer));
        }
        if source != path && source_exists && host.writer().exists(path).await?
            || source != base_path
                && target.path == base_path
                && !owner.recreated_source()
                && host.writer().exists(base_path).await?
        {
            return Ok(Some(Action::Defer));
        }
        let live = if source_exists { source } else { path };
        if !source_exists && !host.writer().exists(path).await? {
            return Ok(None); // Replay a conflict copy or trash capture.
        }
        let decide = |event| {
            let result = plan.observed(event);
            blocks.pull_state(state, || evidence::pull::merge(replay, event, result));
            result
        };
        let invalidated = || match decide(Evidence::SourceChanged) {
            Decision::Recheck => Some(Action::recheck(Rescan::source(state.clone()))),
            _ => None,
        };
        if !host.fits_verification(live).await? {
            return Ok(invalidated());
        }
        let current = attempt
            .stage(ResourceStage::Disk, host.source(live))
            .await?;
        let local_file = FileDigest::from_buffer(&current);
        let local_hash = digest(&local_file.sha256);
        if local_file.length != length
            || state.local.as_ref().and_then(|r| r.hash.as_ref()) != Some(&local_hash)
        {
            return Ok(invalidated());
        }
        let merged = attempt
            .stage(ResourceStage::Cpu, async {
                Ok(strategy.merge(&base, &current.to_vec(), &incoming))
            })
            .await?;
        let event = match &merged {
            Ok(bytes) => Evidence::Merged {
                same_as_remote: bytes == &incoming,
                writable: host.writes(path).replace_text,
            },
            Err(MergeFailure::Conflict) => Evidence::Overlap,
            Err(MergeFailure::Capacity) => Evidence::Capacity,
        };
        let dirty = match decide(event) {
            Decision::Preserve => return Ok(None),
            Decision::Defer => return Ok(Some(Action::Defer)),
            Decision::Recheck => return Ok(invalidated()),
            Decision::Write { queue_edit } => queue_edit,
        };
        let merged = merged.map_err(|_| H::invalid("Missing merge result"))?;
        let file = FileDigest::of(&merged);
        let mut row = target.row.clone();
        row.hash = Some(digest(&FileDigest::of(&incoming).sha256));
        let mut next = installed(row.clone());
        if dirty {
            attempt
                .draft_edit(&mut next, remote.entry_id, path, file)
                .await?;
        }
        let Some(comparison) = host.comparison(path, &current)? else {
            return Ok(Some(Action::Defer));
        };
        // A short save that includes the entire local edit cannot be
        // a partial merge if their prefixes already differ.
        let different_prefix = owner.published_source()
            && file.length > local_file.length
            && FileDigest::of(&merged[..local_file.length as usize]) != local_file;
        let text = H::decode_replacement(&H::Bytes::from_vec(merged))?;
        // A crash between the conditional write and the entry commit
        // must leave an editable draft. Only a proven stale dispatch can
        // be returned to the queue, still based on the original revision.
        let mut journal = state.clone();
        if let Some(p) = journal.dirty.as_mut()
            && !p.queued_block()
        {
            p.reopen();
            let write = PushWrite::observed(Some(state.clone()), journal.clone().into(), false);
            attempt.write_block(write.queue_block()).await?;
        }
        let _events = self.events.hold([source, path]);
        if live != path {
            // Only move once both edits have a clean, admitted merge. Keep
            // the old edit base until the conditional write also succeeds.
            if !host.writes(live).rename || !host.writes(path).rename {
                return Ok(Some(Action::Defer));
            }
            let previous = journal.remote.clone();
            if !replay {
                let old = journal.clone();
                journal.remote = Some(row.clone());
                attempt.persist(Some(old), journal.clone().into()).await?;
            }
            attempt.admit(live, Direction::Download).await?;
            attempt.admit(path, Direction::Download).await?;
            if !attempt
                .still_owns_files(&journal, &paths, &[source, path])
                .await?
                || host.writer().exists(path).await?
                || !attempt
                    .stage(ResourceStage::ReadAndHash, async {
                        if attempt.coordinator.recovery_pending(&journal.entry_id) {
                            return Ok(false);
                        }
                        attempt
                            .writing(
                                &journal,
                                live,
                                sync_trace::evidence::pull::Method::Move,
                                Some(path),
                            )
                            .verified(
                                host.move_checked(live, Some(path), &local_hash, target.revision)
                                    .await,
                            )
                    })
                    .await?
            {
                if attempt.coordinator.recovery_pending(&journal.entry_id) {
                    return Ok(Some(Action::Defer));
                }
                return Ok(Some(Action::recheck(
                    previous.and_then(|r| Rescan::declined(journal, r)),
                )));
            }
        }
        if owner.published_source() {
            // Reclaiming the base's remote path would displace the new
            // file there. Keep both the head and the original edit until
            // the conditional write has been verified, even on restart.
            let output = digest(&file.sha256);
            if journal.merge_output() != Some((output.as_str(), file.length, different_prefix)) {
                let Some(proposal) =
                    PushWrite::prepare_merge(journal, &output, file.length, different_prefix)
                else {
                    return Ok(Some(Action::Defer));
                };
                journal = attempt.advance(proposal).await?;
            }
        } else if source != path {
            // The move and conditional write are separate operations. If
            // the second one loses a race or its receipt, the next scan
            // must find the editable bytes at the new name on the old base.
            let mut prior = original.row;
            prior.hash = state.base.hash.clone();
            if !replay && let Some(previous) = state.remote.clone() {
                prior = previous;
            }
            let mut aligned = installed(prior);
            attempt
                .draft_edit(&mut aligned, remote.entry_id, path, local_file)
                .await?;
            let mutation = aligned.dirty.as_ref().map(|p| p.mutation_id.clone());
            attempt.admit(path, Direction::Upload).await?;
            if !attempt
                .still_owns_files(&journal, &paths, &[source, path])
                .await?
            {
                return Ok(Some(Action::Defer));
            }
            attempt
                .write_block(PushWrite::observed(Some(journal), aligned, false).queue_block())
                .await?;
            let owner = attempt.ownership(remote.entry_id, &paths).await?;
            if !owner.permits(&[source, path]) {
                return Ok(Some(Action::Defer));
            }
            let Some(moved) = owner.state else {
                return Ok(Some(Action::Defer));
            };
            if !moved.editable_v3(crate::VAULT_KEY_VERSION)
                || moved.dirty.as_ref().map(|p| &p.mutation_id) != mutation.as_ref()
            {
                return Ok(Some(Action::Defer));
            }
            journal = moved;
        }
        attempt.admit(path, Direction::Upload).await?;
        if !host.writes(path).replace_text
            || !attempt
                .still_owns_files(&journal, &paths, &[source, path])
                .await?
        {
            return Ok(Some(Action::Defer));
        }
        attempt.check(path, Direction::Upload)?;
        if attempt
            .stage(ResourceStage::Disk, async {
                if attempt.coordinator.recovery_pending(&journal.entry_id) {
                    return Ok(None);
                }
                let write = attempt.writing(
                    &journal,
                    path,
                    sync_trace::evidence::pull::Method::Merge,
                    None,
                );
                write.optional(
                    host.writer()
                        .replace_held(
                            path,
                            &comparison.expected(&current),
                            &text,
                            attempt.grant()?.hold(0)?,
                        )
                        .await,
                )
            })
            .await?
            != Some(true)
        {
            if attempt.coordinator.recovery_pending(&journal.entry_id) {
                return Ok(Some(Action::Defer));
            }
            return Ok(Some(Action::recheck(Rescan::source(journal))));
        }
        if attempt
            .stage(
                ResourceStage::ReadAndHash,
                host.upload_digest(path, file.length),
            )
            .await?
            != (digest(&file.sha256), file.length)
        {
            return Ok(Some(Action::Defer));
        }
        attempt.admit(path, Direction::Upload).await?;
        if attempt.coordinator.recovery_pending(&journal.entry_id) {
            return Ok(Some(Action::Defer));
        }
        if !dirty && path != target.path {
            return Ok(Some(attempt.finish_moved(journal, row, path, None).await?));
        }
        let write = PushWrite::observed(Some(journal), next, false);
        attempt
            .write_block(if dirty { write.queue_block() } else { write })
            .await?;
        Ok(Some(Action::Done))
    }
}

// Downloads run sequentially. Retain the three inputs, comparison, bridge
// and decoded output plus the selected strategy's scratch space.
fn merge_cost(
    strategy: MergeStrategy,
    base: &Target,
    incoming: &Target,
    local: u64,
) -> Option<u64> {
    u32::try_from(local).ok()?;
    let transfer = base.buffered_peak(None)?.max(incoming.buffered_peak(None)?);
    let inputs = local + base.length() + incoming.length();
    Some(transfer + 8 * inputs + strategy.scratch_bytes(inputs))
}
