use super::{pending::PendingWrites, *};
use crate::{
    Operation,
    blob::{WholeV2Sizes, WorkingBytes},
};
use std::cell::LazyCell;
use std::collections::{HashMap, HashSet};

impl<I: Preparation> PullService<'_, I> {
    pub(super) async fn estimate(&self, batch: &Batch) -> Result<WorkingBytes, I::Error> {
        let mut downloads = WorkingBytes::default();
        for p in &batch.plans {
            let stored = p.item.state.stored_bytes().map_err(|e| I::invalid(&e))?;
            if let Some(size) = stored
                && p.content == Content::Download
            {
                downloads += WholeV2Sizes::download_working_bytes(size);
            }
        }
        self.io.estimate(downloads, &batch.snapshot).await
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
        if self.options.capture_replacements && !self.options.read_only {
            for plan in &mut batch.plans {
                if plan.content == Content::Download
                    && plan.resolution.merge.is_none()
                    && let Some(path) = plan.path()
                {
                    // The projected disk can still make this a create after moves.
                    plan.resolution.capture =
                        !crate::rules::auto_merge(path) && !io.managed(path)?;
                }
            }
        }
        Ok(Some(Application::build(
            batch,
            disk,
            pending,
            !self.options.read_only && !self.options.atomic_writes,
        )))
    }
}
