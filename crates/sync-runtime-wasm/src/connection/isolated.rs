use super::{Operations, Socket, decode, encode};
use js_sys::{Error, Function, Promise};
use sync_runtime::scheduler::{
    connection::{Events, Isolated, isolated},
    lifecycle::{self, Replica},
};
use wasm_bindgen::prelude::*;
use wasm_bindgen_futures::{JsFuture, future_to_promise};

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
    #[wasm_bindgen(method, catch)]
    async fn pull(this: &Io, socket: Socket) -> Result<JsValue, JsValue>;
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

methods!(Replica {
    dirty() -> bool;
    blocked(reason:&str) -> bool;
}
    type Error=JsValue;
    fn invalid(message:&'static str)->JsValue{Error::new(message).into()}
    async fn pull(&self)->Result<(),JsValue>{
        isolated(self,true,async |socket|self.pull(socket).await.map(drop)).await
    }
);

#[wasm_bindgen]
impl Operations {
    #[wasm_bindgen(js_name=readOnly,unchecked_return_type="Promise<void>")]
    pub fn read_only(
        &self,
        busy: bool,
        #[wasm_bindgen(unchecked_param_type = "import('./scheduler-ports').ReplicaIO")] io: Io,
    ) -> Result<Promise, JsValue> {
        let work = lifecycle::read_only(
            self.core.schedule.clone(),
            busy || self.links.connecting() || self.core.sockets.busy(),
            io,
        )?;
        Ok(future_to_promise(async move {
            work.await?;
            Ok(JsValue::UNDEFINED)
        }))
    }
}
#[wasm_bindgen(js_name=withSession,skip_typescript)]
pub fn with_session(
    ops: &Operations,
    io: super::Io,
    work: Function,
    history: Option<Function>,
) -> Promise {
    let (links, core) = (ops.links.clone(), ops.core.clone());
    super::start(ops.core.track_session(async move {
        let history = history.map(|open| {
            move || {
                open.call0(&JsValue::UNDEFINED)
                    .map(JsValue::unchecked_into::<Io>)
            }
        });
        links
            .with_session(&core, &io, history, async |socket| {
                let result = work.call1(&JsValue::UNDEFINED, &socket)?;
                JsFuture::from(Promise::resolve(&result)).await
            })
            .await
    }))
}

#[wasm_bindgen(typescript_custom_section)]
const TYPES: &str = r#"
export function withSession<T>(ops: Operations, io: import('./scheduler-ports').ConnectionIO, work: (session: import('../realtime-contracts').SyncRealtimeSession) => Promise<T>, history?: () => import('./scheduler-ports').IsolatedIO): Promise<T>;
"#;
