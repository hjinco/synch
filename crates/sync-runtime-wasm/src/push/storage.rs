use crate::store::Tables;
use sync_runtime::{
    push::storage::Backend,
    store::{Op, Query},
};
use wasm_bindgen::JsValue;
impl Backend for Tables {
    fn invalid(message: &str) -> JsValue {
        js_sys::Error::new(message).into()
    }
    async fn read_local_at(
        &self,
        path: &str,
    ) -> Result<Option<sync_runtime::mutation::Row>, JsValue> {
        self.local_at(path).await
    }
    async fn query<T: serde::de::DeserializeOwned>(&self, q: Query) -> Result<T, JsValue> {
        self.query(q).await
    }
    async fn run(&self, op: Op) -> Result<bool, JsValue> {
        self.run(op).await
    }
}
