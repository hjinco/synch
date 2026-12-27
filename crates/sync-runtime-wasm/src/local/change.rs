use super::{EventFile, Io};
use crate::rules::path as valid_path;
use crate::session::Run;
use js_sys::{Error, Function, Promise};
use sync_runtime::local::events::dispatch::{Inspection, Kind, Rename, Source};
use sync_runtime::local::events::{Change, Outcome};
use sync_runtime::session::events::{EventHost, QueuedEvent, submit};
use wasm_bindgen::prelude::*;
use wasm_bindgen_futures::future_to_promise;

#[wasm_bindgen]
extern "C" {
    #[wasm_bindgen(js_namespace = performance, js_name = now)]
    fn monotonic_ms() -> f64;

    #[wasm_bindgen(method, catch, js_name=openEvent)]
    fn open_event(
        this: &crate::platform::Vault,
        file: JsValue,
        path: &str,
    ) -> Result<EventFile, JsValue>;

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
    fn inspect(this: &Event) -> Result<Promise, JsValue>;

}

struct Incoming {
    stages: super::Stages,
    received_ms: f64,
    event: Event,
    current: Option<Function>,
}

impl Source for Incoming {
    type Error = JsValue;
    type File = JsValue;

    fn elapsed_ms(&self) -> f64 {
        monotonic_ms() - self.received_ms
    }
    fn kind(&self) -> Result<Kind, JsValue> {
        Ok(match self.event.operation().as_str() {
            "create" => Kind::Create,
            "modify" => Kind::Modify,
            "delete" => Kind::Delete,
            "rename" => Kind::Rename,
            "watch" => Kind::Watch,
            _ => return Err(Error::new("Invalid local change event").into()),
        })
    }
    fn current(&self) -> Result<bool, JsValue> {
        self.stages.check()?;
        match &self.current {
            Some(check) => Ok(check.call0(&JsValue::UNDEFINED)?.is_truthy()),
            None => Ok(true),
        }
    }
    fn path(&self) -> Result<String, JsValue> {
        valid_path(&self.event.event_path())
    }
    fn file(&self) -> JsValue {
        self.event.file()
    }
    fn rename(&self) -> Result<Rename<JsValue>, JsValue> {
        let file = self.event.file();
        Ok(Rename {
            old_path: valid_path(&self.event.old_path())?,
            from_included: self.event.from_included(),
            file: file.is_object().then_some(file),
        })
    }
    async fn inspect(&self) -> Result<Inspection<JsValue>, JsValue> {
        let file = self
            .stages
            .disk(async |hold| crate::platform::wait_held(self.event.inspect(), hold).await)
            .await?;
        Ok(if file.is_null() {
            Inspection::Ignore
        } else if file.as_string().as_deref() == Some("missing") {
            Inspection::Missing
        } else {
            Inspection::File(file)
        })
    }
}

impl EventHost for Run {
    type File = JsValue;
    async fn observe(
        &self,
        attachment: &sync_runtime::session::Attachment<crate::store::Store>,
        path: String,
        change: Change,
        file: Option<JsValue>,
        check: &dyn Fn() -> Result<(), JsValue>,
    ) -> Result<Outcome, JsValue> {
        let purpose = super::upload_purpose(&path);
        // Deletes and moves out of scope have no content to read.
        let file = file
            .map(|file| self.vault.open_event(file, &path))
            .transpose()?;
        let index = self.scans.current();
        let observed_path = path.clone();
        attachment
            .observe(self.engine.event_gate(), path, change, check, |store| {
                let source = &self.vault;
                Ok((
                    self.io.owners(&store),
                    Io::new(source.clone().into(), store, &self.live.budget).with_source(
                        super::EventSource {
                            run: self.clone(),
                            index,
                            path: observed_path,
                            initial_size: file.as_ref().map_or(0., EventFile::initial_size),
                            file,
                            purpose,
                        },
                        super::Stages::new(self.live.stages.as_ref(), js_sys::Date::now),
                        self.engine.clone(),
                    ),
                    source.check_hidden(),
                ))
            })
            .await
    }
    fn record(&self, event: &QueuedEvent<'_>) -> Result<(), JsValue> {
        self.app.record(event)
    }
    fn notify(&self) -> Result<(), JsValue> {
        self.notify_local()
    }
    fn notify_note_edit(&self, elapsed_ms: f64) -> Result<(), JsValue> {
        self.engine.note_edited(self, elapsed_ms)
    }
}

impl Run {
    pub(crate) fn handle_local_change(self, event: Event, current: Option<Function>) -> Promise {
        let stages = super::Stages::new(self.live.stages.as_ref(), js_sys::Date::now);
        // Invalidate before any asynchronous event inspection or admission.
        let index = self.scans.current();
        if let Ok(path) = valid_path(&event.event_path()) {
            index.uploads.invalidate(&path);
        }
        if event.operation() == "rename"
            && let Ok(old) = valid_path(&event.old_path())
        {
            index.uploads.invalidate(&old);
        }
        match submit(
            self,
            Incoming {
                received_ms: monotonic_ms(),
                event,
                current,
                stages,
            },
        ) {
            Ok(work) => future_to_promise(async move { work.await.map(JsValue::from) }),
            Err(error) => Promise::reject(&error),
        }
    }
}
