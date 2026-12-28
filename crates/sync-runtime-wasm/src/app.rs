//! Direct callbacks on the application object supplied by Obsidian or the CLI.
use crate::{connection::Io, session::Run};
use js_sys::{Function, Promise};
use sync_runtime::{driver::status::Notice, runtime::activity};
use wasm_bindgen::prelude::*;
use wasm_bindgen_futures::JsFuture;

#[wasm_bindgen]
extern "C" {
    #[derive(Clone)]
    #[wasm_bindgen(typescript_type = "import('../host/platform').SyncEngineDeps")]
    pub type App;
    #[wasm_bindgen(method, getter, js_name=onPendingChange)]
    pub(crate) fn pending_change(this: &App) -> Option<Function>;
    #[wasm_bindgen(method, js_name=hasActiveRemoteVaultSession)]
    pub(crate) fn active_vault(this: &App) -> bool;
    #[wasm_bindgen(method, catch, js_name=setSyncStatus)]
    pub(crate) fn status(this: &App, value: &str) -> Result<(), JsValue>;
    #[wasm_bindgen(method, catch, js_name=onSyncError)]
    pub(crate) fn error(this: &App, error: &JsValue, phase: &str) -> Result<JsValue, JsValue>;
    #[wasm_bindgen(method, catch, js_name=setStorageStatus)]
    pub(crate) fn storage_status(this: &App, value: JsValue) -> Result<(), JsValue>;
    #[cfg(feature = "test-support")]
    #[wasm_bindgen(method, getter, js_name=onSchedulerNotice)]
    fn scheduler_notice(this: &App) -> Option<Function>;
    #[wasm_bindgen(method)]
    fn offline(this: &Io) -> bool;
    #[wasm_bindgen(method, getter, js_name=onSyncTerminalStop)]
    pub(crate) fn terminal_stop(this: &App) -> Option<Function>;
    #[wasm_bindgen(method, getter, js_name=onRemoteVaultUnavailable)]
    pub(crate) fn unavailable(this: &App) -> Option<Function>;
    #[wasm_bindgen(method,getter,js_name=onPresenceUpdated)]
    pub(crate) fn presence(this: &App) -> Option<Function>;
    #[wasm_bindgen(method,getter,js_name=onPresenceCleared)]
    pub(crate) fn cleared(this: &App) -> Option<Function>;
    #[wasm_bindgen(method, getter, js_name=onPresenceAvailabilityChanged)]
    pub(crate) fn availability(this: &App) -> Option<Function>;
    #[wasm_bindgen(method, getter, js_name=onPresenceSessionReset)]
    pub(crate) fn reset_presence(this: &App) -> Option<Function>;
    #[wasm_bindgen(method, getter, js_name=onLocalChangeQueued)]
    pub(crate) fn local_queued(this: &App) -> Option<Function>;
    #[wasm_bindgen(method, getter, js_name=onStorageQuotaExceeded)]
    fn quota(this: &App) -> Option<Function>;
    #[wasm_bindgen(method, getter, js_name=onBlockedSyncFilesChange)]
    fn blocked_changed(this: &App) -> Option<Function>;
}

impl App {
    pub(crate) fn notify_blocked(&self) -> Result<(), JsValue> {
        self.signal(self.blocked_changed())
    }

    pub(crate) fn send(&self, callback: Option<Function>, value: &JsValue) -> Result<(), JsValue> {
        if let Some(callback) = callback {
            callback.call1(self, value)?;
        }
        Ok(())
    }
    pub(crate) fn signal(&self, callback: Option<Function>) -> Result<(), JsValue> {
        if let Some(callback) = callback {
            callback.call0(self)?;
        }
        Ok(())
    }
}

impl Run {
    pub(crate) fn publish(&self, notice: Notice<'_>) -> Result<(), JsValue> {
        #[cfg(feature = "test-support")]
        if let Some(callback) = self.app.scheduler_notice() {
            callback.call1(&self.app, &crate::local::encode(&notice)?)?;
        }
        if let Some(status) = notice.status(|| self.io.offline()) {
            self.app.status(status)?;
        }
        Ok(())
    }

    pub(crate) async fn notify_quota(&self) -> Result<(), JsValue> {
        self.publish(Notice::StorageQuotaExceeded)?;
        let result = match self.app.quota() {
            Some(callback) => callback.call0(&self.app)?,
            None => JsValue::UNDEFINED,
        };
        JsFuture::from(Promise::resolve(&result)).await.map(drop)
    }

    pub(crate) fn notify_local(&self) -> Result<(), JsValue> {
        self.engine.local_changed(self)
    }
}

#[wasm_bindgen]
extern "C" {
    #[wasm_bindgen(method, catch, js_name=countSyncProgress)]
    async fn counts(this: &crate::store::Store) -> Result<JsValue, JsValue>;
    #[wasm_bindgen(method, catch, js_name=setSyncProgress)]
    fn publish_progress(this: &crate::app::App, progress: &JsValue) -> Result<(), JsValue>;
}

impl activity::Host<crate::store::Store> for crate::app::App {
    type Error = JsValue;

    async fn counts(
        &self,
        store: &crate::store::Store,
    ) -> Result<sync_vault_store::Progress, JsValue> {
        let mut counts: sync_vault_store::Progress = crate::local::decode(store.counts().await?)?;
        counts.add(store.edits().progress());
        Ok(counts)
    }

    fn publish(&self, snapshot: activity::Snapshot) -> Result<(), JsValue> {
        self.publish_progress(&crate::local::encode(&snapshot)?)
    }
}
