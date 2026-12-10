use super::{
    application::{Conflict, Resolution},
    *,
};
use crate::{
    Operation,
    conflict::{self, Attempt},
};
use std::collections::{HashMap, HashSet};

impl<I: Workspace> PullService<'_, I> {
    pub(super) async fn estimate(&self, batch: &Batch) -> Result<f64, I::Error> {
        let mut sizes = vec![];
        for p in &batch.plans {
            if let Some(size) = p.item.state.blob_size {
                if !(0.0..=9_007_199_254_740_991.0).contains(&size) || size.fract() != 0.0 {
                    return Err(I::invalid(&format!(
                        "Entry state {} has an invalid blob size.",
                        p.item.id()
                    )));
                }
                if p.content == Content::Download {
                    sizes.push(size as u64)
                }
            }
        }
        self.io.estimate(&sizes, &batch.snapshot).await
    }
    // An editor can beat the watcher. Recognize interrupted moves and aliases
    // before recording changes, or a retry could invent a second local owner.
    async fn edits(
        &self,
        plans: &[Plan],
        disk: &[(String, Option<String>)],
    ) -> Result<Vec<String>, I::Error> {
        let io = self.io;
        let hashes: HashMap<_, _> = disk.iter().map(|(p, h)| (p, h)).collect();
        let mut known = HashSet::new();
        let mut adopted = HashSet::new();
        let mut renamed = HashSet::new();
        for p in plans {
            for row in [
                p.existing.as_ref(),
                p.adopted.as_ref().map(|a| &a.entry),
                p.displaced.as_ref(),
            ]
            .into_iter()
            .flatten()
            {
                if let Some(path) = &row.path {
                    known.insert(path);
                }
            }
            if p.adopted.as_ref().is_some_and(|a| a.hash_matches)
                && let Some(path) = &p.path
            {
                adopted.insert(path);
            }
            let Some(old) = p.existing.as_ref().filter(|r| !r.deleted && !p.collision) else {
                continue;
            };
            let (Some(from), Some(to)) = (&old.path, &p.path) else {
                continue;
            };
            let Some(target) = hashes.get(to).copied().filter(|h| h.is_some()) else {
                continue;
            };
            if from == to || io.local_at(to).await?.is_some() {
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
                || (source == Some(target) && p.movement == Some(Move::Alias))
            {
                renamed.insert(to);
            }
        }
        let mut changed = vec![];
        for (path, hash) in disk {
            if renamed.contains(path)
                || io.managed(path)?
                || (hash.is_none() && !known.contains(path))
            {
                continue;
            }
            let local = io.local_at(path).await?;
            if hash.as_ref() == local.as_ref().and_then(|r| r.hash.as_ref()) {
                continue;
            }
            if let Some(local) = local
                && hash.is_some()
                && !adopted.contains(path)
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
    async fn pending(&self, p: &Plan) -> Result<Vec<Pending>, I::Error> {
        let mut primary = p.stored.as_ref().and_then(|s| s.dirty.clone());
        if primary.is_none() && p.adopted.is_none() {
            // A tombstone's historical path may already belong to another entry.
            let paths: Vec<_> = [
                p.path.as_ref(),
                p.existing.as_ref().and_then(|r| r.path.as_ref()),
            ]
            .into_iter()
            .flatten()
            .collect();
            if !paths.is_empty() {
                for m in self.io.mutations().await? {
                    if paths.contains(&&self.io.pending_metadata(&m).await?.path) {
                        primary = Some(m);
                        break;
                    }
                }
            }
        }
        let displaced = if let Some(owner) = &p.displaced
            && primary
                .as_ref()
                .is_none_or(|m| m.entry_id != owner.entry_id)
        {
            self.io.dirty(&owner.entry_id).await?
        } else {
            None
        };
        let adoption = p
            .adopted
            .as_ref()
            .filter(|a| !a.hash_matches)
            .map(|a| a.pending.clone());
        Ok([primary, displaced, adoption]
            .into_iter()
            .flatten()
            .collect())
    }
    async fn prefer_remote(&self, path: &str) -> Result<bool, I::Error> {
        Ok(self.io.excluded(path).await? || self.io.managed(path)? || self.io.hidden(path).await?)
    }
    async fn conflict(
        &self,
        slot: usize,
        m: &Pending,
        path: String,
    ) -> Result<(Conflict, String), I::Error> {
        let io = self.io;
        let conflict_path = if crate::rules::conflict_policy(&io.policy()?)
            .preserve_copy(m.op == Operation::Upsert)
            && io.exists(&path).await?
        {
            let dest = self.conflict_path(&path, false).await?;
            io.copy(slot, &path, &dest).await?;
            Some(dest)
        } else {
            None
        };
        Ok((
            Conflict {
                entry_id: m.entry_id.clone(),
                op: m.op,
                reason: "local_pending_mutation",
                original_path: path,
                conflict_path,
            },
            m.mutation_id.clone(),
        ))
    }
    async fn resolve(
        &self,
        slot: usize,
        p: &Plan,
        m: &Pending,
        metadata: &Metadata,
    ) -> Result<Decision, I::Error> {
        if self.prefer_remote(&metadata.path).await? {
            return Ok(Decision::Accept);
        }
        let source = p.stored.as_ref().filter(|s| {
            p.content == Content::Download
                && s.dirty
                    .as_ref()
                    .is_some_and(|d| d.mutation_id == m.mutation_id)
        });
        let attempts = conflict::pending_attempts(conflict::PendingConflict {
            pending: conflict::Pending {
                entry_id: m.entry_id.clone(),
                op: m.op,
                path: metadata.path.clone(),
                hash: metadata.hash.clone(),
            },
            incoming: conflict::Incoming {
                entry_id: p.item.id().into(),
                deleted: p.item.state.deleted,
                path: p.item.metadata.path.clone(),
                final_path: p.path.clone(),
                hash: p.item.metadata.hash.clone(),
            },
            source: source.map(|s| conflict::MergeSource {
                local_path: s.local.as_ref().and_then(|r| r.path.clone()),
                base_blob_id: s.base.blob_id.clone(),
                base_hash: s.base.hash.clone(),
            }),
        });
        for a in attempts {
            match a {
                Attempt::AcceptDelete => return Ok(Decision::Accept),
                Attempt::VerifyFile => {
                    if self.io.hash(slot, &metadata.path).await? == metadata.hash {
                        return Ok(Decision::Merge(Merge::AlreadyPresent));
                    }
                }
                Attempt::Merge => {
                    if let Some(s) = source
                        && let Some(merge) = self.io.merge(slot, p.item.id(), m, &s.base).await?
                    {
                        return Ok(Decision::Merge(merge));
                    }
                }
            }
        }
        Ok(Decision::Copy)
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
            io.content(
                slot,
                &Download {
                    state: &p.item.state,
                    final_path: p
                        .path
                        .as_deref()
                        .ok_or_else(|| I::invalid("Missing path for pull content"))?,
                    hash: p
                        .item
                        .metadata
                        .hash
                        .as_deref()
                        .ok_or_else(|| I::invalid("Missing pull hash"))?,
                    existing: p.existing.as_ref(),
                    cache_base: p.cache_base,
                    content: p.content,
                },
                self.check,
            )
            .await?;
        }
        let mut seen = HashSet::new();
        let mut copies = vec![];
        let mut clear = vec![];
        let mut resolutions = vec![];
        for p in &batch.plans {
            let mut r = Resolution::default();
            if !self.options.read_only {
                for m in self.pending(p).await? {
                    if !seen.insert(m.mutation_id.clone()) {
                        continue;
                    }
                    batch.locks.dirty_entry_ids.push(m.entry_id.clone());
                    if m.entry_id == p.item.id() {
                        r.pending.get_or_insert(m.mutation_id.clone());
                    }
                    let metadata = io.pending_metadata(&m).await?;
                    match self.resolve(slot, p, &m, &metadata).await? {
                        Decision::Accept => clear.push(m.mutation_id),
                        Decision::Merge(merge) => {
                            if merge != Merge::Local {
                                clear.push(m.mutation_id)
                            }
                            r.merge = Some(merge)
                        }
                        Decision::Copy => {
                            copies.push(self.conflict(slot, &m, metadata.path).await?)
                        }
                    }
                }
            }
            resolutions.push(r)
        }
        if !self.options.read_only {
            for e in &batch.superseded {
                if let Some(m) = io.dirty(e.id()).await?
                    && seen.insert(m.mutation_id.clone())
                {
                    let path = io.pending_metadata(&m).await?.path;
                    if !self.prefer_remote(&path).await? {
                        batch.locks.dirty_entry_ids.push(m.entry_id.clone());
                        copies.push(self.conflict(slot, &m, path).await?)
                    }
                }
            }
        }
        Ok(Some(Application::build(
            batch,
            disk,
            copies,
            resolutions,
            clear,
            !self.options.read_only && !self.options.atomic_writes,
        )))
    }
}
enum Decision {
    Accept,
    Merge(Merge),
    Copy,
}
