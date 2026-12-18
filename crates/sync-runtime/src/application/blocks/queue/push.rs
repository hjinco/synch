use super::*;

impl<H: Host, T: Tables<Error: Into<H::Error>>, S: SessionStore<Error = H::Error>>
    Queue<'_, H, T, S>
{
    pub(in crate::application::blocks) async fn push(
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
        let mut priority = priority.into_iter();
        'drain: loop {
            self.check()?;
            if should_yield() {
                result.has_more = true;
                break;
            }
            let lookups: Vec<_> = priority.by_ref().take(PAGE).map(Lookup::Id).collect();
            let regular = lookups.is_empty();
            let Some(edits) = self.pending(lookups, &mut skip).await? else {
                if regular {
                    break;
                }
                continue;
            };
            if should_yield() {
                result.has_more = true;
                break;
            }
            let bases = self.legacy_bases(&edits, cursor).await?;
            for state in edits {
                let p = state.dirty.as_ref().unwrap();
                self.check()?;
                if should_yield() {
                    result.has_more = true;
                    break 'drain;
                }
                progress.total_entries += 1;
                (self.report)(progress)?;
                let seq = match self.publish(&state, p, bases.get(&p.entry_id)).await {
                    Ok(seq) => seq,
                    // The live file may have outgrown its queued size.
                    Err(e) if self.blocks.host.deferred_snapshot(&e) => None,
                    Err(e) => match H::server_code(&e).as_deref() {
                        Some("stale_revision") => {
                            result.stale_mutations.push(Stale {
                                entry_id: p.entry_id.clone(),
                                base_revision: p.base_revision,
                            });
                            result.should_pull_after_push = true;
                            break 'drain;
                        }
                        Some("quota_exceeded") => {
                            result.stop_reason = Some(StopReason::StorageQuotaExceeded);
                            break 'drain;
                        }
                        _ => return Err(e),
                    },
                };
                let Some(seq) = seq else {
                    progress.total_entries -= 1;
                    continue;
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

    // None means the page is exhausted. A page of deferred edits can be
    // empty after filtering while later pages still contain eligible work.
    async fn pending(
        &self,
        lookups: Vec<Lookup>,
        skip: &mut HashSet<String>,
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
            if marked {
                continue;
            }
            let pending = state.dirty.as_ref().unwrap();
            if pending.op == Operation::Upsert {
                let length = if let Some(info) = &pending.v3 {
                    info.length
                        .ok_or_else(|| H::invalid("Missing upload length"))?
                } else {
                    let Some(size) = state
                        .local
                        .as_ref()
                        .and_then(|l| l.local_size)
                        .filter(|n| crate::is_safe_size(*n))
                    else {
                        continue;
                    };
                    size as u64
                };
                // Leave the original intent in the store. The skip set lets
                // this drain continue to later pages without retrying it.
                let path = state
                    .local
                    .as_ref()
                    .and_then(|l| l.path.as_deref())
                    .unwrap_or_default();
                if self.blocks.upload_cost(path, length).is_none() {
                    continue;
                }
            }
            ready.push(state);
        }
        Ok(Some(ready))
    }
}
