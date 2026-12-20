use super::{listing::SnapshotRevisions, service::Work, *};
use std::collections::{HashMap, HashSet, VecDeque};

const RECOVERY_BATCH_SIZE: usize = 100;

struct RecoverySnapshot {
    cursor: u64,
    target: Option<u64>,
    revisions: SnapshotRevisions,
    manifest: Vec<Entry>,
}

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
impl<I: Listing + Planning> PullService<'_, I> {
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
        target: Option<u64>,
        work: &mut Work,
        report: bool,
    ) -> Result<Vec<Entry>, I::Error> {
        let mut snapshot = RecoverySnapshot {
            cursor: self.io.cursor().await?,
            target,
            revisions: SnapshotRevisions::default(),
            manifest: Vec::new(),
        };
        let mut queue = VecDeque::from(unique(ids));
        let requested: HashSet<_> = queue.iter().cloned().collect();
        let mut queued = requested.clone();
        let mut required = HashMap::new();
        while !queue.is_empty() {
            let batch: Vec<_> = queue
                .drain(..queue.len().min(RECOVERY_BATCH_SIZE))
                .collect();
            let start = snapshot.manifest.len();
            self.load_recovery_batch(&batch, &mut snapshot, work, report)
                .await?;
            for item in &snapshot.manifest[start..] {
                if let Some((id, revision)) = self.required_owner(item).await? {
                    required.insert(id.clone(), revision);
                    if queued.insert(id.clone()) {
                        queue.push_back(id);
                    }
                }
            }
        }
        let RecoverySnapshot {
            revisions,
            mut manifest,
            ..
        } = snapshot;
        for (id, revision) in required {
            if revisions.revision(&id).is_none_or(|v| v < revision) {
                return Err(I::invalid(&format!(
                    "Recovery could not load the current path owner {id}."
                )));
            }
        }
        self.mark_recovery_context(&mut manifest, &requested)
            .await?;
        manifest.sort_by(|a, b| {
            a.state
                .updated_seq
                .cmp(&b.state.updated_seq)
                .then_with(|| a.id().encode_utf16().cmp(b.id().encode_utf16()))
        });
        Ok(manifest)
    }

    async fn load_recovery_batch(
        &self,
        batch: &[String],
        snapshot: &mut RecoverySnapshot,
        work: &mut Work,
        report: bool,
    ) -> Result<(), I::Error> {
        let wanted: HashSet<_> = batch.iter().map(String::as_str).collect();
        let mut remaining = wanted.len();
        let mut after = None;
        while remaining > 0 {
            let page = self
                .list(&Request {
                    since_cursor: 0,
                    target_cursor: snapshot.target,
                    after: after.clone(),
                    limit: RECOVERY_BATCH_SIZE,
                    entry_ids: Some(batch.to_vec()),
                })
                .await?;
            if page.target_cursor < snapshot.cursor {
                return Err(self.io.behind());
            }
            if snapshot.target.is_some_and(|t| t != page.target_cursor) {
                return Err(I::invalid(
                    "Entry-state pagination changed its target cursor.",
                ));
            }
            snapshot.target = Some(page.target_cursor);
            if page.has_more && !advances(&after, &page.next_after) {
                return Err(I::invalid("Entry-state pagination did not advance."));
            }
            // Older servers may ignore the requested IDs. Never decrypt unrelated rows.
            let states = page
                .entries
                .into_iter()
                .filter(|state| wanted.contains(state.entry_id.as_str()));
            let items = self.decode(&mut snapshot.revisions, states).await?;
            remaining -= items.len();
            work.registered.extend(items.iter().map(Entry::key));
            snapshot.manifest.extend(items);
            if report {
                work.report(self.io).await?
            }
            if !page.has_more {
                break;
            }
            after = page.next_after;
        }
        Ok(())
    }

    async fn required_owner(&self, item: &Entry) -> Result<Option<(String, u64)>, I::Error> {
        let io = self.io;
        let path = &item.metadata.path;
        if item.state.deleted || io.excluded(path).await? || !io.allowed(path, false)? {
            return Ok(None);
        }
        if io
            .entry(item.id())
            .await?
            .and_then(|r| r.revision)
            .is_some_and(|v| v > item.state.revision)
        {
            return Ok(None);
        }
        let Some(owner) = io
            .owner(path)
            .await?
            .filter(|row| row.entry_id != item.id())
        else {
            return Ok(None);
        };
        Ok(owner
            .revision
            .filter(|v| *v > 0)
            .map(|revision| (owner.entry_id, revision)))
    }

    // An unchanged owner supplies context only. A pending edit on a changed
    // owner must settle before we can recover the requested files.
    async fn mark_recovery_context(
        &self,
        manifest: &mut [Entry],
        requested: &HashSet<String>,
    ) -> Result<(), I::Error> {
        let io = self.io;
        let mut waiting = vec![];
        for item in manifest {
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
        Ok(())
    }
}
