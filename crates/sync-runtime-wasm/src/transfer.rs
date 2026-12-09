use sync_runtime::transfer;
use wasm_bindgen::prelude::*;

// A JS number passed directly to a Wasm u16 would silently wrap.
pub(crate) fn status_code(value: f64) -> Option<u16> {
    let code = value as u16;
    (f64::from(code) == value).then_some(code)
}

#[wasm_bindgen(js_name = uploadedBytes)]
pub fn uploaded_bytes(status: f64, size: f64) -> Option<f64> {
    transfer::uploaded_bytes(status_code(status)?, size)
}

#[wasm_bindgen(js_name = downloadSucceeded)]
pub fn download_succeeded(status: f64) -> bool {
    status_code(status).is_some_and(transfer::download_succeeded)
}

#[wasm_bindgen]
pub struct TransferLane(sync_runtime::transfer::TransferLane);

#[wasm_bindgen]
impl TransferLane {
    #[wasm_bindgen(constructor)]
    pub fn new() -> Self {
        Self(sync_runtime::transfer::TransferLane::default())
    }

    pub fn admit(&mut self, now: f64, active: usize, queued: usize) -> usize {
        self.0.admit(now, active, queued)
    }

    pub fn succeeded(&mut self, bytes: f64, duration: f64) {
        self.0.succeeded(bytes, duration);
    }

    pub fn failed(
        &mut self,
        now: f64,
        #[wasm_bindgen(unchecked_param_type = "unknown")] error: JsValue,
    ) {
        // A rejected request can carry any JS value. Never mask the original failure.
        let field = |key| crate::platform::get(&error, key).ok();
        let status = field("status").and_then(|value| status_code(value.as_f64()?));
        let name = field("name").and_then(|value| value.as_string());
        let code = field("code").and_then(|value| value.as_string());
        self.0.failed(
            now,
            transfer::congested(status, name.as_deref(), code.as_deref()),
        );
    }
}
