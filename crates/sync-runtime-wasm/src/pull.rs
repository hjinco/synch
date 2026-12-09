mod content;
mod execute;

pub(crate) use content::PullContent;

use js_sys::{Error, JSON};
use serde::{Serialize, de::DeserializeOwned};
use sync_runtime::pull::*;
use sync_runtime::store::Query;
use sync_runtime::{
    coordinator::Coordinator,
    local::events::{Change, Outcome},
};
use wasm_bindgen::prelude::*;
use wasm_bindgen_futures::JsFuture;

fn encode<T: Serialize + ?Sized>(value: &T) -> Result<JsValue, JsValue> {
    JSON::parse(&serde_json::to_string(value).map_err(|_| Error::new("Invalid pull write"))?)
}
/// JSON would turn a non-finite size into an absent size hint.
fn check_sizes(page: &JsValue) -> Result<(), JsValue> {
    let entries = js_sys::Reflect::get(page, &"entries".into())?;
    if !js_sys::Array::is_array(&entries) {
        return Ok(());
    }
    for entry in js_sys::Array::from(&entries)
        .iter()
        .filter(JsValue::is_object)
    {
        let size = js_sys::Reflect::get(&entry, &"blobSize".into())?;
        if size.as_f64().is_some_and(|size| !size.is_finite()) {
            let id = js_sys::Reflect::get(&entry, &"entryId".into())?;
            let id = id.as_string().unwrap_or_default();
            return Err(Error::new(&format!("Entry state {id} has an invalid blob size.")).into());
        }
    }
    Ok(())
}
fn decode<T: DeserializeOwned>(value: JsValue) -> Result<T, JsValue> {
    let json = if value.is_undefined() {
        "null".into()
    } else {
        String::from(JSON::stringify(&value)?)
    };
    serde_json::from_str(&json).map_err(|_| Error::new("Invalid pull data").into())
}

// The adapter owns reservations, keys and payloads. Only the scoped
// text merge callback reads file bytes. Preserve original JS exceptions.
#[wasm_bindgen]
extern "C" {
    pub type Host;
    #[wasm_bindgen(method, catch)]
    fn application(this: &Host, slot: usize) -> Result<execute::Io, JsValue>;
    #[wasm_bindgen(method, catch)]
    fn journal(this: &Host) -> Result<crate::recovery::Journal, JsValue>;
    #[wasm_bindgen(method, catch)]
    fn cipher(this: &Host) -> Result<crate::crypto::SyncCipher, JsValue>;
    #[wasm_bindgen(method, getter)]
    fn tables(this: &Host) -> crate::store::Tables;
    /// A fresh handle each call. Rust takes ownership of it.
    #[wasm_bindgen(method, catch)]
    fn content(this: &Host) -> Result<content::PullContent, JsValue>;
    #[wasm_bindgen(method, catch, js_name = cursor)]
    fn stored_cursor(this: &Host) -> Result<js_sys::Promise, JsValue>;
    #[wasm_bindgen(method, catch, js_name = list)]
    fn list_page(this: &Host, request: JsValue) -> Result<js_sys::Promise, JsValue>;
    #[wasm_bindgen(method, getter)]
    fn version(this: &Host) -> Option<f64>;
    #[wasm_bindgen(method, catch)]
    fn excluded(this: &Host, path: &str) -> Result<JsValue, JsValue>;
    #[wasm_bindgen(method)]
    fn behind(this: &Host) -> JsValue;
    #[wasm_bindgen(method)]
    fn waiting(this: &Host, ids: Vec<String>) -> JsValue;
    #[wasm_bindgen(method, catch)]
    fn check(this: &Host) -> Result<(), JsValue>;
    #[wasm_bindgen(method, catch)]
    fn changed(this: &Host) -> Result<(), JsValue>;
    #[wasm_bindgen(method, catch)]
    fn rollback(this: &Host, event: JsValue) -> Result<(), JsValue>;
    #[wasm_bindgen(method, catch)]
    fn allowed(this: &Host, path: &str, deleted: bool) -> Result<bool, JsValue>;
    #[wasm_bindgen(method, catch)]
    fn managed(this: &Host, path: &str) -> Result<bool, JsValue>;
    /// Milliseconds since the epoch, for naming conflict copies.
    #[wasm_bindgen(method)]
    fn now(this: &Host) -> f64;
    #[wasm_bindgen(method, catch, js_name=changedPaths)]
    fn changed_paths(this: &Host, error: &JsValue) -> Result<JsValue, JsValue>;
    #[wasm_bindgen(method, catch, js_name=observePath)]
    fn observe_path(this: &Host, slot: usize, path: &str) -> Result<crate::local::Io, JsValue>;
    #[wasm_bindgen(method, catch)]
    fn queued(this: &Host) -> Result<(), JsValue>;
    #[wasm_bindgen(method)]
    fn retry(this: &Host, error: &JsValue) -> bool;
    #[wasm_bindgen(method)]
    fn stale(this: &Host) -> JsValue;
    #[wasm_bindgen(method, catch)]
    fn policy(this: &Host) -> Result<String, JsValue>;
    #[wasm_bindgen(method, catch)]
    fn failed(this: &Host, error: &JsValue, files: JsValue) -> Result<(), JsValue>;
}

