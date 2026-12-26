use sync_runtime::application::activity::Kind as ActivityKind;
mod scan;
use crate::rules::path as valid;
use crate::{connection::Io, local::encode, scheduler::Run};
use js_sys::{JsString, Promise};
pub(crate) use scan::{PollSnapshot, Scan};
use std::{cell::RefCell, rc::Rc};
use sync_runtime::operations::LocalHost;
use sync_runtime::{operations, operations::Runtime};
use wasm_bindgen::prelude::*;
#[cfg(feature = "test-support")]
use wasm_bindgen_futures::future_to_promise;

pub(crate) type Engine = sync_runtime::SyncRuntime<crate::connection::Socket, Store>;

#[wasm_bindgen]
pub struct SyncRuntime {
    pub(crate) engine: Rc<Engine>,
    pub(crate) session: Rc<RefCell<Option<Run>>>,
    pub(crate) disposal: RefCell<Option<Promise>>,
}

#[wasm_bindgen]
extern "C" {
    #[wasm_bindgen(extends = crate::store::Tables, typescript_type = "import('../store/ports').SyncStore")]
    #[derive(Clone)]
    pub type Store;
    #[cfg(feature = "test-support")]
    #[wasm_bindgen(method, getter, catch, js_name = reconcilePhase)]
    pub(crate) fn reconcile_phase(this: &Store) -> Result<Option<js_sys::Function>, JsValue>;
    #[cfg(feature = "test-support")]
    #[wasm_bindgen(method, getter, js_name = scanMetadataConcurrency)]
    pub(crate) fn scan_metadata_concurrency(this: &Store) -> Option<u32>;
    #[cfg(feature = "test-support")]
    #[wasm_bindgen(method, getter, js_name = scanHashConcurrency)]
    pub(crate) fn scan_hash_concurrency(this: &Store) -> Option<f64>;
    #[wasm_bindgen(method, catch)]
    pub(crate) async fn close(this: &Store) -> Result<(), JsValue>;

    #[wasm_bindgen(method, catch)]
    fn rules(this: &Io) -> Result<JsValue, JsValue>;
    #[wasm_bindgen(method, getter)]
    fn app(this: &Io) -> crate::app::App;
    #[wasm_bindgen(method, catch)]
    fn scanning(this: &Io, active: bool) -> Result<(), JsValue>;
    #[wasm_bindgen(method)]
    fn changed(this: &Io) -> JsValue;
}

#[wasm_bindgen]
impl SyncRuntime {
    #[wasm_bindgen(constructor)]
    pub fn new(
        io: crate::connection::Io,
        shared: &crate::memory::SharedBudget,
    ) -> Result<Self, JsValue> {
        let live = crate::scheduler::Live::open(shared.budget(), crate::transfer::Browser)?;
        let app = io.app();
        let engine = Rc::new(Engine::default());
        let session = Rc::new(RefCell::new(None));
        let run = Run {
            session: Rc::downgrade(&session),
            live,
            engine: engine.clone(),
            rules: Default::default(),
            scans: Default::default(),
            app,
            vault: io.vault(),
            io,
        };
        session.replace(Some(run));
        Ok(Self {
            engine,
            session,
            disposal: RefCell::default(),
        })
    }

    #[wasm_bindgen(js_name=hasStore)]
    pub fn has_store(&self) -> bool {
        self.store().is_some()
    }

    #[wasm_bindgen(js_name=closeStore, unchecked_return_type="Promise<void>")]
    pub fn close_store(&self) -> Promise {
        if let Ok(run) = self.run() {
            run.scans.reset();
        }
        let engine = self.engine.clone();
        crate::connection::start(async move {
            engine.close_store().await?;
            Ok(JsValue::UNDEFINED)
        })
    }

    #[cfg(feature = "test-support")]
    #[wasm_bindgen(js_name=invalidateDeviceFileRules)]
    pub fn invalidate(&self) {
        self.engine.invalidate_file_rules()
    }

    #[cfg(feature = "test-support")]
    #[wasm_bindgen(js_name=shouldSyncPath)]
    pub fn includes(&self, path: &JsString) -> Result<bool, JsValue> {
        Ok(self
            .current_rules()?
            .rules
            .select(&valid(path)?, false)
            .included)
    }

    /// Return one ID per path, or null for invalid, excluded or missing files.
    #[wasm_bindgen(js_name=getPresenceEntryIds, unchecked_return_type="(string | null)[]")]
    pub async fn presence_entry_ids(
        &self,
        #[wasm_bindgen(unchecked_param_type = "readonly string[]")] paths: Vec<JsString>,
    ) -> Result<JsValue, JsValue> {
        let names = paths.iter().map(|name| valid(name).ok()).collect();
        encode(&self.engine.presence_entry_ids(&self.run()?, names).await?)
    }

