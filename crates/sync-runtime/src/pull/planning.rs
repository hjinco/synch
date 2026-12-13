use super::{groups::OtherEntry, selection::Selection, *};
use std::collections::HashSet;

fn matches_remote(row: &Row, metadata: &Metadata, blob: Option<&str>, deleted: bool) -> bool {
    row.path.as_ref() == Some(&metadata.path)
        && row.hash == metadata.hash
        && row.blob_id.as_deref() == blob
        && row.deleted == deleted
}

// Check ownership before reading or decrypting the pending mutation.
fn can_adopt(owner: &Row, path: &str) -> bool {
    owner.revision == Some(0) && !owner.deleted && owner.path.as_deref() == Some(path)
}

fn adoption(
    owner: &Row,
    pending: Pending,
    local: &Metadata,
    remote: &Metadata,
) -> Option<Adoption> {
    if local.path != remote.path || local.hash.as_deref().is_none_or(str::is_empty) {
        return None;
    }
    Some(Adoption {
        entry: owner.clone(),
        pending,
        hash_matches: local.hash == remote.hash && owner.hash == remote.hash,
    })
}

fn move_source<'a>(row: &'a Row, to: &str) -> Option<&'a str> {
    row.path
        .as_deref()
        .filter(|p| !p.is_empty() && *p != to && !row.deleted)
}

