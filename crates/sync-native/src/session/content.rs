use super::*;
use sha2::{Digest, Sha256};
use sync_content::{ports, upload::Host as ContentHost};
use sync_protocol::transport::v2::Uploaded;
use sync_resources::memory::{
    CiphertextCache as RetryCache, ContentReservation, Hold, Reservation,
};
use sync_runtime::transfer::v2::{
    Downloads, UploadContent,
    pull::payload::{self, Cached},
    push::payload as push,
};
use sync_vault_io::VaultContent;

#[derive(Clone)]
pub struct Io<C> {
    pub(super) run: Run,
    pub(super) context: C,
}
type Lease = ContentReservation<Vec<u8>, Error>;
impl<C> ports::Read for Io<C> {
    async fn read(&self, path: &str) -> Result<Vec<u8>> {
        self.read_held(path, Default::default()).await
    }
    async fn read_held(&self, path: &str, hold: Hold) -> Result<Vec<u8>> {
        let vault = self.run.vault.clone();
        let path = path.to_owned();
        blocking_read_held(&self.run.tasks, hold, move |_| vault.read_bytes(&path)).await
    }
}
impl<C> ports::Hash for Io<C> {
    type Error = Error;
    type Bytes = Vec<u8>;
    async fn hash(&self, b: Vec<u8>) -> Result<(String, Vec<u8>)> {
        self.hash_held(b, Default::default()).await
    }
    async fn hash_held(&self, bytes: Vec<u8>, hold: Hold) -> Result<(String, Vec<u8>)> {
        let worker =
            tokio::task::spawn_blocking(move || (format!("{:x}", Sha256::digest(&bytes)), bytes));
        hold.until(worker, |job| self.run.tasks.spawn(job))
            .await
            .map_err(|e| Error::Local(e.to_string()))
    }
}
impl<C> ports::Stages<Error> for Io<C> {
    type Transfer = ();
    async fn begin(&self, _: &(), _: &str) -> Result<()> {
        Ok(())
    }
    fn end(&self, _: &(), _: &str, _: bool) -> Result<()> {
        Ok(())
    }
}

