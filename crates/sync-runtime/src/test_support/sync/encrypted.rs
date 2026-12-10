//! Native buffer and transfer primitives for encrypted pulls.
//! The production Payloads implementation authenticates, verifies and caches them.
use super::*;
use crate::{crypto::Cipher, test_support::TestCrypto};

pub(super) type Budget = crate::memory::ByteBudget<Vec<u8>, String>;
pub(super) type Reservation = crate::memory::ContentReservation<Vec<u8>, String>;

pub(super) struct Downloads {
    pub cipher: Cipher<TestCrypto>,
    pub blobs: std::rc::Rc<RefCell<HashMap<String, Vec<u8>>>>,
}

// Downloads and journal replay see the same local files and encrypted base cache.
pub(super) struct Host<T> {
    pub context: T,
    pub budget: Budget,
    pub files: disk::Files,
    spellings: std::rc::Rc<roundtrip::aliases::Spellings>,
    pub cached: disk::Cache,
    cannot_compare: std::rc::Rc<Cell<bool>>,
    tables: std::rc::Rc<store::fixture::Memory>,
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

impl<T> sync_platform::Content for Host<T> {
    type Error = String;
    type Bytes = Vec<u8>;
    type Reservation = encrypted::Reservation;
    type Transfer = ();
    type Reader = ();
    async fn open_reader(&self) -> std::result::Result<Option<()>, Self::Error> {
        Ok(None)
    }
    async fn hash_stream(
        &self,
        _: &(),
        _: &str,
        _: f64,
    ) -> std::result::Result<String, Self::Error> {
        unreachable!()
    }
    fn retain(&self, r: &Self::Reservation, bytes: f64) -> Result<()> {
        r.retain(bytes)
    }
    fn release(&self, r: &Self::Reservation) {
        r.release()
    }
    async fn read(&self, path: &str) -> Result<Vec<u8>> {
        Ok(self.files.borrow()[&self.existing(path)?].clone())
    }
    async fn hash(&self, bytes: Vec<u8>) -> Result<(String, Vec<u8>)> {
        Ok((disk::hash(&bytes), bytes))
    }
    async fn begin(&self, _: &(), _: &str) -> Result<()> {
        Ok(())
    }
    fn end(&self, _: &(), _: &str, _: bool) -> std::result::Result<(), Self::Error> {
        Ok(())
    }
}

impl<T> sync_platform::VaultContent for Host<T> {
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
    async fn download(&self, id: &str, _: &()) -> Result<Vec<u8>> {
        self.context
            .blobs
            .borrow()
            .get(id)
            .cloned()
            .ok_or_else(|| format!("Missing blob {id}"))
    }
    fn check(&self) -> Result<()> {
        Ok(())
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
