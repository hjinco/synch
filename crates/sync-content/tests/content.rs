//! Exercise the public file pipeline without a replica, store or runtime.
#![cfg(not(target_arch = "wasm32"))]

use futures_util::FutureExt;
use sha2::{Digest, Sha256};
use std::cell::{Cell, RefCell};
use sync_content::ports;
use sync_content::ports::{Hash as _, Read as _};
use sync_content::{
    ContentRef, Context, Metadata, Operation,
    blob::{
        ContentReader, Fetch, LogicalBytes, ReadRequest, StoredBytes, WholeV2Sizes, decrypt,
        download,
    },
    crypto::Cipher,
    upload::{self, Mode, Prepared},
};
use sync_platform::native_crypto::MappedCrypto;
use zeroize::Zeroizing;

fn cipher() -> Cipher<MappedCrypto> {
    Cipher::new(MappedCrypto::default(), Zeroizing::new(vec![9; 32]))
}

fn digest(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

struct Remote {
    cipher: Cipher<MappedCrypto>,
    blob: Vec<u8>,
    hashed: Cell<usize>,
}

impl ports::Hash for Remote {
    type Error = String;
    type Bytes = Vec<u8>;
    async fn hash(&self, bytes: Vec<u8>) -> Result<(String, Vec<u8>), String> {
        self.hashed.set(self.hashed.get() + 1);
        Ok((digest(&bytes), bytes))
    }
}
impl Fetch for Remote {
    type Crypto = MappedCrypto;
    fn invalid(message: &str) -> String {
        message.into()
    }
    fn cipher(&self) -> &Cipher<MappedCrypto> {
        &self.cipher
    }
    async fn download(&self, _: &str) -> Result<Vec<u8>, String> {
        Ok(self.blob.clone())
    }
}

fn remote(id: &str, body: &[u8]) -> Remote {
    let cipher = cipher();
    let blob = run(cipher.encrypt_blob(&body.to_vec(), id)).unwrap();
    Remote {
        cipher,
        blob,
        hashed: Cell::default(),
    }
}

fn run<F: std::future::Future>(f: F) -> F::Output {
    f.now_or_never().unwrap()
}

#[test]
fn returns_verified_plaintext_and_keeps_the_envelope_only_on_request() {
    let remote = remote("b", b"config");
    let hash = remote
        .hash(b"config".to_vec())
        .now_or_never()
        .unwrap()
        .unwrap()
        .0;
    let kept = run(download(&remote, "b", Some(&hash), "bad", true)).unwrap();
    assert_eq!(kept.bytes, b"config");
    assert_eq!(kept.ciphertext.as_deref(), Some(remote.blob.as_slice()));
    let dropped = run(download(&remote, "b", Some(&hash), "bad", false)).unwrap();
    assert!(dropped.ciphertext.is_none());
}

#[test]
fn verification_uses_the_worker_buffer_and_preserves_hash_errors() {
    let remote = remote("b", b"body");
    let open = || {
        run(decrypt(
            remote.cipher(),
            &remote.blob,
            "b",
            Some("digest"),
            str::to_owned,
        ))
        .unwrap()
    };
    let returned = b"body".to_vec();
    let ptr = returned.as_ptr();
    let (_, bytes) = run(open().verify(
        async |input| {
            assert_eq!(input, returned);
            Ok(("digest".to_owned(), returned))
        },
        || "mismatch",
    ))
    .unwrap();
    assert_eq!(bytes.bytes().as_ptr(), ptr);
    let returned = bytes.into_bytes();
    assert_eq!(returned.as_ptr(), ptr);

    let failed = run(open().verify(async |_| Err("worker closed"), || "mismatch"));
    assert_eq!(failed.err(), Some("worker closed"));
}

#[test]
fn rejects_a_hash_mismatch_a_missing_hash_and_another_blob_identity() {
    let remote = remote("b", b"config");
    assert_eq!(
        run(download(&remote, "b", Some("other"), "bad hash", false)).err(),
        Some("bad hash".into())
    );
    assert_eq!(
        run(download(&remote, "b", None, "bad hash", false)).err(),
        Some("bad hash".into())
    );
    assert!(run(download(&remote, "other blob", None, "bad hash", false)).is_err());
}

#[test]
fn authentication_precedes_hashing_even_when_the_caller_keeps_ciphertext() {
    let mut source = remote("id", b"body");
    let original = source.blob.clone();
    let hash = digest(b"body");
    // Includes the magic, version, nonce, body and every tag byte.
    for offset in 0..original.len() {
        source.blob[offset] ^= 1;
        assert!(
            run(download(&source, "id", Some(&hash), "mismatch", true)).is_err(),
            "offset {offset}"
        );
        source.blob[offset] ^= 1;
    }
    for length in (0..original.len()).rev() {
        source.blob.truncate(length);
        assert!(
            run(download(&source, "id", Some(&hash), "mismatch", false)).is_err(),
            "length {length}"
        );
    }
    assert_eq!(source.hashed.get(), 0);
}

#[test]
fn tracked_reads_select_the_authenticated_id_and_return_the_same_envelope() {
    let remote = remote(ID, b"note");
    let stages = Source::new(b"");
    let envelope = remote.blob.clone();
    let ptr = envelope.as_ptr();
    let expected = digest(b"note");
    let reader = ContentReader {
        hold: Default::default(),
        host: &remote,
        cipher: Remote::cipher,
        invalid: Remote::invalid,
    };
    let verified = run(reader.read_with_stages(
        ReadRequest {
            reference: ContentRef::WholeV2(ID),
            expected_hash: Some(&expected),
            retain_ciphertext: std::convert::identity,
        },
        async move |id| {
            assert_eq!(id, ID);
            Ok(envelope)
        },
        || panic!("correct file"),
        &stages,
        &(),
    ))
    .unwrap();
    assert_eq!(verified.content.bytes(), b"note");
    assert_eq!(verified.ciphertext.as_ptr(), ptr);
    assert_eq!(verified.hash, expected);
    stages.assert_stages(&[("decrypt", true), ("verify", true)]);
}

#[test]
fn failed_and_denied_reads_stop_at_their_stage_without_exposing_plaintext() {
    for failure in ["load", "decrypt", "wrong id", "verify", "mismatch"] {
        let remote = remote(ID, b"note");
        let mut stages = Source::new(b"");
        stages.fail = Some(failure);
        let reader = ContentReader {
            hold: Default::default(),
            host: &remote,
            cipher: Remote::cipher,
            invalid: Remote::invalid,
        };
        let id = if failure == "wrong id" { "another" } else { ID };
        let request = ReadRequest {
            reference: ContentRef::WholeV2(id),
            expected_hash: Some("other digest"),
            retain_ciphertext: drop,
        };
        let error = run(reader.read_with_stages(
            request,
            async |id| {
                stages.check("load")?;
                remote.download(id).await
            },
            || "mismatch".into(),
            &stages,
            &(),
        ))
        .err()
        .unwrap();
        if failure != "wrong id" {
            assert_eq!(error, failure);
        }
        assert_eq!(remote.hashed.get(), usize::from(failure == "mismatch"));
        match failure {
            "load" | "decrypt" => stages.assert_stages(&[]),
            "wrong id" => stages.assert_stages(&[("decrypt", false)]),
            "verify" => stages.assert_stages(&[("decrypt", true)]),
            "mismatch" => stages.assert_stages(&[("decrypt", true), ("verify", false)]),
            _ => unreachable!(),
        }
    }
}

const PATH: &str = "폴더/bin.dat";
const ID: &str = "object-1";

struct Source<'a> {
    body: &'a [u8],
    cipher: Cipher<MappedCrypto>,
    fail: Option<&'static str>,
    stages: RefCell<Vec<(String, bool)>>,
    charged: Cell<f64>,
    observed: Cell<Option<f64>>,
}

