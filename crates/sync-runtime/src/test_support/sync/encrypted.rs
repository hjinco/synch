//! Native buffer and transfer primitives for encrypted pulls.
//! The production Payloads implementation authenticates, verifies and caches them.
use super::*;
use crate::test_support::TestCrypto;
use sync_content::crypto::Cipher;
use sync_content::ports;

pub(super) type Budget = sync_resources::memory::ByteBudget<Vec<u8>, String>;
pub(super) type Reservation = sync_resources::memory::ContentReservation<Vec<u8>, String>;

pub(crate) struct Downloads {
    pub cipher: Cipher<TestCrypto>,
    pub blobs: std::rc::Rc<RefCell<HashMap<String, Vec<u8>>>>,
}

// Downloads and journal replay see the same local files and encrypted base cache.
pub(crate) struct Host<T> {
    pub context: T,
    pub budget: Budget,
    pub files: disk::Files,
    spellings: std::rc::Rc<roundtrip::aliases::Spellings>,
    pub cached: disk::Cache,
    cannot_compare: std::rc::Rc<Cell<bool>>,
    tables: std::rc::Rc<crate::test_support::Memory>,
    next: std::rc::Rc<Cell<usize>>,
    device: &'static str,
}

impl Disk {
    pub(super) fn host<T>(&self, context: T) -> Host<T> {
        Host {
            context,
            budget: self.budget().clone(),
            files: self.writer.files.clone(),
            spellings: self.spellings.clone(),
            cached: self.cached.clone(),
            cannot_compare: self.cannot_compare.clone(),
            tables: self.tables.clone(),
            next: self.next.clone(),
            device: self.identity.as_ref().map_or("replica", |i| i.name),
        }
    }
}

impl<T> Host<T> {
    fn existing(&self, path: &str) -> Result<String> {
        self.spellings
            .existing(&self.files, path)
            .ok_or_else(|| format!("Missing file {path}"))
    }
    pub fn cached_blob(&self, id: &str) -> Option<(Option<String>, Vec<u8>)> {
        self.cached
            .borrow()
            .get(id)
            .map(|(hash, bytes)| (Some(hash.clone()), bytes.clone()))
    }
    pub fn cache_blob(&self, id: &str, hash: &str, bytes: &[u8]) {
        self.tables
            .blobs
            .borrow_mut()
            .insert(id.into(), Some(hash.into()));
        self.cached
            .borrow_mut()
            .insert(id.into(), (hash.into(), bytes.to_vec()));
    }
}

impl<T> ports::Read for Host<T> {
    async fn read(&self, path: &str) -> Result<Vec<u8>> {
        Ok(self.files.borrow()[&self.existing(path)?].clone())
    }
}
impl<T> ports::Hash for Host<T> {
    type Error = String;
    type Bytes = Vec<u8>;
    async fn hash(&self, bytes: Vec<u8>) -> Result<(String, Vec<u8>)> {
        Ok((disk::hash(&bytes), bytes))
    }
}
impl<T> ports::Stages<String> for Host<T> {
    type Transfer = ();
    async fn begin(&self, _: &(), _: &str) -> Result<()> {
        Ok(())
    }
    fn end(&self, _: &(), _: &str, _: bool) -> std::result::Result<(), String> {
        Ok(())
    }
}

impl<T> sync_vault_io::VaultContent for Host<T> {
    type Reservation = encrypted::Reservation;
    async fn exists(&self, path: &str) -> Result<bool> {
        Ok(self.spellings.existing(&self.files, path).is_some())
    }
    async fn size(&self, path: &str) -> Result<f64> {
        Ok(self.files.borrow()[&self.existing(path)?].len() as f64)
    }
    fn comparable(&self, _: &Vec<u8>, path: &str) -> Result<bool> {
        Ok(path.ends_with(".md") && !self.cannot_compare.get())
    }
}

impl payload::Host for Host<Downloads> {
    type Crypto = TestCrypto;
    fn invalid(message: &str) -> String {
        message.into()
    }
    fn snapshot_changed(&self, _: &str) -> String {
        "stale".into()
    }
    fn cipher(&self) -> &Cipher<TestCrypto> {
        &self.context.cipher
    }
    async fn reserve(&self, bytes: f64) -> Result<Self::Reservation> {
        self.budget.request(bytes).await
    }
    fn transfer(&self, _: &str, _: Option<f64>) -> Result<()> {
        Ok(())
    }
    fn observe(&self, _: &(), _: f64) {}
    async fn download(
        &self,
        id: &str,
        _limit: Option<u64>,
        _hold: sync_resources::memory::Hold,
        _: &(),
    ) -> Result<Vec<u8>> {
        self.context
            .blobs
            .borrow()
            .get(id)
            .cloned()
            .ok_or_else(|| format!("Missing blob {id}"))
    }
    async fn cached(&self, id: &str) -> Result<Option<(Option<String>, Vec<u8>)>> {
        Ok(self.cached_blob(id))
    }
    async fn cache(&self, blob: payload::Cached<'_, Vec<u8>>) -> Result<()> {
        self.cache_blob(blob.blob_id, blob.hash, blob.bytes);
        Ok(())
    }
    fn atomic_writes(&self) -> bool {
        false
    }
    fn uuid(&self) -> Result<String> {
        self.next.set(self.next.get() + 1);
        Ok(format!("{}-{}", self.device, self.next.get()))
    }
    fn now(&self) -> f64 {
        0.
    }
}
