use js_sys::{Error, Promise, Uint8Array};
use sync_content::crypto;
use sync_platform::{AES_GCM_NONCE_BYTES, Bytes, Crypto};
use sync_resources::memory::Hold;
use wasm_bindgen::{JsCast, prelude::*};
use wasm_bindgen_futures::JsFuture;

#[wasm_bindgen]
extern "C" {
    #[derive(Clone)]
    #[wasm_bindgen(typescript_type = "import('../crypto/web-crypto').CryptoHost")]
    pub type CryptoHost;
    #[wasm_bindgen(method, catch, js_name = deriveAesKey)]
    fn js_derive_aes_key(
        this: &CryptoHost,
        secret: &JsValue,
        info: &str,
    ) -> Result<Promise, JsValue>;
    #[wasm_bindgen(method, catch, js_name = seal)]
    fn js_seal(
        this: &CryptoHost,
        key: &JsValue,
        nonce: Uint8Array,
        aad: Uint8Array,
        header: Uint8Array,
        plaintext: &Uint8Array,
    ) -> Result<Promise, JsValue>;
    #[wasm_bindgen(method, catch, js_name = open)]
    fn js_open(
        this: &CryptoHost,
        key: &JsValue,
        nonce: Uint8Array,
        aad: Uint8Array,
        sealed: &Uint8Array,
        start: u32,
    ) -> Result<Promise, JsValue>;
    #[wasm_bindgen(method, catch, js_name = random)]
    fn js_random(this: &CryptoHost, length: u32) -> Result<JsValue, JsValue>;
}

#[derive(Clone)]
pub struct JsBytes(pub(crate) Uint8Array, Option<([u8; 32], f64)>);

impl JsBytes {
    pub(crate) fn new(view: Uint8Array) -> Self {
        Self(view, None)
    }

    /// Only for the session's private, single-use hash worker output.
    pub(crate) fn observed(self, digest: [u8; 32], mtime: f64) -> Self {
        Self(self.0, Some((digest, mtime)))
    }

    pub(crate) fn observed_mtime(&self) -> Option<f64> {
        self.1.map(|(_, mtime)| mtime)
    }
}

impl Bytes for JsBytes {
    fn snapshot_sha256(&self) -> Option<[u8; 32]> {
        self.1.map(|(digest, _)| digest)
    }
    fn len(&self) -> usize {
        self.0.length() as usize
    }
    fn capacity_bytes(&self) -> u64 {
        self.0.buffer().byte_length() as u64
    }
    fn read(&self, offset: usize, out: &mut [u8]) {
        self.0
            .subarray(offset as u32, (offset + out.len()) as u32)
            .copy_to(out);
    }
    fn copy_range(&self, offset: usize, length: usize) -> Self {
        // Buffer.slice() aliases the original storage. Construct a fresh
        // typed array from the view without passing through linear memory.
        let view = self.0.subarray(offset as u32, (offset + length) as u32);
        Self::new(Uint8Array::new(view.as_ref()))
    }
    fn frame(header: &[u8], parts: &[&Self]) -> Self {
        let length = header.len() + parts.iter().map(|part| part.len()).sum::<usize>();
        let bytes = Uint8Array::new_with_length(length as u32);
        let mut offset = header.len() as u32;
        bytes.subarray(0, offset).copy_from(header);
        for part in parts {
            bytes.set(&part.0, offset);
            offset += part.0.length();
        }
        Self::new(bytes)
    }
    fn from_vec(bytes: Vec<u8>) -> Self {
        Self::new(Uint8Array::from(bytes.as_slice()))
    }
    fn to_vec(&self) -> Vec<u8> {
        self.0.to_vec()
    }
}

// Inputs are copied out of linear memory because hosts may await before reading them.
fn array(bytes: &[u8]) -> Uint8Array {
    Uint8Array::from(bytes)
}

async fn wait_crypto(promise: Result<Promise, JsValue>) -> Result<JsValue, JsValue> {
    Hold::current()
        .until(JsFuture::from(promise?), wasm_bindgen_futures::spawn_local)
        .await
}

async fn bytes(promise: Result<Promise, JsValue>) -> Result<JsBytes, JsValue> {
    wait_crypto(promise)
        .await?
        .dyn_into()
        .map(JsBytes::new)
        .map_err(|_| Error::new("Crypto host returned invalid bytes").into())
}

impl Crypto for CryptoHost {
    type Error = JsValue;
    type Bytes = JsBytes;
    type Secret = JsValue;
    type Key = JsValue;

    async fn derive_aes_key(&self, secret: &JsValue, info: &str) -> Result<JsValue, JsValue> {
        wait_crypto(self.js_derive_aes_key(secret, info)).await
    }
    async fn seal(
        &self,
        key: &JsValue,
        nonce: &[u8; AES_GCM_NONCE_BYTES],
        aad: &[u8],
        header: &[u8],
        plaintext: &JsBytes,
    ) -> Result<JsBytes, JsValue> {
        bytes(self.js_seal(key, array(nonce), array(aad), array(header), &plaintext.0)).await
    }
    async fn open(
        &self,
        key: &JsValue,
        nonce: &[u8; AES_GCM_NONCE_BYTES],
        aad: &[u8],
        sealed: &JsBytes,
        start: usize,
    ) -> Result<JsBytes, JsValue> {
        bytes(self.js_open(key, array(nonce), array(aad), &sealed.0, start as u32)).await
    }
    fn random(&self, out: &mut [u8]) -> Result<(), JsValue> {
        let bytes: Uint8Array = self
            .js_random(out.len() as u32)?
            .dyn_into()
            .map_err(|_| Error::new("Crypto host returned invalid random bytes"))?;
        if bytes.length() as usize != out.len() {
            return Err(Error::new("Crypto host returned the wrong number of random bytes").into());
        }
        bytes.copy_to(out);
        Ok(())
    }
}

pub fn error(error: crypto::Error<JsValue>) -> JsValue {
    error.into_host(|message| Error::new(message).into())
}
