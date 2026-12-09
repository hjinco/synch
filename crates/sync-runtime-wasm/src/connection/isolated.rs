use super::{AbortController, Run, Signal, Socket, SyncRuntime};
use crate::operations::Store;
use js_sys::{Error, Promise};
use std::{cell::RefCell, rc::Rc};
use sync_runtime::realtime::Request as SocketRequest;
use sync_runtime::{
    Replica,
    diagnostics::activity::Kind,
    pull::Options,
    scheduler::connection::{Events, Isolated, IsolatedSessions},
};
use wasm_bindgen::prelude::*;
use wasm_bindgen_futures::future_to_promise;

impl Default for AbortController {
    fn default() -> Self {
        Self::new()
    }
}

#[derive(Default)]
struct Lifetime {
    controller: AbortController,
    sessions: IsolatedSessions<Socket>,
}

impl Lifetime {
    fn cancel(&self) {
        self.sessions.cancel();
        self.controller.abort();
    }
}

#[derive(Default)]
pub(crate) struct Lifetimes {
    auto: RefCell<AbortController>,
    history: RefCell<Rc<Lifetime>>,
    replica: Rc<Lifetime>,
}

impl Lifetimes {
    pub(super) fn signal(&self) -> Signal {
        self.auto.borrow().signal()
    }
    // Publish the replacement before abort dispatches synchronous callbacks.
    pub(super) fn cancel_auto(&self) {
        self.auto.take().abort();
    }
    pub(crate) fn cancel_history(&self) {
        self.history.take().cancel();
    }
    pub(crate) fn cancel_replica(&self) {
        self.replica.cancel();
    }
}

struct Session {
    run: Run,
    epoch: u64,
    lifetime: Rc<Lifetime>,
}

impl Session {
    fn new(run: &Run, lifetime: Rc<Lifetime>) -> Self {
        Self {
            run: run.clone(),
            epoch: run.engine.core.store_epoch(),
            lifetime,
        }
    }
}

impl Isolated for Session {
    type Error = JsValue;
    type Socket = Socket;
    type Token = JsValue;
    fn sessions(&self) -> &IsolatedSessions<Socket> {
        &self.lifetime.sessions
    }
    fn check_store(&self) -> Result<(), JsValue> {
        self.run.check_store_for(self.epoch, "session")
    }
    fn invalid(message: &'static str) -> JsValue {
        Error::new(message).into()
    }
    fn mismatch(&self, message: &str) -> JsValue {
        self.run.io.mismatch(message)
    }
    async fn token(&self) -> Result<JsValue, JsValue> {
        self.run.app.token().await
    }
    async fn cursor(&self) -> Result<u64, JsValue> {
        self.run.store()?.cursor().await
    }
    async fn open(
        &self,
        token: JsValue,
        cursor: u64,
        events: Rc<Events<Socket>>,
    ) -> Result<Socket, JsValue> {
        self.run
            .io
            .open(
                token,
                cursor as f64,
                &self.lifetime.controller.signal(),
                super::Events::Isolated(events),
            )
            .await
    }
}

impl Replica<Store> for Session {
    fn tables(store: &Store) -> &impl sync_runtime::store::Tables<Error: Into<JsValue>> {
        store.unchecked_ref::<crate::store::Tables>()
    }
    type Workspace = crate::pull::Io;
    async fn with_workspace(
        &self,
        store: Store,
        socket: Socket,
        work: impl AsyncFnOnce(&Self::Workspace, Options) -> Result<(), JsValue>,
    ) -> Result<(), JsValue> {
        self.run
            .activity(Kind::Pull, async |activity| {
                self.check_store()?;
                let (io, options) = self.run.open_pull(store, &socket, activity);
                work(&io, options).await
            })
            .await
    }
}

#[wasm_bindgen]
impl SyncRuntime {
    #[wasm_bindgen(js_name=pullOnlyOnce,unchecked_return_type="Promise<void>")]
    pub fn read_only(&self) -> Promise {
        self.begin_read_only()
            .unwrap_or_else(|error| Promise::reject(&error))
    }
}

impl SyncRuntime {
    fn begin_read_only(&self) -> Result<Promise, JsValue> {
        let run = self.run()?;
        let replica = Session::new(&run, run.connections.replica.clone());
        let work = self.engine.pull_only(replica)?;
        Ok(future_to_promise(async move {
            work.await?;
            Ok(JsValue::UNDEFINED)
        }))
    }
}
impl Run {
    pub(crate) async fn session<T>(
        &self,
        history: bool,
        work: impl AsyncFnOnce(Socket) -> Result<T, JsValue>,
    ) -> Result<T, JsValue> {
        let history =
            history.then(|| Session::new(self, self.connections.history.borrow().clone()));
        self.engine.with_session(self, history, work).await
    }
}

#[wasm_bindgen]
impl SyncRuntime {
    #[wasm_bindgen(js_name=detachLocalVaultFromServer,unchecked_return_type="Promise<void>")]
    pub fn detach_local_vault(&self) -> Promise {
        self.session_promise(async |run| {
            sync_runtime::SessionHost::cancel_history(&run);
            run.session(false, async |socket| {
                socket
                    .request(SocketRequest::Detach, JsValue::UNDEFINED)
                    .await
                    .map(drop)
            })
            .await?;
            Ok(JsValue::UNDEFINED)
        })
    }
}
