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

#[wasm_bindgen(js_name = fileChunkBytes)]
pub fn file_chunk_bytes() -> u32 {
    memory::FILE_CHUNK_BYTES
}

#[wasm_bindgen(js_name = shouldStream)]
pub fn should_stream(size: f64) -> bool {
    memory::should_stream(size)
}

#[wasm_bindgen]
extern "C" {
    #[wasm_bindgen(typescript_type = "import('./content/bytes-in-flight').BytesInFlightBudgetLike")]
    pub type Budget;
    #[wasm_bindgen(method, getter, js_name = pendingReservations)]
    fn waiting(this: &Budget) -> usize;
    #[wasm_bindgen(method, catch, js_name = resizeReservation)]
    fn resize(this: &Budget, previous: f64, next: f64) -> Result<(), JsValue>;
    #[wasm_bindgen(method, catch)]
    fn release(this: &Budget, size: f64) -> Result<(), JsValue>;

    type Idle;
    #[wasm_bindgen(method, catch)]
    async fn reclaim(this: &Idle) -> Result<(), JsValue>;
}

#[wasm_bindgen]
pub struct ContentReservation(memory::Reservation);

#[wasm_bindgen]
impl ContentReservation {
    #[wasm_bindgen(constructor)]
    pub fn new(size: f64) -> Self {
        Self(memory::Reservation::new(size))
    }

    pub fn retain(&mut self, budget: &Budget, bytes: f64) -> Result<(), JsValue> {
        if let Some((previous, next)) = self.0.retain(bytes).map_err(invalid)? {
            budget.resize(previous, next)?;
        }
        Ok(())
    }

    pub fn release(&mut self, budget: &Budget) -> Result<(), JsValue> {
        if let Some(size) = self.0.release() {
            budget.release(size)?;
        }
        Ok(())
    }
}

#[wasm_bindgen(js_name = reclaimIdle)]
pub async fn reclaim_idle(
    budget: Budget,
    #[wasm_bindgen(unchecked_param_type = "Set<import('./content/content-runtime').IdleContent>")]
    entries: js_sys::Set,
) -> Result<(), JsValue> {
    memory::reclaim(
        || budget.waiting() != 0,
        || {
            let first = entries.values().next()?;
            if first.done() {
                return Ok(None);
            }
            let entry = first.value();
            entries.delete(&entry);
            let idle = entry.unchecked_into::<Idle>();
            Ok(Some(async move { idle.reclaim().await }))
        },
    )
    .await
}
