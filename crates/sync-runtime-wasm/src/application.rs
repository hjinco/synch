#[cfg(feature = "test-support")]
use crate::local::encode;
use crate::{app::App, connection::Socket, operations::SyncRuntime, scheduler::Run};
use js_sys::{Function, Promise};
use sync_runtime::application::{ApplicationHost, Event};
use wasm_bindgen::prelude::*;

#[wasm_bindgen]
extern "C" {
    #[wasm_bindgen(method,js_name=canSync)]
    fn can_sync(this: &crate::connection::Io) -> bool;
    #[wasm_bindgen(method,catch,js_name=onSyncError)]
    fn report_failure(this: &App, error: JsValue, phase: &str) -> Result<JsValue, JsValue>;
    #[wasm_bindgen(method,catch,js_name=setStorageStatus)]
    fn storage_status(this: &App, value: JsValue) -> Result<(), JsValue>;
}

impl ApplicationHost<Socket> for Run {
    fn register_events(&self) -> Result<(), JsValue> {
        self.register_vault_events()
    }
    async fn yield_turn(&self) {
        let _ = wasm_bindgen_futures::JsFuture::from(Promise::resolve(&JsValue::UNDEFINED)).await;
    }
    async fn failure(&self, error: JsValue, phase: &'static str) -> Result<(), JsValue> {
        let value = self.app.report_failure(error, phase)?;
        wasm_bindgen_futures::JsFuture::from(Promise::resolve(&value))
            .await
            .map(drop)
    }
    async fn snapshot_failures(&self, files: &[(String, String)]) -> Result<(), JsValue> {
        // One notice per batch. The local diagnostics include every failed check.
        let mut message = String::from("Sync could not verify these files after four retries.");
        for (path, check) in files.iter().take(3) {
            let reason = match check.as_str() {
                "missing" => "file unavailable",
                "read_limit" => "read limit exceeded",
                "byte_count" | "before_read" => "file size changed",
                "content" => "contents changed between reads",
                _ => "file details changed during verification",
            };
            message.push_str(&format!("\n{path} ({reason})"));
        }
        if files.len() > 3 {
            message.push_str(&format!(
                "\nAnd {} more. See sync diagnostics.",
                files.len() - 3
            ));
        }
        self.failure(js_sys::Error::new(&message).into(), "auto_sync")
            .await
    }
    fn clear_storage(&self) -> Result<(), JsValue> {
        self.app.storage_status(JsValue::NULL)
    }
    fn can_sync(&self) -> bool {
        self.io.can_sync()
    }
    fn syncing(&self) -> Result<(), JsValue> {
        self.app.status("syncing")
    }
    fn scan_io(&self) -> impl sync_runtime::operations::ScanHost<Error = JsValue> + '_ {
        self.clone()
    }
    fn report(&self, event: Event<'_>) -> Result<(), JsValue> {
        self.app.record(&event)
    }
}

#[wasm_bindgen]
impl SyncRuntime {
    #[cfg(feature = "test-support")]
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

    #[wasm_bindgen(js_name=stopSession)]
    pub fn stop_session(&self, scope: Option<crate::scheduler::StopScope>) -> Result<(), JsValue> {
        if self.disposed() {
            return Ok(());
        }
        self.engine
            .stop_auto_sync(&self.run()?, crate::scheduler::StopScope::stops_all(scope))
    }
    #[wasm_bindgen(unchecked_return_type = "Promise<void>")]
    pub fn drain(&self) -> Promise {
        self.session_promise(async |r| {
            r.engine.drain(&r).await?;
            Ok(JsValue::UNDEFINED)
        })
    }
    #[wasm_bindgen(js_name=startScheduledSync,unchecked_return_type="Promise<void>")]
    pub fn start_scheduled_sync(&self) -> Promise {
        self.session_promise(async |r| {
            r.engine.start_auto_sync(&r).await?;
            Ok(JsValue::UNDEFINED)
        })
    }
    #[wasm_bindgen(js_name=resumeScheduledSync,unchecked_return_type="Promise<void>")]
    pub fn resume_scheduled_sync(&self) -> Promise {
        self.session_promise(async |r| {
            r.engine.resume_auto_sync(&r).await?;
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
                    let changed = Closure::<dyn Fn()>::new(move || run.engine.rules_changed());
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
