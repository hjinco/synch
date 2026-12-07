//! Pull content on JavaScript primitives. Bytes stay in `Uint8Array`s.

use std::rc::Rc;

use js_sys::{Error, Promise, Reflect, Uint8Array};
use sync_runtime::{
    crypto::Cipher,
    pull::payload::{Cached, Host, Payloads},
};
use wasm_bindgen::{JsCast, prelude::*};
use wasm_bindgen_futures::JsFuture;

use crate::crypto::{self, JsBytes, SyncCipher};

#[wasm_bindgen]
extern "C" {
    #[wasm_bindgen(typescript_type = "import('./pull-ports').ContentHost")]
    pub type ContentHost;
    #[wasm_bindgen(method, catch)]
    fn reserve(this: &ContentHost, bytes: f64) -> Result<Promise, JsValue>;
    #[wasm_bindgen(method, catch)]
    fn exists(this: &ContentHost, path: &str) -> Result<Promise, JsValue>;
    #[wasm_bindgen(method, catch)]
    fn size(this: &ContentHost, path: &str) -> Result<Promise, JsValue>;
    #[wasm_bindgen(method, catch)]
    fn read(this: &ContentHost, path: &str) -> Result<Promise, JsValue>;
    #[wasm_bindgen(method, catch, js_name = hashFile)]
    fn hash_file(
        this: &ContentHost,
        path: &str,
        size: f64,
        reservation: &JsValue,
    ) -> Result<Promise, JsValue>;
    #[wasm_bindgen(method, catch)]
    fn hash(this: &ContentHost, bytes: &Uint8Array) -> Result<Promise, JsValue>;
    #[wasm_bindgen(method, catch)]
    fn transfer(this: &ContentHost, path: &str, size: Option<f64>) -> Result<JsValue, JsValue>;
    #[wasm_bindgen(method, catch)]
    fn download(this: &ContentHost, blob_id: &str, transfer: &JsValue) -> Result<Promise, JsValue>;
    #[wasm_bindgen(method, catch)]
    fn check(this: &ContentHost) -> Result<(), JsValue>;
    #[wasm_bindgen(method, catch)]
    fn cached(this: &ContentHost, blob_id: &str) -> Result<Promise, JsValue>;
    #[wasm_bindgen(method, catch)]
    fn cache(this: &ContentHost, blob: JsValue) -> Result<Promise, JsValue>;
    #[wasm_bindgen(method, catch)]
    fn comparable(this: &ContentHost, text: &Uint8Array, path: &str) -> Result<bool, JsValue>;
    #[wasm_bindgen(method, getter, js_name = atomicWrites)]
    fn atomic_writes(this: &ContentHost) -> bool;
    #[wasm_bindgen(method, catch)]
    fn uuid(this: &ContentHost) -> Result<String, JsValue>;
    #[wasm_bindgen(method)]
    fn now(this: &ContentHost) -> f64;
    #[wasm_bindgen(method, js_name = snapshotChanged)]
    fn snapshot_changed(this: &ContentHost, path: &str) -> JsValue;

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

fn get(value: &JsValue, key: &str) -> Result<JsValue, JsValue> {
    Reflect::get(value, &key.into())
}

pub struct JsHost {
    js: ContentHost,
    cipher: SyncCipher,
}

impl Host for JsHost {
    type Error = JsValue;
    type Bytes = JsBytes;
    type Reservation = JsValue;
    type Transfer = JsValue;
    type Crypto = crypto::Host;

    fn invalid(message: &str) -> JsValue {
        Error::new(message).into()
    }
    fn snapshot_changed(&self, path: &str) -> JsValue {
        self.js.snapshot_changed(path)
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
    async fn exists(&self, path: &str) -> Result<bool, JsValue> {
        Ok(wait(self.js.exists(path)).await?.is_truthy())
    }
    async fn size(&self, path: &str) -> Result<f64, JsValue> {
        wait(self.js.size(path))
            .await?
            .as_f64()
            .ok_or_else(|| Error::new("Expected a file size").into())
    }
    async fn read(&self, path: &str) -> Result<JsBytes, JsValue> {
        bytes(wait(self.js.read(path)).await?)
    }
    async fn hash_file(
        &self,
        path: &str,
        size: f64,
        reservation: &JsValue,
    ) -> Result<String, JsValue> {
        wait(self.js.hash_file(path, size, reservation))
            .await?
            .as_string()
            .ok_or_else(|| Error::new("Expected a file hash").into())
    }
    async fn hash(&self, input: JsBytes) -> Result<(String, JsBytes), JsValue> {
        let result = wait(self.js.hash(&input.0)).await?;
        let hash = get(&result, "hash")?
            .as_string()
            .ok_or_else(|| Error::new("Expected a content hash"))?;
        Ok((hash, bytes(get(&result, "bytes")?)?))
    }
    fn transfer(&self, path: &str, size: Option<f64>) -> Result<JsValue, JsValue> {
        self.js.transfer(path, size)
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
    async fn download(&self, blob_id: &str, transfer: &JsValue) -> Result<JsBytes, JsValue> {
        bytes(wait(self.js.download(blob_id, transfer)).await?)
    }
    fn check(&self) -> Result<(), JsValue> {
        self.js.check()
    }
    async fn cached(&self, blob_id: &str) -> Result<Option<(Option<String>, JsBytes)>, JsValue> {
        let row = wait(self.js.cached(blob_id)).await?;
        if row.is_null() || row.is_undefined() {
            return Ok(None);
        }
        Ok(Some((
            get(&row, "hash")?.as_string(),
            bytes(get(&row, "encryptedBytes")?)?,
        )))
    }
    async fn cache(&self, blob: Cached<'_, JsBytes>) -> Result<(), JsValue> {
        let row = js_sys::Object::new();
        let set = |key: &str, value: &JsValue| Reflect::set(&row, &key.into(), value);
        set("blobId", &blob.blob_id.into())?;
        set("hash", &blob.hash.into())?;
        set("encryptedBytes", &blob.bytes.0)?;
        set("role", &"remote".into())?;
        set("refEntryId", &blob.entry_id.into())?;
        set("cachedAt", &self.now().into())?;
        wait(self.js.cache(row.into())).await.map(drop)
    }
    fn comparable(&self, text: &JsBytes, path: &str) -> Result<bool, JsValue> {
        self.js.comparable(&text.0, path)
    }
    fn atomic_writes(&self) -> bool {
        self.js.atomic_writes()
    }
    fn uuid(&self) -> Result<String, JsValue> {
        self.js.uuid()
    }
    fn now(&self) -> f64 {
        self.js.now()
    }
}

/// The content of one pull. Hosts pass a `share()` to each port.
#[wasm_bindgen]
pub struct PullContent(pub(crate) Rc<Payloads<JsHost>>);

#[wasm_bindgen]
impl PullContent {
    #[wasm_bindgen(constructor)]
    pub fn new(host: ContentHost, cipher: SyncCipher) -> Self {
        Self(Rc::new(Payloads::new(JsHost { js: host, cipher })))
    }

    pub fn share(&self) -> PullContent {
        Self(self.0.clone())
    }

    /// The disk hash of `path` within a slot's reservation.
    #[wasm_bindgen(js_name = diskHash)]
    pub async fn disk_hash(&self, slot: usize, path: String) -> Result<Option<String>, JsValue> {
        self.0.hash(slot, &path).await
    }
}
