use sync_runtime::coordinator::{Coordinator, Store};
use wasm_bindgen::prelude::*;

#[wasm_bindgen]
extern "C" {
    #[wasm_bindgen(typescript_type = "StateStore")]
    pub type Io;
    #[wasm_bindgen(method, catch)]
    async fn owner(this: &Io, path: &str) -> Result<JsValue, JsValue>;
    #[wasm_bindgen(method, catch)]
    async fn path(this: &Io, id: &str) -> Result<JsValue, JsValue>;
    #[wasm_bindgen(method)]
    fn stale(this: &Io) -> JsValue;
    #[wasm_bindgen(method)]
    fn changed(this: &Io, error: &JsValue) -> bool;
}

impl Store for Io {
    type Error = JsValue;
    async fn owner(&self, path: &str) -> Result<Option<String>, JsValue> {
        Ok(self.owner(path).await?.as_string())
    }
    async fn path(&self, id: &str) -> Result<Option<String>, JsValue> {
        Ok(self.path(id).await?.as_string())
    }
    fn stale(&self) -> JsValue {
        self.stale()
    }
    fn changed(&self, error: &JsValue) -> bool {
        self.changed(error)
    }
}

#[wasm_bindgen]
#[derive(Default)]
pub struct StateCoordinator(pub(crate) Coordinator);
#[wasm_bindgen]
impl StateCoordinator {
    #[wasm_bindgen(constructor)]
    pub fn new() -> Self {
        Self::default()
    }
}

#[wasm_bindgen(typescript_custom_section)]
const TYPES: &str = r#"
export interface StateStore {
    owner(path: string): Promise<string | undefined>;
    path(id: string): Promise<string | undefined>;
    stale(): unknown;
    changed(error: unknown): boolean;
}
"#;
