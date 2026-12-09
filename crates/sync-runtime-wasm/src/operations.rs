use sync_runtime::diagnostics::activity::Kind as ActivityKind;
mod scan;
use crate::rules::path as valid;
use crate::{connection::Io, local::encode, scheduler::Run};
use js_sys::{JsString, Promise};
pub(crate) use scan::Scan;
use scan::ScanResult;
use std::{cell::RefCell, rc::Rc};
use sync_runtime::{coordinator::Coordinator, operations, operations::Runtime};
use wasm_bindgen::prelude::*;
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
    #[wasm_bindgen(extends = crate::store::Tables, typescript_type = "import('./store/ports').SyncStore")]
    #[derive(Clone)]
    pub type Store;
    #[wasm_bindgen(method, catch)]
    async fn close(this: &Store) -> Result<(), JsValue>;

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
        limit: Option<f64>,
        shared: Option<crate::memory::SharedBudget>,
    ) -> Result<Self, JsValue> {
        let budget = crate::memory::ByteBudget::open(limit, shared)?;
        let app = io.app();
        let engine = Rc::new(Engine::default());
        let session = Rc::new(RefCell::new(None));
        let run = Run {
            session: Rc::downgrade(&session),
            budget,
            transfers: crate::transfer::BlobTransfers::new(crate::transfer::Browser),
            resources: Default::default(),
            connections: Default::default(),
            engine: engine.clone(),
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

    #[wasm_bindgen(js_name=setStore)]
    pub fn set_store(&self, store: Store) -> Result<(), JsValue> {
        self.assert_open()?;
        let state = crate::coordinator::for_store(&store);
        self.engine.set_store(store, state);
        Ok(())
    }

    #[wasm_bindgen(js_name=hasStore)]
    pub fn has_store(&self) -> bool {
        self.store().is_some()
    }

    #[wasm_bindgen(js_name=detachStore, unchecked_return_type="import('./store/ports').SyncStore | null")]
    pub fn detach_store(&self) -> JsValue {
        self.engine
            .detach_store()
            .map(JsValue::from)
            .unwrap_or(JsValue::NULL)
    }

    #[wasm_bindgen(js_name=closeStore, unchecked_return_type="Promise<void>")]
    pub fn close_store(&self) -> Promise {
        let store = self.engine.detach_store();
        crate::connection::start(async move {
            if let Some(store) = store {
                store.close().await?;
            }
            Ok(JsValue::UNDEFINED)
        })
    }

    #[wasm_bindgen(js_name=invalidateDeviceFileRules)]
    pub fn invalidate(&self) {
        self.engine.core.invalidate()
    }

    #[wasm_bindgen(js_name=waitForLocalMutationWork, unchecked_return_type = "Promise<void>")]
    pub fn wait(&self) -> Promise {
        if !self.engine.core.local.busy() {
            return Promise::resolve(&JsValue::UNDEFINED);
        }
        let ticket = self.engine.core.local.reserve();
        future_to_promise(async move {
            ticket.wait().await;
            Ok(JsValue::UNDEFINED)
        })
    }

    #[wasm_bindgen(js_name=hasPolledReconcileSources)]
    pub fn needs_polling(&self) -> Result<bool, JsValue> {
        Ok(self.current_rules()?.rules.needs_polling())
    }
    #[wasm_bindgen(js_name=shouldSyncPath)]
    pub fn includes(&self, path: &JsString) -> Result<bool, JsValue> {
        Ok(self
            .current_rules()?
            .rules
            .select(&valid(path)?, false)
            .included)
    }
    #[wasm_bindgen(js_name=reconcileOnce, unchecked_return_type="Promise<import('./host/local').ScanResult>")]
    pub fn reconcile(&self) -> Promise {
        // Reserve the local queue synchronously, even when the caller does not await.
        let scan = self.assert_open().and_then(|_| self.run()?.reconcile());
        future_to_promise(async move { encode(&scan?.await?) })
    }

    #[wasm_bindgen(js_name=reapplyAllowedRemoteVaultConfig)]
    pub async fn reapply(&self) -> Result<usize, JsValue> {
        self.assert_open()?;
        self.engine
            .core
            .reapply(&self.run()?, || {
                drop(self.run()?.request_pull());
                Ok(())
            })
            .await
    }
}

impl SyncRuntime {
    pub(crate) fn store(&self) -> Option<Store> {
        self.engine.store()
    }
}

impl Run {
    pub(crate) fn check_store(&self, epoch: u64) -> Result<(), JsValue> {
        self.check_store_for(epoch, "local work")
    }

    pub(crate) fn check_store_for(&self, epoch: u64, operation: &str) -> Result<(), JsValue> {
        self.engine.core.check_store(self, epoch, operation)
    }

    pub fn state(&self) -> Result<Coordinator, JsValue> {
        self.engine
            .coordinator()
            .ok_or_else(|| js_sys::Error::new("Sync store is not initialized.").into())
    }

    // Reserve before returning to JS so later events and shutdown cannot overtake this work.
    pub(crate) fn local<T>(
        self,
        rename: bool,
        work: impl AsyncFnOnce(&Self) -> Result<T, JsValue>,
    ) -> impl Future<Output = Result<T, JsValue>> {
        let epoch = self.engine.core.store_epoch();
        let ticket = self.engine.core.local.reserve();
        async move {
            ticket
                .run(
                    rename,
                    async || {
                        self.check_store(epoch)?;
                        self.recover().await
                    },
                    async || {
                        self.activity(ActivityKind::Local, async |_| {
                            self.check_store(epoch)?;
                            work(&self).await
                        })
                        .await
                    },
                )
                .await
        }
    }

    pub(crate) async fn history_mutation<T>(
        self,
        work: impl AsyncFnOnce() -> Result<T, JsValue>,
    ) -> Result<T, JsValue> {
        crate::lifecycle::check_open(&self.engine.core)?;
        self.engine.core.ensure_scanned(&self).await?;
        // Shutdown may have started while the scan held the local queue.
        crate::lifecycle::check_open(&self.engine.core)?;
        self.local(false, async |_| work().await).await
    }

    // Keep the scan state machine out of every enclosing Wasm session future.
    pub fn reconcile(self) -> Result<ScanTask, JsValue> {
        self.io.scanning(true)?;
        let host = self.io.clone();
        let work = self.local(false, async |runtime| {
            let state = runtime.state()?;
            Scan::from(runtime.vault.clone()).run(runtime, &state).await
        });
        Ok(Box::pin(async move {
            let result = work.await;
            host.scanning(false)?;
            result
        }))
    }
}

type ScanTask = std::pin::Pin<Box<dyn Future<Output = Result<ScanResult, JsValue>>>>;

impl Runtime for Run {
    type Error = JsValue;
    fn current_rules(&self) -> Result<Rc<operations::FileSelection>, JsValue> {
        let key = self.io.rules()?.as_string().unwrap_or_default();
        Ok(self
            .engine
            .rules(key)
            .map_err(|_| js_sys::Error::new("Invalid path rules"))?)
    }
    fn changed(&self) -> JsValue {
        self.io.changed()
    }
    fn store_changed(&self, operation: &str) -> JsValue {
        js_sys::Error::new(&format!("Sync store changed during {operation}.")).into()
    }
    async fn scan(&self) -> Result<(), JsValue> {
        self.clone().reconcile()?.await.map(drop)
    }
    async fn recover(&self) -> Result<(), JsValue> {
        let Some(store) = self.engine.store() else {
            return Ok(());
        };
        let operation = crate::rules::Policy::new(self, store.deferred_files().is_some());
        self.replay_writes(
            &operation,
            self.vault.clone().into(),
            &store,
            &self.state()?,
        )
        .await
    }
    async fn restore(&self, ids: Option<Vec<String>>) -> Result<usize, JsValue> {
        self.clone()
            .local(false, async |runtime| {
                crate::config::restore(runtime, runtime.vault.clone().into(), ids).await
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
    type Error = JsValue;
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
