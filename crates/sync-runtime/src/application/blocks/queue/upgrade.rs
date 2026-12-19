//! A v2 request may have committed before the device went offline. Only the
//! original base or an exact authenticated echo can settle that question.
//! Never replay a v2 mutation or infer failure from a missing v3 receipt.
use super::*;
use crate::pull::PathFilter;
use std::collections::HashMap;

pub(super) enum Outcome {
    Accepted,
    Unsent(FileDigest),
    Deferred,
}

impl<H: Host, T: Tables<Error: Into<H::Error>>, S: SessionStore<Error = H::Error>>
    Queue<'_, H, T, S>
{
    pub(super) async fn legacy_heads(
        &self,
        edits: &[StateRow],
        cursor: u64,
    ) -> Result<HashMap<String, Listed>, H::Error> {
        let mut ids = vec![];
        for state in edits {
            if state.dirty.as_ref().is_some_and(|p| p.v3.is_none()) {
                let key: Id = state.entry_id.parse().map_err(H::invalid)?;
                ids.push(key.to_string());
            }
        }
        if ids.is_empty() {
            return Ok(HashMap::new());
        }
        let request = Request {
            since_cursor: 0,
            target_cursor: None,
            after: None,
            limit: PAGE,
            entry_ids: Some(ids),
        };
        let page = self.list(&request, cursor).await?;
        if page.has_more {
            return Err(H::invalid("Incomplete legacy base snapshot"));
        }
        Ok(page
            .entries
            .into_iter()
            .map(|item| (item.entry_id.to_string(), item))
            .collect())
    }

    pub(super) async fn upgrade_for_push(
        &self,
        state: &StateRow,
        head: Option<Listed>,
    ) -> Result<Outcome, H::Error> {
        let Some(item) = head else {
            return self.legacy_outcome(state, None).await;
        };
        let p = state.dirty.as_ref().unwrap();
        if item.revision != p.base_revision && item.encrypted_metadata != p.encrypted_metadata {
            return Ok(Outcome::Deferred);
        }
        if item.deleted {
            if p.op != Operation::Delete || p.blob_id != item.blob_id {
                return Ok(Outcome::Deferred);
            }
            let path = self
                .blocks
                .legacy_deletion(
                    &state.entry_id,
                    item.revision,
                    item.blob_id.as_deref(),
                    &item.encrypted_metadata,
                )
                .await?;
            let row = item.tombstone(path, self.blocks.version);
            return self
                .legacy_outcome(state, Some((&row, &item.encrypted_metadata)))
                .await;
        }
        let Some(remote) = item.live() else {
            return Ok(Outcome::Deferred);
        };
        let Some(target) = self.blocks.try_authenticate(&remote).await? else {
            return Ok(Outcome::Deferred);
        };
        self.legacy_outcome(state, Some((&target.row, &remote.encrypted_metadata)))
            .await
    }

    // Pull and push must agree even if the incremental cursor already
    // covers this entry. The listing has authenticated the remote metadata.
    pub(super) async fn legacy_outcome(
        &self,
        state: &StateRow,
        head: Option<(&RemoteRow, &str)>,
    ) -> Result<Outcome, H::Error> {
        let Some(p) = state.dirty.as_ref().filter(|p| consistent(state, p)) else {
            return Ok(Outcome::Deferred);
        };
        let base = &state.base;
        let deleted = p.op == Operation::Delete;
        let legacy = crate::mutation::Pending::from(p.clone());
        let context = legacy
            .context()
            .ok_or_else(|| H::invalid("Invalid pending v2 revision"))?;
        let blocks = &self.blocks;
        let meta = blocks
            .crypto(
                blocks
                    .host
                    .cipher()
                    .decrypt_metadata(&p.encrypted_metadata, &context),
            )
            .await?;
        let path = meta.path.as_str();
        if meta.hash != p.hash
            || deleted != p.hash.is_none()
            || !deleted
                && (state.local.as_ref().and_then(|l| l.path.as_deref()) != Some(path)
                    || p.blob_id.is_none())
        {
            return Ok(Outcome::Deferred);
        }
        let unchanged = match head {
            None => base.revision == 0,
            Some((row, _)) if row.revision == base.revision => {
                changes::same_revision(base, row).map_err(H::invalid)?
            }
            _ => false,
        };
        if unchanged {
            // Metadata-only edits and edits without a recorded size use
            // separate conversion rules. No legacy request is ever sent.
            if deleted
                || base.path.as_deref().is_some_and(|name| name != path)
                || state
                    .local
                    .as_ref()
                    .and_then(|l| l.local_size)
                    .is_none_or(|n| !crate::is_safe_size(n))
            {
                return Ok(Outcome::Deferred);
            }
            return self.recheck_legacy(state, path, None).await;
        }
        let Some((row, wire)) = head else {
            return Ok(Outcome::Deferred);
        };
        let same_root = match row.v3.as_ref().and_then(|v| v.content_ref) {
            Some(ContentRef::WholeV2(root)) => p.blob_id.as_ref() == Some(&root.to_string()),
            None => deleted,
            _ => false,
        };
        if row.revision != context.revision
            || row.deleted != deleted
            || row.path.as_deref() != Some(path)
            || row.hash != p.hash
            || wire != p.encrypted_metadata
            || !same_root
            || !deleted
                && state
                    .local
                    .as_ref()
                    .and_then(|l| l.local_size)
                    .is_some_and(|size| {
                        row.v3.as_ref().and_then(|v| v.length).map(|n| n as f64) != Some(size)
                    })
        {
            return Ok(Outcome::Deferred);
        }
        self.recheck_legacy(state, path, Some(row)).await
    }

    async fn recheck_legacy(
        &self,
        state: &StateRow,
        path: &str,
        accepted: Option<&RemoteRow>,
    ) -> Result<Outcome, H::Error> {
        let blocks = &self.blocks;
        let base = &state.base;
        let entry = state.entry_id.parse().map_err(H::invalid)?;
        let mut paths = vec![path];
        if let Some(old) = base.path.as_deref().filter(|old| *old != path) {
            paths.push(old);
        }
        let resources = Resources {
            entries: vec![state.entry_id.clone()],
            paths: paths.iter().map(|s| s.to_string()).collect(),
        };
        if self.excluded(path).await? {
            return Ok(Outcome::Deferred);
        }
        blocks.admit(path, false).await?;
        let size = blocks.host.verification_size(path).await?;
        let Some(cost) = blocks.verification_cost(path, size.unwrap_or(0)) else {
            return Ok(Outcome::Deferred);
        };
        let mut attempt = blocks
            .reserved(
                path,
                cost.bytes,
                upload_purpose(path),
                stages::OperationKind::Metadata { upload: false },
            )
            .await?;
        attempt.host.limit_verification(cost.verification_limit);
        let _guard = blocks.coordinator.acquire(&resources, &[]).await.unwrap();
        self.check()?;
        for name in &paths {
            attempt.admit(name, false).await?;
        }
        // An accepted rename releases the old name. A new file there
        // belongs to the next scan and must never be moved or deleted here.
        if !attempt.still_owned(state, &paths).await? {
            return Ok(Outcome::Deferred);
        }
        if !attempt.host.writer().exists(path).await? {
            let Some(row) = accepted.filter(|r| r.deleted) else {
                return Ok(Outcome::Deferred);
            };
            attempt
                .persist(Some(state.clone()), installed(row.clone()))
                .await?;
            return Ok(Outcome::Accepted);
        }
        if size.is_none() || !attempt.host.fits_verification(path).await? {
            return Ok(Outcome::Deferred);
        }
        let (hash, length) = attempt
            .stage(
                ResourceStage::ReadAndHash,
                attempt.host.upload_digest(path, cost.verification_limit),
            )
            .await?;
        attempt.admit(path, false).await?;
        if length > sync_content::v3::MAX_FILE {
            return Ok(Outcome::Deferred);
        }
        let Some(row) = accepted else {
            return Ok(Outcome::Unsent(FileDigest {
                length,
                sha256: crate::mutation::parse_digest(&hash).map_err(H::invalid)?,
            }));
        };
        attempt
            .finish_ack(state.clone(), row.clone(), entry, (hash, length), false)
            .await?;
        Ok(Outcome::Accepted)
    }
}

fn consistent(state: &StateRow, p: &store::PendingRow) -> bool {
    let Some(local) = &state.local else {
        return false;
    };
    let base = &state.base;
    let deleted = p.op == Operation::Delete;
    if state.has_v3()
        || p.blocked.is_some()
        || p.queued_block
        || local.deleted != deleted
        || local.path.is_none() != deleted
        || local.blob_id != p.blob_id
        || local.hash != p.hash
        || base.revision != p.base_revision
        || base.blob_id != p.base_blob_id
        || base.hash != p.base_hash
    {
        return false;
    }
    if base.revision == 0 {
        return !deleted
            && state.remote.is_none()
            && base.path.is_none()
            && base.blob_id.is_none()
            && base.hash.is_none();
    }
    base.path.is_some()
        && base.blob_id.is_some()
        && state
            .remote
            .as_ref()
            .is_some_and(|r| base.matches_live_source(r) && r.path == base.path)
}
