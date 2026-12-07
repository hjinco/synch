use wasm_bindgen::prelude::*;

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

    pub fn failed(&mut self, now: f64, congested: bool) {
        self.0.failed(now, congested);
    }
}
