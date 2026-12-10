use super::{fixture::*, *};
use futures_util::FutureExt;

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

    let size = crate::memory::FILE_CHUNK_BYTES as usize + 1;
    let streamed = fake(&vec![0; size], true);
    let hash = sha(&streamed.file);
    let up = upload(&streamed, &hash, Some(size as f64), limit);
    assert_eq!(
        run(up.verify(true)),
        Ok(UploadResult::TooLarge {
            stored_bytes: encrypted_blob_size(size) as u64
        })
    );
    // An oversized file is hashed, never sealed.
    assert!(streamed.log.borrow().contains(&"hash stream".to_owned()));
    assert!(!streamed.log.borrow().contains(&"seal stream".to_owned()));
}

#[test]
fn large_files_stream_through_one_hash_and_seal_pass() {
    let size = crate::memory::FILE_CHUNK_BYTES as usize + 1;
    let host = fake(&vec![0; size], true);
    let hash = sha(&host.file);
    let up = upload(&host, &hash, Some(size as f64), 0);
    assert_eq!(run(up.verify(true)), Ok(UploadResult::Ready));
    let stored = encrypted_blob_size(size) as f64;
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
    (&host).retry_cache().put(
        "vault",
        "blob",
        "sealed metadata",
        &b"old ciphertext".to_vec(),
    );
    let up = upload(&host, &hash, Some(5.0), 0);

    assert!(!up.cached("other vault"));
    assert!(up.cached("vault"));
    assert_eq!(run(up.verify(false)), Ok(UploadResult::Ready));
    assert_eq!(up.ciphertext().as_deref(), Some(&b"old ciphertext"[..]));
    assert!(host.log.borrow().contains(&"read".to_owned()));
    assert!(!host.log.borrow().iter().any(|e| e.contains("encrypt")));

    up.finish("vault", false);
    assert!(up.ciphertext().is_none());
    up.finish("vault", true);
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
        working_bytes(&large, false),
        large.plaintext_bytes + 3.0 * stored
    );
    assert_eq!(working_bytes(&large, true), 2.0 * stored + 2.0 * CHUNK);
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
    for code in ["", "file_too_large"] {
        assert_eq!(Uploaded::rejection(413, code), Some(Uploaded::TooLarge));
    }
    assert_eq!(Uploaded::rejection(503, "quota_exceeded"), None);
}

#[test]
fn retry_after_eviction_rebuilds_a_decryptable_base_without_uploading_again() {
    let host = fake(b"note", false);
    let uploads = crate::push::uploads::Uploads::default();
    let stage = || {
        let up = upload(&host, &sha(b"note"), None, 0);
        assert_eq!(
            run(uploads.stage(&up, "vault", "blob", false, true)),
            Ok(UploadResult::Ready)
        );
        let bytes = up.ciphertext().unwrap();
        up.release();
        bytes
    };
    let first = stage();
    assert_eq!(stage(), first);
    (&host).retry_cache().forget("blob");
    let rebuilt = stage();
    assert_eq!(
        run(host.cipher.as_ref().unwrap().decrypt_blob(&rebuilt, "blob")).unwrap(),
        b"note"
    );
    assert_eq!(host.attempts.get(), 1);
}

#[test]
fn a_committed_rename_checks_the_live_file_even_with_a_fresh_upload_cache() {
    let host = fake(b"note", false);
    let hash = sha(b"note");
    for retain in [false, true] {
        let uploads = crate::push::uploads::Uploads::default();
        let up = upload(&host, &hash, None, 0);
        assert_eq!(
            run(uploads.stage(&up, "vault", "blob", true, retain)),
            Ok(UploadResult::Ready)
        );
        assert_eq!(up.ciphertext().is_some(), retain);
        up.release();
    }
    let edited = fake(b"edit", false);
    let up = upload(&edited, &hash, None, 0);
    let uploads = crate::push::uploads::Uploads::default();
    assert_eq!(
        run(uploads.stage(&up, "vault", "blob", true, true)),
        Ok(UploadResult::Changed {
            hash: sha(b"edit"),
            sizes: sizes(4.)
        })
    );
    assert_eq!(host.attempts.get(), 0);
    assert_eq!(edited.attempts.get(), 0);
}

#[test]
fn staged_retries_check_the_current_encrypted_size_limit() {
    let host = fake(b"body", false);
    let uploads = crate::push::uploads::Uploads::default();
    let size = encrypted_blob_size(4) as u64;
    let stage = |limit| {
        let up = upload(&host, &sha(b"body"), None, limit);
        let result = run(uploads.stage(&up, "vault", "blob", false, false));
        up.release();
        result
    };
    host.fail_upload.set(true);
    assert_eq!(stage(0), Err("upload failed".into()));
    assert_eq!(stage(0), Ok(UploadResult::Ready));
    assert_eq!(
        stage(size - 1),
        Ok(UploadResult::TooLarge { stored_bytes: size })
    );
    assert_eq!(stage(size), Ok(UploadResult::Ready));
    assert_eq!(host.attempts.get(), 2);
    assert!(
        (&host)
            .retry_cache()
            .get("vault", "blob", "sealed metadata")
            .is_none()
    );
}
