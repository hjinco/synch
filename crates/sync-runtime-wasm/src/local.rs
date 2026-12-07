use js_sys::{Error, JSON};
use serde::{Serialize, de::DeserializeOwned};
use sync_runtime::{
    local::{
        Paths,
        events::{self, Events},
    },
    mutation::*,
    reconcile::{self, Entry, Listed, Scan},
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
    pub type Io;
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
}
methods!(Writer {
    encrypt(path: &str, hash: Option<&str>, context: Context<'_>) -> String;
}
    type Error = JsValue;
    fn invalid(message: &str) -> JsValue { Error::new(message).into() }
    fn uuid(&self) -> Result<String, JsValue> { self.uuid() }
    fn now(&self) -> f64 { self.now() }
);

methods!(Paths {
    same(a: &str, b: &str) -> bool;
    decrypt(pending: &Pending) -> String;
});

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
    stage(atomic: bool, updates: &[Update]) -> ();
    commit(excluded: Vec<String>) -> ();
}
    fn stale(&self) -> JsValue { self.stale() }
    fn included(&self, path: &str) -> Result<bool, JsValue> { self.included(path) }
    fn device(&self, path: &str) -> Result<bool, JsValue> { self.device(path) }
    fn fold(&self, path: &str) -> Result<String, JsValue> { self.fold(path) }
);

#[wasm_bindgen(typescript_custom_section)]
const LOCAL: &str = r#"
export function recordLocal(io: import('./local-ports').EventIO, path: string, event: import('./local-ports').LocalEvent): Promise<boolean>;
export function reconcileLocal(watch: StateWatch, io: import('./local-ports').ScanIO, options: import('./local-ports').ScanOptions): Promise<import('./local-ports').ScanResult>;
"#;
#[wasm_bindgen(js_name=recordLocal,skip_typescript)]
pub async fn record_local(io: Io, path: String, event: JsValue) -> Result<bool, JsValue> {
    events::record(&io, &path, decode(event)?).await
}
#[wasm_bindgen(js_name=reconcileLocal,skip_typescript)]
pub async fn reconcile_local(
    watch: &crate::coordinator::StateWatch,
    io: Io,
    options: JsValue,
) -> Result<JsValue, JsValue> {
    encode(&reconcile::reconcile(&io, decode(options)?, watch.0.clone()).await?)
}
