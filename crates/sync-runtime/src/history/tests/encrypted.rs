use super::*;
use crate::driver::StoreWatch;
use crate::test_support::run_immediate as run;
use serde_json::json;
use sha2::{Digest, Sha256};
use sync_content::ports::{self, Hash as _};
use sync_content::{blob::Fetch, crypto::Cipher};
use sync_native::{MappedCrypto, NativeCrypto};
use sync_protocol::realtime::ReadSource;
use zeroize::Zeroizing;

type Vault = Cipher<NativeCrypto>;

fn vault() -> Vault {
    Cipher::new(NativeCrypto, Zeroizing::new(vec![7; 32]))
}

impl Errors for Vault {
    type Error = String;
    fn invalid(message: &str) -> String {
        message.into()
    }
}

impl Prepare for Vault {
    async fn dirty(&self, _: &str) -> Result<bool, String> {
        Ok(false)
    }
    async fn reseal(
        &self,
        cipher: &str,
        source: Context<'_>,
        target: Context<'_>,
    ) -> Result<String, String> {
        self.rebind_metadata(cipher, &source, &target)
            .await
            .map_err(|_| "invalid metadata".into())
    }
}

impl Reader for Vault {
    type Error = String;
    async fn decrypt(&self, cipher: &str, context: Context<'_>) -> Result<Metadata, String> {
        let data = self
            .decrypt_metadata(cipher, &context)
            .await
            .map_err(|_| "invalid metadata".to_string())?;
        Ok(Metadata {
            path: data.path,
            hash: data.hash,
        })
    }
}

