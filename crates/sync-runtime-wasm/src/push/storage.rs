use super::{
    acceptance::{Store, set},
    decode, encode,
};
use js_sys::{Array, Object};
use sync_runtime::{
    mutation::{Row, Update},
    push::workspace::*,
};
use wasm_bindgen::prelude::*;

#[wasm_bindgen]
extern "C" {
    #[wasm_bindgen(method,catch,js_name=getDirtyEntryMutation)]
    async fn read_dirty(this: &Store, id: &str) -> Result<JsValue, JsValue>;
    #[wasm_bindgen(method,catch,js_name=updateDirtyEntry)]
    async fn update_dirty(this: &Store, row: JsValue) -> Result<(), JsValue>;
    #[wasm_bindgen(method,catch,js_name=getLocalStateById)]
    async fn read_local(this: &Store, id: &str) -> Result<JsValue, JsValue>;
    #[wasm_bindgen(method,catch,js_name=getRemoteStateById)]
    async fn read_remote(this: &Store, id: &str) -> Result<JsValue, JsValue>;
    #[wasm_bindgen(method,catch,js_name=getEntryById)]
    async fn read_entry(this: &Store, id: &str) -> Result<JsValue, JsValue>;
    #[wasm_bindgen(method,catch,js_name=clearDirtyEntryByMutationId)]
    async fn remove_dirty(this: &Store, id: &str) -> Result<(), JsValue>;
    #[wasm_bindgen(method,catch,js_name=clearLocalState)]
    async fn remove_local(this: &Store, id: &str) -> Result<(), JsValue>;
    #[wasm_bindgen(method,catch,js_name=applyReconcileEntryUpdates)]
    async fn write_updates(this: &Store, updates: Array) -> Result<(), JsValue>;
}

fn patch(row: JsValue, fields: impl serde::Serialize) -> Result<JsValue, JsValue> {
    Ok(Object::assign_many(
        &Object::new(),
        &[row.dyn_into()?, encode(&fields)?.dyn_into()?],
    )?
    .into())
}

impl Storage for Store {
    type Error = JsValue;
    type Original = JsValue;
    async fn dirty(&self, id: &str) -> Result<Option<(Version, JsValue)>, JsValue> {
        let row = self.read_dirty(id).await?;
        if row.is_null() || row.is_undefined() {
            return Ok(None);
        }
        Ok(Some((decode(&row)?, row)))
    }
    async fn status(&self, row: JsValue, status: Status) -> Result<(), JsValue> {
        self.update_dirty(patch(row, status)?).await
    }
}

impl Entries for Store {
    async fn local(&self, id: &str) -> Result<Option<Row>, JsValue> {
        decode(&self.read_local(id).await?)
    }
    async fn remote(&self, id: &str) -> Result<Option<Row>, JsValue> {
        decode(&self.read_remote(id).await?)
    }
    async fn entry(&self, id: &str) -> Result<Option<Row>, JsValue> {
        decode(&self.read_entry(id).await?)
    }
    async fn clear_dirty(&self, id: &str) -> Result<(), JsValue> {
        self.remove_dirty(id).await
    }
    async fn clear_local(&self, id: &str) -> Result<(), JsValue> {
        self.remove_local(id).await
    }
    async fn apply(&self, update: Update) -> Result<(), JsValue> {
        self.write_updates(Array::of1(&encode(&update)?)).await
    }
    async fn replace(
        &self,
        id: &str,
        row: JsValue,
        identity: Replacement,
        local: Option<Row>,
    ) -> Result<(), JsValue> {
        let update = Object::new();
        set(&update, "entryId", &id.into())?;
        set(&update, "dirty", &patch(row, identity)?)?;
        if let Some(local) = local {
            set(&update, "local", &encode(&local)?)?;
        }
        self.write_updates(Array::of1(&update)).await
    }
}
