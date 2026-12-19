use super::{intent::Publication, *};
use crate::{application::pull::PullStore, pull::PathFilter};
use futures_util::{StreamExt, stream::FuturesUnordered};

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
        'drain: loop {
            self.check()?;
            if should_yield() {
                result.has_more = true;
                break;
            }
            let lookups: Vec<_> = priority.by_ref().take(PAGE).map(Lookup::Id).collect();
            let regular = lookups.is_empty();
            let Some(edits) = self.pending(lookups, &mut skip, &mut claims).await? else {
                if regular {
                    break;
                }
                continue;
            };
            if should_yield() {
                result.has_more = true;
                break;
            }
            let mut heads = self.legacy_heads(&edits, cursor).await?;
            let mut edits = edits.iter().peekable();
            let stop = std::cell::Cell::new(false);
            while edits.peek().is_some() {
                let mut paths = Paths::default();
                let mut active = FuturesUnordered::new();
                while active.len() < self.width()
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
                        if stop.get() || self.width() > 1 && should_yield() {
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
                while let Some((p, completed)) = active.next().await {
                    self.check()?;
                    let Some(completed) = completed else {
                        result.has_more = true;
                        progress.total_entries -= 1;
                        continue;
                    };
                    let seq = match completed {
                        Ok(Publication::Sent(seq)) => seq,
                        Ok(Publication::Recovered) => {
                            // An old acknowledgement isn't a new write.
                            progress.total_entries -= 1;
                            result.has_more |= store::by_id(self.blocks.tables, &p.entry_id)
                                .await
                                .map_err(Into::into)?
                                .is_some_and(|r| r.has_pending());
                            continue;
                        }
                        Ok(Publication::Deferred) => {
                            progress.total_entries -= 1;
                            continue;
                        }
                        Err(e) if self.blocks.host.deferred_snapshot(&e) || H::journal_full(&e) => {
                            progress.total_entries -= 1;
                            continue;
                        }
                        Err(e) => match H::server_code(&e).as_deref() {
                            Some("stale_revision") => {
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
                                continue;
                            }
                            Some("quota_exceeded") => {
                                result.stop_reason = Some(StopReason::StorageQuotaExceeded);
                                stop.set(true);
                                continue;
                            }
                            _ => return Err(e),
                        },
                    };
                    checkpoint.acknowledge(seq);
                    result.files_deleted += usize::from(p.op == Operation::Delete);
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
                }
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
        lookups: Vec<Lookup>,
        skip: &mut HashSet<String>,
        claims: &mut Option<HashSet<String>>,
    ) -> Result<Option<Vec<StateRow>>, H::Error> {
        let lookups = if lookups.is_empty() {
            vec![Lookup::Pending {
                limit: Some(PAGE as u32),
                exclude: skip.iter().cloned().collect(),
            }]
        } else {
            lookups
        };
        let rows = store::read_checked(self.blocks.tables, &lookups)
            .await
            .map_err(Into::into)?;
        let mut edits = Vec::new();
        for record in rows.into_iter().flatten() {
            let state = record.state();
            if state.dirty.as_ref().is_some_and(|p| p.blocked.is_none())
                && skip.insert(state.entry_id.clone())
            {
                edits.push(state);
            }
        }
        if edits.is_empty() {
            return Ok(None);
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
            if marked
                || self.blocks.coordinator.recovery_pending(&state.entry_id)
                || !state.keys_available(self.blocks.version)
                || self
                    .edit_excluded(local, state.base.path.as_deref())
                    .await?
            {
                continue;
            }
            let pending = state.dirty.as_ref().unwrap();
            if pending.op == Operation::Upsert {
                let Some(path) = local else { continue };
                // A protected v2 dispatch can describe a much older save.
                // Price the live source, never the pre-upgrade snapshot.
                let length = if let Some(info) = &pending.v3 {
                    info.length
                        .ok_or_else(|| H::invalid("Missing upload length"))?
                } else {
                    self.blocks.admit(path, true).await?;
                    let Some(size) = self.blocks.host.verification_size(path).await? else {
                        continue;
                    };
                    size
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
                if self.blocks.upload_cost(path, length).is_none() {
                    continue;
                }
            }
            ready.push(state);
        }
        Ok(Some(ready))
    }
}