impl<'a> Source<'a> {
    fn new(body: &'a [u8]) -> Self {
        Self {
            body,
            cipher: cipher(),
            fail: None,
            stages: Default::default(),
            charged: Default::default(),
            observed: Default::default(),
        }
    }
    fn check(&self, step: &str) -> Result<(), String> {
        if self.fail == Some(step) {
            return Err(step.into());
        }
        Ok(())
    }
    fn prepare(&self, hash: &str, limit: u64, mode: Mode<'_>) -> Result<Prepared<Vec<u8>>, String> {
        let request = upload::Request {
            source: upload::ContentSource {
                read: async || self.read(PATH).await.map(upload::SourceData::Bytes),
                expected_hash: hash,
            },
            file_limit: upload::V2FileLimit::from_policy(limit),
            mode,
        };
        run(upload::prepare(self, request, self, &()))
    }
    fn assert_stages(&self, expected: &[(&str, bool)]) {
        let stages = self.stages.borrow();
        let actual: Vec<_> = stages
            .iter()
            .map(|(stage, ok)| (stage.as_str(), *ok))
            .collect();
        assert_eq!(actual, expected);
    }
}

impl sync_resources::memory::Reservation for Source<'_> {
    type Error = String;
    fn retain(&self, bytes: f64) -> Result<(), String> {
        self.check("memory")?;
        self.charged.set(self.charged.get() + bytes);
        Ok(())
    }
    fn pin(&self) -> Result<sync_resources::memory::Hold, Self::Error> {
        Ok(Default::default())
    }
    fn release(&self) {
        panic!("the caller owns the reservation")
    }
}
impl ports::Read for Source<'_> {
    async fn read(&self, path: &str) -> Result<Vec<u8>, String> {
        assert_eq!(path, PATH);
        self.check("read")?;
        Ok(self.body.to_vec())
    }
}
impl ports::Hash for Source<'_> {
    type Error = String;
    type Bytes = Vec<u8>;
    async fn hash(&self, bytes: Vec<u8>) -> Result<(String, Vec<u8>), String> {
        self.check("hash")?;
        Ok((digest(&bytes), bytes))
    }
}
impl ports::Stages<String> for Source<'_> {
    type Transfer = ();
    async fn begin(&self, _: &(), stage: &str) -> Result<(), String> {
        if matches!(stage, "decrypt" | "verify") {
            self.check(stage)?;
        }
        if stage == "read" {
            self.check("read admission")?;
        }
        if stage == "encrypt" {
            self.check("admission")?;
        }
        Ok(())
    }
    fn end(&self, _: &(), stage: &str, ok: bool) -> Result<(), String> {
        self.stages.borrow_mut().push((stage.into(), ok));
        if stage == "encrypt" || !ok {
            self.check("diagnostics")?;
        }
        Ok(())
    }
}

