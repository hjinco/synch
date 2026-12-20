//! Restore only the selected tombstones. A fresh snapshot distinguishes an
//! uncommitted request from a lost acknowledgement, even on a new replica.
use super::*;
use crate::{history::Restored, pull::Request};
use std::collections::{HashMap, HashSet};

const LIMIT: usize = 100;
const STALE: &str = "The deleted file changed. Refresh the deleted files list.";
const OCCUPIED: &str = "Another file already uses this path.";

struct Pending {
    record: Record,
    path: String,
    key: String,
    intent: Intent,
    sealed: SealedRevision,
}

enum Plan {
    Send(Box<Pending>),
    Committed(Revision),
}

impl<H: Host, T: Tables<Error: Into<H::Error>>> Blocks<'_, H, T> {
    async fn restore_heads(
        &self,
        ids: Vec<String>,
        cursor: u64,
    ) -> Result<(u64, HashMap<String, queue::Listed>), H::Error> {
        let mut request = Request {
            since_cursor: 0,
            target_cursor: None,
            after: None,
            limit: LIMIT,
            entry_ids: Some(ids),
        };
        let heads = self
            .host
            .list(&request)
            .await?
            .restore_page(&mut request, cursor)
            .map_err(H::invalid)?;
        let target = request
            .target_cursor
            .ok_or_else(|| H::invalid("Missing restore snapshot"))?;
        Ok((
            target,
            heads
                .into_iter()
                .map(|h| (h.entry_id.to_string(), h))
                .collect(),
        ))
    }

    async fn plan_deleted(&self, entry: &Entry, head: queue::Listed) -> Result<Plan, H::Error> {
        let id = head.entry_id;
        let record = store::by_id(self.tables, &entry.entry_id)
            .await
            .map_err(Into::into)?
            .unwrap_or_else(|| Record::empty(entry.entry_id.clone()));
        if !record.state().keys_available(self.version) {
            return Err(H::invalid("Deleted file key is unavailable"));
        }
        if self.coordinator.recovery_pending(&entry.entry_id)
            || record.dirty
            || record.has_pending()
            || record.local_known && !record.local_deleted
        {
            return Err(H::invalid(
                "Sync local changes before restoring this deleted file.",
            ));
        }
        let base = entry.revision;
        // On a new replica an uninstalled file has no base to advance.
        // A later deletion supersedes its journal only when the user selects
        // that exact new tombstone. The old request is never rebased.
        let saved = Self::saved_restore(&record)?.filter(|intent| {
            !(record.base_revision == 0
                && !record.remote_known
                && !record.local_known
                && head.deleted
                && head.revision == base
                && intent.base < base)
        });
        if let Some(intent) = &saved {
            if intent.base != base
                || intent.op != Operation::Upsert
                || intent.content_ref.is_none()
                || !(1..base).contains(&intent.source)
            {
                return Err(H::invalid(STALE));
            }
            // Never publish a second revision to recover a missing reply.
            // A different live revision belongs to another change.
            if !head.deleted
                && head.revision == base + 1
                && head.content_ref == intent.content_ref
                && head.encrypted_metadata == intent.wire
            {
                let target = Revision {
                    entry_id: id,
                    revision: head.revision,
                    op: intent.op,
                    content_ref: intent.content_ref,
                };
                let (_, meta) = self.reopen_restore(target, &intent.wire).await?;
                self.admit(&meta.path, false).await?;
                return Ok(Plan::Committed(target));
            }
        }
        if !head.deleted
            || head.revision != base
            || record.base_revision != 0 && (!record.base_deleted || record.base_revision != base)
            || record.remote_known && (!record.remote_deleted || record.remote_revision != base)
        {
            return Err(H::invalid(STALE));
        }
        let deletion = Revision {
            entry_id: id,
            revision: base,
            op: Operation::Delete,
            content_ref: None,
        };
        let path = match self
            .revision_metadata(deletion, &head.encrypted_metadata)
            .await?
        {
            RevisionMetadata::Opened(meta) => meta.path,
            RevisionMetadata::Legacy => {
                self.legacy_deletion(
                    &entry.entry_id,
                    base,
                    head.blob_id.as_deref(),
                    &head.encrypted_metadata,
                )
                .await?
            }
            RevisionMetadata::Deferred => return Err(H::invalid("Deletion key is unavailable")),
        };
        self.admit(&path, true).await?;
        let target = |content_ref| Revision {
            entry_id: id,
            revision: base + 1,
            op: Operation::Upsert,
            content_ref,
        };
        let (intent, sealed) = match saved {
            Some(intent) if self.receipt_valid(intent.created_at) => {
                let (sealed, meta) = self
                    .reopen_restore(target(intent.content_ref), &intent.wire)
                    .await?;
                if meta.path != path {
                    return Err(H::invalid(STALE));
                }
                (intent, sealed)
            }
            previous => {
                let source = self
                    .find_version(
                        id,
                        |v| v.op == Operation::Upsert,
                        || self.check_generation(),
                    )
                    .await?
                    .ok_or_else(|| {
                        H::invalid("No restorable version exists for this deleted file.")
                    })?;
                if !(1..base).contains(&source.source_revision)
                    || !sync_platform::is_safe_size(source.captured_at)
                {
                    return Err(H::invalid(STALE));
                }
                let version = source.version_id.parse().map_err(H::invalid)?;
                if previous.is_some_and(|i| {
                    i.version != version
                        || i.source != source.source_revision
                        || i.content_ref != source.content_ref
                }) {
                    return Err(H::invalid(STALE));
                }
                let mut meta = self.restore_metadata(id, &path, &source).await?;
                // The user selected the last authenticated name. A v2 deletion
                // may include a rename that wasn't captured in the previous file.
                meta.path.clone_from(&path);
                self.seal_restore(
                    target(source.content_ref),
                    version,
                    source.source_revision,
                    &meta,
                )
                .await?
            }
        };
        Ok(Plan::Send(Box::new(Pending {
            record,
            key: rules::path_alias_key(&path),
            path,
            intent,
            sealed,
        })))
    }

    // A new replica may not know that another ID already occupies the name.
    // Inspect only metadata since its durable cursor. Keep at most one page
    // and the selected names, and leave the cursor to ordinary pull.
    async fn occupied_since(
        &self,
        cursor: u64,
        target: u64,
        pending: &[Pending],
    ) -> Result<HashSet<Id>, H::Error> {
        let mut occupied = HashSet::new();
        if cursor == target || pending.is_empty() {
            return Ok(occupied);
        }
        let mut request = Request {
            since_cursor: cursor,
            target_cursor: Some(target),
            after: None,
            limit: LIMIT,
            entry_ids: None,
        };
        loop {
            self.check_generation()?;
            let page = self
                .host
                .list(&request)
                .await?
                .restore_page(&mut request, cursor)
                .map_err(H::invalid)?;
            for head in page.into_iter().filter(|h| !h.deleted) {
                let unknown = || H::invalid("Sync changes before restoring deleted files.");
                let path = match head.content_ref {
                    Some(ContentRef::WholeV2(root)) => {
                        self.whole_metadata(
                            head.entry_id,
                            head.revision,
                            root,
                            &head.encrypted_metadata,
                        )
                        .await?
                        .ok_or_else(unknown)?
                        .path
                    }
                    Some(_) => {
                        let revision = Revision {
                            entry_id: head.entry_id,
                            revision: head.revision,
                            op: Operation::Upsert,
                            content_ref: head.content_ref,
                        };
                        let RevisionMetadata::Opened(meta) = self
                            .revision_metadata(revision, &head.encrypted_metadata)
                            .await?
                        else {
                            return Err(unknown());
                        };
                        meta.path
                    }
                    None => return Err(unknown()),
                };
                let key = rules::path_alias_key(&path);
                for item in pending {
                    if queue::Paths::overlap(&item.key, &key) {
                        occupied.insert(item.sealed.revision().entry_id);
                    }
                }
            }
            if request.after.is_none() {
                return Ok(occupied);
            }
        }
    }

    async fn journal_deleted(&self, pending: &mut Pending) -> Result<(), H::Error> {
        let path = &pending.path;
        let id = pending.sealed.revision().entry_id;
        let resources = Resources {
            entries: vec![id.to_string()],
            paths: vec![path.clone()],
        };
        let _guard = self.coordinator.acquire(&resources, &[]).await.unwrap();
        self.admit(path, true).await?;
        if self.ownership(id, &[path]).await?.has_other_owner
            || self.host.writer().exists(path).await?
        {
            return Err(H::invalid(OCCUPIED));
        }
        pending.record = self
            .journal_restore(std::mem::take(&mut pending.record), &pending.intent)
            .await?;
        Ok(())
    }

    async fn send_deleted(
        &self,
        pending: Vec<Pending>,
        report: &mut Restored,
        accepted: &mut Vec<Revision>,
        message: fn(H::Error) -> String,
    ) -> Result<(), H::Error> {
        let mut batch = Vec::new();
        for mut item in pending {
            let id = item.record.entry_id.clone();
            match self.journal_deleted(&mut item).await {
                Ok(()) => batch.push(item),
                Err(e) => report.failed(id, message(e)),
            }
        }
        if batch.is_empty() {
            return Ok(());
        }
        let mut requests = Vec::with_capacity(batch.len());
        for item in &batch {
            self.check(&item.path, true)?;
            if !self.receipt_valid(item.intent.created_at) {
                return Err(H::invalid("Restore request expired. Sync before retrying."));
            }
            requests.push(
                V3Mutation::new(
                    item.intent.mutation,
                    &item.sealed,
                    V3Proof::Restore(item.intent.version),
                )
                .map_err(H::invalid)?,
            );
        }
        let response = self.host.commit_batch(&requests).await;
        self.check_generation()?;
        let (mut replies, missing) = match response {
            Ok(reply) => (
                reply.unique_replies(),
                "Missing or duplicate restore result. Sync to check the file.".to_owned(),
            ),
            Err(error) => (HashMap::new(), message(error)),
        };
        let mut uncertain = Vec::new();
        for item in batch {
            let id = item.record.entry_id.clone();
            let Some(reply) = replies.remove(&item.intent.mutation.to_string()).flatten() else {
                uncertain.push(item);
                continue;
            };
            match self.confirm_restore(item.record, &item.intent, reply).await {
                Ok(()) => accepted.push(item.sealed.revision()),
                Err(e) => report.failed(id, message(e)),
            }
        }
        // A round trip can fail after publication. Inspect the head once,
        // never resubmit an ambiguous request from this operation.
        if !uncertain.is_empty() {
            let ids = uncertain
                .iter()
                .map(|item| item.record.entry_id.clone())
                .collect();
            let heads = self.restore_heads(ids, 0).await;
            self.check_generation()?;
            for item in uncertain {
                let revision = item.sealed.revision();
                let id = item.record.entry_id;
                if heads.as_ref().is_ok_and(|(_, heads)| {
                    heads.get(&id).is_some_and(|head| {
                        !head.deleted
                            && head.revision == revision.revision
                            && head.content_ref == revision.content_ref
                            && head.encrypted_metadata == item.intent.wire
                    })
                }) {
                    accepted.push(revision);
                } else {
                    report.failed(id, &missing);
                }
            }
        }
        Ok(())
    }

    pub(in crate::application::blocks) async fn restore_deleted(
        &self,
        entries: Vec<Entry>,
        cursor: u64,
        message: fn(H::Error) -> String,
    ) -> Result<(Restored, Vec<Revision>), H::Error> {
        let mut report = Restored::default();
        let mut accepted = vec![];
        let mut seen = HashSet::new();
        let mut paths = queue::Paths::default();
        for chunk in entries.chunks(LIMIT) {
            self.check_generation()?;
            let mut selected = vec![];
            for entry in chunk {
                if entry.entry_id.parse::<Id>().is_err()
                    || !(2..crate::MAX_SAFE_INTEGER).contains(&entry.revision)
                    || !seen.insert(&entry.entry_id)
                {
                    report.failed(entry.entry_id.clone(), "Invalid or duplicate deleted file.");
                } else {
                    selected.push(entry);
                }
            }
            if selected.is_empty() {
                continue;
            }
            let ids = selected.iter().map(|e| e.entry_id.clone()).collect();
            let (target, mut heads) = match self.restore_heads(ids, cursor).await {
                Ok(snapshot) => snapshot,
                Err(error) => {
                    self.check_generation()?;
                    let reason = message(error);
                    for entry in selected {
                        report.failed(entry.entry_id.clone(), &reason);
                    }
                    continue;
                }
            };
            let mut pending = vec![];
            for entry in selected {
                let id = entry.entry_id.clone();
                let Some(head) = heads.remove(&id) else {
                    report.failed(id, STALE);
                    continue;
                };
                match self.plan_deleted(entry, head).await {
                    Ok(Plan::Committed(revision)) => accepted.push(revision),
                    Ok(Plan::Send(item)) => pending.push(*item),
                    Err(e) => report.failed(id, message(e)),
                }
            }
            let occupied = match self.occupied_since(cursor, target, &pending).await {
                Ok(occupied) => occupied,
                Err(error) => {
                    self.check_generation()?;
                    let reason = message(error);
                    for item in pending {
                        report.failed(item.record.entry_id, &reason);
                    }
                    continue;
                }
            };
            pending.retain(|item| {
                if occupied.contains(&item.sealed.revision().entry_id) || !paths.add(&item.path) {
                    report.failed(item.record.entry_id.clone(), OCCUPIED);
                    false
                } else {
                    true
                }
            });
            self.send_deleted(pending, &mut report, &mut accepted, message)
                .await?;
        }
        Ok((report, accepted))
    }
}