impl<I: Planning> PullService<'_, I> {
    async fn committed(&self, item: &Entry) -> Result<bool, I::Error> {
        let io = self.io;
        if !io
            .dirty(item.id())
            .await?
            .is_some_and(|p| p.base_revision == item.state.revision)
        {
            return Ok(false);
        }
        Ok(io.remote(item.id()).await?.is_some_and(|r| {
            matches_remote(
                &r,
                &item.metadata,
                item.state.blob_id.as_deref(),
                item.state.deleted,
            )
        }))
    }
    async fn adopt(&self, item: &Entry, owner: &Row) -> Result<Option<Adoption>, I::Error> {
        if !can_adopt(owner, &item.metadata.path) {
            return Ok(None);
        }
        let Some(pending) = self
            .io
            .dirty(&owner.entry_id)
            .await?
            .filter(|p| p.op == crate::Operation::Upsert)
        else {
            return Ok(None);
        };
        let metadata = self.io.pending_metadata(&pending).await?;
        Ok(adoption(owner, pending, &metadata, &item.metadata))
    }
    async fn movement(&self, row: &Row, to: &str, adopted: bool) -> Result<Option<Move>, I::Error> {
        let Some(from) = move_source(row, to) else {
            return Ok(None);
        };
        if !self.io.exists(from).await? {
            return Ok(None);
        }
        if self.io.exists(to).await? {
            return Ok(self.io.same(from, to).await?.then_some(Move::Alias));
        }
        Ok((!adopted && self.io.dirty(&row.entry_id).await?.is_none()).then_some(Move::Rename))
    }
    pub(super) async fn plan(
        &self,
        selection: &mut Selection,
        items: &[Entry],
        last: bool,
        completed: &HashSet<String>,
    ) -> Result<(Vec<Batch>, Vec<Entry>), I::Error> {
        let io = self.io;
        for e in items {
            e.validate().map_err(|e| I::invalid(&e))?
        }
        let mut inputs = vec![];
        for e in items {
            let path = &e.metadata.path;
            let deleted = e.state.deleted;
            let excluded = !io.allowed(path, deleted)? || io.hidden(path).await?;
            inputs.push(Item {
                path: path.clone(),
                entry_id: e.id().into(),
                updated_seq: e.state.updated_seq,
                revision: e.state.revision,
                deleted,
                excluded,
                managed_live: !excluded && !deleted && io.managed(path)?,
                applied: completed.contains(e.id()),
                context_only: e.context_only,
            });
        }
        let mut manifest = Manifest::new(inputs);
        let mut skipped = vec![];
        let mut superseded = vec![];
        let mut active = vec![];
        for index in manifest.lookups() {
            let item = items[index].clone();
            let existing = io.entry(item.id()).await?;
            let rev = existing.as_ref().and_then(|r| r.revision);
            let action = manifest.inspect(index, rev).map_err(I::invalid)?;
            match action {
                Inspection::Ignore => (),
                Inspection::Rollback => io.rollback(item.rollback(rev.unwrap_or_default()))?,
                Inspection::Supersede => superseded.push(OtherEntry { item, existing }),
                Inspection::Skip => skipped.push(OtherEntry { item, existing }),
                Inspection::CheckMerge if self.committed(&item).await? => {
                    skipped.push(OtherEntry { item, existing })
                }
                _ => active.push((index, item, existing, action != Inspection::NoTarget)),
            }
        }
        let mut targets = vec![];
        let mut candidates = vec![];
        for (index, item, existing, lookup) in active {
            let path = &item.metadata.path;
            let owner = if lookup && !item.state.deleted {
                io.owner(path).await?.filter(|o| o.entry_id != item.id())
            } else {
                None
            };
            let adopted = if let Some(r) = &owner {
                self.adopt(&item, r).await?
            } else {
                None
            };
            let owner_id = owner
                .as_ref()
                .filter(|_| adopted.is_none())
                .map(|o| o.entry_id.clone());
            let moved = if let Some(id) = &owner_id {
                selection.moved(io, id, path).await?
            } else {
                false
            };
            targets.push(Target {
                index,
                owner_id,
                moved,
            });
            candidates.push((item, existing, owner, adopted))
        }
        manifest.plan(targets, last).map_err(I::invalid)?;
        let mut paths = HashSet::new();
        let mut plans = vec![];
        let mut deferred = vec![];
        for (i, (item, mut existing, owner, adopted)) in candidates.into_iter().enumerate() {
            let path = &item.metadata.path;
            let decision = manifest
                .destination(i, paths.contains(path))
                .map_err(I::invalid)?;
            match decision {
                Destination::Defer => {
                    deferred.push(item);
                    continue;
                }
                Destination::Rollback => {
                    io.rollback(
                        item.rollback(
                            existing
                                .and_then(|r| r.revision)
                                .ok_or_else(|| I::invalid("Missing local revision for rollback"))?,
                        ),
                    )?;
                    continue;
                }
                _ => (),
            }
            if let Some(old) = existing.as_ref().and_then(|r| r.path.as_deref())
                && (io.excluded(old).await? || io.hidden(old).await?)
            {
                existing = None
            }
            let collision = decision == Destination::Conflict;
            let path = match decision {
                Destination::Delete => None,
                Destination::Conflict => Some(self.remote_conflict_path(path).await?),
                _ => Some(path.clone()),
            };
            if !item.state.deleted && path.as_deref().is_none_or(str::is_empty) {
                return Err(I::invalid(&format!(
                    "Entry state {}@{} has no target path.",
                    item.id(),
                    item.state.revision
                )));
            }
            let movement = match (&existing, &path) {
                (Some(r), Some(to)) if !collision => {
                    self.movement(r, to, adopted.is_some()).await?
                }
                _ => None,
            };
            if let Some(p) = &path {
                paths.insert(p.clone());
                self.claim(p)
            }
            let displaced = if decision == Destination::Supersede {
                owner
            } else {
                None
            };
            plans.push(Plan {
                item,
                existing,
                adopted,
                displaced,
                movement,
                collision,
                path,
                stored: None,
                content: Content::None,
                cache_base: false,
                resolution: Default::default(),
            })
        }
        if !self.options.read_only {
            for p in &mut plans {
                p.stored = io.stored(p.item.id()).await?
            }
        }
        let mut batches = group_applications(plans, superseded, skipped, self.options.read_only);
        for batch in &mut batches {
            for path in std::mem::take(&mut batch.retire) {
                if !io.excluded(&path).await? {
                    batch.retire.push(path)
                }
            }
            if !self.options.read_only {
                batch.snapshot = unique(
                    std::mem::take(&mut batch.snapshot)
                        .into_iter()
                        .chain(batch.retire.iter().cloned()),
                );
            }
        }
        Ok((batches, deferred))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn owner() -> Row {
        Row {
            path: Some("note".into()),
            revision: Some(0),
            hash: Some("h".into()),
            ..Row::default()
        }
    }

    #[test]
    fn only_live_unpublished_owners_at_the_target_can_be_adopted() {
        let mut row = owner();
        assert!(can_adopt(&row, "note"));
        assert!(!can_adopt(&row, "other"));
        row.deleted = true;
        assert!(!can_adopt(&row, "note"));
        row.deleted = false;
        for revision in [None, Some(1)] {
            row.revision = revision;
            assert!(!can_adopt(&row, "note"));
        }
    }

    #[test]
    fn adoption_requires_valid_local_metadata_but_allows_divergent_content() {
        let pending = Pending {
            created_at: None,
            entry_id: "local".into(),
            op: crate::Operation::Upsert,
            base_revision: 0,
            blob_id: None,
            mutation_id: "mutation".into(),
            encrypted_metadata: String::new(),
        };
        let remote = Metadata {
            path: "note".into(),
            hash: Some("h".into()),
        };
        let decide = |row: &Row, local: &Metadata| {
            adoption(row, pending.clone(), local, &remote).map(|a| a.hash_matches)
        };
        assert_eq!(decide(&owner(), &remote), Some(true));
        assert_eq!(
            decide(
                &Row {
                    hash: None,
                    ..owner()
                },
                &remote
            ),
            Some(false)
        );
        let mut local = remote.clone();
        local.hash = Some("edited".into());
        assert_eq!(decide(&owner(), &local), Some(false));
        local.path = "other".into();
        assert_eq!(decide(&owner(), &local), None);
        local.path = remote.path.clone();
        for hash in [None, Some(String::new())] {
            local.hash = hash;
            assert_eq!(decide(&owner(), &local), None);
        }
    }

    #[test]
    fn move_requires_a_live_distinct_source() {
        assert_eq!(move_source(&owner(), "other"), Some("note"));
        assert_eq!(move_source(&owner(), "note"), None);
        assert_eq!(
            move_source(
                &Row {
                    deleted: true,
                    ..owner()
                },
                "other"
            ),
            None
        );
        assert_eq!(
            move_source(
                &Row {
                    path: Some(String::new()),
                    ..owner()
                },
                "other"
            ),
            None
        );
    }

    #[test]
    fn committed_content_must_match_the_blob_and_deletion_state() {
        let metadata = Metadata {
            path: "note".into(),
            hash: Some("h".into()),
        };
        assert!(matches_remote(&owner(), &metadata, None, false));
        assert!(!matches_remote(&owner(), &metadata, Some("other"), false));
        assert!(!matches_remote(&owner(), &metadata, None, true));
    }
}

#[cfg(test)]
mod scenarios;
