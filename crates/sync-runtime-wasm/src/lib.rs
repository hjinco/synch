mod pull;
mod push;
mod reconcile;
mod recovery;
mod rules;
mod scheduler;
mod transfer;

use serde::{Serialize, de::DeserializeOwned};
use sync_runtime::local;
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

#[wasm_bindgen(js_name = planLocalChange)]
pub fn plan_local_change(input: &str) -> Result<String, JsError> {
    plan(input, local::plan_change)
}
