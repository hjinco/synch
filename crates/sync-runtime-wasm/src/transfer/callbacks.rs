//! File lifecycle callbacks are independent of optional trace collection.
use crate::platform::{Primitives, Vault};
use js_sys::Function;
use serde::Serialize;
use sync_resources::transfer::Direction;
use sync_runtime::transfer::events::{FileEvent, FileStatus};
use wasm_bindgen::prelude::*;

#[wasm_bindgen]
extern "C" {
    #[wasm_bindgen(method, getter, js_name = onFileSync)]
    fn file_callback(this: &Vault) -> Option<Function>;
}

#[derive(Clone)]
pub(crate) struct FileCallbacks(Option<Function>);

impl FileCallbacks {
    pub(crate) fn new(vault: &Vault) -> Self {
        Self(vault.file_callback())
    }

    pub(crate) fn event(
        &self,
        direction: Direction,
        operation: impl Serialize,
        path: &str,
        status: FileStatus<'_>,
    ) -> Result<(), JsValue> {
        if let Some(callback) = &self.0 {
            let event = crate::local::encode(&FileEvent {
                direction,
                operation,
                path,
                status,
            })?;
            callback.call1(&JsValue::UNDEFINED, &event)?;
        }
        Ok(())
    }
}

// Only the test build imports fault injection hooks at individual transfer stages.
#[cfg(feature = "test-support")]
#[wasm_bindgen]
extern "C" {
    #[derive(Clone)]
    type Probe;
    #[wasm_bindgen(method, getter, js_name = probeTransfer)]
    fn probe(this: &Primitives) -> Option<Function>;
    #[wasm_bindgen(method)]
    fn resized(this: &Probe, size: f64);
    #[wasm_bindgen(method, catch)]
    fn stage(this: &Probe, name: &str, status: &str) -> Result<(), JsValue>;
}

#[derive(Clone, Default)]
pub struct Transfer {
    #[cfg(feature = "test-support")]
    probe: Option<Probe>,
}

impl Transfer {
    pub(crate) fn new(_io: &Primitives, _path: &str, _size: Option<f64>) -> Result<Self, JsValue> {
        #[cfg(feature = "test-support")]
        if let Some(factory) = _io.probe() {
            let probe = factory.call2(_io, &_path.into(), &_size.into())?;
            return Ok(Self {
                probe: Some(probe.unchecked_into()),
            });
        }
        Ok(Self::default())
    }
    pub(crate) fn observe(&self, _bytes: f64) {
        #[cfg(feature = "test-support")]
        if let Some(probe) = &self.probe {
            probe.resized(_bytes);
        }
    }
    pub(crate) async fn begin(&self, _stage: &str) -> Result<(), JsValue> {
        #[cfg(feature = "test-support")]
        if let Some(probe) = &self.probe {
            probe.stage(_stage, "started")?;
        }
        Ok(())
    }
    pub(crate) fn end(&self, _stage: &str, _ok: bool) -> Result<(), JsValue> {
        #[cfg(feature = "test-support")]
        if let Some(probe) = &self.probe {
            probe.stage(_stage, if _ok { "completed" } else { "failed" })?;
        }
        Ok(())
    }
}
