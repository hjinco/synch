mod execute;

use js_sys::{Error, JSON, Uint8Array};
use serde::{Serialize, de::DeserializeOwned};
use sync_runtime::pull::*;
use sync_runtime::store::Query;
use sync_runtime::{
    coordinator::Coordinator,
    local::events::{Change, Outcome},
};
use wasm_bindgen::prelude::*;

fn encode<T: Serialize + ?Sized>(value: &T) -> Result<JsValue, JsValue> {
    JSON::parse(&serde_json::to_string(value).map_err(|_| Error::new("Invalid pull write"))?)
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
    pub type Io;
    #[wasm_bindgen(method, catch)]
    fn application(this: &Io, slot: usize) -> Result<execute::Io, JsValue>;
    #[wasm_bindgen(method, catch)]
    fn journal(this: &Io) -> Result<crate::recovery::Journal, JsValue>;
    #[wasm_bindgen(method, catch)]
    fn cipher(this: &Io) -> Result<crate::crypto::SyncCipher, JsValue>;
    #[wasm_bindgen(method, getter)]
    fn tables(this: &Io) -> crate::store::Tables;
    #[wasm_bindgen(method,catch,js_name=merge)]
    async fn prepare_merge(
        this: &Io,
        slot: usize,
        id: &str,
        pending: JsValue,
        base: JsValue,
        merge: &js_sys::Function,
    ) -> Result<JsValue, JsValue>;
    #[wasm_bindgen(method)]
    fn remember(this: &Io, clear: bool);
    #[wasm_bindgen(method)]
    fn behind(this: &Io) -> JsValue;
    #[wasm_bindgen(method)]
    fn waiting(this: &Io, ids: Vec<String>) -> JsValue;
    #[wasm_bindgen(method, catch)]
    fn check(this: &Io) -> Result<(), JsValue>;
    #[wasm_bindgen(method, catch)]
    fn changed(this: &Io) -> Result<(), JsValue>;
    #[wasm_bindgen(method, catch)]
    fn rollback(this: &Io, event: JsValue) -> Result<(), JsValue>;
    #[wasm_bindgen(method, catch)]
    fn allowed(this: &Io, path: &str, deleted: bool) -> Result<bool, JsValue>;
    #[wasm_bindgen(method, catch)]
    fn managed(this: &Io, path: &str) -> Result<bool, JsValue>;
    #[wasm_bindgen(method)]
    fn claim(this: &Io, path: &str);
    #[wasm_bindgen(method, js_name=resetClaims)]
    fn reset_claims(this: &Io);
    #[wasm_bindgen(method, catch, js_name=changedPaths)]
    fn changed_paths(this: &Io, error: &JsValue) -> Result<JsValue, JsValue>;
    #[wasm_bindgen(method, catch, js_name=observePath)]
    fn observe_path(this: &Io, slot: usize, path: &str) -> Result<crate::local::Io, JsValue>;
    #[wasm_bindgen(method, catch)]
    fn queued(this: &Io) -> Result<(), JsValue>;
    #[wasm_bindgen(method)]
    fn retry(this: &Io, error: &JsValue) -> bool;
    #[wasm_bindgen(method)]
    fn stale(this: &Io) -> JsValue;
    #[wasm_bindgen(method)]
    fn release(this: &Io, slot: usize);
    #[wasm_bindgen(method, catch)]
    fn policy(this: &Io) -> Result<String, JsValue>;
    #[wasm_bindgen(method, catch)]
    fn failed(this: &Io, error: &JsValue, files: JsValue) -> Result<(), JsValue>;
}

methods!(SelectionStore {
    markers() -> Vec<Marker>;
    excluded(path: &str) -> bool;
}
    type Error = JsValue;
    fn remember(&self, clear: bool) {
        self.remember(clear)
    }
);

methods!(Store {
    cursor() -> u64;
    checkpoint(cursor: u64) -> ();
    lookup_markers => lookupMarkers(ids: &[String]) -> Vec<Option<Marker>>;
    save_markers => saveMarkers(files: &[Marker]) -> ();
    remove_markers => removeMarkers(ids: &[String]) -> ();
}
    async fn entry(&self, id: &str) -> Result<Option<Row>, JsValue> {
        self.tables().query(Query::Entry(id.into())).await
    }
    async fn owner(&self, path: &str) -> Result<Option<Row>, JsValue> {
        self.tables().query(Query::EntryAt(path.into())).await
    }
    async fn remote(&self, id: &str) -> Result<Option<Row>, JsValue> {
        self.tables().query(Query::Remote(id.into())).await
    }
    async fn remotes(&self) -> Result<Vec<Row>, JsValue> {
        self.tables().query(Query::Remotes).await
    }
    async fn local(&self, id: &str) -> Result<Option<Row>, JsValue> {
        self.tables().query(Query::Local(id.into())).await
    }
    async fn local_at(&self, path: &str) -> Result<Option<Row>, JsValue> {
        self.tables().query(Query::LocalAt(path.into())).await
    }
    async fn stored(&self, id: &str) -> Result<Option<StoredEntry>, JsValue> {
        self.tables().query(Query::State(id.into())).await
    }
    async fn dirty(&self, id: &str) -> Result<Option<Pending>, JsValue> {
        self.tables().query(Query::Dirty(id.into())).await
    }
    async fn mutations(&self) -> Result<Vec<Pending>, JsValue> {
        self.tables().query(Query::Pending { limit: None, exclude: Vec::new() }).await
    }
    async fn recover(&self, state: &sync_runtime::coordinator::Coordinator) -> Result<(), JsValue> {
        self.journal()?.run(state).await
    }
    fn invalid(message: &str) -> JsValue {
        Error::new(message).into()
    }
);

