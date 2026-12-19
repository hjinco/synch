//! Merge only against the exact, authenticated revision the user edited.
//! Missing history or overlapping edits use the device policy. A failed
//! read, a changed source or insufficient capacity leaves the edit pending.
use super::{changes::Action, *};
use crate::{
    history::{Cursor, Version},
    text_merge::MergeFailure,
};

impl<H: Host, T: Tables<Error: Into<H::Error>>, S: SessionStore<Error = H::Error>>
    Queue<'_, H, T, S>
{
    async fn retained_base(&self, entry: Id, revision: u64) -> Result<Option<Version>, H::Error> {
        let mut before: Option<Cursor> = None;
        loop {
            self.check()?;
            let request = serde_json::json!({"entryId":entry,"before":before,"limit":25});
            let Some(page) = self
                .blocks
                .stage(ResourceStage::Http, self.blocks.host.versions(&request))
                .await?
            else {
                return Ok(None);
            };
            if page.entry_id != entry.to_string()
                || page.versions.len() > 25
                || page.has_more != page.next_before.is_some()
                || before
                    .as_ref()
                    .zip(page.next_before.as_ref())
                    .is_some_and(|(prev, next)| next >= prev)
            {
                return Err(H::invalid("Invalid merge history"));
            }
            if let Some(version) = page
                .versions
                .into_iter()
                .find(|v| v.source_revision == revision)
            {
                return Ok(Some(version));
            }
            if !page.has_more {
                return Ok(None);
            }
            before = page.next_before;
        }
    }

    pub(super) async fn try_merge(
        &self,
        state: &StateRow,
        remote: &Remote,
        target: &Target,
    ) -> Result<Option<Action>, H::Error> {
        let blocks = &self.blocks;
        let path = &target.path;
        // A different root at the very next revision proves that a
        // dispatched write lost the race. A later revision cannot.
        let eligible = state.dirty.as_ref().is_some_and(|p| {
            p.queued_block
                || p.base_revision.checked_add(1) == Some(remote.revision)
                    && p.v3.as_ref().and_then(|v| v.content_ref) != Some(remote.content_ref)
        });
        if !eligible || !rules::auto_merge(path) || state.remote.as_ref() == Some(&target.row) {
            return Ok(None);
        }
        blocks.admit(path, false).await?;
        let Some(base) = self
            .retained_base(remote.entry_id, state.base.revision)
            .await?
        else {
            return Ok(None);
        };
        if !crate::is_safe_size(base.captured_at) {
            return Err(H::invalid("Invalid merge history timestamp"));
        }
        if base.op == Operation::Upsert
            && base.root_cipher_bytes.is_none()
            && let Some(ContentRef::WholeV2(root)) = base.content_ref
        {
            blocks
                .whole_metadata(
                    remote.entry_id,
                    base.source_revision,
                    root,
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
        let Some(bytes) =
            merge_cost(&original, target, length).filter(|n| blocks.host.budget().fits_bulk(*n))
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
        let _guard = attempt
            .coordinator
            .acquire(&target.resources(), &[])
            .await
            .unwrap();
        self.check()?;
        attempt.admit(path, false).await?;
        let owner = attempt.ownership(remote.entry_id, &[path]).await?;
        if owner.has_other_owner
            || owner.state.as_ref() != Some(state)
            || !host.writer().exists(path).await?
        {
            return Ok(Some(Action::Defer));
        }
        if !host.fits_verification(path).await? {
            return Ok(Some(Action::recheck(Rescan::source(state.clone()))));
        }
        let current = attempt
            .stage(ResourceStage::Disk, host.source(path))
            .await?;
        let file = FileDigest::from_buffer(&current);
        if file.length != length
            || state.local.as_ref().and_then(|r| r.hash.as_ref()) != Some(&digest(&file.sha256))
        {
            return Ok(Some(Action::recheck(Rescan::source(state.clone()))));
        }
        let merged = attempt
            .stage(ResourceStage::Cpu, async {
                Ok(crate::conflict::merge_bytes(
                    &base,
                    &current.to_vec(),
                    &incoming,
                ))
            })
            .await?;
        let merged = match merged {
            Ok(merged) if host.writes(path).replace_text => merged,
            Err(MergeFailure::Conflict) => return Ok(None),
            Ok(_) | Err(MergeFailure::Capacity) => return Ok(Some(Action::Defer)),
        };
        let file = FileDigest::of(&merged);
        let mut row = target.row.clone();
        row.hash = Some(digest(&FileDigest::of(&incoming).sha256));
        let mut next = installed(row);
        let dirty = merged != incoming;
        if dirty {
            attempt
                .draft_edit(&mut next, remote.entry_id, path, file)
                .await?;
        }
        let Some(comparison) = host.comparison(path, &current)? else {
            return Ok(Some(Action::Defer));
        };
        let text = H::decode_replacement(&H::Bytes::from_vec(merged))?;
        // A crash between the conditional write and the entry commit
        // must leave an editable draft. Only a proven stale dispatch can
        // be returned to the queue, still based on the original revision.
        let mut journal = state.clone();
        if let Some(p) = journal.dirty.as_mut()
            && !p.queued_block
        {
            p.queued_block = true;
            let write = PushWrite::observed(Some(state.clone()), journal.clone().into(), false);
            attempt.write_block(write.queue_block()).await?;
        }
        let _events = self.events.hold([path.as_str()]);
        attempt.admit(path, true).await?;
        if !host.writes(path).replace_text || !attempt.still_owned(&journal, &[path]).await? {
            return Ok(Some(Action::Defer));
        }
        attempt.check(path, true)?;
        if attempt
            .stage(
                ResourceStage::Disk,
                host.writer().replace_held(
                    path,
                    &comparison.expected(&current),
                    &text,
                    attempt.grant()?.hold(0)?,
                ),
            )
            .await?
            != Some(true)
        {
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
        attempt.admit(path, true).await?;
        let write = PushWrite::observed(Some(journal), next, false);
        attempt
            .write_block(if dirty { write.queue_block() } else { write })
            .await?;
        Ok(Some(Action::Done))
    }
}

// Downloads run sequentially. Retain the three inputs, comparison, bridge
// and decoded output plus space for the bounded LCS table.
fn merge_cost(base: &Target, incoming: &Target, local: u64) -> Option<u64> {
    u32::try_from(local).ok()?;
    let transfer = base.buffered_peak(None)?.max(incoming.buffered_peak(None)?);
    let inputs = local + base.length() + incoming.length();
    Some(transfer + 8 * inputs + crate::text_merge::scratch_bytes(inputs))
}
