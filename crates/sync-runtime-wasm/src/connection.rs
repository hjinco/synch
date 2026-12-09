use sync_runtime::diagnostics::activity::Kind as ActivityKind;
mod isolated;
use crate::scheduler::Run;
use crate::{local::decode, operations::SyncRuntime};
pub(crate) use isolated::Lifetimes;
use js_sys::Promise;
use std::rc::Rc;
use sync_runtime::scheduler::connection::{self, Change};
use sync_runtime::scheduler::errors::{self, Kind, Stopped};
use sync_runtime::scheduler::{Control, Timer};
use wasm_bindgen::prelude::*;
use wasm_bindgen_futures::future_to_promise;

#[wasm_bindgen]
extern "C" {
    #[derive(Clone)]
    #[wasm_bindgen(typescript_type = "import('./runtime/host').RuntimeHost")]
    pub type Io;
    #[wasm_bindgen(method, catch, js_name=getSyncToken)]
    async fn token(this: &crate::app::App) -> Result<JsValue, JsValue>;
    #[wasm_bindgen(method,catch,js_name=open)]
    async fn open_session(
        this: &Io,
        token: JsValue,
        cursor: f64,
    ) -> Result<crate::realtime::Io, JsValue>;
    #[wasm_bindgen(method,catch,js_name=unavailableClose)]
    fn unavailable_close(
        this: &Io,
        code: u16,
        reason: &str,
        vault: &JsValue,
    ) -> Result<JsValue, JsValue>;
    type AbortController;
    #[wasm_bindgen(constructor)]
    fn new() -> AbortController;
    #[wasm_bindgen(method)]
    fn abort(this: &AbortController);
    #[wasm_bindgen(method, getter)]
    fn signal(this: &AbortController) -> Signal;
    pub type Signal;
    #[wasm_bindgen(method)]
    fn mismatch(this: &Io, message: &str) -> JsValue;
    #[wasm_bindgen(method, catch, js_name = errorFacts)]
    fn error_facts(this: &Io, error: &JsValue) -> Result<JsValue, JsValue>;
    #[wasm_bindgen(method, getter)]
    fn base(this: &Io) -> Option<f64>;
    #[wasm_bindgen(method, getter)]
    fn max(this: &Io) -> Option<f64>;
    #[wasm_bindgen(method, catch)]
    pub(crate) fn storage(this: &Io, socket: &JsValue) -> Result<(), JsValue>;
}

pub(crate) use crate::realtime::RealtimeSession as Socket;

pub(crate) enum Events {
    Auto {
        run: Run,
        epoch: u64,
        vault: JsValue,
    },
    Isolated(Rc<connection::Events<Socket>>),
}

impl Events {
    fn active(&self) -> Option<&Run> {
        match self {
            Self::Auto { run, epoch, .. }
                if run.engine.links.epoch() == *epoch
                    && run.engine.core.schedule.borrow().active() =>
            {
                Some(run)
            }
            _ => None,
        }
    }
    pub(crate) fn with_active(
        &self,
        f: impl FnOnce(&Run) -> Result<(), JsValue>,
    ) -> Result<(), JsValue> {
        self.active().map_or(Ok(()), f)
    }
    pub(crate) fn error(&self, error: &JsValue) -> Result<(), JsValue> {
        if let Self::Isolated(events) = self {
            events.fail(error.clone());
        }
        self.with_active(|run| errors::realtime_error(run, error))
    }
    pub(crate) fn closed(
        &self,
        code: u16,
        reason: &str,
        fault: Option<&JsValue>,
    ) -> Result<(), JsValue> {
        if let Some(run) = self.active()
            && let Self::Auto { vault, .. } = self
        {
            let unavailable = run.io.unavailable_close(code, reason, vault)?;
            let error = if unavailable.is_null() || unavailable.is_undefined() {
                fault
            } else {
                Some(&unavailable)
            };
            run.engine.links.closed(&run.engine.core, run, error)?;
        }
        Ok(())
    }
    pub(crate) fn policy(&self, status: &sync_runtime::realtime::Storage) -> Result<(), JsValue> {
        if let Some(run) = self.active()
            && run.engine.links.watching_storage()
        {
            run.io.storage(&crate::local::encode(status)?)?;
        }
        // The storage callback can stop or replace this connection.
        if let Some(run) = self.active().cloned() {
            drop(start(async move {
                run.engine.apply_policy(&run).await?;
                Ok(JsValue::UNDEFINED)
            }));
        }
        Ok(())
    }
}

