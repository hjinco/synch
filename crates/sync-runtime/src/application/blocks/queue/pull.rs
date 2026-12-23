mod claims;
mod pipeline;
mod prepare;
mod rotation;
use super::{selection::Replay, *};
use crate::{application::pull::PullStore, coordinator::Watch, pull::SelectionStore};
use pipeline::{Ahead, WindowPlan};
use prepare::Live;
use std::collections::BTreeMap;

struct Pull {
    target: Option<u64>,
    replay: Replay,
    progress: Progress,
    // Only IDs and lower bounds survive the bounded local lookup.
    installs: BTreeMap<String, u64>,
    install_gap: Option<u64>,
    // A blocked rename may close a cycle on a later page.
    moves: rotation::Moves,
    replacements: BTreeMap<Id, (Remote, Target)>,
    blocked: Vec<String>,
    checkpoint: u64,
    paused: bool,
}

impl Pull {
    fn can_checkpoint(&self, deferred: Option<u64>) -> bool {
        deferred.is_none()
            && self.install_gap.is_none()
            && self.moves.is_empty()
            && self.installs.is_empty()
            && self.replay.missing.is_empty()
            && !self.replay.pending()
    }
}

// A larger HTTP page can finish out of order. Count only complete groups
// of PAGE entries and publish a contiguous prefix in listing order.
struct Prefixes {
    groups: Vec<(usize, u64)>,
    next: usize,
}

impl Prefixes {
    fn new(sequences: impl Iterator<Item = u64>) -> Self {
        let mut prefixes = Self {
            groups: Vec::new(),
            next: 0,
        };
        prefixes.extend(sequences);
        prefixes
    }

    fn extend(&mut self, sequences: impl Iterator<Item = u64>) {
        self.groups.extend(
            sequences
                .skip(PAGE - 1)
                .step_by(PAGE)
                .map(|seq| (PAGE, seq - 1)),
        );
    }

    fn applied(&mut self, index: usize) -> Option<u64> {
        let group = index / PAGE;
        self.groups.get_mut(group)?.0 -= 1;
        if group != self.next {
            return None;
        }
        let mut prefix = None;
        while let Some(&(0, seq)) = self.groups.get(self.next) {
            prefix = Some(seq);
            self.next += 1;
        }
        prefix
    }
}

struct Install {
    index: usize,
    seq: u64,
    remote: Remote,
    target: Target,
    observed: Option<changes::Observation>,
}

