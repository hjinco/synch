use std::cell::{Cell, RefCell};

use crate::test_support::Gate;
use crate::test_support::TestCrypto;
use sha2::{Digest, Sha256};
use zeroize::Zeroizing;

use super::*;

pub(super) const CHUNK: f64 = crate::memory::FILE_CHUNK_BYTES as f64;

#[derive(Default)]
pub(crate) struct Fake {
    pub(crate) gate: Gate,
    pub(crate) fail_upload: Cell<bool>,
    pub(crate) attempts: Cell<usize>,
    pub(crate) file: Vec<u8>,
    /// Streaming applies to files larger than one chunk.
    streams: bool,
    pub(super) reserved: RefCell<Vec<f64>>,
    pub(super) retained: RefCell<Vec<f64>>,
    pub(super) log: RefCell<Vec<String>>,
    cache: std::cell::OnceCell<crate::memory::RetryCache<Vec<u8>, String>>,
    pub(crate) uploaded: Cell<Option<Uploaded>>,
    pub(super) cipher: Option<Cipher<TestCrypto>>,
}

pub(crate) fn sha(bytes: &[u8]) -> String {
    Sha256::digest(bytes)
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

pub(crate) fn fake(body: &[u8], streams: bool) -> Fake {
    Fake {
        file: body.to_vec(),
        streams,
        cipher: Some(Cipher::new(
            TestCrypto::default(),
            Zeroizing::new(vec![3; 32]),
        )),
        ..Default::default()
    }
}

impl Fake {
    fn record(&self, event: impl Into<String>) {
        self.log.borrow_mut().push(event.into());
    }
}

impl sync_platform::Content for &Fake {
    type Error = String;
    type Bytes = Vec<u8>;
    type Reservation = ();
    type Transfer = ();
    type Reader = ();
    async fn open_reader(&self) -> std::result::Result<Option<()>, Self::Error> {
        Ok(self.streams.then_some(()))
    }
    async fn hash_stream(&self, _: &(), _: &str, _: f64) -> Result<String, String> {
        self.record("hash stream");
        Ok(sha(&self.file))
    }
    fn retain(&self, _: &(), bytes: f64) -> Result<(), String> {
        self.retained.borrow_mut().push(bytes);
        Ok(())
    }
    fn release(&self, _: &()) {
        self.record("release");
    }
    async fn read(&self, _: &str) -> Result<Vec<u8>, String> {
        self.record("read");
        Ok(self.file.clone())
    }
    async fn hash(&self, bytes: Vec<u8>) -> Result<(String, Vec<u8>), String> {
        Ok((sha(&bytes), bytes))
    }
    async fn begin(&self, _: &(), stage: &str) -> Result<(), String> {
        self.record(format!("begin {stage}"));
        Ok(())
    }
    fn end(&self, _: &(), stage: &str, ok: bool) -> Result<(), String> {
        self.record(format!("end {stage} {ok}"));
        Ok(())
    }
}
impl Host for &Fake {
    type Crypto = TestCrypto;

    fn invalid(message: &str) -> String {
        message.into()
    }
    fn cipher(&self) -> &Cipher<TestCrypto> {
        self.cipher.as_ref().expect("fake hosts have a cipher")
    }
    async fn reserve(&self, bytes: f64) -> Result<(), String> {
        self.reserved.borrow_mut().push(bytes);
        Ok(())
    }
    async fn seal_stream(
        &self,
        _: &(),
        _: &str,
        _: f64,
        blob: &str,
    ) -> Result<(String, Vec<u8>), String> {
        self.record("seal stream");
        let bytes = self.file.clone();
        let sealed = self
            .cipher()
            .encrypt_blob(&bytes, blob)
            .await
            .map_err(|_| "seal")?;
        Ok((sha(&bytes), sealed))
    }
    fn observe(&self, _: &(), bytes: f64) {
        self.record(format!("observe {bytes}"));
    }
    async fn upload(&self, blob: &str, _: &str, _: &Vec<u8>, _: &()) -> Result<Uploaded, String> {
        self.record(format!("upload {blob}"));
        self.attempts.set(self.attempts.get() + 1);
        self.gate.wait().await;
        if self.fail_upload.replace(false) {
            return Err("upload failed".into());
        }
        Ok(self.uploaded.get().unwrap_or(Uploaded::Ready))
    }
    fn retry_cache(&self) -> &crate::memory::RetryCache<Vec<u8>, String> {
        self.cache.get_or_init(|| {
            crate::memory::ByteBudget::new(None, str::to_owned)
                .unwrap()
                .create_retry_cache()
                .unwrap()
        })
    }
}
