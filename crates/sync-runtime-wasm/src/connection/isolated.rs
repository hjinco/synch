use super::{AbortController, Run, Signal, Socket, SyncRuntime};
use js_sys::Promise;
use std::rc::Rc;
use sync_protocol::realtime::Request as SocketRequest;
use sync_runtime::{
    driver::connection::{self, Events},
    transfer::AuxiliaryHost,
};
use wasm_bindgen::prelude::*;
#[cfg(feature = "test-support")]
use wasm_bindgen_futures::future_to_promise;

impl Default for AbortController {
    fn default() -> Self {
        Self::new()
    }
}

impl connection::Abort for AbortController {
    type Signal = Signal;
    fn signal(&self) -> Signal {
        AbortController::signal(self)
    }
    fn abort(&self) {
        AbortController::abort(self)
    }
}
impl AuxiliaryHost<Socket> for Run {
    type Token = JsValue;
    async fn token(&self) -> Result<JsValue, JsValue> {
        self.app.token().await
    }
    async fn open_isolated(
        &self,
        token: JsValue,
        cursor: u64,
        signal: Signal,
        events: Rc<Events<Socket>>,
    ) -> Result<Socket, JsValue> {
        self.io
            .open(
                token,
                cursor as f64,
                &signal,
                super::Events::Isolated(events),
            )
            .await
    }
}

#[cfg(feature = "test-support")]
#[wasm_bindgen]
impl SyncRuntime {
    #[wasm_bindgen(js_name=pullOnlyOnce,unchecked_return_type="Promise<void>")]
    pub fn read_only(&self) -> Promise {
        self.begin_read_only()
            .unwrap_or_else(|error| Promise::reject(&error))
    }
}

#[cfg(feature = "test-support")]
impl SyncRuntime {
    fn begin_read_only(&self) -> Result<Promise, JsValue> {
        let work = self.run()?.pull_only()?;
        Ok(future_to_promise(async move {
            work.await?;
            Ok(JsValue::UNDEFINED)
        }))
    }
}
#[wasm_bindgen]
impl SyncRuntime {
    #[wasm_bindgen(js_name=detachLocalVaultFromServer,unchecked_return_type="Promise<void>")]
    pub fn detach_local_vault(&self) -> Promise {
        self.session_promise(async |run| {
            run.engine
                .detach_remote(&run, async |socket| {
                    socket
                        .request(SocketRequest::Detach, JsValue::UNDEFINED)
                        .await
                        .map(drop)
                })
                .await?;
            Ok(JsValue::UNDEFINED)
        })
    }
}
