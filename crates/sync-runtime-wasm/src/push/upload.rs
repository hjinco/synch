//! Push uploads on JavaScript primitives. Bytes stay in `Uint8Array`s.

use super::service::Io;
use crate::platform::*;
use js_sys::{Error, Promise, Uint8Array};
use sync_content::{crypto::Cipher, upload::Host as ContentHost};
use sync_protocol::transport::v2::Uploaded;
use sync_runtime::transfer::v2::{
    UploadContent,
    push::payload::{Host, SourceInfo},
};
use wasm_bindgen::{JsCast, prelude::*};

use crate::crypto::{self, JsBytes};

#[wasm_bindgen]
extern "C" {
    #[wasm_bindgen(method, catch, js_name=readUpload)]
    fn read_upload(
        this: &Io,
        path: &str,
        size: Option<f64>,
        mtime: Option<f64>,
        bounded: bool,
    ) -> Result<Promise, JsValue>;

    #[wasm_bindgen(method, catch, js_name=uploadBlob)]
    fn upload_blob(
        this: &crate::blob::BlobClient,
        vault: &str,
        blob_id: &str,
        bytes: &Uint8Array,
        check: &js_sys::Function,
    ) -> Result<Promise, JsValue>;

}

#[derive(Clone)]
pub(super) struct Uploads {
    pub content: UploadContent<crate::transfer::Browser, JsBytes>,
    pub run: crate::session::Run,
}
pub(super) type JsUploads = Platform<Io, Uploads>;

impl ContentHost for JsUploads {
    type Crypto = crypto::CryptoHost;

    fn invalid(message: &str) -> JsValue {
        Error::new(message).into()
    }
    fn cipher(&self) -> &Cipher<crypto::CryptoHost> {
        self.cipher.inner()
    }
    fn observe(&self, transfer: &Transfer, plaintext_bytes: f64) {
        transfer.observe(plaintext_bytes)
    }
}
impl Host for JsUploads {
    type Reservation = crate::memory::ContentReservation;
    async fn reserve(&self, bytes: f64) -> Result<Self::Reservation, JsValue> {
        let budget = self.context.content.cache.budget();
        if self.uses_snapshot() {
            return budget
                .request_whole_file(
                    crate::local::byte_count(bytes)?,
                    sync_resources::memory::Purpose::Other,
                )
                .await;
        }
        budget.request(bytes).await
    }
    fn uses_snapshot(&self) -> bool {
        let files: &VaultFiles = self.js.as_ref();
        files.uses_snapshot()
    }
    fn deferred_snapshot(&self, error: &JsValue) -> bool {
        let files: &VaultFiles = self.js.as_ref();
        if !files.deferred_snapshot(error) {
            return false;
        }
        self.context.run.defer_snapshot(error);
        true
    }
    async fn read_source(
        &self,
        path: &str,
        source: SourceInfo,
        expected_hash: &str,
        _: bool,
        hold: sync_resources::memory::Hold,
    ) -> Result<sync_content::upload::SourceData<JsBytes>, JsValue> {
        if let Ok(digest) = sync_runtime::execution::mutation::parse_digest(expected_hash)
            && let Some(bytes) = self.context.run.scans.current().uploads.take(path, digest)
            && bytes.observed_mtime() == source.mtime
            && source
                .bytes
                .is_some_and(|size| size.0 == bytes.0.length() as f64)
        {
            return Ok(sync_content::upload::SourceData::Bytes(bytes));
        }
        let bounded = self
            .context
            .content
            .cache
            .budget()
            .resource_limits()
            .is_some()
            || self.uses_snapshot();
        let read =
            self.js
                .read_upload(path, source.bytes.map(|size| size.0), source.mtime, bounded);
        bytes(wait_held(read, hold).await?).map(sync_content::upload::SourceData::Bytes)
    }
    async fn upload(
        &self,
        blob_id: &str,
        path: &str,
        bytes: JsBytes,
        hold: sync_resources::memory::Hold,
        transfer: &Transfer,
    ) -> Result<Uploaded, JsValue> {
        let js = self.js.clone();
        self.context
            .content
            .upload(
                blob_id,
                path,
                bytes,
                transfer.clone(),
                async move |vault, id, bytes, check| {
                    let check = Closure::wrap(check);
                    wait_held(
                        crate::blob::BlobFetch::blobs(js.as_ref()).upload_blob(
                            &vault,
                            &id,
                            &bytes.0,
                            check.as_ref().unchecked_ref(),
                        ),
                        hold,
                    )
                    .await
                    .map(drop)
                    .map_err(|error| js.upload_failure(error))
                },
            )
            .await
    }
    fn retry_cache(&self) -> &crate::memory::RetryCache {
        &self.context.content.cache
    }
}
