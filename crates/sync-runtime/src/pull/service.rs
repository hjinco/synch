use super::run::{Applied, PageAction, PullRun, ResultSummary};
use super::{selection::Selection, *};
use futures_util::{StreamExt, future::join, stream};
use std::{
    cell::RefCell,
    collections::{HashMap, HashSet, hash_map::Entry as MapEntry},
};

// Writes address prepared content by entry ID. A snapshot may repeat a row
// across pages, but two revisions would share the same write payload.
#[derive(Default)]
pub(super) struct SnapshotRevisions(HashMap<String, u64>);

impl SnapshotRevisions {
    pub fn insert(&mut self, state: &State) -> Result<bool, &'static str> {
        match self.0.entry(state.entry_id.clone()) {
            MapEntry::Vacant(slot) => {
                slot.insert(state.revision);
                Ok(true)
            }
            MapEntry::Occupied(slot) if *slot.get() == state.revision => Ok(false),
            MapEntry::Occupied(_) => {
                Err("Entry-state snapshot contains conflicting revisions for one entry.")
            }
        }
    }

    pub fn revision(&self, id: &str) -> Option<u64> {
        self.0.get(id).copied()
    }
}

pub struct PullService<'a, I: ReadStore> {
    pub(super) check: Check<'a, I::Error>,
    pub(super) coordinator: crate::coordinator::Coordinator,
    pub(super) io: &'a I,
    pub(super) options: Options,
    /// Paths that this planning attempt writes or names as conflict copies.
    claims: RefCell<HashSet<String>>,
}
#[derive(Default)]
pub(super) struct Work {
    pub registered: HashSet<String>,
    pub completed: HashSet<String>,
    pub sealed: bool,
}
impl Work {
    pub async fn report<I: Listing>(&self, io: &I) -> Result<(), I::Error> {
        io.progress(&Progress {
            total_known: self.sealed,
            completed_entries: self.completed.len(),
            total_entries: self.registered.len(),
        })
        .await
    }
}
impl<'a, I: ReadStore> PullService<'a, I> {
    #[cfg(test)]
    pub fn new(coordinator: crate::coordinator::Coordinator, io: &'a I, options: Options) -> Self {
        Self::guarded(coordinator, io, options, &|_| Ok(()))
    }
    pub(crate) fn guarded(
        coordinator: crate::coordinator::Coordinator,
        io: &'a I,
        options: Options,
        check: Check<'a, I::Error>,
    ) -> Self {
        Self {
            check,
            coordinator,
            io,
            options,
            claims: RefCell::default(),
        }
    }
    pub(super) fn check_pull(&self) -> Result<(), I::Error> {
        (self.check)("pull")
    }
}
impl<I: Listing> PullService<'_, I> {
    pub(super) async fn recover_writes(&self) -> Result<(), I::Error> {
        self.check_pull()?;
        self.io.recover(&self.coordinator, self.check).await?;
        self.check_pull()
    }
    async fn authorize(&self) -> Result<(), I::Error> {
        self.check_pull()?;
        self.io.authorize().await?;
        self.check_pull()
    }
    pub(super) async fn list(&self, request: &Request) -> Result<Page, I::Error> {
        self.check_pull()?;
        let page = self.io.list(request).await?;
        self.check_pull()?;
        Ok(page)
    }
    async fn checkpoint(&self, cursor: u64) -> Result<(), I::Error> {
        self.check_pull()?;
        self.io.checkpoint(cursor).await
    }
    pub(super) async fn decode(&self, states: Vec<State>) -> Result<Vec<Entry>, I::Error> {
        // Drain even failed pages before returning the key to the caller. Preserve
        // manifest error order without blocking later workers on an earlier result.
        let mut results = stream::iter(states.into_iter().enumerate())
            .map(|(i, state)| async move {
                let result = self.io.decrypt(&state).await.map(|metadata| Entry {
                    state,
                    metadata,
                    context_only: false,
                });
                (i, result)
            })
            .buffer_unordered(self.options.concurrency.max(1))
            .collect::<Vec<_>>()
            .await;
        results.sort_unstable_by_key(|r| r.0);
        results.into_iter().map(|r| r.1).collect()
    }
    async fn page(
        &self,
        request: Request,
        seen: &mut SnapshotRevisions,
    ) -> Result<(Page, Vec<Entry>), I::Error> {
        let mut page = self.list(&request).await?;
        let mut states = Vec::with_capacity(page.entries.len());
        for state in page.entries.drain(..) {
            if seen.insert(&state).map_err(I::invalid)? {
                states.push(state);
            }
        }
        Ok((page, self.decode(states).await?))
    }
}
impl<I: Planning> PullService<'_, I> {
    /// Names a free conflict copy beside `path` and claims it for this attempt.
    /// Remote collisions also skip names the host hides from sync.
    pub(super) async fn conflict_path(
        &self,
        path: &str,
        collision: bool,
    ) -> Result<String, I::Error> {
        let io = self.io;
        crate::rules::available_conflict_copy(
            path,
            io.local_time()?,
            &self.claims,
            async |name: &str| Ok(collision && io.hidden(name).await? || io.exists(name).await?),
        )
        .await
    }
    pub(super) fn claim(&self, path: &str) {
        self.claims.borrow_mut().insert(path.to_owned());
    }
    pub(super) fn reset_claims(&self) {
        self.claims.borrow_mut().clear();
    }
}
impl<I: Workspace> PullService<'_, I> {
    pub async fn recover_entry_states(&self, ids: Vec<String>) -> Result<(), I::Error> {
        if ids.is_empty() {
            return Ok(());
        }
        let io = self.io;
        self.recover_writes().await?;
        self.authorize().await?;
        let mut work = Work::default();
        work.report(io).await?;
        let mut selection = Selection::load(io, false).await?;
        let items = self.recovery(ids, None, &mut work, true).await?;
        work.sealed = true;
        work.report(io).await?;
        let changed = !items.is_empty();
        let result = async {
            self.check_pull()?;
            self.window(&mut selection, items, true, &mut work).await?;
            work.report(io).await
        }
        .await;
        if changed {
            io.changed()?
        }
        result
    }
    pub async fn pull_once(&self) -> Result<ResultSummary, I::Error> {
        let io = self.io;
        if !self.options.read_only {
            self.recover_writes().await?
        }
        self.authorize().await?;
        let cursor = io.cursor().await?;
        let mut selection = Selection::load(io, io.needs_scan()).await?;
        let since_cursor = if self.options.check_exclusions && selection::needs_replay(io).await? {
            0
        } else {
            cursor
        };
        let mut work = Work::default();
        work.report(io).await?;
        let mut run = PullRun::new(
            cursor,
            self.options.window_size,
            !selection.included.is_empty(),
        );
        let mut seen = SnapshotRevisions::default();
        let mut window = vec![];
        let mut changed = false;
        let result = async {
            let mut current = self
                .page(
                    Request {
                        since_cursor,
                        target_cursor: None,
                        after: None,
                        limit: 100,
                        entry_ids: None,
                    },
                    &mut seen,
                )
                .await?;
            loop {
                let (page, items) = current;
                self.check_pull()?;
                work.registered.extend(items.iter().map(Entry::key));
                window.extend(items);
                let target = page.target_cursor;
                let more = page.has_more;
                let action = run.page(target, more, window.len()).map_err(I::invalid)?;
                // Both sides settle even on failure. A prefetched error must never hide
                // the current write error or prevent its successful checkpoint.
                let next = async {
                    if !more {
                        return Ok(None);
                    }
                    self.page(
                        Request {
                            since_cursor,
                            target_cursor: Some(target),
                            after: page.next_after,
                            limit: 100,
                            entry_ids: None,
                        },
                        &mut seen,
                    )
                    .await
                    .map(Some)
                };
                let apply = async {
                    if action == PageAction::IncludeDeferred {
                        self.include(&selection.included, &mut window, target, &mut work)
                            .await?;
                    }
                    work.sealed = !more;
                    work.report(io).await?;
                    if matches!(action, PageAction::Apply | PageAction::IncludeDeferred) {
                        self.check_pull()?;
                        changed = true;
                        let sequences = window.iter().map(|e| e.state.updated_seq).collect();
                        let (totals, deferred) = self
                            .window(
                                &mut selection,
                                std::mem::take(&mut window),
                                !more,
                                &mut work,
                            )
                            .await?;
                        window = deferred;
                        let applied = Applied {
                            window: sequences,
                            deferred: window.iter().map(|e| e.state.updated_seq).collect(),
                            totals,
                        };
                        if let Some(write) = run.applied(applied).map_err(I::invalid)? {
                            self.checkpoint(write).await?
                        }
                        work.report(io).await?;
                    }
                    Ok::<_, I::Error>(())
                };
                let (next, applied) = join(next, apply).await;
                applied?;
                let Some(page) = next? else { break };
                current = page;
            }
            Ok::<_, I::Error>(())
        }
        .await;
        if changed {
            io.changed()?
        }
        result?;
        self.check_pull()?;
        io.remember(!selection.included.is_empty());
        let durable = if run.needs_final_cursor() {
            Some(io.cursor().await?)
        } else {
            None
        };
        let summary = run.finish(durable).map_err(I::invalid)?;
        if durable.is_some_and(|c| summary.cursor > c) {
            self.checkpoint(summary.cursor).await?
        }
        Ok(summary)
    }
}
