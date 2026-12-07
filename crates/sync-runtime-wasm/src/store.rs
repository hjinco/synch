//! Store transactions decided in Rust. The host reads and writes the rows
//! inside one transaction and calls `decide` synchronously between them.

use crate::local::{decode, encode};
use sync_runtime::store::ReconcilePlan;
use wasm_bindgen::prelude::*;

#[wasm_bindgen(js_name = ReconcilePlan)]
pub struct Reconcile(ReconcilePlan);

#[wasm_bindgen(js_class = ReconcilePlan)]
impl Reconcile {
    #[wasm_bindgen(constructor)]
    pub fn new(
        #[wasm_bindgen(
            unchecked_param_type = "import('../store/records').SyncReconcileEntryUpdate[]"
        )]
        updates: JsValue,
    ) -> Result<Reconcile, JsValue> {
        Ok(Self(ReconcilePlan::new(decode(updates)?)))
    }

    #[wasm_bindgen(unchecked_return_type = "import('../store/ports').EntryReads")]
    pub fn reads(&self) -> Result<JsValue, JsValue> {
        encode(&self.0.reads())
    }

    #[wasm_bindgen(unchecked_return_type = "import('../store/ports').EntryWrites")]
    pub fn decide(
        &self,
        #[wasm_bindgen(
            unchecked_param_type = "(import('../store/entry-record').EntryRecord | null)[]"
        )]
        entries: JsValue,
        #[wasm_bindgen(unchecked_param_type = "(string | null)[]")] blob_hashes: JsValue,
    ) -> Result<JsValue, JsValue> {
        let writes = self
            .0
            .decide(decode(entries)?, decode(blob_hashes)?)
            .map_err(|error| js_sys::Error::new(&error.0))?;
        encode(&writes)
    }
}
