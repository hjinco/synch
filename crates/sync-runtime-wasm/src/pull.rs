mod content;
mod execute;

use crate::operations::Store as SyncStore;
use std::cell::OnceCell;

use crate::connection::Socket;
use js_sys::{Error, Function, JSON};
use serde::{Serialize, de::DeserializeOwned};
use sync_runtime::pull::*;
use sync_runtime::store::Query;
use sync_runtime::{coordinator::Coordinator, local::events::Outcome};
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
    #[wasm_bindgen(extends = crate::crypto::KeySource)]
    pub type Host;
    #[wasm_bindgen(method, catch)]
    fn options(this: &Host, store: &SyncStore) -> Result<JsValue, JsValue>;
    #[wasm_bindgen(method, catch)]
    async fn authorize(this: &Host) -> Result<JsValue, JsValue>;
    #[wasm_bindgen(method, getter)]
    fn application(this: &Host) -> execute::Host;
    #[wasm_bindgen(method, getter)]
    fn recovery(this: &Host) -> crate::recovery::RecoveryHost;
    #[wasm_bindgen(method, getter)]
    fn files(this: &Host) -> content::ContentHost;
    #[wasm_bindgen(method, catch, js_name = listEntryStates)]
    fn list_page(this: &Socket, request: JsValue) -> Result<js_sys::Promise, JsValue>;
    #[wasm_bindgen(method, catch)]
    fn version(this: &Host) -> Result<Option<f64>, JsValue>;
    #[wasm_bindgen(method, catch)]
    fn excluded(this: &Host, path: &str) -> Result<JsValue, JsValue>;
    #[wasm_bindgen(method)]
    fn behind(this: &Host) -> JsValue;
    #[wasm_bindgen(method)]
    fn waiting(this: &Host, ids: Vec<String>) -> JsValue;
    #[wasm_bindgen(method, catch)]
    fn check(this: &Host, version: Option<f64>) -> Result<(), JsValue>;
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
    fn observe_path(this: &Host) -> Result<crate::local::Host, JsValue>;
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

// Reconnect checks selection without opening a pull or acquiring a cipher.
pub(crate) struct Selection<T = ()> {
    host: Host,
    store: SyncStore,
    version: Option<f64>,
    selection: SelectionCheck<(JsValue, f64)>,
    session: T,
}

pub(crate) struct Session {
    runtime: crate::scheduler::Run,
    epoch: u64,
    vault: OnceCell<String>,
    cipher: crate::crypto::OperationCipher,
    content: OnceCell<content::Content>,
    socket: Socket,
    report: Function,
}

impl Session {
    fn check_store(&self) -> Result<(), JsValue> {
        self.runtime.check_store_for(self.epoch, "pull")
    }
}

pub(crate) type Io = Selection<Session>;

impl Io {
    fn cipher(&self) -> Result<crate::crypto::SyncCipher, JsValue> {
        self.session
            .cipher
            .get(|| crate::crypto::open_cipher(&self.host))
    }

    fn payloads(&self) -> Result<&content::Content, JsValue> {
        let cipher = self.cipher()?;
        let vault = self
            .session
            .vault
            .get()
            .ok_or_else(|| Error::new("Pull is not authorized."))?;
        Ok(self.session.content.get_or_init(|| {
            content::open(
                self.host.files(),
                cipher,
                self.store.clone(),
                vault.clone(),
                self.version,
            )
        }))
    }
}

impl Host {
    pub(crate) fn start(
        self,
        runtime: &crate::scheduler::Run,
        epoch: u64,
        socket: &Socket,
        report: Function,
    ) -> Result<(Io, Options), JsValue> {
        runtime.check_store_for(epoch, "pull")?;
        let store = runtime.store()?;
        let options = decode(self.options(&store)?)?;
        let session = Session {
            runtime: runtime.clone(),
            epoch,
            vault: OnceCell::new(),
            cipher: Default::default(),
            content: OnceCell::new(),
            socket: socket.clone(),
            report,
        };
        Ok((
            Selection::new(self, store, &runtime.engine.selection, session)?,
            options,
        ))
    }
}

impl<T> Selection<T> {
    pub(crate) fn new(
        host: Host,
        store: SyncStore,
        cache: &Cache,
        session: T,
    ) -> Result<Self, JsValue> {
        let version = host.version()?;
        let key = version.map(|v| (store.clone().into(), v));
        Ok(Self {
            host,
            store,
            version,
            selection: cache.begin(key),
            session,
        })
    }
    fn host(&self) -> &Host {
        &self.host
    }
}

impl<T> SelectionStore for Selection<T> {
    type Error = JsValue;
    async fn markers(&self) -> Result<Vec<Marker>, JsValue> {
        self.store.markers().await
    }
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
}

