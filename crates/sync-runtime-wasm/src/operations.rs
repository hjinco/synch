use crate::{
    coordinator::StateCoordinator,
    local::{decode, encode},
    pull,
};
use js_sys::{Function, Promise};
use std::{cell::RefCell, rc::Rc};
use sync_runtime::{operations, pull::has_newly_included_files, rules::PathRules};
use wasm_bindgen::prelude::*;
use wasm_bindgen_futures::{JsFuture, future_to_promise};

#[wasm_bindgen]
#[derive(Default)]
pub struct Operations {
    pub(crate) core: Rc<operations::Operations>,
    pub(crate) links:
        Rc<sync_runtime::scheduler::connection::Connections<crate::connection::Socket>>,
    pub(crate) state: Rc<RefCell<Option<sync_runtime::coordinator::Coordinator>>>,
    pub(crate) disposal: RefCell<Option<Promise>>,
    rules: RefCell<Option<(String, Rc<operations::FileSelection>)>>,
}

async fn call(f: &Function) -> Result<JsValue, JsValue> {
    JsFuture::from(Promise::resolve(&f.call0(&JsValue::UNDEFINED)?)).await
}

#[wasm_bindgen]
extern "C" {
    #[wasm_bindgen(typescript_type = "import('./operation-ports').RuntimeIO")]
    pub type Host;
    #[wasm_bindgen(method, catch)]
    fn rules(this: &Host) -> Result<JsValue, JsValue>;
    #[wasm_bindgen(method, catch)]
    async fn scan(this: &Host) -> Result<JsValue, JsValue>;
    #[wasm_bindgen(method, catch)]
    async fn recover(this: &Host) -> Result<JsValue, JsValue>;
    #[wasm_bindgen(method)]
    fn changed(this: &Host) -> JsValue;
    #[wasm_bindgen(method, catch)]
    async fn restore(this: &Host, ids: Option<Vec<String>>) -> Result<JsValue, JsValue>;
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

    pub fn includes(&self, path: &str, rules: String) -> Result<bool, JsValue> {
        Ok(self.cached(rules)?.rules.select(path, false).included)
    }
    #[wasm_bindgen(js_name=excludedByDevice)]
    pub fn excluded_by_device(&self, path: &str, rules: String) -> Result<bool, JsValue> {
        Ok(self
            .cached(rules)?
            .rules
            .select(path, false)
            .excluded_by_device)
    }
    #[wasm_bindgen(js_name=excludesUpload)]
    pub fn excludes_upload(
        &self,
        path: &str,
        rules: String,
        deferred: bool,
    ) -> Result<bool, JsValue> {
        Ok(self.cached(rules)?.excludes_upload(path, deferred))
    }
    #[wasm_bindgen(js_name=acceptRemote)]
    pub fn accept_remote(&self, path: &str, rules: String, deleted: bool) -> Result<bool, JsValue> {
        Ok(self
            .cached(rules)?
            .rules
            .select(path, deleted)
            .accept_remote)
    }
    #[wasm_bindgen(js_name=preferRemote)]
    pub fn prefer_remote(&self, path: &str, rules: String) -> Result<bool, JsValue> {
        Ok(self.cached(rules)?.rules.select(path, false).prefer_remote)
    }
    #[wasm_bindgen(js_name=checkAlias)]
    pub fn check_alias(
        &self,
        folded: &str,
        rules: String,
        #[wasm_bindgen(unchecked_param_type = "(path: string) => string")] fold: &Function,
    ) -> Result<bool, JsValue> {
        self.cached(rules)?.check_alias(folded, |dir| {
            fold.call1(&JsValue::UNDEFINED, &dir.into())?
                .as_string()
                .ok_or_else(|| js_sys::Error::new("Invalid folded path").into())
        })
    }
    #[wasm_bindgen(js_name=ensureScanned)]
    pub async fn ensure_scanned(&self, host: &Host) -> Result<(), JsValue> {
        self.core.ensure_scanned(host).await
    }

    #[wasm_bindgen(unchecked_return_type = "import('./local-ports').ScanResult")]
    pub async fn reconcile(
        &self,
        state: &StateCoordinator,
        #[wasm_bindgen(unchecked_param_type = "() => Promise<import('./local-ports').ScanIO>")]
        open: Function,
        #[wasm_bindgen(unchecked_param_type = "import('./local-ports').ScanOptions")]
        options: JsValue,
        version: u32,
        #[wasm_bindgen(unchecked_param_type = "(error: unknown) => boolean")] changed: Function,
    ) -> Result<JsValue, JsValue> {
        encode(
            &self
                .core
                .reconcile::<crate::local::Io>(
                    &state.0,
                    decode(options)?,
                    version,
                    async || Ok(call(&open).await?.unchecked_into()),
                    |error| {
                        changed
                            .call1(&JsValue::UNDEFINED, error)
                            .is_ok_and(|v| v.is_truthy())
                    },
                )
                .await?,
        )
    }

    #[wasm_bindgen(js_name=pullOnce,unchecked_return_type="import('./pull-ports').PullOnceResult")]
    pub async fn pull_once(
        &self,
        host: &Host,
        state: &StateCoordinator,
        #[wasm_bindgen(unchecked_param_type = "import('./operation-ports').OpenPull")]
        open: Function,
        #[wasm_bindgen(unchecked_param_type = "'scheduled' | 'readOnly' | 'history'")]
        mode: JsValue,
    ) -> Result<JsValue, JsValue> {
        encode(
            &self
                .core
                .pull(host, state.0.clone(), decode(mode)?, || open_pull(&open))
                .await?,
        )
    }
    #[wasm_bindgen(js_name=recoverEntryStates)]
    pub async fn recover_entries(
        &self,
        host: &Host,
        state: &StateCoordinator,
        #[wasm_bindgen(unchecked_param_type = "import('./operation-ports').OpenPull")]
        open: Function,
        ids: Vec<String>,
    ) -> Result<(), JsValue> {
        self.core
            .recover_entries(host, state.0.clone(), ids, || open_pull(&open))
            .await
    }

    #[wasm_bindgen(js_name=hasNewlyIncludedFiles)]
    pub async fn included(
        &self,
        #[wasm_bindgen(unchecked_param_type = "import('./pull-ports').SelectionIO")] io: pull::Io,
    ) -> Result<bool, JsValue> {
        has_newly_included_files(&io).await
    }

    #[wasm_bindgen(js_name=hasPendingConfig)]
    pub fn pending(&self, host: &Host) -> Result<bool, JsValue> {
        Ok(self.core.pending(&parse_rules(host.rules()?)?))
    }

    pub async fn reapply(&self, host: &Host) -> Result<usize, JsValue> {
        self.core.reapply(host).await
    }
}

