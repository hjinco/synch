//! Primitives that each host implements for the shared sync core.
//!
//! The core runs on one thread, so traits use `async fn` without `Send`.
//! Native hosts run it on a current-thread executor. The Wasm host forwards
//! each call to JavaScript.

/// Native hosts and standalone format tests share the same primitives.
/// Browser hosts supply Web Crypto through the platform traits.
#[cfg(all(feature = "native-crypto", not(target_arch = "wasm32")))]
pub mod native_crypto;
pub mod reply;

/// The largest integer a JavaScript number holds exactly.
pub const MAX_SAFE_INTEGER: u64 = (1 << 53) - 1;

/// Whether a host number is an integer that JavaScript can represent exactly.
pub fn is_safe_integer(value: f64) -> bool {
    value.abs() <= MAX_SAFE_INTEGER as f64 && value.fract() == 0.0
}

/// File sizes and other unsigned counts share the same precision limit.
pub fn is_safe_size(value: f64) -> bool {
    value >= 0.0 && is_safe_integer(value)
}

#[test]
fn js_integer_and_size_boundaries() {
    let max = MAX_SAFE_INTEGER as f64;
    for value in [0.0, -0.0, 1.0, max] {
        assert!(is_safe_size(value));
    }
    assert!(is_safe_integer(-max));
    assert!(!is_safe_size(-1.0));
    for value in [
        0.5,
        max + 1.0,
        -max - 1.0,
        f64::INFINITY,
        f64::NEG_INFINITY,
        f64::NAN,
    ] {
        assert!(!is_safe_integer(value));
        assert!(!is_safe_size(value));
    }
}

/// Match JavaScript `String.prototype.trim`, including BOM but excluding NEXT LINE.
pub fn trim_js(value: &str) -> &str {
    value.trim_matches(|c: char| (c.is_whitespace() && c != '\u{85}') || c == '\u{feff}')
}

#[test]
fn trim_js_matches_javascript_whitespace() {
    assert_eq!(trim_js(" \u{feff}\t\n\u{a0}"), "");
    assert_eq!(trim_js("\u{feff} \u{85}x\u{85}\r\u{feff}"), "\u{85}x\u{85}");
    assert_eq!(trim_js(" a\u{feff} b "), "a\u{feff} b");
}

/// Byte buffer owned by the host.
///
/// Native hosts use `Vec<u8>`. The Wasm host keeps file contents in a
/// JavaScript `Uint8Array`, so the core passes buffers between primitives
/// without copying them into linear memory. Copy out only small values.
pub trait Bytes: Sized {
    /// No other owner can mutate these bytes, including across awaits.
    /// A vault adapter can reuse a JavaScript view during key derivation.
    const STABLE: bool = false;

    /// Only an exclusively owned snapshot may carry the digest computed
    /// over these exact bytes. Slices and mutable adapter views must not.
    fn snapshot_sha256(&self) -> Option<[u8; 32]> {
        None
    }

    fn len(&self) -> usize;
    /// Storage pinned by this handle, including unused capacity or a parent view.
    fn capacity_bytes(&self) -> u64 {
        self.len() as u64
    }
    fn is_empty(&self) -> bool {
        self.len() == 0
    }
    /// Copies `out.len()` bytes starting at `offset`. Panics past the end.
    fn read(&self, offset: usize, out: &mut [u8]);
    /// Return independent bytes. Transferring the result to another worker
    /// must leave the source usable for subsequent ranges.
    fn copy_range(&self, offset: usize, length: usize) -> Self {
        let mut bytes = vec![0; length];
        self.read(offset, &mut bytes);
        Self::from_vec(bytes)
    }
    /// Join a bounded wire header and host buffers in one allocation.
    /// Hosts that keep ciphertext outside Rust can override this operation.
    fn frame(header: &[u8], parts: &[&Self]) -> Self {
        let mut bytes = vec![0; header.len() + parts.iter().map(|part| part.len()).sum::<usize>()];
        bytes[..header.len()].copy_from_slice(header);
        let mut offset = header.len();
        for part in parts {
            part.read(0, &mut bytes[offset..offset + part.len()]);
            offset += part.len();
        }
        Self::from_vec(bytes)
    }
    fn from_vec(bytes: Vec<u8>) -> Self;
    /// Copies the whole buffer. Use only for small values such as metadata.
    fn to_vec(&self) -> Vec<u8>;
}

impl Bytes for Vec<u8> {
    const STABLE: bool = true;

    fn len(&self) -> usize {
        self.as_slice().len()
    }
    fn capacity_bytes(&self) -> u64 {
        self.capacity() as u64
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

/// Single-threaded host clock and task scheduling.
pub trait Executor: Clone + 'static {
    /// Monotonic milliseconds.
    fn now(&self) -> f64;
    /// Schedule on a later turn of the runtime thread.
    fn spawn(&self, task: impl Future<Output = ()> + 'static);
}

/// Optional native opener for one legacy GCM message. Intermediate output
/// must stay in private storage until final authentication succeeds.
pub trait StreamingCrypto: Crypto {
    type Opener;
    fn start_open(
        &self,
        secret: &Self::Secret,
        info: &str,
        nonce: &[u8; AES_GCM_NONCE_BYTES],
        aad: &[u8],
    ) -> Result<Self::Opener, Self::Error>;
}
