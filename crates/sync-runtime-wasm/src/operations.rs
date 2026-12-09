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

#[wasm_bindgen]
#[derive(Default)]
pub struct Operations {
    pub(crate) core: Rc<operations::Operations>,
    pub(crate) selection: pull::Cache,
    pub(crate) links:
        Rc<sync_runtime::scheduler::connection::Connections<crate::connection::Socket>>,
    pub(crate) state: Rc<RefCell<Option<Coordinator>>>,
    pub(crate) disposal: RefCell<Option<Promise>>,
    rules: RefCell<Option<(String, Rc<operations::FileSelection>)>>,
}

#[wasm_bindgen]
extern "C" {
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
    #[wasm_bindgen(method,catch,js_name=requestPull)]
    fn request_pull(this: &Host) -> Result<(), JsValue>;
}

#[wasm_bindgen]
impl Operations {
    #[wasm_bindgen(constructor)]
    pub fn new() -> Self {
        Self::default()
    }

    #[wasm_bindgen(js_name=attachState)]
    pub fn attach_state(&self, state: &StateCoordinator) {
        self.state.replace(Some(state.0.clone()));
    }
    #[wasm_bindgen(js_name=detachState)]
    pub fn detach_state(&self) {
        self.state.take();
    }

    #[wasm_bindgen(getter)]
    pub fn version(&self) -> u32 {
        self.core.version()
    }
    pub fn invalidate(&self) {
        self.core.invalidate()
    }
    #[wasm_bindgen(getter)]
    pub fn busy(&self) -> bool {
        self.core.local.busy()
    }

    #[wasm_bindgen(unchecked_return_type = "Promise<void>")]
    pub fn wait(&self) -> Promise {
        if !self.core.local.busy() {
            return Promise::resolve(&JsValue::UNDEFINED);
        }
        let ticket = self.core.local.reserve();
        future_to_promise(async move {
            ticket.wait().await;
            Ok(JsValue::UNDEFINED)
        })
    }

    pub fn includes(&self, path: &JsString, rules: String) -> Result<bool, JsValue> {
        Ok(self
            .cached(rules)?
            .rules
            .select(&valid(path)?, false)
            .included)
    }
    #[wasm_bindgen(js_name=excludedByDevice)]
    pub fn excluded_by_device(&self, path: &JsString, rules: String) -> Result<bool, JsValue> {
        let path = valid(path)?;
        Ok(self
            .cached(rules)?
            .rules
            .select(&path, false)
            .excluded_by_device)
    }
    #[wasm_bindgen(js_name=excludesUpload)]
    pub fn excludes_upload(
        &self,
        path: &JsString,
        rules: String,
        deferred: bool,
    ) -> Result<bool, JsValue> {
        Ok(self.cached(rules)?.excludes_upload(&valid(path)?, deferred))
    }
    #[wasm_bindgen(js_name=acceptRemote)]
    pub fn accept_remote(
        &self,
        path: &JsString,
        rules: String,
        deleted: bool,
    ) -> Result<bool, JsValue> {
        let path = valid(path)?;
        Ok(self
            .cached(rules)?
            .rules
            .select(&path, deleted)
            .accept_remote)
    }
    #[wasm_bindgen(js_name=preferRemote)]
    pub fn prefer_remote(&self, path: &JsString, rules: String) -> Result<bool, JsValue> {
        Ok(self
            .cached(rules)?
            .rules
            .select(&valid(path)?, false)
            .prefer_remote)
    }
    /// Undefined asks the host to resolve the stored spelling.
    #[wasm_bindgen(js_name=aliasExclusion)]
    pub fn alias_exclusion(
        &self,
        path: &JsString,
        rules: String,
        #[wasm_bindgen(unchecked_param_type = "(path: string) => string")] fold: &Function,
    ) -> Result<Option<bool>, JsValue> {
        let fold = |value: &str| -> Result<String, JsValue> {
            fold.call1(&JsValue::UNDEFINED, &value.into())?
                .as_string()
                .ok_or_else(|| js_sys::Error::new("Invalid folded path").into())
        };
        self.cached(rules)?.alias_exclusion(&valid(path)?, fold)
    }
    #[wasm_bindgen(unchecked_return_type = "Promise<import('./host/local').ScanResult>")]
    pub fn reconcile(&self, host: &Host) -> Result<Promise, JsValue> {
        let scan = self.bind(host).reconcile()?;
        Ok(future_to_promise(async move { encode(&scan.await?) }))
    }

