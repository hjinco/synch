//! Pull content on JavaScript primitives. Bytes stay in `Uint8Array`s.

use crate::store::Store;

use crate::platform::*;
use js_sys::Error;
use sync_content::crypto::Cipher;
use sync_runtime::transfer::v2::pull::payload::{Cached, Host, PreparedSlot};
use wasm_bindgen::prelude::*;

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
    #[wasm_bindgen(method, js_name = snapshotChanged)]
    fn snapshot_changed(this: &ContentHost, path: &str) -> JsValue;

}

pub struct Download {
    store: Store,
    vault: String,
    downloads: crate::transfer::Downloads,
    budget: crate::memory::ByteBudget,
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
    fn bulk_window(&self) -> Option<u64> {
        let budget = &self.context.budget;
        budget.resource_limits().map(|_| budget.bulk_capacity())
    }
    async fn reserve(&self, bytes: f64) -> Result<Self::Reservation, JsValue> {
        self.context.budget.request(bytes).await
    }
    fn uses_snapshot(&self) -> bool {
        self.js.uses_snapshot()
    }
    async fn reserve_snapshot(&self, bytes: f64) -> Result<Self::Reservation, JsValue> {
        if !self.uses_snapshot() {
            return Err(Error::new("Invalid pull snapshot estimate").into());
        }
        self.context
            .budget
            .request_whole_file(
                crate::local::byte_count(bytes)?,
                sync_resources::memory::Purpose::Other,
            )
            .await
    }
    fn transfer(&self, path: &str, size: Option<f64>) -> Result<Transfer, JsValue> {
        Ok(Primitives::download_log(self.js.as_ref()).transfer(path, size))
    }
    fn observe(&self, transfer: &Transfer, plaintext_bytes: f64) {
        transfer.observe(plaintext_bytes)
    }
    async fn download(
        &self,
        blob_id: &str,
        limit: Option<u64>,
        hold: sync_resources::memory::Hold,
        transfer: &Transfer,
    ) -> Result<JsBytes, JsValue> {
        let js: &crate::blob::BlobFetch = self.js.as_ref();
        js.read(
            &self.context.downloads,
            &self.context.vault,
            blob_id,
            limit,
            transfer.clone(),
            hold,
        )
        .await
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

pub(super) type Content = PreparedSlot<JsHost>;

pub(super) fn open(
    host: ContentHost,
    cipher: SyncCipher,
    store: Store,
    vault: String,
    policy: crate::rules::Policy,
    socket: &crate::connection::Socket,
) -> Result<JsHost, JsValue> {
    let live = policy.host.live.clone();
    Ok(JsHost {
        context: Download {
            store,
            budget: live.budget.clone(),
            vault,
            downloads: live.pull_downloads(socket, policy)?,
        },
        js: host,
        cipher,
    })
}
