pub(crate) mod change;

use crate::crypto::SyncCipher;
use js_sys::{Error, JSON};
use serde::{Serialize, de::DeserializeOwned};
use sync_runtime::{
    Operation,
    local::{
        Paths,
        events::{self, Events, Observer},
    },
    mutation::*,
    pull::Metadata,
    reconcile::{Entry, Listed, Scan},
    store::{EntryRow, Op, Query, Reconcile},
};
use wasm_bindgen::prelude::*;

pub(crate) fn encode<T: Serialize + ?Sized>(value: &T) -> Result<JsValue, JsValue> {
    JSON::parse(&serde_json::to_string(value).map_err(|_| Error::new("Invalid sync update"))?)
}
pub(crate) fn decode<T: DeserializeOwned>(value: JsValue) -> Result<T, JsValue> {
    let json = if value.is_undefined() {
        "null".into()
    } else {
        String::from(JSON::stringify(&value)?)
    };
    serde_json::from_str(&json).map_err(|e| {
        Error::new(&format!(
            "Invalid {} at column {}",
            std::any::type_name::<T>(),
            e.column()
        ))
        .into()
    })
}

#[wasm_bindgen]
extern "C" {
    #[derive(Clone)]
    pub type Io;
    #[wasm_bindgen(method, catch)]
    pub(crate) fn dispose(this: &Io) -> Result<(), JsValue>;
    #[wasm_bindgen(method)]
    fn stale(this: &Io) -> JsValue;
    #[wasm_bindgen(method, catch)]
    fn uuid(this: &Io) -> Result<String, JsValue>;
    #[wasm_bindgen(method)]
    fn now(this: &Io) -> f64;
    #[wasm_bindgen(method, catch)]
    fn included(this: &Io, path: &str) -> Result<bool, JsValue>;
    #[wasm_bindgen(method, catch)]
    fn device(this: &Io, path: &str) -> Result<bool, JsValue>;
    #[wasm_bindgen(method, catch, js_name = excludedAlias)]
    fn alias(this: &Io, path: &str) -> Result<JsValue, JsValue>;
    #[wasm_bindgen(method, catch)]
    fn fold(this: &Io, path: &str) -> Result<String, JsValue>;
    #[wasm_bindgen(method, catch)]
    fn cipher(this: &Io) -> Result<SyncCipher, JsValue>;
    #[wasm_bindgen(method, getter)]
    fn tables(this: &Io) -> crate::store::Tables;
    #[wasm_bindgen(method, catch)]
    async fn same(this: &Io, a: &str, b: &str) -> Result<JsValue, JsValue>;
}

impl Writer for Io {
    type Error = JsValue;
    fn invalid(message: &str) -> JsValue {
        Error::new(message).into()
    }
    fn uuid(&self) -> Result<String, JsValue> {
        self.uuid()
    }
    fn now(&self) -> f64 {
        self.now()
    }
    async fn encrypt(
        &self,
        path: &str,
        hash: Option<&str>,
        context: Context<'_>,
    ) -> Result<String, JsValue> {
        let metadata = Metadata {
            path: path.into(),
            hash: hash.map(Into::into),
        };
        self.cipher()?.seal(&metadata, &context).await
    }
}

impl Paths for Io {
    async fn same(&self, a: &str, b: &str) -> Result<bool, JsValue> {
        decode(self.same(a, b).await?)
    }
    async fn decrypt(&self, pending: &Pending) -> Result<String, JsValue> {
        let context = pending
            .context()
            .ok_or_else(|| Error::new("Invalid pending revision"))?;
        Ok(self
            .cipher()?
            .open(&pending.encrypted_metadata, &context)
            .await?
            .path)
    }
}

