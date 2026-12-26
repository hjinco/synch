//! A path is private to the vault. The server can order revisions, but
//! only a client can tell that two different entries claim the same name.
use super::receipt::Receipt;
use super::*;
use crate::execution::selection::{Marker, PathFilter};
use sync_core::{
    namespace::claims::{self as decision, Occupant, Plan},
    planner::{Planner, recovery::dispatch::Claim},
};
use sync_protocol::realtime::V3Proof;

#[derive(Default)]
pub(super) struct Claims {
    pub pending: bool,
    pub retry: bool,
}

impl<H: Host, T: Tables<Error: Into<H::Error>>, S: PullStore<Error = H::Error>> Queue<'_, H, T, S> {
    // Construct the boxed recovery futures here, outside the page poller's
    // stack frame. Even unvisited branches can reserve stack in debug builds.
    // Wait for the whole listing, including rename cycles. A normal move
    // can release the name without a conflict or any extra requests.
    pub(super) fn resolve_claims(
        &self,
        blocked: &[String],
    ) -> impl Future<Output = Result<Claims, H::Error>> {
        Box::pin(async move {
            let mut claims = Claims::default();
            if self.read_only || !self.store.deferred() {
                return Ok(claims);
            }
            for ids in blocked.chunks(PAGE) {
                let markers = self.store.lookup(ids).await?;
                if markers.len() != ids.len() {
                    return Err(H::invalid("Incomplete path claims"));
                }
                for (id, marker) in ids.iter().zip(markers) {
                    let Some(marker) = marker else { continue };
                    if marker.entry_id != *id {
                        return Err(H::invalid("Mismatched path claim"));
                    }
                    claims.pending = true;
                    claims.retry |= self.resolve_claim(&marker).await?;
                }
            }
            Ok(claims)
        })
    }

    async fn ordinary(&self, path: &str) -> Result<bool, H::Error> {
        Ok(rules::portable(path)
            && rules::normalize(path) == path
            && self.blocks.host.config_path(path)? == rules::ConfigPath::Ordinary
            && !self.excluded(path).await?)
    }

    pub(super) fn resume_claim(
        &self,
        entry: Id,
        path: &str,
    ) -> impl Future<Output = Result<bool, H::Error>> {
        Box::pin(async move {
            let blocks = &self.blocks;
            let rows = blocks
                .read_owners(vec![
                    Lookup::LocalPath(path.into()),
                    Lookup::RemotePath(path.into()),
                ])
                .await?;
            let [record] = rows[0].as_slice() else {
                return Ok(true);
            };
            // A pending deletion owns the old displacement protocol.
            if !rows[1].is_empty() || record.local_path.as_deref() != Some(path) {
                return Ok(true);
            }
            let occupant = record.state();
            if occupant.displacement(blocks.vault, entry).is_none() {
                return Ok(true);
            }
            if self.read_only || !self.ordinary(path).await? {
                return Ok(false);
            }
            self.free_local_name(entry, &occupant, path).await
        })
    }

    async fn resolve_claim(&self, marker: &Marker) -> Result<bool, H::Error> {
        let blocks = &self.blocks;
        let path = marker.path.as_str();
        if !self.ordinary(path).await? {
            return Ok(false);
        }
        let rows = blocks
            .read_owners(vec![Lookup::LocalPath(path.into())])
            .await?;
        let [record] = rows[0].as_slice() else {
            return Ok(rows[0].is_empty() && !blocks.host.writer().exists(path).await?);
        };
        if record.entry_id == marker.entry_id
            || record.local_path.as_deref() != Some(path)
            || blocks.coordinator.recovery_pending(&record.entry_id)
            || blocks.coordinator.recovery_pending(&marker.entry_id)
        {
            return Ok(false);
        }
        let mut occupant = record.state();
        let entry = marker.entry_id.parse().map_err(H::invalid)?;
        let draft = occupant.base.revision == 0;
        if draft {
            // New incoming files already use resolve_draft, including its
            // history and receipt checks. A move or restore of a known ID
            // needs the draft to vacate the name before installation.
            let incoming = store::by_id(blocks.tables, &marker.entry_id)
                .await
                .map_err(Into::into)?;
            // resolve_draft cannot absorb an unconfirmed dispatch on a
            // first pull. Authenticate both IDs before resolving it here.
            let unconfirmed = occupant.remote.is_none()
                && occupant
                    .dirty
                    .as_ref()
                    .is_some_and(|p| !p.queued_v2() && !p.queued_block());
            if !incoming.map_or(unconfirmed, |row| {
                if row.base_deleted {
                    return row.remote_known
                        && row.remote_deleted
                        && row.remote_revision == row.base_revision
                        && marker.revision > row.base_revision
                        && !row.is_dirty()
                        && clean_tombstone(&row.state());
                }
                row.base_path.as_deref().is_some_and(|p| p != path)
            }) {
                return Ok(false);
            }
        } else if occupant.base.path.as_deref() != Some(path) && occupant.dirty.is_none() {
            return Ok(false);
        }
        // Never infer a server collision from a stale local index. Re-read
        // both heads in one snapshot and authenticate both exact spellings.
        let request = Request {
            since_cursor: 0,
            target_cursor: None,
            after: None,
            limit: PAGE,
            // An unsent draft must have no server history, even a tombstone.
            entry_ids: Some(vec![marker.entry_id.clone(), record.entry_id.clone()]),
        };
        let page = self.list(&request, self.store.cursor().await?).await?;
        if page.has_more || page.entries.len() != if draft { 1 } else { 2 } {
            return Ok(false);
        }
        let mut incoming = None;
        let mut existing = None;
        for item in page.entries {
            let Some(remote) = item.live() else {
                return Ok(false);
            };
            let Some(target) = blocks.try_authenticate(&remote).await? else {
                return Ok(false);
            };
            if remote.entry_id == entry {
                if target.path != path || remote.revision != marker.revision {
                    return Ok(false);
                }
                incoming = Some(target);
            } else if target.row.entry_id == record.entry_id {
                existing = Some((target, remote.encrypted_metadata));
            } else {
                return Err(H::invalid("Unexpected path owner"));
            }
        }
        let Some(incoming) = incoming else {
            return Ok(false);
        };
        let owner = match existing.as_ref() {
            Some((other, _)) => Occupant::Published {
                id: &other.row.entry_id,
                path: &other.path,
                installed: revision::same_revision(&occupant.base, &other.row)
                    .map_err(H::invalid)?,
            },
            None if draft => Occupant::Draft,
            None => return Ok(false),
        };
        match decision::decide(&incoming.row.entry_id, path, owner) {
            Plan::Defer => Ok(false),
            Plan::RenameIncoming => self.rename_duplicate(incoming).await,
            Plan::RenameOccupant => self.rename_duplicate(existing.unwrap().0).await,
            Plan::FreeLocal => {
                if let Some((other, _)) = &existing
                    && !self.ordinary(&other.path).await?
                {
                    return Ok(false);
                }
                // The claim prevents normal push from upgrading this edit.
                // The same authenticated snapshot proved an absent draft ID
                // or supplied the published base of an unsent move.
                if !occupant.has_v3() {
                    let head = existing
                        .as_ref()
                        .map(|(other, wire)| (&other.row, wire.as_str()));
                    match self.legacy_outcome(&occupant, head).await? {
                        upgrade::Outcome::Accepted => return Ok(true),
                        upgrade::Outcome::Converted(converted) => {
                            // A delete recorded after an offline move has
                            // already released its destination.
                            if converted.local.as_ref().is_some_and(|r| r.deleted) {
                                return Ok(true);
                            }
                            occupant = *converted;
                        }
                        upgrade::Outcome::Stale | upgrade::Outcome::Deferred => return Ok(false),
                    }
                }
                self.free_local_name(entry, &occupant, path).await
            }
        }
    }

    async fn free_local_name(
        &self,
        entry: Id,
        occupant: &StateRow,
        path: &str,
    ) -> Result<bool, H::Error> {
        let blocks = &self.blocks;
        let Some(pending) = occupant.dirty.as_ref() else {
            return Ok(false);
        };
        if !pending.queued_block() || pending.upload_attempt().is_some() {
            return self.recover_claim_dispatch(occupant, path).await;
        }
        let recovery = occupant.displacement(blocks.vault, entry);
        if pending.blocked.is_some()
            || !occupant.keys_available(blocks.version)
            || (recovery.is_none() && !occupant.editable_v3(blocks.version))
        {
            return Ok(false);
        }
        self.pending_digest(
            occupant.entry_id.parse().map_err(H::invalid)?,
            path,
            pending,
        )
        .await?;
        let original = occupant.base.path.as_deref();
        if let Some(name) = original
            && (name == path || !self.ordinary(name).await?)
        {
            return Ok(false);
        }
        blocks.admit(path, true).await?;
        let slot = if let Some(slot) = recovery {
            slot
        } else if let Some(name) = original
            && store::local_at(blocks.tables, name)
                .await
                .map_err(Into::into)?
                .is_none()
            && !blocks.host.writer().exists(name).await?
        {
            0
        } else {
            let mutation = pending.mutation_id.parse().map_err(H::invalid)?;
            let Some((slot, _)) = self
                .free_conflict_name(original.unwrap_or(path), mutation)
                .await?
            else {
                return Ok(false);
            };
            slot
        };
        self.displace(entry, None, occupant, path, slot).await
    }

    // A held name blocks regular push. Resolve only the original request,
    // never a fresh upload to that name. Re-read the heads after recovery.
    async fn recover_claim_dispatch(&self, state: &StateRow, path: &str) -> Result<bool, H::Error> {
        let blocks = &self.blocks;
        let pending = state.dirty.as_ref().unwrap();
        let Ok(work) = crate::execution::observation::outgoing(state, blocks.vault) else {
            return Ok(false);
        };
        let claim = Planner::claim(work, upload::journal(state), || {
            blocks.receipt_valid(pending.created_at)
        });
        #[cfg(feature = "test-support")]
        blocks.planned_row(&state.entry_id, claim);
        if claim == Claim::Defer || !state.editable_after_reopen(blocks.version) {
            return Ok(false);
        }
        self.verify_draft(state.entry_id.parse().map_err(H::invalid)?, path, pending)
            .await?;
        blocks.admit(path, true).await?;
        if blocks.coordinator.recovery_pending(&state.entry_id) {
            return Ok(false);
        }
        if matches!(claim, Claim::Cancel | Claim::Lookup { cancel: true })
            && !self
                .cancel_transfer(state.upload_id().map_err(H::invalid)?, Some(state))
                .await?
        {
            return Ok(false);
        }
        if matches!(claim, Claim::Lookup { .. }) {
            let mut resources = Resources {
                entries: vec![state.entry_id.clone()],
                paths: vec![path.into()],
            };
            if let Some(source) = &state.base.path {
                resources.paths.push(source.clone());
            }
            match blocks.recover_receipt(state, path, &resources).await? {
                Receipt::Accepted | Receipt::Moved => return Ok(true),
                Receipt::Deferred => return Ok(false),
                Receipt::Rejected => {}
            }
        }
        if blocks.coordinator.recovery_pending(&state.entry_id) {
            return Ok(false);
        }
        blocks.reopen_dispatch(state).await?;
        Ok(true)
    }

    async fn free_conflict_name(
        &self,
        path: &str,
        id: Id,
    ) -> Result<Option<(u32, String)>, H::Error> {
        let blocks = &self.blocks;
        // Never let an existing conflict copy become the next victim of
        // the repair. Each candidate must be free in both indexes and on disk.
        let mut slot = 1;
        loop {
            let candidate = StateRow::conflict_name(path, id, slot);
            if !self.ordinary(&candidate).await? {
                return Ok(None);
            }
            blocks.admit(&candidate, true).await?;
            let rows = blocks
                .read_owners(vec![
                    Lookup::LocalPath(candidate.clone()),
                    Lookup::RemotePath(candidate.clone()),
                ])
                .await?;
            if rows.iter().all(Vec::is_empty) && !blocks.host.writer().exists(&candidate).await? {
                return Ok(Some((slot, candidate)));
            }
            self.check()?;
            slot = slot
                .checked_add(1)
                .ok_or_else(|| H::invalid("No free conflict name"))?;
        }
    }

    // This compare-and-set has no local side effects. A lost reply leaves
    // the cursor behind the collision. The next listing either observes
    // the rename or allows a new attempt against that same revision.
    async fn rename_duplicate(&self, target: Target) -> Result<bool, H::Error> {
        let blocks = &self.blocks;
        let old = &target.path;
        let mut revision = target.revision;
        if revision.revision >= sync_platform::MAX_SAFE_INTEGER {
            return Ok(false);
        }
        let Some((_, name)) = self.free_conflict_name(old, revision.entry_id).await? else {
            return Ok(false);
        };
        let Some(info) = target.row.v3.as_ref() else {
            return Ok(false);
        };
        let Some(hash) = target.row.hash.as_deref() else {
            return Ok(false);
        };
        let metadata = Metadata {
            path: name.clone(),
            content_key_version: info.content_key_version,
            length: info.length,
            sha256: Some(crate::execution::mutation::parse_digest(hash).map_err(H::invalid)?),
        };
        revision.revision += 1;
        let sealed = blocks
            .crypto(
                blocks
                    .host
                    .cipher()
                    .v3(blocks.vault, blocks.version)
                    .seal_for_commit(revision, &metadata),
            )
            .await?;
        blocks.admit(old, true).await?;
        blocks.admit(&name, true).await?;
        self.check()?;
        match blocks
            .send_commit(blocks.host.uuid()?, &sealed, V3Proof::MetadataOnly)
            .await?
        {
            Ok(_) => Ok(true),
            Err(e) if e.code == "stale_revision" => Ok(true),
            Err(e) => Err(blocks.host.rejected(e)),
        }
    }
}
