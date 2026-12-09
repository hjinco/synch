use crate::operations::SyncRuntime;
use js_sys::{Error, Function, Promise};
use wasm_bindgen::prelude::*;
use wasm_bindgen_futures::{JsFuture, future_to_promise};

pub(crate) fn check_open(core: &sync_runtime::operations::Operations) -> Result<(), JsValue> {
    Ok(core.schedule.borrow().check_open().map_err(Error::new)?)
}

impl SyncRuntime {
    pub(crate) fn assert_open(&self) -> Result<(), JsValue> {
        check_open(&self.engine.core)
    }
}

#[wasm_bindgen]
impl SyncRuntime {
    #[wasm_bindgen(getter)]
    pub fn disposed(&self) -> bool {
        self.engine.core.schedule.borrow().disposed()
    }

    #[wasm_bindgen(unchecked_return_type = "Promise<void>")]
    pub fn shutdown(
        &self,
        #[wasm_bindgen(unchecked_param_type = "() => Promise<void>")] release: Function,
    ) -> Result<Promise, JsValue> {
        if let Some(promise) = self.disposal.borrow().as_ref() {
            return Ok(promise.clone());
        }
        let run = self.run()?;
        // Publish the shared promise before abort or close can reenter shutdown.
        let mut resolve = None;
        let promise = Promise::new(&mut |done, _| resolve = Some(done));
        self.disposal.replace(Some(promise.clone()));
        let work = self.engine.clone().shutdown(run, async move || {
            let result = release.call0(&JsValue::UNDEFINED)?;
            JsFuture::from(Promise::resolve(&result)).await.map(drop)
        });
        // Host callbacks can reference the JS wrapper. Break that cycle after
        // all queued work has drained, including when resource release fails.
        let platform = self.platform.clone();
        let finished = future_to_promise(async move {
            let result = work.await;
            platform.take();
            result?;
            Ok(JsValue::UNDEFINED)
        });
        resolve
            .expect("synchronous Promise executor")
            .call1(&JsValue::UNDEFINED, &finished)?;
        Ok(promise)
    }
}
