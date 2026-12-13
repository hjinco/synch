//! Resolve pending edits before planning vault writes. A mutation can surface
//! through several owners in the same batch, but it must be handled only once.
use super::*;
use crate::{
    Operation,
    conflict::{self, Attempt},
};
use std::collections::HashSet;

#[derive(Default)]
pub(super) struct PendingWrites {
    pub copies: Vec<Write>,
    pub clear: Vec<(String, String)>,
}

enum Decision {
    Accept,
    Merge(Merge),
    Copy,
}

impl<I: Preparation> PullService<'_, I> {
    pub(super) async fn resolve_pending(
        &self,
        slot: usize,
        batch: &mut Batch,
        disk: &mut Vec<(String, Option<String>)>,
    ) -> Result<PendingWrites, I::Error> {
        let mut seen = HashSet::new();
        let mut writes = PendingWrites::default();
        for plan in &mut batch.plans {
            for mutation in self.pending_for(plan).await? {
                if !seen.insert(mutation.mutation_id.clone()) {
                    continue;
                }
                if mutation.entry_id == plan.item.id() {
                    plan.resolution
                        .pending
                        .get_or_insert_with(|| mutation.mutation_id.clone());
                }
                let metadata = self.io.pending_metadata(&mutation).await?;
                match self.resolve(slot, plan, &mutation, &metadata).await? {
                    Decision::Copy => {
                        writes.copies.push(
                            self.conflict(
                                slot,
                                &mutation,
                                metadata.path,
                                plan.item.state.updated_at,
                                disk,
                            )
                            .await?,
                        );
                        continue;
                    }
                    Decision::Merge(merge) => {
                        plan.resolution.merge = Some(merge);
                        // Committing a local merge replaces the mutation with its rebased edit.
                        if merge == Merge::Local {
                            continue;
                        }
                    }
                    Decision::Accept => (),
                }
                writes.clear.push((mutation.entry_id, mutation.mutation_id));
            }
        }
        for entry in &batch.superseded {
            if let Some(mutation) = self.io.dirty(entry.id()).await?
                && seen.insert(mutation.mutation_id.clone())
            {
                let path = self.io.pending_metadata(&mutation).await?.path;
                if !self.prefer_remote(&path).await? {
                    writes.copies.push(
                        self.conflict(slot, &mutation, path, entry.state.updated_at, disk)
                            .await?,
                    )
                }
            }
        }
        Ok(writes)
    }

    async fn primary_mutation(&self, plan: &Plan) -> Result<Option<Pending>, I::Error> {
        let dirty = plan.stored.as_ref().and_then(|s| s.dirty.as_ref());
        if dirty.is_some() || plan.placement.adopted().is_some() {
            return Ok(dirty.cloned());
        }
        // Only search the destination and the current local path. A tombstone's
        // historical path may already belong to another entry.
        let destination = plan.path();
        let current = plan.existing.as_ref().and_then(|row| row.path.as_deref());
        if destination.is_none() && current.is_none() {
            return Ok(None);
        }
        for mutation in self.io.mutations().await? {
            let metadata = self.io.pending_metadata(&mutation).await?;
            let path = Some(metadata.path.as_str());
            if path == destination || path == current {
                return Ok(Some(mutation));
            }
        }
        Ok(None)
    }

    async fn pending_for(&self, plan: &Plan) -> Result<Vec<Pending>, I::Error> {
        let primary = self.primary_mutation(plan).await?;
        let displaced = if let Some(owner) = plan.placement.displaced()
            && primary
                .as_ref()
                .is_none_or(|m| m.entry_id != owner.entry_id)
        {
            self.io.dirty(&owner.entry_id).await?
        } else {
            None
        };
        let adoption = plan
            .placement
            .adopted()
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
        revision_time: f64,
        disk: &mut Vec<(String, Option<String>)>,
    ) -> Result<Write, I::Error> {
        let io = self.io;
        let mut existing = None;
        let mut captured = None;
        let preserve = io.policy()?.preserve_copy(m.op == Operation::Upsert);
        let conflict_path = if preserve && io.exists(&path).await? {
            // The same pending edit must find its copy even after a cold
            // restart. Older rows may only have the incoming revision time.
            let time = I::utc_time(m.created_at.unwrap_or(revision_time))?;
            let mut source_hash = None;
            let destination = crate::rules::available_conflict_copy(
                &path,
                time,
                &self.claims,
                async |candidate| {
                    use crate::recovery::PathKind;
                    existing = None;
                    match io.copy_kind(slot, candidate, self.check).await? {
                        None => Ok(false),
                        Some(PathKind::Folder) => Ok(true),
                        Some(PathKind::File) => {
                            if source_hash.is_none() {
                                source_hash = io.hash(slot, &path).await?;
                            }
                            let hash = io.hash(slot, candidate).await?;
                            if hash.is_some() && hash == source_hash {
                                existing = hash;
                                Ok(false)
                            } else {
                                Ok(true)
                            }
                        }
                    }
                },
            )
            .await?;
            captured = Some(match &existing {
                Some(hash) => hash.clone(),
                None => io.copy(slot, &path, &destination).await?,
            });
            Some(destination)
        } else {
            None
        };
        // The editor can change and restore the source while the copy is being
        // prepared. Revalidate the bytes actually captured for this copy.
        if preserve {
            disk.push((path.clone(), captured));
        }
        Ok(Write::Conflict {
            event: Conflict {
                entry_id: m.entry_id.clone(),
                op: m.op,
                reason: "local_pending_mutation",
                original_path: path,
                conflict_path,
            },
            mutation_id: m.mutation_id.clone(),
            existing_copy_hash: existing,
        })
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
                final_path: p.path().map(str::to_owned),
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
}
