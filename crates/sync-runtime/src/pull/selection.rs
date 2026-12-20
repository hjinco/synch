use super::*;
use crate::rules::Exclusion;
use std::{
    cell::{Cell, RefCell},
    collections::{HashMap, HashSet},
    rc::Rc,
};

/// Only a complete check with no pending replays can skip the next marker scan.
pub struct SelectionCache<K> {
    checked: RefCell<Option<K>>,
    generation: Cell<u64>,
}

impl<K> Default for SelectionCache<K> {
    fn default() -> Self {
        Self {
            checked: RefCell::new(None),
            generation: Cell::new(0),
        }
    }
}

impl<K> SelectionCache<K> {
    pub fn begin(self: &Rc<Self>, key: Option<K>) -> SelectionCheck<K> {
        SelectionCheck {
            cache: self.clone(),
            key,
            generation: self.generation.get(),
        }
    }

    pub(crate) fn invalidate(&self) {
        self.checked.take();
        // An overlapping check must not reinstate a result invalidated by storage.
        self.generation.set(self.generation.get().wrapping_add(1));
    }
}

pub struct SelectionCheck<K> {
    cache: Rc<SelectionCache<K>>,
    key: Option<K>,
    generation: u64,
}

impl<K: Clone + PartialEq> SelectionCheck<K> {
    pub fn needs_scan(&self) -> bool {
        self.key.is_none() || *self.cache.checked.borrow() != self.key
    }

    pub fn excluded(&self, decision: Exclusion) -> bool {
        if matches!(decision, Exclusion::Storage(true)) {
            self.cache.invalidate();
        }
        decision.excluded()
    }

    pub fn remember(&self, pending: bool) {
        if pending || self.generation != self.cache.generation.get() {
            self.cache.invalidate();
        } else {
            self.cache.checked.replace(self.key.clone());
        }
    }
}

#[derive(Default)]
pub(crate) struct Selection {
    known: HashMap<String, Option<Marker>>,
    pub included: Vec<String>,
    all: bool,
}
impl Selection {
    pub async fn load<I: SelectionStore>(io: &I, scan: bool) -> Result<Self, I::Error> {
        let mut s = Self {
            all: scan,
            ..Self::default()
        };
        if scan {
            for file in io.markers().await? {
                if !io.excluded(&file.path).await? {
                    s.included.push(file.entry_id.clone())
                }
                s.known.insert(file.entry_id.clone(), Some(file));
            }
        }
        Ok(s)
    }
    pub(crate) fn take_marker(&mut self, id: &str) -> Option<Marker> {
        self.known.remove(id).flatten()
    }
    pub(crate) async fn lookup<I: Lookup>(
        &mut self,
        io: &I,
        ids: Vec<String>,
    ) -> Result<(), I::Error> {
        if self.all || ids.is_empty() {
            return Ok(());
        }
        let files = io.lookup_markers(&ids).await?;
        if files.len() != ids.len()
            || ids
                .iter()
                .zip(&files)
                .any(|(id, marker)| marker.as_ref().is_some_and(|m| m.entry_id != *id))
        {
            return Err(I::invalid("Missing deferred file lookup."));
        }
        self.known.extend(ids.into_iter().zip(files));
        Ok(())
    }
    pub async fn moved<I: ReadStore>(
        &mut self,
        io: &I,
        id: &str,
        path: &str,
    ) -> Result<bool, I::Error> {
        if !self.known.contains_key(id) {
            self.lookup(io, vec![id.into()]).await?
        }
        match self.known.get(id).and_then(Option::as_ref) {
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
                .filter(|e| !self.known.contains_key(e.id()))
                .map(|e| e.id().into())
                .collect(),
        )
        .await?;
        let mut allowed = vec![];
        let mut skipped = vec![];
        for item in items {
            let size_exceeded = !item.state.deleted
                && item.state.blob_size.is_some_and(|size| size.is_finite() && size >= 0.0)
                && io.exceeds_max_file_size(item.state.blob_size.unwrap() as u64)?;
            let excluded = size_exceeded || io.excluded(&item.metadata.path).await?;
            let known = self.known.get(item.id()).and_then(Option::as_ref);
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
                if size_exceeded {
                    io.skipped(&item.metadata.path, "max_file_size_exceeded")?;
                }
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
            let skipped_ids: HashSet<_> = skipped.iter().map(|m| &m.entry_id).collect();
            self.included.retain(|id| !skipped_ids.contains(id));
            for file in skipped {
                self.known.insert(file.entry_id.clone(), Some(file));
            }
        }
        Ok(allowed)
    }
    pub async fn finish<I: Store>(
        &mut self,
        io: &I,
        completed: &HashSet<String>,
        check: super::Check<'_, I::Error>,
    ) -> Result<(), I::Error> {
        let ids: Vec<_> = completed
            .iter()
            .filter(|id| self.known.get(*id).is_some_and(Option::is_some))
            .cloned()
            .collect();
        if !ids.is_empty() {
            check("pull")?;
            io.remove_markers(&ids).await?;
            self.included.retain(|id| !completed.contains(id));
            for id in ids {
                self.known.remove(&id);
            }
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

pub async fn has_newly_included_files<I: SelectionStore>(io: &I) -> Result<bool, I::Error> {
    if !io.needs_scan() {
        return Ok(false);
    }
    let found = !Selection::load(io, true).await?.included.is_empty();
    io.remember(found);
    Ok(found)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn marker_cache_is_scoped_to_store_and_version_and_invalidated_by_live_aliases() {
        let cache = Rc::new(SelectionCache::default());
        let key = Some(("vault", 1));
        let first = cache.begin(key);
        assert!(first.excluded(Exclusion::Rule(true)));
        first.remember(false);
        assert!(!cache.begin(key).needs_scan());
        assert!(cache.begin(Some(("other", 1))).needs_scan());
        assert!(cache.begin(Some(("vault", 2))).needs_scan());
        assert!(cache.begin(None).needs_scan());

        let overlapping = cache.begin(key);
        let live = cache.begin(key);
        assert!(live.excluded(Exclusion::Storage(true)));
        overlapping.remember(false);
        live.remember(false);
        assert!(cache.begin(key).needs_scan());
    }
}
