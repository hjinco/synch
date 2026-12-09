//! Each invocation retains its own original snapshots and blob references,
//! even across retries. Rust compares and writes them on the host tables.
use super::storage::{from, patch};
use crate::{crypto::SyncCipher, store::Tables};
use js_sys::Error;
use serde_json::Value;
use sync_runtime::{
    push::{
        acceptance::{self, Acknowledgement, ApplyError, Write},
        ports::{AcceptanceStore, Snapshots},
    },
    store::{Op, PushWrite, Query},
};
use wasm_bindgen::prelude::*;

struct BatchStore<'a> {
    tables: &'a Tables,
    blobs: Vec<JsValue>,
}

impl AcceptanceStore for BatchStore<'_> {
    type Error = JsValue;
    type Evidence = Vec<Value>;

    async fn read(&self, ids: &[&str]) -> Result<Snapshots<Vec<Value>>, JsValue> {
        let ids = ids.iter().map(|id| (*id).to_owned()).collect();
        let expected: Vec<Value> = self.tables.query(Query::States(ids)).await?;
        let rows = from(Value::Array(expected.clone()))?;
        Ok(Snapshots { expected, rows })
    }

    async fn commit(&self, expected: Vec<Value>, writes: Vec<Write>) -> Result<bool, JsValue> {
        let mut batch = Vec::with_capacity(writes.len());
        for (i, write) in writes.into_iter().enumerate() {
            let original = expected.get(i).cloned().unwrap_or(Value::Null);
            let next = match write {
                Write::Keep => original.clone(),
                Write::Update(update) => {
                    let mut next = serde_json::to_value(&update)
                        .map_err(|_| Error::new("Invalid push write"))?;
                    if update.local.is_none() && !original.is_null() {
                        next["local"] = original["local"].clone();
                    }
                    if update.dirty.is_some() {
                        // Keep optional store fields on the newer mutation.
                        next["dirty"] = patch(&original["dirty"], &next["dirty"])?;
                    }
                    next
                }
            };
            let blob = self
                .blobs
                .get(i)
                .is_some_and(|blob| !blob.is_null() && !blob.is_undefined());
            batch.push(PushWrite {
                expected: original,
                next: from(next)?,
                blob,
            });
        }
        self.tables
            .run_with(Op::CommitPush(batch), self.blobs.clone())
            .await
    }
}

pub(super) async fn apply_accepted_push_batch(
    state: &sync_runtime::coordinator::Coordinator,
    owners: &crate::coordinator::Owners,
    tables: &Tables,
    cipher: &SyncCipher,
    accepted: &[Acknowledgement],
    blobs: Vec<JsValue>,
) -> Result<(), JsValue> {
    acceptance::apply_accepted(
        state,
        owners,
        &BatchStore { tables, blobs },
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
