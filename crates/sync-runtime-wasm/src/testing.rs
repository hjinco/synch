//! Upload tests control interruption and inspect individual batch results.
use crate::{local::encode, operations::SyncRuntime, push::PushWork};
use js_sys::Function;
use wasm_bindgen::prelude::*;

#[wasm_bindgen(js_name=testPush, unchecked_return_type="import('./host/uploads').PushPendingMutationsResult")]
pub async fn push(
    runtime: &SyncRuntime,
    work: PushWork,
    priority: Vec<String>,
    #[wasm_bindgen(unchecked_param_type = "(() => boolean) | undefined")] interrupt: Option<
        Function,
    >,
) -> Result<JsValue, JsValue> {
    let run = runtime.run()?;
    let result = work
        .execute(&run, &run.state()?, priority, || match &interrupt {
            Some(check) => Ok(check.call0(&JsValue::UNDEFINED)?.is_truthy()),
            None => Ok(false),
        })
        .await?;
    encode(&result)
}
