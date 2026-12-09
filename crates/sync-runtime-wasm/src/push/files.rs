//! Vault filesystem primitives for one push.

use super::{decode, encode, service::Io};
use js_sys::Error;
use sync_runtime::{
    Operation,
    push::{commit, workspace::*},
};
use wasm_bindgen::prelude::*;

pub(super) struct Vault {
    pub(super) io: Io,
    policy: crate::rules::Policy,
}

impl Vault {
    pub(super) fn new(io: Io, policy: crate::rules::Policy) -> Self {
        Self { policy, io }
    }
}

impl Files for Vault {
    type Error = JsValue;
    fn device(&self, path: &str) -> Result<bool, JsValue> {
        self.policy.excludes_upload(path)
    }
    async fn excluded(&self, path: &str) -> Result<bool, JsValue> {
        Ok(self.policy.alias(path).await?.excluded())
    }
    async fn hidden(&self, path: &str) -> Result<bool, JsValue> {
        self.io.hidden(path).await
    }
    async fn same(&self, a: &str, b: &str) -> Result<bool, JsValue> {
        self.io.same(a, b).await
    }
    async fn lookup(&self, path: &str) -> Result<Option<String>, JsValue> {
        decode(&self.io.present(path).await?)
    }
    fn alias_fold(&self) -> Option<fn(&str) -> String> {
        self.io.aliases().then_some(crate::rules::fold)
    }
    async fn copy(&self, path: &str) -> Result<String, JsValue> {
        let at = crate::rules::local_time(self.io.now())?;
        let writer = self
            .io
            .copy_writer()
            .ok_or_else(|| Error::new("Conflict file writer is not configured."))?;
        sync_runtime::vault::conflict_copy(&writer, path, at, &self.io.uuid()?, async || {
            crate::platform::bytes(
                crate::platform::wait(crate::platform::Files::read(self.io.as_ref(), path)).await?,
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
        self.io.conflict(encode(&serde_json::json!({
            "entryId": id, "op": op, "originalPath": path, "conflictPath": copy,
        }))?)
    }
    fn rejected(&self, error: &commit::ServerRejection) -> JsValue {
        self.io.rejection(&error.code, &error.message)
    }
}
