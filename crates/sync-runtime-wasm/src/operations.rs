mod scan;
use crate::rules::path as valid;
use crate::{
    coordinator::StateCoordinator,
    local::{decode, encode},
    pull,
};
use js_sys::{Function, JsString, Promise};
use scan::{Scan, ScanResult};
use std::{cell::RefCell, rc::Rc};
use sync_runtime::{
    coordinator::Coordinator, operations, operations::Runtime, pull::has_newly_included_files,
    rules::PathRules,
};
use wasm_bindgen::prelude::*;
use wasm_bindgen_futures::future_to_promise;

pub(crate) type Engine =
    sync_runtime::SyncRuntime<crate::connection::Socket, Option<Store>, (JsValue, f64)>;

pub(crate) enum Platform {
    Session(crate::app::App, crate::connection::Io),
    Local(Host),
}

#[wasm_bindgen]
pub struct SyncRuntime {
    pub(crate) engine: Rc<Engine>,
    pub(crate) platform: Rc<RefCell<Option<Platform>>>,
    pub(crate) disposal: RefCell<Option<Promise>>,
}

#[wasm_bindgen]
extern "C" {
    #[wasm_bindgen(typescript_type = "import('./store/ports').SyncStore")]
    #[derive(Clone)]
    pub type Store;
    #[wasm_bindgen(method, catch)]
    fn coordinator(
        this: &crate::connection::Io,
        store: &Store,
    ) -> Result<StateCoordinator, JsValue>;
    #[wasm_bindgen(method, catch)]
    async fn close(this: &Store) -> Result<(), JsValue>;

    #[wasm_bindgen(typescript_type = "import('./host/remote').RuntimeIO")]
    #[derive(Clone)]
    pub type Host;
    #[wasm_bindgen(method, catch)]
    fn rules(this: &Host) -> Result<JsValue, JsValue>;
    #[wasm_bindgen(method, catch)]
    fn journal(this: &Host) -> Result<Option<crate::recovery::Journal>, JsValue>;
    #[wasm_bindgen(method, catch, js_name=prepareScan)]
    fn prepare_scan(this: &Host) -> Result<Scan, JsValue>;
    #[wasm_bindgen(method, catch)]
    fn scanning(this: &Host, active: bool) -> Result<(), JsValue>;
    #[wasm_bindgen(method, catch)]
    fn begin(this: &Host, kind: &str) -> Result<Activity, JsValue>;
    pub type Activity;
    #[wasm_bindgen(method, getter)]
    fn report(this: &Activity) -> Function;
    #[wasm_bindgen(method, catch)]
    async fn finish(this: &Activity) -> Result<(), JsValue>;
    #[wasm_bindgen(method)]
    fn changed(this: &Host) -> JsValue;
    #[wasm_bindgen(method, catch)]
    fn config(this: &Host) -> Result<crate::config::Io, JsValue>;
}

#[wasm_bindgen]
impl SyncRuntime {
    #[wasm_bindgen(constructor)]
    pub fn new(app: crate::app::App, io: crate::connection::Io) -> Self {
        Self::with_platform(Platform::Session(app, io))
    }

    /// For callers that only run individual local operations.
    pub fn isolated(host: Host) -> Self {
        Self::with_platform(Platform::Local(host))
    }

    #[wasm_bindgen(js_name=setStore)]
    pub fn set_store(&self, store: Store) -> Result<(), JsValue> {
        self.assert_open()?;
        let state = self.run()?.io.coordinator(&store)?;
        self.engine.set_store(Some(store), state.0);
        Ok(())
    }

    /// Individual operations can share locks without owning a closable store.
    #[wasm_bindgen(js_name=setLocalState)]
    pub fn set_local_state(&self, state: &StateCoordinator) -> Result<(), JsValue> {
        if !matches!(*self.platform.borrow(), Some(Platform::Local(_))) {
            return Err(js_sys::Error::new("A session requires a sync store.").into());
        }
        self.engine.set_store(None, state.0.clone());
        Ok(())
    }

    #[wasm_bindgen(getter)]
    pub fn store(&self) -> Option<Store> {
        self.engine.store().flatten()
    }

    #[wasm_bindgen(js_name=hasStore)]
    pub fn has_store(&self) -> bool {
        self.store().is_some()
    }

    #[wasm_bindgen(js_name=detachStore, unchecked_return_type="import('./store/ports').SyncStore | null")]
    pub fn detach_store(&self) -> JsValue {
        self.engine
            .detach_store()
            .flatten()
            .map(JsValue::from)
            .unwrap_or(JsValue::NULL)
    }

