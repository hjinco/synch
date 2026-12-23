use super::*;
use crate::coordinator::Watch;
use crate::{
    local::{self, events::Events},
    mutation::{self, Edit, Writer},
};
use futures_util::{StreamExt, stream::FuturesUnordered};
use sync_vault_store::{Pending, ReconcileState, Row, StateRow, Update, read};

#[derive(Deserialize)]
pub struct Listed {
    pub handle: usize,
    pub path: String,
    #[serde(flatten)]
    pub stat: Stat,
}
#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(Serialize))]
pub struct Entry {
    pub entry_id: String,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub base_is_v3: bool,
    pub local: Option<Row>,
    pub remote: Option<Row>,
    pub dirty: Option<Pending>,
    #[serde(skip)]
    pub(super) delete_path: Option<String>,
}
impl From<ReconcileState> for Entry {
    fn from(state: ReconcileState) -> Self {
        Self {
            entry_id: state.entry_id,
            base_is_v3: state.base_is_v3,
            local: state.local,
            remote: state.remote.map(Into::into),
            dirty: state.dirty.map(Into::into),
            delete_path: None,
        }
    }
}

#[derive(Clone, Copy)]
pub struct Options {
    pub lookup: bool,
    pub aliases: bool,
    pub exclusions: bool,
    pub concurrency: usize,
}

impl Options {
    pub fn new(lookup: bool, aliases: bool, exclusions: bool, concurrency: Option<f64>) -> Self {
        Self {
            lookup,
            aliases,
            exclusions,
            concurrency: crate::host_count(concurrency, 8, 1),
        }
    }
}
#[derive(Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct Summary {
    pub files_scanned: usize,
    #[serde(skip)]
    pub deferred_reads: bool,
    pub files_queued_for_upsert: usize,
    pub queued_deletes: Vec<String>,
    #[serde(skip)]
    pub canceled_deletes: Vec<(String, String)>,
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum FileSource {
    Vault,
    Config,
}

#[allow(async_fn_in_trait)]
pub trait ScanRules<E> {
    fn managed_config(&self, _path: &str) -> Result<bool, E> {
        Ok(false)
    }
    fn included(&self, path: &str) -> Result<bool, E>;
    fn device(&self, path: &str) -> Result<bool, E>;
    async fn excluded_alias(&self, path: &str) -> Result<Exclusion, E>;
}
#[allow(async_fn_in_trait)]
pub trait Scan {
    type Error;
    type Local: Events<Error = Self::Error>;
    fn local(&self) -> &Self::Local;
    /// Current bound on outstanding hash futures, including pending reads.
    fn hash_concurrency(&self, requested: usize) -> usize {
        requested
    }
    /// Native writers can complete synchronously. Async hosts can overlap independent seals.
    fn metadata_concurrency(&self) -> usize {
        1
    }
    /// Phase starts for the isolated benchmark host. The final marker closes the commit.
    #[cfg(feature = "test-support")]
    fn phase(&self, _name: &str) -> Result<(), Self::Error> {
        Ok(())
    }
    /// Browser hosts can return control to the UI between CPU-bound batches.
    async fn yield_if_needed(&self) -> Result<(), Self::Error> {
        Ok(())
    }

    async fn entries(&self) -> Result<Entries, Self::Error> {
        Ok(Rc::new(
            self.local()
                .query(read::ReconcileStates)
                .await?
                .into_iter()
                .map(Into::into)
                .collect(),
        ))
    }
    fn stale(&self) -> Self::Error;
    /// Number of handles in the completed listing, before paging.
    fn file_count(&self, source: FileSource) -> Result<usize, Self::Error>;
    async fn files(
        &self,
        source: FileSource,
        offset: usize,
        count: usize,
    ) -> Result<Vec<Listed>, Self::Error>;
    async fn hidden(&self, path: &str) -> Result<bool, Self::Error>;
    async fn lookup(&self, path: &str) -> Result<Option<Listed>, Self::Error>;
    type Budget;
    fn budget(&self) -> Self::Budget;
    /// A deferred file still occupies its path. It must never look deleted.
    fn can_hash(&self, _file: &Listed) -> bool {
        true
    }
    // Only an unstable read of this file may be skipped. Listing, ownership
    // and storage failures still invalidate the entire scan.
    fn defer_hash(&self, _error: &Self::Error) -> bool {
        false
    }
    // A failed read can hide a same-size edit at the cached timestamp.
    fn recheck_snapshot(&self, _path: &str) -> bool {
        false
    }
    async fn hash(&self, budget: &Self::Budget, file: &Listed) -> Result<String, Self::Error>;
}

