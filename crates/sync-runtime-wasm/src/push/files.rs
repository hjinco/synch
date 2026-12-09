//! Vault files and commit replies for one push. Rust looks up delete targets
//! and their aliases, names conflict copies and validates server replies.

use super::{decode, encode, service::Io};
use js_sys::Error;
use serde_json::{Value, json};
use std::{cell::RefCell, collections::HashMap};
use sync_runtime::{
    Operation,
    mutation::Row,
    push::{commit, workspace::*},
    store::Query,
};
use wasm_bindgen::prelude::*;

/// Host files plus the state of one push: the last commit's raw replies and
/// the alias spellings of local paths, read once per commit batch.
pub(super) struct Vault {
    pub(super) io: Io,
    policy: crate::rules::Policy,
    tables: crate::store::Tables,
    replies: RefCell<Vec<Value>>,
    spellings: RefCell<Option<HashMap<String, Vec<String>>>>,
}

impl Vault {
    pub(super) fn new(io: Io, tables: crate::store::Tables, policy: crate::rules::Policy) -> Self {
        Self {
            policy,
            tables,
            io,
            replies: RefCell::default(),
            spellings: RefCell::default(),
        }
    }

    /// A commit batch reads the local spellings again.
    pub(super) fn reset_aliases(&self) {
        self.spellings.borrow_mut().take();
    }

    /// The stored spelling of a local entry that names the same file as `path`.
    async fn alias(&self, path: &str) -> Result<Option<String>, JsValue> {
        if !self.io.aliases() {
            return Ok(None);
        }
        if self.spellings.borrow().is_none() {
            let locals: Vec<Row> = self.tables.query(Query::Locals).await?;
            let mut spellings: HashMap<String, Vec<String>> = HashMap::new();
            for path in locals
                .into_iter()
                .filter(|r| !r.deleted)
                .filter_map(|r| r.path)
            {
                spellings
                    .entry(crate::rules::fold(&path))
                    .or_default()
                    .push(path);
            }
            *self.spellings.borrow_mut() = Some(spellings);
        }
        let candidates = self
            .spellings
            .borrow()
            .as_ref()
            .and_then(|s| s.get(&crate::rules::fold(path)).cloned())
            .unwrap_or_default();
        for candidate in candidates {
            if self.io.same(path, &candidate).await? {
                return Ok(Some(candidate));
            }
        }
        Ok(None)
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
    async fn lookup(&self, path: &str) -> Result<Presence, JsValue> {
        let Some(found) = decode::<Option<String>>(&self.io.present(path).await?)? else {
            return Ok(Presence {
                present: false,
                owner: None,
            });
        };
        let mut owner: Option<Row> = self.tables.query(Query::LocalAt(found.clone())).await?;
        if owner.is_none()
            && let Some(alias) = self.alias(&found).await?
        {
            owner = self.tables.query(Query::LocalAt(alias)).await?;
        }
        Ok(Presence {
            present: true,
            owner,
        })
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
