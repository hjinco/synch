//! Request lifetimes and socket shutdown. A host call can synchronously deliver
//! another frame or close the socket, so never borrow session state across it.
use super::{
    Capabilities, Deployment, Event, Fault, Notification, Policy, Request, Session, Storage,
    Subscription, Ticket, close_error,
};
use crate::reply::Reply;
use serde_json::Value;
use std::{cell::RefCell, rc::Rc};

const RENEWAL_RETRY_MS: u32 = 5_000;

pub trait Host {
    type Error: Clone;
    type Errors;
    type Body;
    type Cancel;
    fn connection(errors: &Self::Errors, message: &str) -> Self::Error;
    fn fault(errors: &Self::Errors, fault: Fault) -> Self::Error;
    fn start(&self) -> Result<(), Self::Error>;
    fn schedule_renewal(&self, delay_ms: u32) -> Result<(), Self::Error>;
    fn detach(&self);
    fn disconnect(&self);
    fn deadline(
        &self,
        ticket: &Ticket,
        heartbeat: bool,
    ) -> Result<Option<Self::Cancel>, Self::Error>;
    fn cancel(cancel: Self::Cancel) -> Result<(), Self::Error>;
    fn send(&self, request: Request, id: &str, input: &Self::Body) -> Result<(), Self::Error>;
    fn subscribe(&self, frame: &Value) -> Result<(), Self::Error>;
    fn output(request: Request, body: &Self::Body) -> Result<Self::Body, Self::Error>;
    fn notify(&self, event: Notification) -> Result<(), Self::Error>;
    fn error(&self, error: &Self::Error) -> Result<(), Self::Error>;
    fn closed(
        &self,
        code: u16,
        reason: &str,
        fault: Option<&Self::Error>,
    ) -> Result<(), Self::Error>;
}

type Response<H> = Rc<Reply<Result<<H as Host>::Body, <H as Host>::Error>>>;
struct Pending<H: Host> {
    reply: Option<Response<H>>,
    cancel: Option<H::Cancel>,
}
impl<H: Host> Pending<H> {
    fn settle(self, result: Result<H::Body, H::Error>) -> Result<(), H::Error> {
        let cancelled = self.cancel.map(H::cancel).transpose();
        if let Some(reply) = self.reply {
            reply.settle(result);
        }
        cancelled.map(drop)
    }
    fn reject_all(pending: Vec<Self>, error: &H::Error) -> Result<(), H::Error> {
        // One broken timer must not strand unrelated requests.
        let mut first = None;
        for p in pending {
            if let Err(e) = p.settle(Err(error.clone())) {
                first.get_or_insert(e);
            }
        }
        first.map_or(Ok(()), Err)
    }
}

pub struct Channel<H: Host> {
    state: RefCell<Session<Pending<H>>>,
    // Release the host on close. Keep the original failure for an opening hello.
    socket: RefCell<Result<Rc<H>, H::Error>>,
    errors: H::Errors,
}

impl<H: Host> Channel<H> {
    pub fn new(host: H, errors: H::Errors, deployment: Deployment) -> Self {
        Self {
            state: RefCell::new(Session::new(deployment)),
            socket: RefCell::new(Ok(Rc::new(host))),
            errors,
        }
    }
    pub fn capabilities(&self) -> Option<Capabilities> {
        self.state.borrow().capabilities()
    }
    pub fn file_limit(&self) -> u64 {
        self.policy().max_file_size_bytes
    }
    pub fn policy(&self) -> Policy {
        self.state.borrow().policy
    }
    pub fn storage(&self) -> Storage {
        self.state.borrow().storage
    }
    pub fn cursor(&self) -> u64 {
        self.state.borrow().cursor
    }
    pub fn supports_presence(&self) -> bool {
        self.state.borrow().supports_presence()
    }
    fn connection(&self, message: &str) -> H::Error {
        H::connection(&self.errors, message)
    }
    fn closed_error(&self) -> H::Error {
        self.connection("sync websocket closed before the request completed")
    }
    fn live(&self) -> Result<Rc<H>, H::Error> {
        let socket = self.socket.borrow().clone();
        socket.map_err(|_| self.connection("sync websocket is not connected"))
    }
    pub async fn open(
        &self,
        connect: impl Future<Output = Result<Option<(u16, String)>, H::Error>>,
        hello: H::Body,
    ) -> Result<(), H::Error> {
        let result = async {
            if let Some((code, reason)) = connect.await? {
                return Err(close_error(code, &reason)
                    .map(|e| H::fault(&self.errors, e))
                    .unwrap_or_else(|| {
                        self.connection("sync websocket closed before the session started")
                    }));
            }
            self.request(Request::Hello, hello).await?;
            let host = self.socket.borrow().clone()?;
            host.start()?;
            let delay = self.state.borrow().renewal_ms;
            if let Some(delay) = delay {
                self.live()?.schedule_renewal(delay)?;
            }
            Ok(())
        }
        .await;
        if result.is_err() {
            let _ = self.close();
        }
        result
    }

