use crate::{
    connection::{Io, Socket, start},
    local::{decode, encode},
    operations::Operations,
};
use crate::{
    operations::{Host as RuntimeHost, open_pull},
    push::PushWork,
};
use js_sys::{Function, Promise};
use std::rc::Rc;
use sync_runtime::{
    operations,
    scheduler::{
        self, Control, Driver, PushResult, Timer,
        connection::{Connections, Host},
    },
};
use wasm_bindgen::prelude::*;

#[wasm_bindgen]
extern "C" {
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
    #[wasm_bindgen(method, catch)]
    async fn scan(this: &Io) -> Result<JsValue, JsValue>;
    #[wasm_bindgen(method)]
    fn changed(this: &Io);
    #[wasm_bindgen(method,js_name=scanError)]
    fn scan_error(this: &Io, error: JsValue);
    #[wasm_bindgen(method, getter)]
    fn pipeline(this: &Io) -> Pipeline;
    pub type Pipeline;
    #[wasm_bindgen(method, getter)]
    fn host(this: &Pipeline) -> RuntimeHost;
    #[wasm_bindgen(method, catch)]
    fn begin(this: &Pipeline, kind: &str) -> Result<Activity, JsValue>;
    pub type Activity;
    #[wasm_bindgen(method, getter)]
    fn report(this: &Activity) -> Function;
    #[wasm_bindgen(method, catch)]
    async fn finish(this: &Activity) -> Result<(), JsValue>;
    #[wasm_bindgen(method,catch,js_name=preparePull)]
    fn prepare_pull(
        this: &Pipeline,
        socket: &Socket,
        report: Function,
    ) -> Result<Function, JsValue>;
    #[wasm_bindgen(method,catch,js_name=preparePush)]
    fn prepare_push(
        this: &Pipeline,
        socket: &Socket,
        report: Function,
    ) -> Result<PushWork, JsValue>;
    #[wasm_bindgen(method, catch)]
    async fn quota(this: &Io) -> Result<JsValue, JsValue>;
    #[wasm_bindgen(method,catch,js_name=stopQuota)]
    fn stop_quota(this: &Io) -> Result<(), JsValue>;
    #[wasm_bindgen(method,catch,js_name=revision)]
    async fn revision(this: &Io, id: &str) -> Result<JsValue, JsValue>;
    #[wasm_bindgen(method, catch)]
    async fn deferred(this: &Io, id: &str) -> Result<JsValue, JsValue>;
    #[wasm_bindgen(method)]
    fn stale(this: &Io) -> JsValue;
    #[wasm_bindgen(method, catch)]
    fn priority(this: &Io, error: &JsValue) -> Result<JsValue, JsValue>;
    #[wasm_bindgen(method,catch,js_name=reportSync)]
    fn report_sync(this: &Io, error: &JsValue) -> Result<(), JsValue>;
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
    pub(crate) core: Rc<operations::Operations>,
    state: Rc<std::cell::RefCell<Option<sync_runtime::coordinator::Coordinator>>>,
    pub(crate) links: Rc<Connections<Socket>>,
    pub(crate) io: Io,
}

impl Run {
    pub(crate) fn on_connected(&self) {
        // Initialization still owns the handshake. Start the drain now but
        // let it join that handshake asynchronously.
        let run = self.clone();
        drop(start(async move {
            run.core.connected(&run).await?;
            Ok(JsValue::UNDEFINED)
        }));
    }
    pub(crate) fn close(&self) -> Result<(), JsValue> {
        self.io.cancel_replica();
        self.stop(true)
    }
    pub(crate) fn stop(&self, all: bool) -> Result<(), JsValue> {
        self.core.stop_sync(self);
        if all {
            self.io.cancel_history();
        }
        self.links.stop(self)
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
        decode(self.io.scan().await?)
    }
    fn changed(&self) {
        self.io.changed()
    }
    fn scan_error(&self, error: JsValue) {
        self.io.scan_error(error)
    }
}

impl Run {
    // Capture the store's shared coordinator before opening the operation.
    // A later store switch must not redirect an in-flight batch to a new queue.
    fn state(&self) -> Result<sync_runtime::coordinator::Coordinator, JsValue> {
        self.state
            .borrow()
            .clone()
            .ok_or_else(|| js_sys::Error::new("Sync store is not initialized.").into())
    }

    async fn activity<T>(
        &self,
        kind: &str,
        work: impl AsyncFnOnce(&Pipeline, Function) -> Result<T, JsValue>,
    ) -> Result<T, JsValue> {
        let pipeline = self.io.pipeline();
        let activity = pipeline.begin(kind)?;
        let result = work(&pipeline, activity.report()).await;
        activity.finish().await?;
        result
    }

    pub(crate) async fn pull_session(
        &self,
        session: &Socket,
        mode: operations::PullMode,
    ) -> Result<(), JsValue> {
        self.activity("pull", async |p, report| {
            let state = self.state()?;
            let open = p.prepare_pull(session, report)?;
            self.core
                .pull(&p.host(), state, mode, || open_pull(&open))
                .await
                .map(drop)
        })
        .await
    }
}

