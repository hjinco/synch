//! Browser clock, task scheduling and JavaScript exception identity.
pub(crate) mod callbacks;
mod session;

use crate::{
    platform::{Transfer, get},
    push::PushHost,
};
use js_sys::Error;
use sync_protocol::transport::v2::UploadFailure;
use sync_resources::transfer;
use wasm_bindgen::prelude::*;

#[wasm_bindgen]
extern "C" {
    #[wasm_bindgen(js_namespace = performance)]
    fn now() -> f64;
    #[wasm_bindgen(method, js_name = isUploadError)]
    fn is_upload_error(this: &PushHost, error: &JsValue) -> bool;
}

fn status(error: &JsValue) -> Option<u16> {
    let value = get(error, "status").ok()?.as_f64()?;
    let code = value as u16;
    (f64::from(code) == value).then_some(code)
}

impl PushHost {
    pub(crate) fn upload_failure(&self, error: JsValue) -> UploadFailure<JsValue> {
        if self.is_upload_error(&error)
            && let Some(status) = status(&error)
        {
            let code = get(&error, "code")
                .ok()
                .and_then(|value| value.as_string())
                .unwrap_or_default();
            return UploadFailure::Rejected {
                error,
                status,
                code,
            };
        }
        UploadFailure::Host(error)
    }
}

#[derive(Clone)]
pub(crate) struct Browser;
pub(crate) type Downloads = sync_runtime::transfer::v2::Downloads<Browser>;

impl sync_platform::Executor for Browser {
    fn now(&self) -> f64 {
        now()
    }
    fn spawn(&self, task: impl Future<Output = ()> + 'static) {
        wasm_bindgen_futures::spawn_local(task);
    }
}

impl transfer::Host for Browser {
    type Error = JsValue;
    type Log = Transfer;
    fn closed(&self) -> JsValue {
        Error::new("Transfer scheduler is closed.").into()
    }
    fn congested(&self, error: &JsValue) -> bool {
        // A rejected request may carry any JS value, including throwing getters.
        let field = |key| get(error, key).ok().and_then(|value| value.as_string());
        transfer::congested(
            status(error),
            field("name").as_deref(),
            field("code").as_deref(),
        )
    }
    async fn begin(log: &Transfer, stage: &str) -> Result<(), JsValue> {
        log.begin(stage).await
    }
    fn end(log: &Transfer, stage: &str, success: bool) -> Result<(), JsValue> {
        log.end(stage, success)
    }
}
