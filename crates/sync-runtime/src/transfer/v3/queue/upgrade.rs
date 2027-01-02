//! A v2 request may have committed before the device went offline. Check
//! the original base or its authenticated successor before converting the edit.
//! Never replay a v2 mutation or infer failure from a missing v3 receipt.
use super::*;
use crate::execution::selection::PathFilter;

use std::collections::HashMap;

mod convert;
mod history;

enum Decision<'a> {
    Accepted(&'a RemoteRow),
    Unsent(Option<&'a RemoteRow>),
}

pub(super) enum Outcome {
    Accepted,
    Converted(Box<StateRow>),
    Stale,
    Deferred,
}

impl<H: Host, T: Tables<Error: Into<H::Error>>, S: SessionStore<Error = H::Error>>
    Queue<'_, H, T, S>
{
    pub(super) async fn recovery_heads(
        &self,
        edits: &[StateRow],
        cursor: u64,
    ) -> Result<HashMap<String, Listed>, H::Error> {
        let mut ids = vec![];
        for state in edits {
            if state
                .dirty
                .as_ref()
                .is_some_and(|p| p.v3.is_none() || p.upload_commit())
            {
                let key: Id = state.entry_id.parse().map_err(H::invalid)?;
                ids.push(key.to_string());
            }
        }
        if ids.is_empty() {
            return Ok(HashMap::new());
        }
        // A local window can span several 100-ID requests before the
        // first upload. Resolve the disjoint ID sets in parallel. No
        // conversion starts until every response has been validated.
        let mut pages = futures_util::stream::iter(ids.chunks(PAGE))
            .map(|batch| async move {
                let request = Request {
                    since_cursor: 0,
                    target_cursor: None,
                    after: None,
                    limit: PAGE,
                    entry_ids: Some(batch.to_vec()),
                };
                self.list(&request, cursor).await
            })
            .buffered(self.listing_window() / PAGE);
        let mut heads = HashMap::new();
        while let Some(page) = pages.next().await {
            let page = page?;
            if page.has_more {
                return Err(H::invalid("Incomplete recovery snapshot"));
            }
            heads.extend(
                page.entries
                    .into_iter()
                    .map(|item| (item.entry_id.to_string(), item)),
            );
        }
        Ok(heads)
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
        if item.revision < p.base_revision {
            return Ok(Outcome::Deferred);
        }
        let competing =
            item.revision > p.base_revision && item.encrypted_metadata != p.encrypted_metadata;
        let (row, wire) = if item.deleted {
            if !competing && (p.op != Operation::Delete || p.blob_id != item.blob_id) {
                return Ok(Outcome::Deferred);
            }
            let Some((row, _)) = self
                .blocks
                .authenticate_tombstone(
                    item.revision(),
                    item.blob_id.as_deref(),
                    &item.encrypted_metadata,
                    item.updated_at,
                )
                .await?
            else {
                return Ok(Outcome::Deferred);
            };
            (row, item.encrypted_metadata)
        } else {
            let Some(remote) = item.live() else {
                return Ok(Outcome::Deferred);
            };
            let Some(target) = self.blocks.try_authenticate(&remote).await? else {
                return Ok(Outcome::Deferred);
            };
            (target.row, remote.encrypted_metadata)
        };
        // Only an authenticated competing head can be reconciled by pull.
        // Pull skips private paths without writing a retry marker.
        if competing {
            let path = row
                .path
                .as_deref()
                .ok_or_else(|| H::invalid("Missing revision path"))?;
            if self.blocks.host.config_path(path)? == rules::ConfigPath::Private {
                return Ok(Outcome::Deferred);
            }
            return Ok(Outcome::Stale);
        }
        self.legacy_outcome(state, Some((&row, &wire))).await
    }

    // Pull and push must agree even if the incremental cursor already
    // covers this entry. The listing has authenticated the remote metadata.
    pub(super) async fn legacy_outcome(
        &self,
        state: &StateRow,
        head: Option<(&RemoteRow, &str)>,
    ) -> Result<Outcome, H::Error> {
        let result = self.resolve_legacy(state, head).await;
        let trace = self.blocks.coordinator.trace();
        if trace.enabled() {
            use sync_trace::evidence::{
                Detail,
                legacy::{Legacy, Upgrade},
            };
            trace.note(evidence::state_subject(state), || {
                Detail::Legacy(Legacy::Upgrade {
                    queued: state.dirty.as_ref().is_some_and(|p| p.queued_v2()),
                    result: match result {
                        Ok(Outcome::Accepted) => Upgrade::Accepted,
                        Ok(Outcome::Converted(_)) => Upgrade::Converted,
                        Ok(Outcome::Stale) => Upgrade::Stale,
                        Ok(Outcome::Deferred) => Upgrade::Deferred,
                        Err(_) => Upgrade::Failed,
                    },
                })
            });
        }
        result
    }

    async fn resolve_legacy(
        &self,
        state: &StateRow,
        head: Option<(&RemoteRow, &str)>,
    ) -> Result<Outcome, H::Error> {
        let Some(p) = state.dirty.as_ref().filter(|p| consistent(state, p)) else {
            return Ok(Outcome::Deferred);
        };
        let base = &state.base;
        let deleted = p.op == Operation::Delete;
        let legacy = store::Pending::from(p.clone());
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
        // 0.7.0 did not distinguish queued edits from requests awaiting a
        // reply. A later head can hide either our commit or a competing one.
        let successor;
        let head = if !p.queued_v2() && head.is_some_and(|(row, _)| row.revision > context.revision)
        {
            successor = self.retained_revision(state, context.revision).await?;
            let history::Retained::Opened(row, wire) = &successor else {
                return Ok(Outcome::Deferred);
            };
            Some((row, wire.as_str()))
        } else {
            head
        };
        let original;
        let decision = match head {
            None if base.revision == 0 => Decision::Unsent(None),
            Some((row, _))
                if row.revision == base.revision
                    && revision::matches_upgrade_base(base, row).map_err(H::invalid)? =>
            {
                Decision::Unsent(Some(row))
            }
            Some((row, wire))
                if row.revision == context.revision && exact_echo(state, p, path, row, wire) =>
            {
                Decision::Accepted(row)
            }
            Some((row, wire))
                if base.revision > 0
                    && row.revision > base.revision
                    && (p.queued_v2()
                        || row.revision == context.revision && wire != p.encrypted_metadata) =>
            {
                // Either the draft was never dispatched or another device won
                // base + 1. Reconcile against the original, not the new head.
                let Some(source) = self.legacy_base(state, row).await? else {
                    return Ok(Outcome::Deferred);
                };
                original = source;
                Decision::Unsent(Some(&original))
            }
            _ => return Ok(Outcome::Deferred),
        };
        self.recheck_legacy(state, path, decision).await
    }

    async fn recheck_legacy(
        &self,
        state: &StateRow,
        path: &str,
        decision: Decision<'_>,
    ) -> Result<Outcome, H::Error> {
        let direction = if matches!(decision, Decision::Unsent(_)) {
            Direction::Upload
        } else {
            Direction::Download
        };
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
        blocks.admit(path, direction).await?;
        let size = blocks.host.verification_size(path).await?;
        let Some(cost) = blocks.verification_cost(path, size.unwrap_or(0)) else {
            return Ok(Outcome::Deferred);
        };
        let mut attempt = blocks
            .reserved(
                path,
                cost.bytes,
                upload_purpose(path),
                stages::OperationKind::Metadata(direction),
            )
            .await?;
        attempt.host.limit_verification(cost.verification_limit);
        let _guard = blocks.coordinator.acquire(&resources).await;
        self.check()?;
        for name in &paths {
            attempt.admit(name, direction).await?;
        }
        // Conversion only reads the destination. An independent draft at
        // the old name must wait until the move has been published.
        let owner = attempt.ownership(entry, &paths).await?;
        attempt.check_generation()?;
        if blocks.coordinator.recovery_pending(&state.entry_id)
            || owner.state.as_ref() != Some(state)
            || !owner.permits(&[path])
        {
            return Ok(Outcome::Deferred);
        }
        let writer = attempt.host.writer();
        let exists = writer.exists(path).await?;
        if blocks.coordinator.recovery_pending(&state.entry_id) {
            return Ok(Outcome::Deferred);
        }
        if let Decision::Unsent(head) = decision {
            if let Some(old) = base.path.as_deref().filter(|old| *old != path)
                && !owner.recreated_source()
                && writer.exists(old).await?
            {
                return Ok(Outcome::Deferred);
            }
            if state.local.as_ref().is_some_and(|local| local.deleted) {
                if exists {
                    return Ok(Outcome::Deferred);
                }
                return attempt.convert(state, head, path, None).await;
            }
        }
        if !exists
            && state
                .dirty
                .as_ref()
                .is_some_and(|p| p.deleted_after_v2() && p.op == Operation::Upsert)
        {
            // The receipt or unchanged base settles the original upsert. Only
            // an explicit delete event may now remove its authenticated head.
            match decision {
                Decision::Accepted(row) => {
                    return match attempt.convert(state, Some(row), path, None).await? {
                        Outcome::Converted(_) => Ok(Outcome::Accepted),
                        other => Ok(other),
                    };
                }
                Decision::Unsent(Some(row)) => {
                    return attempt.convert(state, Some(row), path, None).await;
                }
                Decision::Unsent(None) => {
                    // No server revision ever owned this ID. The coordinator
                    // still holds the entry and all its paths.
                    attempt.check_generation()?;
                    if !store::run(attempt.tables, Op::CancelV2Create(Box::new(state.clone())))
                        .await
                        .map_err(Into::into)?
                    {
                        return Ok(Outcome::Deferred);
                    }
                    attempt.check_generation()?;
                    return Ok(Outcome::Accepted);
                }
            }
        }
        if !exists {
            let Decision::Accepted(row) = decision else {
                return Ok(Outcome::Deferred);
            };
            if !row.deleted {
                return Ok(Outcome::Deferred);
            }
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
        attempt.admit(path, direction).await?;
        if length > sync_content::v3::MAX_FILE
            || blocks.coordinator.recovery_pending(&state.entry_id)
        {
            return Ok(Outcome::Deferred);
        }
        let row = match decision {
            Decision::Accepted(row) => row,
            Decision::Unsent(head) => {
                return attempt
                    .convert(state, head, path, Some((&hash, length)))
                    .await;
            }
        };
        attempt
            .finish_ack(
                state.clone(),
                row.clone(),
                entry,
                (hash, length),
                Direction::Download,
            )
            .await?;
        Ok(Outcome::Accepted)
    }
}

fn exact_echo(
    state: &StateRow,
    p: &store::PendingRow,
    path: &str,
    row: &RemoteRow,
    wire: &str,
) -> bool {
    let deleted = p.op == Operation::Delete;
    let same_root = match row.v3.as_ref().and_then(|v| v.content_ref) {
        Some(ContentRef::WholeV2(root)) => p.blob_id.as_ref() == Some(&root.to_string()),
        None => deleted,
        _ => false,
    };
    let saved_size = state.local.as_ref().and_then(|l| l.local_size);
    row.deleted == deleted
        && row.path.as_deref() == Some(path)
        && row.hash == p.hash
        && wire == p.encrypted_metadata
        && same_root
        && (deleted
            || saved_size.is_none_or(|size| {
                row.v3.as_ref().and_then(|v| v.length).map(|n| n as f64) == Some(size)
            }))
}

pub(super) fn eligible(p: &store::PendingRow) -> bool {
    p.blocked.is_none()
}

fn consistent(state: &StateRow, p: &store::PendingRow) -> bool {
    let Some(local) = &state.local else {
        return false;
    };
    let base = &state.base;
    let deleted = p.op == Operation::Delete;
    if state.has_v3()
        || !eligible(p)
        || p.queued_block()
        || local.path.is_none() != deleted
        || !p.matches_source(local, base)
    {
        return false;
    }
    if base.revision == 0 {
        // V2 restaging a create after a save could copy the previous
        // local blob and digest into both base fields. Neither identifies
        // a server revision. Conversion still requires an empty ID lookup.
        let local_fallback = match (&base.blob_id, &base.hash) {
            (None, None) => true,
            (Some(blob), Some(hash)) => {
                blob.parse::<Id>().is_ok() && crate::execution::mutation::parse_digest(hash).is_ok()
            }
            _ => false,
        };
        return !deleted && state.remote.is_none() && base.path.is_none() && local_fallback;
    }
    base.path.is_some()
        && base.blob_id.is_some()
        && state
            .remote
            .as_ref()
            .is_some_and(|r| base.matches_live_source(r) && r.path == base.path)
}
