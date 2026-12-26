use super::SyncRuntime;
use crate::local::change::Event;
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

impl SyncRuntime {
    #[cfg(feature = "test-support")]
    pub(crate) fn assert_open(&self) -> Result<(), JsValue> {
        self.engine
            .check_open()
            .map_err(|e| JsValue::from(Error::new(e)))
    }

    pub(crate) fn disposed(&self) -> bool {
        self.engine.disposed()
    }
}

impl crate::session::Run {
    pub(crate) fn register_vault_events(&self) -> Result<(), JsValue> {
        self.engine
            .check_open()
            .map_err(|e| JsValue::from(Error::new(e)))?;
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
            engine.upgrade().is_some_and(|e| !e.disposed())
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

    #[cfg(feature = "test-support")]
    #[wasm_bindgen(unchecked_return_type = "Promise<void>")]
    pub fn dispose(&self) -> Result<Promise, JsValue> {
        self.release(None)
    }

    #[wasm_bindgen(js_name=disposeSession,unchecked_return_type="Promise<void>")]
    pub fn dispose_session(&self, drain: bool) -> Result<Promise, JsValue> {
        self.release(Some(if drain {
            DrainMode::Flush
        } else {
            DrainMode::Skip
        }))
    }
}

use sync_runtime::runtime::DrainMode;

impl SyncRuntime {
    fn release(&self, drain: Option<DrainMode>) -> Result<Promise, JsValue> {
        if let Some(promise) = self.disposal.borrow().as_ref() {
            return Ok(promise.clone());
        }
        let run = self.run()?;
        // Publish the shared promise before abort or close can reenter shutdown.
        let mut resolve = None;
        let promise = Promise::new(&mut |done, _| resolve = Some(done));
        self.disposal.replace(Some(promise.clone()));
        let io = run.io.clone();
        let transfers = run.live.transfers.clone();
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
