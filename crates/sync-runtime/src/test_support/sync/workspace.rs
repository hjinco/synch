//! Pull ports for the in-memory vault. Scripted and paired devices share
//! the same policy checks, observations and failure injection points.
use super::*;
use sync_content::blob::WorkingBytes;

impl PathFilter for Vault {
    type Error = String;
    async fn excluded(&self, path: &str) -> Result<bool> {
        if self.selection.excluded.contains(path)
            || self
                .disk
                .selection(path, false)
                .is_some_and(|s| s.excluded_by_device)
        {
            return Ok(true);
        }
        let decision = self.disk.alias(path).await?;
        Ok(match self.selection.check.borrow().as_ref() {
            Some(check) => check.excluded(decision),
            None => decision.excluded(),
        })
    }
}
impl SelectionStore for Vault {
    async fn markers(&self) -> Result<Vec<Marker>> {
        self.selection.scans.set(self.selection.scans.get() + 1);
        Ok(self.selection.markers.borrow().clone())
    }
    fn needs_scan(&self) -> bool {
        self.selection
            .check
            .borrow()
            .as_ref()
            .is_none_or(SelectionCheck::needs_scan)
    }
    fn remember(&self, clear: bool) {
        if let Some(check) = self.selection.check.borrow().as_ref() {
            check.remember(clear);
        }
        self.selection.remembered.set(Some(clear))
    }
}
impl QueryStore for Vault {
    async fn local_at(&self, path: &str) -> Result<Option<sync_vault_store::Row>> {
        store::local_at(self.disk.tables(), path).await
    }
    async fn query<Q: read::Read>(&self, query: Q) -> std::result::Result<Q::Output, Self::Error> {
        store::query(self.disk.tables(), query).await
    }
}
impl Lookup for Vault {
    fn invalid(message: &str) -> String {
        message.into()
    }
    async fn lookup_markers(&self, ids: &[String]) -> Result<Vec<Option<Marker>>> {
        self.selection.lookups.borrow_mut().push(ids.to_vec());
        Ok(ids
            .iter()
            .map(|id| {
                self.selection
                    .markers
                    .borrow()
                    .iter()
                    .find(|m| m.entry_id == *id)
                    .cloned()
            })
            .collect())
    }
}

impl Store for Vault {
    async fn cursor(&self) -> Result<u64> {
        Ok(self.cursor.get())
    }
    async fn checkpoint(&self, cursor: u64) -> Result<()> {
        self.disk.tables.faults.hit(Point::BeforeCheckpoint).await?;
        if Some(cursor) == self.fail.checkpoint {
            return Err("checkpoint".into());
        }
        self.trace.checkpoints.borrow_mut().push(cursor);
        self.cursor.set(cursor);
        self.disk.tables.faults.hit(Point::CheckpointSaved).await
    }
    async fn save_markers(&self, files: &[Marker]) -> Result<()> {
        let mut markers = self.selection.markers.borrow_mut();
        let ids: HashSet<_> = files.iter().map(|m| &m.entry_id).collect();
        markers.retain(|m| !ids.contains(&m.entry_id));
        markers.extend_from_slice(files);
        Ok(())
    }
    async fn remove_markers(&self, ids: &[String]) -> Result<()> {
        self.selection
            .markers
            .borrow_mut()
            .retain(|m| !ids.contains(&m.entry_id));
        Ok(())
    }
    async fn recover(
        &self,
        state: &crate::execution::coordinator::Coordinator,
        check: Check<'_, String>,
    ) -> Result<()> {
        self.replay(state, check).await
    }
}

