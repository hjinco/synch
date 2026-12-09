//! Push uploads on JavaScript primitives. Bytes stay in `Uint8Array`s.

use crate::platform::*;
use js_sys::{Error, Promise, Uint8Array};
use sync_runtime::{
    crypto::Cipher,
    push::payload::{Host, Uploaded},
};
use wasm_bindgen::{JsCast, prelude::*};

use crate::crypto::{self, JsBytes, SyncCipher};

#[wasm_bindgen]
extern "C" {
    #[wasm_bindgen(extends = Files, typescript_type = "import('./host/uploads').UploadHost")]
    #[derive(Clone)]
    pub type UploadHost;
    #[wasm_bindgen(method, catch)]
    fn reserve(this: &UploadHost, bytes: f64) -> Result<Promise, JsValue>;
    #[wasm_bindgen(method, catch)]
    fn chunked(this: &UploadHost, size: f64) -> Result<Promise, JsValue>;
    #[wasm_bindgen(method, catch, js_name = hashStream)]
    fn hash_stream(this: &UploadHost, path: &str, size: f64) -> Result<Promise, JsValue>;
    #[wasm_bindgen(method, catch, js_name = sealStream)]
    fn seal_stream(
        this: &UploadHost,
        path: &str,
        size: f64,
        blob_id: &str,
    ) -> Result<Promise, JsValue>;
    #[wasm_bindgen(method, catch)]
    pub(super) fn transfer(
        this: &UploadHost,
        path: &str,
        size: Option<f64>,
    ) -> Result<JsValue, JsValue>;
    #[wasm_bindgen(method, catch)]
    fn upload(
        this: &UploadHost,
        blob_id: &str,
        path: &str,
        bytes: &Uint8Array,
        transfer: &JsValue,
    ) -> Result<Promise, JsValue>;
    #[wasm_bindgen(method)]
    fn retained(this: &UploadHost, blob_id: &str, metadata: &str) -> Option<Uint8Array>;
    #[wasm_bindgen(method, js_name = retainBlob)]
    fn retain_blob(this: &UploadHost, blob_id: &str, metadata: &str, bytes: &Uint8Array);

}

fn text(value: JsValue, what: &str) -> Result<String, JsValue> {
    value
        .as_string()
        .ok_or_else(|| Error::new(&format!("Expected {what}")).into())
}

pub(super) type JsUploads = Platform<UploadHost>;

impl JsUploads {
    pub(super) fn new(js: UploadHost, cipher: SyncCipher) -> Self {
        Self {
            js,
            cipher,
            tables: (),
        }
    }
}

impl Clone for JsUploads {
    fn clone(&self) -> Self {
        Self {
            js: self.js.clone(),
            cipher: self.cipher.share(),
            tables: (),
        }
    }
}

impl Host for JsUploads {
    type Crypto = crypto::Host;

    fn invalid(message: &str) -> JsValue {
        Error::new(message).into()
    }
    fn cipher(&self) -> &Cipher<crypto::Host> {
        self.cipher.inner()
    }
    async fn reserve(&self, bytes: f64) -> Result<JsValue, JsValue> {
        wait(self.js.reserve(bytes)).await
    }
    async fn chunked(&self, size: f64) -> Result<Option<f64>, JsValue> {
        Ok(wait(self.js.chunked(size)).await?.as_f64())
    }
    async fn hash_stream(&self, path: &str, size: f64) -> Result<String, JsValue> {
        text(wait(self.js.hash_stream(path, size)).await?, "a file hash")
    }
    async fn seal_stream(
        &self,
        path: &str,
        size: f64,
        blob_id: &str,
    ) -> Result<(String, JsBytes), JsValue> {
        let sealed = wait(self.js.seal_stream(path, size, blob_id)).await?;
        Ok((
            text(get(&sealed, "hash")?, "a file hash")?,
            bytes(get(&sealed, "encryptedBytes")?)?,
        ))
    }
    fn observe(&self, transfer: &JsValue, plaintext_bytes: f64) {
        transfer
            .unchecked_ref::<Transfer>()
            .observe_file_size(plaintext_bytes)
    }
    async fn upload(
        &self,
        blob_id: &str,
        path: &str,
        bytes: &JsBytes,
        transfer: &JsValue,
    ) -> Result<Uploaded, JsValue> {
        let failure = wait(self.js.upload(blob_id, path, &bytes.0, transfer)).await?;
        if failure.is_undefined() {
            return Ok(Uploaded::Ready);
        }
        let Some(status) = get(&failure, "status")?
            .as_f64()
            .and_then(crate::transfer::status_code)
        else {
            return Err(failure);
        };
        let code = get(&failure, "code")?.as_string().unwrap_or_default();
        Uploaded::rejection(status, &code).ok_or(failure)
    }
    fn retained(&self, blob_id: &str, metadata: &str) -> Option<JsBytes> {
        self.js.retained(blob_id, metadata).map(JsBytes)
    }
    fn retain_blob(&self, blob_id: &str, metadata: &str, bytes: &JsBytes) {
        self.js.retain_blob(blob_id, metadata, &bytes.0)
    }
}

/// Starts a stage on every transfer, then reports the first failure once all
/// of them have settled.
pub(super) async fn start_all(transfers: &[JsValue], stage: &str) -> Result<(), JsValue> {
    let started: Vec<_> = transfers
        .iter()
        .map(|transfer| transfer.unchecked_ref::<Transfer>().start(stage))
        .collect();
    let mut first = None;
    for promise in started {
        if let Err(error) = wait(promise).await {
            first.get_or_insert(error);
        }
    }
    first.map_or(Ok(()), Err)
}

/// Keep metadata and vault identity as exact JS strings. The host owns the
/// ciphertext buffers and their releasable memory reservations.
#[wasm_bindgen]
pub struct RetryCache(
    sync_runtime::push::retry_cache::RetryCache<(js_sys::JsString, js_sys::JsString)>,
);

#[wasm_bindgen]
impl RetryCache {
    #[wasm_bindgen(constructor)]
    pub fn new(limit: Option<f64>) -> Self {
        Self(sync_runtime::push::retry_cache::RetryCache::new(
            limit.unwrap_or(8.0 * 1024.0 * 1024.0) as u64,
        ))
    }
    pub fn matches(&self, id: &str, vault: js_sys::JsString, metadata: js_sys::JsString) -> bool {
        self.0.matches(id, &(vault, metadata))
    }
    pub fn insert(
        &mut self,
        id: String,
        vault: js_sys::JsString,
        metadata: js_sys::JsString,
        size: f64,
    ) -> Option<Vec<String>> {
        self.0.insert(id, (vault, metadata), size as u64)
    }
    pub fn remove(&mut self, id: &str) {
        self.0.remove(id);
    }
}