/// Entry rows come from the host store through Rust store queries.
impl Events for Io {
    async fn local_at(&self, path: &str) -> Result<Option<Row>, JsValue> {
        self.tables().query(Query::LocalAt(path.into())).await
    }
    async fn local(&self, id: &str) -> Result<Option<Row>, JsValue> {
        self.tables().query(Query::Local(id.into())).await
    }
    async fn visible(&self, path: &str) -> Result<Option<String>, JsValue> {
        let entry: Option<EntryRow> = self.tables().query(Query::EntryAt(path.into())).await?;
        Ok(entry.map(|entry| entry.entry_id))
    }
    async fn remote(&self, id: &str) -> Result<Option<Row>, JsValue> {
        self.tables().query(Query::Remote(id.into())).await
    }
    async fn identify(&self, path: &str) -> Result<String, JsValue> {
        match Events::visible(self, path).await? {
            Some(id) => Ok(id),
            None => Writer::uuid(self),
        }
    }
    async fn dirty(&self, id: &str) -> Result<Option<Pending>, JsValue> {
        self.tables().query(Query::Dirty(id.into())).await
    }
    async fn deletes(&self) -> Result<Vec<Pending>, JsValue> {
        let pending: Vec<Pending> = self
            .tables()
            .query(Query::Pending {
                limit: None,
                exclude: Vec::new(),
            })
            .await?;
        Ok(pending
            .into_iter()
            .filter(|p| p.op == Operation::Delete)
            .collect())
    }
    async fn forget(&self, id: &str) -> Result<(), JsValue> {
        self.tables().run(Op::Delete(id.into())).await.map(drop)
    }
    async fn refresh(&self, row: Row) -> Result<(), JsValue> {
        self.tables().run(Op::ApplyLocal(row)).await.map(drop)
    }
    async fn apply(&self, update: Update) -> Result<(), JsValue> {
        self.tables()
            .run(Op::Reconcile(vec![reconcile(&update)?]))
            .await
            .map(drop)
    }
}

/// The runtime's update as the store reads it.
fn reconcile(update: &Update) -> Result<Reconcile, JsValue> {
    serde_json::to_value(update)
        .and_then(serde_json::from_value)
        .map_err(|_| Error::new("Invalid sync update").into())
}

methods!(Scan {
    files(offset: usize, count: usize) -> Vec<Listed>;
    hidden(path: &str) -> bool;
    lookup(path: &str) -> Option<Listed>;
    hash(handle: usize) -> String;
}
    async fn excluded_alias(&self, path: &str) -> Result<Option<sync_runtime::rules::Exclusion>, JsValue> {
        let value = self.alias(path)?;
        if value.is_undefined() {
            return Ok(None);
        }
        crate::rules::exclusion(value).await.map(Some)
    }
    async fn entries(&self) -> Result<Vec<Entry>, JsValue> {
        self.tables().query(Query::ReconcileStates).await
    }
    type Batch = Vec<Reconcile>;
    fn prepare(&self, updates: &[Update]) -> Result<Vec<Reconcile>, JsValue> {
        updates.iter().map(reconcile).collect()
    }
    async fn clear_local(&self, id: &str) -> Result<(), JsValue> {
        self.tables().run(Op::ClearLocal(id.into())).await.map(drop)
    }
    async fn apply_batch(&self, batch: Vec<Reconcile>) -> Result<(), JsValue> {
        if batch.is_empty() { return Ok(()); }
        self.tables().run(Op::Reconcile(batch)).await.map(drop)
    }
    fn stale(&self) -> JsValue { self.stale() }
    fn included(&self, path: &str) -> Result<bool, JsValue> { self.included(path) }
    fn device(&self, path: &str) -> Result<bool, JsValue> { self.device(path) }
    fn fold(&self, path: &str) -> Result<String, JsValue> { self.fold(path) }
);

#[wasm_bindgen]
extern "C" {
    #[wasm_bindgen(method, catch)]
    fn suppressed(this: &Io, path: &str) -> Result<bool, JsValue>;
}
methods!(Observer {
    reserve() -> ();
    read() -> Option<events::Content>;
}
    fn suppressed(&self, path: &str) -> Result<bool, JsValue> { self.suppressed(path) }
);