impl Listing for Vault {
    async fn authorize(&self) -> Result<()> {
        self.gates.authorizing.wait().await;
        Ok(())
    }
    async fn list(&self, r: &Request) -> Result<Page> {
        self.trace.requests.borrow_mut().push(json!(r));
        if r.entry_ids.is_some() {
            self.gates.targeted.wait().await;
        }
        self.source.list(r, &self.gates.next_page).await
    }
    async fn decrypt(&self, s: &State) -> Result<Metadata> {
        self.trace.decoded.borrow_mut().push(s.entry_id.clone());
        self.gates.decode_entry.wait(&s.entry_id).await;
        if let Some(payloads) = &self.encrypted {
            return payloads
                .host
                .context
                .cipher
                .decrypt_metadata(&s.encrypted_metadata, &s.context())
                .await
                .map_err(|e| format!("metadata authentication: {e:?}"));
        }
        if self.fail.decode || s.encrypted_metadata == "invalid" {
            return Err(s.entry_id.clone());
        }
        Ok(Metadata {
            path: s.encrypted_metadata.clone(),
            hash: (!s.deleted).then(|| {
                if self.mode == ApplyMode::WriteFiles {
                    s.blob_id
                        .as_ref()
                        .map(|id| disk::hash(&self.disk.blobs[id]))
                        .unwrap_or_default()
                } else {
                    "hash".into()
                }
            }),
        })
    }
    async fn progress(&self, p: &Progress) -> Result<()> {
        self.trace.progress.borrow_mut().push((
            p.total_known,
            p.completed_entries,
            p.total_entries,
        ));
        Ok(())
    }
    fn behind(&self) -> String {
        "behind".into()
    }
    fn waiting(&self, ids: &[String]) -> String {
        // The in-memory host uses String errors. Preserve the exact dependency
        // list, including IDs that contain commas, for the scheduler.
        serde_json::to_string(&Waiting {
            dependencies: ids.to_vec(),
        })
        .unwrap()
    }
    fn changed(&self) -> Result<()> {
        self.trace
            .change_notices
            .set(self.trace.change_notices.get() + 1);
        Ok(())
    }
}

impl Planning for Vault {
    fn rollback(&self, e: Rollback<'_>) -> Result<()> {
        self.trace.rollbacks.borrow_mut().push(json!([
            e.entry_id,
            e.path,
            e.local_revision,
            e.remote_revision
        ]));
        Ok(())
    }
    async fn hidden(&self, path: &str) -> Result<bool> {
        Ok(self.disk.hidden.contains(path))
    }
    fn allowed(&self, path: &str, deleted: bool) -> Result<bool> {
        Ok(self.disk.selection(path, deleted).map_or_else(
            || deleted || !self.selection.denied.contains(path),
            |s| s.accept_remote,
        ))
    }
    fn managed(&self, path: &str) -> Result<bool> {
        self.policy
            .managed_reads
            .set(self.policy.managed_reads.get() + 1);
        Ok(self
            .disk
            .selection(path, false)
            .map_or_else(|| path.starts_with(".obsidian/"), |s| s.prefer_remote))
    }
    async fn same(&self, a: &str, b: &str) -> Result<bool> {
        Ok(self.disk.spellings.same(a, b))
    }
    async fn pending_metadata(&self, p: &Pending) -> Result<Metadata> {
        if let Some(payloads) = &self.encrypted {
            return payloads
                .host
                .context
                .cipher
                .decrypt_metadata(
                    &p.encrypted_metadata,
                    &p.context().ok_or("invalid revision")?,
                )
                .await
                .map_err(|e| format!("{e:?}"));
        }
        Ok(Metadata {
            path: p.encrypted_metadata.clone(),
            hash: self.disk.tables.get(&p.entry_id).unwrap().pending_hash,
        })
    }
    async fn exists(&self, path: &str) -> Result<bool> {
        Ok(self.disk.indexed_path(path).is_some())
    }
    fn local_time(&self) -> Result<sync_rules::LocalTime> {
        Ok(self.policy.wall_clock.get().unwrap_or(TEST_TIME))
    }
}

