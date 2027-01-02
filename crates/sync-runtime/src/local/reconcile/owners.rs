use super::*;
use crate::{
    execution::coordinator::{MoveTarget, Watch},
    local::{Paths, Spellings},
};
use std::collections::BTreeMap;
use sync_core::scan::{self, Destination, Occupant, Source};
use sync_vault_store::Row;

// Preserve listing order when stale spellings are removed and reinserted.
#[derive(Default)]
pub(super) struct Files {
    order: Vec<Option<Listed>>,
    indices: HashMap<String, usize>,
}
impl Files {
    pub fn insert(&mut self, file: Listed) {
        if let Some(&i) = self.indices.get(&file.path) {
            self.order[i] = Some(file);
            return;
        }
        self.indices.insert(file.path.clone(), self.order.len());
        self.order.push(Some(file));
    }
    // A later source can override a file across page boundaries. Evaluate
    // live rules once per path, in the order of its first appearance.
    pub async fn exclude<E>(
        &mut self,
        io: &impl Scan<Error = E>,
        rules: &impl ScanRules<E>,
        exclusions: &mut selection::Exclusions,
    ) -> Result<(), E> {
        for (i, slot) in self.order.iter_mut().enumerate() {
            if i % BATCH == 0 {
                io.yield_if_needed().await?;
            }
            if let Some(file) = slot {
                let included = !exclusions.excluded(rules, &file.path).await?;
                exclusions.trace.local(
                    sync_trace::evidence::Subject::path(&file.path),
                    sync_trace::evidence::Local::Rule { included },
                );
                if !included {
                    self.indices.remove(&file.path);
                    *slot = None;
                }
            }
        }
        Ok(())
    }
    pub(super) fn remove(&mut self, path: &str) -> bool {
        if let Some(i) = self.indices.remove(path) {
            self.order[i] = None;
            true
        } else {
            false
        }
    }
    pub fn contains(&self, path: &str) -> bool {
        self.indices.contains_key(path)
    }
    pub fn ordered(self) -> impl Iterator<Item = Listed> {
        self.order.into_iter().flatten()
    }
}

#[derive(Default)]
pub(super) struct Owners {
    local: HashMap<String, usize>,
    visible: HashMap<String, usize>,
    deletes: HashMap<String, usize>,
    targets: BTreeMap<usize, MoveTarget>,
    occupied: HashSet<String>,
    deferred: HashSet<String>,
    pub missing: Vec<usize>,
    pub deleted_moves: HashSet<usize>,
}
impl Owners {
    pub fn track_moves(&mut self, entries: &[Entry], watch: &Watch) {
        if !watch.has_moves() {
            return;
        }
        for (i, entry) in entries.iter().enumerate() {
            if let Some(local) = &entry.local
                && let (Some(path), Some(hash)) = (local.live_path(), local.hash.as_deref())
                && watch.deleted_move(&entry.entry_id, path, hash)
                && self.local.get(path) == Some(&i)
            {
                self.deleted_moves.insert(i);
                if !self.missing.contains(&i) {
                    self.missing.push(i);
                }
                self.local.remove(path);
                if let Some(base) = live(entry.remote.as_ref())
                    && self.visible.get(base) == Some(&i)
                {
                    self.visible.remove(base);
                }
                continue;
            }
            if let Some(local) = &entry.local
                && (entry.base_is_v3 || local.v3.is_some())
                && let (Some(path), Some(hash)) = (local.live_path(), local.hash.as_deref())
                && self.local.get(path) == Some(&i)
                && let Some(target) = watch.move_target(&entry.entry_id, path, hash)
            {
                if target.occupant.is_some() {
                    self.occupied.insert(target.path.clone());
                }
                self.targets.insert(i, target);
            }
        }
    }

