use crate::{
    connection::{Io, Socket, start},
    local::{decode, encode},
    operations::{Engine, Platform, SyncRuntime},
};
use crate::{
    operations::{RuntimeContext, open_pull},
    push::PushWork,
};
use js_sys::{Function, Promise};
use std::rc::Rc;
use sync_runtime::{
    operations,
    scheduler::{self, Control, Driver, PushResult, Timer},
};
use wasm_bindgen::prelude::*;

#[wasm_bindgen]
extern "C" {
    #[wasm_bindgen(typescript_type = "import('./scheduler/contracts').SyncStopScope")]
    pub type StopScope;
    #[wasm_bindgen(method,catch,js_name=localQueued)]
    fn local_queued(this: &Io) -> Result<(), JsValue>;
    #[wasm_bindgen(method,js_name=cancelReplica)]
    fn cancel_replica(this: &Io);
    #[wasm_bindgen(method,js_name=cancelHistory)]
    fn cancel_history(this: &Io);
    #[wasm_bindgen(method)]
    fn armed(this: &Io, timer: &str) -> bool;
    #[wasm_bindgen(method)]
    fn timer(this: &Io, timer: &str, delay: Option<f64>);
    #[wasm_bindgen(method, getter)]
    fn debounce(this: &Io) -> Option<f64>;
    #[wasm_bindgen(method,getter,js_name=retryBase)]
    fn retry_base(this: &Io) -> Option<f64>;
    #[wasm_bindgen(method,getter,js_name=retryMax)]
    fn retry_max(this: &Io) -> Option<f64>;
    #[wasm_bindgen(method)]
    fn defer(this: &Io) -> bool;
    #[wasm_bindgen(method, catch)]
    fn notify(this: &Io, deferred: bool) -> Result<(), JsValue>;
    #[wasm_bindgen(method, catch)]
    fn idle(this: &Io) -> Result<(), JsValue>;
    #[wasm_bindgen(method)]
    fn polling(this: &Io) -> bool;
    #[wasm_bindgen(method,js_name=pollReady)]
    fn poll_ready(this: &Io) -> bool;
    #[wasm_bindgen(method, js_name = pollChanged)]
    fn poll_changed(this: &Io);
    #[wasm_bindgen(method,js_name=scanError)]
    fn scan_error(this: &Io, error: JsValue);
    #[wasm_bindgen(method,catch,js_name=preparePull)]
    fn prepare_pull(this: &Io, socket: &Socket, report: Function) -> Result<Function, JsValue>;
    #[wasm_bindgen(method,catch,js_name=preparePush)]
    fn prepare_push(this: &Io, socket: &Socket, report: Function) -> Result<PushWork, JsValue>;
    #[wasm_bindgen(method, catch)]
    async fn quota(this: &Io) -> Result<JsValue, JsValue>;
    #[wasm_bindgen(method,catch,js_name=stopQuota)]
    fn stop_quota(this: &Io) -> Result<(), JsValue>;
    /// The current store's entry records.
    #[wasm_bindgen(method, catch)]
    fn tables(this: &Io) -> Result<crate::store::Tables, JsValue>;
    #[wasm_bindgen(method, catch)]
    async fn deferred(this: &Io, id: &str) -> Result<JsValue, JsValue>;
    #[wasm_bindgen(method)]
    fn stale(this: &Io) -> JsValue;
    #[wasm_bindgen(method, catch)]
    fn priority(this: &Io, error: &JsValue) -> Result<JsValue, JsValue>;
    #[wasm_bindgen(method,catch,js_name=retryScheduled)]
    fn retry_scheduled(this: &Io, retry: JsValue) -> Result<(), JsValue>;
}

fn name(timer: Timer) -> &'static str {
    match timer {
        Timer::Push => "push",
        Timer::SyncRetry => "syncRetry",
        Timer::Poll => "poll",
        Timer::Reconnect => "reconnect",
    }
}

#[derive(Clone)]
pub(crate) struct Run {
    pub(crate) engine: Rc<Engine>,
    pub(crate) io: Io,
}

impl Run {
    pub(crate) fn request_pull(&self) -> Promise {
        let run = self.clone();
        start(async move {
            run.engine.core.request_pull(&run).await?;
            Ok(JsValue::UNDEFINED)
        })
    }
    pub(crate) fn on_connected(&self) {
        // Initialization still owns the handshake. Start the drain now but
        // let it join that handshake asynchronously.
        let run = self.clone();
        drop(start(async move {
            run.engine.core.connected(&run).await?;
            Ok(JsValue::UNDEFINED)
        }));
    }
    pub(crate) fn stop(&self, all: bool) -> Result<(), JsValue> {
        self.engine.stop(self, all)
    }
}

