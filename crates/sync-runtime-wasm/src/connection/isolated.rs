use super::{Io as Connection, Operations, Run, Socket, decode};
use js_sys::{Error, Promise};
use sync_runtime::scheduler::{
    connection::{Events, Isolated, isolated},
    lifecycle::Replica,
};
use sync_runtime::store::Query;
use wasm_bindgen::prelude::*;
use wasm_bindgen_futures::future_to_promise;

#[wasm_bindgen]
pub struct IsolatedEvents(std::rc::Rc<Events<Socket>>);

#[wasm_bindgen]
impl IsolatedEvents {
    pub fn fail(&self, #[wasm_bindgen(unchecked_param_type = "Error")] error: JsValue) {
        self.0.fail(error)
    }
    pub fn close(&self) -> Result<(), JsValue> {
        self.0.close()
    }
}

#[wasm_bindgen]
extern "C" {
    pub type Io;
    #[wasm_bindgen(method)]
    fn aborted(this: &Io) -> bool;
    #[wasm_bindgen(method)]
    fn mismatch(this: &Io, message: &str) -> JsValue;
    #[wasm_bindgen(method, catch)]
    async fn token(this: &Io) -> Result<JsValue, JsValue>;
    #[wasm_bindgen(method, catch)]
    async fn cursor(this: &Io) -> Result<JsValue, JsValue>;
    #[wasm_bindgen(method, catch)]
    async fn open(
        this: &Io,
        token: JsValue,
        cursor: f64,
        events: IsolatedEvents,
    ) -> Result<Socket, JsValue>;
    #[wasm_bindgen(method)]
    fn detach(this: &Io);
    /// The replica store's entry records.
    #[wasm_bindgen(method, catch)]
    fn tables(this: &Io) -> Result<crate::store::Tables, JsValue>;
}
impl Isolated for Io {
    type Error = JsValue;
    type Socket = Socket;
    type Token = JsValue;
    fn aborted(&self) -> bool {
        self.aborted()
    }
    fn invalid(message: &'static str) -> JsValue {
        Error::new(message).into()
    }
    fn mismatch(&self, message: &str) -> JsValue {
        self.mismatch(message)
    }
    async fn token(&self) -> Result<JsValue, JsValue> {
        self.token().await
    }
    async fn cursor(&self) -> Result<u64, JsValue> {
        decode(self.cursor().await?)
    }
    async fn open(
        &self,
        token: JsValue,
        cursor: u64,
        events: std::rc::Rc<Events<Socket>>,
    ) -> Result<Socket, JsValue> {
        self.open(token, cursor as f64, IsolatedEvents(events))
            .await
    }
    fn detach(&self) {
        self.detach()
    }
}

struct ReadOnly {
    io: Io,
    run: crate::scheduler::Run,
}
impl Replica for ReadOnly {
    type Error = JsValue;
    fn invalid(message: &'static str) -> JsValue {
        Error::new(message).into()
    }
    async fn dirty(&self) -> Result<bool, JsValue> {
        let query = Query::Pending {
            limit: Some(1),
            exclude: vec![],
        };
        let rows: Vec<serde_json::Value> = self.io.tables()?.query(query).await?;
        Ok(!rows.is_empty())
    }
    async fn blocked(&self, reason: &str) -> Result<bool, JsValue> {
        let query = Query::Blocked(reason.into());
        let rows: Vec<serde_json::Value> = self.io.tables()?.query(query).await?;
        Ok(!rows.is_empty())
    }
    async fn pull(&self) -> Result<(), JsValue> {
        isolated(&self.io, true, async |socket| {
            self.run
                .pull_session(&socket, sync_runtime::operations::PullMode::ReadOnly)
                .await
        })
        .await
    }
}

#[wasm_bindgen]
impl Operations {
    #[wasm_bindgen(js_name=readOnly,unchecked_return_type="Promise<void>")]
    pub fn read_only(
        &self,
        connection: super::Io,
        #[wasm_bindgen(unchecked_param_type = "import('./scheduler/contracts').ReplicaIO")] io: Io,
    ) -> Result<Promise, JsValue> {
        let work = self.core.read_only(
            self.links.connecting() || self.core.sockets.busy(),
            ReadOnly {
                io,
                run: self.run(connection),
            },
        )?;
        Ok(future_to_promise(async move {
            work.await?;
            Ok(JsValue::UNDEFINED)
        }))
    }
}
#[wasm_bindgen]
extern "C" {
    #[wasm_bindgen(method, catch, js_name=isolatedHistory)]
    fn isolated_history(this: &Connection) -> Result<Io, JsValue>;
    #[wasm_bindgen(method, catch, js_name=detachLocalVault)]
    async fn detach_local_vault(this: &Socket) -> Result<(), JsValue>;
}

impl Run {
    pub(crate) async fn session<T>(
        &self,
        history: bool,
        work: impl AsyncFnOnce(Socket) -> Result<T, JsValue>,
    ) -> Result<T, JsValue> {
        let open = history.then_some(|| self.io.isolated_history());
        self.core
            .track_session(self.links.with_session(&self.core, self, open, work))
            .await
    }
}

#[wasm_bindgen]
impl Operations {
    #[wasm_bindgen(js_name=detachLocalVault,unchecked_return_type="Promise<void>")]
    pub fn detach_local_vault(&self, io: Connection) -> Promise {
        let run = self.run(io);
        super::start(async move {
            run.session(false, async |socket| socket.detach_local_vault().await)
                .await?;
            Ok(JsValue::UNDEFINED)
        })
    }
}