    pub fn source<'a>(&self, entries: &'a [Entry], path: &str) -> (Source, Option<&'a Row>) {
        let (local, remote) = self.rows(entries, path);
        let source = if self.move_path(path) {
            Source::Moving
        } else if self.pending_delete(entries, path) {
            Source::Deleting
        } else if local.is_none() && remote.is_none() {
            Source::Unowned
        } else {
            Source::Owned
        };
        (source, local)
    }

    fn move_path(&self, path: &str) -> bool {
        self.occupied.contains(path)
            || !self.targets.is_empty()
                && self
                    .local
                    .get(path)
                    .is_some_and(|i| self.targets.contains_key(i))
    }

    pub fn deferred(&self, path: &str) -> bool {
        self.deferred.contains(path)
    }

    // A destination observed during dispatch can be saved again before
    // its receipt. Reserve that exact path before hash-only matches.
    pub fn recover_moves(
        &mut self,
        entries: &[Entry],
        files: &[Listed],
        hashes: &[String],
        possible_rename: bool,
        watch: &Watch,
    ) -> HashMap<String, usize> {
        let mut reserved = HashMap::new();
        if self.targets.is_empty() {
            return reserved;
        }
        let mut by_path = HashMap::new();
        let mut unclaimed = HashMap::new();
        for (file, hash) in files.iter().zip(hashes) {
            let path = file.path.as_str();
            by_path.insert(path, hash.as_str());
            if self.rows(entries, path) == (None, None) {
                unclaimed
                    .entry(hash.as_str())
                    .and_modify(|v| *v = None)
                    .or_insert(Some(path));
            }
        }
        let mut destinations = HashSet::new();
        for target in self.targets.values() {
            if !destinations.insert(&target.path) {
                by_path.remove(target.path.as_str());
            }
        }
        for (i, target) in std::mem::take(&mut self.targets) {
            let path = target.path.as_str();
            let hash = target.hash.as_str();
            // Never assign a destination before its occupant can either
            // move or be deleted. A deferred file could belong to either.
            let occupant = self.local.get(path).map(|&index| {
                let prior = &entries[index];
                Occupant {
                    index,
                    expected: target.occupant.as_ref() == Some(&prior.entry_id),
                    installed_here: prior.base_is_v3 && live(prior.local.as_ref()) == Some(path),
                    conflicting_owner: self.visible.get(path).is_some_and(|&owner| owner != index),
                }
            });
            match scan::destination(
                possible_rename,
                by_path.get(path) == Some(&hash),
                self.rows(entries, path) != (None, None),
                occupant,
            ) {
                Destination::Wait(previous) => {
                    watch.wait_for_occupant(&entries[previous].entry_id, path);
                    self.deferred.insert(target.path.clone());
                    for entry in [&entries[i], &entries[previous]] {
                        if let Some(row) = &entry.local {
                            if let Some(from) = row.live_path() {
                                self.deferred.insert(from.to_owned());
                            }
                            if let Some(hash) = &row.hash
                                && let Some(Some(name)) = unclaimed.get(hash.as_str())
                            {
                                self.deferred.insert((*name).to_owned());
                            }
                        }
                    }
                    continue;
                }
                Destination::Ignore => continue,
                Destination::Vacant => {}
                Destination::Displace(previous) => {
                    // Resolve the former occupant like any other missing
                    // file. It might itself have moved without a watcher.
                    self.local.remove(path);
                    self.visible.remove(path);
                    self.missing.push(previous);
                }
            }
            let original =
                live(entries[i].remote.as_ref()).filter(|&p| self.visible.get(p) == Some(&i));
            // Without a watcher only displace the fallback owner if the
            // published name has different content and the match is unique.
            if !scan::reserve_move(
                target.observed,
                original
                    .and_then(|p| by_path.get(p))
                    .is_some_and(|&h| h != hash),
                unclaimed.get(hash) == Some(&Some(path)),
            ) {
                continue;
            }
            // A different file may also have appeared at the upload
            // source. Give it its own draft in the same transaction.
            if let Some(from) = live(entries[i].local.as_ref()) {
                self.local.remove(from);
            }
            if let Some(original) = original {
                self.visible.remove(original);
            }
            reserved.insert(target.path, i);
        }
        reserved
    }

    pub fn pending_delete(&self, entries: &[Entry], path: &str) -> bool {
        self.tracked(entries, path)
            .and_then(|e| e.dirty.as_ref())
            .is_some_and(|p| p.op == sync_content::Operation::Delete)
    }
    pub fn tracked<'a>(&self, entries: &'a [Entry], path: &str) -> Option<&'a Entry> {
        self.local.get(path).map(|&i| &entries[i])
    }
    pub fn rows<'a>(&self, entries: &'a [Entry], path: &str) -> (Option<&'a Row>, Option<&'a Row>) {
        if let Some(&i) = self.local.get(path).or_else(|| self.deletes.get(path)) {
            (entries[i].local.as_ref(), entries[i].remote.as_ref())
        } else {
            (
                None,
                self.visible
                    .get(path)
                    .and_then(|&i| entries[i].remote.as_ref()),
            )
        }
    }
}

// A lost receipt can hide the only owner of a file moved again while
// offline. Leave a matching new name unclaimed until the receipt rescan.
struct Dispatch {
    entry: String,
    local: String,
    base: Option<String>,
}

#[derive(Default)]
pub(super) struct DispatchedMoves {
    inferred: HashMap<String, Option<Dispatch>>,
    observed: HashMap<String, (String, Dispatch)>,
}

