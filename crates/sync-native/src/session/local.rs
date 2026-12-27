use super::*;
use std::time::UNIX_EPOCH;
use sync_content::{Context, Metadata};
use sync_protocol::realtime::{LocalEdits, SyncProtocol};
use sync_resources::memory::LocalStages;
use sync_runtime::{
    execution::mutation::Writer,
    local::{
        Paths,
        events::Events,
        reconcile::{FileSource, Listed, Scan},
    },
    session::{FileSelection, LocalHost},
    transfer::v3::upload_purpose,
};
use sync_vault_store::{self as store, Op, Pending, Row, read};

pub(super) fn now() -> f64 {
    std::time::SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0., |d| d.as_secs_f64() * 1000.)
}
pub struct LocalIo<S = ()> {
    pub run: Run,
    pub source: S,
    pub(super) edits: LocalEdits,
    pub(super) stages: LocalStages<Vec<u8>, Error>,
    pub(super) store: Store,
}

impl<S> Deref for LocalIo<S> {
    type Target = Run;
    fn deref(&self) -> &Run {
        &self.run
    }
}
impl Run {
    pub(super) async fn edit_protocol(&self) -> Result<LocalEdits> {
        let edits = SyncProtocol::resolve_local(self.engine.active_protocol(), async || {
            let data = self.store.app_data().clone();
            let base = self.access.base_url().to_owned();
            blocking(move || data.local_deployment(&base)).await
        })
        .await?;
        self.store
            .edits()
            .configure(&self.selection.rules.config_dir);
        Ok(edits)
    }

    pub(super) fn local_io(&self) -> LocalIo {
        LocalIo {
            run: self.clone(),
            source: (),
            edits: LocalEdits::new(self.engine.active_protocol()),
            store: self.store.clone(),
            stages: LocalStages::new(None, now),
        }
    }
}
impl Writer for Run {
    type Error = Error;
    fn invalid(s: &str) -> Error {
        invalid(s)
    }
    fn uuid(&self) -> Result<String> {
        Ok(uuid::Uuid::new_v4().to_string())
    }
    fn now(&self) -> f64 {
        now()
    }
    async fn encrypt(&self, path: &str, hash: Option<&str>, c: Context<'_>) -> Result<String> {
        let metadata = Metadata {
            path: path.into(),
            hash: hash.map(str::to_owned),
        };
        self.cipher
            .encrypt_metadata(&metadata, &c)
            .await
            .map_err(cipher_error)
    }
}
impl<S> Writer for LocalIo<S> {
    fn local_protocol(&self) -> Option<SyncProtocol> {
        self.edits.protocol
    }
    type Error = Error;
    fn invalid(s: &str) -> Error {
        invalid(s)
    }
    fn uuid(&self) -> Result<String> {
        self.run.uuid()
    }
    fn now(&self) -> f64 {
        self.run.now()
    }
    async fn seal_draft(
        &self,
        revision: sync_content::v3::Revision,
        metadata: &sync_content::v3::Metadata,
    ) -> Result<String> {
        let vault = self.access.vault.parse().map_err(invalid)?;
        self.stages
            .metadata(async {
                self.cipher
                    .v3(vault, sync_runtime::VAULT_KEY_VERSION)
                    .seal_revision(revision, metadata)
                    .await
                    .map_err(cipher_error)
            })
            .await
    }
    async fn encrypt(
        &self,
        path: &str,
        hash: Option<&str>,
        context: Context<'_>,
    ) -> Result<String> {
        self.stages
            .metadata(self.run.encrypt(path, hash, context))
            .await
    }
}
impl<S> Paths for LocalIo<S> {
    async fn same(&self, a: &str, b: &str) -> Result<bool> {
        self.stages.disk(async |_| self.vault.same(a, b)).await
    }
    async fn decrypt(&self, p: &Pending) -> Result<String> {
        self.stages
            .metadata(async {
                Ok(self
                    .cipher
                    .decrypt_metadata(
                        &p.encrypted_metadata,
                        &p.context()
                            .ok_or_else(|| invalid("Invalid pending revision"))?,
                    )
                    .await
                    .map_err(cipher_error)?
                    .path)
            })
            .await
    }
}
impl<S> Events for LocalIo<S> {
    fn protect_legacy(&self) -> bool {
        self.edits.protect_legacy(self.engine.active_protocol())
    }
    async fn upload_vault(&self) -> Result<Option<sync_content::v3::Id>> {
        self.access.vault.parse().map(Some).map_err(invalid)
    }
    async fn local_at(&self, path: &str) -> Result<Option<Row>> {
        store::local_at(&self.store, path).await
    }
    async fn query<Q: read::Read>(&self, q: Q) -> Result<Q::Output> {
        store::query(&self.store, q).await
    }
    async fn commit(&self, op: Op) -> Result<()> {
        self.stages.check()?;
        store::run(&self.store, op)
            .await?
            .then_some(())
            .ok_or(Error::StaleLocal)
    }
}
pub struct Listing {
    io: LocalIo,
    files: Vec<(String, sync_vault_store::Stat)>,
}
impl Scan for Listing {
    fn hash_concurrency(&self, requested: usize) -> usize {
        self.io.stages.scan_width(requested)
    }

