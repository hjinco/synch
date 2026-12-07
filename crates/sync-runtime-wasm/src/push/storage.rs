//! Push storage on the host's entry tables. Rust reads and writes the
//! records directly.

use serde::{Serialize, de::DeserializeOwned};
use serde_json::{Map, Value};
use sync_runtime::{
    mutation::{Row, Update},
    push::workspace::*,
    store::{Op, Query, Reconcile},
};
use wasm_bindgen::prelude::*;

use crate::store::Tables;

fn invalid(message: &str) -> JsValue {
    js_sys::Error::new(message).into()
}

pub(super) fn from<T: DeserializeOwned>(value: Value) -> Result<T, JsValue> {
    serde_json::from_value(value).map_err(|e| invalid(&format!("Invalid push entry data: {e}")))
}

/// Copies `row` and overwrites the fields `fields` sets.
pub(super) fn patch(row: &Value, fields: impl Serialize) -> Result<Value, JsValue> {
    let (Value::Object(row), Ok(Value::Object(fields))) = (row, serde_json::to_value(fields))
    else {
        return Err(invalid("Invalid push entry data"));
    };
    let mut merged: Map<String, Value> = row.clone();
    merged.extend(fields);
    Ok(Value::Object(merged))
}

impl Tables {
    async fn reconcile(&self, update: Value) -> Result<(), JsValue> {
        let update: Reconcile = from(update)?;
        self.run(Op::Reconcile(vec![update])).await.map(drop)
    }
}

impl Storage for Tables {
    type Error = JsValue;
    // The stored mutation, so a patch keeps every field the store holds.
    type Original = Value;
    async fn dirty(&self, id: &str) -> Result<Option<(Version, Value)>, JsValue> {
        let Some(row) = self.query::<Option<Value>>(Query::Dirty(id.into())).await? else {
            return Ok(None);
        };
        Ok(Some((from(row.clone())?, row)))
    }
    async fn status(&self, row: Value, status: Status) -> Result<(), JsValue> {
        let mutation = from(patch(&row, status)?)?;
        self.run(Op::MarkDirty {
            mutation,
            require_base_blob: false,
        })
        .await
        .map(drop)
    }
}

impl Entries for Tables {
    async fn local(&self, id: &str) -> Result<Option<Row>, JsValue> {
        self.query(Query::Local(id.into())).await
    }
    async fn remote(&self, id: &str) -> Result<Option<Row>, JsValue> {
        self.query(Query::Remote(id.into())).await
    }
    async fn entry(&self, id: &str) -> Result<Option<Row>, JsValue> {
        self.query(Query::Entry(id.into())).await
    }
    async fn clear_dirty(&self, id: &str) -> Result<(), JsValue> {
        self.run(Op::ClearMutation(id.into())).await.map(drop)
    }
    async fn clear_local(&self, id: &str) -> Result<(), JsValue> {
        self.run(Op::ClearLocal(id.into())).await.map(drop)
    }
    async fn apply(&self, update: Update) -> Result<(), JsValue> {
        self.reconcile(serde_json::to_value(update).map_err(|_| invalid("Invalid sync update"))?)
            .await
    }
    async fn replace(
        &self,
        id: &str,
        row: Value,
        identity: Replacement,
        local: Option<Row>,
    ) -> Result<(), JsValue> {
        let mut update = serde_json::json!({ "entryId": id, "dirty": patch(&row, identity)? });
        if let Some(local) = local {
            update["local"] =
                serde_json::to_value(local).map_err(|_| invalid("Invalid sync update"))?;
        }
        self.reconcile(update).await
    }
}