async fn hashes<S: Scan>(
    io: &S,
    files: &[Listed],
    limit: usize,
    check: &impl Fn() -> Result<(), S::Error>,
) -> Result<Vec<Option<String>>, S::Error> {
    let budget = &io.budget();
    let mut results = vec![None; files.len()];
    let mut next = files.iter().enumerate();
    let mut active = FuturesUnordered::new();
    let mut failure = None;
    loop {
        // Keep the host cap for the whole scan. A policy decrease only
        // delays refills, so outstanding reads keep their snapshot.
        let width = io.hash_concurrency(limit).clamp(1, limit.max(1));
        while failure.is_none() && active.len() < width {
            let Some((index, file)) = next.next() else {
                break;
            };
            active.push(async move {
                let result = match check() {
                    Ok(()) => io.hash(budget, file).await,
                    Err(error) => Err(error),
                };
                (index, result)
            });
        }
        let Some((index, result)) = active.next().await else {
            break;
        };
        // A failed read must not release the snapshot while sibling reads still run.
        match result {
            Ok(hash) => results[index] = Some(hash),
            Err(e) if io.defer_hash(&e) => (),
            Err(e) => {
                failure.get_or_insert(e);
            }
        }
    }
    failure.map_or(Ok(results), Err)
}

impl Entry {
    fn has_v3(&self) -> bool {
        self.base_is_v3
            || self.remote.as_ref().is_some_and(|r| r.v3.is_some())
            || self.local.as_ref().is_some_and(|r| r.v3.is_some())
            || self.dirty.as_ref().is_some_and(|r| r.v3.is_some())
    }

    // A legacy deletion may decrypt a rename and a canceled setting may
    // read a restore candidate. Both host calls invalidate our read-ahead.
    fn may_await_transfer(&self, protect_legacy: bool) -> bool {
        match &self.dirty {
            Some(p) => protect_legacy && p.v3.is_none() && p.op == crate::Operation::Delete,
            None => {
                self.local.as_ref().is_some_and(|l| l.deleted)
                    && self
                        .remote
                        .as_ref()
                        .is_some_and(|r| !r.deleted && r.path.is_some())
            }
        }
    }

    fn needs_transfer_state(&self, protect_legacy: bool, watch: &Watch) -> bool {
        self.dirty.is_some()
            && if protect_legacy {
                !watch.recovery_pending(&self.entry_id)
            } else {
                self.has_v3()
            }
    }
}

// Keep the store's vector in place. StateRow contains up to four complete
// revisions, and moving an entire batch again is costly on Wasm.
#[derive(Default)]
struct TransferChecks {
    indices: Vec<usize>,
    states: Vec<Option<StateRow>>,
    next: usize,
}

