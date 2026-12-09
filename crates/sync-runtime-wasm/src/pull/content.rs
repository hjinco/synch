//! Pull content on JavaScript primitives. Bytes stay in `Uint8Array`s.

use std::rc::Rc;

use crate::platform::*;
use js_sys::{Error, Promise};
use sync_runtime::{
    crypto::Cipher,
    pull::payload::{Cached, Host, Payloads},
};
use wasm_bindgen::{JsCast, prelude::*};

use crate::crypto::{self, JsBytes, SyncCipher};

#[wasm_bindgen]
extern "C" {
    #[wasm_bindgen(extends = VaultFiles, extends = Files, typescript_type = "import('./host/downloads').ContentHost")]
    pub type ContentHost;
    #[wasm_bindgen(method, catch)]
    fn reserve(this: &ContentHost, bytes: f64) -> Result<Promise, JsValue>;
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
    #[wasm_bindgen(method, getter, js_name = atomicWrites)]
    fn atomic_writes(this: &ContentHost) -> bool;
    #[wasm_bindgen(method, catch)]
    fn uuid(this: &ContentHost) -> Result<String, JsValue>;
    #[wasm_bindgen(method)]
    fn now(this: &ContentHost) -> f64;
    #[wasm_bindgen(method, js_name = snapshotChanged)]
    fn snapshot_changed(this: &ContentHost, path: &str) -> JsValue;

}

pub type JsHost = Platform<ContentHost>;

impl Host for JsHost {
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
    fn transfer(&self, path: &str, size: Option<f64>) -> Result<JsValue, JsValue> {
        self.js.transfer(path, size)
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
        let row = crate::blob::remote_blob(
            blob.blob_id,
            blob.hash,
            blob.entry_id,
            blob.bytes,
            self.now(),
        )?;
        wait(self.js.cache(row)).await.map(drop)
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
        Self(Rc::new(Payloads::new(JsHost {
            js: host,
            cipher,
            context: (),
        })))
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
