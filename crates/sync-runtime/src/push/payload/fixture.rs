use std::cell::{Cell, RefCell};

use crate::test_support::Gate;
use sha2::{Digest, Sha256};
use sync_native::{CryptoError, NativeCrypto};
use zeroize::Zeroizing;

use super::*;

pub(super) const CHUNK: f64 = 4.0;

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
    pub(super) kept: RefCell<Option<Vec<u8>>>,
    pub(crate) uploaded: Cell<Option<Uploaded>>,
    pub(super) cipher: Option<Cipher<Mapped>>,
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
            Mapped(NativeCrypto),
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
    fn end(&self, _: &(), stage: &str, ok: bool) {
        self.record(format!("end {stage} {ok}"));
    }
}
impl Host for &Fake {
    type Crypto = Mapped;

    fn invalid(message: &str) -> String {
        message.into()
    }
    fn cipher(&self) -> &Cipher<Mapped> {
        self.cipher.as_ref().expect("fake hosts have a cipher")
    }
    async fn reserve(&self, bytes: f64) -> Result<(), String> {
        self.reserved.borrow_mut().push(bytes);
        Ok(())
    }
    type Reader = ();
    async fn reader(&self, size: f64) -> Result<Option<((), f64)>, String> {
        Ok((self.streams && size > CHUNK).then_some(((), CHUNK)))
    }
    async fn hash_stream(&self, _: &(), _: &str, _: f64) -> Result<String, String> {
        self.record("hash stream");
        Ok(sha(&self.file))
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
    fn retained(&self, _: &str, _: &str) -> Option<Vec<u8>> {
        self.kept.borrow().clone()
    }
    fn retain_blob(&self, _: &str, _: &str, bytes: &Vec<u8>) {
        *self.kept.borrow_mut() = Some(bytes.clone());
    }
}

/// NativeCrypto with the fake host's string errors.
pub(crate) struct Mapped(NativeCrypto);

fn map(error: CryptoError) -> String {
    error.to_string()
}

impl Crypto for Mapped {
    type Error = String;
    type Bytes = Vec<u8>;
    type Secret = <NativeCrypto as Crypto>::Secret;
    type Key = <NativeCrypto as Crypto>::Key;
    async fn derive_aes_key(&self, secret: &Self::Secret, info: &str) -> Result<Self::Key, String> {
        self.0.derive_aes_key(secret, info).await.map_err(map)
    }
    async fn seal(
        &self,
        key: &Self::Key,
        nonce: &[u8; sync_platform::AES_GCM_NONCE_BYTES],
        aad: &[u8],
        header: &[u8],
        plaintext: &Vec<u8>,
    ) -> Result<Vec<u8>, String> {
        self.0
            .seal(key, nonce, aad, header, plaintext)
            .await
            .map_err(map)
    }
    async fn open(
        &self,
        key: &Self::Key,
        nonce: &[u8; sync_platform::AES_GCM_NONCE_BYTES],
        aad: &[u8],
        sealed: &Vec<u8>,
        start: usize,
    ) -> Result<Vec<u8>, String> {
        self.0
            .open(key, nonce, aad, sealed, start)
            .await
            .map_err(map)
    }
    fn random(&self, out: &mut [u8]) -> Result<(), String> {
        self.0.random(out).map_err(map)
    }
}
