//! Inject the existing JS store and crypto context separately. Each invocation
//! retains its own original store rows and blob references, even across retries.
use super::{Reader, decode, encode, get};
use js_sys::{Array, Error, Object, Reflect};
use sync_runtime::push::{
    acceptance::{self, Acknowledgement, ApplyError, Write},
    ports::{AcceptanceStore, MetadataContext, MetadataCrypto, Snapshots},
};
use wasm_bindgen::prelude::*;

#[wasm_bindgen]
extern "C" {
    #[wasm_bindgen(typescript_type = "import('../store/ports').SyncPushAcceptanceStore")]
    pub type Store;

    #[wasm_bindgen(method, catch, js_name = readPushEntries)]
    async fn read_entries(this: &Store, ids: Array) -> Result<JsValue, JsValue>;

    #[wasm_bindgen(method, catch, js_name = commitPushEntries)]
    async fn commit_entries(this: &Store, writes: Array) -> Result<JsValue, JsValue>;

    #[wasm_bindgen(
        extends = Reader,
        typescript_type = "Pick<import('../crypto/crypto').SyncCryptoContext, 'decryptMetadata' | 'encryptMetadata'>"
    )]
    pub type Crypto;

    #[wasm_bindgen(method, catch, js_name = encryptMetadata)]
    async fn encrypt(
        this: &Crypto,
        metadata: JsValue,
        context: JsValue,
    ) -> Result<JsValue, JsValue>;

    #[wasm_bindgen(
        typescript_type = "ReadonlyArray<import('../store/records').AcceptedPushMutationRow>"
    )]
    pub type AcceptedRows;
}

fn set(row: &JsValue, key: &str, value: &JsValue) -> Result<(), JsValue> {
    if !Reflect::set(row, &key.into(), value)? {
        return Err(Error::new("Cannot construct push write").into());
    }
    Ok(())
}

impl MetadataCrypto for Crypto {
    type Error = JsValue;

    async fn rebind(
        &self,
        ciphertext: &str,
        from: &MetadataContext,
        to: &MetadataContext,
    ) -> Result<String, JsValue> {
        let metadata = self.decrypt(ciphertext, encode(from)?).await?;
        self.encrypt(metadata, encode(to)?)
            .await?
            .as_string()
            .ok_or_else(|| Error::new("Expected encrypted metadata").into())
    }
}

struct BatchStore {
    store: Store,
    blobs: Vec<JsValue>,
}

impl AcceptanceStore for BatchStore {
    type Error = JsValue;
    type Evidence = Array;

    async fn read(&self, ids: &[&str]) -> Result<Snapshots<Array>, JsValue> {
        let ids = ids.iter().map(|id| JsValue::from_str(id)).collect();
        let original = self
            .store
            .read_entries(ids)
            .await?
            .dyn_into::<Array>()
            .map_err(|_| Error::new("Expected push snapshots"))?;
        let snapshots = decode(&original)?;
        Ok(Snapshots {
            expected: original,
            rows: snapshots,
        })
    }

    async fn commit(&self, expected: Array, writes: Vec<Write>) -> Result<bool, JsValue> {
        let batch = Array::new();
        for (i, write) in writes.into_iter().enumerate() {
            let original = expected.get(i as u32);
            let next = match write {
                Write::Keep => original.clone(),
                Write::Update(update) => {
                    let next = encode(&update)?;
                    if update.local.is_none() && !original.is_null() {
                        set(&next, "local", &get(&original, "local")?)?;
                    }
                    if update.dirty.is_some() {
                        // Preserve optional store fields on the newer mutation.
                        // Never mutate the original used for compare-and-write.
                        let old: Object = get(&original, "dirty")?.dyn_into()?;
                        let patch: Object = get(&next, "dirty")?.dyn_into()?;
                        let dirty = Object::assign_many(&Object::new(), &[old, patch])?;
                        set(&next, "dirty", &dirty)?;
                    }
                    next
                }
            };
            let row = Object::new();
            set(&row, "expected", &original)?;
            set(&row, "next", &next)?;
            set(&row, "blob", &self.blobs[i])?;
            batch.push(&row);
        }
        self.store
            .commit_entries(batch)
            .await?
            .as_bool()
            .ok_or_else(|| Error::new("Expected conditional write result").into())
    }
}

async fn apply_accepted_push_batch(
    store: Store,
    crypto: Crypto,
    accepted: AcceptedRows,
) -> Result<(), JsValue> {
    let rows = accepted.dyn_into::<Array>()?;
    let headers = Array::new();
    let mut blobs = Vec::with_capacity(rows.length() as usize);
    for row in rows.iter() {
        // Project the small header before serialization. A cached blob can
        // contain a whole encrypted file and must stay in the JS heap.
        let header = Object::new();
        let mutation = get(&row, "mutation")?;
        for key in ["entryId", "mutationId", "op", "hash"] {
            set(&header, key, &get(&mutation, key)?)?;
        }
        set(&header, "path", &get(&get(&row, "metadata")?, "path")?)?;
        for key in [
            "acceptedRevision",
            "acceptedAt",
            "remoteBlobId",
            "localHash",
        ] {
            set(&header, key, &get(&row, key)?)?;
        }
        headers.push(&header);
        let blob = get(&row, "remoteCacheBlob")?;
        blobs.push(if blob.is_undefined() {
            JsValue::NULL
        } else {
            blob
        });
    }
    let accepted: Vec<Acknowledgement> = decode(&headers)?;
    acceptance::apply_accepted(&BatchStore { store, blobs }, &crypto, &accepted)
        .await
        .map_err(|error| match error {
            ApplyError::Dependency(original) => original,
            ApplyError::Invalid(message) => Error::new(message).into(),
            ApplyError::SnapshotConflict => {
                Error::new("Accepted push batch changed while applying; retry limit exceeded.")
                    .into()
            }
        })
}

pub(super) fn callback() -> Closure<dyn Fn(Store, Crypto, AcceptedRows) -> js_sys::Promise> {
    Closure::wrap(Box::new(|store, crypto, rows| {
        wasm_bindgen_futures::future_to_promise(async move {
            apply_accepted_push_batch(store, crypto, rows).await?;
            Ok(JsValue::UNDEFINED)
        })
    }))
}
