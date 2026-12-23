mod rotation;
use super::{intent::Publication, *};
use crate::{application::pull::PullStore, pull::PathFilter};
use std::collections::HashMap;

struct Job {
    state: StateRow,
    head: Option<Listed>,
    interactive: bool,
}

#[derive(Default)]
struct WindowPaths {
    claimed: Paths,
    // Keep alias and ancestor claims intact. Only the same owner can
    // reuse its exact path after a successful publication.
    published: HashMap<String, String>,
}

fn independent_path(state: &StateRow) -> Option<&str> {
    let path = state.local.as_ref()?.path.as_deref()?;
    (state.dirty.as_ref()?.op == Operation::Upsert
        && state.base.path.as_deref().is_none_or(|base| base == path))
    .then_some(path)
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

fn pending_page(skip: &HashSet<String>) -> Lookup {
    Lookup::pending(Some(PAGE as u32), skip.iter().cloned().collect())
}

fn fresh_metadata(state: &StateRow) -> bool {
    state.dirty.as_ref().is_some_and(|p| {
        p.queued_block()
            && p.v3
                .as_deref()
                .is_some_and(|v| dispatch::metadata_only(state, v))
    })
}

impl WindowPaths {
    fn claim(&mut self, state: &StateRow, allow_metadata: bool) -> bool {
        if let Some(name) = independent_path(state) {
            return self.claimed.add(name);
        }
        if !allow_metadata || !fresh_metadata(state) {
            return false;
        }
        let Some(source) = state.base.path.as_deref() else {
            return false;
        };
        if !self.claimed.add(source) {
            return false;
        }
        if let Some(to) = state.local.as_ref().and_then(|l| l.path.as_deref())
            && !self.claimed.add(to)
        {
            self.claimed.0.remove(&rules::path_alias_key(source));
            return false;
        }
        true
    }
}

impl<H: Host, T: Tables<Error: Into<H::Error>>, S: PullStore<Error = H::Error>> Queue<'_, H, T, S> {
    pub(in crate::application::blocks) async fn push_with_scan(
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

    async fn push_inner(
        &self,
        priority: Vec<String>,
        should_yield: impl Fn() -> bool,
    ) -> Result<PushResult, H::Error> {
        self.check()?;
        self.cancel_retired_uploads().await?;
        let cursor = self.store.cursor().await?;
        let mut checkpoint = PushCheckpoint::new(cursor);
        let mut result = PushResult::default();
        let mut progress = Progress {
            total_known: false,
            total_entries: 0,
            completed_entries: 0,
        };
        (self.report)(progress)?;
        let mut skip = HashSet::new();
        let mut claims = None;
        let mut waiting = rotation::Waiting::new();
        let mut priority = priority.into_iter();
        // Take a bounded snapshot. New saves belong to the next turn so a
        // steady stream of edits cannot starve a paused pull.
        let paused = self.schedule.is_some_and(|s| s.borrow().pull_paused());
        let mut saves = self
            .schedule
            .map(|s| s.borrow_mut().take_saves())
            .unwrap_or_default();
        'drain: loop {
            self.check()?;
            if should_yield() {
                result.has_more = true;
                break;
            }
            let mut lookups: Vec<_> = priority.by_ref().take(PAGE).map(Lookup::Id).collect();
            if lookups.is_empty() {
                lookups.extend(saves.drain(..).map(Lookup::LocalPath));
            }
            let regular = lookups.is_empty();
            if regular {
                if paused {
                    result.has_more = true;
                    break;
                }
                lookups.push(pending_page(&skip));
            }
            let Some(mut edits) = self.pending(&lookups, &mut skip, &mut claims).await? else {
                if regular {
                    break;
                }
                continue;
            };
            if paused {
                // Encrypted paths on later pages can still own a new name.
                // Only update the installed owner at its existing path.
                edits.retain(|state| {
                    state
                        .dirty
                        .as_ref()
                        .is_some_and(|p| p.op == Operation::Upsert && p.queued_block())
                        && state
                            .remote
                            .as_ref()
                            .is_some_and(|r| state.base.matches_live_source(r))
                        && state
                            .local
                            .as_ref()
                            .is_some_and(|l| l.path.is_some() && l.path == state.base.path)
                });
            }
            let metadata = self.blocks.metadata_commits().is_some();
            if regular && metadata {
                for page in 1..self.listing_window() / PAGE {
                    if edits.len() != page * PAGE
                        || !edits[(page - 1) * PAGE..].iter().all(batch_candidate)
                        || should_yield()
                        || self.schedule.is_some_and(|s| s.borrow().has_saves())
                    {
                        break;
                    }
                    self.check()?;
                    let lookup = pending_page(&skip);
                    let Some(more) = self.pending(&[lookup], &mut skip, &mut claims).await? else {
                        break;
                    };
                    edits.extend(more);
                }
            }
            if should_yield() {
                result.has_more = true;
                break;
            }
            let mut heads = self.legacy_heads(&edits, cursor).await?;
            let limit = if metadata {
                self.group_limit().max(edits.len())
            } else {
                self.group_limit()
            };
            let parallel = limit > 1;
            let mut remaining = VecDeque::from(edits);
            let stop = std::cell::Cell::new(false);
            let mut urgent = 0;
            while !remaining.is_empty() {
                let mut paths = WindowPaths::default();
                let mut jobs = VecDeque::new();
                while jobs.len() < limit
                    && let Some(state) = remaining.front()
                {
                    let independent = paths.claim(state, metadata);
                    if !independent && !jobs.is_empty() {
                        break;
                    }
                    let head = heads.remove(&state.entry_id);
                    jobs.push_back(Job {
                        state: remaining.pop_front().unwrap(),
                        head,
                        interactive: !regular,
                    });
                    if !independent {
                        break;
                    }
                }
                // Keep the network busy across local pages, without loading
                // the whole vault before the first upload. Bound the number
                // of path claims and re-enter the ordinary drain regularly.
                let full_window = regular
                    && metadata
                    && jobs.len() == self.listing_window()
                    && remaining.is_empty();
                let wide = self.blocks.wide_batches();
                let refill_metadata =
                    full_window && wide && jobs.iter().all(|job| fresh_metadata(&job.state));
                if let Some(batches) = &self.blocks.batches {
                    batches.set_bulk_metadata(refill_metadata);
                }
                let mut refill = if refill_metadata {
                    // Metadata releases its payload slot while waiting for a
                    // receipt. Bound the live journals independently of bytes.
                    (LARGE_LIST - jobs.len()) / PAGE
                } else if full_window && jobs.iter().all(|job| direct_candidate(&job.state)) {
                    // Amortize the final upload and commit drain across more
                    // independent pages on desktop. Only path claims grow.
                    let windows = if wide { 24 } else { MAX_REFILLS + 1 };
                    (windows - 1) * jobs.len() / PAGE
                } else {
                    0
                };
                let stopped = &stop;
                let yield_now = &should_yield;
                let start = |job: Job| async move {
                    let p = job.state.dirty.as_ref().unwrap();
                    // A peer may have already reported a quota or stale-base stop.
                    let completed = if stopped.get() || parallel && yield_now() {
                        stopped.set(true);
                        None
                    } else {
                        Some(self.publish(&job.state, p, job.head, job.interactive).await)
                    };
                    let path = job.state.local.and_then(|local| local.path);
                    (job.state.dirty.unwrap(), path, completed)
                };
                // Join already admitted work after a soft stop. Only an
                // authenticated contiguous prefix can advance the cursor.
                let signal = self
                    .schedule
                    .filter(|_| regular && parallel && !paths.claimed.0.is_empty())
                    .map(|s| s.borrow_mut().watch_saves());
                let mut published = Vec::new();
                let saves = signal.as_deref();
                self.run_window(Direction::Put, &stop, saves, jobs, start, async |event| {
                    self.check()?;
                    // A save hint can arrive while the original commit is
                    // in flight. Resolve its ownership before promotion.
                    if !published.is_empty()
                        && (matches!(event, Window::Flush)
                            || published.len() == PAGE
                            || self.schedule.is_some_and(|s| s.borrow().has_saves()))
                    {
                        result.has_more |= self
                            .recheck_publications(
                                &mut published,
                                &mut skip,
                                &mut paths,
                                saves.is_some(),
                            )
                            .await?;
                    }
                    let ((p, path, completed), flush) = match event {
                        Window::Flush => return Ok(()),
                        Window::Finished(item, flush) => (item, flush),
                        Window::Admitting { waiting, may_start } => {
                            if self.blocks.quota_exceeded() {
                                result.stop_reason = Some(StopReason::StorageQuotaExceeded);
                                stop.set(true);
                                return Ok(());
                            }
                            if should_yield() {
                                result.has_more = true;
                                stop.set(true);
                                return Ok(());
                            }
                            // Don't wait behind a slow peer for an independent save.
                            // Bound extra work per page so regular jobs still advance.
                            if saves.is_some()
                                && urgent < PAGE
                                && let Some(schedule) = self.schedule
                                && schedule.borrow().has_saves()
                            {
                                let hints = schedule.borrow_mut().take_saves();
                                urgent += hints.len();
                                self.promote_saves(
                                    hints,
                                    cursor,
                                    waiting,
                                    &mut paths,
                                    &mut skip,
                                    &mut claims,
                                )
                                .await?;
                            }
                            let interactive = waiting.front().is_some_and(|job| job.interactive);
                            if interactive
                                && refill_metadata
                                && let Some(batches) = &self.blocks.batches
                            {
                                batches.set_bulk_metadata(false);
                            }
                            *may_start |= interactive;
                            if *may_start
                                && !interactive
                                && waiting.len() < PAGE
                                && refill > 0
                                && urgent < PAGE
                            {
                                refill -= 1;
                                if !self
                                    .refill_page(
                                        waiting,
                                        &mut paths,
                                        &mut skip,
                                        &mut claims,
                                        refill_metadata,
                                    )
                                    .await?
                                {
                                    refill = 0;
                                }
                            }
                            if *may_start && !waiting.is_empty() {
                                progress.total_entries += 1;
                                (self.report)(progress)?;
                            }
                            return Ok(());
                        }
                    };
                    let Some(completed) = completed else {
                        result.has_more = true;
                        progress.total_entries -= 1;
                        return Ok(());
                    };
                    let completed = match completed {
                        Err(e) if H::server_code(&e).as_deref() == Some("stale_revision") => {
                            Ok(Publication::Stale)
                        }
                        other => other,
                    };
                    let (seq, op) = match completed {
                        Ok(Publication::Sent(seq, op)) => (seq, op),
                        Ok(Publication::Recovered) => {
                            // An old acknowledgement isn't a new write.
                            progress.total_entries -= 1;
                            let current = store::by_id(self.blocks.tables, &p.entry_id)
                                .await
                                .map_err(Into::into)?;
                            // A cancelled V2 create can release a restore that
                            // was waiting on its ID despite an empty disk path.
                            result.should_pull_after_push |=
                                current.is_none() && p.deleted_after_v2();
                            result.has_more |= current.is_some_and(|r| r.has_pending());
                            return Ok(());
                        }
                        Ok(Publication::Waiting(state)) => {
                            if let Some(source) = state.base.path.clone() {
                                waiting.insert(source, *state);
                            }
                            progress.total_entries -= 1;
                            return Ok(());
                        }
                        Ok(Publication::Deferred) => {
                            progress.total_entries -= 1;
                            return Ok(());
                        }
                        Err(e) if self.blocks.host.deferred_snapshot(&e) || H::journal_full(&e) => {
                            progress.total_entries -= 1;
                            return Ok(());
                        }
                        Err(e) if H::server_code(&e).as_deref() == Some("quota_exceeded") => {
                            result.stop_reason = Some(StopReason::StorageQuotaExceeded);
                            stop.set(true);
                            return Ok(());
                        }
                        Err(e) => return Err(e),
                        Ok(Publication::Stale) => {
                            self.selection.remember(true);
                            result.stale_mutations.push(Stale {
                                entry_id: p.entry_id.clone(),
                                base_revision: p.base_revision,
                            });
                            result.should_pull_after_push = true;
                            // The pull can produce a merge, a conflict copy or a
                            // rebased rename. Resume the interrupted drain once.
                            result.has_more = true;
                            stop.set(true);
                            return Ok(());
                        }
                    };
                    checkpoint.acknowledge(seq);
                    result.files_deleted += usize::from(op == Operation::Delete);
                    progress.completed_entries += 1;
                    (self.report)(progress)?;
                    published.push((p.entry_id, path));
                    *flush = true;
                    Ok(())
                })
                .await?;
                if stop.get() {
                    break 'drain;
                }
            }
        }
        if !waiting.is_empty() && !result.has_more && result.stop_reason.is_none() {
            self.publish_cycles(&waiting, &mut checkpoint, &mut progress, &mut result)
                .await?;
        }
        self.checkpoint(cursor, checkpoint.cursor()).await?;
        result.cursor = checkpoint.highest();
        // A foreground turn already queued a resumable pull for this gap.
        // Only stale-base recovery needs an immediate uninterrupted pull.
        result.should_pull_after_push |= !paused && checkpoint.needs_pull();
        result.mutations_pushed = progress.completed_entries;
        result.files_created_or_updated = progress.completed_entries - result.files_deleted;
        progress.total_known = !result.has_more;
        (self.report)(progress)?;
        Ok(result)
    }

    // A mixed page or a name dependency needs the usual ordered handling.
    // Keep the independent prefix and stop refilling at the first dependency.
    async fn refill_page(
        &self,
        waiting: &mut VecDeque<Job>,
        paths: &mut WindowPaths,
        skip: &mut HashSet<String>,
        claims: &mut Option<HashSet<String>>,
        metadata: bool,
    ) -> Result<bool, H::Error> {
        if !metadata
            && self
                .blocks
                .preparation_window(Direction::Put)
                .is_none_or(|w| w <= PAGE)
        {
            return Ok(false);
        }
        let Some(more) = self.pending(&[pending_page(skip)], skip, claims).await? else {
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
            if !eligible(&state) || !paths.claim(&state, metadata) {
                // Every claimed name stays promotable in the waiting queue.
                // Return the unclaimed suffix to the next ordered drain.
                skip.remove(&state.entry_id);
                for later in more {
                    skip.remove(&later.entry_id);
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
        skip: &mut HashSet<String>,
        paths: &mut WindowPaths,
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
                paths.published.insert(id, path);
            }
        }
        Ok(pending)
    }

    async fn promote_saves(
        &self,
        hints: Vec<String>,
        cursor: u64,
        waiting: &mut VecDeque<Job>,
        paths: &mut WindowPaths,
        skip: &mut HashSet<String>,
        claims: &mut Option<HashSet<String>>,
    ) -> Result<(), H::Error> {
        let lookups: Vec<_> = hints.into_iter().map(Lookup::LocalPath).collect();
        let fresh = self
            .pending(&lookups, &mut HashSet::new(), claims)
            .await?
            .unwrap_or_default();
        let mut heads = self.legacy_heads(&fresh, cursor).await?;
        for state in fresh.into_iter().rev() {
            let Some(path) = independent_path(&state) else {
                continue;
            };
            if let Some(previous) = paths.published.get(&state.entry_id) {
                if previous != path
                    || state.base.path.as_deref() != Some(path)
                    || !state.editable_v3(self.blocks.version)
                {
                    continue;
                }
                paths.published.remove(&state.entry_id);
                skip.insert(state.entry_id.clone());
            } else if skip.contains(&state.entry_id) {
                // A waiting snapshot may predate the new save. Only
                // replace it when its ownership and path are unchanged.
                let Some(index) = waiting.iter().position(|job| {
                    job.state.entry_id == state.entry_id
                        && independent_path(&job.state) == Some(path)
                }) else {
                    continue;
                };
                waiting.remove(index);
            } else if paths.claimed.add(path) {
                skip.insert(state.entry_id.clone());
            } else {
                continue;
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
        skip: &mut HashSet<String>,
        claims: &mut Option<HashSet<String>>,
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
        let marked = self.store.marked(&ids).await?;
        if marked.len() != ids.len() {
            return Err(H::invalid("Incomplete v3 deferred lookup"));
        }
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
                    self.blocks.admit(path, true).await?;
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
                    if claims.is_none() {
                        *claims = Some(
                            self.store
                                .markers()
                                .await?
                                .into_iter()
                                .map(|m| m.path)
                                .collect(),
                        );
                    }
                    if claims.as_ref().is_some_and(|paths| paths.contains(path)) {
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
