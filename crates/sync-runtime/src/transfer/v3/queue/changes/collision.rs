//! Resolve a scanned local create that predates the first pull of its path.
use super::*;
use crate::transfer::v3::TransferChange;

impl<H: Host, T: Tables<Error: Into<H::Error>>, S: PullStore<Error = H::Error>> Queue<'_, H, T, S> {
    pub(super) async fn resolve_draft(
        &self,
        mut draft: StateRow,
        remote: &Remote,
        target: &Target,
    ) -> Result<Action, H::Error> {
        // A scan before negotiation may have queued a v2 create. Do the
        // same empty-ID check and authenticated conversion as the push path
        // before the incoming path hold can prevent it from running.
        if self.blocks.coordinator.recovery_pending(&draft.entry_id) {
            return Ok(Action::Defer);
        }
        if !draft.has_v3() {
            let cursor = self.store.cursor().await?;
            let heads = self
                .recovery_heads(std::slice::from_ref(&draft), cursor)
                .await?;
            if !heads.is_empty() {
                return Ok(Action::Defer);
            }
            let upgrade::Outcome::Converted(converted) = self.legacy_outcome(&draft, None).await?
            else {
                return Ok(Action::Defer);
            };
            draft = *converted;
        }
        self.plan_and_apply(
            draft,
            target.revision,
            target.row.clone(),
            &remote.encrypted_metadata,
            Incoming::File(remote, target),
        )
        .await
    }

    pub(super) async fn plan_incoming(
        &self,
        draft: &StateRow,
        row: &RemoteRow,
        path: &str,
        incoming: &Incoming<'_>,
        config_delete: bool,
    ) -> Result<(Plan, Option<FileDigest>), H::Error> {
        let distinct = draft.entry_id != row.entry_id;
        let source = if distinct {
            path
        } else if draft.base.revision == 0
            && matches!(incoming, Incoming::File(..) | Incoming::Deletion)
            && draft.editable_v3(self.blocks.version)
            && draft.dirty.is_some()
            && let Some(local) = draft.local.as_ref().and_then(|l| l.live_path())
        {
            // A first upload may have committed before its reply was lost.
            // A peer may have since renamed or deleted the same entry.
            local
        } else {
            let plan = plan_change(
                draft,
                row,
                path,
                incoming,
                config_delete,
                Some(self.blocks.coordinator.trace()),
            )
            .map_err(H::invalid)?;
            return Ok((plan, None));
        };
        let id = draft.entry_id.parse().map_err(H::invalid)?;
        let pending = draft
            .dirty
            .as_ref()
            .ok_or_else(|| H::invalid("Missing local draft"))?;
        let file = self.pending_digest(id, source, pending).await?;
        let same = !row.deleted && row.path.as_deref() == Some(source) && row.hash == pending.hash;
        let plan = Plan::draft(same);
        self.blocks
            .pull_state(draft, || sync_trace::evidence::pull::Pull::Draft {
                same,
                distinct,
                result: crate::driver::trace::Project::project(&plan),
            });
        // Only a distinct local ID can be retired after resolution.
        Ok((plan, distinct.then_some(file)))
    }
}

impl<H: Host, T: Tables<Error: Into<H::Error>>, M: manifest::Stage<H>, W: manifest::Stage<H>>
    Apply<'_, H, T, M, W>
{
    pub(super) async fn accept_draft(
        &self,
        draft: StateRow,
        row: RemoteRow,
        length: u64,
    ) -> Result<Action, H::Error> {
        if self.ready.is_none() && !self.can_verify_ack {
            return Ok(Action::Defer);
        }
        if row.v3.as_ref().and_then(|v| v.length) != Some(length) {
            return Err(H::invalid("Inconsistent draft length"));
        }
        if !self
            .blocks
            .matches_incoming(&row, &self.change.paths.source)
            .await?
        {
            self.blocks.coordinator.request_rescan();
            return Ok(Action::Defer);
        }
        self.claim_draft(draft, PushWrite::observed(None, installed(row), false))
            .await?;
        Ok(Action::Done)
    }

    // Journal the local bytes under the authenticated ID before moving them.
    // Retain the mutation ID so a restart derives the very same copy name.
    pub(super) async fn journal_draft(
        &self,
        draft: &StateRow,
        row: &RemoteRow,
        file: FileDigest,
    ) -> Result<StateRow, H::Error> {
        let id = self.change.revision.entry_id;
        let path = &self.change.paths.source;
        let mut next: StateInput = store::Record::empty(row.entry_id.clone()).state().into();
        next.remote = Some(row.clone());
        self.blocks.draft_edit(&mut next, id, path, file).await?;
        let (Some(edit), Some(original)) = (&mut next.dirty, &draft.dirty) else {
            return Err(H::invalid("Missing draft edit"));
        };
        edit.mutation_id.clone_from(&original.mutation_id);
        let (claim, journal) = PushWrite::queued_edit(None, next);
        self.claim_draft(draft.clone(), claim).await?;
        Ok(journal)
    }

    // Retire the exact unsent draft and claim its path in one transaction.
    async fn claim_draft(&self, draft: StateRow, claim: PushWrite) -> Result<(), H::Error> {
        let id = self.change.revision.entry_id;
        let path = &self.change.paths.source;
        let blocks = self.blocks;
        (self.check)()?;
        blocks.admit(path, Direction::Download).await?;
        if blocks.coordinator.recovery_pending(&draft.entry_id)
            || blocks.coordinator.recovery_pending(&id.to_string())
            || blocks.ownership(id, &[path]).await?.local_draft() != Some(&draft)
        {
            return Err(H::invalidated(TransferChange::RemoteEdit));
        }
        blocks
            .commit_move(PushWrite::retire_draft(draft), Some(claim))
            .await
    }
}

