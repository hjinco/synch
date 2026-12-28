//! Individual scan and transfer steps for the test bindings only.
use super::{StopScope, SyncRuntime};
use crate::{local::encode, rules::path as valid};
use js_sys::{Function, JsString, Promise};
use sync_runtime::session;
use wasm_bindgen::prelude::*;
use wasm_bindgen_futures::future_to_promise;

#[wasm_bindgen]
impl SyncRuntime {
    #[wasm_bindgen(js_name=recordedSession)]
    pub fn recorded_session(&self) -> Result<Option<Vec<u8>>, JsValue> {
        use sync_trace::archive::{Archive, Manifest, Platform, Protocol, Segment};
        let Some(trace) = self.engine.snapshot_trace() else {
            return Ok(None);
        };
        let manifest = Manifest {
            session: [1; 16],
            engine: sync_runtime::driver::ENGINE_ID,
            client: [0; 3],
            platform: Platform::Test,
            protocol: Protocol::Unknown,
            features: sync_runtime::driver::FEATURES,
        };
        let mut archive = Archive::default();
        let err = |e: sync_trace::archive::Error| JsValue::from_str(&e.to_string());
        let bytes = Segment {
            manifest,
            trace,
            closed: false,
        }
        .encode()
        .map_err(err)?;
        archive.append(&bytes, false).map_err(err)?;
        Ok(Some(archive.finish().map_err(err)?))
    }

    #[wasm_bindgen(js_name=syncOnce,unchecked_return_type="Promise<import('../host/local').SyncResult>")]
    pub fn sync_once(
        &self,
        #[wasm_bindgen(
            unchecked_param_type = "((scan: import('../host/local').ScanResult) => void) | undefined"
        )]
        scanned: Option<Function>,
    ) -> Promise {
        self.session_promise(async move |run| {
            encode(
                &run.engine
                    .sync_once(&run, |scan| run.app.send(scanned, &encode(scan)?))
                    .await?,
            )
        })
    }

    #[wasm_bindgen(js_name=invalidateDeviceFileRules)]
    pub fn invalidate(&self) {
        self.engine.invalidate_file_rules()
    }

    #[wasm_bindgen(js_name=shouldSyncPath)]
    pub fn includes(&self, path: &JsString) -> Result<bool, JsValue> {
        Ok(self
            .current_rules()?
            .rules
            .select(&valid(path)?, false)
            .included)
    }

    #[wasm_bindgen(js_name=reconcileOnce, unchecked_return_type="Promise<import('../host/local').ScanResult>")]
    pub fn reconcile(&self) -> Promise {
        // Reserve the local queue synchronously, even when the caller does not await.
        let scan = self
            .assert_open()
            .and_then(|_| session::queue_scan(self.run()?));
        future_to_promise(async move { encode(&scan?.await?) })
    }

    #[wasm_bindgen(js_name=startTransfers, unchecked_return_type="Promise<boolean>")]
    pub fn start_transfers(&self) -> Promise {
        self.session_promise(async |run| Ok(run.engine.start(&run).await?.into()))
    }
    #[wasm_bindgen(js_name=stopTransfers)]
    pub fn stop_transfers(&self, scope: Option<StopScope>) -> Result<(), JsValue> {
        if self.disposed() {
            return Ok(());
        }
        self.run()?.stop(StopScope::decode(scope))
    }
    #[wasm_bindgen(js_name=notifyLocalChange)]
    pub fn notify_local(&self) -> Result<(), JsValue> {
        if self.disposed() {
            return Ok(());
        }
        self.run()?.notify_local()
    }

    #[wasm_bindgen(js_name=waitForTransfers, unchecked_return_type="Promise<void>")]
    pub fn wait_for_transfers(&self) -> Promise {
        self.session_promise(async |run| {
            run.engine.wait_for_transfers(&run).await?;
            Ok(JsValue::UNDEFINED)
        })
    }

    #[wasm_bindgen(js_name=transferNow,unchecked_return_type="Promise<boolean>")]
    pub fn transfer_now(&self) -> Promise {
        self.session_promise(async |run| Ok(run.engine.transfer_now(&run).await?.into()))
    }
}
