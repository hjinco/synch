use std::cell::{Cell, RefCell};
use sync_content::crypto::Cipher;
use sync_content::ports;

use crate::test_support::Gate;
use crate::test_support::TestCrypto;
use sha2::{Digest, Sha256};
use zeroize::Zeroizing;

use super::*;

#[derive(Default)]
pub(crate) struct Fake {
    pub(crate) gate: Gate,
    pub(crate) fail_upload: Cell<bool>,
    pub(crate) attempts: Cell<usize>,
    pub(crate) file: Vec<u8>,
    pub(super) reserved: RefCell<Vec<f64>>,
    pub(super) retained: RefCell<Vec<f64>>,
    pub(super) log: RefCell<Vec<String>>,
    cache: std::cell::OnceCell<sync_resources::memory::CiphertextCache<Vec<u8>, String>>,
    pub(crate) uploaded: Cell<Option<Uploaded>>,
    pub(super) cipher: Option<Cipher<TestCrypto>>,
}

pub(crate) fn sha(bytes: &[u8]) -> String {
    Sha256::digest(bytes)
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

pub(crate) fn fake(body: &[u8]) -> Fake {
    Fake {
        file: body.to_vec(),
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

impl Reservation for &Fake {
    type Error = String;
    fn retain(&self, bytes: f64) -> Result<(), String> {
        self.retained.borrow_mut().push(bytes);
        Ok(())
    }
    fn pin(&self) -> Result<sync_resources::memory::Hold, Self::Error> {
        Ok(Default::default())
    }
    fn release(&self) {
        self.record("release");
    }
}
impl ports::Read for &Fake {
    async fn read(&self, _: &str) -> Result<Vec<u8>, String> {
        self.record("read");
        Ok(self.file.clone())
    }
}
impl ports::Hash for &Fake {
    type Error = String;
    type Bytes = Vec<u8>;
    async fn hash(&self, bytes: Vec<u8>) -> Result<(String, Vec<u8>), String> {
        Ok((sha(&bytes), bytes))
    }
}
impl ports::Stages<String> for &Fake {
    type Transfer = ();
    async fn begin(&self, _: &(), stage: &str) -> Result<(), String> {
        self.record(format!("begin {stage}"));
        Ok(())
    }
    fn end(&self, _: &(), stage: &str, ok: bool) -> Result<(), String> {
        self.record(format!("end {stage} {ok}"));
        Ok(())
    }
}

impl ContentHost for &Fake {
    type Crypto = TestCrypto;

    fn invalid(message: &str) -> String {
        message.into()
    }
    fn cipher(&self) -> &Cipher<TestCrypto> {
        self.cipher.as_ref().expect("fake hosts have a cipher")
    }
    fn observe(&self, _: &(), bytes: f64) {
        self.record(format!("observe {bytes}"));
    }
}
impl<'a> Host for &'a Fake {
    type Reservation = &'a Fake;
    async fn reserve(&self, bytes: f64) -> Result<Self::Reservation, String> {
        self.reserved.borrow_mut().push(bytes);
        Ok(*self)
    }
    async fn read_for_verification(
        &self,
        _: &str,
        _hold: sync_resources::memory::Hold,
    ) -> Result<upload::SourceData<Vec<u8>>, String> {
        self.record("digest");
        Ok(upload::SourceData::Digest {
            hash: sha(&self.file),
            len: self.file.len() as u64,
        })
    }
    async fn upload(
        &self,
        blob: &str,
        _: &str,
        _: Vec<u8>,
        _hold: sync_resources::memory::Hold,
        _: &(),
    ) -> Result<Uploaded, String> {
        self.record(format!("upload {blob}"));
        self.attempts.set(self.attempts.get() + 1);
        self.gate.wait().await;
        if self.fail_upload.replace(false) {
            return Err("upload failed".into());
        }
        Ok(self.uploaded.get().unwrap_or(Uploaded::Ready))
    }
    fn retry_cache(&self) -> &sync_resources::memory::CiphertextCache<Vec<u8>, String> {
        self.cache.get_or_init(|| {
            sync_resources::memory::ByteBudget::new(None, str::to_owned)
                .unwrap()
                .create_cache(crate::session::RETRY_CACHE_BYTES)
                .unwrap()
        })
    }
}