impl upload::Host for Source<'_> {
    type Crypto = MappedCrypto;
    fn invalid(message: &str) -> String {
        message.into()
    }
    fn cipher(&self) -> &Cipher<MappedCrypto> {
        &self.cipher
    }
    fn observe(&self, _: &(), size: f64) {
        self.observed.set(Some(size));
    }
}

#[test]
fn empty_and_binary_files_round_trip_between_independent_hosts_at_the_exact_limit() {
    for body in [b"".as_slice(), &[0, 255, 1, 128], "동기화\n".as_bytes()] {
        let source = Source::new(body);
        let hash = digest(body);
        let expected = WholeV2Sizes::for_upload(LogicalBytes(body.len() as f64));
        let context = Context::pending("entry", Operation::Upsert, Some(ID), 7).unwrap();
        let meta = Metadata {
            path: PATH.into(),
            hash: Some(hash.clone()),
        };
        let envelope = run(source.cipher.encrypt_metadata(&meta, &context)).unwrap();
        let Prepared::Encrypted(blob) = source
            .prepare(&hash, expected.stored().0, Mode::Encrypt { blob_id: ID })
            .unwrap()
        else {
            panic!("a matching file must produce ciphertext")
        };
        assert_eq!(StoredBytes(blob.len() as u64), expected.stored());
        assert_eq!(source.observed.get(), Some(body.len() as f64));
        assert_eq!(source.charged.get(), expected.upload_working_bytes().0);
        source.assert_stages(&[("read", true), ("verify", true), ("encrypt", true)]);
        let reader = Remote {
            cipher: cipher(),
            blob,
            hashed: Cell::default(),
        };
        let metadata = run(reader.cipher.decrypt_metadata(&envelope, &context)).unwrap();
        assert_eq!(metadata.path, PATH);
        let verified = run(download(
            &reader,
            ID,
            metadata.hash.as_deref(),
            "mismatch",
            false,
        ))
        .unwrap();
        assert_eq!(verified.bytes, body);
        assert_eq!(verified.hash, hash);
        assert_eq!(reader.hashed.get(), 1);
    }
}