methods!(Listing {
    authorize() -> ();
    list(request: &Request) -> Page;
    progress(progress: &Progress) -> ();
    hidden(path: &str) -> bool;
    same(a: &str, b: &str) -> bool;
}
    async fn decrypt(&self, state: &State) -> Result<Metadata, JsValue> {
        self.cipher()?.open(&state.encrypted_metadata, &state.context()).await
    }
    fn behind(&self) -> JsValue {
        self.behind()
    }
    fn waiting(&self, ids: &[String]) -> JsValue {
        self.waiting(ids.to_vec())
    }
    fn check(&self) -> Result<(), JsValue> {
        self.check()
    }
    fn changed(&self) -> Result<(), JsValue> {
        self.changed()
    }
    fn rollback(&self, event: Rollback<'_>) -> Result<(), JsValue> {
        self.rollback(encode(&event)?)
    }
    fn allowed(&self, path: &str, deleted: bool) -> Result<bool, JsValue> {
        self.allowed(path, deleted)
    }
    fn managed(&self, path: &str) -> Result<bool, JsValue> {
        self.managed(path)
    }
);

methods!(Workspace {
    exists(path: &str) -> bool;
    conflict_path => conflictPath(path: &str, collision: bool) -> String;
    estimate(sizes: &[u64], paths: &[String]) -> f64;
    reserve(slot: usize, bytes: f64) -> ();
    hash(slot: usize, path: &str) -> Option<String>;
    content(slot: usize, request: &Download<'_>) -> ();
    copy(slot: usize, path: &str, destination: &str) -> ();
}
    async fn pending_metadata(&self, pending: &Pending) -> Result<Metadata, JsValue> {
        let context = pending.context().ok_or_else(|| Error::new("Invalid pending revision"))?;
        self.cipher()?.open(&pending.encrypted_metadata, &context).await
    }
    async fn apply(&self, slot: usize, application: &Application) -> Result<AppliedFiles, JsValue> {
        sync_runtime::pull::execute(&self.application(slot)?, application).await
    }
    async fn merge(
        &self,
        slot: usize,
        id: &str,
        pending: &Pending,
        base: &Base,
    ) -> Result<Option<Merge>, JsValue> {
        let merge = Closure::<dyn Fn(Uint8Array, Uint8Array, Uint8Array) -> JsValue>::new(
            |base: Uint8Array, local: Uint8Array, remote: Uint8Array| {
                sync_runtime::conflict::merge_bytes(
                    &base.to_vec(),
                    &local.to_vec(),
                    &remote.to_vec(),
                )
                .map(|bytes| JsValue::from(Uint8Array::from(bytes.as_slice())))
                .unwrap_or(JsValue::UNDEFINED)
            },
        );
        decode(
            self.prepare_merge(
                slot,
                id,
                encode(pending)?,
                encode(base)?,
                merge.as_ref().unchecked_ref(),
            )
            .await?,
        )
    }
    fn claim(&self, path: &str) {
        self.claim(path)
    }
    fn reset_claims(&self) { self.reset_claims() }
    async fn record(&self, state: &Coordinator, slot: usize, paths: &[String]) -> Result<(), JsValue> {
        for path in paths {
            let io = self.observe_path(slot, path)?;
            let outcome = crate::local::change::observe(state.clone(), io, path.clone(), Change::Pull, true).await?;
            if matches!(outcome, Outcome::Queued { .. }) {
                self.queued()?;
            }
        }
        Ok(())
    }
    async fn record_changed(&self, state: &Coordinator, slot: usize, error: &JsValue) -> Result<(), JsValue> {
        let paths: Vec<String> = decode(self.changed_paths(error)?)?;
        self.record(state, slot, &paths).await
    }
    fn retry(&self, error: &JsValue) -> bool {
        self.retry(error)
    }
    fn stale(&self) -> JsValue {
        self.stale()
    }
    fn release(&self, slot: usize) {
        self.release(slot)
    }
    fn policy(&self) -> Result<String, JsValue> {
        self.policy()
    }
    fn failed(&self, error: &JsValue, files: &[FileEvent]) -> Result<(), JsValue> {
        self.failed(error, encode(files)?)
    }
);
