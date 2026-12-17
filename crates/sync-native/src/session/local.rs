use super::*;
use std::time::UNIX_EPOCH;
use sync_runtime::{
    local::{Paths, events::Events},
    mutation::{self, Context, Pending, Row, Writer},
    operations::{FileSelection, LocalHost},
    reconcile::{FileSource, Listed, Scan},
    store::{self, Op, read},
};

pub(super) fn now() -> f64 {
    std::time::SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0., |d| d.as_secs_f64() * 1000.)
}
pub struct LocalIo<S = ()> {
    pub run: Run,
    pub source: S,
    pub(super) store: Store,
}

impl<S> Deref for LocalIo<S> {
    type Target = Run;
    fn deref(&self) -> &Run {
        &self.run
    }
}
impl Run {
    pub(super) fn local_io(&self) -> LocalIo {
        LocalIo {
            run: self.clone(),
            source: (),
            store: self.store.clone(),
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
        let metadata = mutation::Metadata {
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
        self.cipher
            .v3(vault, sync_content::v3::KeyVersion::MIN)
            .seal_revision(revision, metadata)
            .await
            .map_err(cipher_error)
    }
    async fn encrypt(
        &self,
        path: &str,
        hash: Option<&str>,
        context: Context<'_>,
    ) -> Result<String> {
        self.run.encrypt(path, hash, context).await
    }
}
impl<S> Paths for LocalIo<S> {
    async fn same(&self, a: &str, b: &str) -> Result<bool> {
        self.vault.same(a, b)
    }
    async fn decrypt(&self, p: &Pending) -> Result<String> {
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
    }
}
impl<S> Events for LocalIo<S> {
    async fn local_at(&self, path: &str) -> Result<Option<Row>> {
        store::local_at(&self.store, path).await
    }
    async fn query<Q: read::Read>(&self, q: Q) -> Result<Q::Output> {
        store::query(&self.store, q).await
    }
    async fn commit(&self, op: Op) -> Result<()> {
        store::run(&self.store, op).await.map(drop)
    }
}
pub struct Listing {
    io: LocalIo,
    files: Vec<(String, mutation::Stat)>,
}
impl Scan for Listing {
    type Error = Error;
    type Local = LocalIo;
    type Budget = ();
    async fn entries(&self) -> Result<Vec<sync_runtime::reconcile::Entry>> {
        self.io.store.reconcile_entries()
    }
    fn budget(&self) {}
    fn local(&self) -> &LocalIo {
        &self.io
    }
    fn stale(&self) -> Error {
        Error::StaleLocal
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
        self.io.vault.excluded(path)
    }
    async fn lookup(&self, path: &str) -> Result<Option<Listed>> {
        let Some(physical) = self.io.vault.physical(path)? else {
            return Ok(None);
        };
        Ok(self
            .files
            .binary_search_by(|(p, _)| p.cmp(&physical))
            .ok()
            .map(|i| Listed {
                handle: i,
                path: self.files[i].0.clone(),
                stat: self.files[i].1,
            }))
    }
    async fn hash(&self, _: &(), f: &Listed) -> Result<String> {
        let vault = self.io.vault.clone();
        let path = f.path.clone();
        let stat = f.stat;
        blocking_read(move |check| vault.digest(&path, Some(stat), check))
            .await
            .map(|(hash, _)| hash)
    }
}
impl operations::Runtime for Run {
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
    fn attachment(&self) -> Option<sync_runtime::operations::Attachment<Self::FileStore>> {
        self.engine.attached()
    }
    async fn replay_files(
        &self,
        attachment: &sync_runtime::operations::Attachment<Self::FileStore>,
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

impl operations::ScanHost for Run {
    type Listing = Listing;
    fn prepare_listing(
        &self,
        store: Store,
    ) -> Result<(
        sync_runtime::reconcile::Options,
        impl AsyncFn() -> Result<Listing>,
    )> {
        Ok((
            sync_runtime::reconcile::Options::new(true, true, true, None),
            async move || {
                let vault = self.vault.clone();
                Ok(Listing {
                    io: LocalIo {
                        run: self.clone(),
                        source: (),
                        store: store.clone(),
                    },
                    files: blocking(move || vault.list()).await?,
                })
            },
        ))
    }
    fn stale_listing(&self, e: &Error) -> bool {
        matches!(e, Error::StaleLocal)
    }
}