#[test]
fn both_modes_report_edits_before_size_and_never_encrypt_an_oversized_file() {
    let body = b"changed";
    let hash = digest(body);
    let actual = WholeV2Sizes::for_upload(LogicalBytes(body.len() as f64));
    for mode in [Mode::VerifyOnly, Mode::Encrypt { blob_id: ID }] {
        let source = Source::new(body);
        assert_eq!(
            source.prepare("old", 1, mode),
            Ok(Prepared::Changed {
                hash: hash.clone(),
                sizes: actual.clone()
            })
        );
        source.assert_stages(&[("read", true), ("verify", false)]);
    }
    for mode in [Mode::VerifyOnly, Mode::Encrypt { blob_id: ID }] {
        let source = Source::new(body);
        assert_eq!(
            source.prepare(&hash, actual.stored().0 - 1, mode),
            Ok(Prepared::TooLarge {
                stored_bytes: actual.stored()
            })
        );
        source.assert_stages(&[("read", true), ("verify", true)]);
    }
}

#[test]
fn reuse_still_reads_and_hashes_the_source_without_sealing_it() {
    let source = Source::new(b"existing");
    assert_eq!(
        source.prepare(&digest(source.body), 0, Mode::VerifyOnly),
        Ok(Prepared::Verified)
    );
    source.assert_stages(&[("read", true), ("verify", true)]);
}

#[test]
fn a_plan_cap_only_limits_the_stored_v2_envelope() {
    let capped = upload::V2FileLimit::from_policy(100);
    assert_eq!(capped.exceeded_by(StoredBytes(100)), None);
    assert_eq!(capped.exceeded_by(StoredBytes(101)), Some(100));
    assert!(!capped.allows_retry(None));
    assert!(capped.allows_retry(Some(StoredBytes(100))));
    assert!(!capped.allows_retry(Some(StoredBytes(101))));
    let unlimited = upload::V2FileLimit::from_policy(0);
    assert!(unlimited.allows_retry(None));
    assert_eq!(unlimited.exceeded_by(StoredBytes(u64::MAX)), None);
}

#[test]
fn streamed_verification_has_the_same_change_and_size_checks_without_a_whole_buffer() {
    let mut host = Source::new(b"unused");
    host.fail = Some("hash");
    let hash = digest(b"abc");
    let verify = |expected: &str, len, limit, mode| {
        let request = upload::Request {
            source: upload::ContentSource {
                read: async || {
                    Ok(upload::SourceData::Digest {
                        hash: hash.clone(),
                        len,
                    })
                },
                expected_hash: expected,
            },
            file_limit: upload::V2FileLimit::from_policy(limit),
            mode,
        };
        run(upload::prepare(&host, request, &host, &()))
    };
    let sizes = WholeV2Sizes::for_upload(LogicalBytes(3.));
    assert_eq!(
        verify(&hash, 3, sizes.stored().0, Mode::VerifyOnly),
        Ok(Prepared::Verified)
    );
    assert_eq!(host.observed.get(), Some(3.));
    assert_eq!(host.charged.get(), 0.);
    assert_eq!(
        verify(&hash, 3, 1, Mode::VerifyOnly),
        Ok(Prepared::TooLarge {
            stored_bytes: sizes.stored()
        })
    );
    assert_eq!(
        verify("old", 3, 1, Mode::VerifyOnly),
        Ok(Prepared::Changed {
            hash: hash.clone(),
            sizes
        })
    );
    assert!(
        verify(
            &hash,
            sync_platform::MAX_SAFE_INTEGER + 1,
            0,
            Mode::VerifyOnly
        )
        .is_err()
    );
    assert!(verify(&hash, 3, 0, Mode::Encrypt { blob_id: ID }).is_err());
}

