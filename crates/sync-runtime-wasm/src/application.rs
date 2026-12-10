use crate::{app::App, connection::Socket, local::encode, operations::SyncRuntime, scheduler::Run};
use js_sys::{Function, Promise};
use sync_runtime::application::{ApplicationHost, Event, Source};
use wasm_bindgen::prelude::*;

#[wasm_bindgen]
extern "C" {
    #[wasm_bindgen(method,getter,js_name=canSync)]
    fn allowed(this: &App) -> Option<Function>;
}

impl ApplicationHost<Socket> for Run {
    fn can_sync(&self) -> bool {
        self.app.allowed().map_or_else(
            || self.app.active_vault(),
            |f| f.call0(&self.app).is_ok_and(|v| v.is_truthy()),
        )
    }
    async fn scan_files_for_sync(&self) -> Result<sync_runtime::operations::ScanResult, JsValue> {
        self.clone().reconcile()?.await
    }
    fn report(&self, event: Event<'_>) -> Result<(), JsValue> {
        self.app.record(&event)?;
        if matches!(
            event,
            Event::SyncStarted {
                source: Source::Manual | Source::Periodic | Source::LocalChange
            }
        ) {
            self.app.status("syncing")?;
        }
        Ok(())
    }
}

#[wasm_bindgen]
impl SyncRuntime {
    #[wasm_bindgen(js_name=syncOnce,unchecked_return_type="Promise<import('../runtime').SyncResult>")]
    pub fn sync_once(&self, scanned: Option<Function>) -> Promise {
        self.session_promise(async move |run| {
            encode(
                &run.engine
                    .sync_once(&run, |scan| run.app.send(scanned, &encode(scan)?))
                    .await?,
            )
        })
    }
}
