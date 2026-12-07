pub(crate) mod change;

use crate::crypto::SyncCipher;
use js_sys::{Error, JSON};
use serde::{Serialize, de::DeserializeOwned};
use sync_runtime::{
    local::{
        Paths,
        events::{self, Events, Observer},
    },
    mutation::*,
    pull::Metadata,
    reconcile::{Entry, Listed, Scan},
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
    #[wasm_bindgen(method,catch,js_name=applyBatch)]
    async fn apply_batch(this: &Io, batch: JsValue) -> Result<JsValue, JsValue>;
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
    #[wasm_bindgen(method, catch)]
    fn fold(this: &Io, path: &str) -> Result<String, JsValue>;
    #[wasm_bindgen(method, catch)]
    fn cipher(this: &Io) -> Result<SyncCipher, JsValue>;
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

methods!(Events {
    local_at => localAt(path: &str) -> Option<Row>;
    local(id: &str) -> Option<Row>;
    visible(path: &str) -> Option<String>;
    remote(id: &str) -> Option<Row>;
    identify(path: &str) -> String;
    dirty(id: &str) -> Option<Pending>;
    deletes() -> Vec<Pending>;
    forget(id: &str) -> ();
    refresh(row: Row) -> ();
    apply(update: Update) -> ();
});

methods!(Scan {
    files(offset: usize, count: usize) -> Vec<Listed>;
    entries(offset: usize, count: usize) -> Vec<Entry>;
    excluded(path: &str) -> bool;
    excluded_alias => excludedAlias(path: &str) -> bool;
    hidden(path: &str) -> bool;
    lookup(path: &str) -> Option<Listed>;
    hash(handle: usize) -> String;
    clear_local => clearLocal(id: &str) -> ();
}
    type Batch = JsValue;
    fn prepare(&self, updates: &[Update]) -> Result<JsValue, JsValue> {
        // Bound each JSON conversion even when a rename cycle spans many files.
        const LIMIT: usize = 500;
        if updates.len() <= LIMIT { return encode(updates); }
        let parts = js_sys::Array::new();
        for chunk in updates.chunks(LIMIT) { parts.push(&encode(chunk)?); }
        Ok(parts.flat(1).into())
    }
    async fn apply_batch(&self, batch: JsValue) -> Result<(), JsValue> {
        self.apply_batch(batch).await.map(drop)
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
