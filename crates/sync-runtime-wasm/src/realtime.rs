mod api;
use crate::local::{decode, encode};

use crate::connection::{Events, Signal};
use js_sys::{Error, Function, Object, Reflect};
use std::rc::Rc;
use sync_protocol::realtime::{
    Deployment, DeploymentState, Fault, Input, Notification, Request, Subscription, Ticket,
    channel::{Channel, Host},
};
use wasm_bindgen::prelude::*;

#[wasm_bindgen]
extern "C" {
    #[derive(Clone)]
    pub type Io;
    #[wasm_bindgen(method, catch)]
    fn send(this: &Io, frame: &JsValue) -> Result<(), JsValue>;
    #[wasm_bindgen(js_namespace=JSON,js_name=parse,catch)]
    fn parse(text: &JsValue) -> Result<JsValue, JsValue>;
    #[wasm_bindgen(method, catch)]
    fn start(this: &Io) -> Result<(), JsValue>;
    #[wasm_bindgen(method, catch, js_name = scheduleRenewal)]
    fn schedule_renewal(this: &Io, delay_ms: u32) -> Result<(), JsValue>;
    #[wasm_bindgen(method, catch)]
    fn deadline(
        this: &Io,
        id: &str,
        serial: u64,
        heartbeat: bool,
    ) -> Result<Option<Function>, JsValue>;
    #[wasm_bindgen(method)]
    fn detach(this: &Io);
    #[wasm_bindgen(method)]
    fn disconnect(this: &Io);
    #[wasm_bindgen(method, getter)]
    fn errors(this: &Io) -> Errors;
    #[wasm_bindgen(method, catch)]
    async fn connect(
        this: &Io,
        session: Object,
        signal: &Signal,
    ) -> Result<Option<OpeningClose>, JsValue>;
    type OpeningClose;
    #[wasm_bindgen(method, getter)]
    fn code(this: &OpeningClose) -> u16;
    #[wasm_bindgen(method, getter)]
    fn reason(this: &OpeningClose) -> String;
    pub type Errors;
    #[wasm_bindgen(method)]
    fn connection(this: &Errors, message: &str) -> JsValue;
    #[wasm_bindgen(method)]
    fn server(this: &Errors, code: &str, message: &str) -> JsValue;
}

impl Errors {
    fn fault(&self, e: Fault) -> JsValue {
        match e {
            Fault::Invalid(message) => Error::new(&message).into(),
            Fault::Server { code, message } => self.server(&code, &message),
        }
    }
}

fn get(obj: &JsValue, key: &str) -> JsValue {
    Reflect::get(obj, &key.into()).unwrap_or(JsValue::UNDEFINED)
}
fn put(obj: &Object, key: &str, value: &JsValue) -> Result<(), JsValue> {
    Reflect::set(obj, &key.into(), value).map(drop)
}
fn select(obj: &Object, source: &JsValue, fields: &[&str]) -> Result<(), JsValue> {
    for key in fields {
        put(obj, key, &Reflect::get(source, &JsValue::from_str(key))?)?;
    }
    Ok(())
}
fn frame(kind: &str) -> Result<Object, JsValue> {
    let obj = Object::new();
    put(&obj, "type", &kind.into())?;
    Ok(obj)
}
fn request_frame(request: Request, id: &str, input: &JsValue) -> Result<Object, JsValue> {
    let c = request.contract();
    let obj = frame(c.send)?;
    match c.input {
        Input::Fields(fields) => select(&obj, input, fields)?,
        Input::Wrap(key) => put(&obj, key, input)?,
    }
    put(&obj, "requestId", &id.into())?;
    Ok(obj)
}

#[derive(Clone)]
pub(crate) struct RealtimeSession(Rc<Channel<Live>>);

struct Live {
    opened: crate::connection::Opened,
    io: Io,
    events: Events,
}

impl Host for Live {
    type Error = JsValue;
    type Errors = Errors;
    type Body = JsValue;
    type Cancel = Function;

