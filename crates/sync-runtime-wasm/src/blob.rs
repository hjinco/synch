//! Verified blob downloads on JavaScript primitives.

use crate::platform::hashed;
use js_sys::{Error, Promise, Reflect, Uint8Array};
use sync_runtime::{blob::Fetch, crypto::Cipher};
use wasm_bindgen::prelude::*;
use wasm_bindgen_futures::JsFuture;

use crate::crypto::{self, JsBytes, SyncCipher};

#[wasm_bindgen]
extern "C" {
    #[derive(Clone)]
    pub type BlobFetch;
    #[wasm_bindgen(method, catch)]
    pub(crate) fn authorize(this: &BlobFetch, direction: &str) -> Result<Promise, JsValue>;
    #[wasm_bindgen(method, catch)]
    fn download(this: &BlobFetch, vault: &str, blob_id: &str) -> Result<Promise, JsValue>;
    #[wasm_bindgen(method, catch)]
    fn hash(this: &BlobFetch, bytes: &Uint8Array) -> Result<Promise, JsValue>;
}

impl BlobFetch {
    pub(crate) async fn vault_id(&self, direction: &str) -> Result<String, JsValue> {
        crate::platform::wait(self.authorize(direction))
            .await?
            .as_string()
            .ok_or_else(|| Error::new(&format!("Missing {direction} vault")).into())
    }
}

pub(crate) fn remote_blob(
    blob_id: &str,
    hash: &str,
    entry_id: &str,
    bytes: &JsBytes,
    now: f64,
) -> Result<JsValue, JsValue> {
    let row = js_sys::Object::new();
    let set = |key: &str, value: &JsValue| Reflect::set(&row, &key.into(), value);
    set("blobId", &blob_id.into())?;
    set("hash", &hash.into())?;
    set("encryptedBytes", &bytes.0)?;
    set("role", &"remote".into())?;
    set("refEntryId", &entry_id.into())?;
    set("cachedAt", &now.into())?;
    Ok(row.into())
}

pub(crate) struct JsFetch {
    pub transfers: crate::transfer::BlobTransfers,
    pub js: BlobFetch,
    pub authorization: Promise,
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
        let vault = JsFuture::from(self.authorization.clone())
            .await?
            .as_string()
            .ok_or_else(|| Error::new("Missing download vault"))?;
        let js = self.js.clone();
        let id = blob_id.to_owned();
        self.transfers
            .download(None, async move {
                JsFuture::from(js.download(&vault, &id)?).await
            })
            .await
    }
    async fn hash(&self, input: JsBytes) -> Result<(String, JsBytes), JsValue> {
        hashed(JsFuture::from(self.js.hash(&input.0)?).await?)
    }
}
