use crate::{
    connection::{Io, Socket, start},
    operations::{Engine, SyncRuntime},
};
use js_sys::Promise;
use std::rc::Rc;

use sync_runtime::operations::Runtime as _;
use sync_runtime::{
    operations,
    scheduler::{
        self, Clock, Control,
        status::{Mode, Notice},
    },
};
use wasm_bindgen::prelude::*;

#[wasm_bindgen]
extern "C" {
    #[wasm_bindgen(typescript_type = "import('../types').SyncStopScope")]
    pub type StopScope;
    #[wasm_bindgen(method,js_name=intervalMs)]
    fn interval_ms(this: &Io) -> f64;
    #[wasm_bindgen(method)]
    fn defer(this: &Io) -> bool;
    #[wasm_bindgen(method)]
    fn timer(this: &Io, repeat: bool, delay: f64, fire: JsValue) -> js_sys::Function;
    #[wasm_bindgen(method)]
    fn stale(this: &Io) -> JsValue;
}

impl StopScope {
    pub(crate) fn stops_all(scope: Option<Self>) -> bool {
        scope.and_then(|s| s.as_string()).as_deref() != Some("auto-sync")
    }
}

pub(crate) type Live = sync_runtime::application::LiveSession<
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
    pub(crate) fn store(&self) -> Result<crate::operations::Store, JsValue> {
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
    pub(crate) fn stop(&self, all: bool) -> Result<(), JsValue> {
        self.engine.stop(self, all)
    }
}

impl sync_runtime::SessionHost<Socket> for Run {
    type Abort = crate::connection::AbortController;
    fn invalidate_stages(&self) {
        if let Some(queue) = &self.live.stages {
            queue.invalidate();
        }
    }
    fn close_stages(&self) {
        if let Some(queue) = &self.live.stages {
            queue.close();
        }
    }
    fn lifetimes(&self) -> &crate::connection::Lifetimes {
        &self.live.connections
    }
}

impl Clock for Run {
    fn schedule(&self, tick: scheduler::Tick) -> scheduler::CancelTimer {
        let session = self.session.clone();
        let repeat = tick.repeats();
        let delay = tick.delay();
        let fire = Closure::<dyn Fn()>::new(move || {
            let Some(run) = session.upgrade().and_then(|s| s.borrow().clone()) else {
                return;
            };
            let tick = tick.clone();
            drop(start(async move {
                run.engine.tick(&run, tick).await?;
                Ok(JsValue::UNDEFINED)
            }));
        });
        let cancel = self.io.timer(repeat, delay, fire.into_js_value());
        Box::new(move || {
            if let Err(error) = cancel.call0(&JsValue::UNDEFINED) {
                wasm_bindgen::throw_val(error)
            }
        })
    }
}
impl Control for Run {
    type Error = JsValue;
    fn local_queued(&self) -> Result<(), JsValue> {
        self.app.signal(self.app.local_queued())?;
        if self.engine.pending_periodic_change(self) {
            self.app.signal(self.app.pending_change())?;
        }
        Ok(())
    }
    fn interval_ms(&self) -> f64 {
        self.io.interval_ms()
    }
    fn defer(&self) -> bool {
        self.io.defer()
    }
    fn scheduled(&self, deferred: bool) -> Result<(), JsValue> {
        self.publish(Notice::WorkScheduled {
            mode: if deferred {
                Mode::Deferred
            } else {
                Mode::Immediate
            },
        })
    }
    fn idle(&self) -> Result<(), JsValue> {
        self.app.status(if self.engine.snapshots_pending() {
            "pending"
        } else {
            "up_to_date"
        })
    }
    fn polling(&self) -> bool {
        match self.current_rules() {
            Ok(selection) => selection.rules.needs_polling(),
            Err(error) => {
                self.scan_error(error);
                false
            }
        }
    }
    fn ready_to_poll(&self) -> bool {
        self.app.active_vault() && self.engine.store().is_some()
    }

    fn changed(&self) {
        if let Err(error) = self.notify_local() {
            self.scan_error(error);
        }
    }
    fn scan_error(&self, error: JsValue) {
        let _ = self.app.error(&error, "hidden_folder_scan");
    }
}

impl sync_runtime::application::TransferHost for Run {
    type Store = crate::operations::Store;
    type Files<'a> = Self;

