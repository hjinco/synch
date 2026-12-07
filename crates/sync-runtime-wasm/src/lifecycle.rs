use crate::{local::decode, operations::Operations};
use js_sys::{Error, Function, Promise};
use sync_runtime::scheduler::lifecycle;
use wasm_bindgen::prelude::*;
use wasm_bindgen_futures::{JsFuture, future_to_promise};

fn promise(work: impl Future<Output = Result<(), JsValue>> + 'static) -> Promise {
    future_to_promise(async move {
        work.await?;
        Ok(JsValue::UNDEFINED)
    })
}

fn invoke(f: &Function) -> impl Future<Output = Result<JsValue, JsValue>> + use<> {
    let result = f.call0(&JsValue::UNDEFINED);
    async move { JsFuture::from(Promise::resolve(&result?)).await }
}

#[wasm_bindgen]
impl Operations {
    #[wasm_bindgen(getter)]
    pub fn disposed(&self) -> bool {
        self.core.schedule.borrow().disposed()
    }

    #[wasm_bindgen(js_name=assertOpen)]
    pub fn assert_open(&self) -> Result<(), JsValue> {
        Ok(self
            .core
            .schedule
            .borrow()
            .check_open()
            .map_err(Error::new)?)
    }

    pub fn start(&self) -> Result<bool, JsValue> {
        Ok(self
            .core
            .schedule
            .borrow_mut()
            .start()
            .map_err(Error::new)?)
    }

    pub fn stop(&self) {
        self.core.schedule.borrow_mut().stop();
    }

    #[wasm_bindgen(unchecked_return_type = "Promise<void>")]
    pub fn shutdown(
        &self,
        #[wasm_bindgen(unchecked_param_type = "() => Promise<void>")] stop: Function,
        #[wasm_bindgen(unchecked_param_type = "() => Promise<void>")] release: Function,
    ) -> Promise {
        let work = self.core.shutdown(
            move || {
                let stopped = invoke(&stop);
                async move { stopped.await.map(drop) }
            },
            async move || invoke(&release).await.map(drop),
        );
        promise(work)
    }

    #[wasm_bindgen(unchecked_return_type = "Promise<boolean>")]
    pub fn poll(
        &self,
        run: u64,
        #[wasm_bindgen(
            unchecked_param_type = "() => Promise<{ filesQueuedForUpsert: number; filesQueuedForDelete: number }>"
        )]
        scan: Function,
    ) -> Promise {
        let schedule = self.core.schedule.clone();
        future_to_promise(self.core.track_session(async move {
            let changed =
                lifecycle::poll(&schedule, run, async || decode(invoke(&scan).await?)).await?;
            Ok(changed.into())
        }))
    }
}
