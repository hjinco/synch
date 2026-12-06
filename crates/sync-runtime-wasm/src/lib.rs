mod recovery;
mod scheduler;
mod transfer;

use serde::{Serialize, de::DeserializeOwned};
use sync_runtime::{conflict, local, pull, push, reconcile};
use wasm_bindgen::prelude::*;

// One round trip per snapshot. Keep JSON and JS errors at the Wasm boundary.
fn plan<I: DeserializeOwned, O: Serialize>(
    input: &str,
    decide: impl FnOnce(I) -> O,
) -> Result<String, JsError> {
    Ok(serde_json::to_string(&decide(serde_json::from_str(
        input,
    )?))?)
}

#[wasm_bindgen(js_name = mergeText3)]
pub fn merge_text3(base: &str, local: &str, remote: &str) -> Option<String> {
    sync_runtime::merge_text3(base, local, remote)
}

#[wasm_bindgen(js_name = planReconcile)]
pub fn plan_reconcile(input: &str) -> Result<String, JsError> {
    plan(input, |scan| reconcile::plan_reconcile(&scan))
}

#[wasm_bindgen(js_name = selectManifest)]
pub fn select_manifest(input: &str) -> Result<String, JsError> {
    plan(input, |entries: Vec<_>| pull::select_manifest(&entries))
}

#[wasm_bindgen(js_name = planPull)]
pub fn plan_pull(input: &str) -> Result<String, JsError> {
    plan(input, |window| pull::plan_pull(&window))
}

#[wasm_bindgen(js_name = groupPullByResources)]
pub fn group_pull_by_resources(input: &str) -> Result<String, JsError> {
    plan(input, |keys: Vec<_>| pull::group_by_resources(&keys))
}

#[wasm_bindgen(js_name = planConflict)]
pub fn plan_conflict(input: &str) -> Result<String, JsError> {
    plan(input, conflict::plan_conflict)
}

#[wasm_bindgen(js_name = planPush)]
pub fn plan_push(input: &str) -> Result<String, JsError> {
    plan(input, push::plan_push)
}

#[wasm_bindgen(js_name = planUpload)]
pub fn plan_upload(input: &str) -> Result<String, JsError> {
    plan(input, push::plan_upload)
}

#[wasm_bindgen(js_name = planRejection)]
pub fn plan_rejection(input: &str) -> Result<String, JsError> {
    plan(input, push::plan_rejection)
}

#[wasm_bindgen(js_name = pushBatchSize)]
pub fn push_batch_size(
    ready: usize,
    timer_expired: bool,
    finished: bool,
    waiting_for_memory: bool,
) -> usize {
    push::batch_size(ready, timer_expired, finished, waiting_for_memory)
}

#[wasm_bindgen(js_name = planLocalChange)]
pub fn plan_local_change(input: &str) -> Result<String, JsError> {
    plan(input, local::plan_change)
}

#[wasm_bindgen(js_name = restoreScanBaselines)]
pub fn restore_scan_baselines(input: &str) -> Result<String, JsError> {
    plan(input, |scan| local::restore_baselines(&scan))
}
