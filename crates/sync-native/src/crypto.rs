//! Native async cryptography wrapper that offloads large payloads to Tokio's
//! blocking pool while keeping tiny metadata envelopes inline on `LocalPool`.
use sync_platform::{
    AES_GCM_NONCE_BYTES, Crypto, StreamingCrypto,
    native_crypto::{CryptoError, GcmOpener, MappedCrypto, NativeCrypto},
};

/// Payloads at or above this byte size run AES-256-GCM on Tokio's blocking pool
/// so multi-megabyte v3 blocks and large blobs never stall `LocalPool`.
pub const OFFLOAD_THRESHOLD: usize = 64 * 1024;

/// Offloading counterpart to [`MappedCrypto`] for native async sessions.
pub struct AsyncCrypto<E = crate::Error>(pub fn(CryptoError) -> E);

impl Default for AsyncCrypto<crate::Error> {
    fn default() -> Self {
        Self(|error| crate::Error::Local(error.to_string()))
    }
}

impl<E: Send + 'static> Crypto for AsyncCrypto<E> {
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
        nonce: &[u8; AES_GCM_NONCE_BYTES],
        aad: &[u8],
        header: &[u8],
        plaintext: &Vec<u8>,
    ) -> Result<Vec<u8>, E> {
        if plaintext.len() < OFFLOAD_THRESHOLD {
            return NativeCrypto
                .seal(key, nonce, aad, header, plaintext)
                .await
                .map_err(self.0);
        }
        let map_err = self.0;
        let Ok(handle) = tokio::runtime::Handle::try_current() else {
            return NativeCrypto
                .seal(key, nonce, aad, header, plaintext)
                .await
                .map_err(map_err);
        };
        let key = key.clone();
        let nonce = *nonce;
        let aad = aad.to_vec();
        let header = header.to_vec();
        let plaintext = plaintext.clone();
        handle
            .spawn_blocking(move || {
                futures_executor::block_on(
                    NativeCrypto.seal(&key, &nonce, &aad, &header, &plaintext),
                )
            })
            .await
            .map_err(|_| map_err(CryptoError::Seal))?
            .map_err(map_err)
    }

    async fn open(
        &self,
        key: &Self::Key,
        nonce: &[u8; AES_GCM_NONCE_BYTES],
        aad: &[u8],
        sealed: &Vec<u8>,
        start: usize,
    ) -> Result<Vec<u8>, E> {
        if sealed.len().saturating_sub(start) < OFFLOAD_THRESHOLD {
            return NativeCrypto
                .open(key, nonce, aad, sealed, start)
                .await
                .map_err(self.0);
        }
        let map_err = self.0;
        let Ok(handle) = tokio::runtime::Handle::try_current() else {
            return NativeCrypto
                .open(key, nonce, aad, sealed, start)
                .await
                .map_err(map_err);
        };
        let key = key.clone();
        let nonce = *nonce;
        let aad = aad.to_vec();
        let sealed = sealed
            .get(start..)
            .ok_or_else(|| map_err(CryptoError::Open))?
            .to_vec();
        handle
            .spawn_blocking(move || {
                futures_executor::block_on(NativeCrypto.open(&key, &nonce, &aad, &sealed, 0))
            })
            .await
            .map_err(|_| map_err(CryptoError::Open))?
            .map_err(map_err)
    }

    fn random(&self, out: &mut [u8]) -> Result<(), E> {
        NativeCrypto.random(out).map_err(self.0)
    }
}

impl<E: Send + 'static> StreamingCrypto for AsyncCrypto<E> {
    type Opener = GcmOpener;

    fn start_open(
        &self,
        secret: &Self::Secret,
        info: &str,
        nonce: &[u8; AES_GCM_NONCE_BYTES],
        aad: &[u8],
    ) -> Result<GcmOpener, E> {
        MappedCrypto(self.0).start_open(secret, info, nonce, aad)
    }
}
