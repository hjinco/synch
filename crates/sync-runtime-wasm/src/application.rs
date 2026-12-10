use crate::{app::App, connection::Socket, local::encode, operations::SyncRuntime, scheduler::Run};
use js_sys::{Function, Promise};
use sync_runtime::application::{ApplicationHost, Event, Source};
use wasm_bindgen::prelude::*;

#[wasm_bindgen]
extern "C" {
    #[wasm_bindgen(method,getter,js_name=canSync)]
    fn allowed(this: &App) -> Option<Function>;
    #[wasm_bindgen(method,getter,js_name=getSyncIntervalMs)]
    fn interval(this: &App) -> Option<Function>;
    #[wasm_bindgen(method,catch,js_name=onSyncError)]
    fn report_failure(this: &App, error: JsValue, phase: &str) -> Result<JsValue, JsValue>;
    #[wasm_bindgen(method,catch,js_name=setStorageStatus)]
    fn storage_status(this: &App, value: JsValue) -> Result<(), JsValue>;
}

impl ApplicationHost<Socket> for Run {
    async fn yield_turn(&self) {
        let _ = wasm_bindgen_futures::JsFuture::from(Promise::resolve(&JsValue::UNDEFINED)).await;
    }
    async fn failure(&self, error: JsValue, phase: &'static str) -> Result<(), JsValue> {
        let value = self.app.report_failure(error, phase)?;
        wasm_bindgen_futures::JsFuture::from(Promise::resolve(&value))
            .await
            .map(drop)
    }
    fn clear_storage(&self) -> Result<(), JsValue> {
        self.app.storage_status(JsValue::NULL)
    }
    fn interval_ms(&self) -> f64 {
        self.app
            .interval()
            .and_then(|f| f.call0(&self.app).ok()?.as_f64())
            .unwrap_or_default()
    }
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
#[wasm_bindgen]
impl SyncRuntime {
    #[wasm_bindgen(js_name=startWatching,unchecked_return_type="Promise<void>")]
    pub fn start_watching(&self) -> Result<Promise, JsValue> {
        self.register_events()?;
        Ok(self.session_promise(async |r| {
            r.engine.start_watching(&r).await?;
            Ok(JsValue::UNDEFINED)
        }))
    }
    #[wasm_bindgen(js_name=requestReconcile,unchecked_return_type="Promise<void>")]
    pub fn request_reconcile(&self) -> Promise {
        self.session_promise(async |r| {
            r.engine.request_reconcile(&r).await?;
            Ok(JsValue::UNDEFINED)
        })
    }
    #[wasm_bindgen(js_name=stopWatching,unchecked_return_type="Promise<void>")]
    pub fn stop_watching(&self) -> Promise {
        self.session_promise(async |r| {
            r.engine.stop_watching(&r).await?;
            Ok(JsValue::UNDEFINED)
        })
    }
    #[wasm_bindgen(js_name=stopSession)]
    pub fn stop_session(&self, scope: Option<crate::scheduler::StopScope>) -> Result<(), JsValue> {
        if self.disposed() {
            return Ok(());
        }
        self.engine.stop_auto_sync(
            &self.run()?,
            scope.and_then(|s| s.as_string()).as_deref() != Some("auto-sync"),
        )
    }
    #[wasm_bindgen(unchecked_return_type = "Promise<void>")]
    pub fn drain(&self) -> Promise {
        self.session_promise(async |r| {
            r.engine.drain(&r).await?;
            Ok(JsValue::UNDEFINED)
        })
    }
    #[wasm_bindgen(js_name=periodicBusy)]
    pub fn periodic_busy(&self) -> bool {
        self.engine.periodic_busy()
    }
    #[wasm_bindgen(js_name=activate,unchecked_return_type="Promise<void>")]
    pub fn activate(&self, resume: bool) -> Promise {
        self.session_promise(async move |r| {
            if resume {
                r.engine.resume_auto_sync(&r).await?
            } else {
                r.engine.start_auto_sync(&r).await?
            }
            Ok(JsValue::UNDEFINED)
        })
    }
    #[wasm_bindgen(js_name=syncFiles,unchecked_return_type="Promise<void>")]
    pub fn sync_files(&self) -> Promise {
        self.session_promise(async |r| {
            r.engine.sync_now(&r).await?;
            Ok(JsValue::UNDEFINED)
        })
    }

    #[wasm_bindgen(js_name=updateDeviceFileRules,unchecked_return_type="Promise<void>")]
    pub fn update_rules(
        &self,
        #[wasm_bindgen(unchecked_param_type = "(changed: () => void) => Promise<boolean>")]
        save: Function,
    ) -> Promise {
        self.session_promise(async move |r| {
            r.engine
                .update_device_file_rules(&r, async {
                    let run = r.clone();
                    let changed = Closure::<dyn Fn()>::new(move || run.engine.rules_changed(&run));
                    let result = save.call1(&JsValue::UNDEFINED, changed.as_ref())?;
                    let enabled =
                        wasm_bindgen_futures::JsFuture::from(Promise::resolve(&result)).await?;
                    Ok(enabled.is_truthy())
                })
                .await?;
            Ok(JsValue::UNDEFINED)
        })
    }
    #[wasm_bindgen(js_name=reconcileAfterFileRuleChange,unchecked_return_type="Promise<void>")]
    pub fn reconcile_rules(&self) -> Promise {
        self.session_promise(async |r| {
            r.engine
                .reconcile_after_file_rule_change(&r, || {
                    drop(r.request_pull());
                    Ok(())
                })
                .await?;
            Ok(JsValue::UNDEFINED)
        })
    }
}