impl TransferChecks {
    async fn state<S: Scan>(
        &mut self,
        io: &S,
        watch: &Watch,
        entries: &[Entry],
        index: usize,
        protect_legacy: bool,
    ) -> Result<Option<&StateRow>, S::Error> {
        // A protocol or recovery change can change the next required index.
        // Limit both the search distance for sparse edits and full rows in memory.
        if self.indices.get(self.next) != Some(&index) {
            *self = Self::default();
            let mut ids = Vec::new();
            for (offset, e) in entries[index..].iter().take(BATCH).enumerate() {
                if e.needs_transfer_state(protect_legacy, watch) {
                    self.indices.push(index + offset);
                    ids.push(e.entry_id.as_str());
                }
                // Stopping at the first possible await avoids re-reading a
                // window of up to 128 rows for every consecutive deletion.
                if ids.len() == 128 || e.may_await_transfer(protect_legacy) {
                    break;
                }
            }
            self.states = io.local().query(read::States(&ids)).await?;
        }
        let state = self
            .states
            .get(self.next)
            .ok_or_else(|| S::Local::invalid("Missing transfer state result"))?;
        self.next += 1;
        Ok(state.as_ref())
    }
}

// Keep transfer journals out of legacy missing-file, exclusion and rename
// handling. A completed installation can be scanned like any other file.
// Read the complete snapshot only for protected pending rows: the compact native
// listing intentionally omits the internal never-dispatched marker.
async fn protect_transfers<S: Scan>(
    io: &S,
    watch: &Watch,
    mut entries: Entries,
    files: &mut owners::Files,
    rules: &impl ScanRules<S::Error>,
    changes: &mut Changes,
) -> Result<(Entries, owners::DispatchedMoves, bool), S::Error> {
    let mut missing = owners::DispatchedMoves::default();
    let mut held = HashSet::new();
    let mut possible_rename = false;
    let mut vault = None;
    let mut kept = 0;
    let mut checks = TransferChecks::default();
    for i in 0..entries.len() {
        let protect_legacy = io.local().protect_legacy();
        let pending = if entries[i].needs_transfer_state(protect_legacy, watch) {
            checks.state(io, watch, &entries, i, protect_legacy).await?
        } else {
            None
        };
        let e = &entries[i];
        if protect_legacy
            && (watch.recovery_pending(&e.entry_id)
                || e.dirty.as_ref().is_some_and(|p| p.v3.is_none())
                    && !pending
                        .and_then(|s| s.dirty.as_ref())
                        .is_some_and(|p| p.queued_v2() && p.v3.is_none()))
        {
            // A save or disappearance cannot tell us if a previous commit
            // succeeded. The upgrade path checks the live bytes under lock.
            if let Some(p) = e
                .dirty
                .as_ref()
                .filter(|p| p.v3.is_none() && p.op == crate::Operation::Delete)
            {
                // A v2 delete may have been sealed after an unsent rename.
                // Do not reuse prefetched states across a separate host await.
                checks = TransferChecks::default();
                files.remove(&local::Paths::decrypt(io.local(), p).await?);
            }
            for path in e
                .local
                .iter()
                .chain(&e.remote)
                .filter_map(|r| r.path.as_deref())
            {
                files.remove(path);
            }
            continue;
        }
        if e.has_v3() {
            // An installed tombstone owns no local path. A new file at
            // the same spelling will receive its own identity.
            if e.base_is_v3
                && e.local.is_none()
                && e.dirty.is_none()
                && e.remote.as_ref().is_some_and(|r| r.deleted)
            {
                continue;
            }
            let installed = e.base_is_v3
                && e.dirty.is_none()
                && e.local
                    .as_ref()
                    .zip(e.remote.as_ref())
                    .is_some_and(|(l, r)| {
                        !l.deleted
                            && !r.deleted
                            && l.v3
                                .as_ref()
                                .is_some_and(|v| v.uses_key(crate::VAULT_KEY_VERSION))
                            && l.v3 == r.v3
                            && l.path == r.path
                            && l.hash == r.hash
                    });
            if !installed {
                if e.local.is_some() && e.remote.is_none() && e.dirty.is_none() {
                    return Err(S::Local::invalid("Unresolved local v3 file"));
                }
                // A canceled settings deletion leaves a local tombstone.
                // Rebuild its restore candidate across process restarts.
                let setting = if let Some(path) = e
                    .remote
                    .as_ref()
                    .filter(|r| !r.deleted)
                    .and_then(|r| r.path.as_deref())
                    && e.local.as_ref().is_some_and(|l| l.deleted)
                    && rules.managed_config(path)?
                {
                    Some(path)
                } else {
                    None
                };
                let restored;
                let pending = if setting.is_some() && e.dirty.is_none() {
                    checks = TransferChecks::default();
                    restored = io.local().query(read::state(e.entry_id.clone())).await?;
                    restored.as_ref()
                } else {
                    pending
                };
                // A pending deletion owns only the server name after a
                // different published file is moved here. Keep its listing
                // available even when the host has no lookup by path.
                let deletion;
                let pending = if let Some(state) = pending
                    && let Some(path) = state.base.path.as_deref()
                    && files.contains(path)
                    && state.deleting_v3_path(path, crate::VAULT_KEY_VERSION)
                {
                    let current = io.local().local_at(path).await?;
                    let replaced = current.is_some_and(|row| {
                        row.entry_id != state.entry_id && row.live_path() == Some(path)
                    });
                    deletion = state.clone();
                    checks = TransferChecks::default();
                    if replaced {
                        continue;
                    }
                    Some(&deletion)
                } else {
                    pending
                };
                if let Some(path) = setting
                    && let Some(state) = pending
                    && state.editable_v3(crate::VAULT_KEY_VERSION)
                {
                    if state.dirty.is_some() && !rules.included(path)? {
                        changes.cancel_config_delete(state);
                        continue;
                    }
                    if state.dirty.is_none() && !files.contains(path) {
                        changes.cancel_delete(e);
                        continue;
                    }
                }
                if pending.is_some_and(|s| s.editable_v3(crate::VAULT_KEY_VERSION)) {
                    // An unsent draft is already represented by its local side.
                    // Exclusion rules must never clear its pending mutation.
                    if e.local.as_ref().is_some_and(|r| r.deleted) {
                        // Keep an unsent deletion unless the file reappeared.
                        if !e
                            .remote
                            .as_ref()
                            .and_then(|r| r.path.as_deref())
                            .is_some_and(|p| files.contains(p))
                        {
                            continue;
                        }
                        Rc::make_mut(&mut entries)[i].local = None;
                    }
                    Rc::make_mut(&mut entries)[i].dirty = None;
                } else {
                    // An unconfirmed rename can have a replacement at
                    // either the local name or the last published name.
                    let local = e.local.as_ref().and_then(Row::live_path);
                    let remote = e.remote.as_ref().and_then(Row::live_path);
                    for path in local.into_iter().chain(remote.filter(|_| remote != local)) {
                        if files.contains(path)
                            && let Some(source) = watch.wait_for_occupant(&e.entry_id, path)
                        {
                            held.insert(source);
                        }
                    }
                    if let Some(local) = &e.local
                        && let (Some(path), Some(hash)) = (local.live_path(), local.hash.as_deref())
                        && files.contains(path)
                        && watch.deleted_move(&e.entry_id, path, hash)
                    {
                        // A dropped watcher may have moved another file
                        // here. Reconcile both names after the receipt.
                        possible_rename = true;
                    }
                    let displacing = pending.and_then(StateRow::pending_displacement_path);
                    if let Some(path) = &displacing {
                        // A hidden destination may be someone else's move.
                        // Wait for the journal to release it before treating
                        // missing files elsewhere as deletions.
                        possible_rename |= files.remove(path);
                    } else if let Some(state) = pending
                        && state
                            .remote
                            .as_ref()
                            .is_some_and(|r| r.revision > state.base.revision)
                        && let Some(path) = state.conflict_path()
                    {
                        files.remove(&path);
                    }
                    if let Some(state) = pending
                        && let Some(edit) = &state.dirty
                        && (!edit.queued_block() || displacing.is_some())
                        && let Some(path) = state.local.as_ref().and_then(Row::live_path)
                        && (!files.contains(path) || watch.has_moves())
                        // Sending precedes any commit request. Even a day
                        // later it can still be cancelled and reopened.
                        && (displacing.is_some() || state.sending() || mutation::receipt_valid(edit.created_at, io.local().now()))
                    {
                        let resolve = vault.is_none() && edit.upload_attempt().is_some();
                        if resolve {
                            vault = Some(io.local().upload_vault().await?);
                        }
                        if edit.upload_attempt().is_none()
                            || vault.flatten().is_some_and(|id| state.matches_upload(id))
                        {
                            missing.track(state, path, watch, files);
                        }
                        if resolve {
                            // Do not reuse read-ahead across a host lookup.
                            checks = TransferChecks::default();
                        }
                    }
                    for path in e
                        .local
                        .iter()
                        .chain(e.remote.iter().filter(|r| !r.deleted))
                        .filter_map(|r| r.path.as_deref())
                    {
                        possible_rename |= files.remove(path) && displacing.is_some();
                    }
                    continue;
                }
            }
        }
        keep(&mut entries, i, &mut kept);
    }
    trim(&mut entries, kept);
    if !held.is_empty() {
        // An earlier name of a held move can already belong to another
        // live file. Keep that file visible even on hosts without lookup.
        let mut hidden = HashSet::new();
        Rc::make_mut(&mut entries).retain(|e| {
            if !held.contains(&e.entry_id) {
                return true;
            }
            hidden.extend(
                e.local
                    .iter()
                    .chain(&e.remote)
                    .filter_map(|r| r.live_path().map(str::to_owned)),
            );
            false
        });
        for entry in entries.iter() {
            if let Some(path) = entry.local.as_ref().and_then(Row::live_path) {
                hidden.remove(path);
            }
        }
        for path in hidden {
            files.remove(&path);
        }
    }
    Ok((entries, missing, possible_rename))
}