impl operations::Runtime for Host {
    type Error = JsValue;
    fn rules(&self) -> Result<PathRules, JsValue> {
        parse_rules(self.rules()?)
    }
    fn changed(&self) -> JsValue {
        self.changed()
    }
    async fn scan(&self) -> Result<(), JsValue> {
        self.scan().await.map(drop)
    }
    async fn recover(&self) -> Result<(), JsValue> {
        self.recover().await.map(drop)
    }
    async fn restore(&self, ids: Option<Vec<String>>) -> Result<usize, JsValue> {
        decode(self.restore(ids).await?)
    }
    fn request_pull(&self) -> Result<(), JsValue> {
        self.request_pull()
    }
}

#[wasm_bindgen(js_name=runLocal,skip_typescript)]
pub fn run_local(ops: &Operations, recover: Function, work: Function, rename: bool) -> Promise {
    let ticket = ops.core.local.reserve();
    future_to_promise(async move {
        ticket
            .run(
                rename,
                async || call(&recover).await.map(drop),
                async || call(&work).await,
            )
            .await
    })
}

#[wasm_bindgen(typescript_custom_section)]
const TYPES: &str = r#"
export function runLocal<T>(ops: Operations, recover: () => Promise<void>, work: () => Promise<T>, rename: boolean): Promise<T>;
"#;

pub fn parse_rules(value: JsValue) -> Result<PathRules, JsValue> {
    serde_json::from_str(&value.as_string().unwrap_or_default())
        .map_err(|_| js_sys::Error::new("Invalid path rules").into())
}

pub(crate) fn open_pull(
    open: &Function,
) -> Result<(pull::Io, sync_runtime::pull::Options), JsValue> {
    let pair = js_sys::Array::from(&open.call0(&JsValue::UNDEFINED)?);
    Ok((pair.get(0).unchecked_into(), decode(pair.get(1))?))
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
