use sync_runtime::diagnostics::activity::Kind as ActivityKind;
mod isolated;
use crate::scheduler::Run;
use crate::{local::decode, operations::SyncRuntime};
use isolated::IsolatedEvents;
pub(crate) use isolated::Lifetimes;
use js_sys::Promise;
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
        signal: &Signal,
        events: Option<IsolatedEvents>,
    ) -> Result<JsValue, JsValue>;
    type AbortController;
    #[wasm_bindgen(constructor)]
    fn new() -> AbortController;
    #[wasm_bindgen(method)]
    fn abort(this: &AbortController);
    #[wasm_bindgen(method, getter)]
    fn signal(this: &AbortController) -> Signal;
    type Signal;
    #[wasm_bindgen(method)]
    fn mismatch(this: &Io, message: &str) -> JsValue;
    /// The host's classification of `error`, or undefined.
    #[wasm_bindgen(method, catch)]
    fn classify(this: &Io, error: &JsValue) -> Result<JsValue, JsValue>;
    #[wasm_bindgen(method, getter)]
    fn base(this: &Io) -> Option<f64>;
    #[wasm_bindgen(method, getter)]
    fn max(this: &Io) -> Option<f64>;
    #[wasm_bindgen(method, catch)]
    fn storage(this: &Io, socket: &JsValue) -> Result<(), JsValue>;
}

pub(crate) use crate::realtime::RealtimeSession as Socket;

impl Io {
    async fn open(
        &self,
        token: JsValue,
        cursor: f64,
        signal: &Signal,
        events: Option<IsolatedEvents>,
    ) -> Result<Socket, JsValue> {
        use wasm_bindgen::convert::TryFromJsValue;
        Socket::try_from_js_value(self.open_session(token, cursor, signal, events).await?)
            .map_err(|_| js_sys::Error::new("Expected a realtime session").into())
    }
}

impl errors::FailureHost<JsValue> for Run {
    fn classify(&self, error: &JsValue) -> Result<Option<Kind>, JsValue> {
        decode(self.io.classify(error)?)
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
            .open(auth.token, cursor as f64, &auth.signal, None)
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
                self.app.signal(self.app.blocked_changed())?;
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
    pub fn closed(
        &self,
        #[wasm_bindgen(unchecked_param_type = "Error | undefined")] error: JsValue,
    ) -> Result<(), JsValue> {
        let run = self.run()?;
        self.engine.links.closed(
            &self.engine.core,
            &run,
            (!error.is_undefined()).then_some(&error),
        )
    }
    /// An error the realtime session raised.
    #[wasm_bindgen(js_name=realtimeError)]
    pub fn realtime_error(
        &self,
        #[wasm_bindgen(unchecked_param_type = "unknown")] error: JsValue,
    ) -> Result<(), JsValue> {
        errors::realtime_error(&self.run()?, &error)
    }
    #[wasm_bindgen(getter,js_name=watchingStorage)]
    pub fn watching_storage(&self) -> bool {
        self.engine.links.watching_storage()
    }
    #[wasm_bindgen(js_name=applyPolicy,unchecked_return_type="Promise<void>")]
    pub fn apply_policy(&self) -> Result<Promise, JsValue> {
        let run = self.run()?;
        Ok(start(async move {
            run.engine.apply_policy(&run).await?;
            Ok(JsValue::UNDEFINED)
        }))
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
    #[wasm_bindgen(js_name=presenceAvailable)]
    pub fn presence_available(&self, enabled: bool) -> Result<(), JsValue> {
        self.engine
            .links
            .change(&self.run()?, Change::Availability(enabled))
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
