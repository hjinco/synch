//! Store operations decided in Rust. Hosts read records with the lookups a
//! plan names and, for writes, call `decide` synchronously in the same
//! transaction.

use crate::local::{decode, encode};
use sync_runtime::store::{Plan, Query, Record, count};
use wasm_bindgen::prelude::*;

fn invalid(error: sync_runtime::store::Invalid) -> JsValue {
    js_sys::Error::new(&error.0).into()
}

#[wasm_bindgen]
pub struct EntryPlan(Plan);

#[wasm_bindgen]
impl EntryPlan {
    #[wasm_bindgen(constructor)]
    pub fn new(
        #[wasm_bindgen(unchecked_param_type = "import('../store/ports').EntryOp")] op: JsValue,
    ) -> Result<EntryPlan, JsValue> {
        Ok(Self(Plan::new(decode(op)?)))
    }

    #[wasm_bindgen(unchecked_return_type = "import('../store/ports').EntryReads")]
    pub fn reads(&self) -> Result<JsValue, JsValue> {
        encode(&self.0.reads())
    }

    /// `null` means write nothing.
    #[wasm_bindgen(unchecked_return_type = "import('../store/ports').PlannedEntryWrites | null")]
    pub fn decide(
        &self,
        #[wasm_bindgen(unchecked_param_type = "import('../store/entry-record').EntryRecord[][]")]
        entries: JsValue,
        #[wasm_bindgen(unchecked_param_type = "(string | null)[]")] blob_hashes: JsValue,
    ) -> Result<JsValue, JsValue> {
        let writes = self
            .0
            .decide(decode(entries)?, decode(blob_hashes)?)
            .map_err(invalid)?;
        encode(&writes)
    }
}

#[wasm_bindgen]
pub struct EntryQuery(Query);

#[wasm_bindgen]
impl EntryQuery {
    #[wasm_bindgen(constructor)]
    pub fn new(
        #[wasm_bindgen(unchecked_param_type = "import('../store/ports').EntryQueryInput")]
        query: JsValue,
    ) -> Result<EntryQuery, JsValue> {
        Ok(Self(decode(query)?))
    }

    #[wasm_bindgen(unchecked_return_type = "import('../store/ports').EntryLookup[]")]
    pub fn lookups(&self) -> Result<JsValue, JsValue> {
        encode(&self.0.lookups())
    }

    #[wasm_bindgen(unchecked_return_type = "unknown")]
    pub fn answer(
        &self,
        #[wasm_bindgen(unchecked_param_type = "import('../store/entry-record').EntryRecord[][]")]
        rows: JsValue,
    ) -> Result<JsValue, JsValue> {
        encode(&self.0.answer(decode(rows)?).map_err(invalid)?)
    }
}

#[wasm_bindgen(
    js_name = countEntryProgress,
    unchecked_return_type = "import('../store/records').SyncProgressCounts"
)]
pub fn count_entry_progress(
    #[wasm_bindgen(unchecked_param_type = "import('../store/entry-record').EntryRecord[]")]
    records: JsValue,
) -> Result<JsValue, JsValue> {
    encode(&count(&decode::<Vec<Record>>(records)?))
}