impl Store for Io {
    async fn checkpoint(&self, cursor: u64) -> Result<(), JsValue> {
        self.store.checkpoint(cursor as f64).await
    }
    async fn lookup_markers(&self, ids: &[String]) -> Result<Vec<Option<Marker>>, JsValue> {
        self.store.lookup_markers(ids).await
    }
    async fn save_markers(&self, files: &[Marker]) -> Result<(), JsValue> {
        self.store.save_markers(files).await
    }
    async fn remove_markers(&self, ids: &[String]) -> Result<(), JsValue> {
        self.store.remove_markers(ids).await
    }
    async fn entry(&self, id: &str) -> Result<Option<Row>, JsValue> {
        self.store.query(Query::Entry(id.into())).await
    }
    async fn owner(&self, path: &str) -> Result<Option<Row>, JsValue> {
        self.store.query(Query::EntryAt(path.into())).await
    }
    async fn remote(&self, id: &str) -> Result<Option<Row>, JsValue> {
        self.store.query(Query::Remote(id.into())).await
    }
    async fn remotes(&self) -> Result<Vec<Row>, JsValue> {
        self.store.query(Query::Remotes).await
    }
    async fn local(&self, id: &str) -> Result<Option<Row>, JsValue> {
        self.store.query(Query::Local(id.into())).await
    }
    async fn local_at(&self, path: &str) -> Result<Option<Row>, JsValue> {
        self.store.query(Query::LocalAt(path.into())).await
    }
    async fn stored(&self, id: &str) -> Result<Option<StoredEntry>, JsValue> {
        self.store.query(Query::State(id.into())).await
    }
    async fn dirty(&self, id: &str) -> Result<Option<Pending>, JsValue> {
        self.store.query(Query::Dirty(id.into())).await
    }
    async fn mutations(&self) -> Result<Vec<Pending>, JsValue> {
        self.store
            .query(Query::Pending {
                limit: None,
                exclude: Vec::new(),
            })
            .await
    }
    async fn cursor(&self) -> Result<u64, JsValue> {
        #[derive(serde::Deserialize)]
        struct Cursor(#[serde(deserialize_with = "sync_runtime::safe_integer")] u64);
        let Cursor(cursor) = decode(self.store.cursor().await?)?;
        Ok(cursor)
    }
    async fn recover(&self, state: &sync_runtime::coordinator::Coordinator) -> Result<(), JsValue> {
        self.session.check_store()?;
        self.session
            .runtime
            .replay_writes(self.host.recovery(), &self.store, state)
            .await
    }
    fn invalid(message: &str) -> JsValue {
        Error::new(message).into()
    }
}

host_methods!(Host, Io::host, Listing {
    hidden(path: &str) -> bool;
    same(a: &str, b: &str) -> bool;
}
    async fn authorize(&self) -> Result<(), JsValue> {
        self.session.check_store()?;
        let vault = self.host.authorize().await?.as_string().ok_or_else(|| Error::new("Missing download vault"))?;
        self.session.vault.set(vault).map_err(|_| Error::new("Pull already authorized"))?;
        self.session.check_store()
    }
    async fn progress(&self, progress: &Progress) -> Result<(), JsValue> {
        crate::operations::report(&self.session.report, "pull", progress).await
    }
    async fn list(&self, request: &Request) -> Result<Page, JsValue> {
        self.session.check_store()?;
        let page = JsFuture::from(self.session.socket.list_page(encode(request)?)?).await?;
        self.session.check_store()?;
        check_sizes(&page)?;
        decode(page)
    }
    async fn decrypt(&self, state: &State) -> Result<Metadata, JsValue> {
        self.cipher()?.open(&state.encrypted_metadata, &state.context()).await
    }
    fn behind(&self) -> JsValue {
        self.host.behind()
    }
    fn waiting(&self, ids: &[String]) -> JsValue {
        self.host.waiting(ids.to_vec())
    }
    fn check(&self) -> Result<(), JsValue> {
        self.session.check_store()?;
        self.host.check(self.version)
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
        self.payloads()?.estimate(sizes, paths).await
    }
    async fn reserve(&self, slot: usize, bytes: f64) -> Result<(), JsValue> {
        self.payloads()?.reserve(slot, bytes).await
    }
    async fn hash(&self, slot: usize, path: &str) -> Result<Option<String>, JsValue> {
        self.payloads()?.hash(slot, path).await
    }
    async fn content(&self, slot: usize, request: &Download<'_>) -> Result<(), JsValue> {
        self.payloads()?.content(slot, request).await
    }
    async fn copy(&self, slot: usize, path: &str, destination: &str) -> Result<(), JsValue> {
        self.payloads()?.copy(slot, path, destination).await
    }
    async fn pending_metadata(&self, pending: &Pending) -> Result<Metadata, JsValue> {
        let context = pending.context().ok_or_else(|| Error::new("Invalid pending revision"))?;
        self.cipher()?.open(&pending.encrypted_metadata, &context).await
    }
    async fn apply(&self, slot: usize, application: &Application) -> Result<AppliedFiles, JsValue> {
        self.session.check_store()?;
        let io = execute::Io {
            runtime: self.session.runtime.clone(),
            epoch: self.session.epoch,
            store: self.store.clone(),
            version: self.version,
            host: self.host.application(),
            recovery: self.host.recovery(),
            content: self.payloads()?.clone(),
            slot,
        };
        sync_runtime::pull::execute(&io, application).await
    }
    async fn merge(
        &self,
        slot: usize,
        id: &str,
        pending: &Pending,
        base: &Base,
    ) -> Result<Option<Merge>, JsValue> {
        self.payloads()?.merge(slot, id, pending, base).await
    }
    async fn record(&self, state: &Coordinator, slot: usize, paths: &[String]) -> Result<(), JsValue> {
        for path in paths {
            let owners = self.session.runtime.io.owners(&self.store)?;
            let io = crate::local::Io::with_cipher(self.host.observe_path()?, self.store.clone().into(), self.cipher()?);
            let hash = self.payloads()?.hash(slot, path);
            let outcome = crate::local::change::record_pull(state.clone(), owners, io, path.clone(), hash).await?;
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
        if let Some(content) = self.session.content.get() {
            content.release(slot);
        }
    }
    fn policy(&self) -> Result<String, JsValue> {
        self.host.policy()
    }
    fn failed(&self, error: &JsValue, files: &[FileEvent]) -> Result<(), JsValue> {
        self.host.failed(error, encode(files)?)
    }
);
