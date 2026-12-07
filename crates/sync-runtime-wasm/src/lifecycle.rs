use crate::{connection::Io, operations::Operations};
use js_sys::{Error, Function, Promise};
use wasm_bindgen::prelude::*;
use wasm_bindgen_futures::{JsFuture, future_to_promise};

pub(crate) fn check_open(core: &sync_runtime::operations::Operations) -> Result<(), JsValue> {
    Ok(core.schedule.borrow().check_open().map_err(Error::new)?)
}

#[wasm_bindgen]
impl Operations {
    #[wasm_bindgen(getter)]
    pub fn disposed(&self) -> bool {
        self.core.schedule.borrow().disposed()
    }

    #[wasm_bindgen(js_name=assertOpen)]
    pub fn assert_open(&self) -> Result<(), JsValue> {
        check_open(&self.core)
    }

    #[wasm_bindgen(unchecked_return_type = "Promise<void>")]
    pub fn shutdown(
        &self,
        io: Io,
        #[wasm_bindgen(unchecked_param_type = "() => Promise<void>")] release: Function,
    ) -> Result<Promise, JsValue> {
        if let Some(promise) = self.disposal.borrow().as_ref() {
            return Ok(promise.clone());
        }
        // Publish the shared promise before abort or close can reenter shutdown.
        let mut resolve = None;
        let promise = Promise::new(&mut |done, _| resolve = Some(done));
        self.disposal.replace(Some(promise.clone()));
        let run = self.run(io);
        let work = self.core.shutdown(
            move || std::future::ready(run.close()),
            async move || {
                let result = release.call0(&JsValue::UNDEFINED)?;
                JsFuture::from(Promise::resolve(&result)).await.map(drop)
            },
        );
        let finished = future_to_promise(async move {
            work.await?;
            Ok(JsValue::UNDEFINED)
        });
        resolve
            .expect("synchronous Promise executor")
            .call1(&JsValue::UNDEFINED, &finished)?;
        Ok(promise)
    }
}
