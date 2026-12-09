mod api;
use crate::local::{decode, encode};

use crate::connection::{Events, Signal};
use js_sys::{Error, Function, Object, Reflect};
use std::{cell::RefCell, rc::Rc};
use sync_runtime::realtime::{self, Event, Fault, Input, Request, Session, Subscription};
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
        session: RealtimeSession,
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

// A WebSocket may reply inside send(). Store the result until the Rust caller
// polls, and wake outside the borrow so callbacks can re-enter the session.
#[derive(Default)]
struct Reply {
    result: Option<Result<JsValue, JsValue>>,
    waiter: Option<std::task::Waker>,
}
struct Pending {
    reply: Option<Rc<RefCell<Reply>>>,
    cancel: Option<Function>,
}
impl Pending {
    fn settle(self, result: Result<JsValue, JsValue>) -> Result<(), JsValue> {
        let cancelled = self
            .cancel
            .map(|f| f.call0(&JsValue::UNDEFINED))
            .transpose();
        if let Some(reply) = self.reply {
            let waiter = {
                let mut reply = reply.borrow_mut();
                reply.result = Some(result);
                reply.waiter.take()
            };
            if let Some(w) = waiter {
                w.wake();
            }
        }
        cancelled.map(drop)
    }
}

#[wasm_bindgen]
#[derive(Clone)]
pub struct RealtimeSession(Rc<Channel>);

struct Live {
    io: Io,
    events: Events,
}

struct Channel {
    state: RefCell<Session<Pending>>,
    // Taking the socket on close also breaks the host listener -> WASM cycle.
    socket: RefCell<Result<Rc<Live>, JsValue>>,
    errors: Errors,
}

