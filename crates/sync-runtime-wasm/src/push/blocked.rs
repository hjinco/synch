use crate::{runtime::SyncRuntime, store::Tables};
use sync_runtime::transfer::v2::push::blocked;
use wasm_bindgen::prelude::*;

#[wasm_bindgen]
extern "C" {
    #[wasm_bindgen(typescript_type = "import('../store/records').SyncBlockedSyncFile[]")]
    pub type Files;
}

#[wasm_bindgen]
impl SyncRuntime {
    #[wasm_bindgen(js_name=listBlockedSyncFiles)]
    pub async fn list_blocked(&self) -> Result<Files, JsValue> {
        let Some(store) = self.store() else {
            return Ok(js_sys::Array::new().unchecked_into());
        };
        let cipher = self.run()?.history().cipher()?;
        let warnings = blocked::list(store.unchecked_ref::<Tables>(), &cipher)
            .await
            .map_err(|error| error.0)?;
        Ok(super::encode(&warnings)?.unchecked_into())
    }
}