    #[wasm_bindgen(js_name=getPresencePath, unchecked_return_type="string | null")]
    pub async fn presence_path(&self, id: String) -> Result<JsValue, JsValue> {
        let path = self
            .engine
            .path_for_entry_if(id, |path| {
                Ok(self.current_rules()?.rules.select(path, false).included)
            })
            .await?;
        Ok(path.map(JsValue::from).unwrap_or(JsValue::NULL))
    }

    #[cfg(feature = "test-support")]
    #[wasm_bindgen(js_name=reconcileOnce, unchecked_return_type="Promise<import('../host/local').ScanResult>")]
    pub fn reconcile(&self) -> Promise {
        // Reserve the local queue synchronously, even when the caller does not await.
        let scan = self
            .assert_open()
            .and_then(|_| operations::queue_scan(self.run()?));
        future_to_promise(async move { encode(&scan?.await?) })
    }
}

impl SyncRuntime {
    pub(crate) fn store(&self) -> Option<Store> {
        self.engine.store()
    }
}

impl LocalHost for Run {
    type FileStore = Store;
    fn attachment(&self) -> Option<sync_runtime::operations::Attachment<Self::FileStore>> {
        self.engine.attached()
    }
    async fn replay_files(
        &self,
        attachment: &sync_runtime::operations::Attachment<Self::FileStore>,
    ) -> Result<(), JsValue> {
        self.live
            .replay_local(
                self,
                attachment,
                crate::recovery::RecoveryHost::from(self.vault.clone()),
            )
            .await
    }
    fn invalid(message: &'static str) -> JsValue {
        js_sys::Error::new(message).into()
    }
    async fn local_activity<T>(
        &self,
        work: impl AsyncFnOnce() -> Result<T, JsValue>,
    ) -> Result<T, JsValue> {
        self.engine
            .activity(&self.app, ActivityKind::Local, async |_| work().await)
            .await
    }
    fn scanning(&self, active: bool) -> Result<(), JsValue> {
        self.io.scanning(active)
    }

    fn deleted(&self, paths: Vec<String>) -> Result<(), JsValue> {
        Scan::from(self.vault.clone()).deleted(paths)
    }
}

impl Runtime for Run {
    type Error = JsValue;
    fn current_rules(&self) -> Result<Rc<operations::FileSelection>, JsValue> {
        self.rules.get(self.io.rules()?)
    }
    fn changed(&self) -> JsValue {
        self.io.changed()
    }
    fn store_changed(&self, operation: &str) -> JsValue {
        js_sys::Error::new(&format!("Sync store changed during {operation}.")).into()
    }

    async fn restore(&self, ids: Option<Vec<String>>) -> Result<usize, JsValue> {
        use sync_runtime::{
            application::{AuxiliaryHost, blocks::Session},
            realtime::{ReadSource, SyncProtocol},
            scheduler::connection::Socket as _,
        };
        let source = if ids.is_none()
            && self.current_rules()?.rules.vault_config_rules.enabled
            && self.engine.active_protocol() != Some(SyncProtocol::V2)
        {
            let restored = self
                .with_history(async |socket| {
                    if socket.negotiated()?.protocol == SyncProtocol::V3 {
                        return self.reapply_settings(socket).await.map(Some);
                    }
                    Ok(None)
                })
                .await?;
            if let Some(count) = restored {
                return Ok(count);
            }
            ReadSource::Session(SyncProtocol::V2)
        } else {
            ReadSource::Standalone
        };
        self.clone()
            .local(false, async |runtime| {
                crate::config::restore(runtime, runtime.vault.clone().into(), ids, source).await
            })
            .await
    }
}

impl SyncRuntime {
    fn current_rules(&self) -> Result<Rc<operations::FileSelection>, JsValue> {
        self.run()?.current_rules()
    }
}

impl sync_runtime::SessionStore for Store {
    async fn has_write_journals(&self) -> Result<bool, JsValue> {
        Ok(!self.journal_ids().await?.is_empty())
    }
    async fn checkpoint(&self, cursor: u64) -> Result<(), JsValue> {
        self.checkpoint(cursor as f64).await
    }
    async fn marked(&self, ids: &[String]) -> Result<Vec<bool>, JsValue> {
        Ok(self
            .lookup_markers::<serde_json::Value>(ids)
            .await?
            .into_iter()
            .map(|m| m.is_some())
            .collect())
    }
    type Error = JsValue;
    fn changed() -> JsValue {
        js_sys::Error::new(sync_runtime::scheduler::SESSION_STORE_CHANGED).into()
    }
    fn tables(&self) -> &impl sync_vault_store::Tables<Error: Into<JsValue>> {
        self.unchecked_ref::<crate::store::Tables>()
    }
    fn missing() -> JsValue {
        js_sys::Error::new("Sync store is not initialized.").into()
    }
    fn deferred(&self) -> bool {
        self.deferred_files().is_some()
    }
    async fn cursor(&self) -> Result<u64, JsValue> {
        self.cursor().await
    }
}
