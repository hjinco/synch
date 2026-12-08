//! Push uploads on JavaScript primitives. Bytes stay in `Uint8Array`s.

use js_sys::{Error, Promise, Reflect, Uint8Array};
use sync_runtime::{
    crypto::Cipher,
    push::payload::{Host, Uploaded},
};
use wasm_bindgen::{JsCast, prelude::*};
use wasm_bindgen_futures::JsFuture;

use crate::crypto::{self, JsBytes, SyncCipher};

#[wasm_bindgen]
extern "C" {
    #[wasm_bindgen(typescript_type = "import('./push-ports').UploadHost")]
    #[derive(Clone)]
    pub type UploadHost;
    #[wasm_bindgen(method, catch)]
    fn reserve(this: &UploadHost, bytes: f64) -> Result<Promise, JsValue>;
    #[wasm_bindgen(method, catch)]
    fn chunked(this: &UploadHost, size: f64) -> Result<Promise, JsValue>;
    #[wasm_bindgen(method, catch)]
    fn read(this: &UploadHost, path: &str) -> Result<Promise, JsValue>;
    #[wasm_bindgen(method, catch)]
    fn hash(this: &UploadHost, bytes: &Uint8Array) -> Result<Promise, JsValue>;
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

    type Reservation;
    #[wasm_bindgen(method, catch)]
    fn retain(this: &Reservation, bytes: f64) -> Result<(), JsValue>;
    #[wasm_bindgen(method)]
    fn release(this: &Reservation);

    type Transfer;
    #[wasm_bindgen(method, catch)]
    fn start(this: &Transfer, stage: &str) -> Result<Promise, JsValue>;
    #[wasm_bindgen(method)]
    fn end(this: &Transfer, stage: &str, ok: bool);
    #[wasm_bindgen(method, js_name = observeFileSize)]
    fn observe_file_size(this: &Transfer, bytes: f64);
}

async fn wait(promise: Result<Promise, JsValue>) -> Result<JsValue, JsValue> {
    JsFuture::from(promise?).await
}

fn bytes(value: JsValue) -> Result<JsBytes, JsValue> {
    value
        .dyn_into::<Uint8Array>()
        .map(JsBytes)
        .map_err(|_| Error::new("Expected file bytes").into())
}

fn text(value: JsValue, what: &str) -> Result<String, JsValue> {
    value
        .as_string()
        .ok_or_else(|| Error::new(&format!("Expected {what}")).into())
}

fn get(value: &JsValue, key: &str) -> Result<JsValue, JsValue> {
    Reflect::get(value, &key.into())
}

pub(super) struct JsUploads {
    pub(super) js: UploadHost,
    cipher: SyncCipher,
}

impl JsUploads {
    pub(super) fn new(js: UploadHost, cipher: SyncCipher) -> Self {
        Self { js, cipher }
    }
}

impl Clone for JsUploads {
    fn clone(&self) -> Self {
        Self {
            js: self.js.clone(),
            cipher: self.cipher.share(),
        }
    }
}

impl Host for JsUploads {
    type Error = JsValue;
    type Bytes = JsBytes;
    type Reservation = JsValue;
    type Transfer = JsValue;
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
    fn retain(&self, reservation: &JsValue, bytes: f64) -> Result<(), JsValue> {
        reservation.unchecked_ref::<Reservation>().retain(bytes)
    }
    fn release(&self, reservation: &JsValue) {
        reservation.unchecked_ref::<Reservation>().release()
    }
    async fn chunked(&self, size: f64) -> Result<Option<f64>, JsValue> {
        Ok(wait(self.js.chunked(size)).await?.as_f64())
    }
    async fn read(&self, path: &str) -> Result<JsBytes, JsValue> {
        bytes(wait(self.js.read(path)).await?)
    }
    async fn hash(&self, input: JsBytes) -> Result<(String, JsBytes), JsValue> {
        let result = wait(self.js.hash(&input.0)).await?;
        Ok((
            text(get(&result, "hash")?, "a content hash")?,
            bytes(get(&result, "bytes")?)?,
        ))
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
    async fn begin(&self, transfer: &JsValue, stage: &str) -> Result<(), JsValue> {
        wait(transfer.unchecked_ref::<Transfer>().start(stage))
            .await
            .map(drop)
    }
    fn end(&self, transfer: &JsValue, stage: &str, ok: bool) {
        transfer.unchecked_ref::<Transfer>().end(stage, ok)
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
        super::decode(&wait(self.js.upload(blob_id, path, &bytes.0, transfer)).await?)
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
