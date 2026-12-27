//! A live Wasm session. Callbacks upgrade a weak reference before submitting new work.
use crate::{
    connection::{Io, Socket, start},
    local::scan::Scan,
    runtime::Engine,
    store::Store,
};
use js_sys::Promise;
use std::rc::Rc;
use sync_runtime::{
    runtime::{SessionHost, activity::Kind as ActivityKind},
    session::{self, LocalHost, RulesHost},
};
use wasm_bindgen::prelude::*;

#[wasm_bindgen]
extern "C" {
    #[wasm_bindgen(method, catch)]
    fn rules(this: &Io) -> Result<JsValue, JsValue>;
    #[wasm_bindgen(method, catch)]
    fn scanning(this: &Io, active: bool) -> Result<(), JsValue>;
    #[wasm_bindgen(method)]
    fn changed(this: &Io) -> JsValue;
}

pub(crate) type Live = sync_runtime::session::LiveSession<
    Socket,
    crate::connection::AbortController,
    crate::transfer::Browser,
    crate::crypto::JsBytes,
>;

#[derive(Clone)]
pub(crate) struct Run {
    pub(crate) session: std::rc::Weak<std::cell::RefCell<Option<Run>>>,
    pub(crate) live: Rc<Live>,
    pub(crate) engine: Rc<Engine>,
    pub(crate) rules: Rc<crate::rules::RuleCache>,
    pub(crate) scans: Rc<crate::store::ScanCache>,
    pub(crate) app: crate::app::App,
    pub(crate) vault: crate::platform::Vault,
    pub(crate) io: Io,
}

impl Run {
    pub(crate) fn store(&self) -> Result<Store, JsValue> {
        self.engine
            .store()
            .ok_or_else(|| js_sys::Error::new("Sync store is not initialized.").into())
    }

    pub(crate) fn request_pull(&self) -> Promise {
        let run = self.clone();
        start(async move {
            run.engine.request_pull(&run).await?;
            Ok(JsValue::UNDEFINED)
        })
    }
    pub(crate) fn on_connected(&self) {
        // Initialization still owns the handshake. Start the drain now but
        // let it join that handshake asynchronously.
        let run = self.clone();
        drop(start(async move {
            run.engine.connected(&run).await?;
            Ok(JsValue::UNDEFINED)
        }));
    }
    #[cfg(feature = "test-support")]
    pub(crate) fn stop(&self, scope: sync_runtime::runtime::StopScope) -> Result<(), JsValue> {
        self.engine.stop(self, scope)
    }
}

impl SessionHost<Socket> for Run {
    type Abort = crate::connection::AbortController;
    fn invalidate_stages(&self) {
        self.scans.current().uploads.clear();
        if let Some(queue) = &self.live.stages {
            queue.invalidate();
        }
    }
    fn close_stages(&self) {
        self.scans.current().uploads.clear();
        if let Some(queue) = &self.live.stages {
            queue.close();
        }
    }
    fn lifetimes(&self) -> &crate::connection::Lifetimes {
        &self.live.connections
    }
}

impl LocalHost for Run {
    type FileStore = Store;
    fn attachment(&self) -> Option<sync_runtime::session::Attachment<Self::FileStore>> {
        self.engine.attached()
    }
    async fn replay_files(
        &self,
        attachment: &sync_runtime::session::Attachment<Self::FileStore>,
    ) -> Result<(), JsValue> {
        self.live
            .replay_local(
                self,
                attachment,
                crate::recovery::RecoveryHost::from(self.vault.clone()),
            )
            .await
    }
    fn invalid(message: &'static str) -> JsValue {
        js_sys::Error::new(message).into()
    }
    async fn local_activity<T>(
        &self,
        work: impl AsyncFnOnce() -> Result<T, JsValue>,
    ) -> Result<T, JsValue> {
        self.engine
            .activity(&self.app, ActivityKind::Local, async |_| work().await)
            .await
    }
    fn scanning(&self, active: bool) -> Result<(), JsValue> {
        self.io.scanning(active)
    }

    fn deleted(&self, paths: Vec<String>) -> Result<(), JsValue> {
        Scan::from(self.vault.clone()).deleted(paths)
    }
}

impl RulesHost for Run {
    type Error = JsValue;
    fn current_rules(&self) -> Result<Rc<session::FileSelection>, JsValue> {
        self.rules.get(self.io.rules()?)
    }
    fn changed(&self) -> JsValue {
        self.io.changed()
    }
    fn store_changed(&self, operation: &str) -> JsValue {
        js_sys::Error::new(&format!("Sync store changed during {operation}.")).into()
    }

    async fn restore(&self, ids: Option<Vec<String>>) -> Result<usize, JsValue> {
        use sync_protocol::realtime::{ReadSource, SyncProtocol};
        use sync_runtime::{
            driver::connection::Socket as _,
            transfer::{AuxiliaryHost, v3},
        };
        let source = if ids.is_none()
            && self.current_rules()?.rules.vault_config_rules.enabled
            && self.engine.active_protocol() != Some(SyncProtocol::V2)
        {
            let restored = self
                .with_history(async |socket| {
                    if socket.negotiated()?.protocol == SyncProtocol::V3 {
                        return v3::reapply_settings(self, &socket).await.map(Some);
                    }
                    Ok(None)
                })
                .await?;
            if let Some(count) = restored {
                return Ok(count);
            }
            ReadSource::Session(SyncProtocol::V2)
        } else {
            ReadSource::Standalone
        };
        self.clone()
            .local(false, async |runtime| {
                crate::config::restore(runtime, runtime.vault.clone().into(), ids, source).await
            })
            .await
    }
}
