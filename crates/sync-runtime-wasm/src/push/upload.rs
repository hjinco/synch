//! Push uploads on JavaScript primitives. Bytes stay in `Uint8Array`s.

use crate::platform::*;
use js_sys::{Error, Promise, Uint8Array};
use sync_runtime::{
    crypto::Cipher,
    push::payload::{Host, Uploaded},
};
use wasm_bindgen::{JsCast, prelude::*};

use crate::crypto::{self, JsBytes};

#[wasm_bindgen]
extern "C" {
    #[wasm_bindgen(extends = Files, typescript_type = "import('./host/uploads').UploadHost")]
    #[derive(Clone)]
    pub type UploadHost;
    #[wasm_bindgen(method, catch)]
    pub(super) fn transfer(
        this: &UploadHost,
        path: &str,
        size: Option<f64>,
    ) -> Result<JsValue, JsValue>;
    #[wasm_bindgen(method, catch)]
    fn upload(
        this: &UploadHost,
        vault: &str,
        version: Option<f64>,
        blob_id: &str,
        path: &str,
        bytes: &Uint8Array,
        transfer: &JsValue,
    ) -> Result<Promise, JsValue>;

}

#[derive(Clone)]
pub(super) struct Uploads {
    pub cache: crate::memory::UploadCache,
    pub vault: String,
    pub version: Option<f64>,
}

pub(super) type JsUploads = Platform<UploadHost, Uploads>;

impl Clone for JsUploads {
    fn clone(&self) -> Self {
        Self {
            js: self.js.clone(),
            cipher: self.cipher.clone(),
            context: self.context.clone(),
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
    async fn reserve(&self, bytes: f64) -> Result<Self::Reservation, JsValue> {
        self.context.cache.budget.request(bytes).await
    }
    type Reader = JsValue;
    async fn reader(&self, size: f64) -> Result<Option<(JsValue, f64)>, JsValue> {
        Ok(self
            .js
            .reader(size)
            .await?
            .map(|reader| (reader, sync_runtime::memory::FILE_CHUNK_BYTES.into())))
    }
    async fn hash_stream(
        &self,
        reader: &JsValue,
        path: &str,
        size: f64,
    ) -> Result<String, JsValue> {
        self.js.stream_hash(reader, path, size).await
    }
    async fn seal_stream(
        &self,
        reader: &JsValue,
        path: &str,
        size: f64,
        blob_id: &str,
    ) -> Result<(String, JsBytes), JsValue> {
        self.cipher.seal_file(reader, path, size, blob_id).await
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
        let failure = wait(self.js.upload(
            &self.context.vault,
            self.context.version,
            blob_id,
            path,
            &bytes.0,
            transfer,
        ))
        .await?;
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
        self.context.cache.get(blob_id, metadata).map(JsBytes)
    }
    fn retain_blob(&self, blob_id: &str, metadata: &str, bytes: &JsBytes) {
        self.context.cache.put(blob_id, metadata, &bytes.0)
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
