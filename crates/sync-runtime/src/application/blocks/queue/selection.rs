//! Device exclusions may advance the cursor only after their authenticated
//! paths and revisions are durable. Resource deferrals still leave a gap.
use super::*;
use crate::{
    application::pull::PullStore,
    pull::{Lookup as MarkerLookup, Marker, PathFilter, Selection, SelectionStore},
};
use std::collections::HashMap;

impl<H: Host, T: Tables<Error: Into<H::Error>>, S: SessionStore<Error = H::Error>> PathFilter
    for Queue<'_, H, T, S>
{
    type Error = H::Error;

    async fn excluded(&self, path: &str) -> Result<bool, H::Error> {
        self.check()?;
        if !rules::portable(path) || rules::normalize(path) != path {
            return Err(H::invalid("Invalid block path"));
        }
        if matches!(
            self.blocks.host.config_path(path)?,
            rules::ConfigPath::Disabled | rules::ConfigPath::Private
        ) {
            return Ok(true);
        }
        let decision = self.blocks.host.exclusion(path).await?;
        self.check()?;
        Ok(self.selection.excluded(decision))
    }
}

impl<H: Host, T: Tables<Error: Into<H::Error>>, S: PullStore<Error = H::Error>> SelectionStore
    for Queue<'_, H, T, S>
{
    async fn markers(&self) -> Result<Vec<Marker>, H::Error> {
        self.store.markers().await
    }
    fn needs_scan(&self) -> bool {
        self.store.deferred() && self.selection.needs_scan()
    }
    fn remember(&self, pending: bool) {
        self.selection.remember(pending);
    }
}

impl<H: Host, T: Tables<Error: Into<H::Error>>, S: PullStore<Error = H::Error>> MarkerLookup
    for Queue<'_, H, T, S>
{
    fn invalid(message: &str) -> H::Error {
        H::invalid(message)
    }
    async fn lookup_markers(&self, ids: &[String]) -> Result<Vec<Option<Marker>>, H::Error> {
        self.store.lookup(ids).await
    }
}

pub(super) struct Replay {
    known: Selection,
    // Exclude IDs already present in the incremental listing from recovery.
    pub missing: HashSet<String>,
    pub delayed: Option<Vec<(u64, String)>>,
    marked: HashMap<Id, Marker>,
    skipped: Vec<Marker>,
    completed: Vec<String>,
}

impl Replay {
    pub async fn load<I: SelectionStore>(io: &I, full: bool) -> Result<Self, I::Error> {
        let mut known = Selection::load(io, full && io.needs_scan()).await?;
        let missing = std::mem::take(&mut known.included).into_iter().collect();
        Ok(Self {
            known,
            missing,
            delayed: None,
            marked: HashMap::new(),
            skipped: Vec::new(),
            completed: Vec::new(),
        })
    }

    pub async fn begin<I: MarkerLookup>(
        &mut self,
        io: &I,
        entries: &[Listed],
    ) -> Result<(), I::Error> {
        let ids = entries
            .iter()
            .map(|item| item.entry_id.to_string())
            .collect();
        self.known.lookup(io, ids).await?;
        for item in entries {
            let id = item.entry_id.to_string();
            self.missing.remove(&id);
            if let Some(marker) = self.known.take_marker(&id) {
                self.marked.insert(item.entry_id, marker);
            }
            if self
                .marked
                .get(&item.entry_id)
                .is_some_and(|m| item.revision < m.revision)
            {
                return Err(I::invalid("Stale deferred file revision"));
            }
        }
        Ok(())
    }

    // An unresolved marker needs another scan even at a current cursor.
    pub fn pending(&self) -> bool {
        !self.marked.is_empty()
    }

    pub fn protect(&mut self, entry: Id, marker: Marker) {
        self.marked.insert(entry, marker);
    }

    pub fn protected(&self, entry: Id, path: &str, revision: u64) -> bool {
        self.marked
            .get(&entry)
            .is_some_and(|m| m.path == path && m.revision == revision)
    }

    pub fn marker(&self, entry: Id) -> Option<&Marker> {
        self.marked.get(&entry)
    }

    pub fn marked(&self, entry: Id) -> bool {
        self.marked.contains_key(&entry)
    }

    pub fn applied(&mut self, entry: Id) {
        if let Some(marker) = self.marked.remove(&entry) {
            self.completed.push(marker.entry_id);
        }
    }
}

impl<H: Host, T: Tables<Error: Into<H::Error>>, S: PullStore<Error = H::Error>> Queue<'_, H, T, S> {
    // A rename or deletion also touches the installed source. Its exclusion
    // must survive even if the remote destination is already included.
    pub(super) async fn skip_excluded(
        &self,
        replay: &mut Replay,
        revision: Revision,
        path: &str,
        record: Option<&store::Record>,
    ) -> Result<bool, H::Error> {
        if self.blocks.host.config_path(path)? == rules::ConfigPath::Private {
            return Ok(true);
        }
        if !self.store.deferred() {
            return Ok(false);
        }
        let install = record.filter(|row| row.has_pending_install());
        let local = record.and_then(|row| row.local_path.as_deref());
        let excluded = if self.excluded(path).await? {
            path
        } else if let Some(row) = record
            && !row.base_deleted
            && let Some(source) = row.base_path.as_deref()
            && source != path
            && self.excluded(source).await?
        {
            source
        } else if let Some(local) = local
            && local != path
            && record.and_then(|r| r.base_path.as_deref()) != Some(local)
            && self.excluded(local).await?
        {
            local
        } else if let Some(old) = install
            .filter(|r| !r.remote_deleted)
            .and_then(|r| r.remote_path.as_deref())
            && old != path
            && Some(old) != local
            && self.excluded(old).await?
        {
            old
        } else {
            // Finishing an older move can clear its installation index
            // before the new head is durable. Keep a separate retry across
            // that window, even when the cursor already covers this head.
            if install.is_some_and(|old| old.remote_revision < revision.revision) {
                let marker = Marker {
                    entry_id: revision.entry_id.to_string(),
                    path: path.into(),
                    revision: revision.revision,
                };
                self.store
                    .save_selection(std::slice::from_ref(&marker))
                    .await?;
                replay.protect(revision.entry_id, marker);
                self.selection.remember(true);
            }
            return Ok(false);
        };
        if record.is_some_and(|row| row.base_revision > revision.revision) {
            return Err(H::invalid("Stale excluded file revision"));
        }
        let prior = replay.marked.remove(&revision.entry_id);
        if !prior.is_some_and(|m| m.path == excluded && m.revision == revision.revision) {
            replay.skipped.push(Marker {
                entry_id: revision.entry_id.to_string(),
                path: excluded.into(),
                revision: revision.revision,
            });
        }
        Ok(true)
    }

    pub(super) async fn finish_page(&self, replay: &mut Replay) -> Result<(), H::Error> {
        self.check()?;
        if !replay.skipped.is_empty() {
            self.store.save_selection(&replay.skipped).await?;
            self.check()?;
            replay.skipped.clear();
        }
        if !replay.completed.is_empty() {
            self.store.remove(&replay.completed).await?;
            self.check()?;
            replay.completed.clear();
        }
        Ok(())
    }
}
