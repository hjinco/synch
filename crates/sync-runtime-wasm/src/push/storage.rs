use crate::store::Tables;
use sync_runtime::{push::storage::Backend, store};
use wasm_bindgen::JsValue;

impl Backend for Tables {
    fn invalid(message: &str) -> JsValue {
        js_sys::Error::new(message).into()
    }
    fn entries(&self) -> &impl store::Tables<Error: Into<JsValue>> {
        self
    }
}