impl Driver for Run {
    type Session = Socket;
    async fn connect(&self) -> Result<Option<Socket>, JsValue> {
        self.links.ensure(&self.core, self).await?;
        Ok(self.links.session())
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
        self.activity("push", async |p, report| {
            let state = self.state()?;
            p.prepare_push(session, report)?
                .execute(&self.core, &p.host(), &state, priority, || {
                    Ok(self.core.schedule.borrow().should_yield_push(run))
                })
                .await
        })
        .await
    }
    async fn quota(&self, run: u64) -> Result<(), JsValue> {
        let result = self.io.quota().await;
        if self.core.schedule.borrow().is_current(run) {
            self.stop(true)?;
            self.io.stop_quota()?;
        }
        result.map(drop)
    }
    async fn base(&self, id: &str) -> Result<Option<u64>, JsValue> {
        decode(self.io.revision(id).await?)
    }
    async fn deferred(&self, id: &str) -> Result<bool, JsValue> {
        decode(self.io.deferred(id).await?)
    }
    async fn recover(&self, session: &Socket, ids: Vec<String>) -> Result<(), JsValue> {
        self.activity("pull", async |p, report| {
            let state = self.state()?;
            let open = p.prepare_pull(session, report)?;
            self.core
                .recover_entries(&p.host(), state, ids, || open_pull(&open))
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
        Host::terminal(self, error)
    }
    fn priority(&self, error: &JsValue) -> Result<Option<Vec<String>>, JsValue> {
        decode(self.io.priority(error)?)
    }
    fn report(&self, error: &JsValue) -> Result<(), JsValue> {
        self.io.report_sync(error)
    }
    fn retry(&self, retry: scheduler::Retry) -> Result<(), JsValue> {
        self.io.retry_scheduled(encode(&retry)?)
    }
}

impl Operations {
    pub(crate) fn run(&self, io: Io) -> Run {
        Run {
            core: self.core.clone(),
            state: self.state.clone(),
            links: self.links.clone(),
            io,
        }
    }
}

#[wasm_bindgen]
impl Operations {
    #[wasm_bindgen(js_name=pullHistory,unchecked_return_type="Promise<void>")]
    pub fn pull_history(&self, io: Io, session: Socket) -> Promise {
        let run = self.run(io);
        start(async move {
            run.pull_session(&session, operations::PullMode::History)
                .await?;
            Ok(JsValue::UNDEFINED)
        })
    }
    pub fn active(&self) -> bool {
        self.core.schedule.borrow().active()
    }
    #[wasm_bindgen(js_name=syncBusy)]
    pub fn sync_busy(&self, io: &Io) -> bool {
        self.core.sync_busy() || io.armed(name(Timer::Push))
    }
    #[wasm_bindgen(js_name=refreshPolling)]
    pub fn refresh_polling(&self, io: Io) {
        self.core.refresh_polling(&self.run(io))
    }
    #[wasm_bindgen(unchecked_return_type = "Promise<boolean>")]
    pub fn start(&self, io: Io) -> Promise {
        let run = self.run(io);
        start(async move {
            let started = run
                .core
                .schedule
                .borrow_mut()
                .start()
                .map_err(js_sys::Error::new)?;
            if started {
                run.links.ensure(&run.core, &run).await?;
            }
            run.core.refresh_polling(&run);
            Ok(started.into())
        })
    }
    pub fn stop(&self, io: Io, all: bool) -> Result<(), JsValue> {
        self.run(io).stop(all)
    }
    #[wasm_bindgen(js_name=notifyLocal)]
    pub fn notify_local(&self, io: Io) -> Result<(), JsValue> {
        self.core.notify_local(&self.run(io))
    }
    #[wasm_bindgen(js_name=flushPush)]
    pub fn flush_push(&self, io: Io) -> Result<(), JsValue> {
        self.core.flush_push(&self.run(io))
    }
    #[wasm_bindgen(js_name=syncNow,unchecked_return_type="Promise<boolean>")]
    pub fn sync_now(&self, io: Io) -> Promise {
        let r = self.run(io);
        start(async move { Ok(r.core.sync_now(&r).await?.into()) })
    }
    #[wasm_bindgen(js_name=waitSync,unchecked_return_type="Promise<void>")]
    pub fn wait_sync(&self, io: Io) -> Promise {
        let r = self.run(io);
        start(async move {
            r.core.wait_sync(&r).await?;
            Ok(JsValue::UNDEFINED)
        })
    }
    #[wasm_bindgen(js_name=requestPull,unchecked_return_type="Promise<void>")]
    pub fn request_pull(&self, io: Io) -> Promise {
        let r = self.run(io);
        start(async move {
            r.core.request_pull(&r).await?;
            Ok(JsValue::UNDEFINED)
        })
    }
    #[wasm_bindgen(unchecked_return_type = "Promise<void>")]
    pub fn tick(
        &self,
        io: Io,
        #[wasm_bindgen(unchecked_param_type = "import('./scheduler-ports').Timer")] timer: JsValue,
    ) -> Result<Promise, JsValue> {
        let timer = decode(timer)?;
        let r = self.run(io);
        Ok(start(async move {
            match timer {
                Timer::Push => r.core.push_due(&r).await?,
                Timer::SyncRetry => r.core.retry_due(&r).await?,
                Timer::Reconnect => r.links.ensure(&r.core, &r).await?,
                Timer::Poll => r.core.track_session(r.core.poll_sources(&r)).await,
            }
            Ok(JsValue::UNDEFINED)
        }))
    }
}