    type Error = Error;
    type Local = LocalIo;
    type Budget = ();
    async fn entries(&self) -> Result<sync_runtime::local::reconcile::Entries> {
        self.io.store.reconcile_entries().map(Into::into)
    }
    fn budget(&self) {}
    fn local(&self) -> &LocalIo {
        &self.io
    }
    fn stale(&self) -> Error {
        Error::StaleLocal
    }
    fn file_count(&self, source: FileSource) -> Result<usize> {
        Ok(if source == FileSource::Config {
            0
        } else {
            self.files.len()
        })
    }
    async fn files(&self, source: FileSource, offset: usize, count: usize) -> Result<Vec<Listed>> {
        if source == FileSource::Config {
            return Ok(vec![]);
        }
        Ok(self
            .files
            .iter()
            .enumerate()
            .skip(offset)
            .take(count)
            .map(|(handle, (path, stat))| Listed {
                handle,
                path: path.clone(),
                stat: *stat,
            })
            .collect())
    }
    async fn hidden(&self, path: &str) -> Result<bool> {
        self.io
            .stages
            .disk(async |_| self.io.vault.excluded(path))
            .await
    }
    async fn lookup(&self, path: &str) -> Result<Option<Listed>> {
        self.io
            .stages
            .disk(async |_| {
                let vault = &self.io.vault;
                let Some(physical) = vault.physical(path)? else {
                    return Ok(None);
                };
                let Ok(i) = self.files.binary_search_by(|(p, _)| p.cmp(&physical)) else {
                    // A file restored after enumeration must not become a deletion.
                    if vault.rules.select(&physical, false).included
                        && !vault.excluded(&physical)?
                        && vault.file_stat(&physical)?.is_some()
                    {
                        return Err(Error::StaleLocal);
                    }
                    return Ok(None);
                };
                Ok(Some(Listed {
                    handle: i,
                    path: physical,
                    stat: self.files[i].1,
                }))
            })
            .await
    }
    fn can_hash(&self, f: &Listed) -> bool {
        self.io.can_digest(&f.path)
    }
    async fn hash(&self, _: &(), f: &Listed) -> Result<String> {
        let vault = self.io.vault.clone();
        let path = f.path.clone();
        let stat = f.stat;
        let budget = &self.io.live.budget;
        self.io
            .stages
            .hash(
                upload_purpose(&f.path),
                Vault::DIGEST_WINDOW as u64,
                async move |hold| {
                    let started = budget.measure_scan().then(now);
                    let measure = started.is_some();
                    let (hash, bytes, read, cpu) =
                        blocking_read_held(&self.io.tasks, hold, move |check| {
                            vault.scan_digest(&path, Some(stat), check, measure)
                        })
                        .await?;
                    self.io.stages.check()?;
                    if let Some(started) = started {
                        budget.scan_completed(started, now(), bytes, read, cpu);
                    }
                    Ok(hash)
                },
            )
            .await
    }
}
impl<S> LocalIo<S> {
    pub(super) fn can_digest(&self, path: &str) -> bool {
        self.live.stages.is_none()
            || self
                .live
                .budget
                .fits_for(Vault::DIGEST_WINDOW as u64, upload_purpose(path))
    }
}
impl session::RulesHost for Run {
    type Error = Error;
    fn current_rules(&self) -> Result<Rc<FileSelection>> {
        Ok(self.selection.clone())
    }
    fn changed(&self) -> Error {
        invalid("File rules changed")
    }
    fn store_changed(&self, _: &str) -> Error {
        invalid("Vault attachment changed")
    }

    async fn restore(&self, _: Option<Vec<String>>) -> Result<usize> {
        // CLI defaults exclude all managed configuration.
        Ok(0)
    }
}
impl LocalHost for Run {
    type FileStore = Store;
    fn attachment(&self) -> Option<sync_runtime::session::Attachment<Self::FileStore>> {
        self.engine.attached()
    }
    async fn replay_files(
        &self,
        attachment: &sync_runtime::session::Attachment<Self::FileStore>,
    ) -> Result<()> {
        self.live
            .replay_local(self, attachment, RecoverySource)
            .await
    }
    fn invalid(s: &'static str) -> Error {
        invalid(s)
    }
    async fn local_activity<T>(&self, work: impl AsyncFnOnce() -> Result<T>) -> Result<T> {
        self.engine
            .activity(self, activity::Kind::Local, async |_| work().await)
            .await
    }
    fn scanning(&self, _: bool) -> Result<()> {
        Ok(())
    }

    fn deleted(&self, _: Vec<String>) -> Result<()> {
        Ok(())
    }
}

impl session::ScanHost for Run {
    type Listing = Listing;
    fn prepare_listing(
        &self,
        store: Store,
    ) -> Result<(
        sync_runtime::local::reconcile::Options,
        impl AsyncFn() -> Result<Listing>,
    )> {
        let stages = LocalStages::new(self.live.stages.as_ref(), now);
        let width = self.live.budget.resource_limits().is_some().then_some(16.);
        let options = sync_runtime::local::reconcile::Options::new(true, true, true, width);
        Ok((options, async move || {
            let vault = self.vault.clone();
            Ok(Listing {
                io: LocalIo {
                    run: self.clone(),
                    source: (),
                    edits: self.edit_protocol().await?,
                    store: store.clone(),
                    stages: stages.clone(),
                },
                files: stages
                    .disk(async |hold| {
                        blocking_read_held(&self.tasks, hold, move |check| {
                            vault.list_checked(check)
                        })
                        .await
                    })
                    .await?,
            })
        }))
    }
    fn stale_listing(&self, e: &Error) -> bool {
        matches!(e, Error::StaleLocal)
    }
}
