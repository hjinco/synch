//! Vault filesystem primitives for one push.

use super::{decode, encode, service::Io};
use js_sys::Error;
use sync_content::Operation;
use sync_runtime::{execution::publication, transfer::v2::push::Files};
use wasm_bindgen::prelude::*;

impl Files for Io {
    type Error = JsValue;
    async fn hidden(&self, path: &str) -> Result<bool, JsValue> {
        crate::platform::Primitives::hidden(self.as_ref(), path).await
    }
    async fn same(&self, a: &str, b: &str) -> Result<bool, JsValue> {
        crate::platform::Primitives::same(self.as_ref(), a, b).await
    }
    async fn lookup(&self, path: &str) -> Result<Option<String>, JsValue> {
        decode(&self.present(path).await?)
    }
    fn supports_aliases(&self) -> bool {
        self.aliases()
    }
    async fn copy(&self, path: &str) -> Result<String, JsValue> {
        let at = crate::rules::local_time(self.now())?;
        let writer = self
            .copy_writer()
            .ok_or_else(|| Error::new("Conflict file writer is not configured."))?;
        sync_vault_io::conflict_copy(&writer, path, at, &self.uuid()?, async || {
            crate::platform::bytes(
                crate::platform::wait(crate::platform::Files::read(self.as_ref(), path)).await?,
            )
        })
        .await
    }
    fn conflict(
        &self,
        id: &str,
        op: Operation,
        path: &str,
        copy: Option<&str>,
    ) -> Result<(), JsValue> {
        self.conflict(encode(&serde_json::json!({
            "entryId": id, "op": op, "originalPath": path, "conflictPath": copy,
        }))?)
    }
    fn rejected(&self, error: &publication::ServerRejection) -> JsValue {
        crate::platform::Primitives::rejected(self.as_ref(), error)
    }
}
