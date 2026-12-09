use crate::crypto::JsBytes;
use sync_runtime::memory;
use wasm_bindgen::prelude::*;

#[wasm_bindgen(js_name = memoryBudget)]
pub fn memory_budget(total: Option<f64>, mobile: bool) -> f64 {
    memory::budget(total, mobile)
}

#[wasm_bindgen(js_name = fileChunkBytes)]
pub fn file_chunk_bytes() -> u32 {
    memory::FILE_CHUNK_BYTES
}

pub(crate) type ByteBudget = memory::ByteBudget<JsBytes, JsValue>;
pub(crate) type ContentReservation = memory::ContentReservation<JsBytes, JsValue>;
pub(crate) type RetryCache = memory::RetryCache<JsBytes, JsValue>;

#[wasm_bindgen]
pub struct SharedBudget {
    limit: Option<f64>,
    budget: ByteBudget,
}

#[wasm_bindgen]
impl SharedBudget {
    #[wasm_bindgen(constructor)]
    pub fn new(limit: Option<f64>) -> Result<Self, JsValue> {
        let budget = ByteBudget::new(limit, |message| js_sys::TypeError::new(message).into())?;
        Ok(Self { limit, budget })
    }

    #[wasm_bindgen(getter)]
    pub fn limit(&self) -> Option<f64> {
        self.limit
    }

    #[wasm_bindgen(getter, unchecked_return_type = "Error | undefined")]
    pub fn reason(&self) -> JsValue {
        self.budget.reason().cloned().unwrap_or(JsValue::UNDEFINED)
    }

    pub fn dispose(&self, reason: Option<js_sys::Error>) {
        self.budget.cancel(
            reason
                .unwrap_or_else(|| js_sys::Error::new("Bytes-in-flight budget was disposed."))
                .into(),
        );
    }
}

impl SharedBudget {
    pub(crate) fn open(&self) -> Result<ByteBudget, JsValue> {
        self.budget.check()?;
        Ok(self.budget.clone())
    }
}