    #[wasm_bindgen(js_name=pullOnce,unchecked_return_type="import('./host/downloads').PullOnceResult")]
    pub async fn pull_once(
        &self,
        host: &Host,
        state: &StateCoordinator,
        #[wasm_bindgen(unchecked_param_type = "import('./host/downloads').OpenPull")]
        open: Function,
        #[wasm_bindgen(unchecked_param_type = "'scheduled' | 'readOnly' | 'history'")]
        mode: JsValue,
    ) -> Result<JsValue, JsValue> {
        encode(
            &self
                .core
                .pull(&self.bind(host), state.0.clone(), decode(mode)?, || {
                    open_pull(&open, &self.selection)
                })
                .await?,
        )
    }
    #[wasm_bindgen(js_name=recoverEntryStates)]
    pub async fn recover_entries(
        &self,
        host: &Host,
        state: &StateCoordinator,
        #[wasm_bindgen(unchecked_param_type = "import('./host/downloads').OpenPull")]
        open: Function,
        ids: Vec<String>,
    ) -> Result<(), JsValue> {
        self.core
            .recover_entries(&self.bind(host), state.0.clone(), ids, || {
                open_pull(&open, &self.selection)
            })
            .await
    }

    #[wasm_bindgen(js_name=hasNewlyIncludedFiles)]
    pub async fn included(
        &self,
        #[wasm_bindgen(unchecked_param_type = "import('./host/downloads').SelectionIO")]
        io: pull::Host,
    ) -> Result<bool, JsValue> {
        has_newly_included_files(&pull::Io::new(io, &self.selection)).await
    }

    #[wasm_bindgen(js_name=hasPendingConfig)]
    pub fn pending(&self, host: &Host) -> Result<bool, JsValue> {
        Ok(self.core.pending(&parse_rules(host.rules()?)?))
    }

    pub async fn reapply(&self, host: &Host) -> Result<usize, JsValue> {
        self.core.reapply(&self.bind(host)).await
    }
}

#[derive(Clone)]
pub(crate) struct RuntimeContext {
    pub core: Rc<operations::Operations>,
    pub state: Rc<RefCell<Option<Coordinator>>>,
    pub host: Host,
}

impl Operations {
    pub(crate) fn bind(&self, host: &Host) -> RuntimeContext {
        RuntimeContext {
            core: self.core.clone(),
            state: self.state.clone(),
            host: host.clone(),
        }
    }
}

impl RuntimeContext {
    pub fn state(&self) -> Result<Coordinator, JsValue> {
        self.state
            .borrow()
            .clone()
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
        let ticket = self.core.local.reserve();
        async move {
            ticket
                .run(
                    rename,
                    async || self.recover().await,
                    async || self.activity("local", async |_| work(&self).await).await,
                )
                .await
        }
    }

    pub(crate) async fn history_mutation<T>(
        self,
        work: impl AsyncFnOnce() -> Result<T, JsValue>,
    ) -> Result<T, JsValue> {
        crate::lifecycle::check_open(&self.core)?;
        self.core.ensure_scanned(&self).await?;
        // Shutdown may have started while the scan held the local queue.
        crate::lifecycle::check_open(&self.core)?;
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
    fn request_pull(&self) -> Result<(), JsValue> {
        self.host.request_pull()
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

impl Operations {
    // Hosts can edit settings in place. Key the snapshot by value so folded
    // aliases and selection always reflect the same rules.
    fn cached(&self, key: String) -> Result<Rc<operations::FileSelection>, JsValue> {
        if let Some((previous, rules)) = self.rules.borrow().as_ref()
            && previous == &key
        {
            return Ok(rules.clone());
        }
        let parsed =
            serde_json::from_str(&key).map_err(|_| js_sys::Error::new("Invalid path rules"))?;
        let rules = Rc::new(operations::FileSelection::new(parsed));
        self.rules.replace(Some((key, rules.clone())));
        Ok(rules)
    }
}
