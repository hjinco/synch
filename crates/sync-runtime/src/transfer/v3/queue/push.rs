mod driver;
mod rotation;
use super::{intent::Publication, *};
use crate::execution::selection::{PathFilter, PullStore, checked_flags};
use std::collections::BTreeSet;
use sync_core::planner::paths::Write;
use sync_core::scheduler::push::{Claims, Drain, Promotion, Read, run::Run};
use sync_resources::transfer::Direction;
use sync_scheduler::push::{self, Admission, Kind};

struct Job {
    state: StateRow,
    head: Option<Listed>,
    interactive: bool,
}

impl window::Job for Job {
    fn paths(&self) -> Vec<String> {
        let Some(write) = write(&self.state) else {
            // A legacy delete may still have a later local replacement.
            return self
                .state
                .local
                .as_ref()
                .and_then(Row::live_path)
                .map(rules::path_alias_key)
                .into_iter()
                .collect();
        };
        let (first, second) = write.aliases(rules::path_alias_key);
        match second {
            Some(other) => vec![first, other],
            None => vec![first],
        }
    }
    fn entry_id(&self) -> &str {
        &self.state.entry_id
    }
    fn input(&self, vault: Id) -> Result<sync_core::planner::execution::Input<'_>, &'static str> {
        let pending = crate::execution::observation::pending(&self.state, vault)?
            .ok_or("Missing queued edit")?;
        Ok(sync_core::planner::execution::Input::Pending(pending))
    }
    fn interactive(&self) -> bool {
        self.interactive
    }
}

fn write(state: &StateRow) -> Option<Write<'_>> {
    Write::publish(
        state.base.path.as_deref(),
        state.local.as_ref().and_then(|l| l.path.as_deref()),
        state.dirty.as_ref()?.op == Operation::Upsert,
    )
}

fn independent_path(state: &StateRow) -> Option<&str> {
    write(state)?.file()
}

fn direct_candidate(state: &StateRow) -> bool {
    independent_path(state).is_some()
        && state
            .dirty
            .as_ref()
            .and_then(|p| p.v3.as_ref()?.length)
            .is_some_and(|n| n <= pricing::BATCH_BYTES && upload::fresh_direct(state, n))
}

fn batch_candidate(state: &StateRow) -> bool {
    // The first scan can precede protocol negotiation. Group unsent
    // creates as well, retaining each ID lookup and conversion check.
    fresh_metadata(state)
        || direct_candidate(state)
        || state.base.revision == 0
            && state.remote.is_none()
            && independent_path(state).is_some()
            && state
                .dirty
                .as_ref()
                .is_some_and(|p| p.queued_v2() && p.v3.is_none())
            && state
                .local
                .as_ref()
                .and_then(pricing::previous_length)
                .is_some_and(|size| size <= pricing::BATCH_BYTES)
}

// Keep the cursor, visited IDs and deferred path snapshot together for a
// single drain. Live save lookups share the snapshot but re-read visited IDs.
#[derive(Default)]
struct PendingEdits {
    cursor: u64,
    skip: BTreeSet<String>,
    deferred_paths: Option<HashSet<String>>,
}

impl PendingEdits {
    fn page(&self) -> Lookup {
        Lookup::pending(Some(PAGE as u32), self.skip.iter().cloned().collect())
    }
}

fn progress(run: &Run) -> Progress {
    let (total_entries, completed_entries) = run.counts();
    Progress {
        total_known: false,
        total_entries,
        completed_entries,
    }
}

fn fresh_metadata(state: &StateRow) -> bool {
    state.dirty.as_ref().is_some_and(|p| {
        p.queued_block()
            && p.v3
                .as_deref()
                .is_some_and(|v| dispatch::metadata_only(state, v))
    })
}

