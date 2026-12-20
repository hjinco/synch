use super::{intent::Publication, *};
use crate::{application::pull::PullStore, pull::PathFilter};

impl<H: Host, T: Tables<Error: Into<H::Error>>, S: PullStore<Error = H::Error>> Queue<'_, H, T, S> {
    pub(in crate::application::blocks) async fn push(
        &self,
        priority: Vec<String>,
        should_yield: impl Fn() -> bool,
    ) -> Result<PushResult, H::Error> {
        self.blocks
            .guarded(self.push_inner(priority, should_yield))
            .await
    }

    async fn push_inner(
        &self,
        priority: Vec<String>,
        should_yield: impl Fn() -> bool,
    ) -> Result<PushResult, H::Error> {
        self.check()?;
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
        let mut priority = priority.into_iter();
        let mut size_blocks = false;
        'drain: loop {
            self.check()?;
            if should_yield() {
                result.has_more = true;
                break;
            }
            let mut lookups: Vec<_> = priority.by_ref().take(PAGE).map(Lookup::Id).collect();
            let regular = lookups.is_empty();
            if regular {
                let exclude = skip.iter().cloned().collect();
                lookups.push(if size_blocks {
                    Lookup::SizeBlocked {
                        limit: PAGE as u32,
                        exclude,
                    }
                } else {
                    Lookup::Pending {
                        limit: Some(PAGE as u32),
                        exclude,
                    }
                });
            }
            let Some(edits) = self.pending(&lookups, &mut skip, &mut claims).await? else {
                if regular {
                    if size_blocks {
                        break;
                    }
                    size_blocks = true;
                }
                continue;
            };
            if should_yield() {
                result.has_more = true;
                break;
            }
            let mut heads = self.legacy_heads(&edits, cursor).await?;
            let width = self.width();
            let mut edits = edits.iter().peekable();
            let stop = std::cell::Cell::new(false);
            while edits.peek().is_some() {
                let mut paths = Paths::default();
                let active = FuturesUnordered::new();
                while active.len() < width
                    && let Some(&state) = edits.peek()
                {
                    let p = state.dirty.as_ref().unwrap();
                    let path = state.local.as_ref().and_then(|l| l.path.as_deref());
                    let independent = p.op == Operation::Upsert
                        && path.is_some_and(|name| {
                            state.base.path.as_deref().is_none_or(|base| base == name)
                                && paths.add(name)
                        });
                    if !independent && !active.is_empty() {
                        break;
                    }
                    self.check()?;
                    if should_yield() {
                        result.has_more = true;
                        stop.set(true);
                        break;
                    }
                    edits.next();
                    progress.total_entries += 1;
                    (self.report)(progress)?;
                    let head = heads.remove(&p.entry_id);
                    let stop = &stop;
                    let should_yield = &should_yield;
                    active.push(async move {
                        // Enqueuing a future does not start it. A peer may
                        // have already reported a quota or stale-base stop.
                        if stop.get() || width > 1 && should_yield() {
                            stop.set(true);
                            return (p, None);
                        }
                        (p, Some(self.publish(state, p, head, !regular).await))
                    });
                    if !independent {
                        break;
                    }
                }
                // Join already admitted work after a soft stop. Only an
                // authenticated contiguous prefix can advance the cursor.
                self.join_batch(&stop, active, async |(p, completed)| {
                    self.check()?;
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
                            result.has_more |= store::by_id(self.blocks.tables, &p.entry_id)
                                .await
                                .map_err(Into::into)?
                                .is_some_and(|r| r.has_pending());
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
                    // An edit during acknowledgement may have queued another revision.
                    if store::by_id(self.blocks.tables, p.entry_id.clone())
                        .await
                        .map_err(Into::into)?
                        .is_some_and(|r| r.has_pending())
                    {
                        result.has_more = true;
                    } else {
                        // Only unresolved entries must be excluded from subsequent pages.
                        skip.remove(&p.entry_id);
                    }
                    Ok(())
                })
                .await?;
                if stop.get() {
                    break 'drain;
                }
            }
        }
        self.checkpoint(cursor, checkpoint.cursor()).await?;
        result.cursor = checkpoint.highest();
        result.should_pull_after_push |= checkpoint.needs_pull();
        result.mutations_pushed = progress.completed_entries;
        result.files_created_or_updated = progress.completed_entries - result.files_deleted;
        progress.total_known = !result.has_more;
        (self.report)(progress)?;
        Ok(result)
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
            if skip.insert(state.entry_id.clone())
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
            // Some old size warnings predate portable path checks. They
            // cannot authorize a write or stop a later eligible entry.
            let incompatible = pending.blocked.is_some()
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
                    self.blocks.upload_cost(path, length)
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