    fn runtime(&self) -> &Rc<Engine> {
        &self.engine
    }
    fn files(&self) -> Self {
        self.clone()
    }
    fn progress(
        &self,
    ) -> &impl sync_runtime::application::activity::Host<Self::Store, Error = JsValue> {
        &self.app
    }
    async fn quota_exceeded(&self) -> Result<(), JsValue> {
        self.notify_quota().await
    }
    fn stale_revision(&self) -> JsValue {
        self.io.stale()
    }
}
impl sync_runtime::application::LegacyHost for Run {
    type Workspace = crate::pull::Io;
    fn pull_workspace(
        &self,
        store: Self::Store,
        policy: operations::FileOperation<Self::Files<'_>>,
        socket: &Socket,
        activity: u64,
    ) -> (
        impl std::borrow::Borrow<Self::Workspace>,
        sync_runtime::pull::Options,
    ) {
        self.open_pull(store, policy, socket, activity)
    }
    fn upload_workers(&self) -> Option<usize> {
        let io: &crate::push::PushHost = self.vault.as_ref();
        io.workers()
    }
    async fn upload_vault(&self) -> Result<String, JsValue> {
        let io: &crate::push::PushHost = self.vault.as_ref();
        let blobs: &crate::blob::BlobFetch = io.as_ref();
        blobs.vault_id("upload").await
    }
    fn open_upload<'a>(
        &'a self,
        socket: &'a Socket,
        upload: sync_runtime::application::Upload<Self::Store, Self::Files<'a>>,
    ) -> Result<impl sync_runtime::push::adapter::Host<Error = JsValue> + 'a, JsValue> {
        let io: &crate::push::PushHost = self.vault.as_ref();
        io.open(self, socket, upload)
    }
}
impl scheduler::Runtime for Run {
    fn retry(&self, retry: scheduler::Retry) -> Result<(), JsValue> {
        self.publish(Notice::RetryScheduled(retry))
    }
}

impl SyncRuntime {
    // Poll immediately so session work is admitted before a reentrant shutdown.
    // Failures, including a released host, must reject the returned promise.
    pub(crate) fn session_promise(
        &self,
        work: impl AsyncFnOnce(Run) -> Result<JsValue, JsValue> + 'static,
    ) -> Promise {
        let run = self.run();
        start(async move { work(run?).await })
    }

    pub(crate) fn run(&self) -> Result<Run, JsValue> {
        self.session
            .borrow()
            .clone()
            .ok_or_else(|| js_sys::Error::new("Sync runtime is disposed.").into())
    }
}

#[wasm_bindgen]
impl SyncRuntime {
    #[wasm_bindgen(js_name=hasInFlightSyncWork)]
    pub fn sync_busy(&self) -> bool {
        self.run().is_ok() && self.engine.has_in_flight_sync()
    }
}

#[cfg(feature = "test-support")]
#[wasm_bindgen]
impl SyncRuntime {
    #[wasm_bindgen(js_name=startAutoSync, unchecked_return_type="Promise<boolean>")]
    pub fn start(&self) -> Promise {
        self.session_promise(async |run| Ok(run.engine.start(&run).await?.into()))
    }
    #[wasm_bindgen(js_name=stopAutoSync)]
    pub fn stop(&self, scope: Option<StopScope>) -> Result<(), JsValue> {
        if self.disposed() {
            return Ok(());
        }
        self.run()?.stop(StopScope::stops_all(scope))
    }
    #[wasm_bindgen(js_name=notifyLocalChange)]
    pub fn notify_local(&self) -> Result<(), JsValue> {
        if self.disposed() {
            return Ok(());
        }
        self.run()?.notify_local()
    }

    #[wasm_bindgen(js_name=waitForSyncWork, unchecked_return_type="Promise<void>")]
    pub fn wait_for_sync_work(&self) -> Promise {
        self.session_promise(async |run| {
            run.engine.wait_for_transfers(&run).await?;
            Ok(JsValue::UNDEFINED)
        })
    }

    #[wasm_bindgen(js_name=syncNow,unchecked_return_type="Promise<boolean>")]
    pub fn sync_now(&self) -> Promise {
        self.session_promise(async |run| Ok(run.engine.transfer_now(&run).await?.into()))
    }
}
