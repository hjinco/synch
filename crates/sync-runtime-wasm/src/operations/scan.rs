use crate::local::decode;
use crate::scheduler::Run;
use sync_runtime::{coordinator::Coordinator, operations::Runtime};
use wasm_bindgen::prelude::*;

#[wasm_bindgen]
extern "C" {
    pub(super) type Scan;
    #[wasm_bindgen(method, getter)]
    fn options(this: &Scan) -> JsValue;
    #[wasm_bindgen(method, catch)]
    fn keys(this: &Scan) -> Result<crate::local::Io, JsValue>;
    #[wasm_bindgen(method, catch)]
    async fn list(
        this: &Scan,
        store: &super::Store,
        keys: &crate::local::Io,
    ) -> Result<crate::local::Io, JsValue>;
    #[wasm_bindgen(method)]
    fn stale(this: &Scan, error: &JsValue) -> bool;
    #[wasm_bindgen(method, catch)]
    fn deleted(this: &Scan, paths: Vec<String>) -> Result<(), JsValue>;
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ScanResult {
    files_scanned: usize,
    pub files_queued_for_upsert: usize,
    pub files_queued_for_delete: usize,
}

impl Scan {
    pub(super) async fn run(
        &self,
        runtime: &Run,
        state: &Coordinator,
    ) -> Result<ScanResult, JsValue> {
        let store = runtime.store()?;
        let epoch = runtime.engine.core.store_epoch();
        let keys = crate::local::OperationKeys(self.keys()?);
        let result = runtime
            .engine
            .core
            .reconcile(
                state,
                decode(self.options())?,
                || runtime.changed(),
                async || {
                    runtime.check_store(epoch)?;
                    let listing = self.list(&store, &keys.0).await?;
                    runtime.check_store(epoch)?;
                    Ok(listing)
                },
                |error| self.stale(error),
            )
            .await?;
        let summary = ScanResult {
            files_scanned: result.files_scanned,
            files_queued_for_upsert: result.files_queued_for_upsert,
            files_queued_for_delete: result.queued_deletes.len(),
        };
        if !result.queued_deletes.is_empty() {
            self.deleted(result.queued_deletes)?;
        }
        Ok(summary)
    }
}