    fn finish(
        &self,
        error: &H::Error,
        notify: impl FnOnce(&H) -> Result<(), H::Error>,
    ) -> Result<(), H::Error> {
        if self.socket.borrow().is_err() {
            return Ok(());
        }
        let Ok(host) = self.socket.replace(Err(error.clone())) else {
            unreachable!()
        };
        let pending = self.state.borrow_mut().disconnect();
        host.detach();
        let cancelled = Pending::reject_all(pending, error);
        notify(&host).and(cancelled)
    }
    fn failed(&self, error: H::Error, report: bool) -> Result<(), H::Error> {
        self.finish(&error, |host| {
            let reported = if report { host.error(&error) } else { Ok(()) };
            let closed = host.closed(0, "", None);
            host.disconnect();
            reported.and(closed)
        })
    }
    pub fn close(&self) -> Result<(), H::Error> {
        self.finish(&self.closed_error(), |host| {
            host.disconnect();
            Ok(())
        })
    }
    pub fn disconnected(&self, code: u16, reason: &str) -> Result<(), H::Error> {
        let fault = close_error(code, reason);
        let report = fault
            .as_ref()
            .is_some_and(|e| self.state.borrow().report_close(e));
        let fault = fault.map(|e| H::fault(&self.errors, e));
        let error = fault.clone().unwrap_or_else(|| self.closed_error());
        self.finish(&error, |host| {
            let reported = if report { host.error(&error) } else { Ok(()) };
            reported.and(host.closed(code, reason, fault.as_ref()))
        })
    }
    pub fn failed_connection(&self) -> Result<(), H::Error> {
        self.failed(self.connection("sync websocket connection failed"), true)
    }

    pub async fn request(&self, request: Request, input: H::Body) -> Result<H::Body, H::Error> {
        if matches!(request, Request::Heartbeat | Request::Reauthenticate) {
            return Err(H::fault(
                &self.errors,
                Fault::invalid("Reserved socket control request"),
            ));
        }
        let reply = Rc::new(Reply::default());
        self.send(request, &input, Some(reply.clone()))?;
        drop(input);
        reply.wait().await
    }
    pub fn renew(&self, token: Option<H::Body>) -> Result<(), H::Error> {
        let Ok(host) = self.socket.borrow().clone() else {
            return Ok(());
        };
        match token {
            Some(token) => self.send(Request::Reauthenticate, &token, None),
            None => host.schedule_renewal(RENEWAL_RETRY_MS),
        }
    }
    pub fn heartbeat(&self, empty: &H::Body) -> Result<(), H::Error> {
        if self.socket.borrow().is_err() {
            return Ok(());
        }
        self.send(Request::Heartbeat, empty, None)
    }
    fn send(
        &self,
        request: Request,
        input: &H::Body,
        reply: Option<Response<H>>,
    ) -> Result<(), H::Error> {
        let host = if request == Request::Hello {
            self.socket.borrow().clone()?
        } else {
            self.live()?
        };
        let heartbeat = request == Request::Heartbeat;
        let Some(ticket) = self.state.borrow_mut().begin(
            request,
            Pending {
                reply,
                cancel: None,
            },
        ) else {
            return Ok(());
        };
        let cancel = match host.deadline(&ticket, heartbeat) {
            Ok(cancel) => cancel,
            Err(error) => return self.failed(error, heartbeat),
        };
        {
            let mut state = self.state.borrow_mut();
            let Some(p) = state.token_mut(&ticket) else {
                drop(state);
                return cancel.map(H::cancel).transpose().map(drop);
            };
            p.cancel = cancel;
        }
        if let Err(error) = host.send(request, &ticket.id, input) {
            if request == Request::Reauthenticate {
                return self.timeout(&ticket.id, ticket.serial);
            }
            self.failed(error, heartbeat)?;
        }
        Ok(())
    }
    pub fn timeout(&self, id: &str, serial: u64) -> Result<(), H::Error> {
        let request = self.state.borrow().expired(id, serial);
        if request == Some(Request::Reauthenticate) {
            let pending = self.state.borrow_mut().pending.remove(id).unwrap();
            let cancelled = pending.token.cancel.map(H::cancel).transpose();
            self.live()?.schedule_renewal(RENEWAL_RETRY_MS)?;
            return cancelled.map(drop);
        }
        if let Some(request) = request {
            self.failed(
                self.connection("sync websocket request timed out"),
                request == Request::Heartbeat,
            )?;
        }
        Ok(())
    }
    pub fn subscribe(&self, action: Subscription) -> Result<(), H::Error> {
        let Some(frame) = self.state.borrow().subscription(action) else {
            return Ok(());
        };
        if let Err(error) = self.live()?.subscribe(&frame) {
            self.failed(error.clone(), false)?;
            return Err(error);
        }
        Ok(())
    }
    pub fn invalid_json(&self) -> Result<(), H::Error> {
        let Ok(host) = self.socket.borrow().clone() else {
            return Ok(());
        };
        host.error(&H::fault(
            &self.errors,
            Fault::invalid("sync websocket returned invalid JSON"),
        ))
    }
    pub fn receive(
        &self,
        kind: &str,
        id: Option<&str>,
        body: &H::Body,
        decode: impl FnOnce() -> Value,
    ) -> Result<(), H::Error> {
        let Ok(host) = self.socket.borrow().clone() else {
            return Ok(());
        };
        let event = self.state.borrow_mut().receive(kind, id, decode);
        match event {
            Event::Ignore => Ok(()),
            Event::Error(e) => host.error(&H::fault(&self.errors, e)),
            Event::SessionError(pending, e) => {
                let error = H::fault(&self.errors, e);
                let cancelled = Pending::reject_all(pending, &error);
                host.error(&error).and(cancelled)
            }
            Event::Notify(event) => host.notify(event),
            Event::Renewal(p, delay) => {
                let cancelled = p.cancel.map(H::cancel).transpose();
                host.schedule_renewal(delay.unwrap_or(RENEWAL_RETRY_MS))?;
                cancelled.map(drop)
            }
            Event::Heartbeat(p, result) => {
                let cancelled = p.cancel.map(H::cancel).transpose();
                if let Err(message) = result {
                    self.failed(self.connection(&message), true)?;
                }
                cancelled.map(drop)
            }
            Event::Reply(p, result) => p.settle(
                result
                    .map_err(|e| H::fault(&self.errors, e))
                    .and_then(|r| H::output(r, body)),
            ),
        }
    }
}

#[cfg(test)]
mod tests;
