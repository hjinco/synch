use sync_runtime::diagnostics::activity::Kind as ActivityKind;
mod isolated;
use crate::scheduler::Run;
use crate::{
    local::{decode, encode},
    operations::SyncRuntime,
};
use isolated::IsolatedEvents;
pub(crate) use isolated::Lifetimes;
use js_sys::Promise;
use sync_runtime::scheduler::connection::{self, Change};
use sync_runtime::scheduler::errors::{self, Kind, Response, Stop};
use sync_runtime::scheduler::{Control, Timer};
use wasm_bindgen::prelude::*;
use wasm_bindgen_futures::future_to_promise;

#[wasm_bindgen]
extern "C" {
    #[derive(Clone)]
    #[wasm_bindgen(typescript_type = "import('./realtime-contracts').SyncRealtimeSession")]
    pub type Socket;
    #[wasm_bindgen(method,getter,js_name=serverCursor)]
    fn cursor(this: &Socket) -> JsValue;
    #[wasm_bindgen(method,getter,js_name=presenceSupported)]
    fn supported(this: &Socket) -> Option<bool>;
    #[wasm_bindgen(method, catch)]
    fn close(this: &Socket) -> Result<(), JsValue>;
    #[wasm_bindgen(method,catch,js_name=watchStorageStatus)]
    fn watch_storage(this: &Socket) -> Result<(), JsValue>;
    #[wasm_bindgen(method,catch,js_name=unwatchStorageStatus)]
    fn unwatch_storage(this: &Socket) -> Result<(), JsValue>;
    #[wasm_bindgen(method,catch,js_name=watchPresence)]
    fn watch_presence(this: &Socket, ids: JsValue) -> Result<(), JsValue>;
    #[wasm_bindgen(method,catch,js_name=unwatchPresence)]
    fn unwatch_presence(this: &Socket) -> Result<(), JsValue>;
    #[wasm_bindgen(method,catch,js_name=updatePresence)]
    fn update_presence(this: &Socket, id: &str, selection: &JsValue) -> Result<(), JsValue>;
    #[wasm_bindgen(method,catch,js_name=clearPresence)]
    fn clear_presence(this: &Socket) -> Result<(), JsValue>;

    #[derive(Clone)]
    #[wasm_bindgen(typescript_type = "import('./runtime/host').RuntimeHost")]
    pub type Io;
    #[wasm_bindgen(method, catch, js_name=getSyncToken)]
    async fn token(this: &crate::app::App) -> Result<JsValue, JsValue>;
    #[wasm_bindgen(method, catch)]
    async fn open(
        this: &Io,
        token: JsValue,
        cursor: f64,
        signal: &Signal,
        events: Option<IsolatedEvents>,
    ) -> Result<Socket, JsValue>;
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
    #[wasm_bindgen(method, getter, js_name=maxFileSizeBytes)]
    pub(crate) fn file_limit(this: &Socket) -> JsValue;
    #[wasm_bindgen(method, catch)]
    fn selection(this: &Io) -> Result<Option<crate::pull::Host>, JsValue>;
    #[wasm_bindgen(method, catch)]
    pub(crate) fn owners(
        this: &Io,
        store: &crate::operations::Store,
    ) -> Result<crate::coordinator::Io, JsValue>;

}

impl connection::Socket for Socket {
    type Error = JsValue;
    type Selection = JsValue;
    fn cursor(&self) -> Result<u64, JsValue> {
        decode(self.cursor())
    }
    fn supports_presence(&self) -> bool {
        self.supported() != Some(false)
    }
    fn close(&self) -> Result<(), JsValue> {
        self.close()
    }
    fn storage(&self, watch: bool) -> Result<(), JsValue> {
        if watch {
            self.watch_storage()
        } else {
            self.unwatch_storage()
        }
    }
    fn watch(&self, ids: Option<&[String]>) -> Result<(), JsValue> {
        match ids {
            Some(ids) => self.watch_presence(encode(ids)?),
            None => self.unwatch_presence(),
        }
    }
    fn publish(&self, update: Option<(&str, &JsValue)>) -> Result<(), JsValue> {
        match update {
            Some((id, selection)) => self.update_presence(id, selection),
            None => self.clear_presence(),
        }
    }
}