impl RealtimeSession {
    fn live(&self) -> Result<Io, JsValue> {
        self.0
            .socket
            .borrow()
            .clone()
            .map(|live| live.io.clone())
            .map_err(|_| self.0.errors.connection("sync websocket is not connected"))
    }
    fn finish(&self, error: &JsValue) -> Result<Option<Rc<Live>>, JsValue> {
        if self.0.socket.borrow().is_err() {
            return Ok(None);
        }
        let Ok(live) = self.0.socket.replace(Err(error.clone())) else {
            unreachable!()
        };
        let pending = self.0.state.borrow_mut().drain();
        live.io.detach();
        for p in pending {
            p.settle(Err(error.clone()))?;
        }
        Ok(Some(live))
    }
    fn failed(&self, error: JsValue, report: bool) -> Result<(), JsValue> {
        let Some(live) = self.finish(&error)? else {
            return Ok(());
        };
        let events = &live.events;
        let result = (|| {
            if report {
                events.error(&error)?;
            }
            events.closed(0, "", None)
        })();
        live.io.disconnect();
        result
    }
    pub(crate) async fn request(
        &self,
        request: Request,
        input: JsValue,
    ) -> Result<JsValue, JsValue> {
        let reply = Rc::new(RefCell::new(Reply::default()));
        self.send_request(request, &input, Some(reply.clone()))?;
        std::future::poll_fn(|cx| {
            let mut reply = reply.borrow_mut();
            match reply.result.take() {
                Some(result) => std::task::Poll::Ready(result),
                None => {
                    reply.waiter = Some(cx.waker().clone());
                    std::task::Poll::Pending
                }
            }
        })
        .await
    }
    fn send_request(
        &self,
        request: Request,
        input: &JsValue,
        reply: Option<Rc<RefCell<Reply>>>,
    ) -> Result<(), JsValue> {
        let io = if request == Request::Hello {
            self.0.socket.borrow().clone()?.io.clone()
        } else {
            self.live()?
        };
        let heartbeat = request == Request::Heartbeat;
        let Some(ticket) = self.0.state.borrow_mut().begin(
            request,
            Pending {
                reply,
                cancel: None,
            },
        ) else {
            return Ok(());
        };
        let cancel = match io.deadline(&ticket.id, ticket.serial, heartbeat) {
            Ok(cancel) => cancel,
            Err(error) => return self.failed(error, heartbeat),
        };
        {
            let mut state = self.0.state.borrow_mut();
            let Some(p) = state.token_mut(&ticket) else {
                drop(state);
                if let Some(cancel) = cancel {
                    cancel.call0(&JsValue::UNDEFINED)?;
                }
                return Ok(());
            };
            p.cancel = cancel;
        }
        // A socket may deliver a reply or close synchronously from send().
        // Never hold a borrow of session state while invoking the host.
        let sent = request_frame(request, &ticket.id, input).and_then(|frame| io.send(&frame));
        if let Err(error) = sent {
            self.failed(error, heartbeat)?;
        }
        Ok(())
    }
    fn subscribe(&self, action: Subscription) -> Result<(), JsValue> {
        let Some(frame) = self.0.state.borrow().subscription(action) else {
            return Ok(());
        };
        let obj = encode(&frame)?;
        let io = self.live()?;
        if let Err(e) = io.send(&obj) {
            self.failed(e.clone(), false)?;
            return Err(e);
        }
        Ok(())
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
    fn closed_error(&self) -> JsValue {
        self.0
            .errors
            .connection("sync websocket closed before the request completed")
    }
}

impl RealtimeSession {
    pub(crate) async fn open(
        io: Io,
        events: Events,
        signal: &Signal,
        cursor: f64,
    ) -> Result<Self, JsValue> {
        let session = Self(Rc::new(Channel {
            state: RefCell::default(),
            socket: RefCell::new(Ok(Rc::new(Live {
                io: io.clone(),
                events,
            }))),
            errors: io.errors(),
        }));
        let result = async {
            if let Some(close) = io.connect(session.clone(), signal).await? {
                return Err(realtime::close_error(close.code(), &close.reason())
                    .map(|fault| session.0.errors.fault(fault))
                    .unwrap_or_else(|| {
                        session
                            .0
                            .errors
                            .connection("sync websocket closed before the session started")
                    }));
            }
            session.request(Request::Hello, cursor.into()).await?;
            let live = session.0.socket.borrow().clone()?;
            live.io.start()
        }
        .await;
        if let Err(error) = result {
            session.close()?;
            return Err(error);
        }
        Ok(session)
    }
}

#[wasm_bindgen]
impl RealtimeSession {
    pub fn heartbeat(&self) -> Result<(), JsValue> {
        if self.0.socket.borrow().is_err() {
            return Ok(());
        }
        self.send_request(Request::Heartbeat, &JsValue::UNDEFINED, None)
    }
    pub fn timeout(&self, id: &str, serial: u64) -> Result<(), JsValue> {
        let request = self.0.state.borrow().expired(id, serial);
        if let Some(request) = request {
            self.failed(
                self.0.errors.connection("sync websocket request timed out"),
                request == Request::Heartbeat,
            )?;
        }
        Ok(())
    }
    pub fn disconnected(&self, code: u16, reason: &str) -> Result<(), JsValue> {
        let fault = realtime::close_error(code, reason);
        let report = fault
            .as_ref()
            .is_some_and(|e| self.0.state.borrow().report_close(e));
        let fault = fault.map(|e| self.0.errors.fault(e));
        let error = fault.clone().unwrap_or_else(|| self.closed_error());
        let Some(live) = self.finish(&error)? else {
            return Ok(());
        };
        let events = &live.events;
        if report {
            events.error(&error)?;
        }
        events.closed(code, reason, fault.as_ref())
    }
    #[wasm_bindgen(js_name=failedConnection)]
    pub fn failed_connection(&self) -> Result<(), JsValue> {
        self.failed(
            self.0.errors.connection("sync websocket connection failed"),
            true,
        )
    }
    pub fn close(&self) -> Result<(), JsValue> {
        if let Some(live) = self.finish(&self.closed_error())? {
            live.io.disconnect();
        }
        Ok(())
    }
    pub fn receive(
        &self,
        #[wasm_bindgen(unchecked_param_type = "unknown")] data: JsValue,
    ) -> Result<(), JsValue> {
        let Ok(live) = self.0.socket.borrow().clone() else {
            return Ok(());
        };
        let events = &live.events;
        let Some(body) = data
            .dyn_ref::<js_sys::JsString>()
            .and_then(|text| parse(text).ok())
            .filter(JsValue::is_object)
        else {
            return events.error(&Error::new("sync websocket returned invalid JSON"));
        };
        let kind = get(&body, "type").as_string().unwrap_or_default();
        let id = get(&body, "requestId").as_string();
        let event = self.0.state.borrow_mut().receive(&kind, id.as_deref(), || {
            decode(body.clone()).unwrap_or_default()
        });
        match event {
            Event::Ignore => Ok(()),
            Event::Error(e) => events.error(&self.0.errors.fault(e)),
            Event::SessionError(pending, e) => {
                let error = self.0.errors.fault(e);
                for p in pending {
                    p.settle(Err(error.clone()))?;
                }
                events.error(&error)
            }
            Event::Policy(_, s) => events.policy(&s),
            Event::Cursor(_) => events.with_active(|run| {
                drop(run.request_pull());
                Ok(())
            }),
            Event::Storage(s) => events.with_active(|run| run.io.storage(&encode(&s)?)),
            Event::Presence(v) => {
                events.with_active(|run| run.app.send(run.app.presence(), &encode(&v)?))
            }
            Event::Cleared(id) => {
                events.with_active(|run| run.app.send(run.app.cleared(), &id.into()))
            }
            Event::Availability(enabled) => events.with_active(|run| {
                run.engine.links.change(
                    run,
                    sync_runtime::scheduler::connection::Change::Availability(enabled),
                )
            }),
            Event::Heartbeat(p, result) => {
                p.settle(Ok(JsValue::UNDEFINED))?;
                if let Err(message) = result {
                    self.failed(self.0.errors.connection(&message), true)?;
                }
                Ok(())
            }
            Event::Reply(p, result) => p.settle(
                result
                    .map_err(|e| self.0.errors.fault(e))
                    .and_then(|r| Self::output(r, &body)),
            ),
        }
    }
}