fn claim(paths: &mut Claims, state: &StateRow, allow_metadata: bool) -> bool {
    let Some(write) = write(state) else {
        return false;
    };
    if matches!(write, Write::Metadata { .. }) && !(allow_metadata && fresh_metadata(state)) {
        return false;
    }
    let (source, target) = write.aliases(rules::path_alias_key);
    paths.reserve(&state.entry_id, source, target)
}

impl<H: Host, T: Tables<Error: Into<H::Error>>, S: PullStore<Error = H::Error>> Queue<'_, H, T, S> {
    pub(in crate::transfer::v3) async fn push_with_scan(
        &self,
        priority: Vec<String>,
        should_yield: impl Fn() -> bool,
        scan: impl AsyncFn() -> Result<(), H::Error>,
    ) -> Result<PushResult, H::Error> {
        self.reconcile_dispatches(&scan).await?;
        let mut result = self
            .blocks
            .guarded(self.push_inner(priority, should_yield))
            .await?;
        result.has_more |= self.reconcile_dispatches(scan).await?;
        Ok(result)
    }

    // Do this before starting any transfers. A watcher can retire an
    // upload offline, and the original name may now be excluded or gone.
    async fn cancel_retired_uploads(&self) -> Result<(), H::Error> {
        let blocks = &self.blocks;
        let vault = blocks.vault;
        let transfers = store::upload_cancellations(blocks.tables, vault)
            .await
            .map_err(Into::into)?;
        for transfer in transfers {
            if !self.cancel_transfer(transfer, None).await? {
                continue;
            }
            store::run(
                blocks.tables,
                Op::ConfirmUploadCancellation { vault, transfer },
            )
            .await
            .map_err(Into::into)?;
        }
        Ok(())
    }

    // Wait for an in-flight PUT before cancelling it. A path claim must
    // still own the same attempt, while a retired upload has no row left.
    pub(super) async fn cancel_transfer(
        &self,
        transfer: Id,
        expected: Option<&StateRow>,
    ) -> Result<bool, H::Error> {
        let blocks = &self.blocks;
        let _guard = Coordinator::transfer(blocks.vault, transfer).await;
        if let Some(edit) = expected
            && store::by_id(blocks.tables, &edit.entry_id)
                .await
                .map_err(Into::into)?
                .is_none_or(|record| record.state() != *edit)
        {
            return Ok(false);
        }
        self.check()?;
        let request = http::Upload::cancel_transfer(transfer);
        let host = blocks.host.clone();
        let generation = blocks.generation;
        let send = request.send_held(blocks.host.http(), None, Hold::current(), move || {
            Blocks::<'_, H, T>::check_http(&host, generation)?;
            host.cancellation_session()
        });
        match blocks.control(ResourceStage::Http, send).await {
            Ok(_) => {}
            Err(e) if H::transfer_missing(&e) || H::transfer_closed(&e) => {}
            // A different editor cannot release the original reservation.
            Err(e) if H::transfer_forbidden(&e) => return Ok(false),
            Err(e) => return Err(e),
        }
        self.check()?;
        Ok(true)
    }

    // A mixed page or a name dependency needs the usual ordered handling.
    // Keep the independent prefix and stop refilling at the first dependency.
    async fn refill_page(
        &self,
        waiting: &mut VecDeque<Job>,
        paths: &mut Claims,
        pending: &mut PendingEdits,
        metadata: bool,
    ) -> Result<bool, H::Error> {
        if !metadata
            && self
                .blocks
                .preparation_window(BatchDirection::Put)
                .is_none_or(|w| w <= PAGE)
        {
            return Ok(false);
        }
        let Some(more) = self.pending(&[pending.page()], pending).await? else {
            return Ok(false);
        };
        let full = more.len() == PAGE;
        let mut more = more.into_iter();
        let eligible = if metadata {
            fresh_metadata
        } else {
            direct_candidate
        };
        while let Some(state) = more.next() {
            if !eligible(&state) || !claim(paths, &state, metadata) {
                // Every claimed name stays promotable in the waiting queue.
                // Return the unclaimed suffix to the next ordered drain.
                pending.skip.remove(&state.entry_id);
                for later in more {
                    pending.skip.remove(&later.entry_id);
                }
                return Ok(false);
            }
            waiting.push_back(Job {
                state,
                head: None,
                interactive: false,
            });
        }
        Ok(full)
    }

    // Re-read after reporting progress. A late save during acknowledgement
    // can already have queued a successor. Only unresolved entries remain
    // excluded from the next local page.
    async fn recheck_publications(
        &self,
        published: &mut Vec<(String, Option<String>)>,
        skip: &mut BTreeSet<String>,
        paths: &mut Claims,
        live_saves: bool,
    ) -> Result<bool, H::Error> {
        let ids: Vec<_> = published
            .iter()
            .map(|(id, _)| Lookup::Id(id.clone()))
            .collect();
        let rows = store::read_checked(self.blocks.tables, &ids)
            .await
            .map_err(Into::into)?;
        self.check()?;
        let mut pending = false;
        for ((id, path), mut records) in published.drain(..).zip(rows) {
            let record = records.pop();
            if !records.is_empty() || record.as_ref().is_some_and(|r| r.entry_id != id) {
                return Err(H::invalid("Mismatched published entry"));
            }
            let queued = record.is_some_and(|r| r.has_pending());
            if !queued {
                skip.remove(&id);
            }
            pending |= queued;
            if live_saves
                && let Some(schedule) = self.schedule
                && let Some(path) = path.filter(|name| rules::is_markdown(name))
            {
                if queued {
                    schedule.borrow_mut().saved(&path);
                }
                paths.published(id, path);
            }
        }
        Ok(pending)
    }

    async fn promote_saves(
        &self,
        hints: Vec<String>,
        waiting: &mut VecDeque<Job>,
        paths: &mut Claims,
        pending: &mut PendingEdits,
    ) -> Result<(), H::Error> {
        let lookups: Vec<_> = hints.into_iter().map(Lookup::LocalPath).collect();
        let fresh = self
            .read_edits(&lookups, &mut BTreeSet::new(), &mut pending.deferred_paths)
            .await?
            .unwrap_or_default();
        let mut heads = self.legacy_heads(&fresh, pending.cursor).await?;
        for state in fresh.into_iter().rev() {
            let Some(path) = independent_path(&state) else {
                continue;
            };
            let queued = waiting
                .iter()
                .map(|job| (job.state.entry_id.as_str(), independent_path(&job.state)));
            match paths.promote(
                &state.entry_id,
                path,
                state.base.path.as_deref() == Some(path) && state.editable_v3(self.blocks.version),
                pending.skip.contains(&state.entry_id),
                queued,
                rules::path_alias_key(path),
            ) {
                Promotion::Defer => continue,
                Promotion::Replace(index) => {
                    waiting.remove(index);
                }
                Promotion::Insert => {
                    pending.skip.insert(state.entry_id.clone());
                }
            }
            waiting.push_front(Job {
                head: heads.remove(&state.entry_id),
                state,
                interactive: true,
            });
        }
        Ok(())
    }

    async fn edit_excluded(
        &self,
        local: Option<&str>,
        base: Option<&str>,
    ) -> Result<bool, H::Error> {
        if let Some(path) = local
            && self.excluded(path).await?
        {
            return Ok(true);
        }
        match base {
            Some(path) if base != local => self.excluded(path).await,
            _ => Ok(false),
        }
    }

    // None means the page is exhausted. A page of deferred edits can be
    // empty after filtering while later pages still contain eligible work.
    async fn pending(
        &self,
        lookups: &[Lookup],
        pending: &mut PendingEdits,
    ) -> Result<Option<Vec<StateRow>>, H::Error> {
        self.read_edits(lookups, &mut pending.skip, &mut pending.deferred_paths)
            .await
    }

    async fn read_edits(
        &self,
        lookups: &[Lookup],
        skip: &mut BTreeSet<String>,
        deferred_paths: &mut Option<HashSet<String>>,
    ) -> Result<Option<Vec<StateRow>>, H::Error> {
        let rows = store::read_checked(self.blocks.tables, lookups)
            .await
            .map_err(Into::into)?;
        if rows.iter().all(Vec::is_empty) {
            return Ok(None);
        }
        let mut edits = Vec::new();
        for record in rows.into_iter().flatten() {
            let state = record.state();
            // An interrupted first-pull conflict holds local bytes under
            // the incoming ID. Only the pull may finish that transfer.
            if skip.insert(state.entry_id.clone())
                && !(state.base.revision == 0 && record.has_pending_install())
                && state.dirty.as_ref().is_some_and(upgrade::eligible)
            {
                edits.push(state);
            }
        }
        if edits.is_empty() {
            return Ok(Some(edits));
        }
        let ids: Vec<_> = edits.iter().map(|p| p.entry_id.clone()).collect();
        let marked = checked_flags(&ids, self.store.marked(&ids).await?)
            .map_err(|_| H::invalid("Incomplete v3 deferred lookup"))?;
        let mut ready = Vec::new();
        for (state, marked) in edits.into_iter().zip(marked) {
            // A pending edit can predate the rule change and have no
            // remote marker yet. Keep its intent and drain other files.
            let local = state.local.as_ref().and_then(|l| l.path.as_deref());
            let pending = state.dirty.as_ref().unwrap();
            // Old pending edits may predate portable path checks.
            let incompatible = pending.v3.is_none()
                && pending.op == Operation::Upsert
                && [local, state.base.path.as_deref()]
                    .into_iter()
                    .flatten()
                    .any(|path| !rules::portable(path) || rules::normalize(path) != path);
            if marked
                || incompatible
                || self.blocks.coordinator.recovery_pending(&state.entry_id)
                || !state.keys_available(self.blocks.version)
                || !state.matches_upload(self.blocks.vault)
                || self
                    .edit_excluded(local, state.base.path.as_deref())
                    .await?
            {
                continue;
            }
            if pending.op == Operation::Upsert {
                let Some(path) = local else { continue };
                // A protected v2 dispatch can describe a much older save.
                // Price the live source, never the pre-upgrade snapshot.
                let length = if let Some(info) = &pending.v3 {
                    info.length
                        .ok_or_else(|| H::invalid("Missing upload length"))?
                } else {
                    self.blocks.admit(path, Direction::Upload).await?;
                    match self.blocks.host.verification_size(path).await? {
                        Some(size) => size,
                        // The upgrade lookup can settle a deleted create without
                        // any file bytes. Recheck absence and ownership under lock.
                        None if pending.deleted_after_v2() => 0,
                        None => continue,
                    }
                };
                // Only new names can collide with another deferred ID.
                // Load the claims at most once for this drain, and never
                // block a move away from an occupied path.
                if self.store.deferred() && state.base.path.as_deref() != Some(path) {
                    if deferred_paths.is_none() {
                        *deferred_paths = Some(
                            self.store
                                .markers()
                                .await?
                                .into_iter()
                                .map(|m| m.path)
                                .collect(),
                        );
                    }
                    if deferred_paths
                        .as_ref()
                        .is_some_and(|paths| paths.contains(path))
                    {
                        continue;
                    }
                }
                // A rename may only need verification. Conversion rechecks
                // the digest before it can carry the original root forward.
                let rename = state.base.path.as_deref().is_some_and(|old| old != path)
                    && pending
                        .v3
                        .as_deref()
                        .is_none_or(|info| dispatch::metadata_only(&state, info));
                let cost = if rename {
                    self.blocks.verification_cost(path, length)
                } else {
                    self.blocks
                        .attempt_cost(path, length, upload::fresh_direct(&state, length))
                };
                if cost.is_none() {
                    continue;
                }
            }
            ready.push(state);
        }
        Ok(Some(ready))
    }
}
