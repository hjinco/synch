use std::fmt;

use aes_gcm::{
    Aes256Gcm, Nonce,
    aead::{AeadInPlace, KeyInit},
};
use hkdf::Hkdf;
use sha2::Sha256;
use sync_platform::{AES_GCM_NONCE_BYTES, Crypto};
use zeroize::Zeroizing;

/// RustCrypto primitives. AES uses hardware instructions when the CPU has them.
#[derive(Clone, Copy, Debug, Default)]
pub struct NativeCrypto;

#[derive(Debug, PartialEq)]
pub enum CryptoError {
    KeyLength,
    Seal,
    /// Authentication failed or the ciphertext is shorter than the tag.
    Open,
    Random,
}

impl fmt::Display for CryptoError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(match self {
            Self::KeyLength => "Invalid derived key length",
            Self::Seal => "Encryption failed",
            Self::Open => "Decryption failed",
            Self::Random => "Secure random source is unavailable",
        })
    }
}

impl std::error::Error for CryptoError {}

impl Crypto for NativeCrypto {
    type Error = CryptoError;
    type Bytes = Vec<u8>;
    type Secret = Zeroizing<Vec<u8>>;
    type Key = Aes256Gcm;

    async fn derive_aes_key(
        &self,
        secret: &Self::Secret,
        info: &str,
    ) -> Result<Aes256Gcm, CryptoError> {
        // An empty salt equals HashLen zero bytes in HKDF (RFC 5869).
        let mut key = Zeroizing::new([0; 32]);
        Hkdf::<Sha256>::new(None, secret)
            .expand(info.as_bytes(), key.as_mut())
            .map_err(|_| CryptoError::KeyLength)?;
        Aes256Gcm::new_from_slice(key.as_ref()).map_err(|_| CryptoError::KeyLength)
    }

    async fn seal(
        &self,
        key: &Aes256Gcm,
        nonce: &[u8; AES_GCM_NONCE_BYTES],
        aad: &[u8],
        header: &[u8],
        plaintext: &Vec<u8>,
    ) -> Result<Vec<u8>, CryptoError> {
        let mut sealed = Vec::with_capacity(header.len() + plaintext.len() + 16);
        sealed.extend_from_slice(header);
        sealed.extend_from_slice(plaintext);
        let tag = key
            .encrypt_in_place_detached(Nonce::from_slice(nonce), aad, &mut sealed[header.len()..])
            .map_err(|_| CryptoError::Seal)?;
        sealed.extend_from_slice(&tag);
        Ok(sealed)
    }

    async fn open(
        &self,
        key: &Aes256Gcm,
        nonce: &[u8; AES_GCM_NONCE_BYTES],
        aad: &[u8],
        sealed: &Vec<u8>,
        start: usize,
    ) -> Result<Vec<u8>, CryptoError> {
        let mut plaintext = sealed.get(start..).ok_or(CryptoError::Open)?.to_vec();
        key.decrypt_in_place(Nonce::from_slice(nonce), aad, &mut plaintext)
            .map_err(|_| CryptoError::Open)?;
        Ok(plaintext)
    }

    fn random(&self, out: &mut [u8]) -> Result<(), CryptoError> {
        getrandom::fill(out).map_err(|_| CryptoError::Random)
    }
}

/// Keep native cryptography identical across hosts with different error types.
pub struct MappedCrypto<E = String>(pub fn(CryptoError) -> E);

impl Default for MappedCrypto<String> {
    fn default() -> Self {
        Self(|error| error.to_string())
    }
}

impl<E> Crypto for MappedCrypto<E> {
    type Error = E;
    type Bytes = Vec<u8>;
    type Secret = <NativeCrypto as Crypto>::Secret;
    type Key = <NativeCrypto as Crypto>::Key;
    async fn derive_aes_key(&self, secret: &Self::Secret, info: &str) -> Result<Self::Key, E> {
        NativeCrypto
            .derive_aes_key(secret, info)
            .await
            .map_err(self.0)
    }
    async fn seal(
        &self,
        key: &Self::Key,
        nonce: &[u8; sync_platform::AES_GCM_NONCE_BYTES],
        aad: &[u8],
        header: &[u8],
        plaintext: &Vec<u8>,
    ) -> Result<Vec<u8>, E> {
        NativeCrypto
            .seal(key, nonce, aad, header, plaintext)
            .await
            .map_err(self.0)
    }
    async fn open(
        &self,
        key: &Self::Key,
        nonce: &[u8; sync_platform::AES_GCM_NONCE_BYTES],
        aad: &[u8],
        sealed: &Vec<u8>,
        start: usize,
    ) -> Result<Vec<u8>, E> {
        NativeCrypto
            .open(key, nonce, aad, sealed, start)
            .await
            .map_err(self.0)
    }
    fn random(&self, out: &mut [u8]) -> Result<(), E> {
        NativeCrypto.random(out).map_err(self.0)
    }
}
