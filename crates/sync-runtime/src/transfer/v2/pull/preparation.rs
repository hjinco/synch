use super::{pending::PendingWrites, *};
use std::cell::LazyCell;
use std::collections::{HashMap, HashSet};
use sync_content::{
    Operation,
    blob::{WholeV2Sizes, WorkingBytes},
};

pub(super) enum BatchCost {
    Snapshot {
        bytes: WorkingBytes,
        verification_limit: u32,
    },
    Standard(WorkingBytes),
}

impl<I: Preparation> PullService<'_, I> {
    // A captured attachment stays on disk. Only a conditional comparison
    // or adoption needs a retained local copy in an ordinary pull.
    fn captures_attachment(&self, plan: &Plan) -> Result<bool, I::Error> {
        if !self.options.capture_replacements
            || self.options.read_only
            || plan.content != Content::Download
            || plan.resolution.merge.is_some()
        {
            return Ok(false);
        }
        let Some(path) = plan.path() else {
            return Ok(false);
        };
        Ok(!sync_rules::supports_text_replacement(path) && !self.io.managed(path)?)
    }

    pub(super) async fn estimate(&self, batch: &Batch) -> Result<BatchCost, I::Error> {
        // V2 groups dependent moves atomically. Price the entire group before
        // locking a path. Unknown sizes cannot authorize a snapshot overage.
        let mut priced = batch.superseded.is_empty();
        let mut downloads = WorkingBytes::default();
        let mut journal = 0.;
        let mut largest = sync_content::blob::StoredBytes(0);
        for plan in &batch.plans {
            let stored = plan.item.state.stored_bytes().map_err(|e| I::invalid(&e))?;
            priced &= plan.stored.as_ref().is_none_or(|row| row.dirty.is_none())
                && !matches!(
                    plan.placement,
                    Placement::Supersede { .. } | Placement::Conflict { .. }
                )
                && plan
                    .placement
                    .adopted()
                    .is_none_or(|draft| draft.hash_matches);
            if plan.content != Content::Download {
                continue;
            }
            let Some(size) = stored else {
                priced = false;
                continue;
            };
            downloads += WholeV2Sizes::download_working_bytes(size);
            largest.0 = largest.0.max(size.0);
            if !self.options.atomic_writes && !plan.cache_base() {
                journal += 2. * size.0 as f64;
            }
        }
        if priced && let Some(local) = self.io.snapshot_sizes(&batch.snapshot).await? {
            if largest.0 > u32::MAX as u64 {
                return Err(I::invalid("Download exceeds snapshot range"));
            }
            // A retained comparison may need a sealed backup. Digest-only
            // checks run sequentially, releasing both copies between reads.
            let mut keeps_local = false;
            for plan in &batch.plans {
                if plan.cache_base()
                    || (plan.content == Content::Download && !self.captures_attachment(plan)?)
                {
                    keeps_local = true;
                    break;
                }
            }
            let backup = if keeps_local {
                sync_vault_io::merge_working_bytes(local.total).0 + 4. * local.total
            } else {
                0.
            };
            let limit = WholeV2Sizes::plaintext_hint(largest).0.max(local.largest);
            return Ok(BatchCost::Snapshot {
                bytes: WorkingBytes(downloads.0 + journal + backup + 2. * limit),
                verification_limit: limit as u32,
            });
        }
        let mut estimate = self.io.estimate(downloads, &batch.snapshot).await?;
        if !priced && let Some(window) = self.io.bulk_window()? {
            // No growth under locks. The cache, merge and any conflict
            // copies must fit the same grant as the incoming envelopes.
            estimate.0 = estimate.0.max(window as f64);
        }
        Ok(BatchCost::Standard(estimate))
    }

    // An editor can beat the watcher. Recognize interrupted moves and aliases
    // before recording changes, or a retry could invent a second local owner.
    async fn edits(
        &self,
        plans: &[Plan],
        disk: &[(String, Option<String>)],
    ) -> Result<Vec<String>, I::Error> {
        let io = self.io;
        // Only a potential rename needs to look up both ends of a move.
        let hashes = LazyCell::new(|| {
            disk.iter()
                .map(|(p, h)| (p.as_str(), h))
                .collect::<HashMap<_, _>>()
        });
        let mut known = HashSet::new();
        let mut adopted = HashSet::new();
        let mut renamed = HashSet::new();
        for p in plans {
            for row in [p.existing.as_ref(), p.placement.previous_owner()]
                .into_iter()
                .flatten()
            {
                if let Some(path) = &row.path {
                    known.insert(path);
                }
            }
            if p.placement.adopted().is_some_and(|a| a.hash_matches)
                && let Some(path) = p.path()
            {
                adopted.insert(path);
            }
            let Some(old) = p
                .existing
                .as_ref()
                .filter(|r| !r.deleted && !matches!(p.placement, Placement::Conflict { .. }))
            else {
                continue;
            };
            let (Some(from), Some(to)) = (old.path.as_deref(), p.path()) else {
                continue;
            };
            if from == to {
                continue;
            }
            let Some(target) = hashes.get(to).copied().filter(|h| h.is_some()) else {
                continue;
            };
            if io.local_at(to).await?.is_some() {
                continue;
            }
            let source = hashes.get(from).copied();
            if source == Some(&None)
                && (target == &old.hash || target == &p.item.metadata.hash)
                && io.dirty(&old.entry_id).await?.is_none()
            {
                renamed.insert(from);
                renamed.insert(to);
            } else if target == &p.item.metadata.hash
                || (source == Some(target) && p.placement.movement() == Some(Move::Alias))
            {
                renamed.insert(to);
            }
        }
        let mut changed = vec![];
        for (path, hash) in disk {
            if renamed.contains(path.as_str())
                || (hash.is_none() && !known.contains(path))
                || io.managed(path)?
            {
                continue;
            }
            let local = io.local_at(path).await?;
            if hash.as_ref() == local.as_ref().and_then(|r| r.hash.as_ref()) {
                continue;
            }
            if let Some(local) = local
                && hash.is_some()
                && !adopted.contains(path.as_str())
                && io
                    .dirty(&local.entry_id)
                    .await?
                    .is_some_and(|p| p.op == Operation::Upsert)
            {
                continue;
            }
            changed.push(path.clone())
        }
        Ok(changed)
    }
    pub(super) async fn prepare(
        &self,
        slot: usize,
        mut batch: Batch,
    ) -> Result<Option<Application>, I::Error> {
        let io = self.io;
        self.check_pull()?;
        let mut disk = vec![];
        for path in &batch.snapshot {
            disk.push((path.clone(), io.hash(slot, path).await?))
        }
        let edits = self.edits(&batch.plans, &disk).await?;
        if !edits.is_empty() {
            self.record_edits(slot, &edits).await?;
            return Ok(None);
        }
        for p in &batch.plans {
            if !matches!(p.content, Content::Download | Content::Adopt) {
                continue;
            }
            self.check_pull()?;
            io.content(slot, &p.download().map_err(I::invalid)?, self.check)
                .await?;
        }
        let pending = if self.options.read_only {
            PendingWrites::default()
        } else {
            self.resolve_pending(slot, &mut batch, &mut disk).await?
        };
        for plan in &mut batch.plans {
            // The projected disk can still make this a create after moves.
            plan.resolution.capture = self.captures_attachment(plan)?;
        }
        Ok(Some(Application::build(
            batch,
            disk,
            pending,
            !self.options.read_only && !self.options.atomic_writes,
        )))
    }
}
