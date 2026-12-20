//! Shared vectors from `packages/sync-runtime/tests/fixtures/crypto.json`, checked
//! with the native primitives. The TypeScript suite checks the same vectors
//! through the Wasm build.

#![cfg(not(target_arch = "wasm32"))]

use std::{
    cell::{Cell, RefCell},
    future::Future,
    pin::pin,
    task::{Context as TaskContext, Poll, Waker},
};

use aes_gcm::KeyInit;
use base64::{Engine, engine::general_purpose::STANDARD};
use serde::Deserialize;
use sha2::{Digest, Sha256};
use sync_content::{
    Context, Metadata, Operation,
    crypto::{Cipher, Error},
};
use sync_platform::{
    Crypto,
    native_crypto::{CryptoError, NativeCrypto},
};
use zeroize::Zeroizing;

const VECTORS: &str = include_str!("../../../packages/sync-runtime/tests/fixtures/crypto.json");

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Vectors {
    vault_key_base64: String,
    hkdf: Vec<Hkdf>,
    metadata: Vec<MetadataCase>,
    blobs: Vec<Blob>,
    large_blob: LargeBlob,
    invalid_blobs: Vec<Blob>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Hkdf {
    info: String,
    key_base64: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct MetadataCase {
    context: MetadataContext,
    metadata: Metadata,
    envelope: serde_json::Value,
}

#[derive(Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
struct MetadataContext {
    entry_id: String,
    revision: u64,
    op: Operation,
    blob_id: Option<String>,
}

impl MetadataContext {
    fn borrow(&self) -> Context<'_> {
        Context {
            entry_id: &self.entry_id,
            revision: self.revision,
            op: self.op,
            blob_id: self.blob_id.as_deref(),
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Blob {
    blob_id: String,
    #[serde(default)]
    plaintext_base64: String,
    envelope_base64: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct LargeBlob {
    blob_id: String,
    length: usize,
    fill_byte: u8,
    nonce_base64: String,
    envelope_sha256: String,
}

/// Native primitives with recorded nonces for replay.
#[derive(Default)]
struct Replay {
    nonces: RefCell<Vec<Vec<u8>>>,
    usages: RefCell<Vec<String>>,
    fail_derivation: Cell<bool>,
    truncate: Cell<bool>,
}

impl Replay {
    fn next(&self, nonce: Vec<u8>) {
        self.nonces.borrow_mut().push(nonce);
    }
}

impl Crypto for &Replay {
    type Error = <NativeCrypto as Crypto>::Error;
    type Bytes = Vec<u8>;
    type Secret = <NativeCrypto as Crypto>::Secret;
    type Key = <NativeCrypto as Crypto>::Key;

    async fn derive_aes_key(
        &self,
        secret: &Self::Secret,
        info: &str,
    ) -> Result<Self::Key, Self::Error> {
        self.usages.borrow_mut().push(info.to_owned());
        if self.fail_derivation.replace(false) {
            return Err(CryptoError::KeyLength);
        }
        NativeCrypto.derive_aes_key(secret, info).await
    }
    async fn seal(
        &self,
        key: &Self::Key,
        nonce: &[u8; 12],
        aad: &[u8],
        header: &[u8],
        plaintext: &Vec<u8>,
    ) -> Result<Vec<u8>, Self::Error> {
        let mut bytes = NativeCrypto
            .seal(key, nonce, aad, header, plaintext)
            .await?;
        if self.truncate.get() {
            bytes.pop();
        }
        Ok(bytes)
    }
    async fn open(
        &self,
        key: &Self::Key,
        nonce: &[u8; 12],
        aad: &[u8],
        sealed: &Vec<u8>,
        start: usize,
    ) -> Result<Vec<u8>, Self::Error> {
        NativeCrypto.open(key, nonce, aad, sealed, start).await
    }
    fn random(&self, out: &mut [u8]) -> Result<(), Self::Error> {
        let nonce = self.nonces.borrow_mut().pop().ok_or(CryptoError::Random)?;
        out.copy_from_slice(&nonce);
        Ok(())
    }
}

fn block_on<F: Future>(future: F) -> F::Output {
    let mut future = pin!(future);
    match future
        .as_mut()
        .poll(&mut TaskContext::from_waker(Waker::noop()))
    {
        Poll::Ready(value) => value,
        Poll::Pending => panic!("native crypto completes synchronously"),
    }
}

fn vectors() -> Vectors {
    serde_json::from_str(VECTORS).unwrap()
}

fn decode(value: &str) -> Vec<u8> {
    STANDARD.decode(value).unwrap()
}

/// The recorded field order. `serde_json::Value` sorts keys.
fn wire(envelope: &serde_json::Value) -> String {
    let field = |name: &str| envelope[name].to_string();
    format!(
        r#"{{"version":{},"nonce":{},"ciphertext":{}}}"#,
        field("version"),
        field("nonce"),
        field("ciphertext")
    )
}

fn secret(vectors: &Vectors) -> Zeroizing<Vec<u8>> {
    Zeroizing::new(decode(&vectors.vault_key_base64))
}

#[test]
fn derives_each_usage_key() {
    let vectors = vectors();
    for case in &vectors.hkdf {
        let derived = block_on(NativeCrypto.derive_aes_key(&secret(&vectors), &case.info)).unwrap();
        let expected =
            <NativeCrypto as Crypto>::Key::new_from_slice(&decode(&case.key_base64)).unwrap();
        // Keys are opaque. Compare the tags of an empty message.
        let tag = |key| block_on(NativeCrypto.seal(key, &[0; 12], b"", b"", &Vec::new())).unwrap();
        assert_eq!(tag(&derived), tag(&expected), "{}", case.info);
    }
}

#[test]
fn reads_and_reproduces_v1_metadata() {
    let vectors = vectors();
    let replay = Replay::default();
    let cipher = Cipher::new(&replay, secret(&vectors));
    for case in &vectors.metadata {
        let wire = wire(&case.envelope);
        let context = case.context.borrow();
        let decrypted = block_on(cipher.decrypt_metadata(&wire, &context)).unwrap();
        assert!(!wire.contains(&case.metadata.path));
        assert_eq!(decrypted.path, case.metadata.path);
        assert_eq!(decrypted.hash, case.metadata.hash);

        replay.next(decode(case.envelope["nonce"].as_str().unwrap()));
        assert_eq!(
            block_on(cipher.encrypt_metadata(&case.metadata, &context)).unwrap(),
            wire
        );
    }
}

#[test]
fn rejects_changed_metadata_bindings() {
    let vectors = vectors();
    let cipher = Cipher::new(NativeCrypto, secret(&vectors));
    let case = &vectors.metadata[0];
    let wire = wire(&case.envelope);
    let mut other_key = secret(&vectors);
    other_key[0] ^= 1;
    let other = Cipher::new(NativeCrypto, other_key);
    assert!(matches!(
        block_on(other.decrypt_metadata(&wire, &case.context.borrow())),
        Err(Error::Host(_))
    ));
    let mut changes = vec![case.context.clone(); 4];
    changes[0].revision += 1;
    changes[1].op = Operation::Delete;
    changes[2].blob_id = None;
    changes[3].entry_id = "another".into();
    for context in &changes {
        assert!(matches!(
            block_on(cipher.decrypt_metadata(&wire, &context.borrow())),
            Err(Error::Host(_))
        ));
    }
    let mut unsupported = case.envelope.clone();
    unsupported["version"] = 2.into();
    assert_eq!(
        block_on(cipher.decrypt_metadata(&unsupported.to_string(), &case.context.borrow())).err(),
        Some(Error::Format("Unsupported sync payload version: 2.".into()))
    );
}

#[test]
fn reads_and_reproduces_v2_blobs() {
    let vectors = vectors();
    let replay = Replay::default();
    let cipher = Cipher::new(&replay, secret(&vectors));
    for case in &vectors.blobs {
        let plaintext = decode(&case.plaintext_base64);
        let wire = decode(&case.envelope_base64);
        assert!(wire.starts_with(b"SYNB\x02"));
        assert_eq!(
            block_on(cipher.decrypt_blob(&wire, &case.blob_id)).unwrap(),
            plaintext
        );
        replay.next(wire[5..17].to_vec());
        assert_eq!(
            block_on(cipher.encrypt_blob(&plaintext, &case.blob_id)).unwrap(),
            wire
        );
    }
}

#[test]
fn reproduces_the_large_v2_blob() {
    let vectors = vectors();
    let replay = Replay::default();
    let cipher = Cipher::new(&replay, secret(&vectors));
    let large = &vectors.large_blob;
    replay.next(decode(&large.nonce_base64));
    let sealed =
        block_on(cipher.encrypt_blob(&vec![large.fill_byte; large.length], &large.blob_id))
            .unwrap();
    let digest: String = Sha256::digest(&sealed)
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect();
    assert_eq!(digest, large.envelope_sha256);
}

#[test]
fn rejects_changed_blob_headers_before_decrypting() {
    let vectors = vectors();
    let cipher = Cipher::new(NativeCrypto, secret(&vectors));
    let case = &vectors.blobs[0];
    for (offset, value) in [(0, 0), (4, 3)] {
        let mut wire = decode(&case.envelope_base64);
        wire[offset] = value;
        assert!(matches!(
            block_on(cipher.decrypt_blob(&wire, &case.blob_id)),
            Err(Error::Format(_))
        ));
    }
}

#[test]
fn rejects_invalid_blobs() {
    let vectors = vectors();
    let cipher = Cipher::new(NativeCrypto, secret(&vectors));
    for case in &vectors.invalid_blobs {
        let wire = decode(&case.envelope_base64);
        assert!(block_on(cipher.decrypt_blob(&wire, &case.blob_id)).is_err());
    }
}

#[test]
fn rebinds_metadata_to_another_context() {
    let vectors = vectors();
    let cipher = Cipher::new(NativeCrypto, secret(&vectors));
    let case = &vectors.metadata[0];
    let from = case.context.borrow();
    let mut target = case.context.clone();
    target.revision += 1;
    let to = target.borrow();
    let moved = block_on(cipher.rebind_metadata(&wire(&case.envelope), &from, &to)).unwrap();
    let metadata = block_on(cipher.decrypt_metadata(&moved, &to)).unwrap();
    assert_eq!(metadata.path, case.metadata.path);
    assert!(block_on(cipher.decrypt_metadata(&moved, &from)).is_err());
}

#[test]
fn pending_metadata_is_sealed_for_the_next_revision() {
    let context = Context::pending("entry", Operation::Upsert, None, 4).unwrap();
    assert_eq!(context.revision, 5);
    assert!(Context::pending("entry", Operation::Upsert, None, u64::MAX).is_none());
}

#[test]
fn failed_derivation_is_retried_and_successful_keys_are_cached_by_usage() {
    let vectors = vectors();
    let replay = Replay::default();
    let cipher = Cipher::new(&replay, secret(&vectors));
    let case = &vectors.blobs[0];
    let encrypted = decode(&case.envelope_base64);
    let open = || block_on(cipher.decrypt_blob(&encrypted, &case.blob_id));
    replay.fail_derivation.set(true);
    assert_eq!(open(), Err(Error::Host(CryptoError::KeyLength)));
    let metadata = &vectors.metadata[0];
    for _ in 0..2 {
        assert_eq!(open().unwrap(), decode(&case.plaintext_base64));
        let decoded = block_on(
            cipher.decrypt_metadata(&wire(&metadata.envelope), &metadata.context.borrow()),
        )
        .unwrap();
        assert_eq!(decoded.hash, metadata.metadata.hash);
    }
    assert_eq!(
        *replay.usages.borrow(),
        ["sync-blob:v2", "sync-blob:v2", "sync-metadata:v1"]
    );
}

#[test]
fn missing_randomness_and_truncated_host_output_never_produce_a_blob() {
    let replay = Replay::default();
    let cipher = Cipher::new(&replay, secret(&vectors()));
    let seal = || block_on(cipher.encrypt_blob(&vec![7; 3], "test"));
    assert_eq!(seal(), Err(Error::Host(CryptoError::Random)));
    replay.next(vec![1; 12]);
    replay.truncate.set(true);
    assert_eq!(
        seal(),
        Err(Error::Format("Unexpected encrypted blob length.".into()))
    );
}

#[test]
fn failed_rebinding_never_seals_under_the_new_context() {
    let vectors = vectors();
    let replay = Replay::default();
    let cipher = Cipher::new(&replay, secret(&vectors));
    let case = &vectors.metadata[0];
    let mut wrong = case.context.clone();
    wrong.revision += 1;
    let target = Context::pending("new-entry", Operation::Upsert, Some("new-blob"), 0).unwrap();
    replay.next(vec![2; 12]);
    let result = block_on(cipher.rebind_metadata(&wire(&case.envelope), &wrong.borrow(), &target));
    assert_eq!(result, Err(Error::Host(CryptoError::Open)));
    assert_eq!(replay.nonces.borrow().len(), 1);
}

#[path = "support/v3.rs"]
mod v3;

#[test]
fn v3_native_compatibility_vectors() {
    let fixtures: serde_json::Value = serde_json::from_str(include_str!(
        "../../../packages/sync-runtime/tests/fixtures/v3.json"
    ))
    .unwrap();
    let replay = Replay::default();
    for nonce in (1..=7).rev() {
        replay.next(vec![nonce; 12]);
    }
    let cipher = Cipher::new(
        &replay,
        Zeroizing::new(decode(fixtures["vaultKeyBase64"].as_str().unwrap())),
    );
    assert_eq!(
        block_on(v3::exercise(&cipher)).unwrap(),
        fixtures["expected"]
    );
    assert!(replay.nonces.borrow().is_empty());
}

#[test]
fn v3_rejects_missing_randomness_and_truncated_host_output() {
    use sync_content::{
        ContentRef,
        v3::{Block, FileDigest, Id, KeyVersion, Metadata, Revision},
    };
    let replay = Replay::default();
    let cipher = Cipher::new(&replay, secret(&vectors()));
    let id = |n| {
        format!("00000000-0000-4000-8000-{n:012x}")
            .parse::<Id>()
            .unwrap()
    };
    let version = KeyVersion::new(7).unwrap();
    let vault = cipher.v3(id(1), version);
    let block = Block {
        id: id(2),
        length: 0,
        sha256: FileDigest::of(&[]).sha256,
    };
    let revision = Revision {
        entry_id: id(3),
        op: Operation::Upsert,
        revision: 1,
        content_ref: Some(ContentRef::Block(block.id)),
    };
    let fields = Metadata {
        path: "a.md".into(),
        content_key_version: Some(version),
        length: Some(0),
        sha256: Some(block.sha256),
    };
    let seal = || block_on(vault.seal_block(block, &vec![]));
    assert_eq!(seal(), Err(Error::Host(CryptoError::Random)));
    assert_eq!(
        block_on(vault.seal_revision(revision, &fields)),
        Err(Error::Host(CryptoError::Random))
    );
    replay.truncate.set(true);
    replay.next(vec![1; 12]);
    assert!(matches!(seal(), Err(Error::Format(_))));
    replay.next(vec![2; 12]);
    assert!(matches!(
        block_on(vault.seal_revision(revision, &fields)),
        Err(Error::Format(_))
    ));
}