    #[wasm_bindgen(js_name=closeStore, unchecked_return_type="Promise<void>")]
    pub fn close_store(&self) -> Promise {
        let store = self.engine.detach_store().flatten();
        crate::connection::start(async move {
            if let Some(store) = store {
                store.close().await?;
            }
            Ok(JsValue::UNDEFINED)
        })
    }

    #[wasm_bindgen(getter)]
    pub fn version(&self) -> u32 {
        self.engine.core.version()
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
    #[wasm_bindgen(js_name=excludedByDevice)]
    pub fn excluded_by_device(&self, path: &JsString) -> Result<bool, JsValue> {
        let path = valid(path)?;
        Ok(self
            .current_rules()?
            .rules
            .select(&path, false)
            .excluded_by_device)
    }
    #[wasm_bindgen(js_name=excludesUpload)]
    pub fn excludes_upload(&self, path: &JsString, deferred: bool) -> Result<bool, JsValue> {
        Ok(self
            .current_rules()?
            .excludes_upload(&valid(path)?, deferred))
    }
    #[wasm_bindgen(js_name=acceptRemote)]
    pub fn accept_remote(&self, path: &JsString, deleted: bool) -> Result<bool, JsValue> {
        let path = valid(path)?;
        Ok(self
            .current_rules()?
            .rules
            .select(&path, deleted)
            .accept_remote)
    }
    #[wasm_bindgen(js_name=preferRemote)]
    pub fn prefer_remote(&self, path: &JsString) -> Result<bool, JsValue> {
        Ok(self
            .current_rules()?
            .rules
            .select(&valid(path)?, false)
            .prefer_remote)
    }
    /// Undefined asks the host to resolve the stored spelling.
    #[wasm_bindgen(js_name=aliasExclusion)]
    pub fn alias_exclusion(
        &self,
        path: &JsString,
        #[wasm_bindgen(unchecked_param_type = "(path: string) => string")] fold: &Function,
    ) -> Result<Option<bool>, JsValue> {
        let fold = |value: &str| -> Result<String, JsValue> {
            fold.call1(&JsValue::UNDEFINED, &value.into())?
                .as_string()
                .ok_or_else(|| js_sys::Error::new("Invalid folded path").into())
        };
        self.current_rules()?.alias_exclusion(&valid(path)?, fold)
    }
    #[wasm_bindgen(js_name=reconcileOnce, unchecked_return_type="Promise<import('./host/local').ScanResult>")]
    pub fn reconcile(&self) -> Promise {
        // Reserve the local queue synchronously, even when the caller does not await.
        let scan = self.assert_open().and_then(|_| self.bind()?.reconcile());
        future_to_promise(async move { encode(&scan?.await?) })
    }

    #[wasm_bindgen(js_name=pullOnce,unchecked_return_type="import('./host/downloads').PullOnceResult")]
    pub async fn pull_once(
        &self,
        #[wasm_bindgen(unchecked_param_type = "import('./host/downloads').OpenPull")]
        open: Function,
        #[wasm_bindgen(unchecked_param_type = "'scheduled' | 'readOnly' | 'history'")]
        mode: JsValue,
    ) -> Result<JsValue, JsValue> {
        let runtime = self.bind()?;
        encode(
            &self
                .engine
                .core
                .pull(&runtime, runtime.state()?, decode(mode)?, || {
                    open_pull(&open, &self.engine.selection)
                })
                .await?,
        )
    }
    #[wasm_bindgen(js_name=recoverEntryStates)]
    pub async fn recover_entries(
        &self,
        #[wasm_bindgen(unchecked_param_type = "import('./host/downloads').OpenPull")]
        open: Function,
        ids: Vec<String>,
    ) -> Result<(), JsValue> {
        let runtime = self.bind()?;
        self.engine
            .core
            .recover_entries(&runtime, runtime.state()?, ids, || {
                open_pull(&open, &self.engine.selection)
            })
            .await
    }

    #[wasm_bindgen(js_name=hasNewlyIncludedFiles)]
    pub async fn included(
        &self,
        #[wasm_bindgen(unchecked_param_type = "import('./host/downloads').SelectionIO")]
        io: pull::Host,
    ) -> Result<bool, JsValue> {
        has_newly_included_files(&pull::Io::new(io, &self.engine.selection)).await
    }

    #[wasm_bindgen(js_name=reapplyAllowedRemoteVaultConfig)]
    pub async fn reapply(&self) -> Result<usize, JsValue> {
        self.assert_open()?;
        self.engine
            .core
            .reapply(&self.bind()?, || self.request_pull().map(drop))
            .await
    }
}

#[derive(Clone)]
pub(crate) struct RuntimeContext {
    pub engine: Rc<Engine>,
    pub host: Host,
}

impl SyncRuntime {
    fn with_platform(platform: Platform) -> Self {
        Self {
            engine: Rc::default(),
            platform: Rc::new(RefCell::new(Some(platform))),
            disposal: RefCell::default(),
        }
    }

