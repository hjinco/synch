use super::*;
use crate::crypto::Cipher;
use serde_json::json;
use sync_native::NativeCrypto;
use zeroize::Zeroizing;

type Vault = Cipher<NativeCrypto>;

fn run<T>(work: impl Future<Output = T>) -> T {
    work.now_or_never()
        .expect("history fixture must finish immediately")
}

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

fn sealed(vault: &Vault, id: &str) -> Version {
    let mut v = version();
    v.encrypted_metadata = run(vault.encrypt_metadata(
        &crate::pull::Metadata {
            path: "기록/note.md".into(),
            hash: Some("original".into()),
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
    let result = run(restore_deleted(
        &vault,
        &host,
        vec![entry("bad"), entry("good")],
    ))
    .unwrap();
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

#[test]
fn deleted_preview_uses_the_authenticated_path_and_hash_after_tied_pages() {
    let vault = vault();
    let host = Host::default();
    host.pages.borrow_mut().extend([
        Page {
            versions: vec![deletion()],
            ..history("a", Some(cursor("z")))
        },
        history("a", Some(cursor("y"))),
        Page {
            versions: vec![sealed(&vault, "a")],
            ..history("a", None)
        },
    ]);
    let found = run(latest(&host, "a")).unwrap();
    assert_eq!(
        *host.cursors.borrow(),
        [None, Some("z".into()), Some("y".into())]
    );
    let result = run(preview(&vault, "a", found, "fallback".into())).unwrap();
    assert_eq!(
        serde_json::to_value(result).unwrap(),
        json!({
            "status":"download","path":"기록/note.md","reason":"manual","capturedAt":10.0,
            "blobId":"blob","hash":"original"
        })
    );
}

#[test]
fn unavailable_previews_keep_the_fallback_and_any_known_version_details() {
    let vault = vault();
    let host = Host::default();
    host.pages.borrow_mut().extend([
        Page {
            versions: vec![deletion()],
            ..history("a", Some(cursor("z")))
        },
        history("a", None),
    ]);
    let missing = run(latest(&host, "a")).unwrap();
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
        let result = run(preview(&vault, "a", v, "fallback.md".into())).unwrap();
        let row = serde_json::to_value(result).unwrap();
        assert_eq!(row["status"], "unavailable");
        assert_eq!(row["path"], "fallback.md");
        assert_eq!(row.get("reason"), Some(&json!(known.then_some("manual"))));
        assert_eq!(row.get("capturedAt"), Some(&json!(known.then_some(10.0))));
        assert!(!row["message"].as_str().unwrap().is_empty());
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
        let result = run(restore_deleted(&vault, &host, vec![entry("a")])).unwrap();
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
