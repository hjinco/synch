use super::{Io, decode, encode};
use crate::{
    coordinator::StateCoordinator,
    operations::{Host, Operations},
};
use js_sys::{Error, Function, Promise};
use sync_runtime::{
    coordinator::Coordinator,
    local::events::{self, Change, Outcome},
};
use wasm_bindgen::prelude::*;
use wasm_bindgen_futures::future_to_promise;

#[wasm_bindgen]
extern "C" {
    #[wasm_bindgen(typescript_type = "import('./local-ports').EventSource")]
    pub type Source;
    #[wasm_bindgen(method, catch)]
    fn path(this: &Source, value: JsValue) -> Result<String, JsValue>;
    #[wasm_bindgen(method, catch)]
    fn open(this: &Source, file: JsValue) -> Result<Io, JsValue>;
    #[wasm_bindgen(method, catch)]
    fn queued(this: &Source, event: JsValue) -> Result<(), JsValue>;
    #[wasm_bindgen(method, getter, js_name=localOnly)]
    fn local_only(this: &Source) -> bool;

    #[wasm_bindgen(typescript_type = "import('./local-ports').LocalChangeEvent")]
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
    #[wasm_bindgen(method, catch)]
    fn dispose(this: &Io) -> Result<(), JsValue>;
}

pub(crate) fn observe(
    state: Coordinator,
    io: Io,
    path: String,
    change: Change,
    local_only: bool,
) -> impl Future<Output = Result<Outcome, JsValue>> {
    // Start path admission synchronously, including when a test or pull
    // observes a path outside the local event queue.
    let work = events::observe(state, io.owners(), io.clone(), path, change, local_only);
    async move {
        let result = match work {
            Ok(work) => work.await,
            Err(error) => Err(error),
        };
        io.dispose()?;
        result
    }
}

#[wasm_bindgen]
impl Operations {
    #[wasm_bindgen(js_name=handleLocalChange,unchecked_return_type="Promise<import('./local-ports').LocalChangeResult>")]
    pub fn handle_local_change(
        &self,
        host: &Host,
        source: Source,
        event: Event,
        #[wasm_bindgen(unchecked_param_type = "(() => boolean) | undefined")] current: Option<
            Function,
        >,
    ) -> Result<Promise, JsValue> {
        self.assert_open()?;
        let operation = event.operation();
        let rename = operation == "rename";
        let work = self.bind(host).local(rename, async move |runtime| {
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
            let state = runtime.state()?;
            let io = source.open(file)?;
            let result = observe(state, io, path, change, source.local_only()).await?;
            match result {
                Outcome::Skipped(reason) => Ok(reason.into()),
                queued @ Outcome::Queued { .. } => {
                    source.queued(encode(&queued)?)?;
                    Ok("queued".into())
                }
            }
        });
        Ok(future_to_promise(work))
    }
}

#[wasm_bindgen(js_name=observeChange,unchecked_return_type="Promise<import('./local-ports').Observed>")]
pub fn observe_change(
    state: &StateCoordinator,
    #[wasm_bindgen(unchecked_param_type = "import('./local-ports').EventIO")] io: Io,
    path: String,
    #[wasm_bindgen(unchecked_param_type = "import('./local-ports').Change")] change: JsValue,
    local_only: bool,
) -> Result<Promise, JsValue> {
    let work = observe(state.0.clone(), io, path, decode(change)?, local_only);
    Ok(future_to_promise(async move { encode(&work.await?) }))
}
