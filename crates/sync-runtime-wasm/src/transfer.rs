use sync_runtime::{
    pull_run::{self, PageAction},
    push_run,
};
use wasm_bindgen::prelude::*;

#[wasm_bindgen]
pub struct PullRun(pull_run::PullRun);

#[wasm_bindgen]
impl PullRun {
    #[wasm_bindgen(constructor)]
    pub fn new(cursor: u64, window_size: usize, recovering: bool) -> Self {
        Self(pull_run::PullRun::new(cursor, window_size, recovering))
    }

    pub fn receive(&mut self, keys: Vec<String>) -> Vec<u32> {
        self.0.receive(keys)
    }

    pub fn page(&mut self, target: u64, more: bool, buffered: usize) -> Result<String, JsError> {
        Ok(
            match self.0.page(target, more, buffered).map_err(JsError::new)? {
                PageAction::Buffer => "buffer",
                PageAction::Apply => "apply",
                PageAction::IncludeDeferred => "include-deferred",
                PageAction::Finish => "finish",
            }
            .into(),
        )
    }

    pub fn applied(&mut self, input: &str) -> Result<Option<u64>, JsError> {
        self.0
            .applied(serde_json::from_str(input)?)
            .map_err(JsError::new)
    }

    #[wasm_bindgen(js_name = needsFinalCursor)]
    pub fn needs_final_cursor(&self) -> bool {
        self.0.needs_final_cursor()
    }

    pub fn finish(&self, durable: Option<u64>) -> Result<String, JsError> {
        Ok(serde_json::to_string(
            &self.0.finish(durable).map_err(JsError::new)?,
        )?)
    }
}

#[wasm_bindgen]
pub struct PushRun(push_run::PushRun);

#[wasm_bindgen]
impl PushRun {
    #[wasm_bindgen(constructor)]
    pub fn new(cursor: u64) -> Self {
        Self(push_run::PushRun::new(cursor))
    }

    pub fn prepared(&mut self, batch: &str) -> Result<String, JsError> {
        Ok(serde_json::to_string(
            &self.0.prepared(serde_json::from_str(batch)?),
        )?)
    }

    pub fn accepted(&mut self, batch: &str) -> Result<(), JsError> {
        self.0.accepted(serde_json::from_str(batch)?);
        Ok(())
    }

    pub fn rejected(&mut self, result: &str) -> Result<String, JsError> {
        Ok(serde_json::to_string(
            &self.0.rejected(serde_json::from_str(result)?),
        )?)
    }

    pub fn finish(&self) -> Result<String, JsError> {
        Ok(serde_json::to_string(&self.0.finish())?)
    }
}