#[test]
fn host_failures_stop_the_pipeline_and_close_only_admitted_stages() {
    for (step, stages) in [
        ("read", &[("read", false)][..]),
        ("memory", &[("read", false)]),
        ("hash", &[("read", true), ("verify", false)]),
        ("admission", &[("read", true), ("verify", true)]),
        (
            "diagnostics",
            &[("read", true), ("verify", true), ("encrypt", true)],
        ),
    ] {
        let mut source = Source::new(b"data");
        source.fail = Some(step);
        assert_eq!(
            source.prepare(&digest(source.body), 0, Mode::Encrypt { blob_id: ID }),
            Err(step.into())
        );
        source.assert_stages(stages);
    }
}

#[test]
fn upload_charges_the_callers_grant_until_explicit_release() {
    use sync_content::memory::ByteBudget;
    use sync_resources::memory::Reservation;

    let source = Source::new(b"growing");
    let hash = digest(source.body);
    let request = || upload::Request {
        source: upload::ContentSource {
            read: async || source.read(PATH).await.map(upload::SourceData::Bytes),
            expected_hash: &hash,
        },
        file_limit: upload::V2FileLimit::from_policy(0),
        mode: Mode::Encrypt { blob_id: ID },
    };
    let limit = WholeV2Sizes::for_upload(LogicalBytes(source.body.len() as f64))
        .upload_working_bytes()
        .0;
    let budget = ByteBudget::<Vec<u8>, String>::new(Some(limit), str::to_owned).unwrap();
    let grant = run(budget.request(1.)).unwrap();
    let peer = grant.clone();
    let prepared = run(upload::prepare(&source, request(), &grant, &())).unwrap();
    assert!(matches!(prepared, Prepared::Encrypted(_)));
    let mut next = std::pin::pin!(budget.request(1.));
    assert!(next.as_mut().now_or_never().is_none());
    drop(prepared);
    peer.release();
    let _next = run(next).unwrap();

    // A stale handle must stop before hashing or sealing a new payload.
    source.stages.borrow_mut().clear();
    assert_eq!(
        run(upload::prepare(&source, request(), &grant, &())),
        Err("Content reservation was released.".into())
    );
    source.assert_stages(&[("read", false)]);
}

#[test]
fn denied_read_does_not_invoke_the_source() {
    let mut host = Source::new(b"");
    host.fail = Some("read admission");
    let invoked = Cell::new(false);
    let request = upload::Request {
        source: upload::ContentSource {
            read: || {
                invoked.set(true);
                std::future::ready(Ok(upload::SourceData::Bytes(Vec::new())))
            },
            expected_hash: "unused",
        },
        file_limit: upload::V2FileLimit::from_policy(0),
        mode: Mode::VerifyOnly,
    };
    assert_eq!(
        run(upload::prepare(&host, request, &host, &())),
        Err("read admission".to_owned())
    );
    assert!(!invoked.get());
    host.assert_stages(&[]);
}

