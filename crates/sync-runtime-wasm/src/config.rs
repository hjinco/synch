use crate::{
    coordinator::{Io as Owners, StateCoordinator},
    local::{decode, encode},
    operations::Operations,
};
use std::rc::Rc;
use sync_runtime::{
    mutation::Row,
    operations::config::{self, Vault},
    rules::PathRules,
};
use wasm_bindgen::prelude::*;

#[wasm_bindgen]
extern "C" {
    #[wasm_bindgen(typescript_type = "import('./operation-ports').ConfigIO")]
    pub type Io;
    #[wasm_bindgen(method, catch)]
    fn rules(this: &Io) -> Result<JsValue, JsValue>;
    #[wasm_bindgen(method, catch)]
    async fn list(this: &Io) -> Result<JsValue, JsValue>;
    #[wasm_bindgen(method, catch)]
    async fn remote(this: &Io, id: &str) -> Result<JsValue, JsValue>;
    #[wasm_bindgen(method, catch)]
    async fn dirty(this: &Io, id: &str) -> Result<JsValue, JsValue>;
    #[wasm_bindgen(method, catch)]
    async fn local(this: &Io, id: &str) -> Result<JsValue, JsValue>;
    #[wasm_bindgen(method, catch)]
    async fn current(this: &Io, id: &str) -> Result<JsValue, JsValue>;
    #[wasm_bindgen(method, catch)]
    async fn download(this: &Io, row: JsValue) -> Result<JsValue, JsValue>;
    #[wasm_bindgen(method, catch)]
    async fn install(
        this: &Io,
        row: JsValue,
        content: JsValue,
        absent: bool,
    ) -> Result<JsValue, JsValue>;
}

struct Adapter {
    io: Io,
    owners: Owners,
}
impl Vault for Adapter {
    type Owners = Owners;
    type Content = JsValue;
    fn owners(&self) -> &Owners {
        &self.owners
    }
    fn rules(&self) -> Result<Rc<PathRules>, JsValue> {
        crate::operations::parse_rules(self.io.rules()?).map(Rc::new)
    }
    async fn list(&self) -> Result<Vec<(String, Option<String>)>, JsValue> {
        decode(self.io.list().await?)
    }
    async fn remote(&self, id: &str) -> Result<Option<Row>, JsValue> {
        decode(self.io.remote(id).await?)
    }
    async fn dirty(&self, id: &str) -> Result<bool, JsValue> {
        decode(self.io.dirty(id).await?)
    }
    async fn local(&self, id: &str) -> Result<Option<Row>, JsValue> {
        decode(self.io.local(id).await?)
    }
    async fn current(&self, id: &str) -> Result<Option<Row>, JsValue> {
        decode(self.io.current(id).await?)
    }
    async fn download(&self, row: &Row) -> Result<JsValue, JsValue> {
        self.io.download(encode(row)?).await
    }
    async fn install(
        &self,
        row: Row,
        content: Option<JsValue>,
        absent: bool,
    ) -> Result<bool, JsValue> {
        decode(
            self.io
                .install(encode(&row)?, content.unwrap_or(JsValue::NULL), absent)
                .await?,
        )
    }
}

#[wasm_bindgen]
impl Operations {
    #[wasm_bindgen(js_name=restoreConfig)]
    pub async fn restore_config(
        &self,
        state: &StateCoordinator,
        owners: Owners,
        io: Io,
        ids: Option<Vec<String>>,
    ) -> Result<usize, JsValue> {
        config::apply(&state.0, &Adapter { io, owners }, ids).await
    }
}