    pub(crate) fn bind(&self) -> Result<RuntimeContext, JsValue> {
        let host = match self.platform.borrow().as_ref() {
            Some(Platform::Session(_, io)) => io.clone().into(),
            Some(Platform::Local(host)) => host.clone(),
            None => return Err(js_sys::Error::new("Sync runtime is disposed.").into()),
        };
        Ok(RuntimeContext {
            engine: self.engine.clone(),
            host,
        })
    }
}

impl RuntimeContext {
    pub(crate) fn check_store(&self, epoch: u64) -> Result<(), JsValue> {
        if self.engine.core.store_epoch() != epoch {
            return Err(js_sys::Error::new("Sync store changed during local work.").into());
        }
        Ok(())
    }

    pub fn state(&self) -> Result<Coordinator, JsValue> {
        self.engine
            .coordinator()
            .ok_or_else(|| js_sys::Error::new("Sync store is not initialized.").into())
    }

    pub async fn activity<T>(
        &self,
        kind: &str,
        work: impl AsyncFnOnce(Function) -> Result<T, JsValue>,
    ) -> Result<T, JsValue> {
        let activity = self.host.begin(kind)?;
        let result = work(activity.report()).await;
        activity.finish().await?;
        result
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
                        self.activity("local", async |_| {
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

    pub fn reconcile(self) -> Result<impl Future<Output = Result<ScanResult, JsValue>>, JsValue> {
        self.host.scanning(true)?;
        let host = self.host.clone();
        let work = self.local(false, async |runtime| {
            let state = runtime.state()?;
            let scan = runtime.host.prepare_scan()?;
            let result = scan.run(runtime, &state).await;
            scan.dispose()?;
            result
        });
        Ok(async move {
            let result = work.await;
            host.scanning(false)?;
            result
        })
    }
}

impl Runtime for RuntimeContext {
    type Error = JsValue;
    fn rules(&self) -> Result<PathRules, JsValue> {
        parse_rules(self.host.rules()?)
    }
    fn changed(&self) -> JsValue {
        self.host.changed()
    }
    async fn scan(&self) -> Result<(), JsValue> {
        self.clone().reconcile()?.await.map(drop)
    }
    async fn recover(&self) -> Result<(), JsValue> {
        if let Some(journal) = self.host.journal()? {
            journal.run(&self.state()?).await?;
        }
        Ok(())
    }
    async fn restore(&self, ids: Option<Vec<String>>) -> Result<usize, JsValue> {
        self.clone()
            .local(false, async |runtime| {
                let io = runtime.host.config()?;
                crate::config::restore(&runtime.state()?, io, ids).await
            })
            .await
    }
}

pub fn parse_rules(value: JsValue) -> Result<PathRules, JsValue> {
    serde_json::from_str(&value.as_string().unwrap_or_default())
        .map_err(|_| js_sys::Error::new("Invalid path rules").into())
}

pub(crate) fn open_pull(
    open: &Function,
    cache: &pull::Cache,
) -> Result<(pull::Io, sync_runtime::pull::Options), JsValue> {
    let pair = js_sys::Array::from(&open.call0(&JsValue::UNDEFINED)?);
    Ok((
        pull::Io::new(pair.get(0).unchecked_into(), cache),
        decode(pair.get(1))?,
    ))
}

impl SyncRuntime {
    fn current_rules(&self) -> Result<Rc<operations::FileSelection>, JsValue> {
        self.bind()?.current_rules()
    }
}

impl RuntimeContext {
    pub(crate) fn current_rules(&self) -> Result<Rc<operations::FileSelection>, JsValue> {
        let key = self.host.rules()?.as_string().unwrap_or_default();
        Ok(self
            .engine
            .rules(key)
            .map_err(|_| js_sys::Error::new("Invalid path rules"))?)
    }
}
