use crate::{local::encode, platform::Primitives};
use js_sys::Promise;
use serde::Serialize;
use std::rc::Rc;
use sync_runtime::{
    diagnostics::files::{self, FileEvent, FileStatus},
    transfer::Direction,
};
use wasm_bindgen::prelude::*;
use wasm_bindgen_futures::JsFuture;

#[wasm_bindgen]
extern "C" {
    type Sink;
    #[wasm_bindgen(method, getter, js_name = uploadEvents)]
    fn uploads(this: &Primitives) -> Sink;
    #[wasm_bindgen(method, getter, js_name = downloadEvents)]
    fn downloads(this: &Primitives) -> Sink;
    #[wasm_bindgen(method, catch)]
    fn record(this: &Sink, event: JsValue) -> Result<(), JsValue>;
    #[wasm_bindgen(method, catch)]
    fn flush(this: &Sink) -> Result<Promise, JsValue>;
}

pub(crate) struct FileLog {
    sink: Sink,
    direction: Direction,
}

impl Primitives {
    pub(crate) fn upload_log(&self) -> FileLog {
        FileLog {
            sink: self.uploads(),
            direction: Direction::Upload,
        }
    }
    pub(crate) fn download_log(&self) -> FileLog {
        FileLog {
            sink: self.downloads(),
            direction: Direction::Download,
        }
    }
}

impl FileLog {
    pub(crate) fn event(
        &self,
        operation: impl Serialize,
        path: &str,
        status: FileStatus<'_>,
    ) -> Result<(), JsValue> {
        self.sink.record(encode(&FileEvent {
            direction: self.direction,
            operation,
            path,
            status,
        })?)
    }
    pub(crate) fn transfer(self, path: &str, size: Option<f64>) -> Transfer {
        Transfer(Some(Rc::new(Active {
            sink: self.sink,
            log: files::Transfer::new(self.direction, path, size),
        })))
    }
}

struct Active {
    sink: Sink,
    log: files::Transfer,
}

// Recovery can install cached bytes without a transfer.
#[derive(Clone, Default)]
pub struct Transfer(Option<Rc<Active>>);

impl Transfer {
    pub(crate) fn observe(&self, bytes: f64) {
        if let Some(active) = &self.0 {
            active.log.observe(bytes)
        }
    }
    // Start every checkpoint in a commit batch before awaiting any of them.
    pub(crate) fn start(&self, stage: &str) -> Result<Option<Promise>, JsValue> {
        let Some(active) = &self.0 else {
            return Ok(None);
        };
        let event = active.log.start(stage);
        active.sink.record(encode(&event)?)?;
        event.checkpoint().then(|| active.sink.flush()).transpose()
    }
    pub(crate) async fn begin(&self, stage: &str) -> Result<(), JsValue> {
        if let Some(promise) = self.start(stage)? {
            JsFuture::from(promise).await?;
        }
        Ok(())
    }
    pub(crate) fn end(&self, stage: &str, ok: bool) -> Result<(), JsValue> {
        if let Some(active) = &self.0 {
            active.sink.record(encode(&active.log.end(stage, ok))?)?;
        }
        Ok(())
    }
}
