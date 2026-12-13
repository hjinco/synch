use super::{
    groups::OtherEntry,
    placement::{Owner, PathClaim},
    selection::Selection,
    *,
};
use std::collections::HashSet;

fn matches_remote(row: &Row, metadata: &Metadata, blob: Option<&str>, deleted: bool) -> bool {
    row.path.as_ref() == Some(&metadata.path)
        && row.hash == metadata.hash
        && row.blob_id.as_deref() == blob
        && row.deleted == deleted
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

    pub(super) async fn plan(
        &self,
        selection: &mut Selection,
        items: &[Entry],
        last: bool,
        completed: &HashSet<String>,
    ) -> Result<(Vec<Batch>, Vec<Entry>), I::Error> {
        let io = self.io;
        for e in items {
            e.revision_content().map_err(|e| I::invalid(&e))?;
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
        let mut claims = vec![];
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
                _ => {
                    let owner = if action == Inspection::NoTarget || item.state.deleted {
                        Owner::Vacant
                    } else {
                        self.path_owner(selection, &item).await?
                    };
                    claims.push(PathClaim {
                        index,
                        item,
                        existing,
                        owner,
                    });
                }
            }
        }
        let actions = manifest.plan(claims, last).map_err(I::invalid)?;
        let (mut plans, deferred) = self.place(actions).await?;
        self.select_content(&mut plans).await?;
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
    #[test]
    fn committed_content_must_match_the_blob_and_deletion_state() {
        let metadata = Metadata {
            path: "note".into(),
            hash: Some("h".into()),
        };
        let owner = Row {
            path: Some(metadata.path.clone()),
            hash: metadata.hash.clone(),
            ..Row::default()
        };
        assert!(matches_remote(&owner, &metadata, None, false));
        assert!(!matches_remote(&owner, &metadata, Some("other"), false));
        assert!(!matches_remote(&owner, &metadata, None, true));
    }
}

#[cfg(test)]
mod scenarios;