impl sync_runtime::SessionHost<Socket> for Run {
    fn invalid(message: &'static str) -> JsValue {
        js_sys::Error::new(message).into()
    }
    fn cancel_history(&self) {
        self.io.cancel_history();
    }
    fn cancel_replica(&self) {
        self.io.cancel_replica();
    }
}

impl Control for Run {
    type Error = JsValue;
    fn armed(&self, t: Timer) -> bool {
        self.io.armed(name(t))
    }
    fn timer(&self, t: Timer, delay: Option<f64>) {
        self.io.timer(name(t), delay)
    }
    fn debounce(&self) -> Option<f64> {
        self.io.debounce()
    }
    fn delays(&self) -> (Option<f64>, Option<f64>) {
        (self.io.retry_base(), self.io.retry_max())
    }
    fn defer(&self) -> bool {
        self.io.defer()
    }
    fn scheduled(&self, deferred: bool) -> Result<(), JsValue> {
        self.io.notify(deferred)
    }
    fn idle(&self) -> Result<(), JsValue> {
        self.io.idle()
    }
    fn polling(&self) -> bool {
        self.io.polling()
    }
    fn ready_to_poll(&self) -> bool {
        self.io.poll_ready()
    }
    async fn scan(&self) -> Result<scheduler::lifecycle::Changes, JsValue> {
        let result = self.runtime().reconcile()?.await?;
        Ok(scheduler::lifecycle::Changes {
            files_queued_for_upsert: result.files_queued_for_upsert,
            files_queued_for_delete: result.files_queued_for_delete,
        })
    }
    fn changed(&self) {
        self.io.poll_changed()
    }
    fn scan_error(&self, error: JsValue) {
        self.io.scan_error(error)
    }
}

impl Run {
    pub(crate) fn runtime(&self) -> RuntimeContext {
        RuntimeContext {
            engine: self.engine.clone(),
            host: self.io.clone().into(),
        }
    }

    pub(crate) async fn pull_session(
        &self,
        session: &Socket,
        mode: operations::PullMode,
    ) -> Result<(), JsValue> {
        let runtime = self.runtime();
        runtime
            .activity("pull", async |report| {
                let state = runtime.state()?;
                let open = self.io.prepare_pull(session, report)?;
                self.engine
                    .core
                    .pull(&runtime, state, mode, || {
                        open_pull(&open, &self.engine.selection)
                    })
                    .await
                    .map(drop)
            })
            .await
    }
}

impl Driver for Run {
    type Session = Socket;
    async fn connect(&self) -> Result<Option<Socket>, JsValue> {
        self.engine.links.ensure(&self.engine.core, self).await?;
        Ok(self.engine.links.session())
    }
    async fn pull(&self, session: &Socket) -> Result<(), JsValue> {
        self.pull_session(session, operations::PullMode::Scheduled)
            .await
    }
    async fn push(
        &self,
        session: &Socket,
        run: u64,
        priority: Vec<String>,
    ) -> Result<PushResult, JsValue> {
        let runtime = self.runtime();
        runtime
            .activity("push", async |report| {
                let state = runtime.state()?;
                self.io
                    .prepare_push(session, report)?
                    .execute(&runtime, &state, priority, || {
                        Ok(self.engine.core.schedule.borrow().should_yield_push(run))
                    })
                    .await
            })
            .await
    }
    async fn quota(&self, run: u64) -> Result<(), JsValue> {
        let result = self.io.quota().await;
        if self.engine.core.schedule.borrow().is_current(run) {
            self.stop(true)?;
            self.io.stop_quota()?;
        }
        result.map(drop)
    }
    async fn base(&self, id: &str) -> Result<Option<u64>, JsValue> {
        let pending: Option<sync_runtime::mutation::Pending> = self
            .io
            .tables()?
            .query(sync_runtime::store::Query::Dirty(id.into()))
            .await?;
        Ok(pending.map(|pending| pending.base_revision))
    }
    async fn deferred(&self, id: &str) -> Result<bool, JsValue> {
        decode(self.io.deferred(id).await?)
    }
    async fn recover(&self, session: &Socket, ids: Vec<String>) -> Result<(), JsValue> {
        let runtime = self.runtime();
        runtime
            .activity("pull", async |report| {
                let state = runtime.state()?;
                let open = self.io.prepare_pull(session, report)?;
                self.engine
                    .core
                    .recover_entries(&runtime, state, ids, || {
                        open_pull(&open, &self.engine.selection)
                    })
                    .await
            })
            .await
    }
    fn stale(&self) -> JsValue {
        self.io.stale()
    }
}
impl scheduler::Runtime for Run {
    fn terminal(&self, error: &JsValue) -> Result<bool, JsValue> {
        self.stops(error)
    }
    fn priority(&self, error: &JsValue) -> Result<Option<Vec<String>>, JsValue> {
        decode(self.io.priority(error)?)
    }
    fn report(&self, error: &JsValue) -> Result<(), JsValue> {
        self.report_with(error, sync_runtime::scheduler::errors::report_sync)
    }
    fn retry(&self, retry: scheduler::Retry) -> Result<(), JsValue> {
        self.io.retry_scheduled(encode(&retry)?)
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
        let io = match self.platform.borrow().as_ref() {
            Some(Platform::Session(io)) => io.clone(),
            Some(Platform::Local(_)) => {
                return Err(js_sys::Error::new("A session host is required.").into());
            }
            None => return Err(js_sys::Error::new("Sync runtime is disposed.").into()),
        };
        Ok(Run {
            engine: self.engine.clone(),
            io,
        })
    }
}