pub(crate) async fn attempt<S: Scan>(
    io: &S,
    rules: &impl ScanRules<S::Error>,
    options: Options,
    watch: Watch,
    check: impl Fn() -> Result<(), S::Error>,
    writing: impl Fn(),
) -> Result<Summary, S::Error> {
    let mut exclusions = selection::Exclusions::default();
    let mut files = owners::Files::default();
    // Configuration files override ordinary listings at the same exact path.
    for source in [FileSource::Vault, FileSource::Config] {
        let total = io.file_count(source)?;
        let mut offset = 0;
        while offset < total {
            let count = BATCH.min(total - offset);
            let batch = io.files(source, offset, count).await?;
            check()?;
            if batch.len() != count {
                return Err(io.stale());
            }
            offset += batch.len();
            for file in batch {
                // A config source may have listed files before a category
                // was disabled. The live policy owns the final decision.
                if source == FileSource::Vault || rules.included(&file.path)? {
                    files.insert(file);
                }
            }
        }
    }
    files.exclude(io, rules, &mut exclusions).await?;
    check()?;
    #[cfg(feature = "test-support")]
    io.phase("loadEntriesMs")?;
    let entries = io.entries().await?;
    check()?;
    // A blank replica cannot own a previous upload. Do not require
    // a remote vault ID before its first connection is established.
    if !entries.is_empty() {
        local::events::journal::load(io.local(), watch.coordinator()).await?;
        check()?;
    }
    watch.retain_moves(
        entries
            .iter()
            .filter(|e| {
                e.dirty
                    .as_ref()
                    .is_some_and(|p| p.base_revision == 0 && p.v3.is_some())
            })
            .map(|e| e.entry_id.as_str()),
    );
    #[cfg(feature = "test-support")]
    io.phase("selectionMs")?;
    let mut changes = Changes::default();
    let initial = entries.is_empty();
    let protected = io.local().protect_legacy();
    let (entries, mut dispatched, mut possible_rename) =
        protect_transfers(io, &watch, entries, &mut files, rules, &mut changes).await?;
    check()?;
    let entries = selection::select(
        io,
        rules,
        options,
        &files,
        entries,
        &mut changes,
        &mut exclusions,
    )
    .await?;
    let mut owners = owners::index(io, rules, options, &mut files, &entries, &mut changes).await?;
    check()?;
    owners.track_moves(&entries, &watch);
    let mut summary = Summary::default();
    let mut requested = vec![];
    for file in files.ordered() {
        if summary.files_scanned != 0 && summary.files_scanned % BATCH == 0 {
            io.yield_if_needed().await?;
            check()?;
        }
        summary.files_scanned += 1;
        let (existing, current) = owners.rows(&entries, &file.path);
        if !owners.move_path(&file.path)
            && !owners.pending_delete(&entries, &file.path)
            && existing
                .and_then(|r| r.cached_hash(&file.path, file.stat))
                .is_some()
            && !io.recheck_snapshot(&file.path)
        {
            continue;
        }
        if !io.can_hash(&file) {
            // A new, unreadable path could be a rename of a missing owner.
            if existing.is_none() && current.is_none() || owners.move_path(&file.path) {
                possible_rename = true;
            }
            continue;
        }
        requested.push(file);
    }
    #[cfg(feature = "test-support")]
    io.phase("hashingMs")?;
    let hashes = hashes(io, &requested, options.concurrency, &check).await?;
    check()?;
    // Keep unstable names in the listing, but out of every hash-based
    // match. Like an unreadable new file, one may hide an offline rename.
    let mut results = hashes.iter();
    requested.retain(|file| {
        if results.next().unwrap().is_some() {
            return true;
        }
        summary.deferred_reads = true;
        possible_rename |=
            owners.rows(&entries, &file.path) == (None, None) || owners.move_path(&file.path);
        false
    });
    let hashes: Vec<_> = hashes.into_iter().flatten().collect();
    let reserved = owners.recover_moves(&entries, &requested, &hashes, possible_rename, &watch);
    #[cfg(feature = "test-support")]
    io.phase("prepareChangesMs")?;
    let now = io.local().now();
    // Match missing files in scan order. An exact owner always wins.
    let mut candidates = HashMap::<&str, VecDeque<usize>>::new();
    let mut reused: HashSet<_> = reserved.values().copied().collect();
    for &i in &owners.missing {
        if owners.deleted_moves.contains(&i)
            || reused.contains(&i)
            || entries[i]
                .local
                .as_ref()
                .and_then(Row::live_path)
                .is_some_and(|p| owners.deferred(p))
        {
            continue;
        }
        if let Some(hash) = entries[i]
            .local
            .as_ref()
            .and_then(|r| r.hash.as_deref())
            .filter(|h| !h.is_empty())
        {
            candidates.entry(hash).or_default().push_back(i);
        }
    }
    dispatched.exclude_duplicates(&owners, &entries, &requested, &hashes);
    // Existing owners, rename candidates and deletions stay strictly sequential.
    let width = if initial {
        io.metadata_concurrency().clamp(1, 32)
    } else {
        1
    };
    let mut pending = Vec::with_capacity(if width > 1 { width } else { 0 });
    for (index, (file, hash)) in requested.iter().zip(hashes).enumerate() {
        if index != 0 && index % 128 == 0 {
            io.yield_if_needed().await?;
            check()?;
        }
        let path = &file.path;
        if owners.deferred(path) {
            continue;
        }
        let (existing, current) = owners.rows(&entries, path);
        if let Some(row) = existing
            && !owners.pending_delete(&entries, path)
            && row.live_hash(path) == Some(&hash)
        {
            changes.push(Update {
                entry_id: row.entry_id.clone(),
                local: Some(local::refresh(row.clone(), file.stat)),
                ..Default::default()
            });
            continue;
        }
        if existing.is_some_and(|r| r.v3.is_some() && r.path.as_ref() != Some(path)) {
            continue;
        }
        let renamed = if let Some(&i) = reserved.get(path) {
            Some(&entries[i])
        } else if existing.is_none() && current.is_none() {
            // An explicit watcher beats a missing copy with identical
            // contents. An inferred dispatch must still yield to that copy.
            let matching = candidates.get_mut(hash.as_str());
            let missing = matching.as_ref().is_some_and(|ids| !ids.is_empty());
            if let Some(owner) = dispatched
                .owner(path, &hash, missing, rules, &mut exclusions)
                .await?
            {
                watch.defer_move(owner, path, &hash);
                continue;
            }
            matching.and_then(VecDeque::pop_front).map(|i| {
                reused.insert(i);
                &entries[i]
            })
        } else {
            None
        };
        let previous = existing.or_else(|| renamed?.local.as_ref());
        let base = renamed.and_then(|e| e.remote.as_ref()).or(current);
        let alias = match local::alias(io.local(), path, existing, base).await? {
            Some(remote) => Some(
                local::spelling(
                    io.local(),
                    remote,
                    owners
                        .tracked(&entries, path)
                        .and_then(|e| e.dirty.as_ref()),
                )
                .await?,
            ),
            None => None,
        };
        let id = match previous.or(base) {
            Some(r) => r.entry_id.clone(),
            None => io.local().uuid()?,
        };
        let prepare = async move {
            mutation::EditIntent {
                entry_id: &id,
                remote_path: alias.as_ref().unwrap_or(path),
                base,
                edit: Edit::Upsert {
                    local_path: path,
                    hash: &hash,
                    previous: previous.or_else(|| base.filter(|b| b.v3.is_some())),
                    stat: Some(file.stat),
                },
            }
            .prepare(io.local(), Some(requires_base(path, base)))
            .await
        };
        // Complete the first seal alone to populate the shared derived-key cache.
        if width == 1 || index == 0 {
            changes.push(prepare.await?.into());
        } else {
            pending.push(prepare);
            if pending.len() == width || index + 1 == requested.len() {
                // Drain the whole group even on failure and preserve scan order.
                for result in futures_util::future::join_all(pending.drain(..)).await {
                    changes.push(result?.into());
                }
            }
        }
        summary.files_queued_for_upsert += 1;
    }
    drop(pending);
    for i in owners.missing {
        // A rename may also change the length. Until unowned paths can
        // be inspected, absence alone is insufficient evidence of deletion.
        if (possible_rename && !owners.deleted_moves.contains(&i)) || reused.contains(&i) {
            continue;
        }
        let e = &entries[i];
        if server_backed(e.remote.as_ref()) {
            let path = e
                .local
                .as_ref()
                .and_then(|r| r.path.as_deref())
                .ok_or_else(|| S::Local::invalid("Missing local deletion path"))?;
            let mut update = mutation::EditIntent {
                entry_id: &e.entry_id,
                remote_path: path,
                base: e.remote.as_ref(),
                edit: Edit::Delete,
            }
            .prepare(io.local(), None)
            .await?;
            update.local.updated_at = now;
            changes.push(update.into());
            summary.queued_deletes.push(path.to_owned());
        } else if let Some(local) = e.local.as_ref().filter(|l| l.v3.is_some()) {
            // Only cancel the unsent create observed by this scan.
            changes.push(Update {
                entry_id: e.entry_id.clone(),
                local: Some(local.clone()),
                delete_entry: true,
                ..Default::default()
            });
        } else {
            changes.clear_pending(e);
        }
    }
    drop(requested);
    if summary.files_scanned >= BATCH {
        io.yield_if_needed().await?;
        check()?;
    }
    let plan = changes.plan(&entries);
    if summary.files_scanned >= BATCH {
        io.yield_if_needed().await?;
        check()?;
    }
    #[cfg(feature = "test-support")]
    io.phase("commitMs")?;
    summary.canceled_deletes = plan
        .commit(io, &watch, || {
            check()?;
            if !protected && io.local().protect_legacy() {
                return Err(io.stale());
            }
            writing();
            Ok(())
        })
        .await?;
    #[cfg(feature = "test-support")]
    io.phase("done")?;
    Ok(summary)
}