#[test]
fn upload_reads_only_the_selected_source_and_rechecks_it_before_reuse() {
    let mut host = Source::new(b"other file");
    host.fail = Some("read");
    let mut reader = Source::new(b"selected");
    reader.fail = Some("hash");
    let hash = digest(reader.body);
    let verify = |reader: &Source<'_>| {
        let request = upload::Request {
            source: upload::ContentSource {
                read: async || reader.read(PATH).await.map(upload::SourceData::Bytes),
                expected_hash: &hash,
            },
            file_limit: upload::V2FileLimit::from_policy(0),
            mode: Mode::VerifyOnly,
        };
        run(upload::prepare(&host, request, &host, &()))
    };
    assert_eq!(verify(&reader), Ok(Prepared::Verified));
    reader.body = b"changed";
    assert_eq!(
        verify(&reader),
        Ok(Prepared::Changed {
            hash: digest(reader.body),
            sizes: WholeV2Sizes::for_upload(LogicalBytes(reader.body.len() as f64)),
        })
    );
    reader.fail = Some("read");
    assert_eq!(verify(&reader), Err("read".to_owned()));
    host.assert_stages(&[
        ("read", true),
        ("verify", true),
        ("read", true),
        ("verify", false),
        ("read", false),
    ]);
}

#[test]
fn whole_reader_rejects_v3_before_loading_bytes() {
    let source = remote(ID, b"note");
    for reference in [ContentRef::Block(ID), ContentRef::Manifest(ID)] {
        let reader = ContentReader {
            hold: Default::default(),
            host: &source,
            cipher: Remote::cipher,
            invalid: Remote::invalid,
        };
        let request = ReadRequest {
            reference,
            expected_hash: None,
            retain_ciphertext: |_| (),
        };
        assert!(
            run(reader.read(
                request,
                async |_| panic!("unexpected I/O"),
                || panic!("unexpected hash")
            ))
            .is_err()
        );
    }
    assert_eq!(source.hashed.get(), 0);
}

#[test]
fn cancelled_v2_verification_keeps_the_plaintext_worker_charged() {
    use sync_resources::memory::{ByteBudget, Hold, Reservation};

    struct Worker {
        cipher: Cipher<MappedCrypto>,
        pending: RefCell<Option<(Vec<u8>, Hold)>>,
    }
    impl ports::Hash for Worker {
        type Error = String;
        type Bytes = Vec<u8>;
        async fn hash(&self, bytes: Vec<u8>) -> Result<(String, Vec<u8>), String> {
            self.hash_held(bytes, Hold::default()).await
        }
        async fn hash_held(&self, bytes: Vec<u8>, hold: Hold) -> Result<(String, Vec<u8>), String> {
            self.pending.replace(Some((bytes, hold)));
            std::future::pending().await
        }
    }

    let Remote { cipher, blob, .. } = remote(ID, b"note");
    let worker = Worker {
        cipher,
        pending: RefCell::default(),
    };
    let size = WholeV2Sizes::download_working_bytes(StoredBytes(blob.len() as u64)).0;
    let budget = ByteBudget::<Vec<u8>, String>::new(Some(size), str::to_owned).unwrap();
    let grant = run(budget.request(size)).unwrap();
    grant.retain(size).unwrap();
    let reader = ContentReader {
        host: &worker,
        hold: grant.pin().unwrap(),
        cipher: |w| &w.cipher,
        invalid: str::to_owned,
    };
    let digest = digest(b"note");
    let read = reader.read(
        ReadRequest {
            reference: ContentRef::WholeV2(ID),
            expected_hash: Some(&digest),
            retain_ciphertext: drop,
        },
        async move |_| Ok(blob),
        || panic!("worker should still be running"),
    );
    assert!(read.now_or_never().is_none());
    grant.release();
    let next = budget.request(1.);
    assert_eq!(budget.pending(), 1);
    assert_eq!(budget.usage().retained, size);
    assert_eq!(worker.pending.borrow().as_ref().unwrap().0, b"note");
    worker.pending.take();
    drop(run(next).unwrap());
    assert_eq!(budget.usage().reserved, 0.);
}
