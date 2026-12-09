use crate::scheduler::Run;
use sync_runtime::{coordinator::Coordinator, operations::Runtime};
use wasm_bindgen::prelude::*;

#[wasm_bindgen]
extern "C" {
    #[wasm_bindgen(extends = crate::crypto::KeySource, extends = crate::local::Host)]
    #[derive(Clone)]
    pub type Scan;
    #[wasm_bindgen(method, getter)]
    fn lookup(this: &Scan) -> bool;
    #[wasm_bindgen(method, getter)]
    fn aliases(this: &Scan) -> bool;
    #[wasm_bindgen(method, getter, js_name=checkHidden)]
    fn exclusions(this: &Scan) -> bool;
    #[wasm_bindgen(method, getter, js_name=hashConcurrency)]
    fn workers(this: &Scan) -> Option<f64>;
    #[wasm_bindgen(method, catch)]
    async fn list(this: &Scan) -> Result<crate::local::Listing, JsValue>;
    #[wasm_bindgen(method, js_name=retry)]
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
        let policy = crate::rules::Policy::new(runtime, store.deferred_files().is_some());
        let cipher = crate::crypto::open_cipher(self)?;
        let result = runtime
            .engine
            .core
            .reconcile(
                state,
                sync_runtime::reconcile::Options::new(
                    self.lookup(),
                    self.aliases(),
                    self.exclusions(),
                    self.workers(),
                ),
                || runtime.changed(),
                || runtime.store_changed("local work"),
                async || {
                    let listing = self.list().await?;
                    Ok(crate::local::Io::with_cipher(
                        self.clone().into(),
                        store.clone().into(),
                        cipher.clone(),
                        &runtime.budget,
                    )
                    .with_source(crate::local::ScanSource {
                        listing,
                        policy: policy.clone(),
                    }))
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
