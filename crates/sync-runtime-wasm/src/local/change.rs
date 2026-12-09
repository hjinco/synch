use super::{EventFile, Io};
use crate::operations::SyncRuntime;
use crate::rules::path as valid_path;
use js_sys::{Error, Function, Promise};
use sync_runtime::local::events::{self, Change, Outcome};
use wasm_bindgen::prelude::*;
use wasm_bindgen_futures::future_to_promise;

#[wasm_bindgen]
extern "C" {
    #[wasm_bindgen(method, catch, js_name=openEvent)]
    fn open_event(this: &crate::platform::Vault, file: JsValue) -> Result<EventFile, JsValue>;
    #[wasm_bindgen(method, getter, js_name=checkHidden)]
    fn local_only(this: &crate::platform::Vault) -> bool;

    #[wasm_bindgen(typescript_type = "import('./host/local').LocalChangeEvent")]
    pub type Event;
    #[wasm_bindgen(method, getter)]
    fn operation(this: &Event) -> String;
    #[wasm_bindgen(method, getter, js_name=path)]
    fn event_path(this: &Event) -> js_sys::JsString;
    #[wasm_bindgen(method, getter, js_name=oldPath)]
    fn old_path(this: &Event) -> js_sys::JsString;
    #[wasm_bindgen(method, getter, js_name=fromIncluded)]
    fn from_included(this: &Event) -> bool;
    #[wasm_bindgen(method, getter)]
    fn file(this: &Event) -> JsValue;
    #[wasm_bindgen(method, catch)]
    async fn inspect(this: &Event) -> Result<JsValue, JsValue>;

}

#[derive(serde::Serialize)]
struct QueuedEvent<'a> {
    #[serde(rename = "type")]
    kind: &'static str,
    source: &'static str,
    #[serde(flatten)]
    change: &'a Outcome,
}

#[wasm_bindgen]
impl SyncRuntime {
    #[wasm_bindgen(js_name=handleLocalChange,unchecked_return_type="Promise<import('./host/local').LocalChangeResult>")]
    pub fn handle_local_change(
        &self,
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
                            old_path: valid_path(&event.old_path())?,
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
            let path = valid_path(&path)?;
            runtime.check_store(epoch)?;
            let state = runtime.state()?;
            let store = runtime.store()?;
            let source = &runtime.vault;
            let result = events::observe(
                state,
                runtime.io.owners(&store),
                Io::new(source.clone().into(), store.into(), &runtime.budget)
                    .with_source(source.open_event(file)?),
                path,
                change,
                source.local_only(),
            )?
            .await?;
            match result {
                Outcome::Skipped(reason) => Ok(reason.into()),
                queued @ Outcome::Queued { .. } => {
                    runtime.check_store(epoch)?;
                    runtime.app.record(&QueuedEvent {
                        kind: "local_file_queued",
                        source: "event",
                        change: &queued,
                    })?;
                    runtime.notify_local()?;
                    Ok("queued".into())
                }
            }
        });
        Ok(future_to_promise(work))
    }
}
