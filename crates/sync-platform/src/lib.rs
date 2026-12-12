//! Primitives that each host implements for the shared sync core.
//!
//! The core runs on one thread, so traits use `async fn` without `Send`.
//! Native hosts run it on a current-thread executor. The Wasm host forwards
//! each call to JavaScript.

mod content;
pub use content::{Content, VaultContent, merge_working_bytes};

/// Byte buffer owned by the host.
///
/// Native hosts use `Vec<u8>`. The Wasm host keeps file contents in a
/// JavaScript `Uint8Array`, so the core passes buffers between primitives
/// without copying them into linear memory. Copy out only small values.
pub trait Bytes: Sized {
    fn len(&self) -> usize;
    fn is_empty(&self) -> bool {
        self.len() == 0
    }
    /// Copies `out.len()` bytes starting at `offset`. Panics past the end.
    fn read(&self, offset: usize, out: &mut [u8]);
    fn from_vec(bytes: Vec<u8>) -> Self;
    /// Copies the whole buffer. Use only for small values such as metadata.
    fn to_vec(&self) -> Vec<u8>;
}

impl Bytes for Vec<u8> {
    fn len(&self) -> usize {
        self.as_slice().len()
    }
    fn read(&self, offset: usize, out: &mut [u8]) {
        out.copy_from_slice(&self[offset..offset + out.len()]);
    }
    fn from_vec(bytes: Vec<u8>) -> Self {
        bytes
    }
    fn to_vec(&self) -> Vec<u8> {
        self.clone()
    }
}

pub const AES_GCM_NONCE_BYTES: usize = 12;
pub const AES_GCM_TAG_BYTES: usize = 16;

/// Cryptographic primitives. The core owns formats, key separation and
/// authenticated data. Hosts supply hardware-backed implementations, such
/// as WebCrypto in JavaScript.
#[allow(async_fn_in_trait)]
pub trait Crypto {
    type Error;
    type Bytes: Bytes;
    /// Root key material. Hosts may keep it outside the core.
    type Secret;
    /// AES-256-GCM key. Hosts may keep it non-extractable.
    type Key: Clone;

    /// HKDF-SHA-256 with an empty salt and UTF-8 `info`, producing a 32-byte
    /// AES-256-GCM key.
    async fn derive_aes_key(
        &self,
        secret: &Self::Secret,
        info: &str,
    ) -> Result<Self::Key, Self::Error>;

    /// Returns `header || ciphertext || tag`. Envelopes pass their header
    /// so that hosts can write the output without another copy.
    async fn seal(
        &self,
        key: &Self::Key,
        nonce: &[u8; AES_GCM_NONCE_BYTES],
        aad: &[u8],
        header: &[u8],
        plaintext: &Self::Bytes,
    ) -> Result<Self::Bytes, Self::Error>;

    /// Authenticates and decrypts `sealed[start..]`, which ends with the tag.
    async fn open(
        &self,
        key: &Self::Key,
        nonce: &[u8; AES_GCM_NONCE_BYTES],
        aad: &[u8],
        sealed: &Self::Bytes,
        start: usize,
    ) -> Result<Self::Bytes, Self::Error>;

    /// Fills `out` from a cryptographically secure source.
    fn random(&self, out: &mut [u8]) -> Result<(), Self::Error>;
}

#[allow(async_fn_in_trait)]
pub trait TransferExecutor: Clone + 'static {
    type Error: 'static;
    type Log: 'static;
    /// Monotonic milliseconds.
    fn now(&self) -> f64;
    /// Schedule on a later turn of the runtime thread.
    fn spawn(&self, task: impl Future<Output = ()> + 'static);
    fn closed(&self) -> Self::Error;
    fn congested(&self, error: &Self::Error) -> bool;
    async fn begin(log: &Self::Log, stage: &str) -> Result<(), Self::Error>;
    fn end(log: &Self::Log, stage: &str, success: bool) -> Result<(), Self::Error>;
}
