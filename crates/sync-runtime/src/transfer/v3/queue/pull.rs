mod claims;
mod driver;
mod pipeline;
mod prepare;
mod rotation;
use super::{selection::Replay, *};
use crate::execution::{
    coordinator::Watch,
    selection::{PullStore, SelectionStore},
};
use pipeline::{Ahead, WindowPlan};
use prepare::Live;
use std::collections::BTreeMap;
use sync_core::planner::pull::Checkpoint;
use sync_core::scheduler::pull::{self as plan, Base, Command, Completion};

type Installs = sync_core::planner::paths::Window<Id>;

struct Pull {
    stream: plan::Run,
    replay: Replay,
    // A blocked rename may close a cycle on a later page.
    moves: rotation::Moves,
    replacements: BTreeMap<Id, (Remote, Target)>,
}

impl Pull {
    fn barriers(&self, deferred: Option<u64>) -> plan::Barriers {
        plan::Barriers {
            deferred,
            moves: !self.moves.is_empty(),
            missing: !self.replay.missing.is_empty(),
            replay: self.replay.pending(),
        }
    }
    fn can_checkpoint(&self, deferred: Option<u64>) -> bool {
        self.stream.can_checkpoint(self.barriers(deferred))
    }

    fn progress(&self, total_known: bool) -> Progress {
        Progress {
            total_known,
            total_entries: self.stream.completed(),
            completed_entries: self.stream.completed(),
        }
    }
}

type Prefixes = sync_core::cursor::PullPrefixes<PAGE>;

struct Install {
    index: usize,
    seq: u64,
    remote: Remote,
    target: Target,
    observed: Option<changes::Observation>,
}

impl Target {
    fn install_key(&self) -> String {
        rules::path_alias_key(&self.path)
    }

    fn reserve_install(&self, paths: &mut Installs) -> bool {
        paths.reserve(self.revision.entry_id, self.install_key(), None)
    }
}

impl window::Job for Install {
    fn paths(&self) -> Vec<String> {
        vec![self.target.install_key()]
    }
    fn input(&self) -> Result<sync_core::planner::execution::Input, &'static str> {
        Ok(sync_core::planner::execution::Input::Listed)
    }
    fn entry_id(&self) -> &str {
        &self.target.row.entry_id
    }
}

