use super::*;
use crate::coordinator::{Resources, Watch};
use crate::{
    local::{
        self,
        events::{Events, reconcile_op},
    },
    mutation::{self, Edit, Row, Update, Writer},
    store::{Op, Query},
};
use futures_util::{StreamExt, stream::FuturesUnordered};

#[derive(Deserialize)]
pub struct Listed {
    pub handle: usize,
    pub path: String,
    #[serde(flatten)]
    pub stat: Stat,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(Serialize))]
pub struct Entry {
    pub entry_id: String,
    pub local: Option<Row>,
    pub remote: Option<Row>,
    pub dirty: Option<mutation::Pending>,
    #[serde(skip)]
    pub(super) delete_path: Option<String>,
}
impl From<crate::store::ReconcileState> for Entry {
    fn from(state: crate::store::ReconcileState) -> Self {
        Self {
            entry_id: state.entry_id,
            local: state.local,
            remote: state.remote.map(|r| Row {
                entry_id: r.entry_id,
                path: r.path,
                revision: Some(r.revision),
                deleted: r.deleted,
                blob_id: r.blob_id,
                hash: r.hash,
                updated_at: r.updated_at,
                ..Row::default()
            }),
            dirty: state.dirty.map(|p| mutation::Pending {
                entry_id: p.entry_id,
                op: p.op,
                base_revision: p.base_revision,
                blob_id: p.blob_id,
                hash: p.hash,
                encrypted_metadata: p.encrypted_metadata,
            }),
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
    fn included(&self, path: &str) -> Result<bool, E>;
    fn device(&self, path: &str) -> Result<bool, E>;
    async fn excluded_alias(&self, path: &str) -> Result<Exclusion, E>;
}
#[allow(async_fn_in_trait)]
pub trait Scan {
    type Error;
    type Local: Events<Error = Self::Error>;
    fn local(&self) -> &Self::Local;
    /// Browser hosts can return control to the UI between CPU-bound batches.
    async fn yield_if_needed(&self) -> Result<(), Self::Error> {
        Ok(())
    }

    async fn entries(&self) -> Result<Vec<Entry>, Self::Error> {
        self.local().query(Query::ReconcileStates).await
    }
    fn stale(&self) -> Self::Error;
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
    async fn hash(&self, budget: &Self::Budget, file: &Listed) -> Result<String, Self::Error>;
}

pub(super) const BATCH: usize = 500;
#[derive(Default)]
pub(super) struct Changes {
    pub updates: Vec<Update>,
    pub excluded: Vec<String>,
    pub canceled: Vec<(String, String)>,
    pub baselines: Vec<Update>,
    pub positions: HashMap<String, usize>,
    displaced_paths: Vec<String>,
}
impl Entry {
    fn paths(&self) -> impl Iterator<Item = &String> {
        self.local
            .iter()
            .chain(&self.remote)
            .filter_map(|row| row.path.as_ref())
    }
}
impl Changes {
    // Keep only paths that selection may discard before we know the write set.
    pub fn remember_paths(&mut self, e: &Entry) {
        self.displaced_paths.extend(e.paths().cloned());
    }

    pub fn clear(&mut self, e: &Entry, forget: bool) {
        self.remember_paths(e);
        if forget {
            self.positions.remove(&e.entry_id);
            self.excluded.push(e.entry_id.clone());
        }
        self.updates.push(Update {
            entry_id: e.entry_id.clone(),
            clear_dirty: true,
            delete_entry: e.remote.as_ref().and_then(|r| r.revision).unwrap_or(0) == 0,
            ..Default::default()
        });
    }
    async fn persist<S: Scan>(
        mut self,
        io: &S,
        watch: &Watch,
        before_write: impl Fn() -> Result<(), S::Error>,
        entries: &[Entry],
    ) -> Result<Vec<(String, String)>, S::Error> {
        let mut remaining = vec![];
        let mut queued = HashSet::new();
        for update in self.updates {
            if update.dirty.is_some() {
                queued.insert(update.entry_id.clone());
            }
            if let Some(&index) = self.positions.get(&update.entry_id) {
                let base = &mut self.baselines[index];
                if update.local.is_some() {
                    base.local = update.local;
                }
                if update.dirty.is_some() {
                    base.dirty = update.dirty;
                    base.require_base_blob = update.require_base_blob;
                }
                base.clear_dirty |= update.clear_dirty;
                base.delete_entry |= update.delete_entry;
            } else {
                remaining.push(update)
            }
        }
        self.canceled.retain(|(id, _)| !queued.contains(id));
        self.baselines
            .retain(|u| self.positions.contains_key(&u.entry_id));
        if !remaining.is_empty() || !self.baselines.is_empty() {
            // Prepare every batch before taking the lock or modifying the store.
            // Displaced path owners must be restored in a single transaction.
            let mut batches = vec![];
            if !self.baselines.is_empty() {
                batches.push(reconcile_op(&self.baselines));
            }
            for chunk in remaining.chunks(BATCH) {
                batches.push(reconcile_op(chunk));
            }
            let updates = self.baselines.iter().chain(&remaining);
            let ids: HashSet<_> = updates.clone().map(|u| &u.entry_id).collect();
            let mut paths = self.displaced_paths;
            for entry in entries.iter().filter(|e| ids.contains(&e.entry_id)) {
                paths.extend(entry.paths().cloned());
            }
            paths.extend(updates.filter_map(|u| u.local.as_ref()?.path.clone()));
            let resources = Resources {
                entries: ids.into_iter().cloned().collect(),
                paths,
            };
            let _guard = watch.acquire(&resources).await.ok_or_else(|| io.stale())?;
            for id in self.excluded {
                before_write()?;
                io.local().commit(Op::ClearLocal(id)).await?;
            }
            for batch in batches {
                before_write()?;
                io.local().commit(batch).await?;
            }
        }
        Ok(self.canceled)
    }
}

async fn hashes<S: Scan>(
    io: &S,
    files: &[Listed],
    limit: usize,
    check: &impl Fn() -> Result<(), S::Error>,
) -> Result<Vec<String>, S::Error> {
    let budget = &io.budget();
    let mut results = vec![String::new(); files.len()];
    let mut next = files.iter().enumerate();
    let mut active = FuturesUnordered::new();
    let mut failure = None;
    loop {
        while failure.is_none() && active.len() < limit.max(1) {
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
            Ok(hash) => results[index] = hash,
            Err(e) => {
                failure.get_or_insert(e);
            }
        }
    }
    failure.map_or(Ok(results), Err)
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
        let mut offset = 0;
        loop {
            let batch = io.files(source, offset, BATCH).await?;
            check()?;
            if batch.is_empty() {
                break;
            }
            offset += batch.len();
            for file in batch {
                files.insert(file);
            }
        }
    }
    files.exclude(io, rules, &mut exclusions).await?;
    check()?;
    let entries = io.entries().await?;
    check()?;
    let mut changes = Changes::default();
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
    let owners = owners::index(io, rules, options, &mut files, &entries, &mut changes).await?;
    check()?;
    let mut summary = Summary::default();
    let mut requested = vec![];
    for file in files.ordered() {
        summary.files_scanned += 1;
        let (existing, _) = owners.rows(&entries, &file.path);
        if !owners.pending_delete(&entries, &file.path)
            && existing
                .and_then(|r| r.cached_hash(&file.path, file.stat))
                .is_some()
        {
            continue;
        }
        requested.push(file);
    }
    let hashes = hashes(io, &requested, options.concurrency, &check).await?;
    check()?;
    let now = io.local().now();
    // Match missing files in scan order. An exact owner always wins.
    let mut candidates = HashMap::<&str, VecDeque<usize>>::new();
    for &i in &owners.missing {
        if let Some(hash) = entries[i]
            .local
            .as_ref()
            .and_then(|r| r.hash.as_deref())
            .filter(|h| !h.is_empty())
        {
            candidates.entry(hash).or_default().push_back(i);
        }
    }
    let mut reused = HashSet::new();
    for (file, hash) in requested.iter().zip(hashes) {
        let path = &file.path;
        let (existing, current) = owners.rows(&entries, path);
        if let Some(row) = existing
            && !owners.pending_delete(&entries, path)
            && row.live_hash(path) == Some(&hash)
        {
            changes.updates.push(Update {
                entry_id: row.entry_id.clone(),
                local: Some(local::refresh(row.clone(), file.stat)),
                ..Default::default()
            });
            continue;
        }
        let renamed = if existing.is_none() && current.is_none() {
            candidates
                .get_mut(hash.as_str())
                .and_then(VecDeque::pop_front)
                .map(|i| {
                    reused.insert(i);
                    &entries[i]
                })
        } else {
            None
        };
        let previous = existing.or_else(|| renamed?.local.as_ref());
        let base = renamed.and_then(|e| e.remote.as_ref()).or(current);
        let target = match local::alias(io.local(), path, existing, base).await? {
            Some(remote) => {
                local::spelling(
                    io.local(),
                    remote,
                    owners
                        .tracked(&entries, path)
                        .and_then(|e| e.dirty.as_ref()),
                )
                .await?
            }
            None => path.clone(),
        };
        let id = match previous.or(base) {
            Some(r) => r.entry_id.clone(),
            None => io.local().uuid()?,
        };
        let edit = Edit::Upsert {
            local_path: path,
            hash: &hash,
            previous,
            stat: Some(file.stat),
        };
        changes.updates.push(
            mutation::prepare(
                io.local(),
                &id,
                &target,
                base,
                edit,
                Some(requires_base(path, base)),
            )
            .await?
            .into(),
        );
        summary.files_queued_for_upsert += 1;
    }
    for i in owners.missing {
        if reused.contains(&i) {
            continue;
        }
        let e = &entries[i];
        if server_backed(e.remote.as_ref()) {
            let path = e
                .local
                .as_ref()
                .and_then(|r| r.path.as_deref())
                .ok_or_else(|| S::Local::invalid("Missing local deletion path"))?;
            let mut update = mutation::prepare(
                io.local(),
                &e.entry_id,
                path,
                e.remote.as_ref(),
                Edit::Delete,
                None,
            )
            .await?;
            update.local.updated_at = now;
            changes.updates.push(update.into());
            summary.queued_deletes.push(path.to_owned());
        } else {
            changes.clear(e, false);
        }
    }
    summary.canceled_deletes = changes
        .persist(
            io,
            &watch,
            || {
                check()?;
                writing();
                Ok(())
            },
            &entries,
        )
        .await?;
    Ok(summary)
}
