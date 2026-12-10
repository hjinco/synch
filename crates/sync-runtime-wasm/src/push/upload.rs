//! Push uploads on JavaScript primitives. Bytes stay in `Uint8Array`s.

use super::service::Io;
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
    #[wasm_bindgen(method, catch, js_name=uploadBlob)]
    fn upload_blob(
        this: &crate::blob::BlobClient,
        vault: &str,
        blob_id: &str,
        bytes: &Uint8Array,
        check: &js_sys::Function,
    ) -> Result<Promise, JsValue>;

}

type Uploads = sync_runtime::application::UploadContent<
    crate::scheduler::Run,
    crate::transfer::Browser,
    JsBytes,
>;
pub(super) type JsUploads = Platform<Io, Uploads>;

impl Host for JsUploads {
    type Crypto = crypto::CryptoHost;

    fn invalid(message: &str) -> JsValue {
        Error::new(message).into()
    }
    fn cipher(&self) -> &Cipher<crypto::CryptoHost> {
        self.cipher.inner()
    }
    async fn reserve(&self, bytes: f64) -> Result<Self::Reservation, JsValue> {
        self.context.cache.budget().request(bytes).await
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
    fn observe(&self, transfer: &Transfer, plaintext_bytes: f64) {
        transfer.observe(plaintext_bytes)
    }
    async fn upload(
        &self,
        blob_id: &str,
        path: &str,
        bytes: &JsBytes,
        transfer: &Transfer,
    ) -> Result<Uploaded, JsValue> {
        let js = self.js.clone();
        self.context
            .transfers
            .upload(
                blob_id,
                path,
                bytes.clone(),
                transfer.clone(),
                async move |vault, id, bytes, check| {
                    let check = Closure::wrap(check);
                    wait(crate::blob::BlobFetch::blobs(js.as_ref()).upload_blob(
                        &vault,
                        &id,
                        &bytes.0,
                        check.as_ref().unchecked_ref(),
                    ))
                    .await
                    .map(drop)
                    .map_err(|error| js.upload_failure(error))
                },
            )
            .await
    }
    fn retry_cache(&self) -> &crate::memory::RetryCache {
        &self.context.cache
    }
}