impl<H: Host, T: Tables<Error: Into<H::Error>>> Blocks<'_, H, T> {
    // The caller holds both IDs and all affected paths. The source is still
    // present, the conflict name is vacant and the journal has no prior base.
    pub(super) async fn recover_draft(
        &self,
        state: &StateRow,
        head: &RemoteRow,
        path: &str,
        fresh: Id,
        reserved: u64,
    ) -> Result<bool, H::Error> {
        if !self.host.fits_verification(path).await? {
            return Ok(false);
        }
        let (hash, length) = self
            .stage(ResourceStage::ReadAndHash, self.host.local_digest(path))
            .await?;
        let file = FileDigest {
            length,
            sha256: crate::execution::mutation::parse_digest(&hash).map_err(H::invalid)?,
        };
        let Some(target) = head.path.as_deref() else {
            return Ok(false);
        };
        self.admit(path, Direction::Download).await?;
        let changed = state.local.as_ref().and_then(|l| l.hash.as_ref()) != Some(&hash);
        if changed
            && let Some(old) = &state.remote
            && self
                .extends_publication(state, old, path, file, reserved)
                .await?
        {
            let entry = state.entry_id.parse().map_err(H::invalid)?;
            self.finish_ack(
                state.clone(),
                old.clone(),
                entry,
                (hash, length),
                Direction::Upload,
            )
            .await?;
            return Ok(true);
        }
        if head.deleted || target != path {
            // The incoming ID has released this name. Preserve the local
            // create independently, without assigning it the remote history.
            if !head.deleted
                && (rules::path_alias_key(path) == rules::path_alias_key(target)
                    || self.host.writer().exists(target).await?)
            {
                return Ok(false);
            }
            self.admit(path, Direction::Upload).await?;
            let local = self.new_draft(fresh, path, file).await?;
            let remote = resolved(state, head, false);
            self.commit_move(
                PushWrite::observed(Some(state.clone()), remote, false),
                Some(local),
            )
            .await?;
        } else if head.hash.as_ref() == Some(&hash) {
            if head.v3.as_ref().and_then(|v| v.length) != Some(length) {
                return Ok(false);
            }
            self.persist(Some(state.clone()), installed(head.clone()))
                .await?;
        } else {
            if !changed && state.remote.as_ref() == Some(head) {
                return Ok(true);
            }
            let mut next: StateInput = state.clone().into();
            next.remote = Some(head.clone());
            if changed {
                self.draft_edit(
                    &mut next,
                    state.entry_id.parse().map_err(H::invalid)?,
                    path,
                    file,
                )
                .await?;
            }
            self.write_block(PushWrite::observed(Some(state.clone()), next, false).queue_block())
                .await?;
        }
        Ok(true)
    }

    // PreferRemote has no visible copy to verify. Require a new save on
    // the entire remote note, excluding an append to the losing draft
    // when both versions share a prefix. Recheck the full live digest.
    async fn extends_publication(
        &self,
        state: &StateRow,
        old: &RemoteRow,
        path: &str,
        file: FileDigest,
        reserved: u64,
    ) -> Result<bool, H::Error> {
        let Some(local) = &state.local else {
            return Ok(false);
        };
        let Some(length) = old.v3.as_ref().and_then(|v| v.length) else {
            return Ok(false);
        };
        if length == 0
            || file.length <= length
            || self.host.conflict_policy()?.preserve_copy(true)
            || self.append_size(path, length).await? != Some(file.length)
        {
            return Ok(false);
        }
        let digest = |length, hash: Option<&str>| {
            let hash = hash.ok_or_else(|| H::invalid("Missing journal digest"))?;
            Ok::<_, H::Error>(FileDigest {
                length,
                sha256: crate::execution::mutation::parse_digest(hash).map_err(H::invalid)?,
            })
        };
        let remote = digest(length, old.hash.as_deref())?;
        let draft = pricing::previous_length(local)
            .filter(|n| length < *n && *n < file.length)
            .map(|n| digest(n, local.hash.as_deref()))
            .transpose()?;
        Ok(self
            .read_append(path, file.length, remote, reserved, draft)
            .await?
            == Some(file))
    }
}
