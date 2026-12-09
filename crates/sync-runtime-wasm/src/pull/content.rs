//! Pull content on JavaScript primitives. Bytes stay in `Uint8Array`s.

use crate::operations::Store;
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
    #[wasm_bindgen(extends = VaultFiles, extends = Files)]
    #[derive(Clone)]
    pub type ContentHost;
    #[wasm_bindgen(method, catch)]
    fn transfer(this: &ContentHost, path: &str, size: Option<f64>) -> Result<JsValue, JsValue>;
    #[wasm_bindgen(method, catch)]
    fn download(
        this: &ContentHost,
        vault: &str,
        check: &js_sys::Function,
        blob_id: &str,
    ) -> Result<Promise, JsValue>;
    #[wasm_bindgen(method, catch, js_name=getBlob)]
    pub(crate) fn cached(this: &Store, blob_id: &str) -> Result<Promise, JsValue>;
    #[wasm_bindgen(method, catch, js_name=putBlob)]
    pub(crate) fn cache(this: &Store, blob: JsValue) -> Result<Promise, JsValue>;
    #[wasm_bindgen(method, getter, js_name = atomicWrites)]
    fn atomic_writes(this: &ContentHost) -> bool;
    #[wasm_bindgen(method, catch)]
    fn uuid(this: &ContentHost) -> Result<String, JsValue>;
    #[wasm_bindgen(method)]
    fn now(this: &ContentHost) -> f64;
    #[wasm_bindgen(method, js_name = snapshotChanged)]
    fn snapshot_changed(this: &ContentHost, path: &str) -> JsValue;

}

pub struct Download {
    budget: crate::memory::ByteBudget,
    store: Store,
    vault: String,
    policy: crate::rules::Policy,
}
pub type JsHost = Platform<ContentHost, Download>;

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
    async fn reserve(&self, bytes: f64) -> Result<Self::Reservation, JsValue> {
        self.context.budget.request(bytes).await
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
        self.check()?;
        let policy = self.context.policy.clone();
        let transfers = policy.host.transfers.clone();
        let js = self.js.clone();
        let vault = self.context.vault.clone();
        let id = blob_id.to_owned();
        let log = transfer.clone().unchecked_into::<Transfer>();
        transfers
            .download(Some(log), async move {
                let check =
                    Closure::wrap(Box::new(move || policy.check("pull"))
                        as Box<dyn Fn() -> Result<(), JsValue>>);
                wait(js.download(&vault, check.as_ref().unchecked_ref(), &id)).await
            })
            .await
    }
    fn check(&self) -> Result<(), JsValue> {
        self.context.policy.check("pull")
    }
    async fn cached(&self, blob_id: &str) -> Result<Option<(Option<String>, JsBytes)>, JsValue> {
        let row = wait(self.context.store.cached(blob_id)).await?;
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
        wait(self.context.store.cache(row)).await.map(drop)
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

pub(super) type Content = Rc<Payloads<JsHost>>;

pub(super) fn open(
    host: ContentHost,
    cipher: SyncCipher,
    store: Store,
    vault: String,
    policy: crate::rules::Policy,
) -> Content {
    Rc::new(Payloads::new(JsHost {
        context: Download {
            budget: host.memory(),
            store,
            vault,
            policy,
        },
        js: host,
        cipher,
    }))
}
