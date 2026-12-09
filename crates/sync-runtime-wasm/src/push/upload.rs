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
    #[wasm_bindgen(method, catch, js_name=uploadTransfer)]
    pub(super) fn transfer(this: &Io, path: &str, size: Option<f64>) -> Result<JsValue, JsValue>;
    #[wasm_bindgen(method, catch, js_name=uploadBlob)]
    fn upload_blob(
        this: &crate::blob::BlobClient,
        vault: &str,
        blob_id: &str,
        bytes: &Uint8Array,
        check: &js_sys::Function,
    ) -> Result<Promise, JsValue>;
    #[wasm_bindgen(method, js_name=isUploadError)]
    fn is_upload_error(this: &Io, error: &JsValue) -> bool;
}

#[derive(Clone)]
pub(super) struct Uploads {
    pub cache: std::rc::Rc<crate::memory::RetryCache>,
    pub vault: String,
    pub policy: crate::rules::Policy,
}

pub(super) type JsUploads = Platform<Io, Uploads>;

impl Io {
    pub(super) fn files(&self) -> &Files {
        self.as_ref()
    }
}

impl Host for JsUploads {
    type Crypto = crypto::CryptoHost;

    fn invalid(message: &str) -> JsValue {
        Error::new(message).into()
    }
    fn cipher(&self) -> &Cipher<crypto::CryptoHost> {
        self.cipher.inner()
    }
    async fn reserve(&self, bytes: f64) -> Result<Self::Reservation, JsValue> {
        self.context.cache.budget.request(bytes).await
    }
    type Reader = JsValue;
    async fn reader(&self, size: f64) -> Result<Option<(JsValue, f64)>, JsValue> {
        use sync_runtime::local::read::Reader;
        let reader = self.js.files().reader(size).await?;
        let bytes = reader.bytes();
        Ok(match reader {
            Reader::Stream(native) => Some((native, bytes)),
            Reader::Buffered(_) => None,
        })
    }
    async fn hash_stream(
        &self,
        reader: &JsValue,
        path: &str,
        size: f64,
    ) -> Result<String, JsValue> {
        self.js.files().stream_hash(reader, path, size).await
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
        self.context.policy.upload(path)?;
        let policy = self.context.policy.clone();
        let transfers = policy.host.transfers.clone();
        let js = self.js.clone();
        let vault = self.context.vault.clone();
        let path = path.to_owned();
        let id = blob_id.to_owned();
        let size = f64::from(bytes.0.byte_length());
        let bytes = bytes.0.clone();
        let log = transfer.clone().unchecked_into::<Transfer>();
        let result = transfers
            .upload(log, size, async move {
                let check =
                    Closure::wrap(Box::new(move || policy.upload(&path))
                        as Box<dyn Fn() -> Result<(), JsValue>>);
                wait(crate::blob::BlobFetch::blobs(js.as_ref()).upload_blob(
                    &vault,
                    &id,
                    &bytes,
                    check.as_ref().unchecked_ref(),
                ))
                .await
                .map(drop)
                .map_err(|error| {
                    if js.is_upload_error(&error) {
                        crate::transfer::Failure::Upload(error)
                    } else {
                        crate::transfer::Failure::Host(error)
                    }
                })
            })
            .await;
        let Some(failure) = result? else {
            return Ok(Uploaded::Ready);
        };
        let Some(status) = crate::transfer::status(&failure) else {
            return Err(failure);
        };
        let code = get(&failure, "code")?.as_string().unwrap_or_default();
        Uploaded::rejection(status, &code).ok_or(failure)
    }
    fn retained(&self, blob_id: &str, metadata: &str) -> Option<JsBytes> {
        self.context
            .cache
            .get(&self.context.vault, blob_id, metadata)
            .map(JsBytes)
    }
    fn retain_blob(&self, blob_id: &str, metadata: &str, bytes: &JsBytes) {
        self.context
            .cache
            .put(&self.context.vault, blob_id, metadata, &bytes.0)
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