pub(crate) type Cache = std::rc::Rc<SelectionCache<(JsValue, f64)>>;

pub(crate) struct Io {
    host: Host,
    selection: SelectionCheck<(JsValue, f64)>,
}

impl Io {
    pub(crate) fn new(host: Host, cache: &Cache) -> Self {
        let key = host
            .version()
            .map(|version| (host.tables().into(), version));
        Self {
            host,
            selection: cache.begin(key),
        }
    }
    fn host(&self) -> &Host {
        &self.host
    }
}

host_methods!(Host, Io::host, SelectionStore {
    markers() -> Vec<Marker>;
}
    type Error = JsValue;
    fn needs_scan(&self) -> bool {
        self.selection.needs_scan()
    }
    async fn excluded(&self, path: &str) -> Result<bool, JsValue> {
        let decision = crate::rules::exclusion(self.host.excluded(path)?).await?;
        Ok(self.selection.excluded(decision))
    }
    fn remember(&self, pending: bool) {
        self.selection.remember(pending)
    }
);

host_methods!(Host, Io::host, Store {
    checkpoint(cursor: u64) -> ();
    lookup_markers => lookupMarkers(ids: &[String]) -> Vec<Option<Marker>>;
    save_markers => saveMarkers(files: &[Marker]) -> ();
    remove_markers => removeMarkers(ids: &[String]) -> ();
}
    async fn entry(&self, id: &str) -> Result<Option<Row>, JsValue> {
        self.host.tables().query(Query::Entry(id.into())).await
    }
    async fn owner(&self, path: &str) -> Result<Option<Row>, JsValue> {
        self.host.tables().query(Query::EntryAt(path.into())).await
    }
    async fn remote(&self, id: &str) -> Result<Option<Row>, JsValue> {
        self.host.tables().query(Query::Remote(id.into())).await
    }
    async fn remotes(&self) -> Result<Vec<Row>, JsValue> {
        self.host.tables().query(Query::Remotes).await
    }
    async fn local(&self, id: &str) -> Result<Option<Row>, JsValue> {
        self.host.tables().query(Query::Local(id.into())).await
    }
    async fn local_at(&self, path: &str) -> Result<Option<Row>, JsValue> {
        self.host.tables().query(Query::LocalAt(path.into())).await
    }
    async fn stored(&self, id: &str) -> Result<Option<StoredEntry>, JsValue> {
        self.host.tables().query(Query::State(id.into())).await
    }
    async fn dirty(&self, id: &str) -> Result<Option<Pending>, JsValue> {
        self.host.tables().query(Query::Dirty(id.into())).await
    }
    async fn mutations(&self) -> Result<Vec<Pending>, JsValue> {
        self.host.tables().query(Query::Pending { limit: None, exclude: Vec::new() }).await
    }
    async fn cursor(&self) -> Result<u64, JsValue> {
        #[derive(serde::Deserialize)]
        struct Cursor(#[serde(deserialize_with = "sync_runtime::safe_integer")] u64);
        let Cursor(cursor) = decode(JsFuture::from(self.host.stored_cursor()?).await?)?;
        Ok(cursor)
    }
    async fn recover(&self, state: &sync_runtime::coordinator::Coordinator) -> Result<(), JsValue> {
        self.host.journal()?.run(state).await
    }
    fn invalid(message: &str) -> JsValue {
        Error::new(message).into()
    }
);

host_methods!(Host, Io::host, Listing {
    authorize() -> ();
    progress(progress: &Progress) -> ();
    hidden(path: &str) -> bool;
    same(a: &str, b: &str) -> bool;
}
    async fn list(&self, request: &Request) -> Result<Page, JsValue> {
        let page = JsFuture::from(self.host.list_page(encode(request)?)?).await?;
        check_sizes(&page)?;
        decode(page)
    }
    async fn decrypt(&self, state: &State) -> Result<Metadata, JsValue> {
        self.host.cipher()?.open(&state.encrypted_metadata, &state.context()).await
    }
    fn behind(&self) -> JsValue {
        self.host.behind()
    }
    fn waiting(&self, ids: &[String]) -> JsValue {
        self.host.waiting(ids.to_vec())
    }
    fn check(&self) -> Result<(), JsValue> {
        self.host.check()
    }
    fn changed(&self) -> Result<(), JsValue> {
        self.host.changed()
    }
    fn rollback(&self, event: Rollback<'_>) -> Result<(), JsValue> {
        self.host.rollback(encode(&event)?)
    }
    fn allowed(&self, path: &str, deleted: bool) -> Result<bool, JsValue> {
        self.host.allowed(path, deleted)
    }
    fn managed(&self, path: &str) -> Result<bool, JsValue> {
        self.host.managed(path)
    }
);

host_methods!(Host, Io::host, Workspace {
    exists(path: &str) -> bool;
}
    fn local_time(&self) -> Result<sync_runtime::rules::LocalTime, JsValue> {
        crate::rules::local_time(self.host.now())
    }
    async fn estimate(&self, sizes: &[u64], paths: &[String]) -> Result<f64, JsValue> {
        self.host.content()?.0.estimate(sizes, paths).await
    }
    async fn reserve(&self, slot: usize, bytes: f64) -> Result<(), JsValue> {
        self.host.content()?.0.reserve(slot, bytes).await
    }
    async fn hash(&self, slot: usize, path: &str) -> Result<Option<String>, JsValue> {
        self.host.content()?.0.hash(slot, path).await
    }
    async fn content(&self, slot: usize, request: &Download<'_>) -> Result<(), JsValue> {
        self.host.content()?.0.content(slot, request).await
    }
    async fn copy(&self, slot: usize, path: &str, destination: &str) -> Result<(), JsValue> {
        self.host.content()?.0.copy(slot, path, destination).await
    }
    async fn pending_metadata(&self, pending: &Pending) -> Result<Metadata, JsValue> {
        let context = pending.context().ok_or_else(|| Error::new("Invalid pending revision"))?;
        self.host.cipher()?.open(&pending.encrypted_metadata, &context).await
    }
    async fn apply(&self, slot: usize, application: &Application) -> Result<AppliedFiles, JsValue> {
        sync_runtime::pull::execute(&self.host.application(slot)?, application).await
    }
    async fn merge(
        &self,
        slot: usize,
        id: &str,
        pending: &Pending,
        base: &Base,
    ) -> Result<Option<Merge>, JsValue> {
        self.host.content()?.0.merge(slot, id, pending, base).await
    }
    async fn record(&self, state: &Coordinator, slot: usize, paths: &[String]) -> Result<(), JsValue> {
        for path in paths {
            let io = self.host.observe_path(slot, path)?;
            let outcome = crate::local::change::observe(state.clone(), io, path.clone(), Change::Pull, true).await?;
            if matches!(outcome, Outcome::Queued { .. }) {
                self.host.queued()?;
            }
        }
        Ok(())
    }
    async fn record_changed(&self, state: &Coordinator, slot: usize, error: &JsValue) -> Result<(), JsValue> {
        let paths: Vec<String> = decode(self.host.changed_paths(error)?)?;
        self.record(state, slot, &paths).await
    }
    fn retry(&self, error: &JsValue) -> bool {
        self.host.retry(error)
    }
    fn stale(&self) -> JsValue {
        self.host.stale()
    }
    fn release(&self, slot: usize) {
        if let Ok(content) = self.host.content() {
            content.0.release(slot);
        }
    }
    fn policy(&self) -> Result<String, JsValue> {
        self.host.policy()
    }
    fn failed(&self, error: &JsValue, files: &[FileEvent]) -> Result<(), JsValue> {
        self.host.failed(error, encode(files)?)
    }
);
