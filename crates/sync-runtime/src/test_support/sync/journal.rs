//! Paired devices keep encrypted intents across pulls. The runtime decides
//! how to install and replay them against the same files and entry tables.
use super::*;
use crate::{
    crypto::Cipher,
    operations::FileOperation,
    recovery::{PathKind, host},
    test_support::TestCrypto,
};
use sync_platform::VaultContent;

pub(super) struct JournalContext<'a> {
    disk: &'a Disk,
    // Runtime replay checks its attachment before each write. Direct disk fixtures have none.
    operation: Option<FileOperation<&'a Device>>,
}

impl Disk {
    pub(super) fn journal_host<'a>(
        &'a self,
        operation: Option<FileOperation<&'a Device>>,
    ) -> encrypted::Host<JournalContext<'a>> {
        self.host(JournalContext {
            disk: self,
            operation,
        })
    }
}

impl Vault {
    pub(super) async fn replay(
        &self,
        state: &crate::coordinator::Coordinator,
        operation: Option<FileOperation<&Device>>,
    ) -> Result<()> {
        if self.disk.identity.is_some() {
            let journals = host::Journals::new(self.disk.journal_host(operation));
            crate::recovery::recover(state, &Owners(self), &&journals).await?;
        }
        self.recoveries.set(self.recoveries.get() + 1);
        Ok(())
    }
}

impl host::Host for encrypted::Host<JournalContext<'_>> {
    type Crypto = TestCrypto;
    fn for_write(&self) -> Result<&Self> {
        if let Some(operation) = &self.context.operation {
            operation.check("recovery")?;
        }
        Ok(self)
    }
    fn invalid(message: &str) -> String {
        message.into()
    }
    fn changed(&self, paths: Vec<String>) -> String {
        Apply::changed(self.context.disk, paths)
    }
    fn is_changed(&self, error: &String) -> bool {
        error == "stale"
    }
    fn cipher(&self) -> &Cipher<TestCrypto> {
        &self.context.disk.identity.as_ref().unwrap().cipher
    }
    fn local_time(&self, _: f64) -> Result<crate::rules::LocalTime> {
        Ok(TEST_TIME)
    }
    async fn reserve_exclusive(&self) -> Result<Self::Reservation> {
        self.budget.exclusive().await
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
    async fn seal_stream(&self, _: &(), _: &str, _: f64, _: &str) -> Result<(String, Vec<u8>)> {
        unreachable!()
    }
    async fn write_if_absent(&self, path: &str, bytes: &Vec<u8>, operation: &str) -> Result<bool> {
        self.context.disk.copy_started.wait().await;
        if let Some(other) = self.context.disk.competing_copy.take() {
            self.files.borrow_mut().insert(path.into(), other);
        }
        if self.exists(path).await? {
            return Ok(false);
        }
        Disk::write(self.context.disk, path.into(), bytes.clone())?;
        if self.context.disk.interrupt_copy.replace(false) {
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
        Disk::write(self.context.disk, path.into(), bytes.clone())?;
        Ok(true)
    }
    async fn write(&self, path: &str, bytes: &Vec<u8>) -> Result<()> {
        Disk::write(self.context.disk, path.into(), bytes.clone())
    }
    async fn rename(&self, from: &str, to: &str) -> Result<()> {
        // Recovery moves a partial file to a visible conflict copy. Only
        // ordinary pull moves require suppression on both paths.
        assert!(!self.exists(to).await?);
        crate::vault::rename(&self.context.disk.writer, from, to).await
    }
    async fn discard_staged(&self, operation: &str) -> Result<()> {
        if self.context.disk.staged_copy.borrow().as_deref() == Some(operation) {
            self.context.disk.staged_copy.take();
        }
        Ok(())
    }
    async fn restore_files(&self) -> Result<()> {
        Ok(())
    }
    async fn excluded(&self, path: &str) -> Result<bool> {
        Ok(self
            .context
            .disk
            .selection(path, false)
            .is_some_and(|s| s.excluded_by_device || !s.accept_remote)
            || self.context.disk.hidden(path).await?)
    }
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
            .journal_reads
            .set(self.context.disk.journal_reads.get() + 1);
        let journal = self.context.disk.journals.borrow().get(id).map(copy);
        self.context.disk.journal_read.wait().await;
        Ok(journal)
    }
    async fn put_journal(&self, j: &host::Stored<Vec<u8>>) -> Result<()> {
        self.context
            .disk
            .journals
            .borrow_mut()
            .insert(j.intent.entry_id().into(), copy(j));
        self.context.disk.journal_saved.wait().await;
        Ok(())
    }
    async fn remove_journal(&self, id: &str) -> Result<()> {
        self.context.disk.journals.borrow_mut().remove(id);
        Ok(())
    }
    async fn cached(&self, id: &str) -> Result<Option<(Option<String>, Vec<u8>)>> {
        Ok(self.cached_blob(id))
    }
    async fn cache(&self, id: &str, hash: &str, bytes: &Vec<u8>, _: &str) -> Result<()> {
        self.cache_blob(id, hash, bytes);
        Ok(())
    }
    async fn run(&self, op: store::Op) -> Result<()> {
        if matches!(op, store::Op::Reconcile(_)) && self.context.disk.fail_reconcile.replace(false)
        {
            return Err("interrupted reconcile".into());
        }
        // Simulate termination between store writes, including the attempted rollback.
        if self.context.disk.interrupt_commit.get() && matches!(op, store::Op::ApplyLocal(_)) {
            self.context.disk.tables.offline.set(true);
            return Err("commit interrupted".into());
        }
        if matches!(
            op,
            store::Op::MarkDirty {
                require_base_blob: true,
                ..
            }
        ) && self.context.disk.fail_rebase.replace(false)
        {
            return Err("rebase failed".into());
        }
        store::run(self.context.disk.tables(), op).await.map(drop)
    }
    async fn query<T: serde::de::DeserializeOwned>(&self, q: Query) -> Result<T> {
        store::query(self.context.disk.tables(), q).await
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
    fn queued(&self) -> Result<()> {
        self.context.disk.queued()
    }
    fn uuid(&self) -> Result<String> {
        crate::mutation::Writer::uuid(&self.context.disk)
    }
    fn now(&self) -> f64 {
        crate::mutation::Writer::now(&self.context.disk)
    }
}

fn copy(j: &host::Stored<Vec<u8>>) -> host::Stored<Vec<u8>> {
    host::Stored {
        intent: j.intent.clone(),
        source: j.source.clone(),
        target: j.target.clone(),
    }
}
