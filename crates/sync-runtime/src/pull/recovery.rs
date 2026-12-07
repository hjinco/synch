use super::{
    service::{SnapshotRevisions, Work},
    *,
};
use std::collections::{HashMap, HashSet, VecDeque};

fn advances(after: &Option<After>, next: &Option<After>) -> bool {
    next.as_ref().is_some_and(|n| {
        after.as_ref().is_none_or(|a| {
            n.updated_seq > a.updated_seq
                || (n.updated_seq == a.updated_seq
                    && n.entry_id
                        .encode_utf16()
                        .cmp(a.entry_id.encode_utf16())
                        .is_gt())
        })
    })
}
impl<I: Listing> PullService<'_, I> {
    pub(super) async fn include(
        &self,
        included: &[String],
        window: &mut Vec<Entry>,
        target: u64,
        work: &mut Work,
    ) -> Result<(), I::Error> {
        let mut seen = SnapshotRevisions::default();
        for item in window.iter() {
            seen.insert(&item.state).map_err(I::invalid)?;
        }
        let missing: Vec<_> = included
            .iter()
            .filter(|id| seen.revision(id).is_none())
            .cloned()
            .collect();
        if missing.is_empty() {
            return Ok(());
        }
        for item in self
            .recovery(missing.clone(), Some(target), work, false)
            .await?
        {
            if seen.insert(&item.state).map_err(I::invalid)? {
                window.push(item)
            }
        }
        if missing.iter().any(|id| seen.revision(id).is_none()) {
            return Err(I::invalid(
                "A deferred file changed during recovery. Retry with a fresh snapshot.",
            ));
        }
        window.sort_by_key(|e| e.state.updated_seq);
        Ok(())
    }

    // Resolve the entire ownership graph at one server snapshot before writing.
    pub(super) async fn recovery(
        &self,
        ids: Vec<String>,
        mut target: Option<u64>,
        work: &mut Work,
        report: bool,
    ) -> Result<Vec<Entry>, I::Error> {
        let io = self.io;
        let cursor = io.cursor().await?;
        let mut queue = VecDeque::from(unique(ids));
        let requested: HashSet<_> = queue.iter().cloned().collect();
        let mut queued = requested.clone();
        let mut manifest = vec![];
        let mut revisions = SnapshotRevisions::default();
        let mut required = HashMap::new();
        while !queue.is_empty() {
            let batch: Vec<_> = queue.drain(..queue.len().min(100)).collect();
            let wanted: HashSet<_> = batch.iter().map(String::as_str).collect();
            let mut remaining = wanted.len();
            let mut after = None;
            let start = manifest.len();
            while remaining > 0 {
                let page = io
                    .list(&Request {
                        since_cursor: 0,
                        target_cursor: target,
                        after: after.clone(),
                        limit: 100,
                        entry_ids: Some(batch.clone()),
                    })
                    .await?;
                if page.target_cursor < cursor {
                    return Err(io.behind());
                }
                if target.is_some_and(|t| t != page.target_cursor) {
                    return Err(I::invalid(
                        "Entry-state pagination changed its target cursor.",
                    ));
                }
                target = Some(page.target_cursor);
                if page.has_more && !advances(&after, &page.next_after) {
                    return Err(I::invalid("Entry-state pagination did not advance."));
                }
                // Older servers may ignore the requested IDs. Never decrypt unrelated rows.
                let mut states = vec![];
                for state in page.entries {
                    if wanted.contains(state.entry_id.as_str())
                        && revisions.insert(&state).map_err(I::invalid)?
                    {
                        remaining -= 1;
                        states.push(state);
                    }
                }
                let items = self.decode(states).await?;
                work.registered.extend(items.iter().map(Entry::key));
                manifest.extend(items);
                if report {
                    work.report(io).await?
                }
                if !page.has_more {
                    break;
                }
                after = page.next_after;
            }
            for item in &manifest[start..] {
                let path = &item.metadata.path;
                if item.state.deleted || io.excluded(path).await? || !io.allowed(path, false)? {
                    continue;
                }
                if io
                    .entry(item.id())
                    .await?
                    .and_then(|r| r.revision)
                    .is_some_and(|v| v > item.state.revision)
                {
                    continue;
                }
                if let Some(owner) = io.owner(path).await?
                    && owner.entry_id != item.id()
                    && let Some(rev) = owner.revision.filter(|v| *v > 0)
                {
                    required.insert(owner.entry_id.clone(), rev);
                    if queued.insert(owner.entry_id.clone()) {
                        queue.push_back(owner.entry_id)
                    }
                }
            }
        }
        for (id, revision) in required {
            if revisions.revision(&id).is_none_or(|v| v < revision) {
                return Err(I::invalid(&format!(
                    "Recovery could not load the current path owner {id}."
                )));
            }
        }
        let mut waiting = vec![];
        for item in &mut manifest {
            if requested.contains(item.id()) {
                continue;
            }
            let Some(remote) = io
                .remote(item.id())
                .await?
                .filter(|r| r.revision == Some(item.state.revision))
            else {
                continue;
            };
            let pending = io.dirty(item.id()).await?;
            if pending
                .as_ref()
                .is_some_and(|p| p.base_revision < item.state.revision)
            {
                continue;
            }
            let existing = io.entry(item.id()).await?;
            item.context_only = !item.state.deleted
                && remote.path.as_ref() == Some(&item.metadata.path)
                && existing.and_then(|r| r.path) == remote.path;
            if pending.is_some() && !item.context_only {
                waiting.push(item.id().to_owned())
            }
        }
        if !waiting.is_empty() {
            return Err(io.waiting(&waiting));
        }
        manifest.sort_by(|a, b| {
            a.state
                .updated_seq
                .cmp(&b.state.updated_seq)
                .then_with(|| a.id().encode_utf16().cmp(b.id().encode_utf16()))
        });
        Ok(manifest)
    }
}

/// Replay one intent at a time. The store cannot know payload sizes before
/// reading the ciphertext, so each replay takes an exclusive reservation.
pub async fn recover_pending_writes<J: Journal>(io: &J) -> Result<(), J::Error> {
    io.restore_files().await?;
    for id in io.intents().await? {
        io.replay(&id).await?
    }
    Ok(())
}
