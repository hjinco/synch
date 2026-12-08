//! Downloads one remote blob and verifies it against its authenticated hash.
//! Used where no window or transfer log is involved, such as vault config
//! restores and version previews. Bytes stay in host buffers.

use sync_platform::Crypto;

use crate::crypto::{self, Cipher};

#[allow(async_fn_in_trait)]
pub trait Fetch {
    type Error;
    type Bytes: sync_platform::Bytes + Clone;
    type Crypto: Crypto<Error = Self::Error, Bytes = Self::Bytes>;

    fn invalid(message: &str) -> Self::Error;
    fn cipher(&self) -> &Cipher<Self::Crypto>;
    async fn download(&self, blob_id: &str) -> Result<Self::Bytes, Self::Error>;
    /// A worker may take the buffer. Use the returned one afterwards.
    async fn hash(&self, bytes: Self::Bytes) -> Result<(String, Self::Bytes), Self::Error>;
}

pub struct Verified<B> {
    pub bytes: B,
    pub hash: String,
    /// The downloaded envelope, kept only when the caller asked for it.
    pub ciphertext: Option<B>,
}

/// Fails with `mismatch` unless the plaintext hashes to `expected`.
pub async fn download<F: Fetch>(
    fetch: &F,
    blob_id: &str,
    expected: Option<&str>,
    mismatch: &str,
    keep_ciphertext: bool,
) -> Result<Verified<F::Bytes>, F::Error> {
    let encrypted = fetch.download(blob_id).await?;
    let plaintext = fetch
        .cipher()
        .decrypt_blob(&encrypted, blob_id)
        .await
        .map_err(|error| match error {
            crypto::Error::Host(error) => error,
            crypto::Error::Format(message) => F::invalid(&message),
        })?;
    // Drop the envelope before hashing unless the caller keeps it.
    let ciphertext = keep_ciphertext.then_some(encrypted);
    let (hash, bytes) = fetch.hash(plaintext).await?;
    if Some(hash.as_str()) != expected {
        return Err(F::invalid(mismatch));
    }
    Ok(Verified {
        bytes,
        hash,
        ciphertext,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use futures_util::FutureExt;
    use sha2::{Digest, Sha256};
    use sync_native::NativeCrypto;
    use zeroize::Zeroizing;

    struct Remote {
        cipher: Cipher<Plain>,
        blob: Vec<u8>,
    }

    struct Plain(NativeCrypto);

    impl Crypto for Plain {
        type Error = String;
        type Bytes = Vec<u8>;
        type Secret = <NativeCrypto as Crypto>::Secret;
        type Key = <NativeCrypto as Crypto>::Key;
        async fn derive_aes_key(&self, s: &Self::Secret, i: &str) -> Result<Self::Key, String> {
            self.0.derive_aes_key(s, i).await.map_err(|e| e.to_string())
        }
        async fn seal(
            &self,
            k: &Self::Key,
            n: &[u8; sync_platform::AES_GCM_NONCE_BYTES],
            a: &[u8],
            h: &[u8],
            p: &Vec<u8>,
        ) -> Result<Vec<u8>, String> {
            self.0.seal(k, n, a, h, p).await.map_err(|e| e.to_string())
        }
        async fn open(
            &self,
            k: &Self::Key,
            n: &[u8; sync_platform::AES_GCM_NONCE_BYTES],
            a: &[u8],
            s: &Vec<u8>,
            start: usize,
        ) -> Result<Vec<u8>, String> {
            self.0
                .open(k, n, a, s, start)
                .await
                .map_err(|e| e.to_string())
        }
        fn random(&self, out: &mut [u8]) -> Result<(), String> {
            self.0.random(out).map_err(|e| e.to_string())
        }
    }

    impl Fetch for Remote {
        type Error = String;
        type Bytes = Vec<u8>;
        type Crypto = Plain;
        fn invalid(message: &str) -> String {
            message.into()
        }
        fn cipher(&self) -> &Cipher<Plain> {
            &self.cipher
        }
        async fn download(&self, _: &str) -> Result<Vec<u8>, String> {
            Ok(self.blob.clone())
        }
        async fn hash(&self, bytes: Vec<u8>) -> Result<(String, Vec<u8>), String> {
            let hash = Sha256::digest(&bytes)
                .iter()
                .map(|b| format!("{b:02x}"))
                .collect();
            Ok((hash, bytes))
        }
    }

    fn remote(body: &[u8]) -> Remote {
        let cipher = Cipher::new(Plain(NativeCrypto), Zeroizing::new(vec![9; 32]));
        let blob = cipher
            .encrypt_blob(&body.to_vec(), "b")
            .now_or_never()
            .unwrap()
            .unwrap();
        Remote { cipher, blob }
    }

    fn run<F: std::future::Future>(f: F) -> F::Output {
        f.now_or_never().unwrap()
    }

    #[test]
    fn returns_verified_plaintext_and_keeps_the_envelope_only_on_request() {
        let remote = remote(b"config");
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
    fn rejects_a_hash_mismatch_a_missing_hash_and_another_blob_identity() {
        let remote = remote(b"config");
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
}
