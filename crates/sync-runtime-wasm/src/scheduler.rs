use serde::Deserialize;
use serde::de::{IntoDeserializer, value::Error};
use sync_runtime::scheduler;
use wasm_bindgen::prelude::*;

#[wasm_bindgen]
#[derive(Default)]
pub struct Schedule(scheduler::Schedule);

#[wasm_bindgen]
impl Schedule {
    #[wasm_bindgen(constructor)]
    pub fn new() -> Self {
        Self::default()
    }

    pub fn active(&self) -> bool {
        self.0.active()
    }
    pub fn status(&self) -> Result<String, JsError> {
        Ok(serde_json::to_string(&self.0.status())?)
    }

    #[wasm_bindgen(js_name = isCurrent)]
    pub fn is_current(&self, generation: u64) -> bool {
        self.0.is_current(generation)
    }

    #[wasm_bindgen(js_name = shouldYieldPush)]
    pub fn should_yield_push(&self, generation: u64) -> bool {
        self.0.should_yield_push(generation)
    }

    pub fn dispatch(&mut self, event: &str) -> Result<Option<String>, JsError> {
        let event =
            scheduler::Event::deserialize(IntoDeserializer::<Error>::into_deserializer(event))?;
        Ok(self.0.dispatch(event).map(str::to_owned))
    }

    pub fn queue(&mut self, work: &str) -> Result<(), JsError> {
        self.0.queue(scheduler::Work::deserialize(
            IntoDeserializer::<Error>::into_deserializer(work),
        )?);
        Ok(())
    }

    #[wasm_bindgen(js_name = localChange)]
    pub fn local_change(&mut self, deferred: bool) -> String {
        self.0.local_change(deferred).into()
    }

    pub fn requeue(&mut self, priority: Option<Vec<String>>) {
        self.0.requeue(priority);
    }

    #[wasm_bindgen(js_name = beginBatch)]
    pub fn begin_batch(&mut self, generation: u64) -> Result<String, JsError> {
        Ok(serde_json::to_string(&self.0.begin_batch(generation))?)
    }

    #[wasm_bindgen(js_name = advanceBatch)]
    pub fn advance_batch(&mut self, generation: u64, completed: &str) -> Result<String, JsError> {
        Ok(serde_json::to_string(&self.0.advance_batch(
            generation,
            serde_json::from_str(completed)?,
        ))?)
    }

    #[wasm_bindgen(js_name = nextRetry)]
    pub fn next_retry(&mut self, base_ms: f64, max_ms: f64) -> Result<String, JsError> {
        Ok(serde_json::to_string(&self.0.next_retry(base_ms, max_ms))?)
    }

    #[wasm_bindgen(js_name = resetRetry)]
    pub fn reset_retry(&mut self) {
        self.0.reset_retry();
    }

    #[wasm_bindgen(js_name = nextReconnect)]
    pub fn next_reconnect(&mut self, base_ms: f64, max_ms: f64) -> f64 {
        self.0.next_reconnect(base_ms, max_ms)
    }

    #[wasm_bindgen(js_name = resetReconnect)]
    pub fn reset_reconnect(&mut self) {
        self.0.reset_reconnect();
    }
}
