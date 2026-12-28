use super::*;
use std::collections::HashSet;

impl DeferredFiles {
    pub(super) async fn moved<I: Lookup>(
        &mut self,
        io: &I,
        id: &str,
        path: &str,
    ) -> Result<bool, I::Error> {
        if self.needs_lookup(id) {
            self.lookup(io, vec![id.into()]).await?
        }
        match self.marker(id) {
            Some(file) if file.path != path => io.excluded(&file.path).await,
            _ => Ok(false),
        }
    }
    pub(super) async fn filter<I: Planning + Store>(
        &mut self,
        io: &I,
        items: Vec<Entry>,
        completed: &mut HashSet<String>,
        progress: &mut HashSet<String>,
        check: super::Check<'_, I::Error>,
    ) -> Result<Vec<Entry>, I::Error> {
        self.lookup(
            io,
            items
                .iter()
                .filter(|e| self.needs_lookup(e.id()))
                .map(|e| e.id().into())
                .collect(),
        )
        .await?;
        let mut allowed = vec![];
        let mut skipped = vec![];
        for item in items {
            let excluded = io.excluded(&item.metadata.path).await?;
            let known = self.marker(item.id());
            let applied = if excluded || known.is_some() {
                io.remote(item.id()).await?.and_then(|r| r.revision)
            } else {
                None
            };
            let revision = known.map_or(0, |m| m.revision).max(applied.unwrap_or(0));
            if item.state.revision < revision {
                io.rollback(item.rollback(revision))?
            } else if known.is_some() && applied == Some(item.state.revision) {
                // A crash can leave the marker after a successful write and a subsequent edit.
                completed.insert(item.id().into());
                progress.insert(item.key());
            } else if excluded {
                progress.insert(item.key());
                item.revision_content().map_err(|e| I::invalid(&e))?;
                if applied != Some(item.state.revision) {
                    skipped.push(Marker {
                        entry_id: item.id().into(),
                        path: item.metadata.path,
                        revision: item.state.revision,
                    })
                }
            } else {
                allowed.push(item)
            }
        }
        if !skipped.is_empty() {
            check("pull")?;
            io.save_markers(&skipped).await?;
            self.deferred(skipped);
        }
        Ok(allowed)
    }
    pub(super) async fn finish<I: Store>(
        &mut self,
        io: &I,
        completed: &HashSet<String>,
        check: super::Check<'_, I::Error>,
    ) -> Result<(), I::Error> {
        let ids: Vec<_> = completed
            .iter()
            .filter(|id| self.marker(id).is_some())
            .cloned()
            .collect();
        if !ids.is_empty() {
            check("pull")?;
            io.remove_markers(&ids).await?;
            self.completed(completed, &ids);
        }
        Ok(())
    }
}

pub(super) async fn needs_replay<I: Planning + QueryStore>(io: &I) -> Result<bool, I::Error> {
    for r in io.remotes().await? {
        let Some(path) = r.path.as_deref().filter(|p| !p.is_empty()) else {
            continue;
        };
        if !io.allowed(path, r.deleted)? || io.dirty(&r.entry_id).await?.is_some() {
            continue;
        }
        if let Some(l) = io.local(&r.entry_id).await?
            && l.same_replica(&r)
            && let Some(local) = l.path
            && (local == path || io.same(&local, path).await?)
        {
            continue;
        }
        if !io.hidden(path).await? {
            return Ok(true);
        }
    }
    Ok(false)
}
