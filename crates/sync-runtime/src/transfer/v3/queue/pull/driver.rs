//! Consume authenticated heads in listing order. Pending rows, tombstones
//! and path changes are barriers to the streaming content installer.
use super::*;
use sync_core::planner::pull::{Listed as Kind, Open};

struct Batch {
    jobs: Vec<Install>,
    paths: Installs,
    policy: plan::Batch,
}

impl<H: Host, T: Tables<Error: Into<H::Error>>, S: PullStore<Error = H::Error>> Queue<'_, H, T, S> {
    async fn flush_installs(
        &self,
        batch: &mut Batch,
        deferred: &mut Option<u64>,
        run: &mut Pull,
    ) -> Result<(), H::Error> {
        self.install_batch(&mut batch.jobs, None, deferred, run)
            .await?;
        batch.paths = Installs::default();
        Ok(())
    }

    // Completing earlier installs can run a callback which postpones the
    // next entry without changing its store preimage.
    async fn ready_after_flush(
        &self,
        entry: Id,
        seq: u64,
        batch: &mut Batch,
        deferred: &mut Option<u64>,
        run: &mut Pull,
    ) -> Result<bool, H::Error> {
        self.flush_installs(batch, deferred, run).await?;
        self.check()?;
        if self.blocks.coordinator.recovery_pending(&entry.to_string()) {
            self.applied(entry, seq, Ok(false), deferred, run)?;
            return Ok(false);
        }
        Ok(true)
    }

    pub(super) async fn apply_page_inner(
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

        let mut batch = Batch {
            jobs: Vec::new(),
            paths: Installs::default(),
            policy: plan::Batch::new(page_len, prepared.len(), || self.group_limit()),
        };
        for item in entries {
            let seq = item.updated_seq;
            let Some((remote, live)) = self
                .resolve_head(item, prepared.next(), &mut batch, deferred, run)
                .await?
            else {
                continue;
            };
            let flush = self
                .stage_live(remote, live, seq, &mut batch, deferred, run)
                .await?;
            if flush {
                self.flush_installs(&mut batch, deferred, run).await?;
            }
        }
        // ID lookups never exceed PAGE. Only a complete, independent page
        // of new files or clean updates has no move, exclusion or replay
        // to persist in finish_page before checkpointing.
        let plan = batch
            .policy
            .can_stream(
                batch.jobs.len(),
                batch.jobs.iter().all(|job| job.observed.is_some()),
                run.can_checkpoint(*deferred),
            )
            .then(|| WindowPlan::new(&batch.jobs, batch.paths, ahead));
        self.install_batch(&mut batch.jobs, plan, deferred, run)
            .await?;
        self.finish_page(&mut run.replay).await?;
        Ok(())
    }

    // Finish tombstones, recovery checks and legacy lookups before entering
    // the live installer. Their futures must not share its worker call stack.
    async fn resolve_head(
        &self,
        item: Listed,
        plan: Option<prepare::Prepared<H::Error>>,
        batch: &mut Batch,
        deferred: &mut Option<u64>,
        run: &mut Pull,
    ) -> Result<Option<(Remote, Live)>, H::Error> {
        self.check()?;
        let seq = item.updated_seq;
        let entry = item.entry_id;
        let key = entry.to_string();
        let head = if item.deleted {
            Kind::Deleted
        } else if item.root_cipher_bytes.is_none()
            && matches!(item.content_ref, Some(ContentRef::WholeV2(_)))
        {
            Kind::UnpricedWhole
        } else {
            Kind::Live
        };
        // A marker can be retired only after the displaced edit is safe.
        // Recheck the recovery fence after the asynchronous claim repair.
        let mut claim = self.schedule.and_then(|_| run.replay.marker(entry));
        loop {
            let recovery = self.blocks.coordinator.recovery_pending(&key);
            match run
                .stream
                .open(&key, item.revision, head, recovery, claim.is_some())
            {
                Open::Stale => return Err(H::invalid("Stale installation revision")),
                Open::Defer => {
                    self.applied(entry, seq, Ok(false), deferred, run)?;
                    return Ok(None);
                }
                Open::ResumeClaim => {
                    if !self
                        .resume_claim(entry, &claim.take().unwrap().path)
                        .await?
                    {
                        self.applied(entry, seq, Ok(false), deferred, run)?;
                        return Ok(None);
                    }
                    self.check()?;
                }
                Open::Delete => {
                    if !self
                        .ready_after_flush(entry, seq, batch, deferred, run)
                        .await?
                    {
                        return Ok(None);
                    }
                    let result = self.apply_tombstone(item, &mut run.replay, false).await;
                    self.applied(entry, seq, result, deferred, run)?;
                    return Ok(None);
                }
                // A legacy root can predate the size catalog. Never issue
                // an unpriced GET or skip the sequence unless excluded.
                Open::InspectExclusion => {
                    let revision = item.revision();
                    let opened = self
                        .blocks
                        .open_metadata(revision, None, &item.encrypted_metadata)
                        .await?;
                    let skipped = if let Some(opened) = opened
                        && opened.meta.content_key_version == Some(self.blocks.version)
                    {
                        let record = store::by_id(self.blocks.tables, entry.to_string())
                            .await
                            .map_err(Into::into)?;
                        self.skip_excluded(
                            &mut run.replay,
                            revision,
                            &opened.meta.path,
                            record.as_ref(),
                        )
                        .await?
                    } else {
                        false
                    };
                    self.applied(entry, seq, Ok(skipped), deferred, run)?;
                    return Ok(None);
                }
                Open::Authenticate => break,
            }
        }
        let remote = item.live().ok_or_else(|| H::invalid("Missing live root"))?;

        let Some(live) = self.live_file(&remote, plan).await? else {
            self.applied(entry, seq, Ok(false), deferred, run)?;
            return Ok(None);
        };
        Ok(Some((remote, live)))
    }

    // Return the flush decision to the page owner so the current file's
    // conflict resolution runs after its planning future has been dropped.
    async fn stage_live(
        &self,
        remote: Remote,
        live: Live,
        seq: u64,
        batch: &mut Batch,
        deferred: &mut Option<u64>,
        run: &mut Pull,
    ) -> Result<bool, H::Error> {
        let Live {
            target,
            record,
            watch,
        } = live;
        let entry = remote.entry_id;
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
            return Ok(false);
        }
        if !self.read_only
            && let Some(row) = record
                .as_ref()
                .filter(|r| r.is_dirty() || r.has_pending_install())
        {
            if !self
                .ready_after_flush(entry, seq, batch, deferred, run)
                .await?
            {
                return Ok(false);
            }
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
                return Ok(false);
            }
        }
        let config = self.blocks.host.config_path(&target.path)?;
        let live = live_plan(
            record.as_ref(),
            &target.path,
            config == rules::ConfigPath::Enabled,
            || self.blocks.host.supports_capture_restore(),
        );
        if let Some(delayed) = &mut run.replay.delayed
            && live.check_delayed_owner()
            && let Some(owner) = store::entry_id_for_path(self.blocks.tables, target.path.clone())
                .await
                .map_err(Into::into)?
            && run.replay.missing.contains(&owner)
        {
            run.replay.missing.insert(entry.to_string());
            delayed.push((seq, entry.to_string()));
            return Ok(false);
        }
        let command = if config == rules::ConfigPath::Ordinary
            && self.blocks.host.supports_capture_restore()
            && record
                .as_ref()
                .is_some_and(|r| rotation::successor_source(r, &target.row).is_some())
        {
            Command::Rename
        } else {
            live.command(batch.policy.width)
        };
        let independent = match command {
            Command::InstallConfig => {
                if !self
                    .ready_after_flush(entry, seq, batch, deferred, run)
                    .await?
                {
                    return Ok(false);
                }
                let result = self
                    .install_config(&remote, target, config::Mode::Pull)
                    .await;
                self.applied(entry, seq, result, deferred, run)?;
                return Ok(false);
            }
            Command::Rename => {
                let record = record
                    .as_ref()
                    .ok_or_else(|| H::invalid("Missing rename source"))?;
                if !self
                    .ready_after_flush(entry, seq, batch, deferred, run)
                    .await?
                {
                    return Ok(false);
                }
                Box::pin(self.apply_rename(remote, target, record, seq, deferred, run)).await?;
                return Ok(false);
            }
            Command::Install { independent } => independent,
        };
        if !independent
            || batch.jobs.len() >= batch.policy.width
            || !target.reserve_install(&mut batch.paths)
        {
            self.flush_installs(batch, deferred, run).await?;
            if !target.reserve_install(&mut batch.paths) {
                return Err(H::invalid("Invalid install window"));
            }
        }
        let observed = watch.filter(|_| independent).and_then(|watch| {
            let state = record.map(|row| Box::new(row.state()));
            state
                .as_ref()
                .is_none_or(|s| target.clean_update(s, self.blocks.version))
                .then_some(changes::Observation { watch, state })
        });
        batch.jobs.push(Install {
            index: batch.jobs.len(),
            seq,
            remote,
            target,
            observed,
        });
        Ok(batch.policy.flush(batch.jobs.len(), independent))
    }
}

fn live_plan(
    record: Option<&store::Record>,
    target: &str,
    managed: bool,
    capture: impl FnOnce() -> bool,
) -> plan::Live {
    let base = match record.map(|r| r.base_path.as_deref()) {
        None => Base::New,
        Some(None) => Base::Uninstalled,
        Some(Some(path)) if path == target => Base::SamePath,
        Some(Some(_)) => Base::Moved,
    };
    plan::Live {
        base,
        managed,
        pending: record.is_some_and(|row| row.is_dirty() || row.has_pending_install()),
        capture_source: base == Base::Moved
            && capture()
            && record.is_some_and(|r| r.base_v3.is_some() && r.local_path == r.base_path),
    }
}
