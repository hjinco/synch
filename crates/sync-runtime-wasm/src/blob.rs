//! Verified blob downloads on JavaScript primitives.

use crate::platform::{Files, bytes, get, hashed, wait};
use crate::{platform::Transfer, store::Store, transfer::Downloads};
use js_sys::{Error, Promise, Reflect};
use sync_content::{blob::Fetch, crypto::Cipher, ports};
use sync_protocol::{realtime::ReadSource, transport::DownloadRequest};
use sync_resources::memory::Hold;
use sync_runtime::driver::StoreWatch;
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
        check: &js_sys::Function,
        limit: Option<f64>,
    ) -> Result<Promise, JsValue>;
}

impl BlobFetch {
    pub(crate) async fn read(
        &self,
        downloads: &Downloads,
        vault: &str,
        id: &str,
        limit: Option<u64>,
        log: Transfer,
        hold: Hold,
    ) -> Result<JsBytes, JsValue> {
        let js = self.blobs();
        downloads
            .download(vault, id, log, async move |request, check| {
                let check = Closure::wrap(check);
                match request {
                    DownloadRequest::V2Blob { vault, id } => bytes(
                        crate::platform::wait_held(
                            js.download(
                                &vault,
                                &id,
                                check.as_ref().unchecked_ref(),
                                limit.map(|n| n as f64),
                            ),
                            hold,
                        )
                        .await?,
                    ),
                }
            })
            .await
    }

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
        let row = crate::platform::wait_held(self.get_blob(id), Hold::current()).await?;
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
        crate::platform::wait_held(
            self.put_blob(remote_blob(id, hash, entry, bytes, now)?),
            Hold::current(),
        )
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
    expected: Option<u64>,
    limit: u64,
    downloads: Downloads,
    js: BlobFetch,
    authorization: Promise,
    cipher: SyncCipher,
}

// Transport, decryption, bridge and output. Some v2 listings have no
// size catalog. Bound those reads to the ordinary window and recheck
// the buffered response before handing it to the cipher.
pub(crate) async fn reserve_auxiliary(
    run: &crate::session::Run,
    expected: Option<u64>,
) -> Result<Hold, JsValue> {
    let budget = &run.live.budget;
    let bytes = match expected {
        Some(n) => n
            .checked_mul(4)
            .ok_or_else(|| Error::new("Invalid retained size"))?,
        None => budget.bulk_capacity(),
    };
    if bytes < 4 * sync_content::crypto::encrypted_blob_size(0) as u64 {
        return Err(Error::new("Insufficient memory for a retained response").into());
    }
    budget.request_bulk(bytes).await?.hold(bytes)
}

impl JsFetch {
    pub(crate) fn new(
        run: &crate::session::Run,
        store: StoreWatch,
        source: ReadSource,
        expected: Option<u64>,
        js: BlobFetch,
        cipher: SyncCipher,
    ) -> Result<Self, JsValue> {
        Ok(Self {
            expected,
            limit: run.live.budget.bulk_capacity() / 4,
            downloads: run
                .engine
                .auxiliary_downloads(&run.live.transfers, store, source)?,
            authorization: js.authorize("download")?,
            js,
            cipher,
        })
    }
}

impl ports::Hash for JsFetch {
    type Error = JsValue;
    type Bytes = JsBytes;
    async fn hash(&self, input: JsBytes) -> Result<(String, JsBytes), JsValue> {
        hashed(crate::platform::wait_held(self.js.hash(&input.0), Hold::current()).await?)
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
        let body = self
            .js
            .read(
                &self.downloads,
                &vault,
                blob_id,
                Some(self.expected.unwrap_or(self.limit).min(self.limit)),
                Transfer::default(),
                Hold::current(),
            )
            .await?;
        use sync_platform::Bytes;
        if body.capacity_bytes() > self.limit
            || self
                .expected
                .is_some_and(|n| n != body.len() as u64 || body.capacity_bytes() > n)
        {
            return Err(Error::new("Unexpected or oversized retained response").into());
        }
        Ok(body)
    }
}

#[wasm_bindgen]
extern "C" {
    #[wasm_bindgen(method, catch, js_name = transferV3)]
    fn transfer_v3(
        this: &BlobClient,
        request: JsValue,
        body: Option<js_sys::Uint8Array>,
        check: &js_sys::Function,
    ) -> Result<Promise, JsValue>;
}

impl sync_protocol::transport::v3::Host for BlobClient {
    type Error = JsValue;
    type Bytes = JsBytes;
    fn invalid(message: &'static str) -> JsValue {
        Error::new(message).into()
    }

    async fn execute(
        &self,
        request: &sync_protocol::transport::v3::Request,
        body: Option<&JsBytes>,
        hold: Hold,
        check: Box<dyn Fn() -> Result<(), JsValue>>,
    ) -> Result<(u16, sync_protocol::transport::v3::Reply<JsBytes>), JsValue> {
        use crate::local::{decode, encode};
        use sync_protocol::transport::v3::Reply;
        let check = Closure::wrap(check);
        let response = crate::platform::wait_held(
            self.transfer_v3(
                encode(request)?,
                body.map(|b| b.0.clone()),
                check.as_ref().unchecked_ref(),
            ),
            hold,
        )
        .await?;
        let status = decode(get(&response, "status")?)?;
        let reply = if status == 204 {
            Reply::Empty
        } else if request.download_limit().is_some() {
            Reply::Ciphertext(bytes(get(&response, "bytes")?)?)
        } else {
            Reply::Json(decode(get(&response, "json")?)?)
        };
        Ok((status, reply))
    }
}