impl DispatchedMoves {
    pub fn track(
        &mut self,
        state: &sync_vault_store::StateRow,
        local: &str,
        watch: &Watch,
        files: &Files,
    ) {
        let Some(hash) = state.dirty.as_ref().and_then(|p| p.hash.as_ref()) else {
            return;
        };
        if state.base.revision == 0 && !state.committing() {
            return;
        }
        // Use the same validity checks as receipt recovery without
        // touching the real journal, including first uploads with no base.
        let mut draft = state.clone();
        draft.dirty.as_mut().unwrap().reopen();
        // A journaled displacement cannot be edited until its adapter
        // finishes. Its matching bytes at a new name must wait too.
        if !draft.editable_v3(crate::VAULT_KEY_VERSION)
            && draft.pending_displacement_path().is_none()
        {
            return;
        }
        let dispatch = Dispatch {
            entry: state.entry_id.clone(),
            local: local.to_owned(),
            base: state.base.path.clone().filter(|p| p != local),
        };
        if let Some(target) = watch.move_target(&state.entry_id, local, hash)
            && target.observed
            && (dispatch.base.as_ref() == Some(&target.path) || files.contains(&target.path))
        {
            // A move back to the published name is hidden from this scan
            // while its receipt is outstanding. The hash pass cannot defer
            // it, so retain the watcher evidence until the receipt rescan.
            if dispatch.base.as_ref() == Some(&target.path)
                && files.contains(&target.path)
                && state
                    .remote
                    .as_ref()
                    .is_some_and(|r| !r.deleted && r.path.as_ref() == Some(&target.path))
            {
                watch.defer_move(&state.entry_id, &target.path, &target.hash);
            }
            self.observed.insert(target.path, (target.hash, dispatch));
        } else if !files.contains(local) || watch.is_replaced(&state.entry_id, local) {
            self.inferred
                .entry(hash.clone())
                .and_modify(|v| *v = None)
                .or_insert(Some(dispatch));
        }
    }

    // Several new files with the same bytes (e.g. empty notes) do not
    // identify a move. Only wait for one unambiguous, unclaimed path.
    pub fn exclude_duplicates(
        &mut self,
        owners: &Owners,
        entries: &[Entry],
        files: &[Listed],
        hashes: &[String],
    ) {
        if self.inferred.is_empty() {
            return;
        }
        let mut seen = HashSet::new();
        for (file, hash) in files.iter().zip(hashes) {
            if self.inferred.contains_key(hash)
                && owners.rows(entries, &file.path) == (None, None)
                && !seen.insert(hash)
            {
                self.inferred.remove(hash);
            }
        }
    }

    pub async fn owner<E>(
        &self,
        path: &str,
        hash: &str,
        missing_owner: bool,
        rules: &impl ScanRules<E>,
        exclusions: &mut selection::Exclusions,
    ) -> Result<Option<&str>, E> {
        let Some(dispatch) = self
            .observed
            .get(path)
            .filter(|(h, _)| h == hash)
            .map(|(_, d)| d)
            .or_else(|| self.inferred.get(hash)?.as_ref().filter(|_| !missing_owner))
        else {
            return Ok(None);
        };
        for path in std::iter::once(&dispatch.local).chain(&dispatch.base) {
            if !rules.included(path)? || exclusions.excluded(rules, path).await? {
                return Ok(None);
            }
        }
        Ok(Some(&dispatch.entry))
    }
}