impl<C> VaultContent for Io<C> {
    type Reservation = Lease;
    async fn hash_file(&self, path: &str, reservation: &Lease) -> Result<String> {
        let hold = reservation.pin()?;
        let vault = self.run.vault.clone();
        let path = path.to_owned();
        blocking_read_held(&self.run.tasks, hold, move |check| {
            vault.digest(&path, None, check)
        })
        .await
        .map(|(hash, _)| hash)
    }
    async fn exists(&self, path: &str) -> Result<bool> {
        sync_vault_io::Writer::exists(&self.run.vault, path).await
    }
    async fn size(&self, path: &str) -> Result<f64> {
        Ok(self
            .run
            .vault
            .file_stat(path)?
            .ok_or(Error::StaleLocal)?
            .size)
    }
    fn comparable(&self, text: &Vec<u8>, path: &str) -> Result<bool> {
        Ok(self.run.vault.can_replace(path) && std::str::from_utf8(text).is_ok())
    }
}
pub struct DownloadContext {
    pub(super) vault: String,
    pub(super) downloads: Downloads<LocalTasks<Error>>,
}
pub type Download = Io<DownloadContext>;
pub type Upload = Io<UploadContent<LocalTasks<Error>, Vec<u8>>>;
impl payload::Host for Download {
    type Crypto = Crypto;
    fn invalid(s: &str) -> Error {
        invalid(s)
    }
    fn snapshot_changed(&self, path: &str) -> Error {
        Error::FilesChanged(vec![path.into()])
    }
    fn cipher(&self) -> &Cipher<Crypto> {
        &self.run.cipher
    }
    fn bulk_window(&self) -> Option<u64> {
        let budget = &self.run.live.budget;
        budget.resource_limits().map(|_| budget.bulk_capacity())
    }
    async fn reserve(&self, n: f64) -> Result<Lease> {
        self.run.live.budget.request(n).await
    }
    fn transfer(&self, _: &str, _: Option<f64>) -> Result<()> {
        Ok(())
    }
    fn observe(&self, _: &(), _: f64) {}
    async fn download(&self, id: &str, limit: Option<u64>, hold: Hold, _: &()) -> Result<Vec<u8>> {
        let access = self.run.access.clone();
        let limit = limit.unwrap_or_else(|| {
            sync_content::blob::WholeV2Sizes::download_limit(self.run.live.budget.bulk_capacity()).0
        });
        let limit = usize::try_from(limit).map_err(|_| invalid("Invalid download limit"))?;
        self.context
            .downloads
            .download(&self.context.vault, id, (), async move |request, check| {
                let _hold = hold;
                let sync_protocol::transport::DownloadRequest::V2Blob { vault, id } = request;
                if vault != access.vault {
                    return Err(invalid("Vault changed during download"));
                }
                access.download(&id, limit, &check).await
            })
            .await
    }
    async fn cached(&self, id: &str) -> Result<Option<(Option<String>, Vec<u8>)>> {
        self.run.store.cached(id)
    }
    async fn cache(&self, b: Cached<'_, Vec<u8>>) -> Result<()> {
        self.run
            .store
            .cache(b.blob_id, b.hash, b.bytes, b.entry_id, local::now())
    }
    fn atomic_writes(&self) -> bool {
        true
    }
    fn uuid(&self) -> Result<String> {
        Ok(uuid::Uuid::new_v4().to_string())
    }
    fn now(&self) -> f64 {
        local::now()
    }
}
impl ContentHost for Upload {
    type Crypto = Crypto;
    fn invalid(s: &str) -> Error {
        invalid(s)
    }
    fn cipher(&self) -> &Cipher<Crypto> {
        &self.run.cipher
    }
    fn observe(&self, _: &(), _: f64) {}
}
impl push::Host for Upload {
    type Reservation = Lease;
    async fn reserve(&self, n: f64) -> Result<Lease> {
        self.context.cache.budget().request(n).await
    }
    fn deferred_snapshot(&self, error: &Error) -> bool {
        self.run.live.budget.resource_limits().is_some() && matches!(error, Error::StaleLocal)
    }
    async fn read_source(
        &self,
        path: &str,
        source: push::SourceInfo,
        _expected_hash: &str,
        encrypt: bool,
        hold: Hold,
    ) -> Result<sync_content::upload::SourceData<Vec<u8>>> {
        use sync_content::upload::SourceData;
        let admitted = if self.run.live.budget.resource_limits().is_some() {
            Some(sync_vault_store::Stat {
                size: source.bytes.ok_or(Error::StaleLocal)?.0,
                mtime: source.mtime.ok_or(Error::StaleLocal)?,
            })
        } else {
            None
        };
        let vault = self.run.vault.clone();
        let path = path.to_owned();
        blocking_read_held(&self.run.tasks, hold, move |check| {
            if encrypt {
                vault.read_snapshot(&path, admitted).map(SourceData::Bytes)
            } else {
                let (hash, len) = vault.digest(&path, admitted, check)?;
                Ok(SourceData::Digest { hash, len })
            }
        })
        .await
    }
    async fn upload(
        &self,
        id: &str,
        path: &str,
        bytes: Vec<u8>,
        hold: Hold,
        _: &(),
    ) -> Result<Uploaded> {
        let access = self.run.access.clone();
        let vault_fs = self.run.vault.clone();
        let path_check = path.to_owned();
        self.context
            .upload(id, path, bytes, (), async move |vault, id, bytes, check| {
                use sync_protocol::transport::v2::UploadFailure;
                if vault != access.vault {
                    return Err(UploadFailure::Host(invalid("Vault changed during upload")));
                }
                access
                    .upload(&id, bytes, hold, &|| {
                        check()?;
                        if vault_fs.excluded(&path_check)? {
                            return Err(Error::StaleLocal);
                        }
                        Ok(())
                    })
                    .await
            })
            .await
    }
    fn retry_cache(&self) -> &RetryCache<Vec<u8>, Error> {
        &self.context.cache
    }
}
