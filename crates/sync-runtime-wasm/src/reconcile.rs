use sync_runtime::reconcile::{self, Reconcile};
use wasm_bindgen::prelude::*;

#[wasm_bindgen]
pub struct ReconcileRun(Reconcile);

#[wasm_bindgen]
impl ReconcileRun {
    #[wasm_bindgen(constructor)]
    pub fn new(missing: &str) -> Result<Self, JsError> {
        Ok(Self(Reconcile::new(serde_json::from_str(missing)?)))
    }

    #[wasm_bindgen(js_name = addFiles)]
    pub fn add_files(&mut self, files: &str) -> Result<Vec<usize>, JsError> {
        Ok(self.0.add_files(serde_json::from_str(files)?))
    }

    pub fn plan(&self, hashes: &str) -> Result<String, JsError> {
        let hashes = serde_json::from_str::<Vec<String>>(hashes)?;
        let actions = self.0.plan(&hashes).map_err(JsError::new)?;
        Ok(serde_json::to_string(&actions)?)
    }
}

#[wasm_bindgen(js_name = restoreScanBaselines)]
pub fn restore_scan_baselines(input: &str) -> Result<String, JsError> {
    super::plan(input, |entries: Vec<_>| {
        reconcile::restore_baselines(&entries)
    })
}