#[test]
fn trash_skips_only_well_formed_unsupported_v3_selectors() {
    let vault = vault();
    let row = |wire: String| Deleted {
        entry_id: "a".into(),
        revision: 3,
        deleted_at: 10.,
        encrypted_metadata: wire,
    };
    let legacy = run(vault.encrypt_metadata(
        &sync_content::Metadata {
            path: "keep.md".into(),
            hash: None,
        },
        &Context {
            entry_id: "a",
            revision: 3,
            op: Operation::Delete,
            blob_id: None,
        },
    ))
    .unwrap();
    let envelope = |key| {
        json!({
            "version": 2, "keyVersion": key, "nonce": "AAAAAAAAAAAAAAAA",
            "ciphertext": "AAAAAAAAAAAAAAAAAAAAAA=="
        })
        .to_string()
    };
    let page = run(scope().deleted(
        &vault,
        vec![row(envelope(2)), row(legacy)],
        SyncProtocol::V3,
    ))
    .unwrap();
    assert_eq!(page.len(), 1);
    assert_eq!(page[0].path, "keep.md");
    for (protocol, wire) in [
        (SyncProtocol::V2, envelope(2)),
        (SyncProtocol::V3, envelope(1)),
        (SyncProtocol::V3, r#"{"version":2,"keyVersion":2}"#.into()),
    ] {
        assert!(run(scope().deleted(&vault, vec![row(wire)], protocol)).is_err());
    }
}

fn sealed(vault: &Vault, id: &str) -> Version {
    sealed_with_hash(vault, id, "original")
}

fn sealed_with_hash(vault: &Vault, id: &str, hash: &str) -> Version {
    let mut v = version();
    v.encrypted_metadata = run(vault.encrypt_metadata(
        &sync_content::Metadata {
            path: "기록/note.md".into(),
            hash: Some(hash.into()),
        },
        &v.context(id),
    ))
    .unwrap();
    v
}

fn deletion() -> Version {
    Version {
        op: Operation::Delete,
        blob_id: None,
        ..version()
    }
}

#[test]
fn restore_submits_only_authenticated_versions_bound_to_the_next_revision() {
    let vault = vault();
    let host = Host::default();
    host.pages.borrow_mut().extend([
        Page {
            versions: vec![sealed(&vault, "different-entry")],
            ..history("bad", None)
        },
        Page {
            versions: vec![deletion()],
            ..history("good", Some(cursor("z")))
        },
        Page {
            versions: vec![sealed(&vault, "good"), version()],
            ..history("good", None)
        },
    ]);
    host.replies
        .replace(Some(vec![Reply::Accepted(confirmation("good"))]));
    let result =
        run(scope().restore_deleted(&vault, &host, vec![entry("bad"), entry("good")])).unwrap();
    assert_eq!(
        serde_json::to_value(result).unwrap(),
        json!({"restored":1,"failures":[{"entryId":"bad","message":"invalid metadata"}]})
    );
    assert_eq!(
        (
            host.submissions.get(),
            host.pulls.get(),
            host.recoveries.get()
        ),
        (1, 1, 0)
    );
    let sent = host.submitted.borrow();
    assert_eq!(sent.len(), 1);
    let envelope = sent[0]["encryptedMetadata"].as_str().unwrap();
    assert_eq!(
        sent[0],
        json!({"entryId":"good","versionId":"v","baseRevision":3,"op":"upsert","blobId":"blob","encryptedMetadata":envelope})
    );
    let v = version();
    let old = v.context("good");
    let restored = Context { revision: 4, ..old };
    let metadata = run(vault.decrypt_metadata(envelope, &restored)).unwrap();
    assert_eq!(metadata.path, "기록/note.md");
    assert_eq!(metadata.hash.as_deref(), Some("original"));
    assert!(run(vault.decrypt_metadata(envelope, &old)).is_err());
}

struct Remote {
    download_gate: std::rc::Rc<crate::test_support::Gate>,
    cipher: Cipher<MappedCrypto>,
    blob: Vec<u8>,
}

impl ports::Hash for Remote {
    type Error = String;
    type Bytes = Vec<u8>;
    async fn hash(&self, bytes: Vec<u8>) -> Result<(String, Vec<u8>), String> {
        let hash = Sha256::digest(&bytes)
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect();
        Ok((hash, bytes))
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
        self.download_gate.wait().await;
        Ok(self.blob.clone())
    }
}

struct PreviewVault {
    download_gate: std::rc::Rc<crate::test_support::Gate>,
    vault: Vault,
    body: &'static [u8],
}
impl Reader for PreviewVault {
    type Error = String;
    async fn decrypt(&self, cipher: &str, context: Context<'_>) -> Result<Metadata, String> {
        self.vault.decrypt(cipher, context).await
    }
}
impl PreviewHost for PreviewVault {
    type Fetch = Remote;
    type Text = String;
    async fn fetch(
        &self,
        _: StoreWatch,
        _: ReadSource,
        _: Option<u64>,
    ) -> Result<(Remote, sync_resources::memory::Hold), String> {
        let cipher = Cipher::new(MappedCrypto::default(), Zeroizing::new(vec![9; 32]));
        let blob = run(cipher.encrypt_blob(&self.body.to_vec(), "blob"))
            .map_err(|e| e.into_host(str::to_owned))?;
        Ok((
            Remote {
                download_gate: self.download_gate.clone(),
                cipher,
                blob,
            },
            Default::default(),
        ))
    }
    fn text(&self, bytes: &Vec<u8>) -> Result<Option<String>, String> {
        Ok(std::str::from_utf8(bytes).ok().map(str::to_owned))
    }
}
impl PreviewVault {
    fn version(&self) -> Version {
        let hash = run(run(self.fetch(scope().store, ReadSource::Standalone, None))
            .unwrap()
            .0
            .hash(self.body.to_vec()))
        .unwrap()
        .0;
        sealed_with_hash(&self.vault, "a", &hash)
    }
}

#[test]
fn active_preview_returns_the_authenticated_path_and_exact_text() {
    let body = "old body\n두 번째 줄";
    let io = PreviewVault {
        download_gate: Default::default(),
        vault: vault(),
        body: body.as_bytes(),
    };
    let result =
        run(scope().preview_version(&Host::default(), &io, "a".into(), io.version())).unwrap();
    assert_eq!(result.path, "기록/note.md");
    assert_eq!(result.reason.as_deref(), Some("manual"));
    assert_eq!(result.captured_at, Some(10.));
    assert!(matches!(result.content, Content::Text(text) if text == body));
}

#[test]
fn preview_verifies_content_before_returning_images_or_binary_fallbacks() {
    let local = Host::default();
    let mut io = PreviewVault {
        download_gate: Default::default(),
        vault: vault(),
        body: b"GIF89a\xff",
    };
    let result = run(scope().preview_version(&local, &io, "a".into(), io.version())).unwrap();
    assert!(
        matches!(result.content, Content::Image { mime:"image/gif", bytes } if bytes == io.body)
    );
    let old = io.version();
    io.body = b"\xff";
    assert_eq!(
        run(scope().preview_version(&local, &io, "a".into(), old))
            .err()
            .as_deref(),
        Some("Version preview hash does not match metadata.")
    );
    let result = run(scope().preview_version(&local, &io, "a".into(), io.version())).unwrap();
    assert!(matches!(
        result.content,
        Content::Unavailable("This version is not a UTF-8 text file.")
    ));
}

#[test]
fn deleted_preview_uses_the_authenticated_path_and_hash_after_tied_pages() {
    let vault = PreviewVault {
        download_gate: Default::default(),
        vault: vault(),
        body: b"hello",
    };
    let host = Host::default();
    host.pages.borrow_mut().extend([
        Page {
            versions: vec![deletion()],
            ..history("a", Some(cursor("z")))
        },
        history("a", Some(cursor("y"))),
        Page {
            versions: vec![vault.version()],
            ..history("a", None)
        },
    ]);
    let found = run(scope().latest(&host, "a")).unwrap();
    assert_eq!(
        *host.cursors.borrow(),
        [None, Some("z".into()), Some("y".into())]
    );
    let result = run(scope().preview(
        &vault,
        ReadSource::Standalone,
        "a",
        found,
        "fallback".into(),
    ))
    .unwrap();
    assert_eq!(result.path, "기록/note.md");
    assert_eq!(result.reason.as_deref(), Some("manual"));
    assert_eq!(result.captured_at, Some(10.));
    assert!(matches!(result.content,Content::Text(text) if text=="hello"));
}

#[test]
fn unavailable_previews_keep_the_fallback_and_any_known_version_details() {
    let vault = PreviewVault {
        download_gate: Default::default(),
        vault: vault(),
        body: b"",
    };
    let host = Host::default();
    host.pages.borrow_mut().extend([
        Page {
            versions: vec![deletion()],
            ..history("a", Some(cursor("z")))
        },
        history("a", None),
    ]);
    let missing = run(scope().latest(&host, "a")).unwrap();
    assert!(missing.is_none());
    for v in [
        missing,
        Some(deletion()),
        Some(Version {
            blob_id: None,
            ..version()
        }),
        Some(Version {
            blob_id: Some(String::new()),
            ..version()
        }),
    ] {
        let known = v.is_some();
        let result =
            run(scope().preview(&vault, ReadSource::Standalone, "a", v, "fallback.md".into()))
                .unwrap();
        assert_eq!(result.path, "fallback.md");
        assert_eq!(result.reason.as_deref(), known.then_some("manual"));
        assert_eq!(result.captured_at, known.then_some(10.));
        assert!(matches!(result.content,Content::Unavailable(message) if !message.is_empty()));
    }
}

#[test]
fn missing_content_and_rejected_restores_never_trigger_a_pull() {
    for rejected in [false, true] {
        let vault = vault();
        let host = Host::default();
        let versions = if rejected {
            vec![sealed(&vault, "a")]
        } else {
            vec![deletion()]
        };
        host.pages.borrow_mut().push_back(Page {
            versions,
            ..history("a", None)
        });
        if rejected {
            host.replies.replace(Some(vec![Reply::Rejected {
                entry_id: "a".into(),
                version_id: "v".into(),
                message: "revision changed".into(),
            }]));
        }
        let result = run(scope().restore_deleted(&vault, &host, vec![entry("a")])).unwrap();
        let message = if rejected {
            "revision changed"
        } else {
            "No restorable version exists for this deleted file."
        };
        assert_eq!(
            serde_json::to_value(result).unwrap(),
            json!({"restored":0,"failures":[{"entryId":"a","message":message}]})
        );
        assert_eq!(host.submissions.get(), usize::from(rejected));
        assert_eq!((host.pulls.get(), host.recoveries.get()), (0, 0));
    }
}

#[test]
fn reattachment_during_an_encrypted_download_discards_the_preview() {
    let ops = crate::session::SessionState::default();
    let history = History::new(ops.scheduler.watch_store(), Host::invalid);
    let local = Host::default();
    let io = PreviewVault {
        vault: vault(),
        body: b"private content",
        download_gate: Default::default(),
    };
    let version = io.version();
    io.download_gate.close();
    let mut preview = Box::pin(history.preview_version(&local, &io, "a".into(), version));
    assert!(preview.as_mut().now_or_never().is_none());
    ops.change_store();
    io.download_gate.open();
    assert_eq!(
        run(preview).err().as_deref(),
        Some(crate::driver::SESSION_STORE_CHANGED)
    );
    let fresh = History::new(ops.scheduler.watch_store(), Host::invalid);
    let result = run(fresh.preview_version(&local, &io, "a".into(), io.version())).unwrap();
    assert!(matches!(result.content,Content::Text(body) if body=="private content"));
}
