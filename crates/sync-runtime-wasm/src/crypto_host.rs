use js_sys::{Error, Object, Promise, Reflect, Uint8Array};
use sync_platform::{AES_GCM_NONCE_BYTES, Bytes, Crypto};
use sync_runtime::crypto::{self, BLOB_USAGE};
use wasm_bindgen::{JsCast, prelude::*};
use wasm_bindgen_futures::JsFuture;

#[wasm_bindgen]
extern "C" {
    #[wasm_bindgen(typescript_type = "import('./crypto/web-crypto').CryptoHost")]
    pub type CryptoHost;
    #[wasm_bindgen(method, catch, js_name = sealFile)]
    fn seal_file(
        this: &CryptoHost,
        secret: &JsValue,
        reader: &JsValue,
        path: &str,
        size: f64,
        frame: JsValue,
    ) -> Result<Promise, JsValue>;
    #[wasm_bindgen(method, catch, js_name = deriveAesKey)]
    fn derive_aes_key(this: &CryptoHost, secret: &JsValue, info: &str) -> Result<Promise, JsValue>;
    #[wasm_bindgen(method, catch)]
    fn seal(
        this: &CryptoHost,
        key: &JsValue,
        nonce: Uint8Array,
        aad: Uint8Array,
        header: Uint8Array,
        plaintext: &Uint8Array,
    ) -> Result<Promise, JsValue>;
    #[wasm_bindgen(method, catch)]
    fn open(
        this: &CryptoHost,
        key: &JsValue,
        nonce: Uint8Array,
        aad: Uint8Array,
        sealed: &Uint8Array,
        start: u32,
    ) -> Result<Promise, JsValue>;
    #[wasm_bindgen(method, catch)]
    fn random(this: &CryptoHost, length: u32) -> Result<JsValue, JsValue>;
}

#[derive(Clone)]
pub struct JsBytes(pub(crate) Uint8Array);

impl Bytes for JsBytes {
    fn len(&self) -> usize {
        self.0.length() as usize
    }
    fn read(&self, offset: usize, out: &mut [u8]) {
        self.0
            .subarray(offset as u32, (offset + out.len()) as u32)
            .copy_to(out);
    }
    fn from_vec(bytes: Vec<u8>) -> Self {
        Self(Uint8Array::from(bytes.as_slice()))
    }
    fn to_vec(&self) -> Vec<u8> {
        self.0.to_vec()
    }
}

// Inputs are copied out of linear memory because hosts may await before reading them.
fn array(bytes: &[u8]) -> Uint8Array {
    Uint8Array::from(bytes)
}

async fn bytes(promise: Result<Promise, JsValue>) -> Result<JsBytes, JsValue> {
    JsFuture::from(promise?)
        .await?
        .dyn_into()
        .map(JsBytes)
        .map_err(|_| Error::new("Crypto host returned invalid bytes").into())
}

pub struct Host(pub CryptoHost);

impl crypto::StreamCrypto for Host {
    type Reader = JsValue;
    async fn seal_file(
        &self,
        secret: &JsValue,
        reader: &JsValue,
        path: &str,
        size: f64,
        frame: crypto::BlobFrame,
    ) -> Result<(String, JsBytes), JsValue> {
        let frame = object(&[
            ("header", array(&frame.header).into()),
            ("nonce", array(&frame.nonce()).into()),
            ("aad", array(&frame.aad).into()),
            ("info", BLOB_USAGE.into()),
            ("outputSize", encrypted_blob_size(size).into()),
        ])?;
        let sealed = JsFuture::from(self.0.seal_file(secret, reader, path, size, frame)?).await?;
        Ok((
            Reflect::get(&sealed, &"hash".into())?
                .as_string()
                .ok_or_else(|| Error::new("Expected a file hash"))?,
            JsBytes(
                Reflect::get(&sealed, &"encryptedBytes".into())?
                    .dyn_into()
                    .map_err(|_| Error::new("Expected file bytes"))?,
            ),
        ))
    }
}

impl Crypto for Host {
    type Error = JsValue;
    type Bytes = JsBytes;
    type Secret = JsValue;
    type Key = JsValue;

    async fn derive_aes_key(&self, secret: &JsValue, info: &str) -> Result<JsValue, JsValue> {
        JsFuture::from(self.0.derive_aes_key(secret, info)?).await
    }
    async fn seal(
        &self,
        key: &JsValue,
        nonce: &[u8; AES_GCM_NONCE_BYTES],
        aad: &[u8],
        header: &[u8],
        plaintext: &JsBytes,
    ) -> Result<JsBytes, JsValue> {
        bytes(
            self.0
                .seal(key, array(nonce), array(aad), array(header), &plaintext.0),
        )
        .await
    }
    async fn open(
        &self,
        key: &JsValue,
        nonce: &[u8; AES_GCM_NONCE_BYTES],
        aad: &[u8],
        sealed: &JsBytes,
        start: usize,
    ) -> Result<JsBytes, JsValue> {
        bytes(
            self.0
                .open(key, array(nonce), array(aad), &sealed.0, start as u32),
        )
        .await
    }
    fn random(&self, out: &mut [u8]) -> Result<(), JsValue> {
        let bytes: Uint8Array = self
            .0
            .random(out.len() as u32)?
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
    match error {
        crypto::Error::Host(error) => error,
        crypto::Error::Format(message) => Error::new(&message).into(),
    }
}

pub fn object(fields: &[(&str, JsValue)]) -> Result<JsValue, JsValue> {
    let object = Object::new();
    for (name, value) in fields {
        Reflect::set(&object, &(*name).into(), value)?;
    }
    Ok(object.into())
}

/// Exact v2 envelope size. Sizes are JavaScript numbers, which exceed `usize` here.
pub fn encrypted_blob_size(plaintext: f64) -> f64 {
    plaintext + crypto::encrypted_blob_size(0) as f64
}
