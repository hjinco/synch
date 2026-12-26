//! Paired devices keep encrypted intents across pulls. The runtime decides
//! how to install and replay them against the same files and entry tables.
use super::*;
use crate::{
    recovery::{PathKind, host},
    test_support::TestCrypto,
};
use sync_content::crypto::Cipher;
use sync_vault_io::VaultContent;

pub(crate) struct JournalContext<'a> {
    disk: &'a Disk,
    check: Check<'a, String>,
}

impl Disk {
    pub(super) async fn remove_journal(&self, id: &str) -> Result<()> {
        if self.journals.borrow_mut().remove(id).is_some() {
            self.tables.faults.hit(Point::JournalRemoved).await?;
        }
        Ok(())
    }

    async fn write_journaled(&self, path: &str, bytes: &[u8]) -> Result<()> {
        self.write(path.into(), bytes.to_vec())?;
        self.tables.faults.hit(Point::FileWritten).await
    }

    pub(super) fn journal_host<'a>(
        &'a self,
        check: Check<'a, String>,
    ) -> encrypted::Host<JournalContext<'a>> {
        self.host(JournalContext { disk: self, check })
    }
}

impl Vault {
    pub(super) async fn replay(
        &self,
        state: &crate::execution::coordinator::Coordinator,
        check: Check<'_, String>,
    ) -> Result<()> {
        if self.disk.identity.is_some() {
            let journal = self.disk.journal_host(check);
            crate::recovery::recover(state, &Owners(self), &journal).await?;
        }
        self.trace.recoveries.set(self.trace.recoveries.get() + 1);
        Ok(())
    }
}

impl host::WriteGuard<String> for encrypted::Host<JournalContext<'_>> {
    fn write_check(&self) -> Check<'_, String> {
        self.context.check
    }
    fn invalid(message: &str) -> String {
        message.into()
    }
}

impl host::EntryWrites<String> for encrypted::Host<JournalContext<'_>> {
    async fn run(&self, op: store::Op) -> Result<()> {
        if matches!(op, store::Op::Reconcile(_)) && self.context.disk.fail.reconcile.replace(false)
        {
            return Err("interrupted reconcile".into());
        }
        // Simulate termination between store writes, including the attempted rollback.
        if self.context.disk.fail.interrupt_commit.get() && matches!(op, store::Op::ApplyLocal(_)) {
            self.context.disk.tables.offline.set(true);
            return Err("commit interrupted".into());
        }
        if matches!(
            op,
            store::Op::MarkDirty {
                require_base_blob: true,
                ..
            }
        ) && self.context.disk.fail.rebase.replace(false)
        {
            return Err("rebase failed".into());
        }
        store::run(self.context.disk.tables(), op).await.map(drop)
    }
}

impl host::JournalIo<String, Vec<u8>> for encrypted::Host<JournalContext<'_>> {
    async fn journal_ids(&self) -> Result<Vec<String>> {
        Ok(self
            .context
            .disk
            .journals
            .borrow()
            .keys()
            .cloned()
            .collect())
    }
    async fn journal(&self, id: &str) -> Result<Option<host::Stored<Vec<u8>>>> {
        self.context
            .disk
            .trace
            .journal_reads
            .set(self.context.disk.trace.journal_reads.get() + 1);
        let journal = self.context.disk.journals.borrow().get(id).map(copy);
        self.context.disk.gates.journal_read.wait().await;
        Ok(journal)
    }
    async fn put_journal(&self, j: &host::Stored<Vec<u8>>) -> Result<()> {
        self.context
            .disk
            .journals
            .borrow_mut()
            .insert(j.intent.entry_id().into(), copy(j));
        self.context
            .disk
            .tables
            .faults
            .hit(Point::JournalSaved)
            .await?;
        self.context.disk.gates.journal_saved.wait().await;
        Ok(())
    }
    async fn remove_journal(&self, id: &str) -> Result<()> {
        self.context.disk.remove_journal(id).await
    }
}

