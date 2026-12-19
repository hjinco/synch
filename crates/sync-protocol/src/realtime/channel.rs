//! Request lifetimes and socket shutdown. A host call can synchronously deliver
//! another frame or close the socket, so never borrow session state across it.
use super::{
    Capabilities, Deployment, DeploymentState, Event, Fault, NegotiatedSession, Notification,
    Policy, Request, Session, Storage, Subscription, SyncProtocol, Ticket, close_error,
};
use serde_json::Value;
use std::{
    cell::{Cell, RefCell},
    rc::Rc,
};
use sync_platform::reply::Reply;

const RENEWAL_RETRY_MS: u32 = 5_000;

pub trait Host {
    type Error: Clone;
    type Errors;
    type Body;
    type Cancel;
    fn connection(errors: &Self::Errors, message: &str) -> Self::Error;
    fn fault(errors: &Self::Errors, fault: Fault) -> Self::Error;
    /// Atomically merge a validated hello with the endpoint's durable record.
    fn confirm_deployment(
        &self,
        observed: DeploymentState,
    ) -> impl Future<Output = Result<DeploymentState, Self::Error>>;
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
    fn encode_v3(batch: &[super::V3Mutation<'_>]) -> Result<Self::Body, Self::Error>;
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

struct SessionFault<E> {
    code: String,
    error: E,
    notifying: bool,
}

pub struct Channel<H: Host> {
    state: RefCell<Session<Pending<H>>>,
    confirmed: Cell<bool>,
    // Keep the original failure for pending and queued work after close.
    socket: RefCell<Result<Rc<H>, H::Error>>,
    // A session_error may be followed by a close with the same cause.
    reported: RefCell<Option<SessionFault<H::Error>>>,
    errors: H::Errors,
}

impl<H: Host> Channel<H> {
    pub fn new(host: H, errors: H::Errors, deployment: Deployment) -> Self {
        Self {
            state: RefCell::new(Session::new(deployment)),
            confirmed: Cell::new(false),
            socket: RefCell::new(Ok(Rc::new(host))),
            reported: RefCell::default(),
            errors,
        }
    }
    /// Configure this deployment before opening either kind of socket.
    pub fn with_rollout(mut self, rollout: super::Rollout) -> Self {
        self.state.get_mut().rollout = Some(rollout);
        self
    }
    /// Restore this endpoint's record before opening the socket.
    pub fn with_deployment_state(mut self, state: DeploymentState) -> Self {
        let session = self.state.get_mut();
        session.deployment_state = session.deployment_state.merge(state);
        self
    }

    /// The strongest protocol seen for this deployment, even after disconnect.
    pub fn deployment_state(&self) -> DeploymentState {
        self.state.borrow().deployment_state
    }

    pub fn capabilities(&self) -> Option<Capabilities> {
        self.state.borrow().capabilities()
    }
    pub fn negotiated(&self) -> Result<NegotiatedSession, H::Error> {
        if self.confirmed.get()
            && let Some(session) = self.state.borrow().negotiated
        {
            return Ok(session);
        }
        // A queued transfer can outlive its socket. Preserve terminal faults
        // (e.g. update_required) instead of treating them as retryable.
        self.live()?;
        Err(self.connection("sync websocket has no negotiated session"))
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
        self.socket.borrow().clone()
    }
    async fn confirm_deployment(&self) -> Result<(), H::Error> {
        let observed = self.deployment_state();
        if observed == DeploymentState::Unknown {
            // Pre-rollout builds cannot establish a protocol from the API version.
            return Ok(());
        }
        // Another vault may already have confirmed v3. Keep the socket out of
        // service until the transaction has committed and the result agrees.
        let stored = self.live()?.confirm_deployment(observed).await?;
        if stored == observed {
            return Ok(());
        }
        self.state.borrow_mut().deployment_state = observed.merge(stored);
        let fault = match (observed, stored, self.state.borrow().rollout) {
            (DeploymentState::V2, DeploymentState::V3, Some(policy)) => {
                super::version::update_required(policy.first_v3)
            }
            _ => Fault::invalid("Failed to persist the negotiated sync protocol"),
        };
        Err(H::fault(&self.errors, fault))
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
            self.confirm_deployment().await?;
            self.confirmed.set(true);
            self.live()?.start()?;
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
        self.reported.take();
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
        // A terminal session_error stops automatic sync synchronously,
        // before the server's close frame can arrive. A later manual close
        // must not inherit an earlier recoverable session error.
        let active = self
            .reported
            .borrow()
            .as_ref()
            .filter(|fault| fault.notifying)
            .map(|fault| fault.error.clone());
        let error = active.unwrap_or_else(|| self.closed_error());
        self.finish(&error, |host| {
            host.disconnect();
            Ok(())
        })
    }
    pub fn disconnected(&self, code: u16, reason: &str) -> Result<(), H::Error> {
        let fault = close_error(code, reason);
        let expected = match &fault {
            Some(Fault::Server { code, .. }) => Some(code.as_str()),
            _ => super::protocol::paired_access_error(code, reason),
        };
        let reported = self
            .reported
            .take()
            .filter(|fault| Some(fault.code.as_str()) == expected)
            .map(|fault| fault.error);
        let report = reported.is_none() && fault.is_some();
        let fault = reported.or_else(|| fault.map(|e| H::fault(&self.errors, e)));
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
        if matches!(
            request,
            Request::Heartbeat | Request::Reauthenticate | Request::V3Commit
        ) {
            return Err(H::fault(
                &self.errors,
                Fault::invalid("Reserved socket control request"),
            ));
        }
        self.exchange(request, input).await
    }

    pub async fn commit_v3(&self, batch: &[super::V3Mutation<'_>]) -> Result<H::Body, H::Error> {
        if !(1..=100).contains(&batch.len()) {
            return Err(H::fault(
                &self.errors,
                Fault::invalid("Invalid commit batch size"),
            ));
        }
        self.exchange(Request::V3Commit, H::encode_v3(batch)?).await
    }

    async fn exchange(&self, request: Request, input: H::Body) -> Result<H::Body, H::Error> {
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
        if !self.confirmed.get()
            && request != Request::Hello
            && self.state.borrow().rollout.is_some()
        {
            self.live()?;
            return Err(self.connection("sync deployment not yet confirmed"));
        }
        let required = match request {
            Request::V2(_) => Some(SyncProtocol::V2),
            Request::V3Commit => Some(SyncProtocol::V3),
            _ => None,
        };
        if let Some(required) = required
            && self.negotiated()?.protocol != required
        {
            return Err(H::fault(
                &self.errors,
                Fault::invalid("Request does not match the negotiated sync protocol"),
            ));
        }
        let host = self.live()?;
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
        // A watch can change from inside the close notification. The
        // connection manager will restore it when a new socket opens.
        let host = self
            .live()
            .map_err(|_| self.connection("sync websocket is not connected"))?;
        if let Err(error) = host.subscribe(&frame) {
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
                let code = match &e {
                    Fault::Server { code, .. } => Some(code.clone()),
                    Fault::Invalid(_) => None,
                };
                let error = H::fault(&self.errors, e);
                self.reported.replace(code.map(|code| SessionFault {
                    code,
                    error: error.clone(),
                    notifying: true,
                }));
                let cancelled = Pending::reject_all(pending, &error);
                let reported = host.error(&error);
                if let Some(fault) = self.reported.borrow_mut().as_mut() {
                    fault.notifying = false;
                }
                reported.and(cancelled)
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