enum Resolution {
    Excluded,
    Missing,
    Found(String),
}
struct Lookup<'a, S, R> {
    rules: &'a R,
    io: &'a S,
    options: Options,
    files: &'a mut Files,
    owners: Owners,
    changes: &'a mut Changes,
    aliases: Option<Spellings>,
}
impl<S: Scan, R: ScanRules<S::Error>> Lookup<'_, S, R> {
    async fn alias(&mut self, path: &str) -> Result<Option<String>, S::Error> {
        if !self.options.aliases {
            return Ok(None);
        }
        let index = if let Some(index) = &self.aliases {
            index
        } else {
            let mut map = Spellings::default();
            for f in self.files.order.iter().flatten() {
                map.insert(f.path.clone());
            }
            self.aliases.insert(map)
        };
        let io = self.io;
        Ok(index
            .find(path, async |candidate| {
                io.local().same(path, candidate).await
            })
            .await?
            .map(str::to_owned))
    }
    async fn resolve(&mut self, e: &Entry, path: &str) -> Result<Resolution, S::Error> {
        use Resolution::*;
        let io = self.io;
        if !self.options.lookup {
            return Ok(if self.files.contains(path) {
                Found(path.into())
            } else {
                Missing
            });
        }
        if !self.rules.included(path)? || self.rules.device(path)? {
            return Ok(Missing);
        }
        let file = io.lookup(path).await?;
        if file.as_ref().is_none_or(|f| f.path != path) {
            self.files.remove(path);
        }
        let Some(file) = file else {
            return Ok(if self.rules.excluded_alias(path).await?.excluded() {
                Excluded
            } else {
                Missing
            });
        };
        if self.rules.device(&file.path)? {
            return Ok(Excluded);
        }
        if e.local.is_none() && file.path == path {
            return Ok(Missing);
        }
        if !self.rules.included(&file.path)?
            || (self.options.exclusions && io.hidden(&file.path).await?)
        {
            if e.local.is_some() || e.dirty.is_some() {
                self.changes.forget_local(e)
            }
            return Ok(Excluded);
        }
        let actual = file.path.clone();
        if !self.files.contains(&actual) {
            if let Some(alias) = self.alias(&actual).await?
                && self.files.remove(&alias)
                && let Some(&owner) = self.owners.local.get(&alias)
            {
                self.owners.local.entry(actual.clone()).or_insert(owner);
            }
            self.files.insert(file);
        }
        Ok(Found(actual))
    }
}
fn live(row: Option<&Row>) -> Option<&str> {
    row.filter(|r| !r.deleted)
        .and_then(|r| r.path.as_deref())
        .filter(|s| !s.is_empty())
}
pub(super) async fn index<S: Scan>(
    io: &S,
    rules: &impl ScanRules<S::Error>,
    options: Options,
    files: &mut Files,
    entries: &[Entry],
    changes: &mut Changes,
) -> Result<Owners, S::Error> {
    let mut scan = Lookup {
        rules,
        io,
        options,
        files,
        owners: Owners::default(),
        changes,
        aliases: None,
    };
    for (i, e) in entries.iter().enumerate() {
        if i % BATCH == 0 {
            io.yield_if_needed().await?;
        }
        if let Some(path) = live(e.local.as_ref()) {
            scan.owners.local.insert(path.into(), i);
        }
        let unclaimed = e
            .local
            .as_ref()
            .is_none_or(|r| r.deleted && e.dirty.is_none());
        if let Some(path) = live(e.remote.as_ref())
            && (unclaimed || e.local.as_ref().and_then(|r| r.path.as_deref()) == Some(path))
        {
            scan.owners.visible.insert(path.into(), i);
        }
    }
    for (i, e) in entries.iter().enumerate() {
        let Some(path) = live(e.local.as_ref()).filter(|p| !scan.files.contains(p)) else {
            continue;
        };
        match scan.resolve(e, path).await? {
            Resolution::Excluded => continue,
            Resolution::Found(actual) if actual == path => continue,
            // A case-insensitive lookup can find the original spelling
            // after a case-only rename was reversed. Reconcile it below.
            Resolution::Found(actual)
                if e.base_is_v3 && live(e.remote.as_ref()) == Some(actual.as_str()) =>
            {
                scan.owners.missing.push(i);
            }
            Resolution::Found(actual) if !scan.owners.local.contains_key(&actual) => {
                scan.owners.local.insert(actual, i);
                continue;
            }
            _ => scan.owners.missing.push(i),
        }
    }
    // Rebuild after live owners have claimed their spellings. A pending
    // deletion must never take ownership of a replacement through an alias.
    scan.aliases = None;
    for (i, e) in entries.iter().enumerate() {
        if let Some(path) = e.delete_path.as_deref()
            && e.local.is_some()
            && !scan.owners.local.contains_key(path)
            && let Resolution::Found(actual) = scan.resolve(e, path).await?
            && !scan.owners.local.contains_key(&actual)
        {
            scan.owners.deletes.insert(actual, i);
        }
    }
    for (i, e) in entries.iter().enumerate() {
        if e.local.is_none()
            && e.dirty.is_none()
            && let Some(path) = live(e.remote.as_ref())
            && !scan.owners.local.contains_key(path)
            && let Resolution::Found(actual) = scan.resolve(e, path).await?
        {
            scan.owners.visible.entry(actual).or_insert(i);
        }
    }
    // A queued V3 move can be undone and edited before the next scan.
    // Prefer its now-visible base name to a hash-only rename guess. A
    // live destination or another local owner still owns its own spelling.
    scan.owners.missing.retain(|&i| {
        let e = &entries[i];
        if e.base_is_v3
            && let Some(original) = live(e.remote.as_ref())
            && live(e.local.as_ref()) != Some(original)
            && scan.files.contains(original)
            && !scan.owners.local.contains_key(original)
            && !scan.owners.deletes.contains_key(original)
            && !scan.owners.visible.contains_key(original)
        {
            scan.owners.visible.insert(original.to_owned(), i);
            return false;
        }
        true
    });
    Ok(scan.owners)
}
