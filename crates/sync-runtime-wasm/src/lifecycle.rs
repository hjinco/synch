use crate::local::change::Event;
use crate::operations::SyncRuntime;
use js_sys::{Error, Function, Promise};
use std::rc::Rc;
use wasm_bindgen::prelude::*;

#[wasm_bindgen]
extern "C" {
    #[wasm_bindgen(method, catch)]
    async fn release(this: &crate::connection::Io) -> Result<(), JsValue>;
    #[wasm_bindgen(method, catch, js_name=registerVaultEvents)]
    fn register_events(
        this: &crate::connection::Io,
        change: JsValue,
        open: JsValue,
    ) -> Result<(), JsValue>;
}

pub(crate) fn check_open(core: &sync_runtime::operations::Operations) -> Result<(), JsValue> {
    Ok(core.check_open().map_err(Error::new)?)
}

impl SyncRuntime {
    pub(crate) fn assert_open(&self) -> Result<(), JsValue> {
        check_open(&self.engine.core)
    }

    pub(crate) fn disposed(&self) -> bool {
        self.engine.core.schedule.borrow().disposed()
    }
}

impl crate::scheduler::Run {
    pub(crate) fn register_vault_events(&self) -> Result<(), JsValue> {
        check_open(&self.engine.core)?;
        // Watchers may outlive disposal. Never retain the host through its own callbacks.
        let session = self.session.clone();
        let change =
            Closure::<dyn Fn(Event, Option<Function>) -> Promise>::new(move |event, current| {
                let Some(run) = session.upgrade().and_then(|s| s.borrow().clone()) else {
                    return Promise::reject(&Error::new("Sync runtime is disposed."));
                };
                run.handle_local_change(event, current)
            });
        let engine = Rc::downgrade(&self.engine);
        let open = Closure::<dyn Fn() -> bool>::new(move || {
            engine
                .upgrade()
                .is_some_and(|e| !e.core.schedule.borrow().disposed())
        });
        self.io
            .register_events(change.into_js_value(), open.into_js_value())
    }
}

#[wasm_bindgen]
impl SyncRuntime {
    #[wasm_bindgen(js_name=registerVaultEvents)]
    pub fn register_events(&self) -> Result<(), JsValue> {
        self.run()?.register_vault_events()
    }

    #[wasm_bindgen(js_name=refreshDeviceState)]
    pub async fn refresh_device_state(&self) -> Result<(), JsValue> {
        self.engine.refresh_device_state(&self.run()?.app).await
    }

    #[wasm_bindgen(unchecked_return_type = "Promise<void>")]
    pub fn dispose(&self) -> Result<Promise, JsValue> {
        self.release(None)
    }

    #[wasm_bindgen(js_name=disposeSession,unchecked_return_type="Promise<void>")]
    pub fn dispose_session(&self, drain: bool) -> Result<Promise, JsValue> {
        self.release(Some(drain))
    }
}

impl SyncRuntime {
    fn release(&self, drain: Option<bool>) -> Result<Promise, JsValue> {
        if let Some(promise) = self.disposal.borrow().as_ref() {
            return Ok(promise.clone());
        }
        let run = self.run()?;
        // Publish the shared promise before abort or close can reenter shutdown.
        let mut resolve = None;
        let promise = Promise::new(&mut |done, _| resolve = Some(done));
        self.disposal.replace(Some(promise.clone()));
        let io = run.io.clone();
        let transfers = run.transfers.clone();
        let engine = self.engine.clone();
        let work = async move {
            match drain {
                Some(drain) => {
                    engine
                        .dispose(
                            run,
                            transfers,
                            drain,
                            async |store| store.close().await,
                            async move || io.release().await,
                        )
                        .await
                }
                None => {
                    engine
                        .shutdown(run, transfers, async move || io.release().await)
                        .await
                }
            }
        };
        // Host callbacks can reference the JS wrapper. Break that cycle after
        // all queued work has drained, including when resource release fails.
        let session = self.session.clone();
        let finished = crate::connection::start(async move {
            let result = work.await;
            session.take();
            result?;
            Ok(JsValue::UNDEFINED)
        });
        resolve
            .expect("synchronous Promise executor")
            .call1(&JsValue::UNDEFINED, &finished)?;
        Ok(promise)
    }
}