impl Io {
    async fn open(
        &self,
        token: JsValue,
        cursor: f64,
        signal: &Signal,
        events: Events,
    ) -> Result<Socket, JsValue> {
        let io = self.open_session(token, cursor).await?;
        Socket::open(io, events, signal, cursor).await
    }
}

impl errors::FailureHost<JsValue> for Run {
    fn classify(&self, error: &JsValue) -> Result<Option<Kind>, JsValue> {
        Ok(decode::<errors::ErrorFacts>(self.io.error_facts(error)?)?.classify())
    }
    fn stop_active(&self) -> Result<bool, JsValue> {
        self.engine.stop_if_active(self)
    }
    fn surface(&self, error: &JsValue) -> Result<(), JsValue> {
        self.app.error(error, "auto_sync")
    }
    fn stopped(&self, stop: Stopped<'_, JsValue>) -> Result<(), JsValue> {
        let reason = js_sys::Object::new();
        let (name, error) = match stop {
            Stopped::Error(stop, error) => (stop.name(), Some(error)),
            Stopped::Quota => ("storage_quota_exceeded", None),
        };
        js_sys::Reflect::set(&reason, &"type".into(), &name.into())?;
        if let Some(error) = error {
            js_sys::Reflect::set(&reason, &"error".into(), error)?;
        }
        self.app.send(self.app.terminal_stop(), &reason)
    }
    fn unavailable(&self, error: &JsValue) -> Result<(), JsValue> {
        self.app.send(self.app.unavailable(), error)
    }
}

pub(crate) struct Credentials {
    store: crate::operations::Store,
    token: JsValue,
    signal: Signal,
    connection_epoch: u64,
    epoch: u64,
}

impl connection::Host for Run {
    type Error = JsValue;
    type Socket = Socket;
    type Credentials = Credentials;
    async fn credentials(&self) -> Result<Credentials, JsValue> {
        Ok(Credentials {
            store: self.store()?,
            epoch: self.engine.core.store_epoch(),
            signal: self.connections.signal(),
            connection_epoch: self.engine.links.epoch(),
            token: self.app.token().await?,
        })
    }
    async fn cursor(&self, auth: &Credentials) -> Result<u64, JsValue> {
        self.check_store_for(auth.epoch, "connection")?;
        auth.store.cursor().await
    }
    async fn open(&self, auth: Credentials, cursor: u64) -> Result<Socket, JsValue> {
        self.check_store_for(auth.epoch, "connection")?;
        let socket = self
            .io
            .open(
                auth.token.clone(),
                cursor as f64,
                &auth.signal,
                Events::Auto {
                    run: self.clone(),
                    epoch: auth.connection_epoch,
                    vault: js_sys::Reflect::get(&auth.token, &"vaultId".into())?,
                },
            )
            .await?;
        if let Err(error) = self.check_store_for(auth.epoch, "connection") {
            socket.close()?;
            return Err(error);
        }
        Ok(socket)
    }
    fn abort(&self) {
        self.connections.cancel_auto()
    }
    fn mismatch(&self, message: &str) -> JsValue {
        self.io.mismatch(message)
    }
    fn state(&self, name: &str) -> Result<(), JsValue> {
        self.publish(
            sync_runtime::scheduler::status::Notice::ConnectionStateChanged { state: name },
        )
    }
    fn retrying(&self) -> bool {
        self.armed(Timer::Reconnect)
    }
    fn delays(&self) -> (f64, f64) {
        (
            self.io.base().unwrap_or(3_000.),
            self.io.max().unwrap_or(30_000.),
        )
    }
    fn retry(&self, delay: f64) {
        self.timer(Timer::Reconnect, Some(delay))
    }
    fn cancel_retry(&self) {
        self.timer(Timer::Reconnect, None)
    }
    fn storage(&self, socket: Option<&Socket>) -> Result<(), JsValue> {
        self.io.storage(
            &socket
                .map(Socket::status)
                .transpose()?
                .unwrap_or(JsValue::NULL),
        )
    }
    fn availability(&self, enabled: bool) -> Result<(), JsValue> {
        self.app.send(self.app.availability(), &enabled.into())
    }
    fn reset_presence(&self) -> Result<(), JsValue> {
        self.app.signal(self.app.reset_presence())
    }
    async fn unblock(&self, socket: &Socket) -> Result<bool, JsValue> {
        self.activity(ActivityKind::Local, async |_| {
            let store = self.store()?;
            let state = self.state()?;
            let owners = self.io.owners(&store);
            let count = sync_runtime::push::blocked::unblock(
                &state,
                &owners,
                store.unchecked_ref::<crate::store::Tables>(),
                socket.file_limit(),
            )
            .await
            .map_err(|error| error.0)?;
            if count > 0 {
                self.app.notify_blocked()?;
            }
            Ok(count > 0)
        })
        .await
    }
    async fn newly_included(&self) -> Result<bool, JsValue> {
        if self.engine.core.pending_config(self)? {
            return Ok(true);
        }
        let Some(store) = self.engine.store() else {
            return Ok(false);
        };
        let policy = crate::rules::Policy::new(self, store.deferred_files().is_some());
        sync_runtime::pull::has_newly_included_files(&crate::pull::Selection::new(
            policy,
            store,
            (),
        ))
        .await
    }
    fn scheduled(&self) -> Result<(), JsValue> {
        self.engine.core.scheduled(self)
    }
    fn ready(&self) -> Result<(), JsValue> {
        self.on_connected();
        Ok(())
    }
}

