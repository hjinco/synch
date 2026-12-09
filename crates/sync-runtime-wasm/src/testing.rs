//! Adapter tests need individual operation results and interruption control.
//! Keep these entry points off the application runtime.
use crate::{local::encode, operations::SyncRuntime, push::PushWork};
use js_sys::Function;
use sync_runtime::operations::PullMode;
use wasm_bindgen::prelude::*;

#[wasm_bindgen(js_name=testPull, unchecked_return_type="import('./host/downloads').PullOnceResult")]
pub async fn pull(
    runtime: &SyncRuntime,
    #[wasm_bindgen(unchecked_param_type = "import('./host/downloads').OpenPull")] open: Function,
    read_only: bool,
) -> Result<JsValue, JsValue> {
    let run = runtime.run()?;
    let mode = if read_only {
        PullMode::ReadOnly
    } else {
        PullMode::Scheduled
    };
    encode(&run.apply_pull(run.state()?, open, mode).await?)
}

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
