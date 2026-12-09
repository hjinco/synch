use sync_runtime::memory;
use wasm_bindgen::prelude::*;

#[wasm_bindgen(js_name = memoryBudget)]
pub fn memory_budget(total: Option<f64>, mobile: bool) -> f64 {
    memory::budget(total, mobile)
}

fn invalid(message: &str) -> JsValue {
    js_sys::TypeError::new(message).into()
}

#[wasm_bindgen]
pub struct ByteBudget(memory::Budget);

#[wasm_bindgen]
impl ByteBudget {
    #[wasm_bindgen(constructor)]
    pub fn new(limit: f64) -> Result<Self, JsValue> {
        memory::Budget::new(limit).map(Self).map_err(invalid)
    }
    #[wasm_bindgen(getter)]
    pub fn reserved(&self) -> f64 {
        self.0.reserved()
    }
    pub fn acquire(&mut self, bytes: f64, wait: bool) -> Result<bool, JsValue> {
        self.0.acquire(bytes, wait).map_err(invalid)
    }
    pub fn resize(&mut self, previous: f64, next: f64) -> Result<usize, JsValue> {
        self.0.resize(previous, next).map_err(invalid)
    }
    pub fn release(&mut self, bytes: f64) -> Result<usize, JsValue> {
        self.0.release(bytes).map_err(invalid)
    }
    #[wasm_bindgen(js_name = cancelWaiters)]
    pub fn cancel_waiters(&mut self) {
        self.0.cancel_waiters()
    }
}
