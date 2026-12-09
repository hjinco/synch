//! Vault filesystem primitives and raw server replies for one push.

use super::{decode, encode, service::Io};
use js_sys::Error;
use serde_json::{Value, json};
use std::cell::RefCell;
use sync_runtime::{
    Operation,
    push::{commit, workspace::*},
};
use wasm_bindgen::prelude::*;

pub(super) struct Vault {
    pub(super) io: Io,
    policy: crate::rules::Policy,
    replies: RefCell<Vec<Value>>,
}

impl Vault {
    pub(super) fn new(io: Io, policy: crate::rules::Policy) -> Self {
        Self {
            policy,
            io,
            replies: RefCell::default(),
        }
    }

    /// Validates the header of every reply without coercing network values.
    /// A string revision must never clear a pending mutation or create a copy.
    pub(super) fn headers(&self, results: Vec<Value>) -> Result<Vec<commit::Reply>, JsValue> {
        let headers = results.iter().map(reply_header).collect::<Vec<_>>();
        *self.replies.borrow_mut() = results;
        serde_json::from_value(Value::Array(headers))
            .map_err(|_| Error::new("Invalid push entry data").into())
    }
}

fn exact(value: &Value) -> Value {
    value
        .as_u64()
        .filter(|n| *n <= sync_runtime::MAX_SAFE_INTEGER)
        .map_or(Value::Null, Value::from)
}

fn reply_header(result: &Value) -> Value {
    let field = |name: &str| result.get(name).cloned().unwrap_or(Value::Null);
    let detail = |name: &str| match result.get(name) {
        Some(value) if !value.is_null() => value.clone(),
        _ => result
            .get("details")
            .and_then(|d| d.get(name))
            .cloned()
            .unwrap_or(Value::Null),
    };
    let mut header = json!({
        "mutationId": field("mutationId"),
        "entryId": field("entryId"),
        "status": field("status"),
    });
    if result.get("status").and_then(Value::as_str) == Some("accepted") {
        header["revision"] = exact(&field("revision"));
        header["cursor"] = exact(&field("cursor"));
    } else {
        header["code"] = field("code");
        header["expected"] = exact(&detail("expectedBaseRevision"));
        header["received"] = exact(&detail("receivedBaseRevision"));
    }
    header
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
    fn rejected(&self, index: usize) -> JsValue {
        let replies = self.replies.borrow();
        match replies.get(index) {
            Some(reply) if reply.get("status").and_then(Value::as_str) == Some("rejected") => {
                let text = |name: &str| reply.get(name).and_then(Value::as_str).unwrap_or_default();
                self.io.rejection(text("code"), text("message"))
            }
            _ => Error::new("Invalid push repair").into(),
        }
    }
}