// Reserve the socket and publish the attempt before returning to JS. In
// particular, stop/start in the same turn must invalidate the first token.
pub(crate) fn start(work: impl Future<Output = Result<JsValue, JsValue>> + 'static) -> Promise {
    use std::task::{Context, Poll, Waker};
    let mut work = Box::pin(work);
    match work.as_mut().poll(&mut Context::from_waker(Waker::noop())) {
        Poll::Ready(Ok(value)) => Promise::resolve(&value),
        Poll::Ready(Err(error)) => Promise::reject(&error),
        Poll::Pending => future_to_promise(work),
    }
}

#[wasm_bindgen]
impl SyncRuntime {
    #[wasm_bindgen(js_name=resumeAutoSyncConnection,unchecked_return_type="Promise<void>")]
    pub fn resume_connection(&self) -> Promise {
        if self.disposed() {
            return Promise::resolve(&JsValue::UNDEFINED);
        }
        self.session_promise(async move |run| {
            run.engine.resume(&run).await?;
            Ok(JsValue::UNDEFINED)
        })
    }
    #[wasm_bindgen(js_name=setStorageStatusWatching)]
    pub fn watch_storage(&self, enabled: bool) -> Result<(), JsValue> {
        self.engine
            .links
            .change(&self.run()?, Change::Storage(enabled))
    }
    #[wasm_bindgen(js_name=setPresenceWatching)]
    pub fn watch_presence(&self, enabled: bool) -> Result<(), JsValue> {
        self.engine
            .links
            .change(&self.run()?, Change::Watching(enabled))
    }
    #[wasm_bindgen(js_name=setPresenceWatchEntryIds)]
    pub fn presence_entries(&self, ids: Vec<String>) -> Result<(), JsValue> {
        self.engine.links.change(&self.run()?, Change::Entries(ids))
    }
    #[wasm_bindgen(js_name=updatePresence)]
    pub fn publish_presence(
        &self,
        id: String,
        #[wasm_bindgen(unchecked_param_type = "import('./realtime-contracts').PresenceSelection")]
        selection: JsValue,
    ) -> Result<(), JsValue> {
        self.engine
            .links
            .change(&self.run()?, Change::Publish(id, selection))
    }
    #[wasm_bindgen(js_name=clearPresence)]
    pub fn clear_presence(&self) -> Result<(), JsValue> {
        self.engine.links.change(&self.run()?, Change::Clear)
    }
}

#[wasm_bindgen(js_name = isServerPause)]
pub fn is_server_pause(code: Option<String>, api_message: Option<String>) -> bool {
    errors::server_pause(code.as_deref(), api_message.as_deref())
}