#[wasm_bindgen]
impl SyncRuntime {
    pub fn active(&self) -> bool {
        self.engine.core.schedule.borrow().active()
    }
    #[wasm_bindgen(js_name=hasInFlightSyncWork)]
    pub fn sync_busy(&self) -> bool {
        self.engine.core.local.busy()
            || self.engine.core.sync_busy()
            || self.run().is_ok_and(|r| r.armed(Timer::Push))
    }
    #[wasm_bindgen(js_name=refreshHiddenFolderReconcileTimer)]
    pub fn refresh_polling(&self) -> Result<(), JsValue> {
        self.engine.core.refresh_polling(&self.run()?);
        Ok(())
    }
    #[wasm_bindgen(js_name=startAutoSync, unchecked_return_type="Promise<boolean>")]
    pub fn start(&self) -> Promise {
        self.session_promise(async |run| Ok(run.engine.start(&run).await?.into()))
    }
    #[wasm_bindgen(js_name=stopAutoSync)]
    pub fn stop(&self, scope: Option<StopScope>) -> Result<(), JsValue> {
        if self.disposed() {
            return Ok(());
        }
        self.run()?
            .stop(scope.and_then(|s| s.as_string()).as_deref() != Some("auto-sync"))
    }
    #[wasm_bindgen(js_name=notifyLocalChange)]
    pub fn notify_local(&self) -> Result<(), JsValue> {
        if self.disposed() {
            return Ok(());
        }
        let run = self.run()?;
        run.io.local_queued()?;
        self.engine.core.notify_local(&run)
    }

    #[wasm_bindgen(js_name=flushDebouncedPushAndWaitForInFlight, unchecked_return_type="Promise<void>")]
    pub fn flush_and_wait(&self) -> Promise {
        if self.platform.borrow().is_none() {
            return Promise::resolve(&JsValue::UNDEFINED);
        }
        self.session_promise(async |run| {
            run.engine.core.flush_and_wait(&run).await?;
            Ok(JsValue::UNDEFINED)
        })
    }
    #[wasm_bindgen(js_name=flushPush)]
    pub fn flush_push(&self) -> Result<(), JsValue> {
        if self.disposed() {
            return Ok(());
        }
        self.engine.core.flush_push(&self.run()?)
    }
    #[wasm_bindgen(js_name=syncNow,unchecked_return_type="Promise<boolean>")]
    pub fn sync_now(&self) -> Promise {
        self.session_promise(async |run| Ok(run.engine.core.sync_now(&run).await?.into()))
    }
    #[wasm_bindgen(js_name=waitSync,unchecked_return_type="Promise<void>")]
    pub fn wait_sync(&self) -> Result<Promise, JsValue> {
        if self.platform.borrow().is_none() {
            // Shutdown releases the host only after the drain queue is empty.
            return Ok(Promise::resolve(&JsValue::UNDEFINED));
        }
        let r = self.run()?;
        Ok(start(async move {
            r.engine.core.wait_sync(&r).await?;
            Ok(JsValue::UNDEFINED)
        }))
    }
    #[wasm_bindgen(js_name=requestPull,unchecked_return_type="Promise<void>")]
    pub fn request_pull(&self) -> Result<Promise, JsValue> {
        Ok(self.run()?.request_pull())
    }
    #[wasm_bindgen(unchecked_return_type = "Promise<void>")]
    pub fn tick(
        &self,
        #[wasm_bindgen(unchecked_param_type = "import('./scheduler/contracts').Timer")]
        timer: JsValue,
    ) -> Result<Promise, JsValue> {
        let timer = decode(timer)?;
        let r = self.run()?;
        Ok(start(async move {
            r.engine.tick(&r, timer).await?;
            Ok(JsValue::UNDEFINED)
        }))
    }
}
