use super::*;
use crate::execution::{coordinator::Watch, projection::Cast};
use crate::{
    execution::mutation::{self, Edit, Writer},
    local::{self, events::Events},
};
use sync_core::scan::{Absence, Change, Matches, Observed};
use sync_trace::evidence::{Local, Subject};
use sync_vault_store::{Pending, ReconcileState, Row, Update, read};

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
    pub queued_deletes: usize,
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
    /// The complete listing committed successfully. A host can now use its
    /// metadata to detect changes between full scans.
    fn remember_listing(&self) {}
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

pub(crate) async fn attempt<S: Scan>(
    io: &S,
    rules: &impl ScanRules<S::Error>,
    options: Options,
    watch: Watch,
    check: impl Fn() -> Result<(), S::Error>,
    writing: impl Fn(),
) -> Result<Summary, S::Error> {
    let trace = watch.coordinator().trace();
    let mut exclusions = selection::Exclusions::new(trace);
    let mut files = observation::list(io, rules, &mut exclusions, &check).await?;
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
    let (entries, dispatched, mut possible_rename) =
        transfers::protect_transfers(io, &watch, entries, &mut files, rules, &mut changes).await?;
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
    let observation::Observed {
        requested,
        hashes,
        mut summary,
        possible_rename: observed_rename,
    } = observation::observe(
        io,
        files,
        &entries,
        &owners,
        options.concurrency,
        &check,
        trace,
    )
    .await?;
    possible_rename |= observed_rename;
    let reserved = owners.recover_moves(&entries, &requested, &hashes, possible_rename, &watch);
    #[cfg(feature = "test-support")]
    io.phase("prepareChangesMs")?;
    let snapshot = Snapshot {
        entries: &entries,
        watch: &watch,
        owners,
        requested,
        hashes,
        reserved,
        dispatched,
        possible_rename,
        initial,
    };
    snapshot
        .prepare(
            io,
            rules,
            &check,
            &mut exclusions,
            &mut changes,
            &mut summary,
        )
        .await?;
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

struct Snapshot<'a> {
    entries: &'a [Entry],
    watch: &'a Watch,
    owners: owners::Owners,
    requested: Vec<Listed>,
    hashes: Vec<String>,
    reserved: HashMap<String, usize>,
    dispatched: owners::DispatchedMoves,
    possible_rename: bool,
    initial: bool,
}

impl Snapshot<'_> {
    async fn prepare<S: Scan>(
        self,
        io: &S,
        rules: &impl ScanRules<S::Error>,
        check: &impl Fn() -> Result<(), S::Error>,
        exclusions: &mut selection::Exclusions,
        changes: &mut Changes,
        summary: &mut Summary,
    ) -> Result<(), S::Error> {
        let Self {
            entries,
            watch,
            owners,
            requested,
            hashes,
            reserved,
            mut dispatched,
            possible_rename,
            initial,
        } = self;
        let now = io.local().now();
        // Match missing files in scan order. An exact owner always wins.
        let mut matches = Matches::new(reserved.values().copied(), possible_rename);
        for &i in &owners.missing {
            let local = entries[i].local.as_ref();
            matches.missing(
                i,
                local.and_then(|r| r.hash.as_deref()),
                owners.deleted_moves.contains(&i),
                local
                    .and_then(Row::live_path)
                    .is_some_and(|p| owners.deferred(p)),
            );
        }
        dispatched.exclude_duplicates(&owners, entries, &requested, &hashes);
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
            let (existing, current) = owners.rows(entries, path);
            let observed = Observed {
                deferred: owners.deferred(path),
                unchanged: existing.is_some_and(|r| r.live_hash(path) == Some(&hash))
                    && !owners.pending_delete(entries, path),
                different_spelling: existing
                    .is_some_and(|r| r.v3.is_some() && r.path.as_ref() != Some(path)),
                reserved: reserved.get(path).copied(),
                owned: existing.is_some() || current.is_some(),
            };
            let trace = watch.coordinator().trace();
            let decision = if trace.enabled() {
                let candidate = matches.has_candidate(&hash);
                let decision = observed.decide(|| candidate);
                trace.local(
                    Subject {
                        file: existing.or(current).map(|row| row.entry_id.as_str()),
                        ..Subject::path(path)
                    },
                    crate::local::evidence::change(observed, candidate, &decision),
                );
                decision
            } else {
                matches.observe(&hash, observed)
            };
            let renamed = match decision {
                Change::Ignore => continue,
                Change::Refresh => {
                    let row = existing.unwrap();
                    changes.push(Update {
                        entry_id: row.entry_id.clone(),
                        local: Some(local::refresh(row.clone(), file.stat)),
                        ..Default::default()
                    });
                    continue;
                }
                Change::Upsert(index) => index,
                Change::CheckDispatch { missing } => {
                    if let Some(owner) = dispatched
                        .owner(path, &hash, missing, rules, exclusions)
                        .await?
                    {
                        watch.defer_move(owner, path, &hash);
                        continue;
                    }
                    matches.claim(&hash)
                }
            }
            .map(|i| &entries[i]);
            let previous = existing.or_else(|| renamed?.local.as_ref());
            let base = renamed.and_then(|e| e.remote.as_ref()).or(current);
            let alias = match local::alias(io.local(), path, existing, base).await? {
                Some(remote) => Some(
                    local::spelling(
                        io.local(),
                        remote,
                        owners.tracked(entries, path).and_then(|e| e.dirty.as_ref()),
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

        Missing {
            entries,
            owners: &owners,
            matches: &matches,
            now,
            trace: watch.coordinator().trace(),
        }
        .apply(io, changes, summary)
        .await
    }
}

struct Missing<'a, 'm> {
    entries: &'a [Entry],
    owners: &'a owners::Owners,
    matches: &'a Matches<'m>,
    now: f64,
    trace: &'a sync_trace::Scope,
}

impl Missing<'_, '_> {
    async fn apply<S: Scan>(
        self,
        io: &S,
        changes: &mut Changes,
        summary: &mut Summary,
    ) -> Result<(), S::Error> {
        let Self {
            entries,
            owners,
            matches,
            now,
            trace,
        } = self;
        for &i in &owners.missing {
            let e = &entries[i];
            let draft = e.local.as_ref().filter(|l| l.v3.is_some());
            let moved = owners.deleted_moves.contains(&i);
            let published = server_backed(e.remote.as_ref());
            let reused = matches.reused(i);
            let possible_rename = matches.possible_rename();
            let decision =
                Absence::decide(reused, possible_rename, moved, published, draft.is_some());
            if trace.enabled() {
                trace.local(
                    Subject {
                        path: e.local.as_ref().and_then(|r| r.path.as_deref()),
                        ..Subject::file(&e.entry_id)
                    },
                    Local::Missing {
                        reused,
                        possible_rename,
                        moved,
                        published,
                        draft: draft.is_some(),
                        result: decision.cast(),
                    },
                );
            }
            match decision {
                Absence::Keep => continue,
                Absence::Delete => {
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
                    summary.queued_deletes += 1;
                }
                Absence::CancelCreate => {
                    let local = draft.unwrap();
                    // Only cancel the unsent create observed by this scan.
                    changes.push(Update {
                        entry_id: e.entry_id.clone(),
                        local: Some(local.clone()),
                        delete_entry: true,
                        ..Default::default()
                    });
                }
                Absence::ClearPending => changes.clear_pending(e),
            }
        }

        Ok(())
    }
}