impl PayloadIo for Vault {
    async fn estimate(&self, downloads: WorkingBytes, paths: &[String]) -> Result<WorkingBytes> {
        match &self.encrypted {
            Some(payloads) => payloads.estimate(downloads, paths).await,
            None => Ok(WorkingBytes(1.)),
        }
    }
    async fn hash(&self, _: usize, path: &str) -> Result<Option<String>> {
        self.disk.hash(path).await
    }
    async fn content(&self, slot: usize, r: &Download<'_>, check: Check<'_, String>) -> Result<()> {
        self.slots.assert_reserved(slot);
        let id = &r.state.entry_id;
        if r.content == Content::Adopt
            && let Some(payloads) = &self.encrypted
        {
            return payloads.content(slot, r, check).await;
        }
        if !matches!(r.content, Content::Download) {
            return Ok(());
        }
        self.trace.downloads.borrow_mut().push(id.clone());
        self.gates.download.wait().await;
        if self.fail.stale_download.take() {
            return Err(self.stale());
        }
        self.gates.download_entry.wait(id).await;
        if self.fail.content.as_ref() == Some(id) {
            return Err("download".into());
        }
        if self.mode == ApplyMode::WriteFiles {
            if let Some(payloads) = &self.encrypted {
                payloads.content(slot, r, check).await?;
                self.disk.staging.encrypted(id, &payloads.slot(slot)?);
            } else {
                let bytes = self.disk.blobs[r.state.blob_id.as_ref().unwrap()].clone();
                assert_eq!(disk::hash(&bytes), r.hash);
                self.disk.staging.prepare(r, bytes);
            }
        }
        Ok(())
    }
    async fn copy(&self, _: usize, from: &str, to: &str) -> Result<String> {
        Ok(self.disk.copy(from, to))
    }
    async fn merge(
        &self,
        slot: usize,
        id: &str,
        dirty: &Pending,
        base: &Base,
    ) -> Result<Option<Merge>> {
        match &self.encrypted {
            Some(payloads) => payloads.merge(slot, id, dirty, base).await,
            None => Ok(None),
        }
    }
    async fn reserve(&self, slot: usize, bytes: WorkingBytes) -> Result<()> {
        if let Some(payloads) = &self.encrypted {
            payloads.reserve(slot, bytes).await?;
        }
        self.slots.reserve(slot);
        Ok(())
    }
    fn release(&self, slot: usize) {
        if let Some(payloads) = &self.encrypted {
            payloads.release(slot);
        }
        self.slots.release(slot);
    }
}

impl Preparation for Vault {
    fn utc_time(_: f64) -> Result<sync_rules::LocalTime> {
        Ok(TEST_TIME)
    }

    async fn copy_kind(
        &self,
        _: usize,
        path: &str,
        _: Check<'_, String>,
    ) -> Result<Option<crate::recovery::PathKind>> {
        use crate::recovery::host::FileIo;
        self.disk.journal_host(&|_| Ok(())).kind(path).await
    }

    fn local_failure(&self, error: &String) -> LocalFailure {
        if error != "stale" {
            LocalFailure::Other
        } else if self.disk.changed_paths.borrow().is_empty() {
            LocalFailure::Stale
        } else {
            LocalFailure::FilesChanged
        }
    }
    fn stale(&self) -> String {
        "stale".into()
    }
    fn local_events(&self) -> Result<impl crate::local::events::Events<Error = String>> {
        Ok(&self.disk)
    }
    fn local_queued(&self) -> Result<()> {
        self.trace
            .queued_edits
            .set(self.trace.queued_edits.get() + 1);
        Ok(())
    }
    fn policy(&self) -> Result<crate::conflict::Policy> {
        use crate::conflict::Policy;
        self.policy
            .policy_reads
            .set(self.policy.policy_reads.get() + 1);
        Ok(if self.policy.prefer_remote.get() {
            Policy::PreferRemote
        } else {
            Policy::ConflictCopy
        })
    }
}

impl Workspace for Vault {
    fn changed_paths(&self, _: &String) -> Result<Vec<String>> {
        Ok(self.disk.changed_paths.take())
    }
    fn failed(&self, _: &FileEvent, _: &str) -> Result<()> {
        Ok(())
    }
    async fn apply(
        &self,
        slot: usize,
        app: &Application,
        check: Check<'_, String>,
    ) -> std::result::Result<AppliedFiles, ApplyFailure<String>> {
        self.slots.assert_reserved(slot);
        self.gates.write.wait().await;
        if self.fail.apply {
            return Err(ApplyFailure::BeforeWrite("apply".into()));
        }
        if let Some((entry, remaining)) = self.fail.retry_apply.get()
            && remaining > 0
            && app.locks.entry_ids.iter().any(|id| id == entry)
        {
            self.fail.retry_apply.set(Some((entry, remaining - 1)));
            return Err(ApplyFailure::BeforeWrite(self.stale()));
        }
        self.trace.plans.borrow_mut().push(app.clone());
        if self.mode == ApplyMode::WriteFiles {
            execute(&self.disk, app, check).await
        } else {
            Ok(AppliedFiles::default())
        }
    }
}
