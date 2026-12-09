//! Pull content on JavaScript primitives. Bytes stay in `Uint8Array`s.

use crate::operations::Store;
use std::rc::Rc;

use crate::platform::*;
use js_sys::Error;
use sync_runtime::{
    crypto::Cipher,
    pull::payload::{Cached, Host, Payloads},
};
use wasm_bindgen::{JsCast, prelude::*};

use crate::crypto::{self, JsBytes, SyncCipher};

#[wasm_bindgen]
extern "C" {
    #[wasm_bindgen(
        extends = VaultFiles,
        extends = Primitives,
        extends = Files,
        extends = crate::blob::BlobFetch
    )]
    #[derive(Clone)]
    pub type ContentHost;
    #[wasm_bindgen(method, catch, js_name=downloadTransfer)]
    fn transfer(this: &ContentHost, path: &str, size: Option<f64>) -> Result<JsValue, JsValue>;
    #[wasm_bindgen(method, js_name = snapshotChanged)]
    fn snapshot_changed(this: &ContentHost, path: &str) -> JsValue;

}

pub struct Download {
    store: Store,
    vault: String,
    policy: crate::rules::Policy,
}
pub type JsHost = Platform<ContentHost, Download>;

impl Host for JsHost {
    type Crypto = crypto::CryptoHost;

    fn invalid(message: &str) -> JsValue {
        Error::new(message).into()
    }
    fn snapshot_changed(&self, path: &str) -> JsValue {
        self.js.snapshot_changed(path)
    }
    fn cipher(&self) -> &Cipher<crypto::CryptoHost> {
        self.cipher.inner()
    }
    async fn reserve(&self, bytes: f64) -> Result<Self::Reservation, JsValue> {
        self.context.policy.host.budget.request(bytes).await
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
        let js = crate::blob::BlobFetch::blobs(self.js.as_ref());
        let vault = self.context.vault.clone();
        let id = blob_id.to_owned();
        let log = transfer.clone().unchecked_into::<Transfer>();
        transfers
            .download(Some(log), async move {
                let check =
                    Closure::wrap(Box::new(move || policy.check("pull"))
                        as Box<dyn Fn() -> Result<(), JsValue>>);
                wait(js.download(&vault, &id, Some(check.as_ref().unchecked_ref()))).await
            })
            .await
    }
    fn check(&self) -> Result<(), JsValue> {
        self.context.policy.check("pull")
    }
    async fn cached(&self, blob_id: &str) -> Result<Option<(Option<String>, JsBytes)>, JsValue> {
        self.context.store.cached_blob(blob_id).await
    }
    async fn cache(&self, blob: Cached<'_, JsBytes>) -> Result<(), JsValue> {
        self.context
            .store
            .cache_blob(
                blob.blob_id,
                blob.hash,
                blob.entry_id,
                blob.bytes,
                self.now(),
            )
            .await
    }
    fn atomic_writes(&self) -> bool {
        Primitives::atomic_writes(self.js.as_ref())
    }
    fn uuid(&self) -> Result<String, JsValue> {
        Primitives::uuid(self.js.as_ref())
    }
    fn now(&self) -> f64 {
        Primitives::now(self.js.as_ref())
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
            store,
            vault,
            policy,
        },
        js: host,
        cipher,
    }))
}
