mod prepare;
use super::{selection::Replay, *};
use crate::{application::pull::PullStore, coordinator::Watch, pull::SelectionStore};
use futures_util::future::{Either, select};
use prepare::Live;
use std::collections::BTreeMap;

struct Pull {
    target: Option<u64>,
    replay: Replay,
    progress: Progress,
    // Only IDs and lower bounds survive the bounded local lookup.
    installs: BTreeMap<String, u64>,
    install_gap: Option<u64>,
    checkpoint: u64,
    paused: bool,
}

struct Install {
    seq: u64,
    remote: Remote,
    target: Target,
    absent: Option<Watch>,
}

impl<H: Host, T: Tables<Error: Into<H::Error>>, S: PullStore<Error = H::Error>> Queue<'_, H, T, S> {
    pub(in crate::application::blocks) async fn pull(
        &self,
        ids: Option<Vec<String>>,
    ) -> Result<(), H::Error> {
        self.blocks.guarded(self.pull_inner(ids)).await
    }

    async fn pull_inner(&self, ids: Option<Vec<String>>) -> Result<(), H::Error> {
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
        } else {
            let deferred = self.pages(cursor, None, &mut run).await?;
            if run.paused {
                return Ok(());
            }
            self.replay_installs(cursor, &mut run).await?;
            let deferred = deferred.into_iter().chain(run.install_gap).min();
            if !run.replay.missing.is_empty() {
                return Err(H::invalid("Missing deferred file in v3 snapshot"));
            }
            self.checkpoint(
                run.checkpoint,
                crate::checkpoint::pull(run.checkpoint, None, deferred, run.target),
            )
            .await?;
            self.remember(run.replay.pending());
            if self.read_only && (deferred.is_some() || run.replay.pending()) {
                return Err(H::invalid(
                    "Pull incomplete. Some files could not be applied.",
                ));
            }
        }
        run.progress.total_known = true;
        (self.report)(run.progress)
    }

    async fn pending_installs(&self) -> Result<BTreeMap<String, u64>, H::Error> {
        let mut installs = BTreeMap::new();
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
                after.clone_from(&row.entry_id);
                installs.insert(row.entry_id, row.remote_revision);
            }
            if count < PAGE {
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
            // Completions can arrive out of order. Keep the earliest gap.
            *deferred = Some(deferred.map_or(seq, |first| first.min(seq)));
            return Ok(());
        }
        run.replay.applied(entry);
        run.progress.total_entries += 1;
        run.progress.completed_entries += 1;
        (self.report)(run.progress)
    }

    async fn install_batch(
        &self,
        batch: &mut Vec<Install>,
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
            let result = self.apply_file(job.remote, job.target, job.absent).await;
            Some((id, job.seq, result))
        };
        self.run_window(
            &stop,
            None,
            std::mem::take(batch).into(),
            start,
            async |event| {
                if let Window::Finished(Some((entry, seq, result))) = event {
                    self.applied(entry, seq, result, deferred, run)?;
                }
                Ok(())
            },
        )
        .await
    }

    async fn pages(
        &self,
        cursor: u64,
        ids: Option<Vec<String>>,
        run: &mut Pull,
    ) -> Result<Option<u64>, H::Error> {
        let mut deferred = None;
        let mut request = Request {
            since_cursor: if ids.is_some() { 0 } else { cursor },
            target_cursor: run.target,
            after: None,
            limit: PAGE,
            entry_ids: ids,
        };
        let mut seen = HashSet::new();
        let mut page = self.list(&request, cursor).await?;
        loop {
            if page.entries.iter().any(|item| !seen.insert(item.entry_id)) {
                return Err(H::invalid("Repeated entry in v3 snapshot"));
            }
            run.target = Some(page.target_cursor);
            if request.entry_ids.is_none()
                && request.after.is_none()
                && !run.replay.missing.is_empty()
            {
                self.replay_older(cursor, &page, run).await?;
            }
            let Some(after) = page.next_after else {
                self.apply_page(page.entries, &mut deferred, run).await?;
                return Ok(deferred);
            };
            let prefix = after.updated_seq - 1;
            request.target_cursor = run.target;
            request.after = Some(after);

            // Overlap one metadata request with the current installs. Never
            // apply future rows (or propagate their error) before this page
            // settles. Dropping the lookup must not delay a foreground save.
            let mut listing = std::pin::pin!(self.list(&request, cursor));
            let prefetched = {
                let apply = Box::pin(self.apply_page(page.entries, &mut deferred, run));
                if request.entry_ids.is_some()
                    || self.schedule.is_some_and(|s| s.borrow().has_saves())
                {
                    apply.await?;
                    None
                } else {
                    match select(apply, listing.as_mut()).await {
                        Either::Left((result, _)) => {
                            result?;
                            None
                        }
                        Either::Right((next, applying)) => {
                            applying.await?;
                            Some(next)
                        }
                    }
                }
            };
            // A sequence can span pages. Persist only the fully installed
            // prefix before that sequence. Keep the live snapshot's original
            // since/target pair and do not complete selection replay here.
            if request.entry_ids.is_none()
                && prefix > run.checkpoint
                && deferred.is_none()
                && run.install_gap.is_none()
                && run.installs.is_empty()
                && run.replay.missing.is_empty()
                && !run.replay.pending()
            {
                self.checkpoint(run.checkpoint, prefix).await?;
                run.checkpoint = prefix;
                if self
                    .schedule
                    .is_some_and(|s| s.borrow_mut().pause_for_saves())
                {
                    run.paused = true;
                    return Ok(None);
                }
            }
            page = match prefetched {
                Some(next) => next?,
                None => listing.await?,
            };
        }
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
        if self.store.deferred() {
            run.replay.begin(self, &entries).await?;
            self.check()?;
        }
        let width = self.group_limit();
        let mut prepared = self.prepare_page(&entries).await?.into_iter();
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
            // Resolve path changes in listing order. Only independent
            // content installs can pass an unfinished download.
            if item.deleted {
                self.install_batch(&mut batch, deferred, run).await?;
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
                absent,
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
                && let Some(row) = record.as_ref().filter(|r| r.dirty)
            {
                self.install_batch(&mut batch, deferred, run).await?;
                paths = Paths::default();
                let recovered = Box::pin(self.reconcile_dispatch(
                    row,
                    &target.row,
                    &remote.encrypted_metadata,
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
                self.install_batch(&mut batch, deferred, run).await?;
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
            let independent = width > 1
                && record.is_none_or(|row| {
                    !row.dirty && row.base_path.as_deref() == Some(target.path.as_str())
                });
            if !independent || batch.len() >= width || !paths.add(&target.path) {
                self.install_batch(&mut batch, deferred, run).await?;
                paths = Paths::default();
                paths.add(&target.path);
            }
            batch.push(Install {
                seq,
                remote,
                target,
                absent,
            });
            if !independent || batch.len() == width {
                self.install_batch(&mut batch, deferred, run).await?;
                paths = Paths::default();
            }
        }
        self.install_batch(&mut batch, deferred, run).await?;
        self.finish_page(&mut run.replay).await?;
        Ok(())
    }
}
