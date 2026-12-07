mod isolated;
use crate::{
    local::{decode, encode},
    operations::Operations,
};
use js_sys::Promise;
use sync_runtime::scheduler::connection::{self, Change};
use wasm_bindgen::prelude::*;
use wasm_bindgen_futures::future_to_promise;

#[wasm_bindgen]
extern "C" {
    #[derive(Clone)]
    #[wasm_bindgen(typescript_type = "import('../realtime-contracts').SyncRealtimeSession")]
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

    #[wasm_bindgen(typescript_type = "import('./scheduler-ports').ConnectionIO")]
    pub type Io;
    #[wasm_bindgen(method, catch)]
    async fn credentials(this: &Io) -> Result<JsValue, JsValue>;
    #[wasm_bindgen(method,catch,js_name=cursor)]
    async fn local_cursor(this: &Io, auth: &JsValue) -> Result<JsValue, JsValue>;
    #[wasm_bindgen(method, catch)]
    async fn open(this: &Io, auth: JsValue, cursor: f64) -> Result<Socket, JsValue>;
    #[wasm_bindgen(method)]
    fn abort(this: &Io);
    #[wasm_bindgen(method)]
    fn mismatch(this: &Io, message: &str) -> JsValue;
    #[wasm_bindgen(method, catch)]
    fn terminal(this: &Io, error: &JsValue) -> Result<bool, JsValue>;
    #[wasm_bindgen(method, catch)]
    fn report(this: &Io, error: &JsValue) -> Result<(), JsValue>;
    #[wasm_bindgen(method, catch)]
    fn state(this: &Io, state: &str) -> Result<(), JsValue>;
    #[wasm_bindgen(method)]
    fn retrying(this: &Io) -> bool;
    #[wasm_bindgen(method, getter)]
    fn base(this: &Io) -> f64;
    #[wasm_bindgen(method, getter)]
    fn max(this: &Io) -> f64;
    #[wasm_bindgen(method)]
    fn retry(this: &Io, delay: f64);
    #[wasm_bindgen(method,js_name=cancelRetry)]
    fn cancel_retry(this: &Io);
    #[wasm_bindgen(method, catch)]
    fn storage(this: &Io, socket: &JsValue) -> Result<(), JsValue>;
    #[wasm_bindgen(method, catch)]
    fn availability(this: &Io, enabled: bool) -> Result<(), JsValue>;
    #[wasm_bindgen(method,catch,js_name=resetPresence)]
    fn reset_presence(this: &Io) -> Result<(), JsValue>;
    #[wasm_bindgen(method, catch)]
    async fn unblock(this: &Io, socket: &Socket) -> Result<JsValue, JsValue>;
    #[wasm_bindgen(method,catch,js_name=newlyIncluded)]
    async fn newly_included(this: &Io) -> Result<JsValue, JsValue>;
    #[wasm_bindgen(method, catch)]
    fn scheduled(this: &Io) -> Result<(), JsValue>;
    #[wasm_bindgen(method, catch)]
    fn ready(this: &Io) -> Result<(), JsValue>;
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

impl connection::Host for Io {
    type Error = JsValue;
    type Socket = Socket;
    type Credentials = JsValue;
    async fn credentials(&self) -> Result<JsValue, JsValue> {
        self.credentials().await
    }
    async fn cursor(&self, auth: &JsValue) -> Result<u64, JsValue> {
        decode(self.local_cursor(auth).await?)
    }
    async fn open(&self, auth: JsValue, cursor: u64) -> Result<Socket, JsValue> {
        self.open(auth, cursor as f64).await
    }
    fn abort(&self) {
        self.abort()
    }
    fn mismatch(&self, message: &str) -> JsValue {
        self.mismatch(message)
    }
    fn terminal(&self, error: &JsValue) -> Result<bool, JsValue> {
        self.terminal(error)
    }
    fn report(&self, error: &JsValue) -> Result<(), JsValue> {
        self.report(error)
    }
    fn state(&self, name: &str) -> Result<(), JsValue> {
        self.state(name)
    }
    fn retrying(&self) -> bool {
        self.retrying()
    }
    fn delays(&self) -> (f64, f64) {
        (self.base(), self.max())
    }
    fn retry(&self, delay: f64) {
        self.retry(delay)
    }
    fn cancel_retry(&self) {
        self.cancel_retry()
    }
    fn storage(&self, socket: Option<&Socket>) -> Result<(), JsValue> {
        self.storage(socket.map(AsRef::as_ref).unwrap_or(&JsValue::NULL))
    }
    fn availability(&self, enabled: bool) -> Result<(), JsValue> {
        self.availability(enabled)
    }
    fn reset_presence(&self) -> Result<(), JsValue> {
        self.reset_presence()
    }
    async fn unblock(&self, socket: &Socket) -> Result<bool, JsValue> {
        decode(self.unblock(socket).await?)
    }
    async fn newly_included(&self) -> Result<bool, JsValue> {
        decode(self.newly_included().await?)
    }
    fn scheduled(&self) -> Result<(), JsValue> {
        self.scheduled()
    }
    fn ready(&self) -> Result<(), JsValue> {
        self.ready()
    }
}

// Reserve the socket and publish the attempt before returning to JS. In
// particular, stop/start in the same turn must invalidate the first token.
fn start(work: impl Future<Output = Result<JsValue, JsValue>> + 'static) -> Promise {
    use std::task::{Context, Poll, Waker};
    let mut work = Box::pin(work);
    match work.as_mut().poll(&mut Context::from_waker(Waker::noop())) {
        Poll::Ready(Ok(value)) => Promise::resolve(&value),
        Poll::Ready(Err(error)) => Promise::reject(&error),
        Poll::Pending => future_to_promise(work),
    }
}

#[wasm_bindgen]
impl Operations {
    #[wasm_bindgen(getter)]
    pub fn session(&self) -> Option<Socket> {
        self.links.session()
    }

    #[wasm_bindgen(unchecked_return_type = "Promise<void>")]
    pub fn connect(&self, io: Io) -> Promise {
        let (links, ops) = (self.links.clone(), self.core.clone());
        start(async move {
            links.ensure(&ops, &io).await?;
            Ok(JsValue::UNDEFINED)
        })
    }
    #[wasm_bindgen(js_name=resumeConnection,unchecked_return_type="Promise<void>")]
    pub fn resume_connection(&self, io: Io, replace: bool) -> Promise {
        let (links, ops) = (self.links.clone(), self.core.clone());
        start(async move {
            links.resume(&ops, &io, replace).await?;
            Ok(JsValue::UNDEFINED)
        })
    }
    #[wasm_bindgen(js_name=stopConnection)]
    pub fn stop_connection(&self, io: &Io) -> Result<(), JsValue> {
        self.links.stop(io)
    }
    pub fn disconnected(&self, io: &Io) -> Result<(), JsValue> {
        self.links.disconnected(&self.core, io)
    }
    #[wasm_bindgen(getter,js_name=watchingStorage)]
    pub fn watching_storage(&self) -> bool {
        self.links.watching_storage()
    }
    #[wasm_bindgen(js_name=applyPolicy,unchecked_return_type="Promise<boolean>")]
    pub fn apply_policy(&self, io: Io) -> Promise {
        let (links, ops) = (self.links.clone(), self.core.clone());
        start(
            self.core
                .track_session(async move { Ok(links.policy(&ops, &io).await?.into()) }),
        )
    }
    #[wasm_bindgen(js_name=watchStorage)]
    pub fn watch_storage(&self, io: &Io, enabled: bool) -> Result<(), JsValue> {
        self.links.change(io, Change::Storage(enabled))
    }
    #[wasm_bindgen(js_name=watchPresence)]
    pub fn watch_presence(&self, io: &Io, enabled: bool) -> Result<(), JsValue> {
        self.links.change(io, Change::Watching(enabled))
    }
    #[wasm_bindgen(js_name=presenceEntries)]
    pub fn presence_entries(&self, io: &Io, ids: Vec<String>) -> Result<(), JsValue> {
        self.links.change(io, Change::Entries(ids))
    }
    #[wasm_bindgen(js_name=presenceAvailable)]
    pub fn presence_available(&self, io: &Io, enabled: bool) -> Result<(), JsValue> {
        self.links.change(io, Change::Availability(enabled))
    }
    #[wasm_bindgen(js_name=publishPresence)]
    pub fn publish_presence(
        &self,
        io: &Io,
        id: String,
        #[wasm_bindgen(unchecked_param_type = "import('../realtime-contracts').PresenceSelection")]
        selection: JsValue,
    ) -> Result<(), JsValue> {
        self.links.change(io, Change::Publish(id, selection))
    }
    #[wasm_bindgen(js_name=clearPresence)]
    pub fn clear_presence(&self, io: &Io) -> Result<(), JsValue> {
        self.links.change(io, Change::Clear)
    }
}
