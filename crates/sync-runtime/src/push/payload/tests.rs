use std::cell::{Cell, RefCell};

use futures_util::FutureExt;
use sha2::{Digest, Sha256};
use sync_native::{CryptoError, NativeCrypto};
use zeroize::Zeroizing;

use super::*;

const CHUNK: f64 = 4.0;

#[derive(Default)]
struct Fake {
    file: RefCell<Vec<u8>>,
    /// Streaming applies to files larger than one chunk.
    streams: bool,
    reserved: RefCell<Vec<f64>>,
    retained: RefCell<Vec<f64>>,
    log: RefCell<Vec<String>>,
    kept: RefCell<Option<Vec<u8>>>,
    uploaded: Cell<Option<Uploaded>>,
    cipher: Option<Cipher<Mapped>>,
}

fn sha(bytes: &[u8]) -> String {
    Sha256::digest(bytes)
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

fn fake(body: &[u8], streams: bool) -> Fake {
    Fake {
        file: RefCell::new(body.to_vec()),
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
        Ok(self.file.borrow().clone())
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
        Ok(sha(&self.file.borrow()))
    }
    async fn seal_stream(
        &self,
        _: &(),
        _: &str,
        _: f64,
        blob: &str,
    ) -> Result<(String, Vec<u8>), String> {
        self.record("seal stream");
        let bytes = self.file.borrow().clone();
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
struct Mapped(NativeCrypto);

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

fn run<F: std::future::Future>(future: F) -> F::Output {
    future
        .now_or_never()
        .expect("the fake host completes synchronously")
}

fn upload<'a>(host: &'a Fake, hash: &str, known: Option<f64>, limit: u64) -> Upload<&'a Fake> {
    let request = Request {
        path: "a.bin",
        blob_id: "blob",
        hash,
        metadata: "sealed metadata",
        plaintext_bytes: known,
        limit,
    };
    run(Upload::reserve(host, request, ())).unwrap()
}

#[test]
fn a_whole_read_is_verified_before_it_is_encrypted_and_uploaded() {
    let host = fake(b"hello", false);
    let hash = sha(b"hello");
    let up = upload(&host, &hash, Some(5.0), 0);

    assert_eq!(run(up.verify(true)), Ok(UploadResult::Ready));
    assert_eq!(run(up.upload()), Ok(UploadResult::Ready));
    let sealed = up.ciphertext().unwrap();
    assert_eq!(
        run(host.cipher.as_ref().unwrap().decrypt_blob(&sealed, "blob")).unwrap(),
        b"hello"
    );
    let stored = encrypted_blob_size(5) as f64;
    assert_eq!(*host.reserved.borrow(), [5.0 + 3.0 * stored]);
    assert_eq!(*host.retained.borrow(), [5.0 + 3.0 * stored]);
    assert_eq!(
        *host.log.borrow(),
        [
            "begin read",
            "read",
            "observe 5",
            "end read true",
            "begin verify",
            "end verify true",
            "begin encrypt",
            "end encrypt true",
            "upload blob",
        ]
    );
}

#[test]
fn a_changed_file_reports_its_new_hash_without_encrypting() {
    let host = fake(b"edited", false);
    let up = upload(&host, "stale hash", None, 0);

    assert_eq!(
        run(up.verify(true)),
        Ok(UploadResult::Changed {
            hash: sha(b"edited"),
            sizes: sizes(6.0)
        })
    );
    assert!(up.ciphertext().is_none());
    assert!(host.log.borrow().contains(&"end verify false".to_owned()));
    assert!(!host.log.borrow().iter().any(|e| e.contains("encrypt")));
}

#[test]
fn files_over_the_server_limit_are_reported_after_verification() {
    let host = fake(b"0123456789", false);
    let hash = sha(b"0123456789");
    let limit = encrypted_blob_size(9) as u64;
    let up = upload(&host, &hash, None, limit);
    assert_eq!(
        run(up.verify(true)),
        Ok(UploadResult::TooLarge {
            stored_bytes: encrypted_blob_size(10) as u64
        })
    );

    let streamed = fake(b"0123456789", true);
    let up = upload(&streamed, &hash, Some(10.0), limit);
    assert_eq!(
        run(up.verify(true)),
        Ok(UploadResult::TooLarge {
            stored_bytes: encrypted_blob_size(10) as u64
        })
    );
    // An oversized file is hashed, never sealed.
    assert!(streamed.log.borrow().contains(&"hash stream".to_owned()));
    assert!(!streamed.log.borrow().contains(&"seal stream".to_owned()));
}

#[test]
fn large_files_stream_through_one_hash_and_seal_pass() {
    let host = fake(b"0123456789", true);
    let hash = sha(b"0123456789");
    let up = upload(&host, &hash, Some(10.0), 0);

    assert_eq!(run(up.verify(true)), Ok(UploadResult::Ready));
    let stored = encrypted_blob_size(10) as f64;
    assert_eq!(*host.reserved.borrow(), [2.0 * stored + 2.0 * CHUNK]);
    assert!(host.retained.borrow().is_empty());
    assert_eq!(
        *host.log.borrow(),
        ["begin encrypt", "seal stream", "end encrypt true"]
    );
    assert!(up.ciphertext().is_some());
}

#[test]
fn a_retry_reuses_retained_ciphertext_but_still_verifies_the_file() {
    let host = fake(b"hello", false);
    let hash = sha(b"hello");
    *host.kept.borrow_mut() = Some(b"old ciphertext".to_vec());
    let up = upload(&host, &hash, Some(5.0), 0);

    assert_eq!(up.cached(), Ok(true));
    assert_eq!(run(up.verify(false)), Ok(UploadResult::Ready));
    assert_eq!(up.ciphertext().as_deref(), Some(&b"old ciphertext"[..]));
    assert!(host.log.borrow().contains(&"read".to_owned()));
    assert!(!host.log.borrow().iter().any(|e| e.contains("encrypt")));

    up.finish(false).unwrap();
    assert!(up.ciphertext().is_none());
    up.finish(true).unwrap();
    up.release();
    assert_eq!(
        host.log.borrow().last().map(String::as_str),
        Some("release")
    );
}

#[test]
fn rejected_uploads_map_to_quota_and_size_results() {
    let host = fake(b"hello", false);
    let hash = sha(b"hello");
    let up = upload(&host, &hash, None, 0);
    assert_eq!(
        run(up.upload()),
        Err("Upload needs a verified encrypted payload.".into())
    );
    run(up.verify(true)).unwrap();
    host.uploaded.set(Some(Uploaded::Quota));
    assert_eq!(run(up.upload()), Ok(UploadResult::Quota));
    host.uploaded.set(Some(Uploaded::TooLarge));
    assert_eq!(
        run(up.upload()),
        Ok(UploadResult::TooLarge {
            stored_bytes: encrypted_blob_size(5) as u64
        })
    );
}

#[test]
fn sizes_count_past_4_gib_and_change_only_working_memory_between_readers() {
    let large = sizes(2f64.powi(32) + 17.0);
    assert_eq!(
        large.stored_bytes,
        (1 << 32) + 17 + encrypted_blob_size(0) as u64
    );
    let stored = large.stored_bytes as f64;
    assert_eq!(
        working_bytes(&large, None),
        large.plaintext_bytes + 3.0 * stored
    );
    assert_eq!(
        working_bytes(&large, Some(CHUNK)),
        2.0 * stored + 2.0 * CHUNK
    );
    for plaintext in [0usize, 1, 64] {
        assert_eq!(
            sizes(plaintext as f64).stored_bytes,
            encrypted_blob_size(plaintext) as u64
        );
    }
    assert_eq!(oversized(&sizes(10.0), 0), None);
    assert_eq!(oversized(&sizes(10.0), sizes(10.0).stored_bytes), None);
}

#[test]
fn upload_rejections_distinguish_quota_from_file_size_only_for_413() {
    assert_eq!(
        Uploaded::rejection(413, "quota_exceeded"),
        Some(Uploaded::Quota)
    );
    assert_eq!(Uploaded::rejection(413, ""), Some(Uploaded::TooLarge));
    assert_eq!(Uploaded::rejection(503, "quota_exceeded"), None);
}