impl<H: Host, T: Tables<Error: Into<H::Error>>, S: PullStore<Error = H::Error>> Queue<'_, H, T, S> {
    pub(in crate::application::blocks) async fn pull_with_scan(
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
            schedule.borrow_mut().queue(crate::scheduler::Work::Push);
        }
        Ok(())
    }

    pub(in crate::application::blocks) async fn pull_without_scan(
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
        let mut run = Pull {
            target: None,
            installs: if ids.is_none() {
                self.pending_installs().await?
            } else {
                BTreeMap::new()
            },
            install_gap: None,
            moves: BTreeMap::new(),
            replacements: BTreeMap::new(),
            blocked: Vec::new(),
            checkpoint: cursor,
            paused: false,
            replay: Replay::load(self, ids.is_none()).await?,
            progress: Progress {
                total_known: false,
                total_entries: 0,
                completed_entries: 0,
            },
        };
        self.check()?;
        (self.report)(run.progress)?;
        if let Some(ids) = ids {
            // Recovery for specific IDs cannot advance the global cursor
            // or mark the selection scan complete.
            for batch in ids.chunks(PAGE) {
                self.pages(cursor, Some(batch.to_vec()), &mut run).await?;
            }
            self.finish_cycles(&mut run, &mut None).await?;
        } else {
            let mut deferred = self.pages(cursor, None, &mut run).await?;
            if run.paused {
                return Ok(false);
            }
            self.replay_installs(cursor, &mut run).await?;
            self.finish_cycles(&mut run, &mut deferred).await?;
            let deferred = deferred.into_iter().chain(run.install_gap).min();
            if !run.replay.missing.is_empty() {
                return Err(H::invalid("Missing deferred file in v3 snapshot"));
            }
            self.checkpoint(
                run.checkpoint,
                crate::checkpoint::pull(run.checkpoint, None, deferred, run.target),
            )
            .await?;
            let mut pending = run.replay.pending();
            if let Some(schedule) = self.schedule {
                // A concurrent local edit can defer a download until push.
                // Only durable path claims need a separate completion gate.
                let claims = self.resolve_claims(&run.blocked).await?;
                self.check()?;
                pending |= claims.pending;
                retry = claims.retry;
                schedule.borrow_mut().claims_pending = claims.pending;
            }
            self.remember(pending);
            if self.read_only && (deferred.is_some() || run.replay.pending()) {
                return Err(H::invalid(
                    "Pull incomplete. Some files could not be applied.",
                ));
            }
        }
        run.progress.total_known = true;
        (self.report)(run.progress)?;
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
                    && let (Some(source), Some(head)) = (&row.base_path, row.remote())
                    && !head.deleted
                    && head.path.as_ref().is_some_and(|p| p != source)
                    && row.local_path == row.base_path
                {
                    moves.insert(source.clone(), (0, head));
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
        while !run.installs.is_empty() {
            self.check()?;
            let ids: Vec<_> = run.installs.keys().take(PAGE).cloned().collect();
            let request = Request {
                since_cursor: 0,
                target_cursor: run.target,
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
            if ids.iter().any(|id| run.installs.contains_key(id)) {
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
        let applied = match result {
            Err(e) if self.blocks.host.defer_install_error(&e)? => false,
            result => result?,
        };
        if !run.installs.is_empty() && run.installs.remove(&entry.to_string()).is_some() && !applied
        {
            run.install_gap = Some(run.install_gap.map_or(seq, |first| first.min(seq)));
        }
        if !applied {
            run.blocked.push(entry.to_string());
            // Completions can arrive out of order. Keep the earliest gap.
            *deferred = Some(deferred.map_or(seq, |first| first.min(seq)));
            return Ok(());
        }
        run.replay.applied(entry);
        run.progress.total_entries += 1;
        run.progress.completed_entries += 1;
        (self.report)(run.progress)
    }

    // A sequence can span pages. Only checkpoint before that sequence,
    // keeping the original since/target pair for the live snapshot.
    async fn save_prefix(&self, run: &mut Pull, prefix: u64) -> Result<(), H::Error> {
        if prefix > run.checkpoint {
            self.checkpoint(run.checkpoint, prefix).await?;
            run.checkpoint = prefix;
            run.paused = self
                .schedule
                .is_some_and(|s| s.borrow_mut().pause_for_saves());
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
        let start = |job: Install| async move {
            if stopped.get() {
                return None;
            }
            let id = job.remote.entry_id;
            // Recovery deferrals can change without an edit to the entry
            // or its path. They are not covered by a page's ownership watch.
            if self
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
            Direction::Get,
            &stop,
            None,
            std::mem::take(batch).into(),
            start,
            async |event| {
                match event {
                    Window::Admitting { waiting, may_start }
                        if *may_start
                            && waiting.len() < PAGE
                            && run.can_checkpoint(*deferred)
                            && !self.schedule.is_some_and(|s| s.borrow().has_saves()) =>
                    {
                        if let Some(plan) = &mut plan {
                            plan.refill(waiting).map_err(H::invalid)?;
                        }
                    }
                    Window::Finished(Some((index, entry, seq, result)), _) => {
                        self.applied(entry, seq, result, deferred, run)?;
                        if deferred.is_none()
                            && !run.paused
                            && let Some(prefix) =
                                plan.as_mut().and_then(|p| p.prefixes.applied(index))
                        {
                            self.save_prefix(run, prefix).await?;
                            stop.set(run.paused);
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
                target_cursor: run.target,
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

    async fn apply_page_inner(
        &self,
        entries: Vec<Listed>,
        prepared: Option<Vec<prepare::Prepared<H::Error>>>,
        ahead: Option<&Ahead<H::Error>>,
        deferred: &mut Option<u64>,
        run: &mut Pull,
    ) -> Result<(), H::Error> {
        if self.store.deferred() {
            run.replay.begin(self, &entries).await?;
            self.check()?;
        }
        let page_len = entries.len();
        let mut prepared = match prepared {
            Some(prepared) => prepared,
            None => self.prepare_page(&entries).await?,
        }
        .into_iter();
        let width = if prepared.len() > PAGE {
            prepared.len()
        } else {
            self.group_limit()
        };
        let mut batch = Vec::new();
        let mut paths = Paths::default();
        for item in entries {
            let plan = prepared.next();
            self.check()?;
            let seq = item.updated_seq;
            let entry = item.entry_id;
            if !run.installs.is_empty()
                && run
                    .installs
                    .get(&entry.to_string())
                    .is_some_and(|&rev| item.revision < rev)
            {
                return Err(H::invalid("Stale installation revision"));
            }
            if self.blocks.coordinator.recovery_pending(&entry.to_string()) {
                self.applied(entry, seq, Ok(false), deferred, run)?;
                continue;
            }
            // A newer head (even a deletion) must not retire the path
            // marker while an adapter still holds the displaced edit.
            if self.schedule.is_some()
                && let Some(marker) = run.replay.marker(entry)
                && !self.resume_claim(entry, &marker.path).await?
            {
                self.applied(entry, seq, Ok(false), deferred, run)?;
                continue;
            }
            // Resolve path changes in listing order. Only independent
            // content installs can pass an unfinished download.
            if item.deleted {
                self.install_batch(&mut batch, None, deferred, run).await?;
                paths = Paths::default();
                let result = self.apply_tombstone(item, &mut run.replay, false).await;
                self.applied(entry, seq, result, deferred, run)?;
                continue;
            }
            // Legacy roots can predate the size catalog. Retry the listing
            // without issuing an unpriced GET or skipping this sequence.
            if item.root_cipher_bytes.is_none()
                && let Some(ContentRef::WholeV2(root)) = item.content_ref
            {
                let meta = self
                    .blocks
                    .whole_metadata(entry, item.revision, root, &item.encrypted_metadata)
                    .await?;
                let skipped = if let Some(meta) = meta
                    && meta.content_key_version == Some(self.blocks.version)
                {
                    let record = store::by_id(self.blocks.tables, entry.to_string())
                        .await
                        .map_err(Into::into)?;
                    let revision = Revision {
                        entry_id: entry,
                        revision: item.revision,
                        op: Operation::Upsert,
                        content_ref: item.content_ref,
                    };
                    self.skip_excluded(&mut run.replay, revision, &meta.path, record.as_ref())
                        .await?
                } else {
                    false
                };
                self.applied(entry, seq, Ok(skipped), deferred, run)?;
                continue;
            }
            let remote = item.live().ok_or_else(|| H::invalid("Missing live root"))?;
            let Some(Live {
                target,
                record,
                watch,
            }) = self.live_file(&remote, plan).await?
            else {
                self.applied(entry, seq, Ok(false), deferred, run)?;
                continue;
            };
            if self
                .skip_excluded(
                    &mut run.replay,
                    target.revision,
                    &target.path,
                    record.as_ref(),
                )
                .await?
            {
                self.applied(entry, seq, Ok(true), deferred, run)?;
                continue;
            }
            if !self.read_only
                && let Some(row) = record
                    .as_ref()
                    .filter(|r| r.dirty || r.has_pending_install())
            {
                self.install_batch(&mut batch, None, deferred, run).await?;
                paths = Paths::default();
                let recovered = Box::pin(self.reconcile_pending(
                    row,
                    &target.row,
                    &remote.encrypted_metadata,
                    Some((&remote, &target)),
                    &mut run.replay,
                ))
                .await;
                if !matches!(recovered, Ok(true)) {
                    self.applied(entry, seq, recovered, deferred, run)?;
                    continue;
                }
            }
            if self.blocks.host.config_path(&target.path)? == rules::ConfigPath::Enabled
                && record
                    .as_ref()
                    .is_none_or(|r| r.base_path.as_ref().is_none_or(|p| p == &target.path))
            {
                self.install_batch(&mut batch, None, deferred, run).await?;
                paths = Paths::default();
                let result = self
                    .install_config(&remote, target, config::Mode::Pull)
                    .await;
                self.applied(entry, seq, result, deferred, run)?;
                continue;
            }
            if let Some(delayed) = &mut run.replay.delayed
                && record.as_ref().and_then(|r| r.base_path.as_ref()) != Some(&target.path)
                && let Some(owner) =
                    store::entry_id_for_path(self.blocks.tables, target.path.clone())
                        .await
                        .map_err(Into::into)?
                && run.replay.missing.contains(&owner)
            {
                run.replay.missing.insert(entry.to_string());
                delayed.push((seq, entry.to_string()));
                continue;
            }
            if let Some(record) = &record
                && let Some(source) = record.base_path.as_deref()
                && source != target.path
                && self.blocks.host.supports_capture_restore()
                && record.base_v3.is_some()
                && record.local_path.as_deref() == Some(source)
            {
                self.install_batch(&mut batch, None, deferred, run).await?;
                paths = Paths::default();
                Box::pin(self.apply_rename(remote, target, record, seq, deferred, run)).await?;
                continue;
            }
            let independent = width > 1
                && record.as_ref().is_none_or(|row| {
                    !row.dirty
                        && !row.has_pending_install()
                        && row.base_path.as_deref() == Some(target.path.as_str())
                });
            if !independent || batch.len() >= width || !paths.add(&target.path) {
                self.install_batch(&mut batch, None, deferred, run).await?;
                paths = Paths::default();
                paths.add(&target.path);
            }
            let observed = watch.filter(|_| independent).and_then(|watch| {
                let state = record.map(|row| Box::new(row.state()));
                state
                    .as_ref()
                    .is_none_or(|s| target.clean_update(s, self.blocks.version))
                    .then_some(changes::Observation { watch, state })
            });
            batch.push(Install {
                index: batch.len(),
                seq,
                remote,
                target,
                observed,
            });
            if !independent || (batch.len() == width && page_len > width) {
                self.install_batch(&mut batch, None, deferred, run).await?;
                paths = Paths::default();
            }
        }
        // ID lookups never exceed PAGE. Only a complete, independent page
        // of new files or clean updates has no move, exclusion or replay
        // to persist in finish_page before checkpointing.
        let plan = (page_len > PAGE
            && batch.len() == page_len
            && run.can_checkpoint(*deferred)
            && batch.iter().all(|job| job.observed.is_some()))
        .then(|| WindowPlan::new(&batch, paths, ahead));
        self.install_batch(&mut batch, plan, deferred, run).await?;
        self.finish_page(&mut run.replay).await?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_contiguous_groups_advance_before_a_sequence_shared_by_two_groups() {
        // One sequence owns rows on both sides of the second boundary.
        let mut groups = Prefixes::new((1..=250).map(|seq| if seq == 201 { 200 } else { seq }));
        for i in (1..250).rev() {
            assert_eq!(groups.applied(i), None);
        }
        assert_eq!(groups.applied(0), Some(199));
    }

    #[test]
    fn an_unfinished_tail_never_publishes_an_incomplete_group() {
        let mut groups = Prefixes::new(1..=150);
        for i in 0..150 {
            assert_eq!(groups.applied(i), (i == 99).then_some(99));
        }
    }
}