impl<H: Host, T: Tables<Error: Into<H::Error>>, S: PullStore<Error = H::Error>> Queue<'_, H, T, S> {
    pub(in crate::transfer::v3) async fn pull_with_scan(
        &self,
        ids: Option<Vec<String>>,
        scan: impl AsyncFn() -> Result<(), H::Error>,
    ) -> Result<(), H::Error> {
        let before = self.reconcile_dispatches(&scan).await?;
        self.pull_without_scan(ids).await?;
        let after = self.reconcile_dispatches(scan).await?;
        if (before || after)
            && let Some(schedule) = self.schedule
        {
            schedule.borrow_mut().queue(crate::driver::Work::Push);
        }
        Ok(())
    }

    pub(in crate::transfer::v3) async fn pull_without_scan(
        &self,
        mut ids: Option<Vec<String>>,
    ) -> Result<(), H::Error> {
        // A repaired head needs a new snapshot. A previously occupied
        // name can then require one more pass after its owner moves.
        // Release the guarded listing before allocating its successor.
        for _ in 0..3 {
            if !self.blocks.guarded(self.pull_inner(ids.take())).await? {
                break;
            }
        }
        Ok(())
    }

    async fn pull_inner(&self, ids: Option<Vec<String>>) -> Result<bool, H::Error> {
        let mut retry = false;
        self.check()?;
        let cursor = self.store.cursor().await?;
        let installs = if ids.is_none() {
            self.pending_installs().await?
        } else {
            BTreeMap::new()
        };
        let mut run = Pull {
            stream: plan::Run::new(cursor, installs),
            moves: BTreeMap::new(),
            replacements: BTreeMap::new(),
            replay: Replay::load(self, ids.is_none()).await?,
        };
        self.check()?;
        (self.report)(run.progress(false))?;
        if let Some(ids) = ids {
            // Recovery for specific IDs cannot advance the global cursor
            // or mark the selection scan complete.
            for batch in ids.chunks(PAGE) {
                self.pages(cursor, Some(batch.to_vec()), &mut run).await?;
            }
            self.finish_cycles(&mut run, &mut None).await?;
        } else {
            let mut deferred = self.pages(cursor, None, &mut run).await?;
            if run.stream.paused() {
                return Ok(false);
            }
            self.replay_installs(cursor, &mut run).await?;
            self.finish_cycles(&mut run, &mut deferred).await?;
            let Checkpoint::Save {
                cursor,
                incomplete_replica,
            } = run
                .stream
                .checkpoint(run.barriers(deferred), self.read_only)
            else {
                return Err(H::invalid("Missing deferred file in v3 snapshot"));
            };
            self.checkpoint(run.stream.cursor(), cursor).await?;
            let mut pending = run.replay.pending();
            if let Some(schedule) = self.schedule {
                // A concurrent local edit can defer a download until push.
                // Only durable path claims need a separate completion gate.
                let claims = self.resolve_claims(run.stream.blocked()).await?;
                self.check()?;
                pending |= claims.pending;
                retry = claims.retry;
                schedule.borrow_mut().claims_pending(claims.pending);
            }
            self.remember(pending);
            if incomplete_replica {
                return Err(H::invalid(
                    "Pull incomplete. Some files could not be applied.",
                ));
            }
        }
        (self.report)(run.progress(true))?;
        Ok(retry)
    }

    async fn pending_installs(&self) -> Result<BTreeMap<String, u64>, H::Error> {
        let mut installs = BTreeMap::new();
        let mut moves = BTreeMap::new();
        let mut after = String::new();
        loop {
            self.check()?;
            let lookup = Lookup::Installing {
                after: after.clone(),
                limit: PAGE as u32,
            };
            let rows = store::read_checked(self.blocks.tables, &[lookup])
                .await
                .map_err(Into::into)?
                .pop()
                .unwrap();
            let count = rows.len();
            for row in rows {
                if count > PAGE || row.entry_id <= after || !row.has_pending_install() {
                    return Err(H::invalid("Invalid installation index"));
                }
                if self.blocks.host.supports_capture_restore()
                    && let Some((source, head)) = rotation::saved_move(&row, self.blocks.vault)
                {
                    moves.insert(source.to_owned(), (0, head));
                }
                after.clone_from(&row.entry_id);
                installs.insert(row.entry_id, row.remote_revision);
            }
            if count < PAGE {
                // A newer head can hide a member of an interrupted cycle.
                // Finish the journaled moves before resolving any successors.
                self.resume_cycles(&moves).await?;
                return Ok(installs);
            }
        }
    }

    // Wait for the entire incremental listing. A later page can carry the
    // current head, so do not fetch or publish the same revision twice.
    async fn replay_installs(&self, cursor: u64, run: &mut Pull) -> Result<(), H::Error> {
        while let Some(ids) = run.stream.replay() {
            self.check()?;
            let request = Request {
                since_cursor: 0,
                target_cursor: run.stream.target(),
                after: None,
                limit: PAGE,
                entry_ids: Some(ids.clone()),
            };
            let page = self.list(&request, cursor).await?;
            if page.has_more || page.entries.len() != ids.len() {
                // An absent ID is not a tombstone. Its verified source must
                // remain protected until a server revision can settle it.
                return Err(H::invalid("Missing installation in v3 snapshot"));
            }
            self.apply_page(page.entries, &mut None, run).await?;
            if run.stream.unresolved(&ids) {
                return Err(H::invalid("Incomplete installation replay"));
            }
        }
        Ok(())
    }

    fn applied(
        &self,
        entry: Id,
        seq: u64,
        result: Result<bool, H::Error>,
        deferred: &mut Option<u64>,
        run: &mut Pull,
    ) -> Result<(), H::Error> {
        self.check()?;
        use sync_trace::evidence::pull::{Outcome, Pull as Observation};
        let result = match result {
            Err(e) => self
                .blocks
                .defer_install_error(Some(entry), &e)
                .and_then(|deferred| if deferred { Ok(false) } else { Err(e) }),
            result => result,
        };
        self.blocks.pull_entry(
            Some(entry),
            Observation::Result(match &result {
                Ok(true) => Outcome::Applied,
                Ok(false) => Outcome::Deferred,
                Err(_) => Outcome::Failed,
            }),
        );
        let applied = result?;
        match run.stream.applied(entry, seq, applied, deferred) {
            Completion::Blocked => Ok(()),
            Completion::Report => {
                run.replay.applied(entry);
                (self.report)(run.progress(false))
            }
        }
    }

    // A sequence can span pages. Only checkpoint before that sequence,
    // keeping the original since/target pair for the live snapshot.
    async fn save_prefix(&self, run: &mut Pull, prefix: u64) -> Result<(), H::Error> {
        if prefix > run.stream.cursor() {
            self.checkpoint(run.stream.cursor(), prefix).await?;
            let pause = self
                .schedule
                .is_some_and(|s| s.borrow_mut().pause_for_saves());
            run.stream.persisted(prefix, pause);
        }
        Ok(())
    }

    async fn install_batch(
        &self,
        batch: &mut Vec<Install>,
        mut plan: Option<WindowPlan<'_, H::Error>>,
        deferred: &mut Option<u64>,
        run: &mut Pull,
    ) -> Result<(), H::Error> {
        if batch.is_empty() {
            return Ok(());
        }
        let stop = std::cell::Cell::new(false);
        let stopped = &stop;
        let start = |job: Install, command, _| async move {
            if stopped.get() {
                return None;
            }
            let id = job.remote.entry_id;
            // Recovery deferrals can change without an edit to the entry
            // or its path. They are not covered by a page's ownership watch.
            if command != sync_core::planner::execution::Command::Apply
                || self
                    .blocks
                    .coordinator
                    .recovery_pending(&job.target.row.entry_id)
            {
                return Some((job.index, id, job.seq, Ok(false)));
            }
            let result = self.apply_file(job.remote, job.target, job.observed).await;
            Some((job.index, id, job.seq, result))
        };
        self.run_window(
            BatchDirection::Get,
            &stop,
            None,
            std::mem::take(batch).into(),
            start,
            async |event| {
                match event {
                    Window::Admitting {
                        waiting,
                        slot: Slot::Regular,
                    } if waiting.len() < PAGE
                        && run.can_checkpoint(*deferred)
                        && !self.schedule.is_some_and(|s| s.borrow().has_saves()) =>
                    {
                        if let Some(plan) = &mut plan {
                            plan.refill(waiting).map_err(H::invalid)?;
                        }
                    }
                    Window::Joining(Some((_, entry, _, Err(error)))) => {
                        self.check()?;
                        if !self.blocks.defer_install_error(Some(entry), &error)? {
                            return Err(error);
                        }
                    }
                    Window::Finished(Some((index, entry, seq, result)), _) => {
                        self.applied(entry, seq, result, deferred, run)?;
                        if let Some(prefix) = plan.as_mut().and_then(|p| {
                            run.stream
                                .prefix(run.barriers(*deferred), &mut p.prefixes, index)
                        }) {
                            self.save_prefix(run, prefix).await?;
                            stop.set(run.stream.paused());
                        }
                    }
                    _ => {}
                }
                Ok(())
            },
        )
        .await
    }

    // A prior deletion or move can free a path claimed by a new ID on
    // the first incremental page. Resolve those older changes first.
    async fn replay_older(
        &self,
        cursor: u64,
        first: &Page,
        run: &mut Pull,
    ) -> Result<(), H::Error> {
        let listed: HashSet<_> = first
            .entries
            .iter()
            .map(|e| e.entry_id.to_string())
            .collect();
        let mut missing: Vec<_> = run.replay.missing.difference(&listed).cloned().collect();
        missing.sort_unstable();
        if missing.len() > PAGE {
            run.replay.delayed = Some(Vec::new());
        }
        self.replay_batches(cursor, &missing, run).await?;
        // ID batches have no common sequence order. Only re-list entries
        // waiting for a path from another batch, in snapshot order.
        if let Some(mut delayed) = run.replay.delayed.take() {
            delayed.sort_unstable();
            let ids: Vec<_> = delayed.into_iter().map(|(_, id)| id).collect();
            self.replay_batches(cursor, &ids, run).await?;
        }
        Ok(())
    }

    async fn replay_batches(
        &self,
        cursor: u64,
        ids: &[String],
        run: &mut Pull,
    ) -> Result<(), H::Error> {
        for batch in ids.chunks(PAGE) {
            let request = Request {
                since_cursor: 0,
                target_cursor: run.stream.target(),
                after: None,
                limit: PAGE,
                entry_ids: Some(batch.to_vec()),
            };
            let mut page = self.list(&request, cursor).await?;
            if page.has_more || page.entries.len() != batch.len() {
                return Err(H::invalid("Missing deferred file in v3 snapshot"));
            }
            // Newer revisions belong in the incremental stream, where
            // they must appear in order before we checkpoint the snapshot.
            page.entries.retain(|entry| entry.updated_seq <= cursor);
            self.apply_page(page.entries, &mut None, run).await?;
        }
        Ok(())
    }

    async fn apply_page(
        &self,
        entries: Vec<Listed>,
        deferred: &mut Option<u64>,
        run: &mut Pull,
    ) -> Result<(), H::Error> {
        Box::pin(self.apply_page_inner(entries, None, None, deferred, run)).await
    }
}
