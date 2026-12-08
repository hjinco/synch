//! Verified blob downloads on JavaScript primitives.

use js_sys::{Error, Promise, Reflect, Uint8Array};
use sync_runtime::{blob::Fetch, crypto::Cipher};
use wasm_bindgen::{JsCast, prelude::*};
use wasm_bindgen_futures::JsFuture;

use crate::crypto::{self, JsBytes, SyncCipher};

#[wasm_bindgen]
extern "C" {
    #[wasm_bindgen(typescript_type = "import('./operation-ports').BlobFetch")]
    pub type BlobFetch;
    #[wasm_bindgen(method, catch)]
    fn download(this: &BlobFetch, blob_id: &str) -> Result<Promise, JsValue>;
    #[wasm_bindgen(method, catch)]
    fn hash(this: &BlobFetch, bytes: &Uint8Array) -> Result<Promise, JsValue>;
}

fn bytes(value: JsValue) -> Result<JsBytes, JsValue> {
    value
        .dyn_into::<Uint8Array>()
        .map(JsBytes)
        .map_err(|_| Error::new("Expected file bytes").into())
}

pub(crate) struct JsFetch {
    pub js: BlobFetch,
    pub cipher: SyncCipher,
}

impl Fetch for JsFetch {
    type Error = JsValue;
    type Bytes = JsBytes;
    type Crypto = crypto::Host;

    fn invalid(message: &str) -> JsValue {
        Error::new(message).into()
    }
    fn cipher(&self) -> &Cipher<crypto::Host> {
        self.cipher.inner()
    }
    async fn download(&self, blob_id: &str) -> Result<JsBytes, JsValue> {
        bytes(JsFuture::from(self.js.download(blob_id)?).await?)
    }
    async fn hash(&self, input: JsBytes) -> Result<(String, JsBytes), JsValue> {
        let result = JsFuture::from(self.js.hash(&input.0)?).await?;
        let hash = Reflect::get(&result, &"hash".into())?
            .as_string()
            .ok_or_else(|| Error::new("Expected a content hash"))?;
        Ok((hash, bytes(Reflect::get(&result, &"bytes".into())?)?))
    }
}
