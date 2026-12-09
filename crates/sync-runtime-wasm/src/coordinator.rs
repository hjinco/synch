use sync_runtime::{
    coordinator::{Coordinator, Store},
    store::{EntryRow, Query},
};
use wasm_bindgen::prelude::*;

#[wasm_bindgen]
extern "C" {
    #[wasm_bindgen(typescript_type = "StateStore")]
    pub type Io;
    #[wasm_bindgen(method, getter)]
    pub(crate) fn tables(this: &Io) -> crate::store::Tables;
    #[wasm_bindgen(method)]
    fn stale(this: &Io) -> JsValue;
    #[wasm_bindgen(method)]
    fn changed(this: &Io, error: &JsValue) -> bool;
}

impl Store for Io {
    type Error = JsValue;
    async fn owner(&self, path: &str) -> Result<Option<String>, JsValue> {
        let entry: Option<EntryRow> = self.tables().query(Query::EntryAt(path.into())).await?;
        Ok(entry.map(|entry| entry.entry_id))
    }
    async fn path(&self, id: &str) -> Result<Option<String>, JsValue> {
        let entry: Option<EntryRow> = self.tables().query(Query::Entry(id.into())).await?;
        Ok(entry
            .and_then(|entry| entry.path)
            .filter(|path| !path.is_empty()))
    }
    fn stale(&self) -> JsValue {
        self.stale()
    }
    fn changed(&self, error: &JsValue) -> bool {
        self.changed(error)
    }
}

#[wasm_bindgen]
#[derive(Default)]
pub struct StateCoordinator(pub(crate) Coordinator);
#[wasm_bindgen]
impl StateCoordinator {
    #[wasm_bindgen(constructor)]
    pub fn new() -> Self {
        Self::default()
    }

    // Returning a wasm-bindgen class to Rust transfers the JS handle. Keep the
    // store's original handle usable by standalone operations.
    pub fn share(&self) -> Self {
        Self(self.0.clone())
    }
}

#[wasm_bindgen(typescript_custom_section)]
const TYPES: &str = r#"
export interface StateStore {
    /** Rust resolves path owners from these records. */
    readonly tables: import('./store/ports').SyncEntryTables;
    stale(): unknown;
    changed(error: unknown): boolean;
}
"#;
