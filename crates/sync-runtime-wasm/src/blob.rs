//! Verified blob downloads on JavaScript primitives.

use crate::operations::Store;
use crate::platform::{Files, bytes, get, hashed, wait};
use js_sys::{Error, Promise, Reflect};
use sync_content::ports;
use sync_runtime::{blob::Fetch, crypto::Cipher};
use wasm_bindgen::prelude::*;
use wasm_bindgen_futures::JsFuture;

use crate::crypto::{self, JsBytes, SyncCipher};

#[wasm_bindgen]
extern "C" {
    #[wasm_bindgen(method, catch, js_name=getBlob)]
    fn get_blob(this: &Store, blob_id: &str) -> Result<Promise, JsValue>;
    #[wasm_bindgen(method, catch, js_name=putBlob)]
    fn put_blob(this: &Store, blob: JsValue) -> Result<Promise, JsValue>;

    #[wasm_bindgen(extends = Files)]
    #[derive(Clone)]
    pub type BlobFetch;
    #[wasm_bindgen(method, catch)]
    pub(crate) fn authorize(this: &BlobFetch, direction: &str) -> Result<Promise, JsValue>;
    pub(crate) type BlobClient;
    #[wasm_bindgen(method, getter)]
    pub(crate) fn blobs(this: &BlobFetch) -> BlobClient;
    #[wasm_bindgen(method, catch, js_name=downloadBlob)]
    pub(crate) fn download(
        this: &BlobClient,
        vault: &str,
        blob_id: &str,
        check: Option<&js_sys::Function>,
    ) -> Result<Promise, JsValue>;
}

impl BlobFetch {
    pub(crate) async fn vault_id(&self, direction: &str) -> Result<String, JsValue> {
        wait(self.authorize(direction))
            .await?
            .as_string()
            .ok_or_else(|| Error::new(&format!("Missing {direction} vault")).into())
    }
}

impl Store {
    pub(crate) async fn cached_blob(
        &self,
        id: &str,
    ) -> Result<Option<(Option<String>, JsBytes)>, JsValue> {
        let row = wait(self.get_blob(id)).await?;
        if row.is_null() || row.is_undefined() {
            return Ok(None);
        }
        Ok(Some((
            get(&row, "hash")?.as_string(),
            bytes(get(&row, "encryptedBytes")?)?,
        )))
    }

    pub(crate) async fn cache_blob(
        &self,
        id: &str,
        hash: &str,
        entry: &str,
        bytes: &JsBytes,
        now: f64,
    ) -> Result<(), JsValue> {
        wait(self.put_blob(remote_blob(id, hash, entry, bytes, now)?))
            .await
            .map(drop)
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

impl ports::Hash for JsFetch {
    type Error = JsValue;
    type Bytes = JsBytes;
    async fn hash(&self, input: JsBytes) -> Result<(String, JsBytes), JsValue> {
        hashed(wait(self.js.hash(&input.0)).await?)
    }
}
impl Fetch for JsFetch {
    type Crypto = crypto::CryptoHost;

    fn invalid(message: &str) -> JsValue {
        Error::new(message).into()
    }
    fn cipher(&self) -> &Cipher<crypto::CryptoHost> {
        self.cipher.inner()
    }
    async fn download(&self, blob_id: &str) -> Result<JsBytes, JsValue> {
        let vault = JsFuture::from(self.authorization.clone())
            .await?
            .as_string()
            .ok_or_else(|| Error::new("Missing download vault"))?;
        let js = self.js.blobs();
        let id = blob_id.to_owned();
        self.transfers
            .download(Default::default(), async move {
                bytes(wait(js.download(&vault, &id, None)).await?)
            })
            .await
    }
}
