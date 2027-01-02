//! One streaming push owner. The window delivers only validated results.
//! The driver performs the store reads and reports requested by the core.
use super::*;
use std::cell::{Cell, RefCell};
use sync_core::scheduler::push::run::{Command, Event};
use sync_vault_store::PendingRow;

struct Push {
    pending: PendingEdits,
    run: Run,
    waiting: rotation::Waiting,
}

struct Batch<'a> {
    page: &'a mut push::Page,
    paths: Claims,
    refill: push::Refills,
    parallel: bool,
    saves: Option<&'a RefCell<crate::driver::Schedule>>,
    published: Vec<(String, Option<String>)>,
}

struct Finished<E> {
    pending: PendingRow,
    path: Option<String>,
    result: Option<Result<Publication, E>>,
}

impl<H: Host, T: Tables<Error: Into<H::Error>>, S: PullStore<Error = H::Error>> Queue<'_, H, T, S> {
    pub(super) async fn push_inner(
        &self,
        priority: Vec<String>,
        should_yield: impl Fn() -> bool,
    ) -> Result<PushResult, H::Error> {
        self.check()?;
        let cursor = self.store.cursor().await?;
        let mut owner = Push {
            pending: PendingEdits {
                cursor,
                ..Default::default()
            },
            run: Run::new(cursor),
            waiting: rotation::Waiting::new(),
        };
        (self.report)(progress(&owner.run))?;
        let paused = self.schedule.is_some_and(|s| s.borrow().pull_paused());
        let saves = self
            .schedule
            .map(|s| s.borrow_mut().take_saves())
            .unwrap_or_default();
        let mut drain = Drain::new(priority, saves, paused);
        loop {
            self.check()?;
            let read = drain.read(should_yield());
            let regular = read == Read::Pending;
            let lookups: Vec<_> = match read {
                Read::Yield => {
                    owner.run.resume();
                    break;
                }
                Read::Priority(ids) => ids.into_iter().map(Lookup::Id).collect(),
                Read::Saves(paths) => paths.into_iter().map(Lookup::LocalPath).collect(),
                Read::Pending => vec![owner.pending.page()],
            };
            let Some(mut edits) = self.pending(&lookups, &mut owner.pending).await? else {
                if regular {
                    break;
                }
                continue;
            };
            if paused {
                edits.retain(|state| {
                    let allowed = drain.allows(
                        state
                            .dirty
                            .as_ref()
                            .is_some_and(|p| p.op == Operation::Upsert && p.queued_block()),
                        state
                            .remote
                            .as_ref()
                            .is_some_and(|r| state.base.matches_live_source(r)),
                        state
                            .local
                            .as_ref()
                            .is_some_and(|l| l.path.is_some() && l.path == state.base.path),
                    );
                    if !allowed {
                        self.blocks.select(state, Eligibility::Paused);
                    }
                    allowed
                });
            }

            if self
                .push_page(&mut owner, edits, regular, &should_yield)
                .await?
            {
                break;
            }
        }
        if !owner.waiting.is_empty() && owner.run.can_rotate() {
            self.publish_cycles(&owner.waiting, &mut owner.run).await?;
        }
        self.checkpoint(cursor, owner.run.checkpoint()).await?;
        let progress = progress(&owner.run);
        let result = owner.run.finish(paused);
        (self.report)(Progress {
            total_known: !result.has_more,
            ..progress
        })?;
        Ok(result)
    }

    // Return true after a soft stop. All admitted workers have joined.
    async fn push_page(
        &self,
        owner: &mut Push,
        mut edits: Vec<StateRow>,
        regular: bool,
        should_yield: &impl Fn() -> bool,
    ) -> Result<bool, H::Error> {
        let metadata = self.blocks.metadata_commits().is_some();
        let mut page = push::Page::new(regular, metadata);
        let listing = self.listing_window();
        while page.extend(edits.len(), listing)
            && edits[edits.len() - PAGE..].iter().all(batch_candidate)
            && !should_yield()
            && !self.schedule.is_some_and(|s| s.borrow().has_saves())
        {
            self.check()?;
            let lookup = owner.pending.page();
            let Some(more) = self.pending(&[lookup], &mut owner.pending).await? else {
                break;
            };
            let full = more.len() == PAGE;
            edits.extend(more);
            if !full {
                break;
            }
        }
        if should_yield() {
            owner.run.resume();
            return Ok(true);
        }
        let mut heads = self.recovery_heads(&edits, owner.pending.cursor).await?;
        let limit = page.width(self.group_limit(), edits.len());
        let parallel = limit > 1;
        let mut remaining = VecDeque::from(edits);
        while !remaining.is_empty() {
            let mut paths = Claims::default();
            let mut jobs = VecDeque::new();
            while jobs.len() < limit
                && let Some(state) = remaining.front()
            {
                let independent = claim(&mut paths, state, metadata);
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
            let wide = self.blocks.wide_batches();
            let kinds = jobs.iter().map(|job| {
                if wide && fresh_metadata(&job.state) {
                    Kind::Metadata
                } else if direct_candidate(&job.state) {
                    Kind::Direct
                } else {
                    Kind::Mixed
                }
            });
            let refill = page.refills(kinds, listing, remaining.is_empty(), wide);

            let batch = Batch {
                saves: self.schedule.filter(|_| page.watch_saves(parallel, &paths)),
                page: &mut page,
                paths,
                refill,
                parallel,
                published: Vec::new(),
            };
            if self.publish_batch(owner, jobs, batch, should_yield).await? {
                return Ok(true);
            }
        }
        Ok(false)
    }

    async fn publish_batch(
        &self,
        owner: &mut Push,
        jobs: VecDeque<Job>,
        mut batch: Batch<'_>,
        should_yield: &impl Fn() -> bool,
    ) -> Result<bool, H::Error> {
        let parallel = batch.parallel;
        if let Some(batches) = &self.blocks.batches {
            batches.set_bulk_metadata(batch.refill.bulk_metadata);
        }
        let stop = Cell::new(false);
        let stopped = &stop;
        let start = |job: Job, command, delivery| async move {
            let pending = job.state.dirty.as_ref().unwrap();
            let result = if stopped.get() || parallel && should_yield() {
                stopped.set(true);
                None
            } else {
                Some(
                    self.publish(
                        &job.state,
                        pending,
                        job.head,
                        job.interactive,
                        command,
                        delivery,
                    )
                    .await,
                )
            };
            Finished {
                path: job.state.local.and_then(|local| local.path),
                pending: job.state.dirty.unwrap(),
                result,
            }
        };
        let signal = batch.saves.map(|s| s.borrow_mut().watch_saves());
        let window = self.run_window(
            BatchDirection::Put,
            &stop,
            signal.as_deref(),
            jobs,
            start,
            async |event| {
                self.check()?;
                // Re-read after progress and before promoting any late save.
                if !matches!(event, Window::Joining(_))
                    && push::recheck(
                        batch.published.len(),
                        matches!(event, Window::Flush),
                        self.schedule.is_some_and(|s| s.borrow().has_saves()),
                    )
                    && self
                        .recheck_publications(
                            &mut batch.published,
                            &mut owner.pending.skip,
                            &mut batch.paths,
                            batch.saves.is_some(),
                        )
                        .await?
                {
                    owner.run.resume();
                }
                let halt = match event {
                    Window::Joining(item) => {
                        if matches!(item.result, Some(Err(_))) {
                            self.publication_event(&mut owner.waiting, &item.pending, item.result)?;
                        }
                        false
                    }
                    Window::Flush => false,
                    Window::Admitting { waiting, slot } => {
                        self.admit_publication(owner, &mut batch, waiting, slot, should_yield)
                            .await?
                    }
                    Window::Finished(item, flush) => {
                        self.finish_publication(owner, &mut batch, item, flush)
                            .await?
                    }
                };
                // Never reopen admission while joining late receipts.
                if halt {
                    stop.set(true);
                }
                Ok(())
            },
        );
        match window.await {
            Err(error) if H::is_invalidated(&error) && self.blocks.quota_exceeded() => {
                owner.run.quota();
                Ok(true)
            }
            result => result.map(|()| stop.get()),
        }
    }

    async fn admit_publication(
        &self,
        owner: &mut Push,
        batch: &mut Batch<'_>,
        waiting: &mut VecDeque<Job>,
        slot: Slot,
        should_yield: &impl Fn() -> bool,
    ) -> Result<bool, H::Error> {
        let quota = self.blocks.quota_exceeded();
        match batch.page.admission(
            quota,
            !quota && should_yield(),
            batch.saves.is_some_and(|s| s.borrow().has_saves()),
        ) {
            Admission::Quota => {
                owner.run.quota();
                return Ok(true);
            }
            Admission::Yield => {
                owner.run.resume();
                return Ok(true);
            }
            Admission::Promote => {
                let hints = batch.saves.unwrap().borrow_mut().take_saves();
                batch.page.promoted(hints.len());
                self.promote_saves(hints, waiting, &mut batch.paths, &mut owner.pending)
                    .await?;
            }
            Admission::Continue => {}
        }

        let interactive = waiting.front().is_some_and(|job| job.interactive);
        if interactive
            && batch.refill.bulk_metadata
            && let Some(batches) = &self.blocks.batches
        {
            batches.set_bulk_metadata(false);
        }
        if batch
            .refill
            .request(batch.page, slot, interactive, waiting.len())
            && !self
                .refill_page(
                    waiting,
                    &mut batch.paths,
                    &mut owner.pending,
                    batch.refill.bulk_metadata,
                )
                .await?
        {
            batch.refill.stop();
        }
        if slot.accepts(interactive) && !waiting.is_empty() {
            owner.run.admit();
            (self.report)(progress(&owner.run))?;
        }
        Ok(false)
    }

    async fn finish_publication(
        &self,
        owner: &mut Push,
        batch: &mut Batch<'_>,
        item: Finished<H::Error>,
        flush: &mut bool,
    ) -> Result<bool, H::Error> {
        let Finished {
            pending,
            path,
            result,
        } = item;
        let event = self.publication_event(&mut owner.waiting, &pending, result);
        if self.blocks.coordinator.trace().enabled() || cfg!(feature = "test-support") {
            use sync_trace::{Publication as Outcome, evidence::push::Push as Report};
            let outcome = match &event {
                Ok(Event::Published { deleted, .. }) => Outcome::Published { deleted: *deleted },
                Ok(Event::Quota) => Outcome::Quota,
                Ok(Event::Stale(_)) => Outcome::Stale,
                Ok(Event::Interrupted) => Outcome::Interrupted,
                Ok(Event::Deferred) => Outcome::Deferred,
                Ok(Event::Recovered) => Outcome::Recovered,
                Err(e) => Outcome::failure(H::server_code(e).as_deref()),
            };
            self.blocks.push_note(
                evidence::pending_subject(&pending),
                Report::Publication(outcome),
            );
            #[cfg(feature = "test-support")]
            if let Ok(id) = pending.entry_id.parse() {
                self.blocks.host.planned_file(
                    crate::execution::observation::entry_id(id),
                    sync_trace::File::Publication(outcome),
                );
            }
        }
        let event = event?;
        match owner.run.complete(event) {
            Command::Continue => {}
            Command::Stop => return Ok(true),
            Command::RefreshSelectionAndStop => {
                self.selection.remember(true);
                return Ok(true);
            }
            Command::ReadSuccessor => {
                let current = store::by_id(self.blocks.tables, &pending.entry_id)
                    .await
                    .map_err(Into::into)?;
                owner
                    .run
                    .successor(current.map(|r| r.has_pending()), pending.deleted_after_v2());
            }
            Command::ReportAndRecheck => {
                (self.report)(progress(&owner.run))?;
                batch.published.push((pending.entry_id, path));
                *flush = true;
            }
        }
        Ok(false)
    }

    fn publication_event(
        &self,
        waiting: &mut rotation::Waiting,
        pending: &PendingRow,
        result: Option<Result<Publication, H::Error>>,
    ) -> Result<Event, H::Error> {
        let Some(result) = result else {
            return Ok(Event::Interrupted);
        };
        let publication = match result {
            Ok(publication) => publication,
            Err(e) if H::server_code(&e).as_deref() == Some("stale_revision") => Publication::Stale,
            Err(e) if self.blocks.host.deferred_snapshot(&e) => Publication::Deferred,
            Err(e) if H::server_code(&e).as_deref() == Some("quota_exceeded") => {
                self.blocks.stop_for_quota();
                return Ok(Event::Quota);
            }
            Err(e) => return Err(e),
        };
        Ok(match publication {
            Publication::Sent(sequence, op) => Event::Published {
                sequence,
                deleted: op == Operation::Delete,
            },
            Publication::Recovered => Event::Recovered,
            Publication::Waiting(state) => {
                if let Some(source) = state.base.path.clone() {
                    waiting.insert(source, *state);
                }
                Event::Deferred
            }
            Publication::Deferred => Event::Deferred,
            Publication::Stale => Event::Stale(Stale {
                entry_id: pending.entry_id.clone(),
                base_revision: pending.base_revision,
            }),
        })
    }
}