impl host::FileIo for encrypted::Host<JournalContext<'_>> {
    fn changed(&self, paths: Vec<String>) -> String {
        Apply::changed(self.context.disk, paths)
    }
    fn is_changed(&self, error: &String) -> bool {
        error == "stale"
    }
    fn local_time(&self, _: f64) -> Result<sync_rules::LocalTime> {
        Ok(TEST_TIME)
    }
    async fn kind(&self, path: &str) -> Result<Option<PathKind>> {
        if self.exists(path).await? {
            Ok(Some(PathKind::File))
        } else {
            Ok(self.folder(path).await?.then_some(PathKind::Folder))
        }
    }
    async fn folder(&self, path: &str) -> Result<bool> {
        let prefix = format!("{path}/");
        Ok(path.is_empty() || self.files.borrow().keys().any(|p| p.starts_with(&prefix)))
    }
    async fn write_if_absent(&self, path: &str, bytes: &Vec<u8>, operation: &str) -> Result<bool> {
        self.context.disk.gates.copy_started.wait().await;
        if let Some(other) = self.context.disk.edits.competing_copy.take() {
            self.files.borrow_mut().insert(path.into(), other);
        }
        if self.exists(path).await? {
            return Ok(false);
        }
        self.context.disk.write_journaled(path, bytes).await?;
        if self.context.disk.fail.interrupt_copy.replace(false) {
            self.context
                .disk
                .staged_copy
                .replace(Some(operation.into()));
            return Err("interrupted after saving copy".into());
        }
        Ok(true)
    }
    fn creates_atomically(&self) -> bool {
        self.context.disk.atomic_create.get()
    }
    async fn replace_if_unchanged(
        &self,
        path: &str,
        expected: &Vec<u8>,
        bytes: &Vec<u8>,
    ) -> Result<bool> {
        let Some(name) = self.context.disk.indexed_path(path) else {
            return Ok(false);
        };
        if self.files.borrow().get(&name) != Some(expected) {
            return Ok(false);
        }
        self.context.disk.write_journaled(path, bytes).await?;
        Ok(true)
    }
    async fn write(&self, path: &str, bytes: &Vec<u8>) -> Result<()> {
        self.context.disk.write_journaled(path, bytes).await
    }
    async fn rename(&self, from: &str, to: &str) -> Result<()> {
        // Recovery moves a partial file to a visible conflict copy. Only
        // ordinary pull moves require suppression on both paths.
        assert!(!self.exists(to).await?);
        sync_vault_io::rename(&self.context.disk.writer, from, to).await
    }
    async fn discard_staged(&self, operation: &str) -> Result<()> {
        if self.context.disk.staged_copy.borrow().as_deref() == Some(operation) {
            self.context.disk.staged_copy.take();
        }
        Ok(())
    }
    async fn restore_files(&self) -> Result<()> {
        let disk = self.context.disk;
        disk.trace
            .restore_attempts
            .set(disk.trace.restore_attempts.get() + 1);
        if disk.fail.interrupt_restore.take() {
            return Err("interrupted".into());
        }
        Ok(())
    }
    fn conflict(&self, e: &host::Conflict<'_>) -> Result<()> {
        Apply::conflict(
            self.context.disk,
            &Conflict {
                entry_id: e.entry_id.into(),
                op: e.op,
                reason: e.reason,
                original_path: e.original_path.into(),
                conflict_path: Some(e.conflict_path.into()),
            },
        )
    }
    fn uuid(&self) -> Result<String> {
        crate::execution::mutation::Writer::uuid(&self.context.disk)
    }
    fn now(&self) -> f64 {
        crate::execution::mutation::Writer::now(&self.context.disk)
    }
}

impl host::BlobIo for encrypted::Host<JournalContext<'_>> {
    type Crypto = TestCrypto;
    fn cipher(&self) -> &Cipher<TestCrypto> {
        &self.context.disk.identity.as_ref().unwrap().cipher
    }
    async fn cached(&self, id: &str) -> Result<Option<(Option<String>, Vec<u8>)>> {
        Ok(self.cached_blob(id))
    }
    async fn cache(&self, id: &str, hash: &str, bytes: &Vec<u8>, _: &str) -> Result<()> {
        self.cache_blob(id, hash, bytes);
        Ok(())
    }
}

impl host::Host for encrypted::Host<JournalContext<'_>> {
    async fn reserve_exclusive(&self) -> Result<Self::Reservation> {
        self.budget.exclusive().await
    }
    async fn excluded(&self, path: &str) -> Result<bool> {
        Ok(self
            .context
            .disk
            .selection(path, false)
            .is_some_and(|s| s.excluded_by_device || !s.accept_remote)
            || self.context.disk.hidden(path).await?)
    }
    async fn local_at(&self, path: &str) -> Result<Option<sync_vault_store::Row>> {
        store::local_at(self.context.disk.tables(), path).await
    }
    async fn query<Q: read::Read>(&self, q: Q) -> Result<Q::Output> {
        store::query(self.context.disk.tables(), q).await
    }
    fn queued(&self) -> Result<()> {
        self.context.disk.queued()
    }
}

fn copy(j: &host::Stored<Vec<u8>>) -> host::Stored<Vec<u8>> {
    host::Stored {
        intent: j.intent.clone(),
        source: j.source.clone(),
        target: j.target.clone(),
    }
}
