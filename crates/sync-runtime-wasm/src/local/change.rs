use super::{Io, encode};
use crate::{coordinator::StateCoordinator, operations::SyncRuntime};
use js_sys::{Error, Function, Promise};
use sync_runtime::{
    coordinator::Coordinator,
    local::events::{self, Change, Outcome},
};
use wasm_bindgen::prelude::*;
use wasm_bindgen_futures::future_to_promise;

#[wasm_bindgen]
extern "C" {
    #[wasm_bindgen(typescript_type = "import('./host/local').EventSource")]
    pub type Source;
    #[wasm_bindgen(method, catch)]
    fn path(this: &Source, value: JsValue) -> Result<String, JsValue>;
    #[wasm_bindgen(method, catch)]
    fn open(this: &Source, file: JsValue) -> Result<Io, JsValue>;
    #[wasm_bindgen(method, catch)]
    fn queued(this: &Source, event: JsValue) -> Result<(), JsValue>;
    #[wasm_bindgen(method, getter, js_name=localOnly)]
    fn local_only(this: &Source) -> bool;

    #[wasm_bindgen(typescript_type = "import('./host/local').LocalChangeEvent")]
    pub type Event;
    #[wasm_bindgen(method, getter)]
    fn operation(this: &Event) -> String;
    #[wasm_bindgen(method, getter, js_name=path)]
    fn event_path(this: &Event) -> JsValue;
    #[wasm_bindgen(method, getter, js_name=oldPath)]
    fn old_path(this: &Event) -> JsValue;
    #[wasm_bindgen(method, getter, js_name=fromIncluded)]
    fn from_included(this: &Event) -> bool;
    #[wasm_bindgen(method, getter)]
    fn file(this: &Event) -> JsValue;
    #[wasm_bindgen(method, catch)]
    async fn inspect(this: &Event) -> Result<JsValue, JsValue>;

    #[wasm_bindgen(method, getter)]
    fn owners(this: &Io) -> crate::coordinator::Io;
}

pub(crate) fn record_pull(
    state: Coordinator,
    io: Io,
    path: String,
    hash: impl Future<Output = Result<Option<String>, JsValue>>,
) -> impl Future<Output = Result<Outcome, JsValue>> {
    let keys = super::OperationKeys(io);
    let work = events::observe_pull(state, keys.0.owners(), keys.0.clone(), path, hash);
    async move {
        let _keys = keys;
        work?.await
    }
}

#[wasm_bindgen]
impl SyncRuntime {
    #[wasm_bindgen(js_name=handleLocalChange,unchecked_return_type="Promise<import('./host/local').LocalChangeResult>")]
    pub fn handle_local_change(
        &self,
        source: Source,
        event: Event,
        #[wasm_bindgen(unchecked_param_type = "(() => boolean) | undefined")] current: Option<
            Function,
        >,
    ) -> Result<Promise, JsValue> {
        self.assert_open()?;
        let operation = event.operation();
        let rename = operation == "rename";
        let epoch = self.engine.core.store_epoch();
        let work = self.run()?.local(rename, async move |runtime| {
            if let Some(current) = current
                && !current.call0(&JsValue::UNDEFINED)?.is_truthy()
            {
                return Ok("ignored".into());
            }
            let path = event.event_path();
            let (change, file) = match operation.as_str() {
                "create" => (Change::Create, event.file()),
                "modify" => (Change::Modify, event.file()),
                "delete" => (Change::Delete, JsValue::NULL),
                "rename" => {
                    let file = event.file();
                    (
                        Change::Rename {
                            old_path: source.path(event.old_path())?,
                            from_included: event.from_included(),
                            has_file: file.is_object(),
                        },
                        file,
                    )
                }
                "watch" => {
                    let file = event.inspect().await?;
                    if file.is_null() {
                        return Ok("ignored".into());
                    }
                    if file.as_string().as_deref() == Some("missing") {
                        (Change::Delete, JsValue::NULL)
                    } else {
                        (Change::Modify, file)
                    }
                }
                _ => return Err(Error::new("Invalid local change event").into()),
            };
            let path = source.path(path)?;
            runtime.check_store(epoch)?;
            let state = runtime.state()?;
            let io = source.open(file)?;
            let keys = super::OperationKeys(io);
            let result = events::observe(
                state,
                keys.0.owners(),
                keys.0.clone(),
                path,
                change,
                source.local_only(),
            )?
            .await?;
            match result {
                Outcome::Skipped(reason) => Ok(reason.into()),
                queued @ Outcome::Queued { .. } => {
                    runtime.check_store(epoch)?;
                    source.queued(encode(&queued)?)?;
                    Ok("queued".into())
                }
            }
        });
        Ok(future_to_promise(work))
    }
}

/// Pull observes paths outside the local event queue and claims them
/// synchronously. Tests use this to reproduce that timing against push and
/// scans. Vault events must go through `SyncRuntime.handleLocalChange`.
#[wasm_bindgen(js_name=observePull,unchecked_return_type="Promise<import('./host/local').Observed>")]
pub fn observe_pull(
    state: &StateCoordinator,
    #[wasm_bindgen(unchecked_param_type = "import('./host/local').EventIO")] io: Io,
    path: String,
    #[wasm_bindgen(unchecked_param_type = "() => Promise<string | null>")] read: Function,
) -> Promise {
    let work = record_pull(state.0.clone(), io, path, async move {
        let value = read.call0(&JsValue::UNDEFINED)?;
        super::decode(wasm_bindgen_futures::JsFuture::from(Promise::resolve(&value)).await?)
    });
    future_to_promise(async move { encode(&work.await?) })
}
