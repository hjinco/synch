use sync_native::{CryptoError, NativeCrypto};
use sync_platform::Crypto;

/// Keep native cryptography identical across hosts with different error types.
pub(crate) struct TestCrypto<E = String>(pub fn(CryptoError) -> E);

impl Default for TestCrypto<String> {
    fn default() -> Self {
        Self(|error| error.to_string())
    }
}

impl<E> Crypto for TestCrypto<E> {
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