    fn connection(errors: &Errors, message: &str) -> JsValue {
        errors.connection(message)
    }
    fn fault(errors: &Errors, fault: Fault) -> JsValue {
        errors.fault(fault)
    }
    async fn confirm_deployment(
        &self,
        observed: DeploymentState,
    ) -> Result<DeploymentState, JsValue> {
        decode(self.opened.confirm_deployment(encode(&observed)?).await?)
    }
    fn start(&self) -> Result<(), JsValue> {
        self.io.start()
    }
    fn schedule_renewal(&self, delay_ms: u32) -> Result<(), JsValue> {
        self.io.schedule_renewal(delay_ms)
    }
    fn detach(&self) {
        self.io.detach()
    }
    fn disconnect(&self) {
        self.io.disconnect()
    }
    fn deadline(&self, ticket: &Ticket, heartbeat: bool) -> Result<Option<Function>, JsValue> {
        self.io.deadline(&ticket.id, ticket.serial, heartbeat)
    }
    fn cancel(cancel: Function) -> Result<(), JsValue> {
        cancel.call0(&JsValue::UNDEFINED).map(drop)
    }
    fn encode_v3(
        batch: &[sync_protocol::realtime::V3Mutation<'_>],
    ) -> std::result::Result<Self::Body, Self::Error> {
        encode(batch)
    }
    fn send(&self, request: Request, id: &str, input: &JsValue) -> Result<(), JsValue> {
        let frame = request_frame(request, id, input)?;
        self.io.send(&frame)
    }
    fn subscribe(&self, frame: &serde_json::Value) -> Result<(), JsValue> {
        self.io.send(&encode(frame)?)
    }
    fn output(request: Request, body: &JsValue) -> Result<JsValue, JsValue> {
        let fields = request.contract().output;
        if fields.is_empty() {
            return Ok(JsValue::UNDEFINED);
        }
        let result = Object::new();
        select(&result, body, fields)?;
        Ok(result.into())
    }

    fn error(&self, error: &JsValue) -> Result<(), JsValue> {
        self.events.error(error)
    }
    fn closed(&self, code: u16, reason: &str, fault: Option<&JsValue>) -> Result<(), JsValue> {
        self.events.closed(code, reason, fault)
    }
    fn notify(&self, event: Notification) -> Result<(), JsValue> {
        self.events.notify(event)
    }
}

impl RealtimeSession {
    pub(crate) async fn open(
        opened: crate::connection::Opened,
        events: Events,
        signal: &Signal,
        hello: JsValue,
        deployment: Deployment,
    ) -> Result<Self, JsValue> {
        let io = opened.transport();
        let session = Self(Rc::new(Channel::new(
            Live {
                opened,
                io: io.clone(),
                events,
            },
            io.errors(),
            deployment,
        )));
        session
            .0
            .open(
                async {
                    Ok(io
                        .connect(session.listeners()?, signal)
                        .await?
                        .map(|close| (close.code(), close.reason())))
                },
                hello,
            )
            .await?;
        Ok(session)
    }

    pub(crate) async fn request(
        &self,
        request: Request,
        input: JsValue,
    ) -> Result<JsValue, JsValue> {
        self.0.request(request, input).await
    }
    pub(crate) fn close(&self) -> Result<(), JsValue> {
        self.0.close()
    }

    // A queued JS event can outlive disconnection. Listeners must never keep
    // the channel, its socket or the vault alive.
    fn listeners(&self) -> Result<Object, JsValue> {
        let listeners = Object::new();
        macro_rules! listen {
            ($name:literal, |$session:ident $(, $arg:ident: $ty:ty)*| $body:expr) => {{
                let channel = Rc::downgrade(&self.0);
                let callback = Closure::<dyn Fn($($ty),*) -> Result<(), JsValue>>::new(move |$($arg: $ty),*| {
                    let Some(channel) = channel.upgrade() else { return Ok(()) };
                    let $session = Self(channel);
                    $body
                });
                put(&listeners, $name, &callback.into_js_value())?;
            }};
        }
        listen!("receive", |s, data: JsValue| s.receive(data));
        listen!("disconnected", |s, code: u16, reason: String| s
            .0
            .disconnected(code, &reason));
        listen!("failedConnection", |s| s.0.failed_connection());
        listen!("close", |s| s.close());
        listen!("renew", |s, token: JsValue| s
            .0
            .renew(token.is_string().then_some(token)));
        listen!("heartbeat", |s| s.0.heartbeat(&JsValue::UNDEFINED));
        listen!("timeout", |s, id: String, serial: u64| s
            .0
            .timeout(&id, serial));
        Ok(listeners)
    }

    fn receive(&self, data: JsValue) -> Result<(), JsValue> {
        let Some(body) = data
            .dyn_ref::<js_sys::JsString>()
            .and_then(|text| parse(text).ok())
            .filter(JsValue::is_object)
        else {
            return self.0.invalid_json();
        };
        let kind = get(&body, "type").as_string().unwrap_or_default();
        let id = get(&body, "requestId").as_string();
        self.0.receive(&kind, id.as_deref(), &body, || {
            decode(body.clone()).unwrap_or_default()
        })
    }
}
