//! Inject the JS store and the vault cipher separately. Each invocation
//! retains its own original store rows and blob references, even across retries.
use super::{decode, encode, get};
use crate::crypto::SyncCipher;
use js_sys::{Array, Error, Object, Reflect};
use sync_runtime::push::{
    acceptance::{self, Acknowledgement, ApplyError, Write},
    ports::{AcceptanceStore, Snapshots},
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
}

pub(super) fn set(row: &JsValue, key: &str, value: &JsValue) -> Result<(), JsValue> {
    if !Reflect::set(row, &key.into(), value)? {
        return Err(Error::new("Cannot construct push write").into());
    }
    Ok(())
}

struct BatchStore<'a> {
    store: &'a Store,
    blobs: Vec<JsValue>,
}

impl AcceptanceStore for BatchStore<'_> {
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

pub(super) async fn apply_accepted_push_batch(
    state: &sync_runtime::coordinator::Coordinator,
    owners: &crate::coordinator::Io,
    store: &Store,
    cipher: &SyncCipher,
    accepted: &[Acknowledgement],
    blobs: Vec<JsValue>,
) -> Result<(), JsValue> {
    acceptance::apply_accepted(
        state,
        owners,
        &BatchStore { store, blobs },
        cipher,
        accepted,
    )
    .await
    .map_err(|error| match error {
        ApplyError::Dependency(original) => original,
        ApplyError::Invalid(message) => Error::new(message).into(),
        ApplyError::SnapshotConflict => {
            Error::new("Accepted push batch changed while applying; retry limit exceeded.").into()
        }
    })
}