impl Run {
    fn terminate(&self, stop: Stop, error: &JsValue) -> Result<(), JsValue> {
        if !self.engine.core.schedule.borrow().active() {
            return Ok(());
        }
        self.stop(true)?;
        if stop.surfaces() {
            self.app.error(error, "auto_sync")?;
        }
        self.app
            .send(self.app.terminal_stop(), &reason(stop, error)?)?;
        if stop == Stop::Unavailable {
            self.app.send(self.app.unavailable(), error)?;
        }
        Ok(())
    }

    fn kind(&self, error: &JsValue) -> Result<Option<Kind>, JsValue> {
        decode(self.io.classify(error)?)
    }

    pub(crate) fn respond(&self, error: &JsValue, response: Response) -> Result<(), JsValue> {
        match response {
            Response::Stop(stop) => self.terminate(stop, error),
            Response::Ignore => Ok(()),
            Response::Surface => self.app.error(error, "auto_sync"),
        }
    }

    pub(crate) fn stops(&self, error: &JsValue) -> Result<bool, JsValue> {
        let Some(stop) = errors::terminal(self.kind(error)?) else {
            return Ok(false);
        };
        self.terminate(stop, error)?;
        Ok(true)
    }

    pub(crate) fn report_with(
        &self,
        error: &JsValue,
        policy: fn(Option<Kind>) -> Response,
    ) -> Result<(), JsValue> {
        self.respond(error, policy(self.kind(error)?))
    }
}

/// The terminal reason the host receives.
fn reason(stop: Stop, error: &JsValue) -> Result<JsValue, JsValue> {
    let reason = js_sys::Object::new();
    js_sys::Reflect::set(&reason, &"type".into(), &stop.name().into())?;
    js_sys::Reflect::set(&reason, &"error".into(), error)?;
    Ok(reason.into())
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
        decode(auth.store.cursor().await?)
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
    fn terminal(&self, error: &JsValue) -> Result<bool, JsValue> {
        self.stops(error)
    }
    fn report(&self, error: &JsValue) -> Result<(), JsValue> {
        self.report_with(error, errors::report)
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
        self.io
            .storage(socket.map(AsRef::as_ref).unwrap_or(&JsValue::NULL))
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
            let owners = self.io.owners(&store)?;
            let count = sync_runtime::push::blocked::unblock(
                &state,
                &owners,
                store.unchecked_ref::<crate::store::Tables>(),
                crate::push::exact(&socket.file_limit())?,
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
        let Some(host) = self.io.selection()? else {
            return Ok(false);
        };
        sync_runtime::pull::has_newly_included_files(&crate::pull::Selection::new(
            host,
            store,
            &self.engine.selection,
            (),
        )?)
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
    #[wasm_bindgen(unchecked_return_type = "Promise<void>")]
    pub fn connect(&self) -> Result<Promise, JsValue> {
        let run = self.run()?;
        Ok(start(async move {
            run.engine.links.ensure(&run.engine.core, &run).await?;
            Ok(JsValue::UNDEFINED)
        }))
    }
    #[wasm_bindgen(js_name=resumeAutoSyncConnection,unchecked_return_type="Promise<void>")]
    pub fn resume_connection(&self) -> Promise {
        self.resume(false)
    }
    #[wasm_bindgen(js_name=reconnectAutoSync)]
    pub fn reconnect(&self) {
        drop(self.resume(true));
    }
    pub fn closed(
        &self,
        #[wasm_bindgen(unchecked_param_type = "Error | undefined")] error: JsValue,
    ) -> Result<(), JsValue> {
        let run = self.run()?;
        if error.is_undefined() || !run.stops(&error)? {
            self.engine.links.disconnected(&self.engine.core, &run)?;
        }
        Ok(())
    }
    /// An error the realtime session raised.
    #[wasm_bindgen(js_name=realtimeError)]
    pub fn realtime_error(
        &self,
        #[wasm_bindgen(unchecked_param_type = "unknown")] error: JsValue,
    ) -> Result<(), JsValue> {
        self.run()?.report_with(&error, errors::realtime)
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

impl SyncRuntime {
    fn resume(&self, replace: bool) -> Promise {
        if self.disposed() {
            return Promise::resolve(&JsValue::UNDEFINED);
        }
        self.session_promise(async move |run| {
            run.engine.resume(&run, replace).await?;
            Ok(JsValue::UNDEFINED)
        })
    }
}
